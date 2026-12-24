// a2a-thread-transport.test.mjs — A2A THREADS on the REAL transport path: real sphere-daemon + real a2a-worker per agent,
// real gift-wrapped NIP-17 DMs through a private mini-relay (with a message-loss control), real Schnorr-signed thread
// envelopes, real classifier/registry hooks. The only fake is the model (test/lib/fake-claude.mjs answers
// `ANSWER-<hash>` to prompts containing `CHALLENGE:<tok>`). Docs: docs/a2a-threads-design.md (§3-§8).
//
//   node test/a2a-thread-transport.test.mjs          (needs node_modules; NOT run by CI; prints SKIP + exit 0 without them)
//   env: A2A_TT_ONLY=<substring of scenario name>    run only matching scenarios;  A2A_TT_KEEP=1  keep the temp dir
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, existsSync, cpSync, rmSync, mkdtempSync, openSync, closeSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { ThreadStore } from '../lib/a2a-thread-store.mjs';
import { ledgerStateOf } from '../lib/a2a-thread-runtime.mjs';
import { buildMessage, LIMITS } from '../lib/a2a-thread.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const env0 = { ...process.env, NODE_PATH: join(REPO, 'node_modules'), TEAM_SPHERE_HELPER: join(REPO, 'lib/sphere-helper.mjs') };
const HELPER = join(REPO, 'lib/sphere-helper.mjs');

// ---- preflight: real crypto/transport needs node_modules; otherwise SKIP (this suite is not part of CI)
if (!existsSync(join(REPO, 'node_modules/@unicitylabs'))) { console.log('SKIP a2a-thread-transport: node_modules missing (npm install)'); process.exit(0); }
{
  const r = spawnSync('node', [HELPER, 'create-identity'], { encoding: 'utf-8', env: env0 });
  let ok = false; try { ok = r.status === 0 && /^0[23][0-9a-f]{64}$/.test(JSON.parse(r.stdout).public_key); } catch {}
  if (!ok) { console.log('SKIP a2a-thread-transport: `sphere-helper create-identity` unavailable'); process.exit(0); }
}

