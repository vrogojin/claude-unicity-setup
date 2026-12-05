import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync, chmodSync } from 'node:fs';
import { statSync, utimesSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round16-'));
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
const hex = (n) => createHash('sha256').update(`round16|${n}`).digest('hex');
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
const cli = (args, input, env = {}) => spawnSync('node', [...(env.A2A_TEST_BRIDGE_LOCK_DENY === '1' ? ['--import', join(HERE, 'lib/lock-deny-preload.mjs')] : []), join(REPO, 'lib/a2a-session.mjs'), ...args], { input, encoding: 'utf-8', env: { ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: `/run/user/0/cc-socks/${ME}.sock`, ...env } });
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

const HOLD = (name, ms) => holdLock(name, ms);
// A delivered message + a request observed against its current state. `mut` may change the request body before it is written.
function setup(P, n, { text = 'ans', content, observedOver = {}, raw } = {}) {
  const id = queueMsg(P, 1400 + n); const { st, key } = deliverManually(P, id); P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started'); const rec = st.getDelivery(key);
  const observed = { owner: `sid-${ME}`, epoch: 1, fence: BL.fenceOf(rec), reg: { pid: ME, sessionId: `sid-${ME}` }, ...observedOver };
  const c = content ?? JSON.stringify({ text, repliedAt: iso(), readAt: null, via: 'reply', owner: `sid-${ME}`, epoch: 1 });
  const body = { v: 1, msgId: id, pubkey: P.selfHex, content: c, hash: createHash('sha256').update(c).digest('hex'), observed, via: 'reply', createdAt: iso() };
  mkdirSync(BL.requestsDirOf(P.project), { recursive: true });
  const rf = BL.requestFileOf(P.project, id); if (raw === undefined) writeFileSync(rf, JSON.stringify(body)); else if (raw !== null) writeFileSync(rf, raw);
  return { id, st, key, rec, observed, body, rf, c };
}
import { unlinkSync } from 'node:fs';
const rejectedNames = (P, id) => { try { return readdirSync(BL.rejectedDirOf(P.project)).filter((n) => !id || n.startsWith(id)); } catch { return []; } };
const READY = (P, n) => { const id = queueMsg(P, n); const { st, key } = deliverManually(P, id); P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started'); return { id, st, key }; };
const writePrompt = (P, id) => { mkdirSync(join(inboxRootFor(P.project), 'session-prompts'), { recursive: true }); writeFileSync(join(inboxRootFor(P.project), 'session-prompts', `${id}.txt`), 'peer text'); };
import { linkSync } from 'node:fs';
const sha = (x) => createHash('sha256').update(x).digest('hex');
const oldClaim = (P, id, hexs = 'abcdef') => join(BL.requestsDirOf(P.project), `.claim.${id}.${Date.now() - 600000}.${hexs}`);
const trashLeft = (P) => { try { return readdirSync(join(BL.requestsDirOf(P.project), '.trash')).length; } catch { return 0; } };

console.log('== 1. EEXIST never claims durability (I3) ==');
await t('R16-1: the exact two-pass scenario - archive linked, directory fsync fails, request restored; the SECOND pass (archive exists) must not delete the request', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const s = setup(P, 1600, { raw: 'garbage-not-json' });
  const old = BL._setDirSyncForTest(() => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); });
  try {
    for (let pass = 1; pass <= 2; pass++) { const r = st.promoteAnswerRequest({ msgId: s.id, pubkey: P.selfHex, project: P.project }); assert.notEqual(r.status, 'rejected', `pass ${pass}: ${JSON.stringify(r)}`); assert.equal(readFileSync(s.rf, 'utf-8'), 'garbage-not-json', `pass ${pass}: the request is still there`); }
    assert.equal(rejectedNames(P, s.id).length, 1, 'the archive exists (linked by pass 1)');
  } finally { BL._setDirSyncForTest(old); }
  const r = st.promoteAnswerRequest({ msgId: s.id, pubkey: P.selfHex, project: P.project }); assert.equal(r.status, 'rejected', JSON.stringify(r)); assert.equal(existsSync(s.rf), false);
});
await t('R16-1: createOnceFileEx on an EXISTING name reports durable only after fsyncing it (durable:false when the fsync fails)', () => {
  reset(); const f = join(TMP, `eexist-${++seq}.json`); assert.equal(BL.createOnceFileEx(f, 'x').created, true);
  assert.deepEqual(BL.createOnceFileEx(f, 'y'), { created: false, durable: true });
  const old = BL._setDirSyncForTest(() => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); });
  try { const r = BL.createOnceFileEx(f, 'y'); assert.equal(r.created, false); assert.equal(r.durable, false); } finally { BL._setDirSyncForTest(old); }
});

