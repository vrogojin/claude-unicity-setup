// a2a-proactive-worker.mjs — the WORKER side of the proactive send (docs/a2a-proactive-send.md): turns a create-once INTENT (lib/a2a-proactive-store.mjs) into ONE signed thread message through
// the ordinary thread path (`svc.createMessage`, the call `a2a-send --thread --reply-to` uses). From there the existing outbox pump owns delivery (outbound guard, recipient check, binding gate at
// the publish boundary, relay-confirmed `relay_accepted`, retries of the SAME signed message). This module never publishes and never resends.
//
// The worker is authoritative for WHERE a message goes and WHAT it may contain (peer, thread, participants, binding, recipient authorization, key material, content guard, policy still valid);
// the budget, one-send-per-turn and the caller's identity are the front end's, enforced under its lock.
//
// NEVER TWO MESSAGES FOR ONE INTENT. `createMessage` persists the recoverable outbound manifest, then the message file, then the outbox record, so a crash can leave any prefix. Therefore the
// signed message id is written into the intent DURABLY (`onBuilt`, before anything of the message is persisted). Recovery reconciles that association under the intent lock: a manifest, a message
// file or an outbox record for the recorded id is evidence of the first attempt (adopt it; the thread service's heal restores the rest); evidence that cannot be READ is unresolved (the intent
// waits, visibly, and nothing is created); only a recorded id with no evidence at all (or an aborted manifest) allows a new creation.
//
// Per intent, in order: the GRANT the intent was admitted under is unchanged (revoked / expired / removed / replaced / other peer, thread, caller or identity -> `refused policy_changed`); binding pin; recipient authorized (uncached registry); thread has exactly
// {self, peer} and `re` is in it; key-material screen; the outbound guard (async, so BEFORE the lock); then, under `pi-<sendId>`: every authority check AGAIN, reconcile, stamp, createMessage, stamp.
// Transient causes (guard / registry / signing outage) keep the intent and retry; a quarantine, an unauthorized recipient or a changed binding is a terminal `held`.
// The pump asks `publishCheck` before it claims a proactive message: a policy revoked or expired (or a binding changed) between materialization and publication holds the record instead.

import { existsSync } from 'node:fs';
import { readPolicyFile, grantStatus, unattendedState, callerHasUnattended, findGrant, policyExists } from './a2a-proactive.mjs';
import { scanIntents, readIntent, writeIntent, withIntentLock, proactiveDirOf, appendAudit, retainIntents } from './a2a-proactive-store.mjs';
import { outboundGuardCheckAsync, GUARD_UNAVAILABLE_REASON } from './a2a-outbound-guard.mjs';
import { makeCanSendTo } from './a2a-thread-runtime.mjs';
import { bindingGate } from './a2a-identity.mjs';
import { pubkeyXOnly } from './a2a-thread-crypto.mjs';
import { outboxIdFor } from './a2a-thread.mjs';

const TRANSIENT = new Set(['guard_unavailable', 'registry_unavailable', 'signing_unavailable', 'create_retry', 'evidence_unreadable']);
const PERMANENT_CREATE = new Set(['bad_re', 'to_not_participant', 'not_participant', 'unknown_thread', 'bad_to', 'bad_arg', 'bad_tid', 'bad_text', 'bad_kind', 'bad_cc', 'bad_participants', 'text_too_long', 'self_invalid']);
const MAX_CREATE_ATTEMPTS = 5; const RETRY_MS = 30000; const HEX64G = /[0-9a-f]{64}/gi;

// Is the identity's private key (or a PEM private key / nsec) in the text? -> true to refuse. Sees the key only because the worker holds it.
export function secretInText(text, { privHex = null, selfHex = null } = {}) {
  const t = String(text);
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(t) || /\bnsec1[02-9ac-hj-np-z]{20,}/i.test(t)) return true;
  if (privHex && t.toLowerCase().includes(privHex.toLowerCase())) return true;
  if (selfHex) for (const h of (t.match(HEX64G) || []).slice(0, 32)) { try { if (pubkeyXOnly(h.toLowerCase()) === selfHex) return true; } catch { /* not a scalar */ } }
  return false;
}
const auditOf = (project, ev, i, reason) => { try { appendAudit(project, { ev, sendId: i.sendId, grantId: i.grantId, peer: i.peer.slice(0, 8), tid: i.tid.slice(0, 8), textSha: String(i.textSha).slice(0, 16), textLen: String(i.text || '').length, ...(reason ? { reason } : {}) }); } catch { /* the state change stands; the doctor and status show it */ } };

