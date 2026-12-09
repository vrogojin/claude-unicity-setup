// a2a-round29.test.mjs - review round 28 of PR #93: prune re-checks project presence under d-<key> and never recreates a vanished project (no-create answer-lock
// Inbox); a strict `gone` (absolute normalised path, existing resolving ancestors, final component ENOENT only); binding.json presence by lstat (a dangling /
// unreadable binding is corrupt, never legacy); prune-gone's dry run creates nothing and --yes needs the existing bridge state; --limit / fsyncWarnings; foreign
// lock reports kept on an lstat error. Hermetic.   node test/a2a-round29.test.mjs
// Regression check: A2A_LIB_DIR=<extract of e8b895f's lib/> node test/a2a-round29.test.mjs - see docs/a2a-identity-model.md "Review round 28" for which
// tests fail there (the static/docs checks R29-6 / R29-7 read the repository, and the R29-*-ok controls pass on both).
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, cpSync, realpathSync, renameSync, chmodSync, symlinkSync, readdirSync } from 'node:fs';
import { parseList } from './run-suites.mjs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const LIB = process.env.A2A_LIB_DIR || join(REPO, 'lib');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-r29-')));
const BR = join(TMP, 'bridge'); const SESS = join(TMP, 'sessions'); mkdirSync(SESS, { recursive: true }); mkdirSync(BR, { recursive: true, mode: 0o700 });
process.on('exit', () => { try { execFileSync('chmod', ['-R', 'u+rwx', TMP]); } catch {} try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
writeFileSync(join(BR, 'bridge.json'), JSON.stringify({ courier: { bin: join(HERE, 'lib/fake-courier.mjs'), timeoutSec: 10 } }));
Object.assign(process.env, { A2A_BRIDGE_DIR: BR, A2A_SESSIONS_DIR: SESS });
const BL = await import(join(LIB, 'a2a-bridge-lib.mjs'));
const { BridgeStore, answerFileOf, promptFileOf, projectPresenceEx, withAnswerLock } = BL;
const INB = await import(join(LIB, 'a2a-inbox.mjs'));
const { Inbox, inboxRootFor } = INB;
const SD = await import(join(LIB, 'a2a-safe-dir.mjs')); SD.setUnsafeDirReporter(() => {}); if (SD.setOperatorRootLogger) SD.setOperatorRootLogger(() => {});
const BI = await import(join(LIB, 'a2a-binding.mjs'));
const ID = await import(join(LIB, 'a2a-identity.mjs'));
const RT = await import(join(LIB, 'a2a-thread-runtime.mjs'));

let failed = 0, passed = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const hex = (n) => createHash('sha256').update(`round29|${n}`).digest('hex');
const ME = process.pid; const PEER = 'a'.repeat(64); const SELF = 'c'.repeat(64); const OWNER = `sid-${ME}`;
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
let seq = 0; const iso = () => new Date().toISOString();
const wf = fs.writeFileSync.bind(fs);
const json = (f) => JSON.parse(readFileSync(f, 'utf-8'));
const H = 3600000; const D = 24 * H;
const patch = (name, impl, fn) => { const real = fs[name]; fs[name] = function (...a) { return impl(real, this, a); }; syncBuiltinESMExports(); try { return fn(); } finally { fs[name] = real; syncBuiltinESMExports(); } };
const err = (code) => { const e = new Error(code); e.code = code; return e; };
const under = (root) => (p) => { const s = String(p); return s === root || s.startsWith(`${root}/`); };

function mkWorkerProject() {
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
  const id = queueMsg(P, n);
  const st = new BridgeStore();
  const put = st.ensureDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: 'cc', kind: 'a2a.message', prompt: 'peer text' });
  st.updateDelivery(put.rec.key, (r) => { r.state = 'delivered'; r.attempts = 1; r.owner = OWNER; r.sessionId = OWNER; r.deliveredAt = iso(); return r; });
  const af = answerFileOf(P.project, id); mkdirSync(dirname(af), { recursive: true, mode: 0o700 });
  return { id, st, key: put.rec.key, af, pf: promptFileOf(P.project, id) };
}
const inboxFile = (P, r) => join(P.project, '.claude', 'agent', 'a2a', 'inbox', `${r.id}.json`);
const setInbox = (P, r, state) => { const f = inboxFile(P, r); const j = json(f); j.state = state; wf(f, JSON.stringify(j)); };
const oldRec = (P, r, { inbox = 'ambiguous', daysAgo = 40, extra = {} } = {}) => {
  const o = new Date(Date.now() - daysAgo * D).toISOString();
  r.st.updateDelivery(r.key, (x) => { x.createdAt = o; x.deliveredAt = o; x.state = 'delivered'; Object.assign(x, extra); return x; });
  setInbox(P, r, inbox);
};
const kept = (r) => existsSync(r.st.dpath(r.key));
const freshBridge = (tag) => { const d = join(TMP, `bridge-${tag}`); mkdirSync(d, { recursive: true, mode: 0o700 }); process.env.A2A_BRIDGE_DIR = d; return d; };
const restoreBridge = () => { process.env.A2A_BRIDGE_DIR = BR; };
const cli = (bd, ...args) => spawnSync(process.execPath, [join(LIB, 'a2a-bridge.mjs'), 'prune-gone', ...args], { encoding: 'utf-8', env: { ...process.env, A2A_BRIDGE_DIR: bd }, timeout: 60000 });

