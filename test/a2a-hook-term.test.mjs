// a2a-hook-term.test.mjs - the hook termination protocol and the platform pieces under it, with FAKE process tables (an injected platform and an injected
// PowerShell/taskkill runner, so the Windows decision logic runs on any OS), real POSIX processes for the POSIX operations, and the HookRunner lock rules.
// Hermetic: no network, no identity, no relay. The real Windows behaviour (CIM, taskkill, timings) is the operator's gate (docs/a2a-wake.md "Hook pipeline").
// Run: node test/a2a-hook-term.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync as readFileSync2, rmSync, chmodSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { processStateAsync, killVerifiedAsync, processCreationTicksAsync, findTaggedAsync, defaultRunAsync, findRealJq, installJqReal, JQ_PROBE_EXPECT, PS_FIND_SCRIPT, PS_KILL_SCRIPT } from '../lib/a2a-platform.mjs';
import { makeOps, terminateExecution, watchHeld, execFromLockRecord } from '../lib/a2a-hook-term.mjs';
import { HookRunner } from '../lib/a2a-hook-run.mjs';
import { IntakeScheduler } from '../lib/a2a-intake-sched.mjs';
import { runHook, drainHooks, hookTimeoutMs, parseTimingLine } from '../lib/a2a-hook-exec.mjs';
import { acquireHookLock, acquireHookLockAsync, hookLockState, releaseHookLock } from '../lib/sphere-daemon.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'a2a-hook-term-'));
const kids = [];
process.on('exit', () => { for (const p of kids) { try { process.kill(-p, 'SIGKILL'); } catch {} try { process.kill(p, 'SIGKILL'); } catch {} } try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
async function until(fn, ms, what) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await sleep(30); } }
const FAST = { sleep: async () => {}, settleMs: 0, backoffMs: [0] };

// ---- a fake Windows process table behind an injected PowerShell runner. PowerShell is SIMULATED: the fake recognizes the script by its output marker and
// answers from the table; what it does check is the CONTRACT of the kill script (it only acts when the expected creation ticks equal the live ones, and
// `taskkill` is never used), not the script's PowerShell syntax (that is the real-Windows gate). ----
function winSim(list) {
  const procs = new Map(list.map((p) => [p.pid, { alive: true, resist: 0, cmd: '', ppid: 0, startMs: 1e12, ...p, ticks: String(p.ticks ?? p.pid * 1e6 + 6e17) }]));
  const sim = { procs, calls: [], failQuery: false, killLog: [], afterTicksQuery: null };
  const tree = (pid) => { const out = []; for (const p of procs.values()) if (p.alive && p.ppid === pid) out.push(p.pid, ...tree(p.pid)); return out; };
  sim.run = async (cmd, args, env) => {
    sim.calls.push([cmd, ...args.slice(0, 2)]);
    if (cmd === 'taskkill') return { status: 1, stdout: '' };   // never expected: the kill is ONE script that holds the handle
    if (sim.failQuery) return { status: 2, stdout: '' };
    const script = args[args.length - 1]; const needle = env?.A2A_PS_NEEDLE || '';
    if (script === PS_KILL_SCRIPT) {
      const p = procs.get(Number(env.A2A_KILL_PID)); if (!p || !p.alive) return { status: 0, stdout: 'QUERYOK:GONE\n' };
      if (p.ticks !== env.A2A_KILL_TICKS) return { status: 0, stdout: 'QUERYOK:NOTOURS\n' };
      sim.killLog.push(p.pid); let k = 0;
      for (const q of tree(p.pid).map((x) => procs.get(x))) { if (q.resist > 0) q.resist--; else { q.alive = false; k++; } }
      if (p.resist > 0) p.resist--; else p.alive = false;
      return { status: 0, stdout: `QUERYOK:KILLED:${k}\n` };
    }
    if (script.includes('QUERYOK:TREE')) {
      const pid = Number(/\$set\[(\d+)\]/.exec(script)[1]); const r = procs.get(pid); const ra = r?.alive;
      const tagged = needle ? [...procs.values()].filter((p) => p.alive && p.cmd.includes(needle)).length : 0;
      return { status: 0, stdout: `QUERYOK:TREE:${ra ? 1 : 0}:${ra ? r.startMs : 0}:${tree(pid).length}:${tagged}\n` };
    }
    if (script.includes('QUERYOK:TICKS')) {
      const p = procs.get(Number(/Get-Process -Id (\d+)/.exec(script)[1]));
      const out = p?.alive ? { status: 0, stdout: `QUERYOK:TICKS:${p.ticks}\n` } : { status: 0, stdout: 'QUERYOK:NONE\n' };
      if (sim.afterTicksQuery) { const f = sim.afterTicksQuery; sim.afterTicksQuery = null; f(); }
      return out;
    }
    if (script === PS_FIND_SCRIPT) return { status: 0, stdout: `QUERYOK:PIDS:${[...procs.values()].filter((p) => p.alive && needle && p.cmd.includes(needle)).map((p) => `${p.pid}@${p.ticks}`).join(',')}\n` };
    return { status: 1, stdout: '' };
  };
  return sim;
}
const winOps = (sim) => makeOps({ platform: 'win32', run: sim.run });
const TAG = '0123456789abcdef';
const execOf = (p, extra = {}) => ({ pid: p.pid, pgid: p.pid, pidStart: `win:${p.ticks}`, execTag: TAG, startedAtMs: p.startMs, childOpen: () => false, ...extra });

