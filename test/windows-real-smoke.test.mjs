// windows-real-smoke.test.mjs - the REAL PowerShell/taskkill texts against live processes. Runs ONLY on native Windows (the windows-latest CI job); on every other
// platform it prints SKIP and passes. Everything else in the Windows suites shadows powershell/taskkill with fakes, so a typo, a quoting slip, Constrained
// Language Mode or a WMI problem in these texts would be invisible there: here they execute for real.
//   node test/windows-real-smoke.test.mjs
import { spawn, spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { processState, killTree, processCreationTicks } from '../lib/a2a-platform.mjs';

if (process.platform !== 'win32') { console.log('SKIP windows-real-smoke: native Windows only'); process.exit(0); }

const HOOKS = join(dirname(fileURLToPath(import.meta.url)), '..', 'claude_conf', 'hooks');
let failed = 0, passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n    ${e.message}`); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(250); } return false; };
const MARK = `a2a-smoke-${process.pid}-${Date.now()}`;
const live = []; process.on('exit', () => { for (const c of live) try { c.kill(); } catch {} });
const startSleeper = () => { const spawnedAt = Date.now(); const c = spawn(process.execPath, ['-e', `setTimeout(() => {}, 120000); // ${MARK}`], { stdio: 'ignore', windowsHide: true }); live.push(c); return { c, spawnedAt }; };
const hookQuery = (pid, extraEnv = {}) => spawnSync('bash', ['-c', '. "$(cygpath -u "$A2A_T_HOOK")/a2a-wake-win.sh" && _aw_win_query "$A2A_T_PID"'], { encoding: 'utf-8', env: { ...process.env, A2A_T_HOOK: HOOKS, AW_HOOK_DIR: HOOKS, A2A_T_PID: String(pid), ...extraEnv } });

const { c: child, spawnedAt } = startSleeper();
await sleep(1500);

await t('processState: a live node child is alive, with its creation time in the tolerance', () => {
  assert.equal(processState(child.pid, { startedAtMs: spawnedAt }), 'alive');
});
await t('processState: a recorded start time far from the live creation time does not match the root; the answer is still a definite alive|gone (conhost children make a reused pid read alive: conservative)', () => {
  assert.ok(['alive', 'gone'].includes(processState(child.pid, { startedAtMs: spawnedAt - 600000 })));
});
await t('processState: a forced Get-CimInstance error (the cmdlet is shadowed by a function that throws) is unknown, never gone', () => {
  const run = (cmd, args) => spawnSync(cmd, [...args.slice(0, -1), `function Get-CimInstance { throw 'boom' }; ${args.at(-1)}`], { encoding: 'utf-8' });
  assert.equal(processState(child.pid, { run: (cmd, args) => { const x = run(cmd, args); return { status: x.status, stdout: x.stdout }; } }), 'unknown');
});
await t('the hook query (_aw_win_query via Git Bash) reports OK and the image name for the live child', () => {
  const r = hookQuery(child.pid); assert.equal(r.status, 0, r.stderr);
  const [tag, img] = r.stdout.replace(/\r/g, '').trim().split('\t'); assert.equal(tag, 'OK'); assert.match(img, /^node(\.exe)?$/i);
});
await t('the creation identity (what the worker records) is a stable UTC tick count, differs between processes, and is null for a pid that does not exist', () => {
  const mine = processCreationTicks(child.pid); assert.match(mine, /^\d{17,19}$/); assert.equal(processCreationTicks(child.pid), mine);
  assert.notEqual(processCreationTicks(process.pid), mine); assert.equal(processCreationTicks(2147483), null);
});
const hookRun = (fnCall, env) => spawnSync('bash', ['-c', `. "$(cygpath -u "$A2A_T_HOOK")/a2a-wake-win.sh" && ${fnCall}`], { encoding: 'utf-8', env: { ...process.env, A2A_T_HOOK: HOOKS, AW_HOOK_DIR: HOOKS, ...env } });
await t('win-stop-worker.ps1 in list mode runs and answers QUERYOK:LIST (stderr shown on failure)', () => {
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(HOOKS, 'win-stop-worker.ps1')], { encoding: 'utf-8', env: { ...process.env, A2A_STOP_MODE: 'list' } });
  assert.equal(r.status, 0, `exit ${r.status}\nSTDERR: ${r.stderr}\nSTDOUT: ${String(r.stdout).slice(0, 600)}`); assert.match(r.stdout.replace(/\r/g, ''), /^QUERYOK:LIST\n/);
});
await t('non-ASCII command lines survive the PowerShell pipe unchanged (UTF-8): the process listing reports the project argument as typed', async () => {
  const odd = 'C:\\ñandú-проект-日本\\x'; const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', 'a2a-worker', 'run', '--project', odd], { stdio: 'ignore', windowsHide: true }); live.push(c);
  await sleep(1500);
  const r = hookRun('A2A_STOP_MODE=list _aw_ps_script', {}); assert.equal(r.status, 0, r.stderr);
  const line = r.stdout.replace(/\r/g, '').split('\n').find((l) => l.startsWith(`${c.pid}\t`)); assert.ok(line, r.stdout); assert.equal(line.split('\t')[1], odd);
  c.kill();
});
await t('the whole tree counts: a launcher that EXITED while its descendant still runs reads ALIVE; once the descendant is gone, GONE', async () => {
  const launcher = spawn(process.execPath, ['-e', `const { spawn } = require('node:child_process'); const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore', detached: true }); g.unref(); console.log(g.pid);`], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const t0 = Date.now(); live.push(launcher);
  const gpid = await new Promise((res) => { let b = ''; launcher.stdout.on('data', (d) => { b += d; if (/\n/.test(b)) res(Number(b.trim())); }); });
  await new Promise((r) => launcher.on('exit', r));
  assert.equal(processState(launcher.pid, { startedAtMs: t0 }), 'alive', 'launcher gone, its child alive');
  assert.equal(killTree(gpid), true);
  assert.ok(await until(() => processState(launcher.pid, { startedAtMs: t0 }) === 'gone'), 'still alive after the descendant was killed');
});
await t('a process carrying the session id keeps a dead pid ALIVE (an orphan whose intermediate parent is gone)', () => {
  assert.equal(processState(2147483, { sessionId: MARK }), 'alive');   // a pid that does not exist; the live sleeper carries MARK on its command line
  assert.equal(processState(2147483, { sessionId: `${MARK}-no-such-process` }), 'gone');
});
await t('the hook query without PowerShell is a failure (unknown), not NONE', () => {
  const r = hookQuery(child.pid, { A2A_WAKE_POWERSHELL: 'no-such-powershell-xyz' }); assert.notEqual(r.status, 0); assert.equal(r.stdout.trim(), '');
});
const noWorker = (project, extra = {}) => spawnSync('bash', ['-c', '. "$(cygpath -u "$A2A_T_HOOK")/a2a-wake-win.sh" && PROJECT="$(cygpath -u "$A2A_T_PROJ")" _aw_win_no_worker'], { encoding: 'utf-8', env: { ...process.env, A2A_T_HOOK: HOOKS, AW_HOOK_DIR: HOOKS, A2A_T_PROJ: project, ...extra } });
await t('no-status proof: no worker process -> 0; a decoy a2a-worker for this project -> refused; a decoy of another absolute project -> ignored', async () => {
  const proj = process.env.RUNNER_TEMP || process.env.TEMP; const here = proj.replace(/\\/g, '/');
  let r = noWorker(proj); assert.equal(r.status, 0, r.stderr);
  const decoy = (pa) => { const c = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)', 'a2a-worker', 'run', '--project', pa], { stdio: 'ignore', windowsHide: true }); live.push(c); return c; };
  const mine = decoy(here); const other = decoy('C:/elsewhere/other-project');
  await sleep(1500);
  r = noWorker(proj); assert.equal(r.status, 1, `${r.stdout}${r.stderr}`); assert.match(r.stderr, new RegExp(`pid ${mine.pid}`));
  mine.kill(); assert.ok(await until(() => processState(mine.pid) === 'gone'));
  r = noWorker(proj); assert.equal(r.status, 0, `the other project's decoy must not block: ${r.stderr}`);
  other.kill();
});
await t('taskkill /T /F ends a parent and its grandchild', async () => {
  const parent = spawn(process.execPath, ['-e', `const { spawn } = require('node:child_process'); const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' }); console.log(g.pid); setTimeout(() => {}, 120000); // ${MARK}`], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  live.push(parent);
  const gpid = await new Promise((res) => { let b = ''; parent.stdout.on('data', (d) => { b += d; if (/\n/.test(b)) res(Number(b.trim())); }); });
  assert.ok(gpid > 1); assert.equal(processState(gpid), 'alive');
  assert.equal(killTree(parent.pid), true);
  assert.ok(await until(() => processState(parent.pid) === 'gone'), 'parent still alive'); assert.ok(await until(() => processState(gpid) === 'gone'), 'grandchild survived /T');
});

// ---- END TO END: the real _aw_stop_win against real processes (verify + terminate inside ONE script, through a held handle) ----
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
const E2E = mkdtempSync(join(tmpdir(), 'a2a-stop-e2e-')); process.on('exit', () => { try { rmSync(E2E, { recursive: true, force: true }); } catch {} });
// an ES module (the file is .mjs): a "worker" that prints the pid of its grandchild and then sleeps
const WORKER_JS = 'import { spawn } from "node:child_process"; const g = spawn(process.execPath, ["-e", "setTimeout(() => {}, 120000)"], { stdio: "ignore" }); console.log(g.pid); setTimeout(() => {}, 120000);';
const mkProject = (name) => { const d = join(E2E, name); mkdirSync(join(d, '.claude', 'agent', 'a2a'), { recursive: true }); return d; };
const mkScript = (dir, file = 'a2a-worker.mjs') => { mkdirSync(dir, { recursive: true }); const f = join(dir, file); writeFileSync(f, WORKER_JS); return f; };
// spawns `node <script> <args...>` as a "worker" (with one grandchild), returns { child, gpid }
const spawnWorker = async (script, args, cwd) => {
  const child = spawn(process.execPath, [script, ...args], { cwd, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); live.push(child);
  const gpid = await new Promise((res, rej) => { let b = ''; const tm = setTimeout(() => rej(new Error('the fake worker printed no grandchild pid within 15 s')), 15000); child.stdout.on('data', (d) => { b += d; if (/\n/.test(b)) { clearTimeout(tm); res(Number(b.trim())); } }); });
  return { child, gpid };
};
const writeStatus = (proj, child, script, args, over = {}) => writeFileSync(join(proj, '.claude', 'agent', 'a2a', 'worker-status.json'), JSON.stringify({ pid: child.pid, proc: { exec: process.execPath, script, args, project: proj, creation: processCreationTicks(child.pid), ...over } }));
const stopWin = (proj) => hookRun('PROJECT="$(cygpath -u "$A2A_T_PROJ")" _aw_stop_win "$A2A_T_PID"', { A2A_T_PROJ: proj, A2A_T_PID: String(JSON.parse(readFileSync(join(proj, '.claude', 'agent', 'a2a', 'worker-status.json'), 'utf-8')).pid), A2A_WAKE_STOP_WAIT_S: '30' });
const statusFile = (proj) => join(proj, '.claude', 'agent', 'a2a', 'worker-status.json');
await t('E2E stop: verifies and kills the worker AND its grandchild through held handles; an unrelated live node process survives; the status file is cleared', async () => {
  const proj = mkProject('p1'); const script = mkScript(join(E2E, 'lib1')); const args = ['run', '--project', proj];
  const bystander = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore', windowsHide: true }); live.push(bystander);
  const { child, gpid } = await spawnWorker(script, args, E2E); writeStatus(proj, child, script, args); await sleep(500);
  const r = stopWin(proj); assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.equal(processState(child.pid), 'gone'); assert.equal(processState(gpid), 'gone', 'grandchild survived'); assert.equal(processState(bystander.pid), 'alive', 'an unrelated process was killed');
  assert.equal(existsSync(statusFile(proj)), false); bystander.kill();
});
await t('E2E stop: a worker started with a quoted project path with a space and a TRAILING BACKSLASH (doubled inside quotes by Windows) is recognised and stopped', async () => {
  const proj = mkProject('p 2'); const script = mkScript(join(E2E, 'lib2')); const args = ['run', '--project', `${proj}\\`];
  const { child, gpid } = await spawnWorker(script, args, E2E); writeStatus(proj, child, script, args); await sleep(500);
  const r = stopWin(proj); assert.equal(r.status, 0, `${r.stdout}${r.stderr}`); assert.equal(processState(child.pid), 'gone'); assert.equal(processState(gpid), 'gone');
});
await t('E2E stop: a relative --project . worker (recorded and live spelling identical) and an upper-cased script name are recognised and stopped', async () => {
  const proj = mkProject('p3'); const script = mkScript(join(E2E, 'lib3'), 'A2A-WORKER.mjs'); const args = ['run', '--project', '.'];
  const { child } = await spawnWorker(script, args, proj); writeStatus(proj, child, script, args); await sleep(500);
  const r = stopWin(proj); assert.equal(r.status, 0, `${r.stdout}${r.stderr}`); assert.equal(processState(child.pid), 'gone');
});
await t('E2E refuse: the creation identity differs by one tick -> exit 3, the worker is still alive, the status file is kept', async () => {
  const proj = mkProject('p4'); const script = mkScript(join(E2E, 'lib4')); const args = ['run', '--project', proj];
  const { child, gpid } = await spawnWorker(script, args, E2E); writeStatus(proj, child, script, args, { creation: String(BigInt(processCreationTicks(child.pid)) + 1n) }); await sleep(500);
  const r = stopWin(proj); assert.equal(r.status, 1, `${r.stdout}${r.stderr}`); assert.match(r.stderr, /creation identity/);
  assert.equal(processState(child.pid), 'alive'); assert.equal(processState(gpid), 'alive'); assert.equal(existsSync(statusFile(proj)), true);
  child.kill();
});
await t('E2E refuse: the creation identity matches but the arguments differ (a contradiction) -> exit 3, nothing killed', async () => {
  const proj = mkProject('p5'); const script = mkScript(join(E2E, 'lib5')); const live_ = ['run', '--project', proj];
  const { child } = await spawnWorker(script, live_, E2E); writeStatus(proj, child, script, ['run', '--project', `${proj}-extra`]); await sleep(500);
  const r = stopWin(proj); assert.equal(r.status, 1, `${r.stdout}${r.stderr}`); assert.match(r.stderr, /contradiction/); assert.equal(processState(child.pid), 'alive'); child.kill();
});
await t('E2E not ours: neither the creation identity nor the arguments match (a pid that merely reuses the number) -> exit 0, the process is NOT touched, the stale status is removed', async () => {
  const proj = mkProject('p6'); const script = mkScript(join(E2E, 'lib6')); const live_ = ['run', '--project', proj];
  const { child } = await spawnWorker(script, live_, E2E); writeStatus(proj, child, script, ['run', '--project', `${proj}-other`], { creation: '638000000000000000' }); await sleep(500);
  const r = stopWin(proj); assert.equal(r.status, 0, `${r.stdout}${r.stderr}`); assert.equal(processState(child.pid), 'alive', 'a process that is not the worker was killed'); assert.equal(existsSync(statusFile(proj)), false); child.kill();
});
await t('E2E no-status proof: an upper-cased A2A-WORKER.mjs for this project blocks; one for another absolute project does not; --project=PATH (not the worker\'s syntax) blocks as unknown', async () => {
  const proj = mkProject('p7'); const script = mkScript(join(E2E, 'lib7'), 'A2A-WORKER.mjs');
  const call = () => hookRun('PROJECT="$(cygpath -u "$A2A_T_PROJ")" _aw_win_no_worker', { A2A_T_PROJ: proj });
  const w1 = await spawnWorker(script, ['run', '--project', 'C:\\elsewhere\\other'], E2E); await sleep(500);
  let r = call(); assert.equal(r.status, 0, `another absolute project must not block: ${r.stderr}`);
  const w2 = await spawnWorker(script, ['run', '--project', proj], E2E); await sleep(500);
  r = call(); assert.equal(r.status, 1, r.stdout); assert.match(r.stderr, new RegExp(`pid ${w2.child.pid}`)); w2.child.kill(); assert.ok(await until(() => processState(w2.child.pid) === 'gone'));
  const w3 = await spawnWorker(script, [`--project=${proj}`, 'run'], E2E); await sleep(500);
  r = call(); assert.equal(r.status, 1, '--project=PATH is not how the worker reads its project: unknown, must block'); w3.child.kill(); w1.child.kill();
});
await t('the hook query reports NONE for a dead pid (success branch, explicit token)', async () => {
  child.kill(); assert.ok(await until(() => processState(child.pid) === 'gone'));
  const r = hookQuery(child.pid); assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout.replace(/\r/g, '').trim(), 'NONE');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
