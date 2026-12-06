#!/usr/bin/env node
// desktop-adapter-kit.mjs — verification kit for the Codex Desktop A2A adapter (README.md beside this file).
// Run with `node` from a clone of this repository branch. Uses only Node built-ins and the repository's own adapter code. No PowerShell.
//
//   node desktop-adapter-kit.mjs probe      --thread <UUID> [--codex <abs path to codex(.exe)>] [--codex-home <dir>] [--sock <path>]
//   node desktop-adapter-kit.mjs queue-test --thread <UUID> --transport bundled-cli|socket|proxy --state loaded|busy|unloaded|app-closed
//                                           [--codex <path>; REQUIRED for bundled-cli] [--codex-home <dir>] [--sock <path>] [--count N] [--interval-sec S] [--timeout-sec T]
//                                           [--retract-after-sec S] [--accept-version <exact version string, e.g. 0.174.0-alpha.17>] [--out <dir>]
//   node desktop-adapter-kit.mjs retract    --thread <UUID> --ref <delivery ref printed by queue-test> --transport socket|proxy [--codex <path>] [--sock <path>]
//   node desktop-adapter-kit.mjs clear-ambiguous --state-dir <abs kit-state-* dir> --ref <64 hex>   (operator: forget a blind/ambiguous record after checking Desktop)
//
// probe       READ-ONLY. Lists codex binaries/versions, the CODEX_HOME layout, codex/Desktop processes and their loopback listeners (tasklist/netstat or ps),
//             then asks every reachable app server (control socket, or `codex app-server proxy` on Windows) whether it has the thread loaded. Sends only
//             initialize, thread/loaded/list, thread/read. It starts NO private server. Writes kit-probe-<ts>.json (home paths redacted).
// queue-test  ONE WRITE PER SAMPLE: the adapter's thread/queue/add of a pointer (opaque id + marker; no message text) into exactly --thread, after you type
//             the last 6 characters of that thread id. ONE connection is opened for the whole run and polled every >= 2 s. Measures receipt->turn-start and
//             receipt->turn-complete latency, counts duplicates and misses. It NEVER retracts on its own unless you pass --retract-after-sec; a pointer that
//             did not start stays queued and the exact manual retract command is printed. Writes kit-queue-<ts>.json in the evidence-matrix format.
// bundled-cli (PRIMARY path for the Windows Store Desktop): the write is `<--codex binary> queue --thread <uuid> --message <pointer>` (argv array, no shell,
//             no --resume/--remote/--no-daemon). The binary's version (`--version`) is recorded in the evidence row. The thread is OBSERVED through the
//             control socket / proxy when one answers; when none does the run is BLIND: the outcome is `unknown` (never "not started") and you confirm in
//             the Desktop window. Blind runs are allowed for --state loaded|busy only.
// retract     Deletes ONLY the queued item carrying the marker of the given delivery ref.
//
// EXPERIMENTAL embedded mode (a private `codex app-server` on your real CODEX_HOME) is OFF and not part of any step. Upstream `codex queue` forbids that
// combination and nobody has shown it safe. It runs only with --allow-embedded-experimental AND explicit --codex AND --desktop-codex-version, and is
// refused when any daemon/control socket answers. See docs/a2a-codex-desktop.md, section Experimental: embedded.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, writeFileSync, mkdirSync, readFileSync, statSync, realpathSync } from 'node:fs';
import { join, isAbsolute, dirname, resolve } from 'node:path';
import { homedir, platform as osPlatform, release, arch } from 'node:os';
import { createInterface } from 'node:readline';
import { randomBytes, createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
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
const thread = opt('thread'); if (!['probe', 'queue-test', 'retract', 'clear-ambiguous'].includes(mode)) usage();
if (argv.includes('--try-embedded')) usage('--try-embedded was removed: embedded mode is experimental and off by default (see --allow-embedded-experimental in the header)');
if (thread !== null && !UUID_RE.test(thread)) usage('--thread must be the exact thread id (uuid), never a title');
const codexHome = opt('codex-home') || process.env.CODEX_HOME || join(PLAT === 'win32' ? (process.env.USERPROFILE || HOME) : HOME, '.codex');
const sock = opt('sock') || join(codexHome, 'app-server-control', 'app-server-control.sock');
for (const [k, v] of [['codex-home', codexHome], ['sock', sock], ['codex', opt('codex')]]) if (v && !isAbsolute(v)) usage(`--${k} must be an absolute path`);
if (opt('accept-version') !== null && !D.SEMVER_RE.test(opt('accept-version'))) usage('--accept-version must be a full version exactly as the binary prints it (X.Y.Z or X.Y.Z-prerelease, e.g. 0.174.0-alpha.17); it matches that exact string. A bare X.Y.Z admits every build of that core. Minimum 0.148.0');

// --codex is spawned directly (argv array, no shell): it must be an absolute path to an existing REGULAR FILE (.exe on Windows), and `--version` must answer.
// Only the direct child is ever killed on a timeout; grandchildren it may have started are not reached.
let CODEX = null; let CODEX_VERSION = null;
if (opt('codex') && mode !== 'clear-ambiguous') {
  let real; try { real = realpathSync(opt('codex')); if (!statSync(real).isFile()) throw new Error('not a regular file'); } catch (e) { usage(`--codex must be an existing regular file (${redact(e.message)})`); }
  if (PLAT === 'win32' && !/\.exe$/i.test(real)) usage('--codex must be a .exe on Windows (.cmd, .bat and .ps1 are refused: they need a shell)');
  const vr = spawnSync(real, ['--version'], { encoding: 'utf-8', timeout: 10000, killSignal: 'SIGKILL', windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'ignore'] });
  CODEX_VERSION = vr.status === 0 ? ((String(vr.stdout).match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/) || [null])[0]) : null;
  if (!CODEX_VERSION) usage(`--codex ${redact(real)}: \`--version\` did not answer with a version (exit ${vr.status}${vr.error ? `, ${vr.error.code || 'error'}` : ''}); refusing`);
  CODEX = real; console.log(`codex binary: ${redact(CODEX)} (${CODEX_VERSION})`);
}

