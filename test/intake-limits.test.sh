#!/bin/bash
# intake-limits.test.sh — hermetic regression tests for the SIZE CLIFFS of the legacy intake hooks.
# Root cause fixed: large data was handed to `jq` as ONE command-line argument (Linux limit: 128 KB per
# argument -> E2BIG, rc 70). Covers:
#   1. on-dm.sh / on-group-message.sh with a 60 KB body of control characters / of quotes
#   2. classify-inbound.sh pending surface: 300 pending senders with 38 KB intros (exit 0, intros capped, failure = non-zero)
#   3. stamp apply scales with the backlog (700 stamps, > 128 KB of stamps, id-less legacy message too)
#   4. unclassified backlog cap (CLASSIFY_MAX_UNCLASSIFIED) -> oldest stamped `overflow`, evictable; bounded run time
#   5. agent-comms-check.sh with a > 128 KB poll: merged, deduped, nothing unclassified dropped, classifier failure propagates
#   6. test/lib/fake-helper.mjs does not write a stray ./undefined
# No network, no identities, no model. Run:  bash test/intake-limits.test.sh
set -uo pipefail

FAIL=0
pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=1; }
chk()  { if eval "$2"; then pass "$1"; else fail "$1 — [$2]"; fi; }

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/intake-limits.XXXXXX")"
STATE_DIRS=""
cleanup() { rm -rf "$TMP"; [ -n "$STATE_DIRS" ] && rm -rf $STATE_DIRS; }
trap cleanup EXIT

hex() { printf '%064x' "$1"; }
SELF="$(printf 'b%.0s' $(seq 1 64))"
STRANGER="$(printf 'd%.0s' $(seq 1 64))"

# mk_project <name> → P, HK, SD, MSGFILE; hermetic copy of the hooks, fake identity, empty registry
mk_project() {
  local n="$1"
  P="$TMP/$n/project"; mkdir -p "$P/.claude/agent"
  cp -r "$REPO/claude_conf/hooks" "$P/.claude/hooks"
  printf '{"public_key":"02%s","npub":"npub1selfxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}' "$SELF" > "$P/.claude/agent/identity.json"
  printf '{"agent_nametag":"me","owner_npub":"","owner_nametag":""}' > "$P/.claude/agent/config.json"
  HK="$P/.claude/hooks"
  SD="$(. "$HK/state-dir.sh" 2>/dev/null && printf '%s' "$STATE_DIR")"
  rm -rf "$SD"; mkdir -p "$SD"; STATE_DIRS="$STATE_DIRS $SD"
  MSGFILE="$SD/agent-messages.json"
  export CLAUDE_PROJECT_DIR="$P" AGENT_REGISTRY_FILE="$P/.claude/agent/agent-registry.json"
  unset A2A_LOCK_TIMEOUT AGENT_MESSAGES_MAX CLASSIFY_MAX_UNCLASSIFIED CLASSIFY_BUDGET_S TEAM_SPHERE_HELPER
}
now_s() { date +%s; }

echo "=============================================================="
echo " INTAKE SIZE LIMITS (hermetic)"
echo "=============================================================="

# ───────────── 1. 60 KB bodies through the intake hooks ─────────────
echo; echo "── 1. on-dm.sh / on-group-message.sh: 60 KB control-char / 70 KB quote bodies ──"
mk_project one
head -c 60000 /dev/zero | tr '\0' '\001' > "$TMP/ctl.txt"
head -c 70000 /dev/zero | tr '\0' '"'    > "$TMP/quote.txt"   # 140 KB once escaped
n=1
for kind in dm group; do
  for b in ctl quote; do
    id="$(hex $n)"; n=$((n+1)); want=60000; [ "$b" = quote ] && want=70000
    jq -Rs --arg id "$id" --arg pk "$STRANGER" '{id:$id, pubkey:$pk, content:., created_at:1767225600, tags:[["h","grp1"]]}' "$TMP/$b.txt" > "$TMP/in.json"
    if [ "$kind" = dm ]; then bash "$HK/on-dm.sh" < "$TMP/in.json" 2>"$TMP/err.txt"; else bash "$HK/on-group-message.sh" < "$TMP/in.json" 2>"$TMP/err.txt"; fi
    rc=$?
    chk "$kind/$b: exit 0 (was rc 70, Argument list too long)" '[ "$rc" = 0 ]'
    chk "$kind/$b: stored intact" '[ "$(jq -r --arg id "$id" "[.messages[] | select(.id == \$id)][0].body | length" "$MSGFILE")" = $want ]'
    chk "$kind/$b: classified" '[ "$(jq -r --arg id "$id" "[.messages[] | select(.id == \$id)][0].authz.classified" "$MSGFILE")" = true ]'
  done
done
chk "all 4 messages present, none duplicated" '[ "$(jq ".messages | length" "$MSGFILE")" = 4 ]'

# ───────────── 2. pending surface ─────────────
echo; echo "── 2. pending surface: 300 pending senders, 38 KB intros ──"
mk_project two
jq -n --arg intro "$(head -c 38000 /dev/zero | tr '\0' 'x')" '
  {version:1, updated_at:"", agents: ([range(0;300)] | map({key:(. + 1 | tostring | ("0" * (64 - length)) + .), value:{pubkey:(. + 1 | tostring | ("0" * (64 - length)) + .), npub:"", unicityName:("n" + tostring), status:"pending", capabilities:[], firstSeen:"2026-01-01T00:00:00Z", intro:$intro, firstContact:"dm", note:""}}) | from_entries)}' > "$AGENT_REGISTRY_FILE"
printf '{"unread":false,"unread_count":0,"priority_count":0,"messages":[{"type":"dm","from":"%s","from_name":"","body":"hello","timestamp":"2026-01-01T00:00:00Z","priority":false,"read":false,"id":"%s"}]}' "$STRANGER" "$(hex 9)" > "$MSGFILE"
bash "$HK/classify-inbound.sh" >/dev/null 2>"$TMP/err.txt"; rc=$?
PS="$SD/agent-authz-pending.json"
chk "classifier exits 0" '[ "$rc" = 0 ]'
chk "surface written with all 301 pending (300 + new sender)" '[ "$(jq .count "$PS")" = 301 ]'
chk "every intro capped at 2000 characters" '[ "$(jq "[.pending[].intro | length] | max" "$PS")" -le 2000 ]'
# a surface that cannot be built is a NON-ZERO exit, never swallowed (nothing unclassified: the early-exit path)
printf '{"unread":false,"unread_count":0,"priority_count":0,"messages":[]}' > "$MSGFILE"
printf 'not json' > "$AGENT_REGISTRY_FILE"
bash "$HK/classify-inbound.sh" >/dev/null 2>"$TMP/err.txt"; rc=$?
chk "a surface failure is a non-zero exit (was swallowed, exit 0)" '[ "$rc" != 0 ]'

