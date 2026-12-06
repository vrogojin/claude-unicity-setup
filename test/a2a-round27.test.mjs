// a2a-round27.test.mjs - review round 26 of PR #93 (cheap local hardening of prune / worker guard / doctor / sweep / lock code; threat model in
// docs/a2a-identity-model.md "Threat model and known residuals" and docs/TECH-DEBT.md). One regression test per fixed item; every behavioural test fails on 034a7b7
// (run with A2A_LIB_DIR=<extract of 034a7b7's lib/>), except R27-5 (a test-quality item: it replaces a vacuous static check, see test/a2a-round23.test.mjs R23-H1m)
// and R27-7 (documentation). Hermetic.   node test/a2a-round27.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync, lstatSync, utimesSync, realpathSync, renameSync, chmodSync, symlinkSync } from 'node:fs';
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir, hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const LIB = process.env.A2A_LIB_DIR || join(REPO, 'lib');   // A2A_LIB_DIR: run against another revision's lib/ (regression check)
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-round27-')));
const BR = join(TMP, 'bridge'); const SESS = join(TMP, 'sessions'); mkdirSync(SESS, { recursive: true }); mkdirSync(BR, { recursive: true, mode: 0o700 });
process.on('exit', () => { try { execFileSync('chmod', ['-R', 'u+rwx', TMP]); } catch {} try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
writeFileSync(join(BR, 'bridge.json'), JSON.stringify({ courier: { bin: join(HERE, 'lib/fake-courier.mjs'), timeoutSec: 10 } }));
Object.assign(process.env, { A2A_BRIDGE_DIR: BR, A2A_SESSIONS_DIR: SESS });
const BL = await import(join(LIB, 'a2a-bridge-lib.mjs'));
const { BridgeStore, answerFileOf, promptFileOf } = BL;
const INB = await import(join(LIB, 'a2a-inbox.mjs'));
const { Inbox, inboxRootFor } = INB;
const SD = await import(join(LIB, 'a2a-safe-dir.mjs')); SD.setUnsafeDirReporter(() => {}); if (SD.setOperatorRootLogger) SD.setOperatorRootLogger(() => {});
const SA = await import(join(LIB, 'a2a-adapters', 'session.mjs'));
const { Worker, loadWakeConfig } = await import(join(LIB, 'a2a-worker.mjs'));

let failed = 0, passed = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => createHash('sha256').update(`round27|${n}`).digest('hex');
const ME = process.pid; const PEER = 'a'.repeat(64); const SELF = 'b'.repeat(64); const OWNER = `sid-${ME}`;
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
let seq = 0; const iso = () => new Date().toISOString();
const wf = fs.writeFileSync.bind(fs);
const json = (f) => JSON.parse(readFileSync(f, 'utf-8'));
const H = 3600000; const D = 24 * H; const TTL = 600000;
const atTime = (ms, fn) => { const real = Date.now; Date.now = () => ms; try { return fn(); } finally { Date.now = real; } };
// prune's monotonic clock (round 27 seam; absent on 034a7b7, where only the wall clock exists)
let MONO = 1e9; const monoSeam = !!BL._setPruneMonoForTest; if (monoSeam) BL._setPruneMonoForTest(() => MONO);

function mkWorkerProject({ harnessCfg = null } = {}) {
  const base = join(TMP, `w${++seq}`); const project = join(base, 'project'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  const selfHex = (seq.toString(16).padStart(2, '0') + SELF).slice(0, 64);
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + selfHex }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] } }));
  Object.assign(process.env, { CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json'), TEAM_SPHERE_HELPER: join(HERE, 'lib/fake-helper.mjs'), FAKE_HELPER_LOG: join(base, 'sent.jsonl'), FAKE_HELPER_COUNT: join(base, 'sent.count'), FAKE_HELPER_FAIL_FIRST: '0' });
  const reg = (...a) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: process.env });
  reg('upsert-pending', '--pubkey', PEER, '--name', 'peer-bee', '--intro', 'hi'); reg('authorize', PEER, 'chat');
  const id = JSON.parse(readFileSync(join(project, '.claude/agent/identity.json'), 'utf-8')).public_key.slice(2);
  writeFileSync(join(project, '.claude/agent/binding.json'), JSON.stringify({ id, state: 'active', epoch: 1, native_ref: OWNER, adapter: 'claude-headless' }));
  if (harnessCfg) writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify({ version: 1, enabled: true, harness: 'session', workspace: project, session: 'a2a-test', timeoutSec: 20, sweepSec: 3600, backoffSec: [0.01], replyBackoffMs: 10, maxDispatchAttempts: 3, maxReplyAttempts: 3, ...harnessCfg }));
  writeFileSync(join(SESS, `${ME}.json`), JSON.stringify({ pid: ME, sessionId: OWNER, name: 'fake-session', status: 'idle', cwd: '/x', kind: 'interactive' }));
  new BridgeStore().mutateRegistry((r) => { r.sessions[selfHex] = { project, pid: ME, sessionId: OWNER, receiverClass: 'bypass', registeredAt: iso() }; });
  return { base, project, selfHex, ib: new Inbox(inboxRootFor(project)) };
}
function queueMsg(P, n) {
  const id = hex(n + seq * 1000); const kind = 'a2a.message';
  const body = JSON.stringify({ a2a: 1, kind, id: `env-${id.slice(-8)}`, correlationId: `conv-${n}`, receipts: true, text: 'q' });
  P.ib.put({ id, type: 'dm', from: PEER, to: P.selfHex, body, wrap_created_at: 1 }, { route: 'live' });
  P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, kind, skill: '', inReplyTo: '', noReply: false } });
  return id;
}
function ready(P, n) {
  const id = queueMsg(P, n); const kind = 'a2a.message';
  const st = new BridgeStore();
  const put = st.ensureDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: 'cc', kind, prompt: 'peer text' });
  st.updateDelivery(put.rec.key, (r) => { r.state = 'delivered'; r.attempts = 1; r.owner = OWNER; r.sessionId = OWNER; r.deliveredAt = iso(); return r; });
  const af = answerFileOf(P.project, id); mkdirSync(dirname(af), { recursive: true, mode: 0o700 }); P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started');
  return { id, st, key: put.rec.key, af, pf: promptFileOf(P.project, id) };
}
const inboxFile = (P, r) => join(P.project, '.claude', 'agent', 'a2a', 'inbox', `${r.id}.json`);
const setInbox = (P, r, state) => { const f = inboxFile(P, r); const j = json(f); j.state = state; wf(f, JSON.stringify(j)); };
const oldRec = (P, r, extra = {}, inbox = 'ambiguous', daysAgo = 20) => {
  const o = new Date(Date.now() - daysAgo * D).toISOString();
  r.st.updateDelivery(r.key, (x) => { x.createdAt = o; x.deliveredAt = o; x.state = 'delivered'; Object.assign(x, extra); return x; });
  setInbox(P, r, inbox);
};
const kept = (r) => existsSync(r.st.dpath(r.key));
const rec = (r) => json(r.st.dpath(r.key));
// hourly passes from wall time w0 for `hours` hours, the monotonic clock advancing in step (as a running bridge would)
const hourly = (st, w0, hours, opts = {}) => { for (let h = 1; h <= hours; h++) { MONO += H; atTime(w0 + h * H, () => st.prune(7, opts)); } };
const doctor = (project, env = {}) => spawnSync(process.execPath, [join(LIB, 'a2a-doctor.mjs'), '--project', project, '--json'], { encoding: 'utf-8', env: { ...process.env, ...env }, timeout: 60000 });
const repOf = (r) => { let rep = null; try { rep = JSON.parse(r.stdout); } catch { /* crashed */ } assert.ok(rep, `the doctor crashed: ${String(r.stderr).split('\n').slice(0, 3).join(' | ')}`); return rep; };
const bsf = join(BR, 'bridge-status.json');

