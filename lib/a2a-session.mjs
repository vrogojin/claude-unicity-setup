#!/usr/bin/env node
// a2a-session.mjs — what a registered INTERACTIVE session runs when the bridge points it at a message.
//
//   a2a-session.mjs read  <id>                                  print the message (framed as untrusted peer text)
//   a2a-session.mjs reply <id> [--text-file F | --text S]       answer (text on stdin if no flag); create-once
//   a2a-session.mjs ack   <id>                                  mark a peer REPLY as read (terminal; sends nothing)
//
// <id> is the 20+ hex prefix the pointer carried. Nothing here talks to the network: `reply` only records the
// answer locally; the project's own worker (which holds the identity) turns it into the relay-confirmed reply
// through the normal outbox, so authorization, content guard, retry and dedup all stay in one place.
//
// CALLER IDENTITY: a message can only be read or answered by the session it was delivered to. The caller is identified
// from Claude Code's own CLAUDE_CODE_MESSAGING_SOCKET (→ session metadata → sessionId) and must equal the sessionId the
// bridge registered for that project AND the one recorded when the pointer was delivered. Any other caller gets the same
// "no such message" as for an id that does not exist (no oracle for which ids exist).
//
// Exit: 0 ok - the JSON on stdout says WHICH: {"status":"published"} = the answer is in place; {"status":"queued","queued":true} = QUEUED, the worker publishes it unless it rejects it (see SANDBOX;
//       `read` reports a rejected request) · 2 usage/unknown/not yours · 3 not deliverable (closed / answer window ended)
//       4 already answered (or already queued) · 5 BUSY: a lock is held by another process - nothing was recorded, retry after the printed hint
//
// SANDBOX: a sandboxed Claude Code session can write inside the project but NOT under the bridge state dir (~/.local/state/unicity-a2a-bridge), where the delivery lock lives.
// This CLI therefore NEVER needs a write outside the project: `read` and the validation are read-only against the bridge dir; `reply` first tries the locked publish and, if the
// bridge locks cannot be created (EACCES/EPERM/EROFS/...), queues a create-once answer-request INSIDE the project (session-answer-requests/<id>.json, 0600) that the worker
// (unsandboxed) promotes under the same locks with full revalidation - or rejects with a recorded reason (never published).

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Inbox, inboxRootFor } from './a2a-inbox.mjs';
import { BridgeStore, selfSession, iso, fenceOf, answerPublishable, queueAnswerRequest, requestPresent, rejectedRequestsFor, windowVerdict, MAX_REPLY } from './a2a-bridge-lib.mjs';
import { sessionDirs } from './a2a-adapters/session.mjs';
import { bindingOf } from './a2a-identity.mjs';

const a = process.argv.slice(2); const cmd = a[0]; const rawRef = a[1];
// the pointer's ref is <id20>[.p|.b]; the suffix says which courier class delivered it (class learning)
const refM = /^([0-9a-f]{12,64})(?:\.([pb]))?$/i.exec(String(rawRef || '')); const prefix = refM ? refM[1].toLowerCase() : rawRef; const refTag = refM?.[2]?.toLowerCase() || null;
const opt = {}; for (let i = 2; i < a.length; i++) if (a[i].startsWith('--')) { opt[a[i].slice(2)] = a[i + 1]; i++; }
const die = (m, c = 2) => { console.error(`a2a-session: ${m}`); process.exit(c); };
if (!['read', 'reply', 'ack'].includes(cmd) || !rawRef) die('usage: a2a-session.mjs read|reply|ack <id> [--text-file F]');

const me = selfSession(process.env);
const NOPE = `no such message "${String(prefix).slice(0, 24)}" for this session`;
if (!me) die(NOPE);                                         // not running inside a registered Claude Code session
const store = new BridgeStore();
const hits = store.findByMsg(String(prefix).toLowerCase()).filter((h) => h.entry.pid === me.pid && h.entry.sessionId === me.sessionId);
if (hits.length === 0) die(NOPE);
if (hits.length > 1) die(`"${prefix}" is ambiguous (${hits.length} matches) — use a longer prefix`);
const { entry, msgId, pubkey } = hits[0];
// identity profile binding (docs/a2a-identity-model.md): the CURRENT binding must be active and owned by THIS session. A rebind/release/revoke
// ends the old session's access at once, even though its bridge registration or an outstanding pointer still names it. Same answer as "no such message".
const bnd0 = bindingOf(entry.project); if (bnd0 && (bnd0.state !== 'active' || (bnd0.native_ref && bnd0.native_ref !== me.sessionId))) die(NOPE);
const ib = new Inbox(inboxRootFor(entry.project));
const rec = ib.get(msgId); if (!rec) die(NOPE);
const dirs = sessionDirs(inboxRootFor(entry.project));
const dl = store.getDelivery(store.keyFor(msgId, pubkey));
// the pointer must have been sent to THIS session (recorded at send time; absent only for in-flight sends)
if (dl?.sessionId && dl.sessionId !== me.sessionId) die(NOPE);
const answerFile = join(dirs.answers, `${msgId}.json`);

