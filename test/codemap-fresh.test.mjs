// codemap-fresh.test.mjs — docs/CODEMAP.md is exactly what lib/gen-codemap.mjs generates from the source (deterministic, no timestamps),
// and the ratcheting size lint (lib/size-lint.mjs) fails on growth / unrecorded files and passes (saying so) on shrinkage. Hermetic.
//   node test/codemap-fresh.test.mjs
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, realpathSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { generate, importsOf, missingExplanations } from '../lib/gen-codemap.mjs';
import { exportDecls, specsFromAgents } from '../lib/codemap-exports.mjs';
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
await t('every export of every map-covered lib file has a one-line explanation (no allowlist)', () => {
  assert.deepEqual(missingExplanations(), [], 'add a `// what and why` line directly above each export listed');
  assert.ok(!generate().includes('MISSING EXPLANATION'));
});
await t('exportDecls(): explanation parsed from `//` and `/** */` lines directly above; missing, blank-separated, directive and too-short comments are missing', () => {
  const src = ['// Adds two numbers for the caller.', 'export function add() {}', '/** Holds the answer constant. */', 'export const A = 1;', '', 'export const B = 2;',
    '// eslint-disable-next-line no-x', 'export function c() {}', '// short', 'export class D {', '  // members need no comment', '  m() {}', '}',
    '// Default entry point of the module.', 'export default function make() {}',
    '// A longer block explaining the history', '// and ending in a fragment of the sentence.', 'export function frag() {}',
    '// A longer block explaining the history', '/** The clean one-line explanation instead. */', 'export function clean() {}'].join('\n');
  const d = Object.fromEntries(exportDecls(src).map((e) => [e.name, e.explanation]));
  assert.equal(d.add, 'Adds two numbers for the caller.'); assert.equal(d.A, 'Holds the answer constant.');
  assert.equal(d.B, null); assert.equal(d.c, null); assert.equal(d.D, null); assert.equal(d.default, 'Default entry point of the module.');
  assert.equal(d.frag, null, 'the tail of a multi-line // block is a fragment'); assert.equal(d.clean, 'The clean one-line explanation instead.');
});
await t('exportDecls(): multi-name const, export lists, local-declaration comments and re-exports', () => {
  const src = ['// Two constants sharing one comment.', 'export const a = 1, b = [2, 3], c = { x: 1, y: 2 };', 'export const z = 1, w = 2;', 'export const tc = 5; // trailing, comment with commas, nothing more',
    '// Does the local work for callers.', 'function local() {}', 'const bare = 1;', '// Exports a mix of local and bare names.', 'export { local, bare as renamed };',
    'export {', '  q,', '  r as s,', "} from './m.mjs';", '// Re-exports helpers from the neighbour module.', "export { t } from './n.mjs';"].join('\n');
  const d = Object.fromEntries(exportDecls(src).map((e) => [e.name, e.explanation]));
  assert.deepEqual(Object.keys(d).sort(), ['a', 'b', 'c', 'local', 'q', 'renamed', 's', 't', 'tc', 'w', 'z']);
  assert.equal(d.a, 'Two constants sharing one comment.'); assert.equal(d.b, d.a); assert.equal(d.c, d.a);
  assert.equal(d.z, null); assert.equal(d.w, null);
  assert.equal(d.local, 'Does the local work for callers.'); assert.equal(d.renamed, 'Exports a mix of local and bare names.');
  assert.equal(d.q, null); assert.equal(d.s, null); assert.equal(d.t, 'Re-exports helpers from the neighbour module.');
});
await t('specsFromAgents(): spec column per lib file, braces expanded; generated map shows spec and explanation next to the symbol', () => {
  const md = ['## lib/ modules (x)', '', '| File | Resp | Spec |', '|---|---|---|', '| `a.mjs` | thing | a2a-wake.md |', '| `x/{b,c}.mjs` | things | spec.md section 2 |', '| `d.mjs` | none | |', '## next', '| `e.mjs` | y | no.md |'].join('\n');
  const s = specsFromAgents(md); assert.equal(s.get('a.mjs'), 'a2a-wake.md'); assert.equal(s.get('x/b.mjs'), 'spec.md section 2'); assert.equal(s.get('x/c.mjs'), 'spec.md section 2');
  assert.ok(!s.has('d.mjs') && !s.has('e.mjs'));
  const g = generate(); assert.match(g, /### `lib\/a2a-share-net\.mjs`[^#]*\* spec: a2a-sharing\.md/); assert.match(g, /\n {2}\* `guardedGet`: \S/);
});
await t('gen-codemap --missing and --check exit 0 on the checked-in tree', () => {
  for (const a of ['--missing', '--check']) { const r = spawnSync(process.execPath, [join(ROOT, 'lib', 'gen-codemap.mjs'), a], { encoding: 'utf-8' }); assert.equal(r.status, 0, r.stdout + r.stderr); }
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