console.log('== (1a) gone-project pruning: wall-clock steps alone never drop a record ==');
await t('R27-1a: a forward clock correction of 25 h (and of 8 days) after ONE gone observation, with 3 ms of real time elapsed, does not drop the record', () => {
  const P = mkWorkerProject(); const r = ready(P, 1); oldRec(P, r); rmSync(P.base, { recursive: true, force: true });
  const t0 = Date.now();
  atTime(t0, () => r.st.prune(7)); assert.ok(kept(r), 'dropped on the first gone pass');
  MONO += 3; atTime(t0 + 25 * H, () => r.st.prune(7)); assert.ok(kept(r), `dropped after a 25 h wall-clock step with 3 ms of monotonic time: ${JSON.stringify(r.st.pruneInfo)}`);
  MONO += 3; atTime(t0 + 8 * D, () => r.st.prune(7)); assert.ok(kept(r), 'dropped after an 8-day wall-clock step');
});
await t('R27-1a2: after a RESTART (a new store, no monotonic evidence) an old persisted first-gone time does not drop the record on the first visits', () => {
  const P = mkWorkerProject(); const r = ready(P, 2); oldRec(P, r); rmSync(P.base, { recursive: true, force: true });
  const t0 = Date.now(); const old = new Date(t0 - 3 * D).toISOString();
  r.st.updateDelivery(r.key, (x) => { x.goneFirstAt = old; x.goneSeen = 7; x.goneLastAt = new Date(t0 - 30 * 60000).toISOString(); return x; });
  const fresh = new BridgeStore(); atTime(t0, () => fresh.prune(7)); assert.ok(kept(r), 'a restarted bridge dropped the record on its first visit');
  MONO += 60000; atTime(t0 + 60000, () => fresh.prune(7)); assert.ok(kept(r), 'a restarted bridge dropped the record after 1 minute of monotonic time');
});
await t('R27-1a3: hourly passes with real (monotonic) time: kept at 23 h, dropped once 24 h of monotonic and wall time have passed (dropped_gone_project)', () => {
  const P = mkWorkerProject(); const r = ready(P, 3); oldRec(P, r); rmSync(P.base, { recursive: true, force: true }); const st = new BridgeStore(); const t0 = Date.now();
  atTime(t0, () => st.prune(7)); hourly(st, t0, 23); assert.ok(kept(r), 'dropped before 24 h');
  hourly(st, t0 + 23 * H, 2); assert.equal(kept(r), false, `not dropped after 25 h of hourly passes: ${JSON.stringify(st.pruneInfo)}`);
});

