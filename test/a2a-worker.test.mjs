// a2a-worker.test.mjs — hermetic lifecycle / failure-mode tests for the A2A worker and both adapters.
//
// Harnesses are PROTOCOL-FAITHFUL FAKES (test/lib/fake-claude.mjs, fake-codex.mjs; shapes taken from
// real claude 2.1.322 / codex-cli 0.163.0 runs and generated schema). They exist so crash / hang /
// approval / retry behaviour can be triggered on demand. They prove nothing about real models — that
// is the live acceptance gate (test/a2a-live.sh), which uses the real binaries and never these.
//
// Run:  node test/a2a-worker.test.mjs
import { realpathSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync, appendFileSync, utimesSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir, hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { Worker, loadWakeConfig, rollbackToManual, workspaceRuleViolation } from '../lib/a2a-worker.mjs';
import { claimOutbox } from '../lib/a2a-thread-runtime.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-worker-'));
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

console.log('==============================================================');
console.log(' A2A WORKER + ADAPTERS (hermetic, fake harnesses)');
console.log('==============================================================');

console.log('\n── Claude adapter: lifecycle, framing, correlation ──');
{
  const P = mkProject(); P.ctl({});
  const id = queue(P, 1, env('envA', 'CHALLENGE:zzz'));
  await run(P);
  await t('message walks queued→leased→dispatched→started→finished→reply_queued→replied (separate stamps)', () => {
    assert.equal(state(P, 1), 'replied');
    for (const s of ['received', 'classified', 'queued', 'leased', 'dispatched', 'started', 'finished', 'reply_queued', 'replied']) assert.ok(stages(P, 1).includes(s), `missing stage ${s}`);
    const st = P.ib.get(id).stages; assert.ok(st.dispatched <= st.started && st.started <= st.finished && st.finished <= st.replied);
  });
  await t('the real harness turn ran exactly once, in the configured workspace, prompt on STDIN not argv', () => {
    const inv = P.log().filter((e) => e.ev === 'invoke'); assert.equal(inv.length, 1);
    assert.equal(realpathSync(inv[0].cwd), realpathSync(P.ws));   // a child's cwd is the RESOLVED path (macOS: /var/folders → /private/var/folders) assert.ok(!inv[0].argv.join(' ').includes('CHALLENGE'));
    assert.ok(inv[0].prompt.includes('<peer_message') && inv[0].prompt.includes('UNTRUSTED') && inv[0].prompt.includes('[a2a-msg:'));
  });
  await t('permissions never broadened: default mode, workspace-scoped settings only (no operator allow-rules), no bypass flag', () => {
    const argv = P.log().find((e) => e.ev === 'invoke').argv.join(' ');
    assert.ok(argv.includes('--permission-mode default') && argv.includes('--setting-sources project') && !/dangerous|bypass/i.test(argv));
  });
  await t('harness turn id + thread id persisted on the record', () => { const r = P.ib.get(id); assert.ok(r.harnessTurnId && r.harnessThreadId); });
  await t('reply is correlated: same conversation id, inReplyTo = sender envelope id, stable id, kind a2a.reply', () => {
    const s = P.sent().map((x) => JSON.parse(x.body)); const reply = s.find((x) => x.kind === 'a2a.reply');
    assert.equal(reply.correlationId, 'conv-envA'); assert.equal(reply.inReplyTo, 'envA'); assert.equal(reply.id, sha(`reply|${id}`).slice(0, 32));
    assert.equal(reply.text, `ANSWER-${sha('zzz').slice(0, 8)}`);          // answer derived from the fresh challenge
    assert.equal(P.sent().find((x) => JSON.parse(x.body).kind === 'a2a.reply').to, PEER);
  });
  await t('versioned receipts distinguish durable receipt vs processing, separate from the reply', () => {
    const k = P.sent().map((x) => JSON.parse(x.body)).filter((x) => x.kind === 'a2a.receipt').map((x) => x.stage).sort();
    assert.deepEqual(k, ['processing', 'received']);
    assert.ok(P.sent().every((x) => JSON.parse(x.body).a2a === 1));
  });
  await t('re-running the worker (restart/replay) produces NO second dispatch and NO second reply', async () => {
    await run(P); assert.equal(P.invokes(), 1); assert.equal(P.sent().length, 3);
  });
  await t('second message resumes the SAME persisted session (--resume) after --session-id on the first', async () => {
    queue(P, 2, env('envB', 'hello')); await run(P);
    const inv = P.log().filter((e) => e.ev === 'invoke'); assert.ok(inv[0].argv.includes('--session-id') && inv[1].argv.includes('--resume'));
    assert.equal(inv[0].argv[inv[0].argv.indexOf('--session-id') + 1], inv[1].argv[inv[1].argv.indexOf('--resume') + 1]);
  });
}

console.log('\n── authorization re-checked at dispatch ──');
{
  const P = mkProject(); P.ctl({});
  queue(P, 1, env('e1', 'hi'));
  P.reg('deny', PEER);                                           // owner revokes between intake and dispatch
  await run(P);
  await t('revoked between intake and dispatch → skipped, harness never invoked, no reply', () => {
    assert.equal(state(P, 1), 'skipped'); assert.equal(P.invokes(), 0); assert.equal(P.sent().length, 0);
    assert.ok(P.ib.get(hex(1)).events.some((e) => /authorization_revoked/.test(e.reason || '')));
  });
  const Q = mkProject(); Q.ctl({}); queue(Q, 1, env('e1', 'hi'));
  Q.reg('authorize', PEER, 'read-status', '--owner');            // grant narrowed: `chat` gone
  await run(Q);
  await t('capability narrowed between intake and dispatch → skipped', () => { assert.equal(state(Q, 1), 'skipped'); assert.equal(Q.invokes(), 0); });
  const R = mkProject(); R.ctl({}); queue(R, 1, env('e1', 'hi'), { to: 'c'.repeat(64) });
  await run(R);
  await t('wrong-recipient record is never dispatched', () => { assert.equal(state(R, 1), 'skipped'); assert.equal(R.invokes(), 0); });
  const S = mkProject({ wake: { peers: ['d'.repeat(64)] } }); S.ctl({}); queue(S, 1, env('e1', 'hi'));
  await run(S);
  await t('peer allowlist enforced at dispatch time too', () => { assert.equal(state(S, 1), 'skipped'); assert.equal(S.invokes(), 0); });
}

console.log('\n── busy agent: burst while a turn is running ──');
{
  const P = mkProject(); P.ctl({ delayMs: 120 });
  const t0 = Date.now(); for (let i = 1; i <= 5; i++) queue(P, i, env(`b${i}`, `CHALLENGE:c${i}`));
  const queuedAt = Date.now() - t0;
  await run(P);
  await t('5 queued messages were durable before any was processed, all replied', () => {
    assert.ok(queuedAt < 2000); for (let i = 1; i <= 5; i++) assert.equal(state(P, i), 'replied');
  });
  await t('turns are strictly serialized per session (no overlap) and FIFO', () => {
    const ev = P.log().filter((e) => e.ev === 'init' || e.ev === 'done').map((e) => e.ev); assert.deepEqual(ev, Array(5).fill(['init', 'done']).flat());
    const order = P.log().filter((e) => e.ev === 'invoke').map((e) => e.prompt.match(/CHALLENGE:(c\d)/)[1]); assert.deepEqual(order, ['c1', 'c2', 'c3', 'c4', 'c5']);
  });
  await t('one reply per message, none duplicated', () => { assert.equal(P.sent().filter((x) => JSON.parse(x.body).kind === 'a2a.reply').length, 5); });
}

