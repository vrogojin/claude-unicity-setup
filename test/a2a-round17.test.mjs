// a2a-round17.test.mjs — review round 16 (simplification): the answer-request queue is DELETED; the reply CLI is lock-free and publishes ONE create-once,
// cycle-stamped answer inside the project; readers validate the stamp; only the worker heals. Hermetic (fake courier, no relay, no model).
//   node test/a2a-round17.test.mjs
// (a) no bridge-dir write at all  (b) stamped answer relayed on the current cycle  (c) stale-cycle answers (restart / rebind / release-attach between check and publish)
// are never relayed and do not block the new owner  (d) publish vs close: exactly one wins  (e) tombstone/marker still refuse  (f) crash between publish and consumption
// (g) main-era unstamped answers keep today's behaviour; plus the surviving round-14/15 behaviours (identity mismatch, remaining budget, close concludes only under the locks).
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync, chmodSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round17-'));
const BR = join(TMP, 'bridge'); const SESS = join(TMP, 'sessions'); mkdirSync(SESS, { recursive: true }); mkdirSync(BR, { recursive: true });
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
const bridgeDirs = () => [BR, join(BR, 'deliveries'), join(BR, 'state'), join(BR, 'state', 'locks'), join(BR, 'state', 'leases')].filter((d) => existsSync(d));
const chmodBridge = (mode) => { if (!IS_ROOT) for (const d of bridgeDirs()) chmodSync(d, mode); };
process.on('exit', () => { try { chmodBridge(0o700); } catch {} try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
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
const hex = (n) => createHash('sha256').update(`round17|${n}`).digest('hex');
const ME = process.pid; const PEER = 'a'.repeat(64); const SELF = 'b'.repeat(64); const OWNER = `sid-${ME}`;
const putSession = (sessionId) => writeFileSync(join(SESS, `${ME}.json`), JSON.stringify({ pid: ME, sessionId, name: 'fake-session', status: 'idle', cwd: '/x', kind: 'interactive' }));
const reset = () => { for (const f of [FAKE_LOG, FAKE_LOG + '.n', FAKE_INBOX, FAKE_CTL]) rmSync(f, { force: true }); };
const pointers = () => (existsSync(FAKE_INBOX) ? readFileSync(FAKE_INBOX, 'utf-8').trim().split('\n').filter(Boolean).length : 0);
let seq = 0; const iso = () => new Date().toISOString();
const setBinding = (proj, b) => { const id = JSON.parse(readFileSync(join(proj, '.claude/agent/identity.json'), 'utf-8')).public_key.slice(2); writeFileSync(join(proj, '.claude/agent/binding.json'), JSON.stringify({ id, state: 'active', epoch: 1, native_ref: OWNER, adapter: 'claude-headless', ...b })); };

function mkWorkerProject({ binding = true, answerTimeoutSec = 2, closeLockMs } = {}) {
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
  if (binding) setBinding(project, {});
  putSession(OWNER);
  new BridgeStore().mutateRegistry((r) => { r.sessions[selfHex] = { project, pid: ME, sessionId: OWNER, receiverClass: 'bypass', registeredAt: iso() }; });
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
const TRIP = join(TMP, 'tripwire.log');
const cliArgs = (args, trip) => [...(trip ? ['--import', join(HERE, 'lib/bridge-write-tripwire.mjs')] : []), join(REPO, 'lib/a2a-session.mjs'), ...args];
const cliEnv = (env) => ({ ...process.env, CLAUDE_CODE_MESSAGING_SOCKET: `/run/user/0/cc-socks/${ME}.sock`, TRIPWIRE_LOG: TRIP, ...env });
const cli = (args, input, env = {}, trip = false) => spawnSync('node', cliArgs(args, trip), { input, encoding: 'utf-8', env: cliEnv(env) });
const cliAsync = (args, input, env = {}) => new Promise((res) => { const c = spawn('node', cliArgs(args, false), { env: cliEnv(env), stdio: ['pipe', 'pipe', 'pipe'] }); let out = ''; let err = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; }); c.on('exit', (status) => res({ status, stdout: out, stderr: err })); c.stdin.end(input); });
const refOf = () => { const m = /\(id ([0-9a-f]{20}(?:\.[pb])?)\)/.exec(JSON.parse(readFileSync(FAKE_INBOX, 'utf-8').trim().split('\n').pop()).message); assert.ok(m, 'pointer text'); return m[1]; };
const adapterFor = (P, cfg = {}) => new SessionAdapter(cfg, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: inboxRootFor(P.project), lib: join(REPO, 'lib') });
function deliverManually(P, id, over = {}) {
  const st = new BridgeStore(); const put = st.ensureDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: 'cc', kind: 'a2a.message', prompt: 'peer text' });
  st.updateDelivery(put.rec.key, (r) => { r.state = 'delivered'; r.attempts = 1; r.owner = OWNER; r.sessionId = OWNER; r.deliveredAt = iso(); Object.assign(r, over); return r; });
  return { st, key: put.rec.key };
}
const ready = (P, n, over) => { const id = queueMsg(P, n); const d = deliverManually(P, id, over); mkdirSync(dirname(answerFileOf(P.project, id)), { recursive: true, mode: 0o700 });   /* (the adapter creates it in production) */ P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started'); return { id, ...d, af: answerFileOf(P.project, id) }; };
const observedFor = (rec, over = {}) => ({ owner: OWNER, epoch: 1, fence: BL.fenceOf(rec), reg: { pid: ME, sessionId: OWNER }, ...over });
const ans = (text) => ({ text, repliedAt: iso(), readAt: null, via: 'reply' });
const publish = (P, id, st, observed, text, waitMs = 0) => BL.publishSessionAnswer(st, { project: P.project, msgId: id, pubkey: P.selfHex, observed, answer: ans(text), waitMs });
const json = (f) => JSON.parse(readFileSync(f, 'utf-8'));
const temps = (af) => { try { return readdirSync(join(dirname(af), '.staging')); } catch { return []; } };   // round 21: staged temporaries live in session-answers/.staging only
// run `mutate` right after the CLI-side link (between "check+publish" and the post-publication check): the delivery/binding moves while the answer is being published
function afterLink(af, mutate, fn) { let done = false; const real = BL._setDirSyncForTest((d) => { if (!done && d === dirname(af)) { done = true; mutate(); } return real(d); }); try { return fn(); } finally { BL._setDirSyncForTest(real); } }
const holdLock = (name, ms) => {
  const readyF = join(TMP, `held-${++seq}`);
  const code = `import { Inbox } from ${JSON.stringify(join(REPO, 'lib/a2a-inbox.mjs'))}; import { writeFileSync } from 'node:fs'; const ib = new Inbox(${JSON.stringify(join(BR, 'state'))}); ib.withLock(${JSON.stringify(name)}, () => { writeFileSync(${JSON.stringify(readyF)}, '1'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms}); }, { timeoutMs: 20000 });`;
  const child = spawn('node', ['--input-type=module', '-e', code], { stdio: 'ignore', env: process.env });
  return { child, async up() { await waitFor(() => existsSync(readyF), 10000); return this; }, async release() { child.kill(); await sleep(250); rmSync(join(BR, 'state', 'locks', `${name}.lock`), { recursive: true, force: true }); } };
};
const lagMonitor = () => { let last = Date.now(); let max = 0; const iv = setInterval(() => { const now = Date.now(); max = Math.max(max, now - last - 50); last = now; }, 50); return { stop() { clearInterval(iv); return max; } }; };
const snapshotTree = (root) => { const out = []; const walk = (d) => { for (const n of readdirSync(d, { withFileTypes: true })) { const p = join(d, n.name); const s = statSync(p); out.push(`${p}|${s.ino}|${s.size}|${s.mtimeMs}`); if (n.isDirectory()) walk(p); } }; walk(root); return out.sort().join('\n'); };

console.log('== (a) the reply CLI needs NO bridge-dir write: no lock, no mkdir, nothing ==');
await t('R17-a: bridge dir unwritable (chmod 0500 + write tripwire): the reply is published (exit 0), not one write attempt under the bridge dir, the worker relays it', async () => {
  reset(); rmSync(TRIP, { force: true }); const P = mkWorkerProject({ answerTimeoutSec: 20 }); const id = queueMsg(P, 1);
  const bridge = await startBridge(); const w = await startWorker(P); await w.drain();
  try {
    const st = new BridgeStore(); const key = st.keyFor(id, P.selfHex);
    await waitFor(() => pointers() >= 1 && st.getDelivery(key)?.state === 'delivered', 12000); bridge.stop(); await sleep(150);
    const before = snapshotTree(BR); let r;
    chmodBridge(0o500); try { r = cli(['reply', refOf()], 'ANSWER-from-sandbox', {}, true); } finally { chmodBridge(0o700); }
    assert.equal(r.status, 0, `exit 0 expected, got ${r.status}: ${r.stderr}`);
    const out = JSON.parse(r.stdout.trim().split('\n').pop()); assert.equal(out.status, 'published'); assert.equal(out.published, true);
    assert.equal(existsSync(TRIP) ? readFileSync(TRIP, 'utf-8') : '', '', 'no write attempt under the bridge dir'); assert.equal(snapshotTree(BR), before, 'the bridge dir is byte-for-byte unchanged');
    const a = json(answerFileOf(P.project, id)); const rec = st.getDelivery(key);
    assert.deepEqual([a.cycle.inc, a.cycle.gen, a.owner, a.epoch], [rec.inc, rec.gen, OWNER, 1], 'stamped with the observed cycle and owner/epoch');
    assert.equal((statSync(answerFileOf(P.project, id)).mode & 0o777), 0o600, 'mode 0600');
    await waitFor(() => ['finished', 'reply_queued', 'replied'].includes(stateOf(P, id)), 12000);
  } finally { w.stop(); bridge.stop(); }
});
await t('R17-a: the tripwire itself works (a bridge-dir write from a preloaded process is caught)', () => {
  rmSync(TRIP, { force: true });
  const r = spawnSync('node', ['--import', join(HERE, 'lib/bridge-write-tripwire.mjs'), '--input-type=module', '-e', `import { mkdirSync } from 'node:fs'; try { mkdirSync(${JSON.stringify(join(BR, 'x-probe'))}); } catch (e) { console.log(e.code); }`], { encoding: 'utf-8', env: { ...process.env, TRIPWIRE_LOG: TRIP } });
  assert.match(r.stdout, /EACCES/); assert.match(readFileSync(TRIP, 'utf-8'), /mkdirSync/);
});

console.log('== (b) a stamped answer is relayed on the current cycle ==');
await t('R17-b: publishSessionAnswer stamps (inc, gen, tok, owner); readAnswer / answerStatus / reconcile accept it; the waiter completes with it', async () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 10); const rec = st.getDelivery(key);
  const r = publish(P, id, st, observedFor(rec), 'stamped-ok'); assert.equal(r.status, 'published', JSON.stringify(r));
  assert.deepEqual(json(af).cycle, { inc: rec.inc, gen: rec.gen, tok: rec.tok, owner: OWNER });
  const ad = adapterFor(P); assert.equal(ad.readAnswer(id).text, 'stamped-ok'); assert.equal(BL.answerStatus(af, P.project, rec), 'answered');
  assert.equal(ad.reconcile({ msgId: id }).text, 'stamped-ok');
  const res = await ad.awaitAnswer({ msgId: id, timeoutMs: 3000 }); assert.equal(res.status, 'completed'); assert.equal(res.text, 'stamped-ok'); ad.close();
  assert.deepEqual(temps(af), [], 'no staged temp left behind');
});
await t('R17-b: a class-fallback / recovery re-claim within the cycle (new tok, same gen) does not invalidate the answer', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key } = ready(P, 11); const rec = st.getDelivery(key);
  assert.equal(publish(P, id, st, observedFor(rec), 'tok-ok').status, 'published');
  st.casDelivery(key, () => true, (r) => { BL.newTok(r); return r; }); assert.notEqual(st.getDelivery(key).tok, rec.tok);
  assert.equal(adapterFor(P).readAnswer(id).text, 'tok-ok');
});