console.log('== (1b) the first-gone time does not survive a reappearance / a visit gap / newer activity ==');
await t('R27-1b: a visit gap larger than two pass intervals restarts the clock (no drop on the visit after the gap)', () => {
  const P = mkWorkerProject(); const r = ready(P, 4); oldRec(P, r); rmSync(P.base, { recursive: true, force: true }); const st = new BridgeStore(); const t0 = Date.now();
  atTime(t0, () => st.prune(7)); MONO += 30 * H; atTime(t0 + 30 * H, () => st.prune(7));
  assert.ok(kept(r), `dropped on the first visit after a 30 h gap: ${JSON.stringify(st.pruneInfo)}`);
  if (monoSeam) assert.equal(Date.parse(rec(r).goneFirstAt), t0 + 30 * H, 'the clock did not restart after the gap');
});
await t('R27-1b2: record activity NEWER than the persisted first-gone time resets it (no drop)', () => {
  const P = mkWorkerProject(); const r = ready(P, 5); oldRec(P, r, {}, 'ambiguous', 20); rmSync(P.base, { recursive: true, force: true });
  r.st.updateDelivery(r.key, (x) => { x.goneFirstAt = new Date(Date.now() - 25 * D).toISOString(); x.goneSeen = 3; x.goneLastAt = new Date(Date.now() - 30 * 60000).toISOString(); return x; });
  r.st.prune(7); assert.ok(kept(r), `a gone-observation OLDER than the record's last activity dropped the record: ${JSON.stringify(r.st.pruneInfo)}`);
});
await t('R27-1b3: a project that reappears with its a2a root clears goneFirstAt/goneSeen/goneLastAt', () => {
  const P = mkWorkerProject(); const r = ready(P, 6); oldRec(P, r, {}, 'started'); const away = `${P.base}.away`; renameSync(P.base, away);
  r.st.prune(7); assert.ok(rec(r).goneFirstAt, 'first-gone time not recorded'); renameSync(away, P.base);
  r.st.prune(7); const x = rec(r); assert.equal(x.goneFirstAt, undefined); assert.equal(x.goneSeen, undefined); assert.equal(x.goneLastAt, undefined);
});

