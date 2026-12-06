// session.mjs — worker adapter for an INTERACTIVE Claude Code session reached through the per-host bridge.
//
// The "turn" here is not spawned by us: the bridge sends a short pointer to the registered session
// (Claude Code cross-session messaging), the session wakes, reads the message with
// `a2a-session.mjs read`, and answers with `a2a-session.mjs reply`. This adapter only
//   1. stores the prompt locally (0600) where `read` serves it — peer text never travels through the bridge,
//   2. creates ONE durable delivery record for the bridge (create-once, so retries never double-send),
//   3. waits for the bridge to confirm the pointer reached the session (→ onStarted),
//   4. waits for the session's answer file.
//
// Semantics (same contract as the claude/codex adapters, see docs/a2a-wake.md):
//   * pointer never confirmed delivered → status `failed` with startedAt:null  → worker retries (safe: nothing was seen)
//   * pointer delivered but no answer within answerTimeout → `timeout` → record becomes `ambiguous`, NEVER re-run
//   * answer file is create-once: a session that replies twice cannot produce a second reply

import { readFileSync, mkdirSync, watch } from 'node:fs';
import { join } from 'node:path';
import { BridgeStore, liveSession, iso, answerStatusRead, listDebris, debrisTtlMs, activeOwner, deliveryOwnerEvidence, fenceOf, sameGen, windowNeedsHeal } from '../a2a-bridge-lib.mjs';

export const TESTED_VERSION = 'bridge-1';
const CANCELLED = Symbol('cancelled');
const POLL_LOCK = 100; const SLICE_LOCK = 100;

export function validateConfig(cfg = {}) {
  const errs = [];
  for (const k of ['answerTimeoutSec', 'deliveryTimeoutSec']) if (cfg[k] !== undefined && !(Number(cfg[k]) > 0)) errs.push(`bridge.${k} must be a positive number`);
  if (cfg.permissionMode || cfg.dangerouslySkipPermissions) errs.push('permission settings are not configured per worker for the session harness — the bridge courier mode is set in bridge.json');
  return errs;
}

export const sessionDirs = (inboxRoot) => ({ prompts: join(inboxRoot, 'session-prompts'), answers: join(inboxRoot, 'session-answers') });

export class SessionAdapter {
  constructor(cfg = {}, workspace, ctx = {}) {
    this.cfg = cfg; this.workspace = workspace; this.name = 'session'; this.ctx = ctx;   // ctx: {project, selfHex, inboxRoot}
    this.store = new BridgeStore();
    this.answerTimeoutMs = (Number(cfg.answerTimeoutSec) || 900) * 1000;
    this.deliveryTimeoutMs = (Number(cfg.deliveryTimeoutSec) || 420) * 1000;   // must cover the bridge's own retry/backoff span
    this.waits = new Set();   // cancel functions of every outstanding wait: close() resolves them all (a closed adapter never closes an answer window)
    this.async = true;                                                         // runTurn returns `pending` once the pointer landed; the answer is awaited separately
    this.maxInFlight = Number(cfg.maxInFlight) > 0 ? Number(cfg.maxInFlight) : 5;
    this.dirs = sessionDirs(ctx.inboxRoot); this.dirs.answersAndDeliveries = this.store.deliveries;
    mkdirSync(this.dirs.prompts, { recursive: true, mode: 0o700 }); mkdirSync(this.dirs.answers, { recursive: true, mode: 0o700 });
  }

  ready() {
    const errs = validateConfig(this.cfg);
    if (errs.length) return { ok: false, reason: errs.join('; ') };
    const st = this.store.status();
    if (!st || !st.alive) return { ok: false, reason: 'bridge_not_running (start it: node lib/a2a-bridge.mjs start)' };
    const e = this.store.entryFor(this.ctx.selfHex);
    if (!e) return { ok: false, reason: 'not_registered_with_bridge (run: a2a-bridge.sh register)' };
    if (e.project !== this.ctx.project) return { ok: false, reason: 'registered_for_a_different_project' };
    const l = liveSession(e);
    if (!l.ok) return { ok: false, reason: `${l.reason} (the registered interactive session is gone; re-register from the new session)` };
    return { ok: true, version: TESTED_VERSION, versionMatch: true, tested: TESTED_VERSION, sessionName: l.name, sessionStatus: l.status };
  }
  async provision(session) { return { ...(session || {}), sessionId: 'bridge', created: true }; }

