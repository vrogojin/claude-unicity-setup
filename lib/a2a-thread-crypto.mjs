// a2a-thread-crypto.mjs — zero-dependency BIP-340 Schnorr (secp256k1) for signing A2A thread message ids, NOT constant-time (do not use where timing side channels matter).
// Only node:crypto. NOT constant-time (BigInt double-and-add): fine for message-id signatures where the
// key already lives in a local file, but do not reuse where timing side channels matter.
// Input policy: all hex inputs must be lowercase hex of exact length; verify() returns false for anything
// else (uppercase included) and never throws. sign/pubkey throw on malformed input or invalid keys.
import { createHash } from 'node:crypto';

const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;

const sha = (...bufs) => { const h = createHash('sha256'); for (const b of bufs) h.update(b); return h.digest(); };
// SHA-256 of a string or bytes as lowercase hex.
export function sha256hex(input) {
  if (typeof input !== 'string' && !(input instanceof Uint8Array)) throw new TypeError('sha256hex: string or Uint8Array required');
  return createHash('sha256').update(input).digest('hex');
}
const tagCache = new Map();
function tagged(tag, ...bufs) {
  let t = tagCache.get(tag);
  if (!t) { const h = sha(Buffer.from(tag, 'utf8')); t = Buffer.concat([h, h]); tagCache.set(tag, t); }
  return sha(t, ...bufs);
}

const isHex = (s, bytes) => typeof s === 'string' && s.length === bytes * 2 && /^[0-9a-f]+$/.test(s);
const toInt = (buf) => BigInt('0x' + buf.toString('hex'));
const toBuf32 = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
const mod = (a) => { const r = a % P; return r >= 0n ? r : r + P; };
function powP(b, e) { let r = 1n; b = mod(b); while (e > 0n) { if (e & 1n) r = (r * b) % P; b = (b * b) % P; e >>= 1n; } return r; }
function inv(a) { // extended Euclid mod P
  let [r0, r1, s0, s1] = [mod(a), P, 1n, 0n];
  while (r1 !== 0n) { const q = r0 / r1; [r0, r1] = [r1, r0 - q * r1]; [s0, s1] = [s1, s0 - q * s1]; }
  return mod(s0);
}

// Jacobian points [X, Y, Z]; infinity has Z = 0. Curve y^2 = x^3 + 7 (a = 0).
const INF = [0n, 1n, 0n];
function dbl([X, Y, Z]) {
  if (Z === 0n || Y === 0n) return INF;
  const A = X * X % P, B = Y * Y % P, C = B * B % P;
  const D = 2n * (((X + B) * (X + B) - A - C) % P) % P, E = 3n * A % P, F = E * E % P;
  const X3 = mod(F - 2n * D);
  return [X3, mod(E * (D - X3) - 8n * C), 2n * Y * Z % P];
}
function add(p1, p2) {
  const [X1, Y1, Z1] = p1, [X2, Y2, Z2] = p2;
  if (Z1 === 0n) return p2;
  if (Z2 === 0n) return p1;
  const Z1Z1 = Z1 * Z1 % P, Z2Z2 = Z2 * Z2 % P;
  const U1 = X1 * Z2Z2 % P, U2 = X2 * Z1Z1 % P;
  const S1 = Y1 * Z2 % P * Z2Z2 % P, S2 = Y2 * Z1 % P * Z1Z1 % P;
  const H = mod(U2 - U1), R = mod(S2 - S1);
  if (H === 0n) return R === 0n ? dbl(p1) : INF;
  const HH = H * H % P, HHH = H * HH % P, V = U1 * HH % P;
  const X3 = mod(R * R - HHH - 2n * V);
  return [X3, mod(R * (V - X3) - S1 * HHH), Z1 * Z2 % P * H % P];
}
function toAffine([X, Y, Z]) {
  if (Z === 0n) return null;
  const zi = inv(Z), zi2 = zi * zi % P;
  return { x: X * zi2 % P, y: Y * zi2 % P * zi % P };
}
const G = [GX, GY, 1n];
let gTable = null; // 2^i * G, built lazily
function mulG(k) {
  if (!gTable) { gTable = [G]; for (let i = 1; i < 256; i++) gTable.push(dbl(gTable[i - 1])); }
  let r = INF;
  for (let i = 0; k > 0n; i++, k >>= 1n) if (k & 1n) r = add(r, gTable[i]);
  return r;
}
// u*G + v*Q via Shamir's trick (joint double-and-add).
function mulDouble(u, Q, v) {
  const GQ = add(G, Q);
  let r = INF;
  for (let i = 255; i >= 0; i--) {
    r = dbl(r);
    const a = (u >> BigInt(i)) & 1n, b = (v >> BigInt(i)) & 1n;
    if (a && b) r = add(r, GQ); else if (a) r = add(r, G); else if (b) r = add(r, Q);
  }
  return r;
}
function liftX(x) { // even-y point with this x, or null
  if (x >= P) return null;
  const c = mod(x * x % P * x + 7n);
  let y = powP(c, (P + 1n) / 4n);
  if (y * y % P !== c) return null;
  if (y & 1n) y = P - y;
  return { x, y };
}

