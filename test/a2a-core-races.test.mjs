// a2a-core-races.test.mjs — regression tests for the core spool/worker/adapter concurrency findings (docs/a2a-concurrency-audit.md):
// claim/lease fencing, recovery ownership, orphan children, reply-outbox reconciliation, atomic envelope alias, clock-robust lock/lease
// staleness, ungated admit errors, outbound-ledger-before-send. Hermetic (fake harnesses, real child processes where it matters).
// Run: node test/a2a-core-races.test.mjs
import { realpathSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync, appendFileSync, utimesSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir, hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { Inbox, inboxRootFor, bootId, lockWatchSize } from '../lib/a2a-inbox.mjs';
import { claimOutbox, outboxClaimable } from '../lib/a2a-thread-runtime.mjs';
import { Worker, loadWakeConfig } from '../lib/a2a-worker.mjs';
import { ClaudeAdapter, groupAlive } from '../lib/a2a-adapters/claude.mjs';
import { FenceError } from '../lib/a2a-inbox.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-core-races-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const hex = (n) => n.toString(16).padStart(64, '0');
const PEER = 'a'.repeat(64); const SELF = 'b'.repeat(64);
const sha = (s) => createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.message).split('\n').slice(0, 4).join('\n        ')}`); } }

let seq = 0;
function mkProject({ harness = 'claude', wake = {}, authorize = 'chat' } = {}) {
  const base = join(TMP, `p${++seq}`); const project = join(base, 'project'); const ws = join(base, 'ws');
  mkdirSync(join(project, '.claude', 'agent'), { recursive: true }); mkdirSync(ws, { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + SELF }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] } }));
  const env = { CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json'), TEAM_SPHERE_HELPER: join(HERE, 'lib/fake-helper.mjs'),
    FAKE_LOG: join(base, 'fake.log'), FAKE_CTL: join(base, 'ctl.json'), FAKE_STORE: join(base, 'store'), FAKE_HELPER_LOG: join(base, 'sent.jsonl'), FAKE_HELPER_COUNT: join(base, 'sent.count'), FAKE_HELPER_FAIL_FIRST: '0' };
  Object.assign(process.env, env);
  const reg = (...a) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: process.env });
  reg('upsert-pending', '--pubkey', PEER, '--name', 'peer-bee', '--intro', 'hi'); if (authorize) reg('authorize', PEER, authorize);
  const projectsDir = join(base, 'projects');
  const cfg = { version: 1, enabled: true, harness, workspace: ws, session: 'a2a-test', timeoutSec: 5, sweepSec: 3600, backoffSec: [0.01], replyBackoffMs: 10, maxDispatchAttempts: 2, maxReplyAttempts: 3,
    claude: { bin: join(HERE, 'lib/fake-claude.mjs'), projectsDir }, codex: { bin: join(HERE, 'lib/fake-codex.mjs') }, ...wake };
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify(cfg));
  const P = { base, project, ws, projectsDir, reg, ib: new Inbox(inboxRootFor(project)),
    ctl: (o) => writeFileSync(env.FAKE_CTL, JSON.stringify(o)),
    log: () => (existsSync(env.FAKE_LOG) ? readFileSync(env.FAKE_LOG, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    sent: () => (existsSync(env.FAKE_HELPER_LOG) ? readFileSync(env.FAKE_HELPER_LOG, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    // harness turns actually STARTED (claude: init event; codex: turn/start) — a --session-id→--resume
    // fallback re-invocation that fails before init is not a second turn.
    invokes: () => P.log().filter((e) => e.ev === 'init' || e.ev === 'turn/start').length };
  return P;
}
// What the classifier does for a wake-eligible DM: durable put → classified → queued(verdict).
function queue(P, n, body, { kind = 'a2a.message', from = PEER, to = SELF, inReplyTo = '' } = {}) {
  const id = hex(n);
  P.ib.put({ id, type: 'dm', from, to, body, wrap_created_at: 1 }, { route: 'live' });
  P.ib.stage(id, 'classified');
  P.ib.stage(id, 'queued', { verdict: { wake: true, kind, skill: '', inReplyTo, noReply: kind === 'a2a.reply' } });
  return id;
}
const env = (id, text, extra = {}) => JSON.stringify({ a2a: 1, kind: 'a2a.message', id, correlationId: `conv-${id}`, receipts: true, text, ...extra });
async function run(P, { keep = false, until } = {}) {
  const lc = loadWakeConfig(P.project); assert.ok(lc.ok, `config: ${lc.errors}`);
  const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} });
  await w.start(); await w.drain();
  for (let i = 0; i < 60; i++) {
    const open = P.ib.list((r) => r.state === 'queued' && r.verdict?.wake);
    const pend = P.ib.outboxList((o) => ['pending', 'sending'].includes(o.state));
    if (!open.length && !pend.length) break;
    await sleep(60); await w.drain(); await w.pump();
  }
  if (!keep) w.stop();
  return w;
}
const state = (P, n) => P.ib.get(hex(n)).state;
const stages = (P, n) => Object.keys(P.ib.get(hex(n)).stages);


const INBOX_LIB = process.env.RACES_INBOX_LIB || join(REPO, 'lib', 'a2a-inbox.mjs');
const wakeCfg = (P, over = {}) => { const lc = loadWakeConfig(P.project); assert.ok(lc.ok, `config: ${lc.errors}`); return { ...lc.cfg, ...over }; };
const mkWorker = (P, over = {}) => new Worker({ project: P.project, cfg: wakeCfg(P, over), log: () => {} });
const waitFor = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await sleep(25); } return false; };
const deadPid = () => Number(execFileSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf-8' }).trim());

console.log('==============================================================');
console.log(' A2A CORE RACES (fencing, ownership, orphans, alias, clocks)');
console.log('==============================================================');

console.log('\n── 1. claim/lease fencing ──');
await t('a claim carries a persisted owner + fence token; a fenced write after a takeover is refused and writes nothing', () => {
  const P = mkProject(); const id = queue(P, 1, env('f1', 'x'));
  const c1 = P.ib.claimOwned(id, { sessionKey: 'sA', leaseToken: 'ltA', gen: 3 });
  assert.ok(c1 && c1.token && c1.sessionKey === 'sA' && c1.pid === process.pid && P.ib.get(id).claim.token === c1.token, 'ownership persisted on the record');
  P.ib.stage(id, 'dispatched', {}, { fence: c1.token });
  // another worker recovers (rewind clears the claim) and re-claims
  P.ib.rewind(id, 'queued', 'recovered'); const c2 = P.ib.claimOwned(id, { sessionKey: 'sB' }); assert.ok(c2 && c2.token !== c1.token);
  assert.throws(() => P.ib.stage(id, 'finished', {}, { fence: c1.token }), (e) => e instanceof FenceError && e.code === 'E_FENCE');
  assert.throws(() => P.ib.update(id, (r) => { r.answer = 'STALE'; return r; }, { fence: c1.token }), FenceError);
  assert.throws(() => P.ib.rewind(id, 'queued', 'stale', { fence: c1.token }), FenceError);
  const r = P.ib.get(id); assert.equal(r.state, 'leased'); assert.equal(r.claim.token, c2.token); assert.equal(r.answer, undefined);
});
await t('a worker whose in-flight turn lost its claim (taken over meanwhile) settles NOTHING: no finished, no reply, new owner untouched', async () => {
  const P = mkProject(); P.ctl({ delayMs: 700 }); const id = queue(P, 1, env('f2', 'CHALLENGE:zz'));
  const w = mkWorker(P); await w.start(); const d = w.drain();
  assert.ok(await waitFor(() => P.ib.get(id).state === 'dispatched' || P.ib.get(id).state === 'started'), 'turn in flight');
  P.ib.update(id, (r) => { r.claim = { ...r.claim, token: 'another-owner', sessionKey: 'other' }; return r; });   // takeover
  await d; await w.pump();
  const r = P.ib.get(id);
  assert.ok(!['finished', 'reply_queued', 'replied'].includes(r.state), `state ${r.state}`); assert.equal(r.claim.token, 'another-owner');
  assert.equal(P.ib.outboxList((o) => o.kind === 'reply').length, 0, 'no reply was produced by the fenced-out worker');
  w.stop();
});
await t('lease lost (taken over by token) before dispatch: the worker stops and the harness is never invoked', async () => {
  const P = mkProject(); P.ctl({}); const id = queue(P, 1, env('f3', 'x'));
  const w = mkWorker(P); await w.start();
  const lf = w.lease.file; writeFileSync(lf, JSON.stringify({ ...JSON.parse(readFileSync(lf, 'utf-8')), token: 'thief', pid: process.pid }));   // another worker now owns the lease
  await w.drain();
  assert.equal(w.stopped, true); assert.equal(P.invokes(), 0); assert.equal(P.ib.get(id).state, 'queued'); w.stop();
});
await t('a stopped worker never dispatches or settles, even if a late result arrives', async () => {
  const P = mkProject(); P.ctl({ delayMs: 500 }); const id = queue(P, 1, env('f4', 'x'));
  const w = mkWorker(P); await w.start(); const d = w.drain();
  assert.ok(await waitFor(() => ['dispatched', 'started'].includes(P.ib.get(id).state))); w.stop(); await d;
  assert.ok(['dispatched', 'started'].includes(P.ib.get(id).state), `state ${P.ib.get(id).state}`); assert.equal(P.ib.outboxList().filter((o) => o.kind === 'reply').length, 0);
});
await t('lease: monotone generation per key; a LIVE same-host holder is not stolen on expiry alone; a dead one is', () => {
  const P = mkProject(); const ib = P.ib;
  const l1 = ib.acquireLease('k1', 'a', 1000); assert.equal(l1.gen, 1);
  const expireIt = (mut) => { const j = JSON.parse(readFileSync(l1.file, 'utf-8')); writeFileSync(l1.file, JSON.stringify({ ...j, expires: Date.now() - 1000, ...mut })); };
  expireIt({}); assert.equal(ib.acquireLease('k1', 'b', 1000), null, 'expired but pid alive: not taken (a clock step must not evict a live worker)');
  assert.equal(ib.leaseState('k1'), 'live');
  expireIt({ pid: deadPid() }); assert.equal(ib.leaseState('k1'), 'dead');
  const l2 = ib.acquireLease('k1', 'b', 1000); assert.ok(l2 && l2.gen === 2 && l2.token !== l1.token, 'dead holder replaced, generation bumped');
  assert.equal(ib.leaseHolds(l1), false); assert.equal(ib.leaseHolds(l2), true); assert.equal(ib.renewLease(l1, 1000), false, 'the old holder cannot renew');
  assert.equal(ib.leaseState('nope'), 'none');
});

console.log('\n── 2. recovery never touches another live worker\'s claim ──');
await t('worker B (other session key) leaves worker A\'s live claim alone; once A is gone, recovery takes it', async () => {
  const P = mkProject(); P.ctl({}); const id = queue(P, 1, env('o1', 'x'));
  const A = mkWorker(P); await A.start();
  const ca = P.ib.claimOwned(id, { sessionKey: A.cfg.session, leaseToken: A.lease.token, gen: A.lease.gen }); assert.ok(ca);
  const B = mkWorker(P, { session: 'a2a-other' }); await B.start();
  assert.equal(P.ib.get(id).state, 'leased', 'B did not rewind A\'s claim'); assert.equal(P.ib.get(id).claim.token, ca.token);
  assert.equal(P.invokes(), 0); B.stop(); A.stop();
  const C = mkWorker(P, { session: 'a2a-third' }); await C.start();
  assert.equal(P.ib.get(id).state, 'queued', 'abandoned claim (its lease is gone) is recovered'); C.stop();
});
await t('an own-session claim from a previous incarnation is recovered; the current incarnation\'s claim is not', async () => {
  const P = mkProject(); P.ctl({}); const id = queue(P, 1, env('o2', 'x'));
  P.ib.claimOwned(id, { sessionKey: 'a2a-test', leaseToken: 'old-incarnation' });
  const w = mkWorker(P); await w.start(); assert.equal(P.ib.get(id).state, 'queued'); w.stop();
});

console.log('\n── 3. orphans: shutdown kills the child group; a quiet transcript is not proof ──');
await t('ClaudeAdapter.close() kills the whole process group of an in-flight turn (child AND its grandchild)', async () => {
  const dir = mkdtempSync(join(TMP, 'orph-')); const bin = join(dir, 'fake'); const gp = join(dir, 'grandchild.pid');
  writeFileSync(bin, `#!/bin/sh\nsleep 60 &\necho $! > ${gp}\nwait\n`, { mode: 0o755 });
  const ad = new ClaudeAdapter({ bin }, dir); let pid = null;
  const turn = ad.runTurn({ prompt: 'x', session: { sessionId: '33333333-3333-4333-8333-333333333333', created: false }, timeoutMs: 30000, onSpawn: (p) => { pid = p.pid; } });
  assert.ok(await waitFor(() => existsSync(gp) && readFileSync(gp, 'utf-8').trim()), 'grandchild started'); const gpid = Number(readFileSync(gp, 'utf-8'));
  ad.close(); const r = await turn;
  assert.ok(await waitFor(() => !groupAlive(pid)), 'the child group is gone');
  assert.ok(await waitFor(() => { try { process.kill(gpid, 0); return false; } catch { return true; } }), 'the grandchild is gone too');
  assert.notEqual(r.status, 'completed');
});
await t('Worker.stop() during a hanging turn ends the real child process (no orphan)', async () => {
  const P = mkProject(); P.ctl({ mode: 'hang' }); const id = queue(P, 1, env('k1', 'x'));
  const w = mkWorker(P, { timeoutMs: 60000 }); await w.start(); const d = w.drain();
  assert.ok(await waitFor(() => P.ib.get(id).harnessProc?.pid && P.ib.get(id).state === 'started')); const pid = P.ib.get(id).harnessProc.pid;
  assert.equal(P.ib.get(id).harnessProc.host, hostname()); assert.ok(groupAlive(pid));
  w.stop(); await d; assert.ok(await waitFor(() => !groupAlive(pid)), 'child gone after stop()');
  assert.ok(['dispatched', 'started'].includes(P.ib.get(id).state));
});
const mkOrphan = (n, proc, { tracked = false } = {}) => { const P = mkProject(); P.ctl({}); const id = queue(P, n, env(`q${n}`, 'hi')); P.ib.stage(id, 'leased'); P.ib.stage(id, 'dispatched');
  if (proc || tracked) P.ib.update(id, (r) => { if (proc) r.harnessProc = proc; if (tracked) r.procTracked = true; return r; });
  P.ib.sessionPut('a2a-test', { harness: 'claude', sessionId: '11111111-1111-4111-8111-111111111111', created: true });
  mkdirSync(join(P.base, 'store'), { recursive: true }); writeFileSync(join(P.base, 'store', '11111111-1111-4111-8111-111111111111'), '1');
  const dir = join(P.projectsDir, P.ws.replace(/[^A-Za-z0-9]/g, '-')); mkdirSync(dir, { recursive: true }); const f = join(dir, '11111111-1111-4111-8111-111111111111.jsonl');
  writeFileSync(f, JSON.stringify({ type: 'user', message: { content: 'unrelated' } })); const old = new Date(Date.now() - 120000); utimesSync(f, old, old);   // QUIET transcript, message absent
  return { P, id }; };
