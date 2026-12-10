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
import { pickBindingOwner as pickFull, publishEventRaw, fetchEventsRaw } from '../lib/sphere-helper.mjs';
const pickBindingOwner = (...a) => { const r = pickFull(...a); return { owner: r.owner, ambiguous: r.ambiguous }; };   // claimants are asserted separately
import { createServer as createHttp } from 'node:http';
import { createHash } from 'node:crypto';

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
await t('a case-variant `d` is a different identifier: exact equality, like the SDK (it neither wins nor blocks)', () => {
  assert.deepEqual(pickBindingOwner([bind(HEX('b'), { d: HASH.toUpperCase(), at: 1 })], HASH), { owner: null, ambiguous: false });
  assert.deepEqual(pickBindingOwner([bind(HEX('b'), { d: HASH.toUpperCase(), at: 1 }), bind(HEX('a'))], HASH), { owner: HEX('a'), ambiguous: false });
  assert.equal(pickBindingOwner([bind(HEX('a'))], HASH.toUpperCase()).owner, null);   // the canonical hash is lowercase hex
});
await t('latest event per author wins in ANY arrival order (a picker keeping the oldest would fail)', () => {
  const old = bind(HEX('a'), { mark: true, at: 1 }); const neu = bind(HEX('a'), { mark: false, at: 9 }); const rival = bind(HEX('b'), { mark: true, at: 5 });
  // a's CURRENT event is unmarked, so only b is marked -> b owns; keeping a's oldest (marked) event would make it ambiguous
  for (const order of [[old, neu, rival], [neu, old, rival], [rival, neu, old], [rival, old, neu]]) assert.deepEqual(pickBindingOwner(order, HASH), { owner: HEX('b'), ambiguous: false });
});
await t('equal created_at: the first-seen event stays (the SDK replaces only on strictly newer)', () => {
  const m = bind(HEX('a'), { mark: true, at: 7 }); const u = bind(HEX('a'), { mark: false, at: 7 }); const rival = bind(HEX('b'), { mark: true, at: 1 });
  assert.equal(pickBindingOwner([m, u, rival], HASH).ambiguous, true);    // a stays marked + b marked
  assert.deepEqual(pickBindingOwner([u, m, rival], HASH), { owner: HEX('b'), ambiguous: false });   // a stays unmarked -> only b is marked
});
await t('claimants lists the competing authors', () => assert.deepEqual(pickFull([bind(HEX('a')), bind(HEX('b'))], HASH).claimants.sort(), [HEX('a'), HEX('b')]));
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
// ASYNC variant: a relay hosted in THIS process (the stall relay) must keep running while the helper runs, which spawnSync would block.
const runAsync = (args) => new Promise((res) => { const c = spawn('node', [HELPER, ...args], { env: env0 }); let out = ''; c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { out += d; });
  const to = setTimeout(() => c.kill('SIGKILL'), 60000); c.on('close', (code) => { clearTimeout(to); let j = null; try { j = JSON.parse(out); } catch {} res({ code, j, out }); }); });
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
// A relay that serves some events and then stalls BEFORE EOSE (or never answers a REQ at all).
async function stallRelay(events, tail = null) {   // tail: null = just stall; 'close' = drop the socket; 'closed' = send CLOSED; 'otherEose' = EOSE for an UNRELATED id; 'otherEoseClose' = that, then drop; 'q0Close'/'q0Stall' = EOSE for the FIRST REQ only, then drop / stall; 'allEose' = EOSE for every REQ
  const srv = createHttp(); const socks = new Set();
  srv.on('upgrade', (req, sock) => {
    socks.add(sock); sock.on('error', () => {});
    const acc = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acc}\r\n\r\n`);
    const send = (obj) => { const b = Buffer.from(JSON.stringify(obj)); const h = b.length < 126 ? Buffer.from([0x81, b.length]) : Buffer.from([0x81, 126, b.length >> 8, b.length & 255]); sock.write(Buffer.concat([h, b])); };
    let nReq = 0;
    sock.on('data', (buf) => {   // masked client text frames (several may arrive in one chunk): answer each REQ per `tail`; EOSE only when told to
      try {
        for (let off = 0; off + 6 <= buf.length;) {
          const len = buf[off + 1] & 127; if (len > 125) return; const mask = buf.subarray(off + 2, off + 6);
          const m = JSON.parse(Buffer.from(buf.subarray(off + 6, off + 6 + len).map((x, i) => x ^ mask[i % 4])).toString()); off += 6 + len;
          if (!Array.isArray(m) || m[0] !== 'REQ') continue;
          nReq++;
          for (const e of events) send(['EVENT', m[1], e]);
          if (tail === 'close' || tail === 'otherEoseClose' || tail === 'q0Close') setTimeout(() => sock.destroy(), 200);
          if (tail === 'closed') send(['CLOSED', m[1], 'error: shutting down']);
          if (tail === 'otherEose' || tail === 'otherEoseClose') send(['EOSE', 'unrelated-sub']);
          if (tail === 'allEose' || ((tail === 'q0Close' || tail === 'q0Stall') && nReq === 1)) send(['EOSE', m[1]]);
        }
      } catch {}
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { url: `ws://127.0.0.1:${srv.address().port}`, stop: () => { for (const s of socks) s.destroy(); srv.close(); } };
}
await t('relay answers ONE binding then stalls before EOSE: no owner is picked from the partial answer (exit 2, reason incomplete)', async () => {
  const st = await stallRelay([ev(km())]);
  try { const r = await runAsync(['resolve-nametag', 'alice', '--relay', st.url]); assert.equal(r.code, 2, r.out); assert.equal(r.j.npub, null); assert.equal(r.j.reason, 'incomplete'); } finally { st.stop(); }
});
for (const tail of ['close', 'closed', 'otherEose', 'otherEoseClose']) {
  await t(`relay sends ONE binding then ${tail === 'close' ? 'drops the socket' : tail === 'closed' ? 'sends CLOSED' : tail === 'otherEoseClose' ? 'sends EOSE for an unrelated id and then drops the socket' : 'sends EOSE for an unrelated subscription id'}: no owner from the partial answer (exit 2, reason incomplete)`, async () => {
    const st = await stallRelay([ev(km())], tail);
    try { const r = await runAsync(['resolve-nametag', 'alice', '--relay', st.url]); assert.equal(r.code, 2, r.out); assert.equal(r.j.npub, null); assert.equal(r.j.reason, 'incomplete'); } finally { st.stop(); }
  });
}
await t('fetchEventsRaw: completion needs EOSE for EVERY expected subscription (EOSE of an unrelated id, or of one of two filters, is not completion)', async () => {
  const st = await stallRelay([], 'otherEose'); const d1 = {};
  try { await fetchEventsRaw(st.url, [{ kinds: [30078] }, { kinds: [1] }], 1500, d1); assert.equal(d1.eose, false); assert.equal(d1.timedOut, true); } finally { st.stop(); }
});
await t('fetchEventsRaw, two filters: EOSE for the first only, then the socket closes OR the relay stalls -> still incomplete; EOSE for both -> complete', async () => {
  const F = [{ kinds: [30078] }, { kinds: [1] }];
  for (const tail of ['q0Close', 'q0Stall']) {
    const st = await stallRelay([], tail); const d = {};
    try { await fetchEventsRaw(st.url, F, 1500, d); assert.equal(d.eose, false, tail); } finally { st.stop(); }
  }
  const st = await stallRelay([], 'allEose'); const d = {};
  try { await fetchEventsRaw(st.url, F, 3000, d); assert.equal(d.eose, true); assert.equal(d.timedOut, false); } finally { st.stop(); }
});
await t('EOSE for an unrelated subscription, then the socket closes: still incomplete (single filter)', async () => {
  const st = await stallRelay([], 'otherEoseClose'); const d = {};
  try { await fetchEventsRaw(st.url, [{ kinds: [30078] }], 3000, d); assert.equal(d.eose, false); } finally { st.stop(); }
});
await t('register-nametag: a pre-check that gets nothing (stall, no EOSE) is NOT "free": refuses, nothing published', async () => {
  const st = await stallRelay([]); const me = ident();
  try { const r = await runAsync(['register-nametag', 'alice', '--identity', me.f, '--relay', st.url]); assert.equal(r.code, 1, r.out); assert.match(r.out, /incomplete/); assert.ok(!r.j || r.j.status !== 'registered'); } finally { st.stop(); }
});
await t('register-nametag refuses a contested name and publishes nothing (relay inspected)', async () => {
  const url = await relay(); await put(url, ev(km())); await put(url, ev(km(), { at: 1600000000 }));
  const me = ident(); const r = run(['register-nametag', 'alice', '--identity', me.f, '--relay', url]);
  assert.equal(r.code, 1); assert.match(r.out, /contested/);
  const myHex = run(['npub-to-hex', me.j.npub]).j.hex;
  const all = await fetchEventsRaw(url, [{ kinds: [30078] }]);
  assert.equal(all.length, 2, 'the relay holds only the two pre-existing bindings'); assert.ok(!all.some((e) => e.pubkey === myHex), 'nothing from the registering key was published');
});
await t('register-nametag when THIS key is one of two claimants: not refused as "contested" (the SDK decides the re-publish)', async () => {
  const url = await relay(); const me = ident(); const myKm = nostr.NostrKeyManager.fromPrivateKeyHex(run(['signing-key', '--identity', me.f]).j.private_key_hex || run(['signing-key', '--identity', me.f]).j.private_key);
  await put(url, ev(myKm, { at: 1600000000 })); await put(url, ev(km()));
  const r = run(['register-nametag', 'alice', '--identity', me.f, '--relay', url]);
  assert.ok(!/refusing to register/.test(r.out), r.out);   // the helper no longer pre-refuses; whatever the SDK then decides (re-publish or refuse) is its call
  assert.equal(r.code, 0, r.out); assert.equal(r.j.status, 'registered'); assert.equal(r.j.contested_at_check, true); assert.match(r.j.note, /when checked before publishing/);   // exact outcome: published, and it says the name is still contested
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
