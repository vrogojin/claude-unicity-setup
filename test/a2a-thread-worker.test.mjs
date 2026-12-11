// a2a-thread-worker.test.mjs — hermetic worker-level tests for A2A threads (design: docs/a2a-threads-design.md v2).
//
// Real Worker + real ThreadService/ThreadStore/Inbox + real BIP-340 signatures (lib/a2a-thread-crypto.mjs, zero-dep);
// fake claude harness and fake transport helper (test/lib/*). The classifier/daemon are simulated by staging records
// exactly as classify-inbound.sh would (classified -> queued{verdict}, or loop_suppressed{verdict} for control kinds).
// CI-hermetic: node: builtins + relative imports only; no network, no real identity, no npm.
//
// Run:  node test/a2a-thread-worker.test.mjs        (ONLY=<substring> runs matching scenarios)
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { Worker, loadWakeConfig } from '../lib/a2a-worker.mjs';
import { ThreadStore } from '../lib/a2a-thread-store.mjs';
import { buildMessage, validateEnvelope, outboxIdFor } from '../lib/a2a-thread.mjs';
import { pubkeyXOnly } from '../lib/a2a-thread-crypto.mjs';
import { openThreadRuntime, sendOutboxIds, claimOutbox, touchClaim, finalizeOutbox, sendOutboxRecord, relaySend, CLAIM_STALE_MS, CLAIM_HARD_MS } from '../lib/a2a-thread-runtime.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-thread-worker-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const sha = (s) => createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex8 = (s) => s.slice(0, 8);

// Fixed throwaway keys (never used anywhere else).
const mkKey = (c) => { const priv = c.repeat(64); return { priv, hex: pubkeyXOnly(priv) }; };
const SELFK = mkKey('1'); const SELFX = SELFK.hex;
const P1 = mkKey('2'); const P2 = mkKey('3'); const P3 = mkKey('4'); const P4 = mkKey('5');

