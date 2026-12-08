// codemap-fresh.test.mjs — docs/CODEMAP.md is exactly what lib/gen-codemap.mjs generates from the source (deterministic, no timestamps),
// and the ratcheting size lint (lib/size-lint.mjs) fails on growth / unrecorded files and passes (saying so) on shrinkage. Hermetic.
//   node test/codemap-fresh.test.mjs
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, realpathSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { generate, importsOf } from '../lib/gen-codemap.mjs';
import { measure, compare, baselineProblem } from '../lib/size-lint.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..'); const LINT = join(ROOT, 'lib', 'size-lint.mjs');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-cmap-'))); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0, passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n     ${e.stack.split('\n').slice(0, 5).join('\n     ')}`); } }

await t('docs/CODEMAP.md is fresh (regenerate and diff)', () => {
  const cur = readFileSync(join(ROOT, 'docs', 'CODEMAP.md'), 'utf-8'); const gen = generate();
  assert.equal(gen, cur, 'docs/CODEMAP.md is stale: run `node lib/gen-codemap.mjs` and commit it');
});
await t('generation is deterministic and covers every lib module', () => {
  assert.equal(generate(), generate());
  const g = generate(); for (const f of ['lib/a2a-harnesses.mjs', 'lib/a2a-worker.mjs', 'lib/gen-codemap.mjs', 'lib/size-lint.mjs']) assert.ok(g.includes(`### \`${f}\``), f);
  assert.ok(!/\d{4}-\d{2}-\d{2}T/.test(g), 'no timestamps');
});
await t('the checked-in size baseline passes on the current tree', () => {
  const r = spawnSync(process.execPath, [LINT], { encoding: 'utf-8' }); assert.equal(r.status, 0, r.stdout + r.stderr);
});
await t('compare(): growth and unrecorded files fail, shrinkage and removal do not', () => {
  const c = compare({ a: 10, b: 10, c: 10, d: 10 }, { a: 11, b: 9, c: 10, e: 3 });
  assert.deepEqual(c.grew, [['a', 10, 11]]); assert.deepEqual(c.shrank, [['b', 10, 9]]); assert.deepEqual(c.added, [['e', 3]]); assert.deepEqual(c.removed, ['d']);
});
await t('size lint in a scratch tree: ratchet behaviour end to end', () => {
  const root = join(TMP, 'tree'); mkdirSync(join(root, 'lib'), { recursive: true }); mkdirSync(join(root, 'docs'), { recursive: true });
  const run = (...a) => spawnSync(process.execPath, [LINT, ...a], { encoding: 'utf-8', env: { ...process.env, SIZE_LINT_ROOT: root } });
  const f = join(root, 'lib', 'x.mjs'); writeFileSync(f, 'a\nb\nc\n');
  assert.equal(run().status, 1, 'no baseline fails'); assert.equal(run('--update').status, 0); assert.equal(run().status, 0);
  writeFileSync(f, 'a\nb\n'); let r = run(); assert.equal(r.status, 0); assert.match(r.stdout, /shrank 3 -> 2/);
  assert.equal(run('--update').status, 0); writeFileSync(f, 'a\nb\nc\n'); r = run(); assert.equal(r.status, 1); assert.match(r.stderr, /grew past its recorded size: 2 -> 3/);
  assert.equal(run('--update').status, 1, 'growth is refused without --allow-growth'); assert.equal(run('--update', '--allow-growth').status, 0); assert.equal(run().status, 0);
  writeFileSync(join(root, 'lib', 'y.mjs'), 'q\n'); r = run(); assert.equal(r.status, 1); assert.match(r.stderr, /not in the baseline/);
  assert.ok(Object.keys(measure(root)).includes('lib/y.mjs'));
});
await t('run through a symlinked path: size-lint still detects growth (exit 1) and gen-codemap --check still reports', () => {
  const root = join(TMP, 'tree2'); mkdirSync(join(root, 'lib'), { recursive: true }); mkdirSync(join(root, 'docs'), { recursive: true });
  const link = join(TMP, 'lint-link.mjs'); symlinkSync(LINT, link);
  const run = (...a) => spawnSync(process.execPath, [link, ...a], { encoding: 'utf-8', env: { ...process.env, SIZE_LINT_ROOT: root } });
  const f = join(root, 'lib', 'x.mjs'); writeFileSync(f, 'a\nb\n'); assert.equal(run('--update').status, 0);
  writeFileSync(f, 'a\nb\nc\n'); const r = run(); assert.equal(r.status, 1, 'growth must fail through a symlink, not exit 0 silently'); assert.match(r.stderr, /grew past/);
  const gl = join(TMP, 'gen-link.mjs'); symlinkSync(join(ROOT, 'lib', 'gen-codemap.mjs'), gl);
  const g = spawnSync(process.execPath, [gl, '--check'], { encoding: 'utf-8' }); assert.equal(g.status, 0, g.stderr); assert.match(g.stdout, /fresh/);
});

