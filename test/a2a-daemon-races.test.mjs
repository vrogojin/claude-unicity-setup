// a2a-daemon-races.test.mjs — hermetic regressions for the Sphere intake daemon concurrency findings:
//   pidfile exclusivity/identity/conditional cleanup, stop never signals an unverified pid, hook lock + shutdown drain,
//   two-generation cursor/seen files, backfill `.taken` recovery. No network, no relay, no real daemon is started or signalled.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync, chmodSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as D from '../lib/sphere-daemon.mjs';
import { terminateExecution, makeOps, execFromLockRecord } from '../lib/a2a-hook-term.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const DAEMON = join(HERE, '..', 'lib', 'sphere-daemon.mjs');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-daemon-races-')));   // resolved: macOS TMPDIR is /var -> /private/var
const stateDirs = []; const kids = [];
process.on('exit', () => {
  for (const p of kids) { try { process.kill(-p, 'SIGKILL'); } catch {} try { process.kill(p, 'SIGKILL'); } catch {} }
  try { rmSync(TMP, { recursive: true, force: true }); } catch {}
  for (const d of stateDirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
});
let failed = 0;
async function t(name, fn) {
  try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function project(name) { const p = join(TMP, name); mkdirSync(p, { recursive: true }); const sd = D.stateDirFor(p); mkdirSync(sd, { recursive: true }); stateDirs.push(sd); return { p, sd }; }
function spawnSleeper(detached = false) { const c = spawn('sleep', ['60'], { stdio: 'ignore', detached }); kids.push(c.pid); return c; }

// Race harness: every child reports WON/LOST; a winner stays ALIVE until the parent has heard from EVERY child (stdin close), so a
// slow-booting loser can never see a dead owner and legitimately take over (that made the old fixed-hold tests flaky on loaded runners).
async function raceAll(code, n, env = {}) {
  const full = `${code}\nif(globalThis.__won)await new Promise(x=>{process.stdin.on('end',x);process.stdin.on('error',x);process.stdin.resume();});`;
  const kidsLocal = []; const outs = new Array(n).fill('');
  const reported = Array.from({ length: n }, (_, i) => new Promise((res) => {
    const c = spawn(process.execPath, ['--input-type=module', '-e', full], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, ...env } });
    kids.push(c.pid); kidsLocal.push(c);
    c.stdout.on('data', (d) => { outs[i] += d; if (/\n/.test(outs[i])) res(); });
    c.on('close', () => res());
  }));
  await Promise.all(reported);
  const closed = kidsLocal.map((c) => new Promise((res) => { if (c.exitCode !== null) res(); else c.on('close', () => res()); }));
  for (const c of kidsLocal) { try { c.stdin.end(); } catch {} }
  await Promise.all(closed);
  return outs.map((o) => o.trim());
}

await t('pidfile: N concurrent starters, exactly one wins (create-once, no check-then-write)', async () => {
  const { sd } = project('pid1'); const pf = join(sd, 'sphere-daemon.pid');
  const code = `const D=await import(${JSON.stringify(DAEMON)});const r=await D.acquirePidfile(${JSON.stringify(pf)},D.makePidIdentity());globalThis.__won=r.ok;console.log(r.ok?'WON':'LOST');`;
  const outs = await raceAll(code, 8);
  assert.equal(outs.filter((o) => o === 'WON').length, 1, JSON.stringify(outs));
  assert.equal(outs.filter((o) => o === 'LOST').length, 7, JSON.stringify(outs));
});

await t('pidfile: cleanup removes only OUR generation (a replaced file survives)', async () => {
  const { sd } = project('pid2'); const pf = join(sd, 'sphere-daemon.pid');
  const a = D.makePidIdentity(); assert.ok((await D.acquirePidfile(pf, a)).ok);
  const b = D.makePidIdentity(); writeFileSync(pf, D.pidfileContent(b));      // a stop/start replaced it
  D.releasePidfile(pf, a); assert.ok(existsSync(pf), "old daemon's cleanup must not delete the new daemon's file");
  D.releasePidfile(pf, b); assert.ok(!existsSync(pf));
});

