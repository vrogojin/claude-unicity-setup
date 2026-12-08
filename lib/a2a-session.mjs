#!/usr/bin/env node
// a2a-session.mjs — what a registered INTERACTIVE session runs when the bridge points it at a message.
//
//   a2a-session.mjs read  <id>                                  print the message (framed as untrusted peer text)
//   a2a-session.mjs reply <id> [--text-file F | --text S]       answer (text on stdin if no flag); create-once
//   a2a-session.mjs ack   <id>                                  mark a peer REPLY as read (terminal; sends nothing)
//   a2a-session.mjs read|reply|ack <id> --nonce N ...           same verbs for an OpenCode session (the pointer carries the nonce;
//                                                               lib/a2a-opencode-lib.mjs, docs/a2a-harnesses.md); its answers are owner/epoch/cycle-stamped and use the same exit codes 0-6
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
// Exit (each code means ONE thing; docs/a2a-identity-model.md "Review round 17", SKILL.md):
//   0 published - the answer is in place and valid for the current delivery cycle
//   1 cannot write the answer inside the project (nothing was sent)
//   2 usage / unknown id / not yours / identity or access changed (binding, registration, delivery owner) - the same answer for an id that does not exist
//   3 not deliverable: closed, answer window ended, or the DELIVERY CYCLE / inbox state changed before the answer was linked (answer the new pointer if one arrives)
//   4 already answered
//   5 BUSY: the answer path holds a not-live occupant the worker has not cleared yet - nothing was recorded, retry the same command
//   6 UNCERTAIN: the answer WAS published but the post-check has no AFFIRMATIVE evidence of delivery (cycle/binding moved, inbox terminal/unreadable/unknown, or consumed without a matching answer hash) - do NOT resend for THIS pointer (a new pointer for the same message: answer that one); check with `read`
//
// SANDBOX: a sandboxed Claude Code session can write inside the project but NOT under the bridge state dir (~/.local/state/unicity-a2a-bridge). This CLI therefore takes NO lock and
// makes NO write outside the project: it READS the bridge registry and the delivery record, checks everything on ONE snapshot and publishes ONE create-once, cycle-stamped answer
// file inside the project (bridge-lib publishSessionAnswer). Create-once on the answer path is the mutual exclusion with the worker's tombstone; readers validate the stamp.

import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { Inbox, inboxRootFor } from './a2a-inbox.mjs';
import { BridgeStore, selfSession, iso, fenceOf, publishSessionAnswer, windowVerdict, answerRead, MAX_REPLY } from './a2a-bridge-lib.mjs';
import { sessionDirs } from './a2a-adapters/session.mjs';
import { bindingOf } from './a2a-identity.mjs';

const a = process.argv.slice(2); const cmd = a[0]; const rawRef = a[1];
// the pointer's ref is <id20>[.p|.b]; the suffix says which courier class delivered it (class learning)
const refM = /^([0-9a-f]{12,64})(?:\.([pb]))?$/i.exec(String(rawRef || '')); const prefix = refM ? refM[1].toLowerCase() : rawRef; const refTag = refM?.[2]?.toLowerCase() || null;
const opt = {}; for (let i = 2; i < a.length; i++) if (a[i].startsWith('--')) { opt[a[i].slice(2)] = a[i + 1]; i++; }
const die = (m, c = 2) => { console.error(`a2a-session: ${m}`); process.exit(c); };
if (!['read', 'reply', 'ack'].includes(cmd) || !rawRef) die('usage: a2a-session.mjs read|reply|ack <id> [--text-file F]');

if (opt.nonce !== undefined) {   // OpenCode class A: authenticated by the pointer's nonce (no Claude messaging socket exists there)
  const oc = await import('./a2a-opencode-lib.mjs');
  // the project comes from the registry (the session's shell has no CLAUDE_PROJECT_DIR); an unknown/ambiguous id gets the generic refusal
  const ocHits = new BridgeStore().findByMsg(String(prefix).toLowerCase()).filter((h) => h.entry.harness === 'opencode');
  if (ocHits.length !== 1) die(`no such message "${String(prefix).slice(0, 24)}" for this session`);
  const auth = oc.authorizeCall({ project: ocHits[0].entry.project, id: String(prefix).toLowerCase(), nonce: opt.nonce });
  if (!auth.ok) die(auth.error, auth.code);
  let r;
  if (cmd === 'read') r = oc.readMessage(auth);
  else {
    let text = '';
    if (cmd === 'reply') { if (opt['text-file'] !== undefined) { try { text = readFileSync(opt['text-file'] === '-' ? 0 : opt['text-file'], 'utf-8'); } catch (e) { die(`cannot read text file: ${e.code}`); } } else if (opt.text !== undefined) text = String(opt.text); else { try { text = readFileSync(0, 'utf-8'); } catch { text = ''; } } }
    r = oc.replyMessage(auth, text, cmd);
  }
  if (!r.ok) die(r.error, r.code);
  if (cmd === 'read') process.stdout.write(r.text + '\n'); else console.log(JSON.stringify({ ok: true, id: r.id, recorded: r.recorded }));
  process.exit(0);
}

