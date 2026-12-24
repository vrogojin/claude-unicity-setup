#!/bin/bash
# Async PostToolUse hook: fallback polling for agent messages.
# Fires after Bash tool calls. Never blocks (async hooks cannot block).
# Polls Nostr relays via sphere-helper.mjs if the daemon isn't running.
# Merges new messages into the shared state file.
#
# Cooldown: skips if last poll was <10 minutes ago.
# State file: /tmp/claude/agent-messages.json

INPUT=$(cat)

cd "$CLAUDE_PROJECT_DIR" 2>/dev/null || exit 0

IDENTITY_FILE="$CLAUDE_PROJECT_DIR/.claude/agent/identity.json"
CONFIG_FILE="$CLAUDE_PROJECT_DIR/.claude/agent/config.json"

# Skip if no identity configured
[ -f "$IDENTITY_FILE" ] || exit 0
[ -f "$CONFIG_FILE" ] || exit 0

. "$(CDPATH= cd "$(dirname "$0")" 2>/dev/null && pwd)/state-dir.sh" 2>/dev/null || STATE_DIR="/tmp/claude"
STATE_FILE="$STATE_DIR/agent-messages.json"
COOLDOWN_FILE="$STATE_DIR/agent-comms-last-poll"
# Timestamp of the last SUCCESSFUL poll (messages actually fetched), used as the lookback
# floor so a gap longer than the cooldown can't silently drop inbound messages.
LAST_OK_FILE="$STATE_DIR/agent-comms-last-ok"
HOOK_DIR="$(CDPATH= cd "$(dirname "$0")" && pwd)"

mkdir -p "$STATE_DIR"

# --- Cooldown: skip if last poll was <10 minutes ago ---
NOW=$(date +%s)
if [ -f "$COOLDOWN_FILE" ]; then
  LAST_POLL=$(cat "$COOLDOWN_FILE" 2>/dev/null || echo 0)
  ELAPSED=$(( NOW - LAST_POLL ))
  if [ "$ELAPSED" -lt 600 ]; then
    exit 0
  fi
fi

echo "$NOW" > "$COOLDOWN_FILE"

# --- Locate sphere-helper.mjs ---
# Prefer the path recorded at setup time (env, then config): the framework helper lives under
# the clone (it loads @unicitylabs/sphere-sdk from the clone's node_modules), NOT under the
# hooks copied into .claude/, so the relative candidates below miss on a fresh peer.
HELPER=""
if [ -n "${TEAM_SPHERE_HELPER:-}" ] && [ -f "${TEAM_SPHERE_HELPER}" ]; then
  HELPER="$TEAM_SPHERE_HELPER"
else
  HELPER_CFG="$(jq -r '.transport.helper_path // ""' "$CONFIG_FILE" 2>/dev/null || echo "")"
  if [ -n "$HELPER_CFG" ] && [ -f "$HELPER_CFG" ]; then
    HELPER="$HELPER_CFG"
  else
    for candidate in \
      "$CLAUDE_PROJECT_DIR/../lib/sphere-helper.mjs" \
      "$CLAUDE_PROJECT_DIR/lib/sphere-helper.mjs" \
      "$(dirname "$HOOK_DIR")/../lib/sphere-helper.mjs"; do
      if [ -f "$candidate" ]; then
        HELPER="$candidate"
        break
      fi
    done
  fi
fi

if [ -z "$HELPER" ]; then
  # No transport helper resolvable → inbound relay polling cannot run. On a fresh peer this
  # is a real misconfiguration (no recorded transport.helper_path), not a benign no-op, so
  # surface it (rate-limited by the cooldown already stamped above) instead of exiting silently.
  echo "WARN(agent-comms-check): sphere-helper.mjs unresolved — inbound relay polling DISABLED. Set \$TEAM_SPHERE_HELPER or record transport.helper_path (re-run setup.sh)." >&2
  exit 0
fi

# NODE_PATH → the clone's node_modules (helper dir → ../node_modules) so the helper loads
# @unicitylabs/sphere-sdk even when invoked from outside the clone (mirrors sphere-daemon.mjs).
HELPER_NODE_PATH="$(CDPATH= cd "$(dirname "$HELPER")/.." 2>/dev/null && pwd)/node_modules:${NODE_PATH:-}"

