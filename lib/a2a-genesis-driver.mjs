// a2a-genesis-driver.mjs — the WORKER side of the one-shot new-thread grant (docs/a2a-proactive-send.md "Journal and fault model"): journal `submitted` -> `built` -> `publishing` -> `sent | unknown | rejected`.
//
//   build    authority + screens, then the message is SIGNED from the stored terms and the STORED timestamp (the same bytes' identity for every worker: two workers can only ever produce the same message id) and
//            its exact bytes are written into the journal by the compare-and-set. Nothing is visible outside the journal yet.
//   publish  `built -> publishing` is the ONLY permit. It is consumed inside the relay helper's pre-publication handshake (`onAttempt`; the helper publishes only after it returns true): (1) no earlier
//            attempt exists (the ledger `publish_attempted` stamp of this message id, the audit witness of the build); (2) the ledger is stamped STRICTLY (file and directory fsync, read back; any failure = no
//            ACK); (3) the journal moves to `publishing` under its lock with the checks (grant live, ended marker, binding gate, peer authorization) AGAIN; the nonce is derived from the grant id, so a second
//            permit cannot carry another nonce. One relay, one attempt: any answer other than "accepted" ends `unknown` / `rejected` and is NEVER retried; a record `publishing` whose owner process is gone is `unknown`.
//   project  an accepted message is projected into the thread store and the delivery ledger (idempotent, by mid): no outbox record, no manifest, so no pump, heal, retention or resend timer ever sees it.
// A transient obstacle (guard or registry unreachable, no signing key) only waits; every refusal closes the journal (ended marker first). Recovery never grants a permit and never reverses a terminal state.

import { createHash, randomBytes } from 'node:crypto';
import { readPolicyFile, findGrant, grantStatus } from './a2a-proactive.mjs';
import { readJournal, listJournals, advance, authorityProblem } from './a2a-proactive-genesis.mjs';
import { appendAudit, readAudit } from './a2a-proactive-store.mjs';
import { proactiveRuntimeProblem } from './a2a-proactive-acl.mjs';
import { outboundGuardCheckAsync, GUARD_UNAVAILABLE_REASON } from './a2a-outbound-guard.mjs';
import { makeCanSendTo, relaySend, relaysFor } from './a2a-thread-runtime.mjs';
import { bindingGate } from './a2a-identity.mjs';
import { buildMessage, outboxIdFor } from './a2a-thread.mjs';
import { fsyncDirStrict } from './a2a-inbox.mjs';
import { secretInText } from './a2a-proactive-worker.mjs';

const TRANSIENT = new Set(['guard_unavailable', 'registry_unavailable', 'signing_unavailable', 'private_state']);
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return !!e && e.code === 'EPERM'; } };
export const permitNonce = (grantId) => createHash('sha256').update(`genesis-permit|${grantId}`).digest('hex').slice(0, 32);

