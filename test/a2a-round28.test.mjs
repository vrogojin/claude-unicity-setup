// a2a-round28.test.mjs - review round 27 of PR #93: the automatic gone-project / missing-a2a-root dropping of delivery records is REMOVED (prune never deletes a
// record because its project is absent or unavailable); the explicit operator command `a2a-bridge.sh prune-gone` replaces it. Plus: lock reports keyed by the
// obstruction's incarnation, and a bounded strict lease renewal in the worker's guard. Hermetic.   node test/a2a-round28.test.mjs
// Regression check against an older lib: A2A_LIB_DIR=<extract of f24a697's lib/> node test/a2a-round28.test.mjs. Historical note: when this was verified,
// f24a697's monotonic prune seam was pointed at the fake wall clock; that shim was removed in round 29 (the seam no longer exists), so re-running against
// f24a697 today no longer reproduces that run exactly. Round 29 also made 'gone' require existing ancestors, so the gone-project scenarios here delete the
// PROJECT directory (not its parent).
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, cpSync, lstatSync, realpathSync, renameSync, chmodSync, statSync, rmdirSync } from 'node:fs';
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
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-r28-')));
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
const hex = (n) => createHash('sha256').update(`round28|${n}`).digest('hex');
const ME = process.pid; const PEER = 'a'.repeat(64); const SELF = 'c'.repeat(64); const OWNER = `sid-${ME}`;
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
let seq = 0; const iso = () => new Date().toISOString();
const wf = fs.writeFileSync.bind(fs);
const json = (f) => JSON.parse(readFileSync(f, 'utf-8'));
const H = 3600000; const D = 24 * H;
const atTime = (ms, fn) => { const real = Date.now; Date.now = () => ms; try { return fn(); } finally { Date.now = real; } };
const patch = (name, impl, fn) => { const real = fs[name]; fs[name] = function (...a) { return impl(real, this, a); }; syncBuiltinESMExports(); try { return fn(); } finally { fs[name] = real; syncBuiltinESMExports(); } };
const err = (code) => { const e = new Error(code); e.code = code; return e; };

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
  const id = queueMsg(P, n);
  const st = new BridgeStore();
  const put = st.ensureDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: 'cc', kind: 'a2a.message', prompt: 'peer text' });
  st.updateDelivery(put.rec.key, (r) => { r.state = 'delivered'; r.attempts = 1; r.owner = OWNER; r.sessionId = OWNER; r.deliveredAt = iso(); return r; });
  const af = answerFileOf(P.project, id); mkdirSync(dirname(af), { recursive: true, mode: 0o700 });
  return { id, st, key: put.rec.key, af, pf: promptFileOf(P.project, id) };
}
const inboxFile = (P, r) => join(P.project, '.claude', 'agent', 'a2a', 'inbox', `${r.id}.json`);
const setInbox = (P, r, state) => { const f = inboxFile(P, r); const j = json(f); j.state = state; wf(f, JSON.stringify(j)); };
// make the record terminal and `daysAgo` old; the inbox record closed ('ambiguous') unless told otherwise
const oldRec = (P, r, { inbox = 'ambiguous', daysAgo = 40, extra = {} } = {}) => {
  const o = new Date(Date.now() - daysAgo * D).toISOString();
  r.st.updateDelivery(r.key, (x) => { x.createdAt = o; x.deliveredAt = o; x.state = 'delivered'; Object.assign(x, extra); return x; });
  setInbox(P, r, inbox);
};
const kept = (r) => existsSync(r.st.dpath(r.key));
const rec = (r) => json(r.st.dpath(r.key));
// prune passes every `stepH` hours for `hours` hours from wall time w0 (as a running bridge would, with the monotonic clock following on older libs)
const passes = (st, w0, hours, stepH = 1) => { let n = 0; for (let h = 0; h <= hours; h += stepH) n += atTime(w0 + h * H, () => st.prune(7)); return n; };
const doctor = (project) => spawnSync(process.execPath, [join(LIB, 'a2a-doctor.mjs'), '--project', project, '--json'], { encoding: 'utf-8', env: process.env, timeout: 60000 });
const bridgeCli = (...args) => spawnSync(process.execPath, [join(LIB, 'a2a-bridge.mjs'), ...args], { encoding: 'utf-8', env: { ...process.env, A2A_BRIDGE_DIR: BR }, timeout: 60000 });
const bsf = join(BR, 'bridge-status.json');
const short = (r) => r.id.slice(0, 16);

