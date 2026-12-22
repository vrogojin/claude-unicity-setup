// a2a-attention.mjs - the ONE parser of the attention threshold (visibility slice). Used by the doctor and `a2a-session pending`; the SessionStart hook mirrors it in shell
// (claude_conf/hooks/a2a-session-arm.sh): a positive decimal integer of at most 9 digits, anything else (unset, 0, negative, fractional, hex, Infinity, text) = the default.
export const DEFAULT_ATTENTION_AFTER_S = 3600;
export function attentionThresholdS(env = process.env) {
  const v = env && env.A2A_ATTENTION_ERROR_AFTER_SEC;
  return typeof v === 'string' && /^[1-9][0-9]{0,8}$/.test(v) ? Number(v) : DEFAULT_ATTENTION_AFTER_S;
}
