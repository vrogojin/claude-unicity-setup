#!/bin/bash
# a2a-consult-wake.test.sh — issue #140: a bare-DM consult.request from an authorized peer must reach the worker's wake path
# (ledger `queued`) and authorization must stay default-deny; an indeterminate wake state must retry (exit non-zero, trigger-scoped), never end as a
# silent record-only success. Hermetic: no relay, no model.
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
  n=\$(( \$(cat "\$JQCOUNT" 2>/dev/null || echo 0) + 1 )); echo "\$n" > "\$JQCOUNT"; echo "\$n \$*" | cut -c1-700 >> "\$JQCOUNT.all"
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

mkdir -p "$TMP/ws"
wakecfg() { jq -nc --argjson e "$1" --arg ws "$TMP/ws" --arg p "${2:-}" '{version:1,enabled:$e,harness:"claude",workspace:$ws} + (if $p=="" then {} else {peers:[$p]} end)' > "$P/.claude/agent/a2a-wake.json"; }
authorize "$CONSULTER" "chat,consult"
authorize "$NOCONSULT" "chat"
authorize "$CONSULTONLY" "consult"
authorize "$CHATPEER" "chat"
wakecfg true

echo "=============================================================="
echo " CONSULT.REQUEST WAKE (hermetic, classify-inbound.sh integration)"
echo "=============================================================="
echo; echo "── 1. authorized consult+chat peer: wake queued, consult still recorded ──"
EV0="$(evn)"
deliver 1 "$CONSULTER" "$(cenv consult.request)"
chk "bare-DM consult.request -> ledger queued for the worker" '[ "$(state 1)" = queued ]'
chk "  ... full verdict (wake, a2a.message, skill consult, peerVerb consult.request, noReply false)" '[ "$(verdict 1 .verdict.wake)" = true ] && [ "$(verdict 1 .verdict.skill)" = consult ] && [ "$(verdict 1 .verdict.peerVerb)" = consult.request ] && [ "$(verdict 1 .verdict.kind)" = a2a.message ] && [ "$(verdict 1 .verdict.noReply)" = false ]'
chk "  ... the consult-event record for the coordinator path is still written (event queue grew by one)" '[ "$(evn)" = "$((EV0 + 1))" ]'

echo; echo "── 2. authorization unchanged (default-deny); definite no-wake stays record-only ──"
deliver 2 "$NOCONSULT" "$(cenv consult.request)"
chk "authorized peer WITHOUT consult cap -> never queued (deferred)" '[ "$(state 2)" = classified ]'
deliver 3 "$STRANGER" "$(cenv consult.request)"
chk "unknown peer -> review, never queued" '[ "$(state 3)" = review ]'
bash "$HK/agent-registry.sh" deny "$STRANGER" >/dev/null 2>&1
deliver 4 "$STRANGER" "$(cenv consult.request)"
chk "denied peer -> denied, never queued" '[ "$(state 4)" = denied ]'
wakecfg true "$OFFLIST"
deliver 5 "$CONSULTER" "$(cenv consult.request)"
chk "peer allowlist honoured: consult peer not on it -> record-only" '[ "$(state 5)" = classified ]'
wakecfg true
deliver 6 "$CONSULTER" "$(cenv consult.advise)"
chk "other peer verbs (consult.advise) stay record-only" '[ "$(state 6)" = classified ]'
wakecfg false
deliver 7 "$CONSULTER" "$(cenv consult.request)"
chk "wake disabled -> record-only" '[ "$(state 7)" = classified ]'
jq -nc --arg ws "$TMP/ws" '{version:1,enabled:"true",harness:"claude",workspace:$ws}' > "$P/.claude/agent/a2a-wake.json"
deliver 87 "$CONSULTER" "$(cenv consult.request)"
chk "\"enabled\":\"true\" (a string) is NOT enabled -> record-only (no coercion)" '[ "$(state 87)" = classified ]'
wakecfg true
EV0="$(evn)"; deliver 8 "$CONSULTONLY" "$(cenv consult.request)"
chk "consult-only peer (no chat) -> record-only, event still recorded" '[ "$(state 8)" = classified ] && [ "$(evn)" = "$((EV0 + 1))" ]'
deliver 9 "$CONSULTER" "$(cenv consult.request | jq -c '.text="EVIL"')"
chk "SIF-flagged consult.request from a consult+chat peer -> quarantined, NOT queued" '[ "$(state 9)" = quarantined ]'
deliver 10 "$CONSULTER" "$(cenv consult.request)" group
chk "group-message consult.request -> NOT queued" '[ "$(state 10)" != queued ]'
SM="$(jq -nc --arg from "$CONSULTER" --arg body "$(cenv consult.request)" --arg to "$SELF" '{id:"not-a-canonical-id",type:"dm",from:$from,to:$to,body:$body,timestamp:"2026-01-01T00:00:00Z",wrap_created_at:1767225601,priority:false,read:false}')"
SID="$(echo "$SM" | inbox put | jq -r .id)"
echo "$SM" | jq -c --arg id "$SID" '.id=$id' | bash "$HK/on-dm.sh" >/dev/null 2>&1; SRC=$?
chk "synthetic canonical id (daemon replay of a non-canonical id): hook ok, queued like any plain DM" '[ "$SRC" = 0 ] && [ "$(inbox state "$SID")" = queued ] && [ "$(inbox get "$SID" | jq -r .synthetic)" = true ]'
DELIVER_PRIORITY=1 deliver 77 "$CONSULTER" "$(cenv consult.request)"
chk "priority:true consult.request -> owner path, never queued" '[ "$(state 77)" != queued ]'