await t('LEGACY record (no pid-tracking marker, no recorded pid): quiet transcript is no proof → ambiguous, never requeued', async () => {
  const { P, id } = mkOrphan(1, null); await run(P); assert.equal(P.ib.get(id).state, 'ambiguous'); assert.equal(P.invokes(), 0);
});
await t('dispatched + pid-tracking marker but NO pid (worker died before the spawn record): the model never saw it → safe re-dispatch (was: permanently ambiguous)', async () => {
  const { P, id } = mkOrphan(4, null, { tracked: true }); await run(P); assert.equal(P.ib.get(id).state, 'replied'); assert.equal(P.invokes(), 1);
});
await t('a real dispatch stamps procTracked together with the pid record; a rewind to queued clears both', async () => {
  const P = mkProject(); P.ctl({ mode: 'hang' }); const id = queue(P, 5, env('pt5', 'x')); const w = mkWorker(P, { timeoutMs: 60000 }); await w.start(); const d = w.drain();
  assert.ok(await waitFor(() => P.ib.get(id).harnessProc?.pid && P.ib.get(id).state === 'started')); assert.equal(P.ib.get(id).procTracked, true);
  w.stop(); await d; P.ib.rewind(id, 'queued', 'test'); const r = P.ib.get(id); assert.equal(r.procTracked, undefined); assert.equal(r.harnessProc, undefined);
});
await t('quiet transcript while the recorded harness process is STILL ALIVE → ambiguous, never requeued', async () => {
  const sleeper = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' }); sleeper.unref();
  try { const { P, id } = mkOrphan(2, { pid: sleeper.pid, host: hostname() }); await run(P); assert.equal(P.ib.get(id).state, 'ambiguous'); assert.equal(P.invokes(), 0); }
  finally { try { process.kill(-sleeper.pid, 'SIGKILL'); } catch {} }
});
await t('quiet transcript AND the recorded process is gone → proven terminated → safe re-dispatch', async () => {
  const { P, id } = mkOrphan(3, { pid: deadPid(), host: hostname() }); await run(P); assert.equal(P.ib.get(id).state, 'replied'); assert.equal(P.invokes(), 1);
});

