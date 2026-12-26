// a2a-attention.mjs - the ONE parser of the attention threshold and the ONE definition of "unresolved recorded message" (visibility slice), used by the doctor and `a2a-session pending`:
// the threshold is a positive decimal integer of at most 9 digits, anything else (unset, 0, negative, fractional, hex, Infinity, text) = the default.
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
// Every consumer (the doctor, `a2a-session pending`) reads a ledger record ONLY through this: typeof checks, no implicit toString/Number()/truthiness on a stored value, a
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

// ---- ONE definition of "unresolved recorded message", used by `pending` and the doctor ----
// A candidate is a canonical (64-hex id == file name), non-skeleton record that is `ambiguous`, `dispatched` or `started`; peer replies (ack only) are excluded unless asked for.
export function isUnresolvedCandidate(rec, fileName, { replies = false } = {}) {
  if (!canonicalRecord(rec, fileName)) return false;
  const n = normalizeRecord(rec);
  if (n.skeleton || !['ambiguous', 'dispatched', 'started'].includes(n.state)) return false;
  if (!replies && isReplyRecord(rec)) return false;
  return true;
}
export const isAged = (rec, thr, nowMs = Date.now()) => attentionAgeS(rec, nowMs) > thr;
