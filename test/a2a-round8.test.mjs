// a2a-round8.test.mjs — regression tests for review round 7 findings (hermetic; no relay, no model).
//   node test/a2a-round8.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { BridgeStore, answerFileOf, closedMarkerOf, answerKind, answerWindowClosed, createOnceFileEx, publishAnswerOnceEx, _setDirSyncForTest } from '../lib/a2a-bridge-lib.mjs';
import { SessionAdapter } from '../lib/a2a-adapters/session.mjs';
import { ClaudeAdapter } from '../lib/a2a-adapters/claude.mjs';
import { validateSubmitResult, validateStatusResult, validateReconcileResult, durableRecordProblem, legacyShim } from '../lib/a2a-adapter-contract.mjs';
import { IdentityStore, _setDirSyncForTest as setIdDirSync } from '../lib/a2a-identity.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round8-')); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0, passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const MSG = (n) => n.toString(16).padStart(64, 'c'); const PK = 'b'.repeat(64); const ID = 'abcd1234';
let seq = 0;
const mkProject = (binding) => {
  const proj = join(TMP, `p${++seq}`); mkdirSync(join(proj, '.claude/agent/a2a/session-answers'), { recursive: true });
  if (binding) writeFileSync(join(proj, '.claude/agent/binding.json'), JSON.stringify({ id: 'c'.repeat(64), state: 'active', epoch: 1, native_ref: 'sid-new', adapter: 'claude-headless', ...binding }));
  return proj;
};
const mkStore = () => new BridgeStore(join(TMP, `bridge${++seq}`));
const D = { peer: 'cc', kind: 'a2a.message' };

console.log('== 1. closed marker vs answer contents ==');
await t('R8-1: ensureDelivery never deletes a genuine answer that sits under the closed marker; answerKind describes the file', () => {
  const proj = mkProject(); const st = mkStore(); const msgId = MSG(1);
  st.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D });
  const af = answerFileOf(proj, msgId); writeFileSync(af, JSON.stringify({ text: 'REAL ANSWER', repliedAt: 'x' })); writeFileSync(closedMarkerOf(af), '{}');
  assert.equal(answerKind(af, proj), 'answer'); assert.equal(answerWindowClosed(af), true);
  const r = st.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D });
  assert.ok(existsSync(af), 'the genuine answer survives'); assert.equal(JSON.parse(readFileSync(af, 'utf-8')).text, 'REAL ANSWER');
  assert.equal(r.status, 'dup', 'nothing was reopened'); assert.equal(r.clearedTombstone, false); assert.ok(existsSync(closedMarkerOf(af)), 'the message stays closed');
});
await t('R8-1: a tombstone (with or without the marker) is cleared; a previous owner\'s answer under the marker is MOVED to a copy, never deleted', () => {
  const st = mkStore();
  { const proj = mkProject(); const msgId = MSG(2); st.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D }); const af = answerFileOf(proj, msgId);
    writeFileSync(af, JSON.stringify({ tombstone: true, closedAt: 'x' })); writeFileSync(closedMarkerOf(af), '{}');
    const r = st.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D }); assert.equal(r.status, 'restarted'); assert.equal(existsSync(af), false); assert.equal(existsSync(closedMarkerOf(af)), false); }
  { const proj = mkProject({ state: 'active', native_ref: 'sid-new' }); const msgId = MSG(3); st.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D }); const af = answerFileOf(proj, msgId);
    writeFileSync(af, JSON.stringify({ text: 'OLD OWNER', owner: 'sid-old' })); writeFileSync(closedMarkerOf(af), '{}');
    const r = st.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D }); assert.equal(r.status, 'restarted'); assert.equal(existsSync(af), false);
    const copies = readdirSync(join(dirname(af), '.quarantine')).filter((n) => n.includes('.stale-')); assert.equal(copies.length, 1, 'a quarantine copy exists');
    assert.equal(JSON.parse(readFileSync(join(dirname(af), '.quarantine', copies[0]), 'utf-8')).text, 'OLD OWNER'); assert.equal(existsSync(closedMarkerOf(af)), false); }
  { const proj = mkProject(); const msgId = MSG(4); st.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D }); const af = answerFileOf(proj, msgId);
    writeFileSync(af, '{"text":"partial'); const r = st.ensureDelivery({ msgId, pubkey: PK, project: proj, ...D });
    assert.ok(existsSync(af), 'an unparseable file is never deleted'); assert.equal(r.status, 'dup'); }
});

