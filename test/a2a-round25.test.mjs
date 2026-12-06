// a2a-round25.test.mjs - review round 24 of PR #93 (cheap local hardening of the lock/sweep/prune/doctor code; threat model in docs/a2a-identity-model.md
// "Threat model and known residuals" and docs/TECH-DEBT.md). One regression test per fixed item; every behavioural test fails on a95155a. Hermetic.
// node test/a2a-round25.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync, statSync, lstatSync, symlinkSync, utimesSync, realpathSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-round25-')));
const BR = join(TMP, 'bridge'); const SESS = join(TMP, 'sessions'); mkdirSync(SESS, { recursive: true }); mkdirSync(BR, { recursive: true, mode: 0o700 });
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
Object.assign(process.env, { A2A_BRIDGE_DIR: BR, A2A_SESSIONS_DIR: SESS });
const BL = await import('../lib/a2a-bridge-lib.mjs');
const { BridgeStore, answerFileOf, promptFileOf } = BL;
const { Inbox, inboxRootFor } = await import('../lib/a2a-inbox.mjs');
const INB = await import('../lib/a2a-inbox.mjs');
const SD = await import('../lib/a2a-safe-dir.mjs'); SD.setUnsafeDirReporter(() => {}); if (SD.setOperatorRootLogger) SD.setOperatorRootLogger(() => {});

let failed = 0, passed = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const hex = (n) => createHash('sha256').update(`round25|${n}`).digest('hex');
const ME = process.pid; const PEER = 'a'.repeat(64); const SELF = 'b'.repeat(64); const OWNER = `sid-${ME}`;
let seq = 0; const iso = () => new Date().toISOString();
const wf = fs.writeFileSync.bind(fs);
const json = (f) => JSON.parse(readFileSync(f, 'utf-8'));
const ls = (d) => { try { return readdirSync(d).sort(); } catch { return []; } };
const TTL = 600000;
const clocks = (extra = {}) => { const c = { mono: 1e6, wall: Date.now() }; return { c, opts: { mono: () => c.mono, wall: () => c.wall, ttlMs: TTL, ...extra } }; };
// round 26 (item 6): the sweeper has no `list:` option any more - a deterministic (sorted) order is imposed through its REAL listing seam, the directory stream
const sortedOpendir = (p) => { const names = readdirSync(p).sort(); let i = 0; return { readSync: () => (i < names.length ? { name: names[i++] } : null), closeSync: () => {} }; };
const patch = (name, impl, fn) => { const real = fs[name]; fs[name] = function (...a) { return impl(real, this, a); }; syncBuiltinESMExports(); try { return fn(); } finally { fs[name] = real; syncBuiltinESMExports(); } };
const old = (ms) => { const s = (Date.now() - ms) / 1000; return [s, s]; };