function embeddedGuard(what) {
  if (!flag('allow-embedded-experimental')) usage('embedded is EXPERIMENTAL and off: add --allow-embedded-experimental (upstream codex queue forbids it; nobody has shown it safe)');
  if (!CODEX) usage('embedded needs an explicit --codex <absolute path> (never found via PATH)');
  if (!/^\d+\.\d+\.\d+$/.test(opt('desktop-codex-version') || '')) usage('embedded needs --desktop-codex-version X.Y.Z (the codex version bundled with the running Desktop; Help, About)');
  console.log(`EXPERIMENTAL embedded mode (${what}): starts ONE private codex app-server on your real CODEX_HOME; refused if any daemon/control socket answers.`);
}
function locateCodex() {
  const found = new Set(); if (CODEX) found.add(CODEX);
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
  const cfg = { transport, socket: sock, codexBin: codexBin || undefined, codexHome: opt('codex-home') || undefined, allowEmbeddedExperimental: transport === 'embedded', desktopCodexVersion: opt('desktop-codex-version') || undefined, maxEmbeddedSpawns: 1, bindings: { kit: thread || '00000000-0000-4000-8000-000000000000' }, strictVersion: false, acceptedVersions: acceptVersion ? [acceptVersion] : undefined };
  if (transport === 'socket' && PLAT === 'win32') return { transport, reachable: false, reason: 'node cannot dial AF_UNIX on Windows; use proxy' };
  if (transport !== 'socket' && !codexBin) return { transport, reachable: false, reason: 'no codex binary (pass --codex)' };
  let rpc; try { rpc = await D.connectDesktopRpc(cfg, { platform: PLAT, timeoutMs: 8000 }); } catch (e) { return { transport, reachable: false, reason: redact(e.message).slice(0, 200) }; }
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
  if (backed) return { backing: 'control-socket app server', transport: backed.transport, decides: `adapter transport "${backed.transport}" can queue into this thread; Step 3 (queue-test --transport ${backed.transport})` };
  const exists = looks.find((l) => l.reachable && l.thread && l.thread.exists);
  const desktopUp = (procs.procs || []).some((p) => /codex|chatgpt/i.test(p.image || p.comm || ''));
  if (exists && desktopUp) return { backing: 'Desktop-private app server (not on any reachable control socket)', transport: null, decides: 'NOT wakeable through socket/proxy. Do not run queue-test. The only remaining route is the experimental embedded mode, which upstream forbids; report this JSON to the Codex developer and wait for their answer' };
  if (exists) return { backing: 'none loaded (thread exists in the store; Desktop closed or thread unloaded)', transport: null, decides: 'nothing holds the thread on a reachable server; queue-test via socket/proxy would be refused (state unloaded: queued, not started)' };
  if (!looks.some((l) => l.reachable)) return { backing: 'unknown (no app server reachable)', transport: null, decides: 'start Desktop, or pass --codex (on Windows --codex is required for the proxy)' };
  return { backing: 'thread not found', transport: null, decides: 'wrong thread id or a different CODEX_HOME' };
}

