// a2a-round19.test.mjs - review round 18 fixes. Hermetic. node test/a2a-round19.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync, chmodSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round19-'));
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
const hex = (n) => createHash('sha256').update(`round19|${n}`).digest('hex');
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

const postWith = (P, n, mutateInbox, over) => {   // publish, then (right after the link) change the inbox record; -> publish result
  const { id, st, key, af } = ready(P, n, over); const rec = st.getDelivery(key);
  return { id, st, key, af, r: afterLink(af, () => mutateInbox(inboxFile(P, id), id), () => publish(P, id, st, observedFor(rec), 'ANSWER-TEXT')) };
};
const sha12 = (t) => createHash('sha256').update(t).digest('hex').slice(0, 12);

console.log('== 1. only affirmative evidence yields exit 0 ==');
await t('R19-1: inbox record missing / malformed / unknown state after the link -> uncertain (never published)', () => {
  reset(); const P = mkWorkerProject();
  let x = postWith(P, 200, (f) => rmSync(f)); assert.equal(x.r.status, 'uncertain', JSON.stringify(x.r)); assert.match(x.r.reason, /inbox_unreadable/);
  x = postWith(P, 201, (f) => wf(f, '{not json')); assert.equal(x.r.status, 'uncertain', JSON.stringify(x.r)); assert.match(x.r.reason, /unreadable/);
  x = postWith(P, 202, (f) => { const j = json(f); j.state = 'weird'; wf(f, JSON.stringify(j)); }); assert.equal(x.r.status, 'uncertain', JSON.stringify(x.r));
  x = postWith(P, 203, () => {}); assert.equal(x.r.status, 'published', JSON.stringify(x.r));
});
await t('R19-1: real CLI: unknown inbox state right after the link -> exit 6', () => {
  reset(); const P = mkWorkerProject(); const { id } = ready(P, 204);
  const r = spawnSync('node', ['--import', join(HERE, 'lib/after-link-mutate.mjs'), join(REPO, 'lib/a2a-session.mjs'), 'reply', id.slice(0, 20)], { input: 'ANS', encoding: 'utf-8', env: cliEnv({ AFTER_LINK_INBOX: inboxFile(P, id), AFTER_LINK_STATE: 'weird' }) });
  assert.equal(r.status, 6, `${r.status}: ${r.stderr}`);
});

