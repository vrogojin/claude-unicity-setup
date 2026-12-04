// a2a-mcp.test.mjs — hermetic tests for the harness-neutral A2A MCP server (lib/a2a-mcp.mjs, docs/a2a-mcp.md).
//
// Everything runs through the REAL server over real stdio (initialize, tools/list, tools/call). The "harness" is this test: it plays the model
// (hostile arguments, forged identity) and, where a harness would, the launcher (issues the one-time binding). Share tools run the real sharing
// CLI against the loopback fakes of test/lib/share-fakes.mjs. No network beyond 127.0.0.1, no live agent, no real user config.
//
//   node test/a2a-mcp.test.mjs
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, statSync, symlinkSync, readdirSync, chmodSync, copyFileSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';
import { fakeKubo, runner } from './lib/share-fakes.mjs';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { BridgeStore } from '../lib/a2a-bridge-lib.mjs';
import { CodexDeliveries } from '../lib/a2a-codex-lib.mjs';
import { issueBinding, grantMessage, revokeBinding, closeGrant, bindingsDir } from '../lib/a2a-mcp-auth.mjs';
import { checkUploadPath } from '../lib/a2a-mcp-share.mjs';
import { lineSplitter, handle, PROTOCOL_VERSIONS } from '../lib/a2a-mcp.mjs';
import { configBlock, HARNESSES } from '../lib/a2a-mcp-config.mjs';

const { t, done, tmp } = runner('a2a-mcp');
const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const MCP = join(REPO, 'lib', 'a2a-mcp.mjs');
const ROOT = tmp('mcp-'); const BR = join(ROOT, 'bridge'); mkdirSync(BR, { recursive: true });
process.env.A2A_BRIDGE_DIR = BR; process.env.HOME = join(ROOT, 'home'); mkdirSync(process.env.HOME, { recursive: true });
const sha = (s) => createHash('sha256').update(s).digest('hex');
const PEER = 'a'.repeat(64); const THREAD = '01a23da9-1878-7880-b4bf-31bfad54d212';
const kubo = await fakeKubo();
let seq = 0;

// ---- fixtures -------------------------------------------------------------------------------------------------------------------------
function mkProject({ share, harness = 'opencode', sessionId = 'sess-1', codex = false } = {}) {
  const n = ++seq; const project = join(ROOT, `p${n}`); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  const selfHex = (n.toString(16).padStart(2, '0') + 'b'.repeat(64)).slice(0, 64);
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + selfHex, private_key: 'NEVER-PRINT-THIS-PRIVATE-KEY' }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ share: share || { allow_hosts: ['127.0.0.1'], kubo: { api: kubo.url, gateway: kubo.url } } }));
  const store = new BridgeStore();
  store.mutateRegistry((r) => { r.sessions[selfHex] = codex ? { harness: 'codex', project, threadId: THREAD, socket: join(ROOT, 'x.sock'), registeredAt: new Date().toISOString() } : { harness, project, sessionId, registeredAt: new Date().toISOString() }; });
  return { project, selfHex, store, ib: new Inbox(inboxRootFor(project)), n };
}
let msgN = 0;
// a queued inbound message with its stored prompt (what an adapter leaves behind before pointing a session at it)
function mkMessage(P, { text = 'hello from a peer', kind = 'a2a.message' } = {}) {
  const id = sha(`msg|${P.n}|${++msgN}`);
  P.ib.put({ id, type: 'dm', from: PEER, to: P.selfHex, body: JSON.stringify({ a2a: 1, kind, id: `e${msgN}`, text }), wrap_created_at: 1 }, { route: 'live' });
  P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, kind, skill: '', inReplyTo: '', noReply: kind === 'a2a.reply' } });
  const dir = join(inboxRootFor(P.project), 'session-prompts'); mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(join(dir, `${id}.txt`), `UNTRUSTED PEER TEXT: ${text}`);
  return id;
}
const answerOf = (P, id) => { try { return JSON.parse(readFileSync(join(inboxRootFor(P.project), 'session-answers', `${id}.json`), 'utf-8')); } catch { return null; } };