// a fresh bridge dir per scenario keeps the listings exact
const freshBridge = (tag) => { const d = join(TMP, `bridge-${tag}`); mkdirSync(d, { recursive: true, mode: 0o700 }); process.env.A2A_BRIDGE_DIR = d; return d; };
const restoreBridge = () => { process.env.A2A_BRIDGE_DIR = BR; };
const own = (tag, fn) => async () => { freshBridge(tag); try { return await fn(); } finally { restoreBridge(); } };   // section 1: one bridge dir per test

console.log('== (1) prune never deletes a record because its project is absent or unavailable ==');
await t('R28-1a: deleted project: hourly passes for 30 h, then steps to +400 days and back: the record is kept, nothing is re-created, counted as absent', own('1a', () => {
  const P = mkWorkerProject(); const r = ready(P, 1); oldRec(P, r); rmSync(P.project, { recursive: true, force: true });
  const st = new BridgeStore(); const t0 = Date.now();
  let n = passes(st, t0, 30);
  for (const off of [8 * D, 400 * D, -2 * D, 400 * D + H]) n += atTime(t0 + off, () => st.prune(7));
  assert.equal(n, 0, `prune deleted something: ${JSON.stringify(st.pruneInfo)}`); assert.ok(kept(r), `the record of a deleted project was dropped: ${JSON.stringify(st.pruneInfo)}`);
  assert.equal(existsSync(P.project), false, 'the project tree was re-created');
  assert.equal(st.pruneInfo.absent, 1, `not counted as absent: ${JSON.stringify(st.pruneInfo)}`);
}));
await t('R28-1b: project present, .claude/agent/a2a positively ENOENT: passes every 2 h for 32 days: kept, the a2a root is not re-created', own('1b', () => {
  const P = mkWorkerProject(); const r = ready(P, 2); oldRec(P, r); const root = inboxRootFor(P.project); rmSync(root, { recursive: true, force: true });
  const st = new BridgeStore(); const t0 = Date.now();
  const n = passes(st, t0, 32 * 24, 2);
  assert.equal(n, 0); assert.ok(kept(r), `retired after 32 days: ${JSON.stringify(st.pruneInfo)}`); assert.equal(existsSync(root), false, 'prune re-created the a2a root');
}));
await t('R28-1c: a parent with mode 000 (EACCES): kept over 40 days of passes, the prompt untouched, counted as unavailable', own('1c', () => {
  if (IS_ROOT || process.platform === 'win32') { console.log('        (skipped: root / no permission bits)'); return; }
  const P = mkWorkerProject(); const r = ready(P, 3); oldRec(P, r); const st = new BridgeStore(); const t0 = Date.now(); let n = 0;
  chmodSync(P.base, 0o000);
  try { n = passes(st, t0, 40 * 24, 24); } finally { chmodSync(P.base, 0o700); }
  assert.equal(n, 0); assert.ok(kept(r), 'record of an EACCES project dropped'); assert.ok(existsSync(r.pf), 'the prompt was removed');
  assert.ok(st.pruneInfo.unavailable >= 1, JSON.stringify(st.pruneInfo));
}));
await t('R28-1d: EIO from lstat/stat of the project: kept, the prompt untouched', own('1d', () => {
  const P = mkWorkerProject(); const r = ready(P, 4); oldRec(P, r); const under = (p) => String(p) === P.project || String(p).startsWith(`${P.project}/`);
  const st = new BridgeStore(); const t0 = Date.now();
  const n = patch('lstatSync', (real, self, a) => { if (under(a[0])) throw err('EIO'); return real.apply(self, a); },
    () => patch('existsSync', (real, self, a) => (under(a[0]) ? false : real.apply(self, a)), () => patch('statSync', (real, self, a) => { if (under(a[0])) throw err('EIO'); return real.apply(self, a); }, () => passes(st, t0, 30 * 24, 24))));
  assert.equal(n, 0); assert.ok(kept(r), `record dropped under EIO: ${JSON.stringify(st.pruneInfo)}`); assert.ok(existsSync(r.pf), 'the prompt was removed');
}));
await t('R28-1e: persisted round-26/27 absence fields (goneFirstAt 30 days old, goneSeen 99, a2aMissingFirstAt) and an inbox never seen open: still kept', own('1e', () => {
  const P = mkWorkerProject(); const r = ready(P, 5);
  const old = new Date(Date.now() - 30 * D).toISOString(); const recent = new Date(Date.now() - 20 * 60000).toISOString();
  oldRec(P, r, { extra: { goneFirstAt: old, goneSeen: 99, goneLastAt: recent, a2aMissingFirstAt: old, a2aMissingSeen: 99, a2aMissingLastAt: recent } });
  rmSync(P.project, { recursive: true, force: true }); const st = new BridgeStore(); const t0 = Date.now();
  assert.equal(passes(st, t0, 26), 0); assert.ok(kept(r), `legacy absence fields dropped the record: ${JSON.stringify(st.pruneInfo)}`);
}));
await t('R28-1f: no per-visit rewrite: an absent project\'s record is written once (unavailableFirstAt), then left byte-for-byte unchanged by later passes', own('1f', () => {
  const P = mkWorkerProject(); const r = ready(P, 6); oldRec(P, r); rmSync(P.project, { recursive: true, force: true }); const st = new BridgeStore();
  st.prune(7); const a = statSync(r.st.dpath(r.key)); const body = readFileSync(r.st.dpath(r.key), 'utf-8');
  for (let i = 0; i < 5; i++) st.prune(7);
  const b = statSync(r.st.dpath(r.key));
  assert.equal(b.ino, a.ino, 'the record was rewritten (new inode) by a later pass'); assert.equal(readFileSync(r.st.dpath(r.key), 'utf-8'), body, 'the record content changed on a later pass');
}));
await t('R28-1g: a PRESENT project is still pruned by the TTL rules (record + canonical files go); unavailableFirstAt is cleared when the project comes back', own('1g', () => {
  const P = mkWorkerProject(); const r = ready(P, 7); oldRec(P, r); const away = `${P.base}.away`; renameSync(P.base, away); const st = new BridgeStore();
  st.prune(7); assert.ok(rec(r).unavailableFirstAt, 'first absence not stamped'); renameSync(away, P.base);
  setInbox(P, r, 'started'); st.prune(7); assert.ok(kept(r)); assert.equal(rec(r).unavailableFirstAt, undefined, 'unavailableFirstAt kept after the project came back');
  setInbox(P, r, 'ambiguous'); wf(r.af, '{}');
  assert.equal(st.prune(7), 1, `a present project's aged record was not pruned: ${JSON.stringify(st.pruneInfo)}`); assert.equal(kept(r), false); assert.equal(existsSync(r.pf), false); assert.equal(existsSync(r.af), false);
}));
await t('R28-1h: absent for >= 7 days: listed in pruneInfo.unavailableLong (ENOENT) and a2a-doctor shows bridge_prune_project_unavailable pointing at prune-gone', () => {
  const P = mkWorkerProject(); const r = ready(P, 8); oldRec(P, r); const P2 = mkWorkerProject(); rmSync(P.project, { recursive: true, force: true });
  const st = new BridgeStore(); const t0 = Date.now(); passes(st, t0, 8 * 24, 24);
  const line = (st.pruneInfo.unavailableLong || []).find((x) => x.startsWith(r.id.slice(0, 20)));
  assert.ok(line && /:ENOENT:\d+d$/.test(line), `not reported: ${JSON.stringify(st.pruneInfo)}`); assert.ok(kept(r));
  mkdirSync(inboxRootFor(P2.project), { recursive: true });
  wf(bsf, JSON.stringify({ pid: process.pid, ts: Math.floor(Date.now() / 1000), prune: { at: iso(), pruned: 0, failed: 0, persistErrors: 0, abandoned: 0, busy: 0, unavailableLong: [line] } }));
  try {
    const out = doctor(P2.project); const rep = JSON.parse(out.stdout); const d = rep.degraded.find((x) => x.code === 'bridge_prune_project_unavailable');
    assert.ok(d, `no degraded line: ${JSON.stringify(rep.degraded)}`); assert.match(d.fix, /prune-gone/, 'the doctor line does not point at prune-gone');
  } finally { rmSync(bsf, { force: true }); }
});

