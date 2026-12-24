#!/usr/bin/env node
// Hermetic tests for lib/a2a-thread-service.mjs: real core + store + Inbox + crypto, injected clock, fake registry.
// A tiny `driver` (recv/step/drain) simulates the daemon + classifier + worker around the service.
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { readdirSync as ls } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { ThreadService } from '../lib/a2a-thread-service.mjs';
import { buildMessage, validateEnvelope, ThreadGraph, LIMITS } from '../lib/a2a-thread.mjs';
import { sha256hex } from '../lib/a2a-thread-crypto.mjs';
import { mkAgent, mkPeer } from './lib/thread-fixture.mjs';

const SELF = fileURLToPath(import.meta.url);
const hex8 = (s) => s.slice(0, 8);

let seq = 0;
const T0 = 1700000000000;
const bm = (peer, o) => buildMessage({ privHex: peer.priv, ts: T0 + (seq++) * 10, ...o });
const view = (A, tid) => { const g = A.svc._graph(tid).g; return { order: g.topoOrder(), heads: g.heads(), placeholders: Object.values(A.store.loadPlaceholders(tid)) }; };

// ---- driver: daemon + classifier + worker (as far as the thread service can observe)
function recv(A, fromHex, built, { route = 'live', verdictKind, verdictSkill = '' } = {}) {
  const id = route === 'live' ? sha256hex(`wrap${++seq}`) : built.mid;
  const r = A.inbox.put({ id, type: 'dm', from: fromHex, to: A.hex, content: built.json, wrap_created_at: Math.floor(A.clk.t / 1000) }, { route, to: A.hex });
  assert.equal(r.status, 'new');
  A.inbox.stage(r.id, 'classified');
  A.inbox.stage(r.id, 'queued', { verdict: { wake: true, kind: verdictKind || JSON.parse(built.json).kind, skill: verdictSkill, inReplyTo: '' } });
  return r.id;
}
function recvRaw(A, fromHex, body) { // not necessarily thread
  const id = sha256hex(`wrap${++seq}`);
  const r = A.inbox.put({ id, type: 'dm', from: fromHex, to: A.hex, content: body, wrap_created_at: Math.floor(A.clk.t / 1000) }, { route: 'live', to: A.hex });
  A.inbox.stage(r.id, 'classified'); A.inbox.stage(r.id, 'queued', { verdict: { wake: true, kind: 'a2a.message' } });
  return r.id;
}
function step(A, id) {
  const rec = A.inbox.get(id);
  const r = A.svc.admit(rec);
  if (r.action === 'hold') A.inbox.update(id, (x) => { x.nextAttemptAt = r.until; return x; });
  else if (r.action === 'skip') A.inbox.stage(id, 'skipped', { reason: 'thread' });
  else if (r.action === 'context') A.inbox.update(id, (x) => { x.state = 'context_only'; return x; });
  else A.inbox.stage(id, 'dispatched');
  A.actions.push({ id, mid: r.thread && r.thread.mid, action: r.action });
  if (['deliver', 'context'].includes(r.action) && r.thread) A.svc.release(r.thread.mid);
  return r;
}
function drain(A) {
  const log = [];
  for (let i = 0; i < 5000; i++) {
    const next = A.inbox.list((r) => r.state === 'queued' && r.verdict && r.verdict.wake && !(r.nextAttemptAt > A.clk.t))[0];
    if (!next) break;
    log.push({ id: next.id, env: next.envelopeId, r: step(A, next.id) });
  }
  return log;
}
const recvStep = (A, from, built, o) => step(A, recv(A, from, built, o));
const ctlRec = (from, bodyObj) => ({ id: sha256hex(`ctl${++seq}`), from, body: typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj) });
const solicited = (A, from, bodyObj) => { A.svc._noteRid(bodyObj.rid, bodyObj.tid, from); return ctlRec(from, bodyObj); };   // a batch answers a sync we sent
const syncBody = (tid, o = {}) => ({ a2a: 1, kind: 'a2a.thread.sync', rid: `rid${String(++seq).padStart(8, '0')}`, tid, heads: [], want: [], ...o });
const outboxBy = (A, kind) => A.inbox.outboxList((o) => !kind || o.kind === kind);
// These tests exercise the abuse-cap MECHANISMS, so they pin the tight (unauthorized-sender) values for the authorized peer too. The generous
// defaults an authorized conversation really gets are covered by test/a2a-sustained-rate.test.mjs.
const TIGHT = { maxUnresolvedPerAuthor: 8, maxUnresolvedPerAuthorAuthorized: 8, maxUnverifiedPerThread: 32, maxUnverifiedPerThreadAuthorized: 32, contMaxPerWindow: 20, contMaxPerWindowAuthorized: 20, maxPlaceholdersPerThread: 64, maxPlaceholdersPerThreadAuthorized: 64 };
function pair(cfg) { // A (under test) + peer X, mutual authorization
  const clk = { t: Date.now() }; const X = mkPeer('X');
  const A = mkAgent('A', clk, { authorized: [X.hex], cfg: { ...TIGHT, ...cfg } });
  return { clk, X, A };
}
const genesis = (peer, parts, to, o = {}) => bm(peer, { kind: 'a2a.message', tid: null, topic: 'topic', participants: parts, to, text: 'genesis', ...o });
const child = (peer, tid, parents, to, o = {}) => bm(peer, { kind: 'a2a.message', tid, parents, to, text: `m${seq}`, ...o });

// ---------------------------------------------------------------- child mode (cross-process createMessage)
if (process.argv[2] === '--child') {
  const [, , , root, xHex, tid, n, name] = process.argv;
  const clk = { t: Date.now() };
  const A = mkAgent('A', clk, { root, authorized: [xHex] });
  for (let i = 0; i < Number(n); i++) { A.svc.createMessage({ tid, to: [xHex], text: `${name}-${i}` }); clk.t = Date.now(); }
  console.log('done');
  process.exit(0);
}
const runChild = (root, xHex, tid, n, name) => new Promise((res, rej) => {
  const c = spawn(process.execPath, [SELF, '--child', root, xHex, tid, String(n), name], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = ''; c.stdout.on('data', (d) => { out += d; });
  c.on('exit', (code) => (code === 0 ? res(out.trim()) : rej(new Error(`child exit ${code}`))));
});

// ---------------------------------------------------------------- tests
const tests = []; const t = (name, fn) => tests.push([name, fn]);

t('legacy message => plain, no flags', () => {
  const { A, X } = pair();
  const id = recvRaw(A, X.hex, JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'legacy-1', text: 'hi' }));
  assert.equal(A.svc.isThreadRecord(A.inbox.get(id)), false);
  const r = step(A, id);
  assert.deepEqual([r.action, r.flags, r.thread], ['plain', [], undefined]);
  assert.equal(step(A, recvRaw(A, X.hex, 'just text "thread" here')).action, 'plain');
});

t('genesis => deliver; thread, meta and capability stored', () => {
  const { A, X } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]);
  const id = recv(A, X.hex, g);
  assert.equal(A.svc.isThreadRecord(A.inbox.get(id)), true);
  const r = step(A, id);
  assert.equal(r.action, 'deliver');
  assert.equal(r.thread.tid, g.mid); assert.equal(r.thread.mid, g.mid); assert.deepEqual(r.thread.parents, []);
  assert.deepEqual(r.flags, []);
  assert.equal(A.store.getThread(g.mid).topic, 'topic');
  assert.equal(A.store.getPeer(X.hex).capable, true);
  assert.equal(step(A, recv(A, X.hex, genesis(X, [A.hex, X.hex], [A.hex], { text: 'again' }))).action, 'deliver');   // admit is idempotent per record
  const rec = A.inbox.get(id);
  assert.equal(A.svc.admit(rec).action, 'deliver');
});

t('control kinds are not thread records', () => {
  const { A, X } = pair();
  const rec = { id: 'x', body: JSON.stringify({ a2a: 1, kind: 'a2a.thread.sync', rid: 'abcdefgh', tid: 'a'.repeat(64), heads: [], want: [] }) };
  assert.equal(A.svc.isThreadRecord(rec), false);
  assert.equal(A.svc.isThreadRecord({ body: '{"thread": 5, "thread":6}' }), true, 'a duplicate-key claim is a (broken) thread claim, not legacy');
});

t('in-order chain delivers each message', () => {
  const { A, X } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]);
  const m1 = child(X, g.mid, [g.mid], [A.hex]); const m2 = child(X, g.mid, [m1.mid], [A.hex]);
  for (const m of [g, m1, m2]) assert.equal(recvStep(A, X.hex, m).action, 'deliver');
  assert.deepEqual(view(A, g.mid).order, [g.mid, m1.mid, m2.mid]);
});

t('reordered arrival: hold, then deliver in causal order via release()', () => {
  const { A, X } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]);
  const m1 = child(X, g.mid, [g.mid], [A.hex]); const m2 = child(X, g.mid, [m1.mid], [A.hex]);
  const i2 = recv(A, X.hex, m2); const r2 = step(A, i2);
  assert.equal(r2.action, 'hold'); assert.ok(r2.until > A.clk.t && r2.until <= A.clk.t + 120000);
  assert.equal(r2.thread.gap.lost, false);
  const i1 = recv(A, X.hex, m1); assert.equal(step(A, i1).action, 'hold');
  const ig = recv(A, X.hex, g);
  const log = drain(A).filter((l) => l.r.action !== 'hold');   // g delivers, release() chains m1 then m2 (an early re-hold of m1 is allowed)
  assert.deepEqual(log.map((l) => l.r.action), ['context', 'context', 'deliver'], 'g and m1 are superseded by the queued m2');
  assert.deepEqual(log.map((l) => l.env), [g.mid, m1.mid, m2.mid]);
  assert.equal(A.inbox.get(i2).state, 'dispatched');
  // release() reports how many held children it cleared
  const h1 = child(X, g.mid, [g.mid], [A.hex], { text: 'h1' }); const h2 = child(X, g.mid, [g.mid, m1.mid, 'f'.repeat(64)], [A.hex], { text: 'h2' });
  const ia = recv(A, X.hex, h2); step(A, ia);            // held on the fabricated parent
  const ib = recv(A, X.hex, child(X, g.mid, [h1.mid], [A.hex])); step(A, ib);   // held on h1 (absent)
  recvStep(A, X.hex, h1);
  A.inbox.update(ib, (x) => { x.nextAttemptAt = A.clk.t + 99999; return x; });
  assert.equal(A.svc.release(h1.mid), 1);
  assert.ok(!(A.inbox.get(ib).nextAttemptAt > 0));
  assert.equal(A.svc.release('9'.repeat(64)), 0);
});

t('lost parent: hold to the placeholder deadline, then deliver with gap; grandchild inherits', () => {
  const { A, X, clk } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]);
  const m1 = child(X, g.mid, [g.mid], [A.hex]); const m2 = child(X, g.mid, [m1.mid], [A.hex]); const m3 = child(X, g.mid, [m2.mid], [A.hex]);
  recvStep(A, X.hex, g);
  const i2 = recv(A, X.hex, m2);
  const r = step(A, i2); assert.equal(r.action, 'hold');
  const deadline = r.until;
  clk.t += 60000; assert.equal(A.svc.admit(A.inbox.get(i2)).action, 'hold');
  clk.t = deadline + 1;
  const r2 = step(A, i2);
  assert.equal(r2.action, 'deliver');
  assert.deepEqual(r2.thread.gap, { missing: [m1.mid], lost: true }); assert.ok(r2.flags.includes('gap'));
  const ph = A.store.loadPlaceholders(g.mid); assert.ok(ph[m1.mid].lostAt);
  assert.deepEqual(A.inbox.get(i2).threadFlags, r2.flags);
  const r3 = recvStep(A, X.hex, m3);
  assert.equal(r3.action, 'deliver'); assert.equal(r3.thread.inheritedGap, true); assert.ok(r3.flags.includes('inherited_gap'));
  assert.equal(r3.thread.gap, undefined);
});

t('late arrival of the lost parent: addressed => deliver, already answered => context', () => {
  for (const answered of [false, true]) {
    const { A, X, clk } = pair();
    const g = genesis(X, [A.hex, X.hex], [A.hex]);
    const m1 = child(X, g.mid, [g.mid], [A.hex]); const m2 = child(X, g.mid, [m1.mid], [A.hex]);
    recvStep(A, X.hex, g);
    const i2 = recv(A, X.hex, m2); const h = step(A, i2);
    clk.t = h.until + 1; assert.equal(step(A, i2).action, 'deliver');
    if (answered) A.svc.createMessage({ tid: g.mid, to: [X.hex], text: 'my answer to m2' });
    const r = recvStep(A, X.hex, m1);
    assert.equal(r.thread.late, true); assert.ok(r.flags.includes('late_arrival'));
    assert.equal(r.action, answered ? 'context' : 'deliver');
  }
});

t('backlog: 70 messages from one author arrive fully inverted: all processed in causal order, the 69 superseded ones are context, only the newest wakes, no cap trips', () => {
  const { A, X } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]);
  recvStep(A, X.hex, g);
  const chain = []; let prev = g.mid;
  for (let i = 0; i < 70; i++) { const m = child(X, g.mid, [prev], [A.hex], { text: `n${i}` }); chain.push(m); prev = m.mid; }
  const order = [];
  for (const m of [...chain].reverse()) {
    const id = recv(A, X.hex, m); const r = step(A, id);
    assert.ok(!r.flags.some((f) => f.startsWith('gap_')), `cap tripped: ${r.flags}`);
    assert.equal(r.action, m === chain[0] ? 'context' : 'hold', `${r.action} ${r.flags}`);   // m1 is superseded by its queued descendants
    if (r.action !== 'hold') order.push(m.mid);
  }
  assert.equal(A.store.listMessages(g.mid).length, 71);
  const log2 = drain(A).filter((l) => l.r.action !== 'hold');            // m1's delivery released m2, which released m3, ...
  assert.equal(log2.length, 69);
  assert.deepEqual([...order, ...log2.map((l) => l.env)], chain.map((m) => m.mid));
  assert.deepEqual(log2.map((l) => l.r.action), [...Array(68).fill('context'), 'deliver'], 'only the newest addressed head wakes the model');
  assert.ok(log2.slice(0, 68).every((l) => l.r.flags.includes('superseded')) && !log2[68].r.flags.length);
  assert.equal(A.inbox.list((r) => r.state === 'queued').length, 0);
});

t('fabricated parents from one author stall nothing beyond maxUnresolvedPerAuthor (gap_budget)', () => {
  const { A, X } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
  const res = [];
  for (let i = 0; i < 12; i++) res.push(recvStep(A, X.hex, child(X, g.mid, [sha256hex(`fab${i}`)], [A.hex])));
  assert.deepEqual(res.map((r) => r.action), [...Array(8).fill('hold'), ...Array(4).fill('deliver')]);
  for (const r of res.slice(8)) { assert.ok(r.flags.includes('gap_budget')); assert.equal(r.thread.gap.lost, true); }
  // a legit message of the thread is not stalled by them
  assert.equal(recvStep(A, X.hex, child(X, g.mid, [g.mid], [A.hex])).action, 'deliver');
});