function mkWorkerProject() {
  const base = join(TMP, `w${++seq}`); const project = join(base, 'project'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  const selfHex = (seq.toString(16).padStart(2, '0') + SELF).slice(0, 64);
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + selfHex }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] } }));
  Object.assign(process.env, { CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json'), TEAM_SPHERE_HELPER: join(HERE, 'lib/fake-helper.mjs'), FAKE_HELPER_LOG: join(base, 'sent.jsonl'), FAKE_HELPER_COUNT: join(base, 'sent.count') });
  const reg = (...a) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: process.env });
  reg('upsert-pending', '--pubkey', PEER, '--name', 'peer-bee', '--intro', 'hi'); reg('authorize', PEER, 'chat');
  const id = JSON.parse(readFileSync(join(project, '.claude/agent/identity.json'), 'utf-8')).public_key.slice(2);
  writeFileSync(join(project, '.claude/agent/binding.json'), JSON.stringify({ id, state: 'active', epoch: 1, native_ref: OWNER, adapter: 'claude-headless' }));
  writeFileSync(join(SESS, `${ME}.json`), JSON.stringify({ pid: ME, sessionId: OWNER, name: 'fake-session', status: 'idle', cwd: '/x', kind: 'interactive' }));
  new BridgeStore().mutateRegistry((r) => { r.sessions[selfHex] = { project, pid: ME, sessionId: OWNER, receiverClass: 'bypass', registeredAt: iso() }; });
  return { base, project, selfHex, ib: new Inbox(inboxRootFor(project)) };
}
function ready(P, n) {
  const id = hex(n + seq * 1000); const kind = 'a2a.message';
  const body = JSON.stringify({ a2a: 1, kind, id: `env-${id.slice(-8)}`, correlationId: `conv-${n}`, receipts: true, text: 'q' });
  P.ib.put({ id, type: 'dm', from: PEER, to: P.selfHex, body, wrap_created_at: 1 }, { route: 'live' });
  P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, kind, skill: '', inReplyTo: '', noReply: false } });
  const st = new BridgeStore();
  const put = st.ensureDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: 'cc', kind, prompt: 'peer text' });
  st.updateDelivery(put.rec.key, (r) => { r.state = 'delivered'; r.attempts = 1; r.owner = OWNER; r.sessionId = OWNER; r.deliveredAt = iso(); return r; });
  const af = answerFileOf(P.project, id); mkdirSync(dirname(af), { recursive: true, mode: 0o700 }); P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started');
  return { id, st, key: put.rec.key, af, pf: promptFileOf(P.project, id) };
}
const oldRec = (P, r, extra = {}) => {
  const o = new Date(Date.now() - 20 * 86400000).toISOString();
  r.st.updateDelivery(r.key, (x) => { x.createdAt = o; x.deliveredAt = o; x.state = 'delivered'; Object.assign(x, extra); return x; });
  const f = join(P.project, '.claude', 'agent', 'a2a', 'inbox', `${r.id}.json`); const j = json(f); j.state = 'ambiguous'; wf(f, JSON.stringify(j));
};
const doctor = (project) => spawnSync(process.execPath, [join(REPO, 'lib/a2a-doctor.mjs'), '--project', project, '--json'], { encoding: 'utf-8', env: process.env, timeout: 60000 });

console.log('== (1) a planted symlink at a lock path: only the link goes, never its target ==');
await t('R25-1a: locks/x.lock -> /outside with an ordinary /outside/owner: the lock is acquired, /outside/owner survives, the symlink itself is removed and reported', () => {
  const root = join(TMP, `lk-${++seq}`); const ib = new Inbox(root); const vic = join(TMP, `outside-${seq}`); mkdirSync(vic, { mode: 0o700 }); wf(join(vic, 'owner'), 'VICTIM');
  const lp = join(ib.dirs.locks, 'probe.lock'); symlinkSync(vic, lp);
  let ran = false; ib.withLock('probe', () => { ran = true; }, { timeoutMs: 15000 });
  assert.ok(ran, 'the lock was never acquired');
  assert.ok(existsSync(join(vic, 'owner')), 'the symlink TARGET\'s owner file was deleted'); assert.equal(readFileSync(join(vic, 'owner'), 'utf-8'), 'VICTIM');
  let gone = false; try { lstatSync(lp); } catch (e) { gone = e.code === 'ENOENT'; } assert.ok(gone, 'the planted symlink is still at the lock path');
  assert.ok(ls(ib.dirs.locks).every((n) => { try { return !lstatSync(join(ib.dirs.locks, n)).isSymbolicLink(); } catch { return true; } }), `a symlink grave was left: ${ls(ib.dirs.locks)}`);
  assert.equal(typeof INB.lockLeftoverReports, 'function'); assert.ok(INB.lockLeftoverReports().some((r) => r && r.path === lp && typeof r.at === 'string'), JSON.stringify(INB.lockLeftoverReports()));
});
await t('R25-1b: a planted symlink at the steal guard (x.lock.steal -> /outside): the link is removed (not followed), the stale lock is reclaimed, /outside is untouched', () => {
  const root = join(TMP, `lg-${++seq}`); const ib = new Inbox(root); const vic = join(TMP, `outside-g-${seq}`); mkdirSync(vic, { mode: 0o700 }); wf(join(vic, 'keep'), 'K');
  const lp = join(ib.dirs.locks, 'probe.lock'); mkdirSync(lp, { mode: 0o700 }); utimesSync(lp, ...old(60000));   // an ownerless, old lock dir: stale after the observation
  symlinkSync(vic, `${lp}.steal`);
  let ran = false; ib.withLock('probe', () => { ran = true; }, { timeoutMs: 12000 });
  assert.ok(ran, 'a symlinked steal guard blocked the lock'); assert.deepEqual(ls(vic), ['keep'], 'the guard target was modified');
});

