// a2a-thread-runtime.mjs — wires the thread service to a real project: identity, signing key, registry adapter, config, stores.
// Zero npm deps (node: builtins + relative). The signing key comes from `sphere-helper signing-key` over a pipe and is never logged.
//
//   const rt = await openThreadRuntime({ project, hooksDir, helper, log, requireSigning, signing });   // signing:false = read-only use, no key fetched
//   -> { svc, store, inbox, selfHex, privHex|null, cfg, enabled, close() }
//
// Also exports sendOutboxRecord(): the relay-acknowledged send step shared by `a2a-send` and `a2a-thread resend`
// (the CLIs have no worker; a running worker pump only picks outbox state 'pending', so we claim records as 'sending').

import * as guardMod from './a2a-outbound-guard.mjs';
import { outboundGuardCheck, guardOutboxRecord, isGuardedOutbox, GUARD_HELD_REASON, GUARD_UNAVAILABLE_REASON } from './a2a-outbound-guard.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Inbox, inboxRootFor, bootId } from './a2a-inbox.mjs';
import { ThreadStore } from './a2a-thread-store.mjs';
import { pubkeyXOnly } from './a2a-thread-crypto.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');

export const THREAD_DEFAULTS = Object.freeze({ enabled: false, gapTimeoutSec: 120, catchUpSec: 3600, receiptWaitSec: 90, contextMessages: 8 });
const HEX64 = /^[0-9a-f]{64}$/;

export function defaultHelper() { return process.env.A2A_THREAD_SIGNING_HELPER || process.env.TEAM_SPHERE_HELPER || join(__dirname, 'sphere-helper.mjs'); }

// <project>/.claude/agent/a2a-wake.json -> `thread` merged over the defaults. Reads the raw file (the worker config validator
// demands harness/workspace, which the thread layer must not depend on). Never throws.
export function readThreadConfig(project) {
  let t = {};
  try { const c = JSON.parse(readFileSync(join(project, '.claude', 'agent', 'a2a-wake.json'), 'utf-8')); if (c && typeof c.thread === 'object' && c.thread && !Array.isArray(c.thread)) t = c.thread; } catch {}
  const cfg = { ...THREAD_DEFAULTS };
  for (const k of Object.keys(THREAD_DEFAULTS)) if (t[k] !== undefined) cfg[k] = t[k];
  for (const k of Object.keys(t)) if (!(k in cfg)) cfg[k] = t[k];
  cfg.enabled = t.enabled === true;
  return cfg;
}

// A plain (non-thread) outbound message is refused once threads are enabled: every message must reference what it answers.
// `--legacy` is the explicit, deliberate escape (e.g. a peer known not to speak threads, or a first-contact handshake).
export function plainSendPolicy(project, opt) {
  const cfg = readThreadConfig(project);
  if (!cfg.enabled || opt.legacy !== undefined || opt['new-thread'] || opt.thread !== undefined) return { ok: true, legacy: opt.legacy !== undefined };
  return { ok: false, error: 'threads are enabled on this agent, so every message must belong to a thread and reference what it answers: continue one with --thread <tid> --reply-to <mid> (find it with a2a-thread.sh list --with <peer>) or start one with --new-thread --topic "<phrase>" --to <peer>. A plain message is only allowed with --legacy (a peer that cannot speak threads, or a first-contact handshake); see skill a2a-thread.' };
}

export function readSelfHex(project) {
  const idf = join(project, '.claude', 'agent', 'identity.json');
  let pk = '';
  try { pk = String(JSON.parse(readFileSync(idf, 'utf-8')).public_key || '').toLowerCase(); } catch (e) { throw new Error(`cannot read identity ${idf}: ${e.message}`); }
  if (pk.length === 66 && (pk.startsWith('02') || pk.startsWith('03'))) pk = pk.slice(2);
  if (!HEX64.test(pk)) throw new Error(`identity ${idf} has no usable public_key`);
  return pk;
}

function fetchSigningKey(helper, identityFile, selfHex) {
  try {
    const out = execFileSync('node', [helper, 'signing-key', '--identity', identityFile], {
      encoding: 'utf-8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, NODE_PATH: join(REPO, 'node_modules') + ':' + (process.env.NODE_PATH || '') },
    });
    const j = JSON.parse(out);
    const priv = String(j.private_key_hex || '').toLowerCase(); const pub = String(j.public_key_x || '').toLowerCase();
    if (!HEX64.test(priv) || !HEX64.test(pub)) return { priv: null, error: 'signing-key returned a malformed key' };
    if (pub !== selfHex || pubkeyXOnly(priv) !== selfHex) return { priv: null, error: 'signing key does not match the identity public key' };
    return { priv, error: null };
  } catch (e) { return { priv: null, error: `signing-key unavailable (${String(e.message).split('\n')[0].slice(0, 120)})` }; }
}

