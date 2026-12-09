// a2a-adapter-contract.mjs — the vendor-neutral ADAPTER CONTRACT between the A2A delivery layer and a session harness
// (Claude interactive/headless, Codex CLI/Desktop, ...). Design: docs/a2a-identity-model.md section 4. Shared with the Codex adapter work.
//
//   submit({ identity, delivery_ref, prompt_ref }, ctx?)  -> { accepted: bool, native_turn_ref?: string, queue_receipt?: string, ambiguous?: bool, busy?: bool, error?: string }
//   status({ native_turn_ref?, queue_receipt? })    -> { status: 'queued'|'started'|'running'|'completed'|'failed'|'unknown', detail?: string, native_turn_ref?: string }
//   reconcile({ identity, delivery_ref })           -> { result: 'found'|'absent'|'unknown', native_turn_ref?: string, queued?: true, queue_receipt?: string }
//   capabilities()                                 -> { wake_loaded, wake_busy, wake_unloaded, wake_app_closed }   each 'yes'|'queue_only'|'no'
//
// ctx.holds() (optional 2nd argument, passed by durableSubmit) turns false once the caller's delivery claim was taken over: check it right before the irreversible harness call.
//
// Rules every adapter MUST follow (the conformance suite test/a2a-adapter-contract.test.mjs checks them):
//   0. `delivery_ref` is the STABLE key of a submission (the relay event id of the inbound message). `message_ref` is accepted as an ALIAS of it
//      (if both are given they must be equal). Persisted records, dedup and reconcile are all keyed by it.
//   1. Opaque references only. `identity` is the profile's id8 or 64-hex id, `delivery_ref` the relay event id, `prompt_ref` an absolute file path
//      (or opaque handle) the adapter reads itself. Message TEXT never appears on a command line or in an argument; adapters never take
//      a path, command, model or target session from a peer.
//   2. `accepted: true` means the harness took the message (a native turn exists or is queued). It is NOT proof the model woke: that is
//      `status` reaching `started`/`running`/`completed`. A queue id or relay ack alone is never "woken".
//      A harness that only QUEUES the message returns `{accepted:true, queue_receipt}` with NO native_turn_ref; the turn ref appears only once the turn is
//      observed (status({queue_receipt}) / reconcile). Until then status is `queued` and reconcile is `found` with `{queued:true, queue_receipt}`.
//      An accepted result needs a native_turn_ref OR a queue_receipt.
//   3. `accepted: false` WITHOUT `ambiguous` is a definite refusal (nothing was queued: busy, outage before send, bad input): safe to retry later.
//   4. `ambiguous: true` = the call may or may not have reached the harness (timeout, crash after write). The caller MUST `reconcile` before any
//      retry. `found` -> adopt the native turn (or the queue receipt), never submit again; the intent is persisted before the call, so this also holds across a restart. `absent` -> verified not there: one resubmit is allowed. `unknown` ->
//      surface `ambiguous` to the operator; NEVER resubmit blindly (see submitWithReconcile).
//   5. `submit` is idempotent per (identity, delivery_ref): a duplicate delivery returns the SAME native_turn_ref / queue_receipt and starts no second turn.
//   6. One inbound turn at a time per session: a busy session answers `{accepted:false, busy:true}` (or queues, if capabilities say queue_only).
//
// Ledger mapping (lib/a2a-inbox.mjs): accepted -> `adapter_accepted` milestone, status started -> `started`, completed -> `finished`.

import { readFileSync, openSync, closeSync, renameSync, mkdirSync, linkSync, unlinkSync, statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { hostname } from 'node:os';
import { dirname, basename, resolve, join } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { Inbox, fsyncDir, writeFileDurable, bootId, pidNs, sameLocal, selfStart, pidGone } from './a2a-inbox.mjs';

// Allowed values of a status() result: the lifecycle of one native harness turn, so every adapter reports the same vocabulary.
export const STATUSES = ['queued', 'started', 'running', 'completed', 'failed', 'unknown'];
// Allowed values of a reconcile() result: whether a delivery already has a native turn (found), provably none (absent), or cannot be told (unknown).
export const RECONCILE_RESULTS = ['found', 'absent', 'unknown'];
// The wake situations every adapter must declare a capability for (loaded, busy, unloaded, app closed).
export const CAPABILITY_KEYS = ['wake_loaded', 'wake_busy', 'wake_unloaded', 'wake_app_closed'];
// Allowed capability answers per wake situation: wakes it (yes), only queues the message (queue_only), or cannot (no).
export const CAPABILITY_VALUES = ['yes', 'queue_only', 'no'];
const REF = /^[A-Za-z0-9._:@/-]{1,300}$/;

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);