console.log('==============================================================');
console.log(' A2A HOOK TERMINATION PROTOCOL (hermetic)');
console.log('==============================================================');
console.log('-- Windows operations against a fake process table');
await t('whole tree dies through ONE verifying script (never taskkill), then a successful query proves it gone', async () => {
  const sim = winSim([{ pid: 100, cmd: `bash on-dm.sh --a2a-exec=${TAG}` }, { pid: 101, ppid: 100, cmd: 'bash classify-inbound.sh' }, { pid: 102, ppid: 101, cmd: 'node a2a-inbox.mjs' }]);
  const r = await terminateExecution(execOf(sim.procs.get(100)), { ops: winOps(sim), ...FAST });
  assert.equal(r.state, 'gone'); assert.deepEqual(sim.killLog, [100]); assert.ok(!sim.calls.some((c) => c[0] === 'taskkill'));
  assert.ok([...sim.procs.values()].every((p) => !p.alive));
});
await t('partial kill: a surviving process is retried, and only then is the run gone', async () => {
  const sim = winSim([{ pid: 100, cmd: `bash on-dm.sh --a2a-exec=${TAG}` }, { pid: 101, ppid: 100, cmd: `bash x --a2a-exec=${TAG}`, resist: 2 }]);
  const sleeps = []; const r = await terminateExecution(execOf(sim.procs.get(100)), { ops: winOps(sim), ...FAST, sleep: async (ms) => { sleeps.push(ms); }, backoffMs: [2000, 4000, 8000] });
  assert.equal(r.state, 'gone'); assert.ok(r.attempts >= 2, `attempts ${r.attempts}`); assert.ok(sleeps.includes(2000), 'backoff 2 s between attempts');
});
await t('a query that fails is UNKNOWN: held, never gone', async () => {
  const sim = winSim([{ pid: 100, cmd: `bash on-dm.sh --a2a-exec=${TAG}` }]); sim.failQuery = true;
  const r = await terminateExecution(execOf(sim.procs.get(100)), { ops: winOps(sim), ...FAST });
  assert.equal(r.state, 'held');
});
await t('an UNREADABLE creation identity is unknown: nothing is killed, nothing is released (not "gone")', async () => {
  const sim = winSim([{ pid: 100, cmd: `bash on-dm.sh --a2a-exec=${TAG}` }]);
  const real = sim.run; sim.run = async (c, a, e) => (a[a.length - 1].includes('QUERYOK:TICKS') ? { status: 2, stdout: '' } : real(c, a, e)); const ops = winOps(sim);
  assert.equal(await ops.identity(execOf(sim.procs.get(100))), 'unknown');
  const r = await terminateExecution(execOf(sim.procs.get(100)), { ops, ...FAST });
  assert.deepEqual([r.state, r.reason], ['held', 'identity_unknown']); assert.deepEqual(sim.killLog, []); assert.equal(sim.procs.get(100).alive, true);
  assert.equal(await makeOps({ platform: 'win32', run: async () => ({ status: 0, stdout: 'QUERYOK:NONE\n' }) }).identity(execOf(sim.procs.get(100))), 'gone', 'an explicit "no such process" is a different answer');
});
await t('a process that cannot be killed ends in held after the attempts (never gone)', async () => {
  const sim = winSim([{ pid: 100, cmd: `bash on-dm.sh --a2a-exec=${TAG}`, resist: 99 }]);
  const r = await terminateExecution(execOf(sim.procs.get(100)), { ops: winOps(sim), ...FAST, maxAttempts: 3 });
  assert.deepEqual([r.state, r.reason, r.attempts], ['held', 'still_alive', 3]);
});
await t('identity mismatch (a reused pid): the pid is NOT killed; a tag-bearing process is', async () => {
  const sim = winSim([{ pid: 100, cmd: 'notepad.exe', ticks: 111111111111111111 }, { pid: 200, cmd: `bash classify-inbound.sh --a2a-exec=${TAG}`, ppid: 7 }]);
  const exec = execOf(sim.procs.get(100), { pidStart: 'win:999999999999999999', startedAtMs: 1e12 - 60000 });   // recorded identity differs from the live pid's
  const r = await terminateExecution(exec, { ops: winOps(sim), ...FAST });
  assert.equal(sim.procs.get(100).alive, true, 'the stranger on the recycled pid is untouched'); assert.ok(!sim.killLog.includes(100));
  assert.equal(sim.procs.get(200).alive, false, 'the tagged process was killed');
  assert.equal(r.state, 'gone', 'the stranger is not part of the run: its root start time is outside the tolerance');
});
await t('check-to-kill race: the pid is reused AFTER the identity query; the kill script sees other ticks and touches nothing', async () => {
  const sim = winSim([{ pid: 100, cmd: `bash on-dm.sh --a2a-exec=${TAG}` }]); const p = sim.procs.get(100);
  sim.afterTicksQuery = () => { p.ticks = '999999999999999999'; p.cmd = 'notepad.exe'; };   // the process died and a stranger took the pid right after the check
  const exec = execOf(p, { startedAtMs: 1e12 - 60000 });
  await terminateExecution(exec, { ops: winOps(sim), ...FAST, maxAttempts: 1 });
  assert.deepEqual(sim.killLog, [], 'the verification and the kill are one script: a changed identity means no kill'); assert.equal(p.alive, true);
});
await t('tag-discovered processes are killed with the identity found at discovery: a reused pid survives', async () => {
  const sim = winSim([{ pid: 300, cmd: `bash classify-inbound.sh --a2a-exec=${TAG}`, ppid: 7 }]); const p = sim.procs.get(300);
  const ops = winOps(sim); const recs = await ops.findTagged(TAG); assert.deepEqual(recs, [{ pid: 300, id: `win:${p.ticks}` }]);
  p.ticks = '888888888888888888';   // the discovered process exited and its pid now belongs to a stranger
  await ops.killTagged(recs); assert.equal(p.alive, true); assert.deepEqual(sim.killLog, []);
});
await t('a crash in the spawn window (no pid recorded): the run is found and killed by its tag', async () => {
  const sim = winSim([{ pid: 300, cmd: `bash on-dm.sh --a2a-exec=${TAG}` }, { pid: 301, ppid: 300, cmd: 'bash classify-inbound.sh' }]);
  const r = await terminateExecution(execFromLockRecord({ phase: 'spawning', pgid: null, execTag: TAG, spawnAt: 1e12, t: 1e12 }), { ops: winOps(sim), ...FAST });
  assert.equal(r.state, 'gone'); assert.equal(sim.procs.get(300).alive, false);
});
await t('the lock record maps to the execution it describes', () => {
  const e = execFromLockRecord({ pgid: 4242, pgidStart: 'win:5', execTag: TAG, spawnAt: 7, t: 9 });
  assert.deepEqual([e.pid, e.pgid, e.pidStart, e.execTag, e.startedAtMs, e.childOpen()], [4242, 4242, 'win:5', TAG, 7, false]);
});
await t('a stuck PowerShell does not stall the event loop (async, bounded): 1.5 s query, lag < 150 ms, result unknown', async () => {
  const slow = (cmd, args, env, o) => defaultRunAsync(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], env, { ...o, timeoutMs: 1500 });
  let last = Date.now(); let worst = 0; const iv = setInterval(() => { const n = Date.now(); worst = Math.max(worst, n - last - 10); last = n; }, 10);
  const t0 = Date.now(); const st = await processStateAsync(4242, { run: slow, sessionId: TAG }); const tk = await killVerifiedAsync(4242, '638000000000000000', { run: slow });
  clearInterval(iv);
  assert.equal(st, 'unknown'); assert.equal(tk, 'unknown'); assert.ok(Date.now() - t0 >= 1400, 'it really waited'); assert.ok(worst < 150, `event loop lag ${worst} ms`);
});
await t('async parsers: ticks (found / none / unknown), kill outcomes, find-tagged (win32 + posix), odd output is null/unknown', async () => {
  const ok = (stdout) => async () => ({ status: 0, stdout });
  assert.equal(await processCreationTicksAsync(5, { run: ok('QUERYOK:TICKS:638000000000000000\n') }), '638000000000000000');
  assert.equal(await processCreationTicksAsync(5, { run: ok('QUERYOK:NONE\n') }), false); assert.equal(await processCreationTicksAsync(5, { run: ok('garbage') }), null);
  assert.equal(await processCreationTicksAsync(5, { run: async () => ({ status: 2, stdout: '' }) }), null);
  for (const [out, want] of [['QUERYOK:KILLED:3', 'killed'], ['QUERYOK:GONE', 'gone'], ['QUERYOK:NOTOURS', 'notours'], ['QUERYOK:KILLED:x', 'unknown'], ['', 'unknown']]) assert.equal(await killVerifiedAsync(5, '638000000000000000', { run: ok(out) }), want, out);
  assert.equal(await killVerifiedAsync(5, 'abc', { run: ok('QUERYOK:KILLED:1') }), 'unknown', 'a malformed identity is never sent'); assert.equal(await killVerifiedAsync(1, '638000000000000000', { run: ok('QUERYOK:KILLED:1') }), 'unknown');
  assert.deepEqual(await findTaggedAsync(TAG, { platform: 'win32', run: ok('QUERYOK:PIDS:12@638000000000000001,34@638000000000000002\n') }), [{ pid: 12, id: 'win:638000000000000001' }, { pid: 34, id: 'win:638000000000000002' }]);
  assert.deepEqual(await findTaggedAsync(TAG, { platform: 'win32', run: ok('QUERYOK:PIDS:\n') }), []);
  assert.equal(await findTaggedAsync(TAG, { platform: 'win32', run: ok('QUERYOK:PIDS:12\n') }), null, 'a pid without its identity is not accepted');
  assert.equal(await findTaggedAsync(TAG, { platform: 'win32', run: async () => ({ status: 2, stdout: '' }) }), null);
  assert.equal(await findTaggedAsync('short', { platform: 'linux', run: ok('') }), null, 'a malformed tag is never searched for');
  const psRun = async (cmd, args) => (args[0] === '-A' ? { status: 0, stdout: `  99999991 99999990 bash x --a2a-exec=${TAG}\n  99999992 99999992 sleep 5\n` } : { status: 0, stdout: 'Thu Dec 11 11:35:41 2026 99999990\n' });
  assert.deepEqual(await findTaggedAsync(TAG, { platform: 'linux', run: psRun }), [{ pid: 99999991, pgid: 99999990, id: 'ps:Thu Dec 11 11:35:41 2026' }], 'pid, process group and creation identity');
});
await t('the kill script takes its input only from the environment and the expected ticks must be exactly equal', () => {
  assert.ok(PS_KILL_SCRIPT.includes('$env:A2A_KILL_PID') && PS_KILL_SCRIPT.includes('$env:A2A_KILL_TICKS') && PS_KILL_SCRIPT.includes('$ticks -ne $want'));
  assert.ok(!/taskkill/i.test(PS_KILL_SCRIPT)); assert.ok(PS_KILL_SCRIPT.includes('[void]$proc.Handle'), 'the handle is opened before anything is compared');
});

