// a2a-share-xfer.mjs — the two data paths: `uploadFile` (file -> [encrypt] -> backend -> manifest) and `fetchEntry` (URL -> quarantine file).
// Both stream (memory is bounded by one AEAD chunk plus socket buffers), hash on the way, and verify before anything is finalised.
import {
  createReadStream, createWriteStream, statSync, mkdirSync, linkSync, unlinkSync, realpathSync, lstatSync, openSync, fstatSync, closeSync, readlinkSync, constants as fsConstants,
} from 'node:fs';
import { basename, join, sep } from 'node:path';
import { pipeline as pipelineCb } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  ShareError, LIMITS, Tap, EncryptStream, DecryptStream, newKey, keyToString, parseKey, encryptedSize, ENC_ALG, SCHEMA_ID,
  validateManifest, composeMarkdown, sanitizeFilename, guessMime, cleanText, DEFAULT_INTERPRET,
} from './a2a-share-lib.mjs';
import { guardedGet } from './a2a-share-net.mjs';

// ---------------------------------------------------------------------------------------------------------------- upload
// -> { manifest, markdown, warnings }. `opts`: { file, backend, policy, name?, mime?, note?, ttlMs?, interpret?, putUrl?, getUrl?, shareWith?, maxBytes, chunk? }
export async function uploadFile(opts) {
  const { backend, policy, maxBytes } = opts;
  if (!backend.policies.includes(policy)) throw new ShareError('usage', `backend ${backend.name} cannot honour policy ${policy} (it supports: ${backend.policies.join(', ')})`);
  const st = statSync(opts.file);
  if (!st.isFile()) throw new ShareError('usage', 'upload takes a regular file');
  if (st.size > maxBytes) throw new ShareError('too_large', `file is ${st.size} bytes, limit ${maxBytes} (share.max_bytes)`);
  const name = opts.name ? sanitizeFilename(opts.name) : sanitizeFilename(basename(opts.file));
  const mime = opts.mime || guessMime(name);
  const warnings = [];
  if (policy === 'public' && backend.name === 'kubo') warnings.push('IPFS content is public and effectively permanent: anyone with the link can read it forever. Use --policy encrypted for private data.');
  const enc = policy === 'encrypted';
  const chunk = opts.chunk || LIMITS.chunkDefault; const key = enc ? newKey() : null;
  const plainTap = new Tap({ max: st.size }); const cipherTap = enc ? new Tap() : null;
  const stages = [createReadStream(opts.file), plainTap, ...(enc ? [new EncryptStream(key, chunk), cipherTap] : [])];
  const out = pipelineCb(...stages, () => { /* errors surface through `out` and the backend's body pipeline */ });
  const wire = enc ? encryptedSize(st.size, chunk) : st.size; const lastTap = enc ? cipherTap : plainTap;
  let res; let took;
  try {
    res = await backend.upload(out, { name, mime: enc ? 'application/octet-stream' : mime, size: wire, policy, putUrl: opts.putUrl, getUrl: opts.getUrl, shareWith: opts.shareWith });
    // bytes the backend actually TOOK: what passed the last tap minus what still sits unread in its buffer. A client may abort the body
    // once the store answered, so the stream's end/flush may never be observed; the taps' running digests of all bytes that passed are used below.
    // Limit: an HTTP store that answers 2xx without reading a SMALL body (the bytes already sit in the socket buffer) still counts as having
    // taken it, so a manifest is produced as before; the receiver's sha256 check catches the missing object.
    took = lastTap.size - lastTap.readableLength;
  } finally { out.destroy(); }
  if (took !== wire || plainTap.size !== st.size) {
    let now = null; try { now = statSync(opts.file).size; } catch { /* deleted: reported as changed */ }
    if (now !== st.size) throw new ShareError('changed', 'the file changed while it was being uploaded');
    throw new ShareError('changed', `the store answered before receiving the body (${took} of ${wire} bytes taken)`);
  }
  const entry = { name, url: res.url, sha256: plainTap.digestNow(), size: st.size, mime, policy };
  if (enc) entry.enc = { alg: ENC_ALG, key: keyToString(key), chunk, ciphertext_sha256: cipherTap.digestNow(), ciphertext_size: cipherTap.size };
  let auth = res.auth ? { ...res.auth } : null;
  if (policy === 'credentialed' && !auth) throw new ShareError('usage', `backend ${backend.name} returned no credential information for policy credentialed`);
  if (policy === 'public' && auth) throw new ShareError('usage', 'the backend produced a credentialed link; use --policy credentialed');
  if (auth && opts.ttlMs && !auth.expires) auth.expires = new Date(Date.now() + opts.ttlMs).toISOString();
  if (auth) entry.auth = auth;
  if (opts.note) entry.note = String(opts.note).slice(0, LIMITS.maxNote);
  if (res.alt_urls) entry.alt_urls = res.alt_urls;
  if (res.same_host) entry.same_host = true;
  const manifest = { schema: SCHEMA_ID, interpret: opts.interpret || DEFAULT_INTERPRET, files: [entry] };
  const v = validateManifest(manifest);
  if (!v.ok) throw new ShareError('internal', `composed manifest is invalid: ${v.errors.join('; ')}`);
  return { manifest, markdown: composeMarkdown(manifest), warnings };
}

