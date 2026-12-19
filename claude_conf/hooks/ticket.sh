#!/bin/bash
# ticket.sh — one-time invite tickets for single-command mutual onboarding.
#
# An issuer runs `ticket.sh issue …` and gets a copy-pasteable, signed, one-time,
# expiring ticket. A redeemer runs `ticket.sh redeem <ticket>` (or `setup.sh --ticket`)
# and ends up MUTUALLY authorized with the issuer — no npub-copying, no operator step on
# either side. Symmetric: "issuer" is just whoever ran `issue`.
#
# Two ticket formats:
#   v2 (default): `ut2_<43 alnum chars>` — 47 chars, paste-proof. The string is ONLY a
#     ~256-bit bearer secret; the issuer-signed kind-30777 authorization event (caps, exp,
#     bind, issuer pubkey — content encrypted under a secret-derived key) is PUBLISHED to
#     the relay addressed by `d` = SHA-256(secret). Redeem = hash → fetch by #d → verify
#     signature/commitment/expiry → the same mutual-auth flow as v1.
#   v1 (legacy, `issue --v1`): `unicity-ticket:v1.<b64url(signed event)>` — self-contained
#     (~1.1 KB). Still redeemable; issue it only for peers running pre-v2 framework code.
#
# The admin decision happens at ISSUE time (running `issue --caps …` IS the authorization
# act, exactly like `onboard-teammate.sh <npub>` today); redemption merely binds that
# already-made decision to the transport-authenticated sender of the redeem message. So a
# hook may auto-authorize here without violating the "ingest records, a skill decides"
# stance elsewhere.
#
# SECURITY posture (the #20/#21/#23 rule): every validation failure FAILS CLOSED and LOUD —
# nothing is authorized, a human-visible reason is emitted (ticket.deny / WARN / Stop-gate),
# and the driving event is left unseen where a retry is meaningful. Secrets are 256-bit and
# stored hash-only; consumption is atomic + flock-serialized (concurrent-redeem safe).
set -uo pipefail

TK_HOOK_DIR="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo .)"
# Sourcing these defines functions only (both have source-guards): coord_root, _rc_write,
# rc_envelope, rc_emit, rc_self_npub/name, _ar_npub_to_hex, _ar_validate_caps, AGENT_*,
# and the transport helper resolvers (_tc_sphere_helper / team_identity_path).
for _acf_pre in $(compgen -A function); do case "$_acf_pre" in _ar_*|registry_*|_pflock*) unset -f "$_acf_pre" 2>/dev/null;; esac; done; unset _acf_pre   # discard INHERITED registry/lock definitions before the real ones load (a failed load must leave them undefined, never attacker-supplied)
. "$TK_HOOK_DIR/agent-registry.sh" 2>/dev/null || true
unset BASH_ENV ENV 2>/dev/null; _acl_ticket=0
for _acf_ticket in $(compgen -A function); do case "$_acf_ticket" in _tc_*|team_*|_team_*|rc_*|_rc_*|coord_*|_tk_*) unset -f "$_acf_ticket" 2>/dev/null; if declare -F "$_acf_ticket" >/dev/null 2>&1; then _acl_ticket=1; fi;; esac; done
if [ "$_acl_ticket" = 0 ]; then . "$TK_HOOK_DIR/remote-coord.sh" 2>/dev/null || _acl_ticket=1; fi
for _acf_ticket in _tc_agent_dir team_identity_path _tc_sif_required_enabled _tc_sif_outbound_allows _tc_dm_verdict _tc_sphere_helper team_is_verb team_emit rc_is_verb rc_envelope rc_emit rc_resolve_target; do declare -F "$_acf_ticket" >/dev/null 2>&1 || _acl_ticket=1; done
case "$(declare -Fr 2>/dev/null)" in *"declare -fr _tc_"*|*"declare -fr team_"*|*"declare -fr _team_"*|*"declare -fr rc_"*|*"declare -fr _rc_"*|*"declare -fr coord_"*|*"declare -fr _tk_"*|*"declare -fr _ar_"*|*"declare -fr registry_"*|*"declare -fr _pflock"*) _acl_ticket=1;; esac
if [ "$_acl_ticket" != 0 ]; then for _acf_ticket in $(compgen -A function); do case "$_acf_ticket" in _tc_*|team_*|_team_*|rc_*|_rc_*|coord_*|_tk_*) unset -f "$_acf_ticket" 2>/dev/null;; esac; done; echo "ERROR(ticket): a2a-common.sh not loaded or incomplete (half-deployed or tampered hooks): re-run setup.sh - failing closed" >&2; unset _acl_ticket _acf_ticket; return 3 2>/dev/null || exit 3; fi; unset _acl_ticket _acf_ticket

TK_REGISTRY="$TK_HOOK_DIR/agent-registry.sh"
TK_SIF="$TK_HOOK_DIR/sif-guard.sh"
RC_REAP_DAYS="${RC_REAP_DAYS:-14}"
TK_RATE_HEX_HOUR="${TK_RATE_HEX_HOUR:-5}"     # max FAILED redeems / sender hex / hour
TK_RATE_DAY_GLOBAL="${TK_RATE_DAY_GLOBAL:-50}" # max FAILED redeems / day globally
TK_ATTEMPTS_MAX="${TK_ATTEMPTS_MAX:-500}"      # bounded attempt ledger
TK_SCOPE_MAX_BYTES="${TK_SCOPE_MAX_BYTES:-4096}" # cap on a --scope claim (compacted JSON)

