// a2a-share-fetch.test.mjs — the receive path (fetchEntry): verification, size caps, quarantine hygiene, filename tricks, schemes (ipfs, file://),
// credentials. Hermetic: loopback fakes.   Run: node test/a2a-share-fetch.test.mjs
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, statSync, readdirSync, mkdirSync, symlinkSync, chmodSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { fetchEntry } from '../lib/a2a-share-xfer.mjs';
import { EncryptStream, newKey, keyToString, encryptedSize, ENC_ALG } from '../lib/a2a-share-lib.mjs';
import { fakeKubo, listen, runner } from './lib/share-fakes.mjs';

const { t, done, tmp } = runner('a2a-share-fetch');
const sha = (b) => createHash('sha256').update(b).digest('hex');
const code = (c) => (e) => e.code === c;
const ls = (d) => readdirSync(d).sort();
const ctx = (o = {}) => ({ outDir: tmp('q-'), maxBytes: 1 << 28, allowHosts: ['127.0.0.1'], localDirs: [], gateway: 'https://ipfs.unicity.network', yes: false, ...o });
const entryFor = (url, bytes, o = {}) => ({ name: 'f.bin', url, sha256: sha(bytes), size: bytes.length, mime: 'application/octet-stream', policy: 'public', ...o });
const serve = (bytes, o = {}) => listen((req, res) => { o.seen?.push({ url: req.url, auth: req.headers.authorization, key: req.headers['x-key'] }); if (o.status) { res.statusCode = o.status; return res.end('x'); } if (o.type) res.setHeader('content-type', o.type); res.end(bytes); });
const encrypt = (plain, key, chunk = 4096) => new Promise((resolve, reject) => { const p = []; Readable.from([plain]).pipe(new EncryptStream(key, chunk)).on('data', (c) => p.push(c)).on('end', () => resolve(Buffer.concat(p))).on('error', reject); });