console.log('== (2) a non-empty stale steal guard never blocks; graves are bounded ==');
await t('R25-2a: x.lock.steal holding a stray file: the stale guard is parked as a grave and the ownerless lock is reclaimed', () => {
  const root = join(TMP, `ng-${++seq}`); const ib = new Inbox(root); const lp = join(ib.dirs.locks, 'probe.lock');
  mkdirSync(lp, { mode: 0o700 }); utimesSync(lp, ...old(60000));
  const guard = `${lp}.steal`; mkdirSync(guard, { mode: 0o700 }); wf(join(guard, 'stray'), 'S'); utimesSync(guard, ...old(60000));
  let ran = false; ib.withLock('probe', () => { ran = true; }, { timeoutMs: 20000 });
  assert.ok(ran, 'the non-empty guard blocked every contender');
  const graves = ls(ib.dirs.locks).filter((n) => n.startsWith('probe.lock.steal.grave.'));
  assert.ok(graves.some((g) => existsSync(join(ib.dirs.locks, g, 'stray'))), `the stray file is parked in a guard grave (${ls(ib.dirs.locks)})`);
});
await t('R25-2b: more than LOCK_GRAVE_MAX graves: the oldest EMPTY graves are removed, graves with contents are kept', () => {
  const root = join(TMP, `gv-${++seq}`); const ib = new Inbox(root); const L = ib.dirs.locks;
  for (let i = 0; i < 40; i++) { const g = join(L, `old${i}.lock.stale.1.${i.toString(16).padStart(8, '0')}`); mkdirSync(g, { mode: 0o700 }); utimesSync(g, ...old(86400000 - i * 1000)); }
  const full = join(L, 'kept.lock.stale.2.0000abcd'); mkdirSync(full, { mode: 0o700 }); wf(join(full, 'planted'), 'P'); utimesSync(full, ...old(2 * 86400000));
  const lp = join(L, 'probe.lock'); mkdirSync(lp, { mode: 0o700 }); utimesSync(lp, ...old(60000));   // ownerless + old: the steal creates one more grave
  ib.withLock('probe', () => {}, { timeoutMs: 15000 });
  const graves = ls(L).filter((n) => /\.lock\.(stale|steal\.grave)\./.test(n));
  assert.ok(graves.length <= 33, `${graves.length} graves left (bound 32 + the one with contents)`); assert.ok(existsSync(join(full, 'planted')), 'a grave with contents was emptied');
});

console.log('== (3) a symlinked bridge ROOT chosen by the operator works; symlinks below it are refused ==');
await t('R25-3: BridgeStore on a symlinked bridge root writes the registry + a delivery record; a symlinked deliveries/.staging is refused with an actionable message', () => {
  const real = join(TMP, `brreal-${++seq}`); mkdirSync(real, { mode: 0o700 }); const link = join(TMP, `brlink-${seq}`); symlinkSync(real, link);
  const st = new BridgeStore(link);
  st.mutateRegistry((r) => { r.sessions.x = { project: '/p' }; });
  assert.ok(existsSync(join(real, 'registry.json')), 'the registry write through the operator-chosen symlink failed');
  const saved = process.env.A2A_BRIDGE_DIR; process.env.A2A_BRIDGE_DIR = link;
  try { assert.equal(BL.bridgeRoot(), realpathSync(real), 'bridgeRoot() is not the resolved path'); } finally { process.env.A2A_BRIDGE_DIR = saved; }
  const key = `${hex(1)}.${'c'.repeat(16)}`; BL.createOnceFile(join(st.deliveries, `${key}.json`), '{}'); assert.ok(existsSync(join(real, 'deliveries', `${key}.json`)));
  const elsewhere = join(TMP, `elsewhere-${seq}`); mkdirSync(elsewhere, { mode: 0o700 });
  rmSync(join(real, 'deliveries', '.staging'), { recursive: true, force: true }); symlinkSync(elsewhere, join(real, 'deliveries', '.staging'));
  let err = null; try { BL.createOnceFile(join(st.deliveries, `${hex(2)}.${'c'.repeat(16)}.json`), '{}'); } catch (e) { err = e; }
  assert.equal(err && err.code, 'E_UNSAFE_DIR', 'a symlink below the root was followed'); assert.deepEqual(ls(elsewhere), [], 'written through the symlink');
  assert.match(err.message, /remove the symlink|real path/, `refusal message is not actionable: ${err.message}`);
});