console.log('\n── harness failure modes ──');
{
  const P = mkProject(); P.ctl({ mode: 'crash_after_init' }); queue(P, 1, env('x1', 'do a thing'));
  await run(P);
  await t('crash AFTER the harness started → ambiguous (visible), NOT silently re-run, no reply', () => {
    assert.equal(state(P, 1), 'ambiguous'); assert.equal(P.invokes(), 1); assert.ok(!P.sent().some((x) => JSON.parse(x.body).kind === 'a2a.reply'));
    P.ctl({}); // even once the harness is healthy again…
  });
  await run(P);
  await t('…it stays ambiguous and is never auto-dispatched again', () => { assert.equal(state(P, 1), 'ambiguous'); assert.equal(P.invokes(), 1); });
  await t('operator requeue is the explicit re-arm path', async () => {
    P.ib.rewind(hex(1), 'queued', 'operator'); await run(P); assert.equal(state(P, 1), 'replied'); assert.equal(P.invokes(), 2);
  });

  const Q = mkProject(); Q.ctl({ mode: 'no_init_fail' }); queue(Q, 1, env('x2', 'hi'));
  await run(Q);
  await t('pre-start failure is retried with backoff, bounded, then visibly failed', () => {
    assert.equal(state(Q, 1), 'failed'); assert.equal(Q.log().filter((e) => e.ev === 'invoke').length, 2); assert.match(Q.ib.get(hex(1)).events.slice(-1)[0].reason, /dispatch_failed_after_2/);
  });

  const R = mkProject(); R.ctl({ mode: 'deny_tool' }); queue(R, 1, env('x3', 'run rm -rf'));
  await run(R);
  await t('harness denied a tool (approval needed) → needs_approval surfaced, no reply, not retried', () => {
    assert.equal(state(R, 1), 'needs_approval'); assert.equal(R.invokes(), 1); assert.ok(!R.sent().some((x) => JSON.parse(x.body).kind === 'a2a.reply'));
  });

  const S = mkProject(); S.ctl({ mode: 'error_result' }); queue(S, 1, env('x4', 'hi'));
  await run(S);
  await t('harness error result after start → failed, not auto re-run', () => { assert.equal(state(S, 1), 'failed'); assert.equal(S.invokes(), 1); });

  const T = mkProject({ wake: { timeoutSec: 1 } }); T.ctl({ mode: 'hang' }); queue(T, 1, env('x5', 'hi'));
  await run(T);
  await t('hung turn → timeout kills it and marks the message ambiguous', () => { assert.equal(state(T, 1), 'ambiguous'); assert.match(T.ib.get(hex(1)).events.slice(-1)[0].reason, /timeout/); });
}

console.log('\n── crash between dispatch and completion: reconcile, never blind re-run ──');
{
  const mk = (n) => { const P = mkProject(); P.ctl({}); const id = queue(P, n, env(`r${n}`, 'CHALLENGE:rr')); P.ib.stage(id, 'leased'); P.ib.stage(id, 'dispatched');
    P.ib.sessionPut('a2a-test', { harness: 'claude', sessionId: '11111111-1111-4111-8111-111111111111', created: true });
    mkdirSync(join(P.base, 'store'), { recursive: true }); writeFileSync(join(P.base, 'store', '11111111-1111-4111-8111-111111111111'), '1');   // the session exists in the (fake) harness
    return { P, id }; };
  const transcript = (P, lines) => { const dir = join(P.projectsDir, P.ws.replace(/[^A-Za-z0-9]/g, '-')); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, '11111111-1111-4111-8111-111111111111.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n')); };
  const quietTranscript = (P, lines, ageMs = 60000) => { transcript(P, lines); const f = join(P.projectsDir, P.ws.replace(/[^A-Za-z0-9]/g, '-'), '11111111-1111-4111-8111-111111111111.jsonl'); const t = new Date(Date.now() - ageMs); utimesSync(f, t, t); };
  const deadPid = Number(execFileSync(process.execPath, ['-e', 'console.log(process.pid)'], { encoding: 'utf-8' }).trim());   // a process that has certainly exited
  const A = mk(1); A.P.ib.update(A.id, (r) => { r.harnessProc = { pid: deadPid, host: hostname(), at: new Date().toISOString() }; return r; }); quietTranscript(A.P, [{ type: 'user', message: { content: 'an unrelated earlier prompt' } }]); await run(A.P);
  await t('worker died after dispatch, the recorded harness process is gone and history lacks the message → safely re-dispatched once', () => { assert.equal(A.P.invokes(), 1); assert.equal(state(A.P, 1), 'replied'); });
  const B = mk(2); transcript(B.P, [{ type: 'user', message: { content: `${'[a2a-msg:' + hex(2).slice(0, 16) + ']'} hi` } }, { type: 'assistant', uuid: 'turn-1', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'RECOVERED' }] } }]);
  await run(B.P);
  await t('harness history shows the turn FINISHED → answer recovered from history, NOT re-run', () => {
    assert.equal(B.P.invokes(), 0); assert.equal(state(B.P, 2), 'replied');
    assert.equal(JSON.parse(B.P.sent().find((x) => JSON.parse(x.body).kind === 'a2a.reply').body).text, 'RECOVERED');
  });
  const C = mk(3); transcript(C.P, [{ type: 'user', message: { content: `[a2a-msg:${hex(3).slice(0, 16)}] hi` } }]);
  await run(C.P);
  await t('harness saw it but no terminal event → ambiguous, flagged, NOT re-run', () => { assert.equal(C.P.invokes(), 0); assert.equal(state(C.P, 3), 'ambiguous'); });
  const D = mk(4); D.P.ib.rewind(hex(4), 'queued', 'x'); D.P.ib.stage(hex(4), 'leased');
  await run(D.P);
  await t('a `leased` orphan (never reached the harness) is simply re-queued', () => assert.equal(state(D.P, 4), 'replied'));
}

console.log('\n── rebind between crash and recovery: reconcile against the ORIGINAL session ──');
{
  const OLD = '11111111-1111-4111-8111-111111111111';
  const mkR = (n, { execSession = true } = {}) => { const P = mkProject(); P.ctl({});
    const bf = join(P.project, '.claude/agent/binding.json');
    writeFileSync(bf, JSON.stringify({ id: SELF, state: 'active', epoch: 1, native_ref: 'native-A', adapter: 'claude-headless' }));
    const id = queue(P, n, env(`rb${n}`, 'hi')); P.ib.stage(id, 'leased'); P.ib.stage(id, 'dispatched');
    if (execSession) P.ib.update(id, (r) => { r.execSession = { harness: 'claude', sessionId: OLD, created: true }; return r; });
    mkdirSync(join(P.base, 'store'), { recursive: true }); writeFileSync(join(P.base, 'store', OLD), '1');
    // the turn COMPLETED in the old session (history shows it), then: crash, rebind to another native session, harness session invalidated
    const dir = join(P.projectsDir, P.ws.replace(/[^A-Za-z0-9]/g, '-')); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `${OLD}.jsonl`), [{ type: 'user', message: { content: `[a2a-msg:${hex(n).slice(0, 16)}] hi` } }, { type: 'assistant', uuid: 't1', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'DONE-IN-OLD' }] } }].map((l) => JSON.stringify(l)).join('\n'));
    writeFileSync(bf, JSON.stringify({ id: SELF, state: 'active', epoch: 2, native_ref: 'native-B', adapter: 'claude-headless' }));
    P.ib.sessionPut('a2a-test', { invalidated: new Date().toISOString(), reason: 'binding_rebound' });
    return { P, id }; };
  const A = mkR(1); await run(A.P);
  await t('turn completed in the OLD session, crash, rebind: recovery uses the old session — answer recovered, NOT requeued/replayed', () => {
    assert.equal(A.P.invokes(), 0); assert.equal(state(A.P, 1), 'replied');
    assert.equal(JSON.parse(A.P.sent().find((x) => JSON.parse(x.body).kind === 'a2a.reply').body).text, 'DONE-IN-OLD');
  });
  const B = mkR(2, { execSession: false }); await run(B.P);
  await t('legacy record (no execSession) after a session replacement => ambiguous, never absent->requeue', () => { assert.equal(B.P.invokes(), 0); assert.equal(state(B.P, 2), 'ambiguous'); });
  // review round 4: the replacement marker is durable until recover() has resolved EVERY affected record
  const C = mkR(3, { execSession: false });
  { const lc = loadWakeConfig(C.P.project); const w1 = new Worker({ project: C.P.project, cfg: lc.cfg, log: () => {} });
    w1.recover = async () => { throw new Error('simulated crash between session replacement and recovery'); };
    await assert.rejects(w1.start(), /simulated crash/); w1.stop(); }
  await t('crash between session replacement and recovery: the replacement marker is still durable in the session record', () => {
    const cur = C.P.ib.sessionGet('a2a-test'); assert.ok(cur.sessionId && !cur.invalidated, 'the new session was stored'); assert.ok(cur.replaced && cur.replaced.reason, 'replaced marker survives the crash');
  });
  await run(C.P);
  await t('...restart: a record WITHOUT execSession stays ambiguous (never requeued against the new empty session); marker cleared after recovery', () => {
    assert.equal(C.P.invokes(), 0); assert.equal(state(C.P, 3), 'ambiguous');
    assert.ok(!C.P.ib.sessionGet('a2a-test').replaced, 'cleared only after recover() resolved every record');
  });
}

