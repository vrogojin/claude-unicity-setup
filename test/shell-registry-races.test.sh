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
  # a2a-wake.sh takes LIB from the helper's directory and now calls lib/a2a-worker.mjs (check-workspace): link the real modules next to the fake helper
  for _f in "$REPO"/lib/*.mjs; do _b="$(basename "$_f")"; [ -e "$L/$_b" ] || ln -s "$_f" "$L/$_b"; done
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
  # The holder drops a "locked" marker the moment it OWNS the lock; the caller waits for it (never a fixed sleep: a slow runner would
  # start the contender before the lock is held and the race would not be exercised).
  local mk="$1.locked.$$.$RANDOM"
  ( . "$HK/pflock.sh"; _pflock "$1" 10 || exit 9; : > "$mk"; eval "${3:-:}"; sleep "$2" ) 9>"$1" &
  BGPIDS+=($!)
  local n=0; while [ ! -e "$mk" ] && [ "$n" -lt 300 ]; do sleep 0.05; n=$((n + 1)); done
  rm -f "$mk"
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

echo "── F. a registry lock timeout (rc 75) is transient: it never exhausts the classify retry budget ──"
mk_project f
printf '{"unread":true,"unread_count":1,"priority_count":0,"messages":[{"id":"%s","type":"dm","from":"%s","from_name":"","body":"hello","timestamp":"2026-01-01T00:00:00Z","priority":false,"read":false}]}' "$(printf 'e%.0s' $(seq 1 64))" "$STRANGER" > "$MSGFILE"
reg ensure >/dev/null 2>&1
holder "$REG.lock" 12 ':'
for i in 1 2 3 4; do
  AR_LOCK_TIMEOUT=1 CLASSIFY_MAX_FAILS=2 CLAUDE_PROJECT_DIR="$P" AGENT_REGISTRY_FILE="$REG" bash "$HK/classify-inbound.sh" >/dev/null 2>"$TMP/f.err"; RCF=$?
done
chk "4 registry lock timeouts with a budget of 2: still unclassified, not classify_failed" '[ "$(jq -r ".messages[0].authz // \"null\"" "$MSGFILE")" = null ] && [ "$RCF" != 0 ]'
chk "the retry counter was not incremented by transient timeouts" '[ -z "$(cat "$SD"/classify-fails/* 2>/dev/null)" ]'
for p in "${BGPIDS[@]:-}"; do [ -n "$p" ] && kill "$p" 2>/dev/null; done; sleep 0.3
CLASSIFY_MAX_FAILS=2 CLAUDE_PROJECT_DIR="$P" AGENT_REGISTRY_FILE="$REG" bash "$HK/classify-inbound.sh" >/dev/null 2>&1
chk "once the lock is free the same message classifies normally (pending sender)" '[ "$(jq -r ".messages[0].authz.status // \"none\"" "$MSGFILE")" = pending ]'

echo "── H. classify-inbound with a LARGE backlog: stamps via a file (no E2BIG), time-budgeted, newest first, drains over runs ──"
mk_project h
reg ensure >/dev/null 2>&1
HBODY="$(head -c 900 /dev/zero | tr '\0' 'x')"
jq -n --arg b "$HBODY" --arg f "$STRANGER" '{unread:true,unread_count:150,priority_count:0,messages:[range(0;150)|{id:("m\(.)"),type:"dm",from:$f,from_name:"",body:$b,timestamp:"2026-01-01T00:00:00Z",priority:false,read:false}]}' > "$MSGFILE"
# (computed outside eval: bash 3.2 brace-expands {id,from,...} inside an eval'd double-quoted substitution)
HSZ="$(jq -c '[.messages[]|{id,from,ts:.timestamp,body}]' "$MSGFILE" | wc -c | tr -d ' ')"
chk "the backlog is bigger than the kernel's 128 KB single-argument limit" '[ "$HSZ" -gt 131072 ]'
CLASSIFY_BUDGET_S=2 CLAUDE_PROJECT_DIR="$P" AGENT_REGISTRY_FILE="$REG" bash "$HK/classify-inbound.sh" >/dev/null 2>"$TMP/h.err"; RCH=$?
DONE1="$(jq '[.messages[]|select(.authz!=null)]|length' "$MSGFILE")"
chk "one budget-limited run exits 0 (a backlog is not a failure) and applied its stamps" '[ "$RCH" = 0 ] && [ "$DONE1" -gt 0 ]'
chk "...but did not do everything in that run (bounded work per hook call)" '[ "$DONE1" -lt 150 ]'
chk "the NEWEST message (the one that triggered the hook) is always handled first" '[ "$(jq -r ".messages[149].authz.status // \"none\"" "$MSGFILE")" = pending ]'
chk "the budget message is reported, not an error" 'grep -q "time budget" "$TMP/h.err"'
N=0; while [ "$(jq '[.messages[]|select(.authz==null)]|length' "$MSGFILE")" -gt 0 ] && [ "$N" -lt 80 ]; do N=$((N+1)); CLASSIFY_BUDGET_S=3 CLAUDE_PROJECT_DIR="$P" AGENT_REGISTRY_FILE="$REG" bash "$HK/classify-inbound.sh" >/dev/null 2>&1 || break; done
chk "repeated runs drain the whole backlog ($N more runs)" '[ "$(jq "[.messages[]|select(.authz==null)]|length" "$MSGFILE")" = 0 ] && [ "$(jq "[.messages[]|select(.authz.status==\"pending\")]|length" "$MSGFILE")" = 150 ]'
chk "no stamps temp file is left behind" '[ -z "$(ls -a "$SD" | grep "^.classify-stamps")" ]'

echo "── G. no hard links (A2A_FORCE_NO_LINK=1): create-once publication still works and never replaces ──"
mk_project g
export A2A_FORCE_NO_LINK=1
reg ensure >/dev/null 2>&1
chk "registry initializes without ln" '[ -f "$REG" ] && jq -e .agents "$REG" >/dev/null'
reg upsert-pending --pubkey "$PEER" --name peer1 >/dev/null 2>&1; reg ensure >/dev/null 2>&1
chk "a second init never erases the registry" '[ "$(jq ".agents|length" "$REG")" = 1 ]'
sed -n '/^publish_once() {/,/^}/p' "$HK/classify-inbound.sh" > "$TMP/pub2.sh"; . "$TMP/pub2.sh"
H="$TMP/g/item.json"; echo '{"status":"done"}' > "$H"; echo '{"status":"queued"}' > "$H.tmp.1"
publish_once "$H.tmp.1" "$H"; RC=$?
chk "publish_once without ln keeps an existing record and succeeds" '[ "$RC" = 0 ] && [ "$(jq -r .status "$H")" = done ] && [ ! -e "$H.tmp.1" ]'
G2="$TMP/g/race.json"; PIDS=()
for i in $(seq 1 20); do ( echo "{\"w\":$i}" > "$G2.tmp.$i"; publish_once "$G2.tmp.$i" "$G2" ) & PIDS+=($!); done
BAD=0; for p in "${PIDS[@]}"; do wait "$p" || BAD=1; done
chk "20 racing producers without ln: all succeed, one complete record, no leftovers" '[ "$BAD" = 0 ] && jq -e .w "$G2" >/dev/null && [ "$(ls "$TMP/g" | grep -c "^race.json.tmp")" = 0 ]'
unset A2A_FORCE_NO_LINK

echo "── H. a2a-wake disable: a failed worker stop restores enabled=true (no half rolled-back state) ──"
mk_project h
mkdir -p "$P/.claude/agent/a2a"
printf '{"version":1,"enabled":true,"harness":"claude","workspace":"/tmp","session":"s"}' > "$P/.claude/agent/a2a-wake.json"
bash -c 'trap "" TERM; while :; do sleep 1; done' a2a-worker-stub & WPID=$!; BGPIDS+=($WPID)
sleep 0.3
printf '{"pid":%s}' "$WPID" > "$P/.claude/agent/a2a/worker-status.json"
CLAUDE_PROJECT_DIR="$P" TEAM_SPHERE_HELPER="$L/sphere-helper.mjs" A2A_WAKE_STOP_WAIT_S=2 bash "$HK/a2a-wake.sh" disable >"$TMP/h.out" 2>"$TMP/h.err"; RCH=$?
chk "disable exits 3 when the worker will not stop" '[ "$RCH" = 3 ]'
chk "enabled is restored to true (state consistent with the retry message)" '[ "$(jq -r .enabled "$P/.claude/agent/a2a-wake.json")" = true ] && grep -q "restored enabled=true" "$TMP/h.err"'
kill -9 "$WPID" 2>/dev/null

echo "── I. registry: npub resolves by DECODED KEY only; peer-claimed npub/name/intro hygiene ──"
mk_project i
RG="$HK/agent-registry.sh"
b32() { node -e '
const CH="qpzry9x8gf2tvdw0s3jn54khce6mua7l",G=[0x3b6a57b2,0x26508e6d,0x1ea119fa,0x3d4233dd,0x2a1462b3];
const pm=v=>{let c=1;for(const x of v){const b=c>>>25;c=((c&0x1ffffff)<<5)^x;for(let i=0;i<5;i++)if((b>>i)&1)c^=G[i];}return c>>>0;};
const hx=process.argv[1],by=[...Buffer.from(hx,"hex")];let acc=0,bits=0;const d=[];
for(const b of by){acc=(acc<<8)|b;bits+=8;while(bits>=5){bits-=5;d.push((acc>>bits)&31);}}if(bits)d.push((acc<<(5-bits))&31);
const hrp=[3,3,3,3,0,14,16,21,2];const m=pm(hrp.concat(d,[0,0,0,0,0,0]))^1;
const cs=[];for(let i=0;i<6;i++)cs.push((m>>(5*(5-i)))&31);
console.log("npub1"+d.concat(cs).map(i=>CH[i]).join(""));' "$1"; }
VICTIM="$(printf '1%.0s' $(seq 1 64))"; ATTACKER="$(printf '2%.0s' $(seq 1 64))"
VNPUB="$(b32 "$VICTIM")"
chk "test npub encoder produces a decodable npub" '[ "$(CLAUDE_PROJECT_DIR="$P" AGENT_REGISTRY_FILE="$P/.claude/agent/ri.json" bash "$RG" authorize "$VNPUB" chat --owner | jq -r .pubkey)" = "$VICTIM" ]'
export AGENT_REGISTRY_FILE="$P/.claude/agent/ri2.json"; export CLAUDE_PROJECT_DIR="$P"
bash "$RG" upsert-pending --pubkey "$ATTACKER" --name erin --npub "$VNPUB" --intro hi >/dev/null
OUTI="$(bash "$RG" authorize "$VNPUB" chat --owner 2>&1)"
chk "attacker entry does not keep the victim's npub (npub not decoding to its own key is dropped)" '[ "$(jq -r --arg k "$ATTACKER" ".agents[\$k].npub" "$AGENT_REGISTRY_FILE")" = "" ]'
chk "authorize <victim npub> grants the VICTIM key, never the attacker" '[ "$(jq -r --arg k "$VICTIM" ".agents[\$k].status" "$AGENT_REGISTRY_FILE")" = authorized ] && [ "$(jq -r --arg k "$ATTACKER" ".agents[\$k].status" "$AGENT_REGISTRY_FILE")" = pending ]'
# a legacy registry whose stored npub text was already poisoned must not resolve either
jq --arg k "$ATTACKER" --arg n "$(b32 "$(printf '3%.0s' $(seq 1 64))")" '.agents[$k].npub=$n' "$AGENT_REGISTRY_FILE" > "$AGENT_REGISTRY_FILE.x" && mv "$AGENT_REGISTRY_FILE.x" "$AGENT_REGISTRY_FILE"
chk "a poisoned stored npub is never matched as a query" '[ "$(bash "$RG" status "$(jq -r --arg k "$ATTACKER" ".agents[\$k].npub" "$AGENT_REGISTRY_FILE")")" = unknown ]'
chk "a non-decodable npub matches nothing" '! bash "$RG" authorize npub1notvalidatall chat --owner >/dev/null 2>&1'
# own npub is kept
export AGENT_REGISTRY_FILE="$P/.claude/agent/ri3.json"
bash "$RG" upsert-pending --pubkey "$VICTIM" --name v --npub "$VNPUB" >/dev/null
chk "an npub that decodes to the entry's own key is stored" '[ "$(jq -r --arg k "$VICTIM" ".agents[\$k].npub" "$AGENT_REGISTRY_FILE")" = "$VNPUB" ]'
bash "$RG" upsert-peer --npub "$VNPUB" --pubkey "$ATTACKER" >/dev/null
chk "upsert-peer drops an npub that does not match the given pubkey" '[ "$(jq -r --arg k "$ATTACKER" ".agents[\$k].npub" "$AGENT_REGISTRY_FILE")" = "" ]'
# name ambiguity
export AGENT_REGISTRY_FILE="$P/.claude/agent/ri4.json"
bash "$RG" upsert-pending --pubkey "$VICTIM" --name erin >/dev/null; bash "$RG" upsert-pending --pubkey "$ATTACKER" --name erin >/dev/null
bash "$RG" authorize erin chat --owner >/dev/null 2>"$TMP/i.err"; RCN=$?
chk "authorize <name> refuses when two entries claim the name" '[ "$RCN" != 0 ] && grep -q ambiguous "$TMP/i.err" && [ "$(bash "$RG" status "$VICTIM")" = pending ]'
# hygiene
export AGENT_REGISTRY_FILE="$P/.claude/agent/ri5.json"
BIG="$(head -c 40000 /dev/zero | tr '\0' 'x')"; LONGNAME="$(head -c 400 /dev/zero | tr '\0' 'n')$(printf '\001\033')tail"
bash "$RG" upsert-pending --pubkey "$ATTACKER" --name "$LONGNAME" --intro "$BIG" >/dev/null
chk "intro capped at 2000 chars" '[ "$(jq -r --arg k "$ATTACKER" ".agents[\$k].intro|length" "$AGENT_REGISTRY_FILE")" = 2000 ]'
chk "name capped at 120 chars, control chars stripped" '[ "$(jq -r --arg k "$ATTACKER" ".agents[\$k].unicityName|length" "$AGENT_REGISTRY_FILE")" = 120 ] && ! jq -r --arg k "$ATTACKER" ".agents[\$k].unicityName" "$AGENT_REGISTRY_FILE" | grep -q "[[:cntrl:]]"'
bash "$RG" upsert-pending --pubkey "$VICTIM" --name "$(printf 'a\001b')" --intro "$(printf 'l1\nl2\001')" >/dev/null
chk "control chars stripped from a short name, newline kept in intro" '[ "$(jq -r --arg k "$VICTIM" ".agents[\$k].unicityName" "$AGENT_REGISTRY_FILE")" = ab ] && [ "$(jq -r --arg k "$VICTIM" ".agents[\$k].intro|length" "$AGENT_REGISTRY_FILE")" = 5 ]'
unset AGENT_REGISTRY_FILE CLAUDE_PROJECT_DIR

echo "── J. a2a-wake enable refuses undedicated workspaces ──"
mk_project j
mkdir -p "$P/.claude/agent/a2a" "$TMP/j/ok" "$TMP/j/otherproj/.claude/agent" "$TMP/j/otherproj/sub" "$TMP/j/holder/proj2/.claude/agent"
echo '{}' > "$TMP/j/otherproj/.claude/agent/identity.json"; echo '{}' > "$TMP/j/holder/proj2/.claude/agent/identity.json"
BIN="$TMP/j/bin"; mkdir -p "$BIN"; printf '#!/bin/sh\nexit 0\n' > "$BIN/claude"; chmod +x "$BIN/claude"
enable_ws() { PATH="$BIN:$PATH" CLAUDE_PROJECT_DIR="$P" TEAM_SPHERE_HELPER="$L/sphere-helper.mjs" bash "$HK/a2a-wake.sh" enable --harness claude --workspace "$1" --no-services 2>&1; }
for W in / "$HOME" "$P" "$TMP/j/project/.claude" "$TMP/j" "$TMP/j/otherproj" "$TMP/j/otherproj/sub" "$TMP/j/holder/proj2"; do
  OUTJ="$(enable_ws "$W")"; RCJ=$?
  chk "enable refuses workspace $W" '[ "$RCJ" != 0 ] && grep -q "workspace rule" <<< "$OUTJ"'
done
chk "no wake config was written by the refused attempts" '[ ! -f "$P/.claude/agent/a2a-wake.json" ]'
OUTJ="$(enable_ws "$TMP/j/ok" | head -3)"
chk "a dedicated empty directory is accepted" '[ -f "$P/.claude/agent/a2a-wake.json" ] && grep -q "wrote" <<< "$OUTJ"'

echo "── K. identity = transport pubkey ONLY: peer-chosen name/from/npub never decides an owner command ──"
mk_project k
export CLAUDE_PROJECT_DIR="$P"
RG="$HK/agent-registry.sh"
TEAMM="$(printf '1%.0s' $(seq 1 64))"; BOB="$(printf 'e%.0s' $(seq 1 64))"; FFFF="$(printf 'f%.0s' $(seq 1 64))"
TEAMN="$(b32 "$TEAMM")"; BOBN="$(b32 "$BOB")"
# 1a: a stranger's envelope `from` field names a teammate's full 64-hex key
export AGENT_REGISTRY_FILE="$P/.claude/agent/k1.json"
bash "$RG" upsert-pending --pubkey "$FFFF" --name "$TEAMM" >/dev/null
chk "1a: a name that is a 64-hex key is not stored" '[ "$(jq -r --arg k "$FFFF" ".agents[\$k].unicityName" "$AGENT_REGISTRY_FILE")" = "" ]'
bash "$RG" authorize "$TEAMM" chat --owner >/dev/null 2>&1
chk "1a: authorize <teammate-hex> grants THAT key (pre-authorize), never the stranger" '[ "$(bash "$RG" status "$TEAMM")" = authorized ] && [ "$(bash "$RG" status "$FFFF")" = pending ]'
chk "1a: has-cap by the stranger key is no" '! bash "$RG" has-cap "$FFFF" chat >/dev/null 2>&1'
# legacy registry where the stranger entry already holds the hex as its name
export AGENT_REGISTRY_FILE="$P/.claude/agent/k1b.json"
bash "$RG" upsert-pending --pubkey "$FFFF" >/dev/null
jq --arg k "$FFFF" --arg n "$TEAMM" '.agents[$k].unicityName=$n' "$AGENT_REGISTRY_FILE" > "$AGENT_REGISTRY_FILE.x" && mv "$AGENT_REGISTRY_FILE.x" "$AGENT_REGISTRY_FILE"
bash "$RG" authorize "$TEAMM" chat --owner >/dev/null 2>&1
chk "1a (legacy name=hex): full 64-hex resolves by key exactly, never by claimed name" '[ "$(bash "$RG" status "$FFFF")" = pending ] && [ "$(bash "$RG" status "$TEAMM")" = authorized ]'
chk "1a (legacy): status/has-cap of the unknown-to-registry-by-key stay correct" '[ "$(bash "$RG" status "$(printf '9%.0s' $(seq 1 64))")" = unknown ]'
# 1b: hex-looking prefix query beats a name
export AGENT_REGISTRY_FILE="$P/.claude/agent/k2.json"
bash "$RG" authorize "$BOB" chat --owner >/dev/null
bash "$RG" upsert-pending --pubkey "$(printf 'd%.0s' $(seq 1 64))" --name eeeeeeeeeeee >/dev/null
chk "1b: a hex-looking claimed name is stored empty" '[ "$(jq -r --arg k "$(printf 'd%.0s' $(seq 1 64))" ".agents[\$k].unicityName" "$AGENT_REGISTRY_FILE")" = "" ]'
bash "$RG" authorize eeeeeeeeeeee chat,consult --owner >/dev/null 2>&1
chk "1b: authorize <12-hex prefix> acts on bob's key (prefix), not the stranger" '[ "$(bash "$RG" get "$BOB" | jq -c .capabilities)" = "[\"chat\",\"consult\"]" ] && [ "$(bash "$RG" status "$(printf 'd%.0s' $(seq 1 64))")" = pending ]'
jq --arg k "$(printf 'd%.0s' $(seq 1 64))" '.agents[$k].unicityName="eeeeeeeeeeee"' "$AGENT_REGISTRY_FILE" > "$AGENT_REGISTRY_FILE.x" && mv "$AGENT_REGISTRY_FILE.x" "$AGENT_REGISTRY_FILE"
bash "$RG" authorize eeeeeeeeeeee chat --owner >/dev/null 2>&1
chk "1b (legacy name=prefix): still resolves to the key prefix" '[ "$(bash "$RG" status "$(printf 'd%.0s' $(seq 1 64))")" = pending ]'
bash "$RG" upsert-pending --pubkey "$FFFF" --name "$BOBN" >/dev/null
chk "1b: a claimed npub-looking name is stored empty" '[ "$(jq -r --arg k "$FFFF" ".agents[\$k].unicityName" "$AGENT_REGISTRY_FILE")" = "" ]'
# prefix ambiguity still refuses
export AGENT_REGISTRY_FILE="$P/.claude/agent/k2b.json"
bash "$RG" upsert-pending --pubkey "abcdef01$(printf '1%.0s' $(seq 1 56))" >/dev/null; bash "$RG" upsert-pending --pubkey "abcdef01$(printf '2%.0s' $(seq 1 56))" >/dev/null
bash "$RG" authorize abcdef01 chat --owner >/dev/null 2>"$TMP/k.err"; RCK=$?
chk "1b: an ambiguous key prefix is refused" '[ "$RCK" != 0 ] && grep -q ambiguous "$TMP/k.err"'
# 1c: onboard-style teammate (note-derived label) vs a stranger claiming that label
export AGENT_REGISTRY_FILE="$P/.claude/agent/k3.json"
bash "$RG" authorize "$TEAMN" chat --owner --note "teammate: alice — onboarded" >/dev/null
chk "1c: list derives the label from the note" '[ "$(bash "$RG" list authorized | jq -r ".[0].name")" = alice ]'
bash "$RG" upsert-pending --pubkey "$FFFF" --name "Alice" >/dev/null
FN="$(bash "$RG" find-name "alice")"
chk "1c: find-name sees the note-derived label (teammate found)" '[ "$(jq -r ".[0].pubkey" <<<"$FN")" = "$TEAMM" ]'
chk "1c: the stranger pending entry is flagged impersonationSuspect by the registry itself" '[ "$(bash "$RG" list pending | jq -r ".[0].impersonationSuspect")" = true ] && [ "$(bash "$RG" list pending | jq -r ".[0].impersonationOf")" = "$TEAMM" ]'
bash "$RG" authorize alice chat --owner >/dev/null 2>"$TMP/k.err"; RCK=$?
chk "1c: by-name authorize resolves to the verified teammate, not the stranger" '[ "$(bash "$RG" status "$FFFF")" = pending ]'
# a name that matches ONLY a pending suspect: refused
export AGENT_REGISTRY_FILE="$P/.claude/agent/k3b.json"
bash "$RG" authorize "$TEAMN" chat --owner --note "teammate: carol" >/dev/null
bash "$RG" upsert-pending --pubkey "$FFFF" --name "Carol" --suspect-of "$TEAMM" >/dev/null
bash "$RG" deny "$TEAMM" >/dev/null     # teammate entry no longer matched as authorized... still non-pending
bash "$RG" authorize carol chat --owner >/dev/null 2>"$TMP/k.err"
chk "1c: by-name authorize never grants the pending stranger (verified label wins)" '[ "$(bash "$RG" status "$FFFF")" = pending ]'
export AGENT_REGISTRY_FILE="$P/.claude/agent/k3c.json"
bash "$RG" upsert-pending --pubkey "$FFFF" --name "dave" --suspect-of "$TEAMM" >/dev/null
bash "$RG" authorize dave chat --owner >/dev/null 2>"$TMP/k.err"; RCK=$?
chk "1c: by-name authorize of a flagged pending entry is refused (non-zero, explains)" '[ "$RCK" != 0 ] && grep -qi "impersonat" "$TMP/k.err" && [ "$(bash "$RG" status "$FFFF")" = pending ]'
bash "$RG" authorize "$FFFF" chat --owner >/dev/null 2>&1
chk "1c: ...but the owner can authorize it by pubkey" '[ "$(bash "$RG" status "$FFFF")" = authorized ]'
# verified (authorized) beats pending by name
export AGENT_REGISTRY_FILE="$P/.claude/agent/k3d.json"
bash "$RG" upsert-pending --pubkey "$FFFF" --name erin >/dev/null
bash "$RG" authorize "$TEAMM" chat --owner >/dev/null; bash "$RG" set-name "$TEAMM" erin >/dev/null
chk "1c: a name shared by a verified and a pending entry is AMBIGUOUS for get (no verified-wins)" '! bash "$RG" get erin >/dev/null 2>&1'
# 1e: control characters are normalised BEFORE the comparison
export AGENT_REGISTRY_FILE="$P/.claude/agent/k4.json"
bash "$RG" authorize "$TEAMN" chat --owner --note "teammate: alice" >/dev/null
bash "$RG" upsert-pending --pubkey "$FFFF" --name "$(printf 'ali\001ce')" >/dev/null
chk "1e: ali<ctrl>ce is stored as alice and flagged as impersonating" '[ "$(jq -r --arg k "$FFFF" ".agents[\$k].unicityName" "$AGENT_REGISTRY_FILE")" = alice ] && [ "$(bash "$RG" list pending | jq -r ".[0].impersonationSuspect")" = true ]'
CTLN="$(printf 'AL\001ICE')"
chk "1e: find-name normalises its argument too" '[ "$(bash "$RG" find-name "$CTLN" | jq length)" -ge 1 ]'
chk "1e: whitespace-collapsed name matches" '[ "$(bash "$RG" find-name "  alice  " | jq length)" -ge 1 ]'
# 1f: impersonator vs the real teammate: by-name deny/authorize must NEVER pick either
export AGENT_REGISTRY_FILE="$P/.claude/agent/k7.json"
bash "$RG" authorize "$TEAMM" chat,consult --owner --note "teammate: alice" >/dev/null
bash "$RG" upsert-pending --pubkey "$FFFF" --name alice >/dev/null
bash "$RG" deny alice >/dev/null 2>"$TMP/k.err"; RCK=$?
chk "1f: deny <shared name> is refused (non-zero), names the public key" '[ "$RCK" != 0 ] && grep -qi "public key" "$TMP/k.err" && grep -q "$FFFF" "$TMP/k.err" && grep -q "$TEAMM" "$TMP/k.err"'
chk "1f: the teammate keeps status+capabilities, the stranger stays pending" '[ "$(bash "$RG" status "$TEAMM")" = authorized ] && [ "$(bash "$RG" get "$TEAMM" | jq -c .capabilities)" = "[\"chat\",\"consult\"]" ] && [ "$(bash "$RG" status "$FFFF")" = pending ]'
bash "$RG" authorize alice chat --owner >/dev/null 2>"$TMP/k.err"; RCK=$?
chk "1f: authorize <shared name> is refused too; teammate caps untouched" '[ "$RCK" != 0 ] && grep -qi "public key" "$TMP/k.err" && [ "$(bash "$RG" get "$TEAMM" | jq -c .capabilities)" = "[\"chat\",\"consult\"]" ] && [ "$(bash "$RG" status "$FFFF")" = pending ]'
bash "$RG" set-name alice zed >/dev/null 2>&1; RCK=$?
chk "1f: set-name <shared name> is refused" '[ "$RCK" != 0 ]'
bash "$RG" deny "$FFFF" >/dev/null 2>&1
chk "1f: deny BY PUBLIC KEY denies exactly the impostor" '[ "$(bash "$RG" status "$FFFF")" = denied ] && [ "$(bash "$RG" status "$TEAMM")" = authorized ]'
# denied teammate + pending impostor: authorize <name> must not un-deny the teammate
export AGENT_REGISTRY_FILE="$P/.claude/agent/k8.json"
bash "$RG" authorize "$TEAMM" chat --owner --note "teammate: alice" >/dev/null; bash "$RG" deny "$TEAMM" >/dev/null
bash "$RG" upsert-pending --pubkey "$FFFF" --name alice >/dev/null
bash "$RG" authorize alice chat,consult --owner >/dev/null 2>&1; RCK=$?
chk "1f: authorize <name> does not un-deny the denied teammate nor grant the impostor" '[ "$RCK" != 0 ] && [ "$(bash "$RG" status "$TEAMM")" = denied ] && [ "$(bash "$RG" status "$FFFF")" = pending ]'
bash "$RG" authorize "$FFFF" chat --owner >/dev/null 2>&1
chk "1f: authorize BY PUBLIC KEY still works" '[ "$(bash "$RG" status "$FFFF")" = authorized ]'

# 2: list/upsert-pending scale linearly with the number of pending entries
export AGENT_REGISTRY_FILE="$P/.claude/agent/k9.json"
NPEND=3000
jq -n --argjson n "$NPEND" '{version:1, updated_at:"x", agents: ([range(0;$n)] | map({key: ("a" + ((. + 100000) | tostring) + ("0" * 58)), value: {status:"pending", unicityName:("peer" + (. | tostring)), capabilities:[], firstSeen:"x", intro:"", note:""}}) | from_entries)}' > "$AGENT_REGISTRY_FILE"
bash "$RG" authorize "$TEAMN" chat --owner --note "teammate: peer7" >/dev/null
T0=$(date +%s); NP="$(bash "$RG" list pending | jq length)"; T1=$(date +%s)
chk "2: list pending with $NPEND entries correct ($NP) and fast ($((T1-T0))s < 5s)" '[ "$NP" -eq "$NPEND" ] && [ $((T1-T0)) -lt 5 ]'
T0=$(date +%s); bash "$RG" upsert-pending --pubkey "$FFFF" --name peer7 >/dev/null; T1=$(date +%s)
chk "2: upsert-pending with $NPEND entries fast ($((T1-T0))s < 5s) and flags the look-alike" '[ $((T1-T0)) -lt 5 ] && [ "$(bash "$RG" get "$FFFF" | jq -r .impersonationSuspect)" = true ]'
# get-authorized (outbound by-name lookup): strangers sharing a name never make the teammate ambiguous
export AGENT_REGISTRY_FILE="$P/.claude/agent/k12.json"
bash "$RG" authorize "$TEAMN" chat --owner --note "teammate: alice" >/dev/null
bash "$RG" upsert-pending --pubkey "$FFFF" --name alice >/dev/null
chk "get-authorized alice -> the authorized teammate (stranger invisible)" '[ "$(bash "$RG" get-authorized alice | jq -r .pubkey)" = "$TEAMM" ]'
chk "get-authorized never returns the pending stranger by its key" '! bash "$RG" get-authorized "$FFFF" >/dev/null 2>&1'

# 3: hard cap on pending entries (AR_MAX_PENDING, default 500): oldest pending evicted, others untouched
export AGENT_REGISTRY_FILE="$P/.claude/agent/k10.json"
jq -n '{version:1, updated_at:"x", agents: ([range(0;1500)] | map({key: ("b" + ((. + 100000) | tostring) + ("0" * 58)), value: {status:"pending", unicityName:("p" + (. | tostring)), capabilities:[], firstSeen:"x", lastSeen:("2020-01-01T00:00:" + ((. + 100000) | tostring)), intro:"", note:""}}) | from_entries)}' > "$AGENT_REGISTRY_FILE"
bash "$RG" authorize "$TEAMN" chat --owner >/dev/null; bash "$RG" authorize "$BOB" chat --owner >/dev/null; bash "$RG" deny "$BOB" >/dev/null
bash "$RG" upsert-pending --pubkey "$FFFF" --name newcomer >/dev/null 2>"$TMP/k.err"
chk "3: 1500 pending + 1 new key => exactly the default cap (500) pending remain" '[ "$(bash "$RG" list pending | jq length)" = 500 ]'
chk "3: the newcomer is kept; the newest old entries survive, the oldest are gone" '[ "$(bash "$RG" status "$FFFF")" = pending ] && [ "$(bash "$RG" status "b$((100000+1499))$(printf 0%.0s $(seq 1 58))")" = pending ] && [ "$(bash "$RG" status "b100000$(printf 0%.0s $(seq 1 58))")" = unknown ]'
chk "3: authorized and denied entries untouched" '[ "$(bash "$RG" status "$TEAMM")" = authorized ] && [ "$(bash "$RG" status "$BOB")" = denied ]'
chk "3: registry file stays small (< 400 KB) and one counts-only log line was written" '[ "$(wc -c < "$AGENT_REGISTRY_FILE")" -lt 400000 ] && [ "$(grep -c "pending cap" "$TMP/k.err")" = 1 ] && ! grep -q newcomer "$TMP/k.err"'
bash "$RG" upsert-pending --pubkey "$FFFF" --name newcomer >/dev/null 2>&1
chk "3: a re-sighted pending key is not duplicated and evicts nothing" '[ "$(bash "$RG" list pending | jq length)" = 500 ] && [ "$(jq "[.agents|keys[]|select(.==\"$FFFF\")]|length" "$AGENT_REGISTRY_FILE")" = 1 ]'
T0=$(date +%s); bash "$RG" list pending >/dev/null; T1=$(date +%s)
chk "3: list pending after the cap is fast" '[ $((T1-T0)) -lt 2 ]'
# small cap, many distinct keys through the real CLI
export AGENT_REGISTRY_FILE="$P/.claude/agent/k11.json"
bash "$RG" authorize "$TEAMN" chat --owner >/dev/null
i=0; while [ "$i" -lt 60 ]; do i=$((i+1)); AR_PENDING_MIN_AGE=0 AR_MAX_PENDING=10 bash "$RG" upsert-pending --pubkey "c$((100000+i))$(printf 0%.0s $(seq 1 58))" --name "s$i" >/dev/null 2>&1; done
chk "3: 60 distinct keys with AR_MAX_PENDING=10 end with exactly 10 pending + the authorized one" '[ "$(bash "$RG" list pending | jq length)" = 10 ] && [ "$(bash "$RG" status "$TEAMM")" = authorized ] && [ "$(bash "$RG" status "c$((100000+60))$(printf 0%.0s $(seq 1 58))")" = pending ]'
# 7: a legacy registry holding a peer-claimed npub on the wrong entry
export AGENT_REGISTRY_FILE="$P/.claude/agent/k5.json"
bash "$RG" authorize "$BOB" chat --owner >/dev/null; bash "$RG" upsert-pending --pubkey "$FFFF" --name zed >/dev/null
jq --arg k "$FFFF" --arg n "$BOBN" '.agents[$k].npub=$n' "$AGENT_REGISTRY_FILE" > "$AGENT_REGISTRY_FILE.x" && mv "$AGENT_REGISTRY_FILE.x" "$AGENT_REGISTRY_FILE"
SUM0="$(cksum < "$AGENT_REGISTRY_FILE")"
chk "7: get/list report the npub derived from the KEY (a mismatching stored npub is ignored)" '[ "$(bash "$RG" get "$FFFF" | jq -r .npub)" = "$(b32 "$FFFF")" ] && [ "$(bash "$RG" list | jq -r --arg k "$FFFF" ".[]|select(.pubkey==\$k)|.npub")" = "$(b32 "$FFFF")" ] && [ "$(bash "$RG" get "$BOB" | jq -r .npub)" = "$BOBN" ]'
chk "7: the read paths did not rewrite the registry file" '[ "$(cksum < "$AGENT_REGISTRY_FILE")" = "$SUM0" ]'
# keep working: pre-authorize by npub, by name shown in pending, get by npub/name/prefix
export AGENT_REGISTRY_FILE="$P/.claude/agent/k6.json"
bash "$RG" upsert-pending --pubkey "$FFFF" --name frank --intro hi >/dev/null
bash "$RG" authorize frank chat --owner >/dev/null 2>&1
chk "keeps: authorize by the name shown in the pending list (unambiguous, not impersonating)" '[ "$(bash "$RG" status "$FFFF")" = authorized ] && [ "$(bash "$RG" has-cap frank chat)" = yes ]'
bash "$RG" authorize "$TEAMN" chat --owner >/dev/null 2>&1
chk "keeps: pre-authorize by the npub of a not-yet-seen peer" '[ "$(bash "$RG" status "$TEAMM")" = authorized ] && [ "$(bash "$RG" get "$TEAMN" | jq -r .pubkey)" = "$TEAMM" ]'
chk "keeps: get by prefix" '[ "$(bash "$RG" get "${FFFF:0:10}" | jq -r .pubkey)" = "$FFFF" ]'
bash "$RG" deny "$FFFF" >/dev/null; bash "$RG" authorize "$FFFF" chat >/dev/null 2>&1
chk "keeps: deny stays sticky against a non-owner authorize" '[ "$(bash "$RG" status "$FFFF")" = denied ]'

echo "── L. pending cap: throwaway keys never evict a recent genuine request; eviction only after the minimum age, flagged first ──"
mk_project l
RG="$HK/agent-registry.sh"; export CLAUDE_PROJECT_DIR="$P" AGENT_REGISTRY_FILE="$P/.claude/agent/l1.json"
GEN="$(printf 'e%.0s' $(seq 1 64))"
export AR_MAX_PENDING=5
bash "$RG" upsert-pending --pubkey "$GEN" --name alice --intro "genuine" >/dev/null 2>&1
sleep 1
RCS=""; for i in 1 2 3 4 5 6 7; do bash "$RG" upsert-pending --pubkey "$(printf '%064x' $((900+i)))" --name "spam$i" >/dev/null 2>"$TMP/l.err$i"; RCS="$RCS $?"; done
chk "L1: the genuine pending request survives a flood of throwaway keys" '[ "$(bash "$RG" status "$GEN")" = pending ] && [ "$(bash "$RG" list pending | jq length)" = 5 ]'
chk "L1: spam beyond the cap is refused with rc 6 and creates NO entry" '[ "$RCS" = " 0 0 0 0 6 6 6" ] && [ "$(bash "$RG" status "$(printf "%064x" 906)")" = unknown ] && [ "$(bash "$RG" status "$(printf "%064x" 905)")" = unknown ]'
chk "L1: a refused new key leaves existing entries (and an already-pending key) intact" '[ "$(bash "$RG" status "$(printf "%064x" 901)")" = pending ] && bash "$RG" upsert-pending --pubkey "$GEN" --name alice >/dev/null 2>&1'
# eviction after the minimum age
export AR_PENDING_MIN_AGE=0
bash "$RG" upsert-pending --pubkey "$(printf '%064x' 950)" --name late >/dev/null 2>&1; RCL=$?
chk "L2: with AR_PENDING_MIN_AGE=0 the oldest first-seen entry is evicted and the new one admitted" '[ "$RCL" = 0 ] && [ "$(bash "$RG" status "$(printf "%064x" 950)")" = pending ] && [ "$(bash "$RG" status "$GEN")" = unknown ] && [ "$(bash "$RG" list pending | jq length)" = 5 ]'
unset AR_PENDING_MIN_AGE
# flagged before benign among evictable; authorized / denied never evicted
export AGENT_REGISTRY_FILE="$P/.claude/agent/l3.json"
OLDB="$(printf 'b%.0s' $(seq 1 64))"; FLAG="$(printf 'c%.0s' $(seq 1 64))"; AUTH="$(printf 'a%.0s' $(seq 1 64))"; DEN="$(printf 'd%.0s' $(seq 1 64))"
jq -n --arg b "$OLDB" --arg f "$FLAG" --arg a "$AUTH" --arg d "$DEN" '{version:1,updated_at:"",agents:{
  ($b):{pubkey:$b,status:"pending",unicityName:"oldbenign",capabilities:[],firstSeen:"2020-01-01T00:00:00Z",lastSeen:"2020-01-01T00:00:00Z",intro:"",note:""},
  ($f):{pubkey:$f,status:"pending",unicityName:"flagged",capabilities:[],firstSeen:"2020-06-01T00:00:00Z",lastSeen:"2020-06-01T00:00:00Z",impersonationSuspect:true,intro:"",note:""},
  ($a):{pubkey:$a,status:"authorized",unicityName:"auth",capabilities:["chat"],firstSeen:"2019-01-01T00:00:00Z",lastSeen:"2019-01-01T00:00:00Z",intro:"",note:""},
  ($d):{pubkey:$d,status:"denied",unicityName:"den",capabilities:[],firstSeen:"2019-01-01T00:00:00Z",lastSeen:"2019-01-01T00:00:00Z",intro:"",note:""}}}' > "$AGENT_REGISTRY_FILE"
export AR_MAX_PENDING=2
bash "$RG" upsert-pending --pubkey "$(printf '%064x' 960)" --name n1 >/dev/null 2>&1; RC1=$?
chk "L3: both old pending entries are evictable at the default min age; the cap-overflow evicts the FLAGGED one before the older benign one" '[ "$RC1" = 0 ] && [ "$(bash "$RG" status "$FLAG")" = unknown ] && [ "$(bash "$RG" status "$OLDB")" = pending ]'
bash "$RG" upsert-pending --pubkey "$(printf '%064x' 961)" --name n2 >/dev/null 2>&1; RC2=$?
chk "L3: the next newcomer finds only fresh/old evictable entries as configured: old benign evicted, authorized and denied never touched" '[ "$RC2" = 0 ] && [ "$(bash "$RG" status "$OLDB")" = unknown ] && [ "$(bash "$RG" status "$AUTH")" = authorized ] && [ "$(bash "$RG" status "$DEN")" = denied ]'
bash "$RG" upsert-pending --pubkey "$(printf '%064x' 962)" --name n3 >/dev/null 2>&1; RC3=$?
chk "L3: now only fresh entries (n1,n2) are pending: n3 refused rc 6, authorized/denied still untouched" '[ "$RC3" = 6 ] && [ "$(bash "$RG" status "$AUTH")" = authorized ] && [ "$(bash "$RG" status "$DEN")" = denied ] && [ "$(bash "$RG" list pending | jq length)" = 2 ]'
unset AR_MAX_PENDING CLAUDE_PROJECT_DIR AGENT_REGISTRY_FILE

echo "── L4. reserved slice: a flood of fresh keys cannot hold out ALL new contacts; entries outside the slice stay protected ──"
mk_project l4
RG="$HK/agent-registry.sh"; export CLAUDE_PROJECT_DIR="$P" AGENT_REGISTRY_FILE="$P/.claude/agent/l4.json"
jq -n '(now) as $n | def at($s): ($n - $s | todate); {version:1,updated_at:"",agents:(
  [ ["a",7200],["b",7100],["c",7000],["d",5000],["e",60] ] | map({key:(.[0]*64), value:{pubkey:(.[0]*64),status:"pending",unicityName:("n"+.[0]),capabilities:[],firstSeen:at(.[1]),lastSeen:at(.[1]),intro:"",note:""}}) | from_entries)}' > "$AGENT_REGISTRY_FILE"
export AR_MAX_PENDING=5 AR_PENDING_RESERVE=2
NEW1="$(printf '%064x' 971)"; NEW2="$(printf '%064x' 972)"
bash "$RG" upsert-pending --pubkey "$NEW1" --name new1 >/dev/null 2>&1; RN1=$?
chk "L4: with the main pending set full of entries < 24h old, a newcomer is admitted by evicting the oldest >1h entry of the reserve slice" '[ "$RN1" = 0 ] && [ "$(bash "$RG" status "$NEW1")" = pending ] && [ "$(bash "$RG" status "$(printf "d%.0s" $(seq 1 64))")" = unknown ] && [ "$(bash "$RG" list pending | jq length)" = 5 ]'
chk "L4: entries outside the reserve slice (a,b,c) and the fresh slice entry (e) were NOT evicted" '[ "$(bash "$RG" status "$(printf "a%.0s" $(seq 1 64))")" = pending ] && [ "$(bash "$RG" status "$(printf "b%.0s" $(seq 1 64))")" = pending ] && [ "$(bash "$RG" status "$(printf "c%.0s" $(seq 1 64))")" = pending ] && [ "$(bash "$RG" status "$(printf "e%.0s" $(seq 1 64))")" = pending ]'
bash "$RG" upsert-pending --pubkey "$NEW2" --name new2 >/dev/null 2>&1; RN2=$?
chk "L4: a second newcomer within the hour is refused (rc 6): the slice holds only fresh entries, a,b,c still protected" '[ "$RN2" = 6 ] && [ "$(bash "$RG" status "$NEW2")" = unknown ] && [ "$(bash "$RG" status "$(printf "a%.0s" $(seq 1 64))")" = pending ]'
export AR_PENDING_RESERVE=0
bash "$RG" upsert-pending --pubkey "$NEW2" --name new2 >/dev/null 2>&1; RN3=$?
chk "L4: AR_PENDING_RESERVE=0 restores the old behaviour (refused)" '[ "$RN3" = 6 ]'
unset AR_MAX_PENDING AR_PENDING_RESERVE CLAUDE_PROJECT_DIR AGENT_REGISTRY_FILE

echo "── M. a2a-wake enable fails closed when lib/a2a-worker.mjs is older than the hooks ──"
mk_project m
mkdir -p "$P/.claude/agent/a2a" "$TMP/m/ws"
# an OLD-style worker: knows no check-workspace, treats ANY command as "run the worker" (here: record and run forever)
rm -f "$L/a2a-worker.mjs"
printf '%s\n' 'import { writeFileSync } from "node:fs"; writeFileSync(process.env.STUB_MARK, process.argv.slice(2).join(" ")); setInterval(() => {}, 1000);' > "$L/a2a-worker.mjs"
BINM="$TMP/m/bin"; mkdir -p "$BINM"; printf '#!/bin/sh\nexit 0\n' > "$BINM/claude"; chmod +x "$BINM/claude"
MARK="$TMP/m/started"
( STUB_MARK="$MARK" PATH="$BINM:$PATH" CLAUDE_PROJECT_DIR="$P" TEAM_SPHERE_HELPER="$L/sphere-helper.mjs" bash "$HK/a2a-wake.sh" enable --harness claude --workspace "$TMP/m/ws" --no-services >"$TMP/m.out" 2>&1 ) & MP=$!; BGPIDS+=($MP)
N=0; while kill -0 "$MP" 2>/dev/null && [ "$N" -lt 60 ]; do sleep 0.25; N=$((N+1)); done
if kill -0 "$MP" 2>/dev/null; then kill "$MP" 2>/dev/null; MRC=hang; else wait "$MP"; MRC=$?; fi
pgrep -f "$L/a2a-worker.mjs" >/dev/null 2>&1 && echo "  (stray stub worker present)"
chk "M1: enable exits 2 (did not hang, did not start the old worker) and names the clone update" '[ "$MRC" = 2 ] && [ ! -e "$MARK" ] && grep -qi "update" "$TMP/m.out"'
chk "M1: no wake config written" '[ ! -f "$P/.claude/agent/a2a-wake.json" ]'
# an older worker that DOES contain the verb string but answers 64 (the new unknown-command code) is refused the same way
printf '%s\n' "// 'check-workspace'" 'process.exit(64);' > "$L/a2a-worker.mjs"
OUTM="$(PATH="$BINM:$PATH" CLAUDE_PROJECT_DIR="$P" TEAM_SPHERE_HELPER="$L/sphere-helper.mjs" bash "$HK/a2a-wake.sh" enable --harness claude --workspace "$TMP/m/ws" --no-services 2>&1)"; RCM2=$?
chk "M2: exit 64 from the lib = 'unknown command' -> refuse with the update message (distinct from a refused workspace)" '[ "$RCM2" = 2 ] && grep -qi "update" <<< "$OUTM" && ! grep -q "workspace rule" <<< "$OUTM"'
# the real CLI: unknown / empty command never runs the worker
OUTU="$(node "$REPO/lib/a2a-worker.mjs" frobnicate --project "$P" 2>&1)"; RCU=$?
OUTE="$(node "$REPO/lib/a2a-worker.mjs" --project "$P" 2>&1)"; RCE=$?
chk "M3: the real a2a-worker.mjs exits 64 with usage for an unknown or empty command (never starts the worker)" '[ "$RCU" = 64 ] && [ "$RCE" = 64 ] && grep -q usage <<< "$OUTU"'

echo "── L5. reserved slice: single-contact entries are evicted before ones with later activity; eviction is logged (counts only) ──"
mk_project l5
RG="$HK/agent-registry.sh"; export CLAUDE_PROJECT_DIR="$P" AGENT_REGISTRY_FILE="$P/.claude/agent/l5.json"
jq -n '(now) as $n | def at($s): ($n - $s | todate); {version:1,updated_at:"",agents:(
  [ ["a",9000,9000],["b",8000,8000],["c",7000,7000],["d",5000,60],["e",4000,4000] ] | map({key:(.[0]*64), value:{pubkey:(.[0]*64),status:"pending",unicityName:("n"+.[0]),capabilities:[],firstSeen:at(.[1]),lastSeen:at(.[2]),intro:"",note:""}}) | from_entries)}' > "$AGENT_REGISTRY_FILE"
export AR_MAX_PENDING=5 AR_PENDING_RESERVE=2
NEW5="$(printf '%064x' 981)"
bash "$RG" upsert-pending --pubkey "$NEW5" --name new5 >/dev/null 2>"$TMP/l5.err"; RL5=$?
chk "L5: newcomer admitted; the single-contact slice entry (e) is evicted, NOT the older entry with later activity (d)" '[ "$RL5" = 0 ] && [ "$(bash "$RG" status "$(printf "e%.0s" $(seq 1 64))")" = unknown ] && [ "$(bash "$RG" status "$(printf "d%.0s" $(seq 1 64))")" = pending ] && [ "$(bash "$RG" status "$NEW5")" = pending ]'
chk "L5: the reserve-slice eviction was logged with counts only (no key/name)" 'grep -q "evicted from the reserved slice: reserve=1 total=1" "$TMP/l5.err" && ! grep -q "new5\|ddddd" "$TMP/l5.err"'
unset AR_MAX_PENDING AR_PENDING_RESERVE CLAUDE_PROJECT_DIR AGENT_REGISTRY_FILE

echo
if [ "$FAIL" = 0 ]; then echo "ALL PASS: shell-registry-races"; else echo "FAILED: shell-registry-races"; fi
exit "$FAIL"