console.log('== (1) prune re-checks presence under d-<key>; the answer-lock Inbox never recreates a vanished project ==');
await t('R29-1a: the project is DELETED between the presence check and the d-<key> acquisition: record kept, project not recreated, no mkdir under it', () => {
  freshBridge('1a');
  try {
    const P = mkWorkerProject(); const r = ready(P, 1); oldRec(P, r); const st = new BridgeStore(); const real = st.ib.withLock.bind(st.ib); let hit = 0;
    st.ib.withLock = (name, fn, o) => { if (String(name).startsWith('d-') && !hit++) rmSync(P.project, { recursive: true, force: true }); return real(name, fn, o); };
    const mk = []; const n = patch('mkdirSync', (rl, self, a) => { if (under(P.base)(a[0])) mk.push(String(a[0])); return rl.apply(self, a); }, () => st.prune(7));
    assert.ok(hit >= 1, 'precondition: the hook ran'); assert.equal(n, 0, `prune deleted: ${JSON.stringify(st.pruneInfo)}`);
    assert.ok(kept(r), `the delivery record was deleted: ${JSON.stringify(st.pruneInfo)}`);
    assert.equal(existsSync(P.project), false, 'prune recreated the deleted project tree'); assert.deepEqual(mk, [], `mkdir under the project: ${mk.slice(0, 3)}`);
  } finally { restoreBridge(); }
});
await t('R29-1b: the project is MOVED away during the lock wait: record kept, nothing recreated at the old path, the moved tree untouched (prompt still there)', () => {
  freshBridge('1b');
  try {
    const P = mkWorkerProject(); const r = ready(P, 2); oldRec(P, r); const st = new BridgeStore(); const real = st.ib.withLock.bind(st.ib); const moved = `${P.project}.moved`; let hit = 0;
    st.ib.withLock = (name, fn, o) => { if (String(name).startsWith('d-') && !hit++) renameSync(P.project, moved); return real(name, fn, o); };
    assert.equal(st.prune(7), 0); assert.ok(kept(r), `record deleted: ${JSON.stringify(st.pruneInfo)}`);
    assert.equal(existsSync(P.project), false, 'the old project path was recreated');
    assert.ok(existsSync(r.pf.replace(P.project, moved)), 'the moved project\'s prompt was removed');
  } finally { restoreBridge(); }
});
await t('R29-1c: new Inbox(root, { create: false }) and withAnswerLock(..., { create: false }) create nothing (E_NOSTATE)', () => {
  const root = join(TMP, 'nc-inbox', 'a2a');
  assert.throws(() => new Inbox(root, { create: false }), (e) => e.code === 'E_NOSTATE');
  assert.equal(existsSync(join(TMP, 'nc-inbox')), false, 'a no-create Inbox created its tree');
  const proj = join(TMP, 'nc-proj'); mkdirSync(proj);
  assert.throws(() => withAnswerLock(proj, join(proj, 'x'), () => 1, { create: false }), (e) => e.code === 'E_NOSTATE');
  assert.equal(existsSync(join(proj, '.claude')), false, 'withAnswerLock({create:false}) created the a2a tree');
});
await t('R29-1-ok: a present project is still pruned (control)', () => {
  freshBridge('1ok');
  try { const P = mkWorkerProject(); const r = ready(P, 3); oldRec(P, r); wf(r.af, '{}'); const st = new BridgeStore(); assert.equal(st.prune(7), 1, JSON.stringify(st.pruneInfo)); assert.equal(kept(r), false); }
  finally { restoreBridge(); }
});

