// a2a-codex-delivery.mjs — THE delivery-transition interface of the interactive Codex wake (docs/a2a-codex-session.md, "Delivery state / evidence transition table").
//
// A Codex delivery is a bridge delivery record (BridgeStore) with `harness: 'codex'`. Dispatch, recovery, timeout, the MCP read and unregister all change it
// through ONE function, applyCodexEvent: a compare-and-set under `d-<key>` on a fresh read, fenced by the caller's immutable context, applying the pure reducer
// codexStep. Nothing else writes such a record (creation and cycle restart are BridgeStore.ensureDelivery with codexPolicy).
//
//   prepared --intent--> intent --accepted|seen_queued--> accepted --started|read--> started
//                          |  '--not_sent|rejected--> prepared        '--retracted (deleted:true, no duplicate seen)--> retracted
//                          '--started|read--> started

import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { iso, genOf, fenceOf, sameGen, sameAttempt, newTok, answerRead, answerFileOf } from './a2a-bridge-lib.mjs';
import { listQueued, findStarted } from './a2a-codex-rpc.mjs';
import { bindingOf } from './a2a-binding.mjs';

// the `harness` value of a Codex delivery record and registry entry
export const CODEX = 'codex';
// every state of a Codex delivery record. None is `delivered` / `failed`: the bridge's terminal-record pruning (BridgeStore.prune) never selects a Codex record
export const STATES = Object.freeze(['prepared', 'intent', 'accepted', 'started', 'retracted']);
// states in which a queue/add may have happened and its pointer is not known to have started: never submit again, never restart the cycle
export const UNRESOLVED = Object.freeze(['intent', 'accepted']);
// states in which the session may legitimately present this cycle's nonce
export const READABLE = Object.freeze(['intent', 'accepted', 'started']);
// every event of the transition table
export const EVENTS = Object.freeze(['claim', 'intent', 'not_sent', 'rejected', 'accepted', 'seen_queued', 'duplicate', 'started', 'read', 'retracted', 'unknown']);

// THE owner gate: is `threadId` the native owner of the project's ACTIVE binding (at `epoch`, when one was observed)? A legacy project (no binding.json) has no
// binding owner: the registered thread stands. A binding that appeared, vanished, moved, was released/revoked or is corrupt refuses. -> { ok, epoch }
export function ownerGate(project, threadId, epoch) {
  const b = bindingOf(project);
  if (!b) return { ok: epoch === undefined || epoch === null, epoch: null };
  const ok = !b.corrupt && b.state === 'active' && b.native_ref === threadId && (epoch === undefined || b.epoch === epoch);
  return { ok, epoch: ok ? b.epoch : null };
}
// Is `threadId` STILL the registered Codex thread of this identity for this project? The registration is the native-owner authority of a project without a
// binding, and it can move while a caller waits for a lock: every boundary that follows blocking work asks again (with ownerGate).
export function registeredThread(store, pubkey, project, threadId) { const e = store.entryFor(pubkey); return !!e && e.harness === CODEX && e.project === project && e.threadId === threadId; }   // (project: one identity is registered for one project; another project's MCP server or worker is not it)