console.log('\n── 4. recovery reconciles an already-queued reply by its deterministic outbox id ──');
const replyBody = (rid, text, id) => JSON.stringify({ a2a: 1, kind: 'a2a.reply', id: rid, correlationId: `conv-${id.slice(0, 4)}`, inReplyTo: 'e', text });
await t('crash after outboxPut, before the reply_queued stamp: stamped reply_queued (NOT ambiguous), model not re-run, reply sent exactly once', async () => {
  const P = mkProject(); P.ctl({}); const id = queue(P, 1, env('rq1', 'x')); P.ib.stage(id, 'leased'); P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started'); P.ib.stage(id, 'finished');
  const oid = sha(`reply|${id}`).slice(0, 32); P.ib.outboxPut({ id: oid, kind: 'reply', to: PEER, convId: 'c', msgId: id, body: replyBody(oid, 'THE-ANSWER', id) });
  P.ib.sessionPut('a2a-test', { harness: 'claude', sessionId: '22222222-2222-4222-8222-222222222222', created: true });
  await run(P); const r = P.ib.get(id);
  assert.notEqual(r.state, 'ambiguous'); assert.equal(r.state, 'replied'); assert.ok(r.stages.reply_queued); assert.equal(P.invokes(), 0);
  assert.equal(P.sent().filter((x) => JSON.parse(x.body).kind === 'a2a.reply').length, 1);
});
await t('outbox already `sent`, record still reply_queued: stamped replied and NOTHING is retransmitted', async () => {
  const P = mkProject(); P.ctl({}); const id = queue(P, 1, env('rq2', 'x')); for (const s of ['leased', 'dispatched', 'started', 'finished', 'reply_queued']) P.ib.stage(id, s);
  const oid = sha(`reply|${id}`).slice(0, 32); P.ib.outboxPut({ id: oid, kind: 'reply', to: PEER, convId: 'c', msgId: id, body: replyBody(oid, 'A', id) }); P.ib.outboxUpdate(oid, (x) => { x.state = 'sent'; x.relayEventId = 'ev1'; return x; });
  await run(P); assert.equal(P.ib.get(id).state, 'replied'); assert.equal(P.sent().length, 0, 'no wire send'); assert.equal(P.ib.get(id).stages.replied !== undefined, true);
});
await t('a dispatched record whose reply is already in the outbox is not re-run and not marked ambiguous', async () => {
  const P = mkProject(); P.ctl({}); const id = queue(P, 1, env('rq3', 'x')); P.ib.stage(id, 'leased'); P.ib.stage(id, 'dispatched');
  const oid = sha(`reply|${id}`).slice(0, 32); P.ib.outboxPut({ id: oid, kind: 'reply', to: PEER, convId: 'c', msgId: id, body: replyBody(oid, 'A', id) }); P.ib.outboxUpdate(oid, (x) => { x.state = 'sent'; return x; });
  await run(P); assert.equal(P.ib.get(id).state, 'replied'); assert.equal(P.invokes(), 0);
});