function privScalar(privHex) {
  if (!isHex(privHex, 32)) throw new Error('private key must be 64 lowercase hex chars');
  const d = BigInt('0x' + privHex);
  if (d < 1n || d >= N) throw new Error('private key out of range');
  return d;
}

// The BIP-340 x-only public key (64 hex) for a private key; throws on an invalid key.
export function pubkeyXOnly(privHex) {
  return toBuf32(toAffine(mulG(privScalar(privHex))).x).toString('hex');
}

/** BIP-340 Schnorr signature (128 hex) over a 32-byte message hash; throws on malformed input; NOT constant-time (BigInt arithmetic), so only for signing message ids with a key already in a local file. */
export function schnorrSign(msgHex, privHex, auxHex = '0'.repeat(64)) {
  if (!isHex(msgHex, 32)) throw new Error('message must be 64 lowercase hex chars');
  if (!isHex(auxHex, 32)) throw new Error('aux must be 64 lowercase hex chars');
  const d0 = privScalar(privHex), m = Buffer.from(msgHex, 'hex');
  const Pt = toAffine(mulG(d0));
  const d = (Pt.y & 1n) ? N - d0 : d0, px = toBuf32(Pt.x);
  const dBuf = toBuf32(d), aux = tagged('BIP0340/aux', Buffer.from(auxHex, 'hex'));
  const t = Buffer.from(dBuf.map((b, i) => b ^ aux[i]));
  const k0 = toInt(tagged('BIP0340/nonce', t, px, m)) % N;
  if (k0 === 0n) throw new Error('nonce is zero');
  const R = toAffine(mulG(k0));
  const k = (R.y & 1n) ? N - k0 : k0, rBuf = toBuf32(R.x);
  const e = toInt(tagged('BIP0340/challenge', rBuf, px, m)) % N;
  return rBuf.toString('hex') + toBuf32((k + e * d) % N).toString('hex');
}

// Verify a BIP-340 signature; returns false (never throws) for anything malformed or not matching.
export function schnorrVerify(sigHex, msgHex, pubXHex) {
  try {
    if (!isHex(sigHex, 64) || !isHex(msgHex, 32) || !isHex(pubXHex, 32)) return false;
    const Pt = liftX(BigInt('0x' + pubXHex));
    if (!Pt) return false;
    const r = BigInt('0x' + sigHex.slice(0, 64)), s = BigInt('0x' + sigHex.slice(64));
    if (r >= P || s >= N) return false;
    const e = toInt(tagged('BIP0340/challenge', Buffer.from(sigHex.slice(0, 64), 'hex'), Buffer.from(pubXHex, 'hex'), Buffer.from(msgHex, 'hex'))) % N;
    const R = toAffine(mulDouble(s, [Pt.x, Pt.y, 1n], (N - e) % N));
    return !!R && (R.y & 1n) === 0n && R.x === r;
  } catch { return false; }
}