t('a signed envelope with a malformed ts (bad_ts) is REJECTED (skip), never a plain wakeable message', () => {
  const { A, X } = pair();
  for (const [i, ts] of ['1798032457660', 1.5, -1, null].entries()) {
    const env = JSON.parse(genesis(X, [A.hex, X.hex], [A.hex], { text: `bad ts ${i}` }).json);   // a distinct envelope id each time (the inbox dedups by it)
    const r = recvStep(A, X.hex, { json: JSON.stringify({ ...env, thread: { ...env.thread, ts } }), mid: String(i + 1).repeat(64) });
    assert.equal(r.action, 'skip', `ts=${JSON.stringify(ts)} ${JSON.stringify(r.flags)}`); assert.match(r.flags[0], /^thread_invalid:(bad_ts|bad_number)$/);
  }
});
t('wrong-thread parent, forged header, flood, wrong sender, non-participant => thread_invalid', () => {
  const { A, X, clk } = pair();
  const Y = mkPeer('Y'); A.reg.set.add(Y.hex);
  const g1 = genesis(X, [A.hex, X.hex], [A.hex], { text: 'one' }); const g2 = genesis(X, [A.hex, X.hex], [A.hex], { text: 'two' });
  recvStep(A, X.hex, g1); recvStep(A, X.hex, g2);
  const wrong = recvStep(A, X.hex, child(X, g2.mid, [g1.mid], [A.hex]));
  assert.equal(wrong.action, 'plain'); assert.deepEqual(wrong.flags, ['thread_invalid:parent_wrong_thread']); assert.equal(wrong.thread, undefined);
  assert.equal(A.store.listMessages(g2.mid).length, 1);              // never stored
  // altered text => id_mismatch; altered signature => bad_signature; sender mismatch
  const m = child(X, g1.mid, [g1.mid], [A.hex]); const env = JSON.parse(m.json);
  const tamp = { ...env, text: 'evil' };
  const ms = child(X, g1.mid, [g1.mid], [A.hex], { text: 'sigcase' });
  assert.deepEqual(recvStep(A, X.hex, { json: JSON.stringify(tamp), mid: 'a'.repeat(64) }, {}).flags, ['thread_invalid:id_mismatch']);
  const sigEnv = JSON.parse(ms.json); const sig = { ...sigEnv, thread: { ...sigEnv.thread, sig: '0'.repeat(128) } };
  assert.deepEqual(recvStep(A, X.hex, { json: JSON.stringify(sig), mid: 'b'.repeat(64) }).flags, ['thread_invalid:bad_signature']);
  assert.deepEqual(recvStep(A, Y.hex, m).flags, ['thread_invalid:sender_mismatch']);
  // non-participant author (authorized peer Y is not in the thread)
  const np = recvStep(A, Y.hex, child(Y, g1.mid, [g1.mid], [A.hex]));
  assert.deepEqual([np.action, np.flags], ['plain', ['thread_invalid:not_participant']]);
  // flood: > 10 invalid per minute from one peer => skip
  const acts = [];
  for (let i = 0; i < 14; i++) acts.push(recvStep(A, X.hex, { json: JSON.stringify({ ...tamp, id: sha256hex(`flood${i}`) }), mid: 'c'.repeat(64) }).action);
  assert.ok(acts.includes('skip') && acts[acts.length - 1] === 'skip', acts.join());
  clk.t += 61000;
  assert.equal(recvStep(A, X.hex, { json: JSON.stringify({ ...tamp, id: sha256hex('later') }), mid: 'd'.repeat(64) }).action, 'plain');
  // the invalid decision is memoised per record (admit is idempotent)
  const idr = recv(A, X.hex, child(X, g1.mid, [g1.mid], [A.hex], { text: 'memo' }).json ? { json: JSON.stringify({ ...tamp, id: sha256hex('memo') }), mid: 'e'.repeat(64) } : null); const first = A.svc.admit(A.inbox.get(idr)); assert.deepEqual(first, A.svc.admit(A.inbox.get(idr)));
});

t('restricted thread: flagged, never holds on / sends to / serves an unauthorized participant', () => {
  const { A, X } = pair();
  const U = mkPeer('U');                                              // NOT authorized
  const g = genesis(X, [A.hex, X.hex, U.hex], [A.hex]);
  const rg = recvStep(A, X.hex, g);
  assert.equal(rg.action, 'deliver'); assert.deepEqual(rg.flags, [`unauthorized_participants:${hex8(U.hex)}`]);
  // U's own message arrived directly and was DENIED by the classifier (never admitted)
  const mu = child(U, g.mid, [g.mid], [A.hex]);
  const idu = A.inbox.put({ id: sha256hex('wrapU'), type: 'dm', from: U.hex, to: A.hex, content: mu.json, wrap_created_at: 1 }, { route: 'live' }).id;
  A.inbox.stage(idu, 'classified'); A.inbox.stage(idu, 'denied', { reason: 'registry_denied' });
  const m2 = child(X, g.mid, [g.mid, mu.mid], [A.hex]);
  const r2 = recvStep(A, X.hex, m2);
  assert.equal(r2.action, 'deliver', 'must not hold on the unauthorized participant\'s message');
  assert.ok(!r2.thread.gap); assert.ok(r2.flags.includes(`unauthorized_participants:${hex8(U.hex)}`));
  const ctx = A.svc.promptContext(A.inbox.get(A.inbox.list((r) => r.envelopeId === m2.mid)[0].id));
  assert.deepEqual(ctx.unauthorizedParticipants, [hex8(U.hex)]);
  assert.deepEqual(ctx.participants.find((p) => p.id8 === hex8(U.hex)), { id8: hex8(U.hex), self: false, authorized: false });
  // never sends to them
  assert.throws(() => A.svc.createMessage({ tid: g.mid, to: [X.hex], text: 'hi' }), (e) => e.code === 'unauthorized_participants' && e.message.includes(hex8(U.hex)));
  assert.equal(outboxBy(A).length, 0);
  // never serves them, even though they are a participant
  const out = A.svc.processControl(ctlRec(U.hex, syncBody(g.mid)));
  assert.deepEqual([out.handled, out.out.length], [true, 0]);
  assert.equal(A.svc.stats().restrictedThreads, 1);
  // a reply is still possible to the (authorized) addressee but is never fanned out to U
  const rep = A.svc.prepareReply(A.inbox.get(A.inbox.list((r) => r.envelopeId === m2.mid)[0].id), 'ok');
  assert.deepEqual(rep.recipients, [X.hex]);
});

t('context policy: to excludes me, catch-up (age / delivered descendant), merge kind', () => {
  const { A, X, clk } = pair();
  const Y = mkPeer('Y'); A.reg.set.add(Y.hex);
  // to excludes me
  const g = genesis(X, [A.hex, X.hex, Y.hex], [Y.hex]);
  const rg = recvStep(A, X.hex, g); assert.equal(rg.action, 'context'); assert.equal(A.inbox.get(A.inbox.list(() => true)[0].id).state, 'context_only');
  // merge kind => context (even when verdict says so and `to` is irrelevant)
  const mm = bm(X, { kind: 'a2a.thread.merge', tid: g.mid, to: [], parents: [g.mid], text: '', receipts: false });
  assert.equal(recvStep(A, X.hex, mm, { verdictKind: 'a2a.thread.merge' }).action, 'context');
  // addressed message after context parents: deliver (context_only counts as delivered for the gate)
  const m1 = child(X, g.mid, [g.mid, mm.mid], [A.hex]);
  assert.equal(recvStep(A, X.hex, m1).action, 'deliver');
  // age alone never demotes: an addressed HEAD that sat in the queue longer than catchUpSec still wakes
  const m2 = child(X, g.mid, [m1.mid], [A.hex]); const id2 = recv(A, X.hex, m2);
  clk.t += 3601 * 1000;
  const r2 = step(A, id2); assert.equal(r2.action, 'deliver'); assert.ok(!r2.flags.includes('catch_up'));
  // catch-up by delivered descendant (not late): its parent slot was budget-bypassed earlier
  const B = pair().A; const X2 = mkPeer('X2'); B.reg.set.add(X2.hex);
  const g2 = genesis(X2, [B.hex, X2.hex], [B.hex]); recvStep(B, X2.hex, g2);
  const real = child(X2, g2.mid, [g2.mid], [B.hex], { text: 'the real parent' });
  for (let i = 0; i < 8; i++) recvStep(B, X2.hex, child(X2, g2.mid, [sha256hex(`fz${i}`)], [B.hex]));
  const c9 = recvStep(B, X2.hex, child(X2, g2.mid, [real.mid], [B.hex]));
  assert.deepEqual([c9.action, c9.flags.includes('gap_budget')], ['deliver', true]);
  const late = recvStep(B, X2.hex, real);
  assert.equal(late.action, 'context'); assert.ok(!late.thread.late); assert.ok(late.flags.includes('catch_up'));
});

t('15+ concurrent heads: createMessage emits merge message(s); final message has <= 16 parents', () => {
  const { A, X } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
  for (let i = 0; i < 20; i++) assert.equal(recvStep(A, X.hex, child(X, g.mid, [g.mid], [A.hex], { text: `h${i}` })).action, 'deliver');
  assert.equal(view(A, g.mid).heads.length, 20);
  const r = A.svc.createMessage({ tid: g.mid, to: [X.hex], text: 'merge it' });
  assert.ok(r.merges.length >= 1);
  const v = validateEnvelope(r.json, { transportSender: A.hex }); assert.ok(v.ok); assert.ok(v.msg.parents.length <= 16);
  const gr = new ThreadGraph(g.mid); for (const rec of A.store.listMessages(g.mid)) gr.addMessage(rec.msg);
  assert.deepEqual(gr.heads(), [r.mid]);                              // single head: everything is covered
  for (const mm of r.merges) { const m = gr.get(mm); assert.equal(m.kind, 'a2a.thread.merge'); assert.equal(m.to.length, 0); assert.ok(A.store.getOutManifest(g.mid, mm)); }
  assert.equal(outboxBy(A, 'thread-msg').length, r.merges.length + 1);
});

function bigThread(A, X, n, textLen) {
  const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
  const mids = [g.mid]; let prev = g.mid;
  for (let i = 0; i < n; i++) { const m = child(X, g.mid, [prev], [A.hex], { text: `${i}`.padEnd(textLen, 'x') }); recvStep(A, X.hex, m); mids.push(m.mid); prev = m.mid; }
  return { g, mids };
}

t('processControl SYNC: served to an authorized participant (oldest-first, <=34000 B/batch, paginated); silent otherwise', () => {
  const { A, X, clk } = pair();
  const { g, mids } = bigThread(A, X, 90, 3000);
  const seen = []; let guard = 0; let cursor;
  for (;;) {
    clk.t += 11000;
    const o = A.svc.processControl(ctlRec(X.hex, syncBody(g.mid, cursor ? { cursor } : {})));
    assert.ok(o.handled);
    if (!o.out.length) break;
    assert.ok(o.out.length <= 5);
    for (const [i, d] of o.out.entries()) {
      assert.ok(Buffer.byteLength(d.body) <= LIMITS.MAX_BATCH_BYTES, 'batch too large');
      const b = JSON.parse(d.body); assert.equal(b.kind, 'a2a.thread.batch'); assert.equal(b.part, i + 1); assert.equal(b.of, o.out.length); assert.equal(d.to, X.hex); assert.equal(d.kind, 'thread-ctl');
      for (const raw of b.messages) seen.push(validateEnvelope(raw).msg.mid);
      cursor = b.cursor;
    }
    assert.equal(cursor === undefined, JSON.parse(o.out.at(-1).body).cursor === undefined);
    if (++guard > 6) break;
    if (!cursor) break;
  }
  assert.deepEqual(seen, mids);                                      // complete, oldest first, no duplicates
  assert.ok(guard >= 2, 'expected pagination');
  assert.ok(outboxBy(A, 'thread-ctl').length >= 3);
  // heads that already cover everything => nothing
  clk.t += 11000;
  assert.equal(A.svc.processControl(ctlRec(X.hex, syncBody(g.mid, { heads: [mids.at(-1)] }))).out.length, 0);
  // rate limited: a second request within 10 s is silent
  clk.t += 11000; assert.ok(A.svc.processControl(ctlRec(X.hex, syncBody(g.mid))).out.length > 0);
  clk.t += 2000; assert.equal(A.svc.processControl(ctlRec(X.hex, syncBody(g.mid))).out.length, 0);
});

t('processControl SYNC: silent for non-participant, unauthorized, unknown thread, invalid, ignored; global limit', () => {
  const { A, X, clk } = pair();
  const Y = mkPeer('Y'); A.reg.set.add(Y.hex); const Z = mkPeer('Z');
  const { g } = bigThread(A, X, 2, 10);
  clk.t += 11000;
  for (const [who, tid] of [[Y.hex, g.mid], [Z.hex, g.mid], [X.hex, 'e'.repeat(64)]]) {
    const o = A.svc.processControl(ctlRec(who, syncBody(tid)));
    assert.deepEqual([o.handled, o.out.length], [true, 0]);
  }
  assert.equal(A.svc.processControl(ctlRec(X.hex, { ...syncBody(g.mid), heads: ['zz'] })).out.length, 0);
  assert.equal(outboxBy(A).length, 0);
  assert.ok(A.svc.processControl(ctlRec(X.hex, syncBody(g.mid))).out.length > 0);
  // global limit: 20/min across (requester, tid) pairs
  const A2 = pair({ serveMaxPerMin: 2 }); const g2 = bigThread(A2.A, A2.X, 1, 5).g;
  const peers = [mkPeer('p1'), mkPeer('p2'), mkPeer('p3')];
  const gthreads = peers.map((p) => { A2.A.reg.set.add(p.hex); const gg = genesis(p, [A2.A.hex, p.hex], [A2.A.hex]); recvStep(A2.A, p.hex, gg); return gg; });
  A2.clk.t += 11000;
  const served = peers.map((p, i) => A2.A.svc.processControl(ctlRec(p.hex, syncBody(gthreads[i].mid))).out.length > 0);
  assert.deepEqual(served, [true, true, false]); void g2;
});

t('processControl BATCH: verified entries are injected as thread-recovery spool records, rescan marker touched', () => {
  const clk = { t: Date.now() }; const X = mkPeer('X'); const Y = mkPeer('Y');
  const A = mkAgent('A', clk, { authorized: [X.hex, Y.hex] });
  const g = genesis(X, [A.hex, X.hex, Y.hex], [A.hex, Y.hex]);
  recvStep(A, X.hex, g);
  const m1 = child(X, g.mid, [g.mid], [A.hex]); const m2 = child(X, g.mid, [m1.mid], [A.hex]);
  const own = A.svc.createMessage({ tid: g.mid, to: [X.hex], text: 'mine' });
  const batch = { a2a: 1, kind: 'a2a.thread.batch', rid: 'rid00000099', tid: g.mid, messages: [m1.json, m2.json, g.json, own.json], part: 1, of: 1 };
  const out = A.svc.processControl(solicited(A, Y.hex, batch));
  assert.equal(out.handled, true); assert.equal(out.ingested, 2);       // g is a dup, ours is never injected
  assert.ok(existsSync(join(A.root, 'rescan')));
  for (const m of [m1, m2]) { const r = A.inbox.get(m.mid); assert.equal(r.route, 'thread-recovery'); assert.equal(r.from, X.hex); assert.equal(r.body, m.json); assert.equal(r.state, 'received'); }
  assert.equal(A.inbox.get(own.mid), null);
  // the injected records flow through the (simulated) classifier and the gate
  for (const m of [m1, m2]) { A.inbox.stage(m.mid, 'classified'); A.inbox.stage(m.mid, 'queued', { verdict: { wake: true, kind: 'a2a.message' } }); }
  const log = drain(A);
  assert.deepEqual(log.map((l) => [l.env, l.r.action]), [[m1.mid, 'context'], [m2.mid, 'deliver']]);   // m1 superseded by its queued descendant m2
  // idempotent: the same batch again injects nothing
  assert.equal(A.svc.processControl(solicited(A, Y.hex, batch)).ingested, 0);
  // from a non-participant / unauthorized sender: dropped
  const Z = mkPeer('Z'); A.reg.set.add(Z.hex);
  assert.equal(A.svc.processControl(solicited(A, Z.hex, { ...batch, rid: 'rid00000098', messages: [child(X, g.mid, [g.mid], [A.hex], { text: 'q' }).json] })).ingested, 0);
});

t('BATCH: invalid entries strike the responder; 3 strikes => ignored for an hour', () => {
  const clk = { t: Date.now() }; const X = mkPeer('X'); const Y = mkPeer('Y');
  const A = mkAgent('A', clk, { authorized: [X.hex, Y.hex] });
  const g = genesis(X, [A.hex, X.hex, Y.hex], [A.hex]); recvStep(A, X.hex, g);
  const mk = (i) => { const m = child(X, g.mid, [g.mid], [A.hex], { text: `s${i}` }); const e = JSON.parse(m.json); e.text = 'tampered'; return JSON.stringify(e); };
  for (let i = 1; i <= 3; i++) {
    const o = A.svc.processControl(solicited(A, Y.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: `rid0000000${i}`, tid: g.mid, messages: [mk(i)], part: 1, of: 1 }));
    assert.equal(o.ingested, 0);
  }
  assert.ok(A.store.getPeer(Y.hex).ignoredUntil > clk.t); assert.equal(A.svc.stats().ignoredPeers, 1);
  const good = child(X, g.mid, [g.mid], [A.hex], { text: 'good' });
  const o = A.svc.processControl(solicited(A, Y.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: 'rid00000010', tid: g.mid, messages: [good.json], part: 1, of: 1 }));
  assert.deepEqual([o.ingested, o.reason], [0, 'ignored_peer']);
  assert.equal(A.svc.processControl(ctlRec(Y.hex, syncBody(g.mid))).out.length, 0);
  clk.t += 3601000;
  assert.equal(A.svc.processControl(solicited(A, Y.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: 'rid00000011', tid: g.mid, messages: [good.json], part: 1, of: 1 })).ingested, 1);
});

