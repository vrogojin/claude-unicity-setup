// a2a-codex-delivery.test.mjs — the Codex delivery-transition interface (lib/a2a-codex-delivery.mjs) checked three ways. Hermetic, no daemon, no clock.
//   1. the transition TABLE of docs/a2a-codex-session.md, cell by cell, against the reducer (codexStep) and the fenced compare-and-set (applyCodexEvent)
//   2. BOUNDED EXPLORATION (not a proof, and not the adapter: see the limits below): a small world (two worker generations that may both be alive, a non-deduplicating daemon queue with lost responses and
//      delayed history, the session's read/reply, window close, cycle restart) is explored breadth-first using the PRODUCTION reducer and policy as
//      the transition relation; safety invariants are checked on EVERY transition, liveness (a calm schedule resolves the message) on every state
//   3. SEEDED RANDOM WALKS through the same world, far deeper than the breadth-first bound (SEED / WALKS env; a failure prints its seed and trace)
// LIMITS of 2 and 3: only the reducer (codexStep) and the policy's init (codexPolicy) are production code here. ensureDelivery's restart rule, the RPC schedule, the
// answer window, the inbox claim and the worker are HAND-MODELLED, the daemon is truthful and never holds two items of one cycle, and the state space is cut
// at a cap (every discovered state is expanded and checked, states beyond the cap are not discovered). The adapter, MCP server, bridge and worker themselves
// are exercised by test/a2a-codex-session.test.mjs and test/a2a-codex-bridge.test.mjs.
// The oracle is validated first, on hand-made violating transitions: an oracle that cannot see a planted violation proves nothing.
//
//   node test/a2a-codex-delivery.test.mjs
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const TMP = mkdtempSync(join(tmpdir(), 'a2acd-')); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const { BridgeStore, fenceOf, sameAttempt, sameGen, sameCycle } = await import('../lib/a2a-bridge-lib.mjs');
const D = await import('../lib/a2a-codex-delivery.mjs');
const { codexStep, codexPolicy, applyCodexEvent, EVENTS, UNRESOLVED, READABLE } = D;

