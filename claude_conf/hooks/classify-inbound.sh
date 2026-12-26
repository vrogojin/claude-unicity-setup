#!/bin/bash
# classify-inbound.sh — the authorization router for inbound agent messages.
#
# Runs AFTER the daemon (on-dm.sh / on-group-message.sh) or the poll fallback
# (agent-comms-check.sh) has appended a message to the shared state file. It scans
# for any message that has not yet been classified (`.authz == null`) and, for each,
# decides — against the authorized-agents registry — what may happen with it:
#
#   owner       → left to the existing priority path (marked classified, untouched).
#   authorized  → stamped with the sender's granted capabilities AND enqueued as a
#                 WORK ITEM for the master session to dispatch to a capability-scoped
#                 subagent (a hook cannot itself spawn a Claude team agent).
#   pending/unknown → a pending registry entry is created (capturing the sender's
#                 intro text) and surfaced to the owner via agent-authz-pending.json,
#                 which the Stop gate (check-diagnostics.sh) blocks on. NOT acted upon.
#   denied      → marked and dropped. No surface, no work item, no action.
#
# DEFAULT-DENY: anything not explicitly `authorized` never produces a work item.
# INERT-safe: with an empty registry every agent message becomes a pending
# authorization request and nothing else happens until the owner decides.
#
# Idempotent: only messages with `.authz == null` are processed, and work items are
# keyed by a deterministic content hash, so repeated runs never double-process.
# EXIT CONTRACT (changed): exits non-zero if ANY message could not be durably classified (a work
# item / quarantine record / queue event / ledger stage failed to write). Such a message is left
# `.authz == null` — NOT stamped classified — so the next run retries it; the daemon-side hook
# propagates the failure and keeps the spool record. It used to swallow every write failure and
# stamp the message classified anyway, i.e. permanent silent loss.
#
# WAKE OWNERSHIP: when `.claude/agent/a2a-wake.json` has `enabled:true`, an authorized, SIF-clean,
# capability-sufficient plain DM is recorded in the durable ledger as `queued` for the headless
# A2A worker INSTEAD of a legacy work item — exactly ONE owner per inbox item, so an interactive
# session running /process-agent-requests and the headless worker can never both consume it.
set -uo pipefail
# Timing for the daemon's intake log (`A2A_TIMING` on stderr, counts/ids only): coarse seconds (bash 3.2 has no millisecond clock without a fork); the verdict
# time itself is the ledger event's own timestamp. An optional `--a2a-exec=<tag>` argument is ignored here: it only rides on this process's command line.
_CLS_T0=$SECONDS; _CLS_VERDICTS=""

HOOK_DIR="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo .)"
. "$HOOK_DIR/state-dir.sh" 2>/dev/null || STATE_DIR="/tmp/claude"
. "$HOOK_DIR/jq-real.sh" 2>/dev/null || :
# Source the registry helpers (its CLI is guarded, so sourcing only defines funcs).
for _acf_pre in $(compgen -A function); do case "$_acf_pre" in _ar_*|registry_*|_pflock*) unset -f "$_acf_pre" 2>/dev/null;; esac; done; unset _acf_pre   # discard INHERITED registry/lock definitions before the real ones load (a failed load must leave them undefined, never attacker-supplied)
. "$HOOK_DIR/agent-registry.sh" 2>/dev/null || true
REGISTRY="$HOOK_DIR/agent-registry.sh"
# Source the team-coordination engine (guarded CLI → sourcing only defines funcs). Provides
# team_is_verb / team_verb_cap / team_enqueue_event / team_exists for routing team A2A verbs.
unset BASH_ENV ENV 2>/dev/null; _acl_classify_inbound=0
for _acf_classify_inbound in $(compgen -A function); do case "$_acf_classify_inbound" in _tc_*|team_*|_team_*|rc_*|_rc_*|coord_*) unset -f "$_acf_classify_inbound" 2>/dev/null; if declare -F "$_acf_classify_inbound" >/dev/null 2>&1; then _acl_classify_inbound=1; fi;; esac; done
if [ "$_acl_classify_inbound" = 0 ]; then . "$HOOK_DIR/remote-coord.sh" 2>/dev/null || _acl_classify_inbound=1; fi
for _acf_classify_inbound in _tc_agent_dir team_identity_path _tc_sif_required_enabled _tc_sif_outbound_allows _tc_dm_verdict _tc_sphere_helper team_is_verb team_emit rc_is_verb rc_envelope rc_emit rc_resolve_target; do declare -F "$_acf_classify_inbound" >/dev/null 2>&1 || _acl_classify_inbound=1; done
case "$(declare -Fr 2>/dev/null)" in *"declare -fr _tc_"*|*"declare -fr team_"*|*"declare -fr _team_"*|*"declare -fr rc_"*|*"declare -fr _rc_"*|*"declare -fr coord_"*|*"declare -fr _ar_"*|*"declare -fr registry_"*|*"declare -fr _pflock"*) _acl_classify_inbound=1;; esac
if [ "$_acl_classify_inbound" != 0 ]; then for _acf_classify_inbound in $(compgen -A function); do case "$_acf_classify_inbound" in _tc_*|team_*|_team_*|rc_*|_rc_*|coord_*) unset -f "$_acf_classify_inbound" 2>/dev/null;; esac; done; echo "ERROR(classify-inbound): a2a-common.sh not loaded or incomplete (half-deployed or tampered hooks): re-run setup.sh - failing closed" >&2; unset _acl_classify_inbound _acf_classify_inbound; return 3 2>/dev/null || exit 3; fi; unset _acl_classify_inbound _acf_classify_inbound
# Source the remote-agent coordination engine (guarded CLI → sourcing only defines funcs).
# Provides rc_is_verb / rc_verb_cap / rc_enqueue_event for routing peer A2A verbs
# (peer.announce, consult.*, work.*, area.*, split.*, conflict.*) — autonomous remote
# agents coordinating with our coordinator.

STATE_FILE="$STATE_DIR/agent-messages.json"
PENDING_FILE="$STATE_DIR/agent-authz-pending.json"
WORKITEMS_DIR="$STATE_DIR/agent-workitems"
QUARANTINE_DIR="$STATE_DIR/agent-quarantine"
DEFERRED_DIR="$STATE_DIR/agent-deferred"
SIF_GUARD="$HOOK_DIR/sif-guard.sh"
LOCK="$STATE_FILE.lock"   # the SAME lock on-dm.sh / on-group-message.sh take to append: two writers with different locks lose messages (stamp rewrite drops a concurrent append)
mkdir -p "$WORKITEMS_DIR" "$QUARANTINE_DIR" 2>/dev/null || true

# Durable lifecycle ledger (lib/a2a-inbox.mjs). Located next to the transport helper, exactly as
# a2a.sh / team-coord.sh resolve it. Absent → ledger disabled and behavior is the legacy path.
A2A_INBOX_CLI=""
if type _tc_sphere_helper >/dev/null 2>&1; then
  _h="$(_tc_sphere_helper 2>/dev/null)"
  [ -n "$_h" ] && [ -f "$(dirname "$_h")/a2a-inbox.mjs" ] && A2A_INBOX_CLI="$(dirname "$_h")/a2a-inbox.mjs"
fi
A2A_WAKE_CFG="${CLAUDE_PROJECT_DIR:-$HOOK_DIR/../..}/.claude/agent/a2a-wake.json"
# wake_pmode: the allowlist verdict for $FROM from the ONE wake-config snapshot: none | member | nonmember | bad (not a list of exactly-64-lowercase-hex strings)
wake_pmode() { jq -r --arg f "$FROM" 'def hex64: type == "string" and length == 64 and (explode | all(.[]; (. >= 48 and . <= 57) or (. >= 97 and . <= 102))); if has("peers") | not then "none" elif (.peers | type) == "array" and (.peers | all(.[]; hex64)) then (if (.peers | length) == 0 then "none" elif (.peers | index($f)) != null then "member" else "nonmember" end) else "bad" end' 2>/dev/null <<<"$A2A_WAKE_SNAP"; }
# trigger_stamped: 0 iff the triggering message (A2A_TRIGGER_ID) carries an authz stamp in the state file. A run triggered by a message may exit 0 ONLY then.
trigger_stamped() { [ -f "$STATE_FILE" ] || return 1; jq_yn --arg id "$A2A_TRIGGER_ID" 'if any(.messages[]?; .id == $id and .authz != null and .authz.status != "classify_failed") then "yes" else "no" end' < "$STATE_FILE"; }
# jq_yn <jq args...>: JSON on stdin; the filter must print exactly "yes" or "no". rc 0 = yes, 1 = no, 2 = INDETERMINATE (jq failed, or printed anything else:
# an empty answer, an exit-1 failure without output ... can never read as "no"). Every routing yes/no read goes through this.
jq_yn() { local o; o="$(jq -r "$@" 2>/dev/null)" || return 2; case "$o" in yes) return 0 ;; no) return 1 ;; *) return 2 ;; esac; }
# A guard whose own configuration was unreadable reports reason guard-config-unreadable: UNAVAILABLE (retry), never a permanent quarantine.
sif_cfg_unavail() { printf '%s' "$1" | jq_yn '[.reasons[]? | select(. == "guard-config-unreadable" or . == "guard-unreachable")] | if length > 0 then "yes" else "no" end'; }
# sif_verdict: $SIF_OUT -> SIF_Q=1 (content flagged) or SIF_UNAVAIL=1 (guard crashed / printed nothing / garbage / reported an OUTAGE: transient retry, never a pass, never a quarantine)
sif_verdict() {
  SIF_Q=0; SIF_UNAVAIL=0; local d
  d="$(printf '%s' "$SIF_OUT" | jq -r 'if type == "object" and (.decision | type) == "string" then (if .decision == "quarantine" and ([.reasons[]? | select(. == "guard-config-unreadable" or . == "guard-unreachable")] | length) > 0 then "unavailable" else .decision end) else "bad" end' 2>/dev/null)" || { SIF_UNAVAIL=1; return 0; }
  case "$d" in pass) ;; quarantine) SIF_Q=1 ;; *) SIF_UNAVAIL=1 ;; esac
}
# The wake config is read ONCE into a single validated snapshot (non-empty, one JSON object); the enabled flag AND the allowlist are both derived from
# that snapshot, so they can never come from two different versions of the file. Any failure / empty / non-object = indeterminate (A2A_WAKE_ERR).
A2A_WAKE_ON=0; A2A_WAKE_ERR=0; A2A_WAKE_CLI_MISSING=0; A2A_WAKE_SNAP=""
if [ -f "$A2A_WAKE_CFG" ]; then
  A2A_WAKE_SNAP="$(cat "$A2A_WAKE_CFG" 2>/dev/null)" || A2A_WAKE_ERR=1
  [ -n "$A2A_WAKE_SNAP" ] || A2A_WAKE_ERR=1
  if [ "$A2A_WAKE_ERR" = "0" ]; then
    printf '%s' "$A2A_WAKE_SNAP" | jq_yn 'if type == "object" then (if .enabled == true then "yes" else "no" end) else "bad" end'; A2A_WAKE_RC=$?   # boolean true only, like the worker
    # wake enabled but the ledger CLI could not be located (a failed transport.helper_path read, a half-deployed clone) is indeterminate too
    case "$A2A_WAKE_RC" in 0) if [ -n "$A2A_INBOX_CLI" ]; then A2A_WAKE_ON=1; else A2A_WAKE_ERR=1; A2A_WAKE_CLI_MISSING=1; fi ;; 1) ;; *) A2A_WAKE_ERR=1 ;; esac
  fi
