// codex-desktop-state.mjs — the durable per-delivery record of the Codex Desktop adapter (cdx-<marker>.json in stateDir) and the ONE rule that decides
// whether a delivery with an earlier record may be sent again (docs/a2a-codex-desktop.md "State records").
//
// A record is written BEFORE the one write (`intent`), so "no record" proves nothing was sent. Only a missing file (ENOENT) is "no record": an unreadable, corrupt
// or semantically damaged record (unknown state, missing fields) is `{state:'unreadable'}` and holds the delivery. Persistence reuses the inbox's durable
// primitives (a directory-fsync failure other than "unsupported here" is an error, never swallowed). A write can be fenced: `guard` runs after the temp file is
// durable and immediately before the rename, so a holder that lost its lock cannot replace a successor's record.
import { readFileSync, renameSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import { fsyncDir } from '../a2a-inbox.mjs';
import { writeFileDurable } from '../a2a-lock-core.mjs';
import { lockMsOk, staleMsOk, MAX_LOCK_MS } from '../a2a-file-lock.mjs';

export const REC_STATES = ['intent', 'accepted', 'ambiguous', 'rejected', 'retracted'];

const unreadable = (why) => ({ state: 'unreadable', why });
// threadId is a string; the only record without one is a `rejected` record an operator cleared without knowing the thread (the kit builds no bindings)
export function readRec(path) {
  let raw; try { raw = readFileSync(path, 'utf-8'); } catch (e) { return e && e.code === 'ENOENT' ? null : unreadable(`read_${(e && e.code) || 'error'}`); }
  let o; try { o = JSON.parse(raw); } catch { return unreadable('corrupt_record'); }
  const threadOk = typeof o?.threadId === 'string' || (o?.state === 'rejected' && o.clearedBy === 'operator' && o.threadId === null);
  const ok = o && typeof o === 'object' && !Array.isArray(o) && REC_STATES.includes(o.state) && threadOk && Number.isFinite(Date.parse(o.updatedAt))
    && (o.blind === undefined || typeof o.blind === 'boolean') && (o.receipt === undefined || typeof o.receipt === 'string');
  return ok ? o : unreadable('invalid_record');
}

// atomic + durable: create-once temp file, optional fence, rename, fsync of the directory. A failed write never leaves the temp file behind.
export function writeRec(path, rec, { fsync = fsyncDir, guard = null } = {}) {
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(3).toString('hex')}`;
  try { writeFileDurable(tmp, JSON.stringify({ ...rec, updatedAt: new Date().toISOString() })); if (guard) guard(); renameSync(tmp, path); } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
  fsync(dirname(path));
}

// THE rule for a delivery with an earlier record (submit, resolvePrior and reconcile all use it):
//   free    nothing to wait for: no record, or an explicitly safe one (`rejected` / `retracted`)
//   verify  an `intent` (crash after the write) or non-blind `ambiguous` record whose grace has passed: free ONLY after two looks find nothing
//   hold    everything else; `why`: accepted | unreadable | blind (never clearable automatically) | young (inside the grace period)
export const HOLD_TEXT = {
  accepted: 'previous_attempt_unresolved (it was accepted earlier but is neither queued nor visible in a turn yet; reconcile, never resend blindly)',
  unreadable: 'previous_attempt_unresolved (its record is unreadable; an operator must clear it after checking Desktop; reconcile, never resend blindly)',
  blind: 'previous_attempt_ambiguous_blind (it could never be observed; an operator must clear it with clearAmbiguous / the kit clear-ambiguous command after checking Desktop; never resend blindly)',
  young: 'previous_attempt_ambiguous (inside the grace period; reconcile, never resend blindly)',
};
export function priorVerdict(rec, graceMs) {
  if (!rec || rec.state === 'rejected' || rec.state === 'retracted') return { kind: 'free' };
  if (rec.state === 'accepted' || rec.state === 'unreadable') return { kind: 'hold', why: rec.state };
  if (rec.blind) return { kind: 'hold', why: 'blind' };
  const t0 = Date.parse(rec.updatedAt || '');
  return Number.isFinite(t0) && Date.now() - t0 >= graceMs ? { kind: 'verify' } : { kind: 'hold', why: 'young' };
}

// The shared "may this delivery be sent again?" decision of every transport. The caller has already looked in the queue and turns and found nothing.
//   -> {action:'proceed'} | {action:'hold', error} | {action:'adopt', found}   (found = {q, t} from look())
//   look(): re-examine queue and turns (null when nothing can be observed); mark(rec): persist; sleep(ms)
export async function resolvePrior(prior, { graceMs, confirmMs, look, mark, sleep, threadId }) {
  const v = priorVerdict(prior, graceMs);
  if (v.kind === 'free') return { action: 'proceed' };
  if (v.kind === 'hold') return { action: 'hold', error: HOLD_TEXT[v.why] };
  if (!look) return { action: 'hold', error: 'previous_attempt_unresolved (nothing can be observed now; reconcile, never resend blindly)' };
  if (confirmMs > 0) await sleep(confirmMs);
  let found; try { found = await look(); } catch (e) { return { action: 'hold', error: `lookup_failed:${String((e && e.message) || e).slice(0, 120)} (nothing sent now; reconcile before any retry)` }; }
  if (found) return { action: 'adopt', found };
  mark({ state: 'rejected', threadId, clearedBy: 'verified_absent' });
  return { action: 'proceed' };
}

// A late outcome (recorded after the irreversible send, possibly after the lock was lost) may replace the current record only while that is still THIS attempt's own
// `intent`; otherwise only stronger evidence may (accepted > ambiguous > intent > rejected), so a late timeout never erases a successor's `accepted`.
const OUTCOME_RANK = { accepted: 3, ambiguous: 2, unreadable: 1.5, intent: 1, rejected: 0, retracted: 0 };
export function outcomeMayReplace(cur, rec, attempt) { return !cur || (cur.state === 'intent' && cur.attempt === attempt) || OUTCOME_RANK[rec.state] > OUTCOME_RANK[cur.state]; }

// The per-thread lock's durations from the adapter config: wait for it up to waitMs; a holder whose heartbeat is silent for staleMs is presumed stalled and fenced, so
// staleMs is never shorter than the longest submit (two requests, one CLI run, the confirm look). The step durations are capped so the derived values stay valid.
const MAX_STEP_MS = 1800000;   // 30 min
export function lockSettings(cfg) {
  const step = (k, d) => (Number(cfg[k]) > 0 ? Number(cfg[k]) : d); const errors = [];
  const floor = 2 * step('requestTimeoutMs', 15000) + step('cliTimeoutMs', 30000) + (cfg.absentConfirmMs !== undefined ? Number(cfg.absentConfirmMs) : 2000);
  for (const k of ['requestTimeoutMs', 'cliTimeoutMs', 'absentConfirmMs']) if (cfg[k] !== undefined && !(Number(cfg[k]) <= MAX_STEP_MS)) errors.push(`codexDesktop.${k} must be <= ${MAX_STEP_MS} ms (the lock durations are derived from it)`);
  if (cfg.lockWaitMs !== undefined && !lockMsOk(cfg.lockWaitMs)) errors.push(`codexDesktop.lockWaitMs must be a finite number of milliseconds (0..${MAX_LOCK_MS})`);
  if (cfg.lockStaleMs !== undefined && !(staleMsOk(cfg.lockStaleMs) && cfg.lockStaleMs >= floor)) errors.push(`codexDesktop.lockStaleMs must be a finite number of milliseconds, >= ${floor} (2 x requestTimeoutMs + cliTimeoutMs + absentConfirmMs) and <= ${MAX_LOCK_MS}`);
  return { errors, waitMs: cfg.lockWaitMs !== undefined ? Number(cfg.lockWaitMs) : step('requestTimeoutMs', 15000) * 2 + 5000, staleMs: cfg.lockStaleMs !== undefined ? Number(cfg.lockStaleMs) : Math.min(MAX_LOCK_MS, Math.max(floor, 120000)) };
}
