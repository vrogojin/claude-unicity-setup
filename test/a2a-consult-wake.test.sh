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

hex() { printf '%02x%s' "$1" "$(printf 'e%.0s' $(seq 1 62))"; }   # distinct high-order bytes: id prefixes never collide
SELF="$(printf 'b%.0s' $(seq 1 64))"
CONSULTER="$(printf 'a%.0s' $(seq 1 63))1"
NOCONSULT="$(printf 'a%.0s' $(seq 1 63))2"
STRANGER="$(printf 'a%.0s' $(seq 1 63))3"
OFFLIST="$(printf 'a%.0s' $(seq 1 63))4"
CONSULTONLY="$(printf 'a%.0s' $(seq 1 63))5"
CHATPEER="$(printf 'a%.0s' $(seq 1 63))6"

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

# SIF stub: quarantines anything containing EVIL (exit 10), exactly the sif-guard contract.
cat > "$HK/sif-guard.sh" <<'SH'
#!/bin/bash
B="$(cat)"
case "$B" in *EVIL*) echo '{"status":"flagged","decision":"quarantine","reasons":["stub"]}'; exit 10;; esac
echo '{"status":"clean","decision":"pass"}'; exit 0
SH
authorize() { bash "$HK/agent-registry.sh" upsert-pending --pubkey "$1" --name "peer-${1:0:4}-${1: -1}" --intro hi >/dev/null 2>&1; bash "$HK/agent-registry.sh" authorize "$1" "$2" >/dev/null 2>&1; }
inbox() { node "$L/a2a-inbox.mjs" "$@" --project "$P"; }
state() { inbox state "$(hex "$1")"; }
deliver() { # <idnum> <from> <body> [type] [raw-id override]
  local m rid; rid="${5:-$(hex "$1")}"; m="$(jq -nc --arg id "$rid" --arg ty "${4:-dm}" --arg from "$2" --arg body "$3" --arg to "$SELF" '{id:$id,type:$ty,from:$from,to:$to,body:$body,timestamp:"2026-01-01T00:00:00Z",wrap_created_at:1767225600,priority:false,read:false}')"
  local rc=0; echo "$m" | inbox put >/dev/null
  if [ "${4:-dm}" = dm ]; then echo "$m" | bash "$HK/on-dm.sh" >/dev/null 2>&1 || rc=$?; else echo "$m" | bash "$HK/on-group-message.sh" >/dev/null 2>&1 || rc=$?; fi
  HOOKRC=$rc
  [ "$rc" = 0 ] || [ "${EXPECT_HOOK_FAIL:-0}" = 1 ] || fail "hook exited $rc for fixture $1"
  # the daemon stamps `classified` after a SUCCESSFUL hook run (sphere-daemon.mjs); emulate it for records the hook left at `received`
  if [ "$rc" = 0 ] && [ "$(state "$1")" = received ]; then inbox stage "$(hex "$1")" classified >/dev/null; fi
}
evn() { find "$SD/agent-consult-events" -type f -name '*.json' 2>/dev/null | wc -l | tr -d ' '; }   # the consult-event queue only (not agent-messages.json)

verdict() { inbox get "$(hex "$1")" | jq -r "$2"; }
# consult.request envelope: kind + id + text, no thread header
cenv() { jq -nc --arg k "$1" --arg i "c$RANDOM$RANDOM" '{a2a:1,kind:$k,id:$i,consult:$i,topic:"which area?",text:"please advise"}'; }
doctor_json() { A2A_DOCTOR_CLASSIFIED_STUCK_MIN="${1:-0.001}" A2A_BRIDGE_DIR="$TMP/br" node "$REPO/lib/a2a-doctor.mjs" --project "$P" --json 2>/dev/null; }
stuck_ids() { doctor_json "${1:-0.001}" | jq -r '.degraded[] | select(.code=="classified_not_dispatched") | .detail.ids[]'; }

mkdir -p "$TMP/ws"
wakecfg() { jq -nc --argjson e "$1" --arg ws "$TMP/ws" --arg p "${2:-}" '{version:1,enabled:$e,harness:"claude",workspace:$ws} + (if $p=="" then {} else {peers:[$p]} end)' > "$P/.claude/agent/a2a-wake.json"; }
authorize "$CONSULTER" "chat,consult"
authorize "$NOCONSULT" "chat"
authorize "$CONSULTONLY" "consult"
authorize "$CHATPEER" "chat"
wakecfg true

