// a2a-proactive.mjs — the contract core of the project-scoped PROACTIVE SEND ("A2A proactive send contract v1", docs/a2a-proactive-send.md).
//
// A harness front end (today the MCP tool `a2a_send`, lib/a2a-mcp-send.mjs) does NOT send anything. It validates the caller against the operator's POLICY file, spends
// budget, and writes ONE create-once INTENT record. The WORKER (lib/a2a-proactive-worker.mjs) is the only process that signs and queues the message, through the
// ordinary thread path. This module holds what every front end and the worker share, and it never touches the network or the identity key:
//   policy  `.claude/agent/a2a-proactive.json`, written ONLY by the operator CLI (lib/a2a-proactive-cli.mjs); every reader here is read-only and fails closed
//           (missing, unreadable, invalid, a symlink, an unknown key: "no policy");
//   intent  `<a2a root>/proactive/p-<sendId>.json`; sendId = sha256(policyId | caller thread | turn)[:32], i.e. ONE send per turn;
//   budget  rate / interval / unanswered limits counted over this policy's non-refused intents, under `Inbox.withLock('proactive-budget')`.
// Refusal texts never contain peer-controlled text; nothing here logs or echoes message text.

import { createHash, randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { Inbox, inboxRootFor, fsyncDir, writeFileDurable } from './a2a-inbox.mjs';
import { createOnceFileEx } from './a2a-bridge-lib.mjs';
import { ThreadStore } from './a2a-thread-store.mjs';
import { LIMITS as THREAD_LIMITS, outboxIdFor } from './a2a-thread.mjs';
import { bindingOf } from './a2a-binding.mjs';
import { renameRetry } from './a2a-platform.mjs';

const HEX64 = /^[0-9a-f]{64}$/; const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/; const THREAD_ID = /^[a-z0-9._-]{1,80}$/;
export const HARNESSES = Object.freeze(['codex-desktop', 'codex']);
export const DEFAULT_LIMITS = Object.freeze({ maxChars: 4000, perHour: 6, perDay: 24, minIntervalSec: 60, maxUnanswered: 2 });
export const BOUNDS = Object.freeze({ maxChars: [1, THREAD_LIMITS.MAX_TEXT_CHARS], perHour: [1, 60], perDay: [1, 240], minIntervalSec: [0, 3600], maxUnanswered: [1, 10] });
export const DEFAULT_EXPIRY_MS = 7 * 86400000; export const MAX_EXPIRY_MS = 30 * 86400000;
export const INTENT_STATES = Object.freeze(['intent', 'materializing', 'materialized', 'held', 'refused']);
export const POLICY_KEYS = Object.freeze(['v', 'policyId', 'enabled', 'self', 'bindingId', 'peer', 'tid', 'caller', 'limits', 'expiresAt', 'createdAt', 'createdBy', 'budgetResetAt', 'revokedAt']); const POLICY_KEY_SET = new Set(POLICY_KEYS);

// The tool contract (fixed, so prompts and skills are portable between front ends). The recipient and the thread are NOT parameters.
export const PROACTIVE_TOOLS = Object.freeze({
  send: Object.freeze({
    name: 'a2a_send', title: 'Send A2A follow-up (operator-fixed peer and thread)',
    description: 'Send ONE proactive follow-up message to the peer and A2A thread your operator configured. You cannot choose the recipient or the thread. To answer a message you were pointed at, use a2a_reply instead (this tool is refused in that turn). Every call needs operator approval. Plain text only: no attachments.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      text: { type: 'string', minLength: 1, maxLength: 4000, description: 'the message, plain text' },
      reply_to: { type: 'string', pattern: '^[0-9a-f]{8,64}$', description: 'optional: id (prefix) of a message IN THE CONFIGURED THREAD this follows up on; default: the latest message delivered to you in that thread' } }, required: ['text'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } }),
  status: Object.freeze({
    name: 'a2a_send_status', title: 'Status of a proactive send', description: 'Delivery stages of one proactive a2a_send (never the text).',
    inputSchema: { type: 'object', additionalProperties: false, properties: { send_id: { type: 'string', pattern: '^[0-9a-f]{32}$' } }, required: ['send_id'] },
    annotations: { readOnlyHint: true, openWorldHint: false } }),
});

export const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
export const policyFileOf = (project) => join(project, '.claude', 'agent', 'a2a-proactive.json');
export const proactiveDirOf = (project) => join(inboxRootFor(project), 'proactive');
export const intentFileOf = (project, sendId) => join(proactiveDirOf(project), `p-${sendId}.json`);
export const sendIdOf = ({ policyId, threadId, turnId }) => sha(`proactive|${policyId}|${threadId}|${turnId}`).slice(0, 32);
export const policyExists = (project) => { try { lstatSync(policyFileOf(project)); return true; } catch { return false; } };

