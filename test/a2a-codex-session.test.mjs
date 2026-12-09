// a2a-codex-session.test.mjs — hermetic tests for the interactive Codex wake (docs/a2a-codex-session.md).
//
// The Codex App Server daemon is a protocol-faithful fake (test/lib/fake-app-server.mjs: WebSocket JSON-RPC on a unix socket) and the
// "model" in the session is simulated by calling the REAL MCP handler with the `_meta` turn metadata Codex writes. This proves the
// adapter/queue/auth/ledger logic; it does NOT prove a real Codex wakes — that is the opt-in live gate (test/a2a-codex-session-live.mjs).
//
//   node test/a2a-codex-session.test.mjs
import { realpathSync } from 'node:fs';
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync, readdirSync, symlinkSync, chmodSync, lstatSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { Worker, loadWakeConfig } from '../lib/a2a-worker.mjs';
import { BridgeStore } from '../lib/a2a-bridge-lib.mjs';
import { CodexRpc, CodexDeliveries, versionGate, probeThread, checkSocket, sha256, _setDirSyncForTest, authorizeCall, readMessage, replyMessage } from '../lib/a2a-codex-lib.mjs';
import { retractCodexQueued, clearCodexAddAttempted, Bridge } from '../lib/a2a-bridge.mjs';
import { IdentityStore } from '../lib/a2a-identity.mjs';
import { wsConnect } from '../lib/a2a-ws.mjs';
import net from 'node:net';
import { CodexSessionAdapter, pointerText, validateConfig } from '../lib/a2a-adapters/codex-session.mjs';
import { contractView, HARNESSES } from '../lib/a2a-harnesses.mjs';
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
  const r = mcpHandle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, _meta: meta === undefined ? { 'x-codex-turn-metadata': { thread_id: threadId, turn_id: turnId } } : meta } }, project, new BridgeStore());   // the registry store is passed explicitly (no reliance on the default)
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
    const r = await a.runTurn({ prompt: 'p', msgId: hex(901), meta: {} }); assert.equal(r.status, 'failed'); assert.equal(r.startedAt, null); assert.equal(P.cd.get(hex(901)).state, 'sending'); assert.equal(P.cd.get(hex(901)).addAttempted, undefined, 'a definite rejection proves non-existence: the write-ahead flag is cleared');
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
// earlier tests bind many test projects to the one fake thread directly in the registry; registration enforces one identity per thread
const freeThread = (tid) => new BridgeStore().mutateRegistry((r) => { for (const [k, v] of Object.entries(r.sessions)) if (v && v.harness === 'codex' && v.threadId === tid) delete r.sessions[k]; });
const BRIDGE = join(REPO, 'lib/a2a-bridge.mjs');
await t('register --harness codex: verified against the daemon, writes codex-session wake config + registry entry (no keys), prints the MCP config; grants untouched', async () => {
  const sock = newSock(); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {}, [TITLE]: { ephemeral: true } } });
  try {
    freeThread(THREAD); const P = mkProject({ register: false, wake: { harness: 'codex-session' } }); const before = P.reg('status', PEER);
    const r = await run([BRIDGE, 'register', '--harness', 'codex', '--project', P.project, '--thread-id', THREAD, '--socket', sock, '--no-start']);
    assert.equal(r.status, 0, r.stderr); const j = JSON.parse(r.stdout); assert.equal(j.registered, true); assert.match(j.mcpConfig, /a2a-mcp\.mjs/); assert.match(j.mcpConfig, /default_tools_approval_mode/);
    const e = new BridgeStore().entryFor(P.selfHex); assert.equal(e.harness, 'codex'); assert.equal(e.threadId, THREAD); assert.equal(e.socket, sock); assert.ok(!JSON.stringify(e).includes('key'));
    const cfg = JSON.parse(readFileSync(join(P.project, '.claude/agent/a2a-wake.json'), 'utf-8')); assert.equal(cfg.harness, 'codex-session'); assert.equal(cfg.enabled, true);
    assert.equal(P.reg('status', PEER), before); assert.deepEqual(srv.forbidden, []);
  } finally { await srv.stop(); }
});
await t('register --harness codex --peers writes exactly that allowlist; an invalid --peers value is refused and never read as "no restriction"', async () => {
  const sock = newSock(); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} } });
  try {
    freeThread(THREAD); const P = mkProject({ register: false, wake: { harness: 'codex-session' } }); const cfgFile = join(P.project, '.claude/agent/a2a-wake.json');
    const reg = (peers) => run([BRIDGE, 'register', '--harness', 'codex', '--project', P.project, '--thread-id', THREAD, '--socket', sock, '--no-start', '--peers', peers]);
    const bad = await reg('junk,short'); assert.equal(bad.status, 2, bad.stderr); assert.match(bad.stderr, /64-hex/); assert.equal(new BridgeStore().entryFor(P.selfHex), null, 'nothing registered');
    const typo = await reg(`${PEER},${'c'.repeat(63)}`); assert.equal(typo.status, 2, 'one typo refuses the WHOLE call'); assert.match(typo.stderr, /c{63}/, 'the offending element is named'); assert.equal(existsSync(cfgFile) && JSON.parse(readFileSync(cfgFile, 'utf-8')).peers !== undefined, false, 'config unchanged');
    const r = await reg(PEER.toUpperCase()); assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(readFileSync(cfgFile, 'utf-8')).peers, [PEER]);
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
    freeThread(THREAD); const P = mkProject({ register: false }); new BridgeStore().mutateRegistry((r) => { r.sessions[P.selfHex] = { project: P.project, pid: process.pid, sessionId: 'x', receiverClass: 'auto', registeredAt: 'now' }; });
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
await t('reconcile is read-only: started → pending, queued/sending → re-dispatch (look-before-send), answered → completed, unknown → verified not found', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock });
  const a = new CodexSessionAdapter({}, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: inboxRootFor(P.project), lib: join(REPO, 'lib') });
  assert.deepEqual(a.reconcile({ msgId: hex(960) }), { found: false, verified: true });
  P.cd.ensure({ msgId: hex(960), threadId: THREAD, project: P.project }); assert.equal(a.reconcile({ msgId: hex(960) }).found, false);   // "sending": runTurn verifies against the daemon before any send
  P.cd.update(hex(960), (r) => { r.state = 'queued'; return r; }); assert.deepEqual(a.reconcile({ msgId: hex(960) }), { found: false, verified: true }, 'queued → re-dispatch (runTurn finds it without re-sending)');
  P.cd.update(hex(960), (r) => { r.state = 'started'; return r; }); assert.equal(a.reconcile({ msgId: hex(960) }).pending, true);
  writeFileSync(join(inboxRootFor(P.project), 'session-answers', `${hex(960)}.json`), JSON.stringify({ text: 'done' })); assert.equal(a.reconcile({ msgId: hex(960) }).completed, true);
});