const me = selfSession(process.env);
const NOPE = `no such message "${String(prefix).slice(0, 24)}" for this session`;
if (!me) die(NOPE);                                         // not running inside a registered Claude Code session
const store = new BridgeStore(undefined, { readOnly: true });   // never creates or locks anything under the bridge dir (a missing root = no registry = exit 2)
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
  if (!existsSync(pf)) die('this message has not been dispatched to a session (nothing to read yet)', 3);
  if (!['queued', 'leased', 'dispatched', 'started', 'finished', 'reply_queued', 'replied'].includes(rec.state)) die(`message is in state "${rec.state}" — it is closed`, 3);
  ib.update(msgId, (r) => { if (!r.sessionReadAt) { r.sessionReadAt = iso(); if (refTag) r.sessionReadClass = refTag; r.events.push({ t: iso(), stage: 'session_read', ...(refTag ? { via: refTag } : {}) }); } return r; });   // observed wake
  process.stdout.write(readFileSync(pf, 'utf-8') + '\n');
  // only a window state that is LIVE for the current delivery cycle means "ended" (windowVerdict: ONE snapshot, cycle/owner-aware)
  const wv = windowVerdict(answerFile, entry.project, dl);
  if (wv.ended) console.error('(note: the answer window for this message has ended. If your `reply` exited 6 (UNCERTAIN), "ended" means the worker closed the window; whether your published answer was relayed is unknown - do NOT resend, tell the operator)'); else if (wv.status === 'answered') console.error('(note: this message has already been answered)');
  // An answer file that is NOT live for the current delivery cycle / owner is STALE: the worker never relays it (this is what an UNCERTAIN reply (exit 6) after a cycle change looks like).
  if (answerRead(answerFile, entry.project, dl).kind === 'stale') console.error('(note: an answer file exists for this message but it is STALE - it belongs to another delivery cycle or a previous owner and will NOT be relayed. This is the UNCERTAIN state of a `reply` that exited 6 after the delivery changed. Do NOT resend for the pointer you answered; if a NEW pointer for this message arrives, answer that one)');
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
// FENCE: validation happened BEFORE the (possibly slow) stdin/file read. Re-check, immediately before publishing, that the binding is still active, still owned by THIS session and
// at the same epoch, and that this session is still the registered one (same answer as an unknown id otherwise).
const bnd1 = bindingOf(entry.project);
if (bnd1 && (bnd1.state !== 'active' || (bnd1.native_ref && bnd1.native_ref !== me.sessionId) || !bnd0 || bnd1.epoch !== bnd0.epoch)) die(NOPE);
{ const still = store.findByMsg(String(prefix).toLowerCase()).filter((h) => h.entry.pid === me.pid && h.entry.sessionId === me.sessionId); if (still.length !== 1) die(NOPE); }
// `observed` = what THIS command saw before the read. publishSessionAnswer judges it (answerPublishable + windowVerdict) on ONE fresh snapshot of the delivery record, links ONE
// create-once answer stamped with that cycle and re-checks the stamp afterwards with the readers' own predicate. No lock, nothing written outside the project.
const observed = { owner: me.sessionId, epoch: bnd1 ? bnd1.epoch : null, fence: fenceOf(dl), reg: { pid: me.pid, sessionId: me.sessionId } };
const WAIT = Math.min(60000, Math.max(0, Number(process.env.A2A_SESSION_STALE_WAIT_MS ?? 15000) || 0));   // how long to wait for the worker to clear a not-live occupant (env: tests)
let r;
try { r = publishSessionAnswer(store, { project: entry.project, msgId, pubkey, observed, answer: { text, repliedAt: iso(), readAt: rec.sessionReadAt || null, via: cmd }, waitMs: WAIT }); }
catch (e) { die(`cannot record the answer inside the project (${e.code || String(e.message).slice(0, 80)}); nothing was sent`, 1); }
if (r.status === 'refused') {
  // a CYCLE / window refusal (the delivery restarted, the inbox went terminal) is "not deliverable" (3) with new-pointer guidance; an identity/access refusal is the oracle-free "no such message" (2)
  if (r.reason === 'delivery_cycle_changed' || /^inbox_(?!record_unreadable)/.test(r.reason || '')) die(`the delivery changed before your answer was recorded (${r.reason}) - nothing was recorded; if the message is pointed at you again, answer that new pointer; otherwise tell the operator`, 3);
  die(NOPE);
}
if (r.status === 'ended') die('the answer window for this message has ended (the worker closed it) — your answer was NOT sent; tell the operator', 3);
if (r.status === 'answered') die('already answered — a second answer is refused (one reply per message)', 4);
if (r.status === 'busy') { console.error('a2a-session: busy - the answer slot still holds a previous delivery cycle\'s state that the worker has not cleared yet; nothing was recorded; retry the same command in ~10 seconds, and tell the operator if it persists'); console.log(JSON.stringify({ ok: false, busy: true, reason: r.reason, retryAfterSec: 10 })); process.exit(5); }
if (r.status === 'uncertain') { console.error(`a2a-session: UNCERTAIN - your answer was published, but delivery could not be confirmed (${r.reason}). Do NOT resend for THIS pointer (a second answer is refused anyway); if a NEW pointer for this message arrives, answer that one. Check with \`a2a-session.mjs read ${String(prefix).slice(0, 20)}\` and tell the operator if the peer gets no reply.`); console.log(JSON.stringify({ ok: false, published: true, uncertain: true, status: 'uncertain', reason: r.reason, id: msgId.slice(0, 20) })); process.exit(6); }
if (!r.durable) console.error(`a2a-session: WARNING - ${r.warning || 'the answer is in place but not confirmed durable'}`);
console.log(JSON.stringify({ ok: true, status: 'published', published: true, id: msgId.slice(0, 20), recorded: cmd, ...(r.durable ? {} : { durable: false, warning: r.warning }) }));
