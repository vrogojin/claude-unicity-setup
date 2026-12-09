// a2a-round10.test.mjs — regression tests for review round 9 findings (hermetic; fake courier, no relay, no model).
//   node test/a2a-round10.test.mjs
// Common root of A-D: a delivery record mutated by a STALE actor (a courier / bridge pass / previous-owner observation made before a restart or rebind).
// The fix is a per-delivery GENERATION compare-and-set inside the delivery lock.
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round10-')); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const BR = join(TMP, 'bridge'); const SESS = join(TMP, 'sessions'); mkdirSync(SESS, { recursive: true }); mkdirSync(BR, { recursive: true });
const FAKE_LOG = join(TMP, 'courier.log'); const FAKE_CTL = join(TMP, 'courier-ctl.json'); const FAKE_INBOX = join(TMP, 'session-inbox.jsonl');
Object.assign(process.env, { A2A_BRIDGE_DIR: BR, A2A_SESSIONS_DIR: SESS, FAKE_LOG, FAKE_CTL, FAKE_INBOX, A2A_CLAUDE_BIN: join(HERE, 'lib/fake-courier.mjs') });
writeFileSync(join(BR, 'bridge.json'), JSON.stringify({ courier: { bin: join(HERE, 'lib/fake-courier.mjs'), timeoutSec: 10 }, backoffSec: [0.05, 0.05], maxDeliveryAttempts: 3 }));
const { Bridge } = await import('../lib/a2a-bridge.mjs');
const BL = await import('../lib/a2a-bridge-lib.mjs');
const { BridgeStore, answerFileOf, closedMarkerOf } = BL;
const { SessionAdapter } = await import('../lib/a2a-adapters/session.mjs');
const { CodexAdapter } = await import('../lib/a2a-adapters/codex.mjs');
const { legacyShim } = await import('../lib/a2a-adapter-contract.mjs');

let failed = 0, passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MSG = (n) => n.toString(16).padStart(64, 'f'); const ID = 'abcd1234'; const BID = 'c'.repeat(64); const D = { peer: 'cc', kind: 'a2a.message' };
const ME = process.pid; const PK = 'b'.repeat(64);
const putSession = (sessionId) => writeFileSync(join(SESS, `${ME}.json`), JSON.stringify({ pid: ME, sessionId, name: 'fake-session', status: 'idle', cwd: '/x', kind: 'interactive' }));
const pointers = () => (existsSync(FAKE_INBOX) ? readFileSync(FAKE_INBOX, 'utf-8').trim().split('\n').filter(Boolean).length : 0);
const ctl = (o) => writeFileSync(FAKE_CTL, JSON.stringify(o));
const reset = () => { for (const b of bridges.splice(0)) b.stopped = true; for (const f of [FAKE_LOG, FAKE_LOG + '.n', FAKE_INBOX, FAKE_CTL]) rmSync(f, { force: true }); };
let seq = 0;
const setBinding = (proj, b) => writeFileSync(join(proj, '.claude/agent/binding.json'), JSON.stringify({ id: BID, state: 'active', epoch: 1, native_ref: 'sid-A', adapter: 'claude-headless', ...b }));
// a project registered with the bridge: registered session = native owner of the binding (sid-A by default)
const mkProject = (sid = 'sid-A', binding = {}) => {
  const proj = join(TMP, `p${++seq}`); mkdirSync(join(proj, '.claude/agent/a2a/session-answers'), { recursive: true }); setBinding(proj, { native_ref: sid, ...binding });
  const pk = (seq.toString(16).padStart(2, '0') + PK).slice(0, 64); putSession(sid);
  new BridgeStore().mutateRegistry((r) => { r.sessions[pk] = { project: proj, pid: ME, sessionId: sid, receiverClass: 'bypass', registeredAt: new Date().toISOString() }; });
  return { proj, pk };
};
const reg = (pk, sid) => new BridgeStore().mutateRegistry((r) => { r.sessions[pk].sessionId = sid; });
// Every Bridge a test creates is remembered and STOPPED by the next reset(): a Bridge keeps background timers (a dropped claim schedules kick() 50 ms
// later) and all of them share this file's bridge root, so a leftover Bridge of an earlier test would deliver a LATER test's pending record
// concurrently with it (a second courier: pointers 2 !== 1 under load).
const bridges = [];
const mkBridge = () => { const b = new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false }); bridges.push(b); return b; };

