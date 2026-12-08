// a2a-round9.test.mjs — regression tests for review round 8 findings (hermetic; no relay, no model).
//   node test/a2a-round9.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import * as BL from '../lib/a2a-bridge-lib.mjs';
import { BridgeStore, answerFileOf, closedMarkerOf, closeAnswerWindow } from '../lib/a2a-bridge-lib.mjs';
import { SessionAdapter } from '../lib/a2a-adapters/session.mjs';
import { legacyShim, durableSubmit } from '../lib/a2a-adapter-contract.mjs';
import { IdentityStore, main as identityMain, _setDirSyncForTest as setIdDirSync } from '../lib/a2a-identity.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round9-')); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0, passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const MSG = (n) => n.toString(16).padStart(64, 'e'); const PK = 'b'.repeat(64); const ID = 'abcd1234'; const BID = 'c'.repeat(64);
let seq = 0;
const setBinding = (proj, b) => writeFileSync(join(proj, '.claude/agent/binding.json'), JSON.stringify({ id: BID, state: 'active', epoch: 1, native_ref: 'sid-A', adapter: 'claude-headless', ...b }));
const mkProject = (binding) => { const proj = join(TMP, `p${++seq}`); mkdirSync(join(proj, '.claude/agent/a2a/session-answers'), { recursive: true }); if (binding) setBinding(proj, binding); return proj; };
const mkStore = () => new BridgeStore(join(TMP, `bridge${++seq}`));
const mkAdapter = (proj, cfg = {}) => { process.env.A2A_BRIDGE_DIR = join(TMP, `bridge${++seq}`); return new SessionAdapter({ deliveryTimeoutSec: 1, ...cfg }, proj, { project: proj, selfHex: PK, inboxRoot: join(proj, '.claude/agent/a2a'), lib: join(HERE, '..', 'lib') }); };
const D = { peer: 'cc', kind: 'a2a.message' };
const mkIdRoot = (state = 'active') => {
  const root = join(TMP, `idroot${++seq}`); process.env.A2A_IDENTITY_ROOT = root; const id = 'd'.repeat(64); const sr = join(root, id.slice(0, 8));
  mkdirSync(join(sr, '.claude/agent'), { recursive: true });
  writeFileSync(join(sr, '.claude/agent/binding.json'), JSON.stringify({ id, host: 'h', os_principal: 'u', adapter: 'claude-headless', native_ref: 'sid-1', workspace: TMP, state_root: sr, created: 'x', state, epoch: 1 }));
  return { root, id, sr };
};
const capture = async (fn) => { const log = []; const err = []; const ol = console.log; const oe = console.error; console.log = (...a) => log.push(a.join(' ')); console.error = (...a) => err.push(a.join(' ')); try { await fn(); } finally { console.log = ol; console.error = oe; } return { log: log.join('\n'), err: err.join('\n') }; };
const eio = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };

console.log('== A. CLI keeps durable:false ==');
await t('R9-A: `revoke` whose directory fsync fails prints durable:false + warnings on stdout and a WARNING on stderr (exit stays 0: the change is applied)', async () => {
  const { id } = mkIdRoot(); const old = setIdDirSync(eio); let code; let out;
  try { out = await capture(async () => { code = await identityMain(['revoke', '--id', id.slice(0, 8), '--operator', '--json'], process.env); }); } finally { setIdDirSync(old); }
  assert.equal(code, 0); const j = JSON.parse(out.log); assert.equal(j.state, 'revoked'); assert.equal(j.durable, false); assert.ok(Array.isArray(j.warnings) && j.warnings.length);
  assert.match(out.err, /WARNING.*NOT confirmed durable/);
});
await t('R9-A: release and attach carry the same fields; a durable change prints neither', async () => {
  const { id } = mkIdRoot(); const old = setIdDirSync(eio); let out;
  try { out = await capture(async () => { await identityMain(['release', '--id', id.slice(0, 8), '--operator', '--json'], process.env); }); } finally { setIdDirSync(old); }
  assert.equal(JSON.parse(out.log).durable, false); assert.match(out.err, /WARNING/);
  const ok = await capture(async () => { await identityMain(['attach', '--id', id.slice(0, 8), '--operator', '--confirm-rebind', '--json'], process.env); });
  const j = JSON.parse(ok.log); assert.equal(j.durable, undefined); assert.equal(ok.err, '');
});

