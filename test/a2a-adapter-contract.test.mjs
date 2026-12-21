// a2a-adapter-contract.test.mjs — the adapter contract (lib/a2a-adapter-contract.mjs): validators, the reconcile-before-retry policy,
// the configurable fake harness, and the existing claude/codex/session adapters through the thin shim. Hermetic (fake harnesses).
//   node test/a2a-adapter-contract.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { validateAdapter, validateSubmitResult, validateStatusResult, validateReconcileResult, validateCapabilities, validateSubmitArgs, submitWithReconcile, legacyShim, durableSubmit, durableObserve, deliveryRefOf } from '../lib/a2a-adapter-contract.mjs';
import { FakeAdapterHarness } from './lib/fake-adapter-harness.mjs';
import { ClaudeAdapter } from '../lib/a2a-adapters/claude.mjs';
import { CodexAdapter } from '../lib/a2a-adapters/codex.mjs';
import { SessionAdapter } from '../lib/a2a-adapters/session.mjs';
import { markerFor } from '../lib/a2a-adapters/prompt.mjs';
import { BridgeStore } from '../lib/a2a-bridge-lib.mjs';
import { Inbox, MILESTONES, STAGES } from '../lib/a2a-inbox.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = mkdtempSync(join(tmpdir(), 'a2a-contract-')); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0, passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const MSG = (n) => n.toString(16).padStart(64, 'a'); const ID = 'abcd1234';
const args = (n, pf = '/tmp/prompt.txt') => ({ identity: ID, message_ref: MSG(n), prompt_ref: pf });

console.log('== validators ==');
await t('well-formed results pass, malformed ones are named', () => {
  assert.deepEqual(validateSubmitResult({ accepted: true, native_turn_ref: 'x' }), []);
  assert.deepEqual(validateSubmitResult({ accepted: false, ambiguous: true }), []);
  assert.ok(validateSubmitResult({ accepted: true }).length); assert.ok(validateSubmitResult({ accepted: 'yes' }).length); assert.ok(validateSubmitResult({ accepted: true, ambiguous: true, native_turn_ref: 'x' }).length);
  assert.deepEqual(validateStatusResult({ status: 'queued' }), []); assert.ok(validateStatusResult({ status: 'woken' }).length);
  assert.deepEqual(validateReconcileResult({ result: 'absent' }), []); assert.ok(validateReconcileResult({ result: 'found' }).length);
  assert.deepEqual(validateCapabilities({ wake_loaded: 'yes', wake_busy: 'queue_only', wake_unloaded: 'no', wake_app_closed: 'no' }), []); assert.ok(validateCapabilities({ wake_loaded: 'maybe' }).length);
  assert.ok(validateAdapter({}).length === 4); assert.deepEqual(validateAdapter(new FakeAdapterHarness()), []);
});
await t('submit args must be opaque references: message text / shell metacharacters are refused', () => {
  assert.deepEqual(validateSubmitArgs(args(1)), []);
  assert.ok(validateSubmitArgs({ identity: ID, message_ref: 'hello world; rm -rf /', prompt_ref: '/p' }).length);
  assert.ok(validateSubmitArgs({ identity: ID, message_ref: MSG(1), prompt_ref: '/p\n$(x)' }).length);
});

console.log('== fake harness: every awkward case ==');
await t('normal turn: accepted -> started -> running -> completed (accepted is not "woken")', async () => {
  const h = new FakeAdapterHarness({ startDelayMs: 100, turnMs: 500 }); const r = await submitWithReconcile(h, args(1));
  assert.equal(r.outcome, 'accepted'); const ref = r.native_turn_ref;
  assert.equal((await h.status({ native_turn_ref: ref })).status, 'queued');   // queue id != wake
  h.advance(100); assert.equal((await h.status({ native_turn_ref: ref })).status, 'started'); h.advance(200); assert.equal((await h.status({ native_turn_ref: ref })).status, 'running');
  h.advance(400); assert.equal((await h.status({ native_turn_ref: ref })).status, 'completed');
});
await t('busy: definite refusal (nothing queued), retry later works, still one turn', async () => {
  const h = new FakeAdapterHarness({ busy: true }); const r = await submitWithReconcile(h, args(1)); assert.equal(r.outcome, 'busy'); assert.equal(h.turns.length, 0);
  h.set({ busy: false }); assert.equal((await submitWithReconcile(h, args(1))).outcome, 'accepted'); assert.equal(h.turns.length, 1);
  assert.equal((await submitWithReconcile(h, args(2))).outcome, 'busy', 'a running turn blocks the next (one turn at a time)'); h.advance(5000); assert.equal((await submitWithReconcile(h, args(2))).outcome, 'accepted');
});
await t('approval wait: turn stays running until approved, then completes', async () => {
  const h = new FakeAdapterHarness({ approvalWait: true, turnMs: 100 }); const { native_turn_ref: ref } = await submitWithReconcile(h, args(1));
  h.advance(10000); const s = await h.status({ native_turn_ref: ref }); assert.deepEqual([s.status, s.detail], ['running', 'approval_wait']);
  h.approve(ref); h.advance(100); assert.equal((await h.status({ native_turn_ref: ref })).status, 'completed');
});
await t('outage: definite refusal (never an accepted lie), status/reconcile unknown; recovers afterwards', async () => {
  const h = new FakeAdapterHarness({ outage: true }); const r = await submitWithReconcile(h, args(1)); assert.equal(r.outcome, 'refused'); assert.equal(h.turns.length, 0);
  assert.equal((await h.reconcile({ identity: ID, message_ref: MSG(1) })).result, 'unknown'); h.set({ outage: false }); assert.equal((await submitWithReconcile(h, args(1))).outcome, 'accepted');
});
await t('ambiguous submit whose turn DID start: reconciled -> adopted, exactly ONE submit, ONE turn', async () => {
  const h = new FakeAdapterHarness({ ambiguousSubmit: 'delivered' }); const r = await submitWithReconcile(h, args(1));
  assert.equal(r.outcome, 'adopted'); assert.equal(r.submits, 1); assert.equal(h.submitCalls, 1); assert.equal(h.turns.length, 1); assert.equal(r.native_turn_ref, h.turns[0].ref);
});
await t('ambiguous submit that was LOST: verified absent -> exactly one resubmit, one turn', async () => {
  const h = new FakeAdapterHarness({ ambiguousSubmit: 'lost', ambiguousOnce: true }); const r = await submitWithReconcile(h, args(1));
  assert.equal(r.outcome, 'adopted-resubmit'); assert.equal(h.submitCalls, 2); assert.equal(h.turns.length, 1);
});
await t('ambiguous twice: surfaced as ambiguous, never a third submit', async () => {
  const h = new FakeAdapterHarness({ ambiguousSubmit: 'lost' }); const r = await submitWithReconcile(h, args(1)); assert.equal(r.outcome, 'ambiguous'); assert.equal(h.submitCalls, 2);
});
await t('ambiguous + reconcile cannot tell (unknown / outage): NEVER resubmitted, surfaced as ambiguous', async () => {
  for (const o of [{ blindReconcile: true }, { outage: false, blindReconcile: true, ambiguousSubmit: 'delivered' }]) {
    const h = new FakeAdapterHarness({ ambiguousSubmit: 'delivered', ...o }); const r = await submitWithReconcile(h, args(1));
    assert.equal(r.outcome, 'ambiguous'); assert.equal(h.submitCalls, 1, 'no blind resubmit'); assert.equal(h.turns.length, 1);
  }
});
await t('duplicate delivery: an idempotent harness starts ONE turn; a buggy one is caught by the same check', async () => {
  const h = new FakeAdapterHarness({ duplicateDelivery: true }); const a1 = await h.submit(args(1)); const a2 = await h.submit(args(1));
  assert.equal(h.turns.length, 1); assert.equal(a1.native_turn_ref, a2.native_turn_ref);
  const bad = new FakeAdapterHarness({ duplicateDelivery: true, idempotent: false, busyWhileRunning: false }); await bad.submit(args(1)); assert.equal(bad.turns.length, 2, 'the fixture reproduces the double-turn bug');
});
await t('delayed turn start: stays queued (not started) until the harness starts it', async () => {
  const h = new FakeAdapterHarness({ startDelayMs: 5000 }); const { native_turn_ref: ref } = await submitWithReconcile(h, args(1));
  h.advance(4999); assert.equal((await h.status({ native_turn_ref: ref })).status, 'queued'); h.advance(1); assert.equal((await h.status({ native_turn_ref: ref })).status, 'started');
});
await t('policy rejects an adapter that breaks the contract (accepted without a turn ref)', async () => {
  const broken = { submit: async () => ({ accepted: true }), status: async () => ({ status: 'unknown' }), reconcile: async () => ({ result: 'absent' }), capabilities: () => ({}) };
  await assert.rejects(() => submitWithReconcile(broken, args(1)), /violated the contract/);
});

