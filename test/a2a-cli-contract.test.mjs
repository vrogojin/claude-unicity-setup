// a2a-cli-contract.test.mjs - the `bin/a2a` front door contract: the frozen M1 verb set, the verb -> target mapping, --help,
// refusal of unknown verbs/subcommands, exit-code passthrough, and the Node-only dispatcher on Windows paths. Hermetic: no relay, no identity;
// hook verbs run against a fake hooks dir (A2A_HOOKS_DIR) whose scripts only echo their argv and exit with a chosen code.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { planCommand, VERBS, TABLE, resolveBash, ROOT } from '../lib/a2a-cli.mjs';

const BIN = join(resolve(dirname(fileURLToPath(import.meta.url)), '..'), 'bin', 'a2a');
let n = 0; const ok = (m) => { n++; console.log(`  ok ${n} ${m}`); };
const tmp = mkdtempSync(join(tmpdir(), 'a2a-cli-'));
const run = (args, env = {}, input) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf-8', input, env: { ...process.env, ...env }, timeout: 60000 });

// 1. the frozen verb set (see the PR description; docs/cli.md is a later task); adding or removing a verb must be a conscious change here
assert.deepEqual([...VERBS].sort(), ['ack', 'authorize', 'bridge', 'daemon', 'deny', 'doctor', 'identity', 'install', 'pair', 'peers', 'probe', 'read', 'reply', 'send', 'session', 'thread', 'verify', 'wake', 'whoami']);
const subs = (v) => TABLE.filter((t) => t[0] === v).map((t) => t[1]).sort();
assert.deepEqual(subs('identity'), ['attach', 'create', 'fork', 'list', 'release', 'revoke', 'root', 'show']);
assert.deepEqual(subs('pair'), ['issue', 'list', 'redeem', 'revoke']);
assert.deepEqual(subs('peers'), ['list', 'show']);
assert.deepEqual(subs('daemon'), ['restart', 'start', 'status', 'stop']);
assert.deepEqual(subs('wake'), ['allow-peer', 'disable', 'enable', 'install-units', 'status']);
assert.deepEqual(subs('session'), ['register', 'status', 'unregister']);
assert.deepEqual(subs('bridge'), ['install-unit', 'prune-gone', 'start', 'status', 'stop']);
ok('frozen verb and subcommand set');

