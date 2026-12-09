// codex-session.mjs — worker adapter for an INTERACTIVE Codex session: a registered, LOADED thread of the user's shared Codex App Server.
//
// The turn is not spawned by us: a short POINTER is put into the thread's server-side queue (`thread/queue/add`: threadId + clientUserMessageId + pointer
// text, nothing else); the session's own turn loop runs it and the session reads/answers through the A2A MCP server (lib/a2a-mcp.mjs).
// The delivery state machine, its evidence rules and the lock order are in docs/a2a-codex-session.md; every record transition goes through
// codexTransition (lib/a2a-codex-delivery.mjs). The answer window (wait, heal, close, reconcile of the answer file) is the Claude session harness's,
// inherited from SessionAdapter unchanged.
//
// Contract with the worker:
//   * `pending` only after start was OBSERVED (history or an authenticated read) - queue acceptance is not start
//   * `failed` with startedAt:null (retry) only when nothing can be runnable: the add was proven not sent / rejected, or our queued item's deletion was CONFIRMED
//   * an add whose outcome is unknown is never re-sent: it is looked for until the delivery window ends, then `timeout` (ambiguous)
//   * `held` = nothing sent (rolled back); `held` + ambiguous = something may be queued (the worker reconciles first)
//   * App Server down / thread not loaded / unpinned version -> `ready()` not ok or `busy`: messages stay durable and queued

import { iso, fenceOf } from '../a2a-bridge-lib.mjs';
import { canonicalDirRefusal } from '../a2a-safe-dir.mjs';
import { SessionAdapter } from './session.mjs';
import { CodexRpc, TESTED_VERSION, VERSION_RE, defaultSocket, threadState, findQueued, findStarted, queueAdd, probeThread } from '../a2a-codex-rpc.mjs';
import { codexPolicy, codexTransition, codexOwnerProblem, readCodexRecord, pointerText, retractQueued } from '../a2a-codex-delivery.mjs';

export { TESTED_VERSION };
const FORBIDDEN_CFG = ['model', 'effort', 'reasoningEffort', 'approvalPolicy', 'sandbox', 'sandboxPolicy', 'cwd', 'permissionMode', 'dangerouslySkipPermissions', 'serverArgs', 'bin'];

// Validate the `codexSession` section of a2a-wake.json -> list of errors.
export function validateConfig(cfg = {}) {
  const errs = [];
  for (const k of ['answerTimeoutSec', 'deliveryTimeoutSec', 'pollMs']) if (cfg[k] !== undefined && !(Number(cfg[k]) > 0)) errs.push(`codexSession.${k} must be a positive number`);
  for (const k of FORBIDDEN_CFG) if (cfg[k] !== undefined) errs.push(`codexSession.${k} is refused: the waker never sends turn overrides, never starts a server and never changes permissions`);
  if (cfg.socket !== undefined && !(typeof cfg.socket === 'string' && cfg.socket.startsWith('/'))) errs.push('codexSession.socket must be an absolute path');
  if (cfg.pinnedVersion !== undefined && !VERSION_RE.test(String(cfg.pinnedVersion))) errs.push('codexSession.pinnedVersion must look like 0.163.0');
  if (cfg.strictVersion !== undefined && typeof cfg.strictVersion !== 'boolean') errs.push('codexSession.strictVersion must be true or false');
  return errs;
}

// The worker adapter (SessionAdapter supplies awaitAnswer / healIfStale / readState / readAnswer / answerWindowMs / waitFor / close / debris sweeping).
export class CodexSessionAdapter extends SessionAdapter {
  constructor(cfg = {}, workspace, ctx = {}) {
    super(cfg, workspace, ctx);
    this.name = 'codex-session'; this.maxInFlight = 1;   // one started-and-unanswered pointer per thread at a time
    this.deliveryTimeoutMs = (Number(cfg.deliveryTimeoutSec) || 900) * 1000;   // a human's running turn may delay the queued item
    this.pollMs = Number(cfg.pollMs) > 0 ? Number(cfg.pollMs) : 500;
    this.connect = typeof ctx.codexConnect === 'function' ? ctx.codexConnect : CodexRpc.connect;   // transport (test seam)
    this.guardEveryMs = 5000;   // ownership re-check cadence while only WAITING (every irreversible step is guarded immediately before it regardless)
  }
  pinned() { return this.cfg.pinnedVersion || TESTED_VERSION; }
  rpcOpts() { return { pinned: this.pinned(), strict: this.cfg.strictVersion !== false }; }
  entry() { const e = this.store.entryFor(this.ctx.selfHex); return e && e.harness === 'codex' && typeof e.threadId === 'string' ? e : null; }
  socketOf(e) { return this.cfg.socket || (e && e.socket) || defaultSocket(); }
  keyOf(msgId) { return this.store.keyFor(msgId, this.ctx.selfHex); }