// Registry adapter over agent-registry.sh. Sync (the service calls it inline), never throws. ONE `list authorized` call per TTL
// builds a snapshot (key -> capabilities); status(pk) is answered from it, so any number of lookups (an unknown or hostile
// author included) cost zero registry calls between refreshes. Revocation/authorization is picked up within `ttlMs`.
export function makeRegistry({ project, hooksDir, now = () => Date.now(), ttlMs = 10000, staleMaxMs = 600000, retryMs = 2000, staleOnError = true, callTimeoutMs = 3000, log = () => {} }) {
  const script = join(hooksDir, 'agent-registry.sh');
  // `list` carries each entry's peer-chosen intro/note (up to ~8 KB each): the default 1 MiB maxBuffer overflowed at ~150 entries.
  const run = (args) => execFileSync('bash', [script, ...args], { encoding: 'utf-8', timeout: callTimeoutMs, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, CLAUDE_PROJECT_DIR: project } });
  let good = null;              // last good snapshot: { t, m }
  let nextTry = 0;              // earliest time of the next refresh attempt
  let failures = 0; let streak = 0; let lastOk = true;   // lastOk: did the most recent refresh attempt succeed
  const load = () => {
    const t = now();
    // EVERY access checks the age of the last GOOD refresh (staleMaxMs), also during the retry backoff: an expired snapshot is never served.
    if (good && t < nextTry) return (!lastOk && (!staleOnError || t - good.t > staleMaxMs)) ? EMPTY : good.m;
    if (!good && t < nextTry) return EMPTY;      // never-good: still fail closed, but do not hammer the script
    const started = Date.now();
    try {
      const arr = JSON.parse(run(['list', 'authorized']));
      if (!Array.isArray(arr)) throw new Error('not an array');
      const m = new Map();
      for (const e of arr) {
        const k = String(e?.pubkey || '').toLowerCase();
        if (k && e.status === 'authorized') m.set(k, Array.isArray(e.capabilities) ? e.capabilities.map(String) : []);
      }
      good = { t, m }; nextTry = t + ttlMs; streak = 0; lastOk = true;
      return m;
    } catch (e) {
      failures++; lastOk = false;
      // The call is synchronous: it blocks the event loop for its whole duration. Schedule the next attempt from the time AFTER the
      // failed call, with an idle gap of at least 4x that duration (capped at the TTL), so a slow failing registry cannot hog the loop.
      const dur = Math.max(0, Date.now() - started);
      nextTry = now() + Math.max(retryMs, Math.min(4 * dur, Math.max(ttlMs, retryMs)));
      if (!staleOnError) good = null;    // strict mode (send-time check): a failed read never serves an older answer
      if (streak++ === 0) { try { log(`thread registry refresh failed (${String(e?.code || e?.message || 'error').split('\n')[0].slice(0, 60)}); ${good ? `serving the last good snapshot (${good.m.size} entries) for up to ${Math.round(staleMaxMs / 1000)}s` : 'no good snapshot yet: nobody is authorized for threads'}`); } catch { /* logging must not matter */ } }
      if (staleOnError && good && t - good.t <= staleMaxMs) return good.m;
      return EMPTY;       // fail closed: never good, or the stale snapshot is too old to trust
    }
  };
  return {
    status(pk) {
      const caps = load().get(String(pk || '').toLowerCase());
      return caps ? { authorized: true, caps } : { authorized: false, caps: [], ...(lastOk ? {} : { unavailable: true }) };
    },
    authorizedKeys() { return load(); },
    health() { return { registryRefreshFailures: failures, registrySnapshotAgeMs: good ? Math.max(0, now() - good.t) : null }; },
  };
}
const EMPTY = Object.freeze(new Map());

// Stores only (no service, no signing key): what the read-mostly CLI commands and resend need.
export function openStores(project) {
  const a2aRoot = inboxRootFor(resolve(project));
  const inbox = new Inbox(a2aRoot);
  return { a2aRoot, inbox, store: new ThreadStore(a2aRoot) };
}

// Ledger state of a thread message: the delivery truth (design §5) is the inbox record reached via alias `env|author|mid`.
export function ledgerStateOf(inbox, author, mid) {
  try {
    const f = join(inbox.dirs.aliases, `${createHash('sha256').update(`env|${author}|${mid}`).digest('hex')}.json`);
    const id = JSON.parse(readFileSync(f, 'utf-8')).id;
    return inbox.get(id)?.state || null;
  } catch { return null; }
}