_tk_now_epoch() { date +%s; }
_tk_now_iso()   { date -u +"%Y-%m-%dT%H:%M:%SZ"; }
_tk_tickets_file()     { printf '%s/tickets.json'          "$(coord_root)"; }
_tk_redemptions_file() { printf '%s/redemptions.json'      "$(coord_root)"; }
_tk_attempts_file()    { printf '%s/ticket-attempts.json'  "$(coord_root)"; }
# Portable sha256 hex of a string: GNU sha256sum, else shasum (stock macOS), else openssl, else node. All print the same lowercase hex.
_tk_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then printf '%s' "$1" | sha256sum | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then printf '%s' "$1" | shasum -a 256 | awk '{print $1}'
  elif command -v openssl >/dev/null 2>&1; then printf '%s' "$1" | openssl dgst -sha256 | awk '{print $NF}'
  else printf '%s' "$1" | node -e 'process.stdout.write(require("crypto").createHash("sha256").update(require("fs").readFileSync(0)).digest("hex")+"\n")'
  fi
}
# Portable base64url (padded, single line) encode/decode of stdin. GNU basenc when present (stock macOS has none), else node (always
# required by this project). Byte-identical output; decode stays strict (rejects non-base64url input) on both paths.
_tk_b64url_enc() {
  if command -v basenc >/dev/null 2>&1; then basenc --base64url -w0
  else node -e 'process.stdout.write(require("fs").readFileSync(0).toString("base64").replace(/\+/g,"-").replace(/\//g,"_"))'
  fi
}
_tk_b64url_dec() {
  # Both paths accept the same SAFE superset: whitespace/newlines are stripped BEFORE decoding (a wrapped or newline-terminated ticket),
  # then the text must be strict padded base64url (alphabet [A-Za-z0-9_-], '=' only as 0-2 trailing pad chars, length % 4 == 0). GNU basenc
  # alone would also accept concatenated padded chunks (YQ==YQ==); the shell check below rejects them on BOTH paths.
  local s; s="$(tr -d ' \t\r\n')"
  case "$s" in *[!A-Za-z0-9_=-]*) return 1;; esac
  local core="${s%%=*}"; local pad="${s#"$core"}"
  case "$pad" in ""|"="|"==") ;; *) return 1;; esac
  [ $(( ${#s} % 4 )) -eq 0 ] || return 1
  if command -v basenc >/dev/null 2>&1; then printf '%s' "$s" | basenc --decode --base64url 2>/dev/null
  else printf '%s' "$s" | node -e 'const s=require("fs").readFileSync(0).toString("latin1"); process.stdout.write(Buffer.from(s.replace(/-/g,"+").replace(/_/g,"/"),"base64"))' 2>/dev/null
  fi
}
_tk_warn()   { echo "WARN(ticket): $*" >&2; }
_tk_err()    { echo "ERROR(ticket): $*" >&2; }

# ── scope (optional, OPAQUE authorization detail carried by a ticket) ─────────────────
# A ticket may carry a `scope` object alongside `caps`. The framework never interprets it —
# it only guarantees INTEGRITY (the object rides inside the signed/encrypted payload, so it
# cannot be altered or stripped after issue) and SHAPE (a JSON object, size-capped). What the
# keys MEAN is entirely the consuming application's business; it is how a bearer credential
# carries a per-ticket ceiling (e.g. which entities a panel login may see) that `caps` — a
# closed, framework-owned enum — deliberately cannot express.
#
# Validation is deliberately structural-only and FAILS AT ISSUE (loud, nothing recorded)
# rather than persisting garbage a verifier would later have to guess at.
# Echoes the compacted JSON on stdout.
_tk_validate_scope() {  # <json>
  local raw="$1" compact
  compact="$(printf '%s' "$raw" | jq -c . 2>/dev/null)" \
    || { _tk_err "--scope is not valid JSON"; return 1; }
  [ "$(printf '%s' "$compact" | jq -r 'type' 2>/dev/null)" = "object" ] \
    || { _tk_err "--scope must be a JSON OBJECT (got $(printf '%s' "$compact" | jq -r 'type' 2>/dev/null))"; return 1; }
  # An empty object carries nothing; treat it as a typo rather than silently issuing a ticket
  # whose consumer would read it as "no scope at all".
  [ "$(printf '%s' "$compact" | jq -r 'length' 2>/dev/null)" -gt 0 ] 2>/dev/null \
    || { _tk_err "--scope is an EMPTY object — omit --scope instead"; return 1; }
  # Size cap: the v2 payload is encrypted and PUBLISHED to a relay, so an unbounded scope is
  # a self-inflicted relay rejection at issue time (or worse, at redeem time).
  # Count BYTES, not characters: the relay limit is on wire size, and multibyte UTF-8
  # would otherwise slip under a character count (wc -c is byte-exact in every locale).
  local n; n="$(printf '%s' "$compact" | LC_ALL=C wc -c | tr -d ' ')"
  [ "$n" -le "$TK_SCOPE_MAX_BYTES" ] \
    || { _tk_err "--scope is ${n}B, over the ${TK_SCOPE_MAX_BYTES}B cap (raise \$TK_SCOPE_MAX_BYTES if you really mean it)"; return 1; }
  printf '%s' "$compact"
}

# Resolve the transport helper + our identity the same robust way rc_emit does.
_tk_helper()   { local h=""; type _tc_sphere_helper >/dev/null 2>&1 && h="$(_tc_sphere_helper)"; printf '%s' "$h"; }
_tk_identity() { local i=""; type team_identity_path >/dev/null 2>&1 && i="$(team_identity_path)"; [ -n "$i" ] || i="$TK_HOOK_DIR/../agent/identity.json"; printf '%s' "$i"; }

# Run the sphere-helper with NODE_PATH pointed at the clone's node_modules (helper dir →
# ../node_modules), so the SDK loads even when invoked from outside the clone.
_tk_run_helper() {
  local helper; helper="$(_tk_helper)"
  [ -n "$helper" ] || { _tk_err "sphere-helper.mjs not resolvable (set \$TEAM_SPHERE_HELPER or re-run setup.sh)"; return 3; }
  local np; np="$(CDPATH= cd "$(dirname "$helper")/.." 2>/dev/null && pwd)/node_modules:${NODE_PATH:-}"
  NODE_PATH="$np" node "$helper" "$@"
}

# Like _tk_run_helper, but feeds $1 to the helper on STDIN (the rest are argv). Used for
# ticket-sign/ticket-verify, whose input (payload / signed event) embeds the ticket SECRET —
# it must NEVER land on argv where `ps` / /proc/<pid>/cmdline could leak it.
_tk_run_helper_stdin() {  # <stdin-data> <helper-args...>
  local data="$1"; shift
  local helper; helper="$(_tk_helper)"
  [ -n "$helper" ] || { _tk_err "sphere-helper.mjs not resolvable (set \$TEAM_SPHERE_HELPER or re-run setup.sh)"; return 3; }
  local np; np="$(CDPATH= cd "$(dirname "$helper")/.." 2>/dev/null && pwd)/node_modules:${NODE_PATH:-}"
  printf '%s' "$data" | NODE_PATH="$np" node "$helper" "$@"
}

# Convert a duration like 30m / 24h / 7d (or bare seconds) to epoch-seconds-from-now.
_tk_ttl_to_exp() {
  local ttl="${1:-15m}" now n u; now="$(_tk_now_epoch)"
  case "$ttl" in
    *s) n="${ttl%s}"; u=1;; *m) n="${ttl%m}"; u=60;; *h) n="${ttl%h}"; u=3600;; *d) n="${ttl%d}"; u=86400;;
    *[!0-9]*) _tk_err "bad --ttl '$ttl' (use 30s/30m/24h/7d)"; return 1;; *) n="$ttl"; u=1;;
  esac
  case "$n" in ''|*[!0-9]*) _tk_err "bad --ttl '$ttl'"; return 1;; esac
  printf '%s' "$(( now + n * u ))"
}

# epoch → ISO for the ledger; ISO compare done lexically (both are Z-UTC).
# epoch seconds -> ISO-8601 UTC. GNU `date -d @N`, then BSD/macOS `date -r N`, then pure bash arithmetic (civil-from-days): NEVER rely on python3
# (not guaranteed on macOS) — an empty result here made every ticket look expired ("expired" denies) on a Mac without Xcode tools.
_tk_epoch_to_iso() {
  local t="$1" s days rem z era doe yoe y doy mp d m
  case "$t" in ''|*[!0-9]*) return 1;; esac
  s="$(date -u -d "@$t" +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null)" && [ -n "$s" ] && { printf '%s\n' "$s"; return 0; }
  s="$(date -u -r "$t" +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null)" && [ -n "$s" ] && { printf '%s\n' "$s"; return 0; }
  days=$(( t / 86400 )); rem=$(( t % 86400 )); z=$(( days + 719468 )); era=$(( z / 146097 )); doe=$(( z - era * 146097 ))
  yoe=$(( (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365 )); y=$(( yoe + era * 400 )); doy=$(( doe - (365 * yoe + yoe / 4 - yoe / 100) ))
  mp=$(( (5 * doy + 2) / 153 )); d=$(( doy - (153 * mp + 2) / 5 + 1 )); if [ "$mp" -lt 10 ]; then m=$(( mp + 3 )); else m=$(( mp - 9 )); fi
  [ "$m" -le 2 ] && y=$(( y + 1 ))
  printf '%04d-%02d-%02dT%02d:%02d:%02dZ\n' "$y" "$m" "$d" $(( rem / 3600 )) $(( rem % 3600 / 60 )) $(( rem % 60 ))
}

