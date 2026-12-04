// a2a-relay-ack.test.mjs — "sent" means the relay answered OK for the EXACT outer (gift-wrap) event id. Real sphere-helper (real SDK gift wrap +
// signatures) against scripted local relays (test/lib/mini-relay.mjs --mode-file); no public relay, no model, throwaway identity.
//   node test/a2a-relay-ack.test.mjs
// Covers: positive ACK, negative ACK, missing ACK (the SDK's own 5 s "resolve anyway" must NOT produce accepted), wrong-id ACK, NIP-42 AUTH
// before accept, a relay that withholds kind-1059 from read-back (+ duplicate on retry), unreachable relay, no body in output, and the
// relaySend / outbox layers (attempt records, re-check by event id before any re-publish).
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

// Node 20/21 (CI pins 20): the WebSocket global needs --experimental-websocket. This file imports publishEventRaw in-process and spawns SDK probes,
// so re-run once with the flag in NODE_OPTIONS (children inherit it). sphere-helper re-execs itself the same way when run directly.
if (typeof globalThis.WebSocket === 'undefined' && !process.env.RELAY_ACK_TEST_REEXEC) {
  const r = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, RELAY_ACK_TEST_REEXEC: '1', NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --experimental-websocket`.trim() } });
  process.exit(r.status ?? 1);
}

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const ROOT = mkdtempSync(join(tmpdir(), 'a2a-relay-ack-'));
const env0 = { ...process.env, NODE_PATH: join(REPO, 'node_modules') };
const HELPER = join(REPO, 'lib/sphere-helper.mjs');
const procs = new Set(); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.on('exit', () => { for (const p of procs) { try { p.kill('SIGKILL'); } catch {} } try { rmSync(ROOT, { recursive: true, force: true }); } catch {} });
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${String(e.message).split('\n').slice(0, 4).join('\n        ')}`); } }

