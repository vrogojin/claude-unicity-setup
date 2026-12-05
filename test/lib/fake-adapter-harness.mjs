// fake-adapter-harness.mjs — a configurable in-memory harness that implements the A2A adapter contract
// (lib/a2a-adapter-contract.mjs) so adapter authors (Claude, Codex CLI/Desktop, ...) can build and test against every awkward case
// without a real model. Time is a manual clock (advance(ms)): no timers, fully deterministic.
//
//   const h = new FakeAdapterHarness({ busy, approvalWait, outage, ambiguousSubmit, duplicateDelivery, startDelayMs, turnMs, blindReconcile, idempotent });
//   h.set({ outage: true })     change behaviour live          h.advance(ms)   move the clock
//   h.approve(ref)              resolve an approval wait       h.turns         native turns (inspect: how many started?)
//
// Options
//   busy              submit -> { accepted:false, busy:true } (one turn at a time); also true automatically while a turn runs and busyWhileRunning
//   approvalWait      a started turn stays `running` (detail approval_wait) until approve(ref)
//   outage            submit -> definite refusal; status/reconcile -> unknown (the harness is unreachable)
//   ambiguousSubmit   'delivered' (turn created, reply lost) | 'lost' (nothing created, reply lost): submit answers { accepted:false, ambiguous:true }
//   ambiguousOnce     only the FIRST submit is ambiguous (then the harness behaves)
//   duplicateDelivery the transport delivers every submit TWICE (at-least-once); an idempotent harness must still run ONE turn
//   idempotent        (default true) false = a buggy harness that starts a second turn for a duplicate: proves the suite catches it
//   startDelayMs      a turn is `queued` until this much clock time passed since accept, then `started`/`running`
//   turnMs            clock time a running turn needs to complete (default 1000)
//   blindReconcile    reconcile -> unknown even when reachable (a harness that cannot read its own history)
//   queueOnly         submit -> { accepted:true, queue_receipt } with NO native_turn_ref: the turn is created only when the harness gets to it
//                     (queueMs of clock time after accept, default 1000); until then status({queue_receipt}) is `queued` and reconcile is
//                     found {queued:true, queue_receipt}; once observed the same calls return the native_turn_ref
//   ambiguousSubmit   also 'delivered' with queueOnly: the message IS queued but the reply (the receipt) is lost
//   h.crash()         simulate the CALLER's process dying (the harness keeps its queue/turns): used with a persisted shim state to prove restart safety
//   Keys: submissions are keyed by delivery_ref (message_ref is an alias).
import { randomUUID } from 'node:crypto';

