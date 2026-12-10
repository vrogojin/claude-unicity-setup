// a2a-peers.mjs — the ONE parser of a `--peers` value (docs/a2a-codex-session.md "--peers"): which authorized peers may wake an agent.
// Dependency-free. One interpretation for every entry point that uses it:
//   omitted (undefined)                 -> { ok: true, peers: null }      the configured allowlist is kept
//   empty value                         -> refused
//   ANY element that is not 64 hex      -> the whole value is refused (an empty element from a stray comma, whitespace, a short or long key)
//   valid list                          -> { ok: true, peers: [...] }     lower-cased, duplicates removed, order kept
// A refusal names the offending element and never yields a partial list.

const KEY = /^[0-9a-fA-F]{64}$/;

// parse one `--peers` value -> { ok: true, peers: string[] | null } | { ok: false, error }
export function parsePeers(value) {
  if (value === undefined) return { ok: true, peers: null };
  if (typeof value !== 'string') return { ok: false, error: '--peers needs a comma-separated list of 64-hex public keys' };
  if (value === '') return { ok: false, error: '--peers was given an empty value (omit the option to keep the current allowlist)' };
  const out = [];
  for (const el of value.split(',')) {
    if (!KEY.test(el)) return { ok: false, error: `--peers element is not a 64-hex public key: ${JSON.stringify(el.slice(0, 80))}` };
    const k = el.toLowerCase(); if (!out.includes(k)) out.push(k);
  }
  return { ok: true, peers: out };
}
// do two allowlists admit the same peers? (order and duplicates do not matter; a missing list is the empty list = every authorized peer)
export function samePeers(a, b) {
  const x = new Set(Array.isArray(a) ? a : []); const y = new Set(Array.isArray(b) ? b : []);
  return x.size === y.size && [...x].every((k) => y.has(k));
}
