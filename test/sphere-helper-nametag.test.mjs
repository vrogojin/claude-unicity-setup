// sphere-helper-nametag.test.mjs — nametag ownership is never guessed. Pure picker cases + the real helper against a scripted local relay
// (test/lib/mini-relay.mjs): a forged wrong-`d` binding, a competing second binding, a relay that does not answer / is unreachable, and
// register-nametag refusing a contested name. No public relay, throwaway identities.   node test/sphere-helper-nametag.test.mjs
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

if (typeof globalThis.WebSocket === 'undefined' && !process.env.NAMETAG_TEST_REEXEC) {   // Node 20/21: the global needs the flag
  const r = spawnSync(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url)], { stdio: 'inherit', env: { ...process.env, NAMETAG_TEST_REEXEC: '1', NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --experimental-websocket`.trim() } });
  process.exit(r.status ?? 1);
}

const HERE = dirname(fileURLToPath(import.meta.url)); const REPO = join(HERE, '..');
const ROOT = mkdtempSync(join(tmpdir(), 'nametag-'));
const HELPER = join(REPO, 'lib/sphere-helper.mjs');
const env0 = { ...process.env, NODE_PATH: join(REPO, 'node_modules') };
const procs = new Set(); const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
process.on('exit', () => { for (const p of procs) { try { p.kill('SIGKILL'); } catch {} } try { rmSync(ROOT, { recursive: true, force: true }); } catch {} });
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${String(e.message).split('\n').slice(0, 5).join('\n        ')}`); } }

const { pickBindingOwner, publishEventRaw } = await import(join(REPO, 'lib/sphere-helper.mjs'));
const nostr = await import('@unicitylabs/nostr-js-sdk');
const sdk = await import('@unicitylabs/sphere-sdk');
const HASH = sdk.hashNametag('alice'); const OTHER = sdk.hashNametag('someoneelse');
const HEX = (c) => c.repeat(64);

console.log('\n── pickBindingOwner (pure) ──');
const bind = (pk, { d = HASH, t = HASH, mark = true, at = 100, kind = 30078 } = {}) => ({ kind, pubkey: pk, created_at: at, tags: [['d', d], ['t', t], ...(mark ? [['L', 'unicity:nametag']] : [])] });
await t('one marked binding -> its author', () => assert.deepEqual(pickBindingOwner([bind(HEX('a'))], HASH), { owner: HEX('a'), ambiguous: false }));
await t('wrong `d` is ignored even with the right `t` (forgery cannot win or block)', () => {
  assert.deepEqual(pickBindingOwner([bind(HEX('b'), { d: OTHER, at: 1 }), bind(HEX('a'), { at: 100 })], HASH), { owner: HEX('a'), ambiguous: false });
  assert.deepEqual(pickBindingOwner([bind(HEX('b'), { d: OTHER, at: 1 })], HASH), { owner: null, ambiguous: false });
});
await t('two distinct marked claimants -> ambiguous, no owner (older created_at does NOT win)', () => assert.deepEqual(pickBindingOwner([bind(HEX('a'), { at: 100 }), bind(HEX('b'), { at: 1 })], HASH), { owner: null, ambiguous: true }));
await t('one author re-publishing counts once (latest event)', () => assert.deepEqual(pickBindingOwner([bind(HEX('a'), { at: 1 }), bind(HEX('a'), { at: 9 })], HASH), { owner: HEX('a'), ambiguous: false }));
await t('a stale unmarked binding next to the marked owner does not make it ambiguous; two unmarked do', () => {
  assert.equal(pickBindingOwner([bind(HEX('a'), { mark: false, at: 1 }), bind(HEX('b'))], HASH).owner, HEX('b'));
  assert.equal(pickBindingOwner([bind(HEX('a'), { mark: false }), bind(HEX('b'), { mark: false })], HASH).ambiguous, true);
});
await t('wrong kind, bad pubkey, junk, bad hash -> no owner', () => {
  assert.equal(pickBindingOwner([bind(HEX('a'), { kind: 1 }), bind('zz'), null, 7, { kind: 30078 }], HASH).owner, null);
  assert.equal(pickBindingOwner([bind(HEX('a'))], 'nothex').owner, null); assert.equal(pickBindingOwner(null, HASH).owner, null);
});

