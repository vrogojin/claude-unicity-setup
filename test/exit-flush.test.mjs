// exitFlush (lib/exit-flush.mjs): a CLI that prints a lot and then exits must not lose output through a pipe (macOS truncated it at ~8 KB
// with a bare process.exit()), and must still exit with the requested code. Hermetic: spawns node with a one-line script.
import { spawnSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const MOD = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'exit-flush.mjs');
let fail = 0;
const t = (name, fn) => { try { fn(); console.log(`  PASS ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n        ${e.message}`); } };
const run = (script) => spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf-8', maxBuffer: 64 << 20 });
t('1 MB on stdout and a message on stderr both arrive in full, exit code kept', () => {
  const r = run(`import { exitFlush } from ${JSON.stringify(MOD)}; console.log('x'.repeat(1 << 20)); console.error('tail-err'); exitFlush(4);`);
  assert.equal(r.status, 4); assert.equal(r.stdout.length, (1 << 20) + 1); assert.match(r.stderr, /tail-err/);
});
t('exit code 0 and an empty run exit promptly', () => {
  const r = run(`import { exitFlush } from ${JSON.stringify(MOD)}; exitFlush(0);`); assert.equal(r.status, 0);
});
console.log(fail ? `${fail} FAILED` : 'all passed'); process.exit(fail ? 1 : 0);