echo; echo "── 3. infrastructure faults: transient retry, no side effect; unrelated records unaffected ──"
cp "$HK/sif-guard.sh" "$TMP/sif-guard.ok"
rm -f "$SD/agent-messages.json"
printf '#!/bin/bash\ncat >/dev/null\nexit 1\n' > "$HK/sif-guard.sh"
EV0="$(evn)"; EXPECT_HOOK_FAIL=1 deliver 13 "$CONSULTER" "$(cenv consult.request)"
chk "guard exits without a verdict -> hook fails (retry), NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 13)" = received ] && [ "$(evn)" = "$EV0" ]'
rm -f "$HK/sif-guard.sh"; rm -f "$SD/agent-messages.json"
EV0="$(evn)"; EXPECT_HOOK_FAIL=1 deliver 18 "$CONSULTER" "$(cenv consult.request)"
chk "guard script missing -> hook fails (a would-be wake cannot be screened), no event" '[ "$HOOKRC" != 0 ] && [ "$(state 18)" = received ] && [ "$(evn)" = "$EV0" ]'
cp "$TMP/sif-guard.ok" "$HK/sif-guard.sh"; rm -f "$SD/agent-messages.json"
EV0="$(evn)"; chmod 500 "$SD/agent-consult-events"
EXPECT_HOOK_FAIL=1 deliver 15 "$CONSULTER" "$(cenv consult.request)"
chmod 700 "$SD/agent-consult-events"
chk "consult-event enqueue fails -> hook fails, NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 15)" = received ] && [ "$(evn)" = "$EV0" ]'
rm -f "$SD/agent-messages.json"
deliver 16 "$CONSULTER" "$(cenv consult.request)"
chk "after the fault clears, a fresh consult.request is woken again" '[ "$(state 16)" = queued ]'
chmod 500 "$SD/agent-quarantine"; rm -f "$SD/agent-messages.json"
EXPECT_HOOK_FAIL=1 deliver 30 "$CONSULTER" "$(cenv consult.request | jq -c '.text="EVIL again"')"
chmod 700 "$SD/agent-quarantine"
chk "quarantine write fails -> hook fails and the record is NOT stamped quarantined (daemon can retry)" '[ "$HOOKRC" != 0 ] && [ "$(state 30)" = received ]'
# the wake config / identity are unreadable: only a would-be wake retries; everything else is unaffected, and an OLD stuck record never fails a NEW hook
rm -f "$SD/agent-messages.json"; : > "$P/.claude/agent/a2a-wake.json"
EV0="$(evn)"; EXPECT_HOOK_FAIL=1 deliver 76 "$CONSULTER" "$(cenv consult.request)"
chk "empty a2a-wake.json + consult+chat DM -> hook fails (retry), NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 76)" = received ] && [ "$(evn)" = "$EV0" ]'
EV0="$(evn)"; deliver 81 "$CONSULTER" "$(cenv consult.request)" group
chk "  ... while that record is STILL pending, an unrelated GROUP consult succeeds (hook rc 0, event published)" '[ "$HOOKRC" = 0 ] && [ "$(evn)" = "$((EV0 + 1))" ]'
EV0="$(evn)"; deliver 80 "$CONSULTONLY" "$(cenv consult.request)"
chk "  ... and an unrelated consult-only DM too (hook rc 0, event published, classified)" '[ "$HOOKRC" = 0 ] && [ "$(state 80)" = classified ] && [ "$(evn)" = "$((EV0 + 1))" ]'
rm -f "$P/.claude/agent/a2a-wake.json"; mkdir "$P/.claude/agent/a2a-wake.json"; rm -f "$SD/agent-messages.json"
EV0="$(evn)"; EXPECT_HOOK_FAIL=1 deliver 82 "$CONSULTER" "$(cenv consult.request)"
chk "a DIRECTORY at the wake-config path -> retry, not 'disabled'" '[ "$HOOKRC" != 0 ] && [ "$(state 82)" = received ] && [ "$(evn)" = "$EV0" ]'
rmdir "$P/.claude/agent/a2a-wake.json"; ln -s "$TMP/nowhere.json" "$P/.claude/agent/a2a-wake.json"; rm -f "$SD/agent-messages.json"
EV0="$(evn)"; EXPECT_HOOK_FAIL=1 deliver 83 "$CONSULTER" "$(cenv consult.request)"
chk "a DANGLING symlink at the wake-config path -> retry" '[ "$HOOKRC" != 0 ] && [ "$(state 83)" = received ] && [ "$(evn)" = "$EV0" ]'
rm -f "$P/.claude/agent/a2a-wake.json"; wakecfg true; rm -f "$SD/agent-messages.json"
cp "$P/.claude/agent/identity.json" "$TMP/identity.keep"; : > "$P/.claude/agent/identity.json"
EV0="$(evn)"; EXPECT_HOOK_FAIL=1 deliver 84 "$CONSULTER" "$(cenv consult.request)"
chk "zero-byte identity + would-be wake -> retry, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 84)" = received ] && [ "$(evn)" = "$EV0" ]'
wakecfg false; rm -f "$SD/agent-messages.json"
EV0="$(evn)"; deliver 88 "$CONSULTER" "$(cenv consult.request)"
chk "zero-byte identity but wake DISABLED -> record-only, hook ok (wake-specific fault does not block a definite no-wake)" '[ "$HOOKRC" = 0 ] && [ "$(state 88)" = classified ] && [ "$(evn)" = "$((EV0 + 1))" ]'
cp "$TMP/identity.keep" "$P/.claude/agent/identity.json"; wakecfg true
# the ledger CLI / helper cannot be located: a non-zero exit that never burns the retry budget into a silent success
# ledger CLI missing + a sender OFF the (readable) allowlist: definitely record-only (hook ok, event published); a LISTED sender is still retried
rm -f "$SD/agent-messages.json"; wakecfg true "$OFFLIST"; mv "$L/a2a-inbox.mjs" "$L/a2a-inbox.mjs.away"
EV0="$(evn)"; deliver 89 "$CONSULTER" "$(cenv consult.request)"
mv "$L/a2a-inbox.mjs.away" "$L/a2a-inbox.mjs"; wakecfg true
chk "ledger CLI missing + OFF-list sender -> record-only: hook ok, coordinator event published" '[ "$HOOKRC" = 0 ] && [ "$(evn)" = "$((EV0 + 1))" ]'
rm -f "$SD/agent-messages.json"; mv "$L/a2a-inbox.mjs" "$L/a2a-inbox.mjs.away"
m="$(jq -nc --arg id "$(hex 85)" --arg from "$CONSULTER" --arg body "$(cenv consult.request)" --arg to "$SELF" '{id:$id,type:"dm",from:$from,to:$to,body:$body,timestamp:"2026-01-01T00:00:00Z",wrap_created_at:1767225600,priority:false,read:false}')"
HRC=0; for _i in 1 2 3 4 5 6 7; do echo "$m" | CLASSIFY_MAX_FAILS=3 bash "$HK/on-dm.sh" >/dev/null 2>&1; HRC=$?; done
mv "$L/a2a-inbox.mjs.away" "$L/a2a-inbox.mjs"
chk "missing inbox CLI: still non-zero after MORE attempts than the retry budget (never a silent success)" '[ "$HRC" != 0 ]'
rm -f "$SD/agent-messages.json"
# the state file
: > "$SD/agent-messages.json"; bash "$HK/classify-inbound.sh" >/dev/null 2>&1; ERC=$?
chk "empty state file -> classifier exits nonzero (not 'nothing to classify')" '[ "$ERC" != 0 ]'
rm -f "$SD/agent-messages.json"