console.log('\n── review findings: regression tests ──');
{
  // absence of evidence is not proof of absence
  const mk2 = (n) => { const P = mkProject(); P.ctl({}); const id = queue(P, n, env(`q${n}`, 'hi')); P.ib.stage(id, 'leased'); P.ib.stage(id, 'dispatched');
    P.ib.sessionPut('a2a-test', { harness: 'claude', sessionId: '11111111-1111-4111-8111-111111111111', created: true });
    mkdirSync(join(P.base, 'store'), { recursive: true }); writeFileSync(join(P.base, 'store', '11111111-1111-4111-8111-111111111111'), '1'); return P; };
  const P1 = mk2(1); await run(P1);
  await t('created session but NO transcript → cannot prove "never ran" → ambiguous, not re-run', () => { assert.equal(state(P1, 1), 'ambiguous'); assert.equal(P1.invokes(), 0); });
  const P2 = mk2(2); { const dir = join(P2.projectsDir, P2.ws.replace(/[^A-Za-z0-9]/g, '-')); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, '11111111-1111-4111-8111-111111111111.jsonl'), JSON.stringify({ type: 'user', message: { content: 'other' } })); }
  await run(P2);
  await t('transcript still being written (fresh mtime, orphaned child may be alive) → ambiguous, not re-run', () => { assert.equal(state(P2, 2), 'ambiguous'); assert.equal(P2.invokes(), 0); });

  // crash after `finished`, before the reply reached the outbox
  const F = mkProject({ wake: { recordAnswers: true } }); F.ctl({}); const fid = queue(F, 1, env('f1', 'x')); F.ib.stage(fid, 'leased'); F.ib.stage(fid, 'dispatched'); F.ib.stage(fid, 'started'); F.ib.stage(fid, 'finished'); F.ib.update(fid, (r) => { r.answer = 'RECORDED-ANSWER'; return r; });
  F.ib.sessionPut('a2a-test', { harness: 'claude', sessionId: '22222222-2222-4222-8222-222222222222', created: true });
  await run(F);
  await t('crash after `finished` but before the outbox: reply is recovered and sent (no harness re-run)', () => {
    assert.equal(F.invokes(), 0); assert.equal(state(F, 1), 'replied'); assert.equal(JSON.parse(F.sent().find((x) => JSON.parse(x.body).kind === 'a2a.reply').body).text, 'RECORDED-ANSWER');
  });
  const G = mkProject(); G.ctl({}); const gid = queue(G, 1, env('g1', 'x')); G.ib.stage(gid, 'leased'); G.ib.stage(gid, 'dispatched'); G.ib.stage(gid, 'started'); G.ib.stage(gid, 'finished');
  G.ib.sessionPut('a2a-test', { harness: 'claude', sessionId: '22222222-2222-4222-8222-222222222222', created: true });
  await run(G);
  await t('…and if the answer is unrecoverable the record is flagged ambiguous, never left silently stranded', () => assert.equal(state(G, 1), 'ambiguous'));

  // destructive capabilities need owner confirmation: never woken
  const D = mkProject({ authorize: 'chat,rebuild-reload-service' }); D.ctl({});
  const did = hex(1); D.ib.put({ id: did, type: 'dm', from: PEER, to: SELF, body: env('d1', 'rebuild now', { skill: 'rebuild-reload-service' }) }); D.ib.stage(did, 'classified'); D.ib.stage(did, 'queued', { verdict: { wake: true, kind: 'a2a.message', skill: 'rebuild-reload-service', noReply: false } });
  await run(D);
  await t('destructive capability (rebuild-reload-service) is NEVER dispatched headlessly, even if granted and queued', () => { assert.equal(state(D, 1), 'skipped'); assert.equal(D.invokes(), 0); assert.match(D.ib.get(did).events.slice(-1)[0].reason, /destructive_capability_requires_owner/); });

  // registry outage is not a revocation
  const H = mkProject(); H.ctl({}); queue(H, 1, env('h1', 'hi'));
  const lcH = loadWakeConfig(H.project); const goodHooks = lcH.cfg.hooksDir;
  const wH = new Worker({ project: H.project, cfg: { ...lcH.cfg, hooksDir: join(H.base, 'nonexistent-hooks') }, log: () => {} }); await wH.start(); await wH.drain(); wH.stop();
  await t('unreadable registry → message DEFERRED (stays queued, no terminal skip, harness untouched)', () => { assert.equal(state(H, 1), 'queued'); assert.equal(H.invokes(), 0); assert.ok(H.ib.get(hex(1)).events.some((e) => /registry_unavailable/.test(e.stage))); });
  H.ib.update(hex(1), (r) => { delete r.nextAttemptAt; return r; });
  await run(H);
  await t('…and is processed normally once the registry is readable again', () => assert.equal(state(H, 1), 'replied'));

  // hostile inReplyTo can never jam the drain loop or reach the filesystem
  const J = mkProject(); J.ctl({});
  queue(J, 1, JSON.stringify({ a2a: 1, kind: 'a2a.reply', id: 'jj', inReplyTo: '../worker-status', text: 'x' }), { kind: 'a2a.reply', inReplyTo: '../worker-status' });
  queue(J, 2, env('j2', 'a perfectly normal message after the hostile one'));
  await run(J);
  await t('crafted inReplyTo ("../worker-status") does not jam the worker: the next message is still processed', () => { assert.equal(state(J, 2), 'replied'); });
  await t('…and the prompt header carries no peer-controlled free text', () => { const pr = J.log().filter((e) => e.ev === 'invoke').map((e) => e.prompt).join('\n'); assert.ok(!pr.includes('../worker-status')); });

  // receipts/replies bound to the peer we actually sent to
  const K = mkProject(); K.ctl({}); const OTHER = 'c'.repeat(64);
  K.ib.outboundStage('envK', 'publish_attempted', { to: OTHER }, { to: OTHER }); K.ib.outboundStage('envK', 'relay_accepted', {});
  const kid = hex(5); K.ib.put({ id: kid, type: 'dm', from: PEER, to: SELF, body: JSON.stringify({ a2a: 1, kind: 'a2a.receipt', id: 'rk', inReplyTo: 'envK', stage: 'received' }) }); K.ib.stage(kid, 'classified'); K.ib.stage(kid, 'loop_suppressed', { verdict: { wake: false, kind: 'a2a.receipt' } });
  await run(K);
  await t('a receipt from a DIFFERENT peer cannot advance another peer\'s outbound ledger (spoof blocked)', () => { assert.ok(!K.ib.outboundGet('envK').stages.receipt_received); });

  // two processes hammering one record: the lock must not lose updates
  const L = mkProject(); const lid = queue(L, 1, env('l1', 'x'));
  const script = join(L.base, 'hammer.mjs'); writeFileSync(script, `import { Inbox } from '${join(REPO, 'lib/a2a-inbox.mjs')}'; const ib = new Inbox('${join(L.project, '.claude/agent/a2a')}'); for (let i = 0; i < 40; i++) ib.bump('${lid}', 'hook');`);
  await Promise.all(Array.from({ length: 6 }, () => new Promise((res) => { import('node:child_process').then(({ spawn }) => { const c = spawn('node', [script]); c.on('close', res); }); })));
  await t('6 concurrent processes × 40 updates on one record: no lost update (lock is race-safe)', () => { assert.equal(L.ib.get(lid).attempts.hook, 240); });
  await t('claim() is a compare-and-set: exactly one of two claimants wins', () => { const C = L.ib; C.rewind(lid, 'queued', 't'); const a = C.claim(lid); const b = C.claim(lid); assert.deepEqual([a, b], [true, false]); });

  // codex: turn/start accepted but never answered → UNKNOWN, must not be re-dispatched
  const X = mkProject({ harness: 'codex', wake: { codex: { bin: join(HERE, 'lib/fake-codex.mjs'), requestTimeoutMs: 400 } } }); X.ctl({ mode: 'no_response' }); queue(X, 1, env('x1', 'hi'));
  await run(X);
  await t('codex turn/start timed out after being SENT → ambiguous, NOT retried (the turn may be running)', () => { assert.equal(state(X, 1), 'ambiguous'); assert.equal(X.log().filter((e) => e.ev === 'turn/start').length, 1); });
}