// Each validator returns an array of problems ([] = conforms).
// The stable submission key: delivery_ref, with message_ref accepted as an alias. '' when neither is usable.
/** Returns the stable submission key of a delivery (delivery_ref, with message_ref as an alias) or an empty string when neither is usable. */
export const deliveryRefOf = (a) => String((a && (a.delivery_ref ?? a.message_ref)) ?? '');
// Conformance check of submit() arguments (opaque identity/delivery_ref/prompt_ref, message_ref alias must agree); returns a list of problems, [] = valid.
export function validateSubmitArgs(a) {
  const e = []; if (!isObj(a)) return ['submit args must be an object'];
  for (const k of ['identity', 'prompt_ref']) if (typeof a[k] !== 'string' || !REF.test(a[k])) e.push(`${k} must be an opaque reference (no spaces/newlines/shell characters)`);
  const given = ['delivery_ref', 'message_ref'].filter((k) => a[k] !== undefined);
  if (!given.length) e.push('delivery_ref (or its alias message_ref) is required');
  for (const k of given) if (typeof a[k] !== 'string' || !REF.test(a[k])) e.push(`${k} must be an opaque reference (no spaces/newlines/shell characters)`);
  if (given.length === 2 && a.delivery_ref !== a.message_ref) e.push('delivery_ref and message_ref must be equal when both are given');
  return e;
}
const hasStr = (x) => typeof x === 'string' && x.length > 0;
// ONE reference rule for everything that can reach durable state: a native turn ref / queue receipt is a non-empty string of at most 300 characters
// without control characters. Used by the result validators (before anything is persisted) AND by the state loaders (after a restart).
/** Maximum length (300 chars) of any native turn ref or queue receipt, shared by result validators and state loaders so persisted refs stay bounded. */
export const MAX_REF = 300;
// The single reference rule for anything reaching durable state: non-empty string, <= MAX_REF chars, no control characters.
export const isRef = (x) => typeof x === 'string' && x.length > 0 && x.length <= MAX_REF && !/[\u0000-\u001f\u007f]/.test(x);
// -> array of problems for every SUPPLIED (!== undefined) reference field of `o`; a supplied-but-malformed one is a violation even when another ref is valid.
export const refProblems = (o, label = 'result') => ['native_turn_ref', 'queue_receipt'].filter((f) => o[f] !== undefined && !isRef(o[f])).map((f) => `${label}.${f} must be a non-empty string of at most ${MAX_REF} characters without control characters`);
// Conformance check of a submit() result (accepted/ambiguous/busy flags and refs); returns a list of problems, [] = valid.
export function validateSubmitResult(r) {
  const e = []; if (!isObj(r)) return ['submit result must be an object'];
  if (typeof r.accepted !== 'boolean') e.push('accepted must be boolean');
  if (r.ambiguous !== undefined && typeof r.ambiguous !== 'boolean') e.push('ambiguous must be boolean');
  e.push(...refProblems(r, 'submit result'));
  if (r.accepted === true && !isRef(r.native_turn_ref) && !isRef(r.queue_receipt)) e.push('accepted:true requires native_turn_ref or queue_receipt');
  if (r.accepted === true && r.ambiguous === true) e.push('accepted:true cannot be ambiguous');
  return e;
}
// Conformance check of a status() result against STATUSES and the reference rule; returns a list of problems, [] = valid.
export function validateStatusResult(r) {
  const e = []; if (!isObj(r)) return ['status result must be an object'];
  if (!STATUSES.includes(r.status)) e.push(`status must be one of ${STATUSES.join('|')}`);
  e.push(...refProblems(r, 'status result'));
  return e;
}
// Conformance check of a reconcile() result against RECONCILE_RESULTS and the reference rule; returns a list of problems, [] = valid.
export function validateReconcileResult(r) {
  const e = []; if (!isObj(r)) return ['reconcile result must be an object'];
  if (!RECONCILE_RESULTS.includes(r.result)) e.push(`result must be one of ${RECONCILE_RESULTS.join('|')}`);
  e.push(...refProblems(r, 'reconcile result'));
  if (r.result === 'found' && !isRef(r.native_turn_ref) && !(r.queued === true && isRef(r.queue_receipt))) e.push('found requires native_turn_ref, or {queued:true, queue_receipt}');
  return e;
}
// Conformance check that an adapter declares a valid capability value for every CAPABILITY_KEYS entry; returns a list of problems.
export function validateCapabilities(c) {
  const e = []; if (!isObj(c)) return ['capabilities must be an object'];
  for (const k of CAPABILITY_KEYS) if (!CAPABILITY_VALUES.includes(c[k])) e.push(`capabilities.${k} must be one of ${CAPABILITY_VALUES.join('|')}`);
  return e;
}
// Static shape check of an adapter object (methods exist). Behaviour is checked by running the conformance suite against it.
export function validateAdapter(a) {
  const e = []; if (!a || typeof a !== 'object') return ['adapter must be an object'];
  for (const m of ['submit', 'status', 'reconcile', 'capabilities']) if (typeof a[m] !== 'function') e.push(`missing method ${m}()`);
  return e;
}

// The ONE retry policy for submits. An ambiguous submit is reconciled before anything else; a resubmit is only ever done after a VERIFIED absence,
// at most once; `unknown` is surfaced, never retried. Returns { outcome, native_turn_ref?, submits, reason? } with outcome in
//   accepted | adopted | refused | busy | ambiguous
/** The one submit retry policy: an ambiguous submit is reconciled first, resubmitting at most once and only after verified absence, and unknown outcomes are surfaced rather than retried. */
export async function submitWithReconcile(adapter, args) {
  const bad = validateSubmitArgs(args); if (bad.length) throw new Error(`invalid submit args: ${bad.join('; ')}`);
  const dref = deliveryRefOf(args); const sargs = { ...args, delivery_ref: dref, message_ref: dref };
  let submits = 0;
  const call = async () => { submits++; const r = await adapter.submit(sargs); const p = validateSubmitResult(r); if (p.length) throw new Error(`adapter violated the contract: ${p.join('; ')}`); return r; };
  const refs = (x) => ({ ...(x.native_turn_ref ? { native_turn_ref: x.native_turn_ref } : {}), ...(x.queue_receipt ? { queue_receipt: x.queue_receipt } : {}) });
  let r = await call();
  for (let round = 0; ; round++) {
    if (r.accepted) return { outcome: round ? 'adopted-resubmit' : 'accepted', ...refs(r), submits };
    if (!r.ambiguous) return { outcome: r.busy ? 'busy' : 'refused', submits, reason: r.error };
    const rc = await adapter.reconcile({ identity: args.identity, delivery_ref: dref, message_ref: dref });
    const p = validateReconcileResult(rc); if (p.length) throw new Error(`adapter violated the contract: ${p.join('; ')}`);
    if (rc.result === 'found') return { outcome: 'adopted', ...refs(rc), ...(rc.queued ? { queued: true } : {}), submits };
    if (rc.result === 'unknown' || round >= 1) return { outcome: 'ambiguous', submits, reason: rc.result === 'unknown' ? 'reconcile could not prove absence' : 'second ambiguous submit' };
    r = await call();   // verified absent: exactly one more attempt
  }
}

