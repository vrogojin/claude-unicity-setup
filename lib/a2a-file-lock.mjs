// a2a-file-lock.mjs — cross-process lock for a critical section that AWAITS (Inbox.withLock in a2a-inbox.mjs is synchronous and blocks the event loop).
//
// One O_EXCL file (never mkdir: uutils mkdir is not exclusive), built on a2a-lock-core.mjs (docs/a2a-concurrency-audit.md): the owner record is the shared
// identity record plus a random token; the staleness rules, the steal guard and the ownership-safe removal (takeAside) are the shared ones.
//  * A same-local owner whose process is GONE (dead, zombie, reused pid) is stale at once; any other owner (live, other host/namespace/boot) only after `staleMs`
//    of MONOTONIC observation of an unchanged lock. A wall clock is never evidence. A lock with no string token (empty, unparsable, JSON without one) is
//    ownerless: stale after `ownerlessMs` of observation.
//  * Stealing is serialized by the shared steal guard and re-verified under it (same token, inode and mtime: no heartbeat since the verdict); the removal itself
//    verifies the token on the entry it actually moved (takeAside), so a stealer suspended between its check and the rename cannot remove a successor's lock.
//    Release is the same ownership-safe removal.
//  * FENCE: the holder refreshes the lock's mtime (heartbeat). A heartbeat that fails, finds the lock gone or not ours, or fires `staleMs` or more after the
//    previous one (the process was suspended: it may have been taken over) marks the lock LOST for good. assertHeld() throws once lost; held() is the boolean.
//    Callers re-verify immediately before every irreversible step.
//  * Every wait is bounded by `waitMs` and yields to the event loop; durations must be finite and within [MIN, MAX_LOCK_MS].
import { openSync, writeSync, fsyncSync, closeSync, fstatSync, lstatSync, unlinkSync, utimesSync, constants as FS } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { sameLocal, pidGone, identityRecord, readOwnerFile, tokenOf, observeUnchanged, takeAside, acquireStealGuard, releaseStealGuard } from './a2a-lock-core.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const MAX_LOCK_MS = 24 * 3600 * 1000;      // upper bound for every duration
export const MIN_STALE_MS = 100;                    // a holder must be allowed a few heartbeats; staleMs 0 would fence every holder at once
export const MIN_OWNERLESS_MS = 50;                 // an owner-less file may be a holder between create and its owner write
const BEAT_MAX_MS = 60000;                          // heartbeat period cap (also keeps the timer far below the 2^31 ms setInterval limit)
const inRange = (v, lo) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= MAX_LOCK_MS;
export const lockMsOk = (v) => inRange(v, 0);
export const staleMsOk = (v) => inRange(v, MIN_STALE_MS);
const owns = (path, token) => readOwnerFile(path)?.token === token;
function unlinkIf(path, ino) { try { if (lstatSync(path).ino === ino) unlinkSync(path); } catch {} }

// -> {ino} | null (EEXIST) | {error}. A failure after the O_EXCL create removes the file we made (verified by inode) before returning.
function create(path, token, write) {
  let fd; try { fd = openSync(path, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600); } catch (e) { return e && e.code === 'EEXIST' ? null : { error: `thread_lock_error:${(e && e.code) || 'open'}` }; }
  let ino; try { ino = fstatSync(fd).ino; write(fd, JSON.stringify({ ...identityRecord(), token, at: Date.now() })); fsyncSync(fd); }
  catch (e) { try { closeSync(fd); } catch {} if (ino !== undefined) unlinkIf(path, ino); return { error: `thread_lock_error:${(e && e.code) || 'write'}` }; }
  closeSync(fd); return { ino };
}

// Is the lock stale? -> a verdict {token, ino, mtimeMs} (token '' = ownerless incarnation), null when not stale or gone, or {notFile:true} for a non-file obstruction
function judge(path, staleMs, ownerlessMs) {
  let st; try { st = lstatSync(path); } catch { return null; }
  if (!st.isFile()) return { notFile: true };
  const o = readOwnerFile(path); const token = tokenOf(o); const verdict = { token, ino: st.ino, mtimeMs: st.mtimeMs };
  if (!token) return observeUnchanged(path, `o:${st.dev}:${st.ino}:${st.mtimeMs}`) > ownerlessMs ? verdict : null;
  const watched = observeUnchanged(path, `t:${token}:${st.mtimeMs}`);
  return (sameLocal(o) && pidGone(o.pid, o.st)) || watched > staleMs ? verdict : null;
}

