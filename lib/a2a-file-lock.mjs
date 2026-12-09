// a2a-file-lock.mjs — cross-process lock for a critical section that AWAITS (Inbox.withLock in a2a-inbox.mjs is synchronous and blocks the event loop).
//
// One O_EXCL file (never mkdir: uutils mkdir is not exclusive). Rules, mirroring Inbox.withLock (docs/a2a-concurrency-audit.md):
//  * the owner record carries pid, host, boot id, pid namespace and process start time (a2a-inbox helpers): a same-local owner whose process is GONE
//    (dead, zombie, reused pid) is stale at once; any other owner (live, other host/namespace/boot) is stale only after `staleMs` of MONOTONIC observation
//    of an unchanged lock (a wall clock is never evidence: clocks jump, hosts disagree). A live holder refreshes the lock's mtime (heartbeat), so it is
//    never "unchanged". An owner-less file (crash between create and write) is stale after `ownerlessMs` of observation.
//  * stealing is SERIALIZED behind a steal guard and re-verified under it: the lock is renamed aside, the grave must hold the very owner token judged stale,
//    otherwise it is put back with link() (never rename over a path) and nothing is stolen.
//  * the holder re-verifies ownership with held() immediately before any irreversible step (fence): a lock that was wrongly taken away is detected before
//    the side effect, not after.
//  * every wait is bounded by `waitMs` and yields to the event loop.
import { openSync, writeSync, fsyncSync, closeSync, fstatSync, readFileSync, lstatSync, unlinkSync, renameSync, linkSync, utimesSync, constants as FS } from 'node:fs';
import { hostname } from 'node:os';
import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { bootId, pidNs, selfStart, sameLocal, pidGone } from './a2a-inbox.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const WATCH_MAX = 256; const watch = new Map();   // path -> {key, mono}: monotonic observation of one lock incarnation, kept across calls
const GUARD_STALE_MS = 30000;                      // a steal guard is held for microseconds; one this old (observed unchanged) belonged to a dead stealer

function observed(path, key) {
  const seen = watch.get(path);
  if (!seen || seen.key !== key) { if (watch.size >= WATCH_MAX) watch.delete(watch.keys().next().value); watch.set(path, { key, mono: performance.now() }); return 0; }
  return performance.now() - seen.mono;
}
function readOwner(path) { try { const o = JSON.parse(readFileSync(path, 'utf-8')); return o && typeof o === 'object' ? o : null; } catch { return null; } }
const owns = (path, token) => readOwner(path)?.token === token;
function unlinkIf(path, ino) { try { if (lstatSync(path).ino === ino) unlinkSync(path); } catch {} }

// -> {ino} | null (EEXIST) | {error}. A failure after the O_EXCL create removes the file we made (verified by inode) before returning.
function create(path, token, write) {
  let fd; try { fd = openSync(path, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600); } catch (e) { return e && e.code === 'EEXIST' ? null : { error: `thread_lock_error:${(e && e.code) || 'open'}` }; }
  let ino; try { ino = fstatSync(fd).ino; write(fd, JSON.stringify({ pid: process.pid, host: hostname(), boot: bootId(), pidns: pidNs(), st: selfStart(), token, at: Date.now() })); fsyncSync(fd); }
  catch (e) { try { closeSync(fd); } catch {} if (ino !== undefined) unlinkIf(path, ino); return { error: `thread_lock_error:${(e && e.code) || 'write'}` }; }
  closeSync(fd); return { ino };
}

// is the lock at `path` stale? -> the owner token judged (string), '' for an owner-less incarnation, or null (not stale / gone)
function judge(path, staleMs, ownerlessMs) {
  let st; try { st = lstatSync(path); } catch { return null; }
  if (!st.isFile()) return null;
  const o = readOwner(path);
  if (!o || typeof o.token !== 'string') return observed(path, `o:${st.dev}:${st.ino}:${st.mtimeMs}`) > ownerlessMs ? '' : null;
  const watched = observed(path, `t:${o.token}:${st.mtimeMs}`);
  return (sameLocal(o) && pidGone(o.pid, o.st)) || watched > staleMs ? o.token : null;
}

// Serialized steal of the lock judged stale with owner token `judged`. Synchronous (no await between the verdict re-check and the removal).
export function steal(path, judged) {
  const guard = `${path}.steal`; const g = create(guard, 'g', writeSync);
  if (!g || g.error) {   // someone else is stealing, or a dead stealer left its guard: reclaim only a guard observed unchanged for GUARD_STALE_MS
    try { const gs = lstatSync(guard); if (observed(guard, `g:${gs.dev}:${gs.ino}:${gs.mtimeMs}`) > GUARD_STALE_MS) unlinkIf(guard, gs.ino); } catch {}
    return false;
  }
  try {
    const cur = readOwner(path); if ((cur ? cur.token : '') !== judged) return false;   // changed since the verdict: not ours to remove
    const grave = `${path}.stale.${process.pid}.${randomBytes(3).toString('hex')}`;
    try { renameSync(path, grave); } catch { return false; }
    if ((readOwner(grave)?.token ?? '') === judged) { try { unlinkSync(grave); } catch {} return true; }
    try { linkSync(grave, path); } catch { /* a third process took the path: its holder's fence decides; never overwrite */ }
    try { unlinkSync(grave); } catch {}
    return false;
  } finally { unlinkIf(guard, g.ino); }
}

// acquireFileLock(path, {waitMs, staleMs, ownerlessMs, beatMs, write}) -> {ok:true, held(), release()} | {ok:false, error, busy?}
export async function acquireFileLock(path, { waitMs, staleMs, ownerlessMs = 2000, beatMs, write = writeSync } = {}) {
  const token = randomBytes(8).toString('hex'); const deadline = performance.now() + waitMs;
  for (;;) {
    const got = create(path, token, write);
    if (got && got.error) return { ok: false, error: got.error };
    if (got) {
      const beat = setInterval(() => { try { if (owns(path, token)) { const n = new Date(); utimesSync(path, n, n); } } catch {} }, beatMs || Math.max(50, Math.floor(staleMs / 4))); beat.unref();
      return { ok: true, held: () => owns(path, token), release: () => { clearInterval(beat); try { if (owns(path, token)) unlinkSync(path); } catch {} } };
    }
    const judged = judge(path, staleMs, ownerlessMs); if (judged !== null) steal(path, judged);
    if (performance.now() >= deadline) { const o = readOwner(path); return { ok: false, busy: true, error: `thread_busy_locked_by_another_submitter (pid ${Number.isInteger(o?.pid) ? o.pid : '?'}; nothing sent; message stays queued)` }; }
    await sleep(20 + Math.floor(Math.random() * 30));
  }
}
