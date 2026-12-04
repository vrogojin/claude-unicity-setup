// a2a-codex-session-live.mjs — OPT-IN LIVE acceptance gate for the interactive Codex wake (C2). NOT part of CI. Run live once on codex 0.163.0 (disposable home, one host).
//
// Mirrors test/a2a-bridge-live.mjs. Nothing here is faked: private relay (mini-relay), two throwaway Nostr identities, the REAL bridge supervising the
// receiver's REAL sphere-daemon + a2a-worker, a REAL `codex app-server` (pinned 0.163.0) on a private unix socket, and a real model turn per message.
// The receiver thread is created by THIS script with a priming turn (gate harness only — the product never calls thread/start or turn/start) and the
// a2a MCP server is injected with `-c mcp_servers.a2a.*` so no Codex config on this host is touched.
//
// SAFETY: it needs an explicit --codex-home DIR that YOU prepared as a DISPOSABLE CODEX_HOME (with a login copy). It never reads or writes ~/.codex,
// never touches live agents or identities, and everything else lives in a temp dir that is removed on exit.
//
//   node test/a2a-codex-session-live.mjs --i-understand-this-runs-real-codex-turns --codex-home /tmp/disposable-codex-home [--count 20] [--timeout 120] [--out DIR]
// Pass criteria (docs/a2a-codex-handoff.md C2): idle thread woken within ~10 s, 20/20 correlated relay-confirmed replies, one reply per message,
// burst while the human turn is busy delivered in order without interrupting. Exit: 0 passed · 1 a check failed · 3 codex unavailable / not confirmed.
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, cpSync, rmSync, mkdtempSync, existsSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { BridgeStore } from '../lib/a2a-bridge-lib.mjs';
import { wsConnect } from '../lib/a2a-ws.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const a = process.argv.slice(2); const opt = (k, d) => { const i = a.indexOf(`--${k}`); return i >= 0 ? a[i + 1] : d; };
const COUNT = Number(opt('count', 20)); const TMO = Number(opt('timeout', 120)) * 1000; const OUT = opt('out', null); const CHOME = opt('codex-home', null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!a.includes('--i-understand-this-runs-real-codex-turns') || !CHOME) { console.error('BLOCKER: pass --i-understand-this-runs-real-codex-turns and --codex-home <disposable CODEX_HOME>; refusing to run'); process.exit(3); }
if (!existsSync(CHOME) || CHOME === join(process.env.HOME || '', '.codex')) { console.error('BLOCKER: --codex-home must be an existing DISPOSABLE directory, not ~/.codex'); process.exit(3); }
const ver = spawnSync('codex', ['--version'], { encoding: 'utf-8' }); if (ver.status !== 0) { console.error('BLOCKER: `codex` CLI not available — live gate NOT passed'); process.exit(3); }
if (!/0\.163\.0/.test(ver.stdout)) { console.error(`BLOCKER: codex is ${ver.stdout.trim()}; the experimental queue API is gated to 0.163.0`); process.exit(3); }

const ROOT = mkdtempSync(join(tmpdir(), 'a2a-cs-live-')); const procs = new Set();
const killAll = () => { for (const p of procs) { try { p.kill('SIGTERM'); } catch {} } };
const PORT = 19900 + Math.floor(Math.random() * 90); const RELAY = `ws://127.0.0.1:${PORT}`; const BR = join(ROOT, 'bridge'); mkdirSync(BR, { recursive: true });
const env0 = { ...process.env, NODE_PATH: join(REPO, 'node_modules'), TEAM_SPHERE_HELPER: join(REPO, 'lib/sphere-helper.mjs'), A2A_BRIDGE_DIR: BR };
// the bridge (and the receiver daemon + worker it supervises) is detached: stop it on EVERY exit path, not only on success
process.on('exit', () => { try { spawnSync('node', [join(REPO, 'lib/a2a-bridge.mjs'), 'stop'], { env: env0, timeout: 20000 }); } catch {} killAll();
  // children (hooks the sender daemon spawned, Codex's MCP children) can still be writing for a moment after SIGTERM: wait, then remove twice
  for (let i = 0; i < 2; i++) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500); try { rmSync(ROOT, { recursive: true, force: true }); } catch {} } }); process.on('SIGINT', () => process.exit(130));
procs.add(spawn('node', [join(HERE, 'lib/mini-relay.mjs'), '--port', String(PORT), '--store', join(ROOT, 'relay.json')], { stdio: 'ignore' }));