  // The answer must reach the CLI through a file or a QUOTED heredoc — never interpolated into a shell string (peer text may be quoted in it).
  replyHow(msgId) { const id = msgId.slice(0, 20); return { reply: `node ${this.ctx.lib}/a2a-session.mjs reply ${id} --text-file - <<'A2A_ANSWER'\n<your answer, plain text>\nA2A_ANSWER`, ack: `node ${this.ctx.lib}/a2a-session.mjs ack ${id}` }; }

  answerPath(msgId) { return join(this.dirs.answers, `${msgId}.json`); }
  // An answer recorded under an identity-profile binding carries the owner session that wrote it; a binding that has since moved to another native
  // session (or a missing stamp under a binding) means the answer is from a PREVIOUS owner: it is never used (treated as absent -> window ends, held).
  // `rec` = the current delivery record (fresh read by default): a tombstone/marker stamped with an OLDER delivery cycle than `rec` is stale and does not exist for this reader.
  // ONE read, ONE decision: the object returned is the one the validity decision was made on (answerStatusRead), never a second read of the path.
  readState(msgId, rec = this.store.getDelivery(this.store.keyFor(msgId, this.ctx.selfHex))) { return answerStatusRead(this.answerPath(msgId), this.ctx.project, rec); }   // the ONE shared predicate: marker/tombstone = closed, a previous owner's / another cycle's answer = open
  readAnswer(msgId, rec) {
    const { status, answer } = this.readState(msgId, rec);
    if (status === 'closed' || status === 'tombstone') return { tombstone: true };
    return status === 'answered' && answer && typeof answer === 'object' ? answer : null;
  }

  async runTurn({ prompt, msgId, onStarted, timeoutMs, meta = {}, guard }) {
    const out = { status: 'failed', turnId: msgId, threadId: 'bridge', text: '', error: '', startedAt: null, firstActivityAt: null, finishedAt: null, session: { sessionId: 'bridge', created: true } };
    const done = (o) => ({ ...out, finishedAt: iso(), ...o });
    // The caller's guard (binding active + owner/epoch + delivery claim) is checked synchronously right before each externally visible step: publishing the
    // prompt file and creating the delivery record the bridge turns into a pointer. Nothing async sits between a check and its action. A refusal is `held`.
    const guardOk = () => { if (typeof guard !== 'function') return true; try { return guard() === true; } catch { return false; } };
    const HELD = (late = false) => done({ status: 'held', ...(late ? { ambiguous: true } : {}), error: late ? 'guard_refused: binding or delivery claim changed while waiting for the pointer; the delivery record already exists (create-once: a retry reuses it) and the bridge may still point the session at it' : 'guard_refused: binding or delivery claim changed before the delivery was published; nothing was queued' });
    // 1+2. ONE step under the delivery lock AND the answer lock (ensureDelivery): the prompt for `read` (create-once) is made durable BEFORE the delivery record the bridge turns
    // into a pointer, and the pruner (same locks) can never delete it between the two. A guard refusal is `held` with nothing written.
    if (!guardOk()) return HELD();
    if (!this.ctx.project) return done({ status: 'spawn_failed', error: 'cannot prepare the answer slot (held): adapter has no project context' });
    // (a previous owner's answer after a rebind is quarantined INSIDE ensureDelivery, in the same decision that restarts the delivery for the current owner)
    // The guard is passed INTO ensureDelivery and re-evaluated synchronously after the d-<key> lock is acquired, adjacent to the publication: the lock wait is
    // the one gap the checks above cannot cover. A refusal - or a lock-wait failure while the binding is no longer active - is `held`, never `failed`.
    let put; try { put = this.store.ensureDelivery({ msgId, pubkey: this.ctx.selfHex, project: this.ctx.project, peer: meta.peer, kind: meta.kind, prompt, guard: typeof guard === 'function' ? guard : undefined }); }
    catch (e) { if (!guardOk()) return HELD(); return done({ status: 'spawn_failed', error: `cannot queue delivery (prompt + record): ${e.code || e.message}` }); }
    if (put.status === 'held') return HELD();
    // (ensureDelivery, atomically with the pruner: a worker retry of an undelivered message starts a fresh delivery cycle, and a requeue after a
    //  closed answer window clears the tombstone + resets the delivery - otherwise the stale `delivered` record + tombstone made it permanently dead)
    if (!put.rec) return done({ status: 'failed', error: 'delivery record vanished' });
    const key = put.rec.key; const cycle = fenceOf(put.rec);
    // 3. wait for the bridge to confirm the pointer reached the session
    // An answer file is itself proof the pointer landed (the session can answer before the bridge's bookkeeping completes).
    const dl = await this.waitFor(() => { this.healIfStale(msgId); const d = this.store.getDelivery(key); if (d && !sameGen(d, cycle)) return { superseded: true }; const ra = this.readAnswer(msgId); if (ra && !ra.tombstone) return { ...(d || {}), state: 'delivered', viaAnswer: true }; return d && (d.state === 'delivered' || d.state === 'failed') ? d : null; }, this.deliveryTimeoutMs, this.dirs.answersAndDeliveries);
    if (dl === CANCELLED) return done({ status: 'crashed', error: 'adapter closed while waiting for the pointer' });
    if (dl && dl.superseded) return HELD(true);   // the delivery was restarted/re-owned under us: its record exists and may be pointed at - ambiguous, reconcile first
    if (!dl) return !guardOk() ? HELD(true) : done({ status: 'failed', error: 'delivery_timeout: the bridge did not confirm the pointer in time' });
    if (dl.state === 'failed') return done({ status: 'failed', error: `delivery_failed:${dl.lastError || 'unknown'}` });
    out.startedAt = dl.deliveredAt || iso(); out.threadId = dl.sessionName || 'bridge';
    if (onStarted) { try { onStarted({ threadId: out.threadId, turnId: msgId }); } catch {} }
    // 4. the pointer landed: the answer is awaited by the worker separately, so later messages are pointed at without waiting for this one
    return { ...out, status: 'pending', delivery: fenceOf(dl) };
  }