console.log('== (c) a stale-cycle stamped answer is never relayed and never blocks the new owner ==');
async function staleCase(P, n, mutate, newObserved) {
  const { id, st, key, af } = ready(P, n); const rec = st.getDelivery(key);
  const r = afterLink(af, () => mutate(st, key), () => publish(P, id, st, observedFor(rec), 'OLD-cycle-answer'));
  assert.equal(r.status, 'uncertain', `the racing publisher is told (uncertain, not "will not be sent"): ${JSON.stringify(r)}`);
  const ad = adapterFor(P); const cur = st.getDelivery(key);
  assert.equal(ad.readAnswer(id), null, 'never read as an answer'); assert.equal(BL.answerStatus(af, P.project, cur), 'open', 'the bridge sees an open window (re-points)');
  assert.notEqual(ad.reconcile({ msgId: id }).completed, true, 'reconcile does not complete from it');
  st.updateDelivery(key, (x) => { x.state = 'delivered'; x.attempts = 1; x.deliveredAt = iso(); return x; });   // the new cycle's pointer landed
  const obs2 = newObserved(st.getDelivery(key));
  assert.equal(publish(P, id, st, obs2, 'NEW', 0).status, 'busy', 'the stale occupant blocks the create-once link until the worker clears it (CLI: exit 5, nothing recorded)');
  assert.equal(ad.healIfStale(id), true, 'the worker (both locks) quarantines it');
  assert.ok(readdirSync(join(dirname(af), '.quarantine')).some((x) => x.startsWith(`${id}.json.stale-`)), 'kept as a .stale copy (quarantine directory)');
  const r2 = publish(P, id, st, obs2, 'NEW-owner-answer'); assert.equal(r2.status, 'published', JSON.stringify(r2));
  const res = await ad.awaitAnswer({ msgId: id, timeoutMs: 3000 }); ad.close(); assert.equal(res.status, 'completed'); assert.equal(res.text, 'NEW-owner-answer', 'only the new answer is relayed');
}
await t('R17-c: delivery RESTART between check and publish', async () => {
  reset(); const P = mkWorkerProject();
  await staleCase(P, 20, (st, key) => st.updateDelivery(key, (x) => restartCycle(x, 'restarted_after_closed_window', OWNER)), (d) => observedFor(d));
});
await t('R17-c: REBIND to another session between check and publish (cycle restarted for the new owner)', async () => {
  reset(); const P = mkWorkerProject();
  await staleCase(P, 21, (st, key) => {
    setBinding(P.project, { native_ref: 'sid-B', epoch: 2 }); st.mutateRegistry((r) => { r.sessions[P.selfHex].sessionId = 'sid-B'; });
    st.updateDelivery(key, (x) => restartCycle(x, 'restarted_after_owner_change', 'sid-B'));
  }, (d) => observedFor(d, { owner: 'sid-B', epoch: 2, reg: { pid: ME, sessionId: 'sid-B' } }));
});
await t('R17-c: RELEASE + ATTACH (epoch change, same session, same cycle) between check and publish', async () => {
  reset(); const P = mkWorkerProject();
  await staleCase(P, 22, () => setBinding(P.project, { epoch: 2 }), (d) => observedFor(d, { epoch: 2 }));
});
await t('R17-c: the real CLI waits for the worker\'s heal: a stale occupant + a running answer wait -> the reply is published (exit 0) and relayed', async () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 23); const rec = st.getDelivery(key);
  writeFileSync(af, JSON.stringify({ ...ans('OLD'), owner: OWNER, epoch: 1, cycle: { inc: rec.inc, gen: rec.gen - 1, tok: null, owner: OWNER } }));   // stamped with an OLDER cycle
  const ad = adapterFor(P, { answerTimeoutSec: 20 }); const wait = ad.awaitAnswer({ msgId: id, timeoutMs: 20000 });
  const r = await cliAsync(['reply', id.slice(0, 20)], 'NEW-via-cli', { A2A_SESSION_STALE_WAIT_MS: '10000' });
  assert.equal(r.status, 0, `${r.status}: ${r.stderr}`); const res = await wait; ad.close(); assert.equal(res.status, 'completed'); assert.equal(res.text, 'NEW-via-cli');
});
await t('R17-c: without a worker to heal it, the CLI exits 5 BUSY after its wait and records nothing', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 24); const rec = st.getDelivery(key);
  const old = JSON.stringify({ ...ans('OLD'), owner: OWNER, epoch: 1, cycle: { inc: 'f'.repeat(16), gen: rec.gen, tok: null, owner: OWNER } }); writeFileSync(af, old);
  const r = cli(['reply', id.slice(0, 20)], 'NEW', { A2A_SESSION_STALE_WAIT_MS: '600' });
  assert.equal(r.status, 5, `${r.status}: ${r.stderr}`); assert.equal(JSON.parse(r.stdout.trim().split('\n').pop()).busy, true); assert.equal(readFileSync(af, 'utf-8'), old, 'nothing changed');
  assert.deepEqual(temps(af), []);
});