// Is the grant an intent was admitted under STILL the one that may send it? (revoked, disabled, expired, removed, replaced, another peer / thread / caller / identity, or its caller entered an
// unattended window that does not cover it.) -> null | reason. Used at materialization, at publication, and by every retry and restart (they all pass through the pump's check).
export function grantProblemFor(project, i, { selfHex = null, now = Date.now() } = {}) {
  const pol = readPolicyFile(project); if (pol.kind !== 'ok') return 'policy_changed';
  const g = findGrant(pol.policy, i.grantId);
  if (!g || grantStatus(g, now) !== 'ok' || g.peer !== i.peer || g.tid !== i.tid || g.caller.threadId !== i.callerThread || (selfHex && g.self !== selfHex)) return 'policy_changed';
  if (callerHasUnattended(pol.policy, g.caller.threadId) && unattendedState(g, now) !== 'live') return 'policy_changed';
  return null;
}
// The pump's publish-time check for a message a proactive intent produced: -> { ok: true } | { ok: false, reason }. Anything that is not a proactive message is { ok: true }.
export function publishCheck(project, o, { gate = bindingGate, now = Date.now } = {}) {
  if (!o || o.kind !== 'thread-msg' || typeof o.msgId !== 'string' || !existsSync(proactiveDirOf(project))) return { ok: true };
  const i = scanIntents(project).intents.find((x) => x.mid === o.msgId); if (!i) return { ok: true };
  let reason = grantProblemFor(project, i, { now: now() }) ? 'proactive_policy_changed' : null;
  if (!reason) { const g = gate(project, i.pin); if (!g.ok) reason = `proactive_${g.reason || 'binding_held'}`; }
  if (reason) auditOf(project, 'cancelled', i, reason);
  return reason ? { ok: false, reason } : { ok: true };
}

