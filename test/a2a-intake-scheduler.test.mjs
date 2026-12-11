// a2a-intake-scheduler.test.mjs - the hook pipeline end to end with the REAL daemon, the REAL hooks and a slow-hook fake (test/lib/slow-hook.sh stands for the
// per-process cost of native Windows; the verdict inside is the real classifier's). Hermetic: no relay, no identity, no network, no model (fake-claude).
//   1. burst acceptance (receipt, receipt, reply): admission never waits on a hook, the reply runs before the second receipt, no timeout, one adapter call
//   2. replay: a restart and re-offers of the same ids (live, poll, re-wrapped envelope) add no record, no stage and no adapter call
//   3. termination: a hung hook is killed as a process group, its lock stays until that is proven, and the record is then re-run
//   4. overflow: a full queue drops from memory only; every record is classified through the replay scan
// Run: node test/a2a-intake-scheduler.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, existsSync, cpSync, rmSync, readdirSync, openSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { Worker, loadWakeConfig } from '../lib/a2a-worker.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-intake-sched-'));
const kids = []; const stateDirs = [];
process.on('exit', () => {
  for (const p of kids) { try { process.kill(-p, 'SIGKILL'); } catch {} try { process.kill(p, 'SIGKILL'); } catch {} }
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
  for (const d of stateDirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hex = (n) => n.toString(16).padEnd(64, '0');   // distinct 10-char prefixes (the intake log shows id[0..10])
const PEER = 'a'.repeat(64); const SELF = 'b'.repeat(64); const STRANGER = 'd'.repeat(64);
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 6).join('\n        ')}`); } }
async function until(fn, ms, what) { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timeout waiting for ${what}`); await sleep(50); } }

const STUB_HELPER = `import { readFileSync, existsSync, statSync, openSync, readSync, closeSync } from 'node:fs';
const cmd = process.argv[2]; const i = process.argv.indexOf('--identity'); const dir = process.argv[i + 1].replace(/identity\\.json$/, '');
if (cmd === 'check-messages') { try { process.stdout.write(readFileSync(dir + 'stub-poll.json', 'utf-8')); } catch { process.stdout.write('{"messages":[],"complete":true}'); } }
else if (cmd === 'watch') { const f = dir + 'watch-feed.ndjson'; let off = 0; setInterval(() => { if (!existsSync(f)) return; const n = statSync(f).size; if (n <= off) return; const fd = openSync(f, 'r'); const b = Buffer.alloc(n - off); readSync(fd, b, 0, n - off, off); closeSync(fd); off = n; process.stdout.write(b); }, 15); }
`;

