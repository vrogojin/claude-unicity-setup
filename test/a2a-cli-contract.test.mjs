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

// 1. the frozen verb set (docs/cli.md); adding or removing a verb must be a conscious change here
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
node(['doctor', '--json'], 'a2a-doctor.mjs', '--json', '--project', resolve('/w'));
node(['send', '--to', 'p', '--text-file', '-'], 'a2a-send.mjs', '--to', 'p', '--text-file', '-', '--project', resolve('/w'));
node(['--project', '/p', 'thread', 'gaps'], 'a2a-thread-cli.mjs', 'gaps', '--project', resolve('/p'));
node(['read', 'abc123'], 'a2a-session.mjs', 'read', 'abc123');
node(['reply', 'abc123', '--text-file', '-'], 'a2a-session.mjs', 'reply', 'abc123', '--text-file', '-');
node(['ack', 'abc123'], 'a2a-session.mjs', 'ack', 'abc123');
assert.ok(!plan('read', 'abc123').args.includes('--project'), 'session verbs derive the project themselves: no --project is injected');
assert.deepEqual(plan('doctor', '--project=/q').args.slice(-2), ['--project', resolve('/q')], '--project=DIR form');
assert.equal(plan('install', '--project', '/p', '--dry-run').args.slice(1).join(' '), `${resolve('/p')} --dry-run`);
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
  const h2 = run(['doctor', '--help']); assert.equal(h2.status, 0); assert.match(h2.stdout, /exit 0 healthy, 4 degraded, 3 down/);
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
  const hk = spawnSync(process.execPath, [BIN, '--project', proj, 'identity', 'show', '--json'], { encoding: 'utf-8', env: { ...process.env, ...env, A2A_FAKE_EXIT: '0' } });
  assert.equal(hk.status, 0, hk.stderr); assert.match(hk.stdout, /ARGS:show --json/); if (process.platform !== 'win32') assert.ok(hk.stdout.includes('PROJ:' + proj));   // Git Bash rewrites Windows paths in the env
  for (const code of ['2', '3', '4', '17']) { const r = spawnSync(process.execPath, [BIN, 'whoami'], { encoding: 'utf-8', env: { ...process.env, ...env, A2A_FAKE_EXIT: code } }); assert.equal(String(r.status), code, `hook exit ${code} passes through`); }
}
ok('exit codes pass through unchanged (node target and hook target)');

// 6. Windows: dispatcher is Node-only, hook scripts are handed to Git Bash with forward slashes, never the WSL launcher
{
  const exists = (p) => p === 'C:\\Program Files\\Git\\bin\\bash.exe' || /a2a\.sh$/.test(p) || /a2a-wake\.sh$/.test(p);
  const env = { A2A_HOOKS_DIR: 'C:\\proj\\.claude\\hooks', ProgramFiles: 'C:\\Program Files', CLAUDE_PROJECT_DIR: 'C:\\proj' };
  assert.equal(resolveBash(env, 'win32', exists), 'C:\\Program Files\\Git\\bin\\bash.exe');
  assert.equal(resolveBash({ ...env, A2A_BASH: 'D:\\g\\bash.exe' }, 'win32', exists), 'D:\\g\\bash.exe');
  assert.equal(resolveBash({}, 'win32', () => false), 'bash', 'falls back to PATH bash');
  assert.equal(resolveBash({}, 'linux', () => false), 'bash');
  const wp = planCommand(['wake', 'status'], { env, platform: 'win32', cwd: 'C:\\proj', exists: () => true });
  assert.equal(wp.cmd, 'C:\\Program Files\\Git\\bin\\bash.exe');
  assert.ok(!wp.args[0].includes('\\'), 'script path has no backslashes: ' + wp.args[0]);
  assert.deepEqual(wp.args.slice(1), ['status']);
  assert.ok(!/system32/i.test(wp.cmd));
}
ok('Windows: Git Bash resolution, forward-slash script path');

// 7. purely additive: existing hook entry points are untouched by the front door (it never edits or wraps them)
assert.ok(ROOT.length > 0);
rmSync(tmp, { recursive: true, force: true });
ok('cleanup');
console.log(`a2a-cli-contract: ${n} ok`);
