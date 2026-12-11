// a2a-hook-run.mjs - run one hook for one spool record UNDER its per-record lock, and keep that lock until the run is proven over.
//
//   HookRunner({ acquire, release, ops, projectDir, ... })
//     run(id, { hookPath, message | prepare, timeoutMs, onReleased }) -> one of
//        { kind: 'busy' }                      the lock is held by a live run (or a recovery is unfinished): nothing ran, no attempt burned
//        { kind: 'aborted', why }              prepare() (called with the lock held, IMMEDIATELY before the spawn, after any asynchronous recovery) refused:
//                                              the caller's gates (binding, shutdown, record state) are re-checked there, so a recovery cannot outlive them.
//                                              prepare() -> { message } | { abort: <why> }; it also does the attempt accounting
//        { kind: 'ran', result }               the hook closed by itself: that IS the proof it is over, the lock is released
//        { kind: 'blocked', why, result? }     a timeout, a shutdown drain or an orphan recovery is in charge of the lock (a2a-hook-term.mjs). The record
//                                              must not run again. onReleased({ id, result, orphan }) fires ONCE when termination is proven ('gone'); if it
//                                              cannot be proven the lock stays (phase 'held'), notify({type:'held'}) is raised and the machine re-probes
//                                              until it proves 'gone'.
//     recoverOrphan(key, owner, { forget, onReleased })  the same machine for a lock found WITHOUT its record running (the daemon's startup barrier)
//     frozen: true while some run's termination is running or held (the scheduler starts NO new hook then: every classifier scans ALL unclassified
//        messages of the shared state file, so a possibly-alive run could classify another record concurrently). There is NO automatic exit: a run keeps the
//        freeze until its termination is PROVEN or the operator releases it (`operatorReleased(key)`, the `hook-release` verb, after verifying that no
//        process of that run is alive). After `prolongedAfterMs` unsettled it only raises notify({type:'freeze_prolonged'}) (a loud finding, no behaviour change).
//   The lock API is injected (the daemon owns the lock file format): acquire(id, { execTag, selfInflight, recover }) -> { lock } | { busy: true } |
//   { held: true, owner, reason, tagged, forget() }; release(lock) removes the lock only if it still carries our token.
import { runHook as defaultRunHook, newExecTag } from './a2a-hook-exec.mjs';
import { terminateExecution, watchHeld, execFromLockRecord } from './a2a-hook-term.mjs';
import { processIdentityAsync } from './a2a-platform.mjs';

export class HookRunner {
  constructor({ acquire, release, ops, projectDir, log = () => {}, notify = () => {}, runHook = defaultRunHook, termDeps = {}, platform = process.platform, heldIntervalMs, setTimer,
    prolongedAfterMs = 180000 * 3, now = Date.now, identityProbe = processIdentityAsync, identityRetryMs = 500, operatorReleased = () => false }) {
    Object.assign(this, { acquireLock: acquire, release, ops, projectDir, log, notify, runHook, termDeps, platform, heldIntervalMs, setTimer, prolongedAfterMs, now, identityProbe, identityRetryMs, operatorReleased });
    this.inflight = new Set(); this.held = new Set(); this.cancel = new Map(); this.unsettled = new Set(); this.since = new Map(); this.prolonged = new Set();
  }
  has(id) { return this.inflight.has(id) || this.held.has(id); }
  get frozen() { return this.unsettled.size > 0; }

  _unsettle(key) { this.unsettled.add(key); if (!this.since.has(key)) this.since.set(key, this.now()); }
  _released(key) { this.cancel.get(key)?.(); this.cancel.delete(key); this.inflight.delete(key); this.held.delete(key); this.unsettled.delete(key); this.since.delete(key); this.prolonged.delete(key); }
  // an unproven run keeps the freeze; after prolongedAfterMs it is only REPORTED (loud finding, never a behaviour change)
  _probed(key) {
    if (this.prolonged.has(key) || !this.unsettled.has(key) || this.now() - this.since.get(key) < this.prolongedAfterMs) return;
    this.prolonged.add(key);
    this.log(`hook ${key.slice(0, 10)}: unproven for ${Math.round(this.prolongedAfterMs / 1000)} s - ALL intake hooks stay frozen until it is proven gone or the operator runs hook-release (a2a-wake.md "Hook pipeline: operator steps")`);
    this.notify({ type: 'freeze_prolonged', id: key });
  }
  _hold(key, exec, res, onGone) {
    this.inflight.delete(key); this.held.add(key); this._unsettle(key);
    this.notify({ type: 'held', id: key, reason: res.reason });
    this._probed(key);
    const opts = { onGone, onProbe: () => this._probed(key), released: () => this.operatorReleased(key, { token: exec.token ?? null, execTag: exec.execTag ?? null }), ...(res.groups ? {} : {}), ...(this.heldIntervalMs ? { intervalMs: this.heldIntervalMs } : {}), ...(this.setTimer ? { setTimer: this.setTimer } : {}) };
    this.cancel.set(key, watchHeld(exec, { ops: this.ops, ...this.termDeps, groups: new Set(res.groups || []) }, opts));
  }