console.log('== 2. a claim sharing the request inode is the SAME request (not a duplicate) ==');
await t('R16-2: request path and claim are one inode (crash between link and unlink): the claim is removed, nothing is archived as displaced_duplicate', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const s = setup(P, 1610); const claim = oldClaim(P, s.id);
  linkSync(s.rf, claim);
  const r = BL._requestInternals.settleDisplaced(claim, s.rf, P.project, s.id);
  assert.equal(existsSync(claim), false, 'claim removed'); assert.ok(existsSync(s.rf), 'the live request is untouched'); assert.deepEqual(rejectedNames(P, s.id), [], `no rejection archive (got ${r})`);
  const rd = BL.readBounded(s.rf, BL.MAX_REQUEST_BYTES); assert.equal(rd.kind, 'ok');
});
await t('R16-2: restoreNoReplace does not swallow an unlink error and fsyncs the directory', () => {
  const src = readFileSync(join(REPO, 'lib/a2a-bridge-lib.mjs'), 'utf-8'); const f = src.slice(src.indexOf('function restoreNoReplace'), src.indexOf('// I4 - THE ONE PLACE'));
  assert.doesNotMatch(f, /try \{ unlinkSync\(claim\); \} catch/); assert.match(f, /fsyncDirSafe\(dir\)/);
});

console.log('== 3. claim recovery reconciles publication first (I4, one function) ==');
await t('R16-3: a published request whose claim is recovered while another request B fills the path is NOT archived as displaced_duplicate', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const ad = adapterFor(P); const s = setup(P, 1620);
  assert.equal(st.publishAnswer({ msgId: s.id, pubkey: P.selfHex, project: P.project, content: s.c, check: () => true }).result, true);   // A's exact answer exists (maybe relayed)
  const rawA = readFileSync(s.rf, 'utf-8'); const claim = oldClaim(P, s.id); writeFileSync(claim, rawA); unlinkSync(s.rf);   // finalization renamed A to a claim and crashed
  writeFileSync(s.rf, 'B-garbage');                                                                                           // a concurrent CLI filled the vacant path
  ad.sweepRequests();
  assert.equal(existsSync(claim), false, 'claim settled'); assert.ok(!rejectedNames(P, s.id).includes(`${s.id}.${sha(rawA).slice(0, 16)}.json`), `A was archived as rejected: ${rejectedNames(P, s.id)}`);
});
await t('R16-3: recordRejection is the only archiver of a request', () => {
  const src = readFileSync(join(REPO, 'lib/a2a-bridge-lib.mjs'), 'utf-8');
  assert.equal((src.match(/archiveRequest\(/g) || []).length, 2, 'definition + the single call inside recordRejection');
});

console.log('== 4. directories are trashed, never recursed into or archived (I6) ==');
await t('R16-4: a directory with 300 children at the request path is rejected at once (no collect-all failure) and drained incrementally', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const ad = adapterFor(P); const id = queueMsg(P, 1630); deliverManually(P, id); mkdirSync(BL.requestsDirOf(P.project), { recursive: true });
  const rf = BL.requestFileOf(P.project, id); mkdirSync(rf); for (let i = 0; i < 300; i++) writeFileSync(join(rf, `c${i}`), 'x');
  const r = st.promoteAnswerRequest({ msgId: id, pubkey: P.selfHex, project: P.project }); assert.equal(r.status, 'rejected', JSON.stringify(r)); assert.equal(existsSync(rf), false);
  for (let i = 0; i < 20 && trashLeft(P); i++) ad.sweepRequests(); assert.equal(trashLeft(P), 0, 'trash drained');
  for (const n of readdirSync(BL.rejectedDirOf(P.project))) assert.ok(statSync(join(BL.rejectedDirOf(P.project), n)).isFile());
});
await t('R16-4: a 60-level deep tree is removed (flattened by the drain), progress every pass', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const ad = adapterFor(P); const id = queueMsg(P, 1631); deliverManually(P, id); mkdirSync(BL.requestsDirOf(P.project), { recursive: true });
  const rf = BL.requestFileOf(P.project, id); const deep = Array(60).fill('d'); mkdirSync(join(rf, ...deep), { recursive: true }); writeFileSync(join(rf, ...deep, 'leaf'), 'x');
  assert.equal(st.promoteAnswerRequest({ msgId: id, pubkey: P.selfHex, project: P.project }).status, 'rejected');
  for (let i = 0; i < 30 && trashLeft(P); i++) ad.sweepRequests(); assert.equal(trashLeft(P), 0);
});
await t('R16-4: one drain pass is bounded (<= 64 removals) and makes progress', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const rd = BL.requestsDirOf(P.project); const t1 = join(rd, '.trash', 'x'); mkdirSync(t1, { recursive: true }); for (let i = 0; i < 500; i++) writeFileSync(join(t1, `f${i}`), 'x');
  const n1 = BL.drainTrash(rd); assert.ok(n1 > 0 && n1 <= 64, `removed ${n1}`); let k = 0; while (existsSync(t1) && k++ < 40) BL.drainTrash(rd); assert.equal(existsSync(t1), false);
});
await t('R16-4: boundRejected counts a non-regular entry as the whole byte budget (cannot hide usage) and removes it', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const dir = BL.rejectedDirOf(P.project); mkdirSync(dir, { recursive: true }); const d = join(dir, 'planted'); mkdirSync(d); writeFileSync(join(d, 'f'), 'x');
  const past = new Date(Date.now() - 1e7); utimesSync(d, past, past); writeFileSync(join(dir, `${hex(7)}.json`), '{}');
  BL.boundRejected(dir); assert.equal(existsSync(d), false, 'the planted directory was removed'); assert.ok(existsSync(join(dir, `${hex(7)}.json`)), 'the small regular file stays');
});
await t('R16-4: an expired deadline stops boundRejected before it removes anything (one deadline object, checked inside loops) [new API]', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const dir = BL.rejectedDirOf(P.project); mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 110; i++) writeFileSync(join(dir, `${hex(20 + i)}.json`), '{}');
  assert.equal(BL.boundRejected(dir, Infinity, { expired: () => true, left: () => 0 }), 0); assert.equal(readdirSync(dir).length, 110);
  assert.ok(BL.boundRejected(dir) > 0); assert.ok(readdirSync(dir).length <= 100);
});

