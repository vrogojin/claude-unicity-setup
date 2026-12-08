// a2a-round22.test.mjs - review round 21: the answer-debris redesign (dedicated debris directories, monotonic observation, bounded sweep, record-keeping prune). Hermetic. node test/a2a-round22.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync, chmodSync, statSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round22-'));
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
const hex = (n) => createHash('sha256').update(`round22|${n}`).digest('hex');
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

const TTL = 600000;
// a controllable monotonic source and a fake wall clock for DebrisSweeper
const clocks = () => { const c = { mono: 1e6, wall: Date.now() }; return { c, opts: { mono: () => c.mono, wall: () => c.wall, ttlMs: TTL } }; };
const sdir = (af) => join(dirname(af), '.staging'); const qdir = (af) => join(dirname(af), '.quarantine');
const ls = (d) => { try { return readdirSync(d).sort(); } catch { return []; } };
const CANON = /^[0-9a-f]{64}\.json(\.closed)?$/;

console.log('== 1. layout: debris directories hold only debris, the answers root canonical files only ==');
await t('R22-1: publish + heal + close: the root holds only <id>.json / .closed (plus the two debris dirs); staged temps were in .staging, the quarantine copy is in .quarantine', () => {
  reset(); const P = mkWorkerProject();
  const a = ready(P, 1); let stagedDuring = []; afterLink(a.af, () => { stagedDuring = ls(sdir(a.af)); }, () => assert.equal(publish(P, a.id, a.st, observedFor(a.st.getDelivery(a.key)), 'A').status, 'published'));
  assert.equal(stagedDuring.length, 1, 'staged in .staging during the link'); assert.deepEqual(ls(sdir(a.af)), [], 'staged temp removed after the link');
  const b = ready(P, 2); const rec = b.st.getDelivery(b.key);
  wf(b.af, JSON.stringify({ ...ans('OTHER CYCLE'), owner: OWNER, epoch: 1, cycle: { inc: 'f'.repeat(16), gen: 1, tok: null, owner: OWNER } }));
  assert.equal(b.st.healWindow({ msgId: b.id, pubkey: P.selfHex, project: P.project }), true);
  const q = ls(qdir(b.af)); assert.equal(q.length, 1); assert.match(q[0], new RegExp(`^${b.id}\\.json\\.stale-\\d+-[0-9a-f]{4}\\.${rec.inc.slice(0, 8)}-g${rec.gen}$`));
  const c = ready(P, 3); wf(c.af, JSON.stringify({ text: 'x', owner: 'sid-somebody-else' })); BL.closeAnswerWindow(c.af, P.project, () => true, c.st.getDelivery(c.key));
  const root = readdirSync(dirname(a.af)); assert.ok(root.length >= 3);
  for (const n of root) assert.ok(CANON.test(n) || n === '.staging' || n === '.quarantine', `non-canonical name in the answers root: ${n}`);
  for (const d of [sdir(a.af), qdir(a.af)]) for (const n of ls(d)) assert.ok(!CANON.test(n), `canonical name in a debris dir: ${n}`);
});

console.log('== 2. a large answers root never hides debris ==');
await t('R22-2: 3000 canonical answers sorting before the debris: the staged file and the quarantine copy are still collected (the sweep lists only the debris dirs)', () => {
  reset(); const P = mkWorkerProject(); const { af } = ready(P, 10); const dir = dirname(af);
  for (let i = 0; i < 3000; i++) wf(join(dir, `${'0'.repeat(56)}${i.toString(16).padStart(8, '0')}.json`), '{"text":"x"}');
  mkdirSync(sdir(af), { recursive: true, mode: 0o700 }); mkdirSync(qdir(af), { recursive: true, mode: 0o700 }); wf(join(sdir(af), 'zz.1.aaaaaaaaaaaa'), 'staged'); wf(join(qdir(af), `${'f'.repeat(64)}.json.stale-1-abcd`), 'q');
  // round 26 (item 6): the sweeper's REAL listing primitive (the injected directory-stream opener) is spied; on Linux it is handed /proc/self/fd/<n>, so the opened
  // directory is resolved with realpath at call time. Non-vacuous: something must have been listed, and only debris directories
  const { c, opts } = clocks(); const listed = []; const sw = new BL.DebrisSweeper({ ...opts, opendir: (p) => { listed.push(realpathSync(p)); return fs.opendirSync(p); } });
  const dirs = BL.debrisDirsOf(dir, null);
  assert.equal(sw.sweep(dirs), 0, 'first sighting only'); c.mono += TTL; assert.equal(sw.sweep(dirs), 2, 'both collected after the TTL'); sw.close();
  assert.ok(listed.length > 0, 'the sweeper listed nothing');
  assert.ok(listed.every((d) => d.endsWith('/.staging') || d.endsWith('/.quarantine')), `listed: ${[...new Set(listed)]}`);
  assert.ok(listed.some((d) => d.endsWith('/.staging')) && listed.some((d) => d.endsWith('/.quarantine')), `both debris dirs listed: ${[...new Set(listed)]}`);
  assert.equal(readdirSync(dir).filter((n) => n.endsWith('.json')).length, 3000, 'no canonical file touched');
});