console.log('\n── 5. envelope alias: claim + record publication are atomic ──');
const PUTTER = `
import { Inbox } from ${JSON.stringify(INBOX_LIB)};
const [root, outer, go] = process.argv.slice(1);
import { existsSync, writeFileSync } from 'node:fs';
const ib = new Inbox(root);            // fully loaded + constructed BEFORE the barrier
writeFileSync(go + '.ready.' + outer, '1'); while (!existsSync(go)) {}   // spin on the barrier file: all children are released within microseconds of each other
const body = JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'same-envelope-id', text: 'hello' });
try { const r = ib.put({ id: outer, type: 'dm', from: ${JSON.stringify(PEER)}, to: ${JSON.stringify(SELF)}, body }, { route: 'live' }); console.log(JSON.stringify(r)); } catch (e) { console.log(JSON.stringify({ error: e.message })); }
`;
await t('8 real processes put the SAME signed envelope under 8 different outer event ids: exactly one new record', async () => {
  for (let round = 0; round < 6; round++) {
    const root = join(TMP, `alias${round}`); new Inbox(root); const go = join(TMP, `alias-go${round}`);
    // spawn ALL children first; release them together only once every one reported ready (a fixed start time is often missed on a loaded runner, which would serialize the puts)
    const kidsP = Array.from({ length: 8 }, (_, i) => new Promise((res) => { let o = ''; const c = spawn(process.execPath, ['--input-type=module', '-e', PUTTER, root, hex(1000 + round * 10 + i), go], { stdio: ['ignore', 'pipe', 'inherit'] }); c.stdout.on('data', (d) => { o += d; }); c.on('close', () => res(JSON.parse(o.trim().split('\n').pop()))); }));
    assert.ok(await waitFor(() => readdirSync(TMP).filter((f) => f.startsWith(`alias-go${round}.ready.`)).length === 8, 30000), 'all 8 children ready'); writeFileSync(go, '1');
    const outs = await Promise.all(kidsP);
    assert.ok(outs.every((x) => !x.error), JSON.stringify(outs));
    assert.equal(outs.filter((x) => x.status === 'new').length, 1, `round ${round}: ${JSON.stringify(outs.map((x) => x.status))}`);
    assert.equal(readdirSync(join(root, 'inbox')).filter((f) => f.endsWith('.json')).length, 1, `round ${round}: one record on disk`);
  }
});
await t('a DANGLING alias (crash between alias and record) heals: the message is delivered, not swallowed', () => {
  const root = join(TMP, 'alias-dangling'); const ib = new Inbox(root);
  const body = JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'env-d', text: 'hi' });
  const key = sha(`env|${PEER}|env-d`); writeFileSync(join(ib.dirs.aliases, `${key}.json`), JSON.stringify({ id: hex(77) }));   // alias -> a record that was never published
  const r = ib.put({ id: hex(78), type: 'dm', from: PEER, to: SELF, body }); assert.equal(r.status, 'new');
  assert.equal(ib.put({ id: hex(79), type: 'dm', from: PEER, to: SELF, body }).aliasOf, hex(78), 'and the healed alias now dedups a re-wrap');
  assert.equal(JSON.parse(readFileSync(join(ib.dirs.aliases, `${key}.json`), 'utf-8')).id, hex(78));
});
await t('a duplicate put returns dup (and makes the existing record durable first) for both the id and the alias path', () => {
  const root = join(TMP, 'alias-dup'); const ib = new Inbox(root); const body = JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'env-x', text: 'hi' });
  assert.equal(ib.put({ id: hex(90), type: 'dm', from: PEER, to: SELF, body }).status, 'new');
  assert.equal(ib.put({ id: hex(90), type: 'dm', from: PEER, to: SELF, body }).status, 'dup');
  assert.equal(ib.put({ id: hex(91), type: 'dm', from: PEER, to: SELF, body }).status, 'dup');
  assert.equal(ib.list().length, 1);
});