t('revoked author forwarded by an authorized peer: injected, classified by the pipeline (skipped), resolves OPAQUE without re-request', () => {
  const clk = { t: Date.now() }; const X = mkPeer('X'); const Y = mkPeer('Y');
  const A = mkAgent('A', clk, { authorized: [X.hex, Y.hex] });
  const g = genesis(X, [A.hex, X.hex, Y.hex], [A.hex]); recvStep(A, X.hex, g);
  const mx = child(X, g.mid, [g.mid], [A.hex], { text: 'from X, later revoked' });
  A.reg.set.delete(X.hex);                                             // X revoked
  const o = A.svc.processControl(solicited(A, Y.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: 'rid00000020', tid: g.mid, messages: [mx.json], part: 1, of: 1 }));
  assert.equal(o.ingested, 1);
  A.inbox.stage(mx.mid, 'classified'); A.inbox.stage(mx.mid, 'skipped', { reason: 'registry_denied' });   // existing pipeline decides
  const my = child(Y, g.mid, [mx.mid], [A.hex], { text: 'Y builds on X' });
  const r = recvStep(A, Y.hex, my);
  assert.equal(r.action, 'deliver'); assert.ok(!r.thread.gap);
  const tk = A.svc.tick(); assert.equal(tk.sent, 0);
  assert.equal(outboxBy(A).length, 0);
});

t('tick(): recovery asks the citing sender first, then others sequentially; negative cache; max rounds; backfill file', () => {
  const clk = { t: Date.now() }; const X = mkPeer('X'); const Y = mkPeer('Y');
  const A = mkAgent('A', clk, { authorized: [X.hex, Y.hex], cfg: { gapTimeoutSec: 100000 } });
  const g = genesis(X, [A.hex, X.hex, Y.hex], [A.hex]); recvStep(A, X.hex, g);
  const m1 = child(X, g.mid, [g.mid], [A.hex]); const m2 = child(X, g.mid, [m1.mid], [A.hex]);
  assert.equal(recvStep(A, X.hex, m2).action, 'hold');
  const asks = () => outboxBy(A, 'thread-ctl').map((o) => ({ to: o.to, b: JSON.parse(o.body) }));
  assert.deepEqual(A.svc.tick(), { sent: 0, lost: 0, resent: 0, backfill: false });   // jitter: not yet due at t0 (or at most due: see below)
  clk.t += 3000;
  let r = A.svc.tick(); assert.equal(r.sent, 1);
  assert.deepEqual(asks().map((a) => a.to), [X.hex]);                       // the sender of the citing message first
  assert.deepEqual(asks()[0].b.want, [m1.mid]); assert.equal(asks()[0].b.tid, g.mid); assert.equal(asks()[0].b.kind, 'a2a.thread.sync');
  assert.ok(validateEnvelope === validateEnvelope);
  assert.equal(A.svc.tick().sent, 0);                                         // spacing + negative cache
  clk.t += 11000; assert.equal(A.svc.tick().sent, 0);                         // Y is not thread-capable (never sent a valid header)
  A.store.setPeer(Y.hex, { capable: true });
  r = A.svc.tick(); assert.equal(r.sent, 1);
  assert.deepEqual(asks().map((a) => a.to), [X.hex, Y.hex]);
  clk.t += 11000; assert.equal(A.svc.tick().sent, 0);                         // both negative-cached for 10 minutes
  // backfill request: unresolved >= 15 s; rate limited; window <= 7 days
  const bf = join(A.store.threadsDir, 'backfill-request.json');
  assert.ok(existsSync(bf));
  const b1 = JSON.parse(readFileSync(bf, 'utf-8'));
  assert.ok(b1.since <= Math.floor(clk.t / 1000) && b1.since >= Math.floor(clk.t / 1000) - 7 * 86400);
  const first = b1.requestedAt;
  clk.t += 5000; assert.equal(A.svc.tick().backfill, false); assert.equal(JSON.parse(readFileSync(bf, 'utf-8')).requestedAt, first);
  clk.t += 31000; assert.equal(A.svc.tick().backfill, false, 'same placeholder set: at most one backfill per hour');
  clk.t += 3600000; assert.equal(A.svc.tick().backfill, true); assert.ok(JSON.parse(readFileSync(bf, 'utf-8')).requestedAt > first);
  // rounds continue every 10 min, capped at maxRounds (5) per placeholder
  let total = asks().length;
  for (let i = 0; i < 12; i++) { clk.t += 601000; total += A.svc.tick().sent; }
  assert.equal(total, 5);
  assert.equal(asks().length, 5);
  assert.deepEqual(asks().slice(0, 3).map((a) => a.to), [X.hex, Y.hex, X.hex]);
});

t('tick(): no recovery asks to unauthorized or ignored peers; unresolved genesis asks the citing sender', () => {
  const clk = { t: Date.now() }; const X = mkPeer('X');
  const A = mkAgent('A', clk, { authorized: [X.hex] });
  const g = genesis(X, [A.hex, X.hex], [A.hex]);
  const m1 = child(X, g.mid, [g.mid], [A.hex]);
  const r = recvStep(A, X.hex, m1); assert.equal(r.action, 'hold');
  assert.equal(r.thread.gap.missing.includes(g.mid), true);
  clk.t += 3000; assert.equal(A.svc.tick().sent, 1);
  const ask = JSON.parse(outboxBy(A, 'thread-ctl')[0].body); assert.deepEqual(ask.want, [g.mid]);
  A.reg.set.delete(X.hex); clk.t += 700000; assert.equal(A.svc.tick().sent, 0);
});

t('lost marking persists across a service restart and releases the held children', () => {
  const { A, X, clk } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
  const m1 = child(X, g.mid, [g.mid], [A.hex]); const m2 = child(X, g.mid, [m1.mid], [A.hex]);
  const i2 = recv(A, X.hex, m2); assert.equal(step(A, i2).action, 'hold');
  assert.ok(A.inbox.get(i2).nextAttemptAt > clk.t);
  const svc2 = new ThreadService({ a2aRoot: A.root, inbox: A.inbox, store: A.store, selfHex: A.hex, privHex: A.priv, registry: A.reg, now: () => clk.t });
  clk.t += 121000;
  const r = svc2.tick(); assert.equal(r.lost, 1);
  assert.ok(!(A.inbox.get(i2).nextAttemptAt > 0), 'held child released');
  assert.ok(A.store.loadPlaceholders(g.mid)[m1.mid].lostAt);
  assert.equal(svc2.tick().lost, 0);
  const d = svc2.admit(A.inbox.get(i2)); assert.equal(d.action, 'deliver'); assert.ok(d.flags.includes('gap'));
  assert.equal(svc2.stats().lostPlaceholders, 1);
});

t('tick(): resend re-arms the EXISTING outbox record (no duplicate) and stops after 3', () => {
  const { A, X, clk } = pair();
  A.store.setPeer(X.hex, { capable: true });
  const r = A.svc.createMessage({ tid: null, topic: 'T', participants: [A.hex, X.hex], to: [X.hex], text: 'hello' });
  assert.equal(outboxBy(A).length, 1);
  const sent = () => { A.inbox.outboxUpdate(r.outboxIds[0], (o) => { o.state = 'sent'; return o; }); A.store.markRecipient(r.tid, r.mid, X.hex, 'relay_accepted'); };
  sent();
  clk.t += 89000; assert.equal(A.svc.tick().resent, 0);
  clk.t += 2000; assert.equal(A.svc.tick().resent, 1);
  assert.equal(outboxBy(A).length, 1);
  const ob = outboxBy(A)[0]; assert.deepEqual([ob.state, ob.nextAttemptAt], ['pending', 0]);
  assert.equal(A.svc.tick().resent, 0);                                    // already re-armed (state pending)
  sent(); clk.t += 200000; assert.equal(A.svc.tick().resent, 0);          // backoff 300 s
  clk.t += 101000; assert.equal(A.svc.tick().resent, 1);
  sent(); clk.t += 899000; assert.equal(A.svc.tick().resent, 0);          // backoff 900 s
  clk.t += 2000; assert.equal(A.svc.tick().resent, 1);
  sent(); clk.t += 5000000; assert.equal(A.svc.tick().resent, 0);          // capped at 3
  assert.equal(outboxBy(A).length, 1);
  assert.equal(A.store.getOutManifest(r.tid, r.mid).state[X.hex].resends, 3);
  // a receipt ends it; an unauthorized recipient is never resent to
  const r2 = A.svc.createMessage({ tid: r.tid, to: [X.hex], text: 'second' });
  A.store.markRecipient(r.tid, r2.mid, X.hex, 'receipted'); clk.t += 99999000; assert.equal(A.svc.tick().resent, 0);
});

t('createMessage: signed, persisted, manifest + one outbox record per recipient with identical bytes; limits', () => {
  const { A, X, clk } = pair();
  const Y = mkPeer('Y'); A.reg.set.add(Y.hex);
  const r = A.svc.createMessage({ tid: null, topic: 'plan', participants: [A.hex, X.hex], to: [X.hex], text: 'hello' });   // 2-party: no capability needed
  const v = validateEnvelope(r.json, { transportSender: A.hex }); assert.ok(v.ok); assert.equal(v.msg.mid, r.mid); assert.equal(r.tid, r.mid);
  assert.equal(A.store.getMessage(r.tid, r.mid).raw, r.json);
  assert.deepEqual(A.store.getOutManifest(r.tid, r.mid).recipients, [X.hex]);
  const ob = outboxBy(A);
  assert.equal(ob.length, 1); assert.equal(ob[0].id, sha256hex(`${r.mid}|${X.hex}`).slice(0, 32)); assert.equal(ob[0].body, r.json); assert.equal(ob[0].kind, 'thread-msg'); assert.equal(ob[0].to, X.hex);
  assert.deepEqual(r.outboxIds, [ob[0].id]);
  // multi-party genesis requires every participant capable
  assert.throws(() => A.svc.createMessage({ topic: 'g', participants: [A.hex, X.hex, Y.hex], to: [X.hex], cc: [Y.hex], text: 'x' }), (e) => e.code === 'participants_not_capable');
  A.store.setPeer(X.hex, { capable: true }); A.store.setPeer(Y.hex, { capable: true });
  const m = A.svc.createMessage({ topic: 'g', participants: [A.hex, X.hex, Y.hex], to: [X.hex], cc: [Y.hex], text: 'x' });
  assert.deepEqual(m.recipients.sort(), [X.hex, Y.hex].sort());
  assert.ok(outboxBy(A).filter((o) => o.msgId === m.mid).every((o) => o.body === m.json));
  assert.equal(validateEnvelope(m.json).msg.to.length, 1);
  // follow-up on the thread parents the previous message; re must be known
  const f = A.svc.createMessage({ tid: m.tid, to: [Y.hex], text: 'follow-up' });
  assert.deepEqual(validateEnvelope(f.json).msg.parents, [m.mid]);
  assert.throws(() => A.svc.createMessage({ tid: m.tid, to: [Y.hex], text: 'z', re: 'a'.repeat(64) }), (e) => e.code === 'bad_re');
  assert.throws(() => A.svc.createMessage({ tid: 'f'.repeat(64), to: [Y.hex], text: 'z' }), (e) => e.code === 'unknown_thread');
  assert.throws(() => A.svc.createMessage({ tid: m.tid, to: [A.hex], text: 'z' }), (e) => e.code === 'bad_to');
  // unauthorized participant: error, nothing written
  const U = mkPeer('U'); const before = outboxBy(A).length;
  assert.throws(() => A.svc.createMessage({ topic: 'u', participants: [A.hex, U.hex], to: [U.hex], text: 'x' }), (e) => e.code === 'unauthorized_participants' && e.message.includes(hex8(U.hex)));
  assert.equal(outboxBy(A).length, before);
  // no private key => cannot create
  const B = mkAgent('B', clk, { noKey: true, authorized: [X.hex] });
  assert.throws(() => B.svc.createMessage({ topic: 'x', participants: [B.hex, X.hex], to: [X.hex], text: 'x' }), (e) => e.code === 'no_key');
  // budget overflow => visible rejection, not a crash
  A.store.budgetOk = () => ({ ok: false, reason: 'total' });
  assert.throws(() => A.svc.createMessage({ topic: 'b', participants: [A.hex, X.hex], to: [X.hex], text: 'x' }), (e) => e.code === 'budget_exceeded');
  const g = genesis(X, [A.hex, X.hex], [A.hex], { text: 'over budget' });
  const rr = recvStep(A, X.hex, g);
  assert.equal(rr.action, 'skip'); assert.ok(rr.flags.some((x) => x.startsWith('thread_budget:')));
});

t('prepareReply: pinned create-once, idempotent, fan-out kinds, addressee must be authorized', () => {
  const clk = { t: Date.now() }; const X = mkPeer('X'); const Y = mkPeer('Y');
  const A = mkAgent('A', clk, { authorized: [X.hex, Y.hex] });
  const g = genesis(X, [A.hex, X.hex, Y.hex], [A.hex]);
  const id = recv(A, X.hex, g); assert.equal(step(A, id).action, 'deliver');
  const rec = A.inbox.get(id);
  const a = A.svc.prepareReply(rec, 'first answer');
  assert.equal(a.pinned, 'new');
  const v = validateEnvelope(a.json, { transportSender: A.hex }); assert.ok(v.ok);
  assert.deepEqual([v.msg.kind, v.msg.to, v.msg.re, v.msg.parents], ['a2a.reply', [X.hex], g.mid, [g.mid]]);
  const b = A.svc.prepareReply(rec, 'a different answer after a crash');
  assert.deepEqual([b.pinned, b.mid, b.json], ['existing', a.mid, a.json]);
  const ob = outboxBy(A);
  assert.equal(ob.length, 2);
  assert.deepEqual(ob.map((o) => [o.to, o.kind]).sort(), [[X.hex, 'reply'], [Y.hex, 'reply_cc']].sort());
  assert.ok(ob.every((o) => o.body === a.json && o.id === sha256hex(`${a.mid}|${o.to}`).slice(0, 32)));
  assert.equal(ob.find((o) => o.kind === 'reply').msgId, rec.id);
  assert.equal(A.store.getReplyPin(g.mid, g.mid).mid, a.mid);
  assert.equal(A.store.listMessages(g.mid).filter((m) => m.msg.kind === 'a2a.reply').length, 1);
  // crash after the pin, before the outbox: recover re-creates the missing pieces, same mid
  const r2 = child(X, g.mid, [g.mid], [A.hex]); const id2 = recv(A, X.hex, r2); step(A, id2);
  const orig = A.inbox.outboxPut.bind(A.inbox); let boom = true;
  A.inbox.outboxPut = (o) => { if (boom) { boom = false; throw new Error('crash'); } return orig(o); };
  assert.throws(() => A.svc.prepareReply(A.inbox.get(id2), 'answer 2'), /crash/);
  const pinned = A.store.getReplyPin(g.mid, r2.mid); assert.ok(pinned);
  const again = A.svc.prepareReply(A.inbox.get(id2), 'ignored text'); assert.equal(again.mid, pinned.mid); assert.equal(again.pinned, 'existing');
  assert.equal(outboxBy(A).length, 4);
  assert.ok(outboxBy(A).some((o) => o.id === sha256hex(`${pinned.mid}|${Y.hex}`).slice(0, 32) && o.kind === 'reply_cc'));
  assert.equal(A.store.listMessages(g.mid).filter((m) => m.msg.kind === 'a2a.reply').length, 2);
  // unauthorized addressee => error
  const r3 = child(X, g.mid, [g.mid], [A.hex], { text: 'r3' }); const id3 = recv(A, X.hex, r3); step(A, id3);
  A.reg.set.delete(X.hex);
  assert.throws(() => A.svc.prepareReply(A.inbox.get(id3), 'x'), (e) => e.code === 'unauthorized_participants');
});

t('promptContext: safe tokens, last N delivered excerpts, control chars stripped', () => {
  const { A, X } = pair({ contextMessages: 3 });
  const g = genesis(X, [A.hex, X.hex], [A.hex], { text: 'genesis\u0007text' });
  recvStep(A, X.hex, g);
  let prev = g.mid; let last;
  for (let i = 0; i < 5; i++) { const m = child(X, g.mid, [prev], [A.hex], { text: `line1\nline2\u0000\u001b[31m ${'y'.repeat(400)} ${i}` }); last = m; recvStep(A, X.hex, m); prev = m.mid; }
  const rec = A.inbox.list((r) => r.envelopeId === last.mid)[0];
  const c = A.svc.promptContext(rec);
  assert.equal(c.tid, g.mid); assert.equal(c.topic, 'topic');
  assert.deepEqual(c.participants.map((p) => [p.self, p.authorized]).sort(), [[false, true], [true, true]]);
  assert.equal(c.this.mid8, hex8(last.mid)); assert.deepEqual(c.this.parents, [hex8(c.recent[2].mid8 === undefined ? '' : prevMid(A, g.mid, last.mid))]);
  assert.equal(c.recent.length, 3);
  for (const r of c.recent) { assert.ok(r.excerpt.length <= 300); assert.ok(!/[\u0000-\u001f]/.test(r.excerpt)); assert.match(r.mid8, /^[0-9a-f]{8}$/); }
  assert.deepEqual(c.flags, []);
  const only = A.svc.promptContext(A.inbox.list((r) => r.envelopeId === g.mid)[0]); assert.equal(only.recent.length, 0);
  assert.equal(only.recent.length, 0);
});
function prevMid(A, tid, mid) { return A.store.getMessage(tid, mid).msg.parents[0]; }