echo "=============================================================="
echo " CONSULT.REQUEST WAKE + STUCK-CLASSIFIED DOCTOR (hermetic)"
echo "=============================================================="
echo; echo "── 1. authorized consult peer: wake queued ──"
EV0="$(evn)"
deliver 1 "$CONSULTER" "$(cenv consult.request)"
chk "bare-DM consult.request -> ledger queued for the worker" '[ "$(state 1)" = queued ]'
chk "  ... verdict wake:true, required skill = consult (the worker re-checks it)" '[ "$(verdict 1 .verdict.wake)" = true ] && [ "$(verdict 1 .verdict.skill)" = consult ] && [ "$(verdict 1 .verdict.peerVerb)" = consult.request ]'
chk "  ... the consult-event record for the coordinator path is still written (event queue grew by one)" '[ "$(evn)" = "$((EV0 + 1))" ]'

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

echo; echo "── 2b. consult alone / quarantine / group / malformed id never wake ──"
EV0="$(evn)"
deliver 8 "$CONSULTONLY" "$(cenv consult.request)"
chk "consult-only peer (no chat) -> record-only, NOT woken" '[ "$(state 8)" = classified ]'
chk "  ... but the consult-event record is still written (coordinator path unchanged)" '[ "$(evn)" = "$((EV0 + 1))" ]'
deliver 9 "$CONSULTER" "$(cenv consult.request | jq -c '.text="EVIL"')"
chk "SIF-quarantined consult.request from a consult+chat peer -> quarantined, NOT queued" '[ "$(state 9)" = quarantined ]'
deliver 10 "$CONSULTER" "$(cenv consult.request)" group
chk "group-message consult.request -> NOT queued" '[ "$(state 10)" != queued ]'
Q0="$(doctor_json | jq -r '.queue.byState.queued // 0')"
deliver 11 "$CONSULTER" "$(cenv consult.request)" dm "not-a-canonical-id"
chk "malformed message id -> nothing new is queued (ledger queued count unchanged)" '[ "$(doctor_json | jq -r ".queue.byState.queued // 0")" = "$Q0" ]'
deliver 12 "$CONSULTER" "$(cenv consult.request)"
chk "consult+chat peer -> woken (queued)" '[ "$(state 12)" = queued ]'


echo; echo "── 2c. fail closed (new wake only) ──"
# (the worker-side dispatch of a queued record is covered by the worker suites; the contract tested here is the ledger record + hook exit code)
cp "$HK/sif-guard.sh" "$TMP/sif-guard.ok"
cat > "$HK/sif-guard.sh" <<'SH'
#!/bin/bash
cat >/dev/null; exit 1
SH
EV0="$(evn)"
EXPECT_HOOK_FAIL=1 deliver 13 "$CONSULTER" "$(cenv consult.request)"
chk "guard exits without a verdict -> hook fails (retry), NOT queued, NO coordinator event published" '[ "$HOOKRC" != 0 ] && [ "$(state 13)" = received ] && [ "$(evn)" = "$EV0" ]'
printf '#!/bin/bash\ncat >/dev/null; echo "{}"; exit 0\n' > "$HK/sif-guard.sh"
EV0="$(evn)"; EXPECT_HOOK_FAIL=1 deliver 17 "$CONSULTER" "$(cenv consult.request)"
chk "guard answers without a decision string -> hook fails, NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 17)" = received ] && [ "$(evn)" = "$EV0" ]'
rm -f "$HK/sif-guard.sh"
EV0="$(evn)"; EXPECT_HOOK_FAIL=1 deliver 18 "$CONSULTER" "$(cenv consult.request)"
chk "guard script missing -> hook fails, NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 18)" = received ] && [ "$(evn)" = "$EV0" ]'
cp "$TMP/sif-guard.ok" "$HK/sif-guard.sh"
jq -nc --arg ws "$TMP/ws" '{version:1,enabled:true,harness:"claude",workspace:$ws,peers:{}}' > "$P/.claude/agent/a2a-wake.json"
EV0="$(evn)"; EXPECT_HOOK_FAIL=1 deliver 23 "$CONSULTER" "$(cenv consult.request)"
chk "malformed peers {} -> hook fails (never unrestricted), NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 23)" = received ] && [ "$(evn)" = "$EV0" ]'
jq -nc --arg ws "$TMP/ws" '{version:1,enabled:true,harness:"claude",workspace:$ws,peers:true}' > "$P/.claude/agent/a2a-wake.json"
EXPECT_HOOK_FAIL=1 deliver 14 "$CONSULTER" "$(cenv consult.request)"
chk "allowlist unreadable -> hook fails (retry), message NOT queued" '[ "$HOOKRC" != 0 ] && [ "$(state 14)" = received ]'
wakecfg true
EV0="$(evn)"; chmod 500 "$SD/agent-consult-events"
EXPECT_HOOK_FAIL=1 deliver 15 "$CONSULTER" "$(cenv consult.request)"
chmod 700 "$SD/agent-consult-events"
chk "consult-event enqueue fails -> hook fails (retry), message NOT queued, no event written" '[ "$HOOKRC" != 0 ] && [ "$(state 15)" = received ] && [ "$(evn)" = "$EV0" ]'
deliver 16 "$CONSULTER" "$(cenv consult.request)"
chk "after the fault clears, a fresh consult.request is woken again" '[ "$(state 16)" = queued ]'

