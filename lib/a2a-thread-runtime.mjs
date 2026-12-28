// a2a-thread-runtime.mjs — wires the thread service to a real project: identity, signing key, registry adapter, config, stores.
// Zero npm deps. The signing key comes from `sphere-helper signing-key` over a pipe and is never logged.
// openThreadRuntime({ project, hooksDir, helper, log, requireSigning, queuedScan (optional cached inbox scan, see ThreadService), signing:false = no key fetched }) -> { svc, store, inbox, selfHex, privHex|null, cfg, enabled, close() }
// Also the outbox claim/hold/send steps shared by the worker pump, `a2a-send` and `a2a-thread resend`.

import { outboundGuardCheck, guardOutboxRecord, guardEnabled, isGuardedOutbox, GUARD_HELD_REASON, GUARD_UNAVAILABLE_REASON } from './a2a-outbound-guard.mjs';
import { readFileSync, existsSync } from 'node:fs';
import { hostname } from 'node:os';
import { resolve, dirname, join } from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { hookBashArgs, hookSpawnEnv } from './a2a-hook-env.mjs';
import { fileURLToPath } from 'node:url';
import { Inbox, inboxRootFor, bootId, npubToHex, pidGone, selfStart } from './a2a-inbox.mjs';
import { outboxIdFor } from './a2a-thread.mjs';
import { ThreadStore } from './a2a-thread-store.mjs';
import { pubkeyXOnly } from './a2a-thread-crypto.mjs';
import { resolveCaller, sendGate, bindingGate } from './a2a-identity.mjs';
import { bindingCorruptHint, hasBinding } from './a2a-binding.mjs';
import { nativePath, sphereHelperOf, isAbsPath } from './a2a-platform.mjs';


const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(__dirname, '..');

export const THREAD_DEFAULTS = Object.freeze({ enabled: false, gapTimeoutSec: 120, catchUpSec: 3600, receiptWaitSec: 90, contextMessages: 8 });
const HEX64 = /^[0-9a-f]{64}$/;

export function defaultHelper() { return nativePath(process.env.A2A_THREAD_SIGNING_HELPER || process.env.TEAM_SPHERE_HELPER || join(__dirname, 'sphere-helper.mjs')); }

