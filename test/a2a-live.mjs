#!/usr/bin/env node
// a2a-live.mjs — LIVE acceptance gate: real Claude Code <-> real Codex over the real Sphere/Nostr
// transport code, on a PRIVATE relay (test/lib/mini-relay.mjs), with two throwaway identities and
// two disposable harness sessions. No stubs, no echo scripts, no human in the path after the trigger.
//
//   node test/a2a-live.mjs [--count N] [--burst N] [--dirs both|c2x|x2c] [--out DIR] [--port P] [--timeout S]
//   --burst N : also send N messages back-to-back to a BUSY receiver and report receipt time + idle→dispatch delay
//
// For each message: a FRESH random challenge is generated; the *sending* agent's real harness composes
// the message that carries it (one real model turn); it is published through the production send path
// (a2a-send → sphere-helper send-dm, relay-confirmed); the RECEIVING agent's daemon spools it, the
// classifier authorizes it, the worker wakes a real turn in the receiver's harness, the model answers
// (it must transform the fresh challenge — unguessable and unscriptable in advance); the reply returns
// as a correlated a2a.reply; the ORIGINATING agent's worker wakes a real turn of its own harness whose
// job is to read the reply — and the test checks that harness's own answer contains the expected value.
//
// PASS requires, per message: receiver answer == expected, reply correlation intact, the originating
// harness's delivery turn mentions the expected value, no duplicate replies. Exit 0 = gate passed,
// 1 = a check failed, 3 = a real harness is not available (gate NOT passed, exact blocker printed).
//
// Evidence written to --out: timings.json (raw), summary.md (p50/p95/max), messages.json (redacted
// per-message stage tables; ids truncated, no bodies except the benign challenge/answer).

import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync, readdirSync, copyFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = resolve(HERE, '..');
const argv = process.argv.slice(2); const opt = {};
for (let i = 0; i < argv.length; i += 2) opt[argv[i].replace(/^--/, '')] = argv[i + 1];
const COUNT = parseInt(opt.count || '3', 10); const BURST = parseInt(opt.burst || '0', 10); const DIRS = opt.dirs || 'both'; const PORT = parseInt(opt.port || String(18000 + Math.floor(Math.random() * 1000)), 10);
const TIMEOUT = parseInt(opt.timeout || '180', 10) * 1000;
const ROOT = mkdtempSync(join(tmpdir(), 'a2a-live-')); const OUT = resolve(opt.out || join(ROOT, 'evidence')); mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const procs = []; let exiting = false;
const cleanup = () => { if (exiting) return; exiting = true; for (const p of procs) { try { p.kill('SIGTERM'); } catch {} } };
process.on('exit', cleanup); process.on('SIGINT', () => { cleanup(); process.exit(130); });
const blocker = (m) => { console.error(`\nGATE NOT PASSED — BLOCKER: ${m}`); cleanup(); process.exit(3); };
const say = (m) => console.log(`[live ${new Date().toISOString().slice(11, 23)}] ${m}`);

// ---------------- preflight: real harnesses must exist and be logged in ----------------
const run = (cmd, args, o = {}) => spawnSync(cmd, args, { encoding: 'utf-8', timeout: 30000, ...o });
const cv = run('claude', ['--version']); if (cv.status !== 0) blocker('`claude` CLI not runnable');
const xv = run('codex', ['--version']); if (xv.status !== 0) blocker('`codex` CLI not runnable');
const xl = run('codex', ['login', 'status']); if (xl.status !== 0 || !/logged in/i.test(xl.stdout + xl.stderr)) blocker('codex is not logged in (`codex login status`)');
const VERSIONS = { claude: cv.stdout.trim(), codex: xv.stdout.trim() };
say(`harnesses: ${VERSIONS.claude} | ${VERSIONS.codex}`);

