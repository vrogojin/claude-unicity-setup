// a2a-round24.test.mjs - review round 23 of PR #93 (cheap, local hardening of the debris/lock code; threat model documented, see docs/a2a-identity-model.md
// "Threat model and known residuals" and docs/TECH-DEBT.md). One regression test per fixed item; every behavioural test fails on 87cdd5a. Hermetic.
// node test/a2a-round24.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync, statSync, symlinkSync, renameSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, dirname, basename } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round24-'));
const BR = join(TMP, 'bridge'); const SESS = join(TMP, 'sessions'); mkdirSync(SESS, { recursive: true }); mkdirSync(BR, { recursive: true, mode: 0o700 });
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
Object.assign(process.env, { A2A_BRIDGE_DIR: BR, A2A_SESSIONS_DIR: SESS });
const BL = await import('../lib/a2a-bridge-lib.mjs');
const { BridgeStore, answerFileOf, promptFileOf } = BL;
const { SessionAdapter } = await import('../lib/a2a-adapters/session.mjs');
const { Inbox, inboxRootFor } = await import('../lib/a2a-inbox.mjs');
const { ThreadStore } = await import('../lib/a2a-thread-store.mjs');
const SD = await import('../lib/a2a-safe-dir.mjs'); SD.setUnsafeDirReporter(() => {});

let failed = 0, passed = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const hex = (n) => createHash('sha256').update(`round24|${n}`).digest('hex');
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
// the macOS/Windows path: /proc/self/fd is unavailable, so safeDebrisDir falls back to plain paths re-verified by same()
const withNoProcfs = (fn) => patch('statSync', (real, self, a) => { if (String(a[0]).startsWith('/proc/self/fd/')) { const e = new Error('ENOENT'); e.code = 'ENOENT'; throw e; } return real.apply(self, a); }, fn);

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
// an OLD finished delivery whose inbox record is terminal: prune-eligible
const oldRec = (P, r, extra = {}) => {
  const old = new Date(Date.now() - 20 * 86400000).toISOString();
  r.st.updateDelivery(r.key, (x) => { x.createdAt = old; x.deliveredAt = old; x.state = 'delivered'; Object.assign(x, extra); return x; });
  const f = join(P.project, '.claude', 'agent', 'a2a', 'inbox', `${r.id}.json`); const j = json(f); j.state = 'ambiguous'; wf(f, JSON.stringify(j));
};
const adapterFor = (P) => new SessionAdapter({}, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: inboxRootFor(P.project), lib: join(REPO, 'lib') });
const writeRecords = (root, P, n) => {
  const d = join(root, 'deliveries'); mkdirSync(d, { recursive: true, mode: 0o700 }); const old = new Date(Date.now() - 30 * 86400000).toISOString(); const keys = [];
  for (let i = 0; i < n; i++) { const msgId = randomBytes(32).toString('hex'); const key = `${msgId}.${P.selfHex.slice(0, 16)}`; keys.push(key); wf(join(d, `${key}.json`), JSON.stringify({ key, msgId, pubkey: P.selfHex, project: P.project, inc: randomBytes(8).toString('hex'), gen: 1, state: 'delivered', attempts: 1, createdAt: old, deliveredAt: old, events: [] })); }
  return keys;
};
const mkDebris = (d, names) => { mkdirSync(d, { recursive: true, mode: 0o700 }); for (const n of names) wf(join(d, n), 'debris'); };

