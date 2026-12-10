// a2a-desktop-receipt.mjs — EXPERIMENTAL "claim receipt" read and answer path of the opt-in Codex Desktop harness (docs/codex-desktop-experimental.md).
//
// With no observation server the adapter can only QUEUE a pointer. Pickup is proven by the model's own authenticated `a2a_read`:
//   issueNonce     (a2a-desktop-state.mjs) the adapter mints a single-use nonce bound to (thread, marker) and puts it in the pointer;
//   desktopRead    the caller thread AND turn id come ONLY from the harness-written `_meta["x-codex-turn-metadata"]`, never from a tool argument; the nonce is verified
//                  server-side; the FIRST valid claim wins (create-once receipt keyed by marker);
//   desktopAuthorize  the same credentials authorise `a2a_reply` / `a2a_ack`, only from the turn that holds the claim;
//   desktopReply   publishes ONE create-once answer file (session-answers/<id>.json) stamped with the claiming thread, turn and marker; the worker-side
//                  DesktopAnswerConsumer (a2a-desktop-answer.mjs) relays it only when it matches the claim receipt.
// OWNER GATE (same rule as the codex-session path, a2a-codex-delivery.mjs ownerGate): under an identity profile the caller thread must be the native owner of the
// project's CURRENT active binding, checked at claim time, again immediately before plaintext is returned, and at reply time; a revoke or rebind while a
// pointer waits refuses the old thread (no body). Answers are stamped with the binding epoch the shared answerRead/answerValidity requires.
// A receipt is evidence of PICKUP only, never of completion. Every refusal says the same thing (no oracle) and returns no body.
// Order of a read: refusals -> eligibility (affirmative) -> dedupe BEFORE body -> causal parents (gap/hold) -> claim receipt -> delivered ledger entry LAST. A failure after the
// receipt is linked is recoverable: the same turn reading again resumes the unfinished claim; a receipt without its ledger entry is not delivery.

