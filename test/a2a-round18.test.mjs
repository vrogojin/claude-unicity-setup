// a2a-round18.test.mjs - review round 17 fixes of the lock-free stamped reply. Hermetic (fake courier, no relay, no model). node test/a2a-round18.test.mjs
// 1 one read/one decision  2 writer stamped (legacy too)  3/8 post-link failure = UNCERTAIN (exit 6)  4 exit codes 3 vs 2  5 docs  6 heal in pointer wait + debris sweep  7 read-only store + async tripwire
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync, chmodSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round18-'));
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
const hex = (n) => createHash('sha256').update(`round18|${n}`).digest('hex');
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
const temps = (af) => readdirSync(dirname(af)).filter((n) => n.startsWith('.tmp.'));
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

import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, resolve } from 'node:path';
const wf = fs.writeFileSync.bind(fs);   // un-wrapped writers for the test's own manipulation
const countReads = (af, fn, onFirst) => {
  const orig = fs.readFileSync; let n = 0;
  fs.readFileSync = function (p, ...a) { const r = orig.call(this, p, ...a); if (String(p) === af) { n++; if (n === 1 && onFirst) onFirst(); } return r; }; syncBuiltinESMExports();
  try { fn(); } finally { fs.readFileSync = orig; syncBuiltinESMExports(); }
  return n;
};
const inboxFile = (P, id) => join(P.project, '.claude', 'agent', 'a2a', 'inbox', `${id}.json`);
const setInboxState = (P, id, state) => { const f = inboxFile(P, id); const j = json(f); j.state = state; wf(f, JSON.stringify(j)); };
// the CLI, with the delivery/inbox/binding moved AFTER its validation but BEFORE its publish (the stdin gap), by `mutate`
const gapCli = (P, id, mutate, env = {}) => new Promise((res) => {
  const c = spawn('node', cliArgs(['reply', id.slice(0, 20)], false), { env: cliEnv(env), stdio: ['pipe', 'pipe', 'pipe'] }); let out = ''; let err = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; }); c.on('exit', (status) => res({ status, stdout: out, stderr: err }));
  setTimeout(() => { try { mutate(); } finally { c.stdin.end('late answer'); } }, 1500);
});

console.log('== 1. one read, one decision ==');
await t('R18-1: readAnswer returns the object the validity decision was made on (the path is read ONCE; a swap after the read is not returned)', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 100); const rec = st.getDelivery(key);
  assert.equal(publish(P, id, st, observedFor(rec), 'first').status, 'published');
  const swapped = JSON.stringify({ ...ans('SECOND'), owner: OWNER, epoch: 1, cycle: json(af).cycle });
  const ad = adapterFor(P); let got; const n = countReads(af, () => { got = ad.readAnswer(id); }, () => wf(af, swapped));
  assert.equal(n, 1, `answer path read ${n} times`); assert.equal(got.text, 'first', 'the validated bytes, not the swapped ones');
});
await t('R18-1: reconcile decides from ONE read of the answer path', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 101); publish(P, id, st, observedFor(st.getDelivery(key)), 'x');
  const ad = adapterFor(P); let r; const n = countReads(af, () => { r = ad.reconcile({ msgId: id }); }); assert.equal(n, 1, `read ${n} times`); assert.equal(r.completed, true);
});

console.log('== 2. the writer is always stamped, legacy (binding-less) projects too ==');
await t('R18-2: legacy project: the answer carries owner; a delivery whose session changed without an (inc, gen) change ends the answer', () => {
  reset(); const P = mkWorkerProject({ binding: false }); const { id, st, key, af } = ready(P, 110);
  const r = publish(P, id, st, observedFor(st.getDelivery(key), { epoch: null }), 'A-answer'); assert.equal(r.status, 'published', JSON.stringify(r));
  const a = json(af); assert.equal(a.owner, OWNER, 'writer stamped'); assert.equal(a.epoch, undefined); assert.equal(a.cycle.owner, OWNER);
  const ad = adapterFor(P); assert.equal(ad.readAnswer(id).text, 'A-answer');
  st.updateDelivery(key, (x) => { x.owner = undefined; x.sessionId = 'sid-B'; return x; });   // B took over the registration; the delivery names B; (inc, gen) unchanged
  assert.equal(BL.answerValidity(P.project, a, st.getDelivery(key)), 'stale'); assert.equal(ad.readAnswer(id), null); assert.equal(BL.answerStatus(af, P.project, st.getDelivery(key)), 'open');
});
await t('R18-2: legacy project: a delivery owned by another session refuses the publish (delivery_owner_changed)', () => {
  reset(); const P = mkWorkerProject({ binding: false }); const { id, st, key, af } = ready(P, 111, { owner: 'sid-B', sessionId: 'sid-B' });
  const r = publish(P, id, st, observedFor(st.getDelivery(key), { epoch: null }), 'x'); assert.deepEqual([r.status, r.reason], ['refused', 'delivery_owner_changed']); assert.equal(existsSync(af), false);
});
await t('R18-2: legacy project: A stages while B takes over; A links and neither the post-check nor a reader accepts it', () => {
  reset(); const P = mkWorkerProject({ binding: false }); const { id, st, key, af } = ready(P, 112); const rec = st.getDelivery(key);
  const r = afterLink(af, () => st.updateDelivery(key, (x) => { x.owner = undefined; x.sessionId = 'sid-B'; return x; }), () => publish(P, id, st, observedFor(rec, { epoch: null }), 'A-late'));
  assert.equal(r.status, 'uncertain', JSON.stringify(r)); assert.equal(adapterFor(P).readAnswer(id), null, 'never relayed');
});

