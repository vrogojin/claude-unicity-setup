// run-suites.test.mjs — behaviour of the parallel runner itself, against fake suites (RUN_SUITES_LIST): the macOS-style symlinked TMPDIR with
// a trailing slash, signal cleanup, an escaped grandchild holding the pipes, env scrubbing, flaky/failed classification, --max-flaky,
// --only with no match, and tail-keeping output truncation. Hermetic: no network, no model.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, symlinkSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const RUNNER = join(HERE, 'run-suites.mjs');
const W = realpathSync(mkdtempSync(join(tmpdir(), 'run-suites-test-'))); // the work area; the runner's own roots go under a separate TMPDIR
process.on('exit', () => { try { rmSync(W, { recursive: true, force: true }); } catch { /* best effort */ } });
let n = 0; const ok = (m) => { n++; console.log(`  ok ${n} ${m}`); };
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFor = async (fn, ms = 10000) => { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout waiting');
  await new Promise((r) => setTimeout(r, 50)); } };

let seq = 0;
function fixture(suites) { // suites: { name: 'js source' } -> { list, files, tmp (TMPDIR for the runner) }
  const d = join(W, `f${++seq}`); mkdirSync(d); const tmp = join(d, 'tmp'); mkdirSync(tmp);
  const lines = []; const files = {};
  for (const [name, src] of Object.entries(suites)) { const f = join(d, `${name}.test.mjs`); writeFileSync(f, src); files[name] = f; lines.push(f); }
  const list = join(d, 'suites.list'); writeFileSync(list, lines.join('\n') + '\n');
  return { d, list, files, tmp };
}
const run = (fx, args = [], env = {}) => spawnSync('node', [RUNNER, '--no-timings', ...args], { encoding: 'utf-8', env: { ...process.env, RUN_SUITES_LIST: fx.list, TMPDIR: fx.tmp, ...env },
  timeout: 60000, maxBuffer: 64 * 1024 * 1024 });