import { timingSafeEqual } from 'node:crypto';
import { Inbox, inboxRootFor } from './a2a-inbox.mjs';
import { promptFileOf, answerFileOf, createOnceFileEx, INBOX_CLOSED, MAX_REPLY, iso } from './a2a-bridge-lib.mjs';
import { ownerGate } from './a2a-codex-delivery.mjs';
import { buildPrompt } from './a2a-adapters/prompt.mjs';
import { validateEnvelope, LIMITS } from './a2a-thread.mjs';
import { sha256hex } from './a2a-thread-crypto.mjs';
import { defaultLedger } from './a2a-desktop-ledger.mjs';
import { existsSync, readFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { sha, HEX_ID, NONCE_RE, readNonce, readRec, pickupReceipt, claimReceipt, writeHold, writeReceipt, dropReceipt, writeMid, dropMid, isDelivered } from './a2a-desktop-state.mjs';

const NOPE = 'no such message for this session';
const HEX64 = /^[0-9a-f]{64}$/; const SAFE_TOKEN = /^[A-Za-z0-9._-]{1,80}$/;
const DUP_TEXT = 'duplicate: this message was already delivered; nothing to do (no body, no new reply)';
// AFFIRMATIVE eligibility (never a denylist): only a record the worker has already dispatched with a wake verdict may be read; any other state is refused.
const ELIGIBLE = new Set(['queued', 'leased', 'dispatched', 'started']);
const ANSWERED = new Set(['finished', 'reply_queued', 'replied']);

// Trusted caller identity: ONLY the harness-written MCP `_meta`. Anything else (args, env) is ignored.
export function turnIdentity(meta) {
  const tm = meta && typeof meta === 'object' ? meta['x-codex-turn-metadata'] : null;
  if (!tm || typeof tm !== 'object' || typeof tm.thread_id !== 'string' || typeof tm.turn_id !== 'string') return null;
  if (!SAFE_TOKEN.test(tm.thread_id) || !SAFE_TOKEN.test(tm.turn_id)) return null;
  return { threadId: tm.thread_id.toLowerCase(), turnId: tm.turn_id };
}

// The presented pointer, verified: { who, nr, hash } or null (every failure is the same answer).
function credentials({ stateDir, args, meta }) {
  const who = turnIdentity(meta); const a = args && typeof args === 'object' ? args : {};
  if (!who || typeof a.id !== 'string' || !HEX_ID.test(a.id) || typeof a.nonce !== 'string' || !NONCE_RE.test(a.nonce)) return null;
  const hash = sha(a.nonce); const nr = readNonce(stateDir, a.nonce);
  if (!nr) return null;
  const x = Buffer.from(hash); const y = Buffer.from(String(nr.hash)); if (x.length !== y.length || !timingSafeEqual(x, y)) return null;
  if (nr.threadId !== who.threadId || !String(nr.id20 || '').startsWith(a.id.toLowerCase().slice(0, 20))) return null;
  const own = readRec(stateDir, nr.marker); if (own.kind === 'corrupt' || (own.kind === 'ok' && own.rec.state === 'released')) return null;   // an operator release is a tombstone
  return { who, nr, hash, a };
}

// What the session shows the model. The worker stages its own assembled prompt (registry label/capabilities, thread context, reply instructions) in session-prompts/<id>.txt BEFORE
// the pointer is queued; that file is the single prompt builder. Without it (the worker is not wired to this adapter yet) a degraded minimal framing is built with the same buildPrompt.
let promptReadHook = null; let finalizeHook = null;   // tests only: run after the prompt read / after the durable bookkeeping (simulate a binding change there)
export const _setPromptReadHookForTest = (f) => { promptReadHook = f; };
export const _setFinalizeHookForTest = (f) => { finalizeHook = f; };
function promptFor(o) { const t = promptText(o); if (promptReadHook) promptReadHook(); return t; }
function promptText({ project, rec, text, isReply }) {
  try { const pf = promptFileOf(project, rec.id); if (existsSync(pf)) return readFileSync(pf, 'utf-8'); } catch {}
  const id = rec.id.slice(0, 20); const label = `peer ${String(rec.from || '').replace(/[^0-9a-f]/gi, '').slice(0, 8) || 'unknown'}`;
  const replyHow = {
    reply: `call the a2a MCP tool a2a_reply with {"id":"${id}","nonce":"<the nonce from the pointer that woke you>","text":"<your answer, plain text>"} (one answer only)`,
    ack: `call the a2a MCP tool a2a_ack with {"id":"${id}","nonce":"<the nonce from the pointer>"}`,
  };
  return buildPrompt({
    msgId: rec.id, kind: isReply ? 'a2a.reply' : 'a2a.message', peerLabel: label, convId: rec.convId || '', body: JSON.stringify({ text }),
    capabilities: [], inReplyTo: rec.verdict?.inReplyTo || '', replyHow,
  });
}

// The signed inner message of a ledger record: MID + causal parents (a non-thread message is keyed by its ledger id). null = refuse (control kinds never reach a model; a body that
// CLAIMS a thread must validate - the same decision as the thread service).
function innerMessage(rec) {
  let text = typeof rec.body === 'string' ? rec.body : ''; let o = null; try { o = JSON.parse(text); } catch {}
  const plain = { mid: rec.id, parents: [], tid: null, author: null, text };
  if (!o || typeof o !== 'object') return plain;
  if (o.kind === 'a2a.thread.sync' || o.kind === 'a2a.thread.batch') return null;
  if (Array.isArray(o) || !Object.prototype.hasOwnProperty.call(o, 'thread')) return plain;
  const v = validateEnvelope(text, { transportSender: rec.from }); if (!v.ok) return null;
  return { mid: v.msg.mid, parents: v.msg.parents, tid: v.msg.tid, author: v.msg.author, text: v.msg.text };
}

// Which causal parents are missing (unknown: a sync is requested) or pending (known, not delivered)?
function parentGap(L, stateDir, { parents, tid, author }) {
  const missing = []; let pending = false; const authors = parents.length && L.authorsOf ? L.authorsOf(tid, author) : [author];
  for (const p of parents) { const s = L.parentState(tid, p, stateDir, authors); if (s === 'missing') missing.push(p); else if (s === 'pending') pending = true; }
  return { missing, pending };
}
// The answer for a held read. Missing parents: one bounded sync request to the author through the outbox (repeated reads never flood it).
function gapAnswer(L, { tid, author }, { missing }) {
  const ready = 'not ready: an earlier message this one depends on';
  if (!missing.length) return { ok: false, gap: true, pending_parent: true, missing: [], error: `${ready} is not delivered yet; read again later`, code: 3 };
  const want = [...new Set(missing)].sort().slice(0, LIMITS.MAX_WANT); const rid = sha256hex(`${tid}|${author}|${want.join(',')}`).slice(0, 16);
  let queued = false; try { queued = L.queueSync(tid, author, want, rid)?.status === 'new'; } catch {}
  return { ok: false, gap: true, missing: want, sync_requested: true, sync_new: queued, error: `${ready} has not arrived yet; a sync was requested; read again later`, code: 3 };
}


// The Desktop a2a_read. -> {ok:true,text,receipt} | {ok:true,duplicate:true} (no body) | {ok:false,gap:true,...} | {ok:false,error,...} (never a body).
export function desktopRead({ project, stateDir, args, meta, ledger = null, now = () => new Date().toISOString() }) {
  const fail = (extra = {}) => ({ ok: false, error: NOPE, code: 2, ...extra });
  try {
    const c = credentials({ stateDir, args, meta }); if (!c) return fail();
    if (!ownerGate(project, c.who.threadId).ok) return fail();                          // revoked / released / rebound / corrupt binding: before anything is claimed
    const { who, nr, hash, a } = c; const dupOut = { ok: true, duplicate: true, id: a.id.slice(0, 20), text: DUP_TEXT };
    const L = ledger || defaultLedger(project);
    const rec = L.find(nr.id20); if (!rec) return fail();
    const answered = ANSWERED.has(rec.state);
    if (!answered && !(ELIGIBLE.has(rec.state) && rec.verdict && rec.verdict.wake)) return fail();
    const inner = innerMessage(rec); if (!inner) return fail();
    const { mid, parents, tid, author, text } = inner;
    const prev = pickupReceipt(stateDir, nr.marker);
    // the unfinished claim of THIS turn (receipt linked, delivered entry not yet written) is resumed; any other earlier receipt refuses (first claim wins)
    const resume = prev && prev.duplicate !== true && prev.turnId === who.turnId && prev.threadId === who.threadId && !isDelivered(stateDir, prev.mid);
    if (prev && !resume) return prev.duplicate === true && prev.turnId === who.turnId && prev.threadId === who.threadId ? dupOut : fail();
    const receipt = resume ? prev : { v: 1, marker: nr.marker, threadId: who.threadId, turnId: who.turnId, mid, claimedAt: now() };
    // DEDUPE BEFORE BODY. A duplicate read still records pickup (a body-less receipt) so the per-thread gate is released.
    if (!resume && (isDelivered(stateDir, mid) || answered)) { if (!writeReceipt(stateDir, { ...receipt, duplicate: true })) return fail(); return dupOut; }
    // MISSING / UNREAD PARENT: no body. The read is recorded as a HOLD for this attempt: the nonce stays valid and the gate is released, but a held message is NOT delivered.
    if (!resume) {
      const gap = parentGap(L, stateDir, inner);
      if (gap.missing.length || gap.pending) {
        writeHold(stateDir, { marker: nr.marker, nonceHash: hash, threadId: who.threadId, turnId: who.turnId, at: receipt.claimedAt });
        return gapAnswer(L, inner, gap);
      }
    }
    if (!resume && !writeReceipt(stateDir, receipt)) return fail();                    // FIRST valid claim wins (create-once keyed by marker)
    if (credentials({ stateDir, args, meta }) === null) return fail();                  // a release that landed since the first check wins; nothing is served
    const body = promptFor({ project, rec, text, isReply: rec.verdict?.kind === 'a2a.reply' || !!rec.verdict?.noReply });   // 1. read the full response
    // 2. ALL durable bookkeeping (sessionReadAt stamp, delivered entry) under the per-marker claim lock, so a refused claim's cleanup and an overlapping
    //    same-turn resume never interleave; any failure fails CLOSED (claim undone, no body).
    const ib = new Inbox(inboxRootFor(project)); const lock = `desktop-claim-${nr.marker}`; const own = { ...receipt, mid };
    const undo = (stamped) => { try { ib.withLock(lock, () => {
      dropMid(stateDir, mid, nr.marker, receipt.claimedAt);
      if (stamped) { try { ib.update(rec.id, (r) => { if (r.sessionReadAt === receipt.claimedAt) { delete r.sessionReadAt; r.events = (r.events || []).filter((e) => !(e.stage === 'session_read' && e.t === receipt.claimedAt && e.via === 'codex-desktop')); } return r; }); } catch {} }
      dropReceipt(stateDir, own);
    }); } catch { /* the lock could not be taken: the claim stays (status lists it as claimed, not delivered; the operator releases it) */ } };
    let book;
    try {
      book = ib.withLock(lock, () => {
        const cur = pickupReceipt(stateDir, nr.marker);
        if (!cur || cur.turnId !== receipt.turnId || cur.threadId !== receipt.threadId || cur.claimedAt !== receipt.claimedAt) return { refuse: true };   // undone meanwhile
        if (isDelivered(stateDir, mid)) return { dup: true };                            // an overlapping resume of this turn finalized first
        let stamped = false;
        try { ib.update(rec.id, (r) => { if (!r.sessionReadAt) { stamped = true; r.sessionReadAt = receipt.claimedAt; r.events.push({ t: receipt.claimedAt, stage: 'session_read', via: 'codex-desktop' }); } return r; }); }
        catch { dropReceipt(stateDir, own); return { refuse: true }; }                   // the stamp is the ledger's pickup evidence: never served without it
        if (!writeMid(stateDir, mid, nr.marker, receipt.claimedAt)) return { dup: true, stamped };   // the delivered ledger entry is written LAST
        return { ok: true, stamped };
      });
    } catch { book = { refuse: true }; }
    if (book.refuse) return fail();
    if (book.dup) return dupOut;
    if (finalizeHook) finalizeHook();
    // 3. FINAL owner gate as the LAST step: no I/O between it and the return. A revoke/rebind at any earlier point (also during the lock waits and the durable
    //    writes) wins: nothing is served and our own bookkeeping is undone, so the thread can claim again once it is the active owner again.
    if (!ownerGate(project, who.threadId).ok) { undo(book.stamped); return fail(); }
    return { ok: true, text: body, receipt };
  } catch { return fail({ code: 5 }); }
}

// Reply/ack authorization for Desktop: a desktop nonce and a CLAIM receipt whose thread AND turn are the caller's trusted metadata (answers only from the turn that read it).
// -> { ok:true, project, msgId, threadId, turnId, marker, rec } | the oracle-free refusal.
export function desktopAuthorize({ project, stateDir, args, meta, ledger = null }) {
  const fail = () => ({ ok: false, error: NOPE, code: 2 });
  try {
    const c = credentials({ stateDir, args, meta }); if (!c) return fail();
    const { who, nr } = c; if (!ownerGate(project, who.threadId).ok) return fail();
    const rc = claimReceipt(stateDir, nr.marker, who.threadId); if (!rc || rc.turnId !== who.turnId || rc.duplicate === true) return fail();
    const rec = (ledger || defaultLedger(project)).find(nr.id20); if (!rec || !HEX64.test(rec.id)) return fail();
    return { ok: true, project, msgId: rec.id, threadId: who.threadId, turnId: who.turnId, marker: nr.marker, rec };
  } catch { return fail(); }
}

// a2a_reply / a2a_ack for an authorised Desktop turn: ONE create-once answer file stamped {owner: thread, turn, marker}. A second answer, an answer after the window was closed
// (tombstone) or for a closed message is refused; an identity binding that is not active, or bound to another native owner, refuses like an unknown id.
export function desktopReply(da, text, via = 'reply') {
  const m = new Inbox(inboxRootFor(da.project)).get(da.msgId); if (!m) return { ok: false, error: NOPE, code: 2 };
  if (INBOX_CLOSED.includes(m.state)) return { ok: false, error: `message is closed (state "${m.state}"); the answer window has ended - nothing was recorded; tell the operator`, code: 3 };
  const og = ownerGate(da.project, da.threadId); if (!og.ok) return { ok: false, error: NOPE, code: 2 };
  const isReplyKind = m.verdict?.kind === 'a2a.reply' || m.verdict?.noReply; let t = '';
  if (via === 'ack') { if (!isReplyKind) return { ok: false, error: '`a2a_ack` is only for a peer REPLY; answer a message with `a2a_reply`', code: 2 }; }
  else {
    if (isReplyKind) return { ok: false, error: 'this is a peer REPLY (terminal): use a2a_ack, not a2a_reply - replying to a reply is suppressed', code: 2 };
    t = String(text ?? '').trim(); if (!t) return { ok: false, error: 'empty answer', code: 2 }; if (t.length > MAX_REPLY) t = `${t.slice(0, MAX_REPLY)}\n[truncated]`;
  }
  const f = answerFileOf(da.project, da.msgId); mkdirSync(dirname(f), { recursive: true, mode: 0o700 });
  let r; try { r = createOnceFileEx(f, JSON.stringify({ text: t, repliedAt: iso(), readAt: m.sessionReadAt || null, via, owner: da.threadId, ...(og.epoch != null ? { epoch: og.epoch } : {}), turn: da.turnId, marker: da.marker, harness: 'codex-desktop' })); }
  catch (e) { return { ok: false, error: `the answer could not be recorded (${(e && e.code) || 'error'}); nothing was recorded; tell the operator`, code: 1 }; }
  if (r.created) return { ok: true, id: da.msgId.slice(0, 20), recorded: via, ...(r.durable === false ? { warning: 'recorded; not confirmed durable' } : {}) };
  let j = null; try { j = JSON.parse(readFileSync(f, 'utf-8')); } catch { j = null; }
  return j && j.tombstone === true ? { ok: false, error: 'the answer window for this message has ended (the worker closed it) - your answer was NOT sent; tell the operator', code: 3 }
    : { ok: false, error: 'already answered - a second answer is refused (one reply per message)', code: 4 };
}

// One Desktop tools/call (the MCP server routes here only for a nonce the Desktop adapter issued): a2a_read -> desktopRead; a2a_reply / a2a_ack -> desktopAuthorize + desktopReply.
export function desktopCall({ project, stateDir, name, args, meta }) {
  if (name === 'a2a_read') return desktopRead({ project, stateDir, args, meta });
  if (name !== 'a2a_reply' && name !== 'a2a_ack') return { ok: false, error: 'unknown tool', code: 2 };
  const da = desktopAuthorize({ project, stateDir, args, meta }); if (!da.ok) return da;
  return name === 'a2a_reply' ? desktopReply(da, args.text, 'reply') : desktopReply(da, '', 'ack');
}
