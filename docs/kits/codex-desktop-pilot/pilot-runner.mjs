// pilot-runner.mjs - ONE gated, noninteractive Codex Desktop pilot run (P1, idle thread only). Docs: README.md next to this file.
// Never reads stdin, never touches the network, never parses peer text. Uses lib/a2a-adapters/codex-desktop.mjs (bundled-cli) for every thread action.
// Exit codes: 0 ok | 2 refused | 3 timeout | 4 ambiguous | 5 duplicate.
import { readFileSync, existsSync, statSync, lstatSync, fstatSync, readSync, realpathSync, openSync, writeSync, fsyncSync, closeSync, renameSync, unlinkSync, constants as FS } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { isAbsolute, join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const FIXTURE_SHA256 = 'e76e186f9fca309b8cb75844566d2b40d670d77179782ccdad7a4d1d0bf527e2';
const MARKER_RE = /^CHAIN-P[0-9]+-[0-9a-f]{8}$/, REF_RE = /^[0-9a-f]{32}$/, UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, HEX64 = /^[0-9a-f]{64}$/;
const FLAGS = new Set(['binding', 'pairs', 'state', 'marker', 'ref', 'run', 'fixture', 'pilot-flag', 'adapter-sha256', 'timeout-sec', 'observe']);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const fileSha = (p) => sha(readFileSync(p));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => new Date().toISOString();
const CODES = { ok: 0, refused: 2, timeout: 3, ambiguous: 4, duplicate: 5 };

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, '');
    if (!argv[i].startsWith('--') || !FLAGS.has(k) || i + 1 >= argv.length || o[k] !== undefined) throw new Error(`bad argument ${argv[i].slice(0, 30)}`);
    o[k] = argv[++i];
  }
  for (const k of ['binding', 'pairs', 'state', 'marker', 'ref', 'run', 'fixture', 'pilot-flag', 'adapter-sha256']) if (!o[k]) throw new Error(`missing --${k}`);
  for (const k of ['binding', 'pairs', 'state', 'fixture', 'pilot-flag']) if (!isAbsolute(o[k])) throw new Error(`--${k} must be an absolute path`);
  if (o.run !== 'P1') throw new Error('only --run P1 (one idle thread) is supported in v1');
  if (!MARKER_RE.test(o.marker)) throw new Error('marker does not match CHAIN-P<n>-<8 hex>');
  if (!REF_RE.test(o.ref)) throw new Error('ref has an unsupported shape');
  if (!HEX64.test(o['adapter-sha256'])) throw new Error('--adapter-sha256 must be 64 hex chars');
  const t = o['timeout-sec'] === undefined ? 300 : Number(o['timeout-sec']);
  if (!(t > 0 && t <= 600)) throw new Error('--timeout-sec must be in (0, 600]');
  if (!['auto', 'none', undefined].includes(o.observe)) throw new Error('--observe must be auto|none');
  return { ...o, timeoutSec: t, observe: o.observe || 'auto' };
}
const readJson = (p, what) => { try { return JSON.parse(readFileSync(p, 'utf-8')); } catch { throw new Error(`${what} unreadable or not JSON`); } };

