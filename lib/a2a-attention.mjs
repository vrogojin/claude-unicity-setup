// a2a-attention.mjs - the ONE parser of the attention threshold (visibility slice). Used by the doctor and `a2a-session pending`; the SessionStart hook mirrors it in shell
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
export function attentionAgeS(rec, nowMs = Date.now()) { const t = attentionSince(rec, nowMs); return t ? Math.max(0, Math.floor((nowMs - Date.parse(t)) / 1000)) : 0; }
