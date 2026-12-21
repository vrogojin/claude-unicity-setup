#!/bin/bash
# a2a-consult-wake.test.sh — issue #140: a bare-DM consult.request from an authorized peer must reach the worker's wake path
# (ledger `queued`), a message stuck `classified` must show in a2a-doctor, and authorization must stay default-deny.
# No network, no identities, no model.  Run:  bash test/a2a-consult-wake.test.sh
set -uo pipefail

FAIL=0
pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=1; }
chk()  { if eval "$2"; then pass "$1"; else fail "$1 — [$2]"; fi; }

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/a2a-cwake.XXXXXX")"
STATE_DIRS=""
cleanup() { rm -rf "$TMP"; [ -n "${STATE_DIRS:-}" ] && rm -rf $STATE_DIRS; }
trap cleanup EXIT

hex() { printf '%064x' "$1"; }
SELF="$(printf 'b%.0s' $(seq 1 64))"
CONSULTER="$(printf 'a%.0s' $(seq 1 63))1"
NOCONSULT="$(printf 'a%.0s' $(seq 1 63))2"
STRANGER="$(printf 'a%.0s' $(seq 1 63))3"
OFFLIST="$(printf 'a%.0s' $(seq 1 63))4"

P="$TMP/project"; L="$TMP/lib"
mkdir -p "$P/.claude/agent" "$L"
cp -r "$REPO/claude_conf/hooks" "$P/.claude/hooks"
for _m in a2a-inbox.mjs sphere-daemon.mjs a2a-identity.mjs a2a-bridge-lib.mjs a2a-binding.mjs a2a-safe-dir.mjs a2a-lock-core.mjs exit-flush.mjs a2a-platform.mjs a2a-hook-exec.mjs a2a-hook-env.mjs a2a-hook-term.mjs a2a-hook-run.mjs a2a-hook-release.mjs a2a-intake-sched.mjs a2a-thread.mjs a2a-thread-crypto.mjs; do cp "$REPO/lib/$_m" "$L/"; done
echo "// stub" > "$L/sphere-helper.mjs"
printf '{"public_key":"02%s"}' "$SELF" > "$P/.claude/agent/identity.json"
printf '{"agent_nametag":"me","owner_npub":"","owner_nametag":"","group":{"relays":["ws://127.0.0.1:1"]}}' > "$P/.claude/agent/config.json"
HK="$P/.claude/hooks"
SD="$(. "$HK/state-dir.sh" 2>/dev/null && printf '%s' "$STATE_DIR")"
rm -rf "$SD"; mkdir -p "$SD"; STATE_DIRS="$SD"
export CLAUDE_PROJECT_DIR="$P" AGENT_REGISTRY_FILE="$P/.claude/agent/agent-registry.json" TEAM_SPHERE_HELPER="$L/sphere-helper.mjs"

authorize() { bash "$HK/agent-registry.sh" upsert-pending --pubkey "$1" --name "peer-${1:0:4}-${1: -1}" --intro hi >/dev/null 2>&1; bash "$HK/agent-registry.sh" authorize "$1" "$2" >/dev/null 2>&1; }
inbox() { node "$L/a2a-inbox.mjs" "$@" --project "$P"; }
state() { inbox state "$(hex "$1")"; }
deliver() { # <idnum> <from> <body>
  local m; m="$(jq -nc --arg id "$(hex "$1")" --arg from "$2" --arg body "$3" --arg to "$SELF" '{id:$id,type:"dm",from:$from,to:$to,body:$body,timestamp:"2026-01-01T00:00:00Z",wrap_created_at:1767225600,priority:false,read:false}')"
  echo "$m" | inbox put >/dev/null; echo "$m" | bash "$HK/on-dm.sh" >/dev/null 2>&1
  # the daemon stamps `classified` after a successful hook run (sphere-daemon.mjs); emulate it for records the hook left at `received`
  [ "$(state "$1")" = received ] && inbox stage "$(hex "$1")" classified >/dev/null
}