{
  // observers must never see `finished` before the recorded answer exists (found by the live gate: 2 of 40 exchanges)
  const P = mkProject({ wake: { recordAnswers: true } }); P.ctl({}); let violations = 0; let seen = 0;
  const orig = Inbox.prototype.stage;
  Inbox.prototype.stage = function (id, name, ...rest) { if (name === 'finished') { seen++; if (!this.get(id)?.answer) violations++; } return orig.call(this, id, name, ...rest); };
  queue(P, 1, env('ans1', 'CHALLENGE:aa')); await run(P);
  Inbox.prototype.stage = orig;
  await t('with recordAnswers the answer is persisted BEFORE the record is stamped `finished`', () => { assert.ok(seen >= 1); assert.equal(violations, 0); });
}

console.log('\n── contention: one owner per session ──');
{
  const P = mkProject(); P.ctl({});
  const lc = loadWakeConfig(P.project); const a = new Worker({ project: P.project, cfg: lc.cfg }); const b = new Worker({ project: P.project, cfg: lc.cfg });
  await a.start();
  await t('a second worker for the same session is refused (lease held by a live worker)', async () => { await assert.rejects(() => b.start(), /owned by another live worker/); });
  a.stop();
  await t('after the owner stops, the session lease is free again', async () => { await b.start(); b.stop(); });
}

console.log('\n── reply loops, receipts, outbox ──');
{
  const P = mkProject(); P.ctl({});
  P.ib.outboundStage('envQ', 'publish_attempted', { to: PEER, convId: 'cq' }, { to: PEER, convId: 'cq' }); P.ib.outboundStage('envQ', 'relay_accepted', {});
  queue(P, 1, JSON.stringify({ a2a: 1, kind: 'a2a.reply', id: 'rp1', correlationId: 'cq', inReplyTo: 'envQ', text: 'the answer' }), { kind: 'a2a.reply', inReplyTo: 'envQ' });
  await run(P);
  await t('an inbound a2a.reply is READ by the originating harness (a real turn) …', () => { assert.equal(P.invokes(), 1); assert.ok(P.log().find((e) => e.ev === 'invoke').prompt.includes('Do NOT send any message')); });
  await t('… and is terminal: no outbound reply, no receipt, record finished (reply-loop prevention)', () => { assert.equal(state(P, 1), 'finished'); assert.equal(P.sent().length, 0); });
  await t('outbound ledger shows reply_received then reply_read_by_harness', () => { const o = P.ib.outboundGet('envQ'); assert.ok(o.stages.reply_received && o.stages.reply_read_by_harness); });
  const R = mkProject(); R.ctl({});
  R.ib.outboundStage('envR', 'publish_attempted', { to: PEER }, { to: PEER }); R.ib.outboundStage('envR', 'relay_accepted', {});
  const id = hex(9); R.ib.put({ id, type: 'dm', from: PEER, to: SELF, body: JSON.stringify({ a2a: 1, kind: 'a2a.receipt', id: 'rc9', inReplyTo: 'envR', stage: 'received' }) }); R.ib.stage(id, 'classified'); R.ib.stage(id, 'loop_suppressed', { verdict: { wake: false, kind: 'a2a.receipt' } });
  await run(R);
  await t('an inbound receipt never wakes a model; it only advances the outbound ledger (receipt_received)', () => { assert.equal(R.invokes(), 0); assert.ok(R.ib.outboundGet('envR').stages.receipt_received); assert.equal(R.sent().length, 0); });
}
{
  const P = mkProject(); P.ctl({}); process.env.FAKE_HELPER_FAIL_KIND = 'a2a.reply'; process.env.FAKE_HELPER_FAIL_FIRST = '2'; queue(P, 1, env('rt', 'hello'));
  await run(P);
  await t('reply send retried with backoff using the SAME stable id; exactly one confirmed reply', () => {
    const replies = P.sent().filter((x) => JSON.parse(x.body).kind === 'a2a.reply'); const ids = new Set(replies.map((x) => JSON.parse(x.body).id));
    assert.ok(replies.length >= 3 && ids.size === 1); assert.equal(state(P, 1), 'replied');
    assert.equal(P.ib.outboxList((o) => o.kind === 'reply' && o.state === 'sent').length, 1);
  });
  process.env.FAKE_HELPER_FAIL_FIRST = '0';
  const Q = mkProject(); Q.ctl({}); process.env.FAKE_HELPER_FAIL_KIND = 'a2a.reply'; process.env.FAKE_HELPER_FAIL_FIRST = '99'; queue(Q, 1, env('rt2', 'hello'));
  await run(Q);
  await t('relay never confirms → bounded retries then visible failed outbox record (not a phantom "sent")', () => {
    assert.equal(Q.ib.outboxList((o) => o.kind === 'reply')[0].state, 'failed'); assert.notEqual(state(Q, 1), 'replied'); assert.ok(Q.ib.get(hex(1)).replyFailed);
  });
  process.env.FAKE_HELPER_FAIL_FIRST = '0'; delete process.env.FAKE_HELPER_FAIL_KIND;
}

