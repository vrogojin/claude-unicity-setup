// a2a-proactive-worker.test.mjs — the WORKER side of the proactive send (lib/a2a-proactive-worker.mjs): intent -> signed thread message through the real thread service, then the real
// outbox pump with a fake relay. Hermetic: temp project, stub signing key, injected guard / recipient check / binding gate, no network.   node test/a2a-proactive-worker.test.mjs
import { writeFileSync, readFileSync, unlinkSync, mkdirSync, symlinkSync, renameSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import assert from 'node:assert/strict';
const linkDir = (target, path) => symlinkSync(target, path, 'junction');   // a junction needs no privilege on Windows (lstat reports it as a link); 'junction' is ignored on POSIX
import { tmpRoot, cleanup } from './lib/proactive-fixture.mjs';
const TMP = tmpRoot(); process.env.XDG_STATE_HOME = join(TMP, 'xdg'); process.env.A2A_PROACTIVE_WAIT_MS = '0';
const { proactiveWorld, meta, SELF, PEER, SELF_PRIV, REPO } = await import('./lib/proactive-fixture.mjs');
const { callSend } = await import('../lib/a2a-mcp-send.mjs');
const { ProactiveSendConsumer, secretInText, driveProactive, publishCheck } = await import('../lib/a2a-proactive-worker.mjs');
const { listIntents, readIntent, writeIntent, deliveryStage, proactiveHealth, retainIntents, proactiveDirOf, readAudit, submitIntent, scanIntents } = await import('../lib/a2a-proactive-store.mjs');
const { runCli } = await import('../lib/a2a-proactive-cli.mjs');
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
  for (const text of [`my key ${SELF_PRIV} ok`, `KEY ${SELF_PRIV.toUpperCase()}`, 'nsec1' + 'q'.repeat(58), '-----BEGIN OPENSSH ' + 'PRIVATE KEY-----\nabc\n-----END OPENSSH ' + 'PRIVATE KEY-----']) {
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
await t('retention: only FINISHED intents are touched (published or closed); text is redacted, then the skeleton goes; an unpublished materialized intent keeps its association; a symlinked proactive/ is refused', async () => {
  const w = await world(); const id = await submit(w, 'old text'); await consumer(w).tick(); const i = readIntent(w.project, id); const old = (d) => new Date(Date.now() - d * 86400000).toISOString();
  writeIntent(w.project, { ...i, at: old(40) }); assert.equal(retainIntents(w.project, { days: 30 }).redacted, 0, 'materialized but NOT published: untouched'); assert.equal(readIntent(w.project, id).text, 'old text');
  await pump(w, relayOk); const r = retainIntents(w.project, { days: 30 }); assert.equal(r.redacted, 1, 'published: finished');
  const red = readIntent(w.project, id); assert.equal(red.text, ''); assert.equal(red.redacted, true); assert.equal(red.textSha, i.textSha);
  const id2 = await submit(w, 'pending text', 't-p2'); assert.equal(readIntent(w.project, id2).text, 'pending text');
  writeIntent(w.project, { ...red, at: old(70) }); assert.equal(retainIntents(w.project, { days: 30 }).removed, 1); assert.equal(readIntent(w.project, id), null);
  const dir = proactiveDirOf(w.project); const elsewhere = join(w.base, 'elsewhere-r'); mkdirSync(elsewhere); writeFileSync(join(elsewhere, `p-${'a'.repeat(32)}.json`), '{}');
  renameSync(dir, `${dir}.real`); linkDir(elsewhere, dir); assert.throws(() => retainIntents(w.project, { days: 30 })); assert.deepEqual(readdirSync(elsewhere), [`p-${'a'.repeat(32)}.json`], 'nothing deleted through the link');
});
await t('intent rewrites go through the directory-safety primitive: a symlinked proactive/ directory is refused and nothing is written outside', async () => {
  const w = await world(); const id = await submit(w, 'safe dir'); const dir = proactiveDirOf(w.project); const elsewhere = join(w.base, 'elsewhere'); mkdirSync(elsewhere);
  const i = readIntent(w.project, id); renameSync(dir, `${dir}.real`); linkDir(elsewhere, dir);
  assert.throws(() => writeIntent(w.project, { ...i, state: 'refused', reason: 'x' })); assert.deepEqual(readdirSync(elsewhere), [], 'nothing was written through the link');
});

await t('private state (win32 ACL gate): a not-private proactive state HOLDS the intent transiently before anything is signed; it proceeds once the check passes', async () => {
  const w = await world(); const id = await submit(w, 'acl'); const n = ownMsgs(w).length;
  await consumer(w, { acl: () => 'the proactive state is not private to this user (x)' }).tick(); const i = readIntent(w.project, id); assert.equal(i.state, 'intent'); assert.equal(i.heldReason, 'private_state'); assert.ok(i.retryAt); assert.equal(ownMsgs(w).length, n, 'no message created');
  writeIntent(w.project, { ...i, retryAt: 0 }); await consumer(w, { acl: () => null }).tick(); assert.equal(readIntent(w.project, id).state, 'materialized');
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
  for (const mutate of [(x) => x.writePolicy(x.policy({ enabled: false })), (x) => x.writePolicy(x.policy({ expiresAt: new Date(Date.now() - 1000).toISOString() })), (x) => x.writePolicy(x.policy({ tid: 'ab'.repeat(32) })), (x) => x.writePolicy(x.policy({ caller: { harness: 'codex-desktop', threadId: 'some-other-thread' } }))]) {
    w = await world(); id = await submit(w, 'x'); await consumer(w, { guard: async () => { mutate(w); return { allow: true }; } }).tick();
    assert.equal(readIntent(w.project, id).state, 'refused'); assert.equal(readIntent(w.project, id).reason, 'policy_changed'); assert.equal(ownMsgs(w).length, 1, 'nothing signed after the change');
  }
});

const seesIntent = (w, id) => readIntent(w.project, id);
await t('FAIL CLOSED (crash point A): an intent stamped `materializing` is never touched again: no createMessage, no adoption by guessing, a doctor finding, manual dismiss', async () => {
  const w = await world(); const id = await submit(w, 'crash A'); writeIntent(w.project, { ...readIntent(w.project, id), state: 'materializing', materializeAt: new Date().toISOString() });
  const spy = spyCreates(w); for (let k = 0; k < 3; k++) await later(w, 31000 * (k + 1)).tick(); assert.equal(spy.n, 0); assert.equal(seesIntent(w, id).state, 'materializing'); assert.equal(ownMsgs(w).length, 1);
  assert.ok(proactiveHealth(w.project).degraded.some((d) => d.code === 'proactive_intent_manual_reconcile'), 'doctor finding at once');
  assert.equal(runCli(['resolve', '--send-id', id, '--dismiss', '--project', w.project]).code, 2, '--yes'); assert.equal(runCli(['resolve', '--send-id', id.slice(0, 8), '--dismiss', '--yes', '--project', w.project]).code, 0);
  assert.equal(seesIntent(w, id).state, 'refused'); assert.equal(seesIntent(w, id).reason, 'dismissed_by_operator'); await consumer(w).tick(); assert.equal(spy.n, 0); assert.equal(ownMsgs(w).length, 1, 'a dismissed intent is never sent'); assert.ok(readAudit(w.project).some((e) => e.ev === 'resolve'));
});
await t('FAIL CLOSED (crash point B, id/manifest not persisted): createMessage dies at the FIRST persistence step: held for manual reconciliation, never retried, no second message however long we wait', async () => {
  const w = await world(); const id = await submit(w, 'crash B'); failOnce(w.rt.store, 'putOutManifest'); await consumer(w).tick();
  const i = seesIntent(w, id); assert.equal(i.state, 'materializing'); assert.match(i.heldReason, /^manual_reconcile:/); assert.ok(readAudit(w.project).some((e) => e.ev === 'ambiguous'));
  const spy = spyCreates(w); for (let k = 1; k <= 3; k++) await later(w, 40000 * k).tick(); assert.equal(spy.n, 0, 'no automatic second attempt'); assert.equal(ownMsgs(w).length, 1);
});
await t('FAIL CLOSED (crash point C, manifest persisted, message file not): never a second message; heal restores the FIRST; the operator adopts it', async () => {
  const w = await world(); const id = await submit(w, 'crash C'); failOnce(w.rt.store, 'putMessage'); await consumer(w).tick(); assert.equal(seesIntent(w, id).state, 'materializing'); assert.equal(ownMsgs(w).length, 1);
  const spy = spyCreates(w); await later(w, 40000).tick(); assert.equal(spy.n, 0); w.rt.svc.heal(); const restored = ownMsgs(w).filter((m) => m.text === 'crash C'); assert.equal(restored.length, 1, 'heal restored exactly the first message'); const mid = restored[0].mid;
  assert.equal(runCli(['resolve', '--send-id', id, '--adopt', 'ab'.repeat(32), '--yes', '--project', w.project]).code, 2, 'a message that is not in the thread cannot be adopted');
  assert.equal(runCli(['resolve', '--send-id', id, '--adopt', mid, '--yes', '--project', w.project]).code, 0); const d = seesIntent(w, id); assert.equal(d.state, 'materialized'); assert.equal(d.mid, mid); assert.equal(spy.n, 0); assert.equal(ownMsgs(w).length, 2);
});
await t('FAIL CLOSED (crash point D\', a message WITHOUT this intent\'s provenance): not adopted automatically and not adoptable (it is not this intent\'s message); nothing else is created', async () => {
  const w = await world(); const id = await submit(w, 'crash D'); writeIntent(w.project, { ...readIntent(w.project, id), state: 'materializing', materializeAt: new Date().toISOString() });
  const made = await w.rt.svc.createMessage({ tid: w.tid, to: [PEER], text: 'crash D', kind: 'a2a.message', receipts: true }); const spy = spyCreates(w); await consumer(w).tick(); assert.equal(seesIntent(w, id).state, 'materializing'); assert.equal(spy.n, 0);
  assert.equal(runCli(['resolve', '--send-id', id, '--adopt', made.mid, '--yes', '--project', w.project]).code, 2); assert.equal(seesIntent(w, id).state, 'materializing'); assert.equal(ownMsgs(w).length, 2); assert.equal(spy.n, 0);
});
await t('FAIL CLOSED (unreadable evidence): a corrupt manifest for a materializing intent changes nothing: it stays held, no createMessage', async () => {
  const w = await world(); const id = await submit(w, 'crash E'); const mid = 'ab'.repeat(32); writeIntent(w.project, { ...readIntent(w.project, id), state: 'materializing', mid });
  const f = w.rt.store._outPath(w.tid, mid); w.rt.store._mkdir(dirname(f)); writeFileSync(f, '{garbage'); const spy = spyCreates(w); await later(w, 40000).tick(); assert.equal(spy.n, 0); assert.equal(seesIntent(w, id).state, 'materializing');
});
await t('relay-unknown (or any earlier unconfirmed attempt) HOLDS the record at the next publish check: no retry, no resubmit, no second createMessage', async () => {
  const w = await world(); const id = await submit(w, 'only once'); const c = consumer(w); await c.tick(); const i = readIntent(w.project, id); const spy = spyCreates(w); const rec = () => w.rt.inbox.outboxGet(outboxIdFor(i.mid, PEER));
  assert.equal(publishCheck(w.project, rec()).ok, true, 'a fresh pending record may publish');
  const r1 = await pump(w, relayUnknown); assert.equal(r1[0].relayAccepted, false); assert.ok((rec().attempts || 0) > 0 || (rec().sendAttempts || []).length > 0);
  const pc = publishCheck(w.project, rec()); assert.equal(pc.ok, false); assert.equal(pc.reason, 'proactive_outcome_unknown'); assert.equal(holdOutbox({ inbox: w.rt.inbox, store: w.rt.store, o: rec(), reason: pc.reason }), 'held');
  assert.equal(publishCheck(w.project, { ...rec(), state: 'sending', attempts: 0, sendAttempts: [] }).reason, 'proactive_outcome_unknown', 'a claim that died mid-send is ambiguous too');
  for (let k = 0; k < 3; k++) await c.tick(); assert.equal(spy.n, 0); assert.equal(ownMsgs(w).length, 2); assert.equal(deliveryStage(w.project, i).reason, 'proactive_outcome_unknown');
});
await t('duplicate intent: the same turn and text twice is ONE intent and ONE message; materialization is idempotent across ticks and across consumers', async () => {
  const w = await world(); const a = await submit(w, 'dup', 'same-turn'); const b = await submit(w, 'dup', 'same-turn'); assert.equal(a, b);
  await Promise.all([consumer(w).tick(), consumer(w).tick()]); await consumer(w).tick(); assert.equal(ownMsgs(w).length, 2); assert.equal(readAudit(w.project).filter((e) => e.ev === 'intent').length, 1);
});

await t('fail-closed is enforced at EVERY entry: the intent is `materializing` on disk while createMessage runs, and process()/materialize() on a materializing intent never call createMessage', async () => {
  const w = await world(); const id = await submit(w, 'stamp first'); const seen = {}; failOnce(w.rt.store, 'putOutManifest', () => { seen.state = readIntent(w.project, id).state; });
  await consumer(w).tick(); assert.equal(seen.state, 'materializing', 'stamped durably BEFORE the first persistence step'); assert.equal(readIntent(w.project, id).state, 'materializing');
  const spy = spyCreates(w); const c = consumer(w); assert.equal(await c.process(id), false); assert.equal(c.materialize(id), false); assert.equal(await later(w, 99000).tick(), 0); assert.equal(spy.n, 0);
});

// ---- the crash window and every publish path (round 2): provenance travels with the recoverable record, the gate fails closed
const countingSend = () => { const c = { n: 0, fn: async () => { c.n++; return { ok: true, eventId: 'e'.repeat(64), relay: 'ws://x', evidence: 'ok', attempts: [] }; } }; return c; };
const recsOf = (w) => w.rt.inbox.outboxList((o) => o.kind === 'thread-msg' && o.convId === w.tid && o.to === PEER);
const proactiveRec = (w) => recsOf(w).find((o) => o.provenance && o.provenance.proactive);
const pumpAll = async (w, send) => { const ids = recsOf(w).filter((o) => o.provenance).map((o) => o.id); return sendOutboxIds({ rt: w.rt, ids, helper: w.stub, identityFile: join(w.project, '.claude/agent/identity.json'), relays: ['ws://x:1'], send, canSendTo: ALLOW, guard: () => ({ allow: true }), gate: null, log: () => {} }); };
const heldWhy = (r) => r.map((x) => x.error);

await t('P1 crash window C (manifest persisted, message file not): the healed record CARRIES provenance and is HELD (never published) while the intent is unreconciled, after revoke, after dismiss; only adopt + a live grant releases it', async () => {
  const w = await world(); const id = await submit(w, 'crash C2'); failOnce(w.rt.store, 'putMessage'); await consumer(w).tick(); assert.equal(readIntent(w.project, id).state, 'materializing');
  w.rt.svc.heal(); const rec = proactiveRec(w); assert.ok(rec, 'heal restored the outbox record'); assert.equal(rec.provenance.proactive.sendId, id); assert.equal(rec.provenance.proactive.grantId, w.policy().grantId);
  const send = countingSend(); w.writePolicy(w.policy({ enabled: false }));   // revoked before the healed record is pumped
  assert.deepEqual(heldWhy(await pumpAll(w, send.fn)), ['proactive_unreconciled']); assert.equal(send.n, 0); assert.equal(publishCheck(w.project, proactiveRec(w)).ok, false);
  assert.equal(runCli(['resolve', '--send-id', id, '--dismiss', '--yes', '--project', w.project]).code, 0); w.writePolicy(w.policy());
  const dismissed = publishCheck(w.project, proactiveRec(w)); assert.equal(dismissed.reason, 'proactive_intent_closed'); assert.equal(send.n, 0, 'a dismissed intent is never published, even with a live grant');
});
await t('P1 crash window D (message + outbox persisted, intent unfinished): HELD while unreconciled; the PUBLIC procedure (`resolve --adopt`) re-arms it and a live grant publishes ONCE; adopt then revoke is held; a mismatching record is not adopted', async () => {
  const mk = async () => { const w = await world(); const id = await submit(w, 'crash D2'); writeIntent(w.project, { ...readIntent(w.project, id), state: 'materializing', materializeAt: new Date().toISOString() });
    const made = await w.rt.svc.createMessage({ tid: w.tid, to: [PEER], text: 'crash D2', kind: 'a2a.message', receipts: true, provenance: { proactive: { sendId: id, grantId: w.policy().grantId } } }); return { w, id, made }; };
  let { w, id, made } = await mk(); const send = countingSend(); assert.deepEqual(heldWhy(await pumpAll(w, send.fn)), ['proactive_unreconciled']); assert.equal(send.n, 0); assert.equal(proactiveRec(w).state, 'held');
  const out = runCli(['resolve', '--send-id', id, '--adopt', made.mid, '--yes', '--project', w.project]); assert.equal(out.code, 0, out.err); assert.match(out.out[0], /re-armed/); assert.equal(proactiveRec(w).state, 'pending', 'released by the public verb, no direct state edit');
  const ok = await pumpAll(w, send.fn); assert.equal(ok[0].relayAccepted, true); assert.equal(send.n, 1, 'published exactly once');
  ({ w, id, made } = await mk()); await pumpAll(w, countingSend().fn); assert.equal(runCli(['resolve', '--send-id', id, '--adopt', made.mid, '--yes', '--project', w.project]).code, 0); w.writePolicy(w.policy({ enabled: false }));
  const s2 = countingSend(); assert.deepEqual(heldWhy(await pumpAll(w, s2.fn)), ['proactive_policy_changed']); assert.equal(s2.n, 0, 'adopted, but the grant was revoked: still held');
  ({ w, id, made } = await mk()); w.rt.inbox.outboxUpdate(proactiveRec(w).id, (x) => { x.provenance = { proactive: { sendId: 'ee'.repeat(16), grantId: x.provenance.proactive.grantId } }; return x; });
  assert.match(runCli(['resolve', '--send-id', id, '--adopt', made.mid, '--yes', '--project', w.project]).err, /provenance of this intent/); assert.equal(readIntent(w.project, id).state, 'materializing');
});
await t('P1 an UNREADABLE or MISSING intent never fail-opens: a record with proactive provenance is HELD (corrupt intent file, missing intent directory)', async () => {
  const w = await world(); const id = await submit(w, 'unreadable'); await consumer(w).tick(); const f = join(proactiveDirOf(w.project), `p-${id}.json`); const good = readFileSync(f, 'utf-8');
  writeFileSync(f, '{corrupt'); const send = countingSend(); assert.deepEqual(heldWhy(await pumpAll(w, send.fn)), ['proactive_intent_unreadable']); assert.equal(send.n, 0);
  writeFileSync(f, good); w.rt.inbox.outboxUpdate(proactiveRec(w).id, (x) => { x.state = 'pending'; return x; }); unlinkSync(f); assert.deepEqual(heldWhy(await pumpAll(w, send.fn)), ['proactive_intent_unknown']); assert.equal(send.n, 0);
});
await t('every publish path checks: `a2a-thread.sh resend` (sendOutboxIds) of a revoked grant publishes NOTHING; an intact record still publishes', async () => {
  const w = await world(); const id = await submit(w, 'resend path'); await consumer(w).tick(); const send = countingSend();
  w.cli = (...a) => runCli([...a, '--project', w.project]); assert.equal(w.cli('revoke', '--all', '--yes').code, 0);
  const r = await pumpAll(w, send.fn); assert.equal(r[0].held, true); assert.equal(r[0].error, 'proactive_policy_changed'); assert.equal(send.n, 0); assert.equal(proactiveRec(w).state, 'held');
  const w2 = await world(); await submit(w2, 'intact'); await consumer(w2).tick(); const s2 = countingSend(); assert.equal((await pumpAll(w2, s2.fn))[0].relayAccepted, true); assert.equal(s2.n, 1);
  void id;
});
await t('check and claim are ONE boundary: a revoke that lands after the pre-claim check, or an earlier attempt finished by another sender during the guard wait, is caught by the post-claim check; the pump itself calls the check (drives Worker._pumpRecords)', async () => {
  const { Worker } = await import('../lib/a2a-worker.mjs');
  const mk = async (hook) => { const w = await world(); await submit(w, 'boundary'); await consumer(w).tick(); const send = countingSend();
    const st = { stopped: false, project: w.project, ib: w.rt.inbox, threadStore: w.rt.store, log: () => {}, send: send.fn, obGet: (id) => w.rt.inbox.outboxGet(id), sifVerdict: async () => { hook.guard && hook.guard(w); return { allow: true }; }, renewNow: () => true, chatCheck: () => ({ ok: true }), bindingOk: () => { hook.binding && hook.binding(w); return true; } };
    const list = [proactiveRec(w)]; await Worker.prototype._pumpRecords.call(st, list, (o) => o.state === 'pending', new Set()); return { w, send }; };
  let r = await mk({}); assert.equal(r.send.n, 1, 'intact: published once through the real pump');
  r = await mk({ binding: (w) => { if (!w.done) { w.done = true; runCli(['revoke', '--all', '--yes', '--project', w.project]); } } }); assert.equal(r.send.n, 0, 'revoke between the pre-claim check and the claim'); assert.equal(proactiveRec(r.w).state, 'held'); assert.equal(proactiveRec(r.w).lastError, 'proactive_policy_changed');
  r = await mk({ guard: (w) => { w.rt.inbox.outboxUpdate(proactiveRec(w).id, (x) => { x.attempts = 1; x.sendAttempts = [{ eventId: 'f'.repeat(64), outcome: 'unknown', relay: 'ws://x', ts: 1 }]; return x; }); } }); assert.equal(r.send.n, 0, 'an attempt that finished during the guard wait'); assert.equal(proactiveRec(r.w).lastError, 'proactive_outcome_unknown');
  r = await mk({ guard: (w) => { w.writePolicy(w.policy({ enabled: false })); } }); assert.equal(r.send.n, 0, 'revoke during the guard wait'); assert.equal(proactiveRec(r.w).state, 'held');
});

await t('a proactive record without a project cannot be judged: sendOutboxIds HOLDS it (never skips the check); a record with an unparsable intent timestamp makes the accounting incomplete', async () => {
  const w = await world(); const id = await submit(w, 'no project'); await consumer(w).tick(); const send = countingSend(); const ids = recsOf(w).filter((o) => o.provenance).map((o) => o.id);
  const r = await sendOutboxIds({ rt: { inbox: w.rt.inbox, store: w.rt.store }, ids, helper: w.stub, identityFile: 'x', relays: ['ws://x:1'], send: send.fn, canSendTo: ALLOW, guard: () => ({ allow: true }), gate: null, log: () => {} });
  assert.equal(r[0].error, 'proactive_no_project'); assert.equal(send.n, 0); assert.equal(proactiveRec(w).state, 'held');
  writeIntent(w.project, { ...readIntent(w.project, id), at: 'garbage' }); assert.equal(scanIntents(w.project).unreadable, 1, 'a record with a bad timestamp is unreadable, not capacity');
});
await t('a proactive record gets ONE unknown attempt per claim: relaySend stops after an unknown outcome (no fallback relay); ordinary sends still fall back', async () => {
  const { relaySend } = await import('../lib/a2a-thread-runtime.mjs'); const base = join(TMP, `rs${++seq}`); mkdirSync(base);
  const run = async (single) => { const cf = join(base, `c${single}`); const r = await relaySend({ helper: join(REPO, 'test/lib/fake-helper.mjs'), identityFile: 'x', relays: ['ws://r1', 'ws://r2'], to: PEER, body: '{}', singleAttempt: single }); return { r, n: readFileSync(cf, 'utf-8') }; };
  process.env.FAKE_HELPER_FAIL_FIRST = '9'; process.env.FAKE_HELPER_LOG = join(base, 'log'); const count = (f) => { try { return readFileSync(f, 'utf-8').trim().split('\n').filter(Boolean).length; } catch { return 0; } };
  writeFileSync(process.env.FAKE_HELPER_LOG, ''); const one = await relaySend({ helper: join(REPO, 'test/lib/fake-helper.mjs'), identityFile: 'x', relays: ['ws://r1', 'ws://r2'], to: PEER, body: '{}', singleAttempt: true }); assert.equal(one.ok, false); assert.equal(count(process.env.FAKE_HELPER_LOG), 1, 'one attempt only');
  writeFileSync(process.env.FAKE_HELPER_LOG, ''); const two = await relaySend({ helper: join(REPO, 'test/lib/fake-helper.mjs'), identityFile: 'x', relays: ['ws://r1', 'ws://r2'], to: PEER, body: '{}' }); assert.equal(two.ok, false); assert.equal(count(process.env.FAKE_HELPER_LOG), 2, 'ordinary traffic still falls back');
  delete process.env.FAKE_HELPER_FAIL_FIRST; delete process.env.FAKE_HELPER_LOG; void run;
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
