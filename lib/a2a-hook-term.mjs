// a2a-hook-term.mjs - THE termination protocol of a daemon hook run (spec: docs/a2a-wake.md "Hook pipeline"). One machine serves a hook timeout, a daemon
// shutdown and the recovery of an orphan left by a dead daemon, so a hook run's per-record lock is released only when the run is PROVEN gone.
//
//   exec   = { pid, pgid, pidStart, execTag, startedAtMs, childOpen() }   what the lock recorded about the run (pgid == pid on POSIX; pidStart = the
//            platform creation-identity token; childOpen() = this process still holds the un-reaped child, so the pid cannot be reused)
//   ops    = { identity, killRoot, killTagged, findTagged, state }        platform operations, ALL asynchronous and bounded (makeOps)
//   terminateExecution(exec, deps) -> { state: 'gone' } | { state: 'held', reason }
//       find what carries the execution tag and kill it (each kill re-verifies the process's creation identity) -> identity of the root -> kill the root
//       -> prove with a state query. 'gone' = the lock may go. 'held' = termination is NOT proven (identity unreadable, query failed, still alive after the
//       retries): the caller keeps the lock and never re-runs the record. A held result carries `tagged` (how many tag-bearing processes the last discovery
//       saw, null = the discovery failed): 0 means nothing the protocol could ever kill is left, which is what lets the caller BOUND its freeze.
//   watchHeld(exec, deps, ...)   re-runs the machine every `intervalMs` until it proves 'gone' (then onGone), the operator released it (`released()`, the
//            explicit `hook-release` verb) or it is cancelled. The set of process groups ever discovered is kept across the re-probes.
//
// POSIX: a run is a process GROUP. Tag-bearing processes are discovered with their group; the GROUPS are killed (kill(-pgid)) and PROVEN dead (kill(-pgid, 0)
// = ESRCH for the recorded group and for every discovered group, and no process still carries the tag), so untagged members (node, registry, jq) cannot
// outlive the release. The recorded group is probed whenever it is recorded, with or without a start token; it is only SIGNALLED with a verified identity or
// through a discovered tagged member. Windows: killRoot/killTagged are ONE script that holds the process handle and compares the creation ticks exactly
// (no check-to-kill race); the proof is processStateAsync (root, ParentProcessId descendants created after the spawn, anything carrying the tag). NOT covered
// on Windows: a descendant without the tag whose intermediate parent already exited (no process groups; a Job Object would be needed). A kill is never issued
// for a process whose creation identity differs from the recorded one, and an UNREADABLE identity is unknown (nothing is killed, nothing is released).
import { processStateAsync, killVerifiedAsync, processCreationTicksAsync, processIdentityAsync, findTaggedAsync, defaultRunAsync } from './a2a-platform.mjs';

export const TERM_BACKOFF_MS = [2000, 4000, 8000, 16000, 32000, 60000];
export const TERM_MAX_ATTEMPTS = 6;
export const HELD_REPROBE_MS = 60000;
const sleepTimer = (ms) => new Promise((r) => setTimeout(r, ms));   // referenced on purpose: a termination being proven keeps the process alive
const safeId = (n) => Number.isInteger(n) && n > 1;
const winTicks = (id) => (typeof id === 'string' && id.startsWith('win:') ? id.slice(4) : null);

