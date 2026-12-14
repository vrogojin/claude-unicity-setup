// a2a-codex-session.test.mjs — the interactive Codex wake: adapter + MCP server + delivery record + worker/outbox, against a fake App Server
// (test/lib/fake-app-server.mjs: non-deduplicating queue, delayed history, lost responses, controllable completion). Hermetic.
// The "model" is simulated by calling the REAL MCP tool handler with the `_meta` turn metadata Codex writes.
// Section headers name the invariant of docs/a2a-codex-session.md / the task contract (I1..I12) each test protects.
//
//   node test/a2a-codex-session.test.mjs            ONLY=<substring> runs matching tests
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync, symlinkSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2acs-')); const BR = join(TMP, 'bridge'); mkdirSync(BR, { recursive: true });
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
Object.assign(process.env, { A2A_BRIDGE_DIR: BR, A2A_MCP_STALE_WAIT_MS: '0' });
const { Inbox, inboxRootFor } = await import('../lib/a2a-inbox.mjs');
const BL = await import('../lib/a2a-bridge-lib.mjs');
const { BridgeStore, answerFileOf, fenceOf } = BL;
const { CodexSessionAdapter, pointerText, validateConfig } = await import('../lib/a2a-adapters/codex-session.mjs');
const D = await import('../lib/a2a-codex-delivery.mjs');
const { callTool, handle: mcpHandle } = await import('../lib/a2a-mcp.mjs');
const { Worker, loadWakeConfig } = await import('../lib/a2a-worker.mjs');
const { ALLOWED_METHODS } = await import('../lib/a2a-codex-rpc.mjs');
const { contractView } = await import('../lib/a2a-harnesses.mjs');
const { startFakeAppServer, shortSocketDir } = await import('./lib/fake-app-server.mjs'); const SOCKD = shortSocketDir('a2acs-');