console.log('== 3. wall-clock steps never delete a live staged file ==');
await t('R22-3: forward (+48 h) and backward (-48 h) wall steps, and a backdated mtime, never remove a staged file before TTL of MONOTONIC observation', () => {
  reset(); const P = mkWorkerProject(); const { af } = ready(P, 20); const dirs = BL.debrisDirsOf(dirname(af), null); mkdirSync(sdir(af), { recursive: true, mode: 0o700 });
  const { c, opts } = clocks(); const sw = new BL.DebrisSweeper(opts); sw.sweep(dirs);   // the worker has been running (its first sweep is behind it)
  const live = join(sdir(af), 'live.1.aaaaaaaaaaaa'); wf(live, 'answer'); const back = join(sdir(af), 'backdated.1.bbbbbbbbbbbb'); wf(back, 'answer'); age(back, 5 * 86400000);
  const firstSeen = c.mono + 60000;   // the first sweep below is the first sighting
  for (const step of [48 * 3600000, -96 * 3600000, 48 * 3600000 + 1, 30 * 86400000]) { c.wall += step; c.mono += 60000; assert.equal(sw.sweep(dirs), 0, `wall step ${step}`); assert.ok(existsSync(live) && existsSync(back)); }
  c.mono = firstSeen + TTL - 1; assert.equal(sw.sweep(dirs), 0, 'one ms short of the TTL'); c.mono += 1; assert.equal(sw.sweep(dirs), 2, 'removed exactly at the TTL of observation');
});
await t('R22-3: a re-touched or replaced file restarts its observation clock', () => {
  reset(); const P = mkWorkerProject(); const { af } = ready(P, 21); const dirs = BL.debrisDirsOf(dirname(af), null); mkdirSync(sdir(af), { recursive: true, mode: 0o700 });
  const { c, opts } = clocks(); const sw = new BL.DebrisSweeper(opts); const f = join(sdir(af), 'x.1.cccccccccccc'); wf(f, 'one');
  sw.sweep(dirs); c.mono += TTL - 1000; wf(f, 'replaced!'); assert.equal(sw.sweep(dirs), 0); c.mono += 1000; assert.equal(sw.sweep(dirs), 0, 'clock restarted at the change'); c.mono += TTL; assert.equal(sw.sweep(dirs), 1);
});

console.log('== 4. restart behaviour ==');
await t('R22-4: a restarted worker (empty map) needs two sweeps TTL apart; a file that pre-dates its first sweep and is > 24 h old by mtime goes on the second sweep', () => {
  reset(); const P = mkWorkerProject(); const { af } = ready(P, 30); const dirs = BL.debrisDirsOf(dirname(af), null); mkdirSync(sdir(af), { recursive: true, mode: 0o700 });
  const young = join(sdir(af), 'young.1.dddddddddddd'); wf(young, 'a');
  const k1 = clocks(); const w1 = new BL.DebrisSweeper(k1.opts); w1.sweep(dirs); k1.c.mono += TTL - 1; assert.equal(w1.sweep(dirs), 0, 'observed for TTL-1 by the old worker');
  const old = join(sdir(af), 'old.1.eeeeeeeeeeee'); wf(old, 'b'); age(old, 25 * 3600000);   // e.g. left by an earlier run (round 22: the 24 h rule applies to .staging only)
  const k2 = clocks(); const w2 = new BL.DebrisSweeper(k2.opts);   // restart: observations are lost
  assert.equal(w2.sweep(dirs), 0, 'first sweep after restart removes nothing'); k2.c.mono += 60000; assert.equal(w2.sweep(dirs), 1, 'the > 24 h pre-existing file goes on the second sweep');
  assert.ok(existsSync(young) && !existsSync(old)); k2.c.mono += TTL; assert.equal(w2.sweep(dirs), 1); assert.equal(existsSync(young), false);
});