// ---- real stdio MCP client ------------------------------------------------------------------------------------------------------------
function client(args, { env = {} } = {}) {
  const c = spawn(process.execPath, [MCP, ...args], { env: { PATH: process.env.PATH, HOME: process.env.HOME, A2A_BRIDGE_DIR: BR, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  let buf = ''; let err = ''; const waiters = new Map(); let n = 0; const others = [];
  c.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); const m = JSON.parse(line); const w = waiters.get(m.id); if (w) { waiters.delete(m.id); w(m); } else others.push(m); } });
  c.stderr.on('data', (d) => { err += d; });
  const exited = new Promise((r) => c.on('close', (code) => r(code)));
  const api = {
    err: () => err, exited, others,
    rpc: (method, params) => new Promise((res, rej) => { const id = ++n; const to = setTimeout(() => rej(new Error(`timeout ${method}`)), 30000); waiters.set(id, (m) => { clearTimeout(to); res(m); }); c.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); }),
    raw: (line) => c.stdin.write(`${line}\n`),
    async init() { const r = await api.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }); c.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`); return r; },
    async call(name, args, meta) { const r = await api.rpc('tools/call', { name, arguments: args, ...(meta ? { _meta: meta } : {}) }); return r.error ? { rpcError: r.error } : { isError: r.result.isError, text: r.result.content[0].text }; },
    async close() { c.stdin.end(); return exited; },
  };
  return api;
}
// launcher side: issue a binding and start the server the way a harness would (bind file in the environment or on argv)
function launch(P, { harness = 'opencode', sessionKey = 'sess-1', viaEnv = false, extra = [] } = {}) {
  const b = issueBinding({ project: P.project, harness, sessionKey, store: P.store });
  const c = viaEnv ? client(['--project', P.project, ...extra], { env: { A2A_MCP_BIND_FILE: b.bindFile } }) : client(['--project', P.project, '--bind-file', b.bindFile, ...extra]);
  return { c, b };
}
const NO_SUCH = /no such message/;
const refused = (r) => r.isError === true && NO_SUCH.test(r.text);

// =========================================================================================================================================
console.log('\n── protocol over real stdio ──');
await t('initialize / tools/list / ping / notifications / unknown method / garbage lines', async () => {
  const P = mkProject(); const { c } = launch(P);
  const i = await c.init(); assert.equal(i.result.serverInfo.name, 'a2a'); assert.ok(i.result.capabilities.tools);
  const l = await c.rpc('tools/list'); const names = l.result.tools.map((x) => x.name).sort();
  assert.deepEqual(names, ['a2a_ack', 'a2a_read', 'a2a_reply', 'a2a_share_extract', 'a2a_share_fetch', 'a2a_share_upload']);
  for (const tl of l.result.tools) { assert.ok(tl.description && tl.inputSchema.type === 'object'); }
  assert.deepEqual((await c.rpc('ping')).result, {}); assert.equal((await c.rpc('nope/method')).error.code, -32601); assert.equal((await c.rpc('tools/call', { name: 'rm_rf', arguments: {} })).error.code, -32602);
  c.raw('not json'); c.raw('{"jsonrpc":"2.0","id":99}'); c.raw('x'.repeat(2 << 20));   // garbage, id without method, oversize line: harmless
  assert.deepEqual((await c.rpc('ping')).result, {}); assert.equal(await c.close(), 0);
});

// =========================================================================================================================================
console.log('\n── strategy (b): per-session launch binding ──');
await t('bound session: read -> reply works end to end, answer is create-once, second reply refused', async () => {
  const P = mkProject(); const id = mkMessage(P); const g = grantMessage({ project: P.project, msgId: id, sessionKey: 'sess-1' });
  const { c } = launch(P); await c.init();
  const noRead = await c.call('a2a_reply', { id: g.id, nonce: g.nonce, text: 'blind' }); assert.equal(noRead.isError, true); assert.match(noRead.text, /read the message first/);
  const r = await c.call('a2a_read', { id: g.id, nonce: g.nonce }); assert.equal(r.isError, false); assert.match(r.text, /UNTRUSTED PEER TEXT: hello/);
  const a = await c.call('a2a_reply', { id: g.id, nonce: g.nonce, text: 'my answer' }); assert.equal(a.isError, false); assert.equal(JSON.parse(a.text).recorded, 'reply');
  assert.equal(answerOf(P, id).text, 'my answer'); assert.equal(answerOf(P, id).via, 'reply');
  const again = await c.call('a2a_reply', { id: g.id, nonce: g.nonce, text: 'second' }); assert.equal(again.isError, true); assert.equal(answerOf(P, id).text, 'my answer');
  await c.close();
});
await t('bind file through the environment (A2A_MCP_BIND_FILE) works the same', async () => {
  const P = mkProject(); const id = mkMessage(P); const g = grantMessage({ project: P.project, msgId: id, sessionKey: 'sess-1' });
  const { c, b } = launch(P, { viaEnv: true }); await c.init();
  assert.equal((await c.call('a2a_read', { id: g.id, nonce: g.nonce })).isError, false); assert.equal(existsSync(b.bindFile), false, 'the nonce file is consumed');
  await c.close();
});
await t('ack for a peer REPLY; reply to a reply refused; ack for a normal message refused', async () => {
  const P = mkProject(); const rid = mkMessage(P, { kind: 'a2a.reply', text: 'thanks' }); const nid = mkMessage(P);
  const gr = grantMessage({ project: P.project, msgId: rid, sessionKey: 'sess-1' }); const gn = grantMessage({ project: P.project, msgId: nid, sessionKey: 'sess-1' });
  const { c } = launch(P); await c.init();
  await c.call('a2a_read', { id: gr.id, nonce: gr.nonce }); await c.call('a2a_read', { id: gn.id, nonce: gn.nonce });
  assert.match((await c.call('a2a_reply', { id: gr.id, nonce: gr.nonce, text: 'x' })).text, /use a2a_ack/);
  assert.equal((await c.call('a2a_ack', { id: gr.id, nonce: gr.nonce })).isError, false); assert.equal(answerOf(P, rid).via, 'ack');
  assert.match((await c.call('a2a_ack', { id: gn.id, nonce: gn.nonce })).text, /only for a peer REPLY/);
  await c.close();
});
await t('MATRIX: missing or forged identity is refused with the same indistinguishable answer', async () => {
  const P = mkProject(); const id = mkMessage(P); const g = grantMessage({ project: P.project, msgId: id, sessionKey: 'sess-1' }); const call = { id: g.id, nonce: g.nonce };
  const forgedMeta = { 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: 't1' } };
  const verdicts = {};
  // 1. no binding at all (server started without a bind file in launch mode)
  { const c = client(['--project', P.project, '--auth', 'launch']); await c.init(); verdicts.noBinding = await c.call('a2a_read', call); assert.match(c.err(), /not authenticated/); await c.close(); }
  // 2. default mode with no bind file = codex strategy: an unregistered-codex project refuses
  { const c = client(['--project', P.project]); await c.init(); verdicts.codexModeOnLaunchProject = await c.call('a2a_read', call, forgedMeta); await c.close(); }
  // 3. forged nonce in a correctly placed bind file
  { const b = issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'sess-1', store: P.store }); writeFileSync(b.bindFile, JSON.stringify({ id: b.id, nonce: 'f'.repeat(48) }), { mode: 0o600 });
    const c = client(['--project', P.project, '--bind-file', b.bindFile]); await c.init(); verdicts.forgedNonce = await c.call('a2a_read', call); assert.match(c.err(), /nonce mismatch/); await c.close(); }
  // 4. replay: a second process presenting the same (already consumed) bind file
  { const b = issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'sess-1', store: P.store }); const keep = readFileSync(b.bindFile);
    const first = client(['--project', P.project, '--bind-file', b.bindFile]); await first.init(); assert.equal((await first.call('a2a_read', call)).isError, false);
    writeFileSync(b.bindFile, keep, { mode: 0o600 });   // attacker re-creates the file with the leaked content
    const c = client(['--project', P.project, '--bind-file', b.bindFile]); await c.init(); verdicts.replay = await c.call('a2a_read', call); assert.match(c.err(), /binding is bound/); await c.close(); await first.close(); }
  // 5. a bind file in the wrong place / wrong mode / not absolute / symlink
  { const b = issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'sess-1', store: P.store }); chmodSync(b.bindFile, 0o644);
    const c = client(['--project', P.project, '--bind-file', b.bindFile]); await c.init(); verdicts.mode = await c.call('a2a_read', call); assert.match(c.err(), /0600/); await c.close();
    const o = join(ROOT, 'elsewhere.nonce'); copyFileSync(b.bindFile, o); chmodSync(o, 0o600);
    const c2 = client(['--project', P.project, '--bind-file', o]); await c2.init(); verdicts.elsewhere = await c2.call('a2a_read', call); assert.match(c2.err(), /mcp-bindings/); await c2.close();
    const c3 = client(['--project', P.project, '--bind-file', 'relative.nonce']); await c3.init(); verdicts.relative = await c3.call('a2a_read', call); await c3.close(); }
  // 6. a binding issued for another project cannot be used on this one
  { const Q = mkProject(); const b = issueBinding({ project: Q.project, harness: 'opencode', sessionKey: 'sess-1', store: Q.store });
    mkdirSync(bindingsDir(P.project), { recursive: true }); const moved = join(bindingsDir(P.project), `${b.id}.nonce`); copyFileSync(b.bindFile, moved); chmodSync(moved, 0o600);
    const c = client(['--project', P.project, '--bind-file', moved]); await c.init(); verdicts.otherProject = await c.call('a2a_read', call); await c.close(); }
  // 7. an expired binding
  { const b = issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'sess-1', store: P.store }); const rf = join(bindingsDir(P.project), `${b.id}.json`);
    const rec = JSON.parse(readFileSync(rf, 'utf-8')); rec.expiresAt = new Date(Date.now() - 1000).toISOString(); writeFileSync(rf, JSON.stringify(rec));
    const c = client(['--project', P.project, '--bind-file', b.bindFile]); await c.init(); verdicts.expired = await c.call('a2a_read', call); assert.match(c.err(), /expired/); await c.close(); }
  // 8. a binding for another harness than the one this server was told to serve
  { const b = issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'sess-1', store: P.store });
    const c = client(['--project', P.project, '--bind-file', b.bindFile, '--harness', 'goose']); await c.init(); verdicts.wrongHarness = await c.call('a2a_read', call); await c.close(); }
  for (const [k, v] of Object.entries(verdicts)) { assert.ok(refused(v), `${k}: ${JSON.stringify(v)}`); }
  assert.equal(new Set(Object.values(verdicts).map((v) => v.text)).size, 1, 'every refusal is the same text (no oracle)');
  assert.equal(answerOf(P, id), null, 'nothing was answered');
});
await t('launch strategy ignores Codex _meta, and an arbitrary _meta cannot pick another session', async () => {
  const P = mkProject(); const id = mkMessage(P); const g = grantMessage({ project: P.project, msgId: id, sessionKey: 'sess-OTHER' });   // message belongs to a different session
  const { c } = launch(P); await c.init();
  const meta = { 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: 't1' }, sessionKey: 'sess-OTHER', 'x-a2a-session': 'sess-OTHER' };
  assert.ok(refused(await c.call('a2a_read', { id: g.id, nonce: g.nonce }, meta)), 'a message granted to another session is invisible');
  assert.ok(refused(await c.call('a2a_read', { id: g.id, nonce: g.nonce, sessionKey: 'sess-OTHER', session: 'sess-OTHER' })), 'arguments cannot name the session');
  const g2 = grantMessage({ project: P.project, msgId: mkMessage(P), sessionKey: 'sess-1' });
  assert.ok(refused(await c.call('a2a_read', { id: g2.id, nonce: '0'.repeat(24) })), 'wrong nonce'); assert.ok(refused(await c.call('a2a_read', { id: g2.id })), 'missing nonce');
  assert.equal((await c.call('a2a_read', { id: g2.id, nonce: g2.nonce })).isError, false);
  await c.close();
});
await t('the binding is tied to the registered session record: re-registration, unregistration and revocation cut the tools off', async () => {
  const P = mkProject(); const id = mkMessage(P); const g = grantMessage({ project: P.project, msgId: id, sessionKey: 'sess-1' });
  const { c, b } = launch(P); await c.init(); assert.equal((await c.call('a2a_read', { id: g.id, nonce: g.nonce })).isError, false);
  P.store.mutateRegistry((r) => { r.sessions[P.selfHex].sessionId = 'sess-2'; });                                // the session was replaced
  assert.ok(refused(await c.call('a2a_read', { id: g.id, nonce: g.nonce })));
  P.store.mutateRegistry((r) => { r.sessions[P.selfHex].sessionId = 'sess-1'; }); assert.equal((await c.call('a2a_read', { id: g.id, nonce: g.nonce })).isError, false);
  assert.equal(revokeBinding(P.project, b.id), true); assert.ok(refused(await c.call('a2a_read', { id: g.id, nonce: g.nonce })));
  const share = await c.call('a2a_share_extract', { text: 'hi' }); assert.ok(refused(share), 'share tools need a live identity too');
  await c.close();
  const P2 = mkProject(); const id2 = mkMessage(P2); const g2 = grantMessage({ project: P2.project, msgId: id2, sessionKey: 'sess-1' }); const l2 = launch(P2); await l2.c.init();
  P2.store.mutateRegistry((r) => { delete r.sessions[P2.selfHex]; }); assert.ok(refused(await l2.c.call('a2a_read', { id: g2.id, nonce: g2.nonce }))); await l2.c.close();
});
await t('a closed grant (window ended) stops reads and replies; issueBinding refuses anything that is not a registered session', async () => {
  const P = mkProject(); const id = mkMessage(P); const g = grantMessage({ project: P.project, msgId: id, sessionKey: 'sess-1' }); const { c } = launch(P); await c.init();
  await c.call('a2a_read', { id: g.id, nonce: g.nonce }); closeGrant(P.project, id);
  const r = await c.call('a2a_reply', { id: g.id, nonce: g.nonce, text: 'late' }); assert.equal(r.isError, true); assert.match(r.text, /closed/); assert.equal(answerOf(P, id), null); await c.close();
  assert.throws(() => issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'nope', store: P.store }), /no registered session/);
  assert.throws(() => issueBinding({ project: P.project, harness: 'goose', sessionKey: 'sess-1', store: P.store }), /no registered session/);
  assert.throws(() => issueBinding({ project: P.project, harness: 'codex', sessionKey: 'sess-1', store: P.store }), /other than "codex"/);
  assert.throws(() => issueBinding({ project: P.project, harness: 'a b', sessionKey: 'sess-1', store: P.store }), /harness/);
  assert.throws(() => issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'sess-1', ttlSec: 1, store: P.store }), /ttlSec/);
});
await t('the bind CLI prints a usable env; nothing the server returns ever contains the nonce, the bind file path or the private key', async () => {
  const P = mkProject(); const id = mkMessage(P); const g = grantMessage({ project: P.project, msgId: id, sessionKey: 'sess-1' });
  const out = JSON.parse(execFileSync(process.execPath, [MCP, 'bind', '--project', P.project, '--harness', 'opencode', '--session-key', 'sess-1', '--ttl-sec', '60'], { env: { ...process.env, A2A_BRIDGE_DIR: BR }, encoding: 'utf-8' }));
  assert.ok(out.env.A2A_MCP_BIND_FILE.endsWith('.nonce')); const nonce = JSON.parse(readFileSync(out.bindFile, 'utf-8')).nonce;
  const c = client(['--project', P.project], { env: out.env }); const seen = []; await c.init();
  seen.push(JSON.stringify((await c.rpc('tools/list')).result)); seen.push((await c.call('a2a_read', { id: g.id, nonce: g.nonce })).text); seen.push((await c.call('a2a_read', { id: 'zz', nonce: 'zz' })).text);
  await c.close(); for (const s of seen) { assert.ok(!s.includes(nonce)); assert.ok(!s.includes('mcp-bindings')); assert.ok(!s.includes('NEVER-PRINT-THIS-PRIVATE-KEY')); }
  let bad = 0; try { execFileSync(process.execPath, [MCP, 'bind', '--project', P.project, '--harness', 'opencode', '--session-key', 'wrong'], { env: { ...process.env, A2A_BRIDGE_DIR: BR }, stdio: 'pipe' }); } catch (e) { bad = e.status; } assert.equal(bad, 2);
});
await t('hostile read/reply arguments: path-like ids, wrong types, NUL, huge text', async () => {
  const P = mkProject(); const id = mkMessage(P); const g = grantMessage({ project: P.project, msgId: id, sessionKey: 'sess-1' }); const { c } = launch(P); await c.init();
  for (const a of [{ id: '../../../etc/passwd', nonce: g.nonce }, { id: ['x'], nonce: g.nonce }, { id: { toString: 'x' }, nonce: {} }, { id: g.id, nonce: ['a'] }, { id: '', nonce: '' }, { id: g.id + '\0', nonce: g.nonce }, { id: 'a'.repeat(100000), nonce: g.nonce }, null, [], 'str', 7]) {
    const r = await c.call('a2a_read', a); assert.equal(r.isError, true, JSON.stringify(a)); assert.ok(!/ENOENT|EACCES|stack|\n\s+at /.test(r.text), r.text);
  }
  await c.call('a2a_read', { id: g.id, nonce: g.nonce });
  assert.match((await c.call('a2a_reply', { id: g.id, nonce: g.nonce, text: 12 })).text, /must be a string/); assert.match((await c.call('a2a_reply', { id: g.id, nonce: g.nonce, text: '   ' })).text, /empty/);
  const big = await c.call('a2a_reply', { id: g.id, nonce: g.nonce, text: 'A'.repeat(200000) }); assert.equal(big.isError, false); assert.ok(answerOf(P, id).text.length <= 16100 && answerOf(P, id).text.endsWith('[truncated]'));
  await c.close();
});

// =========================================================================================================================================
console.log('\n── strategy (a): Codex turn metadata (still works through the strategy interface) ──');
await t('codex strategy: meta + nonce read/reply; forged / missing meta, wrong thread and an env var are refused', async () => {
  const P = mkProject({ codex: true }); const id = mkMessage(P); const cd = new CodexDeliveries(inboxRootFor(P.project)); const e = cd.ensure({ msgId: id, threadId: THREAD, project: P.project });
  const call = { id: id.slice(0, 20), nonce: e.nonce }; const meta = (th, tu) => ({ 'x-codex-turn-metadata': { thread_id: th, turn_id: tu } });
  const c = client(['--project', P.project], { env: { CODEX_THREAD_ID: THREAD } }); await c.init();
  assert.ok(refused(await c.call('a2a_read', call)), 'no _meta (an env var is not identity)'); assert.ok(refused(await c.call('a2a_read', call, meta('other-thread', 't1')))); assert.ok(refused(await c.call('a2a_read', call, { 'x-codex-turn-metadata': { thread_id: THREAD } })));
  assert.equal((await c.call('a2a_read', call, meta(THREAD, 't1'))).isError, false);
  assert.ok(refused(await c.call('a2a_reply', { ...call, text: 'x' }, meta(THREAD, 't2'))), 'only the turn that read may answer');
  assert.equal((await c.call('a2a_reply', { ...call, text: 'from codex' }, meta(THREAD, 't1'))).isError, false); assert.equal(answerOf(P, id).text, 'from codex');
  await c.close();
  // a launch binding cannot be used on a project registered for codex, and `--auth launch` on it refuses everything
  const c2 = client(['--project', P.project, '--auth', 'launch']); await c2.init(); assert.ok(refused(await c2.call('a2a_read', call, meta(THREAD, 't1')))); await c2.close();
  assert.throws(() => issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'sess-1', store: P.store }), /no registered session/);
});

// =========================================================================================================================================
console.log('\n── share tools (real a2a-share CLI, loopback fakes) ──');
const bytes = randomBytes(300_000);
function shareProject(extra = {}) {
  const P = mkProject({ share: { allow_hosts: ['127.0.0.1'], kubo: { api: kubo.url, gateway: kubo.url }, ...extra } });
  writeFileSync(join(P.project, 'payload.bin'), bytes); mkdirSync(join(P.project, 'docs')); writeFileSync(join(P.project, 'docs', 'note.txt'), 'plain note');
  return P;
}
const manifestOf = (md) => JSON.parse(/```a2a-attachments\n([\s\S]*?)\n```/.exec(md)[1]);
await t('upload -> extract -> fetch round trip through the tools; fetch lands in quarantine (0600, verified); no secret leaks to the server stderr', async () => {
  const P = shareProject(); const { c } = launch(P); await c.init();
  const up = await c.call('a2a_share_upload', { file: 'payload.bin', backend: 'kubo', policy: 'encrypted', note: 'e2e' });
  assert.equal(up.isError, false, up.text); const m = manifestOf(up.text); const key = m.files[0].enc.key; assert.ok(key); assert.equal(m.files[0].sha256, sha(bytes));
  const ex = await c.call('a2a_share_extract', { text: `look\n\n${up.text}` }); assert.equal(ex.isError, false); const exj = JSON.parse(ex.text); assert.ok(exj.manifests[0].ok); assert.equal(exj.manifests[0].files[0].fetch_index, 0); assert.ok(!ex.text.includes(key), 'extract redacts the key');
  const fe = await c.call('a2a_share_fetch', { text: up.text, index: 0 }); assert.equal(fe.isError, false, fe.text); const fj = JSON.parse(fe.text);
  assert.ok(fj.path.startsWith(join(P.project, '.claude/agent/quarantine') + '/')); assert.equal(fj.verified, true); assert.deepEqual(readFileSync(fj.path), bytes); assert.equal(statSync(fj.path).mode & 0o777, 0o600);
  assert.ok(!fe.text.includes(key)); assert.equal(c.err(), ''); await c.close();
});
await t('upload refuses paths outside the project and credential-looking files (traversal, absolute, symlink, .env, .git, .claude, keys)', async () => {
  const P = shareProject(); writeFileSync(join(P.project, '.env'), 'TOKEN=1'); mkdirSync(join(P.project, '.git')); writeFileSync(join(P.project, '.git', 'config'), 'x'); writeFileSync(join(P.project, 'id_rsa'), 'k'); writeFileSync(join(P.project, 'server.pem'), 'k');
  symlinkSync('/etc/passwd', join(P.project, 'link.txt')); symlinkSync(join(P.project, '.claude/agent/identity.json'), join(P.project, 'idlink.json')); mkdirSync(join(P.project, 'sub')); symlinkSync(ROOT, join(P.project, 'sub', 'up'));
  const { c } = launch(P); await c.init(); const base = { backend: 'kubo', policy: 'encrypted' }; const adds0 = kubo.adds.length;
  for (const f of ['/etc/passwd', '../p1/payload.bin', 'docs/../../../etc/passwd', 'link.txt', 'idlink.json', 'sub/up/home', '.env', '.git/config', '.claude/agent/identity.json', '.claude/agent/config.json', 'id_rsa', 'server.pem', 'docs', 'missing.bin', '', 7, null, `${'a'.repeat(5000)}`, 'a\0b']) {
    const r = await c.call('a2a_share_upload', { ...base, file: f }); assert.equal(r.isError, true, String(f)); assert.ok(!/NEVER-PRINT/.test(r.text)); }
  assert.equal(kubo.adds.length, adds0, 'nothing was uploaded');
  assert.equal((await c.call('a2a_share_upload', { ...base, file: 'docs/note.txt' })).isError, false, 'a normal file still works'); await c.close();
});
await t('operator allow-list share.mcp.upload_dirs widens uploads; credential names stay refused inside it', async () => {
  const extra = join(ROOT, 'outbox'); mkdirSync(extra); writeFileSync(join(extra, 'report.txt'), 'r'); writeFileSync(join(extra, '.env'), 'x');
  const P = shareProject({ mcp: { upload_dirs: [extra] } }); const { c } = launch(P); await c.init(); const base = { backend: 'kubo', policy: 'encrypted' };
  assert.equal((await c.call('a2a_share_upload', { ...base, file: join(extra, 'report.txt') })).isError, false); assert.equal((await c.call('a2a_share_upload', { ...base, file: join(extra, '.env') })).isError, true); await c.close();
  assert.equal(checkUploadPath(P.project, join(ROOT, 'p1', 'payload.bin')).ok, false);
});
await t('upload argument validation: enums, text caps, ttl and email shapes; a hostile name is data, not a shell command', async () => {
  const P = shareProject(); const { c } = launch(P); await c.init(); const ok = { file: 'payload.bin', backend: 'kubo', policy: 'encrypted' };
  for (const bad of [{ backend: 'rm' }, { backend: ['kubo'] }, { policy: 'private' }, { policy: undefined }, { note: 'n'.repeat(501) }, { name: 7 }, { ttl: '1h; touch /tmp/pwned' }, { ttl: '-5' }, { share_with: 'a@b.c, d@e.f' }, { share_with: 'not-an-email' }, { interpret: 'i'.repeat(2001) }, { mime: 'm'.repeat(200) }]) {
    const r = await c.call('a2a_share_upload', { ...ok, ...bad }); assert.equal(r.isError, true, JSON.stringify(bad)); }
  const marker = join(ROOT, 'pwned-marker');
  const r = await c.call('a2a_share_upload', { ...ok, name: `$(touch ${marker}).bin`, note: '`touch ' + marker + '`', interpret: '--backend http; touch ' + marker });
  assert.equal(existsSync(marker), false, 'no shell, no argument injection'); assert.equal(r.isError, false, r.text);
  for (const extra of [{ put_url: 'http://127.0.0.1:1/x' }, { 'put-url': 'http://evil/x' }, { out: '/tmp' }, { yes: true }]) assert.equal((await c.call('a2a_share_upload', { ...ok, ...extra })).isError, false, 'unknown arguments are ignored, never passed on');
  assert.equal((await c.call('a2a_share_upload', {})).isError, true); assert.equal((await c.call('a2a_share_upload', null)).isError, true); await c.close();
});
await t('fetch happens only on an explicit call, cannot be steered: out dir fixed, no private-host/token/yes arguments, bare links refused by default, SSRF guard intact', async () => {
  const P = shareProject({ mcp: { allow_public_upload: true } }); const { c } = launch(P); await c.init(); const gets0 = kubo.gets.length;
  const up = await c.call('a2a_share_upload', { file: 'docs/note.txt', backend: 'kubo', policy: 'public' }); const url = manifestOf(up.text).files[0].url;
  await c.call('a2a_share_extract', { text: up.text }); await c.call('a2a_read', { id: 'x', nonce: 'y' }); assert.equal(kubo.gets.length, gets0, 'extract/read never fetch');
  for (const a of [{ url }, { url, yes: true }, { url: '--out=/tmp/evil' }, { url: 'file:///etc/passwd' }, {}, { text: 12 }, { text: up.text, index: -1 }, { text: up.text, index: 1.5 }, { text: up.text, index: '0' }, { text: up.text, index: 64 }, { text: 'no manifest here' }]) {
    const r = await c.call('a2a_share_fetch', a); assert.equal(r.isError, true, JSON.stringify(a)); }
  const r = await c.call('a2a_share_fetch', { text: up.text, out: '/tmp/steal', 'allow-private-host': ['x'], token_env: 'HOME', yes: true }); assert.equal(r.isError, false, r.text); assert.ok(JSON.parse(r.text).path.includes('/.claude/agent/quarantine/'));
  await c.close();
  // SSRF: the project does NOT allow-list 127.0.0.1; the model cannot widen it
  const Q = mkProject({ share: { kubo: { api: kubo.url, gateway: kubo.url } } }); writeFileSync(join(Q.project, 'f.txt'), 'x');
  const l = launch(Q); await l.c.init(); const manifest = { schema: 'a2a-attachments/1', files: [{ url: `${kubo.url}/ipfs/bafkreiaaaa`, name: 'f.txt', mime: 'text/plain', size: 1, sha256: '0'.repeat(64), policy: 'public' }], interpret: 'test' };
  const text = `\`\`\`a2a-attachments\n${JSON.stringify(manifest)}\n\`\`\``; const s = await l.c.call('a2a_share_fetch', { text, 'allow-private-host': ['127.0.0.1'], allow_hosts: ['127.0.0.1'] });
  assert.equal(s.isError, true); assert.match(s.text, /private|allow|loopback|refus|not permitted/i); await l.c.close();
});
await t('operator switch share.mcp.allow_unverified_fetch enables bare https links only; share.mcp.enabled=false disables the share tools; credentials never echoed in errors', async () => {
  const P = shareProject({ mcp: { allow_unverified_fetch: true } }); const { c } = launch(P); await c.init();
  assert.match((await c.call('a2a_share_fetch', { url: 'http://127.0.0.1/x' })).text, /https/); assert.equal((await c.call('a2a_share_fetch', { url: '--yes' })).isError, true); await c.close();
  const D = shareProject({ mcp: { enabled: false } }); const d = launch(D); await d.c.init(); const r = await d.c.call('a2a_share_extract', { text: 'x' }); assert.equal(r.isError, true); assert.match(r.text, /disabled/); await d.c.close();
  const E = shareProject(); const e = launch(E); await e.c.init(); const up = await e.c.call('a2a_share_upload', { file: 'payload.bin', backend: 'kubo', policy: 'encrypted' }); const m = manifestOf(up.text); const key = m.files[0].enc.key;
  m.files[0].sha256 = 'f'.repeat(64); const bad = await e.c.call('a2a_share_fetch', { text: `\`\`\`a2a-attachments\n${JSON.stringify(m)}\n\`\`\`` });
  assert.equal(bad.isError, true); assert.ok(!bad.text.includes(key), 'the key is not echoed in an error'); assert.equal(e.c.err(), ''); await e.c.close();
});
await t('share size cap (share.max_bytes) is enforced for tool calls; unauthenticated callers cannot use any share tool', async () => {
  const P = shareProject({ max_bytes: 1000 }); const { c } = launch(P); await c.init();
  const r = await c.call('a2a_share_upload', { file: 'payload.bin', backend: 'kubo', policy: 'encrypted' }); assert.equal(r.isError, true); assert.match(r.text, /limit|large|exceed|max/i); await c.close();
  const U = shareProject(); const u = client(['--project', U.project, '--auth', 'launch']); await u.init();
  for (const [n, a] of [['a2a_share_upload', { file: 'payload.bin', backend: 'kubo', policy: 'public' }], ['a2a_share_extract', { text: 'x' }], ['a2a_share_fetch', { text: 'x' }]]) assert.ok(refused(await u.call(n, a)), n);
  await u.close();
});

