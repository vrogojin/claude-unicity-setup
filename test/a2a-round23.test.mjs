// a2a-round23.test.mjs - review round 22 of the debris redesign: H1 (the unsandboxed worker must never follow a planted symlink out of a debris directory, nor
// delete recursively), plus progress/boundedness of prune, the sweep and the legacy migration, and quarantine retention. Hermetic. node test/a2a-round23.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, readdirSync, cpSync, chmodSync, statSync, lstatSync, symlinkSync, renameSync, utimesSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-round23-'));
const BR = join(TMP, 'bridge'); const SESS = join(TMP, 'sessions'); mkdirSync(SESS, { recursive: true }); mkdirSync(BR, { recursive: true, mode: 0o700 });
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
Object.assign(process.env, { A2A_BRIDGE_DIR: BR, A2A_SESSIONS_DIR: SESS });
writeFileSync(join(BR, 'bridge.json'), JSON.stringify({ courier: { bin: join(HERE, 'lib/fake-courier.mjs'), timeoutSec: 10 } }));
const BL = await import('../lib/a2a-bridge-lib.mjs');
const { BridgeStore, answerFileOf } = BL;
const { SessionAdapter } = await import('../lib/a2a-adapters/session.mjs');
const { Inbox, inboxRootFor } = await import('../lib/a2a-inbox.mjs');
const { ThreadStore } = await import('../lib/a2a-thread-store.mjs');
try { const sd = await import('../lib/a2a-safe-dir.mjs'); sd.setUnsafeDirReporter(() => {}); } catch { /* the pre-round-22 tree has no such module */ }

