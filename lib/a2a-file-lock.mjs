// a2a-file-lock.mjs — cross-process lock for a critical section that AWAITS (Inbox.withLock in a2a-inbox.mjs is synchronous and blocks the event loop).
//
// One O_EXCL file (never mkdir: uutils mkdir is not exclusive). Rules, shared with Inbox.withLock through a2a-lock-core.mjs (docs/a2a-concurrency-audit.md):
//  * the owner record carries a random token, pid, host, boot id, pid namespace and process start time. A same-local owner whose process is GONE (dead, zombie,
//    reused pid) is stale at once; any other owner (live, other host/namespace/boot) only after `staleMs` of MONOTONIC observation of an unchanged lock. A wall
//    clock is never evidence. A lock with no string token (empty, unparsable, or JSON without one) is ownerless: stale after `ownerlessMs` of observation.
//  * stealing is serialized by the shared steal guard (per-acquirer token, identity-checked reclaim) and re-verified under it: the lock must still be the very
//    incarnation judged stale (same token, same mtime, i.e. no heartbeat since the verdict). It is then renamed aside and the grave must hold that token;
//    otherwise it is put back with link() (never rename over a path).
//  * FENCE: the holder refreshes the lock's mtime (heartbeat). A heartbeat that fails, finds the lock gone or not ours, or fires later than `staleMs` after the
//    previous one (the process was suspended: it may have been taken over) marks the lock LOST for good. assertHeld() throws once lost; held() is the boolean.
//    Callers re-verify immediately before every irreversible step.
//  * every wait is bounded by `waitMs` and yields to the event loop; durations must be finite.
import { openSync, writeSync, fsyncSync, closeSync, fstatSync, readFileSync, lstatSync, unlinkSync, renameSync, linkSync, utimesSync, constants as FS } from 'node:fs';
import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { bootId, pidNs, selfStart, sameLocal, pidGone, acquireStealGuard, releaseStealGuard } from './a2a-lock-core.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WATCH_MAX = 256; const watch = new Map();   // path -> {key, mono}: monotonic observation of one lock incarnation, kept across calls
export const MAX_LOCK_MS = 24 * 3600 * 1000;      // upper bound for waitMs / staleMs
const BEAT_MAX_MS = 60000;                          // heartbeat period cap (also keeps the timer far below the 2^31 ms setInterval limit)
export const lockMsOk = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= MAX_LOCK_MS;

function observed(path, key) {
  const seen = watch.get(path);
  if (!seen || seen.key !== key) { if (watch.size >= WATCH_MAX) watch.delete(watch.keys().next().value); watch.set(path, { key, mono: performance.now() }); return 0; }
  return performance.now() - seen.mono;
}
function readOwner(path) { try { const o = JSON.parse(readFileSync(path, 'utf-8')); return o && typeof o === 'object' ? o : null; } catch { return null; } }
// the ONE ownerless classification: a string token or '' (ownerless)
const tokenOf = (o) => (o && typeof o.token === 'string' ? o.token : '');
const owns = (path, token) => readOwner(path)?.token === token;
function unlinkIf(path, ino) { try { if (lstatSync(path).ino === ino) unlinkSync(path); } catch {} }

// -> {ino} | null (EEXIST) | {error}. A failure after the O_EXCL create removes the file we made (verified by inode) before returning.
function create(path, token, write) {
  let fd; try { fd = openSync(path, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600); } catch (e) { return e && e.code === 'EEXIST' ? null : { error: `thread_lock_error:${(e && e.code) || 'open'}` }; }
  let ino; try { ino = fstatSync(fd).ino; write(fd, JSON.stringify({ pid: process.pid, host: hostname(), boot: bootId(), pidns: pidNs(), st: selfStart(), token, at: Date.now() })); fsyncSync(fd); }
  catch (e) { try { closeSync(fd); } catch {} if (ino !== undefined) unlinkIf(path, ino); return { error: `thread_lock_error:${(e && e.code) || 'write'}` }; }
  closeSync(fd); return { ino };
}

// Is the lock stale? -> a verdict {token, ino, mtimeMs} (token '' = ownerless incarnation), null when not stale or gone, or {notFile:true} for a non-file obstruction
function judge(path, staleMs, ownerlessMs) {
  let st; try { st = lstatSync(path); } catch { return null; }
  if (!st.isFile()) return { notFile: true };
  const o = readOwner(path); const token = tokenOf(o); const verdict = { token, ino: st.ino, mtimeMs: st.mtimeMs };
  if (!token) return observed(path, `o:${st.dev}:${st.ino}:${st.mtimeMs}`) > ownerlessMs ? verdict : null;
  const watched = observed(path, `t:${token}:${st.mtimeMs}`);
  return (sameLocal(o) && pidGone(o.pid, o.st)) || watched > staleMs ? verdict : null;
}

// Serialized steal of the lock judged stale. Synchronous (no await between the guard, the re-check and the removal).
export function steal(path, verdict) {
  const guard = `${path}.steal`; const gtok = acquireStealGuard(guard); if (!gtok) return false;
  try {
    let st; try { st = lstatSync(path); } catch { return false; }
    if (!st.isFile() || st.ino !== verdict.ino || st.mtimeMs !== verdict.mtimeMs || tokenOf(readOwner(path)) !== verdict.token) return false;   // changed since the verdict (a heartbeat, a new holder)
    const grave = `${path}.stale.${process.pid}.${randomBytes(3).toString('hex')}`;
    try { renameSync(path, grave); } catch { return false; }
    if (tokenOf(readOwner(grave)) === verdict.token) { try { unlinkSync(grave); } catch {} return true; }
    try { linkSync(grave, path); } catch { /* a third process took the path: its holder's fence decides; never overwrite */ }
    try { unlinkSync(grave); } catch {}
    return false;
  } finally { releaseStealGuard(guard, gtok); }
}

// acquireFileLock(path, {waitMs, staleMs, ownerlessMs, beatMs, write}) -> {ok:true, token, held(), assertHeld(), release()} | {ok:false, error, busy?}
export async function acquireFileLock(path, { waitMs = 30000, staleMs = 120000, ownerlessMs = 2000, beatMs, write = writeSync } = {}) {
  if (!lockMsOk(waitMs) || !lockMsOk(staleMs)) return { ok: false, error: `thread_lock_error:invalid_duration (waitMs and staleMs must be finite, 0..${MAX_LOCK_MS})` };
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
      return { ok: true, token, held, assertHeld, release: () => { clearInterval(beat); try { if (owns(path, token)) unlinkIf(path, ino); } catch {} } };
    }
    const judged = judge(path, staleMs, ownerlessMs);
    if (judged && judged.notFile) return { ok: false, error: 'thread_lock_error:lock_path_is_not_a_file (nothing sent; message stays queued)' };
    if (judged) steal(path, judged);
    if (performance.now() >= deadline) { const o = readOwner(path); return { ok: false, busy: true, error: `thread_busy_locked_by_another_submitter (pid ${Number.isInteger(o?.pid) ? o.pid : '?'}; nothing sent; message stays queued)` }; }
    await sleep(20 + Math.floor(Math.random() * 30));
  }
}