console.log('== (1) Inbox.withLock never removes a lock directory recursively ==');
await t('R24-1: a file planted inside a held lock dir survives the release; the lock is still re-acquirable (ownerless steal) and the leftover is parked, not deleted', () => {
  const root = join(TMP, `lk-${++seq}`); const ib = new Inbox(root); const extra = () => join(ib.dirs.locks, 'probe.lock', 'planted');
  ib.withLock('probe', () => wf(extra(), 'KEEP'));
  assert.ok(existsSync(extra()), 'the planted file was deleted by the lock release (recursive removal)');
  let ran = false; ib.withLock('probe', () => { ran = true; }, { timeoutMs: 15000 }); assert.ok(ran, 'the lock could not be re-acquired');
  const graves = ls(ib.dirs.locks).filter((n) => n.startsWith('probe.lock.stale.'));
  assert.ok(graves.some((g) => existsSync(join(ib.dirs.locks, g, 'planted'))), `the leftover is parked in a .stale grave (${graves})`);
  assert.doesNotMatch(readFileSync(join(REPO, 'lib/a2a-inbox.mjs'), 'utf-8'), /rmSync\(/, 'rmSync in a2a-inbox.mjs');
});

console.log('== (2) per-directory delete quota + rotating start ==');
await t('R24-2: a full answers/.staging cannot starve .quarantine (each debris directory has its own quota per sweep)', () => {
  const P = mkWorkerProject(); const answers = join(P.project, '.claude', 'agent', 'a2a', 'session-answers'); mkdirSync(answers, { recursive: true, mode: 0o700 });
  mkDebris(join(answers, '.staging'), Array.from({ length: 120 }, (_, i) => `s${String(i).padStart(3, '0')}`)); mkDebris(join(answers, '.quarantine'), Array.from({ length: 10 }, (_, i) => `q${i}`));
  const k = clocks({ opendir: sortedOpendir }); const sw = new BL.DebrisSweeper(k.opts); const dirs = BL.debrisDirsOf(answers, null);
  sw.sweep(dirs); assert.ok(sw.seen.size >= 130, `first sweep observed only ${sw.seen.size} entries`); k.c.mono += TTL; sw.sweep(dirs);
  assert.deepEqual(ls(join(answers, '.quarantine')), [], `quarantine starved: ${ls(join(answers, '.quarantine')).length} left`);
  assert.equal(120 - ls(join(answers, '.staging')).length, 50, 'staging got its own quota of 50');
});

console.log('== (3) bounded cursor skip, deadline inside the traversal ==');
// R24-3a (listDirCapped's in-traversal deadline) was REMOVED in round 26 together with listDirCapped (no caller left: the sweeper uses a retained stream).
// R24-3b (bounded skip in front of the cursor) was REMOVED in round 25: the skip-count cursor no longer exists (retained directory stream, see a2a-round25 R25-5).
// R24-3c adapted to the stream: a traversal whose reads alone exhaust the budget still advances (every entry is reached across sweeps, never stuck).
await t('R24-3c: a traversal that alone exhausts the budget still advances (slow reads: every entry is reached across sweeps, never stuck)', () => {
  const d = join(TMP, `tr-${++seq}`, 'session-answers', '.staging'); const names = Array.from({ length: 200 }, (_, i) => `n${i}`); mkDebris(d, names); const k = clocks();
  const slow = (p) => { const h = fs.opendirSync(p); return { readSync: () => { k.c.mono += 100; return h.readSync(); }, closeSync: () => h.closeSync() }; };
  const sw = new BL.DebrisSweeper({ ...k.opts, opendir: slow });
  for (let i = 0; i < 40; i++) sw.sweep([{ dir: d, root: dirname(dirname(d)) }], { budgetMs: 2000 });
  const seen = names.filter((n) => sw.seen.has(`${d}/${n}`)); assert.equal(seen.length, names.length, `only ${seen.length}/200 entries were ever examined`); sw.close();
});

console.log('== (4) prune: busy-lock retries cannot exhaust a pass ==');
await t('R24-4: 20 slow busy records retried every pass do not prevent fresh records from being pruned (half of each pass is reserved)', () => {
  const P = mkWorkerProject(); const root = join(TMP, `br-busy-${++seq}`); const busy = new Set(writeRecords(root, P, 20).map((k) => `d-${k}`)); const st = new BridgeStore(root);
  const orig = st.ib.withLock.bind(st.ib); let spin = 30;
  st.ib.withLock = (name, fn, opts) => { if (busy.has(name)) { const e = Date.now() + spin; while (Date.now() < e) { /* contended */ } throw new Error(`lock timeout: ${name}`); } return orig(name, fn, opts); };
  assert.equal(st.prune(7, { budgetMs: 5000 }), 0); assert.equal(st.pruneInfo.busy, 20);
  writeRecords(root, P, 10);
  spin = 150;   // 20 x 150 ms of busy retries exceed the 1500 ms budget by 2x; the reserved half (750 ms, 5x the old 150 ms) keeps the test off a slow runner's wall clock
  const n = st.prune(7, { budgetMs: 1500 });
  assert.equal(n, 10, `pruned ${n} fresh records while 20 busy ones were being retried`);
});

console.log('== (5)/(11) refused sub-directories: own bounded set, re-evaluated when replaced ==');
await t('R24-5: refused sub-directories cannot take the last observation slots: ordinary debris is still tracked and removed', () => {
  const d = join(TMP, `rf-${++seq}`, 'session-answers', '.staging'); mkdirSync(d, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 10; i++) mkdirSync(join(d, `a${i}`), { mode: 0o700 }); wf(join(d, 'z'), 'debris');
  const k = clocks({ opendir: sortedOpendir }); const sw = new BL.DebrisSweeper(k.opts);
  for (let i = 0; i < BL.DEBRIS_TRACK_MAX - 5; i++) sw.seen.set(`/elsewhere/${i}`, { sig: 'x', at: 0, cyc: 0 });
  const dirs = [{ dir: d, root: dirname(dirname(d)) }];
  for (let i = 0; i < 3; i++) { sw.sweep(dirs); k.c.mono += TTL; }
  assert.equal(sw.refused.size, 10, `the refused sub-directories were not visited (${sw.refused.size})`);
  assert.equal(existsSync(join(d, 'z')), false, 'the regular debris file never got an observation slot');
});
await t('R24-11a: a refused sub-directory later replaced by a regular file is re-evaluated (and removed after the TTL)', () => {
  const d = join(TMP, `rr-${++seq}`, 'session-answers', '.staging'); mkdirSync(join(d, 'x'), { recursive: true, mode: 0o700 });
  const k = clocks({ opendir: sortedOpendir }); const sw = new BL.DebrisSweeper(k.opts); const dirs = [{ dir: d, root: dirname(dirname(d)) }];
  sw.sweep(dirs); assert.ok(sw.refused.has(`${d}/x`), 'the sub-directory was never visited/refused (vacuous)'); fs.rmdirSync(join(d, 'x')); wf(join(d, 'x'), 'now a file');
  for (let i = 0; i < 3; i++) { k.c.mono += TTL; sw.sweep(dirs); }
  assert.equal(existsSync(join(d, 'x')), false, 'the replaced entry stayed marked as refused forever');
});

console.log('== (6) prune durability: no record drop while the directory fsync fails ==');
await t('R24-6a: the 10th failed pass does NOT drop the record while the directory fsync still fails; after the give-up age it is dropped as `abandoned`', () => {
  const P = mkWorkerProject(); const r = ready(P, 1); oldRec(P, r, { pruneAttempts: 9 }); const st = new BridgeStore();
  const eio = () => { const e = new Error('EIO'); e.code = 'EIO'; throw e; };
  const old = BL._setDirSyncForTest(eio);
  try {
    st.prune(7); assert.ok(existsSync(st.dpath(r.key)), 'record dropped although the removals were never made durable');
    st.updateDelivery(r.key, (x) => { x.pruneFirstFailAt = new Date(Date.now() - 2 * 86400000).toISOString(); return x; });
    st.prune(7); assert.equal(existsSync(st.dpath(r.key)), false, 'record kept forever');
    assert.ok(st.pruneInfo.abandoned.some((a) => /:abandoned$/.test(a)), `abandoned: ${st.pruneInfo.abandoned}`);
  } finally { BL._setDirSyncForTest(old); }
});
await t('R24-6b: a give-up move whose quarantine-directory fsync fails keeps the record; the next pass (fsync ok) drops it', () => {
  const P = mkWorkerProject(); const r = ready(P, 2); oldRec(P, r, { pruneAttempts: 9 }); const st = new BridgeStore();
  const q = join(dirname(r.af), '.quarantine'); mkdirSync(q, { mode: 0o700 }); const qino = statSync(q).ino;
  const old = BL._setDirSyncForTest((p) => { let ino = null; try { ino = statSync(p).ino; } catch {} if (ino === qino) { const e = new Error('EIO'); e.code = 'EIO'; throw e; } return old(p); });
  try {
    patch('unlinkSync', (real, self, a) => { if (String(a[0]) === r.pf) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; } return real.apply(self, a); }, () => st.prune(7));
    assert.equal(existsSync(r.pf), false, 'the leftover was moved'); assert.ok(existsSync(st.dpath(r.key)), 'record dropped although the quarantine fsync failed');
  } finally { BL._setDirSyncForTest(old); }
  st.prune(7); assert.equal(existsSync(st.dpath(r.key)), false, 'record not dropped once the fsync works');
});

