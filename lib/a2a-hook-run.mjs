// a2a-hook-run.mjs - run one hook for one spool record UNDER its per-record lock, and keep that lock until the run is proven over.
//
//   HookRunner({ acquire, release, ops, projectDir, ... })
//     run(id, { hookPath, message, timeoutMs, onReleased }) -> one of
//        { kind: 'busy' }                      the lock is held by a live run (or a recovery is unfinished): nothing ran, no attempt burned
//        { kind: 'ran', result }               the hook closed by itself: that IS the proof it is over, the lock is released
//        { kind: 'blocked', why, result? }     a timeout, a shutdown drain or an orphan recovery is in charge of the lock (a2a-hook-term.mjs). The record
//                                              must not run again. onReleased({ id, result, res, orphan }) fires ONCE when termination is proven
//                                              ('gone'); if it cannot be proven the lock stays (phase 'held'), notify({type:'held'}) is raised and the
//                                              machine re-probes until it proves 'gone'.
//   The lock API is injected (the daemon owns the lock file format): acquire(id, { execTag, selfInflight, recover }) -> { lock } | { busy: true } |
//   { held: true, owner, forget() }; release(lock) removes the lock only if it still carries our token.
import { runHook as defaultRunHook, newExecTag } from './a2a-hook-exec.mjs';
import { terminateExecution, watchHeld, execFromLockRecord } from './a2a-hook-term.mjs';
import { processCreationTicksAsync } from './a2a-platform.mjs';

export class HookRunner {
  constructor({ acquire, release, ops, projectDir, log = () => {}, notify = () => {}, runHook = defaultRunHook, termDeps = {}, platform = process.platform, heldIntervalMs, setTimer }) {
    Object.assign(this, { acquireLock: acquire, release, ops, projectDir, log, notify, runHook, termDeps, platform, heldIntervalMs, setTimer });
    this.inflight = new Set(); this.held = new Set(); this.cancel = new Map();
  }
  has(id) { return this.inflight.has(id) || this.held.has(id); }

  _watch(id, exec, onGone) {
    const opts = { onGone, ...(this.heldIntervalMs ? { intervalMs: this.heldIntervalMs } : {}), ...(this.setTimer ? { setTimer: this.setTimer } : {}) };
    this.cancel.set(id, watchHeld(exec, { ops: this.ops, ...this.termDeps }, opts));
  }
  _released(id) { this.cancel.get(id)?.(); this.cancel.delete(id); this.inflight.delete(id); this.held.delete(id); }

  // The one place a run's lock is settled after a timeout or a shutdown termination.
  _terminate(id, lock, execBase, ctx) {
    lock.terminating = true;
    const exec = { ...execBase, pidStart: lock.rec.pgidStart, execTag: lock.rec.execTag };
    const onGone = async () => {
      const result = await ctx.resultP; this.release(lock); this._released(id);
      this.notify({ type: 'released', id });
      ctx.onReleased?.({ id, result, orphan: false });
    };
    lock.termP = terminateExecution(exec, { ...this.termDeps, ops: this.ops, onPhase: (ph) => lock.setPhase(ph) }).then(async (res) => {
      if (res.state === 'gone') { await onGone(); return res; }
      lock.setPhase('held', { reason: res.reason });
      this.inflight.delete(id); this.held.add(id);
      this.log(`hook ${id.slice(0, 10)}: termination NOT proven (${res.reason}) - the lock is held, the record will not be re-run`);
      this.notify({ type: 'held', id, reason: res.reason });
      this._watch(id, exec, onGone);
      return res;
    });
    return lock.termP;
  }

  async run(id, { hookPath, message, timeoutMs, onReleased, beforeRun } = {}) {
    const execTag = newExecTag();
    const recover = (owner) => terminateExecution(execFromLockRecord(owner), { ...this.termDeps, ops: this.ops, maxAttempts: 2 });
    const got = await this.acquireLock(id, { execTag, selfInflight: (x) => this.has(x), recover });
    if (got.held) {
      const exec = execFromLockRecord(got.owner); this.held.add(id);
      this.log(`hook lock of ${id.slice(0, 10)}: an earlier run could not be proven gone - held, the record will not be re-run`);
      this.notify({ type: 'held', id, reason: got.reason || 'orphan' });
      this._watch(id, exec, () => { got.forget?.(); this._released(id); this.notify({ type: 'released', id }); onReleased?.({ id, result: null, orphan: true }); });
      return { kind: 'blocked', why: 'orphan' };
    }
    if (!got.lock) return { kind: 'busy' };
    const lock = got.lock; this.inflight.add(id);
    const ctx = { resultP: null, onReleased };
    try { beforeRun?.(); } catch (e) { this.inflight.delete(id); this.release(lock); throw e; }
    ctx.resultP = this.runHook(hookPath, message, this.projectDir, {
      execTag, timeoutMs, log: this.log, terminate: (execBase) => this._terminate(id, lock, execBase, ctx),
      onSpawn: (pid) => {
        lock.setPgid(pid);   // also records the creation identity on POSIX
        if (this.platform === 'win32') processCreationTicksAsync(pid).then((t) => { if (t && !lock.terminating) lock.update({ pgidStart: `win:${t}` }); }, () => {});
      },
    }).catch(() => ({ ok: false, reason: 'hook_error' }));
    const result = await ctx.resultP;
    if (lock.terminating) return { kind: 'blocked', why: result.reason === 'hook_timeout' ? 'timeout' : 'shutdown', result };
    this.inflight.delete(id); this.release(lock);
    return { kind: 'ran', result };
  }
}