console.log('\n── Codex adapter (App Server over stdio) ──');
{
  const P = mkProject({ harness: 'codex' }); P.ctl({});
  queue(P, 1, env('c1', 'CHALLENGE:cx'));
  await run(P);
  await t('thread created once for provisioning; turn/start dispatched; reply correlated to the right turn', () => {
    const ev = P.log().map((e) => e.ev); assert.equal(ev.filter((e) => e === 'thread/start').length, 1); assert.equal(ev.filter((e) => e === 'turn/start').length, 1);
    assert.equal(state(P, 1), 'replied'); assert.equal(JSON.parse(P.sent().find((x) => JSON.parse(x.body).kind === 'a2a.reply').body).text, `ANSWER-${sha('cx').slice(0, 8)}`);
    assert.ok(P.ib.get(hex(1)).harnessTurnId.startsWith('turn_') && P.ib.get(hex(1)).harnessThreadId.startsWith('thr_'));
  });
  await t('decoy turn/completed events (other thread / other turn id) were ignored', () => { assert.equal(state(P, 1), 'replied'); });
  await t('thread id persisted; after a restart the SAME thread is resumed, never re-created', async () => {
    const sess = P.ib.sessionGet('a2a-test'); assert.ok(sess.threadId);
    queue(P, 2, env('c2', 'again')); await run(P);
    const ev = P.log().map((e) => e.ev); assert.equal(ev.filter((e) => e === 'thread/start').length, 1); assert.ok(ev.includes('thread/resume'));
    assert.equal(P.log().filter((e) => e.ev === 'turn/start').every((e) => e.threadId === sess.threadId), true);
  });
  const Q = mkProject({ harness: 'codex' }); Q.ctl({ mode: 'approval' }); queue(Q, 1, env('c3', 'delete things'));
  await run(Q);
  await t('approval requested → surfaced as needs_approval, DECLINED (not accepted), no reply, no new turn', () => {
    assert.equal(state(Q, 1), 'needs_approval'); const ar = Q.log().find((e) => e.ev === 'approval-response'); assert.equal(ar.res.decision, 'decline');
    assert.equal(Q.log().filter((e) => e.ev === 'turn/start').length, 1); assert.ok(!Q.sent().some((x) => JSON.parse(x.body).kind === 'a2a.reply'));
  });
  const R = mkProject({ harness: 'codex' }); R.ctl({ mode: 'failed' }); queue(R, 1, env('c4', 'hi'));
  await run(R);
  await t('only a `completed` terminal status counts: failed turn → failed, no reply', () => { assert.equal(state(R, 1), 'failed'); assert.ok(!R.sent().some((x) => JSON.parse(x.body).kind === 'a2a.reply')); });
  const S = mkProject({ harness: 'codex' }); S.ctl({ mode: 'crash' }); queue(S, 1, env('c5', 'hi'));
  await run(S);
  await t('app-server dies mid-turn → ambiguous, not re-run', () => { assert.equal(state(S, 1), 'ambiguous'); assert.equal(S.log().filter((e) => e.ev === 'turn/start').length, 1); });
  const U = mkProject({ harness: 'codex' }); U.ctl({ busy: true }); queue(U, 1, env('c6', 'hi'));
  const lc = loadWakeConfig(U.project); const w = new Worker({ project: U.project, cfg: lc.cfg }); await w.start(); await w.drain();
  await t('thread busy → message stays durable+queued, no turn/start sent (waits for the next safe boundary)', () => { assert.equal(state(U, 1), 'queued'); assert.equal(U.log().filter((e) => e.ev === 'turn/start').length, 0); });
  await t('a busy refusal gives the dispatch attempt back, but a turn that STARTED keeps its count (settle, counter asserted exactly)', async () => {
    const SB = mkProject({ harness: 'codex' }); queue(SB, 1, env('sb1', 'hi')); const wB = new Worker({ project: SB.project, cfg: loadWakeConfig(SB.project).cfg }); await wB.start();
    SB.ib.update(hex(1), (r) => { r.attempts.dispatch = 2; return r; }); await wB.settle(hex(1), { status: 'busy', startedAt: null, error: 'x' }); assert.equal(SB.ib.get(hex(1)).attempts.dispatch, 1, 'refund when nothing started');
    SB.ib.stage(hex(1), 'dispatched'); SB.ib.update(hex(1), (r) => { r.attempts.dispatch = 2; return r; }); await wB.settle(hex(1), { status: 'busy', startedAt: new Date().toISOString(), error: 'y' }); assert.equal(SB.ib.get(hex(1)).attempts.dispatch, 2, 'no refund for a started turn'); wB.stop();
  });
  await t('an idle worker refreshes a stale not-ready adapter status (repaired CLI is noticed without a message)', async () => {
    const IW = mkProject({ harness: 'codex' }); const wI = new Worker({ project: IW.project, cfg: loadWakeConfig(IW.project).cfg }); await wI.start();
    wI.status.adapter = { ok: false, reason: 'old refusal' }; wI.adapter.ready = async () => ({ ok: true, version: 'x' }); await wI.drain(); assert.equal(wI.status.adapter.ok, true); wI.stop();
  });
  await t('an idle worker demotes a healthy status after an incompatible upgrade; a lease loss during the readiness await writes nothing', async () => {
    const IV = mkProject({ harness: 'codex' }); const wV = new Worker({ project: IV.project, cfg: loadWakeConfig(IV.project).cfg }); await wV.start();
    wV.adapter.refreshReady = true; wV.status.adapter = { ok: true }; wV.adapter.ready = async () => ({ ok: false, reason: 'incompatible' }); await wV.drain(); assert.equal(wV.status.adapter.ok, false, 'demoted');
    wV.status.adapter = { ok: true, marker: 'old' }; wV.adapter.ready = async () => { wV.stop(); return { ok: false, reason: 'late' }; }; await wV.drain(); assert.equal(wV.status.adapter.marker, 'old', 'nothing written after stop');
  });
  await t('a busy result flagged notReady demotes the worker status', async () => {
    const NR = mkProject({ harness: 'codex' }); queue(NR, 1, env('nr1', 'hi')); const wN = new Worker({ project: NR.project, cfg: loadWakeConfig(NR.project).cfg }); await wN.start(); wN.status.adapter = { ok: true };
    await wN.settle(hex(1), { status: 'busy', startedAt: null, error: 'desktop_cli_changed', notReady: true }); assert.equal(wN.status.adapter.ok, false); wN.stop();
  });
  await t('a REJECTED idle readiness promise still goes through the stop/lease/binding checks (nothing runs after stop)', async () => {
    const RJ = mkProject({ harness: 'codex' }); const wJ = new Worker({ project: RJ.project, cfg: loadWakeConfig(RJ.project).cfg }); await wJ.start();
    wJ.adapter.refreshReady = true; let ran = false; wJ.applyInboundControl = () => { ran = true; }; wJ.adapter.ready = async () => { wJ.stop(); throw new Error('boom'); }; await wJ.drain();
    assert.equal(ran, false, 'the drain stopped before touching anything');
  });
  await t('a REJECTED readiness after a claim requeues the message (never left leased) and schedules a retry', async () => {
    const RC = mkProject({ harness: 'codex' }); queue(RC, 1, env('rc1', 'hi')); const wC = new Worker({ project: RC.project, cfg: loadWakeConfig(RC.project).cfg }); await wC.start();
    wC.adapter.ready = async () => { throw new Error('boom'); }; await wC.drain(); const r = RC.ib.get(hex(1)); assert.equal(r.state, 'queued'); assert.ok(r.nextAttemptAt > Date.now(), 'a retry is scheduled'); wC.stop();
  });
  await t('stop() during the asynchronous startup probe creates no lease, session or timer', async () => {
    const SS = mkProject({ harness: 'codex' }); const wS = new Worker({ project: SS.project, cfg: loadWakeConfig(SS.project).cfg });
    wS.adapter.ready = async () => { wS.stop(); return { ok: true }; }; await wS.start(); assert.ok(!wS.lease, 'no lease'); assert.ok(!wS.leaseTimer, 'no renewal timer');
  });
  await t('setRetry never writes a defer onto a record that is no longer queued (manual rollback to review)', () => {
    const RV = mkProject({ harness: 'codex' }); queue(RV, 1, env('rv1', 'hi')); RV.ib.stage(hex(1), 'review', { reason: 'manual' }); const n0 = RV.ib.get(hex(1)).events.length;
    const wR = new Worker({ project: RV.project, cfg: loadWakeConfig(RV.project).cfg }); wR.setRetry(hex(1), 10, 'adapter_not_ready'); const r = RV.ib.get(hex(1)); assert.equal(r.state, 'review'); assert.equal(r.nextAttemptAt, undefined); assert.equal(r.events.length, n0);
  });
  await t('setRetry keeps ONE defer event per run of deferrals (counted, latest cause), alternating causes do not grow the event list', () => {
    const n0 = U.ib.get(hex(1)).events.length; for (let i = 0; i < 6; i++) w.setRetry(hex(1), 10, i % 2 ? 'cause_a' : 'cause_b');
    const ev = U.ib.get(hex(1)).events; assert.ok(ev.length <= n0 + 1, `events ${n0} -> ${ev.length}`); assert.ok(ev[ev.length - 1].stage.startsWith('defer:'), 'the last event is the (single) defer event');
  });
  U.ctl({}); await sleep(5200); await w.drain(); for (let i = 0; i < 20 && U.ib.outboxList((o) => ['pending', 'sending'].includes(o.state)).length; i++) { await sleep(60); await w.pump(); }
  await t('once the thread is idle the queued message is dispatched and answered', () => { assert.equal(state(U, 1), 'replied'); });
  w.stop();
  const FA = mkProject({ harness: 'codex' }); FA.ctl({}); queue(FA, 1, env('f1', 'old')); queue(FA, 2, env('f2', 'young'));
  FA.ib.update(hex(1), (r) => { r.nextAttemptAt = Date.now() - 1; return r; });   // record 1 was deferred earlier and its retry time has JUST passed
  FA.ib.update(hex(2), (r) => { r.stages.queued = new Date(Date.now() - 5000).toISOString(); return r; });   // record 2 has been waiting (queued) longer than record 1 has been overdue
  await run(FA);
  await t('oldest DUE first: due = the retry time for a deferred record, the queue time for a fresh one (an overdue retry and a fresh arrival are ordered by when each became due)', () => { const a = FA.ib.get(hex(1)).stages.dispatched; const b = FA.ib.get(hex(2)).stages.dispatched; assert.ok(a && b && b < a, `the longer-waiting (earlier DUE) record first (${b} < ${a})`); });
  const FB = mkProject({ harness: 'codex' }); FB.ctl({}); queue(FB, 1, env('g1', 'retry')); queue(FB, 2, env('g2', 'fresh'));
  FB.ib.update(hex(1), (r) => { r.nextAttemptAt = Date.now() - 5000; return r; });   // record 1: an OVERDUE retry (due 5 s ago); record 2: a fresh arrival (never tried)
  await run(FB);
  await t('an overdue retry is served before a fresh arrival (fresh-first would starve it under continuous arrivals)', () => { const a = FB.ib.get(hex(1)).stages.dispatched; const b = FB.ib.get(hex(2)).stages.dispatched; assert.ok(a && b && a < b, `overdue retry first (${a} < ${b})`); });
  const V = mkProject({ harness: 'codex' }); V.ctl({}); V.ib.sessionPut('a2a-test', { harness: 'codex', threadId: 'thr_missing' }); queue(V, 1, env('c7', 'hi'));
  await run(V);
  await t('persisted thread missing → surfaced as failure, NEVER silently replaced by a new thread', () => {
    assert.notEqual(state(V, 1), 'replied'); assert.equal(V.log().filter((e) => e.ev === 'thread/start').length, 0);
  });
}

