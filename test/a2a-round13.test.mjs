// a2a-round13.test.mjs — regression tests for review round 12 findings (hermetic; fake courier, no relay, no model).
//   node test/a2a-round13.test.mjs
// (round 16: the answer-request queue of finding 1 and the busy/.closing cases were DELETED with the queue; the lock-free reply is tested in a2a-round17.test.mjs)
// 1 (blocker) the reply CLI needs the bridge's d-<key> lock under ~/.local/state, which a SANDBOXED session cannot create: it must queue an answer-request inside the
//   project and let the worker (unsandboxed) promote it with full revalidation;  2 CLI lock timeout = BUSY (exit 5), not a stack trace; the worker's guard must not take
//   the lease lock while it holds d + answer lock;  3 resume with the REMAINING window budget; `read` note for a stale tombstone;  4 a close that cannot lock leaves durable
//   evidence, and the publish rule also checks the inbox state;  5 a transient persistence failure while resuming keeps the fence and retries;  6 main-era records get an `inc`.
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round13-'));
const BR = join(TMP, 'bridge'); const SESS = join(TMP, 'sessions'); mkdirSync(SESS, { recursive: true }); mkdirSync(BR, { recursive: true });
process.on('exit', () => { try { chmodSync(join(BR, 'state', 'locks'), 0o700); } catch {} try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const FAKE_LOG = join(TMP, 'courier.log'); const FAKE_CTL = join(TMP, 'courier-ctl.json'); const FAKE_INBOX = join(TMP, 'session-inbox.jsonl');
Object.assign(process.env, { A2A_BRIDGE_DIR: BR, A2A_SESSIONS_DIR: SESS, FAKE_LOG, FAKE_CTL, FAKE_INBOX, A2A_CLAUDE_BIN: join(HERE, 'lib/fake-courier.mjs') });
writeFileSync(join(BR, 'bridge.json'), JSON.stringify({ courier: { bin: join(HERE, 'lib/fake-courier.mjs'), timeoutSec: 10 }, backoffSec: [0.05, 0.05], maxDeliveryAttempts: 3, readGraceSec: 1 }));
const { Bridge } = await import('../lib/a2a-bridge.mjs');
const BL = await import('../lib/a2a-bridge-lib.mjs');
const { BridgeStore, answerFileOf, restartCycle } = BL;
const { SessionAdapter } = await import('../lib/a2a-adapters/session.mjs');
const { Worker, loadWakeConfig } = await import('../lib/a2a-worker.mjs');
const { Inbox, inboxRootFor } = await import('../lib/a2a-inbox.mjs');

let failed = 0, passed = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 15000) => { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout'); await sleep(40); } };
const hex = (n) => createHash('sha256').update(`round13|${n}`).digest('hex');
const ME = process.pid; const PEER = 'a'.repeat(64); const SELF = 'b'.repeat(64); const BID = 'c'.repeat(64);
const putSession = (sessionId) => writeFileSync(join(SESS, `${ME}.json`), JSON.stringify({ pid: ME, sessionId, name: 'fake-session', status: 'idle', cwd: '/x', kind: 'interactive' }));
const reset = () => { for (const f of [FAKE_LOG, FAKE_LOG + '.n', FAKE_INBOX, FAKE_CTL]) rmSync(f, { force: true }); };
const pointers = () => (existsSync(FAKE_INBOX) ? readFileSync(FAKE_INBOX, 'utf-8').trim().split('\n').filter(Boolean).length : 0);
let seq = 0; const iso = () => new Date().toISOString();
const setBinding = (proj, b) => { let id = BID; try { id = JSON.parse(readFileSync(join(proj, '.claude/agent/identity.json'), 'utf-8')).public_key.slice(2); } catch {} writeFileSync(join(proj, '.claude/agent/binding.json'), JSON.stringify({ id, state: 'active', epoch: 1, native_ref: 'sid-A', adapter: 'claude-headless', ...b })); };
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

function mkWorkerProject({ binding = true, receiverClass = 'bypass', answerTimeoutSec = 2, closeLockMs } = {}) {
  const base = join(TMP, `w${++seq}`); const project = join(base, 'project'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  const selfHex = (seq.toString(16).padStart(2, '0') + SELF).slice(0, 64);
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + selfHex }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] } }));
  const env = { CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json'), TEAM_SPHERE_HELPER: join(HERE, 'lib/fake-helper.mjs'),
    FAKE_HELPER_LOG: join(base, 'sent.jsonl'), FAKE_HELPER_COUNT: join(base, 'sent.count'), FAKE_HELPER_FAIL_FIRST: '0' };
  Object.assign(process.env, env);
  const reg = (...a) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: process.env });
  reg('upsert-pending', '--pubkey', PEER, '--name', 'peer-bee', '--intro', 'hi'); reg('authorize', PEER, 'chat');
  const cfg = { version: 1, enabled: true, harness: 'session', workspace: project, session: 'a2a-test', timeoutSec: 20, sweepSec: 3600, backoffSec: [0.01], replyBackoffMs: 10, maxDispatchAttempts: 3, maxReplyAttempts: 3, bridge: { answerTimeoutSec, deliveryTimeoutSec: 10, ...(closeLockMs ? { closeLockMs } : {}) } };
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify(cfg));
  if (binding) setBinding(project, { native_ref: `sid-${ME}` });
  putSession(`sid-${ME}`);
  new BridgeStore().mutateRegistry((r) => { r.sessions[selfHex] = { project, pid: ME, sessionId: `sid-${ME}`, receiverClass, registeredAt: iso() }; });
  return { base, project, selfHex, ib: new Inbox(inboxRootFor(project)) };
}
function queueMsg(P, n, text = 'CHALLENGE:x please answer') {
  const id = hex(n + seq * 1000); const kind = 'a2a.message';
  const body = JSON.stringify({ a2a: 1, kind, id: `env-${id.slice(-8)}`, correlationId: `conv-${n}`, receipts: true, text });
  P.ib.put({ id, type: 'dm', from: PEER, to: P.selfHex, body, wrap_created_at: 1 }, { route: 'live' });
  P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, kind, skill: '', inReplyTo: '', noReply: false } });
  return id;
}
async function startBridge() { const b = new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false }); await b.start(); return b; }
async function startWorker(P) { const lc = loadWakeConfig(P.project); assert.ok(lc.ok, `config: ${lc.errors}`); const w = new Worker({ project: P.project, cfg: lc.cfg, log: process.env.W_DEBUG ? (m) => console.error('  [worker]', m) : () => {} }); await w.start(); return w; }
const stateOf = (P, id) => P.ib.get(id)?.state;
const cli = (args, input, env = {}) => spawnSync('node', [join(REPO, 'lib/a2a-session.mjs'), ...args], { input, encoding: 'utf-8', env: { ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: `/run/user/0/cc-socks/${ME}.sock`, ...env } });
const refOf = () => { const m = /\(id ([0-9a-f]{20}(?:\.[pb])?)\)/.exec(JSON.parse(readFileSync(FAKE_INBOX, 'utf-8').trim().split('\n').pop()).message); assert.ok(m, 'pointer text'); return m[1]; };
const adapterFor = (P, cfg = {}) => new SessionAdapter(cfg, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: inboxRootFor(P.project), lib: join(REPO, 'lib') });
// a delivered record for a message of a worker project (no bridge / worker running): prompt + delivery created by the adapter's own step
function deliverManually(P, id, over = {}) {
  const st = new BridgeStore(); const put = st.ensureDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: 'cc', kind: 'a2a.message', prompt: 'peer text' });
  st.updateDelivery(put.rec.key, (r) => { r.state = 'delivered'; r.attempts = 1; r.owner = `sid-${ME}`; r.sessionId = `sid-${ME}`; r.deliveredAt = iso(); Object.assign(r, over); return r; });
  return { st, key: put.rec.key };
}
const holdLock = (name, ms) => {   // another PROCESS holds a bridge lock (blocking the event loop of the child only)
  const ready = join(TMP, `held-${++seq}`);
  const code = `import { Inbox } from ${JSON.stringify(join(REPO, 'lib/a2a-inbox.mjs'))}; import { writeFileSync } from 'node:fs'; const ib = new Inbox(${JSON.stringify(join(BR, 'state'))}); ib.withLock(${JSON.stringify(name)}, () => { writeFileSync(${JSON.stringify(ready)}, '1'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms}); }, { timeoutMs: 20000 });`;
  const child = spawn('node', ['--input-type=module', '-e', code], { stdio: 'ignore', env: process.env });
  return { child, ready, async up() { await waitFor(() => existsSync(ready), 10000); return this; }, async release() { child.kill(); await sleep(250); rmSync(join(BR, 'state', 'locks', `${name}.lock`), { recursive: true, force: true }); } };   // (a killed holder leaves its lock dir: removed here)
};

