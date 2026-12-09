// a2a-answer-window.mjs — the ONE answer-window lifecycle shared by the interactive harness adapters (session, codex-session, codex-desktop answer consumer).
//
// An async-wait adapter hands the worker a "pending" turn; the worker then calls the adapter's `awaitAnswer`. The lifecycle is always the same: wait (poll + fs.watch, cancellable)
// for an acceptable answer or a tombstone, and when the window ends close it with a create-once tombstone (a reply that links first wins). What counts as an acceptable answer (the
// `probe`) and how the window is closed under the right lock and fence (the `close` callback) stay with each adapter.

import { watch } from 'node:fs';

// What a cancelled wait resolves to (close() of the adapter cancels every outstanding wait). Never a valid answer.
export const CANCELLED = Symbol('cancelled');

// The outstanding waits of one adapter. waitFor polls `probe` (and reacts to fs.watch events on watchDir) until it returns something truthy, `ms` passes (null) or close() (CANCELLED).
export class Waiters {
  constructor(pollMs = 500) { this.pollMs = pollMs; this.waits = new Set(); }
  waitFor(probe, ms, watchDir) {
    return new Promise((resolve) => {
      let w = null; let t = null; let iv = null; let finished = false;
      const fin = (v) => { if (finished) return; finished = true; clearTimeout(t); clearInterval(iv); this.waits.delete(cancel); try { w && w.close(); } catch {} resolve(v); };
      const cancel = () => fin(CANCELLED); this.waits.add(cancel);
      const check = () => { try { const v = probe(); if (v) fin(v); } catch {} };
      if (watchDir) { try { w = watch(watchDir, { persistent: false }, check); w.on('error', () => {}); } catch {} }
      iv = setInterval(check, this.pollMs); t = setTimeout(() => fin(null), ms); check();
    });
  }
  close() { for (const c of [...this.waits]) c(); }
}

// Wait for an answer, close the window when it ends, and report the one outcome:
//   {kind:'answer', answer} | {kind:'closed'} (tombstone: no answer) | {kind:'cancelled'} | {kind:'unknown', error} (the window could not be closed: outcome UNKNOWN, never concluded).
// probe(): null | {tombstone:true} | <the accepted answer>. close(): ONE closing attempt under the adapter's lock and fence; it returns what probe() then sees (an answer that linked first
// wins) and may throw; an E_FENCE (the delivery moved under this wait) is rethrown at once, any other failure is retried `retries` times `pauseMs` apart, then reported as `unknown`.
export async function answerWindow({ waiters, probe, ms, watchDir, close, retries = 5, pauseMs = 250 }) {
  let got = await waiters.waitFor(probe, ms, watchDir);
  if (got === CANCELLED) return { kind: 'cancelled' };
  for (let n = 1; !got; n++) {
    try { got = close(); break; }
    catch (e) {
      if (e && e.code === 'E_FENCE') throw e;
      if (n >= retries) return { kind: 'unknown', error: `could not close the answer window after ${n} attempts (${String(e && e.message).slice(0, 100)}); the outcome is UNKNOWN: operator` };
      if (await waiters.waitFor(() => null, pauseMs, watchDir) === CANCELLED) return { kind: 'cancelled' };
    }
  }
  return !got || got.tombstone ? { kind: 'closed' } : { kind: 'answer', answer: got };
}