  answerWindowMs(timeoutMs) { return this.cfg.answerTimeoutSec ? this.answerTimeoutMs : (timeoutMs || this.answerTimeoutMs); }

  // `delivery` = the fence (inc, gen, owner) of the delivery cycle this wait belongs to (runTurn's result carries it; a recovery wait snapshots the current record). The window is
  // closed ONLY if, under the answer lock, the delivery record is still that cycle: after lease loss / rebind a restarted delivery (for another owner or a new cycle) is never
  // tombstoned by this old waiter - it is dropped as fenced (E_FENCE), exactly like a claim takeover. close() cancels every outstanding wait.
  async awaitAnswer({ msgId, timeoutMs, base, delivery }) {
    const out = base || { status: 'failed', turnId: msgId, threadId: 'bridge', text: '', error: '', startedAt: iso(), session: { sessionId: 'bridge', created: true } };
    const key = this.store.keyFor(msgId, this.ctx.selfHex);
    const snap0 = this.store.getDelivery(key); const cycle = delivery || (snap0 ? fenceOf(snap0) : null);
    // a caller-supplied (remaining) budget is an UPPER BOUND: the configured window never extends it (a resume with 1 s left must not schedule 900 s again)
    const win = Number(timeoutMs) > 0 ? Math.min(Number(timeoutMs), this.answerWindowMs(timeoutMs)) : this.answerWindowMs(timeoutMs);
    // every probe first HEALS the answer path when it holds something provably not live for the current cycle (an older cycle's tombstone, another cycle's / a previous owner's
    // answer): the lock-free reply CLI cannot remove it and waits for exactly this (short lock wait: the event loop is blocked while it waits; a no-op without such an occupant)
    let a = await this.waitFor(() => { this.healIfStale(msgId); return this.readAnswer(msgId); }, win, this.dirs.answers);
    if (a === CANCELLED) return { ...out, status: 'cancelled', error: 'adapter closed', finishedAt: iso() };
    if (!a) {
      // Close the window under d-<key> THEN the answer lock (BridgeStore.closeWindow): the cycle is re-validated on a fresh read and the tombstone is written CREATE-ONCE. The reply
      // CLI takes no lock: its create-once link of the answer competes for the SAME path, so whoever links first wins - an answer that won is relayed (closed === false), a tombstone
      // that won makes the CLI exit 3. A closer that cannot get the locks (another worker-side writer holds them) concludes NOTHING: it retries with async pauses between short
      // slices until it holds them, the adapter closes, or the hard ceiling (closeMaxWaitMs, default 10 min: a holder that long is dead - the Inbox steals stale locks) passes;
      // only then is the turn `timeout` with "outcome UNKNOWN" (an answer the CLI links after that is not consumed; the worker marks the message ambiguous and the CLI's own
      // inbox check refuses from then on).
      const closeArgs = { msgId, pubkey: this.ctx.selfHex, project: this.ctx.project, cycle, isClosed: () => this.closedAdapter === true };
      // EVERY attempt is a SHORT slice (SLICE_LOCK per lock, ~200 ms of synchronous waiting at most); the pause between attempts is an async wait, so outbox/intake keep running during a long close.
      const lockMs = this.cfg.closeLockMs ? Number(this.cfg.closeLockMs) : SLICE_LOCK; const slice = { opts: { d: { timeoutMs: lockMs }, answer: { timeoutMs: lockMs } } };
      let closed = false; const t0 = Date.now(); const ceiling = Number(this.cfg.closeMaxWaitMs) > 0 ? Number(this.cfg.closeMaxWaitMs) : 600000;
      for (;;) {
        if (this.closedAdapter === true) return { ...out, status: 'cancelled', error: 'adapter closed', finishedAt: iso() };
        try { closed = this.store.closeWindow({ ...closeArgs, ...slice }); break; }
        catch (e2) { if (Date.now() - t0 > ceiling) return { ...out, status: 'timeout', error: `could not take the answer-window locks within ${Math.round(ceiling / 1000)}s (${String(e2 && e2.message).slice(0, 100)}); the outcome is UNKNOWN: operator`, finishedAt: iso() }; }
        const w = await this.waitFor(() => null, 250, this.dirs.answers); if (w === CANCELLED) return { ...out, status: 'cancelled', error: 'adapter closed', finishedAt: iso() };
      }
      if (closed === null) throw Object.assign(new Error('delivery_superseded: the delivery was restarted or re-owned while this wait ran (or the adapter closed); the window is not this wait\'s to close'), { code: 'E_FENCE', kind: 'delivery' });   // kind: NOT an inbox-claim takeover - the worker decides from the inbox claim whether to resume
      if (!closed) a = this.readAnswer(msgId);
      if (!a) return { ...out, status: 'timeout', error: 'no answer from the session within the window', finishedAt: iso() };
    }
    if (a.tombstone) return { ...out, status: 'timeout', error: 'no answer from the session within the window', finishedAt: iso() };
    return { ...out, status: 'completed', text: String(a.text ?? ''), firstActivityAt: a.readAt || a.repliedAt || null, finishedAt: iso() };
  }

