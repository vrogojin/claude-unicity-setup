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

import { readFileSync, readdirSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { sha256hex, pubkeyXOnly } from './a2a-thread-crypto.mjs';
import { LIMITS, strictParse, validateEnvelope, validateControl, buildMessage, planParents, ThreadGraph } from './a2a-thread.mjs';

const HEX64 = /^[0-9a-f]{64}$/;
const DELIVERED = new Set(['dispatched', 'started', 'finished', 'reply_queued', 'replied', 'ambiguous', 'needs_approval', 'context_only']);
const OPAQUE = new Set(['skipped', 'denied', 'quarantined', 'review', 'loop_suppressed']);
const PENDING = new Set(['received', 'queued', 'leased']);
const DEFAULT_CFG = Object.freeze({
  enabled: true, gapTimeoutSec: 120, catchUpSec: 3600, receiptWaitSec: 90, contextMessages: 8, syncMinIntervalSec: 10,
  backfillAfterSec: 15, backfillMinIntervalSec: 30, maxRounds: 5, maxUnresolvedPerAuthor: 8, maxPlaceholdersPerThread: 64,
  maxUnverifiedPerThread: 32, maxUnresolvedGenesisPerPeer: 32, maxThreadsPerPeer: 200, maxNewThreadsPerPeerPerHour: 20,
  maxInvalidPerPeerPerMin: 10, serveMaxPerReqPerTidSec: 10, serveMaxPerMin: 20, batchMaxBytes: 40000,
  negativeCacheSec: 600, maxResends: 3, strikesToIgnore: 3, ignoreSec: 3600,
});
const RESEND_BACKOFF_SEC = [null, 300, 900];   // wait before resend #1 is cfg.receiptWaitSec
const hex8 = (s) => String(s).slice(0, 8);
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const uniqSorted = (a) => [...new Set(a)].sort(cmp);
const CTRL_CHARS = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u2028\\u2029\\u202a-\\u202e\\u2066-\\u2069]', 'g');

function codeErr(code, message) { const e = new Error(message || code); e.code = code; return e; }
function isRecoveryRec(rec) { return rec && rec.route === 'thread-recovery'; }
function msOf(iso, dflt = null) { const n = Date.parse(iso); return Number.isFinite(n) ? n : dflt; }
function safeJson(path) { try { return JSON.parse(readFileSync(path, 'utf-8')); } catch { return null; } }
function atomicWrite(path, data) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  renameSync(tmp, path);
}

export class ThreadService {
  constructor({ a2aRoot, inbox, store, selfHex, privHex = null, cfg = {}, registry, now = () => Date.now(), log = () => {} }) {
    if (!HEX64.test(String(selfHex))) throw codeErr('bad_arg', 'selfHex must be 64 lowercase hex');
    this.a2aRoot = a2aRoot; this.inbox = inbox; this.store = store; this.selfHex = selfHex; this.privHex = privHex;
    this.cfg = { ...DEFAULT_CFG, ...cfg };
    this.registry = registry; this.now = now; this.log = log;
    this._graphs = new Map();          // tid -> {g, known:Set}
    this._invalidMemo = new Map();     // rec.id -> admit result for an invalid/limited record (idempotency)
    this._invalidWin = new Map();      // peer -> [ts]
    this._newThreadWin = new Map();    // author -> [ts]
    this._serveReq = new Map();        // requester|tid -> last ts
    this._serveWin = [];               // global serve timestamps
    this._cont = [];                   // pending continuation syncs {tid, peer, cursor, dueAt}
    this._contCount = new Map();       // tid|peer -> count (bounded)
    this._active = null;               // Set of tids that may hold unresolved placeholders (lazy seed)
    this._lastBackfillAt = 0;
    this._counters = { invalidControl: 0, served: 0, ingested: 0 };
  }

