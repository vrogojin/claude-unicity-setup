// a2a-adapter-contract.mjs — the vendor-neutral ADAPTER CONTRACT between the A2A delivery layer and a session harness
// (Claude interactive/headless, Codex CLI/Desktop, ...). Design: docs/a2a-identity-model.md section 4. Shared with the Codex adapter work.
//
//   submit({ identity, delivery_ref, prompt_ref })  -> { accepted: bool, native_turn_ref?: string, queue_receipt?: string, ambiguous?: bool, busy?: bool, error?: string }
//   status({ native_turn_ref?, queue_receipt? })    -> { status: 'queued'|'started'|'running'|'completed'|'failed'|'unknown', detail?: string, native_turn_ref?: string }
//   reconcile({ identity, delivery_ref })           -> { result: 'found'|'absent'|'unknown', native_turn_ref?: string, queued?: true, queue_receipt?: string }
//   capabilities()                                 -> { wake_loaded, wake_busy, wake_unloaded, wake_app_closed }   each 'yes'|'queue_only'|'no'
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

export const STATUSES = ['queued', 'started', 'running', 'completed', 'failed', 'unknown'];
export const RECONCILE_RESULTS = ['found', 'absent', 'unknown'];
export const CAPABILITY_KEYS = ['wake_loaded', 'wake_busy', 'wake_unloaded', 'wake_app_closed'];
export const CAPABILITY_VALUES = ['yes', 'queue_only', 'no'];
const REF = /^[A-Za-z0-9._:@/-]{1,300}$/;

const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);

