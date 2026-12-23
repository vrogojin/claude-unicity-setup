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

# jq fault injection: a PATH wrapper that exits 5 when the argv of a jq call contains $JQFAIL_PAT (unset = transparent)
mkdir -p "$TMP/fakebin"; REALJQ="$(command -v jq)"
cat > "$TMP/fakebin/jq" <<SH
#!/bin/bash
if [ -n "\${JQCOUNT:-}" ]; then
  n=\$(( \$(cat "\$JQCOUNT" 2>/dev/null || echo 0) + 1 )); echo "\$n" > "\$JQCOUNT"
  if [ -n "\${JQFAIL_AT:-}" ] && [ "\$n" = "\$JQFAIL_AT" ]; then echo "\$n \$*" | cut -c1-200 >> "\$JQCOUNT.log"; exit 5; fi
fi
if [ -n "\${JQFAIL_PAT:-}" ]; then case "\$*" in *"\$JQFAIL_PAT"*)
  case "\${JQFAIL_MODE:-fail}" in
    garbage) echo "garbage-not-a-verdict"; exit 0 ;;
    after) "$REALJQ" "\$@"; exit 5 ;;
    *) exit 5 ;;
  esac ;; esac; fi
exec "$REALJQ" "\$@"
SH
chmod +x "$TMP/fakebin/jq"
export PATH="$TMP/fakebin:$PATH"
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
  local m rid; rid="${5:-$(hex "$1")}"; m="$(jq -nc --arg id "$rid" --arg ty "${4:-dm}" --arg from "$2" --arg body "$3" --arg to "$SELF" --arg pri "${DELIVER_PRIORITY:-0}" '{id:$id,type:$ty,from:$from,to:$to,body:$body,timestamp:"2026-01-01T00:00:00Z",wrap_created_at:1767225600,priority:($pri=="1"),read:false}')"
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
chk "  ... verdict wake:true, required skill = consult (the worker re-checks it)" '[ "$(verdict 1 .verdict.wake)" = true ] && [ "$(verdict 1 .verdict.skill)" = consult ] && [ "$(verdict 1 .verdict.peerVerb)" = consult.request ] && [ "$(verdict 1 .verdict.kind)" = a2a.message ] && [ "$(verdict 1 .verdict.noReply)" = false ]'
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

echo; echo "── 2d. round-3 fail-closed cases ──"
EV0="$(evn)"; export JQFAIL_PAT='length == 1'
EXPECT_HOOK_FAIL=1 deliver 27 "$CONSULTER" "$(cenv consult.request | jq -c '.text="EVIL"')"
unset JQFAIL_PAT
chk "second guard-decision read fails on a quarantine verdict -> hook fails, NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 27)" != queued ] && [ "$(evn)" = "$EV0" ]'
EV0="$(evn)"; export JQFAIL_PAT='index("chat")'
EXPECT_HOOK_FAIL=1 deliver 28 "$CONSULTER" "$(cenv consult.request)"
unset JQFAIL_PAT
chk "chat-capability lookup itself fails -> hook fails, NOT queued, NO event published" '[ "$HOOKRC" != 0 ] && [ "$(state 28)" != queued ] && [ "$(evn)" = "$EV0" ]'
EV0="$(evn)"; export JQFAIL_PAT='has("peers")'
EXPECT_HOOK_FAIL=1 deliver 29 "$CONSULTER" "$(cenv consult.request)"
unset JQFAIL_PAT
chk "allowlist-mode read fails -> hook fails, NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 29)" != queued ] && [ "$(evn)" = "$EV0" ]'
chmod 500 "$SD/agent-quarantine"
EXPECT_HOOK_FAIL=1 deliver 30 "$CONSULTER" "$(cenv consult.request | jq -c '.text="EVIL again"')"
chmod 700 "$SD/agent-quarantine"
chk "quarantine write fails -> hook fails and the record is NOT stamped quarantined (daemon can retry)" '[ "$HOOKRC" != 0 ] && [ "$(state 30)" = received ]'
jq -nc --arg ws "$TMP/ws" '{version:1,enabled:true,harness:"claude",workspace:$ws,peers:[]}' > "$P/.claude/agent/a2a-wake.json"
deliver 31 "$CONSULTER" "$(cenv consult.request)"
chk "shipped-example shape (peers: []) means unrestricted -> woken" '[ "$(state 31)" = queued ]'
wakecfg true
# the daemon replays a message with a NON-canonical id under the synthetic canonical id the spool derived (sphere-daemon.mjs): same rules as a plain DM
SM="$(jq -nc --arg from "$CONSULTER" --arg body "$(cenv consult.request)" --arg to "$SELF" '{id:"not-a-canonical-id",type:"dm",from:$from,to:$to,body:$body,timestamp:"2026-01-01T00:00:00Z",wrap_created_at:1767225601,priority:false,read:false}')"
SID="$(echo "$SM" | inbox put | jq -r .id)"
echo "$SM" | jq -c --arg id "$SID" '.id=$id' | bash "$HK/on-dm.sh" >/dev/null 2>&1; SRC=$?
chk "synthetic canonical id (daemon replay of a non-canonical id): hook ok, record queued like any plain DM" '[ "$SRC" = 0 ] && [ "$(inbox state "$SID")" = queued ] && [ "$(inbox get "$SID" | jq -r .synthetic)" = true ]'