console.log('== (2) a2a-bridge.sh prune-gone: explicit, dry run by default, re-verified deletes ==');
await t('R28-2a: dry run lists gone + a2a-missing records (path, age, inbox state), not present or EACCES ones; deletes and creates nothing; exit 0', () => {
  const BD = freshBridge('2a');
  try {
    const G = mkWorkerProject(); const g = ready(G, 21); oldRec(G, g); rmSync(G.project, { recursive: true, force: true });
    const A = mkWorkerProject(); const a = ready(A, 22); oldRec(A, a, { inbox: 'started' }); a.st.prune(7);   // inboxOpenSeen observed while present
    assert.ok(rec(a).inboxOpenSeen, 'precondition: inboxOpenSeen'); rmSync(inboxRootFor(A.project), { recursive: true, force: true });
    const Pp = mkWorkerProject(); const p = ready(Pp, 23); oldRec(Pp, p);
    const before = [g, a, p].map((x) => readFileSync(x.st.dpath(x.key), 'utf-8'));
    const out = spawnSync(process.execPath, [join(LIB, 'a2a-bridge.mjs'), 'prune-gone'], { encoding: 'utf-8', env: { ...process.env, A2A_BRIDGE_DIR: BD }, timeout: 60000 });
    assert.equal(out.status, 0, out.stderr); const txt = out.stdout;
    assert.match(txt, new RegExp(`${short(g)}\\tgone\\tdelivered\\t40d\\t-\\twould_delete\\t${G.project.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`), txt);
    assert.match(txt, new RegExp(`${short(a)}\\ta2a_missing\\tdelivered\\t40d\\topen-seen\\tskip:inbox_open\\t`), txt);
    assert.doesNotMatch(txt, new RegExp(short(p)), 'a present project was listed');
    assert.match(txt, /dry run: 1 record\(s\) older than 30 day\(s\) would be deleted/, txt);
    [g, a, p].forEach((x, i) => assert.equal(readFileSync(x.st.dpath(x.key), 'utf-8'), before[i], 'the dry run changed a record'));
    assert.equal(existsSync(G.project), false, 'the dry run re-created a project'); assert.equal(existsSync(inboxRootFor(A.project)), false, 'the dry run re-created an a2a root');
    const js = JSON.parse(spawnSync(process.execPath, [join(LIB, 'a2a-bridge.mjs'), 'prune-gone', '--json'], { encoding: 'utf-8', env: { ...process.env, A2A_BRIDGE_DIR: BD }, timeout: 60000 }).stdout);
    assert.equal(js.dryRun, true); assert.equal(js.rows.length, 2); assert.equal(js.deleted, 0);
  } finally { restoreBridge(); }
});
await t('R28-2b: --yes deletes ONLY old, terminal, positively-absent records without inboxOpenSeen; --include-open then takes the open one; nothing re-created', () => {
  const BD = freshBridge('2b');
  try {
    const mk = (n, o) => { const P = mkWorkerProject(); const r = ready(P, n); oldRec(P, r, o); return { P, r }; };
    const openSeen = mk(34, { inbox: 'started' }); openSeen.r.st.prune(7); assert.ok(rec(openSeen.r).inboxOpenSeen, 'precondition');   // before the others exist (prune would TTL-prune them)
    const oldGone = mk(31, {}); const young = mk(32, { daysAgo: 5 }); const pending = mk(33, {}); const present = mk(35, {});
    pending.r.st.updateDelivery(pending.r.key, (x) => { x.state = 'pending'; return x; });
    for (const x of [oldGone, young, pending, openSeen]) rmSync(x.P.project, { recursive: true, force: true });
    const run = (...a) => spawnSync(process.execPath, [join(LIB, 'a2a-bridge.mjs'), 'prune-gone', ...a], { encoding: 'utf-8', env: { ...process.env, A2A_BRIDGE_DIR: BD }, timeout: 60000 });
    let out = run('--yes'); assert.equal(out.status, 0, out.stderr + out.stdout);
    assert.equal(kept(oldGone.r), false, `the old gone record was not deleted: ${out.stdout}`);
    assert.ok(kept(young.r), 'a record younger than 30 days was deleted'); assert.ok(kept(pending.r), 'a non-terminal record was deleted');
    assert.ok(kept(openSeen.r), 'a record whose inbox was seen open was deleted without --include-open'); assert.ok(kept(present.r), 'a present project\'s record was deleted');
    assert.match(out.stdout, /deleted 1 record\(s\); 0 failed/, out.stdout);
    out = run('--yes', '--include-open'); assert.equal(out.status, 0); assert.equal(kept(openSeen.r), false, '--include-open did not delete the open-seen record');
    out = run('--yes', '--older-than', '1'); assert.equal(kept(young.r), false, '--older-than 1 did not take the 5-day-old record');
    assert.ok(kept(pending.r), 'a non-terminal record was deleted'); assert.ok(kept(present.r));
    for (const x of [oldGone, young, pending, openSeen]) assert.equal(existsSync(x.P.project), false, 'prune-gone re-created a project');
    assert.equal(run('--older-than', 'abc').status, 1, 'a bad --older-than was accepted');
  } finally { restoreBridge(); }
});
await t('R28-2c: re-verification under d-<key>: a project that reappears, or a record replaced by a new incarnation, between listing and delete is NOT deleted', () => {
  freshBridge('2c');
  try {
    const P = mkWorkerProject(); const r = ready(P, 41); oldRec(P, r); const away = `${P.project}.away`; renameSync(P.project, away);
    const st = new BridgeStore(); const realLock = st.ib.withLock.bind(st.ib);
    st.ib.withLock = (name, fn, o) => { if (existsSync(away)) renameSync(away, P.project); return realLock(name, fn, o); };   // comes back right before the locked step
    const res = st.pruneGone({ yes: true });
    assert.ok(kept(r), 'deleted although the project came back'); assert.equal(res.deleted, 0); assert.match(res.rows[0].action, /^skip:now_present$/, JSON.stringify(res.rows));
    const P2 = mkWorkerProject(); const r2 = ready(P2, 42); oldRec(P2, r2); rmSync(P2.project, { recursive: true, force: true });
    const st2 = new BridgeStore(); const realLock2 = st2.ib.withLock.bind(st2.ib);
    st2.ib.withLock = (name, fn, o) => { st2.ib.withLock = realLock2; st2.updateDelivery(r2.key, (x) => { x.inc = 'f'.repeat(16); return x; }); return realLock2(name, fn, o); };
    const res2 = st2.pruneGone({ yes: true });
    assert.ok(kept(r2), 'a new incarnation was deleted by a stale listing'); assert.equal(res2.rows[0].action, 'skip:changed');
  } finally { restoreBridge(); }
});
await t('R28-2d: a delete that cannot take d-<key> fails (failed:busy) without touching the record; the CLI exits 2 when a delete fails', () => {
  const BD = freshBridge('2d');
  try {
    const P = mkWorkerProject(); const r = ready(P, 51); oldRec(P, r); rmSync(P.project, { recursive: true, force: true });
    const st = new BridgeStore();
    const res = st.ib.withLock(`d-${r.key}`, () => st.pruneGone({ yes: true, lockMs: 100 }));
    assert.ok(kept(r)); assert.equal(res.deleted, 0); assert.deepEqual(res.failed.map((x) => x.split(':').slice(1).join(':')), ['failed:busy']);
    if (!IS_ROOT && process.platform !== 'win32') {
      const locks = join(BD, 'state', 'locks'); mkdirSync(locks, { recursive: true }); chmodSync(locks, 0o500);
      let out; try { out = spawnSync(process.execPath, [join(LIB, 'a2a-bridge.mjs'), 'prune-gone', '--yes'], { encoding: 'utf-8', env: { ...process.env, A2A_BRIDGE_DIR: BD }, timeout: 60000 }); } finally { chmodSync(locks, 0o700); }
      assert.equal(out.status, 2, `exit ${out.status}: ${out.stdout} ${out.stderr}`); assert.ok(kept(r));
    }
  } finally { restoreBridge(); }
});

