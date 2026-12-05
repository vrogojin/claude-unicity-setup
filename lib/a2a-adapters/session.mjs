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

import { existsSync, readFileSync, mkdirSync, writeFileSync, openSync, writeSync, closeSync, fsyncSync, constants as FS, watch } from 'node:fs';
import { join } from 'node:path';
import { BridgeStore, liveSession, iso, createOnceFile, closeAnswerWindow, answerStatus, activeOwner, deliveryOwnerEvidence } from '../a2a-bridge-lib.mjs';

export const TESTED_VERSION = 'bridge-1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  readAnswer(msgId) {
    const f = this.answerPath(msgId); const st = answerStatus(f, this.ctx.project);   // the ONE shared predicate (bridge-lib answerStatus): marker/tombstone = closed, a previous owner's answer = open
    if (st === 'closed' || st === 'tombstone') return { tombstone: true };
    if (st !== 'answered') return null;
    try { return JSON.parse(readFileSync(f, 'utf-8')); } catch { return null; }
  }

  async runTurn({ prompt, msgId, onStarted, timeoutMs, meta = {}, guard }) {
    const out = { status: 'failed', turnId: msgId, threadId: 'bridge', text: '', error: '', startedAt: null, firstActivityAt: null, finishedAt: null, session: { sessionId: 'bridge', created: true } };
    const done = (o) => ({ ...out, finishedAt: iso(), ...o });
    // The caller's guard (binding active + owner/epoch + delivery claim) is checked synchronously right before each externally visible step: publishing the
    // prompt file and creating the delivery record the bridge turns into a pointer. Nothing async sits between a check and its action. A refusal is `held`.
    const guardOk = () => { if (typeof guard !== 'function') return true; try { return guard() === true; } catch { return false; } };
    const HELD = (late = false) => done({ status: 'held', ...(late ? { ambiguous: true } : {}), error: late ? 'guard_refused: binding or delivery claim changed while waiting for the pointer; the delivery record already exists (create-once: a retry reuses it) and the bridge may still point the session at it' : 'guard_refused: binding or delivery claim changed before the delivery was published; nothing was queued' });
    // 1. prompt for `read` — durable BEFORE the bridge may point the session at it
    const pf = join(this.dirs.prompts, `${msgId}.txt`);
    if (!guardOk()) return HELD();
    try { if (!existsSync(pf)) createOnceFile(pf, prompt); }
    catch (e) { return done({ status: 'spawn_failed', error: `cannot store prompt: ${e.code || e.message}` }); }
    if (!this.ctx.project) return done({ status: 'spawn_failed', error: 'cannot prepare the answer slot (held): adapter has no project context' });
    // (a previous owner's answer after a rebind is quarantined INSIDE ensureDelivery, in the same decision that restarts the delivery for the current owner)
    // 2. one delivery record (create-once)
    if (!guardOk()) return HELD();   // LAST check: ensureDelivery is the synchronous call the bridge acts on
    // The guard is passed INTO ensureDelivery and re-evaluated synchronously after the d-<key> lock is acquired, adjacent to the publication: the lock wait is
    // the one gap the checks above cannot cover. A refusal - or a lock-wait failure while the binding is no longer active - is `held`, never `failed`.
    let put; try { put = this.store.ensureDelivery({ msgId, pubkey: this.ctx.selfHex, project: this.ctx.project, peer: meta.peer, kind: meta.kind, guard: typeof guard === 'function' ? guard : undefined }); }
    catch (e) { if (!guardOk()) return HELD(); return done({ status: 'spawn_failed', error: `cannot queue delivery: ${e.code || e.message}` }); }
    if (put.status === 'held') return HELD();
    // (ensureDelivery, atomically with the pruner: a worker retry of an undelivered message starts a fresh delivery cycle, and a requeue after a
    //  closed answer window clears the tombstone + resets the delivery — otherwise the stale `delivered` record + tombstone made it permanently dead)
    if (!put.rec) return done({ status: 'failed', error: 'delivery record vanished' });
    const key = put.rec.key;
    // 3. wait for the bridge to confirm the pointer reached the session
    // An answer file is itself proof the pointer landed (the session can answer before the bridge's bookkeeping completes).
    const dl = await this.waitFor(() => { const d = this.store.getDelivery(key); const ra = this.readAnswer(msgId); if (ra && !ra.tombstone) return { ...(d || {}), state: 'delivered', viaAnswer: true }; return d && (d.state === 'delivered' || d.state === 'failed') ? d : null; }, this.deliveryTimeoutMs, this.dirs.answersAndDeliveries);
    if (!dl) return !guardOk() ? HELD(true) : done({ status: 'failed', error: 'delivery_timeout: the bridge did not confirm the pointer in time' });
    if (dl.state === 'failed') return done({ status: 'failed', error: `delivery_failed:${dl.lastError || 'unknown'}` });
    out.startedAt = dl.deliveredAt || iso(); out.threadId = dl.sessionName || 'bridge';
    if (onStarted) { try { onStarted({ threadId: out.threadId, turnId: msgId }); } catch {} }
    // 4. the pointer landed: the answer is awaited by the worker separately, so later messages are pointed at without waiting for this one
    return { ...out, status: 'pending' };
  }

  answerWindowMs(timeoutMs) { return this.cfg.answerTimeoutSec ? this.answerTimeoutMs : (timeoutMs || this.answerTimeoutMs); }

  async awaitAnswer({ msgId, timeoutMs, base }) {
    const out = base || { status: 'failed', turnId: msgId, threadId: 'bridge', text: '', error: '', startedAt: iso(), session: { sessionId: 'bridge', created: true } };
    let a = await this.waitFor(() => this.readAnswer(msgId), this.answerWindowMs(timeoutMs), this.dirs.answers);
    if (!a) {
      // Close the window ATOMICALLY: a tombstone created with O_EXCL. If an answer won the race, EEXIST → use it; otherwise a
      // late `reply` now fails loudly instead of printing ok for an answer nothing will ever send.
      // a verified previous owner's stale answer is quarantined in the same step and never blocks the tombstone; an unverifiable one leaves the closed-marker.
      // A close that ERRORS (lock timeout) is not a verdict either way: the turn ends `timeout` (ambiguous, operator), never an escaped exception that strands the record.
      let closed = false; try { closed = closeAnswerWindow(this.answerPath(msgId), this.ctx.project); } catch (e) { return { ...out, status: 'timeout', error: `could not close the answer window (${String(e && e.message).slice(0, 100)})`, finishedAt: iso() }; }
      if (!closed) a = this.readAnswer(msgId);
      if (!a) return { ...out, status: 'timeout', error: 'no answer from the session within the window', finishedAt: iso() };
    }
    if (a.tombstone) return { ...out, status: 'timeout', error: 'no answer from the session within the window', finishedAt: iso() };
    return { ...out, status: 'completed', text: String(a.text ?? ''), firstActivityAt: a.readAt || a.repliedAt || null, finishedAt: iso() };
  }

  // READ-ONLY reconciliation after a worker crash.
  reconcile({ msgId }) {
    const a = this.readAnswer(msgId);
    if (a && !a.tombstone) return { found: true, completed: true, text: String(a.text ?? ''), turnId: msgId };
    const d = this.store.getDelivery(this.store.keyFor(msgId, this.ctx.selfHex));
    if (['closed', 'tombstone'].includes(answerStatus(this.answerPath(msgId), this.ctx.project))) return { found: true, completed: false };           // window already closed (tombstone or closed-marker)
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
      const fin = (v) => { if (finished) return; finished = true; clearTimeout(t); clearInterval(iv); try { w && w.close(); } catch {} resolve(v); };
      const check = () => { try { const v = probe(); if (v) fin(v); } catch {} };
      try { w = watch(watchDir, { persistent: false }, check); w.on('error', () => {}); } catch {}
      iv = setInterval(check, 500); t = setTimeout(() => fin(null), ms); check();
    });
  }
  close() {}
}
