// a2a-intake-scheduler.test.mjs - the hook pipeline end to end with the REAL daemon, the REAL hooks and a slow-hook fake (test/lib/slow-hook.sh stands for the
// per-process cost of native Windows; the verdict inside is the real classifier's). Hermetic: no relay, no identity, no network, no model (fake-claude).
//   1. burst acceptance (receipt, receipt, reply): admission never waits on a hook, the reply runs before the second receipt, no timeout, one adapter call
//   2. replay: a restart and re-offers of the same ids (live, poll, re-wrapped envelope) add no record, no stage and no adapter call
//   3. termination: a hung hook is killed as a process group, its lock stays until that is proven, and the record is then re-run
//   4. overflow: a full queue drops from memory only; every record is classified through the replay scan
// Run: node test/a2a-intake-scheduler.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, existsSync, cpSync, rmSync, readdirSync, openSync, symlinkSync, utimesSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { bindingFileOf } from '../lib/a2a-binding.mjs';
import { fileURLToPath } from 'node:url';
import { Inbox, inboxRootFor } from '../lib/a2a-inbox.mjs';
import { Worker, loadWakeConfig } from '../lib/a2a-worker.mjs';
import { newExecTag as newTag } from '../lib/a2a-hook-exec.mjs';
import { procStartToken as procTok } from '../lib/a2a-platform.mjs';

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
  P.heartbeat = () => { try { return JSON.parse(readFileSync(join(stateDir, 'daemon-heartbeat.json'), 'utf-8')); } catch { return {}; } };
  P.log = () => (existsSync(P.logFile) ? readFileSync(P.logFile, 'utf-8') : '');
  P.intake = () => P.log().split('\n').filter((l) => /\sintake id=/.test(l)).map((l) => { const o = { t: Date.parse(/^\[([^\]]+)\]/.exec(l)?.[1]) }; for (const m of l.matchAll(/(\w+)=(\S+)/g)) o[m[1]] = m[2]; return o; });
  P.lockDir = () => P.ib.dirs.locks;
  P.lockOf = (id) => join(P.lockDir(), `hook-${createHash('sha1').update(id).digest('hex').slice(0, 24)}.hooklock`);
  P.locks = () => readdirSync(P.lockDir()).filter((f) => f.endsWith('.hooklock'));
  P.putRecord = (m) => P.ib.put(m, { route: 'live', to: SELF });
  P.mkLock = (id, rec) => { const f = join(P.lockDir(), `hook-${createHash('sha1').update(id).digest('hex').slice(0, 24)}.hooklock`); writeFileSync(f, JSON.stringify({ pid: spawnSync('true').pid, ownerStart: null, execTag: null, spawnAt: Date.now(), t: Date.now(), token: 'old', pgid: null, pgidStart: null, phase: 'running', ...rec }), { mode: 0o600 }); return f; };
  P.mkMarker = (id, gen = {}) => { const hash = createHash('sha1').update(id).digest('hex').slice(0, 24); const f = join(P.lockDir(), `hook-${hash}.release`); writeFileSync(f, JSON.stringify({ v: 1, hash, token: 'old', execTag: null, at: Date.now(), ...gen }), { mode: 0o600 }); return f; };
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
  await until(() => P.heartbeat().intake?.durationSamples === 3, 3000, 'every hook that exited on its own fed the aging limit').catch(() => {}); const hb = P.heartbeat().intake; assert.equal(hb.durationSamples, 3, 'every hook that exited on its own fed the aging limit'); assert.ok(hb.agingMs >= 30000 && hb.agingMs <= 300000);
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
  writeFileSync(P.poll, JSON.stringify({ messages: [dm(21, STRANGER, 'hi'), dm(22, STRANGER, 'second')], complete: true }));
  await until(() => existsSync(pidFile), 15000, 'hung hook started'); const gpid = Number(readFileSync(pidFile, 'utf-8'));
  assert.ok(pidAlive(gpid), 'the hook left a running grandchild');
  const locks = () => readdirSync(join(inboxRootFor(P.project), 'locks')).filter((f) => f.endsWith('.hooklock'));
  assert.equal(locks().length, 1, 'the per-record lock exists while the hook runs');
  const lockRec = JSON.parse(readFileSync(join(P.lockDir(), locks()[0]), 'utf-8'));
  assert.match(lockRec.execTag, /^[0-9a-f]{16}$/, 'the execution tag is in the lock written before the spawn'); assert.equal(lockRec.phase, 'running');
  await until(() => { try { return JSON.parse(readFileSync(join(P.lockDir(), locks()[0]), 'utf-8')).pgidStart; } catch { return null; } }, 3000, 'creation identity recorded');
  assert.ok(spawnSync('ps', ['-A', '-o', 'args='], { encoding: 'utf-8' }).stdout.includes(`--a2a-exec=${lockRec.execTag}`), 'the running hook carries the same tag on its command line');
  await until(() => /hook failed for .*hook_timeout/.test(P.log()), 20000, 'timeout handled');
  assert.ok(!pidAlive(gpid), 'the grandchild is dead when the lock was released (group kill proven)');
  assert.ok(!existsSync(P.lockOf(hex(21))), 'the lock of A is gone once termination is proven');
  await until(() => P.ib.get(hex(21))?.state === 'review', 30000, 're-run classified the record');
  assert.equal(P.ib.get(hex(21)).attempts.hook, 2, 'exactly one re-run after the proven termination');
  assert.match(P.log(), /hook_rc=hook_timeout/);
  // the freeze (daemon wiring): record B was admitted while A's hook hung; its hook must NOT start before A's termination was proven
  await until(() => P.ib.get(hex(22))?.state === 'review', 30000, 'B classified');
  const lines = P.intake(); const aReleased = lines.find((o) => o.id === hex(21).slice(0, 10) && o.term === 'released' && o.hook_rc === 'hook_timeout'); const bRun = lines.find((o) => o.id === hex(22).slice(0, 10));
  assert.ok(aReleased && bRun, 'both lines'); assert.ok(Number(bRun.hook_spawn_ms) >= aReleased.t - 5, `B started ${aReleased.t - Number(bRun.hook_spawn_ms)} ms BEFORE A was proven gone`);
  assert.ok(lines.some((o) => o.id === hex(21).slice(0, 10) && o.term === 'terminating'), 'the timeout leaves its own line at once');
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


