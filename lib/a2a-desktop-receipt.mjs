// a2a-desktop-receipt.mjs — EXPERIMENTAL no-proxy "claim receipt" read path for the Codex Desktop adapter (docs/a2a-codex-desktop.md, observe:'receipt').
//
// With no observation server the adapter can only QUEUE a pointer. Pickup is proven by the model's own authenticated `a2a_read`:
//   issueNonce     (a2a-desktop-state.mjs) the adapter mints a single-use nonce bound to (thread, marker) and puts it in the pointer;
//   desktopRead    the caller thread AND turn id come ONLY from the harness-written `_meta["x-codex-turn-metadata"]`, never from a tool argument; the nonce is verified
//                  server-side; the FIRST valid claim wins (create-once receipt keyed by marker);
//   desktopAuthorize  the same credentials authorise `a2a_reply` / `a2a_ack`, only from the turn that holds the claim.
// A receipt is evidence of PICKUP only, never of completion. Every refusal says the same thing (no oracle) and returns no body.
// Order of a read: refusals -> eligibility (affirmative) -> dedupe BEFORE body -> causal parents (gap/hold) -> bind the delivery record -> claim receipt -> readTurnId -> delivered
// ledger entry LAST. A failure after the receipt is linked is recoverable: the same turn reading again resumes the unfinished claim; a receipt without its ledger entry is not delivery.

import { timingSafeEqual } from 'node:crypto';
import { inboxRootFor } from './a2a-inbox.mjs';
import { CodexDeliveries, stamp } from './a2a-codex-lib.mjs';
import { buildPrompt } from './a2a-adapters/prompt.mjs';
import { validateEnvelope, LIMITS } from './a2a-thread.mjs';
import { sha256hex } from './a2a-thread-crypto.mjs';
import { defaultLedger } from './a2a-desktop-ledger.mjs';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha, HEX_ID, NONCE_RE, readNonce, readRec, pickupReceipt, claimReceipt, writeHold, writeReceipt, writeMid, isDelivered } from './a2a-desktop-state.mjs';

const NOPE = 'no such message for this session';
const HEX64 = /^[0-9a-f]{64}$/; const SAFE_TOKEN = /^[A-Za-z0-9._-]{1,80}$/;
const DUP_TEXT = 'duplicate: this message was already delivered; nothing to do (no body, no new reply)';
// AFFIRMATIVE eligibility (never a denylist): only a record the worker has already dispatched with a wake verdict may be read; any other state is refused.
const ELIGIBLE = new Set(['queued', 'leased', 'dispatched', 'started']);
const ANSWERED = new Set(['finished', 'reply_queued', 'replied']);
// A delivery record created by this backend carries this prefix on its nonce hash: the legacy Codex authorizer (a2a-codex-lib authorizeCall) can never match it, before or after revocation.
export const DESKTOP_HASH = (hash) => `desktop:${hash}`;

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
function promptFor({ project, rec, text, isReply }) {
  try { const pf = join(inboxRootFor(project), 'session-prompts', `${rec.id}.txt`); if (existsSync(pf)) return readFileSync(pf, 'utf-8'); } catch {}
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

// Bind the delivery record the reply path uses, BEFORE the claim (a failure here burns nothing). Its nonce hash carries the desktop prefix. A record created by another harness
// (no desktopMarker) is never reused, and one bound to another marker is never taken over.
function bindDelivery({ project, rec, who, nr, hash }) {
  const cd = new CodexDeliveries(inboxRootFor(project)); const cur = cd.get(rec.id);
  const foreign = cur
    ? cur.desktopMarker !== nr.marker || cur.threadId !== who.threadId
    : !cd.ensure({ msgId: rec.id, threadId: who.threadId, project }).created;
  if (foreign) throw new Error('delivery record belongs to another harness or marker');
  cd.update(rec.id, (r) => { r.nonce = null; r.nonceHash = DESKTOP_HASH(hash); r.desktopMarker = nr.marker; return r; });
  return cd;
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
    const cd = HEX64.test(rec.id) ? bindDelivery({ project, rec, who, nr, hash }) : null;
    if (!resume && !writeReceipt(stateDir, receipt)) return fail();                    // FIRST valid claim wins (create-once keyed by marker)
    if (credentials({ stateDir, args, meta }) === null) return fail();                  // a release that landed since the first check wins; nothing is served
    if (cd) cd.update(rec.id, (r) => { r.state = 'started'; r.readTurnId = who.turnId; r.readAt = receipt.claimedAt; r.turnId = who.turnId; return stamp(r, 'desktop_claim'); });
    if (!writeMid(stateDir, mid, nr.marker, receipt.claimedAt)) return dupOut;           // the delivered ledger entry is written LAST
    return { ok: true, text: promptFor({ project, rec, text, isReply: rec.verdict?.kind === 'a2a.reply' || !!rec.verdict?.noReply }), receipt };
  } catch { return fail({ code: 5 }); }
}

// Reply/ack authorization for Desktop: a desktop nonce, a CLAIM receipt whose thread AND turn are the caller's trusted metadata (answers only from the turn that read it), and the
// delivery record bound to the same nonce hash. Returns the `auth` object replyMessage expects.
export function desktopAuthorize({ project, stateDir, args, meta, ledger = null }) {
  const fail = () => ({ ok: false, error: NOPE, code: 2 });
  try {
    const c = credentials({ stateDir, args, meta }); if (!c) return fail();
    const { who, nr, hash } = c; const rc = claimReceipt(stateDir, nr.marker, who.threadId); if (!rc || rc.turnId !== who.turnId) return fail();
    const rec = (ledger || defaultLedger(project)).find(nr.id20); if (!rec || !HEX64.test(rec.id)) return fail();
    const cd = new CodexDeliveries(inboxRootFor(project)); const cur = cd.get(rec.id);
    if (!cur || cur.nonceHash !== DESKTOP_HASH(hash) || cur.threadId !== who.threadId || cur.desktopMarker !== nr.marker) return fail();
    return { ok: true, cd, rec: cd.get(rec.id), msgId: rec.id, entry: { threadId: who.threadId }, turnId: who.turnId, project };
  } catch { return fail(); }
}