const ROOT = mkdtempSync(join(tmpdir(), 'a2a-tt-'));
const procs = new Set(); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const killAll = () => { for (const p of procs) { try { p.kill('SIGKILL'); } catch {} } };
let failed = 0;
process.on('exit', () => { killAll(); if (process.env.A2A_TT_KEEP === '1' || failed) console.log(`(temp dir kept: ${ROOT})`); else { try { rmSync(ROOT, { recursive: true, force: true }); } catch {} } });
process.on('SIGINT', () => process.exit(130)); process.on('SIGTERM', () => process.exit(143));
const ONLY = process.env.A2A_TT_ONLY || '';
const queue = []; const t = (name, fn) => { if (!ONLY || name.includes(ONLY)) queue.push([name, fn]); };   // scenarios are independent worlds: they run CONCURRENTLY (A2A_TT_JOBS, default 4)
async function runOne(name, fn) {
  const t0 = Date.now();
  try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name} (${Math.round((Date.now() - t0) / 1000)}s)`); }
  catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 6).join('\n        ')}`); }
}
const until = async (label, fn, ms = 60000) => { const t0 = Date.now(); for (;;) { let v; try { v = fn(); } catch { v = null; } if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timeout waiting for: ${label}`); await sleep(150); } };

// ---------------------------------------------------------------- relay (with message-loss control)
const PORT = 19000 + Math.floor(Math.random() * 900); const RELAY = `ws://127.0.0.1:${PORT}`;
const RELAY_LOG = join(ROOT, 'relay.log'); const DROP = join(ROOT, 'drop.json');
const relay = spawn('node', [join(HERE, 'lib/mini-relay.mjs'), '--port', String(PORT), '--store', join(ROOT, 'relay-events.json'), '--log', RELAY_LOG, '--drop-file', DROP], { stdio: 'ignore' }); procs.add(relay);
// Loss control, shared by concurrent worlds: each world owns a list of recipients whose traffic the relay silently loses right now.
// hidden: the sender still confirms its publish by id (--require-relay-ack); the recipient's subscription and polls never see the event.
const dropLists = new Map(); let dropSeq = 0;
// Atomic (tmp + rename): the relay re-reads the file on EVERY event, and a torn read (truncated by a plain writeFileSync) means "drop nothing".
const writeDrop = () => { writeFileSync(`${DROP}.tmp`, JSON.stringify({ dropTo: [...dropLists.values()].flat(), hidden: true })); renameSync(`${DROP}.tmp`, DROP); };
// Per-line tolerant: the relay appends concurrently, so the last line may be torn; one unparsable line must not hide every other entry
// (it used to make the whole log read as empty => `dropped(B).length 0 !== 1`).
const relayLog = () => { let txt = ''; try { txt = readFileSync(RELAY_LOG, 'utf-8'); } catch { return []; } const out = []; for (const l of txt.split('\n')) { if (!l) continue; try { out.push(JSON.parse(l)); } catch { /* torn trailing line */ } } return out; };
const dropped = (hex) => relayLog().filter((e) => e.ev === 'DROPPED' && e.p.includes(hex));
writeDrop();

// ---------------------------------------------------------------- agents
let seq = 0;
function mkAgent(name, thread, withWorker = true) {
  const base = join(ROOT, `${name}-${++seq}`); const project = join(base, 'project'); const ws = join(base, 'ws');
  mkdirSync(join(project, '.claude/agent'), { recursive: true }); mkdirSync(ws, { recursive: true });
  cpSync(join(REPO, 'claude_conf/hooks'), join(project, '.claude/hooks'), { recursive: true });
  const id = JSON.parse(execFileSync('node', [HELPER, 'create-identity'], { encoding: 'utf-8', env: env0 }));
  const idFile = join(project, '.claude/agent/identity.json');
  writeFileSync(idFile, JSON.stringify(id), { mode: 0o600 });
  writeFileSync(join(project, '.claude/agent/config.json'), JSON.stringify({ agent_nametag: name, owner_npub: '', group: { relays: [RELAY] } }));
  writeFileSync(join(project, '.claude/agent/daemon.json'), JSON.stringify({ relays: [RELAY], hooks: { on_dm: '.claude/hooks/on-dm.sh', on_group_message: '.claude/hooks/on-group-message.sh' } }));
  const fake = { FAKE_LOG: join(base, 'fake.log'), FAKE_CTL: join(base, 'ctl.json'), FAKE_STORE: join(base, 'fake-store') };
  const env = { ...env0, ...fake, CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(project, '.claude/agent/agent-registry.json') };
  if (withWorker) writeFileSync(join(project, '.claude/agent/a2a-wake.json'), JSON.stringify({
    version: 1, enabled: true, harness: 'claude', workspace: ws, session: 'a2a-tt', timeoutSec: 60, sweepSec: 10, backoffSec: [2, 5, 20],
    claude: { bin: join(HERE, 'lib/fake-claude.mjs'), projectsDir: join(base, 'projects') },
    thread: { enabled: true, gapTimeoutSec: 4, receiptWaitSec: 3, syncMinIntervalSec: 2, backfillAfterSec: 3, ...thread },
  }));
  return { name, base, project, ws, id, idFile, hex: id.public_key.slice(2), env, daemon: null, worker: null, fakeLog: fake.FAKE_LOG, root: inboxRootFor(project) };
}
const reg = (ag, ...a) => execFileSync('bash', [join(ag.project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: ag.env });
const authorize = (ag, peer) => { reg(ag, 'upsert-pending', '--pubkey', peer.hex, '--name', peer.name, '--intro', 'hi'); reg(ag, 'authorize', peer.hex, 'chat'); };

function spawnLogged(ag, file, args, tag) {
  const fd = openSync(join(ag.base, `${tag}.log`), 'a');
  const p = spawn('node', [join(REPO, file), ...args], { env: ag.env, stdio: ['ignore', fd, fd] }); closeSync(fd);
  procs.add(p); p.on('exit', () => procs.delete(p)); return p;
}
const startDaemon = (ag) => { ag.daemon = spawnLogged(ag, 'lib/sphere-daemon.mjs', ['start', '--project', ag.project, '--live', '--interval', '5'], 'daemon'); };
const startWorker = (ag) => { ag.worker = spawnLogged(ag, 'lib/a2a-worker.mjs', ['run', '--project', ag.project], 'worker'); };
const killProc = async (p, sig = 'SIGTERM') => { if (!p || p.exitCode !== null || p.signalCode) return; const done = new Promise((r) => p.once('exit', r)); try { p.kill(sig); } catch {} await Promise.race([done, sleep(5000)]); if (p.exitCode === null && !p.signalCode) { try { p.kill('SIGKILL'); } catch {} await sleep(300); } };
const stopAgent = async (ag, sig = 'SIGTERM') => { await killProc(ag.worker, sig); await killProc(ag.daemon, sig); ag.worker = ag.daemon = null; };
const startAgent = async (ag) => { startDaemon(ag); startWorker(ag); await until(`${ag.name} worker up`, () => existsSync(join(ag.root, 'worker-status.json')) || ag.worker.exitCode !== null ? true : false, 20000); if (ag.worker.exitCode !== null) throw new Error(`${ag.name} worker exited: ${readFileSync(join(ag.base, 'worker.log'), 'utf-8').slice(-400)}`); };

// A world = fresh agents (fresh identities, so relay history of earlier scenarios can never leak in).
async function world({ thread = {}, names = ['A', 'B', 'C'], withD = false } = {}) {
  const wid = ++dropSeq; const drop = (...hex) => { dropLists.set(wid, hex); writeDrop(); };
  const ag = {}; for (const n of names) ag[n] = mkAgent(n, thread);
  for (const x of names) for (const y of names) if (x !== y) authorize(ag[x], ag[y]);
  for (const y of names) if (y !== 'A') execFileSync('node', [join(REPO, 'lib/a2a-thread-cli.mjs'), 'peer', ag[y].hex, '--capable', '--project', ag.A.project], { env: ag.A.env });
  if (withD) { ag.D = mkAgent('D', {}, false); authorize(ag.B, ag.D); }
  for (const n of names) startDaemon(ag[n]);
  for (const n of names) startWorker(ag[n]);
  await sleep(3500);
  for (const n of names) if (ag[n].worker.exitCode !== null) throw new Error(`${n} worker died: ${readFileSync(join(ag[n].base, 'worker.log'), 'utf-8').slice(-500)}`);
  ag.drop = drop;
  ag.stop = async () => { drop(); for (const n of [...names]) await stopAgent(ag[n], 'SIGKILL'); };
  return ag;
}

// ---------------------------------------------------------------- observation / actions
const sha = (s) => createHash('sha256').update(s).digest('hex');
const answerFor = (tok) => `ANSWER-${sha(tok).slice(0, 8)}`;
const ibOf = (ag) => new Inbox(ag.root);
const tsOf = (ag) => new ThreadStore(ag.root);
const stateOf = (ag, author, mid) => ledgerStateOf(ibOf(ag), author.hex, mid, ag.hex);
const OPAQUE = ['skipped', 'denied', 'quarantined', 'review', 'loop_suppressed'];
const DELIVERED = ['dispatched', 'started', 'finished', 'reply_queued', 'replied', 'ambiguous', 'needs_approval'];
const msgsOf = (ag, tid) => { try { return tsOf(ag).listMessages(tid).map((r) => r.msg); } catch { return []; } };
const hasMsg = (ag, tid, mid) => msgsOf(ag, tid).some((m) => m.mid === mid);
// harness turns that actually STARTED (invoke immediately followed by init), with the peer_message body and the whole prompt
function turns(ag) {
  let lines = []; try { lines = readFileSync(ag.fakeLog, 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
  const out = []; let cur = null;
  for (const e of lines) { if (e.ev === 'invoke') cur = { t: e.t, prompt: e.prompt, msg: ((e.prompt.match(/<peer_message[^>]*>\n([\s\S]*?)\n<\/peer_message>/) || [])[1]) || '' }; else if (e.ev === 'init' && cur) { out.push(cur); cur = null; } }
  return out;
}
const turnsWith = (ag, tok) => turns(ag).filter((x) => x.msg.includes(tok));
const cli = (ag, ...args) => spawnSync('node', [join(REPO, 'lib/a2a-thread-cli.mjs'), ...args, '--project', ag.project, '--json'], { encoding: 'utf-8', env: ag.env });
const cliJson = (ag, ...args) => JSON.parse(cli(ag, ...args).stdout);
const send = (ag, args, text) => { const r = spawnSync('node', [join(REPO, 'lib/a2a-send.mjs'), '--project', ag.project, ...args, '--text', text], { encoding: 'utf-8', env: ag.env }); let j = null; try { j = JSON.parse(r.stdout); } catch {} return { status: r.status, j, stderr: r.stderr }; };
const newThread = (ag, topic, to, cc, text) => send(ag, ['--new-thread', '--topic', topic, '--to', to.map((x) => x.hex).join(','), ...(cc.length ? ['--cc', cc.map((x) => x.hex).join(',')] : [])], text);
const post = (ag, tid, to, text, extra = []) => send(ag, ['--thread', tid, ...(to.length ? ['--to', to.map((x) => x.hex).join(',')] : []), ...extra], text);
const sendRaw = (ag, to, body) => spawnSync('node', [HELPER, 'send-dm', to.hex, '--identity', ag.idFile, '--relay', RELAY, '--require-relay-ack'], { input: body, encoding: 'utf-8', env: ag.env });
const tok = (() => { let n = 0; const salt = Math.random().toString(36).slice(2, 7); return (label) => `${label}-${salt}${++n}`; })();
const txt = (label, t) => `${label} CHALLENGE:${t}`;
// A world with a started thread whose genesis (to B, cc C) B has answered and everyone has converged on.
async function genesisToB(W, topic = 'tt') {
  const g = tok('g'); const r = newThread(W.A, topic, [W.B], [W.C], txt('genesis', g));
  assert.equal(r.status, 0, `genesis send failed: ${JSON.stringify(r)}`);
  const tid = r.j.tid;
  await until('B answered the genesis and A has the signed reply', () => stateOf(W.B, W.A, r.j.mid) === 'replied' && msgsOf(W.A, tid).length === 2);
  await until('C has genesis + reply', () => msgsOf(W.C, tid).length === 2);
  return { tid, gmid: r.j.mid, gtok: g };
}
const graphOf = (ag, tid) => { const j = cliJson(ag, 'show', tid); return { mids: j.messages.map((m) => m.mid).sort(), heads: [...j.heads].sort(), gaps: j.gaps }; };

console.log('==============================================================');
console.log(' A2A THREADS — REAL TRANSPORT TESTS (relay loss, recovery, replay)');
console.log('==============================================================');

// ================================================================ 1
t('1. happy path, 3 parties: to=B wakes, cc=C is context only; signed reply fans out; all graphs converge', async () => {
  const W = await world({ thread: { receiptWaitSec: 600 } });
  try {
    const g = tok('g'); const r = newThread(W.A, 'happy', [W.B], [W.C], txt('hello', g));
    assert.equal(r.status, 0, JSON.stringify(r)); assert.equal(r.j.recipients.length, 2); assert.ok(r.j.recipients.every((x) => x.relayAccepted));
    const { tid, mid } = r.j;
    await until('B delivered + replied', () => stateOf(W.B, W.A, mid) === 'replied');
    await until('C has the genesis as context_only', () => stateOf(W.C, W.A, mid) === 'context_only');
    await until('every agent holds both messages (genesis + B reply)', () => [W.A, W.B, W.C].every((a) => msgsOf(a, tid).length === 2));
    const gA = graphOf(W.A, tid); const gB = graphOf(W.B, tid); const gC = graphOf(W.C, tid);
    assert.deepEqual(gB, gA); assert.deepEqual(gC, gA);
    assert.equal(gA.heads.length, 1, 'one head (the reply)'); assert.deepEqual(gA.gaps, []);
    const reply = msgsOf(W.A, tid).find((m) => m.author === W.B.hex);
    assert.ok(reply, 'B authored a signed reply'); assert.equal(reply.text, answerFor(g)); assert.deepEqual(reply.to, [W.A.hex]);
    assert.equal(gA.heads[0], reply.mid);
    await until('C holds the reply as context_only (cc, not addressee)', () => stateOf(W.C, W.B, reply.mid) === 'context_only');
    assert.equal(turnsWith(W.B, g).length, 1, 'B harness woke exactly once for the genesis');
    assert.equal(turns(W.C).length, 0, 'C (cc) never woke its harness');
    await until('A woke for the reply (addressee)', () => turnsWith(W.A, answerFor(g)).length === 1);
    assert.equal(turns(W.C).length, 0);
    const shown = cliJson(W.B, 'show', tid); assert.equal(shown.messages.find((m) => m.mid === mid).state, 'replied');
  } finally { await W.stop(); }
});

// ================================================================ 2
t('2. loss + recovery from the AUTHOR: B holds m2, asks A, gets m1 via the classifier path, delivers m1 then m2 in order, no GAP', async () => {
  const W = await world({ thread: { receiptWaitSec: 600, gapTimeoutSec: 40, syncMinIntervalSec: 2 } });
  try {
    const { tid } = await genesisToB(W);
    const t1 = tok('m1'); const t2 = tok('m2');
    W.drop(W.B.hex); const m1 = post(W.A, tid, [W.B], txt('first', t1));
    assert.equal(m1.status, 0, JSON.stringify(m1));
    await until('relay logged the drop for B', () => dropped(W.B.hex).length >= 1); W.drop();
    assert.equal(dropped(W.B.hex).length, 1, 'the relay silently dropped exactly m1 for B');
    const m2 = post(W.A, tid, [W.B], txt('second', t2));
    assert.equal(m2.status, 0, JSON.stringify(m2));
    // Supersession policy: m1 is recovered (m2 was held until then) and handed over as CONTEXT; the newest addressed head m2 wakes B ONCE.
    await until('B delivered m2', () => turnsWith(W.B, t2).length >= 1, 90000);
    await until('m1 resolved as context', () => stateOf(W.B, W.A, m1.j.mid) === 'context_only', 30000);
    const tr = turns(W.B).filter((x) => x.msg.includes(t1) || x.msg.includes(t2));
    assert.deepEqual(tr.map((x) => (x.msg.includes(t1) ? 'm1' : 'm2')), ['m2'], 'the harness ran once, for the newest head');
    assert.ok(tr.every((x) => !/GAP:/.test(x.prompt)), 'nothing delivered with a GAP flag');
    assert.ok(tr[0].prompt.includes(t1), 'm2 prompt carries the recovered m1 as thread context');
    assert.equal(turnsWith(W.B, t2).length, 1);
    const rec = ibOf(W.B).list((r) => r.route === 'thread-recovery');
    assert.ok(rec.some((r) => r.id === m1.j.mid), 'm1 entered B through the thread-recovery classifier route');
    assert.ok(hasMsg(W.B, tid, m1.j.mid));
    await until('B answered m2', () => stateOf(W.B, W.A, m2.j.mid) === 'replied');
  } finally { await W.stop(); }
});

// ================================================================ 3
t('3. recovery from a THIRD participant while the author is offline (C serves A\'s signed m1)', async () => {
  const W = await world({ thread: { receiptWaitSec: 600, gapTimeoutSec: 40, syncMinIntervalSec: 2 } });
  try {
    const { tid } = await genesisToB(W);
    const t1 = tok('m1'); const t2 = tok('m2');
    W.drop(W.B.hex); const m1 = post(W.A, tid, [W.B], txt('first', t1));
    assert.equal(m1.status, 0); await until('relay logged the drop for B', () => dropped(W.B.hex).length >= 1); W.drop();   // keep dropping until the relay LOGGED it (no race with the sender's publish)
    assert.equal(dropped(W.B.hex).length, 1);
    await until('C holds m1 (context)', () => hasMsg(W.C, tid, m1.j.mid));
    await stopAgent(W.A, 'SIGKILL');                                     // the author is gone
    const m2 = post(W.C, tid, [W.B], txt('second', t2));
    assert.equal(m2.status, 0, JSON.stringify(m2));
    // m1 (A's, served by C and verified by A's signature) arrives as context; m2 (the newest addressed head) wakes B once.
    await until('B delivered m2 with m1 as context', () => turnsWith(W.B, t2).length >= 1 && stateOf(W.B, W.A, m1.j.mid) === 'context_only', 90000);
    const tr = turns(W.B).filter((x) => x.msg.includes(t1) || x.msg.includes(t2));
    assert.deepEqual(tr.map((x) => (x.msg.includes(t1) ? 'm1' : 'm2')), ['m2'], 'the harness ran once, for the newest head');
    assert.ok(tr.every((x) => !/GAP:/.test(x.prompt)), 'no GAP flag');
    assert.ok(tr[0].prompt.includes(t1), 'm2 prompt carries the recovered m1 as thread context');
    const mm = msgsOf(W.B, tid).find((m) => m.mid === m1.j.mid); assert.equal(mm.author, W.A.hex, 'm1 keeps A\'s authorship (verified by A\'s signature)');
    assert.ok(ibOf(W.B).list((r) => r.route === 'thread-recovery').some((r) => r.id === m1.j.mid && r.from === W.A.hex));
  } finally { await W.stop(); }
});

// ================================================================ 4
t('4. all initial deliveries lost: the unreceipted resend re-sends IDENTICAL bytes; B answers; delivered exactly once', async () => {
  const W = await world({ thread: { receiptWaitSec: 3, gapTimeoutSec: 40 } });
  try {
    const g = tok('g');
    W.drop(W.B.hex); const r = newThread(W.A, 'lost-initial', [W.B], [W.C], txt('genesis', g));
    assert.equal(r.status, 0, JSON.stringify(r)); const { tid, mid } = r.j;
    await until('relay logged the drop for B', () => dropped(W.B.hex).length >= 1); W.drop();
    assert.equal(dropped(W.B.hex).length, 1, 'the genesis was dropped for B');
    assert.equal(turns(W.B).length, 0);
    await until('B received the resend and answered', () => stateOf(W.B, W.A, mid) === 'replied', 90000);
    assert.equal(turnsWith(W.B, g).length, 1, 'delivered to B\'s harness exactly once');
    assert.equal(msgsOf(W.B, tid).filter((m) => m.mid === mid).length, 1, 'same mid, stored once');
    const man = tsOf(W.A).getOutManifest(tid, mid);
    assert.ok(man.state[W.B.hex].resends >= 1, 'A recorded a resend to B'); assert.equal(man.json && JSON.parse(man.json).id, mid, 'manifest pins the identical bytes');
    assert.ok(relayLog().filter((e) => e.ev === 'EVENT' && e.p.includes(W.B.hex)).length >= 1);
    await until('B receipted → nothing pending for B', () => !cliJson(W.A, 'pending').pending.some((p) => p.mid === mid && p.recipient === W.B.hex));
    await until('A got B\'s reply', () => msgsOf(W.A, tid).some((m) => m.author === W.B.hex));
    await sleep(8000);
    assert.equal(turnsWith(W.B, g).length, 1, 'still once after further resend ticks');
  } finally { await W.stop(); }
});

// ================================================================ 5 (+ late arrival)
t('5. lost forever: after gapTimeout B delivers m2 ONCE with the GAP notice; a late m1 served by A is late-arrival context', async () => {
  const W = await world({ thread: { receiptWaitSec: 600, gapTimeoutSec: 6 } });
  try {
    const { tid } = await genesisToB(W);
    const t1 = tok('m1'); const t2 = tok('m2');
    W.drop(W.B.hex, W.C.hex); const m1 = post(W.A, tid, [W.B], txt('first', t1));
    assert.equal(m1.status, 0); await until('relay logged the drop for B and C', () => dropped(W.B.hex).length >= 1 && dropped(W.C.hex).length >= 1); W.drop();   // keep dropping until the relay LOGGED it (no race with the sender's publish)
    assert.equal(dropped(W.B.hex).length, 1); assert.equal(dropped(W.C.hex).length, 1, 'C lost m1 too');
    const m2 = post(W.A, tid, [W.B], txt('second', t2)); assert.equal(m2.status, 0);
    await stopAgent(W.A, 'SIGKILL');                                      // author permanently down
    await until('B delivered m2 after the gap deadline', () => turnsWith(W.B, t2).length >= 1, 60000);
    const d = turnsWith(W.B, t2);
    const ph = tsOf(W.B).loadPlaceholders(tid)[m1.j.mid]; assert.ok(ph && ph.deadline, 'placeholder with a persisted deadline');
    assert.ok(d[0].t >= ph.deadline - 500, `held until the gap deadline, not delivered immediately (${ph.deadline - d[0].t} ms early)`);
    assert.equal(d.length, 1, 'delivered once'); assert.match(d[0].prompt, /GAP:/, 'the harness prompt carries the GAP notice');
    assert.equal(turnsWith(W.B, t1).length, 0);
    const gaps = cliJson(W.B, 'gaps', tid).gaps; assert.ok(gaps.some((g) => g.mid === m1.j.mid && g.lost === true), 'm1 is a declared-lost placeholder');
    await sleep(6000); assert.equal(turnsWith(W.B, t2).length, 1, 'still once');
    // A returns and answers B's OWN sync request for m1 (sent while A was down, stored by the relay). B accepts a batch only for a rid it
    // sent (m1's placeholder is declared lost, so nothing is "unresolved"), and A serves one sync per (requester, tid) per
    // serveMaxPerReqPerTidSec. So the nudge re-sends B's real request body (same rid) rather than a fresh rid: whichever copy A serves
    // first (the relay-stored original or this one) is solicited for B. A fresh rid could win A's rate limit and its answer be dropped.
    const own = ibOf(W.B).outboxList((o) => o.kind === 'thread-ctl' && o.to === W.A.hex).map((o) => { try { return JSON.parse(o.body); } catch { return null; } })
      .filter((b) => b && b.kind === 'a2a.thread.sync' && b.tid === tid && (b.want || []).includes(m1.j.mid));
    assert.ok(own.length >= 1, 'B asked A for m1 before declaring it lost');
    await startAgent(W.A);
    const sr = sendRaw(W.B, W.A, JSON.stringify(own.at(-1))); assert.equal(sr.status, 0, sr.stderr);   // B's identity, B's request bytes
    await until('m1 reached B (late arrival)', () => hasMsg(W.B, tid, m1.j.mid) && stateOf(W.B, W.A, m1.j.mid), 60000);
    await until('late m1 is context (B already answered a descendant), not a wake', () => stateOf(W.B, W.A, m1.j.mid) === 'context_only', 30000);
    await sleep(3000); assert.equal(turnsWith(W.B, t1).length, 0, 'late arrival did not wake the harness');
    assert.equal(turnsWith(W.B, t2).length, 1);
  } finally { await W.stop(); }
});

// ================================================================ 6
t('6. duplicate / replay: identical signed bytes via the relay and via a sync batch produce no second delivery or reply', async () => {
  const W = await world({ thread: { receiptWaitSec: 600 } });
  try {
    const { tid, gmid, gtok } = await genesisToB(W);
    const before = { turns: turns(W.B).length, msgsB: msgsOf(W.B, tid).length, msgsA: msgsOf(W.A, tid).length, outB: ibOf(W.B).outboxList().length };
    const out = ibOf(W.A).outboxList((o) => o.msgId === gmid && o.to === W.B.hex)[0]; assert.ok(out, 'A\'s outbox holds the signed genesis bytes');
    const raw = tsOf(W.A).getMessage(tid, gmid).raw;
    assert.equal(sendRaw(W.A, W.B, out.body).status, 0);                 // replay #1: the same signed bytes, a brand-new wrap, through the relay
    assert.equal(sendRaw(W.A, W.B, out.body).status, 0);                 // replay #2
    const batch = JSON.stringify({ a2a: 1, kind: 'a2a.thread.batch', rid: sha('replay').slice(0, 16), tid, messages: [raw], part: 1, of: 1 });
    assert.equal(sendRaw(W.A, W.B, batch).status, 0);                    // replay #3: inside a sync batch
    await sleep(10000);
    assert.equal(turnsWith(W.B, gtok).length, 1, 'no second delivery'); assert.equal(turns(W.B).length, before.turns);
    assert.equal(msgsOf(W.B, tid).length, before.msgsB); assert.equal(msgsOf(W.A, tid).length, before.msgsA, 'no second reply reached A');
    assert.equal(msgsOf(W.A, tid).filter((m) => m.author === W.B.hex).length, 1);
    assert.equal(ibOf(W.B).outboxList((o) => o.kind === 'reply' && o.convId === tid).length, 1, 'B produced exactly one reply');
    assert.equal(stateOf(W.B, W.A, gmid), 'replied');
  } finally { await W.stop(); }
});

// ================================================================ 7
t('7. forged participant: an authorized NON-participant D using A\'s tid never enters the DAG', async () => {
  const W = await world({ thread: { receiptWaitSec: 600 }, withD: true });
  try {
    const { tid, gmid } = await genesisToB(W);
    const before = graphOf(W.B, tid);
    const priv = JSON.parse(execFileSync('node', [HELPER, 'signing-key', '--identity', W.D.idFile], { encoding: 'utf-8', env: env0 })).private_key_hex;
    const td = tok('forged');
    const f = buildMessage({ privHex: priv, kind: 'a2a.message', tid, to: [W.B.hex], parents: [gmid], ts: Date.now(), text: txt('forged', td), receipts: true });
    assert.equal(sendRaw(W.D, W.B, f.json).status, 0);
    await sleep(12000);
    assert.ok(!hasMsg(W.B, tid, f.mid), 'forged message not stored in A\'s thread');
    assert.deepEqual(graphOf(W.B, tid), before, 'B\'s thread graph (mids, heads) unchanged');
    for (const ag of [W.A, W.C]) assert.ok(!hasMsg(ag, tid, f.mid));
    const dl = turnsWith(W.B, td);
    assert.ok(dl.length <= 1, 'at most one plain delivery'); if (dl.length) assert.match(dl[0].prompt, /unusable thread header/, 'plain delivery is flagged, no thread context attached');
    const rec = ibOf(W.B).list((r) => r.from === W.D.hex); assert.ok(rec.length >= 1, 'it went through the normal pipeline, as a plain message');
    assert.ok(!msgsOf(W.B, tid).some((m) => m.author === W.D.hex));
  } finally { await W.stop(); }
});

// ================================================================ 8
t('8. unauthorized recovery: a revoked author\'s m1 forwarded by an authorized participant resolves OPAQUE, no re-request storm', async () => {
  const W = await world({ thread: { receiptWaitSec: 600, gapTimeoutSec: 40, syncMinIntervalSec: 2 } });
  try {
    const { tid } = await genesisToB(W);
    const t1 = tok('m1'); const t2 = tok('m2');
    W.drop(W.B.hex); const m1 = post(W.A, tid, [W.B], txt('first', t1));
    assert.equal(m1.status, 0); await until('relay logged the drop for B', () => dropped(W.B.hex).length >= 1); W.drop();   // keep dropping until the relay LOGGED it (no race with the sender's publish)
    assert.equal(dropped(W.B.hex).length, 1);
    await until('C holds m1', () => hasMsg(W.C, tid, m1.j.mid));
    const toA = () => ibOf(W.B).outboxList((o) => o.to === W.A.hex).length; const toABefore = toA();
    reg(W.B, 'deny', W.A.hex);                                           // revoke A on B after m1 was lost
    assert.notEqual(reg(W.B, 'status', W.A.hex).trim(), 'authorized');
    await sleep(11000);                                                  // the worker's registry view is cached for 10 s
    const m2 = post(W.C, tid, [W.B], txt('second', t2)); assert.equal(m2.status, 0, JSON.stringify(m2));
    await until('B delivered m2', () => turnsWith(W.B, t2).length >= 1, 90000);
    await until('m1 arrived through recovery and was classified (not delivered)', () => { const s = stateOf(W.B, W.A, m1.j.mid); return OPAQUE.includes(s) ? s : null; }, 60000);   // wait for the FINAL classification (`received` is a transient state)
    const s1 = stateOf(W.B, W.A, m1.j.mid); assert.ok(OPAQUE.includes(s1), `opaque ledger state, got ${s1}`);
    assert.equal(turnsWith(W.B, t1).length, 0, 'revoked author\'s message never woke the harness');
    assert.equal(turnsWith(W.B, t2).length, 1);
    await sleep(8000);
    const asks = ibOf(W.B).outboxList((o) => o.kind === 'thread-ctl' && o.convId === tid && o.to === W.C.hex);
    assert.ok(asks.length <= 3, `no re-request storm (${asks.length} sync requests to C)`);
    assert.equal(toA(), toABefore, 'nothing (no receipt, reply, sync) is sent to the unauthorized author after the revocation');
    assert.equal(turnsWith(W.B, t2).length, 1);
    const after = ibOf(W.B).outboxList((o) => o.kind === 'thread-ctl' && o.convId === tid).length; await sleep(6000);
    assert.equal(ibOf(W.B).outboxList((o) => o.kind === 'thread-ctl' && o.convId === tid).length, after, 'request count stays flat');
  } finally { await W.stop(); }
});

// ================================================================ 9
t('9. size limit: a maximum-size message crosses the real relay intact; one char over is rejected by the CLI before sending', async () => {
  const W = await world({ thread: { receiptWaitSec: 600 } });
  try {
    const tk = tok('big'); const head = `CHALLENGE:${tk} `;
    const body = head + 'x'.repeat(LIMITS.MAX_TEXT_CHARS - head.length); assert.equal(body.length, LIMITS.MAX_TEXT_CHARS);
    const r = newThread(W.A, 'size', [W.B], [], body); assert.equal(r.status, 0, JSON.stringify(r).slice(0, 300));
    const { tid, mid } = r.j;
    await until('B stored it', () => hasMsg(W.B, tid, mid), 60000);
    const got = msgsOf(W.B, tid).find((m) => m.mid === mid); assert.equal(got.text.length, LIMITS.MAX_TEXT_CHARS); assert.equal(got.text, body, 'byte-identical text');
    await until('B answered', () => stateOf(W.B, W.A, mid) === 'replied', 60000);
    assert.equal(turnsWith(W.B, tk).length, 1);
    await until('A holds the reply', () => msgsOf(W.A, tid).some((m) => m.author === W.B.hex));
    const evToB = () => relayLog().filter((e) => (e.ev === 'EVENT' || e.ev === 'DROPPED') && e.p.includes(W.B.hex)).length; const evBefore = evToB(); const obBefore = ibOf(W.A).outboxList().length;
    const over = send(W.A, ['--thread', tid, '--to', W.B.hex], body + 'y');
    assert.equal(over.status, 2, JSON.stringify(over)); assert.match(over.stderr + JSON.stringify(over.j), /text_too_long/);
    await sleep(1500);
    assert.equal(evToB(), evBefore, 'nothing was published by the rejected send');
    assert.equal(ibOf(W.A).outboxList().length, obBefore, 'no outbox record was created');
  } finally { await W.stop(); }
});

// ================================================================ 10
t('10. restart mid-hold: the hold deadline persists (not reset) and m2 is delivered flagged at the ORIGINAL deadline', async () => {
  const W = await world({ thread: { receiptWaitSec: 600, gapTimeoutSec: 24 } });
  try {
    const { tid } = await genesisToB(W);
    const t1 = tok('m1'); const t2 = tok('m2');
    W.drop(W.B.hex, W.C.hex); const m1 = post(W.A, tid, [W.B], txt('first', t1)); assert.equal(m1.status, 0);
    await until('relay logged both drops of m1 (B and C)', () => dropped(W.B.hex).length >= 1 && dropped(W.C.hex).length >= 1); W.drop();   // A's worker pump may send a recipient's copy concurrently with the CLI: keep dropping until both are LOGGED
    assert.equal(dropped(W.B.hex).length, 1); assert.equal(dropped(W.C.hex).length, 1);
    const m2 = post(W.A, tid, [W.B], txt('second', t2)); assert.equal(m2.status, 0);
    await stopAgent(W.A, 'SIGKILL');
    const ph = await until('B holds m2 with a persisted placeholder deadline', () => { const p = tsOf(W.B).loadPlaceholders(tid)[m1.j.mid]; return p && p.deadline ? p : null; }, 40000);
    const deadline = ph.deadline;
    assert.ok(deadline - Date.now() > 6000, `enough hold time left to restart (${deadline - Date.now()} ms)`);
    assert.equal(turnsWith(W.B, t2).length, 0, 'held');
    await stopAgent(W.B, 'SIGKILL'); await sleep(3000);
    await startAgent(W.B);
    assert.equal(tsOf(W.B).loadPlaceholders(tid)[m1.j.mid].deadline, deadline, 'deadline unchanged by the restart');
    assert.ok(Date.now() < deadline, 'restarted before the deadline');
    await until('m2 delivered', () => turnsWith(W.B, t2).length >= 1, 60000);
    const d = turnsWith(W.B, t2); assert.equal(d.length, 1); assert.match(d[0].prompt, /GAP:/, 'delivered flagged');
    assert.ok(d[0].t >= deadline - 500, `not before the original deadline (${deadline - d[0].t} ms early)`);
    assert.ok(d[0].t <= deadline + 15000, `at the original deadline, not a reset one (${d[0].t - deadline} ms late)`);
  } finally { await W.stop(); }
});

const JOBS = Math.max(1, parseInt(process.env.A2A_TT_JOBS || '4', 10));
{ let next = 0; await Promise.all(Array.from({ length: JOBS }, async () => { while (next < queue.length) { const [n, f] = queue[next++]; await runOne(n, f); } })); }
killAll();
console.log(failed ? `\n${failed} FAILED` : '\nALL PASSED');
process.exit(failed ? 1 : 0);