echo; echo "── 3. doctor: stuck classified message ──"
# a plain DM from a chat peer that arrived while wake was off, and record-only verbs from a consult+chat peer, all end up classified
OWNERHEX="$(printf 'a%.0s' $(seq 1 63))7"; DESTR="$(printf 'a%.0s' $(seq 1 63))8"
authorize "$OWNERHEX" "chat"; authorize "$DESTR" "chat,review-merge-pr"
printf '{"agent_nametag":"me","owner_npub":"%s","owner_nametag":"","group":{"relays":["ws://127.0.0.1:1"]}}' "$OWNERHEX" > "$P/.claude/agent/config.json"
wakecfg false
deliver 24 "$OWNERHEX" "hello from the owner"
deliver 25 "$DESTR" "$(jq -nc '{a2a:1,kind:"a2a.message",id:"d1",skill:"review-merge-pr",text:"merge it"}')"
deliver 26 "$CONSULTER" "$(cenv consult.request | jq -c '.skill="dev-advice"')"
deliver 20 "$CHATPEER" "hello there"
deliver 21 "$CONSULTER" "$(cenv consult.advise)"
deliver 22 "$CONSULTER" "$(cenv peer.announce)"
wakecfg true
sleep 1
P20="$(hex 20 | cut -c1-10)"
SI="$(stuck_ids)"
chk "classified plain DM that SHOULD have woken (chat peer, wake now enabled) is reported" 'grep -qx "$P20" <<<"$SI"'
chk "  ... consult.advise / peer.announce (record-only verbs) are NOT counted" '! grep -qx "$(hex 21 | cut -c1-10)" <<<"$SI" && ! grep -qx "$(hex 22 | cut -c1-10)" <<<"$SI"'
chk "  ... a registered owner DM and a destructive-skill ask (manual approval) are NOT counted" '! grep -qx "$(hex 24 | cut -c1-10)" <<<"$SI" && ! grep -qx "$(hex 25 | cut -c1-10)" <<<"$SI"'
chk "  ... a consult.request carrying an extra ungranted skill IS counted (the classifier ignores that skill)" 'grep -qx "$(hex 26 | cut -c1-10)" <<<"$SI"'
chk "  ... a woken (queued) consult is not counted" '! grep -qx "$(hex 1 | cut -c1-10)" <<<"$SI"'
chk "  ... consult-only peer and no-consult peer consult.requests are not counted" '! grep -qx "$(hex 8 | cut -c1-10)" <<<"$SI" && ! grep -qx "$(hex 2 | cut -c1-10)" <<<"$SI"'
chk "  ... a quarantined message is not counted" '! grep -qx "$(hex 9 | cut -c1-10)" <<<"$SI"'
A2A_DOCTOR_CLASSIFIED_STUCK_MIN=0.001 A2A_BRIDGE_DIR="$TMP/br" node "$REPO/lib/a2a-doctor.mjs" --project "$P" >/dev/null 2>&1; RC=$?
# precedence (shortened threshold, warning present): DOWN (3) beats DEGRADED (4); with nothing down it is exactly 4. (This doctor has no exit 5.)
NDOWN="$(doctor_json | jq '.down | length')"
chk "  ... exit code: 3 when anything is down (daemon not running here), else exactly 4" 'if [ "$NDOWN" -gt 0 ]; then [ "$RC" = 3 ]; else [ "$RC" = 4 ]; fi'
wakecfg true "$OFFLIST"; SI="$(stuck_ids)"
chk "peer allowlist excludes the sender -> not reported" '! grep -qx "$P20" <<<"$SI"'
wakecfg false
chk "wake disabled (manual mode) -> no stuck warning" '[ -z "$(stuck_ids)" ]'
wakecfg true
chk "below the threshold -> no warning" '[ -z "$(stuck_ids 600)" ]'

echo
if [ "$FAIL" = 0 ]; then echo "a2a-consult-wake: all passed"; else echo "a2a-consult-wake: FAILURES"; fi
exit "$FAIL"
