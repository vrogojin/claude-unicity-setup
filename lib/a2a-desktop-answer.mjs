// a2a-desktop-answer.mjs — worker-side consumer of the answer a Codex DESKTOP session wrote through `a2a_reply` (docs/a2a-codex-desktop.md, section "Answer consumer").
//
// The Desktop adapter only queues a pointer; the session answers through the MCP tools, and `replyMessage` (a2a-codex-lib.mjs) publishes ONE create-once, cycle-stamped answer file
// `session-answers/<msgId>.json`. This class is the worker's side of that file, in the worker's async-wait protocol (`async`, `awaitAnswer`, `reconcile`, `answerWindowMs`):
// the answer becomes the normal result the worker settles (`markConsumed` -> `afterFinished` -> relay-confirmed reply). It never sends, queues or reads a prompt.
// The wait/close lifecycle is the shared one (a2a-answer-window.mjs, CodexDeliveries.closeWindow); only the acceptance rule and the pointer release are Desktop's.
//
// Rules (the session adapter's answer-file rules, plus the Desktop receipt):
//   * an answer counts only if ALL hold: a delivery record bound to the Desktop thread that read the pointer (`desktopMarker`, `readTurnId`), a CLAIM receipt for that marker
//     (thread AND turn equal, not a body-less duplicate read), a cycle STAMP (`replyMessage` always writes one), `answerRead` (cycle, owner, identity binding) says 'answer', and
//     `owner` == that thread. Anything else is not relayed; the reason is logged once. Threat model: a process of the SAME user that can copy `inc`/`gen` out of
//     codex-deliveries and forge the claim-receipt state can forge an answer; that is outside the model (the same holds for every file-based harness).
//   * ONE read, ONE decision: the object returned is the one the decision was made on; the file is create-once, so it can never change afterwards.
//   * exactly once: this class relays nothing itself. The worker records the answer through its single `markConsumed` (inbox stage `finished`, idempotent) and queues the reply by
//     the record's id; a crash anywhere in between re-reads the SAME immutable answer in `reconcile` and the inbox state machine decides, so a reply is never relayed twice.
//   * the window is closed by a create-once TOMBSTONE under the delivery lock, only for the cycle this wait started with (a moved delivery is E_FENCE, never closed by an old waiter);
//     a failed closure is retried, then reported as `timeout` (ambiguous, outcome UNKNOWN), never dropped. The worker never re-runs a timed-out message.
//   * a window that ends with the pointer never read RELEASES the delivery (#104's `releaseAccepted`: nonce revoked, `released` tombstone), so later deliveries on that thread are not
//     answered busy forever and the pointer is never resent.
//   * never resend on an unknown outcome: `reconcile` cannot observe the Desktop thread, so without an answer or tombstone it answers `pending` (keep waiting), never `absent`.
//     An operator requeue after a window close ends ambiguous again: the Desktop adapter never starts a new cycle for a delivery it already sent.

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CodexDeliveries } from './a2a-codex-lib.mjs';
import { answerRead, createOnceFile, cycleStamp, iso, HEX64 } from './a2a-bridge-lib.mjs';
import { Waiters, answerWindow } from './a2a-answer-window.mjs';
import { claimReceipt, pickupReceipt, scanRecords } from './a2a-desktop-state.mjs';
import { releaseAccepted } from './a2a-adapters/codex-desktop-receipt.mjs';
import { inboxRootFor } from './a2a-inbox.mjs';

// the cycle {inc, gen} an answer's OWN stamp names (what the worker records in markConsumed); null for an unstamped answer
const cycleOf = (a) => (a.cycle && typeof a.cycle.inc === 'string' && Number.isInteger(a.cycle.gen) ? { inc: a.cycle.inc, gen: a.cycle.gen } : null);
const NO_ANSWER = 'no answer from the session within the window';