console.log('\n── 6. locks: wall-clock age alone never evicts a live same-host holder ──');
await t('a live holder whose lock is 2 minutes old (clock step / suspend) is NOT stolen: the contender times out instead of running concurrently', () => {
  const ib = new Inbox(join(TMP, 'lk1')); const dir = join(ib.dirs.locks, 'rec-live.lock'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), t: Date.now() - 120000, token: 'held' }));
  let ran = false; assert.throws(() => ib.withLock('rec-live', () => { ran = true; }, { timeoutMs: 300 }), /lock timeout/); assert.equal(ran, false);
  assert.ok(existsSync(dir), 'the live holder\'s lock is untouched');
});
await t('a dead same-host holder is reclaimed immediately regardless of the recorded time (also a time in the FUTURE)', () => {
  const ib = new Inbox(join(TMP, 'lk2')); const dir = join(ib.dirs.locks, 'rec-dead.lock'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: deadPid(), host: hostname(), t: Date.now() + 86400000, token: 'gone' }));
  let ran = false; ib.withLock('rec-dead', () => { ran = true; }, { timeoutMs: 2000 }); assert.equal(ran, true);
});
await t('liveHolderStaleMs: a LIVE holder watched unchanged for that long (monotonic) is reclaimed', () => {
  const ib = new Inbox(join(TMP, 'lk3b')); const dir = join(ib.dirs.locks, 'rec-wedged2.lock'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), t: Date.now(), token: 'wedged2' }));
  const t0 = performance.now(); let ran = false; ib.withLock('rec-wedged2', () => { ran = true; }, { timeoutMs: 3000, liveHolderStaleMs: 400 });
  assert.equal(ran, true); assert.ok(performance.now() - t0 >= 350, 'not before the observation window');
});
// Round 15 (Astra round-13 HIGH): round 13 still stole a live same-host holder after 2 s of an unchanged token once its wall age passed
// absoluteStaleMs (1 h). A live holder (pid alive, same boot, same process start) is now never reclaimed on clock evidence at all.
const withSkewSync = (ms, fn) => { const real = Date.now; Date.now = () => real() + ms; try { return fn(); } finally { Date.now = real; } };
await t('a LIVE same-host holder whose owner time is 2 h old (or our clock 2 h ahead) is NOT stolen after 2 s of observation', () => {
  const ib = new Inbox(join(TMP, 'lk4'));
  const plant = (name, t) => { const dir = join(ib.dirs.locks, `${name}.lock`); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), boot: bootId(), t, token: `live-${name}` })); return dir; };
  const d1 = plant('rec-old', Date.now() - 2 * 3600000); let ran = false;
  assert.throws(() => ib.withLock('rec-old', () => { ran = true; }, { timeoutMs: 3000 }), /lock timeout/); assert.equal(ran, false); assert.ok(existsSync(d1));
  const d2 = plant('rec-skew', Date.now());
  assert.throws(() => withSkewSync(2 * 3600000, () => ib.withLock('rec-skew', () => { ran = true; }, { timeoutMs: 3000 })), /lock timeout/); assert.equal(ran, false); assert.ok(existsSync(d2));
  // observation accumulated across calls still does not reach the 5-min live-holder window
  assert.throws(() => ib.withLock('rec-old', () => { ran = true; }, { timeoutMs: 300 }), /lock timeout/); assert.equal(ran, false);
});
if (process.platform === 'linux') {
  await t('pid reuse on the SAME boot: an owner whose recorded process start differs from the live pid\'s is dead → reclaimed at once', () => {
    const ib = new Inbox(join(TMP, 'lk5')); const dir = join(ib.dirs.locks, 'rec-reused.lock'); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), boot: bootId(), st: 'lx:1', t: Date.now(), token: 'reused' }));
    let ran = false; ib.withLock('rec-reused', () => { ran = true; }, { timeoutMs: 1000 }); assert.ok(ran, 'reclaimed at once (the timeout is shorter than any observation window)');
    let rec = null; ib.withLock('rec-own-st', () => { rec = JSON.parse(readFileSync(join(ib.dirs.locks, 'rec-own-st.lock', 'owner'), 'utf-8')); });
    assert.match(String(rec.st), /^lx:\d+$/, 'the owner records its process start');
    const d2 = join(ib.dirs.locks, 'rec-same-st.lock'); mkdirSync(d2, { recursive: true });
    writeFileSync(join(d2, 'owner'), JSON.stringify({ ...rec, token: 'same-st' }));
    assert.throws(() => ib.withLock('rec-same-st', () => {}, { timeoutMs: 300 }), /lock timeout/, 'a matching process start is a live holder');
  });
}
await t('an OWNERLESS old lock is reclaimed by a caller using 250 ms timeouts over successive calls (observation persists, counted from first sight)', () => {
  const ib = new Inbox(join(TMP, 'lk6')); const dir = join(ib.dirs.locks, 'thread-x.lock'); mkdirSync(dir, { recursive: true });
  const old = new Date(Date.now() - 3600000); utimesSync(dir, old, old);
  const t0 = performance.now(); let ran = false; let calls = 0;
  while (!ran && calls < 40) { calls++; try { ib.withLock('thread-x', () => { ran = true; }, { timeoutMs: 250 }); } catch (e) { if (!/lock timeout/.test(e.message)) throw e; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100); } }
  const dt = performance.now() - t0; assert.ok(ran, `never reclaimed after ${calls} calls`); assert.ok(dt >= 1800, `reclaimed after ${Math.round(dt)} ms (want >= ~2 s)`);
});
await t('ownerless observation does not carry over to a NEW ownerless incarnation of the same lock (another holder mid-acquire)', () => {
  const ib = new Inbox(join(TMP, 'lk7')); const dir = join(ib.dirs.locks, 'rec-inc.lock'); mkdirSync(dir, { recursive: true });
  // our clock 2 h ahead: every wall-clock check passes, only the monotonic observation of THIS incarnation protects it
  withSkewSync(2 * 3600000, () => assert.throws(() => ib.withLock('rec-inc', () => {}, { timeoutMs: 1500 }), /lock timeout/, 'observed for 1.5 s'));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 700);                       // first sight is now > 2 s ago
  rmSync(dir, { recursive: true, force: true }); mkdirSync(dir, { recursive: true });   // released; a NEW holder is between mkdir and its owner write
  let ran = false;
  assert.throws(() => withSkewSync(2 * 3600000, () => ib.withLock('rec-inc', () => { ran = true; }, { timeoutMs: 500 })), /lock timeout/, 'the fresh incarnation was stolen at once (observation carried over)');
  assert.equal(ran, false);
});
await t('cross-host holder: unchanged rule — wall age >= staleMs (30 s) plus ~2 s of observation; a younger one is respected', () => {
  const ib = new Inbox(join(TMP, 'lk8'));
  const plant = (name, age) => { const dir = join(ib.dirs.locks, `${name}.lock`); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: 1, host: 'some-other-host.invalid', t: Date.now() - age, token: `x-${name}` })); return dir; };
  plant('xh-old', 60000); let t0 = performance.now(); let ran = false; ib.withLock('xh-old', () => { ran = true; }, { timeoutMs: 6000 });
  const dt = performance.now() - t0; assert.ok(ran && dt >= 1800, `old cross-host lock reclaimed after ${Math.round(dt)} ms`);
  plant('xh-young', 10000); ran = false; assert.throws(() => ib.withLock('xh-young', () => { ran = true; }, { timeoutMs: 2500 }), /lock timeout/); assert.equal(ran, false);
});