console.log('== (d) publish vs close: exactly one wins, the loser exits 3/4 with no partial state ==');
await t('R17-d: close first -> CLI exit 3 (tombstone untouched); CLI first -> close returns false and the answer is relayed', async () => {
  reset(); const P = mkWorkerProject();
  const A = ready(P, 30); assert.equal(A.st.closeWindow({ msgId: A.id, pubkey: P.selfHex, project: P.project, cycle: BL.fenceOf(A.st.getDelivery(A.key)), isClosed: () => false }), true);
  const r1 = cli(['reply', A.id.slice(0, 20)], 'too-late'); assert.equal(r1.status, 3, r1.stderr); assert.equal(json(A.af).tombstone, true);
  const B = ready(P, 31); const r2 = cli(['reply', B.id.slice(0, 20)], 'first'); assert.equal(r2.status, 0, r2.stderr);
  assert.equal(B.st.closeWindow({ msgId: B.id, pubkey: P.selfHex, project: P.project, cycle: BL.fenceOf(B.st.getDelivery(B.key)), isClosed: () => false }), false);
  assert.equal(adapterFor(P).readAnswer(B.id).text, 'first');
});
await t('R17-d: concurrent CLI reply vs closeWindow (8 races): exactly one of {answer, tombstone}; outcomes agree; no temp files', async () => {
  reset(); const P = mkWorkerProject(); const seen = new Set();
  for (let i = 0; i < 8; i++) {
    const { id, st, key, af } = ready(P, 40 + i); const cycle = BL.fenceOf(st.getDelivery(key));
    const pc = cliAsync(['reply', id.slice(0, 20)], `race-${i}`); await sleep(40 + (i * 37) % 160);
    let closed; for (;;) { try { closed = st.closeWindow({ msgId: id, pubkey: P.selfHex, project: P.project, cycle, isClosed: () => false }); break; } catch { await sleep(20); } }
    const r = await pc; const f = json(af);
    if (closed === true) { assert.equal(f.tombstone, true); assert.equal(r.status, 3, `close won but CLI said ${r.status}: ${r.stdout}${r.stderr}`); seen.add('close'); }
    else { assert.equal(closed, false); assert.equal(f.text, `race-${i}`); assert.equal(r.status, 0, r.stderr); assert.equal(adapterFor(P).readAnswer(id).text, `race-${i}`); seen.add('publish'); }
    assert.deepEqual(temps(af), [], 'no partial state');
  }
  assert.ok(seen.size >= 1);
});