# ───────────── 3. stamp apply scales (> 128 KB of stamps) ─────────────
echo; echo "── 3. stamp apply: 700 messages (> 128 KB of stamps) incl. id-less legacy ──"
mk_project three
jq -n --arg self "$SELF" '{unread:true,unread_count:700,priority_count:0,messages:([range(0;700)] | map({type:"dm",from:$self,from_name:"",body:("m" + tostring),timestamp:"2026-01-01T00:00:00Z",priority:false,read:false} + (if . < 698 then {id:((. + 1000) | tostring | ("a" * (64 - length)) + .)} else {} end)))}' > "$MSGFILE"
t0="$(now_s)"; CLASSIFY_BUDGET_S=300 bash "$HK/classify-inbound.sh" >/dev/null 2>"$TMP/err.txt"; rc=$?; t1="$(now_s)"
chk "classifier exits 0" '[ "$rc" = 0 ]'
chk "all 700 stamped (698 by id, 2 id-less by content key)" '[ "$(jq "[.messages[] | select(.authz == null)] | length" "$MSGFILE")" = 0 ]'
chk "role self on the id-less legacy messages" '[ "$(jq -r "[.messages[] | select((.id // \"\") == \"\") | .authz.role] | unique | join(\",\")" "$MSGFILE")" = self ]'
echo "  (classify of 700 messages took $((t1 - t0)) s)"

# ───────────── 4. unclassified backlog cap + bounded run time ─────────────
echo; echo "── 4. backlog cap: oldest unclassified become overflow; run time bounded ──"
mk_project four
BIG="$(head -c 20000 /dev/zero | tr '\0' 'y')"
jq -n --arg b "$BIG" --arg from "$STRANGER" '{unread:true,unread_count:600,priority_count:0,messages:([range(0;600)] | map({type:"dm",from:$from,from_name:"",body:$b,timestamp:"2026-01-01T00:00:00Z",priority:false,read:false,id:((. + 1) | tostring | ("c" * (64 - length)) + .)}))}' > "$MSGFILE"
jq -nc --arg id "$(hex 77)" --arg pk "$STRANGER" '{id:$id, pubkey:$pk, content:"newest", created_at:1767225600}' > "$TMP/in.json"
t0="$(now_s)"
AGENT_MESSAGES_MAX=5000 CLASSIFY_MAX_UNCLASSIFIED=100 CLASSIFY_BUDGET_S=1 bash "$HK/on-dm.sh" < "$TMP/in.json" 2>"$TMP/err.txt"; rc=$?
t1="$(now_s)"
chk "hook exit 0 with a 600 x 20 KB backlog" '[ "$rc" = 0 ]'
chk "oldest 501 unclassified were stamped overflow (601 - cap 100)" '[ "$(jq "[.messages[] | select(.authz.status == \"overflow\")] | length" "$MSGFILE")" = 501 ]'
chk "overflow stamps hit the OLDEST first (indices 0..500), the rest untouched" '[ "$(jq -r "[.messages[0:501][] | .authz.status] | unique | join(\",\")" "$MSGFILE")" = overflow ] && [ "$(jq -r "[.messages[501:][] | .authz.status // \"none\"] | map(select(. == \"overflow\")) | length" "$MSGFILE")" = 0 ]'
chk "the newest message is not overflowed" '[ "$(jq -r --arg id "$(hex 77)" "[.messages[] | select(.id == \$id)][0].authz.status // \"none\"" "$MSGFILE")" != overflow ]'
chk "log line mentions the cap, no message body" 'grep -q "backlog cap" "$TMP/err.txt" && ! grep -q yyyyyyyy "$TMP/err.txt"'
chk "hook run bounded (< 40 s)" '[ $((t1 - t0)) -lt 40 ]'
echo "  (on-dm.sh over a 600 x 20 KB backlog took $((t1 - t0)) s)"
# overflowed messages are evictable by the normal retention
jq -nc --arg id "$(hex 78)" --arg pk "$STRANGER" '{id:$id, pubkey:$pk, content:"newer", created_at:1767225601}' > "$TMP/in.json"
AGENT_MESSAGES_MAX=200 CLASSIFY_MAX_UNCLASSIFIED=100 CLASSIFY_BUDGET_S=1 bash "$HK/on-dm.sh" < "$TMP/in.json" 2>/dev/null
chk "retention then evicts the classified/overflow ones down to the cap" '[ "$(jq ".messages | length" "$MSGFILE")" -le 200 ] && [ "$(jq "[.messages[] | select(.authz == null)] | length" "$MSGFILE")" -le 101 ]'