console.log('== 1. sandboxed reply: no write outside the project (round 16: the queue is deleted; the CLI is lock-free, see test/a2a-round17.test.mjs) ==');
await t('R13-1: the CLI itself never writes under the bridge dir (read-only paths work with a read-only store: no mkdir, no Inbox)', () => {
  const ro = join(TMP, 'ro-bridge'); mkdirSync(join(ro, 'deliveries'), { recursive: true }); writeFileSync(join(ro, 'registry.json'), JSON.stringify({ version: 1, sessions: {} }));
  if (!IS_ROOT) chmodSync(ro, 0o500);
  try { const st = new BridgeStore(ro); assert.deepEqual(st.registry().sessions, {}); assert.equal(st.getDelivery('a'.repeat(64) + '.' + 'b'.repeat(16)), null); assert.equal(existsSync(join(ro, 'state')), false, 'no lock/lease tree was created by a read'); }
  finally { if (!IS_ROOT) chmodSync(ro, 0o700); }
});
console.log('== 2. the guard does not take the lease lock inside d + answer lock ==');
await t('R13-2: ensureDelivery\'s in-lock guard is told it is in-lock (the worker must not take the lease lock there), and the worker does not renew the lease while holding d/answer locks', async () => {
  reset(); const P = mkWorkerProject({ binding: true, answerTimeoutSec: 6 }); const id = queueMsg(P, 21); const bridge = await startBridge(); const w = await startWorker(P);
  const seen = []; const real = w.ib.renewLease.bind(w.ib);
  w.ib.renewLease = (...a) => { const locksNow = existsSync(join(BR, 'state', 'locks')) ? readdirSync(join(BR, 'state', 'locks')).filter((n) => n.startsWith('d-') && n.endsWith('.lock')) : []; if (locksNow.length) seen.push(locksNow[0]); return real(...a); };
  try { await w.drain(); await waitFor(() => pointers() >= 1, 12000); assert.deepEqual(seen, [], 'no lease renewal while a d-<key> lock was held'); }
  finally { w.stop(); bridge.stop(); }
  const args = []; const P2 = mkWorkerProject({ binding: true }); const id2 = queueMsg(P2, 22);
  new BridgeStore().ensureDelivery({ msgId: id2, pubkey: P2.selfHex, project: P2.project, peer: 'cc', kind: 'a2a.message', prompt: 'x', guard: (o) => { args.push(o); return true; } });
  assert.ok(args.length >= 2 && args.every((o) => o && o.inLock === true), `guard(inLock) in both in-lock evaluations: ${JSON.stringify(args)}`);
});