console.log('== (e) a tombstone / closed marker / closed inbox still prevents late replies ==');
await t('R17-e: current-cycle tombstone -> exit 3; current-cycle .closed marker -> exit 3; an older cycle\'s tombstone does not refuse (healed, then published)', async () => {
  reset(); const P = mkWorkerProject();
  const A = ready(P, 50); const ra = A.st.getDelivery(A.key); writeFileSync(A.af, JSON.stringify({ tombstone: true, closedAt: iso(), inc: ra.inc, gen: ra.gen }));
  assert.equal(cli(['reply', A.id.slice(0, 20)], 'late').status, 3); assert.equal(json(A.af).tombstone, true);
  const B = ready(P, 51); const rb = B.st.getDelivery(B.key); writeFileSync(BL.closedMarkerOf(B.af), JSON.stringify({ closedAt: iso(), inc: rb.inc, gen: rb.gen }));
  assert.equal(cli(['reply', B.id.slice(0, 20)], 'late').status, 3); assert.equal(existsSync(B.af), false);
  const C = ready(P, 52); const rc = C.st.getDelivery(C.key); writeFileSync(C.af, JSON.stringify({ tombstone: true, closedAt: iso(), inc: rc.inc, gen: rc.gen - 1 }));
  const ad = adapterFor(P, { answerTimeoutSec: 20 }); const wait = ad.awaitAnswer({ msgId: C.id, timeoutMs: 20000 });
  const r = await cliAsync(['reply', C.id.slice(0, 20)], 'after-heal', { A2A_SESSION_STALE_WAIT_MS: '10000' }); assert.equal(r.status, 0, r.stderr);
  const res = await wait; ad.close(); assert.equal(res.text, 'after-heal');
});
await t('R17-e: a terminal inbox (ambiguous) refuses the reply; nothing is written', () => {
  reset(); const P = mkWorkerProject(); const { id, af } = ready(P, 53); P.ib.stage(id, 'ambiguous', { reason: 'timeout:x' });
  const r = cli(['reply', id.slice(0, 20)], 'late'); assert.notEqual(r.status, 0); assert.equal(existsSync(af), false);
});