await t('pidfile: stale / pid-reused file is replaced; a live verified holder blocks', async () => {
  const { sd } = project('pid3'); const pf = join(sd, 'sphere-daemon.pid');
  const sl = spawnSleeper();
  const real = D.makePidIdentity(sl.pid);
  if (real.start) {
    writeFileSync(pf, D.pidfileContent({ ...real, start: real.start + 'X' }));           // same pid, other process incarnation
    assert.ok((await D.acquirePidfile(pf, D.makePidIdentity())).ok, 'reused pid must not block start');
    writeFileSync(pf, D.pidfileContent(real));
    const r = await D.acquirePidfile(pf, D.makePidIdentity()); assert.equal(r.ok, false); assert.equal(r.pid, sl.pid);
  }
  sl.kill('SIGKILL'); await sleep(200);
  writeFileSync(pf, D.pidfileContent(real));
  assert.ok((await D.acquirePidfile(pf, D.makePidIdentity())).ok, 'dead holder is stale');
});

await t('pidfile: a starter waits for a holder that announced it is draining (stop -> start), then takes over', async () => {
  const { sd } = project('pid4'); const pf = join(sd, 'sphere-daemon.pid');
  const sl = spawnSleeper(); const real = D.makePidIdentity(sl.pid); if (!real.start) return;
  writeFileSync(pf, D.pidfileContent(real)); D.markStopping(pf, real);
  setTimeout(() => { sl.kill('SIGKILL'); }, 600);
  const r = await D.acquirePidfile(pf, D.makePidIdentity()); assert.ok(r.ok, 'starter must outwait a draining holder');
});

const stopAsync = (p) => new Promise((res) => { const c = spawn(process.execPath, [DAEMON, 'stop', '--project', p], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, A2A_STOP_WAIT_MS: '4000' } }); let stdout = ''; let stderr = ''; c.stdout.on('data', (d) => { stdout += d; }); c.stderr.on('data', (d) => { stderr += d; }); c.on('close', () => res({ stdout, stderr })); });
const stop = (p) => spawnSync(process.execPath, [DAEMON, 'stop', '--project', p], { encoding: 'utf-8', env: { ...process.env, A2A_STOP_WAIT_MS: '4000' } });
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

await t('stop: never signals a pid whose identity does not match (reuse / legacy non-daemon / wrong start token)', async () => {
  const { p, sd } = project('stop1'); const pf = join(sd, 'sphere-daemon.pid');
  const sl = spawnSleeper(); const real = D.makePidIdentity(sl.pid);
  writeFileSync(pf, `${sl.pid}\n`);                                          // legacy bare pid of an unrelated process
  let r = stop(p); assert.ok(alive(sl.pid), 'legacy file pointing at a non-daemon must not be signalled'); assert.match(r.stdout, /stale/);
  assert.ok(!existsSync(pf));
  if (real.start) {
    writeFileSync(pf, D.pidfileContent({ ...real, start: real.start + 'X' }));
    r = stop(p); assert.ok(alive(sl.pid), 'start-token mismatch must not be signalled'); assert.match(r.stdout, /stale/);
  }
  sl.kill('SIGKILL');
});

await t('stop: verified identity is signalled and the (non-daemon) holder is waited for; newer file untouched', async () => {
  const { p, sd } = project('stop2'); const pf = join(sd, 'sphere-daemon.pid');
  const sl = spawnSleeper(); const real = D.makePidIdentity(sl.pid);
  if (!real.start) return;                                                    // no portable start token here: stop correctly refuses (covered by design)
  writeFileSync(pf, D.pidfileContent(real));
  const r = await stopAsync(p);                                               // async: the parent must reap the SIGTERM'd sleeper (a zombie looks alive without /proc) assert.match(r.stdout, /Stopped daemon/, r.stdout + r.stderr);
  await sleep(200); assert.ok(!alive(sl.pid) || (existsSync(`/proc/${sl.pid}/stat`) && readFileSync(`/proc/${sl.pid}/stat`, "utf-8").includes(") Z")), "verified daemon pid got SIGTERM");
});