console.log('== (7) trusted root + canonical directories are lstat-checked ==');
await t('R24-7a: safeDebrisDir refuses a trusted ROOT that is itself a symlink', () => {
  const real = join(TMP, `rootreal-${++seq}`); mkdirSync(join(real, 'x'), { recursive: true, mode: 0o700 }); const link = join(TMP, `rootlink-${seq}`); symlinkSync(real, link);
  const h = SD.safeDebrisDir(join(link, 'x'), { root: link }); if (h.ok) h.close();
  assert.equal(h.ok, false, 'a symlinked trusted root was accepted'); assert.match(h.reason, /root/);
});
await t('R24-7b: prune does not unlink through a statically symlinked session-answers directory', () => {
  const P = mkWorkerProject(); const r = ready(P, 3); oldRec(P, r); const st = new BridgeStore();
  const answers = dirname(r.af); const vic = join(TMP, `vic-${++seq}`); mkdirSync(vic, { mode: 0o700 }); wf(join(vic, basename(r.af)), 'PRECIOUS');
  renameSync(answers, `${answers}.real`); symlinkSync(vic, answers);
  st.prune(7);
  assert.equal(readFileSync(join(vic, basename(r.af)), 'utf-8'), 'PRECIOUS', 'prune deleted a file through the symlinked directory');
});
await t('R24-7c: reopening a window does not unlink a tombstone through a symlinked session-answers directory', () => {
  const P = mkWorkerProject(); const r = ready(P, 4); const answers = dirname(r.af);
  const vic = join(TMP, `vic-${++seq}`); mkdirSync(vic, { mode: 0o700 }); wf(join(vic, basename(r.af)), JSON.stringify({ tombstone: true }));
  renameSync(answers, `${answers}.real`); symlinkSync(vic, answers);
  try { BL.reopenAnswerWindow(r.af, P.project, () => true); } catch { /* refused: E_UNSAFE_DIR */ }
  assert.ok(existsSync(join(vic, basename(r.af))), 'the tombstone in the victim directory was unlinked');
});

