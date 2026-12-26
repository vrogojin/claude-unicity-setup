#!/bin/bash
# a2a-consult-wake.test.sh — issue #140: a bare-DM consult.request from an authorized peer must reach the worker's wake path
# (ledger `queued`) and authorization must stay default-deny; an indeterminate wake state must retry (exit non-zero, trigger-scoped), never end as a
# silent record-only success. Hermetic: no relay, no model.
# No network, no identities, no model.  Run:  bash test/a2a-consult-wake.test.sh
set -uo pipefail

. "$(dirname "${BASH_SOURCE[0]}")/lib/consult-wake-fixture.sh"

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
chk "  ... once the config is back, the next hook classifies BOTH (the trigger 94 AND the older record 92 are woken)" '[ "$HOOKRC" = 0 ] && [ "$(state 94)" = queued ] && [ "$(state 92)" = queued ]'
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

echo; echo "── 7. the whole run fails closed: exit 75, no stamp, no publication, never recorded as classified ──"
# P1-1: a missing classifier is exit 75 (no decision was made); a state file that vanishes mid-classification is exit 75, never 0
mv "$HK/classify-inbound.sh" "$HK/classify-inbound.sh.away"
m="$(mkmsg 110 "$CONSULTER" "$(cenv consult.request)")"; echo "$m" | inbox put >/dev/null
MRC=0; echo "$m" | bash "$HK/on-dm.sh" >/dev/null 2>&1 || MRC=$?
mv "$HK/classify-inbound.sh.away" "$HK/classify-inbound.sh"
chk "P1-1 missing classifier -> on-dm.sh exits 75 (never 0), record stays received" '[ "$MRC" = 75 ] && [ "$(state 110)" = received ]'
rm -f "$SD/agent-messages.json"
printf '#!/bin/bash\ncat >/dev/null\nrm -f "%s"\necho "{\\"decision\\":\\"pass\\"}"\nexit 0\n' "$SD/agent-messages.json" > "$HK/sif-guard.sh"
m="$(mkmsg 111 "$CONSULTER" "$(cenv consult.request)")"; echo "$m" | inbox put >/dev/null
VRC=0; echo "$m" | bash "$HK/on-dm.sh" >/dev/null 2>&1 || VRC=$?
cp "$TMP/sif-guard.ok" "$HK/sif-guard.sh"
chk "P1-1 the state file vanishes during classification -> exit 75 (the postcondition never skips)" '[ "$VRC" = 75 ]'
# P1-2: a failing ledger CLI never ends as a success / classify_failed stamp, however many attempts, and publishes nothing
rm -f "$SD/agent-messages.json"
m="$(mkmsg 112 "$CONSULTER" "$(cenv consult.request)")"; echo "$m" | inbox put >/dev/null; swap_inbox
EV0="$(evn)"; LRC2=0
for _i in 1 2 3 4 5 6 7; do echo "$m" | A2A_TEST_FAIL=get,stage,rewind CLASSIFY_MAX_FAILS=3 bash "$HK/on-dm.sh" >/dev/null 2>&1; LRC2=$?; done
unswap_inbox
chk "P1-2 failing ledger CLI x7 (budget 3): still exit 75, NO authz stamp (never classify_failed), no coordinator event, record received" '[ "$LRC2" = 75 ] && [ "$(stamp_of 112)" = null ] && [ "$(evn)" = "$EV0" ] && [ "$(state 112)" = received ]'
# P1-2b: a durable-write failure (the coordinator event cannot be written) is the classifier's BUDGETED path in an untriggered run; a TRIGGERED run never spends it:
# exit 75 on every attempt, never a classify_failed stamp, however many times it is retried
rm -f "$SD/agent-messages.json"
m="$(mkmsg 113 "$CONSULTER" "$(cenv consult.request)")"; echo "$m" | inbox put >/dev/null
mkdir -p "$SD/agent-consult-events"; chmod 500 "$SD/agent-consult-events"; DRC=0
for _i in 1 2 3 4 5 6 7; do echo "$m" | CLASSIFY_MAX_FAILS=3 bash "$HK/on-dm.sh" >/dev/null 2>&1; DRC=$?; done
chmod 700 "$SD/agent-consult-events"
chk "P1-2b failing durable write x7 (budget 3): exit 75 every time, NO classify_failed stamp, record received" '[ "$DRC" = 75 ] && [ "$(stamp_of 113)" = null ] && [ "$(state 113)" = received ]'
rm -f "$SD/agent-messages.json"
printf '#!/bin/bash\ncat >/dev/null\nexit 0\n' > "$HK/sif-guard.sh"
rm -f "$SD/agent-messages.json"; EXPECT_HOOK_FAIL=1 deliver 190 "$CHATPEER" "plain text ask"
chk "plain DM with a guard that crashes silently (empty stdout) -> exit non-zero, NOT dispatched" '[ "$HOOKRC" != 0 ] && [ "$(state 190)" = received ]'
printf '#!/bin/bash\ncat >/dev/null\necho "{\\"status\\":\\"error-failclosed\\",\\"decision\\":\\"quarantine\\",\\"reasons\\":[\\"guard-unreachable\\"]}"\nexit 10\n' > "$HK/sif-guard.sh"
rm -f "$SD/agent-messages.json"; EV0="$(evn)"; EXPECT_HOOK_FAIL=1 deliver 191 "$CHATPEER" "plain text ask"
chk "plain DM, guard HTTP outage (guard-unreachable) -> transient retry, NOT a permanent quarantine" '[ "$HOOKRC" != 0 ] && [ "$(state 191)" = received ]'
rm -f "$SD/agent-messages.json"; EXPECT_HOOK_FAIL=1 deliver 192 "$CONSULTER" "$(cenv consult.request)"
chk "consult.request, guard HTTP outage (guard-unreachable) -> transient retry, no event, NOT quarantined" '[ "$HOOKRC" != 0 ] && [ "$(state 192)" = received ] && [ "$(evn)" = "$EV0" ]'
cp "$TMP/sif-guard.ok" "$HK/sif-guard.sh"; rm -f "$SD/agent-messages.json"
# P1-4: overflow recovery: a failed re-arm publishes nothing and stamps nothing; the ledger is re-armed to RECEIVED (never `classified` before a decision)
ovf() { # <idnum> -> a ledger record parked in review/state_backlog_overflow and a re-delivered state-file message flagged reeval
  local mm; mm="$(mkmsg "$1" "$CONSULTER" "$(cenv consult.request)")"; echo "$mm" | inbox put >/dev/null
  inbox stage "$(hex "$1")" review --verdict '{"reason":"state_backlog_overflow"}' >/dev/null
  jq -nc --argjson m "$mm" '{unread:false,unread_count:0,priority_count:0,messages:[($m + {reeval:true, authz:null})]}' > "$SD/agent-messages.json"
}
rm -f "$SD/agent-messages.json"; ovf 130; swap_inbox
EV0="$(evn)"; ORC1=0
for _i in 1 2 3 4 5 6 7; do A2A_TEST_FAIL=rewind CLASSIFY_REARM_MAX=3 A2A_TRIGGER_ID="$(hex 130)" bash "$HK/classify-inbound.sh" >/dev/null 2>&1; ORC1=$?; done
unswap_inbox
chk "P1-4 failed re-arm x7 (limit 3): exit 75, ledger still review, NO event, NO stamp (never published after giving up)" '[ "$ORC1" = 75 ] && [ "$(state 130)" = review ] && [ "$(evn)" = "$EV0" ] && [ "$(stamp_of 130)" = null ]'
rm -f "$SD/agent-messages.json"; ovf 131
printf '#!/bin/bash\ncat >/dev/null\nexit 1\n' > "$HK/sif-guard.sh"
A2A_TRIGGER_ID="$(hex 131)" bash "$HK/classify-inbound.sh" >/dev/null 2>&1; ORC2=$?
cp "$TMP/sif-guard.ok" "$HK/sif-guard.sh"
chk "P1-4 re-arm OK but the decision then fails (guard crash): the ledger is back at RECEIVED (the daemon's retry state), not classified; exit non-zero" '[ "$ORC2" != 0 ] && [ "$(state 131)" = received ]'
rm -f "$SD/agent-messages.json"; ovf 132
A2A_TRIGGER_ID="$(hex 132)" bash "$HK/classify-inbound.sh" >/dev/null 2>&1; ORC3=$?
chk "P1-4 re-arm then a normal decision: record woken (queued), exit 0" '[ "$ORC3" = 0 ] && [ "$(state 132)" = queued ]'
# P2: an unreadable identity does not block a definitely OFF-list consult (ledger CLI present)
rm -f "$SD/agent-messages.json"; wakecfg true "$OFFLIST"; cp "$P/.claude/agent/identity.json" "$TMP/identity.keep"; : > "$P/.claude/agent/identity.json"
EV0="$(evn)"; deliver 150 "$CONSULTER" "$(cenv consult.request)"
cp "$TMP/identity.keep" "$P/.claude/agent/identity.json"; wakecfg true
chk "zero-byte identity + OFF-list consult sender (CLI present): record-only, hook ok, event published" '[ "$HOOKRC" = 0 ] && [ "$(evn)" = "$((EV0 + 1))" ] && [ "$(state 150)" != queued ]'
rm -f "$SD/agent-messages.json"

echo
if [ "$FAIL" = 0 ]; then echo "a2a-consult-wake: all passed"; else echo "a2a-consult-wake: FAILURES"; fi
exit "$FAIL"