t('cross-process createMessage on one thread: no lost update, serialised parents, exact fan-out', async () => {
  const { A, X } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
  const N = 6;
  await Promise.all([runChild(A.root, X.hex, g.mid, N, 'c1'), runChild(A.root, X.hex, g.mid, N, 'c2')]);
  const mine = A.store.listMessages(g.mid).filter((m) => m.msg.author === A.hex);
  assert.equal(mine.length, 2 * N);
  assert.equal(new Set(mine.map((m) => m.msg.mid)).size, 2 * N);
  assert.deepEqual(new Set(mine.map((m) => m.msg.text)).size, 2 * N);
  const gr = new ThreadGraph(g.mid); for (const rec of A.store.listMessages(g.mid)) gr.addMessage(rec.msg);
  assert.equal(gr.heads().length, 1);                                    // the lock serialised them: one linear chain
  for (const m of mine) assert.ok(m.msg.parents.length >= 1);
  const sizes = mine.map((m) => gr.ancestors(m.msg.mid).length).sort((a, b) => a - b);
  assert.deepEqual(sizes, Array.from({ length: 2 * N }, (_, i) => i + 1));
  assert.equal(outboxBy(A, 'thread-msg').length, 2 * N);
  assert.equal(A.store.listOutManifests(g.mid).length, 2 * N);
});

t('wake amplification: 8 agents, genesis to one + cc 6, one reply => exactly the addressee wakes', () => {
  const clk = { t: Date.now() };
  const names = [...Array(8).keys()].map((i) => `N${i}`);
  const peers = names.map(mkPeer);
  const agents = names.map((n) => mkAgent(n, clk, { authorized: peers.map((p) => p.hex).filter((h) => h !== peers[names.indexOf(n)].hex) }));
  for (const a of agents) for (const p of peers) if (p.hex !== a.hex) a.store.setPeer(p.hex, { capable: true });
  const [a0, a1, ...rest] = agents;
  const g = a0.svc.createMessage({ topic: 'standup', participants: peers.map((p) => p.hex), to: [a1.hex], cc: rest.map((a) => a.hex), text: 'who is on call?' });
  assert.equal(g.recipients.length, 7);
  const counts = { deliver: 0, context: 0 }; const ids = {};
  const built = { json: g.json, mid: g.mid };
  for (const a of agents.slice(1)) { const id = recv(a, a0.hex, built); ids[a.name] = id; const r = step(a, id); counts[r.action]++; assert.equal(r.action, a === a1 ? 'deliver' : 'context'); }
  assert.deepEqual(counts, { deliver: 1, context: 6 });
  const rep = a1.svc.prepareReply(a1.inbox.get(ids.N1), 'it is N3');
  assert.equal(rep.recipients.length, 7);
  const rb = { json: rep.json, mid: rep.mid };
  const c2 = { deliver: 0, context: 0 };
  for (const a of agents) { if (a === a1) continue; const id = recv(a, a1.hex, rb); const r = step(a, id); c2[r.action]++; assert.equal(r.action, a === a0 ? 'deliver' : 'context'); }
  assert.deepEqual(c2, { deliver: 1, context: 6 });
  const total = agents.reduce((n, a) => n + a.actions.filter((x) => x.action === 'deliver').length, 0);
  assert.equal(total, 2);
  // the a0 wake sees thread context incl. the earlier genesis it authored
  const ctx = a0.svc.promptContext(a0.inbox.list((r) => r.envelopeId === rep.mid)[0]);
  assert.deepEqual(ctx.recent.map((r) => r.mid8), [hex8(g.mid)]);
  assert.equal(ctx.participants.filter((p) => p.self).length, 1);
});

t('stats()', () => {
  const { A, X } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
  const m2 = child(X, g.mid, [sha256hex('nope')], [A.hex]); recvStep(A, X.hex, m2);
  const s = A.svc.stats(); assert.equal(s.threads, 1); assert.equal(s.held, 1); assert.equal(s.lostPlaceholders, 0);
});


// ================================================================ review fixes (Astra + Opus): regression tests
const mkBig = (peer, tid, parents, to, targetBytes = LIMITS.MAX_ENVELOPE_BYTES - 50) => {         // an envelope of ~targetBytes (control chars cost 6 B each)
  let best = null;
  for (let c = 0; c < 4000; c += 20) {
    try { const b = buildMessage({ privHex: peer.priv, ts: T0 + (seq++) * 10, kind: 'a2a.message', tid, parents, to, text: 'x'.repeat(16000 - c) + '\u0001'.repeat(c) }); if (Buffer.byteLength(b.json) <= targetBytes) best = b; else break; } catch { break; }
  }
  return best;
};
const classify = (A) => { for (const r of A.inbox.list((x) => x.state === 'received' && x.route === 'thread-recovery')) { A.inbox.stage(r.id, 'classified'); A.inbox.stage(r.id, 'queued', { verdict: { wake: true, kind: 'a2a.message', skill: '' } }); } };

t('FIX1 createMessage: parents never include stored-but-queued/held foreign messages => the held child still wakes', () => {
  const { A, X } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
  const P = child(X, g.mid, [g.mid], [A.hex]); const m1 = child(X, g.mid, [P.mid], [A.hex]);
  assert.equal(recvStep(A, X.hex, m1).action, 'hold');                     // parent P not here yet
  const post = A.svc.createMessage({ tid: g.mid, to: [X.hex], text: 'operator post' });
  const parents = validateEnvelope(post.json, { transportSender: A.hex }).msg.parents;
  assert.deepEqual(parents, [g.mid], 'the held child is not a parent yet');
  assert.equal(recvStep(A, X.hex, P).action, 'context', 'P is superseded by its queued, addressed child');
  const log = drain(A);
  assert.deepEqual(log.map((l) => [l.env, l.r.action]), [[m1.mid, 'deliver']], 'the child is still woken (old: context/catch_up)');
});

t('FIX2 catch-up never demotes an addressed head; first admit persisted; held time does not count', () => {
  const { A, X, clk } = pair({ catchUpSec: 100, gapTimeoutSec: 20 });
  const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
  // (a) worker down for > catchUpSec, then restart
  const m = child(X, g.mid, [g.mid], [A.hex]); const idm = recv(A, X.hex, m);
  clk.t += 2 * 3600 * 1000;
  const r = step(A, idm); assert.equal(r.action, 'deliver'); assert.ok(!r.flags.includes('catch_up'));
  assert.equal(A.inbox.get(idm).threadFirstAdmitAt, clk.t);
  // (b) held behind a pending parent for the whole bound, then released (fresh agent: ledger timestamps use the real clock)
  const P2 = pair({ catchUpSec: 100, gapTimeoutSec: 20 }); const A2 = P2.A; const clk2 = P2.clk; const X3 = P2.X;
  const gb = genesis(X3, [A2.hex, X3.hex], [A2.hex]); recvStep(A2, X3.hex, gb);
  const p1 = child(X3, gb.mid, [gb.mid], [A2.hex]); const c2 = child(X3, gb.mid, [p1.mid], [A2.hex]);
  const idp = recv(A2, X3.hex, p1); const idc = recv(A2, X3.hex, c2);
  const t0 = clk2.t;
  assert.equal(step(A2, idc).action, 'hold');
  clk2.t += 95 * 1000;
  assert.equal(step(A2, idp).action, 'context');                           // superseded by the queued child c2 (never by age)
  clk2.t += 6 * 1000;                                                      // > catchUpSec since the child was first admitted
  const rc = step(A2, idc); assert.equal(rc.action, 'deliver'); assert.ok(!rc.flags.includes('catch_up'));
  assert.equal(A2.inbox.get(idc).threadFirstAdmitAt, t0, 'first admit is stable across passes');
});

t('FIX2c true catch-up: addressed message with a delivered descendant is context', () => {
  const B = pair().A; const X2 = mkPeer('X2'); B.reg.set.add(X2.hex);
  const g2 = genesis(X2, [B.hex, X2.hex], [B.hex]); recvStep(B, X2.hex, g2);
  const real = child(X2, g2.mid, [g2.mid], [B.hex], { text: 'the real parent' });
  for (let i = 0; i < 8; i++) recvStep(B, X2.hex, child(X2, g2.mid, [sha256hex(`fz${i}`)], [B.hex]));
  recvStep(B, X2.hex, child(X2, g2.mid, [real.mid], [B.hex]));
  const late = recvStep(B, X2.hex, real);
  assert.equal(late.action, 'context'); assert.ok(late.flags.includes('catch_up'));
});

t('FIX3 never store or reply into a thread we are not a participant of', () => {
  const { A, X } = pair(); const Y = mkPeer('Y');
  const g = genesis(X, [X.hex, Y.hex], [Y.hex]);                           // A is not named
  const r = recvStep(A, X.hex, g);
  assert.deepEqual([r.action, r.flags], ['plain', ['thread_invalid:self_not_participant']]);
  assert.ok(!A.store.hasThread(g.mid) && !A.store.hasMessage(g.mid, g.mid), 'rejected BEFORE anything is stored');
  // a later message of a thread whose genesis we know but are not in: also never stored
  A.store.putThreadMeta(g.mid, { topic: 'topic', participants: [X.hex, Y.hex], author: X.hex, ts: 1 });
  A.store.putMessage(validateEnvelope(g.json).msg, g.json, { route: 'x', receivedAt: 1 });
  const m = child(X, g.mid, [g.mid], [Y.hex]);
  assert.equal(recvStep(A, X.hex, m).action, 'plain'); assert.ok(!A.store.hasMessage(g.mid, m.mid));
  // reply / post paths refuse too
  A.store.putMessage(validateEnvelope(m.json).msg, m.json, { route: 'x', receivedAt: 1 });
  assert.throws(() => A.svc.prepareReply({ id: 'r1', from: X.hex, body: m.json }, 'hi'), (e) => e.code === 'not_participant');
  assert.throws(() => A.svc.createMessage({ tid: g.mid, to: [X.hex], text: 'x' }), (e) => e.code === 'not_participant');
  assert.equal(outboxBy(A).length, 0); assert.equal(A.store.getReplyPin(g.mid, m.mid), null);
});

t('FIX4 canSendTo requires the chat capability: send, reply, serve, ingest, recovery asks and resend all honour it', () => {
  const { A, X, clk } = pair();
  assert.equal(A.svc.canSendTo(X.hex), true);
  A.reg.caps.set(X.hex, ['read-status']);
  assert.equal(A.svc.canSendTo(X.hex), false); assert.equal(A.svc.canSendTo('nothex'), false);
  assert.throws(() => A.svc.createMessage({ to: [X.hex], text: 'hi' }), (e) => e.code === 'unauthorized_participants');
  A.reg.caps.delete(X.hex);
  const g = genesis(X, [A.hex, X.hex], [A.hex]); const idg = recv(A, X.hex, g); step(A, idg);
  const bg = A.svc.createMessage({ tid: g.mid, to: [X.hex], text: 'one' });
  const m1 = child(X, g.mid, [g.mid], [A.hex]); const idm = recv(A, X.hex, m1); step(A, idm);
  A.reg.caps.set(X.hex, []);                                               // chat revoked, still registry-authorized
  assert.throws(() => A.svc.prepareReply(A.inbox.get(idm), 'r'), (e) => e.code === 'unauthorized_participants');
  assert.equal(A.svc.processControl(ctlRec(X.hex, syncBody(g.mid))).reason, 'unauthorized');
  assert.equal(A.svc.processControl(solicited(A, X.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: 'rid00000500', tid: g.mid, messages: [child(X, g.mid, [g.mid], [A.hex]).json], part: 1, of: 1 })).reason, 'unauthorized');
  // restricted thread: flagged
  assert.ok(A.svc.promptContext(A.inbox.get(idm)).unauthorizedParticipants.length === 1);
  // resend is not re-armed to a peer without chat
  A.reg.caps.delete(X.hex); A.store.setPeer(X.hex, { capable: true });
  A.store.markRecipient(g.mid, bg.mid, X.hex, 'relay_accepted');
  A.reg.caps.set(X.hex, []);
  clk.t += 200 * 1000; assert.equal(A.svc.tick().resent, 0);
  A.reg.caps.delete(X.hex); clk.t += 5 * 1000; assert.equal(A.svc.tick().resent, 1, 'with chat again it is re-armed');
  // recovery asks skip a peer without chat
  const m2 = child(X, g.mid, [sha256hex('lostparent')], [A.hex]); recvStep(A, X.hex, m2);
  A.reg.caps.set(X.hex, []); const before = outboxBy(A, 'thread-ctl').length;
  clk.t += 5000; A.svc.tick(); assert.equal(outboxBy(A, 'thread-ctl').length, before);
});

t('FIX5 creation is recoverable: crash between each of the four writes, then heal() repairs (idempotent)', () => {
  const crash = (A, match) => { A.store._beforeRename = (p) => { if (p.includes(match)) throw Object.assign(new Error(`crash at ${match}`), { crash: true }); }; };   // crash:true = the process died here (no in-process abort runs)
  const settle = (A) => { A.store._beforeRename = () => {}; };
  // (1) crash before the manifest exists => nothing half-made, nothing to heal, caller may retry
  { const { A, X } = pair(); crash(A, '/out/'); assert.throws(() => A.svc.createMessage({ to: [X.hex], text: 'a' }), /crash/); settle(A);
    assert.deepEqual(A.svc.heal(), { messages: 0, outbox: 0, pins: 0 }); assert.equal(outboxBy(A).length, 0); }
  // (2) crash at the MESSAGE write (manifest exists) => heal stores the message from the manifest and queues the outbox
  { const { A, X } = pair(); const Y = mkPeer('Y'); A.reg.set.add(Y.hex); A.store.setPeer(X.hex, { capable: true }); A.store.setPeer(Y.hex, { capable: true });
    crash(A, '/msgs/'); assert.throws(() => A.svc.createMessage({ to: [X.hex], participants: [Y.hex], text: 'b' }), /crash/); settle(A);
    const man = A.store.listOutManifests()[0]; assert.ok(man && !A.store.hasMessage(man.tid, man.mid)); assert.equal(outboxBy(A).length, 0);
    assert.deepEqual(A.svc.heal(), { messages: 1, outbox: 2, pins: 0 });
    assert.ok(A.store.hasMessage(man.tid, man.mid)); assert.ok(A.store.hasThread(man.tid));
    assert.deepEqual(outboxBy(A).map((o) => o.body), [man.json, man.json]);
    assert.deepEqual(outboxBy(A).map((o) => o.to).sort(), [X.hex, Y.hex].sort());
    assert.deepEqual(A.svc.heal(), { messages: 0, outbox: 0, pins: 0 }, 'idempotent'); }
  // (3) crash on the 2nd outbox record => heal adds only the missing ones
  { const { A, X } = pair(); const Y = mkPeer('Y'); const Z = mkPeer('Z'); A.reg.set.add(Y.hex); A.reg.set.add(Z.hex);
    for (const p of [X, Y, Z]) A.store.setPeer(p.hex, { capable: true });
    const orig = A.inbox.outboxPut.bind(A.inbox); let n = 0; A.inbox.outboxPut = (r) => { if (++n === 2) throw Object.assign(new Error('crash at outbox 2'), { crash: true }); return orig(r); };
    assert.throws(() => A.svc.createMessage({ to: [X.hex], participants: [Y.hex, Z.hex], text: 'c' }), /crash/);
    A.inbox.outboxPut = orig; assert.equal(outboxBy(A).length, 1);
    assert.deepEqual(A.svc.heal(), { messages: 0, outbox: 2, pins: 0 }); assert.equal(outboxBy(A).length, 3);
    const man = A.store.listOutManifests()[0]; for (const o of outboxBy(A)) assert.equal(o.body, man.json); }
  // (4) crash at the very first write (thread meta) => nothing
  { const { A, X } = pair(); crash(A, 'thread.json'); assert.throws(() => A.svc.createMessage({ to: [X.hex], text: 'd' }), /crash/); settle(A);
    assert.deepEqual(A.svc.heal(), { messages: 0, outbox: 0, pins: 0 }); assert.deepEqual(A.store.listOutManifests(), []); }
  // (5) reply pin without manifest (crash right after the pin) => heal builds message + manifest + outbox from the pin, kinds preserved
  { const { A, X } = pair(); const Y = mkPeer('Y'); A.reg.set.add(Y.hex);
    const g = genesis(X, [A.hex, X.hex, Y.hex], [A.hex, Y.hex]); recvStep(A, X.hex, g);
    const idg = A.inbox.list(() => true)[0].id; const rec = A.inbox.get(idg);
    crash(A, '/out/'); assert.throws(() => A.svc.prepareReply(rec, 'reply'), /crash/); settle(A);
    const pin = A.store.getReplyPin(g.mid, g.mid); assert.ok(pin && pin.json); assert.equal(A.store.getOutManifest(g.mid, pin.mid), null);
    assert.ok(A.svc.replyPin(rec)); assert.equal(A.svc.replyPin({ id: 'x', from: X.hex, body: child(X, g.mid, [g.mid], [A.hex]).json }), null);
    assert.deepEqual(A.svc.heal(), { messages: 1, outbox: 2, pins: 1 });
    const obs = outboxBy(A); assert.deepEqual(obs.map((o) => o.kind).sort(), ['reply', 'reply_cc']);
    assert.equal(obs.find((o) => o.kind === 'reply').msgId, rec.id); assert.equal(obs.find((o) => o.kind === 'reply').to, X.hex);
    const again = A.svc.prepareReply(rec, 'different text'); assert.equal(again.mid, pin.mid); assert.equal(outboxBy(A).length, 2, 'the retry adds nothing');
    assert.deepEqual(A.svc.heal(), { messages: 0, outbox: 0, pins: 0 }); }
});

