// codex-desktop-grade.mjs — grades one run of the Codex Desktop verification kit (docs/kits/codex-desktop-adapter) into a support tier.
//
// The tier is derived from what was OBSERVED, never from the state the operator asked for. Every evidence criterion is enforced BEFORE any state-specific wording:
//   unknown        a blind run, a sample with an unresolved outcome, an aborted/partial run (fewer samples than requested), or a started turn whose duplicate
//                  count could not be read
//   not supported  nothing accepted, a duplicate pointer turn, a stalled pointer, < 95% of the pointers started a turn, or p95 receipt-to-start above 10 s
//   queued         only for an unloaded / app-closed thread in which NO turn was observed to start
//   supported      loaded (or busy) and the operator confirmed (`y`) the turns appeared in the ORIGINAL Desktop window; `reload` = only after reopening
export const START_P95_LIMIT_MS = 10000;
export const START_RATIO_MIN = 0.95;

// nearest-rank 95th percentile; null for no data
export function p95(a) { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]; }
export function median(a) { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; }

// samples: [{submit:{accepted}, reconcile?, unknown?, stalled?, receiptToTurnStartMs?, turnsWithMarker?}]; expected: how many pointers the run was asked to send
export function deriveKitTier({ state, blind = false, samples = [], visible = '', expected = samples.length } = {}) {
  const n = samples.length; const startMs = samples.map((x) => x.receiptToTurnStartMs).filter((x) => typeof x === 'number'); const started = startMs.length;
  const accepted = samples.filter((x) => x.submit?.accepted || x.reconcile === 'found').length;
  if (blind || samples.some((x) => x.unknown)) return 'unknown';
  if (n < expected) return `unknown: the run is partial (${n}/${expected} samples)`;
  if (samples.some((x) => typeof x.receiptToTurnStartMs === 'number' && typeof x.turnsWithMarker !== 'number')) return 'unknown: the duplicate count of a started turn could not be read';
  if (!n || !accepted) return 'not supported: no submission was accepted';
  const dup = samples.filter((x) => x.turnsWithMarker > 1).length;
  if (dup) return `not supported: ${dup} duplicate pointer turn(s)`;
  const stalled = samples.filter((x) => x.stalled || x.submit?.stalled).length;
  if (stalled) return `not supported: ${stalled} pointer(s) stalled (the queue stopped progressing)`;
  const queuedState = state === 'unloaded' || state === 'app-closed';
  if (queuedState && started) return `not graded: ${started}/${n} pointer turn(s) started while the thread was marked ${state}; re-run with the matching --state`;
  if (queuedState) return state === 'app-closed' ? 'queued, not started (may be delivered when the thread is next resumed; NOT a wake; capability no)' : 'queued, not started (NOT a wake; wake_unloaded queue_only)';
  if (!started) return 'not supported: no pointer started a turn (queued, not started)';
  if (started / n < START_RATIO_MIN) return `not supported: only ${started}/${n} pointer(s) started (${accepted}/${n} accepted)`;
  if (accepted < n) return `not supported: ${n - accepted}/${n} sample(s) were not accepted`;
  if (p95(startMs) > START_P95_LIMIT_MS) return `not supported: p95 receipt-to-start ${p95(startMs)} ms exceeds ${START_P95_LIMIT_MS} ms`;
  const vis = String(visible || '').trim().toLowerCase();
  if (vis === 'reload') return 'queued, not started in the live window (the turns appear only after reopening the thread; NOT a wake)';
  if (vis !== 'y' && vis !== 'yes') return `unconfirmed: the pointer turns were not confirmed in the ORIGINAL Desktop thread window (answer: ${vis ? vis.slice(0, 20) : 'none'}); not supported`;
  return state === 'busy' ? 'supported only if every pointer ran after the human turn' : 'supported (loaded-and-idle wake)';
}
