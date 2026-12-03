// a2a-share-crypto.test.mjs — the chunked AEAD (docs/a2a-sharing.md "Encryption"): roundtrip, sizes, tamper / truncate / reorder / wrong-key
// detection, key handling, and a >= 20 MiB stream with bounded memory. Hermetic, no network.   Run: node test/a2a-share-crypto.test.mjs
import assert from 'node:assert/strict';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { randomBytes, createHash } from 'node:crypto';
import { EncryptStream, DecryptStream, Tap, newKey, keyToString, parseKey, encryptedSize, LIMITS } from '../lib/a2a-share-lib.mjs';
import v8 from 'node:v8';
import { execFileSync } from 'node:child_process';
import vm from 'node:vm';
import { runner } from './lib/share-fakes.mjs';

const { t, done } = runner('a2a-share-crypto');
v8.setFlagsFromString('--expose-gc'); const gc = vm.runInNewContext('gc');   // live memory is measured after a collection, not garbage that simply has not been collected yet
const CH = LIMITS.chunkMin;   // small chunks keep the unit cases fast

async function collect(readable) { const p = []; for await (const c of readable) p.push(c); return Buffer.concat(p); }
const enc = async (plain, key, chunk = CH, pieces = 1) => {
  const e = new EncryptStream(key, chunk);
  const step = Math.max(1, Math.ceil(plain.length / pieces)); const parts = [];
  for (let i = 0; i < plain.length; i += step) parts.push(plain.subarray(i, i + step));
  return collect(Readable.from(parts).pipe(e));
};
const dec = (ct, key, chunk = CH, pieceSize = 1000) => {
  const parts = []; for (let i = 0; i < ct.length; i += pieceSize) parts.push(ct.subarray(i, i + pieceSize));
  const d = new DecryptStream(key, chunk); Readable.from(parts).on('error', (e) => d.destroy(e)).pipe(d); return collect(d);
};
const rejects = (p, code) => assert.rejects(p, (e) => (code ? e.code === code : true));

