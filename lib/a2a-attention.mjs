import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
// a2a-attention.mjs - the ONE parser of the attention threshold (visibility slice). Used by the doctor and `a2a-session pending`; the SessionStart hook runs the `count` entry point below
// (claude_conf/hooks/a2a-session-arm.sh): a positive decimal integer of at most 9 digits, anything else (unset, 0, negative, fractional, hex, Infinity, text) = the default.
export const DEFAULT_ATTENTION_AFTER_S = 3600;
export function attentionThresholdS(env = process.env) {
  const v = env && env.A2A_ATTENTION_ERROR_AFTER_SEC;
  return typeof v === 'string' && /^[1-9][0-9]{0,8}$/.test(v) ? Number(v) : DEFAULT_ATTENTION_AFTER_S;
}

// A ledger timestamp is a STRICT ISO-8601 UTC string the ledger itself writes (`2026-12-21T15:28:10.515Z`) within a sane range (2000-01-01 .. now + 1 day). Anything else ("9999", "0",
// "2020", objects, numbers) is not a timestamp: the next candidate is used.
const TS_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$/;
const Y2000 = Date.parse('2000-01-01T00:00:00Z');
// round-trip: an impossible calendar date (2026-02-31) normalises to another day when parsed, so the re-rendered seconds-precision stamp differs from the input and it is rejected
export function validTimestamp(x, nowMs = Date.now()) { if (typeof x !== 'string' || !TS_RE.test(x)) return false; const t = Date.parse(x); return Number.isFinite(t) && t >= Y2000 && t <= nowMs + 86400000 && new Date(t).toISOString().slice(0, 19) === x.slice(0, 19); }
// The canonical record identity: a 64-hex id that equals the spool file name (`<id>.json`).
export const canonicalRecord = (rec, fileName) => !!rec && typeof rec === 'object' && typeof rec.id === 'string' && /^[0-9a-f]{64}$/.test(rec.id) && fileName === `${rec.id}.json`;
// The age basis of a recorded message: the first of stages[state], stages.dispatched, receivedAt that is a VALID timestamp; null if none (never an object, never throws).
// Shared by the doctor and `a2a-session pending` so they can never disagree about which records are aged.
export function attentionSince(rec, nowMs = Date.now()) {
  const st = rec && rec.stages && typeof rec.stages === 'object' && !Array.isArray(rec.stages) ? rec.stages : {};
  return [st[rec && rec.state], st.dispatched, rec && rec.receivedAt].find((x) => validTimestamp(x, nowMs)) || null;
}
// whole seconds since a timestamp, FLOORED (the one rounding rule: a 59.75 s old record is 59 s old everywhere); NaN for an unparsable stamp
export const ageSecFloor = (iso, nowMs = Date.now()) => Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000));
export function attentionAgeS(rec, nowMs = Date.now()) { const t = attentionSince(rec, nowMs); return t ? ageSecFloor(t, nowMs) : 0; }

// ---- the ONE strict record normalizer (single source of truth for skeleton / noReply / kind / attempts / stages ...) ----
// Every consumer (the doctor, `a2a-session pending`, the reminder count) reads a ledger record ONLY through this: typeof checks, no implicit toString/Number()/truthiness on a stored value, a
// bounded plain shape out. skeleton and noReply are boolean `true` or false; kind/reason/stage are strings or absent; attempts holds finite numbers only (at most 16 short keys); stages
// holds string stamps only. A malformed record is a record with defaults - never an exception.
const isObj = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
const strOf = (x) => (typeof x === 'string' ? x : '');
export function normalizeRecord(m) {
  const r = isObj(m) ? m : {};
  const evs = Array.isArray(r.events) ? r.events : [];
  const last = isObj(evs[evs.length - 1]) ? evs[evs.length - 1] : {};
  const stages = {}; if (isObj(r.stages)) for (const [k, x] of Object.entries(r.stages)) if (typeof x === 'string') stages[k] = x;
  const attempts = {}; let nk = 0; if (isObj(r.attempts)) for (const [k, x] of Object.entries(r.attempts)) { if (nk >= 16) break; if (k.length <= 32 && typeof x === 'number' && Number.isFinite(x)) { attempts[k] = x; nk++; } }
  const v = isObj(r.verdict) ? r.verdict : null;
  let reason = ''; for (let i = evs.length - 1; i >= 0 && !reason; i--) reason = isObj(evs[i]) ? strOf(evs[i].reason) : '';
  return {
    id: strOf(r.id), from: strOf(r.from), type: strOf(r.type), state: typeof r.state === 'string' ? r.state : 'unknown', skeleton: r.skeleton === true, receivedAt: strOf(r.receivedAt),
    stages, attempts, nextAttemptAt: typeof r.nextAttemptAt === 'number' && Number.isFinite(r.nextAttemptAt) ? r.nextAttemptAt : undefined,
    verdict: v ? { kind: strOf(v.kind) || undefined, noReply: v.noReply === true, reason: strOf(v.reason).slice(0, 64) || undefined } : undefined,
    events: [{ stage: strOf(last.stage) || undefined, reason: strOf(last.reason) || undefined }], reason: reason || undefined,
  };
}
// a peer reply (ack only): boolean noReply:true or the string kind 'a2a.reply' - nothing else
export const isReplyRecord = (rec) => { const n = normalizeRecord(rec); return !!n.verdict && (n.verdict.noReply === true || n.verdict.kind === 'a2a.reply'); };

