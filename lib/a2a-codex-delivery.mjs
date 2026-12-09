// a2a-codex-delivery.mjs - the executable form of the delivery state/evidence table in docs/a2a-codex-session.md ("Delivery lifecycle contract").
// ONE module owns which events move a Codex delivery record between states and which evidence each move needs; dispatch, recovery, the window timeout, the unregister
// retraction and the reply path all go through `transition()` (via CodexDeliveries.transition, which holds the delivery lock). Pure: no I/O, no clock beyond `iso()`.
// Never add a state string list elsewhere: extend STATES / TRANSITIONS here and the table in the doc.
import { iso } from './a2a-bridge-lib.mjs';

// one-line: the delivery states of a record (`sending` = prepared or add-intent set, `queued` = accepted by the daemon, `started` = a turn or an authenticated read was observed).
export const STATES = Object.freeze(['sending', 'queued', 'started', 'closed', 'retracted']);
// one-line: states in which an answer may still be produced or a pointer may still exist (the answer window is open).
export const OPEN_STATES = Object.freeze(['sending', 'queued', 'started']);
// one-line: states in which our pointer may still sit in (or have just left) the daemon queue.
export const IN_FLIGHT_STATES = Object.freeze(['sending', 'queued']);
// one-line: states in which an authenticated reader may still bind to the delivery (read/reply are refused otherwise).
export const READABLE_STATES = OPEN_STATES;

// one-line: append a stage to the record's event log (bounded) and bump updatedAt; the only writer of `events`.
export const stamp = (r, stage, extra = {}) => { r.updatedAt = iso(); (r.events = r.events || []).push({ t: iso(), stage, ...extra }); if (r.events.length > 50) r.events.splice(1, r.events.length - 50); return r; };

// one-line: classify a thread/queue/add attempt WITHOUT looking at message text: `err.notSent` (set by CodexRpc.request when nothing left this process) = not_sent, `err.rpc` (a server error response) = rejected, a response with a queued id = accepted, anything else = unknown.
export function addOutcome(err, resp) {
  if (err) return err.notSent ? 'not_sent' : err.rpc ? 'rejected' : 'unknown';
  return resp && resp.queuedSubmission && resp.queuedSubmission.id ? 'accepted' : 'unknown';
}

const clearIntent = (r) => { r.addAttempted = undefined; };
const ANY = STATES;
// event -> { from: allowed states, when: extra evidence on the record, apply: mutation, stage: event-log stage (data.stage overrides) }
const TRANSITIONS = Object.freeze({
  // durable add intent: persisted BEFORE the add can be sent; from here on a missing item is not proof it never existed
  write_ahead: { from: ['sending'], when: (r) => !r.addAttempted, apply: (r) => { r.addAttempted = true; }, stage: 'add_attempted' },
  // the add never left this process / was definitely rejected: the intent is withdrawn, the next attempt may send
  add_not_sent: { from: ['sending'], when: (r) => r.addAttempted === true, apply: clearIntent, stage: 'add_not_sent' },
  add_rejected: { from: ['sending'], when: (r) => r.addAttempted === true, apply: clearIntent, stage: 'add_rejected' },
  add_accepted: { from: ['sending'], apply: (r, d) => { r.state = 'queued'; r.submissionId = d.id; r.queuedAt = iso(); r.addAttempted = undefined; }, stage: 'queue_accepted' },
  // unknown outcome: nothing changes except the log; the intent stays and nothing re-sends
  add_unknown: { from: ['sending', 'queued'], apply: () => {}, stage: 'add_unproven' },
  // the item is in the daemon queue: the add was accepted, so the intent is resolved (a lingering intent would block the NEXT cycle as "unproven")
  found_queued: { from: IN_FLIGHT_STATES, apply: (r, d) => { r.state = 'queued'; r.submissionId = d.id; r.queuedAt = r.queuedAt || iso(); r.addAttempted = undefined; }, stage: 'found_in_queue' },
  // start observed (history item, authenticated read, answer): monotonic evidence
  started: { from: OPEN_STATES, when: (r) => r.state !== 'started', apply: (r, d) => { r.state = 'started'; r.turnId = d.turnId; r.addAttempted = undefined; }, stage: 'started' },
  // ONLY a confirmed deletion of OUR submission retracts; an authenticated read that got there first wins (state stays, the caller sees applied:false)
  retracted: { from: IN_FLIGHT_STATES, when: (r) => !r.readTurnId, apply: (r) => { r.state = 'retracted'; r.addAttempted = undefined; }, stage: 'retracted' },
  // deletion unproven (deleted:false, failed, item neither queued nor in history): it may still run, so nothing closes and nothing re-sends
  vanished_unproven: { from: IN_FLIGHT_STATES, apply: () => {}, stage: 'vanished_unproven' },
  unregister_unproven: { from: IN_FLIGHT_STATES, apply: () => {}, stage: 'unregister_retraction_unproven' },
  // an unknown add outcome (intent set) never closes: the window of a pointer that may still run is not ours to end
  closed: { from: ANY, when: (r) => !r.addAttempted, apply: (r) => { r.state = 'closed'; }, stage: 'window_closed' },
  // the previous cycle's answer is already cleaned (the caller did that under the answer lock first): fresh nonce / cuid / generation, same incarnation
  new_cycle: { from: ['closed', 'retracted'], apply: (r, d) => { r.cycle = (r.cycle || 1) + 1; r.gen = (Number.isInteger(r.gen) ? r.gen : 0) + 1; r.inc = d.inc; r.cuid = d.cuid(r.cycle); r.nonce = d.nonce; r.nonceHash = d.nonceHash; r.state = 'sending'; r.submissionId = undefined; r.queuedAt = undefined; r.readTurnId = undefined; r.turnId = undefined; }, stage: 'new_cycle' },
});

// one-line: the events a delivery record understands.
export const EVENTS = Object.freeze(Object.keys(TRANSITIONS));
// one-line: apply `event` to the record IN PLACE if the record's state and evidence allow it; returns { applied, rec, reason }. An illegal move changes nothing.
export function transition(rec, event, data = {}) {
  const t = TRANSITIONS[event]; if (!t) throw new Error(`unknown delivery event ${event}`);
  if (!t.from.includes(rec.state)) return { applied: false, rec, reason: `state_${rec.state}` };
  if (t.when && !t.when(rec)) return { applied: false, rec, reason: 'evidence' };
  t.apply(rec, data);
  stamp(rec, data.stage || t.stage, data.extra || (event === 'new_cycle' ? { cycle: rec.cycle } : {}));
  return { applied: true, rec };
}