echo; echo "── 2e. round-4 tri-state cases ──"
cp "$HK/sif-guard.sh" "$TMP/sif-guard.ok"
guardcase() { # <n> <label> <guard-script-body>
  printf '#!/bin/bash\ncat >/dev/null\n%s\n' "$3" > "$HK/sif-guard.sh"
  GN="$1"; EV0="$(evn)"; EXPECT_HOOK_FAIL=1 deliver "$1" "$CONSULTER" "$(cenv consult.request)"
  chk "guard: $2 -> hook fails, NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state $GN)" = received ] && [ "$(evn)" = "$EV0" ]'
}
guardcase 40 'decision "error"' 'echo "{\"decision\":\"error\"}"; exit 0'
guardcase 41 'a pass verdict but exit 1' 'echo "{\"decision\":\"pass\"}"; exit 1'
guardcase 42 'nonempty garbage' 'echo "not json at all"; exit 0'
cp "$TMP/sif-guard.ok" "$HK/sif-guard.sh"
EV0="$(evn)"; export JQFAIL_PAT='(.kind // "")'
EXPECT_HOOK_FAIL=1 deliver 43 "$NOCONSULT" "$(cenv consult.request)"
unset JQFAIL_PAT
chk "envelope-kind read fails (chat-only sender) -> hook fails, NOT woken as a plain DM, nothing recorded" '[ "$HOOKRC" != 0 ] && [ "$(state 43)" = received ] && [ "$(evn)" = "$EV0" ]'
EV0="$(evn)"; export JQFAIL_PAT='.enabled'
EXPECT_HOOK_FAIL=1 deliver 44 "$CONSULTER" "$(cenv consult.request)"
unset JQFAIL_PAT
chk "wake .enabled read fails -> hook fails (not 'disabled'), no event" '[ "$HOOKRC" != 0 ] && [ "$(state 44)" = received ] && [ "$(evn)" = "$EV0" ]'
EV0="$(evn)"; export JQFAIL_PAT='.capabilities'
EXPECT_HOOK_FAIL=1 deliver 45 "$CONSULTER" "$(cenv consult.request)"
unset JQFAIL_PAT
chk "registry capabilities read fails -> hook fails (not 'no grant'), no event" '[ "$HOOKRC" != 0 ] && [ "$(state 45)" = received ] && [ "$(evn)" = "$EV0" ]'
EV0="$(evn)"; export JQFAIL_PAT='index($c)'
EXPECT_HOOK_FAIL=1 deliver 46 "$CONSULTER" "$(cenv consult.request)"
unset JQFAIL_PAT
chk "consult-capability lookup fails -> hook fails (not 'missing grant'), no event" '[ "$HOOKRC" != 0 ] && [ "$(state 46)" = received ] && [ "$(evn)" = "$EV0" ]'
EV0="$(evn)"; export JQFAIL_PAT='has("peers")' JQFAIL_MODE=garbage
EXPECT_HOOK_FAIL=1 deliver 47 "$CONSULTER" "$(cenv consult.request)"
unset JQFAIL_PAT JQFAIL_MODE
chk "allowlist-mode read returns nonempty garbage -> hook fails, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 47)" = received ] && [ "$(evn)" = "$EV0" ]'
EV0="$(evn)"; export JQFAIL_PAT='peerVerb:$v' JQFAIL_MODE=after
EXPECT_HOOK_FAIL=1 deliver 48 "$CONSULTER" "$(cenv consult.request)"
unset JQFAIL_PAT JQFAIL_MODE
chk "verdict builder prints a verdict then exits nonzero -> hook fails, NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 48)" = received ] && [ "$(evn)" = "$EV0" ]'
EV0="$(evn)"; export JQFAIL_PAT='peerVerb:$v' JQFAIL_MODE=garbage
EXPECT_HOOK_FAIL=1 deliver 51 "$CONSULTER" "$(cenv consult.request)"
unset JQFAIL_PAT JQFAIL_MODE
chk "verdict builder prints nonempty garbage with exit 0 -> hook fails, NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 51)" != queued ] && [ "$(evn)" = "$EV0" ]'
for bad in '["'"$CONSULTER"'","'"$CONSULTER"'\n"]' 'null' '["'"$CONSULTER"'",false]' '"not-a-list"'; do
  jq -nc --arg ws "$TMP/ws" --argjson p "$bad" '{version:1,enabled:true,harness:"claude",workspace:$ws,peers:$p}' > "$P/.claude/agent/a2a-wake.json"
  EV0="$(evn)"; EXPECT_HOOK_FAIL=1 deliver 49 "$CONSULTER" "$(cenv consult.request)"
  chk "malformed peers $bad -> hook fails, NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 49)" != queued ] && [ "$(evn)" = "$EV0" ]'
  node "$L/a2a-inbox.mjs" rewind "$(hex 49)" received --project "$P" >/dev/null 2>&1