console.log('== (8) non-procfs fallback: same() before every rename, revalidation between ticks ==');
await t('R24-8: the legacy migrator does not follow a .staging swapped for a symlink between two steps (no /proc/self/fd)', () => {
  const P = mkWorkerProject(); const answers = join(P.project, '.claude', 'agent', 'a2a', 'session-answers'); mkdirSync(answers, { recursive: true, mode: 0o700 });
  for (let i = 0; i < 6; i++) wf(join(answers, `.tmp.x.${100 + i}.1.${'a'.repeat(11)}${i}`), 'legacy');
  const vic = join(TMP, `vic-${++seq}`); mkdirSync(vic, { mode: 0o700 });
  withNoProcfs(() => {
    const m = new BL.LegacyMigrator(BL.legacyPlanOf({ answersDir: answers, root: dirname(answers) }));
    for (let i = 0; i < 20 && m.moved === 0; i++) m.step({ batch: 1 });
    assert.ok(m.moved >= 1, 'setup: one step moved a file');
    renameSync(join(answers, '.staging'), join(answers, '.staging-real')); symlinkSync(vic, join(answers, '.staging'));
    for (let i = 0; i < 20 && !m.done; i++) m.step({ batch: 100 });
    m.close();
  });
  assert.deepEqual(ls(vic), [], 'files were moved into the symlink target');
});