// a probe result is only reusable for the SAME CODEX_HOME + exact thread id
const probeKey = () => createHash('sha256').update(`${resolve(codexHome)}|${String(thread).toLowerCase()}`).digest('hex');
const SAVED_PROBE_MAX_MS = 10 * 60 * 1000;
// --state unloaded / app-closed queue into a thread this server does not hold. That is exactly what a Desktop-PRIVATE thread looks like too (the
// two-owner pattern upstream forbids). So refuse unless a Desktop-attached control-socket server held/holds this thread: seen in THIS run, or in a saved
// probe (same CODEX_HOME + thread id, not older than 10 minutes) whose verdict was "control-socket app server".
async function unloadedGate(transport) {
  const l = await look(transport === 'bundled-cli' ? (PLAT === 'win32' ? 'proxy' : 'socket') : transport, CODEX, opt('accept-version'));
  if (l.reachable && l.thread && l.thread.loadedHere) return { ok: true, via: 'probe in this run' };
  const dir = opt('out') || process.cwd(); const key = probeKey(); let why = 'no recent saved probe for this CODEX_HOME and thread id';
  try {
    for (const f of readdirSync(dir).filter((n) => /^kit-probe-\d+\.json$/.test(n))) {
      let p; try { p = JSON.parse(readFileSync(join(dir, f), 'utf-8')); } catch { continue; }
      if (p.probeKey !== key) continue;
      if (!(Number.isFinite(p.atMs) && Date.now() - p.atMs <= SAVED_PROBE_MAX_MS && p.atMs <= Date.now() + 60000)) { why = `saved probe ${f} is older than 10 minutes`; continue; }
      if (p.verdict?.backing === 'control-socket app server') return { ok: true, via: `saved probe ${f}` };
      why = `saved probe ${f} says: ${p.verdict?.backing}`;
    }
  } catch {}
  return { ok: false, why: `${why}; this run: ${l.reachable ? (l.thread?.exists ? 'thread exists but is not loaded on the control-socket server' : 'thread not found') : (l.reason || 'no server reachable')}` };
}

async function probe() {
  const codexes = locateCodex(); const bin = CODEX || codexes[0]?.path || null;
  const procs = processes();
  const looks = [];
  if (PLAT !== 'win32') looks.push(await look('socket', null, opt('accept-version')));
  if (bin) looks.push(await look('proxy', bin, opt('accept-version')));
  if (flag('allow-embedded-experimental')) { embeddedGuard('probe'); looks.push(await look('embedded', bin, opt('accept-version'))); }
  const rep = { kit: 'codex-desktop-adapter probe', at: new Date().toISOString(), atMs: Date.now(), probeKey: thread ? probeKey() : null, os: { platform: PLAT, release: release(), arch: arch() }, node: process.version,
    thread: tid(thread), codex: codexes.map((c) => ({ path: redact(c.path), version: c.version })), layout: layout(), processes: procs, appServers: looks, verdict: verdict(looks, procs) };
  const out = opt('out') || process.cwd(); const f = join(out, `kit-probe-${Date.now()}.json`); writeFileSync(f, JSON.stringify(rep, null, 2));
  console.log(JSON.stringify(rep, null, 2)); console.log(`\nwritten: ${redact(f)}`);
}

// A scripted retract needs an observation server (control socket or proxy). A BLIND run has none, so the only honest instruction is the manual one.
const retractCmd = (transport, dref, isBlind = false) => isBlind ? `(no socket/proxy answered, so no command can retract it) open the thread in Desktop and delete the queued item containing the marker ${D.markerFor('kit', dref)}` : `node desktop-adapter-kit.mjs retract --thread ${thread} --ref ${dref} --transport ${transport}${CODEX ? ` --codex "${CODEX}"` : ''}${opt('sock') ? ` --sock "${opt('sock')}"` : ''}`;
const kitCfg = (transport, extra = {}) => ({ transport, socket: sock, codexBin: CODEX || undefined, codexHome: opt('codex-home') || undefined, bindings: { kit: thread.toLowerCase() }, acceptedVersions: opt('accept-version') ? [opt('accept-version')] : undefined, strictVersion: opt('accept-version') ? true : false, maxQueued: 1, ...extra });

