// a2a-round12.test.mjs — regression tests for review round 11 findings (hermetic; fake courier, no relay, no model).
//   node test/a2a-round12.test.mjs
// Roots: (a) a reader-then-writer fence taken under ONE lock is not atomic with transitions made under the OTHER; (b) window state (tombstone / marker) was not tied to the
// delivery cycle it belongs to, so recovery depended on crash ORDERING; (c) E_FENCE was conflated with inbox-claim takeover.
// Fixes: one lock order d-<key> -> answer lock for every mutation of answer-window state, cycle re-validated under both; tombstone/marker/.stale stamped with the (inc, gen) of
// their cycle and ignored/removed when older than the current record; the worker resumes a delivery supersession while the inbox claim is still its own.
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round12-')); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const BR = join(TMP, 'bridge'); const SESS = join(TMP, 'sessions'); mkdirSync(SESS, { recursive: true }); mkdirSync(BR, { recursive: true });
const FAKE_LOG = join(TMP, 'courier.log'); const FAKE_CTL = join(TMP, 'courier-ctl.json'); const FAKE_INBOX = join(TMP, 'session-inbox.jsonl');
Object.assign(process.env, { A2A_BRIDGE_DIR: BR, A2A_SESSIONS_DIR: SESS, FAKE_LOG, FAKE_CTL, FAKE_INBOX, A2A_CLAUDE_BIN: join(HERE, 'lib/fake-courier.mjs') });
writeFileSync(join(BR, 'bridge.json'), JSON.stringify({ courier: { bin: join(HERE, 'lib/fake-courier.mjs'), timeoutSec: 10 }, backoffSec: [0.05, 0.05], maxDeliveryAttempts: 3, readGraceSec: 1 }));
const { Bridge } = await import('../lib/a2a-bridge.mjs');
const BL = await import('../lib/a2a-bridge-lib.mjs');
const { BridgeStore, answerFileOf, closedMarkerOf, restartCycle } = BL;
const { SessionAdapter } = await import('../lib/a2a-adapters/session.mjs');
const { Worker, loadWakeConfig } = await import('../lib/a2a-worker.mjs');
const { Inbox, inboxRootFor } = await import('../lib/a2a-inbox.mjs');

let failed = 0, passed = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 15000) => { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout'); await sleep(40); } };
const hex = (n) => createHash('sha256').update(`round12|${n}`).digest('hex');
const MSG = (n) => (0x1200 + n).toString(16).padStart(64, 'e'); const BID = 'c'.repeat(64); const D = { peer: 'cc', kind: 'a2a.message' };
const ME = process.pid; const PEER = 'a'.repeat(64); const SELF = 'b'.repeat(64);
const putSession = (sessionId) => writeFileSync(join(SESS, `${ME}.json`), JSON.stringify({ pid: ME, sessionId, name: 'fake-session', status: 'idle', cwd: '/x', kind: 'interactive' }));
const pointers = () => (existsSync(FAKE_INBOX) ? readFileSync(FAKE_INBOX, 'utf-8').trim().split('\n').filter(Boolean).length : 0);
const reset = () => { for (const f of [FAKE_LOG, FAKE_LOG + '.n', FAKE_INBOX, FAKE_CTL]) rmSync(f, { force: true }); };
let seq = 0;
const setBinding = (proj, b) => writeFileSync(join(proj, '.claude/agent/binding.json'), JSON.stringify({ id: BID, state: 'active', epoch: 1, native_ref: 'sid-A', adapter: 'claude-headless', ...b }));
const mkProject = (sid = 'sid-A', { binding = true } = {}) => {
  const proj = join(TMP, `p${++seq}`); mkdirSync(join(proj, '.claude/agent/a2a/session-answers'), { recursive: true }); if (binding) setBinding(proj, { native_ref: sid });
  const pk = (seq.toString(16).padStart(2, '0') + SELF).slice(0, 64); putSession(sid);
  new BridgeStore().mutateRegistry((r) => { r.sessions[pk] = { project: proj, pid: ME, sessionId: sid, receiverClass: 'bypass', registeredAt: new Date().toISOString() }; });
  return { proj, pk };
};
const mkBridge = () => new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false });
const adapterFor = (proj, pk, cfg = {}) => new SessionAdapter(cfg, proj, { project: proj, selfHex: pk, inboxRoot: join(proj, '.claude/agent/a2a'), lib: join(HERE, '..', 'lib') });
const iso = () => new Date().toISOString();