console.log('== 3/8. a failed post-check is UNCERTAIN, never "will NOT be sent" ==');
await t('R18-3: release+attach (same session, new epoch) right after the link -> uncertain (the single documented residual race), the answer stays on disk', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 120); const rec = st.getDelivery(key);
  const r = afterLink(af, () => setBinding(P.project, { epoch: 2 }), () => publish(P, id, st, observedFor(rec), 'maybe'));
  assert.equal(r.status, 'uncertain', JSON.stringify(r)); assert.match(r.reason, /after_publish/); assert.equal(json(af).text, 'maybe');
});
await t('R18-3: real CLI: the inbox goes terminal (ambiguous) right after the link -> exit 6 UNCERTAIN, no "will NOT be sent", answer still on disk', () => {
  reset(); const P = mkWorkerProject(); const { id, af } = ready(P, 121);
  const r = spawnSync('node', ['--import', join(HERE, 'lib/after-link-mutate.mjs'), join(REPO, 'lib/a2a-session.mjs'), 'reply', id.slice(0, 20)], { input: 'ANS', encoding: 'utf-8', env: cliEnv({ AFTER_LINK_INBOX: inboxFile(P, id), AFTER_LINK_STATE: 'ambiguous' }) });
  assert.equal(r.status, 6, `${r.status}: ${r.stderr}`); const out = JSON.parse(r.stdout.trim().split('\n').pop()); assert.deepEqual([out.uncertain, out.published, out.ok], [true, true, false]);
  assert.match(r.stderr, /UNCERTAIN/); assert.match(r.stderr, /Do NOT resend/); assert.doesNotMatch(r.stderr, /will NOT be sent/); assert.equal(json(af).text, 'ANS');
  assert.equal(cli(['reply', id.slice(0, 20)], 'again').status, 3, 'resending is refused (the message is terminal now)');
});
await t('R18-3: real CLI: consumption evidence (the worker already took the answer: inbox reply_queued with the matching recorded answer hash) -> exit 0 published', () => {
  reset(); const P = mkWorkerProject(); const { id } = ready(P, 122);
  const r = spawnSync('node', ['--import', join(HERE, 'lib/after-link-mutate.mjs'), join(REPO, 'lib/a2a-session.mjs'), 'reply', id.slice(0, 20)], { input: 'ANS', encoding: 'utf-8', env: cliEnv({ AFTER_LINK_INBOX: inboxFile(P, id), AFTER_LINK_STATE: 'reply_queued', AFTER_LINK_ANSWER_SHA: createHash('sha256').update('ANS').digest('hex').slice(0, 12) }) });
  assert.equal(r.status, 0, `${r.status}: ${r.stderr}`); assert.equal(JSON.parse(r.stdout.trim().split('\n').pop()).status, 'published');
});

console.log('== 4. exit codes: cycle/window refusals are 3, identity/access refusals are 2 ==');
await t('R18-4: a delivery cycle change BEFORE the link -> exit 3 (not "no such message" 2), with new-pointer guidance', async () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 130);
  const r = await gapCli(P, id, () => st.updateDelivery(key, (x) => restartCycle(x, 'restarted_after_closed_window', OWNER)));
  assert.equal(r.status, 3, `${r.status}: ${r.stderr}`); assert.match(r.stderr, /new pointer/); assert.equal(existsSync(af), false);
});
await t('R18-4: the inbox going terminal BEFORE the link -> exit 3', async () => {
  reset(); const P = mkWorkerProject(); const { id, af } = ready(P, 131);
  const r = await gapCli(P, id, () => setInboxState(P, id, 'ambiguous')); assert.equal(r.status, 3, `${r.status}: ${r.stderr}`); assert.equal(existsSync(af), false);
});
await t('R18-4: a binding owner change BEFORE the link stays an identity refusal -> exit 2', async () => {
  reset(); const P = mkWorkerProject(); const { id, af } = ready(P, 132);
  const r = await gapCli(P, id, () => setBinding(P.project, { native_ref: 'sid-B', epoch: 2 })); assert.equal(r.status, 2, `${r.status}: ${r.stderr}`); assert.equal(existsSync(af), false);
});