  // ------------------------------------------------------------------ small helpers
  _authorized(hex) {
    try { const s = this.registry.status(hex); return !!(s && s.authorized); } catch { return false; }
  }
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
    if (!c) { c = { g: new ThreadGraph(tid), known: new Set() }; this._graphs.set(tid, c); }
    let names = [];
    try { names = readdirSync(this._msgsDir(tid)); } catch { /* no dir yet */ }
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
    try {
      const body = rec && typeof rec.body === 'string' ? rec.body : '';
      if (!body.includes('"thread"')) return false;
      const p = strictParse(body);
      if (!p.ok) return false;
      const o = p.value;
      if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
      if (o.kind === 'a2a.thread.sync' || o.kind === 'a2a.thread.batch') return false;
      return Object.prototype.hasOwnProperty.call(o, 'thread');
    } catch { return false; }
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
    if (!body.includes('"thread"')) return { action: 'plain', flags: [] };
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
    const ing = this._ingest(rec, msg, body, recovery);
    if (ing.res) return ing.res;
    const c = ing.c;
    const g = c.g;
    const base = { tid, mid: msg.mid, parents: [...msg.parents] };
    if (g.genesisKnown() && !g.participants().includes(this.selfHex)) return this._invalid(rec, 'self_not_participant');

    const flags = [];
    const unauth = g.genesisKnown() ? this._unauthorizedOf(g.participants()) : [];
    if (unauth.length) flags.push(`unauthorized_participants:${unauth.map(hex8).join(',')}`);

    // ---- gate
    const t = this.now();
    const gapMs = this.cfg.gapTimeoutSec * 1000;
    const pendingMaxMs = Math.max(this.cfg.catchUpSec, 2 * this.cfg.gapTimeoutSec) * 1000;
    const ph = this.store.loadPlaceholders(tid);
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
        if (unresolvedByAuthor >= this.cfg.maxUnresolvedPerAuthor) { budgetBypass = true; lostMissing.push(mid); flags.includes('gap_budget') || flags.push('gap_budget'); return; }
        if (Object.values(ph).filter((x) => !x.lostAt && !x.arrivedAt).length >= this.cfg.maxPlaceholdersPerThread) { budgetBypass = true; lostMissing.push(mid); flags.includes('gap_cap') || flags.push('gap_cap'); return; }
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
    for (const [p, oc] of parentOutcomes) {
      if (oc.o === 'missing') considerMissing(p, 'parent');
      else if (oc.o === 'pending') {
        const age = oc.rec ? t - (msOf(oc.rec.receivedAt, t)) : 0;
        if (age > pendingMaxMs) { lostMissing.push(p); flags.includes('gap') || flags.push('gap'); } else { pendingWait = true; holdUntil = Math.min(holdUntil, t + gapMs); }
      } else if (oc.o === 'delivered' && oc.rec && Array.isArray(oc.rec.threadFlags) && oc.rec.threadFlags.some((f) => f === 'gap' || f === 'inherited_gap' || f === 'gap_budget' || f === 'gap_cap')) inheritedGap = true;
      else if (oc.o === 'opaque' && oc.unauthorized) { /* resolves as opaque:unauthorized, never held on */ }
    }
    if (genesisMissing && !missing.includes(tid) && !lostMissing.includes(tid)) considerMissing(tid, 'genesis');
    if (phChanged) { this.store.savePlaceholders(tid, ph); this._activeSet().add(tid); }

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

    let action = 'deliver';
    const addressed = msg.to.includes(this.selfHex);
    const ageMs = t - (msOf(rec.receivedAt, t));
    if (msg.kind === 'a2a.thread.merge' || (rec.verdict && rec.verdict.kind === 'a2a.thread.merge') || !addressed) action = 'context';
    else if (ageMs > this.cfg.catchUpSec * 1000) { action = 'context'; flags.push('catch_up'); }
    else if (late) { if (this._hasDescendant(c, msg.mid, (m) => m.author === this.selfHex)) action = 'context'; }
    else if (this._hasDescendant(c, msg.mid, (m, oc) => m.author === this.selfHex || oc === 'delivered')) { action = 'context'; flags.push('catch_up'); }

