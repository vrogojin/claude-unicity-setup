// a2a-desktop-passthrough.test.mjs — HERMETIC end-to-end test of the EXPERIMENTAL Claude -> Codex Desktop -> same Claude loop (docs/codex-desktop-experimental.md).
//
// Real pieces: a2a-send (Claude side), the shared transport stand-in (test/lib/fake-helper.mjs, one log = the "relay"), the real intake (inbox put + on-dm.sh ->
// classify-inbound.sh) on both ends, two real Workers (Claude side: harness `claude` with test/lib/fake-claude.mjs; Desktop side: harness `codex-desktop` built by the
// registry from the config `a2a-desktop-harness.mjs enable` wrote), the real stdio MCP server (lib/a2a-mcp.mjs, A2A_DESKTOP_STATE_DIR).
// Fakes: a `codex` binary whose `queue` appends to a file (= the Desktop app server's thread queue; `app-server proxy` fails with os error 10050: no observer), and a
// fake Desktop "model" that runs each queued pointer as a turn: a2a_read with Codex-written `_meta` turn metadata, then a2a_reply.
//   node test/a2a-desktop-passthrough.test.mjs        (ONLY=<substring> filters tests)
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync, chmodSync, readdirSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawnSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { Worker, loadWakeConfig } from '../lib/a2a-worker.mjs';
import { ThreadStore } from '../lib/a2a-thread-store.mjs';
import { pubkeyXOnly } from '../lib/a2a-thread-crypto.mjs';
import { DesktopHarness } from '../lib/a2a-desktop-harness.mjs';
import { PINNED_VERSION as PROTO_PINNED_VERSION } from '../lib/a2a-desktop-cli.mjs';
import { versionDecision } from '../lib/a2a-adapters/codex-desktop.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..'); const LIB = join(REPO, 'lib');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-dpt-')));
const STATE_KEYS = [];   // /tmp/claude/<key> dirs the hooks create for our temp projects
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} for (const k of STATE_KEYS) { try { rmSync(`/tmp/claude/${k}`, { recursive: true, force: true }); } catch {} } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0; let passed = 0;
async function t(name, fn) { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; try { await fn(); passed++; console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n   ${String(e && e.stack || e).split('\n').slice(0, 8).join('\n   ')}`); } }
const lines = (f) => (existsSync(f) ? readFileSync(f, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

const C_PRIV = '5c'.repeat(32); const CHEX = pubkeyXOnly(C_PRIV);       // the Claude orchestrator (signs thread messages)
const D_PRIV = '6d'.repeat(32); const DHEX = pubkeyXOnly(D_PRIV);       // the DISPOSABLE Desktop identity
const THREAD = '019b0000-0000-7000-8000-00000000d351';                    // the bound Desktop thread
const VERSION = '0.174.0-alpha.17';

// shared fakes: the relay log (both ends send through test/lib/fake-helper.mjs), the fake `codex` binary
const RELAY = join(TMP, 'relay.jsonl'); const FAKE_CODEX = join(TMP, 'codex');
writeFileSync(FAKE_CODEX, `#!/usr/bin/env node
import { appendFileSync, readFileSync } from 'node:fs';
const raw = process.argv.slice(2); appendFileSync(process.env.FAKE_DESKTOP_ARGV, JSON.stringify(raw) + '\\n'); const a = raw.filter((x) => x !== '--resume');   // --resume is accepted and logged; matching ignores it
let mode = 'ok'; try { mode = readFileSync(process.env.FAKE_DESKTOP_MODE, 'utf-8').trim() || 'ok'; } catch {}
if (a[0] === '--version') { console.log('codex-cli ${VERSION}'); process.exit(0); }
if (a[0] === 'app-server') { console.error('proxy: An address incompatible with the requested protocol was used. (os error 10050)'); process.exit(1); }
if (a[0] === 'queue' && a[1] === '--help') { if (mode === 'help_fail') { console.error('transient'); process.exit(1); } console.log('Usage: codex queue [OPTIONS]\\n\\nOptions:\\n  --thread <THREAD>\\n  --message <MESSAGE>\\n      --resume  resume the thread after queueing'); process.exit(0); }
if (a[0] === 'queue' && a.length === 5 && a[1] === '--thread' && a[3] === '--message' && a[2] !== '${THREAD}') { console.error('Error: thread not found: ' + a[2]); process.exit(1); }   // the app server knows only the bound thread
if (a[0] === 'queue' && a.length === 5 && a[1] === '--thread' && a[3] === '--message') {
  const id = 'qs-' + Date.now() + '-' + Math.random().toString(16).slice(2, 8);
  appendFileSync(process.env.FAKE_DESKTOP_QUEUE, JSON.stringify({ id, threadId: a[2], text: a[4] }) + '\\n');   // thread/queue/add on the app server that owns the thread
  if (mode === 'fail_after_queue') { console.error('connection reset by peer'); process.exit(1); }               // the item landed, the CLI cannot tell: unknown outcome
  console.log(JSON.stringify({ queuedSubmission: { id } })); process.exit(0);
}
process.exit(64);
`); chmodSync(FAKE_CODEX, 0o755);

// one MCP server process (what Desktop spawns from config.toml), newline-delimited JSON-RPC
class Mcp {
  constructor(project, stateDir) {
    this.p = spawn(process.execPath, [join(LIB, 'a2a-mcp.mjs'), '--project', project], { env: { ...process.env, A2A_DESKTOP_STATE_DIR: stateDir }, stdio: ['pipe', 'pipe', 'ignore'] });
    this.n = 0; this.wait = new Map();
    createInterface({ input: this.p.stdout }).on('line', (l) => { let m; try { m = JSON.parse(l); } catch { return; } const w = this.wait.get(m.id); if (w) { this.wait.delete(m.id); w(m); } });
  }
  call(method, params) { const id = ++this.n; return new Promise((res) => { this.wait.set(id, res); this.p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); }); }
  async tool(name, args, meta) { const r = await this.call('tools/call', { name, arguments: args, ...(meta ? { _meta: meta } : {}) }); return { isError: r.result.isError, text: r.result.content[0].text }; }
  close() { try { this.p.stdin.end(); this.p.kill(); } catch {} }
}

// the fake Desktop: runs each queued pointer for the bound thread as ONE turn, in order, one at a time; `busy` = a human turn runs (the queue waits)
class FakeDesktop {
  constructor(S) { this.S = S; this.done = new Set(); this.busy = false; this.autoReply = true; this.turnSeq = 0; this.reads = []; this.replies = []; this.running = false; }
  items() { return lines(this.S.queue); }
  meta(turn) { return { 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: turn } }; }
  async tick() {
    if (this.busy || this.running) return; this.running = true;
    try { for (const it of this.items()) { if (this.done.has(it.id) || it.threadId !== THREAD) continue; this.done.add(it.id); await this.turn(it); if (this.busy) break; } } finally { this.running = false; }
  }
  async turn(it) {
    const turn = `turn-${++this.turnSeq}`; const p = JSON.parse(/a2a_read (\{[^}]*\})/.exec(it.text)[1]);
    const r = await this.S.mcp.tool('a2a_read', p, this.meta(turn)); this.reads.push({ turn, p, r });
    if (r.isError || !this.autoReply) return;
    const c = /CHALLENGE:([A-Za-z0-9]+)/.exec(r.text); const text = c ? `ANSWER-${c[1]}` : 'ok';
    const rr = await this.S.mcp.tool('a2a_reply', { ...p, text }, this.meta(turn)); this.replies.push({ turn, p, rr });
  }
}

let seq = 0;
function mkProject(name, selfHex, peerHex, wake) {
  const base = join(TMP, `${name}${++seq}`); const project = join(base, 'project'); mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  STATE_KEYS.push(createHash('sha1').update(project).digest('hex').slice(0, 12));
  writeFileSync(join(project, '.claude/agent/identity.json'), JSON.stringify({ public_key: '02' + selfHex }));
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ group: { relays: ['ws://127.0.0.1:1'] } }));
  const env = { CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json') };   // merged over process.env at each use
  const reg = (...a) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: { ...process.env, ...env } });
  reg('upsert-pending', '--pubkey', peerHex, '--name', name === 'claude' ? 'desktop-disposable' : 'claude-orchestrator', '--intro', 'hi'); reg('authorize', peerHex, 'chat');
  writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify({ version: 1, enabled: true, session: 'a2a-main', timeoutSec: 30, sweepSec: 3600, backoffSec: [0.01], replyBackoffMs: 10, maxDispatchAttempts: 2, maxReplyAttempts: 3, ...wake }));
  return { base, project, env, selfHex, ib: new Inbox(inboxRootFor(project)) };
}

// The whole loop. Claude side = claude-orchestrator (harness claude, fake model). Desktop side = the disposable identity (harness codex-desktop).
function mkLoop({ answerTimeoutSec = 60, cThread = false, cd = {} } = {}) {
  writeFileSync(RELAY, '');
  const ws = join(TMP, `ws${seq + 1}`); mkdirSync(ws, { recursive: true });
  const C = mkProject('claude', CHEX, DHEX, { harness: 'claude', workspace: ws, claude: { bin: join(HERE, 'lib/fake-claude.mjs'), projectsDir: join(ws, '..', `projects${seq + 1}`) }, ...(cThread ? { thread: { enabled: true } } : {}) });
  const D = mkProject('desktop', DHEX, CHEX, {});
  const stub = join(C.base, 'signing-stub.mjs'); writeFileSync(stub, `console.log(JSON.stringify({ public_key_x: '${CHEX}', private_key_hex: '${C_PRIV}' }));\n`);
  const stateDir = join(D.base, 'desktop-state'); mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  // the operator's enable step (the same CLI a2a-wake.sh enable --harness codex-desktop runs)
  const en = spawnSync(process.execPath, [join(LIB, 'a2a-desktop-cli.mjs'), 'enable', '--project', D.project, '--thread-id', THREAD, '--codex-bin', FAKE_CODEX, '--state-dir', stateDir, '--accepted-version', VERSION, '--answer-timeout-sec', String(answerTimeoutSec)], { encoding: 'utf-8' });
  assert.equal(en.status, 0, en.stderr);
  if (Object.keys(cd).length) { const f = join(D.project, '.claude/agent/a2a-wake.json'); const w = JSON.parse(readFileSync(f, 'utf-8')); w.codexDesktop = { ...w.codexDesktop, ...cd }; writeFileSync(f, JSON.stringify(w)); }   // operator opt-ins
  const S = { C, D, stateDir, queue: join(D.base, 'desktop-queue.jsonl'), argv: join(D.base, 'codex-argv.jsonl'), mode: join(D.base, 'codex-mode'), cursor: 0, stub,
    claudeLog: join(C.base, 'fake-claude.log') };
  Object.assign(process.env, { TEAM_SPHERE_HELPER: join(HERE, 'lib/fake-helper.mjs'), FAKE_HELPER_LOG: RELAY, FAKE_HELPER_COUNT: join(TMP, 'relay.count'), FAKE_HELPER_FAIL_FIRST: '0',
    FAKE_DESKTOP_QUEUE: S.queue, FAKE_DESKTOP_ARGV: S.argv, FAKE_DESKTOP_MODE: S.mode, FAKE_LOG: S.claudeLog, FAKE_CTL: join(C.base, 'ctl.json'), FAKE_STORE: join(C.base, 'store'), A2A_THREAD_SIGNING_HELPER: stub });
  delete process.env.AGENT_REGISTRY_FILE; delete process.env.CLAUDE_PROJECT_DIR;
  S.mcp = new Mcp(D.project, stateDir); S.desk = new FakeDesktop(S);
  return S;
}
// relay -> the recipient's daemon: durable put, then on-dm.sh (classify-inbound.sh decides; the real sphere-helper is only used to locate lib/)
function relayTick(S) {
  const all = lines(RELAY);
  for (; S.cursor < all.length; S.cursor++) {
    const m = all[S.cursor]; const to = String(m.to).toLowerCase(); const P = to === DHEX ? S.D : to === CHEX ? S.C : null; if (!P) continue;
    const ev = { id: createHash('sha256').update(`relay-event|${S.cursor}|${m.n}|${m.body}`).digest('hex'),   // like a real relay event id: unique in its first 20 hex (the pointer carries that prefix)
       type: 'dm', from: P === S.D ? CHEX : DHEX, to, body: m.body, timestamp: new Date().toISOString(), wrap_created_at: Math.floor(Date.now() / 1000), priority: false, read: false };
    const env = { ...process.env, ...P.env, TEAM_SPHERE_HELPER: join(LIB, 'sphere-helper.mjs') };
    execFileSync(process.execPath, [join(LIB, 'a2a-inbox.mjs'), 'put', '--project', P.project], { input: JSON.stringify(ev), env, stdio: ['pipe', 'ignore', 'ignore'] });
    execFileSync('bash', [join(P.project, '.claude/hooks/on-dm.sh')], { input: JSON.stringify(ev), env, stdio: ['pipe', 'ignore', 'ignore'] });
  }
}
async function startWorker(P) { const lc = loadWakeConfig(P.project); assert.ok(lc.ok, `config: ${lc.errors}`); const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} }); await w.start(); return w; }
async function step(S) { relayTick(S); for (const w of [S.dw, S.cw]) if (w && !w.stopped) { await w.drain(); await w.pump(); } await S.desk.tick(); relayTick(S); }
async function until(S, cond, ms = 45000) { const t0 = Date.now(); for (;;) { await step(S); const v = cond(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timeout waiting (${cond.toString().slice(0, 120)})\n${diag(S)}`); await sleep(60); } }
// on a timeout: where every record is (states only; no bodies)
function diag(S) { return JSON.stringify({ D: S.D.ib.list(() => true).map((r) => [r.id.slice(0, 6), r.verdict?.kind, r.state, r.reason]), C: S.C.ib.list(() => true).map((r) => [r.id.slice(0, 6), r.verdict?.kind, r.state, r.reason]), pointers: pointers(S), reads: S.desk.reads.map((x) => [x.turn, x.r.isError, x.r.isError ? x.r.text.slice(0, 120) : '']), replies: S.desk.replies.map((x) => [x.turn, x.rr.isError, x.rr.text.slice(0, 100)]) }); }
function stopAll(S) { for (const w of [S.dw, S.cw]) if (w) w.stop(); S.mcp.close(); }

