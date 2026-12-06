#!/usr/bin/env node
// desktop-adapter-kit.mjs — verification kit for the Codex Desktop A2A adapter (README.md beside this file).
// Run with `node` from a clone of this repository branch. Uses only Node built-ins and the repository's own adapter code. No PowerShell.
//
//   node desktop-adapter-kit.mjs probe      --thread <UUID> [--codex <abs path to codex(.exe)>] [--codex-home <dir>] [--sock <path>] [--try-embedded]
//   node desktop-adapter-kit.mjs queue-test --thread <UUID> --transport socket|proxy|embedded --state loaded|busy|unloaded|app-closed
//                                           [--codex <path>] [--codex-home <dir>] [--sock <path>] [--count N] [--interval-sec S] [--timeout-sec T]
//                                           [--accept-version X.Y.Z] [--out <dir>]
//
// probe       READ-ONLY. Lists codex binaries/versions, the CODEX_HOME layout, codex/Desktop processes and their loopback listeners (tasklist/netstat or ps),
//             then asks every reachable app server (control socket, or `codex app-server proxy` on Windows) whether it has the thread loaded. Sends only
//             initialize, thread/loaded/list, thread/read. --try-embedded also starts a PRIVATE `codex app-server` on stdio (read-only calls) to see whether
//             the thread exists in the store at all. Writes kit-probe-<ts>.json (home paths redacted). Answers: WHICH app server backs the Desktop thread?
// queue-test  ONE WRITE PER SAMPLE: the adapter's thread/queue/add of a pointer (opaque id + marker; no message text) into exactly --thread, after you type
//             the last 6 characters of that thread id. Measures receipt->turn-start and receipt->turn-complete latency, counts duplicates and misses, and
//             retracts its OWN item if it never starts. Writes kit-queue-<ts>.json in the evidence-matrix format.
import { execFileSync } from 'node:child_process';
import { existsSync, writeFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join, isAbsolute, dirname, resolve } from 'node:path';
import { homedir, platform as osPlatform, release, arch } from 'node:os';
import { createInterface } from 'node:readline';
import { randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..', '..');
const D = await import(pathToFileURL(join(REPO, 'lib', 'a2a-adapters', 'codex-desktop.mjs')).href);
const PLAT = process.env.KIT_PLATFORM || osPlatform();
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const argv = process.argv.slice(2); const mode = argv[0];
const opt = (k, d = null) => { const i = argv.indexOf(`--${k}`); return i > 0 && i + 1 < argv.length ? argv[i + 1] : d; };
const flag = (k) => argv.includes(`--${k}`);
const HOME = homedir();
const redact = (s) => String(s ?? '').split(HOME).join('~').replace(/(sk-|Bearer\s+)[A-Za-z0-9._-]+/g, '$1[redacted]');
const tid = (t) => (t ? `${t.slice(0, 8)}…${t.slice(-6)}` : null);
const median = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const p95 = (a) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf-8', timeout: 10000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };
// one persistent line reader (works for a terminal and for piped input); EOF answers '' (= not confirmed)
let RL = null; const lines = []; const waiters = []; let eof = false;
const ask = (q) => {
  if (!RL) { RL = createInterface({ input: process.stdin }); RL.on('line', (l) => { const w = waiters.shift(); if (w) w(l.trim()); else lines.push(l.trim()); }); RL.on('close', () => { eof = true; while (waiters.length) waiters.shift()(''); }); }
  process.stdout.write(q);
  if (lines.length) return Promise.resolve(lines.shift());
  if (eof) return Promise.resolve('');
  return new Promise((res) => waiters.push(res));
};

function usage(msg) { if (msg) console.error(`error: ${msg}`); console.error('usage: node desktop-adapter-kit.mjs probe|queue-test --thread <UUID> [...]   (see README.md)'); process.exit(2); }
const thread = opt('thread'); if (!['probe', 'queue-test'].includes(mode)) usage();
if (thread !== null && !UUID_RE.test(thread)) usage('--thread must be the exact thread id (uuid), never a title');
const codexHome = opt('codex-home') || process.env.CODEX_HOME || join(PLAT === 'win32' ? (process.env.USERPROFILE || HOME) : HOME, '.codex');
const sock = opt('sock') || join(codexHome, 'app-server-control', 'app-server-control.sock');
for (const [k, v] of [['codex-home', codexHome], ['sock', sock], ['codex', opt('codex')]]) if (v && !isAbsolute(v)) usage(`--${k} must be an absolute path`);

function locateCodex() {
  const found = new Set(); if (opt('codex')) found.add(opt('codex'));
  const out = PLAT === 'win32' ? run('where', ['codex']) : run('which', ['-a', 'codex']);
  for (const l of out.split(/\r?\n/)) if (l.trim()) found.add(l.trim());
  return [...found].map((p) => ({ path: p, version: (run(p, ['--version']).match(/\d+\.\d+\.\d+[^\s]*/) || [null])[0] }));
}
function processes() {
  if (PLAT === 'win32') {
    const rows = run('tasklist', ['/fo', 'csv', '/nh']).split(/\r?\n/).map((l) => l.split('","').map((x) => x.replace(/^"|"$/g, ''))).filter((r) => /codex|chatgpt/i.test(r[0] || ''));
    const pids = new Set(rows.map((r) => r[1]));
    const listen = run('netstat', ['-ano', '-p', 'tcp']).split(/\r?\n/).filter((l) => /LISTENING/i.test(l)).map((l) => l.trim().split(/\s+/)).filter((c) => pids.has(c[c.length - 1])).map((c) => ({ local: c[1], pid: c[c.length - 1] }));
    return { procs: rows.map((r) => ({ image: r[0], pid: r[1] })), loopbackListeners: listen };
  }
  const rows = run('ps', ['-axo', 'pid=,ppid=,comm=']).split('\n').map((l) => l.trim().split(/\s+/)).filter((c) => c.length >= 3 && /codex|chatgpt/i.test(c.slice(2).join(' ')));
  return { procs: rows.map((c) => ({ pid: c[0], ppid: c[1], comm: redact(c.slice(2).join(' ')).slice(0, 80) })), loopbackListeners: 'not collected on this platform (use lsof -nP -iTCP -sTCP:LISTEN manually if needed)' };
}
function layout() {
  const f = (p) => { try { const s = statSync(p); return s.isSocket?.() ? 'socket' : s.isDirectory() ? 'dir' : 'file'; } catch { return 'absent'; } };
  return { codexHome: redact(codexHome), controlSocket: { path: redact(sock), kind: f(sock) }, daemonPid: f(join(codexHome, 'app-server-daemon', 'app-server.pid')), daemonSettings: f(join(codexHome, 'app-server-daemon', 'settings.json')) };
}
// read-only look through one transport
async function look(transport, codexBin, acceptVersion) {
  const cfg = { transport, socket: sock, codexBin: codexBin || undefined, codexHome: opt('codex-home') || undefined, allowEmbeddedServer: transport === 'embedded', bindings: { kit: thread || '00000000-0000-4000-8000-000000000000' }, strictVersion: false, acceptedVersions: acceptVersion ? [acceptVersion] : undefined };
  if (transport === 'socket' && PLAT === 'win32') return { transport, reachable: false, reason: 'node cannot dial AF_UNIX on Windows; use proxy' };
  if (transport !== 'socket' && !codexBin) return { transport, reachable: false, reason: 'no codex binary (pass --codex)' };
  let rpc; try { rpc = await D.connectDesktopRpc(cfg, { platform: PLAT, timeoutMs: 8000 }); } catch (e) { return { transport, reachable: false, reason: redact(e.message).slice(0, 160) }; }
  try {
    const loadedAll = []; let cursor = null; for (let i = 0; i < 20; i++) { const l = await rpc.request('thread/loaded/list', cursor ? { cursor } : {}); loadedAll.push(...(l?.data || [])); cursor = l?.nextCursor; if (!cursor) break; }
    const out = { transport, reachable: true, version: rpc.version, loadedCount: loadedAll.length };
    if (!thread) out.loadedThreadIds = loadedAll.slice(0, 20);   // ids only (no titles/previews), to help you pick the exact id
    if (thread) { const st = await D.threadState(rpc, thread.toLowerCase()); out.thread = { exists: st.exists, loadedHere: st.loaded, status: st.status || null, ephemeral: st.ephemeral || false, activeFlags: st.flags || [] }; }
    return out;
  } catch (e) { return { transport, reachable: true, error: redact(e.message).slice(0, 160) }; } finally { rpc.close(); }
}
function verdict(looks, procs) {
  const backed = looks.find((l) => l.reachable && l.thread && l.thread.loadedHere && l.transport !== 'embedded');
  if (backed) return { backing: 'control-socket app server', transport: backed.transport, decides: `adapter transport "${backed.transport}" can queue into this thread; run queue-test` };
  const exists = looks.find((l) => l.reachable && l.thread && l.thread.exists);
  const desktopUp = (procs.procs || []).some((p) => /codex|chatgpt/i.test(p.image || p.comm || ''));
  if (exists && desktopUp) return { backing: 'Desktop-private app server (not on any reachable control socket)', transport: 'embedded (opt-in, unproven)', decides: 'only the durable-queue (embedded) path can reach it; run queue-test --transport embedded only if you accept that' };
  if (exists) return { backing: 'none loaded (thread exists in the store; Desktop closed or thread unloaded)', transport: null, decides: 'test the unloaded / app-closed rows' };
  if (!looks.some((l) => l.reachable)) return { backing: 'unknown (no app server reachable)', transport: null, decides: 'start Desktop, pass --codex, or add --try-embedded' };
  return { backing: 'thread not found', transport: null, decides: 'wrong thread id or a different CODEX_HOME' };
}

async function probe() {
  const codexes = locateCodex(); const bin = opt('codex') || codexes[0]?.path || null;
  const procs = processes();
  const looks = [];
  if (PLAT !== 'win32') looks.push(await look('socket', null, opt('accept-version')));
  if (bin) looks.push(await look('proxy', bin, opt('accept-version')));
  if (flag('try-embedded') && bin) looks.push(await look('embedded', bin, opt('accept-version')));
  const rep = { kit: 'codex-desktop-adapter probe', at: new Date().toISOString(), os: { platform: PLAT, release: release(), arch: arch() }, node: process.version,
    thread: tid(thread), codex: codexes.map((c) => ({ path: redact(c.path), version: c.version })), layout: layout(), processes: procs, appServers: looks, verdict: verdict(looks, procs) };
  const out = opt('out') || process.cwd(); const f = join(out, `kit-probe-${Date.now()}.json`); writeFileSync(f, JSON.stringify(rep, null, 2));
  console.log(JSON.stringify(rep, null, 2)); console.log(`\nwritten: ${redact(f)}`);
}

async function queueTest() {
  if (!thread) usage('--thread is required');
  const transport = opt('transport'); if (!['socket', 'proxy', 'embedded'].includes(transport)) usage('--transport socket|proxy|embedded');
  const state = opt('state'); if (!['loaded', 'busy', 'unloaded', 'app-closed'].includes(state)) usage('--state loaded|busy|unloaded|app-closed (what YOU set up before running)');
  const count = Math.max(1, Math.min(50, Number(opt('count', '1')) || 1)); const interval = Math.max(5, Number(opt('interval-sec', '20')) || 20) * 1000; const timeout = Math.max(10, Number(opt('timeout-sec', '180')) || 180) * 1000;
  console.log(`About to queue ${count} pointer(s) into thread ${tid(thread)} via ${transport} (state you set up: ${state}).`);
  console.log('Each pointer is: an opaque test id + marker + fixed instructions. No other text. No turn/start, no overrides, no approvals answered.');
  const typed = await ask(`Type the LAST 6 characters of the thread id to confirm (anything else aborts): `);
  if (typed.toLowerCase() !== thread.slice(-6).toLowerCase()) { console.log('not confirmed: nothing was sent.'); process.exit(3); }
  const stateDir = join(opt('out') || process.cwd(), `kit-state-${Date.now()}`);
  const a = new D.CodexDesktopAdapter({ transport, socket: transport === 'embedded' ? undefined : sock, codexBin: opt('codex') || undefined, codexHome: opt('codex-home') || undefined, allowEmbeddedServer: transport === 'embedded', queueWhenUnloaded: state !== 'loaded' && state !== 'busy', bindings: { kit: thread.toLowerCase() }, acceptedVersions: opt('accept-version') ? [opt('accept-version')] : undefined, strictVersion: opt('accept-version') ? true : false, maxQueued: 1, stateDir }, { platform: PLAT });
  const pr = await a.probe('kit');
  const samples = [];
  for (let i = 0; i < count; i++) {
    const dref = randomBytes(32).toString('hex'); const s = { n: i + 1, ref: dref.slice(0, 12) };
    const t0 = Date.now(); const r = await a.submit({ identity: 'kit', delivery_ref: dref, prompt_ref: 'kit-no-prompt' });
    s.submit = { accepted: r.accepted, ambiguous: !!r.ambiguous, busy: !!r.busy, error: r.error ? redact(r.error).slice(0, 160) : undefined, ms: Date.now() - t0 };
    if (r.ambiguous) { const rc = await a.reconcile({ identity: 'kit', delivery_ref: dref }); s.reconcile = rc.result; if (rc.result === 'found') { r.accepted = true; r.queue_receipt = rc.queue_receipt; r.native_turn_ref = rc.native_turn_ref; } }
    if (r.accepted) {
      const tAcc = Date.now(); let started = null; let done = null; let last = null;
      while (Date.now() - tAcc < timeout) {
        last = await a.status(r.native_turn_ref ? { native_turn_ref: r.native_turn_ref } : { queue_receipt: r.queue_receipt });
        if (last.native_turn_ref && started === null) { started = Date.now() - tAcc; r.native_turn_ref = last.native_turn_ref; }
        if (last.status === 'completed' || last.status === 'failed') { done = Date.now() - tAcc; break; }
        await sleep(250);
      }
      s.receiptToTurnStartMs = started; s.receiptToTurnEndMs = done; s.finalStatus = last?.status || 'unknown';
      if (started === null) { s.miss = true; s.retract = await a.retract({ identity: 'kit', delivery_ref: dref }); }
      // duplicates: how many turns carry this marker?
      try { const rpc = await D.connectDesktopRpc(a.cfg, { platform: PLAT }); try { const th = (await rpc.request('thread/read', { threadId: thread.toLowerCase(), includeTurns: true }))?.thread; const mk = D.markerFor('kit', dref); s.turnsWithMarker = (th?.turns || []).filter((t) => (t.items || []).some((it) => it.type === 'userMessage' && JSON.stringify(it).includes(mk))).length; } finally { rpc.close(); } } catch (e) { s.turnsWithMarker = `unreadable: ${redact(e.message).slice(0, 80)}`; }
    }
    samples.push(s); console.log(JSON.stringify(s));
    if (i + 1 < count) await sleep(interval);
  }
  const lat = samples.map((s) => s.receiptToTurnStartMs).filter((x) => typeof x === 'number'); const rlat = samples.map((s) => s.receiptToTurnEndMs).filter((x) => typeof x === 'number');
  const visible = await ask('Did the pointer turn(s) appear in the ORIGINAL Desktop thread window (y = live, reload = only after reopening, n = not there, other = a different thread)? ');
  const rep = { kit: 'codex-desktop-adapter queue-test', at: new Date().toISOString(), os: { platform: PLAT, release: release(), arch: arch() }, node: process.version,
    row: { platform: PLAT, transport, state, appServerVersion: pr.version || null, codex: opt('codex') ? redact(opt('codex')) : null, thread: tid(thread), threadContinuity: visible || 'unanswered',
      samples: samples.length, accepted: samples.filter((s) => s.submit.accepted || s.reconcile === 'found').length, misses: samples.filter((s) => s.miss).length,
      duplicates: samples.filter((s) => typeof s.turnsWithMarker === 'number' && s.turnsWithMarker > 1).length,
      receiptToTurnStartMs: { median: median(lat), p95: p95(lat) }, receiptToTurnEndMs: { median: median(rlat), p95: p95(rlat) } },
    probe: { ok: pr.ok, state: pr.state || null, reason: pr.reason ? redact(pr.reason) : undefined }, capabilitiesAsConfigured: a.capabilities(), samples };
  const out = opt('out') || process.cwd(); const f = join(out, `kit-queue-${Date.now()}.json`); writeFileSync(f, JSON.stringify(rep, null, 2));
  console.log(JSON.stringify(rep.row, null, 2)); console.log(`\nwritten: ${redact(f)}`);
}

if (mode === 'probe') await probe(); else await queueTest();
process.exit(0);
