// Round 32: strict prune-gone options, continuation fidelity (--json, runnable command), failed:bridge_lock_dir_missing, doctor bridge_prune_failed,
// --older-than 0 warning / cap, `next` = last examined valid key, a locked candidate->skip counted once.
import { mkdirSync, existsSync, rmSync, mkdtempSync, realpathSync } from 'node:fs';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..'); const LIB = process.env.A2A_LIB_DIR || join(REPO, 'lib');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-r32-')));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let seq = 0; const GONE = join(TMP, 'gone'); mkdirSync(GONE);
const BR = join(TMP, 'bridge'); mkdirSync(BR, { recursive: true, mode: 0o700 }); process.env.A2A_BRIDGE_DIR = BR;
const BL = await import(join(LIB, 'a2a-bridge-lib.mjs')); const { BridgeStore } = BL;
const INB = await import(join(LIB, 'a2a-inbox.mjs'));
const SD = await import(join(LIB, 'a2a-safe-dir.mjs')); SD.setUnsafeDirReporter(() => {}); if (SD.setOperatorRootLogger) SD.setOperatorRootLogger(() => {});
const D = 86400000; let failed = 0, passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const fresh = (tag) => { const d = join(TMP, `b-${tag}`); mkdirSync(d, { recursive: true, mode: 0o700 }); process.env.A2A_BRIDGE_DIR = d; const st = new BridgeStore(d); void st.ib; return { d, st }; };
const restore = () => { process.env.A2A_BRIDGE_DIR = BR; };
// a delivery record of an absent project, `days` old
const mk = (st, days) => { const n = ++seq; const key = createHash('sha256').update(`r32|${n}`).digest('hex') + '.' + '0123456789abcdef'; const at = new Date(Date.now() - days * D).toISOString();
  fs.writeFileSync(st.dpath(key), JSON.stringify({ key, msgId: `m${n}`.padEnd(64, '0'), project: join(GONE, `p${n}`), state: 'delivered', createdAt: at, deliveredAt: at })); return key; };
const there = (st, k) => existsSync(st.dpath(k));
const node = (bd, args, env = {}) => spawnSync(process.execPath, [join(LIB, 'a2a-bridge.mjs'), ...args], { encoding: 'utf-8', env: { ...process.env, A2A_BRIDGE_DIR: bd, ...env }, timeout: 60000 });
const cli = (bd, args, env = {}) => node(bd, ['prune-gone', ...args], env);
const err = (code) => { const e = new Error(code); e.code = code; return e; };

console.log('== (1) strict options ==');
await t('R32-1a: `--yes --older-than=90 --json` honours 90 days: the 40-day record survives, the 100-day one goes, JSON on stdout', () => {
  const { d, st } = fresh('1a'); try {
    const a = mk(st, 40), b = mk(st, 100); const o = cli(d, ['--yes', '--older-than=90', '--json']); assert.equal(o.status, 0, o.stderr);
    const j = JSON.parse(o.stdout); assert.equal(j.olderThanDays, 90); assert.ok(there(st, a), '40-day record deleted'); assert.ok(!there(st, b), '100-day record kept');
    const o2 = cli(d, ['--older-than', '90', '--limit=1', '--budget-sec=5', '--after=' + 'f'.repeat(64) + '.' + '0'.repeat(16)]); assert.equal(o2.status, 0, o2.stderr);
  } finally { restore(); } });
