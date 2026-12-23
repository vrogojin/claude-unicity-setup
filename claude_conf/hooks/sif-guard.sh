#!/bin/bash
# sif-guard.sh — thin, isolated content-guard (SIF / semantic firewall) step for
# agent-comms (A2A) message bodies. Mirrors how the concierge backend guards its agent
# I/O: POST the content to the SIF guard (POST /api/guard/check, or a configured SIF
# endpoint) and QUARANTINE (block) on a flag — at inbound (before dispatch) and at
# outbound egress (before send).
#
# Pluggable + degrade-safe by design (SIF may be HELD/keyless on dev):
#   • Disabled by default (opt-in) → inert pass-through. Flip on with sif.enabled.
#   • Strictness knob `sif.required` (a.k.a. SIF_REQUIRED): on a guard ERROR (endpoint
#     unreachable/misconfigured) fail-OPEN by default (dev), fail-CLOSED when required
#     (prod). A genuine content FLAG always quarantines regardless of strictness.
#
# Config precedence: ENV overrides > .claude/agent/config.json `.sif.*` > safe defaults.
#   sif.enabled  (SIF_ENABLED)          bool   — master switch (default false = inert)
#   sif.url      (SIF_GUARD_URL)         url    — e.g. https://concierge-dev.dyndns.org/api/guard/check
#   sif.token    (SIF_GUARD_TOKEN)       string — Bearer token if the endpoint needs one
#   sif.required (SIF_REQUIRED)          bool   — fail-closed on guard error (default false = fail-open)
#   sif.host_header (SIF_GUARD_HOST)     string — optional Host: header (vhost routing)
#   sif.timeout_ms (SIF_GUARD_TIMEOUT_MS) int   — request timeout (default 4000)
#
# Usage:  printf '%s' "<body>" | sif-guard.sh check --direction inbound|outbound \
#             [--principal <id>] [--source <s>]
# Exit:   0 = pass (allow)   ·   10 = quarantine (flagged, or fail-closed guard error)
# Stdout: JSON verdict {status, decision, reasons[], detail}
set -uo pipefail
# Everything this script creates (request body, config with the bearer token, response) is private to the owner.
umask 077

HOOK_DIR="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo .)"

CONFIG_FILE="${CLAUDE_PROJECT_DIR:-}"
if [ -n "$CONFIG_FILE" ] && { [ -e "$CONFIG_FILE/.claude/agent/config.json" ] || [ -L "$CONFIG_FILE/.claude/agent/config.json" ]; }; then
  CONFIG_FILE="$CONFIG_FILE/.claude/agent/config.json"
else
  CONFIG_FILE="$HOOK_DIR/../agent/config.json"
fi
# a config read that FAILS (unreadable/garbage file, jq error) is not "disabled / not required": CFG_FAIL makes the check fail closed (quarantine) below
CFG_FAIL=0
# The config is read ONCE into a snapshot that must be exactly one JSON object; every setting comes from that snapshot. An existing config that is a
# directory / dangling symlink / empty (truncated) / several documents / not an object is unreadable (the guard is UNAVAILABLE), never "disabled".
SIF_SNAP='{}'
if [ -e "$CONFIG_FILE" ] || [ -L "$CONFIG_FILE" ]; then
  if [ -f "$CONFIG_FILE" ]; then
    SIF_SNAP="$(cat "$CONFIG_FILE" 2>/dev/null)" || CFG_FAIL=1
    printf '%s' "$SIF_SNAP" | jq -s -e 'length == 1 and (.[0] | type) == "object"' >/dev/null 2>&1 || CFG_FAIL=1
  else CFG_FAIL=1; fi
fi
_cfg() { printf '%s' "$SIF_SNAP" | jq -r "$1 // empty" 2>/dev/null; }