await t('roundtrip for sizes around the chunk boundary, ciphertext size matches encryptedSize', async () => {
  const key = newKey();
  for (const n of [0, 1, CH - 1, CH, CH + 1, 2 * CH, 2 * CH + 17, 5 * CH + 3]) {
    const plain = randomBytes(n); const ct = await enc(plain, key, CH, 3);
    assert.equal(ct.length, encryptedSize(n, CH), `size ${n}`);
    assert.ok(plain.equals(await dec(ct, key)), `roundtrip ${n}`);
  }
});
await t('the ciphertext does not contain the plaintext and each file gets a fresh nonce prefix', async () => {
  const key = newKey(); const plain = Buffer.alloc(3 * CH, 0x41);
  const a = await enc(plain, key); const b = await enc(plain, key);
  assert.ok(!a.equals(b)); assert.equal(a.indexOf(Buffer.alloc(64, 0x41)), -1);
});
await t('flipping any byte (prefix, body or tag) is detected', async () => {
  const key = newKey(); const ct = await enc(randomBytes(3 * CH + 5), key);
  for (const pos of [0, 7, 8, 100, CH + 8 + 5, ct.length - 1, ct.length - 17]) {
    const bad = Buffer.from(ct); bad[pos] ^= 1; await rejects(dec(bad, key), 'decrypt_failed');
  }
});
await t('truncation is detected: at a record boundary, mid-record, down to nothing', async () => {
  const key = newKey(); const rec = CH + 16; const ct = await enc(randomBytes(3 * CH + 5), key);
  for (const len of [ct.length - 1, 8 + 3 * rec, 8 + 2 * rec, 8 + rec, 8, 3, 0]) await rejects(dec(ct.subarray(0, len), key), 'decrypt_failed');
});
await t('appending data is detected (the old last record is no longer final)', async () => {
  const key = newKey(); const ct = await enc(randomBytes(2 * CH + 5), key);
  await rejects(dec(Buffer.concat([ct, randomBytes(40)]), key), 'decrypt_failed');
  await rejects(dec(Buffer.concat([ct, ct.subarray(8)]), key), 'decrypt_failed');
});
await t('reordering and duplicating records is detected', async () => {
  const key = newKey(); const rec = CH + 16; const ct = await enc(randomBytes(4 * CH), key);   // 4 full records, the last is final
  const r = (i) => ct.subarray(8 + i * rec, 8 + (i + 1) * rec);
  await rejects(dec(Buffer.concat([ct.subarray(0, 8), r(1), r(0), r(2), r(3)]), key), 'decrypt_failed');
  await rejects(dec(Buffer.concat([ct.subarray(0, 8), r(0), r(0), r(2), r(3)]), key), 'decrypt_failed');
  await rejects(dec(Buffer.concat([ct.subarray(0, 8), r(0), r(1), r(3)]), key), 'decrypt_failed');
});
await t('a wrong key or a wrong chunk size fails', async () => {
  const key = newKey(); const ct = await enc(randomBytes(3 * CH), key);
  await rejects(dec(ct, newKey()), 'decrypt_failed'); await rejects(dec(ct, key, 2 * CH), 'decrypt_failed');
});
await t('no plaintext leaves before its record is authenticated', async () => {
  const key = newKey(); const ct = await enc(randomBytes(3 * CH), key); const bad = Buffer.from(ct); bad[8 + (CH + 16) + 3] ^= 1;   // corrupt record 1
  const d = new DecryptStream(key, CH); let got = 0; d.on('data', (c) => { got += c.length; });
  await assert.rejects(pipeline(Readable.from([bad]), d)); assert.equal(got, CH, 'only the intact first record was released');
});
await t('key encoding is canonical, 256 bit, and strict', () => {
  const k = newKey(); const s = keyToString(k); assert.equal(s.length, 43); assert.ok(parseKey(s).equals(k));
  const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const sloppy = s.slice(0, 42) + ALPHA[ALPHA.indexOf(s[42]) ^ 1];   // decodes to the same bytes, not canonical
  for (const bad of [s.slice(1), `${s}=`, `${s}A`, `${s.slice(0, 42)}!`, '', null, 42, Buffer.alloc(32).toString('base64'), sloppy]) assert.throws(() => parseKey(bad), (e) => e.code === 'bad_key', String(bad));
  assert.throws(() => new EncryptStream(k, 10), (e) => e.code === 'bad_chunk');
});
await t('64 MiB streams through encrypt and decrypt with bounded memory and correct hashes', async () => {
  const SIZE = 64 * 1024 * 1024; const key = newKey(); let produced = 0; const srcHash = createHash('sha256');
  const src = Readable.from((async function* () { while (produced < SIZE) { const b = randomBytes(Math.min(65536, SIZE - produced)); produced += b.length; srcHash.update(b); yield b; } })());
  const plainTap = new Tap(); const cipherTap = new Tap(); const outTap = new Tap();
  let peak = 0; const sample = new Transform({ transform(c, _e, cb) { gc(); const m = process.memoryUsage(); peak = Math.max(peak, m.arrayBuffers + m.heapUsed); cb(null, c); } });
  gc(); const base = process.memoryUsage(); const baseline = base.arrayBuffers + base.heapUsed;
  const sink = new Writable({ write(_c, _e, cb) { cb(); } });
  await pipeline(src, plainTap, new EncryptStream(key), cipherTap, sample, new DecryptStream(key), outTap, sink);
  assert.equal(plainTap.size, SIZE); assert.equal(outTap.size, SIZE); assert.equal(cipherTap.size, encryptedSize(SIZE, LIMITS.chunkDefault));
  assert.equal(outTap.sha256, srcHash.digest('hex')); assert.equal(plainTap.sha256, outTap.sha256);
  const growthMiB = (peak - baseline) / 1048576; console.log(`        peak growth ${growthMiB.toFixed(1)} MiB for ${SIZE / 1048576} MiB`);
  assert.ok(growthMiB < 32, `memory grew ${growthMiB.toFixed(1)} MiB: not streaming`);
});
await t('the largest chunk a peer may declare (16 MiB) fed in small socket-sized pieces stays linear (no per-write re-concatenation)', async () => {
  const key = newKey(); const chunk = LIMITS.chunkMax; const plain = randomBytes(2 * chunk + 12345); const t0 = Date.now();
  const ct = await enc(plain, key, chunk, Math.ceil(plain.length / 16384)); const back = await dec(ct, key, chunk, 16384);
  assert.ok(back.equals(plain)); const ms = Date.now() - t0; console.log(`        ${ms} ms for ${(plain.length / 1048576).toFixed(0)} MiB in 16 KiB pieces`);
  assert.ok(ms < 10000, `took ${ms} ms: quadratic buffering`);
});

await t('one-byte fragments of a 16 MiB record are coalesced: memory stays near the bytes received, not per-fragment Buffer overhead', () => {
  // measured in a fresh process: a clean heap makes the number stable (garbage left by the tests above skews an in-process measurement)
  const lib = new URL('../lib/a2a-share-lib.mjs', import.meta.url).href;
  const script = `const { DecryptStream, newKey, LIMITS } = await import(${JSON.stringify(lib)});
    const mem = () => { gc(); const m = process.memoryUsage(); return m.arrayBuffers + m.heapUsed; };
    const base = mem(); const d = new DecryptStream(newKey(), LIMITS.chunkMax); d.on('error', () => {});
    for (let i = 0; i < 1 << 20; i++) d.write(Buffer.from([i & 255]));   // distinct 1-byte Buffers: 1 MiB of an incomplete record, nothing authenticated yet
    console.log((mem() - base) / 1048576); d.destroy();`;
  const growthMiB = Number(execFileSync(process.execPath, ['--expose-gc', '--input-type=module', '-e', script], { encoding: 'utf-8' }).trim());
  console.log(`        ${growthMiB.toFixed(1)} MiB held for 1 MiB in 1-byte writes`);
  assert.ok(growthMiB < 8, `held ${growthMiB.toFixed(1)} MiB for 1 MiB of input`);
});

done();
