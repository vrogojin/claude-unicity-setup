// pilot-runner.mjs - ONE gated, noninteractive Codex Desktop pilot run (P1, idle thread only). Docs: README.md next to this file.
// Never reads stdin, never touches the network, never parses peer text. Uses lib/a2a-adapters/codex-desktop.mjs (bundled-cli) for every thread action.
// Exit codes: 0 ok | 2 refused | 3 timeout | 4 ambiguous | 5 duplicate | 6 unverified (no supported thread-history proof of exactly one turn).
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
const CODES = { ok: 0, refused: 2, timeout: 3, ambiguous: 4, duplicate: 5, unverified: 6 };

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
export function verifyReceipt(dir, { ref, threadId, marker, window }) {
  const file = receiptName(ref); const text = readSmallRegular(join(dir, file));
  if (text === null) return { ok: false, file, reason: 'absent' };
  let r; try { r = JSON.parse(text); } catch { return { ok: false, file, reason: 'not JSON' }; }
  if (!r || typeof r !== 'object' || Array.isArray(r)) return { ok: false, file, reason: 'bad shape' };
  const mh = sha(marker);
  const checks = [r.fixture === 'mcp-minimal-fixture', r.v === 1, r.ref === ref, r.thread_seen === threadId, typeof r.note_sha256 === 'string' && r.note_sha256.toLowerCase() === mh, r.note === marker];
  if (!checks.every(Boolean)) return { ok: false, file, reason: 'fields do not match this run' };
  let receiptTs = null;
  if (window) {   // the fixture's own timestamp must fall inside [run start, now]: a receipt left from an earlier run (or dated in the future) is no completion
    const ms = typeof r.ts === 'string' && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(r.ts) ? Date.parse(r.ts) : NaN;
    if (!Number.isFinite(ms) || ms < window.from || ms > window.to()) return { ok: false, file, reason: 'receipt ts outside the run window' };
    receiptTs = new Date(ms).toISOString();
  }
  return { ok: true, file, noteSha: mh, receiptTs };
}
const samePath = (x, y) => { try { const a = realpathSync(x), b = realpathSync(y); return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b; } catch { return false; } };