console.log('== B. rebind A->B restarts the delivery for B under one lock ==');
await t('R9-B: after A->B and a requeue, ensureDelivery quarantines A\'s answer AND restarts the delivery for B (never the old owner\'s record)', async () => {
  const proj = mkProject({ native_ref: 'sid-A', epoch: 1 }); const ad = mkAdapter(proj); const msgId = MSG(1); const af = answerFileOf(proj, msgId);
  const first = ad.store.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D }); assert.equal(first.rec.owner, 'sid-A');
  ad.store.updateDelivery(first.rec.key, (r) => { r.state = 'delivered'; r.deliveredAt = new Date().toISOString(); return r; });
  writeFileSync(af, JSON.stringify({ text: 'A said', owner: 'sid-A', epoch: 1 }));
  setBinding(proj, { native_ref: 'sid-B', epoch: 2 });
  const r = await ad.runTurn({ prompt: 'p', msgId });   // no bridge here: the wait times out, but the DECISION is what matters
  const rec = ad.store.getDelivery(first.rec.key);
  assert.equal(rec.state, 'pending', `the delivery was restarted for B (state ${rec.state})`); assert.equal(rec.owner, 'sid-B');
  assert.ok(readdirSync(join(dirname(af), '.quarantine')).some((n) => n.includes('.stale-')), 'A\'s answer is quarantined');
  assert.notEqual(r.status, 'pending', 'B is not told a pointer landed');
});
await t('R9-B: A never answered, binding moved to B: the delivery stamped for A is restarted, and reconcile does not report it pending for B', async () => {
  const proj = mkProject({ native_ref: 'sid-A', epoch: 1 }); const ad = mkAdapter(proj); const msgId = MSG(2);
  const first = ad.store.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D }); ad.store.updateDelivery(first.rec.key, (r) => { r.state = 'delivered'; return r; });
  setBinding(proj, { native_ref: 'sid-B', epoch: 2 });
  assert.deepEqual(ad.reconcile({ msgId }), { found: false, verified: true });
  const r = ad.store.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D }); assert.equal(r.status, 'restarted'); assert.equal(r.rec.state, 'pending'); assert.equal(r.rec.owner, 'sid-B');
});

console.log('== C. guard inside the answer lock ==');
await t('R9-C: a guard that flips between the d-lock and the answer lock mutates NOTHING (tombstone, marker, record all intact)', () => {
  const proj = mkProject(); const st = mkStore(); const msgId = MSG(3); const af = answerFileOf(proj, msgId);
  st.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D }); writeFileSync(af, JSON.stringify({ tombstone: true })); writeFileSync(closedMarkerOf(af), '{}');
  const before = readFileSync(st.dpath(st.keyFor(msgId, PK)), 'utf-8'); let calls = 0;
  const r = st.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D, guard: () => ++calls < 2 });
  assert.equal(r.status, 'held'); assert.equal(calls, 2); assert.ok(existsSync(af) && existsSync(closedMarkerOf(af))); assert.equal(readFileSync(st.dpath(st.keyFor(msgId, PK)), 'utf-8'), before);
});

console.log('== D. top-level state shape ==');
const BADTOP = [[], false, 0, '', 'broken', 7, true];
await t('R9-D: a shim state whose top level is not a plain object (or has unknown keys / wrong key types) is E_STATE_CORRUPT; absent/undefined/null is fine', () => {
  const mk = (v) => () => legacyShim({ name: 'x', provision() {}, runTurn() {}, reconcile() {} }, { readFile: () => '', state: { load: () => v, save() {} } });
  const corrupt = (e) => e.code === 'E_STATE_CORRUPT';
  for (const v of BADTOP) assert.throws(mk(v), corrupt, `top ${JSON.stringify(v)}`);
  for (const v of [{ bogus: 1 }, { identity: 5 }, { native_ref: 5 }, { session: 'x' }, { session: [] }]) assert.throws(mk(v), corrupt, JSON.stringify(v));
  for (const v of [undefined, null, {}, { identity: null, turns: {}, unresolved: {}, native_ref: null }]) mk(v)();
});
await t('R9-D: durableSubmit on a state whose top level is not a plain object is E_STATE_CORRUPT (nothing submitted), absent is empty', async () => {
  let calls = 0; const ad = { name: 'x', submit: async () => { calls++; return { accepted: true, native_turn_ref: 'r' }; }, reconcile: async () => ({ result: 'absent' }) };
  const args = { identity: ID, delivery_ref: MSG(4), prompt_ref: 'p' };
  for (const v of BADTOP) { await assert.rejects(durableSubmit(ad, args, { load: () => v, save() {} }), (e) => e.code === 'E_STATE_CORRUPT', `top ${JSON.stringify(v)}`); }
  assert.equal(calls, 0);
  let saved = null; const r = await durableSubmit(ad, args, { load: () => saved, save: (o) => { saved = o; } }); assert.equal(r.outcome, 'accepted'); assert.equal(calls, 1);
});