// a parsed delivery record that can be trusted as one: an object naming its key and a state (a Codex record: one of STATES) -> null | why not
const recordProblem = (r) => (!r || typeof r !== 'object' || Array.isArray(r) ? 'malformed' : typeof r.key !== 'string' || typeof r.msgId !== 'string' || typeof r.state !== 'string' || (r.harness === CODEX && !STATES.includes(r.state)) ? 'invalid' : null);
// STRICT read of a delivery record: unreadable, corrupt or structurally invalid is never "absent" -> { rec } (null when there is none) | { unreadable: code }
export function readDelivery(store, key) {
  try { const r = JSON.parse(readFileSync(store.dpath(key), 'utf-8')); const bad = recordProblem(r); return bad ? { unreadable: bad } : { rec: r }; }
  catch (e) { return e && e.code === 'ENOENT' ? { rec: null } : { unreadable: (e && e.code) || 'malformed' }; }
}
// STRICT enumeration of ONE identity's delivery records (file names `<msg>.<pk16>.json`): a record that cannot be read is counted, never skipped, and a
// directory that cannot be listed throws (BridgeStore.listDeliveries does neither). -> { recs, unreadable }
export function listOwnDeliveries(store, pubkey) {
  const tail = `.${pubkey.slice(0, 16)}.json`; const recs = []; let unreadable = 0; let names;
  try { names = readdirSync(store.deliveries); } catch (e) { if (e && e.code === 'ENOENT') return { recs, unreadable }; throw e; }
  for (const n of names) { if (!/^[0-9a-f]{64}\.[0-9a-f]{16}\.json$/.test(n) || !n.endsWith(tail)) continue; const r = readDelivery(store, n.slice(0, -5)); if (r.rec) recs.push(r.rec); else if (r.unreadable) unreadable++; }
  return { recs, unreadable };
}
// hex SHA-256 (nonce hashes, client ids)
export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
// is this delivery record a Codex one?
export const isCodexDelivery = (r) => !!r && r.harness === CODEX;
// the clientUserMessageId of one delivery cycle (UUID-shaped, derived: a cycle has exactly one)
export const cuidFor = (msgId, inc, gen) => { const h = sha256(`a2a-codex-session|${msgId}|${inc}|${gen}`); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`; };

const CYCLE_FIELDS = ['nonceHash', 'intentAt', 'submissionId', 'seenIds', 'acceptedAt', 'turnId', 'readTurnId', 'readAt', 'unknown', 'duplicates', 'sessionId', 'retractedAt', 'startedAt'];
// The harness policy handed to BridgeStore.ensureDelivery (`name` = the record's `harness`): every created or restarted record becomes a `prepared` Codex delivery
// for `threadId` with nothing of an earlier cycle left on it (`harnessKeys` lists what another harness must drop when it takes the record over); a `retracted`
// cycle asks for a restart. A cycle whose pointer may still be runnable is stamped `unresolved` by the reducer, which ensureDelivery refuses to restart for ANY caller; one
// whose pointer started is stamped `ran` (its turn may still be working on what it read): ensureDelivery never restarts either, for any reason or caller.
export const codexPolicy = (threadId) => ({
  name: CODEX,
  init(rec) {
    rec.harness = CODEX; rec.threadId = threadId; rec.state = 'prepared'; rec.cuid = cuidFor(rec.msgId, rec.inc, genOf(rec));
    for (const k of CYCLE_FIELDS) delete rec[k];
    delete rec.unresolved; delete rec.ran; rec.harnessKeys = ['threadId', 'cuid', ...CYCLE_FIELDS];
    (rec.events = rec.events || []).push({ t: iso(), stage: 'prepared', gen: genOf(rec) });
  },
  wantsRestart: (rec) => rec.state === 'retracted',
});

// THE reducer: apply `event` to `rec` in place -> { ok: true } | { ok: false, why }. Pure apart from the attempt token minted by `claim`. A refusal leaves `rec` untouched.
export function codexStep(rec, event, data = {}, t = iso()) {
  const no = (why) => ({ ok: false, why }); const from = (...s) => s.includes(rec.state);
  if (!isCodexDelivery(rec)) return no('not_a_codex_delivery');
  const done = (extra) => {
    if (UNRESOLVED.includes(rec.state)) rec.unresolved = true; else delete rec.unresolved;   // what ensureDelivery reads before restarting the record (any caller)
    if (rec.state === 'started') rec.ran = true;                                              // ... likewise: a cycle that started is never restarted either
    (rec.events = rec.events || []).push({ t, stage: event, ...extra }); if (rec.events.length > 60) rec.events.splice(1, rec.events.length - 60); return { ok: true };
  };
  switch (event) {
    case 'claim':
      if (!from('prepared', 'intent', 'accepted')) return no('state'); newTok(rec); delete rec.unknown;   // a new operation observes again: the previous one's verdict no longer closes the cycle to its reader
      if (rec.state === 'prepared' && typeof data.threadId === 'string' && data.threadId) rec.threadId = data.threadId;   // no pointer exists yet: it will go to the CURRENT registration's thread
      return done({ by: String(data.by || '').slice(0, 24) });
    case 'intent':
      if (!from('prepared')) return no('state'); if (!/^[0-9a-f]{64}$/.test(String(data.nonceHash || ''))) return no('nonce');
      rec.state = 'intent'; rec.nonceHash = data.nonceHash; rec.intentAt = t; rec.sessionId = rec.threadId; rec.attempts = (rec.attempts || 0) + 1; delete rec.unknown; return done();
    case 'not_sent': case 'rejected':
      if (!from('intent')) return no('state');
      rec.state = 'prepared'; delete rec.nonceHash; delete rec.intentAt; delete rec.sessionId; delete rec.unknown; if (event === 'rejected') rec.lastError = `add_rejected:${String(data.error || '').slice(0, 100)}`; return done();
    case 'accepted': case 'seen_queued':
      if (!from('intent') && !(event === 'seen_queued' && from('accepted'))) return no('state'); if (typeof data.submissionId !== 'string' || !data.submissionId) return no('submission_id');
      // EVERY distinct submission id observed for this cycle is kept: a second one (in one listing or in successive ones) is a duplicate item, whatever the queue shows now
      rec.seenIds = [...new Set([...(Array.isArray(rec.seenIds) ? rec.seenIds : []), data.submissionId])].slice(-8); if (rec.seenIds.length > 1) rec.duplicates = true;
      rec.state = 'accepted'; rec.submissionId = data.submissionId; rec.acceptedAt = rec.acceptedAt || t; return done();
    case 'duplicate':   // more than one queue item of this cycle was SEEN in one listing: from here on no deletion can prove that no copy runs (sticky for the cycle)
      if (!from(...UNRESOLVED)) return no('state'); rec.duplicates = true; return done();
    case 'started':
      if (!from(...UNRESOLVED)) return no('state');
      rec.state = 'started'; rec.turnId = data.turnId || null; rec.startedAt = t; delete rec.unknown; return done({ via: String(data.via || 'history') });
    case 'read':
      if (!from(...READABLE)) return no('state'); if (typeof data.turnId !== 'string' || !data.turnId) return no('turn'); if (!rec.nonceHash || data.nonceHash !== rec.nonceHash) return no('nonce');
      if (rec.unknown) return no('window_ended');   // the operation that owned this delivery already reported "outcome unknown": an answer would be acknowledged and never relayed
      if (!rec.readTurnId) { rec.readTurnId = data.turnId; rec.readAt = t; }
      if (rec.state !== 'started') { rec.state = 'started'; rec.startedAt = t; rec.turnId = rec.turnId || data.turnId; } return done();
    case 'retracted':
      if (!from('accepted')) return no('state'); if (data.deleted !== true) return no('deletion_not_confirmed'); if (rec.duplicates) return no('duplicates_seen');   // (a committed read has already moved the record to `started`)
      rec.state = 'retracted'; rec.retractedAt = t; return done();
    case 'unknown': if (!from(...UNRESOLVED)) return no('state'); rec.unknown = { at: t, why: String(data.why || '').slice(0, 120) }; return done();
    default: return no('unknown_event');
  }
}

// THE fenced transition: one compare-and-set under d-<key>. `fence` = fenceOf(the record the caller observed); `by`: 'attempt' (worker-side: the caller's own claim token must
// still be on the record) or 'cycle' (the MCP read and a new claim: same incarnation + generation). `check(freshRecord)` (optional) runs inside the lock, after the wait.
// -> { applied, why (null | 'fenced' | 'refused' | the reducer's reason), rec (fresh record, after the event when applied) }. Throws only when the lock or the write fails.
export function applyCodexEvent(store, key, fence, event, data = {}, { by = 'attempt', check = null } = {}) {
  let why = null; const same = by === 'cycle' ? sameGen : sameAttempt;
  const out = store.casDelivery(key, (r) => {
    if (!isCodexDelivery(r) || !same(r, fence)) { why = 'fenced'; return false; }
    if (check && check(r) !== true) { why = 'refused'; return false; }
    const dry = codexStep(JSON.parse(JSON.stringify(r)), event, data); if (!dry.ok) why = dry.why; return dry.ok;
  }, (r) => { codexStep(r, event, data); return r; });
  return { applied: out.applied, why: out.applied ? null : (why || 'fenced'), rec: out.rec };
}

// The immutable context of one asynchronous operation: message, record key, thread, socket, the fence it observed and the caller's guard.
export const makeCtx = ({ msgId, key, threadId, socket, rec, guard }) => Object.freeze({ msgId, key, threadId, socket, fence: Object.freeze(fenceOf(rec)), guard: typeof guard === 'function' ? guard : () => true });
const guardOk = (ctx, o) => { try { return ctx.guard(o) === true; } catch { return false; } };
const current = (store, ctx) => { const r = store.getDelivery(ctx.key); return isCodexDelivery(r) && sameAttempt(r, ctx.fence) ? r : null; };

// Take a delivery over for a new operation: mints a fresh attempt token (an earlier operation's completions are fenced out from here on) -> ctx | null (refused).
// The claimant's guard is judged INSIDE d-<key>, after the lock wait (`guard({ inLock: true })`: it must not take other locks): a claimant that lost its authority
// while it waited can never supersede the operation that holds the delivery now.
// The context's thread is the RECORD's thread (where its pointer is or will be), which for a `prepared` record becomes `threadId` (the current registration).
export function claimDelivery(store, { msgId, key, threadId, socket, rec, guard, by }) {
  const g = typeof guard === 'function' ? guard : () => true;
  const c = applyCodexEvent(store, key, fenceOf(rec), 'claim', { by, threadId }, { by: 'cycle', check: () => { try { return g({ inLock: true }) === true; } catch { return false; } } });
  return c.applied ? makeCtx({ msgId, key, threadId: c.rec.threadId, socket, rec: c.rec, guard: g }) : null;
}

// Look ONCE for evidence and record what is found: a valid answer or our id in a turn -> `started`; our item in the queue -> `seen_queued` (more than one item of
// the cycle -> also `duplicate`). Queue first, then history (an item that moves between the two reads is still seen). Finding nothing changes nothing. Throws
// when a read fails (unreadable is not absent). -> { rec, queued?, count? } | { fenced: true }
export async function observeDelivery({ store, rpc, ctx, history = true }) {
  let rec = current(store, ctx); if (!rec) return { fenced: true };
  if (!UNRESOLVED.includes(rec.state)) return { rec };
  const step = (event, data) => { const a = applyCodexEvent(store, ctx.key, ctx.fence, event, data); return a.applied ? { rec: a.rec } : a.why === 'fenced' ? { fenced: true } : { rec: a.rec }; };
  if (answerRead(answerFileOf(rec.project, rec.msgId), rec.project, rec).kind === 'answer') return step('started', { via: 'answer' });
  const qs = await listQueued(rpc, ctx.threadId, rec.cuid);
  if (qs.length) {
    let r = rec.state === 'intent' || rec.submissionId !== qs[0].id ? step('seen_queued', { submissionId: qs[0].id }) : { rec };
    if (!r.fenced && qs.length > 1 && !r.rec.duplicates) r = step('duplicate', {});
    return r.fenced ? r : { ...r, queued: qs[0], count: qs.length };
  }
  if (history) { const s = await findStarted(rpc, ctx.threadId, rec.cuid); if (s) return step('started', { turnId: s.turnId }); }
  rec = current(store, ctx); return rec ? { rec } : { fenced: true };
}

// THE retraction procedure (adapter timeout and unregister): take back OUR queued item, or say exactly what is known.
//   'retracted'  ONE item of the cycle was queued, the daemon answered deleted:true for it, no other copy was ever seen and no read had committed (the cycle may restart)
//   'started'    evidence of a start (history, authenticated read, answer) - also when a read wins the race against the deletion
//   'unknown'    nothing positive: the record keeps its state, annotated; never a reason to submit again. A cycle of which two queue items were seen (the daemon does
//                not dedupe; the check-to-syscall residual) stays here for good: one confirmed deletion cannot prove that no other copy runs
//   'held'       the guard or the fence refused before the deletion was sent (nothing changed) - or the closing verdict could NOT be recorded: an unresolved record
//                without its `unknown` annotation is still open to a read, so this operation gives no verdict and its owner keeps the delivery (reconcile, retry)
// There is exactly ONE queue/delete per call, sent immediately after guard, fence and state were judged on fresh reads.
export async function retractQueued({ store, rpc, ctx, sleep, looks = 3, pauseMs = 200 }) {
  const out = (outcome, rec, why) => ({ outcome, rec, ...(why ? { why } : {}) });
  let why = 'not_in_queue';
  try {
    const o = await observeDelivery({ store, rpc, ctx, history: false }); if (o.fenced) return out('held', null, 'fenced');
    if (o.rec.state === 'started') return out('started', o.rec);
    if (o.queued && o.rec.state === 'accepted') {
      if (o.rec.duplicates) why = 'duplicate_items_seen';
      else {
        // after the blocking lookup, immediately before the only mutation: guard, then the fence and state on a fresh read
        if (!guardOk(ctx)) return out('held', o.rec, 'guard');
        const cur = current(store, ctx); if (!cur) return out('held', null, 'fenced');
        if (cur.state === 'started') return out('started', cur);
        if (cur.state !== 'accepted') return out('held', cur, 'state');
        const d = await rpc.call('thread/queue/delete', { threadId: ctx.threadId, queuedSubmissionId: cur.submissionId });
        if (d.outcome === 'accepted' && d.result && d.result.deleted === true) {
          // a copy that reached the queue only now (the residual again) makes this cycle a duplicate one after all: recorded, never retracted
          const more = await listQueued(rpc, ctx.threadId, cur.cuid);
          const a = more.length ? applyCodexEvent(store, ctx.key, ctx.fence, 'duplicate', {}) : applyCodexEvent(store, ctx.key, ctx.fence, 'retracted', { deleted: d.result.deleted });   // the daemon's own word, judged again by the reducer
          if (!more.length && a.applied) return out('retracted', a.rec);
          if (a.rec && a.rec.state === 'started') return out('started', a.rec);   // an authenticated read committed first: the read wins
          if (!more.length) return out('held', a.rec, a.why);
          why = 'duplicate_items_seen';
        } else why = d.outcome === 'accepted' ? 'delete_not_confirmed' : `delete_${d.outcome}`;
      }
    }
    for (let i = 0; i < looks; i++) {
      const e = await observeDelivery({ store, rpc, ctx }); if (e.fenced) return out('held', null, 'fenced');
      if (e.rec.state === 'started') return out('started', e.rec);
      if (i + 1 < looks) await sleep(pauseMs);
    }
  } catch (e) { why = `lookup_failed:${String(e && e.message).slice(0, 60)}`; }
  // The verdict is given on the RECORD, never without it: when the annotation cannot be written (lock or persistence failure) the record is read without the
  // lock - a read that committed meanwhile is a start to wait on, and a record that cannot be read at all is `held` (the caller reconciles), not "unknown".
  let rec = null;
  try { rec = applyCodexEvent(store, ctx.key, ctx.fence, 'unknown', { why }).rec; }
  catch { const rd = readDelivery(store, ctx.key); if (rd.unreadable || !rd.rec) return out('held', null, 'record_unreadable'); rec = rd.rec; }
  if (isCodexDelivery(rec) && rec.state === 'started' && sameAttempt(rec, ctx.fence)) return out('started', rec);
  if (!isCodexDelivery(rec) || !sameAttempt(rec, ctx.fence)) return out('held', rec, 'fenced');
  if (UNRESOLVED.includes(rec.state) && !rec.unknown) return out('held', rec, 'verdict_not_recorded');   // "unknown" is only ever reported together with its durable annotation
  return out('unknown', rec, why);
}

// unregister: retract every still-unresolved pointer of this identity through retractQueued. `connect()` -> CodexRpc. Counts by outcome (`unreadable`: records
// of this identity that could not be read and were therefore not judged); a record that cannot be claimed or looked up is left exactly as it is. The guard is
// judged inside each claim (claimDelivery) and again before each deletion.
export async function retractAllQueued({ store, pubkey, threadId, socket, connect, guard, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const n = { retracted: 0, started: 0, unknown: 0, held: 0, unreadable: 0 };
  const own = listOwnDeliveries(store, pubkey); n.unreadable = own.unreadable;
  const open = own.recs.filter((r) => isCodexDelivery(r) && r.threadId === threadId && UNRESOLVED.includes(r.state));
  if (!open.length) return n;
  let rpc; try { rpc = await connect(); } catch { n.unknown = open.length; return n; }
  try {
    for (const rec of open) {
      let r = { outcome: 'unknown' };
      try { const ctx = claimDelivery(store, { msgId: rec.msgId, key: rec.key, threadId, socket, rec, guard, by: 'unregister' }); r = ctx ? await retractQueued({ store, rpc, ctx, sleep, looks: 1 }) : { outcome: 'held' }; } catch { /* lock / persistence failure: unknown */ }
      n[r.outcome]++;
    }
  } finally { rpc.close(); }
  return n;
}
