// a2a-round11.test.mjs — regression tests for review round 10 findings (hermetic; fake courier, no relay, no model).
//   node test/a2a-round11.test.mjs
// Root: the (gen, owner, state) fence was not a unique per-ATTEMPT token and some writers (answer-window close, prune, reopen, recovery) sat outside it.
// Fix: per-attempt claim token (`tok`, regenerated at every claim/recovery/retry/restart) + per-record incarnation id (`inc`, survives nothing a prune removes) compared by every
// writer; every answer/marker/prompt mutation under the answer lock with a delivery fence; multi-file transitions ordered so a crash leaves recoverable evidence.
// (R11-3, the worker's treatment of `held, ambiguous`, lives in test/a2a-worker.test.mjs next to the other held-dispatch tests.)
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round11-')); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const BR = join(TMP, 'bridge'); const SESS = join(TMP, 'sessions'); mkdirSync(SESS, { recursive: true }); mkdirSync(BR, { recursive: true });
const FAKE_LOG = join(TMP, 'courier.log'); const FAKE_CTL = join(TMP, 'courier-ctl.json'); const FAKE_INBOX = join(TMP, 'session-inbox.jsonl');
Object.assign(process.env, { A2A_BRIDGE_DIR: BR, A2A_SESSIONS_DIR: SESS, FAKE_LOG, FAKE_CTL, FAKE_INBOX, A2A_CLAUDE_BIN: join(HERE, 'lib/fake-courier.mjs') });
writeFileSync(join(BR, 'bridge.json'), JSON.stringify({ courier: { bin: join(HERE, 'lib/fake-courier.mjs'), timeoutSec: 10 }, backoffSec: [0.05, 0.05], maxDeliveryAttempts: 3 }));
const { Bridge } = await import('../lib/a2a-bridge.mjs');
const BL = await import('../lib/a2a-bridge-lib.mjs');
const { BridgeStore, answerFileOf, closedMarkerOf, withAnswerLock } = BL;
const promptFileOf = (project, msgId) => join(project, '.claude', 'agent', 'a2a', 'session-prompts', `${msgId}.txt`);
const { SessionAdapter } = await import('../lib/a2a-adapters/session.mjs');

let failed = 0, passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MSG = (n) => (0x1100 + n).toString(16).padStart(64, 'e'); const BID = 'c'.repeat(64); const D = { peer: 'cc', kind: 'a2a.message' };
const ME = process.pid; const PK = 'b'.repeat(64); const OLD = new Date(Date.now() - 30 * 86400000).toISOString();
const putSession = (sessionId) => writeFileSync(join(SESS, `${ME}.json`), JSON.stringify({ pid: ME, sessionId, name: 'fake-session', status: 'idle', cwd: '/x', kind: 'interactive' }));
const pointers = () => (existsSync(FAKE_INBOX) ? readFileSync(FAKE_INBOX, 'utf-8').trim().split('\n').filter(Boolean).length : 0);
const ctl = (o) => writeFileSync(FAKE_CTL, JSON.stringify(o));
const reset = () => { for (const f of [FAKE_LOG, FAKE_LOG + '.n', FAKE_INBOX, FAKE_CTL]) rmSync(f, { force: true }); };
let seq = 0;
const setBinding = (proj, b) => writeFileSync(join(proj, '.claude/agent/binding.json'), JSON.stringify({ id: BID, state: 'active', epoch: 1, native_ref: 'sid-A', adapter: 'claude-headless', ...b }));
const mkProject = (sid = 'sid-A', { binding = true } = {}) => {
  const proj = join(TMP, `p${++seq}`); mkdirSync(join(proj, '.claude/agent/a2a/session-answers'), { recursive: true }); if (binding) setBinding(proj, { native_ref: sid });
  const pk = (seq.toString(16).padStart(2, '0') + PK).slice(0, 64); putSession(sid);
  new BridgeStore().mutateRegistry((r) => { r.sessions[pk] = { project: proj, pid: ME, sessionId: sid, receiverClass: 'bypass', registeredAt: new Date().toISOString() }; });
  return { proj, pk };
};
const reg = (pk, sid) => new BridgeStore().mutateRegistry((r) => { r.sessions[pk].sessionId = sid; });
const mkBridge = () => new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false });
const adapterFor = (proj, pk, cfg = {}) => new SessionAdapter(cfg, proj, { project: proj, selfHex: pk, inboxRoot: join(proj, '.claude/agent/a2a'), lib: join(HERE, '..', 'lib') });

