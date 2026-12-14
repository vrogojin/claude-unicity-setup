// a2a-thread-cli.test.mjs — runtime, a2a-send thread flags, a2a-thread CLI, doctor thread section, daemon backfill marker.
// Hermetic: temp dirs, real modules, fake transport helper (test/lib/fake-helper.mjs), a stub signing helper (the real
// `sphere-helper signing-key` is exercised in one test that is skipped when node_modules is absent). No network.
//
// Run:  node test/a2a-thread-cli.test.mjs        (ONLY=<substring> filters tests)
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync, readdirSync, utimesSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { ThreadStore } from '../lib/a2a-thread-store.mjs';
import { buildMessage, validateEnvelope, outboxIdFor, LIMITS } from '../lib/a2a-thread.mjs';
import { pubkeyXOnly } from '../lib/a2a-thread-crypto.mjs';
import { openThreadRuntime, readThreadConfig, npubToHex } from '../lib/a2a-thread-runtime.mjs';
import { runCli } from '../lib/a2a-thread-cli.mjs';
import { genKey } from './lib/gen-nostr-key.mjs';
import { consumeBackfillRequest } from '../lib/sphere-daemon.mjs';
const ALLOW = { check: () => ({ ok: true, reason: null }) }; const DENY = { check: () => ({ ok: false, reason: 'recipient_not_authorized' }) };   // canSendTo test doubles (the runtime's `.check` shape)

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-thread-cli-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const ONLY = process.env.ONLY || '';
const HAVE_SDK = existsSync(join(REPO, 'node_modules', '@unicitylabs'));
let failed = 0; let skipped = 0;
async function t(name, fn) {
  if (ONLY && !name.includes(ONLY)) return;
  try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); }
}
const skip = (name, why) => { if (ONLY && !name.includes(ONLY)) return; skipped++; console.log(`  SKIP ${name} (${why})`); };

const SELF_PRIV = '11'.repeat(32); const SELF = pubkeyXOnly(SELF_PRIV);
const P1_PRIV = '22'.repeat(32); const P1 = pubkeyXOnly(P1_PRIV);
const P2 = pubkeyXOnly('33'.repeat(32)); const STRANGER = pubkeyXOnly('44'.repeat(32));

