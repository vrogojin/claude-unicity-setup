// a2a-hook-env.test.mjs - Node spawns our hook scripts under `bash -p` with a scrubbed environment (docs/a2a-hook-threat-model.md).
// Hermetic: a fake hook calls `jq` and `bash`; exported shadow functions and a BASH_ENV file would leave a marker if they took effect.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hookSpawnEnv, hookBashArgs, isScrubbedName, HOOK_BASH_FLAGS } from '../lib/a2a-hook-env.mjs';
import { runHook } from '../lib/a2a-hook-exec.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
let n = 0; const ok = (m) => { n++; console.log(`  ok ${n} ${m}`); };
const tmp = mkdtempSync(join(tmpdir(), 'a2a-hook-env-'));

// 1. the scrub list, case-insensitively, extra applied last, input untouched
{
  const env = { PATH: '/bin', BASH_ENV: '/x', ENV: '/y', SHELLOPTS: 'xtrace', BASHOPTS: 'x', POSIXLY_CORRECT: '1', CDPATH: '/c', GLOBIGNORE: '*', 'BASH_FUNC_jq%%': '() { :; }', bash_func_x: 'y', KEEP: '1' };
  const out = hookSpawnEnv(env, { CLAUDE_PROJECT_DIR: '/p' });
  assert.deepEqual(out, { PATH: '/bin', KEEP: '1', CLAUDE_PROJECT_DIR: '/p' });
  assert.ok('BASH_ENV' in env, 'the input is not mutated');
  assert.ok(isScrubbedName('Bash_Env') && isScrubbedName('BASH_FUNC_x%%') && !isScrubbedName('BASH_VERSION') && !isScrubbedName('PATH'));
  assert.deepEqual(hookBashArgs('/h/a.sh', ['x']), ['-p', '/h/a.sh', 'x']); assert.deepEqual([...HOOK_BASH_FLAGS], ['-p']);
}
ok('scrub list and argv');

// 2. real spawn path: exported function shadows and BASH_ENV do not take effect under runHook; the control (plain bash) proves the test can see them
const hooks = join(tmp, 'hooks'); mkdirSync(hooks, { recursive: true });
const mark = join(tmp, 'mark'); const benv = join(tmp, 'benv.sh');
writeFileSync(benv, `printf 'BASH_ENV ' >> "${mark}"\n`);
writeFileSync(join(hooks, 'on-dm.sh'), 'cat >/dev/null; jq --version >/dev/null 2>&1; bash -c true; echo "ok" > "$DONE"\n');
const shadow = { 'BASH_FUNC_jq%%': `() {  printf 'jq-shadow ' >> "${mark}"\n}`, 'BASH_FUNC_bash%%': `() {  printf 'bash-shadow ' >> "${mark}"\n}`, BASH_ENV: benv };
if (process.platform !== 'win32') {
  const done = join(tmp, 'done');
  const ctl = spawnSync('bash', [join(hooks, 'on-dm.sh')], { input: '{}', env: { ...process.env, ...shadow, DONE: done }, encoding: 'utf-8' });
  assert.equal(ctl.status, 0, ctl.stderr);
  const seen = existsSync(mark) ? readFileSync(mark, 'utf-8') : '';
  assert.match(seen, /BASH_ENV/); assert.match(seen, /bash-shadow/, 'control: without -p the shadows DO run (the test is sensitive): ' + seen);
  rmSync(mark, { force: true }); rmSync(done, { force: true });
  const saved = { ...process.env }; Object.assign(process.env, shadow, { DONE: done });
  let r; try { r = await runHook('on-dm.sh', {}, hooks, { log: () => {}, timeoutMs: 30000 }); } finally { for (const k of Object.keys(shadow)) delete process.env[k]; delete process.env.DONE; Object.assign(process.env, saved); }
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(existsSync(done), true, 'the hook ran to completion');
  assert.equal(existsSync(mark), false, 'no shadow or BASH_ENV took effect through the Node spawn: ' + (existsSync(mark) ? readFileSync(mark, 'utf-8') : ''));
}
ok('exported function shadows and BASH_ENV are inert through runHook');

// 3. regression guard: every Node site that spawns one of OUR hook scripts goes through hookBashArgs (-p) or the guard's own -p argv
{
  const exempt = new Set(['a2a-cli.mjs', 'a2a-desktop-cli.mjs', 'a2a-hook-env.mjs']);   // the user-invoked front door and the desktop diagnostic run the user's own bash
  for (const name of readdirSync(join(REPO, 'lib')).filter((f) => f.endsWith('.mjs') && !exempt.has(f))) {
    const src = readFileSync(join(REPO, 'lib', name), 'utf-8');
    for (const m of src.matchAll(/(?:spawn|spawnSync|execFile|execFileSync)\(\s*'bash',\s*([^\n]{0,60})/g)) assert.ok(/^(hookBashArgs\(|guardArgs\(|\['-p')/.test(m[1]), `${name}: bash spawned without -p: ${m[0]}`);
    if (/spawn\(\s*'bash'/.test(src) && !/hookSpawnEnv|guardEnv/.test(src)) assert.fail(`${name}: spawns bash without the scrubbed env`);
  }
}
ok('no unhardened bash spawn of a hook in lib/');
rmSync(tmp, { recursive: true, force: true });
console.log(`a2a-hook-env: ${n} ok`);
