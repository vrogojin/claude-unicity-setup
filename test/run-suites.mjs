#!/usr/bin/env node
// run-suites.mjs — the parallel test runner: runs every suite in test/suites.list (the single source of truth shared with CI and the
// macOS emulation) N at a time, longest-first from recorded timings, each in its own TMPDIR/HOME so concurrent suites cannot collide.
//
//   node test/run-suites.mjs                  run everything (12 jobs)
//   --jobs N | -j N      parallelism (default $SUITES_JOBS or 12)       --timeout SEC  per-suite timeout (default 480)
//   --only PATTERN       substring or /regex/ on the suite path (repeatable)
//   --changed            only suites related to files changed vs origin/main (CODEMAP "imported by tests" data + name references)
//   --retry-flaky N      re-run a failed suite up to N times; a pass after a failure is reported FLAKY (still a pass); N failures in a row fail
//   --profile emu        skip @ci-only entries (macOS-emulation container)   --list  print the selected suites and exit
//   --keep               keep per-suite logs and temp dirs   --no-timings   do not read/write test/.suite-timings.json
// Failing suites print their captured output; passing ones are silent. Exit 1 on any failure.
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, mkdirSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIST = join(ROOT, 'test', 'suites.list');
const TIMINGS = join(ROOT, 'test', '.suite-timings.json');

export function parseList(text) {
  const out = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim(); if (!line) continue;
    const toks = line.split(/\s+/); const ciOnly = toks[toks.length - 1] === '@ci-only'; if (ciOnly) toks.pop();
    const [path, ...args] = toks;
    out.push({ path, args, ciOnly, key: path, cmd: path.endsWith('.sh') ? 'bash' : 'node' });
  }
  return out;
}

function parseArgs(argv) {
  const o = { jobs: Number(process.env.SUITES_JOBS) || 12, timeout: 480, only: [], changed: false, retry: 0, profile: 'ci', list: false, keep: false, timings: true };
  const need = (i) => { if (i + 1 >= argv.length) { console.error(`missing value for ${argv[i]}`); process.exit(2); } return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--jobs' || a === '-j') o.jobs = Number(need(i++));
    else if (a === '--timeout') o.timeout = Number(need(i++));
    else if (a === '--only') o.only.push(need(i++));
    else if (a === '--changed') o.changed = true;
    else if (a === '--retry-flaky') o.retry = Number(need(i++));
    else if (a === '--profile') o.profile = need(i++);
    else if (a === '--list') o.list = true;
    else if (a === '--keep') o.keep = true;
    else if (a === '--no-timings') o.timings = false;
    else if (a === '-h' || a === '--help') { console.log(readFileSync(fileURLToPath(import.meta.url), 'utf-8').split('\n').slice(1, 12).map((l) => l.replace(/^\/\/ ?/, '')).join('\n')); process.exit(0); }
    else { console.error(`unknown option ${a}`); process.exit(2); }
  }
  if (!(o.jobs >= 1) || !(o.timeout > 0) || !(o.retry >= 0)) { console.error('invalid --jobs/--timeout/--retry-flaky'); process.exit(2); }
  return o;
}

const matcher = (pat) => { const m = /^\/(.*)\/$/.exec(pat); if (m) { const re = new RegExp(m[1]); return (p) => re.test(p); } return (p) => p.includes(pat); };