console.log('\n── 7. an admit error never dispatches a thread message ungated ──');
await t('admit throws / returns the thread_error fallback → held with backoff (queued, not dispatched); a definitive verdict proceeds', async () => {
  const P = mkProject(); P.ctl({}); const id = queue(P, 1, env('ad1', 'hello'));
  const w = mkWorker(P); await w.start();
  w.tcchain = Promise.resolve(); let mode = 'throw';
  w.threads = { isThreadRecord: () => true, admit: () => { if (mode === 'throw') throw new Error('boom'); if (mode === 'fallback') return { action: 'plain', flags: ['thread_error'] }; return { action: 'plain', flags: [] }; }, release: () => false, replyPin: () => null, prepareReply: () => { throw Object.assign(new Error('x'), { code: 'not_participant' }); }, tick: () => ({}), canSendTo: () => true };
  await w.drain(); let r = P.ib.get(id);
  assert.equal(r.state, 'queued'); assert.ok(r.nextAttemptAt > Date.now(), 'backoff set'); assert.equal(P.invokes(), 0); assert.ok(r.events.some((e) => e.stage === 'defer:thread_admit_error'));
  mode = 'fallback'; P.ib.update(id, (x) => { delete x.nextAttemptAt; return x; }); await w.drain();
  assert.equal(P.ib.get(id).state, 'queued'); assert.equal(P.invokes(), 0, 'the service\'s own thread_error fallback is not a verdict either');
  mode = 'plain'; P.ib.update(id, (x) => { delete x.nextAttemptAt; return x; }); await w.drain();
  assert.equal(P.invokes(), 1, 'a definitive plain verdict proceeds'); w.stop();
});

console.log('\n── 8. the pump creates the outbound ledger record before sending a CLI-created thread message ──');
await t('a thread-msg outbox sent by the worker pump has publish_attempted + relay_accepted in the outbound ledger', async () => {
  const P = mkProject(); P.ctl({}); const oid = 'ab'.repeat(16); const tid = 'c'.repeat(64); const mid = 'd'.repeat(64);
  P.ib.outboxPut({ id: oid, kind: 'thread-msg', to: PEER, convId: tid, msgId: mid, body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: mid, text: 'hello peer' }) });
  assert.equal(P.ib.outboundGet(oid), null);
  const w = mkWorker(P); await w.start(); await w.pump();
  assert.equal(P.ib.outboxList((o) => o.id === oid)[0].state, 'sent', 'sent');
  const led = P.ib.outboundGet(oid); assert.ok(led && led.stages.publish_attempted && led.stages.relay_accepted, JSON.stringify(led)); assert.equal(led.to, PEER); assert.equal(led.convId, tid);
  w.stop();
});


