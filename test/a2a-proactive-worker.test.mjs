// a2a-proactive-worker.test.mjs — the WORKER side of the proactive send (lib/a2a-proactive-worker.mjs): intent -> signed thread message through the real thread service, then the real
// outbox pump with a fake relay. Hermetic: temp project, stub signing key, injected guard / recipient check / binding gate, no network.   node test/a2a-proactive-worker.test.mjs
import { writeFileSync, readFileSync, unlinkSync, mkdirSync, symlinkSync, renameSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import assert from 'node:assert/strict';
import { tmpRoot, cleanup } from './lib/proactive-fixture.mjs';
const TMP = tmpRoot(); process.env.XDG_STATE_HOME = join(TMP, 'xdg'); process.env.A2A_PROACTIVE_WAIT_MS = '0';
const { proactiveWorld, meta, SELF, PEER, SELF_PRIV, REPO } = await import('./lib/proactive-fixture.mjs');
const { callSend } = await import('../lib/a2a-mcp-send.mjs');
const { ProactiveSendConsumer, secretInText, driveProactive, publishCheck } = await import('../lib/a2a-proactive-worker.mjs');
const { listIntents, readIntent, writeIntent, deliveryStage, proactiveHealth, retainIntents, proactiveDirOf, readAudit, submitIntent } = await import('../lib/a2a-proactive-store.mjs');
const { outboxIdFor } = await import('../lib/a2a-thread.mjs'); const { holdOutbox } = await import('../lib/a2a-thread-runtime.mjs');
const { sha } = await import('../lib/a2a-proactive.mjs');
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
  for (const mutate of [(w) => w.writePolicy(w.policy({ enabled: false })), (w) => w.writePolicy(w.policy({ grantId: 'cd'.repeat(8) })), (w) => w.writePolicy(w.policy({ expiresAt: new Date(Date.now() - 1000).toISOString() })), (w) => writeFileSync(join(w.project, '.claude/agent/a2a-proactive.json'), '{bad'), (w) => w.writePolicy(w.policy({ peer: 'ee'.repeat(32) }))]) {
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

const crash = () => Object.assign(new Error('simulated process death'), { crash: true });
const failOnce = (obj, name, probe = () => {}) => { const orig = obj[name].bind(obj); obj[name] = () => { obj[name] = orig; probe(); throw crash(); }; return () => { obj[name] = orig; }; };
const spyCreates = (w) => { const c = { n: 0 }; const orig = w.rt.svc.createMessage.bind(w.rt.svc); w.rt.svc.createMessage = (...a) => { c.n++; return orig(...a); }; return c; };
const later = (w, ms = 31000) => { const t = Date.now() + ms; return consumer(w, { now: () => t }); };

await t('crash point 0 (before the signed id is recorded): nothing exists, so the intent is created ONCE', async () => {
  const w = await world(); const id = await submit(w, 'create me'); writeIntent(w.project, { ...readIntent(w.project, id), state: 'materializing', createAttempts: 1 });
  await consumer(w).tick(); const i = readIntent(w.project, id); assert.equal(i.state, 'materialized'); assert.equal(ownMsgs(w).length, 2);
});
await t('crash point 1 (id recorded, nothing persisted): the retry creates a NEW message and the first id never existed', async () => {
  const w = await world(); const id = await submit(w, 'one'); const seen = {}; failOnce(w.rt.store, 'putOutManifest', () => { seen.mid = readIntent(w.project, id).mid; });
  await consumer(w).tick(); const mid1 = readIntent(w.project, id).mid; assert.ok(seen.mid, 'the signed id is in the intent FILE at the moment the first persistence step runs (not merely recorded afterwards)'); assert.ok(mid1, 'the id was recorded durably BEFORE the manifest write'); assert.equal(readIntent(w.project, id).state, 'materializing');
  assert.equal(ownMsgs(w).length, 1); await later(w).tick(); const d = readIntent(w.project, id); assert.equal(d.state, 'materialized'); assert.notEqual(d.mid, mid1); assert.equal(ownMsgs(w).length, 2);
  assert.equal(w.rt.store.getOutManifest(w.tid, mid1), null, 'nothing of the first attempt exists');
});
await t('crash point 2 (manifest persisted, message file not): the manifest is EVIDENCE, the first id is adopted, heal restores the message, no second message ever', async () => {
  const w = await world(); const id = await submit(w, 'two'); failOnce(w.rt.store, 'putMessage');
  await consumer(w).tick(); const mid1 = readIntent(w.project, id).mid; assert.equal(ownMsgs(w).length, 1, 'the message file is missing'); assert.ok(w.rt.store.getOutManifest(w.tid, mid1));
  const spy = spyCreates(w); await later(w).tick(); const d = readIntent(w.project, id); assert.equal(d.state, 'materialized'); assert.equal(d.mid, mid1); assert.equal(d.adopted, true); assert.equal(spy.n, 0, 'no second createMessage');
  w.rt.svc.heal(); assert.equal(ownMsgs(w).length, 2); assert.ok(ownMsgs(w).some((m) => m.mid === mid1), 'heal restored the FIRST message');
});
await t('crash point 3 (message and outbox persisted, intent not stamped): adopted by the recorded id', async () => {
  const w = await world(); const id = await submit(w, 'three'); const i = readIntent(w.project, id);
  writeIntent(w.project, { ...i, state: 'materializing', createAttempts: 1 });
  const made = await w.rt.svc.createMessage({ tid: w.tid, to: [PEER], text: 'three', kind: 'a2a.message', receipts: true, onBuilt: (b) => { writeIntent(w.project, { ...readIntent(w.project, id), mid: b.mid }); } });
  const spy = spyCreates(w); await consumer(w).tick(); assert.equal(readIntent(w.project, id).mid, made.mid); assert.equal(readIntent(w.project, id).state, 'materialized'); assert.equal(spy.n, 0); assert.equal(ownMsgs(w).length, 2);
});
await t('unreadable evidence is UNRESOLVED, never absence: the intent waits (visibly), createMessage is never called, a repaired record resumes', async () => {
  const w = await world(); const id = await submit(w, 'four'); const mid = 'ab'.repeat(32);
  writeIntent(w.project, { ...readIntent(w.project, id), state: 'materializing', mid, createAttempts: 1, at: new Date(Date.now() - 600000).toISOString() });
  const f = w.rt.store._outPath(w.tid, mid); w.rt.store._mkdir(dirname(f)); writeFileSync(f, '{garbage');
  const spy = spyCreates(w); await consumer(w).tick(); await later(w).tick(); const i = readIntent(w.project, id);
  assert.equal(i.state, 'materializing'); assert.equal(i.heldReason, 'evidence_unreadable'); assert.equal(spy.n, 0); assert.equal(deliveryStage(w.project, i).reason, 'evidence_unreadable');
  assert.ok(proactiveHealth(w.project).degraded.some((d) => d.code === 'proactive_intent_stuck'), 'doctor finding');
  unlinkSync(f); await later(w, 62000).tick(); assert.equal(readIntent(w.project, id).state, 'materialized'); assert.equal(spy.n, 1); assert.equal(ownMsgs(w).length, 2);
});
await t('two intents with identical text never share one message', async () => {
  const w = await world(); const a = await submit(w, 'same text'); const b = await submit(w, 'same text'); await consumer(w).tick();
  assert.notEqual(readIntent(w.project, a).mid, readIntent(w.project, b).mid); assert.equal(ownMsgs(w).length, 3);
});
await t('binding revoked while the guard was pending: the authority is re-checked inside the materialization boundary, NO outbox record exists, a restarted worker does not send it', async () => {
  const w = await world(); const id = await submit(w, 'late revoke'); const st = { revoked: false }; const before = w.rt.inbox.outboxList(() => true).length;
  const c = consumer(w, { gate: () => (st.revoked ? { ok: false, reason: 'binding_revoked' } : { ok: true }), guard: async () => { st.revoked = true; return { allow: true }; } });
  await c.tick(); const i = readIntent(w.project, id); assert.equal(i.state, 'held'); assert.equal(i.reason, 'binding_revoked'); assert.equal(w.rt.inbox.outboxList(() => true).length, before); assert.equal(ownMsgs(w).length, 1);
  st.revoked = false; await consumer(w).tick(); assert.equal(ownMsgs(w).length, 1, 'held is terminal: a restarted worker under the new binding does not send it');
});
await t('a permanently failing create (lone surrogate smuggled past the front end) ends as refused create_failed, it does not loop; the front end refuses the text up front', async () => {
  const w = await world(); const r = await callSend({ project: w.project, args: { text: 'bad \ud800 text' }, meta: meta('t-s'), stateDir: w.stateDir, waitMs: 0 }); assert.equal(r.ok, false); assert.match(r.error, /Unicode/);
  const pol = JSON.parse(readFileSync(join(w.project, '.claude/agent/a2a-proactive.json'), 'utf-8')).grants[0];
  const s = submitIntent({ project: w.project, grant: pol, caller: { harness: 'codex-desktop', threadId: '019c0000-0000-7000-8000-0000000000a1', turnId: 'smuggled' }, text: 'bad \ud800 text', inboundMs: () => 0 }); assert.equal(s.ok, true);
  await consumer(w).tick(); const i = readIntent(w.project, s.sendId); assert.equal(i.state, 'refused'); assert.match(i.reason, /^create_failed:/); assert.equal(await consumer(w).tick(), 0);
});
await t('a transient create failure is retried at most 5 times, then refused (no endless loop)', async () => {
  const w = await world(); const id = await submit(w, 'flaky'); w.rt.svc.createMessage = () => { throw new Error('disk on fire'); }; let clock = Date.now();
  for (let k = 0; k < 7; k++) { clock += 31000; await consumer(w, { now: () => clock }).tick(); }
  const i = readIntent(w.project, id); assert.equal(i.state, 'refused'); assert.equal(i.reason, 'create_failed:attempts');
});
await t('publish-time check: a policy revoked / expired / rebound between materialization and publication HOLDS the message (audited), a normal record is untouched', async () => {
  const w = await world(); const id = await submit(w, 'revoked in flight'); await consumer(w).tick(); const i = readIntent(w.project, id);
  const rec = () => w.rt.inbox.outboxGet(outboxIdFor(i.mid, PEER));
  assert.equal(publishCheck(w.project, rec()).ok, true); assert.equal(publishCheck(w.project, { kind: 'thread-msg', msgId: 'cd'.repeat(32) }).ok, true, 'a non-proactive record is not judged');
  assert.equal(publishCheck(w.project, rec(), { gate: () => ({ ok: false, reason: 'binding_revoked' }) }).reason, 'proactive_binding_revoked');
  w.writePolicy(w.policy({ enabled: false })); const pc = publishCheck(w.project, rec()); assert.equal(pc.ok, false); assert.equal(pc.reason, 'proactive_policy_changed');
  const hr = holdOutbox({ inbox: w.rt.inbox, store: w.rt.store, o: rec(), reason: pc.reason }); assert.equal(hr, 'held'); assert.equal(rec().state, 'held'); assert.equal(deliveryStage(w.project, i).reason, 'proactive_policy_changed');
  const r = await pump(w, relayOk); assert.equal(r[0].relayAccepted, false, 'a held record is not published'); assert.ok(readAudit(w.project).some((e) => e.ev === 'cancelled' && e.sendId === id));
  const wsrc = readFileSync(join(REPO, 'lib/a2a-worker.mjs'), 'utf-8'); assert.ok(wsrc.indexOf('publishCheck(this.project, o1)') > 0 && wsrc.indexOf('publishCheck(this.project, o1)') < wsrc.indexOf("claimOutbox(this.ib, o1.id, { states: ['pending']"), 'the pump asks BEFORE it claims');
});
await t('retention: the text of an old finished intent is redacted (skeleton kept for the budget windows), then the skeleton goes; unfinished intents are never touched', async () => {
  const w = await world(); const id = await submit(w, 'old text'); await consumer(w).tick(); const i = readIntent(w.project, id); const id2 = await submit(w, 'pending text', 't-p2');
  writeIntent(w.project, { ...i, at: new Date(Date.now() - 40 * 86400000).toISOString() }); const r = retainIntents(w.project, { days: 30 }); assert.equal(r.redacted, 1);
  const red = readIntent(w.project, id); assert.equal(red.text, ''); assert.equal(red.redacted, true); assert.equal(red.textSha, i.textSha); assert.equal(readIntent(w.project, id2).text, 'pending text');
  writeIntent(w.project, { ...red, at: new Date(Date.now() - 70 * 86400000).toISOString() }); assert.equal(retainIntents(w.project, { days: 30 }).removed, 1); assert.equal(readIntent(w.project, id), null);
});
await t('intent rewrites go through the directory-safety primitive: a symlinked proactive/ directory is refused and nothing is written outside', async () => {
  const w = await world(); const id = await submit(w, 'safe dir'); const dir = proactiveDirOf(w.project); const elsewhere = join(w.base, 'elsewhere'); mkdirSync(elsewhere);
  const i = readIntent(w.project, id); renameSync(dir, `${dir}.real`); symlinkSync(elsewhere, dir);
  assert.throws(() => writeIntent(w.project, { ...i, state: 'refused', reason: 'x' })); assert.deepEqual(readdirSync(elsewhere), [], 'nothing was written through the link');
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

await t('each worker check is isolated: participants alone, reply target alone, policy revoked or expired DURING the guard wait (inside the lock), peer/thread replaced', async () => {
  let w = await world(); let id = await submit(w, 'x'); let c = consumer(w); c.rt = { ...w.rt, store: Object.assign(Object.create(w.rt.store), { getThread: () => ({ participants: [SELF, PEER, 'ab'.repeat(32)].sort() }) }) }; await c.tick();
  assert.equal(readIntent(w.project, id).reason, 'thread_changed', 'participants only'); assert.equal(ownMsgs(w).length, 1);
  w = await world(); id = await submit(w, 'x'); writeIntent(w.project, { ...readIntent(w.project, id), re: 'ff'.repeat(32) }); await consumer(w).tick();
  assert.equal(readIntent(w.project, id).reason, 'thread_changed', 'reply target only'); assert.equal(ownMsgs(w).length, 1);
  for (const mutate of [(x) => x.writePolicy(x.policy({ enabled: false })), (x) => x.writePolicy(x.policy({ expiresAt: new Date(Date.now() - 1000).toISOString() })), (x) => x.writePolicy(x.policy({ tid: 'ab'.repeat(32) }))]) {
    w = await world(); id = await submit(w, 'x'); await consumer(w, { guard: async () => { mutate(w); return { allow: true }; } }).tick();
    assert.equal(readIntent(w.project, id).state, 'refused'); assert.equal(readIntent(w.project, id).reason, 'policy_changed'); assert.equal(ownMsgs(w).length, 1, 'nothing signed after the change');
  }
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
