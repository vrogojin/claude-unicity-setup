// a2a-round20.test.mjs - review round 19 fixes. Hermetic. node test/a2a-round20.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync, chmodSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round20-'));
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
const hex = (n) => createHash('sha256').update(`round20|${n}`).digest('hex');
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

const LIVE_START = Math.round(Date.now() - process.uptime() * 1000);
const deadPid = () => spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf-8' }).stdout.trim();
const lastFinished = (ir) => { const ev = ir.events || []; for (let i = ev.length - 1; i >= 0; i--) { if (ev[i].stage === 'finished' && ev[i].answerSha) return ev[i]; if (String(ev[i].stage).startsWith('rewind:')) return null; } return null; };
// "the publisher's post-check would exit 0": the inbox says consumed AND the last finished event (after the last rewind) carries THIS text's hash and the CURRENT delivery cycle
const confirms = (P, id, st, key, text) => {
  const ir = json(inboxFile(P, id)); const d = st.getDelivery(key); const e = lastFinished(ir);
  assert.ok(['finished', 'reply_queued', 'replied'].includes(ir.state), `state ${ir.state}`); assert.ok(e, `no finished event with answerSha: ${JSON.stringify((ir.events || []).map((x) => x.stage + ':' + (x.reason || '')))}`);
  assert.equal(e.answerSha, sha12(text)); assert.ok(e.cycle, 'cycle recorded'); assert.equal(e.cycle.inc, d.inc); assert.equal(e.cycle.gen, d.gen);
  assert.equal(BL.consumedAnswerMatches(ir, text, d), true, 'new API: consumedAnswerMatches');
};
const withAnswer = (P, n, text) => {
  const id = queueMsg(P, n); const d = deliverManually(P, id); mkdirSync(dirname(answerFileOf(P.project, id)), { recursive: true, mode: 0o700 }); const rec = d.st.getDelivery(d.key);
  const r = publish(P, id, d.st, observedFor(rec), text); assert.equal(r.status, 'published', JSON.stringify(r)); return { id, ...d, af: answerFileOf(P.project, id) };
};
const quiet = async (w) => { try { await w.stop?.(); } catch {} };

console.log('== 1. EVERY consumed-answer path records answerSha + cycle (one markConsumed) ==');
await t('R20-1: recovery from harness history (record `started`, answer already published) -> post-check evidence', async () => {
  reset(); const P = mkWorkerProject(); const { id, st, key } = withAnswer(P, 300, 'RECOVERED-1'); P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started');
  const w = await startWorker(P); try { await waitFor(() => ['reply_queued', 'replied'].includes(stateOf(P, id)), 15000); confirms(P, id, st, key, 'RECOVERED-1'); } finally { await quiet(w); }
});
await t('R20-1: recovery after a held-after-publication dispatch -> post-check evidence', async () => {
  reset(); const P = mkWorkerProject(); const { id, st, key } = withAnswer(P, 301, 'RECOVERED-2');
  const w = new Worker({ project: P.project, cfg: loadWakeConfig(P.project).cfg, log: process.env.W_DEBUG ? (m) => console.error('  [worker]', m) : () => {} }); w.adapter.ready = async () => ({ ok: true }); w.adapter.runTurn = async () => ({ status: 'held', ambiguous: true, error: 'binding changed after publication' });
  await w.start(); w.kick(); try { await waitFor(() => ['reply_queued', 'replied'].includes(stateOf(P, id)), process.env.W_DEBUG ? 4000 : 15000).catch((x) => { console.error(JSON.stringify(json(inboxFile(P, id)).events), w.fences.size, w.inFlight); throw x; }); const e = lastFinished(json(inboxFile(P, id))); assert.equal(e && e.reason, 'recovered_from_held_after_publication'); confirms(P, id, st, key, 'RECOVERED-2'); } finally { await quiet(w); }
});
await t('R20-1: resume after a delivery supersession -> post-check evidence', async () => {
  reset(); const P = mkWorkerProject(); const w = await startWorker(P);
  try {
    const { id, st, key } = withAnswer(P, 302, 'RECOVERED-3'); P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started');
    await w.resumeCurrentCycle(id, 1); await waitFor(() => ['reply_queued', 'replied'].includes(stateOf(P, id)), 15000); const e = lastFinished(json(inboxFile(P, id))); assert.equal(e.reason, 'recovered_after_delivery_supersession'); confirms(P, id, st, key, 'RECOVERED-3');
  } finally { await quiet(w); }
});
await t('R20-1: a recorded-answer recovery of an already `finished` record gets the evidence too', async () => {
  reset(); const P = mkWorkerProject(); const { id, st, key } = withAnswer(P, 303, 'RECOVERED-4'); P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started'); P.ib.stage(id, 'finished', { reason: 'legacy_no_hash' });
  assert.equal(lastFinished(json(inboxFile(P, id))), null, 'no evidence yet'); const f = inboxFile(P, id); const j = json(f); j.answer = 'RECOVERED-4'; wf(f, JSON.stringify(j));
  const w = await startWorker(P); try { await waitFor(() => ['reply_queued', 'replied'].includes(stateOf(P, id)), 15000); confirms(P, id, st, key, 'RECOVERED-4'); } finally { await quiet(w); }
});
await t('R20-1: no other code stamps `finished` for a session answer (grep: only markConsumed + the two text-less recoveries)', () => {
  const src = readFileSync(join(REPO, 'lib/a2a-worker.mjs'), 'utf-8'); const hits = src.split('\n').filter((l) => /stage\([^)]*'finished'/.test(l));
  assert.ok(hits.every((l) => /ev, F\)|recovered_from_reply_pin|recovered_reply_already_queued/.test(l)), hits.join('\n')); assert.match(src, /markConsumed\(id, res\.text, common, F\)/);
});