export async function main(argv, deps = {}) {
  const out = { pilot: 'P1', verdict: 'refused', reason: null, adapter_sha256: null, queue_accepted: null, completion_verified: { ok: false }, duplicate_count: null, native_start: 'unmeasured' };
  const log = deps.err || ((s) => process.stderr.write(s + '\n'));
  let emitted = null;
  const finish = (verdict, reason) => { if (emitted !== null) return emitted; emitted = CODES[verdict]; out.verdict = verdict; out.reason = reason || null; (deps.out || ((s) => process.stdout.write(s + '\n')))(JSON.stringify(out)); log(`pilot ${out.pilot} ${verdict}${reason ? `: ${reason}` : ''}`); return emitted; };
  let lock = null; let adapter = null; let consumed = false; let guard = null;
  const runStart = Date.now();   // the receipt window opens here
  try {
    const a = parseArgs(argv);
    out.marker = a.marker; out.ref = a.ref;
    // ONE total deadline for everything below (preflight, submit, wait, settle, final checks). Nothing is consumed or sent once it has passed.
    const deadline = runStart + a.timeoutSec * 1000; let submitting = false;
    const guardP = new Promise((res) => { guard = setTimeout(() => res(
      submitting ? finish('ambiguous', 'deadline during submit (no retry; pair stays consumed)')
        : !consumed ? finish('refused', 'total deadline passed before submission (preflight); nothing sent, pair not consumed')
          : out.completion_verified.ok ? finish('unverified', 'total deadline passed during the final checks (receipt seen, thread history not confirmed)')
            : finish('timeout', 'overall deadline')), Math.max(1, deadline - Date.now())); guard.unref?.(); });
    const work = async () => {
      // 0. live runs observe the thread: `--observe none` exists only under an injected test-only option
      if (a.observe !== 'auto' && deps.testOnlyAllowObserveNone !== true) return finish('refused', 'live runs require --observe auto (blind queueing is not allowed)');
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
      if (!Array.isArray(b.acceptedVersions) || b.acceptedVersions.length !== 1 || typeof b.acceptedVersions[0] !== 'string' || b.strictVersion !== true) return finish('refused', 'binding needs acceptedVersions with exactly ONE verified build and strictVersion:true');
      if (!existsSync(b.codexBin) || !existsSync(b.receiptDir)) return finish('refused', 'binding codexBin or receiptDir does not exist');
      if (!samePath(b.receiptDir, dirname(a.fixture))) return finish('refused', 'receiptDir must be the folder holding the fixture server file (the fixture only writes inside its own folder)');
      const receiptPath = join(b.receiptDir, receiptName(a.ref));
      const preExisting = () => { try { lstatSync(receiptPath); return true; } catch (e) { return !(e && e.code === 'ENOENT'); } };   // anything at that name (file, symlink, dir) or an unreadable state refuses
      if (preExisting()) return finish('refused', 'a receipt file for this ref already exists (nothing submitted, pair not consumed)');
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
      const blind = a.observe === 'none';   // reachable only under the injected test-only option
      const cfg = { transport: 'bundled-cli', codexBin: b.codexBin, observe: a.observe, allowBlindQueue: blind, bindings: { pilot: b.threadId }, stateDir: `${a.state}.adapter`, maxQueued: 1, requestTimeoutMs: 8000, cliTimeoutMs: 30000, acceptedVersions: b.acceptedVersions, strictVersion: true, ...(b.socket ? { socket: b.socket } : {}) };
      adapter = new Pilot(cfg, deps.ctx || {});
      const ce = adapter.configErrors(); if (ce.length) return finish('refused', `adapter config: ${ce[0].slice(0, 120)}`);
      // 5. preflight: the exact scratch thread must be LOADED and IDLE with nothing queued and no turn in progress (adapter observer: thread/loaded/list, thread/read, thread/queue/list)
      const tid = b.threadId.toLowerCase();
      const userTurns = (turns, marker) => turns.filter((t) => (t.items || []).some((it) => it && it.type === 'userMessage' && JSON.stringify(it).includes(marker))).length;
      const history = async () => { try { return await adapter.withRpc(async (rpc) => { const t = (await rpc.request('thread/read', { threadId: b.threadId, includeTurns: true }))?.thread?.turns; if (!Array.isArray(t)) return null; return { n: t.length, withMarker: userTurns(t, a.marker) }; }); } catch { return null; } };
      let before = null;
      if (!blind) {
        let pre;
        try { pre = await adapter.withRpc(async (rpc) => { const s = await mod.threadState(rpc, tid); const q = s.exists ? await mod.listQueue(rpc, tid) : []; const turns = s.exists ? (await rpc.request('thread/read', { threadId: b.threadId, includeTurns: true }))?.thread?.turns : null; return { s, q, turns }; }); }
        catch (e) { return finish('refused', `preflight: observer unavailable (${String((e && e.message) || e).slice(0, 100)}); nothing sent, pair not consumed`); }
        const { s, q, turns } = pre;
        if (!s.exists) return finish('refused', 'preflight: thread not found');
        if (!s.loaded) return finish('refused', 'preflight: thread is not loaded; nothing sent, pair not consumed');
        if (s.status !== 'idle' || s.busy) return finish('refused', `preflight: thread is not idle (${String(s.status).slice(0, 30)}); nothing sent, pair not consumed`);
        if (q.length) return finish('refused', 'preflight: the thread queue is not empty; nothing sent, pair not consumed');
        if (!Array.isArray(turns)) return finish('refused', 'preflight: thread history not exposed by the observer; nothing sent, pair not consumed');
        if (turns.some((t) => mod.turnStatus(t) === 'running')) return finish('refused', 'preflight: a turn is in progress; nothing sent, pair not consumed');
        const wm = userTurns(turns, a.marker); if (wm) return finish('refused', 'preflight: a turn already carries this marker; nothing sent, pair not consumed');
        before = { n: turns.length, withMarker: wm };
      }
      // 6. last gates immediately before submission: deadline, flag, receipt name; then consume the pair BEFORE anything is sent
      if (emitted !== null) return emitted;
      if (Date.now() >= deadline) return finish('refused', 'total deadline passed before submission; nothing sent, pair not consumed');
      if (!existsSync(a['pilot-flag'])) return finish('refused', 'kill switch: pilot flag file removed before submit (nothing sent, pair not consumed)');
      if (preExisting()) return finish('refused', 'a receipt file for this ref appeared before submit (nothing sent, pair not consumed)');
      writeAtomic(a.state, JSON.stringify({ used: { ...st.used, [a.marker]: { ref: a.ref, at: now(), state: 'consumed' } } })); consumed = true; submitting = true;
      const r = await adapter.submit({ identity: 'pilot', delivery_ref: a.ref, prompt_ref: a.ref });
      submitting = false;
      if (!r.accepted) return r.ambiguous ? finish('ambiguous', `submit ambiguous: ${String(r.error).slice(0, 160)} (no retry; pair stays consumed)`) : finish('refused', `submit refused: ${String(r.error).slice(0, 160)}`);
      if (r.duplicate === true) return finish('duplicate', 'the adapter adopted an existing queued item or turn for this marker; no new queue acceptance (pair stays consumed)');
      out.queue_accepted = { ts: now() };
      const poll = deps.pollMs || 500; const settle = deps.settleMs ?? 3000;
      const want = { ref: a.ref, threadId: b.threadId, marker: a.marker, window: { from: runStart, to: () => Date.now() } }; let ok = null;
      const pollEnd = Math.max(Date.now(), deadline - settle);   // the settle and the final checks are inside the same total deadline
      for (;;) {   // one deadline, checked after the last look
        if (a.observe === 'auto' && out.native_start === 'unmeasured') { try { const s = await adapter.status({ queue_receipt: r.queue_receipt }); if (s && s.native_turn_ref) out.native_start = { observed_at: now(), source: 'adapter observer' }; } catch { /* observation is optional */ } }
        const v = verifyReceipt(b.receiptDir, want); if (v.ok) { ok = v; break; }
        if (Date.now() >= pollEnd) break;
        await sleep(Math.min(poll, Math.max(1, pollEnd - Date.now())));
      }
      if (!ok) return finish('timeout', 'no verified completion receipt before the deadline');
      out.completion_verified = { ok: true, receipt: ok.file, receipt_ts: ok.receiptTs, observed_at: now(), thread_match: true, ref_match: true, note_sha256: ok.noteSha };   // receipt_ts = the fixture's own clock; observed_at = when this runner saw it
      await sleep(Math.max(0, Math.min(settle, deadline - Date.now())));   // let a duplicate turn show itself
      const rs = verifyReceipt(b.receiptDir, want).ok ? 1 : 0; const after = blind ? null : await history();
      out.duplicate_count = { receipts: rs, turns_before: before ? before.n : null, turns_after: after ? after.n : null, marker_turns: after ? after.withMarker : null, reason: before && after ? null : 'thread history not available (no supported observer)' };
      if (rs !== 1 || (after && after.withMarker > 1)) return finish('duplicate', 'receipt changed or more than one turn for this marker');
      if (!before || !after) return finish('unverified', 'receipt verified but thread history is not available: exactly-one-turn is not proven');
      if (after.withMarker !== 1) return finish('unverified', `receipt verified but ${after.withMarker} user-message turns carry the marker in thread history (need exactly 1)`);
      return finish('ok');
    };
    const code = await Promise.race([work(), guardP]); clearTimeout(guard);
    if (consumed) { try { const s2 = loadState(a.state); s2.used[a.marker] = { ...s2.used[a.marker], state: 'done', verdict: out.verdict, finished: now() }; writeAtomic(a.state, JSON.stringify(s2)); } catch { /* the 'consumed' record already blocks re-use */ } }
    return code;
  } catch (e) {
    return finish(consumed ? 'ambiguous' : 'refused', String((e && e.message) || e).slice(0, 200));
  } finally {
    if (guard) clearTimeout(guard);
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
