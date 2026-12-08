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
import { ThreadStore } from './a2a-thread-store.mjs';
import { validateEnvelope, LIMITS, outboxIdFor } from './a2a-thread.mjs';
import { sha256hex } from './a2a-thread-crypto.mjs';

const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
const NOPE = 'no such message for this session';
const HEX_ID = /^[0-9a-f]{12,64}$/i; const NONCE_RE = /^[0-9a-f]{24}$/; const MARKER_RE = /^[0-9a-f]{24}$/; const SAFE_TOKEN = /^[A-Za-z0-9._-]{1,80}$/;
const CLOSED = new Set(['skipped', 'denied', 'review', 'quarantined', 'failed', 'ambiguous', 'needs_approval', 'loop_suppressed', 'context_only']);
const ANSWERED = new Set(['finished', 'reply_queued', 'replied']);
const DUP_TEXT = 'duplicate: this message was already delivered; nothing to do (no body, no new reply)';

const nonceFile = (dir, hash) => join(dir, `cdx-nonce-${hash.slice(0, 32)}.json`);
const receiptFile = (dir, marker) => join(dir, `cdx-receipt-${marker}.json`);
const midFile = (dir, mid) => join(dir, `cdx-mid-${mid}.json`);
const readJson = (p) => { try { return JSON.parse(readFileSync(p, 'utf-8')); } catch { return null; } };

// Create-once with content: the file appears complete or not at all (a crash leaves only an unlinked tmp). Returns false when it already exists.
export function createOnce(path, content) {
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  const fd = openSync(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600);
  try { writeSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
  try { linkSync(tmp, path); } catch (e) { if (e.code === 'EEXIST') return false; throw e; } finally { try { unlinkSync(tmp); } catch {} }
  try { const d = openSync(dirname(path), 'r'); try { fsyncSync(d); } finally { closeSync(d); } } catch {}
  return true;
}

// Adapter side. Replaces a previous nonce of the same marker (only called before a fresh send); only the hash is stored.
export function issueNonce(stateDir, { marker, threadId, id20, prevHash = null }) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const nonce = randomBytes(12).toString('hex'); const hash = sha(nonce);
  if (prevHash) try { unlinkSync(nonceFile(stateDir, prevHash)); } catch {}
  createOnce(nonceFile(stateDir, hash), JSON.stringify({ v: 1, hash, marker, threadId, id20, issuedAt: new Date().toISOString() }));
  return { nonce, hash };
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
    find(id) { const hits = []; try { for (const n of readdirSync(ib.dirs.inbox)) if (n.endsWith('.json') && n.startsWith(id.toLowerCase())) hits.push(n.slice(0, -5)); } catch {} return hits.length === 1 ? ib.get(hits[0]) : null; },
    parentState(tid, mid, stateDir) {
      if (existsSync(midFile(stateDir, mid))) return 'delivered';
      let r = null; try { r = ib.get(mid); } catch {}
      if (r && (ANSWERED.has(r.state) || r.state === 'started' || r.state === 'dispatched')) return 'delivered';
      try { if (store().hasMessage(tid, mid)) return 'pending'; } catch {}
      return r ? 'pending' : 'missing';
    },
    queueSync(tid, to, want, rid) {
      return ib.outboxPut({ id: outboxIdFor(rid, to), kind: 'thread-ctl', to, convId: tid, msgId: rid, body: JSON.stringify({ a2a: 1, kind: 'a2a.thread.sync', rid, tid, heads: [], want }) });
    },
  };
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
    if (claimReceipt(stateDir, nr.marker)) return fail();                 // second claim: refused
    const L = ledger || defaultLedger(project);
    const rec = L.find(nr.id20); if (!rec || CLOSED.has(rec.state)) return fail();
    // the signed inner message: MID + causal parents. A non-thread message is keyed by its ledger id.
    let mid = rec.id; let parents = []; let tid = null; let author = null; let text = typeof rec.body === 'string' ? rec.body : '';
    let o = null; try { o = JSON.parse(text); } catch {}   // same decision as the thread service: a body that CLAIMS a thread must validate; control kinds never reach a model
    if (o && typeof o === 'object' && (o.kind === 'a2a.thread.sync' || o.kind === 'a2a.thread.batch')) return fail();
    if (o && typeof o === 'object' && !Array.isArray(o) && Object.prototype.hasOwnProperty.call(o, 'thread')) {
      const v = validateEnvelope(text, { transportSender: rec.from }); if (!v.ok) return fail();
      mid = v.msg.mid; parents = v.msg.parents; tid = v.msg.tid; author = v.msg.author; text = v.msg.text;
    }
    // DEDUPE BEFORE BODY (durable, survives restart)
    if (existsSync(midFile(stateDir, mid)) || ANSWERED.has(rec.state)) return { ok: true, duplicate: true, id: a.id.slice(0, 20), text: DUP_TEXT };
    // MISSING PARENT: no body; bounded sync to the author; the item stays recoverable and a later read succeeds once the parent is delivered
    const missing = []; let pending = false;
    for (const p of parents) { const s = L.parentState(tid, p, stateDir); if (s === 'missing') missing.push(p); else if (s === 'pending') pending = true; }
    if (missing.length) {
      const want = [...new Set(missing)].sort().slice(0, LIMITS.MAX_WANT); const rid = sha256hex(`${tid}|${author}|${want.join(',')}`).slice(0, 16);
      let queued = false; try { queued = L.queueSync(tid, author, want, rid)?.status === 'new'; } catch {}
      return { ok: false, gap: true, missing: want, sync_requested: true, sync_new: queued, error: 'not ready: an earlier message this one depends on has not arrived yet; a sync was requested; read again later', code: 3 };
    }
    if (pending) return { ok: false, gap: true, pending_parent: true, missing: [], error: 'not ready: an earlier message this one depends on is not delivered yet; read again later', code: 3 };
    // FIRST valid claim wins (create-once keyed by marker); exactly one racer gets the body
    const receipt = { v: 1, marker: nr.marker, threadId: who.threadId, turnId: who.turnId, mid, claimedAt: now() };
    if (!createOnce(receiptFile(stateDir, nr.marker), JSON.stringify(receipt))) return fail();
    if (!createOnce(midFile(stateDir, mid), JSON.stringify({ v: 1, mid, marker: nr.marker, at: receipt.claimedAt }))) return { ok: true, duplicate: true, id: a.id.slice(0, 20), text: DUP_TEXT };
    return { ok: true, text, receipt };
  } catch { return fail({ code: 5 }); }
}
