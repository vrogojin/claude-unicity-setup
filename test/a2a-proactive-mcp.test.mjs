// a2a-proactive-mcp.test.mjs — the MODEL-FACING side of the proactive send: the `--surface send` MCP server entry (`a2a_send`, `a2a_send_status`; lib/a2a-mcp-send.mjs).
// Hermetic: temp project, real hooks/thread store, harness `_meta` built by hand, no network. Concurrency uses real child processes.   node test/a2a-proactive-mcp.test.mjs
import { writeFileSync, readFileSync, readdirSync, unlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { tmpRoot, cleanup } from './lib/proactive-fixture.mjs';
const TMP = tmpRoot(); process.env.XDG_STATE_HOME = join(TMP, 'xdg'); process.env.A2A_PROACTIVE_WAIT_MS = '0';   // hermetic: the bridge store path, no waiting for a worker
const { proactiveWorld, meta, SELF, PEER, DESKTOP_THREAD, REPO } = await import('./lib/proactive-fixture.mjs');
const { handle, loadSendPath, TOOLS } = await import('../lib/a2a-mcp.mjs');
const { callSend, callStatus } = await import('../lib/a2a-mcp-send.mjs');
const { policyFileOf, PROACTIVE_TOOLS } = await import('../lib/a2a-proactive.mjs');
const { listIntents, submitIntent, readIntent, writeIntent, proactiveDirOf } = await import('../lib/a2a-proactive-store.mjs');
const { writeReceipt } = await import('../lib/a2a-desktop-state.mjs');
await loadSendPath();
if (process.argv[2] === '--child') {   // one caller process of the concurrency test
  const [, , , project, stateDir, turn] = process.argv; cleanup(TMP);
  const r = await callSend({ project, args: { text: `from ${turn}` }, meta: meta(turn), stateDir, waitMs: 0 });
  console.log(r.ok ? 'ok' : `no:${r.code}:${r.error}`); process.exit(0);
}

process.on('exit', () => cleanup(TMP));
let failed = 0; let seq = 0;
async function t(name, fn) { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n    ${String(e.stack || e).split('\n').slice(0, 6).join('\n    ')}`); } }
const world = async (o, pol) => { const w = await proactiveWorld(join(TMP, `w${++seq}`), o); w.writePolicy(w.policy(pol)); Object.assign(process.env, w.env); return w; };
const send = (w, args, turn = 'turn-1', o = {}) => callSend({ project: w.project, args, meta: meta(turn), stateDir: w.stateDir, waitMs: 0, ...o });
const OTHER_HEX = () => 'cd'.repeat(32);
const GENERIC = 'a2a_send is not available for this session';
const rpc = (w, surface, method, params) => handle({ jsonrpc: '2.0', id: 1, method, params }, w.project, undefined, w.stateDir, surface);

await t('tools/list per surface: answer = read/reply/ack (+ read-only status only while a policy exists); send = a2a_send alone with the fixed annotations', async () => {
  const w = await proactiveWorld(join(TMP, `w${++seq}`)); const names = (r) => r.result.tools.map((x) => x.name);
  assert.deepEqual(names(await rpc(w, 'answer', 'tools/list')), TOOLS.map((x) => x.name), 'no policy: the answer surface is exactly what it was');
  w.writePolicy(w.policy()); assert.deepEqual(names(await rpc(w, 'answer', 'tools/list')), [...TOOLS.map((x) => x.name), 'a2a_send_status']);
  const s = (await rpc(w, 'send', 'tools/list')).result.tools; assert.deepEqual(s.map((x) => x.name), ['a2a_send']);
  assert.equal(s[0].annotations.idempotentHint, false); assert.equal(s[0].annotations.readOnlyHint, false); assert.equal(s[0].annotations.openWorldHint, true);
  assert.deepEqual(Object.keys(s[0].inputSchema.properties), ['route', 'text', 'reply_to'], 'recipient and thread are not parameters, only an opaque route');
  assert.equal(PROACTIVE_TOOLS.status.annotations.readOnlyHint, true);
});

await t('a2a_send is an UNKNOWN tool on the answer surface (auto-approve entry); the answer tools are unknown on the send surface', async () => {
  const w = await world();
  const a = await rpc(w, 'answer', 'tools/call', { name: 'a2a_send', arguments: { text: 'hi' }, _meta: meta() }); assert.equal(a.error.message, 'unknown tool');
  const b = await rpc(w, 'send', 'tools/call', { name: 'a2a_reply', arguments: {}, _meta: meta() }); assert.equal(b.error.message, 'unknown tool');
  assert.equal(listIntents(w.project).length, 0);
});

await t('happy path: ONE create-once intent carries the policy peer/thread, the text and the pin; the result never echoes the text', async () => {
  const w = await world(); const r = await rpc(w, 'send', 'tools/call', { name: 'a2a_send', arguments: { text: 'CANARY-follow-up' }, _meta: meta('turn-1') });
  assert.equal(r.result.isError, false); const j = JSON.parse(r.result.content[0].text); assert.equal(j.ok, true); assert.equal(j.state, 'queued'); assert.equal(j.tid, w.tid.slice(0, 8)); assert.equal(j.left.hour, 5);
  assert.ok(!r.result.content[0].text.includes('CANARY'));
  const [i] = listIntents(w.project); assert.equal(i.peer, PEER); assert.equal(i.tid, w.tid); assert.equal(i.text, 'CANARY-follow-up'); assert.equal(i.state, 'intent'); assert.equal(i.sendId, j.send_id); assert.equal(i.pin, null);
  const st = await rpc(w, 'answer', 'tools/call', { name: 'a2a_send_status', arguments: { send_id: j.send_id }, _meta: meta('turn-9') }); assert.equal(JSON.parse(st.result.content[0].text).state, 'queued');
  assert.ok(!st.result.content[0].text.includes('CANARY'), 'status never carries text');
});

await t('forged or missing _meta, wrong thread, bad characters: the SAME generic refusal and nothing is written', async () => {
  const w = await world(); const bad = [undefined, {}, { 'x-codex-turn-metadata': { thread_id: DESKTOP_THREAD } }, meta('t', 'other-thread'), meta('../etc'), { 'x-codex-turn-metadata': { thread_id: 5, turn_id: 'x' } }];
  for (const m of bad) { const r = await callSend({ project: w.project, args: { text: 'x' }, meta: m, stateDir: w.stateDir, waitMs: 0 }); assert.equal(r.ok, false); assert.equal(r.error, GENERIC); }
  const arg = await callSend({ project: w.project, args: { text: 'x', to: OTHER_HEX() }, meta: meta(), stateDir: w.stateDir, waitMs: 0 }); assert.equal(arg.ok, true, 'an extra recipient argument is simply ignored');
  assert.equal(listIntents(w.project)[0].peer, PEER, 'the recipient can never come from the caller');
  assert.equal(callStatus({ project: w.project, args: { send_id: '0'.repeat(32) }, meta: meta('x', 'other-thread') }).error, GENERIC);
});

await t('a rebound / released binding or a moved registration refuses with the generic text', async () => {
  const w = await world(); const b = { id: 'e'.repeat(64), state: 'active', epoch: 1, native_ref: DESKTOP_THREAD };
  w.writePolicy(w.policy({ bindingId: b.id })); writeFileSync(join(w.project, '.claude/agent/binding.json'), JSON.stringify(b));
  const ok = await send(w, { text: 'a' }); assert.equal(ok.ok, true); assert.deepEqual(listIntents(w.project)[0].pin, { id: b.id, epoch: 1, native_ref: DESKTOP_THREAD });
  writeFileSync(join(w.project, '.claude/agent/binding.json'), JSON.stringify({ ...b, native_ref: 'someone-else' })); assert.equal((await send(w, { text: 'b' }, 'turn-2')).error, GENERIC);
  writeFileSync(join(w.project, '.claude/agent/binding.json'), JSON.stringify({ ...b, state: 'released' })); assert.equal((await send(w, { text: 'b' }, 'turn-2')).error, GENERIC);
  writeFileSync(join(w.project, '.claude/agent/binding.json'), JSON.stringify({ ...b, id: 'f'.repeat(64) })); assert.equal((await send(w, { text: 'b' }, 'turn-2')).error, GENERIC, 'policy bindingId no longer matches');
  unlinkSync(join(w.project, '.claude/agent/binding.json')); assert.equal((await send(w, { text: 'b' }, 'turn-2')).error, GENERIC, 'a profile policy does not match a legacy root');
  const wake = JSON.parse(readFileSync(join(w.project, '.claude/agent/a2a-wake.json'), 'utf-8')); wake.codexDesktop.bindings[SELF] = 'moved-thread'; writeFileSync(join(w.project, '.claude/agent/a2a-wake.json'), JSON.stringify(wake));
  w.writePolicy(w.policy()); assert.equal((await send(w, { text: 'c' }, 'turn-3')).error, GENERIC, 'the Desktop binding moved to another thread');
});

await t('a turn that holds a claim (or a held read) is refused: use a2a_reply; another turn is not affected', async () => {
  const w = await world(); writeReceipt(w.stateDir, { v: 1, marker: 'a'.repeat(24), threadId: DESKTOP_THREAD, turnId: 'turn-claimed', mid: 'b'.repeat(64), claimedAt: new Date().toISOString(), duplicate: true });
  const r = await send(w, { text: 'x' }, 'turn-claimed'); assert.equal(r.ok, false); assert.match(r.error, /a2a_reply/); assert.equal(listIntents(w.project).length, 0);
  assert.equal((await send(w, { text: 'x' }, 'turn-free')).ok, true);
  writeFileSync(join(w.stateDir, `cdx-held-${'c'.repeat(32)}.json`), JSON.stringify({ v: 1, marker: 'd'.repeat(24), nonceHash: 'c'.repeat(64), threadId: DESKTOP_THREAD, turnId: 'turn-held', at: 'x' }));
  assert.match((await send(w, { text: 'x' }, 'turn-held')).error, /a2a_reply/);
  writeFileSync(join(w.stateDir, 'cdx-receipt-' + 'e'.repeat(24) + '.json'), '{corrupt'); assert.match((await send(w, { text: 'x' }, 'turn-new')).error, /a2a_reply/, 'an unreadable record fails closed');
});

await t('one send per turn: the same text is idempotent (one intent), a different text is refused (code 4); a new turn is a new send', async () => {
  const w = await world(); const a = await send(w, { text: 'same' }); const b = await send(w, { text: 'same' });
  assert.equal(JSON.parse(a.text).send_id, JSON.parse(b.text).send_id); assert.equal(listIntents(w.project).length, 1);
  const c = await send(w, { text: 'different' }); assert.equal(c.ok, false); assert.equal(c.code, 4); assert.equal(listIntents(w.project).length, 1);
  assert.equal((await send(w, { text: 'same' }, 'turn-2')).ok, true); assert.equal(listIntents(w.project).length, 2);
});

await t('content: over the cap is REFUSED not truncated; empty, control characters and an attachments manifest are refused; no intent is written', async () => {
  const w = await world({}, { limits: { maxChars: 20, perHour: 6, perDay: 12, minIntervalSec: 0, maxUnanswered: 2 } });
  for (const text of ['x'.repeat(21), '   ', 'a\u0000b', 'a\u001bb', 5, undefined]) { const r = await send(w, { text }, `t-${seq++}`); assert.equal(r.ok, false, String(text).slice(0, 12)); }
  assert.equal(listIntents(w.project).length, 0); assert.equal((await send(w, { text: 'x'.repeat(20) }, 'ok')).ok, true); assert.equal(listIntents(w.project)[0].text.length, 20);
});

await t('reply_to: must name exactly one message of the configured thread; it is stored as the full mid', async () => {
  const w = await world(); const gen = w.rt.store.listMessages(w.tid)[0].msg.mid;
  assert.match((await send(w, { text: 'x', reply_to: 'deadbeef' }, 't1')).error, /exactly one message/); assert.match((await send(w, { text: 'x', reply_to: 'zz' }, 't2')).error, /reply_to must/);
  assert.equal((await send(w, { text: 'x', reply_to: gen.slice(0, 10) }, 't3')).ok, true); assert.equal(listIntents(w.project)[0].re, gen);
});

await t('budget: perHour, perDay, minInterval and maxUnanswered (a peer message resets it); expired and revoked policies are closed (code 3)', async () => {
  let w = await world({}, { limits: { maxChars: 1000, perHour: 2, perDay: 12, minIntervalSec: 0, maxUnanswered: 2 } });
  for (const k of [1, 2]) assert.equal((await send(w, { text: `m${k}` }, `t${k}`)).ok, true);
  const r = await send(w, { text: 'm3' }, 't3'); assert.equal(r.ok, false); assert.match(r.error, /per hour/); assert.equal(listIntents(w.project).length, 2);
  { const w0 = await world({}, { limits: { maxChars: 1000, perHour: 6, perDay: 12, minIntervalSec: 600, maxUnanswered: 2 } }); assert.equal((await send(w0, { text: 'm1' }, 't1')).ok, true); assert.match((await send(w0, { text: 'm4' }, 't4')).error, /too soon/); }   // a replacement grant under the same id would be a NEW generation with its own budget
  w = await world({}, { limits: { maxChars: 1000, perHour: 6, perDay: 12, minIntervalSec: 0, maxUnanswered: 1 } });
  assert.equal((await send(w, { text: 'a' }, 't1')).ok, true); assert.match((await send(w, { text: 'b' }, 't2')).error, /unanswered/);
  const pol = JSON.parse(readFileSync(policyFileOf(w.project), 'utf-8')).grants[0]; const open = submitIntent({ project: w.project, grant: pol, caller: { harness: 'codex-desktop', threadId: DESKTOP_THREAD, turnId: 'zz' }, text: 'c', inboundMs: () => Date.now() + 5000 });
  assert.equal(open.ok, true, 'a newer inbound peer message resets the unanswered counter');
  w.writePolicy(w.policy({ enabled: false })); assert.equal((await send(w, { text: 'd' }, 't9')).code, 3);
  w.writePolicy(w.policy({ expiresAt: new Date(Date.now() - 1000).toISOString() })); assert.equal((await send(w, { text: 'd' }, 't9')).code, 3);
  w.writePolicy(w.policy({ budgetResetAt: new Date(Date.now() + 1000).toISOString() }));
});

await t('concurrency: 10 callers in separate PROCESSES against perHour=2 create exactly 2 intents', async () => {
  const w = await world({}, { limits: { maxChars: 1000, perHour: 2, perDay: 12, minIntervalSec: 0, maxUnanswered: 2 } });
  const results = await Promise.all(Array.from({ length: 10 }, (_, k) => new Promise((res) => {
    const c = spawn(process.execPath, [fileURLToPath(import.meta.url), '--child', w.project, w.stateDir, `turn-${k}`], { env: { ...process.env, ...w.env }, stdio: ['ignore', 'pipe', 'inherit'] }); let out = ''; c.stdout.on('data', (d) => { out += d; }); c.on('close', () => res(out.trim())); })));
  const oks = results.filter((x) => x === 'ok').length; assert.equal(oks, 2, results.join(','));
  assert.equal(listIntents(w.project).length, 2); assert.equal(new Set(listIntents(w.project).map((i) => i.sendId)).size, 2);
});

await t('UNCERTAIN: a failure after the intent link says so (code 6) and never "nothing recorded"; the intent stays', async () => {
  const w = await world(); let n = 0; const now = () => { if (++n >= 5) throw new Error('boom'); return Date.now(); };
  const r = await callSend({ project: w.project, args: { text: 'x' }, meta: meta(), stateDir: w.stateDir, waitMs: 5000, now }); assert.equal(r.code, 6); assert.match(r.error, /UNCERTAIN/); assert.equal(listIntents(w.project).length, 1);
  const again = await send(w, { text: 'x' }); assert.equal(again.ok, true, 'retrying the same call after UNCERTAIN returns the SAME intent (idempotent), never a second one'); assert.equal(listIntents(w.project).length, 1);
});

// the spy records one JSON line per spawn ({api, cmd, args, shell}). The ONE allowed child: lock-core's cached, read-only boot-id probe, EXACTLY `sysctl -n kern.boottime` via
// execFileSync without a shell, at most once, and only on darwin (macOS has no /proc). Anything else, on any platform, is an offender; returns the offending lines.
function spawnVerdict(spy, platform) {
  const out = []; let probes = 0;
  for (const l of spy.split('\n').filter((x) => x.startsWith('spawn '))) {
    let e = null; try { e = JSON.parse(l.slice(6)); } catch {}
    const ok = e && platform === 'darwin' && e.api === 'execFileSync' && e.cmd === 'sysctl' && e.shell === false && Array.isArray(e.args) && e.args.length === 2 && e.args[0] === '-n' && e.args[1] === 'kern.boottime';
    const ps = e && platform === 'win32' && e.api === 'spawnSync' && e.shell !== true && typeof e.cmd === 'string' && /^[A-Za-z]:\\[^\\/:*?"<>|]+\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i.test(e.cmd)
      && Array.isArray(e.args) && e.args.length === 4 && e.args.slice(0, 3).join(' ') === '-NoProfile -NonInteractive -EncodedCommand';   // win32 ONLY: the absolute-path ACL query of lib/a2a-private-state.mjs (any number of times)
    if (ps) continue;
    if (ok && ++probes === 1) continue;
    out.push(l);
  }
  return out;
}
await t('key-free and network-free, as BEHAVIOUR: a real `--surface send` server process (runtime spy on fs / net / child_process) serves list + call without touching the identity file, a socket or a child process', async () => {
  const w = await world(); unlinkSync(join(w.project, '.claude/agent/identity.json')); const logf = join(w.base, 'spy.log'); writeFileSync(logf, '');
  const child = spawn(process.execPath, ['--require', join(REPO, 'test/lib/runtime-spy.cjs'), join(REPO, 'lib/a2a-mcp.mjs'), '--project', w.project, '--surface', 'send'],
    { env: { ...process.env, ...w.env, A2A_SPY_LOG: logf, A2A_DESKTOP_STATE_DIR: w.stateDir, A2A_PROACTIVE_WAIT_MS: '0' }, stdio: ['pipe', 'pipe', 'inherit'] });
  let out = ''; child.stdout.on('data', (d) => { out += d; });
  const rpcLine = (id, method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  rpcLine(1, 'initialize', {}); rpcLine(2, 'tools/list', {}); rpcLine(3, 'tools/call', { name: 'a2a_send', arguments: { text: 'spied call' }, _meta: meta('turn-spy') }); rpcLine(4, 'tools/call', { name: 'a2a_reply', arguments: {}, _meta: meta('turn-spy') });
  child.stdin.end(); await new Promise((res) => child.on('close', res));
  const lines = out.trim().split('\n').map((l) => JSON.parse(l)); const byId = Object.fromEntries(lines.map((l) => [l.id, l]));
  assert.deepEqual(byId[2].result.tools.map((x) => x.name), ['a2a_send']); assert.equal(byId[3].result.isError, false, JSON.stringify(byId[3])); assert.equal(byId[4].error.message, 'unknown tool');
  const spy = readFileSync(logf, 'utf-8'); assert.ok(spy.includes('a2a-wake.json'), 'the spy sees reads (sanity)'); assert.ok(!/identity\.json|signing|private[-_.]?key/i.test(spy), `no identity or key file was touched:\n${spy}`);
  assert.ok(!/^net /m.test(spy), 'no socket'); const verdict = spawnVerdict(spy, process.platform); assert.deepEqual(verdict, [], `no child process:\n${verdict.join('\n')}`);
});

await t('isolated enforcement: attachments fence refused WITHIN the cap; perDay exhausted separately from perHour; ambiguous reply_to; caller thread named in the policy differs from the bound thread', async () => {
  let w = await world();
  const att = await send(w, { text: 'see\n```a2a-attachments\n{}\n```\n' }, 'ta'); assert.equal(att.ok, false); assert.match(att.error, /attachments/);
  w = await world({}, { limits: { maxChars: 1000, perHour: 6, perDay: 2, minIntervalSec: 0, maxUnanswered: 2 } });
  for (const k of [1, 2]) assert.equal((await send(w, { text: `d${k}` }, `td${k}`)).ok, true); const day = await send(w, { text: 'd3' }, 'td3'); assert.equal(day.ok, false); assert.match(day.error, /per day/);
  w = await world(); const mk = (mid) => ({ tid: w.tid, mid, author: PEER, ts: 5, kind: 'a2a.message', parents: [], text: 'x' });
  for (const mid of ['abcd1234' + '0'.repeat(56), 'abcd1234' + '1'.repeat(56)]) w.rt.store.putMessage(mk(mid), '{}', {});
  const amb = await send(w, { text: 'x', reply_to: 'abcd1234' }, 'ta1'); assert.equal(amb.ok, false); assert.match(amb.error, /exactly one/); assert.equal((await send(w, { text: 'x', reply_to: `abcd12341` }, 'ta2')).ok, true);
  w = await world({}, { caller: { harness: 'codex-desktop', threadId: 'another-thread' } }); assert.equal((await send(w, { text: 'x' })).error, GENERIC, 'the policy names another caller thread than the bound one');
});

await t('status is scoped to the caller policy: an intent of another policy is "no such send"', async () => {
  const w = await world(); const j = JSON.parse((await send(w, { text: 'mine' })).text); writeIntent(w.project, { ...readIntent(w.project, j.send_id), grantId: 'cd'.repeat(8) });
  assert.equal(callStatus({ project: w.project, args: { send_id: j.send_id }, meta: meta('t-x') }).ok, false);
});

await t('turn rule beyond the turn that read: an UNREAD pointer in the thread (adapter-started turn) or an unreadable record closes a2a_send; after the pointer is read it opens again', async () => {
  const w = await world(); const marker = 'a'.repeat(24); const recf = join(w.stateDir, `cdx-${marker}.json`);
  writeFileSync(recf, JSON.stringify({ state: 'accepted', dref: 'b'.repeat(64), nonceHash: 'c'.repeat(64), queuedAt: new Date().toISOString() }));
  const r = await send(w, { text: 'x' }, 'turn-adapter'); assert.equal(r.ok, false); assert.match(r.error, /a2a_reply/); assert.equal(listIntents(w.project).length, 0);
  writeReceipt(w.stateDir, { v: 1, marker, threadId: DESKTOP_THREAD, turnId: 'turn-other', mid: 'd'.repeat(64), claimedAt: new Date().toISOString(), duplicate: true });
  assert.equal((await send(w, { text: 'x' }, 'turn-operator')).ok, true, 'the pointer was read by another turn: this turn is not it');
  writeFileSync(join(w.stateDir, `cdx-${'e'.repeat(24)}.json`), '{corrupt'); assert.match((await send(w, { text: 'y' }, 'turn-operator-2')).error, /a2a_reply/, 'an unreadable record fails closed');
});

await t('accounting: an unreadable intent file is NOT absence (admission refused, status and doctor say so); the budget helper is the one place the numbers come from', async () => {
  const w = await world(); const j = JSON.parse((await send(w, { text: 'first' })).text); const f = join(proactiveDirOf(w.project), `p-${j.send_id}.json`); writeFileSync(f, '{broken');
  const r = await send(w, { text: 'second' }, 'turn-2'); assert.equal(r.ok, false); assert.match(r.error, /accounting is incomplete/);
  const { proactiveHealth } = await import('../lib/a2a-proactive-store.mjs'); assert.ok(proactiveHealth(w.project).degraded.some((d) => d.code === 'proactive_intent_unreadable'));
  const cli = (await import('../lib/a2a-proactive-cli.mjs')).runCli(['status', '--project', w.project]); assert.match(cli.out.join('\n'), /accounting is incomplete/);
});

await t('maxUnanswered uses LOCAL delivery evidence: a future-dated peer claim or an undelivered peer message does not reset it, a delivered one does', async () => {
  const w = await world({}, { limits: { maxChars: 1000, perHour: 6, perDay: 12, minIntervalSec: 0, maxUnanswered: 1 } }); const { buildMessage } = await import('../lib/a2a-thread.mjs'); const { sha256hex } = await import('../lib/a2a-thread-crypto.mjs');
  assert.equal((await send(w, { text: 'a' }, 't1')).ok, true);
  const gen = w.rt.store.listMessages(w.tid)[0].msg.mid; const peerMsg = buildMessage({ privHex: '22'.repeat(32), kind: 'a2a.message', tid: w.tid, parents: [gen], to: [SELF], ts: Date.now() + 10 * 86400000, text: 'from the future' });
  const v = (await import('../lib/a2a-thread.mjs')).validateEnvelope(peerMsg.json, { transportSender: PEER }); assert.equal(v.ok, true);
  w.rt.store.putMessage(v.msg, peerMsg.json, { route: 'live', carrier: PEER, receivedAt: Date.now(), recordId: null, direct: false });
  assert.match((await send(w, { text: 'b' }, 't2')).error, /unanswered/, 'stored with a future ts but never delivered here: no reset');
  const id = sha256hex('wrap-peer'); w.rt.inbox.put({ id, type: 'dm', from: PEER, to: SELF, content: peerMsg.json, wrap_created_at: 1 }, { route: 'live', to: SELF });
  w.rt.inbox.stage(id, 'classified'); w.rt.inbox.stage(id, 'queued', { verdict: { wake: true, kind: 'a2a.message' } }); w.rt.inbox.stage(id, 'dispatched');
  await new Promise((r) => setTimeout(r, 15)); assert.equal((await send(w, { text: 'c' }, 't3')).ok, true, 'delivered locally AFTER our intent: the counter resets (and the claimed ts is irrelevant)');
});

await t('status: only the caller thread, only its own policy, stages without text; a held or refused intent reports its reason', async () => {
  const w = await world(); const j = JSON.parse((await send(w, { text: 'secret text' })).text); const i = readIntent(w.project, j.send_id);
  writeIntent(w.project, { ...i, state: 'held', reason: 'content_guard_quarantine' });
  const r = callStatus({ project: w.project, args: { send_id: j.send_id }, meta: meta('t-x') }); const o = JSON.parse(r.text); assert.equal(o.state, 'held'); assert.equal(o.reason, 'content_guard_quarantine'); assert.ok(!r.text.includes('secret'));
  assert.equal(callStatus({ project: w.project, args: { send_id: 'f'.repeat(32) }, meta: meta('t-x') }).ok, false);
  assert.equal(readdirSync(proactiveDirOf(w.project)).filter((n) => /^p-/.test(n)).length, 1);
});

await t('route: the expected route succeeds, a WRONG / malformed / replayed route never does (same answer as unknown), a route may be omitted while one exists; nothing is recorded for a refusal', async () => {
  const w = await world(); const route = JSON.parse(readFileSync(policyFileOf(w.project), 'utf-8')).grants[0].route;
  for (const bad of ['ee'.repeat(8), route.split('').reverse().join(''), `${route}0`]) { const r = await send(w, { route: bad, text: 'x' }, `tw${seq++}`); assert.equal(r.ok, false); assert.ok(r.error === 'no such route for this session' || /opaque route/.test(r.error), r.error); }
  assert.equal((await send(w, { route: 5, text: 'x' }, 'tw-n')).code, 2); assert.equal(listIntents(w.project).length, 0);
  assert.equal((await send(w, { route, text: 'by route' }, 'tw-1')).ok, true); assert.equal((await send(w, { text: 'route omitted' }, 'tw-2')).ok, true); assert.equal(listIntents(w.project).length, 2);
});

await t('spawn allow-list (mutants): only ONE `sysctl -n kern.boottime` execFileSync on darwin passes; other args, a shell, a second call, another command or any platform but darwin is an offender', () => {
  const sp = (o) => `spawn ${JSON.stringify({ api: 'execFileSync', cmd: 'sysctl', args: ['-n', 'kern.boottime'], shell: false, ...o })}`;
  assert.deepEqual(spawnVerdict(sp({}), 'darwin'), []);
  for (const [name, lines, plat] of [['linux', sp({}), 'linux'], ['win32', sp({}), 'win32'], ['other args', sp({ args: ['-n', 'hw.model'] }), 'darwin'], ['extra arg', sp({ args: ['-n', 'kern.boottime', '-x'] }), 'darwin'],
    ['shell', sp({ shell: true }), 'darwin'], ['other api', sp({ api: 'spawnSync' }), 'darwin'], ['other command', sp({ cmd: 'ps' }), 'darwin'], ['twice', `${sp({})}\n${sp({})}`, 'darwin'],
    ['legacy unstructured line', 'spawn execFileSync sysctl', 'darwin'], ['bad json', 'spawn {', 'darwin']]) assert.equal(spawnVerdict(lines, plat).length >= 1, true, name);
  assert.equal(spawnVerdict(`${sp({})}\n${sp({})}`, 'darwin').length, 1);
  const wp = (o) => `spawn ${JSON.stringify({ api: 'spawnSync', cmd: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', 'QQ=='], shell: false, ...o })}`;
  assert.deepEqual(spawnVerdict(`${wp({})}\n${wp({})}`, 'win32'), [], 'win32: the absolute-path PowerShell ACL query is allowed');
  for (const [name, line, plat] of [['linux', wp({}), 'linux'], ['darwin', wp({}), 'darwin'], ['bare name', wp({ cmd: 'powershell.exe' }), 'win32'], ['relative', wp({ cmd: '.\\powershell.exe' }), 'win32'], ['other dir', wp({ cmd: 'C:\\evil\\powershell.exe' }), 'win32'],
    ['shell', wp({ shell: true }), 'win32'], ['other api', wp({ api: 'execFileSync' }), 'win32'], ['other flags', wp({ args: ['-Command', 'x', 'y', 'z'] }), 'win32'], ['extra arg', wp({ args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', 'QQ==', 'x'] }), 'win32'],
    ['whoami', wp({ cmd: 'C:\\Windows\\System32\\whoami.exe' }), 'win32']]) assert.equal(spawnVerdict(line, plat).length, 1, name);
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
