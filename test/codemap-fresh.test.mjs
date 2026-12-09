// codemap-fresh.test.mjs — docs/CODEMAP.md is exactly what lib/gen-codemap.mjs generates from the source (deterministic, no timestamps),
// and the ratcheting size lint (lib/size-lint.mjs) fails on growth / unrecorded files and passes (saying so) on shrinkage. Hermetic.
//   node test/codemap-fresh.test.mjs
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync, realpathSync, symlinkSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { generate, importsOf, missingExplanations } from '../lib/gen-codemap.mjs';
import { exportDecls, specsFromAgents } from '../lib/codemap-exports.mjs';
import { lex } from '../lib/codemap-lex.mjs';
import { measure, compare, baselineProblem } from '../lib/size-lint.mjs';
const lexMasked = (src) => lex(src).masked;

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
await t('gen-codemap --missing and --check exit 0 on the checked-in tree', () => {
  for (const a of ['--missing', '--check']) { const r = spawnSync(process.execPath, [join(ROOT, 'lib', 'gen-codemap.mjs'), a], { encoding: 'utf-8' }); assert.equal(r.status, 0, r.stdout + r.stderr); }
});
// ---- export inventory + explanations: independently specified expectations (fixtures that real node can import, hand-written name lists) ----
const FIXTURE_DEP = 'export const depA = 1;\n';
const FIXTURE = [
  'export const a = "x,phantom", b = 2;',
  'const t = `',
  'export const inTemplate = 1;',
  '${ 1 + 1 } export const inTemplate2 = 2;',
  '`;',
  '/*',
  'export const inBlock = 1;',
  '*/',
  "const re = /export const inRegex = 1;\"/g; const s2 = 'export const inString = 1;'; let q = 1; export const afterStmt = 3;",
  'export const { d, e: f, ...g } = { d: 1, e: 2, h: 3, i: 4 };',
  'export const [h1, , h2 = 5, ...h3] = [1, 2];',
  'export const m1 = 1,',
  '  m2 = [1,',
  '    2],',
  '  m3 = (() => 3)();',
  'export function* gen() {}',
  'export function * gen2() {}',
  'export async function af() {}',
  'export async function* ag() {}',
  'export class K {}',
  'export const n1 = 1',
  'export const n2 = true',
  '  ? 1',
  '  : 2',
  'export let l1 = 1, l2;',
  'export var v1;',
  'const o = { export: 1 }; void o.export; void re; void q; void t;',
  'export { s2 as renamed };',
  "export * from './fx-dep.mjs';",
  "export * as ns from './fx-dep.mjs';",
  'export default function () {}',
  '',
].join('\n');
const FIXTURE_NAMES = ['a', 'afterStmt', 'af', 'ag', 'b', 'd', 'default', 'f', 'g', 'gen', 'gen2', 'h1', 'h2', 'h3', 'K', 'l1', 'l2', 'm1', 'm2', 'm3', 'n1', 'n2', 'ns', 'renamed', 'v1'].sort();

