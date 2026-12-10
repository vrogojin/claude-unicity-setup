#!/usr/bin/env node
// run-suites.mjs — the parallel test runner: runs every suite in test/suites.list (the single source of truth shared with CI and the
// macOS emulation) N at a time, longest-first from recorded timings, each in its own TMPDIR/HOME so concurrent suites cannot collide.
//
//   node test/run-suites.mjs                  run everything (12 jobs)
//   --jobs N | -j N      parallelism (default $SUITES_JOBS or 12)
//   --timeout SEC        per-suite timeout (default 480): the suite's process group is killed (SIGTERM, then SIGKILL after 3 s)
//   --only PATTERN       substring or /regex/ on the suite path (repeatable); a pattern matching nothing is an error
//   --changed            suites related to files changed vs origin/main; ANY doubt (git error, unclassifiable file, doc/config change) runs ALL
//   --retry-flaky N      re-run a failed suite up to N more times (N+1 attempts); fail then pass = FLAKY (still a pass, reported loudly),
//                        failing on every one of the N+1 attempts = FAILED
//   --max-flaky K        fail the run when more than K suites were flaky (CI uses a small K so flakes cannot accumulate unseen)
//   --profile emu        skip @ci-only entries (macOS-emulation container)      --list  print the selected suites and exit
//   --profile win        skip @no-win=<reason> entries (native Windows: Node + Git Bash)
//   --pass-env NAME      keep one A2A_*/SIF_*/CLAUDE_*/CODEX_* variable (repeatable); all others of those prefixes are scrubbed
//   --keep               keep per-suite logs and temp dirs     --no-timings   do not read/write test/.suite-timings.json
// Failing suites print the TAIL of their captured output; passing ones are silent. Exit 1 on any failure; SIGINT/SIGTERM/SIGHUP kill every
// running suite's process group and remove the temp root. With GITHUB_ACTIONS set, every flaky suite also emits a ::warning annotation.
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdtempSync, mkdirSync, rmSync, renameSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LIST = process.env.RUN_SUITES_LIST || join(ROOT, 'test', 'suites.list'); // the override is for the runner's own test
const TIMINGS = join(ROOT, 'test', '.suite-timings.json');
const MAX_OUT = 4 * 1024 * 1024;
const SCRUB = /^(A2A_|SIF_|CLAUDE_|CLAUDECODE$|CODEX_|SPHERE_HELPER)/;

export function parseList(text) {
  const out = [];
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim(); if (!line) continue;
    const toks = line.split(/\s+/); let ciOnly = false, noWin = '';
    while (toks.length > 1 && toks[toks.length - 1].startsWith('@')) { const tag = toks.pop(); if (tag === '@ci-only') ciOnly = true; else if (/^@no-win=\S+$/.test(tag)) noWin = tag.slice(8); else throw new Error(`suites.list: unknown tag ${tag} on: ${line}`); }
    const env = {}; // leading NAME=value tokens: one file listed several times with different env = one suite split into parallel shards
    while (toks.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(toks[0])) { const t = toks.shift(); const i = t.indexOf('='); env[t.slice(0, i)] = t.slice(i + 1); }
    const [path, ...args] = toks;
    out.push({ path, args, env, ciOnly, noWin, key: toks.join(' ') + (Object.keys(env).length ? ' ' + JSON.stringify(env) : ''), cmd: path.endsWith('.sh') ? 'bash' : 'node' });
  }
  return out;
}

