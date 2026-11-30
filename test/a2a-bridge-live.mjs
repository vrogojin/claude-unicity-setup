// a2a-bridge-live.mjs — LIVE acceptance gate for the per-host bridge. Nothing here is faked:
//   * private relay (mini-relay speaking real NIP-01/NIP-17), two throwaway Nostr identities
//   * the REAL bridge process supervising the receiver's REAL sphere-daemon + a2a-worker
//   * the REAL courier (claude -p, cheapest model) delivering the pointer through Claude Code cross-session messaging
//   * a DISPOSABLE receiver: a real, idle Claude Code session (streaming headless, entrypoint sdk-cli) that is woken by
//     the pointer, reads the message with a2a-session.mjs and answers it — we never inject anything into it
// Pass/fail is judged on the receiver's own answer arriving back at the sender, correlated, plus the timing targets.
//
//   node test/a2a-bridge-live.mjs [--count 20] [--receiver-mode default|bypassPermissions] [--class auto|bypass|prompting]
//                                 [--model haiku] [--out DIR] [--timeout 120]
// Exit: 0 passed · 1 a check failed · 3 claude unavailable
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { BridgeStore } from '../lib/a2a-bridge-lib.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const a = process.argv.slice(2); const opt = (k, d) => { const i = a.indexOf(`--${k}`); return i >= 0 ? a[i + 1] : d; };
const COUNT = Number(opt('count', 20)); const RMODE = opt('receiver-mode', 'default'); const CLASS = opt('class', 'auto'); const MODEL = opt('model', 'haiku');
const OUT = opt('out', null); const TMO = Number(opt('timeout', 120)) * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const claudeOk = spawnSync('claude', ['--version'], { encoding: 'utf-8' });
if (claudeOk.status !== 0) { console.error('BLOCKER: `claude` CLI not available — live gate NOT passed'); process.exit(3); }
const ROOT = mkdtempSync(join(tmpdir(), 'a2a-bridge-live-')); const procs = new Set();
const killAll = () => { for (const p of procs) { try { p.kill('SIGTERM'); } catch {} } };
process.on('exit', () => { killAll(); try { rmSync(ROOT, { recursive: true, force: true }); } catch {} });
process.on('SIGINT', () => process.exit(130));

const PORT = 19900 + Math.floor(Math.random() * 90); const RELAY = `ws://127.0.0.1:${PORT}`;
const BR = join(ROOT, 'bridge'); mkdirSync(BR, { recursive: true });
const env0 = { ...process.env, NODE_PATH: join(REPO, 'node_modules'), TEAM_SPHERE_HELPER: join(REPO, 'lib/sphere-helper.mjs'), A2A_BRIDGE_DIR: BR };
const relay = spawn('node', [join(HERE, 'lib/mini-relay.mjs'), '--port', String(PORT), '--store', join(ROOT, 'relay.json')], { stdio: 'ignore' }); procs.add(relay);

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
writeFileSync(join(BR, 'bridge.json'), JSON.stringify({ courier: { model: MODEL } }));

// ---- disposable receiver: a real idle Claude Code session ----
const sessionsDir = join(process.env.HOME, '.claude', 'sessions');
const before = new Set(readdirSync(sessionsDir));
const allow = `Bash(node ${join(REPO, 'lib/a2a-session.mjs')}:*)`;
const recv = spawn('claude', ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--model', MODEL, '--no-session-persistence',
  '--setting-sources', 'project', '--strict-mcp-config', '--permission-mode', RMODE, ...(RMODE === 'default' ? ['--allowedTools', allow] : [])],
  { cwd: join(ROOT, 'receiver'), stdio: ['pipe', 'pipe', 'pipe'], env: { ...env0, A2A_BRIDGE_DIR: BR } });
procs.add(recv); const rlog = []; let rbuf = ''; let rexit = null; let rerr = '';
recv.stdout.on('data', (d) => { rbuf += d; let i; while ((i = rbuf.indexOf('\n')) >= 0) { rlog.push(rbuf.slice(0, i)); rbuf = rbuf.slice(i + 1); if (rlog.length > 400) rlog.shift(); } });
recv.stderr.on('data', (d) => { if (rerr.length < 3000) rerr += d; }); recv.on('exit', (c, sg) => { rexit = { code: c, signal: sg, at: new Date().toISOString() }; });
let rpid = null;
for (let i = 0; i < 100 && !rpid; i++) { await sleep(150); for (const f of readdirSync(sessionsDir)) if (!before.has(f) && /^\d+\.json$/.test(f)) { try { const j = JSON.parse(readFileSync(join(sessionsDir, f), 'utf-8')); if (j.pid === recv.pid || j.entrypoint === 'sdk-cli') rpid = j.pid; } catch {} } }
if (!rpid) { console.error('BLOCKER: the disposable receiver session did not register'); process.exit(3); }
const rname = JSON.parse(readFileSync(join(sessionsDir, `${rpid}.json`), 'utf-8')).name;

