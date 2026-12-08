// a2a-identity.test.mjs — ISOLATION of per-session identities on one host (docs/a2a-identity-model.md). Real key generation, real daemons
// + real gift-wrapped DMs over the private mini-relay (test/lib/mini-relay.mjs), real wake workers driving the fake claude harness.
// No model, no public relay.
//   node test/a2a-identity.test.mjs
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { Bridge } from '../lib/a2a-bridge.mjs';
import { BridgeStore } from '../lib/a2a-bridge-lib.mjs';
import { stateDirFor } from '../lib/sphere-daemon.mjs';
import { bindingGate } from '../lib/a2a-identity.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const ROOT = mkdtempSync(join(tmpdir(), 'a2a-identity-iso-'));
const procs = new Map(); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const killPid = (p) => { try { p.kill('SIGKILL'); } catch {} };
const killAll = () => { for (const p of procs.values()) killPid(p); };
const dirsToClean = [ROOT];
const stateDirs = [];
process.on('exit', () => { killAll(); for (const d of stateDirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} } for (const d of dirsToClean) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });
let failed = 0, passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 4).join('\n        ')}`); } }
const waitFor = async (fn, ms = 30000) => { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timeout'); await sleep(100); } };

const PORT = 20000 + Math.floor(Math.random() * 900); const RELAY = `ws://127.0.0.1:${PORT}`;
const IDROOT = join(ROOT, 'identities'); const BRIDGE_DIR = join(ROOT, 'bridge');
const env0 = { ...process.env, NODE_PATH: join(REPO, 'node_modules'), TEAM_SPHERE_HELPER: join(REPO, 'lib/sphere-helper.mjs'), A2A_IDENTITY_ROOT: IDROOT, A2A_BRIDGE_DIR: BRIDGE_DIR };
delete env0.CLAUDE_CODE_MESSAGING_SOCKET;
const relay = spawn('node', [join(HERE, 'lib/mini-relay.mjs'), '--port', String(PORT), '--store', join(ROOT, 'relay.json')], { stdio: 'ignore' }); procs.set('relay', relay);

// sender project (a legacy-style agent) — also the SOURCE project whose relays/hooks the profiles inherit
const SRC = join(ROOT, 'src'); mkdirSync(join(SRC, '.claude/agent'), { recursive: true }); cpSync(join(REPO, 'claude_conf/hooks'), join(SRC, '.claude/hooks'), { recursive: true });
const sid = JSON.parse(execFileSync('node', [join(REPO, 'lib/sphere-helper.mjs'), 'create-identity'], { encoding: 'utf-8', env: env0 }));
writeFileSync(join(SRC, '.claude/agent/identity.json'), JSON.stringify(sid), { mode: 0o600 });
writeFileSync(join(SRC, '.claude/agent/config.json'), JSON.stringify({ agent_nametag: 'sender', owner_npub: '', group: { relays: [RELAY] } }));
const daemonJson = { relays: [RELAY], hooks: { on_dm: '.claude/hooks/on-dm.sh', on_group_message: '.claude/hooks/on-group-message.sh' } };
writeFileSync(join(SRC, '.claude/agent/daemon.json'), JSON.stringify(daemonJson));
const SENDER = { hex: sid.public_key.slice(2) };
const sendTo = (hex, text) => spawnSync('node', [join(REPO, 'lib/a2a-send.mjs'), '--project', SRC, '--to', hex, '--text', text], { encoding: 'utf-8', env: { ...env0, CLAUDE_PROJECT_DIR: SRC, AGENT_REGISTRY_FILE: join(SRC, '.claude/agent/agent-registry.json') } });

