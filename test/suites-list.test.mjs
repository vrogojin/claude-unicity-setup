// suites-list.test.mjs — the suite list is ONE file (test/suites.list); this fails when anything re-introduces a second copy or drifts from it.
// Also covers the runner's pure helpers (list parsing, --changed selection). Hermetic, no processes spawned.
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { parseList, relatedSuites } from './run-suites.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf-8');
const suites = parseList(read('test/suites.list'));
let n = 0; const ok = (m) => { n++; console.log(`  ok ${n} ${m}`); };

// 1. list integrity: every entry exists, no duplicates, only known tags
assert.ok(suites.length > 50, 'suite list is suspiciously short');
assert.equal(new Set(suites.map((s) => s.path)).size, suites.length, 'duplicate suite in test/suites.list');
for (const s of suites) assert.ok(existsSync(join(ROOT, s.path)), `suites.list names a missing file: ${s.path}`);
assert.ok(!suites.some((s) => /-live\.mjs$|-bench\.mjs$/.test(s.path)), 'live gates and benches must not be in the hermetic list');
assert.deepEqual(suites.filter((s) => s.ciOnly).map((s) => s.path).sort(), ['lib/size-lint.mjs', 'test/a2a-conversation-soak.test.mjs'], 'the documented @ci-only difference changed: update the docs with it');
ok('suites.list is well-formed');

// 2. every test/*.test.* file is listed, or is deliberately excluded here (with the reason); a new suite must be added to the list
const EXCLUDED = {
  'test/a2a-thread-transport.test.mjs': 'needs a private mini-relay + real DMs; run by hand with the transport gate',
  'test/a2a-transport.test.mjs': 'real relay protocol + real DMs (outage/backfill); run by hand with the transport gate',
  'test/daemon-liveness.test.sh': 'needs a live daemon; not part of the hermetic CI list',
  'test/poller-nip59.test.mjs': 'wrapped by poller-nip59.test.sh',
  'test/poller-nip59.test.sh': 'needs relay-level NIP-59 fixtures; not part of the hermetic CI list',
  'test/serena-reaper.test.sh': 'needs Docker/Serena processes; not part of the hermetic CI list',
};
const listed = new Set(suites.map((s) => s.path));
for (const f of readdirSync(join(ROOT, 'test')).filter((x) => /\.test\.(mjs|sh)$/.test(x)).map((x) => `test/${x}`)) {
  assert.ok(listed.has(f) || EXCLUDED[f], `${f} is neither in test/suites.list nor in this test's EXCLUDED map`);
}
for (const f of Object.keys(EXCLUDED)) assert.ok(existsSync(join(ROOT, f)) && !listed.has(f), `stale EXCLUDED entry ${f}`);
ok('every test file is listed or deliberately excluded');

// 3. ci.yml and run-ci.sh run the list through the runner and carry no second copy
for (const [file, needle] of [['.github/workflows/ci.yml', 'node test/run-suites.mjs'], ['test/ci-macos-emulation/run-ci.sh', 'node test/run-suites.mjs --profile emu']]) {
  const src = read(file).split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'); // comments may name the divergence test
  assert.ok(src.includes(needle), `${file} must invoke \`${needle}\``);
  const copies = suites.filter((s) => src.includes(s.path)).map((s) => s.path);
  assert.deepEqual(copies, [], `${file} names suites directly (a second copy of the list): ${copies.join(', ')}`);
}
ok('ci.yml and run-ci.sh read only test/suites.list');

// 4. parseList + relatedSuites
const t = parseList('# c\ntest/a.test.mjs\n\ntest/b.test.sh x y # tail\nlib/size-lint.mjs @ci-only\n');
assert.deepEqual(t.map((s) => [s.path, s.cmd, s.args, s.ciOnly]), [['test/a.test.mjs', 'node', [], false], ['test/b.test.sh', 'bash', ['x', 'y'], false], ['lib/size-lint.mjs', 'node', [], true]]);
const cm = '### `lib/x.mjs`\n\n* imported by: `y.mjs`\n* imported by tests: `a.test.mjs`\n\n### `lib/y.mjs`\n\n* imported by: (entry point)\n* imported by tests: `c.test.mjs`\n';
const ss = parseList('test/a.test.mjs\ntest/b.test.sh\ntest/c.test.mjs\n');
const pick = (ch) => relatedSuites(ss, ch, cm, (p) => (p === 'test/b.test.sh' ? 'bash hooks/foo.sh' : '')).map((s) => s.path);
assert.deepEqual(pick(['lib/x.mjs']), ['test/a.test.mjs', 'test/c.test.mjs'], 'a change selects the tests of its importers too');
assert.deepEqual(pick(['lib/y.mjs']), ['test/c.test.mjs'], 'an importer change does not select its dependency tests');
assert.deepEqual(pick(['lib/x.mjs', 'lib/y.mjs']), ['test/a.test.mjs', 'test/c.test.mjs']);
assert.deepEqual(pick(['claude_conf/hooks/foo.sh']), ['test/b.test.sh']);
assert.deepEqual(pick(['test/c.test.mjs']), ['test/c.test.mjs']);
assert.deepEqual(pick(['docs/CODEMAP.md', 'README.md']), []);
ok('parseList and relatedSuites behave');
console.log(`PASS ${n}/${n}`);