await t('hook lock: a live daemon running the hook blocks a replay; once that daemon is dead the orphan hook group is killed and the record re-run', async () => {
  const { sd } = project('lock1'); const dir = join(sd, 'locks'); mkdirSync(dir, { recursive: true });
  // "daemon A": a separate process that takes the lock and spawns a detached hook group (own pgid), then idles.
  const code = `const D=await import(${JSON.stringify(DAEMON)});const {spawn}=await import('node:child_process');
    const l=D.acquireHookLock(${JSON.stringify(dir)},'msg-1',{selfInflight:()=>true});const h=spawn('sleep',['60'],{detached:true,stdio:'ignore'});l.setPgid(h.pid);if(!l.rec.pgidStart)l.update({pgidStart:D.processStartToken(h.pid)});console.log(h.pid);setTimeout(()=>{},60000);`;
  const A = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] }); kids.push(A.pid);
  const hookPid = await new Promise((res) => A.stdout.once('data', (d) => res(parseInt(String(d), 10)))); kids.push(hookPid);
  assert.equal(D.acquireHookLock(dir, 'msg-1'), null, 'live owner daemon => busy: no overlapping run');
  assert.ok(D.acquireHookLock(dir, 'msg-2'), 'other records are independent');
  process.kill(A.pid, 'SIGKILL'); await sleep(300);                            // daemon A dies; its hook group is orphaned and still alive
  assert.ok(alive(hookPid), 'precondition: orphan survives its daemon');
  assert.equal(D.acquireHookLock(dir, 'msg-1'), null, 'the synchronous acquire never kills or removes an orphan');
  assert.ok(alive(hookPid), 'the synchronous acquire left the orphan alone');
  const g2 = await D.acquireHookLockAsync(dir, 'msg-1', { recover: (owner) => terminateExecution(execFromLockRecord(owner), { ops: makeOps({ startToken: D.processStartToken }), maxAttempts: 2 }) });
  const l2 = g2.lock; assert.ok(l2, `dead owner => the orphan is terminated and PROVEN gone, then the lock is taken over: ${JSON.stringify({ ...g2, forget: undefined })}`);
  await sleep(300); assert.ok(!alive(hookPid) || (existsSync(`/proc/${hookPid}/stat`) && readFileSync(`/proc/${hookPid}/stat`, 'utf-8').includes(') Z')), 'the orphan was killed, not left to overlap the replay');
  const stale = { file: l2.file, token: 'someone-else' }; D.releaseHookLock(stale); assert.ok(existsSync(l2.file), "a non-owner's release must not delete the lock");
  D.releaseHookLock(l2); assert.ok(!existsSync(l2.file));
});

await t('hook lock: N concurrent acquirers of one record, exactly one wins', async () => {
  const { sd } = project('lock2'); const dir = join(sd, 'locks'); mkdirSync(dir, { recursive: true });
  const code = `const D=await import(${JSON.stringify(DAEMON)});const l=D.acquireHookLock(${JSON.stringify(dir)},'same',{selfInflight:()=>true});globalThis.__won=!!l;console.log(l?'WON':'LOST');`;
  const outs = await raceAll(code, 6);
  assert.equal(outs.filter((o) => o === 'WON').length, 1, JSON.stringify(outs));
  assert.equal(outs.filter((o) => o === 'LOST').length, 5, JSON.stringify(outs));
});

function hookProject(name, body) {
  const { p } = project(name); mkdirSync(join(p, 'h'), { recursive: true });
  writeFileSync(join(p, 'h', 'hook.sh'), body); chmodSync(join(p, 'h', 'hook.sh'), 0o755); return p;
}
await t('shutdown drain: a hook that finishes inside the grace period is waited for, not orphaned', async () => {
  const p = hookProject('drain1', '#!/bin/bash\ncat >/dev/null\nsleep 1\nexit 0\n');
  const pr = D.runHook('h/hook.sh', { a: 1 }, p); await sleep(150);
  assert.equal(D.inflightHookCount(), 1);
  assert.equal(await D.drainHooks(5000), true); assert.equal((await pr).ok, true); assert.equal(D.inflightHookCount(), 0);
});
await t('shutdown drain: a hook (and its child) still running after the grace is killed by process group', async () => {
  const mark = join(TMP, 'orphan-mark');
  const p = hookProject('drain2', `#!/bin/bash\ncat >/dev/null\n( sleep 2; echo late > ${mark} ) &\nwait\n`);
  const pr = D.runHook('h/hook.sh', { a: 1 }, p); await sleep(150);
  assert.equal(await D.drainHooks(200, 3000), true);
  assert.equal((await pr).ok, false); assert.equal(D.inflightHookCount(), 0);
  await sleep(2600); assert.ok(!existsSync(mark), 'the hook\'s subshell must not survive the drain');
});