console.log('== (1c) inboxOpenSeen = last observed open, refreshed on every visit ==');
await t('R27-1c: an open inbox of a record still within its TTL is recorded (inboxOpenSeen); once observed closed it is removed', () => {
  const P = mkWorkerProject(); const r = ready(P, 7); setInbox(P, r, 'started');   // fresh record: NOT past the TTL
  r.st.prune(7); assert.ok(rec(r).inboxOpenSeen, 'an open inbox seen before the TTL was not recorded (a project deleted later would fall to the 24 h rule)');
  setInbox(P, r, 'done'); r.st.prune(7); assert.equal(rec(r).inboxOpenSeen, undefined, 'inboxOpenSeen kept after the inbox was observed closed');
});

console.log('== (1d) bounded retirement: project present, .claude/agent/a2a positively absent ==');
await t('R27-1d: a2a root ENOENT: kept at 8 days, retired after the 30-day grace over >= 2 passes (dropped_a2a_root_missing + lost cycle), nothing created', () => {
  const P = mkWorkerProject(); const r = ready(P, 8); oldRec(P, r, {}, 'ambiguous', 40); const root = inboxRootFor(P.project);
  rmSync(root, { recursive: true, force: true }); const st = new BridgeStore(); const t0 = Date.now(); const opts = { passMs: 10 * D };   // sparse visits (gap rule: 30 days)
  atTime(t0, () => st.prune(7, opts)); MONO += 8 * D; atTime(t0 + 8 * D, () => st.prune(7, opts)); assert.ok(kept(r), 'retired after 8 days');
  MONO += 8 * D; atTime(t0 + 16 * D, () => st.prune(7, opts)); MONO += 8 * D; atTime(t0 + 24 * D, () => st.prune(7, opts)); MONO += 7 * D; atTime(t0 + 31 * D, () => st.prune(7, opts));
  assert.equal(kept(r), false, `not retired after 31 days: ${JSON.stringify(st.pruneInfo)}`);
  const line = (st.pruneInfo.droppedA2aMissing || []).find((x) => x.startsWith(`${r.id.slice(0, 20)}:dropped_a2a_root_missing`));
  assert.ok(line && /lost_cycle=inc:[0-9a-f]+,gen:\d+,state:delivered/.test(line), `no dropped_a2a_root_missing line with the lost cycle: ${JSON.stringify(st.pruneInfo)}`);
  assert.equal(existsSync(root), false, 'prune re-created the a2a root');
});
await t('R27-1d2: EACCES on .claude/agent is distinct: kept past the grace; reported as unavailable for >= 7 days; the doctor shows bridge_prune_project_unavailable', () => {
  if (IS_ROOT || process.platform === 'win32') { console.log('        (skipped: root / no permission bits)'); return; }
  const P = mkWorkerProject(); const r = ready(P, 9); oldRec(P, r, {}, 'ambiguous', 40); const ag = join(P.project, '.claude', 'agent');
  const st = new BridgeStore(); const t0 = Date.now(); const opts = { passMs: 10 * D };
  chmodSync(ag, 0o000);
  try { atTime(t0, () => st.prune(7, opts)); MONO += 31 * D; atTime(t0 + 31 * D, () => st.prune(7, opts)); MONO += H; atTime(t0 + 31 * D + H, () => st.prune(7, opts)); } finally { chmodSync(ag, 0o700); }
  assert.ok(kept(r), 'a record of an EACCES project was dropped');
  assert.ok((st.pruneInfo.unavailableLong || []).some((x) => x.startsWith(r.id.slice(0, 20))), `not reported as unavailable for >= 7 days: ${JSON.stringify(st.pruneInfo)}`);
  wf(bsf, JSON.stringify({ pid: process.pid, ts: Math.floor(Date.now() / 1000), prune: { at: iso(), pruned: 0, failed: 0, persistErrors: 0, abandoned: 0, busy: 0, unavailableLong: st.pruneInfo.unavailableLong || [] } }));
  try { const rep = repOf(doctor(P.project)); assert.ok(rep.degraded.some((d) => d.code === 'bridge_prune_project_unavailable'), `no degraded line: ${JSON.stringify(rep.degraded)}`); } finally { rmSync(bsf, { force: true }); }
});