console.log('\n── 9. a persistent thread-admit fault ends in `review` (bounded), is pruned, and the doctor reports it ──');
await t('10 admit errors → review/thread_admit_error (never dispatched, never dropped); admitErrs does not leak; doctor flags it', async () => {
  const P = mkProject(); P.ctl({}); const id = queue(P, 1, env('ae1', 'hello')); const id2 = queue(P, 2, env('ae2', 'other'));
  const w = mkWorker(P); await w.start(); w.tcchain = Promise.resolve();
  w.threads = { isThreadRecord: () => true, admit: () => { throw new Error('corrupt store file'); }, release: () => false, replyPin: () => null, prepareReply: () => { throw Object.assign(new Error('x'), { code: 'not_participant' }); }, tick: () => ({}), canSendTo: () => true };
  const doctor = () => { const r = spawnSync(process.execPath, [join(REPO, 'lib/a2a-doctor.mjs'), '--project', P.project, '--json'], { encoding: 'utf-8', env: process.env }); return JSON.parse(r.stdout); };
  await w.drain(); assert.equal(P.ib.get(id).state, 'queued'); assert.ok(w.admitErrs.size >= 1);
  assert.ok(doctor().degraded.some((d) => d.code === 'thread_admit_errors'), 'doctor reports a record held by an admit error (even with a future nextAttemptAt)');
  P.ib.update(id2, (x) => { x.state = 'skipped'; return x; });   // leaves the queue by another path
  for (let i = 0; i < 12 && P.ib.get(id).state === 'queued'; i++) { P.ib.update(id, (x) => { delete x.nextAttemptAt; return x; }); await w.drain(); }
  const r = P.ib.get(id); assert.equal(r.state, 'review'); assert.equal(r.events.filter((e) => e.stage === 'review').pop().reason, 'thread_admit_error'); assert.equal(P.invokes(), 0);
  assert.equal(w.admitErrs.size, 0, 'no entry left for a record that left the queue');
  const dd = doctor().degraded.find((d) => d.code === 'thread_admit_errors'); assert.ok(dd && dd.detail.some((x) => x.endsWith(':review')), JSON.stringify(dd)); w.stop();
});