// <project>/.claude/agent/a2a-wake.json -> `thread` merged over the defaults. Reads the raw file (the worker config validator
// demands harness/workspace, which the thread layer must not depend on). Never throws.
export function readThreadConfig(project) {
  let t = {};
  try { const c = JSON.parse(readFileSync(join(project, '.claude', 'agent', 'a2a-wake.json'), 'utf-8')); if (c && typeof c.thread === 'object' && c.thread && !Array.isArray(c.thread)) t = c.thread; } catch {}
  return { ...THREAD_DEFAULTS, ...t, enabled: t.enabled === true };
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

// Bounded, sanitized class of a failed registry child call: NEVER stderr, stdout, paths or message text (only fixed tokens).
export function registryFailureClass(e) {
  const st = e && e.status;
  if (e && e.registryClass === 'bad-config') return 'bad-config';
  if (st === 3221225794 || st === -1073741502 || (typeof st === 'string' && /^(0x)?c0000142$/i.test(st))) return 'helper-start-failed-0xC0000142';
  if (e && (e.code === 'ETIMEDOUT' || e.killed === true)) return 'timeout';
  if (e && e.code === 'ENOENT') return 'shell-not-found';
  if (e && (e instanceof SyntaxError || e.registryClass === 'bad-output')) return 'bad-output';
  if (typeof st === 'number' && Number.isInteger(st) && st >= 0) return `exit-${st}`;
  return 'error';
}
// Optional absolute shell for the registry child calls only (a2a-wake.json thread.registryBash). Only an ABSENT key/option selects the
// bare `bash`; ANY present value (null, '', non-string, relative, foreign-platform absolute) is invalid => bad-config, never a PATH fallback.
// An a2a-wake.json that exists but cannot be read/parsed also fails closed (we cannot know whether a pin was configured).
export function registryShell(project, opt) {
  let v = opt;
  if (v === undefined) {
    let raw = null;
    try { raw = readFileSync(join(project, '.claude', 'agent', 'a2a-wake.json'), 'utf-8'); } catch (e) { if (!e || e.code !== 'ENOENT') return { bad: true }; }
    if (raw !== null) {
      let c; try { c = JSON.parse(raw); } catch { return { bad: true }; }
      if (!c || typeof c !== 'object' || Array.isArray(c)) return { bad: true };
      const t = c.thread;
      if (t && typeof t === 'object' && !Array.isArray(t) && Object.prototype.hasOwnProperty.call(t, 'registryBash')) v = t.registryBash === undefined ? null : t.registryBash;
    }
  }
  if (v === undefined) return { bash: 'bash' };
  if (typeof v !== 'string' || !v || v.includes('\0') || !isAbsPath(v)) return { bad: true };
  return { bash: v };
}
// Run `agent-registry.sh <args>` with the selected shell; throws the child error (or a bad-config error). Shared by makeRegistry and resolvePeer.
function runRegistry(project, hooksDir, args, { bash, timeout, maxBuffer } = {}) {
  const sh = registryShell(project, bash);
  if (sh.bad) { const err = new Error('bad-config'); err.registryClass = 'bad-config'; throw err; }
  return execFileSync(sh.bash, hookBashArgs(join(hooksDir, 'agent-registry.sh'), args), { encoding: 'utf-8', ...(timeout ? { timeout } : {}), ...(maxBuffer ? { maxBuffer } : {}), stdio: ['ignore', 'pipe', 'ignore'], env: hookSpawnEnv(process.env, { CLAUDE_PROJECT_DIR: project }) });
}
// One user-visible sentence for a registry result that is not an authorization (unavailable) — never claims "not authorized".
export const registryUnavailableText = (st) => `registry unavailable (fail-closed, nothing sent): ${st && st.failure ? st.failure : 'error'}`;

// Registry adapter over agent-registry.sh. Sync (the service calls it inline), never throws. ONE `list authorized` call per TTL
// builds a snapshot (key -> capabilities); status(pk) is answered from it, so any number of lookups (an unknown or hostile
// author included) cost zero registry calls between refreshes. Revocation/authorization is picked up within `ttlMs`.
export function makeRegistry({ project, hooksDir, now = () => Date.now(), ttlMs = 10000, staleMaxMs = 600000, retryMs = 2000, staleOnError = true, callTimeoutMs = 3000, log = () => {}, bash } = {}) {
  // `list` carries each entry's peer-chosen intro/note (up to ~8 KB each): the default 1 MiB maxBuffer overflowed at ~150 entries.
  let lastFailure = null;
  // `list` carries peer-chosen text: the default 1 MiB maxBuffer overflowed at ~150 entries.
  const run = (args) => runRegistry(project, hooksDir, args, { bash, timeout: callTimeoutMs, maxBuffer: 64 * 1024 * 1024 });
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
      if (!Array.isArray(arr)) { const err = new Error('not an array'); err.registryClass = 'bad-output'; throw err; }
      const m = new Map();
      for (const e of arr) {
        const k = String(e?.pubkey || '').toLowerCase();
        if (k && e.status === 'authorized') m.set(k, Array.isArray(e.capabilities) ? e.capabilities.map(String) : []);
      }
      good = { t, m }; nextTry = t + ttlMs; streak = 0; lastOk = true; lastFailure = null;
      return m;
    } catch (e) {
      failures++; lastOk = false; lastFailure = registryFailureClass(e);
      // The call is synchronous: it blocks the event loop for its whole duration. Schedule the next attempt from the time AFTER the
      // failed call, with an idle gap of at least 4x that duration (capped at the TTL), so a slow failing registry cannot hog the loop.
      const dur = Math.max(0, Date.now() - started);
      nextTry = now() + Math.max(retryMs, Math.min(4 * dur, Math.max(ttlMs, retryMs)));
      if (!staleOnError) good = null;    // strict mode (send-time check): a failed read never serves an older answer
      if (streak++ === 0) { try { log(`thread registry refresh failed (${lastFailure}); ${good ? `serving the last good snapshot (${good.m.size} entries) for up to ${Math.round(staleMaxMs / 1000)}s` : 'no good snapshot yet: nobody is authorized for threads'}`); } catch { /* logging must not matter */ } }
      if (staleOnError && good && t - good.t <= staleMaxMs) return good.m;
      return EMPTY;       // fail closed: never good, or the stale snapshot is too old to trust
    }
  };
  return {
    status(pk) {
      const caps = load().get(String(pk || '').toLowerCase());
      return caps ? { authorized: true, caps } : { authorized: false, caps: [], ...(lastOk ? {} : { unavailable: true, failure: lastFailure }) };
    },
    authorizedKeys() { return load(); },
    health() { return { registryRefreshFailures: failures, registryLastFailure: lastFailure, registrySnapshotAgeMs: good ? Math.max(0, now() - good.t) : null }; },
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

export async function openThreadRuntime({ project, hooksDir, helper, log = () => {}, requireSigning = false, signing = true, queuedScan } = {}) {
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
  const svc = new ThreadService({ a2aRoot, inbox, store, selfHex, privHex, cfg, registry, queuedScan, now: () => Date.now(), log, outboundGuard, guardEnabled: () => guardEnabled(project, hooksDir) });
  return { svc, store, inbox, selfHex, privHex, cfg, enabled: cfg.enabled === true, project, registry, close() { privHex = null; } };
}

// ------------------------------------------------------------------------------------------------ sending
export function relaysFor(project) {
  let conf = {}; try { conf = JSON.parse(readFileSync(join(project, '.claude', 'agent', 'config.json'), 'utf-8')); } catch (e) { if (e && e.code !== 'ENOENT') throw new Error(`cannot read config.json: ${e.message}`); }   // fail closed: a corrupt config must not silently pick the public relay
  return conf.group?.relays?.length ? conf.group.relays : ['wss://nostr-relay.testnet.unicity.network'];
}

// A relay URL without credentials (`user:pass@host` -> `host`): failure text is persisted and logged.
const redactUrl = (t) => String(t).replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#]*)[?#]\S*/gi, '$1').replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s]*@/gi, '$1');
// Run the helper (a short-lived `node sphere-helper.mjs <args>`) and parse its one-line JSON verdict. -> {code, j, errTail, publishing, persistFailed}
// (code null = spawn failure/kill).
// onPublishing(p): when given, the helper is started with `--ack-fd 3` and waits before publishing until we answer `ACK <id>` on fd 3. We answer
// ONLY if onPublishing returned without throwing and not `false` (the caller durably recorded the exact id); otherwise fd 3 is closed (the helper
// aborts: nothing published) and `persistFailed` carries why. A killed parent closes fd 3 too, so an unrecorded id can never be published.
// Timeout: the helper runs in its OWN process group (detached), and the deadline SIGKILLs the whole group (a Node 20/21 re-exec grandchild
// included) and destroys our pipe ends, so this always resolves shortly after timeoutMs even if a descendant survives holding the pipes.
function runHelperJson({ helper, args, input = null, timeoutMs, onPublishing = null }) {
  return new Promise((res) => {
    let child; let out = ''; let errTail = ''; let scan = ''; let marker = null; let done = false; let persistFailed = null; let graceTimer = null;
    // marker: send-dm prints `A2A_PUBLISHING <outer id> <relay>` before publishing. Found by a rolling scan over ALL of stderr (1 KiB carry between chunks),
    // independent of how much diagnostic output (e.g. NODE_DEBUG) precedes it; errTail keeps only the last 400 chars.
    const end = (code) => {
      if (done) return; done = true; clearTimeout(timer); clearTimeout(graceTimer);
      let j = null; try { j = JSON.parse(out); } catch {}
      res({ code, j, errTail, publishing: marker, ...(persistFailed ? { persistFailed } : {}) });
    };
    const gated = typeof onPublishing === 'function';
    try { child = spawn('node', [helper, ...args, ...(gated ? ['--ack-fd', '3'] : [])], { env: { ...process.env, NODE_PATH: join(REPO, 'node_modules') + ':' + (process.env.NODE_PATH || '') }, stdio: gated ? ['pipe', 'pipe', 'pipe', 'pipe'] : ['pipe', 'pipe', 'pipe'], detached: true }); }
    catch (e) { errTail = redactUrl(`spawn: ${e.message}`).slice(0, 200); return res({ code: null, j: null, errTail }); }
    const ackPipe = gated ? child.stdio[3] : null;
    if (ackPipe) ackPipe.on('error', () => {});
    const closeAck = () => { if (ackPipe) { try { ackPipe.end(); } catch {} try { ackPipe.destroy(); } catch {} } };
    const timer = setTimeout(() => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}   // the whole group: wrapper AND any re-exec grandchild
      try { child.kill('SIGKILL'); } catch {}
      for (const s of [child.stdin, child.stdout, child.stderr, ackPipe]) { try { s && s.destroy(); } catch {} }
      graceTimer = setTimeout(() => end(null), 1000);   // `close` needs every pipe closed: never wait on it past the deadline
    }, timeoutMs);
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => {
      errTail = (errTail + d).slice(-400);
      if (marker) return;
      scan += d;
      const m = /A2A_PUBLISHING ([0-9a-f]{64}) (\S+)/.exec(scan);
      if (!m) { scan = scan.slice(-1024); return; }
      marker = { eventId: m[1], relay: m[2] }; scan = '';
      if (onPublishing) {
        const f = onPublishing; onPublishing = null; let ok = true;
        try { if (f({ eventId: m[1], relay: m[2] }) === false) { ok = false; persistFailed = 'not_recorded'; } }
        catch (e) { ok = false; persistFailed = redactUrl(String((e && e.message) || e)).slice(0, 120) || 'error'; }
        if (ok && ackPipe) { try { ackPipe.write(`ACK ${m[1]}\n`); } catch {} }
        closeAck();   // after the ACK (or instead of it: the helper reads EOF and aborts)
      }
    });
    child.stdin.on('error', () => {}); child.stdin.end(input === null ? undefined : input);
    child.on('error', (e) => { errTail = redactUrl(`spawn: ${e.message}`).slice(0, 200); end(null); });
    child.on('close', (code) => end(code));
    child.on('exit', () => { closeAck(); });
  });
}
const HEX64_ID = /^[0-9a-f]{64}$/;
// The per-send record kept in the outbox / ledger: event id, relay, timestamp, outcome (+ redacted reason). NEVER the body or key material.
const attemptRecord = (j, relay, outcome, reason) => ({ eventId: HEX64_ID.test(j?.event_id || '') ? j.event_id : null, relay: redactUrl(j?.relay || relay), ts: typeof j?.ts === 'string' ? j.ts : new Date().toISOString(), outcome, ...(reason ? { reason: redactUrl(reason).slice(0, 120) } : {}) });
export const MAX_SEND_ATTEMPTS_KEPT = 20;
// Fold a send result's attempts into the outbox record's `sendAttempts` (bounded). Used inside finalizeOutbox updaters by every sender.
// An attempt already recorded for the same exact event id (the pre-publish `in_flight` record, see recordInFlight) is REPLACED by its verdict.
export function mergeSendAttempts(x, r) {
  const add = Array.isArray(r?.attempts) ? r.attempts : [];
  if (add.length) {
    const ids = new Set(add.map((a) => a && a.eventId).filter(Boolean));
    const keep = (Array.isArray(x.sendAttempts) ? x.sendAttempts : []).filter((a) => !(a && a.reason === 'in_flight' && ids.has(a.eventId)));
    x.sendAttempts = [...keep, ...add].slice(-MAX_SEND_ATTEMPTS_KEPT);
  }
  if (r?.ok) x.relayAck = { eventId: r.eventId, relay: r.relay, ts: r.ts, outcome: 'accepted', evidence: r.evidence };
  return x;
}
// One relay-acknowledged send of `body` to `to`, trying each relay in turn. Success means the helper reported outcome `accepted` (relay OK for the exact
// outer event id, or that id read back): docs/a2a-wake.md "Relay acknowledgement".
//   -> {ok:true, eventId, relay, ts, evidence, attempts} | {ok:false, error, outcome:'rejected'|'unknown', attempts:[{eventId,relay,ts,outcome,reason?}]}
// `priorAttempts` (from the outbox record): before ANY new publish, each earlier AMBIGUOUS (`unknown`) event id is re-checked on its relay by id; if the relay
// holds it the message is treated as accepted and NOT re-published. A relay that withholds the wrap from the sender can never confirm it, so a re-send
// follows (a new, differently-encrypted wrap of the SAME logical message: receivers dedupe on the message id inside the body).
// `onAttempt(attempt)`: called as soon as the helper ANNOUNCES the exact outer id it is about to publish (before the relay can hold it), so the caller can
// persist an `unknown`/`in_flight` attempt and a crash of the helper OR of the caller still leaves an id to re-check (mergeSendAttempts replaces it later).
// The helper publishes only AFTER onAttempt returns (it waits for our ACK): if onAttempt throws or returns false, nothing is published and relaySend
// returns {ok:false, outcome:'unknown', error:'persist_failed: ...'} without trying further relays.
// `gate()` (identity-profile binding, docs/a2a-identity-model.md): called before EVERY relay attempt and again at the pre-publication ACK boundary,
// after the helper announced its event id and before it may publish. A falsy answer publishes nothing and returns {ok:false, bindingHeld:true}: the caller
// keeps the record pending (no attempt counted), so a revoke during an in-flight send can never be followed by a publish on a fallback relay.
export async function relaySend({ helper, identityFile, relays, to, body, timeoutMs = 60000, onHeartbeat = null, priorAttempts = [], onAttempt = null, gate = null, singleAttempt = false }) {   // singleAttempt: after an UNKNOWN outcome stop (no fallback to the next relay): the proactive send's "never retried automatically"
  const held = () => { try { return !!gate && !gate(); } catch { return true; } };   // a failing gate fails closed
  const beat = () => { if (onHeartbeat) { try { onHeartbeat(); } catch { /* a heartbeat failure must never abort a send */ } } };
  const attempts = []; let lastErr = null; let sawUnknown = false;
  // Re-check EVERY retained ambiguous id (not just the newest few), grouped per relay: one `relay-has id...` round trip per relay.
  const byRelay = new Map();
  for (const pa of (Array.isArray(priorAttempts) ? priorAttempts : []).filter((a) => a && a.outcome === 'unknown' && HEX64_ID.test(a.eventId || ''))) {
    const rl = relays.find((u) => redactUrl(u) === pa.relay) || null; if (!rl) continue;
    if (!byRelay.has(rl)) byRelay.set(rl, new Set()); byRelay.get(rl).add(pa.eventId);
  }
  for (const [rl, idset] of byRelay) {
    beat();
    const ids = [...idset].slice(-32);
    const c = await runHelperJson({ helper, args: ['relay-has', ...ids, '--relay', rl], timeoutMs: 15000 });
    const hit = c.code === 0 && c.j?.found === true ? ((Array.isArray(c.j.found_ids) ? c.j.found_ids : ids.length === 1 ? ids : []).find((x) => idset.has(x)) || null) : null;
    if (hit) { const ts = new Date().toISOString(); return { ok: true, eventId: hit, relay: redactUrl(rl), ts, evidence: 'recheck', attempts: [{ eventId: hit, relay: redactUrl(rl), ts, outcome: 'accepted', reason: 'recheck' }] }; }
  }
  let bindingHeld = false;
  for (let i = 0; i < relays.length; i++) {
    if (held()) { bindingHeld = true; lastErr = 'binding_held'; break; }
    beat();   // keep our claim fresh between slow relay attempts
    const onPublishing = (onAttempt || gate) ? (p) => {
      if (held()) { bindingHeld = true; return false; }   // ACK withheld: nothing is published, nothing is recorded as in flight
      const persisted = onAttempt ? onAttempt({ eventId: p.eventId, relay: redactUrl(relays[i]), ts: new Date().toISOString(), outcome: 'unknown', reason: 'in_flight' }) : true;
      // Persistence takes the outbox lock and does durable writes, which can wait: a revoke/rebind that landed DURING that wait must be seen. Re-check
      // the binding AFTER persistence, immediately before authorizing the publish (the ACK). The in-flight id stays recorded (nothing was published;
      // the next send re-checks it by id), but no attempt is counted: the caller returns the record to pending (releaseForBinding).
      if (persisted === false) return false;
      if (held()) { bindingHeld = true; return false; }
      return persisted;
    } : null;
    const r = await runHelperJson({ helper, args: ['send-dm', to, '--identity', identityFile, '--relay', relays[i], '--require-relay-ack'], input: body, timeoutMs, onPublishing });
    const j = r.j;
    // A complete `accepted` verdict is relay evidence even if the helper was then killed (code null: e.g. it hung on a socket close after printing).
    if ((r.code === 0 || r.code === null) && j?.status === 'sent' && (j.outcome === 'accepted' || j.outcome === undefined) && j.relay_confirmed === true && HEX64_ID.test(j.event_id || '')) {
      attempts.push(attemptRecord(j, relays[i], 'accepted'));
      return { ok: true, eventId: j.event_id, relay: attempts[attempts.length - 1].relay, ts: attempts[attempts.length - 1].ts, evidence: j.evidence || 'ok', attempts };
    }
    const outcome = j?.outcome === 'rejected' && j?.status === 'rejected' && r.code === 3 ? 'rejected' : 'unknown';
    if (outcome === 'unknown') sawUnknown = true;
    if (j && HEX64_ID.test(j.event_id || '') && j.published) attempts.push(attemptRecord(j, relays[i], outcome, j.reason));
    // No verdict at all (helper killed by our timeout / crashed) after it announced the publish: the relay MAY hold that exact id -> record it
    // as unknown so the next attempt re-checks it by id before re-publishing.
    else if (!j && r.publishing && !r.persistFailed) attempts.push(attemptRecord({ event_id: r.publishing.eventId }, relays[i], 'unknown', r.code === null ? 'killed' : 'no_verdict'));
    // The caller could not durably record the announced id: the helper was told NOT to publish. Stop here (no further relays): a send we
    // cannot record must not happen. Retryable (outcome unknown); nothing reached a relay unless an outdated helper ignored the gate.
    if (r.persistFailed && bindingHeld) { lastErr = 'binding_held'; break; }
    if (r.persistFailed) { lastErr = redactUrl(`persist_failed: ${r.persistFailed}`).slice(0, 200); sawUnknown = true; break; }
    lastErr = r.code === null && r.errTail.startsWith('spawn:') ? r.errTail : !j && r.publishing ? redactUrl(`relay ${relays[i]}: no verdict (helper ${r.code === null ? 'killed' : `exit ${r.code}`}) after publishing`).slice(0, 200) : redactUrl(`relay ${relays[i]}: ${outcome === 'rejected' ? `rejected${j.reason ? ` (${String(j.reason).slice(0, 80)})` : ''}` : (j && j.status) || r.errTail.trim().split('\n').pop() || 'failed'}`).slice(0, 200);
    if (singleAttempt && outcome === 'unknown') break;
  }
  return { ok: false, error: lastErr || 'no_relay_confirmed', outcome: sawUnknown || !relays.length || bindingHeld ? 'unknown' : 'rejected', attempts, ...(bindingHeld ? { bindingHeld: true } : {}) };
}
// A send that the binding gate stopped: hand the claim back WITHOUT counting an attempt (the message is neither lost nor re-sent; any attempt a
// relay may already hold stays in sendAttempts for the next re-check). -> true when applied on OUR claim.
export const BINDING_RETRY_MS = 15000;
export function releaseForBinding(inbox, id, token, r) {
  return finalizeOutbox(inbox, id, token, (x) => { x.state = 'pending'; x.lastError = 'binding_held'; x.nextAttemptAt = Date.now() + BINDING_RETRY_MS; clearClaim(x); return mergeSendAttempts(x, r); });
}