const ONLY = process.env.ONLY || '';
let failed = 0;
async function t(name, fn) {
  if (ONLY && !name.includes(ONLY)) return;
  try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); }
  catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 6).join('\n        ')}`); }
}

let seq = 0;
function mkProject({ thread = {}, enableThreads = true, wake = {}, authorize = [P1], harness = 'claude' } = {}) {
  const base = join(TMP, `p${++seq}`); const project = join(base, 'project'); const ws = join(base, 'ws');
  mkdirSync(join(project, '.claude', 'agent'), { recursive: true }); mkdirSync(ws, { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + SELFX }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] } }));
  const env = { CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json'), TEAM_SPHERE_HELPER: join(HERE, 'lib/fake-helper.mjs'),
    FAKE_LOG: join(base, 'fake.log'), FAKE_CTL: join(base, 'ctl.json'), FAKE_STORE: join(base, 'store'), FAKE_HELPER_LOG: join(base, 'sent.jsonl'), FAKE_HELPER_COUNT: join(base, 'sent.count'), FAKE_HELPER_FAIL_FIRST: '0',
    FAKE_SIGNING_PRIV: SELFK.priv };
  Object.assign(process.env, env);
  delete process.env.A2A_THREAD_SIGNING_HELPER;
  const reg = (...a) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: process.env });
  for (const [i, p] of authorize.entries()) { reg('upsert-pending', '--pubkey', p.hex, '--name', `peer-${i}-${hex8(p.hex)}`, '--intro', 'hi'); reg('authorize', p.hex, 'chat'); }
  const cfg = { version: 1, enabled: true, harness, workspace: ws, session: 'a2a-test', timeoutSec: 8, sweepSec: 3600, backoffSec: [0.01], replyBackoffMs: 10, maxDispatchAttempts: 2, maxReplyAttempts: 3,
    claude: { bin: join(HERE, 'lib/fake-claude.mjs'), projectsDir: join(base, 'projects') }, codex: { bin: join(HERE, 'lib/fake-codex.mjs') },
    ...(enableThreads ? { thread: { enabled: true, gapTimeoutSec: 1.5, catchUpSec: 3600, receiptWaitSec: 2, controlSweepSec: 0.4, ...thread } } : {}), ...wake };
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify(cfg));
  const readJsonl = (f) => (existsSync(f) ? readFileSync(f, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const P = { base, project, ws, reg, ib: new Inbox(inboxRootFor(project)), store: new ThreadStore(inboxRootFor(project)), hooks: join(project, '.claude/hooks'),
    ctl: (o) => writeFileSync(env.FAKE_CTL, JSON.stringify(o)),
    log: () => readJsonl(env.FAKE_LOG),
    sent: () => readJsonl(env.FAKE_HELPER_LOG).map((x) => ({ ...x, env: (() => { try { return JSON.parse(x.body); } catch { return null; } })() })),
    invokes: () => P.log().filter((e) => e.ev === 'init').length,
    prompts: () => P.log().filter((e) => e.ev === 'invoke').map((e) => e.prompt) };
  P.ctl({});
  return P;
}

// ---- message builders (signed by the peer's key) ----
const clock = () => Date.now() + (++seq);
const bm = (peer, o) => buildMessage({ privHex: peer.priv, ts: clock(), ...o });
const genesis = (peer, parts, to, o = {}) => bm(peer, { kind: 'a2a.message', tid: null, topic: 'topic', participants: [...parts].sort(), to, text: 'genesis', ...o });
const child = (peer, tid, parents, to, o = {}) => bm(peer, { kind: 'a2a.message', tid, parents, to, text: `child-${seq}`, ...o });

// ---- what the classifier does ----
function recvT(P, from, built, { verdictKind } = {}) {
  const id = sha(`wrap${++seq}`);
  P.ib.put({ id, type: 'dm', from: from.hex, to: SELFX, body: built.json, wrap_created_at: Math.floor(Date.now() / 1000) }, { route: 'live' });
  P.ib.stage(id, 'classified');
  const kind = verdictKind || built.envelope.kind;
  P.ib.stage(id, 'queued', { verdict: { wake: true, kind, skill: '', inReplyTo: built.envelope.inReplyTo || '', noReply: kind === 'a2a.reply' } });
  return id;
}
function stageCtl(P, from, kind, bodyObj) {
  const id = sha(`ctl${++seq}`);
  P.ib.put({ id, type: 'dm', from: from.hex, to: SELFX, body: JSON.stringify(bodyObj), wrap_created_at: Math.floor(Date.now() / 1000) }, { route: 'live' });
  P.ib.stage(id, 'classified'); P.ib.stage(id, 'loop_suppressed', { verdict: { wake: false, kind } });
  return id;
}
const syncBody = (tid, o = {}) => ({ a2a: 1, kind: 'a2a.thread.sync', rid: `rid${String(++seq).padStart(8, '0')}`, tid, heads: [], want: [], ...o });
const batchBody = (tid, raws, o = {}) => ({ a2a: 1, kind: 'a2a.thread.batch', rid: `rid${String(++seq).padStart(8, '0')}`, tid, messages: raws.map((r) => JSON.parse(r)), part: 1, of: 1, ...o });

async function mkWorker(P) {
  const lc = loadWakeConfig(P.project); assert.ok(lc.ok, `config: ${lc.errors}`);
  const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} });
  await w.start();
  return w;
}
// Poll-drive a started worker until cond() (the tests are the "daemon"): drain + pump + sleep.
async function until(w, cond, ms = 12000) {
  const t0 = Date.now();
  for (;;) {
    await w.drain(); await w.pump();
    if (cond()) return true;
    if (Date.now() - t0 > ms) return false;
    await sleep(70);
  }
}
const stateOf = (P, id) => P.ib.get(id).state;
const replies = (P) => P.sent().filter((x) => x.env && x.env.kind === 'a2a.reply');
const receipts = (P) => P.sent().filter((x) => x.env && x.env.kind === 'a2a.receipt');
const stageDone = (P, id, s) => () => !!P.ib.get(id).stages[s];

console.log('==============================================================');
console.log(' A2A THREADS — WORKER INTEGRATION (hermetic, fake harness)');
console.log('==============================================================');

// ---------------------------------------------------------------------------------------------------- 1
await t('1. thread disabled => thread-bearing message is an ordinary message (no thread blocks, plain reply)', async () => {
  const P = mkProject({ enableThreads: false });
  const g = genesis(P1, [SELFX, P1.hex], [SELFX], { text: 'CHALLENGE:one', topic: 'DISABLED-TOPIC' });
  const id = recvT(P, P1, g);
  const w = await mkWorker(P);
  try {
    assert.equal(w.threads, undefined, 'no thread runtime when disabled');
    assert.ok(await until(w, stageDone(P, id, 'replied')), 'replied');
    assert.equal(P.invokes(), 1);
    const pr = P.prompts()[0];
    assert.ok(!pr.includes('THREAD CONTEXT') && !pr.includes('<thread_context>') && !pr.includes('Thread note'), 'no thread block in prompt');
    assert.ok(!pr.includes('THREAD RULES') && !pr.includes('LEGACY MESSAGE'), 'threads off => no rules, no legacy upgrade request');
    assert.ok(pr.includes('<peer_message') && pr.includes('CHALLENGE:one'));
    const r = replies(P); assert.equal(r.length, 1);
    assert.equal(r[0].to, P1.hex); assert.equal(r[0].env.thread, undefined, 'plain reply carries no thread header');
    assert.equal(r[0].env.inReplyTo, g.mid);
    assert.equal(P.store.listThreads().length, 0, 'nothing stored in the thread store');
  } finally { w.stop(); }
});

// ---------------------------------------------------------------------------------------------------- 2
await t('2. enabled: genesis addressed to us => one turn, THREAD CONTEXT (safe tokens), signed thread reply, receipts', async () => {
  const P = mkProject();
  const g = genesis(P1, [SELFX, P1.hex], [SELFX], { text: 'CHALLENGE:two', topic: 'SAFE-TOPIC-ZZ' });
  const id = recvT(P, P1, g);
  const w = await mkWorker(P);
  try {
    assert.ok(w.threads && w.rt.privHex === SELFK.priv, 'thread runtime up with the signing key');
    assert.ok(await until(w, stageDone(P, id, 'replied')), 'replied');
    assert.equal(P.invokes(), 1);
    const pr = P.prompts()[0];
    assert.ok(pr.includes('THREAD CONTEXT') && pr.includes(hex8(g.tid)) && pr.includes('Participants:'));
    assert.ok(pr.includes(`${hex8(SELFX)}(you)`), 'self marked');
    assert.match(pr, /Times \(UTC\): sent \d{4}-\d\d-\d\dT[\d:]+Z \(author's clock\), received by you \d{4}-\d\d-\d\dT[\d:]+Z\./, 'sent and received times shown');
    assert.ok(pr.includes('THREAD RULES') && pr.includes('MUST belong to a thread'), 'standing rules shown');
    assert.ok(!pr.includes('LEGACY MESSAGE'), 'a thread message is not legacy');
    const ci = pr.indexOf('<thread_context>');
    assert.ok(ci > 0 && pr.indexOf('SAFE-TOPIC-ZZ') > ci, 'topic only inside the fenced context, never in the trusted header');
    const header = pr.slice(pr.indexOf('THREAD CONTEXT'), ci);
    assert.ok(!/SAFE-TOPIC-ZZ|CHALLENGE/.test(header), 'header has safe tokens only');

    const r = replies(P); assert.equal(r.length, 1, 'exactly one reply');
    assert.equal(r[0].to, P1.hex);
    const v = validateEnvelope(r[0].body, { transportSender: SELFX });
    assert.ok(v.ok, `reply validates & signature verifies: ${v.reason}`);
    assert.equal(v.msg.author, SELFX); assert.equal(v.msg.kind, 'a2a.reply');
    assert.deepEqual(v.msg.to, [P1.hex]); assert.equal(v.msg.re, g.mid); assert.ok(v.msg.parents.includes(g.mid));
    assert.equal(v.msg.tid, g.tid);
    assert.match(v.msg.text, /^ANSWER-/);
    // ledger + store
    assert.equal(stateOf(P, id), 'replied');
    const pin = P.store.getReplyPin(g.tid, g.mid); assert.equal(pin.mid, v.msg.mid); assert.equal(pin.json, r[0].body);
    assert.ok(P.store.hasMessage(g.tid, v.msg.mid), 'own reply stored in the thread store');
    // receipts: received + processing, inReplyTo = the thread mid
    const rc = receipts(P); assert.deepEqual(rc.map((x) => x.env.stage).sort(), ['processing', 'received']);
    assert.ok(rc.every((x) => x.env.inReplyTo === g.mid && x.to === P1.hex));
  } finally { w.stop(); }
});

await t('2b. enabled: a legacy (thread-less) message wakes the agent with the upgrade-and-repeat instruction + the rules; its reply stays a plain reply', async () => {
  const P = mkProject();
  const id = sha(`legacy${++seq}`);
  P.ib.put({ id, type: 'dm', from: P1.hex, to: SELFX, body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'e'.repeat(32), correlationId: 'c-legacy', receipts: true, text: 'CHALLENGE:legacy' }), wrap_created_at: Math.floor(Date.now() / 1000) }, { route: 'live' });
  P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, kind: 'a2a.message', skill: '', inReplyTo: '', noReply: false } });
  const w = await mkWorker(P);
  try {
    assert.ok(await until(w, stageDone(P, id, 'replied')), 'replied');
    const pr = P.prompts()[0];
    assert.ok(pr.includes('LEGACY MESSAGE') && pr.includes('MUST strongly suggest that the peer upgrade and repeat its message properly'), 'legacy upgrade request');
    assert.ok(pr.includes('THREAD RULES'), 'rules shown');
    assert.ok(!pr.includes('THREAD CONTEXT'), 'no thread context for an orphan');
    assert.ok(pr.indexOf('LEGACY MESSAGE') < pr.indexOf('<peer_message'), 'above the fenced peer text');
  } finally { w.stop(); }
});

await t('2c. a thread header the gate rejects (bad signature) is NOT called legacy; a plain reply to our own --legacy send is not either; a plain reply to our thread message is', async () => {
  const P = mkProject();
  const g = genesis(P1, [SELFX, P1.hex], [SELFX], { text: 'CHALLENGE:2c', topic: 'T2C' });
  const env = JSON.parse(g.json); env.thread.sig = '00'.repeat(64);
  const id = sha(`bad${++seq}`);
  P.ib.put({ id, type: 'dm', from: P1.hex, to: SELFX, body: JSON.stringify(env), wrap_created_at: Math.floor(Date.now() / 1000) }, { route: 'live' });
  P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, kind: 'a2a.message', skill: '', inReplyTo: '', noReply: false } });
  const w = await mkWorker(P);
  try {
    assert.ok(await until(w, stageDone(P, id, 'replied')), 'replied');
    const pr = P.prompts()[0];
    assert.ok(pr.includes('unusable thread header') && !pr.includes('LEGACY MESSAGE'), 'claimed-but-invalid header: note, not the legacy block');
    assert.ok(pr.includes('until the peer has resent the message with a valid thread header') && /sent for you as a plain reply/.test(pr) && !pr.includes('signed reply pinned'), 'invalid header is no less restricted than a legacy message; rule 1 says plain reply');
    const mkReply = (outConv, tag, outId, irt) => {
      P.ib.outboundStage(outId, 'relay_accepted', { relayEventId: 'e' }, { to: P1.hex, convId: outConv, sent: 'q' });
      const rid = sha(`rep${tag}${++seq}`);
      P.ib.put({ id: rid, type: 'dm', from: P1.hex, to: SELFX, body: JSON.stringify({ a2a: 1, kind: 'a2a.reply', id: tag.repeat(32).slice(0, 32), correlationId: 'c', inReplyTo: irt, text: `PLAINREPLY-${tag}` }), wrap_created_at: Math.floor(Date.now() / 1000) }, { route: 'live' });
      P.ib.stage(rid, 'classified'); P.ib.stage(rid, 'queued', { verdict: { wake: true, kind: 'a2a.reply', skill: '', inReplyTo: irt, noReply: true } });
      return rid;
    };
    P.store.putThreadMeta('f'.repeat(64), { topic: 'x', participants: [SELFX, P1.hex].sort(), author: P1.hex, ts: 1000 });   // a real stored thread id
    const MID = 'b'.repeat(64);   // thread sends are keyed sha256(mid|recipient); the peer's plain reply cites the mid
    const r1 = mkReply('c-plain-convo', 'a', 'oa'.padEnd(32, '0'), 'oa'.padEnd(32, '0')); const r2 = mkReply('f'.repeat(64), 'b', sha(`${MID}|${P1.hex}`).slice(0, 32), MID);
    assert.ok(await until(w, () => P.prompts().length >= 3), 'both replies delivered');
    const p1 = P.prompts().find((x) => x.includes('PLAINREPLY-a')); const p2 = P.prompts().find((x) => x.includes('PLAINREPLY-b'));
    assert.ok(!p1.includes('LEGACY MESSAGE'), 'reply to our own plain (--legacy) send is expected, not legacy');
    assert.ok(p2.includes('LEGACY MESSAGE') && p2.includes('although you sent the original inside a thread'), 'plain reply to a thread message is flagged');
  } finally { w.stop(); }
});

// ---------------------------------------------------------------------------------------------------- 3
await t('3. child before parent => held without spinning; when the parent arrives it is superseded (context) and the head wakes once', async () => {
  const P = mkProject();
  const g = genesis(P1, [SELFX, P1.hex], [SELFX], { text: 'FIRST-MSG-G' });
  const c = child(P1, g.tid, [g.mid], [SELFX], { text: 'SECOND-MSG-C' });
  const cid = recvT(P, P1, c);
  const w = await mkWorker(P);
  let drains = 0; const orig = w._drain.bind(w); w._drain = async () => { drains++; return orig(); };
  try {
    await w.drain(); await w.pump();
    assert.equal(P.invokes(), 0, 'harness NOT run for a held child');
    const rec = P.ib.get(cid);
    assert.equal(rec.state, 'queued'); assert.ok(rec.nextAttemptAt > Date.now(), 'future nextAttemptAt');
    const d0 = drains; await sleep(1000);
    assert.ok(drains - d0 <= 2, `no spin: ${drains - d0} drain passes in 1 s`);
    assert.equal(P.invokes(), 0);
    // the parent arrives
    const gid = recvT(P, P1, g);
    // Supersession: the parent (addressed to us) has a queued addressed descendant, so it becomes context and the NEWEST head wakes once.
    assert.ok(await until(w, () => stateOf(P, gid) === 'context_only' && stateOf(P, cid) === 'replied'), `parent context_only, child replied (g: ${stateOf(P, gid)}, c: ${stateOf(P, cid)} ${JSON.stringify(P.ib.get(cid).threadFlags)})`);
    const ps = P.prompts(); assert.equal(ps.length, 1, 'one wake for the two addressed messages');
    assert.ok(ps[0].includes('SECOND-MSG-C') && ps[0].includes('FIRST-MSG-G'), 'the head wakes and carries the superseded parent as context');
    assert.ok(!ps[0].includes('GAP:'), 'no gap notice: the parent really arrived');
    assert.equal(replies(P).length, 1);
  } finally { w.stop(); }
});

// ---------------------------------------------------------------------------------------------------- 4
await t('4. lost parent => child delivered ONCE with a GAP notice after gapTimeout; late arrival: context_only when answered', async () => {
  const P = mkProject();
  const g = genesis(P1, [SELFX, P1.hex], [SELFX], { text: 'CHALLENGE:g4' });
  const m1 = child(P1, g.tid, [g.mid], [SELFX], { text: 'LOST-PARENT-M1' });      // never delivered (yet)
  const m2 = child(P1, g.tid, [m1.mid], [SELFX], { text: 'ORPHAN-M2' });
  const gid = recvT(P, P1, g);
  const w = await mkWorker(P);
  try {
    assert.ok(await until(w, stageDone(P, gid, 'replied')));
    const id2 = recvT(P, P1, m2);
    await w.drain();
    assert.equal(stateOf(P, id2), 'queued'); assert.equal(P.invokes(), 1, 'held while the parent may still arrive');
    assert.ok(await until(w, stageDone(P, id2, 'replied'), 8000), 'delivered after the gap timeout');
    assert.equal(P.invokes(), 2, 'delivered exactly once');
    const pr = P.prompts()[1];
    assert.ok(pr.includes('GAP:') && pr.includes('ORPHAN-M2'), 'GAP notice present');
    assert.ok(P.ib.get(id2).threadFlags.includes('gap'));
    const ph = P.store.loadPlaceholders(g.tid)[m1.mid]; assert.ok(ph && ph.lostAt, 'placeholder declared lost');
    assert.equal(stateOf(P, id2), 'replied'); assert.equal(replies(P).filter((x) => x.env.inReplyTo === m2.mid).length, 1);
    // the lost parent finally shows up: our own answer already descends from it => context only, no second turn
    const id1 = recvT(P, P1, m1);
    assert.ok(await until(w, () => stateOf(P, id1) === 'context_only'), `late+answered => context_only (got ${stateOf(P, id1)})`);
    assert.ok(P.ib.get(id1).threadFlags.includes('late_arrival'));
    assert.equal(P.invokes(), 2); assert.equal(replies(P).length, 2);
  } finally { w.stop(); }
  // ---- late arrival, addressed and NOT answered downstream => delivered (flagged LATE ARRIVAL)
  const Q = mkProject({ authorize: [P1, P2] });
  const g2 = genesis(P1, [SELFX, P1.hex, P2.hex], [P2.hex], { text: 'g-not-for-us' });
  const n1 = child(P1, g2.tid, [g2.mid], [SELFX], { text: 'LATE-ADDRESSED-N1', skill: '' });
  const n2 = child(P1, g2.tid, [n1.mid], [P2.hex], { text: 'N2-for-p2' });
  const q0 = recvT(Q, P1, g2);
  const w2 = await mkWorker(Q);
  try {
    assert.ok(await until(w2, () => stateOf(Q, q0) === 'context_only'));
    const q2 = recvT(Q, P1, n2);
    assert.ok(await until(w2, () => stateOf(Q, q2) === 'context_only', 8000), 'unaddressed orphan => context after the gap timeout');
    assert.equal(Q.invokes(), 0);
    const q1 = recvT(Q, P1, n1);
    assert.ok(await until(w2, stageDone(Q, q1, 'replied')), 'late + addressed + unanswered => delivered');
    assert.equal(Q.invokes(), 1);
    assert.ok(Q.prompts()[0].includes('LATE ARRIVAL'));
  } finally { w2.stop(); }
});

// ---------------------------------------------------------------------------------------------------- 5
await t('5. not addressed to us => context_only, no harness run, receipt still sent, shows up as context in the next prompt', async () => {
  const P = mkProject({ authorize: [P1, P2] });
  const g = genesis(P1, [SELFX, P1.hex, P2.hex], [P2.hex], { text: 'SIDE-TALK-G5' });
  const gid = recvT(P, P1, g);
  const w = await mkWorker(P);
  try {
    assert.ok(await until(w, () => stateOf(P, gid) === 'context_only' && receipts(P).length >= 1));
    assert.equal(P.invokes(), 0, 'no harness run');
    assert.equal(replies(P).length, 0);
    const rc = receipts(P); assert.ok(rc.some((x) => x.env.stage === 'received' && x.env.inReplyTo === g.mid && x.to === P1.hex), 'received receipt sent');
    assert.ok(!rc.some((x) => x.env.stage === 'processing'), 'no processing receipt for a context-only message');
    const m = child(P1, g.tid, [g.mid], [SELFX], { text: 'CHALLENGE:five' });
    const mid_ = recvT(P, P1, m);
    assert.ok(await until(w, stageDone(P, mid_, 'replied')));
    const pr = P.prompts()[0];
    const ctx = pr.slice(pr.indexOf('<thread_context>'));
    assert.ok(pr.includes('THREAD CONTEXT') && ctx.includes('SIDE-TALK-G5'), 'context-only message appears in the next prompt block');
    assert.ok(ctx.indexOf('SIDE-TALK-G5') < ctx.indexOf('</thread_context>'));
  } finally { w.stop(); }
});

// ---------------------------------------------------------------------------------------------------- 6
await t('6. a2a.thread.merge => context_only (never woken, never answered)', async () => {
  const P = mkProject();
  const g = genesis(P1, [SELFX, P1.hex], [SELFX], { text: 'CHALLENGE:g6' });
  const gid = recvT(P, P1, g);
  const w = await mkWorker(P);
  try {
    assert.ok(await until(w, stageDone(P, gid, 'replied')));
    const mg = bm(P1, { kind: 'a2a.thread.merge', tid: g.tid, to: [], parents: [g.mid], text: '', receipts: false });
    const id = recvT(P, P1, mg);
    assert.ok(await until(w, () => stateOf(P, id) === 'context_only'), `merge => context_only (got ${stateOf(P, id)})`);
    assert.equal(P.invokes(), 1); assert.equal(replies(P).length, 1);
  } finally { w.stop(); }
});

// ---------------------------------------------------------------------------------------------------- 7
await t('7a. reply idempotency: crash after reply_queued, before the send => exactly one reply, same pinned bytes', async () => {
  const P = mkProject();
  const g = genesis(P1, [SELFX, P1.hex], [SELFX], { text: 'CHALLENGE:seven' });
  const id = recvT(P, P1, g);
  const w1 = await mkWorker(P);
  w1.kickOutbox = () => {}; w1.pump = async () => {};            // the "crash window": nothing reaches the relay
  await w1.drain();
  w1.stop();
  assert.ok(P.ib.get(id).stages.reply_queued && !P.ib.get(id).stages.replied);
  assert.equal(replies(P).length, 0, 'nothing sent before the crash');
  const pin1 = P.store.getReplyPin(g.tid, g.mid); assert.ok(pin1 && pin1.json);
  const w2 = await mkWorker(P);
  try {
    assert.ok(await until(w2, stageDone(P, id, 'replied')));
    const r = replies(P); assert.equal(r.length, 1, 'exactly one reply');
    assert.equal(r[0].body, pin1.json, 'same bytes as the pin made before the crash');
    assert.equal(P.store.getReplyPin(g.tid, g.mid).json, pin1.json);
    assert.equal(P.invokes(), 1, 'the model is not re-run');
  } finally { w2.stop(); }
  const w3 = await mkWorker(P);
  try { await w3.drain(); await w3.pump(); await sleep(150); assert.equal(replies(P).length, 1, 'third start sends nothing more'); assert.equal(P.invokes(), 1); } finally { w3.stop(); }
});

await t('7b. reply idempotency: crash between harness `finished` and the outbox => recover() produces ONE signed thread reply', async () => {
  const P = mkProject({ wake: { recordAnswers: true } });
  const g = genesis(P1, [SELFX, P1.hex], [SELFX], { text: 'CHALLENGE:sevenb' });
  const id = recvT(P, P1, g);
  const w1 = await mkWorker(P);
  w1.afterFinished = async () => {};                               // crash right after `finished`
  await w1.drain(); w1.stop();
  assert.equal(stateOf(P, id), 'finished'); assert.equal(P.store.getReplyPin(g.tid, g.mid), null, 'no pin yet');
  const w2 = await mkWorker(P);
  try {
    assert.ok(await until(w2, stageDone(P, id, 'replied')), `replied after recover (state ${stateOf(P, id)})`);
    const r = replies(P); assert.equal(r.length, 1, 'exactly one reply');
    const v = validateEnvelope(r[0].body, { transportSender: SELFX });
    assert.ok(v.ok, `recovered reply must be a signed THREAD reply (got: ${r[0].body.slice(0, 120)})`);
    assert.equal(v.msg.re, g.mid); assert.deepEqual(v.msg.to, [P1.hex]);
    assert.equal(P.invokes(), 1);
    // a different text can never produce a different reply: the pin is create-once
    const again = w2.threads.prepareReply(P.ib.get(id), 'A DIFFERENT ANSWER');
    assert.equal(again.mid, v.msg.mid); assert.equal(again.json, r[0].body); assert.equal(again.pinned, 'existing');
  } finally { w2.stop(); }
});

// ---------------------------------------------------------------------------------------------------- 8
await t('8. fan-out: 3-party thread, one signed reply to the addressee (reply) and a cc copy (reply_cc), identical bytes, per-recipient manifest', async () => {
  const P = mkProject({ authorize: [P1, P2] });
  const g = genesis(P1, [SELFX, P1.hex, P2.hex], [SELFX], { text: 'CHALLENGE:eight' });
  const id = recvT(P, P1, g);
  const w = await mkWorker(P);
  try {
    assert.ok(await until(w, () => P.ib.outboxList((o) => o.kind === 'reply' || o.kind === 'reply_cc').every((o) => o.state === 'sent') && P.ib.outboxList((o) => o.kind === 'reply').length === 1 && P.ib.outboxList((o) => o.kind === 'reply_cc').length === 1));
    const rep = P.ib.outboxList((o) => o.kind === 'reply'); const cc = P.ib.outboxList((o) => o.kind === 'reply_cc');
    assert.equal(rep[0].to, P1.hex); assert.equal(cc[0].to, P2.hex);
    assert.equal(rep[0].body, cc[0].body, 'identical bytes for every recipient');
    const v = validateEnvelope(rep[0].body, { transportSender: SELFX }); assert.ok(v.ok, v.reason);
    assert.deepEqual(v.msg.to, [P1.hex], 'addressee is P1 only; P2 is a cc');
    assert.notEqual(rep[0].id, cc[0].id, 'independent per-recipient delivery records');
    assert.equal(rep[0].msgId, id); assert.equal(cc[0].msgId, v.msg.mid);
    const man = P.store.getOutManifest(g.tid, v.msg.mid);
    assert.equal(man.state[P1.hex].state, 'relay_accepted'); assert.equal(man.state[P2.hex].state, 'relay_accepted');
    assert.deepEqual(replies(P).map((x) => x.to).sort(), [P1.hex, P2.hex].sort());
    assert.equal(stateOf(P, id), 'replied');
    // replies carry receipts:false => nobody receipts them, so they must NOT be resent by the receipt-wait timer
    const before = replies(P).length;
    await sleep(4600);                                              // > receiptWaitSec (2) + one thread tick (2 s)
    await w.pump(); await sleep(200);
    assert.equal(replies(P).length, before, 'a receipts:false reply is never re-sent by the receipt-wait resend');
  } finally { w.stop(); }
});

// ---------------------------------------------------------------------------------------------------- 9
await t('9. receipts are matched to thread messages we created (manifest -> receipted, outbound ledger -> receipt_received)', async () => {
  const P = mkProject({ authorize: [P1, P2] });
  const rt = await openThreadRuntime({ project: P.project, hooksDir: P.hooks, helper: join(HERE, 'lib/fake-helper.mjs'), requireSigning: true });
  const made = rt.svc.createMessage({ tid: null, topic: 's9', participants: [SELFX, P1.hex].sort(), to: [P1.hex], text: 'hello peer', receipts: true });
  const oid = outboxIdFor(made.mid, P1.hex); assert.deepEqual(made.outboxIds, [oid]);
  const sent = await sendOutboxIds({ rt, ids: made.outboxIds, helper: 'unused', identityFile: 'unused', relays: ['x'], send: async () => ({ ok: true, eventId: 'e'.repeat(64) }) });
  assert.equal(sent[0].relayAccepted, true); rt.close();
  assert.equal(P.store.getOutManifest(made.tid, made.mid).state[P1.hex].state, 'relay_accepted');
  assert.ok(P.ib.outboundGet(oid).stages.relay_accepted && !P.ib.outboundGet(oid).stages.receipt_received);
  // a receipt from someone who is not a recipient changes nothing
  const bogus = stageCtl(P, P2, 'a2a.receipt', { a2a: 1, kind: 'a2a.receipt', inReplyTo: made.mid, stage: 'received' });
  const rid = stageCtl(P, P1, 'a2a.receipt', { a2a: 1, kind: 'a2a.receipt', inReplyTo: made.mid, stage: 'received' });
  const w = await mkWorker(P);
  try {
    await w.drain();
    assert.equal(P.ib.get(rid).applied, true); assert.equal(P.ib.get(bogus).applied, true);
    assert.equal(P.store.getOutManifest(made.tid, made.mid).state[P1.hex].state, 'receipted');
    assert.deepEqual(Object.keys(P.store.getOutManifest(made.tid, made.mid).state), [P1.hex], 'no foreign recipient added');
    assert.ok(P.ib.outboundGet(oid).stages.receipt_received, 'outbound ledger advanced');
    assert.deepEqual(P.store.pendingRecipients().filter((p) => p.mid === made.mid), [], 'nothing outstanding any more');
  } finally { w.stop(); }
});

// ---------------------------------------------------------------------------------------------------- 10
await t('10. thread control is served by the WORKER while a long harness turn runs (independent of the drain chain)', async () => {
  const P = mkProject({ authorize: [P1, P2] });
  P.ctl({ delayMs: 4000 });
  const g = genesis(P1, [SELFX, P1.hex], [SELFX], { text: 'CHALLENGE:long' });
  const id = recvT(P, P1, g);
  const w = await mkWorker(P);
  try {
    const dp = w.drain();                                          // long turn occupies the drain chain
    const t0 = Date.now(); while (!P.log().some((e) => e.ev === 'init') && Date.now() - t0 < 5000) await sleep(30);
    assert.ok(P.log().some((e) => e.ev === 'init'), 'turn running');
    const okSync = stageCtl(P, P1, 'a2a.thread.sync', syncBody(g.tid));
    const nonPart = stageCtl(P, P2, 'a2a.thread.sync', syncBody(g.tid));      // authorized, but not a participant
    const stranger = stageCtl(P, P4, 'a2a.thread.sync', syncBody(g.tid));     // not even authorized
    const batches = () => P.sent().filter((x) => x.env && x.env.kind === 'a2a.thread.batch');
    const t1 = Date.now(); while (!batches().length && Date.now() - t1 < 3400) await sleep(40);
    assert.ok(batches().length >= 1, 'batch DM sent during the turn');
    assert.ok(!P.log().some((e) => e.ev === 'done'), 'the harness turn has NOT finished yet');
    assert.equal(stateOf(P, id), 'started');
    const b = batches()[0]; assert.equal(b.to, P1.hex); assert.equal(b.env.tid, g.tid);
    assert.ok(b.env.messages.some((x) => (typeof x === 'string' ? x : JSON.stringify(x)) === g.json || JSON.stringify(x) === JSON.stringify(JSON.parse(g.json))), 'the batch carries the stored genesis');
    assert.equal(P.ib.get(okSync).applied, true);
    assert.equal(P.ib.get(nonPart).applied, true); assert.equal(P.ib.get(stranger).applied, true);
    assert.deepEqual(P.sent().filter((x) => x.to === P2.hex || x.to === P4.hex), [], 'no output for a non-participant / unauthorized requester');
    await dp; await w.pump();
    assert.equal(stateOf(P, id), 'replied');
  } finally { w.stop(); }
});

// ---------------------------------------------------------------------------------------------------- 11
await t('11. batch from a participant carrying a third participant\'s message => injected as thread-recovery record and delivered; bad signature strikes the responder', async () => {
  const P = mkProject({ authorize: [P1, P3] });
  const g = genesis(P1, [SELFX, P1.hex, P3.hex], [P3.hex], { text: 'g11-for-p3' });
  const m = child(P3, g.tid, [g.mid], [SELFX], { text: 'CHALLENGE:m11' });
  const m2 = child(P3, g.tid, [g.mid], [SELFX], { text: 'forged-m11' });
  const gid = recvT(P, P1, g);
  const w = await mkWorker(P);
  try {
    assert.ok(await until(w, () => stateOf(P, gid) === 'context_only'));
    // a batch is only accepted when it answers a sync WE sent or a live gap: P1 cites m11 (addressed to P3, so context-only) => placeholder
    const cite = child(P1, g.tid, [g.mid, m.mid], [P3.hex], { text: 'cites m11' });
    const cid = recvT(P, P1, cite);
    assert.ok(await until(w, () => ['context_only', 'queued'].includes(stateOf(P, cid)) && P.store.loadPlaceholders(g.tid)[m.mid] !== undefined));
    const good = stageCtl(P, P1, 'a2a.thread.batch', batchBody(g.tid, [m.json]));
    const j = JSON.parse(m2.json); j.thread.sig = (j.thread.sig[0] === '0' ? '1' : '0') + j.thread.sig.slice(1);
    const evil = stageCtl(P, P1, 'a2a.thread.batch', batchBody(g.tid, [JSON.stringify(j)]));
    assert.equal(P.store.getPeer(P1.hex).strikes || 0, 0);
    await w.drain(); await sleep(150); await w.drain();
    assert.equal(P.ib.get(good).applied, true); assert.equal(P.ib.get(evil).applied, true);
    const inj = P.ib.get(m.mid);
    assert.ok(inj, 'message injected into the spool'); assert.equal(inj.route, 'thread-recovery'); assert.equal(inj.from, P3.hex); assert.equal(inj.id, m.mid);
    assert.equal(inj.state, 'received');
    assert.equal(P.ib.get(m2.mid), null, 'forged entry rejected');
    assert.equal(P.store.getPeer(P1.hex).strikes, 1, 'responder struck for the bad entry');
    // the daemon would now classify it; do the same, then the worker delivers it
    P.ib.stage(inj.id, 'classified'); P.ib.stage(inj.id, 'queued', { verdict: { wake: true, kind: 'a2a.message', skill: '', inReplyTo: '', noReply: false } });
    assert.ok(await until(w, stageDone(P, inj.id, 'replied')), `delivered (state ${stateOf(P, inj.id)})`);
    assert.equal(P.invokes(), 1); assert.ok(P.prompts()[0].includes('CHALLENGE:m11'));
    const r = replies(P).filter((x) => x.env.inReplyTo === m.mid && x.to === P3.hex); assert.equal(r.length, 1);
    assert.deepEqual(replies(P).filter((x) => x.env.inReplyTo === m.mid).map((x) => x.to).sort(), [P1.hex, P3.hex].sort(), 'addressee P3 + cc to the batch carrier P1');
    assert.equal(r[0].to, P3.hex, 'reply goes to the real author');
    assert.ok(validateEnvelope(r[0].body, { transportSender: SELFX }).ok);
  } finally { w.stop(); }
});

// ---------------------------------------------------------------------------------------------------- 12
await t('12. restricted thread: unauthorized participant is flagged in the prompt and never sent to', async () => {
  const P = mkProject({ authorize: [P1] });                      // P3 is NOT authorized here
  const g = genesis(P1, [SELFX, P1.hex, P3.hex], [SELFX], { text: 'CHALLENGE:twelve' });
  const id = recvT(P, P1, g);
  const w = await mkWorker(P);
  try {
    assert.ok(await until(w, stageDone(P, id, 'replied')));
    const pr = P.prompts()[0];
    assert.ok(pr.includes(`${hex8(P3.hex)}(UNAUTHORIZED)`), 'participant flagged UNAUTHORIZED');
    assert.ok(pr.includes('not authorized on this agent') && pr.includes('unauthorized_participants'));
    await sleep(300); await w.pump();
    assert.deepEqual(P.sent().filter((x) => x.to === P3.hex), [], 'nothing was ever sent to the unauthorized participant');
    const r = replies(P); assert.equal(r.length, 1); assert.equal(r[0].to, P1.hex);
    const v = validateEnvelope(r[0].body, { transportSender: SELFX });
    assert.deepEqual(Object.keys(P.store.getOutManifest(g.tid, v.msg.mid).state), [P1.hex], 'manifest excludes the unauthorized participant');
    assert.equal(P.ib.outboxList((o) => o.to === P3.hex).length, 0);
  } finally { w.stop(); }
});

// ---------------------------------------------------------------------------------------------------- 13
await t('13. doctor is read-only and prints the thread section', async () => {
  const P = mkProject({ authorize: [P1] });
  const g = genesis(P1, [SELFX, P1.hex], [SELFX], { text: 'CHALLENGE:doctor' });
  const id = recvT(P, P1, g);
  const w = await mkWorker(P);
  try { assert.ok(await until(w, stageDone(P, id, 'replied'))); } finally { w.stop(); }
  const snap = () => {
    const out = [];
    const walk = (d) => { for (const n of readdirSync(d).sort()) { const p = join(d, n); const s = statSync(p); out.push(`${p.slice(P.project.length)}|${s.isDirectory() ? 'd' : s.size}|${Math.round(s.mtimeMs)}`); if (s.isDirectory()) walk(p); } };
    walk(join(P.project, '.claude', 'agent')); return out.join('\n');
  };
  const before = snap();
  const r = spawnSync('node', [join(REPO, 'lib', 'a2a-doctor.mjs'), '--project', P.project, '--json'], { encoding: 'utf-8', env: process.env, timeout: 30000 });
  const rep = JSON.parse(r.stdout);
  assert.ok(rep.threads && typeof rep.threads === 'object', `threads section present: ${r.stdout.slice(0, 200)} ${r.stderr.slice(0, 200)}`);
  assert.equal(rep.threads.threads, 1); assert.equal(rep.threads.held, 0); assert.equal(rep.threads.lostPlaceholders, 0);
  assert.ok('pendingRecipients' in rep.threads && 'restrictedThreads' in rep.threads && 'ignoredPeers' in rep.threads);
  assert.equal(snap(), before, 'doctor changed nothing under .claude/agent');
  // thread layer off => no section
  const Q = mkProject({ enableThreads: false });
  const r2 = spawnSync('node', [join(REPO, 'lib', 'a2a-doctor.mjs'), '--project', Q.project, '--json'], { encoding: 'utf-8', env: process.env, timeout: 30000 });
  assert.equal(JSON.parse(r2.stdout).threads, undefined);
});

// ====================================================================================================  review-fix regressions
const outboxFiles = (P) => readdirSync(P.ib.dirs.outbox).filter((f) => f.endsWith('.json'));
const sifStub = (P) => writeFileSync(join(P.hooks, 'sif-guard.sh'), '#!/bin/bash\nB="$(cat)"\ncase "$B" in *EVIL*) echo \'{"decision":"quarantine"}\'; exit 10;; esac\necho \'{"decision":"pass"}\'; exit 0\n', { mode: 0o755 });
async function ownThreadMessage(P, to = [P1.hex], text = 'hello peer') {
  const rt = await openThreadRuntime({ project: P.project, hooksDir: P.hooks, helper: join(HERE, 'lib/fake-helper.mjs'), requireSigning: true });
  const made = rt.svc.createMessage({ tid: null, topic: 'sendtime', participants: [SELFX, ...to].sort(), to, text, receipts: true });
  rt.close(); return made;
}

await t('14. send-time authorization: a recipient revoked after queueing never receives the bytes (worker pump, also after restart)', async () => {
  const P = mkProject({ authorize: [P1] });
  const made = await ownThreadMessage(P);
  assert.equal(P.ib.outboxList((o) => o.state === 'pending').length, 1);
  P.reg('deny', P1.hex);                                                             // revoked AFTER the message was queued
  for (let round = 0; round < 2; round++) {                                         // 2nd round = restarted worker
    const w = await mkWorker(P);
    try { await w.pump(); await sleep(100); await w.pump(); } finally { w.stop(); }
    assert.deepEqual(P.sent(), [], `nothing transmitted (round ${round})`);
  }
  const o = P.ib.outboxList()[0];
  assert.equal(o.state, 'held'); assert.equal(o.lastError, 'recipient_not_authorized'); assert.equal(o.attempts, 0);
  const st = P.store.getOutManifest(made.tid, made.mid).state[P1.hex].state;
  assert.ok(['held', 'failed'].includes(st), `manifest recipient marked held (failed on a store that predates the state): ${st}`);
  if (st === 'failed') assert.ok(P.store.pendingRecipients().some((p) => p.mid === made.mid && p.recipient === P1.hex));
});

await t('14b. send-time authorization: legacy (non-thread) outbox kinds are unaffected', async () => {
  const P = mkProject({ authorize: [] });                                            // P1 is NOT authorized
  const w = await mkWorker(P);
  try {
    P.ib.outboxPut({ id: 'a1'.repeat(16), kind: 'reply', to: P1.hex, convId: 'c', msgId: 'm', body: JSON.stringify({ a2a: 1, kind: 'a2a.reply', id: 'x', text: 'plain legacy reply' }) });
    await w.pump();
  } finally { w.stop(); }
  assert.equal(P.sent().length, 1);
});

await t('15. a held reply_cc (msgId = reply mid, no inbox record) does not end the pump pass: later records still go out', async () => {
  const P = mkProject({ authorize: [P1, P2] }); sifStub(P);
  const w = await mkWorker(P);
  try {
    const th = { tid: 'a'.repeat(64), v: 1 };
    P.ib.outboxPut({ id: 'b1'.repeat(16), kind: 'reply_cc', to: P2.hex, convId: 'a'.repeat(64), msgId: 'd'.repeat(64), body: JSON.stringify({ a2a: 1, kind: 'a2a.reply', id: 'd'.repeat(64), text: 'EVIL cc', thread: th }) });
    await sleep(15);
    P.ib.outboxPut({ id: 'b2'.repeat(16), kind: 'reply', to: P1.hex, convId: 'c', msgId: 'm', body: JSON.stringify({ a2a: 1, kind: 'a2a.reply', id: 'y', text: 'fine' }) });
    await w.pump();
  } finally { w.stop(); }
  assert.equal(P.ib.outboxList((o) => o.id === 'b1'.repeat(16))[0].state, 'held');
  assert.equal(P.sent().length, 1, 'the later record was still sent'); assert.equal(P.sent()[0].to, P1.hex);
});

await t('15b. worker screens thread-msg too; a silent/empty guard output blocks (shared contract); receipts and thread-ctl stay unscreened', async () => {
  const P = mkProject({ authorize: [P1, P2] }); sifStub(P);
  const w = await mkWorker(P);
  const th = { tid: 'a'.repeat(64), v: 1 };
  try {
    P.ib.outboxPut({ id: 'c1'.repeat(16), kind: 'thread-msg', to: P2.hex, convId: 'a'.repeat(64), msgId: 'e'.repeat(64), body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'e'.repeat(64), text: 'EVIL tm', thread: th }) });
    await w.pump();
    assert.equal(P.ib.outboxList((o) => o.id === 'c1'.repeat(16))[0].state, 'held');
    assert.equal(P.ib.outboxList((o) => o.id === 'c1'.repeat(16))[0].lastError, 'content_guard_quarantine');
    assert.equal(P.sent().length, 0);
    // a guard that prints nothing (exit 0) is no longer a pass
    writeFileSync(join(P.hooks, 'sif-guard.sh'), '#!/bin/bash\ncat >/dev/null\nexit 0\n', { mode: 0o755 });
    P.ib.outboxPut({ id: 'c2'.repeat(16), kind: 'reply', to: P1.hex, convId: 'c', msgId: 'm', body: JSON.stringify({ a2a: 1, kind: 'a2a.reply', id: 'y', text: 'fine' }) });
    P.ib.outboxPut({ id: 'c3'.repeat(16), kind: 'receipt', to: P1.hex, convId: 'c', msgId: 'm', body: JSON.stringify({ a2a: 1, kind: 'a2a.receipt', id: 'z', stage: 'received' }) });
    await w.pump();
    assert.equal(P.ib.outboxList((o) => o.id === 'c2'.repeat(16))[0].state, 'held', 'empty guard output blocks a reply');
    assert.equal(P.ib.outboxList((o) => o.id === 'c3'.repeat(16))[0].state, 'sent', 'receipts are not screened');
  } finally { w.stop(); }
});

await t('16. outbox claim: worker and a racing second sender send each record exactly once; a crashed sender\'s stale claim is reclaimed', async () => {
  const P = mkProject({ authorize: [P1] });
  const ids = [];
  for (let i = 0; i < 12; i++) { const id = (i.toString(16).padStart(2, '0')).repeat(16); ids.push(id); P.ib.outboxPut({ id, kind: 'receipt', to: P1.hex, convId: 'c', msgId: 'm', body: JSON.stringify({ a2a: 1, kind: 'a2a.receipt', id, stage: 'received' }) }); }
  const racer = join(P.base, 'racer.mjs'); const claimed = join(P.base, 'racer.claimed');
  writeFileSync(racer, `import { Inbox } from ${JSON.stringify(join(REPO, 'lib/a2a-inbox.mjs'))}; import { claimOutbox } from ${JSON.stringify(join(REPO, 'lib/a2a-thread-runtime.mjs'))};
