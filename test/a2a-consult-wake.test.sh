#!/bin/bash
# a2a-consult-wake.test.sh — issue #140: a bare-DM consult.request from an AUTHORIZED peer (holding consult AND chat) with wake enabled reaches the
# worker's wake path (ledger `queued`) as well as the consult-event record; every existing authorization / guard / allowlist denial is unchanged.
# Hermetic (real hooks, no relay, no model).  Run:  bash test/a2a-consult-wake.test.sh
set -uo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib/consult-wake-fixture.sh"

echo "=============================================================="
echo " CONSULT.REQUEST WAKE (hermetic)"
echo "=============================================================="
echo; echo "── the original scenario: authorized peer, wake enabled ──"
EV0="$(evn)"
deliver 1 "$CONSULTER" "$(cenv consult.request)"
chk "bare-DM consult.request from an authorized consult+chat peer -> queued for the worker (it used to stay classified, dispatch=0)" '[ "$(state 1)" = queued ]'
chk "  ... verdict wake:true, skill consult, peerVerb consult.request, kind a2a.message, noReply false" '[ "$(verdict 1 .verdict.wake)" = true ] && [ "$(verdict 1 .verdict.skill)" = consult ] && [ "$(verdict 1 .verdict.peerVerb)" = consult.request ] && [ "$(verdict 1 .verdict.kind)" = a2a.message ] && [ "$(verdict 1 .verdict.noReply)" = false ]'
chk "  ... the consult-event record for the coordinator path is still written" '[ "$(evn)" = "$((EV0 + 1))" ]'

echo; echo "── authorization / guard / allowlist denials are unchanged ──"
deliver 2 "$NOCONSULT" "$(cenv consult.request)"
chk "authorized peer WITHOUT the consult capability -> never queued (deferred)" '[ "$(state 2)" = classified ]'
deliver 3 "$STRANGER" "$(cenv consult.request)"
chk "unknown peer -> review, never queued" '[ "$(state 3)" = review ]'
bash "$HK/agent-registry.sh" deny "$STRANGER" >/dev/null 2>&1
deliver 4 "$STRANGER" "$(cenv consult.request)"
chk "denied peer -> denied, never queued" '[ "$(state 4)" = denied ]'
EV0="$(evn)"; deliver 8 "$CONSULTONLY" "$(cenv consult.request)"
chk "consult-only peer (no chat): record-only, event recorded, NOT woken" '[ "$(state 8)" = classified ] && [ "$(evn)" = "$((EV0 + 1))" ]'
wakecfg true "$OFFLIST"
deliver 5 "$CONSULTER" "$(cenv consult.request)"
chk "peer allowlist honoured: a consult peer NOT on it is not woken" '[ "$(state 5)" = classified ]'
wakecfg true
deliver 6 "$CONSULTER" "$(cenv consult.advise)"
chk "other peer verbs (consult.advise) stay record-only" '[ "$(state 6)" = classified ]'
wakecfg false
deliver 7 "$CONSULTER" "$(cenv consult.request)"
chk "wake disabled -> not queued" '[ "$(state 7)" = classified ]'
wakecfg true
deliver 9 "$CONSULTER" "$(cenv consult.request | jq -c '.text="EVIL"')"
chk "content-guard (SIF) flagged consult.request -> quarantined, NOT queued" '[ "$(state 9)" = quarantined ]'
deliver 10 "$CONSULTER" "$(cenv consult.request)" group
chk "group-message consult.request -> NOT queued" '[ "$(state 10)" != queued ]'
deliver 11 "$CHATPEER" "$(cenv consult.request)"
chk "a chat-only peer's consult.request is deferred (default-deny), not woken" '[ "$(state 11)" = classified ]'

echo
if [ "$FAIL" = 0 ]; then echo "a2a-consult-wake: all passed"; else echo "a2a-consult-wake: FAILURES"; fi
exit "$FAIL"