console.log('== (2) the in-lock guard never renews the lease ==');
await t('R27-2: guard({inLock}) with a renewal older than TTL/3 refuses ("lease renewal due") WITHOUT renewing; the session adapter renews outside the locks and retries', async () => {
  const P = mkWorkerProject({ harnessCfg: { leaseTtlSec: 1.5, bridge: { answerTimeoutSec: 2, deliveryTimeoutSec: 1 } } }); const id = queueMsg(P, 20);
  const lc = loadWakeConfig(P.project); assert.ok(lc.ok, `config: ${lc.errors}`);
  const w = new Worker({ project: P.project, cfg: lc.cfg, log: process.env.W_DEBUG ? (m) => console.error('  [worker]', m) : () => {} }); await w.start(); clearInterval(w.leaseTimer);
  let verdict; let renewsInLock = -1; let outside = null;
  w.adapter.ready = async () => ({ ok: true });   // no bridge in this unit test: the fake runTurn below stands in for the delivery
  w.adapter.runTurn = async ({ guard }) => {
    await sleep(700);   // > TTL/3 (500 ms) since the last renewal
    const real = w.ib.renewLease.bind(w.ib); let n = 0; w.ib.renewLease = (...a) => { n++; return real(...a); };
    try { verdict = guard({ inLock: true }); renewsInLock = n; outside = guard(); } finally { w.ib.renewLease = real; }
    return { status: 'held', error: 'test' };
  };
  try { await w.drain(); } finally { w.stop(); }
  assert.equal(renewsInLock, 0, 'the in-lock guard renewed the lease (took the lease lock while delivery/answer locks are held)');
  assert.notEqual(verdict, true, 'an expired cached renewal was accepted in-lock');
  assert.equal(verdict, 'guard refused: lease renewal due', `refusal reason: ${JSON.stringify(verdict)}`); assert.equal(outside, true, 'the out-of-lock guard (renews) refused');
  // the session adapter: the first in-lock evaluation refuses with the renewal reason -> renewed outside (guard() without inLock) -> ensureDelivery retried -> published
  const P2 = mkWorkerProject(); const id2 = queueMsg(P2, 21); const calls = [];
  const ad = new SA.SessionAdapter({ deliveryTimeoutSec: 1, answerTimeoutSec: 1 }, P2.project, { project: P2.project, selfHex: P2.selfHex, inboxRoot: inboxRootFor(P2.project), lib: LIB });
  let first = true; const g = (o) => { calls.push(o && o.inLock ? 'in' : 'out'); if (o && o.inLock && first) { first = false; return 'guard refused: lease renewal due'; } return true; };
  const res = await ad.runTurn({ prompt: 'p', msgId: id2, timeoutMs: 3000, meta: { peer: 'cc', kind: 'a2a.message' }, guard: g }); ad.close?.();
  assert.ok(new BridgeStore().getDelivery(new BridgeStore().keyFor(id2, P2.selfHex)), `the delivery was not published after the out-of-lock renewal (status ${res.status}, guard calls ${calls})`);
  assert.ok(calls.indexOf('out', calls.indexOf('in')) > 0, `no out-of-lock renewal after the refusal: ${calls}`);
  void id;
});