console.log('== 1. per-attempt claim token: recovery + replacement claim ==');
await t('R11-1: an old courier that outlives `recovered_from_sending` (same gen, same owner) can neither fail the replacement attempt nor cause its success to be dropped', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(1);
  const key = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key;
  ctl({ mode: 'refuse', delayMs: 400 }); const bA = mkBridge(); const runA = bA.deliver(st.getDelivery(key));   // attempt A: will FAIL at ~400 ms
  await sleep(200); const tokA = st.getDelivery(key).tok; assert.equal(st.getDelivery(key).state, 'sending');
  st.updateDelivery(key, (r) => { r.sendingAt = OLD; return r; });                                            // A looks dead: a replacement bridge recovers it
  ctl({ delayMs: 600 }); const bB = mkBridge(); bB.kick(); await sleep(60); bB.kick();                           // recovery -> pending, then B claims it and sends (OK, slow)
  const mid = st.getDelivery(key); assert.equal(mid.state, 'sending', `replacement claimed (state ${mid.state})`); assert.equal(mid.gen, 1, 'same generation: only the token distinguishes the attempts');
  await runA;                                                                                                   // A's failure lands now
  const afterA = st.getDelivery(key); assert.equal(afterA.state, 'sending', `A's failure must not touch B's attempt (state ${afterA.state})`); assert.ok(!afterA.events.some((e) => e.stage === 'retry'), 'no stale retry event');
  for (let i = 0; i < 40 && st.getDelivery(key).state === 'sending'; i++) await sleep(100);
  const fin = st.getDelivery(key); assert.equal(fin.state, 'delivered', `B's success is applied (state ${fin.state})`); assert.equal(pointers(), 1);
  assert.notEqual(mid.tok, tokA, 'every claim/recovery mints a fresh token'); bB.stop(); bA.stop();
});

console.log('== 2. answer-window close carries the delivery; close() cancels waits ==');
await t('R11-2: a waiter of an old delivery cycle cannot tombstone the window after ensureDelivery restarted the message for B: B\'s reply is accepted', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(2); const af = answerFileOf(proj, msgId);
  const key = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key; st.updateDelivery(key, (r) => { r.state = 'delivered'; r.owner = 'sid-A'; r.deliveredAt = new Date().toISOString(); return r; });
  const ad = adapterFor(proj, pk); const w = ad.awaitAnswer({ msgId, timeoutMs: 350 }); w.catch(() => {});   // outstanding wait of A's cycle
  await sleep(100); setBinding(proj, { native_ref: 'sid-B', epoch: 2 }); putSession('sid-B'); reg(pk, 'sid-B');
  const r = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }); assert.equal(r.status, 'restarted'); assert.equal(r.rec.owner, 'sid-B');
  await assert.rejects(w, (e) => e && e.code === 'E_FENCE', 'the stale wait is dropped as fenced');
  assert.equal(existsSync(af), false, 'no tombstone was written by the old waiter'); assert.equal(BL.answerWindowClosed(af), false);
  assert.equal(BL.publishAnswerOnce(af, proj, JSON.stringify({ text: 'B-answer', owner: 'sid-B', epoch: 2 }), () => true), true, 'B\'s reply is accepted');
});
await t('R11-2: SessionAdapter.close() cancels outstanding waits: nothing closes the window afterwards', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(3); const af = answerFileOf(proj, msgId);
  const key = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key; st.updateDelivery(key, (r) => { r.state = 'delivered'; return r; });
  const ad = adapterFor(proj, pk); const w = ad.awaitAnswer({ msgId, timeoutMs: 400 }); await sleep(80); ad.close();
  const res = await Promise.race([w, sleep(250).then(() => 'still-waiting')]); assert.notEqual(res, 'still-waiting', 'close() resolved the wait immediately'); assert.equal(res.status, 'cancelled');
  await sleep(450); assert.equal(existsSync(af), false, 'a closed adapter never writes a tombstone');
});