await t('inventory: syntax-aware names equal a hand-written list AND the real module namespace of the fixture (strings, templates, regex, comments are not code)', async () => {
  writeFileSync(join(TMP, 'fx-dep.mjs'), FIXTURE_DEP); writeFileSync(join(TMP, 'fx.mjs'), FIXTURE);
  const names = exportDecls(FIXTURE).map((e) => e.name).filter((n) => !n.startsWith('* from'));
  assert.deepEqual([...names].sort(), FIXTURE_NAMES, 'hand-written expected list');
  const ns = Object.keys(await import(pathToFileURL(join(TMP, 'fx.mjs')).href)).filter((n) => n !== 'depA');
  assert.deepEqual([...ns].sort(), FIXTURE_NAMES, 'the list itself matches what node really exports');
  assert.ok(exportDecls(FIXTURE).some((e) => e.name === '* from ./fx-dep.mjs'), 'export * is an entry of its own');
  for (const phantom of ['phantom', 'inTemplate', 'inTemplate2', 'inBlock', 'inRegex', 'inString']) assert.ok(!names.includes(phantom), phantom);
});
await t('inventory: every real lib module exports exactly the names the map lists (cross-check against the live namespaces)', () => {
  const files = readdirSync(join(ROOT, 'lib'), { recursive: true }).filter((f) => f.endsWith('.mjs')).sort();
  const withExports = files.filter((f) => exportDecls(readFileSync(join(ROOT, 'lib', f), 'utf-8')).length > 0);
  assert.ok(withExports.length >= 30, 'most modules export something');
  const prog = 'const out = {}; for (const f of JSON.parse(process.env.CMAP_FILES)) { try { out[f] = Object.keys(await import(process.env.CMAP_ROOT + "/" + f)); } catch (e) { out[f] = "ERR " + e.message; } } console.log(JSON.stringify(out)); process.exit(0);';
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', prog], { encoding: 'utf-8', env: { ...process.env, CMAP_FILES: JSON.stringify(withExports), CMAP_ROOT: pathToFileURL(join(ROOT, 'lib')).href.replace(/\/$/, '') }, timeout: 120000, maxBuffer: 1 << 24 });
  assert.equal(r.status, 0, r.stderr); const live = JSON.parse(r.stdout.trim().split('\n').pop());
  let total = 0;
  for (const f of withExports) {
    const mine = exportDecls(readFileSync(join(ROOT, 'lib', f), 'utf-8')).map((e) => e.name).filter((n) => !n.startsWith('* from')).sort(); total += mine.length;
    assert.ok(Array.isArray(live[f]), `${f}: ${live[f]}`); assert.deepEqual(mine, [...live[f]].sort(), f);
  }
  assert.ok(total >= 390, `inventory too small: ${total}`);
  for (const f of files.filter((x) => !withExports.includes(x))) assert.ok(!/(^|[^.\w$])export\s+(default|const|let|var|function|async|class|\{|\*)/m.test(lexMasked(readFileSync(join(ROOT, 'lib', f), 'utf-8'))), `${f} has an export the parser missed`);
});
await t('explanations: standalone // and /** */ lines directly above count; blank-separated, directive, copyright, too-short and multi-line-tail comments do not', () => {
  const src = ['// Adds two numbers for the caller.', 'export function add() {}', '/** Holds the answer constant. */', 'export const A = 1;', '', 'export const B = 2;',
    '// eslint-disable-next-line no-x', 'export function c() {}', '// short', 'export class D {', '  // members need no comment', '  m() {}', '}',
    '// Copyright 2026 Example Corp. All rights reserved.', 'export function cp() {}',
    '// A longer block explaining the history', '// and ending in a fragment of the sentence.', 'export function frag() {}',
    '// A longer block explaining the history', '/** The clean one-line explanation instead. */', 'export function clean() {}',
    '// Default entry point of the module.', 'export default function make() {}'].join('\n');
  const d = Object.fromEntries(exportDecls(src).map((e) => [e.name, e.explanation]));
  assert.equal(d.add, 'Adds two numbers for the caller.'); assert.equal(d.A, 'Holds the answer constant.'); assert.equal(d.default, 'Default entry point of the module.');
  assert.equal(d.clean, 'The clean one-line explanation instead.');
  for (const n of ['B', 'c', 'D', 'cp', 'frag']) assert.equal(d[n], null, n);
});
await t('explanations: text inside strings, templates, regexes and block comments never supplies or invents anything', () => {
  const src = ['const doc = "// A documented example in a string.\\nexport const real = 1;";', 'const tpl = `', '// Documented example inside a template literal.', 'export const real2 = 1;', '`;',
    '/* // Fake explanation in a block comment', '   export const real3 = 1; */', 'export const real = 1;', 'export const real2 = 2;', 'export const real3 = 3;',
    '// The first one is a real explanation for x.', 'export const x = "a,phantom", y = 1;'].join('\n');
  const d = Object.fromEntries(exportDecls(src).map((e) => [e.name, e]));
  assert.deepEqual(Object.keys(d).sort(), ['real', 'real2', 'real3', 'x', 'y']);
  for (const n of ['real', 'real2', 'real3']) assert.equal(d[n].explanation, null, n);
  assert.equal(d.x.explanation, null, 'multi-name statement: no explanation, split it'); assert.equal(d.y.explanation, null);
});
await t('explanations: a statement that exports several names gets none; export lists need a per-name local explanation; same-line exports are not documented', () => {
  const src = ['/** Two constants sharing one comment. */', 'export const a = 1, b = 2;', '/** Does the local work for callers. */', 'function local() {}', '/** Holds one value. */', 'const val = 1;',
    'export { local, val as renamed };', '/** Re-exports one helper. */', "export { t } from './n.mjs';", '/** Re-exports two. */', "export { u, w } from './m.mjs';",
    '/** Documented local ending in dollar. */', 'function dollar$() {}', 'export { dollar$ };', 'let z = 1; export const afterOther = 2;'].join('\n');
  const d = Object.fromEntries(exportDecls(src).map((e) => [e.name, e.explanation]));
  assert.equal(d.a, null); assert.equal(d.b, null);
  assert.equal(d.local, 'Does the local work for callers.'); assert.equal(d.renamed, 'Holds one value.'); assert.equal(d.t, 'Re-exports one helper.');
  assert.equal(d.u, null); assert.equal(d.w, null); assert.equal(d.dollar$, 'Documented local ending in dollar.'); assert.equal(d.afterOther, null);
});
await t('inventory fails closed: an export it cannot classify throws instead of being omitted; an object key or member named export is not an export', () => {
  for (const bad of ['export enum X {}', 'export interface Y {}', 'export async x;', 'export const = 1;', 'export const { a ] = o;']) assert.throws(() => exportDecls(bad), /codemap/, bad);
  assert.deepEqual(exportDecls('const o = { export: 1 }; o.export(2); x.export;').map((e) => e.name), []);
});
await t('lexer: postfix ++/-- before / is a division, an if/while/for header paren before / is a regex, unterminated constructs fail closed naming the file', () => {
  const names = (src) => exportDecls(src).map((e) => e.name);
  assert.deepEqual(names("let i = 0, t; i++ / 2, t = 'a/'; export const leak = 1;"), ['leak']);
  assert.deepEqual(names("let i = 0; i-- / 2; const u = 'x/'; export const leak2 = 1;"), ['leak2']);
  assert.deepEqual(names('if (x) /`/.test(y);\nexport const afterIf = 1;'), ['afterIf']);
  assert.deepEqual(names('while (x) /"/.test(y);\nfor (;;) /\'/.test(y);\nexport const afterLoops = 1;'), ['afterLoops']);
  assert.deepEqual(names('const r = (a) / 2; const s = a[0] / 3; export const afterDiv = 1;'), ['afterDiv']);
  assert.deepEqual(names('const z = ++i / 2; const w = + /re"/.source; export const afterPrefix = 1;'), ['afterPrefix']);
  for (const [bad, what] of [['export const a = 1;\nconst t = `never closed;\n', 'template literal'], ["const s = 'open\nexport const b = 1;", 'string'], ['export const c = 1;\n/* never closed', 'block comment'], ['const r = /abc\nexport const d = 1;', 'regex literal']]) {
    assert.throws(() => exportDecls(bad, 'lib/broken.mjs'), (e) => e.message.includes('lib/broken.mjs') && e.message.includes(what), what);
  }
  assert.throws(() => exportDecls('export enum X {}', 'lib/x.mjs'), /lib\/x\.mjs: cannot classify export at line 1/);
});
await t('explanations: the comment above an export list wins over the local declaration; only top-level declarations supply local docs', () => {
  const src = ['/** Documented at the local declaration. */', 'const x = 1;', '/** Documented at the export list instead. */', 'export { x };',
    'function outer() {', '  /** A nested declaration must not document the export. */', '  const nested = 1; return nested;', '}', 'const nested = 2;', 'export { nested };'].join('\n');
  const d = Object.fromEntries(exportDecls(src).map((e) => [e.name, e.explanation]));
  assert.equal(d.x, 'Documented at the export list instead.'); assert.equal(d.nested, null);
});
await t('specs: table cells parse with pipes inside backticks; the real inbox row gives its own two specs; malformed rows throw; tool rows point at AGENTS.md', () => {
  const md = ['## lib/ modules (x)', '', '| File | Resp | Spec |', '|---|---|---|', '| `a.mjs` | thing | a2a-wake.md |', '| `x/{b,c}.mjs` | uses `put|stage|get` and \\| | spec.md section 2 |', '| `d.mjs` | none | |', '## next', '| `e.mjs` | y | no.md |'].join('\n');
  const s = specsFromAgents(md); assert.equal(s.get('a.mjs'), 'a2a-wake.md'); assert.equal(s.get('x/b.mjs'), 'spec.md section 2'); assert.equal(s.get('x/c.mjs'), 'spec.md section 2');
  assert.ok(!s.has('d.mjs') && !s.has('e.mjs'));
  assert.throws(() => specsFromAgents('## lib/ modules\n| `a.mjs` | one | two | three |\n'), /expected 3/);
  const real = specsFromAgents(readFileSync(join(ROOT, 'AGENTS.md'), 'utf-8'));
  assert.equal(real.get('a2a-inbox.mjs'), 'a2a-wake.md, a2a-concurrency-audit.md');
  for (const f of ['gen-codemap.mjs', 'codemap-exports.mjs', 'codemap-lex.mjs', 'size-lint.mjs']) assert.equal(real.get(f), 'AGENTS.md', f);
  const g = generate(); assert.match(g, /### `lib\/a2a-inbox\.mjs`[^#]*\* spec: a2a-wake\.md, a2a-concurrency-audit\.md/); assert.match(g, /### `lib\/a2a-share-net\.mjs`[^#]*\* spec: a2a-sharing\.md/);
  assert.ok(!/spec: stage/.test(g) && !/spec: this file/.test(g)); assert.match(g, /\n {2}\* `guardedGet`: \S/);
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
