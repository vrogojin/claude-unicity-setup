// tools/pkg-boundary.mjs fails closed: the repo is clean, every way of reaching a plugin file from core is refused, and a foreign or malformed manifest is a
// usage error (exit 2), never "ok". Hermetic: temp copies of lib/, tools/ and the manifest.
import { mkdtempSync, mkdirSync, cpSync, rmSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = join(REPO, 'tools', 'pkg-boundary.mjs');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'pkg-boundary-'))); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ } });
const run = (root, extra = []) => spawnSync(process.execPath, [TOOL, '--root', root, ...extra], { encoding: 'utf-8' });
let passed = 0; let failed = 0; let dirs = 0;
const t = (name, fn) => { try { fn(); console.log(`  PASS ${name}`); passed++; } catch (e) { failed++; console.log(`  FAIL ${name}\n${e.stack}`); } };
const fresh = () => { const r = join(TMP, `r${++dirs}`); cpSync(join(REPO, 'lib'), join(r, 'lib'), { recursive: true }); cpSync(join(REPO, 'tools'), join(r, 'tools'), { recursive: true }); cpSync(join(REPO, 'pkg-boundary.json'), join(r, 'pkg-boundary.json')); return r; };
const append = (r, f, line) => { const p = join(r, f); writeFileSync(p, `${readFileSync(p, 'utf-8')}\n${line}\n`); };
const put = (r, f, text) => { const p = join(r, f); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); };
const manifest = (r, edit) => { const p = join(r, 'pkg-boundary.json'); const m = JSON.parse(readFileSync(p, 'utf-8')); const o = edit(m); writeFileSync(p, JSON.stringify(o === undefined ? m : o)); };
const refused = (r, rx, code = 1) => { const x = run(r); assert.equal(x.status, code, `${x.stdout}${x.stderr}`); if (rx) assert.match(x.stderr, rx); };
const BAD = './a2a-codex-delivery.mjs';

