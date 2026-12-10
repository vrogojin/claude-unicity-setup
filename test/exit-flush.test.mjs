// exitFlush (lib/exit-flush.mjs): a CLI that prints a lot and then exits must not lose output through a pipe (a bare process.exit()
// after a 1 MB console.log delivers ~64-80 KB even on Linux), must keep the requested exit code through every stream failure
// (EPIPE, closed or ended stdout/stderr), and must NOT cut a slow reader off. Hermetic: spawns node with one-line scripts.
import { spawn, spawnSync } from 'node:child_process';
import { strict as assert } from 'node:assert';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';
const MOD = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'exit-flush.mjs')).href;   // a file:// URL: a bare D:\x path is not importable on Windows
const IMP = `import { exitFlush } from ${JSON.stringify(MOD)};`;
let fail = 0;
const t = async (name, fn) => { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { fail++; console.log(`  FAIL ${name}\n        ${e.message}`); } };
const run = (script, opts = {}) => spawnSync(process.execPath, ['--input-type=module', '-e', `${IMP} ${script}`], { encoding: 'utf-8', maxBuffer: 64 << 20, timeout: 30000, ...opts });
const sh = (script, redirect) => spawnSync('/bin/sh', ['-c', `"$0" --input-type=module -e "$1" ${redirect}`, process.execPath, `${IMP} ${script}`], { encoding: 'utf-8', maxBuffer: 64 << 20, timeout: 30000 });
// async run with a hand-driven reader: onChild(child, collect) decides when/how stdout is read
const driven = (script, onChild) => new Promise((resolve) => {
  const c = spawn(process.execPath, ['--input-type=module', '-e', `${IMP} ${script}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const got = { bytes: 0, err: '' }; c.stderr.on('data', (d) => { got.err += d; });
  const t0 = Date.now(); const kill = setTimeout(() => c.kill('SIGKILL'), 40000);
  c.on('close', (code, sig) => { clearTimeout(kill); resolve({ code, sig, ...got, ms: Date.now() - t0 }); });
  onChild(c, got);
});

await t('1 MB on stdout and a message on stderr both arrive in full, exit code kept', () => {
  const r = run(`console.log('x'.repeat(1 << 20)); console.error('tail-err'); exitFlush(4);`);
  assert.equal(r.status, 4); assert.equal(r.stdout.length, (1 << 20) + 1); assert.match(r.stderr, /tail-err/);
});
await t('no argument: process.exitCode is preserved (default 0)', () => {
  assert.equal(run(`process.exitCode = 7; console.log('x'.repeat(1 << 20)); exitFlush();`).status, 7);
  assert.equal(run(`exitFlush();`).status, 0);
});
await t('code 0 and an empty run exit promptly', () => { assert.equal(run(`exitFlush(0);`).status, 0); });
await t('EPIPE: a reader that closes early never changes the exit code and never hangs', async () => {
  const r = await driven(`console.log('x'.repeat(1 << 22)); console.error('e'.repeat(1 << 20)); exitFlush(4);`, (c, got) => {
    c.stdout.once('data', () => c.stdout.destroy());
    c.stderr.on('data', () => {});
  });
  assert.equal(r.sig, null, `killed: ${r.sig}`); assert.equal(r.code, 4, `exit ${r.code}: ${r.err.slice(0, 300)}`); assert.ok(!/Unhandled|ERR_STREAM|EPIPE/.test(r.err), r.err.slice(0, 300));
});
await t('closed stdout (>&-), closed stderr (2>&-) and both closed: the requested code survives', () => {
  if (process.platform === 'win32') return;   // POSIX shell fd-closing redirections: not applicable to a native Windows spawn
  for (const [redir, what] of [['>&-', 'stdout'], ['2>&-', 'stderr'], ['>&- 2>&-', 'both']]) {
    const r = sh(`console.log('x'.repeat(1 << 20)); console.error('y'.repeat(1 << 20)); exitFlush(4);`, redir);
    assert.equal(r.status, 4, `${what} closed: exit ${r.status} ${String(r.stderr).slice(0, 200)}`);
  }
});
await t('after stdout.end() (and after stdout.destroy()): no throw, requested code kept', () => {
  for (const pre of ['process.stdout.end();', 'process.stdout.destroy();', 'process.stdout.end(); process.stderr.end();']) {
    const r = run(`${pre} await exitFlush(4);`); assert.equal(r.status, 4, `${pre} -> ${r.status} ${r.stderr.slice(0, 200)}`);
  }
});
await t('end() called on a stream with buffered data: the data is still delivered in full (writableEnded != flushed)', async () => {
  const r = await driven(`process.stdout.write('x'.repeat(1 << 20)); process.stdout.end(); await exitFlush(4);`, (c, got) => { c.stdout.on('data', (d) => { got.bytes += d.length; }); });
  assert.equal(r.code, 4, r.err.slice(0, 300)); assert.equal(r.bytes, 1 << 20, `got ${r.bytes}`);
  const r2 = await driven(`process.stdout.write('x'.repeat(1 << 20)); process.stderr.write('e'.repeat(1 << 20)); process.stdout.end(); process.stderr.end(); await exitFlush(3);`, (c, got) => { c.stdout.on('data', (d) => { got.bytes += d.length; }); });
  assert.equal(r2.code, 3, r2.err.slice(0, 200)); assert.equal(r2.bytes, 1 << 20); assert.equal(r2.err.length, 1 << 20, `stderr got ${r2.err.length}`);
});
await t('both streams flushed: stdout AND stderr tails arrive even when stdout is large and stderr follows', async () => {
  const r = await driven(`console.log('x'.repeat(1 << 21)); console.error('e'.repeat(1 << 21)); exitFlush(3);`, (c, got) => { c.stdout.on('data', (d) => { got.bytes += d.length; }); });
  assert.equal(r.code, 3); assert.equal(r.bytes, (1 << 21) + 1); assert.equal(r.err.length, (1 << 21) + 1);
});
await t('slow reader: output is NOT cut off after a few seconds (no timeout); everything arrives, code kept', async () => {
  // The collector is attached BEFORE the pause: Node resume()s an unread child stdio stream when the child exits, and a stream with no 'data' listener would drain
  // into nowhere (0 bytes: a harness artifact, not an exitFlush defect). 8 MiB cannot fit in any pipe buffer, so the child really is blocked by backpressure.
  const N = 1 << 23;
  const r = await driven(`console.log('x'.repeat(${N})); exitFlush(5);`, (c, got) => {
    c.stdout.on('data', (d) => { got.bytes += d.length; }); c.stdout.pause(); setTimeout(() => { c.stdout.resume(); }, 6500);
  });
  assert.equal(r.code, 5); assert.equal(r.bytes, N + 1, `got ${r.bytes}`);
  // the 'reader really was slow' check holds where a paused stream stops the pipe (POSIX); on native Windows libuv keeps reading, so only completeness is asserted there
  if (process.platform !== 'win32') assert.ok(r.ms >= 6000, `finished in ${r.ms} ms: reader was not actually slow`);
});
console.log(fail ? `${fail} FAILED` : 'all passed'); process.exit(fail ? 1 : 0);