const idOf = () => JSON.parse(execFileSync('node', [HELPER, 'create-identity'], { encoding: 'utf-8', env: env0 }));
const S = idOf(); const R = idOf();
const idFile = join(ROOT, 'identity.json'); writeFileSync(idFile, JSON.stringify(S), { mode: 0o600 });
const portN0 = 20100 + Math.floor(Math.random() * 600); let portN = portN0;
const modeFile = join(ROOT, 'mode.json'); const setMode = (m) => writeFileSync(modeFile, JSON.stringify(m));
setMode({ ack: 'ok' });
async function relay() {
  const port = portN++; const log = join(ROOT, `relay-${port}.log`);
  const p = spawn('node', [join(HERE, 'lib/mini-relay.mjs'), '--port', String(port), '--log', log, '--mode-file', modeFile], { stdio: 'ignore' }); procs.add(p); await sleep(500);
  return { url: `ws://127.0.0.1:${port}`, log, events: () => (existsSync(log) ? readFileSync(log, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []), stop: () => { p.kill('SIGKILL'); procs.delete(p); } };
}
const BODY = 'SECRET-BODY-must-never-be-echoed';
const sendDm = (url, extra = []) => { const r = spawnSync('node', [HELPER, 'send-dm', R.npub, '--identity', idFile, '--relay', url, '--ack-timeout-ms', '1500', ...extra], { input: BODY, encoding: 'utf-8', env: env0 }); let j = null; try { j = JSON.parse(r.stdout); } catch {} return { code: r.status, j, out: r.stdout + r.stderr }; };
const HEX = /^[0-9a-f]{64}$/;
const evCount = (rl) => new Set(rl.events().filter((e) => e.ev === 'EVENT').map((e) => e.id)).size;

console.log('==============================================================');
console.log(' A2A RELAY ACKNOWLEDGEMENT TESTS (scripted local relays)');
console.log('==============================================================');
const rl = await relay();

console.log('\n── explicit ACK / NACK ──');
setMode({ ack: 'ok' });
await t('positive ACK: exit 0, status sent, outcome accepted (evidence ok), exact event id, relay, ts', () => {
  const r = sendDm(rl.url); assert.equal(r.code, 0); assert.equal(r.j.status, 'sent'); assert.equal(r.j.outcome, 'accepted'); assert.equal(r.j.evidence, 'ok');
  assert.match(r.j.event_id, HEX); assert.equal(r.j.relay, rl.url); assert.ok(!Number.isNaN(Date.parse(r.j.ts))); assert.equal(r.j.relay_confirmed, true);
  assert.ok(rl.events().some((e) => e.ev === 'EVENT' && e.id === r.j.event_id), 'the relay stored the id the helper reported');
});
setMode({ ack: 'reject', reason: 'blocked: you are not on the allow-list' });
await t('negative ACK: exit 3, status rejected (never sent), reason surfaced, event id kept', () => {
  const r = sendDm(rl.url); assert.equal(r.code, 3); assert.equal(r.j.status, 'rejected'); assert.equal(r.j.outcome, 'rejected'); assert.equal(r.j.relay_confirmed, false);
  assert.match(r.j.reason, /allow-list/); assert.match(r.j.event_id, HEX); assert.notEqual(r.j.status, 'sent');
});

console.log('\n── missing / wrong-id ACK ──');
setMode({ ack: 'silent', store: false });
await t('missing ACK (relay silent, event not stored): exit 2, unconfirmed/unknown, never accepted', () => {
  const r = sendDm(rl.url); assert.equal(r.code, 2); assert.equal(r.j.status, 'unconfirmed'); assert.equal(r.j.outcome, 'unknown'); assert.equal(r.j.relay_confirmed, false); assert.equal(r.j.reason, 'timeout'); assert.equal(r.j.published, true);
});
await t('the SDK itself resolves SUCCESS after ~5 s with no OK (the defect): why the helper must not use sendPrivateMessage', () => {
  const code = `import * as N from '@unicitylabs/nostr-js-sdk'; const km = N.NostrKeyManager.generate(); const c = new N.NostrClient(km); await c.connect(${JSON.stringify(rl.url)}); const t0 = Date.now();
    const id = await c.sendPrivateMessage(${JSON.stringify(R.public_key.slice(2))}, 'x'); console.log(JSON.stringify({ ms: Date.now() - t0, id })); c.disconnect(); process.exit(0);`;
  const r = spawnSync('node', ['--input-type=module', '-e', code], { encoding: 'utf-8', env: env0, timeout: 20000, cwd: REPO });
  const j = JSON.parse(r.stdout); assert.match(j.id, HEX); assert.ok(j.ms >= 4500, `SDK resolved after ${j.ms} ms`);
});
setMode({ ack: 'wrongid', store: false });
await t('wrong-id ACK (OK for a different id, event not stored): NOT accepted (unknown, exit 2)', () => {
  const r = sendDm(rl.url); assert.equal(r.code, 2); assert.equal(r.j.outcome, 'unknown'); assert.equal(r.j.status, 'unconfirmed');
});
setMode({ ack: 'wrongid', store: true });
await t('wrong-id ACK but the relay does hold the exact id: accepted only via read-back evidence ("readback"), never "ok"', () => {
  const r = sendDm(rl.url); assert.equal(r.code, 0); assert.equal(r.j.outcome, 'accepted'); assert.equal(r.j.evidence, 'readback');
});
setMode({ ack: 'ok', store: false });
await t('relay that ACKs then loses the event is still "accepted" (an OK is the relay\'s word; recipient receipt is a separate stage)', () => {
  const r = sendDm(rl.url); assert.equal(r.code, 0); assert.equal(r.j.evidence, 'ok');
});

console.log('\n── NIP-42 AUTH ──');
setMode({ ack: 'ok', auth: true });
await t('AUTH required: helper answers the challenge (signed kind 22242), retries, then accepted; relay saw a valid AUTH before storing', () => {
  const r = sendDm(rl.url); assert.equal(r.code, 0, r.out); assert.equal(r.j.outcome, 'accepted'); assert.equal(r.j.authenticated, true);
  const ev = rl.events(); assert.ok(ev.some((e) => e.ev === 'AUTH' && e.ok === true)); assert.ok(ev.some((e) => e.ev === 'EVENT' && e.id === r.j.event_id));
});
await t('AUTH required and the publisher cannot authenticate: explicit rejection auth-required (not a timeout)', async () => {
  const { publishEventRaw } = await import('../lib/sphere-helper.mjs');
  const r = await publishEventRaw(rl.url, { id: 'a'.repeat(64), pubkey: 'b'.repeat(64), created_at: 1, kind: 1059, tags: [], content: '', sig: 'c'.repeat(128) }, { timeoutMs: 1500 });
  assert.equal(r.outcome, 'rejected'); assert.match(r.reason, /^auth-required/);
});

console.log('\n── access-controlled relay: withheld wraps, duplicates ──');
const rl2 = await relay();
setMode({ ack: 'silent', store: true, withholdIds: true });
let firstId = null;
await t('relay stores but never answers and hides kind-1059 from read-back: unknown (exit 2), not accepted', () => {
  const r = sendDm(rl2.url); assert.equal(r.code, 2); assert.equal(r.j.outcome, 'unknown'); firstId = r.j.event_id;
  assert.equal(evCount(rl2), 1, 'the relay in fact holds the event');
});
await t('DUPLICATE CAVEAT: a blind retry publishes a second, differently-encrypted wrap (new event id): why the outbox re-checks first', () => {
  const r = sendDm(rl2.url); assert.equal(r.code, 2); assert.notEqual(r.j.event_id, firstId); assert.equal(evCount(rl2), 2);
});
await t('unreachable relay: unknown, published=false (nothing was handed to any relay), exit 2', () => {
  const r = sendDm('ws://127.0.0.1:1'); assert.equal(r.code, 2); assert.equal(r.j.outcome, 'unknown'); assert.equal(r.j.published, false); assert.equal(r.j.reason, 'connect_failed');
});
await t('relay-has: finds an event by exact id (exit 0), reports not found for an unknown id (exit 2)', () => {
  setMode({ ack: 'ok' });
  const ok = sendDm(rl.url); const a = spawnSync('node', [HELPER, 'relay-has', ok.j.event_id, '--relay', rl.url], { encoding: 'utf-8', env: env0 });
  const b = spawnSync('node', [HELPER, 'relay-has', 'd'.repeat(64), '--relay', rl.url], { encoding: 'utf-8', env: env0 });
  assert.equal(a.status, 0); assert.equal(JSON.parse(a.stdout).found, true); assert.equal(b.status, 2); assert.equal(JSON.parse(b.stdout).found, false);
});
await t('no output ever carries the message body or key material', () => {
  setMode({ ack: 'reject', reason: 'blocked: x' }); const a = sendDm(rl.url); setMode({ ack: 'ok' }); const b = sendDm(rl.url);
  for (const o of [a.out, b.out]) { assert.ok(!o.includes(BODY)); assert.ok(!o.includes(S.mnemonic)); assert.ok(!/nsec1|private_key/i.test(o)); }
});

console.log('\n── relaySend / outbox layer (fake helper) ──');
const { relaySend, mergeSendAttempts } = await import('../lib/a2a-thread-runtime.mjs');
const fake = join(HERE, 'lib/fake-helper.mjs');
const FK = ['FAKE_HELPER_FAIL_FIRST', 'FAKE_HELPER_FAIL_OUTCOME', 'FAKE_HELPER_HAS', 'FAKE_HELPER_LOG', 'FAKE_HELPER_COUNT'];
const fenv = (o = {}) => { for (const k of FK) delete process.env[k]; Object.assign(process.env, o); };
const sends = (f) => (existsSync(f) ? readFileSync(f, 'utf-8').trim().split('\n').filter(Boolean).length : 0);
const TO = 'ab'.repeat(32);
const rs = (extra = {}) => relaySend({ helper: fake, identityFile: idFile, relays: ['ws://fake'], to: TO, body: BODY, ...extra });
await t('ambiguous send is recorded as an attempt (event id, relay, ts, outcome), no body; rejected is distinguished from unknown', async () => {
  fenv({ FAKE_HELPER_FAIL_FIRST: '1', FAKE_HELPER_LOG: join(ROOT, 'f1.log'), FAKE_HELPER_COUNT: join(ROOT, 'f1.cnt') });
  const r = await rs();
  assert.equal(r.ok, false); assert.equal(r.outcome, 'unknown'); assert.equal(r.attempts.length, 1); assert.match(r.attempts[0].eventId, HEX); assert.equal(r.attempts[0].outcome, 'unknown');
  fenv({ FAKE_HELPER_FAIL_FIRST: '1', FAKE_HELPER_FAIL_OUTCOME: 'rejected', FAKE_HELPER_COUNT: join(ROOT, 'f1b.cnt') });
  const q = await rs();
  assert.equal(q.outcome, 'rejected'); assert.match(q.error, /rejected/);
  const rec = mergeSendAttempts({ id: 'x' }, r); assert.ok(!JSON.stringify(rec).includes(BODY)); assert.equal(rec.sendAttempts.length, 1);
});
await t('retry after an unknown: the prior event id is re-checked FIRST; found on the relay => accepted, NO second publish', async () => {
  const log = join(ROOT, 'f2.log'); fenv({ FAKE_HELPER_FAIL_FIRST: '1', FAKE_HELPER_LOG: log, FAKE_HELPER_COUNT: join(ROOT, 'f2.cnt') });
  const a = await rs();
  fenv({ FAKE_HELPER_HAS: '1', FAKE_HELPER_LOG: log, FAKE_HELPER_COUNT: join(ROOT, 'f2.cnt') });
  const b = await rs({ priorAttempts: a.attempts });
  assert.equal(b.ok, true); assert.equal(b.evidence, 'recheck'); assert.equal(b.eventId, a.attempts[0].eventId); assert.equal(sends(log), 1, 'no second publish');
});
await t('retry after an unknown, prior event NOT found: normal re-send (same logical body, receivers dedupe on its message id)', async () => {
  const log = join(ROOT, 'f3.log'); fenv({ FAKE_HELPER_FAIL_FIRST: '1', FAKE_HELPER_LOG: log, FAKE_HELPER_COUNT: join(ROOT, 'f3.cnt') });
  const a = await rs();
  fenv({ FAKE_HELPER_HAS: '0', FAKE_HELPER_LOG: log, FAKE_HELPER_COUNT: join(ROOT, 'f3.cnt') });
  const b = await rs({ priorAttempts: a.attempts });
  assert.equal(b.ok, true); assert.equal(b.evidence, 'ok'); assert.equal(sends(log), 2);
});
await t('a rejected prior attempt is NOT re-checked (explicit no): straight to the re-send policy', async () => {
  const log = join(ROOT, 'f4.log'); fenv({ FAKE_HELPER_HAS: '1', FAKE_HELPER_LOG: log });
  const b = await rs({ priorAttempts: [{ eventId: 'e'.repeat(64), relay: 'ws://fake', ts: 'x', outcome: 'rejected' }] });
  assert.equal(b.ok, true); assert.equal(b.evidence, 'ok'); assert.ok(!existsSync(`${log}.has`));
});


console.log('\n── hardening (validator round) ──');
await t('hostile non-array frames (null, 42, "x") during publish AND read-back never crash the helper: verdict still reported', () => {
  setMode({ ack: 'silent', store: true, junk: true });
  const r = sendDm(rl.url); assert.equal(r.code, 0, r.out); assert.equal(r.j.outcome, 'accepted'); assert.equal(r.j.evidence, 'readback');
  assert.doesNotMatch(r.out, /TypeError|Cannot read/);
});
await t('contradictory OK frames (OK false then OK true for the same id): the FIRST verdict wins -> rejected, never accepted', () => {
  setMode({ ack: 'rejectthenok' });
  const r = sendDm(rl.url); assert.equal(r.code, 3, r.out); assert.equal(r.j.outcome, 'rejected'); assert.match(r.j.reason, /first verdict/);
});
await t('AUTH refused by the relay: explicit rejection right away (auth-failed / auth-required), NOT a wait for the full ack timeout', () => {
  setMode({ ack: 'ok', auth: true, authBad: true });
  const t0 = Date.now(); const r = spawnSync('node', [HELPER, 'send-dm', R.npub, '--identity', idFile, '--relay', rl.url, '--ack-timeout-ms', '6000', '--no-readback'], { input: BODY, encoding: 'utf-8', env: env0 });
  const j = JSON.parse(r.stdout); assert.equal(r.status, 3, r.stdout + r.stderr); assert.equal(j.outcome, 'rejected'); assert.match(j.reason, /^auth-(failed|required)/);
  assert.ok(Date.now() - t0 < 5500, `took ${Date.now() - t0} ms`);
  setMode({ ack: 'ok' });
});
await t('send-dm announces the exact outer id on stderr BEFORE publishing (id + redacted relay only, never the body)', () => {
  setMode({ ack: 'ok' });
  const r = spawnSync('node', [HELPER, 'send-dm', R.npub, '--identity', idFile, '--relay', rl.url.replace('ws://', 'ws://user:pw@')], { input: BODY, encoding: 'utf-8', env: env0 });
  const m = /A2A_PUBLISHING ([0-9a-f]{64}) (\S+)/.exec(r.stderr); assert.ok(m, r.stderr); assert.equal(m[1], JSON.parse(r.stdout).event_id);
  assert.ok(!r.stderr.includes('pw@') && !r.stderr.includes(BODY));
});
await t('relaySend: a helper KILLED mid-publish (no verdict) still yields an unknown attempt with its announced id; the retry re-checks it first', async () => {
  const hang = join(ROOT, 'hang-helper.mjs'); const id = '7'.repeat(64);
  writeFileSync(hang, `import { readFileSync } from 'node:fs'; if (process.argv[2] === 'send-dm') { readFileSync(0); process.stderr.write('[sphere-helper] A2A_PUBLISHING ${id} ws://fake\\n'); await new Promise((r) => setTimeout(r, 30000)); }`);
  fenv({});
  const a = await relaySend({ helper: hang, identityFile: idFile, relays: ['ws://fake'], to: TO, body: BODY, timeoutMs: 800 });
  assert.equal(a.ok, false); assert.equal(a.outcome, 'unknown'); assert.equal(a.attempts.length, 1); assert.equal(a.attempts[0].eventId, id); assert.equal(a.attempts[0].outcome, 'unknown');
  const log = join(ROOT, 'f5.log'); fenv({ FAKE_HELPER_HAS: '1', FAKE_HELPER_LOG: log });
  const b = await rs({ priorAttempts: a.attempts }); assert.equal(b.ok, true); assert.equal(b.evidence, 'recheck'); assert.equal(b.eventId, id); assert.equal(sends(log), 0, 'no re-publish');
});
await t('relay-has reports complete=false when the relay never answered (not found != the relay lacks it)', () => {
  const b = spawnSync('node', [HELPER, 'relay-has', 'd'.repeat(64), '--relay', 'ws://127.0.0.1:1'], { encoding: 'utf-8', env: env0 });
  const j = JSON.parse(b.stdout); assert.equal(b.status, 2); assert.equal(j.found, false); assert.equal(j.complete, false);
});

await t('NIP-42 replacement challenge: only the LATEST challenge is answered/valid -> accepted (an obsolete AUTH result is ignored)', () => {
  setMode({ ack: 'ok', auth: true, authReplace: true });
  const r = sendDm(rl.url); assert.equal(r.code, 0, r.out); assert.equal(r.j.outcome, 'accepted'); assert.equal(r.j.authenticated, true);
});
await t('stale duplicate auth-required after the authenticated re-send does not defeat the re-send\'s OK true -> accepted', () => {
  setMode({ ack: 'ok', auth: true, dupAuthRequired: true });
  const r = sendDm(rl.url); assert.equal(r.code, 0, r.out); assert.equal(r.j.outcome, 'accepted'); assert.equal(r.j.evidence, 'ok');
});
await t('socket closed right after auth-required (no re-send happened): rejected, not unknown', () => {
  setMode({ ack: 'ok', auth: true, closeOnAuthRequired: true });
  const r = sendDm(rl.url, ['--no-readback']); assert.equal(r.code, 3, r.out); assert.equal(r.j.outcome, 'rejected'); assert.match(r.j.reason, /^auth-required/);
});
await t('a relay that never completes the close handshake does not keep the helper alive after its verdict', () => {
  setMode({ ack: 'ok', noClose: true });
  const t0 = Date.now(); const r = spawnSync('node', [HELPER, 'send-dm', R.npub, '--identity', idFile, '--relay', rl.url, '--ack-timeout-ms', '1500'], { input: BODY, encoding: 'utf-8', env: env0, timeout: 20000 });
  assert.equal(r.status, 0, `status ${r.status} signal ${r.signal} after ${Date.now() - t0} ms`); assert.ok(Date.now() - t0 < 10000, `took ${Date.now() - t0} ms`);
  setMode({ ack: 'ok' });
});
await t('relay reason text never carries URL credentials or query tokens', () => {
  setMode({ ack: 'reject', reason: 'blocked: see wss://user:pw@relay.example/x?token=SECRETTOKEN and https://h/p#frag-SECRET2' });
  const r = sendDm(rl.url); assert.equal(r.code, 3); assert.ok(!/SECRETTOKEN|SECRET2|pw@/.test(r.out), r.j.reason); assert.match(r.j.reason, /relay\.example\/x/);
  setMode({ ack: 'ok' });
});
await t('Node 20 emulation (WebSocket global absent): the helper re-execs itself with --experimental-websocket and still gets a verdict', () => {
  setMode({ ack: 'ok' });
  const r = spawnSync('node', ['--no-experimental-websocket', HELPER, 'send-dm', R.npub, '--identity', idFile, '--relay', rl.url], { input: BODY, encoding: 'utf-8', env: { ...env0, NODE_OPTIONS: '' } });
  assert.equal(r.status, 0, r.stdout + r.stderr); assert.equal(JSON.parse(r.stdout).outcome, 'accepted');
});
await t('relaySend re-checks EVERY retained ambiguous id (5 prior, only the OLDEST is on the relay) in one relay-has call -> accepted, no re-publish', async () => {
  const log = join(ROOT, 'f6.log'); const prior = [1, 2, 3, 4, 5].map((n) => ({ eventId: String(n).repeat(64), relay: 'ws://fake', ts: 'x', outcome: 'unknown' }));
  fenv({ FAKE_HELPER_HAS: '1', FAKE_HELPER_HAS_ID: '1'.repeat(64), FAKE_HELPER_LOG: log });
  const b = await rs({ priorAttempts: prior }); assert.equal(b.ok, true); assert.equal(b.eventId, '1'.repeat(64)); assert.equal(b.evidence, 'recheck'); assert.equal(sends(log), 0);
  const calls = readFileSync(`${log}.has`, 'utf-8').trim().split('\n').map((l) => JSON.parse(l)); assert.equal(calls.length, 1); assert.equal(calls[0].ids.length, 5);
});
await t('relaySend onAttempt: the announced id is handed over as an in_flight attempt BEFORE the verdict; mergeSendAttempts replaces it with the verdict', async () => {
  const id = '9'.repeat(64); const slow = join(ROOT, 'slow-ok-helper.mjs');
  writeFileSync(slow, `import { readFileSync } from 'node:fs'; readFileSync(0); process.stderr.write('[sphere-helper] A2A_PUBLISHING ${id} ws://fake\\n'); await new Promise((r) => setTimeout(r, 400)); console.log(JSON.stringify({ status: 'sent', outcome: 'accepted', evidence: 'ok', event_id: '${id}', relay: 'ws://fake', ts: new Date().toISOString(), relay_confirmed: true }));`);
  fenv({}); const seen = [];
  const r = await relaySend({ helper: slow, identityFile: idFile, relays: ['ws://fake'], to: TO, body: BODY, onAttempt: (a) => seen.push({ ...a, done: false }) });
  assert.equal(r.ok, true); assert.equal(seen.length, 1); assert.equal(seen[0].eventId, id); assert.equal(seen[0].reason, 'in_flight'); assert.equal(seen[0].outcome, 'unknown');
  const rec = mergeSendAttempts({ sendAttempts: [seen[0]] }, r); assert.equal(rec.sendAttempts.length, 1); assert.equal(rec.sendAttempts[0].outcome, 'accepted');
});
await t('relaySend: a complete accepted verdict counts even if the helper is then killed (hung on socket close)', async () => {
  const id = '8'.repeat(64); const hang2 = join(ROOT, 'hang-after-ok.mjs');
  writeFileSync(hang2, `import { readFileSync } from 'node:fs'; readFileSync(0); console.log(JSON.stringify({ status: 'sent', outcome: 'accepted', evidence: 'ok', event_id: '${id}', relay: 'ws://fake', ts: new Date().toISOString(), relay_confirmed: true })); await new Promise((r) => setTimeout(r, 30000));`);
  const r = await relaySend({ helper: hang2, identityFile: idFile, relays: ['ws://fake'], to: TO, body: BODY, timeoutMs: 800 });
  assert.equal(r.ok, true, JSON.stringify(r)); assert.equal(r.eventId, id);
});

await t('recordInFlight persists the announced attempt ONLY on a record we still hold (state sending + our claim token)', async () => {
  const { recordInFlight } = await import('../lib/a2a-thread-runtime.mjs');
  const mk = (x) => ({ rec: x, outboxUpdate(id, fn) { this.rec = fn(this.rec); } });
  const a = { eventId: '6'.repeat(64), relay: 'ws://fake', ts: 'x', outcome: 'unknown', reason: 'in_flight' };
  const mine = mk({ state: 'sending', claimToken: 'T' }); recordInFlight(mine, 'o', 'T', a); assert.equal(mine.rec.sendAttempts.length, 1);
  const lost = mk({ state: 'sending', claimToken: 'OTHER' }); recordInFlight(lost, 'o', 'T', a); assert.equal(lost.rec.sendAttempts, undefined);
  const done = mk({ state: 'sent', claimToken: 'T' }); recordInFlight(done, 'o', 'T', a); assert.equal(done.rec.sendAttempts, undefined);
});

rl.stop(); rl2.stop();
console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