// ---- register with the bridge (starts the real bridge detached) and start the sender's intake daemon ----
const reg = spawnSync('node', [join(REPO, 'lib/a2a-bridge.mjs'), 'register', '--project', R.project, '--pid', String(rpid), '--receiver-class', CLASS], { encoding: 'utf-8', env: env0 });
if (reg.status !== 0) { console.error('register failed:', reg.stderr); process.exit(1); }
const sd = spawn('node', [join(REPO, 'lib/sphere-daemon.mjs'), 'start', '--project', S.project, '--live', '--interval', '5'], { env: S.env, stdio: 'ignore' }); procs.add(sd);
const brStatus = () => JSON.parse(spawnSync('node', [join(REPO, 'lib/a2a-bridge.mjs'), 'status', '--json'], { encoding: 'utf-8', env: env0 }).stdout || '{}');
for (let i = 0; i < 120; i++) { const st = brStatus(); const ch = Object.values(st.bridge?.alive ? (JSON.parse(readFileSync(join(BR, 'bridge-status.json'), 'utf-8')).sessions || {}) : {})[0]; if (ch?.daemon?.pid && ch?.worker?.pid) break; await sleep(250); }
await sleep(4000);                                   // let both daemons subscribe
console.log(`receiver session "${rname}" (pid ${rpid}, ${RMODE}), bridge class=${CLASS}, relay ${RELAY}`);

const ibS = new Inbox(inboxRootFor(S.project)); const ibR = new Inbox(inboxRootFor(R.project)); const store = new BridgeStore(BR);
const msecs = (a2, b) => (a2 && b ? Date.parse(b) - Date.parse(a2) : null);
const rows = [];
async function exchange(i) {
  const tok = randomBytes(5).toString('hex'); const want = `ACK-${tok.toUpperCase()}`;
  const text = `CHALLENGE:${tok} — answer with exactly the single word ${want} (uppercase token above prefixed by ACK-), nothing else.`;
  const t0 = Date.now();
  const r = spawnSync('node', [join(REPO, 'lib/a2a-send.mjs'), '--project', S.project, '--to', R.hex, '--text', text], { encoding: 'utf-8', env: S.env });
  const sj = JSON.parse(r.stdout || '{}'); const row = { i, ok: false, want, sendStatus: r.status, relayAccepted: sj.relayAccepted };
  if (!sj.relayAccepted) { row.err = 'send_failed'; return row; }
  const ob = () => S.env && new Inbox(inboxRootFor(S.project)).outboundGet(sj.id);
  let rec = null; const dead = Date.now() + TMO;
  while (Date.now() < dead) {
    rec = ibR.list((x) => { try { return JSON.parse(x.body).id === sj.id; } catch { return false; } })[0];
    const rep = ibS.list((x) => { try { const b = JSON.parse(x.body); return b.kind === 'a2a.reply' && b.inReplyTo === sj.id; } catch { return false; } })[0];
    if (rec && rep) { row.reply = rep; break; }
    await sleep(100);
  }
  if (!rec) { row.err = 'never_reached_receiver_spool'; return row; }
  for (let k = 0; k < 100 && ibR.get(rec.id).state !== 'replied'; k++) await sleep(100);          // the reply reaches the sender a moment before the worker stamps `replied`
  rec = ibR.get(rec.id);
  const d = store.listDeliveries((x) => x.msgId === rec.id)[0] || {};
  const ans = (() => { try { return JSON.parse(readFileSync(join(inboxRootFor(R.project), 'session-answers', `${rec.id}.json`), 'utf-8')); } catch { return null; } })();
  const out = ob(); const sentAt = out?.stages?.publish_attempted;
  row.t = { sendToIntakeMs: msecs(sentAt, rec.receivedAt), intakeToDispatchMs: msecs(rec.receivedAt, rec.stages?.dispatched), courierMs: d.courierMs ?? null, dispatchToDeliveredMs: msecs(rec.stages?.dispatched, d.deliveredAt),
    deliveredToReadMs: msecs(d.deliveredAt, rec.sessionReadAt), sendToReadMs: msecs(sentAt, rec.sessionReadAt), readToAnswerMs: msecs(rec.sessionReadAt, ans?.repliedAt), sendToReplyMs: row.reply ? msecs(sentAt, row.reply.receivedAt) : null, wallMs: Date.now() - t0 };
  row.attempts = d.attempts; row.cls = d.lastClass; row.state = rec.state;
  const body = row.reply ? JSON.parse(row.reply.body) : null;
  row.replyText = body?.text; row.correlated = body?.correlationId === sj.id || body?.inReplyTo === sj.id;
  row.ok = !!row.reply && row.correlated && String(body.text).includes(want) && rec.state === 'replied';
  if (!row.reply) row.err = 'no_reply'; else if (!row.ok) row.err = !String(body.text).includes(want) ? 'wrong_answer' : 'uncorrelated_or_state';
  return row;
}
const pct = (arr, p) => { const v = arr.filter((x) => x != null).sort((x, y) => x - y); if (!v.length) return null; return v[Math.min(v.length - 1, Math.ceil(p * v.length) - 1)]; };
const stat = (k, subset = rows) => { const v = subset.map((r) => r.t?.[k]); return { n: v.filter((x) => x != null).length, p50: pct(v, 0.5), p95: pct(v, 0.95), max: pct(v, 1) }; };