console.log('== A. stale courier completion ==');
await t('R10-A: courier A in flight, binding moves to B and the record restarts for B: A\'s completion is DROPPED (record stays pending for B, gen bumped), B still gets a pointer', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(1);
  const put = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }); const key = put.rec.key;
  ctl({ delayMs: 600 }); const b = mkBridge(); const run = b.deliver(st.getDelivery(key));
  await sleep(250); assert.equal(st.getDelivery(key).state, 'sending', 'courier A is in flight');
  setBinding(proj, { native_ref: 'sid-B', epoch: 2 }); putSession('sid-B'); reg(pk, 'sid-B');
  const r = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }); assert.equal(r.status, 'restarted'); const gen2 = r.rec.gen;
  await run;
  const rec = st.getDelivery(key);
  assert.equal(rec.state, 'pending', `stale completion must not mark it delivered (state ${rec.state}, sessionId ${rec.sessionId}, owner ${rec.owner})`); assert.equal(rec.owner, 'sid-B'); assert.equal(rec.gen, gen2); assert.notEqual(rec.sessionId, 'sid-A');
  ctl({}); await b.deliver(st.getDelivery(key)); const fin = st.getDelivery(key); assert.equal(fin.state, 'delivered'); assert.equal(fin.owner, 'sid-B'); assert.equal(fin.sessionId, 'sid-B');
});
await t('R10-A: the same fence drops a stale FAILURE/retry write', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(2);
  const key = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key;
  ctl({ mode: 'refuse', delayMs: 500 }); const b = mkBridge(); const run = b.deliver(st.getDelivery(key)); await sleep(200);
  st.updateDelivery(key, (r) => BL.restartCycle(r, 'reset_by_test', 'sid-A')); const g = st.getDelivery(key).gen; await run;
  const rec = st.getDelivery(key); assert.equal(rec.state, 'pending'); assert.equal(rec.gen, g); assert.ok(!rec.events.some((e) => e.stage === 'retry' || e.stage === 'failed'), 'no stale retry/failed event'); assert.equal(rec.lastError, undefined);
});

console.log('== B. stale window-closed observation ==');
await t('R10-B: the bridge observed `closed`, a worker restarts the cycle (marker removed) before the bridge\'s write: nothing is marked delivered, the requeue is not lost, the pointer is sent', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(3); const af = answerFileOf(proj, msgId);
  const key = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key; writeFileSync(closedMarkerOf(af), '{}');
  const snap = st.getDelivery(key);
  // the worker's requeue lands right before the bridge's FIRST write (old: updateDelivery after observing `closed`; new: the claim inside the lock)
  let did = false; const hook = (orig) => function (...a) { if (!did) { did = true; const r = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }); assert.equal(r.status, 'restarted'); } return orig.apply(this, a); };
  st.updateDelivery = hook(st.updateDelivery.bind(st)); st.casDelivery = hook(st.casDelivery.bind(st));
  const b = new Bridge({ store: st, log: () => {}, supervise: false }); bridges.push(b);
  // This test drives every delivery by hand. A dropped claim schedules Bridge.kick() 50 ms later, which would deliver the requeued record in the
  // background, concurrently with the explicit deliver() below (under load both send: pointers 2 !== 1). Production never has two drivers (kick
  // serialises per destination through destBusy), so the test must not either.
  b.kick = () => {};
  await b.deliver(snap);
  const rec = st.getDelivery(key); assert.ok(did, 'the worker restart was injected');
  assert.equal(rec.state, 'pending', `a stale closed-window observation must not mark the restarted cycle delivered (state ${rec.state})`); assert.equal(pointers(), 0);
  await b.deliver(st.getDelivery(key)); assert.equal(pointers(), 1, 'the requeued message is pointed at'); assert.equal(st.getDelivery(key).state, 'delivered');
});

