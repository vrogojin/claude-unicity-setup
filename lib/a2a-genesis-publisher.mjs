// a2a-genesis-publisher.mjs — the FOREGROUND PUBLISHER of a one-shot new-thread grant (`a2a-proactive.sh allow --new-thread`; docs/a2a-proactive-send.md "Foreground publisher").
//
// ONE process per grant holds, IN MEMORY ONLY, the exact text the owner approved, the signed envelope and the COMPLETE frozen kind-1059 gift wrap (built once by the helper's `wrap-dm`: a fresh wrap would have
// another relay id). It is the sole execution authority: nothing on disk can grant, restore or resurrect the permission, because the permission is a variable of this process.
//   READY -> PREPARING -> ATTEMPTED -> ACCEPTED | REJECTED | UNKNOWN          READY / PREPARING -> REVOKED | EXPIRED | REFUSED          (every state but READY / PREPARING / ATTEMPTED is terminal)
// The permission is consumed SYNCHRONOUSLY at the send boundary (`permit`, called by the relay helper handshake right before it may publish): guard, registry and binding were checked first, the expiry is checked
// LAST. The helper never re-sends (`publish-wrap`: no AUTH answer, one relay, one attempt) and every transmission is gated again right before the ACK. No confirmation = UNKNOWN - MAY HAVE BEEN SENT: never retried.
// Publisher death ends the grant for good. Disk holds only the descriptor (.claude/agent/a2a-proactive.json, written by the CLI) and the EVIDENCE log proactive/g-<grantId>.jsonl (never read back as authority).

import { openSync, writeSync, fsyncSync, closeSync, mkdirSync, readFileSync, constants as FS } from 'node:fs';
import { join } from 'node:path';
import { readPolicyFile, findGrant, grantFingerprint } from './a2a-proactive.mjs';
import { proactiveDirOf } from './a2a-proactive-store.mjs';
import { proactiveRuntimeProblem } from './a2a-proactive-acl.mjs';
import { outboundGuardCheckAsync } from './a2a-outbound-guard.mjs';
import { makeCanSendTo, relaySend, relaysFor } from './a2a-thread-runtime.mjs';
import { bindingGate, sendGate } from './a2a-identity.mjs';
import { buildMessage } from './a2a-thread.mjs';
import { fsyncDirStrict } from './a2a-inbox.mjs';
import { secretInText } from './a2a-proactive-worker.mjs';

const TERMINAL = new Set(['ACCEPTED', 'REJECTED', 'UNKNOWN', 'REVOKED', 'EXPIRED', 'REFUSED']);
export const evidenceFileOf = (project, grantId) => join(proactiveDirOf(project), `g-${grantId}.jsonl`);
// the last evidence line of a grant ({ev, t, ...}) or null: DISPLAY ONLY, never authority
export function lastEvidence(project, grantId) { try { const l = readFileSync(evidenceFileOf(project, grantId), 'utf-8').trim().split('\n').filter(Boolean); return l.length ? JSON.parse(l[l.length - 1]) : null; } catch { return null; } }

// Sign the approved text and freeze the complete gift wrap, BEFORE anything is written anywhere. `wrap(json, peerHex)` -> { event_id, gift_wrap } (the helper, no network).
export async function prepareGenesis({ rt, peer, topic, text, wrap, now = Date.now() }) {
  if (secretInText(text, { privHex: rt.privHex, selfHex: rt.selfHex })) throw Object.assign(new Error('the approved text contains key material: refused'), { code: 2 });
  rt.svc._requireKey(); const parts = [rt.selfHex, peer].sort();
  const b = buildMessage({ privHex: rt.privHex, kind: 'a2a.message', tid: null, topic, participants: parts, to: [peer], ts: now, text, receipts: true });
  const w = await wrap(b.json, peer); if (!w || !w.gift_wrap || w.gift_wrap.id !== w.event_id || !/^[0-9a-f]{64}$/.test(String(w.event_id))) throw new Error('bad gift wrap');
  return { json: b.json, mid: b.mid, tid: b.tid, wrapJson: JSON.stringify(w.gift_wrap), eventId: w.event_id };
}