elif [ -e "$A2A_WAKE_CFG" ] || [ -L "$A2A_WAKE_CFG" ]; then
  A2A_WAKE_ERR=1   # a directory / dangling symlink at the config path is indeterminate, not "disabled"
fi

# ledger_stage <msgid> <stage> [verdict-json]
#   rc 0  = stamped, OR nothing to stamp (no id / no ledger / no spool record for this id — then
#           LEDGER_ABSENT=1 so the wake branch can fall back to the legacy path)
#   rc !0 = a real failure; the caller sets CLS_FAIL so the message is retried, never stamped.
LEDGER_ABSENT=0
ledger_stage() {
  local mid="$1" st="$2" verdict="${3:-}" rc
  LEDGER_ABSENT=0
  [ -n "$A2A_INBOX_CLI" ] || { LEDGER_ABSENT=1; return 0; }
  [[ "$mid" =~ ^[0-9a-f]{64}$ ]] || { LEDGER_ABSENT=1; return 0; }
  if [ -n "$verdict" ]; then
    node "$A2A_INBOX_CLI" stage "$mid" "$st" --project "${CLAUDE_PROJECT_DIR:-$HOOK_DIR/../..}" --verdict "$verdict" >/dev/null 2>&1; rc=$?
  else
    node "$A2A_INBOX_CLI" stage "$mid" "$st" --project "${CLAUDE_PROJECT_DIR:-$HOOK_DIR/../..}" >/dev/null 2>&1; rc=$?
  fi
  if [ "$rc" -eq 3 ]; then LEDGER_ABSENT=1; return 0; fi
  [ "$rc" -eq 0 ] && _CLS_VERDICTS="${_CLS_VERDICTS:+$_CLS_VERDICTS,}${mid:0:10}:$st"
  return "$rc"
}

# --- Resolve owner identity (to keep owner messages out of the agent pipeline) ---
CONFIG_FILE="${CLAUDE_PROJECT_DIR:-}"
if [ -n "$CONFIG_FILE" ] && [ -f "$CONFIG_FILE/.claude/agent/config.json" ]; then
  CONFIG_FILE="$CONFIG_FILE/.claude/agent/config.json"
else
  CONFIG_FILE="$HOOK_DIR/../agent/config.json"
fi
OWNER_NPUB=""; OWNER_NAMETAG=""
if [ -f "$CONFIG_FILE" ]; then
  OWNER_NPUB=$(jq -r '.owner_npub // ""' "$CONFIG_FILE" 2>/dev/null || echo "")
  OWNER_NAMETAG=$(jq -r '.owner_nametag // ""' "$CONFIG_FILE" 2>/dev/null || echo "")
fi

# --- Resolve OUR OWN transport pubkey (identity.json sits beside config.json) ---
# `a2a verify` with no --peer round-trips a probe DM to our OWN npub as a liveness self-test.
# That self-DM is not a peer and not an authorization request, so it must be dropped before
# the authz pipeline — otherwise every self-test raises a phantom unknown-agent gate.
SELF_HEX=""; SELF_FAIL=0
IDENTITY_FILE="$(dirname "$CONFIG_FILE")/identity.json"
if [ -f "$IDENTITY_FILE" ]; then
  SELF_HEX=$(jq -r '.public_key // ""' "$IDENTITY_FILE" 2>/dev/null) || SELF_FAIL=1   # an unreadable identity makes the consult wake indeterminate (below)
  # x-only (Nostr) pubkey = drop the 33-byte compressed-secp256k1 prefix (02/03) if present
  [ "${#SELF_HEX}" -eq 66 ] && SELF_HEX="${SELF_HEX:2}"
  [ -n "$SELF_HEX" ] || SELF_FAIL=1   # an existing identity file without a key (zero-byte / truncated) is unreadable, not "no self key"
elif [ -e "$IDENTITY_FILE" ] || [ -L "$IDENTITY_FILE" ]; then
  SELF_FAIL=1
fi

now_iso() { date -u +"%Y-%m-%dT%H:%M:%SZ"; }

# Rebuild the owner-facing pending-authorization surface from the registry (source
# of truth). Called at the end of every run so /authorize-agent + /deny-agent take
# effect immediately (the pending entry disappears from the Stop gate).
rebuild_pending_surface() {
  # The pending list (full registry entries, intros up to the registry's cap) can exceed 128 KB with a few hundred unknown senders; it
  # must NEVER be an argv value (E2BIG). It travels through files, each stored intro is capped at 2000 characters, and a failure to
  # publish the surface is a real error (non-zero return): swallowing it hid every new contact request from the Stop gate.
  local itmp tmp
  itmp="$PENDING_FILE.items.$$"; tmp="$PENDING_FILE.tmp.$$"
  if ! bash "$REGISTRY" list pending > "$itmp" 2>/dev/null; then
    rm -f "$itmp" "$tmp" 2>/dev/null; echo "classify-inbound: cannot list the pending registry entries — surface NOT updated" >&2; return 1
  fi
  [ -s "$itmp" ] || echo '[]' > "$itmp"
  if jq --arg now "$(now_iso)" '{count: length, pending: map(.intro = ((.intro // "") | tostring | .[0:2000])), updated_at: $now}' "$itmp" > "$tmp" 2>/dev/null \
     && mv "$tmp" "$PENDING_FILE" 2>/dev/null; then
    rm -f "$itmp" 2>/dev/null; return 0
  fi
  rm -f "$itmp" "$tmp" 2>/dev/null
  echo "classify-inbound: could not write the pending-authorization surface $PENDING_FILE" >&2
  return 1
}

# Create-once publication of a COMPLETE temp file: `ln` fails with EEXIST when a racing producer already published (and a consumer may
# have since advanced) the record, so a processed item is never reset to `queued`. An unconditional `mv` after an existence check could.
publish_once() {  # <tmpfile> <final>
  local t="$1" f="$2" rc=0
  if [ "${A2A_FORCE_NO_LINK:-}" = 1 ] || ! ln "$t" "$f" 2>/dev/null; then
    # no hard links on this filesystem (or A2A_FORCE_NO_LINK=1): exclusive create of the final name (noclobber)
    if [ -f "$f" ]; then rc=1; else ( set -C; cat "$t" > "$f" ) 2>/dev/null || rc=1; fi
  fi
  rm -f "$t" 2>/dev/null || true
  [ "$rc" = 0 ] && return 0
  [ -f "$f" ]   # lost the race to another producer: the record exists, which is the desired end state
}

# Enqueue a work item for an authorized sender (deterministic id ⇒ no duplicates).
enqueue_workitem() {  # args: from ts body type group name npub caps_json [skill] [msgid]
  local from="$1" ts="$2" body="$3" type="$4" group="$5" name="$6" npub="$7" caps="$8" skill="${9:-}" msgid="${10:-}"
  local id wf
  # DEDUP KEY. With a canonical relay event id (daemon path) the key is that id: the same event
  # redelivered live/replay/retry collapses to ONE item, while two DISTINCT events whose text is
  # byte-identical stay distinct (the old sha1(from|body) key merged them — and, because a finished
  # item is "left in place", silently refused to ever process a legitimate repeat of a request).
  # Only id-less legacy callers fall back to the content key; for those the TIMESTAMP stays
  # excluded because the same DM can arrive via daemon AND poll with different receivedAt values.
  if [[ "$msgid" =~ ^[0-9a-f]{64}$ ]]; then id="$msgid"
  else id="$(printf '%s|%s' "$from" "$body" | { sha1sum 2>/dev/null || shasum 2>/dev/null; } | cut -c1-16)"; fi
  [ -n "$id" ] || return 1
  wf="$WORKITEMS_DIR/$id.json"
  [ -f "$wf" ] && return 0   # already queued (or already processed & left in place)
  # the body travels through a FILE (--rawfile), never as an argv value: a 140 KB group body is a single argument over the kernel's 128 KB limit
  printf '%s' "$body" > "$wf.body.$$" || { rm -f "$wf.body.$$" 2>/dev/null; return 1; }
  jq -nc --arg id "$id" --arg from "$from" --arg npub "$npub" --arg name "$name" \
     --argjson caps "$caps" --arg type "$type" --arg group "$group" \
     --rawfile body "$wf.body.$$" --arg ts "$ts" --arg skill "$skill" --arg now "$(now_iso)" \
     '{id:$id, status:"queued", from_pubkey:$from, did:("did:nostr:"+$from), npub:$npub,
       unicityName:$name, capabilities:$caps, requestedSkill:$skill, type:$type,
       group:$group, body:$body, receivedAt:$ts, classifiedAt:$now}' > "$wf.tmp.$$" 2>/dev/null \
     && publish_once "$wf.tmp.$$" "$wf" || { rm -f "$wf.tmp.$$" "$wf.body.$$" 2>/dev/null; return 1; }
  rm -f "$wf.body.$$" 2>/dev/null
  return 0
}

