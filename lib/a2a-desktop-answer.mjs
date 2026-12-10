// a2a-desktop-answer.mjs — worker-side consumer of the answer a Codex DESKTOP thread wrote through `a2a_reply` (docs/codex-desktop-experimental.md).
//
// The Desktop adapter only queues a pointer; the thread answers through the MCP tools and desktopReply (a2a-desktop-receipt.mjs) publishes ONE create-once answer
// file `session-answers/<msgId>.json` stamped {owner: thread, turn, marker}. This class is the worker's side of that file, in the worker's async-wait protocol
// (`async`, `awaitAnswer`, `reconcile`, `answerWindowMs`): the answer becomes the normal result the worker settles (`markConsumed` -> relay-confirmed reply).
//
// Rules:
//   * an answer counts only if ALL hold: its marker is THIS delivery's marker, a CLAIM receipt for that marker exists whose thread AND turn equal the answer's
//     `owner` and `turn` (not a body-less duplicate pickup), the owner is the bound thread, and `answerRead` (identity binding) says 'answer'. Anything else
//     (a hand-written file, another thread, another turn, an answer before any claim) is ignored, never relayed.
//   * ONE read, ONE decision; the file is create-once, so it never changes afterwards. This class relays nothing itself (the worker's single markConsumed
//     does, idempotently), so a crash anywhere re-reads the SAME answer in `reconcile` and the inbox state machine decides: never relayed twice.
//   * a window that ends without an answer is closed by a create-once TOMBSTONE (a racing reply that links first wins); the worker then marks the message
//     ambiguous and never re-runs it. A tombstone that cannot be written still ends the wait as a timeout (desktopReply refuses an ambiguous message).
//   * never resend on an unknown outcome: without an answer or tombstone `reconcile` answers `pending` (keep waiting), never `absent`.
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { answerRead, answerFileOf, createOnceFile, iso } from './a2a-bridge-lib.mjs';
import { claimReceipt } from './a2a-desktop-state.mjs';

const CANCELLED = Symbol('cancelled');
const NO_ANSWER = 'no answer from the session within the window';

// The worker's view of Desktop answers. cfg: {answerTimeoutSec, pollMs, maxInFlight}; ctx: {project, stateDir, threadId (bound thread), markerOf(msgId)}.
export class DesktopAnswerConsumer {
  constructor(cfg = {}, ctx = {}) {
    this.cfg = cfg; this.ctx = ctx; this.async = true;
    this.maxInFlight = Number(cfg.maxInFlight) > 0 ? Number(cfg.maxInFlight) : 5;
    this.answerTimeoutMs = (Number(cfg.answerTimeoutSec) || 900) * 1000; this.pollMs = Number(cfg.pollMs) > 0 ? Number(cfg.pollMs) : 500;
    this.waits = new Set();
  }
  answerPath(msgId) { return answerFileOf(this.ctx.project, msgId); }
  answerWindowMs(timeoutMs) { return this.cfg.answerTimeoutSec ? this.answerTimeoutMs : (timeoutMs || this.answerTimeoutMs); }

  // {answer} | {tombstone:true} | null (nothing, or something that does not count)
  readAnswer(msgId) {
    const r = answerRead(this.answerPath(msgId), this.ctx.project);
    if (r.kind === 'tombstone') return { tombstone: true };
    if (r.kind !== 'answer') return null;
    const a = r.answer; const marker = typeof this.ctx.markerOf === 'function' ? this.ctx.markerOf(msgId) : null;
    if (!a || !marker || a.marker !== marker || typeof a.owner !== 'string' || a.owner !== this.ctx.threadId) return null;
    const rc = claimReceipt(this.ctx.stateDir, marker, a.owner);
    if (!rc || rc.duplicate === true || rc.turnId !== a.turn) return null;
    return { answer: a };
  }

  async awaitAnswer({ msgId, timeoutMs, base }) {
    const out = base || { status: 'failed', turnId: msgId, threadId: 'codex-desktop', text: '', error: '', startedAt: iso(), session: { sessionId: 'codex-desktop', created: true } };
    const win = Number(timeoutMs) > 0 ? Math.min(Number(timeoutMs), this.answerWindowMs(timeoutMs)) : this.answerWindowMs(timeoutMs);
    let got = await this.waitFor(() => this.readAnswer(msgId), win);
    if (got === CANCELLED) return { ...out, status: 'cancelled', error: 'adapter closed', finishedAt: iso() };
    if (!got) {   // close the window: a reply that links first wins and is relayed; a tombstone that links first makes the reply refuse
      try { mkdirSync(dirname(this.answerPath(msgId)), { recursive: true, mode: 0o700 }); if (!createOnceFile(this.answerPath(msgId), JSON.stringify({ tombstone: true, closedAt: iso() }))) got = this.readAnswer(msgId); } catch { got = null; }
    }
    if (!got || got.tombstone) return { ...out, status: 'timeout', error: NO_ANSWER, finishedAt: iso() };
    const a = got.answer;
    return { ...out, status: 'completed', text: String(a.text ?? ''), answerCycle: null, firstActivityAt: a.readAt || a.repliedAt || null, finishedAt: iso() };
  }

  // READ-ONLY after a worker crash: answer -> completed; tombstone -> closed; nothing -> pending (keep waiting, never re-run).
  reconcile({ msgId }) {
    const got = this.readAnswer(msgId);
    if (got && got.answer) return { found: true, completed: true, text: String(got.answer.text ?? ''), turnId: msgId, answerCycle: null };
    return got ? { found: true, completed: false } : { found: true, completed: false, pending: true };
  }

  // poll `probe` every pollMs until it returns something truthy, `ms` passes (null) or close() runs (CANCELLED)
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
