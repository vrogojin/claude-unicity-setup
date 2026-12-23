// a2a-proactive-genesis.test.mjs — the one-shot new-thread grant (`allow --new-thread`) as a JOURNAL STATE MACHINE (lib/a2a-proactive-genesis.mjs, lib/a2a-genesis-driver.mjs, docs/a2a-proactive-send.md
// "Journal and fault model"). Hermetic: temp project, real hooks / thread store / CLI / MCP handlers / worker driver, a FAKE relay helper (`send`), injected guard and recipient check, no network.
//   node test/a2a-proactive-genesis.test.mjs
// The table tests assert the five invariants after every state x crash point x single-file fault x concurrent revoke x stale writer:
//   (1) positive authority only   (2) at most one signed envelope per grant   (3) the publish permit is consumed durably BEFORE the helper publishes
//   (4) recovery never grants a permit and never reverses a terminal state   (5) every locally authored dependency is positively confirmed
import { writeFileSync, readFileSync, mkdirSync, unlinkSync, truncateSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { tmpRoot, cleanup } from './lib/proactive-fixture.mjs';
const TMP = tmpRoot(); process.env.XDG_STATE_HOME = join(TMP, 'xdg'); process.env.A2A_PROACTIVE_WAIT_MS = '0'; process.on('exit', () => cleanup(TMP));
const { proactiveWorld, meta, PEER, OTHER, SELF, DESKTOP_THREAD, REPO } = await import('./lib/proactive-fixture.mjs');
const { runCli } = await import('../lib/a2a-proactive-cli.mjs');
const { callSend, callStatus } = await import('../lib/a2a-mcp-send.mjs');
const { sha, policyFileOf, readPolicyFile, grantProblems, policyProblems, GRANT_KEYS, MAX_GENESIS_EXPIRY_MS } = await import('../lib/a2a-proactive.mjs');
const { readAudit, listIntents, readIntent } = await import('../lib/a2a-proactive-store.mjs');
const { readJournal, journalFileOf, advance, createJournal, authorityProblem, revokeJournal, retainJournals, endedFileOf, STATES } = await import('../lib/a2a-proactive-genesis.mjs');
const { GenesisDriver, permitNonce } = await import('../lib/a2a-genesis-driver.mjs');
const { buildMessage } = await import('../lib/a2a-thread.mjs');
const { outboxIdFor } = await import('../lib/a2a-thread.mjs');
const { _setDirSyncForTest } = await import('../lib/a2a-bridge-lib.mjs');
const { _setPlatformForTest, fsyncDirStrict } = await import('../lib/a2a-inbox.mjs');
import { createRequire, syncBuiltinESMExports } from 'node:module';
if (process.argv[2] === '--child') {   // one racing writer of the multi-process test
  const [, , , project, gid, n] = process.argv; try { advance(project, gid, 'granted', 'submitted', { submitted: { sendId: String(n).repeat(32), text: 'x', textSha: sha('x'), turnId: `t${n}`, pin: null, ts: Date.now(), at: new Date().toISOString() } }); console.log('won'); } catch (e) { console.log('lost'); void e; } process.exit(0);
}

let failed = 0; let seq = 0;
async function t(name, fn) { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n    ${String(e.stack || e).split('\n').slice(0, 7).join('\n    ')}`); } }
const GENERIC = 'a2a_send is not available for this session';
const ALLOW = { check: () => ({ ok: true, reason: null }) }; const okGuard = async () => ({ allow: true });
const EVENT = 'e'.repeat(64);
const idOf = (r) => JSON.parse(r.text).send_id;

// a world with ONE new-thread grant exactly as the operator verb writes it, a fake relay (modes: ok | unknown | rejected | die-before | die-after) and a driver factory
async function world({ allow = ['--topic', 'canary', '--expires', '1h'], authorize = [PEER], noAllow = false } = {}) {
  const w = await proactiveWorld(join(TMP, `w${++seq}`), { withThread: false, authorize }); Object.assign(process.env, w.env); w.rt = await w.openRt(); w.cli = (...a) => runCli([...a, '--project', w.project]);
  w.grant = () => readPolicyFile(w.project).policy.grants[0];
  if (!noAllow) { const r = w.cli('allow', '--peer', PEER, '--new-thread', '--yes', ...allow); assert.equal(r.code, 0, r.err); w.out = r.out.join('\n'); w.gid = w.grant().grantId; }
  w.j = () => readJournal(w.project, w.gid); w.state = () => w.j().rec.state;
  w.sends = []; w.mode = 'ok'; w.logs = []; w.preSend = null;
  w.fake = async ({ onAttempt, gate, body, to, relays }) => {
    assert.equal(relays.length, 1, 'ONE relay, one attempt: no fallback');
    if (gate && !gate()) return { ok: false, outcome: 'unknown', error: 'binding_held', attempts: [], bindingHeld: true };
    if (w.preSend) await w.preSend();
    const permitted = onAttempt({ eventId: EVENT, relay: 'ws://x', ts: new Date().toISOString(), outcome: 'unknown', reason: 'in_flight' });
    if (permitted === false) return { ok: false, outcome: 'unknown', error: 'persist_failed', attempts: [] };
    const at = w.j().rec; assert.equal(at.state, 'publishing', 'INVARIANT 3: the permit is on disk BEFORE the helper publishes'); assert.ok(at.publishing.nonce);   // (3)
    if (w.mode === 'die-before') throw Object.assign(new Error('process died after the permit'), { crash: true });
    w.sends.push({ body, to, nonce: at.publishing.nonce });
    if (w.mode === 'die-after') throw Object.assign(new Error('process died after the helper published'), { crash: true });
    if (w.mode === 'ok') return { ok: true, eventId: EVENT, relay: 'ws://x', ts: new Date().toISOString(), evidence: 'ok', attempts: [] };
    return { ok: false, outcome: w.mode, error: w.mode, attempts: [] };
  };
  w.drv = (over = {}) => new GenesisDriver({ project: w.project, hooksDir: join(w.project, '.claude/hooks'), rt: w.rt, helper: w.stub, identityFile: join(w.project, '.claude/agent/identity.json'), relays: ['ws://127.0.0.1:1'], log: (m) => w.logs.push(m), send: w.fake, guard: okGuard, canSendTo: ALLOW, alive: () => false, ...over });
  w.send = (args = {}, turn = `turn-${++seq}`) => callSend({ project: w.project, args: { text: 'hello', ...args }, meta: meta(turn), stateDir: w.stateDir, waitMs: 0 });
  w.run = async (d = w.drv(), n = 3) => { for (let k = 0; k < n; k++) { try { await d.tick(); } catch (e) { if (!(e && e.crash)) throw e; } } return d; };   // a crash is the process dying: the next tick is a restart
  w.threads = () => w.rt.store.listThreads(); w.file = () => journalFileOf(w.project, w.gid);
  return w;
}
// the five invariants that must hold whatever happened (a) = what the test expects the relay to have seen at most
const inv = (w, { maxSends = 1 } = {}) => {
  assert.ok(w.sends.length <= maxSends, `INVARIANT 2: ${w.sends.length} publications`); assert.ok(new Set(w.sends.map((s) => s.body)).size <= 1, 'INVARIANT 2: one signed envelope');
  assert.ok(w.threads().length <= 1, 'INVARIANT 2: at most one thread'); const r = w.j(); if (r.kind === 'ok' && r.rec.built) assert.equal(JSON.parse(r.rec.built.json).thread.tid, r.rec.built.tid);
};

await t('happy path: allow -> a2a_send -> build -> permit -> sent -> projection; one thread with exactly two participants and the grant\'s topic; no outbox record, no manifest; the grant is then SPENT', async () => {
  const w = await world(); assert.match(w.out, /TO BE CREATED/); assert.equal(w.grant().tid, null); assert.equal(w.state(), 'granted'); assert.equal(readJournal(w.project, w.gid).rec.terms.topic, 'canary');
  const r = await w.send({ text: 'hello from the canary' }, 'tA'); assert.equal(r.ok, true, r.error); assert.equal(JSON.parse(r.text).state, 'queued'); assert.equal(w.state(), 'submitted'); assert.equal(w.threads().length, 0, 'the MCP call only moved the journal');
  const d = w.drv(); await d.tick(); assert.equal(w.state(), 'sent'); const rec = w.j().rec; assert.equal(rec.built.tid, rec.built.mid); assert.ok(rec.projectedAt); assert.equal(w.sends.length, 1);
  const tid = rec.built.tid; const th = w.rt.store.getThread(tid); assert.deepEqual([...th.participants].sort(), [SELF, PEER].sort()); assert.equal(th.topic, 'canary'); assert.equal(th.author, SELF);
  assert.deepEqual(w.rt.store.listMessages(tid).map((m) => m.msg.text), ['hello from the canary']); assert.equal(w.rt.inbox.outboxGet(outboxIdFor(rec.built.mid, PEER)), null, 'no generic outbox record'); assert.equal(w.rt.store.getOutManifest(tid, rec.built.mid), null, 'no manifest');
  assert.ok(w.rt.inbox.outboundGet(outboxIdFor(rec.built.mid, PEER)).stages.relay_accepted); assert.ok(w.rt.inbox.outboundGet(outboxIdFor(rec.built.mid, PEER)).stages.publish_attempted);
  assert.equal(readAudit(w.project).filter((e) => e.ev === 'genesis_built').length, 1, 'ONE signed envelope was recorded'); assert.equal(rec.publishing.nonce, permitNonce(w.gid), 'the nonce is derived from the grant id');
  assert.equal(JSON.parse((await w.send({ text: 'hello from the canary' }, 'tA')).text).state, 'relay_accepted', 'the retry of the same call answers with the stage'); const again = await w.send({ text: 'second' }, 'tB'); assert.equal(again.ok, false); assert.match(again.error, /ONE message/);
  assert.equal(JSON.parse((await callStatus({ project: w.project, args: { send_id: rec.submitted.sendId }, meta: meta('tS') })).text).state, 'relay_accepted'); inv(w);
  const shown = JSON.parse(w.cli('show', '--json').out[0]).grants[0]; assert.match(shown.thread, new RegExp(tid)); assert.equal(shown.journal.state, 'sent');
  const al = w.cli('allow', '--peer', PEER, '--thread', tid.slice(0, 12), '--expires', '1h', '--yes'); assert.equal(al.code, 0, al.err);   // the spent grant does not hold the route; the confirmed first message allows an ORDINARY grant
});

await t('caller-supplied peer / topic / tid / thread / to / reply_to are refused; a wrong session, a wrong route and an unknown route write nothing', async () => {
  const w = await world();
  for (const extra of [{ peer: OTHER }, { topic: 'mine' }, { tid: 'ab'.repeat(32) }, { thread: 'x' }, { to: OTHER }, { reply_to: 'ab'.repeat(8) }]) { const r = await w.send(extra, `tz${++seq}`); assert.equal(r.ok, false, JSON.stringify(extra)); }
  assert.equal(w.state(), 'granted'); let r = await callSend({ project: w.project, args: { text: 'x' }, meta: meta('t1', 'another-desktop-thread'), stateDir: w.stateDir, waitMs: 0 }); assert.equal(r.error, GENERIC);
  r = await w.send({ route: 'ab'.repeat(8) }, 't2'); assert.equal(r.ok, false); assert.match(r.error, /no such route/); assert.equal(w.state(), 'granted'); assert.equal((await w.send({ route: w.grant().route }, 'tok')).ok, true);
});

await t('crash points: every restart converges, never a second envelope, never a permit twice (after build, after the permit, after the publication, in the projection)', async () => {
  // (a) the process dies right after `built`: the permit was not consumed, the next step publishes the SAME bytes
  let w = await world(); await w.send({}, 'c1'); const d0 = w.drv({ send: async () => { throw Object.assign(new Error('died before the helper'), { crash: true }); } }); await w.run(d0, 1); assert.equal(w.state(), 'built'); const bytes = w.j().rec.built.json;
  await w.run(w.drv()); assert.equal(w.state(), 'sent'); assert.equal(w.sends[0].body, bytes); inv(w);
  // (b) the process dies after the permit, before the helper published: `publishing` -> unknown, nothing is ever sent
  w = await world(); await w.send({}, 'c2'); w.mode = 'die-before'; await w.run(w.drv(), 1); assert.equal(w.state(), 'publishing'); w.mode = 'ok'; await w.run(w.drv(), 3); assert.equal(w.state(), 'unknown'); assert.equal(w.sends.length, 0); inv(w);
  // (c) the process dies after the helper published: `publishing` -> unknown, NEVER republished (exactly-once across an unknown outcome is not promised, at-most-once is)
  w = await world(); await w.send({}, 'c3'); w.mode = 'die-after'; await w.run(w.drv(), 1); w.mode = 'ok'; await w.run(w.drv(), 3); assert.equal(w.state(), 'unknown'); assert.equal(w.sends.length, 1); inv(w);
  // (d) sent, the process dies in the projection: the next tick projects idempotently, once
  w = await world(); await w.send({}, 'c4'); const real = w.rt.svc.projectPublished.bind(w.rt.svc); let k = 0; w.rt.svc.projectPublished = (...a) => { if (k++ === 0) throw Object.assign(new Error('died'), { crash: true }); return real(...a); };
  await w.run(w.drv(), 1); assert.equal(w.state(), 'sent'); assert.equal(w.j().rec.projectedAt, undefined); assert.equal(w.threads().length, 0); await w.run(w.drv(), 2); assert.ok(w.j().rec.projectedAt); assert.equal(w.threads().length, 1); assert.equal(w.rt.store.listMessages(w.threads()[0]).length, 1); inv(w);
  // (e) answers other than accepted end terminal and are never retried
  for (const mode of ['unknown', 'rejected']) { w = await world(); await w.send({}, `c5${mode}`); w.mode = mode; await w.run(w.drv(), 4); assert.equal(w.state(), mode); assert.equal(w.sends.length, 1); assert.equal(w.threads().length, 0, 'not projected: it is not a delivered message'); inv(w); }
});

await t('single-file faults x state: a restored OLDER journal, a missing journal, a truncated journal, a tampered policy: no new envelope, no second publication, no reversal', async () => {
  const w = await world(); const snaps = {}; const keep = (s) => { snaps[s] = readFileSync(w.file(), 'utf-8'); };
  keep('granted'); await w.send({}, 'f1'); keep('submitted'); w.preSend = () => { keep('built'); }; await w.run(w.drv(), 1); keep('sent'); assert.equal(w.state(), 'sent'); assert.equal(w.sends.length, 1);
  const bytes = w.sends[0].body;
  for (const s of ['granted', 'submitted', 'built']) {   // single-file RESTORE of an older state with every other witness (ledger, audit, thread store) intact
    writeFileSync(w.file(), snaps[s], { mode: 0o600 }); const sendAttempt = await w.send({ text: 'again' }, `fr${s}`); await w.run(w.drv(), 3); inv(w); assert.equal(w.sends.length, 1, `restore of ${s}`); assert.equal(w.sends[0].body, bytes);
    assert.ok(['closed', 'granted', 'submitted'].includes(w.state()), `${s}: ${w.state()}`); { const b = w.j().rec.built; assert.ok(!b || b.json === bytes, `${s}: no second envelope was signed`); } void sendAttempt;
  }
  writeFileSync(w.file(), snaps.sent, { mode: 0o600 });
  unlinkSync(w.file()); assert.equal((await w.send({ text: 'x' }, 'fm')).ok, false); await w.run(w.drv(), 2); assert.equal(w.sends.length, 1); assert.equal(w.j().kind, 'missing'); assert.match(authorityProblem(w.project, w.grant()), /^journal_(missing|ended)$/);   // missing = NO authority, never "fresh"
  writeFileSync(w.file(), snaps.sent.slice(0, 40)); assert.equal(w.j().kind, 'corrupt'); assert.equal((await w.send({ text: 'x' }, 'fc')).ok, false); await w.run(w.drv(), 2); assert.equal(w.sends.length, 1);
  writeFileSync(w.file(), snaps.sent); const g = w.grant(); writeFileSync(policyFileOf(w.project), JSON.stringify({ v: 2, grants: [{ ...g, route: 'ee'.repeat(8) }] }), { mode: 0o600 }); inv(w); { const tw = await world(); const g2 = tw.grant(); writeFileSync(policyFileOf(tw.project), JSON.stringify({ v: 2, grants: [{ ...g2, route: 'ee'.repeat(8) }] }), { mode: 0o600 }); assert.equal(authorityProblem(tw.project, readPolicyFile(tw.project).policy.grants[0]), 'journal_terms'); }
  // the same faults BEFORE the build: nothing is signed
  const x = await world(); await x.send({}, 'f2'); unlinkSync(x.file()); await x.run(x.drv(), 3); assert.equal(x.threads().length, 0); assert.equal(x.sends.length, 0); const y = await world(); await y.send({}, 'f3'); truncateSync(y.file(), 30); await y.run(y.drv(), 3); assert.equal(y.sends.length, 0); inv(y);
});

await t('stale writers: two drivers and two callers race; the transition table is a compare-and-set (one winner, one envelope, one publication); terminal states never move', async () => {
  const w = await world(); const res2 = await Promise.all([w.send({}, 'sw1'), w.send({}, 'sw2')]); const won = res2.filter((x) => x.ok); assert.equal(won.length, 1, 'exactly ONE caller creates the submission; the other is refused as spent'); assert.equal(w.j().rec.submitted.sendId, idOf(won[0]));
  assert.equal(w.j().rec.submitted.sendId.length, 32); const [d1, d2] = [w.drv(), w.drv()]; await Promise.all([d1.tick(), d2.tick()]); await Promise.all([d1.tick(), d2.tick()]); assert.equal(w.sends.length, 1); inv(w);
  for (const to of STATES) assert.throws(() => advance(w.project, w.gid, 'built', to, {}), /state_sent|illegal/, 'no transition leaves a terminal state'); assert.throws(() => advance(w.project, w.gid, 'sent', 'unknown', {}), /illegal/);
  const x = await world(); const n = 8; const res = await Promise.all(Array.from({ length: n }, (_, i) => new Promise((resolve) => { const c = spawn(process.execPath, [join(REPO, 'test/a2a-proactive-genesis.test.mjs'), '--child', x.project, x.gid, String(i + 1)], { env: { ...process.env, ...x.env }, stdio: ['ignore', 'pipe', 'inherit'] }); let o = ''; c.stdout.on('data', (dd) => { o += dd; }); c.on('close', () => resolve(o.trim())); })));
  assert.equal(res.filter((r) => r === 'won').length, 1, res.join()); assert.equal(res.filter((r) => r === 'lost').length, n - 1);
});

await t('concurrent revoke at every boundary: before the call, before the build, between build and permit, inside the permit window; after the permit it is refused (exit 4) and the message is not recalled', async () => {
  let w = await world(); assert.equal(w.cli('revoke', '--grant', w.gid, '--yes').code, 0); assert.equal((await w.send({}, 'r1')).code, 3); assert.equal(w.state(), 'revoked'); await w.run(w.drv(), 2); assert.equal(w.sends.length, 0); inv(w);
  w = await world(); await w.send({}, 'r2'); assert.equal(w.cli('revoke', '--all', '--yes').code, 0); await w.run(w.drv(), 3); assert.equal(w.threads().length, 0); assert.equal(w.sends.length, 0); assert.equal(w.state(), 'revoked'); assert.equal(w.j().rec.built, undefined, 'nothing was signed');
  w = await world(); await w.send({}, 'r3'); const d = w.drv({ send: async (o) => { w.cli('revoke', '--grant', w.gid, '--yes'); return w.fake(o); } }); await w.run(d, 2); assert.equal(w.sends.length, 0, 'revoke between build and permit: the permit CAS fails, the helper never publishes'); assert.equal(w.state(), 'revoked'); inv(w);
  w = await world(); await w.send({}, 'r4'); w.preSend = () => { w.cli('revoke', '--grant', w.gid, '--yes'); }; await w.run(w.drv(), 2); assert.equal(w.sends.length, 0); assert.equal(w.state(), 'revoked');
  w = await world(); await w.send({}, 'r4b'); let flip = false; const dg = w.drv({ gate: () => (flip ? { ok: false, reason: 'binding_revoked' } : { ok: true }) }); w.preSend = () => { flip = true; };
  await w.run(dg, 1); assert.equal(w.sends.length, 0, 'the permit re-checks the binding INSIDE the handshake'); assert.equal(w.state(), 'built'); await w.run(dg, 2); assert.equal(w.state(), 'closed');
  w = await world(); await w.send({}, 'r5'); await w.run(w.drv(), 1); assert.equal(w.state(), 'sent'); const late = w.cli('revoke', '--grant', w.gid, '--yes'); assert.equal(late.code, 4); assert.match(late.err, /already sent/); assert.equal(w.grant().enabled, false, 'the policy grant is still disabled'); assert.equal(w.state(), 'sent'); inv(w);
  w = await world(); await w.send({}, 'r6'); w.mode = 'die-before'; await w.run(w.drv(), 1); assert.equal(w.cli('revoke', '--all', '--yes').code, 4); assert.equal(w.state(), 'publishing');
});

await t('revoke enumerates the journals, not the policy: a missing or corrupt policy file still closes every grant, and restoring the policy revives nothing', async () => {
  let w = await world(); await w.send({}, 'v1'); const original = readFileSync(policyFileOf(w.project), 'utf-8'); unlinkSync(policyFileOf(w.project)); const r = w.cli('revoke', '--all', '--yes'); assert.equal(r.code, 0, r.err); assert.equal(w.state(), 'revoked');
  writeFileSync(policyFileOf(w.project), original, { mode: 0o600 }); assert.equal(w.grant().enabled, true, 'the policy is back'); assert.equal((await w.send({}, 'v2')).code, 3); await w.run(w.drv(), 3); assert.equal(w.sends.length, 0); assert.equal(w.threads().length, 0);
  w = await world(); await w.send({}, 'v3'); writeFileSync(policyFileOf(w.project), '{broken', { mode: 0o600 }); assert.equal(w.cli('revoke', '--all', '--yes').code, 0); assert.equal(w.state(), 'revoked');
  w = await world(); assert.equal(w.cli('revoke', '--grant', 'ab', '--yes').code, 2, 'no such grant');
});

await t('strict durability: a journal that cannot be made durable is no grant (allow fails, nothing written)', async () => {
  const w = await world({ noAllow: true }); const oldP = _setPlatformForTest('linux'); const old = _setDirSyncForTest(() => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); }); let r; try { r = w.cli('allow', '--peer', PEER, '--new-thread', '--yes', '--expires', '1h'); } finally { _setDirSyncForTest(old); _setPlatformForTest(oldP); }
  assert.equal(r.code, 4); assert.match(r.err, /nothing was allowed/); assert.equal(readPolicyFile(w.project).kind, 'missing', 'no policy was written');
  const p = w.cli('allow', '--peer', PEER, '--new-thread', '--yes', '--expires', '1h'); assert.equal(p.code, 0, p.err); assert.throws(() => createJournal(w.project, w.grant()), /exists/, 'a grant id is never re-initialized');
});

await t('refusals close the journal and send nothing: expired, peer without chat, binding held, guard quarantine, secret material; a guard / registry outage only WAITS', async () => {
  const cases = [['expired', async (w) => { const f = JSON.parse(readFileSync(policyFileOf(w.project), 'utf-8')); f.grants[0].expiresAt = new Date(Date.now() - 1000).toISOString(); writeFileSync(policyFileOf(w.project), JSON.stringify(f), { mode: 0o600 }); return {}; }],
    ['no chat', async () => ({ canSendTo: { check: () => ({ ok: false, reason: 'recipient_not_authorized' }) } })], ['binding', async () => ({ gate: () => ({ ok: false, reason: 'binding_revoked' }) })],
    ['guard', async () => ({ guard: async () => ({ allow: false, reason: 'content_guard_quarantine' }) })]];
  for (const [name, mut] of cases) { const w = await world(); await w.send({}, `x${name.replace(/\W/g, "")}`); const over = await mut(w); await w.run(w.drv(over), 3); assert.equal(w.sends.length, 0, name); assert.equal(w.threads().length, 0, name); assert.equal(w.state(), 'closed', name); inv(w); }
  let w = await world(); await w.send({ text: `my key ${'11'.repeat(32)} ok` }, 'xs'); await w.run(w.drv(), 2); assert.equal(w.state(), 'closed'); assert.equal(w.j().rec.reason, 'secret_material'); assert.equal(w.sends.length, 0);
  for (const [over, st] of [[{ guard: async () => ({ allow: false, unavailable: true, reason: 'guard_unavailable' }) }, 'built'], [{ canSendTo: { check: () => ({ ok: false, reason: 'registry_unavailable' }) } }, 'submitted']]) { w = await world(); await w.send({}, 'xw'); await w.run(w.drv(over), 3); assert.equal(w.state(), st); assert.equal(w.sends.length, 0); await w.run(w.drv(), 1); }
  w = await world(); await w.send({}, 'xu'); const u = w.cli('unattended-on', '--expires', '1h', '--workspace', join(w.base, 'ws'), '--yes'); assert.equal(u.code, 2); assert.match(u.err, /never has an unattended window/);
});

await t('hash chain: a journal whose terms, submitted text or signed bytes were altered is corrupt = NO authority; nothing is signed or published, even to another AUTHORIZED peer', async () => {
  const tamper = (w, f) => { const r = JSON.parse(readFileSync(w.file(), 'utf-8')); f(r); writeFileSync(w.file(), JSON.stringify(r)); };
  let w = await world({ authorize: [PEER, OTHER] }); await w.send({}, 'h1'); tamper(w, (r) => { r.terms.peer = OTHER; }); assert.equal(w.j().kind, 'corrupt'); assert.match(w.j().problem, /terms_hash/); await w.run(w.drv(), 3); assert.equal(w.sends.length, 0); assert.equal(w.threads().length, 0); assert.equal(authorityProblem(w.project, w.grant()), 'journal_corrupt');
  w = await world(); await w.send({}, 'h2'); tamper(w, (r) => { r.submitted.text = 'something else'; }); assert.match(w.j().problem, /submitted/); await w.run(w.drv(), 3); assert.equal(w.sends.length, 0);
  w = await world(); await w.send({}, 'h3'); w.preSend = () => { throw Object.assign(new Error('stop'), { crash: true }); }; await w.run(w.drv(), 1); assert.equal(w.state(), 'built');   // signed, not yet published
  tamper(w, (r) => { const e = JSON.parse(r.built.json); e.text = 'forged'; r.built.json = JSON.stringify(e); }); assert.match(w.j().problem, /built/); w.preSend = null; await w.run(w.drv(), 3); assert.equal(w.sends.length, 0, 'a corrupt envelope never reaches the helper'); assert.equal(w.threads().length, 0);
});

await t('ended marker: revoke writes it BEFORE the journal; a restored older journal, a journal that vanished and one that comes back, and a closed journal restored to `built` all lose to it (exit 4 when the journal was gone)', async () => {
  let w = await world(); const granted = readFileSync(w.file(), 'utf-8'); await w.send({}, 'e1'); assert.equal(w.cli('revoke', '--all', '--yes').code, 0); assert.ok(readFileSync(endedFileOf(w.project, w.gid), 'utf-8'));
  writeFileSync(w.file(), granted); assert.equal(authorityProblem(w.project, w.grant()), 'journal_ended'); assert.equal((await w.send({}, 'e2')).code, 3); await w.run(w.drv(), 3); assert.equal(w.sends.length, 0); assert.equal(w.j().rec.state, 'granted');
  w = await world(); await w.send({}, 'e3'); const submitted = readFileSync(w.file(), 'utf-8'); unlinkSync(w.file()); const r = w.cli('revoke', '--all', '--yes'); assert.equal(r.code, 4); assert.match(r.err, /existed once/); assert.equal(w.grant().enabled, false);
  writeFileSync(w.file(), submitted); await w.run(w.drv(), 3); assert.equal(w.sends.length, 0); assert.equal(authorityProblem(w.project, readPolicyFile(w.project).policy.grants[0]), 'journal_ended');
  w = await world(); await w.send({}, 'e4'); const sub = readFileSync(w.file(), 'utf-8'); w.preSend = () => { throw Object.assign(new Error('stop'), { crash: true }); }; await w.run(w.drv(), 1); const built = readFileSync(w.file(), 'utf-8'); w.preSend = null;
  await w.run(w.drv({ guard: async () => ({ allow: false, reason: 'content_guard_quarantine' }) }), 2); assert.equal(w.state(), 'closed'); writeFileSync(w.file(), built); await w.run(w.drv(), 3); assert.equal(w.sends.length, 0, 'a closed journal restored to built stays closed (the marker)'); void sub;
});

await t('permit witness: after the permit began, a journal restored to `built` can never be granted a second permit (the ledger stamp comes first, the nonce is derived from the grant id)', async () => {
  let w = await world(); await w.send({}, 'p1'); const snap = {}; w.preSend = () => { snap.built = readFileSync(w.file(), 'utf-8'); }; w.mode = 'die-before'; await w.run(w.drv(), 1); assert.equal(w.state(), 'publishing'); await w.run(w.drv(), 1); assert.equal(w.state(), 'unknown');
  writeFileSync(w.file(), snap.built); w.mode = 'ok'; await w.run(w.drv(), 3); assert.equal(w.sends.length, 0, 'no second permit, no publication'); assert.notEqual(w.state(), 'publishing');
  w = await world(); await w.send({}, 'p2'); const sub = readFileSync(w.file(), 'utf-8'); await w.run(w.drv(), 1); assert.equal(w.sends.length, 1); writeFileSync(w.file(), sub); await w.run(w.drv(), 3); assert.equal(w.sends.length, 1, 'restored to submitted after the publication');
  assert.deepEqual([...new Set(w.sends.map((x) => x.nonce))], [permitNonce(w.gid)]);
});

await t('signing is deterministic: two workers racing on `submitted` derive the SAME message id (the stored timestamp), one `built` persists, and the envelope equals the independent derivation', async () => {
  const w = await world(); await w.send({}, 'd1'); const rec = w.j().rec; const [d1, d2] = [w.drv(), w.drv()];
  const rs = await Promise.allSettled([d1.build(rec), d2.build(rec)]); assert.ok(rs.some((r) => r.status === 'fulfilled' && r.value === true)); const b = w.j().rec.built;
  const again = buildMessage({ privHex: w.rt.privHex, kind: 'a2a.message', tid: null, topic: 'canary', participants: [SELF, PEER].sort(), to: [PEER], ts: rec.submitted.ts, text: rec.submitted.text, receipts: true }); assert.equal(again.mid, b.mid, 'the same inputs, the same message id');
  await w.run(w.drv(), 2); assert.equal(w.sends.length, 1); assert.equal(readAudit(w.project).filter((e) => e.ev === 'genesis_built').length >= 1, true); assert.equal(new Set(w.rt.store.listMessages(w.threads()[0]).map((m) => m.msg.mid)).size, 1);
});

await t('strict ledger stamp: a failing directory sync, an unreadable stamp or a ledger that cannot show its stages means NO ACK and no publication; `publishing` is only reached after the stamp', async () => {
  let w = await world(); await w.send({}, 's1'); await w.run(w.drv({ syncDir: () => { throw Object.assign(new Error('not permitted'), { code: 'EPERM' }); } }), 2); assert.equal(w.sends.length, 0, 'EPERM on the ledger directory'); assert.notEqual(w.state(), 'sent');
  w = await world(); await w.send({}, 's2'); w.preSend = () => { const l = w.rt.inbox.dirs.outbound; const f = join(l, `${outboxIdFor(w.j().rec.built.mid, PEER)}.json`); writeFileSync(f, JSON.stringify({ v: 1, id: outboxIdFor(w.j().rec.built.mid, PEER), stages: [], events: [] })); };
  await w.run(w.drv(), 3); assert.equal(w.sends.length, 0, 'a ledger with stages [] never ACKs'); assert.equal(w.state(), 'closed');
  w = await world(); await w.send({}, 's3'); await w.run(w.drv({ send: async (o) => { const at = w.j().rec; assert.equal(at.state, 'built'); const ok = o.onAttempt({ eventId: EVENT, relay: 'x', ts: 't', outcome: 'unknown' }); assert.equal(ok, true); const l = w.rt.inbox.outboundGet(outboxIdFor(at.built.mid, PEER)); assert.ok(l.stages.publish_attempted, 'the stamp is on disk when the permit is granted'); return { ok: true, eventId: EVENT, relay: 'x', ts: 't', attempts: [] }; } }), 1); assert.equal(w.state(), 'sent');
});

await t('mutation-sensitive edges: expiry INSIDE the permit window, an unreadable stamp, and another worker\'s outcome', async () => {
  let w = await world(); await w.send({}, 'q1'); let clock = Date.now(); w.preSend = () => { clock += 3 * 3600000; }; await w.run(w.drv({ now: () => clock }), 1); assert.equal(w.sends.length, 0, 'the grant expired between build and permit'); assert.equal(w.state(), 'built');
  w = await world(); await w.send({}, 'q2'); const real = w.rt.inbox.outboundStage.bind(w.rt.inbox); w.rt.inbox.outboundStage = (id, stage, ...r) => (stage === 'publish_attempted' ? {} : real(id, stage, ...r)); await w.run(w.drv(), 1); assert.equal(w.sends.length, 0, 'a stamp that does not read back is no permit'); assert.equal(w.state(), 'built');
  w = await world(); await w.send({}, 'q3'); await w.run(w.drv({ send: async () => { throw Object.assign(new Error('stop'), { crash: true }); } }), 1); const stale = w.j().rec; assert.equal(stale.state, 'built');
  const dB = w.drv({ send: async () => ({ ok: false, outcome: 'unknown', error: 'x', attempts: [] }) }); dB.attempted = () => false; let mid = null;
  const dA = w.drv({ send: async (o) => { const r = await w.fake(o); await dB.publish(stale); mid = w.state(); return r; } }); await w.run(dA, 1); assert.equal(mid, 'publishing', 'B did not finalize A\'s attempt'); assert.equal(w.state(), 'sent');
});

await t('workers: a competing worker never finalizes another worker\'s ACTIVE publication; a permit loser changes nothing; a dead owner is `unknown`; an expired grant ends and its journal is retained away', async () => {
  let w = await world(); await w.send({}, 'k1'); const other = w.drv({ alive: () => true }); let during = null; w.preSend = null;
  const base = w.fake; w.fake = async (o) => { const r = await base(o); during = await other.tick(); return r; };   // another worker ticks while ours is publishing... after the helper answered, before ours finalizes
  await w.run(w.drv({ send: w.fake }), 1); assert.equal(w.state(), 'sent'); assert.ok(w.j().rec.projectedAt); assert.equal(w.threads().length, 1); assert.equal(during, 0, 'the other worker did nothing');
  const stale = readJournal(w.project, w.gid).rec; await w.drv().publish({ ...stale, state: 'built', built: stale.built }); assert.equal(w.sends.length, 1); assert.equal(w.state(), 'sent', 'a loser of the permit does not touch the winner\'s record');
  w = await world({ allow: ['--topic', 'canary', '--expires', '1h'] }); await w.send({}, 'k2'); w.mode = 'die-before'; await w.run(w.drv(), 1); await w.run(w.drv({ alive: () => true }), 2); assert.equal(w.state(), 'publishing', 'a LIVE owner is never finalized'); await w.run(w.drv({ alive: () => false }), 1); assert.equal(w.state(), 'unknown');
  w = await world(); await w.send({}, 'k3'); const later = Date.now() + 3 * 3600000; await w.run(w.drv({ now: () => later }), 1); assert.equal(w.state(), 'closed'); assert.equal(w.j().rec.reason, 'grant_expired');
  assert.equal(retainJournals(w.project, { now: later + 70 * 86400000, days: 30 }), 1); assert.equal(w.j().kind, 'missing'); assert.equal(retainJournals(w.project, { now: later + 70 * 86400000, days: 30 }), 0);
});

await t('projection: the projected message has no manifest but the thread-sync serving path (own message must have left the building) accepts the ledger evidence; before the relay accepted it is NOT served', async () => {
  const w = await world(); await w.send({}, 'm1'); w.preSend = () => { throw Object.assign(new Error('stop'), { crash: true }); }; await w.run(w.drv(), 1); const tid = w.j().rec.built.tid;
  w.rt.svc.projectPublished(w.j().rec.built.json, PEER, { eventId: EVENT }); const l = w.rt.inbox.dirs.outbound; unlinkSync(join(l, `${outboxIdFor(tid, PEER)}.json`)); assert.equal(w.rt.svc._leftTheBuilding(tid, tid), false, 'projected but not accepted: not served');
  w.rt.inbox.outboundStage(outboxIdFor(tid, PEER), 'relay_accepted', { relayEventId: EVENT, outcome: 'accepted' }, { to: PEER, convId: tid }); assert.equal(w.rt.svc._leftTheBuilding(tid, tid), true);
});

await t('`allow --thread` after a new-thread grant needs delivery evidence that belongs to THAT message (the ledger record id), not any ledger with a stage', async () => {
  const w = await world(); await w.send({}, 'a1'); await w.run(w.drv(), 1); const tid = w.j().rec.built.tid; const f = join(w.rt.inbox.dirs.outbound, `${outboxIdFor(tid, PEER)}.json`); const good = readFileSync(f, 'utf-8');
  writeFileSync(f, JSON.stringify({ ...JSON.parse(good), id: 'ab'.repeat(16) })); const r = w.cli('allow', '--peer', PEER, '--thread', tid.slice(0, 12), '--expires', '1h', '--yes'); assert.equal(r.code, 2); assert.match(r.err, /no relay-confirmed delivery/);
  writeFileSync(f, good); assert.equal(w.cli('allow', '--peer', PEER, '--thread', tid.slice(0, 12), '--expires', '1h', '--yes').code, 0);
});

await t('win32 durable commit: a directory that cannot be flushed (EPERM / open failure) never blocks a transition, but a failing FILE fsync or RENAME is fatal and advances nothing; POSIX stays strict', async () => {
  const missing = join(TMP, 'no-such-dir'); const o1 = _setPlatformForTest('win32'); try { fsyncDirStrict(missing); } finally { _setPlatformForTest(o1); }
  const o2 = _setPlatformForTest('linux'); try { assert.throws(() => fsyncDirStrict(missing), /ENOENT/); } finally { _setPlatformForTest(o2); }
  // the whole lifecycle with a directory that cannot be flushed anywhere (best effort on win32): allow, submit, build, permit, publish, project
  const oldP = _setPlatformForTest('win32'); const oldD = _setDirSyncForTest(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); });
  try { const w = await world(); await w.send({}, 'wd1'); await w.run(w.drv(), 2); assert.equal(w.state(), 'sent'); assert.ok(w.j().rec.projectedAt); assert.equal(w.sends.length, 1); inv(w); } finally { _setDirSyncForTest(oldD); _setPlatformForTest(oldP); }
  // a failing file fsync / rename fails closed: the transition throws, the journal is exactly what it was (no torn file), and the next unfaulted attempt works (nothing wedged)
  const fsm = createRequire(import.meta.url)('node:fs'); const real = { fsyncSync: fsm.fsyncSync, renameSync: fsm.renameSync, linkSync: fsm.linkSync }; let armed = false;
  const patch = (name, f) => { fsm[name] = f; syncBuiltinESMExports(); };
  const sub = () => ({ submitted: { sendId: 'a'.repeat(32), text: 'x', textSha: sha('x'), turnId: 't', pin: null, ts: Date.now(), at: new Date().toISOString() } });
  const oldW = _setPlatformForTest('win32');
  try {
    for (const name of ['fsyncSync', 'renameSync']) {
      const w = await world(); patch(name, (...a) => { if (armed) throw Object.assign(new Error('injected'), { code: 'EIO' }); return real[name](...a); });
      try { assert.throws(() => advance(w.project, w.gid, 'granted', 'submitted', sub(), { pre: () => { armed = true; return null; } }), /injected|EIO/, name); } finally { armed = false; patch(name, real[name]); }
      assert.equal(w.state(), 'granted', `${name}: no state advance`); assert.equal(w.j().rec.seq, 0); advance(w.project, w.gid, 'granted', 'submitted', sub()); assert.equal(w.state(), 'submitted');
    }
    // the create-once of the journal itself: a failing file fsync means NO grant and no journal
    const w2 = await world({ noAllow: true }); patch('fsyncSync', (...a) => { if (armed) throw Object.assign(new Error('injected'), { code: 'EIO' }); return real.fsyncSync(...a); }); armed = true;
    let r = { code: 99 }; try { r = w2.cli('allow', '--peer', PEER, '--new-thread', '--yes', '--expires', '1h'); } catch { /* the fault surfaced as an exception: still no grant */ } finally { armed = false; patch('fsyncSync', real.fsyncSync); }
    assert.notEqual(r.code, 0); assert.equal(readPolicyFile(w2.project).kind, 'missing', 'no policy'); const { listJournals } = await import('../lib/a2a-proactive-genesis.mjs'); assert.deepEqual(listJournals(w2.project), [], 'no journal');
  } finally { patch('fsyncSync', real.fsyncSync); patch('renameSync', real.renameSync); _setPlatformForTest(oldW); }
});

await t('schema and validator: the new-thread grant shape is strict; the JSON schema lists the same keys and (checked on real instances) rejects the combinations the validator rejects', async () => {
  const w = await world(); const g = w.grant(); assert.deepEqual(grantProblems(g), []); assert.ok(GRANT_KEYS.includes('genesis'));
  const sch = JSON.parse(readFileSync(join(REPO, 'schemas/a2a-proactive-policy.schema.json'), 'utf-8')); assert.deepEqual(Object.keys(sch.$defs.grant.properties).sort(), GRANT_KEYS.slice().sort()); JSON.parse(readFileSync(join(REPO, 'schemas/a2a-proactive-intent.schema.json'), 'utf-8'));
  const sv = (sc, v, root = sch) => { const r = sc.$ref ? root.$defs[sc.$ref.split('/').pop()] : sc; const ty = [].concat(r.type || []); const tn = v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v;
    if (ty.length && !ty.includes(tn) && !(tn === 'integer' && ty.includes('number'))) return false; if (r.const !== undefined && v !== r.const) return false; if (r.enum && !r.enum.includes(v)) return false;
    if (typeof v === 'string' && r.pattern && !new RegExp(r.pattern).test(v)) return false; if (typeof v === 'number' && ((r.minimum !== undefined && v < r.minimum) || (r.maximum !== undefined && v > r.maximum))) return false;
    if (r.oneOf && r.oneOf.filter((b) => sv(b, v, root)).length !== 1) return false; if (r.allOf && !r.allOf.every((b) => sv(b, v, root))) return false; if (r.not && sv(r.not, v, root)) return false;
    if (tn === 'object') { for (const k of r.required || []) if (!(k in v)) return false; for (const k of Object.keys(v)) { if (r.properties && r.properties[k]) { if (!sv(r.properties[k], v[k], root)) return false; } else if (r.additionalProperties === false) return false; } }
    if (tn === 'array') return v.every((x) => sv(r.items || {}, x, root)); return true; };
  const pf = (grant) => ({ v: 2, grants: [grant] }); const { genesis: _g, ...plain } = g; assert.equal(sv(sch, pf(g)), true); assert.equal(sv(sch, pf({ ...plain, tid: 'ab'.repeat(32) })), true);
  const un = { createdAt: g.createdAt, expiresAt: g.expiresAt, limits: { maxChars: 1, perHour: 1, perDay: 1, maxUnanswered: 1 }, logText: false };
  for (const bad of [{ ...g, tid: 'ab'.repeat(32) }, plain, { ...g, unattended: un }, { ...g, genesis: { topic: 'x', extra: 1 } }, { ...g, genesis: {} }, { ...g, genesis: { topic: ' lead' } }, { ...g, genesis: { topic: '' } }, { ...g, tid: 5 }, { ...g, extra: 1 }, { ...g, expiresAt: new Date(Date.parse(g.createdAt) + MAX_GENESIS_EXPIRY_MS + 5000).toISOString() }]) assert.ok(grantProblems(bad).length > 0, JSON.stringify(bad).slice(0, 80));
  for (const bad of [{ ...g, tid: 'ab'.repeat(32) }, plain, { ...g, unattended: un }, { ...g, genesis: { topic: 'x', extra: 1 } }, { ...g, genesis: {} }, { ...g, genesis: { topic: ' lead' } }, { ...g, tid: 5 }, { ...g, extra: 1 }]) assert.equal(sv(sch, pf(bad)), false, JSON.stringify(bad).slice(0, 80));
  assert.ok(policyProblems({ v: 2, grants: [g], extra: 1 }).length);
  const E = (...a) => w.cli('allow', '--peer', PEER, ...a); assert.equal(w.cli('revoke', '--grant', g.grantId, '--yes').code, 0);
  assert.match(E('--new-thread', '--expires', '1h').err, /--yes/); assert.match(E('--new-thread', '--yes').err, /--expires is mandatory/); assert.match(E('--new-thread', '--expires', '3h', '--yes').err, /at most 2h/);
  assert.match(E('--new-thread', '--thread', 'abcd', '--expires', '1h', '--yes').err, /exclusive/); assert.match(E('--thread', 'abcd', '--topic', 't', '--expires', '1h', '--yes').err, /--topic belongs/); assert.match(E('--new-thread', '--topic', 'bad\ttopic', '--expires', '1h', '--yes').err, /--topic/);
  const ok = E('--new-thread', '--expires', '90m', '--label', 'odin', '--yes'); assert.equal(ok.code, 0, ok.err); assert.equal(w.grant().genesis.topic, 'odin', 'the topic defaults to the label'); assert.match(E('--new-thread', '--expires', '1h', '--yes').err, /live grant already exists/);
  const w3 = await world({ authorize: [], noAllow: true }); assert.match(w3.cli('allow', '--peer', PEER, '--new-thread', '--expires', '1h', '--yes').err, /chat/);
});

await t('key-free and network-free, as BEHAVIOUR: a real `--surface send` server process serves the creating call without touching the identity file, a socket or a child process', async () => {
  const w = await world(); unlinkSync(join(w.project, '.claude/agent/identity.json')); const logf = join(w.base, 'spy.log'); writeFileSync(logf, '');
  const child = spawn(process.execPath, ['--require', join(REPO, 'test/lib/runtime-spy.cjs'), join(REPO, 'lib/a2a-mcp.mjs'), '--project', w.project, '--surface', 'send'], { env: { ...process.env, ...w.env, A2A_SPY_LOG: logf, A2A_DESKTOP_STATE_DIR: w.stateDir, A2A_PROACTIVE_WAIT_MS: '0' }, stdio: ['pipe', 'pipe', 'inherit'] });
  let out = ''; child.stdout.on('data', (d) => { out += d; }); const rpc = (id, method, params) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  rpc(1, 'initialize', {}); rpc(2, 'tools/call', { name: 'a2a_send', arguments: { text: 'first message of the thread' }, _meta: meta('turn-spy') }); child.stdin.end(); await new Promise((res) => child.on('close', res));
  const byId = Object.fromEntries(out.trim().split('\n').map((l) => JSON.parse(l)).map((l) => [l.id, l])); assert.equal(byId[2].result.isError, false, JSON.stringify(byId[2])); assert.equal(w.state(), 'submitted'); assert.equal(w.threads().length, 0);
  const spy = readFileSync(logf, 'utf-8'); assert.ok(spy.includes('a2a-wake.json')); assert.ok(!/identity\.json|signing|private[-_.]?key/i.test(spy), `no identity or key file was touched:\n${spy}`); assert.ok(!/^net /m.test(spy), 'no socket');
  const offenders = spy.split('\n').filter((x) => x.startsWith('spawn ')).filter((l) => { let e = null; try { e = JSON.parse(l.slice(6)); } catch { /* offender */ } return !(e && ((process.platform === 'darwin' && e.cmd === 'sysctl') || (process.platform === 'win32' && /powershell\.exe$/i.test(e.cmd)))); }); assert.deepEqual(offenders, [], 'no child process');
});

await t('doctor and user-mcp-check still pass with a new-thread grant, before and after the thread exists; the doctor names the journal state', async () => {
  const w = await world(); const doctor = () => { const r = spawnSync(process.execPath, [join(REPO, 'lib/a2a-doctor.mjs'), '--project', w.project, '--json'], { encoding: 'utf-8', env: process.env }); return JSON.stringify(JSON.parse(r.stdout)); };
  let d = doctor(); assert.ok(!/proactive_policy_invalid|proactive_intent_unreadable/.test(d), d.slice(0, 500)); assert.match(d, /proactive_journal/); assert.match(d, /granted/);
  await w.send({}, 'dd'); await w.run(w.drv(), 1); d = doctor(); assert.match(d, new RegExp(`sent tid ${w.j().rec.built.tid.slice(0, 8)}`));
  const ws = join(w.base, 'desk ws'); mkdirSync(join(ws, '.git'), { recursive: true }); const base = ['mcp-config', '--project', w.project, '--workspace', ws, '--state-dir', w.stateDir, '--server-name', 'a2a_proto_ab12cd34'];
  const mcp = (...a) => spawnSync(process.execPath, [join(REPO, 'lib/a2a-desktop-cli.mjs'), ...a], { encoding: 'utf-8', env: { ...process.env, ...w.env, CODEX_HOME: join(w.base, 'codex-home') } });
  assert.equal(mcp(...base, '--with-send', '--write').status, 0); assert.equal(mcp('user-mcp-check', '--project', w.project, '--workspace', ws).status, 0); assert.notEqual(mcp(...base, '--send-only', '--unattended', '--write').status, 0, 'no unattended table for a new-thread grant');
});

if (failed) { console.log(`\n${failed} FAILED`); process.exit(1); } console.log('\nall passed');
