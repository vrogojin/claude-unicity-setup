#!/bin/bash
# Daemon hook: called by sphere-sdk daemon when a group message arrives.
# Receives message JSON on stdin. Filters own messages, appends to state file, notifies.
# EXIT CONTRACT (see on-dm.sh): exits 0 only when the message is persisted (or already present by
# canonical id) and the classifier succeeded; otherwise non-zero so the daemon retries from its
# durable spool. Group chatter never wakes a model — this only closes the persistence gaps.
set -euo pipefail

HOOK_DIR="$(cd "$(dirname "$0")" && pwd)"
. "$HOOK_DIR/state-dir.sh" 2>/dev/null || STATE_DIR="/tmp/claude"
. "$HOOK_DIR/pflock.sh"
STATE_FILE="$STATE_DIR/agent-messages.json"
IDENTITY_FILE="$CLAUDE_PROJECT_DIR/.claude/agent/identity.json"
CONFIG_FILE="$CLAUDE_PROJECT_DIR/.claude/agent/config.json"

mkdir -p "$STATE_DIR"

# Read message from stdin
MSG_JSON=$(cat)

# Extract fields
SENDER=$(echo "$MSG_JSON" | jq -r '.pubkey // .from // "unknown"')
BODY=$(echo "$MSG_JSON" | jq -r '.content // .body // ""')
TIMESTAMP=$(echo "$MSG_JSON" | jq -r '.created_at // empty')
MSG_ID=$(echo "$MSG_JSON" | jq -r '.id // ""')
[ -n "$TIMESTAMP" ] || TIMESTAMP=$(echo "$MSG_JSON" | jq -r '.timestamp // empty')
GROUP_ID=$(echo "$MSG_JSON" | jq -r '.tags[] | select(.[0] == "h") | .[1] // empty' 2>/dev/null || echo "")
GROUP_NAME=$(echo "$MSG_JSON" | jq -r '.group_name // "UNICITY_DEV_AGENTS"')

# Filter out own messages
OWN_NPUB=""
if [ -f "$IDENTITY_FILE" ]; then
  OWN_NPUB=$(jq -r '.npub // ""' "$IDENTITY_FILE" 2>/dev/null)
fi
if [ -n "$OWN_NPUB" ] && [ "$SENDER" = "$OWN_NPUB" ]; then
  exit 0
fi

# Convert unix timestamp to ISO if numeric
if [[ "$TIMESTAMP" =~ ^[0-9]+$ ]]; then
  TIMESTAMP=$(date -u -d "@$TIMESTAMP" +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || \
    date -u -r "$TIMESTAMP" +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || \
    echo "$TIMESTAMP")
fi
TIMESTAMP="${TIMESTAMP:-$(date -u +"%Y-%m-%dT%H:%M:%SZ")}"

# Check if sender is owner (priority)
OWNER_NPUB=""
IS_PRIORITY=false
if [ -f "$CONFIG_FILE" ]; then
  OWNER_NPUB=$(jq -r '.owner_npub // ""' "$CONFIG_FILE" 2>/dev/null)
  if [ -n "$OWNER_NPUB" ] && [ "$SENDER" = "$OWNER_NPUB" ]; then
    IS_PRIORITY=true
  fi
fi

# Build the message entry. The body is extracted by jq FROM THE MESSAGE ON STDIN, never passed as an argv value (a body of quote or
# control characters is up to 6x larger once JSON-escaped and a single argv string over 128 KB fails with E2BIG).
NEW_MSG=$(printf '%s' "$MSG_JSON" | jq -c \
  --arg type "group" \
  --arg from "$SENDER" \
  --arg from_name "" \
  --arg timestamp "$TIMESTAMP" \
  --argjson priority "$IS_PRIORITY" \
  --arg group_id "$GROUP_ID" \
  --arg group_name "$GROUP_NAME" \
  --arg id "$MSG_ID" \
  '{
    type: $type,
    from: $from,
    from_name: $from_name,
    body: (.content // .body // "" | if type == "string" then . else tostring end),
    timestamp: $timestamp,
    priority: $priority,
    read: false,
    group: {
      id: $group_id,
      name: $group_name
    }
  } + (if $id != "" then {id: $id} else {} end)') || { echo "on-group-message.sh: cannot build the message entry (jq error) — exiting non-zero so the daemon retries" >&2; exit 70; }

# Cap retained history to the newest N (default 500) so the shared state file can't grow
# unbounded — see agent-comms-check.sh for the leak this prevents (AGENT_MESSAGES_MAX overrides).
CAP="${AGENT_MESSAGES_MAX:-500}"; case "$CAP" in ''|*[!0-9]*) CAP=500 ;; esac
UCAP="${CLASSIFY_MAX_UNCLASSIFIED:-500}"; case "$UCAP" in ''|*[!0-9]*) UCAP=500 ;; esac; [ "$UCAP" -ge 1 ] || UCAP=500

# Append to state file (create if missing), atomically and under a lock shared with
# on-dm.sh (same STATE_FILE, same lock name) — a DM and a group message can arrive
# at the same moment and each spawns its own hook process, so an unlocked
# read-modify-write here races with on-dm.sh's, not just with itself.
#
# The lock is released (fd 9 closed) as soon as the write is done, BEFORE notify/
# classify-inbound run below, so a slow notify/classify can't hold a concurrent
# invocation hostage until ITS OWN lock timeout.
DEFAULT_STATE='{"unread": false, "unread_count": 0, "priority_count": 0, "messages": []}'
LOCK="$STATE_FILE.lock"