console.log('== (f) crash between publish and consumption ==');
await t('R17-f: an answer published while the worker is down is consumed after restart (fresh adapter: reconcile + wait), a stray staged temp is ignored', async () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 60);
  mkdirSync(join(dirname(af), '.staging'), { recursive: true, mode: 0o700 }); writeFileSync(join(dirname(af), '.staging', `${id}.json.999.${'a'.repeat(12)}`), '{"text":"partial');   // a publisher crashed after staging: never at the answer path
  assert.equal(publish(P, id, st, observedFor(st.getDelivery(key)), 'survives-crash').status, 'published');
  const ad = adapterFor(P); const rc = ad.reconcile({ msgId: id }); assert.deepEqual([rc.found, rc.completed, rc.text], [true, true, 'survives-crash']);
  const res = await ad.awaitAnswer({ msgId: id, timeoutMs: 2000 }); ad.close(); assert.equal(res.text, 'survives-crash');
});

console.log('== (g) main-era (unstamped) answers keep today\'s behaviour ==');
await t('R17-g: a record without `inc` -> unstamped answer; it stays valid after the record later gains an inc; unstamped older-epoch answers keep the <= rule, stamped ones need the exact epoch', () => {
  reset(); const P = mkWorkerProject(); const st = new BridgeStore(); const id = queueMsg(P, 70); P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started'); const key = st.keyFor(id, P.selfHex); const af = answerFileOf(P.project, id);
  writeFileSync(st.dpath(key), JSON.stringify({ key, msgId: id, pubkey: P.selfHex, project: P.project, kind: 'a2a.message', state: 'delivered', attempts: 1, owner: OWNER, sessionId: OWNER, deliveredAt: iso(), nextAttemptAt: 0, createdAt: iso(), events: [] }));
  const r = publish(P, id, st, observedFor(st.getDelivery(key)), 'main-era'); assert.equal(r.status, 'published', JSON.stringify(r)); assert.equal(json(af).cycle, undefined, 'not stamped');
  st.casDelivery(key, () => true, (x) => x); assert.equal(typeof st.getDelivery(key).inc, 'string');
  assert.equal(adapterFor(P).readAnswer(id).text, 'main-era', 'still relayed (unstamped answers are never cycle-stale)');
  setBinding(P.project, { epoch: 3 }); const rec = st.getDelivery(key);
  assert.equal(BL.answerValidity(P.project, { text: 'x', owner: OWNER, epoch: 1 }, rec), 'valid', 'unstamped: 1 <= epoch <= binding epoch (R9-H unchanged)');
  assert.equal(BL.answerValidity(P.project, { text: 'x', owner: OWNER, epoch: 1, cycle: { inc: rec.inc, gen: BL.genOf(rec), tok: null, owner: OWNER } }, rec), 'foreign', 'stamped: exact epoch');
  assert.equal(BL.answerValidity(P.project, { text: 'x', owner: OWNER, epoch: 3, cycle: { inc: rec.inc, gen: rec.gen } }, undefined), 'unverifiable', 'no cycle context: a stamped answer is never trusted');
});