# ───────────── 5. agent-comms-check.sh with a > 128 KB poll ─────────────
echo; echo "── 5. agent-comms-check.sh: > 128 KB poll ──"
mk_project five
cat > "$P/stub-helper.mjs" <<'JS'
import { readFileSync } from 'node:fs';
if (process.argv[2] === 'check-messages') process.stdout.write(readFileSync(process.env.STUB_POLL, 'utf-8'));
JS
export TEAM_SPHERE_HELPER="$P/stub-helper.mjs" STUB_POLL="$TMP/poll.json"
jq -n --arg b "$(head -c 20000 /dev/zero | tr '\0' 'z')" --arg from "$STRANGER" '{messages:([range(0;10)] | map({type:"dm",from:$from,body:$b,timestamp:"2026-01-01T00:00:00Z",priority:false,read:false,id:((. + 1) | tostring | ("e" * (64 - length)) + .)})), complete:true}' > "$STUB_POLL"
chk "the poll really exceeds 128 KB" '[ "$(wc -c < "$STUB_POLL")" -gt 131072 ]'
run_check() { rm -f "$SD/agent-comms-last-poll"; echo '{}' | bash "$HK/agent-comms-check.sh" 2>"$TMP/err.txt"; }
run_check; rc=$?
chk "exit 0 (was rc 70, cursor rolled back)" '[ "$rc" = 0 ]'
chk "all 10 messages merged and classified" '[ "$(jq ".messages | length" "$MSGFILE")" = 10 ] && [ "$(jq "[.messages[] | select(.authz == null)] | length" "$MSGFILE")" = 0 ]'
chk "last-OK cursor advanced (not rolled back)" '[ "$(cat "$SD/agent-comms-last-ok")" -ge "$(( $(now_s) - 30 ))" ]'
run_check; rc=$?
chk "re-polling the same events does not duplicate (dedup by id)" '[ "$rc" = 0 ] && [ "$(jq ".messages | length" "$MSGFILE")" = 10 ]'
# unclassified messages are never dropped by the trim: classifier replaced by a no-op, 600 > cap 500
mk_project five_b
export TEAM_SPHERE_HELPER="$P/stub-helper.mjs"; cp "$TMP/five/project/stub-helper.mjs" "$P/stub-helper.mjs"
printf '#!/bin/bash\nexit 0\n' > "$HK/classify-inbound.sh"
jq -n --arg from "$STRANGER" '{messages:([range(0;600)] | map({type:"dm",from:$from,body:"x",timestamp:"2026-01-01T00:00:00Z",priority:false,read:false,id:((. + 1) | tostring | ("f" * (64 - length)) + .)})), complete:true}' > "$STUB_POLL"
CLASSIFY_MAX_UNCLASSIFIED=1000 run_check; rc=$?
chk "600 unclassified kept although the retention cap is 500" '[ "$rc" = 0 ] && [ "$(jq ".messages | length" "$MSGFILE")" = 600 ]'
# classifier failure propagates and holds the cursor back
printf '#!/bin/bash\nexit 3\n' > "$HK/classify-inbound.sh"
echo 1700000000 > "$SD/agent-comms-last-ok"
jq -n --arg from "$STRANGER" '{messages:[{type:"dm",from:$from,body:"y",timestamp:"2026-01-01T00:00:00Z",priority:false,read:false,id:"'"$(hex 99)"'"}], complete:true}' > "$STUB_POLL"
run_check; rc=$?
chk "classifier failure -> non-zero exit (was || true)" '[ "$rc" = 3 ]'
chk "classifier failure -> cursor not advanced" '[ "$(cat "$SD/agent-comms-last-ok")" -lt 1700000000 ] || [ "$(cat "$SD/agent-comms-last-ok")" -le "$(( $(now_s) - 86400 + 60 ))" ]'

# ───────────── 5b. overflow must never eat a legitimate message (poll path) ─────────────
echo; echo "── 5b. poll path: authorized-peer + owner DMs older than 510 stranger DMs survive the overflow cap ──"
PEER="$(printf 'a%.0s' $(seq 1 64))"; OWNERHEX="$(printf 'e%.0s' $(seq 1 64))"
ID1="$(printf '1%.0s' $(seq 1 64))"; ID2="$(printf '2%.0s' $(seq 1 64))"
peer_registry() { jq -n --arg p "$PEER" '{version:1,agents:{($p):{pubkey:$p,status:"authorized",capabilities:["chat"],unicityName:"peer"}}}' > "$AGENT_REGISTRY_FILE"; }
mk_project six
cp "$TMP/five/project/stub-helper.mjs" "$P/stub-helper.mjs"; export TEAM_SPHERE_HELPER="$P/stub-helper.mjs" STUB_POLL="$TMP/poll6.json"
printf '{"agent_nametag":"me","owner_npub":"%s","owner_nametag":""}' "$OWNERHEX" > "$P/.claude/agent/config.json"
peer_registry
printf '#!/bin/bash\nexit 0\n' > "$HK/classify-inbound.sh"   # isolate the merge: nothing gets classified
jq -n --arg peer "$PEER" --arg owner "$OWNERHEX" --arg s "$STRANGER" --arg i1 "$ID1" --arg i2 "$ID2" '{messages:(
  [{type:"dm",from:$peer,body:"peer request",timestamp:"2026-01-01T00:00:00Z",priority:false,read:false,id:$i1},
   {type:"dm",from:$owner,body:"owner says",timestamp:"2026-01-01T00:00:01Z",priority:true,read:false,id:$i2}]
  + ([range(0;510)] | map({type:"dm",from:$s,body:"spam",timestamp:"2026-01-01T00:01:00Z",priority:false,read:false,id:((. + 1) | tostring | ("c" * (64 - length)) + .)}))),complete:true}' > "$STUB_POLL"
run_check; rc=$?
chk "poll merge exit 0" '[ "$rc" = 0 ]'
chk "the authorized-peer DM is still in the state file, NOT overflowed" '[ "$(jq -r --arg id "$ID1" "[.messages[] | select(.id == \$id)] | length" "$MSGFILE")" = 1 ] && [ "$(jq -r --arg id "$ID1" "[.messages[] | select(.id == \$id)][0].authz.status // \"none\"" "$MSGFILE")" = none ]'
chk "the owner DM (priority) is still in the state file, NOT overflowed" '[ "$(jq -r --arg id "$ID2" "[.messages[] | select(.id == \$id)] | length" "$MSGFILE")" = 1 ] && [ "$(jq -r --arg id "$ID2" "[.messages[] | select(.id == \$id)][0].authz.status // \"none\"" "$MSGFILE")" = none ]'
chk "strangers were stamped overflow and evicted down to the retention cap (500); none left stamped" '[ "$(jq ".messages | length" "$MSGFILE")" = 500 ] && [ "$(jq "[.messages[] | select(.authz.status == \"overflow\")] | length" "$MSGFILE")" = 0 ]'
chk "the eviction is logged (counts only, no bodies)" 'grep -q "stamped 12 oldest non-exempt" "$TMP/err.txt" && grep -q "evicted" "$TMP/err.txt" && ! grep -q "peer request" "$TMP/err.txt"'
mk_project six_b
cp "$TMP/five/project/stub-helper.mjs" "$P/stub-helper.mjs"; export TEAM_SPHERE_HELPER="$P/stub-helper.mjs"
peer_registry
printf '#!/bin/bash\nexit 0\n' > "$HK/classify-inbound.sh"
jq -n --arg peer "$PEER" '{messages:([range(0;30)] | map({type:"dm",from:$peer,body:"p",timestamp:"2026-01-01T00:00:00Z",priority:false,read:false,id:((. + 1) | tostring | ("9" * (64 - length)) + .)})),complete:true}' > "$STUB_POLL"
CLASSIFY_MAX_UNCLASSIFIED=10 run_check; rc=$?
chk "30 authorized-peer messages with cap 10: none overflowed (cap not enforced for exempt ones)" '[ "$rc" = 0 ] && [ "$(jq ".messages | length" "$MSGFILE")" = 30 ] && [ "$(jq "[.messages[] | select(.authz != null)] | length" "$MSGFILE")" = 0 ]'