console.log('== existing adapters through the thin shim ==');
const mkEnv = (name) => { const base = join(TMP, name); mkdirSync(base, { recursive: true }); Object.assign(process.env, { FAKE_LOG: join(base, 'fake.log'), FAKE_CTL: join(base, 'ctl.json'), FAKE_STORE: join(base, 'store') }); writeFileSync(process.env.FAKE_CTL, '{}'); return base; };
const ctl = (o) => writeFileSync(process.env.FAKE_CTL, JSON.stringify(o));
const fakeLog = () => (existsSync(process.env.FAKE_LOG) ? readFileSync(process.env.FAKE_LOG, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const promptFile = (base, n) => { const f = join(base, `prompt-${n}.txt`); writeFileSync(f, `hello ${markerFor(MSG(n))} CHALLENGE:c${n}`); return f; };
const rf = (f) => readFileSync(f, 'utf-8');

await t('claude adapter conforms: submit/status/reconcile/capabilities, duplicate submit = one native turn', async () => {
  const base = mkEnv('claude'); const ws = join(base, 'ws'); mkdirSync(ws, { recursive: true });
  const a = legacyShim(new ClaudeAdapter({ bin: join(HERE, 'lib/fake-claude.mjs'), projectsDir: join(base, 'projects') }, ws), { readFile: rf, markerFor });
  assert.deepEqual(validateAdapter(a), []); assert.deepEqual(validateCapabilities(a.capabilities()), []);
  const r = await submitWithReconcile(a, args(1, promptFile(base, 1))); assert.equal(r.outcome, 'accepted');
  assert.deepEqual(validateStatusResult(await a.status({ native_turn_ref: r.native_turn_ref })), []); assert.equal((await a.status({ native_turn_ref: r.native_turn_ref })).status, 'completed');
  const again = await a.submit(args(1, promptFile(base, 1))); assert.equal(again.native_turn_ref, r.native_turn_ref); assert.equal(fakeLog().filter((e) => e.ev === 'init').length, 1, 'duplicate delivery started ONE turn');
  assert.equal((await a.reconcile({ identity: ID, message_ref: MSG(1) })).result, 'found');
  assert.deepEqual(validateReconcileResult(await a.reconcile({ identity: ID, message_ref: MSG(9) })), []);
});
await t('claude adapter: pre-start failure is a definite refusal; crash after init is ambiguous and is NOT resubmitted blindly', async () => {
  const base = mkEnv('claude2'); const ws = join(base, 'ws'); mkdirSync(ws, { recursive: true });
  const a = legacyShim(new ClaudeAdapter({ bin: join(HERE, 'lib/fake-claude.mjs'), projectsDir: join(base, 'projects') }, ws), { readFile: rf, markerFor });
  ctl({ mode: 'no_init_fail' }); assert.equal((await submitWithReconcile(a, args(1, promptFile(base, 1)))).outcome, 'refused');
  ctl({ mode: 'crash_after_init' }); const r = await submitWithReconcile(a, args(2, promptFile(base, 2)));
  assert.equal(r.outcome, 'ambiguous', 'reconcile could not prove absence (no pid proof): surfaced'); assert.equal(r.submits, 1); assert.equal(fakeLog().filter((e) => e.ev === 'init').length, 1);
});
await t('claude adapter: tool-permission denial is reported as a failed turn with detail needs_approval', async () => {
  const base = mkEnv('claude3'); const ws = join(base, 'ws'); mkdirSync(ws, { recursive: true });
  const a = legacyShim(new ClaudeAdapter({ bin: join(HERE, 'lib/fake-claude.mjs'), projectsDir: join(base, 'projects') }, ws), { readFile: rf, markerFor });
  ctl({ mode: 'deny_tool' }); const r = await submitWithReconcile(a, args(1, promptFile(base, 1))); const s = await a.status({ native_turn_ref: r.native_turn_ref }); assert.deepEqual([s.status, s.detail], ['failed', 'needs_approval']);
});
await t('codex adapter conforms through the shim (thread started once, duplicate submit = one turn/start)', async () => {
  const base = mkEnv('codex'); const ws = join(base, 'ws'); mkdirSync(ws, { recursive: true });
  const ad = new CodexAdapter({ bin: join(HERE, 'lib/fake-codex.mjs') }, ws); const a = legacyShim(ad, { readFile: rf, markerFor });
  assert.deepEqual(validateAdapter(a), []);
  const r = await submitWithReconcile(a, args(1, promptFile(base, 1))); assert.equal(r.outcome, 'accepted');
  assert.equal((await a.status({ native_turn_ref: r.native_turn_ref })).status, 'completed');
  await a.submit(args(1, promptFile(base, 1))); assert.equal(fakeLog().filter((e) => e.ev === 'turn/start').length, 1);
  assert.equal((await a.reconcile({ identity: ID, message_ref: MSG(1) })).result, 'found'); a.close();
});
await t('codex adapter: turn/start accepted but never answered -> ambiguous, never re-sent', async () => {
  const base = mkEnv('codex2'); const ws = join(base, 'ws'); mkdirSync(ws, { recursive: true });
  const ad = new CodexAdapter({ bin: join(HERE, 'lib/fake-codex.mjs'), requestTimeoutMs: 400 }, ws); const a = legacyShim(ad, { readFile: rf, markerFor });
  ctl({ mode: 'no_response' }); const r = await submitWithReconcile(a, args(1, promptFile(base, 1)));
  assert.ok(['ambiguous', 'adopted'].includes(r.outcome), r.outcome); assert.equal(fakeLog().filter((e) => e.ev === 'turn/start').length, 1, 'exactly one turn/start'); a.close();
});
await t('session adapter shape conforms; reconcile reads answer/delivery state without waking anything', async () => {
  const base = mkEnv('session'); const project = join(base, 'project'); mkdirSync(project, { recursive: true });
  const inboxRoot = join(project, '.claude/agent/a2a'); mkdirSync(inboxRoot, { recursive: true }); process.env.A2A_BRIDGE_DIR = join(base, 'bridge');
  const sad = new SessionAdapter({}, project, { project, selfHex: 'b'.repeat(64), inboxRoot, lib: join(HERE, '..', 'lib') });
  const a = legacyShim(sad, { readFile: rf, markerFor, caps: { wake_loaded: 'yes', wake_busy: 'queue_only', wake_unloaded: 'no', wake_app_closed: 'no' } });
  assert.deepEqual(validateAdapter(a), []); assert.deepEqual(validateCapabilities(a.capabilities()), []);
  assert.equal((await a.reconcile({ identity: ID, message_ref: MSG(1) })).result, 'absent');       // never pointed at the session: verified absent
  new BridgeStore().putDelivery({ msgId: MSG(1), pubkey: 'b'.repeat(64), project, peer: 'a'.repeat(64), kind: 'a2a.message' });
  new BridgeStore().updateDelivery(new BridgeStore().keyFor(MSG(1), 'b'.repeat(64)), (r) => { r.state = 'delivered'; r.deliveredAt = new Date().toISOString(); return r; });
  assert.equal((await a.reconcile({ identity: ID, message_ref: MSG(1) })).result, 'found');         // pointer landed: adopt, never re-send
});

console.log('== ledger milestones (backward compatible) ==');
await t('adapter_accepted / peer_receipt are stamped without moving the state; idempotent; old records load', () => {
  assert.deepEqual(MILESTONES, ['adapter_accepted', 'peer_receipt']); assert.ok(!STAGES.includes('adapter_accepted'));
  const ib = new Inbox(join(TMP, 'ledger')); const id = 'c'.repeat(64);
  ib.put({ id, type: 'dm', from: 'a'.repeat(64), to: 'b'.repeat(64), body: 'x', wrap_created_at: 1 }, { route: 'live' }); ib.stage(id, 'classified'); ib.stage(id, 'queued', { verdict: { wake: true } });
  ib.stage(id, 'dispatched'); ib.stage(id, 'adapter_accepted', { harnessTurnId: 't1' }); let r = ib.get(id); assert.equal(r.state, 'dispatched'); assert.ok(r.stages.adapter_accepted);
  const t1 = r.stages.adapter_accepted; ib.stage(id, 'adapter_accepted'); assert.equal(ib.get(id).stages.adapter_accepted, t1, 'idempotent');
  ib.stage(id, 'started'); ib.stage(id, 'finished'); ib.stage(id, 'replied'); ib.stage(id, 'peer_receipt'); r = ib.get(id); assert.equal(r.state, 'replied'); assert.ok(r.stages.peer_receipt);
  assert.equal(r.events.filter((e) => e.stage === 'adapter_accepted').length, 1);
  ib.stage(id, 'skipped'); ib.stage(id, 'peer_receipt', {}, { force: true }); assert.equal(ib.get(id).state, 'skipped');   // milestone never un-terminates
});

await t('G: milestones honour the claim fence; a rewind (retry) clears adapter_accepted / peer_receipt', () => {
  const ib = new Inbox(join(TMP, 'ledger2')); const id = 'd'.repeat(64);
  ib.put({ id, type: 'dm', from: 'a'.repeat(64), to: 'b'.repeat(64), body: 'x', wrap_created_at: 1 }, { route: 'live' }); ib.stage(id, 'classified'); ib.stage(id, 'queued', { verdict: { wake: true } });
  const claim = ib.claimOwned(id, { sessionKey: 's' }); ib.stage(id, 'dispatched', {}, { fence: claim.token });
  assert.throws(() => ib.stage(id, 'adapter_accepted', {}, { fence: 'not-the-claim' }), (e) => e.code === 'E_FENCE'); assert.ok(!ib.get(id).stages.adapter_accepted, 'a stale claimant stamped nothing');
  ib.stage(id, 'adapter_accepted', {}, { fence: claim.token }); assert.ok(ib.get(id).stages.adapter_accepted);
  ib.rewind(id, 'queued', 'retry'); let r = ib.get(id); assert.equal(r.state, 'queued'); assert.ok(!r.stages.adapter_accepted, 'accepted by the previous attempt is not accepted now');
  ib.stage(id, 'dispatched'); ib.stage(id, 'adapter_accepted'); ib.stage(id, 'started'); ib.rewind(id, 'started', 'x'); assert.ok(ib.get(id).stages.adapter_accepted, 'rewinding to started keeps what that attempt earned');
  ib.stage(id, 'finished'); ib.stage(id, 'replied'); ib.stage(id, 'peer_receipt'); ib.rewind(id, 'finished', 'resend'); assert.ok(!ib.get(id).stages.peer_receipt, 'a receipt for the previous reply is gone');
});

console.log('== shim: adoption, ambiguity, identity binding, persistence (review H) ==');
// a legacy-shaped adapter: runTurn counts; the first call "crashes" after the harness may have started; reconcile is scriptable
const mkLegacy = (o = {}) => { const a = { name: 'legacy', runs: 0, rec: [], async provision() { return { sessionId: 's1' }; }, async runTurn({ msgId }) { a.runs++; const m = o.script ? o.script(a.runs) : 'ok'; if (m === 'crash') return { status: 'crashed', error: 'boom', startedAt: null }; return { status: 'completed', startedAt: 'x', turnId: `t-${a.runs}`, text: 'ok' }; }, async reconcile() { a.rec.push(1); return o.reconcile ? o.reconcile(a) : { found: false, verified: false }; }, close() {} }; return a; };
const pf = (n) => { const f = join(TMP, `pf-${n}`); writeFileSync(f, `p ${n}`); return f; };
await t('H: an adopted submit stays adopted: two runTurn calls become ONE (duplicate delivery after adoption never re-runs)', async () => {
  const a = mkLegacy({ script: (n) => (n === 1 ? 'crash' : 'ok'), reconcile: () => ({ found: true, turnId: 'native-found' }) }); const sh = legacyShim(a, { readFile: rf, markerFor });
  const r = await submitWithReconcile(sh, args(1, pf(1))); assert.equal(r.outcome, 'adopted'); assert.equal(r.native_turn_ref, 'native-found'); assert.equal(a.runs, 1);
  const again = await submitWithReconcile(sh, args(1, pf(1))); assert.equal(again.outcome, 'accepted'); assert.equal(again.native_turn_ref, 'native-found'); assert.equal(a.runs, 1, 'no second runTurn');
  assert.equal((await sh.status({ native_turn_ref: 'native-found' })).status, 'started'); assert.equal((await sh.reconcile({ identity: ID, message_ref: MSG(1) })).result, 'found');
});
await t('H: an unresolved (ambiguous/unknown) submit is reconciled first on every later delivery and is never blindly re-run', async () => {
  const a = mkLegacy({ script: () => 'crash' }); const sh = legacyShim(a, { readFile: rf, markerFor });
  assert.equal((await submitWithReconcile(sh, args(1, pf(1)))).outcome, 'ambiguous'); assert.equal(a.runs, 1);
  for (let i = 0; i < 3; i++) { const r = await sh.submit(args(1, pf(1))); assert.deepEqual([r.accepted, r.ambiguous], [false, true]); }
  assert.equal(a.runs, 1, 'runTurn is never called again while the first attempt is unresolved');
  a.rec.length = 0; const live = mkLegacy({ script: () => 'crash', reconcile: () => ({ found: false, verified: true }) }); const sh2 = legacyShim(live, { readFile: rf, markerFor });
  assert.equal((await sh2.submit(args(2, pf(2)))).ambiguous, true); const rr = await submitWithReconcile(sh2, args(2, pf(2)));   // verified absent: exactly one more attempt is allowed
  assert.ok(['ambiguous', 'adopted-resubmit', 'accepted'].includes(rr.outcome)); assert.ok(live.runs <= 3);
});
await t('H: one shim = one identity: B\'s submit/reconcile with the same message_ref never returns A\'s turn', async () => {
  const a = mkLegacy(); const sh = legacyShim(a, { readFile: rf, markerFor }); const B = '99999999';
  const ra = await sh.submit({ identity: ID, message_ref: MSG(1), prompt_ref: pf(1) }); assert.equal(ra.accepted, true);
  const rb = await sh.submit({ identity: B, message_ref: MSG(1), prompt_ref: pf(1) }); assert.equal(rb.accepted, false); assert.match(rb.error, /identity_mismatch/); assert.equal(rb.native_turn_ref, undefined);
  assert.equal((await sh.reconcile({ identity: B, message_ref: MSG(1) })).result, 'unknown'); assert.equal(a.runs, 1);
  const pre = legacyShim(mkLegacy(), { readFile: rf, markerFor, identity: ID.toUpperCase() + 'ffff' }); assert.equal((await pre.submit({ identity: B, message_ref: MSG(1), prompt_ref: pf(1) })).accepted, false, 'identity fixed at construction');
});
await t('H: with a persistence hook, idempotency, adoption and unresolved state survive a restart; foreign state is refused', async () => {
  let blob = null; const state = { load: () => (blob ? JSON.parse(blob) : null), save: (o) => { blob = JSON.stringify(o); } };
  const a1 = mkLegacy({ script: (n) => (n === 1 ? 'ok' : 'crash') }); const s1 = legacyShim(a1, { readFile: rf, markerFor, state });
  const r1 = await s1.submit(args(1, pf(1))); assert.equal(r1.accepted, true); assert.equal((await s1.submit(args(2, pf(2)))).ambiguous, true); assert.equal(a1.runs, 2);
  const a2 = mkLegacy(); const s2 = legacyShim(a2, { readFile: rf, markerFor, state });   // "restart"
  assert.equal((await s2.submit(args(1, pf(1)))).native_turn_ref, r1.native_turn_ref); assert.equal((await s2.submit(args(2, pf(2)))).ambiguous, true); assert.equal(a2.runs, 0, 'a restarted shim never re-runs what the old one ran or left unresolved');
  assert.equal((await s2.status({ native_turn_ref: r1.native_turn_ref })).status, 'completed');
  assert.throws(() => legacyShim(mkLegacy(), { readFile: rf, markerFor, state, identity: '77777777' }), /belongs to identity/);
  assert.ok(!blob.includes('p 1') && !blob.includes('hello'), 'no prompt text is persisted');
});

await t('5: the submission INTENT is durable before runTurn: a throw/crash after harness accept leaves an unresolved record; the next submit reconciles FIRST', async () => {
  let blob = null; const state = { load: () => (blob ? JSON.parse(blob) : null), save: (o) => { blob = JSON.stringify(o); } };
  let seenAtRun = null; const a1 = mkLegacy(); a1.runTurn = async () => { a1.runs++; seenAtRun = blob; throw new Error('process died after the harness accepted'); };
  const s1 = legacyShim(a1, { readFile: rf, markerFor, state }); await assert.rejects(() => s1.submit(args(1, pf(1))));
  assert.ok(seenAtRun && Object.keys(JSON.parse(seenAtRun).unresolved).includes(MSG(1)), 'the intent was persisted BEFORE runTurn was entered'); assert.ok(JSON.parse(seenAtRun).session, 'and so was the session it runs in');
  assert.ok(Object.keys(JSON.parse(blob).unresolved).includes(MSG(1)), 'a failed runTurn leaves it unresolved');
  const a2 = mkLegacy({ reconcile: () => ({ found: false, verified: false }) }); const s2 = legacyShim(a2, { readFile: rf, markerFor, state });   // restarted process
  const r = await s2.submit(args(1, pf(1))); assert.deepEqual([r.accepted, r.ambiguous], [false, true]); assert.equal(a2.rec.length, 1, 'reconciled first'); assert.equal(a2.runs, 0, 'and never re-ran an unprovable message');
  const a3 = mkLegacy({ reconcile: () => ({ found: true, turnId: 'native-X' }) }); const s3 = legacyShim(a3, { readFile: rf, markerFor, state });
  assert.equal((await s3.submit(args(1, pf(1)))).native_turn_ref, 'native-X'); assert.equal(a3.runs, 0);
});
await t('6: 1 ambiguous + 2 concurrent retries => at most ONE new run (the reservation covers reconcile + resubmit)', async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); let n = 0;
  const a = mkLegacy({ reconcile: async () => ({ found: false, verified: true }) });
  a.runTurn = async () => { a.runs++; n++; await sleep(60); return n === 1 ? { status: 'crashed', error: 'boom', startedAt: null } : { status: 'completed', startedAt: 'x', turnId: `t-${n}`, text: 'ok' }; };
  const origRec = a.reconcile; a.reconcile = async (x) => { await sleep(40); return origRec(x); };
  const sh = legacyShim(a, { readFile: rf, markerFor }); assert.equal((await sh.submit(args(1, pf(1)))).ambiguous, true);
  const rs = await Promise.all([sh.submit(args(1, pf(1))), sh.submit(args(1, pf(1)))]);
  assert.equal(a.runs, 2, `exactly one new run besides the ambiguous one (got ${a.runs})`); assert.ok(rs.every((r) => r.accepted === true || r.ambiguous === true));
  assert.equal(rs.filter((r) => r.accepted).length >= 1, true); assert.equal((await sh.submit(args(1, pf(1)))).accepted, true); assert.equal(a.runs, 2, 'settled: no more runs');
  // all three racing while still unresolved and reconcile cannot prove anything: ZERO new runs
  const b = mkLegacy({ script: () => 'crash', reconcile: async () => { await sleep(30); return { found: false, verified: false }; } }); const sb = legacyShim(b, { readFile: rf, markerFor });
  await sb.submit(args(2, pf(2))); await Promise.all([sb.submit(args(2, pf(2))), sb.submit(args(2, pf(2))), sb.submit(args(2, pf(2)))]); assert.equal(b.runs, 1);
});