export function makeOps({ platform = process.platform, run = defaultRunAsync, timeoutMs = 15000, signal } = {}) {
  const o = { run, timeoutMs, signal };
  if (platform === 'win32') {
    return {
      async identity(exec) {
        if (exec.childOpen?.()) return 'same';
        if (!safeId(exec.pid) || !exec.pidStart) return 'unrecorded';   // no recorded root (a crash before the spawn was recorded): only the tag can find it
        const ticks = await processCreationTicksAsync(exec.pid, o);
        if (ticks === null) return 'unknown';   // the query failed: nothing may be concluded
        if (ticks === false) return 'gone';
        if (ticks === 'denied') return 'different';   // the pid exists but we cannot open it: a process we spawned under our own token is always openable, so it is a stranger
        return `win:${ticks}` === exec.pidStart ? 'same' : 'different';
      },
      async killRoot(exec, ident) {
        if (ident !== 'same' || !safeId(exec.pid)) return;
        // Only the RECORDED identity (acquired right after the spawn, bound to the tag; see HookRunner) is ever sent to the kill script. Without one the root
        // is not killed by pid: it carries the tag, so the tag path (verified per process) kills it.
        const ticks = winTicks(exec.pidStart);
        if (ticks) await killVerifiedAsync(exec.pid, ticks, o);
      },
      findTagged: (tag) => findTaggedAsync(tag, { platform, ...o }),
      async killTagged(recs) { for (const r of recs) { const t = winTicks(r.id); if (t) await killVerifiedAsync(r.pid, t, o); } },
      async state(exec, ident) {
        if (safeId(exec.pid) && ident !== 'different') return processStateAsync(exec.pid, { startedAtMs: exec.startedAtMs, sessionId: exec.execTag, ...o });
        // a pid proven not ours (or never recorded): its descendants are NOT counted, only what carries the tag
        const t = exec.execTag ? await findTaggedAsync(exec.execTag, { platform, ...o }) : [];
        return t === null ? 'unknown' : t.length ? 'alive' : 'gone';
      },
    };
  }
  const groupProbe = (pgid) => { try { process.kill(-pgid, 0); return 'alive'; } catch (e) { return e.code === 'ESRCH' ? 'gone' : e.code === 'EPERM' ? 'alive' : 'unknown'; } };
  let ownPgid; const ownGroup = async () => (ownPgid ??= (await processIdentityAsync(process.pid, o))?.pgid ?? -1);
  return {
    async identity(exec) {
      if (!safeId(exec.pgid)) return exec.pgid == null ? 'unrecorded' : 'unknown';
      if (exec.childOpen?.()) return 'same';
      if (!exec.pidStart) return 'unrecorded';
      const cur = await processIdentityAsync(exec.pgid, o);
      if (cur?.token === exec.pidStart) return 'same';
      if (cur) return 'different';
      return groupProbe(exec.pgid) === 'gone' ? 'gone' : 'unknown';   // the leader is not readable: gone, or unreadable while alive
    },
    // A group with members keeps its id out of reuse, so a dead leader ('gone') does not make kill(-pgid) unsafe.
    async killRoot(exec, ident) { if ((ident === 'same' || ident === 'gone') && safeId(exec.pgid)) { try { process.kill(-exec.pgid, 'SIGKILL'); } catch {} } },
    findTagged: (tag) => findTaggedAsync(tag, { platform, ...o }),
    // Each discovered process is re-verified (start token) right before ITS GROUP is signalled; the group (not the single pid) is what dies.
    async killTagged(recs) {
      const own = await ownGroup(); const done = new Set();
      for (const r of recs) {
        const cur = await processIdentityAsync(r.pid, o);
        if (!cur || cur.token !== r.id) continue;   // gone or reused since the discovery: not ours to kill
        const g = cur.pgid;
        try {
          if (safeId(g) && g !== own) { if (!done.has(g)) { done.add(g); process.kill(-g, 'SIGKILL'); } } else process.kill(r.pid, 'SIGKILL');
        } catch {}
      }
    },
    async state(exec, ident, ctx = {}) {
      const groups = new Set(ctx.groups || []);
      if (safeId(exec.pgid) && ident !== 'different') groups.add(exec.pgid);   // probed whenever it is recorded, with or without a start token
      for (const g of groups) { const p = groupProbe(g); if (p !== 'gone') return p; }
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
  // EVIDENCE-FREE (no recorded pid/group and no execution tag: a pre-upgrade lock, a damaged one, a failed publication): nothing was observed, so nothing can be
  // proven. Never `gone`: the lock stays unresolved until the operator releases it explicitly (hook-release).
  if (!exec.execTag && !safeId(exec.pid) && !safeId(exec.pgid)) return { state: 'held', reason: 'no_evidence', attempts: 0, tagged: null, groups: [] };
  const groups = deps.groups || new Set();   // process groups of everything the tag ever found (kept across the re-probes of a held run): proven dead below
  const held = async (reason, attempt) => { const again = exec.execTag ? await ops.findTagged(exec.execTag) : []; return { state: 'held', reason, attempts: attempt + 1, tagged: again ? again.length : null, groups: [...groups] }; };
  for (let attempt = 0; ; attempt++) {
    const last = attempt + 1 >= maxAttempts; const wait = backoffMs[Math.min(attempt, backoffMs.length - 1)];
    const budgetLeft = !last && !(deadlineAt && now() + wait > deadlineAt);
    // the tag FIRST: verified tag-bearing processes (and their groups) are recovered even when the root's identity cannot be established
    const tagged = exec.execTag ? await ops.findTagged(exec.execTag) : [];
    if (tagged && tagged.length) { for (const r of tagged) if (safeId(r.pgid)) groups.add(r.pgid); await ops.killTagged(tagged); await sleep(settleMs); }
    const ident = await ops.identity(exec);
    if (ident === 'unknown') {   // a transient failure gets the attempt budget before it holds
      if (!budgetLeft) return held('identity_unknown', attempt);
      await sleep(wait); continue;
    }
    await ops.killRoot(exec, ident);
    await sleep(settleMs);
    const st = await ops.state(exec, ident, { groups });
    if (st === 'gone') return { state: 'gone', attempts: attempt + 1 };
    if (st === 'unknown') return held('state_unknown', attempt);
    if (!budgetLeft) return held('still_alive', attempt);
    await sleep(wait);
  }
}

// Re-prove a held execution every intervalMs. -> cancel(). onGone() runs once, after a proven 'gone'.
export function watchHeld(exec, deps, { onGone, onProbe, released, intervalMs = HELD_REPROBE_MS, setTimer = setTimeout } = {}) {
  let stopped = false; let timer = null;
  const tick = async () => {
    timer = null;
    if (stopped) return;
    if (released?.()) { stopped = true; await onGone?.(); return; }   // the operator confirmed the run is gone (hook-release)
    let r; try { r = await terminateExecution(exec, { ...deps, maxAttempts: 1, deadlineAt: 0 }); } catch { r = { state: 'held' }; }
    if (stopped) return;
    if (r.state === 'gone') { stopped = true; await onGone?.(); return; }
    try { onProbe?.(r); } catch {}
    timer = setTimer(tick, intervalMs); timer?.unref?.();
  };
  timer = setTimer(tick, intervalMs); timer?.unref?.();
  return () => { stopped = true; if (timer) clearTimeout(timer); };
}

// The execution a hook lock record describes (written by the daemon that spawned it; a record without a pgid is a crash inside the spawn window).
export const execFromLockRecord = (rec) => ({ token: rec.token ?? null, pid: Number.isFinite(rec.pgid) ? rec.pgid : null, pgid: Number.isFinite(rec.pgid) ? rec.pgid : null, pidStart: rec.pgidStart || null, execTag: rec.execTag || null, startedAtMs: rec.spawnAt ?? rec.t, childOpen: () => false });