console.log('-- the real jq (win32)');
await t('findRealJq skips the shim directory and installJqReal exports only after a passing probe', async () => {
  const sep = ';'; const env = { Path: 'C:\\hooks\\shim;C:\\jq;C:\\other' };
  const isExe = (p) => p === 'C:\\hooks\\shim\\jq.exe' || p === 'C:\\jq\\jq.exe';
  assert.equal(findRealJq('C:\\hooks\\shim', { env, platform: 'win32', delimiter: sep, isExe }), 'C:\\jq\\jq.exe');
  const e1 = { ...env }; const good = async (cmd, args) => { assert.deepEqual(args.slice(0, 2), ['-b', '-n']); return { status: 0, stdout: JQ_PROBE_EXPECT }; };
  assert.equal(await installJqReal('C:\\hooks', { env: e1, platform: 'win32', delimiter: sep, isExe, run: good }), 'C:\\jq\\jq.exe');
  assert.deepEqual([e1.A2A_JQ_REAL, e1.A2A_JQ_SHIM_MODE], ['C:\\jq\\jq.exe', 'binary']);
  const e2 = { ...env }; assert.equal(await installJqReal('C:\\hooks', { env: e2, platform: 'win32', delimiter: sep, isExe, run: async () => ({ status: 2, stdout: '' }) }), null);   // a jq that rejects -b
  assert.equal(e2.A2A_JQ_REAL, undefined, 'a failed probe exports NEITHER variable (the shim stays in force)'); assert.equal(e2.A2A_JQ_SHIM_MODE, undefined);
  const e3 = { ...env }; assert.equal(await installJqReal('C:\\hooks', { env: e3, platform: 'win32', delimiter: sep, isExe, run: async () => ({ status: 0, stdout: '"a\\rb"\r\n' }) }), null, 'CRLF output fails the probe');
  const e4 = { ...env }; assert.equal(await installJqReal('C:\\hooks', { env: e4, platform: 'linux', isExe, run: good }), null, 'never on POSIX'); assert.equal(e4.A2A_JQ_REAL, undefined);
  assert.equal(findRealJq('C:\\hooks\\shim', { env: { Path: 'C:\\hooks\\shim' }, platform: 'win32', delimiter: sep, isExe }), null, 'only the shim on PATH: no real jq');
  // an INHERITED A2A_JQ_REAL is honoured only after this probe passes
  for (const [what, run, path] of [['a failed probe', async () => ({ status: 2, stdout: '' }), env.Path], ['no jq on PATH', good, 'C:\\hooks\\shim']]) {
    const e = { Path: path, A2A_JQ_REAL: 'C:\\stale\\jq.exe', A2A_JQ_SHIM_MODE: 'binary' };
    assert.equal(await installJqReal('C:\\hooks', { env: e, platform: 'win32', delimiter: sep, isExe, run }), null);
    assert.deepEqual([e.A2A_JQ_REAL, e.A2A_JQ_SHIM_MODE], [undefined, undefined], `${what}: the inherited direct-jq configuration is cleared`);
  }
});