// The ownership-safe removal of a file lock: move it aside, keep the grave only if it is the very entry `verdict` describes (token, and inode when given).
function removeLockFile(path, accept) {
  const grave = takeAside(path, 'stale', (g) => { const st = lstatSync(g); return st.isFile() && accept(st, tokenOf(readOwnerFile(g))); });
  if (!grave) return false;
  try { unlinkSync(grave); } catch { /* gone */ }
  return true;
}

// Serialized steal of the lock judged stale. Synchronous (no await between the guard, the re-check and the removal).
export function steal(path, verdict) {
  const guard = `${path}.steal`; const handle = acquireStealGuard(guard); if (!handle) return false;
  try {
    let st; try { st = lstatSync(path); } catch { return false; }
    if (!st.isFile() || st.ino !== verdict.ino || st.mtimeMs !== verdict.mtimeMs || tokenOf(readOwnerFile(path)) !== verdict.token) return false;   // changed since the verdict (a heartbeat, a new holder)
    return removeLockFile(path, (gst, token) => gst.ino === verdict.ino && token === verdict.token);
  } finally { releaseStealGuard(guard, handle); }
}

// acquireFileLock(path, {waitMs, staleMs, ownerlessMs, write}) -> {ok:true, token, held(), assertHeld(), release()} | {ok:false, error, busy?}
export async function acquireFileLock(path, { waitMs = 30000, staleMs = 120000, ownerlessMs = 2000, write = writeSync } = {}) {
  if (!lockMsOk(waitMs) || !staleMsOk(staleMs) || !inRange(ownerlessMs, MIN_OWNERLESS_MS)) return { ok: false, error: `thread_lock_error:invalid_duration (waitMs 0..${MAX_LOCK_MS}, staleMs ${MIN_STALE_MS}..${MAX_LOCK_MS}, ownerlessMs ${MIN_OWNERLESS_MS}..${MAX_LOCK_MS}; all finite)` };
  const token = randomBytes(8).toString('hex'); const deadline = performance.now() + waitMs;
  for (;;) {
    const got = create(path, token, write);
    if (got && got.error) return { ok: false, error: got.error };
    if (got) {
      let lost = false; let lastBeat = performance.now(); const ino = got.ino;
      const beat = setInterval(() => {
        try {
          if (lost) return;
          if (performance.now() - lastBeat >= staleMs || !owns(path, token)) { lost = true; return; }   // suspended past staleMs, or taken over
          const n = new Date(); utimesSync(path, n, n); lastBeat = performance.now();
        } catch { lost = true; }   // a heartbeat that cannot be written means peers will judge us stale: fenced
      }, Math.min(BEAT_MAX_MS, Math.max(50, Math.floor(staleMs / 4)))); beat.unref();
      const held = () => !lost && performance.now() - lastBeat < staleMs && owns(path, token);
      const assertHeld = () => { if (!held()) { lost = true; throw Object.assign(new Error('thread_lock_lost'), { code: 'LOCK_LOST' }); } };
      return { ok: true, token, held, assertHeld, release: () => { clearInterval(beat); removeLockFile(path, (st, tok) => st.ino === ino && tok === token); } };
    }
    const judged = judge(path, staleMs, ownerlessMs);
    if (judged && judged.notFile) return { ok: false, error: 'thread_lock_error:lock_path_is_not_a_file (nothing sent; message stays queued)' };
    if (judged) steal(path, judged);
    if (performance.now() >= deadline) { const o = readOwnerFile(path); return { ok: false, busy: true, error: `thread_busy_locked_by_another_submitter (pid ${Number.isInteger(o?.pid) ? o.pid : '?'}; nothing sent; message stays queued)` }; }
    await sleep(20 + Math.floor(Math.random() * 30));
  }
}