function mkAgent(name) {
  const project = join(ROOT, name, 'project'); mkdirSync(join(project, '.claude/agent'), { recursive: true });
  cpSync(join(REPO, 'claude_conf/hooks'), join(project, '.claude/hooks'), { recursive: true });
  const id = JSON.parse(execFileSync('node', [join(REPO, 'lib/sphere-helper.mjs'), 'create-identity'], { encoding: 'utf-8', env: env0 }));
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify(id), { mode: 0o600 });
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ agent_nametag: name, owner_npub: '', group: { relays: [RELAY] } }));
  writeFileSync(join(project, '.claude/agent/daemon.json'), JSON.stringify({ relays: [RELAY], hooks: { on_dm: '.claude/hooks/on-dm.sh', on_group_message: '.claude/hooks/on-group-message.sh' } }));
  const env = { ...env0, CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json') };
  return { name, project, hex: id.public_key.slice(2), env, reg: (...x) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...x], { encoding: 'utf-8', env }) };
}
const S = mkAgent('sender'); const R = mkAgent('receiver');
R.reg('upsert-pending', '--pubkey', S.hex, '--name', 'sender', '--intro', 'hi'); R.reg('authorize', S.hex, 'chat');
S.reg('upsert-pending', '--pubkey', R.hex, '--name', 'receiver', '--intro', 'hi'); S.reg('authorize', R.hex, 'chat');

// ---- disposable Codex app-server on a private socket, a2a MCP injected by -c overrides ----
const SOCK = join(ROOT, 'as.sock'); const work = join(ROOT, 'receiver-work'); mkdirSync(work, { recursive: true });
const mcpArgs = JSON.stringify([join(REPO, 'lib/a2a-mcp.mjs'), '--project', R.project]);
// the MCP server must read the SAME bridge registry as `register` (A2A_BRIDGE_DIR), exactly like the block `register` prints
const srv = spawn('codex', ['app-server', '--listen', `unix://${SOCK}`, '-c', `mcp_servers.a2a.command="node"`, '-c', `mcp_servers.a2a.args=${mcpArgs}`, '-c', 'mcp_servers.a2a.default_tools_approval_mode="approve"',
  '-c', `mcp_servers.a2a.env={ A2A_BRIDGE_DIR = ${JSON.stringify(BR)} }`],
  { cwd: work, env: { ...process.env, CODEX_HOME: CHOME }, stdio: 'ignore' }); procs.add(srv);
for (let i = 0; i < 100 && !existsSync(SOCK); i++) await sleep(100);
if (!existsSync(SOCK)) { console.error('BLOCKER: codex app-server did not open its socket'); process.exit(3); }
// gate-harness client (NOT the product client): create the receiver thread with one priming turn so it is loaded and persistent
const ws = await wsConnect(SOCK); let nid = 1; const pend = new Map(); ws.onmessage = (t) => { const m = JSON.parse(t); if (m.id !== undefined && pend.has(m.id) && !m.method) { pend.get(m.id)(m); pend.delete(m.id); } };
const call = (method, params) => new Promise((res) => { const id = nid++; pend.set(id, res); ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params })); });
await call('initialize', { clientInfo: { name: 'gate', version: '0' }, capabilities: { experimentalApi: true } }); ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }));
const th = await call('thread/start', { cwd: work }); const THREAD = th.result?.thread?.id; if (!THREAD) { console.error('BLOCKER: thread/start failed', JSON.stringify(th).slice(0, 300)); process.exit(3); }
await call('turn/start', { threadId: THREAD, input: [{ type: 'text', text: 'Reply with the single word READY.', text_elements: [] }] }); await sleep(15000);   // priming turn (gate harness only)

// Codex 0.163.0 publishes the --listen path as a symlink into /tmp/codex-daemon-<uid>/; the product accepts an owner-checked symlink, so register the path as given.
const reg = spawnSync('node', [join(REPO, 'lib/a2a-bridge.mjs'), 'register', '--harness', 'codex', '--project', R.project, '--thread-id', THREAD, '--socket', SOCK], { encoding: 'utf-8', env: env0 });
if (reg.status !== 0) { console.error('register failed:', reg.stderr); process.exit(1); }
procs.add(spawn('node', [join(REPO, 'lib/sphere-daemon.mjs'), 'start', '--project', S.project, '--live', '--interval', '5'], { env: S.env, stdio: 'ignore' }));
for (let i = 0; i < 120; i++) { try { const ch = Object.values(JSON.parse(readFileSync(join(BR, 'bridge-status.json'), 'utf-8')).sessions || {})[0]; if (ch?.daemon?.pid && ch?.worker?.pid) break; } catch {} await sleep(250); }
await sleep(4000);
console.log(`receiver thread ${THREAD.slice(0, 8)}… on ${SOCK}, relay ${RELAY}`);

