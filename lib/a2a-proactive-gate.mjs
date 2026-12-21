// a2a-proactive-gate.mjs — the PUBLISH-TIME authorization of the proactive send (docs/a2a-proactive-send.md). A LEAF module: it imports no thread runtime, so the outbox pump, the thread CLI's resend path
// and the worker can all call it. Every message a proactive intent produced carries PROVENANCE ({proactive: {sendId, grantId}}), written into the recoverable manifest before any outbox record can be
// claimable and copied into every outbox record, healed ones included. The gate is therefore decided from the record itself, never from a lookup that a crash can leave empty.

import { existsSync } from 'node:fs';
import { readPolicyFile, grantStatus, findGrant, grantFingerprint } from './a2a-proactive.mjs';
import { scanIntents, proactiveDirOf, auditIntent, isRevoked } from './a2a-proactive-store.mjs';
import { bindingGate } from './a2a-identity.mjs';
import { proactiveRuntimeProblem } from './a2a-proactive-acl.mjs';
import { tidProblem } from './a2a-proactive-genesis.mjs';
import { Inbox, inboxRootFor } from './a2a-inbox.mjs';
import { ThreadStore } from './a2a-thread-store.mjs';

// Is the grant an intent was admitted under STILL the one that may send it? (revoked, disabled, expired, removed, replaced, another peer / thread / caller / identity.) -> null | reason.
export function grantProblemFor(project, i, { selfHex = null, now = Date.now() } = {}) {
  const pol = readPolicyFile(project); if (pol.kind !== 'ok') return 'policy_changed';
  const g = findGrant(pol.policy, i.grantId);
  if (!g || isRevoked(project, g.grantId) || grantStatus(g, now) !== 'ok' || g.peer !== i.peer || tidProblem(project, g, i) || i.grantHash !== grantFingerprint(g) || g.caller.threadId !== i.callerThread || (selfHex && g.self !== selfHex)) return 'policy_changed';
  return null;
}
// Is this message ALREADY out? (ledger or manifest says relay_accepted: a restored older `pending` outbox file must never publish it again.) Unreadable = yes (refuse).
function alreadyPublished(project, o) {
  try { const root = inboxRootFor(project); const led = new Inbox(root).outboundGet(o.id); if (led && led.stages && led.stages.relay_accepted) return true;
    const man = new ThreadStore(root).getOutManifest(o.convId, o.msgId); const st = man && man.state && man.state[o.to]; return !!(st && (st.state === 'relay_accepted' || st.state === 'receipted')); } catch { return true; }
}
const attempted = (o) => (o.attempts || 0) > 0 || (Array.isArray(o.sendAttempts) && o.sendAttempts.length > 0);
// The pump's publish-time check for an outbox record: -> { ok: true } | { ok: false, reason }. A record WITHOUT proactive provenance is { ok: true }.
// FAIL CLOSED: provenance whose intent is missing, unreadable, unreconciled (`materializing`), closed (`refused` / `held`, e.g. dismissed by the operator), or names another message HOLDS the record.
// `afterClaim`: the record was just claimed by us (state `sending` is ours); the earlier-attempt rule still reads the FRESH record.
export function publishCheck(project, o, { gate = bindingGate, now = Date.now, afterClaim = false, acl = proactiveRuntimeProblem } = {}) {
  const prov = o && o.provenance && o.provenance.proactive; if (!prov) return { ok: true };
  const hold = (reason, i) => { try { auditIntent(project, 'cancelled', i || { sendId: String(prov.sendId), grantId: String(prov.grantId), peer: String(o.to), tid: String(o.convId), textSha: '', text: '' }, reason); } catch { /* the hold stands */ } return { ok: false, reason }; };
  if (!existsSync(proactiveDirOf(project))) return hold('proactive_intent_unknown');
  const sc = scanIntents(project); const i = sc.intents.find((x) => x.sendId === prov.sendId);
  if (!i) return hold(sc.unreadable ? 'proactive_intent_unreadable' : 'proactive_intent_unknown');
  if (i.state === 'materializing' || i.state === 'intent') return hold('proactive_unreconciled', i);
  if (i.state !== 'materialized') return hold('proactive_intent_closed', i);
  if (i.mid !== o.msgId || i.grantId !== prov.grantId) return hold('proactive_intent_mismatch', i);
  if (grantProblemFor(project, i, { now: now() })) return hold('proactive_policy_changed', i);
  if (acl(project)) return hold('proactive_private_state', i);   // win32: the intents / audit under proactive/ are not private to this user (fail closed; the operator runs doctor-acl)
  const g = gate(project, i.pin); if (!g.ok) return hold(`proactive_${g.reason || 'binding_held'}`, i);
  if (alreadyPublished(project, o)) return hold('proactive_already_published', i);
  if ((!afterClaim && o.state === 'sending') || attempted(o)) return hold('proactive_outcome_unknown', i);   // an earlier attempt did not end in a confirmed relay_accepted: never retried automatically
  return { ok: true };
}
