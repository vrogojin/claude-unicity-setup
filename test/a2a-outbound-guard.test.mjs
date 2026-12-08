// Outbound content guard on EVERY text-carrying sender: shared contract (lib/a2a-outbound-guard.mjs).
// Hermetic: guard stubs, a fake transport; no relay, no model.
import { pathToFileURL } from 'node:url';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { outboundGuardCheck, GUARD_HELD_REASON } from '../lib/a2a-outbound-guard.mjs';
import { sendOutboxIds, openStores } from '../lib/a2a-thread-runtime.mjs';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
const ALLOW = { check: () => ({ ok: true, reason: null }) }; const DENY = { check: () => ({ ok: false, reason: 'recipient_not_authorized' }) };   // canSendTo test doubles (the runtime's `.check` shape)

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
let fail = 0;
const t = async (name, fn) => { try { await fn(); console.log(`PASS: ${name}`); } catch (e) { fail = 1; console.log(`FAIL: ${name}\n  ${e.stack || e}`); } };
const hex = (c) => c.repeat(64);
const PEER = hex('b'); const BODY = 'SECRETBODY-123';

// guard stubs: [name, script, expectAllow]
const argvLog = (d) => join(d, 'argv.log');
const stubs = {
  pass: '#!/bin/bash\ncat >/dev/null\necho \'{"decision":"pass"}\'\n',
  quarantine: '#!/bin/bash\ncat >/dev/null\necho \'{"decision":"quarantine"}\'\nexit 10\n',
  crash: '#!/bin/bash\ncat >/dev/null\nkill -9 $$\n',
  empty: '#!/bin/bash\ncat >/dev/null\nexit 0\n',
  twoLines: '#!/bin/bash\ncat >/dev/null\necho \'{"decision":"quarantine"}\'\necho \'{"decision":"pass"}\'\n',
  passThenFail: '#!/bin/bash\ncat >/dev/null\necho \'{"decision":"pass"}\'\nexit 3\n',
  garbage: '#!/bin/bash\ncat >/dev/null\necho pass\n',
};
function mkProject(guard, sif) {
  const d = mkdtempSync(join(tmpdir(), 'ogd-'));
  mkdirSync(join(d, '.claude', 'hooks'), { recursive: true }); mkdirSync(join(d, '.claude', 'agent'), { recursive: true });
  if (guard !== null) writeFileSync(join(d, '.claude', 'hooks', 'sif-guard.sh'), `#!/bin/bash\nprintf '%s\\n' "$*" >> "${argvLog(d)}"\n` + stubs[guard].split('\n').slice(1).join('\n'), { mode: 0o755 });
  writeFileSync(join(d, '.claude', 'agent', 'config.json'), JSON.stringify({ group: { relays: ['wss://x'] }, ...(sif ? { sif } : {}) }));
  writeFileSync(join(d, '.claude', 'agent', 'identity.json'), JSON.stringify({ public_key: hex('a') }));
  return d;
}
const chk = (d) => outboundGuardCheck({ project: d, to: PEER, text: BODY });

await t('contract: pass allows; quarantine / silent crash / empty / two-line / pass+nonzero / garbage block', () => {
  const exp = { pass: true, quarantine: false, crash: false, empty: false, twoLines: false, passThenFail: false, garbage: false };
  for (const [k, allow] of Object.entries(exp)) { const d = mkProject(k); assert.equal(chk(d).allow, allow, k); rmSync(d, { recursive: true, force: true }); }
});
await t('body goes on stdin, never argv', () => {
  const d = mkProject('pass'); chk(d);
  const argv = readFileSync(argvLog(d), 'utf-8'); assert.ok(!argv.includes(BODY), argv); assert.match(argv, /check --direction outbound --principal b+ --source agent-comms/);
});
await t('guard script missing: allowed on a fresh install, blocked when sif is enabled AND required', () => {
  assert.equal(chk(mkProject(null)).allow, true);
  assert.equal(chk(mkProject(null, { enabled: true, required: false })).allow, true);
  assert.equal(chk(mkProject(null, { enabled: true, required: true })).allow, false);
  assert.equal(chk(mkProject(null, { enabled: false, required: true })).allow, true);
});