console.log('== delivery_ref, queue receipts, durable submission across restarts ==');
const memState = () => { let blob = null; return { load: () => (blob ? JSON.parse(blob) : null), save: (o) => { blob = JSON.stringify(o); }, raw: () => blob }; };
const dargs = (n) => ({ identity: ID, delivery_ref: MSG(n), prompt_ref: '/tmp/prompt.txt' });
await t('validators: delivery_ref (message_ref alias, must agree), accepted-queued with a receipt and NO native_turn_ref, found{queued,queue_receipt}', () => {
  assert.deepEqual(validateSubmitArgs(dargs(1)), []); assert.deepEqual(validateSubmitArgs({ ...dargs(1), message_ref: MSG(1) }), []); assert.ok(validateSubmitArgs({ ...dargs(1), message_ref: MSG(2) }).length);
  assert.ok(validateSubmitArgs({ identity: ID, prompt_ref: '/p' }).length, 'one of the two refs is required'); assert.equal(deliveryRefOf({ message_ref: 'x' }), 'x');
  assert.deepEqual(validateSubmitResult({ accepted: true, queue_receipt: 'q1' }), []); assert.ok(validateSubmitResult({ accepted: true }).length); assert.ok(validateSubmitResult({ accepted: true, queue_receipt: '' }).length);
  assert.deepEqual(validateReconcileResult({ result: 'found', queued: true, queue_receipt: 'q1' }), []); assert.ok(validateReconcileResult({ result: 'found', queued: true }).length); assert.deepEqual(validateReconcileResult({ result: 'found', native_turn_ref: 't' }), []);
});
await t('the legacy shim accepts delivery_ref and the message_ref alias interchangeably (one turn)', async () => {
  const a = mkLegacy(); const sh = legacyShim(a, { readFile: rf, markerFor });
  const r1 = await sh.submit({ identity: ID, delivery_ref: MSG(1), prompt_ref: pf(1) }); const r2 = await sh.submit({ identity: ID, message_ref: MSG(1), prompt_ref: pf(1) });
  assert.equal(r1.accepted, true); assert.equal(r1.native_turn_ref, r2.native_turn_ref); assert.equal(a.runs, 1); assert.equal((await sh.reconcile({ identity: ID, delivery_ref: MSG(1) })).result, 'found');
});
await t('receipt-before-turn: queued with a receipt and no turn ref; a later observation fills native_turn_ref; never double-submitted, across a restart', async () => {
  const h = new FakeAdapterHarness({ queueOnly: true, queueMs: 3000, turnMs: 500 }); const st = memState();
  const r = await durableSubmit(h, dargs(1), st); assert.equal(r.outcome, 'accepted'); assert.ok(r.queue_receipt); assert.equal(r.native_turn_ref, undefined); assert.equal(h.turns.length, 0, 'no turn exists yet');
  assert.deepEqual(await h.status({ queue_receipt: r.queue_receipt }), { status: 'queued' }); const rc = await h.reconcile(dargs(1)); assert.deepEqual([rc.result, rc.queued, rc.queue_receipt], ['found', true, r.queue_receipt]);
  h.crash();   // the caller restarts: only the persisted state survives
  const dup = await durableSubmit(h, dargs(1), memState === null ? null : { load: st.load, save: st.save }); assert.equal(dup.duplicate, true); assert.equal(dup.queue_receipt, r.queue_receipt); assert.equal(h.submitCalls, 1, 'never double-submitted');
  assert.equal((await durableObserve(h, dargs(1), st)).status, 'queued'); assert.equal(JSON.parse(st.raw())[MSG(1)].native_turn_ref, undefined);
  h.advance(3000); const s2 = await durableObserve(h, dargs(1), st); assert.equal(s2.status, 'started'); assert.ok(s2.native_turn_ref);
  assert.equal(JSON.parse(st.raw())[MSG(1)].native_turn_ref, s2.native_turn_ref, 'the observed turn ref was persisted'); assert.equal(h.turns.length, 1);
  assert.equal((await h.reconcile(dargs(1))).native_turn_ref, s2.native_turn_ref); h.advance(500); assert.equal((await durableObserve(h, dargs(1), st)).status, 'completed');
  assert.equal((await durableSubmit(h, dargs(1), st)).native_turn_ref, s2.native_turn_ref); assert.equal(h.submitCalls, 1);
});
await t('lost-response-after-acceptance: reconcile finds queued, then started; no resubmit; survives a restart (queueing and turn-creating harnesses)', async () => {
  for (const o of [{ queueOnly: true, queueMs: 500 }, { queueOnly: false, startDelayMs: 500 }]) {
    const h = new FakeAdapterHarness({ ambiguousSubmit: 'delivered', ambiguousOnce: true, ...o }); const st = memState();
    const r = await durableSubmit(h, dargs(1), st); assert.equal(r.outcome, 'adopted'); assert.equal(r.submits, 1); assert.equal(h.submitCalls, 1, 'no resubmit');
    if (o.queueOnly) { assert.equal(r.queued, true); assert.ok(r.queue_receipt); assert.equal(r.native_turn_ref, undefined); } else assert.ok(r.native_turn_ref);
    h.crash(); const again = await durableSubmit(h, dargs(1), { load: st.load, save: st.save }); assert.equal(again.duplicate, true); assert.equal(h.submitCalls, 1);
    h.advance(600); const s = await durableObserve(h, dargs(1), st); assert.ok(['started', 'running'].includes(s.status), s.status); assert.ok(s.native_turn_ref || JSON.parse(st.raw())[MSG(1)].native_turn_ref); assert.equal(h.turns.length, 1);
  }
});
await t('crash AFTER acceptance but before the response is saved: the persisted intent makes the restart reconcile first (found -> adopt), absent -> ONE resubmit only', async () => {
  const h = new FakeAdapterHarness({ queueOnly: true }); const st = memState();
  const orig = h.submit.bind(h); h.submit = async (a) => { await orig(a); throw new Error('caller process died after the harness accepted'); };
  await assert.rejects(() => durableSubmit(h, dargs(1), st), /died/); assert.equal(JSON.parse(st.raw())[MSG(1)].state, 'intent', 'the intent survived the crash');
  h.submit = orig; const r = await durableSubmit(h, dargs(1), { load: st.load, save: st.save }); assert.equal(r.outcome, 'adopted'); assert.equal(r.queued, true); assert.equal(h.submitCalls, 1, 'reconciled first: no second submit');
  // absent: the call never reached the harness; exactly one resubmit is allowed, even across repeated crashes
  const h2 = new FakeAdapterHarness({ queueOnly: true }); const st2 = memState(); let n = 0; const o2 = h2.submit.bind(h2); h2.submit = async (a) => { n++; throw new Error('died before the harness saw it'); };
  await assert.rejects(() => durableSubmit(h2, dargs(1), st2)); h2.submit = async () => { n++; return { accepted: false, ambiguous: true, error: 'reply_lost' }; };
  const r2 = await durableSubmit(h2, dargs(1), st2); assert.equal(r2.outcome, 'ambiguous'); assert.equal(n, 3 - 1, 'one failed call, then exactly one verified-absent resubmit');
  const r3 = await durableSubmit(h2, dargs(1), st2); assert.equal(r3.outcome, 'ambiguous'); assert.equal(n, 2, 'no third attempt');
  // reconcile that cannot tell never resubmits
  const h3 = new FakeAdapterHarness({ ambiguousSubmit: 'lost', blindReconcile: true }); const r4 = await durableSubmit(h3, dargs(1), memState()); assert.equal(r4.outcome, 'ambiguous'); assert.equal(h3.submitCalls, 1);
});
await t('conformance: a queueing harness through submitWithReconcile (stateless policy) and a busy/refused submit leaves no durable record', async () => {
  const h = new FakeAdapterHarness({ queueOnly: true }); const r = await submitWithReconcile(h, { identity: ID, message_ref: MSG(1), prompt_ref: '/p' }); assert.equal(r.outcome, 'accepted'); assert.ok(r.queue_receipt);
  const hb = new FakeAdapterHarness({ busy: true }); const st = memState(); assert.equal((await durableSubmit(hb, dargs(1), st)).outcome, 'busy'); assert.deepEqual(JSON.parse(st.raw()), {});
  const dup = new FakeAdapterHarness({ queueOnly: true, duplicateDelivery: true }); const a = await dup.submit(dargs(1)); assert.equal(dup.queue.size, 1); assert.ok(a.queue_receipt);
});

