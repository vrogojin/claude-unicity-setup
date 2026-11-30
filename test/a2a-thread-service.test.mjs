#!/usr/bin/env node
// Hermetic tests for lib/a2a-thread-service.mjs: real core + store + Inbox + crypto, injected clock, fake registry.
// A tiny `driver` (recv/step/drain) simulates the daemon + classifier + worker around the service.
import { mkdtempSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { Inbox } from '../lib/a2a-inbox.mjs';
import { ThreadStore } from '../lib/a2a-thread-store.mjs';
import { ThreadService } from '../lib/a2a-thread-service.mjs';
import { buildMessage, validateEnvelope, ThreadGraph } from '../lib/a2a-thread.mjs';
import { sha256hex, pubkeyXOnly } from '../lib/a2a-thread-crypto.mjs';

const SELF = fileURLToPath(import.meta.url);
const hex8 = (s) => s.slice(0, 8);

function mkAgent(name, clk, opts = {}) {
  const root = opts.root || mkdtempSync(join(tmpdir(), 'a2a-tsvc-'));
  const priv = sha256hex(`priv-${name}`); const hex = pubkeyXOnly(priv);
  const inbox = new Inbox(root); const store = new ThreadStore(root, { now: () => clk.t });
  const reg = { set: new Set(opts.authorized || []), status(h) { return { authorized: this.set.has(h), caps: ['chat'] }; } };
  const logs = [];
  const svc = new ThreadService({ a2aRoot: root, inbox, store, selfHex: hex, privHex: opts.noKey ? null : priv, cfg: opts.cfg || {}, registry: reg, now: () => clk.t, log: (m) => logs.push(m) });
  return { name, root, priv, hex, inbox, store, reg, svc, logs, clk, actions: [] };
}
const mkPeer = (name) => { const priv = sha256hex(`priv-${name}`); return { name, priv, hex: pubkeyXOnly(priv) }; };
let seq = 0;
const T0 = 1700000000000;
const bm = (peer, o) => buildMessage({ privHex: peer.priv, ts: T0 + (seq++) * 10, ...o });

// ---- driver: daemon + classifier + worker (as far as the thread service can observe)
function recv(A, fromHex, built, { route = 'live', verdictKind } = {}) {
  const id = route === 'live' ? sha256hex(`wrap${++seq}`) : built.mid;
  const r = A.inbox.put({ id, type: 'dm', from: fromHex, to: A.hex, content: built.json, wrap_created_at: Math.floor(A.clk.t / 1000) }, { route, to: A.hex });
  assert.equal(r.status, 'new');
  A.inbox.stage(r.id, 'classified');
  A.inbox.stage(r.id, 'queued', { verdict: { wake: true, kind: verdictKind || JSON.parse(built.json).kind, skill: '', inReplyTo: '' } });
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
const syncBody = (tid, o = {}) => ({ a2a: 1, kind: 'a2a.thread.sync', rid: `rid${String(++seq).padStart(8, '0')}`, tid, heads: [], want: [], ...o });
const outboxBy = (A, kind) => A.inbox.outboxList((o) => !kind || o.kind === kind);
function pair(cfg) { // A (under test) + peer X, mutual authorization
  const clk = { t: Date.now() }; const X = mkPeer('X');
  const A = mkAgent('A', clk, { authorized: [X.hex], cfg });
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
  assert.equal(A.svc.peerCapable(X.hex), true);
  assert.equal(step(A, recv(A, X.hex, genesis(X, [A.hex, X.hex], [A.hex], { text: 'again' }))).action, 'deliver');   // admit is idempotent per record
  const rec = A.inbox.get(id);
  assert.equal(A.svc.admit(rec).action, 'deliver');
});

t('control kinds are not thread records', () => {
  const { A, X } = pair();
  const rec = { id: 'x', body: JSON.stringify({ a2a: 1, kind: 'a2a.thread.sync', rid: 'abcdefgh', tid: 'a'.repeat(64), heads: [], want: [] }) };
  assert.equal(A.svc.isThreadRecord(rec), false);
  assert.equal(A.svc.isThreadRecord({ body: '{"thread": 5, "thread":6}' }), false);
});

t('in-order chain delivers each message', () => {
  const { A, X } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]);
  const m1 = child(X, g.mid, [g.mid], [A.hex]); const m2 = child(X, g.mid, [m1.mid], [A.hex]);
  for (const m of [g, m1, m2]) assert.equal(recvStep(A, X.hex, m).action, 'deliver');
  assert.deepEqual(A.svc.threadView(g.mid).order.map((o) => o.mid), [g.mid, m1.mid, m2.mid]);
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
  assert.deepEqual(log.map((l) => l.r.action), ['deliver', 'deliver', 'deliver']);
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

t('backlog: 70 messages from one author arrive fully inverted, all delivered in causal order, no cap trips', () => {
  const { A, X } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]);
  recvStep(A, X.hex, g);
  const chain = []; let prev = g.mid;
  for (let i = 0; i < 70; i++) { const m = child(X, g.mid, [prev], [A.hex], { text: `n${i}` }); chain.push(m); prev = m.mid; }
  const order = [];
  for (const m of [...chain].reverse()) {
    const id = recv(A, X.hex, m); const r = step(A, id);
    assert.ok(!r.flags.some((f) => f.startsWith('gap_')), `cap tripped: ${r.flags}`);
    assert.equal(r.action, m === chain[0] ? 'deliver' : 'hold', `${r.action} ${r.flags}`);
    if (r.action === 'deliver') order.push(m.mid);
  }
  assert.equal(A.store.listMessages(g.mid).length, 71);
  const log2 = drain(A).filter((l) => l.r.action !== 'hold');            // m1's delivery released m2, which released m3, ...
  assert.equal(log2.length, 69);
  assert.deepEqual([...order, ...log2.map((l) => l.env)], chain.map((m) => m.mid));
  assert.ok(log2.every((l) => l.r.action === 'deliver' && !l.r.flags.length));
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
  // catch-up by age: sat in the queue longer than catchUpSec
  const m2 = child(X, g.mid, [m1.mid], [A.hex]); const id2 = recv(A, X.hex, m2);
  clk.t += 3601 * 1000;
  const r2 = step(A, id2); assert.equal(r2.action, 'context'); assert.ok(r2.flags.includes('catch_up'));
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
  assert.equal(A.svc.threadView(g.mid).heads.length, 20);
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

t('processControl SYNC: served to an authorized participant (oldest-first, <=40000 B/batch, paginated); silent otherwise', () => {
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
      assert.ok(Buffer.byteLength(d.body) <= 40000, 'batch too large');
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
  const out = A.svc.processControl(ctlRec(Y.hex, batch));
  assert.equal(out.handled, true); assert.equal(out.ingested, 2);       // g is a dup, ours is never injected
  assert.ok(existsSync(join(A.root, 'rescan')));
  for (const m of [m1, m2]) { const r = A.inbox.get(m.mid); assert.equal(r.route, 'thread-recovery'); assert.equal(r.from, X.hex); assert.equal(r.body, m.json); assert.equal(r.state, 'received'); }
  assert.equal(A.inbox.get(own.mid), null);
  // the injected records flow through the (simulated) classifier and the gate
  for (const m of [m1, m2]) { A.inbox.stage(m.mid, 'classified'); A.inbox.stage(m.mid, 'queued', { verdict: { wake: true, kind: 'a2a.message' } }); }
  const log = drain(A);
  assert.deepEqual(log.map((l) => [l.env, l.r.action]), [[m1.mid, 'deliver'], [m2.mid, 'deliver']]);
  // idempotent: the same batch again injects nothing
  assert.equal(A.svc.processControl(ctlRec(Y.hex, batch)).ingested, 0);
  // from a non-participant / unauthorized sender: dropped
  const Z = mkPeer('Z'); A.reg.set.add(Z.hex);
  assert.equal(A.svc.processControl(ctlRec(Z.hex, { ...batch, rid: 'rid00000098', messages: [child(X, g.mid, [g.mid], [A.hex], { text: 'q' }).json] })).ingested, 0);
});

t('BATCH: invalid entries strike the responder; 3 strikes => ignored for an hour', () => {
  const clk = { t: Date.now() }; const X = mkPeer('X'); const Y = mkPeer('Y');
  const A = mkAgent('A', clk, { authorized: [X.hex, Y.hex] });
  const g = genesis(X, [A.hex, X.hex, Y.hex], [A.hex]); recvStep(A, X.hex, g);
  const mk = (i) => { const m = child(X, g.mid, [g.mid], [A.hex], { text: `s${i}` }); const e = JSON.parse(m.json); e.text = 'tampered'; return JSON.stringify(e); };
  for (let i = 1; i <= 3; i++) {
    const o = A.svc.processControl(ctlRec(Y.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: `rid0000000${i}`, tid: g.mid, messages: [mk(i)], part: 1, of: 1 }));
    assert.equal(o.ingested, 0);
  }
  assert.ok(A.store.getPeer(Y.hex).ignoredUntil > clk.t); assert.equal(A.svc.stats().ignoredPeers, 1);
  const good = child(X, g.mid, [g.mid], [A.hex], { text: 'good' });
  const o = A.svc.processControl(ctlRec(Y.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: 'rid00000010', tid: g.mid, messages: [good.json], part: 1, of: 1 }));
  assert.deepEqual([o.ingested, o.reason], [0, 'ignored_peer']);
  assert.equal(A.svc.processControl(ctlRec(Y.hex, syncBody(g.mid))).out.length, 0);
  clk.t += 3601000;
  assert.equal(A.svc.processControl(ctlRec(Y.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: 'rid00000011', tid: g.mid, messages: [good.json], part: 1, of: 1 })).ingested, 1);
});