// ---- thread send path (sendOutboxIds / sendOutboxRecord) ----
const fakeSend = () => { const calls = []; const f = async (a) => { calls.push(a); return { ok: true, eventId: 'e'.repeat(64) }; }; f.calls = calls; return f; };
function putThreadMsg(d, id, kind = 'thread-msg', text = BODY) {
  const ib = new Inbox(inboxRootFor(d));
  ib.outboxPut({ id, kind, to: PEER, convId: hex('c'), msgId: hex('d'), body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: hex('d'), text, thread: { tid: hex('c'), v: 1 } }) });
  return ib;
}
for (const [k, allow] of [['quarantine', false], ['crash', false], ['empty', false], ['twoLines', false], ['pass', true]]) {
  await t(`thread send (${k}) is ${allow ? 'sent' : 'held content_guard_quarantine, never sent'}`, async () => {
    const d = mkProject(k); const id = 'a1'.repeat(16); putThreadMsg(d, id);
    const { inbox, store } = openStores(d); const send = fakeSend();
    const [r] = await sendOutboxIds({ rt: { inbox, store, project: d, hooksDir: join(d, '.claude', 'hooks') }, ids: [id], helper: 'h', identityFile: 'i', relays: ['r'], send, canSendTo: ALLOW });
    const rec = inbox.outboxGet(id);
    if (allow) { assert.equal(r.relayAccepted, true); assert.equal(rec.state, 'sent'); assert.equal(send.calls.length, 1); }
    else { assert.equal(send.calls.length, 0); assert.equal(r.relayAccepted, false); assert.equal(r.error, GUARD_HELD_REASON); assert.equal(rec.state, 'held'); assert.equal(rec.lastError, GUARD_HELD_REASON); }
  });
}
await t('thread resend: a guard-held record is not re-armed by a later resend (guard flipped to PASS: neither guard nor transport runs again)', async () => {
  const d = mkProject('quarantine'); const id = 'a2'.repeat(16); putThreadMsg(d, id);
  const { inbox, store } = openStores(d); const send = fakeSend();
  const rt = { inbox, store, project: d, hooksDir: join(d, '.claude', 'hooks') };
  await sendOutboxIds({ rt, ids: [id], helper: 'h', identityFile: 'i', relays: ['r'], send, canSendTo: ALLOW });
  assert.equal(inbox.outboxGet(id).state, 'held');
  writeFileSync(join(d, '.claude', 'hooks', 'sif-guard.sh'), `#!/bin/bash\necho ran >> "${join(d, 'guard-ran')}"\ncat >/dev/null\necho '{"decision":"pass"}'\n`, { mode: 0o755 });
  const [r2] = await sendOutboxIds({ rt, ids: [id], helper: 'h', identityFile: 'i', relays: ['r'], send, canSendTo: ALLOW, states: ['pending', 'failed', 'held', 'sent'] });
  assert.equal(send.calls.length, 0, 'transport must not run'); assert.equal(r2.relayAccepted, false);
  assert.ok(!existsSync(join(d, 'guard-ran')), 'guard must not run again for a held record'); assert.equal(inbox.outboxGet(id).state, 'held');
});
await t('control kinds (thread-ctl, receipt) carry no model text and are not screened', async () => {
  const d = mkProject('quarantine'); const id = 'a3'.repeat(16); putThreadMsg(d, id, 'thread-ctl', 'ctl');
  const { inbox, store } = openStores(d); const send = fakeSend();
  const [r] = await sendOutboxIds({ rt: { inbox, store, project: d, hooksDir: join(d, '.claude', 'hooks') }, ids: [id], helper: 'h', identityFile: 'i', relays: ['r'], send, canSendTo: ALLOW });
  assert.equal(r.relayAccepted, true);
});