console.log('== (3) doctor: a malformed worker-status.json is reported, never silently "not running" ==');
const statusFile = (P) => join(inboxRootFor(P.project), 'worker-status.json');
for (const [tag, text] of [['invalid JSON', '{"pid": 1, '], ['[]', '[]'], ['object ts', JSON.stringify({ pid: process.pid, ts: { n: 1 }, adapter: { ok: true } })]]) {
  await t(`R27-3 ${tag}: note "status unreadable (malformed)" + degraded worker_status_malformed`, () => {
    const P = mkWorkerProject(); mkdirSync(inboxRootFor(P.project), { recursive: true }); wf(statusFile(P), text);
    const rep = repOf(doctor(P.project));
    assert.ok((rep.notes || []).some((n) => /worker-status\.json: status unreadable \(malformed\)/.test(n.detail)), `no malformed note: ${JSON.stringify(rep.notes)}`);
    assert.ok(rep.degraded.some((d) => d.code === 'worker_status_malformed'), `no degraded flag: ${JSON.stringify(rep.degraded)}`);
  });
}
await t('R27-3 missing file: no malformed note (missing is not malformed)', () => {
  const P = mkWorkerProject(); const rep = repOf(doctor(P.project));
  assert.equal((rep.notes || []).some((n) => /status unreadable/.test(n.detail)), false, JSON.stringify(rep.notes)); assert.equal(rep.degraded.some((d) => d.code === 'worker_status_malformed'), false);
});

console.log('== (4) refused entries over the tracking cap: one bounded aggregate diagnostic ==');
await t('R27-4: 1,001 unchanged refused sub-directories: no per-entry event keeps renewing; one aggregate event, renewed at most once per hour', () => {
  const d = join(TMP, `cap-${++seq}`, 'session-answers', '.staging'); mkdirSync(d, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 1001; i++) mkdirSync(join(d, `s${String(i).padStart(4, '0')}`), { mode: 0o700 });
  const c = { mono: 1e6, wall: Date.now() }; const sw = new BL.DebrisSweeper({ mono: () => c.mono, wall: () => c.wall, ttlMs: TTL }); const dirs = [{ dir: d, root: dirname(dirname(d)) }];
  const tick = (ms) => { c.mono += ms; c.wall += ms; sw.sweep(dirs, { budgetMs: 1e9 }); };
  for (let i = 0; i < 6; i++) tick(60000);   // two full cycles over the directory
  const snap = () => JSON.stringify(sw.totals.recent.map((e) => [e.what, e.at]).sort());
  const before = snap(); const w0 = c.wall;
  for (let i = 0; i < 5; i++) tick(10 * 60000);   // 50 more minutes of sweeps
  const renewed = sw.totals.recent.filter((e) => Date.parse(e.at) > w0).map((e) => e.what);
  assert.deepEqual(renewed, [], `events renewed within the hour (the untracked entry looks "first seen" every time): ${renewed.slice(0, 3)}`); assert.equal(snap(), before);
  for (let i = 0; i < 4; i++) tick(20 * 60000);   // past the hour
  const agg = sw.totals.recent.filter((e) => e.what === 'refused_entries_untracked' && Date.parse(e.at) > w0);
  assert.equal(agg.length, 1, `the aggregate diagnostic was not renewed once after the hour: ${JSON.stringify(sw.totals.recent.slice(-3))}`);
  assert.equal(sw.totals.recent.filter((e) => e.what.startsWith('refused_entry:') && Date.parse(e.at) > w0).length, 0, 'per-entry events renewed');
  assert.ok(sw.totals.untrackedRefused >= 1, 'the untracked count is not reported'); sw.close();
});

