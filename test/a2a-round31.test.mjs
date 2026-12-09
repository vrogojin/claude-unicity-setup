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
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-r31-')));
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
const hex = (n) => createHash('sha256').update(`round31|${n}`).digest('hex');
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


const mk = (n, daysAgo, state = 'delivered') => {
  const P = mkWorkerProject(); const r = ready(P, n); oldRec(P, r, { daysAgo });
  if (state !== 'delivered') r.st.updateDelivery(r.key, (x) => { x.state = state; return x; });
  rmSync(P.project, { recursive: true, force: true }); return { P, r };
};
const KEYRE = /^[0-9a-f]{64}\.[0-9a-f]{16}$/;

console.log('== (1) the continuation hint reproduces the criteria ==');
await t('R31-1a: `--yes --older-than 90 --limit 1` stops early; the printed hint repeats --older-than/--limit and never deletes the 30-89 day records', () => {
  const BD = freshBridge('1a');
  try {
    const old = [1, 2, 3].map((n) => mk(800 + n, 100).r); const mid = mk(810, 50).r; new BridgeStore(BD);
    let out = cli(BD, '--yes', '--older-than', '90', '--limit', '1'); assert.equal(out.status, 0, out.stderr + out.stdout);
    let guard = 0;
    for (;;) {
      const m = /continue with: (.*)$/m.exec(out.stdout); if (!m) break;
      const hint = m[1]; assert.match(hint, /--older-than 90/, hint); assert.match(hint, /--limit 1\b/, hint); assert.match(hint, /--yes/, hint);
      const args = hint.split(' ').slice(hint.split(' ').indexOf('prune-gone') + 1); out = spawnSync(process.execPath, [join(LIB, 'a2a-bridge.mjs'), 'prune-gone', ...args], { encoding: 'utf-8', env: { ...process.env, A2A_BRIDGE_DIR: BD }, timeout: 60000 });
      assert.equal(out.status, 0, out.stderr + out.stdout); if (++guard > 8) assert.fail('no progress');
    }
    assert.ok(old.every((r) => !kept(r)), 'an old record survived'); assert.ok(kept(mid), 'the 50-day record (excluded by --older-than 90) was deleted by the hint');
  } finally { restoreBridge(); }
});
await t('R31-1b: --json carries olderThanDays (effective) and continueArgs with every non-default option', () => {
  const BD = freshBridge('1b');
  try {
    mk(820, 100); mk(821, 100); new BridgeStore(BD);
    const j = JSON.parse(cli(BD, '--older-than', '90', '--limit', '1', '--include-open', '--budget-sec', '12', '--json').stdout);
    assert.equal(j.olderThanDays, 90); assert.equal(j.truncated, true);
    assert.deepEqual(j.continueArgs.slice(0, 9), ['prune-gone', '--json', '--older-than', '90', '--include-open', '--limit', '1', '--budget-sec', '12']);   // round 32: --json is preserved
    assert.match(j.continueArgs[j.continueArgs.length - 1], KEYRE);
    assert.equal(JSON.parse(cli(BD, '--json').stdout).olderThanDays, 30);
  } finally { restoreBridge(); }
});

console.log('== (2) a Windows / UNC ROOT is verified ==');
const ROOTRE = /^([A-Za-z]:\\|\\\\[^\\]+\\[^\\]+\\)$/;
const WR = (dirs, rootIsFile = false) => ({
  lstatSync: (p) => { if (dirs.has(p)) return { isSymbolicLink: () => false, isDirectory: () => !(rootIsFile && ROOTRE.test(p)) }; throw err('ENOENT'); },
  statSync: (p) => { if (dirs.has(p)) return { isDirectory: () => true }; throw err('ENOENT'); }, realpathSync: (p) => p,
});
await t('R31-2: an unavailable drive/share (every lookup ENOENT, root included) is unavailable, not gone; an existing root keeps the old answers; posix unchanged', () => {
  for (const pr of ['C:\\proj', 'C:\\work\\proj', '\\\\server\\share\\proj']) {
    const p = projectPresenceEx(pr, { path: nodePath.win32, fs: WR(new Set()) }); assert.equal(p.where, 'unavailable', `${pr}: ${JSON.stringify(p)}`);
  }
  assert.equal(projectPresenceEx('C:\\proj', { path: nodePath.win32, fs: WR(new Set(['C:\\'])) }).where, 'gone');
  assert.equal(projectPresenceEx('\\\\server\\share\\proj', { path: nodePath.win32, fs: WR(new Set(['\\\\server\\share\\'])) }).where, 'gone');
  assert.equal(projectPresenceEx('C:\\proj', { path: nodePath.win32, fs: WR(new Set(['C:\\']), true) }).where, 'unavailable');
  assert.equal(projectPresenceEx(join(G30, 'no-such-31')).where, 'gone');
});

