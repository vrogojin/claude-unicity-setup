// Test-time Nostr key material, generated fresh on every call: no key literal ever lives in the tree.
//   import { genKey, bech32Encode } from './lib/gen-nostr-key.mjs'
//   node test/lib/gen-nostr-key.mjs [npub|nsec|hex]   -> prints one fresh value (default npub)
//   node test/lib/gen-nostr-key.mjs npub <64-hex>      -> bech32 npub of that public key (no randomness)
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pubkeyXOnly } from '../../lib/a2a-thread-crypto.mjs';

const CH = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
const GEN = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
function polymod(values) {
  let chk = 1;
  for (const v of values) { const b = chk >>> 25; chk = ((chk & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= GEN[i]; }
  return chk;
}
// BIP-173 bech32 of a 32-byte hex payload (NIP-19 npub / nsec).
export function bech32Encode(hrp, hex) {
  const bytes = Buffer.from(hex, 'hex'); const data = [];
  let acc = 0; let bits = 0;
  for (const b of bytes) { acc = (acc << 8) | b; bits += 8; while (bits >= 5) { bits -= 5; data.push((acc >> bits) & 31); } acc &= (1 << bits) - 1; }
  if (bits > 0) data.push((acc << (5 - bits)) & 31);
  const exp = [...[...hrp].map((c) => c.charCodeAt(0) >> 5), 0, ...[...hrp].map((c) => c.charCodeAt(0) & 31)];
  const mod = polymod([...exp, ...data, 0, 0, 0, 0, 0, 0]) ^ 1;
  const chk = []; for (let i = 0; i < 6; i++) chk.push((mod >> (5 * (5 - i))) & 31);
  return `${hrp}1${[...data, ...chk].map((v) => CH[v]).join('')}`;
}
export function genKey() {
  const privHex = randomBytes(32).toString('hex'); const pubHex = pubkeyXOnly(privHex);
  return { privHex, pubHex, npub: bech32Encode('npub', pubHex), nsec: bech32Encode('nsec', privHex) };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const k = genKey(); const w = process.argv[2] || 'npub';
  if (!['npub', 'nsec', 'hex'].includes(w)) { process.stderr.write('gen-nostr-key: unknown mode\n'); process.exit(2); }
  if (process.argv[3] !== undefined && !(w === 'npub' && /^[0-9a-f]{64}$/.test(process.argv[3]))) { process.stderr.write('gen-nostr-key: usage: [npub|nsec|hex] | npub <64 lowercase hex>\n'); process.exit(2); }
  if (w === 'npub' && process.argv[3] !== undefined) { process.stdout.write(`${bech32Encode('npub', process.argv[3])}\n`); process.exit(0); }
  process.stdout.write(`${w === 'hex' ? k.pubHex : w === 'nsec' ? k.nsec : k.npub}\n`);
}