// Identity-profile send gate for the sending CLIs (a2a-send, a2a-thread resend): a profile root (binding.json) may be sent from only by its
// ACTIVE owner session (or --operator); a legacy root is unchanged. -> { error?: string, gate?: () => boolean }. `gate` re-reads the binding at
// the publish boundary (relaySend) against the pin taken here, so a revoke/rebind during the send stops it before the next publish.
export function projectSendGate(project, opt = {}, env = process.env) {
  if (!hasBinding(project)) return { gate: null };   // round 29: the canonical reader (a dangling / unreadable binding.json is a profile root -> sendGate refuses it as corrupt)
  let c; try { c = resolveCaller({ 'native-ref': opt['native-ref'], adapter: opt.adapter, workspace: opt.workspace, pid: opt.pid, operator: opt.operator === true || opt.operator === 'true' }, env); } catch (e) { return { error: `identity binding: ${e.message}` }; }
  const g = sendGate(project, c);
  if (!g.ok && g.reason === 'binding_corrupt') return { error: `NOT SENT: this identity profile refuses to send (binding_corrupt): ${bindingCorruptHint(project) || 'its binding.json is unusable'} See docs/a2a-identity-model.md.` };
  if (!g.ok) return { error: `NOT SENT: this identity profile refuses to send for this caller (${g.reason}). Only the session that owns the active binding may send as it; an operator may pass --operator. See docs/a2a-identity-model.md.` };
  return { gate: () => bindingGate(project, g.pin).ok };
}