await t('R32-1b: unknown option / typo / repeated / valueless / flag-swallowing / value on a boolean / stray positional: exit 1, usage, NOTHING deleted', () => {
  const { d, st } = fresh('1b'); try {
    const a = mk(st, 100);
    for (const args of [['--yes', '--older-thn', '90'], ['--yes', '--bogus'], ['--yes', '--older-than', '90', '--older-than', '30'], ['--yes', '--older-than'], ['--yes', '--older-than', '--json'], ['--older-than=', '--yes'],
      ['--yes=1'], ['--yes', 'extra'], ['--yes', '--limit=--json'], ['--yes', '--']]) {
      const o = cli(d, args); assert.equal(o.status, 1, `${args.join(' ')} -> ${o.status} ${o.stdout}`); assert.match(o.stderr, /a2a-bridge:/); assert.match(o.stderr, /prune-gone/, 'no usage text'); assert.ok(there(st, a), `${args.join(' ')} deleted a record`);
    }
    const s = node(d, ['status', '--bogus']); assert.equal(s.status, 1, s.stdout + s.stderr);
    const r = node(d, ['register', '--project', '/x', '--nope']); assert.equal(r.status, 1, r.stdout + r.stderr);
  } finally { restore(); } });

console.log('== (2)/(3) continuation ==');
await t('R32-2: --json continuation keeps --json (continueArgs and continueCommand); the human hint is a full runnable command, via the wrapper `bash <path> prune-gone ...`', () => {
  const { d, st } = fresh('2'); try {
    mk(st, 100); mk(st, 100); mk(st, 100);
    const j = JSON.parse(cli(d, ['--older-than', '90', '--limit', '1', '--json']).stdout); assert.ok(j.continueArgs.includes('--json'), JSON.stringify(j.continueArgs)); assert.match(j.continueCommand, /^a2a-bridge\.sh prune-gone .*--json/);
    const o = cli(d, ['--yes', '--older-than', '90', '--limit', '1']); const m = /continue with: (.*)$/m.exec(o.stdout); assert.ok(m, o.stdout); assert.match(m[1], /^a2a-bridge\.sh prune-gone /, m[1]);
    const w = spawnSync('bash', [join(REPO, 'claude_conf/hooks/a2a-bridge.sh'), 'prune-gone', '--older-than', '90', '--limit', '1'], { encoding: 'utf-8', env: { ...process.env, A2A_BRIDGE_DIR: d, TEAM_SPHERE_HELPER: join(LIB, 'sphere-helper.mjs') }, timeout: 60000 });
    const wm = /continue with: (.*)$/m.exec(w.stdout); assert.ok(wm, w.stdout + w.stderr); assert.ok(wm[1].startsWith(`bash ${join(REPO, 'claude_conf/hooks/a2a-bridge.sh')} prune-gone `), wm[1]);
    const o2 = cli(d, j.continueArgs.slice(1)); assert.doesNotThrow(() => JSON.parse(o2.stdout), o2.stdout);   // following the JSON continuation yields JSON again
  } finally { restore(); } });

console.log('== (4)/(5) labels and doctor ==');
await t('R32-5: a bridge-side lock-dir ENOENT is `failed:bridge_lock_dir_missing`; a2a-doctor reports pruneStatus.failed as bridge_prune_failed with label x count', () => {
  const { d, st } = fresh('5'); try {
    const k = mk(st, 100); const s2 = new BridgeStore(d, { create: false });
    const real = fs.mkdirSync; fs.mkdirSync = function (...a) { if (/\.lock$/.test(String(a[0]))) { const e = err('ENOENT'); e.syscall = 'mkdir'; e.path = join(d, 'state', 'locks', `d-${k}.lock`); throw e; } return real.apply(this, a); }; syncBuiltinESMExports();
    let res; try { res = s2.pruneGone({ yes: true }); } finally { fs.mkdirSync = real; syncBuiltinESMExports(); }
    assert.equal(res.rows[0].action, 'failed:bridge_lock_dir_missing', JSON.stringify(res.rows)); assert.match(res.failed[0], /bridge_lock_dir_missing/);
    const proj = join(TMP, 'docproj'); mkdirSync(join(proj, '.claude', 'agent'), { recursive: true }); mkdirSync(INB.inboxRootFor(proj), { recursive: true });
    const bsf = join(d, 'bridge-status.json'); const base = { pid: process.pid, ts: Math.floor(Date.now() / 1000) };
    const doctor = () => JSON.parse(spawnSync(process.execPath, [join(LIB, 'a2a-doctor.mjs'), '--project', proj, '--json'], { encoding: 'utf-8', env: { ...process.env, A2A_BRIDGE_DIR: d }, timeout: 60000 }).stdout);
    fs.writeFileSync(bsf, JSON.stringify({ ...base, prune: { at: 'x', failed: 3, failedSample: ['m1:bridge_lock_dir_missing:ENOENT', 'm2:bridge_lock_dir_missing:ENOENT', 'm3:record:EIO'] } }));
    const dg = doctor().degraded.find((x) => x.code === 'bridge_prune_failed'); assert.ok(dg, 'no bridge_prune_failed line'); assert.match(dg.fix, /bridge_lock_dir_missing:ENOENT x2/); assert.match(dg.fix, /record:EIO x1/);
    fs.writeFileSync(bsf, JSON.stringify({ ...base, prune: { at: 'x', failed: 'many', failedSample: 'zz' } })); assert.ok(!doctor().degraded.some((x) => x.code === 'bridge_prune_failed'), 'malformed field must not alarm');
    fs.writeFileSync(bsf, JSON.stringify({ ...base, prune: { at: 'x', failed: 0 } })); assert.ok(!doctor().degraded.some((x) => x.code === 'bridge_prune_failed'));
  } finally { restore(); } });

