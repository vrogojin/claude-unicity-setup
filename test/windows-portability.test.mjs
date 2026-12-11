// windows-portability.test.mjs - the platform layer (lib/a2a-platform.mjs) and its users, with the platform INJECTED so a Linux run proves the win32 logic.
// Verified by emulation only; the real native-Windows run is the windows-latest CI job. Hermetic: no network, no model.
//   node test/windows-portability.test.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, cpSync, chmodSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { isAbsPath, renameRetry, withJqShim, installJqShim, processState, killTree, processCreationTicks, PS_TICKS_SCRIPT, PS_STATE_SCRIPT, RENAME_BACKOFF_MS } from '../lib/a2a-platform.mjs';
import { ClaudeAdapter, groupAlive, killChild, childExited } from '../lib/a2a-adapters/claude.mjs';
import { suiteEnv } from './run-suites.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
import { loadWakeConfig } from '../lib/a2a-worker.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'a2a-winport-')); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0, passed = 0;
function t(name, fn) { try { fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n    ${e.message}`); } }

console.log('-- isAbsPath');
t('win32 accepts drive paths (both separators) and UNC', () => {
  for (const p of ['C:\\ws', 'c:/ws', 'D:\\a\\b', '\\\\server\\share', '\\\\server\\share\\dir', '//server/share']) assert.equal(isAbsPath(p, 'win32'), true, p);
});
t('win32 refuses drive-relative, rooted-without-drive, relative, bare server, non-strings', () => {
  for (const p of ['C:ws', '\\ws', '/ws', 'ws\\x', '.\\x', '\\\\server', '\\\\\\x', '\\\\.\\pipe\\x', '\\\\.\\C:\\ws', '//./C:/ws', '', undefined, null, 5]) assert.equal(isAbsPath(p, 'win32'), false, String(p));
});
t('POSIX rule unchanged: only a leading slash', () => {
  for (const p of ['/ws', '/']) { assert.equal(isAbsPath(p, 'linux'), true); assert.equal(isAbsPath(p, 'darwin'), true); }
  for (const p of ['C:\\ws', 'ws', '\\\\server\\share', '']) assert.equal(isAbsPath(p, 'linux'), false, p);
});

console.log('-- loadWakeConfig (injected platform)');
const proj = join(TMP, 'proj'); mkdirSync(join(proj, '.claude', 'agent'), { recursive: true });
const cfgWith = (workspace) => writeFileSync(join(proj, '.claude', 'agent', 'a2a-wake.json'), JSON.stringify({ harness: 'claude', workspace, enabled: true }));
t('a drive workspace is accepted on win32 (existence probe injected)', () => {
  cfgWith('C:\\agents\\ws'); const r = loadWakeConfig(proj, { platform: 'win32', exists: () => true });
  assert.ok(!r.errors.some((e) => /absolute/.test(e)), r.errors.join(';'));
});
t('the same path is refused as non-absolute on linux', () => {
  cfgWith('C:\\agents\\ws'); const r = loadWakeConfig(proj, { platform: 'linux', exists: () => true });
  assert.ok(r.errors.some((e) => /absolute/.test(e)));
});
t('a POSIX path is refused on win32 and accepted on linux', () => {
  cfgWith('/srv/ws');
  assert.ok(loadWakeConfig(proj, { platform: 'win32', exists: () => true }).errors.some((e) => /absolute/.test(e)));
  assert.ok(!loadWakeConfig(proj, { platform: 'linux', exists: () => true }).errors.some((e) => /absolute/.test(e)));
});
t('a missing win32 workspace is reported as nonexistent, not as relative', () => {
  cfgWith('\\\\srv\\share\\ws'); const r = loadWakeConfig(proj, { platform: 'win32', exists: () => false });
  assert.ok(r.errors.some((e) => /does not exist/.test(e)));
});

console.log('-- renameRetry');
const err = (code) => Object.assign(new Error(code), { code });
const flaky = (n, code) => { const st = { calls: 0 }; st.fn = () => { if (++st.calls <= n) throw err(code); return 'moved'; }; return st; };
const noSleep = () => {};
t('win32: EPERM/EBUSY/EACCES are retried until the rename succeeds', () => {
  for (const code of ['EPERM', 'EBUSY', 'EACCES']) { const f = flaky(3, code); assert.equal(renameRetry('a', 'b', { platform: 'win32', rename: f.fn, sleep: noSleep }), 'moved'); assert.equal(f.calls, 4); }
});
t('win32: bounded - gives up after 8 tries and rethrows the last error', () => {
  const f = flaky(99, 'EBUSY'); assert.throws(() => renameRetry('a', 'b', { platform: 'win32', rename: f.fn, sleep: noSleep }), { code: 'EBUSY' });
  assert.equal(f.calls, RENAME_BACKOFF_MS.length + 1); assert.equal(f.calls, 8);
});
t('win32: backoff is bounded: about one second in all, never more than 250 ms per wait', () => {
  const slept = []; const f = flaky(99, 'EPERM'); try { renameRetry('a', 'b', { platform: 'win32', rename: f.fn, sleep: (ms) => slept.push(ms) }); } catch {}
  assert.equal(slept.length, 7); const tot = slept.reduce((a, b) => a + b, 0); assert.ok(tot >= 900 && tot <= 1100, String(tot)); assert.ok(Math.max(...slept) <= 250); assert.deepEqual([...slept].sort((a, b) => a - b), slept);
});
t('win32: other errors (ENOENT, EXDEV, EEXIST) are NOT retried', () => {
  for (const code of ['ENOENT', 'EXDEV', 'EEXIST', 'EIO']) { const f = flaky(99, code); assert.throws(() => renameRetry('a', 'b', { platform: 'win32', rename: f.fn, sleep: noSleep }), { code }); assert.equal(f.calls, 1, code); }
});
t('POSIX: EPERM/EACCES are real refusals and are never retried', () => {
  for (const platform of ['linux', 'darwin']) for (const code of ['EPERM', 'EACCES', 'EBUSY']) { const f = flaky(99, code); assert.throws(() => renameRetry('a', 'b', { platform, rename: f.fn, sleep: noSleep }), { code }); assert.equal(f.calls, 1); }
});
t('the real fs path works (default rename)', () => {
  const a = join(TMP, 'x.tmp'), b = join(TMP, 'x'); writeFileSync(a, 'v'); renameRetry(a, b); assert.equal(readFileSync(b, 'utf-8'), 'v'); assert.equal(existsSync(a), false);
});

console.log('-- withJqShim');
t('win32 with the shim present: shim dir goes FIRST on PATH, caller env untouched', () => {
  const env = { Path: 'C:\\Windows', X: '1' }; const r = withJqShim(env, 'C:\\h\\shim', { platform: 'win32', exists: () => true, delimiter: ';' });
  assert.equal(r.Path, 'C:\\h\\shim;C:\\Windows'); assert.equal(r.X, '1'); assert.equal(env.Path, 'C:\\Windows'); assert.equal(r.PATH, undefined);
});
t('not win32, or no shim file: the env is returned unchanged', () => {
  const env = { PATH: '/usr/bin' };
  assert.equal(withJqShim(env, '/h/shim', { platform: 'linux', exists: () => true }), env);
  assert.equal(withJqShim(env, 'C:\\h\\shim', { platform: 'win32', exists: () => false }), env);
});

console.log('-- installJqShim (worker + daemon startup)');
t('win32: mutates the given env once, first on PATH, idempotent', () => {
  const root = join(TMP, 'hk'); mkdirSync(join(root, 'shim'), { recursive: true }); writeFileSync(join(root, 'shim', 'jq'), '#!/bin/sh\n');
  const env = { Path: 'C:\\Windows' };
  assert.equal(installJqShim(root, { env, platform: 'win32', delimiter: ';' }), true);
  assert.equal(env.Path, `${join(root, 'shim')};C:\\Windows`);
  assert.equal(installJqShim(root, { env, platform: 'win32', delimiter: ';' }), false); assert.equal(env.Path.split(';').length, 2);
  const lin = { PATH: '/usr/bin' }; assert.equal(installJqShim(root, { env: lin, platform: 'linux' }), false); assert.equal(lin.PATH, '/usr/bin');
});
t('the worker and the daemon both call it at startup (the registry/guard/thread hook children inherit process.env)', () => {
  assert.match(readFileSync(join(REPO, 'lib', 'a2a-worker.mjs'), 'utf-8'), /installJqShim\(lc\.cfg\.hooksDir/);
  assert.match(readFileSync(join(REPO, 'lib', 'sphere-daemon.mjs'), 'utf-8'), /installJqShim\(join\(resolve\(projectDir\)/);
});
t('with a CRLF-writing jq: an authorized peer reads "authorized" through the worker env, and would read "unknown" without the shim', () => {
  const proj = join(TMP, 'regproj'); mkdirSync(join(proj, '.claude', 'agent'), { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(proj, '.claude', 'hooks'), { recursive: true });
  const fake = join(TMP, 'crlfjq'); mkdirSync(fake, { recursive: true });
  const realJq = execFileSync('bash', ['-c', 'command -v jq'], { encoding: 'utf-8' }).trim();
  writeFileSync(join(fake, 'jq'), `#!/bin/bash\nif [ "\${1:-}" = -b ]; then shift; exec "${realJq}" -b "$@"; fi\n"${realJq}" -b "$@" | sed 's/$/\\r/'; exit \${PIPESTATUS[0]}\n`); chmodSync(join(fake, 'jq'), 0o755);
  const peer = 'a'.repeat(64);
  const base = { ...process.env, CLAUDE_PROJECT_DIR: proj, AGENT_REGISTRY_FILE: join(proj, '.claude', 'agent', 'agent-registry.json'), XDG_CONFIG_HOME: join(TMP, 'xdg') };
  const sh = (env, ...a) => { try { return execFileSync('bash', [join(proj, '.claude', 'hooks', 'agent-registry.sh'), ...a], { env, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch (e) { return String(e.stdout || '').trim(); } };
  sh({ ...base }, 'upsert-pending', '--pubkey', peer, '--name', 'peer', '--intro', 'hi'); sh({ ...base }, 'authorize', peer, 'chat');
  assert.equal(sh({ ...base }, 'status', peer), 'authorized', 'sanity: a plain jq');
  const raw = { ...base, PATH: `${fake}:${base.PATH}` };
  if (process.platform !== 'win32') assert.notEqual(sh(raw, 'status', peer), 'authorized', 'the CRLF jq alone breaks the lookup (the premise)');   // Git Bash strips a CR in $(...), so there the lookup survives anyway: only pipelines break
  const shimmed = { ...raw }; installJqShim(join(proj, '.claude', 'hooks'), { env: shimmed, platform: 'win32' });
  assert.equal(sh(shimmed, 'status', peer), 'authorized'); assert.equal(sh(shimmed, 'has-cap', peer, 'chat'), 'yes');
});

console.log('-- processState (execution tree) / killTree / Claude recovery (win32, injected run)');
const T = 1700000000000;
const psRun = (status, stdout) => (cmd, args, env) => ({ status, stdout, cmd, args, env });
const tree = (rootAlive, rootStart, desc, sess) => `QUERYOK:TREE:${rootAlive}:${rootStart}:${desc}:${sess}`;
const GONE = tree(0, 0, 0, 0), ROOT = tree(1, T, 0, 0);
t('processState: only a successful tree query with nothing left proves absence; anything else is unknown', () => {
  assert.equal(processState(4242, { run: psRun(0, `${GONE}\r\n`) }), 'gone');
  assert.equal(processState(4242, { run: psRun(0, `${ROOT}\n`) }), 'alive');
  for (const [st, out] of [[1, GONE], [0, ''], [0, 'GONE'], [0, 'NONE'], [0, 'QUERYOK:GONE'], [0, `${GONE} extra`], [0, 'Keine Aufgaben'], [0, 'QUERYOK:TREE:1:abc:0:0'], [124, ROOT]]) assert.equal(processState(4242, { run: psRun(st, out) }), 'unknown', `${st}/${out}`);
  for (const bad of [0, 1, -3, 1.5, '12; calc', NaN, null]) assert.equal(processState(bad, { run: psRun(0, GONE) }), 'unknown', String(bad));
});
t('the launcher exited but a descendant still runs, or a process carries the session id: ALIVE (the whole recorded tree must be gone)', () => {
  assert.equal(processState(4242, { run: psRun(0, tree(0, 0, 2, 0)), startedAtMs: T }), 'alive', 'descendants of a dead launcher');
  assert.equal(processState(4242, { run: psRun(0, tree(0, 0, 0, 1)), startedAtMs: T, sessionId: 'sess-0123456789' }), 'alive', 'an orphan carrying the session id');
});
t('the session id travels in the environment, never in the PowerShell text, and only when it has a safe shape', () => {
  let seen; processState(4242, { run: (c, a, e) => { seen = { a, e }; return { status: 0, stdout: GONE }; }, sessionId: 'sess-0123456789' });
  assert.equal(seen.e.A2A_PS_NEEDLE, 'sess-0123456789'); assert.ok(!seen.a.at(-1).includes('sess-0123456789'));
  processState(4242, { run: (c, a, e) => { seen = { a, e }; return { status: 0, stdout: GONE }; }, sessionId: 'x"; calc' }); assert.equal(seen.e.A2A_PS_NEEDLE, '');
});
t('processState passes the pid inside a fixed PowerShell text, never a caller string', () => {
  let seen; processState(4242, { run: (c, a) => { seen = { c, a }; return { status: 0, stdout: GONE }; } });
  assert.equal(seen.c, 'powershell'); assert.match(seen.a.at(-1), /ProcessId -eq 4242/); assert.ok(!seen.a.some((x) => /;\s*calc/.test(x)));
});
t('killTree is taskkill /PID n /T /F and refuses an unsafe pid', () => {
  let seen; assert.equal(killTree(4242, { run: (c, a) => { seen = [c, ...a]; return { status: 0 }; } }), true); assert.deepEqual(seen, ['taskkill', '/PID', '4242', '/T', '/F']);
  let ran = false; assert.equal(killTree('4242; calc', { run: () => { ran = true; return { status: 0 }; } }), false); assert.equal(ran, false);
});
t('groupAlive on win32 is "not proven gone": unknown counts as ALIVE (fail closed)', () => {
  assert.equal(groupAlive(4242, { platform: 'win32', run: psRun(0, GONE) }), false);
  assert.equal(groupAlive(4242, { platform: 'win32', run: psRun(0, ROOT) }), true);
  assert.equal(groupAlive(4242, { platform: 'win32', run: psRun(1, '') }), true);
});
const wsC = join(TMP, 'ws-claude'); mkdirSync(wsC, { recursive: true });
const reconcile = (run, proc) => new ClaudeAdapter({ projectsDir: join(TMP, 'no-projects'), procOpts: { platform: 'win32', run } }, wsC).reconcile({ marker: 'm', session: { sessionId: 'sess-0123456789', created: false }, proc: { pid: 4242, host: hostname(), ...proc }, dispatchedAt: 0 });
t('Claude reconcile on win32: a surviving execution is NEVER reported verified-dead (no redispatch); only a proven empty tree is', () => {
  assert.equal(reconcile(psRun(0, ROOT)).verified, false);
  assert.equal(reconcile(psRun(1, '')).verified, false);
  assert.equal(reconcile(psRun(0, 'Keine Aufgaben')).verified, false);
  assert.equal(reconcile(psRun(0, tree(0, 0, 3, 0))).verified, false, 'launcher gone, descendants alive');
  assert.equal(reconcile(psRun(0, tree(0, 0, 0, 1))).verified, false, 'launcher gone, an orphan carries the session id');
  assert.deepEqual(reconcile(psRun(0, GONE)), { found: false, verified: true });
});
t('the process query text fails CLOSED: ErrorAction Stop + catch exit, one success output, no bare GONE token', () => {
  const sc = PS_STATE_SCRIPT(4242, T);
  assert.match(sc, /\$ErrorActionPreference = 'Stop'/); assert.match(sc, /-ErrorAction Stop/); assert.match(sc, /catch \{ exit 2 \}/);
  assert.equal((sc.match(/QUERYOK:TREE/g) || []).length, 1); assert.ok(!/QUERYOK:GONE/.test(sc));
  assert.match(sc, new RegExp(`\\$set\\[4242\\] = \\[int64\\]${T - 10000}`), "the root baseline is the recorded start minus the tolerance"); assert.match(sc, /-ge \[int64\]\$set\[\[int\]\$p\.ParentProcessId\]/, "a child must be created no earlier than ITS PARENT (a dead launcher's orphan keeps a pid Windows may reuse)");
});
t('a failing query that still exits 0 (stub prints only to stderr / nothing) is unknown, never gone', () => {
  assert.equal(processState(4242, { run: psRun(0, '') }), 'unknown'); assert.equal(processState(4242, { run: psRun(0, '\r\n') }), 'unknown');
});
t('a recorded start time: a REUSED root pid does not count as the recorded process; its descendants (or the session id) still do', () => {
  assert.equal(processState(4242, { run: psRun(0, tree(1, T + 3000, 0, 0)), startedAtMs: T }), 'alive', 'same incarnation (within tolerance)');
  assert.equal(processState(4242, { run: psRun(0, tree(1, T + 60000, 0, 0)), startedAtMs: T }), 'gone', 'another process owns the pid now');
  assert.equal(processState(4242, { run: psRun(0, tree(1, T + 60000, 1, 0)), startedAtMs: T }), 'alive', 'conservative: anything linked to the pid after the start');
  assert.equal(processState(4242, { run: psRun(0, ROOT) }), 'alive', 'no start recorded: the pid alone');
  assert.equal(reconcile(psRun(0, tree(1, T + 900000, 0, 0)), { startedAtMs: T }).verified, true, 'pid reused by an unrelated, childless process');
  assert.equal(reconcile(psRun(0, tree(1, T + 1000, 0, 0)), { startedAtMs: T }).verified, false);
});

console.log('-- no PID-based kill after exit (win32) / creation identity');
t('killChild on win32: a live child is killed by tree, a child whose exit already fired is NEVER touched by pid (the pid may be someone else now)', () => {
  const calls = []; const run = (c, a) => { calls.push([c, ...a]); return { status: 0 }; }; const opts = { platform: 'win32', run };
  assert.equal(killChild({ pid: 4242, exitCode: null, signalCode: null }, 'SIGKILL', opts), true); assert.deepEqual(calls[0], ['taskkill', '/PID', '4242', '/T', '/F']);
  calls.length = 0;
  for (const dead of [{ pid: 4242, exitCode: 0, signalCode: null }, { pid: 4242, exitCode: null, signalCode: 'SIGKILL' }, { pid: 4242, exitCode: null, signalCode: null, a2aExited: true }]) { assert.equal(childExited(dead), true); assert.equal(killChild(dead, 'SIGKILL', opts), false); }
  assert.equal(calls.length, 0, 'taskkill was issued for an exited child');
  assert.equal(killChild({ exitCode: null, signalCode: null }, 'SIGKILL', opts), false, 'no pid');
});
t('adapter close() on win32 skips children that already exited (retained until close) and kills the live ones by tree', () => {
  const calls = []; const run = (c, a) => { calls.push([c, ...a]); return { status: 0, stdout: 'QUERYOK:TREE:0:0:0:0' }; };
  const ad = new ClaudeAdapter({ procOpts: { platform: 'win32', run } }, join(TMP, 'ws-close')); mkdirSync(join(TMP, 'ws-close'), { recursive: true });
  ad.children.add({ pid: 111, exitCode: 0, signalCode: null }); ad.children.add({ pid: 222, exitCode: null, signalCode: null });
  ad.close(0);
  const killed = calls.filter((c) => c[0] === 'taskkill').map((c) => c[2]); assert.deepEqual([...new Set(killed)], ['222']);
  assert.ok(!calls.some((c) => c[0] === 'powershell' && /ProcessId -eq 111/.test(c.at(-1))), 'the exited child must not even be queried by pid');
  assert.equal(ad.children.size, 0);
});
t('the timeout/guard kill paths of the adapter go through killChild (no bare killGroup by pid)', () => {
  const src = readFileSync(join(REPO, 'lib', 'a2a-adapters', 'claude.mjs'), 'utf-8');
  assert.equal((src.match(/killGroup\(child\.pid/g) || []).length, 1, 'only killChild itself may call killGroup with a child pid');
  assert.ok(/child\.once\('exit'/.test(src));
});
t('processCreationTicks: UTC ticks only from a successful query; unsafe pid or failure = null (never a match)', () => {
  assert.equal(processCreationTicks(4242, { run: () => ({ status: 0, stdout: 'QUERYOK:TICKS:638000000000000123\r\n' }) }), '638000000000000123');
  for (const out of [{ status: 0, stdout: '' }, { status: 2, stdout: 'QUERYOK:TICKS:638000000000000123' }, { status: 0, stdout: 'QUERYOK:TICKS:12' }, { status: 0, stdout: 'TICKS:638000000000000123' }]) assert.equal(processCreationTicks(4242, { run: () => out }), null);
  assert.equal(processCreationTicks('4242; calc', { run: () => ({ status: 0, stdout: 'QUERYOK:TICKS:638000000000000123' }) }), null);
  const sc = PS_TICKS_SCRIPT(4242); assert.match(sc, /ErrorActionPreference = 'Stop'/); assert.match(sc, /catch \{ exit 2 \}/); assert.match(sc, /QUERYOK:DENIED.*exit 0/); assert.match(sc, /QUERYOK:NONE.*exit 0/); assert.match(sc, /ToUniversalTime\(\)\.Ticks/);
});
t('the worker records its OWN creation identity (win32 only) and drops the unused cwd; the runner drops a child from the kill set when it exits', () => {
  const w = readFileSync(join(REPO, 'lib', 'a2a-worker.mjs'), 'utf-8');
  assert.match(w, /processCreationTicks\(process\.pid\)/); assert.match(w, /creation: this\.procCreation/); assert.ok(!/cwd: process\.cwd\(\)/.test(w));
  const r = readFileSync(join(REPO, 'test', 'run-suites.mjs'), 'utf-8');
  assert.match(r, /child\.on\('exit'[^\n]*\n[^\n]*\n\s*if \(process\.platform === 'win32'\) \{ clearTimeout\(timer\); clearTimeout\(killTimer\); live\.delete\(child\); \}/);
});

console.log('-- runner isolation on win32');
t('suiteEnv isolates USERPROFILE/HOMEDRIVE/HOMEPATH/TEMP/TMP/APPDATA on win32 only', () => {
  const w = suiteEnv({ USERPROFILE: 'C:\\Users\\real', TEMP: 'C:\\real' }, 'D:\\run\\tmp', 'D:\\run\\home', [], 'win32');
  assert.equal(w.USERPROFILE, 'D:\\run\\home'); assert.equal(w.HOMEDRIVE, 'D:'); assert.equal(w.HOMEPATH, '\\run\\home'); assert.equal(w.TEMP, 'D:\\run\\tmp'); assert.equal(w.TMP, 'D:\\run\\tmp');
  assert.ok(w.APPDATA.startsWith('D:\\run\\home') && w.LOCALAPPDATA.startsWith('D:\\run\\home')); assert.equal(w.HOME, 'D:\\run\\home');
  const l = suiteEnv({ USERPROFILE: 'x' }, '/t', '/h', [], 'linux'); assert.equal(l.USERPROFILE, 'x'); assert.equal(l.TEMP, undefined);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
