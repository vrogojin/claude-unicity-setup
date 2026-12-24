// a2a-helper-signed.test.mjs - the REAL `sphere-helper check-messages` against the private mini-relay with GENUINELY signed NIP-17/59 gift wraps
// (pinned nostr-js-sdk crypto, forged rumor timestamps). Pins: the helper reads the RUMOR time (not the randomized outer wrap, not a `||` that drops a valid 0),
// rejects a bad rumor time explicitly, never reports more rejections than it transmits, and never reports an empty relay list as complete.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import * as nostr from '@unicitylabs/nostr-js-sdk';

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = realpathSync(mkdtempSync(join(tmpdir(), 'a2a-signed-')));
const kids = [];
process.on('exit', () => { for (const c of kids) { try { c.kill('SIGKILL'); } catch { /* gone */ } } try { rmSync(TMP, { recursive: true, force: true }); } catch { /* temp */ } });
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  PASS ${name}`); } catch (e) { failed++; console.log(`  FAIL ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 5).join('\n        ')}`); } }

const hexBytes = (h) => Uint8Array.from(Buffer.from(h, 'hex'));
const idOf = (pk, at, kind, tags, content) => createHash('sha256').update(JSON.stringify([0, pk, at, kind, tags, content])).digest('hex');
function signed(keys, at, kind, tags, content) { const pubkey = keys.getPublicKeyHex(); const id = idOf(pubkey, at, kind, tags, content); return { id, pubkey, created_at: at, kind, tags, content, sig: keys.signHex(hexBytes(id)) }; }
// a real NIP-17 wrap whose RUMOR carries exactly `rumorAt` (any JSON value) and whose seal/wrap times are randomized like production
function wrap(senderKeys, recipientHex, content, { rumorAt, rumorKind = 14, wrapAt = Math.floor(Date.now() / 1000) - 3600 } = {}) {
  const rumor = { pubkey: senderKeys.getPublicKeyHex(), created_at: rumorAt, kind: rumorKind, tags: [['p', recipientHex]], content };
  rumor.id = idOf(rumor.pubkey, rumor.created_at, rumor.kind, rumor.tags, rumor.content);
  const seal = signed(senderKeys, wrapAt - 111, 13, [], nostr.NIP44.encrypt(JSON.stringify(rumor), senderKeys.getPrivateKey(), hexBytes(recipientHex)));
  const eph = nostr.NostrKeyManager.generate();
  const out = signed(eph, wrapAt, 1059, [['p', recipientHex]], nostr.NIP44.encrypt(JSON.stringify(seal), eph.getPrivateKey(), hexBytes(recipientHex)));
  eph.clear(); return out;
}
async function publish(url, events) {
  const ws = new WebSocket(url); await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  for (const ev of events) { await new Promise((r) => { ws.onmessage = () => r(); ws.send(JSON.stringify(['EVENT', ev])); }); }
  ws.close();
}
async function relay() {
  const port = 21000 + Math.floor(Math.random() * 9000);
  const c = spawn(process.execPath, [join(HERE, 'lib', 'mini-relay.mjs'), '--port', String(port), '--store', join(TMP, `r${port}.json`)], { stdio: ['ignore', 'pipe', 'ignore'] }); kids.push(c);
  await new Promise((r) => c.stdout.on('data', (d) => { if (String(d).includes('listening')) r(); }));
  return `ws://127.0.0.1:${port}`;
}
const me = nostr.NostrKeyManager.generate(); const peer = nostr.NostrKeyManager.generate(); const meHex = me.getPublicKeyHex();
writeFileSync(join(TMP, 'identity.json'), JSON.stringify({ private_key: Buffer.from(me.getPrivateKey()).toString('hex') }));
function check(relays) {
  writeFileSync(join(TMP, 'config.json'), JSON.stringify({ group: { relays } }));
  const r = spawnSync(process.execPath, [join(HERE, '..', 'lib', 'sphere-helper.mjs'), 'check-messages', '--identity', join(TMP, 'identity.json'), '--config', join(TMP, 'config.json'), '--since', '0'], { encoding: 'utf-8', timeout: 90000 });
  assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout);
}
const NOW = Math.floor(Date.now() / 1000);

await t('rumor time is used, ordering follows it, a valid 0 is kept, bad rumor times are rejected explicitly (and never fall back to the outer wrap)', async () => {
  const url = await relay();
  const evs = [
    wrap(peer, meHex, 'newest', { rumorAt: NOW - 10, wrapAt: NOW - 3 * 3600 }),
    wrap(peer, meHex, 'oldest', { rumorAt: NOW - 500, wrapAt: NOW - 600 }),
    wrap(peer, meHex, 'middle', { rumorAt: NOW - 200, wrapAt: NOW - 100000 }),
    wrap(peer, meHex, 'zero', { rumorAt: 0 }),
    wrap(peer, meHex, 'float', { rumorAt: 1.5 }),
    wrap(peer, meHex, 'string', { rumorAt: '1798032457' }),
    wrap(peer, meHex, 'millis', { rumorAt: 1798032457660 }),
    wrap(peer, meHex, 'receipt', { rumorAt: NOW, rumorKind: 15 }),
    wrap(peer, meHex, 'weird-kind', { rumorAt: NOW, rumorKind: 7 }),
  ];
  await publish(url, evs);
  const r = check([url]);
  assert.deepEqual(r.messages.map((m) => m.body), ['zero', 'oldest', 'middle', 'newest'], 'ordered by RUMOR time; the valid 0 is not replaced by the outer wrap');
  assert.equal(r.messages[0].timestamp, '1970-01-01T00:00:00.000Z');
  assert.equal(r.messages[3].timestamp, new Date((NOW - 10) * 1000).toISOString());
  const why = Object.fromEntries(r.rejected.map((x) => [x.id, x.reason])); assert.equal(r.rejected.length, 4);
  assert.deepEqual(Object.values(why).sort(), ['time_not_integer', 'time_not_number', 'time_out_of_range', 'unsupported_kind']);
  assert.equal(r.complete, true); assert.equal(r.rejected_total, 4);
  assert.ok(!r.messages.some((m) => ['receipt', 'weird-kind'].includes(m.body)));
});

await t('rejection number 201 is never silent: the helper reports the cycle incomplete when it cannot transmit every rejection', async () => {
  const url = await relay();
  const evs = []; for (let i = 0; i < 201; i++) evs.push(wrap(peer, meHex, `bad${i}`, { rumorAt: 1.5 }));
  await publish(url, evs);
  const r = check([url]);
  assert.equal(r.rejected_total, 201); assert.equal(r.rejected.length, 200); assert.equal(r.complete, false, 'untransmitted rejection => cursor must be held');
});

await t('an empty relay list is incomplete, not an empty success', () => {
  const r = check([]);
  assert.equal(r.complete, false); assert.deepEqual(r.messages, []);
});

if (failed) { console.log(`\n${failed} FAILED`); process.exit(1); } console.log('\nall passed'); process.exit(0);