if (cmd === 'read') {
  const pf = join(dirs.prompts, `${msgId}.txt`);
  // I7 - THE ONE reporter of a queued answer-request's fate, called on EVERY path of `read` whatever the window / answer / message state (closed, ambiguous, not dispatched, answered, window ended):
  // queued (still in the queue; `ended` = the message/window is closed so the worker will reject it) and, for the CURRENT delivery cycle, rejected (with the reason). A published request shows as "already answered".
  const requestOutcome = (ended, d) => {
    if (requestPresent(entry.project, msgId)) console.error(ended ? '(note: an answer for this message is still QUEUED, but the message/window is closed or already answered: the worker will reject it - tell the operator)' : '(note: an answer for this message is QUEUED; the worker publishes it unless it rejects it - run `read` again to check)');
    const rej = rejectedRequestsFor(entry.project, msgId, d); if (rej.length) console.error(`(note: your queued answer was REJECTED by the worker (${rej[0].reason}) and was NOT sent - tell the operator)`);
  };
  if (!existsSync(pf)) { requestOutcome(true, dl); die('this message has not been dispatched to a session (nothing to read yet)', 3); }
  if (!['queued', 'leased', 'dispatched', 'started', 'finished', 'reply_queued', 'replied'].includes(rec.state)) { requestOutcome(true, dl); die(`message is in state "${rec.state}" — it is closed`, 3); }
  ib.update(msgId, (r) => { if (!r.sessionReadAt) { r.sessionReadAt = iso(); if (refTag) r.sessionReadClass = refTag; r.events.push({ t: iso(), stage: 'session_read', ...(refTag ? { via: refTag } : {}) }); } return r; });   // observed wake
  process.stdout.write(readFileSync(pf, 'utf-8') + '\n');
  // only a window state that is LIVE for the current delivery cycle means "ended" (windowVerdict: ONE snapshot, cycle/owner-aware); the request outcome is reported regardless
  const wv = windowVerdict(answerFile, entry.project, dl);
  if (wv.ended) console.error('(note: the answer window for this message has ended)'); else if (wv.status === 'answered') console.error('(note: this message has already been answered)');
  requestOutcome(wv.ended || wv.status === 'answered', dl);
  process.exit(0);
}