  // The one place a run's lock is settled after a timeout or a shutdown termination.
  _terminate(id, lock, execBase, ctx) {
    lock.terminating = true; this._unsettle(id);
    const exec = { ...execBase, pidStart: lock.rec.pgidStart, execTag: lock.rec.execTag, token: lock.token };
    const onGone = async () => {
      const result = await ctx.resultP; this.release(lock); this._released(id);
      this.notify({ type: 'released', id });
      ctx.onReleased?.({ id, result, orphan: false });
    };
    lock.termP = terminateExecution(exec, { ...this.termDeps, ops: this.ops, onPhase: (ph) => lock.setPhase(ph) }).then(async (res) => {
      if (res.state === 'gone') { await onGone(); return res; }
      lock.setPhase('held', { reason: res.reason });
      this.log(`hook ${id.slice(0, 10)}: termination NOT proven (${res.reason}) - the lock is held, the record will not be re-run`);
      this._hold(id, exec, res, onGone);
      return res;
    });
    return lock.termP;
  }

  // A lock whose run is not known to be gone and whose record is not running (startup): the same machine; resolves 'gone' | 'held'.
  async recoverOrphan(key, owner, { forget, onReleased } = {}) {
    const exec = execFromLockRecord(owner); this._unsettle(key);
    const res = await terminateExecution(exec, { ...this.termDeps, ops: this.ops, maxAttempts: 2 });
    if (res.state === 'gone') { forget?.(); this._released(key); return 'gone'; }
    this.log(`hook lock ${key.slice(0, 10)}: an earlier run could not be proven gone (${res.reason}) - held`);
    this._hold(key, exec, res, () => { forget?.(); this._released(key); this.notify({ type: 'released', id: key }); onReleased?.({ id: key, result: null, orphan: true }); });
    return 'held';
  }

  // The creation identity of THE child incarnation, acquired as early as possible and accepted only if the child was still unreaped BEFORE and AFTER the read
  // (otherwise the pid may already belong to a stranger) and, on Windows, only as the identity of the process OBSERVED carrying the execution tag (the find
  // script binds identity to command line). Anything else records NO identity: the run is then proven by tag only and its root is never killed by pid.
  async _recordIdentity(lock, pid, execTag, childOpen) {
    const accept = (token) => { if (token && !lock.terminating && !lock.rec.pgidStart) lock.update({ pgidStart: token }); };
    for (let left = 1; left >= 0; left--) {
      if (!childOpen()) return;
      let token = null;
      try {
        if (this.platform === 'win32') token = ((await this.ops.findTagged(execTag)) || []).find((r) => r.pid === pid && r.id)?.id ?? null;
        else if (!lock.rec.pgidStart) token = (await this.identityProbe(pid))?.token ?? null;
      } catch { token = null; }
      if (!childOpen()) return;   // reaped meanwhile: what was read may belong to a replacement
      if (token || lock.rec.pgidStart) return accept(token);
      if (left > 0) await new Promise((r) => { const t = setTimeout(r, this.identityRetryMs); t.unref?.(); });
    }
  }

  async run(id, { hookPath, message, prepare, timeoutMs, onReleased } = {}) {
    const execTag = newExecTag();
    const recover = (owner) => terminateExecution(execFromLockRecord(owner), { ...this.termDeps, ops: this.ops, maxAttempts: 2 });
    this._unsettle(id);   // an orphan recovery below is an unsettled termination too: no other hook may start meanwhile
    let got; try { got = await this.acquireLock(id, { execTag, selfInflight: (x) => this.has(x), recover }); } catch (e) { this.unsettled.delete(id); this.since.delete(id); throw e; }
    if (got.held) {
      this.log(`hook lock of ${id.slice(0, 10)}: an earlier run could not be proven gone - held, the record will not be re-run`);
      this._hold(id, execFromLockRecord(got.owner), { state: 'held', reason: got.reason || 'orphan', tagged: got.tagged ?? null, groups: got.groups },
        () => { got.forget?.(); this._released(id); this.notify({ type: 'released', id }); onReleased?.({ id, result: null, orphan: true }); });
      return { kind: 'blocked', why: 'orphan' };
    }
    this.unsettled.delete(id); this.since.delete(id);
    if (!got.lock) return { kind: 'busy' };
    const lock = got.lock; this.inflight.add(id);
    const ctx = { resultP: null, onReleased };
    let msg = message;
    try { if (prepare) { const p = prepare(); if (p.abort) { this.inflight.delete(id); this.release(lock); return { kind: 'aborted', why: p.abort }; } msg = p.message; } } catch (e) { this.inflight.delete(id); this.release(lock); throw e; }
    ctx.resultP = this.runHook(hookPath, msg, this.projectDir, {
      execTag, timeoutMs, log: this.log, terminate: (execBase) => this._terminate(id, lock, execBase, ctx),
      onSpawn: (pid, { childOpen } = { childOpen: () => true }) => {
        // pgid + phase; the creation identity follows (asynchronously: never a blocking probe on the spawn path). A FAILED publication is loud: without the
        // pid/group in the lock a crash would leave nothing but the tag, so the child is terminated at once (the machine) and the record held fail closed.
        if (lock.setPgid(pid) === false) { this.log(`hook ${id.slice(0, 10)}: the pid/group of the run could not be published in its lock (${lock.publishError}) - terminating it, the record is held until that is proven`); return false; }
        this._recordIdentity(lock, pid, execTag, childOpen);
      },
    }).catch(() => ({ ok: false, reason: 'hook_error' }));
    const result = await ctx.resultP;
    if (lock.terminating) return { kind: 'blocked', why: result.reason === 'hook_timeout' ? 'timeout' : 'shutdown', result };
    this.inflight.delete(id); this.release(lock);
    return { kind: 'ran', result };
  }
}
