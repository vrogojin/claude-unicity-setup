// a2a-file-lock.test.mjs — lib/a2a-file-lock.mjs: the async cross-process lock used by the Codex Desktop adapter (serialized steal, monotonic staleness,
// heartbeat, fence, bounded waits). Hermetic: a temp dir, planted owner records, no relay.
//   node test/a2a-file-lock.test.mjs
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, hostname } from 'node:os';
import assert from 'node:assert/strict';
import { acquireFileLock, steal } from '../lib/a2a-file-lock.mjs';
import { bootId, pidNs, selfStart } from '../lib/a2a-inbox.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'a2alk-')); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0; let passed = 0; let n = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 8).join('\n        ')}`); } }
const lockPath = () => join(TMP, `lock-${++n}`);
const DEAD = 2 ** 22 + 99991;   // beyond pid_max
const plant = (p, o) => writeFileSync(p, JSON.stringify({ host: hostname(), boot: bootId(), pidns: pidNs(), token: `t${Math.random()}`, at: Date.now(), ...o }));
const OPTS = { waitMs: 3000, staleMs: 300, ownerlessMs: 100 };

await t('concurrent steals of a dead owner: exactly one holder at a time', async () => {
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
await t('a live holder that heartbeats is never taken over, even past staleMs; the contender times out busy', async () => {
  const p = lockPath(); const a = await acquireFileLock(p, OPTS); assert.equal(a.ok, true);
  const b = await acquireFileLock(p, { ...OPTS, waitMs: 1000 }); assert.equal(b.ok, false); assert.equal(b.busy, true); assert.equal(a.held(), true); a.release();
  assert.equal((await acquireFileLock(p, OPTS)).ok, true);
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
await t('an owner-less (crashed between create and write) lock is reclaimed after ownerlessMs', async () => {
  const p = lockPath(); writeFileSync(p, '');
  const b = await acquireFileLock(p, { ...OPTS, waitMs: 3000 }); assert.equal(b.ok, true); b.release();
});
await t('a write failure after the exclusive create removes the lock file it made', async () => {
  const p = lockPath(); const r = await acquireFileLock(p, { ...OPTS, write: () => { const e = new Error('disk'); e.code = 'EIO'; throw e; } });
  assert.equal(r.ok, false); assert.match(r.error, /EIO/); assert.ok(!existsSync(p));
  assert.equal((await acquireFileLock(p, OPTS)).ok, true);
});
await t('fence: held() is false once the lock was taken away; release never removes someone else\'s lock', async () => {
  const p = lockPath(); const a = await acquireFileLock(p, OPTS); rmSync(p); assert.equal(a.held(), false);
  const b = await acquireFileLock(p, OPTS); a.release(); assert.ok(existsSync(p)); assert.equal(b.held(), true); b.release();
});
await t('steal re-verifies under its guard: a lock whose owner is not the judged one is left alone', async () => {
  const p = lockPath(); const a = await acquireFileLock(p, OPTS);
  assert.equal(steal(p, 'some-other-token'), false); assert.equal(a.held(), true);
  const tok = JSON.parse(readFileSync(p, 'utf-8')).token; assert.equal(steal(p, tok), true); assert.equal(a.held(), false);
  assert.ok(!existsSync(`${p}.steal`), 'guard released');
});
await t('waits are bounded and never block the event loop (an unstealable obstruction)', async () => {
  const p = lockPath(); mkdirSync(p); let ticks = 0; const iv = setInterval(() => ticks++, 10);
  const t0 = Date.now(); const r = await acquireFileLock(p, { ...OPTS, waitMs: 400 }); clearInterval(iv);
  assert.equal(r.ok, false); assert.ok(Date.now() - t0 < 1500); assert.ok(ticks >= 5, `event loop ticked ${ticks}x`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