console.log('== round-3 review: concurrency, adoption, refresh, native-session tie ==');
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
await t('3: two CONCURRENT durableSubmit calls with the same delivery_ref against a NON-deduping harness produce ONE harness turn', async () => {
  const h = new FakeAdapterHarness({ idempotent: false, busyWhileRunning: false }); const st = memState();
  const slow = h.submit.bind(h); h.submit = async (a) => { await sleepMs(30); return slow(a); };
  const [r1, r2] = await Promise.all([durableSubmit(h, dargs(1), st), durableSubmit(h, dargs(1), st)]);
  assert.equal(h.turns.length, 1, 'one turn'); assert.equal(h.submitCalls, 1); assert.equal(r1.native_turn_ref, r2.native_turn_ref); assert.equal(r2.duplicate, true);
});
await t('3: durableObserve re-reads the CURRENT map after its await: another delivery\'s record is neither deleted nor resurrected', async () => {
  const h = new FakeAdapterHarness({ queueOnly: true, busyWhileRunning: false }); const st = memState();
  await durableSubmit(h, dargs(1), st); h.advance(3000);
  const orig = h.status.bind(h);
  h.status = async (a) => { const r = await orig(a); const o = JSON.parse(st.raw()); delete o[MSG(1) + 'x']; o[MSG(2)] = { state: 'accepted', native_turn_ref: 'turn-other' }; st.save(o); return r; };   // another delivery lands during the slow status call
  const s = await durableObserve(h, dargs(1), st); assert.ok(s.native_turn_ref);
  const after = JSON.parse(st.raw()); assert.equal(after[MSG(2)].native_turn_ref, 'turn-other', 'the other delivery\'s record survived'); assert.equal(after[MSG(1)].native_turn_ref, s.native_turn_ref);
  const o2 = JSON.parse(st.raw()); h.status = async (a) => { const r = await orig(a); const o = JSON.parse(st.raw()); delete o[MSG(2)]; st.save(o); return r; };
  await durableObserve(h, dargs(1), st); assert.equal(JSON.parse(st.raw())[MSG(2)], undefined, 'a record deleted during the await is not resurrected'); void o2;
});
await t('3: fileState: atomic locked read-modify-write shared by concurrent users (no lost update), no key material/text in the file', async () => {
  const { fileState } = await import('../lib/a2a-adapter-contract.mjs'); const f = join(TMP, 'dstate', 'durable.json'); const s1 = fileState(f); const s2 = fileState(f);
  await Promise.all([1, 2, 3, 4].map(async (n) => { const h = new FakeAdapterHarness({ queueOnly: true, busyWhileRunning: false }); await durableSubmit(h, dargs(n), n % 2 ? s1 : s2); }));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(f, 'utf-8'))).sort(), [1, 2, 3, 4].map(MSG).sort());
});
await t('4: an adopted turn keeps the completion native reconcile reported (final is not dropped)', async () => {
  const a = mkLegacy({ script: () => 'crash', reconcile: () => ({ found: true, completed: true, turnId: 'native-done' }) }); const sh = legacyShim(a, { readFile: rf, markerFor });
  assert.equal((await sh.submit(args(1, pf(1)))).ambiguous, true); const r = await sh.submit(args(1, pf(1))); assert.equal(r.accepted, true);
  assert.equal((await sh.status({ native_turn_ref: r.native_turn_ref })).status, 'completed');
});
await t('4: a `pending` (session-style) turn is refreshed from reconcile until final, with a bounded cache; completion persists', async () => {
  let answered = false; let recs = 0;
  const a = { name: 'sess', async provision() { return { sessionId: 'b' }; }, async runTurn() { return { status: 'pending', startedAt: 'x', turnId: 'tp' }; }, async reconcile() { recs++; return answered ? { found: true, completed: true, text: 'x', turnId: 'tp' } : { found: true, completed: false, pending: true }; }, close() {} };
  const sh = legacyShim(a, { readFile: rf, markerFor, refreshMs: 50 }); const r = await sh.submit(args(1, pf(1)));
  assert.equal((await sh.status({ native_turn_ref: r.native_turn_ref })).status, 'started'); const n1 = recs;
  await sh.status({ native_turn_ref: r.native_turn_ref }); assert.equal(recs, n1, 'bounded: no second reconcile within the refresh window');
  answered = true; await sleepMs(70); assert.equal((await sh.status({ native_turn_ref: r.native_turn_ref })).status, 'completed');
  const n2 = recs; await sh.status({ native_turn_ref: r.native_turn_ref }); assert.equal(recs, n2, 'final turns are never re-asked');
});
await t('5: a duplicate submit waiting on a first submit that got a DEFINITE refusal passes the refusal through (busy), not ambiguous', async () => {
  const a = { name: 'b', async provision() { return { sessionId: 's' }; }, async runTurn() { await sleepMs(40); return { status: 'busy', startedAt: null }; }, async reconcile() { return { found: false, verified: true }; }, close() {} };
  const sh = legacyShim(a, { readFile: rf, markerFor }); const [x, y] = await Promise.all([sh.submit(args(1, pf(1))), sh.submit(args(1, pf(1)))]);
  assert.equal(x.busy, true); assert.equal(y.busy, true); assert.ok(!y.ambiguous);
});
await t('6: the shim\'s persisted harness session is tied to the NATIVE session: a different native owner never resumes it', async () => {
  const state = memState(); const mk = (nativeRef) => { const a = mkLegacy(); const seen = []; const p = a.provision; a.runTurn = async ({ session }) => { seen.push(session); return { status: 'completed', startedAt: 'x', turnId: 't', text: 'ok' }; }; a.provision = async () => ({ sessionId: `s-${nativeRef}` }); return { sh: legacyShim(a, { readFile: rf, markerFor, state, nativeRef }), seen, p }; };
  const A = mk('native-A'); await A.sh.submit(args(1, pf(1))); assert.equal(A.seen[0].sessionId, 's-native-A');
  const A2 = mk('native-A'); await A2.sh.submit(args(2, pf(2))); assert.equal(A2.seen[0].sessionId, 's-native-A', 'same owner resumes');
  const B = mk('native-B'); await B.sh.submit(args(3, pf(3))); assert.equal(B.seen[0].sessionId, 's-native-B', 'a rebind provisions a fresh session');
});
await t('6: a previous owner\'s answer after a rebind is STALE: not "answered" for the bridge, quarantined so the new owner can answer', async () => {
  const { answerKind, quarantineStaleAnswer, createOnceFile } = await import('../lib/a2a-bridge-lib.mjs');
  const proj = join(TMP, 'stale-proj'); mkdirSync(join(proj, '.claude/agent'), { recursive: true });
  const bf = join(proj, '.claude/agent/binding.json'); const af = join(TMP, 'stale-answer.json');
  writeFileSync(bf, JSON.stringify({ id: 'b'.repeat(64), state: 'active', epoch: 1, native_ref: 'native-A' }));
  writeFileSync(af, JSON.stringify({ text: 'old', owner: 'native-A', epoch: 1, via: 'reply' }));
  assert.equal(answerKind(af, proj), 'answer', 'the current owner\'s answer counts');
  writeFileSync(bf, JSON.stringify({ id: 'b'.repeat(64), state: 'active', epoch: 2, native_ref: 'native-B' }));
  assert.equal(answerKind(af, proj), 'stale'); assert.equal(answerKind(af), 'answer', 'no project => legacy behaviour');
  assert.equal(quarantineStaleAnswer(af, proj, () => true), true); assert.equal(existsSync(af), false);
  assert.equal(createOnceFile(af, JSON.stringify({ text: 'new', owner: 'native-B', epoch: 2 })), true, 'the new owner can answer');
  assert.equal(answerKind(af, proj), 'answer'); assert.equal(quarantineStaleAnswer(af, proj, () => true), false, 'a current answer is never moved');
  const legacy = join(TMP, 'legacy-proj'); mkdirSync(join(legacy, '.claude/agent'), { recursive: true }); assert.equal(answerKind(af, legacy), 'answer', 'legacy root: no binding, unchanged');
});

