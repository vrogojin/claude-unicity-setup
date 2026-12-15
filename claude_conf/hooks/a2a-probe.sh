#!/bin/bash
# a2a-probe.sh - `a2a.sh verify` and `a2a.sh probe <peer>` plus the helpers they share (timeout validation, guarded probe send, echo wait, npub decode).
# SOURCED by a2a.sh (defines functions only, never runs anything); needs a2a.sh's _a2a_* helpers, rc_resolve_target and _tc_dm_verdict.
# Tests: test/a2a-probe-dm-note.test.sh. Doc: docs/a2a-bridge.md "Receiving messages in an interactive session".
#
# A probe is an ordinary DM that a PERSON or a woken MODEL must choose to answer: nothing in this framework echoes it automatically, so silence is
# INCONCLUSIVE, never proof that the peer or its npub is wrong (and on a waking peer a probe costs one model turn). Proof of delivery is `a2a-send`.

# Poll our own inbox until a message whose body contains <nonce> shows up, or <timeout> seconds pass (0 = seen, 1 = not seen).
# With <from-hex> only a message FROM that key counts (the probed peer; a probe reply from anyone else is not an answer); without it any sender
# counts (the self round-trip of plain `verify`). Shared by `verify` and `probe`; A2A_PROBE_POLL (default 5) is the pause between polls.
_a2a_wait_echo() {  # <nonce> <timeout-secs> [<from-hex>]
  local nonce="$1" timeout="$2" from="${3:-}" id cfg deadline sinceTs msgs hit
  id="$(_a2a_identity)"; cfg="$(_a2a_config)"
  deadline=$(( $(date +%s) + timeout )); sinceTs=$(( $(date +%s) - 120 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    msgs="$(_a2a_run_helper check-messages --identity "$id" --config "$cfg" --since "$sinceTs" 2>/dev/null || echo '{"messages":[]}')"
    hit="$(printf '%s' "$msgs" | jq -r --arg n "$nonce" --arg f "$from" '[.messages[]? | select((.body // "")|contains($n)) | select($f == "" or ((.from // "") | ascii_downcase) == $f)] | length')"
    if [ "${hit:-0}" -gt 0 ] 2>/dev/null; then return 0; fi
    sleep "${A2A_PROBE_POLL:-5}"
  done
  return 1
}

# Validate a --timeout value (1 to 600 whole seconds, digits only: it later reaches shell arithmetic) and print it normalised; non-zero + message otherwise.
# Callers run it BEFORE anything is sent.
_a2a_timeout_arg() {  # <value> [<option-name>]
  case "${1-}" in
    ''|*[!0-9]*) _a2a_err "${2:---timeout} needs a whole number of seconds (1-600), got '${1-}' - nothing sent"; return 1;;
  esac
  [ "${#1}" -le 4 ] && [ "$((10#$1))" -ge 1 ] && [ "$((10#$1))" -le 600 ] || { _a2a_err "${2:---timeout} must be between 1 and 600 seconds, got '$1' - nothing sent"; return 1; }
  printf '%s' "$((10#$1))"
}

# Send one probe DM body to <target> through the SAME outbound content guard as `a2a dm`, then the relay; on failure print the named cause and return non-zero
# (callers add their own RESULT/VERDICT line). On success the helper's JSON is left in _A2A_PROBE_JSON.
_a2a_send_probe_dm() {  # <target-npub-or-hex> <body>
  local target="$1" body="$2" rc=0 relay id
  id="$(_a2a_identity)"; relay="$(_a2a_relay)"; _A2A_PROBE_JSON=""
  type _tc_sif_outbound_allows >/dev/null 2>&1 || { echo "  [FAIL] send          outbound blocked: content guard unavailable (a2a-common.sh not loaded) - NOT sent"; return 9; }
  _tc_sif_outbound_allows "$A2A_SIF" "$target" "$body" "$(_a2a_sif_cfg)" || {   # same two wordings as `a2a dm`: flagged by the guard vs required but not installed
    if [ -f "$A2A_SIF" ]; then echo "  [FAIL] send          outbound blocked by content-guard - NOT sent"; else echo "  [FAIL] send          outbound blocked: content guard required but not installed - NOT sent"; fi
    return 9; }
  _A2A_PROBE_JSON="$(printf '%s' "$body" | _a2a_run_helper send-dm "$target" --identity "$id" --relay "$relay" 2>/dev/null)" || rc=$?
  [ "$rc" -eq 0 ] && return 0
  echo "  [FAIL] send          could not publish DM to $target: $(_tc_dm_verdict "$rc" "$_A2A_PROBE_JSON")"
  case "$rc" in
    3) echo "         -> the relay answered but REFUSED the event (policy/auth/allow-list on $relay).";;
    2) echo "         -> no relay OK for the event (timeout/closed/wrong id): relay slow or access-controlled. Check network + RELAY_URL.";;
    *) echo "         -> relay unreachable ($relay) or identity/helper broken. Check network + RELAY_URL.";;
  esac
  return "$rc"
}