let seq = 0;
function mkProject({ slow = null, env = {}, wake = true, live = true } = {}) {
  const base = join(TMP, `p${++seq}`); const project = join(base, 'project'); const lib = join(base, 'lib');
  mkdirSync(join(project, '.claude', 'agent'), { recursive: true });
  cpSync(join(REPO, 'lib'), lib, { recursive: true });
  cpSync(join(REPO, 'claude_conf', 'hooks'), join(project, '.claude', 'hooks'), { recursive: true });
  writeFileSync(join(lib, 'sphere-helper.mjs'), STUB_HELPER);
  const agent = join(project, '.claude', 'agent');
  writeFileSync(join(agent, 'identity.json'), JSON.stringify({ public_key: '02' + SELF }));
  writeFileSync(join(agent, 'config.json'), JSON.stringify({ agent_nametag: 'me', owner_npub: '', owner_nametag: '', group: { relays: ['ws://127.0.0.1:1'] } }));
  const realHook = join(project, '.claude/hooks/on-dm.sh');
  writeFileSync(join(agent, 'daemon.json'), JSON.stringify({ relays: ['ws://127.0.0.1:1'], hooks: { on_dm: slow ? join(HERE, 'lib/slow-hook.sh') : '.claude/hooks/on-dm.sh', on_group_message: '.claude/hooks/on-group-message.sh' } }));
  const ws = join(base, 'ws'); mkdirSync(ws);
  const projectsDir = join(base, 'projects');
  if (wake) writeFileSync(join(agent, 'a2a-wake.json'), JSON.stringify({ version: 1, enabled: true, harness: 'claude', workspace: ws, session: 'a2a-test', timeoutSec: 5, sweepSec: 3600, backoffSec: [0.01], replyBackoffMs: 10, maxDispatchAttempts: 2, maxReplyAttempts: 3,
    claude: { bin: join(HERE, 'lib/fake-claude.mjs'), projectsDir }, codex: { bin: join(HERE, 'lib/fake-codex.mjs') } }));
  const penv = { ...process.env, CLAUDE_PROJECT_DIR: project, AGENT_REGISTRY_FILE: join(agent, 'agent-registry.json'), TEAM_SPHERE_HELPER: join(lib, 'sphere-helper.mjs'),
    FAKE_LOG: join(base, 'fake.log'), FAKE_CTL: join(base, 'ctl.json'), FAKE_STORE: join(base, 'store'), FAKE_HELPER_LOG: join(base, 'sent.jsonl'), FAKE_HELPER_COUNT: join(base, 'sent.count'), FAKE_HELPER_FAIL_FIRST: '0',
    ...(slow ? { A2A_TEST_REAL_HOOK: realHook, A2A_TEST_PRE_MS: String(slow.pre), A2A_TEST_POST_MS: String(slow.post) } : {}), ...env };
  const stateDir = execFileSync('bash', ['-c', `. "${join(project, '.claude/hooks/state-dir.sh')}" 2>/dev/null && printf '%s' "$STATE_DIR"`], { env: penv, encoding: 'utf-8' });
  rmSync(stateDir, { recursive: true, force: true }); mkdirSync(stateDir, { recursive: true }); stateDirs.push(stateDir);
  const reg = (...a) => execFileSync('bash', [join(project, '.claude/hooks/agent-registry.sh'), ...a], { encoding: 'utf-8', env: penv });
  reg('upsert-pending', '--pubkey', PEER, '--name', 'peer-bee', '--intro', 'hi'); reg('authorize', PEER, 'chat');
  const P = { base, project, lib, agent, penv, ib: new Inbox(inboxRootFor(project)), logFile: join(base, 'daemon.log'), feed: join(agent, 'watch-feed.ndjson'), poll: join(agent, 'stub-poll.json'), live, ws, projectsDir, daemons: [] };
  P.start = () => {
    const out = openSync(P.logFile, 'a');
    const d = spawn(process.execPath, [join(lib, 'sphere-daemon.mjs'), 'start', '--project', project, '--interval', '1', ...(live ? ['--live'] : [])], { cwd: project, env: penv, stdio: ['ignore', out, out], detached: true });
    kids.push(d.pid); P.daemons.push(d); P.d = d; return d;
  };
  P.stop = async () => { const d = P.d; if (!d) return; try { process.kill(d.pid, 'SIGTERM'); } catch {} await until(() => d.exitCode !== null || d.signalCode !== null, 20000, 'daemon exit'); };
  P.heartbeat = () => JSON.parse(readFileSync(join(stateDir, 'daemon-heartbeat.json'), 'utf-8'));
  P.log = () => (existsSync(P.logFile) ? readFileSync(P.logFile, 'utf-8') : '');
  P.intake = () => P.log().split('\n').filter((l) => /\sintake id=/.test(l)).map((l) => { const o = {}; for (const m of l.matchAll(/(\w+)=(\S+)/g)) o[m[1]] = m[2]; return o; });
  P.invokes = () => { try { return readFileSync(penv.FAKE_LOG, 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.ev === 'init').length; } catch { return 0; } };
  return P;
}
const dm = (n, from, body) => ({ id: hex(n), type: 'dm', from, to: SELF, body, timestamp: '2026-01-01T00:00:00Z', wrap_created_at: Math.floor(Date.now() / 1000), priority: false, read: false });
const feed = (P, m) => appendFileSync(P.feed, JSON.stringify(m) + '\n');
const rcpt = (stage, n) => JSON.stringify({ a2a: 1, kind: 'a2a.receipt', id: n.toString(16).padStart(32, '0'), inReplyTo: 'c'.repeat(64), correlationId: 'conv-1', stage });
const chat = (text) => JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'env-reply-1', correlationId: 'conv-1', text });
const pidAlive = (pid) => {   // signalable and not a zombie (/proc where it exists, `ps` elsewhere)
  try { process.kill(pid, 0); } catch (e) { return e.code === 'EPERM'; }
  try { return !/^ Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf-8').split(')')[1] || ''); } catch { return !/^Z/.test(spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf-8' }).stdout.trim()); }
};

console.log('==============================================================');
console.log(' A2A INTAKE SCHEDULER (hermetic, real daemon + real hooks)');
console.log('==============================================================');