# --- Calculate since timestamp ---
# Look back to the LAST SUCCESSFUL poll, not a fixed NOW-600. The cooldown (600s) can be
# exceeded by an arbitrary gap between Bash tool calls; a fixed 10-min window can't cover its
# own gap, so anything that arrived in the interim would be dropped. Bound the lookback to a
# sane max (24h) so a very stale marker doesn't request an enormous window. Fall back to
# NOW-600 when there is no prior successful poll.
MAX_LOOKBACK=86400
SINCE=$(( NOW - 600 ))
if [ -f "$LAST_OK_FILE" ]; then
  LAST_OK=$(cat "$LAST_OK_FILE" 2>/dev/null || echo 0)
  case "$LAST_OK" in ''|*[!0-9]*) LAST_OK=0 ;; esac
  if [ "$LAST_OK" -gt 0 ]; then
    SINCE="$LAST_OK"
    [ $(( NOW - SINCE )) -gt "$MAX_LOOKBACK" ] && SINCE=$(( NOW - MAX_LOOKBACK ))
  fi
fi

# --- Poll for messages ---
# Capture the helper's REAL exit code (no inline `|| echo` fallback, which would mask a
# transport failure as exit 0 and let the fallback JSON below advance the last-OK floor).
POLL_RESULT=$(NODE_PATH="$HELPER_NODE_PATH" node "$HELPER" check-messages \
  --identity "$IDENTITY_FILE" \
  --config "$CONFIG_FILE" \
  --since "$SINCE" 2>/dev/null)
POLL_RC=$?
# Rejected input (bad time, undecryptable) goes through the SAME quarantine + cycle accounting as the daemon (lib/a2a-intake-account.mjs ingest);
# the floor below advances only on a clean, complete, durable poll (ingest exit 0).
ACCT="$(dirname "$HELPER")/a2a-intake-account.mjs"; ING_RC=0   # no accounting module next to the helper (older install): the helper exit code alone decides
[ "$POLL_RC" -ne 0 ] && ING_RC=5
[ "$POLL_RC" -ne 0 ] && [ -f "$ACCT" ] && node "$ACCT" fail --project "$CLAUDE_PROJECT_DIR" >/dev/null 2>&1   # a failed poll is `unavailable`, never an empty success; lastSuccess untouched
# a clean cycle is recorded (status + lastSuccess) only AFTER the messages are durably merged and classified: acct_commit below
FLOOR_OK=0
# acct_commit [fresh]: record the merged messages (valid = newly merged, duplicate = the rest); --partial when the poll was partial. Returns non-zero when the record failed.
acct_commit() {
  [ "$POLL_RC" -eq 0 ] && [ -f "$ACCT" ] || return 0
  [ "$ING_RC" -eq 0 ] || [ "$ING_RC" -eq 4 ] || return 0
  _f="${1:-${NEW_COUNT:-0}}"; _n="${NEW_COUNT:-0}"; _p=""; [ "$ING_RC" -eq 4 ] && _p="--partial"
  node "$ACCT" commit --project "$CLAUDE_PROJECT_DIR" --received "$_n" --valid "$_f" --duplicate "$(( _n - _f ))" $_p >/dev/null 2>&1
}
acct_fail() { [ -f "$ACCT" ] && node "$ACCT" fail --project "$CLAUDE_PROJECT_DIR" >/dev/null 2>&1; return 0; }
# finish_ok [fresh]: the cycle is persisted: account it, THEN (only if that worked and the poll was clean) advance the lookback floor
finish_ok() { acct_commit "$1" || return 1; [ "$FLOOR_OK" -eq 1 ] && { echo "$NOW" > "$LAST_OK_FILE" 2>/dev/null || true; }; return 0; }
if [ "$POLL_RC" -eq 0 ] && [ -f "$ACCT" ]; then
  FILTERED=$(printf '%s' "$POLL_RESULT" | NODE_PATH="$HELPER_NODE_PATH" node "$ACCT" ingest --project "$CLAUDE_PROJECT_DIR" 2>/dev/null); ING_RC=$?
  [ -n "$FILTERED" ] && POLL_RESULT="$FILTERED"
fi

if [ "$POLL_RC" -ne 0 ]; then
  # Helper failed (crash / relay unreachable / network down) — do NOT advance the last-OK
  # floor. Advancing it on an outage would silently shrink the next lookback window and drop
  # messages the relay retained during the gap. Leaving the floor intact lets the next
  # successful poll recover them. Fall through with an empty set (async hook stays exit 0).
  POLL_RESULT='{"messages":[]}'
elif [ "$ING_RC" -eq 0 ] && echo "$POLL_RESULT" | jq -e 'has("messages")' >/dev/null 2>&1; then
  # Genuine success (helper exited 0 AND returned a parseable, complete, clean answer): the floor advances ONLY at the end of this script, once the
  # messages are staged, merged, classified and the cycle is accounted (finish_ok). Nothing before that point moves it.
  FLOOR_OK=1
