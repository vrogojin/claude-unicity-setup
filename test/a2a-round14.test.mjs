import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round14-'));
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
const hex = (n) => createHash('sha256').update(`round14|${n}`).digest('hex');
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
import { symlinkSync, statSync, utimesSync } from 'node:fs';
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
const rejectedNames = (P, id) => { try { return readdirSync(BL.rejectedDirOf(P.project)).filter((n) => !id || n.startsWith(id)); } catch { return []; } };
// run code in a child with a hard timeout (a blocked event loop / FIFO hang must fail the test, not hang the run)
const child = (code, ms = 8000) => spawnSync('node', ['--input-type=module', '-e', code], { encoding: 'utf-8', timeout: ms, env: process.env });
const LIB = (f) => JSON.stringify(join(REPO, 'lib', f));

console.log('== 1. one decision point: publication and closure ==');
await t('R14-1: the temp file is written BEFORE the locks (inside the critical section the publisher only judges and links)', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const id = queueMsg(P, 1); const { st, key } = deliverManually(P, id); P.ib.stage(id, 'dispatched'); const rec0 = st.getDelivery(key);
  let tmpInside = null; const af = answerFileOf(P.project, id);
  const r = st.publishAnswer({ msgId: id, pubkey: P.selfHex, project: P.project, content: JSON.stringify({ text: 'x' }), check: () => { tmpInside = readdirSync(dirname(af)).some((n) => n.startsWith('.tmp.')); return true; } });
  assert.equal(r.result, true); assert.equal(tmpInside, true, 'the staged temp already exists when the decision is taken under the locks'); void rec0;
  assert.equal(readdirSync(dirname(af)).some((n) => n.startsWith('.tmp.')), false, 'no temp left behind');
});
await t('R14-1: a closer that cannot get the locks does NOT conclude (no timeout/ambiguous while a publisher may hold them); it concludes only once it holds them', async () => {
  reset(); const P = mkWorkerProject({ binding: true }); const id = queueMsg(P, 2); const { key } = deliverManually(P, id); P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started');
  const ad = adapterFor(P, { closeLockMs: 200 }); const h = await HOLD(`d-${key}`, 30000).up(); let settled = null;
  const p = ad.awaitAnswer({ msgId: id, timeoutMs: 400 }).then((r) => { settled = r; return r; });
  await sleep(3000);
  try { assert.equal(settled, null, `still unresolved while the publisher holds the locks: ${JSON.stringify(settled)}`); assert.ok(existsSync(`${answerFileOf(P.project, id)}.closing`), 'durable pending-close evidence is in place'); }
  finally { await h.release(); }
  const res = await Promise.race([p, sleep(8000).then(() => 'hung')]); ad.close();
  assert.equal(typeof res, 'object', 'the close completes after the locks are free'); assert.equal(res.status, 'timeout');
  assert.equal(JSON.parse(readFileSync(answerFileOf(P.project, id), 'utf-8')).tombstone, true, 'the real closure (tombstone) was written under the locks');
});
await t('R14-1: a publisher that wins the locks first is consumed (completed), never marked ambiguous', async () => {
  reset(); const P = mkWorkerProject({ binding: true }); const id = queueMsg(P, 3); const { st, key } = deliverManually(P, id); P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started');
  const ad = adapterFor(P, { closeLockMs: 200 }); const h = await HOLD(`d-${key}`, 30000).up();
  const p = ad.awaitAnswer({ msgId: id, timeoutMs: 400 }); await sleep(1500);
  await h.release();   // lock free: the publisher (this process) now publishes under both locks BEFORE the closer's next retry
  const rec = st.getDelivery(key); const r = st.publishAnswer({ msgId: id, pubkey: P.selfHex, project: P.project, content: JSON.stringify({ text: 'late-but-first', via: 'reply' }), check: (d) => BL.sameGen(d, BL.fenceOf(rec)) });
  const res = await Promise.race([p, sleep(8000).then(() => 'hung')]); ad.close();
  if (r.result === true) assert.equal(res.status, 'completed', JSON.stringify(res)); else assert.equal(res.status, 'timeout');   // never both "published" and timeout
  if (r.result === true) assert.equal(res.text, 'late-but-first');
});