console.log('== (4) a MISSING root is absent, not unsafe ==');
await t('R25-4a: safeDebrisDir / canonicalDirRefusal under a deleted root: absent, nothing reported or counted', () => {
  const gone = join(TMP, `gone-${++seq}`, 'a2a'); SD._resetUnsafeReportsForTest();
  const h = SD.safeDebrisDir(join(gone, 'session-answers', '.staging'), { root: gone }); if (h.ok) h.close();
  assert.equal(h.absent, true, `missing root reported as ${h.reason}`); assert.equal(SD.canonicalDirRefusal(join(gone, 'session-answers')), null);
  const sw = new BL.DebrisSweeper({ log: () => {} }); sw.sweep(BL.debrisDirsOf(join(gone, 'session-answers'), join(gone, 'session-prompts'), gone));
  assert.equal(sw.totals.refusedDirs, 0, `a deleted project counted as refused: ${JSON.stringify(sw.info.refusedDirs)}`); assert.equal(SD.unsafeDirEvents().count, 0);
});
await t('R25-4b: prune with a deleted project root drops the record cleanly (no unsafe_dir, no unsafeDirs bump) and does NOT re-create the project tree', () => {
  const P = mkWorkerProject(); const r = ready(P, 4); oldRec(P, r); SD._resetUnsafeReportsForTest();
  rmSync(P.base, { recursive: true, force: true });
  // round 26 (item 1, adapted): a gone project's record is dropped only after >= 2 passes spanning >= 24 h; the first pass only records the first-gone time
  assert.equal(r.st.prune(7), 0, 'dropped on the first gone observation'); assert.ok(json(r.st.dpath(r.key)).goneFirstAt, 'first-gone time not persisted');
  const realNow = Date.now; const t0 = realNow(); Date.now = () => t0 + 25 * 3600000; let n;
  // round 27 (adapted): the drop also needs 24 h of prune's MONOTONIC time and a bounded visit gap - the test seam lets the monotonic clock follow Date.now
  const prevMono = BL._setPruneMonoForTest ? BL._setPruneMonoForTest(() => Date.now()) : null;
  if (BL._setPruneMonoForTest) { Date.now = realNow; r.st.prune(7, { passMs: 30 * 3600000 }); Date.now = () => t0 + 25 * 3600000; }   // the first observation by this (mono-instrumented) process
  try { n = r.st.prune(7, { passMs: 30 * 3600000 }); } finally { Date.now = realNow; if (prevMono) BL._setPruneMonoForTest(prevMono); }
  assert.equal(n, 1, `record kept: ${JSON.stringify(r.st.pruneInfo)}`); assert.equal(existsSync(r.st.dpath(r.key)), false);
  assert.equal(existsSync(P.project), false, 'prune re-created the deleted project directory'); assert.equal(SD.unsafeDirEvents().count, 0);
});

console.log('== (5) the sweep cursor never permanently excludes a tail ==');
await t('R25-5: 10,500 persistent (refused) entries + one tail debris file: the tail file is examined and removed within 60 passes', () => {
  const d = join(TMP, `tail-${++seq}`, 'session-answers', '.staging'); mkdirSync(d, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 10500; i++) mkdirSync(join(d, `d${String(i).padStart(5, '0')}`), { mode: 0o700 });
  wf(join(d, 'zz-tail'), 'debris');
  const k = clocks({ opendir: sortedOpendir }); const sw = new BL.DebrisSweeper(k.opts); const dirs = [{ dir: d, root: dirname(dirname(d)) }];
  let passes = 0; for (; passes < 60 && existsSync(join(d, 'zz-tail')); passes++) { sw.sweep(dirs, { budgetMs: 1e9 }); k.c.mono += TTL; }
  if (typeof sw.close === 'function') sw.close();
  assert.equal(existsSync(join(d, 'zz-tail')), false, `the tail file was never examined in ${passes} passes`);
});