console.log('== 4. incarnation: prune + recreation never matches a stale observation ==');
await t('R11-4: a courier of a PRUNED record cannot complete the RECREATED record (both gen 1, same owner, both `sending`)', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(4);
  const rec1 = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec; const key = rec1.key;
  ctl({ delayMs: 500 }); const bA = mkBridge(); const runA = bA.deliver(st.getDelivery(key)); await sleep(150);
  st.updateDelivery(key, (r) => { r.state = 'delivered'; r.createdAt = OLD; r.deliveredAt = OLD; return r; });          // (the record reached a terminal state by another path and aged out)
  assert.equal(st.prune(1), 1, 'pruned'); assert.equal(st.getDelivery(key), null);
  const rec2 = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec; assert.equal(rec2.gen, 1, 'recreation starts at gen 1 again');
  ctl({ delayMs: 700 }); const bB = mkBridge(); const runB = bB.deliver(st.getDelivery(key)); await sleep(100);
  await runA; await sleep(60);                                                                                               // A's completion lands while B is still in flight
  assert.equal(st.getDelivery(key).state, 'sending', 'the old incarnation\'s completion is dropped');
  await runB; assert.equal(st.getDelivery(key).state, 'delivered'); assert.notEqual(rec2.inc, rec1.inc, 'a NEW incarnation'); bA.stop(); bB.stop();
});

console.log('== 5. crash ordering in ensureDelivery restart ==');
await t('R11-5a: a crash while persisting the restarted record leaves the tombstone in place: the retry restarts and a pointer is sent', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(5); const af = answerFileOf(proj, msgId);
  const key = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key; st.updateDelivery(key, (r) => { r.state = 'delivered'; r.deliveredAt = new Date().toISOString(); return r; });
  writeFileSync(af, JSON.stringify({ tombstone: true, closedAt: new Date().toISOString() }));
  const w0 = st._write.bind(st); let boom = true; st._write = (...a) => { if (boom) { boom = false; throw new Error('crash'); } return w0(...a); };
  assert.throws(() => st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }), /crash/);
  const r = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }); assert.equal(r.status, 'restarted', `retry must restart (got ${r.status})`);
  await mkBridge().deliver(st.getDelivery(key)); assert.equal(pointers(), 1, 'the pointer is sent'); assert.equal(st.getDelivery(key).state, 'delivered');
});
await t('R11-5b: a crash AFTER the restarted record is durable but BEFORE the tombstone/marker is removed: the retry restarts again and a pointer is sent (never `dup` forever)', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(6); const af = answerFileOf(proj, msgId);
  const key = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key; st.updateDelivery(key, (r) => { r.state = 'delivered'; r.deliveredAt = new Date().toISOString(); return r; });
  writeFileSync(af, JSON.stringify({ tombstone: true, closedAt: new Date().toISOString() })); writeFileSync(closedMarkerOf(af), '{}');
  st._afterRestartWrite = () => { throw new Error('crash-between'); };
  assert.throws(() => st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }), /crash-between/);
  assert.equal(st.getDelivery(key).state, 'pending', 'the new cycle is durable'); assert.ok(existsSync(af) && existsSync(closedMarkerOf(af)), 'old window state still there (recoverable evidence)');
  st._afterRestartWrite = null; const r = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }); assert.equal(r.status, 'restarted'); assert.equal(existsSync(af), false); assert.equal(existsSync(closedMarkerOf(af)), false);
  await mkBridge().deliver(st.getDelivery(key)); assert.equal(pointers(), 1);
});