let seq = 0;
function mkProject({ thread = { enabled: true }, authorize = [P1, P2] } = {}) {
  const base = join(TMP, `p${++seq}`); const project = join(base, 'project'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + SELF }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] } }));
  const stub = join(base, 'signing-stub.mjs');
  writeFileSync(stub, `console.log(JSON.stringify({ public_key_x: '${SELF}', private_key_hex: '${SELF_PRIV}' }));\n`);
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify({ version: 1, enabled: false, harness: 'claude', workspace: (mkdirSync(join(base, 'ws'), { recursive: true }), join(base, 'ws')), thread }));
  const env = { ...process.env, CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json'), TEAM_SPHERE_HELPER: join(HERE, 'lib/fake-helper.mjs'),
    A2A_THREAD_SIGNING_HELPER: stub, FAKE_HELPER_LOG: join(base, 'sent.jsonl'), FAKE_HELPER_COUNT: join(base, 'sent.count'), FAKE_HELPER_FAIL_FIRST: '0' };
  const reg = (...a) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env });
  authorize.forEach((pk, i) => { reg('upsert-pending', '--pubkey', pk, '--name', `peer-${i + 1}`, '--intro', 'hi'); reg('authorize', pk, 'chat'); });
  const P = { base, project, env, reg, ib: new Inbox(inboxRootFor(project)), store: new ThreadStore(inboxRootFor(project)),
    send: (args, input = '') => spawnSync('node', [join(REPO, 'lib/a2a-send.mjs'), '--project', project, ...args], { env, encoding: 'utf-8', input, timeout: 60000 }),
    doctor: () => { const r = spawnSync('node', [join(REPO, 'lib/a2a-doctor.mjs'), '--project', project, '--json'], { env, encoding: 'utf-8', timeout: 60000 }); return { code: r.status, rep: JSON.parse(r.stdout || '{}') }; },
    sent: () => (existsSync(env.FAKE_HELPER_LOG) ? readFileSync(env.FAKE_HELPER_LOG, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
  return P;
}
// in-process CLI call with captured output; env applied to process.env for the duration (fake helper etc.)
async function cli(P, ...args) {
  const out = []; const err = []; const saved = { ...process.env };
  Object.assign(process.env, P.env);
  try { const code = await runCli([...args, '--project', P.project], { out: (s) => out.push(s), err: (s) => err.push(s) }); return { code, out: out.join('\n'), err: err.join('\n') }; }
  finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
}
// A peer-authored genesis (+ optional child) stored directly, as the service would have after ingesting live DMs.
function seedPeerThread(P, { missingParent = false } = {}) {
  const g = buildMessage({ privHex: P1_PRIV, kind: 'a2a.message', topic: 'seeded', participants: [P1, SELF].sort(), to: [SELF], ts: 1000, text: 'genesis from peer' });
  const gv = validateEnvelope(g.json); assert.ok(gv.ok);
  P.store.putThreadMeta(g.tid, { topic: 'seeded', participants: gv.msg.participants, author: P1, ts: 1000 });
  P.store.putMessage(gv.msg, g.json, { route: 'live', receivedAt: 1000 });
  let c = null;
  if (missingParent) {
    const ghost = 'ab'.repeat(32);
    c = buildMessage({ privHex: P1_PRIV, kind: 'a2a.message', tid: g.tid, to: [SELF], parents: [g.mid, ghost].sort(), ts: 2000, text: 'child citing a lost parent' });
    const cv = validateEnvelope(c.json); assert.ok(cv.ok);
    P.store.putMessage(cv.msg, c.json, { route: 'live', receivedAt: 2000 });
  }
  return { tid: g.tid, genesis: g, child: c };
}

console.log('a2a-thread-cli');

// ---------------------------------------------------------------- runtime
await t('readThreadConfig: defaults, enabled only when true, overrides merged', async () => {
  const P = mkProject({ thread: { gapTimeoutSec: 5 } });
  const c = readThreadConfig(P.project);
  assert.equal(c.enabled, false); assert.equal(c.gapTimeoutSec, 5); assert.equal(c.catchUpSec, 3600); assert.equal(c.receiptWaitSec, 90); assert.equal(c.contextMessages, 8);
  const none = join(TMP, 'noconf'); mkdirSync(none, { recursive: true });
  assert.equal(readThreadConfig(none).enabled, false);
});

await t('npubToHex decodes the published NIP-19 vector (KAT), a generated npub, and rejects a corrupted checksum / wrong prefix', () => {
  // The first three lines are the public NIP-19 spec example (not anyone's identity); allowlisted by hash in tools/scrub-allowlist.json.
  const KAT = 'npub10elfcs4fr0l0r8af98jlmgdh9c8tcxjvz9qkw038js35mp4dma8qzvjptg';
  assert.equal(npubToHex(KAT), '7e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4e');
  assert.equal(npubToHex(KAT.slice(0, -1) + 'q'), null);
  assert.equal(npubToHex('nsec1' + KAT.slice(5)), null);
  const k = genKey(); const last = k.npub.slice(-1); const bad = k.npub.slice(0, -1) + (last === 'q' ? 'p' : 'q');
  assert.equal(npubToHex(k.npub), k.pubHex);
  assert.equal(npubToHex(bad), null);
  assert.equal(npubToHex(k.nsec), null);
});

await t('runtime opens: selfHex strips 02/03, key from helper, registry adapter, enabled flag', async () => {
  const P = mkProject({ authorize: [P1] });
  Object.assign(process.env, P.env);
  const rt = await openThreadRuntime({ project: P.project, helper: P.env.A2A_THREAD_SIGNING_HELPER, requireSigning: true });
  assert.equal(rt.selfHex, SELF); assert.equal(rt.privHex, SELF_PRIV); assert.equal(rt.enabled, true);
  assert.deepEqual(rt.registry.status(P1), { authorized: true, caps: ['chat'] });
  assert.deepEqual(rt.registry.status(STRANGER), { authorized: false, caps: [] });
  assert.equal(typeof rt.svc.createMessage, 'function');
  rt.close();
});

await t('runtime: signing failure -> privHex null (throws only when requireSigning)', async () => {
  const P = mkProject();
  const bad = join(P.base, 'bad-helper.mjs'); writeFileSync(bad, 'process.exit(1);\n');
  const rt = await openThreadRuntime({ project: P.project, helper: bad });
  assert.equal(rt.privHex, null);
  await assert.rejects(() => openThreadRuntime({ project: P.project, helper: bad, requireSigning: true }), /signing-key/);
  const wrong = join(P.base, 'wrong.mjs'); writeFileSync(wrong, `console.log(JSON.stringify({ public_key_x: '${P1}', private_key_hex: '${SELF_PRIV}' }));\n`);
  await assert.rejects(() => openThreadRuntime({ project: P.project, helper: wrong, requireSigning: true }), /does not match/);
  const ro = await openThreadRuntime({ project: P.project, helper: bad, signing: false });
  assert.equal(ro.privHex, null);
});

if (HAVE_SDK) await t('runtime: real sphere-helper create-identity + signing-key', async () => {
  const P = mkProject();
  const id = JSON.parse(execFileSync('node', [join(REPO, 'lib/sphere-helper.mjs'), 'create-identity'], { encoding: 'utf-8', env: { ...process.env, NODE_PATH: join(REPO, 'node_modules') } }));
  writeFileSync(join(P.project, '.claude/agent/identity.json'), JSON.stringify(id));
  const rt = await openThreadRuntime({ project: P.project, helper: join(REPO, 'lib/sphere-helper.mjs'), requireSigning: true });
  assert.equal(rt.selfHex, id.public_key.slice(2)); assert.match(rt.privHex, /^[0-9a-f]{64}$/); assert.equal(pubkeyXOnly(rt.privHex), rt.selfHex);
  assert.equal(npubToHex(id.npub), rt.selfHex);
}); else skip('runtime: real sphere-helper create-identity + signing-key', 'node_modules missing');

// ---------------------------------------------------------------- a2a-send flags
await t('a2a-send: legacy invocation (no thread flags) unchanged: --to required, message empty', () => {
  const P = mkProject();
  const r = P.send([], 'hi'); assert.equal(r.status, 1); assert.match(r.stderr, /--to is required/);
  const r2 = P.send(['--to', P1], '   '); assert.equal(r2.status, 1); assert.match(r2.stderr, /empty message/);
});

await t('a2a-send: thread flag validation (topic, recipients, disabled, unauthorized, unknown thread)', () => {
  const P = mkProject();
  let r = P.send(['--new-thread', '--to', 'peer-1', '--text', 'x']); assert.equal(r.status, 2); assert.match(r.stderr, /requires --topic/);
  r = P.send(['--new-thread', '--topic', 'T', '--text', 'x']); assert.equal(r.status, 2); assert.match(r.stderr, /requires --to/);
  r = P.send(['--new-thread', '--topic', 'T', '--to', 'nobody-here', '--text', 'x']); assert.equal(r.status, 2); assert.match(r.stderr, /cannot resolve/);
  r = P.send(['--new-thread', '--topic', 'T', '--to', STRANGER, '--text', 'x']); assert.equal(r.status, 2); assert.match(r.stderr, /not an authorized peer/);
  r = P.send(['--new-thread', '--topic', 'T', '--to', 'peer-1', '--cc', STRANGER, '--text', 'x']); assert.equal(r.status, 2); assert.match(r.stderr, /not an authorized peer/);
  r = P.send(['--thread', 'abcdef', '--to', 'peer-1', '--text', 'x']); assert.equal(r.status, 3);
  r = P.send(['--new-thread', '--topic', 'T', '--to', 'peer-1', '--text', '  ']); assert.equal(r.status, 2); assert.match(r.stderr, /empty message/);
  const off = mkProject({ thread: { enabled: false } });
  r = off.send(['--new-thread', '--topic', 'T', '--to', 'peer-1', '--text', 'x']); assert.equal(r.status, 2); assert.match(r.stderr, /threads are disabled.*a2a-wake\.json/);
  assert.equal(P.sent().length, 0); assert.equal(off.sent().length, 0);
});

await t('a2a-send --new-thread: persists message + manifest + one outbox record per recipient (self excluded); sends; ledger', () => {
  const P = mkProject();
  P.store.setPeer(P1, { capable: true }); P.store.setPeer(P2, { capable: true });
  // self given explicitly in --to must not become a recipient
  const r = P.send(['--new-thread', '--topic', 'Plan', '--to', `peer-1,${SELF}`, '--cc', 'peer-2', '--text', 'hello team']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.match(out.tid, /^[0-9a-f]{64}$/); assert.equal(out.mid, out.tid); assert.equal(out.topic, 'Plan');
  assert.deepEqual(out.recipients.map((x) => x.to).sort(), [P1, P2].sort()); assert.ok(out.recipients.every((x) => x.relayAccepted && x.relayEventId));
  assert.deepEqual(out.merges, []);
  // store: message, manifest (both recipients, relay_accepted), meta
  assert.ok(P.store.hasMessage(out.tid, out.mid));
  const man = P.store.getOutManifest(out.tid, out.mid);
  assert.deepEqual(Object.keys(man.state).sort(), [P1, P2].sort()); assert.ok(Object.values(man.state).every((s) => s.state === 'relay_accepted'));
  // outbox: exactly one record per recipient, id = sha256(mid|to)[:32], identical signed bytes, state sent
  const ob = P.ib.outboxList();
  assert.equal(ob.length, 2);
  for (const o of ob) { assert.equal(o.id, outboxIdFor(out.mid, o.to)); assert.equal(o.state, 'sent'); assert.equal(o.kind, 'thread-msg'); assert.equal(o.body, man.json); assert.equal(o.convId, out.tid); assert.equal(o.msgId, out.mid); assert.ok(o.relayEventId); }
  assert.ok(validateEnvelope(man.json, { transportSender: SELF }).ok);
  // ledger per recipient
  for (const o of ob) {
    const l = P.ib.outboundGet(o.id);
    assert.ok(l.stages.publish_attempted && l.stages.relay_accepted); assert.equal(l.to, o.to); assert.equal(l.convId, out.tid); assert.equal(l.sent, 'hello team'); assert.equal(l.relayEventId, o.relayEventId);
  }
  // transport really got identical bytes, to each recipient
  const sent = P.sent(); assert.equal(sent.length, 2); assert.ok(sent.every((s) => s.body === man.json));
  assert.ok(!r.stderr.includes('hello team'));
});

await t('a2a-send --thread --reply-to: reply persisted, parents/re set, recipients exclude self; prefix resolution', () => {
  const P = mkProject();
  P.store.setPeer(P1, { capable: true }); P.store.setPeer(P2, { capable: true });
  const g = JSON.parse(P.send(['--new-thread', '--topic', 'T', '--to', 'peer-1,peer-2', '--text', 'first']).stdout);
  const r = P.send(['--thread', g.tid.slice(0, 10), '--reply-to', g.mid.slice(0, 8), '--to', 'peer-1', '--text', 'second']);
  assert.equal(r.status, 0, r.stderr);
  const o = JSON.parse(r.stdout);
  assert.equal(o.tid, g.tid); assert.ok(!o.recipients.some((x) => x.to === SELF)); assert.equal(o.recipients.length, 2);
  const man = P.store.getOutManifest(g.tid, o.mid); const env = JSON.parse(man.json);
  assert.deepEqual(env.thread.parents, [g.mid]); assert.equal(env.thread.re, g.mid); assert.deepEqual(env.thread.to, [P1]);
  assert.equal(P.ib.outboxList().length, 4);
  // unknown reply target / ambiguous-free errors
  const bad = P.send(['--thread', g.tid, '--reply-to', 'ffffffff', '--text', 'x']); assert.equal(bad.status, 2); assert.match(bad.stderr, /no such message/);
  const noto = P.send(['--thread', g.tid, '--text', 'x']); assert.equal(noto.status, 2); assert.match(noto.stderr, /needs --to or --reply-to/);
});

await t('a2a-send: relay failure leaves the outbox pending, ledger publish_failed, manifest pending, exit 2; resend sends identical bytes without new records', async () => {
  const P = mkProject();
  P.store.setPeer(P1, { capable: true }); P.store.setPeer(P2, { capable: true });
  P.env.FAKE_HELPER_FAIL_FIRST = '1';          // first send fails, second succeeds
  const r = P.send(['--new-thread', '--topic', 'Flaky', '--to', 'peer-1,peer-2', '--text', 'try me']);
  assert.equal(r.status, 2);
  const out = JSON.parse(r.stdout);
  const bad = out.recipients.filter((x) => !x.relayAccepted); const good = out.recipients.filter((x) => x.relayAccepted);
  assert.equal(bad.length, 1); assert.equal(good.length, 1); assert.ok(bad[0].error);
  const ob = P.ib.outboxList(); assert.equal(ob.length, 2);
  const failedRec = ob.find((o) => o.to === bad[0].to);
  assert.equal(failedRec.state, 'pending'); assert.equal(failedRec.attempts, 1); assert.ok(failedRec.lastError);
  assert.ok(P.ib.outboundGet(failedRec.id).stages.publish_failed);
  const man = P.store.getOutManifest(out.tid, out.mid);
  assert.equal(man.state[bad[0].to].state, 'pending'); assert.equal(man.state[good[0].to].state, 'relay_accepted');
  const pend = await cli(P, 'pending', '--json'); assert.equal(pend.code, 0);
  const pj = JSON.parse(pend.out).pending; assert.equal(pj.length, 2);   // relay_accepted pairs stay outstanding until a receipt
  assert.deepEqual(pj.filter((x) => x.state === 'pending').map((x) => x.recipient), [bad[0].to]);
  // resend
  P.env.FAKE_HELPER_FAIL_FIRST = '0';
  const rs = await cli(P, 'resend', '--json'); assert.equal(rs.code, 0, rs.err);
  const rj = JSON.parse(rs.out); assert.equal(rj.resent.length, 1); assert.equal(rj.resent[0].relayAccepted, true);
  const after = P.ib.outboxList(); assert.equal(after.length, 2); assert.ok(after.every((o) => o.state === 'sent'));
  assert.equal(P.store.getOutManifest(out.tid, out.mid).state[bad[0].to].state, 'relay_accepted');
  const bodies = P.sent().map((s) => s.body); assert.equal(new Set(bodies).size, 1);
  const again = await cli(P, 'resend', '--json'); assert.equal(JSON.parse(again.out).resent.length, 0);
});

await t('claim: a running worker pump is not double-sent (state sending is skipped; stale claim is recoverable)', async () => {
  const { claimOutbox } = await import('../lib/a2a-thread-runtime.mjs');
  const P = mkProject();
  const id = 'c'.repeat(32);
  P.ib.outboxPut({ id, kind: 'thread-msg', to: P1, convId: 'a'.repeat(64), msgId: 'b'.repeat(64), body: '{}' });
  assert.ok(claimOutbox(P.ib, id)); assert.equal(P.ib.outboxList((o) => o.state === 'pending').length, 0);
  assert.equal(claimOutbox(P.ib, id), null);                                   // second claimer loses
  // a LIVE same-host sender (this process) that went quiet for 10 minutes keeps its claim: age alone does not prove a crash
  P.ib.outboxUpdate(id, (x) => { x.sendingAt = Date.now() - 10 * 60 * 1000; return x; });
  assert.equal(claimOutbox(P.ib, id), null, 'live holder is not stolen from on age alone');
  // ...unless it has been silent for over an hour (hung)
  P.ib.outboxUpdate(id, (x) => { x.sendingAt = Date.now() - 2 * 3600 * 1000; return x; });
  assert.ok(claimOutbox(P.ib, id), 'a holder silent for over an hour is considered hung');
  // crashed sender (dead pid on this host) or a claim without identity: reclaimable after CLAIM_STALE_MS
  P.ib.outboxUpdate(id, (x) => { x.sendingAt = Date.now() - 10 * 60 * 1000; x.claimPid = 999999; return x; });
  assert.ok(claimOutbox(P.ib, id), 'dead pid: reclaimable');
  P.ib.outboxUpdate(id, (x) => { x.sendingAt = Date.now() - 10 * 60 * 1000; delete x.claimPid; delete x.claimHost; return x; });
  assert.ok(claimOutbox(P.ib, id), 'claim without identity (older build): reclaimable by age');
});

await t('a record owned by another LIVE sender is reported queued (exit 0), not failed; a stuck/other state is still an error', async () => {
  const { sendOutboxIds, claimOutbox } = await import('../lib/a2a-thread-runtime.mjs');
  const P = mkProject(); const id = 'd'.repeat(32);
  P.ib.outboxPut({ id, kind: 'thread-msg', to: P1, convId: 'a'.repeat(64), msgId: 'b'.repeat(64), body: '{}' });
  assert.ok(claimOutbox(P.ib, id));                                            // the worker pump got there first and is sending
  const rt = { inbox: P.ib, store: { markRecipient() {} }, project: null };
  const r = await sendOutboxIds({ rt, ids: [id], helper: 'x', identityFile: 'x', relays: [], canSendTo: ALLOW, send: async () => { throw new Error('must not send'); } });
  assert.equal(r.length, 1); assert.equal(r[0].relayAccepted, false); assert.equal(r[0].queued, true); assert.ok(!r[0].error, 'not an error');
  P.ib.outboxUpdate(id, (x) => { x.state = 'failed'; return x; });
  const r2 = await sendOutboxIds({ rt, ids: [id], helper: 'x', identityFile: 'x', relays: [], canSendTo: ALLOW, send: async () => { throw new Error('must not send'); } });
  assert.match(r2[0].error || '', /not_claimable:failed/);
});

await t('send-time authorization: CLI resend never transmits to a recipient revoked since queueing; re-authorizing re-arms it', async () => {
  const P = mkProject({ authorize: [P1] });
  P.store.setPeer(P1, { capable: true });
  P.env.FAKE_HELPER_FAIL_FIRST = '1';
  const r = P.send(['--new-thread', '--topic', 'Revoke', '--to', 'peer-1', '--text', 'queued then revoked']);
  assert.equal(r.status, 2); const out = JSON.parse(r.stdout);
  assert.equal(P.sent().length, 1);                                         // the one failed attempt
  P.reg('deny', P1);                                                        // revoked while the record sits pending
  P.env.FAKE_HELPER_FAIL_FIRST = '0';
  const rs = await cli(P, 'resend', '--json');
  assert.equal(rs.code, 2); const rj = JSON.parse(rs.out);
  assert.equal(rj.resent[0].relayAccepted, false); assert.equal(rj.resent[0].error, 'recipient_not_authorized');
  assert.equal(P.sent().length, 1, 'nothing more was transmitted');
  const o = P.ib.outboxList()[0]; assert.equal(o.state, 'held'); assert.equal(o.lastError, 'recipient_not_authorized');
  assert.ok(['held', 'failed'].includes(P.store.getOutManifest(out.tid, out.mid).state[P1].state), 'manifest recipient held (failed on a store without the state)');
  const again = await cli(P, 'resend', '--json'); assert.equal(again.code, 2); assert.equal(P.sent().length, 1);
  P.reg('authorize', P1, 'chat', '--owner');                                // owner re-authorizes: the held record can now be re-sent
  const ok = await cli(P, 'resend', '--json'); assert.equal(ok.code, 0, ok.err + ok.out);
  assert.equal(P.sent().length, 2); assert.equal(P.ib.outboxList()[0].state, 'sent');
});

await t('send-time authorization: sendOutboxRecord with a refusing canSendTo holds the record and never calls send (direct runtime API)', async () => {
  const { sendOutboxRecord, claimOutbox } = await import('../lib/a2a-thread-runtime.mjs');
  const P = mkProject({ authorize: [] });
  const id = 'd'.repeat(32); P.ib.outboxPut({ id, kind: 'thread-msg', to: P1, convId: 'a'.repeat(64), msgId: 'b'.repeat(64), body: '{}' });
  const o = claimOutbox(P.ib, id); let called = 0;
  const r = await sendOutboxRecord({ inbox: P.ib, store: P.store, o, helper: 'x', identityFile: 'x', relays: ['x'], send: async () => { called++; return { ok: true, eventId: 'e'.repeat(64) }; }, canSendTo: DENY });
  assert.equal(called, 0); assert.equal(r.held, true); assert.equal(P.ib.outboxList()[0].state, 'held');
  // legacy kinds are not gated
  const id2 = 'e'.repeat(32); P.ib.outboxPut({ id: id2, kind: 'receipt', to: P1, convId: 'c', msgId: 'm', body: '{}' });
  const o2 = claimOutbox(P.ib, id2);
  const r2 = await sendOutboxRecord({ inbox: P.ib, store: P.store, o: o2, helper: 'x', identityFile: 'x', relays: ['x'], send: async () => ({ ok: true, eventId: 'e'.repeat(64) }), canSendTo: DENY });
  assert.equal(r2.relayAccepted, true);
});

await t('claim protocol: claimed record carries sendingAt + claimToken; an outbound-SIF hold is never re-armed by resend states', async () => {
  const { claimOutbox, CLAIM_STALE_MS } = await import('../lib/a2a-thread-runtime.mjs');
  const P = mkProject();
  const id = 'f'.repeat(32); P.ib.outboxPut({ id, kind: 'reply', to: P1, convId: 'c', msgId: 'm', body: '{}' });
  const o = claimOutbox(P.ib, id); assert.equal(o.state, 'sending'); assert.ok(o.sendingAt > 0); assert.match(o.claimToken, /^[0-9a-f]{16}$/);
  assert.equal(CLAIM_STALE_MS, 120000);
  const id2 = '9'.repeat(32); P.ib.outboxPut({ id: id2, kind: 'reply', to: P1, convId: 'c', msgId: 'm', body: '{}' });
  P.ib.outboxUpdate(id2, (x) => { x.state = 'held'; x.lastError = 'outbound_sif_quarantine'; return x; });
  assert.equal(claimOutbox(P.ib, id2, { states: ['pending', 'failed', 'held'] }), null);
});

// ---------------------------------------------------------------- CLI
await t('CLI: usage errors and not-found exit codes', async () => {
  const P = mkProject();
  assert.equal((await cli(P)).code, 2); assert.equal((await cli(P, 'bogus')).code, 2);
  assert.equal((await cli(P, 'show')).code, 2); assert.equal((await cli(P, 'show', 'zz')).code, 2);
  assert.equal((await cli(P, 'show', 'abcdef')).code, 3); assert.equal((await cli(P, 'verify', 'abcdef')).code, 3);
  assert.equal((await cli(P, 'gaps', 'abcdef')).code, 3); assert.equal((await cli(P, 'peer', P1)).code, 2);
  assert.equal((await cli(P, 'peer', 'nobody', '--capable')).code, 3);
  assert.equal((await cli(P, 'list')).code, 0); assert.match((await cli(P, 'list')).out, /no threads/);
  assert.equal((await cli(P, 'pending')).code, 0);
});

await t('CLI list/show/gaps/verify on a seeded thread with a lost parent; --text only on request', async () => {
  const P = mkProject();
  const s = seedPeerThread(P, { missingParent: true });
  const l = JSON.parse((await cli(P, 'list', '--json')).out).threads;
  assert.equal(l.length, 1); assert.equal(l[0].tid, s.tid); assert.equal(l[0].messages, 2); assert.equal(l[0].gaps, 1); assert.equal(l[0].topic, 'seeded');
  const sh = await cli(P, 'show', s.tid.slice(0, 6)); assert.equal(sh.code, 0);
  assert.match(sh.out, /genesis/); assert.match(sh.out, /gap:1/); assert.match(sh.out, /MISSING/); assert.ok(!sh.out.includes('genesis from peer'));
  const shj = JSON.parse((await cli(P, 'show', s.tid, '--json', '--text')).out);
  assert.equal(shj.messages.length, 2); assert.equal(shj.messages[0].mid, s.genesis.mid); assert.equal(shj.messages[0].text, 'genesis from peer');
  assert.equal(shj.messages[0].state, 'not_delivered'); assert.deepEqual(shj.heads, [s.child.mid]); assert.equal(shj.gaps[0].mid, 'ab'.repeat(32));
  const long = buildMessage({ privHex: P1_PRIV, kind: 'a2a.message', tid: s.tid, to: [SELF], parents: [s.child.mid], ts: 3000, text: 'x'.repeat(500) + '\nline2\u0007' });
  P.store.putMessage(validateEnvelope(long.json).msg, long.json, {});
  const ex = JSON.parse((await cli(P, 'show', s.tid, '--json', '--text')).out).messages.find((m) => m.mid === long.mid);
  assert.equal(ex.text.length, 200); assert.ok(!/[\n\u0007]/.test(ex.text));
  const gp = JSON.parse((await cli(P, 'gaps', '--json')).out).gaps;
  assert.equal(gp.length, 1); assert.equal(gp[0].mid, 'ab'.repeat(32)); assert.ok(gp[0].citedBy.includes(s.child.mid)); assert.equal(gp[0].lost, false);
  P.store.savePlaceholders(s.tid, { ['ab'.repeat(32)]: { firstReferencedAt: 2500, lostAt: 9000, citedBy: [s.child.mid] } });
  const gp2 = JSON.parse((await cli(P, 'gaps', s.tid, '--json')).out).gaps[0]; assert.equal(gp2.lost, true); assert.equal(gp2.firstReferencedAt, 2500);
  const v = await cli(P, 'verify', s.tid, '--json'); assert.equal(v.code, 0, v.out); assert.equal(JSON.parse(v.out).checked, 3);
});

await t('CLI verify reports a tampered stored message (exit 4) and never writes', async () => {
  const P = mkProject();
  const s = seedPeerThread(P);
  const f = join(inboxRootFor(P.project), 'threads', s.tid, 'msgs', `${s.genesis.mid}.json`);
  const rec = JSON.parse(readFileSync(f, 'utf-8')); rec.raw = rec.raw.replace('genesis from peer', 'genesis from PEER'); writeFileSync(f, JSON.stringify(rec));
  const before = readFileSync(f, 'utf-8');
  const v = await cli(P, 'verify', s.tid, '--json'); assert.equal(v.code, 4);
  const j = JSON.parse(v.out); assert.equal(j.ok, false); assert.match(j.problems[0].problem, /invalid:/);
  assert.equal(readFileSync(f, 'utf-8'), before);
});

await t('CLI peer --capable/--legacy persists via the store; show reflects own messages as "own"', async () => {
  const P = mkProject();
  const r = await cli(P, 'peer', 'peer-1', '--capable', '--json'); assert.equal(r.code, 0); assert.equal(JSON.parse(r.out).capable, true);
  assert.equal(P.store.getPeer(P1).capable, true);
  assert.equal(JSON.parse((await cli(P, 'peer', P1, '--legacy', '--json')).out).capable, false);
  assert.equal(P.store.getPeer(P1).capable, false);
  const sent = JSON.parse(P.send(['--new-thread', '--topic', 'own', '--to', 'peer-1', '--text', 'mine']).stdout);
  const shj = JSON.parse((await cli(P, 'show', sent.tid, '--json')).out);
  assert.equal(shj.messages[0].state, 'own'); assert.ok(shj.messages[0].flags.includes('own'));
});

await t('wrapper a2a-thread.sh: syntax, usage exit 2, list via real CLI', () => {
  const P = mkProject();
  execFileSync('bash', ['-n', join(REPO, 'claude_conf/hooks/a2a-thread.sh')]);
  const run = (...a) => spawnSync('bash', [join(P.project, '.claude/hooks/a2a-thread.sh'), ...a], { env: { ...P.env, TEAM_SPHERE_HELPER: join(REPO, 'lib/sphere-helper.mjs') }, encoding: 'utf-8' });
  assert.equal(run('bogus').status, 2);
  const l = run('list', '--json'); assert.equal(l.status, 0, l.stderr); assert.deepEqual(JSON.parse(l.stdout).threads, []);
});

// ---------------------------------------------------------------- doctor
await t('doctor: thread section, degraded codes, queue_stalled ignores thread-held records', () => {
  const P = mkProject({ thread: { enabled: true } });
  writeFileSync(join(P.project, '.claude/agent/a2a-wake.json'), JSON.stringify({ version: 1, enabled: true, harness: 'claude', workspace: (mkdirSync(join(P.base, 'ws'), { recursive: true }), join(P.base, 'ws')), thread: { enabled: true }, claude: {} }));
  // no threads dir content yet -> no thread section noise
  let d = P.doctor(); assert.ok(!d.rep.threads || d.rep.threads.threads === 0);
  // a pending recipient older than 5 min + a restricted thread (participant revoked afterwards)
  P.store.setPeer(P1, { capable: true });
  const sent = JSON.parse(P.send(['--new-thread', '--topic', 'D', '--to', 'peer-1', '--text', 'x'], '').stdout || '{}');
  const flaky = mkProject();   // separate: need a pending pair
  flaky.env.FAKE_HELPER_FAIL_FIRST = '9';
  const f = JSON.parse(flaky.send(['--new-thread', '--topic', 'F', '--to', 'peer-1', '--text', 'x']).stdout);
  const mf = join(inboxRootFor(flaky.project), 'threads', f.tid, 'out', `${f.mid}.json`);
  const man = JSON.parse(readFileSync(mf, 'utf-8')); for (const s of Object.values(man.state)) s.since = Date.now() - 10 * 60 * 1000; writeFileSync(mf, JSON.stringify(man));
  writeFileSync(join(flaky.project, '.claude/agent/a2a-wake.json'), JSON.stringify({ version: 1, enabled: true, harness: 'claude', workspace: (mkdirSync(join(flaky.base, 'ws'), { recursive: true }), join(flaky.base, 'ws')), thread: { enabled: true }, claude: {} }));
  const fd = flaky.doctor();
  const code = (rep, c) => (rep.status ? (rep.degraded || []) : []).concat(rep.down || []).find((x) => x.code === c);
  assert.ok(fd.rep.threads, JSON.stringify(Object.keys(fd.rep))); assert.equal(fd.rep.threads.pendingRecipients, 1); assert.equal(fd.rep.threads.threads, 1);
  assert.ok(code(fd.rep, 'thread_pending_recipients'), JSON.stringify(fd.rep.degraded)); assert.ok(fd.rep.threads.oldestPendingAgeS >= 590);
  assert.match(code(fd.rep, 'thread_pending_recipients').fix, /a2a-thread\.sh resend/);
  // restricted: revoke the peer
  flaky.reg('deny', P1);
  const rd = flaky.doctor(); assert.equal(rd.rep.threads.restrictedThreads, 1); assert.ok(code(rd.rep, 'thread_restricted'));
  // ignored peer
  flaky.store.setPeer(P2, { capable: true, ignoredUntil: Date.now() + 3600000 });
  assert.ok(code(flaky.doctor().rep, 'thread_ignored_peers'));
  // lost placeholder
  flaky.store.savePlaceholders(f.tid, { ['cd'.repeat(32)]: { firstReferencedAt: 1, lostAt: 2, citedBy: [f.mid] } });
  assert.ok(code(flaky.doctor().rep, 'thread_lost_placeholders'));
  // queue_stalled: an old queued record is stalled unless it is held (nextAttemptAt in the future)
  const q = (n, held) => {
    const id = n.toString(16).padStart(64, '0');
    flaky.ib.put({ id, type: 'dm', from: P1, to: SELF, body: 'x', wrap_created_at: 1 }, { route: 'live' }); flaky.ib.stage(id, 'classified'); flaky.ib.stage(id, 'queued', { verdict: { wake: true, kind: 'a2a.message' } });
    flaky.ib.update(id, (r) => { r.stages.queued = new Date(Date.now() - 600000).toISOString(); if (held) r.nextAttemptAt = Date.now() + 60000; return r; });
  };
  q(1, true);
  assert.ok(!code(flaky.doctor().rep, 'queue_stalled'), 'held record must not count as stalled');
  q(2, false);
  assert.ok(code(flaky.doctor().rep, 'queue_stalled'));
  void sent; void d;
});

await t('doctor: thread feature disabled -> no thread section', () => {
  const P = mkProject({ thread: { enabled: false } });
  const d = P.doctor(); assert.equal(d.rep.threads, undefined);
});

await t('doctor reports which framework release this clone is (package.json version, optional git revision)', () => {
  const d = JSON.parse(spawnSync('node', [join(REPO, 'lib/a2a-doctor.mjs'), '--project', mkProject().project, '--json'], { encoding: 'utf-8', timeout: 60000 }).stdout || '{}');
  assert.match(d.version.release, /^\d+\.\d+\.\d+$/); assert.equal(d.version.release, JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf-8')).version);
});

// ---------------------------------------------------------------- daemon backfill marker
await t('consumeBackfillRequest: takes marker atomically, validates since, rate-limits, never throws', () => {
  const root = join(TMP, 'bf'); mkdirSync(join(root, 'threads'), { recursive: true });
  const marker = join(root, 'threads', 'backfill-request.json');
  const now = 1_800_000_000_000; const nowS = now / 1000; const state = { lastAt: 0 };
  const put = (o) => writeFileSync(marker, JSON.stringify(o));
  assert.equal(consumeBackfillRequest({ a2aRoot: root, now, state }), null);                         // nothing pending
  put({ since: nowS - 3600, requestedAt: now });
  assert.deepEqual(consumeBackfillRequest({ a2aRoot: root, now, state }), { since: nowS - 3600 });
  assert.ok(!existsSync(marker)); assert.ok(existsSync(`${marker}.taken`));
  put({ since: nowS - 7200, requestedAt: now });
  assert.equal(consumeBackfillRequest({ a2aRoot: root, now: now + 10000, state }), null);           // rate-limited...
  assert.ok(existsSync(marker), 'rate-limited marker is left for the next tick');
  assert.deepEqual(consumeBackfillRequest({ a2aRoot: root, now: now + 31000, state }), { since: nowS - 7200 });
  const later = now + 100000;
  for (const bad of [{ since: nowS + 1000 + 100 }, { since: (later / 1000) - 9 * 86400 }, { since: 'x' }, { since: 1.5 }, { since: -5 }, {}]) {
    put(bad); assert.equal(consumeBackfillRequest({ a2aRoot: root, now: later, state: { lastAt: 0 } }), null, JSON.stringify(bad)); assert.ok(!existsSync(marker));
  }
  writeFileSync(marker, '{not json'); assert.equal(consumeBackfillRequest({ a2aRoot: root, now: later, state: { lastAt: 0 } }), null); assert.ok(!existsSync(marker));
  put({ since: later / 1000 - 8 * 86400 + 60 }); assert.ok(consumeBackfillRequest({ a2aRoot: root, now: later, state: { lastAt: 0 } }));   // inside the 8-day window
  assert.equal(consumeBackfillRequest({ a2aRoot: join(TMP, 'does-not-exist'), now, state: { lastAt: 0 } }), null);
});

// ---- size limits: derived from the REAL NIP-17 double-wrap ceiling, not a bare number comparison ----
// A body is JSON-escaped into the rumor, NIP-44-padded, base64'd into the seal (x4/3), then NIP-44 encrypted AGAIN into the gift wrap
// whose plaintext must stay <= 65535. Measured with the SDK: wrap succeeds iff wireBytes(body) <= 40684 (fixtures/nip17-wrap.mjs).
// So 65535 / ~1.33 (+ padding steps) leaves ~40 KB of usable body; the envelope limit (30000 B) and the batch limit (34000 B) keep a margin.
const { realWrap, analyticWraps } = await import('./fixtures/nip17-wrap.mjs');
const wraps = async (body) => { const r = await realWrap(body); return r ? r.ok : analyticWraps(Buffer.byteLength(JSON.stringify(body)) - 2); };   // SDK when installed, analytic model otherwise
await t('size limits (CLI): limits sit below the measured NIP-17 ceiling; what the CLI accepts always wraps, what it refuses would not (or breaks the margin)', async () => {
  assert.equal(LIMITS.MAX_ENVELOPE_BYTES, 30000); assert.equal(LIMITS.MAX_BATCH_BYTES, 34000);
  const send = (text) => { const P = mkProject({ authorize: [P1] }); P.store.setPeer(P1, { capable: true }); const r = P.send(['--new-thread', '--topic', 'Size', '--to', 'peer-1'], text); return { P, r }; };
  // (a) maximum-length ASCII text: ~17 KB envelope, accepted, and the bytes that went to the relay really wrap
  { const { P, r } = send('a'.repeat(16000)); assert.equal(r.status, 0, r.stderr + r.stdout);
    const body = P.sent()[0].body; assert.ok(Buffer.byteLength(body) <= LIMITS.MAX_ENVELOPE_BYTES); assert.equal(await wraps(body), true, 'accepted body wraps'); }
  // (b) 9,000 CJK chars (3 B each = 27 KB text, ~28.5 KB envelope) is still inside the 30,000 B limit and wraps
  { const { P, r } = send('字'.repeat(9000)); assert.equal(r.status, 0, r.stderr + r.stdout);
    const body = P.sent()[0].body; assert.ok(Buffer.byteLength(body) <= LIMITS.MAX_ENVELOPE_BYTES && Buffer.byteLength(body) > 27000); assert.equal(await wraps(body), true); }
  // (c) 16,000 CJK chars (48 KB text) is refused by the CLI, and that body could NOT have been wrapped (48 KB > the 40,684 B measured cliff)
  { const text = '字'.repeat(16000); const { P, r } = send(text); assert.notEqual(r.status, 0); assert.match(r.stderr + r.stdout, /too_large/); assert.equal(P.sent().length, 0, 'nothing reached the relay');
    assert.equal(await wraps(JSON.stringify({ a2a: 1, text })), false, 'the refused size genuinely exceeds the real wrap ceiling'); }
  // (d) the refusal fires BEFORE the ceiling: a 10,500-CJK-char envelope (~33 KB) would still wrap (< 40,684) but is refused to keep the margin
  { const text = '字'.repeat(10500); const { P, r } = send(text); assert.notEqual(r.status, 0); assert.match(r.stderr + r.stdout, /too_large/);
    assert.equal(await wraps(JSON.stringify({ a2a: 1, text })), true, 'still wrappable: the limit deliberately keeps a >= 2 KB margin below the cliff'); assert.equal(P.sent().length, 0); }
});

await t('held re-arm (CLI): resend leaves a held recipient untouched (no claim, no send) until canSendTo(to) is true, then re-arms it; found via its outbox record even when the store no longer lists it', async () => {
  const P = mkProject({ authorize: [P1] }); P.store.setPeer(P1, { capable: true });
  P.env.FAKE_HELPER_FAIL_FIRST = '1';
  const r = P.send(['--new-thread', '--topic', 'Held', '--to', 'peer-1', '--text', 'held then back']); assert.equal(r.status, 2);
  const out = JSON.parse(r.stdout); const id = P.ib.outboxList()[0].id;
  P.env.FAKE_HELPER_FAIL_FIRST = '0';
  // simulate the held state the store reports as DONE: outbox held + the recipient not listed as pending by the store
  P.ib.outboxUpdate(id, (x) => { x.state = 'held'; x.lastError = 'recipient_not_authorized'; return x; });
  let allowed = false; const calls = [];
  const sender = async (a) => { calls.push(a.to); return { ok: true, eventId: 'e'.repeat(64) }; };
  const run = async () => { const saved = { ...process.env }; Object.assign(process.env, P.env); const o = []; try { const code = await runCli(['resend', '--project', P.project, '--json'], { out: (x) => o.push(x), err: () => {}, canSendTo: { check: () => ({ ok: allowed, reason: 'recipient_not_authorized' }) }, send: sender }); return { code, out: o.join('\n') }; } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); } };
  const before = JSON.stringify(P.ib.outboxList()[0]);
  const a1 = await run(); assert.equal(a1.code, 2); assert.equal(JSON.parse(a1.out).resent[0].error, 'recipient_not_authorized');
  assert.equal(calls.length, 0, 'never sent while unauthorized'); assert.equal(JSON.stringify(P.ib.outboxList()[0]), before, 'not even claimed: record byte-identical');
  allowed = true;
  const a2 = await run(); assert.equal(a2.code, 0, a2.out); assert.equal(calls.length, 1); assert.equal(P.ib.outboxList()[0].state, 'sent');
  assert.equal(P.store.getOutManifest(out.tid, out.mid).state[P1].state, 'relay_accepted');
});

await t('plain send is refused when threads are enabled (exit 2, guidance), allowed with --legacy, and unchanged when threads are off', async () => {
  const P = mkProject();
  const r = P.send(['--to', P1, '--text', 'hello']);
  assert.equal(r.status, 2, r.stderr); assert.match(r.stderr, /every message must belong to a thread/); assert.match(r.stderr, /--reply-to/); assert.match(r.stderr, /--legacy/);
  assert.equal(P.sent().length, 0, 'nothing reached the transport'); assert.equal(readdirSync(P.ib.dirs.outbound).length, 0);
  const l = P.send(['--to', P1, '--legacy', '--text', 'hello legacy']);
  assert.equal(l.status, 0, l.stderr); assert.equal(P.sent().length, 1);
  const off = mkProject({ thread: { enabled: false } });
  const o = off.send(['--to', P1, '--text', 'hello']); assert.equal(o.status, 0, o.stderr); assert.equal(off.sent().length, 1);
});

await t('CLI list --with <peer> shows only the threads that peer takes part in (hex or registry name); unknown peer exits 2', async () => {
  const P = mkProject();
  const s = seedPeerThread(P, {});
  const withP1 = JSON.parse((await cli(P, 'list', '--with', P1, '--json')).out).threads;
  assert.equal(withP1.length, 1); assert.equal(withP1[0].tid, s.tid); assert.ok(!('_parts' in withP1[0]));
  const byName = JSON.parse((await cli(P, 'list', '--with', 'peer-1', '--json')).out).threads; assert.equal(byName.length, 1);
  const none = JSON.parse((await cli(P, 'list', '--with', P2, '--json')).out).threads; assert.equal(none.length, 0);
  assert.equal((await cli(P, 'list', '--with', 'nobody-at-all')).code, 2);
  assert.equal((await cli(P, 'list', '--with')).code, 2, 'missing value is refused, not "list everything"');
  assert.equal((await cli(P, 'list', '--with', '--json')).code, 2);
  const g = seedPeerThread(mkProject(), { missingParent: true });   // sanity: partial thread seeds still work
  const P3 = mkProject(); const s3 = seedPeerThread(P3, { missingParent: true });
  const partial = JSON.parse((await cli(P3, 'list', '--with', P1, '--json')).out).threads; assert.equal(partial.length, 1, 'a thread with a missing parent is still found by its author/addressees');
});

console.log(failed ? `\n${failed} FAILED` : `\nall passed${skipped ? ` (${skipped} skipped)` : ''}`);
process.exit(failed ? 1 : 0);