# ───────────── 5c. daemon path: exempt + ledger visibility + re-evaluation ─────────────
echo; echo "── 5c. daemon path: authorized-peer message is exempt; overflow is ledger-visible; a re-delivery is re-evaluated ──"
mk_project seven
export TEAM_SPHERE_HELPER="$REPO/lib/sphere-helper.mjs"   # resolves lib/a2a-inbox.mjs (the durable ledger)
peer_registry
inbox() { node "$REPO/lib/a2a-inbox.mjs" "$@" --project "$P"; }
PID1="$(hex 501)"
for i in 502 503 504 505 506; do jq -nc --arg id "$(hex $i)" --arg pk "$STRANGER" '{id:$id,pubkey:$pk,content:"s",type:"dm"}' | inbox put >/dev/null; done
jq -nc --arg id "$PID1" --arg pk "$PEER" '{id:$id,pubkey:$pk,content:"please help",type:"dm"}' | inbox put >/dev/null
{ jq -nc --arg peer "$PEER" --arg pid "$PID1" '{type:"dm",from:$peer,from_name:"",body:"please help",timestamp:"2026-01-01T00:00:00Z",priority:false,read:false,id:$pid}'
  for i in 502 503 504 505 506; do jq -nc --arg s "$STRANGER" --arg id "$(hex $i)" '{type:"dm",from:$s,from_name:"",body:"s",timestamp:"2026-01-01T00:00:01Z",priority:false,read:false,id:$id}'; done; } \
  | jq -sc '{unread:true,unread_count:6,priority_count:0,messages:.}' > "$MSGFILE"
