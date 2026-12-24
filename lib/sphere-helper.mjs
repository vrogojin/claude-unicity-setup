#!/usr/bin/env node
// sphere-helper.mjs — CLI helper wrapping @unicitylabs/sphere-sdk for agent operations; nametag ownership comes only from pickBindingOwner (exact `d` match, one claimant per key, several claimants = no owner) over a COMPLETED relay query.
//
// Requires: @unicitylabs/sphere-sdk (which includes @unicitylabs/nostr-js-sdk)
//
// Subcommands:
//   create-identity                          Generate BIP-39 mnemonic + secp256k1 keypair
//   resolve-nametag <nametag> [--relay <url>]  Resolve nametag → npub via Sphere binding events
//   register-nametag <nametag> --identity <path> [--relay <url>]  Claim a nametag for an identity
//   join-group <name> --identity <path> [--relay <url>]  Create/join NIP-29 group
//   send-dm <npub> --body-file <path>|<stdin> --identity <path>  Send NIP-17 encrypted DM (body via file/stdin, never argv);
//        status sent|unconfirmed|rejected + outcome accepted|unknown|rejected, exit 0|2|3 (relay OK for the exact outer event id; see docs/a2a-wake.md)
//   relay-has <event-id>... --relay <url>  Are these exact events on the relay (1-32 ids, one REQ)? exit 0 any found (found_ids) / 2 none
//   check-messages --identity <path> --config <path> [--since <ts>]  Poll for messages
//
// All output goes to stdout as JSON. Errors go to stderr. Exit 0 on success, 1 on error.

import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256hex, schnorrVerify } from './a2a-thread-crypto.mjs';
import { exitFlush } from './exit-flush.mjs';
import { parseTime, isoOf, MAX_UNIX_S } from './a2a-time.mjs';

// --- NIP-59 gift-wrap query window -------------------------------------------------
// NIP-17 DMs are NIP-59 gift-wrapped (kind 1059); the spec randomizes the OUTER wrap's
// created_at BACKWARD by up to ~2 days (and sometimes slightly into the future) to hide
// timing metadata. A relay filters on that outer created_at, so a message really sent at
// 12:05 can carry a wrap stamped 09:16 — and an advancing `since` cursor will PERMANENTLY
// exclude it (silent, permanent receive-side loss). The fix: never let the gift-wrap query
// floor advance past `now - LOOKBACK`, so every poll re-offers at least the last LOOKBACK of
// wraps; the daemon dedups by outer wrap id, so the wide window never re-delivers.
//
// LOOKBACK = 3 days > NIP-59's 2-day max backdating + a day of margin for cursor drift
// (the old value was exactly 2 days, which left zero margin once the cursor advanced past a
// message's real send time). Env-overridable; falls back to the legacy GIFTWRAP_SKEW_SECONDS
// name so an existing deployment that tuned it keeps its value.
export const GIFTWRAP_LOOKBACK_SECONDS = (() => {
  const v = parseInt(process.env.GIFTWRAP_LOOKBACK_SECONDS || process.env.GIFTWRAP_SKEW_SECONDS || '', 10);
  return Number.isFinite(v) && v > 0 ? v : 3 * 24 * 60 * 60;
})();

// Effective gift-wrap query floor: the rolling `now - LOOKBACK` horizon, but honoring an
// explicitly-smaller `since` (e.g. `--since 0` for a full manual drain, or a far-behind
// daemon cursor catching up after downtime). Never returns < 0.
export function giftwrapSince(since, nowSec = Math.floor(Date.now() / 1000), lookbackSecs = GIFTWRAP_LOOKBACK_SECONDS) {
  return Math.max(0, Math.min(since, nowSec - lookbackSecs));
}

// --- Utilities ---

function fail(msg) {
  console.error(`[sphere-helper] ${msg}`);
  process.exit(1);
}

function output(obj) {
  console.log(JSON.stringify(obj, null, 2));
}

function parseArgs(args) {
  const parsed = { _: [] };
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      const key = args[i].slice(2);
      const next = args[i + 1];
      if (next && !next.startsWith('--')) {
        parsed[key] = next;
        i++;
      } else {
        parsed[key] = true;
      }
    } else {
      parsed._.push(args[i]);
    }
  }
  return parsed;
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(resolve(path), 'utf-8'));
  } catch (e) {
    fail(`Cannot read ${path}: ${e.message}`);
  }
}

// Read a value that may carry a SECRET (a ticket, an envelope with a ticket secret,
// a DM body) WITHOUT ever exposing it on argv — where any local user could read it via
// `ps` / /proc/<pid>/cmdline. Order: an explicit `--<fileFlag> <path>` (0600 file), else
// stdin (fd 0). Callers pipe the value in; nothing secret is passed as a CLI argument.
function readSecretInput(args, fileFlag) {
  if (args[fileFlag]) {
    try { return readFileSync(resolve(args[fileFlag]), 'utf-8'); }
    catch (e) { fail(`Cannot read --${fileFlag} ${args[fileFlag]}: ${e.message}`); }
  }
  try { return readFileSync(0, 'utf-8'); }
  catch (e) { fail(`No input on stdin and no --${fileFlag} given: ${e.message}`); }
}

async function loadSdk() {
  try {
    return await import('@unicitylabs/sphere-sdk');
  } catch {
    fail('@unicitylabs/sphere-sdk is not installed.\nInstall it with: npm install @unicitylabs/sphere-sdk');
  }
}

async function loadNostrSdk() {
  try {
    return await import('@unicitylabs/nostr-js-sdk');
  } catch {
    fail('@unicitylabs/nostr-js-sdk is not available.\nIt should be installed as a dependency of @unicitylabs/sphere-sdk.');
  }
}

// Build a NostrKeyManager from an identity.json, tolerating multiple key sources
// and legacy encodings. We prefer the mnemonic (deterministic + always standard
// under the current SDK), then a raw private-key hex, then an nsec. Identities
// created with sphere-sdk <0.5 stored npub/nsec with a spurious segwit version
// byte (33-byte payload) that the current nostr-js-sdk rejects — deriving from
// the mnemonic sidesteps that, and each branch is guarded so a bad source falls
// through to the next instead of hard-failing the whole daemon.
async function keyManagerFromIdentity(identity, nostr, sdk) {
  const attempts = [];

  if (identity.mnemonic) {
    attempts.push(() => {
      const master = sdk.identityFromMnemonicSync(identity.mnemonic);
      const derivationPath = identity.derivation_path || sdk.DEFAULT_DERIVATION_PATH;
      const child = sdk.deriveKeyAtPath(master.privateKey, master.chainCode, derivationPath);
      return nostr.NostrKeyManager.fromPrivateKeyHex(child.privateKey);
    });
  }
  if (identity.private_key) {
    attempts.push(() => nostr.NostrKeyManager.fromPrivateKeyHex(identity.private_key));
  }
  if (identity.nsec) {
    attempts.push(() => nostr.NostrKeyManager.fromNsec(identity.nsec));
  }

  if (attempts.length === 0) fail('Identity must contain mnemonic, private_key, or nsec');

  let lastErr;
  for (const attempt of attempts) {
    try {
      return attempt();
    } catch (e) {
      lastErr = e;
    }
  }
  fail(`Could not load identity key material: ${lastErr ? lastErr.message : 'unknown error'}`);
}

// Create a NostrClient from an identity.json file
async function createNostrClient(identity, relayUrls) {
  const nostr = await loadNostrSdk();
  const sdk = await loadSdk();

  const keyManager = await keyManagerFromIdentity(identity, nostr, sdk);

  const client = new nostr.NostrClient(keyManager);
  try {
    await client.connect(...relayUrls);
  } catch (e) {
    // An unreachable relay is an operational error, not a crash: one clean line, exit 1 (it used to escape as an unhandled rejection with a stack).
    try { client.disconnect(); } catch {}
    fail(`Cannot connect to relay ${relayUrls.join(', ')}: ${e && e.message ? e.message : e}`);
  }
  return { client, keyManager, nostr };
}

// Decode npub to hex pubkey using nostr-js-sdk's decodeNpub
function npubToHex(npubOrHex, nostrSdk) {
  if (npubOrHex.startsWith('npub1')) {
    const decoded = nostrSdk.decodeNpub(npubOrHex);
    return Buffer.from(decoded).toString('hex');
  }
  return npubOrHex;
}

// --- Subcommands ---

async function createIdentity() {
  const sdk = await loadSdk();
  const nostr = await loadNostrSdk();

  try {
    const mnemonic = sdk.generateMnemonic();
    const master = sdk.identityFromMnemonicSync(mnemonic);
    const derivationPath = sdk.DEFAULT_DERIVATION_PATH;
    const child = sdk.deriveKeyAtPath(master.privateKey, master.chainCode, derivationPath);
    const publicKey = sdk.getPublicKey(child.privateKey);

    // npub/nsec bech32 encoding moved out of sphere-sdk (>=0.5) into nostr-js-sdk.
    // Derive them from the same secp256k1 child key via NostrKeyManager, which
    // handles the 32-byte x-only pubkey encoding internally (same npub as before).
    const keyManager = nostr.NostrKeyManager.fromPrivateKeyHex(child.privateKey);
    const npub = keyManager.getNpub();
    const nsec = keyManager.getNsec();

    output({
      created_at: new Date().toISOString(),
      mnemonic,
      public_key: publicKey,
      npub,
      nsec,
      derivation_path: derivationPath,
    });
  } catch (e) {
    fail(`Failed to create identity: ${e.message}`);
  }
}

// Decode an npub (bech32) → 32-byte x-only pubkey hex. Used by the registry to
// PRE-AUTHORIZE a peer by npub before we have ever received a message from it
// (there is no registry entry to resolve yet). Invalid npub → exit 1 with an error,
// so callers never write a bogus key.
async function npubToHexCmd(args) {
  const input = args._[0];
  if (!input) fail('Usage: npub-to-hex <npub>');
  const nostr = await loadNostrSdk();
  try {
    const hex = npubToHex(input, nostr).toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hex)) fail(`Not a valid npub/pubkey: '${input}'`);
    output({ npub: input.startsWith('npub1') ? input : null, hex });
  } catch (e) {
    fail(`Invalid npub '${input}': ${e.message}`);
  }
}