  async ready() {
    const errs = validateConfig(this.cfg); if (errs.length) return { ok: false, reason: errs.join('; ') };
    for (const d of [this.dirs.answers, this.dirs.prompts, this.store.deliveries]) {
      const why = canonicalDirRefusal(d); if (why) return { ok: false, reason: `unsafe_state_directory: ${d}: ${why} (nothing is written there; fix the directory, see a2a-doctor)` };
    }
    const e = this.entry();
    if (!e) return { ok: false, reason: 'not_registered_with_bridge (run inside the Codex session: a2a-bridge.sh register --harness codex)' };
    if (e.project !== this.ctx.project) return { ok: false, reason: 'registered_for_a_different_project' };
    const own = codexOwnerProblem(this.ctx.project, e.threadId); if (own) return { ok: false, reason: own };
    const p = await probeThread({ socket: this.socketOf(e), threadId: e.threadId, ...this.rpcOpts(), connect: this.connect });
    if (!p.ok) return { ok: false, reason: p.reason, version: p.version };
    return { ok: true, version: p.version, versionMatch: p.version === this.pinned(), tested: this.pinned(), sessionName: `codex:${e.threadId.slice(0, 8)}`, sessionStatus: p.status };
  }
  async provision(session) { return { ...(session || {}), sessionId: 'codex-session', created: true }; }
  replyHow(msgId) {
    const id = msgId.slice(0, 20);
    return { reply: `call the a2a MCP tool a2a_reply with {"id":"${id}","nonce":"<the nonce from the pointer that woke you>","text":"<your answer, plain text>"} (one answer only)`,
      ack: `call the a2a MCP tool a2a_ack with {"id":"${id}","nonce":"<the nonce from the pointer>"}` };
  }

