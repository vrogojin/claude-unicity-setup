// a2a-proactive-worker.mjs — the WORKER side of the proactive send (docs/a2a-proactive-send.md): turns a create-once INTENT (lib/a2a-proactive-store.mjs) into ONE signed thread message through
// the ordinary thread path (`svc.createMessage`, the call `a2a-send --thread --reply-to` uses). From there the existing outbox pump owns delivery (outbound guard, recipient check, binding gate at
// the publish boundary, relay-confirmed `relay_accepted`). This module never publishes.
//
// FAIL CLOSED ON AMBIGUITY, NEVER A SECOND ATTEMPT. `createMessage` persists the recoverable outbound manifest, then the message file, then the outbox record, so a crash or an error can leave any
// prefix of a message behind, and the thread service's heal may restore it later. Therefore the intent is stamped `materializing` DURABLY before `createMessage` is called, and an intent in that state
// is NEVER touched again by this process: no retry, no second `createMessage`, no adoption by guessing. A crash between the stamp and the end, an error from `createMessage`, or evidence that cannot be
// read leaves it there for MANUAL reconciliation (doctor `proactive_intent_manual_reconcile`; the operator looks with `a2a-thread.sh` and ends it with `a2a-proactive.sh resolve`). The same rule
// holds after materialization: a message whose first publication did not end in a confirmed `relay_accepted` (outcome unknown, rejected, a claim that died) is HELD by the pump's publish-time check
// for the operator, never retried automatically.
//
// The worker is authoritative for WHERE a message goes and WHAT it may contain: per intent, in order: the grant the intent was admitted under is unchanged (revoked / expired / removed / replaced /
// other peer, thread, caller or identity -> `refused policy_changed`); binding pin; recipient authorized (uncached registry); thread has exactly {self, peer} and `re` is in it; key-material screen;
// the outbound guard (async, so BEFORE the lock); then, under `pi-<sendId>`: every authority check AGAIN (a revoke or rebind during the guard wait wins and no outbox record is created), stamp,
// createMessage, stamp. The budget, one-send-per-turn and the caller's identity are the front end's, enforced under its lock.
// The pump asks `publishCheck` before it claims a proactive message: a grant revoked or expired, a changed binding, or an earlier unconfirmed attempt holds the record instead.

import { existsSync } from 'node:fs';
import { policyExists, findGrant, readPolicyFile, grantStatus, grantFingerprint } from './a2a-proactive.mjs';
import { claimGenesis, settleGenesis, readGenesis } from './a2a-proactive-genesis.mjs';
import { isRevoked, appendAudit, budgetState, readIntent, writeIntent, withIntentLock, proactiveDirOf, auditIntent as auditOf, retainIntents, scanIntents } from './a2a-proactive-store.mjs';
import { grantProblemFor } from './a2a-proactive-gate.mjs';
import { proactiveRuntimeProblem } from './a2a-proactive-acl.mjs';
import { outboundGuardCheckAsync, GUARD_UNAVAILABLE_REASON } from './a2a-outbound-guard.mjs';
import { makeCanSendTo } from './a2a-thread-runtime.mjs';
import { bindingGate } from './a2a-identity.mjs';
export { grantProblemFor, publishCheck } from './a2a-proactive-gate.mjs';
import { pubkeyXOnly } from './a2a-thread-crypto.mjs';

const TRANSIENT = new Set(['guard_unavailable', 'registry_unavailable', 'signing_unavailable', 'private_state']);
// codes `createMessage` throws BEFORE anything is persisted (validation): the intent can never become a message
const PERMANENT_CREATE = new Set(['bad_re', 'to_not_participant', 'not_participant', 'unknown_thread', 'bad_to', 'bad_arg', 'bad_tid', 'bad_text', 'bad_kind', 'bad_cc', 'bad_participants', 'text_too_long', 'self_invalid']);
const RETRY_MS = 30000; const HEX64G = /[0-9a-f]{64}/gi;

// Is the identity's private key (or a PEM private key / nsec) in the text? -> true to refuse. Sees the key only because the worker holds it.
export function secretInText(text, { privHex = null, selfHex = null } = {}) {
  const t = String(text);
  if (/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(t) || /\bnsec1[02-9ac-hj-np-z]{20,}/i.test(t)) return true;
  if (privHex && t.toLowerCase().includes(privHex.toLowerCase())) return true;
  if (selfHex) for (const h of (t.match(HEX64G) || []).slice(0, 32)) { try { if (pubkeyXOnly(h.toLowerCase()) === selfHex) return true; } catch { /* not a scalar */ } }
  return false;
}

