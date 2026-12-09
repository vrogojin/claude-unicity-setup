// codex-desktop-receipt.mjs — the adapter-side rules of the EXPERIMENTAL claim-receipt mode of the Codex Desktop adapter (docs/a2a-codex-desktop.md, observe:'receipt'):
// the per-thread serial gate, the submit preflight (what an existing record for the same delivery means), and the operator release.
// They take the adapter (`a`) for its config and record writer; nothing here talks to Codex. The read side is lib/a2a-desktop-receipt.mjs, the files are lib/a2a-desktop-state.mjs.
//
// PER-THREAD SERIAL GATE (in process: submits are serialized per thread by the adapter; two ADAPTER PROCESSES sharing one state dir are not coordinated - run exactly one):
// a thread may have one pointer in flight. A record in intent|accepted|ambiguous blocks the thread until it has a pickup record (a claim or a duplicate receipt) or a hold for its
// current nonce (a read that was answered "not ready"). The gate FAILS CLOSED: an unreadable state directory or a corrupt / invalid-shaped record of ANOTHER delivery blocks.

import { scanRecords, readRec, claimReceipt, pickupReceipt, heldFor, revokeNonce, IN_FLIGHT } from '../a2a-desktop-state.mjs';

// the wording for every queue_only state: a queued pointer is NOT a wake and is never reported as "delivered"
export const QUEUED_NOTE = 'queued, not started';
const ambiguous = (error) => ({ accepted: false, ambiguous: true, error });

// -> null (free) | { marker } (another delivery holds the thread) | { unreadable: true }
export function threadBusy(dir, threadId, exceptMarker) {
  if (!dir) return null;   // no durable records at all: nothing to serialize against
  const s = scanRecords(dir); if (!s.ok) return { unreadable: true };
  for (const { marker, rec } of s.entries) {
    if (marker === exceptMarker) continue;
    if (!rec) return { unreadable: true };
    if (rec.threadId === threadId && IN_FLIGHT.has(rec.state) && !pickupReceipt(dir, marker, threadId) && !heldFor(dir, rec.nonceHash)) return { marker };
  }
  return null;
}
export const busyAnswer = (b) => ({ accepted: false, busy: true, error: b.unreadable
  ? 'thread_busy: the adapter state cannot be read completely (unreadable directory or record); nothing sent; message stays queued'
  : `thread_busy: delivery ${b.marker.slice(0, 8)} for this thread has no confirmed claim receipt yet (nothing sent; message stays queued)` });

// What an existing record for THIS delivery means before a (re)send.
// -> { answer } to return as is | { prevHash, reissues } to go on (prevHash = the nonce the new attempt replaces; reissues = how many times a held pointer was re-issued).
// A pointer whose read was held (parent gap) is re-issued by the next submit of the same delivery once `holdRetryMs` has passed, under a NEW nonce that revokes the old one, at most
// `maxReissues` times; the old pointer was consumed (the model answered "not ready"), so this is not a blind resend.
export function receiptPreflight(a, { marker, threadId }) {
  const dir = a.cfg.stateDir; const r = readRec(dir, marker);
  if (r.kind === 'corrupt') return { answer: ambiguous('previous_attempt_unreadable (the record for this delivery cannot be read; nothing sent; an operator checks Desktop and clears it)') };
  const own = r.kind === 'ok' ? r.rec : null; let reissues = 0;
  if (own?.state === 'released') return { answer: { accepted: false, released: true, error: 'released_by_operator (the pointer was queued earlier and is never resent for this delivery; its nonce is revoked)' } };
  if (own?.state === 'accepted' && claimReceipt(dir, marker, threadId)) return { answer: { accepted: true, queue_receipt: own.receipt, duplicate: true, note: QUEUED_NOTE } };
  const held = own?.state === 'accepted' ? heldFor(dir, own.nonceHash) : null;
  if (held) {
    reissues = Number(own.reissues) || 0; const age = Date.now() - (Date.parse(held.at) || 0);
    if (reissues >= a.maxReissues) return { answer: ambiguous('held_reissue_limit (the pointer was read but its parent never arrived; an operator decides)') };
    if (age < a.holdRetryMs) return { answer: { accepted: true, queue_receipt: own.receipt, duplicate: true, held: true, note: `${QUEUED_NOTE} (read, waiting for an earlier message)` } };
    reissues += 1;
  } else if (a._unresolved(own)) return { answer: ambiguous('previous_attempt_unresolved (receipt mode: nothing can be observed; never resend blindly; an operator clears it with clearAmbiguous after checking Desktop)') };
  const b = threadBusy(dir, threadId, marker); if (b) return { answer: busyAnswer(b) };
  return { prevHash: own?.nonceHash || null, reissues };
}

// OPERATOR release of a delivery that was queued (`accepted`) but never claimed, after checking Desktop yourself, so the thread's gate lets the next delivery through. Never resends.
// Revocation comes FIRST and the tombstone second, and a repeat on a `released` record finishes an interrupted release: whatever is interrupted, retrying converges.
export function releaseAccepted(a, marker) {
  const r = readRec(a.cfg.stateDir, marker);
  if (r.kind !== 'ok') return { cleared: false, error: r.kind === 'missing' ? 'no_record' : 'unreadable_record' };
  const rec = r.rec;
  if (rec.state !== 'accepted' && rec.state !== 'released') return { cleared: false, error: `record_state_${rec.state}_is_not_accepted` };
  if (rec.nonceHash) revokeNonce(a.cfg.stateDir, rec.nonceHash);
  if (rec.state === 'accepted') a.putRec(marker, { state: 'released', threadId: rec.threadId, receipt: rec.receipt, dref: rec.dref, nonceHash: rec.nonceHash, clearedBy: 'operator_accepted' });
  return { cleared: true };
}