console.log('== 6. prune vs prompt/answer writers ==');
await t('R11-6a: prune takes the ANSWER lock for its deletions: while a reply/marker writer holds it, nothing is deleted', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(7); const af = answerFileOf(proj, msgId);
  const key = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D, prompt: 'peer text' }).rec.key; st.updateDelivery(key, (r) => { r.state = 'delivered'; r.createdAt = OLD; r.deliveredAt = OLD; return r; });
  mkdirSync(dirname(promptFileOf(proj, msgId)), { recursive: true }); writeFileSync(promptFileOf(proj, msgId), 'peer text');
  let n = -1; withAnswerLock(proj, af, () => { n = st.prune(1); });
  assert.equal(n, 0, 'prune did not delete under a held answer lock'); assert.ok(existsSync(promptFileOf(proj, msgId)) && st.getDelivery(key), 'prompt and record untouched');
  assert.equal(st.prune(1), 1, 'prune succeeds once the lock is free'); assert.equal(existsSync(promptFileOf(proj, msgId)), false);
});
await t('R11-6b: the prompt is written inside ensureDelivery (both locks), after the guard: a refused guard leaves NO prompt file; an accepted one has the prompt BEFORE the record exists to the bridge', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const msgId = MSG(8); let calls = 0;
  const ad = adapterFor(proj, pk); const r = await ad.runTurn({ prompt: 'p', msgId, guard: () => ++calls < 2, meta: D });
  assert.equal(r.status, 'held'); assert.equal(existsSync(promptFileOf(proj, msgId)), false, 'a refused guard published no prompt');
  const st = new BridgeStore(); const m2 = MSG(9); const put = st.ensureDelivery({ msgId: m2, pubkey: pk, project: proj, ...D, prompt: 'hello' }); assert.equal(put.status, 'new'); assert.equal(readFileSync(promptFileOf(proj, m2), 'utf-8'), 'hello');
});

console.log('== 7. null-owner completion ==');
await t('R11-7: a binding that becomes active DURING a legacy (no-binding) send: the completion is not recorded as delivered (re-queued for the new owner)', async () => {
  reset(); const { proj, pk } = mkProject('sid-A', { binding: false }); const st = new BridgeStore(); const msgId = MSG(10);
  const key = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key; assert.equal(st.getDelivery(key).owner, undefined);
  ctl({ delayMs: 400 }); const b = mkBridge(); const run = b.deliver(st.getDelivery(key)); await sleep(150); setBinding(proj, { native_ref: 'sid-A', epoch: 1 }); await run;
  const rec = st.getDelivery(key); assert.equal(rec.state, 'pending', `state ${rec.state}`); assert.ok(rec.events.some((e) => e.stage === 'owner_moved_after_send'));
  ctl({}); await b.deliver(st.getDelivery(key)); assert.equal(st.getDelivery(key).state, 'delivered'); assert.equal(st.getDelivery(key).owner, 'sid-A');
  assert.equal(typeof st.resetDelivery, 'undefined', 'the unfenced resetDelivery is gone');
});

console.log('== 8. monitor/class writers carry owner + token ==');
await t('R11-8: the monitor drops its write when the record\'s owner or attempt token changed after its snapshot (same gen, same state)', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(11);
  const key = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key; st.updateDelivery(key, (r) => { r.state = 'delivered'; r.deliveredAt = new Date().toISOString(); return r; });
  const snap = st.getDelivery(key); const b = new Bridge({ store: st, log: () => {}, supervise: false });
  const real = st.listDeliveries.bind(st);
  for (const mutate of [(r) => { r.owner = 'sid-B'; }, (r) => { BL.newTok(r); }]) {
    st.updateDelivery(key, (r) => { r.classChecked = undefined; r.owner = 'sid-A'; return r; });
    st.listDeliveries = (f) => { const out = real(f); st.updateDelivery(key, (r) => { mutate(r); return r; }); return out; };   // the change lands between the snapshot and the write
    b.monitor(); st.listDeliveries = real;
    assert.equal(st.getDelivery(key).classChecked, undefined, `a stale monitor write must be dropped (${String(mutate).slice(0, 40)})`); assert.ok(snap);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
