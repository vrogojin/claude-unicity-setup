// a2a-lock-core.test.mjs — lib/a2a-lock-core.mjs: the ownership-safe removal protocol shared by Inbox.withLock and other locks. The interleavings that used to be
// check-then-act races ("another process took over between the check and the rename", "during release") are made deterministic with the fault seam
// _setLockFaultsForTest({beforeRename}); init failures with {write, fsync}. Hermetic: a temp dir, planted owner records.
//   node test/a2a-lock-core.test.mjs
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, readFileSync, renameSync, readdirSync, chmodSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import * as core from '../lib/a2a-lock-core.mjs';
import { Inbox } from '../lib/a2a-inbox.mjs';

const { acquireStealGuard, releaseStealGuard, takeAside, removeStaleLock, identityRecord, tokenOf, readOwnerFile, observeUnchanged, forgetObservation, pruneLockGraves, _setLockFaultsForTest, _setGuardTimingForTest, LOCK_GRAVE_MAX } = core;
const TMP = mkdtempSync(join(tmpdir(), 'a2alc-')); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0; let passed = 0; let n = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 8).join('\n        ')}`); } finally { _setLockFaultsForTest({}); } }
const path = (s = 'x') => join(TMP, `${s}-${++n}`);
const DEAD = 2 ** 22 + 99991;   // beyond pid_max
const ownerOf = (dir) => tokenOf(readOwnerFile(join(dir, 'owner')));
const plantDir = (dir, rec) => { mkdirSync(dir); writeFileSync(join(dir, 'owner'), JSON.stringify(rec)); };
// the hook plays a successor: once, just before the rename, the entry at `p` is replaced by another incarnation
const once = (fn) => { let fired = false; return (p, kind) => { if (fired) return; fired = true; fn(p, kind); }; };
const swapDir = (p, token, rec = {}) => { renameSync(p, `${p}.gone`); plantDir(p, { ...identityRecord(), token, t: Date.now(), ...rec }); };

await t('takeAside: an accepted entry is returned as a grave; a rejected one is put back (file via link, directory via rename)', async () => {
  const f = path('file'); writeFileSync(f, 'mine'); const g = takeAside(f, 'stale', (x) => readFileSync(x, 'utf-8') === 'mine'); assert.ok(g && existsSync(g) && !existsSync(f));
  const f2 = path('file'); writeFileSync(f2, 'theirs'); assert.equal(takeAside(f2, 'stale', (x) => readFileSync(x, 'utf-8') === 'mine'), null); assert.equal(readFileSync(f2, 'utf-8'), 'theirs');
  const d = path('dir'); mkdirSync(d); writeFileSync(join(d, 'k'), 'v'); assert.equal(takeAside(d, 'stale', () => false), null); assert.equal(readFileSync(join(d, 'k'), 'utf-8'), 'v');
  assert.deepEqual(readdirSync(TMP).filter((x) => /\.stale\.\d+\./.test(x) && (x.startsWith(f2.split('/').pop()) || x.startsWith(d.split('/').pop()))), [], 'no grave left for rejected entries');
});
await t('takeover BETWEEN the check and the rename: a file successor survives (never removed, never overwritten)', async () => {
  const f = path('file'); writeFileSync(f, 'old');
  _setLockFaultsForTest({ beforeRename: once((p) => { renameSync(p, `${p}.gone`); writeFileSync(p, 'successor'); }) });
  assert.equal(takeAside(f, 'stale', (x) => readFileSync(x, 'utf-8') === 'old'), null); assert.equal(readFileSync(f, 'utf-8'), 'successor');
});
await t('steal guard: exclusive, per-acquirer tokens, a foreign handle never releases it', async () => {
  const g = path('guard'); const h1 = acquireStealGuard(g); assert.ok(h1 && h1.token); assert.equal(ownerOf(g), h1.token); assert.equal(acquireStealGuard(g), null);
  releaseStealGuard(g, { ...h1, token: 'not-it', ino: -1 }); assert.equal(ownerOf(g), h1.token, 'a foreign handle does not release');
  releaseStealGuard(g, h1); assert.ok(!existsSync(g)); const h2 = acquireStealGuard(g); assert.ok(h2.token !== h1.token); releaseStealGuard(g, h2);
});
await t('takeover DURING RELEASE: a suspended releaser never deletes the replacement guard\'s owner', async () => {
  const g = path('guard'); const mine = acquireStealGuard(g); let succ;
  _setLockFaultsForTest({ beforeRename: once((p) => { renameSync(p, `${p}.gone`); succ = acquireStealGuard(p); }) });   // our guard was reclaimed and re-acquired while we were stalled
  releaseStealGuard(g, mine);
  assert.ok(succ && existsSync(g), 'the successor\'s guard is still there'); assert.equal(ownerOf(g), succ.token, 'with its owner record');
  releaseStealGuard(g, succ); assert.ok(!existsSync(g));
});
await t('guard reclaim: a dead owner\'s guard is reclaimed at once; takeover between the check and the rename leaves the live successor untouched', async () => {
  const old = _setGuardTimingForTest({ minAgeMs: 0, observeMs: 0 });
  try {
    const dead = path('guard'); plantDir(dead, { ...identityRecord(), pid: DEAD, st: 'lx:1', token: 'dead' });
    assert.equal(acquireStealGuard(dead), null, 'the attempt that finds an abandoned guard reclaims it'); assert.ok(!existsSync(dead)); const h = acquireStealGuard(dead); assert.ok(h); releaseStealGuard(dead, h);
    const raced = path('guard'); plantDir(raced, { ...identityRecord(), pid: DEAD, st: 'lx:1', token: 'dead2' });
    _setLockFaultsForTest({ beforeRename: once((p) => { renameSync(p, `${p}.gone`); plantDir(p, { ...identityRecord(), token: 'live-successor' }); }) });
    assert.equal(acquireStealGuard(raced), null); assert.equal(ownerOf(raced), 'live-successor', 'the successor\'s guard survived the reclaim');
  } finally { _setGuardTimingForTest({ minAgeMs: old.minAgeMs, observeMs: old.observeMs }); }
  const live = path('guard'); plantDir(live, { ...identityRecord(), token: 'live' });
  assert.equal(acquireStealGuard(live), null); assert.equal(acquireStealGuard(live), null); assert.equal(ownerOf(live), 'live', 'a live owner\'s guard is never reclaimed');
});
await t('guard initialization failure (owner write, owner fsync) removes ITS OWN incarnation; a successor\'s guard is not touched', async () => {
  const eio = () => { const e = new Error('disk'); e.code = 'EIO'; throw e; };
  for (const which of ['write', 'fsync']) {
    const g = path('guard'); _setLockFaultsForTest({ [which]: eio }); assert.equal(acquireStealGuard(g), null, which); assert.ok(!existsSync(g), `${which}: no guard left behind`);
    _setLockFaultsForTest({}); const h = acquireStealGuard(g); assert.ok(h, 'usable again at once'); releaseStealGuard(g, h);
  }
  const g = path('guard');   // the failing write happens after a successor took the path over
  _setLockFaultsForTest({ write: () => { renameSync(g, `${g}.gone`); plantDir(g, { ...identityRecord(), token: 'successor' }); eio(); } });
  assert.equal(acquireStealGuard(g), null); assert.equal(ownerOf(g), 'successor', 'the successor\'s guard survived our cleanup');
});
await t('a releaser that cannot read its own owner file still removes its guard (identified by inode)', async () => {
  if (process.getuid && process.getuid() === 0) return;   // root reads everything
  const g = path('guard'); const h = acquireStealGuard(g); chmodSync(join(g, 'owner'), 0o000);
  releaseStealGuard(g, h); assert.ok(!existsSync(g), 'no permanent guard');
});
await t('Inbox.withLock: takeover between the stale verdict and the rename leaves the live successor\'s lock intact (the contender times out)', async () => {
  const ib = new Inbox(path('inbox')); const dir = join(ib.dirs.locks, 'rec-a.lock'); let ran = false;
  plantDir(dir, { ...identityRecord(), pid: DEAD, st: 'lx:1', token: 'stale-owner', t: Date.now() });
  _setLockFaultsForTest({ beforeRename: once((p, kind) => { if (kind === 'stale') swapDir(p, 'live-successor'); }) });
  assert.throws(() => ib.withLock('rec-a', () => { ran = true; }, { timeoutMs: 400 }), /lock timeout/);
  assert.equal(ran, false); assert.equal(ownerOf(dir), 'live-successor');
  _setLockFaultsForTest({}); rmSync(dir, { recursive: true, force: true });
  plantDir(dir, { ...identityRecord(), pid: DEAD, st: 'lx:1', token: 'stale-owner', t: Date.now() });
  assert.equal(ib.withLock('rec-a', () => 'ran', { timeoutMs: 2000 }), 'ran', 'control: an undisturbed stale lock is reclaimed');
});
await t('Inbox.withLock: an owner record without a string token is an ownerless lock and is reclaimed', async () => {
  const ib = new Inbox(path('inbox'));
  for (const body of ['{"pid":999999,"host":"h"}', '{}', '{"token":7}']) {
    const dir = join(ib.dirs.locks, 'rec-b.lock'); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir); writeFileSync(join(dir, 'owner'), body);
    assert.equal(ib.withLock('rec-b', () => 'ran', { timeoutMs: 6000, ownerlessMs: 50 }), 'ran', body);
  }
});
await t('one owner parser, one identity record, one observation clock (no mutable Map exported)', async () => {
  assert.equal(tokenOf({ token: 'a' }), 'a'); for (const bad of [null, {}, { token: 1 }, { token: null }]) assert.equal(tokenOf(bad), '');
  const id = identityRecord(); assert.deepEqual(Object.keys(id).sort(), ['boot', 'host', 'pid', 'pidns', 'st']);
  const k = path('obs'); assert.equal(observeUnchanged(k, 'a'), 0); await new Promise((r) => setTimeout(r, 30)); assert.ok(observeUnchanged(k, 'a') >= 20); assert.equal(observeUnchanged(k, 'b'), 0); forgetObservation(k);
  assert.equal(core.lockWatch, undefined); assert.equal(core.LOCKWATCH_MAX, undefined);
});
await t('graves of file locks and guards are pruned like directory graves (bounded), unrelated names are kept', async () => {
  const d = path('graves'); mkdirSync(d);
  for (let i = 0; i < LOCK_GRAVE_MAX + 8; i++) {
    writeFileSync(join(d, `lock-019a0000-0000-7000-8000-00000000000${i % 10}.stale.${1000 + i}.abcdef12`), '');
    mkdirSync(join(d, `lock-019a0000-0000-7000-8000-00000000000${i % 10}.steal.grave.${2000 + i}.abcdef12`));
  }
  writeFileSync(join(d, 'lock-019a0000-0000-7000-8000-000000000001'), 'live'); writeFileSync(join(d, 'cdx-keep.json'), '{}');
  pruneLockGraves(d);
  const left = readdirSync(d); assert.ok(left.filter((x) => /\.(stale|steal\.grave)\./.test(x)).length <= LOCK_GRAVE_MAX, `${left.length} entries left`);
  assert.ok(left.includes('lock-019a0000-0000-7000-8000-000000000001') && left.includes('cdx-keep.json'));
});
await t('removeStaleLock: removes only the very owner judged stale', async () => {
  const dir = path('lockdir'); plantDir(dir, { token: 'T1' }); assert.equal(removeStaleLock(dir, { token: 'T2' }), false); assert.equal(ownerOf(dir), 'T1');
  assert.equal(removeStaleLock(dir, { token: 'T1' }), true); assert.ok(!existsSync(dir));
  const own = path('lockdir'); mkdirSync(own); const st = lstatSync(own); assert.equal(removeStaleLock(own, { inc: `${st.ino}:${st.mtimeMs}` }), true);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
