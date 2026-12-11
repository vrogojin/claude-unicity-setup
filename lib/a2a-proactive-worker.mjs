// a2a-proactive-worker.mjs — the WORKER side of the proactive send (docs/a2a-proactive-send.md): turns a create-once INTENT (lib/a2a-proactive.mjs) into ONE signed thread message
// through the ordinary thread path (`svc.createMessage`, the call `a2a-send --thread --reply-to` uses). From there the existing outbox pump owns delivery (outbound guard, recipient
// check, binding gate at the publish boundary, relay-confirmed `relay_accepted`, retries of the SAME signed message). This module never publishes and never resends: an intent that
// reached `materialized` is never created again, whatever the relay says.
//
// Per intent, in order: re-read the policy (revoked / expired / replaced / other peer or thread -> `refused policy_changed`, nothing signed); binding pin; recipient authorization
// (uncached registry); thread participants are exactly {self, peer} and `re` is in the thread; the key-material screen (only the worker holds the key); the outbound guard
// (async, so it runs BEFORE the lock); then, under `pi-<sendId>`, stamp `materializing` -> createMessage -> `materialized`. A crash in between is adopted, never duplicated: the next
// tick searches the thread for our own message newer than the stamp with the same text hash. Transient causes (guard / registry / signing unavailable) keep the intent and retry;
// a quarantine, an unauthorized recipient or a changed binding is a terminal `held` the operator sees in `a2a-proactive.sh status` and the doctor.

import { existsSync } from 'node:fs';
import { sha, readIntent, listIntents, writeIntent, withIntentLock, readPolicyFile, policyStatus, policyExists, proactiveDirOf } from './a2a-proactive.mjs';
import { outboundGuardCheckAsync, GUARD_UNAVAILABLE_REASON } from './a2a-outbound-guard.mjs';
import { makeCanSendTo } from './a2a-thread-runtime.mjs';
import { bindingGate } from './a2a-identity.mjs';
import { pubkeyXOnly } from './a2a-thread-crypto.mjs';