echo; echo "── 3b. trigger-scoped postcondition, trigger-first scan, symlinked project path ──"
rm -f "$SD/agent-messages.json"
# a run whose trigger id is NOT in the state file may not exit 0 (75), whatever else is classified
printf '{"unread":false,"unread_count":0,"priority_count":0,"messages":[{"type":"dm","from":"%s","body":"x","timestamp":"2026-01-01T00:00:00Z","id":"%s","authz":{"role":"agent","status":"authorized","classified":true}}]}' "$CONSULTER" "$(hex 90)" > "$SD/agent-messages.json"
A2A_TRIGGER_ID="$(hex 91)" bash "$HK/classify-inbound.sh" >/dev/null 2>&1; TRC=$?
chk "trigger absent from the state file -> exit 75 (never 0)" '[ "$TRC" = 75 ]'
A2A_TRIGGER_ID="$(hex 90)" bash "$HK/classify-inbound.sh" >/dev/null 2>&1; TRC=$?
chk "trigger present and stamped -> exit 0" '[ "$TRC" = 0 ]'
rm -f "$SD/agent-messages.json"
# the TRIGGER is scanned first and the exit code is the trigger's alone: an older record stuck on an unreadable wake config does not fail a healthy newer hook
: > "$P/.claude/agent/a2a-wake.json"
EXPECT_HOOK_FAIL=1 deliver 92 "$CONSULTER" "$(cenv consult.request)"
chk "stuck consult (empty wake config) as the trigger -> non-zero, stays received" '[ "$HOOKRC" != 0 ] && [ "$(state 92)" = received ]'
EV0="$(evn)"; deliver 93 "$CONSULTONLY" "$(cenv consult.request)"
chk "  ... a LATER healthy consult-only DM (trigger) succeeds although record 92 is still pending" '[ "$HOOKRC" = 0 ] && [ "$(state 93)" = classified ] && [ "$(evn)" = "$((EV0 + 1))" ]'
chk "  ... and record 92 is still pending in the state file (not stamped, not counted)" '[ "$(jq "[.messages[] | select(.id == \"$(hex 92)\" and .authz == null)] | length" "$SD/agent-messages.json")" = 1 ]'
wakecfg true
EV0="$(evn)"; deliver 94 "$CONSULTER" "$(cenv consult.request)"
chk "  ... once the config is back, the next hook classifies BOTH (the older record 92 is woken too)" '[ "$HOOKRC" = 0 ] && [ "$(state 94)" = queued ]'
rm -f "$SD/agent-messages.json"
# a plain DM from an authorized chat peer: an UNKNOWN wake state is a retry, never a legacy work item
: > "$P/.claude/agent/a2a-wake.json"
EXPECT_HOOK_FAIL=1 deliver 95 "$CHATPEER" "plain text while the wake config is unreadable"
chk "unknown wake state + ordinary DM -> hook fails (retry), NOT classified as a legacy record" '[ "$HOOKRC" != 0 ] && [ "$(state 95)" = received ]'
wakecfg true; rm -f "$SD/agent-messages.json"
# invoked THROUGH a symlinked project path (macOS: /tmp -> /private/tmp, /var -> /private/var)
ln -s "$P" "$TMP/proj-link"
m="$(jq -nc --arg id "$(hex 96)" --arg from "$CONSULTER" --arg body "$(cenv consult.request)" --arg to "$SELF" '{id:$id,type:"dm",from:$from,to:$to,body:$body,timestamp:"2026-01-01T00:00:00Z",wrap_created_at:1767225600,priority:false,read:false}')"
echo "$m" | inbox put >/dev/null
LRC=0; echo "$m" | CLAUDE_PROJECT_DIR="$TMP/proj-link" bash "$HK/on-dm.sh" >/dev/null 2>&1 || LRC=$?
chk "hook invoked through a SYMLINKED project path: ok and the wake is queued" '[ "$LRC" = 0 ] && [ "$(state 96)" = queued ]'
ln -s "$AGENT_REGISTRY_FILE" "$TMP/registry-link.json"
O="$(AGENT_REGISTRY_FILE="$TMP/registry-link.json" bash "$HK/agent-registry.sh" status --strict "$CONSULTER" 2>/dev/null)"; ORC=$?
chk "strict registry status through a SYMLINKED registry file: authorized, exit 0" '[ "$ORC" = 0 ] && [ "$O" = authorized ]'
rm -f "$SD/agent-messages.json"