console.log('== review round 4: reconcile against the executing session, durable claims, corrupt state, answer lock ==');
const runChild = (script, argv) => new Promise((res, rej) => { const c = spawn(process.execPath, [join(HERE, 'lib', script), ...argv], { stdio: ['ignore', 'pipe', 'pipe'] }); let o = '', e = ''; c.stdout.on('data', (d) => { o += d; }); c.stderr.on('data', (d) => { e += d; }); c.on('close', (code) => (code === 0 ? res(o.trim()) : rej(new Error(`child exit ${code}: ${e}`)))); });
await t('R4-2: owner A runs M and crashes; owner B (fresh session) retrying M cannot query A\'s session => ambiguous, M never runs again', async () => {
  const runs = []; const mk = (owner, script) => ({ name: 'x', async provision() { return { sessionId: `s-${owner}` }; }, async runTurn(o) { runs.push(`${owner}:${o.msgId.slice(-2)}`); return script(o); }, async reconcile() { return { found: false, verified: true }; }, close() {} });
  const f = join(TMP, 'shim-owner.json'); const st = { load: () => (existsSync(f) ? JSON.parse(readFileSync(f, 'utf-8')) : null), save: (o) => writeFileSync(f, JSON.stringify(o)) };
  writeFileSync(pf(7), 'x');
  const A = legacyShim(mk('A', () => ({ status: 'crashed' })), { readFile: rf, markerFor, state: st, nativeRef: 'native-A' });
  assert.equal((await A.submit(args(7, pf(7)))).ambiguous, true);
  const B = legacyShim(mk('B', () => ({ status: 'completed', startedAt: 'x', turnId: 't' })), { readFile: rf, markerFor, state: st, nativeRef: 'native-B' });
  const r = await B.submit(args(7, pf(7))); assert.equal(r.accepted, false); assert.equal(r.ambiguous, true, 'ambiguous, not absent');
  assert.equal((await B.reconcile({ identity: ID, message_ref: MSG(7) })).result, 'unknown');
  assert.deepEqual(runs, ['A:a7'], 'M ran exactly once (A); B never ran it');
  const A2 = legacyShim(mk('A', () => ({ status: 'completed', startedAt: 'x' })), { readFile: rf, markerFor, state: st, nativeRef: 'native-A' });
  assert.equal((await A2.reconcile({ identity: ID, message_ref: MSG(7) })).result, 'absent', 'the SAME owner can query the recorded session: verified absent');
});
await t('R4-3: two fileState handles on one file: exactly ONE harness submit (the claim is durable, not per JS object)', async () => {
  const f = join(TMP, 'claim-two-handles.json'); const { fileState } = await import('../lib/a2a-adapter-contract.mjs'); const s1 = fileState(f); const s2 = fileState(f);
  const h = new FakeAdapterHarness({ idempotent: false, busyWhileRunning: false }); const slow = h.submit.bind(h); h.submit = async (a) => { await sleepMs(80); return slow(a); };
  h.reconcile = async () => ({ result: 'absent' });
  const [r1, r2] = await Promise.all([durableSubmit(h, dargs(21), s1), durableSubmit(h, dargs(21), s2)]);
  assert.equal(h.submitCalls, 1, 'one harness submit'); assert.ok([r1, r2].some((r) => r.duplicate || r.outcome === 'in_progress'));
});
await t('R4-3: two REAL processes on one state file: exactly ONE harness submit', async () => {
  const f = join(TMP, 'claim-procs.json'); const cnt = join(TMP, 'claim-procs.count'); writeFileSync(cnt, '');
  const outs = await Promise.all([runChild('durable-child.mjs', [f, cnt, '400']), runChild('durable-child.mjs', [f, cnt, '400'])]);
  assert.equal(readFileSync(cnt, 'utf-8').trim().split('\n').filter(Boolean).length, 1, `one submit across processes (${outs.join(' ')})`);
  for (const o of outs) assert.ok(['accepted', 'in_progress'].includes(JSON.parse(o).outcome), o);
});
await t('R4-3: a live holder keeps its claim (second claimant: in_progress, nothing submitted); a dead owner\'s claim is stolen', async () => {
  const { fileState } = await import('../lib/a2a-adapter-contract.mjs'); const f = join(TMP, 'claim-live.json'); const s1 = fileState(f); const s2 = fileState(f); const D = 'e'.repeat(64);
  const c = await s1.claim(D); assert.ok(c.ok);
  assert.equal((await s2.claim(D, { waitMs: 100 })).ok, false, 'a live holder is never robbed');
  const h = new FakeAdapterHarness({ busyWhileRunning: false }); const orig = s2.claim; s2.claim = (d) => orig(d, { waitMs: 100 });
  const r = await durableSubmit(h, { identity: ID, delivery_ref: D, prompt_ref: '/tmp/p.txt' }, s2); assert.equal(r.outcome, 'in_progress'); assert.equal(h.submitCalls, 0, 'no submit while another claimant holds the delivery');
  const cf = readdirSync(TMP).find((x) => x.startsWith('.claim-live.json.claim.')); const cur = JSON.parse(readFileSync(join(TMP, cf), 'utf-8'));
  writeFileSync(join(TMP, cf), JSON.stringify({ ...cur, pid: 2147483646, st: null, token: 'dead-owner' }));
  const c2 = await s2.claim(D, { waitMs: 100 }); assert.equal(c2.ok, true, 'a dead owner\'s claim is stolen'); c2.release();
  c.release(); assert.ok(readdirSync(TMP).some((x) => x.startsWith('.claim-live.json.claim.')) === false, 'releasing a claim that was stolen never removes the new holder\'s claim, and none is left');
});
await t('R4-5/6: fileState rejects a state file that is not the expected shape (never treated as empty), keeps a .corrupt copy; only an ABSENT file is empty', async () => {
  const { fileState } = await import('../lib/a2a-adapter-contract.mjs');
  for (const [i, bad] of ['[]', '42', 'null', '"x"', '{not json', JSON.stringify({ [MSG(1)]: 'oops' }), JSON.stringify({ [MSG(1)]: { state: 'weird' } })].entries()) {
    const f = join(TMP, `corrupt-${i}.json`); writeFileSync(f, bad); const s = fileState(f);
    assert.throws(() => s.load(), (e) => e.code === 'E_STATE_CORRUPT', `load refuses ${bad}`);
    assert.throws(() => s.update((o) => { o.x = 1; }), (e) => e.code === 'E_STATE_CORRUPT');
    assert.equal(readFileSync(f, 'utf-8'), bad, 'the corrupt file is NOT overwritten');
    assert.ok(readdirSync(TMP).some((x) => x.startsWith(`corrupt-${i}.json.corrupt-`)), 'a copy is kept for the operator');
  }
  assert.deepEqual(fileState(join(TMP, 'absent-ok.json')).load(), {});
});
await t('R4-4: answer publication is ONE locked step: a held answer lock blocks another process; two concurrent writers: one winner, the winner is never moved aside', async () => {
  const { answerKind, withAnswerLock } = await import('../lib/a2a-bridge-lib.mjs');
  const proj = join(TMP, 'lock-proj'); mkdirSync(join(proj, '.claude/agent/a2a/session-answers'), { recursive: true });
  const dirA = join(proj, '.claude/agent/a2a/session-answers'); const af = join(dirA, `${MSG(1)}.json`);
  writeFileSync(join(proj, '.claude/agent/binding.json'), JSON.stringify({ id: 'b'.repeat(64), state: 'active', epoch: 2, native_ref: 'native-B' }));
  writeFileSync(af, JSON.stringify({ text: 'old', owner: 'native-A', epoch: 1 }));
  let seen = null;
  const pending = withAnswerLock(proj, af, () => { const c = runChild('answer-child.mjs', [proj, af, 'native-B']); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700); seen = JSON.parse(readFileSync(af, 'utf-8')).owner; return c; });
  assert.equal(seen, 'native-A', 'the other process could not touch the file while the lock was held'); assert.equal(JSON.parse(await pending).created, true);
  assert.equal(JSON.parse(readFileSync(af, 'utf-8')).owner, 'native-B'); assert.equal(answerKind(af, proj), 'answer');
  for (let i = 0; i < 6; i++) {
    const f = join(dirA, `${MSG(10 + i)}.json`); writeFileSync(f, JSON.stringify({ text: 'old', owner: 'native-A', epoch: 1 }));
    const outs = (await Promise.all([runChild('answer-child.mjs', [proj, f, 'native-B']), runChild('answer-child.mjs', [proj, f, 'native-B'])])).map((o) => JSON.parse(o).created);
    assert.deepEqual(outs.slice().sort(), [false, true], `round ${i}: exactly one winner`); assert.equal(JSON.parse(readFileSync(f, 'utf-8')).owner, 'native-B', 'the new owner\'s answer is in place');
    assert.equal(readdirSync(join(dirA, '.quarantine')).filter((x) => x.startsWith(`${MSG(10 + i)}.json.stale-`)).length, 1, 'only the exact stale file was quarantined');
  }
});
await t('R4-8: a RELEASED/revoked/corrupt binding never causes quarantine (only an owner mismatch against an ACTIVE binding does)', async () => {
  const { quarantineStaleAnswer, ownerMismatch } = await import('../lib/a2a-bridge-lib.mjs');
  const proj = join(TMP, 'rel-proj'); mkdirSync(join(proj, '.claude/agent'), { recursive: true }); const af = join(TMP, 'rel-answer.json');
  const bf = join(proj, '.claude/agent/binding.json'); writeFileSync(af, JSON.stringify({ text: 'mine', owner: 'native-B', epoch: 2 }));
  for (const state of ['released', 'revoked']) { writeFileSync(bf, JSON.stringify({ id: 'b'.repeat(64), state, epoch: 2, native_ref: 'native-B' })); assert.equal(quarantineStaleAnswer(af, proj, () => true), false, state); assert.equal(existsSync(af), true); }
  writeFileSync(bf, '{corrupt'); assert.equal(quarantineStaleAnswer(af, proj, () => true), false, 'corrupt binding'); assert.equal(existsSync(af), true);
  writeFileSync(bf, JSON.stringify({ id: 'b'.repeat(64), state: 'active', epoch: 3, native_ref: 'native-B' })); assert.equal(ownerMismatch(proj, JSON.parse(readFileSync(af, 'utf-8'))), false);
  writeFileSync(bf, JSON.stringify({ id: 'b'.repeat(64), state: 'active', epoch: 3, native_ref: 'native-C' })); assert.equal(quarantineStaleAnswer(af, proj, () => true), true, 'active binding, different owner: quarantined');
});
await t('ATTN-P1: an answer that exists but cannot be proven valid (binding released at close) ends `timeout` (ambiguous), NEVER `unanswered`; the answer file is kept', async () => {
  const proj = join(TMP, 'attn-proj'); const inboxRoot = join(proj, '.claude/agent/a2a'); mkdirSync(join(inboxRoot, 'session-answers'), { recursive: true }); process.env.A2A_BRIDGE_DIR = join(TMP, 'attn-bridge');
  const af = join(inboxRoot, 'session-answers', `${MSG(7)}.json`); writeFileSync(join(proj, '.claude/agent/binding.json'), JSON.stringify({ id: 'b'.repeat(64), state: 'released', epoch: 2, native_ref: 'native-B' }));
  writeFileSync(af, JSON.stringify({ text: 'a real answer, owner unverifiable right now', owner: 'native-B', epoch: 2 }));
  const ad = new SessionAdapter({}, proj, { project: proj, selfHex: 'b'.repeat(64), inboxRoot, lib: join(HERE, '..', 'lib') });
  const r = await ad.awaitAnswer({ msgId: MSG(7), timeoutMs: 150 }); assert.equal(r.status, 'timeout'); assert.equal(existsSync(af), true, 'the possibly genuine answer is kept');
  const again = await ad.awaitAnswer({ msgId: MSG(7), timeoutMs: 100 }); assert.equal(again.status, 'timeout', 'the resume path (marker already present) is also unprovable'); ad.close?.();
});
await t('ATTN-R5: a delivery record that cannot be READ is UNKNOWN: no tombstone, no quarantine, never `unanswered` (a valid published answer is kept)', async () => {
  const proj = join(TMP, 'attn3-proj'); const inboxRoot = join(proj, '.claude/agent/a2a'); mkdirSync(join(inboxRoot, 'session-answers'), { recursive: true }); process.env.A2A_BRIDGE_DIR = join(TMP, 'attn3-bridge');
  const af = join(inboxRoot, 'session-answers', `${MSG(9)}.json`); const real = JSON.stringify({ text: 'a valid published answer', owner: 'native-B', epoch: 2 }); writeFileSync(af, real);
  const ad = new SessionAdapter({}, proj, { project: proj, selfHex: 'b'.repeat(64), inboxRoot, lib: join(HERE, '..', 'lib') });
  const put = ad.store.putDelivery({ msgId: MSG(9), pubkey: 'b'.repeat(64), project: proj, peer: 'aaaaaaaa', kind: 'a2a.message' }); writeFileSync(ad.store.dpath(put.rec.key), '{torn');   // unreadable delivery
  const r = await ad.awaitAnswer({ msgId: MSG(9), timeoutMs: 120 }); assert.equal(r.status, 'timeout'); assert.match(r.error, /UNKNOWN/); assert.equal(readFileSync(af, 'utf-8'), real, 'the answer is untouched (not quarantined, not replaced by a tombstone)');
  assert.equal(existsSync(join(inboxRoot, 'session-answers', '.quarantine')) ? readdirSync(join(inboxRoot, 'session-answers', '.quarantine')).length : 0, 0);
  const r2 = await ad.awaitAnswer({ msgId: MSG(9), timeoutMs: 120, delivery: { inc: 1, gen: 1 } }); assert.equal(r2.status, 'timeout', 'a resumed wait with an older tombstone cannot look current either'); ad.close?.();
});
await t('ATTN-R6: ONE transient delivery-read failure does not end a healthy wait; a persistent one is UNKNOWN with the window still open (codex resumes it)', async () => {
  const proj = join(TMP, 'attn4-proj'); const inboxRoot = join(proj, '.claude/agent/a2a'); mkdirSync(join(inboxRoot, 'session-answers'), { recursive: true }); process.env.A2A_BRIDGE_DIR = join(TMP, 'attn4-bridge');
  const ad = new SessionAdapter({}, proj, { project: proj, selfHex: 'b'.repeat(64), inboxRoot, lib: join(HERE, '..', 'lib') });
  const put = ad.store.putDelivery({ msgId: MSG(10), pubkey: 'b'.repeat(64), project: proj, peer: 'aaaaaaaa', kind: 'a2a.message' }); const dp = ad.store.dpath(put.rec.key); const good = readFileSync(dp, 'utf-8');
  writeFileSync(dp, '{torn'); setTimeout(() => writeFileSync(dp, good), 120);   // a transient failure: readable again shortly
  const af = join(inboxRoot, 'session-answers', `${MSG(10)}.json`); setTimeout(() => writeFileSync(af, JSON.stringify({ text: 'late but valid' })), 400);
  const r = await ad.awaitAnswer({ msgId: MSG(10), timeoutMs: 3000 }); assert.equal(r.status, 'completed', 'the wait survived the transient failure'); assert.equal(r.text, 'late but valid');
  writeFileSync(dp, '{torn'); const r2 = await ad.awaitAnswer({ msgId: MSG(10), timeoutMs: 100 }); ad.close?.();
  assert.equal(r2.status, 'timeout', 'a persistent failure is UNKNOWN'); assert.equal(r2.windowOpen, undefined, 'no resume path (no windowOpen)');
});
await t('ATTN-R6: an UNSTAMPED tombstone that survived a requeue (e.g. another harness\'s) never parks the new cycle: only our own close is `unanswered`; reconcile fails closed on unreadable state', async () => {
  const proj = join(TMP, 'attn5-proj'); const inboxRoot = join(proj, '.claude/agent/a2a'); mkdirSync(join(inboxRoot, 'session-answers'), { recursive: true }); process.env.A2A_BRIDGE_DIR = join(TMP, 'attn5-bridge');
  const af = join(inboxRoot, 'session-answers', `${MSG(11)}.json`); writeFileSync(af, JSON.stringify({ tombstone: true }));
  const ad = new SessionAdapter({}, proj, { project: proj, selfHex: 'b'.repeat(64), inboxRoot, lib: join(HERE, '..', 'lib') });
  const put = ad.store.putDelivery({ msgId: MSG(11), pubkey: 'b'.repeat(64), project: proj, peer: 'aaaaaaaa', kind: 'a2a.message' });
  const r = await ad.awaitAnswer({ msgId: MSG(11), timeoutMs: 100 }); assert.equal(r.status, 'timeout', 'a tombstone we did not write is unprovable'); assert.notEqual(r.status, 'unanswered');
  writeFileSync(ad.store.dpath(put.rec.key), '{torn'); assert.equal(ad.reconcile({ msgId: MSG(11) }).verified, false, 'unreadable delivery: unknown, never absent');
  writeFileSync(ad.store.dpath(put.rec.key), JSON.stringify(put.rec)); writeFileSync(af, '{garbage'); const rc = ad.reconcile({ msgId: MSG(11) }); assert.equal(rc.found, true); assert.equal(rc.pending, undefined, 'an unreadable answer file is never "pending"'); ad.close?.();
});
await t('R4-7: a stale previous-owner answer never stops the window-close tombstone; the new owner\'s reply after close is REFUSED (never accepted-but-unsent)', async () => {
  const { publishAnswerOnce, answerKind } = await import('../lib/a2a-bridge-lib.mjs');
  const proj = join(TMP, 'win-proj'); const inboxRoot = join(proj, '.claude/agent/a2a'); mkdirSync(join(inboxRoot, 'session-answers'), { recursive: true }); process.env.A2A_BRIDGE_DIR = join(TMP, 'win-bridge');
  const af = join(inboxRoot, 'session-answers', `${MSG(1)}.json`); writeFileSync(join(proj, '.claude/agent/binding.json'), JSON.stringify({ id: 'b'.repeat(64), state: 'active', epoch: 2, native_ref: 'native-B' }));
  writeFileSync(af, JSON.stringify({ text: 'late-from-A', owner: 'native-A', epoch: 1 }));
  const ad = new SessionAdapter({}, proj, { project: proj, selfHex: 'b'.repeat(64), inboxRoot, lib: join(HERE, '..', 'lib') });
  const r = await ad.awaitAnswer({ msgId: MSG(1), timeoutMs: 150 });
  assert.equal(r.status, 'unanswered', 'the stale answer does not count as an answer'); assert.equal(answerKind(af, proj), 'tombstone', 'the window-closed marker IS written');
  assert.equal(publishAnswerOnce(af, proj, JSON.stringify({ text: 'B-late', owner: 'native-B', epoch: 2 }), () => true), false, 'the new owner\'s late reply is refused (the CLI says the window closed), never silently accepted');
  assert.ok(readdirSync(join(inboxRoot, 'session-answers', '.quarantine')).some((x) => x.includes('.stale-')), 'the stale answer is kept for the operator (in the quarantine debris directory)');
});