t('R15-1 heal: an old reply pin whose thread lock was an ownerless (unreclaimable-for-2s) lock is retried and finally repaired', async () => {
  const crash = (A, match) => { A.store._beforeRename = (p) => { if (p.includes(match)) throw Object.assign(new Error(`crash at ${match}`), { crash: true }); }; };
  const settle = (A) => { A.store._beforeRename = () => {}; };
  const { A, X } = pair(); const Y = mkPeer('Y'); A.reg.set.add(Y.hex);
  const g = genesis(X, [A.hex, X.hex, Y.hex], [A.hex, Y.hex]); recvStep(A, X.hex, g);
  const rec = A.inbox.get(A.inbox.list(() => true)[0].id);
  crash(A, '/out/'); assert.throws(() => A.svc.prepareReply(rec, 'reply'), /crash/); settle(A);
  const pin = A.store.getReplyPin(g.mid, g.mid); assert.ok(pin && pin.json); assert.equal(A.store.getOutManifest(g.mid, pin.mid), null);
  // an old ownerless thread lock (a holder killed between mkdir and the owner write)
  const lockDir = join(A.inbox.dirs.locks, `thread-${g.mid}.lock`); mkdirSync(lockDir, { recursive: true }); const old = new Date(Date.now() - 3600000); utimesSync(lockDir, old, old);
  let r = A.svc.heal(); assert.equal(r.pins, 0, 'first pass: the lock attempt times out');
  while (!r.done) r = A.svc.heal();
  const pinFile = join(A.store.threadsDir, g.mid, 'replies', `${g.mid}.json`); utimesSync(pinFile, old, old);   // the pin is now "old": a later pass skips it by mtime unless retried
  let repaired = 0; const t0 = Date.now();
  while (Date.now() - t0 < 12000 && !A.store.getOutManifest(g.mid, pin.mid)) { let x = A.svc.heal(); while (!x.done) x = A.svc.heal(); repaired += x.pins; await new Promise((res) => setTimeout(res, 300)); }
  assert.ok(A.store.getOutManifest(g.mid, pin.mid), 'the pin was eventually repaired'); assert.equal(repaired, 1);
  assert.equal(outboxBy(A).length, 2);
});

t('FIX5b tick() heals on its first run and then at most every 5 minutes', () => {
  const { A, X, clk } = pair(); A.store.setPeer(X.hex, { capable: true });
  A.store._beforeRename = (p) => { if (p.includes('/msgs/')) throw Object.assign(new Error('crash'), { crash: true }); };
  assert.throws(() => A.svc.createMessage({ to: [X.hex], text: 'z' }), /crash/); A.store._beforeRename = () => {};
  const r = A.svc.tick(); assert.deepEqual(r.healed, { messages: 1, outbox: 1, pins: 0 });
  assert.equal(outboxBy(A).length, 1);
  A.store.putOutManifest; clk.t += 60000;
  const r2 = A.svc.tick(); assert.equal(r2.healed, undefined);
});

t('FIX6 sync never serves an own message that has not left the building', () => {
  const { A, X, clk } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
  const rec = A.inbox.get(A.inbox.list(() => true)[0].id);
  const rep = A.svc.prepareReply(rec, 'held by the outbound content guard');
  const mids = (o) => o.out.flatMap((d) => JSON.parse(d.body).messages.map((e) => (typeof e === 'string' ? JSON.parse(e) : e).id));
  clk.t += 11000; assert.deepEqual(mids(A.svc.processControl(ctlRec(X.hex, syncBody(g.mid, { heads: [] })))).sort(), [g.mid]);   // pending: not leaked
  A.store.markRecipient(g.mid, rep.mid, X.hex, 'failed');
  clk.t += 11000; assert.deepEqual(mids(A.svc.processControl(ctlRec(X.hex, syncBody(g.mid)))), [g.mid], 'failed is not sent either');
  A.store.markRecipient(g.mid, rep.mid, X.hex, 'relay_accepted');
  clk.t += 11000; assert.deepEqual(mids(A.svc.processControl(ctlRec(X.hex, syncBody(g.mid)))).sort(), [g.mid, rep.mid].sort());
});

t('FIX7 thread claim is decided on the DECODED json: escaped key / duplicate keys / float ts reach the gate', () => {
  const { A, X } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]);
  const esc = g.json.replace('"thread":', '"\\u0074hread":');
  assert.notEqual(esc, g.json); assert.ok(!esc.includes('"thread"'));
  let id = recvRaw(A, X.hex, esc); let rec = A.inbox.get(id);
  assert.equal(A.svc.isThreadRecord(rec), true);
  const r = step(A, id); assert.equal(r.action, 'deliver'); assert.equal(r.thread.mid, g.mid, 'a valid escaped-key envelope is admitted through the thread gate');
  const mkv = (text) => genesis(X, [A.hex, X.hex], [A.hex], { text });
  const breakIt = (b) => b.json.replace('"thread":', '"thread":{},"thread":');
  let id2 = recvRaw(A, X.hex, breakIt(mkv('dup')));
  assert.equal(A.svc.isThreadRecord(A.inbox.get(id2)), true);
  const rd = step(A, id2); assert.deepEqual([rd.action, rd.flags], ['plain', ['thread_invalid:dup_key']]);
  const fb = mkv('flt'); const flt = fb.json.replace(/"ts":(\d+)/, '"ts":$1.5');
  const rf = step(A, recvRaw(A, X.hex, flt)); assert.equal(rf.action, 'skip');   // a malformed signed time is rejected, not plain assert.ok(rf.flags[0].startsWith('thread_invalid:'));
  assert.equal(step(A, recvRaw(A, X.hex, JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'l1', text: 'thread' }))).action, 'plain');   // legacy stays legacy
  for (let i = 0; i < 12; i++) step(A, recvRaw(A, X.hex, breakIt(mkv(`f${i}`))));
  const last = step(A, recvRaw(A, X.hex, breakIt(mkv('last')))); assert.equal(last.action, 'skip', 'per-peer invalid rate limit applies to claimed-invalid envelopes');
});

t('FIX8 `re` ancestry is enforced: bad => invalid, unknown => flagged re_unverified', () => {
  const { A, X, clk } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
  const m1 = child(X, g.mid, [g.mid], [A.hex]); recvStep(A, X.hex, m1);
  const good = child(X, g.mid, [m1.mid], [A.hex], { kind: 'a2a.reply', re: g.mid, receipts: false });
  const rg = recvStep(A, X.hex, good); assert.equal(rg.action, 'deliver'); assert.ok(!rg.flags.includes('re_unverified'));
  const sib = child(X, g.mid, [g.mid], [A.hex], { text: 'sibling' });
  const bad = child(X, g.mid, [g.mid], [A.hex], { kind: 'a2a.reply', re: m1.mid, receipts: false });   // m1 is not an ancestor of bad
  const rb = recvStep(A, X.hex, bad); assert.deepEqual([rb.action, rb.flags], ['plain', ['thread_invalid:bad_re']]);
  assert.ok(!A.store.hasMessage(g.mid, bad.mid), 'not stored');
  void sib;
  const P = sha256hex('missing-parent'); const R = sha256hex('some-re');
  const unk = child(X, g.mid, [P], [A.hex], { kind: 'a2a.reply', re: R, receipts: false });
  assert.equal(recvStep(A, X.hex, unk).action, 'hold');
  clk.t += 121000;
  const id = A.inbox.list((x) => x.envelopeId === unk.mid)[0].id; const ru = step(A, id);
  assert.equal(ru.action, 'deliver'); assert.ok(ru.flags.includes('re_unverified') && ru.flags.includes('gap'));
});

t('FIX9 pagination preserves the causal closure: continuation carries the current unresolved placeholders (15-chain, pages of 10)', () => {
  const clk = { t: Date.now() }; const X = mkPeer('X');
  const S = mkAgent('S', clk, { authorized: [X.hex], cfg: { batchMaxBytes: LIMITS.MAX_BATCH_BYTES } });
  const A = mkAgent('A', clk, { authorized: [X.hex, S.hex] }); S.reg.set.add(A.hex);
  const parts = [A.hex, S.hex, X.hex];
  const g = genesis(X, parts, [A.hex, S.hex]); const chain = [g]; let prev = g.mid;
  for (let i = 0; i < 15; i++) { const m = child(X, g.mid, [prev], [A.hex, S.hex], { text: `${i}`.padEnd(15000, 'x') }); chain.push(m); prev = m.mid; }
  for (const m of chain) recvStep(S, X.hex, m);
  assert.equal(S.store.listMessages(g.mid).length, 16);
  A.store.setPeer(S.hex, { capable: true }); A.store.setPeer(X.hex, { capable: true });
  assert.equal(recvStep(A, X.hex, chain.at(-1)).action, 'hold');         // only the newest head arrived
  const seenCtl = new Set(); let pages = 0;
  for (let round = 0; round < 12 && A.store.listMessages(g.mid).length < 16; round++) {
    clk.t += 60000; A.svc.tick();
    for (const o of outboxBy(A, 'thread-ctl')) {
      if (seenCtl.has(o.id)) continue; seenCtl.add(o.id);
      const so = S.svc.processControl(ctlRec(A.hex, JSON.parse(o.body)));
      for (const d of so.out) { pages++; A.svc.processControl(ctlRec(S.hex, d.body)); }
    }
    classify(A); drain(A);
  }
  assert.equal(A.store.listMessages(g.mid).length, 16, 'converged to the full thread');
  assert.ok(pages >= 6, `multiple batches over multiple pages (${pages})`);
  assert.equal(view(A, g.mid).placeholders.filter((p) => !p.lostAt && !p.arrivedAt).length, 0);
});

t('FIX10 the unverified cap never rejects the genesis that resolves them', () => {
  const { A, X } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]);
  const kids = []; for (let i = 0; i < 40; i++) kids.push(child(X, g.mid, [g.mid], [A.hex], { text: `d${i}` }));
  const res = kids.map((k) => recvStep(A, X.hex, k));
  assert.equal(res.filter((r) => r.action === 'hold').length, 32); assert.equal(res.filter((r) => r.action === 'skip').length, 8);
  const rg = recvStep(A, X.hex, g);
  assert.equal(rg.action, 'context', 'genesis is accepted past the unverified cap (and superseded by its 32 queued addressed descendants)'); assert.ok(rg.flags.includes('superseded')); assert.ok(A.store.hasThread(g.mid));
  assert.equal(A.store.listMessages(g.mid).length, 33);
});

t('FIX11 a ~29.95 KB (maximum) envelope is served (as an object, not a doubly-escaped string) and re-ingested', async () => {
  const clk = { t: Date.now() }; const X = mkPeer('X');
  const S = mkAgent('S', clk, { authorized: [X.hex] }); const A = mkAgent('A', clk, { authorized: [X.hex, S.hex] }); S.reg.set.add(A.hex);
  const g = genesis(X, [A.hex, S.hex, X.hex], [A.hex, S.hex]); recvStep(S, X.hex, g);
  const big = mkBig(X, g.mid, [g.mid], [A.hex, S.hex]); const sz = Buffer.byteLength(big.json);
  assert.ok(sz > 29000 && sz <= LIMITS.MAX_ENVELOPE_BYTES, `big envelope ${sz}`);
  assert.equal(recvStep(S, X.hex, big).action, 'deliver');
  clk.t += 11000;
  const so = S.svc.processControl(ctlRec(A.hex, syncBody(g.mid)));
  assert.equal(so.reason, 'served'); assert.equal(so.unservable, 0);
  const bodies = so.out.map((d) => JSON.parse(d.body)); const all = bodies.flatMap((b) => b.messages);
  assert.ok(all.every((e) => typeof e === 'object'), 'entries are envelope objects');
  assert.ok(so.out.every((d) => Buffer.byteLength(d.body) <= LIMITS.MAX_BATCH_BYTES && Buffer.byteLength(JSON.stringify(d.body)) <= LIMITS.MAX_BATCH_WIRE));
  { const { realWrap } = await import('./fixtures/nip17-wrap.mjs');       // against the REAL measured ceiling (SKIP when the SDK is absent)
    for (const d of so.out) { const r = await realWrap(d.body); if (!r) { console.log('  SKIP real NIP-17 wrap (SDK absent)'); break; } assert.ok(r.ok, `served batch must really wrap: ${r.error}`); } }
  let ing = 0; for (const d of so.out) ing += A.svc.processControl(solicited(A, S.hex, JSON.parse(d.body))).ingested;
  assert.equal(ing, 2); assert.equal(A.inbox.get(big.mid).body, JSON.stringify(JSON.parse(big.json)));
  // an entry that can never fit is REPORTED, not silently dropped
  S.svc.cfg.batchMaxBytes = 25000; clk.t += 11000;
  const so2 = S.svc.processControl(ctlRec(A.hex, syncBody(g.mid)));
  assert.equal(so2.unservable, 1); assert.ok(S.logs.some((l) => l.includes('cannot fit a batch'))); assert.equal(S.svc._counters.unservable, 1);
});

t('FIX13 batch ingestion: duplicates cost no verification, unsolicited batches allocate nothing, work per call is bounded', () => {
  const { A, X, clk } = pair({ verifyPerPeerPerMin: 40 }); const Y = mkPeer('Y'); A.reg.set.add(Y.hex);
  const g = genesis(X, [A.hex, X.hex, Y.hex], [A.hex]); recvStep(A, X.hex, g);
  A.store.setPeer(Y.hex, { capable: true });
  const stored = []; for (let i = 0; i < 40; i++) { const m = child(X, g.mid, [g.mid], [A.hex], { text: `s${i}` }); recvStep(A, X.hex, m); stored.push(m); }
  const forged = stored.map((m, i) => { if (i % 8) return m.json; const e = JSON.parse(m.json); e.text = 'forged'; return JSON.stringify(e); });
  const v0 = A.svc._counters.verified;
  const o = A.svc.processControl(solicited(A, Y.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: 'rid00000600', tid: g.mid, messages: forged.slice(0, 40), part: 1, of: 1 }));
  assert.equal(o.handled, true);
  // 64 is the wire limit per batch: 40 fits
  assert.equal(A.svc._counters.verified, v0, 'no signature verification for already-stored ids'); assert.equal(o.ingested, 0);
  assert.equal(A.store.getPeer(Y.hex).strikes || 0, 0, 'a forged duplicate is simply ignored (no strike)');
  // unsolicited batch for a never-seen tid: nothing allocated
  const gs = A.svc._graphs.size; const threads = A.store.listThreads().length;
  const nv = sha256hex('never seen');
  const u = A.svc.processControl(ctlRec(Y.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: 'rid00000601', tid: nv, messages: [stored[0].json], part: 1, of: 1 }));
  assert.equal(u.reason, 'unsolicited'); assert.equal(A.svc._graphs.size, gs); assert.equal(A.store.listThreads().length, threads); assert.equal(A.svc._counters.verified, v0);
  // 40 NEW entries: at most 32 verified per call, the rest deferred (+ a continuation is scheduled)
  const fresh = []; for (let i = 0; i < 40; i++) fresh.push(child(X, g.mid, [g.mid], [A.hex], { text: `n${i}` }).json);
  const o2 = A.svc.processControl(solicited(A, Y.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: 'rid00000602', tid: g.mid, messages: fresh, part: 1, of: 1 }));
  assert.equal(o2.ingested, 32); assert.equal(o2.deferred, 8); assert.equal(o2.reason, 'deferred:8'); assert.equal(A.svc._counters.verified, v0 + 32);
  assert.equal(A.svc._cont.length, 1, 'rest is re-requested after the last processed entry');
  // per-peer verification budget (40/min here): strike-free drop with a log line
  const fresh2 = []; for (let i = 0; i < 32; i++) fresh2.push(child(X, g.mid, [g.mid], [A.hex], { text: `q${i}` }).json);
  const o3 = A.svc.processControl(solicited(A, Y.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: 'rid00000603', tid: g.mid, messages: fresh2, part: 1, of: 1 }));
  assert.equal(o3.ingested, 8); assert.ok(A.logs.some((l) => l.includes('verification budget')));
  assert.equal(A.store.getPeer(Y.hex).strikes || 0, 0);
  clk.t += 61000;
  const o4 = A.svc.processControl(solicited(A, Y.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: 'rid00000604', tid: g.mid, messages: fresh2, part: 1, of: 1 }));
  assert.equal(o4.ingested, 24 + 0 === 24 ? 24 : 0, 'budget recovers after a minute (the 8 already spooled are duplicates)');
});

