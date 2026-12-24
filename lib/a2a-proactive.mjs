// a2a-proactive.mjs — the GRANT and TOOL CONTRACT of the proactive send ("A2A proactive send contract", docs/a2a-proactive-send.md).
//
// A harness front end (today the MCP tool `a2a_send`, lib/a2a-mcp-send.mjs) does NOT send anything: it authenticates the caller, resolves the caller's grant (an optional opaque ROUTE id names it),
// validates the grant, spends its budget and writes ONE create-once INTENT (lib/a2a-proactive-store.mjs); the WORKER (lib/a2a-proactive-worker.mjs) is the only process that signs and queues the message.
// This module is what every front end, the worker and the operator CLI share about `.claude/agent/a2a-proactive.json`:
//   { v: 2, grants: [ grant ] }   the format is a LIST so that more routes can follow without a migration; THIS version holds exactly ONE grant: one authenticated caller session, one peer, one
//                                 thread, text only, a SHORT mandatory expiry (at most 8 h) and small caps, optionally with an `unattended` window.
// Only the operator CLI (lib/a2a-proactive-cli.mjs) writes it; every reader here is read-only and fails closed (missing, unreadable, symlinked, writable by others, wrong owner, malformed, unknown key:
// "no grant"). One MCP instance serves ONE session (its own project / identity root). Nothing here touches the network or the identity key.
//
// The optional `unattended` section is the operator's explicit, short-lived opt-in to let ONLY `a2a_send` on the dedicated `<name>_send` entry run without a click (per-tool approval on that entry
// only). While it exists and has expired the grant is CLOSED (the server cannot see the entry's approval mode), until the operator removes it.

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LIMITS as THREAD_LIMITS } from './a2a-thread.mjs';
import { bindingOf } from './a2a-binding.mjs';
import { privateStateProblem } from './a2a-private-state.mjs';

const HEX64 = /^[0-9a-f]{64}$/; const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/; const THREAD_ID = /^[a-z0-9._-]{1,80}$/; const ROUTE = /^[0-9a-f]{12,32}$/; const LABEL = /^[A-Za-z0-9._ -]{1,40}$/;
export const HARNESSES = Object.freeze(['codex-desktop']);   // the Codex session harness (`codex`) is not supported until it has its own tests
export const MAX_GRANTS = 1;   // this version: ONE route for ONE session
export const DEFAULT_LIMITS = Object.freeze({ maxChars: 1000, perHour: 3, perDay: 8, minIntervalSec: 60, maxUnanswered: 1 });
export const BOUNDS = Object.freeze({ maxChars: [1, 2000], perHour: [1, 6], perDay: [1, 12], minIntervalSec: [0, 3600], maxUnanswered: [1, 2] });
export const UNATT_DEFAULT_LIMITS = Object.freeze({ maxChars: 1000, perHour: 3, perDay: 8, maxUnanswered: 1 });
export const UNATT_BOUNDS = Object.freeze({ maxChars: [1, 2000], perHour: [1, 6], perDay: [1, 12], maxUnanswered: [1, 2] });
export const MAX_EXPIRY_MS = 8 * 3600000; export const MAX_UNATTENDED_MS = 8 * 3600000;   // both expiries are MANDATORY (no default) and short
export const MAX_GENESIS_EXPIRY_MS = 2 * 3600000;   // a one-shot create-thread grant (`genesis`) lives at most 2 h and never has an unattended window
const TOPIC = /^[\x21-\x7e](?:[\x20-\x7e]{0,62}[\x21-\x7e])?$/;   // printable ASCII, 1..64, no leading / trailing space
export const genesisTopicProblem = (t) => (typeof t === 'string' && TOPIC.test(t) ? null : 'topic must be 1..64 printable ASCII characters without leading or trailing space');
export const GRANT_KEYS = Object.freeze(['grantId', 'route', 'label', 'enabled', 'self', 'bindingId', 'peer', 'tid', 'caller', 'limits', 'expiresAt', 'createdAt', 'createdBy', 'budgetResetAt', 'revokedAt', 'unattended', 'workspace', 'genesis']); const GRANT_KEY_SET = new Set(GRANT_KEYS);
const UNATT_KEYS = new Set(['createdAt', 'expiresAt', 'limits', 'logText']);

// The tool contract (fixed, so prompts and skills are portable between front ends). The recipient and the thread are NOT parameters: only an opaque route of THIS caller.
export const PROACTIVE_TOOLS = Object.freeze({
  send: Object.freeze({
    name: 'a2a_send', title: 'Send A2A follow-up on an operator-configured route',
    description: 'Send ONE proactive follow-up message on a route your operator configured for THIS session. You cannot choose the recipient or the thread: the route fixes both. To answer a message you were pointed at, use a2a_reply instead (this tool is refused in that turn). Plain text only: no attachments. Operator-configured limits apply.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {
      route: { type: 'string', pattern: '^[0-9a-f]{12,32}$', description: 'the route id your operator gave you; optional only when you have exactly one live route' },
      text: { type: 'string', minLength: 1, maxLength: 4000, description: 'the message, plain text' },
      reply_to: { type: 'string', pattern: '^[0-9a-f]{8,64}$', description: 'optional: id (prefix) of a message IN THE CONVERSATION OF THE ROUTE that this message answers; without it the message continues the conversation from its current frontier' } }, required: ['text'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true } }),
  status: Object.freeze({
    name: 'a2a_send_status', title: 'Status of a proactive send', description: 'Delivery stages of one proactive a2a_send of this session (never the text).',
    inputSchema: { type: 'object', additionalProperties: false, properties: { send_id: { type: 'string', pattern: '^[0-9a-f]{32}$' } }, required: ['send_id'] },
    annotations: { readOnlyHint: true, openWorldHint: false } }),
});

export const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
export const policyFileOf = (project) => join(project, '.claude', 'agent', 'a2a-proactive.json');
export const policyExists = (project) => { try { lstatSync(policyFileOf(project)); return true; } catch { return false; } };

// ------------------------------------------------------------------ grants
const isInt = (v, [lo, hi]) => Number.isInteger(v) && v >= lo && v <= hi;
const isIso = (v) => typeof v === 'string' && Number.isFinite(Date.parse(v));
const limitsOk = (l, bounds) => !!l && typeof l === 'object' && !Array.isArray(l) && Object.keys(bounds).every((k) => Object.hasOwn(l, k) && isInt(l[k], bounds[k])) && Object.keys(l).every((k) => Object.hasOwn(bounds, k));
function unattendedProblems(u, g) {
  if (!u || typeof u !== 'object' || Array.isArray(u)) return ['unattended'];
  const bad = []; for (const k of Object.keys(u)) if (!UNATT_KEYS.has(k)) bad.push(`unattended: unknown key ${k}`);
  if (!isIso(u.createdAt) || !isIso(u.expiresAt)) bad.push('unattended timestamps');
  else {
    const span = Date.parse(u.expiresAt) - Date.parse(u.createdAt);
    if (span <= 0 || span > MAX_UNATTENDED_MS + 1000) bad.push('unattended expiry beyond 8 hours');
    if (isIso(g.expiresAt) && Date.parse(u.expiresAt) > Date.parse(g.expiresAt) + 1000) bad.push('unattended expiry beyond the grant expiry');
  }
  if (!limitsOk(u.limits, UNATT_BOUNDS)) bad.push('unattended limits');
  if (typeof u.logText !== 'boolean') bad.push('unattended logText');
  return bad;
}
// -> list of problems (empty = valid) of ONE grant. STRICT: unknown keys are a problem.
export function grantProblems(g) {
  const bad = [];
  if (!g || typeof g !== 'object' || Array.isArray(g)) return ['not an object'];
  for (const k of Object.keys(g)) if (!GRANT_KEY_SET.has(k)) bad.push(`unknown key ${k}`);
  if (!/^[0-9a-f]{16}$/.test(g.grantId)) bad.push('grantId');
  if (!ROUTE.test(g.route)) bad.push('route');
  if (typeof g.label !== 'string' || !LABEL.test(g.label)) bad.push('label');
  if (typeof g.enabled !== 'boolean') bad.push('enabled');
  for (const k of ['self', 'peer']) if (!HEX64.test(g[k])) bad.push(k);
  if (g.genesis === undefined) { if (!HEX64.test(g.tid)) bad.push('tid'); }
  else {   // ONE-SHOT create-thread grant: the thread slot is "to be created" (tid null); the topic is the operator's; the worker records the resulting tid in its own create-once record, never here
    const ge = g.genesis; if (g.tid !== null) bad.push('tid (a new-thread grant has no thread yet)');
    if (!ge || typeof ge !== 'object' || Array.isArray(ge) || Object.keys(ge).length !== 4 || ['topic', 'packet', 'textSha', 'ipc'].some((k) => !Object.hasOwn(ge, k)) || genesisTopicProblem(ge.topic) || !HEX64.test(ge.packet) || !HEX64.test(ge.textSha) || typeof ge.ipc !== 'string' || ge.ipc.length < 1 || ge.ipc.length > 260) bad.push('genesis');
    if (g.unattended !== undefined) bad.push('genesis grants have no unattended window');
    if (isIso(g.createdAt) && isIso(g.expiresAt) && Date.parse(g.expiresAt) - Date.parse(g.createdAt) > MAX_GENESIS_EXPIRY_MS + 1000) bad.push('expiry beyond 2 hours (new-thread grant)');
  }
  if (g.bindingId !== null && !(typeof g.bindingId === 'string' && SAFE_ID.test(g.bindingId))) bad.push('bindingId');
  const c = g.caller; if (!c || typeof c !== 'object' || !HARNESSES.includes(c.harness) || !THREAD_ID.test(c.threadId)) bad.push('caller');
  if (!limitsOk(g.limits, BOUNDS)) bad.push('limits');
  if (!isIso(g.createdAt) || !isIso(g.expiresAt)) bad.push('timestamps');
  else if (Date.parse(g.expiresAt) - Date.parse(g.createdAt) > MAX_EXPIRY_MS + 1000) bad.push('expiry beyond 8 hours');
  for (const k of ['budgetResetAt', 'revokedAt']) if (g[k] !== undefined && !isIso(g[k])) bad.push(k);
  if (typeof g.createdBy !== 'string' || g.createdBy.length > 200) bad.push('createdBy');
  if (g.unattended !== undefined) bad.push(...unattendedProblems(g.unattended, g));
  if (g.workspace !== undefined && !(typeof g.workspace === 'string' && g.workspace.length > 0 && g.workspace.length <= 1024)) bad.push('workspace');
  return bad;
}
// -> problems of the whole FILE object { v: 2, grants }: every grant valid, ids and routes unique
export function policyProblems(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return ['not an object'];
  const bad = []; for (const k of Object.keys(f)) if (k !== 'v' && k !== 'grants') bad.push(`unknown key ${k}`);
  if (f.v !== 2) bad.push('v');
  if (!Array.isArray(f.grants) || f.grants.length !== MAX_GRANTS) { bad.push('grants (exactly one in this version)'); return bad; }
  f.grants.forEach((g, i) => { for (const p of grantProblems(g)) bad.push(`grant ${i}: ${p}`); });
  for (const k of ['grantId', 'route']) { const seen = new Set(); for (const g of f.grants) { if (seen.has(g && g[k])) bad.push(`duplicate ${k}`); seen.add(g && g[k]); } }
  return bad;
}
// -> { kind: 'missing' } | { kind: 'corrupt', problems } | { kind: 'ok', policy: { v: 2, grants } }. A symlink, a non-regular file, a file writable by group/others or owned by another user (win32: an ACL giving anyone else write/modify/full control) is corrupt.
export function readPolicyFile(project, privacyOpts = {}) {   // privacyOpts: test injection ({ platform, run }) for the private-state check
  const f = policyFileOf(project); let st;
  try { st = lstatSync(f); } catch (e) { return e && e.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'corrupt', problems: [e && e.code || 'unreadable'] }; }
  if (!st.isFile()) return { kind: 'corrupt', problems: ['not a regular file'] };
  const priv = privateStateProblem(f, { stat: st, ...privacyOpts }); if (priv.length) return { kind: 'corrupt', problems: priv };
  let p; try { p = JSON.parse(readFileSync(f, 'utf-8')); } catch { return { kind: 'corrupt', problems: ['unparsable'] }; }
  const problems = policyProblems(p); return problems.length ? { kind: 'corrupt', problems } : { kind: 'ok', policy: p };
}
// 'none' (no section) | 'live' | 'expired'
export const unattendedState = (g, now = Date.now()) => (!g.unattended ? 'none' : Date.parse(g.unattended.expiresAt) > now ? 'live' : 'expired');
// 'ok' | 'disabled' | 'expired' | 'unattended_expired' (an expired unattended window closes the grant until the operator removes it: see the header)
export const grantStatus = (g, now = Date.now()) => (!g.enabled ? 'disabled' : Date.parse(g.expiresAt) <= now ? 'expired' : unattendedState(g, now) === 'expired' ? 'unattended_expired' : 'ok');
// The identity of a grant as ADMITTED: everything an operator decision consists of (id, route, peer, topic / packet / text digest, caller, caps, expiry, creation), never the fields that legitimately change later
// (enabled, revokedAt, budgetResetAt, unattended, workspace). The new-thread publisher keeps it in memory and refuses to send when the descriptor on disk no longer has it.
export const grantFingerprint = (g) => sha(JSON.stringify(['grant', g.grantId, g.route, g.label, g.self, g.bindingId ?? null, g.peer, g.genesis || null, g.genesis ? null : g.tid, g.caller, g.limits, g.expiresAt, g.createdAt, g.createdBy]));
export const findGrant = (file, grantId) => (file.grants.find((g) => g.grantId === grantId) || null);
// The caps in force for a grant: its own, and while its unattended window is live the tighter of both.
export function effectiveLimits(g, now = Date.now()) {
  if (unattendedState(g, now) !== 'live') return g.limits;
  const out = { ...g.limits }; for (const [k, v] of Object.entries(g.unattended.limits)) out[k] = Math.min(out[k], v);
  return out;
}
// Is ANY grant in an unattended window that is still live? (what backs an approve-mode a2a_send entry)
export const anyLiveUnattended = (file, now = Date.now()) => file.grants.some((g) => g.enabled && grantStatus(g, now) === 'ok' && unattendedState(g, now) === 'live');
// Resolve the route of an AUTHENTICATED caller among ITS OWN grants (`mine`; one in this version): a route of another caller never matches, so "unknown" and "belongs to someone else" are the same answer.
// -> { ok: true, grant } | { ok: false, why: 'unknown' | 'ambiguous' | 'none', routes? } ('ambiguous' lists only the caller's own live routes)
export function resolveRoute(mine, route, now = Date.now()) {
  if (route !== undefined) { const hits = mine.filter((g) => g.route === route); return hits.length === 1 ? { ok: true, grant: hits[0] } : { ok: false, why: 'unknown' }; }
  const live = mine.filter((g) => grantStatus(g, now) === 'ok');
  if (live.length === 1) return { ok: true, grant: live[0] };
  return live.length ? { ok: false, why: 'ambiguous', routes: live.map((g) => ({ route: g.route, label: g.label })) } : { ok: false, why: 'none' };
}
// Does the project's CURRENT identity binding still match the grant? (a profile rebound to another identity is a different sender)
export function bindingMatches(project, grant) { const b = bindingOf(project); return (b ? b.id : null) === (grant.bindingId ?? null) && !(b && b.corrupt); }

// ------------------------------------------------------------------ text (syntactic only; the worker screens the content)
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/; const BIDI = /[‪-‮⁦-⁩]/; const ATTACH_FENCE = /(`{3,}|~{3,})[ \t]*a2a-attachments/i;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?:^|[^\ud800-\udbff])[\udc00-\udfff]/;
export function textProblem(text, maxChars) {
  if (typeof text !== 'string') return 'text must be a string';
  if (!text.trim()) return 'text is empty';
  if (text.length > maxChars) return `text is longer than the ${maxChars} character limit (it is refused, never truncated)`;
  if (CONTROL.test(text) || BIDI.test(text)) return 'text contains control characters';
  if (LONE_SURROGATE.test(text)) return 'text is not valid Unicode (lone surrogate)';
  if (ATTACH_FENCE.test(text)) return 'attachments are not supported by a2a_send';
  return null;
}
