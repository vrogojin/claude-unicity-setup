import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round15-'));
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
const hex = (n) => createHash('sha256').update(`round15|${n}`).digest('hex');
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
import { unlinkSync } from 'node:fs';
const rejectedNames = (P, id) => { try { return readdirSync(BL.rejectedDirOf(P.project)).filter((n) => !id || n.startsWith(id)); } catch { return []; } };
const READY = (P, n) => { const id = queueMsg(P, n); const { st, key } = deliverManually(P, id); P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started'); return { id, st, key }; };
const writePrompt = (P, id) => { mkdirSync(join(inboxRootFor(P.project), 'session-prompts'), { recursive: true }); writeFileSync(join(inboxRootFor(P.project), 'session-prompts', `${id}.txt`), 'peer text'); };
const lagMonitor = () => { let last = Date.now(); let max = 0; const iv = setInterval(() => { const now = Date.now(); max = Math.max(max, now - last - 20); last = now; }, 20); return { stop() { clearInterval(iv); return max; } }; };

console.log('== 1. the reply CLI judges the window with the cycle/owner-aware predicates (I1) ==');
await t('R15-1: a tombstone / .closing of an OLDER cycle and a previous owner\'s answer do not refuse the current cycle (sandboxed reply queues, exit 0)', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const deny = { A2A_TEST_BRIDGE_LOCK_DENY: '1' };
  for (const kind of ['tombstone', 'closing', 'foreign-answer']) {
    const { id, st, key } = READY(P, 1500 + ['tombstone', 'closing', 'foreign-answer'].indexOf(kind)); const old = st.getDelivery(key); const af = answerFileOf(P.project, id); mkdirSync(dirname(af), { recursive: true });
    // the interrupted restart: the NEW cycle (gen 2) is durable, the old cycle's window state was not yet removed
    st.updateDelivery(key, (r) => { restartCycle(r, 'restarted_after_closed_window', `sid-${ME}`); r.state = 'delivered'; r.attempts = 1; r.sessionId = `sid-${ME}`; r.deliveredAt = iso(); return r; });
    if (kind === 'tombstone') writeFileSync(af, JSON.stringify({ tombstone: true, closedAt: iso(), inc: old.inc, gen: old.gen }));
    else if (kind === 'closing') writeFileSync(`${af}.closing`, JSON.stringify({ closedAt: iso(), inc: old.inc, gen: old.gen }));
    else writeFileSync(af, JSON.stringify({ text: 'old owner', owner: 'sid-OLD', epoch: 1 }));
    const r = cli(['reply', id.slice(0, 20)], 'current answer', deny); assert.equal(r.status, 0, `${kind}: exit ${r.status} ${r.stdout}${r.stderr}`); assert.equal(JSON.parse(r.stdout.trim().split('\n').pop()).status, 'queued', kind);
  }
});
await t('R15-1: a LIVE tombstone / .closing of the current cycle still refuses (exit 3) and a genuine current answer still refuses (exit 4)', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const deny = { A2A_TEST_BRIDGE_LOCK_DENY: '1' };
  let x = READY(P, 1510); let rec = x.st.getDelivery(x.key); mkdirSync(dirname(answerFileOf(P.project, x.id)), { recursive: true }); writeFileSync(`${answerFileOf(P.project, x.id)}.closing`, JSON.stringify({ closedAt: iso(), inc: rec.inc, gen: rec.gen }));
  assert.equal(cli(['reply', x.id.slice(0, 20)], 'x', deny).status, 3);
  x = READY(P, 1511); writeFileSync(answerFileOf(P.project, x.id), JSON.stringify({ text: 'first', owner: `sid-${ME}`, epoch: 1 })); assert.equal(cli(['reply', x.id.slice(0, 20)], 'x', deny).status, 4);
});