# 64-hex pubkey of a VALID npub1... (bech32 with checksum verified, no dependencies) or of a 64-hex string; prints nothing when it is neither.
_a2a_npub_hex() {
  command -v node >/dev/null 2>&1 || return 0
  node -e '
    const raw = process.argv[1]; const t = raw.toLowerCase();
    if (/^[0-9a-f]{64}$/.test(t)) { console.log(t); process.exit(0); }
    if (raw !== t && raw !== raw.toUpperCase()) process.exit(0);   // bech32 forbids mixed case
    const C = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"; const m = /^npub1([qpzry9x8gf2tvdw0s3jn54khce6mua7l]+)$/.exec(t);
    if (!m || m[1].length < 58) process.exit(0);
    const v = [...m[1]].map((c) => C.indexOf(c));
    const G = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]; let chk = 1;
    for (const x of [...[..."npub"].map((c) => c.charCodeAt(0) >> 5), 0, ...[..."npub"].map((c) => c.charCodeAt(0) & 31), ...v]) { const b = chk >>> 25; chk = ((chk & 0x1ffffff) << 5) ^ x; for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= G[i]; }
    if (chk !== 1) process.exit(0);
    let acc = 0, bits = 0; const out = [];
    for (const x of v.slice(0, -6)) { acc = (acc << 5) | x; bits += 5; if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); acc &= (1 << bits) - 1; } }
    if (out.length === 32 && bits < 5 && acc === 0) console.log(Buffer.from(out).toString("hex"));' "$1" 2>/dev/null
}

# Check a peer argument (name, npub or 64-hex) the same way for `probe` and `verify --peer`: normalise an all-upper-case npub, refuse a malformed
# npub (bad checksum, mixed case) BEFORE any lookup, resolve, decode, and print the registry entry looked up by the RESOLVED key (never the raw
# argument: a name can also match a pending entry and come back ambiguous). Sets _A2A_P_NPUB (npub, or normalised lower-case hex), _A2A_P_HEX and
# _A2A_P_WHY (the reason, on failure). Returns 0 ok / 1 not usable (detail lines already printed).
_a2a_peer_identity() {  # <peer-name|npub|hex>
  local to="${1#@}" npub hex reg rstatus rname rkey rnpub rrc=0
  _A2A_P_NPUB=""; _A2A_P_HEX=""; _A2A_P_WHY=""
  [ "$to" = "$(printf '%s' "$to" | tr 'a-z' 'A-Z')" ] && case "$to" in NPUB1*) to="$(printf '%s' "$to" | tr 'A-Z' 'a-z')";; esac   # an all-upper-case npub is valid bech32
  case "$to" in
    [Nn][Pp][Uu][Bb]1*) if [ -z "$(_a2a_npub_hex "$to")" ]; then echo "  resolved     $to"; echo "  hex pubkey   (not decodable: not a valid npub (bech32 checksum, no mixed case) or 64-hex pubkey)"; _A2A_P_WHY="invalid identity; a mistyped or truncated npub reaches nobody. Copy it again from the peer's 'a2a whoami'"; return 1; fi;;
  esac
  npub="$(rc_resolve_target "$to" 2>/dev/null)" || rrc=$?
  if [ "$rrc" -eq 5 ]; then echo "  [ERROR] registry      the local registry could not be READ: nothing resolved or sent (retry)"; _A2A_P_WHY="local registry unreadable"; return 1; fi
  if [ "$rrc" -ne 0 ]; then echo "  [FAIL] resolve      '$to' does not resolve to an identity (unknown name, or relay lookup failed)"; _A2A_P_WHY="unresolvable peer name; pass an npub or 64-hex"; return 1; fi
  hex="$(_a2a_npub_hex "$npub")"
  if [ -z "$hex" ]; then echo "  resolved     $npub"; echo "  hex pubkey   (not decodable: not a valid npub (bech32 checksum, no mixed case) or 64-hex pubkey)"; _A2A_P_WHY="invalid identity; a mistyped or truncated npub reaches nobody. Copy it again from the peer's 'a2a whoami'"; return 1; fi
  case "$npub" in npub1*) ;; *) npub="$hex";; esac   # hex arguments are used in their normalised lower-case form
  echo "  resolved     $npub"; echo "  hex pubkey   $hex"
  reg="$(bash "$A2A_REGISTRY" get "$hex" 2>/dev/null || echo '{}')"
  rstatus="$(printf '%s' "$reg" | jq -r '.status // ""' 2>/dev/null)"; rname="$(printf '%s' "$reg" | jq -r '.name // ""' 2>/dev/null)"
  rkey="$(printf '%s' "$reg" | jq -r '.pubkey // ""' 2>/dev/null | tr 'A-F' 'a-f')"; rnpub="$(printf '%s' "$reg" | jq -r '.npub // ""' 2>/dev/null)"
  if [ -z "$rstatus" ]; then echo "  registry     NOT in the local registry (this identity is not known locally: check the spelling against 'a2a peers')"
  else
    echo "  registry     ${rstatus}${rname:+ as '$rname'} npub ${rnpub:-?}"
    if [ -n "$rkey" ] && [ "$rkey" != "$hex" ]; then echo "  [WARN] the registry key differs from the resolved one: you may be addressing a STALE or WRONG identity (compare with 'a2a peers')"; fi
  fi
  _A2A_P_NPUB="$npub"; _A2A_P_HEX="$hex"
}

