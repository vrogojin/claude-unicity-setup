// a2a-proactive-genesis.test.mjs — the ONE-SHOT create-thread grant of the proactive send (`allow --new-thread`; docs/a2a-proactive-send.md "One-shot new-thread grant"): the operator CLI records a grant with
// no thread yet, the key-free MCP tool writes ONE intent, the WORKER creates the genesis message exactly once (create-once claim before createMessage) and binds the grant to the resulting tid in its own
// record. Hermetic: temp project, real hooks / thread store / CLI / MCP handlers / worker consumer, injected guard and recipient check, no network.   node test/a2a-proactive-genesis.test.mjs
import { writeFileSync, readFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { tmpRoot, cleanup } from './lib/proactive-fixture.mjs';
const TMP = tmpRoot(); process.env.XDG_STATE_HOME = join(TMP, 'xdg'); process.env.A2A_PROACTIVE_WAIT_MS = '0'; process.on('exit', () => cleanup(TMP));
const { proactiveWorld, meta, PEER, OTHER, SELF, DESKTOP_THREAD, REPO } = await import('./lib/proactive-fixture.mjs');
const { runCli } = await import('../lib/a2a-proactive-cli.mjs');
const { callSend, callStatus } = await import('../lib/a2a-mcp-send.mjs');
const { policyFileOf, readPolicyFile, grantProblems, policyProblems, GRANT_KEYS, MAX_GENESIS_EXPIRY_MS } = await import('../lib/a2a-proactive.mjs');
const { listIntents, readIntent, readAudit, intentFileOf, submitIntent, proactiveHealth, isRevoked } = await import('../lib/a2a-proactive-store.mjs');
const { readGenesis, genesisFileOf, effectiveGrant, claimGenesis } = await import('../lib/a2a-proactive-genesis.mjs');
if (process.argv[2] === '--child') {   // one racing claimant of the multi-process test
  const [, , , project, grantId, peer, n] = process.argv; const r = claimGenesis(project, { grantId, peer, genesis: { topic: 'canary' } }, String(n).repeat(32), new Date().toISOString()); console.log(r.created ? 'won' : 'lost'); process.exit(0);
}
const { ProactiveSendConsumer, publishCheck } = await import('../lib/a2a-proactive-worker.mjs');
const { createOnceFile } = await import('../lib/a2a-bridge-lib.mjs');
const { outboxIdFor } = await import('../lib/a2a-thread.mjs');
const { sendOutboxIds } = await import('../lib/a2a-thread-runtime.mjs');
const { unattendedEntryFindings } = await import('../lib/a2a-desktop-harness.mjs');

let failed = 0; let seq = 0;
async function t(name, fn) { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n    ${String(e.stack || e).split('\n').slice(0, 7).join('\n    ')}`); } }
const GENERIC = 'a2a_send is not available for this session';
const ALLOW = { check: () => ({ ok: true, reason: null }) };
const relayOk = async () => ({ ok: true, eventId: 'e'.repeat(64), relay: 'ws://x', evidence: 'ok', attempts: [] });
// a world whose identity has NO thread yet, with the grant exactly as the operator verb writes it
async function world({ allow = ['--topic', 'canary', '--expires', '1h', '--min-interval-sec', '0', '--max-unanswered', '2'], authorize = [PEER], noAllow = false } = {}) {
  const w = await proactiveWorld(join(TMP, `w${++seq}`), { withThread: false, authorize }); Object.assign(process.env, w.env);
  w.rt = await w.openRt(); w.cli = (...a) => runCli([...a, '--project', w.project]);
  if (!noAllow) { const r = w.cli('allow', '--peer', PEER, '--new-thread', '--yes', ...allow); assert.equal(r.code, 0, r.err); w.out = r.out.join('\n'); }
  w.grant = () => readPolicyFile(w.project).policy.grants[0];
  w.send = (args, turn = `turn-${++seq}`, o = {}) => callSend({ project: w.project, args, meta: meta(turn), stateDir: w.stateDir, waitMs: 0, ...o });
  w.consumer = (o = {}) => new ProactiveSendConsumer({ project: w.project, hooksDir: join(w.project, '.claude/hooks'), rt: w.rt, guard: async () => ({ allow: true }), canSendTo: ALLOW, ...o });
  w.threads = () => w.rt.store.listThreads();
  w.spy = () => { const c = { n: 0 }; const orig = w.rt.svc.createMessage.bind(w.rt.svc); w.rt.svc.createMessage = (...a) => { c.n++; return orig(...a); }; return c; };
  return w;
}
const idOf = (r) => JSON.parse(r.text).send_id;

await t('a bound Desktop call creates EXACTLY ONE genesis thread: two participants (this identity and the peer), the grant\'s topic, the text, provenance in the outbox; tid bound, audited, delivered by the pump', async () => {
  const w = await world(); const g = w.grant(); assert.equal(g.tid, null); assert.deepEqual(g.genesis, { topic: 'canary' }); assert.match(w.out, /TO BE CREATED/);
  const r = await w.send({ text: 'hello from the canary' }); assert.equal(r.ok, true, r.error); const id = idOf(r); assert.equal(JSON.parse(r.text).tid, null);
  assert.equal(w.threads().length, 0, 'the MCP call only wrote an intent'); const i0 = readIntent(w.project, id); assert.equal(i0.state, 'intent'); assert.equal(i0.tid, ''); assert.deepEqual(i0.genesis, { topic: 'canary' }); assert.equal(i0.peer, PEER);
  assert.equal(await w.consumer().tick(), 1);
  assert.deepEqual(w.threads().length, 1); const tid = w.threads()[0]; const meta0 = w.rt.store.getThread(tid); assert.deepEqual([...meta0.participants].sort(), [SELF, PEER].sort()); assert.equal(meta0.topic, 'canary'); assert.equal(meta0.author, SELF);
  const [m] = w.rt.store.listMessages(tid).map((x) => x.msg); assert.equal(m.text, 'hello from the canary'); assert.equal(m.tid, tid); assert.equal(m.mid, tid); assert.deepEqual(m.to, [PEER]);
  const i = readIntent(w.project, id); assert.equal(i.state, 'materialized'); assert.equal(i.tid, tid); assert.equal(i.mid, tid);
  const rec = readGenesis(w.project, g.grantId); assert.equal(rec.kind, 'ok'); assert.equal(rec.rec.state, 'bound'); assert.equal(rec.rec.tid, tid); assert.equal(rec.rec.sendId, id);
  const ob = w.rt.inbox.outboxGet(outboxIdFor(i.mid, PEER)); assert.deepEqual(ob.provenance, { proactive: { sendId: id, grantId: g.grantId } }); assert.equal(publishCheck(w.project, ob).ok, true);
  const ev = readAudit(w.project).find((e) => e.ev === 'genesis'); assert.equal(ev.tid, tid); assert.equal(ev.grantId, g.grantId); assert.equal(ev.topic, 'canary');
  const r2 = await sendOutboxIds({ rt: w.rt, ids: i.outboxIds, helper: w.stub, identityFile: join(w.project, '.claude/agent/identity.json'), relays: ['ws://127.0.0.1:1'], send: relayOk, canSendTo: ALLOW, guard: () => ({ allow: true }), gate: null, log: () => {} });
  assert.equal(r2[0].relayAccepted, true);
  assert.equal(JSON.parse((await callStatus({ project: w.project, args: { send_id: id }, meta: meta('turn-s') })).text).state, 'relay_accepted');
});

await t('duplicate intent, retry, a second turn, worker restart and CONCURRENT workers can never produce a second thread', async () => {
  const w = await world(); const spy = w.spy();
  const a = await w.send({ text: 'once' }, 'tA'); const again = await w.send({ text: 'once' }, 'tA'); assert.equal(idOf(a), idOf(again), 'the retry of the same call is the same intent'); assert.equal(listIntents(w.project).length, 1);
  const b = await w.send({ text: 'twice' }, 'tB'); assert.equal(b.ok, false); assert.match(b.error, /one-shot/); assert.equal(listIntents(w.project).length, 1, 'a second create-thread call before the first is done is refused');
  // a second intent smuggled past the front end (a forged duplicate): the worker\'s create-once claim lets exactly one through, even from two workers at once
  const i = listIntents(w.project)[0]; const sid = 'f'.repeat(32); assert.equal(createOnceFile(intentFileOf(w.project, sid), JSON.stringify({ ...i, sendId: sid, turnId: 'forged', textSha: i.textSha, at: new Date(Date.now() + 1).toISOString() })), true);
  const [c1, c2] = [w.consumer(), w.consumer()]; await Promise.all([c1.tick(), c2.tick()]);
  assert.equal(w.threads().length, 1); assert.equal(spy.n, 1, 'createMessage ran once'); const st = listIntents(w.project).map((x) => `${x.sendId === sid ? 'forged' : 'real'}:${x.state}`).sort();
  assert.equal(st.filter((x) => x.endsWith(':materialized')).length, 1); assert.ok(listIntents(w.project).some((x) => x.state === 'refused' && /genesis_taken|policy_changed/.test(x.reason)), `the other intent is refused: ${st}`);
  assert.equal(await w.consumer().tick(), 0, 'a restarted worker creates nothing'); assert.equal(w.threads().length, 1); assert.equal(spy.n, 1);
  const n = readdirSync(join(w.project, '.claude/agent/a2a/proactive')).filter((f) => f.startsWith('genesis-')); assert.deepEqual(n, [`genesis-${w.grant().grantId}.json`]);
});

await t('operator edge cases: --dismiss of an intent whose record is already BOUND is refused (adopt it); a permanent create error spends the grant as dismissed; a held first message does not block the next one under maxUnanswered 1', async () => {
  let w = await world(); const id = idOf(await w.send({ text: 'bind then die' }, 'tb')); const orig = w.rt.svc.createMessage.bind(w.rt.svc); const { settleGenesis } = await import('../lib/a2a-proactive-genesis.mjs');
  w.rt.svc.createMessage = (...a) => { const m = orig(...a); settleGenesis(w.project, w.grant().grantId, id, { state: 'bound', tid: m.tid, mid: m.mid, boundAt: new Date().toISOString() }); throw Object.assign(new Error('died after the bind'), { crash: true }); };
  await w.consumer().tick(); assert.equal(readIntent(w.project, id).state, 'materializing'); assert.equal(readGenesis(w.project, w.grant().grantId).rec.state, 'bound');
  const d = w.cli('resolve', '--send-id', id, '--dismiss', '--yes'); assert.equal(d.code, 2); assert.match(d.err, /already BOUND/); assert.equal(readIntent(w.project, id).state, 'materializing');
  const a = w.cli('resolve', '--send-id', id, '--adopt', w.threads()[0], '--yes'); assert.equal(a.code, 0, a.err); assert.equal(readIntent(w.project, id).state, 'materialized');
  w = await world(); const id2 = idOf(await w.send({ text: 'permanent' }, 'tp')); w.rt.svc.createMessage = () => { throw Object.assign(new Error('bad'), { code: 'bad_participants' }); };
  await w.consumer().tick(); assert.match(readIntent(w.project, id2).reason, /^create_failed/); assert.equal(readGenesis(w.project, w.grant().grantId).rec.state, 'dismissed'); assert.equal((await w.send({ text: 'again' }, 'tq')).ok, false); assert.equal(w.threads().length, 0);
  w = await world({ allow: ['--topic', 'canary', '--expires', '1h', '--min-interval-sec', '0'] }); assert.equal(w.grant().limits.maxUnanswered, 1);
  await w.send({ text: 'quarantined' }, 'th1'); await w.consumer({ guard: async () => ({ allow: false, reason: 'content_guard_quarantine' }) }).tick(); const again = await w.send({ text: 'clean' }, 'th2'); assert.equal(again.ok, true, again.error);
});

await t('interrupted transitions, both orders: dismissed and bound are mutually exclusive terminal states; the intent follows the record', async () => {
  const { settleGenesis } = await import('../lib/a2a-proactive-genesis.mjs'); const iso = () => new Date().toISOString();
  let w = await world(); let id = idOf(await w.send({ text: 'x' }, 'ti1')); const g = w.grant(); const orig0 = w.rt.svc.createMessage.bind(w.rt.svc); w.rt.svc.createMessage = () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); }; await w.consumer().tick();
  assert.equal(readIntent(w.project, id).state, 'materializing'); settleGenesis(w.project, g.grantId, id, { state: 'dismissed', dismissedAt: iso() });   // crash AFTER the record, BEFORE the intent
  const real = orig0({ topic: 'canary', participants: [SELF, PEER], to: [PEER], text: 'x', provenance: { proactive: { sendId: id, grantId: g.grantId } } }); const mid = real.mid;   // a REAL message of this intent: only the dismissed record can refuse it
  let r = w.cli('resolve', '--send-id', id, '--adopt', mid, '--yes'); assert.equal(r.code, 2); assert.match(r.err, /DISMISSED/); assert.equal(readGenesis(w.project, g.grantId).rec.state, 'dismissed', 'an adopt never flips a dismissed record');
  assert.throws(() => settleGenesis(w.project, g.grantId, id, { state: 'bound', tid: mid, mid, boundAt: iso() }), /already dismissed/);
  r = w.cli('resolve', '--send-id', id, '--dismiss', '--yes'); assert.equal(r.code, 0, r.err); assert.equal(readIntent(w.project, id).state, 'refused');
  w = await world(); id = idOf(await w.send({ text: 'y' }, 'ti2')); const g2 = w.grant(); const orig = w.rt.svc.createMessage.bind(w.rt.svc); let made;
  w.rt.svc.createMessage = (...a) => { made = orig(...a); settleGenesis(w.project, g2.grantId, id, { state: 'bound', tid: made.tid, mid: made.mid, boundAt: iso() }); throw Object.assign(new Error('died after bind'), { crash: true }); };
  await w.consumer().tick(); assert.throws(() => settleGenesis(w.project, g2.grantId, id, { state: 'dismissed', dismissedAt: iso() }), /already bound/); assert.equal(w.cli('resolve', '--send-id', id, '--dismiss', '--yes').code, 2);
  assert.equal(w.cli('resolve', '--send-id', id, '--adopt', made.mid, '--yes').code, 0); assert.equal(readGenesis(w.project, g2.grantId).rec.state, 'bound'); assert.equal(readIntent(w.project, id).state, 'materialized');
});

await t('crash AFTER bind, BEFORE materialized: no follow-up is admitted or published while the genesis is unreconciled (even a forged one with maxUnanswered 2)', async () => {
  const { settleGenesis } = await import('../lib/a2a-proactive-genesis.mjs'); const w = await world(); const id = idOf(await w.send({ text: 'first' }, 'tk1')); const g = w.grant(); const orig = w.rt.svc.createMessage.bind(w.rt.svc); let made; const spy = { n: 0 };
  w.rt.svc.createMessage = (...a) => { spy.n++; made = orig(...a); settleGenesis(w.project, g.grantId, id, { state: 'bound', tid: made.tid, mid: made.mid, boundAt: new Date().toISOString() }); throw Object.assign(new Error('died after bind'), { crash: true }); };
  await w.consumer().tick(); assert.equal(readIntent(w.project, id).state, 'materializing'); assert.equal(g.limits.maxUnanswered, 2);
  const f = await w.send({ text: 'follow-up' }, 'tk2'); assert.equal(f.ok, false); assert.equal(listIntents(w.project).length, 1);
  const forged = submitIntent({ project: w.project, grant: { ...g, tid: made.tid }, caller: { harness: 'codex-desktop', threadId: DESKTOP_THREAD, turnId: 'forged' }, text: 'forged follow-up', inboundMs: () => 0 }); assert.equal(forged.ok, true);
  await w.consumer().tick(); const fi = readIntent(w.project, forged.sendId); assert.equal(fi.state, 'refused'); assert.equal(fi.reason, 'policy_changed'); assert.equal(spy.n, 1);
  assert.equal(publishCheck(w.project, w.rt.inbox.outboxGet(outboxIdFor(made.mid, PEER))).reason, 'proactive_unreconciled');
});

await t('claim failures: a claim that is not durable or cannot be written creates NO message, holds the intent for the operator (reported), and --dismiss ends it', async () => {
  for (const [claim, reason] of [[() => ({ created: true, durable: false, warning: 'fsync' }), 'claim_not_durable'], [() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); }, 'claim_failed:ENOSPC']]) {
    const w = await world(); const spy = w.spy(); const id = idOf(await w.send({ text: 'x' }, 'tcl')); const logs = []; await w.consumer({ claim, log: (m) => logs.push(m) }).tick();
    const i = readIntent(w.project, id); assert.equal(i.state, 'materializing'); assert.equal(i.heldReason, `manual_reconcile:${reason}`); assert.equal(spy.n, 0); assert.equal(w.threads().length, 0);
    await w.consumer({ log: (m) => logs.push(m) }).tick(); assert.equal(spy.n, 0, 'restart never retries'); assert.ok(logs.some((l) => /left materializing/.test(l)), 'restart reports it'); assert.ok(proactiveHealth(w.project).degraded.some((d) => d.code === 'proactive_intent_manual_reconcile'));
    const r = w.cli('resolve', '--send-id', id, '--dismiss', '--yes'); assert.equal(r.code, 0, r.err); assert.equal(readIntent(w.project, id).state, 'refused');
  }
});

await t('--adopt checks the manifest PROVENANCE: an older genesis with the same participants and topic (no provenance of this intent) is refused', async () => {
  const w = await world(); const id = idOf(await w.send({ text: 'x' }, 'tpv')); const orig = w.rt.svc.createMessage.bind(w.rt.svc); w.rt.svc.createMessage = () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); };
  await w.consumer().tick(); assert.equal(readIntent(w.project, id).state, 'materializing');
  const older = orig({ topic: 'canary', participants: [SELF, PEER], to: [PEER], text: 'an older genesis' }); const { unlinkSync } = await import('node:fs'); unlinkSync(join(w.rt.inbox.dirs.outbox, `${outboxIdFor(older.mid, PEER)}.json`));   // no outbox record: only the MANIFEST can refuse it
  const r = w.cli('resolve', '--send-id', id, '--adopt', older.mid, '--yes'); assert.equal(r.code, 2); assert.match(r.err, /in its manifest/); assert.equal(readIntent(w.project, id).state, 'materializing'); assert.equal(readGenesis(w.project, w.grant().grantId).rec.state, 'claimed');
});

const pumpAll = (w, ids) => sendOutboxIds({ rt: w.rt, ids, helper: w.stub, identityFile: join(w.project, '.claude/agent/identity.json'), relays: ['ws://127.0.0.1:1'], send: relayOk, canSendTo: ALLOW, guard: () => ({ allow: true }), gate: null, log: () => {} });

await t('P1 concurrent pump: the creation window is invisible to a pump (records stay `creating` until the intent is materialized), so the genesis is never held as unreconciled and then delivered', async () => {
  const w = await world(); const id = idOf(await w.send({ text: 'first' }, 'tpump')); const orig = w.rt.svc.createMessage.bind(w.rt.svc); let seen = null;
  w.rt.svc.createMessage = (...a) => { const m = orig(...a); seen = m.outboxIds.map((x) => w.rt.inbox.outboxGet(x).state); return m; };   // the step boundary: createMessage returned, the intent is not yet materialized
  await w.consumer().tick(); assert.deepEqual(seen, ['creating'], 'a pump cannot claim it in the window'); const i = readIntent(w.project, id); assert.equal(i.state, 'materialized');
  assert.equal(w.rt.inbox.outboxGet(i.outboxIds[0]).state, 'pending', 'committed only after the intent is materialized'); const r = await pumpAll(w, i.outboxIds); assert.equal(r[0].relayAccepted, true, JSON.stringify(r));
  assert.equal(effectiveGrant(w.project, w.grant()).mode, 'normal');
});

await t('P1 interrupted ADOPTION: intent adopted + record bound but the held outbox record not yet re-armed => no orphan follow-up; the adoption can be RETRIED and then delivers', async () => {
  const { settleGenesis } = await import('../lib/a2a-proactive-genesis.mjs'); const { writeIntent } = await import('../lib/a2a-proactive-store.mjs');
  const w = await world(); const id = idOf(await w.send({ text: 'first' }, 'tia')); const g = w.grant(); const orig = w.rt.svc.createMessage.bind(w.rt.svc); let made;
  w.rt.svc.createMessage = (...a) => { made = orig(...a); throw Object.assign(new Error('died'), { crash: true }); }; await w.consumer().tick(); w.rt.svc.commitHeld(made.held);   // heal committed it
  assert.equal((await pumpAll(w, made.outboxIds))[0].held, true); assert.equal(w.rt.inbox.outboxGet(made.outboxIds[0]).lastError, 'proactive_unreconciled');
  const i = readIntent(w.project, id); settleGenesis(w.project, g.grantId, id, { state: 'bound', tid: made.tid, mid: made.mid, boundAt: new Date().toISOString() });   // the adoption crashed HERE: record + intent written, re-arm not
  writeIntent(w.project, { ...i, tid: made.tid, state: 'materialized', mid: made.mid, outboxIds: made.outboxIds, adopted: 'operator', materializedAt: new Date().toISOString() });
  assert.equal(effectiveGrant(w.project, w.grant()).mode, 'spent'); assert.equal((await w.send({ text: 'orphan' }, 'tia2')).ok, false);
  const forged = submitIntent({ project: w.project, grant: { ...g, tid: made.tid }, caller: { harness: 'codex-desktop', threadId: DESKTOP_THREAD, turnId: 'forged' }, text: 'orphan', inboundMs: () => 0 }); await w.consumer().tick(); assert.equal(readIntent(w.project, forged.sendId).state, 'refused');
  const r = w.cli('resolve', '--send-id', id, '--adopt', made.mid, '--yes'); assert.equal(r.code, 0, r.err); assert.match(r.out.join(), /re-armed/);
  assert.equal((await pumpAll(w, made.outboxIds))[0].relayAccepted, true); assert.equal(effectiveGrant(w.project, w.grant()).mode, 'normal');
  assert.equal(w.cli('resolve', '--send-id', id, '--adopt', 'cd'.repeat(32), '--yes').code, 2, 'a retry names the SAME message');
});

await t('P1 aborted genesis: a manifest marked aborted (message not yet discarded) is never adopted and never opens the route', async () => {
  const w = await world(); const id = idOf(await w.send({ text: 'first' }, 'tab')); const orig = w.rt.svc.createMessage.bind(w.rt.svc); let made;
  w.rt.svc.createMessage = (...a) => { made = orig(...a); w.rt.store.abortManifest(made.tid, made.mid, 'x'); throw Object.assign(new Error('died'), { crash: true }); };   // crash after the abort mark, before the discard
  await w.consumer().tick(); assert.equal(readIntent(w.project, id).state, 'materializing'); assert.equal(w.rt.store.hasMessage(made.tid, made.mid), true);
  const r = w.cli('resolve', '--send-id', id, '--adopt', made.mid, '--yes'); assert.equal(r.code, 2); assert.match(r.err, /ABORTED/); assert.equal(readIntent(w.project, id).state, 'materializing'); assert.equal(readGenesis(w.project, w.grant().grantId).rec.state, 'claimed');
  assert.equal((await w.send({ text: 'follow' }, 'tab2')).ok, false);
});

await t('P1 replaced policy under the SAME grantId (other route, lower cap, other topic) revives nothing: queued intents, a materialized genesis and queued follow-ups are refused / held', async () => {
  let w = await world(); const id = idOf(await w.send({ text: 'queued' }, 'trp')); const g = w.grant(); w.writePolicy({ ...g, route: 'ee'.repeat(8), limits: { ...g.limits, maxChars: 10 } });
  await w.consumer().tick(); assert.equal(readIntent(w.project, id).reason, 'policy_changed'); assert.equal(w.threads().length, 0);
  w = await world(); const id2 = idOf(await w.send({ text: 'materialized' }, 'trq')); await w.consumer().tick(); const i2 = readIntent(w.project, id2); const g2 = w.grant(); const ob = () => w.rt.inbox.outboxGet(i2.outboxIds[0]);
  assert.equal(publishCheck(w.project, ob()).ok, true); w.writePolicy({ ...g2, route: 'ee'.repeat(8), limits: { ...g2.limits, maxChars: 10 } }); assert.equal(publishCheck(w.project, ob()).reason, 'proactive_policy_changed', 'the revived grant is another grant');
  w = await world(); const id3 = idOf(await w.send({ text: 'g' }, 'trs')); await w.consumer().tick(); await pumpAll(w, readIntent(w.project, id3).outboxIds); const g3 = w.grant();
  const f = await w.send({ text: 'follow-up' }, 'trt'); assert.equal(f.ok, true, f.error); await w.consumer().tick(); const fi = listIntents(w.project).find((x) => !x.genesis); const fob = () => w.rt.inbox.outboxGet(fi.outboxIds[0]);
  assert.equal(publishCheck(w.project, fob()).ok, true); w.writePolicy({ ...g3, genesis: { topic: 'other topic' } }); assert.equal(publishCheck(w.project, fob()).reason, 'proactive_policy_changed', 'a changed topic closes the queued follow-up');
  w.writePolicy({ ...g3, route: 'ee'.repeat(8) }); assert.equal(effectiveGrant(w.project, w.grant()).mode, 'spent', 'the record is bound to the grant as admitted: another route is another grant');
});

await t('P2 sent but not stamped: outbox `sent` with a relay event id (crash before the ledger stamp) counts as relay-confirmed; a mismatching grantId in the provenance is refused by the gate', async () => {
  const w = await world(); const id = idOf(await w.send({ text: 'first' }, 'tst')); await w.consumer().tick(); const i = readIntent(w.project, id); assert.equal(effectiveGrant(w.project, w.grant()).mode, 'spent');
  const bad = { ...w.rt.inbox.outboxGet(i.outboxIds[0]) }; bad.provenance = { proactive: { sendId: id, grantId: '00'.repeat(8) } }; assert.equal(publishCheck(w.project, bad).reason, 'proactive_intent_mismatch');
  w.rt.inbox.outboxUpdate(i.outboxIds[0], (o) => { o.state = 'sent'; o.relayEventId = 'e'.repeat(64); return o; }); assert.equal(effectiveGrant(w.project, w.grant()).mode, 'normal');
});

await t('P1 concurrent HEAL (another worker) during creation: heal never commits a proactive record; after a crash it stays `creating` until the operator adopts (which commits it)', async () => {
  let w = await world(); const id = idOf(await w.send({ text: 'first' }, 'th1')); const orig = w.rt.svc.createMessage.bind(w.rt.svc); let during = null;
  w.rt.svc.createMessage = (...a) => { const m = orig(...a); w.rt.svc.heal(); during = m.outboxIds.map((x) => w.rt.inbox.outboxGet(x).state); return m; };   // a second process heals exactly between createMessage and the commit
  await w.consumer().tick(); assert.deepEqual(during, ['creating'], 'heal left it alone'); const i = readIntent(w.project, id); assert.equal(i.state, 'materialized'); assert.equal((await pumpAll(w, i.outboxIds))[0].relayAccepted, true, 'delivered, never held as unreconciled');
  w = await world(); const id2 = idOf(await w.send({ text: 'crash' }, 'th2')); const orig2 = w.rt.svc.createMessage.bind(w.rt.svc); let made;
  w.rt.svc.createMessage = (...a) => { made = orig2(...a); throw Object.assign(new Error('died'), { crash: true }); }; await w.consumer().tick(); w.rt.svc.heal(); w.rt.svc.heal();
  assert.equal(w.rt.inbox.outboxGet(made.outboxIds[0]).state, 'creating', 'a restart / heal does not commit it'); assert.equal((await pumpAll(w, made.outboxIds))[0].relayAccepted, false);
  const r = w.cli('resolve', '--send-id', id2, '--adopt', made.mid, '--yes'); assert.equal(r.code, 0, r.err); assert.equal(w.rt.inbox.outboxGet(made.outboxIds[0]).state, 'pending'); assert.equal((await pumpAll(w, made.outboxIds))[0].relayAccepted, true);
});

await t('P1 renewing after a revoke cannot cite an undelivered genesis: `allow --thread <tid>` is refused while the thread\'s first (proactive / held) message is not delivered', async () => {
  const w = await world(); const id = idOf(await w.send({ text: 'first' }, 'tr1')); await w.consumer().tick(); const i = readIntent(w.project, id);
  assert.equal(w.cli('revoke', '--grant', w.grant().grantId, '--yes').code, 0); const r0 = await pumpAll(w, i.outboxIds); assert.equal(r0[0].held, true, 'revoked before publication: the genesis is held for good');
  const r = w.cli('allow', '--peer', PEER, '--thread', i.tid.slice(0, 12), '--expires', '1h', '--yes'); assert.equal(r.code, 2); assert.match(r.err, /not delivered/); assert.equal(readPolicyFile(w.project).policy.grants[0].tid, null, 'no grant was written');
});

await t('P1 a revoked grant never revives: restoring the old policy file or flipping `enabled` back changes nothing (tombstone outside the policy), queued intents and materialized records stay closed', async () => {
  const w = await world(); const id = idOf(await w.send({ text: 'queued' }, 'tv1')); const original = readFileSync(policyFileOf(w.project), 'utf-8'); assert.equal(w.cli('revoke', '--grant', w.grant().grantId, '--yes').code, 0);
  writeFileSync(policyFileOf(w.project), original, { mode: 0o600 }); assert.equal(w.grant().enabled, true, 'the ORIGINAL policy is back'); assert.equal((await w.send({ text: 'again' }, 'tv2')).code, 3);
  await w.consumer().tick(); assert.equal(readIntent(w.project, id).reason, 'policy_changed'); assert.equal(w.threads().length, 0);
  const f = JSON.parse(original); f.grants[0].revokedAt = new Date().toISOString(); writeFileSync(policyFileOf(w.project), JSON.stringify(f), { mode: 0o600 }); assert.equal((await w.send({ text: 'again2' }, 'tv3')).code, 3, 'enabled flipped back with revokedAt kept');
  const w2 = await world(); const id2 = idOf(await w2.send({ text: 'm' }, 'tv4')); await w2.consumer().tick(); const o2 = readFileSync(policyFileOf(w2.project), 'utf-8'); const i2 = readIntent(w2.project, id2);
  assert.equal(w2.cli('revoke', '--grant', w2.grant().grantId, '--yes').code, 0); writeFileSync(policyFileOf(w2.project), o2, { mode: 0o600 }); assert.equal(publishCheck(w2.project, w2.rt.inbox.outboxGet(i2.outboxIds[0])).reason, 'proactive_policy_changed');
});

await t('P2 relay confirmation survives the resend timer: a `sent` proactive record (crash before the ledger stamp) is not re-armed to pending, so the route stays open', async () => {
  const w = await world(); const id = idOf(await w.send({ text: 'first' }, 'tt1')); await w.consumer().tick(); const i = readIntent(w.project, id);
  w.rt.inbox.outboxUpdate(i.outboxIds[0], (o) => { o.state = 'sent'; o.relayEventId = 'e'.repeat(64); return o; }); const svc = w.rt.svc; svc.heal();   // heal reconciles the manifest to relay_accepted
  const real = svc.now; svc.now = () => Date.now() + 10 * 86400000; svc.canSendTo = () => true; svc._capable = () => true; svc._tickResend({});   // the resend timer fires
  svc.now = real; assert.equal(w.rt.inbox.outboxGet(i.outboxIds[0]).state, 'sent', 'never re-armed'); assert.equal(effectiveGrant(w.project, w.grant()).mode, 'normal');
});

await t('P2 policy replaced during materialization: the claim is taken only for the grant as ADMITTED (topic and fingerprint), a mixed grant creates nothing', async () => {
  const w = await world(); const id = idOf(await w.send({ text: 'x' }, 'tm1')); const g = w.grant(); const spy = w.spy();
  let calls = 0; const c = w.consumer({ canSendTo: { check: () => { if (++calls === 2) w.writePolicy({ ...g, genesis: { topic: 'swapped' } }); return { ok: true, reason: null }; } } }); await c.tick();   
  assert.equal(readIntent(w.project, id).state, 'refused'); assert.equal(spy.n, 0); assert.equal(w.threads().length, 0); assert.equal(readGenesis(w.project, g.grantId).kind, 'missing', 'no claim for the replacement');
});

await t('P2 a short write cannot defeat the claim: a claim that reads back damaged creates NO message (claim_unreadable), `--dismiss` ends it', async () => {
  const w = await world(); const spy = w.spy(); const id = idOf(await w.send({ text: 'x' }, 'tw1')); const { genesisFileOf } = await import('../lib/a2a-proactive-genesis.mjs');
  await w.consumer({ claim: (p, g) => { writeFileSync(genesisFileOf(p, g.grantId), '{"v":1,"gra'); return { created: true, durable: true }; } }).tick();
  assert.equal(readIntent(w.project, id).heldReason, 'manual_reconcile:claim_unreadable'); assert.equal(spy.n, 0); assert.equal(w.threads().length, 0);
  const r = w.cli('resolve', '--send-id', id, '--dismiss', '--yes'); assert.equal(r.code, 0, r.err); assert.equal(readIntent(w.project, id).state, 'refused');
});

await t('R4-P1 creator dies after `materialized`, before the commit: the record stays `creating`; `resolve --adopt` (operator) commits it and it is delivered; `resolve --dismiss` holds it for good and the follow-up route stays closed', async () => {
  let w = await world(); const id = idOf(await w.send({ text: 'first' }, 'tc1')); w.rt.svc.commitHeld = () => { throw Object.assign(new Error('lock timeout'), { code: 'ELOCK' }); }; await w.consumer().tick().catch(() => {});
  let i = readIntent(w.project, id); assert.equal(i.state, 'materialized'); assert.equal(w.rt.inbox.outboxGet(i.outboxIds[0]).state, 'creating'); w.rt.svc.heal(); assert.equal(w.rt.inbox.outboxGet(i.outboxIds[0]).state, 'creating', 'heal leaves it');
  const r = w.cli('resolve', '--send-id', id, '--adopt', i.mid, '--yes'); assert.equal(r.code, 0, r.err); assert.equal(w.rt.inbox.outboxGet(i.outboxIds[0]).state, 'pending'); assert.equal((await pumpAll(w, i.outboxIds))[0].relayAccepted, true);
  w = await world(); const id2 = idOf(await w.send({ text: 'first' }, 'tc2')); w.rt.svc.commitHeld = () => { throw new Error('boom'); }; await w.consumer().tick().catch(() => {}); i = readIntent(w.project, id2);
  const d = w.cli('resolve', '--send-id', id2, '--dismiss', '--yes'); assert.equal(d.code, 0, d.err); assert.equal(readIntent(w.project, id2).state, 'refused'); assert.equal(w.rt.inbox.outboxGet(i.outboxIds[0]).state, 'held'); assert.equal((await pumpAll(w, i.outboxIds))[0].relayAccepted, false);
  assert.equal((await w.send({ text: 'follow' }, 'tc3')).ok, false, 'the grant stays closed'); assert.equal(w.cli('resolve', '--send-id', id2, '--dismiss', '--yes').code, 2, 'nothing left to dismiss');
});

await t('R4-P1 renewal: a genesis stored without its outbox record (crash) is refused by `allow --thread` after a revoke (the manifest is consulted)', async () => {
  const { unlinkSync } = await import('node:fs'); const w = await world(); const id = idOf(await w.send({ text: 'first' }, 'tn1')); await w.consumer().tick(); const i = readIntent(w.project, id);
  unlinkSync(join(w.rt.inbox.dirs.outbox, `${i.outboxIds[0]}.json`)); assert.equal(w.cli('revoke', '--grant', w.grant().grantId, '--yes').code, 0);
  const r = w.cli('allow', '--peer', PEER, '--thread', i.tid.slice(0, 12), '--expires', '1h', '--yes'); assert.equal(r.code, 2); assert.match(r.err, /not delivered/);
});

await t('R4-P1 resend: a lost `sent` outbox file with a relay_accepted manifest is NEVER recreated by the receipt timer (no provenance-less pending record, revoked or not)', async () => {
  const { unlinkSync } = await import('node:fs'); const w = await world(); const id = idOf(await w.send({ text: 'first' }, 'tl1')); await w.consumer().tick(); const i = readIntent(w.project, id); await pumpAll(w, i.outboxIds);
  unlinkSync(join(w.rt.inbox.dirs.outbox, `${i.outboxIds[0]}.json`)); assert.equal(w.cli('revoke', '--grant', w.grant().grantId, '--yes').code, 0);
  const svc = w.rt.svc; svc.now = () => Date.now() + 10 * 86400000; svc.canSendTo = () => true; svc._capable = () => true; svc._tickResend({});
  assert.equal(w.rt.inbox.outboxGet(i.outboxIds[0]), null, 'nothing was recreated');
});

await t('R4-P1 revoke durability: a tombstone whose directory fsync fails makes `revoke` FAIL (exit 4, policy unchanged); the retry after the disk is fixed succeeds', async () => {
  const { _setDirSyncForTest } = await import('../lib/a2a-bridge-lib.mjs'); const w = await world(); const before = readFileSync(policyFileOf(w.project), 'utf-8');
  const old = _setDirSyncForTest(() => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); }); let r; try { r = w.cli('revoke', '--grant', w.grant().grantId, '--yes'); } finally { _setDirSyncForTest(old); }
  assert.equal(r.code, 4); assert.match(r.err, /NOTHING was changed/); assert.equal(readFileSync(policyFileOf(w.project), 'utf-8'), before, 'policy unchanged'); assert.equal(isRevoked(w.project, w.grant().grantId), true, 'the (undurable) marker only makes it MORE closed');
  r = w.cli('revoke', '--grant', w.grant().grantId, '--yes'); assert.equal(r.code, 0, r.err); assert.equal(w.grant().enabled, false);
});

await t('R4-P2 the last looks: a revoke marker written during the final registry check, or between the claim and the message, creates NO message', async () => {
  const { markRevoked } = await import('../lib/a2a-proactive-store.mjs'); let w = await world(); let id = idOf(await w.send({ text: 'x' }, 'tz1')); let spy = w.spy(); let calls = 0;
  await w.consumer({ canSendTo: { check: () => { if (++calls === 2) markRevoked(w.project, w.grant().grantId, new Date().toISOString()); return { ok: true, reason: null }; } } }).tick();
  assert.equal(readIntent(w.project, id).state, 'refused'); assert.equal(spy.n, 0); assert.equal(readGenesis(w.project, w.grant().grantId).kind, 'missing');
  w = await world(); id = idOf(await w.send({ text: 'x' }, 'tz2')); spy = w.spy(); const { claimGenesis } = await import('../lib/a2a-proactive-genesis.mjs');
  await w.consumer({ claim: (p, g, s, iso) => { const c = claimGenesis(p, g, s, iso); markRevoked(p, g.grantId, iso); return c; } }).tick();
  assert.equal(readIntent(w.project, id).state, 'refused'); assert.equal(spy.n, 0); assert.equal(w.threads().length, 0); assert.equal(readGenesis(w.project, w.grant().grantId).rec.state, 'dismissed');
});

await t('R4-P2 the claim read-back verifies the ADMITTED grant: a syntactically valid claim with a wrong grantHash creates no message', async () => {
  const w = await world(); const spy = w.spy(); const id = idOf(await w.send({ text: 'x' }, 'tg1')); const { claimGenesis, genesisFileOf } = await import('../lib/a2a-proactive-genesis.mjs');
  await w.consumer({ claim: (p, g, s, iso) => { const c = claimGenesis(p, g, s, iso); const f = genesisFileOf(p, g.grantId); writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf-8')), grantHash: 'ab'.repeat(32) })); return c; } }).tick();
  assert.equal(readIntent(w.project, id).heldReason, 'manual_reconcile:claim_unreadable'); assert.equal(spy.n, 0); assert.equal(w.threads().length, 0);
});

await t('R4-P2 a same-ID replacement (other peer, other route) never reports the previous delivery: retry and status key on the grant fingerprint', async () => {
  const w = await world(); const id = idOf(await w.send({ text: 'first' }, 'tf1')); await w.consumer().tick(); const i = readIntent(w.project, id); await pumpAll(w, i.outboxIds); const g = w.grant();
  w.writePolicy({ ...g, peer: OTHER, route: 'ee'.repeat(8), genesis: { topic: 'canary' } });
  const again = await w.send({ text: 'first', route: 'ee'.repeat(8) }, 'tf1'); assert.equal(again.ok, false, again.text); const st = await callStatus({ project: w.project, args: { send_id: id }, meta: meta('tf9') }); assert.equal(st.ok, false);
});

await t('R5-P1 a restored earlier `pending` outbox file never publishes a message the ledger / manifest already says is relay_accepted (held, not sent twice)', async () => {
  const { writeFileSync: wf } = await import('node:fs'); const w = await world(); const id = idOf(await w.send({ text: 'first' }, 'u1')); await w.consumer().tick(); const i = readIntent(w.project, id);
  const file = join(w.rt.inbox.dirs.outbox, `${i.outboxIds[0]}.json`); const earlier = readFileSync(file, 'utf-8'); let sends = 0; const counting = async () => { sends++; return relayOk(); };
  const pump = () => sendOutboxIds({ rt: w.rt, ids: i.outboxIds, helper: w.stub, identityFile: join(w.project, '.claude/agent/identity.json'), relays: ['ws://127.0.0.1:1'], send: counting, canSendTo: ALLOW, guard: () => ({ allow: true }), gate: null, log: () => {} });
  assert.equal((await pump())[0].relayAccepted, true); wf(file, earlier);   // the earlier pending file is restored (backup, replica)
  const r = await pump(); assert.equal(r[0].relayAccepted, false); assert.equal(sends, 1, 'no second relay submission');
});

await t('R5-P1 dismissal never strands records: heal does not recreate a record for a dismissed intent; a record heal already recreated is HELD by the dismissal', async () => {
  const { unlinkSync } = await import('node:fs'); let w = await world(); let id = idOf(await w.send({ text: 'x' }, 'u2')); const orig = w.rt.svc.createMessage.bind(w.rt.svc); let made;
  w.rt.svc.createMessage = (...a) => { made = orig(...a); unlinkSync(join(w.rt.inbox.dirs.outbox, `${made.outboxIds[0]}.json`)); throw Object.assign(new Error('died'), { crash: true }); };   // manifest + message exist, no outbox record
  await w.consumer().tick(); assert.equal(w.cli('resolve', '--send-id', id, '--dismiss', '--yes').code, 0); w.rt.svc.heal(); w.rt.svc.heal(); assert.equal(w.rt.inbox.outboxGet(made.outboxIds[0]), null, 'nothing recreated for a closed intent');
  w = await world(); id = idOf(await w.send({ text: 'x' }, 'u3')); const orig2 = w.rt.svc.createMessage.bind(w.rt.svc); let m2;
  w.rt.svc.createMessage = (...a) => { m2 = orig2(...a); unlinkSync(join(w.rt.inbox.dirs.outbox, `${m2.outboxIds[0]}.json`)); throw Object.assign(new Error('died'), { crash: true }); }; await w.consumer().tick();
  w.rt.svc.heal(); assert.equal(w.rt.inbox.outboxGet(m2.outboxIds[0]).state, 'creating', 'open intent: heal recreates it, uncommitted'); assert.equal(w.cli('resolve', '--send-id', id, '--dismiss', '--yes').code, 0);
  assert.equal(w.rt.inbox.outboxGet(m2.outboxIds[0]).state, 'held'); assert.equal(w.rt.inbox.outboxGet(m2.outboxIds[0]).lastError, 'dismissed_by_operator');
});

await t('R5-P1 renewal: ANY first message of ours that the manifest says is held (outbox record lost, no proactive provenance) blocks `allow --thread`', async () => {
  const { unlinkSync } = await import('node:fs'); const w = await world({ noAllow: true }); const m = w.rt.svc.createMessage({ topic: 'plain', participants: [SELF, PEER], to: [PEER], text: 'plain genesis' });
  w.rt.store.markRecipient(m.tid, m.mid, PEER, 'held'); unlinkSync(join(w.rt.inbox.dirs.outbox, `${m.outboxIds[0]}.json`));
  const r = w.cli('allow', '--peer', PEER, '--thread', m.tid.slice(0, 12), '--expires', '1h', '--yes'); assert.equal(r.code, 2); assert.match(r.err, /not delivered/);
});

await t('R5-P1 revoke --all on an UNREADABLE policy fails loudly (exit 4) yet writes a marker for every known grant, so restoring the policy revives nothing; a failing fsync (EPERM) of the marker or its directory is a failure, also on retry', async () => {
  const { _setStrictSyncForTest } = await import('../lib/a2a-proactive-store.mjs'); let w = await world(); const original = readFileSync(policyFileOf(w.project), 'utf-8'); const gid = w.grant().grantId; await w.send({ text: 'queued' }, 'u5');
  writeFileSync(policyFileOf(w.project), '{broken', { mode: 0o600 }); const r = w.cli('revoke', '--all', '--yes'); assert.equal(r.code, 4); assert.match(r.err, /UNREADABLE/); assert.equal(isRevoked(w.project, gid), true);
  writeFileSync(policyFileOf(w.project), original, { mode: 0o600 }); assert.equal((await w.send({ text: 'again' }, 'u6')).code, 3, 'the restored policy is closed'); await w.consumer().tick(); assert.equal(readIntent(w.project, listIntents(w.project)[0].sendId).reason, 'policy_changed');
  w = await world(); const fail = () => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); }; const old = _setStrictSyncForTest(fail);
  try { assert.equal(w.cli('revoke', '--grant', w.grant().grantId, '--yes').code, 4); assert.equal(w.cli('revoke', '--grant', w.grant().grantId, '--yes').code, 4, 'the existing-marker retry syncs too and fails too'); } finally { _setStrictSyncForTest(old); }
  assert.equal(w.cli('revoke', '--grant', w.grant().grantId, '--yes').code, 0);
});

await t('R5-P2 dismissal cannot lie about a message that is already `sending` / `sent`; a `pending` one is held by compare-and-set', async () => {
  const w = await world(); const id = idOf(await w.send({ text: 'x' }, 'u7')); await w.consumer().tick(); const i = readIntent(w.project, id); const oid = i.outboxIds[0];
  w.rt.inbox.outboxUpdate(oid, (o) => { o.state = 'sending'; return o; }); const r = w.cli('resolve', '--send-id', id, '--dismiss', '--yes'); assert.equal(r.code, 2); assert.match(r.err, /sending/); assert.equal(readIntent(w.project, id).state, 'materialized');
  w.rt.inbox.outboxUpdate(oid, (o) => { o.state = 'pending'; return o; }); assert.equal(w.cli('resolve', '--send-id', id, '--dismiss', '--yes').code, 0); assert.equal(w.rt.inbox.outboxGet(oid).state, 'held');
});

await t('R5-P2 follow-ups: a dismissed predecessor is never a causal parent, and a revoke during the final registry check stops a follow-up too', async () => {
  const w = await world(); const id = idOf(await w.send({ text: 'g' }, 'u8')); await w.consumer().tick(); await pumpAll(w, readIntent(w.project, id).outboxIds);
  w.rt.svc.commitHeld = () => { throw new Error('boom'); }; const id2 = idOf(await w.send({ text: 'second' }, 'u9')); await w.consumer().tick().catch(() => {}); delete w.rt.svc.commitHeld;
  assert.equal(w.cli('resolve', '--send-id', id2, '--dismiss', '--yes').code, 0); const id3 = idOf(await w.send({ text: 'third' }, 'u10')); const spy = w.spy(); await w.consumer().tick();
  assert.equal(readIntent(w.project, id3).reason, 'predecessor_dismissed'); assert.equal(spy.n, 0);
  const { markRevoked } = await import('../lib/a2a-proactive-store.mjs'); const w2 = await world(); const g1 = idOf(await w2.send({ text: 'g' }, 'u11')); await w2.consumer().tick(); await pumpAll(w2, readIntent(w2.project, g1).outboxIds);
  const f = idOf(await w2.send({ text: 'follow' }, 'u12')); const spy2 = w2.spy(); let calls = 0;
  await w2.consumer({ canSendTo: { check: () => { if (++calls === 2) markRevoked(w2.project, w2.grant().grantId, new Date().toISOString()); return { ok: true, reason: null }; } } }).tick();
  assert.equal(readIntent(w2.project, f).state, 'refused'); assert.equal(spy2.n, 0);
});

await t('R5-P2 grant mixing: a hashless (legacy) intent matches NO grant; the fingerprint covers the thread of an ordinary grant and the route', async () => {
  const { grantFingerprint } = await import('../lib/a2a-proactive.mjs'); const w = await world(); const id = idOf(await w.send({ text: 'x' }, 'u13')); const i = readIntent(w.project, id); const { grantHash, ...legacy } = i;
  writeFileSync(intentFileOf(w.project, id), JSON.stringify(legacy)); await w.consumer().tick(); assert.equal(readIntent(w.project, id).reason, 'policy_changed'); assert.equal(w.threads().length, 0);
  const again = await w.send({ text: 'x' }, 'u13'); assert.equal(again.ok, false, 'a retry never reports a hashless intent'); assert.equal(listIntents(w.project).length, 1);
  const w3 = await world(); const id3 = idOf(await w3.send({ text: 'm' }, 'u14')); await w3.consumer().tick(); const i3 = readIntent(w3.project, id3); const ob3 = () => w3.rt.inbox.outboxGet(i3.outboxIds[0]); assert.equal(publishCheck(w3.project, ob3()).ok, true);
  const { grantHash: _h, ...lg } = i3; writeFileSync(intentFileOf(w3.project, id3), JSON.stringify(lg)); assert.equal(publishCheck(w3.project, ob3()).reason, 'proactive_policy_changed', 'the gate: a hashless materialized intent matches nothing');
  const g = { ...w.grant(), genesis: undefined, tid: 'ab'.repeat(32) }; assert.notEqual(grantFingerprint(g), grantFingerprint({ ...g, tid: 'cd'.repeat(32) })); assert.notEqual(grantFingerprint(g), grantFingerprint({ ...g, route: 'ee'.repeat(8) }));
});

await t('the claim is exactly-once ACROSS PROCESSES: eight racing claimants, one winner, one record', async () => {
  const w = await world(); const gid = w.grant().grantId; mkdirSync(join(w.project, '.claude/agent/a2a/proactive'), { recursive: true });
  const run = (n) => new Promise((res) => { const c = spawn(process.execPath, [join(REPO, 'test/a2a-proactive-genesis.test.mjs'), '--child', w.project, gid, PEER, String(n)], { env: { ...process.env, ...w.env }, stdio: ['ignore', 'pipe', 'inherit'] }); let o = ''; c.stdout.on('data', (d) => { o += d; }); c.on('close', () => res(o.trim())); });
  const res = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(run)); assert.equal(res.filter((x) => x === 'won').length, 1, res.join()); assert.equal(res.filter((x) => x === 'lost').length, 7);
  assert.equal(readGenesis(w.project, gid).kind, 'ok'); assert.equal(readGenesis(w.project, gid).rec.state, 'claimed');
});

await t('crash / error DURING materialization: the intent is held for the operator, the claim stays, no second createMessage ever, a new call is refused; --adopt binds the existing thread, --dismiss spends the grant', async () => {
  let w = await world(); let spy = w.spy(); const id = idOf(await w.send({ text: 'crash me' }, 'tc'));
  const orig = w.rt.svc.createMessage; w.rt.svc.createMessage = (...a) => { orig(...a); throw Object.assign(new Error('process died after the message was persisted'), { crash: true }); };   // the message exists, the worker did not see the end
  await w.consumer().tick(); let i = readIntent(w.project, id); assert.equal(i.state, 'materializing'); assert.match(i.heldReason, /manual_reconcile/); assert.equal(readGenesis(w.project, w.grant().grantId).rec.state, 'claimed'); assert.equal(spy.n, 1);
  assert.equal(await w.consumer().tick(), 0); assert.equal(await w.consumer({ now: () => Date.now() + 99999 }).tick(), 0); assert.equal(spy.n, 1, 'never retried');
  const again = await w.send({ text: 'second try' }, 'td'); assert.equal(again.ok, false); assert.equal(listIntents(w.project).length, 1); assert.equal(w.threads().length, 1, 'the (healed) message is the only thread');
  assert.equal((await w.send({ text: 'crash me' }, 'tc')).ok, true, 'the retry of the very call that created it still answers (its stage)');
  assert.ok(proactiveHealth(w.project).degraded.some((d) => d.code === 'proactive_intent_manual_reconcile'));
  const tid = w.threads()[0]; const ob = w.rt.inbox.outboxGet(outboxIdFor(tid, PEER)); assert.equal(publishCheck(w.project, ob).reason, 'proactive_unreconciled', 'the pump holds the unreconciled message');
  let r = w.cli('resolve', '--send-id', id, '--adopt', 'a'.repeat(64), '--yes'); assert.equal(r.code, 2, 'not a message of this thread');
  r = w.cli('resolve', '--send-id', id, '--adopt', tid, '--yes'); assert.equal(r.code, 0, r.err);
  i = readIntent(w.project, id); assert.equal(i.state, 'materialized'); assert.equal(i.tid, tid); assert.equal(readGenesis(w.project, w.grant().grantId).rec.tid, tid); assert.equal(effectiveGrant(w.project, w.grant()).mode, 'spent', 'adopted but not yet relay-confirmed: no follow-up');
  assert.equal(publishCheck(w.project, w.rt.inbox.outboxGet(outboxIdFor(tid, PEER))).ok, true, 'adopted: the publish check passes behind the live grant');
  assert.equal(readAudit(w.project).find((e) => e.ev === 'resolve').tid, tid);
  w = await world(); spy = w.spy(); const id2 = idOf(await w.send({ text: 'crash me too' }, 'te')); w.rt.svc.createMessage = () => { spy.n++; throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); };
  await w.consumer().tick(); assert.equal(readIntent(w.project, id2).state, 'materializing'); assert.equal(w.threads().length, 0);
  r = w.cli('resolve', '--send-id', id2, '--dismiss', '--yes'); assert.equal(r.code, 0, r.err); assert.equal(readIntent(w.project, id2).state, 'refused'); assert.equal(readGenesis(w.project, w.grant().grantId).rec.state, 'dismissed');
  const after = await w.send({ text: 'after dismiss' }, 'tf'); assert.equal(after.ok, false, 'a dismissed one-shot is SPENT: revoke and allow anew'); assert.equal(spy.n, 1); assert.equal(w.threads().length, 0);
});

await t('revoked / expired / wrong session / wrong route / peer without chat / binding held / intent older than the revoke: NO send and NO thread', async () => {
  let w = await world(); await w.send({ text: 'x' }); assert.equal(w.cli('revoke', '--grant', w.grant().grantId, '--yes').code, 0);
  let spy = w.spy(); await w.consumer().tick(); assert.equal(readIntent(w.project, listIntents(w.project)[0].sendId).reason, 'policy_changed'); assert.equal(w.threads().length, 0); assert.equal(spy.n, 0); assert.equal(readGenesis(w.project, w.grant().grantId).kind, 'missing');
  assert.equal((await w.send({ text: 'y' }, 'tr')).code, 3, 'a revoked route is closed');
  w = await world(); await w.send({ text: 'x' }); const f = JSON.parse(readFileSync(policyFileOf(w.project), 'utf-8')); f.grants[0].expiresAt = new Date(Date.now() - 1000).toISOString(); writeFileSync(policyFileOf(w.project), JSON.stringify(f), { mode: 0o600 });
  spy = w.spy(); await w.consumer().tick(); assert.equal(w.threads().length, 0); assert.equal(spy.n, 0); assert.equal((await w.send({ text: 'y' }, 'tx')).code, 3);
  w = await world(); spy = w.spy(); let r = await callSend({ project: w.project, args: { text: 'x' }, meta: meta('t1', 'another-desktop-thread'), stateDir: w.stateDir, waitMs: 0 }); assert.equal(r.error, GENERIC); assert.equal(listIntents(w.project).length, 0);
  r = await w.send({ text: 'x', route: 'ab'.repeat(8) }, 't2'); assert.equal(r.ok, false); assert.match(r.error, /no such route/); assert.equal(listIntents(w.project).length, 0);
  w = await world({ authorize: [], noAllow: true }); const t0 = Date.now(); w.writePolicy({ ...w.policy({ tid: null, genesis: { topic: 'canary' } }), expiresAt: new Date(t0 + 3600000).toISOString() });   // the registry does not know the peer
  assert.equal((await w.send({ text: 'x' })).ok, true); spy = w.spy(); await w.consumer({ canSendTo: null }).tick(); assert.equal(readIntent(w.project, listIntents(w.project)[0].sendId).state, 'held', 'the REAL registry: peer not authorized with chat'); assert.equal(w.threads().length, 0); assert.equal(spy.n, 0);
  w = await world(); await w.send({ text: 'x' }); spy = w.spy(); await w.consumer({ canSendTo: { check: () => ({ ok: false, reason: 'recipient_not_authorized' }) } }).tick(); assert.equal(readIntent(w.project, listIntents(w.project)[0].sendId).state, 'held'); assert.equal(w.threads().length, 0); assert.equal(spy.n, 0);
  w = await world(); await w.send({ text: 'x' }); spy = w.spy(); await w.consumer({ gate: () => ({ ok: false, reason: 'binding_revoked' }) }).tick(); assert.equal(readIntent(w.project, listIntents(w.project)[0].sendId).state, 'held'); assert.equal(w.threads().length, 0); assert.equal(spy.n, 0);
  w = await world(); await w.send({ text: 'x' }); spy = w.spy(); await w.consumer({ guard: async () => ({ allow: false, reason: 'content_guard_quarantine' }) }).tick(); assert.equal(w.threads().length, 0); assert.equal(spy.n, 0);
  assert.equal((await w.send({ text: 'y' }, 'tg')).ok, true, 'held BEFORE the claim: the one-shot is not spent, the model may send a new first message');
});

await t('a peer WITHOUT the chat capability is refused at `allow`; the unattended window is refused (CLI), invalid in the file and so closes the route; create-thread never interplays with 6c', async () => {
  const w = await world({ authorize: [], noAllow: true }); const r = w.cli('allow', '--peer', PEER, '--new-thread', '--expires', '1h', '--yes'); assert.equal(r.code, 2); assert.match(r.err, /chat/);
  const w2 = await world(); const u = w2.cli('unattended-on', '--expires', '1h', '--workspace', join(w2.base, 'ws'), '--yes'); assert.equal(u.code, 2); assert.match(u.err, /never has an unattended window/);
  const f = JSON.parse(readFileSync(policyFileOf(w2.project), 'utf-8')); f.grants[0].unattended = { createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString(), limits: { maxChars: 1000, perHour: 3, perDay: 8, maxUnanswered: 1 }, logText: false };
  assert.ok(grantProblems(f.grants[0]).some((p) => /unattended/.test(p))); writeFileSync(policyFileOf(w2.project), JSON.stringify(f), { mode: 0o600 });
  assert.equal(readPolicyFile(w2.project).kind, 'corrupt'); assert.equal((await w2.send({ text: 'x' })).error, GENERIC); assert.equal(listIntents(w2.project).length, 0);
});

await t('caller-supplied peer / topic / tid / thread / reply_to are REFUSED on the create-thread call and nothing is written; the topic comes from the grant', async () => {
  const w = await world();
  for (const extra of [{ peer: OTHER }, { topic: 'my own' }, { tid: 'ab'.repeat(32) }, { thread: 'x' }, { to: OTHER }, { reply_to: 'ab'.repeat(8) }]) { const r = await w.send({ text: 'x', ...extra }, `tz${++seq}`); assert.equal(r.ok, false, JSON.stringify(extra)); assert.equal(r.code, 2); }
  assert.equal(listIntents(w.project).length, 0); assert.ok(readAudit(w.project).filter((e) => e.reason === 'genesis_args').length >= 6, 'refusals are audited');
  assert.equal((await w.send({ text: 'ok', route: w.grant().route }, 'tok')).ok, true); await w.consumer().tick(); assert.equal(w.rt.store.getThread(w.threads()[0]).topic, 'canary');
});

await t('after genesis the grant is an ordinary single-thread grant: reply_to works, limits hold, status and show carry the TID, the second call is NOT a create', async () => {
  const w = await world({ allow: ['--topic', 'canary', '--expires', '1h', '--per-hour', '2', '--min-interval-sec', '0', '--max-unanswered', '2'] }); const spy = w.spy();
  await w.send({ text: 'first' }, 't1'); await w.consumer().tick(); const tid = w.threads()[0];
  const shown = w.cli('show', '--json'); const v = JSON.parse(shown.out[0]).grants[0]; assert.match(v.thread, new RegExp(`^${tid}`)); assert.equal(v.genesis.state, 'bound'); assert.equal(v.genesis.tid, tid);
  assert.match(w.cli('show').out.join('\n'), new RegExp(tid)); assert.match(w.cli('status').out.join('\n'), new RegExp(`tid ${tid}`)); assert.equal(JSON.parse(w.cli('status', '--json').out[0]).intents[0].tid, tid);
  const early = await w.send({ text: 'too early' }, 't1b'); assert.equal(early.ok, false, 'no follow-up before the genesis message is relay-confirmed'); assert.match(early.error, /already used or its thread/);
  const gi = listIntents(w.project).find((i) => i.genesis); await sendOutboxIds({ rt: w.rt, ids: gi.outboxIds, helper: w.stub, identityFile: join(w.project, '.claude/agent/identity.json'), relays: ['ws://127.0.0.1:1'], send: relayOk, canSendTo: ALLOW, guard: () => ({ allow: true }), gate: null, log: () => {} });
  const second = await w.send({ text: 'second', reply_to: tid.slice(0, 12) }, 't2'); assert.equal(second.ok, true, second.error); assert.equal(JSON.parse(second.text).tid, tid.slice(0, 8));
  const bad = await w.send({ text: 'third', reply_to: 'ab'.repeat(8) }, 't3'); assert.equal(bad.ok, false); assert.match(bad.error, /reply_to/);
  await w.consumer().tick(); const i2 = listIntents(w.project).find((i) => !i.genesis && i.state === 'materialized'); assert.ok(i2); assert.equal(i2.tid, tid); assert.equal(i2.re, tid); assert.equal(spy.n, 2);
  assert.equal(w.rt.store.listThreads().length, 1, 'still ONE thread'); assert.deepEqual(w.rt.store.getThread(tid).participants.slice().sort(), [SELF, PEER].sort());
  const a3 = await w.send({ text: 'third' }, 't4'); assert.equal(a3.ok, false); assert.match(a3.error, /rate limit/, 'perHour=2 counts the genesis message too');
  assert.ok(readAudit(w.project).some((e) => e.ev === 'genesis' && e.tid === tid)); assert.ok(proactiveHealth(w.project).notes.some((n) => n.code === 'proactive_grant'));
  const wp = w.cli('revoke', '--grant', w.grant().grantId, '--yes'); assert.equal(wp.code, 0); await w.consumer().tick(); assert.equal(publishCheck(w.project, w.rt.inbox.outboxGet(outboxIdFor(listIntents(w.project).find((i) => i.state === 'materialized' && !i.genesis).mid, PEER))).ok, false, 'a revoked bound grant holds publication');
});

await t('the worker never gains write access to the POLICY file: genesis, claim, bind and every worker path leave it byte-identical', async () => {
  const w = await world(); const before = readFileSync(policyFileOf(w.project), 'utf-8'); await w.send({ text: 'x' }); await w.consumer().tick(); await w.send({ text: 'y' }, 'tn'); await w.consumer().tick();
  assert.equal(readFileSync(policyFileOf(w.project), 'utf-8'), before); const src = readFileSync(join(REPO, 'lib/a2a-proactive-worker.mjs'), 'utf-8') + readFileSync(join(REPO, 'lib/a2a-proactive-genesis.mjs'), 'utf-8');
  assert.ok(!/policyFileOf|writeFile|a2a-proactive-cli/.test(src.replace(/\/\/.*$/gm, '')), 'neither module can name the policy file writer');
});

await t('schema and validator: the new-thread grant shape is strict (null tid, topic only, <= 2h, no unattended, no unknown keys); the JSON schema lists the same keys; the CLI refusals', async () => {
  const w = await world(); const g = w.grant(); assert.deepEqual(grantProblems(g), []); assert.ok(GRANT_KEYS.includes('genesis'));
  const sch = JSON.parse(readFileSync(join(REPO, 'schemas/a2a-proactive-policy.schema.json'), 'utf-8')); assert.deepEqual(Object.keys(sch.$defs.grant.properties).sort(), GRANT_KEYS.slice().sort());
  assert.deepEqual(sch.$defs.grant.properties.genesis.properties && Object.keys(sch.$defs.grant.properties.genesis.properties), ['topic']); assert.deepEqual(sch.$defs.grant.properties.tid.type, ['string', 'null']);
  JSON.parse(readFileSync(join(REPO, 'schemas/a2a-proactive-intent.schema.json'), 'utf-8'));
  const sv = (sc, v, root = sch) => { const r = sc.$ref ? root.$defs[sc.$ref.split('/').pop()] : sc; const ty = [].concat(r.type || []); const tn = v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v;
    if (ty.length && !ty.includes(tn) && !(tn === 'integer' && ty.includes('number'))) return false; if (r.const !== undefined && v !== r.const) return false; if (r.enum && !r.enum.includes(v)) return false;
    if (typeof v === 'string' && r.pattern && !new RegExp(r.pattern).test(v)) return false; if (typeof v === 'number' && ((r.minimum !== undefined && v < r.minimum) || (r.maximum !== undefined && v > r.maximum))) return false;
    if (r.oneOf && r.oneOf.filter((b) => sv(b, v, root)).length !== 1) return false; if (r.allOf && !r.allOf.every((b) => sv(b, v, root))) return false; if (r.not && sv(r.not, v, root)) return false;
    if (tn === 'object') { for (const k of r.required || []) if (!(k in v)) return false; for (const k of Object.keys(v)) { if (r.properties && r.properties[k]) { if (!sv(r.properties[k], v[k], root)) return false; } else if (r.additionalProperties === false) return false; } }
    if (tn === 'array') return v.every((x) => sv(r.items || {}, x, root)); return true; };
  const pf = (grant) => ({ v: 2, grants: [grant] }); assert.equal(sv(sch, pf(g)), true, 'the CLI-made new-thread grant validates against the JSON schema'); assert.equal(sv(sch, pf({ ...(({ genesis: _g, ...r }) => r)(g), tid: 'ab'.repeat(32) })), true);
  for (const badg of [{ ...g, tid: 'ab'.repeat(32) }, { ...(({ genesis: _g, ...r }) => r)(g) }, { ...g, unattended: { createdAt: g.createdAt, expiresAt: g.expiresAt, limits: { maxChars: 1, perHour: 1, perDay: 1, maxUnanswered: 1 }, logText: false } }, { ...g, genesis: { topic: 'x', extra: 1 } }, { ...g, genesis: {} }, { ...g, genesis: { topic: ' lead' } }, { ...g, tid: 5 }, { ...g, extra: 1 }]) { assert.equal(sv(sch, pf(badg)), false, JSON.stringify(badg.genesis)); assert.ok(grantProblems(badg).length > 0); }

  const bad = (over, why) => assert.ok(grantProblems({ ...g, ...over }).length > 0, why);
  bad({ genesis: { topic: 'x', extra: 1 } }, 'unknown genesis key'); bad({ genesis: {} }, 'no topic'); bad({ genesis: { topic: '' } }, 'empty topic'); bad({ genesis: { topic: ' lead' } }, 'leading space'); bad({ genesis: { topic: 'a\nb' } }, 'control char'); bad({ genesis: { topic: 'x'.repeat(65) } }, 'long topic'); bad({ genesis: 'canary' }, 'not an object');
  bad({ tid: 'ab'.repeat(32) }, 'genesis with a tid'); bad({ expiresAt: new Date(Date.parse(g.createdAt) + MAX_GENESIS_EXPIRY_MS + 5000).toISOString() }, '2h ceiling'); bad({ unattended: { createdAt: g.createdAt, expiresAt: g.expiresAt, limits: { maxChars: 1, perHour: 1, perDay: 1, maxUnanswered: 1 }, logText: false } }, 'unattended');
  const { genesis, ...plain } = g; assert.ok(grantProblems(plain).length > 0, 'a null tid without genesis is invalid'); assert.ok(policyProblems({ v: 2, grants: [g], extra: 1 }).length);
  const E = (...a) => w.cli('allow', '--peer', PEER, ...a);
  assert.equal(w.cli('revoke', '--grant', g.grantId, '--yes').code, 0);
  assert.match(E('--new-thread', '--expires', '1h').err, /--yes/); assert.match(E('--new-thread', '--yes').err, /--expires is mandatory/); assert.match(E('--new-thread', '--expires', '3h', '--yes').err, /at most 2h/);
  assert.match(E('--new-thread', '--thread', 'abcd', '--expires', '1h', '--yes').err, /exclusive/); assert.match(E('--thread', 'abcd', '--topic', 't', '--expires', '1h', '--yes').err, /--topic belongs/); assert.match(E('--new-thread', '--topic', 'bad\ttopic', '--expires', '1h', '--yes').err, /--topic/);
  const ok = E('--new-thread', '--expires', '90m', '--label', 'odin', '--yes'); assert.equal(ok.code, 0, ok.err); assert.equal(w.grant().genesis.topic, 'odin', 'the topic defaults to the label'); assert.equal(w.grant().tid, null);
  assert.match(E('--new-thread', '--expires', '1h', '--yes').err, /live grant already exists/);
});

await t('key-free and network-free, as BEHAVIOUR: a real `--surface send` server process serves the FIRST (create-thread) call without touching the identity file, a socket or a child process', async () => {
  const w = await world(); const { unlinkSync } = await import('node:fs'); unlinkSync(join(w.project, '.claude/agent/identity.json')); const logf = join(w.base, 'spy.log'); writeFileSync(logf, '');
  const child = spawn(process.execPath, ['--require', join(REPO, 'test/lib/runtime-spy.cjs'), join(REPO, 'lib/a2a-mcp.mjs'), '--project', w.project, '--surface', 'send'],
    { env: { ...process.env, ...w.env, A2A_SPY_LOG: logf, A2A_DESKTOP_STATE_DIR: w.stateDir, A2A_PROACTIVE_WAIT_MS: '0' }, stdio: ['pipe', 'pipe', 'inherit'] });
  let out = ''; child.stdout.on('data', (d) => { out += d; }); const rpc = (id, method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  rpc(1, 'initialize', {}); rpc(2, 'tools/call', { name: 'a2a_send', arguments: { text: 'first message of the thread' }, _meta: meta('turn-spy') }); child.stdin.end(); await new Promise((res) => child.on('close', res));
  const byId = Object.fromEntries(out.trim().split('\n').map((l) => JSON.parse(l)).map((l) => [l.id, l])); assert.equal(byId[2].result.isError, false, JSON.stringify(byId[2])); assert.equal(listIntents(w.project).length, 1); assert.equal(w.threads().length, 0, 'the MCP process created no thread');
  const spy = readFileSync(logf, 'utf-8'); assert.ok(spy.includes('a2a-wake.json')); assert.ok(!/identity\.json|signing|private[-_.]?key/i.test(spy), `no identity or key file was touched:\n${spy}`); assert.ok(!/^net /m.test(spy), 'no socket');
  const offenders = spy.split('\n').filter((x) => x.startsWith('spawn ')).filter((l) => { let e = null; try { e = JSON.parse(l.slice(6)); } catch { /* offender */ } return !(e && ((process.platform === 'darwin' && e.cmd === 'sysctl') || (process.platform === 'win32' && /powershell\.exe$/i.test(e.cmd)))); });
  assert.deepEqual(offenders, [], 'no child process');
});

await t('doctor and user-mcp-check still pass with a new-thread grant, before and after the thread exists; the doctor names the state', async () => {
  const w = await world(); const doctor = () => { const r = spawnSync(process.execPath, [join(REPO, 'lib/a2a-doctor.mjs'), '--project', w.project, '--json'], { encoding: 'utf-8', env: process.env }); return JSON.parse(r.stdout); };
  let d = doctor(); const codes = (x) => JSON.stringify(x); assert.ok(!/proactive_policy_invalid|proactive_intent_unreadable/.test(codes(d)), codes(d).slice(0, 600)); assert.match(codes(d), /not yet created/);
  await w.send({ text: 'x' }); await w.consumer().tick(); d = doctor(); assert.match(codes(d), new RegExp(`bound tid ${w.threads()[0].slice(0, 8)}`)); assert.ok(!/proactive_policy_invalid|proactive_intent_unreadable|manual_reconcile/.test(codes(d)));
  const ws = join(w.base, 'desk ws'); mkdirSync(join(ws, '.git'), { recursive: true });
  const base = ['mcp-config', '--project', w.project, '--workspace', ws, '--state-dir', w.stateDir, '--server-name', 'a2a_proto_ab12cd34'];
  const mcp = (...a) => spawnSync(process.execPath, [join(REPO, 'lib/a2a-desktop-cli.mjs'), ...a], { encoding: 'utf-8', env: { ...process.env, ...w.env, CODEX_HOME: join(w.base, 'codex-home') } });
  assert.equal(mcp(...base, '--with-send', '--write').status, 0); assert.equal(mcp('user-mcp-check', '--project', w.project, '--workspace', ws).status, 0);
  let r = mcp(...base, '--send-only', '--unattended', '--write'); assert.notEqual(r.status, 0, 'no unattended table for a new-thread grant'); assert.deepEqual(unattendedEntryFindings(w.project), []);
});

if (failed) { console.log(`\n${failed} FAILED`); process.exit(1); } console.log('\nall passed');