console.log('\n── review fixes (RFC 6455 limits, look-before-send, ownership, races, registration) ──');
// raw server: completes the handshake (optionally with bad headers), then writes the given bytes
async function rawWs(sock, { bytes = Buffer.alloc(0), headers = null } = {}) {
  try { rmSync(sock, { force: true }); } catch {}
  const srv = net.createServer((c) => { let h = ''; c.on('error', () => {}); c.on('data', (d) => { if (h.includes('\r\n\r\n')) return; h += d; const k = /sec-websocket-key:\s*(.+)/i.exec(h); if (!k || !h.includes('\r\n\r\n')) return;
    const acc = createHash('sha1').update(k[1].trim() + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    c.write(headers ? headers(acc) : `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`); if (bytes.length) c.write(bytes); }); });
  await new Promise((r) => srv.listen(sock, r)); return { stop: () => new Promise((r) => srv.close(() => r())) };
}
const closeReason = async (sock, opts) => { const ws = await wsConnect(sock, { timeoutMs: 2000, ...opts }); return await new Promise((r) => { ws.onclose = r; setTimeout(() => r('still_open'), 3000); }); };
await t('ws client: masked server frame, RSV bits, oversized/fragmented control frame, orphan continuation all fail the connection', async () => {
  const cases = [[Buffer.from([0x81, 0x82, 1, 2, 3, 4, 0, 0]), /masked/], [Buffer.from([0xc1, 0x00]), /rsv/], [Buffer.concat([Buffer.from([0x89, 126, 0, 200]), Buffer.alloc(200)]), /control/], [Buffer.from([0x09, 0x00]), /control/], [Buffer.from([0x80, 0x00]), /orphan/], [Buffer.from([0x83, 0x00]), /opcode/]];
  for (const [bytes, re] of cases) { const sock = newSock(); const srv = await rawWs(sock, { bytes }); try { assert.match(String(await closeReason(sock)), re); } finally { await srv.stop(); } }
});
await t('ws client: a flood of empty continuation frames is cut off at the fragment cap quickly (no quadratic rescans)', async () => {
  const sock = newSock(); const n = 40000; const flood = Buffer.alloc(2 + n * 2); flood[0] = 0x01; flood[1] = 0x00; for (let i = 0; i < n; i++) { flood[2 + i * 2] = 0x00; flood[3 + i * 2] = 0x00; }
  const srv = await rawWs(sock, { bytes: flood }); const t0 = Date.now();
  try { assert.match(String(await closeReason(sock)), /too_many_fragments/); assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0}ms`); } finally { await srv.stop(); }
});
await t('ws client: a frame above the message cap is refused from its header; a handshake without Upgrade: websocket is refused', async () => {
  let sock = newSock(); const big = Buffer.alloc(10); big[0] = 0x81; big[1] = 127; big.writeBigUInt64BE(BigInt(64 * 1024 * 1024), 2);
  let srv = await rawWs(sock, { bytes: big }); try { assert.match(String(await closeReason(sock)), /frame_too_large/); } finally { await srv.stop(); }
  sock = newSock(); srv = await rawWs(sock, { headers: (acc) => `HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n` });
  try { await assert.rejects(wsConnect(sock, { timeoutMs: 2000 }), /ws_bad_upgrade_headers/); } finally { await srv.stop(); }
  // fragmented message assembled correctly (text split across 3 frames with a ping in between)
  sock = newSock(); const fr = Buffer.concat([Buffer.from([0x01, 3]), Buffer.from('{"a'), Buffer.from([0x89, 1, 0x41]), Buffer.from([0x00, 3]), Buffer.from('":1'), Buffer.from([0x80, 1]), Buffer.from('}')]);
  srv = await rawWs(sock, { bytes: fr }); try { const ws = await wsConnect(sock); const got = await new Promise((r) => { ws.onmessage = r; setTimeout(() => r(null), 2000); }); assert.equal(got, '{"a":1}'); ws.close(); } finally { await srv.stop(); }
});
await t('socket check: a non-socket path or a missing path is refused before any connect (DAEMON_DOWN, so messages stay queued)', async () => {
  const f = join(TMP, 'not-a-socket'); writeFileSync(f, 'x'); assert.equal(checkSocket(f).reason, 'not_a_socket'); assert.equal(checkSocket('rel/x.sock').ok, false);
  await assert.rejects(CodexRpc.connect(f), (e) => e.code === 'DAEMON_DOWN' && /not_a_socket/.test(e.message));
});
await t('socket check: symlink to a user-owned socket in a private dir is accepted (Codex 0.163.0 layout) and resolves to the target; connect works through it', async () => {
  const d = join(TMP, 'sl1'); mkdirSync(d, { mode: 0o700 }); chmodSync(d, 0o700); const real = join(d, 'real.sock'); const link = join(TMP, 'sl1.link');
  const srv = await startFakeAppServer({ socket: real, threads: { [THREAD]: {} } });
  try {
    symlinkSync(real, link); const r = checkSocket(link); assert.equal(r.ok, true, r.reason); assert.equal(r.path, realpathSync(real));
    const rel = join(TMP, 'sl1.rel'); symlinkSync(join('sl1', 'real.sock'), rel); assert.equal(checkSocket(rel).ok, true);   // relative link
    const l2 = join(TMP, 'sl1.chain'); symlinkSync(link, l2); assert.equal(checkSocket(l2).ok, true);   // chain
    const p = await probeThread({ socket: link, threadId: THREAD }); assert.equal(p.ok, true, p.reason);
  } finally { await srv.stop(); }
});
await t('socket check: dangling symlink, symlink to a non-socket, long chain, and group/world-writable target dir are refused', async () => {
  const dang = join(TMP, 'sl2.dangling'); symlinkSync(join(TMP, 'nope.sock'), dang); assert.equal(checkSocket(dang).ok, false);
  const f = join(TMP, 'sl2.file'); writeFileSync(f, 'x'); const lf = join(TMP, 'sl2.tofile'); symlinkSync(f, lf); assert.equal(checkSocket(lf).reason, 'not_a_socket');
  const d = join(TMP, 'sl2d'); mkdirSync(d, { mode: 0o700 }); const real = join(d, 's.sock'); const srv = net.createServer(); await new Promise((r) => srv.listen(real, r));
  try {
    let prev = real; for (let i = 0; i < 10; i++) { const l = join(TMP, `sl2.c${i}`); symlinkSync(prev, l); prev = l; } assert.equal(checkSocket(prev).reason, 'socket_symlink_chain_too_long');
    const link = join(TMP, 'sl2.ok'); symlinkSync(real, link); assert.equal(checkSocket(link).ok, true);
    chmodSync(d, 0o770); assert.equal(checkSocket(link).reason, 'socket_dir_unsafe'); chmodSync(d, 0o707); assert.equal(checkSocket(link).reason, 'socket_dir_unsafe'); chmodSync(d, 0o700);
    assert.equal(checkSocket(link).ok, true);
  } finally { srv.close(); }
});
await t('socket check: other-owner (injected stat) is refused for the link, the target and the directory', async () => {
  const d = join(TMP, 'sl3d'); mkdirSync(d, { mode: 0o700 }); const real = join(d, 's.sock'); const link = join(TMP, 'sl3.link'); symlinkSync(real, link);
  const srv = net.createServer(); await new Promise((r) => srv.listen(real, r));
  try {
    const me = process.getuid(); const asOther = (who) => (p) => { const s = lstatSync(p); return new Proxy(s, { get: (o, k) => (k === 'uid' && who(p) ? me + 1 : typeof o[k] === 'function' ? o[k].bind(o) : o[k]) }); };
    assert.equal(checkSocket(link, { lstat: asOther((p) => p === link) }).reason, 'socket_symlink_not_owned_by_this_user');
    assert.equal(checkSocket(link, { lstat: asOther((p) => p.endsWith('s.sock')) }).reason, 'socket_not_owned_by_this_user');
    assert.equal(checkSocket(link, { lstat: asOther((p) => p === d) }).reason, 'socket_dir_unsafe');
    assert.equal(checkSocket(real, { lstat: asOther((p) => p === real) }).reason, 'socket_not_owned_by_this_user');
    assert.equal(checkSocket(link).ok, true);
  } finally { srv.close(); }
});
await t('version gate: strictVersion:false never admits an UNKNOWN version; an invalid pinnedVersion is a config error and fails closed', async () => {
  assert.equal(versionGate('0.163.0', 'latest').ok, false); assert.match(validateConfig({ pinnedVersion: 'latest' }).join(), /pinnedVersion/); assert.match(validateConfig({ strictVersion: 'no' }).join(), /strictVersion/);
  const sock = newSock(); const srv = await startFakeAppServer({ socket: sock, version: 'x', threads: { [THREAD]: {} } });   // userAgent without a semver
  try { await assert.rejects(CodexRpc.connect(sock, { strict: false }), (e) => e.code === 'VERSION'); } finally { await srv.stop(); }
  const sock2 = newSock(); const srv2 = await startFakeAppServer({ socket: sock2, version: '0.170.1', threads: { [THREAD]: {} } });
  try { const c = await CodexRpc.connect(sock2, { strict: false }); assert.equal(c.version, '0.170.1'); c.close(); } finally { await srv2.stop(); }
});
await t('thread/loaded/list is paginated: a thread listed on a later page is found (never misread as not loaded)', async () => {
  const sock = newSock(); const others = Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`01a23da9-0000-0000-0000-00000000000${i}`, {}]));
  const srv = await startFakeAppServer({ socket: sock, threads: { ...others, [THREAD]: {} }, loadedPageSize: 3 });
  try { const p = await probeThread({ socket: sock, threadId: THREAD }); assert.equal(p.ok, true, p.reason); } finally { await srv.stop(); }
});
const mkAdapter = (P, cfg = {}) => new CodexSessionAdapter({ deliveryTimeoutSec: 3, pollMs: 40, ...cfg }, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: inboxRootFor(P.project), lib: join(REPO, 'lib') });
const inboxPut = (P, id) => P.ib.put({ id, type: 'dm', from: PEER, to: P.selfHex, body: '{}', wrap_created_at: 1 }, { route: 'live' });
await t('look-before-send: a "sending" record that never reached the daemon is re-sent with the SAME nonce and clientUserMessageId (the stored hash still matches)', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const log = [];
  const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, onTurnStart: modelFor(P.project, { mode: 'readonly', log }) });
  try {
    const id = hex(970); inboxPut(P, id); const put = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project });   // crash before queue/add
    const res = await mkAdapter(P).runTurn({ prompt: 'p\nCHALLENGE:same', msgId: id, meta: { peer: PEER } });
    assert.equal(res.status, 'pending'); const adds = srv.calls.filter((c) => c.method === 'thread/queue/add'); assert.equal(adds.length, 1);
    assert.equal(adds[0].params.clientUserMessageId, put.rec.cuid); assert.ok(adds[0].params.input[0].text.includes(put.nonce), 'same nonce re-sent');
    assert.equal(P.cd.get(id).nonceHash, sha256(put.nonce));
  } finally { await srv.stop(); }
});
await t('look-before-send: a failing queue lookup is never read as "absent" — nothing is sent, result is failed/not started (not crashed → ambiguous)', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} } });
  try {
    const id = hex(971); inboxPut(P, id); P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project }); srv.listError = 'boom';
    const res = await mkAdapter(P).runTurn({ prompt: 'p', msgId: id, meta: {} });
    assert.equal(res.status, 'failed'); assert.equal(res.startedAt, null); assert.match(res.error, /lookup_failed/); assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 0);
  } finally { await srv.stop(); }
});
await t('ownership: a worker that lost its claim (or was stopped) never calls thread/queue/add; a stopped adapter leaves a queued item for the next owner', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(972); inboxPut(P, id);
    const r1 = await mkAdapter(P).runTurn({ prompt: 'p', msgId: id, meta: {}, owned: () => false }); assert.equal(r1.status, 'failed'); assert.equal(r1.startedAt, null);
    assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 0);
    const a = mkAdapter(P, { deliveryTimeoutSec: 30 }); const pr = a.runTurn({ prompt: 'p', msgId: id, meta: {} });
    await waitFor(() => srv.threads.get(THREAD).queue.length === 1); a.close(); const r2 = await pr;
    assert.equal(r2.status, 'failed'); assert.equal(srv.threads.get(THREAD).queue.length, 1, 'not retracted by a stopped worker'); assert.ok(!srv.calls.some((c) => c.method === 'thread/queue/delete'));
    assert.equal(P.cd.get(id).state, 'queued');
  } finally { await srv.stop(); }
});
await t('restart with a queued pointer: re-dispatch finds it (no second queue/add), keeps start detection, and retracts it if it never starts', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(973); inboxPut(P, id);
    const a1 = mkAdapter(P, { deliveryTimeoutSec: 30 }); const pr = a1.runTurn({ prompt: 'p', msgId: id, meta: {} }); await waitFor(() => srv.threads.get(THREAD).queue.length === 1); a1.close(); await pr;
    const a2 = mkAdapter(P, { deliveryTimeoutSec: 1 }); assert.deepEqual(a2.reconcile({ msgId: id }), { found: false, verified: true });
    P.cd.update(id, (r) => { r.queuedAt = new Date(Date.now() - 5000).toISOString(); return r; });   // the window started before the restart
    const r = await a2.runTurn({ prompt: 'p', msgId: id, meta: {} });
    assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 1, 'no second pointer'); assert.equal(r.status, 'failed'); assert.equal(r.startedAt, null);
    assert.equal(srv.threads.get(THREAD).queue.length, 0, 'retracted'); assert.equal(P.cd.get(id).state, 'retracted');
  } finally { await srv.stop(); }
});
await t('retraction vs authenticated read: a read that lands at the deadline wins (started, never retracted); a read after retraction is refused', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(974); inboxPut(P, id); P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, kind: 'a2a.message' } });
    const { rec, nonce } = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project }); writeFileSync(join(inboxRootFor(P.project), 'session-prompts', `${id}.txt`), 'hello');
    P.cd.update(id, (r) => { r.state = 'queued'; r.submissionId = 'gone'; r.queuedAt = new Date().toISOString(); return r; });
    assert.equal(mcpCall(P.project, 'a2a_read', { id: id.slice(0, 20), nonce }, { turnId: 'T-late' }).isError, false);   // the item already left the queue and the session read it
    const a = mkAdapter(P); const c = await CodexRpc.connect(sock); const r = await a.retract(c, { threadId: THREAD, socket: sock }, rec, id, (o) => ({ status: 'failed', ...o }), null); c.close();
    assert.equal(r.status, 'pending'); assert.equal(r.turnId, 'T-late'); assert.equal(P.cd.get(id).state, 'started');
    const id2 = hex(975); inboxPut(P, id2); P.ib.stage(id2, 'classified'); P.ib.stage(id2, 'queued', { verdict: { wake: true, kind: 'a2a.message' } });
    const e2 = P.cd.ensure({ msgId: id2, threadId: THREAD, project: P.project }); writeFileSync(join(inboxRootFor(P.project), 'session-prompts', `${id2}.txt`), 'x');
    P.cd.update(id2, (r2) => { r2.state = 'retracted'; return r2; });
    const late = mcpCall(P.project, 'a2a_read', { id: id2.slice(0, 20), nonce: e2.nonce }, { turnId: 'T2' }); assert.equal(late.isError, true);
  } finally { await srv.stop(); }
});
await t('register: one identity per Codex thread (a second agent cannot bind the same thread); the printed MCP config escapes the project path', async () => {
  const sock = newSock(); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} } });
  try {
    freeThread(THREAD); const A = mkProject({ register: false, wake: { harness: 'codex-session' } }); const B = mkProject({ register: false, wake: { harness: 'codex-session' } });
    const r1 = await run([BRIDGE, 'register', '--harness', 'codex', '--project', A.project, '--thread-id', THREAD, '--socket', sock, '--no-start']); assert.equal(r1.status, 0, r1.stderr);
    const toml = JSON.parse(r1.stdout).mcpConfig; assert.ok(toml.includes(`"--project", ${JSON.stringify(A.project)}`)); assert.match(toml, /env = \{ A2A_BRIDGE_DIR = /);
    const r2 = await run([BRIDGE, 'register', '--harness', 'codex', '--project', B.project, '--thread-id', THREAD, '--socket', sock, '--no-start', '--takeover']); assert.equal(r2.status, 2); assert.match(r2.stderr, /already registered for another agent/);
    assert.equal(new BridgeStore().entryFor(B.selfHex), null);
  } finally { await srv.stop(); }
});

console.log('\n── stamped answers (identity binding + delivery cycle) and the adapter contract ──');
const bindProject = (P, o = {}) => writeFileSync(join(P.project, '.claude/agent/binding.json'), JSON.stringify({ id: P.selfHex, host: 'h', os_principal: 'u', adapter: 'codex-cli', native_ref: THREAD, workspace: P.project, state_root: P.project, created: new Date().toISOString(), state: 'active', epoch: 1, ...o }));
await t('stamped answer: under an active binding the MCP reply carries owner + epoch + cycle and is relayed once', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); bindProject(P);
  const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, onTurnStart: modelFor(P.project) });
  try {
    const w = await startWorker(P); const id = queue(P, 7, 'CHALLENGE:stamped'); await settleAll(w, P);
    assert.equal(P.sent().filter((s) => JSON.stringify(s).includes('ANSWER(stamped)')).length, 1, 'relayed once');
    const a = JSON.parse(readFileSync(join(inboxRootFor(P.project), 'session-answers', `${id}.json`), 'utf-8'));
    assert.equal(a.owner, THREAD); assert.equal(a.epoch, 1); assert.ok(a.cycle && typeof a.cycle.inc === 'string' && a.cycle.gen === 0, JSON.stringify(a.cycle));
    assert.equal(P.cd.get(id).inc, a.cycle.inc);
  } finally { await srv.stop(); }
});
await t('stamped answer: a binding owned by another session, or a released binding, refuses the MCP reply as "no such message" (2)', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock });
  const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(980); P.ib.put({ id, type: 'dm', from: PEER, to: P.selfHex, body: '{}', wrap_created_at: 1 }, { route: 'live' });
    const put = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project }); writeFileSync(join(inboxRootFor(P.project), 'session-prompts', `${id}.txt`), 'prompt');
    const nonce = put.rec.nonce; const call = (n, args) => mcpCall(P.project, n, args, { turnId: 'turn-1' });
    const p = { id: id.slice(0, 20), nonce };
    P.ib.update(id, (r) => { r.state = 'dispatched'; return r; }); const rd0 = call('a2a_read', p); assert.ok(!rd0.isError, rd0.text);
    bindProject(P, { native_ref: 'some-other-session' }); const r1 = call('a2a_reply', { ...p, text: 'x' }); assert.ok(r1.isError); assert.match(r1.text, /no such message/);
    bindProject(P, { state: 'released' }); const r2 = call('a2a_reply', { ...p, text: 'x' }); assert.ok(r2.isError); assert.match(r2.text, /no such message/);
    assert.ok(!existsSync(join(inboxRootFor(P.project), 'session-answers', `${id}.json`)), 'nothing recorded');
  } finally { await srv.stop(); }
});
await t('stamped answer: an UNSTAMPED answer under a binding, and an answer of a PREVIOUS cycle, are never read as the answer (stale), and a new cycle clears them', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); bindProject(P);
  const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(981); P.ib.put({ id, type: 'dm', from: PEER, to: P.selfHex, body: '{}', wrap_created_at: 1 }, { route: 'live' });
    const put = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project }); const ad = mkAdapter(P); const af = ad.answerPath(id);
    writeFileSync(af, JSON.stringify({ text: 'FORGED', repliedAt: 'x' })); assert.equal(ad.readAnswer(id), null, 'unstamped answer under a binding'); assert.equal(ad.kindOf(id), 'stale');
    rmSync(af);
    writeFileSync(af, JSON.stringify({ text: 'OLD', owner: THREAD, epoch: 1, cycle: { inc: put.rec.inc, gen: 0, tok: null, owner: null } })); assert.equal(ad.readAnswer(id).text, 'OLD', 'same cycle: live');
    P.cd.update(id, (r) => { r.gen = 1; r.cycle = 2; r.state = 'closed'; return r; }); assert.equal(ad.readAnswer(id), null, 'previous cycle: stale'); assert.equal(ad.kindOf(id), 'stale');
  } finally { await srv.stop(); }
});
await t('adapter contract: a guard refusal before the queue add is a definite `held` (nothing sent); a refusal while waiting is `held` + ambiguous; registry/contract view is conformant', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(982); inboxPut(P, id);
    const r1 = await mkAdapter(P).runTurn({ prompt: 'p', msgId: id, meta: {}, guard: () => false });
    assert.equal(r1.status, 'held'); assert.ok(!r1.ambiguous); assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 0);
    let n = 0; const id2 = hex(983); inboxPut(P, id2);
    const r2 = await mkAdapter(P, { deliveryTimeoutSec: 30 }).runTurn({ prompt: 'p', msgId: id2, meta: {}, guard: () => ++n <= 3 });   // passes the three pre-send checks (start, before the write-ahead, right before the add), then refuses while waiting
    assert.equal(r2.status, 'held'); assert.equal(r2.ambiguous, true); assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 1);
    const v = contractView('codex-session', mkAdapter(P), { readFile: () => '' }); assert.deepEqual(v.problems, []);
    assert.deepEqual(v.shim().capabilities(), HARNESSES['codex-session'].capabilities);
  } finally { await srv.stop(); }
});

console.log('\n── binding gate, unproven retraction, wait fencing, safe prune, durability, fail-closed ──');
await t('P1-a: after a revoke / rebind a registered thread can neither read plaintext nor register; registration is refused up front', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); bindProject(P);
  const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(990); P.ib.put({ id, type: 'dm', from: PEER, to: P.selfHex, body: '{}', wrap_created_at: 1 }, { route: 'live' });
    const put = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project }); writeFileSync(join(inboxRootFor(P.project), 'session-prompts', `${id}.txt`), 'SECRET-PLAINTEXT');
    P.ib.update(id, (r) => { r.state = 'dispatched'; return r; }); const p = { id: id.slice(0, 20), nonce: put.rec.nonce };
    for (const b of [{ state: 'revoked' }, { native_ref: 'some-other-session' }, { state: 'released' }]) {
      bindProject(P, b); const rd = mcpCall(P.project, 'a2a_read', p, { turnId: 'T1' }); assert.ok(rd.isError, JSON.stringify(b)); assert.ok(!String(rd.text).includes('SECRET-PLAINTEXT')); assert.match(rd.text, /no such message/);
    }
    bindProject(P); assert.ok(!mcpCall(P.project, 'a2a_read', p, { turnId: 'T1' }).isError, 'active owner still reads');
    freeThread(THREAD); bindProject(P, { native_ref: 'some-other-session' });
    const r = await run([BRIDGE, 'register', '--harness', 'codex', '--project', P.project, '--thread-id', THREAD, '--socket', sock, '--no-start']);
    assert.equal(r.status, 2); assert.match(r.stderr, /not active or is bound to another session/); assert.equal(new BridgeStore().entryFor(P.selfHex)?.harness === 'codex', false, 'nothing registered');
    bindProject(P, { state: 'revoked' }); const r2 = await run([BRIDGE, 'register', '--harness', 'codex', '--project', P.project, '--thread-id', THREAD, '--socket', sock, '--no-start']); assert.equal(r2.status, 2);
  } finally { await srv.stop(); }
});
await t('P1-b: a failed deletion plus empty history polls is NOT proof of non-execution: never `retracted`, no new pointer, outcome timeout (-> ambiguous)', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(991); inboxPut(P, id);
    const a1 = mkAdapter(P, { deliveryTimeoutSec: 30 }); const pr = a1.runTurn({ prompt: 'p', msgId: id, meta: {} }); await waitFor(() => srv.threads.get(THREAD).queue.length === 1); a1.close(); await pr;
    srv.vanishQueue(THREAD);   // the item left the queue; it is not in any turn either (history lag / removed by someone else)
    P.cd.update(id, (r) => { r.queuedAt = new Date(Date.now() - 5000).toISOString(); return r; });
    const r = await mkAdapter(P, { deliveryTimeoutSec: 1 }).runTurn({ prompt: 'p', msgId: id, meta: {} });
    assert.equal(r.status, 'timeout'); assert.equal(r.startedAt, null); assert.match(r.error, /UNKNOWN/);
    assert.notEqual(P.cd.get(id).state, 'retracted'); assert.equal(P.cd.get(id).state, 'queued');
    assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 1, 'no second pointer');
  } finally { await srv.stop(); }
});
await t('P1-c: close() cancels answer waits; an old waiter never tombstones a successor cycle (E_FENCE) and keeps its own cycle stamp', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); bindProject(P);
  const id = hex(992); inboxPut(P, id); const put = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project });
  const fence = { inc: put.rec.inc, gen: 0, tok: null, owner: null };
  // (1) close() cancels the wait and writes nothing
  const a1 = mkAdapter(P, { answerTimeoutSec: 30 }); const w1 = a1.awaitAnswer({ msgId: id, timeoutMs: 30000, delivery: fence }); await sleep(50); a1.close();
  const r1 = await w1; assert.equal(r1.status, 'cancelled'); assert.ok(!existsSync(a1.answerPath(id)), 'no tombstone written by a closed adapter');
  // (2) the cycle moved on while the wait ran: the old waiter is fenced and the successor cycle is untouched
  const a2 = mkAdapter(P, { answerTimeoutSec: 1 }); const w2 = a2.awaitAnswer({ msgId: id, timeoutMs: 1000, delivery: fence });
  P.cd.update(id, (r) => { r.gen = 1; r.cycle = 2; r.state = 'sending'; return r; });
  await assert.rejects(w2, (e) => e.code === 'E_FENCE'); assert.ok(!existsSync(a2.answerPath(id)), 'successor cycle not tombstoned'); assert.equal(P.cd.get(id).state, 'sending', 'successor record not closed');
  // (3) with the cycle intact the tombstone carries the ORIGINAL fence stamp
  const id3 = hex(993); inboxPut(P, id3); const p3 = P.cd.ensure({ msgId: id3, threadId: THREAD, project: P.project });
  const a3 = mkAdapter(P, { answerTimeoutSec: 1 }); const r3 = await a3.awaitAnswer({ msgId: id3, timeoutMs: 1000, delivery: { inc: p3.rec.inc, gen: 0, tok: null, owner: null } });
  assert.equal(r3.status, 'timeout'); const tomb = JSON.parse(readFileSync(a3.answerPath(id3), 'utf-8')); assert.equal(tomb.tombstone, true); assert.equal(tomb.inc, p3.rec.inc); assert.equal(tomb.gen, 0); assert.equal(P.cd.get(id3).state, 'closed');
});
await t('P1-d: prune never follows a symlinked prompts/answers directory (nothing outside the project is deleted); a real layout still prunes', async () => {
  const P = mkProject({ register: false }); const root = inboxRootFor(P.project); const out = join(P.base, 'outside'); mkdirSync(out);
  const id = hex(994); P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project }); P.cd.update(id, (r) => { r.state = 'closed'; r.updatedAt = '2020-01-01T00:00:00.000Z'; return r; });
  writeFileSync(join(out, `${id}.txt`), 'precious'); writeFileSync(join(out, `${id}.json`), 'precious');
  rmSync(join(root, 'session-prompts'), { recursive: true }); symlinkSync(out, join(root, 'session-prompts'));
  assert.equal(P.cd.prune(7, () => false), 0, 'refused'); assert.ok(existsSync(join(out, `${id}.txt`)) && existsSync(join(out, `${id}.json`)), 'outside files untouched'); assert.ok(P.cd.get(id), 'record kept');
  rmSync(join(root, 'session-prompts')); mkdirSync(join(root, 'session-prompts'), { mode: 0o700 });
  rmSync(join(root, 'session-answers'), { recursive: true }); symlinkSync(out, join(root, 'session-answers'));
  assert.equal(P.cd.prune(7, () => false), 0, 'refused'); assert.ok(existsSync(join(out, `${id}.json`)), 'answers symlink not followed');
  rmSync(join(root, 'session-answers')); mkdirSync(join(root, 'session-answers'), { mode: 0o700 }); writeFileSync(join(root, 'session-answers', `${id}.json`), '{}'); writeFileSync(join(root, 'session-prompts', `${id}.txt`), 'x');
  assert.equal(P.cd.prune(7, () => false), 1); assert.equal(P.cd.get(id), null); assert.ok(!existsSync(join(root, 'session-answers', `${id}.json`)) && !existsSync(join(root, 'session-prompts', `${id}.txt`)));
});
await t('P2: a genuine directory-fsync failure (EIO) propagates from the durable record write; the real primitive works otherwise', async () => {
  const P = mkProject({ register: false }); const id = hex(995);
  const old = _setDirSyncForTest(() => { throw Object.assign(new Error('boom'), { code: 'EIO' }); });
  try { assert.throws(() => P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project }), (e) => e.code === 'EIO'); } finally { _setDirSyncForTest(old); }
  const put = P.cd.ensure({ msgId: hex(996), threadId: THREAD, project: P.project }); assert.equal(put.created, true);
  // P2-1: the record exists (renamed) but its dir fsync failed: a RETRY must re-prove durability instead of returning the existing record
  const old2 = _setDirSyncForTest(() => { throw Object.assign(new Error('boom'), { code: 'EIO' }); });
  try { assert.throws(() => P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project }), (e) => e.code === 'EIO', 'retry re-fsyncs and fails again'); } finally { _setDirSyncForTest(old2); }
  assert.equal(P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project }).created, false, 'with a working fsync the retry succeeds');
});
await t('opus nit: a new delivery cycle removes the stale answer/tombstone under the answer lock', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(997); inboxPut(P, id); const put = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project }); const ad = mkAdapter(P, { deliveryTimeoutSec: 1 }); const af = ad.answerPath(id);
    P.cd.update(id, (r) => { r.state = 'closed'; return r; }); writeFileSync(af, JSON.stringify({ tombstone: true, closedAt: 'x', inc: put.rec.inc, gen: 0 }));
    // behavioural: the cleanup goes through the adapter's answer lock (a failing lock keeps the cycle where it was and sends nothing) ...
    let locked = 0; ad.lockAnswer = () => { locked++; throw Object.assign(new Error('lock timeout'), { code: 'E_LOCK' }); };
    const bad = await ad.runTurn({ prompt: 'p', msgId: id, meta: {} });
    assert.equal(locked, 1); assert.equal(bad.status, 'failed'); assert.equal(bad.startedAt, null); assert.match(bad.error, /stale_answer_cleanup_failed/);
    assert.equal(P.cd.get(id).cycle, 1, 'cycle NOT advanced while the stale occupant could not be cleared'); assert.equal(P.cd.get(id).state, 'closed'); assert.ok(existsSync(af), 'tombstone still there');
    assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 0, 'nothing sent');
    // ... and once the lock works the next attempt clears it and advances the cycle
    delete ad.lockAnswer; await ad.runTurn({ prompt: 'p', msgId: id, meta: {} }); assert.notEqual(ad.kindOf(id), 'tombstone', 'stale tombstone cleared for the new cycle'); assert.ok(!existsSync(af));
    assert.equal(P.cd.get(id).cycle, 2); assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 1);
  } finally { await srv.stop(); }
});
await t('opus must-fix: an answer-lock failure while closing the window is a definite timeout (record not closed, no tombstone), never a dropped waiter', async () => {
  const P = mkProject({ register: false }); const id = hex(1030); inboxPut(P, id); const put = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project });
  const a = mkAdapter(P, {}); const af = a.answerPath(id); const fence = { inc: put.rec.inc, gen: 0, tok: null, owner: null };
  a.lockAnswer = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
  const r = await a.awaitAnswer({ msgId: id, timeoutMs: 200, delivery: fence });
  assert.equal(r.status, 'timeout'); assert.match(r.error, /could not be closed/); assert.ok(!existsSync(af), 'no tombstone could be written'); assert.equal(P.cd.get(id).state, 'sending', 'record not closed');
  delete a.lockAnswer; const r2 = await a.awaitAnswer({ msgId: id, timeoutMs: 200, delivery: fence });
  assert.equal(r2.status, 'timeout'); assert.ok(existsSync(af), 'with a working lock the window closes normally'); assert.equal(P.cd.get(id).state, 'closed');
});
await t('P1-1: a lost queue/add response is ambiguous (never resent) even if the accepted item has already dequeued; a definite rejection is still safely retried', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(1001); inboxPut(P, id); srv.dropAddResponse = true;
    const r1 = await mkAdapter(P).runTurn({ prompt: 'p', msgId: id, meta: {} });
    assert.equal(r1.status, 'timeout'); assert.equal(r1.startedAt, null); assert.match(r1.error, /UNKNOWN/);
    srv.dropAddResponse = false; srv.vanishQueue(THREAD);   // the accepted item left the queue; the history does not show it (yet)
    const r2 = await mkAdapter(P).runTurn({ prompt: 'p', msgId: id, meta: {} });
    assert.equal(r2.status, 'timeout'); assert.match(r2.error, /UNKNOWN/);
    assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 1, 'never a second pointer'); assert.notEqual(P.cd.get(id).state, 'retracted');
    // the same lost response, but the item is still in the queue: it is found and tracked normally (no resend)
    const id2 = hex(1002); inboxPut(P, id2); srv.dropAddResponse = true; await mkAdapter(P).runTurn({ prompt: 'p', msgId: id2, meta: {} }); srv.dropAddResponse = false;
    P.cd.update(id, (r) => { r.state = 'closed'; return r; });   // free the single outstanding slot of the session
    P.ib.update(id, (r) => { r.state = 'review'; return r; });
    const r3 = await mkAdapter(P, { deliveryTimeoutSec: 1 }).runTurn({ prompt: 'p', msgId: id2, meta: {} });
    assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 2, 'only the second message\'s own add'); assert.equal(r3.startedAt, null); assert.equal(P.cd.get(id2).state, 'retracted', 'found in the queue and retracted by id');
  } finally { await srv.stop(); }
});
await t('P1-2: prune never deletes through a forged record (path components in msgId, msgId != file name); forged and genuine names are handled apart', async () => {
  const P = mkProject({ register: false }); const root = inboxRootFor(P.project); const victim = join(dirname(root), 'victim');
  writeFileSync(`${victim}.txt`, 'precious'); writeFileSync(`${victim}.json`, 'precious');
  const old = '2020-01-01T00:00:00.000Z'; const fileId = hex(1010);
  writeFileSync(join(root, 'codex-deliveries', `${fileId}.json`), JSON.stringify({ msgId: '../../victim', threadId: THREAD, project: P.project, state: 'closed', updatedAt: old }));
  const id2 = hex(1011); writeFileSync(join(root, 'codex-deliveries', `${id2}.json`), JSON.stringify({ msgId: hex(1012), threadId: THREAD, project: P.project, state: 'closed', updatedAt: old }));
  assert.equal(P.cd.prune(7, () => false), 0, 'nothing pruned'); assert.ok(existsSync(`${victim}.txt`) && existsSync(`${victim}.json`), 'files outside the directories are untouched');
  assert.ok(existsSync(join(root, 'codex-deliveries', `${fileId}.json`)) && existsSync(join(root, 'codex-deliveries', `${id2}.json`)), 'forged records are left alone');
});
await t('opus nit (a): prune locks through its OWN root (a moved project path is never rebuilt) and keeps the record when the answer cannot be removed (no orphan)', async () => {
  const P = mkProject({ register: false }); const root = inboxRootFor(P.project); const old = '2020-01-01T00:00:00.000Z';
  const id = hex(1013); P.cd.ensure({ msgId: id, threadId: THREAD, project: join(P.base, 'moved', 'project') });
  P.cd.update(id, (r) => { r.state = 'closed'; r.updatedAt = old; return r; }); writeFileSync(join(root, 'session-answers', `${id}.json`), '{}'); writeFileSync(join(root, 'session-prompts', `${id}.txt`), 'x');
  assert.equal(P.cd.prune(7, () => false), 1); assert.equal(P.cd.get(id), null); assert.ok(!existsSync(join(root, 'session-answers', `${id}.json`))); assert.ok(!existsSync(join(P.base, 'moved')), 'no a2a tree rebuilt at the record\'s project path');
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    const id2 = hex(1014); P.cd.ensure({ msgId: id2, threadId: THREAD, project: P.project }); P.cd.update(id2, (r) => { r.state = 'closed'; r.updatedAt = old; return r; });
    writeFileSync(join(root, 'session-answers', `${id2}.json`), '{}'); writeFileSync(join(root, 'session-prompts', `${id2}.txt`), 'x');
    const locks = P.ib.dirs.locks; chmodSync(locks, 0o500);   // the answer lock cannot be taken
    try { assert.equal(P.cd.prune(7, () => false), 0); } finally { chmodSync(locks, 0o700); }
    assert.ok(P.cd.get(id2), 'delivery record kept'); assert.ok(existsSync(join(root, 'session-answers', `${id2}.json`)), 'answer not orphaned'); assert.ok(existsSync(join(root, 'session-prompts', `${id2}.txt`)));
    assert.equal(P.cd.prune(7, () => false), 1, 'the next prune retries and completes'); assert.equal(P.cd.get(id2), null);
  }
});
await t('P1-3: a revoke/rebind that lands while the delivery lock is held (before or after it) never returns plaintext and never records a read', async () => {
  const P = mkProject({ register: true }); bindProject(P); const store = new BridgeStore();
  const id = hex(1020); inboxPut(P, id); const put = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project });
  writeFileSync(join(inboxRootFor(P.project), 'session-prompts', `${id}.txt`), 'SECRET-PLAINTEXT'); P.ib.update(id, (r) => { r.state = 'dispatched'; return r; });
  const mk = () => { const a = authorizeCall({ project: P.project, meta: { 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: 'T1' } }, id: id.slice(0, 20), nonce: put.rec.nonce, store }); assert.ok(a.ok); return a; };
  for (const when of ['during', 'after']) {
    bindProject(P); const auth = mk(); const orig = auth.cd.update.bind(auth.cd);
    auth.cd.update = (...a) => { if (when === 'during') bindProject(P, { state: 'revoked' }); const r = orig(...a); if (when === 'after') bindProject(P, { native_ref: 'some-other-session' }); return r; };
    const rd = readMessage(auth); assert.equal(rd.ok, false, when); assert.ok(!JSON.stringify(rd).includes('SECRET-PLAINTEXT'), when);
    if (when === 'during') assert.equal(P.cd.get(id).readTurnId, undefined, 'no read recorded for a revoked caller');
  }
  bindProject(P); assert.equal(P.cd.update(id, (r) => { r.readTurnId = undefined; return r; }).readTurnId, undefined); assert.equal(readMessage(mk()).ok, true, 'the active owner still reads');
});
await t('P1-4: unregister marks a delivery `retracted` only when the daemon confirmed OUR deletion (failed delete / deleted:false stay held, no new pointer allowed)', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(1040); inboxPut(P, id); const a = mkAdapter(P, { deliveryTimeoutSec: 30 }); const pr = a.runTurn({ prompt: 'p', msgId: id, meta: {} }); await waitFor(() => srv.threads.get(THREAD).queue.length === 1); a.close(); await pr;
    const e = { threadId: THREAD, socket: sock, project: P.project };
    for (const mode of ['error', 'false']) {
      srv.deleteMode = mode; assert.equal(await retractCodexQueued(P.project, e), 0, mode); assert.equal(P.cd.get(id).state, 'queued', `${mode}: not retracted`); assert.equal(srv.threads.get(THREAD).queue.length, 1);
    }
    srv.vanishQueue(THREAD); srv.deleteMode = null; assert.equal(await retractCodexQueued(P.project, e), 0, 'not in the queue: unproven'); assert.equal(P.cd.get(id).state, 'queued');
    const id2 = hex(1041); inboxPut(P, id2); P.cd.update(id, (r) => { r.state = 'closed'; return r; }); P.ib.update(id, (r) => { r.state = 'review'; return r; });
    const a2 = mkAdapter(P, { deliveryTimeoutSec: 30 }); const pr2 = a2.runTurn({ prompt: 'p', msgId: id2, meta: {} }); await waitFor(() => srv.threads.get(THREAD).queue.length === 1); a2.close(); await pr2;
    assert.equal(await retractCodexQueued(P.project, e), 1); assert.equal(P.cd.get(id2).state, 'retracted'); assert.equal(srv.threads.get(THREAD).queue.length, 0);
  } finally { await srv.stop(); }
});
await t('opus nit: worker owned() fails closed when the claim cannot be read; doctor uses bridgeRoot() instead of a home-grown path', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const w = await startWorker(P); let owned = null; w.adapter.runTurn = async (a) => { owned = a.owned; return { status: 'busy', error: 'x', turnId: a.msgId }; };
    queue(P, 41, 'x'); await w.drain(); await w.pump(); await waitFor(() => owned);
    assert.equal(typeof owned, 'function'); const orig = w.ib.get.bind(w.ib); w.ib.get = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
    assert.equal(owned(), false, 'a read error is not "still owned"'); w.ib.get = orig;
  } finally { await srv.stop(); }
  // doctor stays a STATIC assertion on purpose: no hermetic behavioural difference exists (the bridge dir is env-selected in every test, so a HOME-derived path
  // and bridgeRoot() resolve identically unless HOME itself is the variable under test).
  const doc = readFileSync(join(REPO, 'lib/a2a-doctor.mjs'), 'utf-8'); assert.ok(/resolve\(bridgeRoot\(\), 'registry\.json'\)/.test(doc)); assert.ok(!/process\.env\.HOME \|\| ''/.test(doc), 'no HOME-based bridge path');
});

await t('ownership lost while the write-ahead update is blocked -> zero queue/add, record stays unproven (never resent), definite refusal', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(1100); inboxPut(P, id); let lost = false; const a = mkAdapter(P); const orig = a.cd.update.bind(a.cd);
    a.cd.update = (...x) => { const r = orig(...x); if (r && r.addAttempted) lost = true; return r; };   // the claim is taken over while the write-ahead is (slowly) written
    const r1 = await a.runTurn({ prompt: 'p', msgId: id, meta: {}, owned: () => !lost });
    assert.equal(r1.status, 'held'); assert.equal(r1.startedAt, null); assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 0);
    assert.equal(P.cd.get(id).addAttempted, true, 'left unproven');
    const r2 = await mkAdapter(P).runTurn({ prompt: 'p', msgId: id, meta: {} }); assert.equal(r2.status, 'timeout'); assert.match(r2.error, /UNKNOWN/); assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 0, 'never resent');
    // same for the worker guard (binding change)
    const id2 = hex(1101); inboxPut(P, id2); P.cd.update(id, (r) => { r.state = 'closed'; return r; }); P.ib.update(id, (r) => { r.state = 'review'; return r; }); let g = true; const b = mkAdapter(P); const o2 = b.cd.update.bind(b.cd);
    b.cd.update = (...x) => { const r = o2(...x); if (r && r.addAttempted) g = false; return r; };
    const r3 = await b.runTurn({ prompt: 'p', msgId: id2, meta: {}, guard: () => g }); assert.equal(r3.status, 'held'); assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 0);
  } finally { await srv.stop(); }
});
await t('ownership lost while the retraction lookup runs -> zero queue/delete, pointer left queued for the next owner', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(1102); inboxPut(P, id); let lost = false; let after = Infinity; const a = mkAdapter(P, { deliveryTimeoutSec: 1 });
    const orig = CodexRpc.prototype.request;
    CodexRpc.prototype.request = function (m, ...x) { if (m === 'thread/queue/list' && Date.now() > after) lost = true; return orig.call(this, m, ...x); };
    try {
      const pr = a.runTurn({ prompt: 'p', msgId: id, meta: {}, owned: () => !lost });
      await waitFor(() => srv.threads.get(THREAD).queue.length === 1); P.cd.update(id, (r) => { r.submissionId = 'unknown'; return r; });   // lookup by clientUserMessageId is needed
      after = Date.parse(P.cd.get(id).queuedAt) + 1000; const r = await pr;
      assert.ok(['held', 'failed'].includes(r.status)); assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/delete').length, 0, 'no delete after ownership was lost');
      assert.equal(srv.threads.get(THREAD).queue.length, 1); assert.equal(P.cd.get(id).state, 'queued');
    } finally { CodexRpc.prototype.request = orig; }
  } finally { await srv.stop(); }
});
await t('a rebind drops a stale CODEX registration (threadId) and reconcile stops/restarts its worker for the new binding', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); bindProject(P);
  const OTHER = '01a23da9-1878-7880-b4bf-aaaaaaaaaaaa';
  // (a) IdentityStore: the rebind away from THREAD removes the codex registration
  new IdentityStore(join(TMP, 'idroot'))._dropStaleRegistration({ id: P.selfHex }, THREAD); assert.equal(new BridgeStore().entryFor(P.selfHex), null, 'codex registration dropped');
  // (b) Bridge.reconcile: a stale codex entry (binding now belongs to OTHER) is dropped and its children stopped; a re-registration for the new thread replaces the old children
  new BridgeStore().mutateRegistry((r) => { r.sessions[P.selfHex] = { harness: 'codex', project: P.project, threadId: THREAD, socket: sock, registeredAt: new Date().toISOString() }; });
  const killed = []; const fake = (tag) => { const o = { restarts: 0, next: 0 }; o.proc = { kill: () => { killed.push(tag); o.proc = null; } }; return o; };   // the fake exits at once
  const b = new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false }); b.ensure = () => {};
  b.children.set(P.selfHex, { project: P.project, native: THREAD, daemon: fake('d'), worker: fake('w') });
  bindProject(P, { native_ref: OTHER }); b.reconcile();
  assert.equal(new BridgeStore().entryFor(P.selfHex), null, 'stale codex registration dropped'); assert.deepEqual(killed.sort(), ['d', 'w']); assert.ok(!b.children.has(P.selfHex));
  killed.length = 0; bindProject(P, { native_ref: OTHER });
  new BridgeStore().mutateRegistry((r) => { r.sessions[P.selfHex] = { harness: 'codex', project: P.project, threadId: OTHER, socket: sock, registeredAt: new Date().toISOString() }; });
  b.children.set(P.selfHex, { project: P.project, native: THREAD, daemon: fake('d'), worker: fake('w') }); b.reconcile();
  assert.deepEqual(killed.sort(), ['d', 'w'], 'the old worker (previous owner) is stopped'); assert.equal(b.children.get(P.selfHex).native, OTHER, 'fresh children for the new thread');
  assert.ok(new BridgeStore().entryFor(P.selfHex), 'the new registration stays');
});
await t('restart cleanup never unlinks through a symlinked session-answers directory', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(1103); inboxPut(P, id); const put = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project }); P.cd.update(id, (r) => { r.state = 'closed'; return r; });
    const root = inboxRootFor(P.project); const out = join(P.base, 'outside'); mkdirSync(out); const victim = join(out, `${id}.json`); writeFileSync(victim, JSON.stringify({ tombstone: true, closedAt: 'x' }));
    rmSync(join(root, 'session-answers'), { recursive: true }); symlinkSync(out, join(root, 'session-answers'));
    const r = await mkAdapter(P).runTurn({ prompt: 'p', msgId: id, meta: {} });
    assert.ok(existsSync(victim), 'the file outside the state root is untouched'); assert.match(r.error, /stale_answer_cleanup_failed/); assert.equal(P.cd.get(id).cycle, put.rec.cycle, 'cycle not advanced'); assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 0);
  } finally { await srv.stop(); }
});
await t('a connection already closed after the thread check is replaced BEFORE the write-ahead; a close before the write clears the flag (nothing sent)', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  const origConnect = CodexRpc.connect; let mode = 'first';
  CodexRpc.connect = async (...x) => {
    const c = await origConnect.apply(CodexRpc, x);
    if (mode === 'first') mode = 'ok'; else if (mode !== 'all') return c;
    const oreq = c.request.bind(c); c.request = async (m, ...y) => { if (mode === 'all' && m === 'thread/queue/add') throw new Error('daemon_connection_closed'); const v = await oreq(m, ...y); if (m === 'thread/read') c.closed = true; return v; };   // "closed" as seen right after the thread check
    return c;
  };
  try {
    const id = hex(1104); inboxPut(P, id); const r1 = await mkAdapter(P, { deliveryTimeoutSec: 1 }).runTurn({ prompt: 'p', msgId: id, meta: {} });
    assert.notEqual(r1.status, 'timeout', r1.error); assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 1, 'sent exactly once over the fresh connection');
    mode = 'all'; const id2 = hex(1105); inboxPut(P, id2); P.cd.update(id, (r) => { r.state = 'closed'; return r; }); P.ib.update(id, (r) => { r.state = 'review'; return r; });
    const r2 = await mkAdapter(P).runTurn({ prompt: 'p', msgId: id2, meta: {} });
    assert.equal(r2.status, 'failed', r2.error); assert.equal(P.cd.get(id2).addAttempted, undefined, 'flag cleared: nothing left this process'); assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 1);
    mode = 'ok'; const r3 = await mkAdapter(P, { deliveryTimeoutSec: 1 }).runTurn({ prompt: 'p', msgId: id2, meta: {} }); assert.notEqual(r3.status, 'timeout', r3.error); assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 2, 'the retry sends');
  } finally { CodexRpc.connect = origConnect; await srv.stop(); }
});
await t('the operator clears an unproven queue-add flag (needs --operator; only a `sending` record with the flag); the next attempt may then send', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(1106); inboxPut(P, id); srv.dropAddResponse = true; await mkAdapter(P).runTurn({ prompt: 'p', msgId: id, meta: {} }); srv.dropAddResponse = false; srv.vanishQueue(THREAD);
    assert.equal(P.cd.get(id).addAttempted, true);
    const cli = (args) => run([join(REPO, 'lib/a2a-bridge.mjs'), ...args]);
    assert.equal((await cli(['codex-clear-add', '--project', P.project, '--msg', id])).status, 2, 'refused without --operator'); assert.equal(P.cd.get(id).addAttempted, true);
    const ok = await cli(['codex-clear-add', '--project', P.project, '--msg', id.slice(0, 16), '--operator']); assert.equal(ok.status, 0, ok.stderr); assert.equal(P.cd.get(id).addAttempted, undefined);
    assert.equal((await clearCodexAddAttempted(P.project, id)).ok, false, 'nothing left to clear'); assert.equal((await clearCodexAddAttempted(P.project, 'zz')).ok, false);
    const r = await mkAdapter(P, { deliveryTimeoutSec: 1 }).runTurn({ prompt: 'p', msgId: id, meta: {} }); assert.notEqual(r.status, 'timeout', r.error); assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/add').length, 2, 'the cleared message is sent again');
  } finally { await srv.stop(); }
});
await t('unregister counts only REAL retractions (a record the session already read is not counted)', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(1107); inboxPut(P, id); const a = mkAdapter(P, { deliveryTimeoutSec: 30 }); const pr = a.runTurn({ prompt: 'p', msgId: id, meta: {} }); await waitFor(() => srv.threads.get(THREAD).queue.length === 1); a.close(); await pr;
    P.cd.update(id, (r) => { r.readTurnId = 'T1'; return r; });
    assert.equal(await retractCodexQueued(P.project, { threadId: THREAD, socket: sock, project: P.project }), 0); assert.equal(P.cd.get(id).state, 'queued', 'a read record is not retracted');
  } finally { await srv.stop(); }
});
await t('prune takes its answer lock with create:false - a missing lock directory is never rebuilt and the record is kept', async () => {
  const P = mkProject({ register: false }); const root = inboxRootFor(P.project); const old = '2020-01-01T00:00:00.000Z';
  const id = hex(1108); P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project }); P.cd.update(id, (r) => { r.state = 'closed'; r.updatedAt = old; return r; }); writeFileSync(join(root, 'session-answers', `${id}.json`), '{}');
  rmSync(P.ib.dirs.locks, { recursive: true, force: true });
  assert.equal(P.cd.prune(7, () => false), 0); assert.ok(!existsSync(P.ib.dirs.locks), 'no lock directory (state tree) created by prune'); assert.ok(P.cd.get(id), 'record kept'); assert.ok(existsSync(join(root, 'session-answers', `${id}.json`)));
});

console.log('\n── operator override, fenced reply, child retirement ──');
await t('a cycle advance between the reply validation and publication is refused (a stale turn never publishes into the successor cycle)', async () => {
  const P = mkProject({ register: true }); const store = new BridgeStore();
  const id = hex(1200); inboxPut(P, id); const put = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project });
  writeFileSync(join(inboxRootFor(P.project), 'session-prompts', `${id}.txt`), 'PROMPT'); P.ib.update(id, (r) => { r.state = 'dispatched'; return r; });
  const auth = authorizeCall({ project: P.project, meta: { 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: 'T1' } }, id: id.slice(0, 20), nonce: put.rec.nonce, store }); assert.ok(auth.ok);
  assert.equal(readMessage(auth).ok, true);
  const og = auth.cd.get.bind(auth.cd); const ou = auth.cd.update.bind(auth.cd); let n = 0; let busy = false;
  auth.cd.get = (m) => { const r = og(m); if (!busy && ++n === 1) { busy = true; ou(m, (x) => { x.gen = (x.gen || 0) + 1; return x; }); busy = false; } return r; };   // the successor cycle starts right after the first read
  const gen0 = og(id).gen; const r = replyMessage(auth, 'STALE ANSWER');
  assert.equal(r.ok, false); assert.equal(r.code, 3); assert.ok(!existsSync(join(inboxRootFor(P.project), 'session-answers', `${id}.json`)), 'nothing published');
  assert.equal(og(id).gen, gen0 + 1);
});
await t('a reply paused between its second read and the publish, whose cycle is then advanced, is refused (3) and never occupies the slot: the successor reply is accepted', async () => {
  const P = mkProject({ register: true }); const store = new BridgeStore();
  const id = hex(1300); inboxPut(P, id); const put = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project });
  writeFileSync(join(inboxRootFor(P.project), 'session-prompts', `${id}.txt`), 'PROMPT'); P.ib.update(id, (r) => { r.state = 'dispatched'; return r; });
  const meta = (t) => ({ 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: t } });
  const auth = authorizeCall({ project: P.project, meta: meta('T1'), id: id.slice(0, 20), nonce: put.rec.nonce, store }); assert.ok(auth.ok); assert.equal(readMessage(auth).ok, true);
  const NONCE2 = 'b'.repeat(24); const og = auth.cd.get.bind(auth.cd); let n = 0;
  auth.cd.get = (m) => { const r = og(m); if (++n === 2) auth.cd.update(m, (x) => { x.gen = (x.gen || 0) + 1; x.nonce = NONCE2; x.nonceHash = sha256(NONCE2); x.readTurnId = undefined; x.turnId = undefined; x.state = 'sending'; return x; }); return r; };   // pause right after the second read (now2): the successor cycle starts
  const af = join(inboxRootFor(P.project), 'session-answers', `${id}.json`);
  const r = replyMessage(auth, 'STALE ANSWER'); assert.equal(r.ok, false); assert.equal(r.code, 3, r.error); assert.ok(!existsSync(af), 'the stale answer never occupies the create-once slot');
  const a2 = authorizeCall({ project: P.project, meta: meta('T2'), id: id.slice(0, 20), nonce: NONCE2, store }); assert.ok(a2.ok, a2.error); assert.equal(readMessage(a2).ok, true);
  const r2 = replyMessage(a2, 'GOOD ANSWER'); assert.equal(r2.ok, true, r2.error); assert.equal(JSON.parse(readFileSync(af, 'utf-8')).text, 'GOOD ANSWER');
});
await t('codex-clear-add is refused while a live worker holds the lease, needs a `sending` record, and clears an inactive ambiguous one once', async () => {
  const P = mkProject({ register: true }); const id = hex(1201); inboxPut(P, id); P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project });
  P.cd.update(id, (r) => { r.state = 'sending'; r.addAttempted = true; return r; });
  P.ib.update(id, (r) => { r.state = 'queued'; return r; }); const claim = P.ib.claimOwned(id, {}); assert.ok(claim, 'claimed by this (live) process');
  const r1 = await clearCodexAddAttempted(P.project, id); assert.equal(r1.ok, false); assert.match(r1.error, /live worker/); assert.equal(P.cd.get(id).addAttempted, true, 'in-flight add untouched');
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf-8' }).stdout | 0;
  P.ib.update(id, (r) => { r.claim.pid = dead; return r; });   // the worker died: the lease is no longer held
  const r2 = await clearCodexAddAttempted(P.project, id); assert.equal(r2.ok, true, r2.error); assert.equal(P.cd.get(id).addAttempted, undefined);
  assert.equal((await clearCodexAddAttempted(P.project, id)).ok, false, 'cleared once');
  // mutation guard: a flag on a record that is not `sending` is never touched
  const id2 = hex(1202); inboxPut(P, id2); P.cd.ensure({ msgId: id2, threadId: THREAD, project: P.project }); P.cd.update(id2, (r) => { r.state = 'queued'; r.addAttempted = true; return r; });
  assert.equal((await clearCodexAddAttempted(P.project, id2)).ok, false); assert.equal(P.cd.get(id2).addAttempted, true);
});
await t('the guard is re-checked right before the retraction delete (owned() stays true, guard flips): zero queue/delete', async () => {
  const sock = newSock(); const P = mkProject({ socket: sock }); const srv = await startFakeAppServer({ socket: sock, threads: { [THREAD]: {} }, autoStart: false });
  try {
    const id = hex(1203); inboxPut(P, id); let g = true; let after = Infinity; const a = mkAdapter(P, { deliveryTimeoutSec: 1 });
    const orig = CodexRpc.prototype.request;
    CodexRpc.prototype.request = function (m, ...x) { if (m === 'thread/queue/list' && Date.now() > after) g = false; return orig.call(this, m, ...x); };
    try {
      const pr = a.runTurn({ prompt: 'p', msgId: id, meta: {}, guard: () => g });
      await waitFor(() => srv.threads.get(THREAD).queue.length === 1); P.cd.update(id, (r) => { r.submissionId = 'unknown'; return r; });
      after = Date.parse(P.cd.get(id).queuedAt) + 1000; const r = await pr;
      assert.equal(r.status, 'held'); assert.equal(srv.calls.filter((c) => c.method === 'thread/queue/delete').length, 0, 'no delete after the guard refused'); assert.equal(srv.threads.get(THREAD).queue.length, 1);
    } finally { CodexRpc.prototype.request = orig; }
  } finally { await srv.stop(); }
});
await t('reconcile replaces children only AFTER the old ones exited (no new process while the old one is dying); a stuck one is SIGKILLed after the bound', async () => {
  const P = mkProject({ register: false }); const OTHER = '01a23da9-1878-7880-b4bf-bbbbbbbbbbbb'; const sock = newSock();
  new BridgeStore().mutateRegistry((r) => { r.sessions[P.selfHex] = { harness: 'codex', project: P.project, threadId: OTHER, socket: sock, registeredAt: new Date().toISOString() }; });
  const sigs = []; const fake = (tag) => { const o = { restarts: 0, next: 0 }; o.proc = { kill: (sg = 'SIGTERM') => sigs.push(`${tag}:${sg}`) }; return o; };   // does NOT exit by itself
  const b = new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false }); const started = []; b.ensure = (pk, c, kind) => { if (c.project === P.project) started.push(`${c.native}:${kind}`); };
  const old = { project: P.project, native: THREAD, daemon: fake('d'), worker: fake('w') }; b.children.set(P.selfHex, old);
  b.reconcile(); assert.deepEqual(sigs.sort(), ['d:SIGTERM', 'w:SIGTERM']); assert.deepEqual(started, [], 'nothing started while the old children are alive'); assert.equal(b.children.get(P.selfHex), old);
  b.reconcile(); assert.deepEqual(started, [], 'still waiting'); assert.equal(sigs.length, 2, 'not re-signalled inside the bound');
  old.retiring = Date.now() - 11000; b.reconcile(); assert.ok(sigs.includes('d:SIGKILL') && sigs.includes('w:SIGKILL'), 'stuck children are killed after the bound'); assert.deepEqual(started, []);
  old.daemon.proc = null; old.worker.proc = null; b.reconcile();
  assert.equal(b.children.get(P.selfHex).native, OTHER); assert.deepEqual(started.sort(), [`${OTHER}:daemon`, `${OTHER}:worker`]);
});

console.log('\n── retirement races, foreign claims ──');
await t('registration A -> B -> A before the old children exited: the retiring children are still awaited, then replaced by fresh ones for A (supervision resumes)', async () => {
  const P = mkProject({ register: false }); const OTHER = '01a23da9-1878-7880-b4bf-bbbbbbbbbbbb'; const sock = newSock();
  const setReg = (tid) => new BridgeStore().mutateRegistry((r) => { r.sessions[P.selfHex] = { harness: 'codex', project: P.project, threadId: tid, socket: sock, registeredAt: new Date().toISOString() }; });
  const fake = () => ({ restarts: 0, next: 0, proc: { kill: () => {} } });
  const b = new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false }); const started = []; b.ensure = (pk, c, kind) => { if (c.project === P.project) started.push(`${c.native}:${kind}`); };
  const old = { project: P.project, native: THREAD, daemon: fake(), worker: fake() }; b.children.set(P.selfHex, old);
  setReg(OTHER); b.reconcile(); assert.ok(old.retiring && old.daemon.disabled && old.worker.disabled);
  setReg(THREAD); b.reconcile(); assert.deepEqual(started, [], 'old children still alive: nothing is started on the disabled ones'); assert.equal(b.children.get(P.selfHex), old);
  old.daemon.proc = null; old.worker.proc = null; b.reconcile();
  const c = b.children.get(P.selfHex); assert.notEqual(c, old, 'replaced'); assert.equal(c.native, THREAD); assert.ok(!c.retiring && !c.daemon.disabled && !c.worker.disabled);
  assert.deepEqual(started.sort(), [`${THREAD}:daemon`, `${THREAD}:worker`], 'supervision resumed for the current native session');
});
await t('retiring children are SIGKILLed once the (configurable) deadline passes, not before', async () => {
  const P = mkProject({ register: false }); const OTHER = '01a23da9-1878-7880-b4bf-bbbbbbbbbbbb';
  new BridgeStore().mutateRegistry((r) => { r.sessions[P.selfHex] = { harness: 'codex', project: P.project, threadId: OTHER, socket: newSock(), registeredAt: new Date().toISOString() }; });
  const sigs = []; const fake = (tag) => ({ restarts: 0, next: 0, proc: { kill: (sg = 'SIGTERM') => sigs.push(`${tag}:${sg}`) } });
  const b = new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false }); b.ensure = () => {}; b.retireKillMs = 150;
  b.children.set(P.selfHex, { project: P.project, native: THREAD, daemon: fake('d'), worker: fake('w') });
  b.reconcile(); b.reconcile(); assert.ok(!sigs.some((x) => x.endsWith('SIGKILL')), 'not before the deadline'); await sleep(200); b.reconcile();
  assert.ok(sigs.includes('d:SIGKILL') && sigs.includes('w:SIGKILL'), JSON.stringify(sigs));
});
await t('the exit of a retiring child triggers a re-reconcile (and is not restarted); a non-retiring child exit does not', async () => {
  const { EventEmitter } = await import('node:events');
  const P = mkProject({ register: false }); const b = new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false }); let rec = 0; b.reconcile = () => { rec++; };
  const procs = []; b.spawn = () => { const p = new EventEmitter(); p.pid = 4242 + procs.length; p.kill = () => {}; procs.push(p); return p; };
  const c = { project: P.project, native: THREAD, retiring: Date.now(), daemon: { restarts: 0, next: 0 }, worker: { restarts: 0, next: 0 } };
  b.ensure(P.selfHex, c, 'daemon', ['sphere-daemon.mjs', 'start']); assert.equal(procs.length, 1); procs[0].emit('exit', 0); await sleep(30);
  assert.equal(rec, 1, 'retiring exit re-runs reconcile'); assert.equal(c.daemon.restarts, 0, 'not restarted'); assert.equal(c.daemon.proc, null);
  const c2 = { project: P.project, native: THREAD, daemon: { restarts: 0, next: 0 }, worker: { restarts: 0, next: 0 } };
  b.ensure(P.selfHex, c2, 'worker', ['a2a-worker.mjs', 'run']); procs[1].emit('exit', 1); await sleep(30); assert.equal(rec, 1, 'ordinary exit: backoff restart, no reconcile'); assert.equal(c2.worker.restarts, 1);
});
await t('codex-clear-add refuses a claim of another host; --force-foreign-claim (with --operator) clears it, a LIVE same-host claim stays refused', async () => {
  const P = mkProject({ register: true }); const id = hex(1310); inboxPut(P, id); P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project });
  P.cd.update(id, (r) => { r.state = 'sending'; r.addAttempted = true; return r; }); P.ib.update(id, (r) => { r.state = 'queued'; return r; }); assert.ok(P.ib.claimOwned(id, {}));
  const r0 = await clearCodexAddAttempted(P.project, id, { forceForeignClaim: true }); assert.equal(r0.ok, false, 'a live claim on THIS host is never overridden'); assert.equal(P.cd.get(id).addAttempted, true);
  P.ib.update(id, (r) => { r.claim.host = 'some-other-host'; return r; });
  assert.equal((await clearCodexAddAttempted(P.project, id)).ok, false, 'default: refused'); assert.equal(P.cd.get(id).addAttempted, true);
  const cli = (args) => spawnSync(process.execPath, [join(REPO, 'lib/a2a-bridge.mjs'), ...args], { encoding: 'utf-8', env: { ...process.env } });
  assert.equal(cli(['codex-clear-add', '--project', P.project, '--msg', id, '--force-foreign-claim']).status, 2, 'the override needs --operator'); assert.equal(P.cd.get(id).addAttempted, true);
  const ok = cli(['codex-clear-add', '--project', P.project, '--msg', id, '--operator', '--force-foreign-claim']); assert.equal(ok.status, 0, ok.stderr); assert.match(ok.stderr, /WARNING/); assert.equal(P.cd.get(id).addAttempted, undefined);
});

console.log('\n── pid-namespace claims, reply rollback, unregister retirement ──');
await t('codex-clear-add: a freshly written claim carries boot and pidns; one from another PID namespace / boot is foreign (refused without --force-foreign-claim), an old-format claim (neither) keeps the host-only fallback', async () => {
  const P = mkProject({ register: true });
  const fresh = (n) => { const id = hex(n); inboxPut(P, id); P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project });
    P.cd.update(id, (r) => { r.state = 'sending'; r.addAttempted = true; return r; }); P.ib.update(id, (r) => { r.state = 'queued'; return r; }); assert.ok(P.ib.claimOwned(id, {})); return id; };
  { const cl = P.ib.get(fresh(1399)).claim; assert.ok('boot' in cl && 'pidns' in cl, 'the claim records boot and pidns'); if (process.platform === 'linux') assert.ok(cl.pidns && cl.boot, 'both are populated on Linux'); }
  for (const [n, patch] of [[1400, { pidns: 'pid:[1]' }], [1401, { boot: 'some-other-boot' }]]) {
    const id = fresh(n);
    P.ib.update(id, (r) => { r.claim.pid = 2 ** 22 + 12345; Object.assign(r.claim, patch); return r; });   // the pid is absent locally, yet the worker may be alive in the other namespace
    assert.equal((await clearCodexAddAttempted(P.project, id)).ok, false, `default refused for ${Object.keys(patch)}`); assert.equal(P.cd.get(id).addAttempted, true);
    assert.equal((await clearCodexAddAttempted(P.project, id, { forceForeignClaim: true })).ok, true, 'the operator override clears it'); assert.equal(P.cd.get(id).addAttempted, undefined);
  }
  { const id = fresh(1402); P.ib.update(id, (r) => { r.claim.pid = 2 ** 22 + 12345; delete r.claim.boot; delete r.claim.pidns; return r; });   // old-format claim: same host, dead pid
    assert.equal((await clearCodexAddAttempted(P.project, id)).ok, true, 'an old-format claim on this host is NOT foreign: a dead pid clears normally'); assert.equal(P.cd.get(id).addAttempted, undefined); }
});
await t('reply: a failed post-check removes OUR OWN published file (code 6), and only ours', async () => {
  const P = mkProject({ register: true }); const store = new BridgeStore();
  const id = hex(1410); inboxPut(P, id); const put = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project });
  writeFileSync(join(inboxRootFor(P.project), 'session-prompts', `${id}.txt`), 'PROMPT'); P.ib.update(id, (r) => { r.state = 'dispatched'; return r; });
  const auth = authorizeCall({ project: P.project, meta: { 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: 'T1' } }, id: id.slice(0, 20), nonce: put.rec.nonce, store }); assert.ok(auth.ok); assert.equal(readMessage(auth).ok, true);
  const af = join(inboxRootFor(P.project), 'session-answers', `${id}.json`); const og = auth.cd.get.bind(auth.cd); let done = false;
  auth.cd.get = (m) => { if (!done && existsSync(af)) { done = true; auth.cd.update(m, (x) => { x.gen = (x.gen || 0) + 1; return x; }); } return og(m); };   // the cycle moves right after our publication
  const r = replyMessage(auth, 'LATE'); assert.equal(r.ok, false); assert.equal(r.code, 6, r.error); assert.ok(!existsSync(af), 'our own invalid file is removed again');
});
await t('reply: a failure AFTER the create-once write is UNCERTAIN (the worker reads answers unlocked and may have relayed it) and never deletes anything outside the answer lock', async () => {
  for (const successor of [false, true]) {
    const P = mkProject({ register: true }); const store = new BridgeStore();
    const id = hex(successor ? 1421 : 1420); inboxPut(P, id); const put = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project });
    writeFileSync(join(inboxRootFor(P.project), 'session-prompts', `${id}.txt`), 'PROMPT'); P.ib.update(id, (r) => { r.state = 'dispatched'; return r; });
    const auth = authorizeCall({ project: P.project, meta: { 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: 'T1' } }, id: id.slice(0, 20), nonce: put.rec.nonce, store }); assert.ok(auth.ok); assert.equal(readMessage(auth).ok, true);
    const af = join(inboxRootFor(P.project), 'session-answers', `${id}.json`); const og = auth.cd.get.bind(auth.cd);
    // the locked step fails right after the write; when `successor`, a successor cycle has already published its own answer by the time the failure surfaces
    auth.cd.get = (m) => { if (existsSync(af)) { if (successor) { try { rmSync(af); writeFileSync(af, '{"successor":1}'); } catch {} } throw Object.assign(new Error('EIO'), { code: 'EIO' }); } return og(m); };
    const r = replyMessage(auth, 'ANSWER'); assert.equal(r.ok, false); assert.equal(r.code, 6, r.error); assert.match(r.error, /UNCERTAIN/);
    assert.ok(existsSync(af), 'nothing is deleted after the write was visible'); if (successor) assert.equal(readFileSync(af, 'utf-8'), '{"successor":1}', 'the successor answer is untouched');
  }
});
await t('codex deliveries: a symlinked codex-deliveries directory is refused for construction and writes, and nothing is created outside the state root', async () => {
  const P = mkProject({ register: false }); const root = inboxRootFor(P.project); const out = join(P.base, 'outside'); mkdirSync(out);
  rmSync(join(root, 'codex-deliveries'), { recursive: true }); symlinkSync(out, join(root, 'codex-deliveries'));
  writeFileSync(join(out, `${hex(1429)}.json`), JSON.stringify({ msgId: hex(1429), planted: true }));
  const refused = new CodexDeliveries(root); assert.ok(refused.refused, 'construction records the refusal instead of throwing or following the link');
  assert.equal(refused.get(hex(1429)), null, 'a record behind the symlink is never read'); assert.deepEqual(refused.byPrefix(hex(1429).slice(0, 20)), []); assert.deepEqual(refused.list(), []);
  assert.throws(() => refused.ensure({ msgId: hex(1428), threadId: THREAD, project: P.project }), (e) => e.code === 'E_UNSAFE_DIR', 'writes refuse');
  assert.deepEqual(readdirSync(out), [`${hex(1429)}.json`], 'nothing created outside the root');
  // swapped AFTER construction: the write itself is refused too
  rmSync(join(root, 'codex-deliveries')); mkdirSync(join(root, 'codex-deliveries')); const cd = new CodexDeliveries(root); assert.equal(cd.refused, null);
  rmSync(join(root, 'codex-deliveries'), { recursive: true }); symlinkSync(out, join(root, 'codex-deliveries'));
  assert.throws(() => cd.ensure({ msgId: hex(1430), threadId: THREAD, project: P.project }), (e) => e.code === 'E_UNSAFE_DIR');
  assert.deepEqual(readdirSync(out), [`${hex(1429)}.json`], 'nothing written through the symlink');
});
await t('a refused codex-deliveries directory is doctor-visible (ready() reason) and the MCP call gets the uniform "no such message", not an exception', async () => {
  const P = mkProject({ register: true }); const root = inboxRootFor(P.project); const out = join(P.base, 'outside2'); mkdirSync(out);
  rmSync(join(root, 'codex-deliveries'), { recursive: true }); symlinkSync(out, join(root, 'codex-deliveries'));
  const a = new CodexSessionAdapter({ socket: newSock() }, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: root, lib: join(REPO, 'lib') });
  const r = await a.ready(); assert.equal(r.ok, false); assert.match(r.reason, /unsafe_state_directory/);
  const c = mcpCall(P.project, 'a2a_read', { id: hex(1).slice(0, 20), nonce: 'a'.repeat(24) }); assert.equal(c.isError, true); assert.match(c.text, /no such message/);
});
await t('reply: a failure of the final bookkeeping write (after the answer is visible) is UNCERTAIN with do-not-resend guidance, never a generic error', async () => {
  const P = mkProject({ register: true }); const store = new BridgeStore();
  const id = hex(1440); inboxPut(P, id); const put = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project });
  writeFileSync(join(inboxRootFor(P.project), 'session-prompts', `${id}.txt`), 'PROMPT'); P.ib.update(id, (r) => { r.state = 'dispatched'; return r; });
  const auth = authorizeCall({ project: P.project, meta: { 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: 'T1' } }, id: id.slice(0, 20), nonce: put.rec.nonce, store }); assert.ok(auth.ok); assert.equal(readMessage(auth).ok, true);
  auth.cd.update = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
  const r = replyMessage(auth, 'ANSWER'); assert.equal(r.ok, false); assert.equal(r.code, 6, r.error); assert.match(r.error, /do NOT resend/);
  assert.ok(existsSync(join(inboxRootFor(P.project), 'session-answers', `${id}.json`)), 'the visible answer is kept');
});
await t('reply: a failure before anything is written says BUSY (retry) for a transient cause and "retrying will not help" for a permanent one (ENOSPC, unsafe directory)', async () => {
  for (const [code, retry] of [['EIO', true], ['ENOSPC', false], ['E_UNSAFE_DIR', false]]) {
    const P = mkProject({ register: true }); const store = new BridgeStore();
    const id = hex(1450 + code.length); inboxPut(P, id); const put = P.cd.ensure({ msgId: id, threadId: THREAD, project: P.project });
    writeFileSync(join(inboxRootFor(P.project), 'session-prompts', `${id}.txt`), 'PROMPT'); P.ib.update(id, (r) => { r.state = 'dispatched'; return r; });
    const auth = authorizeCall({ project: P.project, meta: { 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: 'T1' } }, id: id.slice(0, 20), nonce: put.rec.nonce, store }); assert.ok(auth.ok); assert.equal(readMessage(auth).ok, true);
    const og = auth.cd.get.bind(auth.cd); let n = 0; auth.cd.get = (m) => { if (++n >= 3) throw Object.assign(new Error(code), { code }); return og(m); };   // fails inside the locked step, before the create-once write
    const r = replyMessage(auth, 'ANSWER'); assert.equal(r.ok, false); assert.equal(r.code, 5, r.error);
    assert.equal(/retry the same call/.test(r.error), retry, `${code}: ${r.error}`);
  }
});
await t('worker recheck reads the CURRENT peers allowlist: narrowing excludes already-queued work of a removed peer, widening admits an added one, an unreadable file never widens', async () => {
  const P = mkProject({ register: true }); const cfgFile = join(P.project, '.claude/agent/a2a-wake.json'); const base = JSON.parse(readFileSync(cfgFile, 'utf-8'));
  const OTHER = 'd'.repeat(64); const setPeers = (peers) => writeFileSync(cfgFile, JSON.stringify({ ...base, peers }));
  setPeers([PEER, OTHER]); const w = await startWorker(P); const rec = P.ib.get(queue(P, 1, 'CHALLENGE:peers'));
  try {
    assert.equal((await w.recheck(rec)).ok, true, 'allowed while listed');
    setPeers([OTHER]); const n = await w.recheck(rec); assert.equal(n.ok, false); assert.equal(n.reason, 'peer_not_in_wake_allowlist');
    setPeers([PEER]); assert.equal((await w.recheck(rec)).ok, true, 'a widened list takes effect without a restart');
    setPeers([OTHER]); writeFileSync(cfgFile, '{ not json'); assert.deepEqual(w.peersNow(), [PEER, OTHER], 'unreadable: the start-time list, never wider');
  } finally { await w.stop?.(); }
});
await t('bridge: a child whose binding became inactive or was rebound is kept (not dropped) until BOTH processes exited, SIGKILLed after the deadline', async () => {
  const P = mkProject({ register: true }); bindProject(P); const OTHER = '01a23da9-1878-7880-b4bf-bbbbbbbbbbbb'; const sigs = [];
  const fake = (tag) => { const o = { restarts: 0, next: 0 }; o.proc = { kill: (sg = 'SIGTERM') => sigs.push(`${tag}:${sg}`) }; return o; };   // ignores SIGTERM
  const b = new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false }); b.ensure = () => {};
  for (const mode of ['inactive', 'rebound']) {
    sigs.length = 0; const c = { project: P.project, native: THREAD, daemon: fake('d'), worker: fake('w') }; b.children.set(P.selfHex, c);
    if (mode === 'inactive') bindProject(P, { state: 'revoked' }); else bindProject(P, { native_ref: OTHER });
    b.reconcile(); assert.deepEqual(sigs.sort(), ['d:SIGTERM', 'w:SIGTERM'], mode); assert.equal(b.children.get(P.selfHex), c, `${mode}: kept while its processes are alive`);
    b.reconcile(); assert.ok(!sigs.some((x) => x.endsWith('SIGKILL')), `${mode}: no kill before the deadline`);
    c.retiring = Date.now() - 11000; b.reconcile(); assert.ok(sigs.includes('d:SIGKILL') && sigs.includes('w:SIGKILL'), `${mode}: SIGKILL after the deadline`);
    c.daemon.proc = null; c.worker.proc = null; b.reconcile(); assert.notEqual(b.children.get(P.selfHex), c, `${mode}: dropped only after exit`);
    b.children.delete(P.selfHex); new BridgeStore().mutateRegistry((r) => { r.sessions[P.selfHex] = { harness: 'codex', project: P.project, threadId: THREAD, socket: newSock(), registeredAt: new Date().toISOString() }; }); bindProject(P);
  }
});
await t('bridge: unregister then an immediate re-register with children that ignore SIGTERM never starts new processes beside the dying ones; SIGKILL after the deadline, then fresh children', async () => {
  const P = mkProject({ register: false }); const sigs = [];
  const fake = (tag) => ({ restarts: 0, next: 0, proc: { kill: (sg = 'SIGTERM') => sigs.push(`${tag}:${sg}`) } });
  const setReg = () => new BridgeStore().mutateRegistry((r) => { r.sessions[P.selfHex] = { harness: 'codex', project: P.project, threadId: THREAD, socket: newSock(), registeredAt: new Date().toISOString() }; });
  const b = new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false }); const started = []; b.ensure = (pk, c, kind) => { if (c.project === P.project) started.push(kind); };
  const old = { project: P.project, native: THREAD, daemon: fake('d'), worker: fake('w') }; b.children.set(P.selfHex, old);
  b.reconcile(); assert.deepEqual(sigs.sort(), ['d:SIGTERM', 'w:SIGTERM']); assert.equal(b.children.get(P.selfHex), old, 'kept until the processes exited');
  setReg(); b.reconcile(); assert.deepEqual(started, [], 'quick re-register: nothing starts beside the dying children');
  old.retiring = Date.now() - 11000; b.reconcile(); assert.ok(sigs.includes('d:SIGKILL') && sigs.includes('w:SIGKILL'));
  old.daemon.proc = null; old.worker.proc = null; b.reconcile(); assert.notEqual(b.children.get(P.selfHex), old); assert.deepEqual(started.sort(), ['daemon', 'worker']);
  // and a plain unregister is dropped once the children exited
  new BridgeStore().mutateRegistry((r) => { delete r.sessions[P.selfHex]; }); const c2 = b.children.get(P.selfHex); c2.daemon.proc = null; c2.worker.proc = null; b.reconcile(); assert.equal(b.children.has(P.selfHex), false);
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
