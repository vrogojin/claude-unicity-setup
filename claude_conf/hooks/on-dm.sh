#!/bin/bash
# Daemon hook: called by sphere-sdk daemon when a DM arrives.
# Receives message JSON on stdin. Appends to state file, notifies, and runs the classifier.
#
# EXIT CONTRACT (changed): the daemon now awaits this hook and treats a non-zero exit as "not yet
# processed" — the durable spool record is kept and the hook is retried with backoff. So this hook
# exits 0 ONLY when the message is persisted in the state file (or was already there, matched by
# canonical id) AND the classifier succeeded. It used to exit 0 on a lock timeout and on a jq
# failure ("dropping this message"), and ignored classifier failure (`|| true`), so the daemon
# recorded progress while nothing had been persisted/classified. Notification stays best-effort.
set -euo pipefail

HOOK_DIR="$(CDPATH= cd "$(dirname "$0")" && pwd)"
A2A_EXEC_ARG=""; case "${1:-}" in --a2a-exec=*) [[ "$1" =~ ^--a2a-exec=[A-Za-z0-9._-]{8,128}$ ]] && A2A_EXEC_ARG="$1" ;; esac   # the daemon's execution tag, passed down as one validated word
. "$HOOK_DIR/state-dir.sh" 2>/dev/null || STATE_DIR="/tmp/claude"
. "$HOOK_DIR/jq-real.sh" 2>/dev/null || :
. "$HOOK_DIR/pflock.sh"
. "$HOOK_DIR/state-overflow.sh"
STATE_FILE="$STATE_DIR/agent-messages.json"
IDENTITY_FILE="$CLAUDE_PROJECT_DIR/.claude/agent/identity.json"
CONFIG_FILE="$CLAUDE_PROJECT_DIR/.claude/agent/config.json"

mkdir -p "$STATE_DIR"

# Read message from stdin
MSG_JSON=$(cat)

# Extract fields
SENDER=$(echo "$MSG_JSON" | jq -r '.pubkey // .from // "unknown"')
SENDER="${SENDER:0:256}"   # never an argv-sized value (a real pubkey is 64 hex characters; a longer one can match nothing)
BODY=$(echo "$MSG_JSON" | jq -r '.content // .body // ""')
TIMESTAMP=$(echo "$MSG_JSON" | jq -r '.created_at // empty')
# Canonical message id (relay event id, set by the daemon) + intended recipient + correlation id.
MSG_ID=$(echo "$MSG_JSON" | jq -r '.id // ""')
MSG_TO=$(echo "$MSG_JSON" | jq -r '.to // ""')
MSG_CORR=$(echo "$MSG_JSON" | jq -r '.correlation // ""')
# The daemon passes its own ISO timestamp for relay messages — honor it when created_at is absent.
[ -n "$TIMESTAMP" ] || TIMESTAMP=$(echo "$MSG_JSON" | jq -r '.timestamp // empty')

# A numeric timestamp is unix SECONDS: plain digits, 0..4102444800 (the shared a2a-time.mjs `unix_s` rule). Zero is valid; a negative, fractional, millisecond or
# out-of-range number is REJECTED explicitly (exit 65: the daemon retries from the spool, then marks the record failed). A non-numeric value is an ISO string and must match
# the strict `iso` shape; anything else is rejected too.
case "$TIMESTAMP" in
  ''|*[!0-9]*) ;;
  *) if [ "${#TIMESTAMP}" -gt 10 ] || { [ "${#TIMESTAMP}" -gt 1 ] && [ "${TIMESTAMP:0:1}" = 0 ]; } || [ "$((10#$TIMESTAMP))" -gt 4102444800 ]; then echo "$(basename "$0"): rejected: numeric timestamp out of range (unix seconds expected)" >&2; exit 65; fi
     TIMESTAMP=$(date -u -d "@$TIMESTAMP" +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || date -u -r "$TIMESTAMP" +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null) || { echo "$(basename "$0"): rejected: cannot convert numeric timestamp" >&2; exit 65; } ;;
esac
if [ -n "$TIMESTAMP" ] && ! [[ "$TIMESTAMP" =~ ^(19[7-9][0-9]|20[0-9][0-9]|2100)-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9](\.[0-9]{1,9})?(Z|[+-]([01][0-9]|2[0-3]):[0-5][0-9])$ ]]; then echo "$(basename "$0"): rejected: malformed timestamp" >&2; exit 65; fi
TIMESTAMP="${TIMESTAMP:-$(date -u +"%Y-%m-%dT%H:%M:%SZ")}"
MSG_ID="${MSG_ID:0:256}"; MSG_TO="${MSG_TO:0:256}"; MSG_CORR="${MSG_CORR:0:256}"; TIMESTAMP="${TIMESTAMP:0:64}"   # scalars passed as jq --arg: never argv-sized