t('FIX14 the in-memory graph cache is bounded (LRU 64)', () => {
  const { A, X } = pair({ maxNewThreadsPerPeerPerHour: 1000 });
  for (let i = 0; i < 100; i++) recvStep(A, X.hex, genesis(X, [A.hex, X.hex], [A.hex], { topic: `t${i}` }));
  assert.equal(A.store.listThreads().length, 100); assert.ok(A.svc._graphs.size <= 64, `graphs ${A.svc._graphs.size}`);
  const tid = A.store.listThreads()[0];
  assert.equal(view(A, tid).order.length, 1, 'an evicted thread is transparently rebuilt');
});

t('FIX15 backfill abuse: one backfill per placeholder-set per hour; 3 backfill-triggering sets per author per day', () => {
  // (a) one live placeholder for 2 hours
  { const { A, X, clk } = pair({ gapTimeoutSec: 1000000 });
    const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
    recvStep(A, X.hex, child(X, g.mid, [sha256hex('fabricated')], [A.hex]));
    let n = 0; for (let i = 0; i < 190; i++) { clk.t += 40000; if (A.svc.tick().backfill) n++; }
    assert.ok(n >= 2 && n <= 3, `hourly backfills for a persistent set: ${n}`); }
  // (b) an author citing a NEW fabricated parent every few minutes
  { const { A, X, clk } = pair({ gapTimeoutSec: 100 });
    const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
    let n = 0;
    for (let i = 0; i < 10; i++) {
      recvStep(A, X.hex, child(X, g.mid, [sha256hex(`fab${i}`)], [A.hex], { text: `f${i}` }));
      clk.t += 20000; if (A.svc.tick().backfill) n++;
      clk.t += 130000; A.svc.tick();
    }
    assert.equal(n, 3, 'at most 3 backfill-triggering placeholder sets per author per day');
    clk.t += 86400000 + 1000;
    recvStep(A, X.hex, child(X, g.mid, [sha256hex('fab-next-day')], [A.hex]));
    clk.t += 20000; assert.equal(A.svc.tick().backfill, true, 'the budget resets after a day'); }
});

t('FIX17 a stored parent without a ledger record is not re-held forever (first sight persisted)', () => {
  const { A, X, clk } = pair({ gapTimeoutSec: 30, catchUpSec: 60 });
  const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
  const p = child(X, g.mid, [g.mid], [A.hex], { text: 'orphan parent' });
  A.store.putMessage(validateEnvelope(p.json).msg, p.json, { route: 'live', receivedAt: clk.t });    // crash: stored, no ledger record
  const c = child(X, g.mid, [p.mid], [A.hex]); const id = recv(A, X.hex, c);
  const t0 = clk.t;
  assert.equal(step(A, id).action, 'hold');
  assert.equal(A.inbox.get(id).threadPendingSince[p.mid], t0);
  clk.t += 40000; assert.equal(A.svc.admit(A.inbox.get(id)).action, 'hold');
  clk.t += 30000;                                                             // 70 s since FIRST sight > pendingMax (60 s)
  const r = A.svc.admit(A.inbox.get(id)); assert.equal(r.action, 'deliver'); assert.ok(r.flags.includes('gap'));
});

t('FIX18 signed thread.skill must equal the classifier verdict skill (fail closed)', () => {
  const { A, X } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex], { skill: 'echo' });
  const r1 = step(A, recv(A, X.hex, g, { verdictSkill: '' }));
  assert.deepEqual([r1.action, r1.flags], ['skip', ['skill_mismatch']]);
  const g2 = genesis(X, [A.hex, X.hex], [A.hex], { skill: 'echo', topic: 'two' });
  assert.deepEqual([step(A, recv(A, X.hex, g2, { verdictSkill: 'other' })).action], ['skip']);
  const g3 = genesis(X, [A.hex, X.hex], [A.hex], { skill: 'echo', topic: 'three' });
  assert.equal(step(A, recv(A, X.hex, g3, { verdictSkill: 'echo' })).action, 'deliver');
  const g4 = genesis(X, [A.hex, X.hex], [A.hex], { topic: 'four' });
  assert.equal(step(A, recv(A, X.hex, g4, { verdictSkill: 'anything' })).action, 'deliver', 'no signed skill => nothing to compare');
});

// ================================================================ second review pass (delta review of aec8507)
t('FIX20a recovery of a long thread: a 5-part response converges with ONE follow-up per round (was: one per part)', () => {
  const clk = { t: Date.now() }; const X = mkPeer('X');
  const S = mkAgent('S', clk, { authorized: [X.hex] });
  const A = mkAgent('A', clk, { authorized: [X.hex, S.hex], cfg: { maxBatchEntriesPerCall: 16 } }); S.reg.set.add(A.hex);
  const parts = [A.hex, S.hex, X.hex];
  const g = genesis(X, parts, [A.hex, S.hex]); const chain = [g]; let prev = g.mid;
  for (let i = 0; i < 160; i++) { const m = child(X, g.mid, [prev], [A.hex, S.hex], { text: `${i}`.padEnd(900, 'x') }); chain.push(m); prev = m.mid; }
  for (const m of chain) recvStep(S, X.hex, m);
  assert.equal(S.store.listMessages(g.mid).length, 161);
  A.store.setPeer(S.hex, { capable: true }); A.store.setPeer(X.hex, { capable: true });
  recvStep(A, X.hex, g); assert.equal(recvStep(A, X.hex, chain.at(-1)).action, 'hold');   // A knows the genesis (so the participant S is askable)
  A.store.setPeer(X.hex, { capable: false });                              // X is offline for us: the responder is S
  const seen = new Set(); const perRound = []; let multiPart = 0;
  for (let round = 0; round < 30 && A.store.listMessages(g.mid).length < 161; round++) {
    clk.t += 60000; A.svc.tick();
    let n = 0;
    for (const o of outboxBy(A, 'thread-ctl')) {
      if (seen.has(o.id) || o.to !== S.hex) continue; seen.add(o.id); n++;      // requests to the responder S (the one rate-limited per (requester, tid))
      const so = S.svc.processControl(ctlRec(A.hex, JSON.parse(o.body)));
      if (so.out.length >= 4) multiPart++;
      for (const d of so.out) A.svc.processControl(ctlRec(S.hex, d.body));
    }
    perRound.push(n); classify(A); drain(A);
  }
  assert.equal(A.store.listMessages(g.mid).length, 161, `converged (follow-ups per round: ${perRound})`);
  assert.ok(multiPart >= 1, 'the response really had >= 4 parts');
  assert.ok(Math.max(...perRound) <= 1, `at most one follow-up per round: ${perRound}`);
  assert.equal(view(A, g.mid).placeholders.filter((p) => !p.lostAt && !p.arrivedAt).length, 0);
});

t('FIX20b entries dropped by the per-peer verification budget are deferred and re-requested (cursor does not skip them)', () => {
  const { A, X } = pair({ verifyPerPeerPerMin: 10 }); const Y = mkPeer('Y'); A.reg.set.add(Y.hex);
  const g = genesis(X, [A.hex, X.hex, Y.hex], [A.hex]); recvStep(A, X.hex, g); A.store.setPeer(Y.hex, { capable: true });
  const fresh = []; for (let i = 0; i < 25; i++) fresh.push(child(X, g.mid, [g.mid], [A.hex], { text: `th${i}` }));
  const o = A.svc.processControl(solicited(A, Y.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: 'rid00002000', tid: g.mid, messages: fresh.map((m) => m.json), part: 1, of: 1 }));
  assert.equal(o.ingested, 10); assert.equal(o.deferred, 15);
  assert.equal(A.svc._cont.length, 1, 'a follow-up is scheduled for the throttled rest');
  assert.equal(A.svc._cont[0].cursor, undefined, 'round 20: the follow-up restarts from the answered request\'s own cursor (here none), never from our last processed entry (the responder may have withheld one before it); the stored ones are excluded via heads');
});

t('FIX20c follow-up budget is a TIME WINDOW that resets on progress (was: a 20-per-lifetime counter)', () => {
  { const { A, X, clk } = pair({ maxBatchEntriesPerCall: 1 }); const Y = mkPeer('Y'); A.reg.set.add(Y.hex);
    const g = genesis(X, [A.hex, X.hex, Y.hex], [A.hex]); recvStep(A, X.hex, g); A.store.setPeer(Y.hex, { capable: true });
    let queued = 0;
    for (let i = 0; i < 30; i++) {                                           // every call makes progress (1 new entry stored, 1 deferred)
      const two = [child(X, g.mid, [g.mid], [A.hex], { text: `pa${i}` }).json, child(X, g.mid, [g.mid], [A.hex], { text: `pb${i}` }).json];
      A.svc.processControl(solicited(A, Y.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: `rid${String(3000 + i).padStart(8, '0')}`, tid: g.mid, messages: two, part: 1, of: 1 }));
      queued += A.svc._cont.length; clk.t += 12000; A.svc.tick();
    }
    assert.equal(queued, 30, 'progress keeps the continuation alive past 20 rounds'); }
  { const { A, X, clk } = pair({ verifyPerPeerPerMin: 0 }); const Y = mkPeer('Y'); A.reg.set.add(Y.hex);   // never any progress
    const g = genesis(X, [A.hex, X.hex, Y.hex], [A.hex]); recvStep(A, X.hex, g); A.store.setPeer(Y.hex, { capable: true });
    const run = (n, base) => { let q = 0; for (let i = 0; i < n; i++) {
      const m = child(X, g.mid, [g.mid], [A.hex], { text: `np${base + i}` }).json;
      A.svc.processControl(solicited(A, Y.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: `rid${String(4000 + base + i).padStart(8, '0')}`, tid: g.mid, messages: [m], part: 1, of: 1 }));
      q += A.svc._cont.length; clk.t += 12000; A.svc.tick(); } return q; };
    assert.equal(run(30, 0), 20, 'without progress the window caps follow-ups at 20');
    clk.t += 601000;
    assert.ok(run(3, 100) >= 3, 'the window expires: follow-ups resume'); }
});

t('FIX2d wake storm after downtime: a chain of 5 addressed messages queued during an outage wakes the model ONCE (newest), the other 4 are context_only+superseded', () => {
  const { A, X, clk } = pair({ catchUpSec: 100, gapTimeoutSec: 20 });
  const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
  const chain = []; let prev = g.mid; for (let i = 0; i < 5; i++) { const m = child(X, g.mid, [prev], [A.hex], { text: `down${i}` }); chain.push(m); prev = m.mid; }
  const ids = chain.map((m) => recv(A, X.hex, m));                         // all queued while the worker was down
  clk.t += 3 * 3600 * 1000;                                                // hours later: age is NOT a criterion
  const log = drain(A);
  const delivered = log.filter((l) => l.r.action === 'deliver'); const ctx = log.filter((l) => l.r.action === 'context');
  assert.equal(delivered.length, 1, 'exactly one wake'); assert.equal(delivered[0].env, chain[4].mid, 'the newest addressed head');
  assert.equal(ctx.length, 4); assert.ok(ctx.every((l) => l.r.flags.includes('superseded') && !l.r.flags.includes('catch_up')));
  assert.deepEqual(ids.map((id) => A.inbox.get(id).state), ['context_only', 'context_only', 'context_only', 'context_only', 'dispatched']);
  const pc = A.svc.promptContext(A.inbox.get(ids[4]));
  assert.deepEqual(pc.recent.map((r) => r.mid8), [g.mid, ...chain.slice(0, 4).map((m) => m.mid)].map(hex8), 'the prompt of the newest carries the earlier messages as context');
});

t('FIX2e two independent branches queued during downtime wake twice (one per head); a non-addressed descendant never supersedes', () => {
  const { A, X } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
  const a1 = child(X, g.mid, [g.mid], [A.hex], { text: 'a1' }); const a2 = child(X, g.mid, [a1.mid], [A.hex], { text: 'a2' });
  const b1 = child(X, g.mid, [g.mid], [A.hex], { text: 'b1' }); const b2 = child(X, g.mid, [b1.mid], [A.hex], { text: 'b2' });
  for (const m of [a1, b1, a2, b2]) recv(A, X.hex, m);
  const log = drain(A);
  assert.deepEqual(log.filter((l) => l.r.action === 'deliver').map((l) => l.env).sort(), [a2.mid, b2.mid].sort(), 'one wake per branch head');
  assert.deepEqual(log.filter((l) => l.r.action === 'context').map((l) => l.env).sort(), [a1.mid, b1.mid].sort());
  // a descendant NOT addressed to us never supersedes an addressed ancestor
  const c1 = child(X, g.mid, [g.mid], [A.hex], { text: 'c1' }); const c2 = child(X, g.mid, [c1.mid], [], { text: 'c2 not for A' });
  recv(A, X.hex, c1); recv(A, X.hex, c2);
  const log2 = drain(A);
  assert.equal(log2.find((l) => l.env === c1.mid).r.action, 'deliver'); assert.equal(log2.find((l) => l.env === c2.mid).r.action, 'context');
});

t('FIX21 heal() is cheap: 3,000 healthy manifests => no signature validations, sliced across calls; a broken one is still repaired', () => {
  const { A, X } = pair(); A.store.setPeer(X.hex, { capable: true });
  const tid = sha256hex('heal-bulk-thread'); const N = 3000; const dir = (d) => join(A.store.threadsDir, tid, d);
  mkdirSync(dir('msgs'), { recursive: true }); mkdirSync(dir('out'), { recursive: true });
  writeFileSync(join(A.store.threadsDir, tid, 'thread.json'), JSON.stringify({ tid, topic: 'bulk', participants: [A.hex, X.hex], author: A.hex, ts: 1 }));
  for (let i = 0; i < N; i++) {
    const mid = sha256hex(`bulk${i}`); const done = i % 2 === 0;
    writeFileSync(join(dir('msgs'), `${mid}.json`), JSON.stringify({ v: 1, msg: { mid, tid, author: A.hex }, raw: '{}', prov: {} }));
    writeFileSync(join(dir('out'), `${mid}.json`), JSON.stringify({ v: 1, tid, mid, recipients: [X.hex], json: '{"a2a":1,"receipts":true}', createdAt: 1, state: { [X.hex]: { state: done ? 'receipted' : 'pending', since: 1, attempts: 0 } } }));
    if (!done) writeFileSync(join(A.inbox.dirs.outbox, `${sha256hex(`${mid}|${X.hex}`).slice(0, 32)}.json`), JSON.stringify({ id: 'x', state: 'pending' }));
  }
  let rounds = 0; const total = { messages: 0, outbox: 0, pins: 0 };
  for (;;) {
    const r = A.svc.heal({ budgetMs: 2 }); rounds++;   // a tiny explicit budget: slicing must not depend on how fast the runner is (a fast CI box finished 3,000 manifests in ONE 50 ms pass)
    for (const k of Object.keys(total)) total[k] += r[k];
    if (r.done || rounds > 2000) break;
  }
  assert.ok(rounds > 1 && rounds <= 2000, `heal is sliced into bounded passes and finishes (${rounds} calls)`); assert.deepEqual(total, { messages: 0, outbox: 0, pins: 0 });
  assert.equal(A.svc._counters.healValidated, 0, 'healthy manifests never reach validateEnvelope / signature verification');
  // a genuinely broken own message is still repaired (and only that one is validated)
  const made = A.svc.createMessage({ to: [X.hex], text: 'will break' });
  rmSync(A.store._msgPath(made.tid, made.mid)); for (const id of made.outboxIds) rmSync(join(A.inbox.dirs.outbox, `${id}.json`));
  let rep = { messages: 0, outbox: 0 }; for (let i = 0; i < 200; i++) { const r = A.svc.heal(); rep.messages += r.messages; rep.outbox += r.outbox; if (r.done) break; }
  assert.deepEqual(rep, { messages: 1, outbox: 1 }); assert.equal(A.svc._counters.healValidated, 1);
  assert.ok(A.store.hasMessage(made.tid, made.mid)); assert.equal(outboxBy(A).filter((o) => o.msgId === made.mid).length, 1);
});