// ---- plain a2a-send ----
function plain(d, helperLog) {
  return spawnSync('node', [join(REPO, 'lib', 'a2a-send.mjs'), '--project', d, '--to', PEER, '--text', BODY], { encoding: 'utf-8', env: { ...process.env, TEAM_SPHERE_HELPER: join(REPO, 'test', 'lib', 'fake-helper.mjs'), FAKE_HELPER_LOG: helperLog } });
}
for (const [k, allow] of [['quarantine', false], ['crash', false], ['twoLines', false], ['pass', true]]) {
  await t(`plain a2a-send (${k}) is ${allow ? 'sent' : 'held, exit 2, helper never called'}`, () => {
    const d = mkProject(k); const hl = join(d, 'helper.log'); const r = plain(d, hl);
    const ob = new Inbox(inboxRootFor(d)).outboxList();
    if (allow) { assert.equal(r.status, 0, r.stderr); assert.ok(existsSync(hl)); assert.equal(ob.length, 0); }
    else {
      assert.equal(r.status, 2); assert.ok(!existsSync(hl), 'helper must not run'); assert.match(r.stderr, /content_guard_quarantine/);
      assert.equal(ob.length, 1); assert.equal(ob[0].state, 'held'); assert.equal(ob[0].lastError, GUARD_HELD_REASON);
    }
  });
}
await t('plain a2a-send on a fresh install (no sif-guard, no sif config) still sends', () => {
  const d = mkProject(null); const hl = join(d, 'helper.log'); const r = plain(d, hl); assert.equal(r.status, 0, r.stderr); assert.ok(existsSync(hl));
});
await t('plain a2a-send blocked when the guard is missing but sif is enabled+required', () => {
  const d = mkProject(null, { enabled: true, required: true }); const hl = join(d, 'helper.log'); const r = plain(d, hl); assert.equal(r.status, 2); assert.ok(!existsSync(hl));
});

// ---- round 12: atomic held creation for plain-msg ----
await t('plain a2a-send: a crash between "publish" and "hold" cannot leave a pending record (created held atomically)', () => {
  const d = mkProject('quarantine'); const hl = join(d, 'helper.log');
  const pre = join(d, 'crash-preload.mjs');
  writeFileSync(pre, `import { Inbox } from ${JSON.stringify(join(REPO, 'lib', 'a2a-inbox.mjs'))};
const snap = (ib, id) => { try { return JSON.parse(readFileSync(join(ib.dirs.outbox, id + '.json'), 'utf-8')).state; } catch { return 'absent'; } };
import { readFileSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
const upd = Inbox.prototype.outboxUpdate;
Inbox.prototype.outboxUpdate = function (id, m) { writeFileSync(${JSON.stringify(join(d, 'state-at-update'))}, snap(this, id)); process.exit(99); };   // crash right after the put
`);
  const r = spawnSync('node', ['--import', pre, join(REPO, 'lib', 'a2a-send.mjs'), '--project', d, '--to', PEER, '--text', BODY], { encoding: 'utf-8', env: { ...process.env, TEAM_SPHERE_HELPER: join(REPO, 'test', 'lib', 'fake-helper.mjs'), FAKE_HELPER_LOG: hl } });
  const ob = new Inbox(inboxRootFor(d)).outboxList();
  assert.equal(ob.length, 1); assert.equal(ob[0].state, 'held', `record state after a crash: ${ob[0].state} (exit ${r.status})`); assert.equal(ob[0].lastError, GUARD_HELD_REASON);
  assert.ok(!existsSync(hl));
});

