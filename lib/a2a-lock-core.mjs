// a2a-lock-core.mjs — the lock primitives of Inbox.withLock (a2a-inbox.mjs), extracted so other locks can share them: process identity (boot id, pid namespace,
// process start time, is-the-owner-gone), the lock-directory machinery (lstat gates, graves, leftover reports, monotonic observation of an unchanged lock) and
// the steal guard that serializes stealing (acquireStealGuard / releaseStealGuard). Rules: docs/a2a-concurrency-audit.md. a2a-inbox.mjs re-exports the names
// other modules and tests import from it.
import { mkdirSync, openSync, closeSync, writeSync, fsyncSync, fstatSync, unlinkSync, renameSync, linkSync, futimesSync, readFileSync, readlinkSync, readdirSync, lstatSync, rmdirSync, constants as FS } from 'node:fs';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';

// LOCK DIRECTORY REMOVAL: never recursive, and never THROUGH a symlink. Before anything descends into a lock directory, a
// grave or a steal guard, it is lstat()ed: it must be a REAL directory (not a symlink) owned by our uid. A symlink or other non-directory at that path is never a lock
// (withLock only ever mkdir's real directories): only the entry ITSELF is unlinked (unlink never follows a symlink and never removes a directory), never its target,
// and it is reported. A foreign-owned directory is never descended into (reported, left). A real lock directory holds exactly one file, `owner` (written by withLock
// with O_EXCL); it is removed by unlinking THAT file and then rmdir of the (now empty) directory. Anything else inside makes rmdir fail with ENOTEMPTY: the directory
// is LEFT and reported once. An ownerless lock dir is reclaimed by the serialized steal path (renamed to a `.stale.*` grave), and a stale steal guard that cannot be
// rmdir'ed (a stray file inside) is renamed aside to a `.steal.grave.*` grave (reclaimGuard: identity re-checked in the same step as the rename, minimum age 30 s, grave
// verified afterwards), so such a leftover does not block the lock. A FOREIGN-owned lock directory or guard is never read, renamed or removed. Graves keep their contents for the
// operator; when there are more than LOCK_GRAVE_MAX, the oldest EMPTY ones are removed (rmdir only). The one leftover that DOES block: an entry at the lock path that
// cannot be unlinked/renamed at all (permissions, immutable flag) - reported, and the waiter times out with that report.
// THREAT MODEL: static planting only. A same-user process that swaps the path between the lstat and the unlink is out of scope (docs/a2a-identity-model.md).
const lockLeftovers = new Map(); export const lockLeftoverReports = () => [...lockLeftovers.values()];   // [{ path, code, at }] newest last (worker/bridge status)
export const LOCK_GRAVE_MAX = 32; const GRAVE_MAX_AGE_MS = 24 * 3600 * 1000;   // beyond the count bound, a grave older than this is emptied of its owner file as well
// graves of a lock (`<lock>.stale.<pid>.<hex>`) and of its steal guard (`<lock>.steal.grave.<pid>.<hex>`), whether the lock is a directory or a file
const GRAVE_RE = /\.(?:stale|steal\.grave)\.\d+\.[0-9a-f]{8,16}$/;
// Each report keeps its FIRST time (`firstAt`) next to the latest (`at`), so a2a-doctor can tell a lock that has been blocked by a foreign-owned
// directory for minutes from a momentary one; `uid` = the owning uid of a foreign directory (from lstat only).
// A `foreign_owner` report is keyed by the obstruction's INCARNATION (path, dev, ino, uid): a foreign directory that is released and replaced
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
    : /_parked$/.test(code) ? 'a stale steal guard holding other entries was renamed aside to a grave (contents kept for the operator)'
      : code === 'lock_restored' ? 'a lock that replaced the one judged stale was moved aside by mistake and put back (nothing else touched)'
        : code === 'lock_misparked' ? 'a lock that replaced the one judged stale was moved aside and could NOT be put back: kept in this grave for the operator (its holder lost the lock)'
          : code === 'lock_displaced' ? 'a lock that replaced the one judged stale was moved aside and the path was taken meanwhile: its holder lost the lock'
      : 'not removed; left for the operator (nothing outside it was touched)';
  try { process.stderr.write(`[a2a] lock path ${path} (${code}): ${what}\n`); } catch { /* no stderr */ }
}
// the owning uid of a path (lstat only), or null
const uidOf = (p) => lstatOrNull(p)?.uid ?? null;
// the obstruction is gone (the path is free or a directory of ours): its foreign_owner report ends here
export function clearForeignLockReport(path) { if (!lockLeftovers.size) return; for (const [k, v] of lockLeftovers) if (v.path === path && v.code === 'foreign_owner') lockLeftovers.delete(k); }
// report a foreign-owned directory at a lock path with its incarnation (dev:ino) and owning uid (lstat only: never read or descended into)
function reportForeign(p) { let st = null; try { st = lstatSync(p); } catch { /* vanished: reported without an incarnation */ } reportLockLeftover(p, 'foreign_owner', st ? st.uid : null, st ? `${st.dev}:${st.ino}` : null); }
let lockUidOverride; // test seam: simulate another uid's directories without root
export function _setLockUidForTest(u) { const o = lockUidOverride; lockUidOverride = u; return o; }
const lockUid = () => (lockUidOverride !== undefined ? lockUidOverride : typeof process.getuid === 'function' ? process.getuid() : null);
// A steal guard is reclaimed only when its AGE is at least GUARD_MIN_AGE_MS (a freshly created live guard is never touched)
// AND it has been observed unchanged for GUARD_OBSERVE_MS of our monotonic time. AGE = max(wall age, monotonic observation): the wall age is clamped at 0 (an mtime in
// the FUTURE - clock skew, a backward clock step - counts as "now", it never extends the block), and the monotonic observation of the same incarnation (kept across
// withLock calls, so short-lived callers accumulate it) is itself a lower bound on the guard's real age. Total block of a dead stealer's guard: at most
// max(GUARD_MIN_AGE_MS, GUARD_OBSERVE_MS) of observation by one process (30 s; well under the 5-minute cap). A guard whose recorded same-host owner process is gone
// needs no age. Test seam: _setGuardTimingForTest.
let GUARD_MIN_AGE_MS = 30000; let GUARD_OBSERVE_MS = 5000;
export function _setGuardTimingForTest({ minAgeMs, observeMs } = {}) { const o = { minAgeMs: GUARD_MIN_AGE_MS, observeMs: GUARD_OBSERVE_MS }; if (minAgeMs !== undefined) GUARD_MIN_AGE_MS = minAgeMs; if (observeMs !== undefined) GUARD_OBSERVE_MS = observeMs; return o; }
const guardAgeOk = (mtimeMs, observedMs) => Math.max(Math.max(0, Date.now() - mtimeMs), observedMs) >= GUARD_MIN_AGE_MS;
// An incarnation of a filesystem entry: dev + ino. The birth time is deliberately NOT part of it: where statx is unavailable (kernels < 4.11, a seccomp profile that
// blocks it) Node reports the CTIME as the birth time, and ctime changes on every write and rename, so a birth-time comparison would reject an entry that is ours. Inode
// numbers are reused at once on ext4/tmpfs, which is why ownership of a lock is proven by the random TOKEN in its owner record wherever that is possible (ownedByToken);
// dev+ino only narrows the cases where no readable record exists (an unreadable or partial owner file, an ownerless incarnation).
export const identityOf = (st) => (faults.identity ? faults.identity(st) : { dev: st.dev, ino: st.ino });
const sameIdentity = (st, id) => { if (!st || !id) return false; const x = identityOf(st); return x.dev === id.dev && x.ino === id.ino; };
// Reclaim a STALE steal guard: cheap pre-checks, then the OWNERSHIP check happens on what the rename actually moved (takeAside): the grave must be the observed
// incarnation (dev, ino) and, when an owner token was observed, still hold that token. -> true if the observed guard was removed or parked
function reclaimGuard(guard, obs) {
  let pre; try { pre = lstatSync(guard); } catch { return false; }
  const u = lockUid();
  if (pre.isSymbolicLink() || !pre.isDirectory() || (u != null && pre.uid !== u)) return false;
  if (!sameIdentity(pre, obs) || pre.mtimeMs !== obs.mtimeMs) return false;
  if (!obs.dead && !guardAgeOk(pre.mtimeMs, obs.observedMs || 0)) return false;
  const grave = takeAside(guard, 'grave', (g) => sameIdentity(lstatOrNull(g), obs) && tokenOf(readOwnerFile(join(g, 'owner'))) === (obs.token ?? ''));   // the observed token, or still NO owner record: inode numbers are reused, identity alone is not proof
  if (!grave) return false;
  if (!removeLockDir(grave)) reportLockLeftover(guard, 'stale_guard_parked');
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
  if (k === 'dir' || k === 'absent') clearForeignLockReport(d);   // never on 'error' (state unknown)
  if (k === 'dir') return null;
  if (k === 'absent') return true;
  if (k === 'other') return unlinkNonDir(d);
  if (k === 'foreign') reportForeign(d); else reportLockLeftover(d, 'lstat_failed'); return false;
}
// rmdir of a lock/guard directory after the lstat gate: -> true when it is gone
function removeEmptyDir(d) {
  const g = lockGate(d); if (g !== null) return g;
  try { rmdirSync(d); return true; } catch (e) { if (e.code === 'ENOENT') return true; reportLockLeftover(d, e.code || 'error'); return false; }
}
// remove a lock/guard directory that holds at most its owner file (never recursive, never through a symlink): -> true when it is gone
function removeLockDir(d) {
  const g = lockGate(d); if (g !== null) return g;   // a symlink is never descended into: its target's `owner` is not ours
  try { unlinkSync(join(d, 'owner')); } catch (e) { if (e.code !== 'ENOENT') { reportLockLeftover(d, `owner_${e.code || 'error'}`); return false; } }
  return removeEmptyDir(d);
}
// bounded graves: when the locks directory holds more than LOCK_GRAVE_MAX graves, the oldest EMPTY ones are removed; a non-empty one only when older than GRAVE_MAX_AGE_MS and holding nothing but its owner file
function pruneLockGraves(locksDir) {
  let names; try { names = readdirSync(locksDir).filter((n) => GRAVE_RE.test(n)); } catch { return; }
  if (names.length <= LOCK_GRAVE_MAX) return;
  const aged = []; for (const n of names) { try { const st = lstatSync(join(locksDir, n)); aged.push([st.mtimeMs, n]); } catch { /* gone */ } }
  aged.sort((a, b) => a[0] - b[0]); let count = aged.length;
  for (const [mtime, n] of aged) {
    if (count <= LOCK_GRAVE_MAX) break;
    const p = join(locksDir, n); const k = lockKind(p);
    const old = Date.now() - mtime > GRAVE_MAX_AGE_MS;
    if (k === 'dir') { try { rmdirSync(p); count--; } catch { if (old && removeLockDir(p)) count--; /* else: holds leftovers, kept for the operator */ } }   // an old grave holding only its owner file is emptied
    else if (k === 'other') { const gst = lstatOrNull(p); if (gst && gst.isFile()) { try { unlinkSync(p); count--; } catch { /* kept */ } } else if (unlinkNonDir(p)) count--; }   // a file grave is removed quietly
    else if (k === 'absent') count--;
  }
  if (count > LOCK_GRAVE_MAX) reportLockLeftover(locksDir, 'lock_graves_with_contents');
}
// Test seam (deterministic fault injection): `beforeRename(path, kind)` runs immediately before every ownership-affecting rename, so a test can play "another
// process took over between the caller's check and the rename"; `afterMkdir(guard)` runs between the guard's mkdir and its owner file (a suspended initializer); `write` replaces
// the write primitive of a lock/guard owner record (lockWriteIo); `link` replaces link() when a displaced file is put back; `beforeRestore(path)` runs between the
// "path is free" check and the rename that puts a displaced directory back; `graveName(path, kind, attempt)` chooses grave names; `identity(stat)` replaces identityOf (a constant makes every entry look like the same
// inode: inode reuse).
const faults = {};
export function _setLockFaultsForTest(f = {}) { const old = { ...faults }; for (const k of Object.keys(faults)) delete faults[k]; Object.assign(faults, f); return old; }
const lstatOrNull = (p) => { try { return lstatSync(p); } catch { return null; } };