console.log('== (3) lock reports follow the obstruction\'s incarnation ==');
await t('R28-3a: a foreign lock dir released and replaced by ANOTHER directory (new inode) starts a new report: firstAt is not inherited; one report per path', async () => {
  if (typeof process.getuid !== 'function') { console.log('        (skipped: no uid concept)'); return; }
  const ib = new Inbox(join(TMP, `fl-${++seq}`)); const L = ib.dirs.locks; mkdirSync(L, { recursive: true }); const lp = join(L, 'probe.lock'); mkdirSync(lp, { mode: 0o700 });
  const prev = INB._setLockUidForTest(process.getuid() + 4242);
  try {
    try { ib.withLock('probe', () => {}, { timeoutMs: 50 }); } catch { /* blocked */ }
    const first = INB.lockLeftoverReports().find((x) => x.path === lp && x.code === 'foreign_owner'); assert.ok(first, 'no foreign report');
    await sleep(30);
    const repl = join(L, 'replacement'); mkdirSync(repl, { mode: 0o700 }); const oldIno = lstatSync(lp).ino; rmdirSync(lp); renameSync(repl, lp);
    assert.notEqual(lstatSync(lp).ino, oldIno, 'precondition: a new inode');
    try { ib.withLock('probe', () => {}, { timeoutMs: 50 }); } catch { /* blocked again */ }
    const reps = INB.lockLeftoverReports().filter((x) => x.path === lp && x.code === 'foreign_owner');
    assert.equal(reps.length, 1, `stale report of the old incarnation kept: ${JSON.stringify(reps)}`);
    assert.ok(Date.parse(reps[0].firstAt) > Date.parse(first.firstAt), `the replacement inherited the old firstAt: ${JSON.stringify({ first, now: reps[0] })}`);
  } finally { INB._setLockUidForTest(prev); }
});
await t('R28-3b: the report is cleared once the obstruction clears (the lock is acquired)', () => {
  if (typeof process.getuid !== 'function') { console.log('        (skipped: no uid concept)'); return; }
  const ib = new Inbox(join(TMP, `fl-${++seq}`)); const L = ib.dirs.locks; mkdirSync(L, { recursive: true }); const lp = join(L, 'probe.lock'); mkdirSync(lp, { mode: 0o700 });
  const prev = INB._setLockUidForTest(process.getuid() + 4242);
  try { try { ib.withLock('probe', () => {}, { timeoutMs: 50 }); } catch { /* blocked */ } } finally { INB._setLockUidForTest(prev); }
  assert.ok(INB.lockLeftoverReports().some((x) => x.path === lp && x.code === 'foreign_owner'), 'precondition: reported');
  rmdirSync(lp); ib.withLock('probe', () => {});
  assert.equal(INB.lockLeftoverReports().some((x) => x.path === lp && x.code === 'foreign_owner'), false, 'the report outlived the obstruction');
});

