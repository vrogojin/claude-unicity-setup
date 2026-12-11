// a2a-desktop-state.mjs — the durable files of the Codex Desktop claim-receipt backend (docs/codex-desktop-experimental.md), all under the adapter's stateDir:
//   cdx-<marker>.json         the adapter's delivery record (written by the adapter; read here STRICTLY: missing / ok / corrupt are different answers)
//   cdx-nonce-<hash>.json     single-use nonce bound to (thread, marker); only the hash of the nonce is stored
//   cdx-receipt-<marker>.json first valid claim of a marker (create-once). `duplicate:true` = a body-less pickup record for an already-delivered message
//   cdx-held-<hash>.json      a read that was NOT served (parent gap), keyed by the nonce hash of the attempt (a replaced nonce never inherits it): releases the per-thread gate only
//   cdx-mid-<mid>.json        the delivered-message ledger keyed by the signed inner MID: written LAST, so "delivered" is exactly "this file exists"
// Every scan that decides "is anything in flight / unread" goes through scanRecords and FAILS CLOSED (an unreadable directory or a corrupt record is an answer, never silence).
// Publication is create-once through the canonical durable primitive (a2a-bridge-lib createOnceFileEx); a publication whose directory fsync failed is an error here.

import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createOnceFileEx } from './a2a-bridge-lib.mjs';
import { fsyncDir } from './a2a-inbox.mjs';

export const sha = (s) => createHash('sha256').update(String(s)).digest('hex');
export const HEX_ID = /^[0-9a-f]{12,64}$/i; export const NONCE_RE = /^[0-9a-f]{24}$/; export const MARKER_RE = /^[0-9a-f]{24}$/;
const REC_RE = /^cdx-([0-9a-f]{24})\.json$/;
export const REC_STATES = new Set(['intent', 'accepted', 'ambiguous', 'rejected', 'retracted', 'released']);
export const IN_FLIGHT = new Set(['intent', 'accepted', 'ambiguous']);

export const nonceFile = (dir, hash) => join(dir, `cdx-nonce-${hash.slice(0, 32)}.json`);
export const receiptFile = (dir, marker) => join(dir, `cdx-receipt-${marker}.json`);
export const midFile = (dir, mid) => join(dir, `cdx-mid-${mid}.json`);
export const holdFile = (dir, nonceHash) => join(dir, `cdx-held-${nonceHash.slice(0, 32)}.json`);
const recFile = (dir, marker) => join(dir, `cdx-${marker}.json`);

// -> { kind:'missing' } | { kind:'corrupt' } | { kind:'ok', value }. `valid` (optional) judges the shape; a parse error, an I/O error other than ENOENT or a bad shape is `corrupt`.
export function readJsonStrict(path, valid = null) {
  let text; try { text = readFileSync(path, 'utf-8'); } catch (e) { return { kind: e.code === 'ENOENT' ? 'missing' : 'corrupt' }; }
  let value; try { value = JSON.parse(text); } catch { return { kind: 'corrupt' }; }
  return !value || typeof value !== 'object' || Array.isArray(value) || (valid && !valid(value)) ? { kind: 'corrupt' } : { kind: 'ok', value };
}
const readLoose = (path) => { const r = readJsonStrict(path); return r.kind === 'ok' ? r.value : null; };
const validRec = (r) => REC_STATES.has(r.state);
export function readRec(dir, marker) { const r = readJsonStrict(recFile(dir, marker), validRec); return r.kind === 'ok' ? { kind: 'ok', rec: r.value } : r; }

// THE shared fail-closed scan of the adapter's delivery records. -> { ok:false } (directory unreadable) | { ok:true, entries:[{ marker, rec }] } where rec is null for a corrupt or
// invalid-shaped record. Callers must treat `ok:false` and `rec:null` as "cannot rule out an in-flight delivery".
export function scanRecords(dir) {
  let names; try { names = readdirSync(dir); } catch { return { ok: false }; }
  const entries = [];
  for (const n of names) { const m = REC_RE.exec(n); if (m) { const r = readRec(dir, m[1]); entries.push({ marker: m[1], rec: r.kind === 'ok' ? r.rec : null }); } }
  return { ok: true, entries };
}

// Create-once with the durability check kept: false when the name is taken; throws when the file could not be made durable (the directory fsync failed).
export function publish(path, content) {
  const r = createOnceFileEx(path, content);
  if (r.created && !r.durable) throw new Error(`${r.warning || 'publication not durable'}: ${path}`);
  return r.created;
}
const publishJson = (path, obj) => publish(path, JSON.stringify(obj));