console.log('== 2. a request is consumed / replaced only by the exact incarnation that was judged (II) ==');
await t('R15-2: an oversized request A replaced by a valid request B before disposal: B is put back, never quarantined as "too_large"', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const id = queueMsg(P, 1520); deliverManually(P, id); mkdirSync(BL.requestsDirOf(P.project), { recursive: true });
  const rf = BL.requestFileOf(P.project, id); writeFileSync(rf, 'x'.repeat(300 * 1024)); const rd = BL.readBounded(rf, BL.MAX_REQUEST_BYTES); assert.equal(rd.kind, 'bad');
  unlinkSync(rf); const B = JSON.stringify({ marker: 'B-valid-looking' }); writeFileSync(rf, B);   // another process removed A and queued B between inspection and disposal
  const r = BL._requestInternals.disposeBad(rf, id, rd); assert.equal(r, 'displaced');
  assert.equal(readFileSync(rf, 'utf-8'), B, 'B is back at the request path'); assert.deepEqual(rejectedNames(P, id).filter((n) => /too_large/.test(n)), [], 'B was not archived as oversized');
});
await t('R15-2: restoring a displaced request NEVER replaces a newer request that took the path (no rename-over)', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const id = queueMsg(P, 1521); deliverManually(P, id); mkdirSync(BL.requestsDirOf(P.project), { recursive: true });
  const rf = BL.requestFileOf(P.project, id); const claim = join(BL.requestsDirOf(P.project), `.claim.${id}.${Date.now()}.abcdef`);
  writeFileSync(claim, JSON.stringify({ who: 'displaced-B' })); writeFileSync(rf, JSON.stringify({ who: 'newer-C' }));
  BL._requestInternals.settleDisplaced(claim, rf, P.project, id);
  assert.equal(JSON.parse(readFileSync(rf, 'utf-8')).who, 'newer-C', 'C untouched'); assert.equal(existsSync(claim), false); assert.ok(rejectedNames(P, id).length === 1, 'B kept as an archived duplicate');
  const claim2 = join(BL.requestsDirOf(P.project), `.claim.${id}.${Date.now()}.abcd01`); mkdirSync(claim2); writeFileSync(join(claim2, 'f'), 'x');   // a displaced DIRECTORY cannot be link()ed: it must not be renamed over C either
  BL._requestInternals.settleDisplaced(claim2, rf, P.project, id); assert.equal(JSON.parse(readFileSync(rf, 'utf-8')).who, 'newer-C'); assert.equal(existsSync(claim2), false, 'a non-regular displaced entry is deleted after its reason record');
});

console.log('== 3. nothing is removed before its replacement record is durable (III) ==');
await t('R15-3: a rejection whose archive is not durable keeps the request; the next pass (durable) finishes it', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const s = setup(P, 1530, { raw: 'garbage-not-json' });
  const old = BL._setDirSyncForTest(() => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); });
  let r; try { r = st.promoteAnswerRequest({ msgId: s.id, pubkey: P.selfHex, project: P.project }); } finally { BL._setDirSyncForTest(old); }
  assert.notEqual(r.status, 'rejected', JSON.stringify(r)); assert.ok(existsSync(s.rf), 'the recoverable input was retained (not deleted without a durable record)'); assert.equal(readFileSync(s.rf, 'utf-8'), 'garbage-not-json');
  r = st.promoteAnswerRequest({ msgId: s.id, pubkey: P.selfHex, project: P.project }); assert.equal(r.status, 'rejected', JSON.stringify(r)); assert.equal(existsSync(s.rf), false); assert.equal(rejectedNames(P, s.id).length, 1);
});

console.log('== 4. the sweep covers the whole directory, cleans leftovers and has one hard budget ==');
await t('R15-4: 3000 junk entries -> the sweep stays bounded and reports OVERLOADED (replaces the round-14 offset-streaming test: the offset/wrap machinery was deleted in round 15)', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const logs = []; const ad = new SessionAdapter({}, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: inboxRootFor(P.project), lib: join(REPO, 'lib'), log: (m) => logs.push(m) }); mkdirSync(BL.requestsDirOf(P.project), { recursive: true });
  for (let i = 0; i < 3000; i++) writeFileSync(join(BL.requestsDirOf(P.project), `junk-${i}.txt`), 'j');
  const t0 = Date.now(); ad.sweepRequests(); assert.ok(Date.now() - t0 < 1500, 'bounded'); assert.ok(logs.some((m) => /OVERLOADED/.test(m)), logs.join('|')); assert.equal(ad.requestsOverloaded, 1);
});
await t('R15-4: stale .tmp.* and a stale .claim.* of a non-regular entry are cleaned; a fresh .tmp.* is kept', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const ad = adapterFor(P); const dir = BL.requestsDirOf(P.project); mkdirSync(dir, { recursive: true });
  const oldTmp = join(dir, '.tmp.123.aabbccddeeff'); const newTmp = join(dir, '.tmp.124.aabbccddeeff'); writeFileSync(oldTmp, 'x'); writeFileSync(newTmp, 'x'); const past = new Date(Date.now() - 3600000); utimesSync(oldTmp, past, past);
  const id = hex(4100); const claim = join(dir, `.claim.${id}.${Date.now() - 600000}.abcdef`); mkdirSync(claim); writeFileSync(join(claim, 'f'), 'x');
  ad.sweepRequests(); assert.equal(existsSync(oldTmp), false); assert.equal(existsSync(newTmp), true); assert.equal(existsSync(claim), false, 'the displaced directory was removed (bounded)');
});
await t('R15-4: ONE hard budget: a sweep over locked requests returns within a small multiple of the budget (the first busy request does not wait ~3 s)', async () => {
  reset(); const P = mkWorkerProject({ binding: true }); const ad = adapterFor(P); const hs = [];
  for (let i = 0; i < 4; i++) { const s = setup(P, 1540 + i); hs.push(HOLD(`d-${s.key}`, 20000)); }
  await Promise.all(hs.map((h) => h.up()));
  try { const t0 = Date.now(); ad.sweepRequests(); const dt = Date.now() - t0; assert.ok(dt < 900, `sweep took ${dt} ms`); }
  finally { for (const h of hs) await h.release(); }
});