export class ProactiveSendConsumer {
  // rt = the worker's thread runtime { svc, store, inbox, selfHex, privHex }; guard/canSendTo/gate injectable for tests
  constructor({ project, hooksDir, rt, kick = () => {}, log = () => {}, now = Date.now, guard = null, canSendTo = null, gate = bindingGate }) {
    Object.assign(this, { project, hooksDir, rt, kick, log, now, gate });
    this.guard = guard || (({ to, text }) => outboundGuardCheckAsync({ project, hooksDir, to, text }));
    this.canSendTo = canSendTo || makeCanSendTo({ project, hooksDir, svc: rt.svc });
    this.busy = false;
  }
  iso() { return new Date(this.now()).toISOString(); }
  // one pass over the unfinished intents (never overlaps itself); returns the number it settled or advanced
  async tick() {
    if (this.busy) return 0; this.busy = true; let n = 0;
    try { for (const i of scanIntents(this.project).intents) { if ((i.state !== 'intent' && i.state !== 'materializing') || (i.retryAt && i.retryAt > this.now())) continue; if (await this.process(i.sendId)) n++; } }
    finally { this.busy = false; }
    return n;
  }
  // set the terminal / transient outcome (state is re-read under the lock: a concurrent writer wins)
  settle(sendId, patch, ev = null, reason = null) {
    return withIntentLock(this.project, sendId, () => {
      const cur = readIntent(this.project, sendId); if (!cur || (cur.state !== 'intent' && cur.state !== 'materializing')) return false;
      const next = { ...cur, ...patch }; writeIntent(this.project, next); if (ev) auditOf(this.project, ev, next, reason); return true;
    });
  }
  refuse(i, reason) { this.log(`proactive ${i.sendId.slice(0, 8)}: refused (${reason})`); return this.settle(i.sendId, { state: 'refused', reason, doneAt: this.iso() }, 'refused', reason); }
  hold(i, reason) {
    if (TRANSIENT.has(reason)) { this.log(`proactive ${i.sendId.slice(0, 8)}: waiting (${reason})`); return this.settle(i.sendId, { heldReason: reason, retryAt: this.now() + RETRY_MS }); }
    this.log(`proactive ${i.sendId.slice(0, 8)}: held (${reason})`); return this.settle(i.sendId, { state: 'held', reason, doneAt: this.iso() }, 'held', reason);
  }
  // Is there evidence that the message recorded in the intent was (partly) created? -> 'present' | 'none' | 'unreadable'. An aborted manifest is not evidence: the thread service never restores it.
  evidence(i) {
    const { store, inbox } = this.rt;
    try {
      const man = store.getOutManifest(i.tid, i.mid);
      if (man) return man.aborted ? 'none' : 'present';
      if (store.hasMessage(i.tid, i.mid)) return 'present';
      return inbox.outboxGet(outboxIdFor(i.mid, i.peer)) ? 'present' : 'none';
    } catch { return 'unreadable'; }
  }
  // under the intent lock: finish an interrupted materialization from the recorded id -> 'adopted' | 'unresolved' | 'none'
  reconcile(cur) {
    if (cur.state !== 'materializing' || !cur.mid) return 'none';
    const ev = this.evidence(cur);
    if (ev === 'unreadable') return 'unresolved';
    if (ev === 'none') return 'none';
    const next = { ...cur, state: 'materialized', outboxIds: [outboxIdFor(cur.mid, cur.peer)], adopted: true, materializedAt: this.iso() }; delete next.heldReason; delete next.retryAt;
    writeIntent(this.project, next); auditOf(this.project, 'materialized', next, 'adopted'); this.log(`proactive ${cur.sendId.slice(0, 8)}: adopted ${cur.mid.slice(0, 8)}`);
    return 'adopted';
  }
  // The authority checks that must hold AT the materialization boundary (sync): -> null | { refuse } | { hold }
  authority(i) {
    const { rt } = this;
    if (grantProblemFor(this.project, i, { selfHex: rt.selfHex, now: this.now() })) return { refuse: 'policy_changed' };
    const g = this.gate(this.project, i.pin); if (!g.ok) return { hold: g.reason || 'binding_held' };
    const c = this.canSendTo.check(i.peer); if (!c.ok) return { hold: c.reason };
    let meta; try { meta = rt.store.getThread(i.tid); } catch { meta = null; }
    const parts = meta && Array.isArray(meta.participants) ? [...meta.participants].sort() : null;
    if (!parts || parts.length !== 2 || !parts.includes(rt.selfHex) || !parts.includes(i.peer)) return { refuse: 'thread_changed' };
    if (i.re) { let has = false; try { has = rt.store.listMessages(i.tid).some((r) => r.msg.mid === i.re); } catch { has = false; } if (!has) return { refuse: 'thread_changed' }; }
    return null;
  }
  async process(sendId) {
    let i = readIntent(this.project, sendId); if (!i || (i.state !== 'intent' && i.state !== 'materializing')) return false;
    if (i.state === 'materializing' && i.mid) {   // evidence of an earlier attempt decides BEFORE any policy question: an existing message is adopted, never re-judged or duplicated
      const r = withIntentLock(this.project, sendId, () => this.reconcile(readIntent(this.project, sendId) || i));
      if (r === 'adopted') return true;
      if (r === 'unresolved') return this.hold(i, 'evidence_unreadable');
      i = readIntent(this.project, sendId); if (!i || (i.state !== 'intent' && i.state !== 'materializing')) return false;
    }
    const a = this.authority(i); if (a) return a.refuse ? this.refuse(i, a.refuse) : this.hold(i, a.hold);
    if (!this.rt.privHex) return this.hold(i, 'signing_unavailable');
    if (secretInText(i.text, { privHex: this.rt.privHex, selfHex: this.rt.selfHex })) return this.refuse(i, 'secret_material');
    const v = await this.guard({ to: i.peer, text: i.text });
    if (!v.allow) return this.hold(i, v.unavailable || v.reason === GUARD_UNAVAILABLE_REASON ? 'guard_unavailable' : 'content_guard_quarantine');
    const out = withIntentLock(this.project, sendId, () => this.materialize(sendId));
    if (out) this.kick();
    return out;
  }
  // under the lock, synchronous: authority again -> reconcile -> stamp -> createMessage (records the signed id first) -> stamp. -> true when materialized
  materialize(sendId) {
    let cur = readIntent(this.project, sendId); if (!cur || (cur.state !== 'intent' && cur.state !== 'materializing')) return false;
    const a = this.authority(cur);   // the guard was awaited: a revoke / rebind / expiry that landed meanwhile wins, and nothing is created
    if (a && a.hold && TRANSIENT.has(a.hold)) { writeIntent(this.project, { ...cur, heldReason: a.hold, retryAt: this.now() + RETRY_MS }); return false; }
    if (a) { const next = a.refuse ? { ...cur, state: 'refused', reason: a.refuse } : { ...cur, state: 'held', reason: a.hold }; writeIntent(this.project, { ...next, doneAt: this.iso() }); auditOf(this.project, a.refuse ? 'refused' : 'held', next, next.reason); return false; }
    const r = this.reconcile(cur);
    if (r === 'adopted') return true;
    if (r === 'unresolved') { writeIntent(this.project, { ...cur, heldReason: 'evidence_unreadable', retryAt: this.now() + RETRY_MS }); return false; }
    cur = { ...cur, state: 'materializing', createAttempts: (cur.createAttempts || 0) + 1 }; delete cur.heldReason; delete cur.retryAt; delete cur.mid;   // evidence 'none': a recorded id has nothing behind it
    writeIntent(this.project, cur);
    let made;
    try { made = this.rt.svc.createMessage({ tid: cur.tid, to: [cur.peer], re: cur.re || undefined, text: cur.text, kind: 'a2a.message', receipts: true, onBuilt: ({ mid }) => { cur = { ...cur, mid }; writeIntent(this.project, cur); } }); }
    catch (e) {
      const code = (e && e.code) || 'error';
      if (PERMANENT_CREATE.has(code) || cur.createAttempts >= MAX_CREATE_ATTEMPTS) { const next = { ...cur, state: 'refused', reason: `create_failed:${PERMANENT_CREATE.has(code) ? code : 'attempts'}`, doneAt: this.iso() }; writeIntent(this.project, next); auditOf(this.project, 'refused', next, next.reason); return false; }
      this.log(`proactive ${sendId.slice(0, 8)}: createMessage failed (${code}); will retry after the evidence check`); writeIntent(this.project, { ...cur, heldReason: 'create_retry', retryAt: this.now() + RETRY_MS }); return false;
    }
    const next = { ...cur, state: 'materialized', mid: made.mid, outboxIds: made.outboxIds || [], materializedAt: this.iso() }; delete next.heldReason; delete next.retryAt;
    writeIntent(this.project, next); auditOf(this.project, 'materialized', next);
    return true;
  }
}

// The worker's hook (one call from Worker.threadTick): drive the consumer while a policy file or an intent directory exists; redact old intent text hourly. A failure is logged, never thrown.
export function driveProactive(w) {
  if (!w.rt || w.stopped || !(policyExists(w.project) || existsSync(proactiveDirOf(w.project)))) return;
  w.proactive ||= new ProactiveSendConsumer({ project: w.project, hooksDir: w.hooksDir, rt: w.rt, kick: () => w.kickOutbox(), log: (m) => w.log(m) });
  w.proactive.tick().catch((e) => w.log(`proactive tick error: ${e && e.message}`));
  if (Date.now() - (w.proactiveRetainAt || 0) > 3600000) { w.proactiveRetainAt = Date.now(); try { retainIntents(w.project); } catch (e) { w.log(`proactive retention error: ${e && e.message}`); } }
}
