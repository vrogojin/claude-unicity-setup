#!/bin/bash
# shell-registry-races.test.sh — hermetic regression tests for the shell-side concurrency findings:
#   A. an automatic authorize can never undo an owner's denial (deny-stickiness is evaluated INSIDE the locked mutation)
#   B. a registry lock timeout is a FAILURE (non-zero, stderr) and never runs the critical section unlocked
#   C. the registry initializer runs under the lock: concurrent first writers do not erase each other; readers never create the file
#   D. agent-comms-check.sh / a2a.sh-style merges take the shared agent-messages.json lock and read CURRENT fresh under it
#   E. classify-inbound.sh: create-once publication never resets a processed record; a stamp-write failure is propagated (non-zero)
# No network, no identities, no model. Run:  bash test/shell-registry-races.test.sh
set -uo pipefail
FAIL=0
pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=1; }
chk()  { if eval "$2"; then pass "$1"; else fail "$1 — [$2]"; fi; }

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/shell-races.XXXXXX")"
BGPIDS=()
STATE_DIRS=""
cleanup() { for p in "${BGPIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done; rm -rf "$TMP"; [ -n "$STATE_DIRS" ] && rm -rf $STATE_DIRS; }
trap cleanup EXIT

PEER="$(printf 'a%.0s' $(seq 1 64))"
SELF="$(printf 'b%.0s' $(seq 1 64))"
STRANGER="$(printf 'd%.0s' $(seq 1 64))"

mk_project() {
  local n="$1"
  P="$TMP/$n/project"; L="$TMP/$n/lib"
  mkdir -p "$P/.claude/agent" "$L"
  cp -r "$REPO/claude_conf/hooks" "$P/.claude/hooks"
  cat > "$L/sphere-helper.mjs" <<'JS'
import { readFileSync } from 'node:fs';
const cmd = process.argv[2];
const i = process.argv.indexOf('--identity');
const dir = process.argv[i + 1].replace(/identity\.json$/, '');
if (cmd === 'check-messages') {
  try { process.stdout.write(readFileSync(dir + 'stub-poll.json', 'utf-8')); } catch { process.stdout.write('{"messages":[]}'); }
}
JS
  printf '{"public_key":"02%s","npub":"npub1selfxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}' "$SELF" > "$P/.claude/agent/identity.json"
  printf '{"agent_nametag":"me","owner_npub":"","owner_nametag":"","group":{"relays":["ws://127.0.0.1:1"]}}' > "$P/.claude/agent/config.json"
  HK="$P/.claude/hooks"
  SD="$(. "$HK/state-dir.sh" 2>/dev/null && printf '%s' "$STATE_DIR")"
  rm -rf "$SD"; mkdir -p "$SD"; STATE_DIRS="$STATE_DIRS $SD"
  MSGFILE="$SD/agent-messages.json"
  REG="$P/.claude/agent/agent-registry.json"
}
reg() { CLAUDE_PROJECT_DIR="$P" AGENT_REGISTRY_FILE="$REG" bash "$HK/agent-registry.sh" "$@"; }
# holder <lockfile> <seconds> <shell-snippet-run-under-lock>: hold a registry-style lock in the background
holder() {
  ( . "$HK/pflock.sh"; _pflock "$1" 10 || exit 9; eval "${3:-:}"; sleep "$2" ) 9>"$1" &
  BGPIDS+=($!); sleep 0.4
}

echo "── A. automatic authorize cannot undo a denial that completes before it takes the lock ──"
mk_project a
reg upsert-pending --pubkey "$PEER" --name peer1 >/dev/null
# the auto-authorizer's pre-check sees `pending`; while it waits for the lock the owner's deny completes
holder "$REG.lock" 1.5 'sleep 0.8; jq ".agents[\"'"$PEER"'\"].status=\"denied\"" "'"$REG"'" > "'"$REG"'.x" && mv "'"$REG"'.x" "'"$REG"'"'
reg authorize "$PEER" chat >/dev/null 2>"$TMP/a.err"; RC=$?
chk "auto authorize refused with rc 3" '[ "$RC" = 3 ]'
chk "peer is still denied with no capabilities" '[ "$(reg status "$PEER")" = denied ] && [ "$(jq -r ".agents[\"$PEER\"].capabilities|length" "$REG")" = 0 ]'
chk "the blocked attempt is surfaced to the owner" 'grep -q "REFUSED" "$TMP/a.err"'
reg authorize "$PEER" chat --owner >/dev/null 2>&1
chk "owner-explicit authorize still un-denies" '[ "$(reg status "$PEER")" = authorized ]'

echo "── B. registry lock timeout is a failure, never an unlocked write ──"
mk_project b
reg upsert-pending --pubkey "$PEER" --name peer1 >/dev/null
BEFORE="$(cat "$REG")"
holder "$REG.lock" 8 ':'
reg deny "$PEER" >/dev/null 2>"$TMP/b.err"; RC=$?
chk "deny during a held lock exits non-zero" '[ "$RC" != 0 ]'
chk "lock timeout is reported on stderr" 'grep -q "lock timeout" "$TMP/b.err"'
chk "registry untouched after the timeout" '[ "$(cat "$REG")" = "$BEFORE" ]'

echo "── C. initializer under the lock; readers never create the file ──"
mk_project c
reg status "$PEER" >/dev/null 2>&1; reg list >/dev/null 2>&1; reg get "$PEER" >/dev/null 2>&1
chk "read-only commands on a missing registry do not create it" '[ ! -e "$REG" ]'
chk "a missing registry reads as empty (status unknown)" '[ "$(reg status "$PEER")" = unknown ]'
PIDS=()
for i in $(seq 1 12); do
  reg upsert-pending --pubkey "$(printf '%064x' "$i")" --name "p$i" >/dev/null 2>&1 & PIDS+=($!)
done
for p in "${PIDS[@]}"; do wait "$p"; done
chk "12 concurrent first writers: all 12 entries present (none erased by an unlocked initializer)" '[ "$(jq ".agents|length" "$REG")" = 12 ]'

echo "── D. agent-comms-check merge takes the shared lock and reads CURRENT under it ──"
mk_project d
printf '{"unread":false,"unread_count":0,"priority_count":0,"messages":[{"id":"orig","type":"dm","from":"x","body":"o","authz":{"classified":true}}]}' > "$MSGFILE"
printf '{"messages":[{"id":"polled1","type":"dm","from":"y","body":"p1","timestamp":"2026-01-01T00:00:00Z","priority":false}]}' > "$P/.claude/agent/stub-poll.json"
# a concurrent writer (daemon intake) reads CURRENT, then appends after the poll merge started; it holds the shared lock meanwhile
holder "$MSGFILE.lock" 1.2 'cur="$(cat "'"$MSGFILE"'")"; sleep 0.6; printf "%s" "$cur" | jq ".messages += [{\"id\":\"daemon1\",\"body\":\"d\"}]" > "'"$MSGFILE"'.x" && mv "'"$MSGFILE"'.x" "'"$MSGFILE"'"'
rm -f "$SD/agent-comms-last-poll" "$SD/agent-comms-last-ok"
CLAUDE_PROJECT_DIR="$P" TEAM_SPHERE_HELPER="$L/sphere-helper.mjs" bash "$HK/agent-comms-check.sh" </dev/null >/dev/null 2>&1
IDS="$(jq -r '[.messages[].id]|sort|join(",")' "$MSGFILE")"
chk "merge waited for the lock: original, daemon and polled messages all present" '[ "$IDS" = "daemon1,orig,polled1" ]'
# lock timeout: nothing written, non-zero, lookback floor not advanced
printf '{"unread":false,"unread_count":0,"priority_count":0,"messages":[]}' > "$MSGFILE"
holder "$MSGFILE.lock" 8 ':'
rm -f "$SD/agent-comms-last-poll" "$SD/agent-comms-last-ok"
A2A_LOCK_TIMEOUT=1 CLAUDE_PROJECT_DIR="$P" TEAM_SPHERE_HELPER="$L/sphere-helper.mjs" bash "$HK/agent-comms-check.sh" </dev/null >/dev/null 2>&1; RC=$?
chk "lock timeout: non-zero exit and state file untouched" '[ "$RC" != 0 ] && [ "$(jq ".messages|length" "$MSGFILE")" = 0 ]'
chk "lock timeout: lookback floor not advanced past the unmerged window" '[ ! -f "$SD/agent-comms-last-ok" ] || [ "$(cat "$SD/agent-comms-last-ok")" -lt "$(( $(date +%s) - 300 ))" ]'

echo "── E. classify-inbound: create-once publication and stamp propagation ──"
mk_project e
# extract publish_once from the script under test
sed -n '/^publish_once() {/,/^}/p' "$HK/classify-inbound.sh" > "$TMP/pub.sh"
chk "publish_once is defined in classify-inbound.sh" '[ -s "$TMP/pub.sh" ]'
. "$TMP/pub.sh"
F="$TMP/e/item.json"; echo '{"status":"done"}' > "$F"; echo '{"status":"queued"}' > "$F.tmp.1"
publish_once "$F.tmp.1" "$F"; RC=$?
chk "publishing over an existing (processed) record keeps it and succeeds" '[ "$RC" = 0 ] && [ "$(jq -r .status "$F")" = done ] && [ ! -e "$F.tmp.1" ]'
G="$TMP/e/race.json"; PIDS=()
for i in $(seq 1 20); do ( echo "{\"w\":$i}" > "$G.tmp.$i"; publish_once "$G.tmp.$i" "$G" ) & PIDS+=($!); done
BAD=0; for p in "${PIDS[@]}"; do wait "$p" || BAD=1; done
chk "20 racing producers: all succeed, exactly one complete record, no temp leftovers" '[ "$BAD" = 0 ] && jq -e .w "$G" >/dev/null && [ "$(ls "$TMP/e" | grep -c "^race.json.tmp")" = 0 ]'
# stamp failure: hold the message-file lock past the classifier's 5 s timeout
printf '{"unread":true,"unread_count":1,"priority_count":0,"messages":[{"id":"%s","type":"dm","from":"%s","from_name":"","body":"hello","timestamp":"2026-01-01T00:00:00Z","priority":false,"read":false}]}' "$(printf 'c%.0s' $(seq 1 64))" "$STRANGER" > "$MSGFILE"
holder "$MSGFILE.lock" 8 ':'
CLAUDE_PROJECT_DIR="$P" bash "$HK/classify-inbound.sh" >/dev/null 2>"$TMP/e.err"; RC=$?
chk "stamp lock timeout: classifier exits non-zero" '[ "$RC" != 0 ]'
chk "message stays unclassified (authz null) for the daemon retry" '[ "$(jq -r ".messages[0].authz // \"null\"" "$MSGFILE")" = null ]'

echo
if [ "$FAIL" = 0 ]; then echo "ALL PASS: shell-registry-races"; else echo "FAILED: shell-registry-races"; fi
exit "$FAIL"
