// a2a-proactive-grants.test.mjs — the COMMON model of the proactive send: an operator-managed SET of independent grants, each keyed by (authenticated caller session, peer, conversation) and
// reached ONLY through an opaque route of that caller. The generality matrix is SYNTHETIC: session A (grants to peers B and C) and session D (a different identity, project and Desktop thread,
// a grant to the SAME peer B) in one process, each with its own state. No cross-grant, identity, queue, budget or audit leak; wrong / replayed / unknown / ambiguous routes are denied;
// revoking one grant never disturbs another; every grant is re-checked at materialization AND at publication, including the retry path.   node test/a2a-proactive-grants.test.mjs
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { tmpRoot, cleanup } from './lib/proactive-fixture.mjs';
const TMP = tmpRoot(); process.env.XDG_STATE_HOME = join(TMP, 'xdg'); process.env.A2A_PROACTIVE_WAIT_MS = '0'; process.on('exit', () => cleanup(TMP));
const { proactiveWorld, meta, PEER, OTHER, SELF_PRIV } = await import('./lib/proactive-fixture.mjs');
const { runCli } = await import('../lib/a2a-proactive-cli.mjs');
const { callSend, callStatus } = await import('../lib/a2a-mcp-send.mjs');
const { policyFileOf, readPolicyFile, anyLiveUnattended } = await import('../lib/a2a-proactive.mjs');
const { listIntents, readIntent, readAudit, deliveryStage } = await import('../lib/a2a-proactive-store.mjs');
const { ProactiveSendConsumer, publishCheck } = await import('../lib/a2a-proactive-worker.mjs');
const { sendEntryProblems } = await import('../lib/a2a-desktop-harness.mjs');
const { outboxIdFor } = await import('../lib/a2a-thread.mjs'); const { holdOutbox, sendOutboxIds } = await import('../lib/a2a-thread-runtime.mjs');
const { pubkeyXOnly } = await import('../lib/a2a-thread-crypto.mjs');
let failed = 0; let seq = 0;
async function t(name, fn) { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n    ${String(e.stack || e).split('\n').slice(0, 7).join('\n    ')}`); } }
const GENERIC = 'a2a_send is not available for this session'; const ALLOW = { check: () => ({ ok: true, reason: null }) };
const C_PEER = pubkeyXOnly('44'.repeat(32)); const D_PRIV = '55'.repeat(32); const D_THREAD = '019c0000-0000-7000-8000-0000000000d4';

// Session A: grants to B (PEER) and C, on two conversations. Session D: its own identity, project, Desktop thread, one grant to the SAME peer B.
async function matrix({ aB = {}, aC = {}, dB = {} } = {}) {
  const A = await proactiveWorld(join(TMP, `A${++seq}`), { authorize: [PEER, C_PEER] }); Object.assign(process.env, A.env);
  A.rt = await A.openRt(); const tidC = (await A.rt.svc.createMessage({ topic: 'a-c', participants: [A.self, C_PEER], to: [C_PEER], text: 'genesis a-c' })).tid; A.tidC = tidC;
  const gB = A.policy({ grantId: 'b1'.repeat(8), route: 'b2'.repeat(8), label: 'toB', ...aB }); const gC = A.policy({ grantId: 'c1'.repeat(8), route: 'c2'.repeat(8), label: 'toC', peer: C_PEER, tid: tidC, ...aC });
  A.writeGrants([gB, gC]); A.gB = gB; A.gC = gC;
  const D = await proactiveWorld(join(TMP, `D${++seq}`), { priv: D_PRIV, deskThread: D_THREAD }); Object.assign(process.env, D.env);
  D.gB = D.policy({ grantId: 'd1'.repeat(8), route: 'd2'.repeat(8), label: 'dToB', ...dB }); D.writeGrants([D.gB]);
  for (const W of [A, D]) {
    W.send = (args, turn = `turn-${++seq}`, thread = W.deskThread) => callSend({ project: W.project, args, meta: meta(turn, thread), stateDir: W.stateDir, waitMs: 0 });
    W.consumer = (o = {}) => new ProactiveSendConsumer({ project: W.project, hooksDir: join(W.project, '.claude/hooks'), rt: W.rt, guard: async () => ({ allow: true }), canSendTo: ALLOW, ...o });
    W.msgs = (tid) => W.rt.store.listMessages(tid).map((r) => r.msg).filter((m) => m.author === W.self);
    W.cli = (...a) => runCli([...a, '--project', W.project]);
  }
  return { A, D };
}
const file = (W) => JSON.parse(readFileSync(policyFileOf(W.project), 'utf-8'));
const ok = (r) => { assert.equal(r.ok, true, r.error); return JSON.parse(r.text); };

await t('one tool, route-selected: A reaches B and C through their own routes; the route decides recipient AND conversation; nothing else can', async () => {
  const { A } = await matrix(); const rB = ok(await A.send({ route: A.gB.route, text: 'to B' })); const rC = ok(await A.send({ route: A.gC.route, text: 'to C' }));
  assert.equal(rB.route, A.gB.route); assert.equal(rC.route, A.gC.route); const [iB, iC] = [readIntent(A.project, rB.send_id), readIntent(A.project, rC.send_id)];
  assert.deepEqual([iB.peer, iB.tid, iB.grantId], [PEER, A.tid, A.gB.grantId]); assert.deepEqual([iC.peer, iC.tid, iC.grantId], [C_PEER, A.tidC, A.gC.grantId]);
  await A.consumer().tick(); assert.deepEqual(A.msgs(A.tid).map((m) => m.text), ['genesis', 'to B']); assert.deepEqual(A.msgs(A.tidC).map((m) => m.text), ['genesis a-c', 'to C']);
  assert.deepEqual(A.msgs(A.tid).at(-1).to, [PEER]); assert.deepEqual(A.msgs(A.tidC).at(-1).to, [C_PEER]);
  const smuggle = ok(await A.send({ route: A.gB.route, text: 'x', to: C_PEER, peer: C_PEER, tid: A.tidC, thread: A.tidC, pubkey: C_PEER }, 'tx')); assert.equal(readIntent(A.project, smuggle.send_id).peer, PEER, 'extra recipient arguments are ignored');
});

await t('route resolution: unknown, malformed and AMBIGUOUS (several live routes, none named) are denied; the ambiguity answer lists only the caller\'s own routes; a single live grant needs no route', async () => {
  const { A } = await matrix();
  const unk = await A.send({ route: 'ee'.repeat(8), text: 'x' }); assert.equal(unk.ok, false); assert.equal(unk.error, 'no such route for this session'); assert.equal((await A.send({ route: 'zz', text: 'x' })).code, 2);
  const amb = await A.send({ text: 'x' }); assert.equal(amb.ok, false); assert.match(amb.error, /route is required/); assert.ok(amb.error.includes(A.gB.route) && amb.error.includes(A.gC.route)); assert.equal(listIntents(A.project).length, 0);
  assert.equal(A.cli('revoke', '--grant', A.gC.grantId, '--yes').code, 0); ok(await A.send({ text: 'no route needed: exactly one live grant' }));
  assert.equal((await A.send({ route: A.gC.route, text: 'x' }, 'tr')).code, 3, 'a revoked route is found by its owner and closed');
});

await t('replay of another caller\'s route is denied exactly like an unknown route: D uses A\'s route, A uses D\'s route (also when D\'s grant sits in A\'s own file for another thread)', async () => {
  const { A, D } = await matrix();
  const fromD = await D.send({ route: A.gB.route, text: 'replay' }); assert.equal(fromD.error, 'no such route for this session'); assert.equal(listIntents(D.project).length, 0);
  const f = file(A); f.grants.push({ ...D.gB, self: A.self, caller: { harness: 'codex-desktop', threadId: D_THREAD } }); A.writeFile(f);   // a grant of ANOTHER caller thread inside A's file
  const fromA = await A.send({ route: D.gB.route, text: 'replay' }); assert.equal(fromA.error, 'no such route for this session', 'indistinguishable from unknown'); assert.equal(listIntents(A.project).length, 0);
  assert.equal((await A.send({ route: D.gB.route, text: 'x' }, 'ty', D_THREAD)).error, GENERIC, 'that caller thread is not bound in A: the session itself is not authenticated');
  assert.equal(callStatus({ project: A.project, args: { send_id: '0'.repeat(32) }, meta: meta('s', 'another-thread') }).error, GENERIC);
});

await t('isolation: separate identities sign only as themselves, queues / budgets / audit logs never mix, even with the same peer B', async () => {
  const { A, D } = await matrix({ aB: { limits: { maxChars: 4000, perHour: 1, perDay: 24, minIntervalSec: 0, maxUnanswered: 10 } } });
  ok(await A.send({ route: A.gB.route, text: 'A to B' })); const second = await A.send({ route: A.gB.route, text: 'A to B again' }); assert.equal(second.ok, false); assert.match(second.error, /per hour/);
  ok(await A.send({ route: A.gC.route, text: 'A to C: its own budget' })); ok(await D.send({ route: D.gB.route, text: 'D to B: not A\'s budget' }));
  await A.consumer().tick(); await D.consumer().tick();
  assert.deepEqual(A.msgs(A.tid).map((m) => m.author), [A.self, A.self]); assert.deepEqual(D.msgs(D.tid).map((m) => m.author), [D.self, D.self]); assert.notEqual(A.self, D.self);
  assert.ok(listIntents(A.project).every((i) => [A.gB.grantId, A.gC.grantId].includes(i.grantId))); assert.deepEqual(listIntents(D.project).map((i) => i.grantId), [D.gB.grantId]);
  assert.ok(readAudit(A.project).every((e) => e.grantId !== D.gB.grantId) && readAudit(D.project).every((e) => e.grantId !== A.gB.grantId && e.grantId !== A.gC.grantId), 'audit logs are per session');
  assert.notEqual(A.project, D.project); assert.ok(!JSON.stringify(readAudit(D.project)).includes('A to B'));
  const budgets = JSON.parse(A.cli('show', '--json').out[0]).grants; assert.deepEqual(budgets.map((g) => g.left.hour), [0, 5], 'show: B exhausted, C untouched');
  const aSigned = A.rt.store.listMessages(A.tid).find((r) => r.msg.text === 'A to B'); assert.equal(aSigned.msg.author, A.self);
});

await t('revoking a QUEUED, unsubmitted A->B grant does not disturb A->C or D->B; each grant\'s intent is judged by ITS grant', async () => {
  const { A, D } = await matrix(); const b = ok(await A.send({ route: A.gB.route, text: 'queued to B' })); const c = ok(await A.send({ route: A.gC.route, text: 'queued to C' })); const d = ok(await D.send({ route: D.gB.route, text: 'queued D to B' }));
  assert.equal(A.cli('revoke', '--grant', A.gB.grantId, '--yes').code, 0);
  await A.consumer().tick(); await D.consumer().tick();
  assert.equal(readIntent(A.project, b.send_id).state, 'refused'); assert.equal(readIntent(A.project, b.send_id).reason, 'policy_changed'); assert.equal(A.msgs(A.tid).length, 1, 'nothing was signed for the revoked grant');
  assert.equal(readIntent(A.project, c.send_id).state, 'materialized'); assert.equal(readIntent(D.project, d.send_id).state, 'materialized');
  assert.deepEqual(file(A).grants.map((g) => g.enabled), [false, true]); assert.equal(file(D).grants[0].enabled, true);
});

await t('expiry is PER GRANT: an expired A->C route is closed (code 3) while A->B keeps working; its queued intent is refused', async () => {
  const { A } = await matrix(); const c = ok(await A.send({ route: A.gC.route, text: 'queued to C' }));
  const f = file(A); f.grants[1].expiresAt = new Date(Date.now() - 1000).toISOString(); A.writeFile(f);
  assert.equal((await A.send({ route: A.gC.route, text: 'late' }, 'te')).code, 3); ok(await A.send({ route: A.gB.route, text: 'still fine' }, 'tf'));
  await A.consumer().tick(); assert.equal(readIntent(A.project, c.send_id).reason, 'policy_changed'); assert.equal(A.msgs(A.tidC).length, 1);
});

await t('publication re-check for EVERY grant, on the first publication, the RETRY path and after a RESTART: revoked / expired / route removed / binding changed cancel the materialized message (audited)', async () => {
  const relayUnknown = async () => ({ ok: false, outcome: 'unknown', error: 'no_relay_confirmed', attempts: [{ eventId: 'f'.repeat(64), relay: 'ws://x', ts: 1, outcome: 'unknown' }] });
  const kills = { revoked: (A) => A.cli('revoke', '--grant', A.gB.grantId, '--yes'), expired: (A) => { const f = file(A); f.grants[0].expiresAt = new Date(Date.now() - 1000).toISOString(); A.writeFile(f); }, removed: (A) => A.writeGrants([A.gC]), replaced: (A) => { const f = file(A); f.grants[0].peer = 'ee'.repeat(32); A.writeFile(f); } };
  for (const [name, kill] of Object.entries(kills)) {
    const { A } = await matrix(); const j = ok(await A.send({ route: A.gB.route, text: `in flight ${name}` })); await A.consumer().tick(); const i = readIntent(A.project, j.send_id); const rec = () => A.rt.inbox.outboxGet(outboxIdFor(i.mid, PEER));
    assert.equal(publishCheck(A.project, rec()).ok, true, 'intact: it may publish');
    const r1 = await sendOutboxIds({ rt: A.rt, ids: i.outboxIds, helper: A.stub, identityFile: join(A.project, '.claude/agent/identity.json'), relays: ['ws://x:1'], send: relayUnknown, canSendTo: ALLOW, guard: () => ({ allow: true }), gate: null, log: () => {} });
    assert.equal(r1[0].relayAccepted, false, 'first attempt: outcome unknown, the SAME record stays pending for the retry');
    kill(A); const pc = publishCheck(A.project, rec()); assert.equal(pc.ok, false, name); assert.equal(pc.reason, 'proactive_policy_changed');
    assert.equal(holdOutbox({ inbox: A.rt.inbox, store: A.rt.store, o: rec(), reason: pc.reason }), 'held'); assert.equal(A.rt.inbox.outboxGet(outboxIdFor(i.mid, PEER)).state, 'held');
    assert.ok(readAudit(A.project).some((e) => e.ev === 'cancelled' && e.sendId === j.send_id), `audited (${name})`);
    assert.equal(publishCheck(A.project, rec()).ok, false, 'a restarted pump asks again and gets the same answer');
  }
  const { A } = await matrix(); const j = ok(await A.send({ route: A.gB.route, text: 'binding' })); await A.consumer().tick(); const i = readIntent(A.project, j.send_id);
  assert.equal(publishCheck(A.project, A.rt.inbox.outboxGet(outboxIdFor(i.mid, PEER)), { gate: () => ({ ok: false, reason: 'binding_rebound' }) }).reason, 'proactive_binding_rebound');
});

await t('duplicate delivery: the same route in the same turn is one intent / one message; one turn may use two DIFFERENT routes (two grants, two intents); a replayed call after materialization changes nothing', async () => {
  const { A } = await matrix(); const turn = 'one-turn';
  const a1 = ok(await A.send({ route: A.gB.route, text: 'same' }, turn)); const a2 = ok(await A.send({ route: A.gB.route, text: 'same' }, turn)); assert.equal(a1.send_id, a2.send_id);
  assert.equal((await A.send({ route: A.gB.route, text: 'different' }, turn)).code, 4); const c1 = ok(await A.send({ route: A.gC.route, text: 'to C in the same turn' }, turn)); assert.notEqual(c1.send_id, a1.send_id);
  await A.consumer().tick(); ok(await A.send({ route: A.gB.route, text: 'same' }, turn)); await A.consumer().tick(); assert.equal(A.msgs(A.tid).length, 2); assert.equal(A.msgs(A.tidC).length, 2);
  assert.equal(readAudit(A.project).filter((e) => e.ev === 'intent').length, 2);
});

await t('a caller whose grant is in an unattended window has its OTHER (prompt-mode) routes closed: the per-tool approval covers the whole entry', async () => {
  const { A } = await matrix(); const f = file(A); const now = Date.now(); f.grants[0].unattended = { createdAt: new Date(now).toISOString(), expiresAt: new Date(now + 3600000).toISOString(), limits: { maxChars: 1000, perHour: 3, perDay: 8, maxUnanswered: 2 }, logText: false, workspace: null }; A.writeFile(f);
  ok(await A.send({ route: A.gB.route, text: 'the unattended grant works' })); const closed = await A.send({ route: A.gC.route, text: 'prompt-mode route' }, 'tc'); assert.equal(closed.code, 3); assert.match(closed.error, /unattended window/);
  const cI = ok(await (async () => { const g = file(A); delete g.grants[0].unattended; A.writeFile(g); return A.send({ route: A.gC.route, text: 'ok after the window ended' }, 'td'); })()); assert.ok(cI.send_id);
  assert.equal(A.cli('unattended-on', '--grant', A.gB.grantId, '--expires', '1h', '--yes').code, 2, 'refused while the other grant is live prompt-mode'); assert.match(A.cli('unattended-on', '--grant', A.gB.grantId, '--expires', '1h', '--yes').err, /other live prompt-mode grants/);
  A.cli('revoke', '--grant', A.gC.grantId, '--yes'); assert.equal(A.cli('unattended-on', '--grant', A.gB.grantId, '--expires', '1h', '--yes').code, 0);
});

await t('approve-mode entries are backed by a LIVE unattended grant: with two grants only one live window is needed, none is refused; the doctor lists grants with their expiry', async () => {
  const { A } = await matrix(); const entry = '[mcp_servers.a2a_x_send]\nargs = ["m.mjs", "--surface", "send"]\ndefault_tools_approval_mode = "prompt"\n\n[mcp_servers.a2a_x_send.tools.a2a_send]\napproval_mode = "approve"\n';
  assert.equal(anyLiveUnattended(readPolicyFile(A.project).policy), false); assert.equal(sendEntryProblems(entry, { unattendedOk: false }).length, 1);
  A.cli('revoke', '--grant', A.gC.grantId, '--yes'); assert.equal(A.cli('unattended-on', '--grant', A.gB.grantId, '--expires', '1h', '--yes').code, 0);
  assert.equal(anyLiveUnattended(readPolicyFile(A.project).policy), true); assert.deepEqual(sendEntryProblems(entry, { unattendedOk: true }), []);
  const { proactiveHealth } = await import('../lib/a2a-proactive-store.mjs'); const h = proactiveHealth(A.project); assert.ok(h.notes.filter((n) => n.code === 'proactive_grant').length === 2); assert.ok(h.notes.every((n) => /expires /.test(n.detail)));
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
void SELF_PRIV; void OTHER; void mkdirSync; void writeFileSync; void deliveryStage;
