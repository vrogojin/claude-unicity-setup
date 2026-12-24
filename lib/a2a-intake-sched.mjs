// a2a-intake-sched.mjs - the daemon's ONE intake scheduler: durable admission is decoupled from classification, and classification (a hook run per spool
// record) happens one at a time here. Spec: docs/a2a-wake.md "Hook pipeline".
//
//   IntakeScheduler({ run, classOf, now, maxQueue, ageMs, ... })
//     offer(id, meta)      -> 'queued' | 'dup' (already queued, running or blocked: one entry per canonical record) | 'overflow' (queue full: dropped
//                             from MEMORY only, the record stays `received` in the spool and a later replay offers it again) | 'closed'
//     unblock(id, {delayMs}) a blocked entry (its hook's termination was just proven) becomes eligible again
//     close()              refuse new offers (shutdown); queued records stay `received` for the next daemon
//     frozen()             (option) true = start NO hook (a run's termination is unproven: the shared state file may still be touched by it); offers keep being
//                          admitted; poke() resumes after the condition cleared
//     run(entry) -> { status: 'done' | 'drop' | 'retry' (delayMs) | 'blocked', ranMs? }   one run at a time (hooks share the state file and its lock); ranMs = the
//                          duration of a hook that exited ON ITS OWN (never a timeout or a kill): it feeds the aging limit
//   Pick rule (a HINT, never trust): class H (anything not receipt-shaped) before class L (receipt-shaped), FIFO within a class, but an L entry is
//   picked after 3 H picks in a row while L waits, or once it has waited longer than the aging limit (2x the median hook duration, 30-300 s); an AGED pick
//   is never followed by another aged pick while H waits (a sustained L backlog cannot starve H; H cannot starve L either: 3-pick rule).
//   The bound (maxQueue) counts EVERY entry (queued, running, blocked): held runs are memory too. No preemption: a running hook finishes or times out.
//   receiptHint(rec): true when the record body strictly parses as {kind:'a2a.receipt'} (untrusted sender text: scheduling only, no authorization).
import { strictParse } from './a2a-thread.mjs';
import { msOr } from './a2a-time.mjs';

export const RECEIPT_HINT_MAX_BYTES = 64 * 1024;
export function receiptHint(rec) {
  if (!rec || rec.type !== 'dm' || typeof rec.body !== 'string') return false;
  const p = strictParse(rec.body, RECEIPT_HINT_MAX_BYTES);
  return !!(p.ok && p.value && typeof p.value === 'object' && !Array.isArray(p.value) && p.value.kind === 'a2a.receipt');
}

export const SCHED_MAX_QUEUE = 2000;
export const H_BURST = 3;
export const AGE_MIN_MS = 30000;
export const AGE_MAX_MS = 300000;
const median = (xs) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
export const quantile = (xs, q) => { if (!xs.length) return 0; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };

export class IntakeScheduler {
  constructor({ run, now = Date.now, maxQueue = SCHED_MAX_QUEUE, ageMs = null, log = () => {}, setTimer = setTimeout, clearTimer = clearTimeout, onOverflow = () => {}, frozen = () => false, onSettled = () => {} } = {}) {
    this.runFn = run; this.frozen = frozen; this.onSettled = onSettled; this.now = now; this.maxQueue = maxQueue; this.ageOverride = ageMs; this.log = log;
    this.setTimer = setTimer; this.clearTimer = clearTimer; this.onOverflow = onOverflow;
    this.entries = new Map();            // canonical id -> { id, cls, enqueuedAt, nextAt, attempts, state: 'queued'|'running'|'blocked', meta }
    this.timer = null; this.running = null; this.closed = false; this.hRun = 0; this.lRun = 0;
    this.durations = [];                 // the last hook durations (ms), for the aging limit
    this.stats = { offered: 0, dup: 0, overflow: 0, picksH: 0, picksL: 0, agedPicks: 0 };
  }
  get size() { return this.entries.size; }
  get queued() { let n = 0; for (const e of this.entries.values()) if (e.state === 'queued') n++; return n; }
  has(id) { return this.entries.has(id); }
  agingMs() {
    if (this.ageOverride != null) return this.ageOverride;
    return Math.min(AGE_MAX_MS, Math.max(AGE_MIN_MS, 2 * median(this.durations)));
  }
  noteDuration(ms) { this.durations.push(ms); if (this.durations.length > 20) this.durations.shift(); }
  offer(id, meta = {}) {
    if (this.closed) return 'closed';
    this.stats.offered++;
    if (this.entries.has(id)) { this.stats.dup++; return 'dup'; }
    if (this.entries.size >= this.maxQueue) { this.stats.overflow++; this.onOverflow(id); return 'overflow'; }
    const t = this.now();
    this.entries.set(id, { id, cls: meta.cls === 'L' ? 'L' : 'H', enqueuedAt: t, nextAt: t, attempts: 0, state: 'queued', meta });
    this._kick();
    return 'queued';
  }
  // A termination proven BEFORE the run's own result was handed back (state still 'running') is remembered and applied when it is.
  unblock(id, { delayMs = 0 } = {}) {
    const e = this.entries.get(id);
    if (!e) return false;
    if (e.state === 'running') { e.unblockAfter = delayMs; return true; }
    if (e.state !== 'blocked') return false;
    e.state = 'queued'; e.nextAt = this.now() + delayMs; e.enqueuedAt = e.nextAt; this._kick();   // ages from the re-queue, like a retry
    return true;
  }
  forget(id) { return this.entries.delete(id); }
  close() { this.closed = true; if (this.timer) { this.clearTimer(this.timer); this.timer = null; } }
  // Resolves when nothing is running (tests, shutdown).
  async idle() { while (this.running) await this.running; }
  pick() {
    const t = this.now(); let h = null; let l = null; let lWaiting = false;
    for (const e of this.entries.values()) {
      if (e.state !== 'queued') continue;
      if (e.cls === 'L') lWaiting = true;
      if (e.nextAt > t) continue;
      if (e.cls === 'H') { if (!h || e.enqueuedAt < h.enqueuedAt) h = e; } else if (!l || e.enqueuedAt < l.enqueuedAt) l = e;
    }
    if (h && l) {
      const aged = t - l.enqueuedAt > this.agingMs() && this.lRun < 1;   // one aged pick, then H must run before the next
      if (aged || this.hRun >= H_BURST) { this.hRun = 0; this.lRun++; this.stats.picksL++; if (aged) this.stats.agedPicks++; return l; }
      this.hRun++; this.lRun = 0; this.stats.picksH++; return h;
    }
    if (h) { this.hRun = lWaiting ? this.hRun + 1 : 0; this.lRun = 0; this.stats.picksH++; return h; }
    if (l) { this.hRun = 0; this.lRun = 0; this.stats.picksL++; return l; }
    return null;
  }
  poke() { this._kick(); }
  _kick() {
    if (this.running || this.closed || this.frozen()) return;
    if (this.timer) { this.clearTimer(this.timer); this.timer = null; }
    const e = this.pick();
    if (e) { this.running = this._runOne(e).finally(() => { this.running = null; this._kick(); }); return; }
    let next = Infinity;
    for (const x of this.entries.values()) if (x.state === 'queued') next = Math.min(next, x.nextAt);
    if (next !== Infinity) { this.timer = this.setTimer(() => { this.timer = null; this._kick(); }, Math.max(1, next - this.now())); this.timer?.unref?.(); }
  }
  async _runOne(e) {
    e.state = 'running'; e.attempts++; e.unblockAfter = null;
    let r;
    try { r = await this.runFn(e); } catch (err) { this.log(`scheduler: run threw for ${e.id.slice(0, 10)}: ${err.message}`); r = { status: 'retry', delayMs: 5000 }; }
    const st = r?.status;
    if (Number.isFinite(r?.ranMs) && r.ranMs >= 0) this.noteDuration(r.ranMs);
    if (st === 'retry') { e.state = 'queued'; e.nextAt = this.now() + (r.delayMs || 0); e.enqueuedAt = e.nextAt; }   // a retry waits (and ages) from its re-queue, not from its first offer
    else if (st === 'blocked') { if (e.unblockAfter != null) { e.state = 'queued'; e.nextAt = this.now() + e.unblockAfter; e.enqueuedAt = e.nextAt; } else e.state = 'blocked'; }
    else this.entries.delete(e.id);   // done | drop
    try { this.onSettled(e); } catch {}
  }
}

// The classifier's own verdict time for one run: the first ledger event written by a classifier (not by the daemon) at or after `sinceMs`. -> epoch ms | null
// (owner messages have no classifier stage). The daemon's own events are `classified`, `skipped` and `failed` with a hook_failed reason.
const VERDICT_STAGES = new Set(['queued', 'loop_suppressed', 'review', 'denied', 'quarantined', 'failed']);
export function verdictTime(rec, sinceMs) {
  for (const ev of rec?.events || []) {
    if (!ev || !VERDICT_STAGES.has(ev.stage) || (ev.stage === 'failed' && String(ev.reason || '').startsWith('hook_failed'))) continue;
    const t = msOr(ev.t, 'iso');
    if (t !== null && t >= sinceMs) return t;
  }
  return null;
}