t('FIX22 an in-process failure after the manifest write ABORTS the manifest: heal() never resurrects a message the user was told failed (a real crash still heals)', () => {
  // (a) ordinary exception at the message write
  { const { A, X } = pair(); A.store.setPeer(X.hex, { capable: true });
    const orig = A.store.putMessage.bind(A.store); A.store.putMessage = () => { throw Object.assign(new Error('no space left'), { code: 'ENOSPC' }); };
    assert.throws(() => A.svc.createMessage({ to: [X.hex], text: 'fails' }), /no space/); A.store.putMessage = orig;
    const man = A.store.listOutManifests()[0]; assert.ok(man && man.aborted > 0, 'manifest marked aborted');
    assert.deepEqual(A.svc.heal(), { messages: 0, outbox: 0, pins: 0 }); assert.equal(outboxBy(A).length, 0); assert.equal(A.store.hasMessage(man.tid, man.mid), false);
    assert.equal(A.svc.tick().healed, undefined);
    const r2 = A.svc.createMessage({ to: [X.hex], text: 'user retried' }); assert.equal(outboxBy(A).length, 1, 'the retry is the ONLY message that goes out'); assert.notEqual(r2.mid, man.mid); }
  // (b) ordinary exception at the 2nd outbox record: the 1st outbox record is held (never claimed), nothing is resurrected
  { const { A, X } = pair(); const Y = mkPeer('Y'); A.reg.set.add(Y.hex); for (const p of [X, Y]) A.store.setPeer(p.hex, { capable: true });
    const orig = A.inbox.outboxPut.bind(A.inbox); let n = 0; A.inbox.outboxPut = (r) => { if (++n === 2) throw new Error('disk full'); return orig(r); };
    assert.throws(() => A.svc.createMessage({ to: [X.hex], participants: [Y.hex], text: 'c' }), /disk full/); A.inbox.outboxPut = orig;
    assert.ok(outboxBy(A).every((o) => o.state === 'held' && o.lastError === 'message_aborted'), JSON.stringify(outboxBy(A).map((o) => [o.state, o.lastError])));
    assert.deepEqual(A.svc.heal(), { messages: 0, outbox: 0, pins: 0 }); assert.deepEqual(A.store.pendingRecipients(), []); }
  // (c) merge manifests created in the same call are aborted too
  { const { A, X } = pair(); A.store.setPeer(X.hex, { capable: true });
    const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
    for (let i = 0; i < 17; i++) recvStep(A, X.hex, child(X, g.mid, [g.mid], [A.hex], { text: `h${i}` }));
    const orig = A.store.budgetOk.bind(A.store); let n = 0; A.store.budgetOk = (...a) => { if (++n === 2) return { ok: false, reason: 'total' }; return orig(...a); };   // merge passes, the message itself fails
    assert.throws(() => A.svc.createMessage({ tid: g.mid, to: [X.hex], text: 'needs a merge' }), (e) => e.code === 'budget_exceeded'); A.store.budgetOk = orig;
    const mans = A.store.listOutManifests(); assert.ok(mans.length >= 1 && mans.every((m) => m.aborted > 0), `merge manifests aborted (${mans.length})`);
    assert.ok(outboxBy(A).every((o) => o.state === 'held')); assert.deepEqual(A.svc.heal(), { messages: 0, outbox: 0, pins: 0 });
    for (const m of mans) assert.equal(A.store.hasMessage(g.mid, m.mid), false, 'aborted merge is not in the DAG'); }
});

t('FIX23 recipient state `held`: heal does not recreate its outbox, stats().heldRecipients counts it', () => {
  const { A, X } = pair(); A.store.setPeer(X.hex, { capable: true });
  const made = A.svc.createMessage({ to: [X.hex], text: 'to be held' });
  A.store.markRecipient(made.tid, made.mid, X.hex, 'held', { lastError: 'recipient_not_authorized' });
  rmSync(join(A.inbox.dirs.outbox, `${made.outboxIds[0]}.json`));
  assert.deepEqual(A.svc.heal(), { messages: 0, outbox: 0, pins: 0 }, 'held is done: not resurrected');
  assert.equal(outboxBy(A).length, 0); assert.equal(A.svc.stats().heldRecipients, 1); assert.equal(A.svc.stats().pendingRecipients, 0);
});

t('round 17: serve-path log lines are rate limited (1 per reason / 30 s); the heal retry set is bounded (256, oldest dropped)', () => {
  const A = mkAgent('r17', { t: 1e6 });
  for (let i = 0; i < 50; i++) A.svc._rlog('withheld', `x${i}`);
  assert.equal(A.logs.filter((l) => /^x\d+/.test(l)).length, 1, 'a flood logs once per window');
  A.svc._rlog('held_for', 'other reason'); assert.ok(A.logs.includes('other reason'), 'reasons are limited independently');
  for (let i = 0; i < 600; i++) A.svc._retryPut(`k${i}`, 1);   // the production insertion path used by heal()
  assert.equal(A.svc._healRetry.size, 256); assert.ok(!A.svc._healRetry.has('k0') && A.svc._healRetry.has('k599'), 'oldest evicted, newest kept');
  A.svc._retryPut('k599', 2); assert.equal(A.svc._healRetry.size, 256, 'refreshing an existing key never evicts');
});