// reply / ack
// The session can wake and answer a moment BEFORE the bridge finishes its own bookkeeping (the courier turn is still
// winding down after SendMessage returned), so `sending` — or a retry after an uncertain send — counts as pointed-at.
if (!dl || !(dl.state === 'delivered' || dl.state === 'sending' || (dl.attempts || 0) >= 1)) die('this message was not delivered to a session through the bridge', 3);
if (['skipped', 'denied', 'review', 'quarantined', 'failed', 'ambiguous', 'needs_approval'].includes(rec.state)) die(`message is closed (state "${rec.state}"); the answer window has ended — ask the operator (a2a-doctor shows why)`, 3);
const isReplyKind = rec.verdict?.kind === 'a2a.reply' || rec.verdict?.noReply;
let text = '';
if (cmd === 'ack') {
  if (!isReplyKind) die('`ack` is only for a peer REPLY; answer a message with `reply`', 2);
} else {
  if (isReplyKind) die('this is a peer REPLY (terminal): use `ack`, not `reply` — replying to a reply is suppressed', 2);
  if (opt['text-file'] !== undefined) { try { text = readFileSync(opt['text-file'] === '-' ? 0 : opt['text-file'], 'utf-8'); } catch (e) { die(`cannot read text file: ${e.code}`); } }
  else if (opt.text !== undefined) text = String(opt.text);
  else { try { text = readFileSync(0, 'utf-8'); } catch { text = ''; } }
  text = text.trim();
  if (!text) die('empty answer');
  if (text.length > MAX_REPLY) text = text.slice(0, MAX_REPLY) + '\n[truncated]';
}
// FENCE: validation happened BEFORE the (possibly slow) stdin/file read. Re-check, immediately before the create-once write, that the binding is still
// active, still owned by THIS session and at the same epoch, and that this session is still the registered one. The answer is also stamped with
// owner/epoch, so recovery (the session adapter) refuses an answer written by a previous owner even if a race slips through the last gap.
const bnd1 = bindingOf(entry.project);
if (bnd1 && (bnd1.state !== 'active' || (bnd1.native_ref && bnd1.native_ref !== me.sessionId) || !bnd0 || bnd1.epoch !== bnd0.epoch)) die(NOPE);
{ const still = store.findByMsg(String(prefix).toLowerCase()).filter((h) => h.entry.pid === me.pid && h.entry.sessionId === me.sessionId); if (still.length !== 1) die(NOPE); }
// a previous owner's answer (stale after a rebind) must not block the CURRENT owner: quarantine + create-once are ONE step under the shared answer lock
// (create-once, complete-or-absent: a reader never sees an empty/partial answer)
// The binding / registration check runs AGAIN inside the answer lock, adjacent to the publish (a revoke between the checks above and the publish must not print ok).
// `observed` = what THIS command saw before the (possibly slow) read; the SAME rule (bridge-lib answerPublishable) is applied here under the locks and by the worker when it promotes a queued request.
const observed = { owner: me.sessionId, epoch: bnd1 ? bnd1.epoch : null, fence: fenceOf(dl), reg: { pid: me.pid, sessionId: me.sessionId } };
const stillMine = (d) => answerPublishable(store, { project: entry.project, msgId, pubkey, observed }, d).ok;   // runs inside d-<key> THEN the answer lock (BridgeStore.publishAnswer), `d` fresh under both
const content = JSON.stringify({ text, repliedAt: iso(), readAt: rec.sessionReadAt || null, via: cmd, ...(bnd1 ? { owner: me.sessionId, epoch: bnd1.epoch } : {}) });
// BUSY (lock timeout) is not a failure and not a verdict: nothing was recorded; the caller retries. The lock wait is generous (15 s) because the holders' critical sections are short.
const busy = (e) => { console.error(`a2a-session: busy - ${String(e.message).slice(0, 160)}\na2a-session: nothing was recorded; retry the same command in ~5 seconds`); console.log(JSON.stringify({ ok: false, busy: true, retryAfterSec: 5 })); process.exit(5); };
const LOCK_WAIT = Math.min(60000, Math.max(100, Number(process.env.A2A_SESSION_LOCK_WAIT_MS) || 15000));   // (env override: tests)
// A refusal that is not a binding/registration change: the window ended (tombstone / closed marker / pending close) -> 3, an answer already exists -> 4. Read-only; exits only when something applies.
// INVARIANT I: ONE snapshot of the delivery record and the cycle/owner-aware predicates (windowVerdict) - never raw file existence or a raw read of the answer file: a tombstone /
// `.closing` of an OLDER cycle, or a previous owner's answer, does not exist for the current cycle (exactly what the publisher and the bridge decide).
const refusal = (d) => {
  const wv = windowVerdict(answerFile, entry.project, d);
  if (wv.ended) die('the answer window for this message has ended (the worker closed it) — your answer was NOT sent; tell the operator', 3);
  if (wv.status === 'answered') die('already answered — a second answer is refused (one reply per message)', 4);
};
let pubX;
try { pubX = store.publishAnswer({ msgId, pubkey, project: entry.project, content, check: stillMine, opts: { d: { timeoutMs: LOCK_WAIT }, answer: { timeoutMs: LOCK_WAIT } } }); }
catch (e) {
  if (e && e.lockBusy) busy(e);
  if (!(e && e.lockUnavailable)) throw e;
  // The bridge locks cannot be created from here (sandbox): queue the answer INSIDE the project for the worker to publish under the locks - but only if the reply is not ALREADY doomed.
  // The SAME read-only checks as the locked path run first (fresh delivery record, no locks) and exit exactly as it would; a queued request can still be rejected later (see `read`).
  const d = store.getDelivery(store.keyFor(msgId, pubkey));
  const chk = answerPublishable(store, { project: entry.project, msgId, pubkey, observed }, d);
  if (!chk.ok) die(NOPE);
  refusal(d);   // the ONE snapshot `d` that `chk` judged
  let q; try { q = queueAnswerRequest({ project: entry.project, msgId, pubkey, content, observed, via: cmd }); } catch (e2) { die(`cannot record the answer: the bridge lock directory is not writable (${e.code}) and neither is the project's a2a directory (${e2.code || e2.message})`, 1); }
  if (q.full) { console.error('a2a-session: busy - the answer-request queue of this project is full (the worker has not drained it yet); nothing was recorded; retry the same command in ~30 seconds, and tell the operator if it persists'); console.log(JSON.stringify({ ok: false, busy: true, reason: 'request_queue_full', retryAfterSec: 30 })); process.exit(5); }
  if (!q.created) die('an answer for this message is already queued (one reply per message)', 4);
  console.error('a2a-session: QUEUED (not yet published) - this session cannot write the bridge lock directory (sandbox); the worker publishes the answer unless it rejects it. Nothing more to do; `a2a-session read` shows a rejected request.');
  console.log(JSON.stringify({ ok: true, status: 'queued', queued: true, published: false, id: msgId.slice(0, 20), recorded: cmd, ...(q.durable ? {} : { durable: false, warning: q.warning }) }));
  process.exit(0);
}
const pub = pubX.result;
if (pub === null) die(NOPE);
if (!pub) { refusal(store.getDelivery(store.keyFor(msgId, pubkey))); die('already answered — a second answer is refused (one reply per message)', 4); }
console.log(JSON.stringify({ ok: true, status: 'published', published: true, id: msgId.slice(0, 20), recorded: cmd, ...(pubX.durable ? {} : { durable: false, warning: pubX.warning }) }));