console.log('== 2. the debris sweep cannot take a live publisher\'s staged file ==');
const LIVE_START = Math.round(Date.now() - process.uptime() * 1000);   // this process's real start token (the sweep compares it with the pid's start time)
const deadPid = () => spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf-8' }).stdout.trim();
await t('R19-2: staged names carry message id + writer pid + start token (new API: parseTmpName)', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 210); let seen = [];
  afterLink(af, () => { seen = temps(af); }, () => publish(P, id, st, observedFor(st.getDelivery(key)), 'x'));
  assert.equal(seen.length, 1, 'one staged file during the link'); assert.match(seen[0], new RegExp(`^\\.tmp\\.${id}\\.${ME}\\.\\d+\\.[0-9a-f]+$`));
  const pn = BL.parseTmpName(seen[0]); assert.ok(pn, seen[0]); assert.equal(pn.base, id); assert.equal(pn.pid, ME);
});
await t('R19-2: a LIVE writer\'s staged file survives a tiny TTL (floor); a dead writer\'s goes at once; an old live one goes after the floor', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 211); const dir = dirname(af); const rec = st.getDelivery(key); const prev = process.env.A2A_ANSWER_DEBRIS_TTL_MS; process.env.A2A_ANSWER_DEBRIS_TTL_MS = '1';
  try {
    const age = (f, ms) => { const d = new Date(Date.now() - ms); fs.utimesSync(f, d, d); };
    const live = `.tmp.${id}.${ME}.${LIVE_START}.aaaa`; const liveForeign = `.tmp.${'c'.repeat(64)}.${ME}.${LIVE_START}.bbbb`; const dead = `.tmp.${id}.${deadPid()}.123.cccc`; const deadForeign = `.tmp.${'c'.repeat(64)}.${deadPid()}.123.dddd`;
    for (const f of [live, liveForeign, dead, deadForeign]) { wf(join(dir, f), 'answer text'); age(join(dir, f), 30000); }
    const n = st.sweepAnswerDebris({ msgId: id, pubkey: P.selfHex, project: P.project, inc: rec.inc }); assert.equal(n, 2, 'only the abandoned (dead writer) files');
    assert.deepEqual(temps(af).sort(), [live, liveForeign].sort(), 'live writers keep their staged files');
    age(join(dir, live), 700000); assert.equal(st.sweepAnswerDebris({ msgId: id, pubkey: P.selfHex, project: P.project, inc: rec.inc }), 1); assert.deepEqual(temps(af), [liveForeign]);
  } finally { if (prev === undefined) delete process.env.A2A_ANSWER_DEBRIS_TTL_MS; else process.env.A2A_ANSWER_DEBRIS_TTL_MS = prev; }
});
await t('R19-2: a sweep running between stage and link cannot fail the publisher', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 212); const rec = st.getDelivery(key); const prev = process.env.A2A_ANSWER_DEBRIS_TTL_MS; process.env.A2A_ANSWER_DEBRIS_TTL_MS = '0';
  const realLink = fs.linkSync; let swept = 0;
  fs.linkSync = function (a, b) { if (!swept && /session-answers/.test(String(b))) { swept++; const d = new Date(Date.now() - 60000); for (const n of temps(af)) fs.utimesSync(join(dirname(af), n), d, d); st.sweepAnswerDebris({ msgId: id, pubkey: P.selfHex, project: P.project, inc: rec.inc }); } return realLink.apply(this, arguments); }; syncBuiltinESMExports();
  try { const r = publish(P, id, st, observedFor(rec), 'survives'); assert.equal(r.status, 'published', JSON.stringify(r)); assert.equal(json(af).text, 'survives'); }
  finally { fs.linkSync = realLink; syncBuiltinESMExports(); if (prev === undefined) delete process.env.A2A_ANSWER_DEBRIS_TTL_MS; else process.env.A2A_ANSWER_DEBRIS_TTL_MS = prev; }
});

console.log('== 3. prune finishes the cleanup before it drops the record ==');
await t('R19-3: 25 quarantine copies + abandoned temps: prune removes ALL of them, then the record', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 220); const dir = dirname(af); const old = new Date(Date.now() - 20 * 86400000).toISOString();
  st.updateDelivery(key, (r) => { r.createdAt = old; r.deliveredAt = old; r.state = 'delivered'; return r; }); setInboxState(P, id, 'ambiguous');
  for (let i = 0; i < 25; i++) wf(join(dir, `${basename(af)}.stale-${Date.now() - 1000 - i}-abcd.deadbeef-g1`), 'old answer');
  for (let i = 0; i < 22; i++) wf(join(dir, `.tmp.${id}.${deadPid()}.1.${String(i).padStart(4, '0')}`), 'x');
  assert.equal(st.prune(7), 1); assert.equal(st.getDelivery(key), null); assert.deepEqual(readdirSync(dir).filter((n) => n.includes(id)), [], 'nothing of the message is left');
});
await t('R19-3: a live writer\'s young staged file is not touched by prune (and does not strand the others)', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 221); const dir = dirname(af); const old = new Date(Date.now() - 20 * 86400000).toISOString();
  st.updateDelivery(key, (r) => { r.createdAt = old; r.deliveredAt = old; r.state = 'delivered'; return r; }); setInboxState(P, id, 'ambiguous');
  const live = `.tmp.${id}.${ME}.${LIVE_START}.aaaa`; wf(join(dir, live), 'x'); wf(join(dir, `${basename(af)}.stale-${Date.now()}-abcd`), 'old');
  st.prune(7); assert.deepEqual(readdirSync(dir).filter((n) => n.includes(id)), [live]);
});