// ------------------------------------------------------------------ policy
const isInt = (v, [lo, hi]) => Number.isInteger(v) && v >= lo && v <= hi;
const isIso = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v));
// -> list of problems (empty = valid). STRICT: unknown keys are a problem.
export function policyProblems(p) {
  const bad = [];
  if (!p || typeof p !== 'object' || Array.isArray(p)) return ['not an object'];
  for (const k of Object.keys(p)) if (!POLICY_KEY_SET.has(k)) bad.push(`unknown key ${k}`);
  if (p.v !== 1) bad.push('v');
  if (!/^[0-9a-f]{16}$/.test(p.policyId)) bad.push('policyId');
  if (typeof p.enabled !== 'boolean') bad.push('enabled');
  for (const k of ['self', 'peer', 'tid']) if (!HEX64.test(p[k])) bad.push(k);
  if (p.bindingId !== null && !(typeof p.bindingId === 'string' && SAFE_ID.test(p.bindingId))) bad.push('bindingId');
  const c = p.caller; if (!c || typeof c !== 'object' || !HARNESSES.includes(c.harness) || !THREAD_ID.test(c.threadId)) bad.push('caller');
  const l = p.limits; if (!l || typeof l !== 'object' || Object.keys(BOUNDS).some((k) => !isInt(l[k], BOUNDS[k])) || Object.keys(l).some((k) => !(k in BOUNDS))) bad.push('limits');
  if (!isIso(p.createdAt) || !isIso(p.expiresAt)) bad.push('timestamps');
  else if (Date.parse(p.expiresAt) - Date.parse(p.createdAt) > MAX_EXPIRY_MS + 1000) bad.push('expiry beyond 30 days');
  for (const k of ['budgetResetAt', 'revokedAt']) if (p[k] !== undefined && !isIso(p[k])) bad.push(k);
  if (typeof p.createdBy !== 'string' || p.createdBy.length > 200) bad.push('createdBy');
  return bad;
}
// -> { kind: 'missing' } | { kind: 'corrupt', problems } | { kind: 'ok', policy }. A symlink or non-regular file is corrupt.
export function readPolicyFile(project) {
  const f = policyFileOf(project); let st;
  try { st = lstatSync(f); } catch (e) { return e && e.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'corrupt', problems: [e && e.code || 'unreadable'] }; }
  if (!st.isFile()) return { kind: 'corrupt', problems: ['not a regular file'] };
  let p; try { p = JSON.parse(readFileSync(f, 'utf-8')); } catch { return { kind: 'corrupt', problems: ['unparsable'] }; }
  const problems = policyProblems(p); return problems.length ? { kind: 'corrupt', problems } : { kind: 'ok', policy: p };
}
export const policyStatus = (p, now = Date.now()) => (!p.enabled ? 'disabled' : Date.parse(p.expiresAt) <= now ? 'expired' : 'ok');
// The ACTIVE policy: -> { ok: true, policy } | { ok: false, reason: 'absent'|'invalid'|'disabled'|'expired' }
export function activePolicy(project, now = Date.now()) {
  const r = readPolicyFile(project);
  if (r.kind === 'missing') return { ok: false, reason: 'absent' };
  if (r.kind === 'corrupt') return { ok: false, reason: 'invalid' };
  const s = policyStatus(r.policy, now); return s === 'ok' ? { ok: true, policy: r.policy } : { ok: false, reason: s };
}
// Does the project's CURRENT identity binding still match the policy? (a profile rebound to another identity is a different sender)
export function bindingMatches(project, policy) { const b = bindingOf(project); return (b ? b.id : null) === (policy.bindingId ?? null) && !(b && b.corrupt); }