console.log('== 2. evidence = the LAST finished after the last rewind, bound to the current cycle ==');
const evidence = (rec, evs, state = 'finished') => (f) => { const j = json(f); j.state = state; j.events = [...(j.events || []), ...evs(rec)]; wf(f, JSON.stringify(j)); };
const cyc = (rec, over = {}) => ({ inc: rec.inc, gen: rec.gen, ...over });
await t('R20-2: operator requeue: finished(OLD), rewind:queued, finished(ANSWER) -> published; same text as OLD with NO new finished -> uncertain', () => {
  reset(); const P = mkWorkerProject(); const run = (n, evs, state) => { const { id, st, key, af } = ready(P, n); const rec = st.getDelivery(key); return afterLink(af, () => evidence(rec, evs, state)(inboxFile(P, id)), () => publish(P, id, st, observedFor(rec), 'ANSWER-TEXT')); };
  let r = run(310, (rec) => [{ stage: 'finished', answerSha: sha12('OLD'), cycle: cyc(rec) }, { stage: 'rewind:queued' }, { stage: 'finished', answerSha: sha12('ANSWER-TEXT'), cycle: cyc(rec) }]); assert.equal(r.status, 'published', JSON.stringify(r));
  r = run(311, (rec) => [{ stage: 'finished', answerSha: sha12('ANSWER-TEXT'), cycle: cyc(rec) }, { stage: 'rewind:queued' }]); assert.equal(r.status, 'uncertain', `an attempt BEFORE the rewind is history: ${JSON.stringify(r)}`);
  r = run(312, (rec) => [{ stage: 'finished', answerSha: sha12('ANSWER-TEXT'), cycle: cyc(rec) }, { stage: 'rewind:queued' }, { stage: 'finished', answerSha: sha12('OTHER'), cycle: cyc(rec) }]); assert.equal(r.status, 'uncertain', JSON.stringify(r));
});
await t('R20-2: evidence from another delivery cycle (inc or gen) is not evidence; the current cycle is', () => {
  reset(); const P = mkWorkerProject(); const run = (n, over) => { const { id, st, key, af } = ready(P, n); const rec = st.getDelivery(key); return afterLink(af, () => evidence(rec, (r) => [{ stage: 'finished', answerSha: sha12('ANSWER-TEXT'), cycle: cyc(r, over) }])(inboxFile(P, id)), () => publish(P, id, st, observedFor(rec), 'ANSWER-TEXT')); };
  assert.equal(run(320, { gen: 99 }).status, 'uncertain'); assert.equal(run(321, { inc: 'f'.repeat(16) }).status, 'uncertain'); assert.equal(run(322, {}).status, 'published');
});

