// a2a-proactive-policy.test.mjs — the operator side of the proactive send GRANTS (lib/a2a-proactive.mjs grant rules, lib/a2a-proactive-cli.mjs verbs). Hermetic: temp project, real thread
// store, copied hooks, no network.   node test/a2a-proactive-policy.test.mjs
import { writeFileSync, readFileSync, existsSync, statSync, symlinkSync, readdirSync, unlinkSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { runCli } from '../lib/a2a-proactive-cli.mjs';
import { policyProblems, grantProblems, readPolicyFile, grantStatus, policyFileOf, GRANT_KEYS, DEFAULT_LIMITS, resolveRoute } from '../lib/a2a-proactive.mjs';
import { proactiveHealth, readAudit } from '../lib/a2a-proactive-store.mjs';
import { proactiveWorld, tmpRoot, cleanup, SELF, PEER, OTHER, DESKTOP_THREAD, REPO } from './lib/proactive-fixture.mjs';

const TMP = tmpRoot(); process.on('exit', () => cleanup(TMP));
let failed = 0; let seq = 0;
async function t(name, fn) { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n    ${String(e.stack || e).split('\n').slice(0, 6).join('\n    ')}`); } }
const world = (o) => proactiveWorld(join(TMP, `w${++seq}`), o);
const cli = (w, ...args) => { Object.assign(process.env, w.env); return runCli([...args, '--project', w.project]); };
const ALLOW = (w, peer = PEER) => ['allow', '--peer', peer, '--thread', w.tid.slice(0, 12), '--yes'];
const file = (w) => JSON.parse(readFileSync(policyFileOf(w.project), 'utf-8'));
const reasonOf = (project) => { const r = readPolicyFile(project); return r.kind === 'missing' ? 'absent' : r.kind === 'corrupt' ? 'invalid' : grantStatus(r.policy.grants[0]); };

await t('grant validation: strict shape, bounds, 30 day ceiling, unknown keys, unique ids and routes; the schema lists the same keys', async () => {
  const w = await world(); const ok = w.policy(); assert.deepEqual(grantProblems(ok), []); assert.deepEqual(policyProblems({ v: 2, grants: [ok] }), []);
  for (const [over, why] of [[{ extra: 1 }, 'unknown key'], [{ peer: 'zz' }, 'peer'], [{ route: 'xyz' }, 'route'], [{ label: '' }, 'label'], [{ limits: { ...DEFAULT_LIMITS, perHour: 0 } }, 'limits'], [{ limits: { ...DEFAULT_LIMITS, maxChars: 16001 } }, 'limits'],
    [{ caller: { harness: 'claude', threadId: 'x' } }, 'caller'], [{ caller: { harness: 'codex', threadId: 'x' } }, 'the session harness is not supported'], [{ expiresAt: new Date(Date.now() + 40 * 86400000).toISOString() }, 'expiry'], [{ bindingId: 5 }, 'bindingId']]) {
    assert.ok(grantProblems({ ...ok, ...over }).length > 0, why);
  }
  assert.ok(policyProblems({ v: 2, grants: [ok, { ...ok, route: 'ee'.repeat(8) }] }).some((p) => /duplicate grantId/.test(p))); assert.ok(policyProblems({ v: 2, grants: [ok, { ...ok, grantId: 'ee'.repeat(8) }] }).some((p) => /duplicate route/.test(p)));
  assert.ok(policyProblems({ v: 2, grants: [ok], extra: 1 }).length); assert.ok(policyProblems({ v: 2, grants: Array.from({ length: 17 }, (_, i) => ({ ...ok, grantId: String(i).padStart(16, '0'), route: String(i).padStart(16, 'a') })) }).length, 'at most 16 grants');
  const sch = JSON.parse(readFileSync(join(REPO, 'schemas/a2a-proactive-policy.schema.json'), 'utf-8')); assert.deepEqual(Object.keys(sch.$defs.grant.properties).sort(), GRANT_KEYS.slice().sort(), 'schema and validator list the same grant keys');
});

await t('reading the file: absent / invalid / disabled / expired; a corrupt, symlinked, group-writable file is no grants (fail closed)', async () => {
  const w = await world(); assert.equal(reasonOf(w.project), 'absent');
  writeFileSync(policyFileOf(w.project), '{nope', { mode: 0o600 }); assert.equal(reasonOf(w.project), 'invalid');
  w.writePolicy(w.policy({ enabled: false })); assert.equal(reasonOf(w.project), 'disabled');
  w.writePolicy(w.policy({ expiresAt: new Date(Date.now() - 1000).toISOString() })); assert.equal(reasonOf(w.project), 'expired');
  w.writePolicy(w.policy()); assert.equal(reasonOf(w.project), 'ok');
  chmodSync(policyFileOf(w.project), 0o666); assert.equal(readPolicyFile(w.project).kind, 'corrupt'); chmodSync(policyFileOf(w.project), 0o600);
  const real = join(w.base, 'real.json'); writeFileSync(real, JSON.stringify({ v: 2, grants: [w.policy()] })); unlinkSync(policyFileOf(w.project)); symlinkSync(real, policyFileOf(w.project)); assert.equal(readPolicyFile(w.project).kind, 'corrupt', 'a symlink is refused');
});

await t('v1 single-policy file: read as ONE grant (stable derived route), upgraded to v2 by the first mutation, nothing lost', async () => {
  const w = await world(); const g = w.policy(); const { grantId, route, label, ...rest } = g; w.writeFile({ v: 1, policyId: grantId, ...rest });
  const r = readPolicyFile(w.project); assert.equal(r.kind, 'ok'); assert.equal(r.policy.grants.length, 1); assert.equal(r.policy.grants[0].grantId, grantId); assert.equal(r.policy.legacy, true);
  const route1 = r.policy.grants[0].route; assert.equal(readPolicyFile(w.project).policy.grants[0].route, route1, 'the derived route is stable across reads'); assert.match(cli(w, 'show').out[0], /v1 file/);
  assert.equal(cli(w, 'reset-budget', '--yes').code, 0); const f = file(w); assert.equal(f.v, 2); assert.equal(f.grants[0].route, route1); assert.equal(f.grants[0].grantId, grantId); assert.ok(f.grants[0].budgetResetAt);
  w.writeFile({ v: 1, policyId: 'zz' }); assert.equal(readPolicyFile(w.project).kind, 'corrupt'); w.writeFile({ v: 3, grants: [] }); assert.equal(readPolicyFile(w.project).kind, 'corrupt');
});

await t('allow adds ONE independent grant (0600, own id and opaque route), prints the route and the prompt-mode block, refuses without --yes and duplicates', async () => {
  const w = await world();
  assert.equal(cli(w, 'allow', '--peer', PEER, '--thread', w.tid.slice(0, 12)).code, 2, 'needs --yes'); assert.equal(existsSync(policyFileOf(w.project)), false);
  const r = cli(w, ...ALLOW(w), '--per-hour', '3', '--expires', '2d', '--label', 'dream'); assert.equal(r.code, 0, r.err);
  const g = file(w).grants[0]; assert.equal(g.peer, PEER); assert.equal(g.tid, w.tid); assert.equal(g.self, SELF); assert.equal(g.caller.threadId, DESKTOP_THREAD); assert.equal(g.limits.perHour, 3); assert.equal(g.enabled, true); assert.equal(g.label, 'dream'); assert.match(g.route, /^[0-9a-f]{16}$/); assert.notEqual(g.route, g.grantId);
  assert.ok(Math.abs(Date.parse(g.expiresAt) - Date.now() - 2 * 86400000) < 60000); if (process.platform !== 'win32') assert.equal(statSync(policyFileOf(w.project)).mode & 0o777, 0o600);
  const out = r.out.join('\n'); assert.ok(out.includes(`ROUTE ${g.route}`)); assert.match(out, /\[mcp_servers\.a2a_proto_ab12cd34_send\]/); assert.match(out, /default_tools_approval_mode = "prompt"/); assert.match(out, /--surface/);
  assert.match(cli(w, ...ALLOW(w)).err, /already exists/);
});

await t('several grants are independent: another peer is a second grant; --grant is required once there are two; revoking one leaves the other live; reset-budget and show act per grant', async () => {
  const w = await world(); w.authorizePeer(OTHER); const t2 = 'ab'.repeat(32); w.rt.store.putThreadMeta(t2, { topic: 'second', participants: [SELF, OTHER].sort(), author: SELF, ts: Date.now() });
  assert.equal(cli(w, ...ALLOW(w), '--label', 'one').code, 0); const second = cli(w, 'allow', '--peer', OTHER, '--thread', t2.slice(0, 12), '--yes', '--label', 'two'); assert.equal(second.code, 0, second.err);
  const [g1, g2] = file(w).grants; assert.notEqual(g1.route, g2.route); assert.notEqual(g1.grantId, g2.grantId);
  assert.match(cli(w, 'reset-budget', '--yes').err, /2 grants: pass --grant/); assert.match(cli(w, 'revoke', '--yes').err, /names what it ends/); assert.match(cli(w, 'revoke', '--grant', 'ffff', '--yes').err, /no such grant/);
  assert.equal(cli(w, 'reset-budget', '--grant', g1.grantId, '--yes').code, 0); const a = file(w).grants; assert.ok(a[0].budgetResetAt); assert.equal(a[1].budgetResetAt, undefined, 'the other grant is untouched');
  assert.equal(cli(w, 'revoke', '--grant', g1.grantId.slice(0, 6), '--yes').code, 0); const b = file(w).grants; assert.equal(b[0].enabled, false); assert.ok(b[0].revokedAt); assert.equal(b[1].enabled, true); assert.equal(b[1].revokedAt, undefined);
  assert.deepEqual(JSON.parse(cli(w, 'show', '--json').out[0]).grants.map((v) => v.status), ['disabled', 'ok']); assert.equal(JSON.parse(cli(w, 'show', '--grant', g2.grantId, '--json').out[0]).grants.length, 1);
  assert.equal(cli(w, 'revoke', '--all', '--yes').code, 0); assert.ok(file(w).grants.every((g) => !g.enabled));
  assert.deepEqual(readAudit(w.project).map((e) => e.ev), ['allow', 'allow', 'reset_budget', 'revoke', 'revoke']);
});

await t('resolveRoute: only the caller\'s own routes; unknown and another caller\'s route are the same answer; one live grant needs no route; several need one; expired/revoked are found but closed', async () => {
  const w = await world(); const a = w.policy({ grantId: '01'.repeat(8), route: 'a1'.repeat(6), label: 'a' }); const b = w.policy({ grantId: '02'.repeat(8), route: 'b2'.repeat(6), label: 'b', peer: OTHER, tid: 'cd'.repeat(32) });
  assert.equal(resolveRoute([a], undefined).grant.route, a.route); assert.equal(resolveRoute([a, b], undefined).why, 'ambiguous'); assert.deepEqual(resolveRoute([a, b], undefined).routes.map((r) => r.label), ['a', 'b']);
  assert.equal(resolveRoute([a, b], b.route).grant.label, 'b'); assert.equal(resolveRoute([a], b.route).why, 'unknown', 'a route of another caller never resolves'); assert.equal(resolveRoute([a], 'ee'.repeat(6)).why, 'unknown');
  assert.equal(resolveRoute([], undefined).why, 'none'); const dead = { ...a, enabled: false }; assert.equal(resolveRoute([dead], undefined).why, 'none'); assert.equal(resolveRoute([dead], dead.route).grant.route, dead.route, 'found; the caller then sees it closed');
});

await t('allow refuses: threads off, unknown or unauthorized peer, unknown thread, group thread, no bound thread, wrong caller thread, inactive binding, bad limits, long expiry, a session in an unattended window', async () => {
  let w = await world({ thread: { enabled: false }, withThread: false }); assert.match(cli(w, 'allow', '--peer', PEER, '--thread', 'abcd', '--yes').err, /threads are disabled/);
  w = await world(); assert.match(cli(w, 'allow', '--peer', OTHER, '--thread', w.tid.slice(0, 12), '--yes').err, /not an authorized agent/);
  assert.match(cli(w, 'allow', '--peer', PEER, '--thread', 'ffff0000', '--yes').err, /no such thread/);
  const gtid = 'ab'.repeat(32); w.rt.store.putThreadMeta(gtid, { topic: 'group', participants: [SELF, PEER, OTHER].sort(), author: SELF, ts: Date.now() });
  assert.match(cli(w, 'allow', '--peer', PEER, '--thread', gtid.slice(0, 12), '--yes').err, /exactly two participants/);
  assert.match(cli(w, ...ALLOW(w), '--caller-thread', 'someone-else').err, /not the thread bound/); assert.match(cli(w, ...ALLOW(w), '--per-hour', '9999').err, /--per-hour must be/); assert.match(cli(w, ...ALLOW(w), '--expires', '40d').err, /at most 30d/);
  const c = await world({ harness: 'codex' }); assert.match(cli(c, ...ALLOW(c)).err, /no Codex Desktop thread is bound/);
  writeFileSync(join(w.project, '.claude/agent/binding.json'), JSON.stringify({ id: 'e'.repeat(64), state: 'revoked', epoch: 1, native_ref: DESKTOP_THREAD })); assert.match(cli(w, ...ALLOW(w)).err, /binding is not active/);
  const n = await world({ bind: false }); assert.match(cli(n, ...ALLOW(n)).err, /no Codex Desktop thread is bound/); assert.equal(existsSync(policyFileOf(w.project)), false, 'nothing was written by any refusal');
  const u = await world(); cli(u, ...ALLOW(u)); assert.equal(cli(u, 'unattended-on', '--yes', '--expires', '1h').code, 0);
  u.authorizePeer(OTHER); u.rt.store.putThreadMeta(gtid, { topic: 'second', participants: [SELF, OTHER].sort(), author: SELF, ts: Date.now() }); assert.match(cli(u, 'allow', '--peer', OTHER, '--thread', gtid.slice(0, 12), '--yes').err, /unattended window/);
});

await t('allow with an active profile binding stores the binding id; a binding owned by another thread is refused', async () => {
  const w = await world(); const b = { id: 'e'.repeat(64), state: 'active', epoch: 1, native_ref: DESKTOP_THREAD };
  writeFileSync(join(w.project, '.claude/agent/binding.json'), JSON.stringify(b)); assert.equal(cli(w, ...ALLOW(w)).code, 0); assert.equal(file(w).grants[0].bindingId, b.id);
  writeFileSync(join(w.project, '.claude/agent/binding.json'), JSON.stringify({ ...b, native_ref: 'another-thread' })); assert.match(cli(w, ...ALLOW(w), '--label', 'x2').err, /native owner|already exists/);
});

await t('show / status / reset-budget / revoke: shortened view, tombstone keeps the audit trail, corrupt file needs --all to move aside', async () => {
  const w = await world(); assert.match(cli(w, 'show').out[0], /off/); cli(w, ...ALLOW(w));
  const s = JSON.parse(cli(w, 'show', '--json').out[0]).grants[0]; assert.equal(s.status, 'ok'); assert.equal(s.peer, `${PEER.slice(0, 8)}...`); assert.equal(s.left.hour, 6); assert.ok(!JSON.stringify(s).includes(PEER), 'no full key in show');
  assert.equal(cli(w, 'reset-budget').code, 2); assert.equal(cli(w, 'reset-budget', '--yes').code, 0); assert.ok(file(w).grants[0].budgetResetAt); assert.equal(cli(w, 'status').out[0], 'no proactive sends');
  assert.equal(cli(w, 'revoke', '--all').code, 2); assert.equal(cli(w, 'revoke', '--all', '--yes').code, 0);
  const g = file(w).grants[0]; assert.equal(g.enabled, false); assert.ok(g.revokedAt); assert.equal(g.peer, PEER, 'tombstone keeps the record'); assert.equal(reasonOf(w.project), 'disabled'); assert.match(cli(w, 'show').out.join(' '), /disabled/);
  writeFileSync(policyFileOf(w.project), '{broken', { mode: 0o600 }); assert.equal(cli(w, 'show').code, 4); assert.equal(cli(w, 'revoke', '--grant', 'abcd', '--yes').code, 4, 'per-grant revoke is impossible on an unusable file');
  assert.equal(cli(w, 'revoke', '--all', '--yes').code, 0); assert.equal(existsSync(policyFileOf(w.project)), false); assert.ok(readdirSync(join(w.project, '.claude/agent')).some((n) => n.startsWith('a2a-proactive.json.corrupt-'))); assert.equal(cli(w, 'bogus').code, 2);
});

await t('doctor health: each grant listed with its expiry, an expired grant is a finding, no findings without a file', async () => {
  const w = await world(); assert.deepEqual(proactiveHealth(w.project), { notes: [], degraded: [] });
  w.writePolicy(w.policy({ expiresAt: new Date(Date.now() - 5000).toISOString() })); const h = proactiveHealth(w.project); assert.ok(h.degraded.some((d) => d.code === 'proactive_policy_expired'));
  w.writePolicy(w.policy()); const ok = proactiveHealth(w.project); assert.equal(ok.degraded.length, 0); assert.match(ok.notes[0].detail, /dream\/abababab ok;.*expires /);
});

await t('hardening: own keys only in limits, the Codex session harness is refused by allow, every change is audited', async () => {
  const w = await world(); assert.ok(grantProblems({ ...w.policy(), limits: Object.create({ ...DEFAULT_LIMITS }) }).includes('limits'), 'inherited keys are not limits');
  const d = await world(); cli(d, ...ALLOW(d)); cli(d, 'reset-budget', '--yes'); cli(d, 'revoke', '--all', '--yes'); assert.deepEqual(readAudit(d.project).map((e) => e.ev), ['allow', 'reset_budget', 'revoke']);
});

await t('policy mutations are serialized under a lock and read the CURRENT file: concurrent revoke and reset-budget processes can never leave the grant enabled', async () => {
  const w = await world(); cli(w, ...ALLOW(w)); const run = (...v) => new Promise((res) => { const ch = spawn(process.execPath, [join(REPO, 'lib/a2a-proactive-cli.mjs'), ...v, '--yes', '--project', w.project], { env: { ...process.env, ...w.env }, stdio: 'ignore' }); ch.on('close', res); });
  for (let k = 0; k < 6; k++) { const f = file(w); w.writeFile({ v: 2, grants: f.grants.map((g) => ({ ...g, enabled: true, revokedAt: undefined })) }); await Promise.all([run('reset-budget'), run('revoke', '--all'), run('reset-budget')]); assert.equal(file(w).grants[0].enabled, false, `round ${k}`); }
  const src = readFileSync(join(REPO, 'lib/a2a-proactive-cli.mjs'), 'utf-8'); assert.ok(/function revoke[\s\S]*?withPolicyLock/.test(src) && /function resetBudget[\s\S]*?withPolicyLock\(project, \(\) => \{ const gs = grantsNow/.test(src), 'revoke and reset-budget read inside the lock');
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
