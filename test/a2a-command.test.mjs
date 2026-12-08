// a2a-command.test.mjs — hermetic tests for the generic stdin→stdout command adapter (lib/a2a-adapters/command.mjs) against tiny
// node scripts (test/lib/fake-cmd.mjs), plus one end-to-end turn through the real Worker.
//
// Run:  node test/a2a-command.test.mjs
import { realpathSync, mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir, hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { CommandAdapter, validateConfig } from '../lib/a2a-adapters/command.mjs';
import { groupAlive } from '../lib/a2a-adapters/proc.mjs';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { Worker, loadWakeConfig } from '../lib/a2a-worker.mjs';
import { legacyShim, validateAdapter, validateStatusResult, submitWithReconcile } from '../lib/a2a-adapter-contract.mjs';
import { markerFor } from '../lib/a2a-adapters/prompt.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const FAKE = join(HERE, 'lib/fake-cmd.mjs');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-cmd-')));
const adapters = [];
process.on('exit', () => { for (const a of adapters) { try { a.close(10); } catch {} } try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const sha = (s) => createHash('sha256').update(s).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => n.toString(16).padStart(64, '0');
const PEER = 'a'.repeat(64); const SELF = 'b'.repeat(64);
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.message).split('\n').slice(0, 4).join('\n        ')}`); } }

let seq = 0;
function mk(mode, extra = {}) {
  const base = join(TMP, `c${++seq}`); const ws = join(base, 'ws'); mkdirSync(ws, { recursive: true });
  const logf = join(base, 'cmd.log');
  const cfg = { argv: [FAKE, '--sid', '{sessionId}'], envSet: { FAKE_CMD_MODE: mode, FAKE_CMD_LOG: logf }, env: ['KEEP_ME'], ...extra };
  const a = new CommandAdapter(cfg, ws); adapters.push(a);
  return { a, ws, base, cfg, log: () => (existsSync(logf) ? readFileSync(logf, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
}
const turn = (a, prompt, o = {}) => a.runTurn({ prompt, msgId: o.msgId || 'f'.repeat(64), session: o.session || a.provision(null), timeoutMs: o.timeoutMs || 5000, onStarted: o.onStarted, onSpawn: o.onSpawn });

console.log('==============================================================');
console.log(' COMMAND ADAPTER (hermetic, fake command)');
console.log('==============================================================');

console.log('\n── configuration ──');
await t('argv must be a non-empty string array; shells/launchers and string commands are refused', () => {
  assert.match(validateConfig({}).join(), /argv/); assert.match(validateConfig({ argv: 'aider --yes' }).join(), /array/); assert.match(validateConfig({ argv: [] }).join(), /argv/);
  for (const sh of ['sh', '/bin/bash', 'zsh', 'env']) assert.match(validateConfig({ argv: [sh, '-c', 'x'] }).join(), /shell\/launcher/, sh);
});
await t('approve-all flags refused (aider --yes, --yolo, --auto-approve true, --dangerously-skip-permissions); read-only spellings pass', () => {
  for (const a of [['--yes'], ['--yes-always'], ['-y'], ['--yolo'], ['--auto-approve', 'true'], ['--dangerously-skip-permissions']]) assert.match(validateConfig({ argv: ['tool', ...a] }).join(), /refused/, a.join(' '));
  assert.deepEqual(validateConfig({ argv: ['aider', '--message-file', '/dev/stdin', '--dry-run'] }), []);
  assert.deepEqual(validateConfig({ argv: ['goose', 'run', '-i', '-', '-q', '-n', '{sessionId}', '-r'], answer: 'stdout' }), []);
});
await t('only {sessionId}/{answerFile} placeholders; answer spec validated; env names validated; no auto-approval keys', () => {
  assert.match(validateConfig({ argv: ['x', '{prompt}'] }).join(), /placeholder/);
  assert.match(validateConfig({ argv: ['x'], answer: { jsonPath: 'a;b' } }).join(), /answer/);
  assert.match(validateConfig({ argv: ['x'], env: ['A B'] }).join(), /NAMES/);
  assert.match(validateConfig({ argv: ['x'], autoApprove: true }).join(), /refused/);
  assert.deepEqual(validateConfig({ argv: ['x', '{answerFile}'], answer: { file: true }, okExitCodes: [0, 3] }), []);
});
await t('wrapper bypasses refused: /usr/bin/env, xargs, nohup, sudo, timeout, versioned/uppercase shells, interpreter inline code, npx -c, relative argv[0]', () => {
  for (const argv of [['/usr/bin/env', 'aider', '--yes'], ['xargs', 'aider'], ['nohup', 'aider'], ['sudo', 'aider'], ['timeout', '60', 'aider'], ['/bin/BASH', 'x.sh'], ['bash5', 'x.sh'], ['/usr/bin/python3.12', '-c', 'x'], ['node', '-e', 'x'], ['perl', '-e', 'x'], ['npx', '-c', 'aider --yes'], ['busybox', 'sh']])
    assert.match(validateConfig({ argv }).join(), /launcher|inline/, argv.join(' '));
  assert.match(validateConfig({ argv: ['./host.sh'] }).join(), /relative path/);
  assert.match(validateConfig({ argv: ['tool', '-c', 'approval_policy=never'] }).join(), /refused/);
  assert.match(validateConfig({ argv: ['tool'], envSet: { GOOSE_MODE: 'auto' } }).join(), /GOOSE_MODE/);
  assert.match(validateConfig({ argv: ['tool'], answerDir: 'rel/dir' }).join(), /answerDir/);
  assert.deepEqual(validateConfig({ argv: ['/usr/bin/python3', '/opt/hosts/langgraph_host.py'] }), []);   // a script FILE is fine
});
await t('ready: argv[0] inside the workspace or a symlink to a shell is refused', () => {
  const m = mk('echo'); const inWs = join(m.ws, 'tool'); cpSync(FAKE, inWs); execFileSync('chmod', ['+x', inWs]);
  assert.match(new CommandAdapter({ ...m.cfg, argv: [inWs] }, m.ws).ready().reason, /inside the workspace/);
  const ln = join(m.base, 'harmless'); execFileSync('ln', ['-s', '/bin/sh', ln]);
  assert.match(new CommandAdapter({ ...m.cfg, argv: [ln, 'x'] }, m.ws).ready().reason, /launcher/);
});
await t('ready: executable present vs missing, workspace required', () => {
  assert.equal(mk('echo').a.ready().ok, true);
  assert.equal(new CommandAdapter({ argv: [join(TMP, 'no-such-cmd')] }, TMP).ready().ok, false);
  assert.equal(new CommandAdapter({ argv: ['definitely-not-on-path-xyz'] }, TMP).ready().ok, false);
  assert.equal(new CommandAdapter({ argv: [FAKE] }, join(TMP, 'nope')).ready().ok, false);
});

console.log('\n── a turn ──');
await t('prompt on stdin only (hostile metacharacters inert, never in argv/env), allowlisted env, session substituted into argv, cwd = workspace', async () => {
  process.env.KEEP_ME = 'yes'; process.env.LEAK_SECRET = 'nope';
  const m = mk('echo'); const sess = m.a.provision(null); const spawned = []; let started = null;
  const r = await turn(m.a, 'hi CHALLENGE:k1 $(touch /tmp/pwned) `id` ; rm -rf / | cat', { session: sess, onSpawn: (p) => spawned.push(p), onStarted: (h) => { started = h; } });
  assert.equal(r.status, 'completed'); assert.equal(r.text, `ANSWER-${sha('k1').slice(0, 8)}`); assert.equal(started.threadId, sess.sessionId);
  const l = m.log()[0]; assert.deepEqual(l.argv, ['--sid', sess.sessionId]); assert.equal(l.stdinHasMeta, true); assert.deepEqual(l.leak, []); assert.equal(l.keep, 'yes'); assert.equal(l.a2a, '1');
  assert.equal(spawned.length, 1); assert.ok(Number.isInteger(spawned[0].pid) && spawned[0].host === hostname());
  assert.ok(!existsSync('/tmp/pwned'));
});
await t('answer: dotted JSON path out of noisy stdout; missing path → failed', async () => {
  const m = mk('json', { answer: { jsonPath: 'nested.text' } }); assert.equal((await turn(m.a, 'CHALLENGE:j')).text, `ANSWER-${sha('j').slice(0, 8)}`);
  const n = mk('json', { answer: { jsonPath: 'nested.nope' } }); assert.equal((await turn(n.a, 'x')).status, 'failed');
});
await t('exit codes: non-zero = failed (started, not retried); okExitCodes widens; empty output = failed; spawn error = spawn_failed (not started)', async () => {
  const a = await turn(mk('exit3').a, 'x'); assert.equal(a.status, 'failed'); assert.ok(a.startedAt);
  assert.equal((await turn(mk('exit3ok', { okExitCodes: [0, 3] }).a, 'x')).status, 'completed');
  assert.equal((await turn(mk('empty').a, 'x')).status, 'failed');
  const bad = new CommandAdapter({ argv: [join(TMP, 'ghost')] }, TMP); adapters.push(bad); const r = await bad.runTurn({ prompt: 'x', msgId: 'a', session: bad.provision(null), timeoutMs: 2000 });
  assert.equal(r.status, 'spawn_failed'); assert.equal(r.startedAt, null);
});
await t('killed by a signal after the prompt was written → crashed (ambiguous, never re-run)', async () => {
  const r = await turn(mk('partial_crash').a, 'x'); assert.equal(r.status, 'crashed'); assert.ok(r.startedAt);
});
await t('timeout kills the WHOLE process group', async () => {
  const m = mk('hang'); let pid; const r = await turn(m.a, 'x', { timeoutMs: 400, onSpawn: (p) => { pid = p.pid; } });
  assert.equal(r.status, 'timeout'); await sleep(100); assert.equal(groupAlive(pid), false);
});
await t('output cap: runaway stdout is killed, status failed, nothing oversized returned', async () => {
  const m = mk('huge', { maxOutputBytes: 100000 }); let pid; const r = await turn(m.a, 'x', { onSpawn: (p) => { pid = p.pid; } });
  assert.equal(r.status, 'failed'); assert.match(r.error, /exceeds/); assert.equal(r.text, ''); await sleep(100); assert.equal(groupAlive(pid), false);
});
await t('background processes left behind in the group are reaped when the turn ends', async () => {
  const m = mk('grandchild'); let pid; const r = await turn(m.a, 'x', { onSpawn: (p) => { pid = p.pid; } });
  assert.equal(r.status, 'completed'); await sleep(150); assert.equal(groupAlive(pid), false);
});
await t('a failing onSpawn record means the tool never saw the prompt (spawn_failed, child killed)', async () => {
  const m = mk('echo'); const r = await turn(m.a, 'x', { onSpawn: () => { throw new Error('disk full'); } });
  assert.equal(r.status, 'spawn_failed'); await sleep(100); assert.equal(m.log().length, 0);
});
await t('close() ends in-flight process groups', async () => {
  const m = mk('hang'); let pid; const p = turn(m.a, 'x', { timeoutMs: 20000, onSpawn: (x) => { pid = x.pid; } }); await sleep(300); m.a.close(); await sleep(150);
  assert.equal(groupAlive(pid), false); assert.ok(['timeout', 'crashed', 'failed'].includes((await p).status));
});

console.log('\n── answer file (create-once) and reconcile ──');
await t('answer file: tool writes it once (exclusive create), an existing answer is reused and the tool is NOT run again', async () => {
  const m = mk('file', { answer: { file: true }, argv: [FAKE, '{answerFile}'] }); const sess = m.a.provision(null); const id = 'e'.repeat(64);
  const r = await turn(m.a, 'CHALLENGE:af', { session: sess, msgId: id }); assert.equal(r.status, 'completed'); assert.equal(r.text, `ANSWER-${sha('af').slice(0, 8)}`);
  assert.equal(m.log()[0].answerFile, m.log()[0].argv[0]); assert.equal(m.log().length, 1);
  const r2 = await turn(m.a, 'CHALLENGE:other', { session: sess, msgId: id }); assert.equal(r2.text, r.text); assert.equal(m.log().length, 1);
});
await t('answer file is read defensively: a planted symlink is not followed (nothing secret mailed), a symlinked dir is refused, size is capped', async () => {
  const secret = join(TMP, 'identity.json'); writeFileSync(secret, 'SECRET-NSEC');
  const m = mk('link_answer', { answer: { file: true }, argv: [FAKE] }); m.cfg.envSet.FAKE_SECRET = secret;
  const r = await turn(m.a, 'x', { msgId: '7'.repeat(64) }); assert.equal(r.status, 'failed'); assert.ok(!String(r.text).includes('SECRET'));
  assert.ok(!JSON.stringify(m.a.reconcile({ session: m.a.provision(null), msgId: '7'.repeat(64), proc: { pid: 999999, host: hostname() } })).includes('SECRET'));
  const d = mk('file', { answer: { file: true }, argv: [FAKE] }); mkdirSync(join(d.base, 'elsewhere')); execFileSync('ln', ['-s', join(d.base, 'elsewhere'), join(d.ws, '.a2a-answers')]);
  const r2 = await turn(d.a, 'x'); assert.equal(r2.status, 'spawn_failed'); assert.match(r2.error, /symlink/); assert.equal(d.log().length, 0);
  const big = mk('big_answer', { answer: { file: true }, argv: [FAKE], maxOutputBytes: 1000 }); const r3 = await turn(big.a, 'x'); assert.equal(r3.status, 'completed'); assert.equal(r3.text.length, 1000);
});
await t('answer files use the FULL message id (two ids sharing a 32-char prefix never share a create-once answer)', async () => {
  const m = mk('file', { answer: { file: true }, argv: [FAKE] }); const sess = m.a.provision(null);
  const a1 = await turn(m.a, 'CHALLENGE:one', { session: sess, msgId: 'ab'.repeat(16) + '1'.repeat(32) }); const a2 = await turn(m.a, 'CHALLENGE:two', { session: sess, msgId: 'ab'.repeat(16) + '2'.repeat(32) });
  assert.notEqual(a1.text, a2.text); assert.equal(m.log().length, 2);
});
await t('timeout: SIGTERM first, then SIGKILL after killGraceMs for a child that ignores TERM; whole group gone', async () => {
  const m = mk('term_ignore', { killGraceMs: 300 }); let pid; const t0 = Date.now(); const r = await turn(m.a, 'x', { timeoutMs: 300, onSpawn: (p) => { pid = p.pid; } });
  assert.equal(r.status, 'timeout'); assert.ok(Date.now() - t0 >= 550, 'waited the grace'); await sleep(100); assert.equal(groupAlive(pid), false);
});
await t('a multi-byte character split across stdout chunks is decoded intact', async () => {
  const r = await turn(mk('utf8').a, 'CHALLENGE:u8'); assert.equal(r.status, 'completed'); assert.equal(r.text, `ANSWER-${sha('u8').slice(0, 8)} \u00e9\u20ac\u{1F600}`);
});
const deadPid = await new Promise((res) => { const c = spawn(process.execPath, ['-e', '0'], { detached: true, stdio: 'ignore' }); c.on('close', () => res(c.pid)); });
const liveChild = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' }); process.on('exit', () => { try { process.kill(-liveChild.pid, 'SIGKILL'); } catch {} });
await t('reconcile: neverSpawned proven; dead pid + answer file recovers; everything else is ambiguous', async () => {
  const m = mk('file', { answer: { file: true }, argv: [FAKE, '{answerFile}'] }); const sess = m.a.provision(null); const id = '1'.repeat(64);
  assert.deepEqual(m.a.reconcile({ session: sess, msgId: id, neverSpawned: true }), { found: false, verified: true });
  assert.equal(m.a.reconcile({ session: sess, msgId: id, proc: { pid: deadPid, host: hostname() } }).verified, false);
  await turn(m.a, 'CHALLENGE:rc', { session: sess, msgId: id });
  const r = m.a.reconcile({ session: sess, msgId: id, proc: { pid: deadPid, host: hostname() } }); assert.equal(r.completed, true); assert.equal(r.text, `ANSWER-${sha('rc').slice(0, 8)}`);
  assert.equal(m.a.reconcile({ session: sess, msgId: id, proc: { pid: liveChild.pid, host: hostname() } }).verified, false);
  const s = mk('echo'); assert.equal(s.a.reconcile({ session: sess, msgId: id, proc: { pid: deadPid, host: hostname() } }).verified, false);
});

console.log('\n── end to end through the real Worker ──');
function mkProject({ command = {}, mode = 'echo' } = {}) {
  const base = join(TMP, `w${++seq}`); const project = join(base, 'project'); const ws = join(base, 'ws');
  mkdirSync(join(project, '.claude', 'agent'), { recursive: true }); mkdirSync(ws, { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + SELF }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] } }));
  const env = { CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json'), TEAM_SPHERE_HELPER: join(HERE, 'lib/fake-helper.mjs'),
    FAKE_HELPER_LOG: join(base, 'sent.jsonl'), FAKE_HELPER_COUNT: join(base, 'sent.count'), FAKE_HELPER_FAIL_FIRST: '0' };
  Object.assign(process.env, env);
  const reg = (...a) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: process.env });
  reg('upsert-pending', '--pubkey', PEER, '--name', 'peer-bee', '--intro', 'hi'); reg('authorize', PEER, 'chat');
  const cfg = { version: 1, enabled: true, harness: 'command', workspace: ws, session: 'a2a-test', timeoutSec: 5, sweepSec: 3600, backoffSec: [0.01], replyBackoffMs: 10, maxDispatchAttempts: 2, maxReplyAttempts: 3,
    command: { argv: [FAKE], envSet: { FAKE_CMD_MODE: mode, FAKE_CMD_LOG: join(base, 'cmd.log') }, ...command } };
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify(cfg));
  return { base, project, ib: new Inbox(inboxRootFor(project)), sent: () => (existsSync(env.FAKE_HELPER_LOG) ? readFileSync(env.FAKE_HELPER_LOG, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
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
await t('message → replied with the command output; pid recorded; a crash is ambiguous and the command is not run twice', async () => {
  const P = mkProject(); queue(P, 1, env('c1', 'CHALLENGE:e2e')); await run(P);
  assert.equal(P.ib.get(hex(1)).state, 'replied'); assert.equal(JSON.parse(P.sent().find((x) => JSON.parse(x.body).kind === 'a2a.reply').body).text, `ANSWER-${sha('e2e').slice(0, 8)}`);
  assert.ok(P.ib.get(hex(1)).harnessProc.pid); assert.equal(P.ib.sessionGet('a2a-test').harness, 'command');
  const Q = mkProject({ mode: 'partial_crash' }); queue(Q, 1, env('c2', 'hi')); await run(Q);
  assert.equal(Q.ib.get(hex(1)).state, 'ambiguous'); assert.equal(readFileSync(join(Q.base, 'cmd.log'), 'utf-8').trim().split('\n').length, 1);
});
await t('config: shell launcher / --yes refused by loadWakeConfig and check-harness', () => {
  const P = mkProject({ command: { argv: ['bash', '-c', 'cat'] } }); const lc = loadWakeConfig(P.project); assert.equal(lc.ok, false); assert.match(lc.errors.join(), /shell/);
  const r = spawnSync('node', [join(REPO, 'lib/a2a-worker.mjs'), 'check-harness', '--project', P.project, '--harness', 'command', '--config', JSON.stringify({ argv: ['aider', '--yes'] })], { encoding: 'utf-8' });
  assert.equal(r.status, 2); assert.match(r.stderr, /refused/);
});

await t('adapter contract: legacyShim over the command adapter conforms (submit/status/reconcile/capabilities); a duplicate delivery runs ONE command', async () => {
  const { a, ws, base, log } = mk('echo');
  const ID = 'abcdef12', REF = 'e'.repeat(64);
  const pf = join(base, 'prompt.txt'); writeFileSync(pf, `hello ${markerFor(REF)}\n`);
  const sh = legacyShim(a, { readFile: (f) => readFileSync(f, 'utf-8'), markerFor, caps: { wake_loaded: 'yes', wake_busy: 'no', wake_unloaded: 'yes', wake_app_closed: 'no' } });
  assert.deepEqual(validateAdapter(sh), []);
  const args = { identity: ID, delivery_ref: REF, message_ref: REF, prompt_ref: pf };
  const r = await submitWithReconcile(sh, args); assert.equal(r.outcome, 'accepted'); assert.ok(r.native_turn_ref);
  const st = await sh.status({ native_turn_ref: r.native_turn_ref }); assert.deepEqual(validateStatusResult(st), []); assert.equal(st.status, 'completed');
  const again = await sh.submit(args); assert.equal(again.native_turn_ref, r.native_turn_ref);
  assert.equal(log().filter((e) => e.ev === 'start' || e.pid).length <= 1, true);
  assert.equal((await sh.reconcile({ identity: ID, message_ref: REF })).result, 'found');
});

console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