console.log('== 2. an untrusted request file cannot hang or exhaust the worker ==');
await t('R14-2: a FIFO at the request path is moved aside without blocking (no hang)', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const id = queueMsg(P, 10); deliverManually(P, id); mkdirSync(BL.requestsDirOf(P.project), { recursive: true });
  const rf = BL.requestFileOf(P.project, id); try { execFileSync('mkfifo', [rf]); } catch { console.log('        (mkfifo unavailable: skipped)'); return; }
  const r = child(`import { BridgeStore } from ${LIB('a2a-bridge-lib.mjs')}; const r = new BridgeStore().promoteAnswerRequest({ msgId: ${JSON.stringify(id)}, pubkey: ${JSON.stringify(P.selfHex)}, project: ${JSON.stringify(P.project)} }); console.log(JSON.stringify(r));`);
  assert.equal(r.status, 0, `must return promptly (status ${r.status} signal ${r.signal}): ${r.stderr}`); const out = JSON.parse(r.stdout.trim()); assert.equal(out.status, 'rejected'); assert.equal(out.reason, 'not_regular');
  assert.equal(existsSync(rf), false); assert.ok(rejectedNames(P, id).length === 1);
});
await t('R14-2: a symlink is never followed; a directory is moved aside once; an oversized file is not read', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore();
  const id1 = queueMsg(P, 11); deliverManually(P, id1); mkdirSync(BL.requestsDirOf(P.project), { recursive: true }); const target = join(TMP, 'outside-target.json'); writeFileSync(target, 'SECRET'); symlinkSync(target, BL.requestFileOf(P.project, id1));
  let r = st.promoteAnswerRequest({ msgId: id1, pubkey: P.selfHex, project: P.project }); assert.equal(r.status, 'rejected'); assert.equal(r.reason, 'symlink'); assert.equal(readFileSync(target, 'utf-8'), 'SECRET', 'the target is untouched');
  const id2 = queueMsg(P, 12); deliverManually(P, id2); mkdirSync(BL.requestFileOf(P.project, id2)); r = st.promoteAnswerRequest({ msgId: id2, pubkey: P.selfHex, project: P.project }); assert.equal(r.status, 'rejected'); assert.equal(r.reason, 'directory');
  assert.equal(st.promoteAnswerRequest({ msgId: id2, pubkey: P.selfHex, project: P.project }).status, 'none', 'the directory entry is gone: not "busy" forever');
  const id3 = queueMsg(P, 13); deliverManually(P, id3); writeFileSync(BL.requestFileOf(P.project, id3), 'x'.repeat(2 * 1024 * 1024)); r = st.promoteAnswerRequest({ msgId: id3, pubkey: P.selfHex, project: P.project }); assert.equal(r.status, 'rejected'); assert.equal(r.reason, 'too_large');
});
await t('R14-2: the sweep is bounded per pass (max files) and fair across passes', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const ad = adapterFor(P); mkdirSync(BL.requestsDirOf(P.project), { recursive: true });
  const ids = []; for (let i = 0; i < 100; i++) { const id = hex(2000 + i); ids.push(id); writeFileSync(BL.requestFileOf(P.project, id), 'garbage-' + i); }
  for (let i = 0; i < 300; i++) writeFileSync(join(BL.requestsDirOf(P.project), `junk-${i}.txt`), 'j');
  const t0 = Date.now(); const n1 = ad.sweepRequests(); const dt = Date.now() - t0; const left1 = ids.filter((id) => existsSync(BL.requestFileOf(P.project, id))).length;
  assert.ok(n1 <= 32 && left1 >= 100 - 32, `one pass handles at most 32 files (handled ${n1}, left ${left1})`); assert.ok(dt < 2000, `bounded time (${dt} ms)`);
  for (let i = 0; i < 6; i++) ad.sweepRequests(); assert.equal(ids.filter((id) => existsSync(BL.requestFileOf(P.project, id))).length, 0, 'later passes finish the rest');
});
await t('R14-11: a sweep over locked requests does not stall 1.5 s per file (one busy result shortens the lock wait of the rest of the pass)', async () => {
  reset(); const P = mkWorkerProject({ binding: true }); const ad = adapterFor(P); const hs = [];
  for (let i = 0; i < 5; i++) { const s = setup(P, 30 + i); hs.push(HOLD(`d-${s.key}`, 20000)); }
  await Promise.all(hs.map((h) => h.up()));
  try { const t0 = Date.now(); ad.sweepRequests(); const dt = Date.now() - t0; assert.ok(dt < 3500, `sweep took ${dt} ms for 5 locked requests`); }
  finally { for (const h of hs) await h.release(); }
});

