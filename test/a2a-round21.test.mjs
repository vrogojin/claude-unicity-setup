// a2a-round21.test.mjs - review round 20 fixes. Hermetic. node test/a2a-round21.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync, chmodSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round21-'));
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
const hex = (n) => createHash('sha256').update(`round21|${n}`).digest('hex');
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
// the CLI, with the delivery/inbox/binding moved AFTER its validation but BEFORE its publish (the stdin gap), by `mutate`
const gapCli = (P, id, mutate, env = {}) => new Promise((res) => {
  const c = spawn('node', cliArgs(['reply', id.slice(0, 20)], false), { env: cliEnv(env), stdio: ['pipe', 'pipe', 'pipe'] }); let out = ''; let err = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; }); c.on('exit', (status) => res({ status, stdout: out, stderr: err }));
  setTimeout(() => { try { mutate(); } finally { c.stdin.end('late answer'); } }, 1500);
});

const postWith = (P, n, mutateInbox, over) => {   // publish, then (right after the link) change the inbox record; -> publish result
  const { id, st, key, af } = ready(P, n, over); const rec = st.getDelivery(key);
  return { id, st, key, af, r: afterLink(af, () => mutateInbox(inboxFile(P, id), id), () => publish(P, id, st, observedFor(rec), 'ANSWER-TEXT')) };
};

const LIVE_START = Math.round(Date.now() - process.uptime() * 1000);
const lastFinished = (ir) => { const ev = ir.events || []; for (let i = ev.length - 1; i >= 0; i--) { if (ev[i].stage === 'finished' && ev[i].answerSha) return ev[i]; if (String(ev[i].stage).startsWith('rewind:')) return null; } return null; };
// "the publisher's post-check would exit 0": the inbox says consumed AND the last finished event (after the last rewind) carries THIS text's hash and the CURRENT delivery cycle
const confirms = (P, id, st, key, text) => {
  const ir = json(inboxFile(P, id)); const d = st.getDelivery(key); const e = lastFinished(ir);
  assert.ok(['finished', 'reply_queued', 'replied'].includes(ir.state), `state ${ir.state}`); assert.ok(e, `no finished event with answerSha: ${JSON.stringify((ir.events || []).map((x) => x.stage + ':' + (x.reason || '')))}`);
  assert.equal(e.answerSha, sha12(text)); assert.ok(e.cycle, 'cycle recorded'); assert.equal(e.cycle.inc, d.inc); assert.equal(e.cycle.gen, d.gen);
  assert.equal(BL.consumedAnswerMatches(ir, { text, cycle: { inc: d.inc, gen: d.gen } }), true, 'new API: consumedAnswerMatches');
};
const withAnswer = (P, n, text) => {
  const id = queueMsg(P, n); const d = deliverManually(P, id); mkdirSync(dirname(answerFileOf(P.project, id)), { recursive: true, mode: 0o700 }); const rec = d.st.getDelivery(d.key);
  const r = publish(P, id, d.st, observedFor(rec), text); assert.equal(r.status, 'published', JSON.stringify(r)); return { id, ...d, af: answerFileOf(P.project, id) };
};


const deadPid = () => spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf-8' }).stdout.trim();
const inboxFile = (P, id) => join(P.project, '.claude', 'agent', 'a2a', 'inbox', `${id}.json`);
const setInboxState = (P, id, state) => { const f = inboxFile(P, id); const j = json(f); j.state = state; wf(f, JSON.stringify(j)); };
const sha12 = (t) => createHash('sha256').update(t).digest('hex').slice(0, 12);
const quiet = async (w) => { try { await w.stop?.(); } catch {} };
const oldRec = (st, key, P, id) => { const old = new Date(Date.now() - 20 * 86400000).toISOString(); st.updateDelivery(key, (r) => { r.createdAt = old; r.deliveredAt = old; r.state = 'delivered'; return r; }); setInboxState(P, id, 'ambiguous'); };
const age = (f, ms) => { const d = new Date(Date.now() - ms); fs.utimesSync(f, d, d); };

