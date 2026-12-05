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
// Exit: 0 ok · 2 usage/unknown/not yours · 3 not deliverable (closed / answer window ended) · 4 already answered

import { readFileSync, existsSync, openSync, writeSync, fsyncSync, closeSync, constants as FS } from 'node:fs';
import { join } from 'node:path';
import { Inbox, inboxRootFor } from './a2a-inbox.mjs';
import { BridgeStore, selfSession, iso, fenceOf, sameGen, deliveryOwnerEvidence } from './a2a-bridge-lib.mjs';
import { sessionDirs } from './a2a-adapters/session.mjs';
import { bindingOf } from './a2a-identity.mjs';

const MAX_REPLY = 16000;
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
const readAnswer = () => { try { return JSON.parse(readFileSync(answerFile, 'utf-8')); } catch { return null; } };

if (cmd === 'read') {
  const pf = join(dirs.prompts, `${msgId}.txt`);
  if (!existsSync(pf)) die('this message has not been dispatched to a session (nothing to read yet)', 3);
  if (!['queued', 'leased', 'dispatched', 'started', 'finished', 'reply_queued', 'replied'].includes(rec.state)) die(`message is in state "${rec.state}" — it is closed`, 3);
  ib.update(msgId, (r) => { if (!r.sessionReadAt) { r.sessionReadAt = iso(); if (refTag) r.sessionReadClass = refTag; r.events.push({ t: iso(), stage: 'session_read', ...(refTag ? { via: refTag } : {}) }); } return r; });   // observed wake
  process.stdout.write(readFileSync(pf, 'utf-8') + '\n');
  const ex = readAnswer(); if (ex) console.error(ex.tombstone ? '(note: the answer window for this message has ended)' : '(note: this message has already been answered)');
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
const stillMine = (dNow) => {   // runs inside d-<key> THEN the answer lock (BridgeStore.publishAnswer); `dNow` is a fresh read of the delivery record under both
  const b = bindingOf(entry.project);
  if (b && (b.state !== 'active' || (b.native_ref && b.native_ref !== me.sessionId) || !bnd0 || b.epoch !== bnd0.epoch)) return false;
  if (store.findByMsg(String(prefix).toLowerCase()).filter((h) => h.entry.pid === me.pid && h.entry.sessionId === me.sessionId).length !== 1) return false;
  // DELIVERY FENCE (same answer lock): the delivery record this reply was written against must still be the same incarnation + cycle, and must not name another owner. A restart
  // for another owner / a fresh cycle (or a prune + recreation) since this command read it makes this reply stale: refused, nothing published.
  if (!dNow || !sameGen(dNow, fenceOf(dl))) return false;
  const evNow = deliveryOwnerEvidence(dNow); if (b && evNow && evNow !== me.sessionId) return false;
  return true;
};
const pubX = store.publishAnswer({ msgId, pubkey, project: entry.project, content: JSON.stringify({ text, repliedAt: iso(), readAt: rec.sessionReadAt || null, via: cmd, ...(bnd1 ? { owner: me.sessionId, epoch: bnd1.epoch } : {}) }), check: stillMine });
const pub = pubX.result;
if (pub === null) die(NOPE);
if (!pub) {
  const ex = readAnswer(); if (ex?.tombstone || store.windowStatus({ msgId, pubkey, project: entry.project }) === 'closed') die('the answer window for this message has ended (the worker closed it) — your answer was NOT sent; tell the operator', 3); die('already answered — a second answer is refused (one reply per message)', 4);
}
console.log(JSON.stringify({ ok: true, id: msgId.slice(0, 20), recorded: cmd, ...(pubX.durable ? {} : { durable: false, warning: pubX.warning }) }));
