// a2a-mcp-send.mjs — the tool handlers of the proactive send front end (`a2a_send`, `a2a_send_status`; docs/a2a-proactive-send.md). Routed from lib/a2a-mcp.mjs.
//
// This process is KEY-FREE and NETWORK-FREE: it never opens the identity file, never imports the relay or the thread runtime, never signs. It authenticates the caller from the
// harness-written `_meta` against the operator's policy, spends budget, and records ONE create-once intent (a2a-proactive.mjs) that the WORKER turns into a signed
// thread message. The caller never names a recipient or a thread. Refusals that concern the CALLER are one generic text (no oracle); nothing echoes message text.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { inboxRootFor } from './a2a-inbox.mjs';
import { BridgeStore } from './a2a-bridge-lib.mjs';
import { ThreadStore } from './a2a-thread-store.mjs';
import { ownerGate, registeredThread, listOwnDeliveries } from './a2a-codex-delivery.mjs';
import { sendGate } from './a2a-identity.mjs';
import { turnIdentity } from './a2a-desktop-receipt.mjs';
import { turnTouched } from './a2a-desktop-state.mjs';
import { readPolicyFile, policyStatus, bindingMatches, textProblem, submitIntent, readIntent, deliveryStage } from './a2a-proactive.mjs';

const GENERIC = 'a2a_send is not available for this session';
const refuse = () => ({ ok: false, code: 2, error: GENERIC });
const fail = (error, code) => ({ ok: false, code, error });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const waitMsOf = (env = process.env) => Math.min(15000, Math.max(0, Number(env.A2A_PROACTIVE_WAIT_MS ?? 8000) || 0));

function wakeBinding(project, self) {   // codexDesktop.bindings[self]: the thread the Desktop harness is bound to
  try { const t = JSON.parse(readFileSync(join(project, '.claude', 'agent', 'a2a-wake.json'), 'utf-8'))?.codexDesktop?.bindings?.[self]; return typeof t === 'string' ? t.toLowerCase() : null; } catch { return null; }
}
// Is `who` the registered caller of this policy AND still the bound / native-owner thread? -> { ok, pin } (every failure the same refusal)
function authenticate(project, policy, who, store) {
  if (who.threadId !== policy.caller.threadId) return { ok: false };
  const bound = policy.caller.harness === 'codex-desktop' ? wakeBinding(project, policy.self) === who.threadId : registeredThread(store, policy.self, project, who.threadId);
  if (!bound) return { ok: false };
  if (!ownerGate(project, who.threadId).ok || !bindingMatches(project, policy)) return { ok: false };
  const g = sendGate(project, { native_ref: who.threadId }); return g.ok ? { ok: true, pin: g.pin } : { ok: false };
}
// Is this turn answering a peer message (it holds a claim, a duplicate pickup or a held read)? FAIL CLOSED: unknown counts as yes.
function turnIsClaimed(project, policy, who, stateDir, store) {
  if (policy.caller.harness === 'codex-desktop') return !stateDir || turnTouched(stateDir, who.threadId, who.turnId);
  try { const own = listOwnDeliveries(store, policy.self); return own.unreadable > 0 || own.recs.some((r) => r.readTurnId === who.turnId); } catch { return true; }
}
const stage = (project, policy, intent, left) => {
  const s = deliveryStage(project, intent); const state = s.stage === 'queued_waiting_worker' || s.stage === 'materializing' || s.stage === 'materialized' || s.stage === 'publish_attempted' ? 'queued' : s.stage;
  return { ok: true, text: JSON.stringify({ ok: true, send_id: intent.sendId, state, tid: policy.tid.slice(0, 8), mid: intent.mid ? intent.mid.slice(0, 16) : null, ...(s.reason ? { reason: s.reason } : {}), ...(left ? { left } : {}) }) };
};
const authed = (project, meta, store) => {
  const who = turnIdentity(meta); const r = readPolicyFile(project); if (!who || r.kind !== 'ok') return null;
  const a = authenticate(project, r.policy, who, store); return a.ok ? { who, policy: r.policy, pin: a.pin } : null;
};

// a2a_send {text, reply_to?} -> { ok, text } | { ok: false, error, code }
export async function callSend({ project, args, meta, stateDir = null, store = new BridgeStore(undefined, { create: false }), waitMs = waitMsOf(), now = Date.now }) {
  const c = authed(project, meta, store); if (!c) return refuse();
  const { who, policy, pin } = c; const a = args && typeof args === 'object' ? args : {};
  const st = policyStatus(policy, now()); if (st !== 'ok') return fail('a2a_send is closed (disabled or expired by the operator); tell the operator', 3);
  if (turnIsClaimed(project, policy, who, stateDir, store)) return fail('this turn is answering a peer message: use a2a_reply (or a2a_ack), not a2a_send', 2);
  const bad = textProblem(a.text, policy.limits.maxChars); if (bad) return fail(bad, 2);
  let re = null;
  if (a.reply_to !== undefined) {
    if (typeof a.reply_to !== 'string' || !/^[0-9a-f]{8,64}$/.test(a.reply_to)) return fail('reply_to must be a message id (8-64 hex)', 2);
    let hits; try { hits = new ThreadStore(inboxRootFor(project)).listMessages(policy.tid).filter((r) => r.msg.mid.startsWith(a.reply_to)); } catch { return fail('busy: the thread store could not be read; nothing was recorded; retry the same call in a few seconds', 5); }
    if (hits.length !== 1) return fail('reply_to does not name exactly one message of the configured thread', 2);
    re = hits[0].msg.mid;
  }
  let r; try { r = submitIntent({ project, policy, caller: { harness: policy.caller.harness, threadId: who.threadId, turnId: who.turnId }, text: a.text, re, pin, now }); }
  catch { return fail('busy: the budget lock could not be taken; nothing was recorded; retry the same call in a few seconds', 5); }
  if (!r.ok) return fail(r.error, r.code);
  // From here the intent exists: a throw is UNCERTAIN, never "nothing recorded".
  try {
    const t0 = now(); let cur = r.intent;
    while (cur.state === 'intent' || cur.state === 'materializing') { if (now() - t0 >= waitMs) break; await sleep(100); cur = readIntent(project, r.sendId) || cur; }
    return stage(project, policy, cur, r.left);
  } catch { return fail(`UNCERTAIN: the send was recorded (send_id ${r.sendId}) but its state could not be read; do NOT call a2a_send again, use a2a_send_status`, 6); }
}

// a2a_send_status {send_id} -> stages only, never text. Only the policy's caller thread may ask.
export function callStatus({ project, args, meta, store = new BridgeStore(undefined, { create: false }) }) {
  const c = authed(project, meta, store); if (!c) return refuse();
  const id = args && typeof args === 'object' ? args.send_id : null; const i = typeof id === 'string' ? readIntent(project, id) : null;
  if (!i || i.policyId !== c.policy.policyId) return fail('no such send', 2);
  return stage(project, c.policy, i, null);
}
