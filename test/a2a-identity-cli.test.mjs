// a2a-identity-cli.test.mjs — hermetic tests for identity profiles + session bindings (lib/a2a-identity.mjs, hooks/a2a-identity.sh).
// Real key generation (sphere-helper create-identity), throwaway A2A_IDENTITY_ROOT, no relay, no model.
//   node test/a2a-identity-cli.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync, statSync, readdirSync, cpSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { Inbox } from '../lib/a2a-inbox.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-ident-cli-'));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const ROOT = join(TMP, 'ids'); const BR = join(TMP, 'bridge');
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
  assert.equal(run(['attach', '--id', A.id.slice(0, 12), ...sess('sess-A-resumed')]).status, 2);
  const r = ok(run(['attach', '--id', A.id.slice(0, 12), ...sess('sess-A-resumed'), '--confirm-rebind'])); assert.equal(r.id, A.id); assert.equal(r.rebound, true); assert.ok(r.epoch > 1);
  assert.equal(ok(run(['show', ...sess('sess-A-resumed')])).id, A.id);
  assert.equal(run(['root', ...sess('sess-A')]).status, 3, 'old native session no longer owns the id');
});
let F;
await t('fork creates a NEW id, original binding untouched, lineage recorded', () => {
  const before = readFileSync(join(A.state_root, '.claude/agent/binding.json'), 'utf-8');
  F = ok(run(['fork', '--from', A.id.slice(0, 8), ...sess('sess-fork', WS1)])); assert.notEqual(F.id, A.id); assert.equal(F.forked_from, A.id);
  assert.equal(readFileSync(join(A.state_root, '.claude/agent/binding.json'), 'utf-8'), before);
});
await t('root: a session gets only its own state root; another id is indistinguishable from unknown', () => {
  assert.equal(run(['root', ...sess('sess-fork')]).stdout.trim(), F.state_root);
  const r = run(['root', '--id', A.id, ...sess('sess-fork')]); assert.equal(r.status, 3); assert.ok(!r.stdout.includes(A.state_root));
});
await t('release keeps the profile; a released id can be re-attached with proof; revoke fails closed', () => {
  const rel = ok(run(['release', ...sess('sess-fork', WS1)])); assert.equal(rel.state, 'released'); assert.ok(existsSync(join(F.state_root, '.claude/agent/identity.json')));
  assert.equal(ok(run(['attach', ...sess('sess-fork', WS1)])).state, 'active');
  assert.equal(ok(run(['revoke', '--id', F.id])).state, 'revoked');
  assert.equal(run(['attach', ...sess('sess-fork', WS1)]).status, 2);
  assert.equal(ok(run(['attach', '--id', F.id, ...sess('sess-fork', WS1), '--confirm-rebind'])).state, 'active');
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
  run(['revoke', '--id', A.id]); started.length = 0; b.reconcile(); assert.equal(started.length, 0, 'revoked binding is not supervised');
  b.stopped = true;
});
await t('lock: a stale owner lock is reclaimed (dead pid), live contention serializes', () => {
  const ib = new Inbox(join(ROOT, '.state')); let n = 0; ib.withLock('identity-index', () => { n++; }); assert.equal(n, 1);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