console.log('== E. refusal before the harness clears the intent ==');
const fakeAd = (extra = {}) => { const a = { name: 'f', calls: 0, provision: async () => ({ sessionId: 's1' }), runTurn: async () => { a.calls++; return { status: 'completed', turnId: 'tt', threadId: 'th' }; }, reconcile: () => ({ found: undefined }), ...extra }; return a; };
await t('R9-E: a guard refusal after the intent was persisted (harness never invoked) leaves NO unresolved record: the next submit runs normally', async () => {
  const ad = fakeAd(); let saved = null; const state = { load: () => (saved ? JSON.parse(JSON.stringify(saved)) : null), save: (o) => { saved = JSON.parse(JSON.stringify(o)); } };
  const shim = legacyShim(ad, { readFile: () => 'hi', identity: ID, state, session: { sessionId: 's1' } });
  const args = { identity: ID, delivery_ref: MSG(5), prompt_ref: 'p' }; let n = 0;
  const r1 = await shim.submit(args, { guard: () => ++n < 2 }); assert.equal(r1.accepted, false); assert.equal(ad.calls, 0); assert.deepEqual(saved.unresolved, {}, 'the never-dispatched intent is gone from the persisted state');
  const r2 = await shim.submit(args, { guard: () => true }); assert.equal(r2.accepted, true, JSON.stringify(r2)); assert.equal(ad.calls, 1);
});

console.log('== F. close() vs queued waiters ==');
await t('R9-F: waiters queued behind a running turn are refused (not executed) when the shim closes; submit after close is refused', async () => {
  let release; const gate = new Promise((r) => { release = r; }); const ad = fakeAd({ runTurn: async () => { ad.calls++; await gate; return { status: 'completed', turnId: 'tt', threadId: 'th' }; } });
  const shim = legacyShim(ad, { readFile: () => 'hi', identity: ID, session: { sessionId: 's1' } });
  const mk = (n) => shim.submit({ identity: ID, delivery_ref: MSG(n), prompt_ref: 'p' });
  const a = mk(6); await new Promise((r) => setTimeout(r, 30)); const b = mk(7); const c = mk(8); await new Promise((r) => setTimeout(r, 30));
  shim.close(); release(); const [ra, rb, rc] = await Promise.all([a, b, c]);
  assert.equal(ra.accepted, true); assert.equal(rb.accepted, false); assert.equal(rc.accepted, false); assert.match(rb.error, /shim_closed/); assert.equal(ad.calls, 1, 'closed waiters never reached the harness');
  assert.equal((await mk(9)).accepted, false); assert.equal(ad.calls, 1);
});

console.log('== G. provisioner failing once ==');
await t('R9-G: a provisioner that throws synchronously once and then works: the second submit succeeds (the rejection is not cached)', async () => {
  let n = 0; const ad = fakeAd({ provision() { if (n++ === 0) throw new Error('boom'); return { sessionId: 's2' }; } });
  const shim = legacyShim(ad, { readFile: () => 'hi', identity: ID });
  await assert.rejects(shim.submit({ identity: ID, delivery_ref: MSG(10), prompt_ref: 'p' }));
  const r = await shim.submit({ identity: ID, delivery_ref: MSG(11), prompt_ref: 'p' }); assert.equal(r.accepted, true, JSON.stringify(r)); assert.equal(n, 2);
});

console.log('== H. genuine answer under a stale .closed marker ==');
await t('R9-H: reply while active, release, worker closes the window on a stale view (marker), same session re-attaches: the requeue releases the marker and the answer is RELAYED', async () => {
  const proj = mkProject({ native_ref: 'sid-A', epoch: 1 }); const ad = mkAdapter(proj); const msgId = MSG(12); const af = answerFileOf(proj, msgId);
  const first = ad.store.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D }); ad.store.updateDelivery(first.rec.key, (r) => { r.state = 'delivered'; return r; });
  writeFileSync(af, JSON.stringify({ text: 'REAL ANSWER', owner: 'sid-A', epoch: 1 }));
  setBinding(proj, { native_ref: 'sid-A', state: 'released', epoch: 2 });
  assert.equal(closeAnswerWindow(af, proj, () => true), false); assert.ok(existsSync(closedMarkerOf(af)), 'the worker wrote the marker on a stale view');
  setBinding(proj, { native_ref: 'sid-A', state: 'active', epoch: 3 });
  const r = await ad.runTurn({ prompt: 'p', msgId });
  assert.equal(existsSync(closedMarkerOf(af)), false, 'marker released'); assert.equal(r.status, 'pending', `got ${r.status}: ${r.error}`);
  const done = await ad.awaitAnswer({ msgId, timeoutMs: 2000, base: r }); assert.equal(done.status, 'completed'); assert.equal(done.text, 'REAL ANSWER');
});
await t('R9-H (round 10: the epoch rule is part of the shared validity predicate): an answer of the current owner with a bad or missing epoch is NOT genuine - it is quarantined and the window reopens', () => {
  for (const ans of [{ text: 'x', owner: 'sid-A', epoch: 99 }, { text: 'x', owner: 'sid-A' }]) {
    const proj = mkProject({ native_ref: 'sid-A', epoch: 2 }); const st = mkStore(); const msgId = MSG(13); const af = answerFileOf(proj, msgId);
    st.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D }); writeFileSync(af, JSON.stringify(ans)); writeFileSync(closedMarkerOf(af), '{}');
    st.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D }); assert.equal(existsSync(closedMarkerOf(af)), false, JSON.stringify(ans)); assert.ok(readdirSync(join(dirname(af), '.quarantine')).some((n) => n.includes('.stale-')), 'quarantined');
  }
});