console.log('== 6. heal during the pointer wait; debris sweep ==');
await t('R18-6: a stale occupant that appears while the adapter waits for the POINTER is healed (the CLI is not pushed to exit 5)', async () => {
  reset(); const P = mkWorkerProject(); const id = queueMsg(P, 140); const ad = adapterFor(P, { deliveryTimeoutSec: 30 }); const st = new BridgeStore(); const key = st.keyFor(id, P.selfHex);
  const pending = ad.runTurn({ prompt: 'peer text', msgId: id, onStarted() {}, timeoutMs: 20000, meta: { peer: 'cc', kind: 'a2a.message' }, guard: () => true });
  await waitFor(() => st.getDelivery(key)); P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started');
  const rec = st.updateDelivery(key, (r) => { r.state = 'sending'; r.attempts = 1; r.owner = OWNER; r.sessionId = OWNER; return r; });   // pointer being sent, not confirmed yet
  wf(answerFileOf(P.project, id), JSON.stringify({ ...ans('OLD'), owner: OWNER, epoch: 1, cycle: { inc: rec.inc, gen: rec.gen - 1, tok: null, owner: OWNER } }));
  const r = await cliAsync(['reply', id.slice(0, 20)], 'NEW', { A2A_SESSION_STALE_WAIT_MS: '8000' }); assert.equal(r.status, 0, `${r.status}: ${r.stderr}`);
  const res = await pending; ad.close(); assert.equal(res.status, 'pending');
});
await t('R18-6: aged .tmp.* and .stale-* debris is removed under d->A (bounded per call, exact incarnation, fresh files kept)', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 150); const dir = dirname(af); const old = new Date(Date.now() - 7200000); const rec = st.getDelivery(key);
  const prevTtl = process.env.A2A_ANSWER_DEBRIS_TTL_MS; process.env.A2A_ANSWER_DEBRIS_TTL_MS = '3600000';
  try {
    for (let i = 0; i < 25; i++) { const f = join(dir, `.tmp.1.${String(i).padStart(12, '0')}`); wf(f, 'answer text'); fs.utimesSync(f, old, old); }
    wf(join(dir, '.tmp.2.fresh'), 'x'); const oldStale = `${basename(af)}.stale-${old.getTime()}-abcd.deadbeef-g1`; wf(join(dir, oldStale), 'old answer'); const freshStale = `${basename(af)}.stale-${Date.now()}-abcd`; wf(join(dir, freshStale), 'fresh');
    const debris = () => readdirSync(dir).filter((n) => n.startsWith('.tmp.') || n.includes('.stale-'));
    assert.equal(st.sweepAnswerDebris({ msgId: id, pubkey: P.selfHex, project: P.project, inc: 'f'.repeat(16) }), 0, 'another incarnation: nothing removed'); assert.equal(debris().length, 28);
    const ad = adapterFor(P); ad.healIfStale(id); const left = debris().length; assert.ok(left < 28 && left >= 28 - 20, `bounded sweep removed ${28 - left}`);
    for (let i = 0; i < 4; i++) { ad._lastSweep = 0; ad.healIfStale(id); }
    assert.deepEqual(debris().sort(), ['.tmp.2.fresh', freshStale].sort(), 'only the aged files are gone'); assert.equal(st.getDelivery(key).inc, rec.inc);
  } finally { if (prevTtl === undefined) delete process.env.A2A_ANSWER_DEBRIS_TTL_MS; else process.env.A2A_ANSWER_DEBRIS_TTL_MS = prevTtl; }
});