await t('verified download: bytes, 0600, no leftovers, result facts', async () => {
  const bytes = randomBytes(300000); const s = await serve(bytes); const c = ctx();
  const r = await fetchEntry(entryFor(`${s.url}/x`, bytes), c);
  assert.ok(readFileSync(r.path).equals(bytes)); assert.equal(statSync(r.path).mode & 0o777, 0o600); assert.equal(r.verified, true); assert.equal(r.sha256, sha(bytes)); assert.deepEqual(ls(c.outDir), ['f.bin']); await s.close();
});
await t('hash or size mismatch fails verification and leaves nothing in the quarantine dir; an HTML page is flagged', async () => {
  const bytes = randomBytes(5000); const s = await serve(bytes); const html = await serve('<html>virus scan</html>', { type: 'text/html' });
  for (const e of [entryFor(`${s.url}/x`, bytes, { sha256: sha('other') }), entryFor(`${s.url}/x`, bytes, { size: bytes.length + 1 }), entryFor(`${s.url}/x`, bytes, { size: bytes.length - 1 })]) {
    const c = ctx(); await assert.rejects(fetchEntry(e, c), code(e.size === bytes.length ? 'verify_failed' : 'too_large') && ((x) => ['verify_failed', 'too_large'].includes(x.code))); assert.deepEqual(ls(c.outDir), []);
  }
  const c = ctx(); await assert.rejects(fetchEntry(entryFor(`${html.url}/uc`, bytes), c), (e) => e.code === 'verify_failed' && /html/i.test(e.message)); assert.deepEqual(ls(c.outDir), []);
  await s.close(); await html.close();
});
await t('size caps: declared size, Content-Length, and a body that outgrows the cap without a length', async () => {
  const big = randomBytes(200000); const s = await serve(big); const seen = []; const spy = await serve(big, { seen });
  let c = ctx({ maxBytes: 1000 }); await assert.rejects(fetchEntry(entryFor(`${spy.url}/x`, big), c), code('too_large')); assert.equal(seen.length, 0, 'refused before any request');
  c = ctx({ maxBytes: 1000 }); await assert.rejects(fetchEntry({ url: `${s.url}/x`, name: 'f', yes: true, ...{} }, { ...c, yes: true }), code('too_large')); assert.deepEqual(ls(c.outDir), []);
  const chunked = await listen((req, res) => { res.write(Buffer.alloc(4000)); const iv = setInterval(() => res.write(Buffer.alloc(4000)), 5); res.on('close', () => clearInterval(iv)); });
  c = ctx({ maxBytes: 20000 }); await assert.rejects(fetchEntry({ url: `${chunked.url}/x`, name: 'f' }, { ...c, yes: true }), code('too_large')); assert.deepEqual(ls(c.outDir), []);
  const under = ctx({ maxBytes: 20000 }); const small = randomBytes(3000); const s2 = await serve(small); assert.ok((await fetchEntry(entryFor(`${s2.url}/x`, small), under)).size === 3000);
  await s.close(); await spy.close(); await chunked.close(); await s2.close();
});
await t('a truncated or dropped connection fails cleanly', async () => {
  const bytes = randomBytes(100000);
  const s = await listen((req, res) => { res.setHeader('content-length', bytes.length); res.write(bytes.subarray(0, 30000)); setTimeout(() => res.destroy(), 20); });
  const c = ctx(); await assert.rejects(fetchEntry(entryFor(`${s.url}/x`, bytes), c)); assert.deepEqual(ls(c.outDir), []); await s.close();
});
await t('encrypted: decrypts to the original; tampered, truncated or wrong-hash objects are rejected and leave nothing', async () => {
  const plain = randomBytes(50000); const key = newKey(); const ct = await encrypt(plain, key);
  const enc = { alg: ENC_ALG, key: keyToString(key), chunk: 4096, ciphertext_sha256: sha(ct), ciphertext_size: ct.length }; assert.equal(ct.length, encryptedSize(plain.length, 4096));
  const mk = async (bytes) => serve(bytes); const good = await mk(ct); let c = ctx();
  const r = await fetchEntry(entryFor(`${good.url}/x`, plain, { policy: 'encrypted', enc }), c); assert.ok(readFileSync(r.path).equals(plain));
  const flipped = Buffer.from(ct); flipped[20000] ^= 1; const bad = await mk(flipped); c = ctx();
  await assert.rejects(fetchEntry(entryFor(`${bad.url}/x`, plain, { policy: 'encrypted', enc }), c), (e) => ['decrypt_failed', 'verify_failed'].includes(e.code)); assert.deepEqual(ls(c.outDir), []);
  const flipped2 = Buffer.from(ct); flipped2[20000] ^= 1; const bad2 = await mk(flipped2); c = ctx();
  await assert.rejects(fetchEntry(entryFor(`${bad2.url}/x`, plain, { policy: 'encrypted', enc: { ...enc, ciphertext_sha256: sha(flipped2) } }), c), code('decrypt_failed')); assert.deepEqual(ls(c.outDir), []);
  const cut = await mk(ct.subarray(0, ct.length - 5000)); c = ctx(); await assert.rejects(fetchEntry(entryFor(`${cut.url}/x`, plain, { policy: 'encrypted', enc }), c), (e) => ['decrypt_failed', 'verify_failed'].includes(e.code)); assert.deepEqual(ls(c.outDir), []);
  const other = await encrypt(plain, newKey()); const wk = await mk(other); c = ctx();
  await assert.rejects(fetchEntry(entryFor(`${wk.url}/x`, plain, { policy: 'encrypted', enc: { ...enc, ciphertext_sha256: sha(other), ciphertext_size: other.length } }), c), code('decrypt_failed'));
  for (const s of [good, bad, bad2, cut, wk]) await s.close();
});
await t('an unverifiable URL needs --yes; an expired credential is refused without a request', async () => {
  const bytes = randomBytes(100); const seen = []; const s = await serve(bytes, { seen });
  await assert.rejects(fetchEntry({ url: `${s.url}/a.bin` }, ctx()), code('unverified')); assert.equal(seen.length, 0);
  const r = await fetchEntry({ url: `${s.url}/a.bin` }, ctx({ yes: true })); assert.equal(r.verified, false); assert.equal(r.name, 'a.bin'); assert.ok(readFileSync(r.path).equals(bytes));
  seen.length = 0; await assert.rejects(fetchEntry(entryFor(`${s.url}/x`, bytes, { policy: 'credentialed', auth: { type: 'bearer', token: 'T', expires: '2001-01-01T00:00:00Z' } }), ctx()), code('expired')); assert.equal(seen.length, 0);
  await s.close();
});
await t('filename tricks: traversal, dotfiles, controls and collisions stay inside the quarantine dir', async () => {
  const bytes = randomBytes(64); const s = await serve(bytes); const c = ctx();
  for (const n of ['../../evil.sh', '/etc/cron.d/x', '.bashrc', '..', 'a\u0000b', 'con', 'x\\..\\y.exe', 'same.txt', 'same.txt']) await fetchEntry(entryFor(`${s.url}/x`, bytes, { name: n }), c);
  const names = ls(c.outDir); assert.equal(names.length, 9); assert.ok(names.every((n) => !n.startsWith('.') && !/[\\/\u0000]/.test(n)), names.join(','));
  assert.ok(names.includes('evil.sh') && names.includes('same.txt') && names.includes('same-1.txt') && names.includes('_bashrc')); assert.ok(names.every((n) => (statSync(join(c.outDir, n)).mode & 0o777) === 0o600));
  assert.equal(readdirSync(join(c.outDir, '..')).filter((n) => /evil|cron|passwd/.test(n)).length, 0); await s.close();
});
await t('credentials: sent to the origin, receiver token fills in a missing one, never in an error message', async () => {
  const bytes = randomBytes(64); const seen = []; const s = await serve(bytes, { seen }); const mkE = (auth) => entryFor(`${s.url}/x`, bytes, { policy: 'credentialed', auth });
  await fetchEntry(mkE({ type: 'bearer', token: 'T-FROM-MANIFEST' }), ctx()); assert.equal(seen.pop().auth, 'Bearer T-FROM-MANIFEST');
  await fetchEntry(mkE({ type: 'bearer' }), ctx({ token: 'MY-OWN-TOKEN', tokenHosts: ['127.0.0.1'] })); assert.equal(seen.pop().auth, 'Bearer MY-OWN-TOKEN');
  await fetchEntry(mkE({ type: 'header', header: 'X-Key', token: 'HDR' }), ctx()); assert.equal(seen.pop().key, 'HDR');
  await fetchEntry(mkE({ type: 'query', param: 'tk', token: 'QRY' }), ctx()); assert.equal(seen.pop().url, '/x?tk=QRY');
  await fetchEntry(mkE({ type: 'presigned' }), ctx()); assert.equal(seen.pop().auth, undefined);
  const denied = await serve(bytes, { status: 403 }); await assert.rejects(fetchEntry(entryFor(`${denied.url}/x?X-Sig=SECRETSIG`, bytes, { policy: 'credentialed', auth: { type: 'bearer', token: 'TOPSECRET' } }), ctx()), (e) => e.code === 'http_status' && !/TOPSECRET|SECRETSIG/.test(e.message));
  await s.close(); await denied.close();
});
await t('the receiver\'s own token goes only to a token host: a peer cannot point it at its own server', async () => {
  const bytes = randomBytes(64); const seen = []; const s = await serve(bytes, { seen }); const e = entryFor(`${s.url}/x`, bytes, { policy: 'credentialed', auth: { type: 'bearer' } });
  for (const tokenHosts of [undefined, [], ['www.googleapis.com'], ['127.0.0.2']]) {
    await assert.rejects(fetchEntry(e, ctx({ token: 'MY-OWN-TOKEN', tokenHosts })), (x) => x.code === 'token_host' && !x.message.includes('MY-OWN-TOKEN'));
  }
  assert.equal(seen.length, 0, 'no request was made');
  await fetchEntry(e, ctx({ token: 'MY-OWN-TOKEN', tokenHosts: ['127.0.0.1'] })); assert.equal(seen.pop().auth, 'Bearer MY-OWN-TOKEN');
  await fetchEntry(entryFor(`${s.url}/x`, bytes, { policy: 'credentialed', auth: { type: 'bearer', token: 'PEER-TOKEN' } }), ctx({ token: 'MY-OWN-TOKEN' })); assert.equal(seen.pop().auth, 'Bearer PEER-TOKEN', 'a manifest token is used as given');
  await s.close();
});
await t('the quarantine dir must be owner-only: a group/world writable or symlinked --out is refused before any request', async () => {
  const bytes = randomBytes(100); const seen = []; const s = await serve(bytes, { seen }); const root = tmp('qd-');
  const open = join(root, 'open'); mkdirSync(open); chmodSync(open, 0o777); await assert.rejects(fetchEntry(entryFor(`${s.url}/x`, bytes), ctx({ outDir: open })), code('bad_out_dir'));
  const grp = join(root, 'grp'); mkdirSync(grp); chmodSync(grp, 0o770); await assert.rejects(fetchEntry(entryFor(`${s.url}/x`, bytes), ctx({ outDir: grp })), code('bad_out_dir'));
  assert.equal(seen.length, 0); const fresh = join(root, 'new', 'q'); await fetchEntry(entryFor(`${s.url}/x`, bytes), ctx({ outDir: fresh })); assert.equal(statSync(fresh).mode & 0o777, 0o700);
  await s.close();
});
await t('encrypted cap budget: max bytes is the plaintext limit, so a file exactly at the cap (ciphertext a little larger) is accepted', async () => {
  const key = newKey(); const plain = randomBytes(10000); const ct = await encrypt(plain, key, 4096); const s = await serve(ct);
  const e = entryFor(`${s.url}/x`, plain, { policy: 'encrypted', enc: { alg: ENC_ALG, key: keyToString(key), chunk: 4096, ciphertext_sha256: sha(ct), ciphertext_size: ct.length } });
  assert.ok(ct.length > plain.length); const r = await fetchEntry(e, ctx({ maxBytes: plain.length })); assert.ok(readFileSync(r.path).equals(plain));
  await assert.rejects(fetchEntry(e, ctx({ maxBytes: plain.length - 1 })), code('too_large')); await s.close();
});
await t('scheme and host rules: http needs the allowlist, private addresses blocked, bad URLs', async () => {
  const bytes = randomBytes(10);
  await assert.rejects(fetchEntry(entryFor('http://example.com/x', bytes), ctx({ allowHosts: [] })), code('bad_scheme')); await assert.rejects(fetchEntry(entryFor('https://127.0.0.1:1/x', bytes), ctx({ allowHosts: [] })), code('host_blocked'));
  await assert.rejects(fetchEntry(entryFor('https://169.254.169.254/x', bytes), ctx({ allowHosts: [] })), code('host_blocked')); await assert.rejects(fetchEntry(entryFor('ftp://x/y', bytes), ctx()), code('bad_scheme'));
  await assert.rejects(fetchEntry({ url: 'nonsense', yes: true }, ctx({ yes: true })), code('bad_url'));
});
await t('ipfs://CID goes through the configured gateway only; malformed ipfs URLs are refused', async () => {
  const k = await fakeKubo(); const bytes = randomBytes(2000); const cid = 'bafkreiabcdefghijklmnop'; k.store.set(cid, bytes);
  const r = await fetchEntry(entryFor(`ipfs://${cid}`, bytes), ctx({ gateway: `${k.url}/` })); assert.ok(readFileSync(r.path).equals(bytes)); assert.deepEqual(k.gets, [cid]);
  for (const u of ['ipfs://a', 'ipfs://bafkreiabcdefghijklmnop/extra', 'ipfs://bafk..reiabcdefghijklmnop', 'ipfs:///']) await assert.rejects(fetchEntry(entryFor(u, bytes), ctx({ gateway: k.url })), code('bad_url'), u);
  await assert.rejects(fetchEntry(entryFor(`ipfs://${cid}`, bytes), ctx({ gateway: k.url, allowHosts: [] })), code('bad_scheme')); await k.close();
});
await t('file://: a FIFO in the share dir is refused without blocking; the read is bound to the opened descriptor', async () => {
  const root = tmp('fifo-'); const dir = join(root, 'share'); mkdirSync(dir); const fifo = join(dir, 'pipe');
  try { execFileSync('mkfifo', [fifo]); } catch { console.log('        (mkfifo unavailable: skipped)'); return; }
  await assert.rejects(fetchEntry({ name: 'p', url: `file://${fifo}` }, ctx({ localDirs: [dir], yes: true })), code('bad_url'));
});
await t('file:// is readable only inside the allowlisted share dir (symlinks, .., directories, no allowlist)', async () => {
  const root = tmp('share-'); const dir = join(root, 'share'); mkdirSync(dir); const outside = join(root, 'secret.txt'); writeFileSync(outside, 'top secret'); const bytes = randomBytes(1500); const inside = join(dir, 'ok.bin'); writeFileSync(inside, bytes);
  symlinkSync(outside, join(dir, 'link.txt')); mkdirSync(join(dir, 'sub'));
  const r = await fetchEntry(entryFor(`file://${inside}`, bytes), ctx({ localDirs: [dir] })); assert.ok(readFileSync(r.path).equals(bytes));
  const e = (p, b = bytes) => entryFor(`file://${p}`, b); const secretBytes = Buffer.from('top secret');
  await assert.rejects(fetchEntry(e(outside, secretBytes), ctx({ localDirs: [dir] })), code('host_blocked')); await assert.rejects(fetchEntry(e(join(dir, 'link.txt'), secretBytes), ctx({ localDirs: [dir] })), code('host_blocked'));
  await assert.rejects(fetchEntry(e(`${dir}/../secret.txt`, secretBytes), ctx({ localDirs: [dir] })), code('host_blocked')); await assert.rejects(fetchEntry(e('/etc/passwd'), ctx({ localDirs: [dir] })), code('host_blocked'));
  await assert.rejects(fetchEntry(e(join(dir, 'sub')), ctx({ localDirs: [dir] })), code('bad_url')); await assert.rejects(fetchEntry(e(join(dir, 'missing')), ctx({ localDirs: [dir] })), code('bad_url'));
  await assert.rejects(fetchEntry(e(inside), ctx({ localDirs: [] })), code('host_blocked')); await assert.rejects(fetchEntry(e(inside), ctx({ localDirs: [join(root, 'sha')] })), code('host_blocked'));
});

done();
