// a2a-mcp-send.mjs — the tool handlers of the proactive send front end (`a2a_send`, `a2a_send_status`; docs/a2a-proactive-send.md). Routed from lib/a2a-mcp.mjs.
//
// This process is KEY-FREE and NETWORK-FREE: it never opens the identity file, never calls the relay or the thread runtime (a transitive import of the latter via the Desktop claim path exists;
// nothing from it is invoked), never signs. It authenticates the caller from the harness-written `_meta` against the operator's policy, spends budget, and records ONE create-once intent
// (a2a-proactive-store.mjs) that the WORKER turns into a signed thread message. The caller never names a recipient or a thread: only an opaque ROUTE of ITS OWN grants (another caller's route resolves to the same
// "no such route" as an unknown one). One instance serves one session (its own project); the state of other sessions is separate. Refusals that concern the CALLER are one generic text
// (no oracle); nothing echoes message text. Supported caller: the registered Codex DESKTOP thread (policy.caller.harness).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inboxRootFor } from './a2a-inbox.mjs';
import { ThreadStore } from './a2a-thread-store.mjs';
import { ownerGate } from './a2a-codex-delivery.mjs';
import { sendGate } from './a2a-identity.mjs';
import { turnIdentity } from './a2a-desktop-receipt.mjs';
import { turnTouched, outstandingPointer } from './a2a-desktop-state.mjs';
import { sha, readPolicyFile, grantStatus, resolveRoute, bindingMatches, textProblem, effectiveLimits } from './a2a-proactive.mjs';
import { proactiveRuntimeProblem } from './a2a-proactive-acl.mjs';
import { submitIntent, readIntent, deliveryStage, appendAudit, auditFields, sendIdOf } from './a2a-proactive-store.mjs';
import { readJournal, advance, authorityProblem } from './a2a-proactive-genesis.mjs';

const GENERIC = 'a2a_send is not available for this session';
const refuse = () => ({ ok: false, code: 2, error: GENERIC });
const fail = (error, code) => ({ ok: false, code, error });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const waitMsOf = (env = process.env) => Math.min(15000, Math.max(0, Number(env.A2A_PROACTIVE_WAIT_MS ?? 8000) || 0));

function wakeBinding(project, self) {   // codexDesktop.bindings[self]: the thread the Desktop harness is bound to
  try { const t = JSON.parse(readFileSync(join(project, '.claude', 'agent', 'a2a-wake.json'), 'utf-8'))?.codexDesktop?.bindings?.[self]; return typeof t === 'string' ? t.toLowerCase() : null; } catch { return null; }
}
// Is `who` the caller THIS grant names AND still the bound / native-owner thread of the grant's identity?
const grantAuthenticates = (project, g, who) => g.caller.threadId === who.threadId && wakeBinding(project, g.self) === who.threadId && ownerGate(project, who.threadId).ok && bindingMatches(project, g);
// Could the CURRENT turn be answering a peer message? A turn that read, held or duplicated a pointer, and ANY turn while a pointer is still unread in this thread (an adapter-started
// pointer turn that has not called a2a_read yet looks exactly like an operator turn). FAIL CLOSED: an unreadable state directory counts as yes.
const turnIsClaimed = (who, stateDir) => !stateDir || turnTouched(stateDir, who.threadId, who.turnId) || outstandingPointer(stateDir);
const authorityProblemOnlyRevoked = (project, g) => { const ap = authorityProblem(project, g); return ap === 'journal_terms' || ap === 'journal_missing' || ap === 'journal_corrupt'; };   // status of a revoked / closed grant is still readable; a replaced or missing one is not
const stage = (project, grant, intent, left) => {
  const s = deliveryStage(project, intent); const state = ['queued_waiting_worker', 'materializing', 'materialized', 'publish_attempted'].includes(s.stage) ? 'queued' : s.stage;
  return { ok: true, text: JSON.stringify({ ok: true, send_id: intent.sendId, state, route: grant.route, tid: grant.tid.slice(0, 8), mid: intent.mid ? intent.mid.slice(0, 16) : null, ...(s.reason ? { reason: s.reason } : {}), ...(left ? { left } : {}) }) };
};
// The authenticated session and ITS grants only: -> { who, file, mine, pin } | null (every failure is the same refusal). Another caller's grants never enter `mine`.
const session = (project, meta) => {
  const who = turnIdentity(meta); const r = readPolicyFile(project); if (!who || r.kind !== 'ok') return null;
  const mine = r.policy.grants.filter((g) => grantAuthenticates(project, g, who)); if (!mine.length) return null;
  const sg = sendGate(project, { native_ref: who.threadId }); return sg.ok ? { who, file: r.policy, mine, pin: sg.pin } : null;
};
// a refusal after the caller is authenticated is audited (best effort: a refusal stays a refusal)
const denied = (project, grant, ev, reason, text, code, error) => { try { appendAudit(project, { ev, reason, ...auditFields(grant, typeof text === 'string' ? text : undefined) }); } catch { /* audit is not part of the refusal */ } return fail(error, code); };