# ── rate limit (issuer side; before any secret comparison) ───────────────────────────
# Returns 0 = under limit (proceed), 1 = over limit (silent drop, no deny/oracle).
_tk_rate_ok() {
  local hex="$1" now hourAgo dayAgo f
  now="$(_tk_now_epoch)"; hourAgo=$(( now - 3600 )); dayAgo=$(( now - 86400 ))
  f="$(_tk_attempts_file)"; [ -f "$f" ] || return 0
  local hexFails dayFails
  hexFails="$(jq --arg h "$hex" --argjson t "$hourAgo" '[.attempts[]? | select(.hex==$h and .ok==false and .at>=$t)] | length' "$f" 2>/dev/null || echo 0)"
  dayFails="$(jq --argjson t "$dayAgo" '[.attempts[]? | select(.ok==false and .at>=$t)] | length' "$f" 2>/dev/null || echo 0)"
  [ "${hexFails:-0}" -lt "$TK_RATE_HEX_HOUR" ] && [ "${dayFails:-0}" -lt "$TK_RATE_DAY_GLOBAL" ]
}
_tk_log_attempt() {  # <hex> <tid> <ok:true|false>
  local hex="$1" tid="$2" ok="$3"
  _rc_write "$(_tk_attempts_file)" '
    .attempts = (((.attempts // []) + [{hex:$hex, tid:$tid, ok:$ok, at:($now|tonumber)}]) | .[-($max|tonumber):])
  ' --arg hex "$hex" --arg tid "$tid" --argjson ok "$ok" --arg now "$(_tk_now_epoch)" --arg max "$TK_ATTEMPTS_MAX" >/dev/null 2>&1 || true
}

# ── emit a ticket verb to a hex/npub ─────────────────────────────────────────────────
_tk_emit() {  # <kind> <payload-json> <to-hex-or-npub>
  local kind="$1" payload="$2" to="$3" env
  env="$(rc_envelope "$kind" --payload "$payload" 2>/dev/null)" || { _tk_err "envelope build failed for $kind"; return 1; }
  rc_emit "$env" --to "$to"
}

# Deny a redeem: log the reason LOUDLY (visible locally, not only in the wire payload),
# record the failed attempt, and send a ticket.deny so the redeemer fails fast (#21 rule).
_tk_deny() {  # <hex> <tid> <reason>
  echo "TICKET DENY $2 <- ${1:0:12}…: $3"
  _tk_log_attempt "$1" "$2" false
  _tk_emit "ticket.deny" "$(jq -nc --arg t "$2" --arg r "$3" '{tid:$t,reason:$r}')" "$1"
}

# ════════════════════════════════════════════════════════════════════════════════════
# ISSUE
# ════════════════════════════════════════════════════════════════════════════════════
tk_issue() {
  # Least-privilege + short-lived defaults (dmytro #25 a/e): a bare `issue` grants only the
  # two non-destructive coordination caps and expires in minutes, not a full-capability
  # day-long ticket. Both stay overridable via --caps / --ttl.
  local caps="consult,claim-area"
  local grantBack="" ttl="15m" bind="" label="" relay="" fmt=2 scope="" scopeSet=0
  while [ $# -gt 0 ]; do case "$1" in
    --caps) caps="$2"; shift 2;; --grant-back) grantBack="$2"; shift 2;;
    --ttl) ttl="$2"; shift 2;; --bind) bind="$2"; shift 2;;
    --name|--label) label="$2"; shift 2;; --relay) relay="$2"; shift 2;;
    --scope) scope="$2"; scopeSet=1; shift 2;;
    --v1) fmt=1; shift;;
    *) shift;; esac; done
  [ -n "$grantBack" ] || grantBack="$caps"
  # Validate caps against the known set (space-joined; reuse the registry validator).
  local vcaps vgrant
  vcaps="$(_ar_validate_caps "$(printf '%s' "$caps" | tr ',' ' ')")" || { _tk_err "invalid --caps"; return 1; }
  vgrant="$(_ar_validate_caps "$(printf '%s' "$grantBack" | tr ',' ' ')")" || { _tk_err "invalid --grant-back"; return 1; }
  # Warn (do not block) if a destructive cap is included — execution still owner-gated.
  local c; for c in $vcaps; do _ar_is_destructive_cap "$c" 2>/dev/null && _tk_warn "cap '$c' is destructive — grant only permits ASKING; execution stays owner-confirmed"; done
  # Optional opaque scope: validated HERE so a malformed claim fails the issue loudly and
  # nothing is signed, published or recorded. `null` (jq's literal) = "no scope", which keeps
  # every downstream construction byte-identical to a scope-less ticket.
  # `--scope ""` is a MISTAKE, not a request for an unscoped ticket: silently ignoring it would
  # hand back a ticket far wider than the caller asked for, so it takes the validation path
  # (and fails) exactly like any other malformed value.
  local scopeJson="null"
  if [ "$scopeSet" = "1" ]; then scopeJson="$(_tk_validate_scope "$scope")" || return 1; fi

  local iss issName exp secret tid
  iss="$(rc_self_npub)"; [ -n "$iss" ] || { _tk_err "no self identity (run setup.sh)"; return 1; }
  issName="$(rc_self_name 2>/dev/null || echo agent)"
  exp="$(_tk_ttl_to_exp "$ttl")" || return 1
  # 43 uniform alphanumeric chars from /dev/urandom = 43·log2(62) ≈ 256 bits of entropy —
  # same strength as the old openssl-rand-32 secret, but paste-proof (no punctuation) and
  # short enough that `ut2_<secret>` is 47 chars. Rejection sampling via tr keeps it uniform.
  # LC_ALL=C is MANDATORY: BSD/macOS `tr` fails "Illegal byte sequence" on raw /dev/urandom
  # bytes under a UTF-8 locale, yielding an EMPTY secret → ticket2-sign dies "missing/short
  # secret" → issuing is silently broken on a Mac (redeeming still works). C locale = raw bytes.
  secret="$(LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 43)"
  [ "${#secret}" -eq 43 ] || { _tk_err "could not generate secret"; return 1; }
  tid="t$(_tk_sha256 "$secret" | cut -c1-12)"
  # bind (if given) must be a decodable npub → store as hex for unspoofable compare.
  local bindHex=""
  if [ -n "$bind" ]; then bindHex="$(_ar_npub_to_hex "$bind")" || { _tk_err "--bind must be a valid npub"; return 1; }; fi

  local capsJson grantJson relaysJson relayUrl
  capsJson="$(printf '%s\n' $vcaps | jq -R . | jq -sc .)"
  grantJson="$(printf '%s\n' $vgrant | jq -R . | jq -sc .)"
  relayUrl="${relay:-${RELAY_URL:-wss://nostr-relay.testnet.unicity.network}}"
  relaysJson="$(jq -nc --arg r "$relayUrl" '[$r]')"

  local event eventId=""
  if [ "$fmt" = "1" ]; then
    # ── v1 (legacy, self-contained): payload embeds the secret; nothing touches the relay.
    local payload
    # secret via the environment (env.TKSEC), never --arg: argv is world-readable.
    payload="$(TKSEC="$secret" jq -nc --argjson v 1 --arg tid "$tid" --arg iss "$iss" --arg issName "$issName" \
        --argjson relays "$relaysJson" --argjson caps "$capsJson" \
        --argjson grantBack "$grantJson" --argjson exp "$exp" --arg bind "$bindHex" --arg label "$label" \
        --argjson scope "$scopeJson" \
        '{v:$v, tid:$tid, iss:$iss, issName:$issName, relays:$relays, secret:env.TKSEC, caps:$caps, grantBack:$grantBack, exp:$exp, bind:$bind, label:$label}
         + (if $scope == null then {} else {scope:$scope} end)')"
    event="$(_tk_run_helper_stdin "$payload" ticket-sign --identity "$(_tk_identity)")" || { _tk_err "ticket-sign failed"; return 1; }
  else
    # ── v2 (default, short): the SECRET stays out of the payload — the helper derives the
    # d-tag/tid/sh commitment from it and encrypts the payload under a secret-derived key,
    # so the published event reveals only issuer pubkey + hash. Publish MUST confirm (relay
    # OK) BEFORE we record or print anything: a ticket whose event never landed is dead on
    # arrival at redeem time, and that failure belongs HERE, loud (fail-closed).
    local payload signIn pub
    payload="$(jq -nc --arg iss "$iss" --arg issName "$issName" --argjson relays "$relaysJson" \
        --argjson caps "$capsJson" --argjson grantBack "$grantJson" --argjson exp "$exp" \
        --arg bind "$bindHex" --arg label "$label" --argjson scope "$scopeJson" \
        '{iss:$iss, issName:$issName, relays:$relays, caps:$caps, grantBack:$grantBack, exp:$exp, bind:$bind, label:$label}
         + (if $scope == null then {} else {scope:$scope} end)')"
    # The secret rides into jq via the ENVIRONMENT (env.TKSEC), not --arg: argv is
    # world-readable through /proc/<pid>/cmdline for the process's lifetime, environ is not.
    signIn="$(TKSEC="$secret" jq -nc --argjson p "$payload" '{secret:env.TKSEC, payload:$p}')"
    event="$(_tk_run_helper_stdin "$signIn" ticket2-sign --identity "$(_tk_identity)")" || { _tk_err "ticket2-sign failed"; return 1; }
    pub="$(_tk_run_helper_stdin "$event" relay-publish --relay "$relayUrl")" \
      || { _tk_err "relay publish FAILED ($relayUrl) — ticket NOT issued (nothing recorded)"; return 1; }
    eventId="$(printf '%s' "$pub" | jq -r '.id // ""')"
  fi

  # Record HASH-ONLY (never the secret) in the pending ledger, under flock.
  # The `scope` key is appended ONLY for a scoped ticket, so a scope-less record keeps exactly
  # the shape (and key order) every existing reader of tickets.json already expects.
  _rc_write "$(_tk_tickets_file)" '
    .tickets = ((.tickets // []) + [({
      tid:$tid, v:($v|tonumber), secretHash:$sh, caps:$caps, grantBack:$grantBack, bind:$bind, label:$label,
      exp:$exp, status:"pending", createdAt:$now, redeemedBy:null, redeemedAt:"", grantSentAt:"",
      eventId:$eid, relay:$relay
    } + (if $scope == null then {} else {scope:$scope} end))])
  ' --arg tid "$tid" --arg v "$fmt" --arg sh "$(_tk_sha256 "$secret")" --argjson caps "$capsJson" --argjson grantBack "$grantJson" \
    --arg bind "$bindHex" --arg label "$label" --arg exp "$(_tk_epoch_to_iso "$exp")" --arg now "$(_tk_now_iso)" \
    --arg eid "$eventId" --arg relay "$relayUrl" --argjson scope "$scopeJson" \
    || { _tk_err "could not record ticket"; return 1; }

  if [ "$fmt" = "1" ]; then
    # Emit the self-contained v1 string. Keep base64url padding (basenc --decode needs it)
    # and -w0 for a single unwrapped line.
    local eventB64; eventB64="$(printf '%s' "$event" | jq -c . | _tk_b64url_enc)"
    printf 'unicity-ticket:v1.%s\n' "$eventB64"
  else
    printf 'ut2_%s\n' "$secret"
    [ "$relayUrl" = "${RELAY_URL:-wss://nostr-relay.testnet.unicity.network}" ] \
      || _tk_warn "published to NON-DEFAULT relay $relayUrl — redeemer must pass --relay $relayUrl" >&2
  fi
  _tk_warn "ticket $tid issued (v$fmt; caps: $(echo "$vcaps" | tr ' ' ','); ttl: $ttl$( [ -n "$bind" ] && echo "; bound")$( [ "$scopeJson" != "null" ] && echo "; scoped: $(printf '%s' "$scopeJson" | jq -rc 'keys|join(",")')"))." >&2
  _tk_warn "This string is a BEARER credential — send it over a private channel; 'ticket.sh revoke $tid' if it leaks." >&2
}

