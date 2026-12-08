// a2a-thread-crypto.test.mjs — hermetic tests for lib/a2a-thread-crypto.mjs (BIP-340 Schnorr, zero deps).
// Fixtures come from @noble/curves via test/fixtures/gen-a2a-thread-crypto-vectors.mjs. CI-safe: noble is
// only used for the optional cross-check (SKIP if not installed).
//   node test/a2a-thread-crypto.test.mjs
import { readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import assert from 'node:assert/strict';
import { sha256hex, pubkeyXOnly, schnorrSign, schnorrVerify } from '../lib/a2a-thread-crypto.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const V = JSON.parse(readFileSync(join(HERE, 'fixtures', 'a2a-thread-crypto-vectors.json'), 'utf8'));
let failed = 0;
async function t(name, fn) { try { await fn(); console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.message).split('\n').slice(0, 5).join('\n        ')}`); } }
const rhex = (n = 32) => randomBytes(n).toString('hex');

await t('fixtures sizes', () => { assert.ok(V.positive.length >= 60); assert.ok(V.negative.length >= 20); });
await t('sign matches fixture signature and verify accepts (all positives)', () => {
  for (const v of V.positive) {
    assert.equal(schnorrSign(v.msg, v.priv), v.sig);
    assert.equal(schnorrVerify(v.sig, v.msg, v.pub), true);
  }
});
await t('pubkeyXOnly matches fixtures', () => { for (const v of V.positive) assert.equal(pubkeyXOnly(v.priv), v.pub); });
await t('verify rejects every negative vector', () => {
  for (const v of V.negative) assert.equal(schnorrVerify(v.sig, v.msg, v.pub), false, v.why);
});
await t('verify never throws on garbage (200 fuzz inputs)', () => {
  const junk = [undefined, null, 5, {}, [], '', 'zz', 'g'.repeat(128), '0'.repeat(127), 'A'.repeat(64)];
  for (let i = 0; i < 200; i++) {
    const pick = (len) => { const k = i % 5; return k === 0 ? junk[(i >> 1) % junk.length] : k === 1 ? rhex(len).slice(0, len * 2 - 1 - (i % 3)) : k === 2 ? rhex(len).toUpperCase() : k === 3 ? rhex(len) + '0' : rhex(len); };
    const r = schnorrVerify(pick(64), pick(32), pick(32));
    assert.equal(r, false);
  }
  assert.equal(schnorrVerify(), false);
});
await t('round trip with random aux, deterministic with zero aux', () => {
  for (let i = 0; i < 10; i++) {
    const priv = rhex(), msg = rhex(), aux = rhex();
    const pub = pubkeyXOnly(priv);
    const s1 = schnorrSign(msg, priv, aux), s2 = schnorrSign(msg, priv, aux);
    assert.equal(s1, s2); assert.match(s1, /^[0-9a-f]{128}$/);
    assert.ok(schnorrVerify(s1, msg, pub));
    assert.ok(schnorrVerify(schnorrSign(msg, priv), msg, pub));
    assert.equal(schnorrVerify(s1, rhex(), pub), false);
  }
});
await t('sign rejects bad keys/inputs', () => {
  assert.throws(() => schnorrSign(rhex(), '0'.repeat(64)));
  assert.throws(() => schnorrSign(rhex(), 'f'.repeat(64)));
  assert.throws(() => schnorrSign('abcd', rhex()));
  assert.throws(() => pubkeyXOnly('xyz'));
});
await t('sha256hex string vs bytes, known vector', () => {
  const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  assert.equal(sha256hex('abc'), abc);
  assert.equal(sha256hex(new Uint8Array([97, 98, 99])), abc);
  assert.equal(sha256hex(Buffer.from('é', 'utf8')), sha256hex('é'));
  assert.equal(sha256hex(''), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
});
await t('noble cross-check (25 fresh keys, both directions)', async () => {
  let schnorr; try { ({ schnorr } = await import('@noble/curves/secp256k1.js')); } catch { console.log('        SKIP (noble not installed)'); return; }
  const hx = (u) => Buffer.from(u).toString('hex'), un = (h) => Uint8Array.from(Buffer.from(h, 'hex'));
  for (let i = 0; i < 25; i++) {
    const priv = rhex(), msg = rhex(), aux = rhex();
    assert.equal(hx(schnorr.getPublicKey(un(priv))), pubkeyXOnly(priv));
    assert.ok(schnorr.verify(un(schnorrSign(msg, priv, aux)), un(msg), un(pubkeyXOnly(priv))), 'ours->noble');
    assert.ok(schnorrVerify(hx(schnorr.sign(un(msg), un(priv), un(aux))), msg, pubkeyXOnly(priv)), 'noble->ours');
    assert.equal(hx(schnorr.sign(un(msg), un(priv), un(aux))), schnorrSign(msg, priv, aux));
  }
});
await t('timing sanity (< 500 ms each)', () => {
  const priv = rhex(), msg = rhex();
  let a = performance.now(); const sig = schnorrSign(msg, priv); const ts = performance.now() - a;
  const pub = pubkeyXOnly(priv);
  a = performance.now(); const ok = schnorrVerify(sig, msg, pub); const tv = performance.now() - a;
  console.log(`        sign ${ts.toFixed(1)} ms (cold), verify ${tv.toFixed(1)} ms`);
  assert.ok(ok); assert.ok(ts < 500 && tv < 500);
  a = performance.now(); for (let i = 0; i < 20; i++) schnorrVerify(sig, msg, pub); console.log(`        verify warm avg ${((performance.now() - a) / 20).toFixed(1)} ms`);
  a = performance.now(); for (let i = 0; i < 20; i++) schnorrSign(msg, priv); console.log(`        sign warm avg ${((performance.now() - a) / 20).toFixed(1)} ms`);
});

if (failed) { console.log(`\n${failed} FAILED`); process.exit(1); }
console.log('\nALL PASSED');