await t('release poke: when the timed-out record FAILS for good (attempt budget 1) nothing unblocks it, yet the queued record resumes the moment the termination is proven', async () => {
  const once = join(TMP, 'hang-once-2'); writeFileSync(once, '1'); const pidFile = join(TMP, 'hang2.pid');
  const P = mkProject({ slow: { pre: 0, post: 0 }, live: false, env: { A2A_HOOK_TIMEOUT_MS: '1500', A2A_MAX_HOOK_ATTEMPTS: '1', A2A_TEST_HANG_ONCE: once, A2A_TEST_HANG_PIDFILE: pidFile } });
  P.start(); await sleep(1500);
  writeFileSync(P.poll, JSON.stringify({ messages: [dm(61, STRANGER, 'A'), dm(62, STRANGER, 'B')], complete: true }));
  await until(() => P.ib.get(hex(62))?.state === 'review', 30000, 'B classified'); assert.equal(P.ib.get(hex(61)).state, 'failed', 'A hit its attempt budget');
  await P.stop();
});

await t('an unproven lock FREEZES every hook with no automatic exit (prolonged is only reported); the explicit hook-release verb ends it; the doctor names the lock file and the verb', async () => {
  const P = mkProject({ live: false, wake: false, env: { A2A_HOOK_TIMEOUT_MS: '1500', A2A_HELD_REPROBE_MS: '300' } });
  const A = dm(41, STRANGER, 'record A'); const C = dm(42, STRANGER, 'record C');
  P.putRecord(A); P.putRecord(C);
  const grp = spawn('bash', ['-c', 'sleep 300 & wait'], { stdio: 'ignore', detached: true }); kids.push(grp.pid);   // an untagged survivor of a dead daemon's run
  const lockFile = P.mkLock(A.id, { pgid: grp.pid }); const hash10 = createHash('sha1').update(A.id).digest('hex').slice(0, 10);
  P.start();
  await until(() => JSON.stringify(P.heartbeat().degraded || []).includes(`hook_freeze_prolonged:${hash10}`), 40000, 'the prolonged finding (3 x 1.5 s)');
  await sleep(4500);   // 3 x the timeout again: a lift (at the report or at the next probe) would have classified C by now
  assert.equal(P.ib.get(C.id).state, 'received', 'STILL frozen after the 3x milestone: no hook ran, nothing was classified'); assert.equal(P.ib.get(C.id).attempts.hook, 0);
  assert.ok(existsSync(lockFile)); assert.match(JSON.stringify(P.heartbeat().degraded), new RegExp(`hook_termination_unproven:${hash10}`));
  // the doctor names the lock file and the verb
  const doc = spawnSync(process.execPath, [join(REPO, 'lib/a2a-doctor.mjs'), '--project', P.project, '--json'], { encoding: 'utf-8', env: { ...process.env, CLAUDE_PROJECT_DIR: P.project } });
  assert.match(doc.stdout, new RegExp(`hook-${hash10}\\*\\.hooklock`)); assert.match(doc.stdout, new RegExp(`hook-release --project \\. --id ${hash10} --yes`));
  // the intake is an OUTAGE even though the heartbeat is fresh: `status --probe` says so
  const probe = spawnSync(process.execPath, [join(P.lib, 'sphere-daemon.mjs'), 'status', '--probe', '--project', P.project], { encoding: 'utf-8', env: P.penv });
  assert.equal(probe.status, 4, probe.stdout); assert.match(probe.stdout, /DEGRADED.*hook_termination_unproven/);
  // a STALE marker (another execution's token) never releases this one, and is discarded
  const stale = P.mkMarker(A.id, { token: 'someone-else' }); await sleep(1500);
  assert.ok(!existsSync(stale), 'the stale marker was discarded'); assert.ok(existsSync(lockFile), 'and nothing was released'); assert.equal(P.ib.get(C.id).state, 'received');
  // the verb through a differently spelled path to the same project sees the same running daemon (it shows the lock; it does not remove it by itself)
  const viaLink = join(TMP, `link-${seq}`); symlinkSync(P.project, viaLink);
  const lr = spawnSync(process.execPath, [join(P.lib, 'sphere-daemon.mjs'), 'hook-release', '--project', viaLink, '--id', hash10], { encoding: 'utf-8', env: P.penv });
  assert.equal(lr.status, 2, lr.stdout + lr.stderr); assert.match(lr.stderr, /WARNING/); assert.ok(existsSync(lockFile));
  // the verb: refuses without --yes, refuses an unknown id, then releases
  const cli = (...a) => spawnSync(process.execPath, [join(P.lib, 'sphere-daemon.mjs'), 'hook-release', '--project', P.project, ...a], { encoding: 'utf-8', env: P.penv });
  assert.equal(cli('--id', hash10).status, 2); assert.match(cli('--id', hash10).stderr, /WARNING.*NO process of that run is alive/); assert.ok(existsSync(lockFile), 'nothing released without --yes');
  assert.equal(cli('--id', 'abcdef0123').status, 1); assert.equal(cli('--id', 'xyz').status, 64);
  const rel = cli('--id', hash10, '--yes'); assert.equal(rel.status, 0, rel.stderr); assert.match(rel.stdout, /daemon applies it/);
  await until(() => P.ib.get(C.id)?.state === 'review' && P.ib.get(A.id)?.state === 'review', 40000, 'released: A and C classified');
  await until(() => !existsSync(lockFile), 10000, 'lock gone'); assert.equal(P.ib.get(A.id).attempts.hook, 1);
  assert.ok(!/hook_termination_unproven|hook_freeze_prolonged/.test(JSON.stringify(P.heartbeat().degraded)), 'flags cleared');
  await P.stop(); process.kill(-grp.pid, 'SIGKILL');
});
await t('hook-release with no daemon running removes the lock itself', async () => {
  const P = mkProject({ live: false, wake: false }); const A = dm(45, STRANGER, 'x'); P.putRecord(A);
  const lockFile = P.mkLock(A.id, { pgid: 4242 });
  const r = spawnSync(process.execPath, [join(P.lib, 'sphere-daemon.mjs'), 'hook-release', '--project', P.project, '--id', A.id, '--yes'], { encoding: 'utf-8', env: P.penv });   // a full record id works too
  assert.equal(r.status, 0, r.stderr); assert.ok(!existsSync(lockFile)); assert.match(r.stdout, /no daemon is running/);
});
await t('startup barrier: a lock whose owner looks ALIVE (e.g. a reused daemon pid) stays UNRESOLVED and keeps the freeze: a reason not to kill, never permission to start a hook', async () => {
  const P = mkProject({ live: false, wake: false, env: { A2A_HELD_REPROBE_MS: '300' } });
  const A = dm(46, STRANGER, 'A'); const C = dm(47, STRANGER, 'C'); P.putRecord(A); P.putRecord(C);
  const lockFile = P.mkLock(A.id, { pid: process.ppid, phase: 'held', t: Date.now() });   // owner pid alive (the test's own parent): reads as busy, held phase
  P.start(); await sleep(3500);
  assert.equal(P.ib.get(A.id).state, 'received', 'no hook started while a possibly-live run holds the lock'); assert.equal(P.ib.get(A.id).attempts.hook, 0);
  assert.equal(P.ib.get(C.id).state, 'received', 'NOT EVEN for another record (its classifier would scan the first one too)'); assert.equal(P.ib.get(C.id).attempts.hook, 0);
  assert.match(JSON.stringify(P.heartbeat().degraded), /hook_lock_unresolved/);
  rmSync(lockFile); await until(() => P.ib.get(A.id)?.state === 'review' && P.ib.get(C.id)?.state === 'review', 30000, 'resolved: the lock is gone, intake resumes');
  await P.stop();
});
await t('hook-release while the daemon is DOWN: the release marker is honoured by the startup barrier (the lock goes, nothing is killed, the records run)', async () => {
  const P = mkProject({ live: false, wake: false });
  const A = dm(48, STRANGER, 'A'); const C = dm(49, STRANGER, 'C'); P.putRecord(A); P.putRecord(C);
  const grp = spawn('bash', ['-c', 'sleep 300 & wait'], { stdio: 'ignore', detached: true }); kids.push(grp.pid);
  const lockFile = P.mkLock(A.id, { pgid: grp.pid }); P.mkMarker(A.id);
  P.start(); await until(() => P.ib.get(A.id)?.state === 'review' && P.ib.get(C.id)?.state === 'review', 40000, 'released at startup: A and C classified');
  assert.ok(!existsSync(lockFile)); assert.ok(pidAlive(grp.pid), 'the operator said it is gone: nothing was signalled'); assert.ok(!existsSync(lockFile.replace(/\.hooklock$/, '.release')), 'marker consumed');
  await P.stop(); process.kill(-grp.pid, 'SIGKILL');
});
await t('startup barrier: an outstanding lock of a dead daemon whose group is killable is recovered BEFORE any new hook starts, whatever its record\'s stage', async () => {
  const P = mkProject({ live: false, wake: false });
  const A = dm(43, STRANGER, 'A'); const C = dm(44, STRANGER, 'C'); P.putRecord(A); P.putRecord(C);
  P.ib.stage(A.id, 'classified');   // staged by a classifier that may still be alive (its stamp not applied): NOT received, so no replay would touch its lock
  const tag = newTag(); const pidf = join(TMP, 'barrier.pid');
  const live = spawn('bash', ['-c', `sleep 300 & echo $! > ${pidf}; wait`, 'x', `--a2a-exec=${tag}`], { stdio: 'ignore', detached: true }); kids.push(live.pid);
  await until(() => existsSync(pidf) && readFileSync(pidf, 'utf-8').trim(), 5000, 'child'); const child = Number(readFileSync(pidf, 'utf-8').trim());
  const lockFile = P.mkLock(A.id, { pgid: live.pid, execTag: tag, pgidStart: procTok(live.pid) });
  P.start();
  await until(() => P.ib.get(C.id)?.state === 'review', 40000, 'C classified');
  assert.ok(!pidAlive(child) && !pidAlive(live.pid), 'the old run (and its untagged child) was killed before any new hook');
  assert.ok(!existsSync(lockFile), 'its lock was removed after the proof');
  const c = await until(() => P.intake().find((o) => o.id === C.id.slice(0, 10)), 5000, 'C intake line'); assert.ok(Number(c.hook_spawn_ms) > 0);
  await P.stop();
});

