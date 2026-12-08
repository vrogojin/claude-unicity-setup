// Round 33: subcommand-first strict parser (no permissive fallback), unknown subcommand, stray positionals everywhere, register/unregister/status last-wins + --json,
// skip display cap after reclassification, a2a-identity --register error line, absolute wrapper path in the continuation hint.
import { mkdirSync, existsSync, rmSync, mkdtempSync, realpathSync } from 'node:fs';
import fs from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..'); const LIB = process.env.A2A_LIB_DIR || join(REPO, 'lib');
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-r33-')));
process.on('exit', () => { try { rmSync(TMP, { recursive: true, force: true }); } catch {} });
let seq = 0; const GONE = join(TMP, 'gone'); mkdirSync(GONE);
const BR = join(TMP, 'bridge'); mkdirSync(BR, { recursive: true, mode: 0o700 }); process.env.A2A_BRIDGE_DIR = BR;
const { BridgeStore } = await import(join(LIB, 'a2a-bridge-lib.mjs'));
const SD = await import(join(LIB, 'a2a-safe-dir.mjs')); SD.setUnsafeDirReporter(() => {}); if (SD.setOperatorRootLogger) SD.setOperatorRootLogger(() => {});
const D = 86400000; let failed = 0, passed = 0;
async function t(name, fn) { try { await fn(); passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const fresh = (tag) => { const d = join(TMP, `b-${tag}`); mkdirSync(d, { recursive: true, mode: 0o700 }); process.env.A2A_BRIDGE_DIR = d; const st = new BridgeStore(d); void st.ib; return { d, st }; };
const restore = () => { process.env.A2A_BRIDGE_DIR = BR; };
const mk = (st, days) => { const n = ++seq; const key = createHash('sha256').update(`r33|${n}`).digest('hex') + '.' + '0123456789abcdef'; const at = new Date(Date.now() - days * D).toISOString();
  fs.writeFileSync(st.dpath(key), JSON.stringify({ key, msgId: `m${n}`.padEnd(64, '0'), project: join(GONE, `p${n}`), state: 'delivered', createdAt: at, deliveredAt: at })); return key; };
const there = (st, k) => existsSync(st.dpath(k));
const node = (bd, args, env = {}) => spawnSync(process.execPath, [join(LIB, 'a2a-bridge.mjs'), ...args], { encoding: 'utf-8', env: { ...process.env, A2A_BRIDGE_DIR: bd, ...env }, timeout: 60000 });

console.log('== (1) subcommand first ==');
await t('R33-1a: a leading option / option value never selects the subcommand: exit 1, usage, NOTHING deleted', () => {
  const { d, st } = fresh('1a'); try {
    const a = mk(st, 100);
    for (const args of [['--older-thn', '90', 'prune-gone', '--yes'], ['--limit', '5', 'prune-gone', 'extra'], ['--yes', 'prune-gone'], ['--json', 'status'], ['bogus'], ['bogus', '--yes'], ['--help']]) {
      const o = node(d, args); assert.equal(o.status, 1, `${args.join(' ')} -> ${o.status} ${o.stdout}`); assert.match(o.stderr, /a2a-bridge:/); assert.match(o.stderr, /prune-gone/, 'no usage'); assert.ok(there(st, a), `${args.join(' ')} deleted a record`);
    }
    assert.equal(node(d, []).status, 0);   // no subcommand: help
  } finally { restore(); } });
await t('R33-1b: a stray positional is exit 1 for EVERY subcommand', () => {
  const { d } = fresh('1b'); try {
    for (const args of [['run', 'x'], ['start', 'x'], ['stop', 'x'], ['status', 'x'], ['register', 'x', '--project', '/x'], ['unregister', 'x', '--project', '/x'], ['prune-gone', 'x']]) {
      const o = node(d, args); assert.equal(o.status, 1, `${args.join(' ')} -> ${o.status} ${o.stdout}${o.stderr}`); assert.match(o.stderr, /unexpected argument/);
    }
  } finally { restore(); } });
await t('R33-1c: register/unregister/status: repeated option allowed (last wins), `unregister --json` and `status --json` accepted; prune-gone still rejects repeats', () => {
  const { d } = fresh('1c'); try {
    const u = node(d, ['unregister', '--project', join(TMP, 'nope'), '--project', join(TMP, 'nope2'), '--json']); assert.doesNotMatch(u.stderr, /given more than once|unknown option/, u.stderr);
    const r = node(d, ['register', '--project', '/a', '--project', join(TMP, 'noid')]); assert.equal(r.status, 2, r.stdout + r.stderr); assert.ok(r.stderr.includes(join(TMP, 'noid')), 'the LAST --project must win: ' + r.stderr);
    const s = node(d, ['status', '--json', '--json']); assert.doesNotMatch(s.stderr, /more than once/); assert.ok(JSON.parse(s.stdout));
    const p = node(d, ['prune-gone', '--yes', '--yes']); assert.equal(p.status, 1);
  } finally { restore(); } });

console.log('== (2) skip display cap after reclassification ==');
await t('R33-2: candidates turned into skip:changed under the lock obey skipCap (rows capped, skipsTruncated, skipsOmitted)', () => {
  const { d, st } = fresh('2'); try {
    for (let i = 0; i < 5; i++) mk(st, 100);
    const s2 = new BridgeStore(d); const orig = s2.getDelivery.bind(s2); s2.getDelivery = (x) => { const r = orig(x); if (r) r.inc = 'changed'; return r; };
    const r = s2.pruneGone({ yes: true, skipCap: 2, limit: 50 });
    assert.equal(r.rows.length, 2, JSON.stringify(r.rows.map((x) => x.action))); assert.equal(r.skipsTruncated, true); assert.equal(r.skipsOmitted, 3); assert.equal(r.skipped, 5); assert.equal(r.candidates, 0);
  } finally { restore(); } });

console.log('== (3) a2a-identity --register error line ==');
await t('R33-3: maybeRegister keeps the bridge error line, not the last usage line', () => {
  const src = fs.readFileSync(join(LIB, 'a2a-identity.mjs'), 'utf-8'); assert.match(src, /\^a2a-bridge: /); assert.doesNotMatch(src, /split\('\\n'\)\.pop\(\)\?\.slice\(0, 200\)/);
});

console.log('== (4) absolute wrapper path in the hint ==');
await t('R33-4: `bash a2a-bridge.sh prune-gone` run from its own directory prints an ABSOLUTE `bash /.../a2a-bridge.sh` hint; a newline in the path is $\'..\'-escaped', () => {
  const { d, st } = fresh('4'); try {
    mk(st, 100); mk(st, 100);
    const hooks = join(REPO, 'claude_conf/hooks');
    const w = spawnSync('bash', ['a2a-bridge.sh', 'prune-gone', '--older-than', '90', '--limit', '1'], { cwd: hooks, encoding: 'utf-8', env: { ...process.env, A2A_BRIDGE_DIR: d, TEAM_SPHERE_HELPER: join(LIB, 'sphere-helper.mjs') }, timeout: 60000 });
    const m = /continue with: (.*)$/m.exec(w.stdout); assert.ok(m, w.stdout + w.stderr); assert.ok(m[1].startsWith(`bash ${join(hooks, 'a2a-bridge.sh')} prune-gone `), m[1]);
    const nl = node(d, ['prune-gone', '--older-than', '90', '--limit', '1'], { A2A_BRIDGE_INVOKED_AS: '/tmp/a\nb/a2a-bridge.sh' });
    const m2 = /continue with: (.*)$/m.exec(nl.stdout); assert.ok(m2, nl.stdout); assert.ok(m2[1].startsWith("bash $'/tmp/a\\nb/a2a-bridge.sh' prune-gone "), m2[1]);
  } finally { restore(); } });

await t('R33-5: wrapper rejects unknown subcommand / stray args after stop; CDPATH cannot corrupt the path; inherited property names are unknown subcommands', () => {
  const hooks = join(REPO, 'claude_conf/hooks'); const { d } = fresh('5'); try {
    const env = { ...process.env, A2A_BRIDGE_DIR: d, TEAM_SPHERE_HELPER: join(LIB, 'sphere-helper.mjs'), CDPATH: REPO };
    const u = spawnSync('bash', ['a2a-bridge.sh', '--bogus'], { cwd: hooks, encoding: 'utf-8', env, timeout: 30000 }); assert.equal(u.status, 1, u.stdout + u.stderr);
    const s = spawnSync('bash', ['a2a-bridge.sh', 'stop', 'my-session'], { cwd: hooks, encoding: 'utf-8', env, timeout: 30000 }); assert.equal(s.status, 1, s.stdout + s.stderr);
    const w = spawnSync('bash', ['./a2a-bridge.sh', 'prune-gone', '--limit', '1'], { cwd: hooks, encoding: 'utf-8', env, timeout: 30000 }); assert.doesNotMatch(w.stdout + w.stderr, /\$'/, w.stdout + w.stderr);
    for (const c of ['constructor', 'toString', '__proto__']) { const r = node(d, [c]); assert.equal(r.status, 1, c + r.stdout + r.stderr); }
  } finally { restore(); } });

console.log(`\n${passed} passed, ${failed} failed`); process.exit(failed ? 1 : 0);