# Decode a ticket string → the signed event JSON on stdout (fail-closed).
_tk_decode() {  # <ticket-string>
  local t="$1"
  case "$t" in unicity-ticket:v1.*) ;; *) _tk_err "not a v1 unicity ticket"; return 1;; esac
  local b64="${t#unicity-ticket:v1.}"
  local ev; ev="$(printf '%s' "$b64" | _tk_b64url_dec)" || { _tk_err "ticket is not valid base64url"; return 1; }
  printf '%s' "$ev" | jq -e . >/dev/null 2>&1 || { _tk_err "ticket does not decode to JSON"; return 1; }
  printf '%s' "$ev"
}

# ════════════════════════════════════════════════════════════════════════════════════
# REDEEM  (redeemer side; the whole flow, works PRE-daemon via its own poll)
# ════════════════════════════════════════════════════════════════════════════════════
tk_redeem() {
  local ticket="" ticketFile="" yes=0 timeout=120 relayOpt=""
  while [ $# -gt 0 ]; do case "$1" in
    --yes) yes=1; shift;; --timeout) timeout="$2"; shift 2;;
    --ticket-file) ticketFile="$2"; shift 2;;
    --relay) relayOpt="$2"; shift 2;;
    -*) shift;; *) [ -z "$ticket" ] && ticket="$1"; shift;; esac; done
  # A ticket string embeds the SECRET. Prefer reading it from a file (kept 0600 by the
  # caller, e.g. setup.sh) so it never lands on this process's argv or any child's.
  if [ -n "$ticketFile" ]; then
    [ -f "$ticketFile" ] || { _tk_err "--ticket-file '$ticketFile' not found"; return 1; }
    ticket="$(cat "$ticketFile")"
  fi
  [ -n "$ticket" ] || { _tk_err "usage: redeem <ticket-string>|--ticket-file <path> [--yes] [--timeout N]"; return 1; }

  # Format dispatch → a verified issuer-signed payload + the bearer secret. Both paths are
  # fail-closed BEFORE any network send to the issuer; both end in the SAME mutual-auth flow.
  local payload="" secret="" pv=""
  case "$ticket" in
    ut2_*)
      # v2 short ticket: the string IS the secret. Hard-validate the shape first so a
      # paste-mangled ticket dies here with a human-readable reason, not a relay miss.
      printf '%s' "$ticket" | grep -Eq '^ut2_[A-Za-z0-9]{43}$' \
        || { _tk_err "malformed v2 ticket (want ut2_ + exactly 43 alphanumerics — paste mangled?)"; return 1; }
      secret="${ticket#ut2_}"
      # hash → fetch the issuer-signed kind-30777 event by #d → verify the full commitment
      # chain (sig, d==SHA-256(secret), decrypt, sh/tid, iss==event.pubkey) in the helper.
      local dhash relayUrl evs nEv vin vf2
      dhash="$(_tk_sha256 "$secret")"
      relayUrl="${relayOpt:-${RELAY_URL:-wss://nostr-relay.testnet.unicity.network}}"
      evs="$(_tk_run_helper relay-fetch --relay "$relayUrl" --dtag "$dhash")" \
        || { _tk_err "relay fetch FAILED ($relayUrl) — the helper could not run (node/sdk/argv problem, not the ticket)"; return 1; }
      nEv="$(printf '%s' "$evs" | jq '.events | length' 2>/dev/null || echo 0)"
      if [ "${nEv:-0}" -le 0 ]; then
        # DISTINGUISH the two failure modes that used to be conflated — they need OPPOSITE
        # reactions from the reader. reachable/eose come from the helper (older helpers omit
        # them ⇒ fall through to the generic message, preserving old behavior).
        local reachable eose
        reachable="$(printf '%s' "$evs" | jq -r '.reachable // empty' 2>/dev/null || echo)"
        eose="$(printf '%s' "$evs" | jq -r '.eose // empty' 2>/dev/null || echo)"
        if [ "$reachable" = "false" ]; then
          _tk_err "RELAY UNREACHABLE ($relayUrl) — could not connect. This is a NETWORK/relay problem, NOT a bad ticket: check your connectivity/DNS, or pass --relay <url> if the ticket was issued against a different relay. Do NOT ask the issuer for a new ticket yet."; return 1
        elif [ "$reachable" = "true" ] && [ "$eose" != "true" ]; then
          _tk_err "relay $relayUrl connected but did not return a complete result before timeout (transient/degraded relay). Retry; if it persists the relay is flaky. Not necessarily a bad ticket."; return 1
        else
          _tk_err "no ticket event on $relayUrl for this secret — the relay WAS reached and searched, so the ticket is genuinely wrong/expired/revoked, OR it was issued against a DIFFERENT relay (pass --relay). If you've confirmed the relay, ask the issuer for a fresh ticket."; return 1
        fi
      fi
      vin="$(printf '%s' "$evs" | TKSEC="$secret" jq -c '{secret:env.TKSEC, events:.events}')"  # secret via env, never argv
      vf2="$(_tk_run_helper_stdin "$vin" ticket2-verify)" \
        || { _tk_err "ticket event INVALID (${vf2:+reason: $(printf '%s' "$vf2" | jq -r '.reason // "?"' 2>/dev/null)}) — refusing to redeem"; return 1; }
      [ "$(printf '%s' "$vf2" | jq -r '.valid')" = "true" ] || { _tk_err "ticket invalid: $(printf '%s' "$vf2" | jq -r '.reason // "?"')"; return 1; }
      payload="$(printf '%s' "$vf2" | jq -c '.payload')"
      pv="$(jq -r '.v // ""' <<<"$payload")"
      [ "$pv" = "2" ] || { _tk_err "unsupported ticket version '${pv:-none}' on a ut2_ string"; return 1; }
      ;;
    unicity-ticket:v1.*)
      # v1 legacy self-contained ticket — verify sig ∧ pubkey==iss, secret from the payload.
      local event; event="$(_tk_decode "$ticket")" || return 1
      local vf; vf="$(_tk_run_helper_stdin "$event" ticket-verify)" || { _tk_err "ticket signature INVALID — refusing to redeem"; return 1; }
      [ "$(printf '%s' "$vf" | jq -r '.valid')" = "true" ] || { _tk_err "ticket invalid: $(printf '%s' "$vf" | jq -r '.reason // "?"')"; return 1; }
      payload="$(printf '%s' "$vf" | jq -c '.payload')"
      # Hard-fail an unknown ticket VERSION on the embedded payload (not just the string
      # prefix): a payload we don't fully understand must be refused, not half-honored.
      pv="$(jq -r '.v // ""' <<<"$payload")"
      [ "$pv" = "1" ] || { _tk_err "unsupported ticket version '${pv:-none}' inside a v1 wrapper"; return 1; }
      secret="$(jq -r '.secret' <<<"$payload")"
      ;;
    *) _tk_err "not a recognized ticket (expected ut2_… or unicity-ticket:v1.…)"; return 1;;
  esac
  [ -n "$secret" ] && [ -n "$payload" ] || { _tk_err "internal: empty secret/payload after verify"; return 1; }
  local tid iss issName expEpoch nowEpoch
  tid="$(jq -r '.tid' <<<"$payload")"; iss="$(jq -r '.iss' <<<"$payload")"
  issName="$(jq -r '.issName' <<<"$payload")"
  expEpoch="$(jq -r '.exp' <<<"$payload")"; nowEpoch="$(_tk_now_epoch)"
  [ "$expEpoch" -gt "$nowEpoch" ] 2>/dev/null || { _tk_err "ticket EXPIRED"; return 1; }
  local issHex; issHex="$(_ar_npub_to_hex "$iss")" || { _tk_err "ticket issuer npub undecodable"; return 1; }
  # Caps must be within the known set (fail-closed on an unknown cap).
  local caps grantBack
  caps="$(jq -r '.caps | join(" ")' <<<"$payload")"; grantBack="$(jq -r '.grantBack | join(" ")' <<<"$payload")"
  _ar_validate_caps "$caps" >/dev/null || { _tk_err "ticket names unknown caps"; return 1; }
  _ar_validate_caps "$grantBack" >/dev/null || { _tk_err "ticket names unknown grant-back caps"; return 1; }

  if [ "$yes" != "1" ]; then
    echo "──────────────────────────────────────────────" >&2
    echo " Redeem ticket $tid from $issName ($iss)" >&2
    echo "   they grant you:  $(echo "$caps"      | tr ' ' ',')" >&2
    echo "   you grant them:  $(echo "$grantBack" | tr ' ' ',')" >&2
    echo "   expires:         $(_tk_epoch_to_iso "$expEpoch")" >&2
    echo "──────────────────────────────────────────────" >&2
  fi

  # Cache the issuer as a peer (seed the registry so nametag/name resolves later).
  bash "$TK_REGISTRY" upsert-peer --npub "$iss" --name "$issName" >/dev/null 2>&1 || true
  # Record the local redemption (source of truth for grant-back caps — NOT the wire).
  local grantJson expIso
  grantJson="$(printf '%s\n' $grantBack | jq -R . | jq -sc .)"; expIso="$(_tk_epoch_to_iso "$expEpoch")"
  _rc_write "$(_tk_redemptions_file)" '
    .redemptions = (((.redemptions // []) | map(select(.tid != $tid))) + [{
      tid:$tid, issuerNpub:$iss, issuerHex:$hex, issuerName:$name, grantBack:$gb,
      exp:$exp, status:"sent", sentAt:$now, grantedAt:""
    }])
  ' --arg tid "$tid" --arg iss "$iss" --arg hex "$issHex" --arg name "$issName" --argjson gb "$grantJson" \
    --arg exp "$expIso" --arg now "$(_tk_now_iso)" || { _tk_err "could not record redemption"; return 1; }

  # Send the signed redeem DM.
  local redeemPayload; redeemPayload="$(TKSEC="$secret" jq -nc --arg tid "$tid" --arg npub "$(rc_self_npub)" --arg name "$(rc_self_name 2>/dev/null || echo agent)" '{tid:$tid, secret:env.TKSEC, npub:$npub, name:$name}')"
  _tk_emit "ticket.redeem" "$redeemPayload" "$issHex" || { _tk_err "could not send redeem (transport). Re-run after the daemon is up."; return 1; }
  echo "redeem sent to $issName — waiting for grant (up to ${timeout}s)…" >&2

  # Poll for the grant/deny (works pre-daemon: our own check-messages loop).
  local ident cfg deadline sinceTs
  ident="$(_tk_identity)"; cfg="$(dirname "$ident")/config.json"
  sinceTs="$(( nowEpoch - 5 ))"; deadline=$(( nowEpoch + timeout ))
  while [ "$(_tk_now_epoch)" -lt "$deadline" ]; do
    # Daemon path may have already handled it — short-circuit if redemption is terminal.
    local st; st="$(jq -r --arg t "$tid" '.redemptions[]? | select(.tid==$t) | .status' "$(_tk_redemptions_file)" 2>/dev/null)"
    [ "$st" = "granted" ] && { echo "MUTUAL AUTH OK with $issName ($iss)"; return 0; }
    [ "$st" = "denied" ]  && { _tk_err "redeem DENIED by issuer"; return 1; }
    local msgs; msgs="$(_tk_run_helper check-messages --identity "$ident" --config "$cfg" --since "$sinceTs" 2>/dev/null || echo '{"messages":[]}')"
    # Find a ticket.grant or ticket.deny from the issuer hex for our tid.
    local hit; hit="$(printf '%s' "$msgs" | jq -c --arg hex "$issHex" --arg tid "$tid" '
      [.messages[]? | . as $m | ((.body // "") | fromjson? ) as $b
       | select(($m.from // "")==$hex and (($b.kind // "")=="ticket.grant" or ($b.kind // "")=="ticket.deny") and (($b.payload.tid // "")==$tid))
       | {kind:$b.kind, reason:($b.payload.reason // "")}] | first // empty' 2>/dev/null)"
    if [ -n "$hit" ]; then
      local kind; kind="$(printf '%s' "$hit" | jq -r '.kind')"
      if [ "$kind" = "ticket.grant" ]; then
        _tk_finalize_grant "$tid" "$issHex" && { echo "MUTUAL AUTH OK with $issName ($iss)"; return 0; }
        return 1
      else
        local r; r="$(printf '%s' "$hit" | jq -r '.reason')"
        _rc_write "$(_tk_redemptions_file)" '.redemptions |= map(if .tid==$t then (.status="denied") else . end)' --arg t "$tid" >/dev/null 2>&1
        _tk_err "redeem DENIED: $r"; return 1
      fi
    fi
    sleep 5
  done
  _tk_err "no grant within ${timeout}s (issuer offline / relay drop). Redemption recorded; it will finalize via the daemon when the grant arrives."
  return 1
}

# Authorize the issuer using our LOCALLY-stored grant-back caps (never the wire).
_tk_finalize_grant() {  # <tid> <issuerHex>
  local tid="$1" issHex="$2" f grantBack issNpub
  f="$(_tk_redemptions_file)"
  grantBack="$(jq -r --arg t "$tid" --arg hex "$issHex" '.redemptions[]? | select(.tid==$t and .issuerHex==$hex) | .grantBack | join(" ")' "$f" 2>/dev/null)"
  [ -n "$grantBack" ] || { _tk_err "no matching sent redemption for grant (tid=$tid) — IGNORING"; return 1; }
  # Seed the issuer entry (keyed by hex) so authorize resolves even if redeem didn't pre-seed.
  issNpub="$(jq -r --arg t "$tid" '.redemptions[]? | select(.tid==$t) | .issuerNpub // ""' "$f" 2>/dev/null)"
  if [ -n "$issNpub" ]; then bash "$TK_REGISTRY" upsert-peer --pubkey "$issHex" --npub "$issNpub" >/dev/null 2>&1 || true
  else                       bash "$TK_REGISTRY" upsert-peer --pubkey "$issHex"                     >/dev/null 2>&1 || true; fi
  bash "$TK_REGISTRY" authorize "$issHex" "$grantBack" --note "ticket $tid (issuer)" >/dev/null 2>&1 || { _tk_err "authorize issuer failed"; return 1; }
  _rc_write "$f" '.redemptions |= map(if .tid==$t then (.status="granted" | .grantedAt=$now) else . end)' --arg t "$tid" --arg now "$(_tk_now_iso)" >/dev/null 2>&1
  return 0
}

# ════════════════════════════════════════════════════════════════════════════════════
# INGEST (issuer/redeemer daemon-path handlers; called by classify-inbound)
# Input = the queued MESSAGE wrapper {from(hex), body(envelope-json), id, …}.
# Identity is ALWAYS the transport .from hex — never a payload claim.
# ════════════════════════════════════════════════════════════════════════════════════
_tk_read_msg() {  # reads wrapper from $1 (json/file/-), sets globals MFROM,MBODY,MKIND,MPAY
  local raw="$1" m
  if [ "$raw" = "-" ]; then m="$(cat)"; elif [ -f "$raw" ]; then m="$(cat "$raw")"; else m="$raw"; fi
  MFROM="$(printf '%s' "$m" | jq -r '.from // ""')"
  MBODY="$(printf '%s' "$m" | jq -r '.body // ""')"
  MKIND="$(printf '%s' "$MBODY" | jq -r '.kind // ""' 2>/dev/null)"
  MPAY="$(printf '%s' "$MBODY" | jq -c '.payload // {}' 2>/dev/null)"
  [ -n "$MFROM" ] && printf '%s' "$MFROM" | grep -Eq '^[0-9a-f]{64}$'
}

tk_ingest_redeem() {  # issuer side
  _tk_read_msg "${1:--}" || { _tk_warn "ticket.redeem: no valid sender hex"; return 0; }
  local hex="$MFROM"
  local tid secret; tid="$(jq -r '.tid // ""' <<<"$MPAY")"; secret="$(jq -r '.secret // ""' <<<"$MPAY")"
  [ -n "$tid" ] && [ -n "$secret" ] || { _tk_warn "ticket.redeem malformed from ${hex:0:12}"; return 0; }
  # Rate limit BEFORE any secret comparison (silent drop past the limit — no oracle).
  _tk_rate_ok "$hex" || { _tk_warn "rate-limited redeem from ${hex:0:12}… (dropped)"; return 0; }

  local f rec; f="$(_tk_tickets_file)"
  rec="$(jq -c --arg t "$tid" '.tickets[]? | select(.tid==$t)' "$f" 2>/dev/null | head -1)"
  if [ -z "$rec" ]; then _tk_deny "$hex" "$tid" "unknown-ticket"; return 0; fi

  local status secretHash bind expIso redeemedHex
  status="$(jq -r '.status' <<<"$rec")"; secretHash="$(jq -r '.secretHash' <<<"$rec")"
  bind="$(jq -r '.bind // ""' <<<"$rec")"; expIso="$(jq -r '.exp' <<<"$rec")"
  redeemedHex="$(jq -r '.redeemedBy.hex // ""' <<<"$rec")"

  # Idempotent re-redeem: same hex, already redeemed. Re-authorize BEFORE re-sending the
  # grant — the FIRST redeem may have burned the ticket "redeemed" yet failed to authorize
  # (write/lock error); resending a grant then would falsely report MUTUAL AUTH while our
  # registry never held the peer. authorize is idempotent, so this is a safe no-op when the
  # peer is already authorized, and a real repair when it isn't. Fail LOUD, don't re-grant.
  if [ "$status" = "redeemed" ] && [ "$redeemedHex" = "$hex" ]; then
    local rrCaps rrLabel; rrCaps="$(jq -r '.caps | join(" ")' <<<"$rec")"; rrLabel="$(jq -r '.label // ""' <<<"$rec")"
    bash "$TK_REGISTRY" upsert-peer --pubkey "$hex" >/dev/null 2>&1 || true
    if ! bash "$TK_REGISTRY" authorize "$hex" "$rrCaps" --note "ticket $tid: $rrLabel (re-redeem)" >/dev/null 2>&1; then
      _tk_err "re-redeem authorize FAILED tid=$tid ${hex:0:12}… — NOT re-granting (registry never held this peer)"; return 0
    fi
    _tk_send_grant "$tid" "$hex" "$rec"; return 0
  fi
  # Validate: secret hash, expiry, bind (against transport hex), status.
  if [ "$(_tk_sha256 "$secret")" != "$secretHash" ]; then _tk_deny "$hex" "$tid" "invalid"; return 0; fi
  local nowIso; nowIso="$(_tk_now_iso)"
  if [ "$expIso" \< "$nowIso" ]; then _tk_deny "$hex" "$tid" "expired"; return 0; fi
  if [ -n "$bind" ] && [ "$bind" != "$hex" ]; then _tk_deny "$hex" "$tid" "bind-mismatch"; return 0; fi
  if [ "$status" != "pending" ]; then _tk_deny "$hex" "$tid" "already-redeemed"; return 0; fi

  # ATOMIC consume: pending → redeemed, only for THIS tid; then re-read to confirm we won.
  local rname; rname="$(jq -r '.name // ""' <<<"$MPAY")"
  local rnpub; rnpub="$(jq -r '.npub // ""' <<<"$MPAY")"
  _rc_write "$f" '
    .tickets |= map(if .tid==$t and .status=="pending" and (.exp > $now)
      then (.status="redeemed" | .redeemedBy={hex:$hex,npub:$npub,name:$name} | .redeemedAt=$now)
      else . end)
  ' --arg t "$tid" --arg hex "$hex" --arg npub "$rnpub" --arg name "$rname" --arg now "$nowIso" \
    || { _tk_err "consume write failed (lock) tid=$tid — will retry"; return 1; }  # unseen → retried

  local winner; winner="$(jq -r --arg t "$tid" '.tickets[]? | select(.tid==$t) | .redeemedBy.hex // ""' "$f" 2>/dev/null)"
  if [ "$winner" != "$hex" ]; then _tk_deny "$hex" "$tid" "already-redeemed"; return 0; fi

  # Seed a registry entry keyed by the TRANSPORT hex so `authorize` (which resolves an
  # existing key or an npub) works for this not-yet-seen peer. The payload npub is a hint —
  # used only if it decodes to the transport hex; otherwise the hex alone is authoritative.
  local seedNpub=""
  if [ -n "$rnpub" ]; then
    local nh; nh="$(_ar_npub_to_hex "$rnpub" 2>/dev/null || true)"
    [ "$nh" = "$hex" ] && seedNpub="$rnpub"
  fi
  if [ -n "$seedNpub" ]; then bash "$TK_REGISTRY" upsert-peer --pubkey "$hex" --npub "$seedNpub" --name "$rname" >/dev/null 2>&1 || true
  else                        bash "$TK_REGISTRY" upsert-peer --pubkey "$hex" --name "$rname"                     >/dev/null 2>&1 || true; fi

  # We won: authorize the redeemer (fires #14 deferred-replay), then grant back.
  local caps label; caps="$(jq -r '.caps | join(" ")' <<<"$rec")"; label="$(jq -r '.label // ""' <<<"$rec")"
  if ! bash "$TK_REGISTRY" authorize "$hex" "$caps" --note "ticket $tid: $label" >/dev/null 2>&1; then
    _tk_err "authorize redeemer failed tid=$tid"; return 0
  fi
  _tk_log_attempt "$hex" "$tid" true
  _tk_send_grant "$tid" "$hex" "$(jq -c --arg t "$tid" '.tickets[]? | select(.tid==$t)' "$f" | head -1)"
  echo "TICKET REDEEMED: $tid by ${hex:0:12}… → authorized (caps: $(echo "$caps" | tr ' ' ','))"
}

_tk_send_grant() {  # <tid> <hex> <ticket-rec-json>
  local tid="$1" hex="$2" rec="$3"
  local caps grantBack issName
  caps="$(jq -c '.caps' <<<"$rec")"; grantBack="$(jq -c '.grantBack' <<<"$rec")"
  issName="$(rc_self_name 2>/dev/null || echo agent)"
  local gp; gp="$(jq -nc --arg t "$tid" --argjson caps "$caps" --argjson gb "$grantBack" --arg n "$issName" '{tid:$t,status:"granted",caps:$caps,grantBack:$gb,issuerName:$n}')"
  if _tk_emit "ticket.grant" "$gp" "$hex"; then
    _rc_write "$(_tk_tickets_file)" '.tickets |= map(if .tid==$t then (.grantSentAt=$now) else . end)' --arg t "$tid" --arg now "$(_tk_now_iso)" >/dev/null 2>&1
  else
    _tk_warn "grant send failed tid=$tid — peer's re-redeem will re-grant"
  fi
}

tk_ingest_grant() {  # redeemer side, daemon path (late grant)
  _tk_read_msg "${1:--}" || { _tk_warn "ticket.grant: no valid sender hex"; return 0; }
  local hex="$MFROM" tid; tid="$(jq -r '.tid // ""' <<<"$MPAY")"
  [ -n "$tid" ] || { _tk_warn "ticket.grant malformed"; return 0; }
  local match; match="$(jq -r --arg t "$tid" --arg h "$hex" '.redemptions[]? | select(.tid==$t and .issuerHex==$h and .status=="sent") | .tid' "$(_tk_redemptions_file)" 2>/dev/null)"
  [ -n "$match" ] || { _tk_warn "ticket.grant from ${hex:0:12}… has no matching pending redemption (tid=$tid) — IGNORING"; return 0; }
  _tk_finalize_grant "$tid" "$hex" && echo "TICKET GRANT applied: mutual auth with issuer ${hex:0:12}… (tid=$tid)"
}

tk_ingest_deny() {  # redeemer side
  _tk_read_msg "${1:--}" || return 0
  local hex="$MFROM" tid reason; tid="$(jq -r '.tid // ""' <<<"$MPAY")"; reason="$(jq -r '.reason // "invalid"' <<<"$MPAY")"
  local match; match="$(jq -r --arg t "$tid" --arg h "$hex" '.redemptions[]? | select(.tid==$t and .issuerHex==$h and .status=="sent") | .tid' "$(_tk_redemptions_file)" 2>/dev/null)"
  [ -n "$match" ] || { _tk_warn "ticket.deny with no matching redemption — ignoring"; return 0; }
  _rc_write "$(_tk_redemptions_file)" '.redemptions |= map(if .tid==$t then (.status="denied") else . end)' --arg t "$tid" >/dev/null 2>&1
  _tk_err "ticket $tid DENIED by issuer: $reason"
}

# ════════════════════════════════════════════════════════════════════════════════════
# list / revoke / reap / self-test
# ════════════════════════════════════════════════════════════════════════════════════
tk_list() {
  local filt="${1:-}"; local f; f="$(_tk_tickets_file)"; [ -f "$f" ] || { echo '[]'; return 0; }
  jq -c --arg s "$filt" '[.tickets[]? | select($s=="" or .status==$s) | {tid,status,caps,exp,label,redeemedBy:(.redeemedBy.hex // null)}]' "$f"
}
tk_revoke() {
  local tid="${1:-}"; [ -n "$tid" ] || { _tk_err "usage: revoke <tid>"; return 1; }
  local f; f="$(_tk_tickets_file)"
  jq -e --arg t "$tid" '.tickets[]? | select(.tid==$t and .status=="pending")' "$f" >/dev/null 2>&1 || { _tk_err "no pending ticket $tid"; return 1; }
  _rc_write "$f" '.tickets |= map(if .tid==$t and .status=="pending" then (.status="revoked") else . end)' --arg t "$tid" && echo "revoked $tid"
}
tk_reap() {
  local now; now="$(_tk_now_iso)"
  _rc_write "$(_tk_tickets_file)" '.tickets |= map(if .status=="pending" and .exp < $now then (.status="expired") else . end)' --arg now "$now" >/dev/null 2>&1 || true
  # Prune terminal records older than RC_REAP_DAYS.
  local cutoff; cutoff="$(_tk_epoch_to_iso "$(( $(_tk_now_epoch) - RC_REAP_DAYS*86400 ))")"
  _rc_write "$(_tk_tickets_file)" '.tickets |= map(select(.status=="pending" or .status=="redeemed" or (.createdAt // "9999") > $c))' --arg c "$cutoff" >/dev/null 2>&1 || true
  _rc_write "$(_tk_redemptions_file)" '.redemptions |= map(select(.status=="sent" or (.sentAt // "9999") > $c))' --arg c "$cutoff" >/dev/null 2>&1 || true
  echo "reaped (expired past-exp pending; pruned terminal older than ${RC_REAP_DAYS}d)"
}
tk_self_test() {
  # Use $TMPDIR (writable under the sandbox this installer enables) and FAIL LOUDLY if the
  # temp dir can't be created — a bare unchecked `mktemp -d` yields an empty path under a
  # sandbox that blocks the default /tmp, and the self-test then fails for a filesystem
  # reason that callers (a2a verify) misattribute to the SDK.
  local tmp
  tmp="$(mktemp -d "${TMPDIR:-/tmp}/tk.XXXXXX")" || {
    echo "self-test: cannot create a temp dir under ${TMPDIR:-/tmp} (is it writable? the sandbox may block it)" >&2
    return 1
  }
  local id="$tmp/id.json"
  _tk_run_helper create-identity > "$id" 2>/dev/null
  local iss; iss="$(jq -r .npub "$id")"
  local p; p="$(jq -nc --arg iss "$iss" '{v:1,tid:"tselftest0001",iss:$iss,issName:"self",relays:["wss://x"],secret:"x",caps:["consult"],grantBack:["consult"],exp:9999999999,bind:"",label:"self"}')"
  local ev; ev="$(_tk_run_helper_stdin "$p" ticket-sign --identity "$id")"
  local ok; ok="$(_tk_run_helper_stdin "$ev" ticket-verify | jq -r .valid)"
  # v2: sign → stub-publish → stub-fetch → verify, entirely inside the temp dir.
  local sec2 p2 ev2 evs2 ok2
  sec2="$(LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 43)"   # LC_ALL=C: BSD tr needs it (see gen above)
  p2="$(TKSEC="$sec2" jq -nc --arg iss "$iss" '{secret:env.TKSEC, payload:{iss:$iss,issName:"self",relays:["wss://x"],caps:["consult"],grantBack:["consult"],exp:9999999999,bind:"",label:"self2"}}')"
  ev2="$(_tk_run_helper_stdin "$p2" ticket2-sign --identity "$id")"
  TICKET_RELAY_STUB="$tmp/relay" _tk_run_helper_stdin "$ev2" relay-publish >/dev/null 2>&1
  evs2="$(TICKET_RELAY_STUB="$tmp/relay" _tk_run_helper relay-fetch --dtag "$(_tk_sha256 "$sec2")" 2>/dev/null)"
  ok2="$(_tk_run_helper_stdin "$(printf '%s' "$evs2" | TKSEC="$sec2" jq -c '{secret:env.TKSEC,events:.events}')" ticket2-verify 2>/dev/null | jq -r .valid)"
  rm -rf "$tmp"
  [ "$ok" = "true" ] && [ "$ok2" = "true" ] \
    && echo "self-test OK (v1 sign→verify + v2 sign→publish→fetch→verify round-trips)" \
    || { echo "self-test FAILED (v1=$ok v2=$ok2)"; return 1; }
}

# ════════════════════════════════════════════════════════════════════════════════════
# VERIFY  (read-only, NON-consuming — the Claude Deck login gate calls this; repeatable)
# ════════════════════════════════════════════════════════════════════════════════════
# Verifies a ut2_/v1 ticket's issuer signature + expiry + required cap WITHOUT redeeming it
# (no redeem DM, no ledger write, no grant — a login gate must be repeatable, unlike the
# single-use redeem). Mirrors redeem's exact crypto path (relay-fetch -> ticket2-verify for
# v2; decode -> ticket-verify for v1). Emits ONE compact JSON verdict as the LAST stdout line
# (all diagnostics go to STDERR so stdout carries only the verdict):
#   {"ok":true,"tid":..,"iss":..,"exp":<unix>,"caps":[..]}   on success
#   {"ok":false,"error":".."}                                on failure (also exit 1)
# A ticket with no embedded scope verifies fine — the caller (deckd) then treats it as the
# legacy full-view ceiling, which is the intended owner/admin case here.
tk_verify() {
  local ticket="" requireCap="" relayOpt="" fromStdin=0
  while [ $# -gt 0 ]; do case "$1" in
    --require-cap) requireCap="$2"; shift 2;;
    --relay)       relayOpt="$2"; shift 2;;
    -)             fromStdin=1; shift;;
    -*)            shift;;
    *)             [ -z "$ticket" ] && ticket="$1"; shift;;
  esac; done
  [ "$fromStdin" = "1" ] && ticket="$(cat)"
  ticket="$(printf '%s' "$ticket" | tr -d '[:space:]')"   # tolerate a trailing newline on stdin
  _tkv_fail() { printf '{"ok":false,"error":"%s"}\n' "$1"; }   # verdict to STDOUT; caller returns 1
  [ -n "$ticket" ] || { _tkv_fail "empty-ticket"; return 1; }

  local payload=""
  case "$ticket" in
    ut2_*)
      printf '%s' "$ticket" | grep -Eq '^ut2_[A-Za-z0-9]{43}$' || { _tkv_fail "malformed-v2-ticket"; return 1; }
      local secret dhash relayUrl evs nEv vin vf2
      secret="${ticket#ut2_}"
      dhash="$(_tk_sha256 "$secret")"
      relayUrl="${relayOpt:-${RELAY_URL:-wss://nostr-relay.testnet.unicity.network}}"
      evs="$(_tk_run_helper relay-fetch --relay "$relayUrl" --dtag "$dhash" 2>/dev/null)" \
        || { _tkv_fail "relay-fetch-failed"; return 1; }
      nEv="$(printf '%s' "$evs" | jq '.events | length' 2>/dev/null || echo 0)"
      [ "${nEv:-0}" -gt 0 ] || { _tkv_fail "no-ticket-event"; return 1; }
      vin="$(printf '%s' "$evs" | TKSEC="$secret" jq -c '{secret:env.TKSEC, events:.events}')"
      vf2="$(_tk_run_helper_stdin "$vin" ticket2-verify 2>/dev/null)" || { _tkv_fail "signature-invalid"; return 1; }
      [ "$(printf '%s' "$vf2" | jq -r '.valid')" = "true" ] || { _tkv_fail "signature-invalid"; return 1; }
      payload="$(printf '%s' "$vf2" | jq -c '.payload')"
      ;;
    unicity-ticket:v1.*)
      local event vf
      event="$(_tk_decode "$ticket" 2>/dev/null)" || { _tkv_fail "malformed-v1-ticket"; return 1; }
      vf="$(_tk_run_helper_stdin "$event" ticket-verify 2>/dev/null)" || { _tkv_fail "signature-invalid"; return 1; }
      [ "$(printf '%s' "$vf" | jq -r '.valid')" = "true" ] || { _tkv_fail "signature-invalid"; return 1; }
      payload="$(printf '%s' "$vf" | jq -c '.payload')"
      ;;
    *) _tkv_fail "unrecognized-ticket"; return 1;;
  esac
  [ -n "$payload" ] && [ "$payload" != "null" ] || { _tkv_fail "empty-payload"; return 1; }

  local tid iss expEpoch nowEpoch caps
  tid="$(jq -r '.tid // ""' <<<"$payload")"
  iss="$(jq -r '.iss // ""' <<<"$payload")"
  expEpoch="$(jq -r '.exp // 0' <<<"$payload")"
  nowEpoch="$(_tk_now_epoch)"
  [ "$expEpoch" -gt "$nowEpoch" ] 2>/dev/null || { _tkv_fail "expired"; return 1; }
  caps="$(jq -r '(.caps // []) | join(" ")' <<<"$payload")"
  _ar_validate_caps "$caps" >/dev/null 2>&1 || { _tkv_fail "unknown-caps"; return 1; }
  if [ -n "$requireCap" ]; then
    printf ' %s ' "$caps" | grep -q " $requireCap " || { _tkv_fail "missing-required-cap"; return 1; }
  fi
  # Issuer-side revocation ledger: a locally revoked/expired tid is refused even with a good sig.
  local tf st; tf="$(_tk_tickets_file)"
  if [ -f "$tf" ] && [ -n "$tid" ]; then
    st="$(jq -r --arg t "$tid" '[.tickets[]? | select(.tid==$t) | .status] | first // ""' "$tf" 2>/dev/null)"
    case "$st" in revoked|expired) _tkv_fail "revoked"; return 1;; esac
  fi
  # Optional signed scope (§ "scope" above): surfaced VERBATIM and only when the payload
  # actually carries an object. The framework does not interpret it — an unrecognized shape is
  # the consumer's problem to fail closed on, not ours to guess at. A non-object `scope` in the
  # payload is dropped rather than forwarded, so a verdict's `scope` is always an object.
  # A scope-less ticket omits the key entirely ⇒ the verdict is byte-identical to pre-scope
  # ticket.sh, which is what keeps every existing consumer working untouched.
  local scopeJson; scopeJson="$(jq -c 'if (.scope|type) == "object" then .scope else null end' <<<"$payload" 2>/dev/null || echo null)"
  jq -nc --arg tid "$tid" --arg iss "$iss" --argjson exp "$expEpoch" \
     --argjson caps "$(printf '%s\n' $caps | jq -R . | jq -sc .)" \
     --argjson scope "${scopeJson:-null}" \
     '{ok:true, tid:$tid, iss:$iss, exp:$exp, caps:$caps}
      + (if $scope == null then {} else {scope:$scope} end)'
}