console.log('== surviving round-14/15 behaviours ==');
await t('R17-S1 (was R14-6): a binding for ANOTHER identity makes the answer unpublishable', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 80); setBinding(P.project, { id: 'd'.repeat(64) });
  const r = publish(P, id, st, observedFor(st.getDelivery(key)), 'x'); assert.deepEqual([r.status, r.reason], ['refused', 'binding_identity_mismatch']); assert.equal(existsSync(af), false);
});
await t('R17-S2 (was R14-8): awaitAnswer with 1 s left and a 900 s configured window waits ~1 s', async () => {
  reset(); const P = mkWorkerProject(); const { id } = ready(P, 81); const ad = adapterFor(P, { answerTimeoutSec: 900, closeLockMs: 300 }); const t0 = Date.now();
  const res = await Promise.race([ad.awaitAnswer({ msgId: id, timeoutMs: 1000 }), sleep(6000).then(() => 'hung')]); ad.close();
  assert.notEqual(res, 'hung'); assert.equal(res.status, 'unanswered'); assert.ok(Date.now() - t0 < 5500);
});
await t('R17-S3 (was R14-1/R15-8): a closer that cannot get the locks concludes nothing, keeps the event loop responsive, writes no marker, and closes once it holds them', async () => {
  reset(); const P = mkWorkerProject(); const { id, key, af } = ready(P, 82); const ad = adapterFor(P, { closeLockMs: 100 });
  const h = await holdLock(`d-${key}`, 30000).up(); let settled = null; const lag = lagMonitor();
  const p = ad.awaitAnswer({ msgId: id, timeoutMs: 300 }).then((r) => { settled = r; return r; });
  await sleep(2500); const max = lag.stop();
  try { assert.equal(settled, null, 'unresolved while the locks are held'); assert.equal(existsSync(af), false, 'no tombstone / marker without the locks'); assert.ok(max < 600, `event loop blocked ${max} ms`); }
  finally { await h.release(); }
  const res = await Promise.race([p, sleep(8000).then(() => 'hung')]); ad.close();
  assert.equal(res.status, 'unanswered'); assert.equal(json(af).tombstone, true);
});
await t('R17-S4: the deleted queue machinery stays deleted; the CLI takes no lock and no bridge write primitive', () => {
  const lib = ['a2a-bridge-lib.mjs', 'a2a-session.mjs', 'a2a-adapters/session.mjs', 'a2a-worker.mjs', 'a2a-bridge.mjs'].map((f) => readFileSync(join(REPO, 'lib', f), 'utf-8')).join('\n');
  for (const s of ['session-answer-requests', 'promoteAnswerRequest', 'sweepRequests', 'queueAnswerRequest', 'listRequestDir', 'recoverClaims', 'drainTrash', 'boundRejected', 'recordRejection', 'claimExact', 'markClosing', '.closing', 'publishAnswer(', 'lockUnavailable']) assert.ok(!lib.includes(s), `still present: ${s}`);
  const cliSrc = readFileSync(join(REPO, 'lib/a2a-session.mjs'), 'utf-8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.doesNotMatch(cliSrc, /\b(withLock|withBoth|healWindow|closeWindow|mutateRegistry|casDelivery|updateDelivery|ensureDelivery|writeFileSync|renameSync|unlinkSync|mkdirSync)\s*\(/);
  const doc = readFileSync(join(REPO, 'docs/a2a-identity-model.md'), 'utf-8') + readFileSync(join(REPO, 'docs/a2a-bridge.md'), 'utf-8') + readFileSync(join(REPO, 'claude_conf/skills/a2a/SKILL.md'), 'utf-8');
  assert.match(doc, /Review round 16 \(simplification\)/); assert.doesNotMatch(readFileSync(join(REPO, 'claude_conf/skills/a2a/SKILL.md'), 'utf-8'), /"queued"|request_queue_full|answer-request/i);
});

console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