t('revoked author forwarded by an authorized peer: injected, classified by the pipeline (skipped), resolves OPAQUE without re-request', () => {
  const clk = { t: Date.now() }; const X = mkPeer('X'); const Y = mkPeer('Y');
  const A = mkAgent('A', clk, { authorized: [X.hex, Y.hex] });
  const g = genesis(X, [A.hex, X.hex, Y.hex], [A.hex]); recvStep(A, X.hex, g);
  const mx = child(X, g.mid, [g.mid], [A.hex], { text: 'from X, later revoked' });
  A.reg.set.delete(X.hex);                                             // X revoked
  const o = A.svc.processControl(ctlRec(Y.hex, { a2a: 1, kind: 'a2a.thread.batch', rid: 'rid00000020', tid: g.mid, messages: [mx.json], part: 1, of: 1 }));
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
  clk.t += 31000; assert.equal(A.svc.tick().backfill, true); assert.ok(JSON.parse(readFileSync(bf, 'utf-8')).requestedAt > first);
  // rounds continue every 10 min, capped at maxRounds (5) per placeholder
  let total = 2;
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

t('stats(), listThreads(), threadView()', () => {
  const { A, X } = pair();
  const g = genesis(X, [A.hex, X.hex], [A.hex]); recvStep(A, X.hex, g);
  const m2 = child(X, g.mid, [sha256hex('nope')], [A.hex]); recvStep(A, X.hex, m2);
  const s = A.svc.stats(); assert.equal(s.threads, 1); assert.equal(s.held, 1); assert.equal(s.lostPlaceholders, 0);
  const l = A.svc.listThreads(); assert.equal(l.length, 1); assert.equal(l[0].messages, 2); assert.equal(l[0].unresolved, 1);
  const v = A.svc.threadView(g.mid); assert.equal(v.order.length, 2); assert.equal(v.placeholders.length, 1); assert.equal(v.meta.topic, 'topic');
  assert.equal(v.order[0].state, 'delivered'); assert.equal(v.order[1].state, 'pending');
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
