#!/bin/bash
# a2a-consult-wake-faults.test.sh — issue #140: fault injection at EVERY jq call of one classification (consult sender, chat-only sender, ordinary DM),
# the classifier's own priority read, and an older record whose reads fail. Split from a2a-consult-wake.test.sh (suite time). Hermetic.
set -uo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib/consult-wake-fixture.sh"

echo "=============================================================="
echo " CONSULT.REQUEST WAKE - FAULT INJECTION (hermetic)"
echo "=============================================================="
echo; echo "── 6. fault injected at EVERY jq call of one classification (loop over the call index) ──"
# For each call index n, the n-th jq invocation of ONE hook run fails (exit 5, no output). Invariants for a consult.request:
#   * never queued as a plain DM (a queued record always carries wake:true + peerVerb:consult.request + skill:consult)
#   * a chat-only sender is never queued, whatever fails
#   * a consult+chat sender that gets exit 0 from the hook IS queued (a clean exit with the wake lost = a silent loss the daemon would never retry)
#   * a failing run publishes no coordinator event unless the fault came after the event was written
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


two() { # <older-id> <trigger-id>: ledger records + a state file with the OLDER message first
  local o t; o="$(mkmsg "$1" "$CHATPEER" "$(jq -nc --arg i "o$1" '{a2a:1,kind:"a2a.message",id:$i,text:"older ask"}')")"; t="$(mkmsg "$2" "$CONSULTER" "$(cenv consult.request)")"
  echo "$o" | inbox put >/dev/null; echo "$t" | inbox put >/dev/null
  jq -nc --argjson o "$o" --argjson t "$t" '{unread:false,unread_count:0,priority_count:0,messages:[($o + {authz:null}), ($t + {authz:null})]}' > "$SD/agent-messages.json"
}

# P1-3: ordinary DMs: every routing read fails closed (fault injected at each jq call: a clean exit always means the wake was queued with wake:true)
rm -f "$SD/agent-messages.json"
pfault() { # <idnum> <fail-at|"">
  rm -f "$SD/agent-messages.json" "$JQC" "$JQC.log" "$JQC.all"
  local m2; m2="$(mkmsg "$1" "$CHATPEER" "plain text ask")"; echo "$m2" | inbox put >/dev/null
  FRC=0; echo "$m2" | JQCOUNT="$JQC" JQFAIL_AT="$2" bash "$HK/on-dm.sh" >/dev/null 2>&1 || FRC=$?
  FCALLS="$(cat "$JQC" 2>/dev/null || echo 0)"
}
pfault 120 ""; PK="$FCALLS"
chk "plain DM baseline: wake queued with wake:true ($PK jq calls)" '[ "$FRC" = 0 ] && [ "$(state 120)" = queued ] && [ "$(verdict 120 .verdict.wake)" = true ]'
BAD=""; n=1
while [ "$n" -le "$PK" ]; do
  pfault $((120 + n)) "$n"
  S="$(state $((120 + n)))"
  [ -s "$JQC.log" ] || BAD="$BAD nofire@$n"
  if [ "$S" = queued ]; then [ "$(verdict $((120 + n)) .verdict.wake)" = true ] || BAD="$BAD queued-without-wake@$n"
  elif [ "$FRC" = 0 ]; then BAD="$BAD legacy-or-lost@$n($(head -1 "$JQC.log" 2>/dev/null | cut -c1-60))"; fi
  n=$((n + 1))
done
chk "plain DM from a chat peer, fault at each of $PK jq calls: a clean exit always means the wake was queued with wake:true (never a legacy work item, never a verdict the worker ignores)" '[ -z "$BAD" ]'
[ -z "$BAD" ] || echo "     violations:$BAD" >&2
# P2: an unrelated older record whose reads fail neither fails nor consumes the healthy trigger
rm -f "$SD/agent-messages.json"
two() { # <older-id> <trigger-id>: ledger records + a state file with the OLDER message first
  local o t; o="$(mkmsg "$1" "$CHATPEER" "$(jq -nc --arg i "o$1" '{a2a:1,kind:"a2a.message",id:$i,text:"older ask"}')")"; t="$(mkmsg "$2" "$CONSULTER" "$(cenv consult.request)")"
  echo "$o" | inbox put >/dev/null; echo "$t" | inbox put >/dev/null
  jq -nc --argjson o "$o" --argjson t "$t" '{unread:false,unread_count:0,priority_count:0,messages:[($o + {authz:null}), ($t + {authz:null})]}' > "$SD/agent-messages.json"
}
two 140 141; rm -f "$JQC" "$JQC.log" "$JQC.all"
JQCOUNT="$JQC" A2A_TRIGGER_ID="$(hex 141)" bash "$HK/classify-inbound.sh" >/dev/null 2>&1
KIDX="$(grep -F '(.kind // "")' "$JQC.all" | tail -1 | cut -d' ' -f1)"   # the OLDER record's kind read is the last one (the trigger is scanned first)
two 142 143; rm -f "$JQC" "$JQC.log" "$JQC.all"
JQCOUNT="$JQC" JQFAIL_AT="$KIDX" A2A_TRIGGER_ID="$(hex 143)" bash "$HK/classify-inbound.sh" >/dev/null 2>&1; KRC=$?
chk "an OLDER record whose .kind read fails (call #$KIDX): the healthy trigger still exits 0 and is woken; the older one is left pending, not counted" '[ -n "$KIDX" ] && [ -s "$JQC.log" ] && [ "$KRC" = 0 ] && [ "$(state 143)" = queued ] && [ "$(stamp_of 142)" = null ]'

echo
if [ "$FAIL" = 0 ]; then echo "a2a-consult-wake-faults: all passed"; else echo "a2a-consult-wake-faults: FAILURES"; fi
exit "$FAIL"