// 2. verb -> target table (plan only, nothing spawned)
const P = { env: { A2A_HOOKS_DIR: '/h' }, platform: 'linux', cwd: '/w', exists: () => true };
const plan = (...a) => planCommand(a, P);
const base = (p) => String(p).split(/[\\/]/).pop();
const hook = (argv, script, ...rest) => { const r = plan(...argv); assert.equal(r.cmd, 'bash', argv.join(' ')); assert.deepEqual([base(r.args[0]), ...r.args.slice(1)], [script, ...rest], argv.join(' ')); assert.equal(r.env.CLAUDE_PROJECT_DIR, '/w'); };
hook(['whoami'], 'a2a.sh', 'whoami');
hook(['verify'], 'a2a.sh', 'verify');
hook(['probe', '--peer', 'x'], 'a2a.sh', 'probe', '--peer', 'x');
hook(['identity', 'show', '--json'], 'a2a-identity.sh', 'show', '--json');
hook(['pair', 'issue'], 'a2a.sh', 'issue');
hook(['pair', 'list'], 'a2a.sh', 'tickets');
hook(['peers', 'list'], 'agent-registry.sh', 'list');
hook(['peers', 'show', 'bob'], 'agent-registry.sh', 'get', 'bob');
hook(['authorize', 'bob', 'chat'], 'a2a.sh', 'authorize', 'bob', 'chat');
hook(['deny', 'bob'], 'a2a.sh', 'deny', 'bob');
hook(['daemon', 'restart'], 'a2a.sh', 'daemon', 'restart');
hook(['wake', 'enable', '--harness', 'claude', '--workspace', '/w'], 'a2a-wake.sh', 'enable', '--harness', 'claude', '--workspace', '/w');
hook(['wake', 'allow-peer', 'bob'], 'a2a-wake.sh', 'allow-peer', 'bob');
hook(['session', 'register'], 'a2a-bridge.sh', 'register');
hook(['bridge', 'prune-gone'], 'a2a-bridge.sh', 'prune-gone');
const node = (argv, lib, ...rest) => { const r = plan(...argv); assert.equal(r.cmd, process.execPath); assert.deepEqual([base(r.args[0]), ...r.args.slice(1)], [lib, ...rest], argv.join(' ')); };
node(['doctor', '--json'], 'a2a-doctor.mjs', '--project', '/w', '--json');
node(['send', '--to', 'p', '--text-file', '-'], 'a2a-send.mjs', '--project', '/w', '--to', 'p', '--text-file', '-');
node(['--project', '/p', 'thread', 'gaps'], 'a2a-thread-cli.mjs', 'gaps', '--project', '/p');
// the same mapping under an injected win32 platform (host-independent: win32 path rules, drive-letter paths)
{
  const W = { env: { A2A_HOOKS_DIR: 'C:\\h', A2A_BASH: 'C:\\Git\\bin\\bash.exe' }, platform: 'win32', cwd: 'C:\\w', exists: () => true };
  const d = planCommand(['doctor', '--json'], W); assert.deepEqual([base(d.args[0]), ...d.args.slice(1)], ['a2a-doctor.mjs', '--project', 'C:\\w', '--json']);
  const t = planCommand(['--project', 'D:\\p', 'thread', 'gaps'], W); assert.deepEqual(t.args.slice(-2), ['--project', 'D:\\p']);
  const h = planCommand(['whoami'], W); assert.equal(h.args[0], 'C:/h/a2a.sh'); assert.equal(h.env.CLAUDE_PROJECT_DIR, 'C:\\w');
}
node(['read', 'abc123'], 'a2a-session.mjs', 'read', 'abc123');
node(['reply', 'abc123', '--text-file', '-'], 'a2a-session.mjs', 'reply', 'abc123', '--text-file', '-');
node(['ack', 'abc123'], 'a2a-session.mjs', 'ack', 'abc123');
assert.ok(!plan('read', 'abc123').args.includes('--project'), 'session verbs derive the project themselves: no --project is injected');
// front-door options are read only BEFORE the verb; after it everything is the target's and untouched (P2-1)
assert.deepEqual(plan('--project=/q', 'doctor').args.slice(-2), ['--project', '/q'], '--project=DIR form before the verb');
assert.deepEqual(plan('--project', '/q', '--', 'doctor').args.slice(-2), ['--project', '/q'], '-- ends front-door options');
{
  // P2-B: a post-verb --project on a HOOK verb is refused (exit 2), even as an option value: put it before the verb
  for (const argv of [['authorize', 'bob', 'chat', '--note', '--project=/victim'], ['identity', 'create', '--project', '/p'], ['whoami', '--project=/p']]) { const r = plan(...argv); assert.equal(r.code, 2, argv.join(' ')); assert.match(r.err, /BEFORE the verb/); assert.ok(!r.cmd); }
  const s = plan('send', '--to', 'bob', '--text', '--project=/other');
  assert.equal(s.env.CLAUDE_PROJECT_DIR, '/w'); assert.deepEqual(s.args.slice(1), ['--project', '/w', '--to', 'bob', '--text', '--project=/other']);
  const t = plan('send', '--text', '--help'); assert.ok(t.cmd, '--help as a VALUE is not intercepted');
}
for (const bad of [['--project='], ['--project', ''], ['--project', '-x', 'doctor'], ['--project', '/a', '--project', '/b', 'doctor'], ['install', 'x'], ['install', '--dry-run'], ['install', '--project=']]) assert.equal(plan(...bad).code, 2, bad.join(' '));
assert.ok(plan('install', '--project', '/p').cmd, 'install with an explicit project is planned');
// P2-A: after the install --project only setup.sh's own flags are accepted: nothing may retarget the install
for (const bad of [['install', '--project', '/p', '--project', '/q'], ['install', '--project', '/p', '--project=/q'], ['install', '--project', '/p', '/q'], ['install', '--project', '/p', '--dry-run', 'other'], ['install', '--project', '/p', '--ticket'], ['install', '--project', '/p', '--bogus']]) assert.equal(plan(...bad).code, 2, bad.join(' '));
assert.equal(plan('install', '--project', '/p', '--yes', '--ticket', 'ut2_x', '--serena-only').args.slice(1).join(' '), '/p --yes --ticket ut2_x --serena-only');
assert.equal(plan('install', '--project', '/p', '--ticket=ut2_x').code, undefined);
// nit: `a2a --project P` with no verb is a usage error (2); bare `a2a` / --help stay 0
assert.equal(plan('--project', '/p').code, 2);
// nit: an explicitly set but invalid A2A_HOOKS_DIR is an error (3), never a silent fallback to the project hooks
{ const r = planCommand(['whoami'], { env: { A2A_HOOKS_DIR: '/bad' }, platform: 'linux', cwd: '/x', exists: (p) => p.startsWith('/x/.claude/hooks') || /\.mjs$/.test(p) }); assert.equal(r.code, 3); assert.match(r.err, /A2A_HOOKS_DIR/); }
assert.equal(plan('install', '--project', '/p', '--dry-run').args.slice(1).join(' '), `/p --dry-run`);
{   // P1-1: the TARGET PROJECT's deployed hooks run, never the clone's claude_conf/hooks
  const e = (p) => (/\.sh$/.test(p) ? p.startsWith('/proj/.claude/hooks/') : true);
  const r = planCommand(['identity', 'show'], { env: {}, platform: 'linux', cwd: '/x', exists: e });
  assert.equal(r.code, 3, 'no deployed hooks in the cwd project: 3, not the clone source tree');
  assert.match(r.err, /no deployed hooks/);
  const r2 = planCommand(['--project', '/proj', 'identity', 'show'], { env: {}, platform: 'linux', cwd: '/x', exists: e });
  assert.equal(r2.args[0], '/proj/.claude/hooks/a2a-identity.sh');
  assert.ok(!r2.args[0].startsWith(ROOT), 'never under the clone');
  const r3 = planCommand(['--project', '/proj', 'whoami'], { env: { A2A_HOOKS_DIR: '/dev/hooks' }, platform: 'linux', cwd: '/x', exists: (p) => /\.sh$/.test(p) });
  assert.equal(r3.args[0], '/dev/hooks/a2a.sh', 'A2A_HOOKS_DIR overrides (dev/test)');
}
ok('verb -> target mapping');