jq -nc --arg id "$(hex 600)" --arg pk "$STRANGER" '{id:$id,pubkey:$pk,content:"newest",type:"dm"}' > "$TMP/in600.json"
inbox put < "$TMP/in600.json" >/dev/null
CLASSIFY_MAX_UNCLASSIFIED=5 CLASSIFY_BUDGET_S=60 bash "$HK/on-dm.sh" < "$TMP/in600.json" 2>"$TMP/err.txt"; rc=$?
chk "hook exit 0" '[ "$rc" = 0 ]'
chk "the authorized peer message was NOT stamped overflow (classified for real: authorized)" '[ "$(jq -r --arg id "$PID1" "[.messages[] | select(.id == \$id)][0].authz.status" "$MSGFILE")" = authorized ]'
chk "a work item exists for the peer message" '[ -f "$SD/agent-workitems/$PID1.json" ]'
OVFID="$(jq -r '[.messages[] | select(.authz.status == "overflow")][0].id // ""' "$MSGFILE")"
chk "strangers WERE overflowed (non-exempt victims exist)" '[ -n "$OVFID" ]'
chk "an overflowed stranger is ledger-visible: state review, reason state_backlog_overflow" '[ "$(inbox state "$OVFID")" = review ] && inbox get "$OVFID" | jq -e "(.verdict.reason // .reason) == \"state_backlog_overflow\"" >/dev/null'
chk "overflow stamps are marked ledgered (no re-staging next run)" '[ "$(jq "[.messages[] | select(.authz.status == \"overflow\" and .authz.ledgered != true)] | length" "$MSGFILE")" = 0 ]'
# an operator re-arms an overflowed record (rewind to received) while the backlog is STILL over the cap: the next intake run must put it back into review
chk "(setup) the overflowed record is in review before the re-arm" '[ "$(inbox state "$OVFID")" = review ]'
inbox rewind "$OVFID" received >/dev/null 2>&1
chk "(setup) the re-armed record left review" '[ "$(inbox state "$OVFID")" = received ]'
jq -nc --arg id "$OVFID" --arg pk "$STRANGER" '{id:$id,pubkey:$pk,content:"s",type:"dm"}' > "$TMP/rearm-still-over.json"
# keep the backlog genuinely over the cap (3 unclassified strangers vs cap 1) so the stamp is NOT lifted by the re-delivery
jq --arg s "$STRANGER" '.messages += [range(0;3) as $i | {type:"dm",from:$s,from_name:"",body:"q",timestamp:"2026-01-01T00:00:02Z",priority:false,read:false,id:("0000000000000000000000000000000000000000000000000000000000000a0" + ($i|tostring))}]' "$MSGFILE" > "$MSGFILE.n" && mv "$MSGFILE.n" "$MSGFILE"
CLASSIFY_LEDGER_VERIFY_S=0 CLASSIFY_MAX_UNCLASSIFIED=1 CLASSIFY_BUDGET_S=60 bash "$HK/on-dm.sh" < "$TMP/rearm-still-over.json" 2>"$TMP/err.txt"; rc=$?
chk "re-arm while still over the cap: hook exit 0" '[ "$rc" = 0 ]'
chk "re-arm while still over the cap: the ledger record is back in review (state_backlog_overflow), visible to the doctor" '[ "$(inbox state "$OVFID")" = review ] && inbox get "$OVFID" | jq -e "(.verdict.reason // .reason) == \"state_backlog_overflow\"" >/dev/null'
chk "re-arm while still over the cap: the message stays overflow-stamped and ledgered (idempotent, not duplicated)" '[ "$(jq -r --arg id "$OVFID" "[.messages[] | select(.id == \$id)] | length" "$MSGFILE")" = 1 ] && [ "$(jq -r --arg id "$OVFID" "[.messages[] | select(.id == \$id)][0].authz.status" "$MSGFILE")" = overflow ]'
# re-delivery of an overflowed id with the backlog now below the cap: re-evaluated, not "duplicate, done"
jq -nc --arg id "$OVFID" --arg pk "$STRANGER" '{id:$id,pubkey:$pk,content:"s",type:"dm"}' > "$TMP/redeliver.json"
CLASSIFY_MAX_UNCLASSIFIED=500 bash "$HK/on-dm.sh" < "$TMP/redeliver.json" 2>"$TMP/err.txt"; rc=$?
chk "re-delivery of an overflowed id: exit 0" '[ "$rc" = 0 ]'
chk "re-delivery: classified for real (pending), not left overflow, not duplicated" '[ "$(jq -r --arg id "$OVFID" "[.messages[] | select(.id == \$id)][0].authz.status" "$MSGFILE")" = pending ] && [ "$(jq -r --arg id "$OVFID" "[.messages[] | select(.id == \$id)] | length" "$MSGFILE")" = 1 ]'
chk "re-delivery: the ledger record left the overflow review (now sender_not_authorized)" 'inbox get "$OVFID" | jq -e "(.verdict.reason // .reason) == \"sender_not_authorized\"" >/dev/null'
# a re-arm that keeps failing (the rewind itself fails) is bounded: 5 attempts, then the message is stamped rearmFailed and no longer retried
mk_project seven_c
FAKELIB="$TMP/fakelib"; mkdir -p "$FAKELIB"; : > "$FAKELIB/sphere-helper.mjs"
cat > "$FAKELIB/a2a-inbox.mjs" <<EOF2
import { spawnSync } from 'node:child_process';
if (process.argv[2] === 'rewind') { console.error('simulated: record pruned / rewind failed'); process.exit(1); }
const r = spawnSync(process.execPath, ['$REPO/lib/a2a-inbox.mjs', ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(r.status ?? 1);
EOF2
export TEAM_SPHERE_HELPER="$FAKELIB/sphere-helper.mjs"
RID="$(hex 950)"
jq -nc --arg id "$RID" --arg pk "$STRANGER" '{id:$id,pubkey:$pk,content:"s",type:"dm"}' > "$TMP/rf.json"
inbox put < "$TMP/rf.json" >/dev/null
inbox stage "$RID" review --verdict '{"reason":"state_backlog_overflow"}' >/dev/null
jq -nc --arg s "$STRANGER" --arg id "$RID" '{type:"dm",from:$s,from_name:"",body:"s",timestamp:"2026-01-01T00:00:01Z",priority:false,read:false,id:$id,authz:{role:"agent",status:"overflow",classified:true,ledgered:true}}' \
  | jq -sc '{unread:true,unread_count:1,priority_count:0,messages:.}' > "$MSGFILE"
CLASSIFY_MAX_UNCLASSIFIED=500 bash "$HK/on-dm.sh" < "$TMP/rf.json" 2>"$TMP/err.txt"; rc=$?
chk "failing re-arm, attempt 1: not stamped (left unclassified for retry), hook reports failure" '[ "$(jq -r --arg id "$RID" "[.messages[] | select(.id == \$id)][0].authz // \"null\" | tostring" "$MSGFILE")" = null ]'
for k in 2 3 4; do bash "$HK/classify-inbound.sh" >/dev/null 2>&1; done
chk "failing re-arm, attempt 4: still unclassified (retried)" '[ "$(jq -r --arg id "$RID" "[.messages[] | select(.id == \$id)][0].authz // \"null\" | tostring" "$MSGFILE")" = null ]'
bash "$HK/classify-inbound.sh" >/dev/null 2>"$TMP/err5.txt"
chk "failing re-arm, attempt 5: gives up (stamped authz.rearmFailed:true) and logs one line" '[ "$(jq -r --arg id "$RID" "[.messages[] | select(.id == \$id)][0].authz.rearmFailed" "$MSGFILE")" = true ] && [ "$(grep -c "giving up" "$TMP/err5.txt")" = 1 ]'
bash "$HK/classify-inbound.sh" >/dev/null 2>"$TMP/err6.txt"; rc=$?
chk "after giving up it is never retried (run 6 is quiet and exits 0)" '[ "$rc" = 0 ] && ! grep -q "re-arm" "$TMP/err6.txt"'
export TEAM_SPHERE_HELPER="$REPO/lib/sphere-helper.mjs"
# an overflowed AUTHORIZED peer message (state written by an older version) is re-evaluated even while the backlog is above the cap
mk_project seven_b
export TEAM_SPHERE_HELPER="$REPO/lib/sphere-helper.mjs"
peer_registry
PIDX="$(hex 700)"
{ jq -nc --arg peer "$PEER" --arg pid "$PIDX" '{type:"dm",from:$peer,from_name:"",body:"old overflowed",timestamp:"2026-01-01T00:00:00Z",priority:false,read:false,id:$pid,authz:{role:"agent",status:"overflow",classified:true,reason:"state-file backlog cap"}}'
  for i in 1 2 3 4 5 6 7 8; do jq -nc --arg s "$STRANGER" --arg id "$(hex $((800+i)))" '{type:"dm",from:$s,from_name:"",body:"s",timestamp:"2026-01-01T00:00:01Z",priority:false,read:false,id:$id}'; done; } \
  | jq -sc '{unread:true,unread_count:9,priority_count:0,messages:.}' > "$MSGFILE"
jq -nc --arg id "$PIDX" --arg pk "$PEER" '{id:$id,pubkey:$pk,content:"old overflowed",type:"dm"}' > "$TMP/redeliver2.json"
CLASSIFY_MAX_UNCLASSIFIED=3 bash "$HK/on-dm.sh" < "$TMP/redeliver2.json" 2>"$TMP/err.txt"; rc=$?
chk "authorized peer re-delivery above the cap: exit 0, re-evaluated -> authorized + work item" '[ "$rc" = 0 ] && [ "$(jq -r --arg id "$PIDX" "[.messages[] | select(.id == \$id)][0].authz.status" "$MSGFILE")" = authorized ] && [ -f "$SD/agent-workitems/$PIDX.json" ]'

# ───────────── 5d. B2: oversized bodies never become argv values in the classifier ─────────────
echo; echo "── 5d. 150 KB group bodies from an authorized peer and from a stranger ──"
mk_project eight
unset TEAM_SPHERE_HELPER
peer_registry
head -c 150000 /dev/zero | tr '\0' 'q' > "$TMP/b150.txt"
for who in peer stranger; do
  if [ "$who" = peer ]; then pk="$PEER"; id="$(hex 901)"; want=authorized; else pk="$STRANGER"; id="$(hex 902)"; want=pending; fi
  jq -Rs --arg id "$id" --arg pk "$pk" '{id:$id, pubkey:$pk, content:., created_at:1767225600, tags:[["h","grp1"]]}' "$TMP/b150.txt" > "$TMP/in150.json"
  bash "$HK/on-group-message.sh" < "$TMP/in150.json" 2>"$TMP/err.txt"; rc=$?
  chk "$who: 150 KB group body: hook exit 0 (was 'durable write failed' / classify_failed)" '[ "$rc" = 0 ]'
  chk "$who: classified for real ($want, not classify_failed)" '[ "$(jq -r --arg id "$id" "[.messages[] | select(.id == \$id)][0].authz.status" "$MSGFILE")" = "$want" ]'
done
chk "authorized peer: the work item holds the whole 150000-char body" '[ "$(jq ".body | length" "$SD/agent-workitems/$(hex 901).json")" = 150000 ]'
chk "stranger: the pending intro is capped (<= 2000 characters, not empty)" 'L="$(bash "$HK/agent-registry.sh" get "$STRANGER" | jq ".intro | length")"; [ "$L" -le 2000 ] && [ "$L" -gt 0 ]'

# ───────────── 6. fake-helper writes no stray ./undefined ─────────────
echo; echo "── 6. test/lib/fake-helper.mjs without FAKE_HELPER_COUNT ──"
mkdir -p "$TMP/cwd"
( cd "$TMP/cwd" && echo '{"kind":"x"}' | env -u FAKE_HELPER_COUNT FAKE_HELPER_LOG="$TMP/fh.log" node "$REPO/test/lib/fake-helper.mjs" send-dm abc >/dev/null )
chk "no ./undefined file created" '[ ! -e "$TMP/cwd/undefined" ] && [ -z "$(ls -A "$TMP/cwd")" ]'
( cd "$TMP/cwd" && echo '{"kind":"x"}' | FAKE_HELPER_COUNT="$TMP/cnt" FAKE_HELPER_LOG="$TMP/fh.log" node "$REPO/test/lib/fake-helper.mjs" send-dm abc >/dev/null )
chk "counter still works when the variable is set" '[ "$(cat "$TMP/cnt")" = 1 ]'

# ───────────── 7. pending cap full: new senders held out, ledger review, not a failure ─────────────
echo; echo "── 7. pending cap: a flood of throwaway keys cannot evict a real request; held-out messages are review/pending_cap_full ──"
mk_project cap
export TEAM_SPHERE_HELPER="$REPO/lib/sphere-helper.mjs"
inbox() { node "$REPO/lib/a2a-inbox.mjs" "$@" --project "$P"; }
export AR_MAX_PENDING=3
send7() { jq -nc --arg id "$1" --arg pk "$2" --arg b "$3" '{id:$id,pubkey:$pk,content:$b,type:"dm"}' > "$TMP/in7.json"; inbox put < "$TMP/in7.json" >/dev/null; bash "$HK/on-dm.sh" < "$TMP/in7.json" 2>>"$TMP/err7.txt"; }
GENU="$(printf 'e%.0s' $(seq 1 64))"
send7 "$(hex 7000)" "$GENU" "Hi, I am alice from the sphere team, please authorize me"; RC0=$?
RCSUM=0; for i in 1 2 3 4 5 6; do send7 "$(hex $((7000+i)))" "$(hex $((800+i)))" "spam $i"; r=$?; [ "$r" = 0 ] || RCSUM=1; done
PENDN="$(bash "$HK/agent-registry.sh" list pending | jq length)"
chk "the genuine pending request survives (still in the registry and on the Stop-gate surface)" '[ "$RC0" = 0 ] && bash "$HK/agent-registry.sh" list pending | jq -e --arg k "$GENU" "any(.[]; .pubkey == \$k)" >/dev/null && [ "$PENDN" = 3 ]'
chk "every hook run exited 0 (the cap is not a failure)" '[ "$RCSUM" = 0 ]'
HELD="$(jq -r '[.messages[] | select(.authz.status == "pending_cap")] | length' "$MSGFILE")"
chk "held-out messages (spam 3..6) are stamped pending_cap and classified (no retry loop)" '[ "$HELD" = 4 ] && [ "$(jq "[.messages[] | select(.authz == null)] | length" "$MSGFILE")" = 0 ]'
chk "a held-out message is ledger state review, reason pending_cap_full" '[ "$(inbox state "$(hex 7006)")" = review ] && inbox get "$(hex 7006)" | jq -e "(.verdict.reason // .reason) == \"pending_cap_full\"" >/dev/null'
chk "no registry entry was created for a held-out sender" '[ "$(bash "$HK/agent-registry.sh" status "$(hex 806)")" = unknown ]'
send7 "$(hex 7010)" "$(hex 810)" "spam body xyzzy" ; jq -nc --arg s "$(hex 811)" --arg id "$(hex 7011)" '{type:"dm",from:$s,from_name:"",body:"spam body xyzzy",timestamp:"2026-01-01T00:00:00Z",priority:false,read:false,id:$id}' > "$TMP/m7.json"
jq -c '.messages += [input]' "$MSGFILE" "$TMP/m7.json" > "$TMP/mf7.json" && cp "$TMP/mf7.json" "$MSGFILE"
bash "$HK/classify-inbound.sh" >/dev/null 2>"$TMP/cls7.txt"; RCC=$?
chk "classifier: exit 0, one counts-only log line, no message body" '[ "$RCC" = 0 ] && [ "$(grep -c "pending cap full" "$TMP/cls7.txt")" = 1 ] && ! grep -q xyzzy "$TMP/cls7.txt"'

# ───────────── 8. a held-out contact is actionable: doctor shows key + commands; authorize re-evaluates it ─────────────
echo; echo "── 8. pending cap: doctor lists the held sender (full key, no body) and authorize re-queues its held messages ──"
HK_PK="$(hex 806)"
DOC="$(node "$REPO/lib/a2a-doctor.mjs" --project "$P" --json 2>/dev/null)"
chk "doctor reports pending_cap_held with the full 64-hex sender key" 'printf "%s" "$DOC" | jq -e --arg k "$HK_PK" "[.degraded[] | select(.code == \"pending_cap_held\")][0].detail.top | any(.[]; .pubkey == \$k and .count == 1)" >/dev/null'
chk "doctor fix text names the authorize + requeue-held commands; no message body leaks" 'printf "%s" "$DOC" | jq -e "[.degraded[] | select(.code == \"pending_cap_held\")][0].fix | (contains(\"authorize <pubkey>\") and contains(\"requeue-held\"))" >/dev/null && ! printf "%s" "$DOC" | grep -q "spam 6"'
chk "registry held lists the sender with a count and no body" 'bash "$HK/agent-registry.sh" held | jq -e --arg k "$HK_PK" "any(.[]; .pubkey == \$k and .count == 1 and (has(\"body\") | not))" >/dev/null'
chk "before authorize the held record is still review" '[ "$(inbox state "$(hex 7006)")" = review ]'
bash "$HK/agent-registry.sh" authorize "$HK_PK" chat --owner >/dev/null 2>"$TMP/auth8.err"
chk "authorize by key re-queued the held record (received) and said so" '[ "$(inbox state "$(hex 7006)")" = received ] && grep -q "re-queued 1 held" "$TMP/auth8.err"'
chk "after authorize the sender is no longer listed as held" '[ "$(bash "$HK/agent-registry.sh" held | jq length)" -lt "$(printf "%s" "$DOC" | jq "[.degraded[] | select(.code == \"pending_cap_held\")][0].detail.senders")" ]'
chk "requeue-held refuses a non-hex argument" '! bash "$HK/agent-registry.sh" requeue-held nothex >/dev/null 2>&1'
unset AR_MAX_PENDING

# ───────────── 9. terminal run (no CLAUDE_PROJECT_DIR): held/authorize derive project + config + inbox from the registry location ─────────────
echo; echo "── 9. pending cap: doctor's printed command works from a bare terminal (CLAUDE_PROJECT_DIR unset, cwd elsewhere) ──"
CFG9="$P/.claude/agent/config.json"
if [ -f "$CFG9" ]; then jq --arg h "$REPO/lib/sphere-helper.mjs" '.transport.helper_path = $h' "$CFG9" > "$CFG9.n" && mv "$CFG9.n" "$CFG9"
else jq -n --arg h "$REPO/lib/sphere-helper.mjs" '{transport:{helper_path:$h}}' > "$CFG9"; fi
H9="$(hex 805)"
term9() { ( cd "$TMP" && env -u CLAUDE_PROJECT_DIR -u AGENT_REGISTRY_FILE -u TEAM_SPHERE_HELPER -u A2A_INBOX_CLI bash "$HK/agent-registry.sh" "$@" ); }
chk "9: before: the record of sender 805 is held (review)" '[ "$(inbox state "$(hex 7005)")" = review ]'
chk "9: terminal 'held' lists the sender (not [])" 'term9 held | jq -e --arg k "$H9" "any(.[]; .pubkey == \$k)" >/dev/null'
term9 authorize "$H9" chat --owner >/dev/null 2>"$TMP/auth9.err"
chk "9: terminal authorize re-queued the held record (received) and said so" '[ "$(inbox state "$(hex 7005)")" = received ] && grep -q "re-queued 1 held" "$TMP/auth9.err"'
chk "9: doctor fix text carries a CLAUDE_PROJECT_DIR prefix / --project so it works from any shell" 'printf "%s" "$DOC" | jq -e "[.degraded[] | select(.code == \"pending_cap_held\")][0].fix | contains(\"CLAUDE_PROJECT_DIR=\")" >/dev/null'

# ───────────── 10. symlinked .claude/agent + no CLAUDE_PROJECT_DIR: root must stay the LOGICAL project (not the link target's parent) ─────────────
echo; echo "── 10. held/requeue-held with a symlinked .claude/agent dir (CLAUDE_PROJECT_DIR unset) ──"
mk_project sym
mkdir -p "$TMP/sym/target"; mv "$P/.claude/agent" "$TMP/sym/target/agent"; ln -s "$TMP/sym/target/agent" "$P/.claude/agent"
export TEAM_SPHERE_HELPER="$REPO/lib/sphere-helper.mjs"
jq --arg h "$REPO/lib/sphere-helper.mjs" '.transport.helper_path = $h' "$P/.claude/agent/config.json" > "$P/.claude/agent/config.json.n" && mv "$P/.claude/agent/config.json.n" "$P/.claude/agent/config.json"
inbox() { node "$REPO/lib/a2a-inbox.mjs" "$@" --project "$P"; }
export AR_MAX_PENDING=1
send10() { jq -nc --arg id "$1" --arg pk "$2" --arg b "$3" '{id:$id,pubkey:$pk,content:$b,type:"dm"}' > "$TMP/in10.json"; inbox put < "$TMP/in10.json" >/dev/null; bash "$HK/on-dm.sh" < "$TMP/in10.json" 2>>"$TMP/err10.txt"; }
send10 "$(hex 9000)" "$(hex 901)" "first"; send10 "$(hex 9001)" "$(hex 902)" "second"
H10="$(hex 902)"
term10() { ( cd "$TMP" && env -u CLAUDE_PROJECT_DIR -u AGENT_REGISTRY_FILE -u TEAM_SPHERE_HELPER -u A2A_INBOX_CLI AGENT_REGISTRY_FILE="$P/.claude/agent/agent-registry.json" bash "$HK/agent-registry.sh" "$@" ); }
chk "10: before: the second sender's record is held (review)" '[ "$(inbox state "$(hex 9001)")" = review ]'
chk "10: terminal 'held' lists the sender through the symlinked agent dir" 'term10 held | jq -e --arg k "$H10" "any(.[]; .pubkey == \$k)" >/dev/null'
term10 authorize "$H10" chat --owner >/dev/null 2>"$TMP/auth10.err"
chk "10: authorize re-queued the held record (received)" '[ "$(inbox state "$(hex 9001)")" = received ] && grep -q "re-queued 1 held" "$TMP/auth10.err"'
unset AR_MAX_PENDING

# ───────────── 11. registry-ok ─────────────
echo; echo "── 11. registry-ok: absent = ok; corrupt/unreadable/node-missing = exit 5 ──"
mk_project rok
RO() { bash "$HK/agent-registry.sh" registry-ok; }
OUT="$(RO)"; RC=$?
chk "11: absent registry -> exit 0, ok" '[ "$RC" = 0 ] && [ "$OUT" = ok ]'
bash "$HK/agent-registry.sh" ensure >/dev/null; OUT="$(RO)"; RC=$?
chk "11: fresh valid registry -> exit 0, ok" '[ "$RC" = 0 ] && [ "$OUT" = ok ]'
printf '{"version":1,"agents":{"ab' > "$AGENT_REGISTRY_FILE"; OUT="$(RO)"; RC=$?
chk "11: truncated JSON -> exit 5 with a reason" '[ "$RC" = 5 ] && grep -q registry-unavailable <<< "$OUT"'
printf '[1,2]' > "$AGENT_REGISTRY_FILE"; OUT="$(RO)"; RC=$?
chk "11: wrong shape -> exit 5" '[ "$RC" = 5 ]'
rm -f "$AGENT_REGISTRY_FILE"; mkdir "$AGENT_REGISTRY_FILE"; OUT="$(RO)"; RC=$?
chk "11: registry path is a directory (unreadable) -> exit 5" '[ "$RC" = 5 ]'
rmdir "$AGENT_REGISTRY_FILE"; bash "$HK/agent-registry.sh" ensure >/dev/null
JQB="$(command -v jq)"; NB="$TMP/rok/nonode"; mkdir -p "$NB"; ln -s "$JQB" "$NB/jq"; ln -s "$(command -v bash)" "$NB/bash"; for t in dirname basename date cat rm mkdir chmod ln mv; do ln -s "$(command -v $t)" "$NB/$t" 2>/dev/null; done
OUT="$(PATH="$NB" "$NB/bash" "$HK/agent-registry.sh" registry-ok)"; RC=$?
chk "11: node missing -> exit 5" '[ "$RC" = 5 ] && grep -q "node missing" <<< "$OUT"'
unset TEAM_SPHERE_HELPER

# ───────────── 12. fallback poll accounting: the floor advances only AFTER the cycle is persisted ─────────────
echo; echo "── 12. agent-comms-check.sh + accounting module: floor/status only after merge + classify ──"
mk_project acct
cp -r "$REPO/lib/." "$P/"                                       # the accounting module sits next to the helper (as deployed)
cat > "$P/stub-helper.mjs" <<'JS'
import { readFileSync } from 'node:fs';
if (process.argv[2] === 'check-messages') process.stdout.write(readFileSync(process.env.STUB_POLL, 'utf-8'));
JS
export TEAM_SPHERE_HELPER="$P/stub-helper.mjs" STUB_POLL="$TMP/poll12.json"
printf '#!/bin/bash\nexit 0\n' > "$HK/classify-inbound.sh"
statusj() { node "$P/a2a-intake-account.mjs" status --json --project "$P" 2>/dev/null; }
run12() { rm -f "$SD/agent-comms-last-poll"; echo '{}' | bash "$HK/agent-comms-check.sh" 2>"$TMP/err12.txt"; }
M1="$(printf '1%.0s' $(seq 1 64))"; M2="$(printf '2%.0s' $(seq 1 64))"; M3="$(printf '3%.0s' $(seq 1 64))"
FLOOR0=$(( $(now_s) - 3600 )); echo "$FLOOR0" > "$SD/agent-comms-last-ok"
jq -n --arg from "$STRANGER" --arg i "$M1" '{messages:[{type:"dm",from:$from,body:"a",timestamp:"2026-01-01T00:00:00Z",priority:false,read:false,id:$i}], complete:true}' > "$STUB_POLL"
run12; rc=$?
chk "clean poll: exit 0, floor advanced, status ok with valid=1" '[ "$rc" = 0 ] && [ "$(cat "$SD/agent-comms-last-ok")" -gt "$FLOOR0" ] && [ "$(statusj | jq -r ".state + \":\" + (.last.valid|tostring)")" = "ok:1" ]'
echo "$FLOOR0" > "$SD/agent-comms-last-ok"; run12
chk "the same message again: duplicate=1 valid=0" '[ "$(statusj | jq -r "(.last.valid|tostring) + \":\" + (.last.duplicate|tostring)")" = "0:1" ]'
# merge failure (state file is not valid JSON): non-zero, floor NOT advanced, status unavailable, lastSuccess kept
LS="$(statusj | jq -r .lastSuccess)"; echo "$FLOOR0" > "$SD/agent-comms-last-ok"; cp "$MSGFILE" "$TMP/msg.bak"; echo '{garbage' > "$MSGFILE"
jq -n --arg from "$STRANGER" --arg i "$M2" '{messages:[{type:"dm",from:$from,body:"b",timestamp:"2026-01-01T00:00:00Z",priority:false,read:false,id:$i}], complete:true}' > "$STUB_POLL"
run12; rc=$?
chk "merge failure: non-zero, floor not advanced, status unavailable, lastSuccess kept" '[ "$rc" != 0 ] && [ "$(cat "$SD/agent-comms-last-ok")" = "$FLOOR0" ] && [ "$(statusj | jq -r .state)" = unavailable ] && [ "$(statusj | jq -r .lastSuccess)" = "$LS" ]'
cp "$TMP/msg.bak" "$MSGFILE"
# partial poll: messages merged, floor held, status partial
echo "$FLOOR0" > "$SD/agent-comms-last-ok"
jq -n --arg from "$STRANGER" --arg i "$M2" '{messages:[{type:"dm",from:$from,body:"b",timestamp:"2026-01-01T00:00:00Z",priority:false,read:false,id:$i}], complete:false}' > "$STUB_POLL"
run12
chk "partial poll: message merged, floor held, status partial" '[ "$(cat "$SD/agent-comms-last-ok")" = "$FLOOR0" ] && [ "$(jq "[.messages[]|select(.id==\"$M2\")]|length" "$MSGFILE")" = 1 ] && [ "$(statusj | jq -r .state)" = partial ]'
# a message whose signed thread.ts is malformed never reaches the state file (quarantined)
BADBODY='{"a2a":1,"kind":"a2a.message","id":"x","text":"t","thread":{"ts":"1798032457660","zzz":1}}'
jq -n --arg from "$STRANGER" --arg b "$BADBODY" --arg i "$M3" '{messages:[{type:"dm",from:$from,body:$b,timestamp:"2026-01-01T00:00:00Z",priority:false,read:false,id:$i}], complete:true}' > "$STUB_POLL"
run12
chk "malformed signed time: not merged, quarantined, status partial" '[ "$(jq "[.messages[]|select(.id==\"$M3\")]|length" "$MSGFILE")" = 0 ] && [ "$(statusj | jq -r .state)" = partial ] && [ "$(node "$P/a2a-intake-account.mjs" rejected --project "$P" | wc -l | tr -d " ")" -ge 1 ]'
unset TEAM_SPHERE_HELPER STUB_POLL

echo
if [ "$FAIL" = 0 ]; then echo "ALL PASS"; else echo "FAILURES"; fi
exit "$FAIL"