function parseArgs(argv) {
  const o = { jobs: Number(process.env.SUITES_JOBS) || 12, timeout: 480, only: [], changed: false, retry: 0, maxFlaky: Infinity, profile: 'ci', list: false, keep: false, timings: true, passEnv: [] };
  const need = (i) => { if (i + 1 >= argv.length) { console.error(`missing value for ${argv[i]}`); process.exit(2); } return argv[i + 1]; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--jobs' || a === '-j') o.jobs = Number(need(i++));
    else if (a === '--timeout') o.timeout = Number(need(i++));
    else if (a === '--only') o.only.push(need(i++));
    else if (a === '--changed') o.changed = true;
    else if (a === '--retry-flaky') o.retry = Number(need(i++));
    else if (a === '--max-flaky') o.maxFlaky = Number(need(i++));
    else if (a === '--profile') o.profile = need(i++);
    else if (a === '--pass-env') o.passEnv.push(need(i++));
    else if (a === '--list') o.list = true;
    else if (a === '--keep') o.keep = true;
    else if (a === '--no-timings') o.timings = false;
    else if (a === '-h' || a === '--help') { console.log(readFileSync(fileURLToPath(import.meta.url), 'utf-8').split('\n').slice(1, 20).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
      process.exit(0); }
    else { console.error(`unknown option ${a}`); process.exit(2); }
  }
  if (!(o.jobs >= 1) || !(o.timeout > 0) || !(o.retry >= 0) || Number.isNaN(o.maxFlaky)) { console.error('invalid --jobs/--timeout/--retry-flaky/--max-flaky'); process.exit(2); }
  return o;
}

const matcher = (pat) => { const m = /^\/(.*)\/$/.exec(pat); if (m) { const re = new RegExp(m[1]); return (p) => re.test(p); } return (p) => p.includes(pat); };

// Changes after which every suite runs: docs and configs that suites read, or that no suite names.
const RUN_ALL = [/^docs\/.*\.md$/, /^CHANGELOG\.md$/, /^AGENTS\.md$/, /^CLAUDE\.md$/, /^package(-lock)?\.json$/, /^claude_conf\/settings.*\.json$/,
  /^\.github\//, /^test\/suites\.list$/, /^test\/run-suites\.mjs$/];

// Suites related to a changed-file set, or null = "cannot tell: run ALL". `hooks` maps hook basename -> source (for indirect hook calls).
// A changed suite selects itself. Otherwise the names of the changed file, of its importers (transitively, from the CODEMAP) and of the
// hooks that mention any of them (transitively) are searched in every suite's source, which also finds spawned (not imported) modules.
// A changed file that selects no suite cannot be classified, so the whole list runs.
export function relatedSuites(suites, changed, codemap, readSrc, hooks = new Map()) {
  if (!changed.length) return [];
  const importersOf = new Map(); const testsOf = new Map(); let cur = null;
  for (const l of codemap.split('\n')) {
    let m = /^### `(lib\/[^`]+)`/.exec(l); if (m) { cur = m[1]; continue; }
    if (!cur) continue;
    m = /^\* imported by: (.*)$/.exec(l); if (m) importersOf.set(cur, [...m[1].matchAll(/`([^`]+)`/g)].map((x) => 'lib/' + x[1]));
    m = /^\* imported by tests: (.*)$/.exec(l); if (m) testsOf.set(cur, [...m[1].matchAll(/`([^`]+)`/g)].map((x) => x[1]));
  }
  const srcs = new Map(); const src = (p) => { if (!srcs.has(p)) { try { srcs.set(p, readSrc(p)); } catch { srcs.set(p, ''); } } return srcs.get(p); };
  const byTestName = new Map(); for (const s of suites) { const k = basename(s.path); byTestName.set(k, [...(byTestName.get(k) || []), s]); } // all shards of a file
  const picked = new Set();
  for (const f of changed) {
    if (RUN_ALL.some((re) => re.test(f))) return null;
    const own = suites.filter((s) => s.path === f); const before = picked.size; let hit = own.length > 0; for (const s of own) picked.add(s);
    const names = new Set([basename(f)]); const libs = new Set();
    if (f.startsWith('lib/')) {
      const visit = (lib) => {
        if (libs.has(lib)) return; libs.add(lib); names.add(basename(lib));
        for (const t of testsOf.get(lib) || []) if (byTestName.has(t)) { for (const x of byTestName.get(t)) picked.add(x); hit = true; }
        for (const i of importersOf.get(lib) || []) visit(i);
      };
      visit(f);
    }
    for (let grew = true; grew;) { // hooks that mention any known name, and then the hooks that mention those
      grew = false;
      for (const [hn, hs] of hooks) if (!names.has(hn) && [...names].some((n) => hs.includes(n))) { names.add(hn); grew = true; }
    }
    if (!own.length) for (const s of suites) { const t = src(s.path); if ([...names].some((n) => t.includes(n))) { picked.add(s); hit = true; } }
    if (!hit && picked.size === before) return null;
  }
  return suites.filter((s) => picked.has(s));
}

// untracked files count unless they are tooling state (a stray untracked .claude/ or node_modules/ must not force a full run)
const IRRELEVANT_UNTRACKED = /^(node_modules\/|test\/\.suite-timings\.json|\.claude\/|\.serena\/)/; // anything else untracked can change what a suite sees

function changedFiles() { // null on any git error: the caller then runs everything
  const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    let base = 'origin/main'; try { git('rev-parse', '--verify', '-q', base); } catch { base = 'main'; git('rev-parse', '--verify', '-q', base); }
    return [...new Set([...git('diff', '--name-only', `${base}...HEAD`).split('\n'), ...git('diff', '--name-only', 'HEAD').split('\n'), ...git('ls-files', '--others',
      '--exclude-standard').split('\n').filter((f) => !IRRELEVANT_UNTRACKED.test(f))].filter(Boolean))];
  } catch { return null; }
}

const readHooks = () => { const d = join(ROOT, 'claude_conf', 'hooks'); const m = new Map(); try { for (const n of readdirSync(d)) if (n.endsWith('.sh')) m.set(n, readFileSync(join(d, n),
  'utf-8')); } catch { /* none */ } return m; };

// exit only after stdout and stderr have drained: a piped stream is async and process.exit() would drop captured output
// 5 s cap: a stalled reader must not hang the exit
const exitAfterFlush = (c) => {
  setTimeout(() => process.exit(c), 5000).unref();
  process.stderr.write('', () => process.stdout.write('', () => process.exit(c)));
};

const labelOf = (s) => s.path + Object.entries(s.env).map(([k, v]) => ` ${k}=${v}`).join('') + (s.args.length ? ' ' + s.args.join(' ') : ''); // path + shard env/args

const live = new Set(); // child processes currently running, killed by GROUP on a signal
const killGroup = (pid, sig) => {
  if (process.platform === 'win32') { try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ } return; }   // no process groups on Windows: kill the tree
  try { process.kill(-pid, sig); } catch { /* already gone */ }
};