const idcli = (args) => spawnSync('node', [join(REPO, 'lib/a2a-identity.mjs'), ...args, '--project', SRC], { encoding: 'utf-8', env: env0 });
const okj = (r) => { assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`); return JSON.parse(r.stdout); };
function mkProfile(label, nativeRef) {
  const ws = join(ROOT, `ws-${label}`); mkdirSync(ws, { recursive: true });
  const p = okj(idcli(['create', '--adapter', 'claude-headless', '--native-ref', nativeRef, '--workspace', ws, '--name', label]));
  const fake = { log: join(ROOT, `${label}.log`), ctl: join(ROOT, `${label}.ctl`), store: join(ROOT, `${label}.store`) }; writeFileSync(fake.ctl, '{}');
  const env = { ...env0, CLAUDE_PROJECT_DIR: p.state_root, AGENT_REGISTRY_FILE: join(p.state_root, '.claude/agent/agent-registry.json'), FAKE_LOG: fake.log, FAKE_CTL: fake.ctl, FAKE_STORE: fake.store };
  const reg = (...a) => execFileSync('bash', [join(p.state_root, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env });
  reg('upsert-pending', '--pubkey', SENDER.hex, '--name', 'sender', '--intro', 'hi'); reg('authorize', SENDER.hex, 'chat');
  writeFileSync(join(p.state_root, '.claude/agent/a2a-wake.json'), JSON.stringify({ version: 1, enabled: true, harness: 'claude', workspace: ws, session: `a2a-${p.id8}`, timeoutSec: 60, sweepSec: 5, claude: { bin: join(HERE, 'lib/fake-claude.mjs'), projectsDir: join(ROOT, 'projects') } }), { mode: 0o600 });
  stateDirs.push(stateDirFor(p.state_root));
  return { label, ...p, hex: p.id, env, fake, ib: () => new Inbox(inboxRootFor(p.state_root)), turns: () => (existsSync(fake.log) ? readFileSync(fake.log, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.ev === 'invoke') : []) };
}
const start = (P, kind) => {
  const argv = kind === 'daemon' ? [join(REPO, 'lib/sphere-daemon.mjs'), 'start', '--project', P.state_root, '--live', '--interval', '5'] : [join(REPO, 'lib/a2a-worker.mjs'), 'run', '--project', P.state_root];
  const c = spawn('node', argv, { env: P.env, stdio: 'ignore', cwd: P.state_root }); procs.set(`${P.label}-${kind}`, c); return c;
};
const stop = async (P, kind) => { const c = procs.get(`${P.label}-${kind}`); if (c) { c.kill('SIGTERM'); await sleep(700); killPid(c); procs.delete(`${P.label}-${kind}`); } };
const recsWith = (P, txt) => P.ib().list().filter((r) => { try { return JSON.parse(r.body).text === txt; } catch { return false; } });
const promptsOf = (P) => P.turns().map((e) => e.prompt);
const textSeen = (P, txt) => promptsOf(P).filter((p) => p.includes(txt)).length;

console.log('============================================================');
console.log(' A2A IDENTITY ISOLATION (two profiles, one host, private relay)');
console.log('============================================================');
await sleep(600);
const A = mkProfile('prof-a', 'native-A'); const B = mkProfile('prof-b', 'native-B');
await t('two profiles have distinct keys and separate state roots', () => { assert.notEqual(A.id, B.id); assert.notEqual(A.state_root, B.state_root); assert.ok(!A.state_root.startsWith(B.state_root) && !B.state_root.startsWith(A.state_root)); });
for (const P of [A, B]) { start(P, 'daemon'); start(P, 'worker'); }
await sleep(3500);

console.log('\n-- routing: the recipient ID selects the session --');
await t('a DM to A wakes only A (B stays idle, B spool empty)', async () => {
  assert.equal(sendTo(A.hex, 'msg-for-A-1').status, 0);
  await waitFor(() => textSeen(A, 'msg-for-A-1') === 1);
  await sleep(4000);
  assert.equal(B.turns().length, 0, 'B must not have started a turn'); assert.equal(B.ib().list().length, 0, 'B spool must be empty'); assert.equal(textSeen(B, 'msg-for-A-1'), 0);
});
await t('a DM to B wakes only B', async () => {
  assert.equal(sendTo(B.hex, 'msg-for-B-1').status, 0);
  await waitFor(() => textSeen(B, 'msg-for-B-1') === 1); await sleep(3000);
  assert.equal(textSeen(A, 'msg-for-B-1'), 0); assert.equal(A.turns().length, 1);
});

console.log('\n-- duplicate relay delivery --');
await t('replaying the relay backlog to A (daemon state wiped) starts NO second turn and no second record', async () => {
  const before = A.ib().list().length; const turnsBefore = A.turns().length;
  await stop(A, 'daemon'); rmSync(stateDirFor(A.state_root), { recursive: true, force: true });
  start(A, 'daemon'); await sleep(9000);
  assert.equal(A.ib().list().length, before); assert.equal(A.turns().length, turnsBefore); assert.equal(recsWith(A, 'msg-for-A-1').length, 1);
});

console.log('\n-- restart with pending messages --');
await t('A stopped, both get a message: B answers at once, A resumes after restart; no cross-routing', async () => {
  await stop(A, 'worker'); await stop(A, 'daemon');
  assert.equal(sendTo(A.hex, 'pending-for-A').status, 0); assert.equal(sendTo(B.hex, 'pending-for-B').status, 0);
  await waitFor(() => textSeen(B, 'pending-for-B') === 1); await sleep(1500);
  assert.equal(textSeen(A, 'pending-for-A'), 0, 'A is down: nothing delivered to anyone else');
  start(A, 'daemon'); start(A, 'worker');
  await waitFor(() => textSeen(A, 'pending-for-A') === 1, 40000); await sleep(2500);
  assert.equal(textSeen(A, 'pending-for-B'), 0); assert.equal(textSeen(B, 'pending-for-A'), 0); assert.equal(textSeen(B, 'pending-for-B'), 1);
});

console.log('\n-- resume / fork --');
await t('resume A (attach by native ref) keeps its ID and the next DM wakes the same profile', async () => {
  const r = okj(idcli(['attach', '--adapter', 'claude-headless', '--native-ref', 'native-A', '--workspace', join(ROOT, 'ws-prof-a')])); assert.equal(r.id, A.id); assert.equal(r.rebound, false);
  assert.equal(sendTo(A.hex, 'after-resume-A').status, 0); await waitFor(() => textSeen(A, 'after-resume-A') === 1);
});
let F;
await t('fork A gives a NEW ID; A keeps its binding; a DM to the fork never reaches A or B', async () => {
  const before = readFileSync(join(A.state_root, '.claude/agent/binding.json'), 'utf-8'); const aTurns = A.turns().length; const bTurns = B.turns().length;
  F = okj(idcli(['fork', '--from', A.id.slice(0, 8), '--operator', '--adapter', 'claude-headless', '--native-ref', 'native-A-fork', '--workspace', join(ROOT, 'ws-prof-a')]));
  assert.notEqual(F.id, A.id); assert.equal(F.forked_from, A.id); assert.equal(readFileSync(join(A.state_root, '.claude/agent/binding.json'), 'utf-8'), before);
  assert.equal(sendTo(F.id, 'msg-for-fork').status, 0); await sleep(6000);
  assert.equal(A.turns().length, aTurns); assert.equal(B.turns().length, bTurns); assert.equal(textSeen(A, 'msg-for-fork') + textSeen(B, 'msg-for-fork'), 0);
});

console.log('\n-- a session cannot act as another identity --');
await t('session A cannot resolve B (root/show/release) and gets the same answer as for an unknown id', () => {
  const asA = ['--adapter', 'claude-headless', '--native-ref', 'native-A', '--workspace', join(ROOT, 'ws-prof-a')];
  const r = idcli(['root', '--id', B.id, ...asA]); assert.equal(r.status, 3); assert.ok(!r.stdout.includes(B.state_root) && !r.stderr.includes(B.state_root));
  const u = idcli(['root', '--id', 'f'.repeat(64), ...asA]); assert.equal(u.status, 3); assert.equal(u.stderr.replace(/\s+/g, ' ').trim(), r.stderr.replace(/\s+/g, ' ').trim(), 'no oracle for which ids exist');
  const s = okj(idcli(['show', '--id', B.id, ...asA])); assert.equal(s.owner, false); assert.equal(s.state_root, undefined); assert.equal(s.native_ref, undefined);
  assert.equal(idcli(['release', '--id', B.id, ...asA]).status, 3); assert.equal(B.ib().list().length > 0, true);
  assert.equal(idcli(['root', ...asA]).stdout.trim(), A.state_root);
});
await t('the profile directories are 0700 and the other profile\'s key never appears in A\'s state', () => {
  const kb = JSON.parse(readFileSync(join(B.state_root, '.claude/agent/identity.json'), 'utf-8'));
  // in-process search (the secret never appears in any argv): B's key material must not occur in ANY file under A's state root
  const secrets = [kb.nsec, kb.mnemonic, kb.private_key].filter((x) => typeof x === 'string' && x.length >= 16); assert.ok(secrets.length >= 1, 'B has key material to look for');
  const walk = (d) => { const out = []; for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) out.push(...walk(p)); else if (e.isFile()) out.push(p); } return out; };
  const files = walk(A.state_root); assert.ok(files.length > 3);
  for (const f of files) { const txt = readFileSync(f, 'utf-8'); for (const sec of secrets) assert.ok(!txt.includes(sec), `B's key material leaked into ${f.replace(A.state_root, '<A>')}`); }
});