// From raw kind-30078 nametag-binding events (fetched by the hashed-nametag `t` tag), decide who owns the
// name. Mirrors nostr-js-sdk >= 0.6.1 (`queryBindingClaimants` + `singleOwner`) and NEVER guesses:
//   * only events of kind 30078 whose `d` tag EQUALS the nametag hash count (the `t` tag is attacker-controlled
//     on any event; an event with another `d` is a forgery or someone else's record);
//   * each author counts once, by that author's LATEST event (a re-publish is not a competing claim);
//   * if some claimants carry the ownership marker ["L","unicity:nametag"], only marked claimants compete
//     (a stale pre-marker binding alongside the owner does not make the name ambiguous);
//   * more than one distinct claimant left => ambiguous: NO owner (the old "earliest self-reported created_at
//     wins" let a second, older-stamped binding hijack the name).
// Returns { owner: <64-hex lowercase author> | null, ambiguous: boolean, claimants: [<hex>...] } (claimants = the competing authors). Callers must treat owner:null as
// "do not send / do not register" (fail closed), whether the name is unbound or contested.
export function pickBindingOwner(events, hash) {
  const none = { owner: null, ambiguous: false, claimants: [] };
  if (!Array.isArray(events) || !/^[0-9a-f]{64}$/.test(String(hash || ''))) return none;
  const want = String(hash);
  const tagOf = (e, name) => (Array.isArray(e.tags) ? e.tags.find((t) => Array.isArray(t) && t[0] === name) : undefined);
  const latest = new Map();   // author -> latest valid binding event
  for (const e of events) {
    if (!e || typeof e !== 'object' || e.kind !== 30078) continue;
    if (typeof e.pubkey !== 'string' || !/^[0-9a-f]{64}$/i.test(e.pubkey)) continue;
    const d = tagOf(e, 'd');
    if (!d || d[1] !== want) continue;   // EXACT equality, like nostr-js-sdk 0.6.1 (a case variant is a different `d` identifier)
    const author = e.pubkey.toLowerCase();
    const prev = latest.get(author);
    // strictly newer replaces (the SDK's `>`): on a tie the first-seen event stays, so both paths pick the same claimant set
    if (!prev || (Number(e.created_at) || 0) > (Number(prev.created_at) || 0)) latest.set(author, e);
  }
  const claimants = [...latest.entries()];
  const marked = claimants.filter(([, e]) => Array.isArray(e.tags)
    && e.tags.some((t) => Array.isArray(t) && t[0] === 'L' && t[1] === 'unicity:nametag'));
  const pool = marked.length ? marked : claimants;
  if (pool.length === 0) return none;
  const poolAuthors = pool.map(([a]) => a);
  if (pool.length > 1) return { owner: null, ambiguous: true, claimants: poolAuthors };
  return { owner: pool[0][0], ambiguous: false, claimants: poolAuthors };
}

// The binding events for a name, plus whether the relay COMPLETED the query (sent EOSE before any timeout/disconnect).
// A partial answer must never become an ownership decision (a stalled relay could show one claimant and hide the rest, or hide the owner of a "free" name).
async function fetchBindingEvents(relay, hash) {
  const diag = {};
  const events = await fetchEventsRaw(relay, [{ kinds: [30078], '#t': [hash] }], 6000, diag);
  return { events, complete: diag.eose === true && !diag.timedOut };
}

// Resolve a nametag → npub from its kind-30078 binding events on Nostr, by ONE raw NIP-01 REQ that the relay must COMPLETE (EOSE),
// judged by pickBindingOwner. The SDK resolver is not used (see the note in the function). Prints {nametag, hash, npub, hex};
// npub:null + exit 2 when the name has no single owner (reason 'ambiguous' when several keys claim it, 'incomplete' when the relay
// never finished answering), so callers can distinguish "unresolved" from a hard error.
async function resolveNametag(nametag, args) {
  if (!nametag) fail('Usage: resolve-nametag <nametag> [--relay <url>]');

  const sdk = await loadSdk();
  const nostr = await loadNostrSdk();

  // Validate and normalize the nametag
  const normalized = sdk.normalizeNametag(nametag);
  if (!sdk.isValidNametag(normalized)) {
    fail(`Invalid nametag: '${nametag}'. Must be 3-20 chars, lowercase alphanumeric, hyphens, underscores.`);
  }

  // Hash for lookup (matches the relay-side `t`-tag on binding events).
  const hash = sdk.hashNametag(normalized);
  const relay = (args && args.relay) || 'wss://nostr-relay.testnet.unicity.network';

  let hex = null;
  let ambiguous = false;
  let incomplete = false;

  // ONE decision path: a raw NIP-01 REQ for the kind-30078 binding events that the relay COMPLETED (EOSE for the subscription),
  // judged by pickBindingOwner (exact `d` match, one claimant per key, several claimants = ambiguous = no owner).
  // The SDK resolver is deliberately NOT consulted: nostr-js-sdk 0.6.1 returns the claimants accumulated so far when a relay
  // disconnects or sends CLOSED, so a partial answer (one of two claimants) would read as a unique owner. It returns null for
  // unbound, contested AND timed-out lookups alike, so it adds nothing the strict raw rule does not already decide.
  try {
    const { events, complete } = await fetchBindingEvents(relay, hash);
    if (complete) ({ owner: hex, ambiguous } = pickBindingOwner(events, hash));
    else incomplete = true;   // no EOSE: never pick an owner from a partial answer
  } catch {
    hex = null;
  }

  if (!hex || !/^[0-9a-f]{64}$/i.test(hex)) {
    // Unbound, contested (several keys claim it: never guess) or unreachable: all fail closed (exit 2, npub null).
    output({ nametag: normalized, hash, npub: null, hex: null, ...(ambiguous ? { reason: 'ambiguous' } : incomplete ? { reason: 'incomplete' } : {}) });
    process.exit(2);
  }

  hex = hex.toLowerCase();
  const npub = nostr.encodeNpub(Buffer.from(hex, 'hex'));
  output({ nametag: normalized, hash, npub, hex });
}

// Register (claim) a nametag for an identity by publishing its Nostr binding event.
// This is a REAL network action bound to the given identity — it claims the name for
// that identity's key. Idempotent-friendly: if the name is already bound to THIS
// identity we report success; if it is bound to a DIFFERENT key we fail clearly
// (UNIP-01 single-owner). Ownership is pre-checked via a raw REQ (reliable on this
// relay) and the publish goes through the SDK's publishNametagBinding.
async function registerNametag(args) {
  const nametag = args._[0];
  if (!nametag) fail('Usage: register-nametag <nametag> --identity <path> [--relay <url>]');

  const identityPath = args.identity;
  if (!identityPath) fail('--identity <path> is required');

  const identity = readJson(identityPath);
  const relay = args.relay || 'wss://nostr-relay.testnet.unicity.network';

  const sdk = await loadSdk();
  const normalized = sdk.normalizeNametag(nametag);
  if (!sdk.isValidNametag(normalized)) {
    fail(`Invalid nametag: '${nametag}'. Must be 3-20 chars, lowercase alphanumeric, hyphens, underscores.`);
  }
  const hash = sdk.hashNametag(normalized);

  const { client, keyManager } = await createNostrClient(identity, [relay]);
  const selfHex = keyManager.getPublicKeyHex().toLowerCase();
  const selfNpub = keyManager.getNpub();

  try {
    // Reliable ownership pre-check via raw REQ (subscribe-based queries can miss here).
    const q = await fetchBindingEvents(relay, hash);
    if (!q.complete) fail(`Cannot verify that nametag '${normalized}' is free: the relay did not complete the ownership query (reason: incomplete); nothing was published.`);
    const pre = pickBindingOwner(q.events, hash);
    // A contested name is refused unless THIS key is one of the claimants (the SDK then lets it re-publish, e.g. to migrate to a marked binding; it still refuses if another claimant blocks it).
    if (pre.ambiguous && !pre.claimants.includes(selfHex)) fail(`Nametag '${normalized}' is contested (several keys claim it); refusing to register.`);
    const existing = pre.owner;
    if (existing && existing === selfHex) {
      output({ status: 'already-registered', nametag: normalized, hash, npub: selfNpub, hex: selfHex, relay });
      return;
    }
    if (existing && existing !== selfHex) {
      fail(`Nametag '${normalized}' is already registered to a different identity (pubkey ${existing.slice(0, 12)}…).`);
    }

    // Extended identity: carry the chain pubkey when the identity file has one (mirrors
    // sphere-sdk's publishIdentityBinding(nametag) — unicityAddress = our Nostr pubkey).
    const idParams = {};
    if (typeof identity.public_key === 'string' && /^[0-9a-f]{2,}$/i.test(identity.public_key)) {
      idParams.publicKey = identity.public_key;
    }

    let ok = false;
    try {
      ok = await client.publishNametagBinding(normalized, selfHex, idParams);
    } catch (e) {
      if (/already claimed|owned by another/i.test(e.message || '')) {
        // Lost a race or a stale-cache false negative — re-check via raw REQ.
        const q2 = await fetchBindingEvents(relay, hash);
        const owner = q2.complete ? pickBindingOwner(q2.events, hash).owner : null;
        if (owner && owner === selfHex) {
          output({ status: 'already-registered', nametag: normalized, hash, npub: selfNpub, hex: selfHex, relay });
          return;
        }
        fail(`Nametag '${normalized}' is already claimed by another identity.`);
      }
      throw e;
    }

    if (!ok) fail(`Failed to register nametag '${normalized}' (relay did not accept the binding).`);
    // The contested state is the one seen BEFORE publishing (no re-query after): report it as such.
    const note = pre.ambiguous ? 'the name was claimed by several keys when checked before publishing; this key published its binding anyway (it was a claimant); the name is not re-checked afterwards, so resolve-nametag may still report it ambiguous' : undefined;
    output({ status: 'registered', nametag: normalized, hash, npub: selfNpub, hex: selfHex, relay, ...(note ? { note, contested_at_check: true } : {}) });
  } catch (e) {
    fail(`Failed to register nametag '${normalized}': ${e.message}`);
  } finally {
    try { client.disconnect(); } catch {}
  }
}