for (let i = 1; i <= COUNT; i++) { const row = await exchange(i); rows.push(row); process.stdout.write(`  #${String(i).padStart(2)} ${row.ok ? 'ok ' : 'FAIL'} ${row.err || ''} intake=${row.t?.sendToIntakeMs}ms courier=${row.t?.courierMs}ms read=${row.t?.sendToReadMs}ms reply=${row.t?.sendToReplyMs}ms class=${row.cls}\n`); }
// a short burst while the receiver is busy handling the previous one
const burst = await Promise.all([1, 2, 3].map((n) => exchange(1000 + n))); const burstOk = burst.every((r) => r.ok);

const warm = rows.slice(1);
const summary = { when: new Date().toISOString(), receiver: { entrypoint: 'sdk-cli (disposable, idle between messages)', mode: RMODE, model: MODEL }, bridgeClass: CLASS, count: COUNT, passed: rows.filter((r) => r.ok).length, burst: { n: 3, passed: burst.filter((r) => r.ok).length },
  cold: rows[0]?.t, warm: { sendToIntakeMs: stat('sendToIntakeMs', warm), courierMs: stat('courierMs', warm), dispatchToDeliveredMs: stat('dispatchToDeliveredMs', warm), deliveredToReadMs: stat('deliveredToReadMs', warm), sendToReadMs: stat('sendToReadMs', warm), sendToReplyMs: stat('sendToReplyMs', warm) },
  all: { sendToIntakeMs: stat('sendToIntakeMs'), sendToReadMs: stat('sendToReadMs') }, classUsed: [...new Set(rows.map((r) => r.cls))], retriedDeliveries: rows.filter((r) => r.attempts > 1).length };
const checks = {
  allExchangesCorrectAndCorrelated: rows.every((r) => r.ok), burstAllCorrect: burstOk,
  durableIntakeP95Le2s: (summary.all.sendToIntakeMs.p95 ?? Infinity) <= 2000,
  observedWakeP95Le15s: (summary.all.sendToReadMs.p95 ?? Infinity) <= 15000,
  noDuplicateReplies: new Set(ibS.list((x) => { try { return JSON.parse(x.body).kind === 'a2a.reply'; } catch { return false; } }).map((x) => JSON.parse(x.body).inReplyTo)).size === ibS.list((x) => { try { return JSON.parse(x.body).kind === 'a2a.reply'; } catch { return false; } }).length,
};
summary.checks = checks; summary.passedAll = Object.values(checks).every(Boolean);
console.log(JSON.stringify(summary, null, 1));
if (OUT) {
  mkdirSync(OUT, { recursive: true });
  const redact = (r) => ({ i: r.i, ok: r.ok, err: r.err, state: r.state, cls: r.cls, attempts: r.attempts, correlated: r.correlated, t: r.t });
  writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 1)); writeFileSync(join(OUT, 'timings.json'), JSON.stringify({ rows: rows.map(redact), burst: burst.map(redact) }, null, 1));
  try { writeFileSync(join(OUT, 'bridge.log'), readFileSync(join(BR, 'bridge.log'), 'utf-8').replace(/[0-9a-f]{64}/g, (m) => m.slice(0, 10) + '…')); } catch {}
}
// receiver diagnostics (local only; never contains peer text — pointers carry none): was the disposable session alive, what did it do last?
const hist = {}; const last = [];
for (const l of rlog) { try { const e = JSON.parse(l); hist[e.type + (e.subtype ? ':' + e.subtype : '')] = (hist[e.type + (e.subtype ? ':' + e.subtype : '')] || 0) + 1; if (e.type === 'result' || e.type === 'system' || e.type === 'rate_limit_event') last.push(JSON.stringify(e).slice(0, 400)); } catch {} }
summary.receiverDiag = { exited: rexit, events: hist, lastResultish: last.slice(-4), stderr: rerr.slice(0, 600) };
if (!summary.passedAll) console.log('RECEIVER DIAGNOSTICS', JSON.stringify(summary.receiverDiag, null, 1));
if (OUT) writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 1));
spawnSync('node', [join(REPO, 'lib/a2a-bridge.mjs'), 'stop'], { env: env0 });
process.exit(summary.passedAll ? 0 : 1);