console.log('== 1. the cycle recorded for a consumed answer is the ANSWER\'S OWN, never looked up again ==');
await t('R21-1: reconcile and awaitAnswer results carry answerCycle = the stamp of the answer they read (null for an unstamped one)', async () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 400); const rec = st.getDelivery(key);
  assert.equal(publish(P, id, st, observedFor(rec), 'ANS').status, 'published'); const ad = adapterFor(P);
  const rc = ad.reconcile({ msgId: id }); assert.equal(rc.completed, true); assert.deepEqual(rc.answerCycle, { inc: rec.inc, gen: rec.gen });
  const aw = await ad.awaitAnswer({ msgId: id, timeoutMs: 2000, delivery: BL.fenceOf(rec) }); assert.equal(aw.status, 'completed'); assert.deepEqual(aw.answerCycle, { inc: rec.inc, gen: rec.gen });
  const j = json(af); delete j.cycle; fs.rmSync(af); wf(af, JSON.stringify(j));   // an unstamped (main-era) answer
  assert.equal(ad.reconcile({ msgId: id }).answerCycle, null); ad.close();
});
await t('R21-1: markConsumed records the cycle it is GIVEN even if the delivery advanced meanwhile; cycle:null is explicit; never a fresh lookup', async () => {
  reset(); const P = mkWorkerProject(); const { id, st, key } = ready(P, 401); const rec = st.getDelivery(key); const w = await startWorker(P);
  try {
    st.updateDelivery(key, (r) => restartCycle(r, 'restarted_after_closed_window', OWNER));   // the delivery moved to gen+1 AFTER the answer (gen) was read
    w.markConsumed(id, 'ANS', { reason: 'recovered_from_harness_history', cycle: { inc: rec.inc, gen: rec.gen } });
    let e = lastFinished(json(inboxFile(P, id))); assert.deepEqual(e.cycle, { inc: rec.inc, gen: rec.gen }, 'the answer\'s cycle, not the current record\'s');
    const id2 = queueMsg(P, 402); deliverManually(P, id2); P.ib.stage(id2, 'dispatched'); P.ib.stage(id2, 'started');
    w.markConsumed(id2, 'ANS2', { reason: 'x', cycle: null }); e = lastFinished(json(inboxFile(P, id2))); assert.ok('cycle' in e && e.cycle === null, 'explicit cycle:null for an unstamped answer');
  } finally { await quiet(w); }
});
await t('R21-1: the extra evidence event goes through redactExtra (no secret-named keys)', async () => {
  reset(); const P = mkWorkerProject(); const { id } = ready(P, 403); const w = await startWorker(P);
  try { P.ib.stage(id, 'finished', { reason: 'x' }); w.markConsumed(id, 'ANS', { reason: 'y', token: 'SECRET-TOKEN', nsec: 'nsec1xx', cycle: null }); assert.doesNotMatch(readFileSync(inboxFile(P, id), 'utf-8'), /SECRET-TOKEN|nsec1xx/); const e = lastFinished(json(inboxFile(P, id))); assert.equal(e.answerSha, sha12('ANS')); }
  finally { await quiet(w); }
});

console.log('== 2. the publisher binds consumption evidence to its OWN cycle ==');
await t('R21-2: old publisher (gen 1) pauses, gen 2 consumes IDENTICAL text -> exit 6 (uncertain), not published; same-cycle evidence still publishes', () => {
  reset(); const P = mkWorkerProject(); const run = (n, evCycle) => { const { id, st, key, af } = ready(P, n); const rec = st.getDelivery(key);
    return afterLink(af, () => { const r2 = st.updateDelivery(key, (r) => restartCycle(r, 'restarted_after_closed_window', OWNER)); const f = inboxFile(P, id); const j = json(f); j.state = 'finished'; j.events = [...(j.events || []), { stage: 'finished', answerSha: sha12('ANSWER-TEXT'), cycle: evCycle(rec, r2) }]; wf(f, JSON.stringify(j)); }, () => publish(P, id, st, observedFor(rec), 'ANSWER-TEXT')); };
  let r = run(410, (a, b) => ({ inc: b.inc, gen: b.gen })); assert.equal(r.status, 'uncertain', JSON.stringify(r));
  r = run(411, () => null); assert.equal(r.status, 'uncertain', 'evidence without a cycle is not evidence for a stamped answer');
  r = run(412, (a) => ({ inc: a.inc, gen: a.gen })); assert.equal(r.status, 'published', JSON.stringify(r));
});

