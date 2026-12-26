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
assert.equal(new Set(suites.map((s) => s.key)).size, suites.length, 'duplicate suite in test/suites.list');
for (const s of suites) assert.ok(existsSync(join(ROOT, s.path)), `suites.list names a missing file: ${s.path}`);
assert.ok(!suites.some((s) => /-live\.mjs$|-bench\.mjs$/.test(s.path)), 'live gates and benches must not be in the hermetic list');
assert.deepEqual(suites.filter((s) => s.ciOnly).map((s) => s.path).sort(), ['lib/size-lint.mjs', 'test/a2a-conversation-soak.test.mjs'],
  'the documented @ci-only difference changed: update the docs with it');
// a file listed as RATE_ONLY shards must be covered completely by them
{
  const src = read('test/a2a-sustained-rate.test.mjs'); const names = [...src.matchAll(/^t\('(\d+\.)/gm)].map((m) => m[1]);
  const prefixes = suites.filter((s) => s.path === 'test/a2a-sustained-rate.test.mjs').flatMap((s) => (s.env.RATE_ONLY || '').split(',').filter(Boolean));
  assert.ok(names.length >= 9 && prefixes.length, 'sustained-rate shards not found');
  for (const nm of names) assert.equal(prefixes.filter((p) => p === nm).length, 1, `test ${nm} must be in exactly one RATE_ONLY shard`);
  for (const p of prefixes) assert.ok(names.includes(p), `shard prefix ${p} matches no test`);
}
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

// 3. ci.yml, ci-macos.yml and run-ci.sh run the list through the runner with an exact invocation and carry no second copy or narrowing flag.
// ci.yml invokes the runner twice: the full list (unix jobs) and --profile win (the windows job, which skips only @no-win entries).
const CI_RUN = '        run: node test/run-suites.mjs --jobs 2 --retry-flaky 1 --max-flaky 2';
const WIN_RUN = '        run: node test/run-suites.mjs --profile win --jobs 2 --retry-flaky 1 --max-flaky 2';
const EMU_RUN = 'node test/run-suites.mjs --profile emu --jobs "${SUITES_JOBS:-4}" --retry-flaky 1 --max-flaky 2 </dev/null || rc=1';
for (const [file, exact, forbidden] of [['.github/workflows/ci.yml', [CI_RUN, WIN_RUN], /--only|--changed|--list|\|\|\s*true/], ['.github/workflows/ci-macos.yml', [CI_RUN], /--only|--changed|--list|\|\|\s*true/], ['test/ci-macos-emulation/run-ci.sh', [EMU_RUN],
  /--only|--changed|--list|\|\|\s*true/]]) {
  const lines = read(file).split('\n').filter((l) => !/^\s*#/.test(l)); const src = lines.join('\n'); // comments may name the divergence test
  assert.equal(lines.filter((l) => l.includes('run-suites.mjs')).length, exact.length, `${file} must invoke the runner exactly ${exact.length} time(s)`);
  for (const e of exact) assert.ok(lines.includes(e), `${file} must contain exactly: ${e}`);
  for (const run of lines.filter((l) => l.includes('run-suites.mjs'))) assert.ok(!forbidden.test(run), `${file}: the suite step must not narrow or ignore failures: ${run}`);
  const copies = suites.filter((x) => src.includes(x.path)).map((x) => x.path);
  assert.deepEqual(copies, [], `${file} names suites directly (a second copy of the list): ${copies.join(', ')}`);
}
assert.match(read('.github/workflows/ci.yml'), /^\s+timeout-minutes: \d+/m, 'ci.yml needs a job timeout-minutes');
assert.match(read('.github/workflows/ci.yml'), /ubuntu-24\.04-arm/, 'ci.yml must run the list on Linux ARM');
// every @no-win tag carries a reason from the documented vocabulary; the windows profile keeps the suites that prove the Windows work
const REASONS = ['symlinks', 'posix-signals', 'posix-file-modes', 'posix-ipc', 'posix-shebang-fakes'];
for (const s of suites.filter((x) => x.noWin)) assert.ok(REASONS.includes(s.noWin), `${s.path}: unknown @no-win reason ${s.noWin}`);
for (const p of ['test/windows-portability.test.mjs', 'test/line-endings.test.mjs', 'test/jq-shim.test.sh', 'test/a2a-wake-stop-win.test.sh', 'test/windows-real-smoke.test.mjs']) assert.ok(suites.find((x) => x.path === p && !x.noWin), `${p} must run on Windows`);
ok('ci.yml, ci-macos.yml and run-ci.sh read only test/suites.list');

// 4. parseList + relatedSuites (null = cannot narrow: run ALL)
const t = parseList('# c\ntest/a.test.mjs\n\ntest/b.test.sh x y # tail\nlib/size-lint.mjs @ci-only\n');
assert.deepEqual(t.map((x) => [x.path, x.cmd, x.args, x.ciOnly]), [['test/a.test.mjs', 'node', [], false], ['test/b.test.sh', 'bash', ['x', 'y'], false], ['lib/size-lint.mjs', 'node', [], true]]);
const cm = '### `lib/x.mjs`\n\n* imported by: `y.mjs`\n* imported by tests: `a.test.mjs`\n\n### `lib/y.mjs`\n\n* imported by: (entry point)\n* imported by tests: `c.test.mjs`\n';
const ss = parseList('test/a.test.mjs\ntest/b.test.sh\ntest/c.test.mjs\ntest/d.test.sh\n');
const SRC = { 'test/b.test.sh': 'bash hooks/foo.sh', 'test/d.test.sh': 'bash hooks/on-dm.sh' };
const hooks = new Map([['on-dm.sh', 'calls a2a.sh'], ['a2a.sh', 'x']]);
const pick = (ch) => { const r = relatedSuites(ss, ch, cm, (p) => SRC[p] || '', hooks); return r && r.map((x) => x.path); };
assert.deepEqual(pick(['lib/x.mjs']), ['test/a.test.mjs', 'test/c.test.mjs'], 'a change selects the tests of its importers too');
assert.deepEqual(pick(['lib/y.mjs']), ['test/c.test.mjs'], 'an importer change does not select its dependency tests');
assert.deepEqual(pick(['claude_conf/hooks/foo.sh']), ['test/b.test.sh']);
assert.deepEqual(pick(['test/c.test.mjs']), ['test/c.test.mjs']);
assert.deepEqual(pick(['claude_conf/hooks/a2a.sh']), ['test/d.test.sh'], 'a hook change finds suites that only call a hook that calls it (a2a.sh via on-dm.sh)');
assert.equal(pick(['claude_conf/hooks/never-mentioned.sh']), null, 'a file no suite mentions cannot be classified: run all');
assert.equal(pick(['lib/y.mjs', 'something/unknown.txt']), null, 'one unclassifiable file makes the whole selection ALL');
for (const f of ['docs/CODEMAP.md', 'docs/a2a-wake.md', 'CHANGELOG.md', 'AGENTS.md', 'package-lock.json', 'claude_conf/settings.json', '.github/workflows/ci.yml']) assert.equal(pick([f]), null,
  `${f} runs ALL`);
assert.deepEqual(pick([]), [], 'no changed files selects nothing (the caller refuses to pass silently in CI)');
const sh = parseList('RATE_ONLY=1. test/a.test.mjs\nRATE_ONLY=2. test/a.test.mjs\ntest/c.test.mjs\n');
assert.deepEqual(relatedSuites(sh, ['lib/x.mjs'], cm, () => '').filter((x) => x.path === 'test/a.test.mjs').map((x) => x.env.RATE_ONLY), ['1.', '2.'], 'every shard of a changed file is selected');
assert.deepEqual(relatedSuites(sh, ['test/a.test.mjs'], cm, () => '').length, 2);
const tg = parseList('test/a.test.mjs @no-win=symlinks\nlib/size-lint.mjs @ci-only @no-win=posix-ipc\n');
assert.deepEqual(tg.map((x) => [x.path, x.ciOnly, x.noWin]), [['test/a.test.mjs', false, 'symlinks'], ['lib/size-lint.mjs', true, 'posix-ipc']], '@ci-only and @no-win=<reason> combine');
assert.throws(() => parseList('test/a.test.mjs @no-win\n'), /unknown tag/, 'a @no-win without a reason is refused');
assert.throws(() => parseList('test/a.test.mjs @nope\n'), /unknown tag/);
ok('parseList and relatedSuites behave');
console.log(`PASS ${n}/${n}`);