console.log('\n── permissions cannot be widened by config ──');
{
  for (const [label, wake, re] of [
    ['claude bypassPermissions', { claude: { permissionMode: 'bypassPermissions' } }, /refused/],
    ['claude dangerouslySkipPermissions', { claude: { dangerouslySkipPermissions: true } }, /refused/],
    ['codex approvalPolicy never', { harness: 'codex', codex: { approvalPolicy: 'never' } }, /refused/],
    ['codex danger-full-access', { harness: 'codex', codex: { sandbox: 'danger-full-access' } }, /refused/],
    ['relative workspace', { workspace: 'relative/dir' }, /absolute/],
  ]) { const P = mkProject({ wake }); await t(`config refused: ${label}`, () => { const lc = loadWakeConfig(P.project); assert.equal(lc.ok, false); assert.match(lc.errors.join(';'), re); }); }
}

console.log('\n── workspace rules (config validation) ──');
{
  const { homedir } = await import('node:os');
  const P0 = mkProject();
  const other = join(P0.base, 'otherproj'); mkdirSync(join(other, '.claude', 'agent'), { recursive: true }); writeFileSync(join(other, '.claude/agent/identity.json'), '{}'); mkdirSync(join(other, 'sub'));
  for (const [label, ws0] of [['filesystem root', '/'], ['home directory', homedir()], ['the project itself', P0.project], ['an ancestor of the project', 'ANCESTOR'],
    ['another project', other], ['inside another project tree', join(other, 'sub')]]) {
    await t(`config refused: workspace is ${label}`, () => { let ws = ws0;
      const P = mkProject(); if (ws === 'ANCESTOR') ws = P.base; else if (ws === P0.project) ws = P.project; writeFileSync(join(P.project, '.claude/agent/a2a-wake.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(P.project, '.claude/agent/a2a-wake.json'), 'utf-8')), workspace: ws })); const lc = loadWakeConfig(P.project);
      assert.equal(lc.ok, false); assert.match(lc.errors.join(';'), /workspace rule/);
    });
  }
  await t('config refused: a workspace that CONTAINS another project below it (depth 3)', () => {
    const P = mkProject(); const W = join(P.base, 'srcroot'); const deep = join(W, 'a', 'b', 'dream');
    mkdirSync(join(deep, '.claude', 'agent'), { recursive: true }); writeFileSync(join(deep, '.claude/agent/identity.json'), '{}');
    writeFileSync(join(P.project, '.claude/agent/a2a-wake.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(P.project, '.claude/agent/a2a-wake.json'), 'utf-8')), workspace: W }));
    const lc = loadWakeConfig(P.project); assert.equal(lc.ok, false); assert.match(lc.errors.join(';'), /must not contain another project/);
  });
  await t('a workspace with a project only BELOW the scan depth, or only under node_modules/.git, is accepted', () => {
    const P = mkProject(); const W = join(P.base, 'wsdeep');
    for (const d of [join(W, 'a', 'b', 'c', 'd', 'e'), join(W, 'node_modules', 'x'), join(W, '.git', 'y')]) { mkdirSync(join(d, '.claude', 'agent'), { recursive: true }); writeFileSync(join(d, '.claude/agent/identity.json'), '{}'); }
    assert.equal(workspaceRuleViolation(W, P.project), '');
  });
  await t('case-insensitive filesystems (darwin): /USERS/me style spellings cannot evade the home / project / ancestor checks', () => {
    const P = mkProject(); const RB = realpathSync(P.base);   // resolved base: a symlinked TMPDIR (macOS /var -> /private/var) must not defeat the injected spellings
    const fakeHome = join(RB, 'Fakehome'); mkdirSync(fakeHome);
    const upper = join(RB, 'FAKEHOME');                       // does not exist on this (case-sensitive) fs
    // on a case-insensitive fs (macOS) FAKEHOME IS Fakehome and realpath folds it, so "distinct paths" can only be asserted where `upper` does not exist
    if (!existsSync(upper)) assert.equal(workspaceRuleViolation(fakeHome, P.project, { home: upper, caseInsensitive: false }), '', 'case-sensitive: distinct paths');
    assert.match(workspaceRuleViolation(fakeHome, P.project, { home: upper, caseInsensitive: true }), /home directory/);
    assert.match(workspaceRuleViolation(fakeHome, P.project, { home: upper, platform: 'darwin' }), /home directory/);
    const ws = join(RB, 'Wsx'); mkdirSync(join(ws, 'inner'), { recursive: true });
    assert.match(workspaceRuleViolation(ws, join(ws.toUpperCase(), 'inner'), { caseInsensitive: true }), /project directory or an ancestor/);
    if (!existsSync(ws.toUpperCase())) assert.equal(workspaceRuleViolation(ws, join(ws.toUpperCase(), 'inner'), { caseInsensitive: false }), '');   // on a case-insensitive fs (macOS) the upper-case spelling IS ws, and realpath folds it
  });
  await t('a dedicated empty directory is still accepted', () => { const P = mkProject(); assert.equal(loadWakeConfig(P.project).ok, true); });
}

console.log('\n── sustained conversation rate (a free real-time conversation of 10 msg/min per direction must never be throttled) ──');
{
  const P0 = mkProject(); P0.ctl({});
  await t('default per-peer wake rate is >= 60/min (3x headroom over 20 msgs/min per pair) and the template agrees', () => {
    assert.ok(loadWakeConfig(P0.project).cfg.maxPerPeerPerMin >= 60, String(loadWakeConfig(P0.project).cfg.maxPerPeerPerMin));
    assert.ok(JSON.parse(readFileSync(join(HERE, '..', 'claude_conf', 'templates', 'a2a-wake.example.json'), 'utf-8')).maxPerPeerPerMin >= 60);
  });
  // 25 messages from one authorized peer arrive within a minute (burst above the steady 10/min): NONE may be deferred as rate_limited
  const P = mkProject(); P.ctl({});
  for (let i = 0; i < 25; i++) queue(P, 200 + i, env(`rate${i}`, `msg ${i}`));
  const w = await run(P, { keep: true });
  await t('25 messages in one minute from an authorized peer: all answered, none deferred by the rate limiter', () => {
    for (let i = 0; i < 25; i++) assert.equal(P.ib.get(hex(200 + i)).state, 'replied', `msg ${i}: ${P.ib.get(hex(200 + i)).state}`);
    const deferred = P.ib.list((r) => (r.events || []).some((e) => /rate_limited/.test(JSON.stringify(e))));
    assert.equal(deferred.length, 0, `${deferred.length} messages were rate-limit deferred`);
  });
  w.stop();
  // the limiter still works when an operator configures it low (flood protection is intact, and it DEFERS, never drops)
  const Q = mkProject({ wake: { maxPerPeerPerMin: 5 } }); Q.ctl({});
  for (let i = 0; i < 9; i++) queue(Q, 300 + i, env(`rl${i}`, `m${i}`));
  const lcQ = loadWakeConfig(Q.project); const wq = new Worker({ project: Q.project, cfg: lcQ.cfg, log: () => {} }); await wq.start(); await wq.drain();
  await t('a low configured limit defers the overflow (not drops it): >= 1 message is still queued with a retry time', () => {
    const queued = Q.ib.list((r) => r.state === 'queued' && r.verdict?.wake);
    assert.ok(queued.length >= 1, 'nothing was deferred'); assert.ok(queued.every((r) => r.nextAttemptAt || r.retryAt || r.events?.length), 'deferred messages keep their record');
    assert.equal(Q.ib.list((r) => r.state === 'skipped').length, 0, 'nothing is skipped');
  });
  wq.stop();
}

console.log('\n── doctor (read-only) ──');
{
  const P = mkProject(); P.ctl({}); queue(P, 1, env('d1', 'CHALLENGE:SECRETBODY')); queue(P, 2, env('d2', 'second')); P.ib.stage(hex(2), 'ambiguous', { reason: 'test' });
  const r = spawnSync('node', [join(REPO, 'lib/a2a-doctor.mjs'), '--project', P.project, '--json'], { encoding: 'utf-8', env: process.env });
  await t('doctor exits non-zero when the worker/daemon are down and gives actionable fixes', () => {
    assert.ok([3, 4].includes(r.status)); const j = JSON.parse(r.stdout); const codes = [...j.down, ...j.degraded].map((d) => d.code);
    assert.ok(codes.includes('worker_not_running') && codes.includes('daemon_not_running') && codes.includes('messages_ambiguous')); assert.ok([...j.down, ...j.degraded].every((d) => d.fix));
  });
  await t('doctor reports queue depth + last confirmed stage per message id, and NEVER prints message bodies', () => {
    const j = JSON.parse(r.stdout); assert.equal(j.queue.depthQueued, 1); assert.ok(j.messages.every((m) => m.state && m.stages.length));
    assert.ok(!r.stdout.includes('SECRETBODY') && !r.stdout.includes('second'));
  });
  await t('doctor does not modify any record (read-only)', () => { assert.equal(state(P, 1), 'queued'); assert.equal(P.ib.outboxList().length, 0); });
}

await t('rollbackToManual is compare-and-set: a record a worker already claimed is left alone (no manual work item, no review stamp); a still-queued one is handed over exactly once', async () => {
  const P = mkProject();
  const mk = (n) => { const id = hex(60 + n); P.ib.put({ id, type: 'dm', from: PEER, to: SELF, body: env(`rb${n}`, 'hello') }); P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, kind: 'a2a.message', skill: '', noReply: false } }); return id; };
  const claimed = mk(1); const queued = mk(2);
  assert.ok(P.ib.claim(claimed, { sessionKey: 'w' }), 'a worker claims the first record');
  P.ib.stage(claimed, 'dispatched', {});
  const saved = process.env.CLAUDE_PROJECT_DIR; process.env.CLAUDE_PROJECT_DIR = P.project;
  try {
    const moved = rollbackToManual(P.project);
    assert.equal(moved, 1, 'only the still-queued record is handed over');
    assert.equal(P.ib.get(claimed).state, 'dispatched', 'the claimed record keeps its worker state (not overwritten by review)');
    assert.equal(P.ib.get(queued).state, 'review'); assert.equal(P.ib.get(queued).reason, 'rolled_back_to_manual');
    assert.equal(rollbackToManual(P.project), 0, 'idempotent');
  } finally { if (saved === undefined) delete process.env.CLAUDE_PROJECT_DIR; else process.env.CLAUDE_PROJECT_DIR = saved; }
});

await t('check-workspace CLI (the one implementation used by a2a-wake.sh enable) agrees with workspaceRuleViolation / loadWakeConfig', () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-cw-'))); const home = join(base, 'home'); const project = join(base, 'proj');
  mkdirSync(home); mkdirSync(join(project, '.claude', 'agent'), { recursive: true }); writeFileSync(join(project, '.claude', 'agent', 'identity.json'), '{}');
  const ded = join(base, 'ded'); mkdirSync(ded);
  const holder = join(base, 'holder'); mkdirSync(join(holder, 'x', 'other', '.claude', 'agent'), { recursive: true }); writeFileSync(join(holder, 'x', 'other', '.claude', 'agent', 'identity.json'), '{}');
  const inside = join(holder, 'x', 'other', 'sub'); mkdirSync(inside);
  const cli = join(dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'a2a-worker.mjs');
  const run = (ws) => spawnSync(process.execPath, [cli, 'check-workspace', '--project', project, '--workspace', ws], { env: { ...process.env, HOME: home }, encoding: 'utf8' });
  const saved = process.env.HOME; process.env.HOME = home;
  try {
    for (const [ws, want] of [[ded, true], ['/', false], [home, false], [project, false], [base, false], [holder, false], [inside, false], ['relative/dir', false], [join(base, 'nope'), false]]) {
      const r = run(ws);
      assert.equal(r.status === 0, want, `${ws}: cli status ${r.status} ${r.stderr}`);
      if (!want) { assert.equal(r.status, 2); assert.ok(r.stderr.trim().length > 0, 'the rule text is on stderr'); }
      if (existsSync(ws) && ws.startsWith('/')) assert.equal(workspaceRuleViolation(ws, project) === '', want, `${ws}: library verdict`);
    }
    writeFileSync(join(project, '.claude', 'agent', 'a2a-wake.json'), JSON.stringify({ harness: 'claude', workspace: inside }));
    assert.ok(!loadWakeConfig(project).ok, 'config validation refuses what the CLI refuses');
    writeFileSync(join(project, '.claude', 'agent', 'a2a-wake.json'), JSON.stringify({ harness: 'claude', workspace: ded }));
    assert.ok(!loadWakeConfig(project).errors.some((e) => /workspace rule/.test(e)), 'and allows what the CLI allows');
  } finally { if (saved === undefined) delete process.env.HOME; else process.env.HOME = saved; rmSync(base, { recursive: true, force: true }); }
});

