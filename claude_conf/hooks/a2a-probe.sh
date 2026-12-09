#!/bin/bash
# a2a-probe.sh - peer probe for a2a.sh (`a2a.sh probe <peer>`), plus the echo wait that `a2a.sh verify` shares.
# SOURCED by a2a.sh (defines functions only, never runs anything); needs a2a.sh's _a2a_* helpers, rc_resolve_target and _tc_dm_verdict.
# Tests: test/a2a-probe-dm-note.test.sh. Doc: docs/a2a-bridge.md "Receiving messages in an interactive session".

# Poll our own inbox until a message whose body contains <nonce> shows up, or <timeout> seconds pass (0 = seen, 1 = not seen).
# Shared by `verify` and `probe`; A2A_PROBE_POLL (default 5) is the pause between polls.
_a2a_wait_echo() {  # <nonce> <timeout-secs>
  local nonce="$1" timeout="$2" id cfg deadline sinceTs msgs hit
  id="$(_a2a_identity)"; cfg="$(_a2a_config)"
  deadline=$(( $(date +%s) + timeout )); sinceTs=$(( $(date +%s) - 120 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    msgs="$(_a2a_run_helper check-messages --identity "$id" --config "$cfg" --since "$sinceTs" 2>/dev/null || echo '{"messages":[]}')"
    hit="$(printf '%s' "$msgs" | jq -r --arg n "$nonce" '[.messages[]? | select((.body // "")|contains($n))] | length')"
    if [ "${hit:-0}" -gt 0 ] 2>/dev/null; then return 0; fi
    sleep "${A2A_PROBE_POLL:-5}"
  done
  return 1
}

# ══════════════════════════════════════════════════════════════════════════════════════
# probe - ONE command that answers "can this peer be reached, and am I even addressing the right identity?".
# Resolves the target, compares it with the registry entry, sends a probe DM, waits (bounded) for the peer to
# send the token back, and ends with ONE verdict line. A waking peer is better proven with `a2a-send`
# (receipt_received in the outbound ledger); silence here is the same for a stale npub and for a peer that only
# parks legacy DMs, and the verdict says so.
# ══════════════════════════════════════════════════════════════════════════════════════
# 64-hex pubkey of an npub1... (bech32 decode, no dependencies) or of a 64-hex string; prints nothing when it is neither.
_a2a_npub_hex() {
  command -v node >/dev/null 2>&1 || return 0
  node -e '
    const t = process.argv[1].toLowerCase();
    if (/^[0-9a-f]{64}$/.test(t)) { console.log(t); process.exit(0); }
    const C = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"; const m = /^npub1([qpzry9x8gf2tvdw0s3jn54khce6mua7l]+)$/.exec(t);
    if (!m || m[1].length < 58) process.exit(0);
    const v = [...m[1].slice(0, -6)].map((c) => C.indexOf(c)); let acc = 0, bits = 0; const out = [];
    for (const x of v) { acc = (acc << 5) | x; bits += 5; if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); acc &= (1 << bits) - 1; } }
    if (out.length === 32) console.log(Buffer.from(out).toString("hex"));' "$1" 2>/dev/null
}

a2a_probe() {
  local to="" timeout=30
  while [ $# -gt 0 ]; do case "$1" in
    --timeout) timeout="${2:-30}"; shift 2;; *) [ -z "$to" ] && to="$1"; shift;; esac; done
  [ -n "$to" ] || { _a2a_err "usage: a2a probe <peer-name-or-npub-or-hex> [--timeout N]"; return 1; }
  local id relay npub hex reg rstatus rname rnpub nonce j rc=0
  id="$(_a2a_identity)"; relay="$(_a2a_relay)"
  echo "-- A2A peer probe -------------------------------------------"
  npub="$(rc_resolve_target "${to#@}" 2>/dev/null)" || { echo "  [FAIL] resolve      '$to' does not resolve to an identity (unknown name, or relay lookup failed)"; echo "-- VERDICT: cannot probe: no such peer name; pass an npub or 64-hex --"; return 1; }
  hex="$(_a2a_npub_hex "$npub")"
  echo "  resolved     $npub"
  echo "  hex pubkey   ${hex:-(not decodable: not a valid npub or 64-hex pubkey, so it will never reach anyone)}"
  reg="$(bash "$A2A_REGISTRY" get "${to#@}" 2>/dev/null || echo '{}')"
  rstatus="$(printf '%s' "$reg" | jq -r '.status // ""' 2>/dev/null)"; rname="$(printf '%s' "$reg" | jq -r '.name // ""' 2>/dev/null)"; rnpub="$(printf '%s' "$reg" | jq -r '.npub // ""' 2>/dev/null)"
  if [ -z "$rstatus" ]; then echo "  registry     NOT in the local registry (this identity is not known locally: check the spelling against 'a2a peers')"
  else
    echo "  registry     ${rstatus}${rname:+ as '$rname'} npub ${rnpub:-?}"
    if [ -n "$rnpub" ] && [ "$rnpub" != "$npub" ] && [ "$rnpub" != "$hex" ]; then echo "  [WARN] the registry npub differs from the resolved one: you may be addressing a STALE or WRONG identity (compare with 'a2a peers')"; fi
  fi
  nonce="a2a-probe-$(date +%s)-$RANDOM"
  j="$(printf 'a2a probe %s: if you read this, please reply with this token.' "$nonce" | _a2a_run_helper send-dm "$npub" --identity "$id" --relay "$relay" 2>/dev/null)" || rc=$?
  if [ "$rc" -ne 0 ]; then echo "  [FAIL] send        $(_tc_dm_verdict "$rc" "$j")"; echo "-- VERDICT: probe not sent: relay refused or unreachable ($relay) --"; return 1; fi
  echo "  relay        $(_tc_dm_verdict 0 "$j") (the relay took it; that does NOT prove the peer did)"
  echo "  waiting up to ${timeout}s for the peer to send the token back..."
  if _a2a_wait_echo "$nonce" "$timeout"; then echo "-- VERDICT: peer reachable: it echoed the probe --"; return 0; fi
  echo "-- VERDICT: peer unreachable: no daemon echoed; likely stale/wrong npub or daemon down --"
  echo "  (a live peer that only parks legacy DMs for its owner also stays silent: send with a2a-send --thread/--new-thread and read relay_confirmed + receipts; skill /a2a, 'Receiving messages')"
  return 2
}

