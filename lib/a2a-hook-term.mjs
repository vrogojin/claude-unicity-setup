// a2a-hook-term.mjs - THE termination protocol of a daemon hook run (spec: docs/a2a-wake.md "Hook pipeline"). One machine serves a hook timeout, a daemon
// shutdown and the recovery of an orphan left by a dead daemon, so a hook run's per-record lock is released only when the run is PROVEN gone.
//
//   exec   = { pid, pgid, pidStart, execTag, startedAtMs, childOpen() }   what the lock recorded about the run (pgid == pid on POSIX; pidStart = the
//            platform creation-identity token, see ops.identity; childOpen() = this process still holds the un-reaped child, so the pid cannot be reused)
//   ops    = { identity, killRoot, killPids, findTagged, state }          platform operations, ALL asynchronous and bounded (makeOps)
//   terminateExecution(exec, deps) -> { state: 'gone' } | { state: 'held', reason }
//       identity -> kill root -> kill what carries the execution tag -> prove with a state query. 'gone' = the lock may go. 'held' = termination is NOT
//       proven (identity unreadable, query failed, still alive after the retries): the caller keeps the lock and never re-runs the record.
//   watchHeld(exec, deps, ...)   re-runs the machine every `intervalMs` until it proves 'gone' (then onGone) or is cancelled.
//
// POSIX proof: no process in the group (kill(-pgid, 0) = ESRCH) and no process carrying the tag. Windows proof: processStateAsync (the root, its
// ParentProcessId descendants created after the spawn, any process whose command line carries the tag). NOT covered on Windows: a descendant without the
// tag whose intermediate parent already exited (no process groups; a Job Object would be needed). A kill is never issued for a pid whose creation identity
// differs from the recorded one.
import { processStateAsync, killTreeAsync, processCreationTicksAsync, findTaggedAsync, defaultRunAsync } from './a2a-platform.mjs';

export const TERM_BACKOFF_MS = [2000, 4000, 8000, 16000, 32000, 60000];
export const TERM_MAX_ATTEMPTS = 6;
export const HELD_REPROBE_MS = 60000;
const sleepTimer = (ms) => new Promise((r) => setTimeout(r, ms));   // referenced on purpose: a termination being proven keeps the process alive
const safeId = (n) => Number.isInteger(n) && n > 1;

// startToken(pid) -> string|null (POSIX creation identity, sync and cheap: /proc, or one ps on macOS).
export function makeOps({ platform = process.platform, run = defaultRunAsync, startToken = null, timeoutMs = 15000, signal } = {}) {
  const o = { run, timeoutMs, signal };
  if (platform === 'win32') {
    return {
      async identity(exec) {
        if (exec.childOpen?.()) return 'same';
        if (!safeId(exec.pid) || !exec.pidStart) return 'unrecorded';   // no recorded root (a crash before the spawn was recorded): only the tag can find it
        const ticks = await processCreationTicksAsync(exec.pid, o);
        if (ticks === null) return 'gone';
        return `win:${ticks}` === exec.pidStart ? 'same' : 'different';
      },
      async killRoot(exec, ident) { if (ident === 'same' && safeId(exec.pid)) await killTreeAsync(exec.pid, o); },
      async killPids(pids) { for (const p of pids) await killTreeAsync(p, o); },
      findTagged: (tag) => findTaggedAsync(tag, { platform, ...o }),
      async state(exec) {
        if (safeId(exec.pid)) return processStateAsync(exec.pid, { startedAtMs: exec.startedAtMs, sessionId: exec.execTag, ...o });
        const t = exec.execTag ? await findTaggedAsync(exec.execTag, { platform, ...o }) : [];
        return t === null ? 'unknown' : t.length ? 'alive' : 'gone';
      },
    };
  }
  const groupProbe = (pgid) => { try { process.kill(-pgid, 0); return 'alive'; } catch (e) { return e.code === 'ESRCH' ? 'gone' : e.code === 'EPERM' ? 'alive' : 'unknown'; } };
  return {
    async identity(exec) {
      if (!safeId(exec.pgid)) return exec.pgid == null ? 'unrecorded' : 'unknown';
      if (exec.childOpen?.()) return 'same';
      if (!exec.pidStart || !startToken) return 'unrecorded';
      const cur = startToken(exec.pgid);
      if (cur === exec.pidStart) return 'same';
      if (cur) return 'different';
      const g = groupProbe(exec.pgid);   // the leader is not readable: gone, or unreadable while alive
      return g === 'gone' ? 'gone' : 'unknown';
    },
    // A group with members keeps its id out of reuse, so a dead leader ('gone') does not make kill(-pgid) unsafe.
    async killRoot(exec, ident) { if ((ident === 'same' || ident === 'gone') && safeId(exec.pgid)) { try { process.kill(-exec.pgid, 'SIGKILL'); } catch {} } },
    async killPids(pids) { for (const p of pids) { if (safeId(p) && p !== process.pid) { try { process.kill(p, 'SIGKILL'); } catch {} } } },
    findTagged: (tag) => findTaggedAsync(tag, { platform, ...o }),
    async state(exec, ident) {
      const g = ident === 'same' || ident === 'gone' ? groupProbe(exec.pgid) : 'gone';
      if (g === 'alive') return 'alive';
      if (g === 'unknown') return 'unknown';
      if (!exec.execTag) return 'gone';
      const t = await findTaggedAsync(exec.execTag, { platform, ...o });
      return t === null ? 'unknown' : t.length ? 'alive' : 'gone';
    },
  };
}