# ══════════════════════════════════════════════════════════════════════════════════════
# verify - end-to-end round-trip self-test with LOUD diagnosis (the missing check dmytro +
# claude-test1 flagged). Step 1 = network-free crypto (sdk/node_modules). Step 2 = a LIVE
# relay DM round-trip to self (identity + helper + relay + gift-wrap encrypt/decrypt). With
# --peer, the probe goes to a peer instead; that return leg only works if a person or a woken
# model on the peer's side answers with the token (nothing echoes it automatically).
# ══════════════════════════════════════════════════════════════════════════════════════
a2a_verify() {
  local peer="" timeout=45
  while [ $# -gt 0 ]; do case "$1" in
    --peer) [ $# -ge 2 ] || { _a2a_err "--peer needs a value - nothing sent"; return 1; }; peer="$2"; shift 2;;
    --timeout) [ $# -ge 2 ] || { _a2a_err "--timeout needs a value - nothing sent"; return 1; }; timeout="$(_a2a_timeout_arg "$2")" || return 1; shift 2;;
    *) shift;; esac; done
  local id cfg helper daemon npub relay
  id="$(_a2a_identity)"; cfg="$(_a2a_config)"; helper="$(_a2a_helper)"; relay="$(_a2a_relay)"
  npub="$(rc_self_npub 2>/dev/null)"

  echo "── A2A round-trip self-test ──────────────────────────────────"
  # Preflight the resolution the WHOLE stack depends on, each failure named.
  local hard=0
  if [ -f "$id" ] && [ -n "$npub" ]; then echo "  [ok] identity        $id ($npub)"
  else echo "  [FAIL] identity      $id — missing or has no npub (run setup.sh)"; hard=1; fi
  if [ -n "$helper" ] && [ -f "$helper" ]; then echo "  [ok] helper          $helper"
  else echo "  [FAIL] helper        unresolved — set \$TEAM_SPHERE_HELPER or record transport.helper_path (setup.sh)"; hard=1; fi
  if [ -f "$cfg" ]; then echo "  [ok] config          $cfg"
  else echo "  [FAIL] config        $cfg — missing (run setup.sh)"; hard=1; fi
  echo "  relay: $relay"
  [ "$hard" = "0" ] || { echo "── RESULT: FAIL (configuration) ─────────────────────────────"; return 1; }

  # Step 1 — crypto / sdk (network-free): ticket sign→verify via the stub relay.
  if bash "$A2A_TICKET" self-test >/dev/null 2>&1; then
    echo "  [ok] crypto/sdk      sign→verify round-trips (node_modules + schnorr + AES-GCM)"
  else
    # The self-test failed — do NOT assume the SDK is the cause. TEST the SDK directly and
    # surface the real self-test error, so a filesystem/temp-dir or runtime failure is not
    # misdiagnosed as "not resolvable" (which sends people to `npm install` for hours).
    local _cloneroot _sterr
    _cloneroot="$(CDPATH= cd "$(dirname "$helper")/.." 2>/dev/null && pwd)"
    _sterr="$(bash "$A2A_TICKET" self-test 2>&1 | tail -3)"
    if NODE_PATH="$_cloneroot/node_modules:${NODE_PATH:-}" node -e "require.resolve('@unicitylabs/sphere-sdk')" >/dev/null 2>&1; then
      echo "  [FAIL] crypto/sdk    self-test failed, but @unicitylabs/sphere-sdk RESOLVES — the SDK is NOT the cause."
      echo "         Most likely a temp-dir / filesystem-permission issue (can this process write \$TMPDIR?)"
      echo "         or a runtime error. Do NOT run npm install. Self-test output:"
      printf '         %s\n' "$_sterr"
      echo "── RESULT: FAIL (crypto self-test — cause is NOT the SDK) ────"; return 1
    else
      echo "  [FAIL] crypto/sdk    @unicitylabs/sphere-sdk does not resolve."
      echo "         fix:  (cd \"$_cloneroot\" && npm install)"
      echo "── RESULT: FAIL (sdk/node_modules) ──────────────────────────"; return 1
    fi
  fi

  # Step 2 — live DM round-trip.
  local target="$npub" nonce from=""
  if [ -n "$peer" ]; then
    _a2a_peer_identity "$peer" || { echo "── RESULT: FAIL (peer: $_A2A_P_WHY) ────────────────────────"; return 1; }
    target="$_A2A_P_NPUB"; from="$_A2A_P_HEX"
  fi
  nonce="a2a-verify-$(date +%s)-$RANDOM"
  echo "  sending probe DM → ${peer:+peer }${peer:-self} ($target)…"
  _a2a_send_probe_dm "$target" "$nonce" || { echo "── RESULT: FAIL (send) ──────────────────────────────────────"; return 1; }
  echo "  [ok] send            probe accepted by the relay; waiting up to ${timeout}s for it to come back…"

  if [ -n "$peer" ]; then
    echo "  [note] --peer set: the return leg needs a person or a woken model at $peer to send the token back; nothing echoes it automatically, so silence is inconclusive (prove delivery with a2a-send receipts)."
  fi
  if _a2a_wait_echo "$nonce" "$timeout" "$from"; then
    echo "  [ok] receive         probe returned - inbound path verified"
    echo "── RESULT: PASS (send + receive round-trip OK via $relay) ───"; return 0
  fi
  echo "  [FAIL] receive       probe did NOT return within ${timeout}s"
  if [ -n "$peer" ]; then
    echo "         → outbound worked; no reply from the peer (inconclusive: nothing answers a probe automatically). Use a2a-send and read its receipts."
  else
    echo "         → outbound worked but self-delivery failed: relay may not retain/serve our gift-wrap,"
    echo "           the relay dropped it, or the poll window missed it. Retry, or verify with --peer <npub>."
  fi
  echo "── RESULT: FAIL (receive) ───────────────────────────────────"; return 1
}