let failed = 0, passed = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (fn, ms = 15000) => { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout'); await sleep(40); } };
const hex = (n) => createHash('sha256').update(`round23|${n}`).digest('hex');
const ME = process.pid; const PEER = 'a'.repeat(64); const SELF = 'b'.repeat(64); const OWNER = `sid-${ME}`;
let seq = 0; const iso = () => new Date().toISOString();
const wf = fs.writeFileSync.bind(fs);
const json = (f) => JSON.parse(readFileSync(f, 'utf-8'));
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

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
function queueMsg(P, n) {
  const id = hex(n + seq * 1000); const kind = 'a2a.message';
  const body = JSON.stringify({ a2a: 1, kind, id: `env-${id.slice(-8)}`, correlationId: `conv-${n}`, receipts: true, text: 'q' });
  P.ib.put({ id, type: 'dm', from: PEER, to: P.selfHex, body, wrap_created_at: 1 }, { route: 'live' });
  P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, kind, skill: '', inReplyTo: '', noReply: false } });
  return id;
}
function ready(P, n) {
  const id = queueMsg(P, n); const st = new BridgeStore();
  const put = st.ensureDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: 'cc', kind: 'a2a.message', prompt: 'peer text' });
  st.updateDelivery(put.rec.key, (r) => { r.state = 'delivered'; r.attempts = 1; r.owner = OWNER; r.sessionId = OWNER; r.deliveredAt = iso(); return r; });
  const af = answerFileOf(P.project, id); mkdirSync(dirname(af), { recursive: true, mode: 0o700 }); P.ib.stage(id, 'dispatched'); P.ib.stage(id, 'started');
  return { id, st, key: put.rec.key, af };
}
const inboxFile = (P, id) => join(P.project, '.claude', 'agent', 'a2a', 'inbox', `${id}.json`);
const setInboxState = (P, id, state) => { const f = inboxFile(P, id); const j = json(f); j.state = state; wf(f, JSON.stringify(j)); };
const oldRec = (st, key, P, id) => { const old = new Date(Date.now() - 20 * 86400000).toISOString(); st.updateDelivery(key, (r) => { r.createdAt = old; r.deliveredAt = old; r.state = 'delivered'; return r; }); setInboxState(P, id, 'ambiguous'); };
const age = (f, ms) => { const d = new Date(Date.now() - ms); utimesSync(f, d, d); };
const ans = (text) => ({ text, repliedAt: iso(), readAt: null, via: 'reply' });
const adapterFor = (P) => new SessionAdapter({}, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: inboxRootFor(P.project), lib: join(REPO, 'lib') });
const TTL = 600000;
// round 26 (item 6): the sweeper has no `list:` option any more - a deterministic (sorted) order is imposed through its REAL listing seam, the directory stream
const sortedOpendir = (p) => { const names = readdirSync(p).sort(); let i = 0; return { readSync: () => (i < names.length ? { name: names[i++] } : null), closeSync: () => {} }; };
const clocks = (extra = {}) => { const c = { mono: 1e6, wall: Date.now() }; return { c, opts: { mono: () => c.mono, wall: () => c.wall, ttlMs: TTL, ...extra } }; };
const sdir = (af) => join(dirname(af), '.staging'); const qdir = (af) => join(dirname(af), '.quarantine');
const ls = (d) => { try { return readdirSync(d).sort(); } catch { return []; } };
const snapshotTree = (root) => { const out = []; const walk = (d) => { for (const n of readdirSync(d, { withFileTypes: true })) { const p = join(d, n.name); const s = lstatSync(p); out.push(`${p}|${s.ino}|${s.size}|${s.mtimeMs}`); if (n.isDirectory()) walk(p); } }; walk(root); return out.sort().join('\n'); };
// a directory the worker must never touch: a 3-day-old file and a sub-directory with a file
const mkVictim = () => { const v = join(TMP, `victim-${++seq}`); mkdirSync(join(v, 'sub'), { recursive: true, mode: 0o700 }); wf(join(v, 'precious.txt'), 'PRECIOUS'); wf(join(v, 'sub', 'inner.txt'), 'INNER'); age(join(v, 'precious.txt'), 3 * 86400000); age(join(v, 'sub', 'inner.txt'), 3 * 86400000); return { v, snap: snapshotTree(v) }; };
const intact = (vic) => { assert.ok(existsSync(join(vic.v, 'precious.txt')), 'victim file deleted'); assert.ok(existsSync(join(vic.v, 'sub', 'inner.txt')), 'victim sub-directory content deleted'); assert.equal(snapshotTree(vic.v), vic.snap, 'victim tree changed'); };
// sweep as a running worker AND as a restarted one (empty map: the 24 h rule for pre-existing files applies on the second sweep)
const sweepHard = (ad) => { for (let r = 0; r < 2; r++) { const k = clocks(); ad.debris = new BL.DebrisSweeper(k.opts); ad.sweepDebris(); k.c.mono += TTL; ad.sweepDebris(); k.c.mono += TTL; ad.sweepDebris(); } };
const withUnlinkFail = (pred, fn) => { const real = fs.unlinkSync; fs.unlinkSync = function (p) { if (pred(String(p))) { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e; } return real.apply(this, arguments); }; syncBuiltinESMExports(); try { return fn(); } finally { fs.unlinkSync = real; syncBuiltinESMExports(); } };
const withBridgeDir = (dir, fn) => { const old = process.env.A2A_BRIDGE_DIR; process.env.A2A_BRIDGE_DIR = dir; try { return fn(); } finally { process.env.A2A_BRIDGE_DIR = old; } };
const staleCycleAnswer = (af) => wf(af, JSON.stringify({ ...ans('OTHER CYCLE'), owner: OWNER, epoch: 1, cycle: { inc: 'f'.repeat(16), gen: 1, tok: null, owner: OWNER } }));