console.log('== 3. resume with the REMAINING window budget; read note for a stale tombstone ==');
await t('R13-3: onWaitError\'s pending branch resumes with what is LEFT of the window, not a fresh one', async () => {
  reset(); const P = mkWorkerProject({ binding: true, answerTimeoutSec: 6 }); const id = queueMsg(P, 30); const bridge = await startBridge(); const w = await startWorker(P);
  const calls = []; const orig = w.watchAnswer.bind(w); w.watchAnswer = (i, ms, d) => { calls.push(ms); return orig(i, ms, d); };
  try {
    await w.drain(); await waitFor(() => ['started', 'dispatched'].includes(stateOf(P, id)) && calls.length >= 1, 12000); const first = calls[0]; await sleep(2500);
    await w.onWaitError(id, Object.assign(new Error('delivery_superseded'), { code: 'E_FENCE', kind: 'delivery' }));
    assert.ok(calls.length >= 2, 'the wait was resumed'); assert.ok(calls[1] <= first - 2000, `resumed with the remaining budget (${calls[1]}ms of ${first}ms), not a fresh window`);
  } finally { w.stop(); bridge.stop(); }
});
await t('R13-3: `read` does not claim "window ended" for a STALE tombstone (older cycle)', async () => {
  reset(); const P = mkWorkerProject({ binding: true }); const id = queueMsg(P, 31); const { st, key } = deliverManually(P, id); const rec = st.getDelivery(key);
  mkdirSync(dirname(answerFileOf(P.project, id)), { recursive: true });
  writeFileSync(answerFileOf(P.project, id), JSON.stringify({ tombstone: true, closedAt: iso(), inc: rec.inc, gen: rec.gen - 1 }));   // stamped with an OLDER generation
  const r = cli(['read', id.slice(0, 20)]); assert.equal(r.status, 0, r.stderr); assert.doesNotMatch(r.stderr, /window for this message has ended/);
  writeFileSync(answerFileOf(P.project, id), JSON.stringify({ tombstone: true, closedAt: iso(), inc: rec.inc, gen: rec.gen }));          // the CURRENT cycle's tombstone does end it
  assert.match(cli(['read', id.slice(0, 20)]).stderr, /window for this message has ended/);
});

