// a2a-round30.test.mjs - review round 29 of PR #93: Windows/UNC ancestor walk (injectable path module + fs); prune-gone --limit counts CANDIDATES only (skips capped
// separately, time budget, --after continuation); foreign-lock report kept on a steal-guard lstat error; the a2a-bridge.sh prune-gone wrapper creates nothing before
// dispatch; a vanished locks directory counts as unavailable; binding_corrupt names path + cause + fix (refusal + doctor); CHANGELOG precision. Hermetic.
//   node test/a2a-round30.test.mjs     (A2A_LIB_DIR=<old lib/> shows which tests fail on an older tree)
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, cpSync, realpathSync, renameSync, chmodSync, symlinkSync, readdirSync } from 'node:fs';
import { parseList } from './run-suites.mjs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, dirname } from 'node:path';
import * as nodePath from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const LIB = process.env.A2A_LIB_DIR || join(REPO, 'lib');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-r30-')));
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
const hex = (n) => createHash('sha256').update(`round30|${n}`).digest('hex');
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

const G30 = join(TMP, 'pres30'); mkdirSync(G30);
function mkRec(n, state, { gone = true } = {}) {
  const P = mkWorkerProject(); const r = ready(P, n); oldRec(P, r);
  if (state !== 'delivered') r.st.updateDelivery(r.key, (x) => { x.state = state; return x; });
  if (gone) rmSync(P.project, { recursive: true, force: true });
  return { P, r };
}

console.log('== (1) Windows / UNC ancestor walk ==');
const W = (dirs, calls) => ({
  lstatSync: (p) => { calls.push(p); if (dirs.has(p) || /^([A-Za-z]:\\|\\\\[^\\]+\\[^\\]+\\)$/.test(p)) return { isSymbolicLink: () => false, isDirectory: () => true }; throw err('ENOENT'); },
  statSync: (p) => { if (dirs.has(p) || /^([A-Za-z]:\\|\\\\[^\\]+\\[^\\]+\\)$/.test(p)) return { isDirectory: () => true }; throw err('ENOENT'); },
  realpathSync: (p) => p,
});
await t('R30-1a: C:\\work\\project: ancestors are looked up as C:\\work (never \\C:), the missing final component is gone', () => {
  const calls = []; const dirs = new Set(['C:\\work']);
  const p = projectPresenceEx('C:\\work\\project', { path: nodePath.win32, fs: W(dirs, calls) });
  assert.deepEqual(p, { where: 'gone', code: 'ENOENT' }, JSON.stringify({ p, calls })); assert.deepEqual(calls, ['C:\\', 'C:\\work', 'C:\\work\\project']);   // round 31: the root is verified first
});
await t('R30-1b: UNC \\\\server\\share\\work\\project: first lookup is \\\\server\\share\\work, not \\server; a present project is present', () => {
  const calls = []; const base = '\\\\server\\share\\work'; const dirs = new Set([base, `${base}\\project`, `${base}\\project\\.claude`, `${base}\\project\\.claude\\agent`, `${base}\\project\\.claude\\agent\\a2a`]);
  const p = projectPresenceEx(`${base}\\project`, { path: nodePath.win32, fs: W(dirs, calls) });
  assert.deepEqual(p, { where: 'present', code: null }, JSON.stringify({ p, calls })); assert.equal(calls[0], '\\\\server\\share\\'); assert.equal(calls[1], base, JSON.stringify(calls));
  const c2 = []; assert.deepEqual(projectPresenceEx(`${base}\\gone`, { path: nodePath.win32, fs: W(new Set([base]), c2) }), { where: 'gone', code: 'ENOENT' });
});
await t('R30-1c: a missing Windows ancestor is unavailable; a root-level project (C:\\proj) needs no ancestor lookup; posix behaviour unchanged', () => {
  assert.equal(projectPresenceEx('C:\\work\\project', { path: nodePath.win32, fs: W(new Set(), []) }).where, 'unavailable');
  const c = []; assert.equal(projectPresenceEx('C:\\proj', { path: nodePath.win32, fs: W(new Set(), c) }).where, 'gone'); assert.deepEqual(c, ['C:\\', 'C:\\proj']);
  assert.equal(projectPresenceEx(join(G30, 'no-such')).where, 'gone');
});