console.log('\n-- release/revoke is enforced by the standalone worker and the daemon (not only by the bridge) --');
const C = mkProfile('prof-c', 'native-C'); const wsC = join(ROOT, 'ws-prof-c');
const reattachC = () => okj(idcli(['attach', '--id', C.id, '--adapter', 'claude-headless', '--native-ref', 'native-C', '--workspace', wsC, '--operator', '--confirm-rebind']));
const quiet = async (ms) => { await sleep(ms); };
await t('worker: revoked binding => a queued message is NOT dispatched, no outbound is sent, both stay durable; resumes when re-attached', async () => {
  const mid = 'f'.repeat(63) + '1'; const obId = 'ab'.repeat(16);
  C.ib().put({ id: mid, type: 'dm', from: SENDER.hex, to: C.hex, body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'envC1', correlationId: 'convC', receipts: false, text: 'held-by-binding' }), wrap_created_at: 1 }, { route: 'live' });
  C.ib().stage(mid, 'classified'); C.ib().stage(mid, 'queued', { verdict: { wake: true, kind: 'a2a.message', skill: '', inReplyTo: '', noReply: false } });
  C.ib().outboxPut({ id: obId, kind: 'plain-msg', to: SENDER.hex, convId: 'convC', msgId: mid, body: JSON.stringify({ text: 'out-held-by-binding' }) });
  assert.equal(okj(idcli(['revoke', '--id', C.id, '--operator'])).state, 'revoked');
  start(C, 'worker'); await quiet(8000);
  assert.equal(C.turns().length, 0, 'no turn was started for a revoked identity'); assert.equal(C.ib().get(mid).state, 'queued', 'the message stays pending (durable)');
  const ob = C.ib().outboxGet(obId); assert.equal(ob.state, 'pending'); assert.equal(ob.attempts, 0, 'no outbound send was attempted'); assert.ok(!ob.claimToken);
  const st = JSON.parse(readFileSync(join(inboxRootFor(C.state_root), 'worker-status.json'), 'utf-8')); assert.ok(JSON.stringify(st).includes('binding_revoked'), 'the hold is visible in the worker status');
  reattachC(); await quiet(7000); assert.equal(textSeen(C, 'held-by-binding'), 0, 'a worker that STARTED while revoked never adopts the re-attached binding (restart required)');
  assert.ok(JSON.stringify(JSON.parse(readFileSync(join(inboxRootFor(C.state_root), 'worker-status.json'), 'utf-8'))).includes('binding_restart_required'), 'the hold says a restart is required');
  await stop(C, 'worker'); start(C, 'worker'); await waitFor(() => textSeen(C, 'held-by-binding') === 1, 40000); assert.equal(textSeen(C, 'held-by-binding'), 1);
});
await t('daemon: a revoked binding => the next DM is neither persisted nor acknowledged and no turn starts; after re-attach + restart it arrives exactly once', async () => {
  const n0 = C.ib().list().length; assert.equal(okj(idcli(['revoke', '--id', C.id, '--operator'])).state, 'revoked');
  start(C, 'daemon'); await sleep(3500);
  assert.equal(sendTo(C.hex, 'daemon-held-text').status, 0); await quiet(8000);
  assert.equal(recsWith(C, 'daemon-held-text').length, 0, 'nothing persisted while revoked'); assert.equal(C.ib().list().length, n0); assert.equal(textSeen(C, 'daemon-held-text'), 0);
  reattachC(); await stop(C, 'daemon'); start(C, 'daemon');
  await waitFor(() => textSeen(C, 'daemon-held-text') === 1, 60000); await sleep(2500); assert.equal(textSeen(C, 'daemon-held-text'), 1); assert.equal(recsWith(C, 'daemon-held-text').length, 1);
});
await t('worker: a rebind of the identity to ANOTHER native session stops this worker\'s dispatch (restart required); legacy roots are unaffected', async () => {
  okj(idcli(['attach', '--id', C.id, '--adapter', 'claude-headless', '--native-ref', 'native-C-other', '--workspace', wsC, '--operator', '--confirm-rebind']));
  const before = C.turns().length; assert.equal(sendTo(C.hex, 'after-rebind-text').status, 0); await quiet(9000);
  assert.equal(C.turns().length, before, 'the old worker no longer dispatches for a rebound identity'); assert.equal(textSeen(C, 'after-rebind-text'), 0);
  const L = join(ROOT, 'legacy-root'); mkdirSync(join(L, '.claude/agent'), { recursive: true }); assert.deepEqual(bindingGate(L, null), { ok: true, pin: null }, 'no binding.json => legacy behaviour');
});

