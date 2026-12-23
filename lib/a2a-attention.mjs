// a2a-attention.mjs - the ONE parser of the attention threshold (visibility slice). Used by the doctor and `a2a-session pending`; the SessionStart hook mirrors it in shell
// (claude_conf/hooks/a2a-session-arm.sh): a positive decimal integer of at most 9 digits, anything else (unset, 0, negative, fractional, hex, Infinity, text) = the default.
export const DEFAULT_ATTENTION_AFTER_S = 3600;
export function attentionThresholdS(env = process.env) {
  const v = env && env.A2A_ATTENTION_ERROR_AFTER_SEC;
  return typeof v === 'string' && /^[1-9][0-9]{0,8}$/.test(v) ? Number(v) : DEFAULT_ATTENTION_AFTER_S;
}

// The age basis of a recorded message: the first of stages[state], stages.dispatched, receivedAt that is a STRING parsing to a finite date; null if none (never an object, never throws).
// Shared by the doctor and `a2a-session pending` so they can never disagree about which records are aged.
export function attentionSince(rec) {
  const st = rec && rec.stages && typeof rec.stages === 'object' && !Array.isArray(rec.stages) ? rec.stages : {};
  return [st[rec && rec.state], st.dispatched, rec && rec.receivedAt].find((x) => typeof x === 'string' && Number.isFinite(Date.parse(x))) || null;
}
export function attentionAgeS(rec, nowMs = Date.now()) { const t = attentionSince(rec); return t ? Math.max(0, Math.round((nowMs - Date.parse(t)) / 1000)) : 0; }