# Quarantine an authorized message the content-guard (SIF) flagged: it is NOT dispatched.
# Recorded for owner review. CONTENT-dedup key = sha1(from|body) — the TIMESTAMP is
# deliberately EXCLUDED (same rationale as enqueue_workitem above): a SIF-flagged message
# can arrive via BOTH the daemon path and the poll fallback with DIFFERENT receivedAt
# timestamps; keying on from|ts|body would then quarantine it TWICE, doubling the owner-
# review surface. Keying on from|body collapses the two delivery paths to ONE quarantine
# entry. Distinct flagged messages from the same sender carry distinct bodies, so this
# never collapses genuinely-different intents.
quarantine_message() {  # args: from ts body type group name npub sif_verdict_json
  local from="$1" ts="$2" body="$3" type="$4" group="$5" name="$6" npub="$7" sif="$8" msgid="${9:-}"
  local id qf
  if [[ "$msgid" =~ ^[0-9a-f]{64}$ ]]; then id="$msgid"
  else id="$(printf '%s|%s' "$from" "$body" | { sha1sum 2>/dev/null || shasum 2>/dev/null; } | cut -c1-16)"; fi
  [ -n "$id" ] || return 1
  qf="$QUARANTINE_DIR/$id.json"
  [ -f "$qf" ] && return 0
  echo "$sif" | jq -e . >/dev/null 2>&1 || sif='{}'
  printf '%s' "$body" > "$qf.body.$$" || { rm -f "$qf.body.$$" 2>/dev/null; return 1; }
  jq -nc --arg id "$id" --arg from "$from" --arg npub "$npub" --arg name "$name" \
     --arg type "$type" --arg group "$group" --rawfile body "$qf.body.$$" --arg ts "$ts" \
     --argjson sif "$sif" --arg now "$(now_iso)" \
     '{id:$id, status:"quarantined", from_pubkey:$from, did:("did:nostr:"+$from), npub:$npub,
       unicityName:$name, type:$type, group:$group, body:$body, receivedAt:$ts,
       quarantinedAt:$now, sif:$sif}' > "$qf.tmp.$$" 2>/dev/null \
     && publish_once "$qf.tmp.$$" "$qf" || { rm -f "$qf.tmp.$$" "$qf.body.$$" 2>/dev/null; return 1; }
  rm -f "$qf.body.$$" 2>/dev/null
  return 0
}

# Stash a first-contact / cap-missing COORDINATION envelope so a later `authorize` can
# REPLAY it instead of losing the peer's opening message (peer authorization chicken-and-
# egg — issue #14). Keyed by sender pubkey hex; the raw envelope body is preserved so
# agent-registry.sh → remote-coord.sh replay-deferred can re-enqueue it by kind. Only
# coordination verbs are stashed (a plain DM has no replay path); dedup by event id.
# Bounds (env-overridable) — an unauthorized/pending sender must not be able to fill
# the disk by flooding first-contact envelopes (issue: unbounded stash = DoS).
STASH_PER_HEX_MAX="${STASH_PER_HEX_MAX:-50}"     # max stashed envelopes per sender hex
STASH_TOTAL_MAX="${STASH_TOTAL_MAX:-500}"         # max stashed envelopes across all senders
STASH_MAX_AGE_DAYS="${STASH_MAX_AGE_DAYS:-7}"     # reap any stash older than this, always