async function retractMode() {
  if (!thread) usage('--thread is required');
  const transport = opt('transport'); if (!['socket', 'proxy', 'bundled-cli'].includes(transport)) usage('--transport socket|proxy|bundled-cli (retract observes through the socket/proxy)');
  const dref = opt('ref'); if (!/^[0-9a-f]{64}$/.test(dref || '')) usage('--ref must be the 64-hex delivery ref printed by queue-test');
  const typed = await ask('Type the LAST 6 characters of the thread id to confirm the retract: ');
  if (typed.toLowerCase() !== thread.slice(-6).toLowerCase()) { console.log('not confirmed: nothing was changed.'); process.exit(3); }
  const a = new D.CodexDesktopAdapter(kitCfg(transport, { stateDir: join(opt('out') || process.cwd(), `kit-state-retract-${Date.now()}`) }), { platform: PLAT });
  console.log(JSON.stringify(await a.retract({ identity: 'kit', delivery_ref: dref })));
}

async function clearAmbiguousMode() {
  const dir = opt('state-dir'); const dref = opt('ref');
  if (!dir || !isAbsolute(dir)) usage('--state-dir <absolute path of the kit-state-* directory of the run> is required');
  if (!/^[0-9a-f]{64}$/.test(dref || '')) usage('--ref must be the 64-hex delivery ref');
  console.log('This forgets the ambiguous record for that ref. Only do it after you opened the Desktop thread and verified the pointer is NOT there; otherwise a later submit queues a second one.');
  const typed = await ask('Type CLEAR to confirm: '); if (typed !== 'CLEAR') { console.log('not confirmed: nothing was changed.'); process.exit(3); }
  const a = new D.CodexDesktopAdapter({ transport: 'bundled-cli', stateDir: dir }, { platform: PLAT });
  console.log(JSON.stringify(a.clearAmbiguous({ identity: 'kit', delivery_ref: dref })));
}