// 3. help, unknown verbs, refusal
for (const argv of [[], ['--help'], ['-h'], ['help']]) { const r = plan(...argv); assert.equal(r.code, 0); assert.match(r.out, /^usage: a2a /); for (const v of VERBS) assert.ok(r.out.includes('a2a ' + v), `help lists ${v}`); }
assert.match(plan('send', '--help').out, /a2a send --to P/);
assert.match(plan('wake', 'enable', '--help').out, /a2a wake enable/);
assert.match(plan('wake', '--help').out, /allow-peer/);
for (const argv of [['frobnicate'], ['rm', '-rf'], ['wake', 'explode'], ['identity'], ['thread', 'status'], ['--project'], ['../../bin/x']]) { const r = plan(...argv); assert.equal(r.code, 2, argv.join(' ')); assert.ok(r.err && !r.cmd); }
assert.equal(planCommand(['whoami'], { ...P, env: {}, exists: () => false }).code, 3, 'hooks dir unresolvable -> 3');
assert.equal(planCommand(['doctor'], { ...P, exists: () => false }).code, 3, 'missing lib script -> 3');
ok('help, unknown verb/subcommand refused (2), unavailable target (3)');

// 4. real process: help and refusal exit codes, stdout/stderr split
{
  const h = run(['--help']); assert.equal(h.status, 0); assert.match(h.stdout, /usage: a2a/); assert.equal(h.stderr, '');
  const h2 = run(['doctor', '--help']); assert.equal(h2.status, 0); assert.match(h2.stdout, /exit 0 healthy, 4 degraded, 5 attention needed, 3 down/);
  const u = run(['nonsense']); assert.equal(u.status, 2); assert.equal(u.stdout, ''); assert.match(u.stderr, /unknown verb/);
}
ok('real process: --help (0), unknown verb (2)');

// 5. exit-code passthrough: node target (doctor on an empty dir = down = 3; session usage = 2) and hook target (fake hooks dir, bash)
{
  const proj = join(tmp, 'proj'); mkdirSync(proj, { recursive: true });
  const d = run(['doctor', '--project', proj, '--json']); assert.equal(d.status, 3, d.stderr); assert.doesNotThrow(() => JSON.parse(d.stdout));
  const s = run(['read'], { CLAUDE_PROJECT_DIR: proj }); assert.equal(s.status, 2);
  const hooks = join(tmp, 'hooks'); mkdirSync(hooks, { recursive: true });
  for (const f of ['a2a.sh', 'a2a-identity.sh']) writeFileSync(join(hooks, f), 'echo "ARGS:$*"; echo "PROJ:$CLAUDE_PROJECT_DIR"; exit "${A2A_FAKE_EXIT:-0}"\n');
  const env = { A2A_HOOKS_DIR: hooks, CLAUDE_PROJECT_DIR: '' };
  const hk = spawnSync(process.execPath, [BIN, '--project', proj, 'identity', 'show', '--json'], { encoding: 'utf-8', timeout: 60000, env: { ...process.env, ...env, A2A_FAKE_EXIT: '0' } });
  assert.equal(hk.status, 0, hk.stderr); assert.match(hk.stdout, /ARGS:show --json/); if (process.platform !== 'win32') assert.ok(hk.stdout.includes('PROJ:' + proj));   // Git Bash rewrites Windows paths in the env
  for (const code of ['2', '3', '4', '17']) { const r = spawnSync(process.execPath, [BIN, 'whoami'], { encoding: 'utf-8', timeout: 60000, env: { ...process.env, ...env, A2A_FAKE_EXIT: code } }); assert.equal(String(r.status), code, `hook exit ${code} passes through`); }
}
ok('exit codes pass through unchanged (node target and hook target)');