console.log('== 3. an orphan sweep needs no delivery record ==');
const oldRec = (st, key, P, id) => { const old = new Date(Date.now() - 20 * 86400000).toISOString(); st.updateDelivery(key, (r) => { r.createdAt = old; r.deliveredAt = old; r.state = 'delivered'; return r; }); setInboxState(P, id, 'ambiguous'); };
await t('R20-3: prune deletes the record past a young live temp; once that writer is gone a LATER prune (no record left) still removes the orphan', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 330); const dir = dirname(af); oldRec(st, key, P, id);
  const tmpf = `.tmp.${id}.${ME}.${LIVE_START}.aaaa`; wf(join(dir, tmpf), 'answer text');
  assert.equal(st.prune(7), 1); assert.equal(st.getDelivery(key), null); assert.deepEqual(temps(af), [tmpf], 'the live writer\'s young file is kept');
  const d = new Date(Date.now() - 7300000); fs.utimesSync(join(dir, tmpf), d, d);   // the writer died without its finally; the file is now older than max(TTL, floor)
  assert.equal(st.prune(7), 0); assert.deepEqual(temps(af), [], 'orphan swept although no delivery record selects it');
});
await t('R20-3: orphans of a message that HAS a record are left to the exact-incarnation sweep; young/live orphans and unrelated files are untouched; stale copies by TTL', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 331); const dir = dirname(af); const other = hex(9999);
  const f1 = `.tmp.${id}.${deadPid()}.1.aaaa`; wf(join(dir, f1), 'x');   // has a record -> not an orphan
  const f2 = `.tmp.${other}.${deadPid()}.1.bbbb`; wf(join(dir, f2), 'x'); const f3 = `.tmp.${other}.${ME}.${LIVE_START}.cccc`; wf(join(dir, f3), 'x'); const f4 = `${other}.json.stale-${Date.now() - 7200000}-abcd`; wf(join(dir, f4), 'x'); const f5 = `${other}.json.stale-${Date.now()}-abcd`; wf(join(dir, f5), 'x');
  const keep = join(dir, 'unrelated.txt'); wf(keep, 'x'); assert.equal(st.sweepOrphans({ projects: [P.project] }), 2);
  assert.deepEqual(readdirSync(dir).filter((n) => n.startsWith('.tmp.') || n.includes('.stale-')).sort(), [f1, f3, f5].sort()); assert.ok(existsSync(keep)); assert.ok(st.getDelivery(key));
});

console.log('== 4. prune enumerates incrementally: a slow listing cannot starve cleanup ==');
await t('R20-4: a >3 s directory listing no longer makes the pass a no-op (opendir, deadline checked inside enumeration)', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 340); const dir = dirname(af); oldRec(st, key, P, id);
  for (let i = 0; i < 5; i++) wf(join(dir, `.tmp.${id}.${deadPid()}.1.${String(i).padStart(4, '0')}`), 'x');
  const real = fs.readdirSync; fs.readdirSync = function (p, ...a) { if (String(p) === dir) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3500); return real.call(this, p, ...a); }; syncBuiltinESMExports();
  try { assert.equal(st.prune(7), 1, 'the record was pruned in ONE pass'); } finally { fs.readdirSync = real; syncBuiltinESMExports(); }
  assert.equal(st.getDelivery(key), null); assert.deepEqual(temps(af), []);
});
await t('R20-4: a cursor makes consecutive bounded passes progress through a large directory (scanDir resume)', () => {
  reset(); const dir = join(TMP, 'big'); mkdirSync(dir, { recursive: true }); for (let i = 0; i < 300; i++) wf(join(dir, `f${i}`), '');
  const seen = new Set(); let cursor = 0; let passes = 0; for (; passes < 50; passes++) { let n = 0; const r = BL.scanDir(dir, { skip: cursor, visit: (nm) => { seen.add(nm); return ++n >= 40; } }); cursor = r.next; if (r.done) break; }
  assert.equal(seen.size, 300); assert.ok(passes >= 7 && passes < 50, `passes ${passes}`);
  const dl = BL.scanDir(dir, { deadline: Date.now() - 1, visit: () => false }); assert.equal(dl.done, false, 'a passed deadline stops enumeration');
});

