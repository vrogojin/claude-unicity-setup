// pilot-runner.mjs - ONE gated, noninteractive Codex Desktop pilot run (P1, idle thread only). Docs: README.md next to this file.
// Never reads stdin, never touches the network, never parses peer text. Uses lib/a2a-adapters/codex-desktop.mjs (bundled-cli) for every thread action.
// Exit codes: 0 ok | 2 refused | 3 timeout | 4 ambiguous | 5 duplicate.
import { readFileSync, existsSync, statSync, readdirSync, openSync, writeSync, fsyncSync, closeSync, renameSync, unlinkSync, constants as FS } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { isAbsolute, join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const FIXTURE_SHA256 = 'e76e186f9fca309b8cb75844566d2b40d670d77179782ccdad7a4d1d0bf527e2';
const MARKER_RE = /^CHAIN-P[0-9]+-[0-9a-f]{8}$/, REF_RE = /^[A-Za-z0-9._-]{8,64}$/, UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, HEX64 = /^[0-9a-f]{64}$/;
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

// receipt file -> {ref, uuid, noteSha}. Format ASSUMED (unverified against the real fixture server): JSON {ref, uuid, note | note_sha256, ts}
function readReceipts(dir) {
  const out = [];
  for (const f of readdirSync(dir)) {
    if (!f.endsWith('.json')) continue;
    try { const r = JSON.parse(readFileSync(join(dir, f), 'utf-8')); const noteSha = HEX64.test(String(r.note_sha256 || '')) ? r.note_sha256.toLowerCase() : (typeof r.note === 'string' ? sha(r.note) : null); out.push({ file: f, ref: r.ref, uuid: r.uuid, noteSha }); } catch { /* unreadable receipt: not counted */ }
  }
  return out;
}

export async function main(argv, deps = {}) {
  const out = { pilot: 'P1', verdict: 'refused', reason: null, adapter_sha256: null, queue_accepted: null, completion_verified: { ok: false }, duplicate_count: null, native_start: 'unmeasured' };
  const log = deps.err || ((s) => process.stderr.write(s + '\n'));
  const finish = (verdict, reason) => { out.verdict = verdict; out.reason = reason || null; (deps.out || ((s) => process.stdout.write(s + '\n')))(JSON.stringify(out)); log(`pilot ${out.pilot} ${verdict}${reason ? `: ${reason}` : ''}`); return CODES[verdict]; };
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
    const pairs = readJson(a.pairs, 'pairs file');
    if (!Array.isArray(pairs) || !pairs.some((p) => p && p.marker === a.marker && p.ref === a.ref)) return finish('refused', 'marker/ref pair is not in the pre-issued file');
    takeLock(`${a.state}.lock`); lock = `${a.state}.lock`;   // only a lock WE created is ever removed
    const st = loadState(a.state);
    if (st.used[a.marker] || Object.values(st.used).some((u) => u.ref === a.ref)) return finish('refused', 'pair already used (state file); a used pair is never re-sent');
    // 4. adapter (bundled-cli); the queued text is the FIXED template, swapped in for the adapter's own pointer text at the one `queue` spawn
    const mod = await import(pathToFileURL(adapterPath).href);
    const TEMPLATE = (m) => `${a.marker} ${a.ref} [a2a-ref:${m}]\nFixed pilot instruction: call the MCP tool fixture_read, then call the MCP tool fixture_receipt with note exactly equal to ${a.marker}. Do nothing else.`;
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
    const deadline = Date.now() + a.timeoutSec * 1000; let submitting = true;
    const body = (async () => {
      const r = await adapter.submit({ identity: 'pilot', delivery_ref: a.ref, prompt_ref: a.ref });
      submitting = false;
      if (!r.accepted) return r.ambiguous ? finish('ambiguous', `submit ambiguous: ${String(r.error).slice(0, 160)} (no retry; pair stays consumed)`) : finish('refused', `submit refused: ${String(r.error).slice(0, 160)}`);
      out.queue_accepted = { ts: now() };
      const mh = sha(a.marker); const poll = deps.pollMs || 500; let ok = null;
      for (; Date.now() < deadline;) {
        if (a.observe === 'auto' && out.native_start === 'unmeasured') { try { const s = await adapter.status({ queue_receipt: r.queue_receipt }); if (s && s.native_turn_ref) out.native_start = { observed_at: now(), source: 'adapter observer' }; } catch { /* observation is optional */ } }
        ok = readReceipts(b.receiptDir).find((x) => x.ref === a.ref && x.uuid === b.threadId && x.noteSha === mh);
        if (ok) break; await sleep(poll);
      }
      if (!ok) return finish('timeout', 'no verified completion receipt before the deadline');
      out.completion_verified = { ok: true, ts: now(), receipt: ok.file, uuid_match: true, ref_match: true, note_sha256: ok.noteSha };
      await sleep(deps.settleMs ?? 3000);   // let a duplicate turn show itself
      const rs = readReceipts(b.receiptDir).filter((x) => x.ref === a.ref || x.noteSha === mh).length; const after = a.observe === 'auto' ? await turnsOf(a.marker) : null;
      out.duplicate_count = { receipts: rs, turns_before: before ? before.n : null, turns_after: after ? after.n : null, marker_turns: after ? after.withMarker : null, reason: before && after ? null : 'thread history not exposed (no observer)' };
      return (rs > 1 || (after && after.withMarker > 1)) ? finish('duplicate', 'more than one receipt or turn for this marker') : finish('ok');
    })();
    const guard = new Promise((res) => { const t = setTimeout(() => res(submitting ? finish('ambiguous', 'deadline during submit (no retry; pair stays consumed)') : finish('timeout', 'overall deadline')), a.timeoutSec * 1000 + 2000); t.unref?.(); });
    const code = await Promise.race([body, guard]);
    try { const s2 = loadState(a.state); s2.used[a.marker] = { ...s2.used[a.marker], state: 'done', verdict: out.verdict, finished: now() }; writeAtomic(a.state, JSON.stringify(s2)); } catch { /* the 'consumed' record already blocks re-use */ }
    return code;
  } catch (e) {
    return finish(consumed ? 'ambiguous' : 'refused', String((e && e.message) || e).slice(0, 200));
  } finally {
    try { adapter && adapter.close(); } catch { /* closing only */ }
    if (lock) { try { unlinkSync(lock); } catch { /* lock already gone */ } }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) { main(process.argv.slice(2)).then((c) => process.exit(c), (e) => { process.stderr.write(`fatal ${String(e && e.message).slice(0, 200)}\n`); process.exit(2); }); }