console.log('== (2) strict gone: ancestors must exist and resolve, only the final component may be ENOENT ==');
const G = join(TMP, 'pres'); mkdirSync(G);
await t('R29-2a: a dangling PARENT symlink (unmounted disk behind a symlinked ~/work) is unavailable, not gone', () => {
  symlinkSync(join(G, 'nowhere-disk'), join(G, 'worklink'));
  const p = projectPresenceEx(join(G, 'worklink', 'project')); assert.equal(p.where, 'unavailable', JSON.stringify(p));
});
await t('R29-2b: a trailing-slash project path (dangling symlink) is unavailable bad_path', () => {
  symlinkSync(join(G, 'nowhere-2'), join(G, 'plink'));
  const p = projectPresenceEx(`${join(G, 'plink')}/`); assert.deepEqual(p, { where: 'unavailable', code: 'bad_path' });
});
await t('R29-2c: relative and non-normalised paths are unavailable bad_path', () => {
  for (const x of ['rel/nonexistent-r29', 'nonexistent-r29', `${G}/a/../nonexistent`, `${G}//nonexistent`, `${G}/./nonexistent`]) assert.deepEqual(projectPresenceEx(x), { where: 'unavailable', code: 'bad_path' }, x);
});
await t('R29-2d: a missing ANCESTOR is unavailable (only the final component may be missing)', () => {
  const p = projectPresenceEx(join(G, 'no-parent-dir', 'project')); assert.equal(p.where, 'unavailable', JSON.stringify(p));
});
await t('R29-2-ok: a symlinked-but-resolving parent: a present project is present, a missing one is gone; a plain deleted project is gone; a dangling final symlink is not gone', () => {
  const real = join(G, 'realws'); mkdirSync(join(real, 'proj', '.claude', 'agent', 'a2a'), { recursive: true }); symlinkSync(real, join(G, 'wslink'));
  assert.equal(projectPresenceEx(join(G, 'wslink', 'proj')).where, 'present');
  assert.equal(projectPresenceEx(join(G, 'wslink', 'gone-proj')).where, 'gone');
  assert.equal(projectPresenceEx(join(G, 'deleted-proj')).where, 'gone');
  symlinkSync(join(G, 'nowhere-3'), join(G, 'final-dangle')); assert.equal(projectPresenceEx(join(G, 'final-dangle')).where, 'unavailable');
});
await t('R29-2e: prune-gone --yes never deletes a dangling-parent record; a relative-path record is listed as skip:bad_path, never deleted', () => {
  const BD = freshBridge('2e');
  try {
    const P = mkWorkerProject(); const r = ready(P, 21); oldRec(P, r, { extra: { project: join(G, 'worklink', 'project') } });
    const P2 = mkWorkerProject(); const r2 = ready(P2, 22); oldRec(P2, r2, { extra: { project: 'relative/project-r29' } });
    const dry = JSON.parse(cli(BD, '--json').stdout); const row2 = dry.rows.find((x) => x.key === r2.key);
    assert.ok(row2 && row2.action === 'skip:bad_path' && row2.reason === 'bad_path', `relative path row: ${JSON.stringify(dry.rows)}`);
    assert.equal(dry.rows.some((x) => x.key === r.key), false, `a dangling-parent record was listed: ${JSON.stringify(dry.rows)}`);
    const out = cli(BD, '--yes'); assert.equal(out.status, 0, out.stderr + out.stdout);
    assert.ok(kept(r), 'the dangling-parent record was deleted'); assert.ok(kept(r2), 'the relative-path record was deleted');
  } finally { restoreBridge(); }
});

