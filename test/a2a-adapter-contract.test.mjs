// a2a-adapter-contract.test.mjs — the adapter contract (lib/a2a-adapter-contract.mjs): validators, the reconcile-before-retry policy,
// the configurable fake harness, and the existing claude/codex/session adapters through the thin shim. Hermetic (fake harnesses).
//   node test/a2a-adapter-contract.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { validateAdapter, validateSubmitResult, validateStatusResult, validateReconcileResult, validateCapabilities, validateSubmitArgs, submitWithReconcile, legacyShim } from '../lib/a2a-adapter-contract.mjs';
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

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