// deps: { ops, sleep, backoffMs, settleMs, maxAttempts, deadlineAt (epoch ms), now, onPhase(phase) }
export async function terminateExecution(exec, deps) {
  const { ops, sleep = sleepTimer, backoffMs = TERM_BACKOFF_MS, settleMs = 150, maxAttempts = TERM_MAX_ATTEMPTS, deadlineAt = 0, now = Date.now, onPhase } = deps;
  onPhase?.('terminating');
  for (let attempt = 0; ; attempt++) {
    const ident = await ops.identity(exec);
    if (ident === 'unknown') return { state: 'held', reason: 'identity_unknown', attempts: attempt + 1 };
    await ops.killRoot(exec, ident);
    await sleep(settleMs);
    if (exec.execTag) {
      const tagged = await ops.findTagged(exec.execTag);
      if (tagged && tagged.length) { await ops.killPids(tagged); await sleep(settleMs); }
    }
    const st = await ops.state(exec, ident);
    if (st === 'gone') return { state: 'gone', attempts: attempt + 1 };
    if (st === 'unknown') return { state: 'held', reason: 'state_unknown', attempts: attempt + 1 };
    const wait = backoffMs[Math.min(attempt, backoffMs.length - 1)];
    if (attempt + 1 >= maxAttempts || (deadlineAt && now() + wait > deadlineAt)) return { state: 'held', reason: 'still_alive', attempts: attempt + 1 };
    await sleep(wait);
  }
}

// Re-prove a held execution every intervalMs. -> cancel(). onGone() runs once, after a proven 'gone'.
export function watchHeld(exec, deps, { onGone, intervalMs = HELD_REPROBE_MS, setTimer = setTimeout } = {}) {
  let stopped = false; let timer = null;
  const tick = async () => {
    timer = null;
    if (stopped) return;
    let r; try { r = await terminateExecution(exec, { ...deps, maxAttempts: 1, deadlineAt: 0 }); } catch { r = { state: 'held' }; }
    if (stopped) return;
    if (r.state === 'gone') { stopped = true; await onGone?.(); return; }
    timer = setTimer(tick, intervalMs); timer?.unref?.();
  };
  timer = setTimer(tick, intervalMs); timer?.unref?.();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}

// The execution a hook lock record describes (written by the daemon that spawned it; a record without a pgid is a crash inside the spawn window).
export const execFromLockRecord = (rec) => ({ pid: Number.isFinite(rec.pgid) ? rec.pgid : null, pgid: Number.isFinite(rec.pgid) ? rec.pgid : null, pidStart: rec.pgidStart || null, execTag: rec.execTag || null, startedAtMs: rec.spawnAt ?? rec.t, childOpen: () => false });
