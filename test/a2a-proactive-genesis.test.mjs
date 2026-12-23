// a2a-proactive-genesis.test.mjs — the one-shot NEW-THREAD grant: a FOREGROUND PUBLISHER holds the owner-approved text, the signed message and the frozen gift wrap IN MEMORY and is the only authority
// (lib/a2a-genesis-publisher.mjs, lib/a2a-genesis-ipc.mjs, docs/a2a-proactive-send.md "Foreground publisher"). Hermetic: temp project, real hooks / thread store / CLI / MCP handlers, the REAL local channel
// (Unix socket, Windows named pipe), a fake gift-wrap builder and a fake relay helper (`send`), injected guard and recipient check, no network, no real keys.   node test/a2a-proactive-genesis.test.mjs
import { writeFileSync, readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { tmpRoot, cleanup } from './lib/proactive-fixture.mjs';
const TMP = tmpRoot(); process.env.XDG_STATE_HOME = join(TMP, 'xdg'); process.env.A2A_PROACTIVE_WAIT_MS = '0'; process.on('exit', () => cleanup(TMP));
const { proactiveWorld, meta, PEER, OTHER, SELF, SELF_PRIV, DESKTOP_THREAD, REPO } = await import('./lib/proactive-fixture.mjs');
const { runCliAsync, runCli } = await import('../lib/a2a-proactive-cli.mjs');
const { callSend } = await import('../lib/a2a-mcp-send.mjs');
const { policyFileOf, readPolicyFile, grantProblems, policyProblems, GRANT_KEYS, MAX_GENESIS_EXPIRY_MS, sha } = await import('../lib/a2a-proactive.mjs');
const { ipcPathFor, callIpc } = await import('../lib/a2a-genesis-ipc.mjs');
const { evidenceFileOf } = await import('../lib/a2a-genesis-publisher.mjs');
const { relaySend } = await import('../lib/a2a-thread-runtime.mjs');
const { outboxIdFor } = await import('../lib/a2a-thread.mjs');

let failed = 0; let seq = 0;
async function t(name, fn) { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n    ${String(e.stack || e).split('\n').slice(0, 7).join('\n    ')}`); } }
const TEXT = 'Hello peer, this is the exact text the owner approved. Please reply with PONG.';
const ALLOW = { check: () => ({ ok: true, reason: null }) }; const okGuard = async () => ({ allow: true });
function readJournalTid(w) { return w.rt.store.listThreads()[0]; }
const evOf = (w, r) => readFileSync(evidenceFileOf(w.project, r.grant.grantId), 'utf-8').trim().split('\n').map((l) => JSON.parse(l).ev);

// a world with a running publisher: `r.publisher`, the grant, a fake wrap and a fake relay (modes: ok | unknown | rejected | throw) that records what reached "the wire"
async function start({ text = TEXT, mode = 'ok', guard = okGuard, canSendTo = ALLOW, expires = '1h', nowFn = Date.now, hook = null, args = [] } = {}) {
  const w = await proactiveWorld(join(TMP, `w${++seq}`), { withThread: false }); Object.assign(process.env, w.env); w.rt = await w.openRt(); w.wires = []; w.mode = mode; w.hook = hook; w.afterPermit = null; w.announce = null;
  const tf = join(w.base, 'draft.txt'); writeFileSync(tf, `${text}\n`);
  const wrap = async (json, peer) => { const id = createHash('sha256').update(`wrap|${json}|${peer}`).digest('hex'); return { event_id: id, gift_wrap: { kind: 1059, id, content: 'x'.repeat(8) } }; };
  const send = async ({ wrap: wj, onAttempt, gate, relays }) => {
    assert.equal(relays.length, 1, 'one relay, one attempt'); assert.ok(typeof wj === 'string', 'the frozen wrap, never a body to re-wrap');
    if (gate && !gate()) return { ok: false, outcome: 'unknown', error: 'binding_held', attempts: [], bindingHeld: true };
    if (w.hook) await w.hook();
    const permitted = onAttempt({ eventId: w.announce || JSON.parse(wj).id, relay: 'ws://x' }); if (permitted === false) return { ok: false, outcome: 'unknown', error: 'persist_failed', attempts: [] };
    if (gate && !gate()) return { ok: false, outcome: 'unknown', error: 'binding_held', attempts: [], bindingHeld: true };
    if (w.afterPermit) await w.afterPermit();
    w.wires.push(wj); if (w.mode === 'throw') throw new Error('process hiccup after the wire');
    return w.mode === 'ok' ? { ok: true, eventId: JSON.parse(wj).id, relay: 'ws://x', ts: 't', evidence: 'ok', attempts: [] } : { ok: false, outcome: w.mode, error: w.mode, attempts: [] };
  };
  w.argv = ['allow', '--peer', PEER, '--new-thread', '--text-file', tf, '--yes', '--topic', 'canary', '--expires', expires, ...args, '--project', w.project];
  w.begin = (over = {}) => runCliAsync(w.argv, { deps: { rt: w.rt, wrap, pub: { send, guard, canSendTo, relays: ['ws://x', 'ws://y'], helper: w.stub, identityFile: join(w.project, '.claude/agent/identity.json'), log: () => {}, ...over }, nowFn } });
  w.r = await w.begin(); assert.equal(w.r.code, 0, w.r.err); w.grant = () => readPolicyFile(w.project).policy.grants[0];
  w.call = (a = {}, turn = `turn-${++seq}`) => callSend({ project: w.project, args: { text: TEXT, ...a }, meta: meta(turn), stateDir: w.stateDir, waitMs: 0 });
  w.end = async () => { await w.r.publisher.handle({ op: 'revoke' }); await w.r.finished; };
  return w;
}

await t('happy path: the owner approves the exact text; the Desktop call sends the frozen wrap ONCE; the confirmed message is projected (two participants, the topic, the text); no outbox record; the descriptor holds no text', async () => {
  const w = await start(); const g = w.grant(); assert.equal(g.tid, null); assert.deepEqual(Object.keys(g.genesis).sort(), ['ipc', 'packet', 'textSha', 'topic']); assert.equal(g.genesis.textSha, sha(TEXT)); assert.ok(w.r.out.join('\n').includes(TEXT));
  const raw = readFileSync(policyFileOf(w.project), 'utf-8'); assert.ok(!raw.includes('Hello peer'), 'only the digest of the text is on disk'); assert.equal(readdirSync(join(w.project, '.claude/agent/a2a/proactive')).filter((n) => /genesis-|revoked-/.test(n)).length, 0, 'no journal, no marker');
  const c = await w.call(); assert.equal(c.ok, true, c.error); const j = JSON.parse(c.text); assert.equal(j.state, 'relay_accepted'); assert.deepEqual(w.wires, [JSON.stringify({ kind: 1059, id: g.genesis.packet, content: 'x'.repeat(8) })]);
  const st = await w.r.finished; assert.equal(st.state, 'ACCEPTED'); const tid = readJournalTid(w); const th = w.rt.store.getThread(tid); assert.deepEqual([...th.participants].sort(), [SELF, PEER].sort()); assert.equal(th.topic, 'canary');
  assert.deepEqual(w.rt.store.listMessages(tid).map((m) => m.msg.text), [TEXT]); assert.equal(w.rt.inbox.outboxGet(outboxIdFor(tid, PEER)), null, 'no resendable outbox record'); assert.equal(w.rt.store.getOutManifest(tid, tid), null);
  assert.ok(w.rt.inbox.outboundGet(outboxIdFor(tid, PEER)).stages.relay_accepted); assert.equal(w.rt.svc._leftTheBuilding(tid, tid), true, 'thread sync may serve it'); assert.deepEqual(evOf(w, w.r), ['prepared', 'attempting', 'accepted']);
  assert.equal(w.grant().enabled, false, 'the descriptor is closed when the publisher ends'); assert.equal(callIpc(g.genesis.ipc, { op: 'status' }, 2000) instanceof Promise, true); assert.equal((await w.call()).code, 3, 'no publisher any more');
});

await t('exactly the approved text, route, caller: a different text, extra arguments, reply_to, a wrong session or route never reach the publisher; the permission is NOT consumed by refusals', async () => {
  const w = await start();
  for (const extra of [{ text: `${TEXT}!` }, { peer: OTHER }, { topic: 'mine' }, { tid: 'ab'.repeat(32) }, { reply_to: 'ab'.repeat(8) }]) { const r = await w.call(extra, `x${++seq}`); assert.equal(r.ok, false, JSON.stringify(extra)); }
  let r = await callSend({ project: w.project, args: { text: TEXT }, meta: meta('t1', 'another-desktop-thread'), stateDir: w.stateDir, waitMs: 0 }); assert.equal(r.error, 'a2a_send is not available for this session');
  r = await w.call({ route: 'ab'.repeat(8) }, 't2'); assert.match(r.error, /no such route/); assert.equal(w.wires.length, 0); assert.equal(w.r.publisher.state, 'READY');
  assert.equal((await callIpc(w.grant().genesis.ipc, { op: 'trigger', route: w.grant().route, threadId: 'someone-else', turnId: 't' })).reason, 'refused'); assert.equal(w.r.publisher.state, 'READY');
  assert.equal((await w.call({}, 'ok1')).ok, true); assert.equal(w.wires.length, 1); await w.r.finished;
});

await t('one-shot, in memory: two concurrent calls publish once; a retry after the send is refused; the grant is spent', async () => {
  const w = await start(); const [a, b] = await Promise.all([w.call({}, 'c1'), w.call({}, 'c2')]); assert.equal([a, b].filter((x) => x.ok).length, 1); assert.equal(w.wires.length, 1); const loser = [a, b].find((x) => !x.ok); assert.ok(loser.error);
  await w.r.finished; assert.equal(w.wires.length, 1); assert.equal((await w.call({}, 'c3')).ok, false);
});

await t('revoke / expiry race: revoke before, during the guard, inside the permit, and the expiry checked LAST (after guard, registry and binding) all stop the send; a late revoke is refused (exit 4)', async () => {
  let w = await start(); assert.equal((await runCliAsync(['revoke', '--grant', w.grant().grantId, '--yes', '--project', w.project])).code, 0); assert.equal(w.r.publisher.state, 'REVOKED'); assert.equal((await w.call()).ok, false); assert.equal(w.wires.length, 0); await w.r.finished;
  w = await start({ guard: async () => { await w.r.publisher.handle({ op: 'revoke' }); return { allow: true }; } }); assert.equal((await w.call()).ok, false); assert.equal(w.wires.length, 0, 'revoked while the guard answered'); await w.r.finished;
  w = await start({ hook: async () => { await w.r.publisher.handle({ op: 'revoke' }); } }); assert.equal((await w.call()).ok, false); assert.equal(w.wires.length, 0, 'revoked between the helper announcement and the permit'); assert.equal(w.r.publisher.state, 'REVOKED'); await w.r.finished;
  let clock = Date.now(); w = await start({ nowFn: () => clock, guard: async () => { clock += 3 * 3600000; return { allow: true }; } }); const e = await w.call(); assert.equal(e.ok, false); assert.equal(w.wires.length, 0); assert.equal(w.r.publisher.state, 'EXPIRED', 'expiry decides LAST, right before the permission is consumed'); await w.r.finished;
  w = await start({ hook: async () => { writeFileSync(policyFileOf(w.project), readFileSync(policyFileOf(w.project), 'utf-8').replace('"enabled": true', '"enabled": false')); } }); assert.equal((await w.call()).ok, false); assert.equal(w.wires.length, 0, 'the descriptor was disabled inside the permit window'); await w.r.finished;
  w = await start(); w.afterPermit = async () => { const l = await runCliAsync(['revoke', '--all', '--yes', '--project', w.project]); w.lateRevoke = l; }; assert.equal((await w.call()).ok, true); assert.equal(w.lateRevoke.code, 4, 'a revoke after the permission was consumed cannot recall it'); assert.match(w.lateRevoke.err, /already ATTEMPTED/); assert.equal(w.wires.length, 1); await w.r.finished;
});

await t('unknown outcome: no confirmation is reported as UNKNOWN - MAY HAVE BEEN SENT, nothing is projected, nothing is ever retried; a throw after the wire is UNKNOWN too; a rejection is terminal', async () => {
  for (const mode of ['unknown', 'throw']) { const w = await start({ mode }); const r = await w.call(); assert.equal(r.ok, false); assert.match(r.error, /UNKNOWN - MAY HAVE BEEN SENT/); assert.equal(r.code, 6); await w.r.finished; assert.equal(w.r.publisher.state, 'UNKNOWN'); assert.equal(w.wires.length, 1); assert.equal(w.rt.store.listThreads().length, 0, 'not projected');
    assert.equal((await w.call({}, 'again')).ok, false); assert.equal(w.wires.length, 1, 'never retried'); assert.deepEqual(evOf(w, w.r), ['prepared', 'attempting', 'unknown']); }
  const w = await start({ mode: 'rejected' }); assert.equal((await w.call()).ok, false); assert.equal(w.r.publisher.state, 'REJECTED'); assert.equal(w.wires.length, 1); await w.r.finished;
  const e = await start(); e.announce = 'cd'.repeat(32); assert.equal((await e.call({}, 'ev1')).ok, false); assert.equal(e.wires.length, 0, 'the helper announced another event id: no permission'); assert.equal(e.r.publisher.state, 'READY'); e.announce = null; assert.equal((await e.call({}, 'ev2')).ok, true); await e.r.finished;
  const v = await start({ guard: async () => ({ allow: false, reason: 'content_guard_quarantine' }) }); assert.equal((await v.call()).ok, false); assert.equal(v.r.publisher.state, 'REFUSED'); assert.equal(v.wires.length, 0); await v.r.finished;
  let n = 0; const u = await start({ guard: async () => (++n === 1 ? { allow: false, unavailable: true } : { allow: true }) }); assert.equal((await u.call({}, 'g1')).ok, false); assert.equal(u.r.publisher.state, 'READY', 'an outage only waits'); assert.equal((await u.call({}, 'g2')).ok, true);
  await u.r.finished; const g = await start({ canSendTo: { check: () => ({ ok: false, reason: 'recipient_not_authorized' }) } }); assert.equal((await g.call()).ok, false); assert.equal(g.wires.length, 0); assert.equal(g.r.publisher.state, 'READY'); await g.end();
});

await t('publisher death is permanent and old files cannot resurrect it: with the publisher gone nothing sends; a restored descriptor / evidence log does nothing; a changed or revoke-then-restored descriptor kills a live publisher', async () => {
  let w = await start(); const desc = readFileSync(policyFileOf(w.project), 'utf-8'); const evd = readFileSync(evidenceFileOf(w.project, w.grant().grantId), 'utf-8');
  const ipc = w.grant().genesis.ipc; await w.end(); writeFileSync(policyFileOf(w.project), desc, { mode: 0o600 }); writeFileSync(evidenceFileOf(w.project, w.grant().grantId), evd); assert.equal(w.grant().enabled, true, 'the old descriptor is back, enabled');
  assert.equal((await callIpc(ipc, { op: 'status' }, 2000)).reason, 'no_publisher'); const r = await w.call(); assert.equal(r.ok, false); assert.equal(r.code, 3); assert.equal(w.wires.length, 0);
  w = await start(); const f = JSON.parse(readFileSync(policyFileOf(w.project), 'utf-8')); f.grants[0].route = 'ee'.repeat(8); writeFileSync(policyFileOf(w.project), JSON.stringify(f), { mode: 0o600 }); const r2 = await callIpc(w.grant().genesis.ipc, { op: 'trigger', route: 'ee'.repeat(8), threadId: DESKTOP_THREAD, turnId: 't' }); assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'refused', 'the publisher knows its own route'); await w.end();
  w = await start(); const d2 = readFileSync(policyFileOf(w.project), 'utf-8'); assert.equal((await runCliAsync(['revoke', '--all', '--yes', '--project', w.project])).code, 0); writeFileSync(policyFileOf(w.project), d2, { mode: 0o600 });
  assert.equal((await w.call()).ok, false); assert.equal(w.wires.length, 0, 'revoke retired the in-memory permission: restoring the descriptor revives nothing'); await w.r.finished;
  const x = await start(); const f2 = JSON.parse(readFileSync(policyFileOf(x.project), 'utf-8')); f2.grants[0].limits.maxChars = 500; writeFileSync(policyFileOf(x.project), JSON.stringify(f2), { mode: 0o600 }); assert.equal((await x.call()).ok, false); assert.equal(x.wires.length, 0); assert.equal(x.r.publisher.state, 'REVOKED'); await x.r.finished;
  const y = await start(); const g1 = y.grant().grantId; await y.end(); const y2 = await start(); assert.notEqual(y2.grant().grantId, g1, 'a new owner approval makes a NEW grant and route'); await y2.end();
});

await t('allow --new-thread: exact text approval and refusals (no --yes, no text, text over the cap or with key material, --thread together, >2h), a running publisher blocks a second grant, a dead one does not', async () => {
  const w = await proactiveWorld(join(TMP, `w${++seq}`), { withThread: false }); Object.assign(process.env, w.env); w.rt = await w.openRt(); const tf = join(w.base, 'd.txt'); writeFileSync(tf, 'hi');
  const base = ['allow', '--peer', PEER, '--new-thread', '--topic', 't', '--expires', '1h', '--project', w.project]; const run = (a, deps = { rt: w.rt }) => runCliAsync([...base, ...a], { deps });
  assert.match((await run(['--text-file', tf])).err, /--yes/); assert.match((await run(['--yes'])).err, /--text -/); assert.match((await run(['--yes', '--text-file', tf, '--thread', 'abcd'])).err, /exclusive/);
  writeFileSync(tf, 'x'.repeat(1001)); assert.match((await run(['--yes', '--text-file', tf])).err, /1000 character/); writeFileSync(tf, `my key ${SELF_PRIV}`); assert.match((await run(['--yes', '--text-file', tf])).err, /key material/);
  writeFileSync(tf, 'ok'); assert.match((await runCliAsync([...base.slice(0, -4), '--expires', '3h', '--project', w.project, '--yes', '--text-file', tf], { deps: { rt: w.rt } })).err, /at most 2h/); assert.match((await runCliAsync(['allow', '--peer', PEER, '--thread', 'abcd', '--text-file', tf, '--expires', '1h', '--yes', '--project', w.project])).err, /belong to --new-thread/);
  assert.equal(readPolicyFile(w.project).kind, 'missing', 'every refusal wrote nothing');
  const a = await start(); const second = await runCliAsync(a.argv, { deps: { rt: a.rt, wrap: async () => { throw new Error('unused'); } } }); assert.match(second.err, /running publisher/); await a.end();
  const b = await start(); b.r.publisher.state = 'READY'; const srv = b.grant().genesis.ipc; await b.end(); assert.equal((await callIpc(srv, { op: 'status' }, 2000)).reason, 'no_publisher');
  f2: { const f = JSON.parse(readFileSync(policyFileOf(b.project), 'utf-8')); f.grants[0].enabled = true; writeFileSync(policyFileOf(b.project), JSON.stringify(f), { mode: 0o600 }); }   // a stale enabled grant of a dead publisher
  const again = await b.begin(); assert.equal(again.code, 0, again.err); await b.r.publisher.handle({ op: 'revoke' }); await b.r.finished; await again.publisher.handle({ op: 'revoke' }); await again.finished;
});

await t('the helper path: relaySend publishes the FROZEN wrap exactly as given (publish-wrap on stdin, no send-dm, no re-wrap); schema / validator shape of the descriptor is strict', async () => {
  const w = await proactiveWorld(join(TMP, `w${++seq}`), { withThread: false }); const stub = join(w.base, 'rec-helper.mjs'); const out = join(w.base, 'rec.json');
  writeFileSync(stub, `import { writeFileSync, readFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(out)}, JSON.stringify({ argv: process.argv.slice(2), stdin: readFileSync(0, 'utf-8') })); console.log(JSON.stringify({ status: 'sent', outcome: 'accepted', relay_confirmed: true, event_id: 'ab'.repeat(32), relay: 'x', evidence: 'ok' }));`);
  const wrapJson = JSON.stringify({ kind: 1059, id: 'ab'.repeat(32), content: 'c' }); const r = await relaySend({ helper: stub, identityFile: 'id.json', relays: ['ws://x'], to: PEER, body: 'ignored', wrap: wrapJson, singleAttempt: true });
  assert.equal(r.ok, true); const rec = JSON.parse(readFileSync(out, 'utf-8')); assert.equal(rec.argv[0], 'publish-wrap'); assert.ok(!rec.argv.includes('send-dm')); assert.equal(rec.stdin, wrapJson);
  const g = { grantId: 'ab'.repeat(8), route: 'cd'.repeat(8), label: 'x', enabled: true, self: SELF, bindingId: null, peer: PEER, tid: null, genesis: { topic: 'canary', packet: 'ab'.repeat(32), textSha: 'cd'.repeat(32), ipc: ipcPathFor('ab'.repeat(8)) }, caller: { harness: 'codex-desktop', threadId: DESKTOP_THREAD },
    limits: { maxChars: 1000, perHour: 3, perDay: 8, minIntervalSec: 60, maxUnanswered: 1 }, expiresAt: new Date(Date.now() + 3600000).toISOString(), createdAt: new Date().toISOString(), createdBy: 'test' };
  assert.deepEqual(grantProblems(g), []); assert.ok(GRANT_KEYS.includes('genesis')); const bad = (o) => assert.ok(grantProblems({ ...g, ...o }).length > 0, JSON.stringify(o).slice(0, 70));
  bad({ genesis: { ...g.genesis, extra: 1 } }); bad({ genesis: { topic: 'x' } }); bad({ genesis: { ...g.genesis, packet: 'zz' } }); bad({ genesis: { ...g.genesis, ipc: '' } }); bad({ tid: 'ab'.repeat(32) }); bad({ unattended: { createdAt: g.createdAt, expiresAt: g.expiresAt, limits: { maxChars: 1, perHour: 1, perDay: 1, maxUnanswered: 1 }, logText: false } });
  bad({ expiresAt: new Date(Date.parse(g.createdAt) + MAX_GENESIS_EXPIRY_MS + 5000).toISOString() }); const { genesis: _g, ...plain } = g; assert.ok(grantProblems(plain).length > 0); assert.ok(policyProblems({ v: 2, grants: [g], extra: 1 }).length);
  if (process.platform === 'win32') assert.match(ipcPathFor('ab'.repeat(8)), /^\\\\\.\\pipe\\/); else assert.match(ipcPathFor('ab'.repeat(8)), /\.sock$/);
  const sch = JSON.parse(readFileSync(join(REPO, 'schemas/a2a-proactive-policy.schema.json'), 'utf-8')); assert.deepEqual(Object.keys(sch.$defs.grant.properties).sort(), GRANT_KEYS.slice().sort()); assert.deepEqual(sch.$defs.grant.properties.genesis.required.sort(), ['ipc', 'packet', 'textSha', 'topic']);
  const hp = spawnSync(process.execPath, [join(REPO, 'lib/sphere-helper.mjs'), 'publish-wrap', '--relay', 'ws://127.0.0.1:1'], { input: JSON.stringify({ kind: 1, id: 'ab'.repeat(32) }), encoding: 'utf-8' }); assert.notEqual(hp.status, 0, 'publish-wrap refuses anything that is not a gift wrap');
});

await t('key-free and network-free, as BEHAVIOUR: the real `--surface send` server process talks ONLY to the local channel of the grant (no TCP, no identity file, no child process)', async () => {
  const w = await start(); const { unlinkSync } = await import('node:fs'); const logf = join(w.base, 'spy.log'); writeFileSync(logf, ''); unlinkSync(join(w.project, '.claude/agent/identity.json'));
  const child = spawn(process.execPath, ['--require', join(REPO, 'test/lib/runtime-spy.cjs'), join(REPO, 'lib/a2a-mcp.mjs'), '--project', w.project, '--surface', 'send'], { env: { ...process.env, ...w.env, A2A_SPY_LOG: logf, A2A_DESKTOP_STATE_DIR: w.stateDir, A2A_PROACTIVE_WAIT_MS: '0' }, stdio: ['pipe', 'pipe', 'inherit'] });
  let out = ''; child.stdout.on('data', (d) => { out += d; }); const rpc = (id, method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  rpc(1, 'initialize', {}); rpc(2, 'tools/call', { name: 'a2a_send', arguments: { text: TEXT }, _meta: meta('turn-spy') }); child.stdin.end(); await new Promise((res) => child.on('close', res));
  const byId = Object.fromEntries(out.trim().split('\n').map((l) => JSON.parse(l)).map((l) => [l.id, l])); assert.equal(byId[2].result.isError, false, JSON.stringify(byId[2])); assert.equal(w.wires.length, 1); await w.r.finished;
  const spy = readFileSync(logf, 'utf-8'); assert.ok(spy.includes('a2a-wake.json')); assert.ok(!/identity\.json|signing|private[-_.]?key/i.test(spy), `no identity or key file was touched:\n${spy}`);
  const nets = spy.split('\n').filter((x) => x.startsWith('net ')); assert.ok(nets.length >= 1); assert.ok(nets.every((x) => !x.includes('tcp:')), `only the local channel: ${nets.join('|')}`);
  const offenders = spy.split('\n').filter((x) => x.startsWith('spawn ')).filter((l) => { let e = null; try { e = JSON.parse(l.slice(6)); } catch { /* offender */ } return !(e && ((process.platform === 'darwin' && e.cmd === 'sysctl') || (process.platform === 'win32' && /powershell\.exe$/i.test(e.cmd)))); }); assert.deepEqual(offenders, [], 'no child process');
});

await t('doctor and user-mcp-check still pass with a running new-thread grant', async () => {
  const w = await start(); const doctor = spawnSync(process.execPath, [join(REPO, 'lib/a2a-doctor.mjs'), '--project', w.project, '--json'], { encoding: 'utf-8', env: process.env }); assert.ok(!/proactive_policy_invalid|proactive_intent_unreadable/.test(doctor.stdout), doctor.stdout.slice(0, 400));
  const ws = join(w.base, 'desk ws'); mkdirSync(join(ws, '.git'), { recursive: true }); const mcp = (...a) => spawnSync(process.execPath, [join(REPO, 'lib/a2a-desktop-cli.mjs'), ...a], { encoding: 'utf-8', env: { ...process.env, ...w.env, CODEX_HOME: join(w.base, 'codex-home') } });
  assert.equal(mcp('mcp-config', '--project', w.project, '--workspace', ws, '--state-dir', w.stateDir, '--server-name', 'a2a_proto_ab12cd34', '--with-send', '--write').status, 0); assert.equal(mcp('user-mcp-check', '--project', w.project, '--workspace', ws).status, 0);
  assert.equal(runCli(['unattended-on', '--expires', '1h', '--workspace', join(w.base, 'ws'), '--yes', '--project', w.project]).code, 2); await w.end();
});

if (failed) { console.log(`\n${failed} FAILED`); process.exit(1); } console.log('\nall passed');