// ---- round 12: timeouts, failmode, async ----
const hang = (extra = '') => '#!/bin/bash\n' + extra + 'cat >/dev/null\nsleep 60\necho \'{"decision":"pass"}\'\n';
function hangProject(sif, script = hang()) {
  const d = mkProject('pass', sif); writeFileSync(join(d, '.claude', 'hooks', 'sif-guard.sh'), script, { mode: 0o755 }); return d;
}
const heartbeat = () => { let last = Date.now(); let max = 0; const iv = setInterval(() => { const n = Date.now(); max = Math.max(max, n - last); last = n; }, 25); return { stop: () => { clearInterval(iv); return max; } }; };
const { outboundGuardCheckAsync, guardDeadlineMs, guardTimeoutMs, resetGuardBreaker } = await import('../lib/a2a-outbound-guard.mjs');
await t('deadline is max(sif.timeout_ms, 4000) + 2000 (config, env, default)', () => {
  const d = mkProject('pass'); assert.equal(guardDeadlineMs(d), 6000);
  const d2 = mkProject('pass', { timeout_ms: 20000 }); assert.equal(guardDeadlineMs(d2), 22000);
  const d3 = mkProject('pass', { timeout_ms: 1000 }); assert.equal(guardDeadlineMs(d3), 6000);
  process.env.SIF_GUARD_TIMEOUT_MS = '9000'; try { assert.equal(guardTimeoutMs(d), 9000); assert.equal(guardDeadlineMs(d3), 11000); } finally { delete process.env.SIF_GUARD_TIMEOUT_MS; }
});
await t('guard slower than the OLD fixed 15 s but inside sif.timeout_ms=20000 still passes (no spurious hold)', async () => {
  const d = hangProject({ enabled: true, required: true, timeout_ms: 20000 }, '#!/bin/bash\ncat >/dev/null\nsleep 16\necho \'{"decision":"pass"}\'\n');
  const r = await outboundGuardCheckAsync({ project: d, to: PEER, text: BODY });
  assert.equal(r.allow, true, JSON.stringify(r));
});
await t('hanging guard, required=false: ALLOWED (fail-open, warned) after the deadline; event loop keeps ticking meanwhile', async () => {
  const d = hangProject({ enabled: true, required: false }); const warns = []; const hb = heartbeat(); const t0 = Date.now();
  const r = await outboundGuardCheckAsync({ project: d, to: PEER, text: BODY, warn: (m) => warns.push(m) }); const gap = hb.stop();
  assert.equal(r.allow, true, JSON.stringify(r)); assert.ok(/failopen/.test(r.reason)); assert.equal(warns.length, 1); assert.ok(!warns[0].includes(BODY));
  assert.ok(Date.now() - t0 >= 5900, 'waited for the full deadline'); assert.ok(gap < 400, `event loop blocked ${gap} ms`);
});
await t('hanging guard, required=true: HELD (blocked); sync variant honours the same rule', async () => {
  const d = hangProject({ enabled: true, required: true });
  const r = await outboundGuardCheckAsync({ project: d, to: PEER, text: BODY, timeoutMs: 800 }); assert.equal(r.allow, false); assert.equal(r.reason, 'guard_timeout'); resetGuardBreaker();
  const r2 = outboundGuardCheck({ project: d, to: PEER, text: BODY, timeoutMs: 800 }); assert.equal(r2.allow, false); assert.equal(r2.reason, 'guard_timeout');
  const d2 = hangProject({ enabled: true, required: false }); const r3 = outboundGuardCheck({ project: d2, to: PEER, text: BODY, timeoutMs: 800, warn: () => {} }); assert.equal(r3.allow, true);
});
await t('a guard that ignores SIGTERM is SIGKILLed (process group) shortly after the deadline', async () => {
  const pidf = ''; const d = mkProject('pass', { enabled: true, required: true }); const pf = join(d, 'guard.pid');
  writeFileSync(join(d, '.claude', 'hooks', 'sif-guard.sh'), `#!/bin/bash\ntrap '' TERM\necho $$ > "${pf}"\ncat >/dev/null\nwhile :; do sleep 0.2; done\n`, { mode: 0o755 });
  const r = await outboundGuardCheckAsync({ project: d, to: PEER, text: BODY, timeoutMs: 600 }); assert.equal(r.allow, false);
  await new Promise((res) => setTimeout(res, 1800));
  const pid = Number(readFileSync(pf, 'utf-8').trim()); let alive = true; try { process.kill(pid, 0); } catch { alive = false; }
  if (alive) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  assert.equal(alive, false, 'guard survived the deadline');
});
await t('async guard: pass / quarantine / garbage / non-zero behave exactly like the sync one', async () => {
  const exp = { pass: true, quarantine: false, crash: false, empty: false, twoLines: false, passThenFail: false, garbage: false };
  for (const [k, allow] of Object.entries(exp)) { const d = mkProject(k); assert.equal((await outboundGuardCheckAsync({ project: d, to: PEER, text: BODY })).allow, allow, k); }
  assert.equal((await outboundGuardCheckAsync({ project: mkProject(null, { enabled: true, required: true }), to: PEER, text: BODY })).allow, false);
});