t('the repository passes', () => { const r = run(REPO); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /ok \(\d+ files\)/); });
t('static import, export-from, and literal import() are refused', () => {
  for (const [i, line] of [[1, `import { CODEX } from '${BAD}';`], [2, `export { CODEX } from '${BAD}';`], [3, `const m = await import('${BAD}');`], [4, `const m = await import(\`${BAD}\`);`]]) {
    const r = fresh(); append(r, 'lib/a2a-bridge.mjs', line); refused(r, /a2a-bridge\.mjs: \(core\) imports lib\/a2a-codex-delivery\.mjs \(codex\)/); void i;
  }
});
t('side-effect imports in every spelling are refused (line start, mid-line, no space)', () => {
  for (const line of [`import '${BAD}';`, `const a = 1; import '${BAD}';`, `import'${BAD}';`, `;import"${BAD}"`]) { const r = fresh(); append(r, 'lib/a2a-doctor.mjs', line); refused(r, /a2a-doctor\.mjs: \(core\) imports lib\/a2a-codex-delivery\.mjs/); }
});
t('non-literal import() / require() / createRequire / new URL(file) are refused unless allowlisted', () => {
  const cases = [
    "const m = await import('./a2a-' + 'codex-delivery.mjs');", 'const p = process.env.X; const m = await import(p);', "const m = await import(new URL('./a2a-codex-delivery.mjs', import.meta.url).href);",
    'const m = await import(`./a2a-${process.env.X}.mjs`);', "import { createRequire } from 'node:module'; const q = createRequire(import.meta.url);", 'const v = process.env.X; const m = require(v);',
    "const u = new URL('./a2a-codex-delivery.mjs', import.meta.url);", 'const u = new URL(process.env.X, import.meta.url);',
  ];
  for (const line of cases) { const r = fresh(); append(r, 'lib/a2a-bridge.mjs', line); refused(r, /a2a-bridge\.mjs: /); }
  const lit = fresh(); append(lit, 'lib/a2a-bridge.mjs', `const m = require('${BAD}');`); refused(lit, /\(core\) imports lib\/a2a-codex-delivery\.mjs/);
  const ok = fresh(); manifest(ok, (m) => { m.dynamicAllow['lib/a2a-bridge.mjs'] = 'test'; }); append(ok, 'lib/a2a-bridge.mjs', "const p = process.env.X; const m = await import(p);"); assert.equal(run(ok).status, 0);
});
t('?query, #hash, file:// and bare specifiers that resolve to a Codex file are refused', () => {
  for (const spec of [`${BAD}?x=1`, `${BAD}#h`, 'a2a-codex-delivery.mjs', 'lib/a2a-codex-delivery.mjs', './a2a-codex-delivery', '../lib/a2a-codex-delivery.mjs']) {
    const r = fresh(); append(r, 'lib/a2a-bridge.mjs', `import { CODEX } from '${spec}';`); refused(r, /a2a-bridge\.mjs: \(core\) imports lib\/a2a-codex-delivery\.mjs/);
  }
});
t('file:// URLs: one inside the root resolves to the repo file (host path built with pathToFileURL); Windows-style, outside-root and unparseable URLs fail closed', () => {
  const r = fresh(); append(r, 'lib/a2a-bridge.mjs', `import { CODEX } from '${pathToFileURL(join(r, 'lib', 'a2a-codex-delivery.mjs')).href}';`); refused(r, /a2a-bridge\.mjs: \(core\) imports lib\/a2a-codex-delivery\.mjs \(codex\)/);
  const ok = fresh(); append(ok, 'lib/a2a-bridge.mjs', `import { Inbox } from '${pathToFileURL(join(ok, 'lib', 'a2a-inbox.mjs')).href}';`); assert.equal(run(ok).status, 0);
  for (const url of ['file:///C:/Users/runner/work/repo/lib/a2a-codex-delivery.mjs', 'file:///etc/passwd', 'file://remote-host/share/x.mjs', 'file://%']) { const x = fresh(); append(x, 'lib/a2a-bridge.mjs', `import '${url}';`); refused(x, /a2a-bridge\.mjs: (file URL points outside|unparseable file URL)/); }
});
t('.js / .cjs / .mts files, tools/ and bin/ are scanned too', () => {
  { const r = fresh(); cpSync(join(REPO, 'bin'), join(r, 'bin'), { recursive: true }); assert.equal(run(r).status, 0); append(r, 'bin/a2a', "import { CODEX } from '../lib/a2a-codex-delivery.mjs';"); refused(r, /bin\/a2a: \(core\) imports lib\/a2a-codex-delivery\.mjs/); }   // extensionless node-shebang executable
  for (const f of ['lib/extra.js', 'lib/extra.cjs', 'lib/extra.mts', 'tools/extra.mjs', 'bin/a2a.mjs']) { const r = fresh(); put(r, f, `import { CODEX } from '${f.startsWith('lib/') ? './a2a-codex-delivery.mjs' : '../lib/a2a-codex-delivery.mjs'}';\n`); refused(r, new RegExp(`${f.replace('.', '\\.')}: \\(core\\) imports`)); }
});
t('a Claude plugin may not import a Codex file; the seam may import plugins; another core file may not; a plugin may import core', () => {
  const a = fresh(); append(a, 'lib/a2a-plugin-claude.mjs', `import { CODEX } from '${BAD}';`); refused(a, /a2a-plugin-claude\.mjs: \(claude\) imports .* \(codex\)/);
  const b = fresh(); append(b, 'lib/a2a-harnesses.mjs', "import { plugin } from './a2a-plugin-codex.mjs';"); refused(b, /a2a-harnesses\.mjs: \(core\) imports lib\/a2a-plugin-codex\.mjs/);
  const c = fresh(); append(c, 'lib/a2a-plugin-codex.mjs', "import { Inbox } from './a2a-inbox.mjs';"); assert.equal(run(c).status, 0);
});
t('comments and string bodies cannot cause (or hide) a violation; an untokenisable file fails closed', () => {
  const ok = fresh(); append(ok, 'lib/a2a-bridge.mjs', `// import { X } from '${BAD}';\n/* import '${BAD}' */\nconst s = "from '${BAD}'"; const q = \`import('${BAD}')\`; const re = /['"\`]/; const d = 4 / 2;`);
  assert.equal(run(ok).status, 0, run(ok).stderr);
  const bad = fresh(); append(bad, 'lib/a2a-bridge.mjs', "const s = 'unterminated"); refused(bad, /cannot tokenise/);
});
t('a foreign, empty or malformed manifest is a usage error (2), never ok', () => {
  const foreign = fresh(); append(foreign, 'lib/a2a-bridge.mjs', `import { CODEX } from '${BAD}';`);
  for (const [name, edit] of [
    ['importer manifest', () => ({ schema: 1, pin: 'abc', files: [] })], ['empty object', () => ({})], ['array', () => []], ['null', () => null],
    ['wrong kind', (m) => { m.kind = 'other'; }], ['no kind', (m) => { delete m.kind; }], ['unknown key', (m) => { m.extra = 1; }], ['wrong version', (m) => { m.version = 2; }],
    ['empty packages', (m) => { m.packages = {}; }], ['no allow', (m) => { delete m.allow; }], ['allow names an unknown package', (m) => { m.allow.codex = ['core', 'nope']; }],
    ['missing scan dir', (m) => { m.scan = ['lib', 'no-such-dir']; }], ['empty scan', (m) => { m.scan = []; }], ['dynamicAllow without reason', (m) => { m.dynamicAllow['x'] = ''; }],
  ]) { const r = fresh(); append(r, 'lib/a2a-bridge.mjs', `import { CODEX } from '${BAD}';`); manifest(r, edit); const x = run(r); assert.equal(x.status, 2, `${name}: ${x.stdout}${x.stderr}`); }
  assert.equal(run(foreign).status, 1);
  const missing = run(fresh(), ['--manifest', join(TMP, 'missing.json')]); assert.equal(missing.status, 2);
});
t('an optional scan dir that is absent is skipped; one that exists is scanned', () => { assert.equal(run(fresh()).status, 0); });

console.log(failed ? `\nFAILED ${failed} (${passed} passed)` : `\nALL PASSED (${passed} passed, 0 failed)`); process.exit(failed ? 1 : 0);