// The worker-facing answer consumer for Desktop deliveries. cfg: {answerTimeoutSec, pollMs, maxInFlight, closeRetries, closePauseMs};
// ctx: {project, stateDir (the Desktop adapter's state dir: claim receipts live there), adapter (the CodexDesktopAdapter, for the gate release), log, createOnce (fault-injection seam)}.
export class DesktopAnswerConsumer {
  constructor(cfg = {}, ctx = {}) {
    this.cfg = cfg; this.ctx = ctx; this.async = true; this.name = 'codex-desktop-answers';
    this.maxInFlight = Number(cfg.maxInFlight) > 0 ? Number(cfg.maxInFlight) : 5;
    this.answerTimeoutMs = (Number(cfg.answerTimeoutSec) || 900) * 1000;
    this.cd = new CodexDeliveries(inboxRootFor(ctx.project)); this.waiters = new Waiters(Number(cfg.pollMs) > 0 ? Number(cfg.pollMs) : 500); this.logged = new Set();
  }
  // where the session's answer for this delivery is published; only a full 64-hex message id names a file
  answerPath(msgId) { if (!HEX64.test(String(msgId))) throw new Error('bad message id'); return join(this.cd.dirs.answers, `${msgId}.json`); }
  // the answer window: the configured one, else the worker's per-message timeout
  answerWindowMs(timeoutMs) { return this.cfg.answerTimeoutSec ? this.answerTimeoutMs : (timeoutMs || this.answerTimeoutMs); }
  reject(msgId, why) { const k = `${msgId}|${why}`; if (this.logged.has(k)) return null; this.logged.add(k); this.ctx.log?.(`desktop answer ${msgId.slice(0, 10)}: not relayed (${why})`); return null; }

  // null (nothing, or something that does not count: logged) | {tombstone:true} | the accepted answer document
  readAnswer(msgId) {
    const d = this.cd.get(msgId); const r = answerRead(this.answerPath(msgId), this.ctx.project, d);
    if (r.kind === 'tombstone') return { tombstone: true };
    if (r.kind !== 'answer') return r.kind === 'none' ? null : this.reject(msgId, `answer file is ${r.kind}`);
    if (!d || !d.desktopMarker || !d.readTurnId) return this.reject(msgId, 'no claimed read for this delivery');
    if (!cycleOf(r.answer)) return this.reject(msgId, 'answer carries no delivery-cycle stamp');
    const rc = claimReceipt(this.ctx.stateDir, d.desktopMarker, d.threadId);
    if (!rc || rc.turnId !== d.readTurnId) return this.reject(msgId, 'claim receipt missing, unreadable or not the reading turn (is the worker and the MCP server using the same A2A_DESKTOP_STATE_DIR?)');
    if (r.answer.owner !== d.threadId) return this.reject(msgId, 'answer written by another thread');
    return r.answer;
  }