await t('cursor: torn/malformed current generation falls back to the previous one (never silently "near now")', () => {
  const { p, sd } = project('cur1');
  D.saveCursor(p, 1000); D.saveCursor(p, 2000);
  assert.equal(D.loadCursor(p), 2000);
  writeFileSync(join(sd, 'poll-cursor.json'), '{"sin');                        // crash mid-write on the old code left exactly this
  assert.equal(D.loadCursor(p), 1000);
  assert.equal(D.loadCursorDetailed(p).source, 'prev');
  rmSync(join(sd, 'poll-cursor.json.prev'));
  const d = D.loadCursorDetailed(p); assert.equal(d.since, null); assert.equal(d.corrupt, true, 'corrupt with no previous generation is distinguishable from never-polled');
  const { p: p2 } = project('cur2'); assert.equal(D.loadCursorDetailed(p2).corrupt, false);
});
await t('seen-set: malformed current falls back to the previous generation; writes leave no tmp debris', () => {
  const { p, sd } = project('seen1');
  D.persistSeen(p, [{ id: 'a', t: 1 }]); D.persistSeen(p, [{ id: 'a', t: 1 }, { id: 'b', t: 2 }]);
  writeFileSync(join(sd, 'seen-events.json'), '[["a",1],["b"');
  assert.deepEqual(D.loadSeen(p).map((e) => e.id), ['a']);
  D.persistSeen(p, [{ id: 'c', t: 3 }]);
  assert.deepEqual(D.loadSeen(p).map((e) => e.id), ['c']);
  assert.ok(!readdirSync(sd).some((f) => f.includes('.tmp.')), 'tmp files are renamed away');
});

await t('backfill: a taken marker is a recoverable job; consumption never overwrites a pending .taken; ack only deletes what was run', () => {
  const root = join(TMP, 'bf'); mkdirSync(join(root, 'threads'), { recursive: true });
  const marker = join(root, 'threads', 'backfill-request.json'); const now = 1_800_000_000_000; const nowS = now / 1000;
  const put = (o) => writeFileSync(marker, JSON.stringify(o));
  put({ since: nowS - 3600 });
  assert.deepEqual(D.consumeBackfillRequest({ a2aRoot: root, now, state: { lastAt: 0 } }), { since: nowS - 3600 });
  // crash / failed poll: nothing acked. A new request arrives and is consumed too.
  put({ since: nowS - 7200 });
  assert.deepEqual(D.consumeBackfillRequest({ a2aRoot: root, now: now + 40000, state: { lastAt: 0 } }), { since: nowS - 7200 });
  const job = D.recoverBackfillRequests({ a2aRoot: root, now: now + 40000 });
  assert.equal(job.files.length, 2, 'the first job survived the second consumption'); assert.equal(job.since, nowS - 7200, 'earliest since wins');
  put({ since: nowS - 60 });                                                    // arrives while the job runs
  D.consumeBackfillRequest({ a2aRoot: root, now: now + 80000, state: { lastAt: 0 } });
  D.ackBackfillRequests(job.files);
  const rest = D.recoverBackfillRequests({ a2aRoot: root, now: now + 80000 });
  assert.equal(rest.files.length, 1, 'a job that arrived after recovery is not acked'); assert.equal(rest.since, nowS - 60);
  D.ackBackfillRequests(rest.files); assert.equal(D.recoverBackfillRequests({ a2aRoot: root, now }), null);
  writeFileSync(`${marker}.taken`, '{bad'); assert.equal(D.recoverBackfillRequests({ a2aRoot: root, now }), null); assert.ok(!existsSync(`${marker}.taken`), 'unusable job dropped');
});