// ---- a full worker project (hooks, identity, authorized peer, session-harness wake config) ----
function mkWorkerProject({ binding = true, receiverClass = 'bypass', answerTimeoutSec = 2 } = {}) {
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
  const cfg = { version: 1, enabled: true, harness: 'session', workspace: project, session: 'a2a-test', timeoutSec: 20, sweepSec: 3600, backoffSec: [0.01], replyBackoffMs: 10, maxDispatchAttempts: 3, maxReplyAttempts: 3, bridge: { answerTimeoutSec, deliveryTimeoutSec: 10 } };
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
async function startBridge() { const b = new Bridge({ store: new BridgeStore(), log: process.env.BRIDGE_DEBUG ? (m) => console.error('  [bridge]', m) : () => {}, supervise: false }); await b.start(); return b; }
async function startWorker(P) { const lc = loadWakeConfig(P.project); assert.ok(lc.ok, `config: ${lc.errors}`); const w = new Worker({ project: P.project, cfg: lc.cfg, log: process.env.W_DEBUG ? (m) => console.error('  [worker]', m) : () => {} }); await w.start(); return w; }
const stateOf = (P, id) => P.ib.get(id)?.state;
const sockFor = (pid) => `/run/user/0/cc-socks/${pid}.sock`;
const cli = (args, input) => spawnSync('node', [join(REPO, 'lib/a2a-session.mjs'), ...args], { input, encoding: 'utf-8', env: { ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: sockFor(ME) } });
const mainEraDelivery = (st, P, id, over) => {   // a record as written BEFORE inc/gen/tok/owner stamping existed
  const key = st.keyFor(id, P.selfHex); const rec = { key, msgId: id, pubkey: P.selfHex, project: P.project, peer8: 'aaaaaaaa', kind: 'a2a.message', attempts: 1, nextAttemptAt: 0, createdAt: iso(), events: [{ t: iso(), stage: 'pending' }], ...over };
  writeFileSync(st.dpath(key), JSON.stringify(rec)); return key;
};

console.log('== 1. every mutation of answer-window state takes d-<key> THEN the answer lock and re-validates the cycle under both ==');
await t('R12-1: a bridge owner change cannot interleave between the waiter\'s cycle check and its tombstone write (the close holds d-<key>); the tombstone is stamped with the cycle it closed', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(1); const af = answerFileOf(proj, msgId);
  const key = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key; st.updateDelivery(key, (r) => { r.state = 'delivered'; r.owner = 'sid-A'; r.deliveredAt = iso(); return r; });
  const rec0 = st.getDelivery(key);
  writeFileSync(af, JSON.stringify({ text: 'old', owner: 'sid-OLD', epoch: 1 }));   // a previous owner's answer: the close quarantines it (a step BETWEEN the cycle check and the tombstone write)
  const ad = adapterFor(proj, pk); const w = ad.awaitAnswer({ msgId, timeoutMs: 300 }); w.catch(() => {});
  await sleep(100);
  let blocked = null; const real = BL._setDirSyncForTest((d) => {
    if (blocked === null) {   // the bridge's completion / next claim (made under d-<key> ONLY) tries to move the owner to B right now
      try { st.ib.withLock(`d-${key}`, () => { const r = st.getDelivery(key); r.owner = 'sid-B'; BL.newTok(r); r.state = 'sending'; st._write(key, r); }, { timeoutMs: 150 }); blocked = false; } catch { blocked = true; }
    }
    return real(d);
  });
  try { await w; } catch {} finally { BL._setDirSyncForTest(real); }
  assert.equal(blocked, true, 'the owner transition could NOT run while the close held the delivery lock');
  const tomb = JSON.parse(readFileSync(af, 'utf-8')); assert.equal(tomb.tombstone, true);
  assert.equal(tomb.inc, rec0.inc, 'the tombstone names the incarnation it closed'); assert.equal(tomb.gen, rec0.gen, 'and the generation');
});
await t('R12-5: the bridge CLAIM (real Bridge.deliver) cannot run between the waiter\'s check and its tombstone write', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(2); const af = answerFileOf(proj, msgId);
  const key = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key;   // pending, owner A: claimable
  writeFileSync(af, JSON.stringify({ text: 'old', owner: 'sid-OLD', epoch: 1 }));
  const ad = adapterFor(proj, pk); const w = ad.awaitAnswer({ msgId, timeoutMs: 300 }); w.catch(() => {});
  await sleep(100);
  let during = null; const real = BL._setDirSyncForTest((d) => { if (during === null) { mkBridge().deliver(st.getDelivery(key)).catch(() => {}); during = st.getDelivery(key).state; } return real(d); });
  try { await w; } catch {} finally { BL._setDirSyncForTest(real); }
  assert.equal(during, 'pending', `the claim was blocked by the close (state during the close: ${during})`);
});
await t('R12-1 (adapted in round 16: the reply path takes NO lock): a reply observed against an OLD cycle is refused on one fresh snapshot, without waiting for a held d-<key>, nothing written', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); setBinding(proj, { native_ref: 'sid-A', id: pk }); const st = new BridgeStore(); const msgId = MSG(3); const af = answerFileOf(proj, msgId);
  const key = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key; const f0 = BL.fenceOf(st.getDelivery(key));
  st.updateDelivery(key, (r) => BL.restartCycle(r, 'restarted_after_owner_change', 'sid-A'));
  const observed = { owner: 'sid-A', epoch: 1, fence: f0, reg: { pid: ME, sessionId: 'sid-A' } };
  let r; const t0 = Date.now();
  st.ib.withLock(`d-${key}`, () => { r = BL.publishSessionAnswer(st, { project: proj, msgId, pubkey: pk, observed, answer: { text: 'x', repliedAt: iso(), readAt: null, via: 'reply' }, waitMs: 0 }); }, {});
  assert.deepEqual([r.status, r.reason], ['refused', 'delivery_cycle_changed']); assert.ok(Date.now() - t0 < 2000, 'no lock wait'); assert.equal(existsSync(af), false);
});