console.log('== (3) skip counts; bridge-side ENOENT ==');
await t('R31-3a: a candidate that becomes a skip under the lock, and a project-side mkdir ENOENT, are counted in `skipped`', () => {
  const BD = freshBridge('3a');
  try {
    const a = mk(830, 100); const st = new BridgeStore(BD, { create: false }); const orig = st.getDelivery.bind(st);
    st.getDelivery = (k) => { const d = orig(k); if (d) d.inboxOpenSeen = iso(); return d; };
    const res = st.pruneGone({ yes: true }); assert.equal(res.rows[0].action, 'skip:inbox_open', JSON.stringify(res)); assert.equal(res.skipped, 1, JSON.stringify(res)); assert.ok(kept(a.r));
    const b = mk(831, 100); const st2 = new BridgeStore(BD, { create: false });
    const res2 = patch('mkdirSync', (real, self, x) => { if (/\.lock$/.test(String(x[0]))) { const e = err('ENOENT'); e.syscall = 'mkdir'; e.path = join(b.P.project, '.claude', 'agent', 'a2a', 'state', 'locks', 'x.lock'); throw e; } return real.apply(self, x); }, () => st2.pruneGone({ yes: true }));
    assert.ok(res2.rows.some((x) => x.action === 'skip:unavailable')); assert.ok(res2.skipped >= 1, JSON.stringify(res2));
  } finally { restoreBridge(); }
});
await t('R31-3b: the human summary counts skip rows beyond the 500 display cap as kept; --after says scanned counts only later records', () => {
  const BD = freshBridge('3b'); const st = new BridgeStore(BD); void st.ib;
  const keys = [];
  for (let i = 0; i < 502; i++) { const key = createHash('sha256').update(`r31-3b|${i}`).digest('hex') + '.' + '0123456789abcdef'; keys.push(key); wf(st.dpath(key), JSON.stringify({ key, msgId: `m${i}`, project: 'relative/path', state: 'delivered', createdAt: iso(), deliveredAt: iso() })); }
  const out = cli(BD, '--yes'); assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /deleted 0 record\(s\); 0 failed; 502 kept/, out.stdout.split('\n').slice(-6).join('\n'));
  const sorted = keys.slice().sort(); const out2 = cli(BD, '--after', sorted[99]);
  assert.match(out2.stdout, /scanned 402 of 502 record file\(s\) \(total counts every record; scanned counts only those after --after/, out2.stdout.split('\n').slice(-4).join('\n'));
});
await t('R31-3c: ENOENT on the BRIDGE\'s own lock directory is a FAILED prune (prune-gone --yes: failed:ENOENT; automatic prune: pruneInfo.failed), never unavailable', () => {
  const BD = freshBridge('3c');
  try {
    const { r } = mk(840, 100); const st = new BridgeStore(BD, { create: false });
    const bridgeLock = join(BD, 'state', 'locks', `d-${r.key}.lock`);
    const res = patch('mkdirSync', (real, self, a) => { if (/\.lock$/.test(String(a[0]))) { const e = err('ENOENT'); e.syscall = 'mkdir'; e.path = bridgeLock; throw e; } return real.apply(self, a); }, () => st.pruneGone({ yes: true }));
    assert.equal(res.failed.length, 1, JSON.stringify(res)); assert.equal(res.rows[0].action, 'failed:bridge_lock_dir_missing'); assert.equal(res.unavailable, 0); assert.ok(kept(r));
    const P = mkWorkerProject(); const r2 = ready(P, 841); oldRec(P, r2); const st2 = new BridgeStore(BD);
    patch('mkdirSync', (real, self, a) => { if (/d-[^/]*\.lock$/.test(String(a[0]))) { const e = err('ENOENT'); e.syscall = 'mkdir'; e.path = join(BD, 'state', 'locks', 'd-x.lock'); throw e; } return real.apply(self, a); }, () => st2.prune(7));
    assert.ok(st2.pruneInfo.failed.some((x) => /ENOENT/.test(x)), JSON.stringify(st2.pruneInfo)); assert.equal(st2.pruneInfo.unavailable, 0);
  } finally { restoreBridge(); }
});

console.log('== (4) strict option validation ==');
await t('R31-4: --after must be a delivery key; --after --yes, typos and bad numbers are exit 1 with a message', () => {
  const BD = freshBridge('4'); new BridgeStore(BD);
  const bad = [['--after', 'typo'], ['--after', '--yes'], ['--after'], ['--after', 'abc.json'], ['--older-than', 'abc'], ['--older-than', '-1'], ['--older-than', 'Infinity'], ['--limit', '0'], ['--limit', '1.5'], ['--limit'], ['--limit', '--yes'], ['--budget-sec', '0'], ['--budget-sec', 'x'], ['--budget-sec', '']];
  for (const a of bad) { const o = cli(BD, ...a); assert.equal(o.status, 1, `${a.join(' ')}: ${o.status} ${o.stdout}${o.stderr}`); assert.match(o.stderr + o.stdout, /--(after|older-than|limit|budget-sec) (takes|needs a value)/, a.join(' ')); }
  const good = cli(BD, '--after', `${'a'.repeat(64)}.${'b'.repeat(16)}.json`, '--older-than', '0', '--limit', '3', '--budget-sec', '1.5'); assert.equal(good.status, 0, good.stderr + good.stdout);
});

console.log('== (5) nits / docs / CI ==');
await t('R31-5: thread-runtime imports a2a-binding once; no misnamed pathPosix', () => {
  const rd = (p) => readFileSync(join(REPO, p), 'utf-8');
  assert.equal((rd('lib/a2a-thread-runtime.mjs').match(/from '\.\/a2a-binding\.mjs'/g) || []).length, 1); assert.doesNotMatch(rd('lib/a2a-bridge-lib.mjs'), /pathPosix/);
});
await t('R31-6: CHANGELOG / bridge doc / AGENTS describe round 31; the CI suite list runs this file', () => {
  const rd = (p) => readFileSync(join(REPO, p), 'utf-8');
  assert.match(rd('CHANGELOG.md'), /review round 31/); assert.match(rd('docs/a2a-bridge.md'), /continueArgs/); assert.match(rd('docs/a2a-bridge.md'), /bridge_lock_dir_missing/); assert.match(rd('AGENTS.md'), /round 31/);
  assert.ok(parseList(rd('test/suites.list')).some((x) => x.path === 'test/a2a-round31.test.mjs'), 'test/suites.list (the CI and emulation list) does not run this test');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