console.log('== H1: debris directories are never followed out of, nothing is deleted recursively ==');
await t('R23-H1a: session-answers/.quarantine -> victim (3-day-old file + sub-directory): running AND restarted sweeps touch nothing in the victim', () => {
  const P = mkWorkerProject(); const ad = adapterFor(P); const vic = mkVictim();
  symlinkSync(vic.v, join(ad.dirs.answers, '.quarantine'));
  sweepHard(ad); ad.close(); intact(vic);
});
await t('R23-H1b: .staging symlinks (answers, prompts, deliveries/.staging, bridge-root .staging) -> victims: nothing touched', () => {
  const BR2 = join(TMP, `br-h1b-${++seq}`); mkdirSync(join(BR2, 'deliveries'), { recursive: true, mode: 0o700 });
  const P = mkWorkerProject(); const ad = withBridgeDir(BR2, () => adapterFor(P));
  const vs = [mkVictim(), mkVictim(), mkVictim(), mkVictim()];
  symlinkSync(vs[0].v, join(ad.dirs.answers, '.staging')); symlinkSync(vs[1].v, join(ad.dirs.prompts, '.staging'));
  symlinkSync(vs[2].v, join(BR2, 'deliveries', '.staging')); symlinkSync(vs[3].v, join(BR2, '.staging'));
  sweepHard(ad); ad.close(); for (const v of vs) intact(v);
});
await t('R23-H1c: session-answers itself is a symlink to a victim holding a real 0700 .staging with an old file: refused (parent check)', () => {
  const P = mkWorkerProject(); const answers = join(inboxRootFor(P.project), 'session-answers'); rmSync(answers, { recursive: true, force: true });
  const vic = join(TMP, `victim-parent-${++seq}`); mkdirSync(join(vic, '.staging'), { recursive: true, mode: 0o700 }); wf(join(vic, '.staging', 'old.1.aaaaaaaaaaaa'), 'X'); age(join(vic, '.staging', 'old.1.aaaaaaaaaaaa'), 3 * 86400000);
  mkdirSync(join(vic, '.quarantine'), { mode: 0o700 }); wf(join(vic, '.quarantine', 'q'), 'Q');
  symlinkSync(vic, answers); const snap = snapshotTree(vic);
  const ad = adapterFor(P); sweepHard(ad); ad.close();
  assert.ok(existsSync(join(vic, '.staging', 'old.1.aaaaaaaaaaaa')) && existsSync(join(vic, '.quarantine', 'q'))); assert.equal(snapshotTree(vic), snap);
});
await t('R23-H1d: a debris directory owned by another uid (injected) is refused: nothing removed, reported', () => {
  if (typeof process.getuid !== 'function') return;   // no uid concept on this platform
  const P = mkWorkerProject(); const { af } = ready(P, 1); mkdirSync(sdir(af), { recursive: true, mode: 0o700 }); const f = join(sdir(af), 'old.1.bbbbbbbbbbbb'); wf(f, 'x'); age(f, 3 * 86400000);
  const k = clocks({ uid: process.getuid() + 4242 }); const sw = new BL.DebrisSweeper(k.opts); const dirs = BL.debrisDirsOf(dirname(af), null);
  sw.sweep(dirs); k.c.mono += TTL; sw.sweep(dirs); k.c.mono += TTL; sw.sweep(dirs);
  assert.ok(existsSync(f), 'removed from a foreign-owned directory'); assert.ok(sw.info.refusedDirs.some((x) => /owner_uid/.test(x)), JSON.stringify(sw.info));
});
await t('R23-H1e: a group-writable debris directory is refused: nothing removed', () => {
  const P = mkWorkerProject(); const { af } = ready(P, 2); mkdirSync(sdir(af), { recursive: true, mode: 0o700 }); chmodSync(sdir(af), 0o770);
  const f = join(sdir(af), 'old.1.cccccccccccc'); wf(f, 'x'); age(f, 3 * 86400000);
  const k = clocks(); const sw = new BL.DebrisSweeper(k.opts); const dirs = BL.debrisDirsOf(dirname(af), null);
  sw.sweep(dirs); k.c.mono += TTL; sw.sweep(dirs); k.c.mono += TTL; sw.sweep(dirs);
  assert.ok(existsSync(f), 'removed from a group-writable directory'); assert.ok(sw.info.refusedDirs.some((x) => /writable/.test(x)));
});
await t('R23-H1f: a directory inside a debris dir is never removed (no recursive delete); its siblings are', () => {
  const P = mkWorkerProject(); const { af } = ready(P, 3); mkdirSync(join(sdir(af), 'sub'), { recursive: true, mode: 0o700 });
  wf(join(sdir(af), 'sub', 'inner'), 'keep'); wf(join(sdir(af), 'plain.1.dddddddddddd'), 'x');
  const k = clocks(); const sw = new BL.DebrisSweeper(k.opts); const dirs = BL.debrisDirsOf(dirname(af), null);
  sw.sweep(dirs); k.c.mono += TTL; sw.sweep(dirs); k.c.mono += TTL; sw.sweep(dirs);
  assert.ok(existsSync(join(sdir(af), 'sub', 'inner')), 'sub-directory removed recursively'); assert.equal(existsSync(join(sdir(af), 'plain.1.dddddddddddd')), false);
  assert.ok(sw.info.refusedEntries >= 1 || sw.seen.get(`${sdir(af)}/sub`)?.refused, 'counted as refused');
});
await t('R23-H1g: a symlink entry inside a debris dir pointing outside: the LINK is removed after the TTL, its target never', () => {
  const P = mkWorkerProject(); const { af } = ready(P, 4); mkdirSync(sdir(af), { recursive: true, mode: 0o700 }); const vic = mkVictim();
  symlinkSync(join(vic.v, 'precious.txt'), join(sdir(af), 'flink')); symlinkSync(vic.v, join(sdir(af), 'dlink'));
  const k = clocks(); const sw = new BL.DebrisSweeper(k.opts); const dirs = BL.debrisDirsOf(dirname(af), null);
  sw.sweep(dirs); k.c.mono += TTL; sw.sweep(dirs);
  assert.deepEqual(ls(sdir(af)), [], 'links removed'); intact(vic);
});
await t('R23-H1h: legacy migration with a planted .staging symlink moves nothing into the victim', () => {
  const P = mkWorkerProject(); const { af } = ready(P, 5); const dir = dirname(af); const vic = mkVictim();
  const legacy = '.tmp.4242.0123456789ab'; wf(join(dir, legacy), 'x'); symlinkSync(vic.v, join(dir, '.staging'));
  BL.migrateLegacyDebris(dir, null); intact(vic); assert.ok(existsSync(join(dir, legacy)), 'left in place');
});
await t('R23-H1i: stageFile/createOnceFile with a planted .staging symlink writes nothing into the victim (E_UNSAFE_DIR)', () => {
  const P = mkWorkerProject(); const { af } = ready(P, 6); const vic = mkVictim(); symlinkSync(vic.v, sdir(af));
  const opened = []; const real = fs.openSync; fs.openSync = function (p) { opened.push(String(p)); return real.apply(this, arguments); }; syncBuiltinESMExports();
  let err = null; try { BL.createOnceFile(af, '{"x":1}'); } catch (e) { err = e; } finally { fs.openSync = real; syncBuiltinESMExports(); }
  assert.ok(err && err.code === 'E_UNSAFE_DIR', `expected E_UNSAFE_DIR, got ${err && err.code}`); assert.equal(existsSync(af), false);
  assert.ok(!opened.some((p) => p.startsWith(sdir(af) + '/')), `opened through the link: ${opened}`); intact(vic);
});
await t('R23-H1n: createOnceFile into a symlinked canonical directory (session-answers -> victim with a real .staging) is refused: nothing written in the victim', () => {
  const P = mkWorkerProject(); const answers = join(inboxRootFor(P.project), 'session-answers'); rmSync(answers, { recursive: true, force: true });
  const vic = mkVictim(); mkdirSync(join(vic.v, '.staging'), { mode: 0o700 }); const snap = snapshotTree(vic.v); symlinkSync(vic.v, answers);
  let err = null; try { BL.createOnceFile(join(answers, `${'1'.repeat(64)}.json`), '{"tombstone":true}'); } catch (e) { err = e; }
  assert.ok(err && err.code === 'E_UNSAFE_DIR', `expected E_UNSAFE_DIR, got ${err && err.code}`); assert.equal(snapshotTree(vic.v), snap);
});
await t('R23-H1j:the quarantine writer (healWindow) with a planted .quarantine symlink moves nothing into the victim', () => {
  const P = mkWorkerProject(); const b = ready(P, 7); staleCycleAnswer(b.af); const vic = mkVictim(); symlinkSync(vic.v, qdir(b.af));
  try { b.st.healWindow({ msgId: b.id, pubkey: P.selfHex, project: P.project }); } catch { /* refused */ }
  intact(vic); assert.ok(existsSync(b.af), 'the answer stays where it was');
});
await t('R23-H1k: prune giving up after 10 passes with a planted .quarantine symlink moves nothing into the victim (abandoned, reported)', () => {
  const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 8); wf(af, JSON.stringify(ans('TEXT'))); oldRec(st, key, P, id);
  for (let pass = 1; pass <= 9; pass++) withUnlinkFail((p) => p === af, () => st.prune(7));
  const vic = mkVictim(); symlinkSync(vic.v, qdir(af));
  withUnlinkFail((p) => p === af, () => st.prune(7)); intact(vic); assert.ok(existsSync(af));
  assert.ok(st.pruneInfo.abandoned.length >= 1, JSON.stringify(st.pruneInfo));
});
await t('R23-H1l (sibling): the thread store tmp sweep does not follow a planted threads/tmp symlink', () => {
  const root = join(TMP, `ts-${++seq}`); mkdirSync(join(root, 'threads'), { recursive: true, mode: 0o700 }); const vic = mkVictim();
  symlinkSync(vic.v, join(root, 'threads', 'tmp'));
  new ThreadStore(root); intact(vic);
});
// Review round 26 (Astra item 5, fixed in round 27): the former second half of this test grepped a 12,000-character window after each consumer for ANY safety-helper name,
// which cannot show that the consumer's own path goes through it. The claim is narrowed to what a static check proves (no recursive removal call in the bridge lib);
// "every debris consumer refuses a planted symlink" is established BEHAVIOURALLY by H1a/H1b (the sweep), H1h (the legacy migration step), H1i/H1n (stageFile /
// createOnceFile), H1j (the quarantine writer) and H1k (prune's give-up move) above, and by R27-5 (test/a2a-round27.test.mjs: stageFile through a plain-path wrapper).
await t('R23-H1m: static - no recursive removal (rmSync) anywhere in the bridge lib', () => {
  const src = readFileSync(join(REPO, 'lib/a2a-bridge-lib.mjs'), 'utf-8');
  assert.doesNotMatch(src, /rmSync\(/, 'rmSync in a2a-bridge-lib.mjs');
});

console.log('== progress / boundedness ==');
const writeRecords = (root, P, n) => {
  const d = join(root, 'deliveries'); mkdirSync(d, { recursive: true, mode: 0o700 }); const old = new Date(Date.now() - 30 * 86400000).toISOString(); const keys = [];
  for (let i = 0; i < n; i++) { const msgId = randomBytes(32).toString('hex'); const key = `${msgId}.${P.selfHex.slice(0, 16)}`; keys.push(key); wf(join(d, `${key}.json`), JSON.stringify({ key, msgId, pubkey: P.selfHex, project: P.project, inc: randomBytes(8).toString('hex'), gen: 1, state: 'delivered', attempts: 1, createdAt: old, deliveredAt: old, events: [] })); }
  return keys;
};
await t('R23-Pa: prune makes progress every pass even when stat is slow (no front-loaded stat window); the cursor advances by handled records', () => {
  const P = mkWorkerProject(); const root = join(TMP, `br-pa-${++seq}`); writeRecords(root, P, 300); const st = new BridgeStore(root);
  const real = fs.statSync; fs.statSync = function (p) { if (String(p).startsWith(join(root, 'deliveries'))) { const e = Date.now() + 2; while (Date.now() < e) { /* slow fs */ } } return real.apply(this, arguments); }; syncBuiltinESMExports();
  try {
    const first = st.prune(7, { budgetMs: 100 }); assert.ok(first > 0, `first pass pruned ${first}`);
    let total = first; for (let i = 0; i < 200 && total < 300; i++) total += st.prune(7, { budgetMs: 100 });
    assert.equal(total, 300, 'every record pruned over successive passes');
  } finally { fs.statSync = real; syncBuiltinESMExports(); }
});
const holdLock = (stateRoot, name, ms) => {
  const readyF = join(TMP, `held-${++seq}`);
  const code = `import { Inbox } from ${JSON.stringify(join(REPO, 'lib/a2a-inbox.mjs'))}; import { writeFileSync } from 'node:fs'; const ib = new Inbox(${JSON.stringify(stateRoot)}); ib.withLock(${JSON.stringify(name)}, () => { writeFileSync(${JSON.stringify(readyF)}, '1'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${ms}); }, { timeoutMs: 20000 });`;
  const child = spawn('node', ['--input-type=module', '-e', code], { stdio: 'ignore', env: process.env });
  return { async up() { await waitFor(() => existsSync(readyF), 10000); return this; }, async release() { child.kill('SIGKILL'); await new Promise((r) => (child.exitCode !== null || child.signalCode ? r() : child.on('exit', r))); } };
};
await t('R23-Pa: a busy record lock is skipped (not waited on) and retried next pass; the other records are pruned in the same pass', async () => {
  const P = mkWorkerProject(); const root = join(TMP, `br-pb-${++seq}`); const keys = writeRecords(root, P, 30); const st = new BridgeStore(root);
  const busy = keys[0]; age(join(root, 'deliveries', `${busy}.json`), 40 * 86400000);   // the OLDEST record
  const h = await holdLock(join(root, 'state'), `d-${busy}`, 15000).up();
  try { const n = st.prune(7, { budgetMs: 1500 }); assert.equal(n, 29, `pruned ${n} with one busy record`); assert.ok(existsSync(st.dpath(busy))); assert.equal(st.pruneInfo.busy, 1); }
  finally { await h.release(); }
  assert.equal(st.prune(7), 1, 'the busy record is pruned by the next pass'); assert.equal(existsSync(st.dpath(busy)), false);
});
await t('R23-Pb: undeletable entries at the head of a debris dir cannot hide later entries (rotating cursor), and are backed off after 3 failures, reported once', () => {
  const P = mkWorkerProject(); const { af } = ready(P, 20); mkdirSync(sdir(af), { recursive: true, mode: 0o700 });
  for (let i = 0; i < 500; i++) wf(join(sdir(af), `a${String(i).padStart(4, '0')}`), 'stuck'); for (let i = 0; i < 20; i++) wf(join(sdir(af), `z${String(i).padStart(2, '0')}`), 'normal');
  const logs = []; const k = clocks({ opendir: sortedOpendir, log: (m) => logs.push(m) }); const sw = new BL.DebrisSweeper(k.opts); const dirs = BL.debrisDirsOf(dirname(af), null);
  const tries = new Map(); const real = fs.unlinkSync;
  fs.unlinkSync = function (p) { const b = String(p).split('/').pop(); if (b.startsWith('a')) { tries.set(b, (tries.get(b) || 0) + 1); const e = new Error('EPERM'); e.code = 'EPERM'; throw e; } return real.apply(this, arguments); }; syncBuiltinESMExports();
  try { for (let i = 0; i < 16; i++) { sw.sweep(dirs); k.c.mono += TTL; } } finally { fs.unlinkSync = real; syncBuiltinESMExports(); }
  assert.deepEqual(ls(sdir(af)).filter((n) => n.startsWith('z')), [], 'the entries after the stuck prefix were reached and removed');
  assert.ok(tries.size > 0, 'no stuck entry was ever attempted (vacuous)'); assert.equal(ls(sdir(af)).filter((n) => n.startsWith('a')).length, 500, 'stuck entries vanished');
  assert.ok([...tries.values()].every((v) => v <= 3), `max unlink attempts per stuck entry: ${Math.max(...tries.values())}`);
  assert.equal(logs.filter((m) => /a0000/.test(m)).length, 1, 'a stuck entry is reported once');
});
await t('R23-Pc: the legacy migration processes the WHOLE canonical directory across timer ticks (legacy names beyond the first 20000 entries are moved)', () => {
  const P = mkWorkerProject(); const ad = adapterFor(P); ad.debris = { sweep: () => 0 }; const dir = ad.dirs.answers;
  const legacy = []; for (let i = 0; i < 20; i++) { const n = `.tmp.${4000 + i}.${randomBytes(6).toString('hex')}`; legacy.push(n); wf(join(dir, n), 'x'); }
  for (let i = 0; i < 30000; i++) wf(join(dir, `${i.toString(16).padStart(64, '0')}.json`), '{}');
  for (let i = 0; i < 15; i++) ad.sweepDebris();
  ad.close();
  const left = legacy.filter((n) => existsSync(join(dir, n))); assert.deepEqual(left, [], `${left.length} legacy file(s) never migrated`);
  assert.equal(ls(join(dir, '.staging')).filter((n) => legacy.includes(n)).length, 20);
  rmSync(dir, { recursive: true, force: true });
});
await t('R23-Pd: a file replaced by another inode with the same name, size and mtime restarts its observation clock', () => {
  const P = mkWorkerProject(); const { af } = ready(P, 21); mkdirSync(sdir(af), { recursive: true, mode: 0o700 }); const f = join(sdir(af), 'x.1.eeeeeeeeeeee');
  wf(f, 'same'); const whole = new Date(Math.floor(Date.now() / 1000) * 1000 - 5000); utimesSync(f, whole, whole); const k = clocks(); const sw = new BL.DebrisSweeper(k.opts); const dirs = BL.debrisDirsOf(dirname(af), null); sw.sweep(dirs);
  const st0 = statSync(f); k.c.mono += TTL - 1000; const repl = join(sdir(af), '..', 'repl.tmp'); wf(repl, 'SAME'); utimesSync(repl, st0.atime, st0.mtime); renameSync(repl, f);
  assert.notEqual(statSync(f).ino, st0.ino); assert.equal(statSync(f).mtimeMs, st0.mtimeMs); assert.equal(statSync(f).size, st0.size);
  k.c.mono += 1000; assert.equal(sw.sweep(dirs), 0, 'the replacement is a new file: not removed at the old file\'s TTL'); assert.ok(existsSync(f));
  k.c.mono += TTL; assert.equal(sw.sweep(dirs), 1);
});
await t('R23-Pe: a failing pruneAttempts write (ENOSPC) is reported, counted in memory, and the 10-pass limit still quarantines', () => {
  const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 22); wf(af, JSON.stringify(ans('TEXT'))); oldRec(st, key, P, id);
  st._write = () => { const e = new Error('ENOSPC: no space left on device'); e.code = 'ENOSPC'; throw e; };
  let persist = 0; let last = 0;
  for (let pass = 1; pass <= 10; pass++) { last = withUnlinkFail((p) => p === af, () => st.prune(7)); persist += (st.pruneInfo.persistErrors || []).length; }
  assert.equal(last, 1, 'pass 10 gives up in place despite the persistence failures'); assert.equal(existsSync(st.dpath(key)), false); assert.ok(persist >= 1, 'persistence errors reported');
  assert.ok(ls(qdir(af)).some((n) => n.startsWith(`pruned-${id}.json-`)));
});
await t('R23-Pf: prune fsyncs the prompt and answer directories BEFORE it unlinks the delivery record', () => {
  const P = mkWorkerProject(); const { id, st, key, af } = ready(P, 23); wf(af, JSON.stringify(ans('TEXT'))); oldRec(st, key, P, id);
  const ev = []; const realSync = BL._setDirSyncForTest((d) => { ev.push(`sync:${d}`); return realSync(d); });
  const realUn = fs.unlinkSync; fs.unlinkSync = function (p) { ev.push(`unlink:${p}`); return realUn.apply(this, arguments); }; syncBuiltinESMExports();
  try { st.prune(7); } finally { fs.unlinkSync = realUn; syncBuiltinESMExports(); BL._setDirSyncForTest(realSync); }
  assert.equal(existsSync(st.dpath(key)), false, 'record pruned');
  const rec = ev.indexOf(`unlink:${st.dpath(key)}`); assert.ok(rec > 0, ev.join('\n'));
  assert.ok(ev.slice(0, rec).includes(`sync:${dirname(af)}`), 'answers dir fsynced before the record unlink');
  assert.ok(ev.slice(0, rec).includes(`sync:${dirname(BL.promptFileOf(P.project, id))}`), 'prompts dir fsynced before the record unlink');
});
await t('R23-Pg: a quarantined copy of a 3-day-old answer is retained for the TTL from its ARRIVAL, even by a restarted worker', () => {
  const P = mkWorkerProject(); const b = ready(P, 24); staleCycleAnswer(b.af); age(b.af, 3 * 86400000);
  assert.equal(b.st.healWindow({ msgId: b.id, pubkey: P.selfHex, project: P.project }), true); const q = ls(qdir(b.af)); assert.equal(q.length, 1);
  const k = clocks(); const sw = new BL.DebrisSweeper(k.opts); const dirs = BL.debrisDirsOf(dirname(b.af), null);   // restarted worker: empty map
  sw.sweep(dirs); k.c.mono += 60000; sw.sweep(dirs); assert.ok(existsSync(join(qdir(b.af), q[0])), 'quarantine copy removed by the 24 h rule right after its arrival');
  k.c.mono += TTL; sw.sweep(dirs); assert.equal(existsSync(join(qdir(b.af), q[0])), false, 'removed after TTL of observation');
});
await t('R23-Ph: delivery-record and registry temporaries are staged in .staging (never in the deliveries/bridge root); legacy root temps are migrated', () => {
  const BR2 = join(TMP, `br-ph-${++seq}`); mkdirSync(BR2, { recursive: true, mode: 0o700 });
  const renames = []; const real = fs.renameSync; fs.renameSync = function (a, b) { renames.push([String(a), String(b)]); return real.apply(this, arguments); }; syncBuiltinESMExports();
  let st; try { st = new BridgeStore(BR2); st.mutateRegistry((r) => { r.sessions.x = { project: '/p' }; }); const key = `${'c'.repeat(64)}.${'d'.repeat(16)}`; st.updateDelivery; st._write(key, { key }); st._write(key, { key, n: 2 }); }
  finally { fs.renameSync = real; syncBuiltinESMExports(); }
  const toRec = renames.filter(([, b]) => b.endsWith('.json') && b.startsWith(join(BR2, 'deliveries'))); assert.ok(toRec.length >= 2);
  for (const [a] of toRec) assert.equal(dirname(a), join(BR2, 'deliveries', '.staging'), `record temp staged in ${a}`);
  const toReg = renames.filter(([, b]) => b === join(BR2, 'registry.json')); assert.ok(toReg.length >= 1); for (const [a] of toReg) assert.equal(dirname(a), join(BR2, '.staging'));
  // crash leftovers of the old naming in the roots are moved into the debris dirs by the migration
  const oldRec1 = `${'e'.repeat(64)}.${'f'.repeat(16)}.json.tmp.123.abcdef`; const oldReg = 'registry.json.tmp.77.abcdef';
  wf(join(BR2, 'deliveries', oldRec1), '{}'); wf(join(BR2, oldReg), '{}');
  const P = mkWorkerProject(); const ad = withBridgeDir(BR2, () => adapterFor(P)); ad.debris = { sweep: () => 0 }; for (let i = 0; i < 5; i++) ad.sweepDebris(); ad.close();
  assert.equal(existsSync(join(BR2, 'deliveries', oldRec1)), false); assert.ok(existsSync(join(BR2, 'deliveries', '.staging', oldRec1)));
  assert.equal(existsSync(join(BR2, oldReg)), false); assert.ok(existsSync(join(BR2, '.staging', oldReg)));
});

