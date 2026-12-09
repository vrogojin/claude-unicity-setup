// a2a-codex-delivery.test.mjs - the delivery state/evidence table (lib/a2a-codex-delivery.mjs) and a bounded, seeded random-trace model of its environment.
//   node test/a2a-codex-delivery.test.mjs
// The model plays a daemon queue that can lose responses and run items at any time, an agent that follows the documented policy (docs/a2a-codex-session.md), and checks the
// invariants after EVERY transition. The ORACLE (the invariant predicates) is validated first against hand-built good and bad histories, before it judges anything.
import assert from 'node:assert/strict';
import { transition, addOutcome, EVENTS, STATES, OPEN_STATES } from '../lib/a2a-codex-delivery.mjs';
import { parsePeers } from '../lib/a2a-peers.mjs';
import { nativeOf } from '../lib/a2a-bridge-lib.mjs';

let failed = 0;
function t(name, fn) { try { fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e).split('\n').slice(0, 4).join('\n        ')}`); } }
const rec = (o = {}) => ({ state: 'sending', cycle: 1, gen: 0, inc: 'i', cuid: 'c1', events: [], ...o });
const ND = { inc: 'i2', nonce: 'n'.repeat(24), nonceHash: 'h', cuid: (c) => `c${c}` };

console.log('── transition table ──');
t('every event moves only from its documented states, and an illegal move changes nothing', () => {
  const legal = { write_ahead: ['sending'], add_not_sent: ['sending'], add_rejected: ['sending'], add_accepted: ['sending'], add_unknown: ['sending', 'queued'], found_queued: ['sending', 'queued'], started: OPEN_STATES, retracted: ['sending', 'queued'], vanished_unproven: ['sending', 'queued'], unregister_unproven: ['sending', 'queued'], closed: STATES, new_cycle: ['closed', 'retracted'] };
  assert.deepEqual([...EVENTS].sort(), Object.keys(legal).sort(), 'the table and this test list the same events');
  for (const [ev, from] of Object.entries(legal)) for (const st of STATES) {
    const r = rec({ state: st, addAttempted: true, queuedAt: 'x' }); const before = JSON.stringify(r);
    const res = transition(r, ev, { id: 'q1', turnId: 't1', ...ND });
    if (!from.includes(st)) { assert.equal(res.applied, false, `${ev} from ${st}`); assert.equal(JSON.stringify(r), before, `${ev} from ${st} must not change the record`); }
  }
});
t('write-ahead sets the durable intent once; not_sent / rejected withdraw it; accepted clears it and queues; unknown keeps it', () => {
  const r = rec(); assert.equal(transition(r, 'write_ahead').applied, true); assert.equal(r.addAttempted, true); assert.equal(transition(r, 'write_ahead').applied, false, 'a second write-ahead is not a new intent');
  transition(r, 'add_unknown'); assert.equal(r.addAttempted, true); assert.equal(r.state, 'sending');
  transition(r, 'add_not_sent'); assert.equal(r.addAttempted, undefined); assert.equal(transition(r, 'add_not_sent').applied, false, 'nothing to withdraw without an intent');
  transition(r, 'write_ahead'); transition(r, 'add_accepted', { id: 'q9' }); assert.equal(r.state, 'queued'); assert.equal(r.submissionId, 'q9'); assert.equal(r.addAttempted, undefined);
});
t('an observed queue item or start resolves the add intent (a lingering intent would block the next cycle as unproven)', () => {
  const a = rec({ addAttempted: true }); transition(a, 'found_queued', { id: 'q' }); assert.equal(a.addAttempted, undefined);
  const b = rec({ addAttempted: true }); transition(b, 'started', { turnId: 'T' }); assert.equal(b.addAttempted, undefined);
  const c = rec({ addAttempted: true }); assert.equal(transition(c, 'closed').applied, false, 'an unknown add outcome never closes its window'); assert.equal(c.state, 'sending');
});
t('only a confirmed deletion retracts, and an authenticated read that came first wins', () => {
  const a = rec({ state: 'queued' }); assert.equal(transition(a, 'vanished_unproven').applied, true); assert.equal(a.state, 'queued', 'unproven deletion never retracts');
  assert.equal(transition(a, 'retracted').applied, true); assert.equal(a.state, 'retracted');
  const b = rec({ state: 'queued', readTurnId: 'T' }); assert.equal(transition(b, 'retracted').applied, false); assert.equal(b.state, 'queued', 'read wins');
});
t('addOutcome never reads exception text: notSent / rpc error / queued id / everything else', () => {
  assert.equal(addOutcome(Object.assign(new Error('x'), { notSent: true })), 'not_sent'); assert.equal(addOutcome(Object.assign(new Error('daemon_connection_closed'), {})), 'unknown', 'spelling alone proves nothing');
  assert.equal(addOutcome(Object.assign(new Error('bad'), { rpc: { code: 1 } })), 'rejected'); assert.equal(addOutcome(null, { queuedSubmission: { id: 'q' } }), 'accepted');
  assert.equal(addOutcome(null, {}), 'unknown'); assert.equal(addOutcome(new Error('timeout:thread/queue/add')), 'unknown');
});
t('new_cycle only from closed/retracted, and gives a fresh generation, nonce, cuid and no inherited evidence', () => {
  const r = rec({ state: 'closed', readTurnId: 'T', turnId: 'T', submissionId: 'q', cycle: 1, gen: 0 }); assert.equal(transition(r, 'new_cycle', ND).applied, true);
  assert.deepEqual([r.cycle, r.gen, r.state, r.cuid, r.readTurnId, r.turnId, r.submissionId], [2, 1, 'sending', 'c2', undefined, undefined, undefined]);
});

t('nativeOf is the one native-owner reading of a registration (Claude session id, Codex thread id, none)', () => {
  assert.equal(nativeOf({ sessionId: 's1' }), 's1'); assert.equal(nativeOf({ harness: 'codex', threadId: 't1' }), 't1'); assert.equal(nativeOf({}), undefined); assert.equal(nativeOf(null), undefined);
});

console.log('── peers parser (one interpretation for the shell and the bridge) ──');
t('omitted keeps; empty / blank / any empty element / non-hex / short refuses the WHOLE value; trims, lowercases, de-duplicates', () => {
  const A = 'a'.repeat(64); const B = 'b'.repeat(64);
  assert.deepEqual(parsePeers(undefined), { ok: true, omitted: true });
  for (const bad of ['', '   ', `${A},`, `,${A}`, `${A},,${B}`, `${A},junk`, 'z'.repeat(64), A.slice(1), `${A},${B.slice(1)}`]) assert.equal(parsePeers(bad).ok, false, JSON.stringify(bad));
  assert.match(parsePeers(`${A},nope`).error, /nope/, 'the offending element is named');
  assert.deepEqual(parsePeers(` ${A.toUpperCase()} , ${B} ,${A}`), { ok: true, peers: [A, B] });
});

console.log('── seeded random-trace model: invariants after EVERY transition, liveness under eventual recovery ──');
// ---- the oracle: invariant predicates over (record, environment) ----
function violations(r, env, cuidOfRec) {
  const v = [];
  if (!STATES.includes(r.state)) v.push('illegal_state');
  if (r.addAttempted && r.state !== 'sending') v.push('intent_outside_sending');                       // the durable intent only lives in `sending` (accepted clears it)
  for (const [cuid, it] of Object.entries(env.items)) if (it.adds > 1) v.push(`two_queue_items_for_${cuid}`);   // a cycle's pointer is never added twice
  if (r.state === 'retracted') { const it = env.items[r.cuid]; if (it && (it.ran || it.queued)) v.push('retracted_but_may_run'); if (r.readTurnId) v.push('retracted_after_read'); }
  if (r.state === 'queued' && !r.submissionId) v.push('queued_without_submission');
  return v;
}
t('oracle sanity: it flags hand-built bad histories and passes good ones (checked before it judges anything)', () => {
  const env = (o) => ({ items: { c1: { adds: 1, queued: false, ran: false, ...o } } });
  assert.deepEqual(violations(rec({ state: 'sending', addAttempted: true }), env()), []);
  assert.deepEqual(violations(rec({ state: 'retracted' }), env({ queued: false, ran: false })), [], 'deleted and never ran');
  assert.ok(violations(rec({ state: 'retracted' }), env({ ran: true })).includes('retracted_but_may_run'));
  assert.ok(violations(rec({ state: 'retracted' }), env({ queued: true })).includes('retracted_but_may_run'));
  assert.ok(violations(rec({ state: 'retracted', readTurnId: 'T' }), env()).includes('retracted_after_read'));
  assert.ok(violations(rec({ state: 'queued', addAttempted: true, submissionId: 'q' }), env()).includes('intent_outside_sending'));
  assert.ok(violations(rec({ state: 'sending' }), env({ adds: 2 })).some((x) => x.startsWith('two_queue_items')));
  assert.ok(violations(rec({ state: 'queued' }), env()).includes('queued_without_submission'));
  assert.ok(violations(rec({ state: 'weird' }), env()).includes('illegal_state'));
});

const prng = (seed) => { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; };
// the agent's policy = docs/a2a-codex-session.md; `faults` = whether the environment may lose responses / refuse deletions
function step(r, env, rnd, faults, log, forced) {
  const it = () => (env.items[r.cuid] ||= { adds: 0, queued: false, ran: false });
  const add = (outcome) => {   // the environment's reaction to ONE thread/queue/add; returns the transport outcome the agent sees
    if (outcome === 'not_sent' || outcome === 'rejected') return outcome;
    it().adds++; it().queued = !it().ran; return outcome === 'lost' ? 'unknown' : 'accepted';
  };
  const ACTS = ['dispatch', 'daemon', 'windowEnd', 'read', 'close', 'newCycle', 'crash']; const act = forced || ACTS[Math.floor(rnd() * 7)];
  log.push(act);
  if (act === 'daemon') { const i = env.items[r.cuid]; if (i && i.queued && rnd() < 0.6) { i.queued = false; i.ran = true; } return; }
  if (act === 'dispatch') {
    if (r.state === 'sending' && !r.addAttempted) {
      transition(r, 'write_ahead');
      const o = faults ? ['not_sent', 'rejected', 'accepted', 'lost'][Math.floor(rnd() * 4)] : 'accepted';
      const seen = add(o); if (seen === 'not_sent') transition(r, 'add_not_sent'); else if (seen === 'rejected') transition(r, 'add_rejected'); else if (seen === 'accepted') transition(r, 'add_accepted', { id: `q-${r.cuid}` }); else transition(r, 'add_unknown');
    } else if (r.state === 'sending' || r.state === 'queued') {   // recovery lookup: queue first, then history; a failed lookup changes nothing
      if (faults && rnd() < 0.3) return; const i = env.items[r.cuid];
      if (i && i.queued) transition(r, 'found_queued', { id: `q-${r.cuid}` }); else if (i && i.ran) transition(r, 'started', { turnId: 'T', stage: 'observed_started' }); else if (r.addAttempted) transition(r, 'add_unknown');
      // else: prepared, no intent, nowhere to be seen -> the loop above re-sends on the next dispatch (same cycle, same cuid)
    }
    return;
  }
  if (act === 'windowEnd' && r.state === 'queued') {
    const i = it(); const ok = i.queued && !(faults && rnd() < 0.3);
    if (ok) { i.queued = false; i.deleted = true; transition(r, 'retracted'); if (r.state !== 'retracted') { /* read won: the item is gone from the queue but a session read it, so it ran */ i.ran = true; } }
    else transition(r, 'vanished_unproven');
    return;
  }
  if (act === 'read' && OPEN_STATES.includes(r.state)) { const i = env.items[r.cuid]; if (i && i.ran) { r.readTurnId = 'T'; transition(r, 'started', { turnId: 'T' }); } return; }
  if (act === 'close' && r.state === 'started') { transition(r, 'closed'); return; }
  if (act === 'newCycle' && (r.state === 'closed' || r.state === 'retracted')) { transition(r, 'new_cycle', { inc: r.inc, nonce: 'n'.repeat(24), nonceHash: 'h', cuid: (c) => `c${c}` }); }
  // 'crash': a restart loses nothing durable (the record is the durable state); the next dispatch re-derives from it
}
t('150 seeds x 80 steps with faults: no invariant is ever violated after any transition', () => {
  for (let seed = 1; seed <= 150; seed++) {
    const rnd = prng(seed); const r = rec(); const env = { items: {} }; const log = [];
    for (let n = 0; n < 80; n++) { step(r, env, rnd, true, log); const v = violations(r, env); assert.deepEqual(v, [], `seed ${seed} step ${n} (${log.slice(-6).join(',')}) state=${r.state} intent=${r.addAttempted}`); }
  }
});
t('liveness: once faults stop, every trace reaches a terminal state or an EXPLICIT unknown (intent set, item not seen) - never an orphaned nonterminal record', () => {
  for (let seed = 1; seed <= 150; seed++) {
    const rnd = prng(seed * 7919); const r = rec(); const env = { items: {} }; const log = [];
    for (let n = 0; n < 40; n++) step(r, env, rnd, true, log);          // arbitrary history with faults
    for (let n = 0; n < 60; n++) {                                       // then a healthy environment and a deterministic recovery policy
      if (r.state === 'closed' || r.state === 'retracted') break;
      step(r, env, () => 0.5, false, log, ['dispatch', 'daemon', 'read', 'close', 'dispatch', 'windowEnd'][n % 6]); const i = env.items[r.cuid];
      if (r.state === 'started') { r.readTurnId = r.readTurnId || 'T'; transition(r, 'closed'); }
      if (r.state === 'queued' && i && i.queued && n > 20) { i.queued = false; i.deleted = true; transition(r, 'retracted'); if (r.state !== 'retracted') i.ran = true; }
      if (r.state === 'queued' && i && !i.queued && !i.ran) { /* neither queued nor ran: unproven */ transition(r, 'vanished_unproven'); }
    }
    const terminal = r.state === 'closed' || r.state === 'retracted'; const explicitUnknown = r.state === 'sending' && r.addAttempted === true;
    const pendingUnproven = r.state === 'queued';   // accepted, window not yet over: it has a waiter (the worker's delivery window) by construction
    assert.ok(terminal || explicitUnknown || pendingUnproven, `seed ${seed}: stuck in ${r.state} intent=${r.addAttempted} (${log.slice(-8).join(',')})`);
  }
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