console.log('== C. owner stamped at the delivered transition ==');
await t('R10-C: record created under A and held, binding moves to B, the bridge delivers to B: owner is B and reconcile reports it pending (no second pointer)', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(4);
  const key = st.putDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key; assert.equal(st.getDelivery(key).owner, 'sid-A');
  setBinding(proj, { native_ref: 'sid-B', epoch: 2 }); putSession('sid-B'); reg(pk, 'sid-B');
  await mkBridge().deliver(st.getDelivery(key)); const rec = st.getDelivery(key); assert.equal(rec.state, 'delivered'); assert.equal(rec.owner, 'sid-B', 'owner stamped from the CURRENT binding at the transition');
  const ad = new SessionAdapter({}, proj, { project: proj, selfHex: pk, inboxRoot: join(proj, '.claude/agent/a2a'), lib: join(HERE, '..', 'lib') });
  const rc = ad.reconcile({ msgId }); assert.equal(rc.found, true, JSON.stringify(rc)); assert.equal(rc.pending, true);
  assert.equal(st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).status, 'dup', 'no restart => no second pointer');
});

console.log('== D. ownerless delivery records ==');
await t('R10-D: an ownerless record (sessionId A, delivered) after a rebind to B: reconcile says not delivered, ensureDelivery restarts it for B', () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(5);
  const key = st.putDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key;
  st.updateDelivery(key, (r) => { r.state = 'delivered'; r.sessionId = 'sid-A'; r.deliveredAt = new Date().toISOString(); r.owner = undefined; return r; });   // written before owner stamping
  setBinding(proj, { native_ref: 'sid-B', epoch: 2 });
  const ad = new SessionAdapter({}, proj, { project: proj, selfHex: pk, inboxRoot: join(proj, '.claude/agent/a2a'), lib: join(HERE, '..', 'lib') });
  assert.deepEqual(ad.reconcile({ msgId }), { found: false, verified: true });
  const r = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }); assert.equal(r.status, 'restarted'); assert.equal(r.rec.state, 'pending'); assert.equal(r.rec.owner, 'sid-B');
});
await t('R10-D: an ownerless record with NO session evidence under an active binding cannot be proven the current owner\'s: it restarts for the current owner (once)', () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(6);
  const key = st.putDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key; st.updateDelivery(key, (r) => { r.state = 'delivered'; r.owner = undefined; return r; });
  const r1 = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }); assert.equal(r1.status, 'restarted'); assert.equal(r1.rec.owner, 'sid-A');
  assert.equal(st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).status, 'dup', 'stamped now: no restart loop');
});

console.log('== E. shim close() reaches the executing adapter\'s guard ==');
const fakeAd = (extra = {}) => { const a = { name: 'f', calls: 0, provision: async () => ({ sessionId: 's1' }), runTurn: async () => { a.calls++; return { status: 'completed', turnId: 'tt', threadId: 'th' }; }, reconcile: () => ({ found: undefined }), ...extra }; return a; };
await t('R10-E: close() while an adapter is still initialising: the guard it checks at its boundary refuses; nothing runs', async () => {
  const ad = fakeAd({ runTurn: async ({ guard }) => { await sleep(80); if (!guard()) return { status: 'held', error: 'guard_refused' }; ad.calls++; return { status: 'completed', turnId: 'tt', threadId: 'th' }; } });
  const shim = legacyShim(ad, { readFile: () => 'hi', identity: ID, session: { sessionId: 's1' } });
  const p = shim.submit({ identity: ID, delivery_ref: MSG(7), prompt_ref: 'p' }); await sleep(30); shim.close(); const r = await p;
  assert.equal(ad.calls, 0, 'the turn must not run after close()'); assert.equal(r.accepted, false);
});
await t('R10-E: CodexAdapter with delayed server initialisation: close() before turn/start => turn/start is never sent', async () => {
  const ad = new CodexAdapter({}, TMP); const sent = []; const srv = new EventEmitter(); srv.exited = false;
  srv.request = async (m) => { sent.push(m); return m === 'thread/read' ? { thread: { status: { type: 'idle' } } } : {}; };
  ad._ensureLoaded = async () => { await sleep(80); return srv; };
  const shim = legacyShim(ad, { readFile: () => 'hi', identity: ID, session: { threadId: 'th1' } });
  const p = shim.submit({ identity: ID, delivery_ref: MSG(8), prompt_ref: 'p' }); await sleep(30); shim.close(); const r = await p;
  assert.ok(!sent.includes('turn/start'), `turn/start was sent after close(): ${sent.join(',')}`); assert.equal(r.accepted, false);
});

