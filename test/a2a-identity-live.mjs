// a2a-identity-live.mjs — LIVE gate for per-session identities: two DISPOSABLE identity profiles in a temp dir talk over the REAL testnet relay.
// No model, no worker, no existing identity/grant/daemon is touched (everything lives under a fresh temp dir; both daemons are ours and are
// killed by PID at the end; the temp dir, with both throwaway keys, is deleted).
//
//   node test/a2a-identity-live.mjs [--count N]     N messages A->B (default 2, max 5), plus 1 B->A to prove the reverse path
//   env A2A_LIVE_RELAY=wss://...   override the relay (default wss://nostr-relay.testnet.unicity.network)
//
// Checks: B's durable spool receives exactly N messages addressed to B; A's spool receives none of them (and only the 1 reverse message);
// the profiles have different keys; each message is relay-confirmed at the sender. Exit: 0 pass / 1 fail / 3 unavailable (relay or sphere-sdk).
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, cpSync, rmSync, mkdtempSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { connect } from 'node:tls';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { stateDirFor } from '../lib/sphere-daemon.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const argv = process.argv.slice(2); const ci = argv.indexOf('--count');
const COUNT = Math.max(1, Math.min(5, ci >= 0 ? parseInt(argv[ci + 1], 10) || 2 : 2));
const RELAY = process.env.A2A_LIVE_RELAY || 'wss://nostr-relay.testnet.unicity.network';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const unavailable = (m) => { console.error(`UNAVAILABLE: ${m}`); process.exit(3); };

// 1. is the relay reachable at all? (TLS connect only; nothing is sent)
const u = new URL(RELAY);
await new Promise((res) => { const s = connect({ host: u.hostname, port: Number(u.port) || 443, servername: u.hostname, timeout: 8000 }, () => { s.destroy(); res(); }); s.on('error', (e) => unavailable(`relay ${u.hostname} unreachable (${e.code || e.message})`)); s.on('timeout', () => unavailable(`relay ${u.hostname} connect timeout`)); });

const ROOT = mkdtempSync(join(tmpdir(), 'a2a-identity-live-')); const procs = [];
const cleanup = () => { for (const p of procs) { try { p.kill('SIGKILL'); } catch {} } for (const P of [globalThis.__A, globalThis.__B]) if (P) { try { rmSync(stateDirFor(P.state_root), { recursive: true, force: true }); } catch {} } try { rmSync(ROOT, { recursive: true, force: true }); } catch {} };
process.on('exit', cleanup);
const env0 = { ...process.env, NODE_PATH: join(REPO, 'node_modules'), TEAM_SPHERE_HELPER: join(REPO, 'lib/sphere-helper.mjs'), A2A_IDENTITY_ROOT: join(ROOT, 'identities'), A2A_BRIDGE_DIR: join(ROOT, 'bridge') };
delete env0.CLAUDE_CODE_MESSAGING_SOCKET;

