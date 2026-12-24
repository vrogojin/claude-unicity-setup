#!/bin/bash
# a2a-thread-classifier.test.sh — hermetic proof that classify-inbound.sh enforces the SAME capability / content-guard /
# wake rules for A2A THREAD envelopes as for plain DMs:
#   1. the signed skill lives in thread.skill (a top-level `skill` is rejected by the strict thread schema): a thread ask for a
#      capability the sender lacks (or a destructive one) must NOT be queued for the headless worker
#   2. the genesis topic enters every later prompt, so it is scanned by the content guard (SIF) with the text
#   3. a2a.thread.merge wakes only when a2a-wake.json has thread.enabled == true
# No network, no identities, no model.  Run:  bash test/a2a-thread-classifier.test.sh
set -uo pipefail

FAIL=0
pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=1; }
chk()  { if eval "$2"; then pass "$1"; else fail "$1 — [$2]"; fi; }

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/a2a-thcls.XXXXXX")"
STATE_DIRS=""
cleanup() { rm -rf "$TMP"; [ -n "${STATE_DIRS:-}" ] && rm -rf $STATE_DIRS; }
trap cleanup EXIT

hex() { printf '%064x' "$1"; }
SELF="$(printf 'b%.0s' $(seq 1 64))"
CHATONLY="$(printf 'a%.0s' $(seq 1 64))"
STATUSPEER="$(printf 'c%.0s' $(seq 1 64))"
MERGER="$(printf 'd%.0s' $(seq 1 64))"

P="$TMP/project"; L="$TMP/lib"
mkdir -p "$P/.claude/agent" "$L"
cp -r "$REPO/claude_conf/hooks" "$P/.claude/hooks"
for _m in a2a-inbox.mjs sphere-daemon.mjs a2a-identity.mjs a2a-bridge-lib.mjs a2a-binding.mjs a2a-safe-dir.mjs a2a-lock-core.mjs exit-flush.mjs a2a-platform.mjs a2a-hook-exec.mjs a2a-hook-env.mjs a2a-hook-term.mjs a2a-hook-run.mjs a2a-hook-release.mjs a2a-intake-sched.mjs a2a-thread.mjs a2a-thread-crypto.mjs a2a-json-replace.mjs a2a-time.mjs a2a-cursor.mjs a2a-intake-account.mjs; do cp "$REPO/lib/$_m" "$L/"; done
echo "// stub" > "$L/sphere-helper.mjs"
printf '{"public_key":"02%s"}' "$SELF" > "$P/.claude/agent/identity.json"
printf '{"agent_nametag":"me","owner_npub":"","owner_nametag":"","group":{"relays":["ws://127.0.0.1:1"]}}' > "$P/.claude/agent/config.json"
HK="$P/.claude/hooks"
SD="$(. "$HK/state-dir.sh" 2>/dev/null && printf '%s' "$STATE_DIR")"
rm -rf "$SD"; mkdir -p "$SD"; STATE_DIRS="$SD"
INBOX="$P/.claude/agent/a2a"; WI="$SD/agent-workitems"
export CLAUDE_PROJECT_DIR="$P" AGENT_REGISTRY_FILE="$P/.claude/agent/agent-registry.json" TEAM_SPHERE_HELPER="$L/sphere-helper.mjs"