  // The worker's wait for the answer. completed | timeout (no answer, or the closure outcome is unknown) | cancelled. A delivery that moved under the wait throws E_FENCE.
  async awaitAnswer({ msgId, timeoutMs, base }) {
    this.answerPath(msgId);   // a message id that is not a full 64-hex id fails here, before any wait or file
    const out = base || { status: 'failed', turnId: msgId, threadId: 'codex-desktop', text: '', error: '', startedAt: iso(), session: { sessionId: 'codex-desktop', created: true } };
    const win = Number(timeoutMs) > 0 ? Math.min(Number(timeoutMs), this.answerWindowMs(timeoutMs)) : this.answerWindowMs(timeoutMs);
    let cycle = cycleStamp(this.cd.get(msgId));   // the cycle this wait belongs to (adopted on first sight when the pointer is not read yet)
    const probe = () => { cycle = cycle || cycleStamp(this.cd.get(msgId)); return this.readAnswer(msgId); };
    const w = await answerWindow({ waiters: this.waiters, probe, ms: win, watchDir: this.cd.dirs.answers, retries: this.cfg.closeRetries, pauseMs: this.cfg.closePauseMs, close: () => this.closeWindow(msgId, cycle) });
    if (w.kind === 'cancelled') return { ...out, status: 'cancelled', error: 'adapter closed', finishedAt: iso() };
    if (w.kind === 'unknown') { try { this.cd.markClosed(msgId, 'window_close_failed'); } catch {} return { ...out, status: 'timeout', error: w.error, finishedAt: iso() }; }
    if (w.kind === 'closed') return { ...out, status: 'timeout', error: NO_ANSWER, finishedAt: iso() };
    try { this.cd.markClosed(msgId, 'answered_closed'); } catch {}
    const a = w.answer; return { ...out, status: 'completed', text: String(a.text ?? ''), answerCycle: cycleOf(a), firstActivityAt: a.readAt || a.repliedAt || null, finishedAt: iso() };
  }
  // ONE closing attempt (answerWindow retries a failure): tombstone under the delivery lock, then release the per-thread gate when the pointer was never read. Idempotent.
  closeWindow(msgId, cycle) {
    const r = this.cd.closeWindow({ msgId, cycle, file: this.answerPath(msgId), createOnce: this.ctx.createOnce || createOnceFile });
    if (!r) throw Object.assign(new Error('delivery_superseded: the delivery cycle changed while this wait ran; the window is not this wait\'s to close'), { code: 'E_FENCE', kind: 'delivery' });
    const got = this.readAnswer(msgId);
    if (got && got.tombstone) this.releaseGate(msgId);
    return got;
  }
  // The window closed and the pointer was never picked up: release the delivery with #104's operator-release primitive (nonce revoked first, then the `released` tombstone), so the
  // per-thread gate lets later deliveries through and the pointer is never resent. Needs ctx.adapter (the CodexDesktopAdapter the worker composes with this consumer). Idempotent.
  releaseGate(msgId) {
    const dir = this.ctx.stateDir; if (!this.ctx.adapter || !dir) return;
    const s = scanRecords(dir); if (!s.ok) throw new Error('desktop state unreadable');
    const e = s.entries.find((x) => x.rec && x.rec.dref === msgId);
    if (e && !pickupReceipt(dir, e.marker)) releaseAccepted(this.ctx.adapter, e.marker);
  }

  // READ-ONLY after a worker crash. The Desktop thread cannot be observed, so "not started" is never concluded: pending = keep waiting for the answer window, never re-run.
  reconcile({ msgId }) {
    const got = this.readAnswer(msgId);
    if (got && !got.tombstone) return { found: true, completed: true, text: String(got.text ?? ''), turnId: msgId, answerCycle: cycleOf(got) };
    return got ? { found: true, completed: false } : { found: true, completed: false, pending: true };
  }
  // the adapter closes: every outstanding wait is cancelled (a closed adapter never closes an answer window)
  close() { this.waiters.close(); }
}

// Doctor check (read-only): the worker's `codexDesktop.stateDir` and the `A2A_DESKTOP_STATE_DIR` of an MCP server in the project's `.mcp.json` must be the same directory, otherwise
// no nonce verifies, every answer is ignored and every message ends ambiguous. -> null (consistent, or either side is not configured here) | {worker, mcp}.
export function desktopStateDirMismatch(project) {
  const j = (f) => { try { return JSON.parse(readFileSync(join(project, f), 'utf-8')); } catch { return null; } };
  const worker = j('.claude/agent/a2a-wake.json')?.codexDesktop?.stateDir; const servers = j('.mcp.json')?.mcpServers;
  const mcp = servers && typeof servers === 'object' ? Object.values(servers).map((s) => s && s.env && s.env.A2A_DESKTOP_STATE_DIR).find((v) => typeof v === 'string') : null;
  return typeof worker === 'string' && typeof mcp === 'string' && resolve(worker) !== resolve(mcp) ? { worker, mcp } : null;
}
