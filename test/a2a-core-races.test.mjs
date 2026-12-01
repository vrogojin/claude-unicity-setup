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
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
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
const mkOrphan = (n, proc) => { const P = mkProject(); P.ctl({}); const id = queue(P, n, env(`q${n}`, 'hi')); P.ib.stage(id, 'leased'); P.ib.stage(id, 'dispatched');
  if (proc) P.ib.update(id, (r) => { r.harnessProc = proc; return r; });
  P.ib.sessionPut('a2a-test', { harness: 'claude', sessionId: '11111111-1111-4111-8111-111111111111', created: true });
  mkdirSync(join(P.base, 'store'), { recursive: true }); writeFileSync(join(P.base, 'store', '11111111-1111-4111-8111-111111111111'), '1');
  const dir = join(P.projectsDir, P.ws.replace(/[^A-Za-z0-9]/g, '-')); mkdirSync(dir, { recursive: true }); const f = join(dir, '11111111-1111-4111-8111-111111111111.jsonl');
  writeFileSync(f, JSON.stringify({ type: 'user', message: { content: 'unrelated' } })); const old = new Date(Date.now() - 120000); utimesSync(f, old, old);   // QUIET transcript, message absent
  return { P, id }; };
await t('quiet transcript WITHOUT proof the old execution ended (no recorded pid) → ambiguous, never requeued', async () => {
  const { P, id } = mkOrphan(1, null); await run(P); assert.equal(P.ib.get(id).state, 'ambiguous'); assert.equal(P.invokes(), 0);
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
const t0 = Number(go); while (Date.now() < t0) {}
const ib = new Inbox(root);
const body = JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'same-envelope-id', text: 'hello' });
try { const r = ib.put({ id: outer, type: 'dm', from: ${JSON.stringify(PEER)}, to: ${JSON.stringify(SELF)}, body }, { route: 'live' }); console.log(JSON.stringify(r)); } catch (e) { console.log(JSON.stringify({ error: e.message })); }
`;
await t('8 real processes put the SAME signed envelope under 8 different outer event ids: exactly one new record', async () => {
  for (let round = 0; round < 6; round++) {
    const root = join(TMP, `alias${round}`); new Inbox(root); const go = Date.now() + 600;
    const outs = await Promise.all(Array.from({ length: 8 }, (_, i) => new Promise((res) => { let o = ''; const c = spawn(process.execPath, ['--input-type=module', '-e', PUTTER, root, hex(1000 + round * 10 + i), String(go)], { stdio: ['ignore', 'pipe', 'inherit'] }); c.stdout.on('data', (d) => { o += d; }); c.on('close', () => res(JSON.parse(o.trim().split('\n').pop()))); })));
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
await t('a holder watched unchanged for hardStaleMs of MONOTONIC time is reclaimed even though its wall age looks fresh', () => {
  const ib = new Inbox(join(TMP, 'lk3')); const dir = join(ib.dirs.locks, 'rec-wedged.lock'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), t: Date.now(), token: 'wedged' }));
  let ran = false; ib.withLock('rec-wedged', () => { ran = true; }, { timeoutMs: 3000, hardStaleMs: 300 }); assert.equal(ran, true);
});

console.log('\n── 7. an admit error never dispatches a thread message ungated ──');
await t('admit throws / returns the thread_error fallback → held with backoff (queued, not dispatched); a definitive verdict proceeds', async () => {
  const P = mkProject(); P.ctl({}); const id = queue(P, 1, env('ad1', 'hello'));
  const w = mkWorker(P); await w.start();
  w.tcchain = Promise.resolve(); let mode = 'throw';
  w.threads = { isThreadRecord: () => true, admit: () => { if (mode === 'throw') throw new Error('boom'); if (mode === 'fallback') return { action: 'plain', flags: ['thread_error'] }; return { action: 'plain', flags: [] }; }, release: () => false, hasReplyPin: () => false, prepareReply: () => { throw Object.assign(new Error('x'), { code: 'not_participant' }); }, tick: () => ({}), canSendTo: () => true };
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

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
