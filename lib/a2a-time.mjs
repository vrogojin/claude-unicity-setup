// a2a-time.mjs - THE one place time-like data is parsed. PURE, dependency-free. Spec: docs/a2a-time-and-accounting.md.
//
// A time value is parsed per an explicit KIND and a normalization VERSION; the result is a record, never a bare number, so a bad value cannot become
// NaN and be skipped by a later comparison (the incident: Date.parse(1798032457660) is NaN and a filter silently dropped five valid replies).
//   unix_ms  safe integer milliseconds since the epoch (the signed thread `ts`)
//   unix_s   safe integer seconds (relay event `created_at`)
//   iso      ISO-8601 with an explicit zone: YYYY-MM-DDTHH:MM:SS[.f{1,9}](Z|+hh:mm|-hh:mm); a calendar-valid instant only
// Everything else (NaN, Infinity, negative, -0, float, numeric string, null, object, bigint, out of range, unknown kind or version) is REJECTED with a reason token.
export const TIME_V = 1;
export const MAX_UNIX_MS = 4102444800000;   // 2100-01-01T00:00:00Z; equals LIMITS.MAX_TS of a2a-thread.mjs (a test pins it)
export const MAX_UNIX_S = MAX_UNIX_MS / 1000;
export const TIME_KINDS = Object.freeze(['unix_ms', 'unix_s', 'iso']);
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;
const rej = (reason) => ({ ok: false, reason });
const okMs = (ms, kind) => ({ ok: true, ms, kind, v: TIME_V });

function parseInteger(v, max, kind, mul) {
  if (typeof v !== 'number') return rej(typeof v === 'bigint' ? 'time_bigint' : 'time_not_number');
  if (!Number.isSafeInteger(v) || Object.is(v, -0)) return rej('time_not_integer');
  if (v < 0 || v > max) return rej('time_out_of_range');
  return okMs(v * mul, kind);
}
function parseIso(v) {
  if (typeof v !== 'string') return rej('time_not_string');
  const m = ISO_RE.exec(v);
  if (!m) return rej('time_bad_iso');
  const [Y, Mo, D, h, mi, s] = m.slice(1, 7).map(Number);
  let off = 0;
  if (m[8] !== 'Z') {
    const oh = Number(m[8].slice(1, 3)); const om = Number(m[8].slice(4, 6));
    if (oh > 23 || om > 59) return rej('time_bad_iso');
    off = (oh * 60 + om) * 60000 * (m[8][0] === '-' ? -1 : 1);
  }
  if (h > 23 || mi > 59 || s > 59) return rej('time_bad_iso');
  const t = Date.UTC(Y, Mo - 1, D, h, mi, s);
  const d = new Date(t);   // round trip: rejects 2026-02-31 and the like
  if (Mo < 1 || Mo > 12 || d.getUTCFullYear() !== Y || d.getUTCMonth() !== Mo - 1 || d.getUTCDate() !== D) return rej('time_bad_iso');
  const ms = t - off + (m[7] ? Math.floor(Number(`0.${m[7]}`) * 1000) : 0);
  if (!(ms >= 0 && ms <= MAX_UNIX_MS)) return rej('time_out_of_range');
  return okMs(ms, 'iso');
}
// parseTime(value, kind, version) -> { ok: true, ms, kind, v } | { ok: false, reason }.  Total: never throws, never returns NaN.
export function parseTime(value, kind, version = TIME_V) {
  if (version !== TIME_V) return rej('time_unsupported_version');
  if (kind === 'unix_ms') return parseInteger(value, MAX_UNIX_MS, kind, 1);
  if (kind === 'unix_s') return parseInteger(value, MAX_UNIX_S, kind, 1000);
  if (kind === 'iso') return parseIso(value);
  return rej('time_unsupported_kind');
}
export class TimeError extends Error { constructor(reason, kind) { super(`${kind}: ${reason}`); this.code = reason; } }
// requireMs: the validated epoch ms or a TimeError (an explicit rejection, never a NaN).
export function requireMs(value, kind) { const r = parseTime(value, kind); if (!r.ok) throw new TimeError(r.reason, kind); return r.ms; }
// msOr: for OUR OWN written records (ledger `t`, `receivedAt`): the validated ms or `dflt`. An absent or damaged own time is a visible `dflt`, never NaN.
export function msOr(value, kind, dflt = null) { const r = parseTime(value, kind); return r.ok ? r.ms : dflt; }
// isoOf: canonical UTC text of a validated ms, or null.
export function isoOf(ms) { return Number.isSafeInteger(ms) && ms >= 0 && ms <= MAX_UNIX_MS ? new Date(ms).toISOString() : null; }

// signedTimeProblem(body): 'bad_ts' when a body that carries a thread HEADER (an object under `thread` with its own `ts`) has a signed time that is not a safe-integer unix-ms in range;
// otherwise null. Decided on the value alone, so an extra unknown field cannot mask it and a plain JSON message that merely has a `thread` string or other numbers is never flagged.
export function signedTimeProblem(body) {
  try {
    if (typeof body !== 'string' || body.length < 2) return null;
    const o = JSON.parse(body); const th = o && typeof o === 'object' && !Array.isArray(o) ? o.thread : null;
    if (!th || typeof th !== 'object' || Array.isArray(th) || !Object.prototype.hasOwnProperty.call(th, 'ts')) return null;
    return parseTime(th.ts, 'unix_ms').ok ? null : 'bad_ts';
  } catch { return null; }
}