// ------------------------------------------------------------------ text (syntactic only; the worker screens the content)
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/; const ATTACH_FENCE = /(`{3,}|~{3,})[ \t]*a2a-attachments/i;
export function textProblem(text, maxChars) {
  if (typeof text !== 'string') return 'text must be a string';
  if (!text.trim()) return 'text is empty';
  if (text.length > maxChars) return `text is longer than the ${maxChars} character limit (it is refused, never truncated)`;
  if (CONTROL.test(text)) return 'text contains control characters';
  if (ATTACH_FENCE.test(text)) return 'attachments are not supported by a2a_send';
  return null;
}

// ------------------------------------------------------------------ intents
export function readIntent(project, sendId) {
  if (!/^[0-9a-f]{32}$/.test(String(sendId))) return null;
  try { const j = JSON.parse(readFileSync(intentFileOf(project, sendId), 'utf-8')); return j && j.sendId === sendId && INTENT_STATES.includes(j.state) ? j : null; } catch { return null; }
}
export function listIntents(project) {
  let names; try { names = readdirSync(proactiveDirOf(project)); } catch { return []; }
  const out = [];
  for (const n of names) { const m = /^p-([0-9a-f]{32})\.json$/.exec(n); if (!m) continue; const i = readIntent(project, m[1]); if (i) out.push(i); }
  return out.sort((a, b) => String(a.at).localeCompare(String(b.at)) || a.sendId.localeCompare(b.sendId));
}
// Rewrite an intent (tmp + rename). Only the WORKER calls this, and only while it holds `withIntentLock`.
export function writeIntent(project, intent) {
  const dir = proactiveDirOf(project); const f = intentFileOf(project, intent.sendId); const tmp = `${f}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  writeFileDurable(tmp, JSON.stringify(intent), 0o600);
  try { renameRetry(tmp, f); } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
  fsyncDir(dir);
}
export const withIntentLock = (project, sendId, fn) => new Inbox(inboxRootFor(project)).withLock(`pi-${sendId}`, fn);

// newest inbound message from the peer in the policy's thread (ms; 0 = none); unreadable store counts as "unknown": the caller refuses
export function lastInboundMs(project, policy) {
  const store = new ThreadStore(inboxRootFor(project)); let last = 0;
  for (const r of store.listMessages(policy.tid)) if (r.msg.author === policy.peer && Number(r.msg.ts) > last) last = Number(r.msg.ts);
  return last;
}

// Budget + idempotency + create-once intent, ALL under one lock. `inboundMs` is injectable for tests.
// -> { ok: true, created, sendId, intent, left:{hour,day} } | { ok: false, code, error }   (codes as the MCP server's: 2 refused, 4 duplicate, 5 busy)
export function submitIntent({ project, policy, caller, text, re = null, pin = null, now = Date.now, inboundMs = lastInboundMs }) {
  const sendId = sendIdOf({ policyId: policy.policyId, threadId: caller.threadId, turnId: caller.turnId }); const textSha = sha(text);
  const lim = policy.limits;
  const run = () => {
    const t = now();   // read INSIDE the lock: a caller that waited for it must not compare against a stale clock
    const existing = readIntent(project, sendId);
    if (existing) return existing.textSha === textSha ? { ok: true, created: false, sendId, intent: existing, left: leftOf(project, policy, t) }
      : { ok: false, code: 4, error: 'one a2a_send per turn: this turn already sent a different message' };
    const mine = listIntents(project).filter((i) => i.policyId === policy.policyId && i.state !== 'refused');
    const since = (ms) => Math.max(t - ms, Date.parse(policy.budgetResetAt || 0) || 0);
    const inWin = (ms) => mine.filter((i) => Date.parse(i.at) > since(ms));
    if (inWin(3600000).length >= lim.perHour) return { ok: false, code: 2, error: `rate limit: at most ${lim.perHour} proactive sends per hour; do not retry now, tell the operator if it matters` };
    if (inWin(86400000).length >= lim.perDay) return { ok: false, code: 2, error: `rate limit: at most ${lim.perDay} proactive sends per day; do not retry now, tell the operator if it matters` };
    const newest = mine.length ? Date.parse(mine[mine.length - 1].at) : 0;
    if (lim.minIntervalSec > 0 && t - newest < lim.minIntervalSec * 1000 && newest > Date.parse(policy.budgetResetAt || 0)) return { ok: false, code: 2, error: `too soon: wait at least ${lim.minIntervalSec} seconds between proactive sends` };
    let inbound; try { inbound = inboundMs(project, policy); } catch { return { ok: false, code: 5, error: 'busy: the thread store could not be read; nothing was recorded; retry the same call in a few seconds' }; }
    if (mine.filter((i) => Date.parse(i.at) > inbound).length >= lim.maxUnanswered) return { ok: false, code: 2, error: `wait for the peer to answer: ${lim.maxUnanswered} proactive message(s) are still unanswered` };
    mkdirSync(proactiveDirOf(project), { recursive: true, mode: 0o700 });
    const intent = { v: 1, sendId, policyId: policy.policyId, tid: policy.tid, peer: policy.peer, re, text, textSha, callerThread: caller.threadId, turnId: caller.turnId, harness: caller.harness, pin, at: new Date(t).toISOString(), state: 'intent' };
    const r = createOnceFileEx(intentFileOf(project, sendId), JSON.stringify(intent));
    if (!r.created) { const cur = readIntent(project, sendId); return cur && cur.textSha === textSha ? { ok: true, created: false, sendId, intent: cur, left: leftOf(project, policy, t) } : { ok: false, code: 4, error: 'one a2a_send per turn: this turn already sent a different message' }; }
    return { ok: true, created: true, sendId, intent, left: leftOf(project, policy, t) };
  };
  return new Inbox(inboxRootFor(project)).withLock('proactive-budget', run);
}
function leftOf(project, policy, t) {
  const mine = listIntents(project).filter((i) => i.policyId === policy.policyId && i.state !== 'refused'); const reset = Date.parse(policy.budgetResetAt || 0) || 0;
  const n = (ms) => mine.filter((i) => Date.parse(i.at) > Math.max(t - ms, reset)).length;
  return { hour: Math.max(0, policy.limits.perHour - n(3600000)), day: Math.max(0, policy.limits.perDay - n(86400000)) };
}