console.log('== 4. the publish rule also checks the inbox ==');
await t('R13-4: a reply CLI blocked on stdin when the worker marks the inbox ambiguous is refused (the inbox state is part of the publish rule, judged on the fresh snapshot)', async () => {
  reset(); const P = mkWorkerProject({ binding: true }); const id = queueMsg(P, 41); deliverManually(P, id); P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started');
  const child = spawn('node', [join(REPO, 'lib/a2a-session.mjs'), 'reply', id.slice(0, 20)], { env: { ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: `/run/user/0/cc-socks/${ME}.sock` }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = ''; let err = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { err += d; });
  const exit = new Promise((r) => child.on('exit', (c) => r(c)));
  await sleep(700);                                                   // the CLI has passed its initial checks and is reading stdin
  P.ib.stage(id, 'ambiguous', { reason: 'timeout:no answer' });         // the worker gave up on the window meanwhile
  child.stdin.end('late-answer'); const code = await exit;
  assert.notEqual(code, 0, `must not ack: ${out}`); assert.doesNotMatch(out, /"ok":true/); assert.equal(existsSync(answerFileOf(P.project, id)), false);
});

console.log('== 5. a transient persistence failure while resuming keeps the fence and retries ==');
await t('R13-5: finished-stage write fails twice during a supersession resume: the message still ends finished (never stranded `started`)', async () => {
  reset(); const P = mkWorkerProject({ binding: true, answerTimeoutSec: 20 }); const id = queueMsg(P, 50); const bridge = await startBridge(); const w = await startWorker(P); w.resumeRetryBaseMs = 20;
  try {
    await w.drain(); await waitFor(() => ['started', 'dispatched'].includes(stateOf(P, id)) && w.fences.has(id), 12000);
    w.adapter.reconcile = async () => ({ found: true, completed: true, text: 'RECOVERED' });
    const real = w.ib.stage.bind(w.ib); let fails = 2; w.ib.stage = (i, st, ...r) => { if (i === id && st === 'finished' && fails-- > 0) throw new Error('EIO: simulated'); return real(i, st, ...r); };
    const handed = await w.onWaitError(id, Object.assign(new Error('delivery_superseded'), { code: 'E_FENCE', kind: 'delivery' }));
    assert.equal(handed, true, 'a retry now owns the fence'); assert.ok(w.fences.has(id), 'the fence is kept');
    await waitFor(() => ['finished', 'reply_queued', 'replied'].includes(stateOf(P, id)), 12000);
  } finally { w.stop(); bridge.stop(); }
});
await t('R13-5: persistent failure ends in an explicit `ambiguous` with a reason (bounded), not a silent drop', async () => {
  reset(); const P = mkWorkerProject({ binding: true, answerTimeoutSec: 20 }); const id = queueMsg(P, 51); const bridge = await startBridge(); const w = await startWorker(P); w.resumeRetryBaseMs = 5;
  try {
    await w.drain(); await waitFor(() => ['started', 'dispatched'].includes(stateOf(P, id)) && w.fences.has(id), 12000);
    w.adapter.reconcile = async () => ({ found: true, completed: true, text: 'X' });
    const real = w.ib.stage.bind(w.ib); w.ib.stage = (i, st, ...r) => { if (i === id && st === 'finished') throw new Error('EIO: simulated'); return real(i, st, ...r); };
    await w.onWaitError(id, Object.assign(new Error('delivery_superseded'), { code: 'E_FENCE', kind: 'delivery' }));
    await waitFor(() => stateOf(P, id) === 'ambiguous', 20000); assert.match(JSON.stringify(P.ib.get(id).events.filter((e) => e.stage === 'ambiguous')), /resume_persist_failed/);
  } finally { w.stop(); bridge.stop(); }
});

console.log('== 6. a main-era record gets an `inc` at its first restart / transition ==');
await t('R13-6: restartCycle initializes `inc`; later windows are stamped and an interrupted restart is healed (verdict: resume, not "closed")', async () => {
  reset(); const P = mkWorkerProject({ binding: true }); const ad = adapterFor(P); const st = new BridgeStore(); const id = queueMsg(P, 60); const af = answerFileOf(P.project, id);
  const key = st.keyFor(id, P.selfHex); writeFileSync(st.dpath(key), JSON.stringify({ key, msgId: id, pubkey: P.selfHex, project: P.project, peer8: 'aaaaaaaa', kind: 'a2a.message', state: 'delivered', attempts: 1, sessionId: `sid-${ME}`, deliveredAt: iso(), nextAttemptAt: 0, createdAt: iso(), events: [{ t: iso(), stage: 'pending' }] }));
  writeFileSync(af, JSON.stringify({ tombstone: true, closedAt: iso() }));   // main-era: unstamped tombstone
  const put = st.ensureDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: 'cc', kind: 'a2a.message' }); assert.equal(put.status, 'restarted');
  assert.equal(typeof put.rec.inc, 'string', 'the restarted main-era record has an incarnation id');
  st.updateDelivery(key, (r) => { r.state = 'delivered'; r.owner = `sid-${ME}`; return r; });
  assert.equal(st.closeWindow({ msgId: id, pubkey: P.selfHex, project: P.project, cycle: BL.fenceOf(st.getDelivery(key)), isClosed: () => false }), true);
  assert.equal(JSON.parse(readFileSync(af, 'utf-8')).inc, st.getDelivery(key).inc, 'the new tombstone is stamped');
  st.updateDelivery(key, (r) => restartCycle(r, 'restarted_after_closed_window', `sid-${ME}`));   // interrupted restart: record durable, stamped tombstone still there
  assert.deepEqual(ad.reconcile({ msgId: id }), { found: false, verified: true }, 'healed: the old cycle\'s tombstone is stale');
});
await t('R13-6: the bridge\'s first transition (casDelivery) of a main-era record also stamps `inc`', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const id = queueMsg(P, 61); const key = st.keyFor(id, P.selfHex);
  writeFileSync(st.dpath(key), JSON.stringify({ key, msgId: id, pubkey: P.selfHex, project: P.project, kind: 'a2a.message', state: 'pending', attempts: 0, nextAttemptAt: 0, createdAt: iso(), events: [] }));
  st.casDelivery(key, () => true, (r) => { r.state = 'sending'; return r; }); assert.equal(typeof st.getDelivery(key).inc, 'string');
});