async function joinGroup(args) {
  const groupName = args._[0];
  if (!groupName) fail('Usage: join-group <name> --identity <path> [--relay <url>]');

  const identityPath = args.identity;
  if (!identityPath) fail('--identity <path> is required');

  const identity = readJson(identityPath);
  const relay = args.relay || 'wss://nostr-relay.testnet.unicity.network';

  // Use NostrClient directly (same approach as sphere-sdk's GroupChatModule)
  const { client, keyManager, nostr } = await createNostrClient(identity, [relay]);

  try {
    // NIP-29: Join request is kind 9021 with group tag
    // For now, output the group config without actual relay interaction
    // (NIP-29 group join requires relay-side support)
    const pubkeyHex = keyManager.getPublicKeyHex();

    output({
      group_id: groupName,
      name: groupName,
      relay,
      member_pubkey: pubkeyHex,
      status: 'configured',
    });
  } catch (e) {
    fail(`Failed to join group '${groupName}': ${e.message}`);
  } finally {
    try { client.disconnect(); } catch {}
  }
}

// signing-key: the identity's Nostr (x-only) public key and private key as hex, for A2A thread signing (lib/a2a-thread-*.mjs). The thread layer must
// sign with the SAME key the DMs use; identities may be derived from a mnemonic, so only the SDK can say what that key is. The output goes to the
// calling node process over a pipe (same user, same trust as reading identity.json); it is never logged.
async function signingKey(args) {
  const identityPath = args.identity;
  if (!identityPath) fail('--identity <path> is required');
  const identity = readJson(identityPath);
  const nostr = await loadNostrSdk();
  const sdk = await loadSdk();
  const km = await keyManagerFromIdentity(identity, nostr, sdk);
  output({ public_key_x: String(km.getPublicKeyHex()).toLowerCase(), private_key_hex: String(km.getPrivateKeyHex()).toLowerCase() });
  try { km.clear(); } catch {}
}