console.log('== 4. read-only store: every mutation primitive throws E_READONLY ==');
await t('R19-4: putDelivery/_write/ensureDelivery/withBoth/closeWindow/healWindow/sweepAnswerDebris/prune/casDelivery/updateDelivery/mutateRegistry', () => {
  const root = join(TMP, 'ro2'); mkdirSync(join(root, 'deliveries'), { recursive: true }); const s = new BridgeStore(root, { readOnly: true }); const key = `${'a'.repeat(64)}.${'b'.repeat(16)}`; const ctx = { msgId: 'a'.repeat(64), pubkey: 'b'.repeat(64), project: TMP };
  const ro = (e) => e.code === 'E_READONLY';
  assert.throws(() => s.putDelivery({ ...ctx, peer: 'x', kind: 'k' }), ro); assert.throws(() => s._write(key, {}), ro); assert.throws(() => s.ensureDelivery({ ...ctx, peer: 'x', kind: 'k', prompt: 'p' }), ro);
  assert.throws(() => s.withBoth(ctx, () => 1), ro); assert.throws(() => s.closeWindow({ ...ctx, cycle: {}, isClosed: () => false }), ro); assert.throws(() => s.healWindow(ctx), ro);
  assert.throws(() => s.sweepAnswerDebris({ ...ctx, inc: 'x' }), ro); assert.throws(() => s.prune(7), ro); assert.throws(() => s.casDelivery(key, () => true, (r) => r), ro); assert.throws(() => s.updateDelivery(key, (r) => r), ro); assert.throws(() => s.mutateRegistry(() => {}), ro);
  assert.deepEqual(readdirSync(join(root, 'deliveries')), []);
});

console.log('== 5/8. docs ==');
await t('R19-5: docs/a2a-bridge.md points at the canonical exit table and describes no lock wait for the publisher', () => {
  const d = readFileSync(join(REPO, 'docs/a2a-bridge.md'), 'utf-8');
  assert.doesNotMatch(d, /publisher stuck behind the same dead holder/); assert.doesNotMatch(d, /changed while answering \(not sent\)/); assert.match(d, /SKILL\.md/); assert.match(d, /\b6 = UNCERTAIN/);
});
await t('R19-6: SKILL.md exit 6 says do not resend for THIS pointer, answer a NEW pointer', () => {
  const sk = readFileSync(join(REPO, 'claude_conf/skills/a2a/SKILL.md'), 'utf-8'); const row = sk.split('\n').find((l) => /^\| 6 \|/.test(l));
  assert.match(row, /THIS pointer/); assert.match(row, /NEW pointer/); assert.match(row, /STALE/);
});
await t('R19-8: docs qualify "stale is permanent"', () => {
  const d = readFileSync(join(REPO, 'docs/a2a-identity-model.md'), 'utf-8'); assert.doesNotMatch(d, /`stale` is permanent \(/); assert.match(d, /cycle mismatch is permanent/); assert.match(d, /## Review round 18/);
});

console.log('== 6. read prints an explicit note for a stale (uncertain) answer ==');
await t('R19-6: `read` explains a STALE answer file and "window ended" after exit 6', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 230); const rec = st.getDelivery(key);
  wf(af, JSON.stringify({ ...ans('OLD'), owner: OWNER, epoch: 1, cycle: { inc: rec.inc, gen: rec.gen - 1, tok: null, owner: OWNER } }));
  const r = cli(['read', id.slice(0, 20)]); assert.equal(r.status, 0, r.stderr); assert.match(r.stderr, /STALE/); assert.match(r.stderr, /NEW pointer/);
  rmSync(af); wf(`${af}.closed`, JSON.stringify({ closed: true, cycle: { inc: rec.inc, gen: rec.gen } }));
  const r2 = cli(['read', id.slice(0, 20)]); assert.match(r2.stderr, /exited 6|UNCERTAIN/);
});

console.log('== 7. consumption evidence is bound to THIS answer ==');
await t('R19-7: finished with a different / absent answer hash -> uncertain; matching hash -> published', () => {
  reset(); const P = mkWorkerProject();
  const fin = (sha) => (f) => { const j = json(f); j.state = 'finished'; j.events = [...(j.events || []), { stage: 'finished', ...(sha ? { answerSha: sha } : {}) }]; wf(f, JSON.stringify(j)); };
  let x = postWith(P, 240, fin('0'.repeat(12))); assert.equal(x.r.status, 'uncertain', JSON.stringify(x.r)); assert.match(x.r.reason, /not_confirmed/);
  x = postWith(P, 241, fin(null)); assert.equal(x.r.status, 'uncertain', JSON.stringify(x.r));
  x = postWith(P, 242, fin(sha12('ANSWER-TEXT'))); assert.equal(x.r.status, 'published', JSON.stringify(x.r));
});

console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