console.log('== (2) prune-gone limit / skip / budget / --after semantics ==');
await t('R30-2a: --limit 1 with non-terminal records sorting BEFORE an old terminal one: one run deletes the terminal record (skips do not count)', () => {
  const BD = freshBridge('2a');
  try {
    const skips = [1, 2, 3, 4].map((n) => mkRec(200 + n, 'pending').r);
    let term; for (let n = 300; n < 380; n++) { const x = mkRec(n, 'pending').r; if (skips.every((s) => s.key < x.key)) { term = x; x.st.updateDelivery(x.key, (d) => { d.state = 'delivered'; return d; }); break; } }
    assert.ok(term, 'could not build a terminal record sorting last');
    const st = new BridgeStore(BD, { create: false });
    const res = st.pruneGone({ yes: true, limit: 1 });
    assert.equal(res.candidates >= 1, true, JSON.stringify(res)); assert.equal(kept(term), false, JSON.stringify(res)); assert.ok(skips.every(kept), 'a skipped record was deleted');
  } finally { restoreBridge(); }
});
await t('R30-2b: skip rows are listed up to skipCap (skipsTruncated) and never stop the scan; candidates are still found', () => {
  const BD = freshBridge('2b');
  try {
    for (let n = 1; n <= 4; n++) mkRec(400 + n, 'pending'); const c = mkRec(450, 'delivered').r;
    const res = new BridgeStore(BD, { readOnly: true }).pruneGone({ skipCap: 2 });
    assert.equal(res.rows.filter((x) => x.action.startsWith('skip:')).length, 2, JSON.stringify(res.rows)); assert.equal(res.skipsTruncated, true);
    assert.equal(res.skipped, 4); assert.equal(res.candidates, 1); assert.ok(res.rows.some((x) => x.key === c.key && x.action === 'would_delete'));
  } finally { restoreBridge(); }
});
await t('R30-2c: the time budget stops the scan with truncated + next; --after next continues; every candidate is reached; counts are accurate', () => {
  const BD = freshBridge('2c');
  try {
    const rs = [1, 2, 3, 4, 5].map((n) => mkRec(500 + n, 'delivered').r); const st = new BridgeStore(BD, { readOnly: true }); const seen = new Set(); let after = null; let guard = 0; let scannedTotal = 0;
    for (;;) {
      let clock = 0; const res = st.pruneGone({ budgetMs: 15, nowMs: () => (clock += 10), after });
      for (const x of res.rows) seen.add(x.key); scannedTotal += res.scanned; assert.ok(res.scanned >= 1);
      if (!res.truncated) { assert.equal(res.next, null); break; }
      assert.ok(res.next, 'truncated without next'); assert.ok(res.scanned < 5, 'budget did not stop the scan'); after = res.next; if (++guard > 10) assert.fail('no progress');
    }
    assert.equal(seen.size, 5); assert.equal(scannedTotal, 5); assert.ok(rs.every((r) => seen.has(r.key)));
  } finally { restoreBridge(); }
});
await t('R30-2d: CLI --budget-sec / --after validation, JSON fields, help + docs text', () => {
  const BD = freshBridge('2d');
  try {
    assert.equal(cli(BD, '--budget-sec', '0').status, 1); assert.equal(cli(BD, '--budget-sec', 'x').status, 1);
    const r = mkRec(600, 'delivered').r; const js = JSON.parse(cli(BD, '--json', '--limit', '1', '--budget-sec', '5').stdout);
    for (const k of ['candidates', 'skipped', 'skipsTruncated', 'scanned', 'truncated', 'next']) assert.ok(k in js, `--json lacks ${k}`);
    assert.equal(js.candidates, 1); assert.equal(js.truncated, false); assert.equal(js.rows[0].key, r.key);
    const js2 = JSON.parse(cli(BD, '--json', '--after', r.key).stdout); assert.equal(js2.rows.length, 0);
    const src = readFileSync(join(REPO, 'lib', 'a2a-bridge.mjs'), 'utf-8'); assert.match(src, /--budget-sec N\] \[--after KEY/);
    const br = readFileSync(join(REPO, 'docs', 'a2a-bridge.md'), 'utf-8'); for (const re of [/--budget-sec/, /--after KEY/, /CANDIDATE rows/, /skipsTruncated/]) assert.match(br, re, `docs lack ${re}`);
  } finally { restoreBridge(); }
});