// source project: only relays + hooks are inherited by the profiles (never a key, never a grant)
const SRC = join(ROOT, 'src'); mkdirSync(join(SRC, '.claude/agent'), { recursive: true }); cpSync(join(REPO, 'claude_conf/hooks'), join(SRC, '.claude/hooks'), { recursive: true });
writeFileSync(join(SRC, '.claude/agent/config.json'), JSON.stringify({ agent_nametag: '', owner_npub: '', group: { relays: [RELAY] } }));
writeFileSync(join(SRC, '.claude/agent/daemon.json'), JSON.stringify({ relays: [RELAY], hooks: { on_dm: '.claude/hooks/on-dm.sh', on_group_message: '.claude/hooks/on-group-message.sh' } }));
const create = (label, ref) => {
  const ws = join(ROOT, `ws-${label}`); mkdirSync(ws, { recursive: true });
  const r = spawnSync('node', [join(REPO, 'lib/a2a-identity.mjs'), 'create', '--adapter', 'claude-headless', '--native-ref', ref, '--workspace', ws, '--project', SRC], { encoding: 'utf-8', env: env0 });
  if (r.status === 3) unavailable(`cannot mint a keypair (${r.stderr.trim().split('\n').pop()})`);
  if (r.status !== 0) { console.error(r.stderr); process.exit(1); }
  const p = JSON.parse(r.stdout);
  const env = { ...env0, CLAUDE_PROJECT_DIR: p.state_root, AGENT_REGISTRY_FILE: join(p.state_root, '.claude/agent/agent-registry.json') };
  return { label, ...p, env, ws };
};
const A = create('live-a', 'live-A'); const B = create('live-b', 'live-B');
const reg = (P, peer) => { const run = (...a) => execFileSync('bash', [join(P.state_root, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: P.env }); run('upsert-pending', '--pubkey', peer.id, '--name', peer.label, '--intro', 'live gate'); run('authorize', peer.id, 'chat'); };
globalThis.__A = A; globalThis.__B = B;
reg(A, B); reg(B, A);
for (const P of [A, B]) writeFileSync(join(P.state_root, '.claude/agent/a2a-wake.json'), JSON.stringify({ version: 1, enabled: true, harness: 'claude', workspace: P.ws, session: `a2a-${P.id8}` }), { mode: 0o600 });   // classifier routes to the ledger; no worker runs
const daemon = (P) => { const c = spawn('node', [join(REPO, 'lib/sphere-daemon.mjs'), 'start', '--project', P.state_root, '--live', '--interval', '5'], { env: P.env, stdio: 'ignore', cwd: P.state_root }); procs.push(c); return c; };
daemon(A); daemon(B);
const ib = (P) => new Inbox(inboxRootFor(P.state_root));
const send = (from, to, text) => spawnSync('node', [join(REPO, 'lib/a2a-send.mjs'), '--project', from.state_root, '--to', to.id, '--text', text], { encoding: 'utf-8', env: from.env });

let failed = 0; const check = (name, ok, detail = '') => { console.log(`  ${ok ? '\x1b[32mPASS\x1b[0m' : '\x1b[31mFAIL\x1b[0m'} ${name}${ok ? '' : ' ' + detail}`); if (!ok) failed++; };
console.log(`LIVE identity gate on ${RELAY}: A=${A.id8} B=${B.id8} count=${COUNT}`);
check('two disposable profiles have different keys', A.id !== B.id);
await sleep(6000);   // let both daemons subscribe
const texts = []; for (let i = 1; i <= COUNT; i++) texts.push(`live-ab-${i}-${Date.now()}`);
for (const tx of texts) { const r = send(A, B, tx); let j = {}; try { j = JSON.parse(r.stdout); } catch {} check(`A->B "${tx.slice(0, 12)}…" relay-confirmed (exit 0, relayAccepted)`, r.status === 0 && j.relayAccepted === true, `exit ${r.status} ${r.stderr.split('\n')[0]}`); await sleep(1500); }
const rev = `live-ba-${Date.now()}`; const rr = send(B, A, rev); check('B->A reverse message relay-confirmed', rr.status === 0, `exit ${rr.status}`);
const has = (P, tx) => ib(P).list().filter((r) => { try { return JSON.parse(r.body).text === tx; } catch { return false; } }).length;
const deadline = Date.now() + 90000; while (Date.now() < deadline && !(texts.every((x) => has(B, x) === 1) && has(A, rev) === 1)) await sleep(1000);
for (const tx of texts) check(`B received "${tx.slice(0, 12)}…" exactly once`, has(B, tx) === 1, `count=${has(B, tx)}`);
check('A received the reverse message exactly once', has(A, rev) === 1, `count=${has(A, rev)}`);
await sleep(3000);
check('no message addressed to B ever reached A', texts.every((x) => has(A, x) === 0));
check('the reverse message did not reach B', has(B, rev) === 0);
console.log(failed ? `\nFAILED (${failed})` : '\nALL PASSED');
cleanup(); process.exit(failed ? 1 : 0);
