// a2a-thread-service.mjs — the A2A thread engine (design: docs/a2a-threads-design.md v2, §4-§9).
//
// Used by the worker (admit/promptContext/release/processControl/tick/prepareReply) and the CLI
// (createMessage/threadView/listThreads). Zero dependencies (node: builtins + relative imports).
// Fully deterministic: ALL time comes from the injected now(); there are NO timers in here (the worker owns timers and
// calls tick()). Everything is synchronous (no awaits), so a call is atomic with respect to this process's event loop.
//
// SINGLE SOURCE OF TRUTH FOR "DELIVERED" = the ledger (a2a-inbox.mjs). The thread store holds structure/provenance only.
// A parent's outcome is derived from the ledger record of that mid:
//   delivered  our own message, or state in {dispatched, started, finished, reply_queued, replied, ambiguous,
//              needs_approval, context_only, failed-after-dispatch}
//   opaque     state in {skipped, denied, quarantined, review, loop_suppressed}, or the author is not authorized
//              (also `classified` without a wake verdict = handled by the legacy work-item path)
//   pending    the message IS known (stored / ledger record in received|queued|leased|classified+wake|failed-before-dispatch)
//              but not delivered yet — INTERNAL refinement of the design's `missing` (see "Deviations" below)
//   missing    nothing is known about it -> becomes a persisted PLACEHOLDER with a deadline
//
// Deviations / interpretations (reported to the owner):
//   * `pending` outcome (above): a parent that sits in our own queue is not a placeholder (no timer of its own, not counted
//     against any budget); the child just waits for it (release() on delivery). Bounded by pendingMaxMs.
//   * unknown genesis = a `kind:'genesis'` placeholder keyed by tid; messages of a thread whose genesis is unknown are held
//     (and, after the deadline, delivered flagged `unverified_thread`).
//   * limits that trip (threads/peer, new threads/hour, unverified cap, byte budget) => action 'skip' + flag `thread_limit:*`
//     / `thread_budget:*`; invalid headers => 'plain' + `thread_invalid:<reason>` (flood => 'skip').
//   * a thread restricted by unauthorized participants: flag `unauthorized_participants:<hex8>,<hex8>`.

import { readFileSync, readdirSync, writeFileSync, renameSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { sha256hex, pubkeyXOnly } from './a2a-thread-crypto.mjs';
import { LIMITS, wireBytes, validateEnvelope, validateControl, buildMessage, planParents, ThreadGraph } from './a2a-thread.mjs';

const HEX64 = /^[0-9a-f]{64}$/;
const DELIVERED = new Set(['dispatched', 'started', 'finished', 'reply_queued', 'replied', 'ambiguous', 'needs_approval', 'context_only']);
const OPAQUE = new Set(['skipped', 'denied', 'quarantined', 'review', 'loop_suppressed']);
const PENDING = new Set(['received', 'queued', 'leased']);
// Limiter policy (docs/a2a-threads.md "Rate limits"): every limiter that a legitimate conversation could touch has TWO values.
// The plain key is the tight value used for senders that are NOT registry-authorized (+chat); `<key>Authorized` is the generous
// value for authorized peers (>= 3x headroom over 10 msg/min/direction sustained for hours). Backward compatible: the old keys keep
// their names; setting only the old key still tightens the unauthorized value.
const DEFAULT_CFG = Object.freeze({
  enabled: true, gapTimeoutSec: 120, catchUpSec: 3600, receiptWaitSec: 90, contextMessages: 8, syncMinIntervalSec: 10,
  backfillAfterSec: 15, backfillMinIntervalSec: 30, maxRounds: 5,
  maxUnresolvedPerAuthor: 8, maxUnresolvedPerAuthorAuthorized: 64,           // gap placeholders per citing author per thread
  maxPlaceholdersPerThread: 64, maxPlaceholdersPerThreadAuthorized: 256,
  maxUnverifiedPerThread: 32, maxUnverifiedPerThreadAuthorized: 256,         // messages parked while the genesis is unknown
  maxUnresolvedGenesisPerPeer: 32, maxUnresolvedGenesisPerPeerAuthorized: 256,
  maxThreadsPerPeer: 200, maxThreadsPerPeerAuthorized: 5000, threadsWindowDays: 30,   // threads started by a peer inside the window (NOT lifetime)
  maxNewThreadsPerPeerPerHour: 20, maxNewThreadsPerPeerPerHourAuthorized: 600,
  maxInvalidPerPeerPerMin: 10,                                               // INVALID messages only (never counts valid traffic)
  serveMaxPerReqPerTidSec: 5, serveMaxPerMin: 20, serveMaxPerMinAuthorized: 240,   // recovery serving (authorized requesters only anyway)
  batchMaxBytes: 34000, batchMaxMsgs: 64, batchMaxParts: 5, guardServeBudgetMs: 1500, guardCooldownMs: 30000, guardCacheTtlMs: 600000, maxGraphCache: 64, verifyPerPeerPerMin: 256, verifyPerPeerPerMinAuthorized: 1200,
  maxBatchEntriesPerCall: 32, backfillSetMinIntervalSec: 3600, backfillAuthorSetsPerDay: 3, healIntervalSec: 300, healBudgetMs: 50, queuedScanTtlMs: 250,
  negativeCacheSec: 600, contMaxPerWindow: 20, contMaxPerWindowAuthorized: 120, contWindowSec: 600,   // follow-ups of GAP RECOVERY only
  maxResends: 3, strikesToIgnore: 3, ignoreSec: 3600,
  storeAuthorMaxBytes: 8 * 1048576, storeAuthorMaxBytesAuthorized: 512 * 1048576, storeTotalMaxBytes: 2048 * 1048576, storeUnauthorizedTotalMaxBytes: 64 * 1048576,
});

const MAX_STATUS_LOOKUPS_PER_PASS = 256;
const RESEND_BACKOFF_SEC = [null, 300, 900];   // wait before resend #1 is cfg.receiptWaitSec
const hex8 = (s) => String(s).slice(0, 8);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const uniqSorted = (a) => [...new Set(a)].sort(cmp);
const CTRL_CHARS = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]', 'g');

function codeErr(code, message) { const e = new Error(message || code); e.code = code; return e; }
function isRecoveryRec(rec) { return rec && rec.route === 'thread-recovery'; }
function msOf(iso, dflt = null) { const n = Date.parse(iso); return Number.isFinite(n) ? n : dflt; }
// Does this body CLAIM to be a thread envelope? Decided on the DECODED JSON (lenient parse: escaped keys such as "\u0074hread" and
// duplicate keys are seen as the claim they are), never on a substring. A claim that fails strict validation is an invalid thread
// message (plain + thread_invalid flag, rate-limited), not a legacy message.
function claimsThread(body) {
  if (typeof body !== 'string' || body.length < 2) return false;
  let o;
  try { o = JSON.parse(body); } catch { return false; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
  if (o.kind === 'a2a.thread.sync' || o.kind === 'a2a.thread.batch') return false;
  return Object.prototype.hasOwnProperty.call(o, 'thread');
}
function safeJson(path) { try { return JSON.parse(readFileSync(path, 'utf-8')); } catch { return null; } }
function atomicWrite(path, data) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, path);
}

const HEAL_RETRY_MAX = 60;
const TEMP_HOLDS = new Set(['registry_unavailable', 'guard_unavailable', 'recipient_not_authorized']);   // re-armable holds: the entry may become servable later
const HEAL_RETRY_CAP = 256;   // bound on the transient-repair retry set (oldest entry dropped; a restart's full pass retries it)
export class ThreadService {
  constructor({ a2aRoot, inbox, store, selfHex, privHex = null, cfg = {}, registry, now = () => Date.now(), log = () => {}, outboundGuard = null, guardEnabled = null }) {
    if (!HEX64.test(String(selfHex))) throw codeErr('bad_arg', 'selfHex must be 64 lowercase hex');
    this.a2aRoot = a2aRoot; this.inbox = inbox; this.store = store; this.selfHex = selfHex; this.privHex = privHex;
    this.cfg = { ...DEFAULT_CFG, ...cfg };
    // backward compatibility: an operator who explicitly sets an old (tight) key without its `...Authorized` twin gets that value for everyone
    for (const k of Object.keys(DEFAULT_CFG)) if (cfg[k] !== undefined && cfg[`${k}Authorized`] === undefined && DEFAULT_CFG[`${k}Authorized`] !== undefined) this.cfg[`${k}Authorized`] = cfg[k];
    this.registry = registry; this.now = now; this.log = log;
    this.outboundGuard = typeof outboundGuard === 'function' ? outboundGuard : null;   // ({to, text}) -> {allow, reason}: screens text served in a recovery batch
    this.guardEnabled = typeof guardEnabled === 'function' ? guardEnabled : () => true;   // () -> bool: false => the guard would not run, so nothing is spawned
    this._graphs = new Map();          // tid -> {g, known:Set}
    this._invalidMemo = new Map();     // rec.id -> admit result for an invalid/limited record (idempotency)
    this._invalidWin = new Map();      // peer -> [ts]
    this._newThreadWin = new Map();    // author -> [ts]
    this._serveReq = new Map();        // requester|tid -> last ts
    this._guardVerdicts = new Map();   // mid|requester -> {allow, at}: clean allow/quarantine verdicts only
    this._guardCool = new Map();       // requester -> cooldown-until (guard budget exhausted)
    this._serveWin = [];               // global serve timestamps
    this._cont = [];                   // pending continuation syncs {tid, peer, cursor, dueAt}
    this._queuedIdx = null;            // {at, map: tid -> queued thread records} (one inbox scan, short TTL)
    this._qIngested = new Set();       // rec ids already validated/ingested by the supersession pre-pass
    this._contWin = new Map();         // tid|peer -> [ts] follow-ups queued (time-window budget, cleared on progress)
    this._contInFlight = new Map();    // tid|peer -> {cursor, sentAt, tries} continuation awaiting its answer (cleared by any solicited batch)
    this._respLast = new Map();        // rid -> Map(part -> last mid handled) (bounded)
    this._active = null;               // Set of tids that may hold unresolved placeholders (lazy seed)
    this._lastBackfillAt = 0;
    this._backfillSets = new Map();    // placeholder-set key -> last backfill ts
    this._backfillAuthor = new Map();  // citing author -> Map(set key -> ts) (24 h budget)
    this._sentRids = new Map();        // rid -> {tid, peer, at} of sync requests WE sent (a batch must answer one, or a live gap)
    this._verifyWin = new Map();       // peer -> [ts] signature verifications (batch ingestion budget)
    this._lastHealAt = null;
    this._healPass = null;             // {queue, i, startedAt} bounded-slice heal pass in progress
    this._healSince = null;            // real-time ms: files older than this were already examined by a completed pass
    this._rlogAt = new Map();          // reason -> last logged ms: rate limit for per-request serve-path log lines
    this._healRetry = new Map();       // `tid|inb` -> {n, next}: reply pins whose repair failed transiently (lock timeout...): retried regardless of mtime / _healSince
    this._healDone = new Set();        // tid|mid of manifests found done (nothing outstanding) by a pass
    this._counters = { limitHits: 0, invalidControl: 0, served: 0, ingested: 0, verified: 0, unservable: 0, healed: 0, healValidated: 0 };
  }

  // ------------------------------------------------------------------ small helpers
  // The single send-time / serve-time authorization predicate: registry-authorized AND holding the 'chat' capability.
  _authorized(hex) {
    try { const s = this.registry.status(hex); return !!(s && s.authorized && Array.isArray(s.caps) && s.caps.includes('chat')); } catch { return false; }
  }
  _lim(key, hex) { return (hex !== undefined && this._authorized(hex) && this.cfg[`${key}Authorized`] !== undefined) ? this.cfg[`${key}Authorized`] : this.cfg[key]; }
  // budget check: authorized authors get the generous per-author/total caps; unauthorized ones keep the tight author cap AND a tight aggregate cap
  // One authorization predicate for a whole pass over many authors: O(1) registry calls however many authors there are.
  // Registry with authorizedKeys() (the real adapter): one snapshot, Map lookups (an unknown author costs nothing).
  // Registry with only status(): at most MAX_STATUS_LOOKUPS_PER_PASS calls, the rest count as unauthorized (the tight side).
  _authPredicate() {
    const reg = this.registry;
    if (reg && typeof reg.authorizedKeys === 'function') {
      try { const m = reg.authorizedKeys(); return (h) => { const c = m.get(String(h).toLowerCase()); return Array.isArray(c) && c.includes('chat'); }; } catch { return () => false; }
    }
    let left = MAX_STATUS_LOOKUPS_PER_PASS;
    return (h) => { if (left <= 0) return false; left--; return this._authorized(h); };
  }
  _budget(addBytes, author) {
    const auth = author === this.selfHex || this._authorized(author);
    const b = this.store.budgetOk({ addBytes, totalMax: this.cfg.storeTotalMaxBytes, authorMax: auth ? this.cfg.storeAuthorMaxBytesAuthorized : this.cfg.storeAuthorMaxBytes }, author);
    if (!b.ok || auth) return b;
    try {
      const isAuth = this._authPredicate();
      let un = 0; for (const [a, n] of Object.entries(this.store.usage().perAuthor)) if (a !== this.selfHex && !isAuth(a)) un += n;
      if (un + addBytes > this.cfg.storeUnauthorizedTotalMaxBytes) return { ok: false, reason: 'total' };
    } catch { /* ignore */ }
    return b;
  }
  canSendTo(hex) { return HEX64.test(String(hex)) && this._authorized(hex); }
  _unauthorizedOf(participants) { return participants.filter((p) => p !== this.selfHex && !this._authorized(p)); }
  _capable(hex) { try { return this.store.getPeer(hex)?.capable === true; } catch { return false; } }
  _ignored(hex) { try { return (this.store.getPeer(hex)?.ignoredUntil || 0) > this.now(); } catch { return false; } }
  peerCapable(pubkeyHex) { return HEX64.test(String(pubkeyHex)) && this._capable(pubkeyHex); }
  _msgsDir(tid) { return join(this.store.threadsDir, tid, 'msgs'); }
  _activeSet() {
    if (!this._active) {
      this._active = new Set();
      for (const tid of this.store.listThreads()) { try { if (Object.keys(this.store.loadPlaceholders(tid)).length) this._active.add(tid); } catch { /* ignore */ } }
    }
    return this._active;
  }

