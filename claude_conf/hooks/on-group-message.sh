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

# Build message entry
NEW_MSG=$(jq -n \
  --arg type "group" \
  --arg from "$SENDER" \
  --arg from_name "" \
  --arg body "$BODY" \
  --arg timestamp "$TIMESTAMP" \
  --argjson priority "$IS_PRIORITY" \
  --arg group_id "$GROUP_ID" \
  --arg group_name "$GROUP_NAME" \
  --arg id "$MSG_ID" \
  '{
    type: $type,
    from: $from,
    from_name: $from_name,
    body: $body,
    timestamp: $timestamp,
    priority: $priority,
    read: false,
    group: {
      id: $group_id,
      name: $group_name
    }
  } + (if $id != "" then {id: $id} else {} end)')

# Cap retained history to the newest N (default 500) so the shared state file can't grow
# unbounded — see agent-comms-check.sh for the leak this prevents (AGENT_MESSAGES_MAX overrides).
CAP="${AGENT_MESSAGES_MAX:-500}"; case "$CAP" in ''|*[!0-9]*) CAP=500 ;; esac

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

  # Read CURRENT fresh, now that we hold the lock. A file that fails to parse is moved ASIDE
  # (never truncated/overwritten in place): jq on invalid input yields empty stdout, and writing
  # that back used to blank the whole state file. The corrupt copy is kept for forensics.
  if [ -f "$STATE_FILE" ] && CURRENT=$(cat "$STATE_FILE") && jq -e . >/dev/null 2>&1 <<<"$CURRENT"; then
    :
  else
    if [ -f "$STATE_FILE" ]; then
      mv "$STATE_FILE" "$STATE_FILE.corrupt.$(date +%s).$$" 2>/dev/null || true
      echo "on-group-message.sh: $STATE_FILE was invalid JSON — preserved as $STATE_FILE.corrupt.* and starting a fresh file" >&2
    fi
    CURRENT="$DEFAULT_STATE"
  fi

  # Idempotent by canonical id: a hook retry (or a live/replay redelivery of the same event) must
  # not append a second copy. Messages WITHOUT an id (legacy callers) are always appended.
  if [ -n "$MSG_ID" ] && jq -e --arg id "$MSG_ID" 'any(.messages[]?; .id == $id)' >/dev/null 2>&1 <<<"$CURRENT"; then
    return 0
  fi

  # Cap retained history to the newest N, but evict ONLY already-classified messages, oldest
  # first. The old `.[-$cap:]` could drop a still-unclassified (never-acted-on) message during a
  # burst — silent loss. Unclassified messages are never evicted.
  UPDATED=$(jq \
    --argjson msg "$NEW_MSG" \
    --argjson is_priority "$IS_PRIORITY" \
    --argjson cap "$CAP" \
    '.messages += [$msg] |
     .unread = true |
     .unread_count = (.unread_count + 1) |
     .priority_count = (if $is_priority then .priority_count + 1 else .priority_count end) |
     .messages |= (
       if length <= $cap then . else
         (length - $cap) as $drop
         | (reduce .[] as $m ({out: [], dropped: 0};
             if (.dropped < $drop) and ($m.authz != null) then .dropped += 1 else .out += [$m] end) | .out)
       end)' \
    <<<"$CURRENT") || UPDATED=""

  # Only ever replace the file with something jq actually produced.
  if [ -n "$UPDATED" ] && jq -e . >/dev/null 2>&1 <<<"$UPDATED"; then
    TMP="$STATE_FILE.tmp.$$"
    echo "$UPDATED" > "$TMP" && mv "$TMP" "$STATE_FILE" || { rm -f "$TMP"; echo "on-group-message.sh: could not write $STATE_FILE" >&2; return 74; }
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