console.log('== 2. guard inside the delivery lock ==');
const mkAdapter = (proj) => { process.env.A2A_BRIDGE_DIR = join(TMP, `bridge${++seq}`); return new SessionAdapter({ deliveryTimeoutSec: 1 }, proj, { project: proj, selfHex: PK, inboxRoot: join(proj, '.claude/agent/a2a'), lib: join(HERE, '..', 'lib') }); };
await t('R8-2: a guard that flips while the d-<key> lock is taken publishes NOTHING and the turn is `held` (not failed delivery_timeout)', async () => {
  const proj = mkProject(); const ad = mkAdapter(proj); let calls = 0; const msgId = MSG(5);
  const guard = () => { calls++; return calls < 3; };   // calls 1,2 = the two pre-checks; call 3 = the one inside ensureDelivery's lock
  const r = await ad.runTurn({ prompt: 'p', msgId, guard });
  assert.equal(r.status, 'held', `got ${r.status}: ${r.error}`); assert.ok(calls >= 3, 'ensureDelivery re-evaluated the guard inside its lock');
  assert.equal(ad.store.getDelivery(ad.store.keyFor(msgId, PK)), null, 'no delivery record was published');
});
await t('R8-2: a lock-wait failure while the binding is no longer active is `held`; with an active binding it stays spawn_failed', async () => {
  const proj = mkProject(); const ad = mkAdapter(proj); let active = true; const guard = () => active;
  ad.store.ensureDelivery = () => { active = false; throw new Error('lock timeout: d-x'); };
  assert.equal((await ad.runTurn({ prompt: 'p', msgId: MSG(6), guard })).status, 'held');
  const ad2 = mkAdapter(mkProject()); ad2.store.ensureDelivery = () => { throw new Error('lock timeout: d-x'); };
  assert.equal((await ad2.runTurn({ prompt: 'p', msgId: MSG(7), guard: () => true })).status, 'spawn_failed');
});

console.log('== 3. concurrent deliveries on a fresh shim ==');
await t('R8-3: two different deliveries submitted concurrently to a fresh shim (REAL Claude provision) create ONE session and never run two turns at once', async () => {
  const seen = []; let active = 0; let maxActive = 0; let release; const gate = new Promise((r) => { release = r; });
  class C extends ClaudeAdapter { async runTurn({ session, msgId }) { seen.push(session.sessionId); active++; maxActive = Math.max(maxActive, active); await gate; active--; return { status: 'completed', turnId: `turn-${msgId.slice(0, 8)}`, threadId: session.sessionId, startedAt: 'x', session }; } }
  const pf = join(TMP, 'prompt.txt'); writeFileSync(pf, 'hello');
  const shim = legacyShim(new C({}, TMP), { readFile: (f) => readFileSync(f, 'utf-8'), identity: ID });
  const a = shim.submit({ identity: ID, delivery_ref: MSG(8), prompt_ref: pf }); const b = shim.submit({ identity: ID, delivery_ref: MSG(9), prompt_ref: pf });
  await new Promise((r) => setTimeout(r, 100)); release(); const [ra, rb] = await Promise.all([a, b]);
  assert.equal(ra.accepted, true); assert.equal(rb.accepted, true);
  assert.equal(new Set(seen).size, 1, `exactly one session UUID, saw ${seen.length} turns over ${new Set(seen).size} sessions`); assert.equal(seen.length, 2); assert.equal(maxActive, 1, 'never two concurrent native turns in one session');
});

console.log('== 4. every supplied reference is validated ==');
await t('R8-4: malformed references are contract violations in submit/status/reconcile results, even beside a valid one', () => {
  const bad = [{ id: 't' }, '', 'x'.repeat(301), 'a\nb', 7, null, ['a']];
  for (const v of bad) {
    assert.ok(validateSubmitResult({ accepted: true, native_turn_ref: v, queue_receipt: 'q1' }).length, `submit native ${JSON.stringify(v)}`);
    assert.ok(validateSubmitResult({ accepted: false, native_turn_ref: v }).length, `refused submit with ref ${JSON.stringify(v)}`);
    assert.ok(validateSubmitResult({ accepted: true, native_turn_ref: 'ok', queue_receipt: v }).length, `submit receipt ${JSON.stringify(v)}`);
    assert.ok(validateStatusResult({ status: 'started', native_turn_ref: v }).length, `status ${JSON.stringify(v)}`);
    assert.ok(validateReconcileResult({ result: 'found', queued: true, queue_receipt: 'q1', native_turn_ref: v }).length, `reconcile found ${JSON.stringify(v)}`);
    assert.ok(validateReconcileResult({ result: 'absent', queue_receipt: v }).length, `reconcile absent ${JSON.stringify(v)}`);
    assert.ok(durableRecordProblem('k', { state: 'accepted', queue_receipt: 'q1', native_turn_ref: v }), `durable record ${JSON.stringify(v)}`);
  }
  assert.deepEqual(validateSubmitResult({ accepted: true, native_turn_ref: 't-1', queue_receipt: 'q:1' }), []); assert.deepEqual(validateStatusResult({ status: 'started', native_turn_ref: 't-1' }), []);
});

