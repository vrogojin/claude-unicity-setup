// a2a-codex-bridge.test.mjs — bridge-side lifecycle of the interactive Codex wake: registration (owner gate, fail-closed probe, the ONE --peers
// parser through both entry points, no mutation on a refused call), supervisor retirement (one mechanism for unregister / inactive binding / rebind /
// a moved registration, A -> B -> A), unregister retraction, the courier loop leaving harness records alone, doctor. Hermetic (fake App Server,
// fake process spawner, injected monotonic clock).
//
//   node test/a2a-codex-bridge.test.mjs
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2acb-')); const BR = join(TMP, 'bridge'); mkdirSync(BR, { recursive: true });
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
Object.assign(process.env, { A2A_BRIDGE_DIR: BR, A2A_IDENTITY_ROOT: join(TMP, 'identities'), TEAM_SPHERE_HELPER: join(REPO, 'lib/sphere-helper.mjs'), A2A_UNREGISTER_WAIT_SEC: '2' }); delete process.env.CODEX_THREAD_ID;
const { Inbox, inboxRootFor } = await import('../lib/a2a-inbox.mjs');
const { BridgeStore, nativeOf, fenceOf } = await import('../lib/a2a-bridge-lib.mjs');
const { Bridge, registerClaudeTx, unregisterTx } = await import('../lib/a2a-bridge.mjs');
const { SessionAdapter } = await import('../lib/a2a-adapters/session.mjs');
const { registerCodex, replaceJson } = await import('../lib/a2a-codex-register.mjs');
const { IdentityStore } = await import('../lib/a2a-identity.mjs');
const D = await import('../lib/a2a-codex-delivery.mjs');
const { CodexRpc } = await import('../lib/a2a-codex-rpc.mjs');
const { parsePeers, samePeers } = await import('../lib/a2a-peers.mjs');
const { startFakeAppServer, shortSocketDir } = await import('./lib/fake-app-server.mjs'); const SOCKD = shortSocketDir('a2acb-');