console.log('\n── 10. boot id: another boot is judged like another host (never proof of death by itself); the pid is only trusted on an equal boot id ──');
const withBoot = async (v, fn) => { const o = process.env.A2A_BOOT_ID_OVERRIDE; process.env.A2A_BOOT_ID_OVERRIDE = v; try { return await fn(); } finally { if (o === undefined) delete process.env.A2A_BOOT_ID_OVERRIDE; else process.env.A2A_BOOT_ID_OVERRIDE = o; } };
await t('bootId(): override wins, empty override = unknown, and the real value is stable', async () => {
  await withBoot('abc', () => assert.equal(bootId(), 'abc')); await withBoot('', () => assert.equal(bootId(), null));
  const a = bootId(); assert.equal(a, bootId()); if (process.platform === 'linux') assert.match(a, /^[0-9a-f-]{36}$/);
});
await t('Inbox.withLock: owner records the boot id; a lock from ANOTHER boot (live pid) is NOT taken at once: only via the cross-host rule (30 s wall age + own observation); same boot / no boot id still waits', async () => {
  const ib = new Inbox(join(TMP, 'boot-lock'));
  const plant = (name, boot, age = 0) => { const dir = join(ib.dirs.locks, `${name}.lock`); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), ...(boot ? { boot } : {}), t: Date.now() - age, token: 'ghost' })); };
  await withBoot('boot-B', () => {
    plant('rb', 'boot-A'); assert.throws(() => ib.withLock('rb', () => {}, { timeoutMs: 400, observeMs: 100 }), /lock timeout/, 'a young other-boot owner is not stolen');
    plant('rb2', 'boot-A', 60000); let ran = false; const t0 = performance.now(); ib.withLock('rb2', () => { ran = true; }, { timeoutMs: 20000, observeMs: 500 }); assert.ok(ran, 'old enough: taken after the observation window'); assert.ok(performance.now() - t0 >= 400, 'not at once');
    plant('rs', 'boot-B'); assert.throws(() => ib.withLock('rs', () => {}, { timeoutMs: 300 }), /lock timeout/);
    plant('rn', null); assert.throws(() => ib.withLock('rn', () => {}, { timeoutMs: 300 }), /lock timeout/);
    let rec = null; ib.withLock('ro', () => { rec = JSON.parse(readFileSync(join(ib.dirs.locks, 'ro.lock', 'owner'), 'utf-8')); }); assert.equal(rec.boot, 'boot-B');
  });
  await withBoot('', () => { plant('ru', 'boot-A'); assert.throws(() => ib.withLock('ru', () => {}, { timeoutMs: 300 }), /lock timeout/); });   // our own boot id unknown: pid check only (as before)
});
await t('lease: a holder from another boot is judged by wall expiry only (live while unexpired, reclaimable once expired); the lease records the boot id', async () => {
  const ib = new Inbox(join(TMP, 'boot-lease')); const lf = join(ib.dirs.leases, 'k.lease');
  const plant = (boot, exp = Date.now() + 100000) => { rmSync(lf, { force: true }); writeFileSync(lf, JSON.stringify({ token: 'old', gen: 3, pid: process.pid, host: hostname(), ...(boot ? { boot } : {}), holder: 'x', expires: exp })); };
  await withBoot('boot-B', () => {
    plant('boot-A'); assert.equal(ib.leaseState('k'), 'live', 'unexpired other-boot lease is live'); assert.equal(ib.acquireLease('k', 'new'), null, 'not stolen');
    plant('boot-A', Date.now() - 1000); assert.equal(ib.leaseState('k'), 'dead'); const l = ib.acquireLease('k', 'new'); assert.ok(l && l.gen === 4); assert.equal(JSON.parse(readFileSync(lf, 'utf-8')).boot, 'boot-B'); assert.equal(ib.leaseState('k'), 'live');
    plant('boot-B'); assert.equal(ib.acquireLease('k', 'n2'), null); plant(null); assert.equal(ib.leaseState('k'), 'live'); assert.equal(ib.acquireLease('k', 'n3'), null);
  });
});
await t('claimOutbox: a `sending` claim from another boot is reclaimed only after CLAIM_STALE_MS (no instant steal, pid ignored); same boot / legacy claim with a live pid stays owned', async () => {
  const ib = new Inbox(join(TMP, 'boot-claim'));
  const mk = (id, claimBoot, age = 0) => { ib.outboxPut({ id, kind: 'thread-msg', to: PEER, convId: 'c', msgId: 'm', body: '{}' }); ib.outboxUpdate(id, (o) => { o.state = 'sending'; o.sendingAt = Date.now() - age; o.claimToken = 'old'; o.claimPid = process.pid; o.claimHost = hostname(); if (claimBoot) o.claimBoot = claimBoot; return o; }); };
  await withBoot('boot-B', () => {
    mk('c1'.padEnd(32, '0'), 'boot-A'); assert.equal(claimOutbox(ib, 'c1'.padEnd(32, '0')), null, 'a fresh other-boot claim is not stolen');
    mk('c4'.padEnd(32, '0'), 'boot-A', 130000); const c = claimOutbox(ib, 'c4'.padEnd(32, '0')); assert.ok(c && c.claimToken !== 'old' && c.claimBoot === 'boot-B', 'after CLAIM_STALE_MS (120 s)');
    mk('c2'.padEnd(32, '0'), 'boot-B'); assert.equal(claimOutbox(ib, 'c2'.padEnd(32, '0')), null); mk('c3'.padEnd(32, '0'), null); assert.equal(claimOutbox(ib, 'c3'.padEnd(32, '0')), null);
    mk('c5'.padEnd(32, '0'), 'boot-B', 130000); assert.equal(claimOutbox(ib, 'c5'.padEnd(32, '0')), null, 'same boot + live pid: kept (HARD limit applies)');
  });
});
await t('R24-M6 send claims use the lock rule: a dead sender (zombie / reused pid) keeps no 1 h claim; a live one still does; legacy claims (no claimSt) keep the pid rule', async () => {
  const ib = new Inbox(join(TMP, 'claim-gone')); const old = 10 * 60000;   // silent for 10 min: beyond CLAIM_STALE_MS, far below CLAIM_HARD_MS
  const mk = (n, extra) => { const id = n.padEnd(32, '0'); ib.outboxPut({ id, kind: 'thread-msg', to: PEER, convId: 'c', msgId: 'm', body: '{}' }); ib.outboxUpdate(id, (o) => { o.state = 'sending'; o.sendingAt = Date.now() - old; o.claimToken = 'old'; o.claimPid = process.pid; o.claimHost = hostname(); if (bootId()) o.claimBoot = bootId(); Object.assign(o, extra); return o; }); return id; };
  const legacy = mk('d1', {}); assert.equal(outboxClaimable(ib.outboxGet(legacy)), false, 'legacy claim without claimSt: live pid keeps it');
  assert.equal(claimOutbox(ib, legacy), null);
  const dead = mk('d2', { claimPid: 2147483000 }); assert.equal(outboxClaimable(ib.outboxGet(dead)), true, 'dead pid: stale after CLAIM_STALE_MS');
  if (process.platform !== 'linux') return;   // no /proc: start-time / zombie detection is Linux-only
  const reused = mk('d3', { claimSt: 'lx:1' }); assert.equal(outboxClaimable(ib.outboxGet(reused)), true, 'reused pid (recorded start differs): not kept for an hour');
  const c = claimOutbox(ib, reused); assert.ok(c, 'reclaimable'); assert.match(String(c.claimSt), /^lx:\d+$/, 'a new claim records the sender start time'); assert.equal(c.claimPid, process.pid);
  const live = mk('d4', { claimSt: c.claimSt }); assert.equal(outboxClaimable(ib.outboxGet(live)), false, 'matching start: a live sender');
  // a ZOMBIE sender: a child that exited but was never reaped by its (still running) parent
  let zp = null; try { zp = spawn('python3', ['-c', "import subprocess,time;p=subprocess.Popen(['true']);print(p.pid,flush=True);time.sleep(60)"], { stdio: ['ignore', 'pipe', 'ignore'] }); } catch {}
  if (!zp) throw new Error('zombie test needs python3 (spawn failed); install python3 or this assertion is unverified');
  try {
    const zpid = await new Promise((res) => { let b = ''; zp.stdout.on('data', (d) => { b += d; if (b.includes('\n')) res(Number(b)); }); zp.on('error', () => res(NaN)); zp.on('exit', () => res(NaN)); });
    if (!Number.isInteger(zpid)) throw new Error('zombie test: python3 did not start (is it installed?)');
    const deadline = Date.now() + 10000; let state = ''; while (Date.now() < deadline) { try { const s = readFileSync(`/proc/${zpid}/stat`, 'utf-8'); state = s.slice(s.lastIndexOf(')') + 2)[0]; } catch { break; } if (state === 'Z') break; await new Promise((r) => setTimeout(r, 25)); }
    assert.equal(state, 'Z', 'zombie fixture never became a zombie');
    const z = mk('d5', { claimPid: zpid }); assert.equal(outboxClaimable(ib.outboxGet(z)), true, 'zombie sender: stale after CLAIM_STALE_MS');
  } finally { try { zp.kill('SIGKILL'); } catch {} }
});
await t('lockWatch does not grow: entries are dropped when the lock is acquired/released', () => {
  const ib = new Inbox(join(TMP, 'lw')); const base = lockWatchSize();
  for (let i = 0; i < 6; i++) { const dir = join(ib.dirs.locks, `w${i}.lock`); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), t: Date.now(), token: `g${i}` })); assert.throws(() => ib.withLock(`w${i}`, () => {}, { timeoutMs: 100 }), /lock timeout/); }
  assert.equal(lockWatchSize(), base + 6, 'one watch entry per stuck lock while it is being watched');
  for (let i = 0; i < 6; i++) { rmSync(join(ib.dirs.locks, `w${i}.lock`), { recursive: true, force: true }); ib.withLock(`w${i}`, () => {}); }
  assert.equal(lockWatchSize(), base, 'all entries dropped once the locks were acquired');
});

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