console.log('== 2. window state is tied to its delivery cycle: an interrupted reopen heals in any crash order ==');
await t('R12-2: crash after the restart is durable but before the stamped tombstone/marker are removed: Worker.recover() resumes the delivery (no ambiguous), the pointer is sent and the reply completes', async () => {
  reset(); const P = mkWorkerProject({ binding: false }); const bridge = await startBridge(); const st = new BridgeStore(); const id = queueMsg(P, 1);
  let w = await startWorker(P); await w.drain(); await waitFor(() => stateOf(P, id) === 'started' || stateOf(P, id) === 'dispatched', 10000); w.stop(); bridge.stop(); await sleep(100);
  const key = st.keyFor(id, P.selfHex); const af = answerFileOf(P.project, id); const rec1 = st.getDelivery(key); assert.equal(rec1.state, 'delivered');
  // the worker's wait closed the window for cycle 1 (stamped)...
  writeFileSync(af, JSON.stringify({ tombstone: true, closedAt: iso(), inc: rec1.inc, gen: rec1.gen })); writeFileSync(closedMarkerOf(af), JSON.stringify({ closedAt: iso(), inc: rec1.inc, gen: rec1.gen }));
  // ... ensureDelivery restarted the delivery (record durable) and crashed BEFORE removing them
  st.updateDelivery(key, (r) => restartCycle(r, 'restarted_after_closed_window', null)); assert.ok(existsSync(af) && existsSync(closedMarkerOf(af)));
  const before = pointers();
  w = await startWorker(P);   // real Worker.recover() -> SessionAdapter.reconcile (bridge is down: nothing races the reconcile)
  const bridge2 = await startBridge(); await w.drain();
  try {
    await waitFor(() => pointers() > before && st.getDelivery(key).state === 'delivered', 12000);
    assert.notEqual(stateOf(P, id), 'ambiguous', 'recovery resumed the delivery instead of marking the inbox ambiguous');
    await waitFor(() => !existsSync(closedMarkerOf(af)), 8000); assert.equal(existsSync(closedMarkerOf(af)), false, 'the stale marker is gone'); assert.equal(st.getDelivery(key).gen, rec1.gen + 1, 'the interrupted restart was resumed, not restarted again');
    const m = /\(id ([0-9a-f]{20}(?:\.[pb])?)\)/.exec(JSON.parse(readFileSync(FAKE_INBOX, 'utf-8').trim().split('\n').pop()).message); assert.ok(m, 'pointer text');
    const r = cli(['reply', m[1]], 'ANSWER-after-heal'); assert.equal(r.status, 0, r.stderr);
    await waitFor(() => ['finished', 'reply_queued', 'replied'].includes(stateOf(P, id)), 10000);
  } finally { w.stop(); bridge2.stop(); }
});
await t('R12-2: readers ignore a tombstone/marker of an OLDER cycle: readAnswer, answerStatus, reconcile and the reply publisher', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(5); const af = answerFileOf(proj, msgId);
  const key = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key; const rec1 = st.getDelivery(key);
  writeFileSync(af, JSON.stringify({ tombstone: true, closedAt: iso(), inc: rec1.inc, gen: rec1.gen })); writeFileSync(closedMarkerOf(af), JSON.stringify({ closedAt: iso(), inc: rec1.inc, gen: rec1.gen }));
  const ad = adapterFor(proj, pk);
  assert.equal(BL.answerStatus(af, proj, rec1), 'closed', 'same cycle: closed (unchanged behaviour)'); assert.ok(ad.readAnswer(msgId).tombstone);
  st.updateDelivery(key, (r) => restartCycle(r, 'restarted_after_closed_window', 'sid-A')); const rec2 = st.getDelivery(key);
  assert.equal(BL.answerStatus(af, proj, rec2), 'open', 'older cycle: open'); assert.equal(ad.readAnswer(msgId), null); assert.deepEqual(ad.reconcile({ msgId }), { found: false, verified: true });
  // round 16: the lock-free reply cannot heal; the worker's heal (both locks) removes the stale state and the create-once reply then lands
  assert.equal(st.healWindow({ msgId, pubkey: pk, project: proj }), true, 'the worker heals the older cycle\'s tombstone/marker'); assert.equal(existsSync(closedMarkerOf(af)), false);
  assert.equal(BL.createOnceFile(af, JSON.stringify({ text: 'ok', owner: 'sid-A', epoch: 1 })), true, 'the reply is accepted'); assert.equal(JSON.parse(readFileSync(af, 'utf-8')).text, 'ok');
});
await t('R12-2: a CURRENT-cycle tombstone/marker and unstamped (main-era) state keep today\'s behaviour (closed; reopened only by a restart)', async () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(6); const af = answerFileOf(proj, msgId);
  const key = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key; const rec = st.getDelivery(key);
  writeFileSync(closedMarkerOf(af), '{}');   // unstamped
  assert.equal(BL.answerStatus(af, proj, rec), 'closed'); st.updateDelivery(key, (r) => restartCycle(r, 'x', 'sid-A')); assert.equal(BL.answerStatus(af, proj, st.getDelivery(key)), 'closed', 'unstamped state is never stale');
  const tw = await adapterFor(proj, pk).store.closeWindow({ msgId: MSG(7), pubkey: pk, project: proj, cycle: null, isClosed: () => false }); assert.equal(typeof tw, 'boolean');
});