console.log('== (3) foreign-lock report survives a steal-guard lstat error ==');
await t('R30-3: foreign steal guard reported, then lstat(guard) fails with EIO during the steal: the report is kept', () => {
  if (typeof process.getuid !== 'function') { console.log('        (skipped: no uid concept)'); return; }
  const ib = new Inbox(join(TMP, `sg-${++seq}`)); const lp = join(ib.dirs.locks, 'probe.lock'); const guard = `${lp}.steal`; mkdirSync(lp, { mode: 0o700 }); mkdirSync(guard, { mode: 0o700 });
  const errw = process.stderr.write; process.stderr.write = () => true;
  const run = (mode) => patch('lstatSync', (real, self, a) => {
    if (String(a[0]) === guard && mode === 'eio') throw err('EIO');
    const st = real.apply(self, a);
    if (String(a[0]) !== guard) return st;
    return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: st.uid + 4242 });
  }, () => { try { ib.withLock('probe', () => {}, { timeoutMs: 400, ownerlessMs: 0, observeMs: 0 }); } catch { /* blocked */ } });
  try {
    run('foreign'); assert.ok(INB.lockLeftoverReports().some((x) => x.path === guard && x.code === 'foreign_owner'), 'precondition: the foreign guard was not reported');
    run('eio'); assert.ok(INB.lockLeftoverReports().some((x) => x.path === guard && x.code === 'foreign_owner'), 'the foreign report was dropped on an lstat error of the guard');
  } finally { process.stderr.write = errw; }
});

console.log('== (4) the shell wrapper dispatches prune-gone before anything creates directories ==');
await t('R30-4: `a2a-bridge.sh prune-gone` (dry run) makes no mkdir at all (PATH-shimmed mkdir)', () => {
  const sh = join(TMP, 'shim'); mkdirSync(sh); const log = join(TMP, 'mkdir.log');
  writeFileSync(join(sh, 'mkdir'), `#!/bin/sh\necho "$@" >> "${log}"\nexit 0\n`, { mode: 0o755 });
  const proj = join(TMP, 'wrapproj'); mkdirSync(join(proj, '.claude'), { recursive: true }); cpSync(process.env.A2A_HOOKS_DIR || join(REPO, 'claude_conf', 'hooks'), join(proj, '.claude', 'hooks'), { recursive: true });
  const nb = join(TMP, 'wrap-nb', 'bridge');
  const out = spawnSync('bash', [join(proj, '.claude/hooks/a2a-bridge.sh'), 'prune-gone', '--json'], { encoding: 'utf-8', env: { ...process.env, PATH: `${sh}:${process.env.PATH}`, CLAUDE_PROJECT_DIR: proj, A2A_BRIDGE_DIR: nb, TEAM_SPHERE_HELPER: join(REPO, 'lib', 'sphere-helper.mjs') }, timeout: 60000 });
  assert.equal(existsSync(log) ? readFileSync(log, 'utf-8') : '', '', 'mkdir was invoked before/while dispatching prune-gone');
  assert.equal(out.status, 0, out.stderr + out.stdout);
  assert.equal(existsSync(join(TMP, 'wrap-nb')), false); assert.equal(JSON.parse(out.stdout).dryRun, true);
});