# SIF stub: quarantines anything containing EVIL (exit 10), exactly the sif-guard contract.
cat > "$HK/sif-guard.sh" <<'SH'
#!/bin/bash
B="$(cat)"
case "$B" in *EVIL*) echo '{"status":"flagged","decision":"quarantine","reasons":["stub"]}'; exit 10;; esac
echo '{"status":"clean","decision":"pass"}'; exit 0
SH
authorize() { bash "$HK/agent-registry.sh" upsert-pending --pubkey "$1" --name "peer-${1:0:4}" --intro hi >/dev/null 2>&1; bash "$HK/agent-registry.sh" authorize "$1" "$2" >/dev/null 2>&1; }
inbox() { node "$L/a2a-inbox.mjs" "$@" --project "$P"; }
deliver() { # <idnum> <from> <body>
  local m; m="$(jq -nc --arg id "$(hex "$1")" --arg from "$2" --arg body "$3" --arg to "$SELF" '{id:$id,type:"dm",from:$from,to:$to,body:$body,timestamp:"2026-01-01T00:00:00Z",wrap_created_at:1767225600,priority:false,read:false}')"
  echo "$m" | inbox put >/dev/null; echo "$m" | bash "$HK/on-dm.sh" >/dev/null 2>&1
}
tenv() { # <kind> <skill|-> <topic|-> [extra top-level JSON object]
  local th='{"v":1,"tid":"'"$(printf 'f%.0s' $(seq 1 64))"'","author":"'"$(printf '1%.0s' $(seq 1 64))"'","to":[],"ts":1,"sig":"00"}'
  th="$(echo "$th" | jq -c --arg s "$2" --arg t "$3" '(if $s=="-" then . else . + {skill:$s} end) | (if $t=="-" then . else . + {topic:$t} end)')"
  TSEQ="$(od -An -N4 -tx1 /dev/urandom | tr -d " \n")"
  local extra="${4:-}"; [ -n "$extra" ] || extra='{}'   # NOT "${4:-{\}}": an escaped brace inside a default-value expansion differs between bash 3.2 and 5
  jq -nc --arg k "$1" --arg id "m$TSEQ" --argjson th "$th" --argjson x "$extra" '({a2a:1,kind:$k,id:$id,text:"do the thing",thread:$th} + $x)'
}
state() { inbox state "$(hex "$1")"; }
verdict() { inbox get "$(hex "$1")" | jq -r "$2"; }

echo "=============================================================="
echo " A2A THREAD CLASSIFIER (hermetic)"
echo "=============================================================="
authorize "$CHATONLY" "chat"
authorize "$STATUSPEER" "chat,read-status"
authorize "$MERGER" "chat,review-merge-pr"
printf '{"version":1,"enabled":true,"harness":"claude","thread":{"enabled":true}}' > "$P/.claude/agent/a2a-wake.json"

echo; echo "── 1. thread.skill capability enforcement ──"
deliver 1 "$CHATONLY" "$(tenv a2a.message review-merge-pr -)"
chk "chat-only peer asking review-merge-pr via thread.skill is NOT queued for the headless worker" '[ "$(state 1)" != queued ]'
chk "  ... it takes the legacy owner-confirm path (work item, requestedSkill kept)" '[ -f "$WI/$(hex 1).json" ] && [ "$(jq -r .requestedSkill "$WI/$(hex 1).json")" = review-merge-pr ]'
deliver 2 "$STATUSPEER" "$(tenv a2a.message read-status -)"
chk "granted capability via thread.skill -> queued with verdict.skill set" '[ "$(state 2)" = queued ] && [ "$(verdict 2 .verdict.skill)" = read-status ]'
deliver 3 "$MERGER" "$(tenv a2a.message review-merge-pr -)"
chk "destructive skill never wakes the worker even when granted" '[ "$(state 3)" != queued ] && [ -f "$WI/$(hex 3).json" ]'
deliver 4 "$CHATONLY" "$(tenv a2a.message read-status -)"
chk "ungranted (non-destructive) thread.skill is not queued either" '[ "$(state 4)" != queued ]'
deliver 5 "$CHATONLY" "$(tenv a2a.message - - '{"skill":"review-merge-pr"}')"
chk "a top-level skill next to a thread object is ignored (thread.skill is the only authority) -> chat, queued, empty skill" '[ "$(state 5)" = queued ] && [ "$(verdict 5 .verdict.skill)" = "" ]'
deliver 6 "$CHATONLY" '{"a2a":1,"kind":"a2a.message","id":"plain","skill":"review-merge-pr","text":"legacy shape"}'
chk "plain (non-thread) envelopes keep the top-level skill rule" '[ "$(state 6)" != queued ]'

