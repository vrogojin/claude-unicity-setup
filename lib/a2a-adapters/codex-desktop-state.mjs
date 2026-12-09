// codex-desktop-state.mjs — the durable per-delivery record of the Codex Desktop adapter (cdx-<marker>.json in stateDir) and the ONE rule that decides
// whether a delivery with an earlier record may be sent again (docs/a2a-codex-desktop.md "State records").
//
// A record is written BEFORE the one write (`intent`), so "no record" proves nothing was sent. Only a missing file (ENOENT) is "no record": an unreadable, corrupt
// or semantically damaged record (unknown state, missing fields) is `{state:'unreadable'}` and holds the delivery. Retry is allowed only from the explicitly
// recognized safe states `rejected` / `retracted`, or after a VERIFIED absent (below). Persistence reuses the inbox's durable primitives (a directory-fsync
// failure other than "unsupported here" is an error, never swallowed).
import { readFileSync, renameSync, unlinkSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname } from 'node:path';
import { writeFileDurable, fsyncDir } from '../a2a-inbox.mjs';

export const REC_STATES = ['intent', 'accepted', 'ambiguous', 'rejected', 'retracted'];

const unreadable = (why) => ({ state: 'unreadable', why });
export function readRec(path) {
  let raw; try { raw = readFileSync(path, 'utf-8'); } catch (e) { return e && e.code === 'ENOENT' ? null : unreadable(`read_${(e && e.code) || 'error'}`); }
  let o; try { o = JSON.parse(raw); } catch { return unreadable('corrupt_record'); }
  const ok = o && typeof o === 'object' && !Array.isArray(o) && REC_STATES.includes(o.state) && typeof o.threadId === 'string' && Number.isFinite(Date.parse(o.updatedAt))
    && (o.blind === undefined || typeof o.blind === 'boolean') && (o.receipt === undefined || typeof o.receipt === 'string');
  return ok ? o : unreadable('invalid_record');
}

// atomic + durable: create-once temp file, rename, fsync of the directory. A failed write never leaves the temp file behind.
export function writeRec(path, rec, { fsync = fsyncDir } = {}) {
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(3).toString('hex')}`;
  try { writeFileDurable(tmp, JSON.stringify({ ...rec, updatedAt: new Date().toISOString() })); renameSync(tmp, path); } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
  fsync(dirname(path));
}

// Is a send for this delivery still unresolved? (reconcile's view; submit uses resolvePrior)
export function unresolved(rec, graceMs) {
  if (!rec || rec.state === 'rejected' || rec.state === 'retracted') return false;
  if (rec.state === 'intent' && !rec.blind) { const t = Date.parse(rec.updatedAt || ''); return !(Number.isFinite(t) && Date.now() - t >= graceMs); }
  return true;   // accepted / ambiguous / blind intent / unreadable
}

// The shared "may this delivery be sent again?" decision of every transport. The caller has already looked in the queue and turns and found nothing.
//   -> {action:'proceed'} | {action:'hold', error} | {action:'adopt', found}   (found = {q, t} from look())
//   look(): re-examine queue and turns (or null when nothing can be observed); mark(rec): persist; sleep(ms)
// `intent` (a crash after the write, before the outcome was persisted) and `ambiguous` are resolved the same conservative way: never blind, grace passed, and two
// looks a moment apart find nothing. A blind record is never cleared automatically (only an operator can, after checking Desktop).
export async function resolvePrior(prior, { graceMs, confirmMs, look, mark, sleep, threadId }) {
  if (!prior || prior.state === 'rejected' || prior.state === 'retracted') return { action: 'proceed' };
  const hold = (error) => ({ action: 'hold', error });
  if (prior.state === 'accepted' || prior.state === 'unreadable') return hold(`previous_attempt_unresolved (${prior.state === 'unreadable' ? `its record is unreadable: ${prior.why}` : 'it was accepted earlier but is neither queued nor visible in a turn yet'}; reconcile, never resend blindly)`);
  if (prior.blind) return hold('previous_attempt_ambiguous_blind (it could never be observed; an operator must clear it with clearAmbiguous / the kit clear-ambiguous command after checking Desktop; never resend blindly)');
  if (!look) return hold('previous_attempt_unresolved (nothing can be observed now; reconcile, never resend blindly)');
  const t0 = Date.parse(prior.updatedAt || '');
  if (!(Number.isFinite(t0) && Date.now() - t0 >= graceMs)) return hold('previous_attempt_ambiguous (inside the grace period; reconcile, never resend blindly)');
  if (confirmMs > 0) await sleep(confirmMs);
  let found; try { found = await look(); } catch (e) { return hold(`lookup_failed:${String((e && e.message) || e).slice(0, 120)} (nothing sent now; reconcile before any retry)`); }
  if (found) return { action: 'adopt', found };
  mark({ state: 'rejected', threadId, clearedBy: 'verified_absent' });
  return { action: 'proceed' };
}