// Relay-reported text (OK reason, NOTICE) is untrusted: strip control chars and URL credentials, cap the length. Never carries message text.
const sanitizeRelayText = (t) => String(t ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#]*)[?#]\S*/gi, '$1').replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s]*@/gi, '$1').slice(0, 160);
const redactRelayUrl = (u) => String(u).replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s]*@/gi, '$1').replace(/[?#].*$/, '');

async function sendDm(args) {
  const recipientNpub = args._[0];
  if (!recipientNpub) fail('Usage: send-dm <npub> --body-file <path>|<stdin> --identity <path>');

  // The message body may carry a ticket secret (ticket.redeem) — take it from --body-file
  // or stdin, NEVER argv. Read it BEFORE any network work so a leak-test can inspect a
  // still-blocked process and so we fail fast on a missing body. A positional 2nd arg is
  // accepted only as an explicit non-secret fallback for manual use.
  let message = args._[1];
  if (message === undefined) message = readSecretInput(args, 'body-file');
  if (!message) fail('send-dm: empty message body (provide via --body-file or stdin)');

  const identityPath = args.identity;
  if (!identityPath) fail('--identity <path> is required');

  const identity = readJson(identityPath);
  const relay = args.relay || 'wss://nostr-relay.testnet.unicity.network';
  const nostr = await loadNostrSdk();
  const sdk = await loadSdk();
  const keyManager = await keyManagerFromIdentity(identity, nostr, sdk);

  try {
    const recipientHex = npubToHex(recipientNpub, nostr);
    // RELAY ACKNOWLEDGEMENT (docs/a2a-wake.md "Relay acknowledgement"). We do NOT use NostrClient.sendPrivateMessage: its broadcastEvent
    // resolves SUCCESSFULLY after 5 s when no relay OK arrives, and never exposes the OK/reject text, so "sent" could be printed with
    // nothing on the relay. Build the NIP-17 gift wrap with the SDK, then publish THAT exact event ourselves and wait for ["OK", <outer id>, ...].
    //   outcome accepted : OK true for the exact outer event id (evidence "ok"), or - when no OK arrived - the relay returned that id on a read-back (evidence "readback")
    //   outcome rejected : OK false for that id (reason redacted/capped)             -> exit 3
    //   outcome unknown  : timeout / no OK / OK for a different id / socket closed   -> exit 2  (the relay MAY hold the event: never re-publish blindly)
    // There is deliberately no "skip confirmation" flag; --require-relay-ack / --confirm-relay are accepted as no-ops for older callers.
    const giftWrap = nostr.NIP17.createGiftWrap(keyManager, recipientHex, message).toJSON();
    // Capped at 30 s: relaySend kills the helper after 60 s, and a killed helper reports no verdict (publish <= 30 s + read-back <= ~7 s fits).
    const timeoutMs = Math.min(30000, Math.max(500, parseInt(args['ack-timeout-ms'] || process.env.A2A_RELAY_ACK_TIMEOUT_MS || '8000', 10) || 8000));
    const signAuth = (challenge) => nostr.Event.create(keyManager, { kind: nostr.EventKinds.AUTH, tags: [['relay', relay], ['challenge', challenge]], content: '' }).toJSON();
    // Publish marker on stderr BEFORE the event can reach the relay: if this process is killed mid-publish (no JSON verdict), the caller
    // (relaySend) still learns the exact outer id and re-checks it by id before any re-publish. Id + redacted relay only, never the body.
    process.stderr.write(`[sphere-helper] A2A_PUBLISHING ${giftWrap.id} ${redactRelayUrl(relay)}\n`);
    // --ack-fd <n> (relaySend passes it whenever its caller persists attempts): publish ONLY after the parent confirms on that pipe that it
    // DURABLY recorded this exact id (`ACK <id>`). Parent killed / persistence failed / no ack in time (EOF, error, timeout) -> nothing is
    // published, so an id the parent never recorded can never reach a relay.
    if (args['ack-fd'] !== undefined) {
      const ackMs = Math.min(30000, Math.max(200, parseInt(args['ack-wait-ms'] || process.env.A2A_PUBLISH_ACK_WAIT_MS || '10000', 10) || 10000));
      const acked = await awaitPublishAck(args['ack-fd'], giftWrap.id, ackMs);
      if (!acked.ok) {
        output({ status: 'not_published', outcome: 'not_published', evidence: null, to: recipientNpub, event_id: giftWrap.id, relay: redactRelayUrl(relay), ts: new Date().toISOString(),
          relay_confirmed: false, reason: `no_persist_ack: ${acked.why}`, published: false, length: message.length });
        process.exitCode = 4;
        return;
      }
    }
    const pub = await publishEventRaw(relay, giftWrap, { timeoutMs, signAuth });
    let outcome = pub.outcome; let evidence = outcome === 'accepted' ? 'ok' : null;
    if (outcome === 'unknown' && pub.published && !args['no-readback']) {
      // Secondary positive evidence only: the relay returns the exact outer id. Relays that withhold kind-1059 from non-recipients (access control) never will.
      for (let i = 0; i < 2 && outcome !== 'accepted'; i++) {
        if (i) await new Promise((r) => setTimeout(r, 500));
        const evs = await fetchEventsRaw(relay, [{ ids: [giftWrap.id] }], 3000, {});
        if (evs.some((e) => e && e.id === giftWrap.id)) { outcome = 'accepted'; evidence = 'readback'; }
      }
    }
    const status = outcome === 'accepted' ? 'sent' : outcome === 'rejected' ? 'rejected' : 'unconfirmed';
    output({ status, outcome, evidence, to: recipientNpub, event_id: giftWrap.id, relay: pub.relay, ts: pub.ts, relay_confirmed: outcome === 'accepted',
      ...(outcome === 'accepted' ? {} : { reason: pub.reason }), ...(pub.authenticated ? { authenticated: true } : {}), published: pub.published, length: message.length });
    process.exitCode = outcome === 'accepted' ? 0 : outcome === 'rejected' ? 3 : 2;
  } catch (e) {
    fail(`Failed to send DM: ${sanitizeRelayText(e.message)}`);
  } finally {
    try { keyManager.clear(); } catch {}
  }
}

// Wait for `ACK <eventId>\n` on an inherited pipe fd (the parent's durable-save acknowledgement). Resolves {ok:true} on that exact line, else
// {ok:false, why} on EOF (parent gone / refused), a different line, an error or the deadline. Never throws.
export function awaitPublishAck(fdArg, eventId, ms) {
  return new Promise((res) => {
    const fd = Number.parseInt(String(fdArg), 10);
    if (!Number.isInteger(fd) || fd < 3 || fd > 255) { res({ ok: false, why: 'bad_fd' }); return; }
    let sock; let buf = ''; let done = false; let timer = null;
    const end = (ok, why) => { if (done) return; done = true; clearTimeout(timer); try { sock && sock.destroy(); } catch {} res(ok ? { ok: true } : { ok: false, why }); };
    timer = setTimeout(() => end(false, 'timeout'), ms);
    import('node:net').then(({ Socket }) => {
      if (done) return;
      try { sock = new Socket({ fd, readable: true, writable: false }); } catch { end(false, 'bad_fd'); return; }
      sock.setEncoding('utf8');
      sock.on('data', (d) => {
        buf += d; if (buf.length > 4096) { end(false, 'garbage'); return; }
        const nl = buf.indexOf('\n'); if (nl < 0) return;
        const line = buf.slice(0, nl).trim();
        end(line === `ACK ${eventId}`, line.startsWith('NACK') ? 'refused' : 'mismatch');
      });
      sock.on('end', () => end(false, 'eof')); sock.on('close', () => end(false, 'eof')); sock.on('error', () => end(false, 'fd_error'));
    }, () => end(false, 'net_unavailable'));
  });
}

// relay-has <eventId> --relay <url>: is this exact event on the relay? Used to re-check a PRIOR ambiguous send before any re-publish. exit 0 found, 2 not found.
async function relayHas(args) {
  // One or more ids, ONE REQ: the outbox re-checks every retained ambiguous attempt on a relay in a single round trip.
  const ids = [...new Set(args._.map((x) => String(x).toLowerCase()))];
  if (!ids.length || ids.length > 32 || !ids.every((x) => /^[0-9a-f]{64}$/.test(x))) fail('Usage: relay-has <64-hex event id>... (1-32) --relay <url>');
  const relay = args.relay || 'wss://nostr-relay.testnet.unicity.network';
  const diag = {};
  const evs = await fetchEventsRaw(relay, [{ ids }], 4000, diag);
  const foundIds = ids.filter((id) => evs.some((e) => e && e.id === id));
  const found = foundIds.length > 0;
  // complete=false: the relay never finished answering (no EOSE) - "not found" is then "could not check", never "the relay lacks it".
  output({ found, found_ids: foundIds, complete: found || !!diag.eose, event_id: ids[0], relay: redactRelayUrl(relay) });
  process.exitCode = found ? 0 : 2;
}

// --- NIP-01 event verification ---
// A relay is untrusted: every raw event it returns is verified (id = sha256 of the NIP-01
// serialization, sig = valid BIP-340 Schnorr signature of the id by pubkey) BEFORE it is used.
// Without this a relay could serve a kind-9 group event with an authorized peer's pubkey and a
// garbage id/sig. (NIP-17 gift wraps are additionally authenticated by the seal on unwrap.)
// Pure function; never throws. Returns {ok:true} or {ok:false, reason}.
const HEX64 = /^[0-9a-f]{64}$/;
const HEX128 = /^[0-9a-f]{128}$/;
export function verifyNostrEvent(ev) {
  try {
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return { ok: false, reason: 'not-an-object' };
    const { id, pubkey, created_at, kind, tags, content, sig } = ev;
    if (typeof id !== 'string' || !HEX64.test(id)) return { ok: false, reason: 'bad-id-format' };
    if (typeof pubkey !== 'string' || !HEX64.test(pubkey)) return { ok: false, reason: 'bad-pubkey-format' };
    if (typeof sig !== 'string' || !HEX128.test(sig)) return { ok: false, reason: 'bad-sig-format' };
    if (!Number.isSafeInteger(created_at) || created_at < 0) return { ok: false, reason: 'bad-created_at' };
    if (!Number.isInteger(kind) || kind < 0 || kind > 65535) return { ok: false, reason: 'bad-kind' };
    if (typeof content !== 'string') return { ok: false, reason: 'bad-content' };
    if (!Array.isArray(tags) || !tags.every((t) => Array.isArray(t) && t.every((x) => typeof x === 'string'))) {
      return { ok: false, reason: 'bad-tags' };
    }
    const key = `${id}:${pubkey}:${sig}`;
    // The id hash is always recomputed (cheap); only the Schnorr check is cached, so a cached
    // (id,pubkey,sig) can never vouch for different content.
    const computed = sha256hex(Buffer.from(JSON.stringify([0, pubkey, created_at, kind, tags, content]), 'utf8'));
    if (computed !== id) return { ok: false, reason: 'id-mismatch' };
    if (verifiedCache.has(key)) return { ok: true };
    if (!schnorrVerify(sig, id, pubkey)) return { ok: false, reason: 'bad-signature' };
    verifiedCache.add(key); // successes only; bounded
    if (verifiedCache.size > 5000) verifiedCache.delete(verifiedCache.values().next().value);
    return { ok: true };
  } catch {
    return { ok: false, reason: 'verify-error' };
  }
}
const verifiedCache = new Set();

// Log (stderr) a summary of dropped events: counts and short id prefixes only, never content.
function logInvalidEvents(where, reasons, ids) {
  const n = ids.length;
  if (!n) return;
  const by = {};
  for (const r of reasons) by[r] = (by[r] || 0) + 1;
  const sample = ids.slice(0, 3).map((i) => (typeof i === 'string' ? i.replace(/[^0-9a-zA-Z]/g, '').slice(0, 8) : '?'));
  console.error(`[sphere-helper] ${where}: dropped ${n} relay event(s) failing NIP-01 verification ${JSON.stringify(by)} ids~${sample.join(',')}`);
}

// Fetch stored events from a relay via a raw NIP-01 REQ.
//
// WHY RAW: nostr-js-sdk 0.6's `client.subscribe()` sends a structurally valid
// REQ but never delivers the relay's EVENT replies to the callback against the
// Unicity testnet relay (proven: raw REQ returns the events, SDK subscribe
// returns none). The relay itself is a standard NIP-01 store, so we read the
// wire directly and use the SDK only to unwrap gift wraps. One REQ per filter;
// resolve when every sub has sent EOSE, or on a timeout backstop.
// Resolves to the array of events. If a `diag` object is passed, it is populated with
// reachability signals so callers can tell "relay reachable, authoritatively empty" from
// "relay never answered": diag.connected (ws opened), diag.eose (relay sent EOSE → its
// answer is complete), diag.timedOut (backstop fired before EOSE). This is what lets the
// ticket layer distinguish a missing/expired ticket from an unreachable relay.
export function fetchEventsRaw(relayUrl, filters, timeoutMs = 6000, diag) {
  return new Promise((resolvePromise) => {
    const byId = new Map();
    const badReasons = [];
    const badIds = [];
    const open = new Set(filters.map((_, i) => `q${i}`));
    const eosed = new Set();   // expected subscription ids that sent EOSE (an EOSE for any other id proves nothing about OUR queries)
    let ws;
    let settled = false;
    let timer;
    const finish = (timedOut) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (diag) { diag.timedOut = !!timedOut; diag.invalid = badIds.length; diag.malformed = badReasons.filter((r) => r === 'unparseable_frame' || r === 'malformed_event' || r === 'non_array_frame').length; }
      logInvalidEvents('fetch', badReasons, badIds);
      try { ws.close(); } catch {}
      resolvePromise([...byId.values()]);
    };
    try {
      ws = new WebSocket(relayUrl);
    } catch {
      resolvePromise([]);
      return;
    }
    timer = setTimeout(() => finish(true), timeoutMs);
    ws.onopen = () => {
      if (diag) diag.connected = true;
      filters.forEach((f, i) => {
        try { ws.send(JSON.stringify(['REQ', `q${i}`, f])); } catch {}
      });
    };
    ws.onmessage = (e) => { try { onFrame(e); } catch { /* a malformed field inside a valid array must never throw out of the parser either */ } };
    const onFrame = (e) => {
      let a;
      try { a = JSON.parse(typeof e.data === 'string' ? e.data : e.data.toString()); } catch { badReasons.push('unparseable_frame'); badIds.push(''); return; }   // a truncated EVENT frame is counted, never an empty success
      if (!Array.isArray(a)) { badReasons.push('non_array_frame'); badIds.push(''); return; }   // a hostile `null`/scalar frame must not throw inside the handler (uncaught -> helper crash after a publish, losing its verdict)
      if (a[0] === 'EVENT' && a[2] && typeof a[2] === 'object') {
        const v = verifyNostrEvent(a[2]);
        if (v.ok) byId.set(a[2].id, a[2]);
        else { badReasons.push(v.reason); badIds.push(a[2].id); }
      } else if (a[0] === 'EVENT') {
        badReasons.push('malformed_event'); badIds.push('');   // counted (invalid_events), never an empty success
      } else if (a[0] === 'EOSE') {
        if (open.has(a[1])) eosed.add(a[1]);
        open.delete(a[1]);
        // diag.eose = the relay completed EVERY expected subscription (all filters), so its answer is authoritative; an unrelated id or a
        // partial set leaves it false. CLOSED (relay ended a sub without EOSE) never counts as completion.
        if (diag) diag.eose = eosed.size === filters.length;
        if (open.size === 0) finish(false);
      } else if (a[0] === 'CLOSED') {
        open.delete(a[1]);
        if (open.size === 0) finish(false);
      }
    };
    ws.onerror = () => finish(false);
    ws.onclose = () => finish(false);
  });
}

// Publish ONE already-built event over a raw NIP-01 socket and report what the relay SAID about that exact id. Reuses the same global
// WebSocket as fetchEventsRaw (no new transport dependency). Resolves, never rejects, to
//   { outcome: 'accepted'|'rejected'|'unknown', event_id, relay (redacted), ts (ISO, when the publish started), published (EVENT frame written),
//     reason (relay text for rejected, else why unknown: timeout|closed|ws_error|connect_failed|auth-required...), authenticated, wrongIdAcks }
// NIP-42: an AUTH challenge is answered with a signed kind-22242 event (signAuth(challenge) -> event JSON); an `auth-required:` rejection is
// retried ONCE after the relay confirms the AUTH. OK frames for any other id are counted and ignored (a wrong-id ACK is not an acceptance).
export function publishEventRaw(relayUrl, ev, { timeoutMs = 8000, signAuth = null } = {}) {
  return new Promise((resolvePromise) => {
    const r = { outcome: 'unknown', event_id: ev.id, relay: redactRelayUrl(relayUrl), ts: new Date().toISOString(), published: false, reason: 'timeout', authenticated: false, wrongIdAcks: 0 };
    let ws; let settled = false; let timer;
    // NIP-42 state. Only the CURRENT challenge's AUTH answer counts (a relay may replace a challenge; answers to obsolete ones are ignored).
    let authId = null; let authAnswers = 0; let authOk = false; let authFailed = false;
    let resendAfterAuth = false;   // our only EVENT got `auth-required`; it will be re-sent once the current AUTH is accepted
    let authRejectPending = false; // an `auth-required` arrived AFTER the re-send: it may be a duplicate of the first one, so it is not final while an OK true can still come
    let eventSends = 0;
    const finish = (outcome, reason) => {
      if (settled) return; settled = true; clearTimeout(timer);
      r.outcome = outcome; r.reason = sanitizeRelayText(reason);
      try { ws.close(); } catch {}
      resolvePromise(r);
    };
    // No final verdict by the deadline / on close. A send refused with auth-required that we never re-sent (or whose re-send also drew auth-required)
    // is an explicit relay refusal, not silence.
    // An `auth-required` that arrived only AFTER our authenticated re-send (authRejectPending) cannot be told apart from a stale duplicate of
    // the first send's refusal, so it never proves the re-send was refused: no verdict stays `unknown` (read-back / relay-has may still find it).
    const noVerdict = (why) => (resendAfterAuth ? finish('rejected', 'auth-required: not authenticated') : finish('unknown', authRejectPending ? `${why}: auth-required after re-send (possibly stale)` : why));
    const sendEvent = () => { try { ws.send(JSON.stringify(['EVENT', ev])); eventSends++; r.published = true; } catch { finish('unknown', 'ws_error'); } };
    try { ws = new WebSocket(relayUrl); } catch { r.reason = 'connect_failed'; resolvePromise(r); return; }
    timer = setTimeout(() => noVerdict('timeout'), timeoutMs);
    ws.onopen = () => sendEvent();
    ws.onmessage = (e) => { try { onFrame(e); } catch { /* a hostile frame must never throw out of the parser (uncaught -> crash after a publish, verdict lost) */ } };
    const onFrame = (e) => {
      let a; try { a = JSON.parse(typeof e.data === 'string' ? e.data : e.data.toString()); } catch { return; }
      if (!Array.isArray(a)) return;
      // The OK reason is relay-controlled: only a string counts (an object such as {"toString":null} would throw on String()/interpolation).
      const why = typeof a[3] === 'string' ? a[3] : '';
      if (a[0] === 'AUTH' && typeof a[1] === 'string' && signAuth && !authOk && authAnswers < 4) {
        // a new (or replacement) challenge: answer it; any earlier answer becomes obsolete
        try { const ae = signAuth(a[1]); ws.send(JSON.stringify(['AUTH', ae])); authId = ae.id; authAnswers++; authFailed = false; } catch { /* cannot sign: the send stays auth-required */ }
      } else if (a[0] === 'OK' && typeof a[2] === 'boolean' && typeof a[1] === 'string') {
        if (authId && a[1] === authId) {
          if (a[2]) { authOk = true; r.authenticated = true; if (resendAfterAuth) { resendAfterAuth = false; sendEvent(); } }
          else { authFailed = true; if (resendAfterAuth) finish('rejected', `auth-failed: ${why}`); }
        } else if (a[1] === ev.id) {
          if (a[2]) finish('accepted', why);   // the FIRST final verdict wins; later frames for the id are ignored
          else if (/^auth-required/i.test(why) && signAuth) {
            if (eventSends >= 2) authRejectPending = true;                     // possibly the first send's duplicate: wait for the re-send's verdict
            else if (authFailed) finish('rejected', why);                       // the relay already refused our AUTH: no retry can succeed
            else if (authOk) sendEvent();
            else resendAfterAuth = true;
          } else finish('rejected', why || 'rejected');
        } else r.wrongIdAcks++;   // OK for an id we never sent (or an obsolete AUTH answer): never an acceptance
      }
    };
    ws.onerror = () => (r.published ? noVerdict('ws_error') : finish('unknown', 'connect_failed'));
    ws.onclose = () => (r.published ? noVerdict('closed') : finish('unknown', 'connect_failed'));
  });
}

async function checkMessages(args) {
  const identityPath = args.identity;
  const configPath = args.config;
  if (!identityPath || !configPath) fail('Usage: check-messages --identity <path> --config <path> [--since <timestamp>]');

  const identity = readJson(identityPath);
  const config = readJson(configPath);
  // --since is unix SECONDS: a milliseconds value (or anything not a plain integer in range) is refused, never forwarded to the relay as a bogus filter
  const sinceArg = args.since === undefined || args.since === true ? null : parseTime(/^\d+$/.test(String(args.since)) ? Number(args.since) : NaN, 'unix_s');
  if (sinceArg && !sinceArg.ok) fail(`--since must be unix seconds (0..${MAX_UNIX_S}); got ${JSON.stringify(String(args.since)).slice(0, 40)} (${sinceArg.reason})`);
  const since = sinceArg ? sinceArg.ms / 1000 : Math.floor(Date.now() / 1000) - 600; // default: last 10 minutes

  // Gift-wrap query floor: rolling `now - LOOKBACK`, honoring an explicit smaller
  // --since (see giftwrapSince / GIFTWRAP_LOOKBACK_SECONDS above). This never lets an
  // advancing cursor exclude a backdated NIP-59 wrap; the daemon dedups by outer event
  // id so the wide window can't re-deliver.
  const dmSince = giftwrapSince(since);

  const relays = config.group?.relays || ['wss://nostr-relay.testnet.unicity.network'];
  const groupId = config.group?.id;

  const nostr = await loadNostrSdk();
  const sdk = await loadSdk();
  const keyManager = await keyManagerFromIdentity(identity, nostr, sdk);
  // NostrClient is used ONLY to unwrap gift wraps — no network subscription.
  const client = new nostr.NostrClient(keyManager);
  const myPubkeyHex = keyManager.getPublicKeyHex();
  const ownerPubkeyHex = config.owner_npub ? npubToHex(config.owner_npub, nostr) : null;

  // NIP-17 gift-wrapped DMs addressed to us (+ optional NIP-29 group messages).
  const filters = [{ kinds: [nostr.GIFT_WRAP], '#p': [myPubkeyHex], since: dmSince }];
  if (groupId) filters.push({ kinds: [9], '#h': [groupId], since });

  try {
    // Query every configured relay; merge raw events by id.
    const rawById = new Map();
    // Per-relay completeness. fetchEventsRaw resolves [] both for "authoritatively empty" and for
    // "never answered", so a relay outage used to look like a successful empty poll and the daemon
    // advanced its replay cursor past messages that relay held. `complete` is true only when EVERY
    // configured relay sent EOSE for every filter; the daemon advances its cursor only then.
    const relayStatus = [];
    let invalidEvents = 0;
    for (const relay of relays) {
      const diag = {};
      const evs = await fetchEventsRaw(relay, filters, 6000, diag);
      relayStatus.push({ relay, connected: !!diag.connected, eose: !!diag.eose, timedOut: !!diag.timedOut, invalid_events: diag.invalid || 0, malformed_frames: diag.malformed || 0 });
      invalidEvents += diag.invalid || 0;
      for (const ev of evs) if (ev && ev.id) rawById.set(ev.id, ev);
    }
    let complete = relays.length > 0 && relayStatus.every((r) => r.connected && r.eose && !r.malformed_frames);   // a truncated/non-array frame may have been an event: not authoritative

    const messages = [];
    // Every relay event that is NOT turned into a message and is NOT a deliberate skip is reported in `rejected` (bounded), never dropped silently:
    // the daemon quarantines and counts them (docs/a2a-time-and-accounting.md).
    const rejected = []; let rejectedTotal = 0; const hexOnly = (v) => String(v ?? '').replace(/[^0-9a-f]/gi, '').slice(0, 66);
    const reject = (event, type, reason, extra = {}) => { rejectedTotal++; if (rejected.length < 200) rejected.push({ id: String(event?.id ?? '').slice(0, 80), type, reason, ...extra }); };
    for (const event of rawById.values()) {
      const outer = parseTime(event.created_at, 'unix_s');
      if (!outer.ok) { reject(event, event.kind === 9 ? 'group' : 'dm', outer.reason, { from: hexOnly(event.pubkey) }); continue; }
      if (event.kind === nostr.GIFT_WRAP) {
        try {
          // unwrap (NIP17.unwrap) verifies the SEAL signature — the message's SENDER and
          // CONTENT are authenticated and cannot be forged. It does NOT verify the outer
          // kind:1059 wrap (signed by a throwaway ephemeral key), so a malicious relay could
          // replay the same ciphertext under a fresh wrap (new ephemeral key ⇒ new outer id)
          // to bypass our outer-id dedup. That only causes duplicate DELIVERY / seen-set
          // churn, never forged content; the seen-set is time-bounded (see sphere-daemon), and
          // the authoritative idempotency is downstream in classify-inbound.sh, which dedups
          // on sha1(from|body) — stable across re-wraps because from+body are unchanged.
          const unwrapped = client.unwrapPrivateMessage(event);
          if (!unwrapped) { reject(event, 'dm', 'unwrap_empty'); continue; }
          // Kind 15 is a NIP-17 read receipt, not a chat message: never a wake trigger.
          if (unwrapped.kind === 15) continue;
          if (unwrapped.kind !== undefined && unwrapped.kind !== 14) { reject(event, 'dm', 'unsupported_kind'); continue; }
          const senderPubkey = unwrapped.pubkey || unwrapped.senderPubkey || '';
          const sent = parseTime(unwrapped.timestamp ?? unwrapped.created_at, 'unix_s');   // the RUMOR time (nostr-js-sdk exposes it as `timestamp`); never the randomized outer wrap, never a `||` that would replace a valid 0
          if (!sent.ok) { reject(event, 'dm', sent.reason, { from: hexOnly(senderPubkey), body: unwrapped.content || unwrapped.message || '' }); continue; }
          messages.push({
            // `id` is the outer gift-wrap event id — stable per stored relay
            // event and used by the daemon to dedup across overlapping polls.
            id: event.id,
            type: 'dm',
            from: senderPubkey,
            // Recipient as reported by the SDK's unwrap (= the key that decrypted the wrap, i.e. us). The relay
            // filter already requires the wrap's #p to be our key, so this is a CONSISTENCY guard only: the SDK does
            // not expose the rumor's own `p` tag, so it is NOT independent proof of the sender's intent.
            to: unwrapped.recipientPubkey || '',
            body: unwrapped.content || unwrapped.message || '',
            timestamp: isoOf(sent.ms),
            // OUTER wrap created_at (unix sec) — the value the relay filters `since` on.
            // The daemon keys its seen-set prune on this so an id is retained exactly as
            // long as the relay can still re-offer it (NIP-59 skews it by up to ±2 days).
            wrap_created_at: event.created_at,
            priority: senderPubkey === ownerPubkeyHex,
            read: false,
          });
        } catch {
          reject(event, 'dm', 'unwrap_failed');   // not for us or corrupted: counted and quarantined, not silent
        }
      } else if (event.kind === 9) {
        if (event.pubkey === myPubkeyHex) continue; // skip own messages
        // A validly signed kind-9 for ANOTHER group (relay ignoring the #h filter) is not ours.
        if (groupId && !event.tags.some((t) => t[0] === 'h' && t[1] === groupId)) continue;
        messages.push({
          id: event.id,
          type: 'group',
          from: event.pubkey || '',
          body: event.content || '',
          timestamp: isoOf(outer.ms),
          wrap_created_at: event.created_at, // plain (non-wrapped) event created_at
          priority: event.pubkey === ownerPubkeyHex,
          read: false,
        });
      } else {
        reject(event, 'dm', 'unsupported_event_kind', { from: hexOnly(event.pubkey) });   // a relay that ignores our filter: counted, never an empty success
      }
    }

    // The daemon can only quarantine what it receives: more rejections than we transmit means the cycle is incomplete and its cursor must be held.
    if (rejectedTotal > rejected.length) complete = false;
    // Oldest first, so hooks process in chronological order; equal timestamps tie-break on the event id (a total order, never NaN).
    messages.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    output({ messages, rejected, rejected_total: rejectedTotal, polled_at: new Date().toISOString(), complete, invalid_events: invalidEvents, relays: relayStatus, self: myPubkeyHex });
  } catch (e) {
    fail(`Failed to check messages: ${e.message}`);
  } finally {
    try { client.disconnect(); } catch {}
  }
}

// Live inbound stream: keep a relay socket OPEN past EOSE and emit each NEW unwrapped
// DM (and optional group message) as one NDJSON line on stdout, for sub-second delivery
// instead of the daemon's interval poll. Reuses the SAME raw-REQ + gift-wrap-unwrap path
// as fetchEventsRaw/checkMessages (the SDK's subscribe() never delivers EVENTs against the
// Unicity relay — see fetchEventsRaw note), but never closes on EOSE. Auto-reconnects with
// exponential backoff per relay; a fresh `since = now − LOOKBACK` on each (re)connect
// plus a per-process seen-set means a reconnect can never re-deliver or drop a message.
async function watchMessages(args) {
  const identityPath = args.identity;
  const configPath = args.config;
  if (!identityPath || !configPath) fail('Usage: watch --identity <path> --config <path>');

  const identity = readJson(identityPath);
  const config = readJson(configPath);

  const relays = config.group?.relays || ['wss://nostr-relay.testnet.unicity.network'];
  const groupId = config.group?.id;

  const nostr = await loadNostrSdk();
  const sdk = await loadSdk();
  const keyManager = await keyManagerFromIdentity(identity, nostr, sdk);
  const client = new nostr.NostrClient(keyManager); // unwrap only — no SDK subscription
  const myPubkeyHex = keyManager.getPublicKeyHex();
  const ownerPubkeyHex = config.owner_npub ? npubToHex(config.owner_npub, nostr) : null;

  // Bounded per-process dedup (the daemon dedups again by id, so this is just to avoid
  // re-emitting the same stored gift-wrap the relay replays on every fresh REQ).
  const SEEN_CAP = 5000;
  const seen = new Set();
  const remember = (id) => {
    seen.add(id);
    if (seen.size > SEEN_CAP) {
      let drop = seen.size - SEEN_CAP;
      for (const k of seen) { seen.delete(k); if (--drop <= 0) break; }
    }
  };

  const emit = (msg) => { try { process.stdout.write(JSON.stringify(msg) + '\n'); } catch {} };

  let invalidTotal = 0;
  const handleEvent = (ev) => {
    if (!ev || !ev.id || seen.has(ev.id)) return;
    const v = verifyNostrEvent(ev);
    if (!v.ok) {
      invalidTotal++;
      if (invalidTotal <= 20 || invalidTotal % 100 === 0) logInvalidEvents('watch', [v.reason], [ev.id]);
      return;
    }
    if (ev.kind === nostr.GIFT_WRAP) {
      let unwrapped;
      try { unwrapped = client.unwrapPrivateMessage(ev); } catch { emit({ type: 'rejected', id: ev.id, kind: 'dm', reason: 'unwrap_failed' }); return; }
      if (!unwrapped) { emit({ type: 'rejected', id: ev.id, kind: 'dm', reason: 'unwrap_empty' }); return; }
      remember(ev.id);
      if (unwrapped.kind === 15) return; // NIP-17 read receipt, not a chat message
      if (unwrapped.kind !== undefined && unwrapped.kind !== 14) { emit({ type: 'rejected', id: ev.id, kind: 'dm', reason: 'unsupported_kind' }); return; }
      const senderPubkey = unwrapped.pubkey || unwrapped.senderPubkey || '';
      const outer = parseTime(ev.created_at, 'unix_s'); const sent = parseTime(unwrapped.timestamp ?? unwrapped.created_at, 'unix_s');
      if (!outer.ok || !sent.ok) { emit({ type: 'rejected', id: ev.id, kind: 'dm', reason: (outer.ok ? sent : outer).reason, from: senderPubkey, body: unwrapped.content || unwrapped.message || '' }); return; }
      emit({
        id: ev.id, type: 'dm', from: senderPubkey, to: unwrapped.recipientPubkey || '',
        body: unwrapped.content || unwrapped.message || '',
        timestamp: isoOf(sent.ms),
        wrap_created_at: ev.created_at, // OUTER wrap created_at (see checkMessages)
        priority: senderPubkey === ownerPubkeyHex, read: false,
      });
    } else if (ev.kind === 9) {
      if (ev.pubkey === myPubkeyHex) return; // skip our own group messages
      if (groupId && !ev.tags.some((t) => t[0] === 'h' && t[1] === groupId)) return; // other group
      remember(ev.id);
      const gt = parseTime(ev.created_at, 'unix_s');
      if (!gt.ok) { emit({ type: 'rejected', id: ev.id, kind: 'group', reason: gt.reason, from: ev.pubkey || '', body: ev.content || '' }); return; }
      emit({
        id: ev.id, type: 'group', from: ev.pubkey || '',
        body: ev.content || '',
        timestamp: isoOf(gt.ms),
        wrap_created_at: ev.created_at, // plain (non-wrapped) event created_at
        priority: ev.pubkey === ownerPubkeyHex, read: false,
      });
    }
  };

  const connect = (relayUrl) => {
    let backoff = 1000;
    const open = () => {
      let ws;
      let settled = false;
      let hbTimer = null;
      let lastActivity = Date.now();   // any inbound frame (EVENT/EOSE/CLOSED/NOTICE) refreshes this
      let awaitingProbe = false;       // a heartbeat REQ is outstanding with no reply yet
      const nowSec = Math.floor(Date.now() / 1000);
      const filters = [{ kinds: [nostr.GIFT_WRAP], '#p': [myPubkeyHex], since: giftwrapSince(nowSec, nowSec) }];
      if (groupId) filters.push({ kinds: [9], '#h': [groupId], since: Math.max(0, nowSec - 60) });
      const stopHb = () => { if (hbTimer) { clearInterval(hbTimer); hbTimer = null; } };
      const reconnect = (why) => {
        if (settled) return; settled = true;
        stopHb();
        try { ws && ws.close(); } catch {}
        const wait = backoff; backoff = Math.min(backoff * 2, 30000);
        console.error(`[sphere-helper] watch: ${relayUrl} ${why || 'disconnected'} — reconnecting in ${wait}ms`);
        setTimeout(open, wait);
      };
      try { ws = new WebSocket(relayUrl); } catch { reconnect('connect threw'); return; }
      ws.onopen = () => {
        backoff = 1000; // reset backoff on a good connection
        lastActivity = Date.now();
        filters.forEach((f, i) => { try { ws.send(JSON.stringify(['REQ', `w${i}`, f])); } catch {} });
        console.error(`[sphere-helper] watch: subscribed on ${relayUrl}`);
        // KEEPALIVE (L2.2): a half-open TCP socket (NAT/idle timeout, relay restart without FIN)
        // fires no onclose/onerror — the watcher would go silently deaf forever. Every 60s send a
        // cheap probe REQ; a healthy relay answers (EVENT/EOSE) and refreshes lastActivity, a dead
        // one answers nothing → force-close → the reconnect path takes over. (The daemon's 60s poll
        // belt already bounds the delivery gap; this restores sub-second delivery quickly.)
        stopHb();
        hbTimer = setInterval(() => {
          if (settled) return;
          if (awaitingProbe && (Date.now() - lastActivity) > 90000) {
            reconnect('no relay activity within 90s of heartbeat probe'); return;
          }
          try {
            ws.send(JSON.stringify(['REQ', 'whb', { kinds: [nostr.GIFT_WRAP], '#p': [myPubkeyHex], limit: 1 }]));
            awaitingProbe = true;
          } catch { reconnect('heartbeat send failed'); }
        }, 60000);
      };
      ws.onmessage = (e) => {
        lastActivity = Date.now(); awaitingProbe = false; // ANY frame is proof the link is alive
        let a;
        try { a = JSON.parse(typeof e.data === 'string' ? e.data : e.data.toString()); } catch { return; }
        if (!Array.isArray(a)) return;   // hostile non-array frame: ignore (a throw here is uncaught and kills the watcher)
        if (a[0] === 'EVENT' && a[2]) handleEvent(a[2]);
        else if (a[0] === 'CLOSED') {
          // NIP-01 CLOSED for one of OUR sub ids = the relay dropped our subscription. The old
          // code ignored CLOSED, so a relay-side drop caused PERMANENT silent deafness. Treat it
          // as a reconnect trigger.
          const sid = typeof a[1] === 'string' ? a[1] : '';
          if (sid && sid[0] === 'w') reconnect(`relay CLOSED sub ${sid}: ${typeof a[2] === 'string' ? a[2] : ''}`);
        }
        // EOSE is still ignored for delivery — the socket stays open for live events — but it
        // already refreshed lastActivity above, which is exactly what keeps the keepalive honest.
      };
      ws.onerror = () => reconnect('socket error');
      ws.onclose = () => reconnect('socket closed');
    };
    open();
  };

  console.error(`[sphere-helper] watch: streaming ${relays.length} relay(s) for ${myPubkeyHex.slice(0, 12)}…`);
  relays.forEach(connect);
  await new Promise(() => {}); // run until the process is killed
}

// --- One-time invite tickets (kind-30777 signed events) ---
// ticket-sign builds + schnorr-signs the ticket event over the canonical payload;
// ticket-verify recomputes the NIP-01 id, verifies the sig, and REQUIRES that the
// signing pubkey equals the decoded payload.iss (a signature by any other key is
// invalid). No relay interaction — pure local crypto via the same SDK send-dm uses.
async function ticketSign(args) {
  const identityPath = args.identity;
  if (!identityPath) fail("--identity <path> is required");
  // The payload embeds the ticket SECRET — read it from --in-file or stdin, never argv.
  const payloadJson = readSecretInput(args, "in-file");
  if (!payloadJson) fail("Usage: ticket-sign --identity <path> (payload JSON via --in-file or stdin)");
  let payload;
  try { payload = JSON.parse(payloadJson); } catch (e) { fail(`Invalid payload JSON: ${e.message}`); }
  const identity = readJson(identityPath);
  const nostr = await loadNostrSdk();
  const sdk = await loadSdk();
  const keyManager = await keyManagerFromIdentity(identity, nostr, sdk);
  const contentB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const created_at = Math.floor(Date.now() / 1000);
  const ev = nostr.Event.create(keyManager, {
    kind: 30777,
    created_at,
    tags: [["d", String(payload.tid || "")], ["expiration", String(payload.exp || 0)]],
    content: contentB64,
  });
  process.stdout.write(JSON.stringify(ev.toJSON()) + "\n");
}

async function ticketVerify(args) {
  // The event content is base64url(payload) and the payload embeds the ticket SECRET —
  // read the event from --in-file or stdin, never argv.
  const eventJson = readSecretInput(args, "in-file");
  if (!eventJson) fail("Usage: ticket-verify (event JSON via --in-file or stdin)");
  const nostr = await loadNostrSdk();
  let ev;
  try {
    const obj = typeof eventJson === "string" ? JSON.parse(eventJson) : eventJson;
    ev = nostr.Event.fromJSON(obj);
  } catch (e) { output({ valid: false, reason: "bad-json" }); process.exit(1); }
  // Defense-in-depth: only a kind-30777 event is a ticket; reject anything else before we
  // treat its .content as a ticket payload.
  if (Number(ev.kind) !== 30777) { output({ valid: false, reason: "wrong-kind", kind: ev.kind }); process.exit(1); }
  let ok = false;
  try { ok = ev.verify(); } catch { ok = false; }
  if (!ok) { output({ valid: false, reason: "bad-signature" }); process.exit(1); }
  let payload;
  try { payload = JSON.parse(Buffer.from(ev.content, "base64url").toString("utf8")); }
  catch { output({ valid: false, reason: "bad-content" }); process.exit(1); }
  let issHex;
  try { issHex = npubToHex(String(payload.iss || ""), nostr).toLowerCase(); }
  catch { output({ valid: false, reason: "bad-iss" }); process.exit(1); }
  if (!/^[0-9a-f]{64}$/.test(issHex) || ev.pubkey.toLowerCase() !== issHex) {
    output({ valid: false, reason: "iss-mismatch", pubkey: ev.pubkey, issHex }); process.exit(1);
  }
  output({ valid: true, pubkey: ev.pubkey.toLowerCase(), npub: payload.iss, payload });
}

// --- Short v2 tickets (ut2_<secret>) — relay-published kind-30777 authorization ---
//
// v2 splits the v1 self-contained string into (a) a short bearer SECRET the humans paste
// (`ut2_` + 43 alnum chars ≈ 256-bit entropy, 47 chars total) and (b) an issuer-signed
// kind-30777 event PUBLISHED to the relay, addressed by `d` = SHA-256(secret). The event
// content is AES-256-GCM-encrypted under a key HKDF-derived FROM THE SECRET, so the public
// relay learns only the issuer pubkey + the hash — never caps/label/bind (metadata parity
// with v1, where the payload only ever travelled out-of-band / NIP-17-encrypted).
//
// Commitment chain the redeemer verifies: d-tag == SHA-256(secret) (signed under NIP-01),
// GCM auth (only the right secret decrypts; AAD binds kind+d), payload.sh == d, and
// payload.iss == event.pubkey (a copied ciphertext re-signed by another key fails here).
// All secret-bearing input arrives on STDIN (readSecretInput), never argv.

import { createHash, hkdfSync, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';

const TICKET2_KIND = 30777;
const ticket2Hash = (secret) => createHash('sha256').update(secret, 'utf8').digest('hex');
const ticket2Key = (secret) =>
  Buffer.from(hkdfSync('sha256', Buffer.from(secret, 'utf8'), Buffer.from('unicity-ticket-v2', 'utf8'), Buffer.from('content-enc', 'utf8'), 32));
const ticket2Aad = (d) => Buffer.from(`ut2|${TICKET2_KIND}|${d}`, 'utf8');

function ticket2Encrypt(secret, d, payloadJson) {
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', ticket2Key(secret), nonce);
  c.setAAD(ticket2Aad(d));
  const ct = Buffer.concat([c.update(payloadJson, 'utf8'), c.final()]);
  return Buffer.concat([nonce, ct, c.getAuthTag()]).toString('base64url');
}

function ticket2Decrypt(secret, d, contentB64) {
  const buf = Buffer.from(contentB64, 'base64url');
  if (buf.length < 12 + 16) throw new Error('content too short');
  const nonce = buf.subarray(0, 12);
  const tag = buf.subarray(buf.length - 16);
  const ct = buf.subarray(12, buf.length - 16);
  const dec = createDecipheriv('aes-256-gcm', ticket2Key(secret), nonce);
  dec.setAAD(ticket2Aad(d));
  dec.setAuthTag(tag);
  return Buffer.concat([dec.update(ct), dec.final()]).toString('utf8');
}

// ticket2-sign --identity <path>   (stdin: {secret, payload})
// The helper — not the caller — derives d/tid/sh from the secret, so the commitment can
// never drift from what gets signed. Prints the signed event; the SECRET is never echoed.
async function ticket2Sign(args) {
  const identityPath = args.identity;
  if (!identityPath) fail('--identity <path> is required');
  const inJson = readSecretInput(args, 'in-file');
  let secret, payload;
  try { ({ secret, payload } = JSON.parse(inJson)); } catch (e) { fail(`Invalid input JSON: ${e.message}`); }
  if (typeof secret !== 'string' || secret.length < 32) fail('ticket2-sign: missing/short secret');
  if (!payload || typeof payload !== 'object') fail('ticket2-sign: missing payload');
  const d = ticket2Hash(secret);
  payload = { ...payload, v: 2, sh: d, tid: `t${d.slice(0, 12)}` };
  delete payload.secret; // belt-and-braces: the published event must NEVER embed the secret
  const identity = readJson(identityPath);
  const nostr = await loadNostrSdk();
  const sdk = await loadSdk();
  const keyManager = await keyManagerFromIdentity(identity, nostr, sdk);
  const ev = nostr.Event.create(keyManager, {
    kind: TICKET2_KIND,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['d', d], ['expiration', String(payload.exp || 0)]],
    content: ticket2Encrypt(secret, d, JSON.stringify(payload)),
  });
  process.stdout.write(JSON.stringify(ev.toJSON()) + '\n');
}

// ticket2-verify   (stdin: {secret, events:[…]})
// Filters relay candidates down to the ONE event that passes the full chain; any hostile
// clutter under the same d (copied ciphertext re-signed, wrong kind, garbage) is rejected
// with a specific reason. Exit 1 + {valid:false} when nothing passes (fail closed).
async function ticket2Verify(args) {
  const inJson = readSecretInput(args, 'in-file');
  let secret, events;
  try { ({ secret, events } = JSON.parse(inJson)); } catch (e) { output({ valid: false, reason: 'bad-json' }); process.exit(1); }
  if (typeof secret !== 'string' || !Array.isArray(events)) { output({ valid: false, reason: 'bad-input' }); process.exit(1); }
  const d = ticket2Hash(secret);
  const nostr = await loadNostrSdk();
  let reason = events.length === 0 ? 'no-event' : 'no-valid-event';
  for (const obj of events) {
    let ev;
    try { ev = nostr.Event.fromJSON(obj); } catch { reason = 'bad-event-json'; continue; }
    if (Number(ev.kind) !== TICKET2_KIND) { reason = 'wrong-kind'; continue; }
    const tags = Array.isArray(obj.tags) ? obj.tags : [];
    const dt = tags.find((t) => Array.isArray(t) && t[0] === 'd');
    if (!dt || dt[1] !== d) { reason = 'd-mismatch'; continue; }
    let ok = false;
    try { ok = ev.verify(); } catch { ok = false; }
    if (!ok) { reason = 'bad-signature'; continue; }
    let payload;
    try { payload = JSON.parse(ticket2Decrypt(secret, d, ev.content)); } catch { reason = 'decrypt-failed'; continue; }
    if (Number(payload.v) !== 2) { reason = 'bad-version'; continue; }
    if (payload.sh !== d || payload.tid !== `t${d.slice(0, 12)}`) { reason = 'hash-commitment-mismatch'; continue; }
    let issHex;
    try { issHex = npubToHex(String(payload.iss || ''), nostr).toLowerCase(); } catch { reason = 'bad-iss'; continue; }
    if (!/^[0-9a-f]{64}$/.test(issHex) || ev.pubkey.toLowerCase() !== issHex) { reason = 'iss-mismatch'; continue; }
    output({ valid: true, pubkey: ev.pubkey.toLowerCase(), npub: payload.iss, eventId: obj.id || null, payload });
    return;
  }
  output({ valid: false, reason });
  process.exit(1);
}

// relay-publish --relay <url>   (stdin: event JSON) → {published:true,id}
// Waits for the relay's ["OK", id, true] — a ticket whose event never landed must fail the
// ISSUE loudly, not surface as a mystery at redeem time. TICKET_RELAY_STUB=<dir> replaces
// the socket with a file drop for hermetic tests (same JSON in/out contract).
async function relayPublish(args) {
  const evJson = readSecretInput(args, 'in-file');
  let ev;
  try { ev = JSON.parse(evJson); } catch (e) { fail(`relay-publish: invalid event JSON: ${e.message}`); }
  if (!ev || !ev.id) fail('relay-publish: event has no id');
  const stub = process.env.TICKET_RELAY_STUB;
  if (stub) {
    const { writeFileSync, mkdirSync } = await import('node:fs');
    mkdirSync(stub, { recursive: true });
    writeFileSync(`${stub}/${ev.id}.json`, JSON.stringify(ev));
    output({ published: true, id: ev.id, stub: true });
    return;
  }
  const relay = args.relay || 'wss://nostr-relay.testnet.unicity.network';
  const timeoutMs = parseInt(args.timeout || '8000', 10);
  // One publisher for every kind of event (publishEventRaw): OK for the exact id, wrong-id OKs ignored, explicit rejection vs timeout distinguished.
  const pr = await publishEventRaw(relay, ev, { timeoutMs });
  const result = { ok: pr.outcome === 'accepted', reason: pr.outcome === 'accepted' ? '' : `${pr.outcome === 'rejected' ? 'rejected' : 'unconfirmed'}: ${pr.reason} (${pr.relay})` };
  if (!result.ok) fail(`relay-publish REJECTED/FAILED: ${result.reason || 'relay refused the event'}`);
  output({ published: true, id: ev.id, relay });
}

// relay-fetch --relay <url> --dtag <hex>  → {events:[…]}
// The dtag is SHA-256(secret) — public by construction once the event is on the relay, so
// argv is fine here. Reuses fetchEventsRaw (raw NIP-01 REQ; see its note on SDK subscribe).
async function relayFetch(args) {
  const dtag = args.dtag;
  if (!dtag || !/^[0-9a-f]{64}$/i.test(dtag)) fail('relay-fetch: --dtag <64-hex> required');
  const stub = process.env.TICKET_RELAY_STUB;
  if (stub) {
    const { readdirSync } = await import('node:fs');
    const events = [];
    let names = [];
    try { names = readdirSync(stub); } catch {}
    for (const n of names) {
      if (!n.endsWith('.json')) continue;
      try {
        const ev = JSON.parse(readFileSync(`${stub}/${n}`, 'utf-8'));
        const tags = Array.isArray(ev.tags) ? ev.tags : [];
        if (Number(ev.kind) === TICKET2_KIND && tags.some((t) => Array.isArray(t) && t[0] === 'd' && t[1] === dtag.toLowerCase())) events.push(ev);
      } catch {}
    }
    output({ events, stub: true });
    return;
  }
  const relay = args.relay || 'wss://nostr-relay.testnet.unicity.network';
  const diag = { connected: false, eose: false, timedOut: false };
  const events = await fetchEventsRaw(relay, [{ kinds: [TICKET2_KIND], '#d': [dtag.toLowerCase()] }], 6000, diag);
  // reachable = the WebSocket actually opened; eose = the relay gave a complete answer
  // (so 0 events is authoritative "no such event", not "we couldn't reach the relay").
  output({ events, relay, reachable: diag.connected, eose: diag.eose, timedOut: diag.timedOut });
}

// --- Main dispatch ---

// Only run the CLI when executed directly (`node sphere-helper.mjs …`), not when a test
// imports this module for its pure helpers (giftwrapSince, …). realpath both sides so a
// symlinked invocation still matches.
function isMainModule() {
  try {
    return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url));
  } catch { return false; }
}