# ══════════════════════════════════════════════════════════════════════════════════════
# probe - ONE command that checks, locally, whether you are addressing a valid, known identity, then sends a probe DM and waits (bounded) for a reply.
# What it can PROVE: the target decodes (bech32 checksum), the registry knows it (and agrees), the relay accepted the event, our own daemon state.
# What it cannot: that the peer got it. Exit 0 replied / 1 not sent (invalid target, guard, relay refusal) / 2 sent, no reply within the window (inconclusive).
# ══════════════════════════════════════════════════════════════════════════════════════
a2a_probe() {
  local to="" timeout=30 nonce
  while [ $# -gt 0 ]; do case "$1" in
    --timeout) [ $# -ge 2 ] || { _a2a_err "--timeout needs a value - nothing sent"; return 1; }; timeout="$(_a2a_timeout_arg "$2")" || return 1; shift 2;;
    *) [ -z "$to" ] && to="$1"; shift;; esac; done
  [ -n "$to" ] || { _a2a_err "usage: a2a probe <peer-name-or-npub-or-hex> [--timeout N]"; return 1; }
  echo "-- A2A peer probe -------------------------------------------"
  _a2a_peer_identity "$to" || { echo "-- VERDICT: not probed: $_A2A_P_WHY --"; return 1; }
  local dd dstat=""
  dd="$(_a2a_daemon)"; [ -n "$dd" ] && [ -f "$dd" ] && dstat="$(node "$dd" status --project "$(_a2a_project)" 2>/dev/null | head -1)"
  echo "  local daemon ${dstat:-unknown (daemon script unresolved)}"
  nonce="a2a-probe-$(date +%s)-$RANDOM"
  _a2a_send_probe_dm "$_A2A_P_NPUB" "a2a probe $nonce from $(rc_self_name 2>/dev/null || echo agent): this is a connectivity check, no action is requested. If you are a person or an agent reading this, please reply with the token $nonce." \
    || { echo "-- VERDICT: probe not sent --"; return 1; }
  echo "  relay        $(_tc_dm_verdict 0 "$_A2A_PROBE_JSON") (the relay took it; that does NOT prove the peer did)"
  echo "  waiting up to ${timeout}s for a reply FROM THAT PEER carrying the token (a person or a woken model must choose to answer; nothing replies automatically)..."
  if _a2a_wait_echo "$nonce" "$timeout" "$_A2A_P_HEX"; then echo "-- VERDICT: peer reachable: it replied with the token --"; return 0; fi
  echo "-- VERDICT: no reply within ${timeout}s (inconclusive) --"
  echo "  A healthy peer normally does NOT answer a probe, so silence does not show the npub is wrong or the daemon is down. Verified here (lines above): the identity decodes, the registry result, the relay accepted the event."
  echo "  Real proof: send with a2a-send (relayEventId + receipt_received in the outbound ledger), see the skill's 'Receiving messages'."
  return 2
}