fi

NEW_COUNT=$(echo "$POLL_RESULT" | jq '.messages | length' 2>/dev/null || echo 0)

# Exit if no new messages
if [ "$NEW_COUNT" -eq 0 ] 2>/dev/null; then
  finish_ok 0 || exit 74
  exit 0
fi

# --- Merge into state file ---
# Cap the retained history so the shared state file cannot grow without bound (an
# append-only .messages array was a measured O(n) leak: MB-scale files + a per-message
# jq storm in classify-inbound.sh → 30s ingest timeouts). Keep the newest N (default 500;
# override AGENT_MESSAGES_MAX). Trimmed-off messages are already classified/acted-on.
CAP="${AGENT_MESSAGES_MAX:-500}"; case "$CAP" in ''|*[!0-9]*) CAP=500 ;; esac

# The read-merge-write takes the SAME lock the intake hooks, the classifier and a2a.sh take ($STATE_FILE.lock) and reads CURRENT fresh
# under it; an unlocked rewrite here could erase a message the daemon appended in between. On lock timeout nothing is written and the
# last-OK floor is rolled back so the next poll re-fetches this window.
. "$HOOK_DIR/pflock.sh" 2>/dev/null || true
. "$HOOK_DIR/state-overflow.sh" || { echo "agent-comms-check: state-overflow.sh missing" >&2; exit 70; }
# The poll result can be far larger than the kernel's 128 KB per-ARGUMENT limit (about 7 DMs of 20 KB): it travels through files
# (--slurpfile), never as an argv value. Dedup is by canonical id (as on-dm.sh); trimming evicts ONLY classified messages.
UCAP="${CLASSIFY_MAX_UNCLASSIFIED:-500}"; case "$UCAP" in ''|*[!0-9]*) UCAP=500 ;; esac; [ "$UCAP" -ge 1 ] || UCAP=500
MERGE_LOCK="$STATE_FILE.lock"
POLLF="$STATE_FILE.poll.$$"
printf '%s' "$POLL_RESULT" | jq -c '.messages' > "$POLLF" 2>/dev/null || { rm -f "$POLLF"; echo "agent-comms-check: cannot read the poll result" >&2; exit 70; }
(
  trap 'rm -f "$POLLF" "$STATE_FILE.tmp.$$" "$STATE_FILE.def.$$" "$STATE_FILE.ovf.$$.reg" "$STATE_FILE.tmp.$$.stats" 2>/dev/null' EXIT
  _pflock "$MERGE_LOCK" "${A2A_LOCK_TIMEOUT:-5}" 2>/dev/null || { echo "agent-comms-check: lock timeout on $STATE_FILE — poll NOT merged" >&2; exit 75; }
  SRC="$STATE_FILE"
  if [ -f "$STATE_FILE" ]; then
    jq -e . "$STATE_FILE" >/dev/null 2>&1 || { echo "agent-comms-check: $STATE_FILE is not valid JSON — poll NOT merged" >&2; exit 70; }
  else
    SRC="$STATE_FILE.def.$$"; printf '%s' '{"unread": false, "unread_count": 0, "priority_count": 0, "messages": []}' > "$SRC" || exit 74
  fi
  # Merge: append the messages whose id is not already present, update the counts, stamp the OLDEST unclassified NON-EXEMPT messages beyond the
  # backlog cap as overflow (priority, owner and authorized-peer messages are exempt: the polling path has no spool, so an overflowed message
  # is gone for good), then trim to the newest CAP evicting classified messages only. The exempt set comes from the registry file and the owner
  # identity through ONE jq pass.
  ovf_prepare "$HOOK_DIR" "$CONFIG_FILE" "$STATE_FILE.ovf.$$" || exit $?
  jq -c \
    --slurpfile new "$POLLF" --slurpfile reg "$OVF_REG_FILE" --arg owner "$OVF_OWNER" --arg oname "$OVF_ONAME" \
    --argjson cap "$CAP" --argjson ucap "$UCAP" \
    "$OVF_DEFS"'($new[0] // []) as $nm
     | (.messages | map(.id // "") | map(select(. != "")) | reduce .[] as $i ({}; .[$i] = true)) as $have
     | (reduce $nm[] as $m ({seen: $have, out: []};
          if (($m.id // "") != "") then
            (if .seen[$m.id] then . else .seen[$m.id] = true | .out += [$m] end)
          else .out += [$m] end) | .out) as $fresh
     | .messages += $fresh
     | .unread = ((.unread) or (($fresh | length) > 0))
     | .unread_count = (.unread_count + ($fresh | length))
     | .priority_count = (.priority_count + ($fresh | map(select(.priority == true)) | length))
     | ([.messages[] | select(.authz == null)] | length) as $nunc
     | (if $nunc > $ucap then ($nunc - $ucap) else 0 end) as $over
     | (if $over > 0 then apply_overflow($over; $reg[0]; $owner; $oname) else {messages: .messages, n: 0} end) as $r
     | .messages = $r.messages
     | (.messages | trim_state($cap)) as $t
     | .messages = $t.out
     | ({stamped: $r.n, evicted: $t.ovf, fresh: ($fresh | length)} | stderr | empty), .' "$SRC" > "$STATE_FILE.tmp.$$" 2>"$STATE_FILE.tmp.$$.stats" || exit 70
  OVS="$(jq -r '.stamped // 0' "$STATE_FILE.tmp.$$.stats" 2>/dev/null || echo 0)"; OVE="$(jq -r '.evicted // 0' "$STATE_FILE.tmp.$$.stats" 2>/dev/null || echo 0)"
  { [ "${OVS:-0}" -gt 0 ] || [ "${OVE:-0}" -gt 0 ]; } 2>/dev/null && echo "agent-comms-check: unclassified backlog cap ($UCAP): stamped $OVS oldest non-exempt message(s) overflow (NOT recoverable on the polling path); retention evicted $OVE overflow-stamped message(s). Priority, owner and authorized-peer messages are exempt." >&2
  mv "$STATE_FILE.tmp.$$" "$STATE_FILE" || exit 74
  jq -r '.fresh // 0' "$STATE_FILE.tmp.$$.stats" > "$STATE_FILE.fresh.$$" 2>/dev/null || true
) 9>"$MERGE_LOCK" || {
  MRC=$?
  acct_fail
  rm -f "$POLLF" 2>/dev/null
  # roll the lookback floor back so the un-merged window is polled again
  [ "$SINCE" -gt 0 ] 2>/dev/null && echo "$SINCE" > "$LAST_OK_FILE" 2>/dev/null
  exit "$MRC"
}
rm -f "$POLLF" 2>/dev/null
FRESH_N="$(cat "$STATE_FILE.fresh.$$" 2>/dev/null)"; rm -f "$STATE_FILE.fresh.$$" 2>/dev/null; case "$FRESH_N" in ''|*[!0-9]*) FRESH_N="$NEW_COUNT" ;; esac

# --- Route newly-merged messages through the authorization classifier (DEFAULT-DENY) ---
# Its failure propagates (non-zero) and the lookback floor is rolled back, so the next poll retries; a failed classify must never be
# reported as success. Unclassified messages stay `authz == null` and are picked up by the next classifier run either way.
if [ -f "$HOOK_DIR/classify-inbound.sh" ]; then
  bash "$HOOK_DIR/classify-inbound.sh" >/dev/null 2>"$STATE_DIR/classify.stderr.$$" || {
    CRC=$?
    acct_fail
    echo "agent-comms-check: classify-inbound.sh failed (exit $CRC): $(head -c 300 "$STATE_DIR/classify.stderr.$$" 2>/dev/null | tr '\n' ' ')" >&2
    rm -f "$STATE_DIR/classify.stderr.$$"
    [ "$SINCE" -gt 0 ] 2>/dev/null && echo "$SINCE" > "$LAST_OK_FILE" 2>/dev/null
    exit "$CRC"
  }
  rm -f "$STATE_DIR/classify.stderr.$$"
fi

finish_ok "$FRESH_N" || { echo "agent-comms-check: could not record the poll cycle" >&2; exit 74; }   # merged and classified: now (and only now) the cycle counts and the floor advances

# --- Notify ---
PRIORITY_NEW=$(echo "$POLL_RESULT" | jq '[.messages[] | select(.priority == true)] | length' 2>/dev/null || echo 0)

if [ -f "$HOOK_DIR/notify.sh" ]; then
  # shellcheck source=notify.sh
  source "$HOOK_DIR/notify.sh"

  if [ "$PRIORITY_NEW" -gt 0 ] 2>/dev/null; then
    notify "Unicity Agent: Priority Messages" "$PRIORITY_NEW priority + $NEW_COUNT total new message(s)" "critical"
  else
    notify "Unicity Agent: New Messages" "$NEW_COUNT new message(s) from dev group" "normal"
  fi
fi

exit 0