// ---- round 13: circuit breaker, process-group kill ----
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const spawnCountStub = (d) => `#!/bin/bash\necho x >> "${join(d, 'spawns.log')}"\ncat >/dev/null\nsleep 60\n`;
const spawns = (d) => (existsSync(join(d, 'spawns.log')) ? readFileSync(join(d, 'spawns.log'), 'utf-8').split('\n').filter(Boolean).length : 0);
const lock = (sif) => { const d = hangProject(sif); writeFileSync(join(d, '.claude', 'hooks', 'sif-guard.sh'), spawnCountStub(d), { mode: 0o755 }); return d; };
await t('plain a2a-send: a guard OUTAGE with sif.required is held as guard_unavailable (re-sendable), not content_guard_quarantine', () => {
  const d = lock({ enabled: true, required: true, timeout_ms: 500 }); const hl = join(d, 'helper.log'); const r = plain(d, hl);
  const ob = new Inbox(inboxRootFor(d)).outboxList();
  assert.equal(r.status, 2); assert.ok(!existsSync(hl), 'helper must not run'); assert.match(r.stderr, /guard_unavailable/); assert.match(r.stderr, /a2a-thread\.sh resend/);
  assert.equal(ob.length, 1); assert.equal(ob[0].state, 'held'); assert.equal(ob[0].lastError, 'guard_unavailable');
});
await t('breaker: a deadline expiry opens it; required => immediate guard_unavailable without spawning (sync + async)', async () => {
  resetGuardBreaker(); delete process.env.A2A_GUARD_BREAKER_SEC;
  const d = lock({ enabled: true, required: true });
  const r1 = outboundGuardCheck({ project: d, to: PEER, text: BODY, timeoutMs: 500 }); assert.equal(r1.reason, 'guard_timeout'); assert.equal(spawns(d), 1);
  const t0 = Date.now();
  for (let i = 0; i < 20; i++) { const r = outboundGuardCheck({ project: d, to: PEER, text: BODY, timeoutMs: 500 }); assert.equal(r.allow, false); assert.equal(r.reason, 'guard_unavailable'); assert.equal(r.unavailable, true); }
  const ra = await outboundGuardCheckAsync({ project: d, to: PEER, text: BODY, timeoutMs: 500 }); assert.equal(ra.reason, 'guard_unavailable');
  assert.ok(Date.now() - t0 < 200, 'open breaker returns immediately'); assert.equal(spawns(d), 1, 'no further spawn');
});
await t('breaker: not required => allow, ONE warning per window, no spawn', () => {
  resetGuardBreaker(); const d = lock({ enabled: true, required: false }); const warns = [];
  outboundGuardCheck({ project: d, to: PEER, text: BODY, timeoutMs: 500, warn: (m) => warns.push(m) }); assert.equal(warns.length, 1);
  for (let i = 0; i < 5; i++) { const r = outboundGuardCheck({ project: d, to: PEER, text: BODY, timeoutMs: 500, warn: (m) => warns.push(m) }); assert.equal(r.allow, true); }
  assert.equal(warns.length, 2, 'one more warning for the whole open window'); assert.equal(spawns(d), 1);
});
await t('breaker: half-open probe after the window; success closes, a failed probe re-opens', () => {
  resetGuardBreaker(); process.env.A2A_GUARD_BREAKER_SEC = '30';
  try {
    const d = lock({ enabled: true, required: true }); let now = 1000000; const nowf = () => now;
    outboundGuardCheck({ project: d, to: PEER, text: BODY, timeoutMs: 400, now: nowf });
    assert.equal(outboundGuardCheck({ project: d, to: PEER, text: BODY, timeoutMs: 400, now: nowf }).reason, 'guard_unavailable');
    now += 31000;
    assert.equal(outboundGuardCheck({ project: d, to: PEER, text: BODY, timeoutMs: 400, now: nowf }).reason, 'guard_timeout'); assert.equal(spawns(d), 2, 'probe spawned');
    assert.equal(outboundGuardCheck({ project: d, to: PEER, text: BODY, timeoutMs: 400, now: nowf }).reason, 'guard_unavailable', 'failed probe re-opened it'); assert.equal(spawns(d), 2);
    now += 31000; writeFileSync(join(d, '.claude', 'hooks', 'sif-guard.sh'), '#!/bin/bash\ncat >/dev/null\necho \'{"decision":"pass"}\'\n', { mode: 0o755 });
    assert.equal(outboundGuardCheck({ project: d, to: PEER, text: BODY, timeoutMs: 400, now: nowf }).allow, true);
    assert.equal(outboundGuardCheck({ project: d, to: PEER, text: BODY, timeoutMs: 400, now: nowf }).reason, 'pass', 'closed: normal checks');
  } finally { delete process.env.A2A_GUARD_BREAKER_SEC; }
});
await t('breaker: quarantine / non-zero crash never open it; A2A_GUARD_BREAKER_SEC=0 disables it', () => {
  resetGuardBreaker(); const d = mkProject('quarantine', { enabled: true, required: true });
  for (let i = 0; i < 3; i++) assert.equal(outboundGuardCheck({ project: d, to: PEER, text: BODY }).reason, 'quarantine');
  const d2 = mkProject('crash', { enabled: true, required: true });
  for (let i = 0; i < 3; i++) assert.equal(outboundGuardCheck({ project: d2, to: PEER, text: BODY }).reason, 'guard_failed');
  assert.equal(readFileSync(argvLog(d), 'utf-8').split('\n').filter(Boolean).length, 3, 'every check really ran the guard');
  process.env.A2A_GUARD_BREAKER_SEC = '0';
  try { const d3 = lock({ enabled: true, required: true }); outboundGuardCheck({ project: d3, to: PEER, text: BODY, timeoutMs: 400 }); outboundGuardCheck({ project: d3, to: PEER, text: BODY, timeoutMs: 400 }); assert.equal(spawns(d3), 2, 'disabled: both ran'); }
  finally { delete process.env.A2A_GUARD_BREAKER_SEC; }
});
await t('sync deadline kills the whole process group: a grandchild of a hanging guard is gone', async () => {
  resetGuardBreaker(); const d = mkProject('pass', { enabled: true, required: true }); const pf = join(d, 'gc.pid');
  writeFileSync(join(d, '.claude', 'hooks', 'sif-guard.sh'), `#!/bin/bash\ncat >/dev/null\nsleep 300 &\necho $! > "${pf}"\nwait\n`, { mode: 0o755 });
  const r = outboundGuardCheck({ project: d, to: PEER, text: BODY, timeoutMs: 700 }); assert.equal(r.reason, 'guard_timeout');
  const pid = Number(readFileSync(pf, 'utf-8').trim()); await new Promise((res) => setTimeout(res, 300));
  const a = alive(pid); if (a) { try { process.kill(pid, 'SIGKILL'); } catch {} }
  assert.equal(a, false, 'grandchild survived the sync deadline');
});
await t('thread send: guard timeout under sif.required holds as guard_unavailable (re-armable); resend re-screens and sends', async () => {
  resetGuardBreaker(); const d = lock({ enabled: true, required: true }); const id = 'a3'.repeat(16); putThreadMsg(d, id);
  const { inbox, store } = openStores(d); const send = fakeSend();
  const rt = { inbox, store, project: d, hooksDir: join(d, '.claude', 'hooks') };
  const guard = (o) => outboundGuardCheck({ project: d, hooksDir: rt.hooksDir, to: o.to, text: BODY, timeoutMs: 400 });
  const [r] = await sendOutboxIds({ rt, ids: [id], helper: 'h', identityFile: 'i', relays: ['r'], send, canSendTo: ALLOW, guard });
  assert.equal(r.error, 'guard_unavailable'); assert.equal(send.calls.length, 0);
  const rec = inbox.outboxGet(id); assert.equal(rec.state, 'held'); assert.equal(rec.lastError, 'guard_unavailable');
  writeFileSync(join(d, '.claude', 'hooks', 'sif-guard.sh'), '#!/bin/bash\ncat >/dev/null\necho \'{"decision":"pass"}\'\n', { mode: 0o755 }); resetGuardBreaker();
  const [r2] = await sendOutboxIds({ rt, ids: [id], helper: 'h', identityFile: 'i', relays: ['r'], send, canSendTo: ALLOW, states: ['pending', 'failed', 'held'] });
  assert.equal(r2.relayAccepted, true, JSON.stringify(r2)); assert.equal(inbox.outboxGet(id).state, 'sent');
});