console.log('== 5. evidence of prior publication is reconciled before any rejection (IV) ==');
await t('R15-5: answer published, then the cycle moved on before the request was removed (check refuses => null): recorded PUBLISHED, never rejected', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const s = setup(P, 1550);
  assert.equal(st.publishAnswer({ msgId: s.id, pubkey: P.selfHex, project: P.project, content: s.c, check: () => true }).result, true);
  st.updateDelivery(s.key, (r) => { r.gen = (r.gen || 1) + 1; return r; });   // e.g. release + reattach: the old request now fails the cycle/epoch check
  const r = st.promoteAnswerRequest({ msgId: s.id, pubkey: P.selfHex, project: P.project }); assert.equal(r.status, 'published', JSON.stringify(r)); assert.equal(existsSync(s.rf), false); assert.equal(rejectedNames(P, s.id).length, 0, 'not archived as rejected');
});
await t('R15-5: the same when the inbox record already became terminal (inbox_replied-like refusal)', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const s = setup(P, 1551);
  assert.equal(st.publishAnswer({ msgId: s.id, pubkey: P.selfHex, project: P.project, content: s.c, check: () => true }).result, true);
  P.ib.update(s.id, (r) => { r.state = 'failed'; return r; });
  const r = st.promoteAnswerRequest({ msgId: s.id, pubkey: P.selfHex, project: P.project }); assert.equal(r.status, 'published', JSON.stringify(r)); assert.equal(rejectedNames(P, s.id).length, 0);
});

console.log('== 6. `read` always reports the request outcome ==');
await t('R15-6: a CLOSED/ambiguous message still shows the REJECTION reason on read (exit 3)', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const s = setup(P, 1560, { content: JSON.stringify({ tombstone: true }) });
  assert.equal(st.promoteAnswerRequest({ msgId: s.id, pubkey: P.selfHex, project: P.project }).status, 'rejected'); writePrompt(P, s.id);
  P.ib.update(s.id, (r) => { r.state = 'ambiguous'; return r; });
  const r = cli(['read', s.id.slice(0, 20)]); assert.equal(r.status, 3, r.stderr); assert.match(r.stderr, /closed/); assert.match(r.stderr, /REJECTED[^\n]*answer_unexpected_field/);
});
await t('R15-8: a rejection of an OLDER delivery cycle is not shown on read after the delivery restarted', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const s = setup(P, 1561, { content: JSON.stringify({ tombstone: true }) });
  assert.equal(st.promoteAnswerRequest({ msgId: s.id, pubkey: P.selfHex, project: P.project }).status, 'rejected'); writePrompt(P, s.id);
  assert.match(cli(['read', s.id.slice(0, 20)]).stderr, /REJECTED/, 'shown in its own cycle');
  st.updateDelivery(s.key, (r) => { restartCycle(r, 'restarted_after_closed_window', `sid-${ME}`); r.state = 'delivered'; r.attempts = 1; r.sessionId = `sid-${ME}`; r.deliveredAt = iso(); return r; });
  assert.doesNotMatch(cli(['read', s.id.slice(0, 20)]).stderr, /REJECTED/, 'a finished cycle\'s archive is not this cycle\'s');
});

