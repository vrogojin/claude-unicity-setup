// a2a-file-lock.test.mjs — lib/a2a-file-lock.mjs: the async cross-process lock used by the Codex Desktop adapter (serialized steal through the shared guard,
// monotonic staleness, heartbeat, fence, bounded finite waits), including REAL child processes (concurrent steals, a suspended holder).
// Hermetic: a temp dir, planted owner records, no relay.
//   node test/a2a-file-lock.test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, readFileSync, renameSync, lstatSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir, hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { acquireFileLock, steal, lockMsOk, staleMsOk, MAX_LOCK_MS, MIN_STALE_MS } from '../lib/a2a-file-lock.mjs';
import { bootId, pidNs, selfStart, _setLockFaultsForTest } from '../lib/a2a-lock-core.mjs';

const CHILD = join(dirname(fileURLToPath(import.meta.url)), 'lib', 'file-lock-child.mjs');
const TMP = mkdtempSync(join(tmpdir(), 'a2alk-')); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0; let passed = 0; let n = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 8).join('\n        ')}`); } finally { _setLockFaultsForTest({}); } }
const lockPath = () => join(TMP, `lock-${++n}`);
const DEAD = 2 ** 22 + 99991;   // beyond pid_max
const plant = (p, o) => writeFileSync(p, JSON.stringify({ host: hostname(), boot: bootId(), pidns: pidNs(), token: `t${Math.random()}`, at: Date.now(), ...o }));
const OPTS = { waitMs: 3000, staleMs: 300, ownerlessMs: 100 };
const verdictOf = (p) => { const st = lstatSync(p); return { token: JSON.parse(readFileSync(p, 'utf-8')).token, ino: st.ino, mtimeMs: st.mtimeMs }; };
// a child process that prints lines; resolves each awaited line
function child(args) {
  const c = spawn(process.execPath, [CHILD, ...args], { stdio: ['ignore', 'pipe', 'inherit'] }); const lines = []; const waiters = []; let buf = '';
  c.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { lines.push(buf.slice(0, i)); buf = buf.slice(i + 1); } waiters.splice(0).forEach((w) => w()); });
  const exited = new Promise((r) => c.on('exit', r));
  const next = async (re, ms = 10000) => { const t0 = Date.now(); for (;;) { const l = lines.find((x) => re.test(x)); if (l) return l; if (Date.now() - t0 > ms) throw new Error(`child output timeout for ${re}: ${lines.join('|')}`); await new Promise((r) => { waiters.push(r); setTimeout(r, 50); }); } };
  return { c, lines, next, exited };
}

await t('concurrent steals of a dead owner in one process: exactly one holder at a time', async () => {
  for (let round = 0; round < 4; round++) {
    const p = lockPath(); plant(p, { pid: DEAD, st: 'lx:1' });
    let inside = 0; let max = 0; let done = 0;
    await Promise.all(Array.from({ length: 6 }, async () => {
      const l = await acquireFileLock(p, { ...OPTS, waitMs: 15000 }); assert.equal(l.ok, true, JSON.stringify(l));
      inside++; max = Math.max(max, inside); await sleep(25); assert.equal(l.held(), true); inside--; done++; l.release();
    }));
    assert.equal(max, 1, `round ${round}: ${max} holders at once`); assert.equal(done, 6); assert.ok(!existsSync(p));
  }
});
await t('concurrent steals across REAL processes (dead-owner lock AND a dead stealer\'s guard): never two holders', async () => {
  for (let round = 0; round < 2; round++) {
    const p = lockPath(); const marker = `${p}.inside`; plant(p, { pid: DEAD, st: 'lx:1' });
    mkdirSync(`${p}.steal`); writeFileSync(join(`${p}.steal`, 'owner'), JSON.stringify({ pid: DEAD, host: hostname(), boot: bootId(), pidns: pidNs(), st: 'lx:1', token: 'dead-stealer' }));
    const kids = Array.from({ length: 4 }, () => child(['cycle', p, marker, '4']));
    const outs = await Promise.all(kids.map(async (k) => { const l = await k.next(/^(DONE|VIOLATION|FAILED)/, 60000); await k.exited; return l; }));
    for (const o of outs) assert.match(o, /^DONE 4$/, `round ${round}: ${outs.join(' | ')}`);
    assert.ok(!existsSync(`${p}.steal`), 'steal guard released');
  }
});
await t('a live holder that heartbeats is never taken over, even past staleMs; the contender times out busy', async () => {
  const p = lockPath(); const a = await acquireFileLock(p, OPTS); assert.equal(a.ok, true);
  const b = await acquireFileLock(p, { ...OPTS, waitMs: 1000 }); assert.equal(b.ok, false); assert.equal(b.busy, true); assert.equal(a.held(), true); a.release();
  assert.equal((await acquireFileLock(p, OPTS)).ok, true);
});
await t('a holder SUSPENDED past staleMs is taken over by a contender and, once resumed, learns it lost the lock (real process, SIGSTOP/SIGCONT)', async () => {
  const p = lockPath(); const k = child(['hold', p, '400']); await k.next(/^HELD/);
  process.kill(k.c.pid, 'SIGSTOP');
  try {
    const b = await acquireFileLock(p, { ...OPTS, waitMs: 6000 }); assert.equal(b.ok, true, JSON.stringify(b));
    process.kill(k.c.pid, 'SIGCONT');
    await k.next(/^LOST/); await k.next(/^THROWS LOCK_LOST/); assert.equal(b.held(), true, 'the new holder keeps the lock'); b.release();
  } finally { try { process.kill(k.c.pid, 'SIGCONT'); } catch {} }
  await k.exited;
});
await t('a holder suspended past staleMs with NO contender still fences itself on resume (it may have been taken over)', async () => {
  const p = lockPath(); const k = child(['hold', p, '300']); await k.next(/^HELD/);
  process.kill(k.c.pid, 'SIGSTOP'); await sleep(700); process.kill(k.c.pid, 'SIGCONT');
  await k.next(/^LOST/); await k.exited;
});
await t('a wall-clock timestamp in the owner record is no evidence (ancient `at`, live owner)', async () => {
  const p = lockPath(); plant(p, { pid: process.pid, st: selfStart(), at: 0 });
  const b = await acquireFileLock(p, { ...OPTS, staleMs: 60000, waitMs: 300 }); assert.equal(b.ok, false); assert.equal(b.busy, true);
});
await t('a reused pid (same pid, different process start) is stale at once (Linux)', async () => {
  if (!selfStart()) return;
  const p = lockPath(); plant(p, { pid: process.pid, st: 'lx:1' });
  const b = await acquireFileLock(p, { ...OPTS, staleMs: 60000, waitMs: 1000 }); assert.equal(b.ok, true, JSON.stringify(b)); b.release();
});
await t('an owner on another host is stolen only after staleMs of unchanged observation', async () => {
  const p = lockPath(); plant(p, { pid: 1, host: 'another-host' });
  const t0 = Date.now(); const q = await acquireFileLock(p, { ...OPTS, staleMs: 60000, waitMs: 150 }); assert.equal(q.ok, false);
  const b = await acquireFileLock(p, { ...OPTS, staleMs: 400, waitMs: 3000 }); assert.equal(b.ok, true); assert.ok(Date.now() - t0 >= 380, 'not before staleMs of observation'); b.release();
});
await t('ownerless locks are reclaimed after ownerlessMs: empty file, unparsable file, JSON without a string token', async () => {
  for (const body of ['', '{not json', '{"pid":999999,"host":"h"}', '{}', '{"token":42}']) {
    const p = lockPath(); writeFileSync(p, body);
    const b = await acquireFileLock(p, { ...OPTS, waitMs: 3000 }); assert.equal(b.ok, true, `${JSON.stringify(body)}: ${JSON.stringify(b)}`); b.release();
  }
});
await t('a write failure after the exclusive create removes the lock file it made', async () => {
  const p = lockPath(); const r = await acquireFileLock(p, { ...OPTS, write: () => { const e = new Error('disk'); e.code = 'EIO'; throw e; } });
  assert.equal(r.ok, false); assert.match(r.error, /EIO/); assert.ok(!existsSync(p));
  assert.equal((await acquireFileLock(p, OPTS)).ok, true);
});
await t('fence: held()/assertHeld() fail once the lock was taken away; release never removes someone else\'s lock, nor a file with another inode', async () => {
  const p = lockPath(); const a = await acquireFileLock(p, OPTS); rmSync(p); assert.equal(a.held(), false); assert.throws(() => a.assertHeld(), /thread_lock_lost/);
  const b = await acquireFileLock(p, OPTS); a.release(); assert.ok(existsSync(p)); assert.equal(b.held(), true); b.release();
  const c = await acquireFileLock(p, OPTS); const body = readFileSync(p, 'utf-8'); writeFileSync(`${p}.x`, body); renameSync(`${p}.x`, p); c.release(); assert.ok(existsSync(p), 'a replaced inode is not ours to unlink');
});
await t('steal re-verifies under its guard: another token, or a heartbeat since the verdict, means nothing is removed', async () => {
  const p = lockPath(); const a = await acquireFileLock(p, OPTS); const v = verdictOf(p);
  assert.equal(steal(p, { ...v, token: 'some-other-token' }), false); assert.equal(a.held(), true);
  await sleep(20); const now = new Date(); (await import('node:fs')).utimesSync(p, now, now);   // a heartbeat after the (old) verdict
  assert.equal(steal(p, v), false); assert.equal(a.held(), true, 'a lock that proved alive since the verdict is left alone');
  assert.equal(steal(p, verdictOf(p)), true); assert.equal(a.held(), false); assert.ok(!existsSync(`${p}.steal`), 'guard released');
});
await t('waits are bounded and never block the event loop (live owner on another host)', async () => {
  const p = lockPath(); plant(p, { pid: 1, host: 'another-host' }); let ticks = 0; const iv = setInterval(() => ticks++, 10);
  const t0 = Date.now(); const r = await acquireFileLock(p, { ...OPTS, staleMs: 60000, waitMs: 400 }); clearInterval(iv);
  assert.equal(r.ok, false); assert.equal(r.busy, true); assert.ok(Date.now() - t0 < 1500); assert.ok(ticks >= 5, `event loop ticked ${ticks}x`);
});
await t('a lock path that is not a regular file is an error, not an endless busy', async () => {
  const p = lockPath(); mkdirSync(p); const t0 = Date.now(); const r = await acquireFileLock(p, { ...OPTS, waitMs: 5000 });
  assert.equal(r.ok, false); assert.notEqual(r.busy, true); assert.match(r.error, /not_a_file/); assert.ok(Date.now() - t0 < 1000);
});
await t('durations must be finite: Infinity, NaN, strings, negatives and values above the cap are refused; omitted ones get finite defaults', async () => {
  for (const bad of [Infinity, NaN, 'Infinity', -1, MAX_LOCK_MS + 1]) {
    assert.equal(lockMsOk(bad), false, String(bad)); assert.equal(staleMsOk(bad), false, String(bad));
    for (const o of [{ waitMs: bad }, { staleMs: bad }, { ownerlessMs: bad }]) { const r = await acquireFileLock(lockPath(), o); assert.equal(r.ok, false); assert.match(r.error, /invalid_duration/); }
  }
  assert.equal(lockMsOk(MAX_LOCK_MS), true); assert.equal(lockMsOk(0), true); assert.equal(staleMsOk(0), false, 'staleMs 0 would fence every holder at once'); assert.equal(staleMsOk(MIN_STALE_MS - 1), false); assert.equal(staleMsOk(MIN_STALE_MS), true);
  for (const o of [{ staleMs: 0 }, { ownerlessMs: 0 }]) { const r = await acquireFileLock(lockPath(), o); assert.equal(r.ok, false); assert.match(r.error, /invalid_duration/); }
  const p = lockPath(); const r = await acquireFileLock(p); assert.equal(r.ok, true); r.release();
  plant(p, { pid: 1, host: 'another-host' }); const t0 = Date.now(); const q = await acquireFileLock(p, { staleMs: 60000, waitMs: 200 }); assert.equal(q.busy, true); assert.ok(Date.now() - t0 < 2000);
});

await t('once lost, a lock stays lost (even if a file with the same token reappears); the heartbeat period is capped', async () => {
  const p = lockPath(); const a = await acquireFileLock(p, { ...OPTS, staleMs: 200 }); const body = readFileSync(p, 'utf-8');
  rmSync(p); await sleep(150);   // at least one heartbeat tick sees the lock gone
  writeFileSync(p, body); assert.equal(a.held(), false, 'a lost lock is lost for good'); a.release();
  const delays = []; const orig = globalThis.setInterval; globalThis.setInterval = (fn, ms, ...r) => { delays.push(ms); return orig(fn, ms, ...r); };
  try { const b = await acquireFileLock(lockPath(), { ...OPTS, staleMs: MAX_LOCK_MS }); b.release(); } finally { globalThis.setInterval = orig; }
  assert.ok(delays.length && delays.every((d) => d <= 60000), `heartbeat periods ${delays}`);
});

await t('takeover BETWEEN the stale verdict and the rename: a live successor\'s lock file survives, the contender stays busy', async () => {
  const p = lockPath(); plant(p, { pid: DEAD, st: 'lx:1', token: 'stale-owner' });
  let fired = false; _setLockFaultsForTest({ beforeRename: (path, kind) => { if (fired || kind !== 'stale') return; fired = true; renameSync(path, `${path}.gone`); plant(path, { pid: process.pid, st: selfStart(), token: 'live-successor' }); } });
  const r = await acquireFileLock(p, { ...OPTS, staleMs: 60000, waitMs: 400 }); assert.equal(r.ok, false); assert.equal(r.busy, true);
  assert.equal(JSON.parse(readFileSync(p, 'utf-8')).token, 'live-successor', 'the successor\'s lock was put back untouched');
});
await t('takeover DURING RELEASE: a suspended releaser never removes the successor\'s lock file', async () => {
  const p = lockPath(); const a = await acquireFileLock(p, OPTS);
  let fired = false; _setLockFaultsForTest({ beforeRename: (path, kind) => { if (fired || kind !== 'stale') return; fired = true; renameSync(path, `${path}.gone`); plant(path, { pid: process.pid, st: selfStart(), token: 'successor' }); } });
  a.release(); assert.equal(JSON.parse(readFileSync(p, 'utf-8')).token, 'successor');
  _setLockFaultsForTest({}); const b = await acquireFileLock(lockPath(), OPTS); b.release();
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