for (const gate of ['state', 'binding']) {
  await t(`spawn-time gate (${gate}): flipped DURING a slow orphan recovery, no hook is spawned for the record`, async () => {
    const P = mkProject({ live: true, wake: false });
    P.start(); await until(() => /Starting live relay watcher/.test(P.log()), 15000, 'daemon up'); await sleep(300);
    const A = dm(gate === 'state' ? 51 : 52, STRANGER, 'gate test');
    const sl = spawn('bash', ['-c', 'sleep 1.2; true'], { stdio: 'ignore', detached: true }); kids.push(sl.pid);   // an untagged group that ends by itself: the recovery waits for it (about 2 s)
    const lockFile = P.mkLock(A.id, { pgid: sl.pid });
    feed(P, A);
    await until(() => P.ib.get(A.id), 5000, 'A spooled'); await sleep(500);   // the recovery is under way
    if (gate === 'state') P.ib.stage(A.id, 'classified'); else writeFileSync(bindingFileOf(P.project), '{ not a binding');
    await until(() => !existsSync(lockFile), 20000, 'recovery finished (the group ended: proven gone)'); await sleep(800);
    assert.equal(P.ib.get(A.id).attempts.hook, 0, 'no hook was spawned'); assert.ok(!P.intake().some((o) => o.id === A.id.slice(0, 10)), 'no intake line');
    assert.equal(P.locks().length, 0, 'the lock was released again');
    if (gate === 'binding') assert.match(P.log(), /HOLD: binding_corrupt/);
    await P.stop();
  });
}