// What happened to the message so far, from the intent + the outbound ledger (never text): { stage, reason? }. Delivery facts are NOT duplicated in the intent.
const LEDGER_ORDER = ['reply_received', 'processing', 'receipt_received', 'relay_accepted'];
export function deliveryStage(project, intent) {
  if (intent.state === 'intent') return { stage: 'queued_waiting_worker', ...(intent.heldReason ? { reason: intent.heldReason } : {}) };
  if (intent.state === 'held' || intent.state === 'refused') return { stage: intent.state, reason: intent.reason };
  if (intent.state === 'materializing') return { stage: 'materializing' };
  const ib = new Inbox(inboxRootFor(project)); const oid = outboxIdFor(intent.mid, intent.peer);
  let led = null; let ob = null; try { led = ib.outboundGet(oid); ob = ib.outboxGet(oid); } catch { /* unreadable: report what is known */ }
  const stages = (led && led.stages) || {}; const hit = LEDGER_ORDER.find((s) => stages[s]);
  if (hit) return { stage: hit };
  if (ob && ob.state === 'held') return { stage: 'held', reason: ob.lastError || 'held' };
  const ev = led && Array.isArray(led.events) ? led.events.filter((e) => e && e.stage === 'publish_failed').pop() : null;
  if (stages.publish_failed) return { stage: 'publish_failed', reason: (ev && ev.outcome) || 'unknown' };
  return { stage: stages.publish_attempted ? 'publish_attempted' : 'materialized' };
}

// ------------------------------------------------------------------ health (read-only; used by the doctor)
// -> { notes, degraded }. `proactive_policy_expired`, `proactive_intent_waiting` (worker not consuming for 5 min), `proactive_send_held`.
export function proactiveHealth(project, now = Date.now()) {
  const notes = []; const degraded = [];
  if (!existsSync(policyFileOf(project))) return { notes, degraded };
  const r = readPolicyFile(project);
  if (r.kind !== 'ok') { degraded.push({ code: 'proactive_policy_invalid', detail: r.problems, fix: 'a2a-proactive.json is unusable, so a2a_send is refused (fail closed); re-run `a2a-proactive.sh allow` or `revoke --yes`' }); return { notes, degraded }; }
  const st = policyStatus(r.policy, now);
  notes.push({ code: 'proactive_policy', detail: `${st}; peer ${r.policy.peer.slice(0, 8)}, thread ${r.policy.tid.slice(0, 8)}, expires ${r.policy.expiresAt}` });
  if (st === 'expired') degraded.push({ code: 'proactive_policy_expired', detail: r.policy.expiresAt, fix: 'the proactive send policy expired; a2a_send is refused. Renew with `a2a-proactive.sh allow` or remove the _send MCP block' });
  const live = listIntents(project); const waiting = live.filter((i) => i.state === 'intent' && now - Date.parse(i.at) > 300000);
  if (waiting.length) degraded.push({ code: 'proactive_intent_waiting', detail: waiting.map((i) => `${i.sendId.slice(0, 8)}:${Math.round((now - Date.parse(i.at)) / 1000)}s`), fix: 'a send intent has not been picked up for 5 minutes: the worker is not running (or threads/signing are off). Nothing is lost or duplicated; start the worker' });
  const held = live.filter((i) => i.state === 'held');
  if (held.length) degraded.push({ code: 'proactive_send_held', detail: held.map((i) => `${i.sendId.slice(0, 8)}:${i.reason}`), fix: 'a proactive send was held (content guard, recipient, binding): review with `a2a-proactive.sh status`; a held intent is never retried, the model may send a new one' });
  return { notes, degraded };
}