    this._finalize(rec, flags);
    return { action, flags, thread: th };
  }

  _known(tid, mid, c) { return c.g.has(mid) || c.g.unverified().includes(mid) || this.store.hasMessage(tid, mid); }

  _hasDescendant(c, mid, pred) {
    const g = c.g; const kids = new Map();
    for (const m of g.topoOrder()) for (const p of g.get(m).parents) { if (!kids.has(p)) kids.set(p, []); kids.get(p).push(m); }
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
    const newThread = !g.genesisKnown() && g.size() === 0 && g.unverified().length === 0 && !this.store.hasThread(tid);
    const t = this.now();
    if (newThread) {
      if (msg.genesis) {
        if (this._threadsOf(msg.author) >= this.cfg.maxThreadsPerPeer) return { res: this._limit(rec, 'threads_per_peer') };
      } else if (this._unresolvedGenesisOf(msg.author) >= this.cfg.maxUnresolvedGenesisPerPeer) return { res: this._limit(rec, 'unresolved_genesis_per_peer') };
      const win = (this._newThreadWin.get(msg.author) || []).filter((x) => t - x < 3600000);
      if (win.length >= this.cfg.maxNewThreadsPerPeerPerHour) return { res: this._limit(rec, 'new_threads_per_hour') };
    } else if (!g.genesisKnown() && g.unverified().length >= this.cfg.maxUnverifiedPerThread) return { res: this._limit(rec, 'unverified_cap') };
    const b = this.store.budgetOk({ addBytes: Buffer.byteLength(raw, 'utf8') }, msg.author);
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
    const ph = this.store.loadPlaceholders(tid);
    if (ph[mid] && !ph[mid].arrivedAt) {
      if (ph[mid].lostAt) ph[mid].arrivedAt = t; else delete ph[mid];   // a LOST one stays (late-arrival detection); resolved ones go away
      this.store.savePlaceholders(tid, ph);
    }
    this._releaseChildren(tid, mid);
    return { c };
  }

  _limit(rec, which) { return this._invalid(rec, `limit_${which}`, 'skip', [`thread_limit:${which}`]); }

  _threadsOf(author) {
    let n = 0;
    for (const tid of this.store.listThreads()) { try { const m = this.store.getThread(tid); if (m && m.author === author) n++; } catch { /* ignore */ } }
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
    for (const m of c.g.topoOrder()) { const msg = c.g.get(m); if (msg.parents.includes(mid)) kids.push(msg); }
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
        if (m.author !== this.selfHex && this._outcome(msg.tid, m.mid, c).o !== 'delivered') continue;
        recent.push({ mid8: hex8(m.mid), author8: hex8(m.author), ts: m.ts, excerpt: Array.from(String(m.text || '').replace(CTRL_CHARS, ' ')).slice(0, 300).join('') });
      }
      recent.reverse();
      const cur = this.inbox.get(rec.id);
      const th = { mid8: hex8(msg.mid), author8: hex8(msg.author), parents: msg.parents.map(hex8) };
      if (msg.re) th.re8 = hex8(msg.re);
      return {
        tid: msg.tid, topic: g.topic(), participants, this: th,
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
    if ((last !== undefined && t - last < this.cfg.serveMaxPerReqPerTidSec * 1000) || this._serveWin.length >= this.cfg.serveMaxPerMin) return none('rate_limited');
    this._serveReq.set(key, t); this._serveWin.push(t);
    if (this._serveReq.size > 2000) this._serveReq.delete(this._serveReq.keys().next().value);

    let msgs = g.closure({ want: ctl.want, requesterHeads: ctl.heads });
    if (ctl.cursor) { const i = msgs.findIndex((m) => m.mid === ctl.cursor); if (i >= 0) msgs = msgs.slice(i + 1); }
    const items = [];
    for (const m of msgs) {
      const rec = this.store.getMessage(tid, m.mid);
      if (!rec || rec.redacted || typeof rec.raw !== 'string' || rec.raw === '') continue;
      items.push({ mid: m.mid, raw: rec.raw });
    }
    if (!items.length) return none('nothing_to_send');
    const max = this.cfg.batchMaxBytes;
    const overhead = Buffer.byteLength(JSON.stringify({ a2a: 1, kind: 'a2a.thread.batch', rid: 'x'.repeat(32), tid, messages: [], part: 5, of: 5, cursor: 'c'.repeat(64) }), 'utf8') + 8;
    const parts_ = []; let cur = []; let curBytes = overhead; let lastMid = null; let truncated = false;
    for (let i = 0; i < items.length; i++) {
      const sz = Buffer.byteLength(JSON.stringify(items[i].raw), 'utf8') + 1;
      if (overhead + sz > max) continue;                        // cannot ever fit alone: skip (logged)
      if (cur.length && (cur.length >= 64 || curBytes + sz > max)) {
        parts_.push({ raws: cur, last: lastMid }); cur = []; curBytes = overhead;
        if (parts_.length >= 5) { truncated = true; break; }
      }
      cur.push(items[i].raw); curBytes += sz; lastMid = items[i].mid;
    }
    if (!truncated && cur.length) parts_.push({ raws: cur, last: lastMid });
    if (!parts_.length) return none('nothing_to_send');
    const rid = ctl.rid;
    const out = [];
    parts_.forEach((p, i) => {
      const body = { a2a: 1, kind: 'a2a.thread.batch', rid, tid, messages: p.raws, part: i + 1, of: parts_.length };
      if (truncated && i === parts_.length - 1) body.cursor = p.last;
      out.push(this._queueCtl(tid, ctl.sender, body, `${rid}-p${i + 1}`));
    });
    this._counters.served++;
    return { handled: true, out, ingested: 0, reason: 'served' };
  }

  _ingestBatch(ctl, none) {
    const tid = ctl.tid; const sender = ctl.sender; const t = this.now();
    const c = this._graph(tid); const g = c.g;
    if (g.genesisKnown()) {
      if (!g.participants().includes(sender)) return none('not_participant');
    } else {
      // unknown thread: only accepted if we are actually waiting for it (we asked / hold messages of it)
      const ph = this.store.loadPlaceholders(tid);
      if (!Object.keys(ph).length && !g.unverified().length) return none('unsolicited');
    }
    let ingested = 0; let invalid = 0; let any = false;
    for (const entry of ctl.messages) {
      const raw = typeof entry === 'string' ? entry : JSON.stringify(entry);
      const v = validateEnvelope(raw, { transportSender: null });
      if (!v.ok || v.msg.tid !== tid) { invalid++; this._strike(sender); if (this._ignored(sender)) break; continue; }
      const msg = v.msg;
      if (msg.author === this.selfHex) continue;               // never re-inject our own
      if (this.store.hasMessage(tid, msg.mid)) continue;
      let existing = null;
      try { existing = this.inbox.get(msg.mid); } catch { existing = null; }
      if (existing) continue;
      if (!this.store.budgetOk({ addBytes: Buffer.byteLength(raw, 'utf8') }, msg.author).ok) break;
      const put = this.inbox.put({ id: msg.mid, type: 'dm', from: msg.author, to: this.selfHex, content: raw, body: raw, wrap_created_at: Math.floor(t / 1000) }, { route: 'thread-recovery', to: this.selfHex });
      if (put.status === 'new') { ingested++; any = true; }
    }
    if (any) { try { writeFileSync(join(this.a2aRoot, 'rescan'), String(t)); } catch (e) { this.log(`thread: rescan marker: ${e.message}`); } }
    const out = [];
    // paginated: ask for the next page later (the responder rate-limits one request per (requester, tid) per few seconds)
    if (ctl.cursor && ctl.part === ctl.of) {
      const k = `${tid}|${sender}`; const n = this._contCount.get(k) || 0;
      if (n < 20) { this._contCount.set(k, n + 1); this._cont.push({ tid, peer: sender, cursor: ctl.cursor, dueAt: t + Math.max(this.cfg.syncMinIntervalSec, this.cfg.serveMaxPerReqPerTidSec + 1) * 1000 }); }
    }
    return { handled: true, out, ingested, reason: invalid ? `invalid_entries:${invalid}` : undefined };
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
    try { this._tickThreads(res); } catch (e) { this.log(`thread: tick error: ${e.stack || e.message}`); }
    try { this._tickResend(res); } catch (e) { this.log(`thread: tick resend error: ${e.message}`); }
    return res;
  }

  _tickThreads(res) {
    const t = this.now();
    const active = this._activeSet();
    let oldestRecv = null; let unresolvedLong = false;
    const groups = new Map();                                    // tid|peer -> {tid, peer, wants:[], entries:[]}
    for (const tid of [...active]) {
      const ph = this.store.loadPlaceholders(tid);
      if (!Object.keys(ph).length) { active.delete(tid); continue; }
      const c = this._graph(tid);
      let changed = false; let live = 0;
      for (const e of Object.values(ph)) {
        if (e.lostAt || e.arrivedAt) continue;
        if (this._known(tid, e.mid, c)) continue;                // present locally (pending in our queue): not a gap
        if (t >= e.deadline) { e.lostAt = t; changed = true; res.lost++; this._lostEvent(tid, e); continue; }
        live++;
        if (t - e.firstReferencedAt >= this.cfg.backfillAfterSec * 1000) {
          unresolvedLong = true;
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
      if (changed) this.store.savePlaceholders(tid, ph);
      if (changed) for (const e of Object.values(ph)) if (e.lostAt === t) this._releaseCited(tid, e);
      // persist ask bookkeeping after groups are processed below (needs `ph` object): keep a handle
      for (const grp of groups.values()) if (grp.tid === tid) grp.ph = ph;
      if (!live && !Object.values(ph).some((e) => !e.lostAt && !e.arrivedAt)) active.delete(tid);
    }
    for (const grp of groups.values()) {
      const c = this._graph(grp.tid);
      const heads = c.g.heads().slice(0, LIMITS.MAX_HEADS);
      const want = uniqSorted(grp.wants);
      const rid = sha256hex(`${grp.tid}|${grp.peer}|${want.join(',')}|${t}`).slice(0, 16);
      this._queueCtl(grp.tid, grp.peer, { a2a: 1, kind: 'a2a.thread.sync', rid, tid: grp.tid, heads, want }, rid);
      res.sent++;
      for (const e of grp.entries) {
        const cur = grp.ph[e.mid];
        cur.asks = cur.asks || {}; cur.asks[grp.peer] = { n: ((cur.asks[grp.peer] || {}).n || 0) + 1, at: t };
        cur.lastAskAt = t; cur.total = (cur.total || 0) + 1;
      }
      this.store.savePlaceholders(grp.tid, grp.ph);
    }
    // continuation syncs for paginated batches
    const dueCont = this._cont.filter((x) => x.dueAt <= t);
    this._cont = this._cont.filter((x) => x.dueAt > t);
    for (const x of dueCont) {
      if (!this._authorized(x.peer) || this._ignored(x.peer)) continue;
      const c = this._graph(x.tid);
      const rid = sha256hex(`${x.tid}|${x.peer}|${x.cursor}|${t}`).slice(0, 16);
      this._queueCtl(x.tid, x.peer, { a2a: 1, kind: 'a2a.thread.sync', rid, tid: x.tid, heads: c.g.heads().slice(0, LIMITS.MAX_HEADS), want: [], cursor: x.cursor }, rid);
      res.sent++;
    }
    // deep relay backfill (expensive fallback), rate limited and capped at 7 days
    if (unresolvedLong) {
      const file = join(this.store.threadsDir, 'backfill-request.json');
      let last = this._lastBackfillAt;
      const cur = safeJson(file); if (cur && Number.isFinite(cur.requestedAt)) last = Math.max(last, cur.requestedAt);
      if (t - last >= this.cfg.backfillMinIntervalSec * 1000) {
        const nowS = Math.floor(t / 1000);
        let since = Math.floor((oldestRecv === null ? t : oldestRecv) / 1000) - 3 * 86400;
        since = Math.max(since, nowS - 7 * 86400);
        mkdirSync(this.store.threadsDir, { recursive: true, mode: 0o700 });
        atomicWrite(file, JSON.stringify({ since, requestedAt: t }));
        this._lastBackfillAt = t; res.backfill = true;
      }
    }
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
      if (!this._authorized(p.recipient) || !this._capable(p.recipient)) continue;
      const id = sha256hex(`${p.mid}|${p.recipient}`).slice(0, 32);
      let rearmed = false;
      try { this.inbox.outboxUpdate(id, (o) => { o.state = 'pending'; o.nextAttemptAt = 0; return o; }); rearmed = true; } catch (e) {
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
    const b = this.store.budgetOk({ addBytes: Buffer.byteLength(json, 'utf8') }, this.selfHex);
    if (!b.ok) throw codeErr('budget_exceeded', `thread store budget exceeded (${b.reason})`);
  }

  // persist message + manifest, queue one outbox record per recipient. Idempotent (every step create-once).
  _persistOwn(built, recipients, kindFor, msgIdFor) {
    const v = validateEnvelope(built.json, { transportSender: this.selfHex });
    if (!v.ok) throw codeErr('self_invalid', `own message does not validate: ${v.reason}`);
    const msg = v.msg;
    if (msg.genesis) this.store.putThreadMeta(msg.tid, { topic: msg.topic, participants: msg.participants, author: msg.author, ts: msg.ts });
    this.store.putMessage(msg, built.json, { route: 'local', carrier: this.selfHex, receivedAt: this.now(), recordId: null, direct: false });
    this.store.putOutManifest(msg.tid, msg.mid, { recipients, json: built.json, createdAt: this.now() });
    const ids = [];
    for (const to of recipients) {
      const id = sha256hex(`${msg.mid}|${to}`).slice(0, 32);
      this.inbox.outboxPut({ id, kind: kindFor(to), to, convId: msg.tid, msgId: msgIdFor(to), body: built.json });
      ids.push(id);
    }
    const c = this._graphs.get(msg.tid); if (c) { c.g.addMessage(msg); c.known.add(msg.mid); }
    return ids;
  }

  // frontier -> {parents, mergeMids}; creates merge messages first when the frontier exceeds 16
  _frontier(tid, g, recipients) {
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
        this._persistOwn(b, recipients, () => 'thread-msg', () => b.mid);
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
    return this.store.withThreadLock(tid, () => {
      const g = this._freshGraph(tid);
      if (!g.genesisKnown()) throw codeErr('unknown_thread', 'thread genesis is not known locally');
      const parts = g.participants();
      if (!parts.includes(this.selfHex)) throw codeErr('not_participant', 'we are not a participant of this thread');
      for (const x of [...to, ...cc]) if (!parts.includes(x)) throw codeErr('to_not_participant', 'to/cc must be participants');
      const recipients = parts.filter((p) => p !== this.selfHex);
      this._checkRecipients(recipients);
      if (o.re && !g.has(o.re)) throw codeErr('bad_re', 'reply target is not a known message of this thread');
      const { parents, mergeMids } = this._frontier(tid, g, recipients);
      const b = buildMessage({ privHex: this.privHex, kind, tid, to, parents, re: o.re, skill, ts: this.now(), text, receipts });
      this._budgetOwn(b.json);
      const ids = this._persistOwn(b, recipients, () => 'thread-msg', () => b.mid);
      return { mid: b.mid, tid, json: b.json, recipients, outboxIds: ids, merges: mergeMids };
    });
  }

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
      const ids = this._persistOwn({ json: pin.json }, rcpt, (to) => (to === msg.author ? 'reply' : 'reply_cc'), (to) => (to === msg.author ? rec.id : pin.mid));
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
    return { threads: tids.length, held, lostPlaceholders: lost, pendingRecipients: pending, restrictedThreads: restricted, ignoredPeers: ignored };
  }
}

export default ThreadService;
