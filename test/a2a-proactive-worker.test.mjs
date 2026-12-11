// a2a-proactive-worker.test.mjs — the WORKER side of the proactive send (lib/a2a-proactive-worker.mjs): intent -> signed thread message through the real thread service, then the real
// outbox pump with a fake relay. Hermetic: temp project, stub signing key, injected guard / recipient check / binding gate, no network.   node test/a2a-proactive-worker.test.mjs
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { tmpRoot, cleanup } from './lib/proactive-fixture.mjs';
const TMP = tmpRoot(); process.env.XDG_STATE_HOME = join(TMP, 'xdg'); process.env.A2A_PROACTIVE_WAIT_MS = '0';
const { proactiveWorld, meta, SELF, PEER, SELF_PRIV } = await import('./lib/proactive-fixture.mjs');
const { callSend } = await import('../lib/a2a-mcp-send.mjs');
const { ProactiveSendConsumer, secretInText, driveProactive } = await import('../lib/a2a-proactive-worker.mjs');
const { listIntents, readIntent, writeIntent, deliveryStage, sha } = await import('../lib/a2a-proactive.mjs');
const { sendOutboxIds } = await import('../lib/a2a-thread-runtime.mjs');

process.on('exit', () => cleanup(TMP));
let failed = 0; let seq = 0;
async function t(name, fn) { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n    ${String(e.stack || e).split('\n').slice(0, 6).join('\n    ')}`); } }
const ALLOW = { check: () => ({ ok: true, reason: null }) }; const okGuard = async () => ({ allow: true });
const world = async (pol) => { const w = await proactiveWorld(join(TMP, `w${++seq}`)); w.writePolicy(w.policy(pol)); Object.assign(process.env, w.env); w.logs = []; w.kicks = 0; return w; };
const consumer = (w, o = {}) => new ProactiveSendConsumer({ project: w.project, hooksDir: join(w.project, '.claude/hooks'), rt: w.rt, kick: () => { w.kicks++; }, log: (m) => w.logs.push(m), guard: okGuard, canSendTo: ALLOW, ...o });
const submit = async (w, text, turn = `turn-${++seq}`, extra = {}) => { const r = await callSend({ project: w.project, args: { text, ...extra }, meta: meta(turn), stateDir: w.stateDir, waitMs: 0 }); assert.equal(r.ok, true, r.error); return JSON.parse(r.text).send_id; };
const ownMsgs = (w) => w.rt.store.listMessages(w.tid).map((r) => r.msg).filter((m) => m.author === SELF);
const pump = (w, send) => { const i = listIntents(w.project).find((x) => x.mid); return sendOutboxIds({ rt: w.rt, ids: i.outboxIds, helper: w.stub, identityFile: join(w.project, '.claude/agent/identity.json'), relays: ['ws://127.0.0.1:1'], send, canSendTo: ALLOW, guard: () => ({ allow: true }), gate: null, log: () => {} }); };
const relayOk = async () => ({ ok: true, eventId: 'e'.repeat(64), relay: 'ws://x', evidence: 'ok', attempts: [] });
const relayUnknown = async () => ({ ok: false, outcome: 'unknown', error: 'no_relay_confirmed', attempts: [{ eventId: 'f'.repeat(64), relay: 'ws://x', ts: 1, outcome: 'unknown' }] });

await t('intent becomes ONE signed thread message to the policy peer (re = latest or requested), then the pump relays it: stages read from the ledger', async () => {
  const w = await world(); const gen = ownMsgs(w)[0].mid; const id = await submit(w, 'hello peer', 't1', { reply_to: gen.slice(0, 12) });
  const c = consumer(w, { canSendTo: null }); assert.equal(await c.tick(), 1);   // default recipient check: the real registry
  const i = readIntent(w.project, id); assert.equal(i.state, 'materialized'); assert.equal(w.kicks, 1);
  const m = ownMsgs(w).find((x) => x.mid === i.mid); assert.equal(m.text, 'hello peer'); assert.equal(m.tid, w.tid); assert.deepEqual(m.to, [PEER]); assert.equal(m.re, gen);
  assert.equal(deliveryStage(w.project, i).stage, 'materialized');
  const r = await pump(w, relayOk); assert.equal(r[0].relayAccepted, true); assert.equal(deliveryStage(w.project, i).stage, 'relay_accepted');
  assert.equal(await c.tick(), 0); assert.equal(ownMsgs(w).length, 2, 'ticking again creates nothing');
});

await t('policy revoked / replaced / expired between intent and materialization: refused policy_changed, NOTHING signed', async () => {
  for (const mutate of [(w) => w.writePolicy(w.policy({ enabled: false })), (w) => w.writePolicy(w.policy({ policyId: 'cd'.repeat(8) })), (w) => w.writePolicy(w.policy({ expiresAt: new Date(Date.now() - 1000).toISOString() })), (w) => writeFileSync(join(w.project, '.claude/agent/a2a-proactive.json'), '{bad'), (w) => w.writePolicy(w.policy({ peer: 'ee'.repeat(32) }))]) {
    const w = await world(); const id = await submit(w, 'x'); mutate(w); await consumer(w).tick();
    const i = readIntent(w.project, id); assert.equal(i.state, 'refused'); assert.equal(i.reason, 'policy_changed'); assert.equal(ownMsgs(w).length, 1);
  }
});

await t('content guard: quarantine = held (terminal, never created); guard unavailable = kept and retried later; both leave no message', async () => {
  const w = await world(); const id = await submit(w, 'blocked');
  await consumer(w, { guard: async () => ({ allow: false, reason: 'content_guard_quarantine' }) }).tick(); let i = readIntent(w.project, id); assert.equal(i.state, 'held'); assert.equal(i.reason, 'content_guard_quarantine'); assert.equal(ownMsgs(w).length, 1);
  const w2 = await world(); const id2 = await submit(w2, 'later'); let clock = Date.now(); const c = consumer(w2, { now: () => clock, guard: async () => ({ allow: false, unavailable: true, reason: 'guard_unavailable' }) });
  await c.tick(); i = readIntent(w2.project, id2); assert.equal(i.state, 'intent'); assert.equal(i.heldReason, 'guard_unavailable'); assert.equal(deliveryStage(w2.project, i).reason, 'guard_unavailable'); assert.equal(ownMsgs(w2).length, 1);
  assert.equal(await c.tick(), 0, 'not retried before retryAt'); const c2 = consumer(w2, { now: () => clock + 31000 }); assert.equal(await c2.tick(), 1);
  assert.equal(readIntent(w2.project, id2).state, 'materialized'); assert.equal(ownMsgs(w2).length, 2);
});

await t('private-key text screen: hex key, a key that derives our public key, nsec, PEM are refused (secret_material) and the text never reaches the log', async () => {
  assert.equal(secretInText('nothing here', { privHex: SELF_PRIV, selfHex: SELF }), false);
  for (const text of [`my key ${SELF_PRIV} ok`, `KEY ${SELF_PRIV.toUpperCase()}`, 'nsec1' + 'q'.repeat(58), '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----']) {
    const w = await world(); const id = await submit(w, text); await consumer(w).tick();
    const i = readIntent(w.project, id); assert.equal(i.state, 'refused'); assert.equal(i.reason, 'secret_material'); assert.equal(ownMsgs(w).length, 1);
    assert.ok(!w.logs.join('\n').includes(text.slice(0, 12)), 'no text in the log');
  }
  assert.equal(secretInText('a public id ' + SELF + ' is fine? no: it is not a private scalar for itself', { selfHex: SELF }), false);
});

await t('crash adoption: a message that exists after the materializing stamp is ADOPTED (no second mid); when none exists it is created once', async () => {
  const w = await world(); const id = await submit(w, 'adopt me'); const i = readIntent(w.project, id);
  writeIntent(w.project, { ...i, state: 'materializing', materializeAt: Date.now() - 1 });
  const made = await w.rt.svc.createMessage({ tid: w.tid, to: [PEER], text: 'adopt me', kind: 'a2a.message', receipts: true });   // the crashed worker got this far
  assert.equal(await consumer(w).tick(), 1); const d = readIntent(w.project, id); assert.equal(d.state, 'materialized'); assert.equal(d.mid, made.mid); assert.equal(d.adopted, true); assert.equal(ownMsgs(w).length, 2, 'no second message');
  const w2 = await world(); const id2 = await submit(w2, 'create me'); writeIntent(w2.project, { ...readIntent(w2.project, id2), state: 'materializing', materializeAt: Date.now() - 1 });
  await consumer(w2).tick(); assert.equal(readIntent(w2.project, id2).state, 'materialized'); assert.equal(ownMsgs(w2).length, 2);
  const w3 = await world(); const a = await submit(w3, 'same text'); const b = await submit(w3, 'same text');   // two intents with identical text never share one message
  await consumer(w3).tick(); assert.notEqual(readIntent(w3.project, a).mid, readIntent(w3.project, b).mid); assert.equal(ownMsgs(w3).length, 3);
});

await t('relay outcome unknown: the SAME signed message is retried by the pump; the consumer NEVER creates a second one', async () => {
  const w = await world(); await submit(w, 'only once'); const c = consumer(w); await c.tick(); let creates = 0; const orig = w.rt.svc.createMessage.bind(w.rt.svc); w.rt.svc.createMessage = (...a) => { creates++; return orig(...a); };
  const r1 = await pump(w, relayUnknown); assert.equal(r1[0].relayAccepted, false); const i = listIntents(w.project)[0]; assert.equal(deliveryStage(w.project, i).stage, 'publish_failed'); assert.equal(deliveryStage(w.project, i).reason, 'unknown');
  for (let k = 0; k < 3; k++) await c.tick(); await consumer(w).tick();
  assert.equal(creates, 0); assert.equal(ownMsgs(w).length, 2);
  const r2 = await pump(w, relayOk); assert.equal(r2[0].relayAccepted, true); assert.equal(deliveryStage(w.project, i).stage, 'relay_accepted'); assert.equal(ownMsgs(w).length, 2, 'same mid, no second message');
});

await t('binding / recipient / signing: binding_held and recipient_not_authorized are terminal holds, registry or signing outage waits; nothing is signed', async () => {
  let w = await world(); let id = await submit(w, 'x'); await consumer(w, { gate: () => ({ ok: false, reason: 'binding_revoked' }) }).tick(); assert.equal(readIntent(w.project, id).reason, 'binding_revoked'); assert.equal(ownMsgs(w).length, 1);
  w = await world(); id = await submit(w, 'x'); await consumer(w, { canSendTo: { check: () => ({ ok: false, reason: 'recipient_not_authorized' }) } }).tick(); assert.equal(readIntent(w.project, id).state, 'held');
  w = await world(); id = await submit(w, 'x'); await consumer(w, { canSendTo: { check: () => ({ ok: false, reason: 'registry_unavailable' }) } }).tick(); assert.equal(readIntent(w.project, id).state, 'intent'); assert.equal(readIntent(w.project, id).heldReason, 'registry_unavailable');
  w = await world(); id = await submit(w, 'x'); const c = consumer(w, {}); c.rt = { ...w.rt, privHex: null }; await c.tick(); assert.equal(readIntent(w.project, id).heldReason, 'signing_unavailable'); assert.equal(ownMsgs(w).length, 1);
});

await t('worker down then restarted, and two workers at once: exactly ONE message per intent', async () => {
  const w = await world(); await submit(w, 'down then up'); assert.equal(listIntents(w.project)[0].state, 'intent');   // nothing consumed while the worker is down
  await Promise.all([consumer(w).tick(), consumer(w).tick(), consumer(w).tick()]); assert.equal(ownMsgs(w).length, 2);
  await consumer(w).tick(); assert.equal(ownMsgs(w).length, 2);
});

await t('thread rules: a thread that gained a participant or lost the reply target is refused (thread_changed); driveProactive is inert without policy or intents and drives the consumer otherwise', async () => {
  const w = await world(); const gen = ownMsgs(w)[0].mid; const id = await submit(w, 'x', 'ta', { reply_to: gen.slice(0, 10) });
  const rt2 = { ...w.rt, store: { getThread: () => ({ participants: [SELF, PEER, 'ab'.repeat(32)].sort() }), listMessages: () => [] } }; const c = consumer(w); c.rt = rt2; await c.tick(); assert.equal(readIntent(w.project, id).reason, 'thread_changed');
  const w2 = await world(); const logs = []; const fake = { rt: w2.rt, stopped: false, project: w2.project, hooksDir: join(w2.project, '.claude/hooks'), log: (m) => logs.push(m), kickOutbox() {} };
  await submit(w2, 'driven'); driveProactive(fake); assert.ok(fake.proactive instanceof ProactiveSendConsumer);
  const w3 = await proactiveWorld(join(TMP, `w${++seq}`)); const f3 = { rt: w3.rt, stopped: false, project: w3.project, log() {}, kickOutbox() {} }; driveProactive(f3); assert.equal(f3.proactive, undefined, 'no policy file and no intent dir: inert');
  assert.equal(sha('a').length, 64);
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