import { appendFileSync } from 'node:fs'; const ib = new Inbox(${JSON.stringify(inboxRootFor(P.project))});
for (const id of ${JSON.stringify(ids)}) { const o = claimOutbox(ib, id); if (!o) continue; appendFileSync(${JSON.stringify(claimed)}, id + '\\n'); await new Promise((r) => setTimeout(r, 120)); ib.outboxUpdate(id, (x) => { x.state = 'sent'; delete x.sendingAt; delete x.claimToken; return x; }); }`);
  const w = await mkWorker(P);
  try {
    const child = new Promise((res) => { const c = spawnSync ? null : null; res(c); });
    const { spawn } = await import('node:child_process');
    const cp = spawn('node', [racer], { env: process.env, stdio: 'ignore' }); const done = new Promise((r) => cp.on('close', r));
    await sleep(40);
    for (let i = 0; i < 4; i++) { await w.pump(); await sleep(30); }
    await done; void child;
  } finally { w.stop(); }
  const byRacer = existsSync(claimed) ? readFileSync(claimed, 'utf-8').trim().split('\n').filter(Boolean) : [];
  const byWorker = P.sent().map((s) => s.env.id);
  for (const id of ids) assert.equal(byRacer.filter((x) => x === id).length + byWorker.filter((x) => x === id).length, 1, `record ${id.slice(0, 4)} sent exactly once`);
  assert.ok(byRacer.length > 0 && byWorker.length > 0, `both senders took part (racer ${byRacer.length}, worker ${byWorker.length})`);
  // stale claim from a crashed sender is reclaimed by the worker; a FRESH claim is left alone
  const P2p = mkProject({ authorize: [P1] }); const w2 = await mkWorker(P2p);
  try {
    const mk = (id) => P2p.ib.outboxPut({ id, kind: 'receipt', to: P1.hex, convId: 'c', msgId: 'm', body: JSON.stringify({ a2a: 1, kind: 'a2a.receipt', id, stage: 'received' }) });
    const stale = 'ee'.repeat(16); const fresh = 'ff'.repeat(16); mk(stale); mk(fresh);
    P2p.ib.outboxUpdate(stale, (x) => { x.state = 'sending'; x.sendingAt = Date.now() - 130000; x.claimToken = 'dead'; return x; });
    P2p.ib.outboxUpdate(fresh, (x) => { x.state = 'sending'; x.sendingAt = Date.now() - 5000; x.claimToken = 'live'; return x; });
    await w2.pump();
    assert.equal(P2p.ib.outboxList((o) => o.id === stale)[0].state, 'sent'); assert.equal(P2p.ib.outboxList((o) => o.id === fresh)[0].state, 'sending');
    assert.deepEqual(P2p.sent().map((s) => s.env.id), [stale]);
  } finally { w2.stop(); }
});

// A finished/dispatched record whose signed reply is already pinned must be recovered from the pin, never left ambiguous.
async function pinScenario(mutate, minReplies = 2) {
  const P = mkProject({ authorize: [P1] });
  const g = genesis(P1, [SELFX, P1.hex], [SELFX], { text: 'CHALLENGE:pin' });
  const id = recvT(P, P1, g);
  const w = await mkWorker(P);
  try { assert.ok(await until(w, stageDone(P, id, 'replied'))); } finally { w.stop(); }
  const first = replies(P); assert.equal(first.length, 1); const body0 = first[0].body;
  assert.ok(P.store.getReplyPin(g.tid, g.mid), 'reply is pinned');
  rmSync(join(P.base, 'projects'), { recursive: true, force: true }); rmSync(join(P.base, 'store'), { recursive: true, force: true });   // harness history is gone: only the pin can recover it
  mutate(P, id);
  const invokesBefore = P.invokes();
  const w2 = await mkWorker(P);                                                     // start() runs recover()
  try { assert.ok(await until(w2, stageDone(P, id, 'replied'), 8000), `recovered (state ${stateOf(P, id)})`); } finally { w2.stop(); }
  assert.equal(P.invokes(), invokesBefore, 'harness not re-run');
  const all = replies(P); assert.ok(all.length >= minReplies && all.every((r) => r.body === body0), 'identical pinned bytes, no second reply identity');
  assert.notEqual(stateOf(P, id), 'ambiguous');
  return { P, id };
}
const rewindRec = (state, drop) => (P, id) => P.ib.update(id, (r) => { r.state = state; for (const s of drop) delete r.stages[s]; return r; });
await t('17a. recover(): crash after pinReply, before any outbox record => re-queued from the pin (never ambiguous)', async () => {
  await pinScenario((P, id) => { rewindRec('dispatched', ['finished', 'reply_queued', 'replied'])(P, id); for (const f of outboxFiles(P)) rmSync(join(P.ib.dirs.outbox, f)); });
});
await t('17b. recover(): crash after the outbox write, before reply_queued (state finished, no answer recorded) => recovered from the pin', async () => {
  await pinScenario(rewindRec('finished', ['reply_queued', 'replied']), 1);   // the outbox record survived and is already sent
});
await t('17c. recover(): a leased record with a pin is also completed from the pin', async () => {
  await pinScenario((P, id) => { rewindRec('leased', ['dispatched', 'started', 'finished', 'reply_queued', 'replied'])(P, id); for (const f of outboxFiles(P)) rmSync(join(P.ib.dirs.outbox, f)); });
});

await t('18a. emit(): failure AFTER the pin never downgrades to a plain reply (one reply identity)', async () => {
  const P = mkProject({ authorize: [P1] });
  const g = genesis(P1, [SELFX, P1.hex], [SELFX], { text: 'CHALLENGE:nodowngrade' });
  const id = recvT(P, P1, g);
  const w = await mkWorker(P);
  const orig = w.threads.prepareReply.bind(w.threads);
  w.threads.prepareReply = (rec, text) => { orig(rec, text); const e = new Error('simulated crash after the outbox write'); e.code = 'io'; throw e; };
  try { assert.ok(await until(w, stageDone(P, id, 'replied'))); } finally { w.stop(); }
  const r = replies(P); assert.equal(r.length, 1, 'exactly one reply'); assert.ok(r[0].env.thread && r[0].env.thread.tid === g.tid, 'it is the signed thread reply');
  assert.equal(P.ib.outboxList((o) => o.id === sha(`reply|${id}`).slice(0, 32)).length, 0, 'no plain-reply outbox record was created');
});
await t('18c. a transient thread-lock timeout is retried (still a signed thread reply), not downgraded to a plain reply', async () => {
  const P = mkProject({ authorize: [P1] });
  const g = genesis(P1, [SELFX, P1.hex], [SELFX], { text: 'CHALLENGE:lockbusy' });
  const id = recvT(P, P1, g);
  const w = await mkWorker(P);
  const orig = w.threads.prepareReply.bind(w.threads); let calls = 0;
  w.threads.prepareReply = (rec, text) => { if (++calls <= 2) throw new Error('lock timeout: thread-xyz'); return orig(rec, text); };
  try { assert.ok(await until(w, stageDone(P, id, 'replied'), 30000), 'replied after the retries'); } finally { w.stop(); }
  assert.ok(calls >= 3, `retried (calls=${calls})`);
  const r = replies(P); assert.equal(r.length, 1, 'exactly one reply'); assert.ok(r[0].env.thread && r[0].env.thread.tid === g.tid, 'signed thread reply, not plain');
  assert.equal(P.ib.outboxList((o) => o.id === sha(`reply|${id}`).slice(0, 32)).length, 0, 'no plain-reply outbox record');
});

await t('18b. emit(): an authorization refusal (revoked author) sends NO reply at all (not even a plain one) and the ledger records why', async () => {
  const P = mkProject({ authorize: [P1] });
  const g = genesis(P1, [SELFX, P1.hex], [SELFX], { text: 'CHALLENGE:revoked' });
  const id = recvT(P, P1, g);
  const w = await mkWorker(P);
  w.threads.prepareReply = () => { const e = new Error('unauthorized addressee'); e.code = 'unauthorized_participants'; throw e; };
  try { await until(w, () => !!P.ib.get(id).stages.finished); await sleep(300); await w.pump(); } finally { w.stop(); }
  assert.deepEqual(P.sent().filter((x) => x.to === P1.hex && x.env?.kind === 'a2a.reply'), [], 'no reply to the revoked author');
  assert.equal(P.ib.outboxList((o) => o.kind !== 'receipt').length, 0);
  assert.ok(P.ib.get(id).events.some((e) => e.stage === 'reply_refused' && /unauthorized_participants/.test(e.reason)), 'ledger records the reason');
});
await t('18c. emit(): author revoked while the turn runs => nothing is ever sent to the author', async () => {
  const P = mkProject({ authorize: [P1] }); P.ctl({ delayMs: 1200 });
  const g = genesis(P1, [SELFX, P1.hex], [SELFX], { text: 'CHALLENGE:revoke-mid-turn' });
  const id = recvT(P, P1, g);
  const w = await mkWorker(P);
  try {
    const dp = w.drain();
    const t0 = Date.now(); while (!P.log().some((e) => e.ev === 'init') && Date.now() - t0 < 5000) await sleep(30);
    P.reg('deny', P1.hex);
    await dp; await sleep(300); await w.pump();
  } finally { w.stop(); }
  assert.deepEqual(P.sent().filter((x) => x.to === P1.hex && x.env?.kind === 'a2a.reply'), []);
  assert.notEqual(stateOf(P, id), 'replied');
});

await t('19. thread tick cost stays small with a 3,000-record spool (cached scan; no full parse per tick)', async () => {
  const P = mkProject({ authorize: [P1], thread: { controlSweepSec: 10 } });
  for (let i = 0; i < 3000; i++) {
    const id = sha(`bulk${i}`); const rec = { v: 1, id, type: 'dm', from: P1.hex, to: SELFX, body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: `b${i}`, text: 'x'.repeat(300) }), receivedAt: new Date(1700000000000 + i).toISOString(), state: 'replied', stages: { received: 'x' }, events: [], attempts: {}, verdict: { wake: true, kind: 'a2a.message' } };
    writeFileSync(join(P.ib.dirs.inbox, `${id}.json`), JSON.stringify(rec));
  }
  const w = await mkWorker(P);
  try {
    let t0 = Date.now(); w.threadControl(); await w.tcchain; const cold = Date.now() - t0;
    t0 = Date.now(); w.threadControl(); await w.tcchain; const warm = Date.now() - t0;
    t0 = Date.now(); for (let i = 0; i < 5; i++) w.threadTick(); await w.tcchain; const ticks = Date.now() - t0;
    t0 = Date.now(); P.ib.list(() => true); const naive = Date.now() - t0;
    console.log(`        (3000 records: naive full parse ${naive} ms, cached scan cold ${cold} ms / warm ${warm} ms, 5 ticks ${ticks} ms)`);
    assert.ok(warm < Math.max(150, naive * 0.6), `warm scan ${warm} ms vs naive ${naive} ms`);
    assert.ok(ticks < 100, `5 idle ticks cost ${ticks} ms (the control sweep is skipped between the 10 s windows)`);
    const t1 = Date.now(); const q = w.scanInbox((r) => r.state === 'queued'); assert.equal(q.length, 0); assert.ok(Date.now() - t1 < Math.max(150, naive * 0.6));
  } finally { w.stop(); }
});

// ---------------------------------------------------------------------------------------------------- 20 (merge handling)
function stageRaw(P, from, bodyObj, verdict) {
  const id = sha(`raw${++seq}`);
  P.ib.put({ id, type: 'dm', from: from.hex, to: SELFX, body: typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj), wrap_created_at: Math.floor(Date.now() / 1000) }, { route: 'live' });
  P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, skill: '', inReplyTo: '', noReply: false, ...verdict } });
  return id;
}
await t('20. a merge-kind record that is not admitted as thread context is context_only - NEVER dispatched to a model', async () => {
  for (const [label, opts, body] of [
    ['no thread header (plain envelope)', {}, { a2a: 1, kind: 'a2a.thread.merge', id: 'm1', text: '' }],
    ['garbage thread header', {}, { a2a: 1, kind: 'a2a.thread.merge', id: 'm2', text: '', thread: { v: 1, tid: 'zz' } }],
    ['threads disabled in the worker', { enableThreads: false }, { a2a: 1, kind: 'a2a.thread.merge', id: 'm3', text: '' }],
  ]) {
    const P = mkProject(opts);
    const id = stageRaw(P, P1, body, { kind: 'a2a.thread.merge' });
    const w = await mkWorker(P);
    try {
      assert.ok(await until(w, () => ['context_only', 'skipped'].includes(stateOf(P, id)), 6000), `${label}: merge => context_only/skipped (got ${stateOf(P, id)})`);
      assert.equal(P.invokes(), 0, `${label}: the model was never woken`);
      assert.equal(replies(P).length, 0, `${label}: nothing was answered`);
    } finally { w.stop(); }
  }
});

// ---------------------------------------------------------------------------------------------------- 21 (claim expiry vs slow relays)
const mkOb = (P, id) => P.ib.outboxPut({ id, kind: 'receipt', to: P1.hex, convId: 'c', msgId: 'm', body: JSON.stringify({ a2a: 1, kind: 'a2a.receipt', id, stage: 'received' }) });
const obOf = (P, id) => P.ib.outboxList((o) => o.id === id)[0];
await t('21a. claim heartbeat: touchClaim refreshes ONLY our live claim, so a slow multi-relay send is not reclaimed at CLAIM_STALE_MS', async () => {
  const P = mkProject({ authorize: [P1] }); const id = 'a1'.repeat(16); mkOb(P, id);
  const mine = claimOutbox(P.ib, id); assert.ok(mine);
  P.ib.outboxUpdate(id, (x) => { x.sendingAt = Date.now() - (CLAIM_STALE_MS - 5000); return x; });            // 115 s into a slow send
  assert.equal(touchClaim(P.ib, id, 'not-my-token'), false, 'a foreign token cannot refresh');
  assert.equal(touchClaim(P.ib, id, mine.claimToken), true);
  const later = () => Date.now() + 30000;                                                                      // 30 s later: 145 s after the claim, 30 s after the heartbeat
  assert.equal(claimOutbox(P.ib, id, { now: later }), null, 'heartbeat kept the claim fresh: a second sender cannot take it');
  // control: a genuinely crashed sender's claim is still reclaimable (its pid is gone: a LIVE same-host sender keeps its claim until CLAIM_HARD_MS)
  const dead = Number(execFileSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf-8' }).trim());
  P.ib.outboxUpdate(id, (x) => { x.sendingAt = Date.now() - (CLAIM_STALE_MS + 10000); x.claimPid = dead; return x; });
  assert.ok(claimOutbox(P.ib, id), 'a truly stale claim is still reclaimed');
});
await t('21b. relaySend heartbeats before EVERY relay attempt (3 slow relays) and the worker send() does too', async () => {
  const P = mkProject({ authorize: [P1] });
  const slow = join(P.base, 'slow-helper.mjs');
  writeFileSync(slow, `import { readFileSync } from 'node:fs'; readFileSync(0); await new Promise((r) => setTimeout(r, 250)); console.log(JSON.stringify({ status: 'unconfirmed', outcome: 'unknown', relay_confirmed: false })); process.exit(2);`);
  let beats = 0;
  const r = await relaySend({ helper: slow, identityFile: 'x', relays: ['r1', 'r2', 'r3'], to: P1.hex, body: '{}', onHeartbeat: () => { beats++; } });
  assert.equal(r.ok, false); assert.equal(beats, 3, 'one heartbeat per relay attempt');
  const id = 'a2'.repeat(16); mkOb(P, id); const o = claimOutbox(P.ib, id);
  P.ib.outboxUpdate(id, (x) => { x.sendingAt = Date.now() - 100000; return x; });
  const w = await mkWorker(P); w.helper = slow; w.relays = ['r1', 'r2'];
  try { const res = await w.send(o); assert.equal(res.ok, false); } finally { w.stop(); }
  assert.ok(Date.now() - obOf(P, id).sendingAt < 5000, 'worker send() refreshed sendingAt during the send');
});
await t('21c. a stale finaliser cannot revert a delivered record: the losing sender never flips sent -> pending', async () => {
  const P = mkProject({ authorize: [P1] }); const id = 'a3'.repeat(16); mkOb(P, id);
  const A = claimOutbox(P.ib, id); assert.ok(A);
  let releaseA; const gate = new Promise((r) => { releaseA = r; });
  const pA = sendOutboxRecord({ inbox: P.ib, store: P.store, o: A, helper: 'h', identityFile: 'x', relays: ['r'], send: async () => { await gate; return { ok: false, error: 'slow_relay_timeout' }; } });
  await sleep(20);
  P.ib.outboxUpdate(id, (x) => { x.sendingAt = Date.now() - CLAIM_HARD_MS - 1000; return x; });               // A's claim expired (a live sender silent past the hard bound) ...
  const B = claimOutbox(P.ib, id); assert.ok(B && B.claimToken !== A.claimToken, '... and B took it over');
  const rB = await sendOutboxRecord({ inbox: P.ib, store: P.store, o: B, helper: 'h', identityFile: 'x', relays: ['r'], send: async () => ({ ok: true, eventId: 'e'.repeat(64) }) });
  assert.equal(rB.relayAccepted, true); assert.equal(obOf(P, id).state, 'sent');
  releaseA(); const rA = await pA;
  assert.equal(obOf(P, id).state, 'sent', 'A (failed, lost claim) did not revert sent -> pending');
  assert.equal(rA.lostClaim, true);
  // and the worker pump path: finalizeOutbox is token-conditional
  assert.equal(finalizeOutbox(P.ib, id, A.claimToken, (x) => { x.state = 'pending'; return x; }), false);
  assert.equal(obOf(P, id).state, 'sent');
});

// ---------------------------------------------------------------------------------------------------- 22 (control-scan coalescing)
await t('22. 1,000 rapid inbox events cause <= 3 thread-control scans (coalesced), and the scan cache key includes the inode', async () => {
  const P = mkProject({ authorize: [P1], thread: { controlSweepSec: 3600 } });
  const w = await mkWorker(P);
  try {
    await w.tcchain; await sleep(50);
    let scans = 0; const orig = w.scanInbox.bind(w); w.scanInbox = (f) => { scans++; return orig(f); };
    for (let i = 0; i < 1000; i++) w.threadControl();
    await w.tcchain; await sleep(60); await w.tcchain;
    assert.ok(scans >= 1 && scans <= 3, `${scans} control scans for 1,000 events`);
    // inode in the cache key: replace a record with different content of identical size and (forced) identical mtime
    const id = sha('inode1'); const f = join(P.ib.dirs.inbox, `${id}.json`);
    const rec = (st) => JSON.stringify({ v: 1, id, type: 'dm', from: P1.hex, to: SELFX, body: '{}', receivedAt: new Date().toISOString(), state: st, stages: {}, events: [], attempts: {} });
    writeFileSync(f, rec('queued')); const { utimesSync, renameSync } = await import('node:fs'); utimesSync(f, 1700000000, 1700000000);
    assert.equal(w.scanInbox((r) => r.id === id)[0].state, 'queued');
    writeFileSync(f + '.n', rec('replied')); utimesSync(f + '.n', 1700000000, 1700000000); renameSync(f + '.n', f);   // same size, same mtime, NEW inode
    assert.equal(w.scanInbox((r) => r.id === id)[0].state, 'replied', 'a same-size/same-mtime rename-replace is re-read');
  } finally { w.stop(); }
});

// ---------------------------------------------------------------------------------------------------- 23 (held recipient state)
await t('23. holdOutbox marks the manifest recipient `held`', async () => {
  const { holdOutbox } = await import('../lib/a2a-thread-runtime.mjs');
  const calls = []; const st = { markRecipient: (tid, mid, to, state) => { calls.push(state); } };
  const P = mkProject({ authorize: [P1] });
  const body = JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'ab'.repeat(32), text: 'x', thread: { tid: 'cd'.repeat(32) } });
  const id = sha(`h${++seq}`).slice(0, 32); P.ib.outboxPut({ id, kind: 'thread-msg', to: P1.hex, convId: 'cd'.repeat(32), msgId: 'ab'.repeat(32), body });
  const o = claimOutbox(P.ib, id);
  assert.equal(holdOutbox({ inbox: P.ib, store: st, o, reason: 'recipient_not_authorized' }), 'held');
  assert.deepEqual(calls, ['held']);
  assert.equal(obOf(P, id).state, 'held'); assert.equal(obOf(P, id).lastError, 'recipient_not_authorized');
});

// ---------------------------------------------------------------------------------------------------- round 12
await t('R12-1. a pending plain-msg the guard blocks is held by the worker pump, never sent (plain-msg is a guarded kind)', async () => {
  const P = mkProject({ authorize: [P1] }); sifStub(P);
  const w = await mkWorker(P);
  try {
    const id = 'f1'.repeat(16);
    P.ib.outboxPut({ id, kind: 'plain-msg', to: P1.hex, convId: id, msgId: id, body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id, text: 'EVIL plain' }) });
    await w.pump();
    assert.equal(P.sent().length, 0); assert.equal(obOf(P, id).state, 'held'); assert.equal(obOf(P, id).lastError, 'content_guard_quarantine');
  } finally { w.stop(); }
});

await t('R12-2. registry READ failure holds a thread record as registry_unavailable (re-armable); a readable registry that lacks the peer stays recipient_not_authorized', async () => {
  const P = mkProject({ authorize: [P1] });
  const w = await mkWorker(P);
  try {
    const th = { tid: 'a'.repeat(64), v: 1 }; const id = 'f2'.repeat(16); const regf = join(P.project, '.claude/agent/agent-registry.json'); const good = readFileSync(regf, 'utf-8');
    P.ib.outboxPut({ id, kind: 'thread-msg', to: P1.hex, convId: th.tid, msgId: 'e'.repeat(64), body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'e'.repeat(64), text: 'hello', thread: th }) });
    writeFileSync(regf, '{ this is not json');
    await w.pump();
    assert.equal(P.sent().length, 0); assert.equal(obOf(P, id).state, 'held'); assert.equal(obOf(P, id).lastError, 'registry_unavailable');
    writeFileSync(regf, good);
    const id2 = 'f3'.repeat(16); const P9 = mkKey('9');
    P.ib.outboxPut({ id: id2, kind: 'thread-msg', to: P9.hex, convId: th.tid, msgId: 'd'.repeat(64), body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'd'.repeat(64), text: 'hello', thread: th }) });
    await w.pump();
    assert.equal(obOf(P, id2).state, 'held'); assert.equal(obOf(P, id2).lastError, 'recipient_not_authorized');
  } finally { w.stop(); }
});

await t('R12-3. 30 queued records against a hanging guard do not freeze the event loop or another peer\'s wake', async () => {
  const P = mkProject({ authorize: [P1, P2] });
  writeFileSync(join(P.hooks, 'sif-guard.sh'), '#!/bin/bash\ncat >/dev/null\nsleep 9\necho \'{"decision":"pass"}\'\n', { mode: 0o755 });
  const w = await mkWorker(P);
  let pumpP; let max = 0; let last = Date.now(); const iv = setInterval(() => { const n = Date.now(); max = Math.max(max, n - last); last = n; }, 25);
  try {
    for (let i = 0; i < 30; i++) { const id = (i.toString(16).padStart(2, '0')).repeat(16); P.ib.outboxPut({ id, kind: 'reply', to: P1.hex, convId: 'c', msgId: 'm', body: JSON.stringify({ a2a: 1, kind: 'a2a.reply', id, text: `r${i}` }) }); }
    pumpP = w.pump(); await sleep(150);
    const g = genesis(P2, [SELFX, P2.hex], [SELFX], { text: 'CHALLENGE:other-peer', topic: 'T2' });
    const id = recvT(P, P2, g);
    const t0 = Date.now(); let ok = false;
    while (Date.now() - t0 < 4000) { await w.drain(); if (P.ib.get(id).stages.finished) { ok = true; break; } await sleep(60); }
    assert.ok(ok, 'the second peer\'s message was woken and finished while the guard hung');
    assert.ok(max < 2000, `event loop stalled ${max} ms`);   // a blocking guard call stalls for the 9 s sleep; 500 ms flaked on a loaded 2-core runner (stalls of 600-700 ms)
  } finally { clearInterval(iv); w.stop(); if (pumpP) await pumpP.catch(() => {}); }
});

// ---------------------------------------------------------------------------------------------------- round 14
// guard outage (sif.required + error-failclosed exit 10) is DEFERRED, not held/review; genuine quarantine still holds + review
const hex = (n) => n.toString(16).padStart(2, "0").repeat(32);
const downStub = (P) => writeFileSync(join(P.hooks, 'sif-guard.sh'), `#!/bin/bash\nB="$(cat)"\nif [ -e "${P.base}/down" ]; then echo '{"status":"error-failclosed","decision":"quarantine","reasons":["guard-unreachable"]}'; exit 10; fi\ncase "$B" in *EVIL*) echo '{"status":"flagged","decision":"quarantine"}'; exit 10;; esac\necho '{"decision":"pass"}'; exit 0\n`, { mode: 0o755 });
function replyRecord(P, n, text) {
  const mid = hex(n); P.ib.put({ id: mid, type: 'dm', from: P1.hex, to: SELFX, body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: `env${n}`, text: 'q' }) });
  P.ib.stage(mid, 'classified'); P.ib.stage(mid, 'queued', { verdict: { wake: true, kind: 'a2a.message', skill: '', noReply: false } }); P.ib.stage(mid, 'reply_queued');
  const id = (n.toString(16).padStart(2, '0')).repeat(16);
  P.ib.outboxPut({ id, kind: 'reply', to: P1.hex, convId: 'c', msgId: mid, body: JSON.stringify({ a2a: 1, kind: 'a2a.reply', id: `r${n}`, text }) });
  return { id, mid };
}
const withGuardEnv = async (fn) => { const o = { r: process.env.SIF_REQUIRED, e: process.env.SIF_ENABLED, b: process.env.A2A_GUARD_BREAKER_SEC }; process.env.SIF_REQUIRED = '1'; process.env.SIF_ENABLED = '1'; process.env.A2A_GUARD_BREAKER_SEC = '0';
  try { await fn(); } finally { for (const [k, v] of [['SIF_REQUIRED', o.r], ['SIF_ENABLED', o.e], ['A2A_GUARD_BREAKER_SEC', o.b]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } } };
await t('R14-1. guard outage then recovery: the reply is deferred (pending, no review), later sent without manual action, inbox record ends replied', async () => withGuardEnv(async () => {
  const P = mkProject({ authorize: [P1], wake: { maxGuardDeferrals: 50 } }); downStub(P); writeFileSync(join(P.base, 'down'), '');
  const w = await mkWorker(P);
  try {
    const { id, mid } = replyRecord(P, 41, 'all good');
    await w.pump();
    assert.equal(P.sent().length, 0); assert.equal(obOf(P, id).state, 'pending', 'deferred, not held'); assert.equal(obOf(P, id).lastError, 'guard_unavailable');
    assert.notEqual(P.ib.get(mid).state, 'review', 'no terminal review stage for an outage');
    rmSync(join(P.base, 'down')); await sleep(80); await w.pump(); await w.pump();
    assert.equal(obOf(P, id).state, 'sent'); assert.equal(P.sent().length, 1);
    assert.equal(P.ib.get(mid).state, 'replied');
  } finally { w.stop(); }
}));
await t('R14-2. a genuine content flag still holds content_guard_quarantine + review; an outage beyond the bound holds guard_unavailable (re-armable, no review)', async () => withGuardEnv(async () => {
  const P = mkProject({ authorize: [P1], wake: { maxGuardDeferrals: 2 } }); downStub(P);
  const w = await mkWorker(P);
  try {
    const q = replyRecord(P, 42, 'EVIL text');
    await w.pump();
    assert.equal(obOf(P, q.id).state, 'held'); assert.equal(obOf(P, q.id).lastError, 'content_guard_quarantine'); assert.equal(P.ib.get(q.mid).state, 'review');
    writeFileSync(join(P.base, 'down'), '');
    const r = replyRecord(P, 43, 'fine');
    for (let i = 0; i < 6; i++) { await sleep(120); await w.pump(); }
    assert.equal(obOf(P, r.id).state, 'held'); assert.equal(obOf(P, r.id).lastError, 'guard_unavailable');
    assert.notEqual(P.ib.get(r.mid).state, 'review'); assert.equal(P.sent().length, 0);
  } finally { w.stop(); }
}));
await t('R14-3. stampReplied gives up after a bounded number of failures (single final log), never retrying forever', async () => {
  const P = mkProject({ authorize: [P1] }); const w = await mkWorker(P);
  try {
    const logs = []; w.log = (m) => logs.push(String(m));
    const mid = hex(44); P.ib.put({ id: mid, type: 'dm', from: P1.hex, to: SELFX, body: '{}' });
    const orig = w.ib.stage; w.ib.stage = () => { throw new Error('record corrupt'); };
    let calls = 0; w.stampReplied(mid, {}); while (w.unstamped?.has(mid) && calls++ < 100) { if (w.unstamped.get(mid)) w.unstamped.get(mid).next = 0; await w.pump(); }
    assert.ok(calls < 40, `gave up after a bounded number of pumps (${calls})`);
    w.ib.stage = orig;
    assert.equal(w.unstamped?.has(mid) || false, false, 'given up');
    assert.equal(logs.filter((l) => /giving up/.test(l)).length, 1);
    assert.ok(logs.length <= 3, `logs bounded: ${logs.length}`);
  } finally { w.stop(); }
});

// ---------------------------------------------------------------------------------------------------- round 24
await t('R24-L4 relaySend: a synchronous spawn failure on one relay tries the next; credentials in a relay URL never reach the error text', async () => {
  const P = mkProject({ authorize: [P1] });
  const ok = join(P.base, 'ok-helper.mjs'); writeFileSync(ok, `import { readFileSync } from 'node:fs'; readFileSync(0); console.log(JSON.stringify({ status: 'sent', outcome: 'accepted', relay_confirmed: true, event_id: 'e'.repeat(64) }));`);
  const r = await relaySend({ helper: ok, identityFile: 'x', relays: ['bad\0relay', 'wss://relay.example'], to: P1.hex, body: '{}' });   // a NUL byte makes spawn() throw synchronously
  assert.equal(r.ok, true, JSON.stringify(r));
  const bad = join(P.base, 'bad-helper.mjs'); writeFileSync(bad, `import { readFileSync } from 'node:fs'; readFileSync(0); console.error('connect wss://u:s3cret@relay.example failed'); process.exit(1);`);
  const f = await relaySend({ helper: bad, identityFile: 'x', relays: ['wss://user:hunter2@relay.example/path'], to: P1.hex, body: '{}' });
  assert.equal(f.ok, false); assert.ok(!/hunter2|s3cret|user:/.test(f.error), f.error); assert.match(f.error, /relay wss:\/\/relay\.example\/path/);
  const f2 = await relaySend({ helper: bad, identityFile: 'x', relays: ['bad\0relay'], to: P1.hex, body: '{}' });
  assert.equal(f2.ok, false); assert.match(f2.error, /^spawn:/);
});
await t('R24-L3 worker chatCheck resolves this.threads per call (never captured once)', async () => {
  const P = mkProject({ authorize: [P1] }); const w = await mkWorker(P);
  try {
    w.threads = null; assert.equal(w.chatCheck(P1.hex).ok, true, 'authorized with chat, no service veto');
    w.threads = { canSendTo: () => false }; assert.equal(w.chatCheck(P1.hex).ok, false, 'a later-installed service veto is honoured');
    w.threads = null; assert.equal(w.chatCheck(P1.hex).ok, true);
  } finally { w.stop(); }
});
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