await t('burst: admission never waits on a hook; the reply runs before the second receipt; no timeout; one adapter call', async () => {
  const H_PRE = 6000; const H_POST = 2000;
  const P = mkProject({ slow: { pre: H_PRE, post: H_POST }, env: { A2A_HOOK_TIMEOUT_MS: '30000' } });
  P.start();
  await until(() => /Starting live relay watcher/.test(P.log()), 15000, 'daemon up'); await sleep(300);
  const t0 = Date.now();
  feed(P, dm(1, PEER, rcpt('received', 1))); await sleep(50);
  feed(P, dm(2, PEER, rcpt('processing', 2))); await sleep(50);
  feed(P, dm(3, PEER, chat('hello')));
  // admission: all three are durable while the first hook (about 9 s) is still running
  await until(() => [1, 2, 3].every((n) => P.ib.get(hex(n))), 1500, 'all three spooled'); const admitted = Date.now() - t0;
  assert.ok(admitted < 1500, `spooled after ${admitted} ms`);
  assert.ok(![1, 2, 3].some((n) => P.ib.get(hex(n)).state !== 'received'), 'nothing is classified yet: the first hook is still running');
  await until(() => P.intake().length >= 3, 90000, 'three intake lines');
  const by = Object.fromEntries(P.intake().map((o) => [o.id, o])); const R1 = by[hex(1).slice(0, 10)]; const R2 = by[hex(2).slice(0, 10)]; const RP = by[hex(3).slice(0, 10)];
  assert.ok(R1 && R2 && RP, 'one intake line per record');
  for (const o of [R1, R2, RP]) { assert.ok(Number(o.rx_to_spool) <= 500, `arrival-to-spool ${o.rx_to_spool} ms`); assert.equal(o.hook_rc, 'ok'); assert.equal(o.term, 'released'); }
  assert.deepEqual([R1, RP, R2].map((o) => Number(o.hook_spawn_ms)).every((v, i, a) => i === 0 || v > a[i - 1]), true, 'order: receipt 1, then the reply, then receipt 2: ' + JSON.stringify([R1, RP, R2]));
  assert.equal(RP.class, 'H'); assert.equal(R2.class, 'L');
  const R = Number(R1.hook_close_ms) - Number(RP.spool_ms); const Hrep = Number(RP.hook_close_ms) - Number(RP.hook_spawn_ms);
  assert.ok(Number(RP.verdict_ms) > 0, 'the classifier verdict time is read from the ledger');
  assert.ok(Number(RP.verdict_ms) - Number(RP.spool_ms) <= R + Hrep + 2000, `reply verdict ${Number(RP.verdict_ms) - Number(RP.spool_ms)} ms > R(${R}) + H(${Hrep}) + 2 s`);
  assert.ok(Number(RP.hook_spawn_ms) - Number(R1.hook_close_ms) < 1500, 'the reply starts right after the running hook');
  assert.ok(Number(R2.verdict_ms) - Number(RP.hook_close_ms) <= 2 * (Hrep + 1000) + 2000, 'the second receipt is not starved');
  assert.ok(!/hook_timeout|hook failed|termination NOT proven/.test(P.log()), 'no timeout, no failure');
  const hb = P.heartbeat().intake; assert.equal(hb.durationSamples, 3, 'every hook that exited on its own fed the aging limit'); assert.ok(hb.agingMs >= 30000 && hb.agingMs <= 300000);
  assert.match(RP.cls_verdicts || '', /:queued/, 'the classifier timing line reached the daemon log'); assert.equal(P.ib.get(hex(3)).state, 'queued'); assert.equal(P.ib.get(hex(1)).state, 'loop_suppressed'); assert.equal(P.ib.get(hex(2)).state, 'loop_suppressed');
  // the worker: one model turn, for the reply only
  const lc = loadWakeConfig(P.project); assert.ok(lc.ok, String(lc.errors));
  Object.assign(process.env, { FAKE_LOG: P.penv.FAKE_LOG, FAKE_CTL: P.penv.FAKE_CTL, FAKE_STORE: P.penv.FAKE_STORE, FAKE_HELPER_LOG: P.penv.FAKE_HELPER_LOG, FAKE_HELPER_COUNT: P.penv.FAKE_HELPER_COUNT, FAKE_HELPER_FAIL_FIRST: '0', CLAUDE_PROJECT_DIR: P.project, TEAM_SPHERE_HELPER: P.penv.TEAM_SPHERE_HELPER, AGENT_REGISTRY_FILE: P.penv.AGENT_REGISTRY_FILE });
  const w = new Worker({ project: P.project, cfg: lc.cfg, log: () => {} });
  await w.start(); for (let i = 0; i < 40 && P.invokes() < 1; i++) { await w.drain(); await sleep(100); } await w.drain(); await sleep(300); w.stop();
  assert.equal(P.invokes(), 1, 'exactly one adapter call (the reply), none for the receipts');
  await P.stop();
});

