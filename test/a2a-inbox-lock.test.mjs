// a2a-inbox-lock.test.mjs — Inbox.withLock mutual exclusion across REAL processes, including the stale-steal path.
// Run: node test/a2a-inbox-lock.test.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, utimesSync, existsSync, readdirSync, symlinkSync, lstatSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir, hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { Inbox, pidNs, bootId, lockLeftoverReports } from '../lib/a2a-inbox.mjs';

const HERE = dirname(fileURLToPath(import.meta.url)); const INBOX = join(HERE, '..', 'lib', 'a2a-inbox.mjs');
const TMP = mkdtempSync(join(tmpdir(), 'a2a-inbox-lock-')); process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let failed = 0;
const t = async (name, fn) => { try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 4).join('\n        ')}`); } };

// child: take the lock, do a deliberately non-atomic read-modify-write of a counter file, plus an overlap probe (mkdir marker)
const CHILD = `
import { Inbox } from ${JSON.stringify(INBOX)};
import { readFileSync, writeFileSync, mkdirSync, rmdirSync, appendFileSync } from 'node:fs';
const [root, name, counter, probe, overlaps] = process.argv.slice(1);
const ib = new Inbox(root);
ib.withLock(name, () => {
  let inside = true; try { mkdirSync(probe); } catch { inside = false; appendFileSync(overlaps, 'x'); }
  const n = Number(readFileSync(counter, 'utf-8')) + 1; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); writeFileSync(counter, String(n));
  if (inside) rmdirSync(probe);
}, { timeoutMs: 30000 });
`;
const run = (root, name, counter, probe, overlaps) => new Promise((res) => { const c = spawn(process.execPath, ['--input-type=module', '-e', CHILD, root, name, counter, probe, overlaps], { stdio: 'ignore' }); c.on('exit', (code) => res(code)); });

async function round(tag, seed, n = 8) {
  const root = join(TMP, tag); const ib = new Inbox(root); const locks = ib.dirs.locks;
  const counter = join(TMP, `${tag}.cnt`); const probe = join(TMP, `${tag}.probe`); const overlaps = join(TMP, `${tag}.ov`);
  writeFileSync(counter, '0'); writeFileSync(overlaps, '');
  seed && seed(join(locks, 'rec-x.lock'));
  const codes = await Promise.all(Array.from({ length: n }, () => run(root, 'rec-x', counter, probe, overlaps)));
  return { codes, count: Number(readFileSync(counter, 'utf-8')), overlaps: readFileSync(overlaps, 'utf-8').length };
}

await t('plain contention: 8 processes, exact count, no overlap', async () => {
  const r = await round('plain', null); assert.deepEqual(r.codes, Array(8).fill(0)); assert.equal(r.count, 8); assert.equal(r.overlaps, 0);
});
await t('crashed holder (dead pid, this host) + 8 contenders x 12 rounds: exactly one at a time, nothing lost', async () => {
  for (let i = 0; i < 12; i++) {
    const r = await round(`dead${i}`, (dir) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: 999999, host: hostname(), t: Date.now(), token: 'deadbeef' })); });
    assert.deepEqual(r.codes, Array(8).fill(0), `round ${i}`); assert.equal(r.overlaps, 0, `overlap in round ${i}`); assert.equal(r.count, 8, `lost update in round ${i}`);
  }
});
// A LIVE same-host holder is never taken on wall age (round 15): the old "older than 1 h" steal is gone. A dead holder whose pid was REUSED
// by a live process on the same boot is recognised by its recorded process start (Linux /proc) and stolen exactly once under contention.
if (process.platform === 'linux') await t('reused pid (live pid, different process start, same boot) is stolen exactly once under contention', async () => {
  const r = await round('reused', (dir) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), st: 'lx:1', t: Date.now(), token: 'old' })); });
  assert.deepEqual(r.codes, Array(8).fill(0)); assert.equal(r.overlaps, 0); assert.equal(r.count, 8);
});
await t('live same-host holder with a 2 h old owner time is NOT stolen by contenders (they time out; the lock stays)', async () => {
  const ib = new Inbox(join(TMP, 'liveold')); const dir = join(ib.dirs.locks, 'rec-y.lock'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), t: Date.now() - 2 * 3600000, token: 'live' }));
  const CH = `import { Inbox } from ${JSON.stringify(INBOX)}; try { new Inbox(process.argv[1]).withLock('rec-y', () => { process.exit(7); }, { timeoutMs: 2600 }); } catch { process.exit(3); }`;
  const codes = await Promise.all(Array.from({ length: 3 }, () => new Promise((res) => spawn(process.execPath, ['--input-type=module', '-e', CH, join(TMP, 'liveold')], { stdio: 'ignore' }).on('exit', res))));
  assert.deepEqual(codes, [3, 3, 3], 'every contender timed out'); assert.equal(JSON.parse(readFileSync(join(dir, 'owner'), 'utf-8')).token, 'live');
});
await t('ownerless old lock dir is reclaimed; a stuck steal guard (dead stealer) is recovered', async () => {
  const r = await round('ownerless', (dir) => { mkdirSync(dir, { recursive: true }); const old = new Date(Date.now() - 120000); utimesSync(dir, old, old); }, 4);
  assert.deepEqual(r.codes, Array(4).fill(0)); assert.equal(r.count, 4); assert.equal(r.overlaps, 0);
  const g = await round('guard', (dir) => { mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: 999999, host: hostname(), t: Date.now(), token: 't' })); mkdirSync(`${dir}.steal`); const old = new Date(Date.now() - 60000); utimesSync(`${dir}.steal`, old, old); }, 4);
  assert.deepEqual(g.codes, Array(4).fill(0)); assert.equal(g.count, 4); assert.equal(g.overlaps, 0);
});
await t('ownerless lock dir (holder killed between mkdir and the owner write) is reclaimed after ~2 s, not 30 s; a FRESH ownerless dir is not stolen', async () => {
  const ib = new Inbox(join(TMP, 'own2')); const dir = join(ib.dirs.locks, 'k2.lock'); mkdirSync(dir, { recursive: true });
  const t0 = Date.now(); let ran = false; ib.withLock('k2', () => { ran = true; }, { timeoutMs: 8000 });
  const dt = Date.now() - t0; assert.ok(ran && dt >= 1500, `reclaimed after ${dt} ms`);
  const dir3 = join(ib.dirs.locks, 'k3.lock'); mkdirSync(dir3, { recursive: true });
  assert.throws(() => ib.withLock('k3', () => {}, { timeoutMs: 300 }), /lock timeout/, 'a fresh ownerless dir (live holder mid-acquire) is respected');
});
await t('a lock is released only by its own token (a stolen lock is never deleted by the slow ex-holder)', () => {
  const ib = new Inbox(join(TMP, 'tok')); const dir = join(ib.dirs.locks, 'k.lock');
  ib.withLock('k', () => { writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), t: Date.now(), token: 'someone-else' })); });
  assert.ok(existsSync(dir), 'new holder\'s lock survives the old holder\'s release');
});

await t('round 18 pid namespace: a same-host owner from a DIFFERENT pidns is not judged by pid/st (no steal on equal pid + differing st); names the holder on timeout', () => {
  const ib = new Inbox(join(TMP, 'pidns')); const dir = join(ib.dirs.locks, 'ns.lock'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), pidns: 'pid:[1]', st: 'lx:1', t: Date.now(), token: 'foreign-ns' }));
  let msg = ''; try { ib.withLock('ns', () => {}, { timeoutMs: 400 }); } catch (e) { msg = e.message; }
  assert.match(msg, /lock timeout: ns \(held by pid \d+ on host .* pid:\[1\], acquired \d{4}-.*age \d+s\)/);
  assert.equal(JSON.parse(readFileSync(join(dir, 'owner'), 'utf-8')).token, 'foreign-ns', 'not stolen');
});
const selfSt = () => { const f = readFileSync('/proc/self/stat', 'utf-8'); return `lx:${f.slice(f.lastIndexOf(')') + 2).split(' ')[19]}`; };
await t('round 19 pidns: a foreign-pidns owner with a LIVE pid and matching st is stolen via the cross-host rule only (>30 s + observation); younger than 30 s is not', () => {
  if (process.platform !== 'linux') return;
  const ib = new Inbox(join(TMP, 'pidns2')); const dir = join(ib.dirs.locks, 'ns2.lock'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), pidns: 'pid:[1]', st: selfSt(), t: Date.now() - 1000, token: 'young-ns' }));
  assert.throws(() => ib.withLock('ns2', () => {}, { timeoutMs: 1500, observeMs: 200 }), /lock timeout/, 'young foreign-pidns owner (live pid) is not stolen');
  writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), pidns: 'pid:[1]', st: selfSt(), t: Date.now() - 60000, token: 'old-ns' }));
  let ran = false; const t0 = Date.now(); ib.withLock('ns2', () => { ran = true; }, { timeoutMs: 8000, observeMs: 2000 }); assert.ok(ran);
  assert.ok(Date.now() - t0 >= 1500, 'only after the observation window (cross-host rule), not at once');
});
await t('round 19 pidns: same pidns + differing st on a live pid is still stolen at once', () => {
  if (process.platform !== 'linux') return;
  const ib = new Inbox(join(TMP, 'pidns3')); const dir3 = join(ib.dirs.locks, 'ns3.lock'); mkdirSync(dir3, { recursive: true });
  writeFileSync(join(dir3, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), pidns: pidNs(), st: 'lx:1', t: Date.now(), token: 'reused' }));
  let ran = false; ib.withLock('ns3', () => { ran = true; }, { timeoutMs: 1000 }); assert.ok(ran, 'same namespace: reused pid detected');
});
// Round 21: a boot-id difference is NEVER proof of death by itself (the pid namespace id does not prove a shared kernel). A holder on another
// boot id (same host) is judged exactly like a cross-host holder: lock = 30 s wall age + own monotonic observation; lease = wall expiry.
// Bounds are one-sided (lower bounds / "eventually") so a loaded host cannot flake them.
await t('round 21 other boot id (same host, same OR foreign pidns, live pid) is NOT reclaimed at once: lock needs wall age + observation, lease needs expiry', () => {
  if (!bootId()) return;
  for (const [tag, ns] of [['same', pidNs() ? { pidns: pidNs() } : {}], ['foreign', { pidns: 'pid:[1]' }]]) {
    const ib = new Inbox(join(TMP, `boot21-${tag}`)); const dir = join(ib.dirs.locks, 'bk.lock'); mkdirSync(dir, { recursive: true });
    const own = (tt, tok) => JSON.stringify({ pid: process.pid, host: hostname(), boot: 'previous-boot-id', ...ns, t: tt, token: tok });
    writeFileSync(join(dir, 'owner'), own(Date.now() - 1000, 'young'));
    assert.throws(() => ib.withLock('bk', () => {}, { timeoutMs: 700, observeMs: 100 }), /lock timeout/, `${tag}: young other-boot owner is not stolen`);
    assert.equal(JSON.parse(readFileSync(join(dir, 'owner'), 'utf-8')).token, 'young');
    writeFileSync(join(dir, 'owner'), own(Date.now() - 60000, 'old'));
    let ran = false; const t0 = performance.now();
    ib.withLock('bk', () => { ran = true; }, { timeoutMs: 20000, observeMs: 600 });
    assert.ok(ran, `${tag}: eventually reclaimed by the cross-host rule`);
    assert.ok(performance.now() - t0 >= 500, `${tag}: only after our own observation window`);
    const lf = join(ib.dirs.leases, 'sess.lease'); mkdirSync(ib.dirs.leases, { recursive: true });
    const lease = (exp) => JSON.stringify({ token: 'y', gen: 9, pid: process.pid, host: hostname(), boot: 'previous-boot-id', ...ns, holder: 'h', expires: exp });
    writeFileSync(lf, lease(Date.now() + 3600000));
    assert.equal(ib.leaseState('sess'), 'live', `${tag}: unexpired lease is live`); assert.equal(ib.acquireLease('sess', 'me'), null, `${tag}: unexpired lease is held`);
    writeFileSync(lf, lease(Date.now() - 1000));
    assert.equal(ib.leaseState('sess'), 'dead', `${tag}: expired`); assert.ok(ib.acquireLease('sess', 'me'), `${tag}: expired lease reclaimed`);
  }
});
await t('round 21 control: SAME boot id + same pidns + dead pid is still reclaimed at once (pid-liveness reasoning applies only to equal boot ids)', () => {
  const ib = new Inbox(join(TMP, 'boot21-ctl')); const dir = join(ib.dirs.locks, 'bc.lock'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: 2147483000, host: hostname(), boot: bootId(), ...(pidNs() ? { pidns: pidNs() } : {}), t: Date.now(), token: 'dead' }));
  let ran = false; ib.withLock('bc', () => { ran = true; }, { timeoutMs: 20000 }); assert.ok(ran);
});

// ---- pilot kit review 5: lock handling never removes a tree and never follows a link (backport of PR #93's lockKind/lockGate/removeLockDir) ----
const fillDir = (d, n) => { mkdirSync(d, { recursive: true }); for (let i = 0; i < n; i++) writeFileSync(join(d, `v${i}`), `victim ${i}\n`); };
const snap = (d) => readdirSync(d).sort().map((n) => `${n}=${readFileSync(join(d, n), 'utf-8')}`).join('|');
await t('R5: lib/a2a-inbox.mjs has no recursive removal at all (no rmSync, no recursive delete)', () => {
  const src = readFileSync(INBOX, 'utf-8');
  assert.ok(!/\brmSync\b/.test(src), 'no rmSync'); assert.ok(!/\brm(dir)?Sync\([^)]*recursive/.test(src) && !/force:\s*true/.test(src), 'no recursive delete');
  assert.deepEqual(src.split('\n').filter((l) => /recursive/.test(l) && !/^\s*\/\//.test(l)).map((l) => l.trim()), ['mkdirSync(dir, { recursive: true, mode });'], 'the only `recursive` left is mkdir -p of the spool');
});
await t('R5: a static symlink planted as a lock dir: only the link is unlinked, the lock is taken, the victim (with an owner file) is untouched', () => {
  const ib = new Inbox(join(TMP, 'r5sym')); const victim = join(TMP, 'r5sym-victim'); fillDir(victim, 50);
  writeFileSync(join(victim, 'owner'), JSON.stringify({ pid: 999999, host: hostname(), t: 1, token: 'v' })); const before = snap(victim);
  symlinkSync(victim, join(ib.dirs.locks, 'rec-s.lock'));
  let ran = false; ib.withLock('rec-s', () => { ran = true; }, { timeoutMs: 3000 }); assert.ok(ran);
  assert.equal(snap(victim), before, 'victim byte-identical');
  assert.ok(lockLeftoverReports().some((r) => r.code === 'not_a_directory_unlinked'));
});
await t('R5: a non-empty stale lock dir (dead owner + a subdir) is left alone and withLock fails closed with a clear error; nothing deleted', () => {
  const ib = new Inbox(join(TMP, 'r5full')); const dir = join(ib.dirs.locks, 'rec-f.lock'); mkdirSync(join(dir, 'sub'), { recursive: true });
  writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: 999999, host: hostname(), t: Date.now(), token: 'dead' })); fillDir(join(dir, 'sub'), 20);
  let err = null; try { ib.withLock('rec-f', () => { throw new Error('must not run'); }, { timeoutMs: 400 }); } catch (e) { err = e; }
  assert.ok(err && err.code === 'E_LOCK_CLUTTERED' && /unexpected entries.*nothing was deleted/.test(err.message), String(err && err.message));
  assert.equal(readdirSync(join(dir, 'sub')).length, 20); assert.ok(existsSync(join(dir, 'owner')), 'not even the owner file was removed');
});
await t('R5: the racer: a dead-owner lock whose `sub` appears as a symlink to a 15000-file victim right after the owner unlink -> grave LEFT, victim byte-identical', () => {
  const ib = new Inbox(join(TMP, 'r5race')); const dir = join(ib.dirs.locks, 'rec-r.lock'); const victim = join(TMP, 'r5race-victim'); fillDir(victim, 15000); const before = snap(victim);
  mkdirSync(dir); writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: 999999, host: hostname(), t: Date.now(), token: 'dead' }));
  let fired = 0; globalThis.__a2aInboxLockHook = (ev, p) => { if (ev === 'removing' && !fired && p.includes('.stale.')) { fired++; symlinkSync(victim, join(p, 'sub')); } };
  let ran = false; try { ib.withLock('rec-r', () => { ran = true; }, { timeoutMs: 3000 }); } finally { delete globalThis.__a2aInboxLockHook; }
  assert.equal(fired, 1); assert.ok(ran, 'the lock was taken (the stale dir moved aside)');
  assert.equal(snap(victim), before, 'all 15000 victim files byte-identical');
  const grave = readdirSync(ib.dirs.locks).find((n) => n.startsWith('rec-r.lock.stale.')); assert.ok(grave, 'the non-empty grave is left for the operator');
  assert.ok(lstatSync(join(ib.dirs.locks, grave, 'sub')).isSymbolicLink());
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
