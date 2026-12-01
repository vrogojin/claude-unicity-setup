// Outbound content guard on EVERY text-carrying sender: shared contract (lib/a2a-outbound-guard.mjs).
// Hermetic: guard stubs, a fake transport; no relay, no model.
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { outboundGuardCheck, GUARD_HELD_REASON } from '../lib/a2a-outbound-guard.mjs';
import { sendOutboxIds, openStores } from '../lib/a2a-thread-runtime.mjs';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';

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
    const [r] = await sendOutboxIds({ rt: { inbox, store, project: d, hooksDir: join(d, '.claude', 'hooks') }, ids: [id], helper: 'h', identityFile: 'i', relays: ['r'], send, canSendTo: () => true });
    const rec = inbox.outboxGet(id);
    if (allow) { assert.equal(r.relayAccepted, true); assert.equal(rec.state, 'sent'); assert.equal(send.calls.length, 1); }
    else { assert.equal(send.calls.length, 0); assert.equal(r.relayAccepted, false); assert.equal(r.error, GUARD_HELD_REASON); assert.equal(rec.state, 'held'); assert.equal(rec.lastError, GUARD_HELD_REASON); }
  });
}
await t('thread resend: a guard-held record is not re-armed by a later resend (guard flipped to PASS: neither guard nor transport runs again)', async () => {
  const d = mkProject('quarantine'); const id = 'a2'.repeat(16); putThreadMsg(d, id);
  const { inbox, store } = openStores(d); const send = fakeSend();
  const rt = { inbox, store, project: d, hooksDir: join(d, '.claude', 'hooks') };
  await sendOutboxIds({ rt, ids: [id], helper: 'h', identityFile: 'i', relays: ['r'], send, canSendTo: () => true });
  assert.equal(inbox.outboxGet(id).state, 'held');
  writeFileSync(join(d, '.claude', 'hooks', 'sif-guard.sh'), `#!/bin/bash\necho ran >> "${join(d, 'guard-ran')}"\ncat >/dev/null\necho '{"decision":"pass"}'\n`, { mode: 0o755 });
  const [r2] = await sendOutboxIds({ rt, ids: [id], helper: 'h', identityFile: 'i', relays: ['r'], send, canSendTo: () => true, states: ['pending', 'failed', 'held', 'sent'] });
  assert.equal(send.calls.length, 0, 'transport must not run'); assert.equal(r2.relayAccepted, false);
  assert.ok(!existsSync(join(d, 'guard-ran')), 'guard must not run again for a held record'); assert.equal(inbox.outboxGet(id).state, 'held');
});
await t('control kinds (thread-ctl, receipt) carry no model text and are not screened', async () => {
  const d = mkProject('quarantine'); const id = 'a3'.repeat(16); putThreadMsg(d, id, 'thread-ctl', 'ctl');
  const { inbox, store } = openStores(d); const send = fakeSend();
  const [r] = await sendOutboxIds({ rt: { inbox, store, project: d, hooksDir: join(d, '.claude', 'hooks') }, ids: [id], helper: 'h', identityFile: 'i', relays: ['r'], send, canSendTo: () => true });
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
const { outboundGuardCheckAsync, guardDeadlineMs, guardTimeoutMs } = await import('../lib/a2a-outbound-guard.mjs');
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
  const r = await outboundGuardCheckAsync({ project: d, to: PEER, text: BODY, timeoutMs: 800 }); assert.equal(r.allow, false); assert.equal(r.reason, 'guard_timeout');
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

process.exit(fail);