function writeAtomic(path, text) {   // 0600, fsync'd, rename
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(3).toString('hex')}`;
  const fd = openSync(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600);
  try { writeSync(fd, text); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
}
function loadState(p) {   // owner-only on POSIX; Windows relies on the profile ACL
  if (!existsSync(p)) return { used: {} };
  if (process.platform !== 'win32') { const s = statSync(p); if ((s.mode & 0o077) !== 0 || s.uid !== process.getuid()) throw new Error('state file is not owner-only (0600); refusing'); }
  const st = readJson(p, 'state file'); if (!st || typeof st.used !== 'object' || Array.isArray(st.used)) throw new Error('state file has a bad shape');
  return st;
}
function takeLock(p) {   // create-exclusive; never stolen. A leftover lock means a previous run died: the operator decides.
  try { const fd = openSync(p, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600); closeSync(fd); } catch { throw new Error('state lock exists (another or a crashed run); remove it by hand only after checking'); }
}

// The real fixture (docs/kits/mcp-minimal-fixture/fixture-server.mjs, pinned by FIXTURE_SHA256) writes ONE create-once file,
// {fixture:'mcp-minimal-fixture', v:1, ref, thread_seen, ts, note_sha256, note}, at the path given by its --receipt argument.
// The runner looks ONLY at receiptDir/receipt-<ref>.json (the operator launches the fixture with exactly that --receipt) and never lists the directory.
export const receiptName = (ref) => `receipt-${ref}.json`;
const MAX_RECEIPT = 64 * 1024;
// Bounded, non-blocking, no-follow read of one regular file; null for anything else (absent, symlink, FIFO, device, directory, too big, changed under us).
export function readSmallRegular(path) {
  let fd = null;
  try {
    const l = lstatSync(path); if (!l.isFile() || l.size > MAX_RECEIPT) return null;               // symlinks and FIFOs are never opened
    fd = openSync(path, FS.O_RDONLY | (FS.O_NOFOLLOW || 0) | (FS.O_NONBLOCK || 0));                // POSIX: no-follow + never blocks on a swapped-in FIFO
    const f = fstatSync(fd); if (!f.isFile() || f.size > MAX_RECEIPT || f.ino !== l.ino || f.dev !== l.dev) return null;   // re-check after open (Windows fallback too)
    const buf = Buffer.alloc(f.size + 1); let n = 0;
    for (;;) { const r = readSync(fd, buf, n, buf.length - n, null); if (r === 0) break; n += r; if (n > MAX_RECEIPT || n >= buf.length) return null; }
    return buf.subarray(0, n).toString('utf-8');
  } catch { return null; } finally { if (fd !== null) { try { closeSync(fd); } catch { /* closing only */ } } }
}
// -> {ok, file, noteSha, reason} ; ok only when every field of the genuine fixture receipt matches this run
export function verifyReceipt(dir, { ref, threadId, marker }) {
  const file = receiptName(ref); const text = readSmallRegular(join(dir, file));
  if (text === null) return { ok: false, file, reason: 'absent' };
  let r; try { r = JSON.parse(text); } catch { return { ok: false, file, reason: 'not JSON' }; }
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { ok: false, file, reason: 'bad shape' };
  const mh = sha(marker);
  const checks = [r.fixture === 'mcp-minimal-fixture', r.v === 1, r.ref === ref, r.thread_seen === threadId, typeof r.note_sha256 === 'string' && r.note_sha256.toLowerCase() === mh, r.note === marker];
  return checks.every(Boolean) ? { ok: true, file, noteSha: mh } : { ok: false, file, reason: 'fields do not match this run' };
}
const samePath = (x, y) => { try { const a = realpathSync(x), b = realpathSync(y); return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b; } catch { return false; } };

export async function main(argv, deps = {}) {
  const out = { pilot: 'P1', verdict: 'refused', reason: null, adapter_sha256: null, queue_accepted: null, completion_verified: { ok: false }, duplicate_count: null, native_start: 'unmeasured' };
  const log = deps.err || ((s) => process.stderr.write(s + '\n'));
  let emitted = null;
  const finish = (verdict, reason) => { if (emitted !== null) return emitted; emitted = CODES[verdict]; out.verdict = verdict; out.reason = reason || null; (deps.out || ((s) => process.stdout.write(s + '\n')))(JSON.stringify(out)); log(`pilot ${out.pilot} ${verdict}${reason ? `: ${reason}` : ''}`); return emitted; };
  let lock = null; let adapter = null; let consumed = false;
  try {
    const a = parseArgs(argv);
    out.marker = a.marker; out.ref = a.ref;
    // 1. the fixture pointer: first check of all
    if (!existsSync(a.fixture) || fileSha(a.fixture) !== (deps.fixtureSha256 || FIXTURE_SHA256)) return finish('refused', 'fixture file sha256 mismatch');
    // 2. the adapter pin (printed, then compared)
    const adapterPath = deps.adapterPath || resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'lib', 'a2a-adapters', 'codex-desktop.mjs');
    out.adapter_sha256 = fileSha(adapterPath); log(`adapter ${adapterPath} sha256 ${out.adapter_sha256}`);
    if (out.adapter_sha256 !== a['adapter-sha256'].toLowerCase()) return finish('refused', 'adapter sha256 differs from --adapter-sha256');
    // 3. kill switch, binding, pre-issued pair, state
    if (!existsSync(a['pilot-flag'])) return finish('refused', 'kill switch: pilot flag file absent (verify only, nothing submitted)');
    const b = readJson(a.binding, 'binding');
    if (!UUID_RE.test(String(b.threadId)) || !isAbsolute(String(b.codexBin)) || !isAbsolute(String(b.receiptDir))) return finish('refused', 'binding needs threadId (uuid), absolute codexBin and receiptDir');
    if (!existsSync(b.codexBin) || !existsSync(b.receiptDir)) return finish('refused', 'binding codexBin or receiptDir does not exist');
    if (!samePath(b.receiptDir, dirname(a.fixture))) return finish('refused', 'receiptDir must be the folder holding the fixture server file (the fixture only writes inside its own folder)');
    const pairs = readJson(a.pairs, 'pairs file');
    if (!Array.isArray(pairs) || !pairs.some((p) => p && p.marker === a.marker && p.ref === a.ref)) return finish('refused', 'marker/ref pair is not in the pre-issued file');
    takeLock(`${a.state}.lock`); lock = `${a.state}.lock`;   // only a lock WE created is ever removed
    const st = loadState(a.state);
    if (st.used[a.marker] || Object.values(st.used).some((u) => u.ref === a.ref)) return finish('refused', 'pair already used (state file); a used pair is never re-sent');
    // 4. adapter (bundled-cli); the queued text is the FIXED template, swapped in for the adapter's own pointer text at the one `queue` spawn
    const mod = await import(pathToFileURL(adapterPath).href);
    const TEMPLATE = (m) => `${a.marker} ${a.ref} [a2a-ref:${m}]\nFixed pilot instruction: call the MCP tool fixture_read with ref=${a.ref}, then call the MCP tool fixture_receipt with ref=${a.ref} and note=${a.marker} exactly. Do nothing else.`;
    class Pilot extends mod.CodexDesktopAdapter {
      runCli(args, o) {
        if (args[0] === 'queue') { const m = /\[a2a-ref:([0-9a-f]{24})\]/.exec(String(args[4])); if (!m || args.length !== 5) throw new Error('unexpected queue argv'); args = ['queue', '--thread', args[2], '--message', TEMPLATE(m[1])]; }
        return super.runCli(args, o);
      }
    }
    const cfg = { transport: 'bundled-cli', codexBin: b.codexBin, observe: a.observe, allowBlindQueue: a.observe === 'none', bindings: { pilot: b.threadId }, stateDir: `${a.state}.adapter`, maxQueued: 1, requestTimeoutMs: 8000, cliTimeoutMs: 30000, ...(b.acceptedVersions ? { acceptedVersions: b.acceptedVersions } : {}), ...(b.socket ? { socket: b.socket } : {}) };
    adapter = new Pilot(cfg, deps.ctx || {});
    const ce = adapter.configErrors(); if (ce.length) return finish('refused', `adapter config: ${ce[0].slice(0, 120)}`);
    const turnsOf = async (marker) => { try { return await adapter.withRpc(async (rpc) => { const t = (await rpc.request('thread/read', { threadId: b.threadId, includeTurns: true }))?.thread?.turns || []; return { n: t.length, withMarker: t.filter((x) => JSON.stringify(x).includes(marker)).length }; }); } catch { return null; } };
    const before = a.observe === 'auto' ? await turnsOf(a.marker) : null;
    // 5. consume the pair BEFORE anything is sent: from here on it can never be sent again, whatever happens
    writeAtomic(a.state, JSON.stringify({ used: { ...st.used, [a.marker]: { ref: a.ref, at: now(), state: 'consumed' } } })); consumed = true;
    const deadline = Date.now() + a.timeoutSec * 1000; let submitting = true; let guard = null;
    const body = (async () => {
      const r = await adapter.submit({ identity: 'pilot', delivery_ref: a.ref, prompt_ref: a.ref });
      submitting = false;
      if (!r.accepted) return r.ambiguous ? finish('ambiguous', `submit ambiguous: ${String(r.error).slice(0, 160)} (no retry; pair stays consumed)`) : finish('refused', `submit refused: ${String(r.error).slice(0, 160)}`);
      out.queue_accepted = { ts: now() };
      const poll = deps.pollMs || 500; const want = { ref: a.ref, threadId: b.threadId, marker: a.marker }; let ok = null;
      for (;;) {   // one deadline, checked after the last look: a receipt present at the deadline is a success
        if (a.observe === 'auto' && out.native_start === 'unmeasured') { try { const s = await adapter.status({ queue_receipt: r.queue_receipt }); if (s && s.native_turn_ref) out.native_start = { observed_at: now(), source: 'adapter observer' }; } catch { /* observation is optional */ } }
        const v = verifyReceipt(b.receiptDir, want); if (v.ok) { ok = v; break; }
        if (Date.now() >= deadline) break;
        await sleep(Math.min(poll, Math.max(1, deadline - Date.now())));
      }
      if (!ok) return finish('timeout', 'no verified completion receipt before the deadline');
      clearTimeout(guard);   // verified: the bounded settle below is never raced by the deadline guard
      out.completion_verified = { ok: true, ts: now(), receipt: ok.file, thread_match: true, ref_match: true, note_sha256: ok.noteSha };
      await sleep(deps.settleMs ?? 3000);   // let a duplicate turn show itself
      const rs = verifyReceipt(b.receiptDir, want).ok ? 1 : 0; const after = a.observe === 'auto' ? await turnsOf(a.marker) : null;
      out.duplicate_count = { receipts: rs, turns_before: before ? before.n : null, turns_after: after ? after.n : null, marker_turns: after ? after.withMarker : null, reason: before && after ? null : 'thread history not exposed (no observer)' };
      return (rs !== 1 || (after && after.withMarker > 1)) ? finish('duplicate', 'receipt changed or more than one turn for this marker') : finish('ok');
    })();
    const guardP = new Promise((res) => { guard = setTimeout(() => res(submitting ? finish('ambiguous', 'deadline during submit (no retry; pair stays consumed)') : finish('timeout', 'overall deadline')), a.timeoutSec * 1000 + 2000); guard.unref?.(); });
    const code = await Promise.race([body, guardP]); clearTimeout(guard);
    try { const s2 = loadState(a.state); s2.used[a.marker] = { ...s2.used[a.marker], state: 'done', verdict: out.verdict, finished: now() }; writeAtomic(a.state, JSON.stringify(s2)); } catch { /* the 'consumed' record already blocks re-use */ }
    return code;
  } catch (e) {
    return finish(consumed ? 'ambiguous' : 'refused', String((e && e.message) || e).slice(0, 200));
  } finally {
    try { adapter && adapter.close(); } catch { /* closing only */ }
    if (lock) { try { unlinkSync(lock); } catch { /* lock already gone */ } }
  }
}

// Entry point. Runs when invoked as this script (realpath compare, case-insensitive on Windows) OR when `--run` is present OR when the
// script name matches; fails closed: it never exits 0 without having printed one JSON verdict.
const isEntry = () => { const a1 = process.argv[1]; return !!a1 && (samePath(a1, fileURLToPath(import.meta.url)) || basename(a1).toLowerCase() === 'pilot-runner.mjs'); };
if (isEntry() || process.argv.slice(2).includes('--run')) {
  let printed = 0; const fail = (why) => { if (!printed) { process.stdout.write(JSON.stringify({ pilot: 'P1', verdict: 'refused', reason: why }) + '\n'); printed++; } process.exit(2); };
  main(process.argv.slice(2), { out: (s) => { printed++; process.stdout.write(s + '\n'); } }).then((c) => { if (!printed) fail('no verdict was produced'); process.exit(c); }, (e) => { process.stderr.write(`fatal ${String(e && e.message).slice(0, 200)}\n`); fail('fatal error'); });
}