SIF_ENABLED="${SIF_ENABLED:-$(_cfg '.sif.enabled')}" || CFG_FAIL=1
SIF_URL="${SIF_GUARD_URL:-$(_cfg '.sif.url')}" || CFG_FAIL=1
SIF_TOKEN="${SIF_GUARD_TOKEN:-$(_cfg '.sif.token')}" || CFG_FAIL=1
SIF_REQUIRED="${SIF_REQUIRED:-$(_cfg '.sif.required')}" || CFG_FAIL=1
SIF_HOST="${SIF_GUARD_HOST:-$(_cfg '.sif.host_header')}" || CFG_FAIL=1
SIF_TIMEOUT_MS="${SIF_GUARD_TIMEOUT_MS:-$(_cfg '.sif.timeout_ms')}" || CFG_FAIL=1
[ -n "$SIF_TIMEOUT_MS" ] || SIF_TIMEOUT_MS=4000

_verdict() { # status decision reasons(pipe-joined) detail
  jq -nc --arg s "$1" --arg d "$2" --arg r "${3:-}" --arg det "${4:-}" \
    '{status:$s, decision:$d, reasons:($r|split("|")|map(select(length>0))), detail:$det}'
}
_pass()       { _verdict "$1" "pass" "${2:-}" "${3:-}"; exit 0; }
_quarantine() { _verdict "$1" "quarantine" "${2:-}" "${3:-}"; exit 10; }

CMD="${1:-check}"; shift 2>/dev/null || true
DIRECTION="inbound"; PRINCIPAL=""; SOURCE="agent-comms"
while [ $# -gt 0 ]; do
  case "$1" in
    --direction) DIRECTION="${2:-}"; shift 2;;
    --principal) PRINCIPAL="${2:-}"; shift 2;;
    --source)    SOURCE="${2:-}"; shift 2;;
    *) shift;;
  esac
done

# `config` subcommand: report the effective knobs (for debugging / docs).
if [ "$CMD" = "config" ]; then
  [ "$CFG_FAIL" = "0" ] || { jq -nc '{error:"guard-config-unreadable", detail:"the guard configuration could not be read: check would report the guard unavailable"}'; exit 1; }
  jq -nc --arg e "$SIF_ENABLED" --arg u "$SIF_URL" --arg r "$SIF_REQUIRED" \
     --arg h "$SIF_HOST" --arg t "$SIF_TIMEOUT_MS" \
     '{enabled:($e=="true" or $e=="1" or $e=="yes"), url:$u,
       required:($r=="true" or $r=="1" or $r=="yes"), host_header:$h, timeout_ms:($t|tonumber? // 4000)}'
  exit 0
fi

BODY="$(cat)"
[ "$CFG_FAIL" = "0" ] || _quarantine "error-failclosed" "guard-config-unreadable" "the guard configuration could not be read (guard unavailable: retry)"

# Disabled → inert pass-through (default; dev-safe).
case "$SIF_ENABLED" in
  true|1|yes) ;;
  *) _pass "disabled" "" "SIF guard disabled (set sif.enabled=true / SIF_ENABLED=1 to activate)";;
esac

# Guard-error strictness resolver.
_failmode() {
  case "$SIF_REQUIRED" in
    true|1|yes) _quarantine "error-failclosed" "guard-unreachable" "$1";;
    *) echo "[sif-guard] WARN: content-guard unavailable — failing OPEN (set sif.required=true for fail-closed): $1" >&2
       _pass "error-failopen" "guard-unreachable" "$1";;
  esac
}

[ -n "$SIF_URL" ] || _failmode "no sif.url configured"
command -v curl >/dev/null 2>&1 || _failmode "curl not available"