stash_deferred() {  # from ts body npub name kind eventid
  local from="$1" ts="$2" body="$3" npub="$4" name="$5" kind="$6" eid="$7"
  [ -n "$from" ] && [ "$from" != "unknown" ] || return 0
  # SECURITY (item 8): $from is a directory component and $eid a filename — validate
  # BOTH as hex BEFORE they touch any path, so a crafted `.id` (e.g. "../../x") or a
  # bogus pubkey can never escape agent-deferred/.
  [[ "$from" =~ ^[0-9a-f]{64}$ ]] || { echo "stash: rejecting non-hex from '$from'" >&2; return 0; }
  # When the real Nostr event id is present it is the natural dedup key. Its ABSENCE falls
  # back to a CONTENT key = sha1(from|body) — the TIMESTAMP is deliberately EXCLUDED (same
  # rationale as enqueue_workitem/quarantine_message): the same first-contact envelope can
  # arrive via BOTH the daemon path and the poll fallback with DIFFERENT receivedAt
  # timestamps; keying on from|ts|body would then stash it TWICE and replay it twice on a
  # later authorize. Keying on from|body collapses the two delivery paths to ONE stash.
  [ -n "$eid" ] || eid="$(printf '%s|%s' "$from" "$body" | { sha1sum 2>/dev/null || shasum 2>/dev/null; } | cut -c1-16)"
  [ -n "$eid" ] || return 0
  [[ "$eid" =~ ^[0-9a-f]{1,64}$ ]] || { echo "stash: rejecting non-hex eid '$eid'" >&2; return 0; }

  # SECURITY (item 7): reap stale stashes (age-based, regardless of any later authorize),
  # then enforce a per-sender cap and a global cap by evicting the OLDEST — bounded disk.
  find "$DEFERRED_DIR" -type f -name '*.json' -mtime +"$STASH_MAX_AGE_DAYS" -delete 2>/dev/null || true

  local d="$DEFERRED_DIR/$from"
  mkdir -p "$d" 2>/dev/null || return 0
  local df="$d/$eid.json"
  [ -f "$df" ] && return 0

  # Per-hex cap: keep the newest (STASH_PER_HEX_MAX-1), drop the rest before adding one.
  local cnt; cnt="$(find "$d" -maxdepth 1 -type f -name '*.json' 2>/dev/null | wc -l | tr -d ' ')"
  if [ "${cnt:-0}" -ge "$STASH_PER_HEX_MAX" ] 2>/dev/null; then
    ls -1t "$d"/*.json 2>/dev/null | tail -n +"$STASH_PER_HEX_MAX" | while IFS= read -r old; do rm -f "$old" 2>/dev/null || true; done
  fi
  # Global cap: if the whole stash tree is at/over the ceiling, evict oldest files.
  local tcnt; tcnt="$(find "$DEFERRED_DIR" -type f -name '*.json' 2>/dev/null | wc -l | tr -d ' ')"
  if [ "${tcnt:-0}" -ge "$STASH_TOTAL_MAX" ] 2>/dev/null; then
    find "$DEFERRED_DIR" -type f -name '*.json' -printf '%T@ %p\n' 2>/dev/null | sort -n \
      | head -n "$(( tcnt - STASH_TOTAL_MAX + 1 ))" | cut -d' ' -f2- \
      | while IFS= read -r old; do rm -f "$old" 2>/dev/null || true; done
  fi

  printf '%s' "$body" > "$df.body.$$" || { rm -f "$df.body.$$" 2>/dev/null; return 0; }
  jq -nc --arg from "$from" --arg ts "$ts" --rawfile body "$df.body.$$" --arg npub "$npub" \
     --arg name "$name" --arg kind "$kind" --arg now "$(now_iso)" \
     '{from_pubkey:$from, receivedAt:$ts, body:$body, npub:$npub, unicityName:$name,
       kind:$kind, deferredAt:$now}' > "$df.tmp.$$" 2>/dev/null \
     && publish_once "$df.tmp.$$" "$df" || rm -f "$df.tmp.$$" 2>/dev/null || true
  rm -f "$df.body.$$" 2>/dev/null || true
}

# Is this envelope kind a coordination verb (team OR peer) we know how to replay later?
is_coord_verb() {  # kind
  local k="$1"; [ -n "$k" ] || return 1
  { type team_is_verb >/dev/null 2>&1 && team_is_verb "$k"; } && return 0
  { type rc_is_verb   >/dev/null 2>&1 && rc_is_verb   "$k"; } && return 0
  return 1
}

# Overflowed messages (stamped terminal by the intake hooks / poll merge when the unclassified backlog exceeded its cap) must not be silent: every
# one that has a canonical id gets ledger stage `review` (reason state_backlog_overflow) so the doctor's messages_review lists it. The stage is
# idempotent; a per-message marker (authz.ledgered) records that it was done. Bounded per run (CLASSIFY_LEDGER_MAX, default 40, and the time budget)
# because each stage is a node call; the rest is picked up by the next run. A failed stage is retried next run and never fails the hook.
overflow_ledger_sweep() {
  [ -f "$STATE_FILE" ] || return 0
  local idsf="$STATE_DIR/.ovf-ids.$$" donef="$STATE_DIR/.ovf-done.$$" id n=0 max="${CLASSIFY_LEDGER_MAX:-40}" t0 vdir="$STATE_DIR/ovf-verified" vs="${CLASSIFY_LEDGER_VERIFY_S:-300}" st
  case "$max" in ''|*[!0-9]*) max=40 ;; esac
  case "$vs" in ''|*[!0-9]*) vs=300 ;; esac
  # Every overflow-stamped message with a canonical id: the not-yet-ledgered ones are staged; the already-ledgered ones are VERIFIED against the
  # ledger itself (an operator `rewind <id> received` while the backlog is still over the cap re-delivers as "duplicate, done", the stamp keeps
  # ledgered:true, and without this check the record would stay invisible to the doctor's messages_review). A verified id is not re-checked for
  # CLASSIFY_LEDGER_VERIFY_S seconds (one node call each); the whole pass is bounded by CLASSIFY_LEDGER_MAX and the time budget.
  jq -r '.messages[]? | select(.authz.status == "overflow") | ((.id // "") + " " + (if .authz.ledgered == true then "1" else "0" end))' "$STATE_FILE" 2>/dev/null \
    | grep -E '^[0-9a-f]{64} [01]$' > "$idsf" 2>/dev/null
  if [ ! -s "$idsf" ]; then rm -f "$idsf" "$donef"; return 0; fi
  : > "$donef"; t0="$(date +%s)"; mkdir -p "$vdir" 2>/dev/null || true
  local led
  while IFS=' ' read -r id led; do
    [ "$n" -lt "$max" ] || break
    [ $(( $(date +%s) - t0 )) -lt $(( ${CLASSIFY_BUDGET_S:-25} / 2 )) ] || break
    if [ "$led" = 1 ]; then
      [ -n "$A2A_INBOX_CLI" ] || continue
      if [ "$vs" -gt 0 ] && [ -f "$vdir/$id" ] && [ -z "$(find "$vdir/$id" -mmin +$(( (vs + 59) / 60 )) 2>/dev/null)" ]; then continue; fi
      n=$((n + 1))
      st="$(node "$A2A_INBOX_CLI" state "$id" --project "${CLAUDE_PROJECT_DIR:-$HOOK_DIR/../..}" 2>/dev/null)" || continue
      if [ "$st" = absent ] || [ "$st" = review ]; then : > "$vdir/$id" 2>/dev/null; continue; fi
      # the record is NOT in review any more (re-armed): stage it again; the marker stays true
      ledger_stage "$id" review '{"reason":"state_backlog_overflow"}' && : > "$vdir/$id" 2>/dev/null
      continue
    fi
    if ledger_stage "$id" review '{"reason":"state_backlog_overflow"}'; then printf '%s\n' "$id" >> "$donef"; n=$((n + 1)); fi
  done < "$idsf"
  if [ -s "$donef" ]; then
    (
      _pflock "$LOCK" 5 2>/dev/null || exit 75
      jq --rawfile d "$donef" '($d | split("\n") | map(select(. != "")) | map({key: ., value: true}) | from_entries) as $set
        | .messages |= map(if (.authz.status == "overflow") and ((.id // "") != "") and $set[.id] then .authz.ledgered = true else . end)' "$STATE_FILE" > "$STATE_FILE.tmp.$$" 2>/dev/null \
        && mv "$STATE_FILE.tmp.$$" "$STATE_FILE" 2>/dev/null || { rm -f "$STATE_FILE.tmp.$$"; exit 74; }
    ) 9>"$LOCK" || echo "classify-inbound: could not mark overflow ledger entries (retried next run)" >&2
  fi
  rm -f "$idsf" "$donef" 2>/dev/null
  return 0
}
overflow_ledger_sweep

# A re-delivered message that carried the overflow stamp is re-evaluated (the hooks strip the stamp and set `reeval`). Its ledger record is
# terminal `review`/state_backlog_overflow, and a terminal state is sticky — so before classifying it again put the record back to `classified`.
ledger_rearm() {  # <msgid> ; rc 0 = nothing to do or re-armed
  local mid="$1" rec
  [ -n "$A2A_INBOX_CLI" ] && [[ "$mid" =~ ^[0-9a-f]{64}$ ]] || return 0
  rec="$(node "$A2A_INBOX_CLI" get "$mid" --project "${CLAUDE_PROJECT_DIR:-$HOOK_DIR/../..}" 2>/dev/null)" || return 1
  printf '%s' "$rec" | jq_yn 'if (.state == "review") and ((.verdict.reason // .reason // "") == "state_backlog_overflow") then "yes" else "no" end'
  case $? in 0) ;; 1) return 0 ;; *) return 1 ;; esac
  node "$A2A_INBOX_CLI" rewind "$mid" received --reason overflow_reevaluated --project "${CLAUDE_PROJECT_DIR:-$HOOK_DIR/../..}" >/dev/null 2>&1
}

# Nothing to scan yet — still refresh the surface (reflects registry edits) and exit.
if [ ! -f "$STATE_FILE" ]; then
  rebuild_pending_surface || exit 74
  [ -z "${A2A_TRIGGER_ID:-}" ] || { echo "classify-inbound: no state file for trigger ${A2A_TRIGGER_ID:0:12} — exit 75" >&2; exit 75; }
  exit 0
fi

# a failed read of the state file is a FAILURE (exit 1: the daemon retries), never "nothing to classify" (exit 0 would let the daemon stamp the message classified)
UNCLASSIFIED="$(jq '[.messages[]? | select(.authz == null)] | length' "$STATE_FILE" 2>/dev/null)" || { echo "classify-inbound: cannot read $STATE_FILE" >&2; exit 1; }
case "$UNCLASSIFIED" in ''|*[!0-9]*) echo "classify-inbound: unusable state file $STATE_FILE (empty or not a message list)" >&2; exit 1 ;; esac   # an empty file makes jq print nothing and exit 0
if ! [ "$UNCLASSIFIED" -gt 0 ] 2>/dev/null; then
  rebuild_pending_surface || exit 74
  [ -z "${A2A_TRIGGER_ID:-}" ] || trigger_stamped || { echo "classify-inbound: trigger ${A2A_TRIGGER_ID:0:12} has no authz stamp — exit 75" >&2; exit 75; }
  exit 0
fi

RC=0          # non-zero if any message could not be durably classified (see EXIT CONTRACT)
# Stamps ({id, from, ts, body?, authz}, one JSON object per line) accumulate in a FILE and are applied to the state file under the lock at the end.
# They used to live in a shell variable that was handed to jq as ONE command-line argument: past ~128 KB (a few hundred messages) that exceeds the
# kernel's per-argument limit (E2BIG), the apply failed, and nothing was ever stamped. Messages are also processed against a TIME BUDGET
# (newest first, so the message that triggered this hook is always handled), not all at once: a large backlog used to need > 60 s of subprocess
# work and the daemon killed the hook at its timeout. Whatever is left stays unclassified and is picked up by the next run.
find "${STATE_DIR:-/tmp}" -maxdepth 1 -name '.classify-stamps.*' -mmin +60 -exec rm -f {} + 2>/dev/null || true   # leftovers of a run that was killed at the daemon's hook timeout
STAMPS_FILE="$(mktemp "${STATE_DIR:-/tmp}/.classify-stamps.XXXXXX" 2>/dev/null)" || { echo "classify-inbound: cannot create the stamps file" >&2; exit 74; }
trap 'rm -f "$STAMPS_FILE" 2>/dev/null' EXIT
STAMP_BODYF="$STATE_DIR/.classify-body.$$"
trap 'rm -f "$STAMPS_FILE" "$STAMP_BODYF" 2>/dev/null' EXIT
# the body is only part of a stamp for legacy messages WITHOUT an id (matched by content); it travels via a file, never argv
stamp_body_file() { if [ -z "$MSGID" ]; then printf '%s' "$BODY" > "$STAMP_BODYF"; else : > "$STAMP_BODYF"; fi; }
CLS_BUDGET_S="${CLASSIFY_BUDGET_S:-25}"; CLS_START="$(date +%s)"; CLS_LEFT=0; PENDING_CAP_N=0; PENDING_CAP=0

# Extract the messages to classify in ONE jq pass — the UNCLASSIFIED ones only, compact,
# one JSON object per line. The previous index loop ran `jq .messages[$i] "$file"` for every
# index, re-parsing the WHOLE state file each time (O(messages^2) parses) AND touching already-
# classified messages; on an unbounded file (now also trimmed on merge) that was the dominant
# cost behind the per-message jq storm / ~30s ingest timeouts. `select(.authz==null)` here
# subsumes the old per-message authz recheck. Field extraction inside the loop still operates
# on the small single-message JSON, so the authorization logic below is byte-for-byte unchanged.
# The message stream is fed on fd 3 (not the loop's stdin) so body commands that read stdin
# (sif-guard, ticket.sh, …) keep the caller's stdin, exactly as under the old C-style loop.
REEVAL_IDS="$(jq -r '.messages[]? | select(.authz == null and .reeval == true) | (.id // "")' "$STATE_FILE" 2>/dev/null)" || { echo "classify-inbound: cannot read $STATE_FILE" >&2; exit 1; }
REEVAL_IDS="$(printf '%s' "$REEVAL_IDS" | tr '\n' ' ')"
UNCLASSIFIED_MSGS="$(jq -c --arg t "${A2A_TRIGGER_ID:-}" '[.messages[]? | select(.authz == null)] | reverse | (map(select($t != "" and .id == $t)) + map(select($t == "" or .id != $t))) | .[]' "$STATE_FILE" 2>/dev/null)" || { echo "classify-inbound: cannot read $STATE_FILE" >&2; exit 1; }   # newest first

ITER=0; TRIG_PRESENT=0
if [ -n "${A2A_TRIGGER_ID:-}" ]; then jq_yn --arg t "$A2A_TRIGGER_ID" 'if any(.messages[]?; .id == $t and .authz == null) then "yes" else "no" end' < "$STATE_FILE"; [ $? -eq 0 ] && TRIG_PRESENT=1; fi
while IFS= read -r MSG <&3; do
  [ -n "$MSG" ] || continue
  ITER=$((ITER + 1))
  # OWN: this record's failures count (it is the triggering message, listed first) or the run has no trigger (poll fallback: legacy semantics)
  OWN=0; { [ -z "${A2A_TRIGGER_ID:-}" ] || { [ "$ITER" = "1" ] && [ "$TRIG_PRESENT" = "1" ]; }; } && OWN=1
  # time budget: stop taking new messages once it is spent; the rest stays unclassified for the next run (NOT a failure)
  # (the TRIGGERING message is exempt from the time budget: a run it triggered may only exit 0 once it is stamped)
  if [ $(( $(date +%s) - CLS_START )) -ge "$CLS_BUDGET_S" ]; then
    if [ -n "${A2A_TRIGGER_ID:-}" ] && [ "$ITER" = "1" ] && [ "$TRIG_PRESENT" = "1" ]; then :; else CLS_LEFT=$((CLS_LEFT + 1)); continue; fi
  fi

  # EVERY read that feeds a routing decision is tri-state: a failed read (KIND_FAIL) aborts the classification (CLS_FAIL, nothing routed, the daemon retries)
  KIND_FAIL=0
  FROM="$(echo "$MSG" | jq -r '.from // ""')" || KIND_FAIL=1
  FROMNAME="$(echo "$MSG" | jq -r '.from_name // ""')" || KIND_FAIL=1
  BODY="$(echo "$MSG" | jq -r '.body // ""')" || KIND_FAIL=1
  MSGID="$(echo "$MSG" | jq -r '.id // ""')" || KIND_FAIL=1
  TS="$(echo "$MSG" | jq -r '.timestamp // ""')" || KIND_FAIL=1
  TYPE="$(echo "$MSG" | jq -r '.type // ""')" || KIND_FAIL=1
  GROUP="$(echo "$MSG" | jq -r '.group.name // ""')" || KIND_FAIL=1
  GROUP="${GROUP:0:256}"; FROMNAME="${FROMNAME:0:200}"; FROM="${FROM:0:256}"
  PRI="$(echo "$MSG" | jq -r '.priority // false')" || KIND_FAIL=1
  TRANSIENT_WHY=""
  CLS_FAIL_T=0   # a TRANSIENT failure (registry lock timeout, rc 75): retried like CLS_FAIL but never counted against CLASSIFY_MAX_FAILS
  SIF_UNAVAIL=0
  CLS_FAIL=0   # set when a durable write for THIS message fails → it is NOT stamped (retried next run)

  # --- Optional A2A-over-Nostr envelope --------------------------------------
  # The interop direction is A2A schema carried over Nostr. If the body is a JSON
  # object, leniently pull a CLAIMED agent name, a requested skill (→ maps onto our
  # capability enum), and a human-readable message. Plain-text bodies fall through.
  # The claimed name is display/intent only — NEVER an identity (that is the pubkey).
  CLAIMED_NAME="$FROMNAME"
  REARM_PENDING=0
  case " $REEVAL_IDS " in *" $MSGID "*) [ -n "$MSGID" ] && {
    # a failing re-arm is ALWAYS a retry (never bounded into a publication): nothing is routed, published or stamped until the ledger record is re-armed
    if ledger_rearm "$MSGID"; then :; else CLS_FAIL_T=1; REARM_PENDING=1; TRANSIENT_WHY="overflow re-arm failed"; fi; } ;; esac
  REQ_SKILL=""
  ENV_KIND=""
  ENV_TEAM=""
  ENV_NPUB=""
  ENV_REPLYTO=""
  ENV_TOPIC=""
  DISPLAY_BODY="$BODY"
  # jq exits 5 for BOTH a parse error (plain-text body) and an internal failure, so the exit code cannot tell them apart: ask for the JSON type
  # as DATA (`try fromjson catch "text"`); only a jq failure is a failure here.
  BODYTYPE="$(printf '%s' "$BODY" | jq -Rsr 'try (fromjson | type) catch "text"' 2>/dev/null)" || KIND_FAIL=1
  case "$BODYTYPE" in object|array|string|number|boolean|null|text) ;; *) KIND_FAIL=1 ;; esac   # an empty answer is a failure, not "plain text"
  if [ "$BODYTYPE" = "object" ]; then
    ENV_NAME="$(echo "$BODY" | jq -r '(.from // .agentCard.name // .agent.name // .name // "") | tostring' 2>/dev/null)"
    # A thread envelope (has a `thread` object) carries its SIGNED skill in thread.skill; a top-level `skill` is rejected by the strict
    # thread schema, so for those envelopes ONLY thread.skill counts (never a top-level alias, never the empty top-level).
    echo "$BODY" | jq_yn 'if (.thread | type) == "object" then "yes" else "no" end'; THRC=$?
    case "$THRC" in 0|1) ;; *) KIND_FAIL=1 ;; esac
    if [ "$THRC" = "0" ]; then
      REQ_SKILL="$(echo "$BODY" | jq -r '(.thread.skill // "") | if type=="string" then . else "" end' 2>/dev/null)" || KIND_FAIL=1
      # the genesis topic enters every later prompt: it must pass the same content guard as the text
      ENV_TOPIC="$(echo "$BODY" | jq -r '(.thread.topic // "") | if type=="string" then . else "" end' 2>/dev/null)" || KIND_FAIL=1
    else
      REQ_SKILL="$(echo "$BODY" | jq -r '(.skill // .capability // .skillId // .method // "") | tostring' 2>/dev/null)" || KIND_FAIL=1
    fi
    # Team-coordination envelope verb (kind) — routed capability-gated to the team queue.
    ENV_KIND="$(echo "$BODY" | jq -r '(.kind // "") | tostring' 2>/dev/null)" || KIND_FAIL=1   # a failed read must not turn a consult.request into a plain DM
    ENV_TEAM="$(echo "$BODY" | jq -r '(.team // "") | tostring' 2>/dev/null)" || KIND_FAIL=1
    # A self-declared npub in the envelope — display/hint only (identity is the pubkey);
    # used to seed a pending/deferred entry so a later authorize can key it correctly.
    ENV_NPUB="$(echo "$BODY" | jq -r '(.fromNpub // "") | tostring' 2>/dev/null)" || KIND_FAIL=1
    ENV_REPLYTO="$(echo "$BODY" | jq -r '(.inReplyTo // "") | tostring' 2>/dev/null)" || KIND_FAIL=1
    [ "$ENV_REPLYTO" = "null" ] && ENV_REPLYTO=""
    # inReplyTo is a peer-controlled correlation label: it later becomes a ledger key and appears in a prompt
    # header, so only a safe token alphabet is accepted (a crafted "../x" or multi-line value is dropped).
    [[ "$ENV_REPLYTO" =~ ^[A-Za-z0-9._-]{1,128}$ ]] || ENV_REPLYTO=""
    ENV_MSG="$(echo "$BODY" | jq -r '(.message.text // .message // .task.text // .task // .text // "") | if type=="object" then tojson else tostring end' 2>/dev/null)"
    [ "$REQ_SKILL" = "null" ] && REQ_SKILL=""
    [ "$ENV_KIND" = "null" ] && ENV_KIND=""
    [ "$ENV_TEAM" = "null" ] && ENV_TEAM=""
    [ "$ENV_NPUB" = "null" ] && ENV_NPUB=""
    # peer-controlled scalars become argv values below: cap them (a name / kind / skill is never legitimately longer)
    ENV_NAME="${ENV_NAME:0:200}"; REQ_SKILL="${REQ_SKILL:0:256}"; ENV_KIND="${ENV_KIND:0:128}"; ENV_TEAM="${ENV_TEAM:0:256}"; ENV_NPUB="${ENV_NPUB:0:256}"
    { [ -z "$CLAIMED_NAME" ] && [ -n "$ENV_NAME" ] && [ "$ENV_NAME" != "null" ]; } && CLAIMED_NAME="$ENV_NAME"
    { [ -n "$ENV_MSG" ] && [ "$ENV_MSG" != "null" ]; } && DISPLAY_BODY="$ENV_MSG"
  fi

  AUTHZJSON=""

  # --- Self: a self-DM (our own transport pubkey) is the `a2a verify` probe, not a peer.
  # Stamp it 'self' — classified, so it is NEVER reprocessed. (A bare `continue` left it
  # .authz==null forever, which defeated the UNCLASSIFIED>0 early-exit above and forced a
  # full O(messages) rescan on every daemon hook / poll.) It still creates NO pending entry
  # and no gate, so the no-peer self-test never raises a phantom unknown-agent request. ---
  # --- Unattributable: no transport pubkey. Identity here IS the signing key, never a payload
  # claim, so such a message has no identity and cannot be authorized. It used to be filed as
  # FROM="unknown" and queued as a pending peer that could never be resolved (rebuilt every
  # poll). Stamp it classified+denied: it stays readable in the inbox, nothing is acted upon. ---
  if [ "$REARM_PENDING" = "1" ]; then
    AUTHZJSON='{"role":"agent","status":"indeterminate","classified":false}'   # the ledger re-arm failed: nothing is routed or published until it succeeds (transient retry)
  elif [ "$KIND_FAIL" = "1" ]; then
    CLS_FAIL=1; AUTHZJSON='{"role":"agent","status":"indeterminate","classified":false}'   # envelope kind unreadable: nothing is routed, the daemon retries
  elif [ -z "$FROM" ]; then
    AUTHZJSON='{"role":"unattributable","status":"denied","classified":true,"note":"no transport pubkey; identity is the signing key, so this cannot be authorized"}'
  elif [ -n "$SELF_HEX" ] && [ "$FROM" = "$SELF_HEX" ]; then
    AUTHZJSON='{"role":"self","status":"self","classified":true}'
  # --- Owner: never enters the agent-authorization pipeline ---
  elif [ "$PRI" = "true" ] \
     || { [ -n "$OWNER_NPUB" ] && [ "$FROM" = "$OWNER_NPUB" ]; } \
     || { [ -n "$OWNER_NAMETAG" ] && [ "$FROMNAME" = "$OWNER_NAMETAG" ]; }; then
    AUTHZJSON='{"role":"owner","status":"authorized","classified":true}'
  elif [ "$ENV_KIND" = "ticket.redeem" ] || [ "$ENV_KIND" = "ticket.grant" ] || [ "$ENV_KIND" = "ticket.deny" ]; then
    # --- One-time invite-ticket verbs — status-INDEPENDENT --------------------------------
    # A redeemer is by definition NOT yet authorized, so this must run before the
    # registry-status switch. The gate is the ticket secret / pending-redemption record,
    # NOT a registry capability (these verbs are deliberately absent from rc_verb_cap). SIF
    # is checked FIRST (fail-closed); the ticket engine then does ALL validation, atomic
    # consume, rate-limiting, and any authorize / grant / deny sends itself, reading the
    # transport .from hex from the message wrapper (never a payload identity claim).
    SIF_Q=0
    if [ -f "$SIF_GUARD" ]; then
      SIF_OUT="$(printf '%s' "$BODY" | bash "$SIF_GUARD" check --direction inbound --principal "$FROM" --source agent-comms 2>/dev/null)"
      sif_verdict
    fi
    if [ "$SIF_UNAVAIL" = "1" ]; then CLS_FAIL_T=1; TRANSIENT_WHY="guard configuration unreadable"; elif [ "$SIF_Q" = "1" ]; then
      quarantine_message "$FROM" "$TS" "$BODY" "$TYPE" "$GROUP" "$CLAIMED_NAME" "$ENV_NPUB" "${SIF_OUT:-{}}" "$MSGID" || CLS_FAIL=1; ledger_stage "$MSGID" quarantined '{"reason":"sif"}' || CLS_FAIL=1
    else
      # ticket-level refusals (rc 1/2: bad/expired/rate-limited ticket) are final and swallowed; an ENGINE failure (3 = half-deployed load, 75 = transient
      # lock timeout) must NOT consume the redeem: the message stays unstamped and the daemon retries it from the spool.
      bash "$HOOK_DIR/ticket.sh" "ingest-${ENV_KIND#ticket.}" "$MSG" >/dev/null 2>&1; TKRC=$?
      if [ "$TKRC" = 75 ]; then CLS_FAIL_T=1; elif [ "$TKRC" = 3 ]; then CLS_FAIL=1; fi
    fi
    AUTHZJSON="$(jq -nc --arg kind "$ENV_KIND" --argjson q "$SIF_Q" '{role:"agent", ticketVerb:$kind, sifQuarantined:($q==1), classified:true}')"
  else
    # $FROM is non-empty here: the unattributable branch above claims that case.
    ST="$(bash "$REGISTRY" status --strict "$FROM" 2>/dev/null)" || ST="__failed__"   # --strict: an unreadable registry is exit 5, never "unknown"
    case "$ST" in
      __failed__|registry-unavailable)
        CLS_FAIL=1; AUTHZJSON='{"role":"agent","status":"indeterminate","classified":false}' ;;
      authorized)
        REG_FAIL=0
        ENTRY="$(bash "$REGISTRY" get "$FROM" 2>/dev/null)" || REG_FAIL=1
        NAME="$(echo "$ENTRY" | jq -r '.unicityName // ""')" || REG_FAIL=1
        NPUB="$(echo "$ENTRY" | jq -r '.npub // ""')" || REG_FAIL=1
        CAPS="$(echo "$ENTRY" | jq -c '.capabilities // []')" || REG_FAIL=1
        echo "$CAPS" | jq -e 'type == "array"' >/dev/null 2>&1 || REG_FAIL=1

        # --- Team-coordination verb? Route to the team-event queue (capability-gated) ---
        # A team A2A envelope (kind ∈ team.*/task.*/coord.*/kb.publish) is handled by the
        # team engine, NOT the 1:1 request dispatcher. Same three guards apply: the SENDER
        # must hold the capability this verb requires (default-deny), SIF-clean, and — to
        # stay opt-in/inert — we only act on an INVITE or an event for a team we belong to.
        if [ "$REG_FAIL" = "1" ]; then
          # the registry entry / capabilities could not be read: that is a FAILURE, not a missing grant (no stash, no event; the daemon retries)
          CLS_FAIL=1; AUTHZJSON='{"role":"agent","status":"indeterminate","classified":false}'
        elif [ -n "$ENV_KIND" ] && type team_is_verb >/dev/null 2>&1 && team_is_verb "$ENV_KIND"; then
          REQ_CAP="$(team_verb_cap "$ENV_KIND")"
          if echo "$CAPS" | jq -e --arg c "$REQ_CAP" 'index($c)' >/dev/null 2>&1; then
            if [ "$ENV_KIND" = "team.invite" ] || { type team_exists >/dev/null 2>&1 && team_exists "$ENV_TEAM"; }; then
              SIF_Q=0
              if [ -f "$SIF_GUARD" ]; then
                SIF_OUT="$(printf '%s' "$BODY" | bash "$SIF_GUARD" check --direction inbound --principal "$FROM" --source agent-comms 2>/dev/null)"
                sif_verdict
              fi
              if [ "$SIF_UNAVAIL" = "1" ]; then CLS_FAIL_T=1; TRANSIENT_WHY="guard configuration unreadable"; elif [ "$SIF_Q" = "1" ]; then
                quarantine_message "$FROM" "$TS" "$BODY" "$TYPE" "$GROUP" "$NAME" "$NPUB" "${SIF_OUT:-{}}" "$MSGID" || CLS_FAIL=1; ledger_stage "$MSGID" quarantined '{"reason":"sif"}' || CLS_FAIL=1
              else
                team_enqueue_event "$FROM" "$TS" "$BODY" "$NPUB" "$NAME" >/dev/null 2>&1 || CLS_FAIL=1
              fi
              AUTHZJSON="$(jq -nc --arg name "$NAME" --arg kind "$ENV_KIND" --arg team "$ENV_TEAM" --argjson q "$SIF_Q" \
                '{role:"agent", status:"authorized", unicityName:$name, teamVerb:$kind, team:$team, sifQuarantined:($q==1), classified:true}')"
            else
              # Authorized + cap, but a non-invite verb for a team we are not in → inert-drop.
              AUTHZJSON="$(jq -nc --arg name "$NAME" --arg kind "$ENV_KIND" --arg team "$ENV_TEAM" \
                '{role:"agent", status:"authorized", unicityName:$name, teamVerb:$kind, team:$team, teamUnknown:true, classified:true}')"
            fi
          else
            # Authorized but NOT granted the capability this team verb needs → default-deny.
            # Stash the envelope so granting the missing cap later replays it (issue #14).
            stash_deferred "$FROM" "$TS" "$BODY" "$NPUB" "$NAME" "$ENV_KIND" "$MSGID"
            AUTHZJSON="$(jq -nc --arg name "$NAME" --arg kind "$ENV_KIND" --arg cap "$REQ_CAP" \
              '{role:"agent", status:"authorized", unicityName:$name, teamVerb:$kind, capMissing:$cap, deferred:true, classified:true}')"
          fi
        elif [ -n "$ENV_KIND" ] && type rc_is_verb >/dev/null 2>&1 && rc_is_verb "$ENV_KIND"; then
          # --- Remote-agent coordination verb? Route to the consult-event queue ---------
          # Peer verbs (peer.announce / consult.* / work.* / area.* / split.* /
          # conflict.*) come from AUTONOMOUS remote agents, not team members — so there
          # is NO team-membership gate. Everything else holds: the SENDER must hold the
          # capability this verb requires in OUR registry (default-deny) and the body
          # must be SIF-clean. Ingest only RECORDS; decisions (advise/ack/split/
          # reconcile/commit) are made by /coordinator-advise with the admin in the loop.
          REQ_CAP="$(rc_verb_cap "$ENV_KIND")"
          printf '%s' "$CAPS" | jq_yn --arg c "$REQ_CAP" 'if index($c) != null then "yes" else "no" end'; REQCAP_RC=$?   # 0 granted, 1 definitely not granted, 2 lookup failure
          if [ "$REQCAP_RC" -gt 1 ]; then
            CLS_FAIL=1; AUTHZJSON='{"role":"agent","status":"indeterminate","classified":false}'
          elif [ "$REQCAP_RC" = "0" ]; then
            SIF_Q=0; SIF_VOK=0; SIF_BAD=0; SIF_BAD_T=0
            if [ -f "$SIF_GUARD" ]; then
              SIF_OUT="$(printf '%s' "$BODY" | bash "$SIF_GUARD" check --direction inbound --principal "$FROM" --source agent-comms 2>/dev/null)"; SIF_RC=$?
              # ONE unambiguous verdict: a single JSON object (no second document), exactly one "decision" key, whose value is exactly
              # "pass" (guard exit 0) or "quarantine". Anything else (error, garbage, duplicates, a crash) aborts the classification.
              # jq alone classifies the verdict into a fixed token (never a shell string of peer-influenced text). (1) slurp: exactly ONE top-level
              # document and it is an object (a trailing null/scalar/second document is rejected). (2) stream (decoded keys, so escaped duplicates count):
              # exactly one top-level "decision" scalar leaf and NO event nested under a "decision" key (a container-valued duplicate is rejected).
              printf '%s' "$SIF_OUT" | jq_yn -s 'if length == 1 and (.[0] | type) == "object" then "yes" else "no" end' || SIF_BAD=1
              SIF_DEC="$(printf '%s' "$SIF_OUT" | jq -n --stream -r '[inputs] as $e | [$e[] | select(length == 2 and .[0] == ["decision"])] as $d | [$e[] | select((.[0] | length) >= 2 and .[0][0] == "decision")] as $n | if ($d | length) == 1 and ($n | length) == 0 and $d[0][1] == "pass" then "PASS" elif ($d | length) == 1 and ($n | length) == 0 and $d[0][1] == "quarantine" then "QUARANTINE" else "BAD" end' 2>/dev/null)" || SIF_BAD=1
              # a guard whose own configuration was unreadable is UNAVAILABLE (retry), not a content verdict: never a permanent quarantine
              if [ "$SIF_DEC" = "QUARANTINE" ]; then printf '%s' "$SIF_OUT" | jq_yn '[.reasons[]? | select(. == "guard-config-unreadable" or . == "guard-unreachable")] | if length > 0 then "yes" else "no" end'; case $? in 1) ;; 0) SIF_BAD_T=1 ;; *) SIF_BAD=1 ;; esac; fi
              case "$SIF_DEC" in
                PASS) if [ "$SIF_RC" = "0" ]; then SIF_VOK=1; else SIF_BAD=1; fi ;;
                QUARANTINE) SIF_Q=1 ;;
                *) SIF_BAD=1 ;;
              esac
              [ "$SIF_BAD" = "1" ] || [ "$SIF_BAD_T" = "1" ] && { SIF_Q=0; SIF_VOK=0; }
            fi
            if [ "$SIF_BAD_T" = "1" ]; then
              CLS_FAIL_T=1; TRANSIENT_WHY="guard configuration unreadable"
            elif [ "$SIF_BAD" = "1" ]; then
              CLS_FAIL=1
            elif [ "$SIF_Q" = "1" ]; then
              # a failed quarantine write must not be stamped `quarantined` (the daemon could then no longer retry it from `received`)
              SIF_META="${SIF_OUT:-}"; [ -n "$SIF_META" ] || SIF_META='{}'
              if quarantine_message "$FROM" "$TS" "$BODY" "$TYPE" "$GROUP" "$NAME" "$NPUB" "$SIF_META" "$MSGID"; then ledger_stage "$MSGID" quarantined '{"reason":"sif"}' || CLS_FAIL=1; else CLS_FAIL=1; fi
            else
              # A bare-DM consult.request is a question that needs an answer: besides the consult-event record (the coordinator review path
              # stays), hand it to the worker's normal dispatch/wake path when wake is on, so it is never left silently `classified`
              # (issue #140). Gates: dm + canonical id + `chat` (consult alone never buys a model turn) + a real guard verdict + a readable,
              # well-formed peer allowlist. EVERY precondition is evaluated BEFORE any side effect: if one is indeterminate the whole
              # classification aborts (CLS_FAIL: no event, no stage, the daemon retries); a definite "not eligible" just stays record-only.
              WAKE_NEW=0; WAKE_ABORT=0; WAKE_ABORT_T=0
              # Only a message that could ACTUALLY wake (direct DM consult.request, canonical id, sender holds chat here and consult above) is affected by an
              # indeterminate wake config / identity / ledger CLI; group consults and consult-only senders stay record-only whatever the config is.
              if [ "$ENV_KIND" = "consult.request" ] && [ "$TYPE" = "dm" ] && [[ "$MSGID" =~ ^[0-9a-f]{64}$ ]] \
                 && { [ "$A2A_WAKE_ON" = "1" ] || [ "$A2A_WAKE_ERR" = "1" ]; }; then
                printf '%s' "$CAPS" | jq_yn 'if index("chat") != null then "yes" else "no" end'; CHATRC=$?
                case "$CHATRC" in
                  0)
                    if [ "$A2A_WAKE_ERR" = "1" ] && [ "$A2A_WAKE_CLI_MISSING" != "1" ]; then
                      WAKE_ABORT_T=1   # operator-fixable infrastructure fault: retried forever, never budgeted away into a silent success
                    elif [ "$A2A_WAKE_ERR" = "1" ]; then
                      # the wake config is readable and enabled but the ledger CLI cannot be located: only a sender OFF the well-formed allowlist is definitely record-only
                      PMODE="$(wake_pmode)" || PMODE=bad
                      [ "$PMODE" = "nonmember" ] || WAKE_ABORT_T=1
                    else
                      # ONE read decides the allowlist: "none" (absent/empty) | "member" | "nonmember" | "bad" (not a list of exactly-64-lowercase-hex strings)
                      PMODE="$(wake_pmode)" || WAKE_ABORT=1
                      WVERDICT="$(jq -nc --arg skill "$REQ_CAP" --arg v "$ENV_KIND" '{wake:true, kind:"a2a.message", skill:$skill, peerVerb:$v, noReply:false}' 2>/dev/null)" || WAKE_ABORT=1
                      printf '%s' "$WVERDICT" | jq -s -e --arg skill "$REQ_CAP" 'length == 1 and (.[0] | .wake == true and .kind == "a2a.message" and .skill == $skill and .peerVerb == "consult.request" and .noReply == false)' >/dev/null 2>&1 || WAKE_ABORT=1
                      if [ "$SIF_VOK" != "1" ]; then WAKE_ABORT=1; fi
                      if [ "$WAKE_ABORT" != "1" ]; then
                        case "$PMODE" in
                          none|member) if [ "$SELF_FAIL" = "1" ]; then WAKE_ABORT_T=1; else WAKE_NEW=1; fi ;;   # the identity matters only for a sender the allowlist lets through
                          nonmember) ;;
                          *) WAKE_ABORT=1 ;;   # unreadable config or a malformed `peers` value: never treated as unrestricted
                        esac
                      fi
                    fi ;;
                  1) ;;
                  *) WAKE_ABORT=1 ;;
                esac
              fi
              if [ "$WAKE_NEW" = "1" ]; then
                node "$A2A_INBOX_CLI" get "$MSGID" --project "${CLAUDE_PROJECT_DIR:-$HOOK_DIR/../..}" >/dev/null 2>&1; case $? in 0|3) ;; *) WAKE_ABORT_T=1; WAKE_NEW=0 ;; esac   # 0 found, 3 no spool record; anything else = the ledger CLI is failing
              fi
              if [ "$WAKE_ABORT_T" = "1" ]; then CLS_FAIL_T=1; TRANSIENT_WHY="wake configuration / identity / ledger CLI unavailable"
              elif [ "$WAKE_ABORT" = "1" ]; then CLS_FAIL=1
              else
                rc_enqueue_event "$FROM" "$TS" "$BODY" "$NPUB" "$NAME" >/dev/null 2>&1 || CLS_FAIL=1
                if [ "$CLS_FAIL" != "1" ] && [ "$WAKE_NEW" = "1" ]; then ledger_stage "$MSGID" queued "$WVERDICT" || CLS_FAIL=1; fi
              fi
            fi
            AUTHZJSON="$(jq -nc --arg name "$NAME" --arg kind "$ENV_KIND" --argjson q "$SIF_Q" \
              '{role:"agent", status:"authorized", unicityName:$name, peerVerb:$kind, sifQuarantined:($q==1), classified:true}')"
          else
            # Authorized but NOT granted the capability this peer verb needs → default-deny.
            # Stash the envelope so granting the missing cap later replays it (issue #14).
            stash_deferred "$FROM" "$TS" "$BODY" "$NPUB" "$NAME" "$ENV_KIND" "$MSGID"
            AUTHZJSON="$(jq -nc --arg name "$NAME" --arg kind "$ENV_KIND" --arg cap "$REQ_CAP" \
              '{role:"agent", status:"authorized", unicityName:$name, peerVerb:$kind, capMissing:$cap, deferred:true, classified:true}')"
          fi
        else
          # --- Non-team message: existing 1:1 capability-scoped request path (unchanged) ---
          # Content-guard (SIF) BEFORE dispatch — mirror the concierge backend's fail-closed
          # ingestion guard. A flagged (or fail-closed guard-error) body is QUARANTINED and
          # never dispatched; a clean body is queued for the capability-scoped processor.
          SIF_Q=0
          if [ -f "$SIF_GUARD" ]; then
            # NB: sif-guard exits 10 on quarantine (0 on pass). Capture stdout via $() —
            # which ignores the exit code — and do NOT chain `|| echo` (a non-zero exit is
            # the quarantine signal, not a failure, and would corrupt the captured JSON).
            SIF_TEXT="$DISPLAY_BODY"; [ -n "$ENV_TOPIC" ] && SIF_TEXT="$DISPLAY_BODY"$'\n'"$ENV_TOPIC"
            SIF_OUT="$(printf '%s' "$SIF_TEXT" | bash "$SIF_GUARD" check --direction inbound --principal "$FROM" --source agent-comms 2>/dev/null)"
            sif_verdict
          fi
          if [ "$SIF_UNAVAIL" = "1" ]; then CLS_FAIL_T=1; TRANSIENT_WHY="guard configuration unreadable"; elif [ "$SIF_Q" = "1" ]; then
            quarantine_message "$FROM" "$TS" "$DISPLAY_BODY" "$TYPE" "$GROUP" "$NAME" "$NPUB" "$SIF_OUT" "$MSGID" || CLS_FAIL=1; ledger_stage "$MSGID" quarantined '{"reason":"sif"}' || CLS_FAIL=1
          elif [ "$A2A_WAKE_ERR" = "1" ] && [ "$TYPE" = "dm" ]; then
            # the wake state is UNKNOWN (unreadable / zero-byte config, or the ledger CLI cannot be located): retry, never a legacy record
            CLS_FAIL_T=1; TRANSIENT_WHY="wake configuration unreadable"
          else
            # --- Single-owner routing (see WAKE OWNERSHIP above). The headless worker takes a
            # plain DM ONLY when wake is opted in, the DM carries a canonical id, and the sender
            # holds the capability it needs (requested skill, else `chat`) and passes the optional
            # peer allowlist. Anything else keeps the legacy work item (interactive review path),
            # which is exactly where out-of-scope asks get refused. Receipts never wake anything.
            WAKE=0; WAKE_KIND="${ENV_KIND:-a2a.message}"
            if [ "$A2A_WAKE_ON" = "1" ] && [ "$TYPE" = "dm" ] && [[ "$MSGID" =~ ^[0-9a-f]{64}$ ]]; then
              case "$ENV_KIND" in ""|a2a.message|a2a.reply|a2a.receipt|a2a.thread.sync|a2a.thread.batch|a2a.thread.merge) WAKE=1 ;; esac
            fi
            # A2A thread CONTROL kinds (sync request / batch response) are protocol traffic between thread-capable agents: they never wake a
            # model and never become a legacy work item (even when wake is off). They are handled by the worker's thread service, which re-checks
            # authorization and membership itself. Anything arriving while wake/the ledger is unavailable is dropped as `loop_suppressed`.
            # a2a.thread.merge carries no text: it is only meaningful to the thread service. With threads off it must not wake a model.
            THREADS_ON=0
            if [ "$A2A_WAKE_ON" = "1" ] && jq -e '.thread.enabled == true' "$A2A_WAKE_CFG" >/dev/null 2>&1; then THREADS_ON=1; fi
            case "$ENV_KIND" in a2a.thread.sync|a2a.thread.batch|a2a.thread.merge)
              if [ "$WAKE" != "1" ] || { [ "$ENV_KIND" = "a2a.thread.merge" ] && [ "$THREADS_ON" != "1" ]; }; then
                ledger_stage "$MSGID" loop_suppressed "$(jq -nc --arg k "$ENV_KIND" '{wake:false,kind:$k,ignored:true}')" || CLS_FAIL=1
                WAKE=2
              fi ;;
            esac
            if [ "$WAKE" = "2" ]; then :
            elif [ "$WAKE" = "1" ] && { [ "$WAKE_KIND" = "a2a.receipt" ] || [ "$WAKE_KIND" = "a2a.thread.sync" ] || [ "$WAKE_KIND" = "a2a.thread.batch" ]; }; then
              ledger_stage "$MSGID" loop_suppressed "$(jq -nc --arg k "$WAKE_KIND" '{wake:false,kind:$k}')" || CLS_FAIL=1
            elif [ "$WAKE" = "1" ]; then
              NEED_CAP="${REQ_SKILL:-chat}"
              PEER_OK=1
              # Destructive/outward capabilities (rebuild-reload-service, review-merge-pr) need OWNER confirmation,
              # enforced only on the legacy path — a headless wake must never act on them.
              ROUTE_FAIL=0
              DESTR="$(bash "$REGISTRY" is-destructive-cap "$NEED_CAP" 2>/dev/null)"   # exit 0/1 both carry an answer on stdout; anything but yes|no is an outage
              case "$DESTR" in yes) PEER_OK=0 ;; no) ;; *) ROUTE_FAIL=1 ;; esac
              printf '%s' "$A2A_WAKE_SNAP" | jq_yn --arg f "$FROM" '(.peers // []) as $p | if ($p | type) != "array" then "no" elif ($p | length) == 0 or ($p | index($f)) != null then "yes" else "no" end'
              case $? in 0) ;; 1) PEER_OK=0 ;; *) ROUTE_FAIL=1 ;; esac
              printf '%s' "$CAPS" | jq_yn --arg c "$NEED_CAP" 'if index($c) != null then "yes" else "no" end'; CAPOK=$?
              [ "$CAPOK" -gt 1 ] && ROUTE_FAIL=1
              VERDICT="$(jq -nc --arg k "$WAKE_KIND" --arg skill "$REQ_SKILL" --arg rt "$ENV_REPLYTO" \
                '{wake:true, kind:$k, skill:$skill, inReplyTo:$rt, noReply:($k=="a2a.reply")}' 2>/dev/null)" || ROUTE_FAIL=1
              printf '%s' "$VERDICT" | jq_yn --arg k "$WAKE_KIND" 'if .wake == true and .kind == $k then "yes" else "no" end' || ROUTE_FAIL=1   # a verdict without wake:true is ignored by the worker forever
              if [ "$ROUTE_FAIL" = "1" ]; then
                CLS_FAIL_T=1; TRANSIENT_WHY="wake routing lookup failed"
              elif [ "$PEER_OK" = "1" ] && [ "$CAPOK" = "0" ]; then
                ledger_stage "$MSGID" queued "$VERDICT" || CLS_FAIL=1
                # No spool record (message came via the polling fallback) → nowhere durable for the
                # worker to find it: hand it to the legacy work item instead of stamping it into a void.
                [ "$LEDGER_ABSENT" = "1" ] && WAKE=0
              elif [ "$WAKE_KIND" = "a2a.thread.merge" ]; then
                # A merge carries no text and is only meaningful to the thread service: an ineligible sender (peer allowlist, missing
                # capability, destructive thread.skill) must NEVER turn it into an (empty) legacy work item. Ignore it.
                ledger_stage "$MSGID" loop_suppressed "$(jq -nc --arg k "$WAKE_KIND" '{wake:false,kind:$k,ignored:true}')" || CLS_FAIL=1
                WAKE=2
              else
                WAKE=0   # not eligible → legacy work item below
              fi
            fi
            if [ "$WAKE" != "1" ] && [ "$WAKE" != "2" ] && [ "$ENV_KIND" != "a2a.thread.merge" ]; then
              enqueue_workitem "$FROM" "$TS" "$DISPLAY_BODY" "$TYPE" "$GROUP" "$NAME" "$NPUB" "$CAPS" "$REQ_SKILL" "$MSGID" || CLS_FAIL=1
            fi
          fi
          AUTHZJSON="$(jq -nc --arg name "$NAME" --argjson caps "$CAPS" --arg skill "$REQ_SKILL" --argjson q "$SIF_Q" \
            '{role:"agent", status:"authorized", unicityName:$name, capabilities:$caps, requestedSkill:$skill, sifQuarantined:($q==1), classified:true}')"
        fi
        ;;
      denied)
        AUTHZJSON='{"role":"agent","status":"denied","classified":true}'
        ledger_stage "$MSGID" denied '{"reason":"registry_denied"}' || CLS_FAIL=1
        ;;
      *)  # pending | unknown | peer → queue for owner authorization, act on nothing
        # Impersonation guard: a message CLAIMING a name already tied to a DIFFERENT
        # pubkey is a possible impersonation. We surface the discrepancy to the owner and
        # keep it pending — the claimed name never grants anything; only the pubkey does.
        SUSPECT=""; PENDING_CAP=0
        if [ -n "$CLAIMED_NAME" ]; then
          SUSPECT="$(bash "$REGISTRY" find-name "$CLAIMED_NAME" 2>/dev/null \
            | jq -r --arg me "$FROM" '[ .[] | select(.pubkey != $me) ] | (first.pubkey // "")' 2>/dev/null || echo "")"
        fi
        EXTRA=()
        [ -n "$REQ_SKILL" ] && EXTRA+=(--skill "$REQ_SKILL")
        [ -n "$SUSPECT" ] && EXTRA+=(--suspect-of "$SUSPECT")
        [ -n "$ENV_NPUB" ] && EXTRA+=(--npub "$ENV_NPUB")
        bash "$REGISTRY" upsert-pending --pubkey "$FROM" --name "$CLAIMED_NAME" \
          --intro "${DISPLAY_BODY:0:2000}" --type "$TYPE" --group "$GROUP" \
          ${EXTRA[@]+"${EXTRA[@]}"} >/dev/null 2>&1 \
          || { URC=$?; if [ "$URC" = 75 ]; then CLS_FAIL_T=1; elif [ "$URC" = 6 ]; then PENDING_CAP=1; else CLS_FAIL=1; fi; }   # registry write failed: leave unclassified, the daemon retries (a lock timeout is transient and not budgeted)
        # First-contact chicken-and-egg (issue #14): a pending sender's opening COORDINATION
        # envelope would otherwise be dropped. Stash it (keyed by hex) so `authorize <sender>`
        # replays it — no manual re-send needed. Only coordination verbs have a replay path.
        DEFERRED=false
        if [ "$PENDING_CAP" = 1 ]; then
          # The pending list is full of FRESH entries (flood of throwaway keys): this sender is NOT added to the
          # owner's list, but the message stays in the ledger for review (a2a-doctor messages_review). Not a failure, not retried.
          PENDING_CAP_N=$((PENDING_CAP_N + 1))
          ledger_stage "$MSGID" review '{"reason":"pending_cap_full"}' || CLS_FAIL=1
          AUTHZJSON='{"role":"agent","status":"pending_cap","classified":true}'
        else
        if is_coord_verb "$ENV_KIND"; then
          stash_deferred "$FROM" "$TS" "$BODY" "$ENV_NPUB" "$CLAIMED_NAME" "$ENV_KIND" "$MSGID"
          DEFERRED=true
        fi
        ledger_stage "$MSGID" review '{"reason":"sender_not_authorized"}' || CLS_FAIL=1
        NAME2="$(bash "$REGISTRY" get "$FROM" 2>/dev/null | jq -r '.unicityName // ""' 2>/dev/null || echo "")"
        AUTHZJSON="$(jq -nc --arg name "$NAME2" --arg suspect "$SUSPECT" --argjson deferred "$DEFERRED" \
          '{role:"agent", status:"pending", unicityName:$name, impersonationSuspect:($suspect!=""), deferred:$deferred, classified:true}')"
        fi
        ;;
    esac
  fi

  # A message that is NOT the triggering one is simply left pending (never counted, never failing this run): its own hook run owns its retries.
  if { [ "$CLS_FAIL" = "1" ] || [ "$CLS_FAIL_T" = "1" ]; } && [ "$OWN" != "1" ]; then
    echo "classify-inbound: message ${MSGID:0:12} (not the trigger) is not classifiable right now — left pending" >&2
    continue
  fi
  if [ "$CLS_FAIL" != "1" ] && [ "$CLS_FAIL_T" = "1" ]; then
    echo "classify-inbound: transient failure (${TRANSIENT_WHY:-registry lock timeout}) for message ${MSGID:0:12} — left unclassified for retry (not counted against the retry budget)" >&2
    RC=1; [ -n "${A2A_TRIGGER_ID:-}" ] && RC=75
    continue
  fi
  if [ "$CLS_FAIL" = "1" ] && [ -n "${A2A_TRIGGER_ID:-}" ]; then
    # A hook run triggered by a message NEVER stamps a failure and never consumes the classifier's own budget: it exits 75 (infrastructure: the daemon retries
    # without counting it toward terminal `failed`). Only an untriggered run (poll fallback) keeps the bounded legacy semantics below.
    echo "classify-inbound: durable write / lookup failed for message ${MSGID:0:12} — left unclassified, exit 75 so the daemon retries" >&2
    RC=75
    continue
  fi
  if [ "$CLS_FAIL" = "1" ]; then
    # A durable write for this message failed: do NOT stamp it. It stays `.authz == null`, so the
    # next classifier run (daemon hook retry / poll) retries it; all ids are deterministic, so the
    # retry is idempotent. The non-zero exit makes the failure visible to the daemon.
    # Retry budget: a message whose write can NEVER succeed (hostile/odd field values) must not make the
    # classifier fail forever — that would mark every later, healthy message's hook as failed too. After
    # CLASSIFY_MAX_FAILS attempts it is stamped with a visible failed verdict (and ledger `failed`).
    FAILDIR="$STATE_DIR/classify-fails"; mkdir -p "$FAILDIR" 2>/dev/null || true
    FKEY="${MSGID:-$(printf '%s|%s' "$FROM" "$BODY" | { sha1sum 2>/dev/null || shasum 2>/dev/null; } | cut -c1-16)}"; FKEY="${FKEY//[^A-Za-z0-9]/_}"
    FN="$(( $(cat "$FAILDIR/$FKEY" 2>/dev/null || echo 0) + 1 ))"; echo "$FN" > "$FAILDIR/$FKEY" 2>/dev/null || true
    if [ "$FN" -ge "${CLASSIFY_MAX_FAILS:-5}" ]; then
      echo "classify-inbound: message ${MSGID:0:12} failed $FN times — marked classify_failed (operator-visible), not retried further" >&2
      # the terminal ledger write must SUCCEED before the failure stamp is applied (a swallowed failure would let the daemon record `classified` over a record still `received`)
      ledger_stage "$MSGID" failed '{"reason":"classify_failed_repeatedly"}' || { echo "classify-inbound: could not record the failed state in the ledger — left pending" >&2; RC=1; continue; }
      stamp_body_file
      jq -nc --arg from "$FROM" --arg ts "$TS" --rawfile body "$STAMP_BODYF" --arg id "$MSGID" \
        '{id:$id, from:$from, ts:$ts, authz:{role:"agent", status:"classify_failed", classified:true}} + (if $id == "" then {body:$body} else {} end)' >> "$STAMPS_FILE"
      continue
    fi
    echo "classify-inbound: durable write failed for message ${MSGID:0:12} (attempt $FN) — left unclassified for retry" >&2
    RC=1
    continue
  fi
  stamp_body_file
  jq -nc --arg from "$FROM" --arg ts "$TS" --rawfile body "$STAMP_BODYF" --arg id "$MSGID" \
    --argjson authz "$AUTHZJSON" '{id:$id, from:$from, ts:$ts, authz:$authz} + (if $id == "" then {body:$body} else {} end)' >> "$STAMPS_FILE"