console.log('== 5. prune keeps the record until every file is gone, retries, finally quarantines ==');
const withUnlinkFail = (pred, fn) => { const real = fs.unlinkSync; fs.unlinkSync = function (p) { if (pred(String(p))) { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e; } return real.apply(this, arguments); }; syncBuiltinESMExports(); try { return fn(); } finally { fs.unlinkSync = real; syncBuiltinESMExports(); } };
await t('R22-5: an unlink failure keeps the record (pruneAttempts++), is reported once, retried; after 10 failed passes the leftover moves to .quarantine and the record goes', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 40); wf(af, JSON.stringify(ans('TEXT'))); oldRec(st, key, P, id);
  const pf = BL.promptFileOf(P.project, id); assert.ok(existsSync(pf));
  for (let pass = 1; pass <= 9; pass++) {
    withUnlinkFail((p) => p === af, () => assert.equal(st.prune(7), 0, `pass ${pass}`));
    const d = st.getDelivery(key); assert.ok(d, 'record kept'); assert.equal(d.pruneAttempts, pass); assert.equal(d.pruneError, 'EACCES');
    assert.equal(st.pruneInfo.failed.length, pass === 1 ? 1 : 0, 'reported once'); assert.ok(existsSync(af));
  }
  assert.equal(existsSync(pf), false, 'the removable files went on the first pass');
  withUnlinkFail((p) => p === af, () => assert.equal(st.prune(7), 1, 'pass 10 gives up in place'));
  assert.equal(st.getDelivery(key), null); assert.equal(existsSync(af), false); assert.deepEqual(st.pruneInfo.quarantined.length, 1);
  assert.ok(ls(qdir(af)).some((n) => n.startsWith(`pruned-${id}.json-`)), 'the leftover is in the quarantine debris dir (collected by the sweep)');
});
await t('R22-5: a transient failure is retried and the record goes once the files are gone; a failing record unlink is reported, not swallowed', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 41); wf(af, JSON.stringify(ans('TEXT'))); oldRec(st, key, P, id);
  withUnlinkFail((p) => p === af, () => assert.equal(st.prune(7), 0)); assert.ok(st.getDelivery(key));
  const dp = st.dpath(key); withUnlinkFail((p) => p === dp, () => assert.equal(st.prune(7), 0)); assert.ok(st.getDelivery(key)); assert.equal(existsSync(af), false);
  assert.ok(st.pruneInfo.failed.some((x) => /record:EACCES/.test(x)), JSON.stringify(st.pruneInfo));
  assert.equal(st.prune(7), 1); assert.equal(st.getDelivery(key), null);
});
await t('R22-5: prune never lists the answers/prompts dirs (only deliveries) and checks the deadline before heavy work', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key } = ready(P, 42); oldRec(st, key, P, id);
  const seen = []; const rd = fs.readdirSync; const od = fs.opendirSync; fs.readdirSync = function (d) { seen.push(String(d)); return rd.apply(this, arguments); }; fs.opendirSync = function (d) { seen.push(String(d)); return od.apply(this, arguments); }; syncBuiltinESMExports();
  try { assert.equal(st.prune(7, { budgetMs: -1 }), 0, 'deadline already passed: nothing read'); assert.equal(st.pruneInfo.truncated, true); assert.equal(st.prune(7), 1); }
  finally { fs.readdirSync = rd; fs.opendirSync = od; syncBuiltinESMExports(); }
  assert.deepEqual([...new Set(seen.filter((d) => !d.includes('/state/') && !d.includes('/inbox')))], [st.deliveries]);
});

