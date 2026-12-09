// a2a-desktop-receipt.mjs — EXPERIMENTAL no-proxy "claim receipt" backend for the Codex Desktop adapter (docs/a2a-codex-desktop.md, observe:'receipt').
//
// With no observation server (Windows without a proxy, or any host where the control socket cannot be dialled) the adapter can only QUEUE a pointer; it can never see
// the thread. Pickup is therefore proven by the model's own authenticated `a2a_read`:
//   issueNonce   the adapter mints a single-use nonce bound to (thread, marker), keeps only its hash on disk, and puts the nonce in the pointer;
//   desktopRead  the MCP read path: caller thread AND turn id come ONLY from trusted runtime metadata (`_meta["x-codex-turn-metadata"]`, written by the harness),
//                never from a tool argument; the nonce is verified server-side; the FIRST valid claim wins and writes a create-once receipt keyed by marker.
// A receipt is evidence of PICKUP only, never of completion. Every refusal says the same thing (no oracle) and returns no body.
// Dedupe is by the signed inner MID in a durable ledger and is consulted BEFORE the body is returned; a message whose causal parents are not yet delivered
// returns a gap (bounded sync request through the existing thread outbox) and stays recoverable. Create-once = tmp file + link(2) (never mkdir).

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { openSync, writeSync, fsyncSync, closeSync, linkSync, unlinkSync, readFileSync, readdirSync, existsSync, mkdirSync, constants as FS } from 'node:fs';
import { join, dirname } from 'node:path';
import { Inbox, inboxRootFor } from './a2a-inbox.mjs';
import { CodexDeliveries, stamp } from './a2a-codex-lib.mjs';
import { buildPrompt } from './a2a-adapters/prompt.mjs';
import { ThreadStore } from './a2a-thread-store.mjs';
import { validateEnvelope, LIMITS, outboxIdFor } from './a2a-thread.mjs';
import { sha256hex } from './a2a-thread-crypto.mjs';

const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
const NOPE = 'no such message for this session';
const HEX_ID = /^[0-9a-f]{12,64}$/i; const NONCE_RE = /^[0-9a-f]{24}$/; const MARKER_RE = /^[0-9a-f]{24}$/; const SAFE_TOKEN = /^[A-Za-z0-9._-]{1,80}$/;
// AFFIRMATIVE eligibility (never a denylist): only a record the worker has already dispatched with a wake verdict may be read; every other state (received, classified, terminal, unknown) is refused.
const ELIGIBLE = new Set(['queued', 'leased', 'dispatched', 'started']);
const DELIVERED_PARENT = new Set(['started', 'finished', 'reply_queued', 'replied', 'ambiguous', 'needs_approval', 'context_only']);   // dispatched is decided separately (desktop pointer unclaimed => pending)
const OPAQUE_PARENT = new Set(['skipped', 'denied', 'quarantined', 'review', 'loop_suppressed']);   // never blocks a child (same as the thread service gate)
const ANSWERED = new Set(['finished', 'reply_queued', 'replied']);
const DUP_TEXT = 'duplicate: this message was already delivered; nothing to do (no body, no new reply)';

const nonceFile = (dir, hash) => join(dir, `cdx-nonce-${hash.slice(0, 32)}.json`);
const receiptFile = (dir, marker) => join(dir, `cdx-receipt-${marker}.json`);
const midFile = (dir, mid) => join(dir, `cdx-mid-${mid}.json`);
const holdFile = (dir, marker) => join(dir, `cdx-held-${marker}.json`);
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf-8')); } catch { return null; } };