// ---- nonces ----
// Adapter side. Only the hash is stored. `prevHash` (the nonce this attempt replaces) is revoked first.
export function issueNonce(dir, { marker, threadId, id20, prevHash = null }) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (prevHash) revokeNonce(dir, prevHash);
  const nonce = randomBytes(12).toString('hex'); const hash = sha(nonce);
  publishJson(nonceFile(dir, hash), { v: 1, hash, marker, threadId, id20, issuedAt: new Date().toISOString() });
  return { nonce, hash };
}
// Idempotent; only ENOENT is ignored, and the directory entry removal is made durable.
export function revokeNonce(dir, hash) {
  try { unlinkSync(nonceFile(dir, hash)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  fsyncDir(dir);
}
export const isDesktopNonce = (dir, nonce) => typeof nonce === 'string' && NONCE_RE.test(nonce) && !!dir && readJsonStrict(nonceFile(dir, sha(nonce))).kind !== 'missing';
const validNonce = (v) => v.v === 1 && typeof v.hash === 'string' && MARKER_RE.test(v.marker || '');
export const readNonce = (dir, nonce) => { const r = readJsonStrict(nonceFile(dir, sha(nonce)), validNonce); return r.kind === 'ok' ? r.value : null; };

// ---- receipts, holds, delivered ledger ----
// Any pickup record of the marker (claim or duplicate): releases the per-thread gate.
export const pickupReceipt = (dir, marker, threadId = null) => {
  if (!dir || !MARKER_RE.test(String(marker))) return null;
  const r = readLoose(receiptFile(dir, marker));
  return r && r.v === 1 && r.marker === marker && typeof r.turnId === 'string' && (!threadId || r.threadId === threadId) ? r : null;
};
// A CLAIM: a receipt whose message was delivered (the delivered-ledger entry names THIS marker; a duplicate receipt never matches). Evidence of pickup only, never of completion.
export const claimReceipt = (dir, marker, threadId = null) => {
  const r = pickupReceipt(dir, marker, threadId);
  if (!r) return null;
  const d = readLoose(midFile(dir, r.mid)); return d && d.marker === marker ? r : null;
};
export function receiptByTurn(dir, threadId, turnId) {
  let names; try { names = readdirSync(dir); } catch { return null; }
  for (const n of names) { const m = /^cdx-receipt-([0-9a-f]{24})\.json$/.exec(n); if (m) { const r = claimReceipt(dir, m[1], threadId); if (r && r.turnId === turnId) return r; } }
  return null;
}
// Did THIS (thread, turn) touch a pointer at all: a claim, a body-less duplicate pickup or a held (parent-gap) read? Used by the proactive send to refuse a turn that is
// answering a peer message. FAIL CLOSED: an unreadable directory or a record that cannot be parsed counts as touched.
export function turnTouched(dir, threadId, turnId) {
  let names; try { names = readdirSync(dir); } catch { return true; }
  for (const n of names) {
    if (!/^cdx-(?:receipt-[0-9a-f]{24}|held-[0-9a-f]{32})\.json$/.test(n)) continue;
    const r = readJsonStrict(join(dir, n)); if (r.kind !== 'ok') return true;
    if (r.value.threadId === threadId && r.value.turnId === turnId) return true;
  }
  return false;
}
// Is a pointer still waiting to be READ in this state dir (submitting, unclaimed, ambiguous or unreadable; a read of any kind, even a duplicate, ends the wait)? The turn that is running now may be the one the adapter started for it,
// and nothing identifies an adapter-started turn that has not called a2a_read yet. FAIL CLOSED (unreadable directory or record = yes).
export function outstandingPointer(dir) {
  const sc = scanRecords(dir); if (!sc.ok) return true;
  return sc.entries.some((e) => !e.rec || (IN_FLIGHT.has(e.rec.state) && !pickupReceipt(dir, e.marker)));
}
// A hold counts only for the attempt (nonce hash) it was written for.
export const heldFor = (dir, nonceHash) => { const h = nonceHash ? readLoose(holdFile(dir, nonceHash)) : null; return h && h.nonceHash === nonceHash ? h : null; };
export const writeHold = (dir, h) => publishJson(holdFile(dir, h.nonceHash), { v: 1, ...h });
export const writeReceipt = (dir, r) => publishJson(receiptFile(dir, r.marker), r);
// Undo a claim that was refused before any body left (final owner gate). Called under the per-marker claim lock. Only OUR receipt (same thread, turn and claim
// time) is removed, and never while a delivered entry for its marker exists (a finalized claim is never undone), so the pointer can be claimed again.
export function dropReceipt(dir, r) {
  const f = receiptFile(dir, r.marker); const cur = readLoose(f);
  if (!cur || cur.threadId !== r.threadId || cur.turnId !== r.turnId || cur.claimedAt !== r.claimedAt || cur.duplicate === true) return false;
  const d = r.mid ? readLoose(midFile(dir, r.mid)) : null; if (d && d.marker === r.marker) return false;
  try { unlinkSync(f); fsyncDir(dir); return true; } catch { return false; }
}
export const writeMid = (dir, mid, marker, at) => publishJson(midFile(dir, mid), { v: 1, mid, marker, at });
// Undo OUR delivered entry (same marker and time) of a claim refused at the final owner gate; under the per-marker claim lock.
export function dropMid(dir, mid, marker, at) {
  const f = midFile(dir, mid); const d = readLoose(f);
  if (!d || d.marker !== marker || d.at !== at) return false;
  try { unlinkSync(f); fsyncDir(dir); return true; } catch { return false; }
}
export const isDelivered = (dir, mid) => readJsonStrict(midFile(dir, mid)).kind !== 'missing';