// OWNERSHIP-SAFE removal. Checking an owner and then unlinking/renaming the path is a race: the checker can be suspended after the check, the entry replaced by a
// successor, and the resumed checker then removes the SUCCESSOR's. So the entry is first moved with ONE atomic rename to a randomly named grave (8 random bytes; the name is checked
// to be absent first, which makes a collision unlikely but is not an atomic reservation), and only then asked (accept(grave)) whether it is what the caller meant to move. Accepted -> the grave path (the caller removes it). Not accepted -> it is put
// back: a file with link() (EEXIST = the path is occupied: the grave is dropped; any other failure: the grave is KEPT and reported; never a rename, which would replace a file a contender initialized meanwhile), a
// directory with rename() only when lstat says ENOENT (the free() check is belt and braces: rename onto an existing populated directory fails by itself, onto an empty one
// it succeeds, and Inbox.withLock's EEXIST retry covers that). The file branch (link put-back) has no production user in this change: it is the primitive a2a-file-lock.mjs (#95) uses, exercised by tests here. LIMITS: between the rename and the put-back the path is vacant, so a third process can take it; a directory put
// back can replace a contender's EMPTY directory (its owner create then fails with EEXIST and it retries); and no generic filesystem lock can fence a holder that was
// displaced - see docs/a2a-concurrency-audit.md.
export function takeAside(path, kind, accept, { prune = true, graveBase = path } = {}) {
  if (faults.beforeRename) faults.beforeRename(path, kind);
  let grave = null;
  for (let i = 0; i < 8 && !grave; i++) { const c = faults.graveName ? faults.graveName(path, kind, i) : `${graveBase}.${kind}.${process.pid}.${randomBytes(8).toString('hex')}`; if (!lstatOrNull(c)) grave = c; }   // the name is reserved first: rename() would silently replace an existing file
  if (!grave) return null;
  try { renameSync(path, grave); } catch { return null; }
  let ok = false; try { ok = accept(grave) === true; } catch { ok = false; }
  if (ok) { if (prune) pruneLockGraves(dirname(path)); return grave; }
  const st = lstatOrNull(grave); if (!st) return null;
  const free = () => { try { lstatSync(path); return false; } catch (e) { return !!e && e.code === 'ENOENT'; } };   // only a positive ENOENT is "free"
  if (st.isDirectory()) {
    if (free()) { if (faults.beforeRestore) faults.beforeRestore(path); try { renameSync(grave, path); reportLockLeftover(path, 'lock_restored'); return null; } catch { /* taken meanwhile */ } }
    reportLockLeftover(grave, 'lock_misparked'); return null;
  }
  try { (faults.link || linkSync)(grave, path); } catch (e) {
    if (e && e.code === 'EEXIST') { reportLockLeftover(path, 'lock_displaced'); try { unlinkSync(grave); } catch { /* gone */ } return null; }   // the path is occupied by a newer holder: the grave is dead weight
    // ENOSPC, EMLINK, EPERM, a filesystem without hard links...: KEEP the grave and report. There is deliberately no rename fallback: rename() REPLACES an existing file, so a
    // contender that created and initialized the lock file between a free() check and the rename would lose its lock to the displaced one.
    reportLockLeftover(grave, 'lock_misparked'); return null;
  }
  try { unlinkSync(grave); } catch { /* gone */ }
  return null;
}
// remove the stale lock DIRECTORY `dir` of Inbox.withLock: `expect` = {token} (the owner judged stale) or {id} (identityOf of the ownerless incarnation that was watched).
// -> true if that very lock was removed
export function removeStaleLock(dir, expect) {
  const grave = takeAside(dir, 'stale', (g) => {
    const st = lstatOrNull(g); if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
    if (expect.token !== undefined) return tokenOf(readOwnerFile(join(g, 'owner'))) === expect.token;
    return tokenOf(readOwnerFile(join(g, 'owner'))) === '' && sameIdentity(st, expect.id);   // still ownerless, still the incarnation we watched (no mtime assumption)
  });
  if (!grave) return false;
  removeLockDir(grave);   // lstat-checks the grave before descending
  return true;
}
// create `path` exclusively, write and fsync it (`io` overrides the primitives and reports the created file's stat: `created`)
export function writeFileDurable(path, data, mode = 0o600, io = {}) {
  const fd = openSync(path, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, mode);
  try { if (io.created) io.created(fstatSync(fd)); (io.write || writeSync)(fd, data); (io.fsync || fsyncSync)(fd); } finally { closeSync(fd); }
}
// The ONE owner-record reader: the parsed object, or null when absent / unreadable / not a JSON object. tokenOf is the ONE classification of its token: a string,
// or '' (ownerless) - an owner record without a string token is an ownerless lock everywhere.
export function readOwnerFile(path) { try { const o = JSON.parse(readFileSync(path, 'utf-8')); return o && typeof o === 'object' && !Array.isArray(o) ? o : null; } catch { return null; } }
export const tokenOf = (o) => (o && typeof o.token === 'string' ? o.token : '');
// The ONE process-identity record every lock/lease/guard owner file carries (the caller adds its token and its own fields).
export const identityRecord = () => ({ pid: process.pid, host: hostname(), boot: bootId(), pidns: pidNs(), st: selfStart() });