console.log('== (6) give-up quarantine path fsyncs EVERY affected canonical directory ==');
await t('R25-6: prompt unlinked, answer stuck, answer moved to quarantine: prompts, answers and quarantine directories are all fsynced before the record goes', () => {
  const P = mkWorkerProject(); const r = ready(P, 6); oldRec(P, r, { pruneAttempts: 9 }); const st = new BridgeStore();
  if (!existsSync(r.pf)) { mkdirSync(dirname(r.pf), { recursive: true, mode: 0o700 }); wf(r.pf, 'prompt'); }
  wf(r.af, JSON.stringify({ text: 'a' }));
  const inoOf = (p) => { try { return statSync(p).ino; } catch { return null; } };
  const synced = new Set(); const real = BL._setDirSyncForTest((p) => { synced.add(inoOf(p)); return real(p); });
  try { patch('unlinkSync', (u, self, a) => { if (String(a[0]) === r.af) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; } return u.apply(self, a); }, () => st.prune(7)); }
  finally { BL._setDirSyncForTest(real); }
  assert.equal(existsSync(st.dpath(r.key)), false, 'record kept'); assert.equal(existsSync(r.af), false, 'answer not moved');
  assert.ok(synced.has(inoOf(dirname(r.pf))), 'the PROMPTS directory was not fsynced before the record was dropped');
  assert.ok(synced.has(inoOf(dirname(r.af))), 'the answers directory was not fsynced'); assert.ok(synced.has(inoOf(join(dirname(r.af), '.quarantine'))), 'the quarantine directory was not fsynced');
});

console.log('== (7) persist failures cannot defeat the 24 h abandonment ==');
await t('R25-7: directory fsync AND record rewrite fail every pass (fake clock, 1 h per pass): the record is abandoned after 24 h', () => {
  const P = mkWorkerProject(); const r = ready(P, 7); oldRec(P, r); const st = new BridgeStore();
  st._write = () => { const e = new Error('ENOSPC'); e.code = 'ENOSPC'; throw e; };
  const eio = () => { const e = new Error('EIO'); e.code = 'EIO'; throw e; };
  const realSync = BL._setDirSyncForTest(eio); const realNow = Date.now; let fake = realNow();
  Date.now = () => fake; let passes = 0; const abandoned = [];
  try { for (; passes < 50 && existsSync(st.dpath(r.key)); passes++) { st.prune(7); abandoned.push(...st.pruneInfo.abandoned); fake += 3600000; } }
  finally { Date.now = realNow; BL._setDirSyncForTest(realSync); }
  assert.equal(existsSync(st.dpath(r.key)), false, `never abandoned in ${passes} passes`); assert.ok(passes <= 30, `took ${passes} passes`);
  assert.ok(abandoned.some((a) => /abandoned$/.test(a)), JSON.stringify(abandoned));
});