let failed = 0; let passed = 0; let seq = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { new BridgeStore().mutateRegistry((g) => { g.sessions = {}; }); await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 6).join('\n        ')}`); } }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)); const tick = () => new Promise((r) => setImmediate(() => setImmediate(r)));
const hex = (n) => createHash('sha256').update(`codex-bridge-test|${n}`).digest('hex'); const iso = () => new Date().toISOString();
const T1 = '01a23da9-1878-7880-b4bf-31bfad54d212'; const T2 = '01a23da9-6c04-7c82-b105-e9fe27696e2b'; const KA = 'a'.repeat(64); const KB = 'b'.repeat(64);
const run = (cmd, args, env = {}) => new Promise((resolve) => { const p = spawn(cmd, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] }); let out = ''; let err = ''; p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err += d; }); p.on('close', (code) => resolve({ status: code, stdout: out, stderr: err })); });
const bridge = (...a) => run('node', [join(REPO, 'lib/a2a-bridge.mjs'), ...a]);
function mkProject() {
  const base = join(TMP, `p${++seq}`); const project = join(base, 'project'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true }); const selfHex = hex(`self-${seq}`);
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + selfHex, private_key_hint: 'never-copied' }));
  return { base, project, selfHex, socket: join(SOCKD, `s${seq}.sock`), cfgFile: join(project, '.claude/agent/a2a-wake.json'), ib: new Inbox(inboxRootFor(project)) };
}
const server = (P, o = {}) => startFakeAppServer({ socket: P.socket, threads: { [T1]: {}, [T2]: {}, 'thread-ephemeral': { ephemeral: true } }, ...o });
const setBinding = (P, b) => writeFileSync(join(P.project, '.claude/agent/binding.json'), JSON.stringify({ id: P.selfHex, state: 'active', epoch: 1, native_ref: T1, adapter: 'codex-cli', ...b }));
const reg = () => readFileSync(join(BR, 'registry.json'), 'utf-8'); const entry = (P) => new BridgeStore().entryFor(P.selfHex);
const cfg = (P) => (existsSync(P.cfgFile) ? readFileSync(P.cfgFile, 'utf-8') : null);
const register = (P, ...a) => bridge('register', '--harness', 'codex', '--project', P.project, '--thread-id', T1, '--socket', P.socket, '--no-start', ...a);
const wake = (P, ...a) => run('bash', [join(REPO, 'claude_conf/hooks/a2a-wake.sh'), 'enable', '--harness', 'codex-session', '--thread-id', T1, '--socket', P.socket, '--no-services', ...a], { CLAUDE_PROJECT_DIR: P.project });
new BridgeStore().mutateRegistry(() => {});   // the registry file exists from here on (so "unchanged" can be compared byte for byte)
console.log('a2a-codex-bridge');

// ---------------- registration ----------------
await t('register --harness codex: verified against the daemon; writes the registry entry (no key material) and the codex-session wake config; prints an MCP block that survives a hostile project path', async () => {
  const P = mkProject(); const srv = await server(P);
  try {
    const r = await register(P); assert.equal(r.status, 0, r.stderr); const out = JSON.parse(r.stdout);
    assert.deepEqual({ ...entry(P), registeredAt: 0 }, { harness: 'codex', project: P.project, threadId: T1, socket: P.socket, codexVersion: '0.163.0', registeredAt: 0 });
    assert.ok(!reg().includes('private') && !reg().includes('never-copied')); assert.equal(nativeOf(entry(P)), T1);
    const c = JSON.parse(cfg(P)); assert.equal(c.harness, 'codex-session'); assert.equal(c.enabled, true); assert.equal(c.peers, undefined); assert.equal(out.peers, 'unchanged');
    assert.match(out.mcpConfig, /^\[mcp_servers\.a2a\]\ncommand = ".*"\nargs = \[".*a2a-mcp\.mjs", "--project", ".*"\]\ndefault_tools_approval_mode = "approve"\nenv = \{ A2A_BRIDGE_DIR = ".*" \}$/);
    assert.ok(srv.calls.every((x) => x.notification || ['initialize', 'thread/loaded/list', 'thread/read'].includes(x.method)), 'registration only probes');
    const st = await bridge('status', '--json'); const row = JSON.parse(st.stdout).sessions.find((x) => x.project === P.project); assert.equal(row.live, true); assert.equal(row.receiverClass, `codex:${T1.slice(0, 8)}`);
    const Q = mkProject(); Q.project = Q.project.replace(/project$/, 'pro"ject\\x'); mkdirSync(join(Q.project, '.claude/agent'), { recursive: true }); writeFileSync(join(Q.project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + Q.selfHex }));
    const rq = await bridge('register', '--harness', 'codex', '--project', Q.project, '--thread-id', T2, '--socket', P.socket, '--no-start'); assert.equal(rq.status, 0, rq.stderr);
    assert.ok(JSON.parse(rq.stdout).mcpConfig.includes(JSON.stringify(Q.project)), 'the path is a TOML/JSON string, not raw text');
  } finally { await srv.stop(); }
});
await t('I11 register fails closed and changes NOTHING: daemon down, thread not loaded, ephemeral thread, unpinned version, no thread id, another wake worker enabled, unreadable wake config, an option for the wrong harness', async () => {
  const P = mkProject(); const before = () => JSON.stringify([reg(), cfg(P)]); const b0 = before();
  const refused = async (p, re) => { const r = await p; assert.notEqual(r.status, 0, r.stdout); assert.match(r.stderr, re); assert.equal(before(), b0, `mutated on: ${r.stderr.trim().slice(0, 80)}`); };
  await refused(register(P), /codex_daemon_unreachable/);
  const srv = await server(P);
  try {
    await refused(bridge('register', '--harness', 'codex', '--project', P.project, '--thread-id', 'thread-not-loaded', '--socket', P.socket, '--no-start'), /session_not_loaded/);
    await refused(bridge('register', '--harness', 'codex', '--project', P.project, '--thread-id', 'thread-ephemeral', '--socket', P.socket, '--no-start'), /thread_is_ephemeral/);
    await refused(bridge('register', '--harness', 'codex', '--project', P.project, '--socket', P.socket, '--no-start'), /cannot identify the Codex thread/);
    await refused(bridge('register', '--harness', 'gemini', '--project', P.project), /--harness codex\|claude/);
    await refused(bridge('register', '--project', P.project, '--peers', KA), /applies to --harness codex only/);
    srv.version = '0.173.0'; await refused(register(P), /not_pinned/); srv.version = '0.163.0';
    writeFileSync(P.cfgFile, '{"harness":'); const b1 = before(); { const r = await register(P); assert.equal(r.status, 2); assert.match(r.stderr, /not valid JSON/); assert.equal(before(), b1, 'a corrupt config is never treated as "no config" and overwritten'); }
    writeFileSync(P.cfgFile, JSON.stringify({ harness: 'claude', enabled: true, workspace: P.project })); const b2 = before(); { const r = await register(P); assert.equal(r.status, 2); assert.match(r.stderr, /already runs a claude wake worker/); assert.equal(before(), b2); }
    assert.equal((await register(P, '--replace')).status, 0);
    // the COMPLETE configuration the call would write is validated before the first write: a valid daemon probe does not excuse an invalid existing section
    for (const [bad, re] of [[{ workspace: 7 }, /unusable "workspace"/], [{ workspace: '/does/not/exist' }, /workspace does not exist/], [{ codexSession: { pollMs: -1 } }, /codexSession\.pollMs must be a positive number/], [{ codexSession: { model: 'x' } }, /codexSession\.model is refused/], [{ codexSession: [] }, /unusable "codexSession"/], [{ peers: ['zz'] }, /unusable "peers"/], [{ session: 'bad key!' }, /session must match/]]) {
      new BridgeStore().mutateRegistry((g) => { delete g.sessions[P.selfHex]; }); writeFileSync(P.cfgFile, JSON.stringify(bad)); const b3 = before(); const r = await register(P); assert.equal(r.status, 2, JSON.stringify(bad)); assert.match(r.stderr, re); assert.equal(before(), b3, `mutated on ${JSON.stringify(bad)}`); assert.equal(entry(P), null);
    }
    rmSync(P.cfgFile);
    // the registry is damaged WHILE the daemon is probed (after the first check): judged again under the registry lock, never rewritten as if it were empty
    { const st = new BridgeStore(); st.mutateRegistry((g) => { g.sessions['c'.repeat(64)] = { project: '/other', pid: 1, sessionId: 's' }; }); const regFile2 = join(BR, 'registry.json'); const keep = reg();
      srv.gate['thread/loaded/list'] = async () => { writeFileSync(regFile2, '{"sessions":'); };
      const r = await registerCodex({ 'thread-id': T1, socket: P.socket, 'no-start': true }, P.project, st, { waitWorkerGone: async () => ({ gone: true }), ensureBridgeRunning: async () => ({}), libDir: join(REPO, 'lib') });
      srv.gate = {}; assert.match(r.error, /registry\.json is not valid JSON/); assert.equal(readFileSync(regFile2, 'utf-8'), '{"sessions":', 'not replaced by a registry without the other entries'); assert.equal(cfg(P), null); writeFileSync(regFile2, keep); st.mutateRegistry((g) => { delete g.sessions['c'.repeat(64)]; }); }
    // ownership is lost WHILE the daemon is probed: judged again under the registry lock, nothing written
    { const Q = mkProject(); setBinding(Q, {}); const st = new BridgeStore(); const b0 = reg(); srv.gate['thread/loaded/list'] = async () => { setBinding(Q, { state: 'revoked' }); };
      const r = await registerCodex({ 'thread-id': T1, socket: P.socket, 'no-start': true }, Q.project, st, { waitWorkerGone: async () => ({ gone: true }), ensureBridgeRunning: async () => ({}), libDir: join(REPO, 'lib') });
      srv.gate = {}; assert.match(r.error, /not active or is bound to another session/); assert.equal(reg(), b0); assert.equal(cfg(Q), null); }
    // LOST UPDATE: another registration (or an operator) changes the wake configuration WHILE this one probes the daemon. This call omitted --peers, so its own
    // snapshot says "no allowlist change" - at commit, under the registry lock, the configuration is no longer the one it validated: refused, the other's list stays
    { const Q = mkProject(); writeFileSync(Q.cfgFile, JSON.stringify({ peers: [KA] })); const st = new BridgeStore(); const b0 = reg(); const theirs = JSON.stringify({ version: 1, enabled: true, harness: 'codex-session', workspace: Q.project, peers: [KB] });
      srv.gate['thread/loaded/list'] = async () => { writeFileSync(Q.cfgFile, theirs); };
      const r = await registerCodex({ 'thread-id': T2, socket: P.socket, 'no-start': true }, Q.project, st, { waitWorkerGone: async () => ({ gone: true }), ensureBridgeRunning: async () => ({}), libDir: join(REPO, 'lib') });
      srv.gate = {}; assert.match(r.error, /changed while this registration was probing/); assert.equal(cfg(Q), theirs, 'the concurrent allowlist is not overwritten from a stale snapshot'); assert.equal(reg(), b0);
      // ... and when the registry cannot be written after the configuration was replaced, the configuration is put back (no half registration)
      const real = st._replaceDurable.bind(st); st._replaceDurable = (f, d) => { if (f === st.regFile) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return real(f, d); };
      const r2 = await registerCodex({ 'thread-id': T2, socket: P.socket, 'no-start': true }, Q.project, st, { waitWorkerGone: async () => ({ gone: true }), ensureBridgeRunning: async () => ({}), libDir: join(REPO, 'lib') });
      assert.match(r2.error, /could not write the bridge registry \(ENOSPC\); the wake configuration was put back, this registration did not happen/); assert.deepEqual(JSON.parse(cfg(Q)), JSON.parse(theirs)); assert.equal(reg(), b0);
      // a SUCCESSOR published its configuration between this call's failed registry write and its rollback: the rollback (under the registry lock) sees a file
      // that is not the one this call published and leaves it alone - it neither restores the old allowlist over it nor claims that nothing is registered
      const successor = JSON.stringify({ version: 1, enabled: true, harness: 'codex-session', workspace: Q.project, peers: [KA, KB] });
      st._replaceDurable = (f, d) => { if (f === st.regFile) { writeFileSync(Q.cfgFile, successor); throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); } return real(f, d); };
      const r3 = await registerCodex({ 'thread-id': T2, socket: P.socket, 'no-start': true }, Q.project, st, { waitWorkerGone: async () => ({ gone: true }), ensureBridgeRunning: async () => ({}), libDir: join(REPO, 'lib') });
      assert.match(r3.error, /changed by someone else meanwhile and was left as it is/); assert.ok(!/nothing is registered/.test(r3.error)); assert.equal(cfg(Q), successor);
      // no configuration existed before: the rollback removes the one this call published
      const N = mkProject(); st._replaceDurable = (f, d) => { if (f === st.regFile) throw Object.assign(new Error('EIO'), { code: 'EIO' }); return real(f, d); };
      const r4 = await registerCodex({ 'thread-id': T2, socket: P.socket, 'no-start': true }, N.project, st, { waitWorkerGone: async () => ({ gone: true }), ensureBridgeRunning: async () => ({}), libDir: join(REPO, 'lib') });
      assert.match(r4.error, /the wake configuration was put back, this registration did not happen/); assert.equal(cfg(N), null); assert.equal(reg(), b0); st._replaceDurable = real;
      // the configuration becomes unreadable while the daemon is probed: refused at commit, left as it is
      srv.gate['thread/loaded/list'] = async () => { writeFileSync(N.cfgFile, '{"peers":'); };
      const r5 = await registerCodex({ 'thread-id': T2, socket: P.socket, 'no-start': true }, N.project, st, { waitWorkerGone: async () => ({ gone: true }), ensureBridgeRunning: async () => ({}), libDir: join(REPO, 'lib') });
      srv.gate = {}; assert.match(r5.error, /changed while this registration was probing/); assert.equal(cfg(N), '{"peers":'); assert.equal(reg(), b0); rmSync(N.cfgFile);
      // a directory fsync failing after the configuration was replaced: the registration stands and SAYS that the write is not confirmed durable
      const r6 = await registerCodex({ 'thread-id': T2, socket: P.socket, 'no-start': true }, N.project, st, { waitWorkerGone: async () => ({ gone: true }), ensureBridgeRunning: async () => ({}), libDir: join(REPO, 'lib'), syncDir: () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); } });
      assert.equal(r6.out.registered, true); assert.match(r6.out.warning, /directory fsync failed after the configuration was replaced \(EIO\)/); assert.equal(entry(N).threadId, T2); assert.equal(JSON.parse(cfg(N)).harness, 'codex-session');
      st.mutateRegistry((g) => { delete g.sessions[N.selfHex]; });
      // the rollback is serialized with every registration (registry lock), reports when it is not confirmed durable, and every publication carries its own token
      { const R = mkProject(); writeFileSync(R.cfgFile, JSON.stringify({ peers: [KA] })); let locks = 0; const wl = st.ib.withLock.bind(st.ib); st.ib.withLock = (n, f, o2) => { if (n === 'registry') locks++; return wl(n, f, o2); };
        st._replaceDurable = (f, d) => { if (f === st.regFile) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return real(f, d); };
        const r7 = await registerCodex({ 'thread-id': T2, socket: P.socket, 'no-start': true }, R.project, st, { waitWorkerGone: async () => ({ gone: true }), ensureBridgeRunning: async () => ({}), libDir: join(REPO, 'lib'), syncDir: () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); } });
        st._replaceDurable = real; st.ib.withLock = wl; assert.equal(locks, 2, 'the publication and the rollback each run under the registry lock'); assert.match(r7.error, /put back \(not confirmed durable/); assert.deepEqual(JSON.parse(cfg(R)), { peers: [KA] });
        const one = await registerCodex({ 'thread-id': T2, socket: P.socket, 'no-start': true }, R.project, st, { waitWorkerGone: async () => ({ gone: true }), ensureBridgeRunning: async () => ({}), libDir: join(REPO, 'lib') }); assert.equal(one.out.registered, true); const rev1 = JSON.parse(cfg(R)).rev;
        const two = await registerCodex({ 'thread-id': T2, socket: P.socket, 'no-start': true }, R.project, st, { waitWorkerGone: async () => ({ gone: true }), ensureBridgeRunning: async () => ({}), libDir: join(REPO, 'lib') }); assert.equal(two.out.registered, true); const rev2 = JSON.parse(cfg(R)).rev;
        assert.match(rev1, /^[0-9a-f]{16}$/); assert.notEqual(rev1, rev2, 'two registrations with identical inputs never publish identical bytes: a rollback cannot mistake a successor\'s publication for its own');
        st.mutateRegistry((g) => { delete g.sessions[R.selfHex]; }); } }
    // a directory fsync that fails AFTER the rename is a durability warning: the new configuration IS in place, so it is never reported (or rolled back) as "not written"
    { const f = join(P.base, 'cfg-sync.json'); writeFileSync(f, '{"old":1}'); const w = replaceJson(f, { now: 2 }, () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); });
      assert.equal(w.durable, false); assert.match(w.warning, /EIO/); assert.deepEqual(JSON.parse(readFileSync(f, 'utf-8')), { now: 2 }); assert.deepEqual(replaceJson(f, { now: 3 }), { durable: true }); }
    assert.ok(!readFileSync(join(REPO, 'lib/a2a-codex-register.mjs'), 'utf-8').includes('writeFileSync'), 'the wake config goes through the durable write primitives');
    // a registry that exists but cannot be parsed is not an empty registry: nothing is rewritten (the other agents' entries would be lost)
    const regFile = join(BR, 'registry.json'); const good = reg(); writeFileSync(regFile, '{"sessions":'); { const r = await register(P); assert.equal(r.status, 2); assert.match(r.stderr, /registry\.json is not valid JSON/); assert.equal(readFileSync(regFile, 'utf-8'), '{"sessions":'); } writeFileSync(regFile, good);
  } finally { await srv.stop(); }
});
await t('I2 register needs the native owner of an active binding: a revoked profile, or one bound to another thread, is refused before anything is written', async () => {
  const P = mkProject(); const srv = await server(P); const b0 = reg();
  try {
    setBinding(P, { state: 'revoked' }); let r = await register(P); assert.equal(r.status, 2); assert.match(r.stderr, /not active or is bound to another session/);
    setBinding(P, { native_ref: T2 }); r = await register(P); assert.equal(r.status, 2); assert.equal(reg(), b0); assert.equal(cfg(P), null);
    writeFileSync(join(P.project, '.claude/agent/binding.json'), '{broken'); r = await register(P); assert.equal(r.status, 2, 'a corrupt binding fails closed');
    setBinding(P, {}); assert.equal((await register(P)).status, 0);
  } finally { await srv.stop(); }
});
await t('--peers parser: omitted keeps, empty / malformed / mixed / stray comma / whitespace refuse the whole value, a valid list is canonical (one implementation)', () => {
  assert.deepEqual(parsePeers(undefined), { ok: true, peers: null });
  for (const bad of ['', ',', `${KA},`, `,${KA}`, `${KA},,${KB}`, ` ${KA}`, `${KA} `, `${KA}, ${KB}`, `${KA},xyz`, KA.slice(1), `${KA}0`, `${KA}\n`, 'all', '*']) { const r = parsePeers(bad); assert.equal(r.ok, false, JSON.stringify(bad)); assert.equal(r.peers, undefined); assert.match(r.error, /^--peers/); }
  assert.equal(parsePeers(7).ok, false); assert.equal(parsePeers(null).ok, false);
  assert.deepEqual(parsePeers(`${KA.toUpperCase()},${KB},${KA}`), { ok: true, peers: [KA, KB] });
  assert.equal(samePeers([KA, KB], [KB, KA, KA]), true); assert.equal(samePeers([KA], [KA, KB]), false); assert.equal(samePeers(undefined, []), true); assert.equal(samePeers(undefined, [KA]), false);
});
await t('I11 invalid --peers through BOTH entry points (a2a-bridge.mjs register, a2a-wake.sh enable --harness codex-session) is refused with the same verdict and mutates nothing; a valid value writes exactly the canonical list', async () => {
  const P = mkProject(); const srv = await server(P); const snap = () => JSON.stringify([reg(), cfg(P)]);
  try {
    const matrix = ['', ',', `${KA},`, `${KA},nothex`, ` ${KA}`, KA.slice(2)];
    for (const [label, call] of [['bridge', (v) => register(P, `--peers=${v}`)], ['wake.sh', (v) => wake(P, '--peers', v)]]) for (const v of matrix) {
      const b0 = snap(); const r = await call(v); assert.notEqual(r.status, 0, `${label} ${JSON.stringify(v)} accepted`); assert.equal(snap(), b0, `${label} ${JSON.stringify(v)} mutated state`); assert.match(r.stderr, /--peers/);
    }
    assert.equal(srv.calls.length, 0, 'a refused value never even probes the daemon');
    let r = await wake(P, '--peers', `${KB},${KA.toUpperCase()}`); assert.equal(r.status, 0, r.stderr); assert.deepEqual(JSON.parse(cfg(P)).peers, [KB, KA]); assert.equal(entry(P).threadId, T1);
    r = await wake(P); assert.equal(r.status, 0, r.stderr); assert.deepEqual(JSON.parse(cfg(P)).peers, [KB, KA], 'omitted: the configured list is kept');
  } finally { await srv.stop(); }
});
await t('I11 the allowlist of an ACTIVE registration cannot be changed: refused before any write (registry and config byte-identical); the same list or no option is fine; after unregister the new list is applied', async () => {
  const P = mkProject(); const srv = await server(P); const snap = () => JSON.stringify([reg(), cfg(P)]);
  try {
    assert.equal((await register(P, '--peers', KA)).status, 0); const b0 = snap();
    for (const v of [KB, `${KA},${KB}`]) { const r = await register(P, '--peers', v); assert.equal(r.status, 2); assert.match(r.stderr, /ACTIVE registration/); assert.equal(snap(), b0); }
    assert.equal((await register(P, '--peers', KA.toUpperCase())).status, 0); assert.deepEqual(JSON.parse(cfg(P)).peers, [KA]);
    // not registered, but a worker of this project still runs (a live lease): still active
    new BridgeStore().mutateRegistry((g) => { delete g.sessions[P.selfHex]; }); const lease = P.ib.acquireLease('a2a-main', 'worker:test', 60000); const b1 = snap();
    let r = await register(P, '--peers', KB); assert.equal(r.status, 2); assert.match(r.stderr, /ACTIVE registration/); assert.equal(snap(), b1);
    P.ib.releaseLease(lease);
    r = await register(P, '--peers', KB); assert.equal(r.status, 0, r.stderr); assert.deepEqual(JSON.parse(cfg(P)).peers, [KB]);
    // the generic `a2a-wake.sh allow-peer` (edit the list, then restart the worker) is not a second way in for this harness
    const b2 = snap(); r = await run('bash', [join(REPO, 'claude_conf/hooks/a2a-wake.sh'), 'allow-peer', KA, '--no-restart'], { CLAUDE_PROJECT_DIR: P.project });
    assert.equal(r.status, 2); assert.match(r.stderr, /does not apply to a codex-session registration/); assert.equal(snap(), b2); assert.equal(existsSync(`${P.cfgFile}.bak-allow-peer`), false);
  } finally { await srv.stop(); }
});
await t('register: a pubkey held by another interactive session (either harness) needs --takeover; one identity per Codex thread; a Claude register does not silently replace a Codex registration', async () => {
  const P = mkProject(); const Q = mkProject(); const srv = await server(P); const st = new BridgeStore();
  try {
    st.mutateRegistry((g) => { g.sessions[P.selfHex] = { project: P.project, pid: 1, sessionId: 'claude-sid', receiverClass: 'auto', registeredAt: iso() }; });
    let r = await register(P); assert.equal(r.status, 2); assert.match(r.stderr, /another interactive session \(claude\)/); assert.equal(entry(P).sessionId, 'claude-sid');
    assert.equal((await register(P, '--takeover')).status, 0); assert.equal(entry(P).harness, 'codex');
    r = await bridge('register', '--harness', 'codex', '--project', Q.project, '--thread-id', T1, '--socket', P.socket, '--no-start'); assert.equal(r.status, 2); assert.match(r.stderr, /already registered for another agent/); assert.equal(entry(Q), null);
    r = await bridge('register', '--harness', 'codex', '--project', P.project, '--thread-id', T2, '--socket', P.socket, '--no-start'); assert.equal(r.status, 2, 'moving to another thread is a takeover too'); assert.equal(entry(P).threadId, T1);
    const sess = join(TMP, 'sessions'); mkdirSync(sess, { recursive: true }); writeFileSync(join(sess, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: 'sid-x', name: 'n', status: 'idle', cwd: '/x' }));
    r = await run('node', [join(REPO, 'lib/a2a-bridge.mjs'), 'register', '--project', P.project, '--pid', String(process.pid), '--no-start', '--replace'], { A2A_SESSIONS_DIR: sess });
    assert.equal(r.status, 2); assert.match(r.stderr, /another interactive session \(codex\)/); assert.equal(entry(P).harness, 'codex');
  } finally { await srv.stop(); }
});

await t('I11 Claude register and unregister are ONE registry transaction each (entry + wake configuration): a Codex registration that commits at the moment either of them releases the registry lock keeps its own configuration - it is neither disabled by unregister nor overwritten by a stale Claude configuration', async () => {
  const P = mkProject(); const srv = await server(P); const deps = { waitWorkerGone: async () => ({ gone: true }), ensureBridgeRunning: async () => ({}), libDir: join(REPO, 'lib') };
  // a store whose registry lock, when released for the FIRST time, lets a Codex registration of the same identity in (the interleaving at the lock boundary)
  const intruding = () => { const st = new BridgeStore(); const real = st.mutateRegistry.bind(st); let done = null; st.mutateRegistry = (...a) => { const out = real(...a); if (!done) { done = registerCodex({ 'thread-id': T1, socket: P.socket, 'no-start': true, takeover: true, replace: true }, P.project, new BridgeStore(), deps); } return out; }; return { st, after: () => done }; };
  try {
    const me = { pid: process.pid, sessionId: 'claude-sid-1', name: 'claude' };
    assert.equal(registerClaudeTx(new BridgeStore(), { project: P.project, pk: P.selfHex, me, cls: 'auto' }).ok, true); assert.equal(JSON.parse(cfg(P)).harness, 'session'); assert.equal(entry(P).sessionId, 'claude-sid-1');
    // unregister, then (at its lock release) Codex registers
    let x = intruding(); const was = unregisterTx(x.st, P.project, P.selfHex); assert.equal(was.sessionId, 'claude-sid-1'); let r = await x.after(); assert.equal(r.out.registered, true, r.error);
    assert.equal(entry(P).harness, 'codex'); assert.deepEqual([JSON.parse(cfg(P)).harness, JSON.parse(cfg(P)).enabled], ['codex-session', true], 'not disabled by a second step of the unregister');
    // Claude re-registers (takeover), then (at its lock release) Codex registers again: the Codex configuration is the last one, whole
    x = intruding(); const rc = registerClaudeTx(x.st, { project: P.project, pk: P.selfHex, me, cls: 'auto', takeover: true, replace: true }); assert.equal(rc.ok, true); r = await x.after(); assert.equal(r.out.registered, true, r.error);
    assert.equal(entry(P).harness, 'codex'); assert.deepEqual([JSON.parse(cfg(P)).harness, JSON.parse(cfg(P)).enabled], ['codex-session', true], 'not overwritten by the Claude registration\'s configuration');
    // refusals of the Claude transaction change nothing (registry and configuration byte-identical)
    const snap = JSON.stringify([reg(), cfg(P)]); const no = registerClaudeTx(new BridgeStore(), { project: P.project, pk: P.selfHex, me, cls: 'auto', takeover: true }); assert.match(no.error, /already runs a codex-session wake worker/); assert.equal(JSON.stringify([reg(), cfg(P)]), snap);
    // a registry write that fails (ENOSPC) leaves the previous, enabled Codex configuration byte-identical and the registry untouched
    { const st = new BridgeStore(); const rd = st._replaceDurable.bind(st); st._replaceDurable = (f, d) => { if (f === st.regFile) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); return rd(f, d); };
      const bad = registerClaudeTx(st, { project: P.project, pk: P.selfHex, me, cls: 'auto', takeover: true, replace: true }); assert.match(bad.error, /could not write the bridge registry \(ENOSPC\); the wake configuration was put back/); assert.equal(JSON.stringify([reg(), cfg(P)]), snap); }
    const no2 = registerClaudeTx(new BridgeStore(), { project: P.project, pk: P.selfHex, me, cls: 'auto', replace: true }); assert.match(no2.error, /another interactive session \(codex\)/); assert.equal(JSON.stringify([reg(), cfg(P)]), snap);
  } finally { await srv.stop(); }
});

// ---------------- supervisor retirement (I10) ----------------
function supervised({ stubborn = false } = {}) {
  const procs = []; let pid = 70000; let now = 0;
  const b = new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false });
  b.mono = () => now; b.retireKillMs = 1000;
  b.spawn = (exe, args) => { const p = new EventEmitter(); p.pid = ++pid; p.kind = /daemon/.test(args[0]) ? 'daemon' : 'worker'; p.project = args[args.indexOf('--project') + 1]; p.signals = []; p.alive = true;
    p.kill = (sig = 'SIGTERM') => { p.signals.push(sig); if (p.alive && (sig === 'SIGKILL' || !stubborn)) { p.alive = false; setImmediate(() => p.emit('exit', 0)); } return true; };
    p.die = (code = 0) => { if (p.alive) { p.alive = false; p.emit('exit', code); } }; procs.push(p); return p; };
  return { b, procs, alive: () => procs.filter((p) => p.alive), advance: (ms) => { now += ms; }, pair: (pk) => b.children.get(pk) };
}
const setReg = (P, threadId) => new BridgeStore().mutateRegistry((g) => { if (threadId) g.sessions[P.selfHex] = { harness: 'codex', project: P.project, threadId, socket: P.socket, registeredAt: iso() }; else delete g.sessions[P.selfHex]; });
await t('I10 unregister then an immediate re-register: the old pair is retired, nothing new starts beside dying processes, SIGKILL only after the deadline (monotonic clock), then a FRESH pair', async () => {
  const P = mkProject(); const S = supervised({ stubborn: true }); setReg(P, T1);
  try {
    S.b.reconcile(); assert.equal(S.procs.length, 2); const old = S.pair(P.selfHex); assert.equal(old.native, T1);
    setReg(P, null); S.b.reconcile(); assert.equal(S.pair(P.selfHex), undefined); assert.equal(S.b.retiring.length, 1); assert.deepEqual(S.procs.map((p) => p.signals), [['SIGTERM'], ['SIGTERM']]);
    setReg(P, T1); for (let i = 0; i < 3; i++) { S.b.reconcile(); await tick(); } assert.equal(S.procs.length, 2, 'no replacement while the retired pair lives'); assert.equal(S.pair(P.selfHex), undefined);
    S.advance(999); S.b.reconcile(); assert.ok(S.procs.every((p) => !p.signals.includes('SIGKILL')), 'not before the deadline');
    S.advance(2); S.b.reconcile(); assert.ok(S.procs.slice(0, 2).every((p) => p.signals.includes('SIGKILL'))); await tick(); await tick();
    assert.equal(S.b.retiring.length, 0); assert.equal(S.procs.length, 4); const fresh = S.pair(P.selfHex); assert.notEqual(fresh, old); assert.equal(fresh.retiredAt, undefined); assert.equal(old.retiredAt !== undefined, true);
  } finally { S.b.stop(); setReg(P, null); }
});
await t('I10 A -> B -> A before the old processes exited: still one retirement, still no replacement until BOTH exited; the late exit of the second old process touches only its own pair; the replacement runs for A', async () => {
  const P = mkProject(); const S = supervised({ stubborn: true }); setReg(P, T1);
  try {
    S.b.reconcile(); const [d0, w0] = S.procs; const old = S.pair(P.selfHex);
    setReg(P, T2); S.b.reconcile(); assert.equal(S.b.retiring[0], old); const stamp = old.retiredAt;
    setReg(P, T1); S.b.reconcile(); await tick(); assert.equal(S.procs.length, 2, 'the registration came back to A: the retired pair is NOT revived and nothing starts beside it'); assert.equal(old.retiredAt, stamp, 'retirement is monotonic');
    d0.die(); await tick(); await tick(); assert.equal(S.procs.length, 2, 'one of two exited: still waiting'); assert.equal(S.b.retiring.length, 1);
    w0.die(); await tick(); await tick(); assert.equal(S.procs.length, 4); const cur = S.pair(P.selfHex); assert.equal(cur.native, T1); assert.notEqual(cur, old);
    const snap = JSON.stringify([cur.daemon.restarts, cur.worker.restarts, cur.daemon.pid, cur.worker.pid]);
    d0.emit('exit', 1); w0.emit('exit', 1); await tick();   // late / duplicate callbacks of the retired generation
    assert.equal(JSON.stringify([cur.daemon.restarts, cur.worker.restarts, cur.daemon.pid, cur.worker.pid]), snap); assert.equal(S.procs.length, 4, 'a retired pair is never restarted'); assert.equal(S.alive().length, 2);
  } finally { S.b.stop(); setReg(P, null); }
});
await t('I10 every retirement caller uses the one mechanism: revoked binding, rebind to another native session (registration dropped), a moved registration; a re-activated binding gets a fresh pair only after the old one is gone', async () => {
  const P = mkProject(); const S = supervised(); setReg(P, T1); setBinding(P, {});
  const calls = []; const real = S.b.retire.bind(S.b); S.b.retire = (pk, why) => { calls.push(why); return real(pk, why); };
  try {
    S.b.reconcile(); const first = S.pair(P.selfHex);
    setBinding(P, { state: 'revoked' }); S.b.reconcile(); assert.equal(S.pair(P.selfHex), undefined); assert.ok(first.retiredAt !== undefined); await tick(); await tick(); assert.equal(S.alive().length, 0);
    S.b.reconcile(); assert.equal(S.procs.length, 2, 'a non-active binding is never supervised');
    setBinding(P, {}); S.b.reconcile(); assert.equal(S.procs.length, 4); const second = S.pair(P.selfHex);
    setBinding(P, { native_ref: T2, epoch: 2 }); S.b.reconcile(); assert.equal(entry(P), null, 'the stale registration is dropped'); assert.ok(second.retiredAt !== undefined); await tick(); await tick();
    setReg(P, T2); S.b.reconcile(); const third = S.pair(P.selfHex); assert.equal(third.native, T2);
    setBinding(P, { native_ref: T1, epoch: 3 }); setReg(P, T1); S.b.reconcile(); assert.ok(third.retiredAt !== undefined, 'a registration that moved to another native owner retires the pair');
    assert.deepEqual(calls, ['no active registration', 'no active registration', 'registration moved to another native session']);
    assert.equal((String(Bridge.prototype.reconcile) + String(Bridge.prototype.ensure)).includes('children.delete'), false, 'no second way to drop a pair');
  } finally { S.b.stop(); setReg(P, null); }
});
await t('identity cleanup uses the same native-owner helper: a rebind drops a stale Codex registration (thread id) and leaves another owner\'s alone', () => {
  const P = mkProject(); setReg(P, T1); const ids = new IdentityStore(join(TMP, 'identities'));
  ids._dropStaleRegistration({ id: P.selfHex }, T2); assert.equal(entry(P).threadId, T1);
  ids._dropStaleRegistration({ id: P.selfHex }, T1); assert.equal(entry(P), null);
  assert.equal(nativeOf({ sessionId: 's' }), 's'); assert.equal(nativeOf({ harness: 'codex', threadId: 't', sessionId: 's' }), 't'); assert.equal(nativeOf(null), null); assert.equal(nativeOf({}), null);
});

// ---------------- harness switch on one delivery record ----------------
const claudePut = (P, id) => new BridgeStore().ensureDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: KA, kind: 'a2a.message', prompt: 'p' });   // what SessionAdapter.runTurn calls (no harness policy)
await t('harness switch, Codex -> Claude: only a record PROVEN not started (prepared, retracted) is restarted - as a clean Claude record the courier picks up; a Codex cycle whose pointer may still run OR whose turn started (it may still be working on what it read) is never restarted by the Claude path: vetoed, untouched, Claude reconcile says in progress (no requeue), the Claude turn ends unknown', async () => {
  const P = mkProject(); setReg(P, T1); const b = new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false }); const picked = []; b.deliver = (d) => { picked.push(d.msgId); return new Promise(() => {}); }; b.lastPrune = Date.now();
  try {
    const claude = () => new SessionAdapter({ deliveryTimeoutSec: 1 }, P.project, { project: P.project, selfHex: P.selfHex, inboxRoot: inboxRootFor(P.project), lib: join(REPO, 'lib') });
    for (const [n, state] of [[1, 'prepared'], [3, 'retracted']]) {
      const d = mkDelivery(P, n, state === 'retracted' ? 'accepted' : state); if (state === 'retracted') assert.ok(D.applyCodexEvent(new BridgeStore(), d.key, fenceOf(d.get()), 'retracted', { deleted: true }, { by: 'cycle' }).applied);
      { const ad = claude(); assert.deepEqual(ad.reconcile({ msgId: d.id }), { found: false, verified: true }, `${state}: nothing ran - safe to dispatch under Claude`); ad.close(); }
      const gen = d.get().gen; const put = claudePut(P, d.id); assert.equal(put.status, 'restarted', state); const r = d.get();
      assert.equal(r.state, 'pending'); assert.equal(r.gen, gen + 1); for (const k of ['harness', 'harnessKeys', 'threadId', 'cuid', 'nonceHash', 'readTurnId', 'submissionId', 'unresolved']) assert.equal(r[k], undefined, `${state}: ${k} left on the Claude record`);
      b.kick(); assert.ok(picked.includes(d.id), `${state}: the courier delivers the restarted record`); b.destBusy.clear(); b.active = 0; new BridgeStore().updateDelivery(d.key, (x) => { x.state = 'delivered'; return x; });
    }
    for (const [n, state] of [[4, 'intent'], [5, 'accepted'], [2, 'started']]) {
      const d = mkDelivery(P, n, state); const before = JSON.stringify(d.get()); const put = claudePut(P, d.id);
      assert.equal(put.restartVetoed, true, state); assert.equal(put.status, 'dup'); assert.equal(JSON.stringify(d.get()), before, `${state}: untouched`); b.kick(); assert.ok(!picked.includes(d.id));
      const ad = claude(); assert.deepEqual(ad.reconcile({ msgId: d.id }), { found: true, completed: false }, `${state}: worker recovery must not requeue it`);
      const res = await ad.runTurn({ prompt: 'p', msgId: d.id, meta: { peer: KA, kind: 'a2a.message' } }); ad.close(); assert.equal(res.status, 'timeout', state); assert.match(res.error, /unresolved or already running under the codex harness/); assert.equal(JSON.stringify(d.get()), before);
    }
  } finally { b.stop(); setReg(P, null); }
});
await t('harness switch, Claude -> Codex: a courier record met by the Codex adapter\'s policy restarts as a prepared Codex delivery; a plain Claude record met by the Claude path is not restarted for it (existing behaviour)', () => {
  const P = mkProject(); const id = hex(`cl-${seq}`); P.ib.put({ id, type: 'dm', from: KA, to: P.selfHex, body: '{}', wrap_created_at: 1 }, { route: 'live' });
  const first = claudePut(P, id); assert.equal(first.status, 'new'); assert.equal(first.rec.harness, undefined); assert.equal(claudePut(P, id).status, 'dup');
  const put = new BridgeStore().ensureDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: KA, kind: 'a2a.message', prompt: 'p', harness: D.codexPolicy(T1) });
  assert.equal(put.status, 'restarted'); assert.equal(put.rec.harness, 'codex'); assert.equal(put.rec.state, 'prepared'); assert.equal(put.rec.threadId, T1); assert.equal(put.rec.gen, first.rec.gen + 1);
});
await t('I10 a child `error` event after a successful spawn (a failed kill) is not exit evidence: the retired pair stays, nothing is started beside it', async () => {
  const P = mkProject(); const S = supervised({ stubborn: true }); setReg(P, T1);
  try {
    S.b.reconcile(); const [d0, w0] = S.procs; setReg(P, null); S.b.reconcile(); setReg(P, T1);
    d0.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' })); w0.emit('error', Object.assign(new Error('kill EPERM'), { code: 'EPERM' })); await tick(); S.b.reconcile(); await tick();
    assert.equal(S.procs.length, 2, 'no replacement: both old processes are still alive'); assert.equal(S.b.retiring.length, 1);
    d0.die(); w0.die(); await tick(); await tick(); assert.equal(S.procs.length, 4);
  } finally { S.b.stop(); setReg(P, null); }
});

// ---------------- courier loop, unregister, doctor ----------------
function mkDelivery(P, n, upto, srv) {
  const id = hex(`msg-${seq}-${n}`); P.ib.put({ id, type: 'dm', from: KA, to: P.selfHex, body: '{}', wrap_created_at: 1 }, { route: 'live' }); P.ib.stage(id, 'classified'); P.ib.stage(id, 'queued', { verdict: { wake: true, kind: 'a2a.message' } }); P.ib.stage(id, 'dispatched');
  const st = new BridgeStore(); let rec = st.ensureDelivery({ msgId: id, pubkey: P.selfHex, project: P.project, peer: KA, kind: 'a2a.message', prompt: 'p', harness: D.codexPolicy(T1) }).rec;
  const ev = (e, d) => { const a = D.applyCodexEvent(st, rec.key, fenceOf(rec), e, d, { by: 'cycle' }); assert.ok(a.applied, e); rec = a.rec; };
  if (upto !== 'prepared') { ev('intent', { nonceHash: 'd'.repeat(64) }); if (srv) srv.threads.get(T1).queue.push({ id: `sub-${n}`, clientUserMessageId: rec.cuid, input: [] }); }
  if (upto === 'accepted' || upto === 'started') ev('accepted', { submissionId: `sub-${n}` });
  if (upto === 'started') ev('read', { turnId: 'turn', nonceHash: 'd'.repeat(64) });
  return { id, key: rec.key, get: () => st.getDelivery(rec.key) };
}
await t('the Claude courier loop never touches a harness record: kick() and monitor() leave prepared / intent / accepted / delivered Codex deliveries byte-identical and start no courier', async () => {
  const P = mkProject(); setReg(P, T1); const ds = ['prepared', 'intent', 'accepted', 'started'].map((s, i) => mkDelivery(P, i, s));
  const b = new Bridge({ store: new BridgeStore(), log: () => {}, supervise: false }); const before = ds.map((d) => JSON.stringify(d.get()));
  let couriers = 0; b.deliver = (d) => { if (d.project === P.project) couriers++; return new Promise(() => {}); }; b.lastPrune = Date.now();   // (retention is BridgeStore.prune, checked below)
  try {
    b.kick(); b.monitor(); await sleep(30); assert.equal(couriers, 0); assert.deepEqual(ds.map((d) => JSON.stringify(d.get())), before);
    // the shared retention pass: unresolved records are never candidates, and its bookkeeping on a started one keeps state, cycle and attempt token
    assert.equal(new BridgeStore().prune(0), 0); const core = (r) => JSON.stringify([r.state, r.inc, r.gen, r.tok, r.nonceHash, r.readTurnId, r.cuid]);
    assert.deepEqual(ds.map((d) => core(d.get())), before.map((x) => core(JSON.parse(x)))); assert.deepEqual(ds.slice(0, 3).map((d) => JSON.stringify(d.get())), before.slice(0, 3));
  }
  finally { b.stop(); setReg(P, null); }
});
await t('I5 unregister uses the adapter\'s retraction: only a daemon-confirmed deletion becomes `retracted`; deleted:false stays unresolved; a read delivery is not touched; a concurrent re-registration stops it before any delete', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false;
  const args = (guard) => ({ store: new BridgeStore(), pubkey: P.selfHex, threadId: T1, socket: P.socket, connect: () => CodexRpc.connect(P.socket), guard, sleep: () => Promise.resolve() });
  try {
    const a = mkDelivery(P, 1, 'accepted', srv); const b = mkDelivery(P, 2, 'intent', srv); const c = mkDelivery(P, 3, 'started'); const d = mkDelivery(P, 4, 'intent');
    let n = await D.retractAllQueued(args(() => false)); assert.deepEqual(n, { retracted: 0, started: 0, unknown: 0, held: 3, unreadable: 0 }); assert.equal(srv.deletes.length, 0); assert.deepEqual([a, b, d].map((x) => x.get().events.filter((e) => e.stage === 'claim').length), [0, 0, 0], 'the guard is judged inside the claim: a concurrent re-registration\'s worker never loses its attempt token to unregister');
    n = await D.retractAllQueued(args(() => true)); assert.deepEqual(n, { retracted: 2, started: 0, unknown: 1, held: 0, unreadable: 0 });
    assert.equal(a.get().state, 'retracted'); assert.equal(b.get().state, 'retracted', 'an unconfirmed add found in the queue is adopted, then deleted');
    assert.equal(c.get().state, 'started'); assert.equal(d.get().state, 'intent'); assert.ok(d.get().unknown, 'never queued as far as anyone can see: unknown, not retracted');
    const e = mkDelivery(P, 5, 'accepted', srv); srv.deleteMode = 'false';
    n = await D.retractAllQueued(args(() => true)); assert.equal(n.retracted, 0); assert.equal(e.get().state, 'accepted'); assert.ok(e.get().unknown);
    // the CLI: worker gone -> retraction -> rollback
    srv.deleteMode = null; setReg(P, T1); writeFileSync(P.cfgFile, JSON.stringify({ harness: 'codex-session', enabled: true }));
    const r = await bridge('unregister', '--project', P.project); assert.equal(r.status, 0, r.stderr); const out = JSON.parse(r.stdout);
    assert.equal(out.unregistered, true); assert.equal(out.codexPointers.retracted, 1); assert.equal(e.get().state, 'retracted'); assert.equal(entry(P), null); assert.equal(JSON.parse(cfg(P)).enabled, false);
  } finally { await srv.stop(); }
});
await t('I5 unregister: a delete that loses the race to the dequeue (deleted:false, item no longer queued, history lagging) is not a retraction', async () => {
  const P = mkProject(); const srv = await server(P); srv.autoStart = false; srv.deleteMode = 'raced'; srv.historyVisible = false;
  try {
    const f = mkDelivery(P, 1, 'accepted', srv);
    const n = await D.retractAllQueued({ store: new BridgeStore(), pubkey: P.selfHex, threadId: T1, socket: P.socket, connect: () => CodexRpc.connect(P.socket), guard: () => true, sleep: () => Promise.resolve() });
    assert.deepEqual(n, { retracted: 0, started: 0, unknown: 1, held: 0, unreadable: 0 }); assert.equal(f.get().state, 'accepted'); assert.ok(f.get().unknown); assert.equal(srv.threads.get(T1).queue.length, 0);
  } finally { await srv.stop(); }
});
await t('doctor: reports the Codex registration, a pointer queued for too long and a delivery of UNKNOWN outcome with the operator limitation; nothing is written', async () => {
  const P = mkProject(); writeFileSync(P.cfgFile, JSON.stringify({ version: 1, enabled: true, harness: 'codex-session', workspace: P.project, session: 'a2a-main', codexSession: {} }));
  const doctor = async () => JSON.parse((await run('node', [join(REPO, 'lib/a2a-doctor.mjs'), '--project', P.project, '--json'])).stdout); const codes = (r) => r.degraded.map((x) => x.code);
  let r = await doctor(); assert.equal(r.codexSession.registered, false); assert.ok(codes(r).includes('codex_session_not_registered'));
  setReg(P, T1); const old = mkDelivery(P, 1, 'accepted'); const unk = mkDelivery(P, 2, 'intent');
  const st = new BridgeStore(); st.updateDelivery(old.key, (x) => { x.acceptedAt = new Date(Date.now() - 600000).toISOString(); return x; }); D.applyCodexEvent(st, unk.key, fenceOf(unk.get()), 'unknown', { why: 'no_evidence' }, { by: 'cycle' });
  const snap = JSON.stringify([old.get(), unk.get(), reg()]);
  r = await doctor(); assert.deepEqual({ ...r.codexSession, oldestQueuedAgeS: 0 }, { registered: true, thread: T1.slice(0, 8), socket: P.socket, queuedNotStarted: 1, oldestQueuedAgeS: 0, outcomeUnknown: 1, unreadableRecords: 0 });
  assert.ok(codes(r).includes('codex_pointer_queued_not_started')); const u = r.degraded.find((x) => x.code === 'codex_delivery_outcome_unknown'); assert.match(u.fix, /never re-sent/); assert.match(u.detail, /no_evidence/);
  assert.equal(JSON.stringify([old.get(), unk.get(), reg()]), snap);
  writeFileSync(new BridgeStore().dpath(old.key), '{"key":'); r = await doctor(); assert.equal(r.codexSession.unreadableRecords, 1); assert.equal(r.codexSession.queuedNotStarted, 0); assert.ok(codes(r).includes('codex_delivery_records_unreadable'), 'a record that cannot be read is reported, not silently dropped from the picture');
  const un = await D.retractAllQueued({ store: new BridgeStore(), pubkey: P.selfHex, threadId: T1, socket: P.socket, connect: async () => { throw new Error('down'); }, guard: () => true }); assert.equal(un.unreadable, 1);
  // a deliveries directory that cannot be listed is named as such, with the error code (and is not confused with a missing identity or registration)
  { mkdirSync(join(P.base, 'br2')); writeFileSync(join(P.base, 'br2', 'deliveries'), 'not a directory');
    const r2 = JSON.parse((await run('node', [join(REPO, 'lib/a2a-doctor.mjs'), '--project', P.project, '--json'], { A2A_BRIDGE_DIR: join(P.base, 'br2') })).stdout);
    assert.equal(r2.codexSession.unreadableRecords, null); assert.match(r2.degraded.find((x) => x.code === 'codex_delivery_records_unreadable').detail, /cannot be listed \(ENOTDIR\)/); }
  setReg(P, null);
});

console.log(failed ? `\nFAILED (${passed} passed, ${failed} failed)` : `\nALL PASSED (${passed} passed, 0 failed)`);
process.exit(failed ? 1 : 0);