console.log('-- the protocol machine');
await t('identity unreadable: held without a kill; state alive past the deadline: held', async () => {
  const calls = []; const ops = { identity: async () => 'unknown', killRoot: async () => calls.push('kill'), killTagged: async () => {}, findTagged: async () => [], state: async () => 'alive' };
  assert.equal((await terminateExecution({ pid: 5, execTag: TAG }, { ops, ...FAST })).state, 'held'); assert.deepEqual(calls, []);
  const ops2 = { ...ops, identity: async () => 'same' };
  const r = await terminateExecution({ pid: 5, execTag: TAG }, { ops: ops2, ...FAST, backoffMs: [60000], deadlineAt: Date.now() + 1000 });
  assert.deepEqual([r.state, r.reason], ['held', 'still_alive']);
});
await t('watchHeld re-probes and fires onGone exactly once after a proven gone', async () => {
  let state = 'alive'; const ops = { identity: async () => 'same', killRoot: async () => {}, killTagged: async () => {}, findTagged: async () => [], state: async () => state };
  let gone = 0; const cancel = watchHeld({ pid: 5 }, { ops, ...FAST }, { intervalMs: 15, onGone: () => { gone++; } });
  await sleep(100); assert.equal(gone, 0); state = 'gone'; await sleep(100); assert.equal(gone, 1); await sleep(80); assert.equal(gone, 1); cancel();
});