// ---- round 14: outage vs quarantine, duplicate keys, guardEnabled ----
const { guardEnabled, topLevelKeyCount } = await import('../lib/a2a-outbound-guard.mjs');
const rawGuard = (d, body) => writeFileSync(join(d, '.claude', 'hooks', 'sif-guard.sh'), `#!/bin/bash\ncat >/dev/null\n${body}\n`, { mode: 0o755 });
await t('R14: exit 10 + status error-failclosed => guard_unavailable (unavailable:true); a content flag (status flagged / no status) stays quarantine', () => {
  const d = mkProject('pass', { enabled: true, required: true }); resetGuardBreaker(); delete process.env.A2A_GUARD_BREAKER_SEC;
  rawGuard(d, `echo '{"status":"error-failclosed","decision":"quarantine","reasons":["guard-unreachable"]}'; exit 10`);
  let r = chk(d); assert.equal(r.allow, false); assert.equal(r.reason, 'guard_unavailable'); assert.equal(r.unavailable, true);
  rawGuard(d, `echo '{"status":"flagged","decision":"quarantine"}'; exit 10`); r = chk(d); assert.equal(r.reason, 'quarantine'); assert.ok(!r.unavailable);
  rawGuard(d, `echo '{"decision":"quarantine"}'; exit 10`); r = chk(d); assert.equal(r.reason, 'quarantine');
  rawGuard(d, `echo 'not json'; exit 10`); r = chk(d); assert.equal(r.reason, 'quarantine');
  rawGuard(d, `echo '{"status":"error-failclosed","decision":"quarantine"}'; exit 3`); r = chk(d); assert.equal(r.reason, 'guard_failed');
});
await t('R14: duplicate top-level decision keys never pass (node); a nested decision key is not a duplicate', () => {
  const d = mkProject('pass'); resetGuardBreaker();
  rawGuard(d, `echo '{"decision":"quarantine","decision":"pass"}'`); assert.equal(chk(d).allow, false);
  rawGuard(d, `echo '{"decision":"pass","x":"a","decision":"pass"}'`); assert.equal(chk(d).allow, false);
  rawGuard(d, `echo '{"decision":"pass","reasons":[{"decision":"q"}],"detail":"a \\"decision\\": b"}'`); assert.equal(chk(d).allow, true);
  assert.equal(topLevelKeyCount('{"a":{"decision":1},"decision":2}', 'decision'), 1);
});
await t('R14: guardEnabled: disabled / enabled / missing script / env override', () => {
  const d = mkProject('pass', { enabled: true }); const keep = { e: process.env.SIF_ENABLED };
  try {
    delete process.env.SIF_ENABLED;
    assert.equal(guardEnabled(d), true);
    assert.equal(guardEnabled(mkProject('pass')), false, 'sif not configured');
    assert.equal(guardEnabled(mkProject('pass', { enabled: false })), false);
    assert.equal(guardEnabled(mkProject(null, { enabled: true })), false, 'script missing');
    assert.equal(guardEnabled(mkProject(null, { enabled: true, required: true })), true, 'required + missing script: the check must run and block');
    process.env.SIF_ENABLED = '0'; assert.equal(guardEnabled(d), false, 'env disables');
    process.env.SIF_ENABLED = '1'; assert.equal(guardEnabled(mkProject('pass')), true, 'env enables');
  } finally { if (keep.e === undefined) delete process.env.SIF_ENABLED; else process.env.SIF_ENABLED = keep.e; }
});