console.log('== 3. the answer inside a request is validated ==');
await t('R14-3: a request whose answer is a tombstone / has extra fields / too long text / wrong owner / bad via is rejected with a precise reason and nothing is published', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const base = { text: 'a', repliedAt: iso(), readAt: null, via: 'reply', owner: `sid-${ME}`, epoch: 1 };
  const cases = [['tombstone', { tombstone: true, closedAt: iso() }, /answer_unexpected_field/], ['extra', { ...base, evil: 1 }, /answer_unexpected_field/], ['long', { ...base, text: 'x'.repeat(20000) }, /answer_text_invalid/],
    ['owner', { ...base, owner: 'sid-OTHER' }, /answer_owner_mismatch/], ['epoch', { ...base, epoch: 5 }, /answer_owner_mismatch/], ['via', { ...base, via: 'read' }, /answer_via_mismatch/], ['array', [1], /answer_not_object/]];
  let n = 0; for (const [name, ans, re] of cases) { const s = setup(P, 50 + n++, { content: JSON.stringify(ans) }); const r = st.promoteAnswerRequest({ msgId: s.id, pubkey: P.selfHex, project: P.project }); assert.equal(r.status, 'rejected', `${name}: ${JSON.stringify(r)}`); assert.match(r.reason, re, name); assert.equal(existsSync(answerFileOf(P.project, s.id)), false, `${name}: nothing published`); }
});

console.log('== 4. finalization is by exact incarnation ==');
await t('R14-4: a replacement request queued while the promoter works is NOT deleted by the promoter\'s decision about the old one', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const s = setup(P, 60);
  const B = { ...s.body, content: JSON.stringify({ text: 'B', repliedAt: iso(), readAt: null, via: 'reply', owner: `sid-${ME}`, epoch: 1 }) }; B.hash = createHash('sha256').update(B.content).digest('hex'); B.createdAt = 'B-' + iso();
  const orig = st.publishAnswer.bind(st); st.publishAnswer = (a) => { unlinkSync(s.rf); writeFileSync(s.rf, JSON.stringify(B)); return orig(a); };   // another process removed A and queued B after our read
  const r = st.promoteAnswerRequest({ msgId: s.id, pubkey: P.selfHex, project: P.project }); assert.equal(r.status, 'published');
  assert.equal(JSON.parse(readFileSync(answerFileOf(P.project, s.id), 'utf-8')).text, 'ans', 'A (the one that was validated) was published');
  assert.ok(existsSync(s.rf), 'B survived'); assert.equal(JSON.parse(readFileSync(s.rf, 'utf-8')).createdAt, B.createdAt);
});
import { unlinkSync } from 'node:fs';