export class ProactiveSendConsumer {
  // rt = the worker's thread runtime { svc, store, inbox, selfHex, privHex }; guard/canSendTo/gate injectable for tests
  constructor({ project, hooksDir, rt, kick = () => {}, log = () => {}, now = Date.now, guard = null, canSendTo = null, gate = bindingGate, acl = proactiveRuntimeProblem, claim = claimGenesis }) {
    Object.assign(this, { project, hooksDir, rt, kick, log, now, gate, acl, claim });
    this.guard = guard || (({ to, text }) => outboundGuardCheckAsync({ project, hooksDir, to, text }));
    this.canSendTo = canSendTo || makeCanSendTo({ project, hooksDir, svc: rt.svc });
    this.busy = false;
    // heal (thread service) recreates a lost proactive outbox record only for an OPEN intent
    try { rt.svc.proactiveGate = (prov) => { const i = readIntent(project, String(prov.sendId)); return !!i && i.grantId === prov.grantId && (i.state === 'materializing' || i.state === 'materialized'); }; } catch { /* a stub runtime: nothing to wire */ }
  }
  iso() { return new Date(this.now()).toISOString(); }
  // one pass over the intents that may still become a message (never overlaps itself); `materializing` ones are NEVER processed (manual reconciliation)
  async tick() {
    if (this.busy) return 0; this.busy = true; let n = 0;
    try { for (const i of scanIntents(this.project).intents) { if (i.state === 'materializing' && !(this.reported ||= new Set()).has(i.sendId)) { this.reported.add(i.sendId); this.log(`proactive ${i.sendId.slice(0, 8)}: left materializing (${i.heldReason || 'interrupted'}); never retried: a2a-proactive.sh resolve --send-id ${i.sendId.slice(0, 12)} --dismiss|--adopt <mid> --yes`); } if (i.state !== 'intent' || (i.retryAt && i.retryAt > this.now())) continue; if (await this.process(i.sendId)) n++; } }
    finally { this.busy = false; }
    return n;
  }
  // set the terminal / transient outcome (state is re-read under the lock: a concurrent writer wins)
  settle(sendId, patch, ev = null, reason = null) {
    return withIntentLock(this.project, sendId, () => {
      const cur = readIntent(this.project, sendId); if (!cur || cur.state !== 'intent') return false;
      const next = { ...cur, ...patch }; writeIntent(this.project, next); if (ev) auditOf(this.project, ev, next, reason); return true;
    });
  }
  refuse(i, reason) { this.log(`proactive ${i.sendId.slice(0, 8)}: refused (${reason})`); return this.settle(i.sendId, { state: 'refused', reason, doneAt: this.iso() }, 'refused', reason); }
  hold(i, reason) {
    if (TRANSIENT.has(reason)) { this.log(`proactive ${i.sendId.slice(0, 8)}: waiting (${reason})`); return this.settle(i.sendId, { heldReason: reason, retryAt: this.now() + RETRY_MS }); }
    this.log(`proactive ${i.sendId.slice(0, 8)}: held (${reason})`); return this.settle(i.sendId, { state: 'held', reason, doneAt: this.iso() }, 'held', reason);
  }
  // The authority checks that must hold AT the materialization boundary (sync): -> null | { refuse } | { hold }
  authority(i) {
    const { rt } = this;
    if (grantProblemFor(this.project, i, { selfHex: rt.selfHex, now: this.now() })) return { refuse: 'policy_changed' };
    if (this.acl(this.project)) return { hold: 'private_state' };   // win32: the proactive state is not private to this user; retried after the operator fixes the ACL (doctor-acl)
    const g = this.gate(this.project, i.pin); if (!g.ok) return { hold: g.reason || 'binding_held' };
    const c = this.canSendTo.check(i.peer); if (!c.ok) return { hold: c.reason };
    if (i.genesis) return this.genesisLimits(i);   // a one-shot new-thread intent has no thread to check; the claim makes its creation exactly-once
    let meta; try { meta = rt.store.getThread(i.tid); } catch { meta = null; }
    const parts = meta && Array.isArray(meta.participants) ? [...meta.participants].sort() : null;
    if (!parts || parts.length !== 2 || !parts.includes(rt.selfHex) || !parts.includes(i.peer)) return { refuse: 'thread_changed' };
    { let own = []; try { own = rt.store.listMessages(i.tid).filter((r) => r.msg.author === rt.selfHex); } catch { return { refuse: 'thread_changed' }; }
      for (const r of own) { let m = null; try { m = rt.store.getOutManifest(i.tid, r.msg.mid); } catch { return { refuse: 'thread_changed' }; } const pv = m && m.ob && m.ob[i.peer] && m.ob[i.peer].provenance && m.ob[i.peer].provenance.proactive;
        if (pv) { const pi = readIntent(this.project, String(pv.sendId)); if (pi && (pi.state === 'refused' || pi.state === 'held')) return { refuse: 'predecessor_dismissed' }; } } }   // a dismissed message must not become a causal parent
    if (i.re) { let has = false; try { has = rt.store.listMessages(i.tid).some((r) => r.msg.mid === i.re); } catch { has = false; } if (!has) return { refuse: 'thread_changed' }; }
    return null;
  }
  // per-grant rate / count limits of a create-thread intent (the front end counted them too; the worker is authoritative): -> null | { refuse }
  genesisLimits(i) {
    const pol = readPolicyFile(this.project); const g = pol.kind === 'ok' ? findGrant(pol.policy, i.grantId) : null; if (!g) return { refuse: 'policy_changed' };
    const b = budgetState(this.project, g, this.now()); return b.used.hour > b.limits.perHour || b.used.day > b.limits.perDay ? { refuse: 'rate_limit' } : null;
  }
  // an intent that must wait for the operator: it stays `materializing` (never retried) and is reported in the log and by the doctor
  ambiguous(stamped, reason, why) { this.log(`proactive ${stamped.sendId.slice(0, 8)}: ${reason}; ${why}`); writeIntent(this.project, { ...stamped, heldReason: `manual_reconcile:${reason}` }); auditOf(this.project, 'ambiguous', stamped, reason); return false; }
  async process(sendId) {
    const i = readIntent(this.project, sendId); if (!i || i.state !== 'intent') return false;
    const a = this.authority(i); if (a) return a.refuse ? this.refuse(i, a.refuse) : this.hold(i, a.hold);
    if (!this.rt.privHex) return this.hold(i, 'signing_unavailable');
    if (secretInText(i.text, { privHex: this.rt.privHex, selfHex: this.rt.selfHex })) return this.refuse(i, 'secret_material');
    const v = await this.guard({ to: i.peer, text: i.text });
    if (!v.allow) return this.hold(i, v.unavailable || v.reason === GUARD_UNAVAILABLE_REASON ? 'guard_unavailable' : 'content_guard_quarantine');
    const out = withIntentLock(this.project, sendId, () => this.materialize(sendId));
    if (out) this.kick();
    return out;
  }
  // under the lock, synchronous: authority again -> stamp `materializing` (durable) -> createMessage -> stamp. -> true when materialized. NEVER entered for a `materializing` intent.
  materialize(sendId) {
    const cur = readIntent(this.project, sendId); if (!cur || cur.state !== 'intent') return false;
    const a = this.authority(cur);   // the guard was awaited: a revoke / rebind / expiry that landed meanwhile wins, and nothing is created
    if (a && a.hold && TRANSIENT.has(a.hold)) { writeIntent(this.project, { ...cur, heldReason: a.hold, retryAt: this.now() + RETRY_MS }); return false; }
    if (a) { const next = { ...cur, state: a.refuse ? 'refused' : 'held', reason: a.refuse || a.hold, doneAt: this.iso() }; writeIntent(this.project, next); auditOf(this.project, a.refuse ? 'refused' : 'held', next, next.reason); return false; }
    const stamped = { ...cur, state: 'materializing', materializeAt: this.iso() }; delete stamped.heldReason; delete stamped.retryAt;
    writeIntent(this.project, stamped);   // durable BEFORE createMessage: from here on a crash leaves a state this process never retries
    const provenance = { proactive: { sendId: cur.sendId, grantId: cur.grantId } };
    if (!cur.genesis && isRevoked(this.project, cur.grantId)) { const next = { ...stamped, state: 'refused', reason: 'policy_changed', doneAt: this.iso() }; writeIntent(this.project, next); auditOf(this.project, 'refused', next, next.reason); return false; }   // the last look before the message exists
    let made;
    try {
      if (cur.genesis) {   // exactly-once: the create-once claim comes BEFORE createMessage; a second intent (or a restart after a crash) finds it taken and creates nothing
        const pol = readPolicyFile(this.project); const g = pol.kind === 'ok' ? findGrant(pol.policy, cur.grantId) : null;
        if (!g || !g.genesis || grantStatus(g, this.now()) !== 'ok' || isRevoked(this.project, g.grantId) || grantFingerprint(g) !== cur.grantHash || g.genesis.topic !== cur.genesis.topic) { const next = { ...stamped, state: 'refused', reason: 'policy_changed', doneAt: this.iso() }; writeIntent(this.project, next); auditOf(this.project, 'refused', next, next.reason); return false; }
        let cl; try { cl = this.claim(this.project, g, cur.sendId, this.iso()); } catch (e) { return this.ambiguous(stamped, `claim_failed:${(e && e.code) || 'error'}`, 'nothing was created (the claim comes first): `resolve --dismiss` ends it'); }
        if (!cl.created) { const next = { ...stamped, state: 'refused', reason: 'genesis_taken', doneAt: this.iso() }; writeIntent(this.project, next); auditOf(this.project, 'refused', next, next.reason); return false; }
        if (cl.durable === false) return this.ambiguous(stamped, 'claim_not_durable', 'the claim could not be made durable, so NO message was created: `resolve --dismiss` ends it');
        const back = readGenesis(this.project, cur.grantId); if (back.kind !== 'ok' || back.rec.sendId !== cur.sendId || back.rec.state !== 'claimed' || back.rec.grantHash !== cur.grantHash || back.rec.peer !== cur.peer || back.rec.topic !== cur.genesis.topic) return this.ambiguous(stamped, 'claim_unreadable', 'the claim cannot be read back, so NO message was created: `resolve --dismiss` ends it');   // a short or damaged write must not be trusted
        if (isRevoked(this.project, g.grantId)) { try { settleGenesis(this.project, cur.grantId, cur.sendId, { state: 'dismissed', dismissedAt: this.iso() }); } catch { /* the claim stays: spent */ } const next = { ...stamped, state: 'refused', reason: 'policy_changed', doneAt: this.iso() }; writeIntent(this.project, next); auditOf(this.project, 'refused', next, next.reason); return false; }   // the last look before the message exists
        made = this.rt.svc.createMessage({ tid: null, topic: cur.genesis.topic, participants: [this.rt.selfHex, cur.peer], to: [cur.peer], text: cur.text, kind: 'a2a.message', receipts: true, provenance, holdCommit: true });
      } else made = this.rt.svc.createMessage({ tid: cur.tid, to: [cur.peer], re: cur.re || undefined, text: cur.text, kind: 'a2a.message', receipts: true, provenance, holdCommit: true });
    }
    catch (e) {
      const code = (e && e.code) || 'error';
      if (PERMANENT_CREATE.has(code)) { if (cur.genesis) { try { settleGenesis(this.project, cur.grantId, cur.sendId, { state: 'dismissed', dismissedAt: this.iso() }); } catch { /* the claim stays: the grant is spent either way */ } } const next = { ...stamped, state: 'refused', reason: `create_failed:${code}`, doneAt: this.iso() }; writeIntent(this.project, next); auditOf(this.project, 'refused', next, next.reason); return false; }
      this.log(`proactive ${sendId.slice(0, 8)}: createMessage failed (${code}): the outcome is ambiguous, the intent is held for MANUAL reconciliation`);
      writeIntent(this.project, { ...stamped, heldReason: `manual_reconcile:${code}` }); auditOf(this.project, 'ambiguous', stamped, `createMessage_${code}`); return false;
    }
    if (cur.genesis) {   // the record is bound BEFORE the intent is marked materialized: a crash in between leaves `materializing` + a bound record, which `resolve --adopt` completes
      settleGenesis(this.project, cur.grantId, cur.sendId, { state: 'bound', tid: made.tid, mid: made.mid, boundAt: this.iso() });
      try { appendAudit(this.project, { ev: 'genesis', sendId: cur.sendId, grantId: cur.grantId, tid: made.tid, mid: made.mid, peer: cur.peer.slice(0, 8), topic: cur.genesis.topic }); } catch { /* the record is the truth; the audit line is best effort here */ }
    }
    const next = { ...stamped, state: 'materialized', ...(cur.genesis ? { tid: made.tid } : {}), mid: made.mid, outboxIds: made.outboxIds || [], materializedAt: this.iso() };
    writeIntent(this.project, next); auditOf(this.project, 'materialized', next);
    this.rt.svc.commitHeld(made.held || []);   // ONLY now can a pump claim the record: it never sees the creation window (a crash before this line leaves `creating`; heal commits it and the pump holds it as unreconciled)
    return true;
  }
}

// The worker's hook (one call from Worker.threadTick): drive the consumer while a grant file or an intent directory exists; redact old intent text hourly. A failure is logged, never thrown.
export function driveProactive(w) {
  if (!w.rt || w.stopped || !(policyExists(w.project) || existsSync(proactiveDirOf(w.project)))) return;
  w.proactive ||= new ProactiveSendConsumer({ project: w.project, hooksDir: w.hooksDir, rt: w.rt, kick: () => w.kickOutbox(), log: (m) => w.log(m) });
  w.proactive.tick().catch((e) => w.log(`proactive tick error: ${e && e.message}`));
  if (Date.now() - (w.proactiveRetainAt || 0) > 3600000) { w.proactiveRetainAt = Date.now(); try { retainIntents(w.project); } catch (e) { w.log(`proactive retention error: ${e && e.message}`); } }
}