// ---------------------------------------------------------------------------------------------------------------- fetch
const IPFS_CID = /^[A-Za-z0-9]{10,128}$/;

// file:// is readable only inside a configured allowlisted share directory. The check is bound to the OPENED file: the final component is
// opened with O_NOFOLLOW, then the path is resolved again and must still be inside a root and name the same inode as the descriptor (a
// symlink swapped in for the file or an ancestor between check and open is detected). On Linux the descriptor's own path is checked too.
const inRoot = (p, roots) => roots.some((r) => p === r || p.startsWith(r + sep));
function openLocal(urlStr, dirs) {
  let p; try { p = realpathSync(fileURLToPath(urlStr)); } catch { throw new ShareError('bad_url', 'local file not found'); }
  const roots = dirs.map((d) => { try { return realpathSync(d); } catch { return null; } }).filter(Boolean);
  const outside = () => new ShareError('host_blocked', 'file:// is only allowed inside the configured share directory');
  if (!inRoot(p, roots)) throw outside();
  let fd; try { fd = openSync(p, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0)); } catch { throw new ShareError('bad_url', 'local file cannot be opened (missing, or replaced by a symlink)'); }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new ShareError('bad_url', 'not a regular file');
    let again; try { again = realpathSync(p); } catch { throw outside(); }
    const now = statSync(again);
    if (again !== p || !inRoot(again, roots) || now.ino !== st.ino || now.dev !== st.dev) throw outside();
    let viaFd = null; try { viaFd = readlinkSync(`/proc/self/fd/${fd}`); } catch { /* not Linux /proc: the inode check above stands */ }
    if (viaFd !== null && viaFd.startsWith('/') && !inRoot(viaFd, roots)) throw outside();
  } catch (e) { closeSync(fd); throw e; }
  return createReadStream(null, { fd });
}

// The quarantine directory must be ours and not writable by anyone else: another user able to write there could swap the temp file between
// verification and publication.
function trustedDir(dir) {
  const st = lstatSync(dir);
  if (!st.isDirectory()) throw new ShareError('bad_out_dir', '--out must be a directory (not a symlink to one)');
  if (process.platform !== 'win32' && ((st.mode & 0o022) || (typeof process.getuid === 'function' && st.uid !== process.getuid()))) {
    throw new ShareError('bad_out_dir', '--out must be owned by you and not group/world writable (use a private quarantine dir, mode 0700)');
  }
}

