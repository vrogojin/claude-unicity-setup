// a2a-bridge-races.test.mjs — regression tests for the bridge / session-adapter concurrency audit findings (hermetic, fake courier).
//   node test/a2a-bridge-races.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync, utimesSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir, hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { Worker, loadWakeConfig } from '../lib/a2a-worker.mjs';
import { Bridge } from '../lib/a2a-bridge.mjs';
import { BridgeStore, answerFileOf } from '../lib/a2a-bridge-lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-bridge-races-'));
const kids = []; process.on('exit', () => { for (const k of kids) { try { k.kill('SIGKILL'); } catch {} } try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const hex = (n) => createHash('sha256').update(`bridge-races|${n}`).digest('hex');
const PEER = 'a'.repeat(64); const SELF = 'b'.repeat(64);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 6).join('\n        ')}`); } }
const waitFor = async (fn, ms = 15000) => { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout'); await sleep(40); } };

const BR = join(TMP, 'bridge'); const SESS = join(TMP, 'sessions'); mkdirSync(SESS, { recursive: true }); mkdirSync(BR, { recursive: true });
const FAKE_LOG = join(TMP, 'courier.log'); const FAKE_CTL = join(TMP, 'courier-ctl.json'); const FAKE_INBOX = join(TMP, 'session-inbox.jsonl');
Object.assign(process.env, { A2A_BRIDGE_DIR: BR, A2A_SESSIONS_DIR: SESS, FAKE_LOG, FAKE_CTL, FAKE_INBOX, A2A_CLAUDE_BIN: join(HERE, 'lib/fake-courier.mjs') });
writeFileSync(join(BR, 'bridge.json'), JSON.stringify({ courier: { bin: join(HERE, 'lib/fake-courier.mjs'), timeoutSec: 10 }, backoffSec: [0.05, 0.05], maxDeliveryAttempts: 3 }));
const pointers = () => (existsSync(FAKE_INBOX) ? readFileSync(FAKE_INBOX, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const resetFakes = () => { for (const f of [FAKE_LOG, FAKE_LOG + '.n', FAKE_INBOX, FAKE_CTL]) rmSync(f, { force: true }); };
const putSession = (pid, name, sessionId = `sid-${pid}`) => writeFileSync(join(SESS, `${pid}.json`), JSON.stringify({ pid, sessionId, name, status: 'idle', cwd: '/x', kind: 'interactive' }));
const ME = process.pid; putSession(ME, 'fake-session');

let seq = 0;
function mkProject({ wake = {} } = {}) {
  const base = join(TMP, `p${++seq}`); const project = join(base, 'project'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  const selfHex = (seq.toString(16).padStart(2, '0') + SELF).slice(0, 64);
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + selfHex }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] } }));
  const env = { CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json'), TEAM_SPHERE_HELPER: join(HERE, 'lib/fake-helper.mjs'),
    FAKE_HELPER_LOG: join(base, 'sent.jsonl'), FAKE_HELPER_COUNT: join(base, 'sent.count'), FAKE_HELPER_FAIL_FIRST: '0' };
  Object.assign(process.env, env);
  const reg = (...a) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: process.env });
  reg('upsert-pending', '--pubkey', PEER, '--name', 'peer-bee', '--intro', 'hi'); reg('authorize', PEER, 'chat');
  const cfg = { version: 1, enabled: true, harness: 'session', workspace: project, session: 'a2a-test', timeoutSec: 20, sweepSec: 3600, backoffSec: [0.01], replyBackoffMs: 10, maxDispatchAttempts: 2, maxReplyAttempts: 3, bridge: { answerTimeoutSec: 20, deliveryTimeoutSec: 10 }, ...wake };
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify(cfg));
  new BridgeStore().mutateRegistry((r) => { r.sessions[selfHex] = { project, pid: ME, sessionId: `sid-${ME}`, receiverClass: 'bypass', registeredAt: new Date().toISOString() }; });
  return { base, project, selfHex, ib: new Inbox(inboxRootFor(project)), env,
    sent: () => (existsSync(env.FAKE_HELPER_LOG) ? readFileSync(env.FAKE_HELPER_LOG, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
}
function queue(P, n, text) {
  const id = hex(n + seq * 1000);
  const body = JSON.stringify({ a2a: 1, kind: 'a2a.message', id: `env-${id.slice(-8)}`, correlationId: `conv-${n}`, receipts: true, text });
  P.ib.put({ id, type: 'dm', from: PEER, to: P.selfHex, body, wrap_created_at: 1 }, { route: 'live' });
  P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, kind: 'a2a.message', skill: '', inReplyTo: '', noReply: false } });
  return id;
}
const cli = (args, { input } = {}) => spawnSync('node', [join(REPO, 'lib/a2a-session.mjs'), ...args], { input, encoding: 'utf-8', env: { ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: `/run/user/0/cc-socks/${ME}.sock` } });
function startSession({ readOnly = false } = {}) {
  let n = 0; let alive = true; const reads = [];
  (async () => { while (alive) { const ps = pointers(); while (n < ps.length) { const m = /\(id ([0-9a-f]{20}(?:\.[pb])?)\)/.exec(ps[n].message); n++; if (!m) continue; const id20 = m[1];
    (async () => { const r = cli(['read', id20]); reads.push(r); if (readOnly || r.status !== 0) return; cli(['reply', id20], { input: `ANSWER(${(r.stdout.match(/CHALLENGE:(\S+)/) || [])[1]})` }); })(); } await sleep(30); } })();
  return { stop: () => { alive = false; }, reads };
}
async function startBridge() { const b = new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false }); await b.start(); return b; }
async function startWorker(P) { const lc = loadWakeConfig(P.project); assert.ok(lc.ok); const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} }); await w.start(); return w; }
const settleAll = async (w, P, ms = 20000) => { const t0 = Date.now(); for (;;) { await w.drain(); await w.pump(); const open = P.ib.list((r) => ['queued', 'leased', 'dispatched', 'started', 'finished', 'reply_queued'].includes(r.state) && r.verdict?.wake); const pend = P.ib.outboxList((o) => ['pending', 'sending'].includes(o.state)); if (!open.length && !pend.length) return; if (Date.now() - t0 > ms) return; await sleep(50); } };
const old = (days) => new Date(Date.now() - days * 86400000).toISOString();

console.log('==============================================================');
console.log(' A2A BRIDGE RACE / CONCURRENCY REGRESSION TESTS');
console.log('==============================================================');

console.log('\n── tombstoned answer vs requeue (Fable #6) ──');
await t('requeue after a closed answer window re-points the session and is answered (was: permanently dead)', async () => {
  resetFakes(); const P = mkProject({ wake: { timeoutSec: 1, bridge: { answerTimeoutSec: 1, deliveryTimeoutSec: 10 } } }); const id = queue(P, 1, 'CHALLENGE:requeue');
  const br = await startBridge(); const s0 = startSession({ readOnly: true });
  const w = await startWorker(P); await settleAll(w, P, 8000); s0.stop(); w.stop();
  assert.equal(P.ib.get(id).state, 'unanswered_timeout'); assert.equal(pointers().length, 1);
  assert.throws(() => P.ib.rewind(id, 'queued', 'operator_requeue'), /parked/, 'a parked message is never re-armed'); P.ib.stage(id, 'ambiguous', { reason: 'test: an unprovable end (the requeue path below applies to ambiguous)' }, { force: true });
  assert.ok(JSON.parse(readFileSync(answerFileOf(P.project, id), 'utf-8')).tombstone);
  const rq = spawnSync('node', [join(REPO, 'lib/a2a-worker.mjs'), 'requeue', id, '--project', P.project], { encoding: 'utf-8', env: process.env }); assert.equal(rq.status, 0, rq.stderr);
  const s = startSession(); const w2 = await startWorker(P); await settleAll(w2, P, 20000); s.stop(); w2.stop(); br.stop();
  assert.equal(pointers().length, 2, 'a fresh pointer for the fresh cycle'); assert.equal(P.ib.get(id).state, 'replied');
  assert.equal(P.sent().filter((x) => JSON.parse(x.body).kind === 'a2a.reply').length, 1, 'exactly one reply');
});
await t('ensureDelivery: clears ONLY a tombstone; a real answer is kept and the delivery untouched (one reply per message)', () => {
  const st = new BridgeStore(); const P = mkProject(); const id = hex(11); const a = { msgId: id, pubkey: P.selfHex, project: P.project, peer: 'aaaaaaaa', kind: 'a2a.message' };
  const put = st.putDelivery(a); st.updateDelivery(put.rec.key, (r) => { r.state = 'delivered'; r.deliveredAt = new Date().toISOString(); r.attempts = 2; return r; });
  mkdirSync(dirname(answerFileOf(P.project, id)), { recursive: true });
  writeFileSync(answerFileOf(P.project, id), JSON.stringify({ text: 'real', repliedAt: 'x' }));
  const r1 = st.ensureDelivery(a); assert.equal(r1.status, 'dup'); assert.equal(r1.clearedTombstone, false); assert.equal(st.getDelivery(put.rec.key).state, 'delivered'); assert.ok(existsSync(answerFileOf(P.project, id)));
  rmSync(answerFileOf(P.project, id)); writeFileSync(answerFileOf(P.project, id), JSON.stringify({ tombstone: true, closedAt: 'x' }));
  const r2 = st.ensureDelivery(a); assert.equal(r2.status, 'restarted'); assert.equal(r2.clearedTombstone, true);
  assert.ok(!existsSync(answerFileOf(P.project, id))); const d = st.getDelivery(put.rec.key); assert.equal(d.state, 'pending'); assert.equal(d.attempts, 0);
  assert.equal(st.ensureDelivery(a).status, 'dup', 'a live window (no tombstone) is create-once: no second reset'); st.updateDelivery(put.rec.key, (r) => { r.state = 'delivered'; return r; });
});
await t('a tombstone is not an "answer": the bridge still points the session when the message is open again', async () => {
  resetFakes(); const P = mkProject(); const id = queue(P, 2, 'CHALLENGE:tomb');
  mkdirSync(dirname(answerFileOf(P.project, id)), { recursive: true }); writeFileSync(answerFileOf(P.project, id), JSON.stringify({ tombstone: true, closedAt: 'x' }));
  const st = new BridgeStore(); st.putDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: 'aaaaaaaa', kind: 'a2a.message' });
  const br = await startBridge(); try { await waitFor(() => pointers().some((x) => x.message.includes(`id ${id.slice(0, 20)}`)), 8000); } finally { br.stop(); }
});

console.log('\n── pruning vs a worker retry (Astra #21) ──');
await t('prune re-checks under the lock: a record reset after the snapshot is NOT deleted (with its prompt/answer)', () => {
  const st = new BridgeStore(); const P = mkProject(); const id = hex(21); const a = { msgId: id, pubkey: P.selfHex, project: P.project, peer: 'aaaaaaaa', kind: 'a2a.message' };
  const put = st.putDelivery(a); st.updateDelivery(put.rec.key, (r) => { r.state = 'failed'; r.createdAt = old(30); r.failedAt = old(30); r.lastError = 'x'; return r; });
  const base = join(P.project, '.claude/agent/a2a'); mkdirSync(join(base, 'session-prompts'), { recursive: true }); writeFileSync(join(base, 'session-prompts', `${id}.txt`), 'p');
  // the worker retry lands right after the pruner's snapshot read, before it takes the record lock (round 21: prune reads its snapshot itself, no listDeliveries)
  const ib = st.ib; const realLock = ib.withLock.bind(ib); let injected = false;
  ib.withLock = (name, fn, o) => { if (!injected && name.startsWith('d-')) { injected = true; st.ensureDelivery(a); } return realLock(name, fn, o); };
  assert.equal(st.prune(7), 0); const d = st.getDelivery(put.rec.key); assert.ok(d); assert.equal(d.state, 'pending'); assert.ok(existsSync(join(base, 'session-prompts', `${id}.txt`)));
});
await t('prune ages from last activity (a recently retried old record survives) and keeps records of OPEN messages', () => {
  const st = new BridgeStore(); const P = mkProject();
  const mk = (n) => { const id = hex(30 + n); const put = st.putDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: 'aaaaaaaa', kind: 'a2a.message' }); return { id, key: put.rec.key }; };
  const a = mk(1); st.updateDelivery(a.key, (r) => { r.state = 'delivered'; r.createdAt = old(30); r.deliveredAt = new Date().toISOString(); return r; });
  const b = mk(2); st.updateDelivery(b.key, (r) => { r.state = 'delivered'; r.createdAt = old(30); r.deliveredAt = old(30); return r; });
  const bid = b.id; P.ib.put({ id: bid, type: 'dm', from: PEER, to: P.selfHex, body: '{}', wrap_created_at: 1 }, { route: 'live' }); P.ib.stage(bid, 'classified'); P.ib.stage(bid, 'queued', { verdict: { wake: true } }); P.ib.stage(bid, 'dispatched');
  const c = mk(3); st.updateDelivery(c.key, (r) => { r.state = 'delivered'; r.createdAt = old(30); r.deliveredAt = old(30); return r; });
  assert.equal(st.prune(7), 1); assert.ok(st.getDelivery(a.key), 'recently active'); assert.ok(st.getDelivery(b.key), 'inbox record still open: dedup guard kept'); assert.equal(st.getDelivery(c.key), null);
  P.ib.stage(bid, 'ambiguous'); assert.equal(st.prune(7), 1); assert.equal(st.getDelivery(b.key), null, 'pruned once the inbox record is terminal');
});

console.log('\n── bridge lease / status file (Fable #10) ──');
await t('an old bridge that lost its lease does not unlink the NEW bridge\'s status file', async () => {
  const b = await startBridge(); const f = join(BR, 'bridge-status.json'); assert.ok(existsSync(f));
  const newer = { pid: process.pid + 1, token: 'other-token', hb: 1, ts: Math.floor(Date.now() / 1000), sessions: {} }; writeFileSync(f, JSON.stringify(newer));
  b.stop(); assert.ok(existsSync(f), 'foreign status kept'); assert.equal(JSON.parse(readFileSync(f, 'utf-8')).token, 'other-token');
  const b2 = await startBridge(); b2.stop(); assert.ok(!existsSync(f), 'own status removed on stop');
});
await t('an old bridge never writes status over the new one after losing the lease', async () => {
  const b = await startBridge(); const f = join(BR, 'bridge-status.json'); const lf = b.lease.file;
  writeFileSync(lf, JSON.stringify({ token: 'stolen', pid: 1, host: hostname(), holder: 'x', expires: Date.now() + 60000 })); writeFileSync(f, JSON.stringify({ pid: 1, token: 'stolen', hb: 5 }));
  b.writeStatus(); assert.equal(JSON.parse(readFileSync(f, 'utf-8')).token, 'stolen'); b.stop(); assert.equal(JSON.parse(readFileSync(f, 'utf-8')).token, 'stolen');
  rmSync(f, { force: true }); rmSync(lf, { force: true });
});
const bridgeChild = () => { const code = `import { Bridge } from ${JSON.stringify(join(REPO, 'lib/a2a-bridge.mjs'))}; import { BridgeStore } from ${JSON.stringify(join(REPO, 'lib/a2a-bridge-lib.mjs'))};
const b = new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false }); try { await b.start(); console.log('STARTED'); } catch (e) { console.log('FAILED:' + (e.code || e.message)); process.exit(0); }`;
  const c = spawn('node', ['--input-type=module', '-e', code], { env: process.env, stdio: ['ignore', 'pipe', 'inherit'] }); kids.push(c); let out = ''; c.stdout.on('data', (d) => { out += d; }); return { c, out: () => out, exited: new Promise((r) => c.on('exit', r)) }; };
await t('a second bridge next to a LIVE one (real process) is refused while the first keeps its lease', async () => {
  rmSync(join(BR, 'bridge-status.json'), { force: true });
  const k = bridgeChild(); await waitFor(() => k.out().includes('STARTED'), 10000);
  try { const b = new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false }); await assert.rejects(() => b.start(), (e) => e.code === 'ALREADY'); assert.equal(b.lease, null); b.stop(); }
  finally { k.c.kill('SIGTERM'); await k.exited; }
  await sleep(100); rmSync(join(BR, 'bridge-status.json'), { force: true }); rmSync(join(BR, 'a2a', 'leases', 'bridge.lease'), { force: true });
});
await t('wall-clock step: a REAL live bridge whose lease looks long expired is superseded, and it STOPS ITSELF (never two bridges for long, never writes over the new status)', async () => {
  rmSync(join(BR, 'bridge-status.json'), { force: true });
  const k = bridgeChild(); await waitFor(() => k.out().includes('STARTED'), 10000);
  const st = new BridgeStore(); const lf = join(st.ib.dirs.leases, 'bridge.lease'); const cur = JSON.parse(readFileSync(lf, 'utf-8')); assert.equal(cur.pid, k.c.pid);
  writeFileSync(lf, JSON.stringify({ ...cur, expires: Date.now() - 3600000 }));   // a forward clock step: the live holder's lease is far past due
  const b2 = new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false }); await b2.start();
  try {
    assert.ok(b2.lease, 'the lease was taken over'); b2.writeStatus(); const f = join(BR, 'bridge-status.json');
    const code = await Promise.race([k.exited, sleep(15000).then(() => 'timeout')]); assert.notEqual(code, 'timeout', 'the superseded bridge stopped itself at its next renewal');
    assert.equal(JSON.parse(readFileSync(f, 'utf-8')).pid, process.pid, 'status file belongs to the NEW bridge'); assert.equal(JSON.parse(readFileSync(f, 'utf-8')).token, b2.lease.token);
  } finally { b2.stop(); }
});

console.log('\n── unregister vs a running worker (Astra #9, bridge part) ──');
await t('unregister waits for the worker to exit and never rolls back while it is alive', async () => {
  resetFakes(); const P = mkProject(); const id = queue(P, 50, 'x');
  const sl = spawn('sleep', ['120']); kids.push(sl);
  const lease = join(inboxRootFor(P.project), 'leases'); mkdirSync(lease, { recursive: true });
  writeFileSync(join(lease, 'a2a-test.lease'), JSON.stringify({ token: 't', pid: sl.pid, host: hostname(), holder: 'worker', expires: Date.now() + 60000 }));
  const env = { ...process.env, A2A_UNREGISTER_WAIT_SEC: '2' };
  const r = spawnSync('node', [join(REPO, 'lib/a2a-bridge.mjs'), 'unregister', '--project', P.project], { encoding: 'utf-8', env });
  assert.equal(r.status, 3, r.stderr); assert.equal(JSON.parse(r.stdout).workerStillRunning, true); assert.equal(P.ib.get(id).state, 'queued', 'not rolled back while the worker is alive');
  sl.kill('SIGKILL'); await sleep(200);
  const r2 = spawnSync('node', [join(REPO, 'lib/a2a-bridge.mjs'), 'unregister', '--project', P.project], { encoding: 'utf-8', env });
  assert.equal(r2.status, 0, r2.stderr); assert.equal(JSON.parse(r2.stdout).rolledBackToManual, 1); assert.equal(P.ib.get(id).state, 'review');
});

console.log('\n── liveness uncertainty (Fable #10c) ──');
await t('register does not steal a registration whose session liveness is uncertain (pid invisible, metadata recent) without --takeover', () => {
  const P = mkProject(); const ghost = 999991; putSession(ghost, 'ghost-session', 'sid-ghost');
  new BridgeStore().mutateRegistry((r) => { r.sessions[P.selfHex] = { project: P.project, pid: ghost, sessionId: 'sid-ghost', receiverClass: 'bypass', registeredAt: new Date().toISOString() }; });
  const run = (...x) => spawnSync('node', [join(REPO, 'lib/a2a-bridge.mjs'), 'register', '--project', P.project, '--pid', String(ME), '--no-start', ...x], { encoding: 'utf-8', env: process.env });
  const r = run(); assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, /cannot be established/); assert.equal(new BridgeStore().entryFor(P.selfHex).pid, ghost);
  const old1 = new Date(Date.now() - 600000); utimesSync(join(SESS, `${ghost}.json`), old1, old1);   // metadata stale too → definitely gone → replaceable
  assert.equal(run().status, 0); assert.equal(new BridgeStore().entryFor(P.selfHex).pid, ME);
});

const setBind = (P, o) => writeFileSync(join(P.project, '.claude/agent/binding.json'), JSON.stringify({ id: 'c'.repeat(64), state: 'active', epoch: 1, native_ref: `sid-${ME}`, adapter: 'claude-headless', ...o }));
await t('R6-b: a revoke between the `sending` stamp and the courier launch: no pointer is sent, the attempt is given back', async () => {
  resetFakes(); const P = mkProject(); setBind(P, {}); const st = new BridgeStore(); const id = hex(901);
  const put = st.putDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: 'aaaaaaaa', kind: 'a2a.message' });
  const b = new Bridge({ store: st, log: () => {}, supervise: false }); const orig = st.casDelivery.bind(st); let flipped = false;
  st.casDelivery = (k, ex, fn) => { const r = orig(k, ex, fn); if (!flipped && st.getDelivery(k)?.state === 'sending') { flipped = true; setBind(P, { state: 'revoked', epoch: 2 }); } return r; };   // the revoke lands in the gap after the stamp
  await b.deliver(st.getDelivery(put.rec.key)); st.casDelivery = orig;
  assert.ok(flipped, 'revoke injected after the sending stamp'); assert.equal(pointers().length, 0, 'the courier was never launched');
  const d = st.getDelivery(put.rec.key); assert.equal(d.state, 'pending'); assert.equal(d.attempts, 0, 'the counted attempt was given back'); assert.match(String(d.waitingFor), /binding_revoked/);
});
await t('R6-b: a crash AFTER the `sending` stamp (before the re-check) does not keep the counted attempt once recovery runs under a non-active binding', async () => {
  resetFakes(); const P = mkProject(); setBind(P, { state: 'revoked', epoch: 2 }); const st = new BridgeStore(); const id = hex(902);
  const put = st.putDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: 'aaaaaaaa', kind: 'a2a.message' });
  st.updateDelivery(put.rec.key, (r) => { r.state = 'sending'; r.attempts = 1; r.sendingAt = new Date(Date.now() - 100000).toISOString(); return r; });   // what the crashed bridge left
  const b = await startBridge(); b.kick(); await sleep(100); b.stop();
  const d = st.getDelivery(put.rec.key); assert.equal(d.state, 'pending'); assert.equal(d.attempts, 0, 'attempt returned by the recovery'); assert.ok(d.events.some((e) => e.stage === 'recovered_from_sending' && e.attemptReturned)); assert.equal(pointers().length, 0);
  // control: an ACTIVE binding keeps the count (the pointer may have gone out)
  const P2 = mkProject(); setBind(P2, {}); const id2 = hex(903); const put2 = st.putDelivery({ msgId: id2, pubkey: P2.selfHex, project: P2.project, peer: 'aaaaaaaa', kind: 'a2a.message' });
  st.updateDelivery(put2.rec.key, (r) => { r.state = 'sending'; r.attempts = 1; r.sendingAt = new Date(Date.now() - 100000).toISOString(); return r; });
  const b2 = await startBridge(); b2.kick(); await waitFor(() => { const r = st.getDelivery(put2.rec.key); return r && r.state !== 'sending' && (r.state !== 'pending' || r.events.some((e) => e.stage === 'recovered_from_sending')) && !b2.active; }, 15000); b2.stop();   // let the in-flight courier finish: stop() does not cancel it, and a late pointer would leak into the next test
  assert.ok(st.getDelivery(put2.rec.key).attempts >= 1, 'an active binding keeps the counted attempt');
});

await t('R8-7: a CORRUPT binding is labelled binding_corrupt (never binding_undefined) and gives the counted attempt back like any non-active binding', async () => {
  resetFakes(); const P = mkProject(); setBind(P, {}); writeFileSync(join(P.project, '.claude/agent/binding.json'), '{"id":"not a binding"');   // exists but unparseable -> corrupt (fail closed)
  const st = new BridgeStore(); const put = st.putDelivery({ msgId: hex(904), pubkey: P.selfHex, project: P.project, peer: 'aaaaaaaa', kind: 'a2a.message' });
  st.updateDelivery(put.rec.key, (r) => { r.state = 'sending'; r.attempts = 1; r.sendingAt = new Date(Date.now() - 100000).toISOString(); return r; });
  const b = await startBridge(); b.kick(); await sleep(100); b.stop();
  const d = st.getDelivery(put.rec.key); assert.equal(d.state, 'pending'); assert.equal(d.attempts, 0, 'given back'); assert.equal(d.waitingFor, 'binding_corrupt'); assert.equal(pointers().filter((x) => x.message.includes(hex(904).slice(0, 20))).length, 0, 'nothing sent for the corrupt binding');
  assert.ok(d.events.some((e) => e.stage === 'recovered_from_sending' && e.attemptReturned && e.binding === 'corrupt'));
});

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED'); process.exit(failed ? 1 : 0);