console.log('== 3. E_FENCE kinds: a delivery supersession with the inbox claim still ours is resumed, never dropped ==');
await t('R12-3a: main-era `sending` delivery recovered to pending: the bridge stamps an owner without a gen change; the message ends ambiguous with a clear reason, never `started` forever', async () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const id = queueMsg(P, 3);
  const bridge0 = await startBridge(); let w = await startWorker(P); await w.drain(); await waitFor(() => ['started', 'dispatched'].includes(stateOf(P, id)), 10000); w.stop(); bridge0.stop(); await sleep(100);
  const key = mainEraDelivery(st, P, id, { state: 'sending', sessionId: `sid-${ME}`, sendingAt: new Date(Date.now() - 600000).toISOString() });   // no inc / gen / tok / owner
  assert.equal(stateOf(P, id) === 'started' || stateOf(P, id) === 'dispatched', true);
  w = await startWorker(P); const bridge = await startBridge(); await w.drain();   // the bridge starts AFTER recover(): the worker's reconcile sees the stamped-less record as written
  try {
    await waitFor(() => stateOf(P, id) === 'unanswered_timeout', 60000);   // a clean window close (our tombstone won) is the KNOWN outcome `unanswered_timeout`, no longer an unprovable `ambiguous`
    assert.equal(P.ib.get(id).attention.kind, 'message'); assert.ok(P.ib.get(id).events.some((e) => e.stage === 'unanswered_timeout'));
    assert.equal(st.getDelivery(key).owner, `sid-${ME}`, 'the bridge stamped the owner without a new cycle');
  } finally { w.stop(); bridge.stop(); }
});
await t('R12-3b: class-fallback re-claim of a main-era `delivered` record stamps an owner without a new cycle: same outcome', async () => {
  reset(); const P = mkWorkerProject({ binding: true, receiverClass: 'auto', answerTimeoutSec: 7 }); const st = new BridgeStore(); const id = queueMsg(P, 4);
  new BridgeStore().mutateRegistry((r) => { r.sessions[P.selfHex].learnedClass = 'bypass'; });
  const bridge0 = await startBridge(); let w = await startWorker(P); await w.drain(); await waitFor(() => ['started', 'dispatched'].includes(stateOf(P, id)), 10000); w.stop(); bridge0.stop(); await sleep(100);
  const old = new Date(Date.now() - 60000).toISOString();
  const key = mainEraDelivery(st, P, id, { state: 'delivered', sessionId: `sid-${ME}`, sessionName: 'fake-session', deliveredAt: old, lastClass: 'bypass' });
  w = await startWorker(P); const bridge = await startBridge(); await w.drain();
  try {
    await waitFor(() => stateOf(P, id) === 'unanswered_timeout', 60000);
    assert.ok(st.getDelivery(key).events.some((e) => e.stage === 'class_fallback'), 'the class fallback re-claimed the record'); assert.equal(st.getDelivery(key).owner, `sid-${ME}`);
  } finally { w.stop(); bridge.stop(); }
});
await t('R12-3c: a REAL inbox-claim takeover still drops the waiter (nothing written)', async () => {
  reset(); const P = mkWorkerProject({ binding: true }); const st = new BridgeStore(); const id = queueMsg(P, 5); const logs = [];
  const bridge = await startBridge(); const lc = loadWakeConfig(P.project); const w = new Worker({ project: P.project, cfg: lc.cfg, log: (m) => logs.push(m) }); await w.start();
  try {
    await w.drain(); await waitFor(() => ['started', 'dispatched'].includes(stateOf(P, id)), 10000);
    P.ib.update(id, (r) => { r.claim = { ...(r.claim || {}), token: 'someone-else', sessionKey: 'other' }; return r; });   // another worker took the record over
    await waitFor(() => logs.some((m) => /inbox claim taken over/.test(m)), 12000);
    assert.notEqual(stateOf(P, id), 'ambiguous', 'the dropped waiter wrote nothing'); assert.ok(!logs.some((m) => /reconciling the current cycle/.test(m)));
  } finally { w.stop(); bridge.stop(); }
});

