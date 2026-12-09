// a2a-lock-core.test.mjs — lib/a2a-lock-core.mjs: the ownership-safe removal protocol shared by Inbox.withLock and other locks. The interleavings that are
// check-then-act races ("another process took over between the check and the rename", "during release", "a suspended initializer") are made deterministic with the
// fault seam _setLockFaultsForTest({beforeRename, beforeRestore, afterMkdir, write, link, graveName}). Hermetic: a temp dir, planted owner records.
//   node test/a2a-lock-core.test.mjs
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync, readFileSync, renameSync, readdirSync, chmodSync, lstatSync, utimesSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import * as core from '../lib/a2a-lock-core.mjs';
import { Inbox } from '../lib/a2a-inbox.mjs';

const { acquireStealGuard, releaseStealGuard, takeAside, removeStaleLock, identityOf, identityRecord, tokenOf, readOwnerFile, observeUnchanged, forgetObservation, pruneLockGraves, _setLockFaultsForTest, _setGuardTimingForTest, LOCK_GRAVE_MAX } = core;
const TMP = mkdtempSync(join(tmpdir(), 'a2alc-')); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0; let passed = 0; let n = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 8).join('\n        ')}`); } finally { _setLockFaultsForTest({}); } }
const path = (s = 'x') => join(TMP, `${s}-${++n}`);
const DEAD = 2 ** 22 + 99991;   // beyond pid_max
const ownerOf = (dir) => tokenOf(readOwnerFile(join(dir, 'owner')));
const plantDir = (dir, rec) => { mkdirSync(dir); writeFileSync(join(dir, 'owner'), JSON.stringify(rec)); };
// the hook plays a successor: once, just before the act, the entry at `p` is replaced by another incarnation
const once = (fn) => { let fired = false; return (...a) => { if (fired) return; fired = true; fn(...a); }; };
const swapDir = (p, token, rec = {}) => { renameSync(p, `${p}.gone`); plantDir(p, { ...identityRecord(), token, t: Date.now(), ...rec }); };
const err = (code) => Object.assign(new Error(code), { code });
const graves = (prefix) => readdirSync(TMP).filter((x) => x.startsWith(prefix) && /\.(stale|steal\.grave)\./.test(x));

await t('takeAside: an accepted entry is returned as a grave; a rejected one is put back (file via link, directory via rename)', async () => {
  const f = path('file'); writeFileSync(f, 'mine'); const g = takeAside(f, 'stale', (x) => readFileSync(x, 'utf-8') === 'mine'); assert.ok(g && existsSync(g) && !existsSync(f));
  const f2 = path('file'); writeFileSync(f2, 'theirs'); assert.equal(takeAside(f2, 'stale', (x) => readFileSync(x, 'utf-8') === 'mine'), null); assert.equal(readFileSync(f2, 'utf-8'), 'theirs');
  const d = path('dir'); mkdirSync(d); writeFileSync(join(d, 'k'), 'v'); assert.equal(takeAside(d, 'stale', () => false), null); assert.equal(readFileSync(join(d, 'k'), 'utf-8'), 'v');
  assert.deepEqual([...graves(f2.split('/').pop()), ...graves(d.split('/').pop())], [], 'no grave left for rejected entries');
});
await t('takeover BETWEEN the check and the rename: a file successor survives (never removed, never overwritten)', async () => {
  const f = path('file'); writeFileSync(f, 'old');
  _setLockFaultsForTest({ beforeRename: once((p) => { renameSync(p, `${p}.gone`); writeFileSync(p, 'successor'); }) });
  assert.equal(takeAside(f, 'stale', (x) => readFileSync(x, 'utf-8') === 'old'), null); assert.equal(readFileSync(f, 'utf-8'), 'successor');
});
await t('a rejected file whose put-back fails (ENOSPC, EPERM, EMLINK) is NOT lost: the grave is kept and reported, and never renamed over a path (a contender may have initialized it); only EEXIST drops it', async () => {
  for (const code of ['ENOSPC', 'EPERM', 'EMLINK']) {
    const f = path('file'); writeFileSync(f, 'displaced'); _setLockFaultsForTest({ link: () => { throw err(code); } });
    assert.equal(takeAside(f, 'stale', () => false), null); assert.ok(!existsSync(f), `${code}: no overwriting rename fallback`);
    const kept = graves(f.split('/').pop()); assert.equal(kept.length, 1, `${code}: grave kept`); assert.equal(readFileSync(join(TMP, kept[0]), 'utf-8'), 'displaced');
    const f2 = path('file'); writeFileSync(f2, 'displaced2');   // a contender creates and initializes the lock file right after the failed link: it must not be overwritten
    _setLockFaultsForTest({ link: (g, p) => { writeFileSync(p, 'contender'); throw err(code); } });
    assert.equal(takeAside(f2, 'stale', () => false), null); assert.equal(readFileSync(f2, 'utf-8'), 'contender', `${code}: the contender's file survives`);
  }
  const f3 = path('file'); writeFileSync(f3, 'old'); _setLockFaultsForTest({ link: (g, p) => { writeFileSync(p, 'newer'); throw err('EEXIST'); } });
  assert.equal(takeAside(f3, 'stale', () => false), null); assert.deepEqual(graves(f3.split('/').pop()), [], 'EEXIST: the occupied path means the grave is dead weight');
});
await t('grave names are random and checked absent: a colliding name is skipped, an existing file is never overwritten', async () => {
  const f = path('file'); writeFileSync(f, 'lock'); const taken = `${f}.stale.1.aaaaaaaa`; writeFileSync(taken, 'existing grave');
  _setLockFaultsForTest({ graveName: (p, k, i) => (i === 0 ? taken : `${p}.${k}.1.bbbbbbb${i}`) });
  const g = takeAside(f, 'stale', () => true); assert.ok(g && g !== taken); assert.equal(readFileSync(taken, 'utf-8'), 'existing grave', 'the existing grave was not overwritten');
});
await t('steal guard: exclusive, per-acquirer tokens, a foreign handle never releases it, a guard that is not ours is not even moved', async () => {
  const g = path('guard'); const h1 = acquireStealGuard(g); assert.ok(h1 && h1.token); assert.equal(ownerOf(g), h1.token); assert.equal(acquireStealGuard(g), null);
  let renames = 0; _setLockFaultsForTest({ beforeRename: () => { renames++; } });
  releaseStealGuard(g, { token: 'not-it', owner: { dev: -1, ino: -1 } }); assert.equal(ownerOf(g), h1.token, 'a foreign handle does not release'); assert.equal(renames, 0, 'no rename: the successor is not disturbed');
  _setLockFaultsForTest({}); releaseStealGuard(g, h1); assert.ok(!existsSync(g)); const h2 = acquireStealGuard(g); assert.ok(h2.token !== h1.token); releaseStealGuard(g, h2);
});
await t('takeover DURING RELEASE (after the token check): a suspended releaser never deletes the replacement guard\'s owner', async () => {
  const g = path('guard'); const mine = acquireStealGuard(g); let succ;
  _setLockFaultsForTest({ beforeRename: once((p) => { renameSync(p, `${p}.gone`); succ = acquireStealGuard(p); }) });   // our guard was reclaimed and re-acquired while we were stalled
  releaseStealGuard(g, mine);
  assert.ok(succ && existsSync(g), 'the successor\'s guard is still there'); assert.equal(ownerOf(g), succ.token, 'with its owner record');
  releaseStealGuard(g, succ); assert.ok(!existsSync(g));
});
await t('guard reclaim: dead owner at once; each post-rename check alone rejects a successor (token alone, incarnation alone); a dead owner of ANOTHER host is not reclaimed at once', async () => {
  const old = _setGuardTimingForTest({ minAgeMs: 0, observeMs: 0 });
  try {
    const dead = path('guard'); plantDir(dead, { ...identityRecord(), pid: DEAD, st: 'lx:1', token: 'dead' });
    assert.equal(acquireStealGuard(dead), null, 'the attempt that finds an abandoned guard reclaims it'); assert.ok(!existsSync(dead)); const h = acquireStealGuard(dead); assert.ok(h); releaseStealGuard(dead, h);
    const raced = path('guard'); plantDir(raced, { ...identityRecord(), pid: DEAD, st: 'lx:1', token: 'dead2' });   // a different directory takes the path
    _setLockFaultsForTest({ beforeRename: once((p) => { renameSync(p, `${p}.gone`); plantDir(p, { ...identityRecord(), token: 'live-successor' }); }) });
    assert.equal(acquireStealGuard(raced), null); assert.equal(ownerOf(raced), 'live-successor', 'the successor\'s guard survived the reclaim');
    const tokenOnly = path('guard'); plantDir(tokenOnly, { ...identityRecord(), pid: DEAD, st: 'lx:1', token: 'dead3' });   // SAME directory, new owner record: only the token check can tell
    _setLockFaultsForTest({ beforeRename: once((p) => { writeFileSync(join(p, 'owner'), JSON.stringify({ ...identityRecord(), token: 'new-owner' })); }) });
    assert.equal(acquireStealGuard(tokenOnly), null); assert.equal(ownerOf(tokenOnly), 'new-owner', 'token check alone');
    const emptyG = path('guard'); mkdirSync(emptyG); assert.equal(acquireStealGuard(emptyG), null);   // an ownerless (empty) guard: first sight starts the observation (observeMs 0 needs a later call), then another empty directory takes its place
    _setLockFaultsForTest({ beforeRename: once((p) => { renameSync(p, `${p}.gone`); mkdirSync(p); writeFileSync(join(p, 'marker'), 'successor'); }) });
    await new Promise((r) => setTimeout(r, 5)); assert.equal(acquireStealGuard(emptyG), null); assert.equal(readFileSync(join(emptyG, 'marker'), 'utf-8'), 'successor', 'incarnation check alone');
  } finally { _setGuardTimingForTest({ minAgeMs: old.minAgeMs, observeMs: old.observeMs }); }
  const foreign = path('guard'); plantDir(foreign, { ...identityRecord(), host: 'another-host', pid: DEAD, st: 'lx:1', token: 'remote' });
  assert.equal(acquireStealGuard(foreign), null); assert.equal(ownerOf(foreign), 'remote', 'a dead pid on another host proves nothing: not reclaimed at once');
  const live = path('guard'); plantDir(live, { ...identityRecord(), token: 'live' });
  assert.equal(acquireStealGuard(live), null); assert.equal(acquireStealGuard(live), null); assert.equal(ownerOf(live), 'live', 'a live owner\'s guard is not reclaimed before the age rule applies (30 s of age and 5 s of observation)');
});
await t('guard initialization failure: only the owner file WE created is removed; EEXIST (a successor initialized the directory) removes nothing', async () => {
  const g = path('guard'); _setLockFaultsForTest({ write: () => { throw err('EIO'); } }); assert.equal(acquireStealGuard(g), null); assert.ok(!existsSync(g), 'no guard left behind');
  _setLockFaultsForTest({}); const h = acquireStealGuard(g); assert.ok(h, 'usable again at once'); releaseStealGuard(g, h);
  const g2 = path('guard');   // our write fails after a successor took the path over and initialized it
  _setLockFaultsForTest({ write: () => { renameSync(g2, `${g2}.gone`); plantDir(g2, { ...identityRecord(), token: 'successor' }); throw err('EIO'); } });
  assert.equal(acquireStealGuard(g2), null); assert.equal(ownerOf(g2), 'successor', 'the successor\'s guard survived our cleanup');
});
await t('a guard initializer suspended BEFORE it creates its owner file: the guard was reclaimed and re-initialized by B: A claims nothing and removes nothing', async () => {
  const g = path('guard'); let b;
  _setLockFaultsForTest({ afterMkdir: once((p) => { renameSync(p, `${p}.gone`); _setLockFaultsForTest({}); b = acquireStealGuard(p); }) });   // A is suspended after its mkdir; B reclaims and initializes
  assert.equal(acquireStealGuard(g), null, 'A does not hold the guard'); assert.ok(b && existsSync(g)); assert.equal(ownerOf(g), b.token, 'B\'s guard is intact');
  releaseStealGuard(g, b); assert.ok(!existsSync(g));
});
await t('a releaser that cannot read its own owner file still removes its guard (identified by its owner file)', async () => {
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
await t('Inbox.withLock FINAL RELEASE: a releaser suspended after its token check cannot remove the lock of whoever acquired after a steal', async () => {
  const ib = new Inbox(path('inbox')); const dir = join(ib.dirs.locks, 'rec-r.lock');
  ib.withLock('rec-r', () => { _setLockFaultsForTest({ beforeRename: once((p, kind) => { if (kind === 'stale') swapDir(p, 'successor'); }) }); });   // the hook fires at the release
  assert.equal(ownerOf(dir), 'successor', 'the successor\'s lock is intact');
  _setLockFaultsForTest({}); rmSync(dir, { recursive: true, force: true });
  assert.equal(ib.withLock('rec-r', () => 'ran'), 'ran'); assert.ok(!existsSync(dir), 'control: a normal release removes the lock');
});
await t('Inbox.withLock owner write fails (EIO): only our own owner file is removed; a successor\'s lock at that path is untouched; a plain failure leaves nothing behind', async () => {
  const ib = new Inbox(path('inbox')); const dir = join(ib.dirs.locks, 'rec-w.lock');
  _setLockFaultsForTest({ write: () => { throw err('EIO'); } }); assert.throws(() => ib.withLock('rec-w', () => {}), /EIO/); assert.ok(!existsSync(dir), 'no lock directory left behind');
  _setLockFaultsForTest({ write: once(() => { swapDir(dir, 'successor'); throw err('EIO'); }) }); assert.throws(() => ib.withLock('rec-w', () => {}), /EIO/); assert.equal(ownerOf(dir), 'successor');
});
await t('restore race: a displaced lock put back over a contender\'s empty directory does not break exclusion (the contender sees EEXIST, retries, and never removes it)', async () => {
  const ib = new Inbox(path('inbox')); const dir = join(ib.dirs.locks, 'rec-z.lock'); mkdirSync(dir);
  writeFileSync(join(dir, 'owner'), JSON.stringify({ ...identityRecord(), t: Date.now(), token: 'S-live' }));
  const grave = `${dir}.stale.1.deadbeef`; renameSync(dir, grave);   // a stealer displaced S's live lock by mistake and is about to restore it
  const realMkdir = fs.mkdirSync; let fired = false;
  fs.mkdirSync = function (p, ...a) { const r = realMkdir.call(fs, p, ...a); if (!fired && p === dir) { fired = true; renameSync(grave, dir); } return r; };   // the restore lands right after N's mkdir
  syncBuiltinESMExports();
  let ran = false;
  try { assert.throws(() => ib.withLock('rec-z', () => { ran = true; }, { timeoutMs: 500 }), /lock timeout/); }
  finally { fs.mkdirSync = realMkdir; syncBuiltinESMExports(); }
  assert.equal(ran, false, 'N did not get the lock'); assert.equal(ownerOf(dir), 'S-live', 'S\'s restored lock is intact');
});
await t('a displaced directory restored while a contender mkdirs: the restore window is exercised through the seam (beforeRestore) and the owner survives', async () => {
  const d = path('lockdir'); plantDir(d, { ...identityRecord(), token: 'S' });
  _setLockFaultsForTest({ beforeRestore: once((p) => { mkdirSync(p); }) });   // N's mkdir lands between the "path is free" check and the rename
  assert.equal(takeAside(d, 'stale', () => false), null); assert.equal(ownerOf(d), 'S', 'rename replaced N\'s EMPTY directory with the displaced lock');
  const d2 = path('lockdir'); plantDir(d2, { ...identityRecord(), token: 'S2' });
  _setLockFaultsForTest({ beforeRestore: once((p) => { mkdirSync(p); writeFileSync(join(p, 'owner'), JSON.stringify({ token: 'N' })); }) });   // N already initialized: the rename cannot replace it
  assert.equal(takeAside(d2, 'stale', () => false), null); assert.equal(ownerOf(d2), 'N', 'a populated directory is never replaced'); assert.equal(graves(d2.split('/').pop()).length, 1, 'the displaced lock is parked, not destroyed');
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
await t('graves are pruned and bounded: file and directory graves; old non-empty graves emptied of their owner file; fresh or stray-content graves kept', async () => {
  const d = path('graves'); mkdirSync(d); const old = new Date(Date.now() - 3 * 24 * 3600e3);
  for (let i = 0; i < LOCK_GRAVE_MAX + 8; i++) {
    writeFileSync(join(d, `lock-019a0000-0000-7000-8000-00000000000${i % 10}.stale.${1000 + i}.abcdef12`), '');
    mkdirSync(join(d, `lock-019a0000-0000-7000-8000-00000000000${i % 10}.steal.grave.${2000 + i}.abcdef12`));
  }
  const oldNonEmpty = join(d, 'a.lock.stale.3000.abcdef12'); plantDir(oldNonEmpty, { token: 'x' }); utimesSync(oldNonEmpty, old, old);
  const fresh = join(d, 'b.lock.stale.3001.abcdef12'); plantDir(fresh, { token: 'y' });
  const stray = join(d, 'c.lock.stale.3002.abcdef12'); plantDir(stray, { token: 'z' }); writeFileSync(join(stray, 'stray'), 's'); utimesSync(stray, old, old);
  writeFileSync(join(d, 'lock-019a0000-0000-7000-8000-000000000001'), 'live'); writeFileSync(join(d, 'cdx-keep.json'), '{}');
  pruneLockGraves(d);
  const left = readdirSync(d); assert.ok(!left.includes('a.lock.stale.3000.abcdef12'), 'an old grave holding only its owner file is removed');
  assert.ok(left.includes('b.lock.stale.3001.abcdef12') || left.filter((x) => /\.(stale|steal\.grave)\./.test(x)).length <= LOCK_GRAVE_MAX + 2, 'a fresh grave is only removed by the count bound');
  assert.ok(left.includes('c.lock.stale.3002.abcdef12'), 'a grave with stray content is kept for the operator');
  assert.ok(left.includes('lock-019a0000-0000-7000-8000-000000000001') && left.includes('cdx-keep.json'));
});
await t('removeStaleLock: removes only the very owner judged stale; the ownerless case compares the incarnation (dev+ino), not an mtime string and not a birth time', async () => {
  const dir = path('lockdir'); plantDir(dir, { token: 'T1' }); assert.equal(removeStaleLock(dir, { token: 'T2' }), false); assert.equal(ownerOf(dir), 'T1');
  assert.equal(removeStaleLock(dir, { token: 'T1' }), true); assert.ok(!existsSync(dir));
  const own = path('lockdir'); mkdirSync(own); assert.equal(removeStaleLock(own, { id: identityOf(lstatSync(own)) }), true);
  const other = path('lockdir'); mkdirSync(other); const id = identityOf(lstatSync(other)); assert.equal(removeStaleLock(other, { id: { ...id, ino: id.ino + 1 } }), false); assert.ok(existsSync(other));
  assert.deepEqual(Object.keys(id).sort(), ['dev', 'ino'], 'no birth time in the identity (without statx Node reports ctime as the birth time)');
  assert.equal(removeStaleLock(other, { id: { ...id, birthtimeMs: 1 } }), true, 'a changing ctime/birth time never rejects an incarnation');
});

await t('a holder stalled between its owner create and its write (empty owner file read as ownerless, removed by a stealer) notices and retries instead of running unlocked (Inbox.withLock)', async () => {
  const ib = new Inbox(path('inbox')); const dir = join(ib.dirs.locks, 'rec-q.lock'); let writes = 0; let ran = 0;
  _setLockFaultsForTest({ write: (fd, data) => { if (++writes === 1) { rmSync(join(dir, 'owner')); rmSync(dir, { recursive: true }); } fs.writeSync(fd, data); } });   // the stealer removed our empty owner file and directory; the late write lands on the unlinked descriptor
  ib.withLock('rec-q', () => { ran++; assert.ok(existsSync(join(dir, 'owner')) && tokenOf(readOwnerFile(join(dir, 'owner'))) !== '', 'we run only holding a real owner record'); });
  assert.equal(ran, 1); assert.ok(writes >= 2, `the acquisition was retried (${writes} owner writes)`);
});
await t('the same for the steal guard: an initializer whose empty owner file was removed claims nothing', async () => {
  const g = path('guard');
  _setLockFaultsForTest({ write: (fd, data) => { rmSync(join(g, 'owner')); rmSync(g, { recursive: true }); fs.writeSync(fd, data); } });
  assert.equal(acquireStealGuard(g), null); assert.ok(!existsSync(g));
});
await t('Inbox.withLock release when our own owner file cannot be read (EMFILE...): the identity fallback still removes the lock', async () => {
  if (process.getuid && process.getuid() === 0) return;   // root reads everything
  const ib = new Inbox(path('inbox')); const dir = join(ib.dirs.locks, 'rec-u.lock');
  ib.withLock('rec-u', () => { chmodSync(join(dir, 'owner'), 0o000); });
  assert.ok(!existsSync(dir), 'the lock was released, not left for the 300 s live-holder rule');
});
await t('graves left by releases of directories with stray files are pruned on release when the persisted stamp (marker mtime) is older than the cadence: one lstat per release, no listing; a missing marker is created without pruning', async () => {
  const ib = new Inbox(path('inbox')); const marker = join(ib.dirs.locks, '.graves-pruned'); const countGraves = () => readdirSync(ib.dirs.locks).filter((x) => /\.stale\.\d+\./.test(x)).length;
  for (let i = 0; i < LOCK_GRAVE_MAX + 8; i++) mkdirSync(join(ib.dirs.locks, `x${i}.lock.stale.${5000 + i}.abcdef12`));
  ib.withLock('rec-v', () => {}); assert.ok(existsSync(marker), 'the marker is created'); assert.ok(countGraves() > LOCK_GRAVE_MAX, 'first release only stamps (no listing)');
  let listed = 0; const realReaddir = fs.readdirSync; fs.readdirSync = function (...a) { listed++; return realReaddir.apply(fs, a); }; syncBuiltinESMExports();
  try { ib.withLock('rec-v', () => {}); } finally { fs.readdirSync = realReaddir; syncBuiltinESMExports(); }
  assert.equal(listed, 0, 'a release inside the cadence does not list the locks directory');
  const old = new Date(Date.now() - 3600e3); utimesSync(marker, old, old);   // a short-lived process, an hour after the last prune: the stamp is shared
  ib.withLock('rec-v', () => {}); assert.ok(countGraves() <= LOCK_GRAVE_MAX, 'pruned on release once the stamp is old');
  assert.ok(Date.now() - lstatSync(marker).mtimeMs < 60000, 'the stamp was renewed');
});

await t('failed initialization cleanup is rename-then-verify: a contender that reclaimed and initialized the lock AFTER our identity check but before the unlink keeps its owner file (Inbox.withLock and the guard)', async () => {
  const ib = new Inbox(path('inbox')); const dir = join(ib.dirs.locks, 'rec-d.lock');
  _setLockFaultsForTest({
    write: () => { throw err('EIO'); },   // our owner write fails: an empty owner file of ours is left behind
    beforeRename: once((p, kind) => { if (kind === 'stale' && p === join(dir, 'owner')) swapDir(dir, 'contender'); }),   // cleanup is paused at its move; the contender reclaims and initializes meanwhile
  });
  assert.throws(() => ib.withLock('rec-d', () => {}), /EIO/); assert.equal(ownerOf(dir), 'contender', 'the contender\'s owner file and directory survive our cleanup');
  const g = path('guard');
  _setLockFaultsForTest({ write: () => { throw err('EIO'); }, beforeRename: once((p, kind) => { if (kind === 'stale' && p === join(g, 'owner')) swapDir(g, 'contender'); }) });
  assert.equal(acquireStealGuard(g), null); assert.equal(ownerOf(g), 'contender');
});

await t('a directory that already holds OUR token is ours: a remover that moved it aside while we looked and put it back never makes us wait on our own lock', async () => {
  const ib = new Inbox(path('inbox')); const dir = join(ib.dirs.locks, 'rec-s.lock'); const aside = `${dir}.moved`; let ran = false; let armed = false;
  _setLockFaultsForTest({ write: (fd, data) => { fs.writeSync(fd, data); renameSync(dir, aside); armed = true; } });   // our post-write check lands while the remover has the directory aside
  const realMkdir = fs.mkdirSync;
  fs.mkdirSync = function (p, ...a) { if (armed && p === dir) { armed = false; renameSync(aside, dir); } return realMkdir.call(fs, p, ...a); };   // put back just before our retry
  syncBuiltinESMExports();
  try { ib.withLock('rec-s', () => { ran = true; }, { timeoutMs: 1500 }); } finally { fs.mkdirSync = realMkdir; syncBuiltinESMExports(); }
  assert.equal(ran, true, 'no 300 s wait on our own token');
});
await t('init-failure cleanup and release never MOVE a successor\'s owner file: the check comes first (a file that is briefly aside would read as an ownerless lock)', async () => {
  const ib = new Inbox(path('inbox')); const dir = join(ib.dirs.locks, 'rec-t.lock'); let renames = 0;
  _setLockFaultsForTest({ write: () => { swapDir(dir, 'successor'); throw err('EIO'); }, beforeRename: () => { renames++; } });
  assert.throws(() => ib.withLock('rec-t', () => {}), /EIO/); assert.equal(renames, 0, 'cleanup: nothing moved'); assert.equal(ownerOf(dir), 'successor');
  const dir2 = join(ib.dirs.locks, 'rec-t2.lock'); _setLockFaultsForTest({ beforeRename: () => { renames++; } });
  ib.withLock('rec-t2', () => { swapDir(dir2, 'successor2'); renames = 0; }); assert.equal(renames, 0, 'release: nothing moved'); assert.equal(ownerOf(dir2), 'successor2');
});
await t('the owner file\'s temporary copy is a SIBLING of the lock directory, never inside it (a crash must not make the directory unremovable)', async () => {
  const dir = path('lockdir'); mkdirSync(dir); writeFileSync(join(dir, 'owner'), 'x'); const st = lstatSync(join(dir, 'owner')); const targets = [];
  const realRename = fs.renameSync; fs.renameSync = function (a, b) { targets.push(b); return realRename.call(fs, a, b); }; syncBuiltinESMExports();
  try { core.dropOwnerFile(dir, st); } finally { fs.renameSync = realRename; syncBuiltinESMExports(); }
  assert.equal(targets.length, 1); assert.ok(targets[0].startsWith(`${dir}.stale.`) && !targets[0].startsWith(`${dir}/`), `grave ${targets[0]} is next to the directory`); assert.ok(!existsSync(dir), 'the directory could be removed');
});

const SAME_INODE = { identity: () => ({ dev: 0, ino: 0 }) };   // every entry looks like the same inode: inode reuse
await t('inode reuse: a successor\'s COMPLETE owner file on the inode our failed file freed is never moved or deleted (Inbox.withLock init failure and the steal guard)', async () => {
  const ib = new Inbox(path('inbox')); const dir = join(ib.dirs.locks, 'rec-i.lock'); let renames = 0;
  _setLockFaultsForTest({ ...SAME_INODE, beforeRename: () => { renames++; }, write: () => { swapDir(dir, 'successor'); throw err('EIO'); } });   // our write fails; the successor already holds the lock on our freed inode
  assert.throws(() => ib.withLock('rec-i', () => {}), /EIO/); assert.equal(ownerOf(dir), 'successor', 'successor\'s owner file survives'); assert.equal(renames, 0, 'not even moved');
  const g = path('guard'); renames = 0;
  _setLockFaultsForTest({ ...SAME_INODE, beforeRename: () => { renames++; }, write: () => { swapDir(g, 'successor'); throw err('EIO'); } });
  assert.equal(acquireStealGuard(g), null); assert.equal(ownerOf(g), 'successor'); assert.equal(renames, 0);
});
await t('inode reuse between the check and the move: the moved copy is a complete record with another token: put back, not deleted', async () => {
  const dir = path('lockdir'); mkdirSync(dir); writeFileSync(join(dir, 'owner'), ''); const created = lstatSync(join(dir, 'owner'));   // our failed (empty) owner file
  _setLockFaultsForTest({ ...SAME_INODE, beforeRename: once((p) => { writeFileSync(p, JSON.stringify({ ...identityRecord(), token: 'successor' })); }) });   // a successor's record lands on the path before the move
  core.dropOwnerFile(dir, created, 'ours'); assert.equal(ownerOf(dir), 'successor', 'put back after the verification on the moved copy');
});
await t('inode reuse: an observed OWNERLESS guard is not reclaimed when the moved copy already holds a token', async () => {
  const old = _setGuardTimingForTest({ minAgeMs: 0, observeMs: 0 });
  try {
    const g = path('guard'); mkdirSync(g); assert.equal(acquireStealGuard(g), null);   // ownerless: first sight starts the observation
    _setLockFaultsForTest({ ...SAME_INODE, beforeRename: once((p) => { writeFileSync(join(p, 'owner'), JSON.stringify({ ...identityRecord(), token: 'new-holder' })); }) });   // a fresh guard on the reused inode already holds a token
    await new Promise((r) => setTimeout(r, 5)); assert.equal(acquireStealGuard(g), null); assert.equal(ownerOf(g), 'new-holder', 'the new holder\'s guard survived the reclaim');
  } finally { _setGuardTimingForTest({ minAgeMs: old.minAgeMs, observeMs: old.observeMs }); }
});
await t('the prune marker is never followed through a symlink, and a future mtime counts as stale', async () => {
  const ib = new Inbox(path('inbox')); const marker = join(ib.dirs.locks, '.graves-pruned'); const target = path('victim'); writeFileSync(target, 'keep');
  fs.symlinkSync(target, marker); ib.withLock('rec-m', () => {}); assert.equal(readFileSync(target, 'utf-8'), 'keep'); assert.ok(lstatSync(marker).isSymbolicLink(), 'the symlink was neither followed nor replaced');
  rmSync(marker); writeFileSync(marker, ''); const future = new Date(Date.now() + 3600e3); utimesSync(marker, future, future);
  for (let i = 0; i < LOCK_GRAVE_MAX + 8; i++) mkdirSync(join(ib.dirs.locks, `z${i}.lock.stale.${7000 + i}.abcdef12`));
  ib.withLock('rec-m', () => {}); assert.ok(readdirSync(ib.dirs.locks).filter((x) => /\.stale\.\d+\./.test(x)).length <= LOCK_GRAVE_MAX, 'a future stamp does not disable pruning');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