# ── feature probe ────────────────────────────────────────────────────────────────────
# A consumer that depends on an optional ticket field needs to know whether the ticket.sh it
# is shelling out to actually understands that field — otherwise it cannot tell "this ticket
# has no scope" from "this ticket.sh predates scope and dropped it", and a permissive default
# would silently WIDEN a deliberately narrow ticket.
#
# This is the ONLY shape of probe that works, because it is the only one an OLD ticket.sh
# fails LOUDLY: an unknown subcommand hits the usage line and exits non-zero, so a consumer
# gets a hard, unambiguous "not supported". (A *flag* would not do: tk_verify's argument loop
# silently discards unrecognized `-*` options, so e.g. a `--require-scope` flag would be
# dropped by old code and fail OPEN — exactly the failure this probe exists to prevent.)
#
# `features` is append-only: entries are never removed or repurposed, so a consumer can test
# membership and nothing else.
tk_features() {
  jq -nc '{ticketSh:1, formats:["v1","v2"], features:["scope"]}'
}

# ── CLI dispatch (only when executed directly, not when sourced) ──────────────────────
_tk_cli() {
  local cmd="${1:-}"; shift || true
  case "$cmd" in
    issue)         tk_issue "$@";;
    redeem)        tk_redeem "$@";;
    verify)        tk_verify "$@";;
    list)          tk_list "$@";;
    revoke)        tk_revoke "$@";;
    reap)          tk_reap "$@";;
    ingest-redeem) tk_ingest_redeem "${1:--}";;
    ingest-grant)  tk_ingest_grant  "${1:--}";;
    ingest-deny)   tk_ingest_deny   "${1:--}";;
    features)      tk_features;;
    self-test)     tk_self_test;;
    decode)        _tk_decode "${1:-}";;
    *) echo "usage: ticket.sh {issue [--caps C] [--ttl T] [--bind npub] [--scope JSON] [--v1]|redeem [--relay url]|verify -|--require-cap C|list|revoke|reap|ingest-redeem|ingest-grant|ingest-deny|features|self-test} …" >&2; return 1;;
  esac
}
if [ "${BASH_SOURCE[0]:-$0}" = "${0}" ]; then
  _tk_cli "$@"
fi