console.log('-- POSIX operations on real processes');
await t('a hook run is killed as a group and proven gone; a setsid-less grandchild does not survive', async () => {
  const p = join(TMP, 'proj'); mkdirSync(join(p, 'h'), { recursive: true });
  writeFileSync(join(p, 'h/hook.sh'), '#!/bin/bash\ncat >/dev/null\nsleep 300 &\nwait\n'); chmodSync(join(p, 'h/hook.sh'), 0o755);
  const r = await runHook('h/hook.sh', { a: 1 }, p, { timeoutMs: 400, execTag: TAG });
  assert.equal(r.reason, 'hook_timeout'); const res = await r.termination; assert.equal(res.state, 'gone');
});
await t('runHook passes the tag on the command line, parses A2A_TIMING and keeps it out of the stderr log', async () => {
  const p = join(TMP, 'proj2'); mkdirSync(join(p, 'h'), { recursive: true }); const out = join(TMP, 'argv');
  writeFileSync(join(p, 'h/hook.sh'), `#!/bin/bash\ncat >/dev/null\necho "$1" > ${out}\necho "A2A_TIMING cls secs=2 verdicts=abc:queued" >&2\necho "note" >&2\n`); chmodSync(join(p, 'h/hook.sh'), 0o755);
  const logs = []; const r = await runHook('h/hook.sh', { a: 1 }, p, { execTag: TAG, log: (m) => logs.push(m) });
  assert.equal(r.ok, true); assert.equal(readFileSync2(out, 'utf-8').trim(), `--a2a-exec=${TAG}`);
  assert.deepEqual(r.timing, [{ src: 'cls', fields: { secs: '2', verdicts: 'abc:queued' } }]);
  assert.ok(logs.every((l) => !l.includes('A2A_TIMING')) && logs.some((l) => l.includes('note')));
  assert.equal(parseTimingLine('A2A_TIMING cls secs=1 x'), null, 'a malformed line is ignored');
});

await t('hook timeout default: 180 s on win32, 60 s elsewhere, A2A_HOOK_TIMEOUT_MS overrides', () => {
  assert.equal(hookTimeoutMs({}, 'win32'), 180000); assert.equal(hookTimeoutMs({}, 'linux'), 60000); assert.equal(hookTimeoutMs({ A2A_HOOK_TIMEOUT_MS: '20000' }, 'win32'), 20000); assert.equal(hookTimeoutMs({ A2A_HOOK_TIMEOUT_MS: 'x' }, 'linux'), 60000);
});
await t('shutdown drain: a run whose termination is NOT proven makes the drain report false', async () => {
  const p = join(TMP, 'proj3'); mkdirSync(join(p, 'h'), { recursive: true });
  writeFileSync(join(p, 'h/hook.sh'), '#!/bin/bash\ncat >/dev/null\nsleep 300\n'); chmodSync(join(p, 'h/hook.sh'), 0o755);
  let pid; const pr = runHook('h/hook.sh', { a: 1 }, p, { terminate: async () => ({ state: 'held', reason: 'state_unknown' }), onSpawn: (x) => { pid = x; kids.push(x); } });
  await sleep(150); assert.equal(await drainHooks(100, 300), false, 'unproven termination');
  process.kill(-pid, 'SIGKILL'); await pr;   // the whole group: the sleep holds stderr open
});

