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
import { randomUUID } from 'node:crypto';

export class FakeAdapterHarness {
  constructor(opts = {}) {
    this.o = { busy: false, approvalWait: false, outage: false, ambiguousSubmit: false, duplicateDelivery: false, idempotent: true, startDelayMs: 0, turnMs: 1000, blindReconcile: false, busyWhileRunning: true, ...opts };
    this.clock = 0; this.turns = []; this.byMsg = new Map(); this.submitCalls = 0; this.name = 'fake';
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
  _running() { return this.turns.some((t) => ['queued', 'started', 'running'].includes(this._phase(t).status)); }
  _create(identity, message_ref) {
    const t = { ref: `turn-${randomUUID().slice(0, 8)}`, identity, message_ref, acceptedAt: this.clock, needsApproval: !!this.o.approvalWait, approved: false };
    this.turns.push(t); this.byMsg.set(`${identity}|${message_ref}`, t); return t;
  }
  async submit({ identity, message_ref, prompt_ref }) {
    this.submitCalls++;
    if (typeof prompt_ref !== 'string' || !prompt_ref) return { accepted: false, error: 'bad prompt_ref' };
    if (this.o.outage) return { accepted: false, error: 'harness_unreachable' };
    const n = this.o.duplicateDelivery ? 2 : 1; let last;
    for (let i = 0; i < n; i++) last = this._once(identity, message_ref);
    return last;
  }
  _once(identity, message_ref) {
    const key = `${identity}|${message_ref}`;
    if (this.o.idempotent && this.byMsg.has(key)) return { accepted: true, native_turn_ref: this.byMsg.get(key).ref };
    if (this.o.busy || (this.o.busyWhileRunning && this._running())) return { accepted: false, busy: true };
    const amb = this.o.ambiguousSubmit; if (amb && this.o.ambiguousOnce) this.o.ambiguousSubmit = false;
    if (amb === 'lost') return { accepted: false, ambiguous: true, error: 'reply_lost' };
    const t = this._create(identity, message_ref);
    if (amb === 'delivered') return { accepted: false, ambiguous: true, error: 'reply_lost' };
    return { accepted: true, native_turn_ref: t.ref };
  }
  async status({ native_turn_ref }) {
    if (this.o.outage) return { status: 'unknown' };
    const t = this.turns.find((x) => x.ref === native_turn_ref); return t ? this._phase(t) : { status: 'unknown' };
  }
  async reconcile({ identity, message_ref }) {
    if (this.o.outage || this.o.blindReconcile) return { result: 'unknown' };
    const t = this.byMsg.get(`${identity}|${message_ref}`); return t ? { result: 'found', native_turn_ref: t.ref } : { result: 'absent' };
  }
  capabilities() { return { wake_loaded: 'yes', wake_busy: this.o.busy ? 'queue_only' : 'no', wake_unloaded: 'no', wake_app_closed: 'no' }; }
  approve(ref) { const t = this.turns.find((x) => x.ref === ref); if (t) { t.approved = true; t.approvedAt = this.clock; } }
}