console.log('== (3) binding.json: missing only on lstat ENOENT; a dangling / unreadable binding is corrupt ==');
const mkRoot = (tag) => { const root = join(TMP, `bind-${tag}`); mkdirSync(join(root, '.claude', 'agent'), { recursive: true }); wf(join(root, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + 'd'.repeat(64) })); return root; };
const bfile = (root) => join(root, '.claude', 'agent', 'binding.json');
const assertCorrupt = (root, what) => {
  assert.deepEqual(BI.bindingOf(root), { corrupt: true, state: 'revoked' }, `${what}: not corrupt`);
  assert.equal(ID.bindingGate(root, null).ok, false, `${what}: the worker gate accepts it as legacy`);
  assert.equal(ID.sendGate(root, { operator: true }).ok, false, `${what}: sendGate accepts it`);
  assert.equal(ID.legacyOf(root), null, `${what}: listed as a legacy project`);
  const g = RT.projectSendGate(root, { operator: true }); assert.ok(g.error, `${what}: projectSendGate bypassed ownership: ${JSON.stringify(g)}`);
};
await t('R29-3a: a dangling binding.json symlink is corrupt (held), never legacy; projectSendGate refuses', () => {
  const root = mkRoot('dangle'); symlinkSync(join(TMP, 'nowhere-binding.json'), bfile(root)); assertCorrupt(root, 'dangling');
});
await t('R29-3b: EACCES on the binding lookup (agent dir without search permission) is corrupt', () => {
  if (IS_ROOT || process.platform === 'win32') { console.log('        (skipped: root / no permission bits)'); return; }
  const root = mkRoot('eacces'); wf(bfile(root), '{}'); const ag = join(root, '.claude', 'agent'); chmodSync(ag, 0o600);
  try { assert.deepEqual(BI.bindingOf(root), { corrupt: true, state: 'revoked' }); assert.equal(ID.bindingGate(root, null).ok, false); assert.equal(ID.sendGate(root, { operator: true }).ok, false); }
  finally { chmodSync(ag, 0o700); }
});
await t('R29-3c: an injected EIO (and ELOOP) on the binding lookup is corrupt', () => {
  for (const code of ['EIO', 'ELOOP']) {
    const root = mkRoot(`inj-${code}`); const f = bfile(root);
    patch('lstatSync', (real, self, a) => { if (String(a[0]) === f) throw err(code); return real.apply(self, a); },
      () => patch('existsSync', (real, self, a) => (String(a[0]) === f ? false : real.apply(self, a)), () => assertCorrupt(root, code)));
  }
});
await t('R29-3-ok: a genuinely missing binding.json is legacy (null); bindingGate ok; legacyOf lists it; projectSendGate has no gate', () => {
  const root = mkRoot('missing'); assert.equal(BI.bindingOf(root), null); assert.equal(ID.bindingGate(root, null).ok, true);
  assert.ok(ID.legacyOf(root), 'not legacy'); assert.deepEqual(RT.projectSendGate(root, {}), { gate: null });
});

