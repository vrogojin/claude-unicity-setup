// a2a-hook-exec.mjs - run ONE daemon hook (on-dm.sh / on-group-message.sh) as a child process and report its outcome. The daemon's intake scheduler
// (a2a-intake-sched.mjs) decides WHEN; the per-record lock and the termination protocol (a2a-hook-term.mjs) decide when a run may be re-run.
//
//   runHook(hookPath, message, projectDir, opts) -> { ok, reason, spawnAt, closeAt, timing, termination? }
//       ok = exit 0. reason: hook_not_found | spawn_failed | hook_error | hook_exit_<n> | hook_timeout. On hook_timeout the result resolves at the
//       timeout (the scheduler slot is free) and `termination` is the promise of the termination protocol ({state:'gone'|'held'}); the caller keeps the
//       record's lock until it settles. A normal exit ('close') is the proof that the run is over.
//       opts: execTag (passed as `--a2a-exec=<tag>`, the identity every process of the run carries on its command line), timeoutMs,
//       onSpawn(pid), terminate(execBase) -> Promise<{state}> (default: the protocol with the default operations), log.
//   drainHooks(graceMs, killMs) -> true when every in-flight run is over (waited for, else terminated and PROVEN gone within killMs).
//   timing: the `A2A_TIMING <src> k=v ...` lines the hooks print on stderr (counts and times only, never content), parsed.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { makeOps, terminateExecution } from './a2a-hook-term.mjs';
import { hookBashArgs, hookSpawnEnv } from './a2a-hook-env.mjs';

// A hang ceiling, not a latency target: native Windows pays about 125 ms per process event, so a hook takes tens of seconds there.
export const hookTimeoutMs = (env = process.env, platform = process.platform) => { const v = parseInt(env.A2A_HOOK_TIMEOUT_MS || '', 10); return Number.isFinite(v) && v > 0 ? v : platform === 'win32' ? 180000 : 60000; };
export const HOOK_TIMEOUT_MS = hookTimeoutMs();
export const newExecTag = () => randomBytes(8).toString('hex');
// A group id is only ever signalled when it is a real hook group we created: never 0/1 (-1 = every process) and never our own group.
export const safeGroup = (pgid) => Number.isInteger(pgid) && pgid > 1 && pgid !== process.pid;
const defaultLog = (m) => console.log(`[${new Date().toISOString()}] ${m}`);

const inflightHooks = new Map();   // pid -> { done: Promise (child closed AND any termination settled), terminate(): Promise<{state}> }
export function inflightHookCount() { return inflightHooks.size; }

export function parseTimingLine(line) {
  const m = /^A2A_TIMING (\w+)((?: [\w.-]+=[^\s]*)*)\s*$/.exec(line);
  if (!m) return null;
  const fields = {};
  for (const kv of m[2].trim().split(' ').filter(Boolean)) { const i = kv.indexOf('='); fields[kv.slice(0, i)] = kv.slice(i + 1); }
  return { src: m[1], fields };
}

export async function drainHooks(graceMs, killMs = 3000) {
  const closed = () => Promise.all([...inflightHooks.values()].map((e) => e.done));
  const within = (p, ms) => { let t; return Promise.race([p.then((v) => v, () => null), new Promise((r) => { t = setTimeout(() => r(null), ms); })]).finally(() => clearTimeout(t)); };
  if (!inflightHooks.size) return true;
  if ((await within(closed().then(() => true), graceMs)) === true) return true;
  const proofs = await within(Promise.all([...inflightHooks.values()].map((e) => e.terminate())), killMs);
  if (!proofs || proofs.some((r) => r.state !== 'gone')) return false;
  return (await within(closed().then(() => true), killMs)) === true;
}

// The ONE resolution of a configured hook path (relative paths are relative to the project): runHook executes it, the daemon derives the hook's state dir from it.
export const resolveHookPath = (projectDir, hookPath) => resolve(projectDir, hookPath);