console.log('\n── real helper against a local relay ──');
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.on('error', rej); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); });
async function relay() {
  const port = await freePort();
  const p = spawn('node', [join(HERE, 'lib/mini-relay.mjs'), '--port', String(port), '--log', join(ROOT, `r${port}.log`)], { stdio: 'ignore' }); procs.add(p); await sleep(500);
  return `ws://127.0.0.1:${port}`;
}
const km = () => nostr.NostrKeyManager.generate();
const ev = (k, { d = HASH, t = HASH, at } = {}) => nostr.Event.create(k, { kind: 30078, tags: [['d', d], ['L', 'unicity:nametag'], ['t', t]], content: '{}', created_at: at }).toJSON();
const put = async (url, e) => { const r = await publishEventRaw(url, e); assert.equal(r.outcome, 'accepted'); };
const run = (args, extra = {}) => { const r = spawnSync('node', [HELPER, ...args], { encoding: 'utf-8', env: env0, timeout: 60000, ...extra }); let j = null; try { j = JSON.parse(r.stdout); } catch {} return { code: r.status, j, out: r.stdout + r.stderr }; };
const resolve = (url) => run(['resolve-nametag', 'alice', '--relay', url]);
const ident = () => { const j = JSON.parse(execFileSync('node', [HELPER, 'create-identity'], { encoding: 'utf-8', env: env0 })); const f = join(ROOT, `id-${Math.random().toString(16).slice(2)}.json`); writeFileSync(f, JSON.stringify(j), { mode: 0o600 }); return { f, j }; };

await t('forged wrong-`d` binding with an OLDER created_at does not hijack: resolves to the real owner', async () => {
  const url = await relay(); const owner = km(); const forger = km();
  await put(url, ev(forger, { d: HEX('f'), at: 1600000000 })); await put(url, ev(owner));
  const r = resolve(url); assert.equal(r.code, 0, r.out); assert.equal(r.j.hex, owner.getPublicKeyHex().toLowerCase());
});
await t('forged wrong-`d` binding ALONE: name is unbound (exit 2, npub null), not the forger', async () => {
  const url = await relay(); await put(url, ev(km(), { d: HEX('f'), at: 1600000000 }));
  const r = resolve(url); assert.equal(r.code, 2); assert.equal(r.j.npub, null);
});
await t('competing second (properly tagged, older) binding: exit 2, npub null, reason ambiguous (no guess from the raw fallback)', async () => {
  const url = await relay(); await put(url, ev(km())); await put(url, ev(km(), { at: 1600000000 }));
  const r = resolve(url); assert.equal(r.code, 2, r.out); assert.equal(r.j.npub, null); assert.equal(r.j.hex, null); assert.equal(r.j.reason, 'ambiguous');
});
await t('unreachable relay (every query times out/fails): exit 2, npub null', async () => {
  const port = await freePort(); const r = resolve(`ws://127.0.0.1:${port}`); assert.equal(r.code, 2); assert.equal(r.j.npub, null);
});
await t('relay that accepts the socket and never answers (timeout): exit 2, npub null', async () => {
  const srv = createServer((s) => { s.on('error', () => {}); }); await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try { const r = resolve(`ws://127.0.0.1:${srv.address().port}`); assert.equal(r.code, 2, r.out); assert.equal(r.j.npub, null); } finally { srv.close(); }
});
await t('register-nametag refuses a contested name and publishes nothing', async () => {
  const url = await relay(); await put(url, ev(km())); await put(url, ev(km(), { at: 1600000000 }));
  const me = ident(); const r = run(['register-nametag', 'alice', '--identity', me.f, '--relay', url]);
  assert.equal(r.code, 1); assert.match(r.out, /contested/);
});
await t('register-nametag ignores a wrong-`d` forgery (free name registers) and a repeat is already-registered', async () => {
  const url = await relay(); await put(url, ev(km(), { d: HEX('f'), at: 1600000000 }));
  const me = ident(); const r = run(['register-nametag', 'alice', '--identity', me.f, '--relay', url]); assert.equal(r.code, 0, r.out); assert.equal(r.j.status, 'registered');
  const r2 = run(['register-nametag', 'alice', '--identity', me.f, '--relay', url]); assert.equal(r2.j.status, 'already-registered');
  assert.equal(resolve(url).j.hex, run(['npub-to-hex', me.j.npub]).j.hex);
});
await t('join-group on an unreachable relay: one clean error line, exit 1, no stack trace', async () => {
  const port = await freePort(); const me = ident(); const r = run(['join-group', 'g', '--identity', me.f, '--relay', `ws://127.0.0.1:${port}`]);
  assert.equal(r.code, 1); assert.match(r.out, /Cannot connect to relay/); assert.ok(!/\n\s+at /.test(r.out), r.out);
});

console.log(failed ? `\nFAILED ${failed}` : '\nALL PASSED'); process.exit(failed ? 1 : 0);