await t('an EVIDENCE-FREE lock (no pid, no group, no tag: pre-upgrade or damaged) is never "gone": it freezes intake as hook_lock_no_evidence until the operator releases it', async () => {
  const P = mkProject({ live: false, wake: false, env: { A2A_HELD_REPROBE_MS: '300' } });
  const A = dm(71, STRANGER, 'A'); const C = dm(72, STRANGER, 'C'); P.putRecord(A); P.putRecord(C);
  const lockFile = P.mkLock(A.id, { pid: spawnSync('true').pid });   // pgid null, execTag null: the format of a lock whose publication failed or that predates the tag
  const hash10 = createHash('sha1').update(A.id).digest('hex').slice(0, 10);
  P.start(); await until(() => JSON.stringify(P.heartbeat().degraded || []).includes(`hook_lock_no_evidence:${hash10}`), 30000, 'no-evidence finding'); await sleep(2000);
  assert.equal(P.ib.get(C.id).state, 'received', 'nothing runs while a lock proves nothing'); assert.ok(existsSync(lockFile));
  const doc = spawnSync(process.execPath, [join(REPO, 'lib/a2a-doctor.mjs'), '--project', P.project, '--json'], { encoding: 'utf-8', env: { ...process.env, CLAUDE_PROJECT_DIR: P.project } });
  assert.match(doc.stdout, /hook_lock_no_evidence/);
  const rel = spawnSync(process.execPath, [join(P.lib, 'sphere-daemon.mjs'), 'hook-release', '--project', P.project, '--id', hash10, '--yes'], { encoding: 'utf-8', env: P.penv }); assert.equal(rel.status, 0, rel.stderr);
  await until(() => P.ib.get(A.id)?.state === 'review' && P.ib.get(C.id)?.state === 'review', 40000, 'released');
  await P.stop();
});
await t('a DAMAGED published lock (unparsable, old) is evidence-free too: never discarded after 2 s without proof', async () => {
  const P = mkProject({ live: false, wake: false, env: { A2A_HELD_REPROBE_MS: '300' } });
  const A = dm(73, STRANGER, 'A'); const C = dm(74, STRANGER, 'C'); P.putRecord(A); P.putRecord(C);
  const lockFile = P.lockOf(A.id); writeFileSync(lockFile, '{"pid": 12', { mode: 0o600 }); const old = new Date(Date.now() - 60000); utimesSync(lockFile, old, old);
  P.start(); await sleep(4000);
  assert.ok(existsSync(lockFile), 'the damaged lock is still there'); assert.equal(P.ib.get(C.id).state, 'received'); assert.match(JSON.stringify(P.heartbeat().degraded), /hook_lock_no_evidence/);
  await P.stop();
});
await t('the locks directory goes through the safe-directory gate: a SYMLINKED locks directory is never followed (no sweep into another project, nothing killed), intake stays frozen and reports it', async () => {
  const P = mkProject({ live: false, wake: false, env: { A2A_HELD_REPROBE_MS: '300' } });
  const other = join(TMP, `other-state-${seq}`); mkdirSync(other, { mode: 0o700 });
  const victim = spawn('bash', ['-c', 'sleep 300 & wait'], { stdio: 'ignore', detached: true }); kids.push(victim.pid);   // ANOTHER project's orphaned run
  const A = dm(75, STRANGER, 'A'); const C = dm(76, STRANGER, 'C'); P.putRecord(A); P.putRecord(C);
  const foreign = join(other, `hook-${createHash('sha1').update(A.id).digest('hex').slice(0, 24)}.hooklock`);
  writeFileSync(foreign, JSON.stringify({ pid: spawnSync('true').pid, ownerStart: null, execTag: null, spawnAt: Date.now(), t: Date.now(), token: 't', pgid: victim.pid, pgidStart: null, phase: 'running' }), { mode: 0o600 });
  rmSync(P.lockDir(), { recursive: true, force: true }); symlinkSync(other, P.lockDir());
  P.start(); await sleep(4000);
  assert.ok(pidAlive(victim.pid), 'the other project\'s process was not touched'); assert.ok(existsSync(foreign), 'nor its lock');
  assert.equal(P.ib.get(C.id).state, 'received', 'intake is frozen'); assert.match(JSON.stringify(P.heartbeat().degraded), /hook_lock_unresolved:dir/);
  await P.stop(); process.kill(-victim.pid, 'SIGKILL');
});