export function runHook(hookPath, messageJson, projectDir, opts = {}) {
  const { execTag = null, timeoutMs = HOOK_TIMEOUT_MS, log = defaultLog } = opts;
  return new Promise((resolveP) => {
    const fullPath = resolveHookPath(projectDir, hookPath);
    if (!existsSync(fullPath)) {
      log(`Hook not found: ${fullPath}`);
      return resolveP({ ok: false, reason: 'hook_not_found' });
    }
    const spawnAt = Date.now();
    let child;
    try {
      child = spawn('bash', hookBashArgs(fullPath, execTag ? [`--a2a-exec=${execTag}`] : []), {
        env: hookSpawnEnv(process.env, { CLAUDE_PROJECT_DIR: projectDir }),   // bash -p + scrubbed env: docs/a2a-hook-threat-model.md
        stdio: ['pipe', 'ignore', 'pipe'],
        detached: true,    // own process group, so a timeout kills the hook AND the classifier it spawned
      });
    } catch (e) {
      log(`Failed to run hook ${hookPath}: ${e.message}`);
      return resolveP({ ok: false, reason: 'spawn_failed' });
    }
    let stderr = ''; let lineBuf = ''; const timing = [];
    let done = false; let termP = null;
    const execBase = () => ({ pid: child.pid, pgid: child.pid, execTag, startedAtMs: spawnAt, pidStart: null, childOpen: () => child.exitCode === null && child.signalCode === null });   // not REAPED (Node reaps on 'exit', which precedes 'close' by as long as a descendant holds stderr)
    const terminate = () => {
      termP ??= (async () => (opts.terminate || ((e) => terminateExecution(e, { ops: makeOps() })))(execBase()))().catch(() => ({ state: 'held', reason: 'terminate_failed' }));
      return termP;
    };
    if (child.pid) {
      const closeP = new Promise((r) => { child.once('close', r); child.once('error', r); });
      inflightHooks.set(child.pid, { done: closeP.then(() => termP).then(() => { inflightHooks.delete(child.pid); }), terminate });
      try { if (opts.onSpawn && opts.onSpawn(child.pid, { childOpen: () => child.exitCode === null && child.signalCode === null }) === false) terminate(); } catch {}   // false = the caller could not record the run: terminate it now
    }
    const finish = (r) => { if (done) return; done = true; clearTimeout(timer); resolveP({ spawnAt, closeAt: Date.now(), timing, ...r }); };
    const timer = setTimeout(() => finish({ ok: false, reason: 'hook_timeout', termination: terminate() }), timeoutMs);
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 8192) stderr += chunk;
      lineBuf += chunk; let i;
      while ((i = lineBuf.indexOf('\n')) >= 0) { const t = parseTimingLine(lineBuf.slice(0, i)); if (t && timing.length < 8) timing.push(t); lineBuf = lineBuf.slice(i + 1); }
      if (lineBuf.length > 4096) lineBuf = '';
    });
    child.stdin.on('error', () => {});
    child.on('error', (err) => { log(`Hook error (${hookPath}): ${err.message}`); finish({ ok: false, reason: 'hook_error' }); });
    child.on('close', (code) => {
      const t = parseTimingLine(lineBuf.trim()); if (t && timing.length < 8) timing.push(t);
      // stderr carries operational conditions (lock timeout, reset state file), never message bodies, but is still truncated and logged on one line.
      const trimmed = stderr.split('\n').filter((l) => !l.startsWith('A2A_TIMING ')).join('\n').trim();
      if (trimmed) log(`Hook stderr (${hookPath}): ${trimmed.slice(0, 500).replace(/\n/g, ' | ')}`);
      finish(code === 0 ? { ok: true } : { ok: false, reason: `hook_exit_${code}` });
    });
    try { child.stdin.write(JSON.stringify(messageJson)); child.stdin.end(); } catch {}
  });
}