console.log('== review round 5 ==');
const sleepT = (ms) => new Promise((r) => setTimeout(r, ms));
const R5HELD = (execs) => (gate) => ({
  name: 'r5', async submit(a, ctx) { if (gate) await gate; if (ctx && typeof ctx.holds === 'function' && !ctx.holds()) return { accepted: false, error: 'claim_lost' }; execs.push(a.delivery_ref); return { accepted: true, native_turn_ref: `turn-${execs.length}` }; },
  status() { return { status: 'unknown' }; }, async reconcile(a) { return execs.includes(a.delivery_ref) ? { result: 'found', native_turn_ref: 'turn-1' } : { result: 'absent' }; },
  capabilities() { return { wake_loaded: 'yes', wake_busy: 'no', wake_unloaded: 'yes', wake_app_closed: 'no' }; },
});
await t('R5-G: a holder paused in submit past its lease loses the claim: at most ONE harness execution, the new owner\'s record is intact, the resumed holder submits/overwrites nothing', async () => {
  const { fileState } = await import('../lib/a2a-adapter-contract.mjs'); const f = join(TMP, 'g-fence.json'); const D = '1'.repeat(64);
  const sA = fileState(f, { liveHolderStaleMs: 200, heartbeatMs: 3600000 }); const sB = fileState(f, { liveHolderStaleMs: 200 });   // A's event loop is "frozen": no heartbeat
  const execs = []; let release; const gate = new Promise((r) => { release = r; });
  const pA = durableSubmit(R5HELD(execs)(gate), { identity: ID, delivery_ref: D, prompt_ref: '/tmp/p.txt' }, sA); await sleepT(60);
  const rB = await durableSubmit(R5HELD(execs)(null), { identity: ID, delivery_ref: D, prompt_ref: '/tmp/p.txt' }, sB);
  assert.ok(['accepted', 'adopted-resubmit'].includes(rB.outcome), `B ran it: ${JSON.stringify(rB)}`); assert.equal(execs.length, 1);
  release(); const rA = await pA;
  assert.equal(rA.outcome, 'ambiguous', `the resumed holder reports ambiguous: ${JSON.stringify(rA)}`); assert.match(rA.reason, /claim lost/);
  assert.equal(execs.length, 1, 'at most one harness execution'); const rec = JSON.parse(readFileSync(f, 'utf-8'))[D]; assert.equal(rec.state, 'accepted'); assert.equal(rec.native_turn_ref, 'turn-1', 'B\'s record intact');
});
await t('R5-G: a LIVE holder with a fresh heartbeat is never stolen while its submit runs; a contender waits and then sees a duplicate', async () => {
  const { fileState } = await import('../lib/a2a-adapter-contract.mjs'); const f = join(TMP, 'g-heartbeat.json'); const D = '2'.repeat(64);
  const sA = fileState(f, { liveHolderStaleMs: 400, heartbeatMs: 100 }); const sB = fileState(f, { liveHolderStaleMs: 400 });
  const execs = []; const slow = { ...R5HELD(execs)(null), async submit(a, ctx) { await sleepT(1300); if (ctx && !ctx.holds()) return { accepted: false, error: 'claim_lost' }; execs.push(a.delivery_ref); return { accepted: true, native_turn_ref: 'turn-1' }; } };
  const pA = durableSubmit(slow, { identity: ID, delivery_ref: D, prompt_ref: '/tmp/p.txt' }, sA); await sleepT(50);
  const rB = await durableSubmit(R5HELD(execs)(null), { identity: ID, delivery_ref: D, prompt_ref: '/tmp/p.txt' }, sB); const rA = await pA;
  assert.equal(rA.outcome, 'accepted'); assert.equal(rB.duplicate, true, `contender saw the finished record: ${JSON.stringify(rB)}`); assert.equal(execs.length, 1);
});
await t('R5-G: the default claim lease exceeds the shim submit timeout', async () => {
  const { DEFAULT_CLAIM_LEASE_MS, SHIM_DEFAULT_TIMEOUT_MS } = await import('../lib/a2a-adapter-contract.mjs'); assert.ok(DEFAULT_CLAIM_LEASE_MS > SHIM_DEFAULT_TIMEOUT_MS);
});
await t('R5-J: a claim whose PID looks alive (reused pid, no start token) is stolen only after the bounded no-heartbeat window; a renewing one never is; other hosts by lease expiry', async () => {
  const { fileState } = await import('../lib/a2a-adapter-contract.mjs'); const { bootId, pidNs } = await import('../lib/a2a-inbox.mjs'); const { createHash } = await import('node:crypto'); const { hostname } = await import('node:os');
  const f = join(TMP, 'j-reuse.json'); const D = '3'.repeat(64); const s = fileState(f, { liveHolderStaleMs: 300 });
  const cp = join(TMP, `.j-reuse.json.claim.${createHash('sha256').update(D).digest('hex').slice(0, 32)}`);
  const mk = (o) => writeFileSync(cp, JSON.stringify({ pid: process.pid, host: hostname(), boot: bootId(), pidns: pidNs(), st: null, token: 'reused', at: Date.now(), beat: 0, leaseMs: 1e9, ...o }));
  mk({}); assert.equal((await s.claim(D, { waitMs: 120 })).ok, false, 'inside the bound: not stolen');
  const c = await s.claim(D, { waitMs: 1500 }); assert.equal(c.ok, true, 'beyond the bound with no heartbeat: stolen (a delivery cannot block forever)'); c.release();
  let n = 0; mk({ token: 'renewing' }); const iv = setInterval(() => mk({ token: 'renewing', beat: ++n }), 80);   // a live holder renewing
  assert.equal((await s.claim(D, { waitMs: 900 })).ok, false, 'a fresh heartbeat is never stolen'); clearInterval(iv); rmSync(cp, { force: true });
  mk({ host: 'some-other-host', at: Date.now(), leaseMs: 300 }); assert.equal((await s.claim(D, { waitMs: 100 })).ok, false, 'another host: fresh renewal, not stolen');
  mk({ host: 'some-other-host', at: Date.now() - 5000, leaseMs: 300 }); const c2 = await s.claim(D, { waitMs: 200 }); assert.equal(c2.ok, true, 'another host: lease expired since the last renewal'); c2.release();
});
await t('R5-I: an ACCEPTED record without a turn ref or queue receipt (and any malformed record) fails closed with E_STATE_CORRUPT, never suppresses delivery', async () => {
  const { fileState, durableStateProblem } = await import('../lib/a2a-adapter-contract.mjs'); const D = '4'.repeat(64);
  assert.ok(durableStateProblem({ [D]: { state: 'accepted' } }), 'file validator'); assert.ok(durableStateProblem({ [D]: { state: 'accepted', native_turn_ref: '' } }));
  assert.equal(durableStateProblem({ [D]: { state: 'accepted', queue_receipt: 'q1' } }), null);
  const f = join(TMP, 'i-bad.json'); writeFileSync(f, JSON.stringify({ [D]: { state: 'accepted' } }));
  await assert.rejects(durableSubmit(new FakeAdapterHarness(), { identity: ID, delivery_ref: D, prompt_ref: '/tmp/p.txt' }, fileState(f)), (e) => e.code === 'E_STATE_CORRUPT');
  const mem = { o: { [D]: { state: 'accepted' } }, load() { return this.o; }, save(o) { this.o = o; } }; const h = new FakeAdapterHarness();   // a plain {load,save} state has no file validator
  await assert.rejects(durableSubmit(h, { identity: ID, delivery_ref: D, prompt_ref: '/tmp/p.txt' }, mem), (e) => e.code === 'E_STATE_CORRUPT'); assert.equal(h.submitCalls, 0);
  await assert.rejects(durableObserve(h, { identity: ID, delivery_ref: D }, mem), (e) => e.code === 'E_STATE_CORRUPT');
});
await t('R5-H: public reconcile(M) while submit(M) is in flight never deletes the intent (unknown, never absent); a lost response after harness accept leaves the unresolved record and a restarted shim adopts, never re-runs', async () => {
  const executed = new Set(); let runs = 0; let release; const gate = new Promise((r) => { release = r; }); let lose = false;
  const fake = { name: 'r5', async provision() { return { sessionId: 's1' }; }, async runTurn({ msgId, session }) { await gate; runs++; executed.add(msgId); if (lose) throw new Error('response lost'); return { status: 'completed', turnId: `t-${msgId.slice(0, 4)}`, text: 'ok', startedAt: new Date().toISOString(), session }; },
    async reconcile({ msgId }) { return executed.has(msgId) ? { found: true, completed: true, turnId: `t-${msgId.slice(0, 4)}` } : { found: false, verified: true }; } };
  const pf = join(TMP, 'h-prompt.txt'); writeFileSync(pf, 'hello'); let saved = null; const state = { load: () => saved, save: (o) => { saved = JSON.parse(JSON.stringify(o)); } };
  const mkShim = () => legacyShim(fake, { readFile: (p) => readFileSync(p, 'utf-8'), markerFor, identity: ID, state, nativeRef: 'native-A' }); const M = MSG(77); const a = { identity: ID, delivery_ref: M, prompt_ref: pf };
  const shim = mkShim(); const sub = shim.submit(a); await sleepT(40);
  const rc = await shim.reconcile({ identity: ID, delivery_ref: M }); assert.equal(rc.result, 'unknown', 'a submit is in flight: absence is unprovable'); assert.ok(saved.unresolved[M], 'the intent was not deleted by the public reconcile');
  lose = true; release(); await assert.rejects(sub, /response lost/); assert.equal(runs, 1); assert.ok(saved.unresolved[M], 'lost response after accept: the unresolved record remains');
  const restarted = mkShim(); const r2 = await restarted.submit(a); assert.equal(r2.accepted, true, 'restarted shim reconciles first and adopts'); assert.equal(runs, 1, 'NEVER a second execution');
});
await t('R5-C: ONE canonical binding validator: an incomplete binding is corrupt for bindingOf, bindingGate, ownerMismatch, quarantine and the session adapter (never a quarantine; held)', async () => {
  const { bindingOf, bindingGate } = await import('../lib/a2a-identity.mjs'); const { ownerMismatch, staleOwnerAnswer, quarantineStaleAnswer } = await import('../lib/a2a-bridge-lib.mjs');
  const proj = join(TMP, 'c-proj'); mkdirSync(join(proj, '.claude/agent'), { recursive: true }); const bf = join(proj, '.claude/agent/binding.json'); const af = join(TMP, 'c-answer.json'); writeFileSync(af, JSON.stringify({ text: 'x', owner: 'A' }));
  const bad = [{ state: 'active', native_ref: 'B' }, { id: 'b'.repeat(64), state: 'active', native_ref: 'B' }, { id: 'b'.repeat(64), state: 'active', epoch: 'x', native_ref: 'B' }, { id: 'b'.repeat(64), state: 'active', epoch: 2 }, [], 'x'];
  for (const b of bad) {
    writeFileSync(bf, JSON.stringify(b)); assert.equal(bindingOf(proj).corrupt, true, JSON.stringify(b)); assert.equal(bindingGate(proj, null).reason, 'binding_corrupt');
    assert.equal(ownerMismatch(proj, { owner: 'A' }), false); assert.equal(staleOwnerAnswer(proj, { owner: 'A' }), true, 'readers ignore it (held)'); assert.equal(quarantineStaleAnswer(af, proj, () => true), false); assert.equal(existsSync(af), true, 'never moved');
  }
  writeFileSync(bf, JSON.stringify({ id: 'b'.repeat(64), state: 'active', epoch: 1, native_ref: 'B' })); assert.equal(bindingOf(proj).corrupt, undefined);
});
await t('R5-D: window close ALWAYS records "closed", even when the binding is released/revoked and the stale answer cannot be moved: a later owner\'s reply is refused, never ok-but-unsent', async () => {
  const { closeAnswerWindow, publishAnswerOnce, answerWindowClosed, answerKind } = await import('../lib/a2a-bridge-lib.mjs');
  for (const state of ['released', 'revoked']) {
    const proj = join(TMP, `d-${state}`); mkdirSync(join(proj, '.claude/agent/a2a/session-answers'), { recursive: true }); const af = join(proj, '.claude/agent/a2a/session-answers', `${MSG(5)}.json`); const bf = join(proj, '.claude/agent/binding.json');
    writeFileSync(bf, JSON.stringify({ id: 'b'.repeat(64), state, epoch: 2, native_ref: 'native-B' })); writeFileSync(af, JSON.stringify({ text: 'old', owner: 'native-A', epoch: 1 }));
    assert.equal(closeAnswerWindow(af, proj, () => true), false); assert.equal(answerWindowClosed(af), true, `${state}: closed marker written`); assert.equal(existsSync(af), true, 'the answer was NOT moved (binding not active: nothing proven)');
    writeFileSync(bf, JSON.stringify({ id: 'b'.repeat(64), state: 'active', epoch: 3, native_ref: 'native-B' }));   // a new owner attaches
    assert.equal(publishAnswerOnce(af, proj, JSON.stringify({ text: 'B', owner: 'native-B', epoch: 3 }), () => true), false, `${state}: the new owner's late reply is refused`);
    assert.equal(JSON.parse(readFileSync(af, 'utf-8')).owner, 'native-A', 'nothing was overwritten');
  }
  const proj = join(TMP, 'd-none'); mkdirSync(join(proj, '.claude/agent/a2a/session-answers'), { recursive: true }); const af = join(proj, '.claude/agent/a2a/session-answers', `${MSG(6)}.json`);
  writeFileSync(join(proj, '.claude/agent/binding.json'), JSON.stringify({ id: 'b'.repeat(64), state: 'released', epoch: 2, native_ref: 'native-B' }));
  assert.equal(closeAnswerWindow(af, proj, () => true), true); assert.equal(answerKind(af, proj), 'tombstone', 'no answer file: the tombstone is written whatever the binding state');
  assert.equal(publishAnswerOnce(af, proj, '{"text":"late"}', () => true), false);
});
await t('R5-E: quarantine/answer-lock errors (missing ctx.project, 5 s lock timeout) never escape runTurn: spawn_failed with a clear message', async () => {
  const { withAnswerLock } = await import('../lib/a2a-bridge-lib.mjs'); process.env.A2A_BRIDGE_DIR = join(TMP, 'e-bridge');
  const proj = join(TMP, 'e-proj'); const inboxRoot = join(proj, '.claude/agent/a2a'); mkdirSync(join(inboxRoot, 'session-answers'), { recursive: true });
  const noCtx = new SessionAdapter({}, proj, { selfHex: 'b'.repeat(64), inboxRoot, lib: join(HERE, '..', 'lib') });
  const r1 = await noCtx.runTurn({ prompt: 'hi', msgId: MSG(8), meta: {} }); assert.equal(r1.status, 'spawn_failed'); assert.match(r1.error, /answer slot/);
  const ad = new SessionAdapter({}, proj, { project: proj, selfHex: 'b'.repeat(64), inboxRoot, lib: join(HERE, '..', 'lib') }); let pr; ad.store.ensureDelivery({ msgId: MSG(9), pubkey: 'b'.repeat(64), project: proj, peer: 'cc', kind: 'a2a.message' });   // an EXISTING record: its reopen decision takes the answer lock (a new record needs none)
  withAnswerLock(proj, join(inboxRoot, 'session-answers', `${MSG(9)}.json`), () => { pr = ad.runTurn({ prompt: 'hi', msgId: MSG(9), meta: {} }); });   // the lock is held by US while runTurn tries to take it
  const r2 = await pr; assert.equal(r2.status, 'spawn_failed'); assert.match(r2.error, /cannot queue delivery.*lock timeout/);
});