export class GenesisDriver {
  // rt = the worker's thread runtime; send / guard / canSendTo / gate / acl / alive / syncDir injectable for tests
  constructor({ project, hooksDir, rt, helper, identityFile, relays = null, log = () => {}, now = Date.now, send = relaySend, guard = null, canSendTo = null, gate = bindingGate, acl = proactiveRuntimeProblem, alive = pidAlive, syncDir = fsyncDirStrict }) {
    Object.assign(this, { project, hooksDir, rt, helper, identityFile, relays, log, now, send, gate, acl, alive, syncDir });
    this.guard = guard || (({ to, text }) => outboundGuardCheckAsync({ project, hooksDir, to, text }));
    this.canSendTo = canSendTo || makeCanSendTo({ project, hooksDir, svc: rt.svc });
    this.busy = false; this.waitUntil = new Map(); this.instance = randomBytes(8).toString('hex');
  }
  iso() { return new Date(this.now()).toISOString(); }
  // Everything that must hold at a decision point (sync): -> null | reason. Used by `build` and again inside the permit and at the ACK.
  problem(rec) {
    const pol = readPolicyFile(this.project); const g = pol.kind === 'ok' ? findGrant(pol.policy, rec.grantId) : null;
    if (!g || !g.genesis) return 'policy_changed'; const ap = authorityProblem(this.project, g); if (ap) return ap;
    if (grantStatus(g, this.now()) !== 'ok') return 'grant_expired';
    if (this.acl(this.project)) return 'private_state';
    const b = this.gate(this.project, rec.submitted ? rec.submitted.pin : null); if (!b.ok) return b.reason || 'binding_held';
    const c = this.canSendTo.check(rec.terms.peer); if (!c.ok) return c.reason || 'recipient_not_authorized';
    return null;
  }
  // A SECOND witness besides the journal: the audit log (the build) and the delivery ledger (the attempt). A journal restored to an older state cannot sign or publish again.
  built(rec) { return readAudit(this.project).some((e) => e.grantId === rec.grantId && e.ev === 'genesis_built'); }
  ledger(rec) { return this.rt.inbox.outboundGet(outboxIdFor(rec.built.mid, rec.terms.peer)); }
  attempted(rec) { const l = this.ledger(rec); return !!(l && (!l.stages || Array.isArray(l.stages) || l.stages.publish_attempted || l.stages.relay_accepted)); }   // a ledger that exists but cannot show its stages is NOT proof of "no attempt"
  async tick() {
    if (this.busy) return 0; this.busy = true; let n = 0;
    try {
      for (const id of listJournals(this.project)) {
        const r = readJournal(this.project, id); if (r.kind !== 'ok') { if (!this.waitUntil.has(`bad-${id}`)) { this.waitUntil.set(`bad-${id}`, 1); this.log(`proactive journal ${id.slice(0, 8)} unreadable (${r.kind}${r.problem ? `: ${r.problem}` : ''}): no authority`); } continue; }
        if ((this.waitUntil.get(id) || 0) > this.now()) continue;
        try {
          let rec = r.rec;
          if (['granted', 'submitted', 'built'].includes(rec.state) && Date.parse(rec.terms.expiresAt) <= this.now()) { this.close(rec, rec.state, 'grant_expired'); continue; }   // an expired grant ends (and, hourly, is retained away)
          if (rec.state === 'publishing') {   // only a DEAD owner is a restart: a live one (another worker, this one) is publishing right now
            const o = rec.publishing.owner; if (o && (o.instance === this.instance || this.alive(o.pid))) continue;
            advance(this.project, id, 'publishing', 'unknown', { outcome: { reason: 'restart_after_permit' } }, { now: this.now }); this.log(`proactive ${id.slice(0, 8)}: found publishing with a dead owner: unknown (never retried)`); n++; continue;
          }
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
    if (this.built(rec)) return this.close(rec, 'submitted', 'audit_witness');   // a built envelope was already recorded: this journal was restored
    this.rt.svc._requireKey();
    const parts = [this.rt.selfHex, rec.terms.peer].sort(); let b;
    try { b = buildMessage({ privHex: this.rt.privHex, kind: 'a2a.message', tid: null, topic: rec.terms.topic, participants: parts, to: [rec.terms.peer], ts: rec.submitted.ts, text: rec.submitted.text, receipts: true }); }   // the STORED timestamp: every worker derives the same message id
    catch (e) { return this.close(rec, 'submitted', `build_failed:${(e && e.code) || 'error'}`); }
    advance(this.project, rec.grantId, 'submitted', 'built', { built: { tid: b.tid, mid: b.mid, json: b.json } }, { now: this.now, pre: () => this.problem(rec) });   // the CAS: one `built` ever persists
    try { appendAudit(this.project, { ev: 'genesis_built', grantId: rec.grantId, tid: b.tid, mid: b.mid }); } catch (e) { this.log(`proactive ${rec.grantId.slice(0, 8)}: audit line not written (${e && e.message}); the journal is the record`); }
    return true;
  }
  // the STRICT ledger stamp (a failure or a stamp that cannot be read back means no permit)
  stamp(rec, nonce) {
    const ib = this.rt.inbox; const oid = outboxIdFor(rec.built.mid, rec.terms.peer); const to = rec.terms.peer; const tid = rec.built.tid;
    if (!ib.outboundGet(oid)) ib.outboundStage(oid, 'publish_queued', { to, convId: tid }, { to, convId: tid, sent: rec.submitted.text.slice(0, 4000) });
    ib.outboundStage(oid, 'publish_attempted', { to, convId: tid, nonce }, {}); this.syncDir(ib.dirs.outbound);
    const l = ib.outboundGet(oid); if (!(l && l.id === oid && l.stages && !Array.isArray(l.stages) && l.stages.publish_attempted)) throw Object.assign(new Error('stamp_not_readable'), { code: 'ESTAMP' });
  }
  async publish(rec) {
    const why = this.problem(rec); if (why) return TRANSIENT.has(why) ? this.wait(rec, why) : this.close(rec, 'built', why);
    if (this.attempted(rec)) return this.close(rec, 'built', 'ledger_witness');   // a publication was already attempted: this journal was restored
    const v = await this.guard({ to: rec.terms.peer, text: rec.submitted.text });
    if (!v.allow) return v.unavailable || v.reason === GUARD_UNAVAILABLE_REASON ? this.wait(rec, 'guard_unavailable') : this.close(rec, 'built', 'content_guard_quarantine');
    const nonce = permitNonce(rec.grantId); const to = rec.terms.peer;
    const permit = (a) => {   // SYNC, inside the helper handshake: the helper publishes only after this returns true
      try {
        const w = this.problem(rec); if (w) throw Object.assign(new Error(w), { code: w });
        if (this.attempted(rec)) throw Object.assign(new Error('ledger_witness'), { code: 'ledger_witness' });
        this.stamp(rec, nonce);   // FIRST (strict): a permit that dies after this point can never be granted a second time
        advance(this.project, rec.grantId, 'built', 'publishing', { publishing: { nonce, eventId: a.eventId, relay: a.relay, at: this.iso(), owner: { instance: this.instance, pid: process.pid } } }, { now: this.now, pre: () => this.problem(rec) });
        return true;
      } catch (e) { this.log(`proactive ${rec.grantId.slice(0, 8)}: no permit (${e && e.code ? e.code : e && e.message})`); return false; }
    };
    const relays = (this.relays || relaysFor(this.project)).slice(0, 1);   // one relay, one attempt: no fallback
    const r = await this.send({ helper: this.helper, identityFile: this.identityFile, relays, to, body: rec.built.json, singleAttempt: true, onAttempt: permit, gate: () => !this.problem(rec) });   // the gate runs again after the permit, right before the ACK
    const cur = readJournal(this.project, rec.grantId); if (cur.kind !== 'ok' || cur.rec.state !== 'publishing') return false;   // no permit of ours was consumed: `built` waits for the next ordinary step
    const o = cur.rec.publishing.owner; if (!o || o.instance !== this.instance) return false;   // another worker's attempt is not ours to finalize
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
