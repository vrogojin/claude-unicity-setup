// a2a-intake-account.mjs - intake accounting: a bounded private quarantine for input the daemon cannot admit, and a per-cycle counter status an operator can read.
// Spec: docs/a2a-time-and-accounting.md. Nothing here is ever an inbox record: a quarantined input never reaches a hook, the worker or a model.
//   <a2a>/intake/rejected/<sha256(type:id)[:32]>.json   published complete (fsynced temp + create-once link), 0600 in a 0700 directory, at most MAX_FILES, older than MAX_AGE_MS pruned
//   <a2a>/intake/status.json                            atomic replace after every poll/backfill cycle, read-modify-write under a lock
// CLI: node lib/a2a-intake-account.mjs status [--json] [--project DIR]   (read-only; 0 empty/ok, 4 partial, 3 unavailable)
//      node lib/a2a-intake-account.mjs rejected [--project DIR]          (the quarantine; prunes expired records)
//      node lib/a2a-intake-account.mjs ingest [--project DIR] < check-messages-output
//          the fallback pollers: quarantine rejected input, account a partial/rejecting cycle, print the messages only; exit 0 clean (NOT recorded yet: the caller records it
//          with `commit` once the messages are durably merged), 4 partial/rejected, 5 not durable or unreadable (a failed cycle is recorded)
//      node lib/a2a-intake-account.mjs commit --received N --valid N [--project DIR] [--kind K]   (record a clean cycle) |  fail [--project DIR]   (record a failed poll)
import { mkdirSync, lstatSync, readdirSync, readFileSync, unlinkSync, linkSync, chmodSync, realpathSync } from 'node:fs';
import { dirname, basename } from 'node:path';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomBytes } from 'node:crypto';
import { Inbox, inboxRootFor, fsyncDir, writeFileDurable } from './a2a-inbox.mjs';
import { replaceJson } from './a2a-json-replace.mjs';
import { openSafeDir } from './a2a-safe-dir.mjs';
import { renameRetry } from './a2a-platform.mjs';
import { parseTime, signedTimeProblem } from './a2a-time.mjs';
import { readCursor } from './a2a-cursor.mjs';

export const MAX_FILES = 200;
export const MAX_AGE_MS = 7 * 86400000;
export const EXCERPT_MAX = 80;
export const COUNT_FIELDS = Object.freeze(['received', 'valid', 'duplicate', 'rejected', 'delayed', 'incomplete']);
const dirOf = (project) => join(inboxRootFor(project), 'intake');
const token = (v, n) => String(v ?? '').replace(/[^A-Za-z0-9_.:-]/g, '?').slice(0, n);
// bounded, printable, single-line excerpt: control and bidi characters are replaced, never echoed
export const safeExcerpt = (v, n = EXCERPT_MAX) => String(v ?? '').replace(/[^\x20-\x7e]/g, '.').slice(0, n);

// the intake and rejected directories through the repository's safe-directory gate (real dirs, ours, never a symlink), owner-only (0700) enforced
function openPrivate(project, sub) {
  const root = inboxRootFor(project); mkdirSync(root, { recursive: true });
  if (sub) openSafeDir(dirOf(project), { root, create: true }).close();
  const dir = sub ? join(dirOf(project), sub) : dirOf(project);
  const h = openSafeDir(dir, { root, create: true });
  try { fsyncDir(dirname(dir)); fsyncDir(dir); } catch (e) { h.close(); throw e; }   // a freshly created directory entry survives a crash before the cursor advances
  if (process.platform !== 'win32') { try { if ((lstatSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700); } catch (e) { h.close(); throw e; } }
  return h;
}
// a duplicate is acknowledged only when the file is a COMPLETE record of THIS input that is still inside the retention window (an expired one is about to be pruned)
function recordOk(file, rec, now) {
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size > 4096 || (process.platform !== 'win32' && (st.mode & 0o077) !== 0)) return false;   // a symlink, a big file or a group/world-readable one is not ours
    const j = JSON.parse(readFileSync(file, 'utf-8'));
    return !!j && j.v === 1 && j.id === token(rec.id, 80) && j.type === token(rec.type, 16) && j.reason === token(rec.reason, 60) && parseTime(j.at, 'iso').ok
      && typeof j.excerpt === 'string' && j.excerpt.length <= EXCERPT_MAX && typeof j.from === 'string' && now - st.mtimeMs <= MAX_AGE_MS;
  } catch { return false; }
}