// The state of a one-shot new-thread grant as the tool reports it (never the text)
const GSTATE = { granted: 'queued', submitted: 'queued', built: 'queued', publishing: 'queued', sent: 'relay_accepted', unknown: 'publish_failed', rejected: 'publish_failed', revoked: 'refused', closed: 'refused' };
const gstage = (grant, rec) => ({ ok: true, text: JSON.stringify({ ok: true, send_id: rec.submitted ? rec.submitted.sendId : null, state: GSTATE[rec.state], route: grant.route, tid: rec.built ? rec.built.tid.slice(0, 8) : null, mid: rec.built ? rec.built.mid.slice(0, 16) : null, ...(rec.state === 'unknown' || rec.state === 'rejected' || rec.state === 'closed' ? { reason: (rec.outcome && rec.outcome.reason) || rec.reason || rec.state } : {}) }) });
// ONE-SHOT new-thread grant: the first call moves the journal granted -> submitted (the worker does the rest). Only `route` and `text`; one message, ever; a retry of the same turn and text answers with the stage.
async function callGenesis({ project, grant, who, a, pin, stateDir, now, waitMs }) {
  const ap = authorityProblem(project, grant); if (ap) return denied(project, grant, 'refused', ap, a.text, 3, 'a2a_send is closed for this route (revoked, replaced or not initialized by the operator); tell the operator');
  const st = grantStatus(grant, now()); if (st !== 'ok') return denied(project, grant, 'refused', `grant_${st}`, a.text, 3, 'a2a_send is closed for this route (disabled or expired by the operator); tell the operator');
  const sendId = sendIdOf({ grantId: grant.grantId, threadId: who.threadId, turnId: who.turnId }); const same = (rec) => rec.submitted && rec.submitted.sendId === sendId && typeof a.text === 'string' && rec.submitted.textSha === sha(a.text);
  let j = readJournal(project, grant.grantId); if (j.kind !== 'ok') return denied(project, grant, 'refused', `journal_${j.kind}`, a.text, 3, 'a2a_send is closed for this route; tell the operator');
  if (j.rec.state !== 'granted') return same(j.rec) ? gstage(grant, j.rec) : denied(project, grant, 'refused', 'genesis_spent', a.text, 2, 'this new-thread route carries ONE message and it was already used; ask the operator for an ordinary route on that thread');
  if (turnIsClaimed(who, stateDir)) return denied(project, grant, 'refused', 'claimed_turn', a.text, 2, 'this turn may be answering a peer message (or a peer message is still waiting to be read): use a2a_reply (or a2a_ack), not a2a_send');
  if (Object.keys(a).some((k) => k !== 'route' && k !== 'text')) return denied(project, grant, 'refused', 'genesis_args', a.text, 2, 'this route creates its conversation with its first message: only route and text are accepted (the peer, thread and topic are fixed by the operator)');
  const bad = textProblem(a.text, effectiveLimits(grant, now()).maxChars); if (bad) return denied(project, grant, 'refused', 'text', a.text, 2, bad);
  { const pv = proactiveRuntimeProblem(project); if (pv) return denied(project, grant, 'refused', 'private_state', a.text, 2, `${pv}: ask the operator to run a2a-proactive.sh doctor-acl`); }
  try { appendAudit(project, { ev: 'intent', sendId, ...auditFields(grant, a.text, now()) }); } catch { return fail('busy: the audit log could not be written; nothing was recorded; retry the same call in a few seconds', 5); }
  try { advance(project, grant.grantId, 'granted', 'submitted', { submitted: { sendId, text: a.text, textSha: sha(a.text), turnId: who.turnId, pin, at: new Date(now()).toISOString() } }, { now }); }
  catch { j = readJournal(project, grant.grantId); if (j.kind === 'ok' && same(j.rec)) return gstage(grant, j.rec); return fail('busy or spent: nothing was recorded by this call; use a2a_send_status before you try again', 5); }
  try { const t0 = now(); let rec = readJournal(project, grant.grantId); while (rec.kind === 'ok' && ['submitted', 'built'].includes(rec.rec.state) && now() - t0 < waitMs) { await sleep(100); rec = readJournal(project, grant.grantId); } return gstage(grant, rec.kind === 'ok' ? rec.rec : { state: 'submitted', submitted: { sendId } }); }
  catch { return fail(`UNCERTAIN: the send was recorded (send_id ${sendId}) but its state could not be read; do NOT call a2a_send again, use a2a_send_status`, 6); }
}

