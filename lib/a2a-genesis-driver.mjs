// a2a-genesis-driver.mjs — the WORKER side of the one-shot new-thread grant (docs/a2a-proactive-send.md "Journal and fault model"): journal `submitted` -> `built` -> `publishing` -> `sent | unknown | rejected`.
//
//   build    authority + screens, then the message is SIGNED here (a2a-thread.mjs buildMessage) and its exact bytes are written into the journal. Nothing is visible outside the journal yet.
//   publish  `built -> publishing` is the ONLY permit and it is consumed durably INSIDE the relay helper's pre-publication handshake (`onAttempt`): under the journal lock, with the same checks again
//            (grant live, binding gate, peer authorized), then the ledger is stamped (failure = no publication). Only then does the helper publish. One relay, one attempt: any answer other than
//            "accepted" ends as `unknown` / `rejected` and is NEVER retried; a record found `publishing` after a restart is `unknown`.
//   project  an accepted message is projected into the thread store and the delivery ledger (idempotent, by mid): no outbox record, no manifest, so no pump, heal, retention or resend timer ever sees it.
// A transient obstacle (guard or registry unreachable, no signing key) only waits; every refusal closes the journal. Recovery never grants a permit and never reverses a terminal state.

import { randomBytes } from 'node:crypto';
import { readPolicyFile, findGrant, grantStatus } from './a2a-proactive.mjs';
import { readJournal, listJournals, advance, authorityProblem } from './a2a-proactive-genesis.mjs';
import { proactiveRuntimeProblem } from './a2a-proactive-acl.mjs';
import { outboundGuardCheckAsync, GUARD_UNAVAILABLE_REASON } from './a2a-outbound-guard.mjs';
import { makeCanSendTo, relaySend, relaysFor } from './a2a-thread-runtime.mjs';
import { bindingGate } from './a2a-identity.mjs';
import { buildMessage, outboxIdFor } from './a2a-thread.mjs';
import { appendAudit, readAudit } from './a2a-proactive-store.mjs';
import { secretInText } from './a2a-proactive-worker.mjs';

const TRANSIENT = new Set(['guard_unavailable', 'registry_unavailable', 'signing_unavailable', 'private_state']);