console.log('== 5. durability ==');
await t('R14-5: durable:false keeps the request (published-pending-durable) until the directory fsync succeeds; the retry then finishes it without mislabelling it rejected', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const s = setup(P, 70);
  const old = BL._setDirSyncForTest(() => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); });
  let r; try { r = st.promoteAnswerRequest({ msgId: s.id, pubkey: P.selfHex, project: P.project }); } finally { BL._setDirSyncForTest(old); }
  assert.equal(r.status, 'published-pending-durable', JSON.stringify(r)); assert.ok(existsSync(s.rf), 'the request is kept'); assert.ok(existsSync(answerFileOf(P.project, s.id)));
  r = st.promoteAnswerRequest({ msgId: s.id, pubkey: P.selfHex, project: P.project }); assert.equal(r.status, 'published', JSON.stringify(r)); assert.equal(existsSync(s.rf), false); assert.equal(rejectedNames(P, s.id).length, 0, 'not archived as rejected');
});
await t('R14-11: a crash between publishing and deleting leaves answer + request: the next pass records it as PUBLISHED (not rejected)', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const s = setup(P, 71);
  assert.equal(st.publishAnswer({ msgId: s.id, pubkey: P.selfHex, project: P.project, content: s.c, check: () => true }).result, true);   // published, then "crashed" before the request was removed
  const r = st.promoteAnswerRequest({ msgId: s.id, pubkey: P.selfHex, project: P.project }); assert.equal(r.status, 'published'); assert.equal(existsSync(s.rf), false); assert.equal(rejectedNames(P, s.id).length, 0);
});

console.log('== 6. identity ==');
await t('R14-6: a binding for ANOTHER identity makes the answer unpublishable (binding id must equal the delivery/registration identity)', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const s = setup(P, 80);
  setBinding(P.project, { native_ref: `sid-${ME}`, id: 'd'.repeat(64) });
  const r = st.promoteAnswerRequest({ msgId: s.id, pubkey: P.selfHex, project: P.project }); assert.equal(r.status, 'rejected'); assert.equal(r.reason, 'binding_identity_mismatch'); assert.equal(existsSync(answerFileOf(P.project, s.id)), false);
});

console.log('== 7. no environment switch in production code ==');
await t('R14-7: no production file reads A2A_TEST_BRIDGE_LOCK_DENY (the test seam is a test-only preload)', () => {
  const hits = []; const walk = (d) => { for (const n of readdirSync(d, { withFileTypes: true })) { const p = join(d, n.name); if (n.isDirectory()) { if (n.name !== 'node_modules') walk(p); } else if (/\.(mjs|sh|js)$/.test(n.name) && readFileSync(p, 'utf-8').includes('A2A_TEST_BRIDGE_LOCK_DENY')) hits.push(p); } };
  walk(join(REPO, 'lib')); walk(join(REPO, 'claude_conf')); assert.deepEqual(hits, []);
});

console.log('== 8. a remaining budget is an upper bound ==');
await t('R14-8: awaitAnswer with 1 s left and a 900 s configured window waits ~1 s, not 900 s', async () => {
  reset(); const P = mkWorkerProject({ binding: true }); const id = queueMsg(P, 90); deliverManually(P, id); P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started');
  const ad = adapterFor(P, { answerTimeoutSec: 900, closeLockMs: 300 }); const t0 = Date.now();
  const res = await Promise.race([ad.awaitAnswer({ msgId: id, timeoutMs: 1000 }), sleep(6000).then(() => 'hung')]); ad.close();
  assert.notEqual(res, 'hung', 'the configured 900 s window replaced the remaining 1 s'); assert.equal(res.status, 'timeout'); assert.ok(Date.now() - t0 < 5500);
});

console.log('== 9. rejected/ is bounded and not re-archived ==');
await t('R14-9: the rejected archive is capped (count) and the same request is archived once', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore();
  for (let i = 0; i < 130; i++) { const id = hex(3000 + i); mkdirSync(BL.requestsDirOf(P.project), { recursive: true }); writeFileSync(BL.requestFileOf(P.project, id), `garbage-${i}`); st.promoteAnswerRequest({ msgId: id, pubkey: P.selfHex, project: P.project }); }
  assert.ok(rejectedNames(P).length <= 100, `capped: ${rejectedNames(P).length}`);
  const id = hex(3500); for (let k = 0; k < 3; k++) { writeFileSync(BL.requestFileOf(P.project, id), 'same-garbage'); st.promoteAnswerRequest({ msgId: id, pubkey: P.selfHex, project: P.project }); }
  assert.equal(rejectedNames(P, id).length, 1, 'one archive record for the same bytes');
});

