// a2a-round26.test.mjs - review round 25 of PR #93 (cheap local hardening of prune / lock / doctor code; threat model in docs/a2a-identity-model.md
// "Threat model and known residuals" and docs/TECH-DEBT.md). One regression test per fixed item; every behavioural test fails on 3b7ea2c. Hermetic.
// node test/a2a-round26.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync, statSync, lstatSync, utimesSync, realpathSync, renameSync, chmodSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, dirname, basename } from 'node:path';
import { tmpdir, hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const LIB = process.env.A2A_LIB_DIR || join(REPO, 'lib');   // A2A_LIB_DIR: run against another revision's lib/ (regression check)
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-round26-')));
const BR = join(TMP, 'bridge'); const SESS = join(TMP, 'sessions'); mkdirSync(SESS, { recursive: true }); mkdirSync(BR, { recursive: true, mode: 0o700 });
process.on('exit', () => { try { execFileSync('chmod', ['-R', 'u+rwx', TMP]); } catch {} try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
Object.assign(process.env, { A2A_BRIDGE_DIR: BR, A2A_SESSIONS_DIR: SESS });
const BL = await import(join(LIB, 'a2a-bridge-lib.mjs'));
const { BridgeStore, answerFileOf, promptFileOf } = BL;
const INB = await import(join(LIB, 'a2a-inbox.mjs'));
const { Inbox, inboxRootFor } = INB;
// round 27 (adapted): prune's monotonic clock follows the (patched) Date.now in these wall-clock tests - the absence rules also need monotonic time and a bounded visit gap
if (BL._setPruneMonoForTest) BL._setPruneMonoForTest(() => Date.now());
const GAP = { passMs: 48 * 3600000 };   // round 27: these tests visit sparsely (gaps of up to 5 days): a long pass interval keeps the visit gap rule out of the way
const SD = await import(join(LIB, 'a2a-safe-dir.mjs')); SD.setUnsafeDirReporter(() => {}); if (SD.setOperatorRootLogger) SD.setOperatorRootLogger(() => {});

let failed = 0, passed = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const hex = (n) => createHash('sha256').update(`round26|${n}`).digest('hex');
const ME = process.pid; const PEER = 'a'.repeat(64); const SELF = 'b'.repeat(64); const OWNER = `sid-${ME}`;
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
let seq = 0; const iso = () => new Date().toISOString();
const wf = fs.writeFileSync.bind(fs);
const json = (f) => JSON.parse(readFileSync(f, 'utf-8'));
const ls = (d) => { try { return readdirSync(d).sort(); } catch { return []; } };
const TTL = 600000;
const H = 3600000;
const clocks = (extra = {}) => { const c = { mono: 1e6, wall: Date.now() }; return { c, opts: { mono: () => c.mono, wall: () => c.wall, ttlMs: TTL, ...extra } }; };
const patch = (name, impl, fn) => { const real = fs[name]; fs[name] = function (...a) { return impl(real, this, a); }; syncBuiltinESMExports(); try { return fn(); } finally { fs[name] = real; syncBuiltinESMExports(); } };
const old = (ms) => { const s = (Date.now() - ms) / 1000; return [s, s]; };
const atTime = (ms, fn) => { const real = Date.now; Date.now = () => ms; try { return fn(); } finally { Date.now = real; } };
const err = (code) => { const e = new Error(code); e.code = code; return e; };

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
const inboxFile = (P, r) => join(P.project, '.claude', 'agent', 'a2a', 'inbox', `${r.id}.json`);
const setInbox = (P, r, state) => { const f = inboxFile(P, r); const j = json(f); j.state = state; wf(f, JSON.stringify(j)); };
const oldRec = (P, r, extra = {}, inbox = 'ambiguous') => {
  const o = new Date(Date.now() - 20 * 86400000).toISOString();
  r.st.updateDelivery(r.key, (x) => { x.createdAt = o; x.deliveredAt = o; x.state = 'delivered'; Object.assign(x, extra); return x; });
  setInbox(P, r, inbox);
};
const doctor = (project) => spawnSync(process.execPath, [join(LIB, 'a2a-doctor.mjs'), '--project', project, '--json'], { encoding: 'utf-8', env: process.env, timeout: 60000 });

console.log('== (1) prune: gone vs unavailable projects ==');
await t('R26-1a: a project under a parent with mode 000 (EACCES) is UNAVAILABLE: the record is kept, nothing first-gone recorded, the tree not touched', () => {
  if (IS_ROOT || process.platform === 'win32') { console.log('        (skipped: root / no permission bits)'); return; }
  const P = mkWorkerProject(); const r = ready(P, 1); oldRec(P, r);
  chmodSync(P.base, 0o000); let n;
  try { n = r.st.prune(7); } finally { chmodSync(P.base, 0o700); }
  assert.ok(existsSync(r.st.dpath(r.key)), `delivery record of an inaccessible project dropped: ${JSON.stringify(r.st.pruneInfo)}`); assert.equal(json(r.st.dpath(r.key)).goneFirstAt, undefined, 'an EACCES project was judged gone');
  assert.ok(existsSync(r.pf), 'the prompt was removed');
});
await t('R26-1b: EIO from lstat of the project (existsSync false, as with a real I/O error) is UNAVAILABLE: nothing dropped or removed', () => {
  const P = mkWorkerProject(); const r = ready(P, 2); oldRec(P, r); const under = (p) => String(p) === P.project || String(p).startsWith(`${P.project}/`);
  const n = patch('lstatSync', (real, self, a) => { if (under(a[0])) throw err('EIO'); return real.apply(self, a); },
    () => patch('existsSync', (real, self, a) => (under(a[0]) ? false : real.apply(self, a)), () => patch('statSync', (real, self, a) => { if (under(a[0])) throw err('EIO'); return real.apply(self, a); }, () => r.st.prune(7))));
  assert.ok(existsSync(r.st.dpath(r.key)), `delivery record dropped under EIO: ${JSON.stringify(r.st.pruneInfo)} (${n})`);
  assert.equal(json(r.st.dpath(r.key)).goneFirstAt, undefined, 'an EIO project was judged gone'); assert.ok(existsSync(r.pf), 'the prompt was removed');
});
await t('R26-1c: remount after ONE gone pass: the record survives, the gone-observation is reset, a later absence starts over', () => {
  const P = mkWorkerProject(); const r = ready(P, 3); oldRec(P, r, {}, 'started');   // inbox OPEN: the regular path keeps the record when the project is back
  const away = `${P.base}.away`; renameSync(P.base, away);
  const kept = () => existsSync(r.st.dpath(r.key));
  r.st.prune(7); assert.ok(kept(), 'dropped on the first gone pass'); assert.ok(json(r.st.dpath(r.key)).goneFirstAt, 'first-gone time not recorded');
  renameSync(away, P.base);   // "remounted"
  r.st.prune(7); assert.ok(kept(), 'the regular path dropped a record whose inbox is open'); assert.equal(json(r.st.dpath(r.key)).goneFirstAt, undefined, 'gone-observation not reset on reappearance');
  renameSync(P.base, away);
  const t1 = Date.now() + 25 * H; atTime(t1, () => r.st.prune(7)); assert.ok(kept(), 'a new absence was judged against the OLD first-gone time');
  assert.equal(Date.parse(json(r.st.dpath(r.key)).goneFirstAt), t1, 'the new absence did not restart the clock');
  renameSync(away, P.base);
});
await t('R26-1d: gone 24 h over >= 2 passes (inbox closed): kept on pass 1 and at +1 h, dropped at +25 h as dropped_gone_project; the tree is not re-created', () => {
  const P = mkWorkerProject(); const r = ready(P, 4); oldRec(P, r); rmSync(P.base, { recursive: true, force: true }); const t0 = Date.now();
  const kept = () => existsSync(r.st.dpath(r.key)); const tag = r.id.slice(0, 20);
  atTime(t0, () => r.st.prune(7, GAP)); assert.ok(kept(), 'dropped on the first gone pass');
  atTime(t0 + H, () => r.st.prune(7, GAP)); assert.ok(kept(), 'dropped after only 1 h');
  atTime(t0 + 25 * H, () => r.st.prune(7, GAP)); assert.equal(kept(), false, `not dropped after 25 h: ${JSON.stringify(r.st.pruneInfo)}`);
  assert.ok(r.st.pruneInfo.droppedGone.some((x) => x.startsWith(`${tag}:dropped_gone_project`)), JSON.stringify(r.st.pruneInfo));
  assert.equal(existsSync(P.project), false, 'the project tree was re-created');
});
await t('R26-1e: gone with the inbox last seen OPEN: kept past 24 h, dropped only after 7 days (dropped_gone_project:inbox_open)', () => {
  const P = mkWorkerProject(); const r = ready(P, 5); oldRec(P, r, {}, 'started');
  const kept = () => existsSync(r.st.dpath(r.key)); const tag = r.id.slice(0, 20);
  r.st.prune(7); assert.ok(kept(), 'dropped while present and open'); assert.ok(json(r.st.dpath(r.key)).inboxOpenSeen, 'open inbox not remembered');
  rmSync(P.base, { recursive: true, force: true }); const t0 = Date.now();
  atTime(t0, () => r.st.prune(7, GAP)); assert.ok(kept(), 'dropped on the first gone pass');
  atTime(t0 + 25 * H, () => r.st.prune(7, GAP)); assert.ok(kept(), 'an unconsumed (open) delivery was dropped after 25 h');
  atTime(t0 + 6 * 24 * H, () => r.st.prune(7, GAP)); assert.ok(kept(), 'dropped after 6 days');
  atTime(t0 + 8 * 24 * H, () => r.st.prune(7, GAP)); assert.equal(kept(), false, `not dropped after 8 days: ${JSON.stringify(r.st.pruneInfo)}`);
  assert.ok(r.st.pruneInfo.droppedGone.some((x) => x.startsWith(`${tag}:dropped_gone_project:inbox_open`)), JSON.stringify(r.st.pruneInfo));
});

console.log('== (2) steal-guard reclamation is serialized ==');
const lockSetup = (tag) => {
  const ib = new Inbox(join(TMP, `lk-${tag}-${++seq}`)); const L = ib.dirs.locks; mkdirSync(L, { recursive: true });
  const lp = join(L, 'probe.lock'); mkdirSync(lp, { mode: 0o700 }); utimesSync(lp, ...old(60000));   // ownerless + old: stale
  const guard = `${lp}.steal`; mkdirSync(guard, { mode: 0o700 }); wf(join(guard, 'stray'), 'S'); return { ib, L, lp, guard };
};
const guardTiming = (o) => (typeof INB._setGuardTimingForTest === 'function' ? INB._setGuardTimingForTest(o) : null);
await t('R26-2a: A inspects a stale non-empty guard, B parks it and C creates a fresh guard in between: A never removes or keeps C\'s LIVE guard moved', () => {
  const { ib, guard } = lockSetup('abc'); utimesSync(guard, ...old(60000));
  const prev = guardTiming({ observeMs: 0 }); let fired = false; let cIno = null;
  const realRename = fs.renameSync;
  const interleave = () => { if (fired) return; fired = true; realRename(guard, `${guard}.B-parked`); mkdirSync(guard, { mode: 0o700 }); cIno = lstatSync(guard).ino; };
  try {
    patch('rmdirSync', (real, self, a) => { if (String(a[0]) === guard) interleave(); return real.apply(self, a); },
      () => patch('renameSync', (real, self, a) => { if (String(a[0]) === guard) interleave(); return real.apply(self, a); },
        () => { try { ib.withLock('probe', () => {}, { timeoutMs: 6500, ownerlessMs: 10 }); } catch (e) { if (!/lock timeout/.test(e.message)) throw e; } }));
  } finally { if (prev) guardTiming(prev); }
  assert.ok(fired, 'the interleaving never happened (A never tried to reclaim the stale guard)');
  let ino = null; try { ino = lstatSync(guard).ino; } catch { /* gone */ }
  assert.equal(ino, cIno, `C's live guard was ${ino === null ? 'removed' : 'replaced'} by A's reclaim of the guard it had judged stale`);
});
await t('R26-2b: a guard younger than the minimum age (10 s) is never reclaimed, however long it is observed', () => {
  const { ib, guard } = lockSetup('young'); utimesSync(guard, ...old(10000)); const ino = lstatSync(guard).ino;
  const prev = guardTiming({ observeMs: 0 });
  try { assert.throws(() => ib.withLock('probe', () => {}, { timeoutMs: 6000, ownerlessMs: 10 }), /lock timeout/); } finally { if (prev) guardTiming(prev); }
  assert.equal(lstatSync(guard).ino, ino, 'a 10 s old guard was reclaimed');
});

console.log('== (3) a quarantine fsync obligation is retried on every pass ==');
await t('R26-3: pass 1 moves the answer into the quarantine (its fsync fails) while the prompt is immovable; pass 2 moves nothing: the record is still kept until the obligation is met', () => {
  const P = mkWorkerProject(); const r = ready(P, 30); oldRec(P, r, { pruneAttempts: 9 }); const st = new BridgeStore();
  if (!existsSync(r.pf)) wf(r.pf, 'prompt'); wf(r.af, JSON.stringify({ text: 'a' }));
  const qdir = join(dirname(r.af), '.quarantine'); const inoOf = (p) => { try { return statSync(p).ino; } catch { return null; } };
  let qFail = true;
  const real = BL._setDirSyncForTest((p) => { if (qFail && inoOf(p) !== null && inoOf(p) === inoOf(qdir)) throw err('EIO'); return real(p); });
  const pass = () => patch('unlinkSync', (u, self, a) => { if (String(a[0]) === r.af || String(a[0]) === r.pf) throw err('EACCES'); return u.apply(self, a); },
    () => patch('renameSync', (rn, self, a) => { if (String(a[0]) === r.pf) throw err('EBUSY'); return rn.apply(self, a); }, () => st.prune(7)));
  try {
    pass();
    assert.ok(existsSync(st.dpath(r.key)), 'pass 1 dropped the record although the quarantine fsync failed'); assert.equal(existsSync(r.af), false, 'the answer was not moved');
    assert.equal(json(st.dpath(r.key)).pruneQuarantined, true, 'the obligation was not persisted');
    pass();
    assert.ok(existsSync(st.dpath(r.key)), 'pass 2 (nothing moved) dropped the record while the earlier quarantine fsync obligation is still unmet');
    qFail = false; pass();
    assert.equal(existsSync(st.dpath(r.key)), false, `the record was not dropped once the obligation was met: ${JSON.stringify(st.pruneInfo)}`);
  } finally { BL._setDirSyncForTest(real); }
});

console.log('== (4) foreign-owned lock directories are never inspected or renamed ==');
await t('R26-4: a lock dir owned by another uid (dead owner inside) is not read, not stolen, not renamed; the waiter times out', () => {
  if (typeof process.getuid !== 'function') { console.log('        (skipped: no uid concept)'); return; }
  const ib = new Inbox(join(TMP, `fl-${++seq}`)); const L = ib.dirs.locks; mkdirSync(L, { recursive: true });
  const lp = join(L, 'probe.lock'); mkdirSync(lp, { mode: 0o700 }); wf(join(lp, 'owner'), JSON.stringify({ pid: 999999, host: hostname(), t: Date.now() - 3600000, token: 'foreign' }));
  utimesSync(lp, ...old(3600000)); const ino = lstatSync(lp).ino;
  const fake = process.getuid() + 4242; const realGetuid = process.getuid; let prev;
  if (typeof INB._setLockUidForTest === 'function') prev = INB._setLockUidForTest(fake); else process.getuid = () => fake;
  let reads = 0; let ran = false;
  try {
    patch('readFileSync', (real, self, a) => { if (String(a[0]) === join(lp, 'owner')) reads++; return real.apply(self, a); },
      () => { try { ib.withLock('probe', () => { ran = true; }, { timeoutMs: 400 }); } catch (e) { if (!/lock timeout/.test(e.message)) throw e; } });
  } finally { if (typeof INB._setLockUidForTest === 'function') INB._setLockUidForTest(prev); else process.getuid = realGetuid; }
  assert.equal(ran, false, 'the lock was acquired by stealing a foreign-owned directory');
  assert.equal(lstatSync(lp).ino, ino, 'the foreign lock directory was renamed/removed'); assert.equal(reads, 0, `the foreign dir's owner file was read ${reads} time(s)`);
});

console.log('== (5) doctor: pid 0/-1, object ts, string numbers ==');
const statusFile = (P) => join(inboxRootFor(P.project), 'worker-status.json');
const nowS = () => Math.floor(Date.now() / 1000);
for (const [tag, doc] of [['pid 0', { pid: 0, ts: 'now' }], ['pid -1', { pid: -1, ts: 'now' }], ['string pid/ts', { pid: String(process.pid), ts: 'nowStr' }]]) {
  await t(`R26-5 ${tag}: the worker is NOT reported running`, () => {
    const P = mkWorkerProject(); const d = { ...doc, ts: doc.ts === 'now' ? nowS() : String(nowS()), adapter: { ok: true } }; wf(statusFile(P), JSON.stringify(d));
    const r = doctor(P.project); let rep = null; try { rep = JSON.parse(r.stdout); } catch { /* crashed */ }
    assert.ok(rep, `the doctor crashed: ${String(r.stderr).split('\n').slice(0, 3).join(' | ')}`); assert.equal(rep.worker.running, false, `worker reported running for ${JSON.stringify(d)}`);
  });
}
await t('R26-5 object ts {"toString":0,"valueOf":0} (worker and bridge status): no crash, worker not running', () => {
  const P = mkWorkerProject(); const bad = { toString: 0, valueOf: 0 };
  wf(statusFile(P), JSON.stringify({ pid: process.pid, ts: bad, adapter: { ok: true }, debris: { refusedDirs: 1 } }));
  const bsf = join(BR, 'bridge-status.json'); wf(bsf, JSON.stringify({ pid: process.pid, ts: bad, unsafeDirs: { count: 1 } }));
  try {
    const r = doctor(P.project); let rep = null; try { rep = JSON.parse(r.stdout); } catch { /* crashed */ }
    assert.ok(rep, `the doctor crashed: ${String(r.stderr).split('\n').slice(0, 3).join(' | ')}`); assert.ok([0, 3, 4].includes(r.status), `exit ${r.status}`);
    assert.equal(rep.worker.running, false);
  } finally { rmSync(bsf, { force: true }); }
});

console.log('== (6) no vacuous sweeper tests: the removed list option and listDirCapped ==');
await t('R26-6: listDirCapped is gone and no test passes the removed `list:` option to the DebrisSweeper', () => {
  assert.equal(BL.listDirCapped, undefined, 'listDirCapped still exported (no production caller)');
  for (const f of readdirSync(HERE).filter((n) => /^a2a-round\d+\.test\.mjs$/.test(n))) assert.doesNotMatch(readFileSync(join(HERE, f), 'utf-8'), /clocks\(\{[^}]*\blist:|DebrisSweeper\(\{[^}]*\blist:/, `${f} still passes list:`);
});

console.log('== (7) docs consistency ==');
await t('R26-7: bridge/TECH-DEBT/identity-model wording fixed; AGENTS.md lists every lib/ module; the bridge-root symlink note exists', () => {
  const rd = (p) => readFileSync(join(REPO, p), 'utf-8');
  assert.doesNotMatch(rd('docs/a2a-bridge.md'), /cannot read or forge/, 'a2a-bridge.md still claims other sessions cannot read or forge');
  assert.match(rd('docs/a2a-bridge.md'), /keeps using the old\s+target until it is restarted/, 'bridge-root repoint note missing');
  assert.match(rd('docs/a2a-bridge.md'), /dropped_gone_project/, 'retention paragraph not updated');
  assert.doesNotMatch(rd('docs/TECH-DEBT.md'), /publisher stuck behind/i, 'TECH-DEBT still describes a publisher waiting behind a lock');
  assert.doesNotMatch(rd('docs/a2a-identity-model.md'), /continues after the entries it already judged/, 'stale rotating-cursor wording');
  const agents = rd('AGENTS.md'); const missing = readdirSync(join(REPO, 'lib')).filter((n) => n.endsWith('.mjs') && !agents.includes(n));
  assert.deepEqual(missing, [], `AGENTS.md omits ${missing}`);
});

console.log('== (8) a persistent refused sub-directory ages out of the doctor window ==');
await t('R26-8: an unchanged refused sub-directory does not renew `refused_entry`; a replaced one (new inode) does', () => {
  const d = join(TMP, `rs-${++seq}`, 'session-answers', '.staging'); mkdirSync(join(d, 'sub'), { recursive: true, mode: 0o700 });
  const k = clocks(); const sw = new BL.DebrisSweeper(k.opts); const dirs = [{ dir: d, root: dirname(dirname(d)) }];
  const at = () => { const e = sw.totals.recent.find((x) => x.what === `refused_entry:${d}/sub`); return e ? e.at : null; };
  sw.sweep(dirs); const first = at(); assert.ok(first, 'the refused sub-directory was never reported');
  for (let i = 0; i < 4; i++) { k.c.wall += 2 * H; k.c.mono += TTL; sw.sweep(dirs); }
  assert.equal(at(), first, 'an unchanged refused sub-directory renewed its event on every sweep (never ages out)');
  renameSync(join(d, 'sub'), join(dirname(d), 'old-sub')); mkdirSync(join(d, 'sub'), { mode: 0o700 });   // a new inode at the same name (the old one stays allocated)
  k.c.wall += H; k.c.mono += TTL; sw.sweep(dirs); sw.sweep(dirs); sw.close();
  assert.notEqual(at(), first, 'a replaced sub-directory (new inode) was not re-reported');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
