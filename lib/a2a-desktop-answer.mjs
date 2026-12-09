// a2a-desktop-answer.mjs — worker-side consumer of the answer a Codex DESKTOP session wrote through `a2a_reply` (docs/a2a-codex-desktop.md, section "Answer consumer").
//
// The Desktop adapter only queues a pointer; the session answers through the MCP tools, and `replyMessage` (a2a-codex-lib.mjs) publishes ONE create-once answer file
// `session-answers/<msgId>.json`. This class is the worker's side of that file, in the worker's async-wait protocol (`async`, `awaitAnswer`, `reconcile`, `answerWindowMs`):
// the answer becomes the normal result the worker settles (`markConsumed` -> `afterFinished` -> relay-confirmed reply). It never sends, queues or reads a prompt.
//
// Rules (the session adapter's answer-file rules, plus the Desktop receipt):
//   * an answer counts only if ALL hold: a delivery record bound to the Desktop thread that read the pointer (`desktopMarker`, `readTurnId`), a CLAIM receipt for that marker
//     (thread AND turn equal, not a body-less duplicate read), and `answerRead` (cycle stamp, owner, identity binding) says 'answer' with `owner` == that thread.
//     Anything else is ignored, never relayed (a file written by hand, by another thread, for another delivery cycle, or before any claim).
//   * ONE read, ONE decision: the object returned is the one the decision was made on; the file is create-once, so it can never change afterwards.
//   * exactly once: this class relays nothing itself. The worker records the answer through its single `markConsumed` (inbox stage `finished`, idempotent) and queues the reply by
//     the record's id; a crash anywhere in between re-reads the SAME immutable answer in `reconcile` and the inbox state machine decides, so a reply is never relayed twice.
//   * a window that ends without an answer is closed by a create-once TOMBSTONE (whoever links first wins against a racing reply); the worker then marks the message ambiguous and
//     never re-runs it. A reply after the tombstone is refused by `replyMessage`.
//   * never resend on an unknown outcome: `reconcile` cannot observe the Desktop thread, so without an answer or tombstone it answers `pending` (keep waiting), never `absent`.

import { join } from 'node:path';
import { CodexDeliveries, stamp } from './a2a-codex-lib.mjs';
import { answerRead, createOnceFile, cycleStamp, iso } from './a2a-bridge-lib.mjs';
import { claimReceipt } from './a2a-desktop-state.mjs';
import { inboxRootFor } from './a2a-inbox.mjs';

const CANCELLED = Symbol('cancelled');
// the cycle {inc, gen} the answer's OWN stamp names (what the worker records in markConsumed)
const cycleOf = (a) => (a.cycle && typeof a.cycle.inc === 'string' && Number.isInteger(a.cycle.gen) ? { inc: a.cycle.inc, gen: a.cycle.gen } : null);
const NO_ANSWER = 'no answer from the session within the window';

export class DesktopAnswerConsumer {
  // cfg: {answerTimeoutSec, pollMs, maxInFlight}; ctx: {project, stateDir (the Desktop adapter's state dir: claim receipts live there)}
  constructor(cfg = {}, ctx = {}) {
    this.cfg = cfg; this.ctx = ctx; this.async = true;
    this.maxInFlight = Number(cfg.maxInFlight) > 0 ? Number(cfg.maxInFlight) : 5;
    this.answerTimeoutMs = (Number(cfg.answerTimeoutSec) || 900) * 1000; this.pollMs = Number(cfg.pollMs) > 0 ? Number(cfg.pollMs) : 500;
    this.cd = new CodexDeliveries(inboxRootFor(ctx.project)); this.waits = new Set();
  }
  answerPath(msgId) { return join(this.cd.dirs.answers, `${msgId}.json`); }
  answerWindowMs(timeoutMs) { return this.cfg.answerTimeoutSec ? this.answerTimeoutMs : (timeoutMs || this.answerTimeoutMs); }

  // {answer} | {tombstone:true} | null (nothing, or something that does not count)
  readAnswer(msgId) {
    const d = this.cd.get(msgId); const r = answerRead(this.answerPath(msgId), this.ctx.project, d);
    if (r.kind === 'tombstone') return { tombstone: true };
    if (r.kind !== 'answer' || !d || !d.desktopMarker || !d.readTurnId) return null;
    const rc = claimReceipt(this.ctx.stateDir, d.desktopMarker, d.threadId);
    if (!rc || rc.duplicate === true || rc.turnId !== d.readTurnId || r.answer.owner !== d.threadId) return null;
    return { answer: r.answer };
  }

  async awaitAnswer({ msgId, timeoutMs, base }) {
    const out = base || { status: 'failed', turnId: msgId, threadId: 'codex-desktop', text: '', error: '', startedAt: iso(), session: { sessionId: 'codex-desktop', created: true } };
    const win = Number(timeoutMs) > 0 ? Math.min(Number(timeoutMs), this.answerWindowMs(timeoutMs)) : this.answerWindowMs(timeoutMs);
    let got = await this.waitFor(() => this.readAnswer(msgId), win);
    if (got === CANCELLED) return { ...out, status: 'cancelled', error: 'adapter closed', finishedAt: iso() };
    if (!got) {   // close the window; a reply that links first wins and is relayed, a tombstone that links first makes the reply refuse
      // a tombstone that cannot be written (disk full, unsafe dir) still ends the wait as a timeout: the worker marks the message ambiguous, and replyMessage refuses an ambiguous message
      try { if (!createOnceFile(this.answerPath(msgId), JSON.stringify({ tombstone: true, closedAt: iso(), ...(cycleStamp(this.cd.get(msgId)) || {}) }))) got = this.readAnswer(msgId); } catch { got = null; }
    }
    if (!got || got.tombstone) { this.closeDelivery(msgId, 'window_closed'); return { ...out, status: 'timeout', error: NO_ANSWER, finishedAt: iso() }; }
    this.closeDelivery(msgId, 'answered_closed');
    const a = got.answer;
    return { ...out, status: 'completed', text: String(a.text ?? ''), answerCycle: cycleOf(a), firstActivityAt: a.readAt || a.repliedAt || null, finishedAt: iso() };
  }
  closeDelivery(msgId, stage) { try { this.cd.update(msgId, (r) => { r.state = 'closed'; return stamp(r, stage); }); } catch {} }

  // READ-ONLY after a worker crash. The Desktop thread cannot be observed, so "not started" is never concluded: pending = keep waiting for the answer window, never re-run.
  reconcile({ msgId }) {
    const got = this.readAnswer(msgId);
    if (got && got.answer) return { found: true, completed: true, text: String(got.answer.text ?? ''), turnId: msgId, answerCycle: cycleOf(got.answer) };
    return got ? { found: true, completed: false } : { found: true, completed: false, pending: true };
  }

  waitFor(probe, ms) {
    return new Promise((resolve) => {
      let t = null; let iv = null; let done = false;
      const fin = (v) => { if (done) return; done = true; clearTimeout(t); clearInterval(iv); this.waits.delete(cancel); resolve(v); };
      const cancel = () => fin(CANCELLED); this.waits.add(cancel);
      const check = () => { try { const v = probe(); if (v) fin(v); } catch {} };
      iv = setInterval(check, this.pollMs); t = setTimeout(() => fin(null), ms); check();
    });
  }
  close() { for (const c of [...this.waits]) c(); }
}