console.log('== 5. the start token is USED for liveness ==');
await t('R20-5: a live pid whose process started AFTER the writer (pid reuse) is a dead writer; the real token is live; procStartMs is plausible', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 350); const dir = dirname(af); const rec = st.getDelivery(key); const prev = process.env.A2A_ANSWER_DEBRIS_TTL_MS; process.env.A2A_ANSWER_DEBRIS_TTL_MS = '1';
  try {
    const reused = `.tmp.${id}.${ME}.${LIVE_START - 3600000}.aaaa`; const live = `.tmp.${id}.${ME}.${LIVE_START}.bbbb`; wf(join(dir, reused), 'x'); wf(join(dir, live), 'x');
    assert.equal(st.sweepAnswerDebris({ msgId: id, pubkey: P.selfHex, project: P.project, inc: rec.inc }), 1); assert.deepEqual(temps(af), [live]);
  } finally { if (prev === undefined) delete process.env.A2A_ANSWER_DEBRIS_TTL_MS; else process.env.A2A_ANSWER_DEBRIS_TTL_MS = prev; }
  const s = BL.procStartMs(ME); if (s !== null) assert.ok(Math.abs(s - LIVE_START) < 30000, `${s} vs ${LIVE_START}`);
});
await t('R20-5: docs state the PID-namespace limit and the best-effort nature of the token', () => {
  const d = readFileSync(join(REPO, 'docs/a2a-identity-model.md'), 'utf-8'); assert.match(d, /## Review round 19/); assert.match(d, /PID namespace/); assert.match(d, /best-effort/);
});

console.log('== 6. exit-6 runtime text ==');
await t('R20-6: the exit-6 stderr says do not resend for THIS pointer and to answer a NEW one', () => {
  reset(); const P = mkWorkerProject(); const { id } = ready(P, 360);
  const r = spawnSync('node', ['--import', join(HERE, 'lib/after-link-mutate.mjs'), join(REPO, 'lib/a2a-session.mjs'), 'reply', id.slice(0, 20)], { input: 'ANS', encoding: 'utf-8', env: cliEnv({ AFTER_LINK_INBOX: inboxFile(P, id), AFTER_LINK_STATE: 'weird' }) });
  assert.equal(r.status, 6, r.stderr); assert.match(r.stderr, /THIS pointer/); assert.match(r.stderr, /NEW pointer/);
});

console.log('== 7. a debris unlink that keeps failing cannot keep the record forever ==');
await t('R20-7: EACCES on every pass: record kept for N-1 passes, then a durable debris_stuck marker and the record is deleted', () => {
  reset(); const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 370); const dir = dirname(af); oldRec(st, key, P, id);
  wf(join(dir, `.tmp.${id}.${deadPid()}.1.aaaa`), 'x');
  const real = fs.unlinkSync; fs.unlinkSync = function (p, ...a) { if (String(p).includes(id) && String(p).includes('.tmp.')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); return real.call(this, p, ...a); }; syncBuiltinESMExports();
  try {
    for (let i = 1; i < 5; i++) { assert.equal(st.prune(7), 0, `pass ${i}`); assert.ok(st.getDelivery(key), `record kept on pass ${i}`); }
    assert.equal(st.prune(7), 1, 'pass 5 gives up'); assert.equal(st.getDelivery(key), null); assert.deepEqual(st.pruneInfo.stuck, [id.slice(0, 20)]);
  } finally { fs.unlinkSync = real; syncBuiltinESMExports(); }
  const marker = readFileSync(join(BR, 'debris-stuck.jsonl'), 'utf-8').trim().split('\n').map((l) => JSON.parse(l)); assert.ok(marker.some((m) => m.debris_stuck === true && m.msgId === id && m.code === 'EACCES'));
});

console.log('== docs ==');
await t('R20: CHANGELOG and docs record round 19', () => {
  assert.match(readFileSync(join(REPO, 'CHANGELOG.md'), 'utf-8'), /markConsumed`/); const d = readFileSync(join(REPO, 'docs/a2a-identity-model.md'), 'utf-8'); assert.match(d, /markConsumed/); assert.match(d, /debris_stuck/);
});

console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