console.log('== 5. shim restoration ==');
await t('R8-5: malformed persisted shim records (empty ref, falsy/empty unresolved, bad flags) are E_STATE_CORRUPT, never accepted/absent/unknown', () => {
  const mk = (st) => () => legacyShim({ name: 'x', provision() {}, runTurn() {}, reconcile() {} }, { readFile: () => '', state: { load: () => ({ identity: ID, ...st }), save() {} } });
  const corrupt = (e) => e.code === 'E_STATE_CORRUPT';
  for (const v of [{ ref: '' }, { ref: 7 }, {}, { ref: 'x'.repeat(301) }, { ref: 'a\nb' }, { ref: 'ok', started: 'yes' }, { ref: 'ok', adopted: 1 }, { ref: 'ok', final: 'done' }, { ref: 'ok', final: {} }, null, false, 0, ''])
    assert.throws(mk({ turns: { [MSG(10)]: v } }), corrupt, `turn ${JSON.stringify(v)}`);
  for (const v of [false, 0, '', null, [], 5, { exec: 'x' }, { exec: {} }])
    assert.throws(mk({ unresolved: { [MSG(11)]: v } }), corrupt, `unresolved ${JSON.stringify(v)}`);
  mk({ turns: { [MSG(10)]: { ref: 'ok', started: true, final: { status: 'completed' } } }, unresolved: { [MSG(11)]: { intent: true, exec: { owner: null, session: { sessionId: 's' } } }, [MSG(12)]: true, [MSG(13)]: 'ambiguous' } })();   // valid shapes load
});

console.log('== 6. directory fsync after the action happened ==');
await t('R8-6: an EIO from the directory fsync AFTER link()/rename() is a durability warning, not a failure (no retry "already answered")', () => {
  const eio = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
  const old = _setDirSyncForTest(eio);
  try {
    const f = join(TMP, 'once.json'); const r = createOnceFileEx(f, '{"a":1}'); assert.deepEqual([r.created, r.durable], [true, false]); assert.ok(r.warning); assert.ok(existsSync(f));
    assert.equal(createOnceFileEx(f, '{"a":2}').created, false, 'a retry sees EEXIST - which is why the first call must have reported success');
    const proj = mkProject(); const af = join(proj, '.claude/agent/a2a/session-answers', `${MSG(14)}.json`);
    const p = publishAnswerOnceEx(af, proj, '{"text":"x"}', () => true); assert.equal(p.result, true); assert.equal(p.durable, false);
    const st = mkStore(); const put = st.putDelivery({ msgId: MSG(15), pubkey: PK, project: proj, ...D }); assert.equal(put.status, 'new'); assert.equal(put.durable, false);
    st.updateDelivery(put.rec.key, (x) => { x.state = 'delivered'; return x; }); assert.equal(st.getDelivery(put.rec.key).state, 'delivered', 'rename-based writes do not throw either');
  } finally { _setDirSyncForTest(old); }
});
await t('R8-6: IdentityStore.revoke whose parent-dir fsync fails reports success with durable:false (the binding IS revoked)', () => {
  const root = join(TMP, `idroot${++seq}`); const store = new IdentityStore(root); const id = 'd'.repeat(64); const sr = join(root, id.slice(0, 8));
  mkdirSync(join(sr, '.claude/agent'), { recursive: true });
  writeFileSync(join(sr, '.claude/agent/binding.json'), JSON.stringify({ id, host: 'h', os_principal: 'u', adapter: 'claude-headless', native_ref: 'sid-1', workspace: TMP, state_root: sr, created: 'x', state: 'active', epoch: 1 }));
  const old = setIdDirSync(() => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); });
  let res; try { res = store.revoke({ id: id.slice(0, 8), operator: true }); } finally { setIdDirSync(old); }
  assert.equal(res.binding.state, 'revoked'); assert.equal(res.durable, false); assert.ok(res.warnings.length);
  assert.equal(JSON.parse(readFileSync(join(sr, '.claude/agent/binding.json'), 'utf-8')).state, 'revoked', 'the change is on disk');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