# Resolve sender name from config
FROM_NAME=""
OWNER_NPUB=""
if [ -f "$CONFIG_FILE" ]; then
  OWNER_NPUB=$(jq -r '.owner_npub // ""' "$CONFIG_FILE" 2>/dev/null)
  if [ "$SENDER" = "$OWNER_NPUB" ]; then
    FROM_NAME=$(jq -r '.owner_nametag // ""' "$CONFIG_FILE" 2>/dev/null)
  fi
fi

# Determine priority (owner messages are priority).
# Honor a priority flag already computed upstream by our trusted poll helper
# (check-messages sets .priority by comparing hex pubkeys — the daemon delivers that
# shape). Raw Nostr events carry no .priority, so this can't be spoofed by a sender.
IS_PRIORITY=false
INCOMING_PRIORITY=$(echo "$MSG_JSON" | jq -r '.priority // empty' 2>/dev/null)
if [ "$INCOMING_PRIORITY" = "true" ]; then
  IS_PRIORITY=true
elif [ -n "$OWNER_NPUB" ] && [ "$SENDER" = "$OWNER_NPUB" ]; then
  IS_PRIORITY=true
fi

# Build the message entry. The body is extracted by jq FROM THE MESSAGE ON STDIN, never passed as an argv value (a body of control
# characters is 6x larger once JSON-escaped and a single argv string over 128 KB fails with E2BIG).
NEW_MSG=$(printf '%s' "$MSG_JSON" | jq -c \
  --arg type "dm" \
  --arg from "$SENDER" \
  --arg from_name "$FROM_NAME" \
  --arg timestamp "$TIMESTAMP" \
  --argjson priority "$IS_PRIORITY" \
  --arg id "$MSG_ID" --arg to "$MSG_TO" --arg corr "$MSG_CORR" \
  '{
    type: $type,
    from: $from,
    from_name: $from_name,
    body: (.content // .body // "" | if type == "string" then . else tostring end),
    timestamp: $timestamp,
    priority: $priority,
    read: false
  } + (if $id != "" then {id: $id} else {} end)
    + (if $to != "" then {to: $to} else {} end)
    + (if $corr != "" then {correlation: $corr} else {} end)') || { echo "on-dm.sh: cannot build the message entry (jq error) — exiting non-zero so the daemon retries" >&2; exit 70; }

# Cap retained history to the newest N (default 500) so the shared state file can't grow
# unbounded — see agent-comms-check.sh for the leak this prevents (AGENT_MESSAGES_MAX overrides).
CAP="${AGENT_MESSAGES_MAX:-500}"; case "$CAP" in ''|*[!0-9]*) CAP=500 ;; esac
UCAP="${CLASSIFY_MAX_UNCLASSIFIED:-500}"; case "$UCAP" in ''|*[!0-9]*) UCAP=500 ;; esac; [ "$UCAP" -ge 1 ] || UCAP=500

# Append to state file (create if missing), atomically and under a lock — several DMs
# can arrive close together and each spawns its own on-dm.sh, so an unlocked
# read-modify-write here is a real race: two processes can read the same CURRENT,
# and whichever writes last silently drops the other's message.
#
# The lock is released (fd 9 closed) as soon as the write is done, BEFORE notify/
# classify-inbound run below — those can be slow (a webhook, a subprocess), and
# holding the lock through them would make a concurrent on-dm.sh/on-group-message.sh
# invocation queue behind our own lock and risk hitting ITS OWN timeout, which is
# exactly the "messages arrive close together" case this fix exists for.
DEFAULT_STATE='{"unread": false, "unread_count": 0, "priority_count": 0, "messages": []}'
LOCK="$STATE_FILE.lock"