let failed = 0; let passed = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 8).join('\n        ')}`); } }
const clone = (x) => JSON.parse(JSON.stringify(x));
const H = 'a'.repeat(64);
console.log('a2a-codex-delivery');

// ---------------- 1. the table ----------------
const fresh = (state) => {
  const r = { msgId: 'f'.repeat(64), inc: 'i1', gen: 1, tokSeq: 1, tok: '1.x', state: 'pending', events: [] }; codexPolicy('T1').init(r);
  const go = (e, d) => assert.ok(codexStep(r, e, d).ok, e);
  if (state === 'prepared') return r; go('intent', { nonceHash: H }); if (state === 'intent') return r;
  go('accepted', { submissionId: 's1' }); if (state === 'accepted') return r;
  if (state === 'retracted') { go('retracted', { deleted: true }); return r; }
  go('started', { turnId: 'turn' }); return r;
};
const DATA = { claim: {}, intent: { nonceHash: H }, not_sent: {}, rejected: { error: 'no' }, accepted: { submissionId: 's1' }, seen_queued: { submissionId: 's2' }, duplicate: {}, started: { turnId: 'turn' }, read: { turnId: 'turn', nonceHash: H }, retracted: { deleted: true }, unknown: { why: 'w' } };
// state -> event -> next state (absent = refused)
const TABLE = {
  prepared: { claim: 'prepared', intent: 'intent' },
  intent: { claim: 'intent', not_sent: 'prepared', rejected: 'prepared', accepted: 'accepted', seen_queued: 'accepted', duplicate: 'intent', started: 'started', read: 'started', unknown: 'intent' },
  accepted: { claim: 'accepted', seen_queued: 'accepted', duplicate: 'accepted', started: 'started', read: 'started', retracted: 'retracted', unknown: 'accepted' },
  started: { read: 'started' },
  retracted: {},
};
await t('transition table: every (state, event) cell moves exactly as documented and a refused event leaves the record byte-identical', () => {
  for (const [state, row] of Object.entries(TABLE)) for (const ev of EVENTS) {
    const r = fresh(state); const before = JSON.stringify(r); const out = codexStep(r, ev, DATA[ev]);
    if (row[ev]) { assert.equal(out.ok, true, `${state} --${ev}`); assert.equal(r.state, row[ev], `${state} --${ev}`); assert.equal(r.unresolved, UNRESOLVED.includes(r.state) ? true : undefined, `${state} --${ev}: the unresolved mark follows the state`); } else { assert.equal(out.ok, false, `${state} --${ev} must be refused`); assert.equal(JSON.stringify(r), before, `${state} --${ev} mutated on refusal`); }
  }
  assert.deepEqual([...UNRESOLVED], ['intent', 'accepted']); assert.deepEqual([...READABLE], ['intent', 'accepted', 'started']);
  assert.ok(!D.STATES.includes('delivered') && !D.STATES.includes('failed') && !D.STATES.includes('pending') && !D.STATES.includes('sending'), 'no Codex state is one the bridge courier or its terminal-record pruning selects'); assert.deepEqual(Object.keys(TABLE), [...D.STATES]);
});
await t('evidence preconditions: retracted needs deleted:true and no read; read needs the cycle nonce and a turn; accepted needs a submission id; intent needs a nonce hash; a non-codex record takes no event', () => {
  for (const d of [{}, { deleted: false }, { deleted: 'true' }, { deleted: 1 }]) assert.equal(codexStep(fresh('accepted'), 'retracted', d).why, 'deletion_not_confirmed');
  const rd = fresh('accepted'); assert.ok(codexStep(rd, 'read', DATA.read).ok); assert.equal(rd.readTurnId, 'turn');
  assert.equal(codexStep(rd, 'retracted', { deleted: true }).why, 'state', 'a committed read wins: the record is delivered, a retraction is refused');
  assert.equal(codexStep(fresh('intent'), 'read', { turnId: 'turn', nonceHash: 'b'.repeat(64) }).why, 'nonce'); assert.equal(codexStep(fresh('intent'), 'read', { nonceHash: H }).why, 'turn');
  assert.equal(codexStep(fresh('intent'), 'accepted', {}).why, 'submission_id'); assert.equal(codexStep(fresh('prepared'), 'intent', { nonceHash: 'short' }).why, 'nonce');
  const first = fresh('started'); codexStep(first, 'read', { turnId: 'A', nonceHash: H }); codexStep(first, 'read', { turnId: 'B', nonceHash: H }); assert.equal(first.readTurnId, 'A', 'the first reading turn is the answering turn');
  const nb = fresh('intent'); codexStep(nb, 'not_sent'); assert.equal(nb.nonceHash, undefined, 'a taken-back intent leaves no nonce to authenticate against');
  // a window that ended with "unknown" is closed to its reader until a new operation claims the delivery (an answer would be acknowledged and never relayed)
  const un = fresh('accepted'); codexStep(un, 'unknown', { why: 'w' }); assert.equal(codexStep(un, 'read', DATA.read).why, 'window_ended'); assert.equal(un.state, 'accepted'); assert.ok(codexStep(un, 'claim').ok); assert.equal(un.unknown, undefined); assert.ok(codexStep(un, 'read', DATA.read).ok);
  // every distinct submission id seen in a cycle is kept: a SECOND one - in the same listing or in a later one that shows only it - marks the cycle duplicate
  const sq = fresh('accepted'); assert.deepEqual(sq.seenIds, ['s1']); assert.ok(codexStep(sq, 'seen_queued', { submissionId: 's1' }).ok); assert.equal(sq.duplicates, undefined); assert.ok(codexStep(sq, 'seen_queued', { submissionId: 's2' }).ok); assert.deepEqual(sq.seenIds, ['s1', 's2']); assert.equal(sq.duplicates, true); assert.equal(codexStep(sq, 'retracted', { deleted: true }).why, 'duplicates_seen');
  const si = fresh('intent'); codexStep(si, 'seen_queued', { submissionId: 'q1' }); codexStep(si, 'seen_queued', { submissionId: 'q2' }); assert.equal(si.duplicates, true);
  assert.equal(fresh('started').ran, true); assert.equal(fresh('accepted').ran, undefined); assert.equal(fresh('retracted').ran, undefined);
  // two queue items of one cycle were seen: sticky, and no deletion retracts that cycle any more
  const du = fresh('accepted'); codexStep(du, 'duplicate'); assert.equal(du.duplicates, true); assert.equal(codexStep(du, 'retracted', { deleted: true }).why, 'duplicates_seen'); codexStep(du, 'claim'); codexStep(du, 'unknown', {}); assert.equal(du.duplicates, true);
  assert.equal(codexStep({ state: 'pending' }, 'claim').why, 'not_a_codex_delivery'); assert.equal(codexStep(fresh('prepared'), 'bogus').why, 'unknown_event');
  const p = codexPolicy('T2'); assert.equal(p.name, 'codex'); assert.equal(p.wantsRestart(fresh('retracted')), true); assert.equal(p.wantsRestart(fresh('started')), false); for (const s of ['prepared', 'started', 'retracted']) assert.equal(fresh(s).unresolved, undefined, s); for (const s of UNRESOLVED) assert.equal(fresh(s).unresolved, true, s);
  const re = fresh('retracted'); re.gen = 2; p.init(re); assert.equal(re.state, 'prepared'); assert.equal(re.threadId, 'T2'); re.ran = true; re.seenIds = ['x']; p.init(re); for (const k of ['nonceHash', 'submissionId', 'readTurnId', 'unknown', 'acceptedAt', 'duplicates', 'unresolved', 'ran', 'seenIds']) assert.equal(re[k], undefined, k); for (const k of ['threadId', 'cuid', 'nonceHash', 'duplicates']) assert.ok(re.harnessKeys.includes(k), k);
  assert.notEqual(D.cuidFor('m', 'i', 1), D.cuidFor('m', 'i', 2)); assert.match(D.cuidFor('m', 'i', 1), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
});
await t('applyCodexEvent is the fence: an old attempt token, an old cycle, a failed in-lock check or an illegal event writes nothing; a `claim` fences the previous attempt out', () => {
  process.env.A2A_BRIDGE_DIR = join(TMP, 'bridge'); const st = new BridgeStore(); const proj = join(TMP, 'proj'); const pk = 'b'.repeat(64); const msgId = 'c'.repeat(64);
  const put = st.ensureDelivery({ msgId, pubkey: pk, project: proj, peer: 'aa', kind: 'a2a.message', harness: codexPolicy('T1') }); const key = put.rec.key; assert.equal(put.rec.state, 'prepared'); assert.equal(put.rec.harness, 'codex');
  const f0 = fenceOf(put.rec); const disk = () => JSON.stringify(st.getDelivery(key));
  const c = applyCodexEvent(st, key, f0, 'claim', {}, { by: 'cycle' }); assert.ok(c.applied); const f1 = fenceOf(c.rec); assert.notEqual(f1.tok, f0.tok);
  let before = disk(); let r = applyCodexEvent(st, key, f0, 'intent', { nonceHash: H }); assert.equal(r.applied, false); assert.equal(r.why, 'fenced'); assert.equal(disk(), before, 'the pre-claim attempt cannot write');
  r = applyCodexEvent(st, key, f1, 'intent', { nonceHash: H }, { check: () => false }); assert.equal(r.why, 'refused'); assert.equal(disk(), before);
  r = applyCodexEvent(st, key, f1, 'retracted', { deleted: true }); assert.equal(r.why, 'state'); assert.equal(disk(), before);
  assert.ok(applyCodexEvent(st, key, f1, 'intent', { nonceHash: H }).applied);
  assert.ok(applyCodexEvent(st, key, { ...f1, tok: 'other' }, 'read', DATA.read, { by: 'cycle' }).applied, 'the MCP read is fenced by the cycle, not the attempt');
  before = disk(); r = applyCodexEvent(st, key, { ...f1, gen: f1.gen + 1 }, 'read', DATA.read, { by: 'cycle' }); assert.equal(r.why, 'fenced'); assert.equal(disk(), before);
  // the registration check names the project too: the same identity registered for ANOTHER project is not this caller
  st.mutateRegistry((g) => { g.sessions[pk] = { harness: 'codex', project: proj, threadId: 'T1' }; }); assert.equal(D.registeredThread(st, pk, proj, 'T1'), true); assert.equal(D.registeredThread(st, pk, proj + '-other', 'T1'), false); assert.equal(D.registeredThread(st, pk, proj, 'T2'), false); assert.equal(D.registeredThread(st, 'e'.repeat(64), proj, 'T1'), false);
  assert.throws(() => st.dpath('../../etc/passwd'), /bad delivery key/, 'record file names are validated independently of any directory handle');
  // a claim judges the claimant's guard INSIDE the lock: one that lost its authority while it waited does not take the delivery from its holder
  const cur = st.ensureDelivery({ msgId: '9'.repeat(64), pubkey: 'f'.repeat(64), project: proj, peer: 'aa', kind: 'a2a.message', harness: codexPolicy('T1') }).rec; const ck = cur.key; const cdisk = () => JSON.stringify(st.getDelivery(ck)); const held = cdisk(); let asked = null;
  assert.equal(D.claimDelivery(st, { msgId: cur.msgId, key: ck, threadId: 'T1', socket: '/s', rec: cur, guard: (o) => { asked = o; return false; }, by: 'stale' }), null); assert.deepEqual(asked, { inLock: true }); assert.equal(cdisk(), held);
  assert.equal(D.claimDelivery(st, { msgId: cur.msgId, key: ck, threadId: 'T1', socket: '/s', rec: cur, guard: () => 'guard refused: lease renewal due', by: 'stale' }), null); assert.equal(cdisk(), held);
  const ok = D.claimDelivery(st, { msgId: cur.msgId, key: ck, threadId: 'T1', socket: '/s', rec: cur, guard: () => true, by: 'live' }); assert.ok(ok && ok.fence.tok !== cur.tok);
  // strict readers: a record that parses but is not a record, or names a state no Codex record has, is unreadable - never absent, never skipped
  const other = st.ensureDelivery({ msgId: 'd'.repeat(64), pubkey: pk, project: proj, peer: 'aa', kind: 'a2a.message', harness: codexPolicy('T1') }).rec;
  assert.deepEqual(D.listOwnDeliveries(st, pk).unreadable, 0); assert.equal(D.listOwnDeliveries(st, pk).recs.length, 2); assert.equal(D.listOwnDeliveries(st, 'e'.repeat(64)).recs.length, 0);
  for (const bad of ['{"truncated":', '[]', '{}', JSON.stringify({ ...other, state: undefined }), JSON.stringify({ ...other, state: 'delivered' }), JSON.stringify({ ...other, key: 7 })]) {
    writeFileSync(st.dpath(other.key), bad); assert.ok(D.readDelivery(st, other.key).unreadable, bad.slice(0, 30)); const l = D.listOwnDeliveries(st, pk); assert.equal(l.unreadable, 1, bad.slice(0, 30)); assert.equal(l.recs.length, 1);
  }
  rmSync(st.deliveries, { recursive: true }); writeFileSync(st.deliveries, 'not a directory'); assert.throws(() => D.listOwnDeliveries(st, pk), (e) => e.code === 'ENOTDIR');
});

// ---------------- 2 + 3. the world ----------------
// One message. rec = the delivery record (driven ONLY through codexPolicy + codexStep). The daemon: queue, turns, a ledger of accepted adds and removals.
// Workers: two generations that may be alive at once (the worst case after a lease takeover). pc: idle | ready (claimed a prepared record) | intent (durable
// intent written, at the send boundary) | observe | await (pointer started; answer window open).
const T0 = 't';
// `claim`: the worker generation holding the INBOX claim (hand-modelled: the latest dispatcher takes it; production fences every ledger write on the claim token).
const init = () => ({ rec: null, queue: [], turns: [], adds: [], removed: [], ans: null, tomb: null, relayed: 0, consumed: false, claim: null, w: [{ pc: 'idle', f: null, n: 0 }, { pc: 'idle', f: null, n: 0 }] });
const key = (s) => JSON.stringify(s);
const MAX_DISPATCH = 3; const MAX_TURNS = 3;
// apply one event through the production reducer, under the fence a real caller would hold -> applied?
function ev(s, f, event, data, by = 'attempt') {
  const same = by === 'cycle' ? sameGen : sameAttempt; if (!s.rec || !same(s.rec, f)) return false;
  const ok = codexStep(s.rec, event, data, T0).ok; if (ok && event === 'claim') s.rec.tok = `t${s.rec.tokSeq}`; delete s.rec.events; return ok;
}
const live = (s, w) => !!s.rec && sameAttempt(s.rec, w.f);
// every enabled action of state s -> [{ name, next, fault? }]   (fault: a dependency misbehaves; the calm scheduler never picks those)
function actions(s) {
  const out = []; const add = (name, fn, fault = false) => { const n = clone(s); if (fn(n) !== false) out.push({ name, next: n, fault }); };
  s.w.forEach((w0, i) => {
    const W = (n) => n.w[i];
    if (w0.pc === 'idle' && !s.consumed && w0.n < MAX_DISPATCH) for (const ownerMoved of [false, true]) add(`w${i}.dispatch${ownerMoved ? ':owner_moved' : ''}`, (n) => {
      const w = W(n); w.n++; n.claim = i;
      if (!n.rec) { n.rec = { msgId: 'm', inc: 'i1', gen: 1, tokSeq: 1, tok: 't1', state: 'pending' }; codexPolicy('T1').init(n.rec); delete n.rec.events; }
      else {   // BridgeStore.ensureDelivery: restart when the window would be reopened (tombstone), the delivery failed or the owner moved; the window is open; and the policy agrees
        const open = !(n.ans && n.ans.gen === n.rec.gen); const cleared = !!n.tomb; const failedRetry = n.rec.state === 'retracted';
        if (open && (cleared || failedRetry || ownerMoved) && n.rec.unresolved !== true && n.rec.ran !== true) { n.rec.gen++; n.rec.tokSeq++; n.rec.tok = `t${n.rec.tokSeq}`; codexPolicy('T1').init(n.rec); delete n.rec.events; n.tomb = null; if (n.ans && n.ans.gen !== n.rec.gen) n.ans = null; }
      }
      if (n.rec.state === 'started') { w.f = fenceOf(n.rec); w.pc = 'await'; return; }
      if (n.rec.state === 'retracted') return;
      if (!ev(n, fenceOf(n.rec), 'claim', {}, 'cycle')) return false; w.f = fenceOf(n.rec); w.pc = n.rec.state === 'prepared' ? 'ready' : 'observe';
    }, ownerMoved);
    if (w0.pc === 'ready') add(`w${i}.intent`, (n) => { const w = W(n); w.pc = ev(n, w.f, 'intent', { nonceHash: H }) ? 'intent' : 'idle'; });
    if (w0.pc === 'intent') {
      // the final boundary: fence + state on a fresh read; a stale worker stops here (the check-to-syscall residual is outside the model)
      if (!live(s, w0) || s.rec.state !== 'intent') add(`w${i}.send:fenced`, (n) => { W(n).pc = 'idle'; });
      else {
        add(`w${i}.send:ok`, (n) => { n.queue.push(n.rec.cuid); n.adds.push(n.rec.cuid); ev(n, W(n).f, 'accepted', { submissionId: n.rec.cuid }); W(n).pc = 'observe'; });
        add(`w${i}.send:response_lost`, (n) => { n.queue.push(n.rec.cuid); n.adds.push(n.rec.cuid); W(n).pc = 'observe'; }, true);
        add(`w${i}.send:never_arrived`, (n) => { W(n).pc = 'observe'; }, true);
        add(`w${i}.send:rejected`, (n) => { ev(n, W(n).f, 'rejected', { error: 'x' }); W(n).pc = 'idle'; }, true);
        add(`w${i}.send:not_sent`, (n) => { ev(n, W(n).f, 'not_sent'); W(n).pc = 'idle'; }, true);
      }
    }
    if (w0.pc === 'observe') {
      if (!live(s, w0)) add(`w${i}.observe:fenced`, (n) => { W(n).pc = 'idle'; });
      else if (s.rec.state === 'started') add(`w${i}.observe:started`, (n) => { W(n).pc = 'await'; });
      else {
        const c = s.rec.cuid; const queued = s.queue.includes(c);
        if (queued && (s.rec.state === 'intent')) add(`w${i}.observe:seen_queued`, (n) => { ev(n, W(n).f, 'seen_queued', { submissionId: c }); });
        if (!queued && s.turns.some((x) => x.cuid === c && x.vis)) add(`w${i}.observe:history`, (n) => { ev(n, W(n).f, 'started', { turnId: 'h' }); W(n).pc = 'await'; });
        // the window ends: retractQueued
        if (queued && s.rec.state === 'accepted') {
          add(`w${i}.retract:deleted`, (n) => { n.queue.splice(n.queue.indexOf(c), 1); n.removed.push(c); const ok = ev(n, W(n).f, 'retracted', { deleted: true }); W(n).pc = !ok && n.rec.state === 'started' ? 'await' : 'idle'; });
          add(`w${i}.retract:deleted_false`, (n) => { ev(n, W(n).f, 'unknown', { why: 'delete_not_confirmed' }); W(n).pc = 'idle'; }, true);
          add(`w${i}.retract:response_lost`, (n) => { n.queue.splice(n.queue.indexOf(c), 1); n.removed.push(c); ev(n, W(n).f, 'unknown', { why: 'delete_unknown' }); W(n).pc = 'idle'; }, true);
        } else if (!queued || s.rec.state === 'intent') add(`w${i}.window_end:unknown`, (n) => { ev(n, W(n).f, 'unknown', { why: 'no_evidence' }); W(n).pc = 'idle'; }, queued);
      }
    }
    if (w0.pc === 'await') {
      if (!s.rec || !sameCycle(s.rec, w0.f)) add(`w${i}.await:fenced`, (n) => { W(n).pc = 'idle'; });
      else if (s.ans && s.ans.gen === s.rec.gen) add(`w${i}.consume`, (n) => { if (n.claim === i) { n.relayed++; n.consumed = true; } W(n).pc = 'idle'; });   // only the inbox-claim holder settles (a FenceError drops the other); NOT guarded by `consumed`: a second relay must be visible to the oracle
      else if (!s.ans && !s.tomb) add(`w${i}.close_window`, (n) => { n.tomb = { gen: n.rec.gen }; W(n).pc = 'idle'; });   // create-once: only when the path is empty
      else add(`w${i}.await:ended`, (n) => { W(n).pc = 'idle'; });
    }
  });
  if (s.queue.length && s.turns.length < MAX_TURNS) { add('daemon.dequeue', (n) => { n.turns.push({ cuid: n.queue.shift(), vis: true, read: false }); }); add('daemon.dequeue:history_delayed', (n) => { n.turns.push({ cuid: n.queue.shift(), vis: false, read: false }); }, true); }
  if (s.turns.some((x) => !x.vis)) add('daemon.reveal', (n) => { for (const x of n.turns) x.vis = true; });
  s.turns.forEach((tn, j) => {
    // the session presents the nonce of ITS pointer: the current cycle's only if this turn carries the current cycle's client id
    const mine = !!s.rec && tn.cuid === s.rec.cuid;
    if (!tn.read) add(`session${j}.read`, (n) => { const ok = ev(n, fenceOf(n.rec || {}), 'read', { turnId: `turn${j}`, nonceHash: mine ? H : 'c'.repeat(64) }, 'cycle'); n.turns[j].read = ok; n.turns[j].tried = true; return ok || !tn.tried; });
    if (tn.read && mine && s.rec.readTurnId === `turn${j}` && s.rec.state === 'started' && !s.ans && !s.tomb) add(`session${j}.reply`, (n) => { n.ans = { gen: n.rec.gen }; });
  });
  return out;
}
// THE ORACLE: what must hold across ONE transition (prev -> next). Written against the world's ledgers, not against the reducer.
function violations(prev, next, name) {
  const v = []; const count = (xs, c) => xs.filter((x) => x === c).length;
  for (const c of new Set(next.adds)) if (count(next.adds, c) > 1) v.push(`I4 two adds for one cycle (${name})`);
  if (next.adds.length > prev.adds.length && !(prev.rec && prev.rec.state === 'intent' && next.adds[next.adds.length - 1] === prev.rec.cuid)) v.push(`I4 an add without a durable intent for that cycle (${name})`);
  if (prev.rec && next.rec && next.rec.gen > prev.rec.gen) {
    if (UNRESOLVED.includes(prev.rec.state)) v.push(`I5 cycle restarted from ${prev.rec.state} (${name})`);
    if (prev.rec.state === 'started') v.push(`I5 a STARTED cycle was given a new generation (${name})`);   // whatever the reason (closed window, owner change): its turn may still be working
    if (prev.rec.state === 'retracted' && (prev.queue.includes(prev.rec.cuid) || prev.turns.some((x) => x.cuid === prev.rec.cuid))) v.push(`I5 restart while the retracted pointer is still runnable (${name})`);
    if (next.tomb || (next.ans && next.ans.gen !== next.rec.gen)) v.push(`I7 the new cycle inherited an old tombstone/answer (${name})`);
    if (next.rec.nonceHash || next.rec.readTurnId || next.rec.submissionId) v.push(`I7 the new cycle inherited evidence (${name})`);
  }
  if (next.rec && next.rec.state === 'retracted' && !next.removed.includes(next.rec.cuid)) v.push(`I4 retracted without a confirmed deletion (${name})`);
  if (next.rec && next.rec.state === 'retracted' && next.rec.readTurnId) v.push(`I5 retracted although a read had committed (${name})`);
  if (prev.rec && next.rec && prev.rec.state === 'started' && next.rec.gen === prev.rec.gen && next.rec.state !== 'started') v.push(`I4 an observed start was forgotten (${name})`);
  if (next.rec && next.rec.readTurnId && !(prev.rec && prev.rec.readTurnId === next.rec.readTurnId && prev.rec.gen === next.rec.gen)) { const j = Number(next.rec.readTurnId.slice(4)); if (!next.turns[j] || next.turns[j].cuid !== next.rec.cuid) v.push(`I2 a read was accepted from a turn of another cycle (${name})`); }
  if (next.relayed > 1) v.push(`I12 a second logical reply (${name})`);
  if (next.relayed > prev.relayed && !(prev.ans && prev.rec && prev.ans.gen === prev.rec.gen)) v.push(`I6 an answer of another cycle was relayed (${name})`);
  if (next.ans && next.tomb && next.ans.gen === next.tomb.gen) v.push(`I6 answer and tombstone for the same cycle (${name})`);
  if (prev.ans && !next.ans && !(next.rec && prev.rec && next.rec.gen > prev.rec.gen)) v.push(`I6 a visible answer was deleted (${name})`);
  return v;
}
// LIVENESS: from s, with every dependency behaving, a fixed fair schedule resolves the message: answered and consumed, or an EXPLICIT open verdict
// (window closed by a tombstone, or the record annotated `unknown`) with no worker left mid-operation.
const resolved = (s) => s.w.every((w) => w.pc === 'idle') && (s.consumed || (!!s.rec && (!!s.rec.unknown || (!!s.tomb && s.tomb.gen === s.rec.gen))));
const PRIORITY = [/\.consume$/, /^session\d\.reply$/, /^session\d\.read$/, /fenced$/, /observe:started$/, /observe:history$/, /^daemon\.reveal$/, /^daemon\.dequeue$/, /observe:seen_queued$/, /send:ok$/, /\.intent$/, /retract:deleted$/, /window_end:unknown$/, /close_window$/, /await:ended$/, /\.dispatch$/];
function calm(s0) {
  let s = clone(s0); for (const w of s.w) w.n = 0; const path = [];   // a fresh dispatch budget: the model's bound is never an excuse for an unresolved end
  for (let i = 0; i < 80; i++) {
    if (resolved(s)) return { ok: true, path };
    const as = actions(s).filter((a) => !a.fault); let pick = null;
    for (const re of PRIORITY) { pick = as.find((a) => re.test(a.name)); if (pick) break; }
    if (!pick) return { ok: false, path, stuck: true };   // nothing enabled and not resolved: stuck
    path.push(pick.name); s = pick.next;
  }
  return { ok: false, path };
}

await t('oracle self-check BEFORE any exploration: each planted violation is reported, and a legal run reports none', () => {
  const base = init(); base.rec = fresh('intent'); delete base.rec.events; const c = base.rec.cuid; const has = (v, re) => assert.ok(v.some((x) => re.test(x)), `${re}: ${JSON.stringify(v)}`);
  let n = clone(base); n.adds.push(c, c); has(violations(base, n, 'x'), /I4 two adds/);
  let p = clone(base); p.rec.state = 'prepared'; n = clone(p); n.adds.push(c); has(violations(p, n, 'x'), /I4 an add without a durable intent/);
  n = clone(base); n.rec.gen = 2; has(violations(base, n, 'x'), /I5 cycle restarted from intent/);
  p = clone(base); p.rec.state = 'accepted'; n = clone(p); n.rec.state = 'retracted'; has(violations(p, n, 'x'), /I4 retracted without a confirmed deletion/);
  p = clone(base); p.rec.state = 'retracted'; p.queue.push(c); n = clone(p); n.rec.gen = 2; has(violations(p, n, 'x'), /I5 restart while the retracted pointer is still runnable/);
  p = clone(base); p.rec.state = 'started'; p.tomb = { gen: 1 }; n = clone(p); n.rec.gen = 2; has(violations(p, n, 'x'), /I7 the new cycle inherited an old tombstone/); has(violations(p, n, 'x'), /I5 a STARTED cycle was given a new generation/);
  p = clone(base); p.rec.state = 'started'; n = clone(p); n.rec.gen = 2; n.rec.state = 'prepared'; has(violations(p, n, 'x'), /I5 a STARTED cycle was given a new generation/);
  p = clone(base); p.rec.state = 'started'; n = clone(p); n.rec.state = 'accepted'; has(violations(p, n, 'x'), /I4 an observed start was forgotten/);
  p = clone(base); p.turns.push({ cuid: 'other', vis: true }); n = clone(p); n.rec.readTurnId = 'turn0'; has(violations(p, n, 'x'), /I2 a read was accepted from a turn of another cycle/);
  p = clone(base); p.relayed = 1; n = clone(p); n.relayed = 2; has(violations(p, n, 'x'), /I12 a second logical reply/);
  p = clone(base); p.ans = { gen: 0 }; n = clone(p); n.relayed = 1; has(violations(p, n, 'x'), /I6 an answer of another cycle was relayed/);
  p = clone(base); p.ans = { gen: 1 }; n = clone(p); n.ans = null; has(violations(p, n, 'x'), /I6 a visible answer was deleted/);
  n = clone(base); n.ans = { gen: 1 }; n.tomb = { gen: 1 }; has(violations(base, n, 'x'), /I6 answer and tombstone/);
  // a legal straight run: no report, and it resolves
  let s = init(); const run = ['w0.dispatch', 'w0.intent', 'w0.send:ok', 'daemon.dequeue', 'session0.read', 'w0.observe:started', 'session0.reply', 'w0.consume'];
  for (const name of run) { const a = actions(s).find((x) => x.name === name); assert.ok(a, `${name} not enabled; have ${actions(s).map((x) => x.name)}`); assert.deepEqual(violations(s, a.next, name), []); s = a.next; }
  assert.equal(s.relayed, 1); assert.ok(resolved(s)); assert.equal(calm(init()).ok, true);
  const stuck = init(); stuck.rec = fresh('intent'); delete stuck.rec.events; stuck.w[0] = { pc: 'observe', f: { inc: 'zz', gen: 9, tok: 'no', owner: null }, n: MAX_DISPATCH }; stuck.w[1].n = MAX_DISPATCH;
  assert.equal(resolved(stuck), false, 'the liveness predicate does not call an unannotated unresolved delivery resolved');
});
const LIMIT = Number(process.env.STATES || 40000);
await t(`bounded exploration (breadth-first, capped at ${LIMIT} discovered states; hand-modelled environment): safety on every transition out of, and liveness from, every discovered state; two worker generations and at least two delivery cycles are reached`, () => {
  const seen = new Map(); const q = [init()]; seen.set(key(q[0]), null); let transitions = 0; let maxGen = 0; let both = false; let retracted = false; let unknown = false; const names = new Set();
  const trace = (k) => { const p = []; for (let x = k; seen.get(x); x = seen.get(x).from) p.unshift(seen.get(x).name); return p.join(' > '); };
  for (let head = 0; head < q.length; head++) {   // EVERY discovered state is expanded and checked; past the cap no NEW state is discovered
    const s = q[head]; const k = key(s);
    const c = calm(s); assert.ok(c.ok, `LIVENESS: no calm schedule resolves the state reached by [${trace(k)}]; tried [${c.path.join(' > ')}]`);
    for (const a of actions(s)) {
      transitions++; names.add(a.name.replace(/\d/g, '')); const v = violations(s, a.next, a.name); assert.deepEqual(v, [], `after [${trace(k)}]`);
      if (a.next.rec) { maxGen = Math.max(maxGen, a.next.rec.gen); if (a.next.rec.state === 'retracted') retracted = true; if (a.next.rec.unknown) unknown = true; }
      if (a.next.w.every((w) => w.pc !== 'idle')) both = true;
      const nk = key(a.next); if (!seen.has(nk) && seen.size < LIMIT) { seen.set(nk, { from: k, name: a.name }); q.push(a.next); }
    }
  }
  console.log(`        ${seen.size >= LIMIT ? 'CAPPED at' : 'complete:'} ${seen.size} states, ${transitions} transitions, ${names.size} action kinds, max cycle ${maxGen}`);
  assert.ok(maxGen >= 2, 'a second delivery cycle was explored'); assert.ok(both, 'both worker generations were active at once'); assert.ok(retracted && unknown);
  for (const need of ['w.send:response_lost', 'w.retract:deleted', 'w.retract:response_lost', 'daemon.dequeue:history_delayed', 'w.close_window', 'w.consume', 'w.observe:fenced', 'w.send:fenced', 'session.reply']) assert.ok(names.has(need), `action never enabled: ${need}`);
});
function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let x = Math.imul(a ^ (a >>> 15), 1 | a); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }
const WALKS = Number(process.env.WALKS || 2000); const SEED = Number(process.env.SEED || 20261209);
await t(`seeded random walks (${WALKS} walks from SEED=${SEED}): every transition keeps the invariants; every walk end resolves under a calm schedule`, () => {
  let deepest = 0;
  for (let i = 0; i < WALKS; i++) {
    const r = rng(SEED + i); let s = init(); const path = [];
    for (let d = 0; d < 120; d++) {
      const as = actions(s); if (!as.length) break; const a = as[Math.floor(r() * as.length)];
      assert.deepEqual(violations(s, a.next, a.name), [], `seed ${SEED + i}: ${path.join(' > ')} > ${a.name}`); path.push(a.name); s = a.next;
    }
    deepest = Math.max(deepest, path.length); const c = calm(s); assert.ok(c.ok, `LIVENESS seed ${SEED + i}: [${path.join(' > ')}] then [${c.path.join(' > ')}]`);
  }
  console.log(`        deepest walk ${deepest} steps`);
});

console.log(failed ? `\nFAILED (${passed} passed, ${failed} failed)` : `\nALL PASSED (${passed} passed, 0 failed)`);
process.exit(failed ? 1 : 0);