echo; echo "── 2. content guard covers the thread topic ──"
deliver 11 "$CHATONLY" "$(tenv a2a.message - 'EVIL topic')"
chk "a flagged thread.topic quarantines the message (never queued)" '[ "$(state 11)" = quarantined ] && [ "$(state 11)" != queued ]'
deliver 12 "$CHATONLY" "$(tenv a2a.message - 'harmless topic')"
chk "a clean topic passes" '[ "$(state 12)" = queued ]'

echo; echo "── 3. a2a.thread.merge wakes only with thread.enabled ──"
mkM() { tenv a2a.thread.merge - - | jq -c '.text=""'; }
deliver 21 "$CHATONLY" "$(mkM)"
chk "threads enabled -> merge queued for the worker" '[ "$(state 21)" = queued ] && [ "$(verdict 21 .verdict.kind)" = a2a.thread.merge ]'
printf '{"version":1,"enabled":true,"harness":"claude"}' > "$P/.claude/agent/a2a-wake.json"
deliver 22 "$CHATONLY" "$(mkM)"
chk "threads not enabled -> merge is loop_suppressed {ignored}, never queued, no work item" '[ "$(state 22)" = loop_suppressed ] && [ "$(verdict 22 .verdict.ignored)" = true ] && [ ! -f "$WI/$(hex 22).json" ]'
printf '{"version":1,"enabled":true,"harness":"claude","thread":{"enabled":false}}' > "$P/.claude/agent/a2a-wake.json"
deliver 23 "$CHATONLY" "$(mkM)"
chk "thread.enabled=false -> merge ignored" '[ "$(state 23)" = loop_suppressed ]'

printf '{"version":1,"enabled":true,"harness":"claude","thread":{"enabled":true}}' > "$P/.claude/agent/a2a-wake.json"
echo; echo "── 4. a merge NEVER becomes a legacy work item ──"
NOCHAT="$(printf 'e%.0s' $(seq 1 64))"
authorize "$NOCHAT" "read-status"
deliver 31 "$NOCHAT" "$(mkM)"
chk "merge from a sender WITHOUT chat -> loop_suppressed {ignored}, not queued, no work item" '[ "$(state 31)" = loop_suppressed ] && [ "$(verdict 31 .verdict.ignored)" = true ] && [ ! -f "$WI/$(hex 31).json" ]'
deliver 32 "$MERGER" "$(tenv a2a.thread.merge review-merge-pr - | jq -c '.text=""')"
chk "merge carrying a destructive thread.skill -> ignored, no work item" '[ "$(state 32)" = loop_suppressed ] && [ ! -f "$WI/$(hex 32).json" ]'
printf '{"version":1,"enabled":true,"harness":"claude","peers":["%s"],"thread":{"enabled":true}}' "$STATUSPEER" > "$P/.claude/agent/a2a-wake.json"
deliver 33 "$CHATONLY" "$(mkM)"
chk "merge from a sender outside the .peers allowlist -> ignored, no work item" '[ "$(state 33)" = loop_suppressed ] && [ ! -f "$WI/$(hex 33).json" ]'
deliver 34 "$STATUSPEER" "$(mkM)"
chk "merge from an allowlisted chat peer is still queued for the thread service" '[ "$(state 34)" = queued ] && [ "$(verdict 34 .verdict.kind)" = a2a.thread.merge ]'
deliver 35 "$CHATONLY" "$(tenv a2a.message - -)"
chk "(control) an ordinary message from the same non-allowlisted peer still takes the legacy work-item path" '[ -f "$WI/$(hex 35).json" ]'

echo
if [ "$FAIL" -eq 0 ]; then echo "ALL PASSED"; else echo "FAILURES PRESENT"; fi
exit "$FAIL"