export async function openThreadRuntime({ project, hooksDir, helper, log = () => {}, requireSigning = false, signing = true } = {}) {
  project = resolve(project || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  hooksDir = hooksDir || join(project, '.claude', 'hooks');
  helper = helper || defaultHelper();
  const selfHex = readSelfHex(project);
  const identityFile = join(project, '.claude', 'agent', 'identity.json');
  let privHex = null;
  if (requireSigning || (signing && existsSync(helper))) {
    const k = fetchSigningKey(helper, identityFile, selfHex);
    privHex = k.priv;
    if (!privHex) { if (requireSigning) throw new Error(k.error); log(`thread runtime: ${k.error} — signing disabled`); }
  }
  const cfg = readThreadConfig(project);
  const a2aRoot = inboxRootFor(project);
  const inbox = new Inbox(a2aRoot);
  const store = new ThreadStore(a2aRoot);
  const registry = makeRegistry({ project, hooksDir, log });
  let ThreadService;
  try { ({ ThreadService } = await import('./a2a-thread-service.mjs')); }
  catch (e) { throw new Error(`thread service unavailable: ${e.message}`); }
  const outboundGuard = ({ to, text }) => outboundGuardCheck({ project, hooksDir, to, text });   // sync: the serve path is synchronous
  const svc = new ThreadService({ a2aRoot, inbox, store, selfHex, privHex, cfg, registry, now: () => Date.now(), log, outboundGuard, guardEnabled: () => (guardMod.guardEnabled ?? (() => true))(project, hooksDir) });
  return { svc, store, inbox, selfHex, privHex, cfg, enabled: cfg.enabled === true, project, registry, close() { privHex = null; } };
}

// ------------------------------------------------------------------------------------------------ sending
export const outboxIdFor = (mid, to) => createHash('sha256').update(`${mid}|${to}`).digest('hex').slice(0, 32);

export function relaysFor(project) {
  let conf = {}; try { conf = JSON.parse(readFileSync(join(project, '.claude', 'agent', 'config.json'), 'utf-8')); } catch {}
  return conf.group?.relays?.length ? conf.group.relays : ['wss://nostr-relay.testnet.unicity.network'];
}

// One relay-acknowledged send of `body` to `to`, trying each relay in turn. -> {ok, eventId} | {ok:false, error}
export function relaySend({ helper, identityFile, relays, to, body, timeoutMs = 60000, onHeartbeat = null }) {
  return new Promise((res) => {
    const tryRelay = (i, lastErr) => {
      if (i >= relays.length) return res({ ok: false, error: lastErr || 'no_relay_confirmed' });
      if (onHeartbeat) { try { onHeartbeat(); } catch { /* a heartbeat failure must never abort a send */ } }   // keep our claim fresh between slow relay attempts
      let child; let out = ''; let done = false;
      const next = (err) => { if (done) return; done = true; clearTimeout(timer); tryRelay(i + 1, err); };
      try {
        child = spawn('node', [helper, 'send-dm', to, '--identity', identityFile, '--relay', relays[i], '--require-relay-ack'], {
          env: { ...process.env, NODE_PATH: join(REPO, 'node_modules') + ':' + (process.env.NODE_PATH || '') }, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) { return res({ ok: false, error: `spawn: ${e.message}`.slice(0, 200) }); }
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, timeoutMs);
      let errTail = '';
      child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { errTail = (errTail + d).slice(-400); });
      child.stdin.on('error', () => {}); child.stdin.end(body);
      child.on('error', (e) => next(`spawn: ${e.message}`.slice(0, 200)));
      child.on('close', (code) => {
        let j = null; try { j = JSON.parse(out); } catch {}
        if (code === 0 && j?.status === 'sent' && j.relay_confirmed === true) { if (done) return; done = true; clearTimeout(timer); return res({ ok: true, eventId: j.event_id }); }
        next(`relay ${relays[i]}: ${(j && j.status) || errTail.trim().split('\n').pop() || 'failed'}`.slice(0, 200));
      });
    };
    tryRelay(0, null);
  });
}

// ---- ONE atomic outbox claim protocol, shared by the worker pump and the CLI ----
// pending (or a re-armable state the caller names) -> 'sending' {sendingAt, claimToken}, decided inside the per-record lock of
// Inbox.outboxUpdate, then re-read to prove OUR token is the one on disk. A 'sending' claim older than CLAIM_STALE_MS belongs to a
// crashed sender and is reclaimable by either side. Records held because the recipient lost authorization are re-armable only when
// the caller explicitly lists 'held' (an operator resend, which re-checks authorization first); an outbound-SIF hold never is.
export const CLAIM_STALE_MS = 120000;
export const CLAIM_HARD_MS = 3600000;   // a live same-host sender that has not heartbeat for an hour is considered hung
const pidAliveRt = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

// Age alone does not prove a crash: a LIVE same-host sender (its pid is recorded) keeps its claim until it has been silent for an hour (CLAIM_HARD_MS); a dead pid, another host, or a claim that carries no identity (older build) expires after CLAIM_STALE_MS.
function outboxStale(x, t) {
  if (x.state !== 'sending') return false;
  const age = t - (x.sendingAt || 0);
  // another boot id: the pid is meaningless there, so the claim is judged by age alone (CLAIM_STALE_MS), never instantly and never kept alive by a reused pid
  const liveHolder = x.claimHost === hostname() && !(x.claimBoot && bootId() && x.claimBoot !== bootId()) && Number.isInteger(x.claimPid) && pidAliveRt(x.claimPid);
  return (age > CLAIM_STALE_MS && (!liveHolder || age > CLAIM_HARD_MS));
}
// The claimability rule of the pump, scheduler and guard deferral: a pending record that is due, or a stale `sending` claim. claimOutbox shares
// the staleness half (outboxStale) and, with { requireDue: true }, the due half; without it a pending record is claimed regardless of
// nextAttemptAt (callers that must send immediately, e.g. the CLI's own thread sends / resend).
export function outboxClaimable(x, now = Date.now()) {
  return (x.state === 'pending' && (x.nextAttemptAt || 0) <= now) || outboxStale(x, now);
}
// When a record becomes claimable (ms epoch): pending -> nextAttemptAt; sending -> sendingAt + STALE (or HARD for a live holder; 0 = already, dead boot).
export function outboxDueAt(x) {
  if (x.state !== 'sending') return x.nextAttemptAt || 0;
  // A claim from ANOTHER boot id is stale only after CLAIM_STALE_MS like any other claim (a boot id is never proof of death), and its pid proves nothing.
  const live = x.claimHost === hostname() && !(x.claimBoot && bootId() && x.claimBoot !== bootId()) && Number.isInteger(x.claimPid) && pidAliveRt(x.claimPid);
  return (x.sendingAt || 0) + (live ? CLAIM_HARD_MS : CLAIM_STALE_MS) + 1;
}

export function claimOutbox(inbox, id, { states = ['pending'], now = () => Date.now(), requireDue = false } = {}) {
  const token = randomBytes(8).toString('hex'); let claimed = false;
  try {
    inbox.outboxUpdate(id, (x) => {
      const t = now();
      const stale = outboxStale(x, t);
      const heldOk = x.state === 'held' && (x.lastError === 'recipient_not_authorized' || x.lastError === 'registry_unavailable' || x.lastError === GUARD_UNAVAILABLE_REASON) && states.includes('held');
      if (requireDue && x.state === 'pending' && (x.nextAttemptAt || 0) > t && !stale) return x;   // postponed meanwhile (e.g. guard deferral while we awaited the verdict)
      if ((states.includes(x.state) && x.state !== 'held') || heldOk || stale) { x.state = 'sending'; x.sendingAt = t; x.claimToken = token; x.claimPid = process.pid; x.claimHost = hostname(); x.claimBoot = bootId(); if (heldOk) delete x.guardDeferrals; claimed = true; }
      return x;
    });
  } catch { return null; }
  if (!claimed) return null;
  let cur = null; try { cur = inbox.outboxGet(id); } catch { cur = null; }   // direct single-record read: O(1), never a scan of the whole history
  return cur && cur.claimToken === token ? cur : null;
}

// Refresh OUR claim (sendingAt) while a multi-relay send is in flight. Only touches a record we still own: false = the claim is lost.
export function touchClaim(inbox, id, token, now = () => Date.now()) {
  let ok = false;
  try { inbox.outboxUpdate(id, (x) => { if (x.state === 'sending' && x.claimToken === token) { x.sendingAt = now(); ok = true; } return x; }); } catch { return false; }
  return ok;
}
// Finalise a claimed record. Conditional on OUR token: a sender whose claim expired and was taken over never overwrites the new
// owner's outcome (e.g. flips a delivered 'sent' back to 'pending'). -> true when applied.
export function finalizeOutbox(inbox, id, token, mutate) {
  let applied = false;
  try { inbox.outboxUpdate(id, (x) => { if (x.state !== 'sending' || x.claimToken !== token) return x; applied = true; return mutate(x) || x; }); } catch { return false; }
  return applied;
}

// ---- send-time authorization (design: a revoked/never-authorized peer must not receive queued thread bytes) ----
const THREAD_OUT_KINDS = new Set(['thread-msg', 'thread-ctl', 'reply_cc']);
export function isThreadOutbox(o) {
  if (THREAD_OUT_KINDS.has(o.kind)) return true;
  if (o.kind === 'reply') { try { const e = JSON.parse(o.body); return !!e && typeof e.thread === 'object' && e.thread !== null; } catch { return false; } }
  return false;   // legacy kinds (plain reply / receipt) are unaffected
}
// The registry is read UNCACHED here: a revocation must take effect on the very next send, not after a cache TTL.
export function makeCanSendTo({ project, hooksDir, svc = null }) {
  // fail CLOSED on a read failure (no stale serving on the send path); retryMs 0: no backoff window, so the very next check re-reads.
  const reg = makeRegistry({ project, hooksDir, ttlMs: 0, staleOnError: false, retryMs: 0 });
  // check(hex) -> {ok, reason}: reason is 'registry_unavailable' (could not read the registry: retry later) vs 'recipient_not_authorized'.
  const check = (hex) => {
    const st = reg.status(hex);
    if (!(st.authorized && st.caps.includes('chat'))) return { ok: false, reason: st.unavailable ? 'registry_unavailable' : 'recipient_not_authorized' };
    try { if (svc && typeof svc.canSendTo === 'function' && svc.canSendTo(hex) === false) return { ok: false, reason: 'recipient_not_authorized' }; } catch { return { ok: false, reason: 'recipient_not_authorized' }; }
    return { ok: true, reason: null };
  };
  const can = (hex) => check(hex).ok;
  can.check = check;
  return can;
}
// 'held' = the recipient lost authorization: counts as done for retention/heal, re-armable by an explicit CLI resend. A store that predates
// the state falls back to a non-final 'failed'.
function markHeld(store, tid, mid, to, opts) {
  try { store.markRecipient(tid, mid, to, 'held', {}, opts); } catch (e) { if (e && e.code === 'bad_arg' && /bad recipient state/.test(e.message)) store.markRecipient(tid, mid, to, 'failed', {}, opts); }
}
// Outbox hold + manifest `held` as ONE unit under the manifest lock `mf-<mid>` (then the outbox record lock inside applyHold): the SAME order
// `release --reviewed` uses, so a release can never complete between the two steps (outbox pending + manifest held). Test seam: opts.betweenSteps.
// Not re-entrant: callers must not already hold `mf-<mid>`. -> true when the outbox hold was applied.
function holdWithManifest({ inbox, store, o, reason, permanent, log = () => {}, res = null }) {
  let ev = null; try { ev = JSON.parse(o.body); } catch {}
  const threaded = !!(ev?.thread?.tid && HEX64.test(ev.id || '') && store);
  const run = (locked) => {
    const ok = applyHold(inbox, o, reason, permanent, res);
    if (ok && threaded) { if (holdTestSeam.betweenSteps) holdTestSeam.betweenSteps(o); try { markHeld(store, ev.thread.tid, ev.id, o.to, { locked }); } catch {} }
    return ok;
  };
  if (!threaded) return run(false);
  try { return inbox.withLock(`mf-${ev.id}`, () => run(true), holdTestSeam.lockTimeoutMs ? { timeoutMs: holdTestSeam.lockTimeoutMs } : undefined); }
  catch (e) { if (res) res.lockTimeout = true; log(`outbox ${String(o.id).slice(0, 10)}: hold not applied (manifest lock timeout: ${String(e.message).slice(0, 80)})`); return false; }
}
export const holdTestSeam = { betweenSteps: null, lockTimeoutMs: 0 };
export const HOLD_LOCK_TIMEOUT = 'hold_lock_timeout';
export const HOLD_RETRY_MS = 5000;
// A hold that could not be APPLIED (manifest lock timeout) is not a durable hold. Put the record back to `pending` with a short nextAttemptAt so it is
// retried (and re-screened) soon, fenced on our claim token (a record we claimed: sending -> pending; an unclaimed pending record: just postponed). A
// record that changed meanwhile (held/sent/another owner) is left alone. holdRetries counts the retries. -> true when re-armed.
export function rearmAfterHoldTimeout(inbox, o, now = () => Date.now()) {
  let ok = false;
  try {
    inbox.outboxUpdate(o.id, (x) => {
      const mine = x.state === 'sending' && !!o.claimToken && x.claimToken === o.claimToken;
      // Re-checked INSIDE the record lock: the claim must be exactly the one we looked at (same sendingAt). A heartbeat of the owner while we waited
      // for the manifest lock (touchClaim refreshes sendingAt under the same token) means the claim is LIVE again: never flipped to pending.
      if (mine && x.sendingAt !== o.sendingAt) return x;
      if (!(mine || (x.state === 'pending' && !o.claimToken))) return x;
      x.state = 'pending'; x.nextAttemptAt = now() + HOLD_RETRY_MS; x.holdRetries = (x.holdRetries || 0) + 1; delete x.sendingAt; delete x.claimToken; delete x.claimPid; delete x.claimHost; delete x.claimBoot; ok = true; return x;
    });
  } catch { return false; }
  return ok;
}
// Hold (never send, never end) a thread outbox record whose recipient is no longer an authorized `chat` peer.
const REARMABLE_HOLDS = new Set(['recipient_not_authorized', 'registry_unavailable', GUARD_UNAVAILABLE_REASON]);
// Compare-and-set for a hold: applied only to a record we may still hold -- `pending`, claimed by the caller's own token, or already
// held for a re-armable reason. Never over a permanent content_guard_quarantine (or sent/failed/another sender's claim). -> true when applied.
function applyHold(inbox, o, reason, permanent, res = null) {
  let applied = false;
  try {
    inbox.outboxUpdate(o.id, (x) => {
      const ok = x.state === 'pending' || (x.state === 'sending' && !!o.claimToken && x.claimToken === o.claimToken) || (x.state === 'held' && REARMABLE_HOLDS.has(x.lastError) && (permanent || REARMABLE_HOLDS.has(reason)));
      if (!ok) return x;
      x.state = 'held'; x.lastError = reason; x.holdGen = (x.holdGen || 0) + 1; delete x.sendingAt; delete x.claimToken; applied = true; return x;
    });
  } catch (e) { if (res && /lock timeout/.test(String(e && e.message))) res.lockTimeout = true; return false; }   // an outbox-record lock timeout is NOT a durable hold: callers treat it as hold_lock_timeout
  return applied;
}
// Hold (never send, never end) a thread outbox record whose recipient is no longer an authorized `chat` peer.
export function holdUnauthorized({ inbox, store, o, log = () => {}, reason = 'recipient_not_authorized', res = null }) {
  if (!holdWithManifest({ inbox, store, o, reason, permanent: false, log, res })) { log(`outbox ${String(o.id).slice(0, 10)}: authorization hold not applied (record no longer pending/ours)`); return false; }
  log(`outbox ${String(o.id).slice(0, 10)} HELD: ${reason === 'registry_unavailable' ? 'the authorized-agents registry could not be read' : `recipient ${String(o.to).slice(0, 8)}… is not an authorized peer with "chat"`} — not sent`);
  return true;
}
// Hold (never send, never re-armable by a resend) a text-carrying record the outbound content guard blocked. Body is never logged.
export function holdContentGuard({ inbox, store, o, log = () => {}, why = '', res = null }) {
  if (!holdWithManifest({ inbox, store, o, reason: GUARD_HELD_REASON, permanent: true, log, res })) { log(`outbox ${String(o.id).slice(0, 10)}: content-guard hold not applied (record no longer pending/ours)`); return false; }
  log(`outbox ${String(o.id).slice(0, 10)} HELD by the outbound content guard (${why || GUARD_HELD_REASON}) — not sent`);
  return true;
}

// Hold a text-carrying record because the guard could not ANSWER (deadline expiry / spawn failure / open circuit breaker) while sif is
// required. Unlike content_guard_quarantine this is re-armable: a later `resend` (or claimOutbox with 'held') re-screens it. The store's
// manifest stays `pending` (not `held`) so `resend` finds the pair. Body is never logged.
export function holdGuardUnavailable({ inbox, o, log = () => {}, why = '', res = null }) {
  if (!applyHold(inbox, o, GUARD_UNAVAILABLE_REASON, false, res)) { log(`outbox ${String(o.id).slice(0, 10)}: guard-unavailable hold not applied (record no longer pending/ours)`); return false; }
  log(`outbox ${String(o.id).slice(0, 10)} HELD: the outbound content guard is unavailable (${why || GUARD_UNAVAILABLE_REASON}) and sif is required — not sent; a later resend re-screens it`);
  return true;
}

function holdTimeoutResult(inbox, o, to, log) {
  const rearmed = rearmAfterHoldTimeout(inbox, o);
  log(`outbox ${String(o.id).slice(0, 10)}: hold not applied (manifest lock timeout) — ${rearmed ? `re-armed pending, retry in ${HOLD_RETRY_MS / 1000}s` : 'record changed meanwhile'}`);
  return { to, relayAccepted: false, held: false, error: HOLD_LOCK_TIMEOUT, retry: true, retryAfterMs: HOLD_RETRY_MS };
}
// Send one claimed outbox record and record the outcome (outbox state, outbound ledger, thread manifest). -> {to, relayAccepted, relayEventId?, error?}
export async function sendOutboxRecord({ inbox, store, o, helper, identityFile, relays, send = relaySend, canSendTo = null, guard = null, log = () => {} }) {
  const to = o.to; const tid = o.convId; const mid = o.msgId;
  if (canSendTo && isThreadOutbox(o)) {
    const c = typeof canSendTo.check === 'function' ? canSendTo.check(to) : { ok: !!canSendTo(to), reason: 'recipient_not_authorized' };
    if (!c.ok) { const res = {}; if (!holdUnauthorized({ inbox, store, o, log, reason: c.reason, res }) && res.lockTimeout) return holdTimeoutResult(inbox, o, to, log); return { to, relayAccepted: false, held: true, error: c.reason }; }
  }
  if (guard && isGuardedOutbox(o)) {   // outbound content guard: the same screen the worker applies to replies
    const v = guard(o);
    if (!v.allow && (v.unavailable || v.reason === GUARD_UNAVAILABLE_REASON)) { const res = {}; if (!holdGuardUnavailable({ inbox, o, log, why: v.reason, res }) && res.lockTimeout) return holdTimeoutResult(inbox, o, to, log); return { to, relayAccepted: false, held: true, error: GUARD_UNAVAILABLE_REASON }; }
    if (!v.allow) { const res = {}; if (!holdContentGuard({ inbox, store, o, log, why: v.reason, res }) && res.lockTimeout) return holdTimeoutResult(inbox, o, to, log); return { to, relayAccepted: false, held: true, error: GUARD_HELD_REASON }; }
  }
  let text = ''; try { text = String(JSON.parse(o.body).text ?? ''); } catch {}
  inbox.outboundStage(o.id, 'publish_attempted', { to, convId: tid }, { to, convId: tid, sent: text.slice(0, 4000) });
  const token = o.claimToken;
  const r = await send({ helper, identityFile, relays, to, body: o.body, onHeartbeat: () => touchClaim(inbox, o.id, token) });
  if (r.ok) {
    const own = finalizeOutbox(inbox, o.id, token, (x) => { x.state = 'sent'; x.sentAt = new Date().toISOString(); x.relayEventId = r.eventId; x.attempts = (x.attempts || 0) + 1; delete x.sendingAt; delete x.claimToken; delete x.guardDeferrals; if (x.lastError === GUARD_UNAVAILABLE_REASON) delete x.lastError; return x; });
    inbox.outboundStage(o.id, 'relay_accepted', { relayEventId: r.eventId });
    try { store.markRecipient(tid, mid, to, 'relay_accepted'); } catch {}   // the relay really accepted it, whoever owns the record now
    return { to, relayAccepted: true, relayEventId: r.eventId, ...(own ? {} : { lostClaim: true }) };
  }
  const own = finalizeOutbox(inbox, o.id, token, (x) => { x.state = 'pending'; x.attempts = (x.attempts || 0) + 1; x.lastError = r.error; delete x.guardDeferrals; delete x.sendingAt; delete x.claimToken; return x; });
  if (!own) return { to, relayAccepted: false, error: r.error, lostClaim: true };   // another sender owns the record now: it records the outcome
  inbox.outboundStage(o.id, 'publish_failed', { reason: r.error });
  try { store.markRecipient(tid, mid, to, 'pending'); } catch {}
  return { to, relayAccepted: false, error: r.error };
}

// ------------------------------------------------------------------------------------------------ recipients
const B32 = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l';
function npubToHex(npub) {   // bech32 (BIP-173) decode of a 32-byte payload, zero-dep; checksum verified
  const s = String(npub).toLowerCase(); const pos = s.lastIndexOf('1');
  if (pos < 1 || s.slice(0, pos) !== 'npub' || s.length - pos - 1 < 6) return null;
  const data = []; for (const c of s.slice(pos + 1)) { const v = B32.indexOf(c); if (v < 0) return null; data.push(v); }
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1; const expand = [...[...'npub'].map((c) => c.charCodeAt(0) >> 5), 0, ...[...'npub'].map((c) => c.charCodeAt(0) & 31)];
  for (const v of [...expand, ...data]) { const b = chk >>> 25; chk = ((chk & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= gen[i]; }
  if (chk !== 1) return null;
  let acc = 0; let bits = 0; const out = [];
  for (const v of data.slice(0, -6)) { acc = (acc << 5) | v; bits += 5; if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); acc &= (1 << bits) - 1; } }
  if (out.length !== 32) return null;
  return Buffer.from(out).toString('hex');
}
export { npubToHex };

// hex | npub | registry name -> x-only hex (or null). Same registry lookup a2a-send uses for names.
export function resolvePeer(project, hooksDir, q) {
  q = String(q || '').trim(); if (!q) return null;
  let h = null;
  if (/^[0-9a-fA-F]{64}$/.test(q)) h = q.toLowerCase();
  else if (/^(02|03)[0-9a-fA-F]{64}$/.test(q)) h = q.slice(2).toLowerCase();
  else if (q.startsWith('npub1')) h = npubToHex(q);
  else {
    try { h = String(JSON.parse(execFileSync('bash', [join(hooksDir, 'agent-registry.sh'), 'get', q], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, CLAUDE_PROJECT_DIR: project } })).pubkey || '').toLowerCase(); } catch { h = null; }
    if (h && h.length === 66) h = h.slice(2);
  }
  return h && HEX64.test(h) ? h : null;
}