console.log('== 4. siblings: no production path uses an answer-lock-only primitive; every window reader carries the delivery record ==');
await t('R12-S1: lib/ has no production caller of the answer-lock-only primitives (closeAnswerWindow, publishAnswerOnce[Ex], reopenAnswerWindow, quarantineStaleAnswer)', () => {
  const bad = [];
  for (const f of ['a2a-bridge.mjs', 'a2a-session.mjs', 'a2a-worker.mjs', 'a2a-doctor.mjs', 'a2a-adapters/session.mjs', 'a2a-adapters/claude.mjs', 'a2a-adapters/codex.mjs']) {
    let s; try { s = readFileSync(join(REPO, 'lib', f), 'utf-8'); } catch { continue; }
    for (const [i, l] of s.split('\n').entries()) if (/\b(closeAnswerWindow|publishAnswerOnce(Ex)?|reopenAnswerWindow|quarantineStaleAnswer)\s*\(/.test(l) && !/^\s*\/\//.test(l)) bad.push(`${f}:${i + 1}`);
  }
  assert.deepEqual(bad, []);
});
await t('R12-S2: every answerStatus/answerWindowClosed/answerKind call outside bridge-lib passes the delivery record (a tombstone of an older cycle must be ignorable there)', () => {
  const bad = [];
  for (const f of ['a2a-bridge.mjs', 'a2a-session.mjs', 'a2a-worker.mjs', 'a2a-doctor.mjs', 'a2a-adapters/session.mjs']) {
    let s; try { s = readFileSync(join(REPO, 'lib', f), 'utf-8'); } catch { continue; }
    for (const [i, l] of s.split('\n').entries()) { if (/^\s*(\/\/|import)/.test(l)) continue; for (const m of l.matchAll(/\b(answerStatus|answerWindowClosed|answerKind)\(([^()]*(\([^()]*\))*[^()]*)\)/g)) if (!/,\s*(r|d|rec)\s*$/.test(m[2])) bad.push(`${f}:${i + 1}: ${m[0].slice(0, 80)}`); }
  }
  assert.deepEqual(bad, []);
});
await t('R12-S3: the quarantine copy names the cycle that moved it (.stale-<ts>-<rand>.<inc8>-g<gen>)', () => {
  reset(); const { proj, pk } = mkProject('sid-A'); const st = new BridgeStore(); const msgId = MSG(9); const af = answerFileOf(proj, msgId);
  const key = st.ensureDelivery({ msgId, pubkey: pk, project: proj, ...D }).rec.key; const rec = st.getDelivery(key);
  writeFileSync(af, JSON.stringify({ text: 'old', owner: 'sid-OLD', epoch: 1 }));
  assert.equal(st.healWindow({ msgId, pubkey: pk, project: proj }), true, 'the previous owner\'s answer is quarantined by the worker heal (round 16)');
  const copy = readdirSync(join(dirname(af), '.quarantine')).find((n) => n.includes('.stale-')); assert.ok(copy && copy.endsWith(`.${rec.inc.slice(0, 8)}-g${rec.gen}`), copy);
});

console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