console.log('== (4) prune-gone creates nothing in its dry run; --yes needs the existing bridge state ==');
await t('R29-4a: dry run (text and --json) with a NON-EXISTENT bridge dir: exit 0, the bridge dir is not created', () => {
  const NB = join(TMP, 'nb-none', 'bridge');
  let out = cli(NB); assert.equal(out.status, 0, out.stderr); assert.equal(existsSync(join(TMP, 'nb-none')), false, 'the dry run created the bridge directory');
  out = cli(NB, '--json'); assert.equal(out.status, 0, out.stderr); assert.equal(JSON.parse(out.stdout).rows.length, 0); assert.equal(existsSync(join(TMP, 'nb-none')), false, 'the --json dry run created the bridge directory');
});
await t('R29-4b: --yes with a non-existent bridge dir (or one without state/locks) fails with a clear message and creates nothing', () => {
  const NB = join(TMP, 'nb-none2', 'bridge');
  let out = cli(NB, '--yes'); assert.equal(out.status, 1, `exit ${out.status}: ${out.stdout}`); assert.match(out.stderr + out.stdout, /no bridge state/);
  assert.equal(existsSync(join(TMP, 'nb-none2')), false, '--yes created the bridge directory');
  const NB2 = join(TMP, 'nb-partial'); mkdirSync(join(NB2, 'deliveries'), { recursive: true, mode: 0o700 });
  out = cli(NB2, '--yes'); assert.equal(out.status, 1, `exit ${out.status}: ${out.stdout}`); assert.equal(existsSync(join(NB2, 'state')), false, '--yes created state/');
});
await t('R29-4c: --yes (no-create store) on an existing bridge deletes a gone record and makes no mkdir except lock entries in state/locks', () => {
  const BD = freshBridge('4c');
  try {
    const P = mkWorkerProject(); const r = ready(P, 41); oldRec(P, r); rmSync(P.project, { recursive: true, force: true });
    const st = new BridgeStore(BD, { create: false }); const locks = join(BD, 'state', 'locks'); const other = [];
    const res = patch('mkdirSync', (real, self, a) => { if (dirname(String(a[0])) !== locks) other.push(String(a[0])); return real.apply(self, a); }, () => st.pruneGone({ yes: true }));
    assert.equal(res.deleted, 1, JSON.stringify(res)); assert.equal(kept(r), false); assert.deepEqual(other, [], `mkdir outside state/locks: ${other}`);
  } finally { restoreBridge(); }
});
await t('R29-4d: --limit caps the listed rows (truncated, scanned, total); a failed directory fsync after deletes is surfaced (fsyncWarnings + WARNING)', () => {
  const BD = freshBridge('4d');
  try {
    const rs = [42, 43].map((n) => { const P = mkWorkerProject(); const r = ready(P, n); oldRec(P, r); rmSync(P.project, { recursive: true, force: true }); return r; });
    const js = JSON.parse(cli(BD, '--json', '--limit', '1').stdout);
    assert.equal(js.rows.length, 1, JSON.stringify(js.rows)); assert.equal(js.truncated, true); assert.equal(js.total, 2);
    assert.equal(cli(BD, '--limit', '0').status, 1, '--limit 0 accepted');
    const st = new BridgeStore(BD, { create: false }); const old = BL._setDirSyncForTest(() => { throw err('EIO'); });
    let res; try { res = st.pruneGone({ yes: true }); } finally { BL._setDirSyncForTest(old); }
    assert.equal(res.deleted, 2); assert.ok(res.fsyncWarnings >= 1, `fsync warning not surfaced: ${JSON.stringify(res)}`); assert.ok(rs.every((r) => !kept(r)));
    const src = readFileSync(join(REPO, 'lib', 'a2a-bridge.mjs'), 'utf-8'); assert.match(src, /WARNING: the deliveries directory fsync failed/, 'the CLI does not print the fsync warning');
  } finally { restoreBridge(); }
});

