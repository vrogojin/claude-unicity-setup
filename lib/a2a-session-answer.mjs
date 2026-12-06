// a2a-session-answer.mjs — the ONE place a session's answer to a pointed-at message is recorded.
//
// Used by `a2a-session.mjs reply|ack` (Claude Code sessions reached through the bridge) and by the scoped MCP server (`a2a-mcp.mjs --scoped`,
// lib/a2a-mcp-scoped.mjs). Callers do their own CALLER checks first (bridge session identity, or the launch-bound reference + peer); everything
// about the message itself — state window, reply-vs-ack, text normalisation, create-once publication, tombstone handling — lives here.
// DIVERGENCE AFTER PR #93: this file holds the PRE-#93 answer rules. #93 rewrites the reply block of lib/a2a-session.mjs and adds stamped answers
// and exit codes 5/6, so after #93 merges the scoped reply must be re-pointed at the shared publisher (a merge conflict here is expected).
//
// Nothing here talks to the network or reads identity material: the answer is ONE create-once file under
// <project>/.claude/agent/a2a/session-answers/<msgId>.json; the project's worker (which holds the identity) turns it into the relay-confirmed
// reply through the normal outbox.
//
// Result codes (the CLI uses them as exit codes): 0 ok · 2 usage/unknown/not yours · 3 not deliverable (closed / answer window ended) · 4 already answered
// (docs/a2a-identity-model.md on feat/a2a-session-identity-docs adds 1/5/6 and cycle-stamped answers; when that lands, this function is the one
// to switch to its publishSessionAnswer so both entry points follow at once.)

import { readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { inboxRootFor } from './a2a-inbox.mjs';
import { createOnceFile, iso } from './a2a-bridge-lib.mjs';

export const MAX_REPLY = 16000;
// inbox states in which a delivered message may be read; states in which the answer window has ended
export const READABLE_STATES = ['queued', 'leased', 'dispatched', 'started', 'finished', 'reply_queued', 'replied'];
export const CLOSED_STATES = ['skipped', 'denied', 'review', 'quarantined', 'failed', 'ambiguous', 'needs_approval'];
const HEX64 = /^[0-9a-f]{64}$/;

export const answerPathOf = (project, msgId) => join(inboxRootFor(project), 'session-answers', `${msgId}.json`);
export const promptPathOf = (project, msgId) => join(inboxRootFor(project), 'session-prompts', `${msgId}.txt`);

// Read-only: the ledger record, or null when absent/unreadable. Never creates directories (unlike `new Inbox`).
export function readInboxRecord(project, msgId) {
  if (!HEX64.test(String(msgId))) return null;
  try { return JSON.parse(readFileSync(join(inboxRootFor(project), 'inbox', `${msgId}.json`), 'utf-8')); } catch { return null; }
}
// Read-only: 'none' | 'answer' | 'tombstone' | 'unreadable'
export function answerState(project, msgId) {
  let raw; try { raw = readFileSync(answerPathOf(project, msgId), 'utf-8'); } catch (e) { return e.code === 'ENOENT' ? 'none' : 'unreadable'; }
  try { const j = JSON.parse(raw); return j && j.tombstone === true ? 'tombstone' : 'answer'; } catch { return 'unreadable'; }
}

// The message-side checks that need no answer text (callers that read the text from a slow source run this FIRST, so a closed message or a
// wrong verb fails at once instead of waiting for input). -> null (ok) | { ok: false, code, error }
// `ackAvailable: false` (scoped MCP mode has no `ack` tool): a reply to a peer REPLY is a plain refusal that names no other verb.
export function precheckSessionAnswer(r, via = 'reply', { ackAvailable = true } = {}) {
  if (!r) return { ok: false, code: 2, error: 'no such message for this session' };
  if (CLOSED_STATES.includes(r.state)) return { ok: false, code: 3, error: `message is closed (state "${r.state}"); the answer window has ended — ask the operator (a2a-doctor shows why)` };
  const isReplyKind = r.verdict?.kind === 'a2a.reply' || r.verdict?.noReply;
  if (via === 'ack') return isReplyKind ? null : { ok: false, code: 2, error: '`ack` is only for a peer REPLY; answer a message with `reply`' };
  if (via === 'reply') return isReplyKind ? { ok: false, code: 2, error: ackAvailable ? 'this is a peer REPLY (terminal): use `ack`, not `reply` — replying to a reply is suppressed' : 'cannot reply to a reply' } : null;
  return { ok: false, code: 2, error: 'unknown answer kind' };
}

// via: 'reply' (text required) | 'ack' (closes a peer REPLY; text ignored). `rec` may be passed when the caller already holds the record.
// -> { ok: true, code: 0, id, recorded } | { ok: false, code, error }
// maxLen counts Unicode code points (the JSON-schema `maxLength` unit), not UTF-16 units; maxBytes (optional) caps the UTF-8 size too.
// `stamp` (optional object) is stored under `stamp` in the answer file as a provenance marker (never overrides the core fields).
export function recordSessionAnswer({ project, msgId, text = '', via = 'reply', rec = undefined, maxLen = MAX_REPLY, maxBytes = 0, truncate = true, ackAvailable = true, stamp = undefined }) {
  const r = rec === undefined ? readInboxRecord(project, msgId) : rec;
  const pre = precheckSessionAnswer(r, via, { ackAvailable }); if (pre) return pre;
  let t = '';
  if (via === 'reply') {
    t = String(text ?? '').trim();
    if (!t) return { ok: false, code: 2, error: 'empty answer' };
    const cps = Array.from(t);
    if (cps.length > maxLen) {
      if (!truncate) return { ok: false, code: 2, error: `answer too long (${cps.length} characters, max ${maxLen}); nothing was recorded` };
      t = cps.slice(0, maxLen).join('') + '\n[truncated]';
    }
    if (maxBytes > 0 && Buffer.byteLength(t, 'utf-8') > maxBytes) return { ok: false, code: 2, error: `answer too long (${Buffer.byteLength(t, 'utf-8')} bytes, max ${maxBytes}); nothing was recorded` };
  }
  const af = answerPathOf(project, msgId);
  mkdirSync(join(inboxRootFor(project), 'session-answers'), { recursive: true, mode: 0o700 });
  // create-once, complete-or-absent: a reader (the worker's window-close tombstone, `reconcile`) never sees an empty/partial answer
  if (!createOnceFile(af, JSON.stringify({ ...(stamp ? { stamp } : {}), text: t, repliedAt: iso(), readAt: r.sessionReadAt || null, via }))) {
    return answerState(project, msgId) === 'tombstone'
      ? { ok: false, code: 3, error: 'the answer window for this message has ended (the worker closed it) — your answer was NOT sent; tell the operator' }
      : { ok: false, code: 4, error: 'already answered — a second answer is refused (one reply per message)' };
  }
  return { ok: true, code: 0, id: msgId.slice(0, 20), recorded: via };
}