console.log('== (9) diagnostics ==');
await t('R24-9a: the session adapter reports sweep refusals (debrisDiagnostics) for worker-status.json', () => {
  const P = mkWorkerProject(); const ad = adapterFor(P); const vic = join(TMP, `vic-${++seq}`); mkdirSync(vic, { mode: 0o700 });
  symlinkSync(vic, join(ad.dirs.answers, '.quarantine')); ad.debris = new BL.DebrisSweeper({ log: () => {} }); ad.sweepDebris(); ad.close();
  assert.equal(typeof ad.debrisDiagnostics, 'function', 'no debrisDiagnostics'); const dg = ad.debrisDiagnostics();
  assert.ok(dg && dg.refusedDirs >= 1 && dg.lastRefusedDirs.some((x) => /\.quarantine:is_a_symlink/.test(x)), JSON.stringify(dg));
});
await t('R24-9b: a2a-doctor shows a degraded `debris_refused` line from worker-status.json; the bridge logs persistErrors and the worker writes `debris`', () => {
  const P = mkWorkerProject(); const root = inboxRootFor(P.project); mkdirSync(root, { recursive: true });
  wf(join(root, 'worker-status.json'), JSON.stringify({ pid: process.pid, ts: Math.floor(Date.now() / 1000), adapter: { ok: true }, degraded: [], debris: { refusedDirs: 2, lastRefusedDirs: ['/x/.quarantine:is_a_symlink'], refusedEntries: 0, stuck: 0, migratorRefused: [] } }));
  const r = spawnSync(process.execPath, [join(REPO, 'lib/a2a-doctor.mjs'), '--project', P.project, '--json'], { encoding: 'utf-8', env: process.env });
  const rep = JSON.parse(r.stdout); const d = rep.degraded.find((x) => x.code === 'debris_refused');
  assert.ok(d, `no debris_refused line: ${rep.degraded.map((x) => x.code)}`); assert.match(JSON.stringify(d.detail), /is_a_symlink/);
  assert.match(readFileSync(join(REPO, 'lib/a2a-bridge.mjs'), 'utf-8'), /persistErrors\.length\) this\.log\(/, 'the bridge prune logger ignores persistErrors');
  assert.match(readFileSync(join(REPO, 'lib/a2a-worker.mjs'), 'utf-8'), /debrisDiagnostics/, 'the worker does not write debris diagnostics');
});

console.log('== (10) O_NOFOLLOW single-file writes ==');
await t('R24-10a: ThreadStore index append refuses a symlink planted at index.lines (ELOOP), the target is untouched', () => {
  const root = join(TMP, `ts-${++seq}`, 'a2a'); mkdirSync(root, { recursive: true, mode: 0o700 }); const ts = new ThreadStore(root);
  const vic = join(TMP, `vic-${++seq}.txt`); wf(vic, ''); symlinkSync(vic, ts._indexPath());
  let err = null; try { ts._indexAdd('1'.repeat(64), '2'.repeat(64)); } catch (e) { err = e; }
  assert.equal(readFileSync(vic, 'utf-8'), '', 'appended through the symlink'); assert.equal(err && err.code, 'ELOOP');
});
await t('R24-10b: worker-status temp and the managed-by-service marker are opened O_NOFOLLOW', () => {
  const w = readFileSync(join(REPO, 'lib/a2a-worker.mjs'), 'utf-8'); const i = w.indexOf('writeStatus() {'); assert.match(w.slice(i, i + 2500), /O_NOFOLLOW/, 'worker-status temp');
  const b = readFileSync(join(REPO, 'lib/a2a-bridge.mjs'), 'utf-8'); const j = b.indexOf("'managed-by-service'"); assert.match(b.slice(j - 200, j + 300), /O_NOFOLLOW/, 'managed-by-service marker');
});

console.log('== (11) docs ==');
await t('R24-11b: threat model + tech-debt register written; the overclaims are gone', () => {
  const m = readFileSync(join(REPO, 'docs/a2a-identity-model.md'), 'utf-8');
  assert.match(m, /## Threat model and known residuals/); assert.match(m, /NOT a security boundary/i); assert.match(m, /identity\.json/);
  const td = readFileSync(join(REPO, 'docs/TECH-DEBT.md'), 'utf-8');
  for (const k of ['Parent-replacement', 'hardlink', 'Codex Desktop', 'app-server', 'rebind', 'CODEMAP']) assert.ok(td.includes(k), `TECH-DEBT.md lacks ${k}`);
  const sd = readFileSync(join(REPO, 'lib/a2a-safe-dir.mjs'), 'utf-8'); assert.doesNotMatch(sd, /every later operation goes through/);
  const cl = readFileSync(join(REPO, 'CHANGELOG.md'), 'utf-8'); assert.doesNotMatch(cl.split('\n').find((l) => /review round 22 - debris hardening/.test(l)) || '', /No recursive delete anywhere:/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