console.log('== (5) behavioural: stageFile through a plain-path wrapper refuses a planted symlink ==');
await t('R27-5: createOnceFile/stageFile called with a plain path whose .staging is a symlink to a victim directory: E_UNSAFE_DIR, nothing written there', () => {
  const P = mkWorkerProject(); const r = ready(P, 50); const vic = join(TMP, `victim-${++seq}`); mkdirSync(vic, { mode: 0o700 });
  const sd = join(dirname(r.af), '.staging'); rmSync(sd, { recursive: true, force: true }); symlinkSync(vic, sd);
  const plainWrapper = (p, c) => BL.stageFile(p, c);   // an unchecked caller that only knows the path
  let err = null; try { plainWrapper(r.af, 'x'); } catch (e) { err = e; }
  assert.ok(err && err.code === 'E_UNSAFE_DIR', `expected E_UNSAFE_DIR, got ${err && (err.code || err.message)}`); assert.deepEqual(readdirSync(vic), [], 'written through the planted symlink');
});

console.log('== (6a) foreign-owned lock directories: accurate message, first-seen time, doctor line, prune counts them apart ==');
await t('R27-6a: the timeout names the other uid and says the holder was not inspected (not "left for the operator"); the report keeps firstAt + uid', () => {
  if (typeof process.getuid !== 'function') { console.log('        (skipped: no uid concept)'); return; }
  const ib = new Inbox(join(TMP, `fl-${++seq}`)); const L = ib.dirs.locks; mkdirSync(L, { recursive: true }); const lp = join(L, 'probe.lock'); mkdirSync(lp, { mode: 0o700 });
  const prev = INB._setLockUidForTest(process.getuid() + 4242); let msg = '';
  try { try { ib.withLock('probe', () => {}, { timeoutMs: 200 }); } catch (e) { msg = e.message; } try { ib.withLock('probe', () => {}, { timeoutMs: 100 }); } catch { /* again */ } } finally { INB._setLockUidForTest(prev); }
  assert.match(msg, /owned by another uid \(\d+\): its holder was not inspected/, msg); assert.doesNotMatch(msg, /left for the operator/, msg);
  const e = INB.lockLeftoverReports().find((x) => x.path === lp && x.code === 'foreign_owner');
  assert.ok(e && e.firstAt && Number.isInteger(e.uid), `report lacks firstAt/uid: ${JSON.stringify(e)}`); assert.ok(Date.parse(e.firstAt) <= Date.parse(e.at));
});
await t('R27-6a2: a2a-doctor flags a foreign-owned lock blocking for > 10 minutes (lock_foreign_owner), not a fresh one', () => {
  const P = mkWorkerProject(); mkdirSync(inboxRootFor(P.project), { recursive: true }); const now = Date.now();
  const doc = (firstAgoMs) => ({ pid: process.pid, ts: Math.floor(now / 1000), adapter: { ok: true }, degraded: [], debris: { lockLeftovers: [{ path: '/x/locks/d-k.lock', code: 'foreign_owner', at: new Date(now).toISOString(), firstAt: new Date(now - firstAgoMs).toISOString(), uid: 4242 }] } });
  wf(statusFile(P), JSON.stringify(doc(60000))); let rep = repOf(doctor(P.project)); assert.equal(rep.degraded.some((d) => d.code === 'lock_foreign_owner'), false, 'flagged after 1 minute');
  wf(statusFile(P), JSON.stringify(doc(15 * 60000))); rep = repOf(doctor(P.project));
  const d = rep.degraded.find((x) => x.code === 'lock_foreign_owner'); assert.ok(d, `not flagged after 15 minutes: ${JSON.stringify(rep.degraded)}`); assert.match(d.fix, /operator must remove/);
});
await t('R27-6a3: prune counts a delivery blocked by a foreign-owned d-<key> lock in pruneInfo.foreignLocks (not just "busy")', () => {
  if (typeof process.getuid !== 'function') { console.log('        (skipped: no uid concept)'); return; }
  const P = mkWorkerProject(); const r = ready(P, 60); oldRec(P, r); const st = new BridgeStore();
  const lp = join(BR, 'state', 'locks', `d-${r.key}.lock`); mkdirSync(lp, { recursive: true, mode: 0o700 });
  const prev = INB._setLockUidForTest(process.getuid() + 4242);
  try { st.prune(7, { lockMs: 50 }); } finally { INB._setLockUidForTest(prev); rmSync(lp, { recursive: true, force: true }); }   // (the fake uid makes every existing lock dir look foreign: other records count too)
  assert.ok(kept(r)); assert.ok(st.pruneInfo.foreignLocks >= 1, `foreign lock not counted apart: ${JSON.stringify(st.pruneInfo)}`);
});