export class FakeAdapterHarness {
  constructor(opts = {}) {
    this.o = { busy: false, approvalWait: false, outage: false, ambiguousSubmit: false, duplicateDelivery: false, idempotent: true, startDelayMs: 0, turnMs: 1000, blindReconcile: false, busyWhileRunning: true, queueOnly: false, queueMs: 1000, ...opts };
    this.clock = 0; this.turns = []; this.byMsg = new Map(); this.queue = new Map(); this.submitCalls = 0; this.crashes = 0; this.name = 'fake';
  }
  set(o) { Object.assign(this.o, o); return this; }
  advance(ms) { this.clock += ms; return this; }
  _phase(t) {
    if (t.failed) return { status: 'failed' };
    if (this.clock - t.acceptedAt < this.o.startDelayMs) return { status: 'queued' };
    if (t.needsApproval && !t.approved) return { status: 'running', detail: 'approval_wait' };
    const base = Math.max(t.acceptedAt + this.o.startDelayMs, t.approvedAt || 0);
    if (this.clock - base >= this.o.turnMs) return { status: 'completed' };
    return { status: this.clock === base ? 'started' : 'running' };
  }
  crash() { this.crashes++; return this; }
  // a queued entry becomes a native turn once the harness gets to it (clock-driven, deterministic); returns the entry
  _observe(q) {
    if (q && !q.turn && this.clock - q.acceptedAt >= this.o.queueMs) { q.turn = this._create(q.identity, q.delivery_ref); q.turn.acceptedAt = q.acceptedAt + this.o.queueMs; }
    return q;
  }
  _running() { for (const q of this.queue.values()) this._observe(q); if ([...this.queue.values()].some((q) => !q.turn)) return true;
    return this.turns.some((t) => ['queued', 'started', 'running'].includes(this._phase(t).status)); }
  _create(identity, message_ref) {
    const t = { ref: `turn-${randomUUID().slice(0, 8)}`, identity, message_ref, acceptedAt: this.clock, needsApproval: !!this.o.approvalWait, approved: false };
    this.turns.push(t); this.byMsg.set(`${identity}|${message_ref}`, t); return t;
  }
  async submit(args) {
    const { identity, prompt_ref } = args; const message_ref = args.delivery_ref ?? args.message_ref;
    this.submitCalls++;
    if (typeof prompt_ref !== 'string' || !prompt_ref) return { accepted: false, error: 'bad prompt_ref' };
    if (this.o.outage) return { accepted: false, error: 'harness_unreachable' };
    const n = this.o.duplicateDelivery ? 2 : 1; let last;
    for (let i = 0; i < n; i++) last = this._once(identity, message_ref);
    return last;
  }
  _once(identity, message_ref) {
    const key = `${identity}|${message_ref}`;
    if (this.o.queueOnly) {
      const q0 = this.queue.get(key); if (this.o.idempotent && q0) return { accepted: true, queue_receipt: q0.receipt };
      if (this.o.busy || (this.o.busyWhileRunning && this._running())) return { accepted: false, busy: true };
      const amb0 = this.o.ambiguousSubmit; if (amb0 && this.o.ambiguousOnce) this.o.ambiguousSubmit = false;
      if (amb0 === 'lost') return { accepted: false, ambiguous: true, error: 'reply_lost' };
      const q = { receipt: `q-${randomUUID().slice(0, 8)}`, identity, delivery_ref: message_ref, acceptedAt: this.clock, turn: null }; this.queue.set(key, q);
      if (amb0 === 'delivered') return { accepted: false, ambiguous: true, error: 'reply_lost' };
      return { accepted: true, queue_receipt: q.receipt };
    }
    if (this.o.idempotent && this.byMsg.has(key)) return { accepted: true, native_turn_ref: this.byMsg.get(key).ref };
    if (this.o.busy || (this.o.busyWhileRunning && this._running())) return { accepted: false, busy: true };
    const amb = this.o.ambiguousSubmit; if (amb && this.o.ambiguousOnce) this.o.ambiguousSubmit = false;
    if (amb === 'lost') return { accepted: false, ambiguous: true, error: 'reply_lost' };
    const t = this._create(identity, message_ref);
    if (amb === 'delivered') return { accepted: false, ambiguous: true, error: 'reply_lost' };
    return { accepted: true, native_turn_ref: t.ref };
  }
  async status({ native_turn_ref, queue_receipt } = {}) {
    if (this.o.outage) return { status: 'unknown' };
    if (!native_turn_ref && queue_receipt) {
      const q = [...this.queue.values()].find((x) => x.receipt === queue_receipt); if (!q) return { status: 'unknown' };
      this._observe(q); return q.turn ? { ...this._phase(q.turn), native_turn_ref: q.turn.ref } : { status: 'queued' };
    }
    const t = this.turns.find((x) => x.ref === native_turn_ref); return t ? this._phase(t) : { status: 'unknown' };
  }
  async reconcile(a) {
    const { identity } = a; const message_ref = a.delivery_ref ?? a.message_ref;
    if (this.o.outage || this.o.blindReconcile) return { result: 'unknown' };
    const q = this.queue.get(`${identity}|${message_ref}`);
    if (q) { this._observe(q); return q.turn ? { result: 'found', native_turn_ref: q.turn.ref, queue_receipt: q.receipt } : { result: 'found', queued: true, queue_receipt: q.receipt }; }
    const t = this.byMsg.get(`${identity}|${message_ref}`); return t ? { result: 'found', native_turn_ref: t.ref } : { result: 'absent' };
  }
  capabilities() { return { wake_loaded: 'yes', wake_busy: this.o.busy ? 'queue_only' : 'no', wake_unloaded: 'no', wake_app_closed: 'no' }; }
  approve(ref) { const t = this.turns.find((x) => x.ref === ref); if (t) { t.approved = true; t.approvedAt = this.clock; } }
}