# The request is built by jq from the body FILE (--rawfile) and sent with --data-binary @file: neither the body nor the request is ever an
# argv value. (jq escapes a DEL byte as a 6-character \u007f, so an 11 KB body of them is a 70 KB request, and a body twice in it exceeded
# the kernel's 128 KB per-argument limit: curl failed with E2BIG and the guard fell into its fail-open/fail-closed error path, letting a
# flagged message through.)
# ONE private directory (mktemp -d => mode 0700, created atomically by us) holds every file: request, curl config (bearer token),
# response. No predictable sibling paths, nothing inherits a lax umask, and the whole directory goes away on every exit path.
SIF_DIR=""; SIF_CPID=""
_sif_cleanup() {
  if [ -n "$SIF_CPID" ]; then kill "$SIF_CPID" 2>/dev/null; wait "$SIF_CPID" 2>/dev/null; fi
  [ -n "$SIF_DIR" ] && rm -rf "$SIF_DIR" 2>/dev/null
}
trap _sif_cleanup EXIT
# Stale sweep: a SIGKILLed run cannot clean up, so remove OLD private dirs it left (body + bearer config). Only real directories (not
# symlinks) named exactly sif-guard.XXXXXX, owned by us, older than 60 minutes, directly inside our TMPDIR; never recursing through a symlink.
_sif_sweep() {
  local root="${TMPDIR:-/tmp}" d
  [ -d "$root" ] || return 0
  find -H "$root" -maxdepth 1 -type d -name 'sif-guard.??????' -user "$(id -u)" -mmin +60 2>/dev/null | while IFS= read -r d; do
    [ -L "$d" ] && continue
    case "${d##*/}" in sif-guard.[A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9][A-Za-z0-9]) rm -rf "$d" 2>/dev/null;; esac
  done
}
_sif_sweep
trap 'exit 130' INT
trap 'exit 143' TERM
SIF_DIR="$(mktemp -d "${TMPDIR:-/tmp}/sif-guard.XXXXXX" 2>/dev/null)" || { SIF_DIR=""; _failmode "cannot create a private temp directory"; }
chmod 700 "$SIF_DIR" 2>/dev/null
SIF_TMP="$SIF_DIR/body"
printf '%s' "$BODY" > "$SIF_TMP" || _failmode "cannot write the request body"
jq -nc --rawfile c "$SIF_TMP" --arg src "$SOURCE" --arg dir "$DIRECTION" --arg p "${PRINCIPAL:0:256}" \
  '{content:$c, text:$c, source:$src, direction:$dir, principal:$p}' > "$SIF_DIR/req" 2>/dev/null || _failmode "cannot build the guard request"
TIMEOUT_S=$(( (SIF_TIMEOUT_MS + 999) / 1000 )); [ "$TIMEOUT_S" -ge 1 ] || TIMEOUT_S=1

# The bearer token goes in a curl CONFIG file (curl -K: works on every curl, unlike `-H @file` which needs >= 7.55 and is otherwise sent
# as literal header text), never on argv (ps / /proc cmdline).
_cfgq() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }
: > "$SIF_DIR/curl.cfg"
if [ -n "$SIF_TOKEN" ]; then
  case "$SIF_TOKEN" in *$'\n'*|*$'\r'*) _failmode "sif.token contains a newline";; esac
  printf 'header = "Authorization: Bearer %s"\n' "$(_cfgq "$SIF_TOKEN")" >> "$SIF_DIR/curl.cfg" || _failmode "cannot write the curl config"
fi
if [ -n "$SIF_HOST" ]; then
  case "$SIF_HOST" in *$'\n'*|*$'\r'*) _failmode "sif.host_header contains a newline";; esac
  printf 'header = "Host: %s"\n' "$(_cfgq "$SIF_HOST")" >> "$SIF_DIR/curl.cfg"
fi

# curl runs in the background + `wait` so a SIGTERM/SIGINT is handled at once (and the trap can kill it) instead of after curl returns.
curl -sS --max-time "$TIMEOUT_S" -X POST -K "$SIF_DIR/curl.cfg" -H "Content-Type: application/json" \
  --data-binary @"$SIF_DIR/req" -o "$SIF_DIR/resp" -w '%{http_code}' "$SIF_URL" > "$SIF_DIR/status" 2>/dev/null &