// Each validator returns an array of problems ([] = conforms).
// The stable submission key: delivery_ref, with message_ref accepted as an alias. '' when neither is usable.
export const deliveryRefOf = (a) => String((a && (a.delivery_ref ?? a.message_ref)) ?? '');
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
export function validateSubmitResult(r) {
  const e = []; if (!isObj(r)) return ['submit result must be an object'];
  if (typeof r.accepted !== 'boolean') e.push('accepted must be boolean');
  if (r.ambiguous !== undefined && typeof r.ambiguous !== 'boolean') e.push('ambiguous must be boolean');
  if (r.accepted === true && !hasStr(r.native_turn_ref) && !hasStr(r.queue_receipt)) e.push('accepted:true requires native_turn_ref or queue_receipt');
  if (r.queue_receipt !== undefined && typeof r.queue_receipt !== 'string') e.push('queue_receipt must be a string');
  if (r.accepted === true && r.ambiguous === true) e.push('accepted:true cannot be ambiguous');
  if (r.native_turn_ref !== undefined && typeof r.native_turn_ref !== 'string') e.push('native_turn_ref must be a string');
  return e;
}
export function validateStatusResult(r) {
  const e = []; if (!isObj(r)) return ['status result must be an object'];
  if (!STATUSES.includes(r.status)) e.push(`status must be one of ${STATUSES.join('|')}`);
  return e;
}
export function validateReconcileResult(r) {
  const e = []; if (!isObj(r)) return ['reconcile result must be an object'];
  if (!RECONCILE_RESULTS.includes(r.result)) e.push(`result must be one of ${RECONCILE_RESULTS.join('|')}`);
  if (r.result === 'found' && !hasStr(r.native_turn_ref) && !(r.queued === true && hasStr(r.queue_receipt))) e.push('found requires native_turn_ref, or {queued:true, queue_receipt}');
  return e;
}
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
// Outcomes: accepted | adopted | refused | busy | ambiguous (+ native_turn_ref / queue_receipt / queued, submits).
export async function durableSubmit(adapter, args, state) {
  const bad = validateSubmitArgs(args); if (bad.length) throw new Error(`invalid submit args: ${bad.join('; ')}`);
  const dref = deliveryRefOf(args); const sargs = { ...args, delivery_ref: dref, message_ref: dref };
  const all = () => { const o = state.load(); return o && typeof o === 'object' ? o : {}; };
  const put = (rec) => { const o = all(); if (rec) o[dref] = rec; else delete o[dref]; state.save(o); };
  const refsOf = (x) => ({ ...(x.native_turn_ref ? { native_turn_ref: x.native_turn_ref } : {}), ...(x.queue_receipt ? { queue_receipt: x.queue_receipt } : {}) });
  let rec = all()[dref] || null; let submits = 0;
  if (rec && rec.state === 'accepted') return { outcome: 'accepted', ...refsOf(rec), submits: 0, duplicate: true };
  let resubmitted = !!(rec && rec.resubmitted);
  const reconcile = async () => { const rc = await adapter.reconcile({ identity: args.identity, delivery_ref: dref, message_ref: dref }); const p = validateReconcileResult(rc); if (p.length) throw new Error(`adapter violated the contract: ${p.join('; ')}`); return rc; };
  const adopt = (rc) => { put({ state: 'accepted', ...refsOf(rc), adopted: true, ...(rc.queued ? { queued: true } : {}), at: new Date().toISOString() }); return { outcome: 'adopted', ...refsOf(rc), ...(rc.queued ? { queued: true } : {}), submits }; };
  if (rec) {                                                  // an earlier attempt may have reached the harness: reconcile before anything else
    const rc = await reconcile();
    if (rc.result === 'found') return adopt(rc);
    if (rc.result === 'unknown') return { outcome: 'ambiguous', submits, reason: 'reconcile could not prove absence' };
    if (resubmitted) return { outcome: 'ambiguous', submits, reason: 'second ambiguous submit' };     // verified absent, but the one allowed resubmit was already spent
    resubmitted = true;                                       // verified absent: the attempt below IS the one allowed resubmit (recorded in its intent)
  }
  for (;;) {
    put({ state: 'intent', at: new Date().toISOString(), ...(resubmitted ? { resubmitted: true } : {}) });   // durable BEFORE the harness can accept
    submits++; const r = await adapter.submit(sargs);          // a throw leaves the intent: the next call reconciles first
    const p = validateSubmitResult(r); if (p.length) throw new Error(`adapter violated the contract: ${p.join('; ')}`);
    if (r.accepted) { put({ state: 'accepted', ...refsOf(r), at: new Date().toISOString() }); return { outcome: resubmitted ? 'adopted-resubmit' : 'accepted', ...refsOf(r), submits }; }
    if (!r.ambiguous) { put(null); return { outcome: r.busy ? 'busy' : 'refused', submits, reason: r.error }; }   // definite refusal: nothing exists, nothing to remember
    put({ state: 'ambiguous', at: new Date().toISOString(), ...(resubmitted ? { resubmitted: true } : {}) });
    const rc = await reconcile();
    if (rc.result === 'found') return adopt(rc);
    if (rc.result === 'unknown' || resubmitted) return { outcome: 'ambiguous', submits, reason: rc.result === 'unknown' ? 'reconcile could not prove absence' : 'second ambiguous submit' };
    resubmitted = true;                                        // verified absent: exactly one more attempt
  }
}
// Observe a durable submission later: a queue receipt becomes a native_turn_ref once the harness reports the turn (persisted, so a restart keeps it).
export async function durableObserve(adapter, args, state) {
  const dref = deliveryRefOf(args); const o = state.load() || {}; const rec = o[dref];
  if (!rec || rec.state !== 'accepted') return { status: 'unknown' };
  const st = await adapter.status(rec.native_turn_ref ? { native_turn_ref: rec.native_turn_ref } : { queue_receipt: rec.queue_receipt });
  const p = validateStatusResult(st); if (p.length) throw new Error(`adapter violated the contract: ${p.join('; ')}`);
  if (!rec.native_turn_ref && st.native_turn_ref) { o[dref] = { ...rec, native_turn_ref: st.native_turn_ref }; state.save(o); }
  return st;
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
export function legacyShim(adapter, { readFile, session: initialSession, markerFor, timeoutMs = 600000, caps, identity: boundIdentity, state } = {}) {
  let session = initialSession; const turns = new Map(); const inflight = new Map(); const unresolved = new Map();   // message_ref -> turn record / promise / 'ambiguous'
  let bound = boundIdentity ? id8Of(boundIdentity) : null;
  if (state) {
    const st = state.load();
    if (st && typeof st === 'object') {
      if (st.identity) { if (bound && bound !== st.identity) throw new Error(`persisted shim state belongs to identity ${st.identity}, not ${bound}`); bound = st.identity; }
      for (const [k, v] of Object.entries(st.turns || {})) turns.set(k, { ref: v.ref, started: !!v.started, final: v.final ? { status: v.final.status } : null, adopted: !!v.adopted });
      for (const [k, v] of Object.entries(st.unresolved || {})) unresolved.set(k, v);
      if (!session && st.session && typeof st.session === 'object') session = st.session;
    }
  }
  const persist = () => {
    if (!state) return;
    state.save({ identity: bound, turns: Object.fromEntries([...turns].map(([k, t]) => [k, { ref: t.ref, started: t.started, final: t.final ? { status: t.final.status } : null, adopted: !!t.adopted }])), unresolved: Object.fromEntries(unresolved), ...(session ? { session } : {}) });
  };
  const bindOrRefuse = (identity) => { const i = id8Of(identity); if (!i) return false; if (!bound) { bound = i; persist(); return true; } return bound === i; };
  const toStatus = (t) => (t.final ? (t.final.status === 'completed' ? { status: 'completed' } : t.final.status === 'needs_approval' ? { status: 'failed', detail: 'needs_approval' } : { status: 'failed', detail: t.final.status }) : { status: t.started ? 'started' : 'queued' });
  const adopt = (message_ref, ref) => { turns.set(message_ref, { ref, started: true, final: null, adopted: true }); unresolved.delete(message_ref); persist(); return { result: 'found', native_turn_ref: ref }; };
  const doReconcile = async (message_ref) => {
    if (turns.has(message_ref)) return { result: 'found', native_turn_ref: turns.get(message_ref).ref };
    let rc; try { rc = await adapter.reconcile({ marker: markerFor ? markerFor(message_ref) : message_ref, msgId: message_ref, session: session || {} }); } catch { return { result: 'unknown' }; }
    if (rc && rc.found) return adopt(message_ref, rc.turnId || message_ref);                       // adopted: remembered, so a duplicate submit can never run it again
    if (rc && rc.found === false && rc.verified === true) { if (unresolved.delete(message_ref)) persist(); return { result: 'absent' }; }
    return { result: 'unknown' };
  };
  return {
    name: adapter.name,
    async submit(args0) {
      const { identity, prompt_ref } = args0 || {}; const bad = validateSubmitArgs(args0); if (bad.length) return { accepted: false, error: bad.join('; ') };
      const message_ref = deliveryRefOf(args0);   // delivery_ref is THE key (message_ref is its alias): dedup, intent and reconcile all use it
      if (!bindOrRefuse(identity)) return { accepted: false, error: 'identity_mismatch: this adapter instance serves another identity' };
      const settled = () => (turns.has(message_ref) ? { accepted: true, native_turn_ref: turns.get(message_ref).ref } : null);   // idempotent: no second turn
      let s = settled(); if (s) return s;
      // ONE reservation covers the WHOLE reconcile + (re)submit sequence and is taken before the first await, so a concurrent duplicate can never
      // start a second run: it waits for the holder and then re-checks (it never runs the message itself; an unresolved outcome stays ambiguous).
      if (inflight.has(message_ref)) { await inflight.get(message_ref); return settled() || { accepted: false, ambiguous: true, error: 'concurrent_attempt_unresolved' }; }
      const p = (async () => {
        if (unresolved.has(message_ref)) {                                                                            // an earlier attempt may have run: reconcile BEFORE any new turn
          const rc = await doReconcile(message_ref);
          if (rc.result === 'found') return { accepted: true, native_turn_ref: rc.native_turn_ref };
          if (rc.result === 'unknown') return { accepted: false, ambiguous: true, error: 'unresolved_earlier_attempt' };
          const again = settled(); if (again) return again;                                                            // re-check after the await
        }
        if (!session) { session = await adapter.provision(null); persist(); }
        const again2 = settled(); if (again2) return again2;
        let prompt; try { prompt = readFile(prompt_ref); } catch (e) { return { accepted: false, error: `cannot read prompt_ref: ${e.code || e.message}` }; }
        const t = { ref: null, started: false, final: null };
        // the INTENT (and the session it will run in) is durable BEFORE the harness can accept the turn: a crash anywhere after this point leaves an
        // unresolved record, so the next submit of this message reconciles first instead of running it again
        unresolved.set(message_ref, { intent: true, at: new Date().toISOString() }); persist();
        const res = await adapter.runTurn({ prompt, session, msgId: message_ref, timeoutMs, onSpawn: () => {}, onStarted: (h) => { t.started = true; t.ref = t.ref || h.turnId || h.threadId || message_ref; } });
        if (res.session) { session = res.session; persist(); }
        t.ref = res.turnId || t.ref || res.threadId || message_ref;
        if (res.status === 'pending') { t.started = true; turns.set(message_ref, t); unresolved.delete(message_ref); persist(); return { accepted: true, native_turn_ref: t.ref }; }       // session adapter: pointer landed, answer awaited elsewhere
        if (res.status === 'spawn_failed' || (res.status === 'failed' && !res.startedAt)) { unresolved.delete(message_ref); persist(); return { accepted: false, error: String(res.error || res.status).slice(0, 200) }; }   // the model never saw it
        if (res.status === 'busy') { unresolved.delete(message_ref); persist(); return { accepted: false, busy: true }; }
        if (res.status === 'timeout' || res.status === 'crashed') { unresolved.set(message_ref, 'ambiguous'); persist(); return { accepted: false, ambiguous: true, error: res.status }; }   // may have run: reconcile first, and never blindly again
        t.final = res; t.started = true; turns.set(message_ref, t); unresolved.delete(message_ref); persist(); return { accepted: true, native_turn_ref: t.ref };
      })();
      inflight.set(message_ref, p); try { return await p; } finally { inflight.delete(message_ref); }
    },
    async status({ native_turn_ref } = {}) { if (!native_turn_ref) return { status: 'unknown' }; for (const t of turns.values()) if (t.ref === native_turn_ref) return toStatus(t); return { status: 'unknown' }; },
    async reconcile(a0) {
      const { identity } = a0 || {}; const message_ref = deliveryRefOf(a0);
      if (!message_ref) return { result: 'unknown' };
      if (identity !== undefined && !bindOrRefuse(identity)) return { result: 'unknown' };                            // another identity's question is never answered from our turns
      return doReconcile(message_ref);
    },
    capabilities() { return caps || { wake_loaded: 'yes', wake_busy: 'no', wake_unloaded: 'yes', wake_app_closed: 'no' }; },
    close() { try { adapter.close && adapter.close(); } catch {} },
  };
}