console.log('== 5. `read` always reports the request outcome (I7) ==');
await t('R16-5: closingPending with an open answer: the QUEUED request is reported next to "window ended"', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const s = setup(P, 1640); writePrompt(P, s.id);
  mkdirSync(dirname(answerFileOf(P.project, s.id)), { recursive: true }); writeFileSync(`${answerFileOf(P.project, s.id)}.closing`, JSON.stringify({ closedAt: iso(), inc: s.rec.inc, gen: s.rec.gen }));
  const r = cli(['read', s.id.slice(0, 20)]); assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /window for this message has ended/); assert.match(r.stderr, /QUEUED/);
});
await t('R16-5: an ANSWERED message with a second queued request: the queued request is reported', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const s = setup(P, 1641); writePrompt(P, s.id);
  assert.equal(st.publishAnswer({ msgId: s.id, pubkey: P.selfHex, project: P.project, content: JSON.stringify({ text: 'first', owner: `sid-${ME}`, epoch: 1 }), check: () => true }).result, true);
  const r = cli(['read', s.id.slice(0, 20)]); assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /already been answered/); assert.match(r.stderr, /QUEUED/);
});
await t('R16-5: a rejection is shown together with an ended window (closing marker)', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const s = setup(P, 1642, { content: JSON.stringify({ tombstone: true }) });
  assert.equal(st.promoteAnswerRequest({ msgId: s.id, pubkey: P.selfHex, project: P.project }).status, 'rejected'); writePrompt(P, s.id);
  mkdirSync(dirname(answerFileOf(P.project, s.id)), { recursive: true }); writeFileSync(`${answerFileOf(P.project, s.id)}.closing`, JSON.stringify({ closedAt: iso(), inc: s.rec.inc, gen: s.rec.gen }));
  const r = cli(['read', s.id.slice(0, 20)]); assert.match(r.stderr, /has ended/); assert.match(r.stderr, /REJECTED[^\n]*answer_unexpected_field/);
});

console.log('== 6. claim recovery: only attempted operations count; permanently failing claims are evicted ==');
await t('R16-6: 20 permanently failing claims cannot hide a recoverable claim behind them', () => {
  if (IS_ROOT) { console.log('        (root: chmod cannot make a file unreadable: skipped)'); return; }
  reset(); const P = mkWorkerProject({ binding: true }); const s = setup(P, 1650); const raw = readFileSync(s.rf, 'utf-8'); unlinkSync(s.rf); const dir = BL.requestsDirOf(P.project);
  const bad = []; for (let i = 0; i < 20; i++) { const nm = `.claim.${hex(8000 + i)}.${Date.now() - 600000}.${(0x100000 + i).toString(16)}`; writeFileSync(join(dir, nm), 'x'); chmodSync(join(dir, nm), 0); bad.push(nm); }
  const good = `.claim.${s.id}.${Date.now() - 600000}.abcdef`; writeFileSync(join(dir, good), raw);
  const names = [...bad.sort(), good]; const failures = new Map();
  for (let pass = 0; pass < 10; pass++) BL.recoverClaims(P.project, names.filter((n) => existsSync(join(dir, n))), undefined, failures);
  assert.ok(existsSync(s.rf), 'the recoverable claim was restored'); assert.equal(existsSync(join(dir, good)), false);
  assert.deepEqual(bad.filter((n) => existsSync(join(dir, n))), [], 'the failing claims were evicted'); assert.ok(failures.size <= names.length, 'the tracking map is bounded');
});

