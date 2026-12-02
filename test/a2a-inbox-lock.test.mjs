// a2a-inbox-lock.test.mjs — Inbox.withLock mutual exclusion across REAL processes, including the stale-steal path.
// Run: node test/a2a-inbox-lock.test.mjs
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, utimesSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir, hostname } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { Inbox, pidNs, bootId } from '../lib/a2a-inbox.mjs';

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
  const dt = Date.now() - t0; assert.ok(ran && dt >= 1500 && dt < 6000, `reclaimed after ${dt} ms`);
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
await t('round 20 boot proof needs the same pid namespace: previous boot + same pidns (or an old record) => reclaimed at once (lock, lease, leaseState)', () => {
  if (!bootId()) return;
  for (const [tag, ns] of [['same', pidNs() ? { pidns: pidNs() } : {}], ['old', {}]]) {
    const ib = new Inbox(join(TMP, `boot20-${tag}`)); const dir = join(ib.dirs.locks, 'bk.lock'); mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), boot: 'previous-boot-id', ...ns, t: Date.now() + 3600000, token: 'prev-boot' }));
    let ran = false; const t0 = Date.now(); ib.withLock('bk', () => { ran = true; }, { timeoutMs: 3000 }); assert.ok(ran, tag); assert.ok(Date.now() - t0 < 1500, `${tag}: no observation wait`);
    const lf = join(ib.dirs.leases, 'sess.lease'); mkdirSync(ib.dirs.leases, { recursive: true });
    writeFileSync(lf, JSON.stringify({ token: 'x', gen: 3, pid: process.pid, host: hostname(), boot: 'previous-boot-id', ...ns, holder: 'h', expires: Date.now() + 3600000 }));
    assert.equal(ib.leaseState('sess'), 'dead', tag);
    const l = ib.acquireLease('sess', 'me'); assert.ok(l && l.gen === 4, `${tag}: reclaimed at once`);
  }
});
await t('round 20 boot proof: previous boot + DIFFERENT pidns + live holder is NOT stolen within 30 s (lock) / before expiry (lease); stolen via the cross-host rule after 30 s + observation', () => {
  if (!bootId()) return;
  const ib = new Inbox(join(TMP, 'boot20x')); const dir = join(ib.dirs.locks, 'bx.lock'); mkdirSync(dir, { recursive: true });
  const own = (t, tok) => JSON.stringify({ pid: process.pid, host: hostname(), boot: 'other-kernel-boot', pidns: 'pid:[1]', t, token: tok });
  writeFileSync(join(dir, 'owner'), own(Date.now() - 1000, 'young-foreign'));
  assert.throws(() => ib.withLock('bx', () => {}, { timeoutMs: 1500, observeMs: 200 }), /lock timeout/, 'young foreign-kernel owner is not stolen');
  assert.equal(JSON.parse(readFileSync(join(dir, 'owner'), 'utf-8')).token, 'young-foreign');
  writeFileSync(join(dir, 'owner'), own(Date.now() - 60000, 'old-foreign'));
  let ran = false; const t0 = Date.now(); ib.withLock('bx', () => { ran = true; }, { timeoutMs: 8000, observeMs: 1000 }); assert.ok(ran);
  assert.ok(Date.now() - t0 >= 800, 'only after the monotonic observation window');
  const lf = join(ib.dirs.leases, 'sx.lease'); mkdirSync(ib.dirs.leases, { recursive: true });
  const lease = (exp) => JSON.stringify({ token: 'y', gen: 9, pid: process.pid, host: hostname(), boot: 'other-kernel-boot', pidns: 'pid:[1]', holder: 'h', expires: exp });
  writeFileSync(lf, lease(Date.now() + 3600000));
  assert.equal(ib.leaseState('sx'), 'live'); assert.equal(ib.acquireLease('sx', 'me'), null, 'unexpired foreign-kernel lease is held');
  writeFileSync(lf, lease(Date.now() - 1000));
  assert.equal(ib.leaseState('sx'), 'dead'); assert.ok(ib.acquireLease('sx', 'me'), 'expired: reclaimed');
  writeFileSync(lf, JSON.stringify({ token: 'z', gen: 20, pid: process.pid, host: hostname(), boot: bootId(), pidns: 'pid:[1]', holder: 'h', expires: Date.now() + 3600000 }));
  assert.equal(ib.acquireLease('sx', 'me'), null, 'control: same boot, foreign pidns, live');
});

console.log(failed ? `\n${failed} FAILED` : '\nall passed'); process.exit(failed ? 1 : 0);