console.log('== (5) a foreign lock report is not cleared while the lock path state is unknown ==');
await t('R29-5: foreign_owner reported, then lstat of the lock path fails with EIO: the report is kept (cleared only when free / ours)', () => {
  if (typeof process.getuid !== 'function') { console.log('        (skipped: no uid concept)'); return; }
  const ib = new Inbox(join(TMP, `fl-${++seq}`)); const lp = join(ib.dirs.locks, 'probe.lock'); mkdirSync(lp, { mode: 0o700 });
  const errw = process.stderr.write; process.stderr.write = () => true;
  try {
    const prev = INB._setLockUidForTest(process.getuid() + 4242);
    try { try { ib.withLock('probe', () => {}, { timeoutMs: 50 }); } catch { /* blocked */ } } finally { INB._setLockUidForTest(prev); }
    assert.ok(INB.lockLeftoverReports().some((x) => x.path === lp && x.code === 'foreign_owner'), 'precondition: reported');
    patch('lstatSync', (real, self, a) => { if (String(a[0]) === lp) throw err('EIO'); return real.apply(self, a); }, () => { try { ib.withLock('probe', () => {}, { timeoutMs: 50 }); } catch { /* blocked: state unknown */ } });
    assert.ok(INB.lockLeftoverReports().some((x) => x.path === lp && x.code === 'foreign_owner'), 'the foreign report was dropped on an lstat error');
    rmSync(lp, { recursive: true, force: true }); ib.withLock('probe', () => {});
    assert.equal(INB.lockLeftoverReports().some((x) => x.path === lp && x.code === 'foreign_owner'), false, 'the report outlived the obstruction (control)');
  } finally { process.stderr.write = errw; }
});

console.log('== (6) test cleanup + (7) docs / CI ==');
await t('R29-6: the round-27/28 tests no longer drive the deleted monotonic prune seam or pass passMs', () => {
  for (const f of ['test/a2a-round27.test.mjs', 'test/a2a-round28.test.mjs']) { const s = readFileSync(join(REPO, f), 'utf-8'); assert.doesNotMatch(s, /_setPruneMonoForTest|passMs|\bMONO\b/, `${f} still has seam leftovers`); }
  assert.equal(readdirSync(join(REPO, 'lib')).some((f) => /\.mjs$/.test(f) && /_setPruneMonoForTest/.test(readFileSync(join(REPO, 'lib', f), 'utf-8'))), false, 'lib still exports the seam');
});
await t('R29-7: docs state the strict gone rule, the unmounted-volume residual, prune-gone creation/JSON/limit semantics; CHANGELOG marks the removed retirement; the CI suite list runs this file', () => {
  const rd = (p) => readFileSync(join(REPO, p), 'utf-8');
  const br = rd('docs/a2a-bridge.md'); for (const re of [/skip:bad_path/, /mount-point DIRECTORY still exists/, /--limit/, /fsyncWarnings/, /state\/locks/]) assert.match(br, re, `a2a-bridge.md lacks ${re}`);
  assert.doesNotMatch(br, /nothing is created anywhere/, 'a2a-bridge.md still claims nothing is created anywhere');
  assert.match(rd('docs/TECH-DEBT.md'), /mount-point directory that still exists/, 'TECH-DEBT lacks the residual');
  assert.match(rd('CHANGELOG.md'), /REMOVED in review round 27/, 'CHANGELOG still describes the retirement as current');
  assert.match(rd('docs/a2a-identity-model.md'), /## Review round 28/);
  assert.match(rd('claude_conf/hooks/a2a-bridge.sh'), /--limit N/);
  assert.ok(parseList(rd('test/suites.list')).some((x) => x.path === 'test/a2a-round29.test.mjs'), 'test/suites.list (the CI and emulation list) does not run this test');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