console.log('== 7. siblings: what the sandboxed CLI may touch; the documented lock claims match the code ==');
await t('R13-S1: lib/a2a-session.mjs mutates nothing itself: no direct write/lock/registry/delivery-record primitive (publish goes through the lock-free publishSessionAnswer)', () => {
  const src = readFileSync(join(REPO, 'lib/a2a-session.mjs'), 'utf-8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.doesNotMatch(src, /\b(writeFileSync|mkdirSync|renameSync|unlinkSync|withLock|withBoth|healWindow|closeWindow|mutateRegistry|updateDelivery|casDelivery|putDelivery|ensureDelivery)\s*\(/);
});
await t('R13-S2: the only mutators of a delivery record are casDelivery (d only) and the d-then-answer-lock paths; docs name the exceptions', () => {
  const doc = readFileSync(join(REPO, 'docs/a2a-bridge.md'), 'utf-8') + readFileSync(join(REPO, 'docs/a2a-identity-model.md'), 'utf-8');
  assert.match(doc, /casDelivery`? takes `d-<key>` only/i); assert.match(doc, /monitor[^\n]*(hold no lock|take NO lock|holds neither)/i);
  assert.match(doc, /sandbox/i); assert.match(doc, /Review round 16 \(simplification\)/);
});

console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