done
jq -nc --arg ws "$TMP/ws" --arg c "$CONSULTER" '{version:1,enabled:true,harness:"claude",workspace:$ws,peers:[$c]}' > "$P/.claude/agent/a2a-wake.json"
deliver 50 "$CONSULTER" "$(cenv consult.request)"
chk "well-formed non-empty allowlist that LISTS the sender -> woken (positive control)" '[ "$(state 50)" = queued ]'
wakecfg true

echo; echo "── 2f. fault injected at EVERY jq call of one classification (loop over the call index) ──"
# For each call index n, the n-th jq invocation of ONE hook run fails (exit 5, no output). Invariants, for a consult.request:
#   * never queued as a plain DM (a queued record always carries wake:true + peerVerb:consult.request + skill:consult)
#   * a chat-only sender is never queued, whatever fails
#   * a consult+chat sender that gets exit 0 from the hook IS queued (a clean exit with the wake lost = a silent loss the daemon would never retry)
JQC="$TMP/jqcount"   # the call counter is enabled ONLY around the hook run (fixture-building jq calls are not counted)
fault_run() { # <idnum> <from> <fail-at|"">
  rm -f "$SD/agent-messages.json" "$JQC" "$JQC.log"
  local m; m="$(jq -nc --arg id "$(hex "$1")" --arg from "$2" --arg body "$(cenv consult.request)" --arg to "$SELF" '{id:$id,type:"dm",from:$from,to:$to,body:$body,timestamp:"2026-01-01T00:00:00Z",wrap_created_at:1767225600,priority:false,read:false}')"
  echo "$m" | inbox put >/dev/null
  FRC=0; echo "$m" | JQCOUNT="$JQC" JQFAIL_AT="$3" bash "$HK/on-dm.sh" >/dev/null 2>&1 || FRC=$?
  FCALLS="$(cat "$JQC" 2>/dev/null || echo 0)"
}
fault_run 100 "$CONSULTER" ""
K="$FCALLS"
chk "fault loop baseline: the unfaulted run queues the wake and makes a plausible number of jq calls ($K)" '[ "$FRC" = 0 ] && [ "$(state 100)" = queued ] && [ "$K" -gt 10 ] && [ "$K" -lt 150 ]'
BAD=""; n=1
while [ "$n" -le "$K" ]; do
  fault_run $((100 + n)) "$CONSULTER" "$n"
  S="$(state $((100 + n)))"
  [ -s "$JQC.log" ] || BAD="$BAD nofire@$n"   # the intended fault must actually have fired
  if [ "$S" = queued ]; then
    [ "$(verdict $((100 + n)) '[.verdict.wake,.verdict.peerVerb,.verdict.skill]|join(",")')" = "true,consult.request,consult" ] || BAD="$BAD plain-queue@$n"
  elif [ "$FRC" = 0 ]; then BAD="$BAD lost-wake@$n($(head -1 "$JQC.log" 2>/dev/null))"; fi
  n=$((n + 1))