console.log('== 7. rejected/ holds only regular files and every entry type is bounded ==');
await t('R15-7: a NON-EMPTY directory at the request path is deleted (bounded), leaving only a tiny reason record in rejected/', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const id = queueMsg(P, 1570); deliverManually(P, id); mkdirSync(BL.requestsDirOf(P.project), { recursive: true });
  const rf = BL.requestFileOf(P.project, id); mkdirSync(join(rf, 'sub'), { recursive: true }); writeFileSync(join(rf, 'sub', 'big'), 'x'.repeat(100000));
  const r = st.promoteAnswerRequest({ msgId: id, pubkey: P.selfHex, project: P.project }); assert.equal(r.status, 'rejected'); assert.equal(r.reason, 'directory'); assert.equal(existsSync(rf), false);
  const dir = BL.rejectedDirOf(P.project); for (const n of readdirSync(dir)) assert.ok(statSync(join(dir, n)).isFile(), `${n} is a regular file`); assert.equal(rejectedNames(P, id).length, 1);
  assert.match(BL.rejectedRequestsFor(P.project, id)[0].reason, /directory/);
});
await t('R15-7: boundRejected removes a directory (any entry type) that is over the limits', () => {
  reset(); const P = mkWorkerProject({ binding: true }); const dir = BL.rejectedDirOf(P.project); mkdirSync(dir, { recursive: true }); const old = new Date(Date.now() - 1e7);
  const d = join(dir, `${hex(1)}.dir`); mkdirSync(join(d, 'x'), { recursive: true }); writeFileSync(join(d, 'x', 'f'), 'z'); utimesSync(d, old, old);
  for (let i = 0; i < 100; i++) writeFileSync(join(dir, `${hex(10 + i)}.json`), '{}');
  BL.boundRejected(dir); assert.equal(existsSync(d), false, 'the old directory was removed to meet the count limit');
});

console.log('== 8. the close retry never blocks the event loop; code and docs agree ==');
await t('R15-8: a close that cannot take the locks keeps the event loop responsive (no multi-second synchronous waits)', async () => {
  reset(); const P = mkWorkerProject({ binding: true }); const { id, key } = READY(P, 1580); const ad = adapterFor(P, { answerTimeoutSec: 1 });
  const h = await HOLD(`d-${key}`, 30000).up(); const lag = lagMonitor();
  const p = ad.awaitAnswer({ msgId: id, timeoutMs: 300 }); await sleep(3500); const max = lag.stop();
  await h.release(); const res = await Promise.race([p, sleep(8000).then(() => 'hung')]); ad.close();
  assert.ok(max < 600, `event loop blocked for ${max} ms during the close retry`); assert.equal(typeof res, 'object');
});
await t('R15-8: no give-up state in the code (retried every pass) and the docs say so', () => {
  assert.doesNotMatch(readFileSync(join(REPO, 'lib/a2a-bridge-lib.mjs'), 'utf-8'), /giving_up|_reqFail/);
  assert.doesNotMatch(readFileSync(join(REPO, 'docs/a2a-identity-model.md'), 'utf-8'), /give up after 5|gives up after 5|giving_up/i);
});

console.log('== 9. docs state the ceiling exception and the invariants ==');
await t('R15-9: docs name the closeMaxWaitMs exception and the invariant list', () => {
  const m = readFileSync(join(REPO, 'docs/a2a-identity-model.md'), 'utf-8'); const b = readFileSync(join(REPO, 'docs/a2a-bridge.md'), 'utf-8');
  assert.match(m, /Review round 14/); assert.match(m, /closeMaxWaitMs[^\n]*exception|exception[^\n]*closeMaxWaitMs/i); assert.match(b, /closeMaxWaitMs/); for (const k of ['I1', 'I2', 'I3', 'I4']) assert.match(m, new RegExp(`\\*\\*${k} `));
});

console.log('== siblings ==');
await t('R15-S1: no CLI/lib code judges window state by raw file existence or a raw answer read (cycle-aware predicates only)', () => {
  const cli = readFileSync(join(REPO, 'lib/a2a-session.mjs'), 'utf-8');
  assert.doesNotMatch(cli, /existsSync\([^)]*(closing|closed|answerFile)/); assert.doesNotMatch(cli, /JSON\.parse\(readFileSync\(answerFile/); assert.doesNotMatch(cli, /readAnswer\(/);
  assert.doesNotMatch(readFileSync(join(REPO, 'lib/a2a-bridge-lib.mjs'), 'utf-8'), /renameSync\(claim, rf\)|quarantineNonRegular/);
});

console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