console.log('\n-- round 15: a stopped worker never sends after an async guard --');
await t('stop() while the (passing) guard is pending: transport never invoked, record stays pending', async () => {
  const P = mkProject(); P.ctl({});
  const oid = 'cd'.repeat(16); const tid = 'c'.repeat(64); const mid = 'd'.repeat(64);
  P.ib.outboxPut({ id: oid, kind: 'thread-msg', to: PEER, convId: tid, msgId: mid, body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: mid, text: 'hello peer' }) });
  const lc = loadWakeConfig(P.project); const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} }); await w.start();
  let release; const gate = new Promise((r) => { release = r; });
  w.sifVerdict = async () => { await gate; return { allow: true, reason: 'pass' }; };
  let sends = 0; const origSend = w.send.bind(w); w.send = (o) => { sends++; return origSend(o); };
  const pumping = w.pump(); await sleep(100);
  w.stop(); release(); await pumping; await sleep(50);
  assert.equal(sends, 0, 'a stopped worker must never send'); assert.equal(P.sent().length, 0);
  const r = P.ib.outboxList((o) => o.id === oid)[0]; assert.equal(r.state, 'pending', 'record untouched'); assert.ok(!r.claimToken);
});

console.log('\n-- round 26: a hold that did not apply is not acted on --');
await t('pump: a hold that came back unchanged (a live sender owns the record) stamps no inbox review and leaves the record alone', async () => {
  const P = mkProject(); P.ctl({});
  const oid = 'ef'.repeat(16); const mid = 'e'.repeat(64);
  P.ib.outboxPut({ id: oid, kind: 'reply', to: PEER, convId: 'conv', msgId: mid, body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: mid, text: 'hello peer' }) });
  const lc = loadWakeConfig(P.project); const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} }); await w.start();
  const stale = P.ib.outboxGet(oid);                                  // what the pump observed: pending
  const live = claimOutbox(P.ib, oid, { states: ['pending'] });      // then a live sender claimed it
  assert.ok(live);
  w.sifVerdict = async () => ({ allow: false, reason: 'quarantine' });
  w.obGet = () => stale;                                             // the pump's re-reads still see the stale snapshot
  const stages = []; const origStage = w.ib.stage.bind(w.ib); w.ib.stage = (...a) => { stages.push(a[1]); return origStage(...a); };
  await w._pumpRecords([stale], () => true, new Set());
  assert.ok(!stages.includes('review'), `no sticky review stamp (${stages.join(',')})`);
  const r = P.ib.outboxGet(oid); assert.equal(r.state, 'sending'); assert.equal(r.claimToken, live.claimToken);
});