// Create-once with content: the file appears complete or not at all (a crash leaves only an unlinked tmp). Returns false when it already exists.
// Directory fsync is MANDATORY (a receipt/dedupe entry must survive power loss before the body is returned); only Windows, which cannot open a directory, skips it.
export const _io = { syncDir(dir) { if (process.platform === 'win32') return; const d = openSync(dir, 'r'); try { fsyncSync(d); } finally { closeSync(d); } } };
export function createOnce(path, content) {
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  const fd = openSync(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600);
  try { writeSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
  try { linkSync(tmp, path); } catch (e) { if (e.code === 'EEXIST') return false; throw e; } finally { try { unlinkSync(tmp); } catch {} }
  _io.syncDir(dirname(path));
  return true;
}

// Adapter side. Replaces a previous nonce of the same marker (only called before a fresh send); only the hash is stored.
export function issueNonce(stateDir, { marker, threadId, id20, prevHash = null }) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const nonce = randomBytes(12).toString('hex'); const hash = sha(nonce);
  if (prevHash) revokeNonce(stateDir, prevHash);
  createOnce(nonceFile(stateDir, hash), JSON.stringify({ v: 1, hash, marker, threadId, id20, issuedAt: new Date().toISOString() }));
  return { nonce, hash };
}
// Invalidate a nonce (operator release / replacement): after this no read can verify it. Only ENOENT is ignored.
export function revokeNonce(stateDir, hash) {
  try { unlinkSync(nonceFile(stateDir, hash)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  _io.syncDir(stateDir);
}
export const isDesktopNonce = (stateDir, nonce) => typeof nonce === 'string' && NONCE_RE.test(nonce) && !!stateDir && existsSync(nonceFile(stateDir, sha(nonce)));
// A read that was held (gap / pending parent): authenticated pickup of the POINTER, not a claim of the body. It releases the per-thread serial gate only.
export const heldReceipt = (stateDir, marker) => (MARKER_RE.test(String(marker)) ? readJson(holdFile(stateDir, marker)) : null);
// An unclaimed, un-held adapter record for this delivery id (the pointer is queued but nobody has read it).
function unclaimedPointer(stateDir, id) {
  try { for (const n of readdirSync(stateDir)) { const m = /^cdx-([0-9a-f]{24})\.json$/.exec(n); if (!m) continue; const r = readJson(join(stateDir, n)); if (r && r.dref === id && ['intent', 'accepted', 'ambiguous'].includes(r.state) && !claimReceipt(stateDir, m[1]) && !heldReceipt(stateDir, m[1])) return true; } } catch {}
  return false;
}
// The confirmed claim receipt of a marker, or null. `threadId` must match (a receipt for another thread proves nothing).
export function claimReceipt(stateDir, marker, threadId = null) {
  if (!stateDir || !MARKER_RE.test(String(marker))) return null;
  const r = readJson(receiptFile(stateDir, marker));
  return r && r.v === 1 && r.marker === marker && typeof r.turnId === 'string' && (!threadId || r.threadId === threadId) ? r : null;
}
export function receiptByTurn(stateDir, threadId, turnId) {
  try { for (const n of readdirSync(stateDir)) if (/^cdx-receipt-[0-9a-f]{24}\.json$/.test(n)) { const r = readJson(join(stateDir, n)); if (r && r.threadId === threadId && r.turnId === turnId) return r; } } catch {}
  return null;
}

// Trusted caller identity: ONLY the harness-written MCP `_meta`. Anything else (args, env) is ignored.
export function turnIdentity(meta) {
  const tm = meta && typeof meta === 'object' ? meta['x-codex-turn-metadata'] : null;
  if (!tm || typeof tm !== 'object' || typeof tm.thread_id !== 'string' || typeof tm.turn_id !== 'string') return null;
  if (!SAFE_TOKEN.test(tm.thread_id) || !SAFE_TOKEN.test(tm.turn_id)) return null;
  return { threadId: tm.thread_id.toLowerCase(), turnId: tm.turn_id };
}

function defaultLedger(project) {
  const root = inboxRootFor(project); const ib = new Inbox(root, { create: false }); let ts = null; const store = () => (ts ||= new ThreadStore(root));
  return {
    authorsOf(tid, author) { const out = new Set([author]); try { for (const m of store().listMessages(tid)) out.add(m.msg.author); } catch {} return [...out].filter(Boolean); },
    find(id) { const hits = []; try { for (const n of readdirSync(ib.dirs.inbox)) if (n.endsWith('.json') && n.startsWith(id.toLowerCase())) hits.push(n.slice(0, -5)); } catch {} return hits.length === 1 ? ib.get(hits[0]) : null; },
    parentState(tid, mid, stateDir, authors = []) {
      if (existsSync(midFile(stateDir, mid))) return 'delivered';
      let r = null; try { r = ib.get(mid); } catch {}
      if (!r) for (const a of authors) {   // a parent delivered through another route lives under its relay event id: follow the envelope alias (same lookup as the thread service)
        if (!a) continue;
        try { const al = JSON.parse(readFileSync(join(ib.dirs.aliases, `${sha256hex(`env|${a}|${mid}`)}.json`), 'utf-8')); if (al && al.id) { r = ib.get(al.id); if (r) break; } } catch {}
      }
      if (r) {
        if (OPAQUE_PARENT.has(r.state)) return 'delivered';
        if (r.state === 'dispatched') return unclaimedPointer(stateDir, r.id) ? 'pending' : 'delivered';   // handed to a harness; a Desktop pointer nobody read is not delivered
        if (DELIVERED_PARENT.has(r.state)) return 'delivered';
        if (r.state === 'failed') return r.stages && r.stages.dispatched ? 'delivered' : 'pending';
      }
      try { if (store().hasMessage(tid, mid)) return 'pending'; } catch {}
      return r ? 'pending' : 'missing';
    },
    queueSync(tid, to, want, rid) {
      return ib.outboxPut({ id: outboxIdFor(rid, to), kind: 'thread-ctl', to, convId: tid, msgId: rid, body: JSON.stringify({ a2a: 1, kind: 'a2a.thread.sync', rid, tid, heads: [], want }) });
    },
  };
}

const HEX64 = /^[0-9a-f]{64}$/;
const hexLabel = (v) => `peer ${String(v || '').replace(/[^0-9a-f]/gi, '').slice(0, 8) || 'unknown'}`;
// The text a Desktop session sees: the same UNTRUSTED framing as every other harness, plus how to answer through the MCP tools.
function framed({ rec, text, isReply }) {
  const id = rec.id.slice(0, 20);
  const replyHow = { reply: `call the a2a MCP tool a2a_reply with {"id":"${id}","nonce":"<the nonce from the pointer that woke you>","text":"<your answer, plain text>"} (one answer only)`, ack: `call the a2a MCP tool a2a_ack with {"id":"${id}","nonce":"<the nonce from the pointer>"}` };
  return buildPrompt({ msgId: rec.id, kind: isReply ? 'a2a.reply' : 'a2a.message', peerLabel: hexLabel(rec.from), convId: rec.convId || '', body: JSON.stringify({ text }), capabilities: Array.isArray(rec.verdict?.capabilities) ? rec.verdict.capabilities : [], inReplyTo: rec.verdict?.inReplyTo || '', replyHow });
}

// The Desktop a2a_read. Returns {ok:true,text,receipt} | {ok:true,duplicate:true} (no body) | {ok:false,error,...} (never a body).
export function desktopRead({ project, stateDir, args, meta, ledger = null, now = () => new Date().toISOString() }) {
  const fail = (extra = {}) => ({ ok: false, error: NOPE, code: 2, ...extra });
  try {
    const who = turnIdentity(meta); if (!who) return fail();
    const a = args && typeof args === 'object' ? args : {};
    if (typeof a.id !== 'string' || !HEX_ID.test(a.id) || typeof a.nonce !== 'string' || !NONCE_RE.test(a.nonce)) return fail();
    const hash = sha(a.nonce); const nr = readJson(nonceFile(stateDir, hash));
    if (!nr || nr.v !== 1 || typeof nr.hash !== 'string' || !MARKER_RE.test(nr.marker || '')) return fail();
    const x = Buffer.from(hash); const y = Buffer.from(nr.hash); if (x.length !== y.length || !timingSafeEqual(x, y)) return fail();
    if (nr.threadId !== who.threadId || !String(nr.id20 || '').startsWith(a.id.toLowerCase().slice(0, 20))) return fail();
    const dupOut = { ok: true, duplicate: true, id: a.id.slice(0, 20), text: DUP_TEXT };
    const prev = claimReceipt(stateDir, nr.marker);
    if (prev) return prev.duplicate === true && prev.turnId === who.turnId && prev.threadId === who.threadId ? dupOut : fail();   // second claim: refused (a repeated duplicate read by the same turn stays a duplicate)
    const L = ledger || defaultLedger(project);
    const rec = L.find(nr.id20); if (!rec) return fail();
    const answered = ANSWERED.has(rec.state);
    if (!answered && !(ELIGIBLE.has(rec.state) && rec.verdict && rec.verdict.wake)) return fail();   // affirmative: dispatched-with-wake only
    // the signed inner message: MID + causal parents. A non-thread message is keyed by its ledger id.
    let mid = rec.id; let parents = []; let tid = null; let author = null; let text = typeof rec.body === 'string' ? rec.body : '';
    let o = null; try { o = JSON.parse(text); } catch {}   // same decision as the thread service: a body that CLAIMS a thread must validate; control kinds never reach a model
    if (o && typeof o === 'object' && (o.kind === 'a2a.thread.sync' || o.kind === 'a2a.thread.batch')) return fail();
    if (o && typeof o === 'object' && !Array.isArray(o) && Object.prototype.hasOwnProperty.call(o, 'thread')) {
      const v = validateEnvelope(text, { transportSender: rec.from }); if (!v.ok) return fail();
      mid = v.msg.mid; parents = v.msg.parents; tid = v.msg.tid; author = v.msg.author; text = v.msg.text;
    }
    const receipt = { v: 1, marker: nr.marker, threadId: who.threadId, turnId: who.turnId, mid, claimedAt: now() };
    // DEDUPE BEFORE BODY (durable, survives restart). A duplicate read still records pickup (a body-less receipt) so the per-thread serial gate is released.
    if (existsSync(midFile(stateDir, mid)) || answered) {
      if (!createOnce(receiptFile(stateDir, nr.marker), JSON.stringify({ ...receipt, duplicate: true }))) return fail();
      return dupOut;
    }
    // MISSING PARENT: no body; bounded sync to the author; the item stays recoverable and a later read succeeds once the parent is delivered.
    // The read is recorded as a HOLD (pointer picked up, body not claimed): the nonce stays valid, and the thread's serial gate is released so the parent can be queued behind it.
    const missing = []; let pending = false; const authors = parents.length && L.authorsOf ? L.authorsOf(tid, author) : [author];
    for (const p of parents) { const s = L.parentState(tid, p, stateDir, authors); if (s === 'missing') missing.push(p); else if (s === 'pending') pending = true; }
    if (missing.length || pending) {
      createOnce(holdFile(stateDir, nr.marker), JSON.stringify({ v: 1, marker: nr.marker, threadId: who.threadId, turnId: who.turnId, at: receipt.claimedAt }));
      if (!missing.length) return { ok: false, gap: true, pending_parent: true, missing: [], error: 'not ready: an earlier message this one depends on is not delivered yet; read again later', code: 3 };
      const want = [...new Set(missing)].sort().slice(0, LIMITS.MAX_WANT); const rid = sha256hex(`${tid}|${author}|${want.join(',')}`).slice(0, 16);
      let queued = false; try { queued = L.queueSync(tid, author, want, rid)?.status === 'new'; } catch {}
      return { ok: false, gap: true, missing: want, sync_requested: true, sync_new: queued, error: 'not ready: an earlier message this one depends on has not arrived yet; a sync was requested; read again later', code: 3 };
    }
    // the nonce may have been revoked (operator release) since it was checked
    if (!existsSync(nonceFile(stateDir, hash))) return fail();
    // FIRST valid claim wins (create-once keyed by marker); exactly one racer gets the body
    if (!createOnce(receiptFile(stateDir, nr.marker), JSON.stringify(receipt))) return fail();
    if (!createOnce(midFile(stateDir, mid), JSON.stringify({ v: 1, mid, marker: nr.marker, at: receipt.claimedAt }))) return dupOut;
    // the answer path: a delivery record in the standard store, bound to THIS read turn, so a2a_reply / a2a_ack can use the shared answer machinery
    if (HEX64.test(rec.id)) {
      const cd = new CodexDeliveries(inboxRootFor(project)); const put = cd.ensure({ msgId: rec.id, threadId: who.threadId, project });
      if (put.rec.threadId !== who.threadId) throw new Error('delivery bound to another thread');
      cd.update(rec.id, (r) => { r.nonceHash = hash; r.nonce = null; r.state = 'started'; r.readTurnId = who.turnId; r.readAt = receipt.claimedAt; r.turnId = who.turnId; r.desktopMarker = nr.marker; return stamp(r, 'desktop_claim'); });
    }
    return { ok: true, text: framed({ rec, text, isReply: rec.verdict?.kind === 'a2a.reply' || !!rec.verdict?.noReply }), receipt };
  } catch { return fail({ code: 5 }); }
}

// Reply/ack authorization for Desktop: the nonce is a desktop nonce, a CLAIM receipt exists whose thread AND turn are the caller's trusted metadata
// (answers only from the turn that read it), and the shared delivery record carries the same nonce hash. Returns the `auth` object replyMessage expects.
export function desktopAuthorize({ project, stateDir, args, meta, ledger = null }) {
  const fail = () => ({ ok: false, error: NOPE, code: 2 });
  try {
    const who = turnIdentity(meta); if (!who) return fail();
    const a = args && typeof args === 'object' ? args : {};
    if (typeof a.id !== 'string' || !HEX_ID.test(a.id) || typeof a.nonce !== 'string' || !NONCE_RE.test(a.nonce)) return fail();
    const hash = sha(a.nonce); const nr = readJson(nonceFile(stateDir, hash));
    if (!nr || nr.v !== 1 || nr.hash !== hash || !MARKER_RE.test(nr.marker || '') || nr.threadId !== who.threadId || !String(nr.id20 || '').startsWith(a.id.toLowerCase().slice(0, 20))) return fail();
    const rc = claimReceipt(stateDir, nr.marker, who.threadId); if (!rc || rc.duplicate === true || rc.turnId !== who.turnId) return fail();
    const rec = (ledger || defaultLedger(project)).find(nr.id20); if (!rec || !HEX64.test(rec.id)) return fail();
    const cd = new CodexDeliveries(inboxRootFor(project)); const cur = cd.get(rec.id);
    if (!cur || cur.nonceHash !== hash || cur.threadId !== who.threadId) return fail();
    if (!cur.readTurnId) cd.update(rec.id, (r) => { if (!r.readTurnId && r.nonceHash === hash) { r.readTurnId = rc.turnId; r.state = 'started'; } return r; });   // crash between the receipt and the delivery record
    return { ok: true, cd, rec: cd.get(rec.id), msgId: rec.id, entry: { threadId: who.threadId }, turnId: who.turnId, project };
  } catch { return fail(); }
}