console.log('\n-- revoked / unknown / mismatched binding never falls back --');
await t('bridge: revoked binding holds the delivery (nothing sent to ANY session); unknown pubkey holds; mismatched session holds', async () => {
  const SESS = join(ROOT, 'sessions'); mkdirSync(SESS, { recursive: true });
  const FAKE_INBOX = join(ROOT, 'courier-inbox.jsonl'); const FAKE_LOG = join(ROOT, 'courier.log'); const FAKE_CTL = join(ROOT, 'courier.ctl');
  Object.assign(process.env, { A2A_BRIDGE_DIR: BRIDGE_DIR, A2A_SESSIONS_DIR: SESS, FAKE_INBOX, FAKE_LOG, FAKE_CTL, A2A_CLAUDE_BIN: join(HERE, 'lib/fake-courier.mjs') });
  mkdirSync(BRIDGE_DIR, { recursive: true }); writeFileSync(join(BRIDGE_DIR, 'bridge.json'), JSON.stringify({ courier: { bin: join(HERE, 'lib/fake-courier.mjs'), timeoutSec: 10 }, backoffSec: [0.05], maxDeliveryAttempts: 3 }));
  const put = (pid, name, sessionId) => writeFileSync(join(SESS, `${pid}.json`), JSON.stringify({ pid, sessionId, name, status: 'idle', cwd: '/x', kind: 'interactive' }));
  put(process.pid, 'session-A', 'native-A');
  const store = new BridgeStore(BRIDGE_DIR); const br = new Bridge({ store, supervise: false });
  const now = new Date().toISOString();
  // A is healthy and registered to ITS session; B is registered to the same live session process but its binding gets revoked; U has no registry entry
  store.mutateRegistry((r) => { r.sessions[A.hex] = { project: A.state_root, pid: process.pid, sessionId: 'native-A', receiverClass: 'bypass', registeredAt: now }; r.sessions[B.hex] = { project: B.state_root, pid: process.pid, sessionId: 'native-A', receiverClass: 'bypass', registeredAt: now }; });
  const mk = (n, pubkey, project) => { const msgId = n.toString(16).padStart(64, 'd'); const x = store.putDelivery({ msgId, pubkey, project, peer: SENDER.hex, kind: 'a2a.message' }); return x.rec; };
  const sentTo = () => (existsSync(FAKE_INBOX) ? readFileSync(FAKE_INBOX, 'utf-8').trim().split('\n').filter(Boolean).length : 0);
  // inboxes must hold an open record for the delivery to be considered: reuse a real queued record on each profile
  const queueRec = (P, n) => { const id = n.toString(16).padStart(64, 'd'); P.ib().put({ id, type: 'dm', from: SENDER.hex, to: P.hex, body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: `e${n}`, text: 'x' }), wrap_created_at: 1 }, { route: 'live' }); P.ib().stage(id, 'classified'); P.ib().stage(id, 'queued', { verdict: { wake: true, kind: 'a2a.message' } }); P.ib().stage(id, 'dispatched'); };
  // B is bound to native-B but registered with native-A's session: mismatch -> hold
  const dB = (queueRec(B, 1), mk(1, B.hex, B.state_root));
  await br.deliver(dB); let cur = store.getDelivery(dB.key); assert.equal(cur.state, 'pending'); assert.equal(cur.waitingFor, 'binding_session_mismatch'); assert.equal(sentTo(), 0, 'nothing was sent to the live session');
  // revoke B: still held, still nothing sent
  okj(idcli(['revoke', '--id', B.id, '--operator'])); await br.deliver(store.getDelivery(dB.key)); cur = store.getDelivery(dB.key); assert.equal(cur.waitingFor, 'binding_revoked'); assert.equal(sentTo(), 0);
  // unknown pubkey (no registry entry): held as not_registered, never routed
  const U = 'e'.repeat(64); const dU = mk(2, U, A.state_root); await br.deliver(dU); cur = store.getDelivery(dU.key); assert.equal(cur.state, 'pending'); assert.equal(sentTo(), 0);
  // A (bound to native-A, registered to native-A) IS delivered, to session-A only
  const dA = (queueRec(A, 3), mk(3, A.hex, A.state_root)); await br.deliver(dA); assert.equal(store.getDelivery(dA.key).state, 'delivered'); assert.equal(sentTo(), 1);
  br.stopped = true;
});

console.log(`\n${passed} passed, ${failed} failed`);
killAll(); process.exit(failed ? 1 : 0);