console.log('== F. one answer-validity predicate (epoch + owner) ==');
await t('R10-F: with NO marker, an answer of the current owner with epoch 99 / 0 / none is not accepted by readAnswer, answerStatus or reconcile, and does not suppress the pointer', async () => {
  let n = 0;
  for (const ans of [{ text: 'x', owner: 'sid-A', epoch: 99 }, { text: 'x', owner: 'sid-A', epoch: 0 }, { text: 'x', owner: 'sid-A' }]) {
    reset(); const { proj, pk } = mkProject('sid-A', { epoch: 2 }); const st = new BridgeStore(); const msgId = MSG(20 + n++); const af = answerFileOf(proj, msgId);
    const key = st.putDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key; writeFileSync(af, JSON.stringify(ans));
    const ad = new SessionAdapter({}, proj, { project: proj, selfHex: pk, inboxRoot: join(proj, '.claude/agent/a2a'), lib: join(HERE, '..', 'lib') });
    assert.equal(ad.readAnswer(msgId), null, JSON.stringify(ans)); assert.equal(BL.answerStatus(af, proj), 'open'); assert.equal(ad.reconcile({ msgId }).completed, undefined);
    await mkBridge().deliver(st.getDelivery(key)); assert.equal(pointers(), 1, `the pointer is sent: ${JSON.stringify(ans)}`); assert.equal(st.getDelivery(key).state, 'delivered');
  }
  reset(); const { proj, pk } = mkProject('sid-A', { epoch: 2 }); const msgId = MSG(30); const af = answerFileOf(proj, msgId); writeFileSync(af, JSON.stringify({ text: 'ok', owner: 'sid-A', epoch: 2 }));
  assert.equal(BL.answerStatus(af, proj), 'answered', 'a valid answer is still accepted');
});

console.log('== H. held after publication is ambiguous ==');
await t('R10-H: SessionAdapter whose guard flips while waiting for the pointer (record exists): `held` carries ambiguous, and the shim keeps the intent and reports ambiguous', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); let open = true; setTimeout(() => { open = false; }, 150);
  const ad = new SessionAdapter({ deliveryTimeoutSec: 1 }, proj, { project: proj, selfHex: pk, inboxRoot: join(proj, '.claude/agent/a2a'), lib: join(HERE, '..', 'lib') });
  const r = await ad.runTurn({ prompt: 'p', msgId: MSG(40), guard: () => open }); assert.equal(r.status, 'held'); assert.equal(r.ambiguous, true);
  const fake = { name: 'f', provision: async () => ({ sessionId: 's1' }), runTurn: async () => ({ status: 'held', ambiguous: true, error: 'late' }), reconcile: () => ({ found: undefined }) };
  let saved = null; const state = { load: () => (saved ? JSON.parse(JSON.stringify(saved)) : null), save: (o) => { saved = JSON.parse(JSON.stringify(o)); } };
  const shim = legacyShim(fake, { readFile: () => 'hi', identity: ID, state, session: { sessionId: 's1' } });
  const s = await shim.submit({ identity: ID, delivery_ref: MSG(41), prompt_ref: 'p' }, { guard: () => true });
  assert.equal(s.accepted, false); assert.equal(s.ambiguous, true, JSON.stringify(s)); assert.ok(saved.unresolved[MSG(41)], 'the intent is kept');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