// Keeps the TAIL of a stream (what a failing suite printed last matters most); a marker says when the head was dropped.
class Tail {
  constructor(max) { this.max = max; this.chunks = []; this.bytes = 0; this.dropped = 0; }
  push(b) { this.chunks.push(b); this.bytes += b.length; while (this.bytes > this.max && this.chunks.length > 1) { const x = this.chunks.shift(); this.bytes -= x.length; this.dropped += x.length; } }
  text() { return (this.dropped ? `[... ${this.dropped} bytes of earlier output dropped; showing the last ${this.bytes} ...]\n` : '') + Buffer.concat(this.chunks).toString('utf-8'); }
}

// win32: Node's os.homedir()/os.tmpdir() read USERPROFILE and TEMP/TMP, not HOME/TMPDIR, so those are isolated too (a local run must never touch the real profile).
export function winEnv(tmp, home) {
  const m = /^([A-Za-z]:)(.*)$/.exec(home);
  return { USERPROFILE: home, ...(m ? { HOMEDRIVE: m[1], HOMEPATH: m[2] } : {}), TEMP: tmp, TMP: tmp, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local') };
}
export function suiteEnv(base, tmp, home, passEnv = [], platform = process.platform) {
  const env = { ...base };
  for (const k of Object.keys(env)) if (SCRUB.test(k) && !passEnv.includes(k)) delete env[k];
  return { ...env, ...(platform === 'win32' ? winEnv(tmp, home) : {}), TMPDIR: tmp, HOME: home, XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_STATE_HOME: join(home, '.local', 'state'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: base.GIT_AUTHOR_NAME || 'ci', GIT_AUTHOR_EMAIL: base.GIT_AUTHOR_EMAIL || 'ci@x',
    GIT_COMMITTER_NAME: base.GIT_COMMITTER_NAME || 'ci', GIT_COMMITTER_EMAIL: base.GIT_COMMITTER_EMAIL || 'ci@x', CI_SUITE_RUNNER: '1' };
}

function runOne(suite, o, root, attempt, trailingSlash) {
  const dir = join(root, `${suite.key.replace(/[^A-Za-z0-9]+/g, '_').slice(0, 80)}.${attempt}`);
  const home = join(dir, 'home'); const tmp = join(dir, 'tmp'); mkdirSync(dir, { recursive: true, mode: 0o700 }); mkdirSync(home, { recursive: true, mode: 0o700 }); mkdirSync(tmp, { recursive: true, mode: 0o700 });   // private whatever the caller's umask: suites that check directory trust (a2a-codex-rpc) need a TMPDIR nobody else can write
  // like macOS ($TMPDIR is a symlinked path ending in "/"): the per-suite TMPDIR keeps the parent's unresolved form and trailing slash
  const env = { ...suiteEnv(process.env, trailingSlash ? tmp + '/' : tmp, home, o.passEnv), ...suite.env };
  return new Promise((done) => {
    const t0 = Date.now(); const out = new Tail(MAX_OUT); let timedOut = false; let finished = false; let exit = null;
    // detached: its own process group so a timeout/signal can kill the suite's tree by group id (never by name)
    const child = spawn(suite.cmd, [suite.path, ...suite.args], { cwd: ROOT, env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    live.add(child);
    child.stdout.on('data', (b) => out.push(b)); child.stderr.on('data', (b) => out.push(b));
    let killTimer = null; // the SIGKILL escalation: cancelled when the suite ends first (the pgid could be reused), and re-checked when it fires
    const timer = setTimeout(() => {
      timedOut = true; killGroup(child.pid, 'SIGTERM');
      killTimer = setTimeout(() => { if (!finished && live.has(child)) killGroup(child.pid, 'SIGKILL'); }, 3000); killTimer.unref();
    }, o.timeout * 1000);
    const finish = (code, signal) => {
      if (finished) return; finished = true; clearTimeout(timer); clearTimeout(killTimer); live.delete(child); if (process.platform !== 'win32') killGroup(child.pid, 'SIGKILL'); // reap stragglers still in the group (POSIX only: on win32 the pid may already belong to another process, and taskkill by pid after exit could kill it)
      try { child.stdout.destroy(); child.stderr.destroy(); } catch { /* closed */ } // a grandchild that left the group may hold the pipes open
      done({ code: timedOut ? 'timeout' : code, signal, secs: (Date.now() - t0) / 1000, out: out.text(), dir });
    };
    child.on('error', (e) => { out.push(Buffer.from(String(e))); finish(127, null); });
    // resolve on 'exit' (the suite itself ended) and give the pipes a short grace to drain; 'close' alone can hang forever on an escaped grandchild
    child.on('exit', (code, signal) => { exit = { code, signal };
      // win32: from here the pid may be reused, so the child is no longer eligible for a PID-based kill (timeout, SIGTERM escalation, runner shutdown)
      if (process.platform === 'win32') { clearTimeout(timer); clearTimeout(killTimer); live.delete(child); }
      setTimeout(() => finish(exit.code, exit.signal), 1500).unref(); });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

function writeTimings(timings) { // atomic: temp file + rename, so concurrent runners never read a torn file
  const tmp = `${TIMINGS}.${process.pid}.tmp`;
  try { writeFileSync(tmp, JSON.stringify(timings, null, 1) + '\n'); renameSync(tmp, TIMINGS); } catch { try { rmSync(tmp, { force: true }); } catch { /* read-only checkout */ } }
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  const inCI = !!(process.env.CI || process.env.GITHUB_ACTIONS);
  let suites = parseList(readFileSync(LIST, 'utf-8'));
  if (o.profile === 'emu') suites = suites.filter((s) => !s.ciOnly);
  else if (o.profile === 'win') suites = suites.filter((s) => !s.noWin);
  else if (o.profile !== 'ci') { console.error(`unknown --profile ${o.profile}`); process.exit(2); }
  if (o.only.length) {
    const ms = o.only.map(matcher); suites = suites.filter((s) => ms.some((m) => m(s.path)));
    if (!suites.length) { console.error(`--only ${o.only.join(' ')}: matches no suite (see --list)`); return 1; }
  }
  if (o.changed) {
    const ch = changedFiles(); const cmPath = join(ROOT, 'docs', 'CODEMAP.md');
    const sel = ch === null || !existsSync(cmPath) ? null : relatedSuites(suites, ch, readFileSync(cmPath, 'utf-8'), (p) => readFileSync(join(ROOT, p), 'utf-8'), readHooks());
    if (sel === null) {
      const why = ch === null ? 'git failed' : `${ch.length} changed file(s), a doc/config/unclassified change`;
      console.log(`--changed: cannot narrow safely (${why}): running ALL ${suites.length} suites`);
    } else { suites = sel; console.log(`--changed: ${ch.length} changed file(s) -> ${suites.length} related suite(s)`); }
  }
  const missing = suites.filter((s) => !existsSync(resolve(ROOT, s.path)));
  if (missing.length) { for (const s of missing) console.error(`MISSING suite file: ${s.path}`); return 1; }
  let timings = {}; if (o.timings) { try { timings = JSON.parse(readFileSync(TIMINGS, 'utf-8')); } catch { /* first run */ } }
  const order = [...suites].sort((a, b) => (timings[b.key] ?? Infinity) - (timings[a.key] ?? Infinity) || a.path.localeCompare(b.path)); // unknown first: assume slow
  if (o.list) {
    for (const s of order) {
      const args = (s.args.length ? ' ' + s.args.join(' ') : '') + Object.entries(s.env).map(([k, v]) => ` ${k}=${v}`).join(''); const t = timings[s.key] ? `  (${timings[s.key].toFixed(1)}s)` : '';
      console.log(`${s.path}${args}${s.ciOnly ? ' @ci-only' : ''}${s.noWin ? ` @no-win=${s.noWin}` : ''}${t}`);
    }
    return 0;
  }
  if (!order.length) { console.log('no suites selected'); return inCI ? 1 : 0; }

  // The root is built from the ORIGINAL (possibly symlinked, trailing-slash) $TMPDIR, never a resolved path: suites must see the macOS form.
  const base = process.env.TMPDIR || tmpdir(); const trailingSlash = base.endsWith('/');
  const root = mkdtempSync(trailingSlash ? `${base}run-suites-` : `${base}/run-suites-`);
  let stopping = false;
  const stop = (sig, code) => { // kill every live suite group, then remove the temp root
    if (stopping) return; stopping = true; console.error(`\nrun-suites: ${sig}, stopping ${live.size} running suite(s)`);
    for (const c of live) killGroup(c.pid, 'SIGTERM');
    setTimeout(() => {
      for (const c of live) killGroup(c.pid, 'SIGKILL');
      try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
      exitAfterFlush(code); // a piped stdout/stderr may still hold the last FAIL lines
    }, 1500);
  };
  for (const [sig, n] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) process.on(sig, () => stop(sig, n));

  const T0 = Date.now(); const results = []; let next = 0; let cleanup = !o.keep;
  const worker = async () => {
    while (next < order.length && !stopping) {
      const s = order[next++]; let attempt = 0; let r; const tries = [];
      do { r = await runOne(s, o, root, attempt, trailingSlash); tries.push(r); attempt++; } while (r.code !== 0 && attempt <= o.retry && !stopping);
      const ok = r.code === 0; const flaky = ok && tries.length > 1;
      results.push({ s, ok, flaky, r, tries });
      console.log(`${ok ? (flaky ? 'FLAKY' : 'PASS ') : 'FAIL '} ${r.secs.toFixed(1).padStart(6)}s  ${labelOf(s)}${r.code === 'timeout' ? '  (TIMEOUT)' : ''}  [${results.length}/${order.length}]`);
      if (!ok || flaky) for (const [i, t] of tries.entries()) if (t.code !== 0) { cleanup = false;
        console.log(`--- ${s.path} attempt ${i + 1}: exit ${t.code}${t.signal ? ' ' + t.signal : ''} ---\n${t.out.replace(/\n*$/, '\n')}--- end ${s.path} ---`); }
      for (const t of tries) t.out = ''; // passing output is never needed again; do not hold it
    }
  };
  await Promise.all(Array.from({ length: Math.min(o.jobs, order.length) }, worker));
  if (stopping) return new Promise(() => {}); // the stop() timer removes the root and exits

  const wall = (Date.now() - T0) / 1000;
  const failed = results.filter((x) => !x.ok); const flaky = results.filter((x) => x.flaky);
  const sum = results.reduce((a, x) => a + x.r.secs, 0).toFixed(0);
  console.log(`\n== ${results.length - failed.length}/${results.length} passed, ${failed.length} failed, ${flaky.length} flaky; wall ${wall.toFixed(1)}s, jobs ${o.jobs}, suite sum ${sum}s ==`);
  console.log('slowest 10:'); for (const x of [...results].sort((a, b) => b.r.secs - a.r.secs).slice(0, 10)) console.log(`  ${x.r.secs.toFixed(1).padStart(7)}s  ${labelOf(x.s)}`);
  for (const x of flaky) { console.log(`FLAKY (failed then passed on retry): ${labelOf(x.s)}`);
    if (process.env.GITHUB_ACTIONS) console.log(`::warning title=FLAKY::${x.s.path} failed and then passed on retry`); }
  for (const x of failed) console.log(`FAILED: ${labelOf(x.s)}`);
  const tooFlaky = flaky.length > o.maxFlaky; if (tooFlaky) console.log(`FAILED: ${flaky.length} flaky suites exceed --max-flaky ${o.maxFlaky}`);
  if (o.timings) { // record pass durations only (a failing/timeout run would skew the schedule); merge into the previous record
    for (const x of results) if (x.ok) timings[x.s.key] = x.tries[x.tries.length - 1].secs;
    writeTimings(timings);
  }
  if (cleanup) rmSync(root, { recursive: true, force: true }); else console.log(`logs/temp kept under ${root}`);
  return failed.length || tooFlaky ? 1 : 0;
}

const isMain = (() => { try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) main().then(exitAfterFlush, (e) => { console.error(e); exitAfterFlush(2); });
