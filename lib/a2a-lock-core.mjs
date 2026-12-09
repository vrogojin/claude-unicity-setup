// a2a-lock-core.mjs — the lock primitives shared by Inbox.withLock (a2a-inbox.mjs) and the async file lock (a2a-file-lock.mjs): process identity
// (boot id, pid namespace, process start time, is-the-owner-gone), the lock-directory machinery (lstat gates, graves, leftover reports, monotonic
// observation of an unchanged lock) and the STEAL GUARD that serializes stealing (acquireStealGuard / releaseStealGuard). One implementation, so a fix to
// guard recovery lands everywhere. Rules: docs/a2a-concurrency-audit.md. a2a-inbox.mjs re-exports the names other modules and tests import from it.
import { mkdirSync, openSync, closeSync, writeSync, fsyncSync, unlinkSync, renameSync, readFileSync, readlinkSync, readdirSync, lstatSync, rmdirSync, constants as FS } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

// LOCK DIRECTORY REMOVAL (round 23, item 1; round 25, items 1-2): never recursive, and never THROUGH a symlink. Before anything descends into a lock directory, a
// grave or a steal guard, it is lstat()ed: it must be a REAL directory (not a symlink) owned by our uid. A symlink or other non-directory at that path is never a lock
// (withLock only ever mkdir's real directories): only the entry ITSELF is unlinked (unlink never follows a symlink and never removes a directory), never its target,
// and it is reported. A foreign-owned directory is never descended into (reported, left). A real lock directory holds exactly one file, `owner` (written by withLock
// with O_EXCL); it is removed by unlinking THAT file and then rmdir of the (now empty) directory. Anything else inside makes rmdir fail with ENOTEMPTY: the directory
// is LEFT and reported once. An ownerless lock dir is reclaimed by the serialized steal path (renamed to a `.stale.*` grave), and a stale steal guard that cannot be
// rmdir'ed (a stray file inside) is renamed aside to a `.steal.grave.*` grave (reclaimGuard: identity re-checked in the same step as the rename, minimum age 30 s, grave
// verified afterwards), so such a leftover does not block the lock. A FOREIGN-owned lock directory or guard is never read, renamed or removed (round 26). Graves keep their contents for the
// operator; when there are more than LOCK_GRAVE_MAX, the oldest EMPTY ones are removed (rmdir only). The one leftover that DOES block: an entry at the lock path that
// cannot be unlinked/renamed at all (permissions, immutable flag) - reported, and the waiter times out with that report.
// THREAT MODEL: static planting only. A same-user process that swaps the path between the lstat and the unlink is out of scope (docs/a2a-identity-model.md).
const lockLeftovers = new Map(); export const lockLeftoverReports = () => [...lockLeftovers.values()];   // [{ path, code, at }] newest last (worker/bridge status)
export const LOCK_GRAVE_MAX = 32;
const GRAVE_RE = /\.lock\.(stale|steal\.grave)\.\d+\.[0-9a-f]{8}$/;
// round 27 (item 6a): each report keeps its FIRST time (`firstAt`) next to the latest (`at`), so a2a-doctor can tell a lock that has been blocked by a foreign-owned
// directory for minutes from a momentary one; `uid` = the owning uid of a foreign directory (from lstat only).
// round 28 (item 2): a `foreign_owner` report is keyed by the obstruction's INCARNATION (path, dev, ino, uid): a foreign directory that is released and replaced
// later by another one (new inode or uid) starts a NEW report with its own firstAt (the old one is dropped), and clearForeignLockReport() drops the report as soon as
// the path is seen free / ours again (lock acquired, or no longer foreign) - an old age is never inherited.
function reportLockLeftover(path, code, uid = null, inc = null) {
  const foreign = code === 'foreign_owner';
  const k = foreign ? `${path}|${code}|${inc}|${uid}` : `${path}|${code}`;
  if (foreign) for (const [kk, v] of lockLeftovers) if (kk !== k && v.path === path && v.code === code) lockLeftovers.delete(kk);   // another incarnation: superseded
  const prev = lockLeftovers.get(k); const first = !prev;
  lockLeftovers.delete(k); if (lockLeftovers.size >= 100) lockLeftovers.delete(lockLeftovers.keys().next().value);
  const at = new Date().toISOString();
  lockLeftovers.set(k, { path, code, at, firstAt: prev && prev.firstAt ? prev.firstAt : at, ...(Number.isInteger(uid) ? { uid } : {}) });
  if (!first) return;
  const what = code === 'foreign_owner' ? `a directory owned by another uid${Number.isInteger(uid) ? ` (${uid})` : ''}: its holder was NOT inspected (it may be a live process of that user or a crashed one); never read, renamed or removed here - it blocks this lock until its owner releases it or the operator removes it`
    : /unlinked$/.test(code) ? 'a non-directory at a lock path: the entry itself was unlinked (its target, if a symlink, was not touched)'
    : /parked$/.test(code) ? 'a stale steal guard holding other entries was renamed aside to a grave (contents kept for the operator)'
      : code === 'guard_restored' ? 'a steal guard that replaced the one judged stale was moved by mistake and renamed back (nothing else touched)'
        : code === 'guard_misparked' ? 'a steal guard that replaced the one judged stale was moved and could not be renamed back (the name is taken): left in this grave for the operator'
      : 'not removed; left for the operator (nothing outside it was touched)';
  try { process.stderr.write(`[a2a] lock path ${path} (${code}): ${what}\n`); } catch { /* no stderr */ }
}
const uidOf = (p) => { try { return lstatSync(p).uid; } catch { return null; } };
// the obstruction is gone (the path is free or a directory of ours): its foreign_owner report ends here
export function clearForeignLockReport(path) { if (!lockLeftovers.size) return; for (const [k, v] of lockLeftovers) if (v.path === path && v.code === 'foreign_owner') lockLeftovers.delete(k); }
// report a foreign-owned directory at a lock path with its incarnation (dev:ino) and owning uid (lstat only: never read or descended into)
function reportForeign(p) { let st = null; try { st = lstatSync(p); } catch { /* vanished: reported without an incarnation */ } reportLockLeftover(p, 'foreign_owner', st ? st.uid : null, st ? `${st.dev}:${st.ino}` : null); }
let lockUidOverride; // test seam (round 26, item 4): simulate another uid's directories without root
export function _setLockUidForTest(u) { const o = lockUidOverride; lockUidOverride = u; return o; }
const lockUid = () => (lockUidOverride !== undefined ? lockUidOverride : typeof process.getuid === 'function' ? process.getuid() : null);
// Round 26 (item 2) / round 27 (item 6b): a steal guard is reclaimed only when its AGE is at least GUARD_MIN_AGE_MS (a freshly created live guard is never touched)
// AND it has been observed unchanged for GUARD_OBSERVE_MS of our monotonic time. AGE = max(wall age, monotonic observation): the wall age is clamped at 0 (an mtime in
// the FUTURE - clock skew, a backward clock step - counts as "now", it never extends the block), and the monotonic observation of the same incarnation (lockWatch,
// kept across withLock calls, so short-lived callers accumulate it) is itself a lower bound on the guard's real age. Total block of a dead stealer's guard: at most
// max(GUARD_MIN_AGE_MS, GUARD_OBSERVE_MS) of observation by one process (30 s; well under the 5-minute cap). Test seam: _setGuardTimingForTest.
let GUARD_MIN_AGE_MS = 30000; let GUARD_OBSERVE_MS = 5000;
export function _setGuardTimingForTest({ minAgeMs, observeMs } = {}) { const o = { minAgeMs: GUARD_MIN_AGE_MS, observeMs: GUARD_OBSERVE_MS }; if (minAgeMs !== undefined) GUARD_MIN_AGE_MS = minAgeMs; if (observeMs !== undefined) GUARD_OBSERVE_MS = observeMs; return o; }
const guardAgeOk = (mtimeMs, observedMs) => Math.max(Math.max(0, Date.now() - mtimeMs), observedMs) >= GUARD_MIN_AGE_MS;
// Round 26 (item 2): reclaim a STALE steal guard by parking it aside, serialized against every other contender's reclaim:
//  * the guard is lstat()ed IMMEDIATELY before the rename and must still be the very incarnation (dev, ino, mtime) the caller observed, a real directory of ours,
//    and at least GUARD_MIN_AGE_MS old;
//  * after the rename the GRAVE is lstat()ed: if its (dev, ino) is not the observed one we moved someone else's (live) guard in the window between the lstat and the
//    rename; it is renamed BACK only if the guard name is still free (lstat ENOENT immediately before), else the grave is left and reported (`guard_misparked`);
//  * a parked grave of the observed incarnation is rmdir'ed when empty, else kept for the operator (`stale_guard_parked`).
// RESIDUAL: rename(2) has no no-replace mode for directories in node, so the rename-back is lstat-then-rename (a same-user process racing it is out of scope).
// -> true if the observed guard was removed or parked
function reclaimGuard(guard, obs) {
  let pre; try { pre = lstatSync(guard); } catch { return false; }
  const u = lockUid();
  if (pre.isSymbolicLink() || !pre.isDirectory() || (u != null && pre.uid !== u)) return false;
  if (pre.dev !== obs.dev || pre.ino !== obs.ino || pre.mtimeMs !== obs.mtimeMs) return false;
  if (!obs.dead && !guardAgeOk(pre.mtimeMs, obs.observedMs || 0)) return false;
  const grave = `${guard}.grave.${process.pid}.${randomBytes(4).toString('hex')}`;
  try { renameSync(guard, grave); } catch { return false; }
  let post = null; try { post = lstatSync(grave); } catch { /* vanished */ }
  if (!post || post.dev !== obs.dev || post.ino !== obs.ino || (obs.token !== undefined && ownerTokenOf(join(grave, 'owner')) !== obs.token)) {
    if (!post) return false;
    let free = false; try { lstatSync(guard); } catch (e) { free = e.code === 'ENOENT'; }
    if (free) { try { renameSync(grave, guard); reportLockLeftover(guard, 'guard_restored'); return false; } catch { /* fall through */ } }
    reportLockLeftover(grave, 'guard_misparked'); return false;
  }
  try { unlinkSync(join(grave, 'owner')); } catch { /* none, or already gone */ }
  try { rmdirSync(grave); } catch { reportLockLeftover(guard, 'stale_guard_parked'); }
  pruneLockGraves(dirname(guard));
  return true;
}
// -> 'dir' (a real directory owned by us) | 'absent' | 'foreign' (a real directory, another uid) | 'other' (symlink / file / socket ...) | 'error'
function lockKind(p) {
  let st; try { st = lstatSync(p); } catch (e) { return e.code === 'ENOENT' ? 'absent' : 'error'; }
  if (st.isSymbolicLink() || !st.isDirectory()) return 'other';
  const u = lockUid(); if (u != null && st.uid !== u) return 'foreign';
  return 'dir';
}
// a non-directory at a lock path: unlink ONLY that entry (never its target). -> true if it is gone
function unlinkNonDir(p) {
  try { unlinkSync(p); reportLockLeftover(p, 'not_a_directory_unlinked'); return true; }
  catch (e) { if (e.code === 'ENOENT') return true; reportLockLeftover(p, `not_a_directory_${e.code || 'error'}`); return false; }
}
// -> null to proceed with a real, own directory; otherwise the boolean result for the caller (removed / not removed)
function lockGate(d) {
  const k = lockKind(d);
  if (k === 'dir' || k === 'absent') clearForeignLockReport(d);   // round 29: never on 'error' (state unknown)
  if (k === 'dir') return null;
  if (k === 'absent') return true;
  if (k === 'other') return unlinkNonDir(d);
  if (k === 'foreign') reportForeign(d); else reportLockLeftover(d, 'lstat_failed'); return false;
}
function removeEmptyDir(d) {
  const g = lockGate(d); if (g !== null) return g;
  try { rmdirSync(d); return true; } catch (e) { if (e.code === 'ENOENT') return true; reportLockLeftover(d, e.code || 'error'); return false; }
}
function removeLockDir(d) {
  const g = lockGate(d); if (g !== null) return g;   // a symlink is never descended into: its target's `owner` is not ours
  try { unlinkSync(join(d, 'owner')); } catch (e) { if (e.code !== 'ENOENT') { reportLockLeftover(d, `owner_${e.code || 'error'}`); return false; } }
  return removeEmptyDir(d);
}
// bounded graves: when the locks directory holds more than LOCK_GRAVE_MAX graves, the oldest EMPTY ones are removed (rmdir: a grave with contents is never emptied)
function pruneLockGraves(locksDir) {
  let names; try { names = readdirSync(locksDir).filter((n) => GRAVE_RE.test(n)); } catch { return; }
  if (names.length <= LOCK_GRAVE_MAX) return;
  const aged = []; for (const n of names) { try { const st = lstatSync(join(locksDir, n)); aged.push([st.mtimeMs, n]); } catch { /* gone */ } }
  aged.sort((a, b) => a[0] - b[0]); let count = aged.length;
  for (const [, n] of aged) {
    if (count <= LOCK_GRAVE_MAX) break;
    const p = join(locksDir, n); const k = lockKind(p);
    if (k === 'dir') { try { rmdirSync(p); count--; } catch { /* holds leftovers: kept for the operator */ } }
    else if (k === 'other') { if (unlinkNonDir(p)) count--; } else if (k === 'absent') count--;
  }
  if (count > LOCK_GRAVE_MAX) reportLockLeftover(locksDir, 'lock_graves_with_contents');
}
// rename a lock path aside to a grave (rename never descends and never follows a symlink: the entry itself moves). -> grave path | null
function parkAside(p, kind) {
  const grave = `${p}.${kind}.${process.pid}.${randomBytes(4).toString('hex')}`;
  try { renameSync(p, grave); } catch { return null; }
  pruneLockGraves(dirname(p)); return grave;
}
export function writeFileDurable(path, data, mode = 0o600) {
  const fd = openSync(path, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, mode);
  try { writeSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
}
const lockWatch = new Map();   // lock dir -> {token, mono}: how long (monotonic) this process has watched one owner hold a lock
const LOCKWATCH_MAX = 256;
export function lockWatchSize() { return lockWatch.size; }   // tests
// Boot identity: lock/lease/claim files survive a reboot, and after one a stale owner's pid may belong to an unrelated live process. Records
// carry the boot id of the writer; a record from a DIFFERENT boot is NOT proof of a dead owner by itself: it is judged like a cross-host record (see sameLocal).
// A2A_BOOT_ID_OVERRIDE (tests) wins; an empty override means "unknown". Unknown on either side => behave as before (pid check only).
let _bootId;
export function bootId() {
  if (process.env.A2A_BOOT_ID_OVERRIDE !== undefined) return process.env.A2A_BOOT_ID_OVERRIDE || null;
  if (_bootId !== undefined) return _bootId;
  _bootId = null;
  try { const v = readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim(); if (v) _bootId = v; } catch {}
  if (!_bootId && process.platform === 'darwin') {
    try { const m = /sec\s*=\s*(\d+)/.exec(execFileSync('sysctl', ['-n', 'kern.boottime'], { encoding: 'utf-8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] })); if (m) _bootId = `boot-${m[1]}`; } catch {}
  }
  return _bootId;
}
// true when `rec` (a lock owner / lease / claim record) was written in a different boot than the current one
export function otherBoot(rec) { const mine = bootId(); return !!(mine && rec && typeof rec.boot === 'string' && rec.boot && rec.boot !== mine); }
// PID namespace id (Linux: readlink /proc/self/ns/pid, e.g. `pid:[4026531836]`). Hostname + boot id do not prove a shared PID namespace: two
// containers on one host/boot can both have a pid N with different start times. A2A_PIDNS_OVERRIDE (tests); empty = unknown.
let _pidNs;
export function pidNs() {
  if (process.env.A2A_PIDNS_OVERRIDE !== undefined) return process.env.A2A_PIDNS_OVERRIDE || null;
  if (_pidNs === undefined) { try { _pidNs = readlinkSync('/proc/self/ns/pid') || null; } catch { _pidNs = null; } }
  return _pidNs;
}
// Can THIS process reason about `rec`'s pid? Only when it is the same host, the same pid namespace AND the same boot id (or the boot id is
// unknown on either side). A boot-id difference is NEVER proof of death by itself (a pid namespace id does not prove a shared kernel), so a
// record from another boot, another namespace or another host is judged by the cross-host rule (lock: 30 s wall age + 2 s own observation;
// lease: wall expiry). Old-format records (no pidns) keep the host-only behaviour.
export function sameLocal(rec) {
  if (!rec || rec.host !== hostname() || otherBoot(rec)) return false;
  const theirs = typeof rec.pidns === 'string' && rec.pidns ? rec.pidns : null;
  if (!theirs) return true;
  return theirs === pidNs();
}
export function pidAlive(pid) { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
// Process identity beyond the pid (Linux: /proc/<pid>/stat starttime, clock ticks since boot — clock-free and exact). A lock/lease owner
// records its own (`st`); a contender that reads a DIFFERENT start for that live pid knows the pid was reused by an unrelated process.
// No /proc (macOS): null on both sides => no reuse detection (documented residual; a spawn of `ps` per lock is too costly for hook CLIs).
function procStat(pid) {
  try { const s = readFileSync(`/proc/${pid}/stat`, 'utf-8'); const f = s.slice(s.lastIndexOf(')') + 2).split(' '); return f[19] ? { state: f[0], st: `lx:${f[19]}` } : null; } catch { return null; }
}
let _selfStart;
export function selfStart() { if (_selfStart === undefined) { const p = procStat(process.pid); _selfStart = p ? p.st : null; } return _selfStart; }
// A same-host owner (lock/lease/send claim) whose process no longer runs: dead pid, zombie, or a reused pid (recorded start `st` differs).
export function pidGone(pid, st) {
  if (!Number.isInteger(pid) || pid <= 0 || !pidAlive(pid)) return true;
  const p = procStat(pid);
  if (p && p.state === 'Z') return true;
  return !!(p && typeof st === 'string' && /^lx:\d+$/.test(st) && st !== p.st);
}

// ---------------------------------------------------------------------------------------------
// STEAL GUARD. A lock may be removed by ONE contender at a time, which re-verifies under the guard that the lock still holds the owner it judged stale (a bare rename
// is not compare-and-swap). The guard is a directory `<lock>.steal` holding an `owner` record: the acquirer's own random token and its process identity.
//  * release removes the guard only if the owner token is still OURS (a guard reclaimed from under a stalled stealer is never removed by it);
//  * a guard whose recorded same-host owner process is GONE is reclaimed at once; any other guard (live owner, another host/namespace, no owner record) after
//    GUARD_MIN_AGE_MS of age AND GUARD_OBSERVE_MS of monotonic observation, always through reclaimGuard (identity + owner token re-checked as part of the rename).
// -> a token when the caller now holds the guard, else null (held by someone else, or an abandoned one was just reclaimed: try again after the back-off)
export function acquireStealGuard(guard) {
  const token = randomBytes(8).toString('hex');
  try { mkdirSync(guard, { mode: 0o700 }); } catch (e) { if (e.code !== 'EEXIST') throw e; recoverGuard(guard); return null; }
  clearForeignLockReport(guard);
  try { writeFileDurable(join(guard, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), boot: bootId(), pidns: pidNs(), st: selfStart(), token })); }
  catch (e) { if (e && e.code === 'ENOENT') return null; removeEmptyDir(guard); throw e; }   // ENOENT: the guard was reclaimed between our mkdir and this write: we do not hold it
  return token;
}
export function releaseStealGuard(guard, token) {
  if (ownerTokenOf(join(guard, 'owner')) !== token) return;
  try { unlinkSync(join(guard, 'owner')); } catch { /* gone */ }
  if (!removeEmptyDir(guard) && lockKind(guard) === 'dir') parkAside(guard, 'grave');   // something planted inside: parked, never recursed into
}
const ownerTokenOf = (file) => { try { const o = JSON.parse(readFileSync(file, 'utf-8')); return o && typeof o.token === 'string' ? o.token : null; } catch { return null; } };
function recoverGuard(guard) {
  try {
    const gk = lockKind(guard);
    if (gk === 'dir' || gk === 'absent') clearForeignLockReport(guard);   // only when positively free or ours - never on 'error' / 'other' / 'foreign'
    if (gk === 'other') { unlinkNonDir(guard); return; }
    if (gk === 'foreign') { reportForeign(guard); return; }
    if (gk !== 'dir') return;
    const gs = lstatSync(guard); const inc = `g:${gs.dev}:${gs.ino}:${gs.mtimeMs}`; const seen = lockWatch.get(guard);
    let watched = 0;
    if (!seen || seen.token !== inc) { if (lockWatch.size >= LOCKWATCH_MAX) lockWatch.delete(lockWatch.keys().next().value); lockWatch.set(guard, { token: inc, mono: performance.now() }); }
    else watched = performance.now() - seen.mono;
    let o = null; try { o = JSON.parse(readFileSync(join(guard, 'owner'), 'utf-8')); } catch { /* ownerless: age rules only */ }
    const obs = { dev: gs.dev, ino: gs.ino, mtimeMs: gs.mtimeMs, observedMs: watched };
    if (o && typeof o.token === 'string' && sameLocal(o) && pidGone(o.pid, o.st)) { lockWatch.delete(guard); reclaimGuard(guard, { ...obs, dead: true, token: o.token }); }
    else if (watched > GUARD_OBSERVE_MS && guardAgeOk(gs.mtimeMs, watched)) { lockWatch.delete(guard); reclaimGuard(guard, { ...obs, token: o && typeof o.token === 'string' ? o.token : undefined }); }
  } catch { /* released meanwhile */ }
}

export { reportLockLeftover, reportForeign, lockKind, unlinkNonDir, removeEmptyDir, removeLockDir, parkAside, pruneLockGraves, uidOf, lockWatch, LOCKWATCH_MAX };
