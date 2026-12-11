// a2a-hook-release.test.mjs - the operator's release marker (bound to ONE execution), the safe locks directory, evidence-free locks, the loud publication
// failure and the Windows owner identity. Hermetic: no daemon, no network. Run: node test/a2a-hook-release.test.mjs
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync, linkSync, chmodSync, utimesSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { safeLocksDir, lockEntryProblem, readMarker, removeMarker, writeMarker, markerMatches, hookHash, hookLockFileOf, hookRelease } from '../lib/a2a-hook-release.mjs';
import { terminateExecution, makeOps, execFromLockRecord } from '../lib/a2a-hook-term.mjs';
import { HookRunner } from '../lib/a2a-hook-run.mjs';
import { newExecTag } from '../lib/a2a-hook-exec.mjs';
import { acquireHookLockAsync, acquireHookLock, initOwnStart, winOwnerGone, createExclusive, removeLockIfUnchanged } from '../lib/sphere-daemon.mjs';
import { installJqReal, PS_FIND_SCRIPT } from '../lib/a2a-platform.mjs';

const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-hook-release-'))); const kids = [];   // resolved: the verb canonicalizes the project, and macOS TMPDIR is /var -> /private/var const kids = [];
process.on('exit', () => { for (const p of kids) { try { process.kill(-p, 'SIGKILL'); } catch {} try { process.kill(p, 'SIGKILL'); } catch {} } try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const locks = () => { const root = mkdtempSync(join(TMP, 'a2a-')); mkdirSync(join(root, 'locks'), { mode: 0o700 }); return join(root, 'locks'); };
const alive = (pid) => { try { process.kill(pid, 0); } catch { return false; } try { return !/^ Z/.test(readFileSync(`/proc/${pid}/stat`, 'utf-8').split(')')[1] || ''); } catch { return !/^Z/.test(spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf-8' }).stdout.trim()); } };
const H = 'ab'.repeat(12);

console.log('==============================================================');
console.log(' A2A HOOK RELEASE / SAFE LOCKS / EVIDENCE (hermetic)');
console.log('==============================================================');
await t('the id -> lock file mapping is hook-<sha1(id)[0..24]>.hooklock', () => {
  assert.equal(hookHash('x').length, 24); assert.match(hookLockFileOf('/d', 'x'), /\/hook-[0-9a-f]{24}\.hooklock$/);
});
await t('a symlinked, foreign-owned or group-writable locks directory is refused (never followed)', () => {
  const real = locks(); const link = join(TMP, 'lnk'); symlinkSync(real, link);
  assert.equal(safeLocksDir(link).ok, false, 'symlink'); assert.equal(safeLocksDir(real).ok, true);
  const loose = locks(); chmodSync(loose, 0o777); assert.equal(safeLocksDir(loose).ok, false, 'world-writable');
});
await t('lock/marker entries must be regular, single-link, private files owned by us', () => {
  const d = locks(); const h = safeLocksDir(d); try {
    writeFileSync(join(d, 'ok'), 'x', { mode: 0o600 }); assert.equal(lockEntryProblem(h, 'ok'), null);
    writeFileSync(join(d, 'wide'), 'x', { mode: 0o644 }); assert.equal(lockEntryProblem(h, 'wide'), 'mode_not_private');
    symlinkSync(join(d, 'ok'), join(d, 'sym')); assert.equal(lockEntryProblem(h, 'sym'), 'symlink');
    linkSync(join(d, 'ok'), join(d, 'hard')); assert.equal(lockEntryProblem(h, 'ok'), 'hardlinked');
    assert.equal(lockEntryProblem(h, 'nope'), 'absent');
  } finally { h.close(); }
});
await t('marker: schema, size and generation are validated; a stale one does not match; an unconsumable one is reported', () => {
  const d = locks(); const h = safeLocksDir(d); try {
    assert.deepEqual(readMarker(h, H), { absent: true });
    assert.equal(writeMarker(h, H, { token: 'T1', execTag: 'E1' }, createExclusive), true); assert.equal(writeMarker(h, H, { token: 'T1', execTag: 'E1' }, createExclusive), false, 'create-once');
    const r = readMarker(h, H); assert.equal(r.ok, true);
    assert.equal(markerMatches(r.marker, { token: 'T1', execTag: 'E1' }), true); assert.equal(markerMatches(r.marker, { token: 'T2', execTag: 'E1' }), false, 'another generation'); assert.equal(markerMatches(r.marker, { token: 'T1', execTag: null }), false);
    assert.equal(removeMarker(h, H), true); assert.equal(removeMarker(h, H), true, 'absent counts as gone');
    writeFileSync(join(d, `hook-${H}.release`), '{"v":2}', { mode: 0o600 }); assert.equal(readMarker(h, H).reason, 'bad_schema');
    writeFileSync(join(d, `hook-${H}.release`), 'x'.repeat(5000), { mode: 0o600 }); assert.equal(readMarker(h, H).reason, 'too_large');
    writeFileSync(join(d, `hook-${H}.release`), JSON.stringify({ v: 1, hash: 'cd'.repeat(12), token: null, execTag: null, at: 1 }), { mode: 0o600 }); assert.equal(readMarker(h, H).reason, 'bad_schema', 'a marker for another hash');
    rmSync(join(d, `hook-${H}.release`)); writeFileSync(join(d, `hook-${H}.release`), '{"v":1,"hash":"x"}', { mode: 0o644 }); assert.equal(readMarker(h, H).reason, 'mode_not_private');
  } finally { h.close(); }
});
await t('hook-release (no daemon): compare-and-set on the INSPECTED lock; a lock replaced meanwhile is not released; success is never reported after a failure', () => {
  const proj = mkdtempSync(join(TMP, 'proj-')); const root = join(proj, '.claude/agent/a2a'); mkdirSync(join(root, 'inbox'), { recursive: true }); for (const x of ['tmp', 'locks', 'aliases', 'outbox']) mkdirSync(join(root, x), { recursive: true, mode: 0o700 });
  const d = join(root, 'locks'); chmodSync(d, 0o700); const file = join(d, `hook-${H}.hooklock`); writeFileSync(file, JSON.stringify({ pid: 1, phase: 'held', execTag: 'E1', token: 'T1', pgid: 4242 }), { mode: 0o600 });
  const deps = { pidAlive: () => false, heartbeatFresh: () => false, degradedFlags: () => [], removeIfUnchanged: removeLockIfUnchanged, createExclusive };
  const warn = hookRelease(proj, H.slice(0, 10), false, deps); assert.equal(warn.rc, 2); assert.match(warn.msg, /WARNING.*THIS execution only/); assert.ok(existsSync(file));
  assert.equal(hookRelease(proj, 'nothex', true, deps).rc, 64);
  const raced = hookRelease(proj, H.slice(0, 10), true, { ...deps, removeIfUnchanged: (f, text) => { writeFileSync(f, JSON.stringify({ pid: 1, phase: 'running', execTag: 'E2', token: 'T2' }), { mode: 0o600 }); return removeLockIfUnchanged(f, text); } });
  assert.equal(raced.rc, 1, raced.msg); assert.ok(existsSync(file), 'the NEW generation was not released');
  writeFileSync(file, JSON.stringify({ pid: 1, phase: 'held', execTag: 'E1', token: 'T1' }), { mode: 0o600 });
  assert.equal(hookRelease(proj, 'cd'.repeat(32), true, deps).rc, 1, 'a record id with no lock matches nothing');
  const rel = hookRelease(proj, H.slice(0, 10), true, deps); assert.equal(rel.rc, 0, rel.msg); assert.ok(!existsSync(file));
  // a daemon is running: a marker for THIS generation is written, with the lock left alone
  writeFileSync(file, JSON.stringify({ pid: 1, phase: 'held', execTag: 'E1', token: 'T1' }), { mode: 0o600 });
  const req = hookRelease(proj, H.slice(0, 10), true, { ...deps, pidAlive: () => true }); assert.equal(req.rc, 0); assert.ok(existsSync(file));
  const h = safeLocksDir(d); const m = readMarker(h, H); h.close(); assert.deepEqual([m.marker.token, m.marker.execTag], ['T1', 'E1']);
  // ownership is decided independently of the spelling the operator types: a daemon recorded under EITHER spelling (pidfile or fresh heartbeat) is running
  const link = join(TMP, 'projlink'); symlinkSync(proj, link);
  { const h0 = safeLocksDir(join(root, 'locks')); removeMarker(h0, H); h0.close(); }
  for (const d of [{ pidAlive: (p) => p === proj }, { pidAlive: (p) => p === link }, { heartbeatFresh: (p) => p === proj }]) {
    const via = hookRelease(link, H.slice(0, 10), true, { ...deps, ...d }); assert.equal(via.rc, 0, via.msg); assert.match(via.msg, /release requested/); assert.ok(existsSync(file), 'the lock itself is left to the daemon');
    const hh = safeLocksDir(join(root, 'locks')); removeMarker(hh, H); hh.close();
  }
  // an existing STALE marker (another execution) is replaced, never reported as a success; a matching one is "already requested"
  { const hh = safeLocksDir(join(root, 'locks')); writeMarker(hh, H, { token: 'OLD', execTag: 'E0' }, createExclusive); hh.close();
    const rep = hookRelease(proj, H.slice(0, 10), true, { ...deps, pidAlive: () => true }); assert.equal(rep.rc, 0, rep.msg); assert.doesNotMatch(rep.msg, /already requested/);
    const h2 = safeLocksDir(join(root, 'locks')); assert.deepEqual([readMarker(h2, H).marker.token, readMarker(h2, H).marker.execTag], ['T1', 'E1'], 'replaced by the current generation'); h2.close();
    assert.match(hookRelease(proj, H.slice(0, 10), true, { ...deps, pidAlive: () => true }).msg, /already requested for this execution/); }
  // REVERSE spelling: the daemon was started through a symlink, the operator types the physical path: no pidfile/heartbeat is found under it, but the lock's own
  // owner is alive. The ACTIVE run's lock is never removed directly (refused); a held lock takes the marker route, never the removal.
  { const hh = safeLocksDir(join(root, 'locks')); removeMarker(hh, H); hh.close();
    writeFileSync(file, JSON.stringify({ pid: 4242, phase: 'running', execTag: 'E1', token: 'T1', pgid: 4242 }), { mode: 0o600 });
    const rev = hookRelease(proj, H.slice(0, 10), true, { ...deps, ownerAlive: () => true }); assert.equal(rev.rc, 1, rev.msg); assert.ok(existsSync(file), 'an ACTIVE run\'s lock survives');
    writeFileSync(file, JSON.stringify({ pid: 4242, phase: 'held', execTag: 'E1', token: 'T1' }), { mode: 0o600 });
    const rev2 = hookRelease(proj, H.slice(0, 10), true, { ...deps, ownerAlive: () => true }); assert.equal(rev2.rc, 0, rev2.msg); assert.match(rev2.msg, /release requested/); assert.ok(existsSync(file), 'marker route, not removal');
    const h3 = safeLocksDir(join(root, 'locks')); removeMarker(h3, H); h3.close();
    writeFileSync(file, JSON.stringify({ pid: 1, phase: 'held', execTag: 'E1', token: 'T1' }), { mode: 0o600 }); }
  // while a daemon runs only a lock IT reports can be released: an active run's lock (phase running, evidence, not flagged) is refused
  { const hh = safeLocksDir(join(root, 'locks')); removeMarker(hh, H); hh.close(); writeFileSync(file, JSON.stringify({ pid: 1, phase: 'running', execTag: 'E1', token: 'T1', pgid: 4242 }), { mode: 0o600 });
    assert.equal(hookRelease(proj, H.slice(0, 10), true, { ...deps, pidAlive: () => true }).rc, 1);
    assert.equal(hookRelease(proj, H.slice(0, 10), true, { ...deps, pidAlive: () => true, degradedFlags: () => ['hook_lock_unresolved:0123456789'] }).rc, 1, 'a flag for ANOTHER lock admits nothing');
    writeFileSync(file, JSON.stringify({ pid: 1, phase: 'running', t: 1, token: 'T9' }), { mode: 0o600 });
    assert.equal(hookRelease(proj, H.slice(0, 10), true, { ...deps, pidAlive: () => true }).rc, 0, 'an evidence-free lock is releasable under a running daemon');
    { const hq = safeLocksDir(join(root, 'locks')); removeMarker(hq, H); hq.close(); }
    writeFileSync(file, JSON.stringify({ pid: 1, phase: 'running', execTag: 'E1', token: 'T1', pgid: 4242 }), { mode: 0o600 });
    assert.equal(hookRelease(proj, H.slice(0, 10), true, { ...deps, pidAlive: () => true, degradedFlags: () => [`hook_lock_unresolved:${H.slice(0, 10)}`] }).rc, 0, 'flagged by the daemon: releasable');
    const hh2 = safeLocksDir(join(root, 'locks')); removeMarker(hh2, H); hh2.close(); writeFileSync(file, JSON.stringify({ pid: 1, phase: 'held', execTag: 'E1', token: 'T1' }), { mode: 0o600 }); }
  // an unsafe locks directory: nothing touched
  chmodSync(d, 0o777); assert.equal(hookRelease(proj, H.slice(0, 10), true, deps).rc, 1); chmodSync(d, 0o700);
});
await t('a damaged lock holding JSON null / an array / a scalar is the empty (evidence-free) generation: the verb does not throw', () => {
  const proj = mkdtempSync(join(TMP, 'projn-')); const root = join(proj, '.claude/agent/a2a'); for (const x of ['inbox', 'tmp', 'locks', 'aliases', 'outbox']) mkdirSync(join(root, x), { recursive: true, mode: 0o700 });
  chmodSync(join(root, 'locks'), 0o700); const file = join(root, 'locks', `hook-${H}.hooklock`);
  const deps = { pidAlive: () => false, heartbeatFresh: () => false, degradedFlags: () => [], removeIfUnchanged: removeLockIfUnchanged, createExclusive };
  for (const body of ['null', '[1]', '42', '"x"']) { writeFileSync(file, body, { mode: 0o600 }); const r = hookRelease(proj, H.slice(0, 10), false, deps); assert.equal(r.rc, 2, `${body}: ${r.msg}`); assert.match(r.msg, /execTag=none/); }
});
await t('EVIDENCE-FREE: no pid, no group, no tag is never proven gone (held no_evidence), on both platforms\' machines', async () => {
  const r = await terminateExecution({ pid: null, pgid: null, execTag: null }, { ops: makeOps(), settleMs: 0 }); assert.deepEqual([r.state, r.reason], ['held', 'no_evidence']);
  const w = await terminateExecution(execFromLockRecord({ phase: 'running', t: 1 }), { ops: makeOps({ platform: 'win32', run: async () => ({ status: 0, stdout: 'QUERYOK:PIDS:\n' }) }), settleMs: 0 }); assert.equal(w.reason, 'no_evidence');
  assert.equal((await terminateExecution({ pid: null, pgid: null, execTag: newExecTag() }, { ops: makeOps(), settleMs: 0 })).state, 'gone', 'a TAG is evidence: nothing carrying it = proven gone');
});
await t('a DAMAGED published lock (unparsable, old) is held as evidence-free, never removed; a fresh partial write is busy', async () => {
  const d = locks(); const f = hookLockFileOf(d, 'rec'); writeFileSync(f, '{"pid": 1', { mode: 0o600 });
  assert.equal(acquireHookLock(d, 'rec'), null, 'fresh: busy'); const old = new Date(Date.now() - 60000); utimesSync(f, old, old);
  const got = await acquireHookLockAsync(d, 'rec', { recover: (o) => terminateExecution(execFromLockRecord(o), { ops: makeOps(), settleMs: 0 }) });
  assert.equal(got.held, true); assert.equal(got.reason, 'no_evidence'); assert.ok(existsSync(f));
});
await t('a failed publication of the pid/group is LOUD: the child is terminated at once and the record is held/released through the machine', async () => {
  const p = join(TMP, 'pub'); mkdirSync(join(p, 'h'), { recursive: true }); writeFileSync(join(p, 'h/hook.sh'), '#!/bin/bash\ncat >/dev/null\nsleep 300 &\nwait\n', { mode: 0o755 });
  const logs = [];
  const lock = { id: 'r', rec: { execTag: null }, publishError: 'disk full', setPgid() { return false; }, setPhase() { return false; }, update() { return false; } };
  const runner = new HookRunner({ acquire: async (id, o) => { lock.rec.execTag = o.execTag; return { lock }; }, release() {}, ops: makeOps(), projectDir: p, log: (m) => logs.push(m), termDeps: { settleMs: 50 } });
  const out = await runner.run('r', { hookPath: 'h/hook.sh', message: {}, timeoutMs: 20000 });
  assert.equal(out.kind, 'blocked'); assert.ok(logs.some((l) => /could not be published/.test(l)), 'loud'); await sleep(500);
  assert.ok(!spawnSync('ps', ['-A', '-o', 'args='], { encoding: 'utf-8' }).stdout.includes(`--a2a-exec=${lock.rec.execTag}`), 'the run was killed');
});
await t('a lock whose record cannot be published fails LOUDLY (update returns false + publishError); the daemon identity on win32 is `win:<ticks>`', async () => {
  const d = locks(); const lock = acquireHookLock(d, 'u'); assert.ok(lock); assert.equal(lock.setPgid(4242), true);
  writeFileSync(lock.file, JSON.stringify({ token: 'someone-else' }), { mode: 0o600 });   // the lock was replaced: our rewrite must refuse and say so
  assert.equal(lock.setPhase('held'), false); assert.match(lock.publishError, /replaced/);
  assert.equal(await initOwnStart(async () => '638000000000000777', 'win32'), 'win:638000000000000777');
  const l2 = acquireHookLock(locks(), 'v'); assert.equal(JSON.parse(readFileSync(l2.file, 'utf-8')).ownerStart, 'win:638000000000000777', 'recorded in every lock the daemon writes');
});
await t('acquire-time rules = startup rules: a symlinked or non-private lock entry is never followed or removed; an evidence-free parseable lock is held, never stale', async () => {
  const d = locks(); const other = locks(); const foreign = join(other, 'x.hooklock'); writeFileSync(foreign, JSON.stringify({ pid: 1, phase: 'held', pgid: 4242, execTag: 'E', token: 'T' }), { mode: 0o600 });
  symlinkSync(foreign, hookLockFileOf(d, 'a')); const r1 = await acquireHookLockAsync(d, 'a', { recover: async () => { throw new Error('must not recover through a symlink'); } });
  assert.deepEqual(r1, { unsafe: 'symlink' }); assert.ok(existsSync(foreign));
  const f2 = hookLockFileOf(d, 'b'); writeFileSync(f2, JSON.stringify({ pid: 1, phase: 'running', pgid: 4242, execTag: 'E', token: 'T' }), { mode: 0o644 });
  assert.deepEqual(await acquireHookLockAsync(d, 'b', { recover: async () => { throw new Error('no'); } }), { unsafe: 'mode_not_private' }); assert.ok(existsSync(f2));
  const f3 = hookLockFileOf(d, 'c'); writeFileSync(f3, JSON.stringify({ pid: spawnSync('true').pid, phase: 'running', t: 1, token: 'T' }), { mode: 0o600 });   // legacy: no tag, no pgid
  const r3 = await acquireHookLockAsync(d, 'c', { recover: (o) => terminateExecution(execFromLockRecord(o), { ops: makeOps(), settleMs: 0 }) });
  assert.equal(r3.held, true); assert.equal(r3.reason, 'no_evidence'); assert.ok(existsSync(f3), 'not removed as stale');
});
await t('win32: a REUSED daemon pid (recorded creation ticks differ) no longer reads alive forever; unknown stays alive', async () => {
  const ticks = (v) => async () => v; const o = { pid: 4242, ownerStart: 'win:111' };
  assert.equal(await winOwnerGone(o, ticks(false)), true); assert.equal(await winOwnerGone(o, ticks('222')), true); assert.equal(await winOwnerGone(o, ticks('111')), false);
  assert.equal(await winOwnerGone(o, ticks(null)), false); assert.equal(await winOwnerGone(o, ticks('denied')), false); assert.equal(await winOwnerGone({ pid: 1 }, ticks(false)), false);
  const d = locks(); const f = hookLockFileOf(d, 'w'); writeFileSync(f, JSON.stringify({ pid: process.ppid, ownerStart: 'win:111', phase: 'running', t: Date.now(), token: 'x', pgid: null, execTag: 'E' }), { mode: 0o600 });
  assert.equal((await acquireHookLockAsync(d, 'w', { platform: 'win32', ownerTicks: ticks('111'), recover: async () => ({ state: 'gone' }) })).busy, true, 'same identity: busy');
  assert.ok((await acquireHookLockAsync(d, 'w', { platform: 'win32', ownerTicks: ticks('222'), recover: async () => ({ state: 'gone' }) })).lock, 'reused pid: the lock is taken over');
});
await t('jq probe failure clears BOTH inherited variables, also a binary mode alone; the Windows find script reports a row without CreationDate as unknown', async () => {
  const e = { Path: 'C:\\jq', A2A_JQ_SHIM_MODE: 'binary' };
  await installJqReal('C:\\hooks', { env: e, platform: 'win32', delimiter: ';', isExe: (x) => x === 'C:\\jq\\jq.exe', run: async () => ({ status: 2, stdout: '' }) });
  assert.equal(e.A2A_JQ_SHIM_MODE, undefined);
  assert.match(PS_FIND_SCRIPT, /-not \$p\.CreationDate\) \{ \$out \+= \(\$id \+ '@\?'\)/);
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