// ---- ONE definition of "unresolved recorded message", used by `pending`, the doctor and the SessionStart reminder ----
// A candidate is a canonical (64-hex id == file name), non-skeleton record that is `ambiguous`, `dispatched` or `started`; peer replies (ack only) are excluded unless asked for.
export function isUnresolvedCandidate(rec, fileName, { replies = false } = {}) {
  if (!canonicalRecord(rec, fileName)) return false;
  const n = normalizeRecord(rec);
  if (n.skeleton || !['ambiguous', 'dispatched', 'started'].includes(n.state)) return false;
  if (!replies && isReplyRecord(rec)) return false;
  return true;
}
export const isAged = (rec, thr, nowMs = Date.now()) => attentionAgeS(rec, nowMs) > thr;
// The reminder's count: aged unresolved candidates of one project, read one file at a time (no argument lists, no shell). -> integer; throws on an unreadable directory other than ENOENT.
export function countAged(project, thr = attentionThresholdS(process.env), nowMs = Date.now()) {
  let names; try { names = readdirSync(join(project, '.claude', 'agent', 'a2a', 'inbox')); } catch (e) { if (e && e.code === 'ENOENT') return 0; throw e; }
  let n = 0;
  for (const f of names) {
    if (!/^[0-9a-f]{64}\.json$/.test(f)) continue;
    let text; try { text = readFileSync(join(project, '.claude', 'agent', 'a2a', 'inbox', f), 'utf-8'); } catch (e) { if (e && e.code === 'ENOENT') continue; throw e; }   // a file that vanished is benign; ANY other read error (EIO, EISDIR, EACCES) fails the WHOLE count closed (never a partial count)
    let rec; try { rec = JSON.parse(text); } catch { continue; }   // content that is not JSON is not a record (same as pending)
    if (isUnresolvedCandidate(rec, f) && isAged(rec, thr, nowMs)) n++;
  }
  return n;
}
// ONE eligibility rule for "this registration is mine and active", shared by `a2a-session pending`, the forced read and the SessionStart reminder (so they cannot disagree): the entry names
// this session (session id, and pid when the live identity has one) and the CURRENT binding of its project is absent or active and owned by this session.
export function registrationEligible(e, me, bindingOf) {
  if (!e || typeof e !== 'object' || typeof e.project !== 'string' || !e.project) return false;
  if (typeof e.sessionId !== 'string' || !e.sessionId || e.sessionId !== me.sessionId || (me.pid !== undefined && e.pid !== me.pid)) return false;
  const b = bindingOf(e.project); return !b || (b.state === 'active' && !(b.native_ref && b.native_ref !== me.sessionId));
}
// The roots the SessionStart reminder counts: the workspace PROJECT plus, when this session is registered with the host bridge under a SEPARATE identity-profile root (docs/a2a-identity-model.md),
// that profile root. The LIVE session identity (pid + session id) is authoritative when there is one; the SessionStart payload's session id is used ONLY when no live identity is available.
// Roots are deduplicated by realpath. The registry being unreadable/absent = the workspace only.
export async function attentionRoots(project, { env = process.env, sessionId = '' } = {}) {
  const key = (r) => { try { return realpathSync(r); } catch { return resolve(r); } };
  const roots = new Map([[key(project), resolve(project)]]);
  try {
    const bl = await import('./a2a-bridge-lib.mjs'); const idm = await import('./a2a-identity.mjs');
    const live = bl.selfSession(env); const hookSid = typeof sessionId === 'string' ? sessionId : '';
    const me = live && typeof live.sessionId === 'string' && live.sessionId ? { pid: live.pid, sessionId: live.sessionId } : hookSid ? { pid: undefined, sessionId: hookSid } : null;
    if (me) {
      const j = JSON.parse(readFileSync(new bl.BridgeStore(undefined, { readOnly: true }).regFile, 'utf-8'));
      if (j && j.sessions && typeof j.sessions === 'object' && !Array.isArray(j.sessions)) for (const e of Object.values(j.sessions)) {
        if (!registrationEligible(e, me, idm.bindingOf) || e.project.includes('\u0000') || !isAbsolute(e.project)) continue;
        const k = key(e.project); if (!roots.has(k)) roots.set(k, resolve(e.project));
      }
    }
  } catch { /* registry unavailable: the workspace root only */ }
  return [...roots.values()];
}
// each root is counted on its own: an unreadable inbox of one root does not suppress the others (the count is then a lower bound); only when EVERY root fails does the count fail
export async function countAllRoots(project, thr, nowMs, opts) { let n = 0; let ok = 0; let err = null; for (const r of await attentionRoots(project, opts)) { try { n += countAged(r, thr, nowMs); ok++; } catch (e) { err = e; } } if (!ok) throw err; return n; }
// CLI (used by claude_conf/hooks/a2a-session-arm.sh):  node a2a-attention.mjs count --project DIR   ->  "<count> <thresholdS>"   (anything else on stdout = the caller stays silent)
// realpath BOTH sides (as lib/a2a-inbox.mjs does): a symlinked invocation must still run, not exit 0 silently
const isMain = () => { try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } };
if (isMain() && process.argv[2] === 'count') {
  const i = process.argv.indexOf('--project'); const project = i > 0 ? process.argv[i + 1] : '';
  if (!project) process.exit(2);
  const si = process.argv.indexOf('--session-id'); const sessionId = si > 0 && /^[A-Za-z0-9._-]{1,128}$/.test(process.argv[si + 1] || '') ? process.argv[si + 1] : '';
  try { const thr = attentionThresholdS(process.env); process.stdout.write(`${await countAllRoots(resolve(project), thr, Date.now(), { sessionId })} ${thr}\n`); } catch { process.exit(1); }
}