for (const kind of ['symlink', 'non-private', 'evidence-free']) {
  await t(`entries appearing AFTER the barrier completed (${kind}): the acquire path applies the same rules (never followed or removed, frozen, reported)`, async () => {
    const P = mkProject({ live: true, wake: false, env: { A2A_HELD_REPROBE_MS: '300' } });
    P.start(); await until(() => /Starting live relay watcher/.test(P.log()), 15000, 'daemon up'); await sleep(800);   // the barrier is long done: nothing outstanding
    const A = dm(81, STRANGER, 'A'); const C = dm(82, STRANGER, 'C');
    const victim = spawn('bash', ['-c', 'sleep 300 & wait'], { stdio: 'ignore', detached: true }); kids.push(victim.pid);
    const body = { pid: spawnSync('true').pid, ownerStart: null, execTag: null, spawnAt: Date.now(), t: Date.now(), token: 't', pgid: victim.pid, pgidStart: null, phase: 'running' };
    const lockPath = P.lockOf(A.id); let foreign = null;
    if (kind === 'symlink') { const other = join(TMP, `other-late-${seq}`); mkdirSync(other, { mode: 0o700 }); foreign = join(other, 'x.hooklock'); writeFileSync(foreign, JSON.stringify(body), { mode: 0o600 }); symlinkSync(foreign, lockPath); }
    else if (kind === 'non-private') writeFileSync(lockPath, JSON.stringify(body), { mode: 0o644 });
    else writeFileSync(lockPath, JSON.stringify({ pid: body.pid, phase: 'running', t: 1, token: 't' }), { mode: 0o600 });   // legacy record: parseable, no tag, no group
    feed(P, A); await sleep(2500); feed(P, C); await sleep(2500);
    assert.equal(P.ib.get(A.id).state, 'received'); assert.equal(P.ib.get(A.id).attempts.hook, 0); assert.equal(P.ib.get(C.id).state, 'received', 'the whole intake is frozen');
    assert.ok(pidAlive(victim.pid), 'nothing was terminated'); assert.ok(existsSync(lockPath) || kind === 'symlink'); if (foreign) assert.ok(existsSync(foreign));
    assert.match(JSON.stringify(P.heartbeat().degraded), kind === 'evidence-free' ? /hook_lock_no_evidence/ : /hook_lock_unresolved/);
    await P.stop(); process.kill(-victim.pid, 'SIGKILL');
  });
}