  // One dispatch attempt. Every irreversible step is preceded by the worker's guard; every record change is a codexTransition on the context captured here.
  async runTurn({ prompt, msgId, onStarted, meta = {}, guard }) {
    const out = { status: 'failed', turnId: msgId, threadId: 'codex', text: '', error: '', startedAt: null, firstActivityAt: null, finishedAt: null, session: { sessionId: 'codex-session', created: true } };
    const done = (o) => ({ ...out, finishedAt: iso(), ...o });
    const guardOk = (o) => { if (typeof guard !== 'function') return true; try { return guard(o) === true; } catch { return false; } };
    const HELD = (late, why) => done({ status: 'held', ...(late ? { ambiguous: true } : {}), error: `guard_refused: ${why}` });
    if (!guardOk()) return HELD(false, 'binding or claim changed before anything was written (nothing sent)');
    const e = this.entry();
    if (!e || e.project !== this.ctx.project) return done({ status: 'busy', error: 'not_registered_with_bridge (nothing written; the message stays queued)' });
    if (codexOwnerProblem(this.ctx.project, e.threadId)) return HELD(false, 'the binding does not name the registered thread (nothing written)');
    out.threadId = e.threadId;
    let put;
    try { put = this.store.ensureDelivery({ msgId, pubkey: this.ctx.selfHex, project: this.ctx.project, peer: meta.peer, kind: meta.kind, prompt, policy: codexPolicy(e.threadId), guard: typeof guard === 'function' ? guard : undefined }); }
    catch (x) { if (!guardOk()) return HELD(false, 'binding or claim changed (nothing sent)'); return done({ status: 'spawn_failed', error: `cannot record the delivery: ${x.code || x.message} (nothing sent)` }); }
    if (put.status === 'held') return HELD(false, `${put.reason || 'binding or claim changed'} (nothing sent)`);
    if (!put.rec) return done({ status: 'timeout', error: 'delivery_record_unreadable (an earlier attempt may have queued a pointer; not re-sent, outcome UNKNOWN: operator)' });
    // the IMMUTABLE context of this attempt: the message, the delivery cycle it acts on, the thread, the worker's guard (claim + binding)
    const ctx = Object.freeze({ msgId, key: put.rec.key, fence: Object.freeze(fenceOf(put.rec)), threadId: e.threadId, socket: this.socketOf(e), peer8: String(meta.peer || '').replace(/[^0-9a-f]/g, '').slice(0, 8) });
    const started = (turnId) => { out.startedAt = iso(); if (onStarted) { try { onStarted({ threadId: e.threadId, turnId }); } catch { /* the worker's stage write is fenced itself */ } } return { ...out, status: 'pending', turnId, delivery: ctx.fence }; };
    const rec = put.rec;
    if (this.answerFor(msgId, rec)) return started(rec.readTurnId || msgId);
    if (rec.harness !== 'codex') return done({ status: 'timeout', error: 'delivery_belongs_to_another_harness (window not reopenable; not re-sent, outcome UNKNOWN: operator)' });
    if (rec.state === 'started') return started(rec.readTurnId || rec.turnId || msgId);
    if (rec.state === 'retracted') return done({ status: 'timeout', error: 'retracted_cycle_not_restartable (the answer window is not open; not re-sent: operator)' });
    let rpc = null;
    try {
      if (rec.state === 'prepared') {
        const r = await this.send(ctx, rec, { guardOk, guard, HELD, done, setRpc: (c) => { rpc = c; } });
        if (r) return r;
      }
      return await this.watch(ctx, { guardOk, HELD, done, started, getRpc: () => rpc, setRpc: (c) => { rpc = c; } });
    } finally { if (rpc) rpc.close(); }
  }

  // An answer valid for the CURRENT cycle (or one this reader must treat as an answer) is visible.
  answerFor(msgId, rec) { const s = this.readState(msgId, rec).status; return s === 'answered'; }