// Node 20/21 expose the WebSocket global only behind --experimental-websocket (unflagged from Node 22); every relay path here uses it
// (the SDK's `ws` fallback is not installed: it is only an SDK devDependency). Re-run ourselves once with the flag; stdio is inherited.
// The re-run child must never outlive this wrapper: SIGKILL (a supervisor's hard deadline) cannot be forwarded, and an orphaned child would keep
// the caller's stdout/stderr pipes open. So (a) callers that supervise us (runHelperJson) kill the whole process group, and (b) the child
// polls its parent pid and exits as soon as it is re-parented (portable: Linux + macOS, no setsid/prctl).
async function ensureWebSocket() {
  if (process.env.SPHERE_HELPER_WS_REEXEC) {
    const parent = parseInt(process.env.SPHERE_HELPER_WS_PARENT || '', 10);
    if (Number.isInteger(parent) && parent > 1) {
      if (process.ppid !== parent) process.exit(137);
      setInterval(() => { if (process.ppid !== parent) process.exit(137); }, 200).unref();
    }
    return;
  }
  if (typeof globalThis.WebSocket !== 'undefined') return;
  const { spawn } = await import('node:child_process');
  // Pass an --ack-fd pipe through at the same fd number (stdio 'inherit' covers only 0-2).
  const stdio = ['inherit', 'inherit', 'inherit'];
  const ai = process.argv.indexOf('--ack-fd'); const ackFd = ai > 0 ? parseInt(process.argv[ai + 1], 10) : NaN;
  if (Number.isInteger(ackFd) && ackFd >= 3 && ackFd <= 255) { while (stdio.length < ackFd) stdio.push('ignore'); stdio.push(ackFd); }
  const child = spawn(process.execPath, [...process.execArgv, '--experimental-websocket', ...process.argv.slice(1)], { stdio, env: { ...process.env, SPHERE_HELPER_WS_REEXEC: '1', SPHERE_HELPER_WS_PARENT: String(process.pid) } });
  // Forward termination signals so a supervisor stopping us (e.g. a long-running `watch`) never leaves the re-run child orphaned.
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { try { child.kill(sig); } catch {} });
  const code = await new Promise((r) => { child.on('error', () => r(1)); child.on('exit', (c) => r(c ?? 1)); });
  process.exit(code);
}
// The commands above call `await exitFlush()` (exit-flush.mjs) once the verdict is printed: a relay that never completes the WebSocket
// close handshake must not keep this process (and a shell `$(...)` waiting on it) alive; process.exitCode is preserved.