// suites related to a changed-file set: a changed suite itself; a lib module's tests (and its importers' tests, transitively) from the
// CODEMAP; any suite whose source mentions another changed file's basename. Docs-only changes select nothing.
export function relatedSuites(suites, changed, codemap, readSrc) {
  const byTestName = new Map(suites.map((s) => [basename(s.path), s]));
  const importersOf = new Map(); const testsOf = new Map(); let cur = null;
  for (const l of codemap.split('\n')) {
    let m = /^### `(lib\/[^`]+)`/.exec(l); if (m) { cur = m[1]; continue; }
    if (!cur) continue;
    m = /^\* imported by: (.*)$/.exec(l); if (m) importersOf.set(cur, [...m[1].matchAll(/`([^`]+)`/g)].map((x) => 'lib/' + x[1]));
    m = /^\* imported by tests: (.*)$/.exec(l); if (m) testsOf.set(cur, [...m[1].matchAll(/`([^`]+)`/g)].map((x) => x[1]));
  }
  const picked = new Set(); const seen = new Set();
  const visit = (lib) => { if (seen.has(lib)) return; seen.add(lib); for (const t of testsOf.get(lib) || []) if (byTestName.has(t)) picked.add(byTestName.get(t)); for (const i of importersOf.get(lib) || []) visit(i); };
  for (const f of changed) {
    if (/\.md$/.test(f) || f.startsWith('docs/')) continue;
    const own = suites.find((s) => s.path === f); if (own) picked.add(own);
    if (f.startsWith('lib/')) visit(f);
    if (own) continue;
    const base = basename(f);
    for (const s of suites) { let src = ''; try { src = readSrc(s.path); } catch { /* unreadable suite is reported at run time */ } if (src.includes(base)) picked.add(s); }
  }
  return suites.filter((s) => picked.has(s));
}