console.log('== 3. debris: ONE age-only, record-free, lock-free, bounded sweep ==');
await t('R21-3: sweepDebris needs no delivery record or lock (aged temps of a message WITH and WITHOUT a record, a crashed delivery-write temp beside it); young files and unrelated names stay', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 420); const dir = dirname(af); const other = hex(9999);
  wf(join(st.deliveries, `${key}.json.tmp.${ME}.abc`), 'x');   // a crashed delivery-record write temporary: must not matter any more
  const a = `.tmp.${id}.${ME}.${Math.round(Date.now() - process.uptime() * 1000)}.aaaa`; const b = `.tmp.${other}.${deadPid()}.1.bbbb`; const c = `.tmp.${other}.${ME}.1.cccc`; const stale = `${other}.json.stale-${Date.now() - 7200000}-abcd`; const keep = 'unrelated.txt';
  for (const f of [a, b, stale, keep]) wf(join(dir, f), 'x'); wf(join(dir, c), 'x'); for (const f of [a, b, stale]) age(join(dir, f), 7200000);
  assert.equal(BL.sweepDebris(dir), 3); assert.deepEqual(readdirSync(dir).filter((n) => n !== basename(af)).sort(), [c, keep].sort()); assert.ok(st.getDelivery(key));
});
await t('R21-3: sweepDebris reads only the answers directory (no deliveries listing, no ps), caps the listing and the deletions, and writes no marker', () => {
  reset(); const P = mkWorkerProject(); const { af } = ready(P, 421); const dir = dirname(af); const dp = deadPid();
  for (let i = 0; i < 2100; i++) { const f = `.tmp.${hex(1)}.${dp}.1.${i.toString(16).padStart(6, '0')}`; wf(join(dir, f), 'x'); age(join(dir, f), 7200000); }
  const real = fs.readdirSync; const seen = []; fs.readdirSync = function (p, ...a) { seen.push(String(p)); return real.call(this, p, ...a); }; syncBuiltinESMExports();
  let n1; try { n1 = BL.sweepDebris(dir); } finally { fs.readdirSync = real; syncBuiltinESMExports(); }
  assert.deepEqual([...new Set(seen)], [dir], 'only the answers directory is listed'); assert.equal(n1, 50, 'at most 50 deletions per call'); assert.equal(BL.sweepDebris(dir), 50);
  assert.equal(existsSync(join(BR, 'debris-stuck.jsonl')), false, 'no marker machinery');
});
await t('R21-3: the answer-poll hot path no longer sweeps (healIfStale leaves aged debris); the worker timer does, at most once a minute', async () => {
  reset(); const P = mkWorkerProject(); const { id, af } = ready(P, 422); const dir = dirname(af); const f = join(dir, `.tmp.${id}.${deadPid()}.1.aaaa`); wf(f, 'x'); age(f, 7200000);
  const ad = adapterFor(P); ad.healIfStale(id); assert.ok(existsSync(f), 'poll path leaves it'); ad.close();
  const w = await startWorker(P);
  try {
    let calls = 0; const real = w.adapter.sweepDebris.bind(w.adapter); w.adapter.sweepDebris = () => { calls++; return real(); };
    w._lastDebris = 0; w.debrisTick(); w.debrisTick(); w.debrisTick(); assert.equal(calls, 1, 'throttled to once a minute'); assert.equal(existsSync(f), false, 'the timer pass removed the aged leftover');
  } finally { await quiet(w); }
});
await t('R21-3: prune with a failing unlink: reported once (pruneInfo.failed), the record is dropped in the SAME pass, no marker file, aged leftovers go via sweepDebris', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 423); const dir = dirname(af); oldRec(st, key, P, id);
  const stale = `${id}.json.stale-${Date.now() - 1000}-abcd`; wf(join(dir, stale), 'old answer'); const tmpf = `.tmp.${id}.${deadPid()}.1.aaaa`; wf(join(dir, tmpf), 'x'); age(join(dir, tmpf), 7200000);
  const real = fs.unlinkSync; fs.unlinkSync = function (p, ...a) { if (String(p).endsWith(stale)) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); return real.call(this, p, ...a); }; syncBuiltinESMExports();
  try { assert.equal(st.prune(7), 1, 'dropped in one pass'); } finally { fs.unlinkSync = real; syncBuiltinESMExports(); }
  assert.equal(st.getDelivery(key), null); assert.equal(st.pruneInfo.failed.length, 1); assert.match(st.pruneInfo.failed[0], /EACCES/); assert.equal(existsSync(join(BR, 'debris-stuck.jsonl')), false); assert.deepEqual(temps(af), [], 'aged temp swept');
});
await t('R21-3: the staged-name start token is informational (parseTmpName keeps it) and the deleted machinery is gone from the library', () => {
  assert.equal(BL.parseTmpName(`.tmp.${'a'.repeat(64)}.123.456.abcdef`).start, 456);
  for (const nm of ['sweepOrphans', 'scanDir', 'listDebris', 'tmpAbandoned', 'writerAlive', 'procStartMs']) assert.equal(BL[nm], undefined, nm);
  assert.equal(BridgeStore.prototype.sweepAnswerDebris, undefined); assert.equal(BridgeStore.prototype.sweepOrphans, undefined);
  const src = readFileSync(join(REPO, 'lib/a2a-bridge-lib.mjs'), 'utf-8'); assert.doesNotMatch(src, /sweepOrphans|_debrisStuck|debris-stuck|opendirSync|lstart/);
});

console.log('== docs ==');
await t('R21: docs, CHANGELOG record round 20 and the simplified debris design', () => {
  const d = readFileSync(join(REPO, 'docs/a2a-identity-model.md'), 'utf-8'); assert.match(d, /## Review round 20/); assert.match(d, /sweepDebris/); assert.match(d, /stalled for more than/);
  assert.match(readFileSync(join(REPO, 'CHANGELOG.md'), 'utf-8'), /review round 20/); assert.match(readFileSync(join(REPO, 'docs/a2a-bridge.md'), 'utf-8'), /sweepDebris/);
});

console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