echo; echo "── 4. the REAL guard script ──"
cp "$REPO/claude_conf/hooks/sif-guard.sh" "$HK/sif-guard.sh"
deliver 65 "$CONSULTER" "$(cenv consult.request)"
chk "SIF not configured (disabled) -> pass, woken" '[ "$(state 65)" = queued ]'
EV0="$(evn)"; rm -f "$SD/agent-messages.json"; export JQFAIL_PAT='.sif.enabled'
EXPECT_HOOK_FAIL=1 deliver 66 "$CONSULTER" "$(cenv consult.request)"
unset JQFAIL_PAT
chk "a failed read of .sif.enabled -> guard unavailable: hook fails (retry), record stays received (NOT quarantined)" '[ "$HOOKRC" != 0 ] && [ "$(state 66)" = received ] && [ "$(evn)" = "$EV0" ]'
cp "$P/.claude/agent/config.json" "$TMP/config.keep"; : > "$P/.claude/agent/config.json"; rm -f "$SD/agent-messages.json"
GOUT="$(echo body | bash "$HK/sif-guard.sh" check --direction outbound 2>/dev/null)"; GRC=$?
chk "zero-byte config -> exit 10 + status error-failclosed + reason guard-config-unreadable (outbound: guard_unavailable), not a disabled pass" '[ "$GRC" = 10 ] && [ "$(jq -r .status <<<"$GOUT")" = error-failclosed ] && [ "$(jq -r ".reasons[0]" <<<"$GOUT")" = guard-config-unreadable ]'
EV0="$(evn)"; EXPECT_HOOK_FAIL=1 deliver 75 "$CONSULTER" "$(cenv consult.request)"
chk "inbound with a zero-byte guard config -> hook fails (retry), NOT quarantined, NOT queued, no event" '[ "$HOOKRC" != 0 ] && [ "$(state 75)" = received ] && [ "$(evn)" = "$EV0" ]'
# an unreadable guard config is TRANSIENT: more attempts than the retry budget still never end as a success
rm -f "$SD/agent-messages.json"; m="$(jq -nc --arg id "$(hex 97)" --arg from "$CONSULTER" --arg body "$(cenv consult.request)" --arg to "$SELF" '{id:$id,type:"dm",from:$from,to:$to,body:$body,timestamp:"2026-01-01T00:00:00Z",wrap_created_at:1767225600,priority:false,read:false}')"
echo "$m" | inbox put >/dev/null; GRC2=0; for _i in 1 2 3 4 5 6 7; do echo "$m" | CLASSIFY_MAX_FAILS=3 bash "$HK/on-dm.sh" >/dev/null 2>&1; GRC2=$?; done
chk "zero-byte guard config: still non-zero after MORE attempts than the retry budget (never a silent success)" '[ "$GRC2" != 0 ] && [ "$(state 97)" = received ]'
rm -f "$SD/agent-messages.json"; EXPECT_HOOK_FAIL=1 deliver 86 "$CHATPEER" "ordinary plain DM"
chk "an ordinary authorized DM while the guard config is unreadable -> retry, NOT quarantined" '[ "$HOOKRC" != 0 ] && [ "$(state 86)" = received ]'
chk "the 'config' diagnostic reports the unreadable config (not 'disabled')" '[ "$(bash "$HK/sif-guard.sh" config 2>/dev/null | jq -r .error)" = guard-config-unreadable ]'
printf '{"sif":{"enabled":true,"required":true}}\n{"sif":{"enabled":true,"required":true}}\n' > "$P/.claude/agent/config.json"
GOUT="$(echo body | bash "$HK/sif-guard.sh" check --direction inbound 2>/dev/null)"; GRC=$?
chk "config with TWO JSON documents -> unavailable (exit 10, error-failclosed), not a disabled pass" '[ "$GRC" = 10 ] && [ "$(jq -r .status <<<"$GOUT")" = error-failclosed ]'
cp "$TMP/config.keep" "$P/.claude/agent/config.json"; cp "$TMP/sif-guard.ok" "$HK/sif-guard.sh"; rm -f "$SD/agent-messages.json"