  // prepared -> durable add intent -> thread/queue/add. Returns a final result, or null to continue into the start wait.
  async send(ctx, rec, { guardOk, guard, HELD, done, setRpc }) {
    let rpc;
    try { rpc = await this.connect(ctx.socket, this.rpcOpts()); setRpc(rpc); }
    catch (x) { return done({ status: 'busy', error: `codex_unreachable:${String(x.message).slice(0, 80)} (nothing sent; the message stays queued)` }); }
    let st; try { st = await threadState(rpc, ctx.threadId); } catch (x) { return done({ status: 'busy', error: `thread_state_unreadable:${String(x.message).slice(0, 80)} (nothing sent)` }); }
    if (!st.loaded || st.ephemeral || st.status === 'systemError') return done({ status: 'busy', error: `session_not_usable:${!st.loaded ? 'not_loaded' : st.ephemeral ? 'ephemeral' : st.status} (nothing sent; the message stays queued)` });
    if (!guardOk()) return HELD(false, 'binding or claim changed before the add intent (nothing sent)');
    let t;
    try { t = codexTransition(this.store, ctx, 'add_intent', {}, { guard: typeof guard === 'function' ? guard : null }); }
    catch (x) { return done({ status: 'busy', error: `cannot persist the add intent: ${x.code || x.message} (nothing sent)` }); }
    if (!t.applied) return t.reason === 'guard' ? HELD(false, 'binding or claim changed at the add intent (nothing sent)') : done({ status: 'busy', error: `delivery changed before the add (${t.reason}); re-dispatch re-reads it (nothing sent)` });
    // the intent write can block: everything is judged AGAIN after it, immediately before the only irreversible step
    if (!guardOk() || codexOwnerProblem(this.ctx.project, ctx.threadId) || rpc.closed) {
      const why = rpc.closed ? 'connection closed before the add' : 'binding or claim changed after the add intent';
      return this.revertIntent(ctx, rpc.closed ? () => done({ status: 'busy', error: `${why} (nothing sent)` }) : () => HELD(false, `${why} (nothing sent)`), HELD);
    }
    const r = await queueAdd(rpc, { threadId: ctx.threadId, cuid: t.rec.cuid, text: pointerText({ peer8: ctx.peer8, id: ctx.msgId, nonce: t.rec.nonce }) });
    if (r.outcome === 'accepted') { try { codexTransition(this.store, ctx, 'add_accepted', { submissionId: r.submissionId }); } catch { /* stays `adding`: the start wait finds it in the queue and records it */ } return null; }
    if (r.outcome === 'not_sent') return this.revertIntent(ctx, () => done({ status: 'busy', error: `queue_add_not_sent:${String(r.error).slice(0, 60)} (nothing left this process)` }), HELD, 'add_not_sent');
    if (r.outcome === 'rejected') return this.revertIntent(ctx, () => done({ error: `queue_add_rejected:${String(r.error).slice(0, 80)} (nothing was queued; retried with backoff)` }), HELD, 'add_rejected');
    try { codexTransition(this.store, ctx, 'add_unknown', { lastAddError: String(r.error || 'unknown').slice(0, 80) }); } catch { /* the record says `adding` either way */ }
    return null;   // unknown: look for evidence until the delivery window ends; never re-sent
  }
  // adding -> prepared, only when THIS process knows nothing left it. A failure to record that keeps `adding` (the more uncertain state): ambiguous, never resent.
  revertIntent(ctx, ok, HELD, event = 'add_not_sent') {
    for (let i = 0; i < 3; i++) { try { const t = codexTransition(this.store, ctx, event); if (t.applied) return ok(); break; } catch { /* retried */ } }
    return HELD(true, 'the add intent could not be withdrawn although nothing was sent (the record stays "adding": outcome UNKNOWN for later attempts)');
  }

  // adding/queued: wait for start evidence until the delivery window ends; then a fenced retraction (queued) or an explicit unknown (adding).
  async watch(ctx, { guardOk, HELD, done, started, getRpc, setRpc }) {
    const r0 = readCodexRecord(this.store, ctx.key);
    if (r0.status !== 'ok') return done({ status: 'timeout', error: 'delivery_record_unreadable (outcome UNKNOWN; not re-sent: operator)' });
    const t0 = Date.parse(r0.rec.queuedAt || r0.rec.addIntentAt || '') || Date.now();
    const deadline = Math.max(t0 + this.deliveryTimeoutMs, Date.now() + Math.min(this.deliveryTimeoutMs, 30000));
    let lastHist = 0; let histEvery = this.pollMs;
    const evidence = async (rec) => {
      let rpc = getRpc();
      if (!rpc || rpc.closed) { rpc = await this.connect(ctx.socket, this.rpcOpts()); setRpc(rpc); }
      const q = await findQueued(rpc, ctx.threadId, rec.cuid);
      if (q) { if (rec.state === 'adding' || rec.submissionId !== q.id) { try { codexTransition(this.store, ctx, 'seen_queued', { submissionId: q.id }); } catch { /* recorded by a later poll */ } } return null; }
      if (Date.now() - lastHist < histEvery) return null;
      lastHist = Date.now(); histEvery = Math.min(histEvery * 2, 5000);
      const f = await findStarted(rpc, ctx.threadId, rec.cuid);
      if (f) { try { codexTransition(this.store, ctx, 'seen_started', { turnId: f.turnId }); } catch { /* evidence is in hand; recorded by recovery's next look */ } return f.turnId; }
      return null;
    };
    let lastGuard = 0;
    for (;;) {
      if (Date.now() - lastGuard >= this.guardEveryMs) { lastGuard = Date.now(); if (!guardOk()) return HELD(true, 'binding or claim changed while the pointer may be queued (left for the next owner; reconcile first)'); }
      const cur = readCodexRecord(this.store, ctx.key);
      if (cur.status !== 'ok' || cur.rec.harness !== 'codex' || (cur.rec.inc || null) !== ctx.fence.inc || (cur.rec.gen || 0) !== ctx.fence.gen) return HELD(true, 'the delivery record changed or became unreadable under this attempt (reconcile first)');
      const rec = cur.rec;
      if (rec.state === 'started') return started(rec.readTurnId || rec.turnId || ctx.msgId);
      if (this.answerFor(ctx.msgId, rec)) return started(rec.readTurnId || ctx.msgId);
      if (Date.now() >= deadline) return this.windowEnded(ctx, rec, { guardOk, HELD, done, started, getRpc, setRpc });
      try { const turnId = await evidence(rec); if (turnId) return started(turnId); }
      catch { /* App Server restarting / unreadable: never "absent"; keep looking until the window ends */ }
      await new Promise((r) => setTimeout(r, this.pollMs));
    }
  }