// quarantineInput(project, {id, type, reason, from?, body?}, {now}) -> { ok: true, isNew }. Published COMPLETE (every byte written, fsynced temp + create-once link): a crash,
// a short write or ENOSPC never leaves a partial record under the final name. THROWS when the record is not durable or the quarantine is over budget (the caller must not advance its cursor).
export function quarantineInput(project, rec, { now = Date.now } = {}) {
  const h = openPrivate(project, 'rejected');
  try {
    const final = h.join(`${createHash('sha256').update(`${rec.type}:${rec.id}`).digest('hex').slice(0, 32)}.json`);
    const tmp = h.join(`.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
    const body = JSON.stringify({ v: 1, at: new Date(now()).toISOString(), id: token(rec.id, 80), type: token(rec.type, 16), reason: token(rec.reason, 60), from: token(rec.from, 66), excerpt: safeExcerpt(rec.body) });
    let isNew = true;
    writeFileDurable(tmp, body, 0o600);   // removes its own file when it fails
    try {
      try { linkSync(tmp, final); } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        if (recordOk(final, rec, now())) isNew = false; else renameRetry(tmp, final);   // an incomplete, foreign or expired file under our name is replaced atomically
      }
    } finally { try { unlinkSync(tmp); } catch { /* already renamed */ } }
    fsyncDir(h.path);
    const left = prune(h, now(), basename(final));
    if (left > MAX_FILES) throw new Error(`quarantine over budget (${left} > ${MAX_FILES}): prune failed or too many live rejections`);
    return { ok: true, isNew };
  } finally { h.close(); }
}
// prune: age and count bounds; returns the number of entries still present. A deletion that fails stays counted, never swallowed.
function prune(h, t, keep = null) {
  const ents = [];
  for (const f of readdirSync(h.path)) { if (!f.endsWith('.json') && !f.startsWith('.tmp.')) continue; try { ents.push({ f, m: lstatSync(h.join(f)).mtimeMs }); } catch { /* raced away */ } }
  ents.sort((a, b) => a.m - b.m || (a.f < b.f ? -1 : 1));
  let left = ents.length;
  for (const [i, e] of ents.entries()) if (e.f !== keep && (t - e.m > MAX_AGE_MS || ents.length - i > MAX_FILES)) { try { unlinkSync(h.join(e.f)); left--; } catch { /* stays counted */ } }
  return left;
}
export function listRejected(project, { now = Date.now } = {}) {
  const out = []; let h; try { h = openSafeDir(join(dirOf(project), 'rejected'), { root: inboxRootFor(project) }); } catch { return out; }
  try {
    prune(h, now());   // expiry on read as well as on write
    for (const f of readdirSync(h.path)) { if (!f.endsWith('.json')) continue; try { out.push(JSON.parse(readFileSync(h.join(f), 'utf-8'))); } catch { out.push({ file: f, unreadable: true }); } }
  } finally { h.close(); }
  return out;
}

// recordCycle(project, counts, {complete, durable, failed, kind}) -> the status written; THROWS when it cannot be published durably (the caller holds its cursor).
// received = valid + duplicate + rejected + incomplete (`incomplete` = inputs seen but not durably admitted or quarantined); `complete:false` = a relay or the helper did not answer fully.
// `outcome` is `empty` ONLY for a complete, durable cycle in which nothing arrived and nothing was refused. The read-modify-write is serialized under a lock.
export function recordCycle(project, counts, { complete = true, durable = true, failed = false, kind = 'poll', now = Date.now, syncDir = fsyncDir } = {}) {
  const c = {}; for (const k of COUNT_FIELDS) c[k] = Number.isSafeInteger(counts?.[k]) && counts[k] >= 0 ? counts[k] : 0;
  const outcome = failed ? 'unavailable' : !complete || !durable || c.incomplete > 0 ? 'incomplete' : c.rejected > 0 ? 'rejected' : c.received === 0 ? 'empty' : 'ok';
  const h = openPrivate(project, null);
  try {
    return new Inbox(inboxRootFor(project)).withLock('intake-status', () => {
      const prev = readStatus(project, { strict: true });
      const totals = {}; for (const k of COUNT_FIELDS) totals[k] = Math.min(Number.MAX_SAFE_INTEGER, (prev?.totals?.[k] || 0) + c[k]);
      const at = new Date(now()).toISOString();
      // lastSuccess moves ONLY on a complete, durable, clean cycle (ok/empty); a failed, partial or rejecting cycle keeps the previous value
      const lastSuccess = outcome === 'ok' || outcome === 'empty' ? at : (prev?.lastSuccess ?? null);
      const st = { v: 1, at, kind, outcome, complete: !!complete, durable: !!durable, lastSuccess, last: c, totals, cycles: (prev?.cycles || 0) + 1 };
      const r = replaceJson(h.join('status.json'), st, syncDir);
      if (r && r.durable === false) {
        // renamed but not fsynced: the cursor is held, and the visible status must not claim success or a newer lastSuccess
        try { replaceJson(h.join('status.json'), { ...st, outcome: 'incomplete', complete: false, durable: false, lastSuccess: prev?.lastSuccess ?? null, last: prev?.last ?? c, totals: prev?.totals ?? totals, cycles: prev?.cycles ?? 0 }, syncDir); } catch { /* best effort */ }
        throw new Error(`status not durable: ${r.warning}`);
      }
      return st;
    }, { timeoutMs: 1000 });   // short: the daemon must never sit in a long synchronous lock wait
  } finally { h.close(); }
}
const INT = (v) => Number.isSafeInteger(v) && v >= 0;
const countsOk = (o) => !!o && typeof o === 'object' && COUNT_FIELDS.every((k) => INT(o[k]));
const statusOk = (j) => !!j && j.v === 1 && typeof j.outcome === 'string' && Object.prototype.hasOwnProperty.call(STATE_OF, j.outcome) && parseTime(j.at, 'iso').ok && countsOk(j.last) && countsOk(j.totals) && INT(j.cycles)
  && (j.lastSuccess === null || parseTime(j.lastSuccess, 'iso').ok) && typeof j.kind === 'string' && typeof j.complete === 'boolean' && typeof j.durable === 'boolean';
// -> the status, null when absent or structurally invalid. `strict` THROWS on any other read error (a transient failure must not look like "no status" and reset the totals).
export function readStatus(project, { strict = false } = {}) {
  let text;
  try { text = readFileSync(join(dirOf(project), 'status.json'), 'utf-8'); } catch (e) { if (strict && e.code !== 'ENOENT') throw e; return null; }
  try { const j = JSON.parse(text); return statusOk(j) ? j : null; } catch { return null; }
}
export function formatStatus(st) {
  if (!st) return 'intake: no poll cycle recorded yet';
  const f = (o) => COUNT_FIELDS.map((k) => `${k}=${o[k]}`).join(' ');
  return `intake ${st.outcome} at ${st.at} (${st.kind}, complete=${st.complete} durable=${st.durable})\n  last:   ${f(st.last)}\n  totals: ${f(st.totals)} over ${st.cycles} cycle(s)`;
}

// ---- the supported READ-ONLY status interface: exactly four states --------------------------------------------------------------------------------
//   empty        complete, durable poll with nothing new           partial      some relay/query failed, input was rejected, or it was not durable
//   unavailable  cannot read the status or cannot poll at all      ok           complete poll that admitted/deduped messages
export const STATE_OF = Object.freeze({ empty: 'empty', ok: 'ok', rejected: 'partial', incomplete: 'partial', unavailable: 'unavailable' });
// the cursor comes from the SAME generational reader the daemon resumes from (a2a-cursor.mjs); never written here
export function statusReport(project) {
  const st = readStatus(project); const cursor = readCursor(project);
  if (!st) return { v: 1, state: 'unavailable', reason: 'no_cycle_recorded_or_unreadable', outcome: null, at: null, lastSuccess: null, cursor };
  const { v, ...rest } = st;
  return { v: 1, state: STATE_OF[st.outcome] || 'unavailable', ...rest, cursor };
}
// the failed fallback poll (helper exited non-zero / unparseable): recorded as `unavailable`, lastSuccess untouched
export function recordFailure(project, { kind = 'fallback' } = {}) { try { recordCycle(project, {}, { complete: false, failed: true, kind }); return true; } catch { return false; } }
// a clean fallback cycle, recorded by the caller only AFTER the messages are durably merged
export function commitClean(project, { received = 0, valid = 0, duplicate = 0, partial = false, kind = 'fallback' } = {}) { try { recordCycle(project, { received, valid, duplicate }, { kind, complete: !partial }); return true; } catch { return false; } }

// ingest(project, pollResult) for the fallback pollers (agent-comms-check.sh, a2a.sh check, the check-messages skill): the same quarantine and accounting as the daemon.
// -> { out, code }: `out` = the poll result without the rejected records plus `state`; code 0 clean (nothing recorded: see commitClean), 4 rejected or incomplete, 5 not durable.
// A missing or malformed `messages`, or a `complete` that is not exactly true, is INCOMPLETE (never defaulted to success).
export function ingest(project, poll, { kind = 'fallback' } = {}) {
  const wellFormed = !!poll && typeof poll === 'object' && Array.isArray(poll.messages) && typeof poll.complete === 'boolean';
  const all = Array.isArray(poll?.messages) ? poll.messages : [];   // messages are kept even when the answer is not well-formed (an older helper omits `complete`): only the STATE is partial
  // a message whose signed time is malformed is REJECTED here too (the fallback can route it past the worker): quarantined, never passed on
  const messages = []; const rej0 = [];
  for (const m of all) { if (m && typeof m === 'object' && signedTimeProblem(m.body ?? m.content)) rej0.push({ id: m.id, type: m.type === 'group' ? 'group' : 'dm', reason: 'bad_ts', from: m.from, body: m.body ?? m.content }); else messages.push(m); }
  const rej = [...rej0, ...(Array.isArray(poll?.rejected) ? poll.rejected : [])];
  const rejTotal = Math.max(rej.length, rej0.length + (Number.isSafeInteger(poll?.rejected_total) ? poll.rejected_total : 0));
  const bad = Number.isSafeInteger(poll?.invalid_events) ? poll.invalid_events : 0;
  let quarantined = 0; let failedQ = 0;
  for (const r of rej) { try { quarantineInput(project, { id: r.id, type: r.type, reason: r.reason, from: r.from, body: r.body }); quarantined++; } catch { failedQ++; } }
  const untransmitted = rejTotal - rej.length;
  const complete = wellFormed && poll.complete === true && untransmitted === 0;
  const counts = { received: rejTotal + bad, rejected: quarantined + bad, incomplete: failedQ + untransmitted };   // the messages themselves are counted by `commit`, after the caller merged them
  let durable = failedQ === 0;
  const dirty = !complete || rejTotal + bad > 0 || !durable;
  if (dirty) { try { recordCycle(project, counts, { complete, durable, kind }); } catch { durable = false; } }
  const { rejected, ...out } = poll && typeof poll === 'object' ? poll : {}; out.messages = messages; out.complete = complete && durable;
  const code = !durable ? 5 : dirty ? 4 : 0;
  out.state = code ? 'partial' : messages.length === 0 ? 'empty' : 'ok';   // the same four-state vocabulary as `status`
  return { out, code };
}

function isMain() { try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } }
if (isMain()) {
  const a = process.argv.slice(2); const arg = (n, d) => { const i = a.indexOf(n); return i >= 0 && a[i + 1] ? a[i + 1] : d; };
  const project = arg('--project', process.cwd());
  if (a[0] === 'rejected') { for (const r of listRejected(project)) console.log(JSON.stringify(r)); } else if (a[0] === 'ingest') {
    let poll = null; try { poll = JSON.parse(readFileSync(0, 'utf-8')); } catch { /* handled below */ }
    if (!poll || typeof poll !== 'object') { recordFailure(project); console.log('{"messages":[],"complete":false,"state":"unavailable"}'); process.exitCode = 5; } else { const r = ingest(project, poll); console.log(JSON.stringify(r.out)); process.exitCode = r.code; }
  } else if (a[0] === 'commit') { const num = (k) => Number(arg(k, 0)); process.exitCode = commitClean(project, { received: num('--received'), valid: num('--valid'), duplicate: num('--duplicate'), partial: a.includes('--partial'), kind: arg('--kind', 'fallback') }) ? 0 : 5;
  } else if (a[0] === 'fail') { process.exitCode = recordFailure(project) ? 0 : 5; } else {
    const rep = statusReport(project);
    console.log(a.includes('--json') ? JSON.stringify(rep) : `${rep.state}: ${formatStatus(readStatus(project))}${rep.lastSuccess ? `\n  last success: ${rep.lastSuccess}` : ''}${rep.cursor ? `\n  cursor: ${rep.cursor.since} (${rep.cursor.iso})` : ''}`);
    process.exitCode = rep.state === 'unavailable' ? 3 : rep.state === 'partial' ? 4 : 0;
  }
}