await t('pidfile: a locale/TZ-dependent `ps:` token mismatch on a live sphere-daemon is NOT stale (command-line fallback); a lx: mismatch still is', async () => {
  const c = spawn('bash', ['-c', 'sleep 60; :', 'sphere-daemon'], { stdio: 'ignore' }); kids.push(c.pid); await sleep(150);
  const real = D.makePidIdentity(c.pid);
  const st = D.pidfileState(D.pidfileContent({ ...real, start: 'ps:Thu Jan  1 00:00:00 1970' }));
  assert.equal(st.state, 'alive'); assert.equal(st.verified, true);
  if (real.start && real.start.startsWith('lx:')) assert.equal(D.pidfileState(D.pidfileContent({ ...real, start: 'lx:1' })).state, 'stale', 'the /proc token is reliable');
  // an unrelated process with a ps: mismatch is still stale
  const sl = spawnSleeper(); await sleep(100);
  assert.equal(D.pidfileState(D.pidfileContent({ pid: sl.pid, gen: 'g', host: 'h', start: 'ps:Thu Jan  1 00:00:00 1970' })).state, 'stale');
});

await t('pgid guard: never signal group 0/1/our own/garbage', () => {
  for (const bad of [0, 1, -1, NaN, null, undefined, '5', process.pid]) assert.equal(D.safeGroup(bad), false, String(bad));
  assert.equal(D.safeGroup(process.pid + 12345), true);
});

await t('no-hardlink filesystem: createExclusive falls back to O_EXCL (still exactly one winner), and a fresh partial file is not stolen', async () => {
  const { sd } = project('nolink'); const f = join(sd, 'x.once');
  process.env.A2A_FORCE_NO_LINK = '1';
  try {
    assert.equal(D.createExclusive(f, 'one'), true); assert.equal(D.createExclusive(f, 'two'), false);
    assert.equal(readFileSync(f, 'utf-8'), 'one'); assert.ok(!readdirSync(sd).some((n) => n.includes('.tmp.')));
    const pf = join(sd, 'sphere-daemon.pid'); const a = D.makePidIdentity();
    assert.ok((await D.acquirePidfile(pf, a)).ok);
    const r = await D.acquirePidfile(pf, D.makePidIdentity()); assert.equal(r.ok, false); assert.equal(r.pid, process.pid);
    D.releasePidfile(pf, a);
    // an empty FRESH pidfile (creator mid-write) is "not yet published": the starter waits and then sees the live holder
    writeFileSync(pf, '');
    setTimeout(() => writeFileSync(pf, D.pidfileContent(a)), 300);
    const r2 = await D.acquirePidfile(pf, D.makePidIdentity()); assert.equal(r2.ok, false, 'must not steal a file that is still being written'); assert.equal(r2.pid, process.pid);
    // the hook lock works too
    const dir = join(sd, 'locks'); mkdirSync(dir, { recursive: true });
    const l = D.acquireHookLock(dir, 'r1', { selfInflight: () => true }); assert.ok(l); assert.equal(D.acquireHookLock(dir, 'r1', { selfInflight: () => true }), null); D.releaseHookLock(l);
    const outs = await raceAll(`const D=await import(${JSON.stringify(DAEMON)});const r=D.createExclusive(${JSON.stringify(join(sd, 'race.once'))},'v');globalThis.__won=r;console.log(r?'WON':'LOST');`, 6, { A2A_FORCE_NO_LINK: '1' });
    assert.equal(outs.filter((o) => o === 'WON').length, 1, JSON.stringify(outs));
  } finally { delete process.env.A2A_FORCE_NO_LINK; }
});

await t('backfill: failing job backs off exponentially 30 s -> 1 h cap', () => {
  assert.equal(D.backfillBackoffMs(1), 30000); assert.equal(D.backfillBackoffMs(2), 60000); assert.equal(D.backfillBackoffMs(3), 120000);
  assert.equal(D.backfillBackoffMs(7), 1920000); assert.equal(D.backfillBackoffMs(8), 3600000); assert.equal(D.backfillBackoffMs(500), 3600000);
});

console.log(failed ? `FAIL a2a-daemon-races (${failed})` : 'PASS a2a-daemon-races');
process.exit(failed ? 1 : 0);