// a2a_send {route?, text, reply_to?} -> { ok, text } | { ok: false, error, code }
export async function callSend({ project, args, meta, stateDir = null, waitMs = waitMsOf(), now = Date.now }) {
  const c = session(project, meta); if (!c) return refuse();
  const { who, mine, pin } = c; const a = args && typeof args === 'object' ? args : {};
  if (a.route !== undefined && !(typeof a.route === 'string' && /^[0-9a-f]{12,32}$/.test(a.route))) return fail('route must be the opaque route id your operator gave you', 2);
  const res = resolveRoute(mine, a.route, now());
  if (!res.ok) {
    if (res.why === 'unknown') return fail('no such route for this session', 2);
    if (res.why === 'ambiguous') return fail(`route is required: this session has several live routes (${res.routes.map((r) => `${r.route} ${r.label}`).join(', ')}); name one`, 2);
    return fail('a2a_send is closed (no live route: disabled or expired by the operator); tell the operator', 3);
  }
  if (res.grant.genesis) return callGenesis({ project, grant: res.grant, who, a, pin, stateDir, now, waitMs });
  { const ap = authorityProblem(project, res.grant); if (ap) return denied(project, res.grant, 'refused', ap, a.text, 3, 'a2a_send is closed for this route (revoked, replaced or not initialized by the operator); tell the operator'); }
  const grant = res.grant; const st = grantStatus(grant, now());
  if (st !== 'ok') return denied(project, grant, 'refused', `grant_${st}`, a.text, 3, 'a2a_send is closed for this route (disabled or expired by the operator); tell the operator');
  if (turnIsClaimed(who, stateDir)) return denied(project, grant, 'refused', 'claimed_turn', a.text, 2, 'this turn may be answering a peer message (or a peer message is still waiting to be read): use a2a_reply (or a2a_ack), not a2a_send');
  const bad = textProblem(a.text, effectiveLimits(grant, now()).maxChars); if (bad) return denied(project, grant, 'refused', 'text', a.text, 2, bad);
  let re = null;
  if (a.reply_to !== undefined) {
    if (typeof a.reply_to !== 'string' || !/^[0-9a-f]{8,64}$/.test(a.reply_to)) return fail('reply_to must be a message id (8-64 hex)', 2);
    let hits; try { hits = new ThreadStore(inboxRootFor(project)).listMessages(grant.tid).filter((r) => r.msg.mid.startsWith(a.reply_to)); } catch { return fail('busy: the thread store could not be read; nothing was recorded; retry the same call in a few seconds', 5); }
    if (hits.length !== 1) return fail('reply_to does not name exactly one message of the conversation of this route', 2);
    re = hits[0].msg.mid;
  }
  { const pv = proactiveRuntimeProblem(project); if (pv) return denied(project, grant, 'refused', 'private_state', a.text, 2, `${pv}: ask the operator to run a2a-proactive.sh doctor-acl`); }
  let r; try { r = submitIntent({ project, grant, caller: { harness: grant.caller.harness, threadId: who.threadId, turnId: who.turnId }, text: a.text, re, pin, now }); }
  catch { return fail('busy: the budget lock could not be taken; nothing was recorded; retry the same call in a few seconds', 5); }
  if (!r.ok) return fail(r.error, r.code);
  // From here the intent exists: a throw is UNCERTAIN, never "nothing recorded".
  try {
    const t0 = now(); let cur = r.intent;
    while (cur.state === 'intent' || cur.state === 'materializing') { if (now() - t0 >= waitMs) break; await sleep(100); cur = readIntent(project, r.sendId) || cur; }
    return stage(project, grant, cur, r.left);
  } catch { return fail(`UNCERTAIN: the send was recorded (send_id ${r.sendId}) but its state could not be read; do NOT call a2a_send again, use a2a_send_status`, 6); }
}

// a2a_send_status {send_id} -> stages only, never text. Only the session whose grant produced the intent may ask.
export function callStatus({ project, args, meta }) {
  const c = session(project, meta); if (!c) return refuse();
  const id = args && typeof args === 'object' ? args.send_id : null;
  for (const g0 of c.mine.filter((x) => x.genesis)) { const j = readJournal(project, g0.grantId); if (j.kind === 'ok' && j.rec.submitted && j.rec.submitted.sendId === id && j.rec.termsHash && !authorityProblemOnlyRevoked(project, g0)) return gstage(g0, j.rec); }
  const i = typeof id === 'string' ? readIntent(project, id) : null; const g = i ? c.mine.find((x) => x.grantId === i.grantId) : null;
  if (!i || !g) return fail('no such send', 2);
  return stage(project, g, i, null);
}