echo; echo "── 5. strict registry status: exactly one document ──"
RG="$TMP/two-registries.json"; { cat "$AGENT_REGISTRY_FILE"; cat "$AGENT_REGISTRY_FILE"; } > "$RG"
O="$(AGENT_REGISTRY_FILE="$RG" bash "$HK/agent-registry.sh" status --strict "$CONSULTER" 2>/dev/null)"; ORC=$?
chk "two concatenated registry documents -> status --strict exits 5 (registry-unavailable), never two answers" '[ "$ORC" = 5 ] && [ "$O" = registry-unavailable ]'
O="$(bash "$HK/agent-registry.sh" status --strict "$CONSULTER" 2>/dev/null)"; ORC=$?
chk "a normal registry still answers: authorized, exit 0" '[ "$ORC" = 0 ] && [ "$O" = authorized ]'

echo; echo "── 6. fault injected at EVERY jq call of one classification (loop over the call index) ──"
# For each call index n, the n-th jq invocation of ONE hook run fails (exit 5, no output). Invariants for a consult.request:
#   * never queued as a plain DM (a queued record always carries wake:true + peerVerb:consult.request + skill:consult)
#   * a chat-only sender is never queued, whatever fails
#   * a consult+chat sender that gets exit 0 from the hook IS queued (a clean exit with the wake lost = a silent loss the daemon would never retry)
#   * a failing run publishes no coordinator event unless the fault came after the event was written
JQC="$TMP/jqcount"   # the call counter is enabled ONLY around the hook run (fixture-building jq calls are not counted)
fault_run() { # <idnum> <from> <fail-at|"">
  rm -f "$SD/agent-messages.json" "$JQC" "$JQC.log" "$JQC.all"
  local m; m="$(jq -nc --arg id "$(hex "$1")" --arg from "$2" --arg body "$(cenv consult.request)" --arg to "$SELF" --arg pri "${FPRI:-0}" '{id:$id,type:"dm",from:$from,to:$to,body:$body,timestamp:"2026-01-01T00:00:00Z",wrap_created_at:1767225600,priority:($pri=="1"),read:false}')"
  echo "$m" | inbox put >/dev/null
  FEV0="$(evn)"; FRC=0; echo "$m" | JQCOUNT="$JQC" JQFAIL_AT="$3" bash "$HK/on-dm.sh" >/dev/null 2>&1 || FRC=$?
  FEV1="$(evn)"; FCALLS="$(cat "$JQC" 2>/dev/null || echo 0)"
}
fault_run 100 "$CONSULTER" ""
K="$FCALLS"; ENQ_IDX="$(grep -F -e '--arg cid' "$JQC.all" | head -1 | cut -d' ' -f1)"   # the jq call that writes the coordinator event
chk "fault loop baseline: the unfaulted run queues the wake and makes a plausible number of jq calls ($K; event written at call #$ENQ_IDX)" '[ "$FRC" = 0 ] && [ "$(state 100)" = queued ] && [ "$K" -gt 10 ] && [ "$K" -lt 150 ] && [ -n "$ENQ_IDX" ]'
BAD=""; n=1
while [ "$n" -le "$K" ]; do
  fault_run $((100 + n)) "$CONSULTER" "$n"
  S="$(state $((100 + n)))"
  [ -s "$JQC.log" ] || BAD="$BAD nofire@$n"   # the intended fault must actually have fired
  if [ "$S" = queued ]; then
    [ "$(verdict $((100 + n)) '[.verdict.wake,.verdict.peerVerb,.verdict.skill]|join(",")')" = "true,consult.request,consult" ] || BAD="$BAD plain-queue@$n"
  elif [ "$FRC" = 0 ]; then BAD="$BAD lost-wake@$n($(head -1 "$JQC.log" 2>/dev/null))"; fi
  [ "$FRC" != 0 ] && [ "$n" -lt "$ENQ_IDX" ] && [ "$FEV1" != "$FEV0" ] && BAD="$BAD event-before-fault@$n"
  n=$((n + 1))