await t('startup: an unsafe lock entry (a lock file that is not private) stays unresolved and nothing is killed; a stale release marker without a lock is swept', async () => {
  const P = mkProject({ live: false, wake: false, env: { A2A_HELD_REPROBE_MS: '300' } });
  const A = dm(83, STRANGER, 'A'); const C = dm(84, STRANGER, 'C'); P.putRecord(A); P.putRecord(C);
  const victim = spawn('bash', ['-c', 'sleep 300 & wait'], { stdio: 'ignore', detached: true }); kids.push(victim.pid);
  const lockFile = P.mkLock(A.id, { pgid: victim.pid }); chmodSync(lockFile, 0o644);
  const orphanMarker = P.mkMarker(dm(85, STRANGER, 'z').id);   // a marker whose lock does not exist
  P.start(); await sleep(3000);
  assert.ok(pidAlive(victim.pid)); assert.equal(P.ib.get(C.id).state, 'received'); assert.match(JSON.stringify(P.heartbeat().degraded), /hook_lock_unresolved/);
  assert.ok(!existsSync(orphanMarker), 'stale marker swept at startup');
  await P.stop(); process.kill(-victim.pid, 'SIGKILL');
});

await t('a held run + a BRIEF unsafe locks directory: the condition is reported, the re-sweep clears it, the held run keeps ONE watcher and its marker is not consumed by the sweep', async () => {
  const P = mkProject({ live: false, wake: false, env: { A2A_HOOK_TIMEOUT_MS: '1500', A2A_HELD_REPROBE_MS: '300' } });
  const A = dm(86, STRANGER, 'A'); const C = dm(87, STRANGER, 'C'); P.putRecord(A); P.putRecord(C);
  const grp = spawn('bash', ['-c', 'sleep 300 & wait'], { stdio: 'ignore', detached: true }); kids.push(grp.pid);
  const lockFile = P.mkLock(A.id, { pgid: grp.pid }); const hash10 = createHash('sha1').update(A.id).digest('hex').slice(0, 10);
  P.start(); await until(() => JSON.stringify(P.heartbeat().degraded || []).includes(`hook_termination_unproven:${hash10}`), 30000, 'held');
  chmodSync(P.lockDir(), 0o770); await until(() => JSON.stringify(P.heartbeat().degraded || []).includes('hook_lock_unresolved:dir'), 10000, 'the unsafe directory is REPORTED');
  const probe = spawnSync(process.execPath, [join(P.lib, 'sphere-daemon.mjs'), 'status', '--probe', '--project', P.project], { encoding: 'utf-8', env: P.penv }); assert.equal(probe.status, 4);
  chmodSync(P.lockDir(), 0o700); await until(() => !JSON.stringify(P.heartbeat().degraded || []).includes('hook_lock_unresolved:dir'), 15000, 'the re-sweep cleared it');
  assert.match(JSON.stringify(P.heartbeat().degraded), new RegExp(`hook_termination_unproven:${hash10}`), 'the held run is still held'); assert.ok(existsSync(lockFile));
  assert.equal((P.log().match(/an earlier run could not be proven gone/g) || []).length, 1, 'no second watcher: the re-sweep skipped the held lock');
  process.kill(-grp.pid, 'SIGKILL');
  await until(() => P.ib.get(A.id)?.state === 'review' && P.ib.get(C.id)?.state === 'review', 40000, 'proven gone: released');
  await P.stop();
});