// ---- ONE atomic outbox claim protocol, shared by the worker pump and the CLI ----
// pending (or a re-armable state the caller names) -> 'sending' {sendingAt, claimToken}, decided inside the record lock, then re-read to prove
// OUR token is on disk. A stale 'sending' claim is reclaimable by either side. A REARMABLE_HOLDS record is claimed only when the caller lists 'held'.
export const CLAIM_STALE_MS = 120000;
export const CLAIM_HARD_MS = 3600000;   // a live same-host sender that has not heartbeat for an hour is considered hung

// Age alone does not prove a crash: a LIVE same-host sender (pid recorded; a zombie or reused pid, judged by the lock rule `pidGone`, is dead) keeps its claim until silent for an hour (CLAIM_HARD_MS); a dead pid,
// another host/boot (a boot id is never proof of death, its pid proves nothing) or a claim without identity expires after CLAIM_STALE_MS.
const claimTtlMs = (x) => (x.claimHost === hostname() && !(x.claimBoot && bootId() && x.claimBoot !== bootId()) && Number.isInteger(x.claimPid) && !pidGone(x.claimPid, x.claimSt) ? CLAIM_HARD_MS : CLAIM_STALE_MS);
const outboxStale = (x, t) => x.state === 'sending' && t - (x.sendingAt || 0) > claimTtlMs(x);
// The claimability rule of the pump, scheduler and guard deferral: a pending record that is due, or a stale `sending` claim. claimOutbox shares
// the staleness half and, with { requireDue: true }, the due half; without it a pending record is claimed regardless of nextAttemptAt (callers
// that must send immediately, e.g. the CLI's own thread sends / resend).
export function outboxClaimable(x, now = Date.now()) {
  return (x.state === 'pending' && (x.nextAttemptAt || 0) <= now) || outboxStale(x, now);
}
// When a record becomes claimable (ms epoch): pending -> nextAttemptAt; sending -> end of its claim's age limit.
export function outboxDueAt(x) {
  return x.state === 'sending' ? (x.sendingAt || 0) + claimTtlMs(x) + 1 : x.nextAttemptAt || 0;
}