const ibS = new Inbox(inboxRootFor(S.project)); const ibR = new Inbox(inboxRootFor(R.project)); const msecs = (x, y) => (x && y ? Date.parse(y) - Date.parse(x) : null);
async function exchange(i) {
  const tok = randomBytes(5).toString('hex'); const want = `ACK-${tok.toUpperCase()}`;
  const text = `CHALLENGE:${tok} — answer with exactly the single word ${want}, nothing else.`; const t0 = Date.now();
  const r = spawnSync('node', [join(REPO, 'lib/a2a-send.mjs'), '--project', S.project, '--to', R.hex, '--text', text], { encoding: 'utf-8', env: S.env });
  const sj = JSON.parse(r.stdout || '{}'); const row = { i, ok: false, want, relayAccepted: sj.relayAccepted }; if (!sj.relayAccepted) { row.err = 'send_failed'; return row; }
  let rec = null; let rep = null; const dead = Date.now() + TMO;
  while (Date.now() < dead) {
    rec = ibR.list((x) => { try { return JSON.parse(x.body).id === sj.id; } catch { return false; } })[0];
    rep = ibS.list((x) => { try { const b = JSON.parse(x.body); return b.kind === 'a2a.reply' && b.inReplyTo === sj.id; } catch { return false; } })[0];
    if (rec && rep) break; await sleep(100);
  }
  if (!rec) { row.err = 'never_reached_receiver_spool'; return row; }
  rec = ibR.get(rec.id); const body = rep ? JSON.parse(rep.body) : null;
  const startedEv = (rec.events || []).find((e) => e.stage === 'started'); row.t = { sendToStartMs: msecs(new Inbox(inboxRootFor(S.project)).outboundGet(sj.id)?.stages?.publish_attempted, startedEv?.t),
    sendToReadMs: msecs(new Inbox(inboxRootFor(S.project)).outboundGet(sj.id)?.stages?.publish_attempted, rec.sessionReadAt), wallMs: Date.now() - t0 };
  row.correlated = body?.correlationId === sj.id || body?.inReplyTo === sj.id; row.ok = !!rep && row.correlated && String(body.text).includes(want);
  if (!rep) row.err = 'no_reply'; else if (!row.ok) row.err = 'wrong_answer_or_uncorrelated'; return row;
}
const rows = []; for (let i = 1; i <= COUNT; i++) { const r = await exchange(i); rows.push(r); console.log(`  #${i} ${r.ok ? 'ok' : 'FAIL'} ${r.err || ''} start=${r.t?.sendToStartMs}ms read=${r.t?.sendToReadMs}ms wall=${r.t?.wallMs}ms`); }
const burst = await Promise.all([1, 2, 3].map((n) => exchange(1000 + n)));
const replies = ibS.list((x) => { try { return JSON.parse(x.body).kind === 'a2a.reply'; } catch { return false; } });
const pct = (a) => a[Math.min(a.length - 1, Math.ceil(0.95 * a.length) - 1)] ?? Infinity;
const readLat = rows.slice(1).map((r) => r.t?.sendToReadMs).filter((x) => x != null).sort((x, y) => x - y);   // informational: includes the model's own think time
const lat = rows.slice(1).map((r) => r.t?.sendToStartMs).filter((x) => x != null).sort((x, y) => x - y);
const checks = { allCorrectAndCorrelated: rows.every((r) => r.ok), burstAllCorrect: burst.every((r) => r.ok), wakeP95Le10s: pct(lat) <= 10000,   // wake-to-turn-start (pointer sent -> started observed), expected ~3-4 s
  oneReplyPerMessage: new Set(replies.map((x) => JSON.parse(x.body).inReplyTo)).size === replies.length };
const summary = { when: new Date().toISOString(), codex: ver.stdout.trim(), count: COUNT, passed: rows.filter((r) => r.ok).length, burstPassed: burst.filter((r) => r.ok).length, checks, wakeToStartP95Ms: pct(lat), modelReadP95Ms: pct(readLat), passedAll: Object.values(checks).every(Boolean) };
console.log(JSON.stringify(summary, null, 1));
if (OUT) { mkdirSync(OUT, { recursive: true }); writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 1)); writeFileSync(join(OUT, 'timings.json'), JSON.stringify({ rows: rows.map((r) => ({ i: r.i, ok: r.ok, err: r.err, t: r.t })) }, null, 1)); }
spawnSync('node', [join(REPO, 'lib/a2a-bridge.mjs'), 'stop'], { env: env0 }); ws.close();
process.exit(summary.passedAll ? 0 : 1);