// ---- round 18 ----
await t('R18-F3 error-failopen pass carries failopen:true; a clean pass does not', () => {
  const d = mkProject('pass'); writeFileSync(join(d, '.claude', 'hooks', 'sif-guard.sh'), `#!/bin/bash\ncat >/dev/null\necho '{"decision":"pass","status":"error-failopen"}'\n`, { mode: 0o755 });
  const r = chk(d); assert.equal(r.allow, true); assert.equal(r.failopen, true);
  assert.equal(chk(mkProject('pass')).failopen, undefined);
});
await t('R18-F4 missing required guard is an outage (unavailable:true), not a content verdict', () => {
  const r = chk(mkProject(null, { enabled: true, required: true }));
  assert.equal(r.allow, false); assert.equal(r.reason, 'guard_missing_required'); assert.equal(r.unavailable, true);
  const d = mkProject(null, { enabled: true, required: true }); const hl = join(d, 'helper.log'); const p = plain(d, hl);
  assert.equal(p.status, 2); assert.ok(!existsSync(hl));
  const ob = new Inbox(inboxRootFor(d)).outboxList(); assert.equal(ob[0].lastError, 'guard_unavailable');
});

// ---- round 35: `--text-file -` reads stdin (like a2a-session.mjs) ----
await t('R35-1 a2a-send --text-file - reads the body from stdin; a missing file is a clean error', () => {
  const d = mkProject('pass'); const hl = join(d, 'helper.log');
  const env = { ...process.env, TEAM_SPHERE_HELPER: join(REPO, 'test', 'lib', 'fake-helper.mjs'), FAKE_HELPER_LOG: hl };
  const r = spawnSync('node', [join(REPO, 'lib', 'a2a-send.mjs'), '--project', d, '--to', PEER, '--text-file', '-'], { encoding: 'utf-8', input: BODY, env });
  assert.equal(r.status, 0, r.stderr); assert.ok(readFileSync(hl, 'utf-8').includes(BODY));
  const m = spawnSync('node', [join(REPO, 'lib', 'a2a-send.mjs'), '--project', d, '--to', PEER, '--text-file', join(d, 'nope')], { encoding: 'utf-8', env });
  assert.notEqual(m.status, 0); assert.match(m.stderr, /cannot read text file: ENOENT/);
});

process.exit(fail);