// Entry (a validated manifest file entry, or { url } alone) -> { path, name, size, sha256, verified }.
// `ctx`: { outDir, maxBytes, allowHosts, localDirs, gateway, token?, tokenHosts?, yes, lookup? }. `token` is the RECEIVER's own credential: it fills a
// manifest auth that carries none, and only when the URL's host is on `tokenHosts` (a peer must not be able to point our token at its own server). Nothing is executed or opened; the file is 0600 in `outDir`.
export async function fetchEntry(entry, ctx) {
  const verified = typeof entry.sha256 === 'string';
  if (!verified && !ctx.yes) throw new ShareError('unverified', 'no sha256 to verify against: this download would be unverified; repeat with --yes to accept that');
  if (entry.auth && entry.auth.expires && Date.parse(entry.auth.expires) < Date.now()) throw new ShareError('expired', 'the credential in this attachment has expired; ask the sender for a new link');
  // maxBytes is the PLAINTEXT budget (the same number upload enforces); the stored object may exceed it by exactly the AEAD overhead.
  const cap = ctx.maxBytes; const cipherCap = entry.enc ? encryptedSize(cap, entry.enc.chunk) : cap;
  const declared = entry.enc ? entry.enc.ciphertext_size : entry.size;
  if (entry.size !== undefined && entry.size > cap) throw new ShareError('too_large', `declared size ${entry.size} exceeds the limit ${cap}`);
  if (declared !== undefined && declared > cipherCap) throw new ShareError('too_large', `declared size ${declared} exceeds the limit ${cipherCap}`);
  let u; try { u = new URL(entry.url); } catch { throw new ShareError('bad_url', 'unparseable URL'); }
  const name = sanitizeFilename(entry.name || basename(u.pathname) || 'download', 'download');
  mkdirSync(ctx.outDir, { recursive: true, mode: 0o700 });
  const dir = realpathSync(ctx.outDir); trustedDir(dir); const tmp = join(dir, `.part-${randomBytes(6).toString('hex')}`);
  let source; let htmlHint = false;
  if (u.protocol === 'file:') source = openLocal(entry.url, ctx.localDirs || []);
  else {
    let target = entry.url;
    if (u.protocol === 'ipfs:') {
      const cid = u.hostname;
      if (!IPFS_CID.test(cid) || (u.pathname !== '' && u.pathname !== '/') || u.search || u.hash) throw new ShareError('bad_url', 'bad ipfs URL');
      target = `${String(ctx.gateway).replace(/\/+$/, '')}/ipfs/${cid}`;
    }
    let auth = entry.auth && entry.auth.type !== 'presigned' ? { ...entry.auth } : null;
    if (auth && !auth.token && ctx.token) {
      const host = new URL(target).hostname.replace(/^\[|\]$/g, '').toLowerCase();
      if (!(ctx.tokenHosts || []).some((h) => String(h).toLowerCase() === host)) throw new ShareError('token_host', `refusing to send your own token to ${host}: not on share.token_hosts / --token-host`);
      auth.token = ctx.token;
    }
    const res = await guardedGet(target, { allowHosts: ctx.allowHosts, auth, lookup: ctx.lookup });
    if (res.status !== 200) { res.stream.destroy(); throw new ShareError('http_status', `download answered ${res.status}`); }
    const len = Number(res.headers['content-length']);
    if (Number.isFinite(len) && len > cipherCap) { res.stream.destroy(); throw new ShareError('too_large', `Content-Length ${len} exceeds the limit ${cipherCap}`); }
    htmlHint = /text\/html/i.test(String(res.headers['content-type'] || '')) && !/html/i.test(entry.mime || '');
    source = res.stream;
  }
  const cipherTap = new Tap({ max: Math.min(cipherCap, declared ?? cipherCap) }); const plainTap = new Tap({ max: cap });
  let out = null;
  try {
    const dec = entry.enc ? [new DecryptStream(parseKey(entry.enc.key), entry.enc.chunk)] : [];   // may throw: built BEFORE the file stream, so a failed open() can never be left without an error listener
    out = createWriteStream(tmp, { flags: 'wx', mode: 0o600 });
    await pipeline(source, cipherTap, ...dec, plainTap, out);
    const bad = (what) => new ShareError('verify_failed', `${what} does not match the manifest${htmlHint ? ' (the server answered an HTML page, probably an interstitial or login)' : ''}`);
    if (entry.enc && (cipherTap.size !== entry.enc.ciphertext_size || cipherTap.sha256 !== entry.enc.ciphertext_sha256)) throw bad('the downloaded (encrypted) object');
    if (entry.size !== undefined && plainTap.size !== entry.size) throw bad('the file size');
    if (verified && plainTap.sha256 !== entry.sha256) throw bad('the sha256');
    let final = join(dir, name);
    for (let i = 1; ; i++) {
      try { linkSync(tmp, final); break; } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        const dot = name.lastIndexOf('.'); final = join(dir, dot > 0 ? `${name.slice(0, dot)}-${i}${name.slice(dot)}` : `${name}-${i}`);
      }
    }
    return { path: final, name: cleanText(basename(final), 255), size: plainTap.size, sha256: plainTap.sha256, verified };
  } finally {
    // a failed pipeline can reject before the write stream's async open() finished: unlinking now would miss the file that open() then creates (a leftover .part-*)
    if (out && !out.closed) await new Promise((r) => { out.once('close', r); out.destroy(); });
    try { unlinkSync(tmp); } catch { /* nothing was written */ } source.destroy();
  }
}
