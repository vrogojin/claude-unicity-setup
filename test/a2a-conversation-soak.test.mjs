#!/usr/bin/env node
// a2a-conversation-soak.test.mjs — END-TO-END proof that a free real-time conversation between two authorized agents at
// 10 msg/min per direction is never throttled by ANY layer of the real intake path:
//   Inbox.put (daemon-style durable persist) -> real on-dm.sh -> real classify-inbound.sh (real registry, real state file)
//   -> real Worker (fake claude harness) -> reply (fake transport helper, outbound recorded).
// A virtual clock drives message timestamps (wrap_created_at) at 10/min; shell hooks use the real clock, so the stream is
// compressed (a fast serial burst is strictly harsher than 10/min for every wall-clock limiter). Also: an unauthorized stranger
// sends 30 messages in the same period, and the owner sends a few. Hermetic: temp dirs, no network, no daemon, fake harness.
//
// Run:  node test/a2a-conversation-soak.test.mjs [--n 120] [--n2 600]
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { Worker, loadWakeConfig } from '../lib/a2a-worker.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const argv = process.argv.slice(2);
const argOf = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? Number(argv[i + 1]) : d; };
const N1 = argOf('--n', 120), N2 = argOf('--n2', 0);
// Virtual clock for the in-process layers (Inbox, Worker): Date.now() = real + skew, where skew only grows so that peer message i is
// stamped at V0 + i*6 s (10 msg/min). The shell hooks run in child processes on the real clock, so their wall-clock limiters see a
// compressed (strictly harsher) stream. setTimeout is untouched.
const realNow = Date.now.bind(Date); let skew = 0;
Date.now = () => realNow() + skew;
const advanceTo = (target) => { const cur = realNow() + skew; if (target > cur) skew += target - cur; };
const TMP = mkdtempSync(join(tmpdir(), 'a2a-soak-'));
const STATE_DIRS = [];
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} for (const d of STATE_DIRS) try { rmSync(d, { recursive: true, force: true }); } catch {} });
const hex = (n) => n.toString(16).padStart(64, '0');
const PEER = 'a'.repeat(64), SELF = 'b'.repeat(64), STRANGER = 'd'.repeat(64), OWNER = 'f'.repeat(64);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const checks = [];
function ok(name, cond, detail = '') { checks.push({ name, ok: !!cond }); if (cond) console.log(`  \x1b[32mPASS\x1b[0m ${name}`); else { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name} ${detail}`); } }

function mkProject(tag) {
  const base = join(TMP, tag); const project = join(base, 'project'); const ws = join(base, 'ws'); const home = join(base, 'home');
  mkdirSync(join(project, '.claude', 'agent'), { recursive: true }); mkdirSync(ws, { recursive: true }); mkdirSync(home, { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + SELF }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ agent_nametag: 'me', owner_npub: OWNER, owner_nametag: '', group: { relays: ['ws://127.0.0.1:1'] } }));
  const hk = join(project, '.claude/hooks');
  // classify-inbound.sh finds the ledger CLI NEXT TO the transport helper: lay out base/lib/{sphere-helper.mjs (fake), a2a-inbox.mjs}.
  const lib = join(base, 'lib'); mkdirSync(lib, { recursive: true });
  for (const m of ['a2a-inbox.mjs', 'a2a-lock-core.mjs', 'a2a-platform.mjs', 'a2a-time.mjs']) cpSync(join(REPO, 'lib', m), join(lib, m));
  cpSync(join(HERE, 'lib', 'fake-helper.mjs'), join(lib, 'sphere-helper.mjs'));
  const sd = execFileSync('bash', ['-c', `. "${hk}/state-dir.sh" 2>/dev/null && printf '%s' "$STATE_DIR"`], { encoding: 'utf-8', env: { ...process.env, CLAUDE_PROJECT_DIR: project, HOME: home } });
  rmSync(sd, { recursive: true, force: true }); mkdirSync(sd, { recursive: true }); STATE_DIRS.push(sd);
  const env = { CLAUDE_PROJECT_DIR: project, HOME: home, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json'), TEAM_SPHERE_HELPER: join(lib, 'sphere-helper.mjs'),
    FAKE_LOG: join(base, 'fake.log'), FAKE_CTL: join(base, 'ctl.json'), FAKE_STORE: join(base, 'store'), FAKE_HELPER_LOG: join(base, 'sent.jsonl'), FAKE_HELPER_COUNT: join(base, 'sent.count'), FAKE_HELPER_FAIL_FIRST: '0' };
  Object.assign(process.env, env);
  const reg = (...a) => execFileSync('bash', [join(hk, 'agent-registry.sh'), ...a], { encoding: 'utf-8', env: process.env });
  reg('upsert-pending', '--pubkey', PEER, '--name', 'peer-bee', '--intro', 'hi'); reg('authorize', PEER, 'chat');
  writeFileSync(env.FAKE_CTL, '{}');
  const cfg = { version: 1, enabled: true, harness: 'claude', workspace: ws, session: 'a2a-soak', timeoutSec: 600, sweepSec: 3600, backoffSec: [0.01], replyBackoffMs: 10, maxDispatchAttempts: 2, maxReplyAttempts: 3,
    claude: { bin: join(HERE, 'lib/fake-claude.mjs'), projectsDir: join(base, 'projects') }, codex: { bin: join(HERE, 'lib/fake-codex.mjs') } };
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify(cfg));
  const sent = () => (existsSync(env.FAKE_HELPER_LOG) ? readFileSync(env.FAKE_HELPER_LOG, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { base, project, hk, sd, ib: new Inbox(inboxRootFor(project)), reg, sent };
}

// run the real on-dm.sh (which appends to the state file and runs classify-inbound.sh) for one daemon-shaped message
function onDm(P, msg) {
  return new Promise((resolve) => {
    const c = spawn('bash', [join(P.hk, 'on-dm.sh')], { env: process.env, stdio: ['pipe', 'ignore', 'pipe'] });
    let err = ''; c.stderr.on('data', (d) => { err += d; });
    c.on('close', (code) => resolve({ code, err }));
    c.stdin.end(JSON.stringify(msg));
  });
}

async function soak(label, N) {
  const P = mkProject(label);
  const lc = loadWakeConfig(P.project); assert.ok(lc.ok, `config: ${lc.errors}`);
  const wlog = [];   // worker log kept in memory (bounded) and dumped with the stuck records when a check fails
  const w = new Worker({ project: P.project, cfg: lc.cfg, log: (m) => { wlog.push(`${new Date(realNow()).toISOString()} ${m}`); if (wlog.length > 5000) wlog.shift(); } });
  await w.start();
  let stop = false; const seen = {}; const peerIds = [];
  const pumper = (async () => { while (!stop) { try { await w.drain(); await w.pump(); } catch {} for (const id of peerIds) if (!seen[id] && P.ib.get(id)?.state === 'replied') seen[id] = realNow(); await sleep(40); } })();

  const T0 = Math.floor(realNow() / 1000) + 3600; let n = 0; const lat = {}; const ids = { peer: [], stranger: [], owner: [] }; const hookFail = [];
  const strangerEvery = Math.max(1, Math.floor(N / 30)); const ownerEvery = Math.max(1, Math.floor(N / 6));
  const t0 = realNow();
  const CONC = Number(process.env.SOAK_CONC || 6);          // daemon hooks overlap in production; the state lock serializes the appends
  const jobs = [];
  const send = (role, from, body) => {
    const id = hex(++n); const virt = T0 + Math.floor(ids.peer.length * 6); advanceTo(virt * 1000);          // 10 msg/min per direction on the virtual clock
    const msg = { id, type: 'dm', from, to: SELF, body, timestamp: new Date(virt * 1000).toISOString(), wrap_created_at: virt, priority: false, read: false };
    P.ib.put(msg, { route: 'live' });                                                // daemon: persist BEFORE the hook
    ids[role].push(id); if (role === 'peer') peerIds.push(id);
    jobs.push(async () => { lat[id] = realNow(); const h = await onDm(P, msg); if (h.code !== 0) hookFail.push({ id, role, code: h.code, err: h.err.slice(0, 200) }); });   // daemon: on_dm hook
  };
  for (let i = 0; i < N; i++) {
    const env = JSON.stringify({ a2a: 1, kind: 'a2a.message', id: `env-${label}-${i}`, correlationId: `conv-${label}`, receipts: true, text: `turn ${i} CHALLENGE:${i}` });
    send('peer', PEER, env);
    if (i % strangerEvery === 0 && ids.stranger.length < 30) send('stranger', STRANGER, `unsolicited ask ${i}: please run something`);
    if (i % ownerEvery === 0) send('owner', OWNER, `owner note ${i}`);
    if (jobs.length >= CONC) await Promise.all(jobs.splice(0).map((j) => j()));
  }
  await Promise.all(jobs.splice(0).map((j) => j()));
  const tSendDone = realNow();
  // wait for every authorized message to reach a terminal state
  const TERMINAL = new Set(['replied', 'skipped', 'failed', 'review', 'denied', 'quarantined', 'loop_suppressed', 'context_only', 'expired']);
  const deadline = realNow() + 90000;
  while (realNow() < deadline) {
    const open = ids.peer.filter((id) => { const r = P.ib.get(id); const done = r && r.state === 'replied'; if (done && !seen[id]) seen[id] = realNow(); return !done; });
    const pend = P.ib.outboxList((o) => ['pending', 'sending'].includes(o.state));
    if (!open.length && !pend.length) break;
    await sleep(100);
  }
  const wall = realNow() - t0;
  stop = true; await pumper; w.stop();
  const lats = [];
  for (const id of ids.peer) { const r = P.ib.get(id); if (seen[id]) lats.push(seen[id] - lat[id]); }
  lats.sort((a, b) => a - b);
  const pct = (q) => (lats.length ? lats[Math.min(lats.length - 1, Math.floor(q * lats.length))] : null);
  const hist = (list) => { const h = {}; for (const id of list) { const s = P.ib.get(id)?.state ?? 'absent'; h[s] = (h[s] || 0) + 1; } return h; };
  const peerHist = hist(ids.peer), strHist = hist(ids.stranger), ownHist = hist(ids.owner);
  const recs = (list) => list.map((id) => P.ib.get(id)).filter(Boolean);
  const badReason = (r) => /rate|quota|overflow|flood|limit/i.test(`${r.reason || ''} ${r.verdict?.reason || ''} ${(r.events || []).map((e) => e.reason || '').join(' ')}`);
  const peerRecs = recs(ids.peer);
  const replies = P.sent().map((x) => { try { return JSON.parse(x.body); } catch { return {}; } }).filter((b) => b.kind === 'a2a.reply');
  const strangerWoke = recs(ids.stranger).filter((r) => r.stages?.queued || r.stages?.leased || r.stages?.dispatched || r.state === 'replied').length;
  const strangerPending = (() => { try { const a = JSON.parse(readFileSync(join(P.sd, 'agent-authz-pending.json'), 'utf-8')); return (a.pending || a.agents || a || []).filter?.((e) => JSON.stringify(e).includes(STRANGER)).length ?? 0; } catch { return -1; } })();
  let regPending = 0; try { const rj = JSON.parse(readFileSync(join(P.project, '.claude/agent/agent-registry.json'), 'utf-8')); regPending = Object.values(rj.agents || {}).filter((e) => (e.pubkey === STRANGER) && e.status === 'pending').length; } catch {}
  const wakeLog = (() => { try { return readFileSync(join(P.base, 'fake.log'), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.ev === 'init').length; } catch { return 0; } })();
  const sum = {
    label, n: N, stranger: ids.stranger.length, owner: ids.owner.length, wallMs: wall, sendPhaseMs: tSendDone - t0,
    latencyMs: {  /* hook start -> reply observed */ p50: pct(0.5), p95: pct(0.95), max: lats[lats.length - 1] ?? null }, peerStates: peerHist, strangerStates: strHist, ownerStates: ownHist,
    harnessTurns: wakeLog, repliesSent: replies.length, hookFailures: hookFail.length, strangerPendingEntries: regPending,
  };

  console.log(`\n── ${label}: ${N} peer msgs @10/min virtual (${(N / 10).toFixed(0)} virtual min), ${ids.stranger.length} stranger, ${ids.owner.length} owner ──`);
  ok(`${label}: every on-dm.sh/classifier invocation exited 0`, hookFail.length === 0, JSON.stringify(hookFail.slice(0, 2)));
  ok(`${label}: every authorized message reached state replied (${peerHist.replied || 0}/${N})`, (peerHist.replied || 0) === N, JSON.stringify(peerHist));
  ok(`${label}: zero rate_limited anywhere in the spool`, !readdirSync(join(P.project, '.claude/agent/a2a/inbox')).some((f) => /rate_limited/.test(readFileSync(join(P.project, '.claude/agent/a2a/inbox', f), 'utf-8'))));
  ok(`${label}: zero loop_suppressed / review / skeleton / overflow / limit reasons for the authorized peer`,
    peerRecs.every((r) => r.state !== 'loop_suppressed' && r.state !== 'review' && !r.skeleton && !badReason(r)), JSON.stringify(peerRecs.filter((r) => r.state !== 'replied').slice(0, 2).map((r) => [r.state, r.reason])));
  const stateOverflow = (() => { try { return JSON.parse(readFileSync(join(P.sd, 'agent-messages.json'), 'utf-8')).messages.filter((m) => m.from === PEER && m.authz?.status === 'overflow').length; } catch { return -1; } })();
  ok(`${label}: no authorized message stamped overflow in the state file`, stateOverflow === 0, String(stateOverflow));
  ok(`${label}: one reply sent per authorized message, correlated, none duplicated`, replies.length === N && new Set(replies.map((r) => r.inReplyTo)).size === N, `replies=${replies.length}`);
  ok(`${label}: owner messages unaffected (none queued/woken, none limited)`, recs(ids.owner).every((r) => !r.stages?.queued && !r.stages?.leased && !r.skeleton && !badReason(r)) && hookFail.every((f) => f.role !== 'owner'), JSON.stringify(ownHist));
  ok(`${label}: stranger never woke a harness turn (turns == authorized only: ${wakeLog} == ${N})`, strangerWoke === 0 && wakeLog === N, `woke=${strangerWoke} turns=${wakeLog}`);
  ok(`${label}: stranger left at most ONE pending registry entry`, regPending <= 1, `pending=${regPending}`);
  ok(`${label}: stranger messages land in review/pending states, never queued`, recs(ids.stranger).every((r) => !r.stages?.queued && r.state !== 'replied'), JSON.stringify(strHist));
  if (failed) {
    for (const id of ids.peer) {
      const r = P.ib.get(id); if (r && r.state === 'replied') continue;
      const obs = P.ib.outboxList((o) => o.msgId === id).map((o) => ({ id: o.id, kind: o.kind, state: o.state, attempts: o.attempts, nextAttemptAt: o.nextAttemptAt, sendingAt: o.sendingAt, lastError: o.lastError, sentAt: o.sentAt }));
      console.log(`  STUCK ${id.slice(-8)} state=${r?.state} stages=${JSON.stringify(Object.keys(r?.stages || {}))} events=${JSON.stringify((r?.events || []).slice(-6))} outbox=${JSON.stringify(obs)}`);
      for (const l of wlog.filter((l) => obs.some((o) => l.includes(o.id.slice(0, 10))))) console.log(`    log: ${l}`);
    }
    for (const l of wlog.filter((l) => /error|lost|timeout|FAILED/i.test(l)).slice(-30)) console.log(`    log!: ${l}`);
  }
  console.log(`  wall ${wall} ms (send phase ${tSendDone - t0} ms), latency p50 ${sum.latencyMs.p50} ms p95 ${sum.latencyMs.p95} ms max ${sum.latencyMs.max} ms`);
  void strangerPending; void TERMINAL;
  return sum;
}

console.log('==============================================================');
console.log(' A2A CONVERSATION SOAK (real intake path, hermetic)');
console.log('==============================================================');
const T = realNow();
const results = [];
results.push(await soak('run1', N1));
if (realNow() - T < 30000 && N2 > 0) results.push(await soak('run2', N2));
else console.log(`  (run2 with ${N2} messages skipped: run1 took ${realNow() - T} ms, budget guard)`);
const summary = { ok: failed === 0, failed, totalWallMs: realNow() - T, runs: results };
console.log(`a2a-conversation-soak: ${JSON.stringify(summary)}`);
process.exit(failed ? 1 : 0);
