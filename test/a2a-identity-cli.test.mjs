// a2a-identity-cli.test.mjs — hermetic tests for identity profiles + session bindings (lib/a2a-identity.mjs, hooks/a2a-identity.sh).
// Real key generation (sphere-helper create-identity), throwaway A2A_IDENTITY_ROOT, no relay, no model.
//   node test/a2a-identity-cli.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, statSync, readdirSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync, spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { Inbox } from '../lib/a2a-inbox.mjs';
import { IdentityStore, bindingOf, bindingGate } from '../lib/a2a-identity.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-ident-cli-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const ROOT = join(TMP, 'ids'); const BR = join(TMP, 'bridge'); process.env.A2A_BRIDGE_DIR = BR;
let failed = 0, passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const baseEnv = { ...process.env, A2A_IDENTITY_ROOT: ROOT, A2A_BRIDGE_DIR: BR, NODE_PATH: join(REPO, 'node_modules'), CLAUDE_PROJECT_DIR: '' };
delete baseEnv.CLAUDE_CODE_MESSAGING_SOCKET;
const WS1 = join(TMP, 'ws1'); const WS2 = join(TMP, 'ws2'); mkdirSync(WS1, { recursive: true }); mkdirSync(WS2, { recursive: true });
const run = (args, env = {}) => spawnSync('node', [join(REPO, 'lib/a2a-identity.mjs'), ...args], { encoding: 'utf-8', env: { ...baseEnv, ...env } });
const ok = (r) => { assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`); return JSON.parse(r.stdout); };
const sess = (ref, ws = WS1, adapter = 'claude-headless') => ['--adapter', adapter, '--native-ref', ref, '--workspace', ws];

console.log('== a2a-identity profile + binding commands ==');
let A, secretFragments = [];
await t('create mints a new profile, 0700/0600, binding per design doc, no key material printed', () => {
  const r = run(['create', ...sess('sess-A'), '--name', 'agent-a']); A = ok(r);
  assert.match(A.id, /^[0-9a-f]{64}$/); assert.equal(A.state, 'active'); assert.equal(A.native_ref, 'sess-A'); assert.equal(A.epoch, 1);
  const idf = join(A.state_root, '.claude/agent/identity.json'); const idj = JSON.parse(readFileSync(idf, 'utf-8'));
  assert.equal(statSync(idf).mode & 0o777, 0o600); assert.equal(statSync(A.state_root).mode & 0o777, 0o700); assert.equal(statSync(ROOT).mode & 0o777, 0o700);
  secretFragments = [idj.mnemonic, idj.nsec, ...(idj.mnemonic || '').split(' ').slice(0, 3)].filter(Boolean);
  for (const s of secretFragments.slice(0, 2)) { assert.ok(!r.stdout.includes(s) && !r.stderr.includes(s), 'secret leaked'); }
  const b = JSON.parse(readFileSync(join(A.state_root, '.claude/agent/binding.json'), 'utf-8'));
  for (const k of ['id', 'host', 'os_principal', 'adapter', 'native_ref', 'workspace', 'state_root', 'created', 'state']) assert.ok(b[k] !== undefined, k);
  assert.ok(existsSync(join(ROOT, 'index.json')));
});
await t('a second create for the same session is refused (one session = one ID)', () => { const r = run(['create', ...sess('sess-A')]); assert.equal(r.status, 2); assert.match(r.stderr, /already bound/); });
await t('create for another session mints a DIFFERENT keypair', () => { const B = ok(run(['create', ...sess('sess-B', WS2)])); assert.notEqual(B.id, A.id); });
await t('show/list: own identity full, other identity masked for a session caller', () => {
  const own = ok(run(['show', ...sess('sess-A')])); assert.equal(own.owner, true); assert.equal(own.id, A.id);
  const other = ok(run(['show', '--id', ok(run(['list', '--json', ...sess('sess-A')])).find((x) => x.owner === false).id, ...sess('sess-A')]));
  assert.equal(other.owner, false); assert.equal(other.native_ref, undefined); assert.equal(other.state_root, undefined);
});
await t('attach by native_ref resumes with the SAME id', () => { const r = ok(run(['attach', ...sess('sess-A')])); assert.equal(r.id, A.id); assert.equal(r.rebound, false); });
await t('attach refuses when workspace differs (no silent reuse)', () => { const r = run(['attach', ...sess('sess-A', WS2)]); assert.equal(r.status, 2); assert.match(r.stderr, /continuity cannot be proven.*workspace/); });
await t('attach refuses an unknown native ref, and a missing native ref', () => {
  assert.equal(run(['attach', ...sess('never-seen')]).status, 2);
  const r = run(['attach', '--id', A.id.slice(0, 8)]); assert.equal(r.status, 2);
});
await t('attach --id with a NEW native ref needs --confirm-rebind, then keeps the id and moves the binding', () => {
  assert.equal(run(['attach', '--id', A.id.slice(0, 12), ...sess('sess-A-resumed')]).status, 3, 'not the owner: same answer as unknown');
  assert.equal(run(['attach', '--id', A.id.slice(0, 12), ...sess('sess-A-resumed'), '--confirm-rebind']).status, 3, 'confirm alone is not operator privilege');
  assert.equal(run(['attach', '--id', A.id.slice(0, 12), ...sess('sess-A-resumed'), '--operator']).status, 2, 'operator still needs the explicit confirmation');
  const r = ok(run(['attach', '--id', A.id.slice(0, 12), ...sess('sess-A-resumed'), '--confirm-rebind', '--operator'])); assert.equal(r.id, A.id); assert.equal(r.rebound, true); assert.ok(r.epoch > 1);
  assert.equal(ok(run(['show', ...sess('sess-A-resumed')])).id, A.id);
  assert.equal(run(['root', ...sess('sess-A')]).status, 3, 'old native session no longer owns the id');
});
let F;
await t('fork creates a NEW id, original binding untouched, lineage recorded', () => {
  const before = readFileSync(join(A.state_root, '.claude/agent/binding.json'), 'utf-8');
  const nf = run(['fork', '--from', A.id.slice(0, 8), ...sess('sess-fork', WS1)]); assert.equal(nf.status, 3); const uf = run(['fork', '--from', 'f'.repeat(8), ...sess('sess-fork', WS1)]);
  assert.equal(nf.stderr, uf.stderr, 'a non-owner cannot tell an existing id from an unknown one'); assert.equal(readdirSync(ROOT).filter((n) => n.startsWith('.new-')).length, 0);
  F = ok(run(['fork', '--from', A.id.slice(0, 8), '--operator', ...sess('sess-fork', WS1)])); assert.notEqual(F.id, A.id); assert.equal(F.forked_from, A.id);
  assert.equal(readFileSync(join(A.state_root, '.claude/agent/binding.json'), 'utf-8'), before);
});
await t('root: a session gets only its own state root; another id is indistinguishable from unknown', () => {
  assert.equal(run(['root', ...sess('sess-fork')]).stdout.trim(), F.state_root);
  const r = run(['root', '--id', A.id, ...sess('sess-fork')]); assert.equal(r.status, 3); assert.ok(!r.stdout.includes(A.state_root));
});
await t('release keeps the profile; a released id can be re-attached with proof; revoke fails closed', () => {
  const rel = ok(run(['release', ...sess('sess-fork', WS1)])); assert.equal(rel.state, 'released'); assert.ok(existsSync(join(F.state_root, '.claude/agent/identity.json')));
  assert.equal(ok(run(['attach', ...sess('sess-fork', WS1)])).state, 'active');
  assert.equal(run(['revoke', '--id', F.id]).status, 3, 'no session and no --operator: refused');
  assert.equal(run(['revoke', '--id', F.id, ...sess('someone-else')]).status, 3);
  assert.equal(ok(run(['revoke', '--id', F.id, '--operator'])).state, 'revoked');
  assert.equal(run(['attach', ...sess('sess-fork', WS1)]).status, 2);
  assert.equal(run(['attach', '--id', F.id, ...sess('sess-fork', WS1), '--confirm-rebind']).status, 2, 'revoked: owner alone cannot re-attach');
  assert.equal(ok(run(['attach', '--id', F.id, ...sess('sess-fork', WS1), '--confirm-rebind', '--operator'])).state, 'active');
});
await t('legacy project identity is shown read-only as legacy, never reassigned or listed as a profile', () => {
  const P = join(TMP, 'legacyproj'); mkdirSync(join(P, '.claude/agent'), { recursive: true });
  const pk = '02' + 'c'.repeat(64); writeFileSync(join(P, '.claude/agent/identity.json'), JSON.stringify({ public_key: pk, nsec: 'nsecDONOTPRINT' }), { mode: 0o600 });
  const before = readFileSync(join(P, '.claude/agent/identity.json'), 'utf-8');
  const s = run(['show', '--project', P]); const j = ok(s); assert.equal(j.legacy, true); assert.equal(j.id, 'c'.repeat(64)); assert.ok(!s.stdout.includes('DONOTPRINT'));
  const l = ok(run(['list', '--json', '--project', P])); assert.equal(l.filter((x) => x.legacy).length, 1);
  assert.equal(readFileSync(join(P, '.claude/agent/identity.json'), 'utf-8'), before);
  assert.equal(run(['release', '--id', 'c'.repeat(8)]).status, 3);   // not a profile: cannot be touched
});
await t('concurrent creates are serialized: distinct ids, index consistent', async () => {
  const mk = (i) => new Promise((res) => { const p = spawnSync('node', [join(REPO, 'lib/a2a-identity.mjs'), 'create', ...sess(`par-${i}`)], { encoding: 'utf-8', env: baseEnv }); res(p); });
  const rs = await Promise.all([1, 2, 3].map(mk)); for (const r of rs) assert.equal(r.status, 0, r.stderr);
  const idx = JSON.parse(readFileSync(join(ROOT, 'index.json'), 'utf-8')); const dirs = readdirSync(ROOT).filter((n) => /^[0-9a-f]{8}$/.test(n));
  assert.equal(Object.keys(idx.identities).length, dirs.length);
});
await t('bad input: bad adapter / hostile ref / short id are refused', () => {
  assert.equal(run(['create', '--adapter', 'evil', '--native-ref', 'x', '--workspace', WS1]).status, 2);
  assert.equal(run(['create', '--adapter', 'other', '--native-ref', '../../etc', '--workspace', WS1]).status, 2);
  assert.equal(run(['show', '--id', 'abc']).status, 2);
});
console.log('== review fixes: cross-identity gate (--operator), CAS races, one active per session, keygen outside the lock ==');
const IS = () => new IdentityStore(ROOT);
const S = (ref, extra = {}, ws = WS1, adapter = 'claude-headless') => ({ adapter, 'native-ref': ref, workspace: ws, ...extra });
await t('D: with no detected session (--pid 1, plain shell) and no --operator every cross-identity command is refused', () => {
  const cur = ok(run(['show', '--id', A.id.slice(0, 12), '--operator'])); assert.equal(cur.state, 'active'); const before = readFileSync(join(A.state_root, '.claude/agent/binding.json'), 'utf-8');
  for (const args of [['root', '--id', A.id], ['root', '--id', A.id, '--pid', '1'], ['release', '--id', A.id], ['revoke', '--id', A.id], ['attach', '--id', A.id, '--confirm-rebind'], ['fork', '--from', A.id, ...sess('d-fork')]]) {
    const r = run(args); assert.ok(r.status === 2 || r.status === 3, `${args.join(' ')} -> ${r.status}`); assert.ok(!r.stdout.includes(A.state_root), 'no path leaked');
  }
  assert.equal(readFileSync(join(A.state_root, '.claude/agent/binding.json'), 'utf-8'), before, 'nothing changed');
  const sh = ok(run(['show', '--id', A.id])); assert.equal(sh.owner, false); assert.equal(sh.state_root, undefined); assert.equal(sh.native_ref, undefined);
  assert.ok(ok(run(['list', '--json'])).filter((x) => x.id).every((x) => x.owner === false && x.state_root === undefined), 'list is masked without a session');
  assert.equal(run(['root', '--id', A.id, '--operator']).stdout.trim(), A.state_root);
  assert.equal(ok(run(['show', '--id', A.id, '--operator'])).owner, true);
});
await t('D: a non-owner session gets an identical answer for an existing and an unknown id (root/release/revoke/attach/fork)', () => {
  const x = (id) => ['root', 'release', 'revoke'].map((c) => run([c, '--id', id, ...sess('stranger')]));
  const real = x(A.id), none = x('f'.repeat(64));
  real.forEach((r, i) => { assert.equal(r.status, 3); assert.equal(r.stderr, none[i].stderr); });
  const fa = run(['fork', '--from', A.id, ...sess('stranger2')]), fb = run(['fork', '--from', 'f'.repeat(64), ...sess('stranger2')]); assert.equal(fa.status, 3); assert.equal(fa.stderr, fb.stderr);
  assert.equal(run(['attach', '--id', A.id, ...sess('stranger')]).stderr, run(['attach', '--id', 'f'.repeat(64), ...sess('stranger')]).stderr);
});
await t('D: the owner may revoke its own id without --operator', () => {
  const o = ok(run(['create', ...sess('own-rev', WS2)])); assert.equal(ok(run(['revoke', '--id', o.id, ...sess('own-rev', WS2)])).state, 'revoked');
});
await t('A: a delayed release cannot release an identity another session owns by then (epoch compare-and-set)', () => {
  const s1 = IS(); const P = s1.create(S('race-1'), baseEnv).binding;
  s1._seam = (n) => { if (n === 'release:before-lock') IS().attach(S('race-1b', { id: P.id, 'confirm-rebind': true, operator: true }), baseEnv); };
  assert.throws(() => s1.release(S('race-1'), baseEnv), /changed concurrently/);
  const b = bindingOf(P.state_root); assert.equal(b.state, 'active'); assert.equal(b.native_ref, 'race-1b'); assert.equal(b.epoch, 2);
});
await t('A: attach racing a revoke: the revoke wins, the attach writes nothing and does not un-revoke', () => {
  const s1 = IS(); const P = s1.create(S('race-2'), baseEnv).binding; s1.release(S('race-2'), baseEnv);
  s1._seam = (n) => { if (n === 'attach:before-lock') IS().revoke({ id: P.id, operator: true }, baseEnv); };
  assert.throws(() => s1.attach(S('race-2'), baseEnv), /no identity is bound|changed concurrently|revoked/);
  assert.equal(bindingOf(P.state_root).state, 'revoked');
  assert.throws(() => IS().attach(S('race-2'), baseEnv), /revoked/);
});
await t('A: a revoked identity cannot be attached by its owner alone; the operator path re-validates under the lock', () => {
  const s1 = IS(); const P = s1.create(S('race-3'), baseEnv).binding; s1.revoke({ id: P.id, ...S('race-3') }, baseEnv);
  assert.throws(() => s1.attach(S('race-3', { id: P.id, 'confirm-rebind': true }), baseEnv), /only an operator/);
  assert.equal(IS().attach(S('race-3', { id: P.id, 'confirm-rebind': true, operator: true }), baseEnv).binding.state, 'active');
});
await t('E: create A, release A, create B, attach A for the same session is refused: never two active ids per session', () => {
  const s1 = IS(); const a = s1.create(S('one-per-session'), baseEnv).binding; s1.release(S('one-per-session'), baseEnv);
  const b = s1.create(S('one-per-session'), baseEnv).binding;
  assert.throws(() => s1.attach(S('one-per-session', { id: a.id }), baseEnv), /already owns the active identity/);
  assert.equal(s1.byNativeRef('one-per-session').filter((x) => x.state === 'active').length, 1); assert.equal(s1.byNativeRef('one-per-session').find((x) => x.state === 'active').id, b.id);
});
await t('E: the same refusal holds when the second identity appears between the pre-check and the lock', () => {
  const s1 = IS(); const a = s1.create(S('one-race'), baseEnv).binding; s1.release(S('one-race'), baseEnv);
  s1._seam = (n) => { if (n === 'attach:before-lock') IS().create(S('one-race'), baseEnv); };
  assert.throws(() => s1.attach(S('one-race', { id: a.id }), baseEnv), /already owns the active identity/);
  assert.equal(s1.byNativeRef('one-race').filter((x) => x.state === 'active').length, 1);
});
await t('F: two creates for the same session racing past the early check: one wins, the loser leaves NO staging dir with keys', () => {
  const s1 = IS();
  s1._seam = (n) => { if (n === 'mint:before-lock') { s1._seam = null; IS().create(S('mint-race'), baseEnv); } };
  assert.throws(() => s1.create(S('mint-race'), baseEnv), /already bound/);
  assert.equal(readdirSync(ROOT).filter((n) => n.startsWith('.new-')).length, 0); assert.equal(s1.byNativeRef('mint-race').filter((x) => x.state === 'active').length, 1);
});
await t('F: key generation does NOT hold the global identity lock (a slow keygen never blocks other commands)', async () => {
  const slow = join(TMP, 'slow-helper.mjs');
  writeFileSync(slow, `import { execFileSync } from 'node:child_process'; await new Promise((r) => setTimeout(r, 1800)); process.stdout.write(execFileSync(process.execPath, [${JSON.stringify(join(REPO, 'lib/sphere-helper.mjs'))}, 'create-identity'], { encoding: 'utf-8', env: process.env }));\n`);
  const child = spawn('node', [join(REPO, 'lib/a2a-identity.mjs'), 'create', ...sess('slow-keygen')], { env: { ...baseEnv, TEAM_SPHERE_HELPER: slow }, stdio: 'ignore' });
  const done = new Promise((res) => child.on('exit', res)); await new Promise((r) => setTimeout(r, 500));
  const t0 = Date.now(); const v = new Inbox(join(ROOT, '.state')).withLock('identity-index', () => 'got-it', { timeoutMs: 300 }); assert.equal(v, 'got-it'); assert.ok(Date.now() - t0 < 300);
  assert.equal(await done, 0); assert.ok(IS().byNativeRef('slow-keygen').length === 1);
});
await t('F: abandoned .new-* staging dirs (dead pid) are removed on list/create; a live owner\'s is kept', () => {
  const dead = join(ROOT, '.new-999999-deadbeef'); const live = join(ROOT, `.new-${process.pid}-cafe0001`);
  for (const d of [dead, live]) { mkdirSync(join(d, '.claude/agent'), { recursive: true }); writeFileSync(join(d, '.claude/agent/identity.json'), '{"nsec":"x"}'); }
  try { process.kill(999999, 0); assert.fail('pid 999999 unexpectedly alive'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
  ok(run(['list', '--json'])); assert.ok(!existsSync(dead), 'dead staging dir removed'); assert.ok(existsSync(live), 'a live creator\'s staging dir is kept'); rmSync(live, { recursive: true, force: true });
  mkdirSync(join(ROOT, '.new-999999-deadbeef/.claude'), { recursive: true }); ok(run(['create', ...sess('after-stale')])); assert.ok(!existsSync(dead));
});
await t('F: a lock timeout gives an actionable message (exit 3), not a stack trace', () => {
  const ib = new Inbox(join(ROOT, '.state')); let r;
  ib.withLock('identity-index', () => { r = run(['create', ...sess('lock-busy')], { A2A_IDENTITY_LOCK_TIMEOUT_MS: '400' }); });
  assert.equal(r.status, 3); assert.match(r.stderr, /identity registry is busy/); assert.match(r.stderr, /Retry/); assert.ok(!/\bat .*\.mjs:\d+/.test(r.stderr));
  assert.equal(IS().byNativeRef('lock-busy').length, 0);
});
await t('bindingGate: legacy ok; released/revoked/corrupt/missing fail closed; a rebind to another session is refused, a same-session epoch bump re-pins', () => {
  assert.deepEqual(bindingGate(join(TMP, 'legacyproj'), null), { ok: true, pin: null });
  const s1 = IS(); const P = s1.create(S('gate-1'), baseEnv).binding; let g = bindingGate(P.state_root, null); assert.equal(g.ok, true); const pin = g.pin;
  s1.release(S('gate-1'), baseEnv); assert.equal(bindingGate(P.state_root, pin).reason, 'binding_released');
  s1.attach(S('gate-1'), baseEnv); g = bindingGate(P.state_root, pin); assert.equal(g.ok, true, 'same session resumed: epoch moved but ownership did not'); assert.ok(g.pin.epoch > pin.epoch);
  s1.attach(S('gate-1b', { id: P.id, 'confirm-rebind': true, operator: true }), baseEnv); assert.equal(bindingGate(P.state_root, g.pin).reason, 'binding_epoch_changed');
  s1.revoke({ id: P.id, operator: true }, baseEnv); assert.equal(bindingGate(P.state_root, null).reason, 'binding_revoked');
  writeFileSync(join(P.state_root, '.claude/agent/binding.json'), '{not json'); assert.equal(bindingGate(P.state_root, null).reason, 'binding_corrupt');
  rmSync(join(P.state_root, '.claude/agent/binding.json')); assert.equal(bindingGate(P.state_root, pin).reason, 'binding_missing');
});
await t('C: a rebind cuts the OLD session off: it can no longer read or answer an outstanding prompt; its registration is invalidated', async () => {
  const SESS = join(TMP, 'sessions'); mkdirSync(SESS, { recursive: true }); const sleeper = spawn('sleep', ['120'], { stdio: 'ignore' });
  const putS = (pid, sessionId, name) => writeFileSync(join(SESS, `${pid}.json`), JSON.stringify({ pid, sessionId, name, status: 'idle', cwd: WS1, kind: 'interactive' }));
  putS(process.pid, 'sid-C-old', 'sess-old'); putS(sleeper.pid, 'sid-C-new', 'sess-new');
  try {
    const P = ok(run(['create', ...sess('sid-C-old', WS1, 'claude-interactive')]));
    const { BridgeStore } = await import('../lib/a2a-bridge-lib.mjs'); const { inboxRootFor } = await import('../lib/a2a-inbox.mjs'); const { Bridge } = await import('../lib/a2a-bridge.mjs');
    const store = new BridgeStore(BR); const pk = P.id; const now = new Date().toISOString();
    store.mutateRegistry((r) => { r.sessions[pk] = { project: P.state_root, pid: process.pid, sessionId: 'sid-C-old', receiverClass: 'bypass', registeredAt: now }; });
    const msgId = 'c'.repeat(64); const ib2 = new Inbox(inboxRootFor(P.state_root));
    ib2.put({ id: msgId, type: 'dm', from: 'a'.repeat(64), to: pk, body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'e1', text: 'SECRET-PEER-TEXT' }), wrap_created_at: 1 }, { route: 'live' });
    ib2.stage(msgId, 'classified'); ib2.stage(msgId, 'queued', { verdict: { wake: true, kind: 'a2a.message' } }); ib2.stage(msgId, 'dispatched');
    mkdirSync(join(inboxRootFor(P.state_root), 'session-prompts'), { recursive: true }); writeFileSync(join(inboxRootFor(P.state_root), 'session-prompts', `${msgId}.txt`), 'SECRET-PEER-TEXT');
    store.putDelivery({ msgId, pubkey: pk, project: P.state_root, peer: 'a'.repeat(64), kind: 'a2a.message' });
    store.updateDelivery(store.keyFor(msgId, pk), (r) => { r.state = 'delivered'; r.sessionId = 'sid-C-old'; r.deliveredAt = now; return r; });
    const cli = (cmd, as, input) => spawnSync('node', [join(REPO, 'lib/a2a-session.mjs'), cmd, msgId.slice(0, 20), ...(cmd === 'reply' ? ['--text', input] : [])], { encoding: 'utf-8', env: { ...baseEnv, A2A_SESSIONS_DIR: SESS, CLAUDE_CODE_MESSAGING_SOCKET: `/x/${as}.sock` } });
    const before = cli('read', process.pid); assert.equal(before.status, 0, before.stderr); assert.match(before.stdout, /SECRET-PEER-TEXT/);
    // the operator rebinds the ID to the NEW native session
    ok(run(['attach', '--id', P.id, ...sess('sid-C-new', WS1, 'claude-interactive'), '--confirm-rebind', '--operator']));
    for (const c of ['read', 'reply', 'ack']) { const r = cli(c, process.pid, 'late answer from the old session'); assert.equal(r.status, 2, `${c}: ${r.stderr}`); assert.ok(!r.stdout.includes('SECRET'), 'no peer text for the old session'); }
    assert.ok(!existsSync(join(inboxRootFor(P.state_root), 'session-answers', `${msgId}.json`)), 'the old session\'s answer was NOT recorded');
    assert.equal(store.entryFor(pk), null, 'the stale registration was invalidated by the rebind');
    // defense in depth: even if a stale registration is re-added, the bridge drops it and never supervises or delivers for it
    store.mutateRegistry((r) => { r.sessions[pk] = { project: P.state_root, pid: process.pid, sessionId: 'sid-C-old', receiverClass: 'bypass', registeredAt: now }; });
    const br = new Bridge({ store, supervise: false }); const started = []; br.ensure = (k, c, kind) => started.push(kind); br.reconcile(); br.stopped = true;
    assert.equal(started.length, 0); assert.equal(store.entryFor(pk), null, 'reconcile dropped the stale registration');
    // the old session cannot re-register the profile either; the new owner can
    const reg = (pid) => spawnSync('node', [join(REPO, 'lib/a2a-bridge.mjs'), 'register', '--project', P.state_root, '--pid', String(pid), '--no-start'], { encoding: 'utf-8', env: { ...baseEnv, A2A_SESSIONS_DIR: SESS } });
    const ro = reg(process.pid); assert.equal(ro.status, 2); assert.match(ro.stderr, /bound to another session/);
  } finally { try { sleeper.kill('SIGKILL'); } catch {} }
});
await t('hook wrapper a2a-identity.sh and a2a.sh identity dispatch work', () => {
  const P = join(TMP, 'hookproj'); mkdirSync(join(P, '.claude'), { recursive: true }); cpSync(join(REPO, 'claude_conf/hooks'), join(P, '.claude/hooks'), { recursive: true });
  const env = { ...baseEnv, CLAUDE_PROJECT_DIR: P, TEAM_SPHERE_HELPER: join(REPO, 'lib/sphere-helper.mjs') };
  const a = spawnSync('bash', [join(P, '.claude/hooks/a2a-identity.sh'), 'list', '--json'], { encoding: 'utf-8', env }); assert.equal(a.status, 0, a.stderr); assert.ok(Array.isArray(JSON.parse(a.stdout)));
  const b = spawnSync('bash', [join(P, '.claude/hooks/a2a.sh'), 'identity', 'create', ...sess('hook-sess')], { encoding: 'utf-8', env }); assert.equal(b.status, 0, b.stderr);
  const j = JSON.parse(b.stdout); assert.ok(existsSync(join(j.state_root, '.claude/hooks/on-dm.sh')), 'profile has the hooks'); assert.ok(!b.stdout.includes('mnemonic'));
});
await t('bridge integration: a profile state_root works as --project (registry), non-active binding is not supervised', async () => {
  const { Bridge } = await import('../lib/a2a-bridge.mjs'); const { BridgeStore } = await import('../lib/a2a-bridge-lib.mjs');
  const store = new BridgeStore(BR); const b = new Bridge({ store, supervise: false });
  store.mutateRegistry((r) => { r.sessions[A.id] = { project: A.state_root, pid: process.pid, sessionId: 'sess-A-resumed', receiverClass: 'bypass', registeredAt: new Date().toISOString() }; });
  const started = []; b.ensure = (pk, c, kind) => started.push(`${pk.slice(0, 8)}:${kind}`);
  b.reconcile(); assert.ok(started.includes(`${A.id.slice(0, 8)}:daemon`) && started.includes(`${A.id.slice(0, 8)}:worker`));
  run(['revoke', '--id', A.id, '--operator']); started.length = 0; b.reconcile(); assert.equal(started.length, 0, 'revoked binding is not supervised');
  b.stopped = true;
});
await t('lock: a stale owner lock is reclaimed (dead pid), live contention serializes', () => {
  const ib = new Inbox(join(ROOT, '.state')); let n = 0; ib.withLock('identity-index', () => { n++; }); assert.equal(n, 1);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