  // The reply CLI is lock-free (bridge-lib publishSessionAnswer) and never removes anything: a not-live occupant of the answer path (an older cycle's tombstone/marker, an answer
  // stamped with another cycle, a previous owner's answer) would block the current owner's create-once reply. THIS process (unsandboxed) removes it under d-<key> then the answer
  // lock (BridgeStore.healWindow, re-judged inside). Cheap without such an occupant (read-only pre-check, no lock). Never throws: a busy lock is retried by the next probe.
  healIfStale(msgId) {
    try {
      const d = this.store.getDelivery(this.store.keyFor(msgId, this.ctx.selfHex));
      this.sweepDebris(msgId, d);
      if (!windowNeedsHeal(this.answerPath(msgId), this.ctx.project, d)) return false;
      const moved = this.store.healWindow({ msgId, pubkey: this.ctx.selfHex, project: this.ctx.project, opts: { d: { timeoutMs: POLL_LOCK }, answer: { timeoutMs: POLL_LOCK } } });
      if (moved) this.ctx.log?.(`answer path ${msgId.slice(0, 10)}: removed state that is not live for the current delivery cycle (stale tombstone/marker, another cycle's or a previous owner's answer)`);
      return moved;
    } catch { return false; }
  }

  // Aged `.tmp.*` / `.stale-*` leftovers (answer text, 0600) are removed under d->A for the exact incarnation observed (bounded count). Throttled: one directory listing a minute.
  sweepDebris(msgId, d) {
    const n = this._sweepMessageDebris(msgId, d); if (n) return n;
    // nothing of THIS message to remove: independent of its record, collect leftovers of messages that have no delivery record any more (bounded, incremental, throttled alike)
    try { const t = Date.now(); if (t - (this._lastOrphan || 0) >= Math.min(60000, Math.max(50, debrisTtlMs()))) { this._lastOrphan = t; return this.store.sweepOrphans({ budgetMs: 200, limit: 20, projects: [this.ctx.project] }); } } catch { /* best effort: the next poll continues */ }
    return 0;
  }
  _sweepMessageDebris(msgId, d) {
    try {
      if (!d || !d.inc) return 0; const now = Date.now(); if (now - (this._lastSweep || 0) < Math.min(60000, Math.max(50, debrisTtlMs()))) return 0; this._lastSweep = now;
      if (listDebris(this.answerPath(msgId), { max: 1 }).length === 0) return 0;
      return this.store.sweepAnswerDebris({ msgId, pubkey: this.ctx.selfHex, project: this.ctx.project, inc: d.inc, opts: { d: { timeoutMs: POLL_LOCK }, answer: { timeoutMs: POLL_LOCK } } });
    } catch { return 0; }
  }