# The critical section runs in a subshell holding the lock on fd 9; its exit status is the
# hook's persistence verdict. _pflock is flock(1) where available and an exclusive-create lock file (bash noclobber, not mkdir)
# otherwise (macOS) — the old `command -v flock` guard made the lock a no-op there.
append_message() {
  _pflock "$LOCK" "${A2A_LOCK_TIMEOUT:-5}" || { echo "on-dm.sh: lock timeout on $STATE_FILE — NOT persisted, exiting non-zero so the daemon retries" >&2; return 75; }

  # Everything below works on FILES, never on argv: the message and the state file can be far larger than the kernel's 128 KB
  # per-argument limit (a 25 KB body of control characters is ~150 KB once JSON-escaped), and E2BIG used to make the hook fail forever.
  local SRC="$STATE_FILE" DEFF="" MSGF="$STATE_FILE.msg.$$" TMP="$STATE_FILE.tmp.$$" info DUP NUNC DOVF OVER=0 REGB
  trap 'rm -f "$MSGF" "$TMP" "$DEFF" 2>/dev/null' RETURN
  # A file that fails to parse is moved ASIDE (never truncated/overwritten in place); the corrupt copy is kept for forensics.
  if [ -f "$STATE_FILE" ] && jq -e . "$STATE_FILE" >/dev/null 2>&1; then
    :
  else
    if [ -f "$STATE_FILE" ]; then
      mv "$STATE_FILE" "$STATE_FILE.corrupt.$(date +%s).$$" 2>/dev/null || true
      echo "on-dm.sh: $STATE_FILE was invalid JSON — preserved as $STATE_FILE.corrupt.* and starting a fresh file" >&2
    fi
    DEFF="$STATE_FILE.def.$$"; printf '%s' "$DEFAULT_STATE" > "$DEFF" || return 74
    SRC="$DEFF"
  fi
  printf '%s' "$NEW_MSG" > "$MSGF" || return 74

  # Idempotent by canonical id: a hook retry (or a live/replay redelivery of the same event) must not append a second copy.
  # Messages WITHOUT an id (legacy callers) are always appended. One pass also counts the unclassified backlog and tells whether the
  # already-stored copy carries the `overflow` stamp.
  info=$(jq -r --arg id "$MSG_ID" '[((($id != "") and any(.messages[]?; .id == $id))), ([.messages[]? | select(.authz == null)] | length), ((($id != "") and any(.messages[]?; .id == $id and .authz.status == "overflow")))] | @tsv' "$SRC" 2>/dev/null) || info=""
  [ -n "$info" ] || { echo "on-dm.sh: cannot inspect $STATE_FILE (jq error) — exiting non-zero so the daemon retries" >&2; return 70; }
  IFS=$'\t' read -r DUP NUNC DOVF <<EOI
$info
EOI
  case "$NUNC" in ''|*[!0-9]*) NUNC=0 ;; esac
  REGB="$STATE_FILE.ovf.$$"; trap 'rm -f "$MSGF" "$TMP" "$DEFF" "$REGB.reg" "$REGB.verdict" "$TMP.stats" 2>/dev/null' RETURN
  if [ "$DUP" = true ]; then
    [ "$DOVF" = true ] || return 0
    # A re-delivery of a message that an earlier backlog overflow stamped terminal. It must not be "duplicate, done" forever: when the sender is
    # exempt now (priority / owner / authorized) or the backlog is below the cap, strip the stamp so the classifier evaluates it for real.
    ovf_prepare "$HOOK_DIR" "$CONFIG_FILE" "$REGB" || return $?
    jq -r --arg id "$MSG_ID" --slurpfile reg "$REGB.reg" --arg owner "$OVF_OWNER" --arg oname "$OVF_ONAME" --argjson nunc "$NUNC" --argjson ucap "$UCAP" \
      "$OVF_DEFS"' (first(.messages[]? | select(.id == $id)) // {}) as $m | if (($m | exempt($reg[0]; $owner; $oname)) or ($nunc + 1 <= $ucap)) then "yes" else "no" end' "$SRC" > "$REGB.verdict" 2>/dev/null || { echo "on-dm.sh: cannot evaluate the overflowed re-delivery (jq error) — exiting non-zero so the daemon retries" >&2; return 70; }
    [ "$(cat "$REGB.verdict")" = yes ] || return 0
    if jq --arg id "$MSG_ID" '.messages |= map(if (.id == $id) and (.authz.status == "overflow") then del(.authz) | .reeval = true else . end)' "$SRC" > "$TMP" 2>/dev/null && jq -e . "$TMP" >/dev/null 2>&1 \
       && mv "$TMP" "$STATE_FILE" 2>/dev/null; then
      echo "on-dm.sh: re-delivered message ${MSG_ID:0:12} was stamped overflow; re-evaluating it (exempt now or backlog below the cap)" >&2
      return 0
    fi
    echo "on-dm.sh: could not re-arm the overflowed message — exiting non-zero so the daemon retries" >&2; return 70
  fi
  if [ $(( NUNC + 1 )) -gt "$UCAP" ]; then
    OVER=$(( NUNC + 1 - UCAP ))
    ovf_prepare "$HOOK_DIR" "$CONFIG_FILE" "$REGB" || return $?
  else
    printf '{}' > "$REGB.reg" || return 74; OVF_REG_FILE="$REGB.reg"; OVF_OWNER=""; OVF_ONAME=""
  fi

  if jq -c \
    --slurpfile msg "$MSGF" \
    --slurpfile reg "$OVF_REG_FILE" --arg owner "$OVF_OWNER" --arg oname "$OVF_ONAME" \
    --argjson is_priority "$IS_PRIORITY" \
    --argjson cap "$CAP" \
    --argjson over "$OVER" \
    "$OVF_DEFS"'
    .messages += [$msg[0]] |
     .unread = true |
     .unread_count = (.unread_count + 1) |
     .priority_count = (if $is_priority then .priority_count + 1 else .priority_count end) |
     (if $over > 0 then apply_overflow($over; $reg[0]; $owner; $oname) else {messages: .messages, n: 0} end) as $r
     | .messages = $r.messages
     | (.messages | trim_state($cap)) as $t
     | .messages = $t.out
     | ({stamped: $r.n, evicted: $t.ovf} | stderr | empty), .' \
    "$SRC" > "$TMP" 2>"$TMP.stats" && jq -e . "$TMP" >/dev/null 2>&1; then
    if [ "$OVER" -gt 0 ]; then
      echo "on-dm.sh: unclassified backlog cap ($UCAP) exceeded — stamped overflow: $(jq -r '.stamped // 0' "$TMP.stats" 2>/dev/null || echo ?) oldest non-exempt message(s) (priority, owner and authorized-peer messages are exempt; each overflowed id is staged review/state_backlog_overflow in the ledger); evicted by retention: $(jq -r '.evicted // 0' "$TMP.stats" 2>/dev/null || echo ?)" >&2
    elif [ "$(jq -r '.evicted // 0' "$TMP.stats" 2>/dev/null || echo 0)" -gt 0 ] 2>/dev/null; then
      echo "on-dm.sh: retention evicted $(jq -r '.evicted' "$TMP.stats") overflow-stamped message(s)" >&2
    fi
    mv "$TMP" "$STATE_FILE" 2>/dev/null || { echo "on-dm.sh: could not write $STATE_FILE" >&2; return 74; }
  else
    echo "on-dm.sh: failed to build updated state (jq error) — $STATE_FILE untouched, exiting non-zero so the daemon retries" >&2
    return 70
  fi
  return 0
}