// The ONE monotonic observation: how long (monotonic ms) this process has watched `key` sit unchanged on `path`. A different key restarts the clock. Kept across
// calls, so short-lived callers accumulate it.
const lockWatch = new Map(); const LOCKWATCH_MAX = 256;
export function observeUnchanged(path, key) {
  const seen = lockWatch.get(path);
  if (!seen || seen.key !== key) { if (lockWatch.size >= LOCKWATCH_MAX) lockWatch.delete(lockWatch.keys().next().value); lockWatch.set(path, { key, mono: performance.now() }); return 0; }
  return performance.now() - seen.mono;
}
// the lock at `path` changed hands or was released: its observation clock restarts
export function forgetObservation(path) { lockWatch.delete(path); }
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
// STEAL GUARD: only ONE waiter at a time may remove a lock, and it re-verifies under the guard that the lock still holds the owner it judged stale (a bare
// rename is not compare-and-swap). The guard `<lock>.steal` is a directory holding an `owner` record: the acquirer's own random token plus its process identity.
//  * the identity of OUR guard is the owner file WE created (exclusive create, fstat of the descriptor), never a pathname lookup after mkdir (which cannot tell the
//    directory we made from a replacement that took its place while we were suspended): EEXIST on that create means the directory is not ours and nothing is touched;
//  * release checks the owner token first (a guard that is not ours is left alone), then moves it aside and removes it only if the grave still holds OUR token (or, when
//    our owner file cannot be read, our owner file's identity): a suspended releaser cannot delete a successor's guard;
//  * a guard whose recorded same-host owner process is GONE is reclaimed at once; any other (live owner, another host/namespace, no owner record) after
//    GUARD_MIN_AGE_MS of age AND GUARD_OBSERVE_MS of monotonic observation (so a LIVE guard can be reclaimed by the age branch if its holder stalls that long);
//  * initialization does no fsync (a synchronous disk wait is more exposure to a stall; the record only matters to processes of this boot).
// -> a handle {token, owner} when the caller now holds the guard, else null (held by someone else, an abandoned one was just reclaimed, or initialization failed: the
// caller backs off and retries).
export function acquireStealGuard(guard) {
  try { mkdirSync(guard, { mode: 0o700 }); } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    recoverGuard(guard); return null;
  }
  clearForeignLockReport(guard);
  if (faults.afterMkdir) faults.afterMkdir(guard);
  const token = randomBytes(8).toString('hex'); let created = null;
  try { writeFileDurable(join(guard, 'owner'), JSON.stringify({ ...identityRecord(), token }), 0o600, { write: faults.write, fsync: () => {}, created: (st) => { created = st; } }); }
  catch { dropOwnerFile(guard, created, token); return null; }   // EEXIST / ENOENT: the directory is not (or no longer) the one we made: nothing of ours exists in it
  if (!ownedByToken(guard, token)) return null;   // our owner file was removed between its create and its write: the guard is not ours
  return { token, owner: identityOf(created) };
}
// the owner-record write override of the fault seam (undefined = the real writeSync); Inbox.withLock passes it to writeFileDurable
export const lockWriteIo = () => ({ write: faults.write });
// cleanup after a failed initialization of a lock/guard directory: remove the owner file WE created (by identity) and the directory only if it is now empty.
// Never a recursive removal of a directory we cannot prove is ours.
export function dropOwnerFile(dir, created, token) {
  // check first (a successor's owner file is never even moved), then move the file aside and verify it on the grave; the grave is a SIBLING of the lock directory (a copy left
  // inside it by a crash would make the directory impossible to remove). "Ours" = our file's identity AND not a complete record with ANOTHER token: inode numbers are reused at
  // once, so a successor's owner file can sit on the inode our failed file freed. A file that was moved by mistake is put back with link(), never unlinked.
  const p = join(dir, 'owner');
  const mine = (x) => { const t = tokenOf(readOwnerFile(x)); return !!created && sameIdentity(lstatOrNull(x), identityOf(created)) && (t === '' || t === token); };
  if (mine(p)) { const grave = takeAside(p, 'stale', mine, { prune: false, graveBase: dir }); if (grave) { try { unlinkSync(grave); } catch { /* gone */ } } }
  try { rmdirSync(dir); } catch { /* not empty: someone else's, or leftovers */ }
}
// does the lock/guard directory `dir` still hold OUR owner record? token when it is readable, else (unreadable / partial: EMFILE...) the identity of the owner file we created
// (a residual: with no readable record only dev+ino is left, and inode numbers are reused)
const ownsDir = (dir, token, ownerId) => {
  const p = join(dir, 'owner'); const o = readOwnerFile(p);
  if (o) return tokenOf(o) === token;
  return sameIdentity(lstatOrNull(p), ownerId);
};
// After writing the owner record: does dir/owner hold OUR random token? A holder stalled between its exclusive create and its write has an EMPTY owner file, which reads as
// an ownerless lock; a stealer can remove it (writing file contents does not change the directory's mtime, so the steal re-check passes) and the late write then lands on an
// unlinked descriptor. A file at that path holding our token proves we hold the lock; anything else means retry. (A stall AFTER this check is covered by the complete record.)
export const ownedByToken = (dir, token) => tokenOf(readOwnerFile(join(dir, 'owner'))) === token;
// release OUR steal guard (the handle acquireStealGuard returned): check first, then move aside and re-verify on the grave
export function releaseStealGuard(guard, handle) {
  if (!ownsDir(guard, handle.token, handle.owner)) return;
  const grave = takeAside(guard, 'grave', (g) => ownsDir(g, handle.token, handle.owner));
  if (grave && !removeLockDir(grave)) reportLockLeftover(guard, 'stale_guard_parked');
}
// release a lock directory taken with Inbox.withLock: check ownership (token, or our owner file's identity when it cannot be read), then move it aside and remove it
// only if the grave is still ours. Graves of directories that held stray files are pruned here when the last prune is older than GRAVE_PRUNE_EVERY_MS: the stamp is the mtime
// of a marker file in the locks directory (one lstat per release, no listing; short-lived hook processes share it). A missing marker is created without pruning.
let GRAVE_PRUNE_EVERY_MS = 10 * 60 * 1000;
export function _setGraveCadenceForTest(ms) { const o = GRAVE_PRUNE_EVERY_MS; GRAVE_PRUNE_EVERY_MS = ms; return o; }
export function releaseLockDir(dir, token, ownerId = null) {
  if (!ownsDir(dir, token, ownerId)) return;
  const grave = takeAside(dir, 'stale', (g) => ownsDir(g, token, ownerId), { prune: false });
  if (grave) removeLockDir(grave);
  const stamp = join(dirname(dir), '.graves-pruned'); const st = lstatOrNull(stamp);
  if (st && !st.isFile()) return;   // a symlink or directory at the marker's name is never followed or touched
  const age = st ? Date.now() - st.mtimeMs : Infinity;
  if (st && age >= 0 && age < GRAVE_PRUNE_EVERY_MS) return;   // a negative age (the clock stepped back) counts as stale; concurrent releasers may all prune at once: redundant, not unsafe
  let fd; try { fd = openSync(stamp, FS.O_WRONLY | FS.O_CREAT | FS.O_APPEND | FS.O_NOFOLLOW, 0o600); const n = new Date(); futimesSync(fd, n, n); } catch { return; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* ignore */ } }
  if (st) pruneLockGraves(dirname(dir));
}
function recoverGuard(guard) {
  try {
    const gk = lockKind(guard);
    if (gk === 'dir' || gk === 'absent') clearForeignLockReport(guard);   // only when positively free or ours - never on 'error' / 'other' / 'foreign'
    if (gk === 'other') { unlinkNonDir(guard); return; }
    if (gk === 'foreign') { reportForeign(guard); return; }
    if (gk !== 'dir') return;
    const gs = lstatSync(guard); const o = readOwnerFile(join(guard, 'owner')); const token = tokenOf(o) || undefined;   // undefined = an ownerless guard
    const watched = observeUnchanged(guard, `g:${gs.dev}:${gs.ino}:${gs.mtimeMs}`);
    const obs = { ...identityOf(gs), mtimeMs: gs.mtimeMs, observedMs: watched, token };
    if (token !== undefined && sameLocal(o) && pidGone(o.pid, o.st)) { forgetObservation(guard); reclaimGuard(guard, { ...obs, dead: true }); }
    else if (watched > GUARD_OBSERVE_MS && guardAgeOk(gs.mtimeMs, watched)) { forgetObservation(guard); reclaimGuard(guard, obs); }
  } catch { /* released meanwhile */ }
}

export { reportForeign, lockKind, unlinkNonDir, pruneLockGraves, uidOf };