SIF_CPID=$!
wait "$SIF_CPID"; CRC=$?
SIF_CPID=""
[ "$CRC" -eq 0 ] || _failmode "curl failed contacting $SIF_URL"
HTTP="$(cat "$SIF_DIR/status" 2>/dev/null)"
case "$HTTP" in 2[0-9][0-9]) ;; *) _failmode "guard returned HTTP ${HTTP:-?}";; esac
[ -s "$SIF_DIR/resp" ] || _failmode "empty guard response"
# The body must be EXACTLY ONE JSON document (a stream like `{"flagged":true}\n{"flagged":false}` is rejected, never read as clean).
jq -e -s 'length==1 and (.[0]|type=="object")' "$SIF_DIR/resp" >/dev/null 2>&1 || _failmode "guard response is not exactly one JSON object"
# ONE jq program with explicit type handling: booleans for flagged/blocked/allowed/safe, strings for action/decision/verdict. Output is
# `flag` (a genuine flag), `clean` (a recognised clean verdict) or `bad` (no verdict field, a wrong type or an unrecognised value). Only `flag`
# quarantines unconditionally; `bad` and any jq error go through _failmode (required => quarantine, otherwise logged fail-open).
VERDICT_CLASS="$(jq -r -s '
  .[0] as $o
  | ["flagged","blocked","allowed","safe"] as $bk
  | ["action","decision","verdict"] as $sk
  | [$bk[] | . as $k | select($o|has($k))] as $bp
  | [$sk[] | . as $k | select($o|has($k))] as $sp
  | if (($bp|length)+($sp|length))==0 then "bad"
    elif ([$bp[] | . as $k | select(($o[$k]|type)!="boolean")] | length) > 0 then "bad"
    elif ([$sp[] | . as $k | select(($o[$k]|type)!="string")] | length) > 0 then "bad"
    elif (($o.flagged==true) or ($o.blocked==true) or ($o.allowed==false) or ($o.safe==false)
          or (($o.action   // "")|ascii_downcase|test("^(block|deny|quarantine)$"))
          or (($o.decision // "")|ascii_downcase|test("block|deny|quarantine"))
          or (($o.verdict  // "")|ascii_downcase|test("block|unsafe|malicious|deny"))) then "flag"
    elif ([$sp[] | . as $k | select(($o[$k]|gsub("^\\s+|\\s+$";"")|length)==0)] | length) > 0 then "bad"
    elif ([ (select($o|has("action"))   | $o.action   | ascii_downcase | select(test("^(allow|allowed|pass|passed|ok|clean|safe|none)$")|not)),
            (select($o|has("decision")) | $o.decision | ascii_downcase | select(test("^(allow|allowed|pass|passed|ok|clean|safe|approve|approved)$")|not)),
            (select($o|has("verdict"))  | $o.verdict  | ascii_downcase | select(test("^(allow|allowed|pass|passed|ok|clean|safe|benign)$")|not)) ] | length) > 0 then "bad"
    else "clean" end' "$SIF_DIR/resp" 2>/dev/null)" || VERDICT_CLASS="bad"
RESP="$(cat "$SIF_DIR/resp")"
case "$VERDICT_CLASS" in
  flag|clean) ;;
  *) _failmode "guard response has no recognised verdict (missing field, wrong type or unknown value)";;
esac
FLAGGED=false; [ "$VERDICT_CLASS" = flag ] && FLAGGED=true
REASONS="$(echo "$RESP" | jq -r '[(.reasons // .rules // .categories // .labels // [])[]? | tostring] | join("|")' 2>/dev/null || echo "")"

if [ "$FLAGGED" = "true" ]; then
  _quarantine "flagged" "$REASONS" "content-guard flagged the ${DIRECTION} message"
fi
_pass "clean" "$REASONS" "content-guard passed"