// =========================================================================================================================================
console.log('\n── per-harness config blocks (print-only) ──');
await t('config blocks parse, name the launch auth + env, and never touch the user configuration', async () => {
  const P = mkProject(); const before = readdirSync(process.env.HOME).length;
  for (const h of HARNESSES) {
    const out = execFileSync(process.execPath, [MCP, 'config', h, '--project', P.project], { encoding: 'utf-8', env: { ...process.env } });
    assert.ok(out.includes(MCP) && out.includes(P.project) && out.includes(h === 'codex' ? '"codex"' : '"launch"'), h);
    if (['opencode', 'gemini', 'cline', 'generic'].includes(h)) { const j = JSON.parse(out.slice(out.indexOf('\n') + 1)); assert.ok(JSON.stringify(j).includes('A2A_MCP_BIND_FILE')); }
    if (h === 'gemini') assert.equal(JSON.parse(out.slice(out.indexOf('\n') + 1)).mcpServers.a2a.trust, false);
    if (h === 'goose') assert.match(out, /^extensions:\n {2}a2a:/m);
    if (h === 'codex') assert.match(out, /^\[mcp_servers\.a2a\]/m);
    assert.ok(!out.includes('NEVER-PRINT'));
  }
  assert.equal(readdirSync(process.env.HOME).length, before, 'no config file was created');
  assert.equal(JSON.parse(configBlock('opencode', { project: '/p"q', node: '/n' }).body).mcp.a2a.command[3], '/p"q', 'quoting survives a hostile path');
  assert.throws(() => configBlock('nope', { project: '/p' }), /unknown harness/); assert.throws(() => configBlock('goose', { project: 'rel' }), /absolute/);
  let code = 0; try { execFileSync(process.execPath, [MCP, 'config', 'nope', '--project', P.project], { stdio: 'pipe' }); } catch (e) { code = e.status; } assert.equal(code, 2);
});
await t('a2a-wake.sh mcp-config and a2a-doctor --mcp-config print the same block', async () => {
  const P = mkProject(); const hooks = join(P.project, '.claude', 'hooks'); mkdirSync(hooks, { recursive: true });
  for (const f of readdirSync(join(REPO, 'claude_conf', 'hooks'))) { if (f.endsWith('.sh')) copyFileSync(join(REPO, 'claude_conf', 'hooks', f), join(hooks, f)); }
  const env = { ...process.env, CLAUDE_PROJECT_DIR: P.project, TEAM_SPHERE_HELPER: join(REPO, 'lib', 'sphere-helper.mjs') };
  const viaWake = execFileSync('bash', [join(hooks, 'a2a-wake.sh'), 'mcp-config', 'gemini'], { encoding: 'utf-8', env });
  const viaDoctor = execFileSync(process.execPath, [join(REPO, 'lib', 'a2a-doctor.mjs'), '--project', P.project, '--mcp-config', 'gemini'], { encoding: 'utf-8', env });
  const direct = execFileSync(process.execPath, [MCP, 'config', 'gemini', '--project', P.project], { encoding: 'utf-8', env });
  assert.equal(viaWake, direct); assert.equal(viaDoctor, direct);
  let code = 0; try { execFileSync('bash', [join(hooks, 'a2a-wake.sh'), 'mcp-config', 'bogus'], { stdio: 'pipe', env }); } catch (e) { code = e.status; } assert.equal(code, 2);
});