await t('importsOf(): single-line, multiline, namespace, side-effect and export-from declarations; ignores prose and package imports', () => {
  const f = join(ROOT, 'lib', 'x.mjs');
  const src = "import a from './one.mjs';\nimport {\n  b,\n  c as d,\n} from './two.mjs';\nimport * as e from './three.mjs';\nimport './four.mjs';\nexport {\n x\n} from './five.mjs';\nimport { z } from 'node:fs';\n// import something here\nconst s = 1; // from './no.mjs'\n";
  assert.deepEqual(importsOf(f, src), ['lib/five.mjs', 'lib/four.mjs', 'lib/one.mjs', 'lib/three.mjs', 'lib/two.mjs']);
  assert.ok(/### `lib\/a2a-share\.mjs`[^#]*\* imports:[^\n]*a2a-share-lib\.mjs/.test(generate()), 'a2a-share.mjs imports a2a-share-lib.mjs (multiline import)');
});
await t('baselineProblem(): only a plain object of non-negative integers is valid', () => {
  assert.equal(baselineProblem({ a: 0, b: 12 }), null);
  for (const bad of [null, [], 'x', 3, { a: '5' }, { a: -1 }, { a: 1.5 }, { a: null }, { a: Infinity }, { a: {} }]) assert.ok(baselineProblem(bad), JSON.stringify(bad));
});
await t('size lint fails closed on a malformed baseline; --update refuses unless --force-malformed', () => {
  const root = join(TMP, 'tree2'); mkdirSync(join(root, 'lib'), { recursive: true }); mkdirSync(join(root, 'docs'), { recursive: true });
  const run = (...a) => spawnSync(process.execPath, [LINT, ...a], { encoding: 'utf-8', env: { ...process.env, SIZE_LINT_ROOT: root } });
  writeFileSync(join(root, 'lib', 'x.mjs'), 'a\n'); const bl = join(root, 'docs', 'size-baseline.json');
  for (const bad of ['{"lib/x.mjs":"999"}', '{"lib/x.mjs":-3}', '[1]', '{"lib/x.mjs":null}']) {
    writeFileSync(bl, bad); let r = run(); assert.equal(r.status, 1, bad); assert.match(r.stderr, /malformed/);
    r = run('--update'); assert.equal(r.status, 1, bad); assert.match(r.stderr, /malformed/); assert.equal(readFileSync(bl, 'utf-8'), bad, 'baseline untouched');
  }
  assert.equal(run('--update', '--force-malformed').status, 0); assert.deepEqual(JSON.parse(readFileSync(bl, 'utf-8')), { 'lib/x.mjs': 1 }); assert.equal(run().status, 0);
});

console.log(`\n${failed ? 'FAILED' : 'ALL PASSED'} (${passed} passed, ${failed} failed)`); process.exit(failed ? 1 : 0);