  // Incrementally maintained in-memory graph of a thread (messages stored by any process are picked up by name).
  _graph(tid) {
    let c = this._graphs.get(tid);
    if (c) { this._graphs.delete(tid); this._graphs.set(tid, c); }                 // LRU touch
    else {
      c = { g: new ThreadGraph(tid), known: new Set() }; this._graphs.set(tid, c);
      while (this._graphs.size > this.cfg.maxGraphCache) this._graphs.delete(this._graphs.keys().next().value);   // bounded: evicted graphs are rebuilt from disk
    }
    let names = [];
    try { names = readdirSync(this._msgsDir(tid)); } catch { /* no dir yet */ }
    // a message another process DISCARDED (aborted own creation) must leave this cache too: a stale own message would demote a later
    // inbound message to context_only. The cache only grows by name, so detect a vanished file and rebuild from disk (rare path).
    if (c.known.size) {
      const present = new Set(names.filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)));
      for (const m of c.known) if (!present.has(m)) { c.g = new ThreadGraph(tid); c.known = new Set(); break; }
    }
    for (const f of names) {
      if (!f.endsWith('.json')) continue;
      const mid = f.slice(0, -5);
      if (!HEX64.test(mid) || c.known.has(mid)) continue;
      let rec = null;
      try { rec = this.store.getMessage(tid, mid); } catch { rec = null; }
      if (rec && rec.msg) { c.g.addMessage(rec.msg); c.known.add(mid); }
    }
    return c;
  }
  _freshGraph(tid) { // for the send path: never trust the cache across processes
    const g = new ThreadGraph(tid);
    for (const rec of this.store.listMessages(tid)) g.addMessage(rec.msg);
    return g;
  }
  _dropGraph(tid) { this._graphs.delete(tid); }

  _ledgerFor(mid, authors) {
    let r = null;
    try { r = this.inbox.get(mid); } catch { r = null; }       // recovered records are keyed by mid
    if (r) return r;
    for (const a of authors) {
      if (!a || a === this.selfHex) continue;
      const al = safeJson(join(this.inbox.dirs.aliases, `${sha256hex(`env|${a}|${mid}`)}.json`));
      if (al && al.id) { try { r = this.inbox.get(al.id); } catch { r = null; } if (r) return r; }
    }
    return null;
  }
  _recIdFor(mid, author) { const r = this._ledgerFor(mid, [author]); return r ? r.id : null; }

  _stateOutcome(rec) {
    const st = rec.state;
    if (DELIVERED.has(st)) return 'delivered';
    if (st === 'failed') return rec.stages && rec.stages.dispatched ? 'delivered' : 'pending';
    if (OPAQUE.has(st)) return 'opaque';
    if (st === 'classified') return rec.verdict && rec.verdict.wake ? 'pending' : 'opaque';
    if (PENDING.has(st)) return 'pending';
    return 'pending';
  }

  // -> {o:'delivered'|'opaque'|'pending'|'missing', rec?, author?}
  _outcome(tid, mid, c) {
    const stored = c.g.get(mid) || (this.store.hasMessage(tid, mid) ? (this.store.getMessage(tid, mid) || {}).msg : null);
    const author = stored ? stored.author : null;
    if (author === this.selfHex) return { o: 'delivered', author };
    if (author && !this._authorized(author)) return { o: 'opaque', author, unauthorized: true };
    const parts = c.g.participants().filter((p) => p !== this.selfHex);
    const rec = this._ledgerFor(mid, author ? [author] : parts);
    if (!rec) return { o: stored ? 'pending' : 'missing', author };
    const a2 = author || rec.from;
    if (!author && a2 && !this._authorized(a2)) return { o: 'opaque', rec, author: a2, unauthorized: true };
    return { o: this._stateOutcome(rec), rec, author: a2 };
  }

  _finalize(rec, flags) {
    try {
      const cur = this.inbox.get(rec.id);
      if (!cur) return;
      const same = JSON.stringify(cur.threadFlags || []) === JSON.stringify(flags) && cur.threadHold === undefined;
      if (same) return;
      this.inbox.update(rec.id, (r) => { r.threadFlags = flags; delete r.threadHold; return r; });
    } catch (e) { this.log(`thread: finalize ${hex8(rec.id)}: ${e.message}`); }
  }
  _markHold(rec, until) {
    try {
      const cur = this.inbox.get(rec.id);
      if (cur && cur.threadHold !== until) this.inbox.update(rec.id, (r) => { r.threadHold = until; return r; });
    } catch (e) { this.log(`thread: markHold ${hex8(rec.id)}: ${e.message}`); }
  }

  // ------------------------------------------------------------------ isThreadRecord
  isThreadRecord(rec) {
    try { return claimsThread(rec && typeof rec.body === 'string' ? rec.body : ''); } catch { return false; }
  }

  // ------------------------------------------------------------------ admit
  admit(rec) {
    try { return this._admit(rec); } catch (e) {
      this.log(`thread: admit error for ${hex8(rec && rec.id)}: ${e && e.stack ? e.stack.split('\n').slice(0, 2).join(' | ') : e}`);
      try { const tid = e && e._tid; if (tid) this._dropGraph(tid); } catch { /* ignore */ }
      return { action: 'plain', flags: ['thread_error'] };
    }
  }

  _invalid(rec, reason, action = 'plain', extraFlags = []) {
    const memo = this._invalidMemo.get(rec.id);
    if (memo) return memo;
    const peer = rec.from || 'unknown';
    const t = this.now();
    const win = (this._invalidWin.get(peer) || []).filter((x) => t - x < 60000);
    win.push(t); this._invalidWin.set(peer, win);
    let res;
    if (action === 'plain' && win.length > this.cfg.maxInvalidPerPeerPerMin) res = { action: 'skip', flags: ['thread_invalid_flood', `thread_invalid:${reason}`] };
    else if (action === 'plain') res = { action: 'plain', flags: [`thread_invalid:${reason}`, ...extraFlags] };
    else res = { action, flags: [...extraFlags] };
    this._invalidMemo.set(rec.id, res);
    if (this._invalidMemo.size > 5000) this._invalidMemo.delete(this._invalidMemo.keys().next().value);
    return res;
  }

  _admit(rec) {
    if (!this.cfg.enabled || !rec) return { action: 'plain', flags: [] };
    const memo = this._invalidMemo.get(rec.id);
    if (memo) return memo;
    const body = typeof rec.body === 'string' ? rec.body : '';
    if (!claimsThread(body)) return { action: 'plain', flags: [] };
    const recovery = isRecoveryRec(rec);
    const v = validateEnvelope(body, { transportSender: recovery ? null : rec.from, now: this.now() });
    if (!v.ok) {
      if (v.legacy) return { action: 'plain', flags: [] };
      return this._invalid(rec, v.reason);
    }
    const msg = v.msg;
    if (recovery && msg.author !== rec.from) return this._invalid(rec, 'sender_mismatch');
    if (msg.author === this.selfHex) return this._invalid(rec, 'self_authored', 'skip', ['thread_invalid:self_authored']);

    const tid = msg.tid;
    if (msg.genesis && !msg.participants.includes(this.selfHex)) return this._invalid(rec, 'self_not_participant');   // never even store a thread we are not in
    const ing = this._ingest(rec, msg, body, recovery);
    if (ing.res) return ing.res;
    const c = ing.c;
    const g = c.g;
    const base = { tid, mid: msg.mid, parents: [...msg.parents] };
    if (g.genesisKnown() && !g.participants().includes(this.selfHex)) return this._invalid(rec, 'self_not_participant');

    const flags = [];
    if (msg.re) {                                         // `re` must be an ancestor (or a parent): enforced against the CURRENT graph
      const rr = g.checkRe(g.get(msg.mid) || msg);
      if (rr === 'bad') return this._invalid(rec, 'bad_re');
      if (rr === 'unknown') flags.push('re_unverified');
    }
    const unauth = g.genesisKnown() ? this._unauthorizedOf(g.participants()) : [];
    if (unauth.length) flags.push(`unauthorized_participants:${unauth.map(hex8).join(',')}`);

    // ---- gate
    const t = this.now();
    const gapMs = this.cfg.gapTimeoutSec * 1000;
    const pendingMaxMs = Math.max(this.cfg.catchUpSec, 2 * this.cfg.gapTimeoutSec) * 1000;
    this._noteFirstAdmit(rec, t);
    let ph = null;
    let phChanged = false;
    const missing = [];                  // mids that block
    const lostMissing = [];              // declared lost (or budget-bypassed)
    let budgetBypass = false;
    let holdUntil = Infinity;
    let inheritedGap = false;
    let genesisMissing = false;
    const parentOutcomes = [];
    for (const p of msg.parents) parentOutcomes.push([p, this._outcome(tid, p, c)]);
    if (!msg.genesis && !g.genesisKnown()) genesisMissing = true;

    const considerMissing = (mid, kind) => {
      let e = ph[mid];
      if (!e) {
        const unresolvedByAuthor = Object.values(ph).filter((x) => !x.lostAt && !x.arrivedAt && x.citer === msg.author && !this._known(tid, x.mid, c)).length;
        if (unresolvedByAuthor >= this._lim('maxUnresolvedPerAuthor', msg.author)) { budgetBypass = true; lostMissing.push(mid); flags.includes('gap_budget') || flags.push('gap_budget'); return; }
        if (Object.values(ph).filter((x) => !x.lostAt && !x.arrivedAt).length >= this._lim('maxPlaceholdersPerThread', msg.author)) { budgetBypass = true; lostMissing.push(mid); flags.includes('gap_cap') || flags.push('gap_cap'); return; }
        e = { mid, kind, firstReferencedAt: t, deadline: t + gapMs, citedBy: [], citer: msg.author, citers: [], asks: {}, total: 0 };
        ph[mid] = e; phChanged = true;
      }
      if (!e.citedBy.includes(msg.mid)) { e.citedBy.push(msg.mid); phChanged = true; }
      if (!(e.citers || (e.citers = [])).includes(msg.author)) { e.citers.push(msg.author); phChanged = true; }
      if (!e.lostAt && t >= e.deadline) { e.lostAt = t; phChanged = true; this._lostEvent(tid, e); }
      if (e.lostAt) lostMissing.push(mid);
      else { missing.push(mid); holdUntil = Math.min(holdUntil, e.deadline); }
    };

    let pendingWait = false;
    // the placeholder read-modify-write is ONE critical section under the per-thread placeholder lock (see ThreadStore.updatePlaceholders)
    ph = this.store.updatePlaceholders(tid, (phNow) => {
      ph = phNow; phChanged = false;
      for (const [p, oc] of parentOutcomes) {
      if (oc.o === 'missing') considerMissing(p, 'parent');
      else if (oc.o === 'pending') {
        const since = oc.rec ? msOf(oc.rec.receivedAt, t) : this._pendingSince(rec, p, t);   // no ledger record: count from the FIRST sight, persisted
        const age = t - since;
        if (age > pendingMaxMs) { lostMissing.push(p); flags.includes('gap') || flags.push('gap'); } else { pendingWait = true; holdUntil = Math.min(holdUntil, t + gapMs); }
      } else if (oc.o === 'delivered' && oc.rec && Array.isArray(oc.rec.threadFlags) && oc.rec.threadFlags.some((f) => f === 'gap' || f === 'inherited_gap' || f === 'gap_budget' || f === 'gap_cap')) inheritedGap = true;
      else if (oc.o === 'opaque' && oc.unauthorized) { /* resolves as opaque:unauthorized, never held on */ }
    }
      if (genesisMissing && !missing.includes(tid) && !lostMissing.includes(tid)) considerMissing(tid, 'genesis');
      return phChanged;
    });
    if (phChanged) this._activeSet().add(tid);

    if (missing.length || pendingWait) {
      const until = Number.isFinite(holdUntil) ? holdUntil : t + gapMs;
      this._markHold(rec, until);
      const th = { ...base };
      th.gap = { missing: [...missing, ...lostMissing], lost: false };
      return { action: 'hold', until, flags, thread: th };
    }

    // ---- deliver or context
    const th = { ...base };
    if (lostMissing.length) {
      th.gap = { missing: [...lostMissing], lost: true };
      if (!flags.includes('gap_budget') && !flags.includes('gap_cap')) flags.includes('gap') || flags.push('gap');
      if (lostMissing.includes(tid) && genesisMissing) flags.push('unverified_thread');
    }
    if (inheritedGap) { th.inheritedGap = true; flags.push('inherited_gap'); }
    const late = !!(ph[msg.mid] && ph[msg.mid].lostAt);
    if (late) { th.late = true; flags.push('late_arrival'); }

    // A message addressed to us is demoted to context ONLY when something we delivered (or authored) already follows it, i.e. it is no
    // longer a head. Age alone never demotes (a worker that was down for hours must still answer the heads it missed).
    let action = 'deliver';
    const addressed = msg.to.includes(this.selfHex);
    if (msg.kind === 'a2a.thread.merge' || (rec.verdict && rec.verdict.kind === 'a2a.thread.merge') || !addressed) action = 'context';
    else if (late) { if (this._hasDescendant(c, msg.mid, (m) => m.author === this.selfHex)) action = 'context'; }
    else if (this._hasDescendant(c, msg.mid, (m, oc) => m.author === this.selfHex || oc === 'delivered')) { action = 'context'; flags.push('catch_up'); }

    // SUPERSESSION (wake-storm guard): after downtime N addressed messages sit in the queue and each would wake the model. The graph must
    // be complete first (ingest the other queued records of this thread, validated like any admit, no change to THEIR ledger state); then a
    // message that has a descendant ALSO addressed to us and not yet delivered is context_only: the newest addressed head wakes once and its
    // prompt carries the earlier ones as context. Siblings on other branches are untouched; age is never a criterion.
    if (action === 'deliver' && addressed) {
      this._ingestQueuedOf(tid, rec);
      const c2 = this._graph(tid);
      if (this._hasDescendant(c2, msg.mid, (m, oc) => m.author !== this.selfHex && m.kind !== 'a2a.thread.merge' && Array.isArray(m.to) && m.to.includes(this.selfHex) && oc === 'pending')) { action = 'context'; flags.push('superseded'); }
    }

    // defence in depth: the signed skill must be the skill the classifier authorised; any disagreement fails closed
    if (action === 'deliver' && msg.skill && !(rec.verdict && (rec.verdict.skill || '') === msg.skill)) {
      flags.push('skill_mismatch');
      this._finalize(rec, flags);
      return { action: 'skip', flags, thread: th };
    }
    this._finalize(rec, flags);
    return { action, flags, thread: th };
  }

  // Ingest every OTHER queued (classified, wake-verdict) record of thread `tid` into the store/graph. Bounded; failures are skipped.
  // Cost control: ONE inbox scan indexes all queued thread records by tid and is reused for cfg.queuedScanTtlMs (a drain pass admits dozens
  // of records within the same moment; invalidated by any new inbox record or after queuedScanTtlMs of real time); every record is validated/ingested at most once through this path (`_qIngested`).
  _queuedIndex() {
    const rt = Date.now();                       // real time: the injected clock may be frozen; the cache must still expire
    let count = -1; try { count = readdirSync(this.inbox.dirs.inbox).length; } catch { /* rescan */ }
    const q = this._queuedIdx;
    if (q && count === q.count && rt - q.at < this.cfg.queuedScanTtlMs && rt >= q.at) return q.map;     // a new record changes the file count => rescan
    const map = new Map();
    try {
      for (const r of this.inbox.list((x) => x.state === 'queued' && x.verdict && x.verdict.wake && typeof x.body === 'string' && x.body.length > 2)) {
        let o; try { o = JSON.parse(r.body); } catch { continue; }
        if (!o || typeof o !== 'object' || Array.isArray(o) || !Object.prototype.hasOwnProperty.call(o, 'thread') || typeof o.correlationId !== 'string') continue;
        if (!map.has(o.correlationId)) map.set(o.correlationId, []);
        map.get(o.correlationId).push(r);
      }
    } catch (e) { this.log(`thread: queued scan: ${e.message}`); }
    this._queuedIdx = { at: rt, count, map };
    return map;
  }
  _ingestQueuedOf(tid, selfRec) {
    const list = this._queuedIndex().get(tid) || [];
    let n = 0;
    for (const r of list) {
      if (r.id === selfRec.id || this._qIngested.has(r.id)) continue;
      if (n++ >= 64) break;
      this._qIngested.add(r.id); if (this._qIngested.size > 20000) this._qIngested.delete(this._qIngested.values().next().value);
      try {
        const recovery = isRecoveryRec(r);
        const v = validateEnvelope(r.body, { transportSender: recovery ? null : r.from, now: this.now() });
        if (!v.ok || v.msg.tid !== tid) continue;
        if (recovery && v.msg.author !== r.from) continue;
        if (v.msg.author === this.selfHex || !this._authorized(v.msg.author)) continue;
        this._ingest(r, v.msg, r.body, recovery);
      } catch (e) { this.log(`thread: ingestQueued ${hex8(r && r.id)}: ${e.message}`); }
    }
  }

  _noteFirstAdmit(rec, t) {
    try {
      const cur = this.inbox.get(rec.id);
      if (cur && !(cur.threadFirstAdmitAt > 0)) this.inbox.update(rec.id, (r) => { if (!(r.threadFirstAdmitAt > 0)) r.threadFirstAdmitAt = t; return r; });
    } catch (e) { this.log(`thread: firstAdmit ${hex8(rec.id)}: ${e.message}`); }
  }
  // persisted first sight of a pending parent that has no ledger record (so pendingMaxMs counts from the first pass, not from 0 each time)
  _pendingSince(rec, parent, t) {
    try {
      const cur = this.inbox.get(rec.id);
      if (!cur) return t;
      const m = cur.threadPendingSince;
      if (m && Number.isFinite(m[parent])) return m[parent];
      this.inbox.update(rec.id, (r) => { r.threadPendingSince = { ...(r.threadPendingSince || {}), [parent]: (r.threadPendingSince && r.threadPendingSince[parent]) || t }; return r; });
      return t;
    } catch (e) { this.log(`thread: pendingSince ${hex8(rec.id)}: ${e.message}`); return t; }
  }

  _known(tid, mid, c) { return c.g.has(mid) || c.g.unverified().includes(mid) || this.store.hasMessage(tid, mid); }

  // Walks the graph's maintained children map (no per-call sort/rebuild of the thread).
  _hasDescendant(c, mid, pred) {
    const g = c.g; const kids = g._children;
    const seen = new Set(); const stack = [...(kids.get(mid) || [])];
    while (stack.length) {
      const m = stack.pop();
      if (seen.has(m)) continue; seen.add(m);
      const msg = g.get(m);
      if (!msg) continue;
      const oc = msg.author === this.selfHex ? 'delivered' : this._outcome(g.tid, m, c).o;
      if (pred(msg, oc)) return true;
      for (const k of (kids.get(m) || [])) stack.push(k);
    }
    return false;
  }

  // Ingest a validated message into the store. -> {res} (a final admit result: invalid/skip) or {c} (graph cache, message present)
  _ingest(rec, msg, raw, recovery) {
    const tid = msg.tid; const mid = msg.mid;
    const c = this._graph(tid);
    const g = c.g;
    const stored = this.store.hasMessage(tid, mid);
    if (stored) {
      this._resolvePlaceholder(tid, mid, this.now());   // idempotent: a retry after a failed placeholder update must still resolve it
      if (!g.has(mid) && !g.unverified().includes(mid)) { // dropped by the graph after the genesis became known -> reproduce the reason
        const r = g.addMessage(msg);
        if (r.status === 'rejected') return { res: this._invalid(rec, r.reason) };
      }
      return { c };
    }
    for (const ref of [...msg.parents, ...(msg.re ? [msg.re] : [])]) {
      if (g.has(ref)) continue;
      const f = this.store.findMessage(ref);
      if (f && f.tid !== tid) return { res: this._invalid(rec, 'parent_wrong_thread') };
    }
    if (g.genesisKnown() && !g.participants().includes(this.selfHex)) return { res: this._invalid(rec, 'self_not_participant') };   // before storing anything
    if (msg.re && g.checkRe(msg) === 'bad') return { res: this._invalid(rec, 'bad_re') };
    const newThread = !g.genesisKnown() && g.size() === 0 && g.unverified().length === 0 && !this.store.hasThread(tid);
    const t = this.now();
    if (newThread) {
      if (msg.genesis) {
        if (this._threadsOf(msg.author) >= this._lim('maxThreadsPerPeer', msg.author)) return { res: this._limit(rec, 'threads_per_peer') };
      } else if (this._unresolvedGenesisOf(msg.author) >= this._lim('maxUnresolvedGenesisPerPeer', msg.author)) return { res: this._limit(rec, 'unresolved_genesis_per_peer') };
      const win = (this._newThreadWin.get(msg.author) || []).filter((x) => t - x < 3600000);
      if (win.length >= this._lim('maxNewThreadsPerPeerPerHour', msg.author)) return { res: this._limit(rec, 'new_threads_per_hour') };
    } else if (!msg.genesis && !g.genesisKnown() && g.unverified().length >= this._lim('maxUnverifiedPerThread', msg.author)) return { res: this._limit(rec, 'unverified_cap') };   // never reject the genesis that resolves them
    const b = this._budget(Buffer.byteLength(raw, 'utf8'), msg.author);
    if (!b.ok) { const r = this._invalid(rec, `budget_${b.reason}`, 'skip', [`thread_budget:${b.reason}`]); return { res: r }; }
    const r = g.addMessage(msg);
    if (r.status === 'rejected') return { res: this._invalid(rec, r.reason) };
    try {
      if (msg.genesis) this.store.putThreadMeta(tid, { topic: msg.topic, participants: msg.participants, author: msg.author, ts: msg.ts });
      this.store.putMessage(msg, raw, { route: recovery ? 'thread-recovery' : (rec.route || 'live'), carrier: rec.from, receivedAt: t, recordId: rec.id, direct: !recovery });
    } catch (e) { this._dropGraph(tid); e._tid = tid; throw e; }
    c.known.add(mid);
    this._counters.ingested++;
    if (newThread) { const w = (this._newThreadWin.get(msg.author) || []).filter((x) => t - x < 3600000); w.push(t); this._newThreadWin.set(msg.author, w); }
    if (!recovery) {
      try { const p = this.store.getPeer(msg.author); if (!p || !p.capable) this.store.setPeer(msg.author, { capable: true, lastSeen: t }); } catch (e) { this.log(`thread: setPeer: ${e.message}`); }
    }
    // a placeholder for this mid is resolved by its arrival (a LOST one stays marked: late arrival)
    this._resolvePlaceholder(tid, mid, t);
    this._releaseChildren(tid, mid);
    return { c };
  }

  // a placeholder for `mid` is resolved by its arrival (a LOST one stays marked: late arrival). Idempotent, so it also runs on the `stored` retry path.
  _resolvePlaceholder(tid, mid, t) {
    if (!this.store.loadPlaceholders(tid)[mid]) return;
    this.store.updatePlaceholders(tid, (ph) => {
      if (!ph[mid] || ph[mid].arrivedAt) return false;
      if (ph[mid].lostAt) ph[mid].arrivedAt = t; else delete ph[mid];   // a LOST one stays (late-arrival detection); resolved ones go away
      return true;
    });
  }

  _limit(rec, which) { this._counters.limitHits++; return this._invalid(rec, `limit_${which}`, 'skip', [`thread_limit:${which}`]); }

  // threads started by `author`. AUTHORIZED author: only those FIRST SEEN LOCALLY inside the last cfg.threadsWindowDays (a long-standing
  // peer is never locked out by its history). The age is OUR receipt time of the genesis (prov.receivedAt), never the sender-signed
  // meta.ts, so a back-dated ts cannot escape the cap; a genesis without a receipt time counts (fail tight).
  // UNAUTHORIZED author: lifetime count.
  _threadsOf(author) {
    let n = 0; const windowed = this._authorized(author); const cutoff = this.now() - this.cfg.threadsWindowDays * 86400000;
    for (const tid of this.store.listThreads()) {
      try {
        const m = this.store.getThread(tid);
        if (!m || m.author !== author) continue;
        if (windowed) {
          let seen = null; try { seen = this.store.getMessage(tid, tid)?.prov?.receivedAt; } catch { /* fail tight */ }
          if (Number.isFinite(seen) && seen < cutoff) continue;
        }
        n++;
      } catch { /* ignore */ }
    }
    return n;
  }
  _unresolvedGenesisOf(author) {
    let n = 0;
    for (const tid of this.store.listThreads()) {
      try {
        if (this.store.hasThread(tid)) continue;
        if (this.store.listMessages(tid).some((r) => r.msg.author === author)) n++;
      } catch { /* ignore */ }
    }
    return n;
  }

  // ------------------------------------------------------------------ lost / release
  _lostEvent(tid, e) { this.log(`thread: placeholder ${hex8(e.mid)} of ${hex8(tid)} declared lost`); }

  _releaseChildren(tid, mid) {
    let n = 0;
    const c = this._graph(tid);
    const kids = [];
    for (const m of (c.g._children.get(mid) || [])) { const msg = c.g.get(m); if (msg) kids.push(msg); }
    for (const [, v] of c.g._unverified || []) if (v.parents.includes(mid)) kids.push(v);
    for (const k of kids) n += this._releaseMsg(k);
    return n;
  }
  _releaseMsg(msg) {
    if (msg.author === this.selfHex) return 0;
    const id = this._recIdFor(msg.mid, msg.author);
    if (!id) return 0;
    try {
      const r = this.inbox.get(id);
      if (!r || !(r.nextAttemptAt > 0) || r.state !== 'queued') return 0;
      this.inbox.update(id, (x) => { delete x.nextAttemptAt; return x; });
      return 1;
    } catch (e) { this.log(`thread: release ${hex8(id)}: ${e.message}`); return 0; }
  }
  release(mid) {
    try {
      if (!HEX64.test(String(mid))) return 0;
      const f = this.store.findMessage(mid);
      if (!f) return 0;
      return this._releaseChildren(f.tid, mid);
    } catch (e) { this.log(`thread: release error: ${e.message}`); return 0; }
  }
  _releaseCited(tid, e) {
    let n = 0;
    const c = this._graph(tid);
    for (const m of e.citedBy || []) { const msg = c.g.get(m) || this._storedMsg(tid, m); if (msg) n += this._releaseMsg(msg); }
    return n;
  }
  _storedMsg(tid, mid) { try { return (this.store.getMessage(tid, mid) || {}).msg || null; } catch { return null; } }

  // ------------------------------------------------------------------ promptContext
  promptContext(rec) {
    try {
      const body = typeof rec.body === 'string' ? rec.body : '';
      const v = validateEnvelope(body, { transportSender: isRecoveryRec(rec) ? null : rec.from });
      if (!v.ok) return null;
      const msg = v.msg;
      const c = this._graph(msg.tid);
      const g = c.g;
      const parts = g.participants();
      const participants = parts.map((p) => ({ id8: hex8(p), self: p === this.selfHex, authorized: p === this.selfHex || this._authorized(p) }));
      const order = g.topoOrder();
      const idx = order.indexOf(msg.mid);
      const before = idx < 0 ? order : order.slice(0, idx);
      const recent = [];
      for (let i = before.length - 1; i >= 0 && recent.length < this.cfg.contextMessages; i--) {
        const m = g.get(before[i]);
        if (m.author !== this.selfHex) {
          const oc = this._outcome(msg.tid, m.mid, c).o;
          // an earlier message addressed to us that is still queued is superseded by this one (it becomes context_only): show it
          if (oc !== 'delivered' && !(oc === 'pending' && Array.isArray(m.to) && m.to.includes(this.selfHex))) continue;
        }
        recent.push({ mid8: hex8(m.mid), author8: hex8(m.author), ts: m.ts, excerpt: Array.from(String(m.text || '').replace(CTRL_CHARS, ' ')).slice(0, 300).join('') });
      }
      recent.reverse();
      const cur = this.inbox.get(rec.id);
      const th = { mid8: hex8(msg.mid), author8: hex8(msg.author), parents: msg.parents.map(hex8) };
      if (msg.re) th.re8 = hex8(msg.re);
      return {
        tid: msg.tid, topic: g.topic(), participants, this: th, sentTs: msg.ts, receivedAt: rec.receivedAt || null,
        flags: Array.isArray(cur && cur.threadFlags) ? [...cur.threadFlags] : (Array.isArray(rec.threadFlags) ? [...rec.threadFlags] : []),
        recent, unauthorizedParticipants: this._unauthorizedOf(parts).map(hex8),
      };
    } catch (e) { this.log(`thread: promptContext error: ${e.message}`); return null; }
  }

  // ------------------------------------------------------------------ control messages
  _queueCtl(tid, to, bodyObj, msgId) {
    const body = typeof bodyObj === 'string' ? bodyObj : JSON.stringify(bodyObj);
    const id = sha256hex(`${msgId}|${to}`).slice(0, 32);
    this.inbox.outboxPut({ id, kind: 'thread-ctl', to, convId: tid, msgId, body });
    return { id, to, kind: 'thread-ctl', body, convId: tid, msgId };
  }
  _strike(peer) {
    try {
      const p = this.store.getPeer(peer) || { strikes: 0 };
      const strikes = (p.strikes || 0) + 1;
      const patch = { strikes };
      if (strikes >= this.cfg.strikesToIgnore) { patch.ignoredUntil = this.now() + this.cfg.ignoreSec * 1000; patch.strikes = 0; }
      this.store.setPeer(peer, patch);
    } catch (e) { this.log(`thread: strike: ${e.message}`); }
  }

  processControl(rec) {
    try { return this._processControl(rec); } catch (e) {
      this.log(`thread: processControl error: ${e.message}`);
      return { handled: true, out: [], ingested: 0, reason: 'error' };
    }
  }

  _processControl(rec) {
    const none = (reason) => ({ handled: true, out: [], ingested: 0, reason });
    if (!rec || typeof rec.body !== 'string') return { handled: false, out: [], ingested: 0, reason: 'no_body' };
    const sender = rec.from;
    const v = validateControl(rec.body, { transportSender: sender });
    if (!v.ok) { this._counters.invalidControl++; return none(`invalid:${v.reason}`); }
    const ctl = v.ctl;
    if (this._ignored(sender)) return none('ignored_peer');
    if (!this._authorized(sender)) return none('unauthorized');
    return ctl.kind === 'a2a.thread.sync' ? this._serve(ctl, none) : this._ingestBatch(ctl, none);
  }

  _serve(ctl, none) {
    const tid = ctl.tid; const t = this.now();
    if (!this.store.hasThread(tid)) return none('unknown_thread');
    const c = this._graph(tid); const g = c.g;
    if (!g.genesisKnown()) return none('unknown_thread');
    const parts = g.participants();
    if (!parts.includes(ctl.sender) || !parts.includes(this.selfHex)) return none('not_participant');
    const key = `${ctl.sender}|${tid}`;
    const last = this._serveReq.get(key);
    this._serveWin = this._serveWin.filter((x) => t - x < 60000);
    if ((last !== undefined && t - last < this.cfg.serveMaxPerReqPerTidSec * 1000) || this._serveWin.length >= this._lim('serveMaxPerMin', ctl.sender)) return none('rate_limited');
    this._serveReq.set(key, t); this._serveWin.push(t);
    if (this._serveReq.size > 2000) this._serveReq.delete(this._serveReq.keys().next().value);

    // Bounded EXAMINATION. The closure is walked in order. Every examined entry (served, temporarily dropped or permanently skipped) counts toward
    // WINDOW (4x the batch capacity); at WINDOW the walk stops as soon as it holds material for a batch OR has seen a temporary drop (answer: the
    // batch so far / nothing_to_send; the requester asks again). Moreover, while nothing is packed, the walk stops at the first temporary drop of a
    // requester that is cooling down / whose guard budget is exhausted (every further text entry would be dropped the same way). Only a run of
    // PERMANENTLY unservable entries (redacted, oversize, cached quarantine verdict, held for good: skipped without any guard call) may go past
    // WINDOW, up to MAX_EXAMINE consecutive ones (then: nothing_to_send; a documented hard stall, one rate-limited log line).
    // The continuation cursor NEVER passes the first TEMPORARILY dropped entry (guard budget/cooldown/outage, own message not yet sent, liveable
    // hold): it stops at the last entry before it, so the requester's next request re-examines it. Exception (liveness): when the FIRST examined
    // entry is itself temporary there is no such entry; a truncated answer then carries the last packed entry as cursor (skip-ahead).
    // NOTE: the closure itself (candidate set + topoOrder) is computed in full per request (the serve rate limit bounds how often).
    const WINDOW = this.cfg.batchMaxParts * this.cfg.batchMaxMsgs * 4;
    const MAX_EXAMINE = 20000;
    let msgs = g.closure({ want: ctl.want, requesterHeads: ctl.heads });
    // The cursor slices off what an earlier answer covered, EXCEPT the exactly wanted entries (the requester lacks them: a placeholder it holds
    // names them): a want is never hidden by a cursor, so an entry that was temporarily withheld behind the cursor is re-served once available.
    if (ctl.cursor) { const i = msgs.findIndex((m) => m.mid === ctl.cursor); if (i >= 0) { const wantSet = new Set(ctl.want || []); msgs = msgs.filter((m, k) => k > i || wantSet.has(m.mid)); } }
    // Screening is bounded three ways: (1) nothing is spawned when the guard is not enabled (decided once per serve call); (2) only entries
    // that will actually fit a batch are screened (packing and screening are one pass); (3) verdicts are cached per (mid, requester) and each
    // serve call has a wall-time budget (counting slow answers, not only expiries) after which the rest is omitted and the requester is
    // put on a cooldown during which only cached verdicts are used.
    const guardOn = !!this.outboundGuard && (() => { try { return this.guardEnabled() !== false; } catch { return true; } })();
    const MAX_GUARD_EXPIRIES = 2; let expiries = 0; let omitted = 0; let spent = 0; let exhausted = false;
    const coolUntil = this._guardCool.get(ctl.sender) || 0;
    const cooling = guardOn && t < coolUntil;
    const screen = (m, obj) => {   // -> 'ok' serve | 'perm' withheld for good (cached quarantine) | 'temp' dropped for now (budget/cooldown/outage/blocked)
      if (!guardOn) return 'ok';
      const text = [obj?.thread?.topic, typeof obj?.text === 'string' ? obj.text : m.text].filter((x) => typeof x === 'string' && x).join('\n');
      if (!text) return 'ok';
      const ck = `${m.mid}|${ctl.sender}`; const now0 = this.now();
      const hit = this._guardVerdicts.get(ck);
      if (hit && now0 - hit.at < this.cfg.guardCacheTtlMs) {
        if (hit.allow) return 'ok';
        // A cached genuine quarantine verdict is a PERMANENT skip (a content verdict): the cursor may pass it. The cache expires after
        // guardCacheTtlMs and a later screening could pass it; a cursorless sync (new session / re-sync) re-serves it then.
        this._counters.unservable++; return 'perm';
      }
      if (cooling || exhausted || expiries >= MAX_GUARD_EXPIRIES || spent >= this.cfg.guardServeBudgetMs) {
        if (!cooling) exhausted = true;
        omitted++; this._counters.unservable++; return 'temp';
      }
      let v; try { v = this.outboundGuard({ to: ctl.sender, text }); } catch { v = { allow: false, reason: 'guard_error' }; }
      spent += Math.max(0, this.now() - now0);
      if (v && v.expired === true) expiries++;
      const clean = v && !v.expired && !v.warned && !v.unavailable;
      if (clean && v.failopen !== true && (v.allow === true || v.reason === 'quarantine')) {
        this._guardVerdicts.set(ck, { allow: v.allow === true, at: this.now() });
        if (this._guardVerdicts.size > 2048) this._guardVerdicts.delete(this._guardVerdicts.keys().next().value);
      }
      if (!v || !v.allow) { this._counters.unservable++; this._rlog('withheld', `thread: ${hex8(m.mid)} of ${hex8(tid)} withheld from ${hex8(ctl.sender)} by the outbound content guard (${v && v.reason || 'blocked'}): not served`); return (clean && v.failopen !== true && v.reason === 'quarantine') ? 'perm' : 'temp'; }
      return 'ok';
    };
    const max = this.cfg.batchMaxBytes; const wmax = LIMITS.MAX_BATCH_WIRE;
    const ovBody = JSON.stringify({ a2a: 1, kind: 'a2a.thread.batch', rid: 'x'.repeat(32), tid, messages: [], part: 5, of: 5, cursor: 'c'.repeat(64) });
    const overhead = Buffer.byteLength(ovBody, 'utf8') + 8; const wOverhead = wireBytes(ovBody) + 8;
    const parts_ = []; let cur = []; let curBytes = overhead; let curWire = wOverhead; let truncated = false; let unservable = 0;
    let examined = 0; let moreBeyond = false; let capHit = false; let tempSeen = false; let lastHandled = null; let lastPacked = null; let permRun = 0;
    const settle = (m) => { if (!tempSeen) lastHandled = m.mid; };   // the cursor candidate: frozen at the first temporary drop
    // Liveable (re-armable) holds of OUR messages for this requester, computed ONCE per serve call. Indexed by BOTH the outbox msgId and the
    // signed message id in the body (a primary `reply` record keeps the inbound record id in msgId and the reply's own id in body.id).
    // An unreadable outbox is treated as a TEMPORARY hold (fail toward not passing the cursor).
    let tempHold = null; let tempHoldBroken = false;
    const isTempHold = (mid) => {
      if (!tempHold) {
        tempHold = new Set();
        try {
          for (const o of this.inbox.outboxList((x) => x.state === 'held' && x.convId === tid && x.to === ctl.sender && TEMP_HOLDS.has(x.lastError))) {
            tempHold.add(o.msgId);
            try { const b = JSON.parse(o.body); if (b && typeof b.id === 'string') tempHold.add(b.id); } catch { /* not JSON: msgId only */ }
          }
        } catch { tempHoldBroken = true; }
      }
      return tempHoldBroken || tempHold.has(mid);
    };
    for (const m of msgs) {
      if (examined >= WINDOW && (parts_.length || cur.length || tempSeen)) { moreBeyond = true; break; }
      if (permRun >= MAX_EXAMINE) { moreBeyond = true; capHit = true; break; }
      examined++;
      const rec = this.store.getMessage(tid, m.mid);
      if (!rec || rec.redacted || typeof rec.raw !== 'string' || rec.raw === '') { settle(m); permRun++; continue; }
      // A batch carries COMPLETE envelopes (with text) and is not itself guarded as a control message: screen per requester here.
      // Permanent holds (quarantine, failed for good) are checked BEFORE "has it left the building": a held own message is a permanent skip.
      if (m.author === this.selfHex) {
        if (this._heldFor(tid, m.mid, ctl.sender)) {
          this._rlog('held_for', `thread: ${hex8(m.mid)} of ${hex8(tid)} is held for ${hex8(ctl.sender)}: not served`);
          if (isTempHold(m.mid)) { tempSeen = true; permRun = 0; } else { settle(m); permRun++; }
          continue;
        }
        if (!this._leftTheBuilding(tid, m.mid)) { tempSeen = true; permRun = 0; continue; }   // a pending own message must not leak through sync (it may still leave: temporary)
      }
      let obj; try { obj = JSON.parse(rec.raw); } catch { settle(m); permRun++; continue; }
      const js = JSON.stringify(obj);
      const sz = Buffer.byteLength(js, 'utf8') + 1; const wsz = wireBytes(js);   // raw size AND size after the DM body is JSON-escaped into the NIP-17 rumor
      if (overhead + sz > max || wOverhead + wsz > wmax) { unservable++; this._rlog('cannot_fit', `thread: ${hex8(m.mid)} of ${hex8(tid)} cannot fit a batch (${sz} B raw / ${wsz} B wire): not served`); settle(m); permRun++; continue; }
      if (cur.length && (cur.length >= this.cfg.batchMaxMsgs || curBytes + sz > max || curWire + wsz > wmax)) {
        parts_.push({ msgs: cur }); cur = []; curBytes = overhead; curWire = wOverhead;
        if (parts_.length >= this.cfg.batchMaxParts) { truncated = true; break; }
      }
      const sv = screen(m, obj);
      if (sv === 'temp') {
        tempSeen = true; permRun = 0;
        if (!parts_.length && !cur.length && (cooling || exhausted)) { moreBeyond = true; break; }   // nothing packed and every further text entry would be dropped the same way
        continue;
      }
      if (sv === 'perm') { settle(m); permRun++; continue; }
      permRun = 0; cur.push(obj); curBytes += sz; curWire += wsz; settle(m); lastPacked = m.mid;
    }
    if (omitted) {
      this._rlog("serve_budget", `thread: serve of ${hex8(tid)} to ${hex8(ctl.sender)}: the outbound guard ${cooling ? 'is cooling down for this requester' : `budget was exhausted (${spent} ms, ${expiries} expiry)`}; ${omitted} entr${omitted === 1 ? 'y' : 'ies'} omitted (gap)`);
      if (!cooling) this._guardCool.set(ctl.sender, this.now() + this.cfg.guardCooldownMs);
      if (this._guardCool.size > 512) this._guardCool.delete(this._guardCool.keys().next().value);
    }
    if (!truncated && cur.length) parts_.push({ msgs: cur });
    if (moreBeyond && parts_.length) truncated = true;
    // Always continuable: if the FIRST examined entry was a temporary drop, lastHandled is null and no cursor could be named, so the requester
    // would never ask for the rest. Then the cursor skips ahead to the last entry actually packed (the leading temporary run is passed: a
    // wanted one is re-served via `want`; an unwanted one is re-served by the next cursorless sync -- see the want exception above).
    const finalCursor = truncated ? (lastHandled || lastPacked) : null;
    this._counters.unservable += unservable;
    if (!parts_.length) {
      if (capHit) this._rlog('examine_cap', `thread: serve of ${hex8(tid)} to ${hex8(ctl.sender)}: ${MAX_EXAMINE} consecutive permanently unservable entries: nothing to send (hard stall)`);
      return { ...none('nothing_to_send'), unservable };
    }
    const rid = ctl.rid;
    const out = [];
    parts_.forEach((p, i) => {
      const body = { a2a: 1, kind: 'a2a.thread.batch', rid, tid, messages: p.msgs, part: i + 1, of: parts_.length };   // envelope OBJECTS (no double escaping)
      if (truncated && finalCursor && i === parts_.length - 1) body.cursor = finalCursor;
      out.push(this._queueCtl(tid, ctl.sender, body, `${rid}-p${i + 1}`));
    });
    this._counters.served++;
    return { handled: true, out, ingested: 0, reason: 'served', unservable };
  }

  // Is our own message's copy for `recipient` held (content guard / lost authorization)? Fails closed on an unreadable manifest.
  _heldFor(tid, mid, recipient) {
    try { const man = this.store.getOutManifest(tid, mid); const r = man && man.state && man.state[recipient]; return !!r && r.state === 'held'; } catch { return true; }
  }

  // An own message may be served only once it actually reached a relay (>= 1 recipient relay_accepted|receipted).
  _leftTheBuilding(tid, mid) {
    try {
      const man = this.store.getOutManifest(tid, mid);
      return !!man && Object.values(man.state || {}).some((r) => r.state === 'relay_accepted' || r.state === 'receipted');
    } catch { return false; }
  }

  _noteRid(rid, tid, peer, cursor = null) {
    const t = this.now();
    this._sentRids.set(rid, { tid, peer, at: t, cursor });
    if (this._sentRids.size > 500) for (const [k, v] of this._sentRids) { if (t - v.at > 3600000 || this._sentRids.size > 500) this._sentRids.delete(k); else break; }
  }
  _hasUnresolved(tid) {
    try { if (Object.values(this.store.loadPlaceholders(tid)).some((e) => !e.lostAt && !e.arrivedAt)) return true; } catch { /* ignore */ }
    const c = this._graphs.get(tid);
    return !!(c && c.g.unverified().length);
  }
  _claimedId(entry) {
    try {
      const o = typeof entry === 'string' ? JSON.parse(entry) : entry;
      return o && typeof o === 'object' && typeof o.id === 'string' && HEX64.test(o.id) ? o.id : null;
    } catch { return null; }
  }
  _verifyBudget(peer, t) {
    const w = (this._verifyWin.get(peer) || []).filter((x) => t - x < 60000);
    this._verifyWin.set(peer, w);
    if (w.length >= this._lim('verifyPerPeerPerMin', peer)) return false;
    w.push(t);
    if (this._verifyWin.size > 1000) this._verifyWin.delete(this._verifyWin.keys().next().value);
    return true;
  }

  _noteResponsePart(ctl, lastMid) {
    let m = this._respLast.get(ctl.rid);
    if (!m) { m = new Map(); this._respLast.set(ctl.rid, m); if (this._respLast.size > 200) this._respLast.delete(this._respLast.keys().next().value); }
    if (lastMid) m.set(ctl.part, lastMid);
  }
  // time-window budget (not a lifetime counter): at most cfg.contMaxPerWindow follow-ups per (tid, peer) per cfg.contWindowSec; reset on progress
  _queueFollowUp(tid, peer, rid, cand, t) {
    const k = `${tid}|${peer}`;
    const ex = this._cont.find((x) => x.tid === tid && x.peer === peer);
    if (ex) { if (ex.rid === rid && ex.rank <= cand.rank) return; ex.rid = rid; ex.rank = cand.rank; ex.cursor = cand.cursor || undefined; return; }
    const win = (this._contWin.get(k) || []).filter((x) => t - x < this.cfg.contWindowSec * 1000);
    if (win.length >= this._lim('contMaxPerWindow', peer)) { this._contWin.set(k, win); this.log(`thread: follow-up budget for ${hex8(peer)}/${hex8(tid)} exhausted`); return; }
    win.push(t); this._contWin.set(k, win);
    this._cont.push({ tid, peer, rid, rank: cand.rank, cursor: cand.cursor || undefined, dueAt: t + Math.max(this.cfg.syncMinIntervalSec, this.cfg.serveMaxPerReqPerTidSec + 1) * 1000 });
  }

  // A batch is accepted only for a request we sent (rid) or for a thread where we currently have unresolved placeholders.
  // Work per record is bounded: duplicates (by claimed id) cost no signature verification; at most maxBatchEntriesPerCall NEW
  // entries are verified per call (the rest is reported as deferred and re-requested via a continuation sync).
  _ingestBatch(ctl, none) {
    const tid = ctl.tid; const sender = ctl.sender; const t = this.now();
    const sent = this._sentRids.get(ctl.rid);
    const solicited = !!(sent && sent.tid === tid && sent.peer === sender);
    if (!solicited && !this._hasUnresolved(tid)) return none('unsolicited');          // no graph is allocated for it
    const c = this._graph(tid); const g = c.g;
    if (g.genesisKnown() && !g.participants().includes(sender)) return none('not_participant');
    let ingested = 0; let invalid = 0; let any = false; let newSeen = 0; let deferred = 0; let throttled = 0; let lastMid = null; let stopped = false;
    // `lastMid` = the last entry fully handled BEFORE the first deferred/throttled one (the responder's cursor must not skip anything we dropped)
    const mark = (mid) => { if (!stopped && mid) lastMid = mid; };
    for (const entry of ctl.messages) {
      const claimed = this._claimedId(entry);
      if (claimed) {                                                                 // stored messages were verified when stored: a forged duplicate is simply ignored
        if (this.store.hasMessage(tid, claimed)) { mark(claimed); continue; }
        let ex = null; try { ex = this.inbox.get(claimed); } catch { ex = null; }
        if (ex) { mark(claimed); continue; }
      }
      if (newSeen >= this.cfg.maxBatchEntriesPerCall) { deferred++; stopped = true; continue; }
      if (!this._verifyBudget(sender, t)) { throttled++; deferred++; stopped = true; continue; }   // dropped by the budget = deferred (re-requested)
      newSeen++; this._counters.verified++;
      const raw = typeof entry === 'string' ? entry : JSON.stringify(entry);
      const v = validateEnvelope(raw, { transportSender: null });
      if (!v.ok || v.msg.tid !== tid) { invalid++; this._strike(sender); if (this._ignored(sender)) break; continue; }
      const msg = v.msg;
      mark(msg.mid);
      if (msg.author === this.selfHex) continue;               // never re-inject our own
      if (this.store.hasMessage(tid, msg.mid)) continue;
      let existing = null;
      try { existing = this.inbox.get(msg.mid); } catch { existing = null; }
      if (existing) continue;
      if (!this._budget(Buffer.byteLength(raw, 'utf8'), msg.author).ok) break;
      const put = this.inbox.put({ id: msg.mid, type: 'dm', from: msg.author, to: this.selfHex, content: raw, body: raw, wrap_created_at: Math.floor(t / 1000) }, { route: 'thread-recovery', to: this.selfHex });
      if (put.status === 'new') { ingested++; any = true; }
    }
    if (throttled) this.log(`thread: ${hex8(sender)} exceeded the signature-verification budget: ${throttled} entries dropped (deferred)`);
    if (any) { try { writeFileSync(join(this.a2aRoot, 'rescan'), String(t)); } catch (e) { this.log(`thread: rescan marker: ${e.message}`); } }
    const out = [];
    this._noteResponsePart(ctl, lastMid);
    // ONE follow-up per response: the earliest deferred point across ALL parts of the response (parts arrive as separate calls; the
    // responder serves one request per (requester, tid) per few seconds, so N parallel follow-ups would mostly be refused).
    // Candidate rank: (part number, 0) for a deferral inside a part; (Infinity) for the end-of-response cursor of a truncated response.
    // The continuation cursor is never LATER than the responder's: after a deferral we restart from the cursor of the request this response
    // answers (the responder's own start point), never from our last processed message (the responder may have withheld an entry before it);
    // deferred entries are re-served because they are not in our heads.
    let cand = null;
    if (deferred) cand = { rank: ctl.part, cursor: (solicited && sent.cursor) || null };
    else if (ctl.cursor && ctl.part === ctl.of) cand = { rank: Infinity, cursor: ctl.cursor };
    if (solicited) this._contInFlight.delete(`${tid}|${sender}`);
    if (ingested > 0 && solicited) this._contWin.delete(`${tid}|${sender}`);          // progress made: the budget starts over
    if (cand) this._queueFollowUp(tid, sender, ctl.rid, cand, t);
    const reasons = [];
    if (invalid) reasons.push(`invalid_entries:${invalid}`);
    if (deferred) reasons.push(`deferred:${deferred}`);
    return { handled: true, out, ingested, reason: reasons.length ? reasons.join(',') : undefined, ...(deferred ? { deferred } : {}) };
  }

  // ------------------------------------------------------------------ tick
  _jitter(mid, peer) { return parseInt(sha256hex(`${mid}|${peer}`).slice(0, 8), 16) % 2000; }

  _askPeers(tid, e, c) {
    const parts = c.g.participants();
    const order = [];
    for (const p of (e.citers || [])) order.push(p);
    for (const p of parts) order.push(p);
    return [...new Set(order)].filter((p) => p !== this.selfHex && (!parts.length || parts.includes(p)) && this._authorized(p) && this._capable(p) && !this._ignored(p));
  }

  tick() {
    const res = { sent: 0, lost: 0, resent: 0, backfill: false };
    const t0 = this.now();
    if (this._healPass || this._lastHealAt === null || t0 - this._lastHealAt >= this.cfg.healIntervalSec * 1000) {     // a pass in progress resumes on every tick (bounded slices)
      if (!this._healPass) this._lastHealAt = t0;
      try { const h = this.heal(); if (h.messages || h.outbox || h.pins) res.healed = h; } catch (e) { this.log(`thread: heal error: ${e.message}`); }
    }
    try { this._tickThreads(res); } catch (e) { this.log(`thread: tick error: ${e.stack || e.message}`); }
    try { this._tickResend(res); } catch (e) { this.log(`thread: tick resend error: ${e.message}`); }
    return res;
  }

  _tickThreads(res) {
    const t = this.now();
    const active = this._activeSet();
    let oldestRecv = null; let unresolvedLong = false; const longPh = [];
    const groups = new Map();                                    // tid|peer -> {tid, peer, wants:[], entries:[]}
    for (const tid of [...active]) {
      if (!Object.keys(this.store.loadPlaceholders(tid)).length) { active.delete(tid); continue; }
      const c = this._graph(tid);
      let changed = false; let live = 0;
      const ph = this.store.updatePlaceholders(tid, (ph) => {
      for (const e of Object.values(ph)) {
        if (e.lostAt || e.arrivedAt) continue;
        if (this._known(tid, e.mid, c)) continue;                // present locally (pending in our queue): not a gap
        if (t >= e.deadline) { e.lostAt = t; changed = true; res.lost++; this._lostEvent(tid, e); continue; }
        live++;
        if (t - e.firstReferencedAt >= this.cfg.backfillAfterSec * 1000) {
          unresolvedLong = true; longPh.push({ mid: e.mid, citers: (e.citers && e.citers.length ? e.citers : [e.citer]).filter(Boolean) });
          for (const m of e.citedBy || []) {
            const sm = this._storedMsg(tid, m); const pv = this.store.getMessage(tid, m);
            const rc = pv && pv.prov && Number.isFinite(pv.prov.receivedAt) ? pv.prov.receivedAt : e.firstReferencedAt;
            if (sm && (oldestRecv === null || rc < oldestRecv)) oldestRecv = rc;
          }
          if (oldestRecv === null || e.firstReferencedAt < oldestRecv) oldestRecv = e.firstReferencedAt;
        }
        if (e.total >= this.cfg.maxRounds) continue;
        const peers = this._askPeers(tid, e, c);
        if (!peers.length) continue;
        const nextDue = e.lastAskAt === undefined ? e.firstReferencedAt + this._jitter(e.mid, peers[0]) : e.lastAskAt + this.cfg.syncMinIntervalSec * 1000 + this._jitter(e.mid, peers[0]);
        if (t < nextDue) continue;
        const peer = peers.find((p) => !(e.asks && e.asks[p] && t - e.asks[p].at < this.cfg.negativeCacheSec * 1000));
        if (!peer) continue;
        const k = `${tid}|${peer}`;
        if (!groups.has(k)) groups.set(k, { tid, peer, wants: [], entries: [] });
        const grp = groups.get(k);
        if (grp.wants.length < LIMITS.MAX_WANT) { grp.wants.push(e.mid); grp.entries.push(e); }
      }
      return changed;
      });
      if (changed) for (const e of Object.values(ph)) if (e.lostAt === t) this._releaseCited(tid, e);
      // persist ask bookkeeping after groups are processed below (needs `ph` object): keep a handle
      for (const grp of groups.values()) if (grp.tid === tid) grp.ph = ph;
      if (!live && !Object.values(ph).some((e) => !e.lostAt && !e.arrivedAt)) active.delete(tid);
    }
    // A due continuation also carries the thread's current wants, and the responder serves ONE request per (requester, tid) per few
    // seconds: a placeholder sync to the same (tid, peer) in the same tick would be refused or would starve the continuation.
    const contKeys = new Set(this._cont.filter((x) => x.dueAt <= t && this.canSendTo(x.peer) && !this._ignored(x.peer)).map((x) => `${x.tid}|${x.peer}`));
    for (const [k, grp] of [...groups]) if (contKeys.has(k)) groups.delete(k);
    for (const grp of groups.values()) {
      const c = this._graph(grp.tid);
      const heads = c.g.heads().slice(0, LIMITS.MAX_HEADS);
      const want = uniqSorted(grp.wants);
      const rid = sha256hex(`${grp.tid}|${grp.peer}|${want.join(',')}|${t}`).slice(0, 16);
      this._queueCtl(grp.tid, grp.peer, { a2a: 1, kind: 'a2a.thread.sync', rid, tid: grp.tid, heads, want }, rid);
      this._noteRid(rid, grp.tid, grp.peer);
      res.sent++;
      // ask bookkeeping on the FRESH record under the lock (the tick-local snapshot may be stale); an entry resolved meanwhile is left alone
      this.store.updatePlaceholders(grp.tid, (fresh) => {
        let ch = false;
        for (const e of grp.entries) {
          const cur = fresh[e.mid];
          if (!cur || cur.lostAt || cur.arrivedAt) continue;
          cur.asks = cur.asks || {}; cur.asks[grp.peer] = { n: ((cur.asks[grp.peer] || {}).n || 0) + 1, at: t };
          cur.lastAskAt = t; cur.total = (cur.total || 0) + 1; ch = true;
        }
        return ch;
      });
    }
    // continuation syncs for paginated batches
    const dueCont = this._cont.filter((x) => x.dueAt <= t);
    this._cont = this._cont.filter((x) => x.dueAt > t);
    for (const x of dueCont) {
      if (!this.canSendTo(x.peer) || this._ignored(x.peer)) continue;
      const c = this._graph(x.tid);
      const rid = sha256hex(`${x.tid}|${x.peer}|${x.cursor}|${t}`).slice(0, 16);
      // the continuation also carries the thread's CURRENT unresolved placeholders: ancestors cited by heads we still lack are part of the closure
      this._queueCtl(x.tid, x.peer, { a2a: 1, kind: 'a2a.thread.sync', rid, tid: x.tid, heads: c.g.heads().slice(0, LIMITS.MAX_HEADS), want: this._wantFor(x.tid, c), ...(x.cursor ? { cursor: x.cursor } : {}) }, rid);
      this._noteRid(rid, x.tid, x.peer, x.cursor || null);
      this._contInFlight.set(`${x.tid}|${x.peer}`, { cursor: x.cursor, sentAt: t, tries: (x.retries || 0) + 1 });
      res.sent++;
    }
    // a continuation whose answer never came (refused by the responder's rate limit, dropped, lost) is retried a few times
    for (const [k, f] of [...this._contInFlight]) {
      if (t - f.sentAt < 60000) continue;
      this._contInFlight.delete(k);
      const [tid, peer] = k.split('|');
      if (f.tries < 3 && !this._cont.some((x) => x.tid === tid && x.peer === peer)) this._cont.push({ tid, peer, rid: null, rank: Infinity, cursor: f.cursor, dueAt: t, retries: f.tries });
    }
    // deep relay backfill (expensive fallback), rate limited and capped at 7 days
    if (unresolvedLong) {
      const file = join(this.store.threadsDir, 'backfill-request.json');
      let last = this._lastBackfillAt;
      const cur = safeJson(file); if (cur && Number.isFinite(cur.requestedAt)) last = Math.max(last, cur.requestedAt);
      if (t - last >= this.cfg.backfillMinIntervalSec * 1000 && this._backfillGate(longPh, t)) {
        const nowS = Math.floor(t / 1000);
        let since = Math.floor((oldestRecv === null ? t : oldestRecv) / 1000) - 3 * 86400;
        since = Math.max(since, nowS - 7 * 86400);
        mkdirSync(this.store.threadsDir, { recursive: true, mode: 0o700 });
        atomicWrite(file, JSON.stringify({ since, requestedAt: t }));
        this._lastBackfillAt = t; res.backfill = true;
      }
    }
  }

  // current unresolved placeholder mids of a thread (persisted unresolved + graph-referenced-but-absent), sorted, <= MAX_WANT
  _wantFor(tid, c) {
    const out = new Set();
    try { for (const e of Object.values(this.store.loadPlaceholders(tid))) if (!e.lostAt && !e.arrivedAt && !this._known(tid, e.mid, c)) out.add(e.mid); } catch { /* ignore */ }
    for (const p of c.g.placeholders()) out.add(p.mid);
    return [...out].sort(cmp).slice(0, LIMITS.MAX_WANT);
  }

  // Relay backfill budget: one backfill per distinct unresolved-placeholder set per hour, and each citing author may cause at
  // most cfg.backfillAuthorSetsPerDay distinct backfill-triggering sets per day (placeholders cited ONLY by exhausted authors are ignored).
  _backfillGate(longPh, t) {
    const day = 86400000;
    for (const [a, m] of this._backfillAuthor) { for (const [k, ts] of m) if (t - ts >= day) m.delete(k); if (!m.size) this._backfillAuthor.delete(a); }
    const exhausted = (a) => { const m = this._backfillAuthor.get(a); return !!m && m.size >= this.cfg.backfillAuthorSetsPerDay; };
    const eligible = longPh.filter((x) => !(x.citers.length && x.citers.every(exhausted)));
    if (!eligible.length) return false;
    const key = sha256hex(eligible.map((x) => x.mid).sort(cmp).join(',')).slice(0, 16);
    const last = this._backfillSets.get(key);
    if (last !== undefined && t - last < this.cfg.backfillSetMinIntervalSec * 1000) return false;
    for (const x of eligible) for (const a of x.citers) { if (!this._backfillAuthor.has(a)) this._backfillAuthor.set(a, new Map()); this._backfillAuthor.get(a).set(key, t); }
    this._backfillSets.set(key, t);
    if (this._backfillSets.size > 2000) this._backfillSets.delete(this._backfillSets.keys().next().value);
    return true;
  }

  _tickResend(res) {
    const t = this.now();
    for (const p of this.store.pendingRecipients()) {
      if (p.state !== 'relay_accepted') continue;
      let man; try { man = this.store.getOutManifest(p.tid, p.mid); } catch { man = null; }
      if (!man || man.redacted || !man.json) continue;
      try { if (JSON.parse(man.json).receipts === false) continue; } catch { /* resend as before */ }   // nobody receipts a receipts:false message (replies, merges)
      const st = man.state[p.recipient] || {};
      const n = st.resends || 0;
      if (n >= this.cfg.maxResends) continue;
      const wait = (n === 0 ? this.cfg.receiptWaitSec : RESEND_BACKOFF_SEC[n]) * 1000;
      if (t - (st.since || 0) < wait) continue;
      if (!this.canSendTo(p.recipient) || !this._capable(p.recipient)) continue;
      const id = sha256hex(`${p.mid}|${p.recipient}`).slice(0, 32);
      // re-read the recipient: a receipt / CLI resend may have settled it since the (cached) pending list was built
      try { const fresh = this.store.getOutManifest(p.tid, p.mid); const fs = fresh && fresh.state && fresh.state[p.recipient]; if (!fs || fs.state !== 'relay_accepted' || (fs.resends || 0) !== n) continue; } catch { continue; }
      let rearmed = false;
      try {
        // conditional re-arm: ONLY from the settled `sent` / `failed` states. A live claim (`sending`, a CLI resend or the pump mid-send) and
        // a `creating`/`held` record are never overwritten (token mismatch, duplicate wire sends, wrong attempts).
        let ok = false;
        this.inbox.outboxUpdate(id, (o) => {
          if (o.state === 'sent' || o.state === 'failed') { o.state = 'pending'; o.nextAttemptAt = 0; ok = true; }
          else if (o.state === 'pending') ok = true;                  // already armed (nothing to overwrite): the pump / CLI will send it
          return o;
        });
        if (!ok) continue;
        rearmed = true;
      } catch (e) {
        if (e.code !== 'ENOENT') { this.log(`thread: resend ${hex8(id)}: ${e.message}`); continue; }
        this.inbox.outboxPut({ id, kind: 'thread-msg', to: p.recipient, convId: p.tid, msgId: p.mid, body: man.json }); rearmed = true;
      }
      if (rearmed) { this.store.markRecipient(p.tid, p.mid, p.recipient, 'pending', { resends: n + 1, lastResendAt: t }); res.resent++; }
    }
  }

  // ------------------------------------------------------------------ sending
  _checkRecipients(recipients, { newMultiGenesis = false } = {}) {
    const bad = recipients.filter((r) => !this._authorized(r));
    if (bad.length) { const e = codeErr('unauthorized_participants', `unauthorized participants: ${bad.map(hex8).join(',')}`); e.hex8 = bad.map(hex8); throw e; }
    if (newMultiGenesis) {
      const nc = recipients.filter((r) => !this._capable(r));
      if (nc.length) { const e = codeErr('participants_not_capable', `participants not thread-capable: ${nc.map(hex8).join(',')}`); e.hex8 = nc.map(hex8); throw e; }
    }
  }
  _requireKey() {
    if (!this.privHex) throw codeErr('no_key', 'no private key: cannot create thread messages');
    if (pubkeyXOnly(this.privHex) !== this.selfHex) throw codeErr('key_mismatch', 'privHex does not match selfHex');
  }
  _budgetOwn(json) {
    const b = this._budget(Buffer.byteLength(json, 'utf8'), this.selfHex);
    if (!b.ok) throw codeErr('budget_exceeded', `thread store budget exceeded (${b.reason})`);
  }

  // Persist an own message so that creation is RECOVERABLE after a crash at any point. Order of writes (each create-once):
  //   thread meta (genesis) -> OUT MANIFEST (the intent record: carries the signed json + recipients + outbox descriptors)
  //   -> message -> one outbox record per recipient.  heal() rebuilds whatever is missing from the manifest.
  //
  // ABORT: an ordinary in-process exception AFTER the manifest write (ENOSPC, meta conflict, ...) makes the caller report failure to the user;
  // the manifest is then marked `aborted` (outbox records held, message file discarded) so heal() never resurrects what the user was told
  // failed. Only a real crash (no abort marker) is healed. `abortOnError:false` for pinned replies, which are retried by design.
  _persistOwn(built, recipients, kindFor, msgIdFor, { abortOnError = true, created = null, defer = null } = {}) {
    const v = validateEnvelope(built.json, { transportSender: this.selfHex });
    if (!v.ok) throw codeErr('self_invalid', `own message does not validate: ${v.reason}`);
    const msg = v.msg;
    // The whole creation (and, on an in-process failure, the abort) is ONE critical section under the manifest lock: heal() takes the same
    // lock and re-reads `aborted` under it, so it can never rebuild from a stale non-aborted snapshot. Outbox records are created in the
    // unclaimable `creating` state and only flipped to `pending` (claimable by the worker pump / CLI) once every one of them exists.
    return this.store.inbox.withLock(`mf-${msg.mid}`, () => {
      let manifestMade = false;
      try {
        if (msg.genesis) this.store.putThreadMeta(msg.tid, { topic: msg.topic, participants: msg.participants, author: msg.author, ts: msg.ts });
        const ob = {};
        for (const to of recipients) ob[to] = { kind: kindFor(to), msgId: msgIdFor(to) };
        manifestMade = this.store.putOutManifest(msg.tid, msg.mid, { recipients, json: built.json, createdAt: this.now(), ob }).status === 'new';
        if (manifestMade && created) created.push(msg.mid);
        this.store.putMessage(msg, built.json, { route: 'local', carrier: this.selfHex, receivedAt: this.now(), recordId: null, direct: false });
        const ids = [];
        for (const to of recipients) ids.push(this._makeOutbox({ mid: msg.mid, tid: msg.tid, to, kind: ob[to].kind, msgId: ob[to].msgId, json: built.json }));
        if (defer) defer.push({ tid: msg.tid, mid: msg.mid, ids });         // the caller commits all messages of one creation together
        else this._commitOutboxes(ids);
        const c = this._graphs.get(msg.tid); if (c) { c.g.addMessage(msg); c.known.add(msg.mid); }
        return ids;
      } catch (e) {
        if (abortOnError && manifestMade && !(e && e.crash === true)) this._abortOwn(msg.tid, msg.mid, e, { locked: true });   // e.crash: test seam modelling a process death (nothing runs after a real one)
        throw e;
      }
    });
  }
  // One own-message outbox record in the unclaimable `creating` state, with its outbound ledger created FIRST (so whichever process sends
  // it - the worker pump or the CLI - the ledger already exists and receipts/replies correlate). Idempotent.
  _makeOutbox({ mid, tid, to, kind, msgId, json }) {
    const id = sha256hex(`${mid}|${to}`).slice(0, 32);
    try {
      if (!this.inbox.outboundGet(id)) {
        let text = ''; try { text = String(JSON.parse(json).text ?? ''); } catch { /* not json: no text */ }
        this.inbox.outboundStage(id, 'publish_queued', { to, convId: tid }, { to, convId: tid, sent: text.slice(0, 4000) });
      }
    } catch (e) { this.log(`thread: outbound ledger ${hex8(id)}: ${e.message}`); }
    this.inbox.outboxPut({ id, kind, to, convId: tid, msgId, body: json, state: 'creating' });
    return id;
  }
  // creating -> pending (claimable). Never touches any other state, so a record already claimed/sent/held is left alone.
  // NEVER throws: a commit that fails partway (an ob-<id> lock timeout, ...) must not make the caller abort a creation whose first records
  // are already `pending` (the pump may have claimed and sent them) - the user would be told "failed" about a message that went out. The
  // records that could not be flipped stay `creating`; heal() (every worker tick, or the next CLI call) commits them. -> number left uncommitted.
  _commitOutboxes(ids) {
    let left = 0;
    for (const id of ids) {
      try { this.inbox.outboxUpdate(id, (o) => { if (o.state === 'creating') o.state = 'pending'; return o; }); }
      catch (e) { if (e.code !== 'ENOENT') { left++; this.log(`thread: outbox commit ${hex8(id)} deferred to heal: ${e.message}`); } }
    }
    return left;
  }
  // Mark an own message whose creation failed in-process as aborted: manifest flagged, outbox records held (never claimed; a live claim is
  // cancelled), message file removed. Refused once any recipient reached a relay (the message is real). `locked`: caller holds mf-<mid>.
  _abortOwn(tid, mid, cause, { locked = false } = {}) {
    const run = () => {
      const man = this.store.getOutManifest(tid, mid);
      const ids = ((man && man.recipients) || []).map((to) => sha256hex(`${mid}|${to}`).slice(0, 32));
      for (const id of ids) { const o = this.inbox.outboxList((x) => x.id === id)[0]; if (o && (o.state === 'sent' || o.state === 'sending')) return false; }   // on a relay, or being sent right now: real (never flip a live claim to held)
      if (!this.store.abortManifest(tid, mid, (cause && (cause.code || cause.message)) || 'error', { locked: true })) return false;
      for (const id of ids) {
        try {
          this.inbox.outboxUpdate(id, (o) => {
            if (['creating', 'pending', 'failed', 'sending'].includes(o.state)) { o.state = 'held'; o.lastError = 'message_aborted'; delete o.sendingAt; delete o.claimToken; }
            return o;
          });
        } catch (e) { if (e.code !== 'ENOENT') this.log(`thread: abort outbox ${hex8(id)}: ${e.message}`); }
      }
      this.store.discardMessage(tid, mid);
      this._dropGraph(tid);
      return true;
    };
    try { return locked ? run() : this.store.inbox.withLock(`mf-${mid}`, run); }
    catch (e) { this.log(`thread: abort ${hex8(mid)}: ${e.message}`); return false; }
  }

  // Idempotent repair of half-created own messages (crash between the persistence steps). Safe to call at any time, from any process.
  //   messages: stored from a manifest whose message is missing   outbox: records recreated for recipients that lack one
  //   pins: reply pins that had no manifest yet (message + manifest + outbox created from the pin)
  // COST MODEL: a pass is a sliced walk over threads. Manifests found DONE (nothing outstanding) are remembered; on later passes they are
  // skipped by a single stat() unless their file changed since the previous pass (so only manifests with outstanding recipients plus
  // manifests newer than the last pass are read). Reply pins are likewise examined only when newer than the previous pass (all of them on
  // the first pass after a restart). Each manifest first gets CHEAP checks (message file exists, every outstanding recipient's outbox
  // file exists); the full validateEnvelope + signature check runs ONLY when a repair is actually needed. The call never blocks longer
  // than cfg.healBudgetMs (~50 ms): the pass is resumed by the next call/tick. Aborted manifests are skipped.
  // At most one log line per reason per 30 s (a flood of sync requests must not flood the log); suppressed lines are counted.
  _rlog(reason, msg) {
    const t = Date.now(); const last = this._rlogAt.get(reason);
    if (last && t - last.at < 30000) { last.n++; return; }
    this._rlogAt.set(reason, { at: t, n: 0 });
    if (this._rlogAt.size > 32) this._rlogAt.delete(this._rlogAt.keys().next().value);
    this.log(last && last.n ? `${msg} (+${last.n} similar suppressed)` : msg);
  }
  // Insert/refresh a transient-repair retry entry; a NEW key at the cap evicts the oldest (shared by heal() and its test).
  _retryPut(rkey, n) {
    if (!this._healRetry.has(rkey) && this._healRetry.size >= HEAL_RETRY_CAP) this._healRetry.delete(this._healRetry.keys().next().value);
    this._healRetry.set(rkey, { n, next: Date.now() + 1000 });
  }
  heal(o = {}) {
    const res = { messages: 0, outbox: 0, pins: 0 };
    Object.defineProperties(res, { done: { value: false, writable: true }, checked: { value: 0, writable: true } });   // non-enumerable: the 3-field shape is stable
    const budgetNs = BigInt(Math.round((o.budgetMs ?? this.cfg.healBudgetMs) * 1e6));
    const t0 = process.hrtime.bigint();
    const over = () => process.hrtime.bigint() - t0 > budgetNs;
    if (!this._healPass) this._healPass = { tids: this.store.listThreads(), ti: 0, mids: null, mi: 0, pins: null, pi: 0, startedAt: Date.now(), since: this._healSince };
    const P = this._healPass;
    outer: while (P.ti < P.tids.length) {
      const tid = P.tids[P.ti];
      if (P.mids === null) { try { P.mids = this.store._listJson(join(this.store.threadsDir, tid, 'out')); } catch { P.mids = []; } P.mi = 0; }
      while (P.mi < P.mids.length) {
        if (over()) break outer;
        const mid = P.mids[P.mi++]; res.checked++;
        try { this._healManifestTask(tid, mid, P, res); } catch (e) { this.log(`thread: heal manifest ${hex8(mid)}: ${e.message}`); }
      }
      if (P.pins === null) { try { P.pins = this.store.listReplyPins(tid); } catch { P.pins = []; } P.pi = 0; }
      while (P.pi < P.pins.length) {
        if (over()) break outer;
        const inb = P.pins[P.pi++]; res.checked++;
        const rkey = `${tid}|${inb}`; const rt = this._healRetry.get(rkey);
        if (rt && rt.next > Date.now()) continue;                           // backing off; stays in the retry set
        try {
          if (P.since !== null && !rt) { let m = 0; try { m = statSync(this.store._pinPath(tid, inb)).mtimeMs; } catch { continue; } if (m < P.since) continue; }
          this.store.withThreadLock(tid, () => this._healPin(tid, inb, res), { timeoutMs: 250 });
          this._healRetry.delete(rkey);
        } catch (e) {
          // a lock timeout (an old OWNERLESS lock needs ~2 s of accumulated observation before it can be reclaimed) or any other transient failure:
          // the pin must NOT age out of later passes. Keep it in a small bounded retry set (next attempt in 1 s, at most HEAL_RETRY_MAX tries).
          const n = (rt ? rt.n : 0) + 1;
          if (n > HEAL_RETRY_MAX) { this._healRetry.delete(rkey); this.log(`thread: heal pin ${hex8(inb)}: giving up after ${n - 1} attempts (${String(e && e.message).slice(0, 80)}); a restart's full pass retries it`); }
          else { this._retryPut(rkey, n); if (!/lock/i.test(String(e && e.message))) this.log(`thread: heal pin ${hex8(inb)}: ${e.message}`); }
        }
      }
      P.ti++; P.mids = null; P.pins = null;
    }
    if (P.ti >= P.tids.length) { res.done = true; this._healPass = null; this._healSince = P.startedAt - 5000; }
    this._counters.healed += res.messages + res.outbox + res.pins;
    return res;
  }
  _healManifestTask(tid, mid, P, res) {
    const key = `${tid}|${mid}`;
    if (P.since !== null && this._healDone.has(key)) {                      // known done: one stat, no read
      let m = 0; try { m = statSync(this.store._outPath(tid, mid)).mtimeMs; } catch { this._healDone.delete(key); return; }
      if (m < P.since) return;
      this._healDone.delete(key);
    }
    let man = null; try { man = this.store.getOutManifest(tid, mid); } catch { return; }
    if (!man || man.redacted || !man.json) return;
    if (man.aborted || !this.store._hasOutstanding(man)) { if (this._healDone.size < 200000) this._healDone.add(key); return; }
    const nr = (() => { try { return JSON.parse(man.json).receipts === false; } catch { return false; } })();
    let healthy = this.store.hasMessage(tid, mid);
    if (healthy) for (const to of man.recipients || []) {
      const st = (man.state || {})[to];
      if (st && this.store._recipientDone(st, nr)) continue;
      const ob = this._outboxRead(mid, to);
      if (!ob || ob.state === 'creating') { healthy = false; break; }                                          // missing / never committed
      if (ob.state === 'sent' && !(st && (st.state === 'relay_accepted' || st.state === 'receipted'))) { healthy = false; break; }   // sent but not reconciled
    }
    if (healthy) return;
    this._healManifest(man, res);
  }
  _outboxRead(mid, to) {
    try { return JSON.parse(readFileSync(join(this.inbox.dirs.outbox, `${sha256hex(`${mid}|${to}`).slice(0, 32)}.json`), 'utf-8')); } catch { return null; }
  }
  // The repair runs under the thread lock (a creation in this process or another holds it for its whole duration, merges included) and the
  // manifest lock, and RE-READS the manifest there: an aborted manifest is never rebuilt from the stale snapshot taken by the cheap check.
  _healManifest(man, res) {
    if (!man.json || man.redacted || man.aborted) return;        // intent bytes gone (retention) / creation was aborted: nothing to rebuild
    try {
      this.store.withThreadLock(man.tid, () => this.store.inbox.withLock(`mf-${man.mid}`, () => {
        const fresh = this.store.getOutManifest(man.tid, man.mid);
        if (!fresh || fresh.aborted || fresh.redacted || !fresh.json) return;
        this._healManifestLocked(fresh, res);
      }, { timeoutMs: 250 }), { timeoutMs: 250 });
    } catch (e) { if (!/lock/i.test(String(e && e.message))) throw e; this.log(`thread: heal ${hex8(man.mid)} deferred: ${e.message}`); }   // creator still working: next pass
  }
  _healManifestLocked(man, res) {
    this._counters.healValidated++;
    const v = validateEnvelope(man.json, { transportSender: this.selfHex });
    if (!v.ok || v.msg.mid !== man.mid || v.msg.tid !== man.tid || v.msg.author !== this.selfHex) { this.log(`thread: heal: manifest ${hex8(man.mid)} does not hold a valid own message`); return; }
    const msg = v.msg;
    if (!this.store.hasMessage(msg.tid, msg.mid)) {
      if (msg.genesis) this.store.putThreadMeta(msg.tid, { topic: msg.topic, participants: msg.participants, author: msg.author, ts: msg.ts });
      this.store.putMessage(msg, man.json, { route: 'local', carrier: this.selfHex, receivedAt: Number.isFinite(man.createdAt) ? man.createdAt : this.now(), recordId: null, direct: false });
      const c = this._graphs.get(msg.tid); if (c) { c.g.addMessage(msg); c.known.add(msg.mid); }
      res.messages++;
    }
    const nr = (() => { try { return JSON.parse(man.json).receipts === false; } catch { return false; } })();
    const ids = [];
    for (const to of man.recipients || []) {
      const st = (man.state || {})[to];
      if (st && this.store._recipientDone(st, nr)) continue;
      const id = sha256hex(`${man.mid}|${to}`).slice(0, 32);
      const cur = this._outboxRead(man.mid, to);
      if (cur && cur.state === 'sent') {                                 // delivered to a relay, only the manifest stamp was lost: reconcile, never retransmit
        if (!(st && (st.state === 'relay_accepted' || st.state === 'receipted'))) { try { this.store.markRecipient(man.tid, man.mid, to, 'relay_accepted', {}, { locked: true }); } catch (e) { this.log(`thread: heal reconcile ${hex8(id)}: ${e.message}`); } }
        continue;
      }
      if (!cur && st && st.state === 'relay_accepted') continue;         // already on a relay; a missing record is the resend timer's business
      const ob = (man.ob && man.ob[to]) || {};
      if (!cur) { this._makeOutbox({ mid: man.mid, tid: man.tid, to, kind: ob.kind || 'thread-msg', msgId: ob.msgId || man.mid, json: man.json }); res.outbox++; }
      ids.push(id);
    }
    this._commitOutboxes(ids);                                           // records stuck in `creating` (crash before the commit) become claimable
  }
  _healPin(tid, inb, res) {
    const pin = this.store.getReplyPin(tid, inb);
    if (!pin || !pin.json) return;
    if (this.store.getOutManifest(tid, pin.mid)) return;         // the manifest loop already repaired it
    const v = validateEnvelope(pin.json, { transportSender: this.selfHex });
    if (!v.ok || v.msg.mid !== pin.mid || v.msg.tid !== tid || v.msg.author !== this.selfHex) return;
    const meta = this.store.getThread(tid);
    const author = v.msg.to[0];
    if (!meta || !author) return;
    const recipients = (meta.participants || []).filter((p) => p !== this.selfHex && (p === author || this.canSendTo(p)));
    if (!recipients.includes(author) || !this.canSendTo(author)) return;
    const recId = this._recIdFor(inb, author);
    const hadMsg = this.store.hasMessage(tid, pin.mid);
    const missingOb = recipients.filter((to) => !existsSync(join(this.inbox.dirs.outbox, `${sha256hex(`${pin.mid}|${to}`).slice(0, 32)}.json`))).length;
    this._persistOwn({ json: pin.json }, recipients, (to) => (to === author ? 'reply' : 'reply_cc'), (to) => (to === author ? (recId || pin.mid) : pin.mid), { abortOnError: false });
    res.pins++; if (!hadMsg) res.messages++; res.outbox += missingOb;
  }

  // true when the signed reply to this thread record is already pinned (a retry must not sign another one)
  hasReplyPin(rec) {
    try {
      const v = validateEnvelope(typeof rec.body === 'string' ? rec.body : '', { transportSender: isRecoveryRec(rec) ? null : rec.from });
      if (!v.ok) return false;
      return !!this.store.getReplyPin(v.msg.tid, v.msg.mid);
    } catch { return false; }
  }

  // frontier -> {parents, mergeMids}; creates merge messages first when the frontier exceeds 16
  _frontier(tid, g, recipients, madeAcc = null, defer = null) {
    const heads = g.heads();
    let own = null;
    for (const m of g.topoOrder()) if (g.get(m).author === this.selfHex) own = m;
    let { parents, merges } = planParents(heads, own);
    const mergeMids = [];
    while (merges.length) {
      const created = [];
      for (const grp of merges) {
        const b = buildMessage({ privHex: this.privHex, kind: 'a2a.thread.merge', tid, to: [], parents: grp, ts: this.now(), text: '', receipts: false });
        this._budgetOwn(b.json);
        this._persistOwn(b, recipients, () => 'thread-msg', () => b.mid, { created: madeAcc, defer });
        g.addMessage(this._storedMsg(tid, b.mid));
        created.push(b.mid); mergeMids.push(b.mid);
      }
      ({ parents, merges } = planParents([...parents, ...created], null));
    }
    return { parents, mergeMids };
  }

  createMessage(o = {}) {
    this._requireKey();
    const { topic = '', skill, text = '', kind = 'a2a.message', receipts = true } = o;
    let { tid = null } = o;
    const to = uniqSorted(o.to || []); const cc = uniqSorted(o.cc || []);
    for (const x of [...to, ...cc]) if (!HEX64.test(String(x))) throw codeErr('bad_arg', 'to/cc must be 64-hex');
    if (to.includes(this.selfHex) || cc.includes(this.selfHex)) throw codeErr('bad_to', 'to/cc must not include self');
    if (to.some((x) => cc.includes(x))) throw codeErr('bad_cc', 'a participant cannot be both to and cc');

    if (tid === null || tid === undefined) {
      if (kind !== 'a2a.message') throw codeErr('bad_kind', 'genesis must be a2a.message');
      const parts = uniqSorted([...(o.participants || []), this.selfHex, ...to, ...cc]);
      for (const x of parts) if (!HEX64.test(String(x))) throw codeErr('bad_arg', 'participants must be 64-hex');
      if (parts.length < LIMITS.MIN_PARTICIPANTS || parts.length > LIMITS.MAX_PARTICIPANTS) throw codeErr('bad_participants', 'participants must be 2..8');
      const recipients = parts.filter((p) => p !== this.selfHex);
      this._checkRecipients(recipients, { newMultiGenesis: parts.length > 2 });
      const b = buildMessage({ privHex: this.privHex, kind: 'a2a.message', tid: null, topic, participants: parts, to, skill, ts: this.now(), text, receipts });
      this._budgetOwn(b.json);
      const ids = this._persistOwn(b, recipients, () => 'thread-msg', () => b.mid);
      return { mid: b.mid, tid: b.tid, json: b.json, recipients, outboxIds: ids, merges: [] };
    }
    if (!HEX64.test(String(tid))) throw codeErr('bad_tid', 'tid must be 64-hex');
    if (kind !== 'a2a.message' && kind !== 'a2a.reply') throw codeErr('bad_kind', `unsupported kind ${kind}`);
    const defer = [];                                   // {mid, ids} of every own message of THIS call, committed together
    const made = [];                                    // merge manifests created by THIS call (aborted together with the message on failure)
    return this.store.withThreadLock(tid, () => {
      try { return this._createInThread(o, { tid, to, cc, kind, topic, skill, text, receipts }, made, defer); } catch (e) {
        if (!(e && e.crash === true)) for (const mid of made) this._abortOwn(tid, mid, e);
        throw e;
      }
    });
  }
  _createInThread(o, { tid, to, cc, kind, skill, text, receipts }, made, defer) {
    {
      const g = this._freshGraph(tid);
      if (!g.genesisKnown()) throw codeErr('unknown_thread', 'thread genesis is not known locally');
      const parts = g.participants();
      if (!parts.includes(this.selfHex)) throw codeErr('not_participant', 'we are not a participant of this thread');
      for (const x of [...to, ...cc]) if (!parts.includes(x)) throw codeErr('to_not_participant', 'to/cc must be participants');
      const recipients = parts.filter((p) => p !== this.selfHex);
      this._checkRecipients(recipients);
      if (o.re && !g.has(o.re)) throw codeErr('bad_re', 'reply target is not a known message of this thread');
      // parents come from what we have actually DELIVERED/seen: a foreign message that is only stored (queued/held for us) is not a parent yet
      const { parents, mergeMids } = this._frontier(tid, this._deliveredView(tid, g, o.re || null), recipients, made, defer);
      const b = buildMessage({ privHex: this.privHex, kind, tid, to, parents, re: o.re, skill, ts: this.now(), text, receipts });
      this._budgetOwn(b.json);
      const ids = this._persistOwn(b, recipients, () => 'thread-msg', () => b.mid, { created: made, defer });
      this._commitDeferred(defer);                      // merges + message become claimable together, only once all of them exist
      return { mid: b.mid, tid, json: b.json, recipients, outboxIds: ids, merges: mergeMids };
    }
  }

  _commitDeferred(defer) { for (const d of defer) this._commitOutboxes(d.ids); }

  // `g` minus the messages that are stored but not yet delivered to us (pending in our queue); `keep` is always retained.
  _deliveredView(tid, g, keep) {
    const c = this._graph(tid); const v = new ThreadGraph(tid);
    for (const mid of g.topoOrder()) { const m = g.get(mid); if (mid !== keep && m.author !== this.selfHex && this._outcome(tid, mid, c).o === 'pending') continue; v.addMessage(m); }
    return v;
  }

  prepareReply(rec, text) {
    this._requireKey();
    const body = typeof rec.body === 'string' ? rec.body : '';
    const v = validateEnvelope(body, { transportSender: isRecoveryRec(rec) ? null : rec.from });
    if (!v.ok) throw codeErr('not_thread_record', `not a valid thread record: ${v.reason}`);
    const msg = v.msg; const tid = msg.tid;
    if (msg.author === this.selfHex) throw codeErr('bad_arg', 'cannot reply to our own message');
    return this.store.withThreadLock(tid, () => {
      let pin = this.store.getReplyPin(tid, msg.mid);
      let status = 'existing'; let g = null;
      if (!pin) {
        g = this._freshGraph(tid);
        if (!g.genesisKnown()) throw codeErr('unknown_thread', 'thread genesis is not known locally');
        if (!g.participants().includes(this.selfHex)) throw codeErr('not_participant', 'we are not a participant of this thread');
        if (!g.has(msg.mid)) throw codeErr('unknown_message', 'answered message is not stored');
        if (!this._authorized(msg.author)) { const e = codeErr('unauthorized_participants', `unauthorized addressee: ${hex8(msg.author)}`); e.hex8 = [hex8(msg.author)]; throw e; }
        const all = g.participants().filter((p) => p !== this.selfHex);
        const recipients = all.filter((p) => this._authorized(p));
        const { parents } = this._frontier(tid, this._deliveredView(tid, g, msg.mid), recipients);   // never claim to have seen a message that is still queued/held for us
        const b = buildMessage({ privHex: this.privHex, kind: 'a2a.reply', tid, to: [msg.author], re: msg.mid, parents, ts: this.now(), text, receipts: false });
        this._budgetOwn(b.json);
        const r = this.store.pinReply(tid, msg.mid, { mid: b.mid, json: b.json });   // create-once BEFORE any outbox write
        pin = r.pin; status = r.pinned;
      }
      if (!pin.json) throw codeErr('redacted', 'pinned reply was redacted by retention');
      const gr = g || this._freshGraph(tid);
      const all = gr.participants().filter((p) => p !== this.selfHex);
      const recipients = all.filter((p) => p === msg.author || this._authorized(p));
      if (!recipients.includes(msg.author) || !this._authorized(msg.author)) { const e = codeErr('unauthorized_participants', `unauthorized addressee: ${hex8(msg.author)}`); e.hex8 = [hex8(msg.author)]; throw e; }
      const man = this.store.getOutManifest(tid, pin.mid);
      const rcpt = man ? man.recipients : recipients;
      const ids = this._persistOwn({ json: pin.json }, rcpt, (to) => (to === msg.author ? 'reply' : 'reply_cc'), (to) => (to === msg.author ? rec.id : pin.mid), { abortOnError: false });
      return { mid: pin.mid, json: pin.json, recipients: [...rcpt], outboxIds: ids, pinned: status };
    });
  }

  // ------------------------------------------------------------------ views
  threadView(tid) {
    const meta = this.store.getThread(tid);
    const c = this._graph(tid); const g = c.g;
    const order = g.topoOrder().map((mid) => {
      const m = g.get(mid);
      let state;
      if (m.author === this.selfHex) state = 'own';
      else { const oc = this._outcome(tid, mid, c); state = oc.o; }
      let flags = [];
      if (m.author !== this.selfHex) { const r = this._ledgerFor(mid, [m.author]); if (r && Array.isArray(r.threadFlags)) flags = [...r.threadFlags]; }
      return { mid, author: m.author, ts: m.ts, kind: m.kind, parents: [...m.parents], state, flags };
    });
    const ph = this.store.loadPlaceholders(tid);
    return { meta, order, placeholders: Object.values(ph).map((e) => ({ ...e })), heads: g.heads() };
  }

  listThreads() {
    const out = [];
    for (const tid of this.store.listThreads()) {
      try {
        const meta = this.store.getThread(tid);
        const g = this._graph(tid).g;
        const ph = Object.values(this.store.loadPlaceholders(tid));
        const order = g.topoOrder();
        out.push({ tid, topic: meta ? meta.topic : '', participants: meta ? meta.participants : [], messages: g.size(), heads: g.heads().length,
          unresolved: ph.filter((e) => !e.lostAt && !e.arrivedAt).length, lost: ph.filter((e) => e.lostAt && !e.arrivedAt).length,
          lastTs: order.length ? g.get(order[order.length - 1]).ts : 0, genesisKnown: g.genesisKnown() });
      } catch (e) { this.log(`thread: list ${hex8(tid)}: ${e.message}`); }
    }
    return out;
  }

  stats() {
    const t = this.now();
    let lost = 0; let restricted = 0; let held = 0; const tids = this.store.listThreads();
    for (const tid of tids) {
      try {
        for (const e of Object.values(this.store.loadPlaceholders(tid))) if (e.lostAt && !e.arrivedAt) lost++;
        const meta = this.store.getThread(tid);
        if (meta && this._unauthorizedOf(meta.participants || []).length) restricted++;
      } catch { /* ignore */ }
    }
    try { held = this.inbox.list((r) => r.state === 'queued' && r.threadHold !== undefined).length; } catch { /* ignore */ }
    let ignored = 0;
    const peers = safeJson(join(this.store.threadsDir, 'peers.json')) || {};
    for (const p of Object.values(peers)) if (p && p.ignoredUntil > t) ignored++;
    let pending = 0; try { pending = this.store.pendingRecipients().length; } catch { /* ignore */ }
    let heldRecipients = 0; try { heldRecipients = this.store.heldRecipients().length; } catch { /* ignore */ }
    let rh = {}; try { if (typeof this.registry?.health === 'function') rh = this.registry.health(); } catch { /* ignore */ }
    return { ...rh, limitHits: this._counters.limitHits, strikesTotal: Object.values(peers).reduce((a, p) => a + ((p && p.strikes) || 0), 0), threads: tids.length, held, lostPlaceholders: lost, pendingRecipients: pending, heldRecipients, restrictedThreads: restricted, ignoredPeers: ignored };
  }
}

export default ThreadService;