// Per-record timing of the intake path, as absolute epoch ms: rx (parsed from the relay) -> spool (durable) -> queued (scheduler) -> spawn -> verdict
// (classifier's ledger event) -> close (child exit, or the termination proof). One log line per hook run plus rolling windows for the heartbeat.
export class IntakeLog {
  constructor({ cap = 5000, window = 200 } = {}) {
    this.m = new Map(); this.cap = cap; this.window = window;
    this.win = { rxToSpool: [], queue: [], hook: [], verdict: [] };
    this.counts = { runs: 0, timeouts: 0, held: 0, verdictOnTimeCloseLate: 0 };
  }
  // sample: true ONLY for a live admission (dispatch): a replayed or re-offered record has no real arrival time and must not add a 0 ms sample
  start(id, f, { sample = false } = {}) {
    if (this.m.has(id)) return;
    if (this.m.size >= this.cap) this.m.delete(this.m.keys().next().value);
    this.m.set(id, { ...f });
    if (sample && Number.isFinite(f.rx) && Number.isFinite(f.spool)) this._push('rxToSpool', f.spool - f.rx);
  }
  set(id, f) { const e = this.m.get(id); if (e) Object.assign(e, f); }
  get(id) { return this.m.get(id); }
  _push(k, v) { const w = this.win[k]; w.push(v); if (w.length > this.window) w.shift(); }
  // One line for one finished (or terminated) hook run; keeps `queued` etc. for a retry's next line only through start().
  // count: false for a follow-up line of a run already counted (a timed-out run logs terminating, then held or released)
  line(id, { cls, term = 'n/a', rc = 'ok', attempts = 0, timeoutMs = 0, timing = [], count = true } = {}) {
    const e = this.m.get(id) || {};
    const n = (v) => (Number.isFinite(v) ? v : 'n/a');
    const d = (a, b) => (Number.isFinite(a) && Number.isFinite(b) ? b - a : 'n/a');
    if (count) { this.counts.runs++; if (rc === 'hook_timeout') this.counts.timeouts++; }
    const lateVerdict = rc === 'hook_timeout' && Number.isFinite(e.verdict) && Number.isFinite(e.spawn) && timeoutMs && e.verdict - e.spawn < timeoutMs;
    if (lateVerdict && count) this.counts.verdictOnTimeCloseLate++;
    if (count) {
      if (Number.isFinite(e.queued) && Number.isFinite(e.spawn)) this._push('queue', e.spawn - e.queued);
      if (Number.isFinite(e.verdict) && Number.isFinite(e.spool)) this._push('verdict', e.verdict - e.spool);
    }
    // a timed-out run's duration is its TERMINATION close (the follow-up line), sampled once per run
    if (Number.isFinite(e.spawn) && Number.isFinite(e.close) && e.hookSampled !== e.spawn) { this._push('hook', e.close - e.spawn); e.hookSampled = e.spawn; }
    const cl = timing.find((t) => t.src === 'cls'); const extra = cl ? ` cls_secs=${cl.fields.secs ?? 'n/a'} cls_verdicts=${cl.fields.verdicts ?? 'n/a'}` : '';
    return `intake id=${id.slice(0, 10)} class=${cls || e.cls || '?'} route=${e.route || '?'} rx_ms=${n(e.rx)} spool_ms=${n(e.spool)} queued_ms=${n(e.queued)} hook_spawn_ms=${n(e.spawn)} verdict_ms=${n(e.verdict)} hook_close_ms=${n(e.close)} rx_to_spool=${d(e.rx, e.spool)} queue=${d(e.queued, e.spawn)} hook=${d(e.spawn, e.close)} verdict_lat=${d(e.spool, e.verdict)} term=${term} hook_rc=${rc} attempts=${attempts}${lateVerdict ? ' verdict_on_time_close_late=1' : ''}${extra}`;
  }
  drop(id) { this.m.delete(id); }
  summary(sched) {
    const q = (xs) => ({ n: xs.length, p50: quantile(xs, 0.5), p95: quantile(xs, 0.95), max: xs.length ? Math.max(...xs) : 0 });
    return { agingMs: sched?.agingMs(), durationSamples: sched?.durations.length ?? 0, rxToSpoolMs: q(this.win.rxToSpool), queueMs: q(this.win.queue), hookMs: q(this.win.hook), verdictLatMs: q(this.win.verdict), ...this.counts, queued: sched?.queued ?? 0, tracked: sched?.size ?? 0, sched: sched?.stats };
  }
}