// ------------------------------------------------------------------------------------------------ thread send (a2a-send --new-thread / --thread)
// opt: parsed flags. readText: () => string. Returns { code, out } (out is the stdout JSON object, or {error}).
export async function runThreadSend({ project, opt, readText, hooksDir, helper, log = () => {}, rtOpen = openThreadRuntime }) {
  hooksDir = hooksDir || join(project, '.claude', 'hooks');
  const refuse = (m) => ({ code: 2, out: { error: m } });
  const isNew = opt['new-thread'] === true;
  if (isNew && opt.thread !== undefined) return refuse('--new-thread and --thread are mutually exclusive');
  const list = (v) => (v === undefined ? [] : String(v).split(',').map((x) => x.trim()).filter(Boolean));
  const toQ = list(opt.to); const ccQ = list(opt.cc);
  if (isNew) {
    if (!opt.topic || !String(opt.topic).trim()) return refuse('--new-thread requires --topic');
    if (!toQ.length) return refuse('--new-thread requires --to a,b (at least one recipient)');
  } else {
    if (!/^[0-9a-f]{64}$/.test(String(opt.thread || '')) && !/^[0-9a-f]{4,63}$/.test(String(opt.thread || ''))) return refuse('--thread needs a thread id (hex, unique prefix allowed)');
  }
  const tcfg = readThreadConfig(project);
  if (!tcfg.enabled) return refuse(`threads are disabled: set "thread": {"enabled": true} in ${join(project, '.claude', 'agent', 'a2a-wake.json')} (see docs/a2a-threads.md)`);
  let rt;
  try { rt = await rtOpen({ project, hooksDir, helper, log, requireSigning: true }); } catch (e) { return refuse(`thread runtime unavailable: ${e.message}`); }
  try {
    const to = []; const cc = [];
    for (const [qs, dst] of [[toQ, to], [ccQ, cc]]) for (const q of qs) {
      const h = resolvePeer(project, hooksDir, q);
      if (!h) return refuse(`cannot resolve "${q}" (hex, npub or authorized-agents registry name)`);
      if (h === rt.selfHex) continue;
      if (!dst.includes(h)) dst.push(h);
    }
    for (const h of cc.slice()) if (to.includes(h)) cc.splice(cc.indexOf(h), 1);
    let tid = null; let re;
    if (!isNew) {
      const prefix = String(opt.thread);
      const m = rt.store.listThreads().filter((t) => t.startsWith(prefix));
      if (m.length === 0) return { code: 3, out: { error: `no such thread: ${prefix}` } };
      if (m.length > 1) return refuse(`thread prefix ${prefix} is ambiguous`);
      tid = m[0];
      if (opt['reply-to'] !== undefined) {
        const p = String(opt['reply-to']);
        const hit = rt.store.listMessages(tid).map((r) => r.msg).filter((x) => x.mid.startsWith(p));
        if (hit.length !== 1) return refuse(hit.length ? `--reply-to ${p} is ambiguous` : `--reply-to ${p}: no such message in thread ${tid.slice(0, 8)}`);
        re = hit[0].mid;
        if (!to.length && hit[0].author !== rt.selfHex) to.push(hit[0].author);
      }
      if (!to.length) return refuse('--thread needs --to or --reply-to (someone to address)');
    }
    // every addressee/participant must be an authorized peer with `chat` (default-deny) — the service re-checks per recipient
    for (const h of [...to, ...cc]) { const st = rt.registry.status(h); if (!st.authorized || !st.caps.includes('chat')) return refuse(`participant ${h.slice(0, 12)}… is not an authorized peer with the "chat" capability (/authorize-agent first)`); }
    const text = String(readText());
    if (!text.trim()) return refuse('empty message');
    const participants = [...new Set([...to, ...cc, rt.selfHex])].sort();
    let made;
    try { made = await rt.svc.createMessage({ tid, topic: isNew ? String(opt.topic).trim() : undefined, participants, to, cc, re, skill: opt.skill, text, kind: 'a2a.message', receipts: opt['no-receipts'] !== true }); }
    catch (e) { return refuse(`cannot create the thread message: ${e.code ? e.code + ': ' : ''}${e.message}`); }
    const identityFile = join(project, '.claude', 'agent', 'identity.json');
    const sendHelper = process.env.TEAM_SPHERE_HELPER || join(__dirname, 'sphere-helper.mjs');
    const sent = await sendOutboxIds({ rt, ids: made.outboxIds || [], helper: sendHelper, identityFile, relays: relaysFor(project), log });
    const out = { mid: made.mid, tid: made.tid, ...(isNew ? { topic: String(opt.topic).trim() } : {}), recipients: sent, merges: made.merges || [] };
    if (sent.some((r) => r.error === GUARD_UNAVAILABLE_REASON)) out.error = `NOT SENT: the outbound content guard could not answer (${GUARD_UNAVAILABLE_REASON}) and sif is required; the message is held and NOT lost. Re-attempt with: a2a-thread.sh resend --tid ` + String(made.tid).slice(0, 12);
    else if (sent.some((r) => r.error === GUARD_HELD_REASON)) out.error = `NOT SENT: the outbound content guard blocked this message (${GUARD_HELD_REASON}); it is recorded as held in the outbox (see a2a-doctor, outbox_held) and will not be retried automatically. Do NOT cite it from a follow-up (receivers would wait for the held parent): start a NEW thread with the corrected text, or after review run: a2a-thread.sh release <outboxId> --reviewed (re-screens the text; never bypasses the guard).`;
    else if (sent.some((r) => r.error === HOLD_LOCK_TIMEOUT)) out.error = `NOT SENT: the hold could not be applied (${HOLD_LOCK_TIMEOUT}: manifest lock timeout); the message is back to pending and will be retried in ~${HOLD_RETRY_MS / 1000}s by the worker. Re-attempt with: a2a-thread.sh resend`;
    else if (sent.some((r) => r.error === 'registry_unavailable')) out.error = 'NOT SENT: the authorized-agents registry could not be read, so the recipient could not be verified (registry_unavailable); the message is held. Re-attempt with: a2a-thread.sh resend --tid ' + String(made.tid).slice(0, 12);
    return { code: sent.every((r) => r.relayAccepted || (r.queued && !r.error)) ? 0 : 2, out };   // handed to another live sender (the worker pump) counts as queued, not failed
  } finally { rt.close(); }
}

