// a2a-desktop-receipt.test.mjs — HERMETIC tests for the EXPERIMENTAL no-proxy claim-receipt backend of the Codex Desktop adapter
// (lib/a2a-desktop-receipt.mjs, observe:'receipt'; docs/a2a-codex-desktop.md). A fake `codex` binary, a temp project/inbox: no live Codex, no network, no relay.
//   node test/a2a-desktop-receipt.test.mjs
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, chmodSync, mkdirSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { CodexDesktopAdapter, validateConfig, markerFor } from '../lib/a2a-adapters/codex-desktop.mjs';
import { desktopRead, claimReceipt } from '../lib/a2a-desktop-receipt.mjs';
import { handle } from '../lib/a2a-mcp.mjs';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { buildMessage } from '../lib/a2a-thread.mjs';
import { sha256hex, pubkeyXOnly } from '../lib/a2a-thread-crypto.mjs';

const TMP = mkdtempSync(join(tmpdir(), 'a2adr-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0; let passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n   ${String(e && e.stack || e).split('\n').slice(0, 6).join('\n   ')}`); } }

const T1 = '019a0000-0000-7000-8000-000000000001'; const T2 = '019a0000-0000-7000-8000-000000000002';
const ID_A = 'a1b2c3d4'; const ID_B = 'b1b2c3d4';
const CANARY = 'CANARY-body-text-5521';
let n = 0;

// fake `codex`: --version, and `queue` (logs argv; FAKE_MODE=ok|fail). No server, no socket.
const ARGV = join(TMP, 'argv.jsonl');
const FAKE = join(TMP, 'fakecodex.mjs');
writeFileSync(FAKE, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const a = process.argv.slice(2); appendFileSync(${JSON.stringify(ARGV)}, JSON.stringify(a) + '\\n');
if (a[0] === '--version') { console.log('codex-cli 0.163.0'); process.exit(0); }
if (a[0] === 'queue') { if (process.env.FAKE_MODE === 'fail') process.exit(1); console.log(JSON.stringify({ queuedSubmission: { id: 'sub' + Date.now() } })); }
`); chmodSync(FAKE, 0o755);
const queues = () => (existsSync(ARGV) ? readFileSync(ARGV, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []).filter((a) => a[0] === 'queue');
const pointerOf = (k = -1) => { const q = queues().at(k); const m = q[q.indexOf('--message') + 1]; const j = /a2a_read (\{[^}]*\})/.exec(m); return { text: m, args: JSON.parse(j[1]) }; };

const DREF = (i) => `${String(i).padStart(4, '0')}${'e'.repeat(60)}`;
function world(cfg = {}) {
  const w = ++n; const dir = join(TMP, `w${w}`); const project = join(dir, 'proj'); const stateDir = join(dir, 'st'); mkdirSync(project, { recursive: true });
  const ib = new Inbox(inboxRootFor(project));
  const mk = (extra = {}, ctx = {}) => new CodexDesktopAdapter({ transport: 'bundled-cli', observe: 'receipt', codexBin: FAKE, bindings: { [ID_A]: T1, [ID_B]: T2 }, stateDir, acceptedVersions: ['0.163.0'], maxQueued: 10, cliTimeoutMs: 10000, absentGraceMs: 0, ...cfg, ...extra }, ctx);
  return { project, stateDir, ib, a: mk(), mk };
}
const sub = (a, i, identity = ID_A) => a.submit({ identity, delivery_ref: DREF(i), prompt_ref: 'prompt-ref' });
const meta = (thread, turn = 'turn-1') => ({ 'x-codex-turn-metadata': { thread_id: thread, turn_id: turn } });
// a plain (non-thread) message in the ledger under id DREF-like 64 hex
const putPlain = (w, i, text = CANARY) => { const id = DREF(i); w.ib.put({ id, type: 'dm', from: 'f'.repeat(64), to: 'e'.repeat(64), content: text, wrap_created_at: 1 }, { route: 'live' }); return id; };
const sk = (k) => sha256hex('desktop-receipt-test-' + k); const AL = pubkeyXOnly(sk('alice')); const BO = pubkeyXOnly(sk('bob'));
const TS = 1764500000000;
const G = buildMessage({ privHex: sk('alice'), kind: 'a2a.message', tid: null, topic: 't', participants: [AL, BO], to: [BO], ts: TS, text: 'genesis' });
const M1 = buildMessage({ privHex: sk('alice'), kind: 'a2a.reply', tid: G.tid, parents: [G.mid], re: G.mid, to: [BO], ts: TS + 1000, text: CANARY, receipts: false });
const putEnv = (w, built, id, from = AL) => { w.ib.put({ id, type: 'dm', from, to: BO, content: built.json, wrap_created_at: 1 }, { route: 'live' }); return id; };
const read = (w, id, args, m, extra = {}) => desktopRead({ project: w.project, stateDir: w.stateDir, args: { id: id.slice(0, 20), ...args }, meta: m, ...extra });
const noBody = (r) => { assert.ok(!JSON.stringify(r).includes(CANARY), 'no body'); assert.equal(r.text === undefined || /duplicate/.test(r.text), true); };

console.log('codex-desktop claim receipts (hermetic)');

await t('config: observe receipt accepted (Windows too), bogus refused, receipt needs bundled-cli, auto never selects it', async () => {
  const base = { bindings: { [ID_A]: T1 }, stateDir: join(TMP, 'cfgst'), codexBin: '/opt/codex' };
  assert.deepEqual(validateConfig({ ...base, transport: 'bundled-cli', observe: 'receipt' }, 'win32'), []);
  assert.deepEqual(validateConfig({ ...base, transport: 'bundled-cli', observe: 'receipt' }, 'linux'), []);
  assert.ok(validateConfig({ ...base, transport: 'bundled-cli', observe: 'bogus' }, 'linux').some((e) => /observe must be/.test(e)));
  assert.ok(validateConfig({ ...base, transport: 'proxy', observe: 'receipt' }, 'win32').some((e) => /needs transport bundled-cli/.test(e)));
  const auto = new CodexDesktopAdapter({ ...base, transport: 'bundled-cli', observe: 'auto' }, { platform: 'win32' }); assert.equal(auto.obsCfg().transport, 'proxy');
  assert.equal(new CodexDesktopAdapter({ ...base, transport: 'bundled-cli' }, { platform: 'linux' }).obsCfg().transport, 'socket');
  assert.equal(new CodexDesktopAdapter({ ...base, transport: 'bundled-cli', observe: 'receipt' }, { platform: 'win32' }).obsCfg(), null);
});

await t('receipt mode: submit queues with a nonce-bearing pointer, queue depth is unobserved, nothing is "started" until a claim', async () => {
  const w = world(); const r = await sub(w.a, 1); assert.equal(r.accepted, true); assert.equal(r.queue, 'unobserved'); assert.ok(!r.native_turn_ref);
  const p = pointerOf(); assert.match(p.args.nonce, /^[0-9a-f]{24}$/); assert.ok(!p.text.includes('prompt-ref'));
  const marker = markerFor(ID_A, DREF(1)); assert.equal(w.a.getRec(marker).nonceHash.length, 64); assert.ok(!JSON.stringify(w.a.getRec(marker)).includes(p.args.nonce), 'only the hash is stored');
  const st = await w.a.status({ queue_receipt: r.queue_receipt }); assert.equal(st.status, 'queued'); assert.equal(st.queue, 'unobserved');
  const rc = await w.a.reconcile({ identity: ID_A, delivery_ref: DREF(1) }); assert.equal(rc.result, 'unknown'); assert.equal(rc.queue, 'unobserved');
  assert.equal((await w.a.reconcile({ identity: ID_A, delivery_ref: DREF(9) })).result, 'absent');   // never recorded => never sent
});

await t('absent metadata, string/array metadata, args-supplied turn id: refused, no body, no receipt', async () => {
  const w = world(); const id = putPlain(w, 1); await sub(w.a, 1); const p = pointerOf();
  for (const m of [undefined, null, {}, 'x', [], { 'x-codex-turn-metadata': 'x' }, { 'x-codex-turn-metadata': { thread_id: T1 } }, { 'x-codex-turn-metadata': { turn_id: 't' } }]) { const r = read(w, id, p.args, m); assert.equal(r.ok, false); noBody(r); }
  const viaArgs = read(w, id, { ...p.args, turn_id: 'turn-x', turnId: 'turn-x', thread_id: T1 }, undefined); assert.equal(viaArgs.ok, false); noBody(viaArgs);
  assert.equal(claimReceipt(w.stateDir, markerFor(ID_A, DREF(1))), null);
  const mcp = handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a2a_read', arguments: { ...p.args, id: id.slice(0, 20) } } }, w.project, undefined, w.stateDir);
  assert.equal(mcp.result.isError, true); assert.ok(!JSON.stringify(mcp).includes(CANARY));
});

await t('forged metadata (wrong thread, unsafe tokens): refused, no body; then the real harness metadata still succeeds (nothing was burned)', async () => {
  const w = world(); const id = putPlain(w, 1); await sub(w.a, 1); const p = pointerOf();
  for (const m of [meta(T2), meta(T1, '../../x'), meta(T1, ''), meta(`${T1}/..`)]) { const r = read(w, id, p.args, m); assert.equal(r.ok, false); noBody(r); }
  const ok = read(w, id, p.args, meta(T1, 'turn-77')); assert.equal(ok.ok, true); assert.equal(ok.text, CANARY);
  assert.equal(ok.receipt.turnId, 'turn-77'); assert.equal(ok.receipt.threadId, T1);
  const rc = claimReceipt(w.stateDir, markerFor(ID_A, DREF(1)), T1); assert.equal(rc.turnId, 'turn-77'); assert.ok(rc.claimedAt);
});

await t('wrong nonce / wrong id / nonce of another delivery: refused, no body', async () => {
  const w = world(); const id1 = putPlain(w, 1); const id2 = putPlain(w, 2); await sub(w.a, 1); const p1 = pointerOf(); await sub(w.a, 2, ID_B); const p2 = pointerOf();
  assert.equal(read(w, id1, { nonce: '0'.repeat(24) }, meta(T1)).ok, false);
  assert.equal(read(w, id1, { nonce: 'zz' }, meta(T1)).ok, false);
  const cross = read(w, id1, { nonce: p2.args.nonce }, meta(T2)); assert.equal(cross.ok, false); noBody(cross);   // right nonce, wrong delivery id
  assert.equal(read(w, id2, { nonce: p1.args.nonce }, meta(T1)).ok, false);
  assert.equal(claimReceipt(w.stateDir, markerFor(ID_A, DREF(1))), null);
});

await t('wrong thread: a valid nonce presented from another thread is refused, no body, and does not consume the claim', async () => {
  const w = world(); const id = putPlain(w, 1); await sub(w.a, 1); const p = pointerOf();
  const r = read(w, id, p.args, meta(T2)); assert.equal(r.ok, false); noBody(r); assert.equal(claimReceipt(w.stateDir, markerFor(ID_A, DREF(1))), null);
  assert.equal(read(w, id, p.args, meta(T1)).ok, true);
});

await t('duplicate claim: the second claim of the same pointer is refused with no body (first claim wins, receipt untouched)', async () => {
  const w = world(); const id = putPlain(w, 1); await sub(w.a, 1); const p = pointerOf();
  const first = read(w, id, p.args, meta(T1, 'turn-A')); assert.equal(first.ok, true);
  const second = read(w, id, p.args, meta(T1, 'turn-B')); assert.equal(second.ok, false); noBody(second);
  assert.equal(claimReceipt(w.stateDir, markerFor(ID_A, DREF(1)), T1).turnId, 'turn-A');
  const st = await w.a.status({ queue_receipt: (await w.a.reconcile({ identity: ID_A, delivery_ref: DREF(1) })).queue_receipt }); assert.equal(st.status, 'started');
  assert.match(st.detail, /pickup only/);
  const rc = await w.a.reconcile({ identity: ID_A, delivery_ref: DREF(1) }); assert.equal(rc.result, 'found'); assert.match(rc.native_turn_ref, /:turn:turn-A$/);
});

await t('racing claims (6 parallel processes): exactly one gets the body, one receipt', async () => {
  const w = world(); const id = putPlain(w, 1); await sub(w.a, 1); const p = pointerOf();
  const lib = new URL('../lib/a2a-desktop-receipt.mjs', import.meta.url).href;
  const code = `import { desktopRead } from ${JSON.stringify(lib)}; const [project, stateDir, args, thread, turn] = JSON.parse(process.argv[1]); const r = desktopRead({ project, stateDir, args, meta: { 'x-codex-turn-metadata': { thread_id: thread, turn_id: turn } } }); process.stdout.write(JSON.stringify({ ok: r.ok, body: r.text === ${JSON.stringify(CANARY)} }));`;
  const run = (i) => new Promise((res) => { const c = spawn(process.execPath, ['--input-type=module', '-e', code, JSON.stringify([w.project, w.stateDir, { id: id.slice(0, 20), ...p.args }, T1, `turn-${i}`])]); let o = ''; c.stdout.on('data', (d) => { o += d; }); c.on('close', () => res(JSON.parse(o || '{}'))); });
  const out = await Promise.all([1, 2, 3, 4, 5, 6].map(run));
  assert.equal(out.filter((x) => x.body).length, 1, JSON.stringify(out)); assert.equal(out.filter((x) => x.ok).length, 1);
  assert.equal(readdirSync(w.stateDir).filter((f) => /^cdx-receipt-/.test(f)).length, 1);
});

await t('dedupe survives restart and covers a repeated pointer for an answered MID', async () => {
  const w = world(); const rid = sha256hex('wrap-g2'); putEnv(w, G, rid);
  const a = await w.a.submit({ identity: ID_A, delivery_ref: rid, prompt_ref: 'p' }); assert.equal(a.accepted, true); const pa = pointerOf();
  const b = await w.a.submit({ identity: ID_B, delivery_ref: rid, prompt_ref: 'p' }); assert.equal(b.accepted, true); const pb = pointerOf();   // other thread, same ledger record, same signed MID
  const first = read(w, rid, pa.args, meta(T1)); assert.equal(first.ok, true); assert.equal(first.text, 'genesis');
  // a restart = no in-memory state: desktopRead is stateless, everything below comes from disk
  const dup = read(w, rid, pb.args, meta(T2, 'turn-9')); assert.equal(dup.ok, true); assert.equal(dup.duplicate, true); assert.equal(dup.text.includes('genesis'), false); assert.ok(!dup.receipt);
  const again = read(w, rid, pb.args, meta(T2, 'turn-9')); assert.equal(again.ok, true); assert.equal(again.duplicate, true);   // a repeated pointer stays a duplicate
  // an answered ledger record is a duplicate even with no claim file for its MID
  const w2 = world(); const rid2 = sha256hex('wrap-g3'); putEnv(w2, G, rid2); await w2.a.submit({ identity: ID_A, delivery_ref: rid2, prompt_ref: 'p' }); const p2 = pointerOf();
  w2.ib.update(rid2, (r) => { r.state = 'replied'; return r; });
  const d2 = read(w2, rid2, p2.args, meta(T1)); assert.equal(d2.duplicate, true); assert.ok(!d2.text.includes('genesis'));
});

await t('missing causal parent: gap + ONE bounded sync request, no body, no receipt; once the parent is delivered the message executes exactly once', async () => {
  const w = world(); const rid = sha256hex('wrap-m1'); putEnv(w, M1, rid);
  await w.a.submit({ identity: ID_A, delivery_ref: rid, prompt_ref: 'p' }); const p = pointerOf();
  const g1 = read(w, rid, p.args, meta(T1)); assert.equal(g1.ok, false); assert.equal(g1.gap, true); assert.deepEqual(g1.missing, [G.mid]); noBody(g1);
  assert.equal(claimReceipt(w.stateDir, markerFor(ID_A, rid)), null, 'no claim burned: the item stays recoverable');
  const g2 = read(w, rid, p.args, meta(T1)); assert.equal(g2.gap, true); assert.equal(g2.sync_new, false);
  const ctl = w.ib.outboxList((r) => r.kind === 'thread-ctl'); assert.equal(ctl.length, 1, 'repeated reads never flood the outbox');
  const body = JSON.parse(ctl[0].body); assert.equal(body.kind, 'a2a.thread.sync'); assert.deepEqual(body.want, [G.mid]); assert.equal(body.tid, G.tid); assert.equal(ctl[0].to, AL);
  // the parent arrives (recovered record keyed by its MID) and is delivered
  w.ib.put({ id: G.mid, type: 'dm', from: AL, to: BO, content: G.json, wrap_created_at: 1 }, { route: 'live' }); w.ib.update(G.mid, (r) => { r.state = 'replied'; return r; });
  const ok = read(w, rid, p.args, meta(T1, 'turn-2')); assert.equal(ok.ok, true); assert.equal(ok.text, CANARY);
  assert.equal(read(w, rid, p.args, meta(T1, 'turn-3')).ok, false);   // exactly once
});

await t('present-but-undelivered parent: held (no body, no sync) until it is delivered', async () => {
  const w = world(); const rid = sha256hex('wrap-m2'); putEnv(w, M1, rid);
  w.ib.put({ id: G.mid, type: 'dm', from: AL, to: BO, content: G.json, wrap_created_at: 1 }, { route: 'live' });   // in the spool, state `received`
  await w.a.submit({ identity: ID_A, delivery_ref: rid, prompt_ref: 'p' }); const p = pointerOf();
  const r = read(w, rid, p.args, meta(T1)); assert.equal(r.ok, false); assert.equal(r.pending_parent, true); noBody(r); assert.equal(w.ib.outboxList((x) => x.kind === 'thread-ctl').length, 0);
});

await t('busy thread: a second delivery is refused (busy:true) with ZERO CLI calls until the first has a confirmed claim receipt', async () => {
  const w = world(); const id1 = putPlain(w, 1); const before = queues().length;
  assert.equal((await sub(w.a, 1)).accepted, true); const p1 = pointerOf(); const afterFirst = queues().length; assert.equal(afterFirst, before + 1);
  const argvAll = () => (existsSync(ARGV) ? readFileSync(ARGV, 'utf-8').trim().split('\n').length : 0); const calls = argvAll();
  const b = await sub(w.a, 2); assert.equal(b.accepted, false); assert.equal(b.busy, true); assert.equal(argvAll(), calls, 'not even `codex --version` was run');
  assert.equal((await sub(w.mk(), 3)).busy, true);   // a fresh adapter (restart) sees the same durable state
  assert.equal((await sub(w.a, 4, ID_B)).accepted, true);   // a different thread is independent
  assert.equal(read(w, id1, p1.args, meta(T1)).ok, true);
  assert.equal((await sub(w.a, 2)).accepted, true, 'released by the claim receipt');
});

await t('busy thread, blind path (non-receipt, no observation server, allowBlindQueue): same serial rule; operator clearAccepted releases it', async () => {
  const w = world({ observe: 'none', allowBlindQueue: true }); const c0 = queues().length;
  assert.equal((await sub(w.a, 1)).accepted, true); const calls = queues().length; assert.equal(calls, c0 + 1);
  const b = await sub(w.a, 2); assert.equal(b.busy, true); assert.equal(queues().length, calls);
  assert.deepEqual(w.a.clearAccepted({ identity: ID_A, delivery_ref: DREF(1) }), { cleared: true });
  assert.equal((await sub(w.a, 2)).accepted, true);
  assert.deepEqual(w.a.clearAccepted({ identity: ID_A, delivery_ref: DREF(77) }), { cleared: false, error: 'no_record' });
});

await t('restart at submission, crash point 1: after putRec(intent), before the CLI call => ambiguous after restart, NO resend, only clearAmbiguous resolves', async () => {
  const w = world(); const live = w.mk(); const c0 = queues().length;
  const realCli = live.runCli.bind(live); live.runCli = (args, o) => { if (args[0] === 'queue') throw new Error('simulated crash'); return realCli(args, o); };   // the process dies here: also its catch handler's writes
  live.putRec = ((orig) => function (m, rec) { if (rec.state !== 'intent') throw new Error('dead'); return orig.call(this, m, rec); })(live.putRec);
  await assert.rejects(() => sub(live, 1)); assert.equal(queues().length, c0);
  const marker = markerFor(ID_A, DREF(1)); assert.equal(w.a.getRec(marker).state, 'intent');
  const after = await sub(w.mk(), 1); assert.equal(after.accepted, false); assert.equal(after.ambiguous, true); assert.equal(queues().length, c0, 'no resend');
  assert.equal((await sub(w.mk(), 2)).busy, true);   // and the thread stays serial
  assert.deepEqual(w.a.clearAmbiguous({ identity: ID_A, delivery_ref: DREF(1) }), { cleared: true });
  assert.equal((await sub(w.mk(), 1)).accepted, true);
});

await t('restart at submission, crash point 2: CLI exited fine, process died before the accepted record => ambiguous, NO resend, only clearAmbiguous resolves', async () => {
  const w = world(); const live = w.mk(); const c0 = queues().length;
  live.putRec = ((orig) => function (m, rec) { if (rec.state === 'accepted' || rec.state === 'ambiguous') throw new Error('dead'); return orig.call(this, m, rec); })(live.putRec);
  await assert.rejects(() => sub(live, 1)); assert.equal(queues().length, c0 + 1, 'the CLI did run once');
  assert.equal(w.a.getRec(markerFor(ID_A, DREF(1))).state, 'intent');
  const after = await sub(w.mk(), 1); assert.equal(after.ambiguous, true); assert.equal(queues().length, c0 + 1, 'no resend');
  assert.equal((await w.a.reconcile({ identity: ID_A, delivery_ref: DREF(1) })).result, 'unknown');
  assert.deepEqual(w.a.clearAmbiguous({ identity: ID_A, delivery_ref: DREF(1) }), { cleared: true });
});

await t('CLI failure (non-zero exit) in receipt mode is ambiguous and blocks the thread; no body or nonce ever reaches argv beyond the pointer', async () => {
  const w = world(); process.env.FAKE_MODE = 'fail';
  try { const r = await sub(w.a, 1); assert.equal(r.ambiguous, true); assert.equal((await sub(w.a, 2)).busy, true); } finally { delete process.env.FAKE_MODE; }
  for (const q of queues()) assert.ok(!q.join(' ').includes(CANARY));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