verdict() { inbox get "$(hex "$1")" | jq -r "$2"; }
# consult.request envelope: kind + id + text, no thread header
cenv() { jq -nc --arg k "$1" --arg i "c$RANDOM$RANDOM" '{a2a:1,kind:$k,id:$i,consult:$i,topic:"which area?",text:"please advise"}'; }
doctor_json() { A2A_DOCTOR_CLASSIFIED_STUCK_MIN="${1:-0.001}" A2A_BRIDGE_DIR="$TMP/br" node "$REPO/lib/a2a-doctor.mjs" --project "$P" --json 2>/dev/null; }
stuck_ids() { doctor_json "${1:-0.001}" | jq -r '.degraded[] | select(.code=="classified_not_dispatched") | .detail.ids[]'; }

mkdir -p "$TMP/ws"
wakecfg() { jq -nc --argjson e "$1" --arg ws "$TMP/ws" --arg p "${2:-}" '{version:1,enabled:$e,harness:"claude",workspace:$ws} + (if $p=="" then {} else {peers:[$p]} end)' > "$P/.claude/agent/a2a-wake.json"; }
authorize "$CONSULTER" "chat,consult"
authorize "$NOCONSULT" "chat"
wakecfg true

echo "=============================================================="
echo " CONSULT.REQUEST WAKE + STUCK-CLASSIFIED DOCTOR (hermetic)"
echo "=============================================================="
echo; echo "── 1. authorized consult peer: wake queued ──"
deliver 1 "$CONSULTER" "$(cenv consult.request)"
chk "bare-DM consult.request -> ledger queued for the worker" '[ "$(state 1)" = queued ]'
chk "  ... verdict wake:true, required skill = consult (the worker re-checks it)" '[ "$(verdict 1 .verdict.wake)" = true ] && [ "$(verdict 1 .verdict.skill)" = consult ] && [ "$(verdict 1 .verdict.peerVerb)" = consult.request ]'
chk "  ... the consult-event record for the coordinator path is still written" '[ -n "$(grep -rl "which area" "$SD" 2>/dev/null | head -1)" ]'

echo; echo "── 2. authorization unchanged (default-deny) ──"
deliver 2 "$NOCONSULT" "$(cenv consult.request)"
chk "authorized peer WITHOUT consult cap -> never queued" '[ "$(state 2)" = classified ]'
deliver 3 "$STRANGER" "$(cenv consult.request)"
chk "unknown peer -> review, never queued" '[ "$(state 3)" = review ]'
bash "$HK/agent-registry.sh" deny "$STRANGER" >/dev/null 2>&1
deliver 4 "$STRANGER" "$(cenv consult.request)"
chk "denied peer -> denied, never queued" '[ "$(state 4)" = denied ]'
wakecfg true "$OFFLIST"
deliver 5 "$CONSULTER" "$(cenv consult.request)"
chk "peer allowlist honoured: consult peer not on it -> NOT woken" '[ "$(state 5)" = classified ]'
wakecfg true
deliver 6 "$CONSULTER" "$(cenv consult.advise)"
chk "other peer verbs (consult.advise) stay record-only" '[ "$(state 6)" = classified ]'
wakecfg false
deliver 7 "$CONSULTER" "$(cenv consult.request)"
chk "wake disabled -> unchanged legacy behaviour, not queued" '[ "$(state 7)" = classified ]'
wakecfg true

echo; echo "── 3. doctor: stuck classified message ──"
sleep 1
chk "doctor reports classified_not_dispatched for old classified DMs" '[ -n "$(stuck_ids)" ]'
chk "  ... it does not name the queued (woken) consult message" '! stuck_ids | grep -q "^$(hex 1 | cut -c1-10)$"'
doctor_json >/dev/null; node "$REPO/lib/a2a-doctor.mjs" --project "$P" >/dev/null 2>&1; RC=$?
chk "  ... exit code is degraded (4) or down (3), never 0" '[ "$RC" = 4 ] || [ "$RC" = 3 ]'
wakecfg false
chk "wake disabled (manual mode) -> no stuck warning" '[ -z "$(stuck_ids)" ]'
wakecfg true
chk "below the threshold -> no warning" '[ -z "$(stuck_ids 600)" ]'

echo
if [ "$FAIL" = 0 ]; then echo "a2a-consult-wake: all passed"; else echo "a2a-consult-wake: FAILURES"; fi
exit "$FAIL"
