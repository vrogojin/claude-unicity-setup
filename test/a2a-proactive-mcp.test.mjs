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
const { policyFileOf, listIntents, submitIntent, readIntent, writeIntent, proactiveDirOf, PROACTIVE_TOOLS } = await import('../lib/a2a-proactive.mjs');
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
  assert.deepEqual(Object.keys(s[0].inputSchema.properties), ['text', 'reply_to'], 'recipient and thread are not parameters');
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
  const w = await world({}, { limits: { maxChars: 20, perHour: 6, perDay: 24, minIntervalSec: 0, maxUnanswered: 5 } });
  for (const text of ['x'.repeat(21), '   ', 'a\u0000b', 'a\u001bb', 'see\n```a2a-attachments\n{}\n```\n', 5, undefined]) { const r = await send(w, { text }, `t-${seq++}`); assert.equal(r.ok, false, String(text).slice(0, 12)); }
  assert.equal(listIntents(w.project).length, 0); assert.equal((await send(w, { text: 'x'.repeat(20) }, 'ok')).ok, true); assert.equal(listIntents(w.project)[0].text.length, 20);
});

await t('reply_to: must name exactly one message of the configured thread; it is stored as the full mid', async () => {
  const w = await world(); const gen = w.rt.store.listMessages(w.tid)[0].msg.mid;
  assert.match((await send(w, { text: 'x', reply_to: 'deadbeef' }, 't1')).error, /exactly one message/); assert.match((await send(w, { text: 'x', reply_to: 'zz' }, 't2')).error, /reply_to must/);
  assert.equal((await send(w, { text: 'x', reply_to: gen.slice(0, 10) }, 't3')).ok, true); assert.equal(listIntents(w.project)[0].re, gen);
});

await t('budget: perHour, perDay, minInterval and maxUnanswered (a peer message resets it); expired and revoked policies are closed (code 3)', async () => {
  let w = await world({}, { limits: { maxChars: 4000, perHour: 2, perDay: 24, minIntervalSec: 0, maxUnanswered: 5 } });
  for (const k of [1, 2]) assert.equal((await send(w, { text: `m${k}` }, `t${k}`)).ok, true);
  const r = await send(w, { text: 'm3' }, 't3'); assert.equal(r.ok, false); assert.match(r.error, /per hour/); assert.equal(listIntents(w.project).length, 2);
  w.writePolicy(w.policy({ limits: { maxChars: 4000, perHour: 6, perDay: 24, minIntervalSec: 600, maxUnanswered: 5 }, budgetResetAt: undefined })); assert.match((await send(w, { text: 'm4' }, 't4')).error, /too soon/);
  w = await world({}, { limits: { maxChars: 4000, perHour: 6, perDay: 24, minIntervalSec: 0, maxUnanswered: 1 } });
  assert.equal((await send(w, { text: 'a' }, 't1')).ok, true); assert.match((await send(w, { text: 'b' }, 't2')).error, /unanswered/);
  const pol = JSON.parse(readFileSync(policyFileOf(w.project), 'utf-8')); const open = submitIntent({ project: w.project, policy: pol, caller: { harness: 'codex-desktop', threadId: DESKTOP_THREAD, turnId: 'zz' }, text: 'c', inboundMs: () => Date.now() + 5000 });
  assert.equal(open.ok, true, 'a newer inbound peer message resets the unanswered counter');
  w.writePolicy(w.policy({ enabled: false })); assert.equal((await send(w, { text: 'd' }, 't9')).code, 3);
  w.writePolicy(w.policy({ expiresAt: new Date(Date.now() - 1000).toISOString() })); assert.equal((await send(w, { text: 'd' }, 't9')).code, 3);
  w.writePolicy(w.policy({ budgetResetAt: new Date(Date.now() + 1000).toISOString() }));
});

await t('concurrency: 10 callers in separate PROCESSES against perHour=4 create exactly 4 intents', async () => {
  const w = await world({}, { limits: { maxChars: 4000, perHour: 4, perDay: 24, minIntervalSec: 0, maxUnanswered: 10 } });
  const results = await Promise.all(Array.from({ length: 10 }, (_, k) => new Promise((res) => {
    const c = spawn(process.execPath, [fileURLToPath(import.meta.url), '--child', w.project, w.stateDir, `turn-${k}`], { env: { ...process.env, ...w.env }, stdio: ['ignore', 'pipe', 'inherit'] }); let out = ''; c.stdout.on('data', (d) => { out += d; }); c.on('close', () => res(out.trim())); })));
  const oks = results.filter((x) => x === 'ok').length; assert.equal(oks, 4, results.join(','));
  assert.equal(listIntents(w.project).length, 4); assert.equal(new Set(listIntents(w.project).map((i) => i.sendId)).size, 4);
});

await t('UNCERTAIN: a failure after the intent link says so (code 6) and never "nothing recorded"; the intent stays', async () => {
  const w = await world(); let n = 0; const now = () => { if (++n >= 3) throw new Error('boom'); return Date.now(); };
  const r = await callSend({ project: w.project, args: { text: 'x' }, meta: meta(), stateDir: w.stateDir, waitMs: 5000, now }); assert.equal(r.code, 6); assert.match(r.error, /UNCERTAIN/); assert.equal(listIntents(w.project).length, 1);
  const again = await send(w, { text: 'x' }); assert.equal(again.ok, true, 'retrying the same call after UNCERTAIN returns the SAME intent (idempotent), never a second one'); assert.equal(listIntents(w.project).length, 1);
});

await t('key-free and network-free: never opens identity.json (works with it absent), and its import graph holds no sender, worker, daemon or helper', async () => {
  const w = await world(); unlinkSync(join(w.project, '.claude/agent/identity.json')); assert.equal((await send(w, { text: 'no identity file needed' })).ok, true);
  for (const f of ['lib/a2a-mcp-send.mjs', 'lib/a2a-proactive.mjs']) assert.ok(!readFileSync(join(REPO, f), 'utf-8').includes('identity.json'), `${f} must not name identity.json`);
  const seen = new Set(); const walk = (f) => { f = resolve(f); if (seen.has(f)) return; seen.add(f); const s = readFileSync(f, 'utf-8'); for (const m of s.matchAll(/(?:from|import\()\s*'(\.[^']+\.mjs)'/g)) walk(join(dirname(f), m[1])); };
  walk(join(REPO, 'lib/a2a-mcp-send.mjs')); const names = [...seen].map((f) => f.split('/').pop());
  for (const banned of ['sphere-helper.mjs', 'a2a-send.mjs', 'a2a-worker.mjs', 'a2a-proactive-worker.mjs', 'sphere-daemon.mjs', 'a2a-proactive-cli.mjs']) assert.ok(!names.includes(banned), `${banned} is in the send surface import graph`);
});

await t('status: only the caller thread, only its own policy, stages without text; a held or refused intent reports its reason', async () => {
  const w = await world(); const j = JSON.parse((await send(w, { text: 'secret text' })).text); const i = readIntent(w.project, j.send_id);
  writeIntent(w.project, { ...i, state: 'held', reason: 'content_guard_quarantine' });
  const r = callStatus({ project: w.project, args: { send_id: j.send_id }, meta: meta('t-x') }); const o = JSON.parse(r.text); assert.equal(o.state, 'held'); assert.equal(o.reason, 'content_guard_quarantine'); assert.ok(!r.text.includes('secret'));
  assert.equal(callStatus({ project: w.project, args: { send_id: 'f'.repeat(32) }, meta: meta('t-x') }).ok, false);
  assert.equal(readdirSync(proactiveDirOf(w.project)).filter((n) => /^p-/.test(n)).length, 1);
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