APPEND_RC=0
( append_message ) 9>"$LOCK" || APPEND_RC=$?
if [ "$APPEND_RC" -ne 0 ]; then exit "$APPEND_RC"; fi

# Notify
if [ -f "$HOOK_DIR/notify.sh" ]; then
  # shellcheck source=notify.sh
  source "$HOOK_DIR/notify.sh" 2>/dev/null || true

  if [ "$IS_PRIORITY" = "true" ]; then
    notify "Unicity Agent: Priority DM" "From owner: $( [ "${A2A_NOTIFY_PREVIEW:-0}" = 1 ] && printf %s "${BODY:0:100}" || echo "new DM (${#BODY} chars)")" "critical" || true
  else
    notify "Unicity Agent: DM" "From ${FROM_NAME:-${SENDER:0:12}}: $( [ "${A2A_NOTIFY_PREVIEW:-0}" = 1 ] && printf %s "${BODY:0:100}" || echo "new DM (${#BODY} chars)")" "normal" || true
  fi
fi

# Route the just-appended message through the authorization classifier (DEFAULT-DENY).
# Its failure now PROPAGATES (non-zero exit): the message stays `authz == null` in the state file
# and the spool record stays `received`, so the daemon retries instead of recording progress.
if [ -f "$HOOK_DIR/classify-inbound.sh" ]; then
  # --a2a-exec=<tag> (the daemon's execution identity) is handed down so every process of this run carries it on its command line.
  bash "$HOOK_DIR/classify-inbound.sh" ${A2A_EXEC_ARG:+"$A2A_EXEC_ARG"} >/dev/null 2>"$STATE_DIR/classify.stderr.$$" || {
    rc=$?
    echo "on-dm.sh: classify-inbound.sh failed (exit $rc): $(head -c 300 "$STATE_DIR/classify.stderr.$$" | tr '\n' ' ')" >&2
    rm -f "$STATE_DIR/classify.stderr.$$"
    exit "$rc"
  }
  # Timing lines (counts and ids only) go to the daemon's stderr; every other classifier diagnostic is dropped, as before.
  grep '^A2A_TIMING ' "$STATE_DIR/classify.stderr.$$" >&2 || :
  rm -f "$STATE_DIR/classify.stderr.$$"
fi

exit 0