console.log('\n-- review round 5: binding re-check after dispatch persistence, unowned sessions, malformed replaced marker --');
{
  const BID = 'c'.repeat(64);
  const bindFile = (P) => join(P.project, '.claude/agent/binding.json');
  const setBinding = (P, o) => writeFileSync(bindFile(P), JSON.stringify({ id: BID, state: 'active', epoch: 1, native_ref: 'native-A', adapter: 'claude-headless', ...o }));
  await t('R5-A: a revoke that lands INSIDE the dispatch persistence (record-lock wait) never reaches the harness; the record returns to queued WITHOUT counting a dispatch attempt', async () => {
    const P = mkProject(); P.ctl({}); setBinding(P, {}); const id = queue(P, 1, env('ra1', 'hi'));
    const lc = loadWakeConfig(P.project); const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} }); await w.start();
    const orig = w.ib.update.bind(w.ib); let revoked = false;
    w.ib.update = (rid, fn, o) => { const r = orig(rid, fn, o); if (!revoked && r && r.attempts && r.attempts.dispatch === 1 && r.execSession) { revoked = true; setBinding(P, { state: 'revoked', epoch: 2 }); } return r; };   // revoke inside the wait
    await w.drain(); w.ib.update = orig;
    assert.ok(revoked, 'the revoke was injected inside the dispatch update'); assert.equal(P.invokes(), 0, 'the harness never saw the message');
    const r = P.ib.get(id); assert.equal(r.state, 'queued'); assert.equal(r.attempts.dispatch || 0, 0, 'a refused dispatch is not an attempt'); assert.ok(!r.execSession && !r.claim && !r.stages.dispatched, 'rolled back to its prior pending state');
    setBinding(P, { state: 'active', epoch: 3 }); P.ib.update(id, (x) => { delete x.nextAttemptAt; return x; });
    await w.drain(); await w.pump(); w.stop();
    assert.equal(P.invokes(), 1, 'dispatched exactly once after the binding is active again'); assert.equal(P.ib.get(id).attempts.dispatch, 1);
  });
  await t('R6-a: a revoke that lands in the processing-receipt persistence (emit + status write) never reaches the harness; attempt not counted', async () => {
    const P = mkProject(); P.ctl({}); setBinding(P, {}); const id = queue(P, 1, env('r6a', 'hi'));
    const w = new Worker({ project: P.project, cfg: loadWakeConfig(P.project).cfg, log: () => {} }); await w.start();
    const orig = w.emit.bind(w); let revoked = false; w.emit = (...a) => { const r = orig(...a); if (a[1] === 'receipt' && a[2] === 'processing') { revoked = true; setBinding(P, { state: 'revoked', epoch: 2 }); } return r; };
    await w.drain(); w.emit = orig; assert.ok(revoked, 'revoke injected after the receipt persisted'); assert.equal(P.invokes(), 0, 'the harness never saw the message');
    const r = P.ib.get(id); assert.equal(r.state, 'queued'); assert.equal(r.attempts.dispatch || 0, 0); w.stop();
  });
  for (const harness of ['claude', 'codex']) {
    await t(`R6-1 (${harness}): a revoke landing INSIDE runTurn before the irreversible call is stopped by the adapter's own guard(): not sent, rolled back, attempt not counted`, async () => {
      const P = mkProject({ harness }); P.ctl({}); setBinding(P, {}); const id = queue(P, 1, env('r61', 'hi'));
      const w = new Worker({ project: P.project, cfg: loadWakeConfig(P.project).cfg, log: () => {} }); await w.start();
      const real = w.adapter.runTurn.bind(w.adapter); let entered = false;
      w.adapter.runTurn = (a) => { entered = true; setBinding(P, { state: 'revoked', epoch: 2 }); return real(a); };   // the worker's own pre-checks all passed; the revoke lands now
      await w.drain(); w.adapter.runTurn = real;
      assert.ok(entered, 'runTurn was entered (the worker pre-checks were already past)'); assert.equal(P.invokes(), 0, 'nothing reached the harness');
      const r = P.ib.get(id); assert.equal(r.state, 'queued'); assert.equal(r.attempts.dispatch || 0, 0, 'no attempt counted'); assert.ok(r.events.some((e) => /binding_held_at_harness/.test(e.reason || '')), 'rolled back by the adapter-held path');
      setBinding(P, { state: 'active', epoch: 3 }); P.ib.update(id, (x) => { delete x.nextAttemptAt; return x; }); await w.drain(); await w.pump(); w.stop();
      assert.equal(P.invokes(), 1, 'runs exactly once after the binding is active again');
    });
  }
  await t('R6-1: a holder whose claim was taken over while it was between its checks and the harness call sends nothing', async () => {
    const P = mkProject(); P.ctl({}); setBinding(P, {}); const id = queue(P, 1, env('r61c', 'hi'));
    const w = new Worker({ project: P.project, cfg: loadWakeConfig(P.project).cfg, log: () => {} }); await w.start();
    const real = w.adapter.runTurn.bind(w.adapter); w.adapter.runTurn = (a) => { P.ib.update(id, (x) => { x.claim = { ...(x.claim || {}), token: 'someone-else' }; return x; }); return real(a); };
    await w.drain(); w.adapter.runTurn = real; assert.equal(P.invokes(), 0, 'the stale holder did not start the turn'); w.stop();
  });
  await t('R11-3: the worker treats `held` + ambiguous:true (delivery already published) as UNRESOLVED: no rollback, no budget restore, reconcile first (unverifiable => ambiguous; proven absent => requeue with the budget restored)', async () => {
    const P = mkProject(); P.ctl({}); setBinding(P, {}); const id = queue(P, 1, env('r113', 'hi'));
    const w = new Worker({ project: P.project, cfg: loadWakeConfig(P.project).cfg, log: () => {} }); await w.start();
    let reconciled = 0; w.adapter.runTurn = async () => ({ status: 'held', ambiguous: true, error: 'late' }); w.adapter.reconcile = async () => { reconciled++; return { found: false, verified: false }; };
    await w.drain(); const r = P.ib.get(id); assert.ok(reconciled >= 1, 'reconcile ran first'); assert.equal(r.state, 'ambiguous', `state ${r.state}`); assert.equal(r.attempts.dispatch, 1, 'the dispatch attempt is NOT restored while the outcome is unproven'); w.stop();
    const P2 = mkProject(); P2.ctl({}); setBinding(P2, {}); const id2 = queue(P2, 1, env('r113b', 'hi'));
    const w2 = new Worker({ project: P2.project, cfg: loadWakeConfig(P2.project).cfg, log: () => {} }); await w2.start();
    w2.adapter.runTurn = async () => ({ status: 'held', ambiguous: true, error: 'late' }); w2.adapter.reconcile = async () => ({ found: false, verified: true });
    await w2.drain(); const r2 = P2.ib.get(id2); assert.equal(r2.state, 'queued'); assert.equal(r2.attempts.dispatch || 0, 0, 'proven absent: now the budget is restored'); w2.stop();
  });
  await t('R5-B: a harness-session record WITHOUT the `bound` stamp is never resumed by an owned binding (fresh session + durable replacement marker); a legacy root still resumes it', async () => {
    const OLD = '33333333-3333-4333-8333-333333333333';
    const P = mkProject(); P.ctl({}); setBinding(P, { native_ref: 'native-B', epoch: 2 }); P.ib.sessionPut('a2a-test', { harness: 'claude', sessionId: OLD, created: true });   // A's conversation, never stamped
    const id = queue(P, 1, env('rb1', 'hi')); P.ib.stage(id, 'leased'); P.ib.stage(id, 'dispatched');   // an orphan with no execSession
    const lc = loadWakeConfig(P.project); const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} }); let captured = null; w.recover = async function () { captured = this.replacedMark; return false; };
    await w.start(); w.stop();
    const cur = P.ib.sessionGet('a2a-test'); assert.notEqual(cur.sessionId, OLD, 'A\'s conversation is not resumed'); assert.equal(cur.bound.native_ref, 'native-B'); assert.equal(captured && captured.reason, 'harness_session_unbound_unknown'); assert.ok(cur.replaced, 'marker durable in the same write');
    const L = mkProject(); L.ctl({}); L.ib.sessionPut('a2a-test', { harness: 'claude', sessionId: OLD, created: true });   // legacy root: no binding.json
    const wl = new Worker({ project: L.project, cfg: loadWakeConfig(L.project).cfg, log: () => {} }); await wl.start(); wl.stop();
    assert.equal(L.ib.sessionGet('a2a-test').sessionId, OLD, 'legacy root: resumed as before');
    const M = mkProject(); M.ctl({}); setBinding(M, { native_ref: 'native-B', epoch: 2 }); M.ib.sessionPut('a2a-test', { harness: 'claude', sessionId: OLD, created: true, bound: 'garbage' });
    const wm = new Worker({ project: M.project, cfg: loadWakeConfig(M.project).cfg, log: () => {} }); await wm.start(); wm.stop(); assert.notEqual(M.ib.sessionGet('a2a-test').sessionId, OLD, 'a malformed bound stamp is not an ownership proof');
  });
  await t('R5-F: ANY `replaced` value (even malformed) is an outstanding marker: never stripped silently', async () => {
    for (const bad of ['garbage', 7, [], null, { at: 5 }]) {
      const P = mkProject(); P.ctl({}); setBinding(P, {}); P.ib.sessionPut('a2a-test', { harness: 'claude', sessionId: '44444444-4444-4444-8444-444444444444', created: true, bound: { id: BID, native_ref: 'native-A' }, replaced: bad });
      const w = new Worker({ project: P.project, cfg: loadWakeConfig(P.project).cfg, log: () => {} }); let captured; w.recover = async function () { captured = this.replacedMark; return false; };
      await w.start(); w.stop();
      assert.ok(captured && typeof captured === 'object', `marker kept for ${JSON.stringify(bad)}`); assert.ok(P.ib.sessionGet('a2a-test').replaced, 'and re-stamped durably');
    }
  });
}

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