// ---------------------------------------------------------------- round 20: truncated answers are always continuable; requester cursor never passes a responder gap
// Responder S (authors the thread itself) <-> requester A, driven end to end by A.tick(): every sync A queues is answered by S, every part is fed back.
function r20Rig({ guard, genesisSent, n = 8, cfgS = {}, cfgA = {} }) {
  const clk = { t: Date.now() };
  const S = mkAgent('S', clk, { guard, cfg: { batchMaxMsgs: 1, batchMaxParts: 2, ...cfgS } });
  const A = mkAgent('A', clk, { cfg: { maxBatchEntriesPerCall: 16, ...cfgA } });
  const Y = mkPeer('Y'); S.reg.set.add(A.hex); S.reg.set.add(Y.hex); A.reg.set.add(S.hex);
  S.store.setPeer(A.hex, { capable: true }); S.store.setPeer(Y.hex, { capable: true }); A.store.setPeer(S.hex, { capable: true });
  const first = S.svc.createMessage({ topic: 'r20', to: [A.hex, Y.hex], text: 'GENESIS' });
  const mids = [first.mid]; let prev = first.mid;
  for (let i = 1; i < n; i++) { const m = S.svc.createMessage({ tid: first.tid, to: [A.hex, Y.hex], text: `later ${i}` }); mids.push(m.mid); prev = m.mid; }
  for (let i = genesisSent ? 0 : 1; i < n; i++) S.store.markRecipient(first.tid, mids[i], A.hex, 'relay_accepted');
  return { clk, S, A, Y, tid: first.tid, mids, last: prev, first };
}
// A learns of the last message live (parent unknown => placeholders => asks S), then everything is honest rounds.
function r20Drive(R, rounds = 40, { step = 12000, inject = true } = {}) {
  const lastJson = R.S.store.getMessage(R.tid, R.last).raw;
  if (inject) recvStep(R.A, R.S.hex, { mid: R.last, json: lastJson });
  const seen = (R._seen ||= new Set()); const reqs = []; let rid = 0;
  for (let r = 0; r < rounds; r++) {
    R.clk.t += step; R.A.svc.tick();
    for (const o of outboxBy(R.A, 'thread-ctl')) {
      if (seen.has(o.id) || o.to !== R.S.hex) continue; seen.add(o.id);
      const body = JSON.parse(o.body); reqs.push(body);
      const so = R.S.svc.processControl(ctlRec(R.A.hex, body));
      for (const d of so.out || []) R.A.svc.processControl(ctlRec(R.S.hex, d.body));
    }
    classify(R.A); drain(R.A);
    if (R.mids.slice(1).every((m) => R.A.store.hasMessage(R.tid, m))) return { rounds: r + 1, reqs };
  }
  return { rounds, reqs, incomplete: true };
}
// Round 21: STRICT-PREFIX serving. A temporary skip is a head-of-line wait: the answer stops before it and nothing behind it is served; as soon as
// it becomes servable the receiver-driven rounds deliver everything in order. (cfgA: a long gap deadline / short negative cache so the requester
// keeps asking across the simulated outage.)
const R21A = { gapTimeoutSec: 1e7, negativeCacheSec: 20, maxRounds: 100 };
const servedIds = (o) => (o.out || []).flatMap((d) => (JSON.parse(d.body).messages || []).map((m) => m.id));
t('R21-C1 guard unavailable for the genesis: head-of-line wait (nothing behind it is served, no cursor passes it); once it recovers the requester ends with the FULL DAG', () => {
  let up = false;
  const R = r20Rig({ guard: ({ text }) => ((!up && /GENESIS/.test(text)) ? { allow: false, reason: 'x', unavailable: true } : { allow: true, reason: 'pass' }), genesisSent: true, cfgA: R21A });
  const o1 = r20Drive(R, 12, { step: 25000 });
  assert.ok(o1.incomplete, 'blocked behind the unavailable genesis');
  assert.ok(R.mids.filter((m) => m !== R.last).every((m) => !R.A.store.hasMessage(R.tid, m)), 'nothing was served (only the live-injected last message is held) while the head of the line is temporarily unservable');
  for (const q of o1.reqs) assert.ok(!q.cursor, 'no cursor was ever handed out past the temporary skip');
  up = true;
  const o2 = r20Drive(R, 40, { step: 25000, inject: false });
  assert.ok(!o2.incomplete, `converged after the guard recovered (${o2.rounds} rounds)`);
  assert.ok(R.mids.every((m) => R.A.store.hasMessage(R.tid, m)), 'the requester holds the whole DAG, genesis included');
});
t('R21-C2 own genesis never relay_accepted followed by accepted ones: documented head-of-line wait; resolves when it is accepted', () => {
  const R = r20Rig({ guard: null, genesisSent: false, cfgA: R21A });
  const o1 = r20Drive(R, 10, { step: 25000 });
  assert.ok(o1.incomplete); assert.ok(R.mids.filter((m) => m !== R.last).every((m) => !R.A.store.hasMessage(R.tid, m)), 'later messages wait behind the pending genesis');
  R.S.store.markRecipient(R.tid, R.mids[0], R.A.hex, 'relay_accepted');
  const o2 = r20Drive(R, 40, { step: 25000, inject: false });
  assert.ok(!o2.incomplete, `resolved once accepted (${o2.rounds} rounds)`);
  assert.ok(R.mids.every((m) => R.A.store.hasMessage(R.tid, m)));
});
t('R21-C3 a temporary skip in the MIDDLE (guard unavailable for genesis AND m2): the answer stops before it, later entries are not served, the cursor never passes it; recovery serves everything in order', () => {
  let up = false;
  const R = r20Rig({ guard: ({ text }) => ((!up && /later 2$/.test(text)) ? { allow: false, reason: 'x', unavailable: true } : { allow: true, reason: 'pass' }), genesisSent: true, n: 6, cfgS: { batchMaxMsgs: 2, batchMaxParts: 1 } });
  const sync = (n) => { R.clk.t += 20000; return R.S.svc.processControl(ctlRec(R.A.hex, { a2a: 1, kind: 'a2a.thread.sync', rid: `rid${String(9500 + n).padStart(8, '0')}`, tid: R.tid, heads: [], want: [] })); };
  const o1 = sync(1);
  assert.deepEqual(servedIds(o1), [R.mids[0], R.mids[1]], 'full first batch (truncated, cursor = last packed)');
  assert.equal(JSON.parse(o1.out.at(-1).body).cursor, R.mids[1]);
  const o2 = (() => { R.clk.t += 20000; return R.S.svc.processControl(ctlRec(R.A.hex, { a2a: 1, kind: 'a2a.thread.sync', rid: 'rid00009550', tid: R.tid, heads: [], want: [], cursor: R.mids[1] })); })();
  assert.equal(o2.reason, 'nothing_to_send', 'm2 is the first entry and is temporarily unservable: nothing is served and no cursor is named');
  const o3 = sync(3); assert.deepEqual(servedIds(o3), [R.mids[0], R.mids[1]]);
  assert.ok(!servedIds(o3).some((m) => R.mids.indexOf(m) >= 3), 'nothing behind the skip');
  up = true; R.S.svc._guardVerdicts.clear();
  const rest = []; let cursor = R.mids[1]; let n = 10;
  for (let i = 0; i < 6 && cursor; i++) {
    R.clk.t += 20000;
    const o = R.S.svc.processControl(ctlRec(R.A.hex, { a2a: 1, kind: 'a2a.thread.sync', rid: `rid${String(9600 + n++).padStart(8, '0')}`, tid: R.tid, heads: [], want: [], cursor }));
    rest.push(...servedIds(o)); cursor = o.out && o.out.length ? JSON.parse(o.out.at(-1).body).cursor : null;
  }
  assert.deepEqual(rest, R.mids.slice(2), 'recovery serves the remainder in topological order');
});
t('R21-C4 a temporary skip in the middle of one batch: what precedes it is served WITHOUT a cursor, nothing behind it', () => {
  const R = r20Rig({ guard: ({ text }) => (/later 3$/.test(text) ? { allow: false, reason: 'x', unavailable: true } : { allow: true, reason: 'pass' }), genesisSent: true, n: 7, cfgS: { batchMaxMsgs: 10, batchMaxParts: 2 } });
  R.clk.t += 20000;
  const so = R.S.svc.processControl(ctlRec(R.A.hex, { a2a: 1, kind: 'a2a.thread.sync', rid: 'rid00009700', tid: R.tid, heads: [], want: [] }));
  assert.deepEqual(servedIds(so), R.mids.slice(0, 3)); assert.ok(!JSON.parse(so.out.at(-1).body).cursor, 'no cursor');
});
t('R21-C5 end to end: the responder withholds one entry temporarily (guard unavailable once) and the receiver-driven rounds still obtain the full DAG', () => {
  let up = false;
  const R = r20Rig({ guard: ({ text }) => ((!up && /later 1$/.test(text)) ? { allow: false, reason: 'x', unavailable: true } : { allow: true, reason: 'pass' }), genesisSent: true, cfgS: { batchMaxMsgs: 2, batchMaxParts: 1 }, cfgA: R21A });
  const o1 = r20Drive(R, 8, { step: 25000 });
  assert.ok(o1.incomplete && !R.A.store.hasMessage(R.tid, R.mids[1]), 'blocked at the temporary skip');
  up = true; R.S.svc._guardVerdicts.clear();
  const o2 = r20Drive(R, 60, { step: 25000, inject: false });
  assert.ok(!o2.incomplete, `incomplete after ${o2.rounds} rounds`);
  assert.ok(R.mids.every((m) => R.A.store.hasMessage(R.tid, m)), 'the requester ends with the full DAG');
});
t('R21-C10 a run of 20001 permanent skips => nothing_to_send and exactly one (rate limited) log line', () => {
  const R = r20Rig({ guard: null, genesisSent: true, n: 2, cfgS: { batchMaxMsgs: 5, batchMaxParts: 1 } });
  const g0 = R.S.svc._graph(R.tid).g;
  const dead = Array.from({ length: 20001 }, (_, i) => ({ mid: sha256hex(`dd${i}`), author: R.Y.hex, text: '' }));
  const live = g0.closure({ want: [], requesterHeads: [] });
  g0.closure = () => [...dead, ...live];
  const orig = R.S.store.getMessage.bind(R.S.store); R.S.store.getMessage = (tid, mid) => (dead.some((d) => d.mid === mid) ? null : orig(tid, mid));
  R.clk.t += 20000;
  const so = R.S.svc.processControl(ctlRec(R.A.hex, { a2a: 1, kind: 'a2a.thread.sync', rid: 'rid00009900', tid: R.tid, heads: [], want: [] }));
  assert.equal(so.reason, 'nothing_to_send');
  assert.equal(R.S.logs.filter((l) => /consecutive permanently unservable/.test(l)).length, 1, 'one log line');
});
t('R20-C4 the requester cursor never passes the responder gap: response [0,2,3,4] withholds 1 (server cursor 0) => the follow-up cursor is not later than 0, and 1 is then served', () => {
  const clk = { t: Date.now() }; const X = mkPeer('X');
  const A = mkAgent('A', clk, { authorized: [X.hex], cfg: { ...TIGHT, maxBatchEntriesPerCall: 2 } });
  const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
  const ms = []; for (let i = 1; i <= 4; i++) ms.push(child(X, g.mid, [g.mid], [A.hex], { text: `c${i}` }));
  // the responder answered a sync whose cursor was `g.mid`; it withheld ms[0] (temporary) and served ms[1..3] with the responder cursor g.mid
  const rid = 'rid00009000'; A.svc._noteRid(rid, g.mid, X.hex, g.mid); A.svc._noteRid(rid, g.mid, X.hex, g.mid);
  A.svc._sentRids.set(rid, { tid: g.mid, peer: X.hex, at: clk.t, cursor: g.mid });
  const o = A.svc.processControl(ctlRec(X.hex, { a2a: 1, kind: 'a2a.thread.batch', rid, tid: g.mid, messages: ms.slice(1).map((m) => m.json), part: 1, of: 1, cursor: g.mid }));
  assert.equal(o.ingested, 2); assert.ok(o.deferred >= 1, 'verification budget deferred the rest');
  const c = A.svc._cont[0]; assert.ok(c, 'follow-up scheduled');
  assert.ok(c.cursor === g.mid || c.cursor === undefined, `follow-up cursor must not be later than the responder cursor / our request cursor (got ${c.cursor && c.cursor.slice(0, 8)})`);
  assert.notEqual(c.cursor, ms[2].mid); assert.notEqual(c.cursor, ms[1].mid);
});
t('R20-C6 a primary reply held for this requester (recipient_not_authorized) is a TEMPORARY skip: found by its content-derived outbox id', () => {
  const R = r20Rig({ guard: null, genesisSent: true, n: 4, cfgS: { batchMaxMsgs: 1, batchMaxParts: 1 } });
  const rep = R.mids[1];
  R.S.inbox.outboxUpdate(sha256hex(`${rep}|${R.A.hex}`).slice(0, 32), (x) => { x.state = 'held'; x.lastError = 'recipient_not_authorized'; return x; });
  R.S.store.markRecipient(R.tid, rep, R.A.hex, 'held', { lastError: 'recipient_not_authorized' });
  R.S.store.markRecipient(R.tid, rep, R.Y.hex, 'relay_accepted');   // it DID leave the building for someone else: only the hold decides
  R.clk.t += 20000;
  const so = R.S.svc.processControl(ctlRec(R.A.hex, { a2a: 1, kind: 'a2a.thread.sync', rid: 'rid00009100', tid: R.tid, heads: [], want: [] }));
  const b = JSON.parse(so.out.at(-1).body);
  assert.deepEqual(b.messages.map((m) => m.id), [R.mids[0]], 'the held reply is not served');
  assert.ok(!b.cursor, 'stop at the temporarily held reply: served without a cursor, nothing behind it');
});
t('R20-C7 an unreadable outbox record while a held own message is examined counts as a temporary hold (cursor does not pass it)', () => {
  const R = r20Rig({ guard: null, genesisSent: true, n: 4, cfgS: { batchMaxMsgs: 1, batchMaxParts: 1 } });
  R.S.store.markRecipient(R.tid, R.mids[1], R.A.hex, 'held', { lastError: 'content_guard_quarantine' });
  R.S.store.markRecipient(R.tid, R.mids[1], R.Y.hex, 'relay_accepted');
  R.S.inbox.outboxGet = () => { throw new Error('boom'); };
  R.clk.t += 20000;
  const so = R.S.svc.processControl(ctlRec(R.A.hex, { a2a: 1, kind: 'a2a.thread.sync', rid: 'rid00009200', tid: R.tid, heads: [], want: [] }));
  const b = JSON.parse(so.out.at(-1).body);
  assert.deepEqual(b.messages.map((m) => m.id), [R.mids[0]]); assert.ok(!b.cursor, 'stops at the unreadable-hold entry: no cursor');
});
t('R20-C8 a PERMANENTLY held own message (content guard quarantine) is a permanent skip: the cursor passes it', () => {
  const R = r20Rig({ guard: null, genesisSent: true, n: 6, cfgS: { batchMaxMsgs: 1, batchMaxParts: 1 } });
  R.S.store.markRecipient(R.tid, R.mids[0], R.A.hex, 'held', { lastError: 'content_guard_quarantine' });
  R.clk.t += 20000;
  const so = R.S.svc.processControl(ctlRec(R.A.hex, { a2a: 1, kind: 'a2a.thread.sync', rid: 'rid00009300', tid: R.tid, heads: [], want: [] }));
  const b = JSON.parse(so.out.at(-1).body);
  assert.deepEqual(b.messages.map((m) => m.id), [R.mids[1]]); assert.equal(b.cursor, R.mids[1], 'the held genesis was passed permanently');
});
t('R24-M1 an own message whose outbox for the requester is terminally `failed` (never left the building) is a PERMANENT skip: later messages are served, the cursor passes it', () => {
  const R = r20Rig({ guard: null, genesisSent: true, n: 4, cfgS: { batchMaxMsgs: 10, batchMaxParts: 1 } });
  R.S.inbox.outboxUpdate(sha256hex(`${R.mids[1]}|${R.A.hex}`).slice(0, 32), (x) => { x.state = 'failed'; x.lastError = 'relay_unreachable'; return x; });
  R.S.store.markRecipient(R.tid, R.mids[1], R.A.hex, 'pending');
  R.clk.t += 20000;
  const so = R.S.svc.processControl(ctlRec(R.A.hex, { a2a: 1, kind: 'a2a.thread.sync', rid: 'rid00024100', tid: R.tid, heads: [], want: [] }));
  assert.deepEqual(servedIds(so), [R.mids[0], R.mids[2], R.mids[3]], 'everything but the failed one is served in one answer');
});
t('R24-M1b a still `pending` / `sending` outbox record stays a TEMPORARY skip (head-of-line)', () => {
  for (const st of ['pending', 'sending']) {
    const R = r20Rig({ guard: null, genesisSent: true, n: 4, cfgS: { batchMaxMsgs: 10, batchMaxParts: 1 } });
    R.S.inbox.outboxUpdate(sha256hex(`${R.mids[1]}|${R.A.hex}`).slice(0, 32), (x) => { x.state = st; return x; });
    R.S.store.markRecipient(R.tid, R.mids[1], R.A.hex, 'pending');
    R.clk.t += 20000;
    const so = R.S.svc.processControl(ctlRec(R.A.hex, { a2a: 1, kind: 'a2a.thread.sync', rid: 'rid00024110', tid: R.tid, heads: [], want: [] }));
    assert.deepEqual(servedIds(so), [R.mids[0]], st);
  }
});
t('R26-N1/N5 an unreadable record, or NO record for the requester while no recipient copy is in flight, is a PERMANENT skip; an in-flight recipient copy stays temporary', () => {
  const idOf = (R, to) => sha256hex(`${R.mids[1]}|${to}`).slice(0, 32);
  const mk = () => { const R = r20Rig({ guard: null, genesisSent: true, n: 4, cfgS: { batchMaxMsgs: 10, batchMaxParts: 1 } });
    R.S.store.markRecipient(R.tid, R.mids[1], R.A.hex, 'pending'); R.S.store.markRecipient(R.tid, R.mids[1], R.Y.hex, 'pending'); R.clk.t += 20000; return R; };
  const sync = (R, rid) => R.S.svc.processControl(ctlRec(R.A.hex, { a2a: 1, kind: 'a2a.thread.sync', rid, tid: R.tid, heads: [], want: [] }));
  const R1 = mk(); writeFileSync(join(R1.S.inbox.dirs.outbox, `${idOf(R1, R1.A.hex)}.json`), '{corrupt');
  assert.deepEqual(servedIds(sync(R1, 'rid00026100')), [R1.mids[0], R1.mids[2], R1.mids[3]], 'corrupt unheld record: skipped for good');
  const R2 = mk(); writeFileSync(join(R2.S.inbox.dirs.outbox, `${idOf(R2, R2.A.hex)}.json`), '5');
  assert.deepEqual(servedIds(sync(R2, 'rid00026101')), [R2.mids[0], R2.mids[2], R2.mids[3]], 'non-object record: skipped for good');
  for (const [i, bad] of ['[]', '{}', '{"state":5}', '{"state":"bogus"}'].entries()) {
    const Rb = mk(); writeFileSync(join(Rb.S.inbox.dirs.outbox, `${idOf(Rb, Rb.A.hex)}.json`), bad);
    assert.deepEqual(servedIds(sync(Rb, `rid0002610${5 + i}`)), [Rb.mids[0], Rb.mids[2], Rb.mids[3]], `valid JSON but no known state (${bad}): skipped for good`);
  }
  const R3 = mk(); rmSync(join(R3.S.inbox.dirs.outbox, `${idOf(R3, R3.A.hex)}.json`));
  R3.S.inbox.outboxUpdate(idOf(R3, R3.Y.hex), (x) => { x.state = 'failed'; return x; });
  assert.deepEqual(servedIds(sync(R3, 'rid00026102')), [R3.mids[0], R3.mids[2], R3.mids[3]], 'no record for the requester, nobody in flight: permanent skip');
  const R4 = mk(); rmSync(join(R4.S.inbox.dirs.outbox, `${idOf(R4, R4.A.hex)}.json`));
  R4.S.inbox.outboxUpdate(idOf(R4, R4.Y.hex), (x) => { x.state = 'pending'; return x; });
  assert.deepEqual(servedIds(sync(R4, 'rid00026103')), [R4.mids[0]], 'a recipient copy still pending: temporary');
});
t('R24-M1c end to end: m1 failed for the requester, requester-driven rounds still obtain every other message', () => {
  const R = r20Rig({ guard: null, genesisSent: true, n: 5, cfgS: { batchMaxMsgs: 2, batchMaxParts: 1 }, cfgA: R21A });
  R.S.inbox.outboxUpdate(sha256hex(`${R.mids[1]}|${R.A.hex}`).slice(0, 32), (x) => { x.state = 'failed'; x.lastError = 'relay_unreachable'; return x; });
  R.S.store.markRecipient(R.tid, R.mids[1], R.A.hex, 'pending');
  const o = r20Drive(R, 30, { step: 25000 });
  for (const i of [0, 2, 3, 4]) assert.ok(R.A.store.hasMessage(R.tid, R.mids[i]) || R.A.inbox.get(R.mids[i]), `message ${i} reached the requester (${o.rounds} rounds)`);
  assert.ok(!R.A.store.hasMessage(R.tid, R.mids[1]), 'the failed one never arrives');
});
t('R24-L1 a CORRUPT outbox record of a held own message is a permanent skip; a read ERROR stays temporary', () => {
  const mk = () => { const R = r20Rig({ guard: null, genesisSent: true, n: 4, cfgS: { batchMaxMsgs: 10, batchMaxParts: 1 } });
    R.S.store.markRecipient(R.tid, R.mids[1], R.A.hex, 'held', { lastError: 'recipient_not_authorized' });
    R.S.store.markRecipient(R.tid, R.mids[1], R.Y.hex, 'relay_accepted'); R.clk.t += 20000; return R; };
  const sync = (R, rid) => R.S.svc.processControl(ctlRec(R.A.hex, { a2a: 1, kind: 'a2a.thread.sync', rid, tid: R.tid, heads: [], want: [] }));
  const R = mk();
  writeFileSync(join(R.S.inbox.dirs.outbox, `${sha256hex(`${R.mids[1]}|${R.A.hex}`).slice(0, 32)}.json`), '{corrupt');
  assert.deepEqual(servedIds(sync(R, 'rid00024200')), [R.mids[0], R.mids[2], R.mids[3]], 'corrupt record: skipped for good');
  const R2 = mk(); const real = R2.S.inbox.outboxGet.bind(R2.S.inbox);
  R2.S.inbox.outboxGet = () => { throw Object.assign(new Error('io'), { code: 'EIO' }); };
  assert.deepEqual(servedIds(sync(R2, 'rid00024201')), [R2.mids[0]], 'I/O error: temporary'); void real;
});
t('R24-M3 slow-but-healthy guard (400 ms/check, default gap/negative-cache/rounds): a budget stop after packing carries a cursor and all 6 missing messages arrive in order before the gap deadline', () => {
  const R = r20Rig({ guard: ({ text }) => { R.clk.t += 400; return { allow: true, reason: 'pass' }; }, genesisSent: true, n: 7, cfgS: { batchMaxMsgs: 10, batchMaxParts: 1 } });
  const so0 = (() => { R.clk.t += 20000; return R.S.svc.processControl(ctlRec(R.A.hex, { a2a: 1, kind: 'a2a.thread.sync', rid: 'rid00024300', tid: R.tid, heads: [], want: [] })); })();
  const b0 = JSON.parse(so0.out.at(-1).body);
  assert.ok(b0.messages.length >= 1 && b0.messages.length < 7 && b0.cursor === b0.messages.at(-1).id, 'partial batch names its last packed entry');
  R.S.svc._serveReq.clear(); R.S.svc._serveWin.length = 0; R.S.svc._guardVerdicts.clear();   // cold verdicts: only the continuation can finish the walk
  const t0 = R.clk.t;
  const o = r20Drive(R, 40, { step: 6000 });
  assert.ok(!o.incomplete, `converged in ${o.rounds} rounds`);
  assert.ok(R.clk.t - t0 < 120000, 'before the default gap deadline');
  assert.ok(R.mids.every((m) => R.A.store.hasMessage(R.tid, m)));
});
t('R20-W1 during the guard cooldown a serve call reads at most WINDOW store entries (was: up to 20000)', () => {
  let slow = true; let X;
  const R = r20Rig({ guard: () => { if (slow) { slow = false; R.clk.t += 100000; } return { allow: true, reason: 'pass' }; }, genesisSent: true, n: 60, cfgS: { batchMaxMsgs: 1, batchMaxParts: 1 } });
  X = R; void X;
  const mkReq = (n) => { R.clk.t += 11000; return R.S.svc.processControl(ctlRec(R.A.hex, { a2a: 1, kind: 'a2a.thread.sync', rid: `rid${String(9400 + n).padStart(8, '0')}`, tid: R.tid, heads: [], want: [] })); };
  mkReq(1);   // burns the budget: cooldown for A
  let reads = 0; const orig = R.S.store.getMessage.bind(R.S.store); R.S.store.getMessage = (...a) => { reads++; return orig(...a); };
  R.S.store.markRecipient(R.tid, R.mids[0], R.A.hex, 'relay_accepted');
  R.S.svc._guardCool.set(R.A.hex, R.clk.t + 1e9);
  R.S.svc._guardVerdicts.clear();
  const so = mkReq(2); void so;
  const WINDOW = 1 * 1 * 4;
  assert.ok(reads <= WINDOW + 1, `reads during cooldown: ${reads} (WINDOW ${WINDOW})`);
});

t('R22 late arrival after a lost placeholder needs the requester\'s OWN rid; a second sync inside serveMaxPerReqPerTidSec is rate-limited', () => {
  // The interleaving behind the transport scenario-5 flake: the responder R gets a sync with a rid the requester A never sent and A's own
  // relay-stored sync within serveMaxPerReqPerTidSec; R serves the first and rate-limits the second; A drops the answer to the foreign rid
  // (its placeholder is lost, so nothing is unresolved) and m1 never arrives. Only an answer to A's own rid delivers the late m1.
  const { A, X, clk } = pair();
  const Rp = mkPeer('R'); A.reg.set.add(Rp.hex);
  const g = genesis(X, [A.hex, X.hex, Rp.hex], [A.hex]);
  const m1 = child(X, g.mid, [g.mid], [A.hex]); const m2 = child(X, g.mid, [m1.mid], [A.hex]);
  recvStep(A, X.hex, g);
  const i2 = recv(A, X.hex, m2); const h = step(A, i2); assert.equal(h.action, 'hold');
  for (let k = 0; k < 10 && !outboxBy(A, 'thread-ctl').length; k++) { clk.t += 1000; A.svc.tick(); }
  const own = outboxBy(A, 'thread-ctl').map((o) => JSON.parse(o.body)).find((b) => b.kind === 'a2a.thread.sync' && b.want.includes(m1.mid));
  assert.ok(own, 'A asked X (the author) for m1');
  clk.t = h.until + 1; A.svc.tick(); assert.equal(step(A, i2).action, 'deliver');
  assert.ok(A.store.loadPlaceholders(g.mid)[m1.mid].lostAt, 'm1 declared lost');
  // responder side: a participant service R holding g and m1 (standing in for X: it judges the sender only) serves the first sync and
  // rate-limits the second one from the same requester
  const R = mkAgent('R', clk, { authorized: [A.hex, X.hex] });
  recvStep(R, X.hex, g); recvStep(R, X.hex, m1);
  const foreign = syncBody(g.mid, { want: [m1.mid] });
  const s1 = R.svc.processControl(ctlRec(A.hex, foreign)); assert.equal(s1.reason, 'served');
  clk.t += 1000; assert.equal(R.svc.processControl(ctlRec(A.hex, own)).reason, 'rate_limited', 'A\'s own sync is rate-limited behind the foreign one');
  const batchFor = (rid) => ({ ...JSON.parse(s1.out[0].body), rid });
  // requester side: the answer to the foreign rid is dropped, the answer to A's own rid is ingested as a late arrival
  const u = A.svc.processControl(ctlRec(X.hex, batchFor(foreign.rid)));
  assert.equal(u.reason, 'unsolicited'); assert.equal(A.inbox.get(m1.mid), null, 'm1 not ingested from an unsolicited answer');
  const ok = A.svc.processControl(ctlRec(X.hex, batchFor(own.rid)));
  assert.equal(ok.ingested, 1); assert.equal(A.inbox.get(m1.mid).route, 'thread-recovery');
  const r = step(A, m1.mid); assert.equal(r.thread.late, true);
});

// ---------------------------------------------------------------- runner
let failed = 0;
for (const [name, fn] of tests) {
  const t0 = Date.now();
  try { await fn(); console.log(`PASS ${name} (${Date.now() - t0} ms)`); } catch (e) { failed++; console.log(`FAIL ${name}\n  ${(e && e.stack) || e}`); }
}
void readdirSync;
if (failed) { console.log(`${failed} FAILED`); process.exit(1); }
console.log('ALL PASSED');