console.log('== 7. the CLI uses a READ-ONLY bridge store ==');
await t('R18-7: bridge root missing: the CLI exits 2 (no such message), creates nothing, attempts no write (tripwire)', () => {
  rmSync(TRIP, { force: true }); const root = join(TMP, 'absent-parent', 'bridge');
  const r = cli(['reply', 'a'.repeat(20)], 'x', { A2A_BRIDGE_DIR: root }, true);
  assert.equal(r.status, 2, `${r.status}: ${r.stderr}`); assert.equal(existsSync(join(TMP, 'absent-parent')), false, 'nothing was created'); assert.equal(existsSync(TRIP) ? readFileSync(TRIP, 'utf-8') : '', '');
});
await t('R18-7: BridgeStore({readOnly}) never creates the root and refuses every mutation primitive', () => {
  const root = join(TMP, 'ro-root'); const s = new BridgeStore(root, { readOnly: true });
  assert.equal(existsSync(root), false); assert.deepEqual(s.registry().sessions, {}); assert.equal(s.getDelivery(`${'a'.repeat(64)}.${'b'.repeat(16)}`), null);
  assert.throws(() => s.ib, (e) => e.code === 'E_READONLY'); assert.throws(() => s.mutateRegistry(() => {}), (e) => e.code === 'E_READONLY'); assert.equal(existsSync(root), false);
});
await t('R18-7: the write tripwire also catches the callback and fs.promises write paths; the CLI source has no async write path', () => {
  rmSync(TRIP, { force: true });
  const code = `import fs from 'node:fs'; const out = [];
    const p = (x) => String(x.code || x);
    try { await fs.promises.mkdir(${JSON.stringify(join(BR, 'p1'))}); out.push('promise-mkdir-allowed'); } catch (e) { out.push(p(e)); }
    try { await fs.promises.writeFile(${JSON.stringify(join(BR, 'p2'))}, 'x'); out.push('promise-write-allowed'); } catch (e) { out.push(p(e)); }
    await new Promise((r) => fs.mkdir(${JSON.stringify(join(BR, 'p3'))}, (e) => { out.push(e ? p(e) : 'cb-mkdir-allowed'); r(); }));
    await new Promise((r) => fs.writeFile(${JSON.stringify(join(BR, 'p4'))}, 'x', (e) => { out.push(e ? p(e) : 'cb-write-allowed'); r(); }));
    await new Promise((r) => fs.open(${JSON.stringify(join(BR, 'p5'))}, 'w', (e) => { out.push(e ? p(e) : 'cb-open-allowed'); r(); }));
    await new Promise((r) => fs.rename(${JSON.stringify(join(BR, 'p6'))}, ${JSON.stringify(join(TMP, 'p6'))}, (e) => { out.push(e ? p(e) : 'cb-rename-allowed'); r(); }));
    console.log(out.join(','));`;
  const r = spawnSync('node', ['--import', join(HERE, 'lib/bridge-write-tripwire.mjs'), '--input-type=module', '-e', code], { encoding: 'utf-8', env: { ...process.env, TRIPWIRE_LOG: TRIP } });
  assert.equal(r.stdout.trim(), 'EACCES,EACCES,EACCES,EACCES,EACCES,EACCES', r.stderr); for (const n of ['p1', 'p2', 'p3', 'p4', 'p5']) assert.equal(existsSync(join(BR, n)), false);
  const cliSrc = readFileSync(join(REPO, 'lib/a2a-session.mjs'), 'utf-8').split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  assert.doesNotMatch(cliSrc, /fs\/promises|\.promises|\b(writeFile|appendFile|mkdir|rename|link|createWriteStream)\s*\(/);
});

console.log('== 5. docs ==');
await t('R18-5: the identity-model doc has ONE current canonical writer table; the old tables are marked superseded; no "will NOT be sent" for a post-link failure', () => {
  const d = readFileSync(join(REPO, 'docs/a2a-identity-model.md'), 'utf-8');
  assert.match(d, /Current canonical writer table/); assert.ok((d.match(/SUPERSEDED/g) || []).length >= 2, 'old writer tables marked superseded');
  const i = d.indexOf('Review round 17'); assert.ok(i > 0); const cur = d.slice(i);
  assert.doesNotMatch(cur.split('Current canonical writer table')[1].split('6. **Heal')[0], /markClosing|publishAnswer\b|every window mutator holds d/, 'the current table lists no deleted writer');
  assert.doesNotMatch(d, /exit 3, "will NOT be sent"/);
});
await t('R18-5: SKILL.md documents every reply exit code (0-6) exactly once', () => {
  const sk = readFileSync(join(REPO, 'claude_conf/skills/a2a/SKILL.md'), 'utf-8');
  for (const c of [0, 1, 2, 3, 4, 5, 6]) assert.equal((sk.match(new RegExp(`^\\| ${c} \\|`, 'gm')) || []).length, 1, `exit ${c}`);
  assert.match(sk, /\| 6 \| UNCERTAIN/); assert.match(sk, /Do NOT resend/);
});

console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