console.log('== (6b) steal-guard minimum age: a future mtime never extends the block; observation accumulates across calls ==');
const lockSetup = (tag) => {
  const ib = new Inbox(join(TMP, `lk-${tag}-${++seq}`)); const L = ib.dirs.locks; mkdirSync(L, { recursive: true });
  const lp = join(L, 'probe.lock'); mkdirSync(lp, { mode: 0o700 }); const o = (Date.now() - 60000) / 1000; utimesSync(lp, o, o);   // ownerless + old: stale
  const guard = `${lp}.steal`; mkdirSync(guard, { mode: 0o700 }); return { ib, lp, guard };
};
await t('R27-6b: a dead stealer\'s guard with an mtime 1 h in the FUTURE is reclaimed after the minimum age of monotonic observation, accumulated by short calls', async () => {
  const { ib, guard } = lockSetup('future'); const f = (Date.now() + H) / 1000; utimesSync(guard, f, f);
  const prev = INB._setGuardTimingForTest({ minAgeMs: 400, observeMs: 0 }); let ran = false;
  try {
    for (let i = 0; i < 12 && !ran; i++) { try { ib.withLock('probe', () => { ran = true; }, { timeoutMs: 60, ownerlessMs: 10 }); } catch (e) { if (!/lock timeout/.test(e.message)) throw e; } await sleep(100); }
  } finally { INB._setGuardTimingForTest(prev); }
  assert.ok(ran, 'a guard with a future mtime blocked the lock although it was observed unchanged for longer than the minimum age');
  assert.equal(existsSync(guard), false, 'the stale guard is still there');
});

console.log('== (7) docs ==');
await t('R27-7: concurrency audit / identity model / bridge / TECH-DEBT / CHANGELOG wording matches the code', () => {
  const rd = (p) => readFileSync(join(REPO, p), 'utf-8');
  const audit = rd('docs/a2a-concurrency-audit.md'); assert.doesNotMatch(audit, /removed after 5 s of wall age/, 'audit still says five seconds of wall age');
  assert.match(audit, /30 s/, 'audit lacks the 30 s minimum guard age');
  assert.doesNotMatch(rd('docs/a2a-identity-model.md'), /or that another uid owns is renamed aside/, 'identity model still says foreign guards are parked');
  for (const f of ['docs/a2a-bridge.md', 'docs/TECH-DEBT.md', 'docs/a2a-identity-model.md', 'CHANGELOG.md', 'AGENTS.md']) assert.doesNotMatch(rd(f), /survives at least 24 h|at least 24 h over 2 passes/, `${f}: unqualified "at least 24 h" claim`);
  assert.match(rd('docs/TECH-DEBT.md'), /dropped_a2a_root_missing/, 'TECH-DEBT does not describe the bounded a2a-root retirement');
  assert.match(rd('CHANGELOG.md'), /review round 26/, 'CHANGELOG lacks the round-26 entry');
  for (const f of ['.github/workflows/ci.yml', 'test/ci-macos-emulation/run-ci.sh']) assert.match(rd(f), /a2a-round27\.test\.mjs/, `${f} does not run this test`);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