done 3<<< "$UNCLASSIFIED_MSGS"
[ "$PENDING_CAP_N" -gt 0 ] && echo "classify-inbound: pending cap full — $PENDING_CAP_N message(s) from new senders held out of the owner list (ledger review/pending_cap_full)" >&2
[ "$CLS_LEFT" -gt 0 ] && echo "classify-inbound: time budget (${CLS_BUDGET_S}s) spent — $CLS_LEFT older message(s) left unclassified for the next run" >&2

# --- Apply authz stamps to the message file atomically (match by content, not index,
#     so a concurrent append by the daemon is never clobbered) ---
if [ -s "$STAMPS_FILE" ]; then
  (
    # never run the read-modify-write without the lock: on timeout report failure (the messages stay unclassified and the daemon retries)
    _pflock "$LOCK" 5 2>/dev/null || { echo "classify-inbound: lock timeout on $STATE_FILE — stamps NOT applied" >&2; exit 75; }
    if [ -f "$STATE_FILE" ]; then
      TMP="$STATE_FILE.tmp.$$"
      # O(messages + stamps): index the stamps ONCE by message id (id-less legacy messages use a composite content key), then look each
      # unclassified message up by key. The first stamp for a key wins, as before.
      if jq --slurpfile stamps "$STAMPS_FILE" '
        ($stamps | reduce .[] as $s ({};
            (if (($s.id // "") != "") then "i:" + $s.id else ["c", $s.from, $s.ts, $s.body] | tojson end) as $k
            | if has($k) then . else . + {($k): $s.authz} end)) as $idx
        | .messages |= map(
            if (.authz != null) then .
            else
              (if ((.id // "") != "") then "i:" + .id else ["c", (.from // ""), (.timestamp // ""), (.body // "")] | tojson end) as $k
              | if ($idx | has($k)) then (. + {authz: $idx[$k]} | del(.reeval)) else . end
            end)
      ' "$STATE_FILE" > "$TMP" 2>/dev/null && mv "$TMP" "$STATE_FILE" 2>/dev/null; then
        :
      else
        rm -f "$TMP" 2>/dev/null || true
        echo "classify-inbound: could not apply authz stamps to $STATE_FILE" >&2
        exit 74
      fi
    fi
  ) 9>"$LOCK" || { SRC=$?; RC=$SRC; }
fi

rebuild_pending_surface || { [ "$RC" -ne 0 ] || RC=74; }
# POSTCONDITION: a run triggered by a message exits 0 ONLY if that message now carries an authz stamp in the state file. Anything else (a transient fault,
# an unreadable config, a failed re-arm, a message another path left pending) is 75: the daemon retries it. A success can never mean "left unclassified".
if [ "$RC" -eq 0 ] && [ -n "${A2A_TRIGGER_ID:-}" ]; then
  trigger_stamped
  case $? in 0) ;; *) echo "classify-inbound: trigger ${A2A_TRIGGER_ID:0:12} has no authz stamp (or the state file is unreadable) — exit 75 so the daemon retries" >&2; RC=75 ;; esac
fi
echo "A2A_TIMING cls secs=$((SECONDS - _CLS_T0)) verdicts=${_CLS_VERDICTS:-none}" >&2
exit "$RC"