let failed = 0; let passed = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 6).join('\n        ')}`); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 8000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('waitFor timeout'); await sleep(10); } };
const hex = (n) => createHash('sha256').update(`codex-session-test|${n}`).digest('hex');
const PEER = 'a'.repeat(64); const THREAD = '019a0000-0000-7000-8000-0000000000a1'; const THREAD2 = '019a0000-0000-7000-8000-0000000000a2';
const iso = () => new Date().toISOString(); const json = (f) => JSON.parse(readFileSync(f, 'utf-8'));
const SECRET = 'PEER-SECRET-TEXT-7731';
let seq = 0;

// ---- fixtures ----
function mkProject({ binding = false, threadId = THREAD, register = true, hooks = false, wake = {} } = {}) {
  const base = join(TMP, `p${++seq}`); const project = join(base, 'project'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  const selfHex = hex(`self-${seq}`); const socket = join(SOCKD, `s${seq}.sock`);
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + selfHex }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] } }));
  const P = { base, project, selfHex, socket, threadId, ib: new Inbox(inboxRootFor(project)), key: (id) => new BridgeStore().keyFor(id, selfHex) };
  if (hooks) {
    cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
    P.env = { CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json'), TEAM_SPHERE_HELPER: join(HERE, 'lib/fake-helper.mjs'), FAKE_HELPER_LOG: join(base, 'sent.jsonl'), FAKE_HELPER_COUNT: join(base, 'sent.count'), FAKE_HELPER_FAIL_FIRST: '0' };
    Object.assign(process.env, P.env);
    const reg = (...a) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: process.env });
    reg('upsert-pending', '--pubkey', PEER, '--name', 'peer-bee', '--intro', 'hi'); reg('authorize', PEER, 'chat');
    writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify({ version: 1, enabled: true, harness: 'codex-session', workspace: project, session: 'a2a-test', timeoutSec: 20, sweepSec: 3600, backoffSec: [0.01], replyBackoffMs: 10, maxDispatchAttempts: 3, maxReplyAttempts: 3, receipts: false, codexSession: { answerTimeoutSec: 5, deliveryTimeoutSec: 5, pollMs: 15, socket, ...wake } }));
    P.sent = () => (existsSync(P.env.FAKE_HELPER_LOG) ? readFileSync(P.env.FAKE_HELPER_LOG, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  }
  if (binding) setBinding(P, {});
  if (register) new BridgeStore().mutateRegistry((r) => { r.sessions[selfHex] = { harness: 'codex', project, threadId, socket, registeredAt: iso() }; });
  return P;
}
const setBinding = (P, b) => writeFileSync(join(P.project, '.claude/agent/binding.json'), JSON.stringify({ id: P.selfHex, state: 'active', epoch: 1, native_ref: P.threadId, adapter: 'codex-cli', ...b }));
function queueMsg(P, n, { text = `CHALLENGE ${SECRET}`, kind = 'a2a.message', stage = 'dispatched' } = {}) {
  const id = hex(`msg-${seq}-${n}`);
  P.ib.put({ id, type: 'dm', from: PEER, to: P.selfHex, body: JSON.stringify({ a2a: 1, kind, id: `env-${id.slice(-8)}`, correlationId: `conv-${n}`, text }), wrap_created_at: 1 }, { route: 'live' });
  P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, kind, skill: '', inReplyTo: '', noReply: false } });
  if (stage === 'dispatched') P.ib.stage(id, 'dispatched');
  return id;
}
const server = (P, o = {}) => startFakeAppServer({ socket: P.socket, threads: { [P.threadId]: {}, [THREAD2]: {} }, ...o });
function adapter(P, cfg = {}) {
  const a = new CodexSessionAdapter({ deliveryTimeoutSec: 0.25, pollMs: 15, answerTimeoutSec: 0.4, ...cfg }, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: inboxRootFor(P.project), lib: join(REPO, 'lib') });
  a.floorMs = 120; return a;
}
const turn = (P, ad, id, o = {}) => ad.runTurn({ prompt: `PROMPT ${SECRET} for ${id.slice(0, 8)}`, msgId: id, meta: { peer: PEER, kind: 'a2a.message', label: 'peer-bee LABEL' }, ...o });
const meta = (thread, turnId) => ({ 'x-codex-turn-metadata': { thread_id: thread, turn_id: turnId } });
const tool = (P, name, args, turnId = 'turn-1', thread = P.threadId, store = new BridgeStore()) => callTool(P.project, name, args, meta(thread, turnId), store);
const ptr = (text) => { const m = /id ([0-9a-f]{20}), nonce ([0-9a-f]{24})/.exec(text); assert.ok(m, 'pointer text'); return { id: m[1], nonce: m[2] }; };
const lastPtr = (srv) => ptr(srv.adds[srv.adds.length - 1].input[0].text);
// the simulated model: on its turn it reads the pointer's message and answers
const model = (P, { reply = 'ANSWER-1', read = true } = {}) => async ({ text, turnId }) => { const p = ptr(text); if (!read) return; const r = tool(P, 'a2a_read', p, turnId); if (r.ok && reply) tool(P, 'a2a_reply', { ...p, text: reply }, turnId); };
const recOf = (P, id) => new BridgeStore().getDelivery(P.key(id));
// the turn whose read was recorded (a start can be seen in the history a moment before the simulated session's read lands)
const readTurn = (P, id) => waitFor(() => recOf(P, id).readTurnId);
const stages = (P, id) => (recOf(P, id).events || []).map((e) => e.stage);
const guardOf = (ok = true) => { const g = () => g.ok; g.ok = ok; return g; };
// craft a delivery in a given state through the REAL transition interface (what a crashed worker left behind)
function craft(P, id, upto, { queueOn = null, nonce = 'c'.repeat(24) } = {}) {
  const st = new BridgeStore(); const put = st.ensureDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: PEER, kind: 'a2a.message', prompt: `PROMPT ${SECRET}`, harness: D.codexPolicy(P.threadId) });
  let rec = put.rec; const ev = (e, d) => { const a = D.applyCodexEvent(st, rec.key, fenceOf(rec), e, d, { by: 'cycle' }); assert.ok(a.applied, `${e}: ${a.why}`); rec = a.rec; };
  if (upto === 'prepared') return { rec, nonce };
  ev('intent', { nonceHash: D.sha256(nonce) });
  let sub = null; if (queueOn) { sub = `sub-${id.slice(0, 6)}`; queueOn.threads.get(P.threadId).queue.push({ id: sub, clientUserMessageId: rec.cuid, input: [{ type: 'text', text: pointerText({ peer8: 'aaaaaaaa', id, nonce }) }] }); queueOn.adds.push({ clientUserMessageId: rec.cuid, crafted: true }); }
  if (upto === 'intent') return { rec, nonce, sub };
  ev('accepted', { submissionId: sub || 'sub-x' });
  if (upto === 'accepted') return { rec, nonce, sub };
  ev('read', { turnId: 'turn-1', nonceHash: D.sha256(nonce) });
  return { rec, nonce, sub };
}

console.log('a2a-codex-session');

// ================= I1: only allowed methods, pointer only, approvals never answered =================
await t('I1 allowed methods only: a full exchange sends nothing outside the allow-list, the add carries exactly threadId/clientUserMessageId/input, the pointer holds no peer text, approvals stay unanswered', async () => {
  const P = mkProject(); const srv = await server(P); srv.onTurnStart = model(P); const ad = adapter(P); const id = queueMsg(P, 1);
  try {
    const r = await turn(P, ad, id); assert.equal(r.status, 'pending', r.error);
    srv.approval(P.threadId);
    const a = await ad.awaitAnswer({ msgId: id, delivery: r.delivery }); assert.equal(a.status, 'completed'); assert.equal(a.text, 'ANSWER-1');
    assert.equal(srv.forbidden.length, 0); assert.equal(srv.clientAnswers.length, 0);
    for (const c of srv.calls.filter((x) => !x.notification)) assert.ok(ALLOWED_METHODS.has(c.method), c.method);
    assert.equal(srv.adds.length, 1); assert.deepEqual(Object.keys(srv.adds[0]).sort(), ['clientUserMessageId', 'input', 'threadId']);
    const text = srv.adds[0].input[0].text; assert.deepEqual(Object.keys(srv.adds[0].input[0]).sort(), ['text', 'text_elements', 'type']);
    assert.ok(!text.includes(SECRET) && !text.includes('LABEL') && !text.includes('peer-bee'), 'no peer-supplied text in the pointer');
    assert.match(text, /^A2A message from authorized peer aaaaaaaa\.\.\. is waiting for you \(id [0-9a-f]{20}, nonce [0-9a-f]{24}\)/);
    assert.ok(!JSON.stringify(recOf(P, id)).includes(lastPtr(srv).nonce), 'the nonce itself is never stored (only its hash)');
  } finally { ad.close(); await srv.stop(); }
});
await t('I1 config: override / permission / binary settings are refused; the pointer builder ignores a non-hex peer', () => {
  for (const k of ['model', 'effort', 'approvalPolicy', 'sandbox', 'cwd', 'permissionMode', 'dangerouslySkipPermissions', 'bin', 'serverArgs']) assert.ok(validateConfig({ [k]: 'x' }).some((e) => e.includes(k)), k);
  assert.deepEqual(validateConfig({ deliveryTimeoutSec: 5, pinnedVersion: '0.163.0', strictVersion: false, socket: '/x' }), []);
  assert.ok(validateConfig({ pinnedVersion: 'latest' }).length && validateConfig({ socket: 'rel' }).length && validateConfig({ pollMs: 0 }).length);
  assert.match(pointerText({ peer8: 'ZZ<script>', id: 'f'.repeat(64), nonce: 'n' }), /^A2A message from an authorized peer is waiting/);
});

// ================= I2: owner gates, authenticated reading turn, nonce =================
await t('I2 authentication: wrong thread, missing/forged meta, wrong nonce, unknown id, an unregistered project: all the same "no such message"; reply needs the turn that read', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; const ad = adapter(P, { deliveryTimeoutSec: 5 }); const id = queueMsg(P, 1);
  try {
    const run = turn(P, ad, id); await waitFor(() => srv.adds.length === 1); const p = lastPtr(srv); const NOPE = /^no such message/;
    const refused = (r) => { assert.equal(r.ok, false); assert.equal(r.code, 2); assert.match(r.error, NOPE); };
    refused(tool(P, 'a2a_read', p, 'turn-1', THREAD2));
    refused(callTool(P.project, 'a2a_read', p, undefined, new BridgeStore()));
    refused(callTool(P.project, 'a2a_read', p, { 'x-codex-turn-metadata': { thread_id: P.threadId } }, new BridgeStore()));
    refused(tool(P, 'a2a_read', { ...p, nonce: 'd'.repeat(24) }));
    refused(tool(P, 'a2a_read', { ...p, id: 'f'.repeat(20) }));
    const env0 = process.env.CODEX_THREAD_ID; process.env.CODEX_THREAD_ID = P.threadId; refused(callTool(P.project, 'a2a_read', p, {}, new BridgeStore())); if (env0 === undefined) delete process.env.CODEX_THREAD_ID; else process.env.CODEX_THREAD_ID = env0;
    assert.equal(recOf(P, id).readTurnId, undefined, 'no refused call recorded a read');
    const early = tool(P, 'a2a_reply', { ...p, text: 'x' }, 'turn-1'); assert.equal(early.code, 3); assert.match(early.error, /read the message first/);
    const rd = tool(P, 'a2a_read', p, 'turn-1'); assert.equal(rd.ok, true); assert.ok(rd.text.includes(SECRET));
    refused(tool(P, 'a2a_reply', { ...p, text: 'from another turn' }, 'turn-2'));
    assert.equal(tool(P, 'a2a_ack', p, 'turn-1').code, 2, 'ack is for a peer reply only');
    assert.equal((await run).status, 'pending');
    const ok = tool(P, 'a2a_reply', { ...p, text: 'mine' }, 'turn-1'); assert.equal(ok.ok, true, ok.error);
    const again = tool(P, 'a2a_reply', { ...p, text: 'second' }, 'turn-1'); assert.equal(again.code, 4); assert.match(again.error, /already answered/);
    assert.equal(json(answerFileOf(P.project, id)).text, 'mine');
  } finally { ad.close(); await srv.stop(); }
});
await t('I2 binding: an answer is stamped owner+epoch+cycle; after a revoke or a rebind the registered thread can neither read plaintext nor publish, and a revoke that lands DURING the lock wait wins', async () => {
  const P = mkProject({ binding: true }); const srv = await server(P); srv.autoStart = false; const ad = adapter(P, { deliveryTimeoutSec: 5 }); const id = queueMsg(P, 1);
  try {
    const run = turn(P, ad, id); await waitFor(() => srv.adds.length === 1); const p = lastPtr(srv);
    setBinding(P, { state: 'revoked' }); let r = tool(P, 'a2a_read', p); assert.equal(r.code, 2); assert.ok(!JSON.stringify(r).includes(SECRET));
    setBinding(P, { native_ref: THREAD2, epoch: 2 }); r = tool(P, 'a2a_read', p); assert.equal(r.code, 2);
    setBinding(P, {});
    // the revoke lands while the read waits for d-<key>: judged again INSIDE the lock
    const st = new BridgeStore(); const real = st.casDelivery.bind(st); st.casDelivery = (k, e, f) => { setBinding(P, { state: 'revoked' }); return real(k, e, f); };
    r = tool(P, 'a2a_read', p, 'turn-1', P.threadId, st); assert.equal(r.code, 2); assert.equal(recOf(P, id).readTurnId, undefined); assert.ok(!JSON.stringify(r).includes(SECRET));
    setBinding(P, {});
    // ... and one that lands right after the lock: the last check before plaintext leaves
    const st2 = new BridgeStore(); const real2 = st2.casDelivery.bind(st2); st2.casDelivery = (k, e, f) => { const o = real2(k, e, f); setBinding(P, { state: 'released' }); return o; };
    r = tool(P, 'a2a_read', p, 'turn-1', P.threadId, st2); assert.equal(r.code, 2); assert.ok(!JSON.stringify(r).includes(SECRET));
    setBinding(P, {});
    assert.equal(tool(P, 'a2a_read', p).ok, true); assert.equal((await run).status, 'pending');
    // the binding epoch moves between the call's authentication and its publication: refused, nothing published
    const st3 = new BridgeStore(); const real3 = st3.findByMsg.bind(st3); st3.findByMsg = (x) => { const o = real3(x); setBinding(P, { epoch: 2 }); return o; };
    assert.equal(tool(P, 'a2a_reply', { ...p, text: 'late' }, 'turn-1', P.threadId, st3).code, 2); assert.equal(existsSync(answerFileOf(P.project, id)), false);
    setBinding(P, {}); const ok = tool(P, 'a2a_reply', { ...p, text: 'stamped' }); assert.equal(ok.ok, true, ok.error);
    const a = json(answerFileOf(P.project, id)); const d = recOf(P, id);
    assert.equal(a.owner, P.threadId); assert.equal(a.epoch, 1); assert.equal(a.cycle.inc, d.inc); assert.equal(a.cycle.gen, d.gen);
  } finally { ad.close(); await srv.stop(); }
});

// ================= I3: immutable context, stale completions, final-boundary checks =================
await t('I2 registration is re-validated after blocking work (a project without a binding: the registration IS the owner authority): a read whose registration moved to another thread while it waited for the lock, or right after it, returns no plaintext and records nothing', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; const ad = adapter(P, { deliveryTimeoutSec: 5 }); const id = queueMsg(P, 1);
  const move = (t) => new BridgeStore().mutateRegistry((g) => { g.sessions[P.selfHex] = { ...g.sessions[P.selfHex], threadId: t }; });
  try {
    const run = turn(P, ad, id); await waitFor(() => srv.adds.length === 1); const p = lastPtr(srv);
    const st = new BridgeStore(); const real = st.casDelivery.bind(st); st.casDelivery = (k, e, f) => { move(THREAD2); return real(k, e, f); };   // lands during the lock wait
    let r = tool(P, 'a2a_read', p, 'turn-1', P.threadId, st); assert.equal(r.code, 2); assert.ok(!JSON.stringify(r).includes(SECRET)); assert.equal(recOf(P, id).readTurnId, undefined);
    move(P.threadId); const st2 = new BridgeStore(); const real2 = st2.casDelivery.bind(st2); st2.casDelivery = (k, e, f) => { const o = real2(k, e, f); move(THREAD2); return o; };   // lands right after the lock
    r = tool(P, 'a2a_read', p, 'turn-1', P.threadId, st2); assert.equal(r.code, 2); assert.ok(!JSON.stringify(r).includes(SECRET));
    move(P.threadId); const st3 = new BridgeStore(); const real3 = st3.findByMsg.bind(st3); st3.findByMsg = (x) => { const o = real3(x); move(THREAD2); return o; };   // ... and before a publication
    assert.equal(tool(P, 'a2a_reply', { ...p, text: 'late' }, 'turn-1', P.threadId, st3).code, 2); assert.equal(existsSync(answerFileOf(P.project, id)), false);
    move(P.threadId); assert.equal(tool(P, 'a2a_read', p, 'turn-1').ok, true); assert.equal((await run).status, 'pending');
  } finally { ad.close(); await srv.stop(); }
});
await t('I3 the send boundary re-checks the registration, and the claim judges the guard inside the delivery lock: a registration that moved while the intent was written sends nothing; a claimant refused in-lock never takes the delivery', async () => {
  const P = mkProject(); const srv = await server(P); const ad = adapter(P); const a = queueMsg(P, 1);
  try {
    ad.syncDir = () => { new BridgeStore().mutateRegistry((g) => { g.sessions[P.selfHex] = { ...g.sessions[P.selfHex], threadId: THREAD2 }; }); };
    let r = await turn(P, ad, a); assert.equal(r.status, 'held'); assert.equal(srv.adds.length, 0); assert.equal(recOf(P, a).state, 'prepared'); assert.deepEqual(stages(P, a).slice(-2), ['intent', 'not_sent']);
    ad.syncDir = () => {}; new BridgeStore().mutateRegistry((g) => { g.sessions[P.selfHex].threadId = P.threadId; });
    const tok = recOf(P, a).tok; let inLock = 0; const guard = (o) => (o && o.inLock ? ++inLock <= 2 : true);   // ensureDelivery asks twice in its locks; the claim's in-lock question is refused
    r = await turn(P, ad, a, { guard }); assert.ok(inLock >= 3); assert.equal(r.status, 'failed'); assert.match(r.error, /delivery_changed_before_claim/); assert.equal(recOf(P, a).tok, tok, 'no attempt token was minted'); assert.equal(srv.adds.length, 0);
  } finally { ad.close(); await srv.stop(); }
});
await t('I4 a directory-fsync failure the store only COUNTED (its own fsync consumed the error) still means "intent not durable": nothing is sent and the intent is taken back', async () => {
  const P = mkProject(); const srv = await server(P); const ad = adapter(P); const id = queueMsg(P, 1);
  try {
    const real = ad.store.casDelivery.bind(ad.store); let n = 0; ad.store.casDelivery = (k, e, f) => { const o = real(k, e, f); if (++n === 2) ad.store.durabilityWarnings = (ad.store.durabilityWarnings || 0) + 1; return o; };   // claim, then the intent write warns
    const r = await turn(P, ad, id); assert.equal(r.status, 'failed'); assert.match(r.error, /add_intent_not_durable:directory_fsync_warning/); assert.equal(srv.adds.length, 0); assert.equal(recOf(P, id).state, 'prepared');
  } finally { ad.close(); await srv.stop(); }
});
await t('I6 an answer acknowledged during the final reconnect is consumed: the daemon is gone at the window end, the session reads and replies while the adapter reconnects -> the turn is `pending` (not `timeout`) and the waiter relays the answer; a read AFTER the adapter reported "unknown" is refused, so no answer is acknowledged and then lost', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; const id = queueMsg(P, 1);
  const ad = adapter(P, { deliveryTimeoutSec: 1, pollMs: 600 }); ad.floorMs = 0; let now = Date.now(); ad.now = () => now; ad.sleep = async (ms) => { now += ms; };
  try {
    const connect = ad.connect; let calls = 0; let p = null; let rd = null; let rp = null;
    ad.connect = async (s) => {
      if (++calls === 1) { const c = await connect(s); srv.gate['thread/queue/list'] = async () => { p = lastPtr(srv); setImmediate(() => { c.closed = true; }); }; return c; }
      if (calls === 4) { rd = tool(P, 'a2a_read', p, 'turn-7'); rp = tool(P, 'a2a_reply', { ...p, text: 'DURING-RECONNECT' }, 'turn-7'); }   // the final reconnect is awaiting: the session answers now
      throw Object.assign(new Error('daemon_unreachable:ECONNREFUSED'), { code: 'DAEMON_DOWN' });
    };
    const r = await turn(P, ad, id); assert.equal(calls, 4); assert.equal(rd.ok, true); assert.equal(rp.ok, true, rp.error);
    assert.equal(r.status, 'pending', r.error); assert.equal(recOf(P, id).unknown, undefined);
    assert.equal((await ad.awaitAnswer({ msgId: id, delivery: r.delivery })).text, 'DURING-RECONNECT');
    // the other order: the adapter concluded first
    P.ib.stage(id, 'replied', {}); const b = queueMsg(P, 2); const cb = craft(P, b, 'intent'); ad.connect = connect; srv.gate = {}; const ad2 = adapter(P);
    const r2 = await turn(P, ad2, b); assert.equal(r2.status, 'timeout'); assert.ok(recOf(P, b).unknown);
    const late = tool(P, 'a2a_read', { id: b.slice(0, 20), nonce: cb.nonce }, 'turn-8'); assert.equal(late.ok, false); assert.equal(late.code, 3); assert.match(late.error, /delivery window for this pointer has ended/); assert.ok(!JSON.stringify(late).includes(SECRET));
    assert.equal(recOf(P, b).state, 'intent'); assert.equal(recOf(P, b).readTurnId, undefined); ad2.close();
  } finally { ad.close(); await srv.stop(); }
});
await t('I6 a start is never lost to a failure on the adapter side: (a) the final lookup fails AND the delivery lock cannot be taken for the verdict while the session has read and answered -> the record is read without the lock, the turn is `pending` and the answer is relayed; (b) an unexpected error in the wait after a committed read -> `pending`; (c) the daemon is gone at the window end and another operation claimed the delivery -> held + ambiguous, and when nobody did, the `unknown` verdict is on the record and closes it to a late read', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false;
  try {
    // (a)
    const a = queueMsg(P, 1); const ca = craft(P, a, 'accepted', { queueOn: srv }); const ad = adapter(P, { deliveryTimeoutSec: 0.001 }); ad.floorMs = 0; const pa = { id: a.slice(0, 20), nonce: ca.nonce };
    const real = ad.store.casDelivery.bind(ad.store); let lists = 0; let rp = null;
    srv.gate['thread/queue/list'] = async () => { if (++lists !== 2) return; tool(P, 'a2a_read', pa, 'turn-a'); rp = tool(P, 'a2a_reply', { ...pa, text: 'LOCK-FAILED' }, 'turn-a'); srv.listError = 'boom'; ad.store.casDelivery = () => { throw new Error('lock timeout: d-key held'); }; };
    let r = await turn(P, ad, a); assert.equal(rp.ok, true, rp && rp.error); assert.equal(r.status, 'pending', r.error); ad.store.casDelivery = real; srv.listError = null; srv.gate = {};
    assert.equal((await ad.awaitAnswer({ msgId: a, delivery: r.delivery })).text, 'LOCK-FAILED'); P.ib.stage(a, 'replied', {}); srv.threads.get(P.threadId).queue.length = 0;
    // (b)
    const b = queueMsg(P, 2); const cb = craft(P, b, 'accepted', { queueOn: srv }); const ad2 = adapter(P, { deliveryTimeoutSec: 5 });
    ad2.sleep = async () => { tool(P, 'a2a_read', { id: b.slice(0, 20), nonce: cb.nonce }, 'turn-b'); throw new Error('boom-after-read'); };
    r = await turn(P, ad2, b); assert.equal(r.status, 'pending', r.error); assert.equal(r.startedAt !== null, true); ad2.close(); P.ib.stage(b, 'ambiguous', {}); srv.threads.get(P.threadId).queue.length = 0;
    // (c)
    const gone = (id, onLast) => { const x = adapter(P, { deliveryTimeoutSec: 1, pollMs: 600 }); x.floorMs = 0; let now = Date.now(); x.now = () => now; x.sleep = async (ms) => { now += ms; }; const connect = x.connect; let n = 0;
      x.connect = async (s) => { if (++n === 1) { const c = await connect(s); srv.gate['thread/queue/list'] = async () => { setImmediate(() => { c.closed = true; }); }; return c; } if (n === 4 && onLast) onLast(); throw Object.assign(new Error('daemon_unreachable:ECONNREFUSED'), { code: 'DAEMON_DOWN' }); }; return x; };
    const c = queueMsg(P, 3); craft(P, c, 'accepted', { queueOn: srv });
    const ad3 = gone(c, () => { const st = new BridgeStore(); const cl = D.applyCodexEvent(st, P.key(c), fenceOf(recOf(P, c)), 'claim', { by: 'unregister' }, { by: 'cycle' }); assert.ok(cl.applied); assert.ok(D.applyCodexEvent(st, P.key(c), fenceOf(cl.rec), 'unknown', { why: 'the-other-operation' }).applied); });
    r = await turn(P, ad3, c); assert.equal(r.status, 'held', 'another operation\'s verdict is not reported as this one\'s'); assert.equal(r.ambiguous, true); assert.equal(recOf(P, c).unknown.why, 'the-other-operation'); ad3.close(); P.ib.stage(c, 'ambiguous', {}); srv.gate = {}; srv.threads.get(P.threadId).queue.length = 0;
    const e = queueMsg(P, 4); const ce = craft(P, e, 'accepted', { queueOn: srv }); const ad4 = gone(e, null);
    r = await turn(P, ad4, e); assert.equal(r.status, 'timeout'); assert.equal(recOf(P, e).unknown.why, 'daemon_unreachable_at_window_end'); ad4.close(); srv.gate = {};
    assert.equal(tool(P, 'a2a_read', { id: e.slice(0, 20), nonce: ce.nonce }, 'turn-e').code, 3, 'closed to a late read: an answer would be acknowledged and never relayed');
    ad.close();
  } finally { await srv.stop(); }
});
await t('I8 a new operation re-opens a delivery whose previous one ended "unknown": the claim clears the verdict, so a pointer that starts under the new operation can be read and answered (not refused as "window ended")', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; const id = queueMsg(P, 1); const cr = craft(P, id, 'accepted', { queueOn: srv });
  assert.ok(D.applyCodexEvent(new BridgeStore(), P.key(id), fenceOf(recOf(P, id)), 'unknown', { why: 'unregister' }, { by: 'cycle' }).applied);   // e.g. an unregister that could not take the pointer back
  assert.equal(tool(P, 'a2a_read', { id: id.slice(0, 20), nonce: cr.nonce }, 'turn-0').code, 3);
  const ad = adapter(P, { deliveryTimeoutSec: 5 });
  try {
    const p = turn(P, ad, id); await waitFor(() => stages(P, id).includes('claim')); assert.equal(recOf(P, id).unknown, undefined);
    srv.onTurnStart = async ({ turnId }) => { const a = { id: id.slice(0, 20), nonce: cr.nonce }; const rd = tool(P, 'a2a_read', a, turnId); assert.equal(rd.ok, true, rd.error); tool(P, 'a2a_reply', { ...a, text: 'LATE-START' }, turnId); }; srv.startNow(P.threadId);
    const r = await p; assert.equal(r.status, 'pending'); assert.equal((await ad.awaitAnswer({ msgId: id, delivery: r.delivery })).text, 'LATE-START');
  } finally { ad.close(); await srv.stop(); }
});
await t('I9 uncertainty about OTHER records is not absence: an unreadable delivery record of this identity (it may be an outstanding pointer) holds every dispatch; a bridge directory that cannot be created does not crash the adapter - ready() reports it and recovers', async () => {
  const P = mkProject(); const srv = await server(P); const a = queueMsg(P, 1); const b = queueMsg(P, 2); craft(P, a, 'accepted'); const f = new BridgeStore().dpath(P.key(a)); const good = readFileSync(f, 'utf-8');
  try {
    const ad = adapter(P); writeFileSync(f, '{"state":');
    let r = await turn(P, ad, b); assert.equal(r.status, 'busy'); assert.match(r.error, /unreadable/); assert.equal(srv.adds.length, 0); assert.equal(recOf(P, b), null);
    writeFileSync(f, good); r = await turn(P, ad, b); assert.equal(r.status, 'busy'); assert.match(r.error, /another A2A item/); ad.close();
    const blocker = join(P.base, 'not-a-dir'); writeFileSync(blocker, ''); const env = process.env.A2A_BRIDGE_DIR; process.env.A2A_BRIDGE_DIR = join(blocker, 'bridge');
    let ad2; try { ad2 = adapter(P); const rd = await ad2.ready(); assert.equal(rd.ok, false); assert.match(rd.reason, /^bridge_state_directory_unusable/); assert.equal((await turn(P, ad2, b)).status === 'pending', false); }
    finally { process.env.A2A_BRIDGE_DIR = env; }
    const rd2 = await ad2.ready(); assert.equal(rd2.ok, true, rd2.reason); ad2.close();
  } finally { await srv.stop(); }
});
await t('I3 guard: refused before anything -> held, nothing written; refused inside the ensureDelivery lock wait -> held, no record; refused after the intent, at the send boundary -> zero queue/add, the intent is taken back', async () => {
  const P = mkProject(); const srv = await server(P); const ad = adapter(P); const id = queueMsg(P, 1);
  try {
    let r = await turn(P, ad, id, { guard: guardOf(false) }); assert.equal(r.status, 'held'); assert.equal(r.ambiguous, undefined); assert.equal(recOf(P, id), null);
    let n = 0; const inLock = (o) => (o && o.inLock ? false : ++n > 0);
    r = await turn(P, ad, id, { guard: inLock }); assert.equal(r.status, 'held'); assert.equal(recOf(P, id), null, 'no record published');
    const g = guardOf(true); ad.syncDir = () => { g.ok = false; };   // ownership lost while the durable intent was being written
    r = await turn(P, ad, id, { guard: g }); assert.equal(r.status, 'held'); assert.equal(r.ambiguous, undefined);
    assert.equal(srv.adds.length, 0); assert.equal(recOf(P, id).state, 'prepared'); assert.deepEqual(stages(P, id).slice(-2), ['intent', 'not_sent']);
  } finally { ad.close(); await srv.stop(); }
});
await t('I3 ownership lost during readiness (the thread probe) and during a reconnect in the wait: the probe case sends nothing (intent taken back), the reconnect case leaves the queued pointer alone (zero queue/delete)', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; const ad = adapter(P, { deliveryTimeoutSec: 5 });
  try {
    const a = queueMsg(P, 1); const g = guardOf(true); srv.gate['thread/loaded/list'] = async () => { g.ok = false; };
    let r = await turn(P, ad, a, { guard: g }); assert.equal(r.status, 'held'); assert.equal(r.ambiguous, undefined); assert.equal(srv.adds.length, 0); assert.equal(recOf(P, a).state, 'prepared');
    srv.gate = {}; const g2 = guardOf(true); const connect = ad.connect; let n = 0; ad.connect = async (s) => { if (++n === 2) g2.ok = false; return connect(s); };
    const p = turn(P, ad, a, { guard: g2 }); await waitFor(() => recOf(P, a).state === 'accepted'); srv.dropAll();   // the daemon connection drops mid-wait; ownership is lost while reconnecting
    r = await p; assert.equal(n, 2); assert.equal(r.status, 'held'); assert.equal(r.ambiguous, true); assert.equal(srv.deletes.length, 0); assert.equal(srv.threads.get(P.threadId).queue.length, 1); assert.equal(recOf(P, a).state, 'accepted');
  } finally { ad.close(); await srv.stop(); }
});
await t('deterministic clock: the delivery window is measured from the acceptance on the injected clock - a re-dispatch 10 minutes in observes the remaining 5 minutes, one after the window gets only the 30 s floor; then the item is taken back', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false;
  const run = async (n, aheadMs) => {
    const id = queueMsg(P, n); craft(P, id, 'accepted', { queueOn: srv }); const t0 = Date.parse(recOf(P, id).acceptedAt);
    const ad = new CodexSessionAdapter({}, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: inboxRootFor(P.project), lib: join(REPO, 'lib') });   // DEFAULT timings: 900 s window, 500 ms poll, 30 s floor
    let now = t0 + aheadMs; let sleeps = 0; ad.now = () => now; ad.sleep = async (ms) => { sleeps++; now += ms; };
    try { const r = await turn(P, ad, id); assert.equal(r.status, 'failed'); assert.match(r.error, /queued_not_started_within_900s/); assert.equal(recOf(P, id).state, 'retracted'); return { sleeps, elapsed: now - (t0 + aheadMs) }; } finally { ad.close(); P.ib.stage(id, 'failed', {}); }
  };
  try {
    const mid = await run(1, 600000); assert.equal(mid.sleeps, 600); assert.equal(mid.elapsed, 300000);
    const late = await run(2, 1200000); assert.equal(late.sleeps, 60); assert.equal(late.elapsed, 30000);
    assert.equal(srv.adds.filter((x) => !x.crafted).length, 0); assert.equal(srv.deletes.length, 2);
  } finally { await srv.stop(); }
});
await t('I3 final send boundary: the delivery is claimed by another operation while the intent is being made durable -> the fresh fence check stops the add (zero queue/add), held + ambiguous, the other owner\'s record is untouched', async () => {
  const P = mkProject(); const srv = await server(P); const ad = adapter(P); const id = queueMsg(P, 1); let other = null;
  try {
    ad.syncDir = () => { const st = new BridgeStore(); other = D.applyCodexEvent(st, P.key(id), fenceOf(recOf(P, id)), 'claim', { by: 'other' }, { by: 'cycle' }).rec; };
    const r = await turn(P, ad, id); assert.equal(r.status, 'held'); assert.equal(r.ambiguous, true); assert.equal(srv.adds.length, 0);
    assert.equal(recOf(P, id).tok, other.tok); assert.equal(recOf(P, id).state, 'intent'); assert.equal(stages(P, id).pop(), 'claim');
  } finally { ad.close(); await srv.stop(); }
});
await t('I3 two worker generations: the second claims the delivery; the first one\'s late add completion and its wait are fenced out (no mutation), exactly one add exists', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; const id = queueMsg(P, 1);
  const w1 = adapter(P, { deliveryTimeoutSec: 5 }); const w2 = adapter(P, { deliveryTimeoutSec: 5 });
  try {
    let release; srv.gate['thread/queue/add'] = () => new Promise((res) => { release = res; });   // W1's add is in flight (controllable completion)
    const p1 = turn(P, w1, id); await waitFor(() => release); assert.equal(recOf(P, id).state, 'intent');
    const tok1 = recOf(P, id).tok;
    const p2 = turn(P, w2, id); await waitFor(() => recOf(P, id).tok !== tok1);   // W2 took the delivery over (new attempt token); it only observes
    release(); srv.gate = {};
    const r1 = await p1; assert.equal(r1.status, 'held'); assert.equal(r1.ambiguous, true);
    await waitFor(() => recOf(P, id).state === 'accepted'); assert.ok(stages(P, id).includes('seen_queued') && !stages(P, id).includes('accepted'), 'W1\'s `accepted` was fenced; W2 found the item itself');
    srv.onTurnStart = model(P, { reply: '' }); srv.startNow(P.threadId);
    assert.equal((await p2).status, 'pending'); assert.equal(srv.adds.length, 1);
  } finally { w1.close(); w2.close(); await srv.stop(); }
});
await t('I3 retraction boundary: the guard flips during the queue lookup that precedes the delete -> zero queue/delete, held + ambiguous, the pointer stays for the current owner', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; const ad = adapter(P, { deliveryTimeoutSec: 0.001 }); ad.floorMs = 0; const id = queueMsg(P, 1); const g = guardOf(true);
  try {
    // the window is already over after ONE observation: queue/list #1 is the wait's, #2 is the retraction's own lookup - ownership is lost exactly there
    let lists = 0; srv.gate['thread/queue/list'] = async () => { if (++lists === 2) g.ok = false; };
    const r = await turn(P, ad, id, { guard: g }); assert.equal(lists, 2); assert.equal(r.status, 'held'); assert.equal(r.ambiguous, true);
    assert.equal(srv.deletes.length, 0); assert.equal(recOf(P, id).state, 'accepted'); assert.equal(srv.threads.get(P.threadId).queue.length, 1);
  } finally { ad.close(); await srv.stop(); }
});

// ================= I4 / I5 / I12: evidence, no blind resubmission, retraction =================
await t('I4 lost add response BEFORE dequeue: the item is found in the queue (no second add), taken back with deleted:true, and only then does a new cycle submit', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; srv.addMode = 'drop_after'; const ad = adapter(P); const id = queueMsg(P, 1);
  try {
    const r = await turn(P, ad, id); assert.equal(r.status, 'failed'); assert.equal(r.startedAt, null); assert.match(r.error, /retracted/);
    assert.equal(srv.adds.length, 1); assert.equal(srv.threads.get(P.threadId).queue.length, 0);
    const d = recOf(P, id); assert.equal(d.state, 'retracted'); assert.deepEqual(stages(P, id).filter((s) => ['intent', 'seen_queued', 'retracted'].includes(s)), ['intent', 'seen_queued', 'retracted']);
    srv.addMode = null; srv.autoStart = true; srv.onTurnStart = model(P);
    const r2 = await turn(P, ad, id); assert.equal(r2.status, 'pending'); assert.equal(srv.adds.length, 2);
    assert.notEqual(srv.adds[0].clientUserMessageId, srv.adds[1].clientUserMessageId); assert.equal(recOf(P, id).gen, d.gen + 1);
  } finally { ad.close(); await srv.stop(); }
});
await t('I4 lost add response AFTER dequeue with delayed history: nothing proves non-execution -> timeout (unknown), never retracted, NEVER re-sent by later attempts; once the history shows it the delivery is adopted as started', async () => {
  const P = mkProject(); const srv = await server(P); srv.addMode = 'drop_after_start'; srv.historyVisible = false; const ad = adapter(P); const id = queueMsg(P, 1);
  try {
    const r = await turn(P, ad, id); assert.equal(r.status, 'timeout'); assert.match(r.error, /UNKNOWN/);
    let d = recOf(P, id); assert.equal(d.state, 'intent'); assert.ok(d.unknown && d.unknown.why); assert.equal(srv.adds.length, 1);
    srv.addMode = null;
    for (let i = 0; i < 2; i++) { const again = await turn(P, ad, id); assert.equal(again.status, 'timeout'); }
    assert.equal(srv.adds.length, 1, 'a requeue only observes'); assert.equal(recOf(P, id).gen, d.gen); assert.ok(!stages(P, id).includes('retracted'));
    assert.deepEqual(ad.reconcile({ msgId: id }), { found: false, verified: true }, 're-dispatch is allowed because the record forbids a second add');
    srv.reveal();
    const late = await turn(P, ad, id); assert.equal(late.status, 'pending'); assert.equal(recOf(P, id).state, 'started'); assert.equal(srv.adds.length, 1);
  } finally { ad.close(); await srv.stop(); }
});
await t('I4 a connection cut before the daemon queued anything looks exactly like a lost response: unknown, never re-sent (documented conservative outcome)', async () => {
  const P = mkProject(); const srv = await server(P); srv.addMode = 'drop_before'; const ad = adapter(P); const id = queueMsg(P, 1);
  try {
    assert.equal((await turn(P, ad, id)).status, 'timeout'); srv.addMode = null; assert.equal((await turn(P, ad, id)).status, 'timeout');
    assert.equal(srv.adds.length, 0); assert.equal(recOf(P, id).state, 'intent');
  } finally { ad.close(); await srv.stop(); }
});
await t('I4 explicit outcomes: `rejected` and `not_sent` return to prepared (safe retry, same cycle); the retry submits once', async () => {
  const P = mkProject(); const srv = await server(P); srv.addMode = 'reject'; srv.autoStart = false; const ad = adapter(P, { deliveryTimeoutSec: 5 }); const id = queueMsg(P, 1);
  try {
    let r = await turn(P, ad, id); assert.equal(r.status, 'failed'); assert.equal(r.startedAt, null); assert.match(r.error, /queue_add_rejected/); assert.equal(recOf(P, id).state, 'prepared');
    srv.addMode = null; let conn = null; const real = ad.connect; ad.connect = async (s) => (conn = await real(s));
    ad.syncDir = () => { conn.closed = true; };   // the connection is seen closed at the send boundary: nothing is written
    r = await turn(P, ad, id); assert.equal(r.status, 'failed'); assert.match(r.error, /queue_add_not_sent/); assert.equal(recOf(P, id).state, 'prepared'); assert.equal(srv.adds.length, 0);
    ad.syncDir = () => {}; const gen = recOf(P, id).gen;
    const p = turn(P, ad, id); await waitFor(() => recOf(P, id).state === 'accepted'); assert.equal(srv.adds.length, 1); assert.equal(recOf(P, id).gen, gen, 'same cycle');
    ad.close(); assert.equal((await p).status, 'crashed');
  } finally { ad.close(); await srv.stop(); }
});
await t('I4 durable intent: a failing directory fsync means nothing is sent and the intent is taken back; the next attempt (fsync working) submits; if the take-back fails too the record stays intent and is never re-sent', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; const ad = adapter(P); const id = queueMsg(P, 1);
  try {
    ad.syncDir = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); };
    let r = await turn(P, ad, id); assert.equal(r.status, 'failed'); assert.match(r.error, /add_intent_not_durable:EIO/); assert.equal(srv.adds.length, 0); assert.equal(recOf(P, id).state, 'prepared');
    // the take-back cannot be written either, and so neither can a closing verdict: held + ambiguous (the delivery is kept, never reported "unknown" without its annotation)
    const real = ad.store.casDelivery.bind(ad.store); let n = 0; ad.store.casDelivery = (k, e, f) => { if (++n >= 3) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return real(k, e, f); };   // claim, intent, then the take-back fails
    r = await turn(P, ad, id); assert.equal(r.status, 'held'); assert.equal(r.ambiguous, true); assert.match(r.error, /could not be taken back/); assert.equal(recOf(P, id).state, 'intent'); assert.equal(recOf(P, id).unknown, undefined); assert.equal(srv.adds.length, 0);
    ad.store.casDelivery = real; ad.syncDir = () => {};
    r = await turn(P, ad, id); assert.equal(r.status, 'timeout'); assert.equal(srv.adds.length, 0, 'an intent of unknown outcome is never submitted again');
    const id2 = queueMsg(P, 2); P.ib.stage(id, 'ambiguous', { reason: 'test' });   // the first message is terminal: it no longer occupies the thread
    const p2 = turn(P, ad, id2); await waitFor(() => srv.adds.length === 1); ad.close(); await p2;
  } finally { ad.close(); await srv.stop(); }
});
await t('I4 restart at each persistence boundary: prepared -> one add; intent without evidence -> zero adds; intent/accepted with the item queued -> adopted, zero adds; delivered -> pending without touching the daemon', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false;
  try {
    const a = queueMsg(P, 1); craft(P, a, 'prepared'); let ad = adapter(P, { deliveryTimeoutSec: 5 });
    let p = turn(P, ad, a); await waitFor(() => recOf(P, a).state === 'accepted'); assert.equal(srv.adds.length, 1); ad.close(); await p; P.ib.stage(a, 'ambiguous', {});
    const b = queueMsg(P, 2); craft(P, b, 'intent'); ad = adapter(P);
    assert.equal((await turn(P, ad, b)).status, 'timeout'); assert.equal(srv.adds.length, 1); ad.close(); P.ib.stage(b, 'ambiguous', {});
    for (const [n, upto] of [[3, 'intent'], [4, 'accepted']]) {
      const c = queueMsg(P, n); const cr = craft(P, c, upto, { queueOn: srv }); ad = adapter(P, { deliveryTimeoutSec: 5 }); const before = srv.adds.filter((x) => !x.crafted).length;
      p = turn(P, ad, c); await waitFor(() => recOf(P, c).state === 'accepted' && recOf(P, c).submissionId === cr.sub);
      srv.threads.get(P.threadId).queue.splice(0, srv.threads.get(P.threadId).queue.findIndex((q) => q.id === cr.sub));   // (items of the earlier messages are not ours to start)
      srv.onTurnStart = async ({ turnId }) => { tool(P, 'a2a_read', { id: c.slice(0, 20), nonce: cr.nonce }, turnId); }; srv.startNow(P.threadId);
      assert.equal((await p).status, 'pending'); assert.equal(srv.adds.filter((x) => !x.crafted).length, before, 'no add by the restarted worker'); ad.close(); P.ib.stage(c, 'ambiguous', {});
      srv.threads.get(P.threadId).status = 'idle';
    }
    const e = queueMsg(P, 5); craft(P, e, 'started'); ad = adapter(P); const calls = srv.calls.length;
    assert.equal((await turn(P, ad, e)).status, 'pending'); assert.equal(srv.calls.length, calls); assert.equal(ad.reconcile({ msgId: e }).pending, true); ad.close();
  } finally { await srv.stop(); }
});
await t('I5 read versus retraction: a read that commits while the delete is in flight WINS (started, never retracted); after a committed retraction the read is refused and returns no plaintext', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; const ad = adapter(P);
  try {
    const a = queueMsg(P, 1); let rd = null;
    srv.gate['thread/queue/delete'] = async () => { rd = tool(P, 'a2a_read', lastPtr(srv), 'turn-9'); };   // the daemon is about to delete; the session reads
    let r = await turn(P, ad, a); assert.equal(rd.ok, true); assert.equal(r.status, 'pending', r.error); assert.equal(recOf(P, a).state, 'started'); assert.ok(!stages(P, a).includes('retracted'));
    assert.equal(tool(P, 'a2a_reply', { ...lastPtr(srv), text: 'won' }, 'turn-9').ok, true);
    assert.equal((await ad.awaitAnswer({ msgId: a, delivery: r.delivery })).text, 'won'); P.ib.stage(a, 'replied', {});
    srv.gate = {}; const b = queueMsg(P, 2);
    r = await turn(P, ad, b); assert.equal(r.status, 'failed'); assert.equal(recOf(P, b).state, 'retracted');
    const late = tool(P, 'a2a_read', lastPtr(srv), 'turn-10'); assert.equal(late.ok, false); assert.equal(late.code, 3); assert.ok(!JSON.stringify(late).includes(SECRET)); assert.equal(recOf(P, b).readTurnId, undefined);
  } finally { ad.close(); await srv.stop(); }
});
for (const mode of ['false', 'error', 'drop']) {
  await t(`I5 retracted only on a positive deleted:true: delete "${mode}" + nothing in the history -> never retracted, no new cycle, timeout (unknown); later attempts never re-send`, async () => {
    const P = mkProject(); const srv = await server(P); srv.autoStart = false; srv.deleteMode = mode; const ad = adapter(P); const id = queueMsg(P, 1);
    try {
      const r = await turn(P, ad, id); assert.equal(r.status, 'timeout'); const d = recOf(P, id);
      assert.equal(d.state, 'accepted'); assert.ok(d.unknown); assert.ok(!stages(P, id).includes('retracted')); assert.ok(srv.deletes.length >= 1);
      srv.deleteMode = 'false'; const r2 = await turn(P, ad, id); assert.equal(r2.status, 'timeout'); assert.equal(srv.adds.length, 1); assert.equal(recOf(P, id).gen, d.gen);
    } finally { ad.close(); await srv.stop(); }
  });
}
await t('I5 two DIFFERENT submission ids seen for one cycle in SUCCESSIVE listings (each listing shows one item) mark the cycle duplicate: the second is never deleted-and-retracted while the first may be running', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; const ad = adapter(P); const q = () => srv.threads.get(P.threadId).queue;
  try {
    const id = queueMsg(P, 1); const cr = craft(P, id, 'accepted', { queueOn: srv }); srv.deleteMode = 'false';
    let r = await turn(P, ad, id); assert.equal(r.status, 'timeout'); assert.deepEqual(recOf(P, id).seenIds, [cr.sub]); assert.equal(recOf(P, id).duplicates, undefined);
    // the first item leaves the queue and runs with its history lagging; a second item of the same cycle is the only one listed now
    srv.historyVisible = false; srv.onTurnStart = null; srv.startNow(P.threadId); q().push({ id: 'second-item', clientUserMessageId: cr.rec.cuid, input: [] }); srv.deleteMode = null; const deletes = srv.deletes.length;
    r = await turn(P, ad, id); assert.equal(r.status, 'timeout'); assert.match(r.error, /duplicate_items_seen/); assert.equal(srv.deletes.length, deletes, 'the second item is not deleted');
    const d = recOf(P, id); assert.deepEqual(d.seenIds, [cr.sub, 'second-item']); assert.equal(d.duplicates, true); assert.equal(d.state, 'accepted'); assert.ok(!stages(P, id).includes('retracted'));
  } finally { ad.close(); await srv.stop(); }
});
await t('I5 the delete races the dequeue (deleted:false and the item is no longer queued): an empty queue is not a confirmed deletion - with the turn visible it is adopted as started, with the history lagging the outcome is unknown; never retracted', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; srv.deleteMode = 'raced'; const ad = adapter(P);
  try {
    const a = queueMsg(P, 1); let r = await turn(P, ad, a); assert.equal(r.status, 'pending', r.error); assert.equal(recOf(P, a).state, 'started'); assert.ok(!stages(P, a).includes('retracted'));
    P.ib.stage(a, 'replied', {}); srv.historyVisible = false; const b = queueMsg(P, 2);
    r = await turn(P, ad, b); assert.equal(r.status, 'timeout'); assert.match(r.error, /delete_not_confirmed/); assert.equal(recOf(P, b).state, 'accepted'); assert.ok(recOf(P, b).unknown); assert.ok(!stages(P, b).includes('retracted'));
  } finally { ad.close(); await srv.stop(); }
});
await t('I5 two queue items of one cycle (the daemon does not dedupe): NOTHING is deleted and the cycle is never retracted - not now, and not later when one copy has left the queue unseen; a copy that appears right after the one deletion has the same effect', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; const ad = adapter(P); const q = () => srv.threads.get(P.threadId).queue;
  try {
    const a = queueMsg(P, 1); craft(P, a, 'accepted', { queueOn: srv }); q().push({ ...q()[0], id: 'copy-2' });
    let r = await turn(P, ad, a); assert.equal(r.status, 'timeout'); assert.match(r.error, /duplicate_items_seen/); assert.equal(srv.deletes.length, 0); assert.equal(recOf(P, a).duplicates, true); assert.equal(recOf(P, a).state, 'accepted');
    // one copy is dequeued and runs with its history lagging: ONE item is queued now, and deleting it would "prove" nothing
    srv.historyVisible = false; srv.onTurnStart = null; srv.startNow(P.threadId); assert.equal(q().length, 1);
    r = await turn(P, ad, a); assert.equal(r.status, 'timeout'); assert.equal(srv.deletes.length, 0); assert.equal(recOf(P, a).state, 'accepted'); assert.ok(!stages(P, a).includes('retracted'));
    assert.equal(new BridgeStore().ensureDelivery({ msgId: a, pubkey: P.selfHex, project: P.project, peer: PEER, kind: 'a2a.message', prompt: 'x', harness: D.codexPolicy(P.threadId) }).status, 'dup', 'no new cycle');
    P.ib.stage(a, 'ambiguous', {}); srv.threads.get(P.threadId).status = 'idle'; q().length = 0;
    const b = queueMsg(P, 2); const cb = craft(P, b, 'accepted', { queueOn: srv });
    srv.gate['thread/queue/delete'] = async () => { q().push({ id: 'late-copy', clientUserMessageId: cb.rec.cuid, input: [] }); };   // the residual's late copy lands while our one deletion is in flight
    r = await turn(P, ad, b); assert.equal(r.status, 'timeout'); assert.equal(srv.deletes.length, 1, 'exactly one deletion, never a second'); assert.equal(recOf(P, b).duplicates, true); assert.ok(!stages(P, b).includes('retracted'));
  } finally { ad.close(); await srv.stop(); }
});
await t('I5 a failing lookup is never "absent": queue/list errors -> nothing sent on re-dispatch, no state change, timeout; an owner change never restarts an unresolved cycle (restart vetoed)', async () => {
  const P = mkProject({ binding: true }); const srv = await server(P); srv.autoStart = false; const id = queueMsg(P, 1); craft(P, id, 'accepted', { queueOn: srv });
  const ad = adapter(P);
  try {
    srv.listError = 'boom'; const r = await turn(P, ad, id); assert.equal(r.status, 'timeout'); assert.match(r.error, /lookup_failed/); assert.equal(recOf(P, id).state, 'accepted'); assert.equal(srv.deletes.length, 0);
    srv.listError = null; setBinding(P, { native_ref: THREAD2, epoch: 2 }); new BridgeStore().mutateRegistry((g) => { g.sessions[P.selfHex].threadId = THREAD2; });
    const gen = recOf(P, id).gen;
    const put = new BridgeStore().ensureDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: PEER, kind: 'a2a.message', prompt: 'x', harness: D.codexPolicy(THREAD2) });
    assert.equal(put.restartVetoed, true); assert.equal(put.status, 'dup'); assert.equal(recOf(P, id).gen, gen); assert.equal(recOf(P, id).threadId, P.threadId);
  } finally { ad.close(); await srv.stop(); }
});
await t('one outstanding item per thread: a second message gets no pointer while the first is unresolved or unanswered; order is kept', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; const ad = adapter(P, { deliveryTimeoutSec: 5 }); const a = queueMsg(P, 1); const b = queueMsg(P, 2);
  try {
    const pa = turn(P, ad, a); await waitFor(() => srv.adds.length === 1);
    let rb = await turn(P, ad, b); assert.equal(rb.status, 'busy'); assert.equal(srv.adds.length, 1); assert.equal(recOf(P, b), null);
    srv.onTurnStart = model(P, { reply: '' }); srv.startNow(P.threadId); const ra = await pa; assert.equal(ra.status, 'pending');
    rb = await turn(P, ad, b); assert.equal(rb.status, 'busy', 'started but unanswered still occupies the thread');
    const turnA = await readTurn(P, a);
    assert.equal(tool(P, 'a2a_reply', { ...lastPtr(srv), text: 'A' }, turnA).ok, true); assert.equal((await ad.awaitAnswer({ msgId: a, delivery: ra.delivery })).status, 'completed');
    srv.threads.get(P.threadId).status = 'idle'; srv.onTurnStart = model(P, { reply: 'B' });
    const pb = turn(P, ad, b); await waitFor(() => srv.adds.length === 2); srv.startNow(P.threadId); assert.equal((await pb).status, 'pending');
  } finally { ad.close(); await srv.stop(); }
});

// ================= I6 / I7: answer visibility, cycles =================
await t('I6 an error BEFORE the answer is visible says nothing was recorded (permanent cause: do not retry); an error AFTER it is UNCERTAIN with do-not-resend text, the answer stays, and a second answer is refused', async () => {
  const P = mkProject(); const srv = await server(P); srv.onTurnStart = model(P, { reply: '' }); const ad = adapter(P); const id = queueMsg(P, 1);
  try {
    const r = await turn(P, ad, id); assert.equal(r.status, 'pending'); const p = lastPtr(srv); const tid = await readTurn(P, id); const af = answerFileOf(P.project, id);
    const stg = join(dirname(af), '.staging'); rmSync(stg, { recursive: true, force: true }); symlinkSync(TMP, stg);   // an unsafe staging directory: nothing can be staged
    const before = tool(P, 'a2a_reply', { ...p, text: 'never' }, tid); assert.equal(before.code, 1); assert.match(before.error, /nothing was recorded and retrying will not help/); assert.equal(existsSync(af), false);
    rmSync(stg);
    // every read of the delivery record fails once the answer is linked
    const st = new BridgeStore(); const real = st.getDelivery.bind(st); st.getDelivery = (k) => { if (existsSync(af)) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return real(k); };
    const after = tool(P, 'a2a_reply', { ...p, text: 'visible' }, tid, P.threadId, st);
    assert.equal(after.ok, false); assert.equal(after.code, 6); assert.match(after.error, /^UNCERTAIN: your answer was published/); assert.match(after.error, /do NOT resend for THIS pointer/);
    assert.equal(json(af).text, 'visible', 'nothing deleted the published answer');
    const again = tool(P, 'a2a_reply', { ...p, text: 'retry' }, tid); assert.equal(again.code, 4); assert.equal(json(af).text, 'visible');
    const rsp = mcpHandle({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'a2a_reply', arguments: { ...p, text: 'x' }, _meta: meta(P.threadId, tid) } }, P.project, new BridgeStore());
    assert.equal(rsp.result.isError, true); assert.match(rsp.result.content[0].text, /already answered/);
    assert.equal((await ad.awaitAnswer({ msgId: id, delivery: r.delivery })).text, 'visible');
  } finally { ad.close(); await srv.stop(); }
});
await t('I6 same-snapshot publication: the Codex facts (state, nonce, reading turn) are judged on the publisher\'s OWN snapshot of the record, together with registration and binding - a record that differs there is refused and nothing is published', async () => {
  const P = mkProject(); const id = queueMsg(P, 1); const c = craft(P, id, 'started'); const args = { id: id.slice(0, 20), nonce: c.nonce, text: 'A' };
  for (const change of [(d) => { d.readTurnId = 'turn-other'; }, (d) => { d.nonceHash = 'e'.repeat(64); }, (d) => { d.state = 'accepted'; }]) {
    const st = new BridgeStore(); const real = st.getDelivery.bind(st); st.getDelivery = (k) => { const d = real(k); if (d) change(d); return d; };   // what the publisher's single read returns
    const r = tool(P, 'a2a_reply', args, 'turn-1', P.threadId, st); assert.equal(r.ok, false); assert.equal(r.code, 3); assert.equal(existsSync(answerFileOf(P.project, id)), false);
  }
  assert.equal(tool(P, 'a2a_reply', args, 'turn-1').ok, true);
});
await t('I6 the publisher side deletes nothing: the MCP server and the transition interface contain no unlink / rename / rm / direct file write', () => {
  for (const f of ['lib/a2a-mcp.mjs', 'lib/a2a-codex-delivery.mjs', 'lib/a2a-adapters/codex-session.mjs']) { const src = readFileSync(join(REPO, f), 'utf-8'); for (const bad of ['unlinkSync', 'renameSync', 'rmSync', 'writeFileSync', 'rmdirSync', 'linkSync', 'openSync']) assert.ok(!src.includes(bad), `${f} uses ${bad}`); }
});
await t('I6 close versus answer: the tombstone and the reply compete create-once; a reply that lost is told the window ended (not sent); close() cancels a wait without closing the window', async () => {
  const P = mkProject(); const srv = await server(P); srv.onTurnStart = model(P, { reply: '' }); const ad = adapter(P); const id = queueMsg(P, 1);
  try {
    const r = await turn(P, ad, id); const p = lastPtr(srv); const tid = await readTurn(P, id);
    const w = await ad.awaitAnswer({ msgId: id, delivery: r.delivery, timeoutMs: 60 }); assert.equal(w.status, 'timeout');
    assert.equal(json(answerFileOf(P.project, id)).tombstone, true);
    const late = tool(P, 'a2a_reply', { ...p, text: 'late' }, tid); assert.equal(late.code, 3); assert.match(late.error, /NOT sent/);
    assert.deepEqual(ad.reconcile({ msgId: id }), { found: true, completed: false });
    const id2 = queueMsg(P, 2); P.ib.stage(id, 'ambiguous', {}); srv.threads.get(P.threadId).status = 'idle';
    const r2 = await turn(P, ad, id2); const wait = ad.awaitAnswer({ msgId: id2, delivery: r2.delivery, timeoutMs: 5000 }); await sleep(30); ad.close();
    assert.equal((await wait).status, 'cancelled'); assert.equal(existsSync(answerFileOf(P.project, id2)), false);
  } finally { ad.close(); await srv.stop(); }
});
await t('I7 a new cycle (after a confirmed retraction) inherits nothing and is not blocked by a late old-cycle answer: the old nonce is dead, an old waiter is fenced (no tombstone for the successor), the stale answer is moved aside under the locks, the successor reply is relayed', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; const ad = adapter(P); const id = queueMsg(P, 1); const af = answerFileOf(P.project, id);
  try {
    const r1 = await turn(P, ad, id); assert.equal(r1.status, 'failed'); const d1 = recOf(P, id); assert.equal(d1.state, 'retracted'); const p1 = lastPtr(srv); const g1 = d1.gen; const f1 = fenceOf(d1);
    srv.autoStart = true; srv.onTurnStart = model(P, { reply: '' });
    const r2 = await turn(P, ad, id); assert.equal(r2.status, 'pending'); const d2 = recOf(P, id); assert.equal(d2.gen, g1 + 1);
    const p2 = lastPtr(srv); const t2 = await readTurn(P, id); assert.notEqual(p1.nonce, p2.nonce);
    // the old pointer still holds its nonce: refused; an old waiter never closes the successor's window
    assert.equal(tool(P, 'a2a_read', p1, 'turn-old').code, 2); assert.equal(tool(P, 'a2a_reply', { ...p1, text: 'old' }, 'turn-old').code, 2);
    await assert.rejects(ad.awaitAnswer({ msgId: id, delivery: f1, timeoutMs: 30 }), (e) => e.code === 'E_FENCE'); assert.equal(existsSync(af), false);
    // a late publisher of cycle 1 that linked its answer after the restart (stamped with the OLD cycle)
    writeFileSync(af, JSON.stringify({ text: 'STALE', owner: P.threadId, cycle: { inc: d2.inc, gen: g1, tok: null, owner: null } }));
    assert.equal(ad.readAnswer(id, recOf(P, id)), null, 'never read as the answer');
    assert.equal(tool(P, 'a2a_reply', { ...p2, text: 'fresh' }, t2).code, 5, 'busy until the worker clears the slot (the publisher deletes nothing)'); assert.equal(json(af).text, 'STALE');
    const wait = ad.awaitAnswer({ msgId: id, delivery: r2.delivery, timeoutMs: 3000 });   // its probe heals the path under d-<key> + the answer lock
    await waitFor(() => !existsSync(af)); assert.equal(readdirSync(join(dirname(af), '.quarantine')).length, 1);
    assert.equal(tool(P, 'a2a_reply', { ...p2, text: 'fresh' }, t2).ok, true); const done = await wait; assert.equal(done.text, 'fresh'); assert.equal(done.answerCycle.gen, g1 + 1);
  } finally { ad.close(); await srv.stop(); }
});
await t('I5 a STARTED delivery is never restarted, requeued or given a new generation by any path: not after its answer window was closed and the message dispatched again, not after a rebind of the identity to another thread, and not because the daemon could not be reached while the session read (the result is never `busy`/`failed` once a start is on the record)', async () => {
  const P = mkProject({ binding: true }); const srv = await server(P); srv.onTurnStart = model(P, { reply: '' }); const ad = adapter(P);
  try {
    // closed window + another dispatch (an operator requeue): same generation, no second pointer, the wait ends at once on the tombstone
    const a = queueMsg(P, 1); let r = await turn(P, ad, a); assert.equal(r.status, 'pending'); await readTurn(P, a); const g = recOf(P, a).gen;
    assert.equal((await ad.awaitAnswer({ msgId: a, delivery: r.delivery, timeoutMs: 40 })).status, 'timeout'); srv.threads.get(P.threadId).status = 'idle';
    r = await turn(P, ad, a); assert.equal(r.status, 'pending'); assert.equal(recOf(P, a).gen, g); assert.equal(srv.adds.length, 1); assert.equal((await ad.awaitAnswer({ msgId: a, delivery: r.delivery, timeoutMs: 2000 })).status, 'timeout');
    assert.equal(new BridgeStore().ensureDelivery({ msgId: a, pubkey: P.selfHex, project: P.project, peer: PEER, kind: 'a2a.message', prompt: 'x', harness: D.codexPolicy(P.threadId) }).restartVetoed, true);
    P.ib.stage(a, 'ambiguous', {});
    // the reviewer's schedule: an accepted pointer; the worker's (re)connect is awaiting while the pointer starts and thread A commits a2a_read; the connect fails
    const b = queueMsg(P, 2); const cb = craft(P, b, 'accepted', { queueOn: srv }); const ad2 = adapter(P);
    ad2.connect = async () => { const rd = tool(P, 'a2a_read', { id: b.slice(0, 20), nonce: cb.nonce }, 'running-A'); assert.equal(rd.ok, true, rd.error); throw Object.assign(new Error('daemon_unreachable:ECONNREFUSED'), { code: 'DAEMON_DOWN' }); };
    let started = null; r = await turn(P, ad2, b, { onStarted: (h) => { started = h; } }); assert.equal(r.status, 'pending', `${r.status}: ${r.error}`); assert.equal(started.turnId, 'running-A'); assert.equal(recOf(P, b).readTurnId, 'running-A');
    // ... then the identity is rebound and registered to thread B (same harness): the record is NOT restarted for the new owner, and a dispatch there is an explicit unknown
    setBinding(P, { native_ref: THREAD2, epoch: 2 }); new BridgeStore().mutateRegistry((x) => { x.sessions[P.selfHex].threadId = THREAD2; }); const gb = recOf(P, b).gen; const adds = srv.adds.length;
    const put = new BridgeStore().ensureDelivery({ msgId: b, pubkey: P.selfHex, project: P.project, peer: PEER, kind: 'a2a.message', prompt: 'x', harness: D.codexPolicy(THREAD2) });
    assert.equal(put.restartVetoed, true); assert.equal(put.rec.gen, gb); assert.equal(put.rec.threadId, P.threadId); assert.equal(put.rec.state, 'started');
    const ad3 = adapter(P); r = await turn(P, ad3, b); assert.equal(r.status, 'timeout'); assert.match(r.error, /already started under a previous owner/); assert.equal(srv.adds.length, adds); assert.equal(recOf(P, b).gen, gb);
    assert.deepEqual(ad3.reconcile({ msgId: b }), { found: true, completed: false }); ad2.close(); ad3.close();
  } finally { ad.close(); await srv.stop(); }
});
await t('I6 the answer wait never gives up with the window still open: when the close locks cannot be taken within the ceiling the result is `busy` (not `timeout`), the next dispatch adopts the started delivery without a second pointer, and a reply that landed meanwhile is relayed; a plain `held` on a started delivery is held + ambiguous', async () => {
  const P = mkProject(); const srv = await server(P); const id = queueMsg(P, 1); const cr = craft(P, id, 'started'); const pa = { id: id.slice(0, 20), nonce: cr.nonce };
  const ad = adapter(P, { answerTimeoutSec: 0.05, closeMaxWaitMs: 1 });
  try {
    const close = ad.store.closeWindow.bind(ad.store); ad.store.closeWindow = () => { throw new Error('lock timeout: answer lock held'); };
    let r = await ad.awaitAnswer({ msgId: id, delivery: fenceOf(recOf(P, id)) }); assert.equal(r.status, 'busy', r.error); assert.match(r.error, /answer window is still open/); assert.equal(existsSync(answerFileOf(P.project, id)), false);
    ad.store.closeWindow = close; assert.equal(tool(P, 'a2a_reply', { ...pa, text: 'WINDOW-WAS-OPEN' }, 'turn-1').ok, true);
    r = await turn(P, ad, id); assert.equal(r.status, 'pending'); assert.equal(srv.adds.length, 0); assert.equal((await ad.awaitAnswer({ msgId: id, delivery: r.delivery })).text, 'WINDOW-WAS-OPEN');
    const h = await turn(P, ad, id, { guard: guardOf(false) }); assert.equal(h.status, 'held'); assert.equal(h.ambiguous, true, 'reconciled, never rolled back to the queue');
  } finally { ad.close(); await srv.stop(); }
});
await t('I6 no "unknown" without its durable verdict: when the closing annotation cannot be written the record is still open to a read, so the turn is held + ambiguous (the worker keeps the delivery and reconciles), never `timeout`; a read and reply that land afterwards are then waited on and relayed', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; const id = queueMsg(P, 1); const cr = craft(P, id, 'accepted', { queueOn: srv }); const pa = { id: id.slice(0, 20), nonce: cr.nonce };
  const ad = adapter(P, { deliveryTimeoutSec: 0.001 }); ad.floorMs = 0;
  try {
    const real = ad.store.casDelivery.bind(ad.store); let lists = 0;
    srv.gate['thread/queue/list'] = async () => { if (++lists !== 2) return; srv.listError = 'boom'; ad.store.casDelivery = () => { throw new Error('lock timeout: d-key held'); }; };   // the retraction's lookup fails, then the verdict cannot be written
    let r = await turn(P, ad, id); assert.equal(r.status, 'held', `${r.status}: ${r.error}`); assert.equal(r.ambiguous, true); assert.equal(recOf(P, id).unknown, undefined); assert.equal(recOf(P, id).state, 'accepted');
    assert.deepEqual(ad.reconcile({ msgId: id }), { found: false, verified: true }, 'the worker dispatches it again (it only observes)');
    ad.store.casDelivery = real; srv.listError = null; srv.gate = {};
    // the late read and reply (the inbox is still open: nothing told the worker to give up)
    assert.equal(tool(P, 'a2a_read', pa, 'turn-late').ok, true); assert.equal(tool(P, 'a2a_reply', { ...pa, text: 'LATE-BUT-RELAYED' }, 'turn-late').ok, true);
    r = await turn(P, ad, id); assert.equal(r.status, 'pending'); assert.equal((await ad.awaitAnswer({ msgId: id, delivery: r.delivery })).text, 'LATE-BUT-RELAYED');
    // the daemon-unreachable branch has the same rule
    P.ib.stage(id, 'replied', {}); srv.threads.get(P.threadId).queue.length = 0; const b = queueMsg(P, 2); craft(P, b, 'accepted', { queueOn: srv });
    const x = adapter(P, { deliveryTimeoutSec: 1, pollMs: 600 }); x.floorMs = 0; let now = Date.now(); x.now = () => now; x.sleep = async (ms) => { now += ms; }; const connect = x.connect; let n = 0; const realX = x.store.casDelivery.bind(x.store);
    x.connect = async (sk) => { if (++n === 1) { const c = await connect(sk); srv.gate['thread/queue/list'] = async () => { setImmediate(() => { c.closed = true; }); }; return c; } if (n === 4) x.store.casDelivery = () => { throw new Error('lock timeout'); }; throw Object.assign(new Error('daemon_unreachable:ECONNREFUSED'), { code: 'DAEMON_DOWN' }); };
    r = await turn(P, x, b); x.store.casDelivery = realX; assert.equal(r.status, 'held'); assert.equal(r.ambiguous, true); assert.equal(recOf(P, b).unknown, undefined); x.close();
    // ... and when the record cannot even be read after the failed verdict write, the retraction says `held` (reconciled), not unknown
    const c = queueMsg(P, 3); const cc = craft(P, c, 'accepted'); const st = new BridgeStore(); const ctx = D.claimDelivery(st, { msgId: c, key: cc.rec.key, threadId: P.threadId, socket: P.socket, rec: recOf(P, c), guard: () => true, by: 't' });
    const deadRpc = { call: async () => ({ outcome: 'unknown' }), request: async () => { writeFileSync(st.dpath(cc.rec.key), '{"key":'); st.casDelivery = () => { throw new Error('lock timeout'); }; throw new Error('boom'); } };
    const out = await D.retractQueued({ store: st, rpc: deadRpc, ctx, sleep: async () => {} }); assert.equal(out.outcome, 'held'); assert.equal(out.why, 'record_unreadable');
  } finally { ad.close(); await srv.stop(); }
});
await t('I8 runTurn never throws and never leaves the outcome open: an unexpected error is `failed` (safe) while nothing can have been submitted and `timeout` (unknown) once a pointer may exist', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; const ad = adapter(P); const id = queueMsg(P, 1);
  try {
    const entry = ad.entry; ad.entry = () => { throw new Error('boom-early'); };
    let r = await turn(P, ad, id); assert.equal(r.status, 'failed'); assert.equal(r.startedAt, null); assert.match(r.error, /nothing was submitted/); assert.equal(recOf(P, id), null);
    ad.entry = entry; craft(P, id, 'accepted', { queueOn: srv });
    const connect = ad.connect; ad.connect = async () => { throw new TypeError('boom-connect'); };
    r = await turn(P, ad, id); assert.equal(r.status, 'busy');   // a failed connect is the documented hold (retried), never a conclusion
    ad.connect = connect; ad.sleep = () => { throw new Error('boom-in-wait'); };
    r = await turn(P, ad, id); assert.equal(r.status, 'timeout'); assert.match(r.error, /a pointer may exist/); assert.equal(srv.adds.filter((x) => !x.crafted).length, 0);
    assert.match(recOf(P, id).unknown.why, /boom-in-wait/, '"outcome unknown" comes WITH its durable verdict'); assert.equal(tool(P, 'a2a_read', { id: id.slice(0, 20), nonce: 'c'.repeat(24) }, 'turn-late').code, 3, 'which closes the record to a late read');
    // ... and when that verdict cannot be recorded (here: the delivery lock times out at the claim, so this operation holds nothing) the turn is held + ambiguous,
    // the record stays open, and a read + reply that land afterwards are waited on and relayed by the next dispatch
    P.ib.stage(id, 'ambiguous', {}); srv.threads.get(P.threadId).queue.length = 0; const b = queueMsg(P, 2); const cb = craft(P, b, 'accepted', { queueOn: srv }); const pb = { id: b.slice(0, 20), nonce: cb.nonce };
    const ad2 = adapter(P); const real = ad2.store.casDelivery.bind(ad2.store); ad2.store.casDelivery = () => { throw new Error('lock timeout: d-key held by pid 1'); };
    r = await turn(P, ad2, b); assert.equal(r.status, 'held', `${r.status}: ${r.error}`); assert.equal(r.ambiguous, true); assert.equal(recOf(P, b).unknown, undefined); ad2.store.casDelivery = real;
    assert.equal(tool(P, 'a2a_read', pb, 'turn-b').ok, true); assert.equal(tool(P, 'a2a_reply', { ...pb, text: 'AFTER-LOCK-TIMEOUT' }, 'turn-b').ok, true);
    r = await turn(P, ad2, b); assert.equal(r.status, 'pending'); assert.equal((await ad2.awaitAnswer({ msgId: b, delivery: r.delivery })).text, 'AFTER-LOCK-TIMEOUT'); ad2.close();
    // a verdict write that is REFUSED (another operation claimed the record meanwhile: fenced) is not a verdict either: never `timeout`
    { P.ib.stage(b, 'replied', {}); const f = queueMsg(P, 4); craft(P, f, 'accepted'); const af = adapter(P);
      af.sleep = () => { const st = new BridgeStore(); assert.ok(D.applyCodexEvent(st, P.key(f), fenceOf(recOf(P, f)), 'claim', { by: 'other' }, { by: 'cycle' }).applied); throw new Error('boom-after-fence'); };
      const rf = await turn(P, af, f); assert.equal(rf.status, 'held', `${rf.status}: ${rf.error}`); assert.equal(rf.ambiguous, true); assert.equal(recOf(P, f).unknown, undefined); af.close();
      // a start that lands between the error and the final reading of the record is never reported as "nothing was submitted"
      P.ib.stage(f, 'ambiguous', {}); const g = queueMsg(P, 5); craft(P, g, 'started'); const ag = adapter(P); ag.dispatch = async () => { throw new Error('boom-dispatch'); }; ag.adopt = () => null;
      const rg = await turn(P, ag, g); assert.equal(rg.status, 'held'); assert.equal(rg.ambiguous, true); ag.close(); }
  } finally { ad.close(); await srv.stop(); }
});
await t('I9 unsafe directories: a symlinked answers directory never crashes the adapter - ready() reports it and recovers after the repair; a symlinked staging directory refuses the delivery with nothing written outside the state root', async () => {
  const P = mkProject(); const srv = await server(P); const root = inboxRootFor(P.project); mkdirSync(root, { recursive: true });
  const outside = join(P.base, 'outside'); mkdirSync(outside); symlinkSync(outside, join(root, 'session-answers'));
  try {
    const ad = adapter(P); let rd = await ad.ready(); assert.equal(rd.ok, false); assert.match(rd.reason, /^unsafe_state_directory: .*session-answers/);
    rmSync(join(root, 'session-answers')); rd = await ad.ready(); assert.equal(rd.ok, true, rd.reason);
    const id = queueMsg(P, 1); rmSync(join(root, 'session-prompts', '.staging'), { recursive: true, force: true }); symlinkSync(outside, join(root, 'session-prompts', '.staging'));
    const r = await turn(P, ad, id); assert.equal(r.status, 'spawn_failed'); assert.match(r.error, /E_UNSAFE_DIR/); assert.equal(srv.adds.length, 0); assert.deepEqual(readdirSync(outside), []);
    ad.close();
  } finally { await srv.stop(); }
});
await t('I9 a corrupt delivery record is not an absent one: dispatch holds (busy, zero adds), reconcile cannot verify (ambiguous, never re-run), the MCP call is refused; the record file is left for the operator', async () => {
  const P = mkProject(); const srv = await server(P); const ad = adapter(P); const id = queueMsg(P, 1); const { nonce } = craft(P, id, 'accepted'); const f = new BridgeStore().dpath(P.key(id));
  try {
    writeFileSync(f, '{"truncated":');
    const r = await turn(P, ad, id); assert.equal(r.status, 'busy'); assert.match(r.error, /unreadable/); assert.equal(srv.adds.length, 0);
    const rc = ad.reconcile({ msgId: id }); assert.equal(rc.found, false); assert.equal(rc.verified, false);
    assert.equal(tool(P, 'a2a_read', { id: id.slice(0, 20), nonce }).code, 2); assert.equal(readFileSync(f, 'utf-8'), '{"truncated":');
    assert.deepEqual(D.readDelivery(new BridgeStore(), P.key(queueMsg(P, 2))), { rec: null });
  } finally { ad.close(); await srv.stop(); }
});
await t('reconcile is read-only and state-driven: none/prepared/intent/accepted/retracted -> dispatch again (the record decides), delivered -> pending, answered -> completed, another harness\'s record or a moved owner -> not resumable', async () => {
  const P = mkProject({ binding: true }); const ad = adapter(P); const NF = { found: false, verified: true };
  try {
    assert.deepEqual(ad.reconcile({ msgId: queueMsg(P, 0) }), NF);
    for (const [n, s] of [[1, 'prepared'], [2, 'intent'], [3, 'accepted']]) { const id = queueMsg(P, n); craft(P, id, s); const before = JSON.stringify(recOf(P, id)); assert.deepEqual(ad.reconcile({ msgId: id }), NF); assert.equal(JSON.stringify(recOf(P, id)), before); }
    const id = queueMsg(P, 4); const c = craft(P, id, 'started'); assert.equal(ad.reconcile({ msgId: id }).pending, true);
    setBinding(P, { native_ref: THREAD2, epoch: 2 }); assert.deepEqual(ad.reconcile({ msgId: id }), { found: true, completed: false }); setBinding(P, {});
    assert.equal(tool(P, 'a2a_reply', { id: id.slice(0, 20), nonce: c.nonce, text: 'T' }, 'turn-1').ok, true); const rc = ad.reconcile({ msgId: id }); assert.equal(rc.completed, true); assert.equal(rc.text, 'T');
    const other = queueMsg(P, 5); new BridgeStore().ensureDelivery({ msgId: other, pubkey: P.selfHex, project: P.project, peer: PEER, kind: 'a2a.message', prompt: 'x' });
    assert.deepEqual(ad.reconcile({ msgId: other }), { found: true, completed: false });
  } finally { ad.close(); }
});

// ================= worker / MCP / outbox integration (I12) =================
await t('worker integration: DM -> worker -> pointer -> a2a_read -> a2a_reply -> ONE relay-confirmed reply through the outbox; a restarted worker resumes without a second pointer or reply; the contract view is conformant', async () => {
  const P = mkProject({ hooks: true }); const srv = await server(P); srv.autoStart = false; const id = queueMsg(P, 1, { stage: 'queued' });
  const start = async () => { const lc = loadWakeConfig(P.project); assert.ok(lc.ok, String(lc.errors)); const w = new Worker({ project: P.project, cfg: lc.cfg, log: process.env.W_DEBUG ? (m) => console.error('  [worker]', m) : () => {} }); await w.start(); w.kick(); return w; };
  let w = await start();
  try {
    assert.deepEqual(w.contract.problems, []); assert.equal(contractView('codex-session', w.adapter).capabilities.wake_busy, 'queue_only');
    await waitFor(() => srv.adds.length === 1 && recOf(P, id)?.state === 'accepted'); assert.equal(P.ib.get(id).state, 'dispatched');
    w.stop(); await sleep(50);                                     // the worker dies with the pointer queued
    w = await start(); await sleep(150); assert.equal(srv.adds.length, 1, 'the next worker generation adopts the queued pointer');
    srv.onTurnStart = model(P, { reply: 'WORKER-ANSWER' }); srv.startNow(P.threadId);
    await waitFor(() => P.ib.get(id).state === 'replied', 15000);
    const replies = P.sent().filter((s) => { try { return JSON.parse(s.body).kind === 'a2a.reply'; } catch { return false; } });
    assert.equal(replies.length, 1); assert.ok(replies[0].body.includes('WORKER-ANSWER')); assert.equal(srv.adds.length, 1); assert.equal(P.ib.get(id).sessionReadAt !== undefined, true);
    w.stop(); await sleep(50); w = await start(); await sleep(200);
    assert.equal(P.sent().filter((s) => s.body.includes('WORKER-ANSWER')).length, 1, 'recovery produces no second logical reply'); assert.equal(srv.adds.length, 1);
  } finally { w.stop(); await srv.stop(); }
});
await t('I8 worker: a rollback whose ledger write fails once (EIO) does not orphan the dispatched record - the claim is kept, the rollback is retried and the message is queued again', async () => {
  const P = mkProject({ hooks: true }); const srv = await server(P); const id = queueMsg(P, 1, { stage: 'queued' });
  const lc = loadWakeConfig(P.project); const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} }); w.resumeRetryBaseMs = 20;
  try {
    w.adapter.runTurn = async () => ({ status: 'held', error: 'guard_refused: test', startedAt: null });
    const rewind = w.ib.rewind.bind(w.ib); let fails = 0; w.ib.rewind = (...a) => { if (a[0] === id && String(a[2]).startsWith('binding_held_at_harness') && fails++ === 0) throw Object.assign(new Error('EIO: i/o error, write'), { code: 'EIO' }); return rewind(...a); };
    await w.start(); w.kick();
    await waitFor(() => fails >= 2 && P.ib.get(id).state === 'queued', 10000); assert.equal(fails, 2, 'the rollback write failed once and was retried'); assert.equal(P.ib.get(id).attempts.dispatch || 0, 0, 'the refused dispatch is not counted');
  } finally { w.stop(); await srv.stop(); }
});
await t('worker integration: an unknown add outcome ends `ambiguous` with the delivery kept inspectable; `requeue` only observes (zero further adds) and ends ambiguous again', async () => {
  const P = mkProject({ hooks: true, wake: { deliveryTimeoutSec: 0.2 } }); const srv = await server(P); srv.addMode = 'drop_before'; const id = queueMsg(P, 1, { stage: 'queued' });
  const lc = loadWakeConfig(P.project); const mk = async () => { const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} }); w.adapter.floorMs = 100; await w.start(); w.kick(); return w; };
  let w = await mk();
  try {
    await waitFor(() => P.ib.get(id).state === 'ambiguous', 15000); assert.equal(recOf(P, id).state, 'intent'); assert.ok(recOf(P, id).unknown);
    w.stop(); await sleep(50); srv.addMode = null;
    execFileSync('node', [join(REPO, 'lib/a2a-worker.mjs'), 'requeue', id, '--project', P.project], { env: process.env, encoding: 'utf-8' });
    assert.equal(P.ib.get(id).state, 'queued'); w = await mk();
    await waitFor(() => P.ib.get(id).state === 'ambiguous', 15000); assert.equal(srv.adds.length, 0); assert.equal(recOf(P, id).state, 'intent');
  } finally { w.stop(); await srv.stop(); }
});
await t('stdio MCP server: initialize / tools/list / tools/call round trip; unknown tools and garbage lines are harmless', async () => {
  const { spawn } = await import('node:child_process'); const P = mkProject();
  const p = spawn('node', [join(REPO, 'lib/a2a-mcp.mjs'), '--project', P.project], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] }); let out = ''; p.stdout.on('data', (d) => { out += d; });
  const send = (o) => p.stdin.write((typeof o === 'string' ? o : JSON.stringify(o)) + '\n');
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }); send('not json'); send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' }); send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'a2a_shell', arguments: {} } });
  send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'a2a_read', arguments: { id: 'f'.repeat(20), nonce: 'e'.repeat(24) }, _meta: meta(P.threadId, 't') } });
  const lines = await waitFor(() => { const l = out.trim().split('\n').filter(Boolean); return l.length >= 4 ? l.map((x) => JSON.parse(x)) : null; }); p.stdin.end();
  assert.equal(lines[0].result.serverInfo.name, 'a2a'); assert.deepEqual(lines[1].result.tools.map((x) => x.name), ['a2a_read', 'a2a_reply', 'a2a_ack']);
  assert.equal(lines[2].error.code, -32602); assert.equal(lines[3].result.isError, true); assert.match(lines[3].result.content[0].text, /^no such message/);
});

// ================= seeded fault traces on the real components: invariants after EVERY round, liveness after recovery =================
function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let x = Math.imul(a ^ (a >>> 15), 1 | a); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; }; }
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];
// THE ORACLE (independent of the adapter's own bookkeeping where possible: it reads the fake daemon's ledger and the record's event log)
function violations(P, id, srv, log) {
  const v = []; const d = recOf(P, id); const ev = d ? d.events.map((e) => e.stage) : [];
  const perCuid = new Map(); for (const a of srv.adds) perCuid.set(a.clientUserMessageId, (perCuid.get(a.clientUserMessageId) || 0) + 1);
  for (const [c, n] of perCuid) if (n > 1) v.push(`I4: ${n} adds for one cycle (${c.slice(0, 8)})`);
  const th = srv.threads.get(P.threadId); const removed = srv.adds.length - th.queue.length - th.turns.length;
  if (ev.filter((s) => s === 'retracted').length > removed) v.push('I4: `retracted` recorded without a daemon-side removal');
  let cycle = []; let n = 0;
  // a new cycle needs a daemon-confirmed retraction; a cycle that STARTED is never followed by another one, whatever happened to its answer window
  for (const s of ev) { if (s === 'prepared') { if (n++ > 0 && (cycle.includes('started') || cycle.includes('read'))) v.push(`I5: a new cycle after a cycle that STARTED [${cycle.join(',')}]`); else if (n > 1 && !cycle.includes('retracted')) v.push(`I5: a new cycle after [${cycle.join(',')}] without positive evidence`); cycle = []; } else cycle.push(s); }
  if (perCuid.size > n) v.push('I5: more submitted cycles than recorded cycles');
  if (log.completed > 1) v.push('I12: more than one answer consumed');
  for (const r of log.results) if (!['held', 'busy', 'failed', 'timeout', 'pending', 'spawn_failed', 'crashed'].includes(r.status)) v.push(`I8: unexpected result ${r.status}`);
  // the worker RE-RUNS a `failed` result that has no startedAt: such a result is only legal while no pointer of the cycle can exist
  for (const r of log.results) if (r.status === 'failed' && !r.startedAt && !['none', 'prepared', 'retracted'].includes(r.state)) v.push(`I8: a retryable failure while the delivery is ${r.state}`);
  return v;
}
await t('oracle self-check (before any trace): hand-made bad worlds are flagged, a good world is not', () => {
  const P = { threadId: THREAD, key: () => 'k' }; const world = (events, adds, queue, turns, completed = 0) => ({ events, adds, queue, turns, completed });
  const check = (w) => { const srv = { adds: w.adds.map((c) => ({ clientUserMessageId: c })), threads: new Map([[THREAD, { queue: Array(w.queue).fill(0), turns: Array(w.turns).fill(0) }]]) }; const orig = BridgeStore.prototype.getDelivery; BridgeStore.prototype.getDelivery = () => ({ events: w.events.map((stage) => ({ stage })) }); try { return violations(P, 'x', srv, { completed: w.completed, results: [] }); } finally { BridgeStore.prototype.getDelivery = orig; } };
  assert.deepEqual(check(world(['prepared', 'claim', 'intent', 'accepted', 'retracted', 'prepared', 'claim', 'intent'], ['c1', 'c2'], 1, 0)), [], 'good: retract then a new cycle');
  assert.ok(check(world(['prepared', 'intent'], ['c1', 'c1'], 2, 0)).some((x) => x.startsWith('I4: 2 adds')));
  assert.ok(check(world(['prepared', 'intent', 'accepted', 'retracted'], ['c1'], 1, 0)).some((x) => x.includes('without a daemon-side removal')));
  assert.ok(check(world(['prepared', 'intent', 'unknown', 'prepared', 'intent'], ['c1', 'c2'], 2, 0)).some((x) => x.startsWith('I5: a new cycle')));
  assert.ok(check(world(['prepared', 'intent'], ['c1'], 0, 1, 2)).some((x) => x.startsWith('I12')));
  assert.ok(check(world(['prepared', 'intent', 'read', 'prepared', 'intent'], ['c1', 'c2'], 0, 2)).some((x) => x.startsWith('I5: a new cycle after a cycle that STARTED')), 'a started cycle followed by another one is flagged');
  { const srv = { adds: [], threads: new Map([[THREAD, { queue: [], turns: [] }]]) }; const orig = BridgeStore.prototype.getDelivery; BridgeStore.prototype.getDelivery = () => ({ events: [] });
    try { assert.ok(violations(P, 'x', srv, { completed: 0, results: [{ status: 'failed', startedAt: null, state: 'accepted' }] }).some((x) => x.startsWith('I8: a retryable failure'))); assert.deepEqual(violations(P, 'x', srv, { completed: 0, results: [{ status: 'failed', startedAt: null, state: 'retracted' }, { status: 'failed', startedAt: null, state: 'prepared' }] }), []); } finally { BridgeStore.prototype.getDelivery = orig; } }
});
await t(`seeded traces (${process.env.TRACES || 24} seeds, SEED=${process.env.SEED || 1}..): random add/delete/history/read/guard faults over repeated dispatches of one message; the oracle is applied after every ROUND (a dispatch plus its answer wait), not inside one; after the faults clear each message converges (completed or explicit unknown)`, async () => {
  const N = Number(process.env.TRACES || 24); const S0 = Number(process.env.SEED || 1);
  for (let seed = S0; seed < S0 + N; seed++) {
    const r = rng(seed); const P = mkProject(); const srv = await server(P); const ad = adapter(P, { deliveryTimeoutSec: 0.1, pollMs: 8, answerTimeoutSec: 0.15 }); ad.floorMs = 60; const id = queueMsg(P, 1);
    const log = { completed: 0, results: [] }; const where = () => `seed ${seed}: ${JSON.stringify(log.results.map((x) => x.status))}`;
    try {
      const rounds = 3 + Math.floor(r() * 3);
      for (let i = 0; i < rounds + 3 && !log.completed; i++) {
        const calm = i >= rounds;   // dependency recovery: no more faults
        srv.addMode = calm ? null : pick(r, [null, null, 'reject', 'drop_before', 'drop_after', 'drop_after_start']);
        srv.deleteMode = calm ? null : pick(r, [null, null, 'false', 'error', 'drop']);
        srv.historyVisible = calm ? true : r() < 0.6; if (calm) srv.reveal();
        srv.autoStart = calm ? true : r() < 0.6; srv.listError = !calm && r() < 0.15 ? 'flaky' : null;
        srv.onTurnStart = model(P, { read: calm || r() < 0.7, reply: calm || r() < 0.6 ? `ANS-${seed}` : '' });
        const g = guardOf(true); if (!calm && r() < 0.2) setTimeout(() => { g.ok = false; }, Math.floor(r() * 80));
        if (!calm && r() < 0.2) ad.syncDir = () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); }; else ad.syncDir = () => {};
        const res = await turn(P, ad, id, { guard: g }); log.results.push({ status: res.status, startedAt: res.startedAt, state: recOf(P, id)?.state || 'none' });
        if (res.status === 'pending') { let a; try { a = await ad.awaitAnswer({ msgId: id, delivery: res.delivery, timeoutMs: 150 }); } catch (e) { assert.equal(e.code, 'E_FENCE', where()); a = { status: 'fenced' }; } log.results[log.results.length - 1].waited = a.status; if (a.status === 'completed') { log.completed++; assert.equal(a.text, `ANS-${seed}`); } }
        const th = srv.threads.get(P.threadId); if (th.status === 'active' && !th.human) { await sleep(5); th.status = 'idle'; }
        assert.deepEqual(violations(P, id, srv, log), [], where());
      }
      // LIVENESS under recovery: the message is answered, or carries an EXPLICIT verdict - `unknown` on an unresolved record, or a start whose answer window was
      // closed by a tombstone (the trace's own waiter timed out). A `pending` nobody waited on to its end is not accepted.
      const lastR = log.results[log.results.length - 1]; const last = lastR.status; const d = recOf(P, id); const tomb = existsSync(answerFileOf(P.project, id)) && json(answerFileOf(P.project, id)).tombstone === true;
      assert.ok(log.completed === 1 || (last === 'timeout' && D.UNRESOLVED.includes(d.state) && d.unknown) || (d.state === 'started' && tomb && (last === 'timeout' || lastR.waited === 'timeout')), `${where()} final ${d && d.state} waited ${lastR.waited}`);
    } finally { ad.close(); await srv.stop(); }
  }
});

console.log(failed ? `\nFAILED (${passed} passed, ${failed} failed)` : `\nALL PASSED (${passed} passed, 0 failed)`);
process.exit(failed ? 1 : 0);