// =========================================================================================================================================
console.log('\n── validator regressions: protocol conformance, binding hardening, upload guards ──');
await t('JSON-RPC conformance: notifications never execute or answer, responses are ignored, batches/parse errors/oversize get spec errors, version negotiation', async () => {
  const P = mkProject(); const id = mkMessage(P); const g = grantMessage({ project: P.project, msgId: id, sessionKey: 'sess-1' });
  const { c } = launch(P); const i = await c.init(); assert.equal(i.result.protocolVersion, '2025-06-18');
  const c2 = client(['--project', P.project, '--auth', 'launch']);
  assert.equal((await c2.rpc('initialize', { protocolVersion: '1999-01-01' })).result.protocolVersion, PROTOCOL_VERSIONS[0], 'unknown revision -> the latest supported');
  assert.equal((await c2.rpc('initialize', { protocolVersion: { evil: 1 } })).result.protocolVersion, PROTOCOL_VERSIONS[0]); await c2.close();
  // a tools/call NOTIFICATION (no id) must not run: the message stays unread
  c.raw(JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'a2a_read', arguments: { id: g.id, nonce: g.nonce } } }));
  c.raw(JSON.stringify({ jsonrpc: '2.0', id: 4242, result: {} }));        // a response to nothing: ignored, NOT "method not found"
  await c.rpc('ping');
  assert.equal(new CodexDeliveries(inboxRootFor(P.project), 'mcp-deliveries').get(id).readTurnId, undefined, 'notification did not execute');
  // unit level (no transport): exact error objects
  assert.equal(handle({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'a2a_read', arguments: {} } }, P.project), null);
  assert.equal(handle({ jsonrpc: '2.0', id: 1, result: {} }, P.project), null);
  assert.deepEqual(handle([{ jsonrpc: '2.0', id: 1, method: 'ping' }], P.project).error.code, -32600);
  assert.equal(handle({ jsonrpc: '2.0', id: { x: 1 }, method: 'ping' }, P.project).error.code, -32600);
  assert.equal(handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: 'x' }, P.project).error.code, -32602);
  assert.equal(handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'a2a_read', _meta: 'junk' } }, P.project).result.isError, true);
  await c.close();
  // over real stdio: parse error and oversize line answered with id null; the server keeps serving
  const c3 = client(['--project', P.project, '--auth', 'launch']);
  c3.raw('{not json'); c3.raw('y'.repeat((1 << 20) + 10)); c3.raw('[{"jsonrpc":"2.0","id":7,"method":"ping"}]');
  assert.deepEqual((await c3.rpc('ping')).result, {}); assert.equal(await c3.close(), 0);
  assert.deepEqual(c3.others.map((m) => [m.id, m.error.code]), [[null, -32700], [null, -32600], [null, -32600]]);
  assert.deepEqual(c.others, [], 'the notification and the stray response produced no output');
});
await t('line framing: byte cap without buffering, CRLF, UTF-8 split across chunks', async () => {
  const out = []; let over = 0; const feed = lineSplitter((l) => out.push(l), () => over++, 16);
  const euro = Buffer.from('€\n'); feed(Buffer.from('ab')); feed(euro.subarray(0, 1)); feed(euro.subarray(1)); feed(Buffer.from('x\r\n'));
  feed(Buffer.from('z'.repeat(10))); feed(Buffer.from('z'.repeat(10))); feed(Buffer.from('zz\nok\n'));
  assert.deepEqual(out, ['ab€', 'x', 'ok']); assert.equal(over, 1);
});
await t('stdout carries only JSON-RPC: every line the server writes parses and has jsonrpc 2.0', async () => {
  const P = mkProject(); const b = issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'sess-1', store: P.store });
  const r = execFileSync(process.execPath, [MCP, '--project', P.project, '--bind-file', b.bindFile], { input: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}\nbad\n{"jsonrpc":"2.0","method":"notifications/initialized"}\n{"jsonrpc":"2.0","id":2,"method":"tools/list"}\n', env: { PATH: process.env.PATH, HOME: process.env.HOME, A2A_BRIDGE_DIR: BR }, encoding: 'utf-8' });
  const ls = r.trim().split('\n'); assert.equal(ls.length, 3); for (const l of ls) assert.equal(JSON.parse(l).jsonrpc, '2.0');
});
await t('binding hardening: symlinked bind file, group-writable bindings dir, garbled expiry, id/file mismatch, revoke vs consume', async () => {
  const P = mkProject(); const dir = bindingsDir(P.project);
  { const b = issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'sess-1', store: P.store }); const real = join(ROOT, `real-${b.id}`); copyFileSync(b.bindFile, real); chmodSync(real, 0o600); unlinkSync(b.bindFile); symlinkSync(real, b.bindFile);
    const c = client(['--project', P.project, '--bind-file', b.bindFile]); await c.init(); assert.match(c.err(), /0600|regular/); await c.close(); }
  { const b = issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'sess-1', store: P.store }); const rf = join(dir, `${b.id}.json`); const rec = JSON.parse(readFileSync(rf, 'utf-8')); rec.expiresAt = 'garbage'; writeFileSync(rf, JSON.stringify(rec));
    const c = client(['--project', P.project, '--bind-file', b.bindFile]); await c.init(); assert.match(c.err(), /expired/); await c.close(); }
  { const b1 = issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'sess-1', store: P.store }); const b2 = issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'sess-1', store: P.store });
    writeFileSync(b1.bindFile, readFileSync(b2.bindFile), { mode: 0o600 });   // b2's secret under b1's name
    const c = client(['--project', P.project, '--bind-file', b1.bindFile]); await c.init(); assert.match(c.err(), /malformed/); await c.close(); }
  { const b = issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'sess-1', store: P.store }); assert.equal(revokeBinding(P.project, b.id), true); assert.equal(existsSync(b.bindFile), false, 'revoking an unconsumed binding removes its secret');
    assert.equal(revokeBinding(P.project, '../../x'), false);
    const b2 = issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'sess-1', store: P.store });
    assert.equal(JSON.parse(execFileSync(process.execPath, [MCP, 'revoke', '--project', P.project, '--id', b2.id], { encoding: 'utf-8', env: { ...process.env, A2A_BRIDGE_DIR: BR } })).revoked, true);
    assert.equal(JSON.parse(readFileSync(join(dir, `${b2.id}.json`), 'utf-8')).state, 'revoked'); }
  { const b = issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'sess-1', store: P.store }); chmodSync(dir, 0o777);
    const c = client(['--project', P.project, '--bind-file', b.bindFile]); await c.init(); assert.match(c.err(), /group\/world-writable/); await c.close();
    assert.throws(() => issueBinding({ project: P.project, harness: 'opencode', sessionKey: 'sess-1', store: P.store }), /chmod 700/); chmodSync(dir, 0o700); }
});
await t('upload guards: denylist is case-insensitive (macOS) and covers more credential files; public uploads need operator opt-in', async () => {
  const P = shareProject(); mkdirSync(join(P.project, '.GIT')); writeFileSync(join(P.project, '.GIT', 'config'), 'x'); mkdirSync(join(P.project, 'sub', '.Claude', 'agent'), { recursive: true }); writeFileSync(join(P.project, 'sub', '.Claude', 'agent', 'state.json'), 'x');
  for (const f of ['.envrc', '.pgpass', '.vault-token', '.bash_history', 'credentials.toml', 'prod.tfstate', 'key.gpg', 'wallet.dat', 'kubeconfig', '.ENV']) writeFileSync(join(P.project, f), 'x');
  for (const f of ['.GIT/config', 'sub/.Claude/agent/state.json', '.envrc', '.pgpass', '.vault-token', '.bash_history', 'credentials.toml', 'prod.tfstate', 'key.gpg', 'wallet.dat', 'kubeconfig', '.ENV']) assert.equal(checkUploadPath(P.project, f).ok, false, f);
  assert.equal(checkUploadPath(P.project, 'docs/note.txt').ok, true);
  const { c } = launch(P); await c.init(); const adds0 = kubo.adds.length;
  const r = await c.call('a2a_share_upload', { file: 'docs/note.txt', backend: 'kubo', policy: 'public' }); assert.equal(r.isError, true); assert.match(r.text, /allow_public_upload/); assert.equal(kubo.adds.length, adds0);
  await c.close();
});
await t('config blocks: cline auto-approves neither upload nor fetch; the bridge Codex block pins --auth codex', async () => {
  const cl = JSON.parse(configBlock('cline', { project: '/p', node: '/n' }).body).mcpServers.a2a.autoApprove; assert.ok(!cl.includes('a2a_share_upload') && !cl.includes('a2a_share_fetch') && cl.includes('a2a_read'));
  assert.match(readFileSync(join(REPO, 'lib', 'a2a-bridge.mjs'), 'utf-8'), /"--auth", "codex"\]\\ndefault_tools_approval_mode/);
});

await kubo.close();
done();