console.log('-- the per-record lock and HookRunner');
const lockDir = () => { const d = mkdtempSync(join(TMP, 'locks-')); return d; };
await t('a lock whose run is in phase held/terminating is never stale or aged out; a live owner keeps it busy', () => {
  const dead = spawnSync('true').pid;   // a pid that no longer exists
  assert.equal(hookLockState({ pid: dead, phase: 'held', t: 0 }, {}), 'orphan');
  assert.equal(hookLockState({ pid: process.pid, phase: 'held', t: 0 }, { selfInflight: true }), 'busy');
  assert.equal(hookLockState({ pid: dead, phase: 'terminating', pgid: 4242, t: 0 }, {}), 'orphan');
  assert.equal(hookLockState({ pid: dead, phase: 'spawning', t: Date.now() }, {}), 'orphan');
  assert.equal(hookLockState({ pid: dead, phase: 'running', pgid: 4242, t: Date.now() }, { platform: 'win32' }), 'orphan', 'no process groups on win32: only the protocol can tell');
});
await t('spawn-window crash: the orphan is found by its tag and killed BEFORE the record is re-run', async () => {
  const dir = lockDir(); const tag = 'feedc0de12345678';
  const stray = spawn('bash', ['-c', 'sleep 300; true', 'x', `--a2a-exec=${tag}`], { stdio: 'ignore', detached: true }); kids.push(stray.pid);
  const dead = spawnSync('true').pid;
  const file = join(dir, 'hook-' + require_sha1('rec-1') + '.hooklock');
  writeFileSync(file, JSON.stringify({ pid: dead, ownerStart: null, execTag: tag, spawnAt: Date.now(), phase: 'spawning', pgid: null, pgidStart: null, t: Date.now(), token: 'old' }));
  const ops = makeOps({});
  const got = await acquireHookLockAsync(dir, 'rec-1', { recover: (owner) => terminateExecution(execFromLockRecord(owner), { ops, settleMs: 100, maxAttempts: 2 }) });
  assert.ok(got.lock, JSON.stringify(got)); await sleep(150);
  assert.ok(!alive(stray.pid), 'the tagged process was killed before the lock was handed over');
  releaseHookLock(got.lock); assert.ok(!existsSync(file));
});
await t('an orphan that cannot be proven gone keeps its lock: held, and the record is never handed out', async () => {
  const dir = lockDir(); const dead = spawnSync('true').pid;
  const grp = spawn('sleep', ['300'], { stdio: 'ignore', detached: true }); kids.push(grp.pid);   // a live process group: the run the dead daemon left behind
  const file = join(dir, 'hook-' + require_sha1('rec-2') + '.hooklock');
  writeFileSync(file, JSON.stringify({ pid: dead, ownerStart: null, execTag: TAG, spawnAt: Date.now(), phase: 'running', pgid: grp.pid, pgidStart: 'lx:1', t: Date.now(), token: 'old' }));
  const got = await acquireHookLockAsync(dir, 'rec-2', { recover: async () => ({ state: 'held', reason: 'state_unknown' }) });
  assert.equal(got.held, true); assert.ok(existsSync(file), 'the lock stays'); assert.equal(acquireHookLock(dir, 'rec-2'), null, 'and a plain acquire cannot take it');
  const g2 = await acquireHookLockAsync(dir, 'rec-2', { recover: async () => ({ state: 'gone' }) }); assert.ok(g2.lock, 'proven gone: taken over');
});