// DURABLE submission for adapters that do not persist their own state (every contract adapter other than the legacy shim): the same policy as
// submitWithReconcile, but the INTENT is saved BEFORE the harness is called and every outcome after it, in `state` ({load(): object|null, save(object)};
// records hold refs and states only, never message text), keyed by delivery_ref. After a crash/restart:
//   * `accepted` record  -> returned as is (duplicate delivery, no call to the harness at all)
//   * `intent`/`ambiguous` record (the call may have reached the harness, the response may be lost) -> reconcile FIRST: found (native turn OR queue receipt)
//     adopts it, unknown surfaces `ambiguous`, absent allows exactly ONE resubmit (recorded, so a second crash cannot earn a third attempt).
// Outcomes: accepted | adopted | refused | busy | ambiguous | in_progress (another claimant holds the delivery; nothing submitted) (+ native_turn_ref / queue_receipt / queued, submits).
//
// CONCURRENCY. Two layers, and they guarantee different things:
//   * Within ONE state object, calls for the same delivery_ref are serialized (an in-flight map): concurrent calls produce ONE harness submit.
//   * Across state objects / PROCESSES sharing one file, `fileState(file)` supplies `claim(delivery_ref)`: a durable per-delivery claim (a link()-published
//     claim file with owner pid + start token + host/boot/pidns + lease) held from BEFORE the intent is written until the outcome is recorded, so reconcile
//     -> submit -> record is one critical section per delivery_ref. A second claimant waits (bounded) and then re-reads the record; if the holder is still
//     running it gets outcome `in_progress` and NEVER submits. A claim whose owner process is gone (same host/boot/pidns) is stolen under an Inbox lock
//     (serialized, re-verified); an owner on another host/namespace only after its lease expires. A hung-but-alive owner keeps its claim (the safe direction).
//   * A plain {load, save} (or {load, save, update} without claim) is SINGLE-PROCESS ONLY: two processes can both reconcile and both submit.
//   Every write is a read-modify-write of the CURRENT map (never a map loaded before an await).
const INFLIGHT = new WeakMap();   // state object -> Map(delivery_ref -> promise)
const serialized = async (state, dref, fn) => {
  let m = INFLIGHT.get(state); if (!m) { m = new Map(); INFLIGHT.set(state, m); }
  while (m.has(dref)) { try { await m.get(dref); } catch { /* the holder failed; we run next */ } }
  const p = (async () => fn())(); m.set(dref, p);
  try { return await p; } finally { if (m.get(dref) === p) m.delete(dref); }
};
// read-modify-write of the CURRENT map: fn(map) mutates it in place and its return value is passed through
// `fence` ({dref, token, holds}) makes the write conditional on OUR claim: atomic in fileState (checked under the claim lock); for a state without a locked
// update() it is a check immediately before the write (single-process states only, where no other claimant exists).
const mutate = (state, fn, fence = null) => {
  if (typeof state.update === 'function') return state.update(fn, fence && fence.token ? { dref: fence.dref, token: fence.token } : null);
  if (fence && typeof fence.holds === 'function' && !fence.holds()) throw claimLost(fence.dref);
  const o = topLevel(state.load()); const r = fn(o); state.save(o); return r;
};
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
// The top level of a loaded state: absent (undefined/null) is an empty map; ANYTHING else that is not a plain object (array, false, 0, "", a string) is damage, never "absent".
const topLevel = (o) => { if (o === undefined || o === null) return {}; if (!isObj(o)) throw Object.assign(new Error('durable state is malformed (the top level is not a JSON object); nothing was treated as absent: repair or remove it'), { code: 'E_STATE_CORRUPT' }); return o; };
const peek = (state) => topLevel(state.load());
const REC_STATES = ['intent', 'ambiguous', 'accepted'];
// ONE rule for a persisted record, used by the file validator AND by durableSubmit/durableObserve on any state object (a plain {load, save} included).
// An ACCEPTED record is what suppresses a delivery as a duplicate, so it must prove an acceptance exactly like an accepted submit result does: a turn ref or a queue receipt.
/** Single validation rule for one persisted record, requiring an accepted record to prove acceptance with a turn ref or queue receipt because it suppresses duplicate delivery. */
export function durableRecordProblem(k, v) {
  if (!isObj(v)) return `record "${String(k).slice(0, 24)}" is not an object`;
  if (!REC_STATES.includes(v.state)) return `record "${String(k).slice(0, 24)}" has an unknown state`;
  for (const f of ['native_turn_ref', 'queue_receipt']) if (v[f] !== undefined && !isRef(v[f])) return `record "${String(k).slice(0, 24)}" has a malformed ${f}`;
  if (v.state === 'accepted' && !isRef(v.native_turn_ref) && !isRef(v.queue_receipt)) return `record "${String(k).slice(0, 24)}" is accepted but carries neither a native_turn_ref nor a queue_receipt`;
  return null;
}
// Shape of a durable-submission state file: a plain object of delivery_ref -> { state: intent|ambiguous|accepted, refs as strings }. -> null if fine, else why not.
export function durableStateProblem(o) {
  if (!isObj(o)) return 'the file is not a JSON object';
  for (const [k, v] of Object.entries(o)) { const p = durableRecordProblem(k, v); if (p) return p; }
  return null;
}
const corruptRecord = (dref, why) => Object.assign(new Error(`durable record for delivery ${String(dref).slice(0, 12)} is malformed (${why}); it was NOT treated as a completed delivery: repair or remove it`), { code: 'E_STATE_CORRUPT' });
const claimLost = (dref) => Object.assign(new Error(`the claim on delivery ${String(dref).slice(0, 12)} is no longer ours (another submitter took it over)`), { code: 'E_CLAIM_LOST' });
const sleepAsync = (ms) => new Promise((r) => setTimeout(r, ms));
// A state store shared safely between PROCESSES: every update() holds a lock and replaces the file atomically (tmp + fsync + rename + parent-directory
// fsync, so a published intent survives a machine crash); claim() is the per-delivery ownership claim durableSubmit holds across a whole attempt.
// A file that exists but is not the expected shape (corrupt JSON, array, scalar, malformed record) is NEVER treated as empty: a copy is kept as
// `<file>.corrupt-<ts>-<hash>` and every read/update throws E_STATE_CORRUPT until the operator repairs or removes the file. Only a truly ABSENT file is empty.
/** Default 10-minute harness-turn timeout of legacyShim, which also sets the floor for the durable claim lease. */
export const SHIM_DEFAULT_TIMEOUT_MS = 600000;                       // legacyShim's default harness-turn timeout
// The claim lease must outlive ANY single submit (heartbeats renew it while one runs, but a holder on another host is judged by the lease alone): 5 min above the shim default.
export const DEFAULT_CLAIM_LEASE_MS = SHIM_DEFAULT_TIMEOUT_MS + 300000;
// Durable single-file state store (atomic, fsync'd, lock-guarded, with per-delivery claim leases) backing durableSubmit; corrupt files fail closed, never read as empty.
export function fileState(file, { validate = durableStateProblem, claimLeaseMs = DEFAULT_CLAIM_LEASE_MS, liveHolderStaleMs = 300000, heartbeatMs = 5000 } = {}) {
  const dir = dirname(resolve(file)); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const ib = new Inbox(join(dir, `.${basename(file)}.lockroot`));
  const preserved = new Set();
  const read = () => {
    let raw; try { raw = readFileSync(file, 'utf-8'); } catch (e) { if (e.code === 'ENOENT') return {}; throw e; }
    let j; let why = null; try { j = JSON.parse(raw); } catch { why = 'the file is not valid JSON'; }
    if (!why) why = validate(j);
    if (!why) return j;
    const h = createHash('sha256').update(raw).digest('hex').slice(0, 8);
    if (!preserved.has(h)) {
      const keep = `${file}.corrupt-${Date.now()}-${h}`;
      try { writeFileDurable(keep, raw); fsyncDir(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      preserved.add(h);
    }
    throw Object.assign(new Error(`durable state file ${file} is corrupt (${why}); it was NOT overwritten (a copy is kept next to it as .corrupt-*): repair it, or remove it to start empty`), { code: 'E_STATE_CORRUPT' });
  };
  const write = (o) => {
    const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`; writeFileDurable(tmp, JSON.stringify(o));
    renameSync(tmp, file); fsyncDir(dir);   // FAIL-CLOSED by design (unlike identity/answer files): a failing directory fsync throws, so an intent whose durability is unproven is never followed by a harness call
  };
  // ---- per-delivery ownership claim ----
  const claimPath = (dref) => join(dir, `.${basename(file)}.claim.${createHash('sha256').update(dref).digest('hex').slice(0, 32)}`);
  const claimLock = (dref) => `claim-${createHash('sha256').update(dref).digest('hex').slice(0, 32)}`;
  const readClaim = (cp) => { try { const c = JSON.parse(readFileSync(cp, 'utf-8')); return isObj(c) ? c : null; } catch { return null; } };
  // Is this claim's holder demonstrably gone? Renewal-aware: a holder heartbeats (`beat` counter + `at`), so a LIVE holder with a fresh heartbeat is never
  // stolen. Same host/boot/pidns: a dead (or, on Linux, reused) pid is stale at once; a pid that still LOOKS alive (macOS has no start-token, so a reused
  // pid is indistinguishable) is stale only when the claim has not changed for liveHolderStaleMs of MONOTONIC time as observed by this handle (clock-free,
  // same rule as Inbox.withLock). Another host/namespace: only when its last renewal is older than its lease (wall clock; the lease outlives any submit).
  const watchedClaims = new Map();
  const unchangedFor = (cp, c) => {
    const key = `${c.token}:${c.beat || 0}`; const seen = watchedClaims.get(cp);
    if (!seen || seen.key !== key) { if (watchedClaims.size > 256) watchedClaims.delete(watchedClaims.keys().next().value); watchedClaims.set(cp, { key, mono: performance.now() }); return 0; }
    return performance.now() - seen.mono;
  };
  const claimStale = (cp, c) => {
    if (!c) { try { return Date.now() - statSync(cp).mtimeMs > 10000; } catch { return false; } }   // link() publishes complete files: an unreadable claim is damage, reclaimed once it is old
    if (sameLocal(c)) return pidGone(c.pid, c.st) || unchangedFor(cp, c) > liveHolderStaleMs;
    return Date.now() - Number(c.at) > Number(c.leaseMs || claimLeaseMs);
  };
  const tryClaim = (dref) => {
    const cp = claimPath(dref); const token = randomBytes(8).toString('hex');
    const me = { pid: process.pid, host: hostname(), boot: bootId(), pidns: pidNs(), st: selfStart(), token, at: Date.now(), beat: 0, leaseMs: claimLeaseMs };
    const tmp = `${cp}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`; writeFileDurable(tmp, JSON.stringify(me));
    const publish = () => { try { linkSync(tmp, cp); } catch (e) { if (e.code === 'EEXIST') return false; throw e; } try { fsyncDir(dir); } catch { /* the claim EXISTS: a failed directory fsync must not strand it unreleased (durability warning only) */ } return true; };
    try {
      if (publish()) return { ok: true, token };
      // held: judged and (if its owner is provably gone) removed under the per-claim lock, re-verified there against the very claim we judged
      return ib.withLock(claimLock(dref), () => {
        const cur = readClaim(cp); if (!claimStale(cp, cur)) return { ok: false, holder: cur };
        const again = readClaim(cp); if ((again && again.token) !== (cur && cur.token)) return { ok: false, holder: again };
        try { unlinkSync(cp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
        return publish() ? { ok: true, token } : { ok: false, holder: readClaim(cp) };
      });
    } finally { try { unlinkSync(tmp); } catch {} }
  };
  const release = (dref, token) => ib.withLock(claimLock(dref), () => { const cp = claimPath(dref); const cur = readClaim(cp); if (cur && cur.token === token) { unlinkSync(cp); try { fsyncDir(dir); } catch { /* released; durability warning only */ } } });   // only our own claim, never one stolen after our lease lapsed
  // Heartbeat: under the claim lock, verify the claim is still OURS and stamp a new `beat`/`at` (atomic replace). false = it is not ours any more.
  const renew = (dref, token) => ib.withLock(claimLock(dref), () => {
    const cp = claimPath(dref); const cur = readClaim(cp); if (!cur || cur.token !== token) return false;
    const tmp = `${cp}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`; writeFileDurable(tmp, JSON.stringify({ ...cur, at: Date.now(), beat: (cur.beat || 0) + 1 }));
    renameSync(tmp, cp); return true;
  });
  const holds = (dref, token) => { const cur = readClaim(claimPath(dref)); return !!(cur && cur.token === token); };
  const claim = async (dref, { waitMs = 5000 } = {}) => {
    const until = Date.now() + waitMs;
    for (;;) {
      const r = tryClaim(dref);
      if (r.ok) return { ok: true, token: r.token, fence: { dref, token: r.token }, release: () => release(dref, r.token), renew: () => renew(dref, r.token), holds: () => holds(dref, r.token) };
      if (Date.now() >= until) return { ok: false, holder: r.holder ? { pid: r.holder.pid, host: r.holder.host } : null };
      await sleepAsync(25);
    }
  };
  // update(fn, fence?): with a `fence` ({dref, token}) the write happens ONLY while that claim token is still the delivery's claim, checked while holding the claim
  // lock (a steal needs the same lock), so a holder whose claim was taken over can never write over the new owner's record (E_CLAIM_LOST).
  const update = (fn, fence = null) => ib.withLock('state', () => {
    const run = () => { const o = read(); const r = fn(o); write(o); return r; };
    if (!fence) return run();
    return ib.withLock(claimLock(fence.dref), () => { if (readClaim(claimPath(fence.dref))?.token !== fence.token) throw claimLost(fence.dref); return run(); });
  });
  return { load: () => read(), save: (o) => ib.withLock('state', () => write(o)), update, claim, heartbeatMs };
}
// Submit a delivery through an adapter with crash-safe, never-blind-resubmit semantics: record intent, claim, submit, then reconcile an ambiguous outcome.
export async function durableSubmit(adapter, args, state) {
  const bad = validateSubmitArgs(args); if (bad.length) throw new Error(`invalid submit args: ${bad.join('; ')}`);
  const dref = deliveryRefOf(args);
  return serialized(state, dref, async () => {
    if (typeof state.claim !== 'function') return durableSubmitOnce(adapter, args, state, dref, null);   // single-process state: the in-flight map above is the only guard
    const c = await state.claim(dref);
    if (!c.ok) return { outcome: 'in_progress', submits: 0, reason: `another submitter holds delivery ${dref.slice(0, 12)}${c.holder?.pid ? ` (pid ${c.holder.pid})` : ''}: not submitting; retry later` };
    // HEARTBEAT + FENCE. While the attempt runs the claim is renewed (a live holder with a fresh heartbeat is never stolen), and EVERY state write after the claim is
    // conditional on the claim token still being ours (fileState checks it under the claim lock). The same check is handed to the adapter as `ctx.holds()` so it can
    // refuse to start the irreversible harness call if the claim was taken over while it was paused. A holder that lost its claim submits nothing more and
    // overwrites nothing: it returns `ambiguous` and the new owner's record stays authoritative.
    let lost = false; let hb = null;
    const beatMs = Math.max(50, Number(state.heartbeatMs) || 5000);
    if (typeof c.renew === 'function') { hb = setInterval(() => { try { if (c.renew() === false) lost = true; } catch { /* lock timeout: not a loss; holds() below is the authority */ } }, beatMs); hb.unref?.(); }
    const holds = () => !lost && (typeof c.holds !== 'function' || c.holds());
    const fence = { dref, token: c.token, holds };
    let res; let err = null;
    try { res = await durableSubmitOnce(adapter, args, state, dref, fence); } catch (e) { err = e; }   // the record is re-read INSIDE the claim: a holder that finished is a duplicate, one that died left an intent to reconcile
    if (hb) clearInterval(hb);
    try { c.release(); } catch (e) { err = err || e; }
    if (err && err.code === 'E_CLAIM_LOST') return { outcome: 'ambiguous', submits: err.submits || 0, reason: 'claim lost: another submitter took over this delivery while it was being submitted; its record is authoritative and was not touched' };
    if (err) throw err;
    return res;
  });
}
async function durableSubmitOnce(adapter, args, state, dref, fence) {
  const sargs = { ...args, delivery_ref: dref, message_ref: dref };
  const put = (rec) => mutate(state, (o) => { if (rec) o[dref] = rec; else delete o[dref]; }, fence);
  const refsOf = (x) => ({ ...(x.native_turn_ref ? { native_turn_ref: x.native_turn_ref } : {}), ...(x.queue_receipt ? { queue_receipt: x.queue_receipt } : {}) });
  const m0 = peek(state); let rec = hasOwn(m0, dref) ? m0[dref] : null; let submits = 0;
  if (hasOwn(m0, dref)) { const why = durableRecordProblem(dref, m0[dref]); if (why) throw corruptRecord(dref, why); }   // null/false/0/"" are EXISTING malformed records, never "absent"   // a malformed record NEVER suppresses (or triggers) a delivery
  if (rec && rec.state === 'accepted') return { outcome: 'accepted', ...refsOf(rec), submits: 0, duplicate: true };
  let resubmitted = !!(rec && rec.resubmitted);
  const reconcile = async () => { const rc = await adapter.reconcile({ identity: args.identity, delivery_ref: dref, message_ref: dref }); const p = validateReconcileResult(rc); if (p.length) throw new Error(`adapter violated the contract: ${p.join('; ')}`); return rc; };
  const adopt = (rc) => { put({ state: 'accepted', ...refsOf(rc), adopted: true, ...(rc.queued ? { queued: true } : {}), at: new Date().toISOString() }); return { outcome: 'adopted', ...refsOf(rc), ...(rc.queued ? { queued: true } : {}), submits }; };
  // after any await that can outlast the lease: a holder that lost its claim does nothing more (it never reaches put/submit with a stale view)
  const stillOurs = () => { if (fence && !fence.holds()) throw Object.assign(claimLost(dref), { submits }); };
  if (rec) {                                                  // an earlier attempt may have reached the harness: reconcile before anything else
    const rc = await reconcile(); stillOurs();
    if (rc.result === 'found') return adopt(rc);
    if (rc.result === 'unknown') return { outcome: 'ambiguous', submits, reason: 'reconcile could not prove absence' };
    if (resubmitted) return { outcome: 'ambiguous', submits, reason: 'second ambiguous submit' };     // verified absent, but the one allowed resubmit was already spent
    resubmitted = true;                                       // verified absent: the attempt below IS the one allowed resubmit (recorded in its intent)
  }
  for (;;) {
    stillOurs();
    put({ state: 'intent', at: new Date().toISOString(), ...(resubmitted ? { resubmitted: true } : {}) });   // durable BEFORE the harness can accept (fenced: throws E_CLAIM_LOST if we no longer own the delivery)
    submits++; const r = await adapter.submit(sargs, { holds: () => (fence ? fence.holds() : true) });          // a throw leaves the intent: the next call reconciles first
    const p = validateSubmitResult(r); if (p.length) throw new Error(`adapter violated the contract: ${p.join('; ')}`);
    stillOurs();                                              // the submit may have outlived the claim: never record over the new owner's record
    if (r.accepted) { put({ state: 'accepted', ...refsOf(r), at: new Date().toISOString() }); return { outcome: resubmitted ? 'adopted-resubmit' : 'accepted', ...refsOf(r), submits }; }
    if (!r.ambiguous) { put(null); return { outcome: r.busy ? 'busy' : 'refused', submits, reason: r.error }; }   // definite refusal: nothing exists, nothing to remember
    put({ state: 'ambiguous', at: new Date().toISOString(), ...(resubmitted ? { resubmitted: true } : {}) });
    const rc = await reconcile(); stillOurs();
    if (rc.result === 'found') return adopt(rc);
    if (rc.result === 'unknown' || resubmitted) return { outcome: 'ambiguous', submits, reason: rc.result === 'unknown' ? 'reconcile could not prove absence' : 'second ambiguous submit' };
    resubmitted = true;                                        // verified absent: exactly one more attempt
  }
}
// Observe a durable submission later: a queue receipt becomes a native_turn_ref once the harness reports the turn (persisted, so a restart keeps it).
// The record is RE-READ after the (slow) status call and merged under the state's serialization: another delivery's record is never overwritten or
// resurrected from a map loaded before the await.
/** Later observation of a durable submission that upgrades a queue receipt to a persisted native_turn_ref, re-reading the record after the slow status call so concurrent records are never clobbered. */
export async function durableObserve(adapter, args, state) {
  const dref = deliveryRefOf(args);
  return serialized(state, dref, async () => {
    const m0 = peek(state); const exists = hasOwn(m0, dref); const rec = exists ? m0[dref] : undefined;
    if (exists) { const why = durableRecordProblem(dref, rec); if (why) throw corruptRecord(dref, why); }
    if (!exists || rec.state !== 'accepted') return { status: 'unknown' };
    const st = await adapter.status(rec.native_turn_ref ? { native_turn_ref: rec.native_turn_ref } : { queue_receipt: rec.queue_receipt });
    const p = validateStatusResult(st); if (p.length) throw new Error(`adapter violated the contract: ${p.join('; ')}`);
    if (!rec.native_turn_ref && st.native_turn_ref) mutate(state, (o) => { const cur = o[dref]; if (cur && cur.state === 'accepted' && !cur.native_turn_ref) o[dref] = { ...cur, native_turn_ref: st.native_turn_ref }; });
    return st;
  });
}

// (Legacy adapters never queue: the shim always answers with a native_turn_ref; status({queue_receipt}) is `unknown` for it.)
// Thin shim: exposes the existing worker adapters (ClaudeAdapter, CodexAdapter, SessionAdapter) through the contract without changing them.
// `prompt_ref` is a file the shim reads (the legacy adapters take the prompt text on stdin / via the prompt store, never on argv).
// `ctx.session` is the harness session record ({sessionId|threadId, created}); legacy adapters are synchronous per turn, so the shim keeps the
// per-message result and serves it from status().
//
// ONE SHIM = ONE IDENTITY. The legacy adapters wrap one harness session that belongs to one profile, so the shim binds to the first `identity`
// it sees (or `identity:` in the options) and REFUSES every call for another one (submit -> definite refusal, reconcile -> unknown): a second
// identity's identical message_ref can never be answered with the first one's turn. Identities compare by their 8-hex prefix.
//
// Idempotency, ambiguity and adoption are remembered per message_ref: an ambiguous/unknown submit stays "unresolved" until a reconcile proves
// found (adopted: every later submit returns that turn, runTurn is never called again) or absent (one retry allowed); an unresolved message is
// NEVER blindly re-run. PERSISTENCE: pass `state: { load(): object|null, save(object) }` and the whole map (identity, turns without payloads,
// unresolved set) survives a restart; without it that memory is IN-MEMORY ONLY and a restarted shim has forgotten (a restarted worker then relies on
// the ledger + adapter.reconcile, exactly like the legacy worker does).
const id8Of = (x) => String(x || '').toLowerCase().slice(0, 8);
// Adapts a legacy runTurn-style adapter to the submit/status/reconcile/capabilities contract; remembers turns and never blindly re-runs an unresolved message.
export function legacyShim(adapter, { readFile, session: initialSession, markerFor, timeoutMs = 600000, caps, identity: boundIdentity, state, nativeRef = null, refreshMs = 1000 } = {}) {
  let session = initialSession; const turns = new Map(); const inflight = new Map(); const unresolved = new Map();   // message_ref -> turn record / promise / 'ambiguous'
  let bound = boundIdentity ? id8Of(boundIdentity) : null;
  let provisioning = null; let execTail = Promise.resolve();   // single in-flight provision; FIFO execution slots (one native turn at a time per shim = per harness session)
  let closed = false; const waiting = new Set();
  const CLOSED = () => Object.assign(new Error('shim_closed'), { code: 'E_SHIM_CLOSED' });
  const closedRefusal = () => ({ accepted: false, error: 'shim_closed: the adapter shim was closed before the harness was called; nothing was run' });
  // a waiter that is still queued when close() runs is rejected (and its slot passed on); one that already holds the slot re-checks `closed` before calling the harness
  const takeExec = () => {
    let release; const mine = new Promise((r) => { release = r; }); const prev = execTail; execTail = prev.then(() => mine);
    return new Promise((resolve, reject) => { const w = { reject: (e) => { release(); reject(e); } }; waiting.add(w); prev.then(() => { if (waiting.delete(w)) resolve(release); }); });
  };
  if (state) {
    const st = state.load();
    const SHIM_KEYS = ['identity', 'turns', 'unresolved', 'native_ref', 'session'];
    if (st !== undefined && st !== null) {
      const top = (why) => Object.assign(new Error(`persisted shim state is malformed (${why}); nothing was treated as absent: repair or remove it`), { code: 'E_STATE_CORRUPT' });
      if (!isObj(st)) throw top('the top level is not an object');
      for (const k of Object.keys(st)) if (!SHIM_KEYS.includes(k)) throw top(`unexpected key "${String(k).slice(0, 24)}"`);
      if (hasOwn(st, 'identity') && st.identity !== null && typeof st.identity !== 'string') throw top('identity is not a string');
      if (hasOwn(st, 'native_ref') && st.native_ref !== null && typeof st.native_ref !== 'string') throw top('native_ref is not a string');
      if (hasOwn(st, 'session') && !isObj(st.session)) throw top('session is not an object');
      if (st.identity) { if (bound && bound !== st.identity) throw new Error(`persisted shim state belongs to identity ${st.identity}, not ${bound}`); bound = st.identity; }
      // an EXISTING malformed entry (null/false/0/"" included) is never "absent": same E_STATE_CORRUPT as durableSubmit/durableObserve
      const bad = (why) => Object.assign(new Error(`persisted shim state is malformed (${why}); nothing was treated as absent: repair or remove it`), { code: 'E_STATE_CORRUPT' });
      for (const f of ['turns', 'unresolved']) if (hasOwn(st, f) && !isObj(st[f])) throw bad(`${f} is not an object`);
      for (const [k, v] of Object.entries(st.turns || {})) {
        if (!isObj(v) || !isRef(v.ref)) throw bad(`turn "${String(k).slice(0, 24)}" has no valid ref`);
        if (v.started !== undefined && typeof v.started !== 'boolean') throw bad(`turn "${String(k).slice(0, 24)}" has a malformed started flag`);
        if (v.adopted !== undefined && typeof v.adopted !== 'boolean') throw bad(`turn "${String(k).slice(0, 24)}" has a malformed adopted flag`);
        if (v.final !== undefined && v.final !== null && (!isObj(v.final) || typeof v.final.status !== 'string' || !v.final.status)) throw bad(`turn "${String(k).slice(0, 24)}" has a malformed final`);
      }
      // an unresolved value is an intent object, or (older formats) the bare marker `true` / a non-empty string; false/0/''/null/arrays are damage, never "absent"
      for (const [k, v] of Object.entries(st.unresolved || {})) {
        const ok = isObj(v) ? (v.exec === undefined || (isObj(v.exec) && isObj(v.exec.session))) : (v === true || (typeof v === 'string' && v.length > 0));
        if (!ok) throw bad(`unresolved "${String(k).slice(0, 24)}"`);
      }
      for (const [k, v] of Object.entries(st.turns || {})) turns.set(k, { ref: v.ref, started: !!v.started, final: v.final ? { status: v.final.status } : null, adopted: !!v.adopted, msg: k });
      for (const [k, v] of Object.entries(st.unresolved || {})) unresolved.set(k, v);   // value: { intent|ambiguous: true, at, exec: { owner, session } } (an older string/bare value has no exec: unverifiable)
      // the persisted harness session belongs to the NATIVE session that provisioned it (not only to the identity): another owner never resumes it
      if (!session && st.session && typeof st.session === 'object' && (st.native_ref || null) === (nativeRef || null)) session = st.session;
    }
  }
  const persist = () => {
    if (!state) return;
    state.save({ identity: bound, turns: Object.fromEntries([...turns].map(([k, t]) => [k, { ref: t.ref, started: t.started, final: t.final ? { status: t.final.status } : null, adopted: !!t.adopted }])), unresolved: Object.fromEntries(unresolved), native_ref: nativeRef || null, ...(session ? { session } : {}) });
  };
  const bindOrRefuse = (identity) => { const i = id8Of(identity); if (!i) return false; if (!bound) { bound = i; persist(); return true; } return bound === i; };
  const toStatus = (t) => (t.final ? (t.final.status === 'completed' ? { status: 'completed' } : t.final.status === 'needs_approval' ? { status: 'failed', detail: 'needs_approval' } : { status: 'failed', detail: t.final.status }) : { status: t.started ? 'started' : 'queued' });
  const adopt = (message_ref, ref0, done = null) => { const ref = isRef(ref0) ? ref0 : message_ref; turns.set(message_ref, { ref, started: true, final: done, adopted: true, msg: message_ref }); unresolved.delete(message_ref); persist(); return { result: 'found', native_turn_ref: ref }; };
  const doReconcile = async (message_ref, fromSubmit = false) => {
    if (turns.has(message_ref)) return { result: 'found', native_turn_ref: turns.get(message_ref).ref };
    // An unresolved record is reconciled against the session it was EXECUTED in (recorded at intent, with the native owner that provisioned it): absence in
    // the CURRENT session proves nothing about it (owner B's fresh session never contained owner A's run). If that session belongs to another owner than
    // this shim's, or was never recorded, it cannot be queried here: unknown (ambiguous), never absent.
    let sess = session || {};
    if (unresolved.has(message_ref)) {
      const u = unresolved.get(message_ref); const ex = u && typeof u === 'object' ? u.exec : null;
      if (!ex || !ex.session || (ex.owner || null) !== (nativeRef || null)) return { result: 'unknown' };
      sess = ex.session;
    }
    const seenIntent = unresolved.get(message_ref);   // the EXACT intent this question is about (compare-and-delete below, never a blind delete)
    let rc; try { rc = await adapter.reconcile({ marker: markerFor ? markerFor(message_ref) : message_ref, msgId: message_ref, session: sess }); } catch { return { result: 'unknown' }; }
    // A PUBLIC reconcile that started before a submit took the reservation must not act on a verdict that predates that submit's intent: its absence query may
    // have run before the harness got the message, and the intent it would delete now protects the in-flight run (a crash would then execute M again).
    if (!fromSubmit && inflight.has(message_ref)) return { result: 'unknown' };
    if (!fromSubmit && turns.has(message_ref)) return { result: 'found', native_turn_ref: turns.get(message_ref).ref };   // a submit completed during the await
    if (rc && rc.found) return adopt(message_ref, rc.turnId || message_ref, rc.completed === true ? { status: 'completed' } : null);   // observed completion is preserved on adoption                       // adopted: remembered, so a duplicate submit can never run it again
    if (rc && rc.found === false && rc.verified === true) { if (unresolved.has(message_ref) && unresolved.get(message_ref) === seenIntent) { unresolved.delete(message_ref); persist(); } else if (unresolved.has(message_ref)) return { result: 'unknown' }; return { result: 'absent' }; }   // a NEWER intent (written during the await) is never deleted by this older verdict
    return { result: 'unknown' };
  };
  return {
    name: adapter.name,
    async submit(args0, ctx = {}) {
      const holds = ctx && typeof ctx.holds === 'function' ? ctx.holds : () => true;   // the caller's claim fence (durableSubmit): checked right before anything irreversible
      const extra = ctx && typeof ctx.guard === 'function' ? ctx.guard : null;          // optional caller guard (binding, owner/epoch, ...): same rule
      // ONE guard handed to the wrapped adapter, which calls it synchronously at ITS irreversible boundary (turn/start, child prompt write, prompt publish): claim + caller guard
      // (the shim's own closed state is part of it: a close() that lands while an adapter is still initialising its server/child makes the adapter's boundary check refuse)
      const guard = () => { try { return !closed && holds() === true && (!extra || extra() === true); } catch { return false; } };
      const { identity, prompt_ref } = args0 || {}; const bad = validateSubmitArgs(args0); if (bad.length) return { accepted: false, error: bad.join('; ') };
      if (closed) return closedRefusal();
      const message_ref = deliveryRefOf(args0);   // delivery_ref is THE key (message_ref is its alias): dedup, intent and reconcile all use it
      if (!bindOrRefuse(identity)) return { accepted: false, error: 'identity_mismatch: this adapter instance serves another identity' };
      const settled = () => (turns.has(message_ref) ? { accepted: true, native_turn_ref: turns.get(message_ref).ref } : null);   // idempotent: no second turn
      let s = settled(); if (s) return s;
      // ONE reservation covers the WHOLE reconcile + (re)submit sequence and is taken before the first await, so a concurrent duplicate can never
      // start a second run: it waits for the holder and then re-checks (it never runs the message itself; an unresolved outcome stays ambiguous).
      if (inflight.has(message_ref)) {
        let r1 = null; try { r1 = await inflight.get(message_ref); } catch { /* the holder threw: unresolved */ }
        // a DEFINITE refusal of the first attempt (busy / spawn_failed: the model never saw it) is passed through, not blurred into "ambiguous"
        return settled() || (r1 && r1.accepted === false && !r1.ambiguous ? r1 : { accepted: false, ambiguous: true, error: 'concurrent_attempt_unresolved' });
      }
      const p = (async () => {
        if (unresolved.has(message_ref)) {                                                                            // an earlier attempt may have run: reconcile BEFORE any new turn
          const rc = await doReconcile(message_ref, true);
          if (rc.result === 'found') return { accepted: true, native_turn_ref: rc.native_turn_ref };
          if (rc.result === 'unknown') return { accepted: false, ambiguous: true, error: 'unresolved_earlier_attempt' };
          const again = settled(); if (again) return again;                                                            // re-check after the await
        }
        // An adapter that cannot run two turns in one harness session at once (everything but an `async` pointer adapter) takes a SESSION-WIDE execution slot
        // (waiters run in order, one native turn at a time); provisioning is a single in-flight promise, so two different deliveries on a fresh shim create ONE
        // native session, never two.
        let slot = null;
        if (adapter.async !== true) { try { slot = await takeExec(); } catch (e) { if (e && e.code === 'E_SHIM_CLOSED') return closedRefusal(); throw e; } }
        try {
        if (closed) return closedRefusal();
        const again1 = settled(); if (again1) return again1;
        if (!session) {
          if (!provisioning) {
            // started on a microtask and cleared from a finally that runs AFTER the assignment: a synchronous throw from provision() can never leave its rejection cached
            let pp = null;
            pp = Promise.resolve().then(async () => { const ns = await adapter.provision(null); if (!session) { session = ns; persist(); } }).finally(() => { if (provisioning === pp) provisioning = null; });
            provisioning = pp;
          }
          await provisioning;
        }
        if (!session) return { accepted: false, error: 'provision_failed: the adapter returned no session' };
        const again2 = settled(); if (again2) return again2;
        let prompt; try { prompt = readFile(prompt_ref); } catch (e) { return { accepted: false, error: `cannot read prompt_ref: ${e.code || e.message}` }; }
        const t = { ref: null, started: false, final: null, msg: message_ref };
        if (closed) return closedRefusal();
        if (!guard()) return { accepted: false, error: 'claim_lost: the delivery claim was taken over before the harness was called; nothing was run' };
        // the INTENT (and the session it will run in) is durable BEFORE the harness can accept the turn: a crash anywhere after this point leaves an
        // unresolved record, so the next submit of this message reconciles first instead of running it again
        const myIntent = { intent: true, at: new Date().toISOString(), exec: { owner: nativeRef || null, session: { ...session } } };
        unresolved.set(message_ref, myIntent);
        // the harness has NOT been invoked until runTurn below: a throw or refusal up to there never leaves an intent that nothing will ever resolve (compare-and-delete of THIS attempt only)
        const clearOwnIntent = () => { if (unresolved.get(message_ref) === myIntent) unresolved.delete(message_ref); };
        try { persist(); } catch (e) { clearOwnIntent(); throw e; }
        if (closed || !guard()) { clearOwnIntent(); persist(); return closed ? closedRefusal() : { accepted: false, error: 'claim_lost: the delivery claim was taken over while the intent was recorded; nothing was run' }; }
        const res = await adapter.runTurn({ guard, prompt, session, msgId: message_ref, timeoutMs, onSpawn: () => {}, onStarted: (h) => { t.started = true; t.ref = t.ref || h.turnId || h.threadId || message_ref; } });
        if (!res || typeof res !== 'object' || typeof res.status !== 'string' || !res.status) { unresolved.set(message_ref, { ...(unresolved.get(message_ref) || {}), ambiguous: true }); persist(); return { accepted: false, ambiguous: true, error: 'adapter_returned_no_status' }; }   // the harness WAS invoked: unresolved, never a persisted final the loader would reject
        if (res.session) { session = res.session; persist(); }
        t.ref = res.turnId || t.ref || res.threadId || message_ref;
        if (!isRef(t.ref)) t.ref = message_ref;   // never persist a reference the loader would reject
        if (res.status === 'pending') { t.started = true; turns.set(message_ref, t); unresolved.delete(message_ref); persist(); return { accepted: true, native_turn_ref: t.ref }; }       // session adapter: pointer landed, answer awaited elsewhere
        if (res.status === 'spawn_failed' || (res.status === 'failed' && !res.startedAt)) { unresolved.delete(message_ref); persist(); return { accepted: false, error: String(res.error || res.status).slice(0, 200) }; }   // the model never saw it
        if (res.status === 'busy') { unresolved.delete(message_ref); persist(); return { accepted: false, busy: true }; }
        if (res.status === 'held' && res.ambiguous === true) { unresolved.set(message_ref, { ...(unresolved.get(message_ref) || {}), ambiguous: true }); persist(); return { accepted: false, ambiguous: true, error: 'held_after_publication: the guard refused while waiting, but the delivery record already exists and may be pointed at' }; }   // NOT "nothing ran": the adapter published work before the refusal
        if (res.status === 'held') { unresolved.delete(message_ref); persist(); return { accepted: false, error: 'claim_lost_or_held: the adapter guard refused at the irreversible boundary; nothing was run' }; }   // definite: the adapter acted on nothing
        if (res.status === 'timeout' || res.status === 'crashed') { unresolved.set(message_ref, { ...(unresolved.get(message_ref) || {}), ambiguous: true }); persist(); return { accepted: false, ambiguous: true, error: res.status }; }   // may have run: reconcile first, and never blindly again
        t.final = res; t.started = true; turns.set(message_ref, t); unresolved.delete(message_ref); persist(); return { accepted: true, native_turn_ref: t.ref };
        } finally { if (slot) slot(); }
      })();
      inflight.set(message_ref, p); try { return await p; } finally { inflight.delete(message_ref); }
    },
    // An unfinished turn (e.g. the session adapter's `pending`: pointer landed, answer awaited elsewhere) is REFRESHED from the adapter's read-only
    // reconcile, at most once per `refreshMs` per turn (bounded cache), until it is final; a final turn is never re-asked.
    async status({ native_turn_ref } = {}) {
      if (!native_turn_ref) return { status: 'unknown' };
      for (const t of turns.values()) if (t.ref === native_turn_ref) {
        if (!t.final && t.msg && typeof adapter.reconcile === 'function' && Date.now() - (t.checkedAt || 0) >= refreshMs) {
          t.checkedAt = Date.now();
          try {
            const rc = await adapter.reconcile({ marker: markerFor ? markerFor(t.msg) : t.msg, msgId: t.msg, session: session || {} });
            if (!t.final && rc && rc.found && rc.completed === true) { t.final = { status: 'completed' }; persist(); }
          } catch { /* keep the last known status */ }
        }
        return toStatus(t);
      }
      return { status: 'unknown' };
    },
    async reconcile(a0) {
      const { identity } = a0 || {}; const message_ref = deliveryRefOf(a0);
      if (!message_ref) return { result: 'unknown' };
      if (identity !== undefined && !bindOrRefuse(identity)) return { result: 'unknown' };                            // another identity's question is never answered from our turns
      // A submit of this very delivery is IN FLIGHT: its intent is outstanding and the harness may be about to accept (or already has, with the response not back yet). Absence
      // proves nothing now, and a verified-absent answer here would DELETE the intent that protects the in-flight run. Never absent, never touch the record.
      if (inflight.has(message_ref) && !turns.has(message_ref)) return { result: 'unknown' };
      return doReconcile(message_ref);
    },
    capabilities() { return caps || { wake_loaded: 'yes', wake_busy: 'no', wake_unloaded: 'yes', wake_app_closed: 'no' }; },
    close() { closed = true; for (const w of [...waiting]) { waiting.delete(w); w.reject(CLOSED()); } try { adapter.close && adapter.close(); } catch {} },
  };
}