  // The delivery cycle {inc, gen} the worker is consuming an answer for (worker.markConsumed records it beside the answer hash); null when there is no record.
  deliveryCycle(msgId) { const d = this.store.getDelivery(this.store.keyFor(msgId, this.ctx.selfHex)); if (!d || !d.inc) return null; const f = fenceOf(d); return { inc: f.inc, gen: f.gen }; }

  // READ-ONLY reconciliation after a worker crash.
  reconcile({ msgId }) {
    const d = this.store.getDelivery(this.store.keyFor(msgId, this.ctx.selfHex));   // ONE snapshot of the record: window state stamped with an OLDER cycle than it (an interrupted restart) is stale and ignored below
    const { status, answer: a } = this.readState(msgId, d);   // ONE read of the answer path for both decisions below
    if (status === 'answered' && a && typeof a === 'object') return { found: true, completed: true, text: String(a.text ?? ''), turnId: msgId };
    if (['closed', 'tombstone'].includes(status)) return { found: true, completed: false };           // window already closed for THIS cycle (tombstone or closed-marker)
    const cur = activeOwner(this.ctx.project);
    // Ownership evidence = the owner stamp (set when the bridge claimed the record), else the session the pointer went to. Moved, or (a record that has been or is being
    // pointed at but has NO evidence: written before owner stamping) unprovable -> it is not the current owner's: dispatch again (ensureDelivery restarts it for the current owner).
    const ev = deliveryOwnerEvidence(d);
    if (d && cur && ((ev && ev !== cur) || (!ev && (d.state === 'delivered' || d.state === 'sending')))) return { found: false, verified: true };
    if (d && (d.state === 'delivered' || d.state === 'sending')) return { found: true, completed: false, pending: true, deliveredAt: d.deliveredAt };   // pointer landed or is landing (the bridge finishes/recovers it): keep waiting, never re-send
    return { found: false, verified: true };                                                                                // never pointed at the session → safe to dispatch again (same delivery record)
  }

  // poll + fs.watch hybrid: reacts in milliseconds, still correct if a watch event is missed
  waitFor(probe, ms, watchDir = this.store.deliveries) {
    return new Promise((resolve) => {
      let w = null; let t = null; let iv = null; let finished = false;
      const fin = (v) => { if (finished) return; finished = true; clearTimeout(t); clearInterval(iv); this.waits.delete(cancel); try { w && w.close(); } catch {} resolve(v); };
      const cancel = () => fin(CANCELLED); this.waits.add(cancel);
      const check = () => { try { const v = probe(); if (v) fin(v); } catch {} };
      try { w = watch(watchDir, { persistent: false }, check); w.on('error', () => {}); } catch {}
      iv = setInterval(check, 500); t = setTimeout(() => fin(null), ms); check();
    });
  }
  close() { this.closedAdapter = true; for (const c of [...this.waits]) c(); }
}