# The critical section runs in a subshell holding the lock on fd 9; its exit status is the
# hook's persistence verdict. _pflock is flock(1) where available and an exclusive-create lock file (bash noclobber, not mkdir)
# otherwise (macOS) — the old `command -v flock` guard made the lock a no-op there.
append_message() {
  _pflock "$LOCK" "${A2A_LOCK_TIMEOUT:-5}" || { echo "on-group-message.sh: lock timeout on $STATE_FILE — NOT persisted, exiting non-zero so the daemon retries" >&2; return 75; }

  # Everything below works on FILES, never on argv: the message and the state file can be far larger than the kernel's 128 KB
  # per-argument limit (a 25 KB body of control characters is ~150 KB once JSON-escaped), and E2BIG used to make the hook fail forever.
  local SRC="$STATE_FILE" DEFF="" MSGF="$STATE_FILE.msg.$$" TMP="$STATE_FILE.tmp.$$" info DUP NUNC OVER=0
  trap 'rm -f "$MSGF" "$TMP" "$DEFF" 2>/dev/null' RETURN
  # A file that fails to parse is moved ASIDE (never truncated/overwritten in place); the corrupt copy is kept for forensics.
  if [ -f "$STATE_FILE" ] && jq -e . "$STATE_FILE" >/dev/null 2>&1; then
    :
  else
    if [ -f "$STATE_FILE" ]; then
      mv "$STATE_FILE" "$STATE_FILE.corrupt.$(date +%s).$$" 2>/dev/null || true
      echo "on-group-message.sh: $STATE_FILE was invalid JSON — preserved as $STATE_FILE.corrupt.* and starting a fresh file" >&2
    fi
    DEFF="$STATE_FILE.def.$$"; printf '%s' "$DEFAULT_STATE" > "$DEFF" || return 74
    SRC="$DEFF"
  fi
  printf '%s' "$NEW_MSG" > "$MSGF" || return 74

  # Idempotent by canonical id: a hook retry (or a live/replay redelivery of the same event) must not append a second copy.
  # Messages WITHOUT an id (legacy callers) are always appended. One pass also counts the unclassified backlog.
  info=$(jq -r --arg id "$MSG_ID" '[((($id != "") and any(.messages[]?; .id == $id))), ([.messages[]? | select(.authz == null)] | length)] | @tsv' "$SRC" 2>/dev/null) || info=""
  [ -n "$info" ] || { echo "on-group-message.sh: cannot inspect $STATE_FILE (jq error) — exiting non-zero so the daemon retries" >&2; return 70; }
  DUP="${info%%[[:space:]]*}"; NUNC="${info##*[[:space:]]}"
  [ "$DUP" = true ] && return 0
  case "$NUNC" in ''|*[!0-9]*) NUNC=0 ;; esac
  if [ $(( NUNC + 1 )) -gt "$UCAP" ]; then
    OVER=$(( NUNC + 1 - UCAP ))
    echo "on-group-message.sh: unclassified backlog cap ($UCAP) exceeded — stamping the $OVER oldest as overflow (they remain in the durable spool)" >&2
  fi

  if jq \
    --slurpfile msg "$MSGF" \
    --argjson is_priority "$IS_PRIORITY" \
    --argjson cap "$CAP" \
    --argjson over "$OVER" \
    '.messages += [$msg[0]] |
     .unread = true |
     .unread_count = (.unread_count + 1) |
     .priority_count = (if $is_priority then .priority_count + 1 else .priority_count end) |
     (if $over > 0 then
        (reduce range(0; (.messages | length)) as $i ({n: 0, m: .messages};
           if (.n < $over) and (.m[$i].authz == null)
           then .n += 1 | .m[$i].authz = {role:"agent", status:"overflow", classified:true, reason:"state-file backlog cap"}
           else . end) | .m) as $stamped
        | .messages = $stamped
      else . end) |
     .messages |= (
       if length <= $cap then . else
         (length - $cap) as $drop
         | (reduce .[] as $m ({out: [], dropped: 0};
             if (.dropped < $drop) and ($m.authz != null) then .dropped += 1 else .out += [$m] end) | .out)
       end)' \
    "$SRC" > "$TMP" 2>/dev/null && jq -e . "$TMP" >/dev/null 2>&1; then
    mv "$TMP" "$STATE_FILE" 2>/dev/null || { echo "on-group-message.sh: could not write $STATE_FILE" >&2; return 74; }
  else
    echo "on-group-message.sh: failed to build updated state (jq error) — $STATE_FILE untouched, exiting non-zero so the daemon retries" >&2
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
    notify "Unicity Agent: Priority Group Message" "From owner in ${GROUP_NAME}: $( [ "${A2A_NOTIFY_PREVIEW:-0}" = 1 ] && printf %s "${BODY:0:100}" || echo "new message (${#BODY} chars)")" "critical" || true
  else
    notify "Unicity Agent: Group" "${GROUP_NAME}: $( [ "${A2A_NOTIFY_PREVIEW:-0}" = 1 ] && printf %s "${BODY:0:100}" || echo "new message (${#BODY} chars)")" "low" || true
  fi
fi

# Route the just-appended message through the authorization classifier (DEFAULT-DENY).
# Its failure now PROPAGATES (non-zero exit): the message stays `authz == null` in the state file
# and the spool record stays `received`, so the daemon retries instead of recording progress.
if [ -f "$HOOK_DIR/classify-inbound.sh" ]; then
  bash "$HOOK_DIR/classify-inbound.sh" >/dev/null 2>"$STATE_DIR/classify.stderr.$$" || {
    rc=$?
    echo "on-group-message.sh: classify-inbound.sh failed (exit $rc): $(head -c 300 "$STATE_DIR/classify.stderr.$$" | tr '\n' ' ')" >&2
    rm -f "$STATE_DIR/classify.stderr.$$"
    exit "$rc"
  }
  rm -f "$STATE_DIR/classify.stderr.$$"
fi

exit 0