await t('a held run of THIS daemon (record-keyed hold, found at acquire time) meeting a re-sweep keeps ONE watcher: the sweep skips it', async () => {
  const P = mkProject({ live: true, wake: false, env: { A2A_HELD_REPROBE_MS: '300' } });
  P.start(); await until(() => /Starting live relay watcher/.test(P.log()), 15000, 'daemon up'); await sleep(800);
  const A = dm(91, STRANGER, 'A'); const hash10 = createHash('sha1').update(A.id).digest('hex').slice(0, 10);
  const lockPath = P.lockOf(A.id); writeFileSync(lockPath, JSON.stringify({ pid: spawnSync('true').pid, phase: 'running', t: 1, token: 't' }), { mode: 0o600 });   // evidence-free: held at acquire time under the RECORD id
  feed(P, A); await until(() => JSON.stringify(P.heartbeat().degraded || []).includes(`hook_lock_no_evidence:${hash10}`), 20000, 'held');
  chmodSync(P.lockDir(), 0o770); await until(() => JSON.stringify(P.heartbeat().degraded || []).includes('hook_lock_unresolved:dir'), 10000, 'unsafe dir reported (a re-sweep is now scheduled)');
  chmodSync(P.lockDir(), 0o700); await until(() => !JSON.stringify(P.heartbeat().degraded || []).includes('hook_lock_unresolved:dir'), 15000, 're-sweep cleared it'); await sleep(800);
  assert.equal((P.log().match(/an earlier run could not be proven gone/g) || []).length, 1, 'exactly one hold: the re-sweep did not start a second one for the same lock');
  assert.ok(existsSync(lockPath)); await P.stop();
});
await t('an unsafe locks directory is REPORTED AT ONCE (not only after a re-sweep): the acquire path publishes the flag itself', async () => {
  const P = mkProject({ live: true, wake: false, env: { A2A_HELD_REPROBE_MS: '60000' } });   // the re-sweep would take a minute: only the immediate flag can pass
  P.start(); await until(() => /Starting live relay watcher/.test(P.log()), 15000, 'daemon up'); await sleep(800);
  chmodSync(P.lockDir(), 0o770); feed(P, dm(92, STRANGER, 'A'));
  await until(() => JSON.stringify(P.heartbeat().degraded || []).includes('hook_lock_unresolved:dir'), 5000, 'flag published immediately');
  chmodSync(P.lockDir(), 0o700); await P.stop();
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