function changedFiles() {
  const git = (...a) => { try { return execFileSync('git', a, { cwd: ROOT, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return ''; } };
  const base = git('rev-parse', '--verify', '-q', 'origin/main') ? 'origin/main' : 'main';
  const set = new Set([...git('diff', '--name-only', `${base}...HEAD`).split('\n'), ...git('diff', '--name-only', 'HEAD').split('\n'), ...git('ls-files', '--others', '--exclude-standard').split('\n')].filter(Boolean));
  return [...set];
}

function runOne(suite, o, root, attempt) {
  const dir = join(root, `${suite.path.replace(/[^A-Za-z0-9]+/g, '_')}.${attempt}`);
  const home = join(dir, 'home'); const tmp = join(dir, 'tmp'); mkdirSync(home, { recursive: true }); mkdirSync(tmp, { recursive: true });
  const env = { ...process.env, TMPDIR: tmp, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_STATE_HOME: join(home, '.local', 'state'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: process.env.GIT_AUTHOR_NAME || 'ci', GIT_AUTHOR_EMAIL: process.env.GIT_AUTHOR_EMAIL || 'ci@x',
    GIT_COMMITTER_NAME: process.env.GIT_COMMITTER_NAME || 'ci', GIT_COMMITTER_EMAIL: process.env.GIT_COMMITTER_EMAIL || 'ci@x', CI_SUITE_RUNNER: '1' };
  delete env.CLAUDE_PROJECT_DIR;
  return new Promise((done) => {
    const t0 = Date.now(); const chunks = []; let bytes = 0; let timedOut = false;
    // detached: its own process group so a timeout can kill the suite's whole tree by group id (never by name)
    const child = spawn(suite.cmd, [suite.path, ...suite.args], { cwd: ROOT, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const take = (b) => { if (bytes < 4_000_000) { chunks.push(b); bytes += b.length; } };
    child.stdout.on('data', take); child.stderr.on('data', take);
    const killGroup = (sig) => { try { process.kill(-child.pid, sig); } catch { /* already gone */ } };
    const timer = setTimeout(() => { timedOut = true; killGroup('SIGTERM'); setTimeout(() => killGroup('SIGKILL'), 3000).unref(); }, o.timeout * 1000);
    const finish = (code, signal) => {
      clearTimeout(timer); killGroup('SIGKILL'); // reap stragglers (daemons a suite forgot to stop)
      done({ code: timedOut ? 'timeout' : code, signal, secs: (Date.now() - t0) / 1000, out: Buffer.concat(chunks).toString('utf-8'), dir });
    };
    child.on('error', (e) => { chunks.push(Buffer.from(String(e))); finish(127, null); });
    child.on('close', finish);
  });
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  let suites = parseList(readFileSync(LIST, 'utf-8'));
  if (o.profile === 'emu') suites = suites.filter((s) => !s.ciOnly);
  else if (o.profile !== 'ci') { console.error(`unknown --profile ${o.profile}`); process.exit(2); }
  if (o.only.length) { const ms = o.only.map(matcher); suites = suites.filter((s) => ms.some((m) => m(s.path))); }
  if (o.changed) {
    const ch = changedFiles(); const cm = existsSync(join(ROOT, 'docs', 'CODEMAP.md')) ? readFileSync(join(ROOT, 'docs', 'CODEMAP.md'), 'utf-8') : '';
    suites = relatedSuites(suites, ch, cm, (p) => readFileSync(join(ROOT, p), 'utf-8'));
    console.log(`--changed: ${ch.length} changed file(s) -> ${suites.length} related suite(s)`);
  }
  const missing = suites.filter((s) => !existsSync(join(ROOT, s.path)));
  if (missing.length) { for (const s of missing) console.error(`MISSING suite file: ${s.path}`); process.exit(1); }
  let timings = {}; if (o.timings) { try { timings = JSON.parse(readFileSync(TIMINGS, 'utf-8')); } catch { /* first run */ } }
  const order = [...suites].sort((a, b) => (timings[b.key] ?? Infinity) - (timings[a.key] ?? Infinity) || a.path.localeCompare(b.path)); // unknown first: assume slow
  if (o.list) { for (const s of order) console.log(`${s.path}${s.args.length ? ' ' + s.args.join(' ') : ''}${s.ciOnly ? ' @ci-only' : ''}${timings[s.key] ? `  (${timings[s.key].toFixed(1)}s)` : ''}`); return 0; }
  if (!order.length) { console.log('no suites selected'); return 0; }

  const root = mkdtempSync(join(realpathSync(process.env.TMPDIR || tmpdir()), 'run-suites-'));
  const T0 = Date.now(); const results = []; let next = 0; let cleanup = !o.keep;
  const worker = async () => {
    while (next < order.length) {
      const s = order[next++]; let attempt = 0; let r; const tries = [];
      do { r = await runOne(s, o, root, attempt); tries.push(r); attempt++; } while (r.code !== 0 && attempt <= o.retry);
      const ok = r.code === 0; const flaky = ok && tries.length > 1;
      results.push({ s, ok, flaky, r, tries });
      console.log(`${ok ? (flaky ? 'FLAKY' : 'PASS ') : 'FAIL '} ${r.secs.toFixed(1).padStart(6)}s  ${s.path}${r.code === 'timeout' ? '  (TIMEOUT)' : ''}  [${results.length}/${order.length}]`);
      if (!ok || flaky) for (const [i, t] of tries.entries()) if (t.code !== 0) { cleanup = false; console.log(`--- ${s.path} attempt ${i + 1}: exit ${t.code}${t.signal ? ' ' + t.signal : ''} ---\n${t.out.replace(/\n*$/, '\n')}--- end ${s.path} ---`); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(o.jobs, order.length) }, worker));

  const wall = (Date.now() - T0) / 1000;
  const failed = results.filter((x) => !x.ok); const flaky = results.filter((x) => x.flaky);
  console.log(`\n== ${results.length - failed.length}/${results.length} passed, ${failed.length} failed, ${flaky.length} flaky; wall ${wall.toFixed(1)}s, jobs ${o.jobs}, sum of suite times ${results.reduce((a, x) => a + x.r.secs, 0).toFixed(0)}s ==`);
  console.log('slowest 10:'); for (const x of [...results].sort((a, b) => b.r.secs - a.r.secs).slice(0, 10)) console.log(`  ${x.r.secs.toFixed(1).padStart(7)}s  ${x.s.path}`);
  for (const x of flaky) console.log(`FLAKY (failed then passed on retry): ${x.s.path}`);
  for (const x of failed) console.log(`FAILED: ${x.s.path}`);
  if (o.timings) { // record the pass durations only (a failing/timeout run would skew the schedule); merge into the previous record
    for (const x of results) if (x.ok) timings[x.s.key] = x.tries[x.tries.length - 1].secs;
    try { writeFileSync(TIMINGS, JSON.stringify(timings, null, 1) + '\n'); } catch { /* read-only checkout */ }
  }
  if (cleanup) rmSync(root, { recursive: true, force: true }); else console.log(`logs/temp kept under ${root}`);
  return failed.length ? 1 : 0;
}

const isMain = (() => { try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });
