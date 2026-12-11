// a2a-proactive.mjs — the GRANT SET and TOOL CONTRACT of the proactive send ("A2A proactive send contract v2", docs/a2a-proactive-send.md).
//
// A harness front end (today the MCP tool `a2a_send`, lib/a2a-mcp-send.mjs) does NOT send anything: it authenticates the caller, resolves ONE of the caller's GRANTS from an opaque ROUTE id, validates
// the grant, spends that grant's budget and writes ONE create-once INTENT (lib/a2a-proactive-store.mjs); the WORKER (lib/a2a-proactive-worker.mjs) is the only process that signs and queues the
// message. This module is what every front end, the worker and the operator CLI share about the file `.claude/agent/a2a-proactive.json`:
//   { v: 2, grants: [ grant, ... ] }   an operator-managed SET of INDEPENDENT grants. A grant is keyed by (authenticated caller session, peer, thread) and carries its own id, opaque route id, expiry,
//                                      caps, optional unattended window and audit trail; revoking or changing one grant never touches another. (A v1 file, one policy, reads as one grant.)
// Only the operator CLI (lib/a2a-proactive-cli.mjs) writes it; every reader here is read-only and fails closed (missing, unreadable, symlinked, writable by others, wrong owner, malformed, unknown
// key, duplicate id or route: "no grants"). One MCP instance serves ONE session (its own project/identity root): the state of different sessions is separate by construction, and within a file a
// route resolves only for the caller it belongs to. Nothing here touches the network or the identity key.
//
// The optional `unattended` section of a grant is the operator's explicit, short-lived opt-in to let ONLY `a2a_send` on the dedicated `<name>_send` entry run without a click. The approval mode is
// per tool per entry, so while ANY grant of a caller carries an unattended section (live or expired, until `unattended-off`) that caller's other grants are CLOSED: they would run click-free too.

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { LIMITS as THREAD_LIMITS } from './a2a-thread.mjs';
import { bindingOf } from './a2a-binding.mjs';

const HEX64 = /^[0-9a-f]{64}$/; const SAFE_ID = /^[A-Za-z0-9._-]{1,128}$/; const THREAD_ID = /^[a-z0-9._-]{1,80}$/; const ROUTE = /^[0-9a-f]{12,32}$/; const LABEL = /^[A-Za-z0-9._ -]{1,40}$/;
export const HARNESSES = Object.freeze(['codex-desktop']);   // the Codex session harness (`codex`) is not supported until it has its own tests
export const MAX_GRANTS = 16;
export const DEFAULT_LIMITS = Object.freeze({ maxChars: 4000, perHour: 6, perDay: 24, minIntervalSec: 60, maxUnanswered: 2 });
export const BOUNDS = Object.freeze({ maxChars: [1, THREAD_LIMITS.MAX_TEXT_CHARS], perHour: [1, 60], perDay: [1, 240], minIntervalSec: [0, 3600], maxUnanswered: [1, 10] });
export const UNATT_DEFAULT_LIMITS = Object.freeze({ maxChars: 1000, perHour: 3, perDay: 8, maxUnanswered: 1 });
export const UNATT_BOUNDS = Object.freeze({ maxChars: [1, 2000], perHour: [1, 6], perDay: [1, 12], maxUnanswered: [1, 2] });
export const DEFAULT_EXPIRY_MS = 7 * 86400000; export const MAX_EXPIRY_MS = 30 * 86400000; export const MAX_UNATTENDED_MS = 8 * 3600000;
export const GRANT_KEYS = Object.freeze(['grantId', 'route', 'label', 'enabled', 'self', 'bindingId', 'peer', 'tid', 'caller', 'limits', 'expiresAt', 'createdAt', 'createdBy', 'budgetResetAt', 'revokedAt', 'unattended']); const GRANT_KEY_SET = new Set(GRANT_KEYS);
const UNATT_KEYS = new Set(['createdAt', 'expiresAt', 'limits', 'logText', 'workspace']);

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
  if (u.workspace !== null && !(typeof u.workspace === 'string' && u.workspace.length > 0 && u.workspace.length <= 1024)) bad.push('unattended workspace');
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
  for (const k of ['self', 'peer', 'tid']) if (!HEX64.test(g[k])) bad.push(k);
  if (g.bindingId !== null && !(typeof g.bindingId === 'string' && SAFE_ID.test(g.bindingId))) bad.push('bindingId');
  const c = g.caller; if (!c || typeof c !== 'object' || !HARNESSES.includes(c.harness) || !THREAD_ID.test(c.threadId)) bad.push('caller');
  if (!limitsOk(g.limits, BOUNDS)) bad.push('limits');
  if (!isIso(g.createdAt) || !isIso(g.expiresAt)) bad.push('timestamps');
  else if (Date.parse(g.expiresAt) - Date.parse(g.createdAt) > MAX_EXPIRY_MS + 1000) bad.push('expiry beyond 30 days');
  for (const k of ['budgetResetAt', 'revokedAt']) if (g[k] !== undefined && !isIso(g[k])) bad.push(k);
  if (typeof g.createdBy !== 'string' || g.createdBy.length > 200) bad.push('createdBy');
  if (g.unattended !== undefined) bad.push(...unattendedProblems(g.unattended, g));
  return bad;
}
// -> problems of the whole FILE object { v: 2, grants }: every grant valid, ids and routes unique
export function policyProblems(f) {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return ['not an object'];
  const bad = []; for (const k of Object.keys(f)) if (k !== 'v' && k !== 'grants') bad.push(`unknown key ${k}`);
  if (f.v !== 2) bad.push('v');
  if (!Array.isArray(f.grants) || f.grants.length > MAX_GRANTS) { bad.push('grants'); return bad; }
  f.grants.forEach((g, i) => { for (const p of grantProblems(g)) bad.push(`grant ${i}: ${p}`); });
  for (const k of ['grantId', 'route']) { const seen = new Set(); for (const g of f.grants) { if (seen.has(g && g[k])) bad.push(`duplicate ${k}`); seen.add(g && g[k]); } }
  return bad;
}
// A v1 file (ONE policy: `policyId`, no route) is read as one grant; its route is derived, so it is stable across reads. The next CLI mutation rewrites the file as v2.
function fromV1(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p) || p.v !== 1 || typeof p.policyId !== 'string') return null;
  const { policyId, v, ...rest } = p; return { v: 2, grants: [{ grantId: policyId, route: sha(`legacy-route|${policyId}`).slice(0, 16), label: 'legacy', ...rest }], legacy: true };
}
// -> { kind: 'missing' } | { kind: 'corrupt', problems } | { kind: 'ok', policy: { v: 2, grants, legacy? } }. A symlink, a non-regular file, a file writable by group/others or owned by another user is corrupt.
export function readPolicyFile(project) {
  const f = policyFileOf(project); let st;
  try { st = lstatSync(f); } catch (e) { return e && e.code === 'ENOENT' ? { kind: 'missing' } : { kind: 'corrupt', problems: [e && e.code || 'unreadable'] }; }
  if (!st.isFile()) return { kind: 'corrupt', problems: ['not a regular file'] };
  if (process.platform !== 'win32' && ((st.mode & 0o022) !== 0 || (typeof process.getuid === 'function' && st.uid !== process.getuid()))) return { kind: 'corrupt', problems: ['file mode or owner is not private to this user'] };
  let p; try { p = JSON.parse(readFileSync(f, 'utf-8')); } catch { return { kind: 'corrupt', problems: ['unparsable'] }; }
  if (p && p.v === 1) { const v2 = fromV1(p); if (!v2) return { kind: 'corrupt', problems: ['v1 policy is malformed'] }; p = v2; }
  const { legacy, ...file } = p; const problems = policyProblems(file); return problems.length ? { kind: 'corrupt', problems } : { kind: 'ok', policy: { ...file, ...(legacy ? { legacy } : {}) } };
}
// 'none' (no section) | 'live' | 'expired'
export const unattendedState = (g, now = Date.now()) => (!g.unattended ? 'none' : Date.parse(g.unattended.expiresAt) > now ? 'live' : 'expired');
// 'ok' | 'disabled' | 'expired' | 'unattended_expired' (an expired unattended window closes the grant until the operator removes it: see the header)
export const grantStatus = (g, now = Date.now()) => (!g.enabled ? 'disabled' : Date.parse(g.expiresAt) <= now ? 'expired' : unattendedState(g, now) === 'expired' ? 'unattended_expired' : 'ok');
export const findGrant = (file, grantId) => (file.grants.find((g) => g.grantId === grantId) || null);
// The caps in force for a grant: its own, and while its unattended window is live the tighter of both.
export function effectiveLimits(g, now = Date.now()) {
  if (unattendedState(g, now) !== 'live') return g.limits;
  const out = { ...g.limits }; for (const [k, v] of Object.entries(g.unattended.limits)) out[k] = Math.min(out[k], v);
  return out;
}
// Does `threadId` (a caller) have ANY grant carrying an unattended section (live or expired)? Then its other grants are closed (the entry's per-tool approval covers them too).
export const callerHasUnattended = (file, threadId) => file.grants.some((g) => g.caller.threadId === threadId && !!g.unattended);
// Is ANY grant in an unattended window that is still live? (what backs an approve-mode a2a_send entry)
export const anyLiveUnattended = (file, now = Date.now()) => file.grants.some((g) => g.enabled && grantStatus(g, now) === 'ok' && unattendedState(g, now) === 'live');
// Resolve the route of an AUTHENTICATED caller among ITS OWN grants (`mine`): a route of another caller never matches, so "unknown" and "belongs to someone else" are the same answer.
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