done
chk "chat+consult sender, fault at each of $K jq calls: never queued wrongly, never a clean exit without the wake, no event before a failing precondition" '[ -z "$BAD" ]'
[ -z "$BAD" ] || echo "     violations:$BAD" >&2
fault_run 169 "$NOCONSULT" ""; K2="$FCALLS"
BAD=""; n=1
while [ "$n" -le "$K2" ]; do
  fault_run $((170 + n)) "$NOCONSULT" "$n"
  [ -s "$JQC.log" ] || BAD="$BAD nofire@$n"
  [ "$(state $((170 + n)))" = queued ] && BAD="$BAD queued@$n"
  n=$((n + 1))
done
chk "chat-only sender (no consult), fault at each of $K2 jq calls: NEVER queued" '[ -z "$BAD" ]'
[ -z "$BAD" ] || echo "     violations:$BAD" >&2
# the classifier's OWN priority read (on-dm.sh reads it first): fail exactly that call
fault_run 79 "$CONSULTER" ""
PRI_IDX="$(grep -F '.priority // false' "$JQC.all" | tail -1 | cut -d' ' -f1)"
fault_run 78 "$CONSULTER" "$PRI_IDX"
chk "classifier's own priority read (call #$PRI_IDX) fails -> hook fails, NOT queued, no event" '[ -n "$PRI_IDX" ] && [ "$FRC" != 0 ] && [ "$(state 78)" != queued ] && [ "$FEV1" = "$FEV0" ]'
rm -f "$SD/agent-messages.json"

echo
if [ "$FAIL" = 0 ]; then echo "a2a-consult-wake: all passed"; else echo "a2a-consult-wake: FAILURES"; fi
exit "$FAIL"