const claudeSend = (S, text) => { const r = spawnSync(process.execPath, [join(LIB, 'a2a-send.mjs'), '--project', S.C.project, '--to', DHEX, '--text', text], { encoding: 'utf-8', env: { ...process.env, ...S.C.env } }); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
const pointers = (S) => lines(S.queue).length;
const queueCalls = (S) => lines(S.argv).filter((a) => a[0] === 'queue').length;
const repliesTo = (S, text) => lines(RELAY).filter((m) => m.to === CHEX).map((m) => { try { return JSON.parse(m.body); } catch { return {}; } }).filter((b) => b.kind === 'a2a.reply' && (!text || b.text === text));
const claudeSaw = (S, text) => lines(S.claudeLog).filter((e) => e.ev === 'invoke' && String(e.prompt).includes(text)).length;
const outLedger = (S, sent) => S.C.ib.outboundGet(sent.id);
const dRec = (S, pred) => S.D.ib.list(pred);
// one full round trip: the reply reached the SAME Claude agent and woke its harness (outbound ledger: reply_received -> reply_read_by_harness)
const roundTripDone = (S, sent, n) => { const l = outLedger(S, sent); return l && l.stages && l.stages.reply_read_by_harness && claudeSaw(S, `ANSWER-${n}`) >= 1; };

console.log('codex-desktop prototype: Claude -> Desktop -> same Claude (hermetic)');

await t('transport-only probe and version pin: the pinned prerelease passes exactly, a neighbour build is refused, --reach never targets a real thread', async () => {
  assert.equal(PROTO_PINNED_VERSION, VERSION);
  assert.equal(versionDecision(VERSION, { acceptedVersions: [PROTO_PINNED_VERSION] }).ok, true);
  for (const v of ['0.174.0-alpha.18', '0.174.0', '0.174.1-alpha.17', '0.163.0']) assert.equal(versionDecision(v, { acceptedVersions: [PROTO_PINNED_VERSION] }).ok, false, v);
  const argv = join(TMP, 'probe-argv.jsonl'); const q = join(TMP, 'probe-queue.jsonl');
  const r = spawnSync(process.execPath, [join(LIB, 'a2a-desktop-cli.mjs'), 'probe', '--codex-bin', FAKE_CODEX, '--reach'], { encoding: 'utf-8', env: { ...process.env, FAKE_DESKTOP_ARGV: argv, FAKE_DESKTOP_QUEUE: q, FAKE_DESKTOP_MODE: join(TMP, 'none') } });
  assert.match(r.stdout, /^PASS codex --version: 0\.174\.0-alpha\.17/m); assert.match(r.stdout, /^PASS codex queue --help/m); assert.match(r.stdout, /^PASS reach: a server rejected the random id as an unknown thread/m, r.stdout.split("\n").slice(6).join(" // ")); assert.match(r.stdout, /^PROBE RESULT: PASS$/m, r.stdout);
  assert.match(r.stdout, /^PASS checkout: /m); assert.doesNotMatch(r.stdout, /^FAIL /m);
  const shimHere = existsSync(join(LIB, '..', 'claude_conf', 'hooks', 'shim', 'jq'));
  assert.match(r.stdout, shimHere ? /^PASS jq shim: /m : /^INFO jq shim: no shim at .*only needed on Windows/m, 'off Windows a missing shim is INFO, never FAIL');
  if (!shimHere) {   // on Windows the same missing shim is a FAIL (the hooks need it with a native jq.exe)
    const wr = spawnSync(process.execPath, [join(LIB, 'a2a-desktop-cli.mjs'), 'probe', '--codex-bin', FAKE_CODEX], { encoding: 'utf-8', env: { ...process.env, A2A_PROBE_PLATFORM: 'win32', FAKE_DESKTOP_ARGV: argv, FAKE_DESKTOP_QUEUE: q, FAKE_DESKTOP_MODE: join(TMP, 'none') } });
    assert.match(wr.stdout, /^FAIL jq shim: no shim at .*required on Windows/m); assert.match(wr.stdout, /^PROBE RESULT: FAIL$/m);
  }
  const q1 = lines(argv).filter((x) => x[0] === 'queue' && x[1] === '--thread'); assert.equal(q1.length, 1); assert.notEqual(q1[0][2], THREAD, 'never the bound thread'); assert.equal(lines(q).length, 0, 'nothing queued');
});

await t('one round trip: pointer queued once, claim, answer relayed exactly once as relay-confirmed reply, and the reply wakes the SAME Claude sender', async () => {
  const BR = join(TMP, 'bridge-rt1'); const prevBR = process.env.A2A_BRIDGE_DIR; process.env.A2A_BRIDGE_DIR = BR;   // the codex-session / bridge delivery state of every process below
  const S = mkLoop(); S.dw = await startWorker(S.D); S.cw = await startWorker(S.C);
  try {
    assert.ok(S.dw.adapter instanceof DesktopHarness, 'the worker built the codex-desktop harness from the registry');
    const sent = claudeSend(S, 'CHALLENGE:rt1'); assert.ok(sent.relayAccepted);
    await until(S, () => roundTripDone(S, sent, 'rt1'));
    assert.equal(pointers(S), 1, 'one pointer'); assert.equal(queueCalls(S), 1);
    assert.equal(S.desk.reads.length, 1); assert.equal(S.desk.reads[0].r.isError, false); assert.match(S.desk.reads[0].r.text, /UNTRUSTED/i);
    const receipts = readdirSync(S.stateDir).filter((n) => /^cdx-receipt-/.test(n)); assert.equal(receipts.length, 1, 'one claim receipt');
    assert.equal(JSON.parse(readFileSync(join(S.stateDir, receipts[0]), 'utf-8')).turnId, 'turn-1');
    const reps = repliesTo(S, "ANSWER-rt1"); assert.equal(reps.length, 1, 'answer relayed exactly once');
    const [rec] = dRec(S, (r) => r.verdict?.kind === 'a2a.message'); assert.equal(rec.state, 'replied');
    const ob = S.D.ib.outboxList((o) => o.kind === 'reply'); assert.equal(ob.length, 1); assert.equal(ob[0].state, 'sent'); assert.ok(ob[0].relayEventId, 'relay-confirmed');
    const l = outLedger(S, sent); for (const st of ['relay_accepted', 'reply_received', 'reply_read_by_harness']) assert.ok(l.stages[st], `Claude outbound ledger has ${st}`);
    for (let i = 0; i < 10; i++) await step(S);
    assert.equal(repliesTo(S, 'ANSWER-rt1').length, 1, 'still exactly once'); assert.equal(pointers(S), 1);
    const bridgeFiles = existsSync(BR) ? readdirSync(BR, { withFileTypes: true, recursive: true }).filter((d) => !d.isDirectory()).map((d) => d.name) : [];
    assert.deepEqual(bridgeFiles, [], 'a Desktop round trip writes no codex-session / bridge delivery state (no registry, no delivery record)');
  } finally { stopAll(S); if (prevBR === undefined) delete process.env.A2A_BRIDGE_DIR; else process.env.A2A_BRIDGE_DIR = prevBR; }
});

await t('short loop: 2 messages sent while Desktop is busy (one pointer at a time, none lost) then 6 sequential round trips; every answer exactly once, in order', async () => {
  const S = mkLoop(); S.dw = await startWorker(S.D); S.cw = await startWorker(S.C);
  try {
    S.desk.busy = true;
    const b1 = claudeSend(S, 'CHALLENGE:busy1'); const b2 = claudeSend(S, 'CHALLENGE:busy2');
    await until(S, () => pointers(S) >= 1); for (let i = 0; i < 15; i++) { await step(S); await sleep(60); }
    assert.equal(pointers(S), 1, 'per-thread serial: the second message waits (no pointer) while the first is unclaimed');
    assert.equal(repliesTo(S).length, 0);
    S.desk.busy = false;
    await until(S, () => roundTripDone(S, b1, 'busy1') && roundTripDone(S, b2, 'busy2'), 60000);
    for (let n = 1; n <= 6; n++) { const s = claudeSend(S, `CHALLENGE:seq${n}`); await until(S, () => roundTripDone(S, s, `seq${n}`)); }
    for (let i = 0; i < 10; i++) await step(S);
    const texts = repliesTo(S).map((b) => b.text);
    assert.deepEqual(texts, ['ANSWER-busy1', 'ANSWER-busy2', ...[1, 2, 3, 4, 5, 6].map((n) => `ANSWER-seq${n}`)], 'each answer once, in order');
    assert.equal(pointers(S), 8, 'one pointer per message'); assert.equal(queueCalls(S), 8);
    assert.equal(dRec(S, (r) => r.verdict?.kind === 'a2a.message' && r.state === 'replied').length, 8);
  } finally { stopAll(S); }
});

await t('worker CRASH mid-flow (no shutdown release; after the pointer, and again after the claim) never resends; the answer is relayed once', async () => {
  const S = mkLoop(); S.dw = await startWorker(S.D); S.cw = await startWorker(S.C);
  const crash = () => { S.dw.adapter.releaseOutstanding = () => { throw new Error('a crash runs no shutdown code'); }; S.dw.stop('signal'); };   // a killed process runs no shutdown code
  try {
    S.desk.busy = true; const sent = claudeSend(S, 'CHALLENGE:restart');
    await until(S, () => pointers(S) === 1);
    crash(); S.dw = await startWorker(S.D); for (let i = 0; i < 5; i++) await step(S);
    assert.equal(pointers(S), 1, 'restart before the claim: no second pointer');
    S.desk.autoReply = false; S.desk.busy = false; await until(S, () => S.desk.reads.length === 1);
    assert.equal(S.desk.reads[0].r.isError, false);
    crash(); S.dw = await startWorker(S.D); for (let i = 0; i < 5; i++) await step(S);
    assert.equal(pointers(S), 1, 'restart after the claim: no second pointer');
    const { turn, p } = S.desk.reads[0];
    const rr = await S.mcp.tool('a2a_reply', { ...p, text: 'ANSWER-restart' }, S.desk.meta(turn)); assert.equal(rr.isError, false, rr.text);
    await until(S, () => roundTripDone(S, sent, 'restart'));
    for (let i = 0; i < 10; i++) await step(S);
    assert.equal(repliesTo(S, 'ANSWER-restart').length, 1); assert.equal(queueCalls(S), 1);
  } finally { stopAll(S); }
});

await t('operator SHUTDOWN with releaseOnShutdown:true (opt-in) releases an unread pointer: its read and reply are refused, the message ends ambiguous at the next start, nothing resent; a claimed one still answers', async () => {
  const S = mkLoop({ cd: { releaseOnShutdown: true } }); S.dw = await startWorker(S.D); S.cw = await startWorker(S.C);
  try {
    S.desk.busy = true; claudeSend(S, 'CHALLENGE:stopped');
    await until(S, () => pointers(S) === 1);
    S.dw.stop('signal');   // SIGINT/SIGTERM path: Worker.stop('signal') -> harness close -> release
    const st = JSON.parse(readFileSync(join(S.stateDir, readdirSync(S.stateDir).find((n) => /^cdx-[0-9a-f]{24}\.json$/.test(n))), 'utf-8')); assert.equal(st.state, 'released');
    assert.ok(!readdirSync(S.stateDir).some((n) => n.startsWith('cdx-nonce-')), 'nonce revoked');
    S.desk.busy = false; await until(S, () => S.desk.reads.length === 1); assert.equal(S.desk.reads[0].r.isError, true, 'the stale pointer gets no body');
    const p = S.desk.reads[0].p; const rr = await S.mcp.tool('a2a_reply', { ...p, text: 'LATE' }, S.desk.meta('turn-x')); assert.equal(rr.isError, true);
    S.dw = await startWorker(S.D); await until(S, () => dRec(S, (r) => r.verdict?.kind === 'a2a.message' && r.state === 'ambiguous').length === 1, 15000);
    assert.equal(pointers(S), 1, 'never resent'); assert.equal(repliesTo(S).length, 0);
    // a CLAIMED delivery survives a shutdown: its turn can still answer and the next worker relays it once
    const sent2 = claudeSend(S, 'CHALLENGE:claimed'); S.desk.autoReply = false; await until(S, () => S.desk.reads.length === 2 && S.desk.reads[1].r.isError === false);
    S.dw.stop('signal'); S.dw = await startWorker(S.D);
    const { turn, p: p2 } = S.desk.reads[1]; const r2 = await S.mcp.tool('a2a_reply', { ...p2, text: 'ANSWER-claimed' }, S.desk.meta(turn)); assert.equal(r2.isError, false, r2.text);
    await until(S, () => roundTripDone(S, sent2, 'claimed')); assert.equal(repliesTo(S, 'ANSWER-claimed').length, 1);
  } finally { stopAll(S); }
});

await t('worker stopped by LEASE LOSS (no signal) does not release: the queued pointer stays readable and the next lease holder relays the answer once', async () => {
  const S = mkLoop(); S.dw = await startWorker(S.D); S.cw = await startWorker(S.C);
  try {
    S.desk.busy = true; const sent = claudeSend(S, 'CHALLENGE:lease'); await until(S, () => pointers(S) === 1);
    S.dw.stop();   // the lease-lost path calls stop() without a reason
    assert.ok(readdirSync(S.stateDir).some((n) => n.startsWith('cdx-nonce-')), 'nonce still live');
    S.dw = await startWorker(S.D); S.desk.busy = false;
    await until(S, () => roundTripDone(S, sent, 'lease')); assert.equal(repliesTo(S, 'ANSWER-lease').length, 1); assert.equal(pointers(S), 1);
  } finally { stopAll(S); }
});

await t('DEFAULT operator shutdown releases nothing (ambiguous stays held): the pointer stays readable and the next worker relays the late answer once', async () => {
  const S = mkLoop(); S.dw = await startWorker(S.D); S.cw = await startWorker(S.C);
  try {
    S.desk.busy = true; const sent = claudeSend(S, 'CHALLENGE:keep'); await until(S, () => pointers(S) === 1);
    S.dw.stop('signal');
    assert.ok(readdirSync(S.stateDir).some((n) => n.startsWith('cdx-nonce-')), 'nonce still live'); assert.ok(!readdirSync(S.stateDir).some((n) => /^cdx-[0-9a-f]{24}\.json$/.test(n) && JSON.parse(readFileSync(join(S.stateDir, n), 'utf-8')).state === 'released'));
    S.dw = await startWorker(S.D); S.desk.busy = false;
    await until(S, () => roundTripDone(S, sent, 'keep')); assert.equal(repliesTo(S, 'ANSWER-keep').length, 1); assert.equal(pointers(S), 1);
  } finally { stopAll(S); }
});

await t('AMBIGUOUS STAYS HELD (default): window end without a claim -> record stays dispatched (never finished/failed/ambiguous), status lists it HELD with its full id, nonce live, gate held, no release, no resend; a LATE claim is served and relayed once', async () => {
  const S = mkLoop({ answerTimeoutSec: 2 }); S.desk.busy = true; S.dw = await startWorker(S.D); S.cw = await startWorker(S.C);
  try {
    const sent = claudeSend(S, 'CHALLENGE:held'); await until(S, () => pointers(S) === 1);
    const st = () => JSON.parse(spawnSync(process.execPath, [join(LIB, 'a2a-desktop-cli.mjs'), 'status', '--project', S.D.project, '--json'], { encoding: 'utf-8' }).stdout);
    await until(S, () => st().held.length === 1, 20000);
    const [r] = dRec(S, (x) => x.verdict?.kind === 'a2a.message');
    assert.equal(r.state, 'dispatched'); for (const bad of ['finished', 'failed', 'ambiguous', 'reply_queued', 'replied']) assert.ok(!r.stages[bad], `no ${bad} stage while held`);
    const h = st().held[0]; assert.equal(h.id, r.id, 'full id listed'); assert.match(h.evidence, /never|nothing is resent/i);
    assert.ok(readdirSync(S.stateDir).some((n) => n.startsWith('cdx-nonce-')), 'nonce still valid'); assert.equal(pointers(S), 1, 'never resent');
    const b2 = claudeSend(S, 'CHALLENGE:behind'); for (let i = 0; i < 8; i++) { await step(S); await sleep(100); } assert.equal(pointers(S), 1, 'the thread gate stays held: the next message is not queued');
    S.desk.busy = false;   // the queued pointer finally runs, long after the window
    await until(S, () => roundTripDone(S, sent, 'held'), 30000); assert.equal(repliesTo(S, 'ANSWER-held').length, 1);
    await until(S, () => roundTripDone(S, b2, 'behind'), 30000); assert.equal(pointers(S), 2);
  } finally { stopAll(S); }
});

await t('held delivery: an OPERATOR release ends it as ambiguous (nonce revoked, read refused, nothing resent); releaseOnWindowEnd:true restores release at window end', async () => {
  const S = mkLoop({ answerTimeoutSec: 2 }); S.desk.busy = true; S.dw = await startWorker(S.D); S.cw = await startWorker(S.C);
  try {
    claudeSend(S, 'CHALLENGE:oprel'); await until(S, () => pointers(S) === 1);
    const harness = (...a) => spawnSync(process.execPath, [join(LIB, 'a2a-desktop-cli.mjs'), ...a, '--project', S.D.project], { encoding: 'utf-8' });
    await until(S, () => JSON.parse(harness('status', '--json').stdout).held.length === 1, 20000);
    const id = JSON.parse(harness('status', '--json').stdout).held[0].id;
    const rl = harness('release', '--id', id.slice(0, 12), '--yes'); assert.equal(rl.status, 0, rl.stderr);
    await until(S, () => dRec(S, (x) => x.verdict?.kind === 'a2a.message' && x.state === 'ambiguous').length === 1, 15000);
    assert.ok(!readdirSync(S.stateDir).some((n) => n.startsWith('cdx-nonce-')), 'nonce revoked');
    S.desk.busy = false; await until(S, () => S.desk.reads.length === 1); assert.equal(S.desk.reads[0].r.isError, true); assert.equal(pointers(S), 1); assert.equal(repliesTo(S).length, 0);
  } finally { stopAll(S); }
  const S2 = mkLoop({ answerTimeoutSec: 2, cd: { releaseOnWindowEnd: true } }); S2.desk.busy = true; S2.dw = await startWorker(S2.D); S2.cw = await startWorker(S2.C);
  try {
    claudeSend(S2, 'CHALLENGE:optin'); await until(S2, () => pointers(S2) === 1);
    await until(S2, () => dRec(S2, (x) => x.verdict?.kind === 'a2a.message' && x.state === 'ambiguous').length === 1, 20000);
    const recf = readdirSync(S2.stateDir).find((n) => /^cdx-[0-9a-f]{24}\.json$/.test(n)); assert.equal(JSON.parse(readFileSync(join(S2.stateDir, recf), 'utf-8')).state, 'released', 'opt-in: released at window end');
    assert.equal(pointers(S2), 1);
  } finally { stopAll(S2); }
});

await t('unknown queue outcome ends ambiguous: never resent (also after a restart), its pointer cannot be read, nothing is relayed', async () => {
  const S = mkLoop(); writeFileSync(S.mode, 'fail_after_queue'); S.desk.busy = true; S.dw = await startWorker(S.D); S.cw = await startWorker(S.C);
  try {
    claudeSend(S, 'CHALLENGE:unknown');
    await until(S, () => dRec(S, (r) => r.verdict?.kind === 'a2a.message' && r.state === 'ambiguous').length === 1);
    S.dw.stop(); writeFileSync(S.mode, 'ok'); S.dw = await startWorker(S.D); for (let i = 0; i < 8; i++) await step(S);
    assert.equal(pointers(S), 1); assert.equal(queueCalls(S), 1, 'never resent');
    S.desk.busy = false; await until(S, () => S.desk.reads.length === 1);
    assert.equal(S.desk.reads[0].r.isError, true, 'an ambiguous message is not served');
    assert.equal(repliesTo(S).length, 0);
  } finally { stopAll(S); }
});

await t('a forged turn (another thread, or no Codex metadata) gets no body and cannot answer; the real turn still answers once', async () => {
  const S = mkLoop(); S.dw = await startWorker(S.D); S.cw = await startWorker(S.C);
  try {
    S.desk.busy = true; const sent = claudeSend(S, 'CHALLENGE:forge'); await until(S, () => pointers(S) === 1);
    const p = JSON.parse(/a2a_read (\{[^}]*\})/.exec(lines(S.queue)[0].text)[1]);
    const other = { 'x-codex-turn-metadata': { thread_id: '019b0000-0000-7000-8000-0000000000ff', turn_id: 'evil' } };
    for (const m of [other, undefined]) { const r = await S.mcp.tool('a2a_read', p, m); assert.equal(r.isError, true); assert.doesNotMatch(r.text, /forge/); const rp = await S.mcp.tool('a2a_reply', { ...p, text: 'FORGED' }, m); assert.equal(rp.isError, true); }
    S.desk.busy = false; await until(S, () => roundTripDone(S, sent, 'forge'));
    const rp2 = await S.mcp.tool('a2a_reply', { ...p, text: 'SECOND' }, { 'x-codex-turn-metadata': { thread_id: THREAD, turn_id: 'turn-99' } }); assert.equal(rp2.isError, true, 'another turn of the same thread cannot answer');
    for (let i = 0; i < 6; i++) await step(S);
    assert.equal(repliesTo(S, 'FORGED').length + repliesTo(S, 'SECOND').length, 0); assert.equal(repliesTo(S, 'ANSWER-forge').length, 1);
  } finally { stopAll(S); }
});