console.log('== (8)/(9) a2a-doctor: malformed status, recent-only alarms, stale status, lock leftovers ==');
const statusFile = (P) => join(inboxRootFor(P.project), 'worker-status.json');
await t('R25-8a: malformed-but-valid-JSON diagnostics do not crash the doctor (worker and bridge status)', () => {
  const P = mkWorkerProject();
  wf(statusFile(P), JSON.stringify({ pid: process.pid, ts: Math.floor(Date.now() / 1000), adapter: { ok: true }, debris: { refusedDirs: 1, lastRefusedDirs: {}, unsafeDirs: { count: 1, recent: [null] }, recent: [null, 3, { what: 5 }], lockLeftovers: 'x' } }));
  const bsf = join(BR, 'bridge-status.json'); wf(bsf, JSON.stringify({ pid: process.pid, ts: Math.floor(Date.now() / 1000), prune: 'x', unsafeDirs: { count: 'many', recent: [null, 5] }, lockLeftovers: [null] }));
  try {
    const r = doctor(P.project); let rep = null; try { rep = JSON.parse(r.stdout); } catch { /* crashed */ }
    assert.ok(rep, `the doctor crashed: ${String(r.stderr).split('\n').slice(0, 4).join(' | ')}`); assert.ok([0, 3, 4].includes(r.status), `exit ${r.status}`);
  } finally { rmSync(bsf, { force: true }); }
});
await t('R25-8b: only RECENT events raise debris_refused (3 h old refusals do not; fresh ones do)', () => {
  const P = mkWorkerProject(); const oldAt = new Date(Date.now() - 3 * 3600000).toISOString();
  const doc = (at) => ({ pid: process.pid, ts: Math.floor(Date.now() / 1000), adapter: { ok: true }, degraded: [], debris: { refusedDirs: 9, lastRefusedDirs: ['/x/.quarantine:is_a_symlink'], refusedEntries: 0, stuck: 0, migratorRefused: [], recent: [{ what: 'refused_dir:/x/.quarantine:is_a_symlink', at }], unsafeDirs: { count: 9, recent: [{ dir: '/x/.quarantine', reason: 'is_a_symlink', at }] } } });
  wf(statusFile(P), JSON.stringify(doc(oldAt)));
  let rep = JSON.parse(doctor(P.project).stdout); assert.equal(rep.degraded.some((x) => x.code === 'debris_refused'), false, 'a 3 h old (fixed) refusal still raises debris_refused');
  wf(statusFile(P), JSON.stringify(doc(iso())));
  rep = JSON.parse(doctor(P.project).stdout); assert.ok(rep.degraded.some((x) => x.code === 'debris_refused'), 'a fresh refusal is not flagged');
});
await t('R25-8c: the status file of a dead worker is reported as `stale status`, not as an alarm', () => {
  const P = mkWorkerProject(); let dead = 999999; while (dead > 2) { try { process.kill(dead, 0); dead--; } catch (e) { if (e.code === 'ESRCH') break; dead--; } }
  wf(statusFile(P), JSON.stringify({ pid: dead, ts: Math.floor(Date.now() / 1000) - 7200, adapter: { ok: true }, debris: { refusedDirs: 3, lastRefusedDirs: ['/y:is_a_symlink'], unsafeDirs: { count: 3, recent: [{ dir: '/y', reason: 'is_a_symlink', at: iso() }] } } }));
  const rep = JSON.parse(doctor(P.project).stdout);
  assert.equal(rep.degraded.some((x) => x.code === 'debris_refused'), false, 'a dead worker\'s status raised debris_refused');
  assert.ok((rep.notes || []).some((n) => n.code === 'stale_status'), `no stale status note: ${JSON.stringify(rep.notes)}`);
});
await t('R25-9: lock leftovers are written to worker/bridge status and shown by the doctor', () => {
  for (const f of ['lib/a2a-worker.mjs', 'lib/a2a-bridge.mjs']) assert.match(readFileSync(join(REPO, f), 'utf-8'), /lockLeftoverReports\(\)/, `${f} does not write lock leftovers`);
  const P = mkWorkerProject();
  wf(statusFile(P), JSON.stringify({ pid: process.pid, ts: Math.floor(Date.now() / 1000), adapter: { ok: true }, degraded: [], debris: { lockLeftovers: [{ path: '/p/locks/x.lock', code: 'not_a_directory_unlinked', at: iso() }] } }));
  const rep = JSON.parse(doctor(P.project).stdout); const d = rep.degraded.find((x) => x.code === 'debris_refused');
  assert.ok(d && /x\.lock/.test(JSON.stringify(d.detail)), `lock leftover not shown: ${JSON.stringify(rep.degraded.map((x) => x.code))}`);
});

console.log('== (10) docs ==');
await t('R25-10: the overclaims are corrected and the symlinked bridge root is documented', () => {
  const br = readFileSync(join(REPO, 'docs/a2a-bridge.md'), 'utf-8'); const im = readFileSync(join(REPO, 'docs/a2a-identity-model.md'), 'utf-8');
  assert.doesNotMatch(br, /nothing outside is ever touched/); assert.doesNotMatch(br, /50 removals per sweep/);
  assert.match(br, /50 removals per directory per sweep/); assert.match(br, /Symlinked bridge directory/); assert.match(br, /abandoned/);
  const d8 = im.slice(im.indexOf('* D8.'), im.indexOf('\n', im.indexOf('* D8.'))); assert.match(d8, /not an unconditional guarantee/);
  assert.doesNotMatch(im, /so a leftover never blocks the lock\./); assert.match(im, /## Review round 24/);
  assert.match(readFileSync(join(REPO, '.github/workflows/ci.yml'), 'utf-8'), /a2a-round25\.test\.mjs/); assert.match(readFileSync(join(REPO, 'test/ci-macos-emulation/run-ci.sh'), 'utf-8'), /a2a-round25\.test\.mjs/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
