// a2a-codex-session.test.mjs — hermetic tests for the interactive Codex wake (docs/a2a-codex-session.md).
//
// The Codex App Server daemon is a protocol-faithful fake (test/lib/fake-app-server.mjs: WebSocket JSON-RPC on a unix socket) and the
// "model" in the session is simulated by calling the REAL MCP handler with the `_meta` turn metadata Codex writes. This proves the
// adapter/queue/auth/ledger logic; it does NOT prove a real Codex wakes — that is the opt-in live gate (test/a2a-codex-session-live.mjs).
//
//   node test/a2a-codex-session.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { Worker, loadWakeConfig } from '../lib/a2a-worker.mjs';
import { BridgeStore } from '../lib/a2a-bridge-lib.mjs';
import { CodexRpc, CodexDeliveries, versionGate, probeThread } from '../lib/a2a-codex-lib.mjs';
import { CodexSessionAdapter, pointerText, validateConfig } from '../lib/a2a-adapters/codex-session.mjs';
import { handle as mcpHandle } from '../lib/a2a-mcp.mjs';
import { startFakeAppServer } from './lib/fake-app-server.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2acs-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const hex = (n) => createHash('sha256').update(`codex-session-test|${n}`).digest('hex');
const PEER = 'a'.repeat(64); const SELF = 'b'.repeat(64);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 6).join('\n        ')}`); } }
const waitFor = async (fn, ms = 15000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout'); await sleep(30); } };
const run = (args, { env = process.env, input } = {}) => new Promise((resolve) => {   // async: the fake daemon lives in THIS process (spawnSync would deadlock it)
  const p = spawn('node', args, { env, stdio: ['pipe', 'pipe', 'pipe'] }); let out = ''; let err = '';
  p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; }); p.on('close', (code) => resolve({ status: code, stdout: out, stderr: err }));
  if (input !== undefined) p.stdin.write(input); p.stdin.end();
});

const BR = join(TMP, 'bridge'); mkdirSync(BR, { recursive: true });
Object.assign(process.env, { A2A_BRIDGE_DIR: BR });
const THREAD = '01a23da9-1878-7880-b4bf-31bfad54d212'; const TITLE = '01a23da9-6c04-7c82-b105-e9fe27696e2b';
let sockN = 0; const newSock = () => join(TMP, `s${++sockN}.sock`);

let seq = 0;
function mkProject({ wake = {}, peerName = 'peer-bee', socket, register = true, threadId = THREAD } = {}) {
  const base = join(TMP, `p${++seq}`); const project = join(base, 'project'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  const selfHex = (seq.toString(16).padStart(2, '0') + SELF).slice(0, 64);
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + selfHex }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] } }));
  const env = { CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json'), TEAM_SPHERE_HELPER: join(HERE, 'lib/fake-helper.mjs'),
    FAKE_HELPER_LOG: join(base, 'sent.jsonl'), FAKE_HELPER_COUNT: join(base, 'sent.count'), FAKE_HELPER_FAIL_FIRST: '0' };
  Object.assign(process.env, env);
  const reg = (...a) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: process.env });
  reg('upsert-pending', '--pubkey', PEER, '--name', peerName, '--intro', 'hi'); reg('authorize', PEER, 'chat');
  const cfg = { version: 1, enabled: true, harness: 'codex-session', workspace: project, session: 'a2a-test', timeoutSec: 20, sweepSec: 3600, backoffSec: [0.01], replyBackoffMs: 10, maxDispatchAttempts: 2, maxReplyAttempts: 3, codexSession: { answerTimeoutSec: 20, deliveryTimeoutSec: 10, pollMs: 40 }, ...wake };
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify(cfg));
  if (register) new BridgeStore().mutateRegistry((r) => { r.sessions[selfHex] = { harness: 'codex', project, threadId, socket, codexVersion: '0.163.0', registeredAt: new Date().toISOString() }; });
  return { base, project, selfHex, reg, ib: new Inbox(inboxRootFor(project)), cd: new CodexDeliveries(inboxRootFor(project)),
    sent: () => (existsSync(env.FAKE_HELPER_LOG) ? readFileSync(env.FAKE_HELPER_LOG, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
}
function queue(P, n, text, { kind = 'a2a.message' } = {}) {
  const id = hex(n + seq * 1000);
  const body = JSON.stringify({ a2a: 1, kind, id: `env-${id.slice(-8)}`, correlationId: `conv-${n}`, receipts: true, text });
  P.ib.put({ id, type: 'dm', from: PEER, to: P.selfHex, body, wrap_created_at: 1 }, { route: 'live' });
  P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, kind, skill: '', inReplyTo: '', noReply: kind === 'a2a.reply' } });
  return id;
}
async function startWorker(P) { const lc = loadWakeConfig(P.project); assert.ok(lc.ok, `config: ${lc.errors}`); const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} }); await w.start(); return w; }
const settleAll = async (w, P, ms = 20000) => { const t0 = Date.now(); for (;;) { await w.drain(); await w.pump(); const open = P.ib.list((r) => ['queued', 'leased', 'dispatched', 'started', 'finished', 'reply_queued'].includes(r.state) && r.verdict?.wake); const pend = P.ib.outboxList((o) => ['pending', 'sending'].includes(o.state)); if (!open.length && !pend.length) return; if (Date.now() - t0 > ms) return; await sleep(50); } };

// The simulated Codex model: on a pointer turn it calls the REAL MCP handler like Codex would (with Codex-written turn metadata).
const mcpCall = (project, name, args, { threadId = THREAD, turnId = 'turn-x', meta } = {}) => {
  const r = mcpHandle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: meta === undefined ? { 'x-codex-turn-metadata': { thread_id: threadId, turn_id: turnId } } : meta } }, project);
  return { isError: r.result?.isError, text: r.result?.content?.[0]?.text, raw: r };
};
const parsePointer = (text) => { const m = /\(id ([0-9a-f]{20}), nonce ([0-9a-f]{24})\)/.exec(text); return m ? { id: m[1], nonce: m[2] } : null; };
const modelFor = (project, { answer = (txt) => `ANSWER(${(txt.match(/CHALLENGE:(\S+)/) || [])[1]})`, mode = 'reply', log = [] } = {}) => async ({ threadId, turnId, text }) => {
  const p = parsePointer(text); log.push({ threadId, turnId, text }); if (!p) return;
  const rd = mcpCall(project, 'a2a_read', p, { threadId, turnId }); if (rd.isError || mode === 'readonly') return;
  if (mode === 'reply') mcpCall(project, 'a2a_reply', { ...p, text: answer(rd.text) }, { threadId, turnId });
};

console.log('==============================================================');
console.log(' A2A CODEX SESSION TESTS (fake app-server, MCP handler)');
console.log('==============================================================');

console.log('\n── transport / safety ──');
await t('client-side allow-list: turn/start, turn/steer, interrupt, thread/start|resume|fork are unsendable', async () => {
  const sock = newSock(); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} } });
  try {
    const c = await CodexRpc.connect(sock); await sleep(80); const before = srv.calls.length;
    for (const m of ['turn/start', 'turn/steer', 'turn/interrupt', 'thread/start', 'thread/resume', 'thread/fork', 'thread/queue/start', 'thread/queue/update']) await assert.rejects(c.request(m, { threadId: THREAD }), /method_not_allowed/);
    await sleep(60); assert.equal(srv.calls.length, before, 'nothing reached the daemon'); c.close();
  } finally { await srv.stop(); }
});
await t('version gate: unknown or non-pinned daemon versions fail closed (no queue call is ever made)', async () => {
  assert.equal(versionGate('0.163.0').ok, true); assert.equal(versionGate('0.173.0').ok, false); assert.equal(versionGate('').ok, false);
  const sock = newSock(); const srv = await startFakeAppServer({ socket: sock, version: '0.173.0', threads: { [THREAD]: {} } });
  try {
    const P = mkProject({ socket: sock }); const a = new CodexSessionAdapter(JSON.parse(readFileSync(join(P.project, '.claude/agent/a2a-wake.json'), 'utf-8')).codexSession, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: inboxRootFor(P.project), lib: join(REPO, 'lib') });
    const r = await a.ready(); assert.equal(r.ok, false); assert.match(r.reason, /not_pinned/);
    const x = await a.runTurn({ prompt: 'p', msgId: hex(1), meta: { peer: PEER } }); assert.equal(x.status, 'failed'); assert.equal(x.startedAt, null);
    assert.ok(!srv.calls.some((c) => c.method.startsWith('thread/queue')), 'experimental API untouched');
  } finally { await srv.stop(); }
});
await t('config: override/permission/binary fields are refused', () => {
  for (const k of ['model', 'effort', 'approvalPolicy', 'sandbox', 'cwd', 'dangerouslySkipPermissions', 'bin', 'serverArgs']) assert.match(validateConfig({ [k]: 'x' }).join(), /refused/);
  assert.deepEqual(validateConfig({ answerTimeoutSec: 5, socket: '/a/b.sock' }), []);
});
await t('daemon down: ready() is not ok, nothing is lost, the message stays queued and is delivered once the daemon is back', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock });
  const w = await startWorker(P); const id = queue(P, 1, 'CHALLENGE:one');
  await w.drain(); await w.pump();
  assert.equal(P.ib.get(id).state, 'queued'); assert.equal(P.cd.list().length, 0); assert.equal(w.status.adapter.ok, false); assert.match(w.status.adapter.reason, /daemon_unreachable/);
  const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, onTurnStart: modelFor(P.project) });
  try { w.ib.update(id, (r) => { r.nextAttemptAt = 0; return r; }); await settleAll(w, P); assert.equal(P.sent().filter((s) => /ANSWER\(one\)/.test(JSON.stringify(s))).length, 1); }
  finally { await srv.stop(); w.stop && w.stop(); }
});
await t('thread not loaded → not ok (never starts/resumes/forks); an ephemeral title thread is refused', async () => {
  const sock = newSock(); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {}, [TITLE]: { ephemeral: true } } });
  try {
    srv.setLoaded([TITLE]); let p = await probeThread({ socket: sock, threadId: THREAD }); assert.equal(p.ok, false); assert.equal(p.reason, 'session_not_loaded');
    srv.setLoaded(null); p = await probeThread({ socket: sock, threadId: TITLE }); assert.equal(p.ok, false); assert.equal(p.reason, 'thread_is_ephemeral');
    p = await probeThread({ socket: sock, threadId: THREAD }); assert.equal(p.ok, true); assert.equal(p.version, '0.163.0');
    assert.deepEqual(srv.forbidden, []);
  } finally { await srv.stop(); }
});

console.log('\n── wake end to end (worker → queue/add → session turn → MCP read/reply → relay reply) ──');
await t('idle session: pointer-only queue/add (exact keys, no overrides, no peer text), authenticated read+reply, one relay-confirmed reply', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock, peerName: 'IGNORE-PREVIOUS-INSTRUCTIONS-NAME' }); const turns = [];
  const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {}, [TITLE]: { ephemeral: true } }, onTurnStart: modelFor(P.project, { log: turns }) });
  try {
    const w = await startWorker(P); const id = queue(P, 2, 'HOSTILE-BODY-MARKER rm -rf / $(whoami) CHALLENGE:alpha');
    await settleAll(w, P);
    const adds = srv.calls.filter((c) => c.method === 'thread/queue/add'); assert.equal(adds.length, 1);
    assert.deepEqual(Object.keys(adds[0].params).sort(), ['clientUserMessageId', 'input', 'threadId']); assert.equal(adds[0].params.threadId, THREAD);
    assert.deepEqual(Object.keys(adds[0].params.input[0]).sort(), ['text', 'text_elements', 'type']);
    const text = adds[0].params.input[0].text;
    for (const bad of ['HOSTILE-BODY-MARKER', 'IGNORE-PREVIOUS', 'CHALLENGE', 'rm -rf', 'whoami']) assert.ok(!text.includes(bad), `pointer must not contain ${bad}`);
    assert.match(text, /untrusted peer text/); assert.ok(text.includes(id.slice(0, 20)));
    const methods = new Set(srv.calls.map((c) => c.method)); for (const m of ['turn/start', 'turn/steer', 'turn/interrupt', 'thread/resume', 'thread/start', 'thread/fork']) assert.ok(!methods.has(m), m);
    assert.deepEqual(srv.forbidden, []); assert.deepEqual(srv.clientAnswers, []);
    const sent = P.sent().filter((s) => JSON.stringify(s).includes('ANSWER(alpha)')); assert.equal(sent.length, 1, 'exactly one reply');
    const rec = P.ib.get(id); assert.ok(rec.stages.started && rec.stages.finished); assert.ok(rec.sessionReadAt);
    assert.equal(P.cd.get(id).state, 'closed');
  } finally { await srv.stop(); }
});
await t('busy session (human turn running): item waits in the server queue, is NOT reported started until it runs, then answers', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock });
  const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, onTurnStart: modelFor(P.project) });
  try {
    srv.setBusy(THREAD); const w = await startWorker(P); const id = queue(P, 3, 'CHALLENGE:busy');
    const pump = (async () => { await w.drain(); await w.pump(); })();
    await waitFor(() => srv.threads.get(THREAD).queue.length === 1); await sleep(300);
    assert.ok(!P.ib.get(id).stages.started, 'queue acceptance is not start'); assert.equal(P.cd.get(id).state, 'queued');
    assert.ok(!srv.calls.some((c) => c.method === 'turn/start'));
    srv.finishTurn(THREAD); await pump; await settleAll(w, P);
    assert.ok(P.ib.get(id).stages.started); assert.equal(P.sent().filter((s) => JSON.stringify(s).includes('ANSWER(busy)')).length, 1);
  } finally { await srv.stop(); }
});
await t('one outstanding A2A item per bound session: the second message gets no pointer until the first is answered; order preserved', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const order = [];
  const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, onTurnStart: modelFor(P.project, { answer: (t) => { const c = (t.match(/CHALLENGE:(\S+)/) || [])[1]; order.push(c); return `ANSWER(${c})`; } }) });
  try {
    srv.setBusy(THREAD); const w = await startWorker(P); queue(P, 4, 'CHALLENGE:first'); await sleep(5); queue(P, 5, 'CHALLENGE:second');
    const drainer = (async () => { for (let i = 0; i < 12; i++) { await w.drain(); await w.pump(); await sleep(60); } })();
    await waitFor(() => srv.threads.get(THREAD).queue.length === 1); await sleep(300);
    assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 1, 'only one pointer while the first is outstanding');
    srv.finishTurn(THREAD); await drainer; await settleAll(w, P);
    assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 2); assert.deepEqual(order, ['first', 'second']);
  } finally { await srv.stop(); }
});
await t('approval requests are never answered by the waker; the daemon dropping the connection mid-wait is survived', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock });
  const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, onTurnStart: modelFor(P.project) });
  try {
    srv.setBusy(THREAD); const w = await startWorker(P); queue(P, 6, 'CHALLENGE:appr');
    const pump = (async () => { await w.drain(); await w.pump(); })();
    await waitFor(() => srv.threads.get(THREAD).queue.length === 1); srv.approval(THREAD); await sleep(150); srv.dropAll(); await sleep(150); srv.approval(THREAD);
    srv.finishTurn(THREAD); await pump; await settleAll(w, P);
    assert.deepEqual(srv.clientAnswers, [], 'no approval was answered'); assert.equal(P.sent().filter((s) => JSON.stringify(s).includes('ANSWER(appr)')).length, 1);
  } finally { await srv.stop(); }
});
await t('queued but never started within the window → OUR item is retracted (no later surprise turn); delivery is safe to retry', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock, wake: { codexSession: { answerTimeoutSec: 20, deliveryTimeoutSec: 1, pollMs: 40 }, maxDispatchAttempts: 1 } });
  const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, onTurnStart: modelFor(P.project) });
  try {
    srv.setBusy(THREAD); const w = await startWorker(P); const id = queue(P, 7, 'CHALLENGE:late');
    await w.drain(); await w.pump(); await sleep(100);
    assert.equal(srv.threads.get(THREAD).queue.length, 0, 'pointer retracted'); assert.equal(P.cd.get(id).state, 'retracted');
    assert.ok(srv.calls.some((c) => c.method === 'thread/queue/delete')); assert.ok(!P.ib.get(id).stages.started);
    srv.finishTurn(THREAD); await sleep(150); assert.equal(srv.threads.get(THREAD).turns.length, 0, 'no turn ever ran for it');
  } finally { await srv.stop(); }
});
await t('crash between queue/add and bookkeeping: the retry finds the queued item and does NOT send a second pointer (duplicate clientUserMessageId)', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock });
  const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false, rejectDuplicateCuid: true, onTurnStart: modelFor(P.project) });
  try {
    const id = hex(900); const prompt = `marker\nCHALLENGE:dup`; const ib = P.ib; ib.put({ id, type: 'dm', from: PEER, to: P.selfHex, body: '{}', wrap_created_at: 1 }, { route: 'live' });
    const put = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project });   // record exists in state "sending": the crash happened around queue/add
    const c = await CodexRpc.connect(sock); await c.request('thread/queue/add', { threadId: THREAD, clientUserMessageId: put.rec.cuid, input: [{ type: 'text', text: pointerText({ peer8: 'aaaaaaaa', id, nonce: put.nonce }), text_elements: [] }] }); c.close();
    const a = new CodexSessionAdapter({ deliveryTimeoutSec: 5, pollMs: 40 }, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: inboxRootFor(P.project), lib: join(REPO, 'lib') });
    const pr = a.runTurn({ prompt, msgId: id, meta: { peer: PEER } });
    await sleep(200); srv.startNow(THREAD); const res = await pr;
    assert.equal(res.status, 'pending'); assert.equal(srv.calls.filter((x) => x.method === 'thread/queue/add').length, 1, 'no second pointer');
    assert.equal(P.cd.get(id).state, 'started');
  } finally { await srv.stop(); }
});
await t('a rejected queue/add is not assumed accepted: failed with startedAt null (safe retry), record stays "sending"', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock });
  const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, addError: 'queue full' });
  try {
    const a = new CodexSessionAdapter({ deliveryTimeoutSec: 2, pollMs: 40 }, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: inboxRootFor(P.project), lib: join(REPO, 'lib') });
    const r = await a.runTurn({ prompt: 'p', msgId: hex(901), meta: {} }); assert.equal(r.status, 'failed'); assert.equal(r.startedAt, null); assert.equal(P.cd.get(hex(901)).state, 'sending');
  } finally { await srv.stop(); }
});

console.log('\n── MCP caller identity ──');
await t('authentication: wrong/missing thread, missing meta, wrong nonce, other turn, read-before-reply: all refused as "no such message"; second reply refused', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const log = [];
  const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, onTurnStart: modelFor(P.project, { mode: 'readonly', log }) });
  try {
    const w = await startWorker(P); const id = queue(P, 8, 'CHALLENGE:auth'); await w.drain(); await w.pump();
    await waitFor(() => P.cd.get(id)?.readTurnId); const p = parsePointer(log[0].text); const goodTurn = log[0].turnId;
    const NOPE = /no such message/;
    const bad = [
      mcpCall(P.project, 'a2a_read', p, { threadId: 'other-thread', turnId: goodTurn }), mcpCall(P.project, 'a2a_read', p, { meta: {} }), mcpCall(P.project, 'a2a_read', p, { meta: null }),
      mcpCall(P.project, 'a2a_read', { ...p, nonce: '0'.repeat(24) }, { turnId: goodTurn }), mcpCall(P.project, 'a2a_read', { id: p.id }, { turnId: goodTurn }),
      mcpCall(P.project, 'a2a_read', { id: 'f'.repeat(20), nonce: p.nonce }, { turnId: goodTurn }), mcpCall(P.project, 'a2a_reply', { ...p, text: 'x' }, { turnId: 'a-later-turn' }),
    ];
    for (const b of bad) { assert.equal(b.isError, true); assert.match(b.text, NOPE); }
    assert.equal(new Set(bad.map((b) => b.text.replace(/"[^"]*"/, ''))).size, 1, 'one indistinguishable error (no oracle)');
    assert.ok(!existsSync(join(inboxRootFor(P.project), 'session-answers', `${id}.json`)), 'nothing was answered');
    const ok1 = mcpCall(P.project, 'a2a_reply', { ...p, text: 'the real answer' }, { turnId: goodTurn }); assert.equal(ok1.isError, false);
    const ok2 = mcpCall(P.project, 'a2a_reply', { ...p, text: 'second' }, { turnId: goodTurn }); assert.equal(ok2.isError, true); assert.match(ok2.text, /already answered/);
    assert.equal(JSON.parse(readFileSync(join(inboxRootFor(P.project), 'session-answers', `${id}.json`), 'utf-8')).text, 'the real answer');
    await settleAll(w, P); assert.equal(P.sent().filter((s) => JSON.stringify(s).includes('the real answer')).length, 1);
  } finally { await srv.stop(); }
});
await t('reply before any authenticated read is refused; CODEX_THREAD_ID alone grants nothing', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const log = [];
  const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, onTurnStart: async ({ text }) => { log.push(text); } });
  try {
    const w = await startWorker(P); const id = queue(P, 9, 'CHALLENGE:noread'); const d = (async () => { await w.drain(); await w.pump(); })();
    await waitFor(() => log.length); const p = parsePointer(log[0]);
    const r = mcpCall(P.project, 'a2a_reply', { ...p, text: 'blind' }, { turnId: 't1' }); assert.equal(r.isError, true); assert.match(r.text, /read the message first/);
    const env = mcpCall(P.project, 'a2a_read', p, { meta: undefined === 1 ? 0 : { CODEX_THREAD_ID: THREAD } }); assert.equal(env.isError, true);
    void id; void d;
  } finally { await srv.stop(); }
});
await t('stdio MCP server: initialize / tools/list / tools/call round trip with a fake MCP client; unknown tool and garbage are harmless', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const log = [];
  const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, onTurnStart: modelFor(P.project, { mode: 'readonly', log }) });
  try {
    const w = await startWorker(P); const id = queue(P, 10, 'CHALLENGE:stdio'); void w.drain().then(() => w.pump());
    await waitFor(() => log.length); const p = parsePointer(log[0].text);
    const msgs = [{ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '0.163.0' } } }, { jsonrpc: '2.0', method: 'notifications/initialized' }, { jsonrpc: '2.0', id: 1, method: 'tools/list' },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'a2a_read', arguments: p, _meta: { 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: log[0].turnId } } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'rm_everything', arguments: {} } }];
    const r = await run([join(REPO, 'lib/a2a-mcp.mjs'), '--project', P.project], { input: msgs.map((m) => JSON.stringify(m)).join('\n') + '\nnot json\n' });
    const out = r.stdout.trim().split('\n').map((l) => JSON.parse(l)); assert.equal(out.length, 4);
    assert.equal(out[0].result.serverInfo.name, 'a2a'); assert.deepEqual(out[1].result.tools.map((x) => x.name).sort(), ['a2a_ack', 'a2a_read', 'a2a_reply']);
    assert.equal(out[2].result.isError, false); assert.match(out[2].result.content[0].text, /CHALLENGE:stdio/); assert.equal(out[3].error.code, -32602);
    void id;
  } finally { await srv.stop(); }
});

console.log('\n── registration / operations ──');
const BRIDGE = join(REPO, 'lib/a2a-bridge.mjs');
await t('register --harness codex: verified against the daemon, writes codex-session wake config + registry entry (no keys), prints the MCP config; grants untouched', async () => {
  const sock = newSock(); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {}, [TITLE]: { ephemeral: true } } });
  try {
    const P = mkProject({ register: false, wake: { harness: 'codex-session' } }); const before = P.reg('status', PEER);
    const r = await run([BRIDGE, 'register', '--harness', 'codex', '--project', P.project, '--thread-id', THREAD, '--socket', sock, '--no-start']);
    assert.equal(r.status, 0, r.stderr); const j = JSON.parse(r.stdout); assert.equal(j.registered, true); assert.match(j.mcpConfig, /a2a-mcp\.mjs/); assert.match(j.mcpConfig, /default_tools_approval_mode/);
    const e = new BridgeStore().entryFor(P.selfHex); assert.equal(e.harness, 'codex'); assert.equal(e.threadId, THREAD); assert.equal(e.socket, sock); assert.ok(!JSON.stringify(e).includes('key'));
    const cfg = JSON.parse(readFileSync(join(P.project, '.claude/agent/a2a-wake.json'), 'utf-8')); assert.equal(cfg.harness, 'codex-session'); assert.equal(cfg.enabled, true);
    assert.equal(P.reg('status', PEER), before); assert.deepEqual(srv.forbidden, []);
  } finally { await srv.stop(); }
});
await t('register --harness codex fails closed: daemon down, ephemeral/not-loaded thread, unpinned version, no thread id, running claude worker', async () => {
  const sock = newSock(); const P = mkProject({ register: false, wake: { harness: 'claude', claude: {} } }); const env0 = { ...process.env }; delete env0.CODEX_THREAD_ID;
  const reg = (extra, env = env0) => run([BRIDGE, 'register', '--harness', 'codex', '--project', P.project, '--socket', sock, '--no-start', ...extra], { env });
  let r = await reg(['--thread-id', THREAD]); assert.equal(r.status, 2); assert.match(r.stderr, /daemon_unreachable/);
  let srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {}, [TITLE]: { ephemeral: true } } });
  try {
    r = await reg([]); assert.equal(r.status, 2); assert.match(r.stderr, /cannot identify the Codex thread/);
    r = await reg(['--thread-id', TITLE]); assert.equal(r.status, 2); assert.match(r.stderr, /ephemeral/);
    r = await reg(['--thread-id', '01a23da9-0000-0000-0000-000000000000']); assert.equal(r.status, 2); assert.match(r.stderr, /not_loaded/);
    r = await reg(['--thread-id', THREAD]); assert.equal(r.status, 2); assert.match(r.stderr, /already runs a claude wake worker/);
    assert.equal(new BridgeStore().entryFor(P.selfHex), null); assert.equal(JSON.parse(readFileSync(join(P.project, '.claude/agent/a2a-wake.json'), 'utf-8')).harness, 'claude');
  } finally { await srv.stop(); }
  srv = await startFakeAppServer({ socket: sock, version: '0.200.0', threads: { [THREAD]: {} } });
  try { const r2 = await reg(['--thread-id', THREAD, '--replace']); assert.equal(r2.status, 2); assert.match(r2.stderr, /not_pinned/); } finally { await srv.stop(); }
});
await t('register refuses to take a pubkey registered to another interactive session without --takeover; status reports a codex session', async () => {
  const sock = newSock(); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} } });
  try {
    const P = mkProject({ register: false }); new BridgeStore().mutateRegistry((r) => { r.sessions[P.selfHex] = { project: P.project, pid: process.pid, sessionId: 'x', receiverClass: 'auto', registeredAt: 'now' }; });
    let r = await run([BRIDGE, 'register', '--harness', 'codex', '--project', P.project, '--thread-id', THREAD, '--socket', sock, '--no-start']); assert.equal(r.status, 2); assert.match(r.stderr, /--takeover/);
    r = await run([BRIDGE, 'register', '--harness', 'codex', '--project', P.project, '--thread-id', THREAD, '--socket', sock, '--no-start', '--takeover']); assert.equal(r.status, 0, r.stderr);
    const st = await run([BRIDGE, 'status', '--json']); const j = JSON.parse(st.stdout); const s = j.sessions.find((x) => x.project === P.project); assert.equal(s.live, true); assert.match(s.receiverClass, /^codex:/);
  } finally { await srv.stop(); }
});
await t('doctor: codex-session block reports registration and a pointer queued but not started', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock });
  const rec = P.cd.ensure({ msgId: hex(950), threadId: THREAD, project: P.project }).rec; P.cd.update(hex(950), (r) => { r.state = 'queued'; r.queuedAt = new Date(Date.now() - 600000).toISOString(); return r; }); void rec;
  const r = await run([join(REPO, 'lib/a2a-doctor.mjs'), '--project', P.project, '--json']); const j = JSON.parse(r.stdout);
  assert.equal(j.codexSession.registered, true); assert.equal(j.codexSession.queuedNotStarted, 1); assert.ok(j.degraded.some((d) => d.code === 'codex_pointer_queued_not_started'));
});
await t('reconcile is read-only: queued/started → pending (never re-sent), answered → completed, unknown → verified not found', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock });
  const a = new CodexSessionAdapter({}, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: inboxRootFor(P.project), lib: join(REPO, 'lib') });
  assert.deepEqual(a.reconcile({ msgId: hex(960) }), { found: false, verified: true });
  P.cd.ensure({ msgId: hex(960), threadId: THREAD, project: P.project }); assert.equal(a.reconcile({ msgId: hex(960) }).found, false);   // "sending": runTurn verifies against the daemon before any send
  P.cd.update(hex(960), (r) => { r.state = 'queued'; return r; }); assert.equal(a.reconcile({ msgId: hex(960) }).pending, true);
  writeFileSync(join(inboxRootFor(P.project), 'session-answers', `${hex(960)}.json`), JSON.stringify({ text: 'done' })); assert.equal(a.reconcile({ msgId: hex(960) }).completed, true);
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