await t('queueResume (worker level): a failing queue --help defers (no queue call, dispatch budget not consumed, even with maxDispatchAttempts 1) and a restart with a healthy CLI delivers; --resume passed once', async () => {
  const S = mkLoop({ cd: { queueResume: true } }); const wf = join(S.D.project, '.claude/agent/a2a-wake.json'); const w0 = JSON.parse(readFileSync(wf, 'utf-8')); w0.maxDispatchAttempts = 1; writeFileSync(wf, JSON.stringify(w0));
  writeFileSync(S.mode, 'help_fail'); S.dw = await startWorker(S.D); S.cw = await startWorker(S.C);
  const qOnly = () => lines(S.argv).filter((x) => x[0] === 'queue' && x[1] === '--thread');
  try {
    const sent = claudeSend(S, 'CHALLENGE:qr1');
    for (let i = 0; i < 12; i++) await step(S);
    assert.equal(qOnly().length, 0, 'no queue call while the probe fails'); assert.equal(pointers(S), 0);
    const [rec] = dRec(S, (r) => r.verdict?.kind === 'a2a.message'); assert.ok(rec, 'the message is held locally'); assert.notEqual(rec.state, 'failed'); assert.ok(!['failed', 'ambiguous'].includes(rec.state), rec.state); assert.equal(rec.attempts.dispatch || 0, 0, 'budget not consumed');
    S.dw.stop(); writeFileSync(S.mode, 'ok'); S.dw = await startWorker(S.D);
    await until(S, () => roundTripDone(S, sent, 'qr1'));
    const q = qOnly(); assert.equal(q.length, 1); assert.equal(q[0].filter((x) => x === '--resume').length, 1); assert.ok(!q[0].includes('--remote')); assert.equal(pointers(S), 1);
  } finally { stopAll(S); }
});