// ---------------- private relay ----------------
const relayUrl = `ws://127.0.0.1:${PORT}`;
const relay = spawn('node', [join(HERE, 'lib/mini-relay.mjs'), '--port', String(PORT), '--log', join(ROOT, 'relay.log')], { stdio: 'ignore' }); procs.push(relay);
await sleep(600);

// ---------------- two throwaway identities + projects ----------------
const env0 = { ...process.env, NODE_PATH: join(REPO, 'node_modules') + ':' + (process.env.NODE_PATH || ''), TEAM_SPHERE_HELPER: join(REPO, 'lib/sphere-helper.mjs') };
const newIdentity = () => JSON.parse(execFileSync('node', [join(REPO, 'lib/sphere-helper.mjs'), 'create-identity'], { encoding: 'utf-8', env: env0 }));
function mkAgent(name, harness) {
  const base = join(ROOT, name); const project = join(base, 'project'); const ws = join(base, 'workspace');
  mkdirSync(join(project, '.claude/agent'), { recursive: true }); mkdirSync(ws, { recursive: true });
  cpSync(join(REPO, 'claude_conf/hooks'), join(project, '.claude/hooks'), { recursive: true });
  const id = newIdentity(); writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify(id), { mode: 0o600 });
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ agent_nametag: name, owner_npub: '', owner_nametag: '', group: { relays: [relayUrl] } }));
  writeFileSync(join(project, '.claude/agent/daemon.json'), JSON.stringify({ relays: [relayUrl], hooks: { on_dm: '.claude/hooks/on-dm.sh', on_group_message: '.claude/hooks/on-group-message.sh' } }));
  return { name, harness, base, project, ws, id, hex: id.public_key.slice(2), npub: id.npub, env: { ...env0, CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json') } };
}
const A = mkAgent('claude-agent', 'claude'); const B = mkAgent('codex-agent', 'codex');
const reg = (ag, ...a) => execFileSync('bash', [join(ag.project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: ag.env });
for (const [me, peer] of [[A, B], [B, A]]) {            // mutual, scoped authorization: `chat` only
  reg(me, 'upsert-pending', '--pubkey', peer.hex, '--npub', peer.npub, '--name', peer.name, '--intro', 'live test peer');
  reg(me, 'authorize', peer.hex, 'chat');
  writeFileSync(join(me.project, '.claude/agent/a2a-wake.json'), JSON.stringify({
    version: 1, enabled: true, harness: me.harness, workspace: me.ws, session: `live-${me.harness}`, receipts: true, recordAnswers: true, timeoutSec: 150, peers: [peer.hex],
    claude: { model: opt['claude-model'] || undefined, maxBudgetUsd: 1 }, codex: {},
  }));
}
say(`relay ${relayUrl}; identities: ${A.name}=${A.hex.slice(0, 8)}… ${B.name}=${B.hex.slice(0, 8)}…`);

// ---------------- start daemons + workers (real, as an operator would) ----------------
function start(ag, what, args) {
  const log = join(ag.base, `${what}.log`);
  const p = spawn('node', args, { env: ag.env, stdio: ['ignore', 'pipe', 'pipe'] }); procs.push(p);
  const out = []; p.stdout.on('data', (d) => out.push(d)); p.stderr.on('data', (d) => out.push(d));
  p.on('exit', () => writeFileSync(log, Buffer.concat(out)));
  ag.logs = ag.logs || {}; ag.logs[what] = { p, out, log }; return p;
}
for (const ag of [A, B]) {
  start(ag, 'daemon', [join(REPO, 'lib/sphere-daemon.mjs'), 'start', '--project', ag.project, '--live', '--interval', '5']);
  start(ag, 'worker', [join(REPO, 'lib/a2a-worker.mjs'), 'run', '--project', ag.project]);
}
const statusOf = (ag) => { try { return JSON.parse(readFileSync(join(ag.project, '.claude/agent/a2a/worker-status.json'), 'utf-8')); } catch { return null; } };
for (let i = 0; i < 60; i++) { if ([A, B].every((ag) => statusOf(ag)?.adapter?.ok && existsSync(join(ag.project, '.claude/agent/a2a')))) break; await sleep(500); if (i === 59) blocker(`workers not ready: ${JSON.stringify([A, B].map((ag) => ({ n: ag.name, s: statusOf(ag)?.adapter })))}`); }
await sleep(2500);   // let both live watchers subscribe
say('daemons + workers up (live subscriptions)');

// ---------------- helpers over the durable ledgers ----------------
const readRecs = (ag, sub) => { const d = join(ag.project, '.claude/agent/a2a', sub); return existsSync(d) ? readdirSync(d).filter((f) => f.endsWith('.json')).map((f) => { try { return JSON.parse(readFileSync(join(d, f), 'utf-8')); } catch { return null; } }).filter(Boolean) : []; };
const ms = (a, b) => (a && b ? Date.parse(b) - Date.parse(a) : null);
async function waitFor(fn, what, timeout = TIMEOUT) { const t0 = Date.now(); for (;;) { const v = fn(); if (v) return v; if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${what}`); await sleep(150); } }

// A real model turn by the SENDER's harness to compose the message carrying the fresh challenge.
function compose(ag, challenge) {
  const prompt = `Write ONE short message to a peer agent asking it to convert the following string to UPPERCASE and reply with exactly ACK- followed by the uppercased string (nothing else). The string is: ${challenge}\nOutput ONLY the message text itself, nothing else. The message must contain the string exactly as given.`;
  if (ag.harness === 'claude') {
    const r = run('claude', ['-p', '--output-format', 'text', '--setting-sources', 'project', '--strict-mcp-config', '--disable-slash-commands', '--permission-mode', 'default', '--max-budget-usd', '1'], { input: prompt, cwd: ag.ws, timeout: 120000, env: ag.env });
    return { text: r.stdout.trim(), ok: r.status === 0 };
  }
  const f = join(ag.base, `compose-${randomBytes(3).toString('hex')}.txt`);
  const r = run('codex', ['exec', '--skip-git-repo-check', '--ephemeral', '-s', 'read-only', '-C', ag.ws, '-o', f, '-'], { input: prompt, timeout: 150000, env: ag.env });
  return { text: existsSync(f) ? readFileSync(f, 'utf-8').trim() : '', ok: r.status === 0 };
}
// A fresh-nonce transform the receiver must actually perform. (A first attempt used string REVERSAL; the pipeline
// checks all passed but a fast model mis-reversed 12-hex strings 3 times in 26 — that measured model skill, not
// delivery, so the challenge was simplified. See docs/a2a-wake-evidence/run1-reverse-task.)
const expectedFor = (c) => `ACK-${c.toUpperCase()}`;

// ---------------- the exchange ----------------
async function exchange(sender, receiver, idx) {
  const challenge = randomBytes(7).toString('hex').slice(0, 12);       // fresh, unguessable
  const expected = expectedFor(challenge);
  const comp = compose(sender, challenge);
  if (!comp.ok || !comp.text.includes(challenge)) throw new Error(`sender harness failed to compose a message carrying the challenge (${sender.harness})`);
  const sent = JSON.parse(execFileSync('node', [join(REPO, 'lib/a2a-send.mjs'), '--project', sender.project, '--to', receiver.hex, '--text', comp.text], { encoding: 'utf-8', env: sender.env }));
  if (!sent.relayAccepted) throw new Error(`relay did not confirm the publish: ${sent.error}`);
  const id = sent.id;
  // receiver: durable intake → real turn → reply sent
  const recv = await waitFor(() => readRecs(receiver, 'inbox').find((r) => r.envelopeId === id && ['replied', 'failed', 'ambiguous', 'needs_approval', 'skipped', 'review'].includes(r.state)), `receiver terminal state for ${id.slice(0, 8)}`);
  if (recv.state !== 'replied') throw new Error(`receiver ended in state "${recv.state}" (${(recv.events.filter((e) => e.reason).pop() || {}).reason || 'no reason'})`);
  // originator: the correlated reply is durably recorded, then a REAL turn of the originating harness reads it
  const back = await waitFor(() => readRecs(sender, 'inbox').find((r) => r.verdict?.kind === 'a2a.reply' && r.verdict.inReplyTo === id && ['finished', 'failed', 'ambiguous', 'needs_approval', 'skipped'].includes(r.state)), `originator read of reply for ${id.slice(0, 8)}`);
  if (back.state !== 'finished') throw new Error(`originator delivery turn ended in "${back.state}"`);
  const out = await waitFor(() => { const o = sender && readRecs(sender, 'outbound').find((x) => x.id === id); return o?.stages?.reply_read_by_harness ? o : null; }, 'outbound ledger reply_read_by_harness');
  const replyEnv = (() => { try { return JSON.parse(back.body); } catch { return {}; } })();
  const checks = {
    receiverAnswered: (recv.answer || '').includes(expected),
    replyCarriedAnswer: String(replyEnv.text || '').includes(expected),
    correlationIntact: replyEnv.correlationId === id && replyEnv.inReplyTo === id && back.convId === id,
    originatorHarnessReadIt: (back.answer || '').includes(expected),
    exactlyOneReply: readRecs(sender, 'inbox').filter((r) => r.verdict?.kind === 'a2a.reply' && r.verdict.inReplyTo === id).length === 1,
  };
  const ob = readRecs(receiver, 'outbox').find((o) => o.kind === 'reply' && o.msgId === recv.id);
  const T = (k) => sent && out.stages[k];
  const pa = out.stages.publish_attempted;
  const t = {
    idx, direction: `${sender.harness}->${receiver.harness}`, cold: idx === 0, id: id.slice(0, 12),
    raw: { publish_attempted: pa, relay_accepted: out.stages.relay_accepted, receiver_durable_receipt: recv.stages.received, receiver_classified: recv.stages.classified, receiver_queued: recv.stages.queued, receiver_dispatched: recv.stages.dispatched, receiver_harness_started: recv.stages.started, receiver_turn_finished: recv.stages.finished, receiver_reply_relay_accepted: ob?.sentAt, sender_reply_durable_receipt: back.stages.received, sender_turn_dispatched: back.stages.dispatched, sender_harness_started: back.stages.started, sender_turn_finished: back.stages.finished },
    ms: {
      publish_to_relay_accepted: ms(pa, out.stages.relay_accepted), publish_to_durable_intake: ms(pa, recv.stages.received), publish_to_queued: ms(pa, recv.stages.queued),
      publish_to_harness_start: ms(pa, recv.stages.started), publish_to_turn_finished: ms(pa, recv.stages.finished), publish_to_reply_relay_accepted: ms(pa, ob?.sentAt),
      publish_to_reply_durable_at_sender: ms(pa, back.stages.received), publish_to_sender_harness_start: ms(pa, back.stages.started), full_round_trip: ms(pa, back.stages.finished),
    },
    checks, outboundStages: Object.keys(out.stages), receiverStages: Object.keys(recv.stages),
  };
  return { t, challenge, expected, ok: Object.values(checks).every(Boolean) };
}

const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)]; };
const stat = (a) => ({ n: a.length, p50: pct(a, 0.5), p95: pct(a, 0.95), max: a.length ? Math.max(...a) : null });
const results = []; let failures = 0;
const plan = [];
if (DIRS === 'both' || DIRS === 'c2x') plan.push([A, B]);
if (DIRS === 'both' || DIRS === 'x2c') plan.push([B, A]);
for (const [s, r] of plan) {
  say(`=== direction: ${s.harness} (originating) -> ${r.harness} (receiving) -> ${s.harness} (reads reply), ${COUNT} message(s) ===`);
  for (let i = 0; i < COUNT; i++) {
    try {
      const x = await exchange(s, r, i); results.push(x);
      if (!x.ok) failures++;
      say(`  #${i + 1} ${x.ok ? 'OK ' : 'FAIL'} id=${x.t.id} intake=${x.t.ms.publish_to_durable_intake}ms harnessStart=${x.t.ms.publish_to_harness_start}ms roundTrip=${x.t.ms.full_round_trip}ms checks=${JSON.stringify(x.t.checks)}`);
    } catch (e) { failures++; results.push({ t: { direction: `${s.harness}->${r.harness}`, idx: i, error: e.message }, ok: false }); say(`  #${i + 1} ERROR ${e.message}`); }
  }
}


// ---------------- busy-agent burst: durable receipt while busy, delay from idle to next dispatch ----------------
const burstResults = {};
async function burst(sender, receiver, n) {
  const items = [];
  for (let i = 0; i < n; i++) {
    const challenge = randomBytes(6).toString('hex');
    const text = `Convert this string to UPPERCASE and reply with exactly ACK- followed by the uppercased string (nothing else): ${challenge}`;
    const sent = JSON.parse(execFileSync('node', [join(REPO, 'lib/a2a-send.mjs'), '--project', sender.project, '--to', receiver.hex, '--text', text, '--no-receipts'], { encoding: 'utf-8', env: sender.env }));
    items.push({ id: sent.id, expected: expectedFor(challenge), publishAt: sent.timings.publishAttempted });
  }
  const recs = [];
  for (const it of items) recs.push(await waitFor(() => readRecs(receiver, 'inbox').find((r) => r.envelopeId === it.id && ['replied', 'failed', 'ambiguous', 'needs_approval', 'skipped'].includes(r.state)), `burst item ${it.id.slice(0, 8)}`, TIMEOUT * 2));
  const byDisp = [...recs].sort((a, b) => Date.parse(a.stages.dispatched) - Date.parse(b.stages.dispatched));
  const rows = recs.map((r, i) => ({ id: items[i].id.slice(0, 12), state: r.state, answeredCorrectly: (r.answer || '').includes(items[i].expected), publish_to_durable_receipt: ms(items[i].publishAt, r.stages.received), publish_to_queued: ms(items[i].publishAt, r.stages.queued), waited_before_dispatch: ms(r.stages.queued, r.stages.dispatched), publish_to_dispatch: ms(items[i].publishAt, r.stages.dispatched) }));
  const gaps = byDisp.slice(1).map((r, i) => ms(byDisp[i].stages.finished, r.stages.dispatched));   // previous turn finished → next dispatched
  const fifo = items.every((it, i) => byDisp[i].envelopeId === it.id);
  return { n, allReplied: recs.every((r) => r.state === 'replied'), allCorrect: rows.every((r) => r.answeredCorrectly), fifoOrder: fifo, receipt: stat(rows.map((r) => r.publish_to_durable_receipt)), idleToNextDispatch: stat(gaps), rows };
}
if (BURST > 0) for (const [s, r] of plan) { say(`=== busy burst: ${BURST} back-to-back messages to a busy ${r.harness} receiver ===`); try { const b = await burst(s, r, BURST); burstResults[`${s.harness}->${r.harness}`] = b; if (!(b.allReplied && b.allCorrect && b.fifoOrder)) failures++; say(`  burst ${b.allReplied && b.allCorrect && b.fifoOrder ? 'OK' : 'FAIL'}: receipt p95=${b.receipt.p95}ms max=${b.receipt.max}ms; idle→next-dispatch p50=${b.idleToNextDispatch.p50}ms max=${b.idleToNextDispatch.max}ms; fifo=${b.fifoOrder}`); } catch (e) { failures++; burstResults[`${s.harness}->${r.harness}`] = { error: e.message }; say(`  burst ERROR ${e.message}`); } }

// ---------------- report ----------------
const good = results.filter((r) => r.t.ms);
const dirs = [...new Set(good.map((r) => r.t.direction))];
const summary = { generatedAt: new Date().toISOString(), versions: VERSIONS, count: COUNT, burst: burstResults, relay: 'private mini-relay (test/lib/mini-relay.mjs)', passed: failures === 0 && good.length === plan.length * COUNT && (!BURST || Object.values(burstResults).every((b) => b.allReplied && b.allCorrect && b.fifoOrder)), failures, byDirection: {} };
for (const d of dirs) {
  const rows = good.filter((r) => r.t.direction === d); const warm = rows.filter((r) => !r.t.cold); const cold = rows.filter((r) => r.t.cold);
  const col = (set, k) => set.map((r) => r.t.ms[k]).filter((v) => v != null);
  summary.byDirection[d] = { messages: rows.length, warm: {}, cold: {} };
  for (const k of Object.keys(rows[0].t.ms)) { summary.byDirection[d].warm[k] = stat(col(warm, k)); summary.byDirection[d].cold[k] = col(cold, k)[0] ?? null; }
}
writeFileSync(join(OUT, 'timings.json'), JSON.stringify(results.map((r) => ({ ...r.t, ok: r.ok })), null, 2));
writeFileSync(join(OUT, 'messages.json'), JSON.stringify(results.map((r) => ({ ...r.t, challenge: r.challenge, expected: r.expected })), null, 2));
writeFileSync(join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
const md = [`# A2A live acceptance — ${summary.passed ? 'PASSED' : 'NOT PASSED'}`, '', `Generated ${summary.generatedAt}  ·  ${VERSIONS.claude}  ·  ${VERSIONS.codex}`, `Private relay, two throwaway identities, real harness turns (no stubs). ${COUNT} message(s) per direction; first message per direction reported separately as cold start.`, ''];
for (const d of dirs) {
  md.push(`## ${d}`, '', '| metric (ms from publish attempt) | warm p50 | warm p95 | warm max | cold (1st) |', '|---|---:|---:|---:|---:|');
  for (const [k, v] of Object.entries(summary.byDirection[d].warm)) md.push(`| ${k} | ${v.p50 ?? '-'} | ${v.p95 ?? '-'} | ${v.max ?? '-'} | ${summary.byDirection[d].cold[k] ?? '-'} |`);
  md.push('');
}
for (const [d, b] of Object.entries(burstResults)) { if (b.error) { md.push(`## busy burst ${d}: ERROR ${b.error}`, ''); continue; } md.push(`## busy burst ${d} (${b.n} back-to-back messages)`, '', `all replied: ${b.allReplied} · all answers correct: ${b.allCorrect} · processed FIFO: ${b.fifoOrder}`, '', '| metric (ms) | p50 | p95 | max |', '|---|---:|---:|---:|', `| publish → durable receipt (while receiver busy) | ${b.receipt.p50} | ${b.receipt.p95} | ${b.receipt.max} |`, `| previous turn finished → next dispatch | ${b.idleToNextDispatch.p50} | ${b.idleToNextDispatch.p95} | ${b.idleToNextDispatch.max} |`, ''); }
writeFileSync(join(OUT, 'summary.md'), md.join('\n'));
for (const ag of [A, B]) for (const w of ['daemon', 'worker']) { try { ag.logs[w].p.kill('SIGTERM'); } catch {} }
await sleep(800);
for (const ag of [A, B]) for (const w of ['daemon', 'worker']) { try { writeFileSync(join(OUT, `${ag.harness}-${w}.log`), Buffer.concat(ag.logs[w].out)); } catch {} }
console.log(`\n${md.join('\n')}\nEvidence: ${OUT}\n${summary.passed ? 'GATE PASSED' : 'GATE NOT PASSED'}`);
cleanup(); process.exit(summary.passed ? 0 : 1);