async function queueTest() {
  if (!thread) usage('--thread is required');
  const transport = opt('transport'); if (!['socket', 'proxy', 'bundled-cli'].includes(transport)) usage('--transport bundled-cli|socket|proxy (embedded is experimental and not a kit step; see the header)');
  if (transport === 'bundled-cli' && !CODEX) usage('--transport bundled-cli needs --codex <absolute path of the Desktop-bundled codex binary>');
  const state = opt('state'); if (!['loaded', 'busy', 'unloaded', 'app-closed'].includes(state)) usage('--state loaded|busy|unloaded|app-closed (what YOU set up before running)');
  const count = Math.max(1, Math.min(50, Number(opt('count', '1')) || 1)); const interval = Math.max(5, Number(opt('interval-sec', '20')) || 20) * 1000; const timeout = Math.max(10, Number(opt('timeout-sec', '180')) || 180) * 1000;
  const retractAfter = Math.max(0, Number(opt('retract-after-sec', '0')) || 0) * 1000;   // 0 = never retract automatically
  if (state === 'unloaded' || state === 'app-closed') {
    const g = await unloadedGate(transport);
    if (!g.ok) { console.log(`REFUSED (nothing was sent): --state ${state} needs proof that a Desktop-attached control-socket server holds this thread. ${g.why}.\nA thread the control socket does not hold looks exactly like a Desktop-PRIVATE thread, and queueing into it would give it two owners (upstream forbids that). Run \`probe --thread <id>\` while the thread is loaded and idle, then rerun this within 10 minutes with the same --out directory and --codex-home.`); process.exit(4); }
    console.log(`state ${state} allowed (${g.via}).`);
  }
  console.log(`About to queue ${count} pointer(s) into thread ${tid(thread)} via ${transport} (state you set up: ${state}).`);
  console.log('Each pointer is: an opaque test id + marker + fixed instructions. No other text. No turn/start, no overrides, no approvals answered.');
  console.log('A pointer that does not start stays QUEUED (it is not retracted for you); the exact retract command is printed per sample.');
  const typed = await ask(`Type the LAST 6 characters of the thread id to confirm (anything else aborts): `);
  if (typed.toLowerCase() !== thread.slice(-6).toLowerCase()) { console.log('not confirmed: nothing was sent.'); process.exit(3); }
  const stateDir = join(opt('out') || process.cwd(), `kit-state-${Date.now()}`);
  const a = new D.CodexDesktopAdapter(kitCfg(transport, { queueWhenUnloaded: state !== 'loaded' && state !== 'busy', allowBlindQueue: transport === 'bundled-cli' && (state === 'loaded' || state === 'busy'), stateDir }), { platform: PLAT });
  const samples = []; const pending = []; let pr = {}; let rpcVersion = null; let blind = false;
  const POLL_MS = 2000;   // never faster: every poll is a request on the user's real app server
  try {
    // ONE connection for the whole run (probe, submits, polling, duplicate counting, retract). bundled-cli without any answering server runs BLIND.
    const body = async (rpc) => {
      rpcVersion = rpc ? rpc.version : null;
      pr = await a.probe('kit');
      if (!rpc) { blind = true; console.log('observation unavailable: no control-socket/proxy server answers, so this run is BLIND (the outcome of each sample will be `unknown`; confirm in the Desktop window).'); }
      for (let i = 0; i < count; i++) {
        const dref = randomBytes(32).toString('hex'); const s = { n: i + 1, ref: dref };
        const t0 = Date.now(); const r = await a.submit({ identity: 'kit', delivery_ref: dref, prompt_ref: 'kit-no-prompt' });
        s.submit = { accepted: r.accepted, ambiguous: !!r.ambiguous, busy: !!r.busy, stalled: !!r.stalled, note: r.note, error: r.error ? redact(r.error).slice(0, 200) : undefined, ms: Date.now() - t0 };
        if (r.ambiguous) {
          const rc = await a.reconcile({ identity: 'kit', delivery_ref: dref }); s.reconcile = rc.result;
          if (rc.result === 'found') { r.accepted = true; r.queue_receipt = rc.queue_receipt; r.native_turn_ref = rc.native_turn_ref; }
          else { s.retractCommand = retractCmd(transport, dref, blind); pending.push(s.retractCommand); console.log(`OUTCOME UNKNOWN (reconcile: ${rc.result}); the pointer MAY still be queued. To take it back: ${s.retractCommand}`); }
        }
        if (r.accepted) {
          const tAcc = Date.now(); let started = null; let done = null; let last = null;
          while (Date.now() - tAcc < timeout) {
            last = await a.status(r.native_turn_ref ? { native_turn_ref: r.native_turn_ref } : { queue_receipt: r.queue_receipt });
            if (last.native_turn_ref && started === null) { started = Date.now() - tAcc; r.native_turn_ref = last.native_turn_ref; }
            if (last.status === 'completed' || last.status === 'failed') { done = Date.now() - tAcc; break; }
            if (last.observation_unavailable) { s.observation = 'unavailable'; break; }
            if (last.stalled) { s.stalled = last.detail; break; }
            if (last.connection_lost) {   // never "not started": the connection died, so we do not know. Reconnect once per loss, else stop watching.
              s.connectionLosses = (s.connectionLosses || 0) + 1;
              if (s.connectionLosses > 3 || !(await a.reconnect())) { s.connectionLost = last.detail; break; }
              continue;
            }
            if (retractAfter && started === null && Date.now() - tAcc >= retractAfter) break;
            await sleep(POLL_MS);
          }
          s.receiptToTurnStartMs = started; s.receiptToTurnEndMs = done; s.finalStatus = last?.status || 'unknown';
          if (started === null && s.observation === 'unavailable') {
            s.note = 'unknown: observation unavailable (blind); confirm in the Desktop window whether the pointer ran'; s.finalStatus = 'unknown';
            s.retractCommand = retractCmd(transport, dref, true); pending.push(s.retractCommand);
            console.log(`OBSERVATION UNAVAILABLE for this sample: outcome unknown (not counted as "not started"). Check the Desktop thread. To take it back: ${s.retractCommand}`);
          } else if (started === null && s.connectionLost) {
            s.note = 'unknown: connection lost while watching; the pointer may still be queued'; s.finalStatus = 'unknown'; s.retractCommand = retractCmd(transport, dref, blind); pending.push(s.retractCommand);
            console.log(`CONNECTION LOST (status unknown, NOT counted as "not started"); the pointer may still be queued. To take it back: ${s.retractCommand}`);
          } else if (started === null) {
            s.miss = true; s.note = 'queued, not started';
            if (retractAfter) s.retract = await a.retract({ identity: 'kit', delivery_ref: dref });
            else { s.retractCommand = retractCmd(transport, dref, blind); pending.push(s.retractCommand); console.log(`NOT started; still queued. To take it back: ${s.retractCommand}`); }
          }
          // duplicates: how many turns carry this marker? (same connection)
          if (rpc) try { const th = (await rpc.request('thread/read', { threadId: thread.toLowerCase(), includeTurns: true }))?.thread; const mk = D.markerFor('kit', dref); s.turnsWithMarker = (th?.turns || []).filter((t) => (t.items || []).some((it) => it.type === 'userMessage' && JSON.stringify(it).includes(mk))).length; } catch (e) { s.turnsWithMarker = `unreadable: ${redact(e.message).slice(0, 80)}`; }
        }
        s.unknown = blind || !!s.connectionLost || s.observation === 'unavailable' || !!(s.reconcile && s.reconcile !== 'found' && !s.submit.accepted);
        samples.push(s); console.log(JSON.stringify(s));
        if (i + 1 < count) await sleep(interval);
      }
    };
    if (transport === 'bundled-cli' && !(await a.observable())) await body(null); else await a.withConnection(body);
  } catch (e) { console.log(`run aborted: ${redact(e.message).slice(0, 200)} (nothing further was sent)`); }
  if (pending.length) { console.log(`\nPointers that may still be queued (${pending.length}). Retract commands:`); for (const c of pending) console.log(`  ${c}`); }
  const lat = samples.map((s) => s.receiptToTurnStartMs).filter((x) => typeof x === 'number'); const rlat = samples.map((s) => s.receiptToTurnEndMs).filter((x) => typeof x === 'number');
  const visible = await ask('Did the pointer turn(s) appear in the ORIGINAL Desktop thread window (y = live, reload = only after reopening, n = not there, other = a different thread)? ');
  const rep = { kit: 'codex-desktop-adapter queue-test', at: new Date().toISOString(), os: { platform: PLAT, release: release(), arch: arch() }, node: process.version,
    row: { tier: (blind || samples.some((s) => s.unknown)) ? 'unknown' : state === 'loaded' ? 'supported (loaded-and-idle wake)' : state === 'busy' ? 'supported only if every pointer ran after the human turn' : state === 'app-closed' ? 'queued, not started (may be delivered when the thread is next resumed; NOT a wake; capability no)' : 'queued, not started (NOT a wake; wake_unloaded queue_only)',
      platform: PLAT, transport, state, appServerVersion: rpcVersion || (transport === 'bundled-cli' ? null : pr.version) || null, binaryVersion: transport === 'bundled-cli' ? (await a.cliVersion()) : null, codexVersionAtLaunch: CODEX_VERSION, observation: blind ? 'unavailable' : 'available', codex: CODEX ? redact(CODEX) : null, thread: tid(thread), threadContinuity: visible || 'unanswered',
      samples: samples.length, accepted: samples.filter((s) => s.submit.accepted || s.reconcile === 'found').length, misses: samples.filter((s) => s.miss).length, unknownOutcomes: samples.filter((s) => s.unknown).length, tierNote: (blind || samples.some((s) => s.unknown)) ? 'tier is unknown: at least one sample could not be observed (blind run, lost connection or unresolved submit); the state label alone proves nothing' : undefined, retractCommands: pending,
      duplicates: samples.filter((s) => typeof s.turnsWithMarker === 'number' && s.turnsWithMarker > 1).length,
      receiptToTurnStartMs: { median: median(lat), p95: p95(lat) }, receiptToTurnEndMs: { median: median(rlat), p95: p95(rlat) } },
    probe: { ok: pr.ok, state: pr.state || null, reason: pr.reason ? redact(pr.reason) : undefined }, capabilitiesAsConfigured: a.capabilities(), samples };
  const out = opt('out') || process.cwd(); const f = join(out, `kit-queue-${Date.now()}.json`); writeFileSync(f, JSON.stringify(rep, null, 2));
  console.log(JSON.stringify(rep.row, null, 2)); console.log(`\nwritten: ${redact(f)}`);
}

if (mode === 'probe') await probe(); else if (mode === 'retract') await retractMode(); else if (mode === 'clear-ambiguous') await clearAmbiguousMode(); else await queueTest();
process.exit(0);
