// a2a-peers.mjs - the ONE parser of a wake allowlist value (`--peers hex,hex`). The shell (a2a-wake.sh, through the worker verb `check-peers`) and the bridge register path
// both call parsePeers, so omitted / empty / malformed / mixed input has exactly one interpretation: invalid input is an error and the caller mutates NOTHING.
// Rules: undefined = omitted (keep the configured list); a supplied value is split on commas, each element trimmed and lowercased; an empty value, an empty element (leading, trailing
// or doubled comma) or any element that is not 64-hex refuses the WHOLE value; duplicates collapse (first occurrence wins).
const HEX64 = /^[0-9a-f]{64}$/;
// one-line: parse a `--peers` value -> { ok:true, omitted:true } | { ok:true, peers:[64-hex...] } | { ok:false, error } (the error names the offending element).
export function parsePeers(input) {
  if (input === undefined || input === null) return { ok: true, omitted: true };
  const raw = String(input);
  if (raw.trim() === '') return { ok: false, error: '--peers was given an empty value (omit the option to keep the current allowlist)' };
  const out = []; const els = raw.split(',');
  for (let i = 0; i < els.length; i++) {
    const e = els[i].trim().toLowerCase();
    if (e === '') return { ok: false, error: `--peers has an empty element (position ${i + 1}); refusing the whole value` };
    if (!HEX64.test(e)) return { ok: false, error: `--peers element is not a 64-hex public key: ${JSON.stringify(e.slice(0, 80))}; refusing the whole value` };
    if (!out.includes(e)) out.push(e);
  }
  return { ok: true, peers: out };
}