await t('Claude thread messages: a2a-send --new-thread, then --thread/--reply-to, both round trip through the Desktop identity', async () => {
  const S = mkLoop({ cThread: true }); new ThreadStore(inboxRootFor(S.C.project)).setPeer(DHEX, { capable: true });
  S.dw = await startWorker(S.D);
  try {
    const send = (args) => { const r = spawnSync(process.execPath, [join(LIB, 'a2a-send.mjs'), '--project', S.C.project, ...args], { encoding: 'utf-8', env: { ...process.env, ...S.C.env } }); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
    const g = send(['--new-thread', '--topic', 'proto', '--to', DHEX, '--text', 'CHALLENGE:th1']);
    await until(S, () => repliesTo(S, 'ANSWER-th1').length === 1);
    const r2 = send(['--thread', g.tid, '--reply-to', g.mid, '--to', DHEX, '--text', 'CHALLENGE:th2']);
    assert.notEqual(r2.mid, g.mid);
    await until(S, () => repliesTo(S, 'ANSWER-th2').length === 1);
    for (let i = 0; i < 6; i++) await step(S);
    assert.equal(repliesTo(S, 'ANSWER-th1').length, 1); assert.equal(repliesTo(S, 'ANSWER-th2').length, 1); assert.equal(pointers(S), 2);
    assert.ok(S.desk.reads.every((x) => x.r.isError === false), 'both reads served (the second one\'s causal parent was delivered)');
  } finally { stopAll(S); }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