console.log('== review round 6: guard at the irreversible boundary, reconcile/submit serialization, falsy records, durability ==');
await t('R6-1: codex suspended inside the idle check, binding/claim flips, resumes: turn/start is NEVER sent (control: guard true sends it)', async () => {
  const base = mkEnv('r6-codex'); const ws = join(base, 'ws'); mkdirSync(ws, { recursive: true });
  let release; const gate = new Promise((r) => { release = r; });
  class Slow extends CodexAdapter { async isIdle(s) { const r = await super.isIdle(s); await gate; return r; } }
  const ad = new Slow({ bin: join(HERE, 'lib/fake-codex.mjs') }, ws); const session = await ad.provision(null);
  let ok = true; const pr = ad.runTurn({ prompt: 'p', msgId: MSG(61), session, guard: () => ok });
  await new Promise((r) => setTimeout(r, 150)); ok = false; release();
  const r = await pr; assert.equal(r.status, 'held'); assert.equal(fakeLog().filter((e) => e.ev === 'turn/start').length, 0, 'nothing was sent');
  const ad2 = new CodexAdapter({ bin: join(HERE, 'lib/fake-codex.mjs') }, ws); const r2 = await ad2.runTurn({ prompt: 'p', msgId: MSG(62), session, guard: () => true }); assert.equal(r2.status, 'completed'); assert.equal(fakeLog().filter((e) => e.ev === 'turn/start').length, 1);
  ad.close(); ad2.close();
});
await t('R6-1: claude refuses before the spawn AND after onSpawn (the persistence between spawn and the prompt write): the prompt is never written', async () => {
  const base = mkEnv('r6-claude'); const ws = join(base, 'ws'); mkdirSync(ws, { recursive: true });
  const ad = new ClaudeAdapter({ bin: join(HERE, 'lib/fake-claude.mjs'), projectsDir: join(base, 'projects') }, ws); const session = { sessionId: '11111111-1111-4111-8111-111111111111', created: false };
  const r1 = await ad.runTurn({ prompt: 'p', msgId: MSG(63), session, guard: () => false }); assert.equal(r1.status, 'held'); assert.equal(fakeLog().length, 0, 'no process was started');
  let ok = true; const r2 = await ad.runTurn({ prompt: 'p', msgId: MSG(64), session, guard: () => ok, onSpawn: () => { ok = false; } });   // revoke lands while the pid record is written
  assert.equal(r2.status, 'held'); assert.equal(r2.text, '');
  const r3 = await ad.runTurn({ prompt: 'p', msgId: MSG(65), session, guard: () => true }); assert.equal(r3.status, 'completed'); ad.close();
});
await t('R6-1: session adapter publishes nothing (no prompt file, no delivery record) when the guard refuses', async () => {
  process.env.A2A_BRIDGE_DIR = join(TMP, 'r6s-bridge'); const proj = join(TMP, 'r6s-proj'); const inboxRoot = join(proj, '.claude/agent/a2a'); mkdirSync(join(inboxRoot, 'session-answers'), { recursive: true });
  const ad = new SessionAdapter({}, proj, { project: proj, selfHex: 'b'.repeat(64), inboxRoot, lib: join(HERE, '..', 'lib') });
  const r = await ad.runTurn({ prompt: 'hi', msgId: MSG(66), meta: {}, guard: () => false }); assert.equal(r.status, 'held');
  assert.equal(existsSync(join(inboxRoot, 'session-prompts', `${MSG(66)}.txt`)), false); assert.equal(ad.store.getDelivery(ad.store.keyFor(MSG(66), 'b'.repeat(64))), null);
  // the guard is consulted again immediately before the delivery record (the call the bridge acts on): flip it between the two checks
  let n = 0; const r2 = await ad.runTurn({ prompt: 'hi', msgId: MSG(67), meta: {}, guard: () => ++n < 2 }); assert.equal(r2.status, 'held'); assert.equal(ad.store.getDelivery(ad.store.keyFor(MSG(67), 'b'.repeat(64))), null, 'no delivery record');
});
await t('R6-1: the shim hands ONE guard (claim + caller guard) to the adapter; a stolen-claim holder resuming sends nothing and gets a DEFINITE refusal', async () => {
  const base = mkEnv('r6-shim'); const ws = join(base, 'ws'); mkdirSync(ws, { recursive: true });
  let release; const gate = new Promise((r) => { release = r; });
  class Slow extends CodexAdapter { async isIdle(s) { const r = await super.isIdle(s); await gate; return r; } }
  const a = legacyShim(new Slow({ bin: join(HERE, 'lib/fake-codex.mjs') }, ws), { readFile: rf, markerFor }); let held = true;
  const pr = a.submit(args(68, promptFile(base, 68)), { holds: () => held }); await new Promise((r) => setTimeout(r, 300)); held = false; release();
  const r = await pr; assert.equal(r.accepted, false); assert.ok(!r.ambiguous, 'definite refusal'); assert.equal(fakeLog().filter((e) => e.ev === 'turn/start').length, 0);
  held = true; const r2 = await a.submit(args(68, promptFile(base, 68)), { holds: () => held }); assert.equal(r2.accepted, true, 'a later holder runs it once'); assert.equal(fakeLog().filter((e) => e.ev === 'turn/start').length, 1); a.close();
  const b2 = mkEnv('r6-shim2'); const w2 = join(b2, 'ws'); mkdirSync(w2, { recursive: true });
  const c = legacyShim(new CodexAdapter({ bin: join(HERE, 'lib/fake-codex.mjs') }, w2), { readFile: rf, markerFor });
  const r3 = await c.submit(args(69, promptFile(b2, 69)), { guard: () => false }); assert.equal(r3.accepted, false); assert.equal(fakeLog().filter((e) => e.ev === 'turn/start').length, 0); c.close();
});
await t('R6-2: a public reconcile that started BEFORE submit never deletes the NEW intent or reports absence over it; a restart then does not run M twice', async () => {
  let runs = 0; const ran = new Set(); let relRec; const recGate = new Promise((r) => { relRec = r; }); let relRun; const runGate = new Promise((r) => { relRun = r; });
  const ad = { name: 'x', provision: async () => ({ sessionId: 's' }), async runTurn({ msgId }) { runs++; ran.add(msgId); await runGate; return { status: 'completed', turnId: 't1', startedAt: new Date().toISOString(), text: 'ok' }; },
    async reconcile({ msgId }) { const found = ran.has(msgId); await recGate; return found ? { found: true, completed: false, turnId: 't1' } : { found: false, verified: true }; }, close() {} };
  let saved = null; const state = { load: () => (saved ? JSON.parse(saved) : null), save: (o) => { saved = JSON.stringify(o); } };
  const mk = () => legacyShim(ad, { readFile: () => 'p', session: { sessionId: 's' }, state, identity: ID });
  const a = mk(); const rcP = a.reconcile({ identity: ID, message_ref: MSG(70) });          // absence query in flight (sampled BEFORE the run)
  const subP = a.submit({ identity: ID, message_ref: MSG(70), prompt_ref: '/p' }); await new Promise((r) => setTimeout(r, 50));
  assert.ok(JSON.parse(saved).unresolved[MSG(70)], 'the new intent is persisted'); relRec();
  const rc = await rcP; assert.notEqual(rc.result, 'absent', 'a stale absence verdict is never reported over a newer intent');
  assert.ok(JSON.parse(saved).unresolved[MSG(70)], 'the NEW intent survives the old verdict');
  // crash now (the submit never finishes): a restarted shim must reconcile (found) instead of executing M again
  const b = mk(); const r = await b.submit({ identity: ID, message_ref: MSG(70), prompt_ref: '/p' }); assert.equal(runs, 1, 'never two executions'); assert.equal(r.accepted, true);
  relRun(); await subP;
});
await t('R6-3: falsy malformed records (null/false/0/"") are EXISTING records: E_STATE_CORRUPT from durableSubmit, durableObserve and the shim, never a replay', async () => {
  for (const v of [null, false, 0, '']) {
    const h = new FakeAdapterHarness(); const store = { load: () => ({ [MSG(71)]: v }), save() { throw new Error('must not write'); } };
    await assert.rejects(() => durableSubmit(h, args(71), store), (e) => e.code === 'E_STATE_CORRUPT', `submit ${JSON.stringify(v)}`); assert.equal(h.turns.length, 0, 'no turn started');
    await assert.rejects(() => durableObserve(h, args(71), store), (e) => e.code === 'E_STATE_CORRUPT', `observe ${JSON.stringify(v)}`);
    assert.throws(() => legacyShim(new FakeAdapterHarness(), { readFile: rf, state: { load: () => ({ identity: ID, turns: { [MSG(71)]: v } }), save() {} } }), (e) => e.code === 'E_STATE_CORRUPT', `shim ${JSON.stringify(v)}`);
  }
  const h = new FakeAdapterHarness(); assert.equal((await durableSubmit(h, args(72), { load: () => ({}), save() {} })).outcome, 'accepted', 'a truly absent record still submits');
});
await t('R6-4: every rename in the identity/bridge libraries is followed by a parent-directory fsync (static check)', () => {
  for (const f of ['a2a-identity.mjs', 'a2a-bridge-lib.mjs', 'a2a-session.mjs']) {
    const src = readFileSync(join(HERE, '..', 'lib', f), 'utf-8');
    for (const mt of src.matchAll(/rename(?:Sync|Retry)\(/g)) { const i = mt.index; const line = src.slice(i, src.indexOf('\n', i)); assert.match(src.slice(i, i + 400), /fsyncDir\(|_dirSync\(|fsyncDirSafe\(|dirDurable\(/, `${f}: ${line.slice(0, 80)} lacks fsyncDir`); }
  }
  const idsrc = readFileSync(join(HERE, '..', 'lib', 'a2a-identity.mjs'), 'utf-8'); assert.match(idsrc, /fsyncTree\(stage\); renameRetry\(stage, final\); this\._note\(dirDurable\(this\.root\)\)/, 'profile publication');
});
await t('R6-c: the .closed marker means CLOSED everywhere: readAnswer/reconcile/answerKind ignore an answer file under it', async () => {
  const { answerKind, closedMarkerOf, answerWindowClosed } = await import('../lib/a2a-bridge-lib.mjs');
  process.env.A2A_BRIDGE_DIR = join(TMP, 'r6c-bridge'); const proj = join(TMP, 'r6c-proj'); const inboxRoot = join(proj, '.claude/agent/a2a'); mkdirSync(join(inboxRoot, 'session-answers'), { recursive: true });
  const ad = new SessionAdapter({}, proj, { project: proj, selfHex: 'b'.repeat(64), inboxRoot, lib: join(HERE, '..', 'lib') }); const af = ad.answerPath(MSG(73));
  writeFileSync(af, JSON.stringify({ text: 'late answer of a re-attached owner' })); assert.equal(ad.readAnswer(MSG(73)).text, 'late answer of a re-attached owner'); assert.equal(answerKind(af, proj), 'answer');
  writeFileSync(closedMarkerOf(af), JSON.stringify({ closedAt: 'x' }));
  assert.equal(ad.readAnswer(MSG(73)).tombstone, true); assert.equal(answerKind(af, proj), 'answer', 'answerKind describes the FILE; the marker is a separate fact'); assert.equal(answerWindowClosed(af), true);
  const rc = ad.reconcile({ msgId: MSG(73) }); assert.deepEqual([rc.found, rc.completed], [true, false], 'closed, not completed');
});
await t('R6-d: publishAnswerOnce runs its check INSIDE the answer lock, adjacent to the publish; a failing check publishes nothing (null)', async () => {
  const { publishAnswerOnce, withAnswerLock } = await import('../lib/a2a-bridge-lib.mjs'); const proj = join(TMP, 'r6d-proj'); mkdirSync(join(proj, '.claude/agent/a2a/session-answers'), { recursive: true }); const af = join(proj, '.claude/agent/a2a/session-answers', `${MSG(74)}.json`);
  assert.equal(publishAnswerOnce(af, proj, '{"text":"x"}', () => false), null); assert.equal(existsSync(af), false);
  let sawLock = false; assert.equal(publishAnswerOnce(af, proj, '{"text":"x"}', () => { try { withAnswerLock(proj, af, () => {}); } catch (e) { sawLock = /lock/i.test(e.message); } return true; }), true); assert.equal(sawLock, true, 'the check ran while the answer lock was held');
});

console.log('== proactive send contract (docs/a2a-proactive-send.md section 7): any front end writes the same create-once intent ==');
await t('a fake front end driven through submitIntent: one send per caller turn, create-once, budget under the lock, recipient and thread only from the policy', async () => {
  const { PROACTIVE_TOOLS } = await import('../lib/a2a-proactive.mjs'); const { submitIntent, readIntent, listIntents, sendIdOf } = await import('../lib/a2a-proactive-store.mjs');
  const proj = join(TMP, 'proactive-proj'); mkdirSync(join(proj, '.claude/agent'), { recursive: true });
  const policy = { grantId: 'ab'.repeat(8), route: 'cd'.repeat(8), label: 'x', enabled: true, self: 'a'.repeat(64), bindingId: null, peer: 'b'.repeat(64), tid: 'c'.repeat(64), caller: { harness: 'codex-desktop', threadId: 'thr-1' },
    limits: { maxChars: 100, perHour: 2, perDay: 5, minIntervalSec: 0, maxUnanswered: 2 }, expiresAt: new Date(Date.now() + 1e6).toISOString(), createdAt: new Date().toISOString(), createdBy: 't' };
  const front = (turnId, text) => submitIntent({ project: proj, grant: policy, caller: { harness: 'codex-desktop', threadId: 'thr-1', turnId }, text, inboundMs: () => 0 });
  const a = front('t1', 'hello'); assert.equal(a.ok, true); assert.equal(a.created, true); assert.equal(a.sendId, sendIdOf({ grantId: policy.grantId, threadId: 'thr-1', turnId: 't1' }));
  assert.equal(front('t1', 'hello').created, false, 'same turn + same text: the existing intent'); assert.equal(front('t1', 'other').code, 4, 'same turn + other text: refused');
  assert.equal(front('t2', 'second').ok, true); assert.equal(front('t3', 'third').code, 2, 'budget');
  const i = readIntent(proj, a.sendId); assert.equal(i.peer, policy.peer); assert.equal(i.tid, policy.tid); assert.equal(i.state, 'intent'); assert.equal(listIntents(proj).length, 2);
  assert.deepEqual(Object.keys(PROACTIVE_TOOLS.send.inputSchema.properties), ['route', 'text', 'reply_to'], 'the tool contract has no recipient or thread parameter, only an opaque route');
});
await t('grant / route model (vendor-neutral): routes resolve only among the AUTHENTICATED caller\'s grants, state is partitioned per grant, one send per turn PER GRANT, caller identification is per harness', async () => {
  const { resolveRoute, grantProblems, HARNESSES, policyProblems } = await import('../lib/a2a-proactive.mjs'); const { submitIntent, sendIdOf, listIntents } = await import('../lib/a2a-proactive-store.mjs');
  const proj = join(TMP, 'grants-proj'); mkdirSync(join(proj, '.claude/agent'), { recursive: true });
  const mk = (n, thread, peer) => ({ grantId: String(n).repeat(16).slice(0, 16), route: `${n}`.repeat(12).slice(0, 12), label: `g${n}`, enabled: true, self: 'a'.repeat(64), bindingId: null, peer: peer.repeat(64), tid: 'c'.repeat(64), caller: { harness: 'codex-desktop', threadId: thread },
    limits: { maxChars: 100, perHour: 1, perDay: 5, minIntervalSec: 0, maxUnanswered: 2 }, expiresAt: new Date(Date.now() + 1e6).toISOString(), createdAt: new Date().toISOString(), createdBy: 't' });
  const a1 = mk(1, 'thr-a', 'b'); const a2 = mk(2, 'thr-a', 'd'); const d1 = mk(3, 'thr-d', 'b');
  assert.deepEqual(policyProblems({ v: 2, grants: [a1] }), []); assert.ok(policyProblems({ v: 2, grants: [a1, a2] }).length, 'this version holds ONE grant; the model below is the follow-up\'s contract (the pure functions already scope by caller)'); assert.deepEqual(HARNESSES, ['codex-desktop'], 'a harness declares how its caller is identified (Codex: the harness-written _meta turn metadata); only declared harnesses may hold a grant');
  assert.ok(grantProblems({ ...a1, caller: { harness: 'some-other', threadId: 'x' } }).length);
  const mineA = [a1, a2]; assert.equal(resolveRoute(mineA, a1.route).grant, a1); assert.equal(resolveRoute(mineA, d1.route).why, 'unknown', 'another caller\'s route never resolves'); assert.equal(resolveRoute(mineA, undefined).why, 'ambiguous');
  const go = (grant, caller, turnId, text = 'x') => submitIntent({ project: proj, grant, caller: { harness: 'codex-desktop', threadId: caller, turnId }, text, inboundMs: () => 0 });
  const r1 = go(a1, 'thr-a', 't1'); assert.equal(r1.ok, true); assert.equal(go(a1, 'thr-a', 't2').code, 2, 'a1 is out of budget'); assert.equal(go(a2, 'thr-a', 't2').ok, true, 'a2 has its OWN budget'); assert.equal(go(d1, 'thr-d', 't1').ok, true, 'another caller, same peer: its own budget');
  assert.notEqual(sendIdOf({ grantId: a1.grantId, threadId: 'thr-a', turnId: 't1' }), sendIdOf({ grantId: a2.grantId, threadId: 'thr-a', turnId: 't1' }), 'one send per turn PER GRANT');
  assert.deepEqual(listIntents(proj).map((i) => i.grantId).sort(), [a1.grantId, a2.grantId, d1.grantId].sort());
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