console.log('== 6. unrelated names in the ROOT are never touched; legacy names move by exact pattern ==');
await t('R22-6: .tmp.operator-notes / notes.json.stale-1-backup in the root survive migration, sweeps and prune; exact legacy names are moved into the debris dirs', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 50); const dir = dirname(af); const pdir = dirname(BL.promptFileOf(P.project, id));
  const keep = ['.tmp.operator-notes', 'notes.json.stale-1-backup', `${id}.json.stale-1-backup`, '.tmp.123.short', `.tmp.${id}.1.2.abc`];
  for (const n of keep) wf(join(dir, n), 'operator'); wf(join(pdir, '.tmp.operator-notes'), 'operator');
  const legacyTmp = `.tmp.${id}.${ME}.${LIVE_START}.0123456789ab`; const legacyMain = '.tmp.4242.0123456789ab'; const legacyStale = `${id}.json.stale-1765000000000-abcd.deadbeef-g2`; const legacyPrompt = `.tmp.${id}_txt.${ME}.1.0123456789ab`;
  wf(join(dir, legacyTmp), 'x'); wf(join(dir, legacyMain), 'x'); wf(join(dir, legacyStale), 'x'); wf(join(pdir, legacyPrompt), 'x');
  const ad = adapterFor(P); const k = clocks(); ad.debris = new BL.DebrisSweeper(k.opts);
  ad.sweepDebris(); k.c.mono += TTL; ad.sweepDebris(); ad.close();
  for (const n of keep) assert.ok(existsSync(join(dir, n)), `kept: ${n}`); assert.ok(existsSync(join(pdir, '.tmp.operator-notes')));
  for (const n of [legacyTmp, legacyMain, legacyStale]) assert.equal(existsSync(join(dir, n)), false, `moved: ${n}`); assert.equal(existsSync(join(pdir, legacyPrompt)), false);
  assert.deepEqual(ls(sdir(af)), [], 'moved legacy temps were collected by the observation sweep'); assert.deepEqual(ls(qdir(af)), []);
  oldRec(st, key, P, id); assert.equal(st.prune(7), 1); for (const n of keep) assert.ok(existsSync(join(dir, n)), `kept after prune: ${n}`);
  for (const r of BL.LEGACY_TMP_RE.concat([BL.LEGACY_STALE_RE])) assert.ok(r.source.startsWith('^') && r.source.endsWith('$'), `anchored: ${r}`);
});

console.log('== 7. bounded cost; never from the poll path ==');
// round 25 (item 5): the sweep reads a RETAINED directory stream (adapted from the round-22 skip-cursor listing): at most 500 names read per directory per sweep
await t('R22-7: the listing reads at most 500 entries per dir per sweep (opendir stream, no full readdir) and at most 50 removals happen per sweep', () => {
  reset(); const P = mkWorkerProject(); const { af } = ready(P, 60); mkdirSync(sdir(af), { recursive: true, mode: 0o700 });
  for (let i = 0; i < 1200; i++) wf(join(sdir(af), `f.1.${i.toString(16).padStart(12, '0')}`), 'x');
  let reads = 0; const spy = (p) => { const d = fs.opendirSync(p); return { readSync: () => { reads++; return d.readSync(); }, closeSync: () => d.closeSync() }; };
  const { c, opts } = clocks(); const sw = new BL.DebrisSweeper({ ...opts, opendir: spy }); const per = [];
  const rd = fs.readdirSync; let full = 0; fs.readdirSync = function () { full++; return rd.apply(this, arguments); }; syncBuiltinESMExports();
  try { for (let i = 0; i < 4; i++) { reads = 0; const n = sw.sweep(BL.debrisDirsOf(dirname(af), null)); per.push([reads, n]); c.mono += TTL; } } finally { fs.readdirSync = rd; syncBuiltinESMExports(); }
  assert.ok(per.every(([r]) => r <= 500), `reads per sweep ${JSON.stringify(per)}`); assert.ok(per.every(([, n]) => n <= 50), `removals per sweep ${JSON.stringify(per)}`);
  assert.ok(per.some(([, n]) => n === 50), `removal never reached the quota: ${JSON.stringify(per)}`); assert.equal(full, 0, 'no full readdirSync');
  let rounds = 0; while (ls(sdir(af)).length && rounds < 100) { c.mono += TTL; sw.sweep(BL.debrisDirsOf(dirname(af), null)); rounds++; } assert.deepEqual(ls(sdir(af)), [], 'the cap never hides anything permanently');
});
await t('R22-7: the answer-poll path never sweeps (static + spy); the worker timer sweeps at most once a minute', async () => {
  const src = readFileSync(join(REPO, 'lib/a2a-adapters/session.mjs'), 'utf-8');
  const fnBody = (name) => { const i = src.indexOf(`\n  ${name}(`); assert.ok(i > 0, name); return src.slice(i, src.indexOf('\n  }', i)); };
  for (const f of ['healIfStale', 'readAnswer', 'awaitAnswer', 'waitFor', 'reconcile']) { if (!src.includes(`\n  ${f}(`) && !src.includes(`\n  async ${f}(`)) continue; const b = src.includes(`\n  ${f}(`) ? fnBody(f) : ''; assert.doesNotMatch(b, /sweepDebris|debris|migrateLegacy/i, f); }
  assert.doesNotMatch(readFileSync(join(REPO, 'lib/a2a-bridge.mjs'), 'utf-8'), /sweepDebris|DebrisSweeper/, 'the bridge does not sweep');
  reset(); const P = mkWorkerProject(); const { id } = ready(P, 61); const ad = adapterFor(P); let calls = 0; ad.debris = { sweep: () => { calls++; return 0; } };
  const res = await ad.awaitAnswer({ msgId: id, timeoutMs: 600 }); ad.close(); assert.ok(res); assert.equal(calls, 0, 'polling for an answer never sweeps');
  const w = await startWorker(P); try { let n = 0; w.adapter.sweepDebris = () => { n++; return 0; }; w._lastDebris = undefined; w.debrisTick(); w.debrisTick(); w.debrisTick(); assert.equal(n, 1, 'throttled to once a minute'); } finally { await quiet(w); }
});