if (isMainModule()) {
await ensureWebSocket();
const args = parseArgs(process.argv.slice(2));
const command = args._.shift();

switch (command) {
  case 'create-identity':
    await createIdentity();
    break;
  case 'resolve-nametag':
    await resolveNametag(args._[0], args);
    break;
  case 'register-nametag':
    await registerNametag(args);
    break;
  case 'npub-to-hex':
    await npubToHexCmd(args);
    break;
  case 'ticket-sign':
    await ticketSign(args);
    break;
  case 'ticket-verify':
    await ticketVerify(args);
    break;
  case 'ticket2-sign':
    await ticket2Sign(args);
    break;
  case 'ticket2-verify':
    await ticket2Verify(args);
    break;
  case 'relay-publish':
    await relayPublish(args);
    await exitFlush();
    break;
  case 'relay-fetch':
    await relayFetch(args);
    break;
  case 'join-group':
    await joinGroup(args);
    break;
  case 'send-dm':
    await sendDm(args);
    await exitFlush();
    break;
  case 'relay-has':
    await relayHas(args);
    await exitFlush();
    break;
  case 'signing-key':
    await signingKey(args);
    break;
  case 'check-messages':
    await checkMessages(args);
    break;
  case 'watch':
    await watchMessages(args);
    break;
  default:
    fail(`Unknown command: ${command || '(none)'}
Usage: sphere-helper.mjs <command> [options]

Commands:
  create-identity                          Generate BIP-39 mnemonic + keypair
  resolve-nametag <nametag> [--relay <url>]   Resolve nametag → npub (via Sphere binding events)
  register-nametag <nametag> --identity <path> [--relay <url>]  Claim a nametag for an identity
  join-group <name> --identity <path>      Join/create NIP-29 group
  send-dm <npub> --body-file <p>|stdin --identity <path>  Send encrypted DM (body via file/stdin)
  ticket-sign --identity <p> --in-file <p>|stdin          Sign a kind-30777 ticket (payload via file/stdin)
  ticket-verify --in-file <p>|stdin                       Verify a ticket event (via file/stdin)
  ticket2-sign --identity <p>  (stdin: {secret,payload})  Sign a v2 short-ticket event (encrypted content)
  ticket2-verify               (stdin: {secret,events})   Verify v2 relay candidates → payload
  relay-publish --relay <url>  (stdin: event JSON)        Publish an event, wait for relay OK
  relay-fetch --relay <url> --dtag <hex>                  Fetch kind-30777 events by #d
  check-messages --identity <p> --config <p>  Poll for new messages (one-shot)
  watch --identity <p> --config <p>        Stream new messages as NDJSON (live, reconnecting)
  npub-to-hex <npub>                       Decode an npub to its 32-byte pubkey hex`);
}
}