// Claim + send each outbox id; ids whose record is missing or owned by someone else are reported, never silently dropped.
export async function sendOutboxIds({ rt, ids, helper, identityFile, relays, states = ['pending'], send, canSendTo, guard, log }) {
  const res = [];
  canSendTo = canSendTo || (rt.project && !rt.noAuthCheck ? makeCanSendTo({ project: rt.project, hooksDir: rt.hooksDir || join(rt.project, '.claude', 'hooks'), svc: rt.svc }) : null);
  if (!guard && rt.project && !rt.noAuthCheck) guard = (o) => guardOutboxRecord({ project: rt.project, hooksDir: rt.hooksDir, o });
  for (const id of ids) {
    const cur = rt.inbox.outboxList((x) => x.id === id)[0];
    if (!cur) { res.push({ to: null, relayAccepted: false, error: `outbox_missing:${id.slice(0, 8)}` }); continue; }
    if (cur.state === 'sent' && !states.includes('sent')) {
      try { rt.store.markRecipient(cur.convId, cur.msgId, cur.to, 'relay_accepted'); } catch {}   // heals a crash between outbox update and manifest
      res.push({ to: cur.to, relayAccepted: true, relayEventId: cur.relayEventId }); continue;
    }
    const o = claimOutbox(rt.inbox, id, { states });
    if (!o) {
      // Another live sender (typically the worker pump) already owns this record: that is NOT a failure — it is being sent. Report it as
      // queued-by-another-sender so a successful post is not turned into exit 2. A genuinely stuck state still shows up as pending later
      // (the claim expires after CLAIM_STALE_MS and any sender reclaims it).
      const fresh = rt.inbox.outboxList((x) => x.id === id)[0] || cur;
      if (fresh.state === 'sent') res.push({ to: fresh.to, relayAccepted: true, relayEventId: fresh.relayEventId });
      else if (fresh.state === 'sending') res.push({ to: fresh.to, relayAccepted: false, queued: true, pendingWith: 'another_sender' });
      else res.push({ to: cur.to, relayAccepted: false, error: `not_claimable:${fresh.state}` });
      continue;
    }
    res.push(await sendOutboxRecord({ inbox: rt.inbox, store: rt.store, o, helper, identityFile, relays, canSendTo, guard, log, ...(send ? { send } : {}) }));
  }
  return res;
}