done
chk "chat+consult sender, fault at each of $K jq calls: never queued wrongly, never a clean exit without the wake" '[ -z "$BAD" ]'
[ -z "$BAD" ] || echo "     violations:$BAD" >&2
fault_run 169 "$NOCONSULT" ""; K2="$FCALLS"   # the chat-only path makes its own number of jq calls
BAD=""; n=1
while [ "$n" -le "$K2" ]; do
  fault_run $((170 + n)) "$NOCONSULT" "$n"
  [ -s "$JQC.log" ] || BAD="$BAD nofire@$n"
  [ "$(state $((170 + n)))" = queued ] && BAD="$BAD queued@$n"
  n=$((n + 1))
done
chk "chat-only sender (no consult), fault at each of $K2 jq calls: NEVER queued" '[ -z "$BAD" ]'
[ -z "$BAD" ] || echo "     violations:$BAD" >&2
rm -f "$SD/agent-messages.json"

echo; echo "── 2g. round-6: guard verdict shapes, real-guard config faults, after-output faults, identity/helper ──"
cp "$HK/sif-guard.sh" "$TMP/sif-guard.ok"
guardshape() { # <n> <expect: queued|abort> <label> <guard output printf-format>
  printf '#!/bin/bash\ncat >/dev/null\nprintf %%s %s\nexit 0\n' "$(printf '%q' "$4")" > "$HK/sif-guard.sh"
  EV0="$(evn)"; EXPECT_HOOK_FAIL=1 deliver "$1" "$CONSULTER" "$(cenv consult.request)"
  if [ "$2" = queued ]; then chk "guard $3 -> accepted, woken" '[ "$(state '"$1"')" = queued ]'
  else chk "guard $3 -> rejected: hook fails, NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state '"$1"')" = received ] && [ "$(evn)" = "$EV0" ]'; fi
}
guardshape 60 abort 'escaped duplicate decision key (quarantine then pass)' '{"decisi\u006fn":"quarantine","decision":"pass"}'
guardshape 61 abort 'two JSON documents' '{"decision":"quarantine"}{"decision":"pass"}'
guardshape 62 abort 'decision "pass\n" (trailing newline inside the string)' '{"decision":"pass\n"}'
guardshape 63 abort 'decision key nested only' '{"a":{"decision":"pass"}}'
guardshape 72 abort 'trailing null document after a valid pass' '{"decision":"pass"}null'
guardshape 73 abort 'container-valued duplicate decision key' '{"decision":{"x":1},"decision":"pass"}'
guardshape 74 abort 'scalar document only' '"pass"'
guardshape 64 queued 'valid pass whose reasons mention the word "decision"' '{"status":"clean","decision":"pass","reasons":["decision"],"detail":"decision"}'
cp "$TMP/sif-guard.ok" "$HK/sif-guard.sh"
# the REAL guard script (not the stub): a failed read of .sif.enabled / .sif.required must not look like "disabled"
cp "$REPO/claude_conf/hooks/sif-guard.sh" "$HK/sif-guard.sh"
deliver 65 "$CONSULTER" "$(cenv consult.request)"
chk "real guard, SIF not configured (disabled) -> pass, woken" '[ "$(state 65)" = queued ]'
for pat in '.sif.enabled' '.sif.required'; do
  EV0="$(evn)"; export JQFAIL_PAT="$pat"
  EXPECT_HOOK_FAIL=1 deliver $((66 + ${#pat} % 2)) "$CONSULTER" "$(cenv consult.request)"
  unset JQFAIL_PAT
  chk "real guard, failed read of $pat -> guard unavailable: hook fails (retry), record stays received (NOT quarantined, NOT queued)" '[ "$HOOKRC" != 0 ] && [ "$(state $((66 + ${#pat} % 2)))" = received ]'
done
cp "$TMP/sif-guard.ok" "$HK/sif-guard.sh"

# zero-byte / non-object guard config: the REAL guard reports "unavailable" (retry), never a disabled pass; outbound sees error-failclosed (guard_unavailable)
cp "$REPO/claude_conf/hooks/sif-guard.sh" "$HK/sif-guard.sh"
cp "$P/.claude/agent/config.json" "$TMP/config.keep"
: > "$P/.claude/agent/config.json"
GOUT="$(echo body | bash "$HK/sif-guard.sh" check --direction outbound 2>/dev/null)"; GRC=$?
chk "real guard, zero-byte config -> exit 10 + status error-failclosed (guard unavailable), not a disabled pass" '[ "$GRC" = 10 ] && [ "$(jq -r .status <<<"$GOUT")" = error-failclosed ] && [ "$(jq -r ".reasons[0]" <<<"$GOUT")" = guard-config-unreadable ]'
EV0="$(evn)"; EXPECT_HOOK_FAIL=1 deliver 75 "$CONSULTER" "$(cenv consult.request)"
chk "inbound with a zero-byte guard config -> hook fails (retry), NOT quarantined, NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 75)" = received ] && [ "$(evn)" = "$EV0" ]'
cp "$TMP/config.keep" "$P/.claude/agent/config.json"
cp "$TMP/sif-guard.ok" "$HK/sif-guard.sh"
# empty wake config / empty state file: indeterminate, never "disabled" / "nothing pending"
: > "$P/.claude/agent/a2a-wake.json"
EV0="$(evn)"; EXPECT_HOOK_FAIL=1 deliver 76 "$CONSULTER" "$(cenv consult.request)"
chk "empty a2a-wake.json -> consult wake indeterminate: hook fails, NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 76)" = received ] && [ "$(evn)" = "$EV0" ]'
wakecfg true
: > "$SD/agent-messages.json"; bash "$HK/classify-inbound.sh" >/dev/null 2>&1; ERC=$?
chk "empty state file -> classifier exits nonzero (not 'nothing to classify')" '[ "$ERC" != 0 ]'
rm -f "$SD/agent-messages.json"
# priority-flagged consult is the owner path (never woken); a failed priority read aborts for a normal DM
DELIVER_PRIORITY=1 deliver 77 "$CONSULTER" "$(cenv consult.request)"
chk "priority:true consult.request -> owner path, never queued" '[ "$(state 77)" != queued ]'
EV0="$(evn)"; export JQFAIL_PAT='.priority'
EXPECT_HOOK_FAIL=1 deliver 78 "$CONSULTER" "$(cenv consult.request)"
unset JQFAIL_PAT
chk "priority read fails -> hook fails, NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 78)" != queued ] && [ "$(evn)" = "$EV0" ]'
# failure AFTER correct output (jq prints the right answer, then exits nonzero)
EV0="$(evn)"; export JQFAIL_PAT='has("peers")' JQFAIL_MODE=after
EXPECT_HOOK_FAIL=1 deliver 68 "$CONSULTER" "$(cenv consult.request)"
unset JQFAIL_PAT JQFAIL_MODE
chk "allowlist read prints a valid answer then exits nonzero -> hook fails, NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 68)" = received ] && [ "$(evn)" = "$EV0" ]'
EV0="$(evn)"; export JQFAIL_PAT='--stream' JQFAIL_MODE=after
EXPECT_HOOK_FAIL=1 deliver 69 "$CONSULTER" "$(cenv consult.request)"
unset JQFAIL_PAT JQFAIL_MODE
chk "guard-verdict read prints PASS then exits nonzero -> hook fails, NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 69)" = received ] && [ "$(evn)" = "$EV0" ]'
EV0="$(evn)"; export JQFAIL_PAT='.public_key'
EXPECT_HOOK_FAIL=1 deliver 70 "$CONSULTER" "$(cenv consult.request)"
unset JQFAIL_PAT
chk "identity read fails -> consult wake aborts (hook fails, NOT queued, no event)" '[ "$HOOKRC" != 0 ] && [ "$(state 70)" = received ] && [ "$(evn)" = "$EV0" ]'
# wake enabled but the ledger CLI cannot be located: indeterminate, never "wake off"
EV0="$(evn)"; mv "$L/a2a-inbox.mjs" "$L/a2a-inbox.mjs.away"
m="$(jq -nc --arg id "$(hex 71)" --arg from "$CONSULTER" --arg body "$(cenv consult.request)" --arg to "$SELF" '{id:$id,type:"dm",from:$from,to:$to,body:$body,timestamp:"2026-01-01T00:00:00Z",wrap_created_at:1767225600,priority:false,read:false}')"
HRC=0; echo "$m" | bash "$HK/on-dm.sh" >/dev/null 2>&1 || HRC=$?
mv "$L/a2a-inbox.mjs.away" "$L/a2a-inbox.mjs"
chk "wake enabled but the inbox CLI is not found -> hook fails (no silent legacy record), no event" '[ "$HRC" != 0 ] && [ "$(evn)" = "$EV0" ]'
rm -f "$SD/agent-messages.json"