  async windowEnded(ctx, rec, { guardOk, HELD, done, started, getRpc, setRpc }) {
    const secs = Math.round(this.deliveryTimeoutMs / 1000);
    if (rec.state === 'adding') {
      try { codexTransition(this.store, ctx, 'add_unknown'); } catch { /* inspectable as `adding` either way */ }
      return done({ status: 'timeout', error: `queue_add_outcome_unknown (no evidence within ${secs}s that the pointer was queued or ran; it may still run; NOT re-sent, outcome UNKNOWN: operator)` });
    }
    let rpc = getRpc(); let res = 'unproven';
    try {
      if (!rpc || rpc.closed) { rpc = await this.connect(ctx.socket, this.rpcOpts()); setRpc(rpc); }
      res = await retractQueued(this.store, rpc, ctx, { threadId: ctx.threadId, guard: () => guardOk() });
      if (res === 'unproven') { const f = await findStarted(rpc, ctx.threadId, rec.cuid); if (f) { try { codexTransition(this.store, ctx, 'seen_started', { turnId: f.turnId }); } catch { /* evidence in hand */ } return started(f.turnId); } }
    } catch { res = 'unproven'; }
    if (res === 'retracted') return done({ error: `queued_not_started_within_${secs}s (our queued item was deleted; the session was busy or not attached; safe to retry)` });
    if (res === 'started') { const c = readCodexRecord(this.store, ctx.key); return started((c.rec && (c.rec.readTurnId || c.rec.turnId)) || ctx.msgId); }
    if (res === 'held') return HELD(true, 'binding or claim changed before the retraction (the queued pointer is left for the next owner)');
    return done({ status: 'timeout', error: `queued_not_started_within_${secs}s and the deletion was not confirmed (it may still run; NOT re-sent, outcome UNKNOWN: operator)` });
  }

  // READ-ONLY after a worker crash / a held-after-publication / a superseded wait. Only an OBSERVED start is `pending`; prepared/adding/queued/retracted are
  // re-dispatched (runTurn resumes from the durable record and never adds twice); an unreadable record is unverifiable (ambiguous).
  reconcile({ msgId }) {
    const r = readCodexRecord(this.store, this.keyOf(msgId));
    if (r.status === 'unreadable') return { found: false, verified: false, error: 'delivery_record_unreadable' };
    const d = r.rec;
    const { status, answer } = this.readState(msgId, d);
    if (status === 'answered' && answer && typeof answer === 'object') return { found: true, completed: true, text: String(answer.text ?? ''), turnId: msgId, answerCycle: answer.cycle && typeof answer.cycle.inc === 'string' && Number.isInteger(answer.cycle.gen) ? { inc: answer.cycle.inc, gen: answer.cycle.gen } : null };
    if (status === 'answered') return { found: false, verified: false, error: 'answer_file_unreadable' };
    if (status === 'closed' || status === 'tombstone') return { found: true, completed: false };
    if (!d) return { found: false, verified: true };
    if (d.harness !== 'codex') return ['delivered', 'sending'].includes(d.state) ? { found: false, verified: false, error: 'delivery_of_another_harness_may_have_reached_a_session' } : { found: false, verified: true };
    if (d.state === 'started') return { found: true, completed: false, pending: true, deliveredAt: d.startedAt || d.queuedAt };
    return { found: false, verified: true };
  }
}