console.log('== 7. the directory is bounded by construction (I8) ==');
await t('R16-7: the reply CLI refuses to queue (exit 5, request_queue_full) when the directory holds >= MAX_REQUESTS entries of any kind; below it, it queues', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const deny = { A2A_TEST_BRIDGE_LOCK_DENY: '1' }; const dir = BL.requestsDirOf(P.project); mkdirSync(dir, { recursive: true });
  const a = READY(P, 1660); for (let i = 0; i < BL.MAX_REQUESTS - 1; i++) writeFileSync(join(dir, `junk-${i}`), 'j');
  let r = cli(['reply', a.id.slice(0, 20)], 'ans', deny); assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout.trim().split('\n').pop()).status, 'queued');   // 63 junk + this one = 64
  const b = READY(P, 1661); r = cli(['reply', b.id.slice(0, 20)], 'ans', deny); assert.equal(r.status, 5, r.stdout + r.stderr); const j = JSON.parse(r.stdout.trim().split('\n').pop()); assert.equal(j.busy, true); assert.equal(j.reason, 'request_queue_full');
  assert.equal(existsSync(BL.requestFileOf(P.project, b.id)), false, 'nothing recorded');
  r = cli(['reply', a.id.slice(0, 20)], 'ans', deny); assert.equal(r.status, 4, 'an id that is already queued still says so (4)');
});
await t('R16-7: the worker processes valid requests OLDEST FIRST', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const logs = []; const ad = new SessionAdapter({}, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: inboxRootFor(P.project), lib: join(REPO, 'lib'), log: (m) => logs.push(m) }); mkdirSync(BL.requestsDirOf(P.project), { recursive: true });
  const ids = ['f', 'a', 'c'].map((c) => c.repeat(64)); const ages = [3000, 1000, 2000];   // 'f' is oldest, then 'c', then 'a' (lexicographic order would be a, c, f)
  ids.forEach((id, i) => { writeFileSync(BL.requestFileOf(P.project, id), `garbage-${i}`); const tt = new Date(Date.now() - ages[i] * 1000); utimesSync(BL.requestFileOf(P.project, id), tt, tt); });
  ad.sweepRequests(); const order = logs.filter((m) => /answer-request/.test(m)).map((m) => /answer-request (\w{10})/.exec(m)[1]);
  assert.deepEqual(order, ['ffffffffff', 'cccccccccc', 'aaaaaaaaaa']);
});

console.log('== siblings / docs ==');
await t('R16-S1: deleted machinery stays deleted; single enforcing functions exist; docs list them', () => {
  const lib = readFileSync(join(REPO, 'lib/a2a-bridge-lib.mjs'), 'utf-8'); const ad = readFileSync(join(REPO, 'lib/a2a-adapters/session.mjs'), 'utf-8'); const cliSrc = readFileSync(join(REPO, 'lib/a2a-session.mjs'), 'utf-8');
  assert.doesNotMatch(ad, /sweepOffset|sweepCursor|SWEEP_SCAN|SWEEP_MAX_FILES|_retry/); assert.doesNotMatch(lib, /removeBounded/); assert.doesNotMatch(cliSrc, /const refusal = \(\) =>/); assert.match(cliSrc, /const refusal = \(d\) =>/);
  assert.doesNotMatch(cliSrc, /answerStatus|closingPending/, 'the CLI judges the window only through windowVerdict');
  for (const fn of ['windowVerdict', 'claimExact', 'archiveRecord', 'recordRejection', 'listRequestDir', 'trashEntry']) assert.match(lib, new RegExp(`function ${fn}\\b`));
  const m = readFileSync(join(REPO, 'docs/a2a-identity-model.md'), 'utf-8'); assert.match(m, /Review round 15/); for (const k of ['I1', 'I2', 'I3', 'I4', 'I5', 'I6', 'I7', 'I8']) assert.match(m.slice(m.indexOf('Review round 15')), new RegExp(`\\*\\*${k} `)); assert.match(m, /markClosing/);
});

console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