console.log('== (5) a locks directory that vanishes mid-run is unavailable, not failed ==');
await t('R30-5a: prune-gone --yes: ENOENT under the project tree from the lock mkdir -> skip:unavailable, not failed', () => {
  const BD = freshBridge('5a');
  try {
    const { P, r } = mkRec(700, 'delivered'); const P5 = P; const st = new BridgeStore(BD, { create: false });
    const res = patch('mkdirSync', (real, self, a) => { if (/\.lock$/.test(String(a[0]))) { const e = err('ENOENT'); e.syscall = 'mkdir'; e.path = join(P5.project, '.claude', 'agent', 'a2a', 'state', 'locks', 'x.lock'); throw e; } return real.apply(self, a); }, () => st.pruneGone({ yes: true }));
    assert.deepEqual(res.failed, [], JSON.stringify(res)); assert.equal(res.rows[0].action, 'skip:unavailable'); assert.equal(res.unavailable, 1); assert.ok(kept(r));
  } finally { restoreBridge(); }
});
await t('R30-5b: the automatic prune counts an ENOENT under the project tree as unavailable (pruneInfo.failed stays empty)', () => {
  const BD = freshBridge('5b');
  try {
    const P = mkWorkerProject(); const r = ready(P, 710); oldRec(P, r); const st = new BridgeStore(BD);
    patch('mkdirSync', (real, self, a) => { if (/d-[^/]*\.lock$/.test(String(a[0]))) { const e = err('ENOENT'); e.syscall = 'mkdir'; e.path = join(P.project, '.claude', 'agent', 'a2a', 'state', 'locks', 'x'); throw e; } return real.apply(self, a); }, () => st.prune(7));
    assert.deepEqual(st.pruneInfo.failed, [], JSON.stringify(st.pruneInfo)); assert.ok(st.pruneInfo.unavailable >= 1, JSON.stringify(st.pruneInfo));
  } finally { restoreBridge(); }
});

console.log('== (6) binding_corrupt diagnostics ==');
const mkRoot = (tag) => { const root = join(TMP, `bind-${tag}`); mkdirSync(join(root, '.claude', 'agent'), { recursive: true }); wf(join(root, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + 'd'.repeat(64) })); return root; };
const bfile = (root) => join(root, '.claude', 'agent', 'binding.json');
await t('R30-6a: the refusal names the binding path, the cause and the fix (dangling symlink / malformed / injected EIO)', () => {
  const cases = [['dangle', (root) => symlinkSync(join(TMP, 'nowhere-b'), bfile(root)), 'dangling_symlink'], ['malformed', (root) => wf(bfile(root), '{nope'), 'malformed']];
  for (const [tag, mk, cause] of cases) {
    const root = mkRoot(`d-${tag}`); mk(root); const g = RT.projectSendGate(root, { operator: true });
    assert.ok(g.error, 'no refusal'); assert.match(g.error, /\.claude\/agent\/binding\.json/); assert.ok(g.error.includes(cause), `${tag}: cause missing: ${g.error}`);
    assert.match(g.error, /Repair or remove binding\.json/); assert.match(g.error, /dotfile-managed symlink/); assert.doesNotMatch(g.error, /an operator may pass --operator/);
  }
  const root = mkRoot('d-eio'); wf(bfile(root), '{}'); const f = bfile(root);
  patch('lstatSync', (real, self, a) => { if (String(a[0]) === f) throw err('EIO'); return real.apply(self, a); }, () => { const g = RT.projectSendGate(root, { operator: true }); assert.ok(g.error.includes('EIO'), g.error); });
});
await t('R30-6b: a2a-doctor reports a binding_corrupt degraded line naming the file and cause; a healthy / absent binding has none', () => {
  const root = mkRoot('doc'); symlinkSync(join(TMP, 'nowhere-c'), bfile(root));
  const run = (r) => JSON.parse(spawnSync(process.execPath, [join(LIB, 'a2a-doctor.mjs'), '--project', r, '--json'], { encoding: 'utf-8', env: { ...process.env, CLAUDE_PROJECT_DIR: r }, timeout: 60000 }).stdout);
  const line = run(root).degraded.find((x) => x.code === 'binding_corrupt'); assert.ok(line, 'no binding_corrupt doctor line'); assert.match(line.detail, /binding\.json: dangling_symlink/); assert.match(line.fix, /dotfile-managed/);
  assert.equal(run(mkRoot('doc-ok')).degraded.some((x) => x.code === 'binding_corrupt'), false);
});

console.log('== (7) docs / CI ==');
await t('R30-7: CHANGELOG words the dangling-symlink rule precisely; the CI suite list runs this file', () => {
  const rd = (p) => readFileSync(join(REPO, p), 'utf-8'); const cl = rd('CHANGELOG.md');
  assert.doesNotMatch(cl, /a dangling symlink or an EACCES\/EIO\/ELOOP lookup is a corrupt binding/); assert.match(cl, /only a dangling FINAL path component/);
  assert.ok(parseList(rd('test/suites.list')).some((x) => x.path === 'test/a2a-round30.test.mjs'), 'test/suites.list (the CI and emulation list) does not run this test');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