console.log('== (7) --older-than 0 / cap ==');
await t('R32-7: `--older-than 0 --yes` warns on stderr (dry run does not); `--older-than 0` removes the age floor; a huge value is capped at 36500 and printed as an integer', () => {
  const { d, st } = fresh('7'); try {
    const k = mk(st, 0.01); const dry = cli(d, ['--older-than', '0']); assert.equal(dry.status, 0, dry.stderr); assert.doesNotMatch(dry.stderr, /WARNING/); assert.ok(there(st, k));
    const o = cli(d, ['--yes', '--older-than', '0']); assert.match(o.stderr, /WARNING.*older-than/); assert.ok(!there(st, k), 'age floor not removed');
    mk(st, 40000); mk(st, 40000); const big = JSON.parse(cli(d, ['--older-than', '1000000000000000000000', '--limit', '1', '--json']).stdout);
    assert.equal(big.olderThanDays, 36500);
    const o3 = cli(d, ['--older-than', '1000000000000000000000', '--limit', '1']); assert.doesNotMatch(o3.stdout, /e\+/);
  } finally { restore(); } });

console.log('== (8) edge cases ==');
await t('R32-8a: `next` is the last EXAMINED valid delivery key, never a stray non-key *.json', () => {
  const { d, st } = fresh('8a'); try {
    const ks = [mk(st, 100), mk(st, 100), mk(st, 100)].sort(); fs.writeFileSync(join(st.deliveries, `${ks[0]}0.json`), '{}');
    let c = 0; const fake = () => (c++ < 2 ? 0 : 100);   // t0 + the check before the 2nd item are in budget; the next check is over
    const r = new BridgeStore(d, { readOnly: true }).pruneGone({ budgetMs: 50, nowMs: fake });
    assert.equal(r.truncated, true, JSON.stringify(r)); assert.equal(r.next, ks[1], JSON.stringify(r)); assert.equal(r.total, 4);
  } finally { restore(); } });
await t('R32-8b: a candidate that turns into a skip under the lock is counted once (skipped, not candidates)', () => {
  const { d, st } = fresh('8b'); try {
    const k = mk(st, 100); const s2 = new BridgeStore(d, { create: false }); const orig = s2.getDelivery.bind(s2);
    s2.getDelivery = (x) => { const r = orig(x); if (r) r.inboxOpenSeen = new Date().toISOString(); return r; };
    const r = s2.pruneGone({ yes: true }); assert.equal(r.rows[0].action, 'skip:inbox_open', JSON.stringify(r)); assert.equal(r.skipped, 1); assert.equal(r.candidates, 0, JSON.stringify(r)); assert.ok(there(st, k));
  } finally { restore(); } });

console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