console.log('== docs ==');
await t('R23-D: docs and comments match the code (current writer table, quarantine paths, no stale claims)', () => {
  const d = readFileSync(join(REPO, 'docs/a2a-identity-model.md'), 'utf-8');
  assert.match(d, /## Review round 22/); assert.match(d, /safeDebrisDir/);
  assert.doesNotMatch(d, /\| `BridgeStore\.publishAnswer` \(reply CLI\)/); assert.doesNotMatch(d, /\| `BridgeStore\.markClosing`/);
  assert.doesNotMatch(d, /quarantined \(`<id>\.json\.stale-<ts>`, atomic rename\) by `a2a-session reply`/);
  const ch = readFileSync(join(REPO, 'CHANGELOG.md'), 'utf-8'); const top = ch.split('\n* ').find((e) => /review round 22 - debris hardening/i.test(e)) || ''; assert.match(top, /review round 22/i); /* round 25: newer entries sit above it - find it by title */ assert.match(top, /symlink/i);
  const src = readFileSync(join(REPO, 'lib/a2a-bridge-lib.mjs'), 'utf-8'); assert.doesNotMatch(src, /simply restages/); assert.doesNotMatch(src, /at most PRUNE_SCAN_MAX record NAMES/);
  assert.match(readFileSync(join(REPO, 'docs/a2a-bridge.md'), 'utf-8'), /symlink/);
});

console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
