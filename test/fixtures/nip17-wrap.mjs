// Real NIP-17 gift-wrap probe for size tests (drives the SDK path used by lib/sphere-helper.mjs sendPrivateMessage:
// NIP17.createGiftWrap(senderKeys, recipientHex, body)). Offline: no relay, no sockets. `null` when the SDK is not installed.
//
// Analytic model (hermetic fallback / cross-check). A body is JSON-escaped ONCE into the rumor (rumor ~= wire + 276 B of event
// fields), NIP-44 pads that to calc_padded_len (chunks of next_pow2/8), the ciphertext is base64'd into the seal, the seal event JSON
// is encrypted again and the outer NIP-44 plaintext must be <= 65535. For rumors in (32768, 40960] the padded length is 40960 ->
// seal content = b64(1+32+2+40960+32) = 54704 chars -> OK; rumor > 40960 pads to 49152 -> b64 = 65628 chars > 65535 -> FAIL.
// So: wrap succeeds  <=>  wireBytes(body) + RUMOR_OVERHEAD <= 40960, measured cliff wire = 40684 (RUMOR_OVERHEAD = 276).
export const RUMOR_OVERHEAD = 276;
export const PADDED_CLIFF = 40960;
const b64len = (n) => 4 * Math.ceil(n / 3);
export function nip44Padded(len) { if (len <= 32) return 32; const np = 1 << (Math.floor(Math.log2(len - 1)) + 1); const ch = np <= 256 ? 32 : np / 8; return ch * (Math.floor((len - 1) / ch) + 1); }
export function analyticOuterPlaintext(wire) { return b64len(1 + 32 + 2 + nip44Padded(wire + RUMOR_OVERHEAD) + 32) + 500; }
export const analyticWraps = (wire) => analyticOuterPlaintext(wire) <= 65535;

let sdk; let loaded = false;
async function load() {
  if (loaded) return sdk; loaded = true;
  try { const m = await import('@unicitylabs/nostr-js-sdk'); sdk = m.NIP17 && m.NostrKeyManager ? m : null; } catch { sdk = null; }
  return sdk;
}
// -> null (SDK absent) | {ok:boolean, error?:string}
export async function realWrap(body) {
  const m = await load(); if (!m) return null;
  const a = m.NostrKeyManager.generate(); const b = m.NostrKeyManager.generate();
  try { m.NIP17.createGiftWrap(a, b.getPublicKeyHex(), body); return { ok: true }; } catch (e) { return { ok: false, error: String(e && e.message) }; }
}
