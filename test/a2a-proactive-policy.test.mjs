// a2a-proactive-policy.test.mjs — the operator side of the proactive send (lib/a2a-proactive.mjs policy rules, lib/a2a-proactive-cli.mjs verbs). Hermetic: temp project, real thread
// store, copied hooks, no network.   node test/a2a-proactive-policy.test.mjs
import { writeFileSync, readFileSync, existsSync, statSync, symlinkSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { runCli } from '../lib/a2a-proactive-cli.mjs';
import { policyProblems, readPolicyFile, activePolicy, policyFileOf, proactiveHealth, POLICY_KEYS, DEFAULT_LIMITS } from '../lib/a2a-proactive.mjs';
import { proactiveWorld, tmpRoot, cleanup, SELF, PEER, OTHER, DESKTOP_THREAD, REPO } from './lib/proactive-fixture.mjs';

const TMP = tmpRoot(); process.on('exit', () => cleanup(TMP));
let failed = 0; let seq = 0;
async function t(name, fn) { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n    ${String(e.stack || e).split('\n').slice(0, 6).join('\n    ')}`); } }
const world = (o) => proactiveWorld(join(TMP, `w${++seq}`), o);
const cli = (w, ...args) => { Object.assign(process.env, w.env); return runCli([...args, '--project', w.project]); };
const ALLOW = (w) => ['allow', '--peer', PEER, '--thread', w.tid.slice(0, 12), '--yes'];

await t('policy validation: strict shape, bounds, 30 day ceiling, unknown keys are corrupt', async () => {
  const w = await world(); const ok = w.policy(); assert.deepEqual(policyProblems(ok), []);
  for (const [over, why] of [[{ extra: 1 }, 'unknown key'], [{ peer: 'zz' }, 'peer'], [{ v: 2 }, 'v'], [{ limits: { ...DEFAULT_LIMITS, perHour: 0 } }, 'limits'], [{ limits: { ...DEFAULT_LIMITS, maxChars: 16001 } }, 'limits'],
    [{ caller: { harness: 'claude', threadId: 'x' } }, 'caller'], [{ expiresAt: new Date(Date.now() + 40 * 86400000).toISOString() }, 'expiry'], [{ bindingId: 5 }, 'bindingId']]) {
    assert.ok(policyProblems({ ...ok, ...over }).length > 0, why);
  }
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(REPO, 'schemas/a2a-proactive-policy.schema.json'), 'utf-8')).properties).sort(), POLICY_KEYS.slice().sort(), 'schema and validator list the same keys');
});

await t('activePolicy: absent / invalid / disabled / expired / ok; a corrupt or symlinked file is no policy (fail closed)', async () => {
  const w = await world(); assert.equal(activePolicy(w.project).reason, 'absent');
  writeFileSync(policyFileOf(w.project), '{nope'); assert.equal(activePolicy(w.project).reason, 'invalid');
  w.writePolicy(w.policy({ enabled: false })); assert.equal(activePolicy(w.project).reason, 'disabled');
  w.writePolicy(w.policy({ expiresAt: new Date(Date.now() - 1000).toISOString() })); assert.equal(activePolicy(w.project).reason, 'expired');
  w.writePolicy(w.policy()); assert.equal(activePolicy(w.project).ok, true);
  const real = join(w.base, 'real.json'); writeFileSync(real, JSON.stringify(w.policy())); unlinkSync(policyFileOf(w.project)); symlinkSync(real, policyFileOf(w.project));
  assert.equal(readPolicyFile(w.project).kind, 'corrupt', 'a symlink is refused');
});

await t('allow: writes a 0600 policy for exactly one peer and one thread, prints the prompt-mode block, refuses without --yes', async () => {
  const w = await world();
  assert.equal(cli(w, 'allow', '--peer', PEER, '--thread', w.tid.slice(0, 12)).code, 2, 'needs --yes');
  assert.equal(existsSync(policyFileOf(w.project)), false);
  const r = cli(w, ...ALLOW(w), '--per-hour', '3', '--expires', '2d'); assert.equal(r.code, 0, r.err);
  const p = JSON.parse(readFileSync(policyFileOf(w.project), 'utf-8'));
  assert.equal(p.peer, PEER); assert.equal(p.tid, w.tid); assert.equal(p.self, SELF); assert.equal(p.caller.threadId, DESKTOP_THREAD); assert.equal(p.caller.harness, 'codex-desktop'); assert.equal(p.limits.perHour, 3); assert.equal(p.enabled, true);
  assert.ok(Math.abs(Date.parse(p.expiresAt) - Date.now() - 2 * 86400000) < 60000);
  if (process.platform !== 'win32') assert.equal(statSync(policyFileOf(w.project)).mode & 0o777, 0o600);
  const out = r.out.join('\n'); assert.match(out, /\[mcp_servers\.a2a_proto_ab12cd34_send\]/); assert.match(out, /default_tools_approval_mode = "prompt"/); assert.match(out, /--surface/);
});

await t('allow refuses: threads off, unknown or unauthorized peer, unknown thread, group thread, no bound thread, wrong caller thread, inactive binding, bad limits, long expiry', async () => {
  let w = await world({ thread: { enabled: false }, withThread: false }); assert.match(cli(w, 'allow', '--peer', PEER, '--thread', 'abcd', '--yes').err, /threads are disabled/);
  w = await world(); assert.match(cli(w, 'allow', '--peer', OTHER, '--thread', w.tid.slice(0, 12), '--yes').err, /not an authorized agent/);
  assert.match(cli(w, 'allow', '--peer', PEER, '--thread', 'ffff0000', '--yes').err, /no such thread/);
  const gtid = 'ab'.repeat(32); w.rt.store.putThreadMeta(gtid, { topic: 'group', participants: [SELF, PEER, OTHER].sort(), author: SELF, ts: Date.now() }); const g = { tid: gtid };
  assert.match(cli(w, 'allow', '--peer', PEER, '--thread', g.tid.slice(0, 12), '--yes').err, /exactly two participants/);
  assert.match(cli(w, ...ALLOW(w), '--caller-thread', 'someone-else').err, /not the thread bound/);
  assert.match(cli(w, ...ALLOW(w), '--per-hour', '9999').err, /--per-hour must be/);
  assert.match(cli(w, ...ALLOW(w), '--expires', '40d').err, /at most 30d/);
  writeFileSync(join(w.project, '.claude/agent/binding.json'), JSON.stringify({ id: 'e'.repeat(64), state: 'revoked', epoch: 1, native_ref: DESKTOP_THREAD }));
  assert.match(cli(w, ...ALLOW(w)).err, /binding is not active/);
  const n = await world({ bind: false }); assert.match(cli(n, ...ALLOW(n)).err, /no Codex thread is bound/);
  assert.equal(existsSync(policyFileOf(w.project)), false, 'nothing was written by any refusal');
});

await t('allow with an active profile binding stores the binding id; a binding owned by another thread is refused', async () => {
  const w = await world(); const b = { id: 'e'.repeat(64), state: 'active', epoch: 1, native_ref: DESKTOP_THREAD };
  writeFileSync(join(w.project, '.claude/agent/binding.json'), JSON.stringify(b)); assert.equal(cli(w, ...ALLOW(w)).code, 0);
  assert.equal(JSON.parse(readFileSync(policyFileOf(w.project), 'utf-8')).bindingId, b.id);
  writeFileSync(join(w.project, '.claude/agent/binding.json'), JSON.stringify({ ...b, native_ref: 'another-thread' })); assert.match(cli(w, ...ALLOW(w)).err, /native owner/);
});

await t('show / status / reset-budget / revoke: shortened view, tombstone keeps the audit trail, corrupt file is moved aside', async () => {
  const w = await world(); assert.match(cli(w, 'show').out[0], /off/); cli(w, ...ALLOW(w));
  const s = JSON.parse(cli(w, 'show', '--json').out[0]); assert.equal(s.status, 'ok'); assert.equal(s.peer, `${PEER.slice(0, 8)}...`); assert.equal(s.left.hour, 6); assert.ok(!JSON.stringify(s).includes(PEER), 'no full key in show');
  assert.equal(cli(w, 'reset-budget').code, 2); assert.equal(cli(w, 'reset-budget', '--yes').code, 0); assert.ok(JSON.parse(readFileSync(policyFileOf(w.project), 'utf-8')).budgetResetAt);
  assert.equal(cli(w, 'status').out[0], 'no proactive sends');
  assert.equal(cli(w, 'revoke').code, 2); assert.equal(cli(w, 'revoke', '--yes').code, 0);
  const p = JSON.parse(readFileSync(policyFileOf(w.project), 'utf-8')); assert.equal(p.enabled, false); assert.ok(p.revokedAt); assert.equal(p.peer, PEER, 'tombstone keeps the record');
  assert.equal(activePolicy(w.project).reason, 'disabled'); assert.match(cli(w, 'show').out[0], /disabled/);
  writeFileSync(policyFileOf(w.project), '{broken'); assert.equal(cli(w, 'show').code, 4);
  assert.equal(cli(w, 'revoke', '--yes').code, 0); assert.equal(existsSync(policyFileOf(w.project)), false); assert.ok(readdirSync(join(w.project, '.claude/agent')).some((n) => n.startsWith('a2a-proactive.json.corrupt-')));
  assert.equal(cli(w, 'bogus').code, 2);
});

await t('doctor health: expired policy, no findings without a policy, waiting intent', async () => {
  const w = await world(); assert.deepEqual(proactiveHealth(w.project), { notes: [], degraded: [] });
  w.writePolicy(w.policy({ expiresAt: new Date(Date.now() - 5000).toISOString() }));
  assert.ok(proactiveHealth(w.project).degraded.some((d) => d.code === 'proactive_policy_expired'));
  w.writePolicy(w.policy()); assert.equal(proactiveHealth(w.project).degraded.length, 0);
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