console.log('== (4) a lease-renew timeout makes the guard refuse at once (bounded), never "true with a stale stamp" ==');
await t('R28-4a: renewLease always times out: guard() refuses with reason lease_renew_timeout, lastRenewMono is not refreshed, the worker keeps running', async () => {
  const P = mkWorkerProject({ harnessCfg: { leaseTtlSec: 30 } });
  const lc = loadWakeConfig(P.project); assert.ok(lc.ok, `config: ${lc.errors}`);
  const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} }); await w.start(); clearInterval(w.leaseTimer);
  try {
    const stamp = w.lastRenewMono; let calls = 0; w.ib.renewLease = () => { calls++; throw new Error('lock timeout: lease-a2a-test'); };
    assert.equal(w.renewNow({ strict: true }), false, 'a strict renew that timed out returned true');
    assert.equal(w.lastRenewMono, stamp, 'the renewal stamp was refreshed by a failed renew'); assert.equal(w.stopped, false, 'a lock timeout stopped the worker');
    assert.equal(w.renewNow(), true, 'the lenient renew (timers, other callers) changed its answer');
    assert.equal(w.renewRefusal, 'lease_renew_timeout'); assert.ok(calls >= 2);
  } finally { w.stop(); }
});
await t('R28-4b: the session adapter with an always-refusing renewal backs off at once: held with the reason, <= 1 ensureDelivery, nothing published, bounded guard calls', async () => {
  const P = mkWorkerProject(); const id = queueMsg(P, 61); const calls = [];
  const ad = new SA.SessionAdapter({ deliveryTimeoutSec: 1, answerTimeoutSec: 1 }, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: inboxRootFor(P.project), lib: LIB });
  let outN = 0; let ens = 0; const realEns = ad.store.ensureDelivery.bind(ad.store); ad.store.ensureDelivery = (o) => { ens++; return realEns(o); };
  // first out-of-lock check passes (fresh renewal), then the renewal times out: in-lock refuses (renewal due), out-of-lock refuses with the reason
  const g = (o) => { g.reason = null; if (o && o.inLock) { calls.push('in'); return 'guard refused: lease renewal due'; } calls.push('out'); if (++outN === 1) return true; g.reason = 'lease_renew_timeout'; return false; };
  const t0 = Date.now(); const res = await ad.runTurn({ prompt: 'p', msgId: id, timeoutMs: 3000, meta: { peer: 'cc', kind: 'a2a.message' }, guard: g }); ad.close?.();
  assert.equal(res.status, 'held', JSON.stringify(res)); assert.match(String(res.error), /lease_renew_timeout/, `no clear reason: ${res.error}`);
  assert.ok(ens <= 1, `ensureDelivery retried ${ens} times`); assert.ok(calls.length <= 4, `unbounded guard calls: ${calls}`); assert.ok(Date.now() - t0 < 2000, 'not immediate');
  const st = new BridgeStore(); assert.equal(st.getDelivery(st.keyFor(id, P.selfHex)), null, 'a delivery was published although the guard refused');
});
await t('R28-4c: a real worker whose lease renewals always time out: drain returns promptly, the message is rolled back to queued (not dispatched), no delivery record', async () => {
  const P = mkWorkerProject({ harnessCfg: { leaseTtlSec: 30, bridge: { answerTimeoutSec: 2, deliveryTimeoutSec: 1 } } }); const id = queueMsg(P, 62);
  const lc = loadWakeConfig(P.project); const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} }); await w.start(); clearInterval(w.leaseTimer);
  w.adapter.ready = async () => ({ ok: true });
  let calls = 0; w.ib.renewLease = () => { calls++; throw new Error('lock timeout: lease-a2a-test'); };
  const t0 = Date.now(); try { await w.drain(); } finally { w.stop(); }
  assert.ok(Date.now() - t0 < 10000, 'drain did not return promptly'); assert.ok(calls < 20, `renewals attempted ${calls} times`);
  const r = P.ib.get(id); assert.equal(r.state, 'queued', `state ${r.state}: ${JSON.stringify(r.reason || r.lastError)}`);
  const st = new BridgeStore(); assert.equal(st.getDelivery(st.keyFor(id, P.selfHex)), null, 'a delivery was published although the lease could not be renewed');
});

console.log('== (5) docs + CI ==');
await t('R28-5: docs describe prune-gone and no automatic dropping; the round-27 test header no longer overclaims; the CI suite list runs this file', () => {
  const rd = (p) => readFileSync(join(REPO, p), 'utf-8');
  for (const f of ['docs/a2a-bridge.md', 'docs/TECH-DEBT.md', 'docs/a2a-identity-model.md', 'CHANGELOG.md', 'AGENTS.md', 'claude_conf/hooks/a2a-bridge.sh']) assert.match(rd(f), /prune-gone/, `${f} does not mention prune-gone`);
  assert.doesNotMatch(rd('docs/TECH-DEBT.md'), /dropped_a2a_root_missing|30-day grace/, 'TECH-DEBT still describes the automatic retirement');
  assert.doesNotMatch(rd('test/a2a-round27.test.mjs'), /every behavioural test fails on 034a7b7/, 'round-27 header still overclaims');
  assert.match(rd('docs/a2a-identity-model.md'), /superseded in review round 27/, 'the round-24 item-4 superseded note is missing');
  assert.ok(parseList(rd('test/suites.list')).some((x) => x.path === 'test/a2a-round28.test.mjs'), 'test/suites.list (the CI and emulation list) does not run this test');
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