console.log('== 8. the publisher still restages when its staged file vanished ==');
await t('R22-8: the staged file disappears before the link once / twice: published; three times: ENOENT thrown, nothing published', () => {
  reset(); const P = mkWorkerProject();
  const run = (n, times) => { const { id, st, key, af } = ready(P, n); const real = fs.linkSync; let k = 0;
    fs.linkSync = function (a, b) { if (String(b) === af && k < times) { k++; fs.unlinkSync(a); } return real.apply(this, arguments); }; syncBuiltinESMExports();
    try { return { af, r: (() => { try { return publish(P, id, st, observedFor(st.getDelivery(key)), 'RESTAGED'); } catch (e) { return { thrown: e.code }; } })() }; } finally { fs.linkSync = real; syncBuiltinESMExports(); } };
  let x = run(70, 1); assert.equal(x.r.status, 'published', JSON.stringify(x.r)); assert.equal(json(x.af).text, 'RESTAGED'); assert.deepEqual(ls(sdir(x.af)), []);
  x = run(71, 2); assert.equal(x.r.status, 'published');
  x = run(72, 3); assert.equal(x.r.thrown, 'ENOENT'); assert.equal(existsSync(x.af), false); assert.deepEqual(ls(sdir(x.af)), []);
});

console.log('== docs / deleted machinery ==');
await t('R22-9: docs describe round 21; contradicting statements and the old name-pattern/age machinery are gone', () => {
  const d = readFileSync(join(REPO, 'docs/a2a-identity-model.md'), 'utf-8'); assert.match(d, /## Review round 21/); assert.match(d, /\.staging/); assert.match(d, /\.quarantine/); assert.match(d, /monotonic/i);
  assert.doesNotMatch(d, /no clock-step misjudgement/); assert.doesNotMatch(d, /adapter\.deliveryCycle/);
  const ch = readFileSync(join(REPO, 'CHANGELOG.md'), 'utf-8'); const top = ch.split('\n* ').find((e) => /review round 21 - debris redesign/i.test(e)) || ''; assert.match(top, /review round 21/i); assert.match(top, /\.staging/);   /* round 22: no longer the top entry */
  assert.match(readFileSync(join(REPO, 'docs/a2a-bridge.md'), 'utf-8'), /\.staging/);
  const src = readFileSync(join(REPO, 'lib/a2a-bridge-lib.mjs'), 'utf-8');
  for (const nm of ['parseTmpName', 'TMP_FLOOR_MS', 'sweepDebris']) assert.equal(BL[nm], undefined, nm);
  assert.doesNotMatch(src, /provably abandoned|START_TOKEN|startsWith\('\.tmp\.'\)|\\\.json\\\.stale-\(\\d\+\)-/);
});

console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