// 1. a symlinked TMPDIR ending in "/" (like macOS) reaches the suites unresolved, with its trailing slash
{
  const fx = fixture({}); const real = join(fx.d, 'real'); mkdirSync(real); const link = join(fx.d, 'link'); symlinkSync(real, link);
  const out = join(fx.d, 'tmpdir.txt');
  writeFileSync(join(fx.d, 'a.test.mjs'), `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(out)}, process.env.TMPDIR);`);
  writeFileSync(fx.list, join(fx.d, 'a.test.mjs') + '\n');
  const r = run(fx, [], { TMPDIR: link + '/' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const seen = readFileSync(out, 'utf-8');
  assert.ok(seen.startsWith(link + '/run-suites-'), `suite TMPDIR must keep the symlinked prefix: ${seen}`);
  assert.ok(seen.endsWith('/'), `suite TMPDIR must keep the trailing slash: ${seen}`);
  assert.ok(!seen.startsWith(real), 'suite TMPDIR was resolved through the symlink');
  assert.deepEqual(readdirSync(real), [], 'the temp root is removed after a passing run');
  ok('symlinked TMPDIR with a trailing slash is preserved for suites and cleaned up');
}

// 2. SIGINT: the running suite's process group dies and the temp root is removed
{
  const fx = fixture({ long: `import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs';
    const c = spawn('sleep', ['60'], { stdio: 'ignore' }); writeFileSync(${JSON.stringify(join(W, 'sig.pid'))}, String(c.pid)); setInterval(() => {}, 1000);` });
  const p = spawn('node', [RUNNER, '--no-timings'], { env: { ...process.env, RUN_SUITES_LIST: fx.list, TMPDIR: fx.tmp }, stdio: 'ignore' });
  const exited = new Promise((r) => p.on('exit', (c, s) => r({ c, s })));
  const pid = Number(await waitFor(() => existsSync(join(W, 'sig.pid')) && readFileSync(join(W, 'sig.pid'), 'utf-8') || null));
  assert.ok(alive(pid));
  p.kill('SIGINT'); const e = await exited;
  assert.ok(e.c === 130 || e.s === 'SIGINT', `exit ${JSON.stringify(e)}`);
  await waitFor(() => !alive(pid), 5000);
  assert.deepEqual(readdirSync(fx.tmp), [], 'the run-suites-* root was removed after SIGINT');
  ok('SIGINT kills every running suite group and removes the temp root');
}

// 3. an escaped grandchild (own process group) holding stdout open must not hang the runner or turn a pass into a timeout
{
  const gp = join(W, 'esc.pid');
  const fx = fixture({ esc: `import { spawn } from 'node:child_process'; import { writeFileSync } from 'node:fs';
    const c = spawn('sleep', ['25'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); writeFileSync(${JSON.stringify(gp)}, String(c.pid)); c.unref();` });
  const t0 = Date.now(); const r = run(fx, ['--timeout', '20']);
  const pid = Number(readFileSync(gp, 'utf-8')); try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.ok(!/TIMEOUT/.test(r.stdout), r.stdout);
  assert.ok(Date.now() - t0 < 15000, `runner waited ${Date.now() - t0} ms for an escaped grandchild`);
  ok('an escaped grandchild holding the pipes neither hangs the runner nor fakes a timeout');
}

// 4. a real timeout is reported and fails; env scrubbing with --pass-env
{
  const fx = fixture({ slow: 'setInterval(() => {}, 1000);' });
  const r = run(fx, ['--timeout', '1']); assert.equal(r.status, 1); assert.match(r.stdout, /TIMEOUT/);
  const fe = fixture({ env: `if (process.env.A2A_X || process.env.CLAUDE_X || process.env.CLAUDECODE || process.env.SPHERE_HELPER_X || !process.env.CODEX_Y) process.exit(7);` });
  const r2 = run(fe, ['--pass-env', 'CODEX_Y'], { A2A_X: '1', CLAUDE_X: '1', CLAUDECODE: '1', SPHERE_HELPER_X: '1', CODEX_Y: '1' }); assert.equal(r2.status, 0, r2.stdout);
  const r3 = run(fe, [], { A2A_X: '1', CLAUDE_X: '1', CLAUDECODE: '1', SPHERE_HELPER_X: '1', CODEX_Y: '1' }); assert.equal(r3.status, 1, 'CODEX_Y is scrubbed without --pass-env');
  ok('timeouts fail; A2A_*/SIF_*/CLAUDE_*/CLAUDECODE/CODEX_*/SPHERE_HELPER* are scrubbed unless passed explicitly');
}

// 5. flaky vs failed, --max-flaky, --only with no match
{
  const mark = join(W, 'flaky.mark');
  const m = JSON.stringify(mark);
  const fx = fixture({ flaky: `import { existsSync, writeFileSync } from 'node:fs';
    if (!existsSync(${m})) { writeFileSync(${m}, '1'); console.log('FIRST-ATTEMPT-OUTPUT'); process.exit(1); }` });
  const r = run(fx, ['--retry-flaky', '1']); assert.equal(r.status, 0, r.stdout); assert.match(r.stdout, /FLAKY/); assert.match(r.stdout, /FIRST-ATTEMPT-OUTPUT/);
  rmSync(mark); const r2 = run(fx, ['--retry-flaky', '1', '--max-flaky', '0']); assert.equal(r2.status, 1); assert.match(r2.stdout, /exceed --max-flaky/);
  rmSync(mark); const r3 = run(fx, []); assert.equal(r3.status, 1, 'no retry: a failure is a failure');
  const r4 = run(fixture({ bad: 'process.exit(3);' }), ['--retry-flaky', '2']); assert.equal(r4.status, 1); assert.match(r4.stdout, /FAILED: .*bad/);
  const r5 = run(fx, ['--only', 'nomatch']); assert.equal(r5.status, 1); assert.match(r5.stderr, /matches no suite/);
  const r6 = run(fx, ['--retry-flaky', '1'], { GITHUB_ACTIONS: 'true' }); assert.equal(r6.status, 0);
  rmSync(mark, { force: true }); const r7 = run(fx, ['--retry-flaky', '1'], { GITHUB_ACTIONS: 'true' }); assert.match(r7.stdout, /::warning title=FLAKY::.*flaky/);
  ok('flaky is reported (and annotated in CI), exhausted retries fail, --max-flaky and an empty --only fail');
}

// 6. output of a failing suite keeps the TAIL with a truncation marker
{
  const fx = fixture({ big: `const chunk = 'x'.repeat(1024 * 1024); for (let i = 0; i < 6; i++) process.stdout.write(chunk); process.stdout.write('\\nFINAL-LINE\\n'); process.exitCode = 1;` });
  const r = run(fx); assert.equal(r.status, 1); assert.ok(/earlier output dropped/.test(r.stdout), 'truncation marker missing'); assert.ok(/FINAL-LINE/.test(r.stdout), 'tail missing');
  ok('a failing suite keeps the tail of its output and says when the head was dropped');
}
console.log(`PASS ${n}/${n}`);