echo; echo "── 3. doctor: stuck classified message ──"
# a plain DM from a chat peer that arrived while wake was off, and record-only verbs from a consult+chat peer, all end up classified
OWNERHEX="$(printf 'a%.0s' $(seq 1 63))7"; DESTR="$(printf 'a%.0s' $(seq 1 63))8"
ONPUB="$(node -e '
const CH="qpzry9x8gf2tvdw0s3jn54khce6mua7l";const gen=[0x3b6a57b2,0x26508e6d,0x1ea119fa,0x3d4233dd,0x2a1462b3];
const pm=(v)=>{let c=1;for(const x of v){const b=c>>>25;c=((c&0x1ffffff)<<5)^x;for(let i=0;i<5;i++)if((b>>>i)&1)c^=gen[i];}return c;};
const hrp="npub";const bytes=Buffer.from(process.argv[1],"hex");let acc=0,bits=0;const d=[];
for(const b of bytes){acc=(acc<<8)|b;bits+=8;while(bits>=5){bits-=5;d.push((acc>>bits)&31);acc&=(1<<bits)-1;}}if(bits)d.push((acc<<(5-bits))&31);
const ex=[...hrp].map(c=>c.charCodeAt(0)>>5).concat([0],[...hrp].map(c=>c.charCodeAt(0)&31));
const m=pm([...ex,...d,0,0,0,0,0,0])^1;const cs=[0,1,2,3,4,5].map(i=>(m>>>(5*(5-i)))&31);
console.log(hrp+"1"+[...d,...cs].map(x=>CH[x]).join(""));' "$OWNERHEX")"
authorize "$SELF" "chat"; authorize "$OWNERHEX" "chat"; authorize "$DESTR" "chat,review-merge-pr"
printf '{"agent_nametag":"me","owner_npub":"%s","owner_nametag":"","group":{"relays":["ws://127.0.0.1:1"]}}' "$ONPUB" > "$P/.claude/agent/config.json"
wakecfg false
deliver 24 "$OWNERHEX" "hello from the owner"
deliver 25 "$DESTR" "$(jq -nc '{a2a:1,kind:"a2a.message",id:"d1",skill:"review-merge-pr",text:"merge it"}')"
deliver 26 "$CONSULTER" "$(cenv consult.request | jq -c '.skill="dev-advice"')"
DELIVER_PRIORITY=1 deliver 32 "$CHATPEER" "urgent from a priority-flagged DM"
deliver 36 "$CHATPEER" "$(jq -nc '{a2a:1,kind:"a2a.message",id:"th0",thread:[],skill:"review-merge-pr",text:"x"}')"
deliver 33 "$SELF" "self probe"
deliver 35 "$CHATPEER" "$(jq -nc '{a2a:1,kind:42,id:"k42",text:"numeric kind"}')"
deliver 34 "$CHATPEER" "$(jq -nc '{a2a:1,kind:"a2a.message",id:"n42",skill:42,text:"numeric skill"}')"
deliver 20 "$CHATPEER" "hello there"
deliver 21 "$CONSULTER" "$(cenv consult.advise)"
deliver 22 "$CONSULTER" "$(cenv peer.announce)"
wakecfg true
sleep 1
P20="$(hex 20 | cut -c1-10)"
SI="$(stuck_ids)"
chk "classified plain DM that SHOULD have woken (chat peer, wake now enabled) is reported" 'grep -qx "$P20" <<<"$SI"'
chk "  ... consult.advise / peer.announce (record-only verbs) are NOT counted" '! grep -qx "$(hex 21 | cut -c1-10)" <<<"$SI" && ! grep -qx "$(hex 22 | cut -c1-10)" <<<"$SI"'
chk "  ... a registered owner whose owner_npub is bech32 (sender is hex) is NOT counted" '[ -n "$ONPUB" ] && ! grep -qx "$(hex 24 | cut -c1-10)" <<<"$SI"'
chk "  ... a self-probe and a numeric skill:42 ask (classifier routes it manually) are NOT counted" '! grep -qx "$(hex 33 | cut -c1-10)" <<<"$SI" && ! grep -qx "$(hex 34 | cut -c1-10)" <<<"$SI"'
chk "  ... thread:[] with a destructive top-level skill (manual approval) is NOT counted" '! grep -qx "$(hex 36 | cut -c1-10)" <<<"$SI"'
chk "  ... a numeric kind:42 message (classifier routes it manually) is NOT counted" '! grep -qx "$(hex 35 | cut -c1-10)" <<<"$SI"'
chk "  ... a priority-flagged DM is NOT counted" '! grep -qx "$(hex 32 | cut -c1-10)" <<<"$SI"'
chk "  ... a registered owner DM and a destructive-skill ask (manual approval) are NOT counted" '! grep -qx "$(hex 24 | cut -c1-10)" <<<"$SI" && ! grep -qx "$(hex 25 | cut -c1-10)" <<<"$SI"'
chk "  ... a consult.request carrying an extra ungranted skill IS counted (the classifier ignores that skill)" 'grep -qx "$(hex 26 | cut -c1-10)" <<<"$SI"'
chk "  ... a woken (queued) consult is not counted" '! grep -qx "$(hex 1 | cut -c1-10)" <<<"$SI"'
chk "  ... consult-only peer and no-consult peer consult.requests are not counted" '! grep -qx "$(hex 8 | cut -c1-10)" <<<"$SI" && ! grep -qx "$(hex 2 | cut -c1-10)" <<<"$SI"'
chk "  ... a quarantined message is not counted" '! grep -qx "$(hex 9 | cut -c1-10)" <<<"$SI"'
A2A_DOCTOR_CLASSIFIED_STUCK_MIN=0.001 A2A_BRIDGE_DIR="$TMP/br" node "$REPO/lib/a2a-doctor.mjs" --project "$P" >/dev/null 2>&1; RC=$?
# precedence (shortened threshold, warning present): DOWN (3) beats DEGRADED (4); with nothing down it is exactly 4. (This doctor has no exit 5.)
NDOWN="$(doctor_json | jq '.down | length')"
chk "  ... exit code: 3 when anything is down (daemon not running here), else exactly 4" 'if [ "$NDOWN" -gt 0 ]; then [ "$RC" = 3 ]; else [ "$RC" = 4 ]; fi'
cp "$AGENT_REGISTRY_FILE" "$TMP/alt-registry.json"; mv "$AGENT_REGISTRY_FILE" "$TMP/default-registry.moved"
SI2="$(AGENT_REGISTRY_FILE="$TMP/alt-registry.json" stuck_ids)"
mv "$TMP/default-registry.moved" "$AGENT_REGISTRY_FILE"
jq '.agents |= with_entries(.key |= ascii_upcase)' "$TMP/alt-registry.json" > "$TMP/upper-registry.json"
mv "$AGENT_REGISTRY_FILE" "$TMP/default-registry.moved"
SI3="$(AGENT_REGISTRY_FILE="$TMP/upper-registry.json" stuck_ids)"
mv "$TMP/default-registry.moved" "$AGENT_REGISTRY_FILE"
chk "registry keys are matched case-insensitively (upper-case key still authorizes)" 'grep -qx "$P20" <<<"$SI3"'
jq --arg k "$CHATPEER" '.agents[($k | ascii_upcase)] = (.agents[$k] | .status = "denied")' "$TMP/alt-registry.json" > "$TMP/conflict-registry.json"
mv "$AGENT_REGISTRY_FILE" "$TMP/default-registry.moved"
SI4="$(AGENT_REGISTRY_FILE="$TMP/conflict-registry.json" stuck_ids)"
mv "$TMP/default-registry.moved" "$AGENT_REGISTRY_FILE"
chk "conflicting upper/lower-case registry entries (authorized vs denied) -> ambiguous, NOT reported" '! grep -qx "$P20" <<<"$SI4"'
for badp in 'null' '["'"$CONSULTER"'",false]'; do
  jq -nc --arg ws "$TMP/ws" --argjson p "$badp" '{version:1,enabled:true,harness:"claude",workspace:$ws,peers:$p}' > "$P/.claude/agent/a2a-wake.json"
  SIP="$(stuck_ids)"
  chk "malformed peers $badp: a consult.request the worker would reject is NOT reported" '! grep -qx "$(hex 26 | cut -c1-10)" <<<"$SIP"'