console.log('== I. one predicate for bridge and adapter ==');
await t('R9-I: answerStatus is the shared predicate: marker => closed for the adapter reader AND the bridge; a failed record behind a closed window is NOT restarted', () => {
  assert.equal(typeof BL.answerStatus, 'function', 'one exported predicate');
  const proj = mkProject({ native_ref: 'sid-A', epoch: 1 }); const ad = mkAdapter(proj); const msgId = MSG(14); const af = answerFileOf(proj, msgId);
  const first = ad.store.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D });
  writeFileSync(af, JSON.stringify({ text: 'x', owner: 'sid-OTHER', epoch: 1 })); writeFileSync(closedMarkerOf(af), '{}');
  assert.equal(BL.answerStatus(af, proj), 'closed'); assert.equal(ad.readAnswer(msgId).tombstone, true);
  ad.store.updateDelivery(first.rec.key, (r) => { r.state = 'failed'; r.lastError = 'delivery_timeout'; return r; });
  setBinding(proj, { native_ref: 'sid-OTHER', epoch: 1 });   // the answer is now the owner's (valid) but the marker still closes the window
  const r = ad.store.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D });
  assert.notEqual(r.status, 'restarted', 'a cycle whose reply would be refused is not started');
});

console.log('== J. accuracy and hygiene ==');
await t('R9-J: `held` after the delivery record exists no longer claims "nothing was delivered"', async () => {
  const proj = mkProject({ native_ref: 'sid-A', epoch: 1 }); const ad = mkAdapter(proj, { deliveryTimeoutSec: 1 }); let n = 0;
  const r = await ad.runTurn({ prompt: 'p', msgId: MSG(15), guard: () => { n++; return n <= 3; } });   // pre-check x2 + inside ensureDelivery (x2 locks) pass; the wait-timeout check fails
  assert.equal(r.status, 'held'); assert.doesNotMatch(r.error, /nothing was delivered/); assert.match(r.error, /already exists|create-once/);
});
await t('R9-J: a warning noted by an operation that then THROWS never leaks into the next operation\'s result', () => {
  const { root, id } = mkIdRoot(); const store = new IdentityStore(root); const real = store._writeIndex.bind(store);
  store._writeIndex = () => { throw new Error('index boom'); }; const old = setIdDirSync(eio);
  try { assert.throws(() => store.release({ id: id.slice(0, 8), operator: true }), /index boom/); } finally { setIdDirSync(old); store._writeIndex = real; }
  const res = store.revoke({ id: id.slice(0, 8), operator: true }); assert.equal(res.durable, undefined, JSON.stringify(res)); assert.equal(res.binding.state, 'revoked');
});
await t('R9-J: an adapter that returns no status makes the shim ambiguous and the persisted state stays loadable (no `final:{}`)', async () => {
  const ad = fakeAd({ runTurn: async () => ({}) }); let saved = null; const state = { load: () => (saved ? JSON.parse(JSON.stringify(saved)) : null), save: (o) => { saved = JSON.parse(JSON.stringify(o)); } };
  const shim = legacyShim(ad, { readFile: () => 'hi', identity: ID, state, session: { sessionId: 's1' } });
  const r = await shim.submit({ identity: ID, delivery_ref: MSG(16), prompt_ref: 'p' }); assert.equal(r.accepted, false); assert.equal(r.ambiguous, true);
  legacyShim(fakeAd(), { readFile: () => 'hi', identity: ID, state });   // must not throw
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