export class GenesisDriver {
  // w = { project, hooksDir, rt, helper, identityFile, relays?, log }; send / guard / canSendTo / gate / acl injectable for tests
  constructor({ project, hooksDir, rt, helper, identityFile, relays = null, log = () => {}, now = Date.now, send = relaySend, guard = null, canSendTo = null, gate = bindingGate, acl = proactiveRuntimeProblem }) {
    Object.assign(this, { project, hooksDir, rt, helper, identityFile, relays, log, now, send, gate, acl });
    this.guard = guard || (({ to, text }) => outboundGuardCheckAsync({ project, hooksDir, to, text }));
    this.canSendTo = canSendTo || makeCanSendTo({ project, hooksDir, svc: rt.svc });
    this.busy = false; this.waitUntil = new Map();
  }
  iso() { return new Date(this.now()).toISOString(); }
  // Everything that must hold at a decision point (sync): -> null | reason. Used by `build` and again inside the permit.
  problem(rec) {
    const pol = readPolicyFile(this.project); const g = pol.kind === 'ok' ? findGrant(pol.policy, rec.grantId) : null;
    if (!g || !g.genesis) return 'policy_changed'; const ap = authorityProblem(this.project, g); if (ap) return ap;
    if (grantStatus(g, this.now()) !== 'ok') return 'grant_expired';
    if (this.acl(this.project)) return 'private_state';
    const b = this.gate(this.project, rec.submitted ? rec.submitted.pin : null); if (!b.ok) return b.reason || 'binding_held';
    const c = this.canSendTo.check(rec.terms.peer); if (!c.ok) return c.reason || 'recipient_not_authorized';
    return null;
  }
  // A SECOND witness besides the journal (the append-only audit log and the ledger): a journal restored to an older state cannot sign or publish again. -> true when `ev` was already recorded for this grant
  witness(rec, ev) { return readAudit(this.project).some((e) => e.grantId === rec.grantId && e.ev === ev); }
  attempted(rec) { const l = this.rt.inbox.outboundGet(outboxIdFor(rec.built.mid, rec.terms.peer)); return !!(l && l.stages && (l.stages.publish_attempted || l.stages.relay_accepted)); }
  async tick() {
    if (this.busy) return 0; this.busy = true; let n = 0;
    try {
      for (const id of listJournals(this.project)) {
        const r = readJournal(this.project, id); if (r.kind !== 'ok') { if (!this.waitUntil.has(`bad-${id}`)) { this.waitUntil.set(`bad-${id}`, 1); this.log(`proactive journal ${id.slice(0, 8)} unreadable (${r.kind}${r.problem ? `: ${r.problem}` : ''}): no authority`); } continue; }
        if (!r.rec.terms.genesis || (this.waitUntil.get(id) || 0) > this.now()) continue;
        try {
          let rec = r.rec;
          if (rec.state === 'publishing') { advance(this.project, id, 'publishing', 'unknown', { outcome: { reason: 'restart_after_permit' } }, { now: this.now }); this.log(`proactive ${id.slice(0, 8)}: found publishing after a restart: unknown (never retried)`); n++; continue; }
          if (rec.state === 'submitted') { if (!(await this.build(rec))) continue; n++; const c = readJournal(this.project, id); if (c.kind !== 'ok') continue; rec = c.rec; }
          if (rec.state === 'built' && await this.publish(rec)) n++;
          const s = readJournal(this.project, id); if (s.kind === 'ok' && s.rec.state === 'sent' && !s.rec.projectedAt) this.project_(s.rec);
        } catch (e) { this.log(`proactive ${id.slice(0, 8)}: ${e && e.message}`); }
      }
    } finally { this.busy = false; }
    return n;
  }
  close(rec, from, reason) { this.log(`proactive ${rec.grantId.slice(0, 8)}: closed (${reason})`); try { advance(this.project, rec.grantId, from, 'closed', { reason }, { now: this.now }); } catch { /* it moved meanwhile */ } return true; }
  wait(rec, reason) { this.waitUntil.set(rec.grantId, this.now() + 30000); this.log(`proactive ${rec.grantId.slice(0, 8)}: waiting (${reason})`); return false; }
  async build(rec) {
    const why = this.problem(rec); if (why) return TRANSIENT.has(why) ? this.wait(rec, why) : this.close(rec, 'submitted', why);
    if (!this.rt.privHex) return this.wait(rec, 'signing_unavailable');
    if (secretInText(rec.submitted.text, { privHex: this.rt.privHex, selfHex: this.rt.selfHex })) return this.close(rec, 'submitted', 'secret_material');
    if (this.witness(rec, 'genesis_built')) return this.close(rec, 'submitted', 'audit_witness');   // a built envelope was already recorded: this journal was restored
    this.rt.svc._requireKey();
    const parts = [this.rt.selfHex, rec.terms.peer].sort(); let b;
    try { b = buildMessage({ privHex: this.rt.privHex, kind: 'a2a.message', tid: null, topic: rec.terms.topic, participants: parts, to: [rec.terms.peer], ts: this.rt.svc.now(), text: rec.submitted.text, receipts: true }); }
    catch (e) { return this.close(rec, 'submitted', `build_failed:${(e && e.code) || 'error'}`); }
    advance(this.project, rec.grantId, 'submitted', 'built', { built: { tid: b.tid, mid: b.mid, json: b.json } }, { now: this.now, pre: () => this.problem(rec) });
    try { appendAudit(this.project, { ev: 'genesis_built', grantId: rec.grantId, tid: b.tid, mid: b.mid }); } catch (e) { this.log(`proactive ${rec.grantId.slice(0, 8)}: audit line not written (${e && e.message}); the journal is the record`); }
    return true;
  }
  async publish(rec) {
    const why = this.problem(rec); if (why) return TRANSIENT.has(why) ? this.wait(rec, why) : this.close(rec, 'built', why);
    if (this.attempted(rec) || this.witness(rec, 'genesis_permit')) return this.close(rec, 'built', 'ledger_witness');   // a publication was already attempted: this journal was restored
    const v = await this.guard({ to: rec.terms.peer, text: rec.submitted.text });
    if (!v.allow) return v.unavailable || v.reason === GUARD_UNAVAILABLE_REASON ? this.wait(rec, 'guard_unavailable') : this.close(rec, 'built', 'content_guard_quarantine');
    const nonce = randomBytes(16).toString('hex'); const oid = outboxIdFor(rec.built.mid, rec.terms.peer); const to = rec.terms.peer;
    const permit = (a) => {   // SYNC, inside the helper handshake: the helper publishes only after this returns true
      try {
        advance(this.project, rec.grantId, 'built', 'publishing', { publishing: { nonce, eventId: a.eventId, relay: a.relay, at: this.iso() } }, { now: this.now, pre: () => this.problem(rec) || (this.attempted(rec) || this.witness(rec, 'genesis_permit') ? 'ledger_witness' : null) });
        appendAudit(this.project, { ev: 'genesis_permit', grantId: rec.grantId, tid: rec.built.tid, mid: rec.built.mid, nonce });   // fatal: strict, like the ledger stamp below
        const ib = this.rt.inbox; if (!ib.outboundGet(oid)) ib.outboundStage(oid, 'publish_queued', { to, convId: rec.built.tid }, { to, convId: rec.built.tid, sent: rec.submitted.text.slice(0, 4000) });
        ib.outboundStage(oid, 'publish_attempted', { to, convId: rec.built.tid, nonce }, {});   // a failure here is FATAL: the permit is consumed, nothing is published (the record ends `unknown`)
        return true;
      } catch (e) { this.log(`proactive ${rec.grantId.slice(0, 8)}: no permit (${e && e.code ? e.code : e && e.message})`); return false; }
    };
    const relays = (this.relays || relaysFor(this.project)).slice(0, 1);   // one relay, one attempt: no fallback
    const r = await this.send({ helper: this.helper, identityFile: this.identityFile, relays, to, body: rec.built.json, singleAttempt: true, onAttempt: permit, gate: () => !this.problem(rec) });
    const cur = readJournal(this.project, rec.grantId); if (cur.kind !== 'ok' || cur.rec.state !== 'publishing') return false;   // no permit was consumed (nothing was published): `built` waits for the next ordinary step
    const patch = r.ok ? { outcome: { eventId: r.eventId, relay: r.relay, ts: r.ts, evidence: r.evidence } } : { outcome: { reason: String(r.error || 'no_relay_confirmed').slice(0, 160) } };
    const next = advance(this.project, rec.grantId, 'publishing', r.ok ? 'sent' : r.outcome === 'rejected' ? 'rejected' : 'unknown', patch, { now: this.now });
    if (next.state === 'sent') this.project_(next);
    return true;
  }
  project_(rec) {   // idempotent: thread store + ledger by mid, then the stamp
    this.rt.svc.projectPublished(rec.built.json, rec.terms.peer, { eventId: rec.outcome.eventId, relay: rec.outcome.relay, evidence: rec.outcome.evidence });
    advance(this.project, rec.grantId, 'sent', 'sent', { projectedAt: this.iso() }, { now: this.now });
  }
}