export class GenesisPublisher {
  // send / guard / canSendTo / gate / sendGate / acl injectable for tests
  constructor({ project, hooksDir, grant, text, rt, json, mid, tid, wrapJson, eventId, fingerprint, now = Date.now, relays = null, helper = null, identityFile = null, log = () => {}, send = relaySend, guard = null, canSendTo = null, gate = bindingGate, sendGateFn = sendGate, acl = proactiveRuntimeProblem }) {
    Object.assign(this, { project, hooksDir, grant, text, rt, json, mid, tid, wrapJson, eventId, fingerprint, now, relays, helper, identityFile, log, send, gate, sendGateFn, acl });
    this.guard = guard || (({ to, text: t }) => outboundGuardCheckAsync({ project, hooksDir, to, text: t }));
    this.canSendTo = canSendTo || makeCanSendTo({ project, hooksDir, svc: rt.svc });
    this.state = 'READY'; this.reason = null; this.pin = null; this.expiresMs = Date.parse(grant.expiresAt);
    this.done = new Promise((res) => { this._finish = res; });
    this.timer = setTimeout(() => { if (this.state === 'READY' || this.state === 'PREPARING') this.end('EXPIRED', 'expired'); }, Math.max(0, Math.min(2 ** 31 - 1, this.expiresMs - this.now()))); if (this.timer.unref) this.timer.unref();
  }
  // evidence only: THROWS when the line cannot be written and flushed (the caller decides what that means)
  ev(kind, extra = {}) {
    const dir = proactiveDirOf(this.project); mkdirSync(dir, { recursive: true, mode: 0o700 }); const f = evidenceFileOf(this.project, this.grant.grantId);
    const fd = openSync(f, FS.O_WRONLY | FS.O_APPEND | FS.O_CREAT, 0o600); try { const b = Buffer.from(`${JSON.stringify({ t: new Date(this.now()).toISOString(), ev: kind, grantId: this.grant.grantId, packet: this.eventId.slice(0, 16), mid: this.mid.slice(0, 16), ...extra })}\n`); let o = 0; while (o < b.length) { const n = writeSync(fd, b, o); if (!(n > 0)) throw new Error('short write'); o += n; } fsyncSync(fd); } finally { closeSync(fd); }
    fsyncDirStrict(dir);
  }
  async ready() { this.ev('prepared'); }   // readiness is acknowledged only after this flush
  end(state, reason, extra = {}) { if (TERMINAL.has(this.state)) return; this.state = state; this.reason = reason; clearTimeout(this.timer); try { this.ev(state.toLowerCase(), { reason, ...extra }); } catch { /* evidence only */ } this._finish({ state, reason, ...extra }); }
  stop(reason) { this.end('REVOKED', reason); }
  // everything that must hold at a decision point (sync): -> null | ['wait'|'dead', reason]. The expiry is NOT here: it is checked last, in `permit`.
  problem() {
    const pol = readPolicyFile(this.project); const g = pol.kind === 'ok' ? findGrant(pol.policy, this.grant.grantId) : null;
    if (!g || !g.genesis) return ['dead', 'descriptor_missing']; if (!g.enabled || g.revokedAt) return ['dead', 'revoked']; if (grantFingerprint(g) !== this.fingerprint) return ['dead', 'descriptor_changed'];
    if (this.acl(this.project)) return ['wait', 'private_state'];
    const b = this.gate(this.project, this.pin); if (!b.ok) return ['wait', b.reason || 'binding_held'];
    const c = this.canSendTo.check(this.grant.peer); if (!c.ok) return ['wait', c.reason || 'recipient_not_authorized'];
    return null;
  }
  // the PERMISSION: called SYNCHRONOUSLY by the helper handshake with the exact event id it is about to publish; true = it may publish. Consumed here, in memory, once.
  permit(a) {
    if (this.state !== 'PREPARING') return false; if (!a || a.eventId !== this.eventId) return false;
    const p = this.problem(); if (p) { if (p[0] === 'dead') this.end('REVOKED', p[1]); return false; }
    if (this.now() >= this.expiresMs) { this.end('EXPIRED', 'expired'); return false; }   // LAST: immediately before the permission is consumed
    this.state = 'ATTEMPTED'; try { this.ev('attempting', { relay: a.relay }); } catch { /* evidence only: the attempt is made either way */ }
    return true;
  }
  // the gate of every transmission, called by the helper handshake before an attempt AND again after the permission, right before the ACK: everything that can block first, the EXPIRY LAST
  finalGate() {
    if (this.state !== 'PREPARING' && this.state !== 'ATTEMPTED') return false; if (this.problem()) return false;
    if (this.now() >= this.expiresMs) { this.expired = true; return false; }
    return true;
  }
  async trigger(req) {
    if (this.state !== 'READY') return { ok: false, state: this.state, reason: this.state === 'PREPARING' || this.state === 'ATTEMPTED' ? 'in_progress' : 'spent' };
    if (req.route !== this.grant.route || req.threadId !== this.grant.caller.threadId) return { ok: false, state: 'READY', reason: 'refused' };
    this.state = 'PREPARING'; const back = (reason) => { if (this.state === 'PREPARING') this.state = 'READY'; return { ok: false, state: this.state, reason }; };
    const sg = this.sendGateFn(this.project, { native_ref: this.grant.caller.threadId }); if (!sg.ok) return back('binding'); this.pin = sg.pin;
    const p = this.problem(); if (p) { if (p[0] === 'dead') { this.end('REVOKED', p[1]); return { ok: false, state: this.state, reason: p[1] }; } return back(p[1]); }
    const v = await this.guard({ to: this.grant.peer, text: this.text });
    if (this.state !== 'PREPARING') return { ok: false, state: this.state, reason: this.reason || 'revoked' };   // revoked while the guard was answering
    if (!v.allow) { if (v.unavailable) return back('guard_unavailable'); this.end('REFUSED', 'content_guard_quarantine'); return { ok: false, state: this.state, reason: this.reason }; }
    let relays; try { relays = (this.relays || relaysFor(this.project)).slice(0, 1); } catch (e) { return back(`config_error:${(e && e.code) || 'unreadable'}`); }   // one relay, one attempt: no fallback; an unreadable config only waits
    let r; try { r = await this.send({ helper: this.helper, identityFile: this.identityFile, relays, to: this.grant.peer, wrap: this.wrapJson, singleAttempt: true, onAttempt: (a) => this.permit(a), gate: () => this.finalGate() }); } catch (e) { r = { ok: false, outcome: 'unknown', error: `send_error:${(e && e.code) || 'error'}`, attempts: [] }; }   // gated again right before the ACK; a throw is an UNKNOWN once the permission was consumed
    if (this.state === 'PREPARING' && this.expired) { this.end('EXPIRED', 'expired'); return { ok: false, state: 'EXPIRED', reason: 'expired' }; }
    if (this.state === 'PREPARING') return back(r && r.bindingHeld ? 'gate_withheld' : 'not_sent');   // the permission was never consumed: nothing left this process
    if (this.state !== 'ATTEMPTED') return { ok: false, state: this.state, reason: this.reason };
    if (r.ok) {
      let proj = null; try { this.rt.svc.projectPublished(this.json, this.grant.peer, { eventId: r.eventId, relay: r.relay, evidence: r.evidence }); } catch (e) { proj = String((e && e.message) || 'error').slice(0, 120); this.log(`new-thread projection FAILED (${proj}); the message IS delivered`); }
      this.end('ACCEPTED', 'relay_accepted', proj ? { projection: 'failed', detail: proj } : {}); return { ok: true, state: 'ACCEPTED', tid: this.tid, mid: this.mid, ...(proj ? { projection: 'failed' } : {}) };
    }
    if (r.bindingHeld && this.expired) { this.end('EXPIRED', 'expired_before_ack'); return { ok: false, state: 'EXPIRED', reason: 'expired before the ACK: nothing was published' }; }
    if (r.bindingHeld) { this.end('REFUSED', 'gate_withheld_ack'); return { ok: false, state: 'REFUSED', reason: 'the ACK was withheld: nothing was published' }; }
    if (r.outcome === 'rejected') { this.end('REJECTED', String(r.error || 'rejected').slice(0, 120)); return { ok: false, state: 'REJECTED', reason: this.reason }; }
    this.end('UNKNOWN', 'no_confirmation'); return { ok: false, state: 'UNKNOWN', reason: 'UNKNOWN - MAY HAVE BEEN SENT (no relay confirmation); it is never retried' };
  }
  async handle(req) {
    if (req.op === 'status') return { ok: true, state: this.state };
    if (req.op === 'revoke') { if (this.state === 'READY' || this.state === 'PREPARING') { this.end('REVOKED', 'operator_revoke'); return { ok: true, state: 'REVOKED' }; } return { ok: false, state: this.state }; }   // a confirmed revoke retires the permission
    if (req.op === 'trigger') return this.trigger(req);
    return { ok: false, reason: 'bad_request' };
  }
}
