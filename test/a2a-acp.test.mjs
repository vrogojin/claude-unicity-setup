// a2a-acp.test.mjs — hermetic tests for the generic ACP adapter (lib/a2a-adapters/acp.mjs) against a protocol-shaped fake agent
// (test/lib/fake-acp.mjs), plus end-to-end through the real Worker. The fake proves failure-mode handling only; it says nothing
// about real agents or models (live gates are separate, see docs/a2a-harnesses.md).
//
// Run:  node test/a2a-acp.test.mjs
import { realpathSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir, hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { AcpAdapter, validateConfig, PROFILES, resolveProfile } from '../lib/a2a-adapters/acp.mjs';
import { groupAlive } from '../lib/a2a-adapters/proc.mjs';
import { markerFor } from '../lib/a2a-adapters/prompt.mjs';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { Worker, loadWakeConfig } from '../lib/a2a-worker.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const FAKE = join(HERE, 'lib/fake-acp.mjs');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-acp-')));
const adapters = [];
process.on('exit', () => { for (const a of adapters) { try { a.close(10); } catch {} } try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const sha = (s) => createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => n.toString(16).padStart(64, '0');
const PEER = 'a'.repeat(64); const SELF = 'b'.repeat(64);
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.message).split('\n').slice(0, 4).join('\n        ')}`); } }

let seq = 0;
function mk(extra = {}) {
  const base = join(TMP, `a${++seq}`); const ws = join(base, 'ws'); mkdirSync(ws, { recursive: true });
  const envSet = { FAKE_LOG: join(base, 'fake.log'), FAKE_CTL: join(base, 'ctl.json'), FAKE_STORE: join(base, 'store') };
  const cfg = { profile: 'generic', bin: FAKE, args: [], envSet, env: ['KEEP_ME'], cancelGraceMs: 300, ...extra };
  const a = new AcpAdapter(cfg, ws); adapters.push(a);
  const ctl = (o) => writeFileSync(envSet.FAKE_CTL, JSON.stringify(o));
  const log = () => (existsSync(envSet.FAKE_LOG) ? readFileSync(envSet.FAKE_LOG, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  ctl({});
  return { a, ws, ctl, log, cfg, base, again: () => { const b = new AcpAdapter(cfg, ws); adapters.push(b); return b; } };
}
const turn = (a, session, prompt, o = {}) => a.runTurn({ prompt, msgId: o.msgId || 'm'.repeat(64), session, timeoutMs: o.timeoutMs || 5000, onStarted: o.onStarted, onSpawn: o.onSpawn });

console.log('==============================================================');
console.log(' ACP ADAPTER (hermetic, fake ACP agent)');
console.log('==============================================================');

console.log('\n── configuration is data and refuses approve-everything ──');
await t('every shipped profile validates once a binary is the only thing that could differ', () => {
  for (const [n, p] of Object.entries(PROFILES)) { if (n === 'generic') continue; assert.deepEqual(validateConfig({ profile: n }), [], n); assert.ok(p.bin && p.args.length, n); }
});
await t('unknown profile, generic without bin/args, string args are refused', () => {
  assert.match(validateConfig({ profile: 'nope' }).join(), /unknown/);
  assert.match(validateConfig({ profile: 'generic' }).join(), /acp.bin is required/);
  assert.match(validateConfig({ profile: 'generic', bin: 'x', args: 'acp --yolo' }).join(), /array of strings/);
});
await t('approve-all switches are refused (--yolo, -y, --auto, --always-approve, --approval-mode yolo, --auto-approve true; profile-specific too)', () => {
  for (const args of [['--yolo'], ['-y'], ['--auto'], ['--always-approve'], ['--approval-mode', 'yolo'], ['--approval-mode=yolo'], ['--auto-approve', 'true'], ['--auto-approve'], ['--dangerously-skip-permissions']]) assert.match(validateConfig({ profile: 'generic', bin: 'x', args }).join(), /refused/, JSON.stringify(args));
  assert.deepEqual(validateConfig({ profile: 'generic', bin: 'x', args: ['--auto-approve', 'false'] }), []);   // cline's safe spelling
  assert.match(validateConfig({ profile: 'gemini', args: ['--acp', '--experimental-acp'] }).join(), /refused/);
  assert.match(validateConfig({ profile: 'opencode', autoApprove: true }).join(), /refused/);
});
await t('env must be NAMES; envSet constants only; bad names refused', () => {
  assert.match(validateConfig({ profile: 'opencode', env: ['A=B'] }).join(), /NAMES/);
  assert.match(validateConfig({ profile: 'opencode', envSet: { 'a b': 'x' } }).join(), /envSet/);
  assert.deepEqual(validateConfig({ profile: 'opencode', env: ['OPENAI_API_KEY'], envSet: { GOOSE_MODE: 'approve' } }), []);
});

await t('wrapper / launcher bypasses are refused: env, sh -c, xargs, nohup, node -e, npx -c, relative bin; codex/claude approve-all spellings', () => {
  for (const [bin, args] of [['env', ['opencode', 'acp']], ['/usr/bin/env', ['opencode', 'acp']], ['/bin/SH', ['-c', 'opencode acp']], ['xargs', ['opencode']], ['nohup', ['opencode', 'acp']], ['node', ['-e', 'x']], ['python3', ['-c', 'x']], ['npx', ['-c', 'opencode acp']], ['sudo', ['opencode']]])
    assert.match(validateConfig({ profile: 'generic', bin, args }).join(), /launcher|inline/, `${bin} ${args.join(' ')}`);
  assert.match(validateConfig({ profile: 'generic', bin: 'bin/agent', args: ['acp'] }).join(), /relative path/);
  for (const args of [['-c', 'approval_policy=never'], ['--permission-mode', 'bypassPermissions'], ['--ask-for-approval', 'never'], ['--sandbox', 'danger-full-access'], ['--full-auto']]) assert.match(validateConfig({ profile: 'generic', bin: 'x', args }).join(), /refused/, JSON.stringify(args));
  assert.deepEqual(validateConfig({ profile: 'generic', bin: 'npx', args: ['-y-not', 'opencode-ai', 'acp'] }).filter((e) => /launcher|inline/.test(e)), []);
  assert.match(validateConfig({ profile: 'goose', envSet: { GOOSE_MODE: 'auto' } }).join(), /GOOSE_MODE/);
  assert.equal(PROFILES.gemini.reconcile, 'none'); assert.equal(PROFILES.cline.reconcile, 'none');   // only loadSession verified, not replay completeness
});

console.log('\n── ready / provision / session binding ──');
await t('ready: an executable inside the workspace, a symlink to a shell, or an approve-all env value is refused', () => {
  const m = mk(); const inWs = join(m.ws, 'agent'); cpSync(FAKE, inWs); execFileSync('chmod', ['+x', inWs]);
  assert.match(new AcpAdapter({ ...m.cfg, bin: inWs }, m.ws).ready().reason, /inside the workspace/);
  const ln = join(m.base, 'innocent-agent'); execFileSync('ln', ['-s', '/bin/sh', ln]);
  assert.match(mk({ bin: ln }).a.ready().reason, /launcher/);
  process.env.GOOSE_MODE = 'auto'; try { assert.match(mk({ env: ['GOOSE_MODE'] }).a.ready().reason, /GOOSE_MODE/); } finally { delete process.env.GOOSE_MODE; }
});
await t('initialize: an agent answering a different protocolVersion is refused (no session created)', async () => {
  const m = mk(); m.ctl({ mode: 'badproto' }); await assert.rejects(m.a.provision(null), /protocolVersion/);
  assert.equal(m.log().filter((e) => e.ev === 'session/new').length, 0);
});
await t('ready: version gate (pinned mismatch refused), missing binary refused, workspace required', () => {
  const m = mk();
  const r = m.a.ready(); assert.equal(r.ok, true); assert.equal(r.version, '1.2.3');
  assert.equal(mk({ pinnedVersion: '9.9.9' }).a.ready().ok, false);
  assert.equal(mk({ pinnedVersion: '1.2.3' }).a.ready().ok, true);
  assert.equal(mk({ bin: '/nonexistent/acp-agent' }).a.ready().ok, false);
  assert.equal(new AcpAdapter({ profile: 'generic', bin: FAKE, args: [] }, join(TMP, 'nope')).ready().ok, false);
});
process.env.KEEP_ME = 'yes'; process.env.LEAK_SECRET = 'nope';
const m1 = mk();
let sess;
await t('provision creates ONE session; the persisted id is returned unchanged afterwards (no second session/new)', async () => {
  sess = await m1.a.provision(null); assert.match(sess.sessionId, /^ses_/); assert.equal(sess.harness, 'acp');
  assert.equal((await m1.a.provision(sess)).sessionId, sess.sessionId);
  assert.equal(m1.log().filter((e) => e.ev === 'session/new').length, 1);
});
await t('client advertises NO fs and NO terminal capability; protocol version 1', () => {
  const init = m1.log().find((e) => e.ev === 'initialize'); assert.deepEqual(init.caps, { fs: { readTextFile: false, writeTextFile: false }, terminal: false });
});
await t('turn: answer from agent_message_chunks only, prompt only in the JSON-RPC frame (never argv), allowlisted env', async () => {
  const spawned = []; let started = null;
  const r = await turn(m1.a, sess, 'hello CHALLENGE:abc $(touch /tmp/x); `id`', { onSpawn: (p) => spawned.push({ ...p, at: Date.now() }), onStarted: (h) => { started = h; } });
  assert.equal(r.status, 'completed'); assert.equal(r.text, `ANSWER-${sha('abc').slice(0, 8)}`);
  assert.equal(started.threadId, sess.sessionId); assert.ok(r.startedAt);
  assert.equal(spawned.length, 1); assert.ok(Number.isInteger(spawned[0].pid) && spawned[0].host === hostname());
  const pr = m1.log().find((e) => e.ev === 'session/prompt'); assert.ok(spawned[0].at <= pr.t + 5, 'pid recorded before the prompt reached the agent');
  assert.ok(m1.log().every((e) => !JSON.stringify(e.argv).includes('CHALLENGE')));
  const init = m1.log().find((e) => e.ev === 'initialize'); assert.ok(init.env.includes('KEEP_ME') && init.env.includes('A2A_WORKER') && !init.env.some((k) => k.startsWith('LEAK_')));
});
await t('a restarted worker (new adapter, same persisted session) uses session/load, never session/new', async () => {
  const b = m1.again(); const r = await turn(b, sess, 'again');
  assert.equal(r.status, 'completed'); const ev = m1.log().map((e) => e.ev);
  assert.equal(ev.filter((e) => e === 'session/new').length, 1); assert.ok(ev.includes('session/load'));
});
await t('a persisted session the agent does not know is an ERROR: failed, no replacement session created', async () => {
  const b = m1.again(); const r = await turn(b, { ...sess, sessionId: 'ses_gone' }, 'x');
  assert.equal(r.status, 'failed'); assert.equal(r.startedAt, null); assert.equal(m1.log().filter((e) => e.ev === 'session/new').length, 1);
});
await t('agent without loadSession cannot be used (resume impossible) and an auth failure surfaces without a session', async () => {
  const a = mk(); a.ctl({ mode: 'noload' }); await assert.rejects(a.a.provision(null), /loadSession/);
  const b = mk(); b.ctl({ mode: 'auth' }); await assert.rejects(b.a.provision(null), /API key/);
});

console.log('\n── busy / permissions / server requests ──');
await t('a second prompt while one is pending is busy (never queued inside the agent)', async () => {
  const m = mk(); const s = await m.a.provision(null); m.ctl({ delayMs: 400 });
  const p1 = turn(m.a, s, 'one'); await sleep(100);
  const r2 = await turn(m.a, s, 'two'); assert.equal(r2.status, 'busy');
  assert.equal((await p1).status, 'completed'); assert.equal(m.log().filter((e) => e.ev === 'session/prompt').length, 1);
});
await t('permission request is DECLINED (cancelled, never an allow option) and the turn ends needs_approval', async () => {
  const m = mk(); const s = await m.a.provision(null); m.ctl({ mode: 'permission' });
  const r = await turn(m.a, s, 'run it');
  assert.equal(r.status, 'needs_approval'); assert.match(r.error, /touch/); assert.equal(r.approvals.length, 1); assert.ok(r.startedAt, 'a permission request means the agent was acting: started');
  const resp = m.log().find((e) => e.ev === 'permission-response'); assert.deepEqual(resp.outcome, { outcome: 'cancelled' });
  assert.ok(!m.log().some((e) => e.ev === 'PERMISSION-GRANTED'));
});
await t('two overlapping runTurn calls on a fresh adapter: one session/load, one prompt, the other busy', async () => {
  const m = mk(); const s = await m.a.provision(null); const b = m.again(); m.ctl({ delayMs: 200 });
  const [r1, r2] = await Promise.all([turn(b, s, 'one'), turn(b, s, 'two')]);
  assert.deepEqual([r1.status, r2.status].sort(), ['busy', 'completed']);
  assert.equal(m.log().filter((e) => e.ev === 'session/load').length, 1); assert.equal(m.log().filter((e) => e.ev === 'session/prompt').length, 1);
});
await t('permission request then a JSON-RPC error: started (ambiguous path), NOT a retryable pre-start failure', async () => {
  const m = mk(); const s = await m.a.provision(null); m.ctl({ mode: 'perm_then_error' }); const r = await turn(m.a, s, 'x');
  assert.ok(r.startedAt); assert.notEqual(r.status, 'spawn_failed');
});
await t('a multi-byte character split across stdout chunks is decoded intact', async () => {
  const m = mk(); const s = await m.a.provision(null); m.ctl({ mode: 'utf8split' }); const r = await turn(m.a, s, 'x');
  assert.equal(r.status, 'completed'); assert.equal(r.text, 'h\u00e9llo \u20ac\u{1F600}');
});
await t('fs/terminal requests from the agent get a method-not-found error', async () => {
  const m = mk(); const s = await m.a.provision(null); m.ctl({ mode: 'fs_probe' });
  assert.equal((await turn(m.a, s, 'x')).status, 'completed'); assert.equal(m.log().find((e) => e.ev === 'fs-response').error, -32601);
});

console.log('\n── timeout / cancel / crash / hostile output ──');
await t('timeout: session/cancel sent; an agent that ignores it is killed (whole group) and respawned for the next turn', async () => {
  const m = mk(); const s = await m.a.provision(null); m.ctl({ mode: 'hang' });
  const pid = m.a.srv.pid; const r = await turn(m.a, s, 'x', { timeoutMs: 300 });
  assert.equal(r.status, 'timeout'); assert.ok(m.log().some((e) => e.ev === 'cancel-seen'));
  await sleep(100); assert.equal(groupAlive(pid), false);
  m.ctl({}); const r2 = await turn(m.a, s, 'next'); assert.equal(r2.status, 'completed'); assert.notEqual(m.a.srv.pid, pid);
});
await t('timeout with an agent that honours cancel: result timeout, agent kept alive', async () => {
  const m = mk(); const s = await m.a.provision(null); m.ctl({ mode: 'cancel_ok' });
  const pid = m.a.srv.pid; const r = await turn(m.a, s, 'x', { timeoutMs: 200, });
  assert.equal(r.status, 'timeout'); assert.equal(groupAlive(pid), true); assert.equal(m.a.srv.pid, pid);
});
await t('crash before any update / after an update after the prompt left → crashed (ambiguous, never retried)', async () => {
  for (const mode of ['crash_before_update', 'crash_after_update']) {
    const m = mk(); const s = await m.a.provision(null); m.ctl({ mode }); const r = await turn(m.a, s, 'x');
    assert.equal(r.status, 'crashed', mode); assert.ok(r.startedAt, mode);
  }
});
await t('a definite JSON-RPC rejection before any output is a retryable failed (not started)', async () => {
  const m = mk(); const s = await m.a.provision(null); m.ctl({ mode: 'rpc_error' }); const r = await turn(m.a, s, 'x');
  assert.equal(r.status, 'failed'); assert.equal(r.startedAt, null);
});
await t('malformed / non-object / unmatched lines are skipped, the turn still completes', async () => {
  const m = mk(); const s = await m.a.provision(null); m.ctl({ mode: 'garbage' }); const r = await turn(m.a, s, 'x');
  assert.equal(r.status, 'completed'); assert.ok(m.a.srv.malformed >= 3);
});
await t('huge answer is capped: failed with cancel, nothing oversized returned', async () => {
  const m = mk({ maxAnswerBytes: 100000 }); const s = await m.a.provision(null); m.ctl({ mode: 'huge' }); const r = await turn(m.a, s, 'x');
  assert.equal(r.status, 'failed'); assert.match(r.error, /exceeds/); assert.equal(r.text, '');
  for (let i = 0; i < 40 && !m.log().some((e) => e.ev === 'cancel-seen'); i++) await sleep(25);   // the cancel may be read after the agent already answered
  assert.ok(m.log().some((e) => e.ev === 'cancel-seen'));
});
await t('an oversized single line kills the agent (crashed), no memory blow-up', async () => {
  const m = mk(); const s = await m.a.provision(null); m.ctl({ mode: 'oversized' }); const pid = m.a.srv.pid; const r = await turn(m.a, s, 'x', { timeoutMs: 8000 });
  assert.equal(r.status, 'crashed'); await sleep(100); assert.equal(groupAlive(pid), false);
});
await t('empty answer and non-end_turn stop reasons are failed', async () => {
  const m = mk(); const s = await m.a.provision(null);
  m.ctl({ mode: 'empty' }); assert.equal((await turn(m.a, s, 'x')).status, 'failed');
  m.ctl({ mode: 'refusal' }); assert.match((await turn(m.a, s, 'x')).error, /refusal/);
});
await t('a failing onSpawn record means the agent never saw the prompt (spawn_failed)', async () => {
  const m = mk(); const s = await m.a.provision(null);
  const r = await turn(m.a, s, 'x', { onSpawn: () => { throw new Error('disk full'); } });
  assert.equal(r.status, 'spawn_failed'); assert.equal(m.log().filter((e) => e.ev === 'session/prompt').length, 0);
});
await t('close() ends the agent process group', async () => {
  const m = mk(); await m.a.provision(null); const pid = m.a.srv.pid; m.a.close(); await sleep(100); assert.equal(groupAlive(pid), false);
});

console.log('\n── reconcile (read-only) ──');
const deadPid = await new Promise((res) => { const c = spawn(process.execPath, ['-e', '0'], { detached: true, stdio: 'ignore' }); c.on('close', () => res(c.pid)); });
const liveChild = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' }); process.on('exit', () => { try { process.kill(-liveChild.pid, 'SIGKILL'); } catch {} });
const deadProc = { pid: deadPid, host: hostname() };
await t('neverSpawned (no pid record) is proof the agent never saw it; profile without replay is otherwise ambiguous', async () => {
  const m = mk(); const s = await m.a.provision(null);
  assert.deepEqual(await m.a.reconcile({ marker: 'x', session: s, neverSpawned: true }), { found: false, verified: true });
  const r = await m.a.reconcile({ marker: 'x', session: s, proc: deadProc }); assert.equal(r.verified, false);
});
await t('replay profile: marker seen (with or without agent text after it) + old process dead → SEEN, never "completed" (replay has no stopReason; text may be truncated)', async () => {
  const m = mk({ reconcile: 'replay' }); const s = await m.a.provision(null); const id = 'c'.repeat(64);
  await turn(m.a, s, `${markerFor(id)} CHALLENGE:rr`, { msgId: id }); await turn(m.a, s, 'later one'); m.a.close();
  const b = m.again(); const r = await b.reconcile({ marker: markerFor(id), session: s, proc: deadProc });
  assert.equal(r.found, true); assert.equal(r.completed, false); assert.equal(r.text, undefined);
  const st = JSON.parse(readFileSync(join(m.base, 'store/sessions.json'), 'utf-8')); st[s.sessionId].segs.push({ role: 'user', text: `${markerFor('d'.repeat(64))} unanswered` }); writeFileSync(join(m.base, 'store/sessions.json'), JSON.stringify(st));
  const r2 = await m.again().reconcile({ marker: markerFor('d'.repeat(64)), session: s, proc: deadProc }); assert.deepEqual([r2.found, r2.completed], [true, false]);
});
await t('replay profile: marker absent from a non-empty history + old process dead → proven never seen; empty replay or live old process → unprovable', async () => {
  const m = mk({ reconcile: 'replay' }); const s = await m.a.provision(null); await turn(m.a, s, 'one'); m.a.close();
  assert.deepEqual(await m.again().reconcile({ marker: markerFor('e'.repeat(64)), session: s, proc: deadProc }), { found: false, verified: true });
  assert.equal((await m.again().reconcile({ marker: markerFor('e'.repeat(64)), session: s, proc: { pid: liveChild.pid, host: hostname() } })).verified, false);
  m.ctl({ mode: 'noreplay' }); assert.equal((await m.again().reconcile({ marker: markerFor('e'.repeat(64)), session: s, proc: deadProc })).verified, false);
});

console.log('\n── end to end through the real Worker ──');
const { execFileSync: efs } = await import('node:child_process');
function mkProject({ acp = {}, ctl0 = {} } = {}) {
  const base = join(TMP, `w${++seq}`); const project = join(base, 'project'); const ws = join(base, 'ws');
  mkdirSync(join(project, '.claude', 'agent'), { recursive: true }); mkdirSync(ws, { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + SELF }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] } }));
  const env = { CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json'), TEAM_SPHERE_HELPER: join(HERE, 'lib/fake-helper.mjs'),
    FAKE_HELPER_LOG: join(base, 'sent.jsonl'), FAKE_HELPER_COUNT: join(base, 'sent.count'), FAKE_HELPER_FAIL_FIRST: '0' };
  Object.assign(process.env, env);
  const reg = (...a) => efs('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: process.env });
  reg('upsert-pending', '--pubkey', PEER, '--name', 'peer-bee', '--intro', 'hi'); reg('authorize', PEER, 'chat');
  const envSet = { FAKE_LOG: join(base, 'fake.log'), FAKE_CTL: join(base, 'ctl.json'), FAKE_STORE: join(base, 'store') };
  writeFileSync(envSet.FAKE_CTL, JSON.stringify(ctl0));
  const cfg = { version: 1, enabled: true, harness: 'acp', workspace: ws, session: 'a2a-test', timeoutSec: 5, sweepSec: 3600, backoffSec: [0.01], replyBackoffMs: 10, maxDispatchAttempts: 2, maxReplyAttempts: 3,
    acp: { profile: 'generic', bin: FAKE, args: [], envSet, cancelGraceMs: 300, ...acp } };
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify(cfg));
  return { base, project, cfg, ib: new Inbox(inboxRootFor(project)), ctl: (o) => writeFileSync(envSet.FAKE_CTL, JSON.stringify(o)),
    log: () => (existsSync(envSet.FAKE_LOG) ? readFileSync(envSet.FAKE_LOG, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    sent: () => (existsSync(env.FAKE_HELPER_LOG) ? readFileSync(env.FAKE_HELPER_LOG, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
}
function queue(P, n, body) {
  const id = hex(n);
  P.ib.put({ id, type: 'dm', from: PEER, to: SELF, body, wrap_created_at: 1 }, { route: 'live' });
  P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, kind: 'a2a.message', skill: '', inReplyTo: '', noReply: false } });
  return id;
}
const env = (id, text) => JSON.stringify({ a2a: 1, kind: 'a2a.message', id, correlationId: `conv-${id}`, receipts: true, text });
async function run(P) {
  const lc = loadWakeConfig(P.project); assert.ok(lc.ok, `config: ${lc.errors}`);
  const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} });
  await w.start(); await w.drain();
  for (let i = 0; i < 60; i++) {
    if (!P.ib.list((r) => r.state === 'queued' && r.verdict?.wake).length && !P.ib.outboxList((o) => ['pending', 'sending'].includes(o.state)).length) break;
    await sleep(60); await w.drain(); await w.pump();
  }
  w.stop(); return w;
}
const state = (P, n) => P.ib.get(hex(n)).state;
{
  const P = mkProject(); queue(P, 1, env('e1', 'CHALLENGE:w1')); await run(P);
  await t('message → replied; reply text is the agent answer; session id persisted; one prompt, one session/new', () => {
    assert.equal(state(P, 1), 'replied'); assert.equal(JSON.parse(P.sent().find((x) => JSON.parse(x.body).kind === 'a2a.reply').body).text, `ANSWER-${sha('w1').slice(0, 8)}`);
    const sess = P.ib.sessionGet('a2a-test'); assert.match(sess.sessionId, /^ses_/); assert.equal(sess.harness, 'acp');
    assert.equal(P.log().filter((e) => e.ev === 'session/prompt').length, 1); assert.equal(P.log().filter((e) => e.ev === 'session/new').length, 1);
    const rec = P.ib.get(hex(1)); assert.ok(rec.harnessProc && rec.harnessProc.pid, 'agent pid recorded before dispatch'); assert.equal(rec.harnessThreadId, sess.sessionId);
  });
  queue(P, 2, env('e2', 'again')); await run(P);
  await t('after a worker restart the same session is loaded; still one session/new', () => {
    assert.equal(state(P, 2), 'replied'); assert.equal(P.log().filter((e) => e.ev === 'session/new').length, 1); assert.ok(P.log().some((e) => e.ev === 'session/load'));
  });
}
await t('permission request → needs_approval stage, nothing sent to the peer, never granted', async () => {
  const P = mkProject({ ctl0: { mode: 'permission' } }); queue(P, 1, env('p1', 'do it')); await run(P);
  assert.equal(state(P, 1), 'needs_approval'); assert.equal(P.sent().filter((x) => JSON.parse(x.body).kind === 'a2a.reply').length, 0); assert.ok(!P.log().some((e) => e.ev === 'PERMISSION-GRANTED'));
});
await t('agent crash after the prompt left → ambiguous, the prompt is NOT re-sent', async () => {
  const P = mkProject({ ctl0: { mode: 'crash_after_update' } }); queue(P, 1, env('x1', 'hi')); await run(P);
  assert.equal(state(P, 1), 'ambiguous'); assert.equal(P.log().filter((e) => e.ev === 'session/prompt').length, 1);
});
await t('config: --yolo in acp.args is refused by loadWakeConfig and by `a2a-worker.mjs check-harness`; a valid one passes', () => {
  const P = mkProject({ acp: { args: ['--yolo'] } }); const lc = loadWakeConfig(P.project); assert.equal(lc.ok, false); assert.match(lc.errors.join(), /refused/);
  const bad = spawnSync('node', [join(REPO, 'lib/a2a-worker.mjs'), 'check-harness', '--project', P.project, '--harness', 'acp', '--config', JSON.stringify({ profile: 'opencode', args: ['acp', '--auto'] })], { encoding: 'utf-8' });
  assert.equal(bad.status, 2); assert.match(bad.stderr, /refused/);
  const good = spawnSync('node', [join(REPO, 'lib/a2a-worker.mjs'), 'check-harness', '--project', P.project, '--harness', 'acp', '--config', JSON.stringify({ profile: 'opencode' })], { encoding: 'utf-8' });
  assert.equal(good.status, 0, good.stderr);
});

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