console.log('== 10. the CLI does not promise what is already doomed; a rejection is visible ==');
await t('R14-10: queued is refused up front when the window ended (exit 3) or an answer exists (exit 4); the success JSON says status queued', async () => {
  reset(); const P = mkWorkerProject({ binding: true }); const deny = { A2A_TEST_BRIDGE_LOCK_DENY: '1' };
  const a = queueMsg(P, 100); deliverManually(P, a); P.ib.stage(a, 'dispatched'); P.ib.stage(a, 'started'); const ra = new BridgeStore().getDelivery(new BridgeStore().keyFor(a, P.selfHex));
  mkdirSync(dirname(answerFileOf(P.project, a)), { recursive: true }); writeFileSync(answerFileOf(P.project, a), JSON.stringify({ tombstone: true, closedAt: iso(), inc: ra.inc, gen: ra.gen }));
  let r = cli(['reply', a.slice(0, 20)], 'x', deny); assert.equal(r.status, 3, `${r.status} ${r.stdout}${r.stderr}`); assert.equal(existsSync(BL.requestsDirOf(P.project)) ? readdirSync(BL.requestsDirOf(P.project)).filter((n) => n.endsWith('.json')).length : 0, 0, 'nothing queued');
  const b = queueMsg(P, 101); deliverManually(P, b); P.ib.stage(b, 'dispatched'); P.ib.stage(b, 'started'); writeFileSync(answerFileOf(P.project, b), JSON.stringify({ text: 'first', owner: `sid-${ME}`, epoch: 1 }));
  r = cli(['reply', b.slice(0, 20)], 'x', deny); assert.equal(r.status, 4, `${r.status} ${r.stdout}${r.stderr}`);
  const c = queueMsg(P, 102); deliverManually(P, c); P.ib.stage(c, 'dispatched'); P.ib.stage(c, 'started');
  r = cli(['reply', c.slice(0, 20)], 'fine', deny); assert.equal(r.status, 0, `${r.stderr}`); const out = JSON.parse(r.stdout.trim().split('\n').pop()); assert.equal(out.status, 'queued'); assert.equal(out.published, false);
  assert.match(cli(['read', c.slice(0, 20)]).stderr, /QUEUED/);
});
await t('R14-10: `read` surfaces a REJECTED queued answer', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const s = setup(P, 110, { content: JSON.stringify({ tombstone: true }) });
  assert.equal(st.promoteAnswerRequest({ msgId: s.id, pubkey: P.selfHex, project: P.project }).status, 'rejected');
  writeFileSync(join(inboxRootFor(P.project), 'session-prompts', `${s.id}.txt`), 'peer text');
  const r = cli(['read', s.id.slice(0, 20)]); assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /REJECTED[^\n]*answer_unexpected_field/);
});

console.log('== 11. siblings ==');
await t('R14-S1: no lib file other than a2a-bridge-lib reads a request file with readFileSync, and every request reader goes through readBounded', () => {
  const src = readFileSync(join(REPO, 'lib', 'a2a-adapters', 'session.mjs'), 'utf-8') + readFileSync(join(REPO, 'lib', 'a2a-session.mjs'), 'utf-8') + readFileSync(join(REPO, 'lib', 'a2a-worker.mjs'), 'utf-8');
  assert.doesNotMatch(src, /session-answer-requests[^\n]*readFileSync|readFileSync\([^)]*requestFileOf/); assert.doesNotMatch(src, /existsSync\(requestFileOf/);
});
await t('R14-S2: docs/SKILL state the queued contract (status field, read shows rejection)', () => {
  const skill = readFileSync(join(REPO, 'claude_conf/skills/a2a/SKILL.md'), 'utf-8'); const doc = readFileSync(join(REPO, 'docs/a2a-bridge.md'), 'utf-8');
  assert.match(skill, /"status":\s*"queued"|status.{0,20}queued/i); assert.match(skill, /rejected/i); assert.match(doc, /status.{0,20}queued/i); assert.match(doc, /rejected/i);
});

console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