const recoverWith = (ops, extra = {}) => (owner) => terminateExecution(execFromLockRecord(owner), { ops, settleMs: 100, maxAttempts: 2, ...extra });
const writeLock = (dir, id, rec) => { const file = join(dir, 'hook-' + require_sha1(id) + '.hooklock'); writeFileSync(file, JSON.stringify({ pid: spawnSync('true').pid, ownerStart: null, spawnAt: Date.now(), t: Date.now(), token: 'old', pgid: null, pgidStart: null, execTag: null, ...rec })); return file; };
await t('spawn-window crash with an UNTAGGED child in the group: the CHILD dies too before the lock is handed over', async () => {
  const dir = lockDir(); const tag = 'feedc0de12345679'; const pidf = join(TMP, 'child.pid');
  const stray = spawn('bash', ['-c', `sleep 300 & echo $! > ${pidf}; wait`, 'x', `--a2a-exec=${tag}`], { stdio: 'ignore', detached: true }); kids.push(stray.pid);
  const child = Number(await until(() => existsSync(pidf) && readFileSync2(pidf, 'utf-8').trim(), 5000, 'child pid'));
  assert.ok(alive(child) && alive(stray.pid), 'precondition: shell and untagged child run');
  writeLock(dir, 'rec-3', { phase: 'spawning', execTag: tag });
  const got = await acquireHookLockAsync(dir, 'rec-3', { recover: recoverWith(makeOps({})) });
  assert.ok(got.lock, JSON.stringify(got)); await sleep(150);
  assert.ok(!alive(child), 'the untagged child (node/registry/jq in production) is dead: the GROUP was killed and proven');
  assert.ok(!alive(stray.pid), 'and so is the shell'); releaseHookLock(got.lock);
});
await t('a recorded group WITHOUT a start token is still probed: untagged members alive = not proven, the lock stays (held)', async () => {
  const dir = lockDir(); const grp = spawn('bash', ['-c', 'sleep 300 & wait'], { stdio: 'ignore', detached: true }); kids.push(grp.pid);
  const file = writeLock(dir, 'rec-4', { phase: 'running', pgid: grp.pid });
  const got = await acquireHookLockAsync(dir, 'rec-4', { recover: recoverWith(makeOps({}), { settleMs: 20 }) });
  assert.equal(got.held, true, 'never handed out while the group lives'); assert.ok(existsSync(file)); assert.ok(alive(grp.pid), 'and nothing was signalled without an identity');
});
await t('tag-discovered POSIX processes are re-verified right before the kill: a changed identity is never signalled', async () => {
  const tag = 'feedc0de1234567a'; const pr = spawn('bash', ['-c', 'sleep 300; true', 'x', `--a2a-exec=${tag}`], { stdio: 'ignore', detached: true }); kids.push(pr.pid);
  const ops = makeOps({}); const recs = await until(async () => { const r = await ops.findTagged(tag); return r?.length ? r : null; }, 5000, 'tagged process');
  assert.ok(recs.every((r) => Number.isInteger(r.pgid) && typeof r.id === 'string'), 'discovery returns the group and the creation identity');
  await ops.killTagged(recs.map((r) => ({ ...r, id: 'lx:1' }))); await sleep(100); assert.ok(alive(pr.pid), 'a recycled pid (other identity) survives');
  await ops.killTagged(recs); await sleep(150); assert.ok(!alive(pr.pid), 'the verified process (its group) dies');
});
function require_sha1(s) { return spawnSync('node', ['-e', `process.stdout.write(require('crypto').createHash('sha1').update(${JSON.stringify(s)}).digest('hex').slice(0,24))`]).stdout.toString(); }
// alive = signalable and not a zombie (/proc where it exists, `ps` elsewhere)
function alive(pid) {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^ Z/.test(readFileSync2(`/proc/${pid}/stat`, 'utf-8').split(')')[1] || ''); } catch { return !/^Z/.test(spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf-8' }).stdout.trim()); }
}

function fakeRunner({ results }) {
  const events = []; const locks = new Map(); let n = 0;
  const acquire = async (id) => { if (locks.has(id)) return { busy: true }; const lock = { id, rec: { pgidStart: 'lx:1', execTag: TAG }, phases: [], setPgid() {}, setPhase(p) { lock.phases.push(p); }, update() {} }; locks.set(id, lock); return { lock }; };
  const release = (lock) => { locks.delete(lock.id); events.push(`release:${lock.id}`); };
  const runHookFake = async (hookPath, msg, proj, opts) => {
    opts.onSpawn(1234); const r = results[n++] || { ok: true };
    if (r.reason === 'hook_timeout') return { ...r, spawnAt: 1, termination: opts.terminate({ pid: 1234, pgid: 1234, execTag: opts.execTag, startedAtMs: 1, childOpen: () => true }) };
    return { spawnAt: 1, ...r };
  };
  const runner = new HookRunner({ acquire, release, ops: {}, projectDir: '/x', runHook: runHookFake, termDeps: { ...FAST }, heldIntervalMs: 20, notify: (e) => events.push(`${e.type}:${e.id}`) });
  return { runner, events, locks };
}
await t('timeout: the lock is kept until the termination is PROVEN; the record is blocked meanwhile; onReleased fires once', async () => {
  // drive the real machine with ops that need two probes before gone
  let probes = 0; const ops = { identity: async () => 'same', killRoot: async () => {}, killTagged: async () => {}, findTagged: async () => [], state: async () => (++probes >= 2 ? 'gone' : 'alive') };
  const f = fakeRunner({ results: [{ ok: false, reason: 'hook_timeout' }] }); f.runner.ops = ops;
  const released = []; const out = await f.runner.run('rec-a', { hookPath: 'h', message: {}, onReleased: (i) => released.push(i) });
  assert.equal(out.kind, 'blocked'); assert.equal(out.why, 'timeout');
  assert.ok(f.locks.has('rec-a'), 'lock still held right after the timeout'); assert.deepEqual(released, []);
  assert.equal((await f.runner.run('rec-a', { hookPath: 'h', message: {} })).kind, 'busy', 'the same record cannot run meanwhile');
  await sleep(80); assert.equal(released.length, 1); assert.ok(!f.locks.has('rec-a')); assert.equal(f.runner.has('rec-a'), false);
  assert.equal(released[0].result.reason, 'hook_timeout');
});
await t('unknown state: held, degraded notice, never re-run; later proof releases it once', async () => {
  let state = 'unknown'; const ops = { identity: async () => 'same', killRoot: async () => {}, killTagged: async () => {}, findTagged: async () => [], state: async () => state };
  const f = fakeRunner({ results: [{ ok: false, reason: 'hook_timeout' }] }); f.runner.ops = ops;
  const released = []; const out = await f.runner.run('rec-b', { hookPath: 'h', message: {}, onReleased: (i) => released.push(i) });
  assert.equal(out.kind, 'blocked'); await sleep(60);
  assert.ok(f.events.includes('held:rec-b'), 'degraded notice raised'); assert.ok(f.locks.has('rec-b'), 'the lock stays held');
  assert.deepEqual(f.locks.get('rec-b').phases.slice(-1), ['held']);
  assert.equal((await f.runner.run('rec-b', { hookPath: 'h', message: {} })).kind, 'busy', 'a held record is not re-run'); assert.equal(released.length, 0);
  state = 'gone'; await sleep(120);
  assert.equal(released.length, 1, 'proof arrives: released exactly once'); assert.ok(f.events.includes('released:rec-b')); assert.ok(!f.locks.has('rec-b'));
});
await t('a hook that closes by itself releases its lock (close is the proof); a spawn that never happens leaves nothing', async () => {
  const f = fakeRunner({ results: [{ ok: true }] });
  const out = await f.runner.run('rec-c', { hookPath: 'h', message: {} });
  assert.equal(out.kind, 'ran'); assert.ok(!f.locks.has('rec-c')); assert.ok(f.events.includes('release:rec-c'));
});


await t('the gates are asked AGAIN after a slow lock recovery: no spawn when the binding was revoked, shutdown began or the record left `received` meanwhile', async () => {
  for (const why of ['binding', 'shutdown', 'state']) {
    let spawned = 0; const locks = new Map();
    const acquire = async (id) => { await sleep(60); const lock = { id, rec: {}, setPgid() {}, setPhase() {}, update() {} }; locks.set(id, lock); return { lock }; };   // the recovery takes a while
    const runner = new HookRunner({ acquire, release: (l) => locks.delete(l.id), ops: {}, projectDir: '/x', runHook: async () => { spawned++; return { ok: true, spawnAt: 1 }; } });
    let gate = null; const pending = runner.run('rec', { hookPath: 'h', prepare: () => (gate ? { abort: gate } : { message: {} }) });
    gate = why;   // flips while the recovery is still running
    const out = await pending;
    assert.deepEqual([out.kind, out.why, spawned, locks.size], ['aborted', why, 0, 0], why);
  }
  let spawned2 = 0; const r2 = new HookRunner({ acquire: async (id) => ({ lock: { id, rec: {}, setPgid() {}, setPhase() {}, update() {} } }), release() {}, ops: {}, projectDir: '/x', runHook: async () => { spawned2++; return { ok: true, spawnAt: 1 }; } });
  assert.equal((await r2.run('rec', { hookPath: 'h', prepare: () => ({ message: {} }) })).kind, 'ran'); assert.equal(spawned2, 1, 'control: with the gates open it spawns');
});
await t('while a termination is unproven NO new hook starts (global freeze); admission continues; hooks resume only after the proof', async () => {
  let state = 'unknown'; const ops = { identity: async () => 'same', killRoot: async () => {}, killTagged: async () => {}, findTagged: async () => [], state: async () => state };
  const f = fakeRunner({ results: [{ ok: false, reason: 'hook_timeout' }] }); f.runner.ops = ops;
  const started = []; let sched;
  f.runner.notify = (e) => { f.events.push(`${e.type}:${e.id}`); if (e.type === 'released') sched.poke(); };
  sched = new IntakeScheduler({ frozen: () => f.runner.unsettled.size > 0, run: async (e) => {
    started.push(e.id); const out = await f.runner.run(e.id, { hookPath: 'h', message: {}, onReleased: () => sched.unblock(e.id) });
    return out.kind === 'blocked' ? { status: 'blocked' } : { status: 'done' };
  } });
  sched.offer('A'); await sleep(100);
  assert.ok(f.runner.held.has('A'), 'A timed out and is HELD'); assert.equal(sched.offer('B'), 'queued', 'admission continues');
  await sleep(200); assert.deepEqual(started, ['A'], 'B does not start while A may still be running (A could be classified concurrently otherwise)');
  state = 'gone'; await until(() => started.includes('B'), 3000, 'B after the proof');
  assert.ok(!f.runner.unsettled.has('A'), 'resumed only after A was proven gone');
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