// 6. Windows: dispatcher is Node-only; hook scripts go to an ABSOLUTE Git Bash with forward slashes; never a bare name, never the WSL launcher
{
  const GB = 'C:\\Program Files\\Git\\bin\\bash.exe';
  const exists = (p) => p === GB || /a2a(-wake)?\.sh$/.test(p) || /setup\.sh$/.test(p);
  const env = { ProgramFiles: 'C:\\Program Files', SystemRoot: 'C:\\Windows' };
  assert.equal(resolveBash(env, 'win32', exists), GB);
  assert.equal(resolveBash({ ...env, A2A_BASH: 'D:\\g\\bash.exe' }, 'win32', exists), 'D:\\g\\bash.exe');
  assert.equal(resolveBash({}, 'win32', () => false), null, 'no Git Bash found: null, never a bare bash');
  for (const bad of ['bash', 'bash.exe', '.\\bash.exe', 'C:\\Windows\\System32\\bash.exe', 'c:/windows/system32/bash.exe', 'C:\\WINDOWS\\Sysnative\\bash.exe', '\\bash.exe', '\\\\?\\C:\\Windows\\System32\\bash.exe', '\\\\.\\D:\\g\\bash.exe', 'C:\\WINDOW~1\\System32\\bash.exe', '\\\\wsl.localhost\\Ubuntu\\bin\\bash', '\\\\wsl$\\Ubuntu\\bin\\bash'])
    assert.equal(resolveBash({ ...env, A2A_BASH: bad }, 'win32', exists), null, 'A2A_BASH refused: ' + bad);
  assert.equal(resolveBash({}, 'linux', () => false), 'bash');
  const wp = planCommand(['wake', 'status'], { env: { ...env, CLAUDE_PROJECT_DIR: 'C:\\proj' }, platform: 'win32', cwd: 'C:\\elsewhere', exists });
  assert.equal(wp.cmd, GB);
  assert.equal(wp.args[0], 'C:/proj/.claude/hooks/a2a-wake.sh', 'the PROJECT hooks, forward slashes: ' + wp.args[0]);
  assert.deepEqual(wp.args.slice(1), ['status']);
  assert.equal(wp.env.CLAUDE_PROJECT_DIR, 'C:\\proj', 'windows project path resolved with win32 rules');
  assert.equal(planCommand(['wake', 'status'], { env, platform: 'win32', cwd: 'C:\\proj', exists: (p) => /a2a(-wake)?\.sh$/.test(p) }).code, 3, 'no Git Bash -> 3 with a hint');
  assert.equal(planCommand(['whoami'], { env: { ...env, A2A_BASH: 'C:\\Windows\\System32\\bash.exe' }, platform: 'win32', cwd: 'C:\\proj', exists }).code, 3);
  const ip = planCommand(['install', '--project', 'C:\\proj'], { env, platform: 'win32', cwd: 'C:\\x', exists });
  assert.ok(ip.args[0] && !ip.args[0].includes('\\') && ip.args[1] === 'C:\\proj', 'setup.sh path forward-slash: ' + ip.args[0]);
}
ok('Windows: Git Bash resolution, forward-slash script path');

// 7. a signalled child exits 128+signo
if (process.platform !== 'win32') {
  const hooks = join(tmp, 'hooks2'); mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, 'a2a.sh'), 'kill -TERM $$\n');
  const r = spawnSync(process.execPath, [BIN, 'whoami'], { encoding: 'utf-8', timeout: 60000, env: { ...process.env, A2A_HOOKS_DIR: hooks } });
  assert.equal(r.status, 128 + 15, 'child killed by SIGTERM -> 143');
}
ok('signal exit 128+signo');
rmSync(tmp, { recursive: true, force: true });
ok('cleanup');
console.log(`a2a-cli-contract: ${n} ok`);