await t('replay: a restart and re-offers (poll, re-wrapped envelope) add no record, no stage and no adapter call', async () => {
  const P = mkProject({ live: false });
  P.start(); await sleep(1500);
  const msgs = [dm(11, PEER, rcpt('received', 11)), dm(12, PEER, chat('one')), dm(13, STRANGER, 'hi')];
  writeFileSync(P.poll, JSON.stringify({ messages: msgs, complete: true }));
  await until(() => msgs.every((m) => ['classified', 'queued', 'loop_suppressed', 'review'].includes(P.ib.get(m.id)?.state)), 60000, 'all classified');
  const snap = () => JSON.stringify(readdirSync(join(inboxRootFor(P.project), 'inbox')).sort().map((f) => { const r = JSON.parse(readFileSync(join(inboxRootFor(P.project), 'inbox', f), 'utf-8')); return [r.id, r.state, r.events.length, r.attempts]; }));
  await sleep(1500); const before = snap(); const nBefore = readdirSync(join(inboxRootFor(P.project), 'inbox')).length;
  await P.stop(); P.start(); await sleep(1500);
  // same ids again (poll route), plus the same signed envelope under a NEW outer id
  writeFileSync(P.poll, JSON.stringify({ messages: [...msgs, dm(14, PEER, chat('one'))], complete: true }));
  await sleep(3500);
  assert.equal(snap(), before, 'no new stage event, no new attempt');
  assert.equal(readdirSync(join(inboxRootFor(P.project), 'inbox')).length, nBefore, 'no new spool record (the re-wrap collapses by envelope id)');
  assert.equal(P.invokes(), 0, 'no adapter call');
  await P.stop();
});

await t('termination: a hung hook is killed as a group, its lock stays until that is proven, then the record is re-run', async () => {
  const once = join(TMP, 'hang-once'); writeFileSync(once, '1'); const pidFile = join(TMP, 'hang.pid');
  const P = mkProject({ slow: { pre: 0, post: 0 }, live: false, env: { A2A_HOOK_TIMEOUT_MS: '2500', A2A_TEST_HANG_ONCE: once, A2A_TEST_HANG_PIDFILE: pidFile } });
  P.start(); await sleep(1500);
  writeFileSync(P.poll, JSON.stringify({ messages: [dm(21, STRANGER, 'hi')], complete: true }));
  await until(() => existsSync(pidFile), 15000, 'hung hook started'); const gpid = Number(readFileSync(pidFile, 'utf-8'));
  assert.ok(pidAlive(gpid), 'the hook left a running grandchild');
  const locks = () => readdirSync(join(inboxRootFor(P.project), 'locks')).filter((f) => f.endsWith('.hooklock'));
  assert.equal(locks().length, 1, 'the per-record lock exists while the hook runs');
  await until(() => /hook failed for .*hook_timeout/.test(P.log()), 20000, 'timeout handled');
  assert.ok(!pidAlive(gpid), 'the grandchild is dead when the lock was released (group kill proven)');
  assert.equal(locks().length, 0, 'the lock is gone once termination is proven');
  await until(() => P.ib.get(hex(21))?.state === 'review', 30000, 're-run classified the record');
  assert.equal(P.ib.get(hex(21)).attempts.hook, 2, 'exactly one re-run after the proven termination');
  assert.match(P.log(), /hook_rc=hook_timeout/);
  await P.stop();
});

await t('overflow: a full queue drops from memory only; every record is classified through the replay scan', async () => {
  const P = mkProject({ live: false, wake: false, env: { A2A_SCHED_MAX: '2' } });
  P.start(); await sleep(1500);
  const ms = [31, 32, 33, 34, 35, 36].map((n) => dm(n, STRANGER, `hello ${n}`));
  writeFileSync(P.poll, JSON.stringify({ messages: ms, complete: true }));
  await until(() => ms.every((m) => P.ib.get(m.id)?.state === 'review' || P.ib.get(m.id)?.state === 'classified'), 90000, 'all classified');
  assert.equal(readdirSync(join(inboxRootFor(P.project), 'inbox')).length, 6, 'nothing lost, nothing duplicated');
  assert.ok(ms.every((m) => P.ib.get(m.id).attempts.hook === 1), 'each record ran exactly once');
  await P.stop();
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