const TRANSIENT = new Set(['guard_unavailable', 'registry_unavailable', 'signing_unavailable', 'create_retry']);
const PERMANENT_CREATE = new Set(['bad_re', 'to_not_participant', 'not_participant', 'unknown_thread', 'bad_to', 'bad_arg', 'bad_tid']);
const RETRY_MS = 30000;
const HEX64G = /[0-9a-f]{64}/gi;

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
  constructor({ project, hooksDir, rt, kick = () => {}, log = () => {}, now = Date.now, guard = null, canSendTo = null, gate = bindingGate }) {
    Object.assign(this, { project, hooksDir, rt, kick, log, now, gate });
    this.guard = guard || (({ to, text }) => outboundGuardCheckAsync({ project, hooksDir, to, text }));
    this.canSendTo = canSendTo || makeCanSendTo({ project, hooksDir, svc: rt.svc });
    this.busy = false;
  }
  // one pass over the unfinished intents (never overlaps itself); returns the number it settled or advanced
  async tick() {
    if (this.busy) return 0; this.busy = true; let n = 0;
    try { for (const i of listIntents(this.project)) { if ((i.state !== 'intent' && i.state !== 'materializing') || (i.retryAt && i.retryAt > this.now())) continue; if (await this.process(i.sendId)) n++; } }
    finally { this.busy = false; }
    return n;
  }
  // set the terminal / transient outcome (state is re-read under the lock: a concurrent writer wins)
  settle(sendId, patch) {
    return withIntentLock(this.project, sendId, () => { const cur = readIntent(this.project, sendId); if (!cur || (cur.state !== 'intent' && cur.state !== 'materializing')) return false; writeIntent(this.project, { ...cur, ...patch }); return true; });
  }
  refuse(i, reason) { this.log(`proactive ${i.sendId.slice(0, 8)}: refused (${reason})`); return this.settle(i.sendId, { state: 'refused', reason, doneAt: new Date(this.now()).toISOString() }); }
  hold(i, reason) {
    if (TRANSIENT.has(reason)) { this.log(`proactive ${i.sendId.slice(0, 8)}: waiting (${reason})`); return this.settle(i.sendId, { heldReason: reason, retryAt: this.now() + RETRY_MS }); }
    this.log(`proactive ${i.sendId.slice(0, 8)}: held (${reason})`); return this.settle(i.sendId, { state: 'held', reason, doneAt: new Date(this.now()).toISOString() });
  }
  // our own message in the intent's thread that this intent already produced (crash between createMessage and the `materialized` stamp), never one another intent owns
  adoptable(i) {
    const taken = new Set(listIntents(this.project).filter((x) => x.sendId !== i.sendId && x.mid).map((x) => x.mid));
    const hit = this.rt.store.listMessages(i.tid).map((r) => r.msg).filter((m) => m.author === this.rt.selfHex && Number(m.ts) >= Number(i.materializeAt || 0) && sha(m.text) === i.textSha && !taken.has(m.mid));
    return hit.length ? hit[0].mid : null;
  }
  async process(sendId) {
    let i = readIntent(this.project, sendId); if (!i || (i.state !== 'intent' && i.state !== 'materializing')) return false;
    if (i.state === 'materializing') { const done = withIntentLock(this.project, sendId, () => this.adopt(sendId)); if (done) return true; i = readIntent(this.project, sendId); if (!i || i.state !== 'materializing') return false; }
    const { rt } = this; const pol = readPolicyFile(this.project);
    const p = pol.kind === 'ok' ? pol.policy : null;
    if (!p || policyStatus(p, this.now()) !== 'ok' || p.policyId !== i.policyId || p.peer !== i.peer || p.tid !== i.tid || p.self !== rt.selfHex) return this.refuse(i, 'policy_changed');
    const g = this.gate(this.project, i.pin); if (!g.ok) return this.hold(i, g.reason || 'binding_held');
    const c = this.canSendTo.check(i.peer); if (!c.ok) return this.hold(i, c.reason);
    let meta; try { meta = rt.store.getThread(i.tid); } catch { meta = null; }
    const parts = meta && Array.isArray(meta.participants) ? [...meta.participants].sort() : null;
    if (!parts || parts.length !== 2 || !parts.includes(rt.selfHex) || !parts.includes(i.peer)) return this.refuse(i, 'thread_changed');
    if (i.re && !rt.store.listMessages(i.tid).some((r) => r.msg.mid === i.re)) return this.refuse(i, 'thread_changed');
    if (!rt.privHex) return this.hold(i, 'signing_unavailable');
    if (secretInText(i.text, { privHex: rt.privHex, selfHex: rt.selfHex })) return this.refuse(i, 'secret_material');
    const v = await this.guard({ to: i.peer, text: i.text });
    if (!v.allow) return this.hold(i, v.unavailable || v.reason === GUARD_UNAVAILABLE_REASON ? 'guard_unavailable' : 'content_guard_quarantine');
    const out = withIntentLock(this.project, sendId, () => this.materialize(sendId));
    if (out) this.kick();
    return out;
  }
  // under the lock: finish an interrupted materialization if its message exists -> true
  adopt(sendId) {
    const cur = readIntent(this.project, sendId); if (!cur || cur.state !== 'materializing') return false;
    const mid = this.adoptable(cur); if (!mid) return false;
    writeIntent(this.project, { ...cur, state: 'materialized', mid, adopted: true, materializedAt: new Date(this.now()).toISOString() }); this.log(`proactive ${sendId.slice(0, 8)}: adopted ${mid.slice(0, 8)}`); return true;
  }
  // under the lock, synchronous: stamp -> createMessage -> stamp. -> true when materialized
  materialize(sendId) {
    const cur = readIntent(this.project, sendId); if (!cur || (cur.state !== 'intent' && cur.state !== 'materializing')) return false;
    const pol = readPolicyFile(this.project); const p = pol.kind === 'ok' ? pol.policy : null;
    if (!p || policyStatus(p, this.now()) !== 'ok' || p.policyId !== cur.policyId) { writeIntent(this.project, { ...cur, state: 'refused', reason: 'policy_changed', doneAt: new Date(this.now()).toISOString() }); return false; }
    const stamped = { ...cur, state: 'materializing', materializeAt: cur.state === 'materializing' ? cur.materializeAt : this.now() }; delete stamped.heldReason; delete stamped.retryAt;
    writeIntent(this.project, stamped);
    let made;
    try { made = this.rt.svc.createMessage({ tid: cur.tid, to: [cur.peer], re: cur.re || undefined, text: cur.text, kind: 'a2a.message', receipts: true }); }
    catch (e) {
      const code = (e && e.code) || 'error';
      if (PERMANENT_CREATE.has(code)) { writeIntent(this.project, { ...stamped, state: 'refused', reason: `create_failed:${code}`, doneAt: new Date(this.now()).toISOString() }); return false; }
      this.log(`proactive ${sendId.slice(0, 8)}: createMessage failed (${code}); will retry after adoption check`); writeIntent(this.project, { ...stamped, heldReason: 'create_retry', retryAt: this.now() + RETRY_MS }); return false;
    }
    writeIntent(this.project, { ...stamped, state: 'materialized', mid: made.mid, outboxIds: made.outboxIds || [], materializedAt: new Date(this.now()).toISOString() });
    return true;
  }
}

// The worker's hook (one call from Worker.threadTick): drive the consumer while a policy file or an intent directory exists. A failure is logged, never thrown.
export function driveProactive(w) {
  if (!w.rt || w.stopped || !(policyExists(w.project) || existsSync(proactiveDirOf(w.project)))) return;
  w.proactive ||= new ProactiveSendConsumer({ project: w.project, hooksDir: w.hooksDir, rt: w.rt, kick: () => w.kickOutbox(), log: (m) => w.log(m) });
  w.proactive.tick().catch((e) => w.log(`proactive tick error: ${e && e.message}`));
}