export function claimOutbox(inbox, id, { states = ['pending'], now = () => Date.now(), requireDue = false } = {}) {
  const token = randomBytes(8).toString('hex'); let claimed = false;
  try {
    inbox.outboxUpdate(id, (x) => {
      const t = now();
      const stale = outboxStale(x, t);
      const heldOk = x.state === 'held' && REARMABLE_HOLDS.has(x.lastError) && states.includes('held');
      if (requireDue && x.state === 'pending' && (x.nextAttemptAt || 0) > t && !stale) return x;   // postponed meanwhile (e.g. guard deferral while we awaited the verdict)
      if ((states.includes(x.state) && x.state !== 'held') || heldOk || stale) { x.state = 'sending'; x.sendingAt = t; x.claimToken = token; x.claimPid = process.pid; x.claimHost = hostname(); x.claimBoot = bootId(); const st = selfStart(); if (st) x.claimSt = st; else delete x.claimSt; if (heldOk) delete x.guardDeferrals; claimed = true; }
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
// Persist an announced (not yet answered) publish attempt on a record WE still hold, before the relay can hold the event: if this process
// dies before finalising, the next owner re-checks that exact id (relaySend priorAttempts) instead of publishing a second wrap blindly.
// -> true only when the attempt is durably on OUR record (outboxUpdate: tmp + fsync + rename + dir fsync). false = the claim is no longer ours;
// a persistence error propagates. Either way relaySend withholds the publish ACK, so the helper never publishes an id nobody recorded.
export function recordInFlight(inbox, id, token, attempt) {
  let ok = false;
  inbox.outboxUpdate(id, (x) => { if (x.state === 'sending' && x.claimToken === token) { x.sendAttempts = [...(Array.isArray(x.sendAttempts) ? x.sendAttempts : []), attempt].slice(-MAX_SEND_ATTEMPTS_KEPT); ok = true; } return x; });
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
  const reg = makeRegistry({ project, hooksDir, ttlMs: 0, staleOnError: false, retryMs: 0, callTimeoutMs: 15000 });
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
export const HOLD_LOCK_TIMEOUT = 'hold_lock_timeout';
export const HOLD_RETRY_MS = 5000;
// Reasons of a `held` record that a resend / claim with 'held' may re-arm (a content_guard_quarantine never is).
export const REARMABLE_HOLDS = new Set(['recipient_not_authorized', 'registry_unavailable', GUARD_UNAVAILABLE_REASON]);
export const clearClaim = (x) => { delete x.sendingAt; delete x.claimToken; delete x.claimPid; delete x.claimHost; delete x.claimBoot; delete x.claimSt; return x; };
// A hold that could not be APPLIED (lock timeout) is not a durable hold. Put the record back to `pending` with a short nextAttemptAt so it is
// retried (and re-screened) soon, fenced on our claim token (a record we claimed: sending -> pending; an unclaimed pending record: just
// postponed). A record that changed meanwhile (held/sent/another owner) is left alone. -> true when re-armed.
// Is `x` still the very claim `o` observed? Token AND sendingAt: a heartbeat of the owner (touchClaim) refreshes sendingAt under the same token.
const sameClaim = (x, o) => x.state === 'sending' && !!o.claimToken && x.claimToken === o.claimToken && x.sendingAt === o.sendingAt;
export function rearmAfterHoldTimeout(inbox, o, now = () => Date.now()) {
  let ok = false;
  try {
    inbox.outboxUpdate(o.id, (x) => {
      const mine = sameClaim(x, o);   // re-checked INSIDE the record lock: a heartbeat while we waited means the claim is LIVE again
      if (!(mine || (x.state === 'pending' && !o.claimToken))) return x;
      x.state = 'pending'; x.nextAttemptAt = now() + HOLD_RETRY_MS; x.holdRetries = (x.holdRetries || 0) + 1; clearClaim(x); ok = true; return x;
    });
  } catch { return false; }
  return ok;
}
// Hold (never send, never end) an outbox record. -> 'held' | 'lock_timeout' (nothing was held: the caller re-arms) | 'unchanged' (no longer pending/ours).
// Compare-and-set: applied only to a record we may still hold -- `pending`, claimed by the caller's own token, or already held for a re-armable
// reason; never over a permanent content_guard_quarantine. A thread record's outbox hold and manifest `held` are ONE unit under the manifest lock
// `mf-<mid>` then the record lock: the order `release --reviewed` uses, so a release cannot complete between the two steps. A guard OUTAGE
// (guard_unavailable) holds the outbox only: the manifest stays `pending` so `resend` finds the pair. Not re-entrant on `mf-<mid>`. Bodies are never logged.
export function holdOutbox({ inbox, store, o, reason, why = '', log = () => {} }) {
  const permanent = reason === GUARD_HELD_REASON; const outage = reason === GUARD_UNAVAILABLE_REASON;
  let ev = null; try { ev = JSON.parse(o.body); } catch {}
  const threaded = !outage && !!(ev?.thread?.tid && HEX64.test(ev.id || '') && store);
  let timedOut = false;
  const run = (locked) => {
    let applied = false;
    try {
      inbox.outboxUpdate(o.id, (x) => {
        const ok = x.state === 'pending' || sameClaim(x, o) || (x.state === 'held' && REARMABLE_HOLDS.has(x.lastError) && (permanent || REARMABLE_HOLDS.has(reason)));
        if (!ok) return x;
        x.state = 'held'; x.lastError = reason; x.holdGen = (x.holdGen || 0) + 1; clearClaim(x); applied = true; return x;
      });
    } catch (e) { timedOut = /lock timeout/.test(String(e && e.message)); return false; }   // a record-lock timeout is NOT a durable hold
    if (applied && threaded) { try { store.markRecipient(ev.thread.tid, ev.id, o.to, 'held', {}, { locked }); } catch {} }
    return applied;
  };
  let ok;
  if (!threaded) ok = run(false);
  else {
    try { ok = inbox.withLock(`mf-${ev.id}`, () => run(true)); }
    catch (e) { ok = false; timedOut = true; log(`outbox ${String(o.id).slice(0, 10)}: hold not applied (manifest lock timeout: ${String(e.message).slice(0, 80)})`); }
  }
  const tag = `outbox ${String(o.id).slice(0, 10)}`;
  if (ok) {
    log(`${tag} HELD ${permanent ? `by the outbound content guard (${why || reason}) — not sent`
      : outage ? `: the outbound content guard is unavailable (${why || reason}) and sif is required — not sent; a later resend re-screens it`
      : reason.startsWith('proactive_') ? `: the proactive send policy no longer allows it (${reason}) — not sent`
      : `: ${reason === 'registry_unavailable' ? 'the authorized-agents registry could not be read' : `recipient ${String(o.to).slice(0, 8)}… is not an authorized peer with "chat"`} — not sent`}`);
    return 'held';
  }
  if (timedOut) return 'lock_timeout';
  log(`${tag}: hold not applied (record no longer pending/ours)`);
  return 'unchanged';
}
function holdTimeoutResult(inbox, o, to, log) {
  const rearmed = rearmAfterHoldTimeout(inbox, o);
  log(`outbox ${String(o.id).slice(0, 10)}: hold not applied (manifest lock timeout) — ${rearmed ? `re-armed pending, retry in ${HOLD_RETRY_MS / 1000}s` : 'record changed meanwhile'}`);
  return { to, relayAccepted: false, held: false, error: HOLD_LOCK_TIMEOUT, retry: true, retryAfterMs: HOLD_RETRY_MS };
}
// Send one claimed outbox record and record the outcome (outbox state, outbound ledger, thread manifest). -> {to, relayAccepted, relayEventId?, error?}
export async function sendOutboxRecord({ inbox, store, o, helper, identityFile, relays, send = relaySend, canSendTo = null, guard = null, gate = null, log = () => {} }) {
  const to = o.to; const tid = o.convId; const mid = o.msgId;
  const hold = (reason, why) => {
    const hr = holdOutbox({ inbox, store, o, reason, why, log });
    if (hr === 'lock_timeout') return holdTimeoutResult(inbox, o, to, log);
    return hr === 'held' ? { to, relayAccepted: false, held: true, error: reason } : { to, relayAccepted: false, queued: true, pendingWith: 'another_sender' };   // 'unchanged': a live sender owns it now
  };
  if (canSendTo && isThreadOutbox(o)) {
    const c = canSendTo.check(to);
    if (!c.ok) return hold(c.reason);
  }
  if (guard && isGuardedOutbox(o)) {   // outbound content guard: the same screen the worker applies to replies
    const v = guard(o);
    if (!v.allow) return hold(v.unavailable || v.reason === GUARD_UNAVAILABLE_REASON ? GUARD_UNAVAILABLE_REASON : GUARD_HELD_REASON, v.reason);
  }
  let text = ''; try { text = String(JSON.parse(o.body).text ?? ''); } catch {}
  inbox.outboundStage(o.id, 'publish_attempted', { to, convId: tid }, { to, convId: tid, sent: text.slice(0, 4000) });
  const token = o.claimToken;
  const r = await send({ helper, identityFile, relays, to, body: o.body, priorAttempts: o.sendAttempts, onHeartbeat: () => touchClaim(inbox, o.id, token), onAttempt: (a) => recordInFlight(inbox, o.id, token, a), ...(gate ? { gate } : {}), ...(o.provenance && o.provenance.proactive ? { singleAttempt: true } : {}) });
  if (r.bindingHeld) { releaseForBinding(inbox, o.id, token, r); try { inbox.outboundStage(o.id, 'publish_failed', { reason: 'binding_held', outcome: 'unknown', ...lastAttemptExtra(r) }); } catch { /* ledger only: the outbox record is authoritative */ } return { to, relayAccepted: false, held: false, queued: true, error: 'binding_held', retry: true, pendingWith: 'binding_held' }; }
  if (r.ok) {
    const own = finalizeOutbox(inbox, o.id, token, (x) => { x.state = 'sent'; x.sentAt = new Date().toISOString(); x.relayEventId = r.eventId; x.attempts = (x.attempts || 0) + 1; clearClaim(x); delete x.guardDeferrals; if (x.lastError === GUARD_UNAVAILABLE_REASON) delete x.lastError; return mergeSendAttempts(x, r); });
    inbox.outboundStage(o.id, 'relay_accepted', { relayEventId: r.eventId, relay: r.relay, outcome: 'accepted', evidence: r.evidence });
    try { store.markRecipient(tid, mid, to, 'relay_accepted'); } catch {}   // the relay really accepted it, whoever owns the record now
    return { to, relayAccepted: true, relayEventId: r.eventId, relay: r.relay, outcome: 'accepted', ...(own ? {} : { lostClaim: true }) };
  }
  const own = finalizeOutbox(inbox, o.id, token, (x) => { x.state = 'pending'; x.attempts = (x.attempts || 0) + 1; x.lastError = r.error; delete x.guardDeferrals; clearClaim(x); return mergeSendAttempts(x, r); });
  if (!own) return { to, relayAccepted: false, outcome: r.outcome, error: r.error, lostClaim: true };   // another sender owns the record now: it records the outcome
  inbox.outboundStage(o.id, 'publish_failed', { reason: r.error, outcome: r.outcome, ...lastAttemptExtra(r) });
  try { store.markRecipient(tid, mid, to, 'pending'); } catch {}
  return { to, relayAccepted: false, outcome: r.outcome, error: r.error };
}
// ledger extras for a failed send: the last attempt's exact outer event id (NOT relayEventId, which means accepted), relay and time
export function lastAttemptExtra(r) { const a = Array.isArray(r?.attempts) && r.attempts.length ? r.attempts[r.attempts.length - 1] : null; return a ? { attemptEventId: a.eventId, relay: a.relay, attemptTs: a.ts } : {}; }

// ------------------------------------------------------------------------------------------------ recipients
export { npubToHex };

// hex | npub | registry name -> { hex, unavailable }: hex = x-only hex or null; unavailable = failure class when the registry child could not
// run (NOT exit 1 'not found'), else null. Same registry lookup a2a-send uses for names.
export function resolvePeerEx(project, hooksDir, q) {
  q = String(q || '').trim(); if (!q) return { hex: null, unavailable: null };
  let h = null;
  if (/^[0-9a-fA-F]{64}$/.test(q)) h = q.toLowerCase();
  else if (/^(02|03)[0-9a-fA-F]{64}$/.test(q)) h = q.slice(2).toLowerCase();
  else if (q.startsWith('npub1')) h = npubToHex(q);
  else {
    try { h = String(JSON.parse(runRegistry(project, hooksDir, ['get', q])).pubkey || '').toLowerCase(); }
    catch (e) {
      if (e && e.status === 1 && !e.code && !e.signal) h = null;     // the registry answered: no such agent
      else return { hex: null, unavailable: registryFailureClass(e) };
    }
    if (h && h.length === 66) h = h.slice(2);
  }
  return { hex: h && HEX64.test(h) ? h : null, unavailable: null };
}
export function resolvePeer(project, hooksDir, q) { return resolvePeerEx(project, hooksDir, q).hex; }

// ------------------------------------------------------------------------------------------------ thread send (a2a-send --new-thread / --thread)
// opt: parsed flags. readText: () => string. Returns { code, out } (out is the stdout JSON object, or {error}).
export async function runThreadSend({ project, opt, readText, hooksDir, helper, log = () => {}, rtOpen = openThreadRuntime }) {
  hooksDir = hooksDir || join(project, '.claude', 'hooks');
  const refuse = (m) => ({ code: 2, out: { error: m } });
  const sg = projectSendGate(project, opt); if (sg.error) return refuse(sg.error);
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
      const { hex: h, unavailable } = resolvePeerEx(project, hooksDir, q);
      if (unavailable) return refuse(registryUnavailableText({ failure: unavailable }));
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
    for (const h of [...to, ...cc]) { const st = rt.registry.status(h); if (st.unavailable) return refuse(registryUnavailableText(st)); if (!st.authorized || !st.caps.includes('chat')) return refuse(`participant ${h.slice(0, 12)}… is not an authorized peer with the "chat" capability (/authorize-agent first)`); }
    const text = String(readText());
    if (!text.trim()) return refuse('empty message');
    const participants = [...new Set([...to, ...cc, rt.selfHex])].sort();
    let relays; try { relays = relaysFor(project); } catch (e) { return refuse(e.message); }   // before the message is created: a corrupt config.json aborts the send
    let made;
    try { made = await rt.svc.createMessage({ tid, topic: isNew ? String(opt.topic).trim() : undefined, participants, to, cc, re, skill: opt.skill, text, kind: 'a2a.message', receipts: opt['no-receipts'] !== true }); }
    catch (e) { return refuse(`cannot create the thread message: ${e.code ? e.code + ': ' : ''}${e.message}`); }
    const identityFile = join(project, '.claude', 'agent', 'identity.json');
    const sendHelper = sphereHelperOf(join(__dirname, 'sphere-helper.mjs'));
    const sent = await sendOutboxIds({ rt, ids: made.outboxIds || [], helper: sendHelper, identityFile, relays, gate: sg.gate, log });
    const out = { mid: made.mid, tid: made.tid, ...(isNew ? { topic: String(opt.topic).trim() } : {}), recipients: sent, merges: made.merges || [] };
    if (sent.some((r) => r.error === GUARD_UNAVAILABLE_REASON)) out.error = `NOT SENT: the outbound content guard could not answer (${GUARD_UNAVAILABLE_REASON}) and sif is required; the message is held and NOT lost. Re-attempt with: a2a-thread.sh resend --tid ` + String(made.tid).slice(0, 12);
    else if (sent.some((r) => r.error === GUARD_HELD_REASON)) out.error = `NOT SENT: the outbound content guard blocked this message (${GUARD_HELD_REASON}); it is recorded as held in the outbox (see a2a-doctor, outbox_held) and will not be retried automatically. Do NOT cite it from a follow-up (receivers would wait for the held parent): start a NEW thread with the corrected text, or after review run: a2a-thread.sh release <outboxId> --reviewed (re-screens the text; never bypasses the guard).`;
    else if (sent.some((r) => r.error === HOLD_LOCK_TIMEOUT)) out.error = `NOT SENT: the hold could not be applied (${HOLD_LOCK_TIMEOUT}: manifest lock timeout); the message is back to pending and will be retried in ~${HOLD_RETRY_MS / 1000}s by the worker. Re-attempt with: a2a-thread.sh resend`;
    else if (sent.some((r) => r.error === 'registry_unavailable')) out.error = 'NOT SENT: the authorized-agents registry could not be read, so the recipient could not be verified (registry_unavailable); the message is held. Re-attempt with: a2a-thread.sh resend --tid ' + String(made.tid).slice(0, 12);
    return { code: sent.every((r) => r.relayAccepted || (r.queued && !r.error)) ? 0 : 2, out };   // handed to another live sender (the worker pump) counts as queued, not failed
  } finally { rt.close(); }
}

// Claim + send each outbox id; ids whose record is missing or owned by someone else are reported, never silently dropped.
export async function sendOutboxIds({ rt, ids, helper, identityFile, relays, states = ['pending'], send, canSendTo, guard, gate, log }) {
  const res = [];
  canSendTo = canSendTo || (rt.project ? makeCanSendTo({ project: rt.project, hooksDir: rt.hooksDir || join(rt.project, '.claude', 'hooks'), svc: rt.svc }) : null);
  if (!guard && rt.project) guard = (o) => guardOutboxRecord({ project: rt.project, hooksDir: rt.hooksDir, o });
  for (const id of ids) {
    let cur = null; try { cur = rt.inbox.outboxGet(id); } catch { cur = null; }
    if (!cur) { res.push({ to: null, relayAccepted: false, error: `outbox_missing:${id.slice(0, 8)}` }); continue; }
    if (cur.state === 'sent' && !states.includes('sent')) {
      try { rt.store.markRecipient(cur.convId, cur.msgId, cur.to, 'relay_accepted'); } catch {}   // heals a crash between outbox update and manifest
      res.push({ to: cur.to, relayAccepted: true, relayEventId: cur.relayEventId }); continue;
    }
    const prov = !!(cur.provenance && cur.provenance.proactive);   // a proactive record: the grant is checked before the claim, after it, and before every relay attempt (docs/a2a-proactive-send.md)
    if (prov && !rt.project) { holdOutbox({ inbox: rt.inbox, store: rt.store, o: cur, reason: 'proactive_no_project', log }); res.push({ to: cur.to, relayAccepted: false, held: true, error: 'proactive_no_project' }); continue; }   // cannot be judged: HOLD, never skip the check
    const pcf = prov ? (await import('./a2a-proactive-gate.mjs')).publishCheck : null;
    if (prov) { const pc = pcf(rt.project, cur); if (!pc.ok) { holdOutbox({ inbox: rt.inbox, store: rt.store, o: cur, reason: pc.reason, log }); res.push({ to: cur.to, relayAccepted: false, held: true, error: pc.reason }); continue; } }
    const o = claimOutbox(rt.inbox, id, { states });
    if (!o) {
      // Another live sender (typically the worker pump) already owns this record: that is NOT a failure — it is being sent. Report it as
      // queued-by-another-sender so a successful post is not turned into exit 2. A genuinely stuck state still shows up as pending later
      // (a dead or unidentifiable owner's claim expires after CLAIM_STALE_MS, a live one's after CLAIM_HARD_MS; then any sender reclaims it).
      let fresh = cur; try { fresh = rt.inbox.outboxGet(id) || cur; } catch { /* keep the earlier read */ }
      if (fresh.state === 'sent') res.push({ to: fresh.to, relayAccepted: true, relayEventId: fresh.relayEventId });
      else if (fresh.state === 'sending') res.push({ to: fresh.to, relayAccepted: false, queued: true, pendingWith: 'another_sender' });
      else res.push({ to: cur.to, relayAccepted: false, error: `not_claimable:${fresh.state}` });
      continue;
    }
    if (prov) { const pc2 = pcf(rt.project, o, { afterClaim: true }); if (!pc2.ok) { holdOutbox({ inbox: rt.inbox, store: rt.store, o, reason: pc2.reason, log }); res.push({ to: o.to, relayAccepted: false, held: true, error: pc2.reason }); continue; } }
    const g2 = prov ? () => (!gate || gate()) && pcf(rt.project, o, { afterClaim: true }).ok : gate;
    res.push(await sendOutboxRecord({ inbox: rt.inbox, store: rt.store, o, helper, identityFile, relays, canSendTo, guard, gate: g2, log, ...(send ? { send } : {}) }));
  }
  return res;
}