done
wakecfg true
chk "AGENT_REGISTRY_FILE override is honoured (peer authorized only in the override registry is still reported)" 'grep -qx "$P20" <<<"$SI2"'
wakecfg true "$OFFLIST"; SI="$(stuck_ids)"
jq -nc --arg ws "$TMP/ws" --arg o "$OFFLIST" '{version:1,enabled:true,harness:"claude",workspace:$ws,peers:[$o,false]}' > "$P/.claude/agent/a2a-wake.json"
SIM="$(stuck_ids)"
chk "malformed off-list peers [other,false]: a plain DM from an unlisted sender is NOT reported" '! grep -qx "$P20" <<<"$SIM"'
for badp in '"not-a-list"' '{"other":true}'; do
  jq -nc --arg ws "$TMP/ws" --argjson p "$badp" '{version:1,enabled:true,harness:"claude",workspace:$ws,peers:$p}' > "$P/.claude/agent/a2a-wake.json"
  SIB="$(stuck_ids)"
  chk "non-list peers $badp restricts like the classifier: plain DM sender NOT reported" '! grep -qx "$P20" <<<"$SIB"'
done
wakecfg true "$OFFLIST"; SI="$(stuck_ids)"
chk "peer allowlist excludes the sender -> not reported" '! grep -qx "$P20" <<<"$SI"'
wakecfg false
chk "wake disabled (manual mode) -> no stuck warning" '[ -z "$(stuck_ids)" ]'
wakecfg true
chk "below the threshold -> no warning" '[ -z "$(stuck_ids 600)" ]'

echo
if [ "$FAIL" = 0 ]; then echo "a2a-consult-wake: all passed"; else echo "a2a-consult-wake: FAILURES"; fi
exit "$FAIL"
