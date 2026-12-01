#!/bin/bash
# coord-races.test.sh — hermetic regression tests for the team-coord.sh / remote-coord.sh
# concurrency findings (Astra #3 lock-timeout fail-closed, #4 init under lock, #17 create-once
# queues, #18 dedup+apply atomicity, #19 epoch fencing, #20 portable lease-expiry parsing).
# No network, no relay, no model. Run: bash test/coord-races.test.sh
# COORD_RACES_HOOKS=<dir> runs the same checks against another hooks tree (e.g. the pre-fix one).
set -uo pipefail

FAIL=0
pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=1; }
chk()  { if eval "$2"; then pass "$1"; else fail "$1 — [$2]"; fi; }

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_HOOKS="${COORD_RACES_HOOKS:-$REPO/claude_conf/hooks}"

TMP="$(mktemp -d "${TMPDIR:-/tmp}/coord-races.XXXXXX")"
BGPIDS=""
cleanup() { local p; for p in $BGPIDS; do kill "$p" 2>/dev/null || true; done; rm -rf "$TMP"; [ -n "${STATE_DIR:-}" ] && rm -rf "$STATE_DIR"; }
trap cleanup EXIT
HOOKS="$TMP/hooks"; cp -r "$SRC_HOOKS" "$HOOKS"
PROJ="$TMP/proj"; mkdir -p "$PROJ/.claude/agent"
ME="npub1coordAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
printf '{"npub":"%s","agent_nametag":"coord-test"}' "$ME" > "$PROJ/.claude/agent/identity.json"
printf '{"agent_nametag":"coord-test"}' > "$PROJ/.claude/agent/config.json"
export CLAUDE_PROJECT_DIR="$PROJ" AGENT_REGISTRY_FILE="$PROJ/.claude/agent/agent-registry.json"
export TEAM_ROOT="$TMP/teamstore" TEAM_SELF_NPUB="$ME" TEAM_SELF_NAME="coord-test" TEAM_DRY_RUN=1
mkdir -p "$TEAM_ROOT"
STATE_DIR="$(. "$HOOKS/state-dir.sh" 2>/dev/null && printf '%s' "$STATE_DIR")"
rm -rf "$STATE_DIR"; mkdir -p "$STATE_DIR"
export COORD_ROOT="$TMP/coord"
TC="$HOOKS/team-coord.sh"; RC="$HOOKS/remote-coord.sh"
tc() { bash "$TC" "$@"; }
rc() { bash "$RC" "$@"; }
# call a library function directly (CLI wrappers swallow some exit statuses)
tcf() { bash -c '. "$1" >/dev/null 2>&1; shift; "$@"' _ "$TC" "$@"; }
rcf() { bash -c '. "$1" >/dev/null 2>&1; shift; "$@"' _ "$RC" "$@"; }
tdir() { printf '%s/%s' "$TEAM_ROOT" "$1"; }
waitpids() { local p; for p in "$@"; do wait "$p" 2>/dev/null || true; done; }

# Hold <lockfile> (the _pflock lock used by the library) for <secs> in the background.
hold_lock() {  # <lockfile> <secs>
  ( . "$HOOKS/pflock.sh"; _pflock "$1" 10 2>/dev/null || exit 9; sleep "$2" ) 9>"$1" &
  BGPIDS="$BGPIDS $!"; HELD_PID=$!
  sleep 0.5
}
release_lock() { kill "$HELD_PID" 2>/dev/null || true; wait "$HELD_PID" 2>/dev/null || true; }

echo "── #3 lock timeout fails closed (no unlocked read-modify-write) ──"
tc create t3 "lock goal" >/dev/null
echo '{"ids":["pre"]}' > "$(tdir t3)/seen.json"
hold_lock "$(tdir t3)/seen.json.lock" 6
TC_LOCK_TIMEOUT=1 tc seen-mark t3 evX >/dev/null 2>&1; rcw=$?
chk "_tc_write returns non-zero on lock timeout" '[ "$rcw" -ne 0 ]'
chk "...and did not touch the file" '[ "$(jq -c .ids "$(tdir t3)/seen.json")" = "[\"pre\"]" ]'
release_lock
hold_lock "$(tdir t3)/lamport.lock" 8
before="$(cat "$(tdir t3)/lamport")"
TC_LOCK_TIMEOUT=1 tcf team_lamport_next t3 >/dev/null 2>&1; rcl=$?
chk "lamport-next fails (no unlocked bump) on lock timeout" '[ "$rcl" -ne 0 ] && [ "$(cat "$(tdir t3)/lamport")" = "$before" ]'
release_lock
# remote-coord: same fail-closed contract
mkdir -p "$COORD_ROOT"; echo '{"ids":["pre"]}' > "$COORD_ROOT/seen.json"
hold_lock "$COORD_ROOT/seen.json.lock" 6
rcf rc_seen_mark evR >/dev/null 2>&1; rcr=$?
chk "rc_seen_mark fails closed on lock timeout" '[ "$rcr" -ne 0 ] && [ "$(jq -c .ids "$COORD_ROOT/seen.json")" = "[\"pre\"]" ]'
release_lock

echo "── #4 initialization under the lock (no erased concurrent first write) ──"
for round in 1 2 3; do
  tc create t4r$round "init" >/dev/null; rm -f "$(tdir t4r$round)/seen.json" "$(tdir t4r$round)/tasks.json"
  pids=""
  for i in 1 2 3 4 5 6 7 8; do tc seen-mark t4r$round "ev$i" >/dev/null 2>&1 & pids="$pids $!"; done
  for i in 1 2 3 4 5 6; do tc task-add --team t4r$round --subject "s$i" >/dev/null 2>&1 & pids="$pids $!"; done
  waitpids $pids
  n="$(jq '.ids|length' "$(tdir t4r$round)/seen.json" 2>/dev/null || echo 0)"; m="$(jq 'length' "$(tdir t4r$round)/tasks.json" 2>/dev/null || echo 0)"
  chk "round $round: 8 concurrent seen-marks all kept ($n) and 6 task-adds all kept ($m) from a missing file" '[ "$n" = 8 ] && [ "$m" = 6 ]'
done
rm -f "$COORD_ROOT/seen.json"; pids=""
for i in 1 2 3 4 5 6 7 8; do rcf rc_seen_mark "e$i" >/dev/null 2>&1 & pids="$pids $!"; done; waitpids $pids
chk "remote seen.json: 8 concurrent first marks all kept" '[ "$(jq ".ids|length" "$COORD_ROOT/seen.json")" = 8 ]'
# re-create / re-join must not wipe committed state
tc create t4k "k" >/dev/null; tc task-add --team t4k --subject keepme >/dev/null; tc seen-mark t4k keepev >/dev/null
tc create t4k "k" >/dev/null 2>&1
chk "re-create does not erase tasks.json / seen.json" '[ "$(jq length "$(tdir t4k)/tasks.json")" = 1 ] && [ "$(jq ".ids|length" "$(tdir t4k)/seen.json")" = 1 ]'

echo "── #17 create-once queues cannot be reset from done back to queued ──"
export STATE_DIR   # team/remote queues live under it
ENV='{"a2a":"1","kind":"task.bid","team":"t4k","id":"q-1","lamport":1,"payload":{}}'
tc enqueue-event pkhex 2026-01-01T00:00:00Z "$ENV" npub1x nm >/dev/null
tc event-done q-1 >/dev/null
tc enqueue-event pkhex 2026-01-01T00:00:01Z "$ENV" npub1x nm >/dev/null
chk "team queue: re-enqueue keeps status done" '[ "$(jq -r .status "$STATE_DIR/agent-team-events/q-1.json")" = done ]'
pids=""; for i in 1 2 3 4 5 6; do tc enqueue-event pkhex 2026-01-01T00:00:02Z '{"a2a":"1","kind":"task.bid","team":"t4k","id":"q-2","payload":{}}' npub1x nm >/dev/null 2>&1 & pids="$pids $!"; done; waitpids $pids
chk "team queue: concurrent producers leave one complete record" '[ "$(jq -r .id "$STATE_DIR/agent-team-events/q-2.json")" = q-2 ] && ! ls "$STATE_DIR"/agent-team-events/*.tmp.* >/dev/null 2>&1'
RENV='{"a2a":"1","kind":"peer.announce","id":"r-1","payload":{}}'
rc enqueue-event pkhex 2026-01-01T00:00:00Z "$RENV" npub1x nm >/dev/null 2>&1
RQ="$(ls -d "$STATE_DIR"/agent-*events 2>/dev/null | grep -v team | head -1)"
if [ -n "$RQ" ] && [ -f "$RQ/r-1.json" ]; then
  rc event-done r-1 >/dev/null 2>&1; rc enqueue-event pkhex 2026-01-01T00:00:01Z "$RENV" npub1x nm >/dev/null 2>&1
  chk "remote queue: re-enqueue keeps status done" '[ "$(jq -r .status "$RQ/r-1.json")" = done ]'
else fail "remote queue dir not found"; fi

echo "── #18 dedup + apply is one transaction; replay never moves a closed state back ──"
tc create t18 "g" >/dev/null
TID="$(tc task-add --team t18 --subject work)"
RES="$(jq -nc --arg t "$TID" '{a2a:"1",kind:"task.result",team:"t18",epoch:1,id:"res-1",lamport:3,fromNpub:"npub1w",task:$t,payload:{summary:"x"}}')"
tc ingest "$RES" >/dev/null
tc accept-result t18 "$TID" >/dev/null
rm -f "$(tdir t18)/seen.json"   # simulate crash between apply and seen-mark: the event is replayed
tc ingest "$RES" >/dev/null
chk "replayed task.result does not move a done task back to submitted" '[ "$(tc tasks t18 | jq -r ".[0].state")" = done ]'
PRG="$(jq -nc --arg t "$TID" '{a2a:"1",kind:"task.progress",team:"t18",epoch:1,id:"pg-1",lamport:4,fromNpub:"npub1w",task:$t,payload:{pct:5}}')"
tc ingest "$PRG" >/dev/null
chk "late progress does not modify a done task" '[ "$(tc tasks t18 | jq -r ".[0].progress // \"none\"")" = none ]'
# concurrent consumers of ONE event: exactly one applies, the rest are DUP
tc create t18b "g" >/dev/null; T2="$(tc task-add --team t18b --subject w2)"
BID="$(jq -nc --arg t "$T2" '{a2a:"1",kind:"task.bid",team:"t18b",epoch:1,id:"bid-1",lamport:2,fromNpub:"npub1bidder",task:$t,payload:{score:3}}')"
OUTD="$TMP/dup"; mkdir -p "$OUTD"; pids=""
for i in 1 2 3 4 5; do tc ingest "$BID" > "$OUTD/$i" 2>&1 & pids="$pids $!"; done; waitpids $pids
applied="$(cat "$OUTD"/* | grep -c '^BID recorded' || true)"; dups="$(cat "$OUTD"/* | grep -c '^DUP' || true)"
chk "5 concurrent consumers: exactly 1 applied, 4 DUP ($applied/$dups)" '[ "$applied" = 1 ] && [ "$dups" = 4 ]'
# handler write failure => NOT marked seen, non-zero exit
tc create t18c "g" >/dev/null; T3="$(tc task-add --team t18c --subject w3)"
rm -f "$(tdir t18c)/tasks.json"; mkdir "$(tdir t18c)/tasks.json"   # make the handler's write fail
BID3="$(jq -nc --arg t "$T3" '{a2a:"1",kind:"task.bid",team:"t18c",epoch:1,id:"bid-3",lamport:2,fromNpub:"npub1bidder",task:$t,payload:{score:3}}')"
tc ingest "$BID3" >/dev/null 2>&1; rci=$?
chk "failed handler write: ingest exits non-zero" '[ "$rci" -ne 0 ]'
chk "failed handler write: event NOT marked seen" '! tc seen-check t18c bid-3 >/dev/null 2>&1'
# remote-coord: replayed work.intent must not restore awaiting-reply after an operator closed it
rm -f "$COORD_ROOT"/*.json
WI='{"a2a":"1","kind":"work.intent","id":"wi-1","fromNpub":"npub1peer","payload":{"iid":"i-peer","subject":"x","scope":["a/b"]}}'
rc ingest "$WI" >/dev/null 2>&1
( . "$RC" >/dev/null 2>&1; _rc_write "$COORD_ROOT/intents.json" '.intents |= map(.status="closed")' ) >/dev/null 2>&1
rm -f "$COORD_ROOT/seen.json"
rc ingest "$WI" >/dev/null 2>&1
chk "remote: replayed work.intent keeps the operator-closed status" '[ "$(jq -r ".intents[0].status" "$COORD_ROOT/intents.json")" = closed ]'
OUTR="$TMP/rdup"; mkdir -p "$OUTR"; pids=""
WI2='{"a2a":"1","kind":"work.intent","id":"wi-2","fromNpub":"npub1peer","payload":{"iid":"i-two","subject":"y","scope":["c"]}}'
for i in 1 2 3 4; do rc ingest "$WI2" > "$OUTR/$i" 2>&1 & pids="$pids $!"; done; waitpids $pids
chk "remote: 4 concurrent consumers -> 1 applied, 3 DUP" '[ "$(cat "$OUTR"/* | grep -c "^WORK-INTENT")" = 1 ] && [ "$(cat "$OUTR"/* | grep -c "^DUP")" = 3 ]'

echo "── #19 epoch fencing: validation and write are one critical section ──"
tc join --team t19 --goal g --coord npub1holderM --epoch 1 --ttl-hours 0 >/dev/null   # lease already expired
L() { jq -nc --arg id "$1" --argjson ep "$2" --arg h "$3" '{a2a:"1",kind:"coord.lease",team:"t19",epoch:$ep,id:$id,lamport:1,fromNpub:$h,payload:{holderNpub:$h,epoch:$ep,expiresAt:"2099-01-01T00:00:00Z"}}'; }
pids=""
tc ingest "$(L l2a 2 npub1holderB)" >/dev/null 2>&1 & pids="$pids $!"
tc ingest "$(L l2b 2 npub1holderA)" >/dev/null 2>&1 & pids="$pids $!"
tc ingest "$(L l3 3 npub1holderC)" >/dev/null 2>&1 & pids="$pids $!"
tc ingest "$(L l2c 2 npub1holderB)" >/dev/null 2>&1 & pids="$pids $!"
waitpids $pids
T="$(tc get t19)"
chk "after racing leases team.epoch == lease.epoch and coordinator == lease holder" '[ "$(jq -r .epoch <<<"$T")" = "$(jq -r .lease.epoch <<<"$T")" ] && [ "$(jq -r .coordinatorNpub <<<"$T")" = "$(jq -r .lease.holderNpub <<<"$T")" ]'
chk "epoch never lower than the highest adopted lease it accepted (>=2)" '[ "$(jq -r .epoch <<<"$T")" -ge 2 ]'
# team lock held => mutations refuse instead of writing unfenced
tc create t19b "g" >/dev/null
hold_lock "$(tdir t19b)/team.lock" 6
TC_TEAM_LOCK_TIMEOUT=1 tc beat t19b >/dev/null 2>&1; rcb=$?
chk "team_beat fails closed while the team lock is unavailable" '[ "$rcb" -ne 0 ]'
TC_TEAM_LOCK_TIMEOUT=1 tc claim-coord t19b >/dev/null 2>&1; rcc=$?
chk "team_claim_coord fails closed while the team lock is unavailable" '[ "$rcc" -ne 0 ] && [ "$(tc get t19b | jq -r .epoch)" = 1 ]'
release_lock
# heartbeat by a non-coordinator is refused; claim against a valid foreign lease is refused
tc join --team t19c --goal g --coord npub1otherCOORD --epoch 4 --ttl-hours 5 >/dev/null
tc beat t19c >/dev/null 2>&1; rcb2=$?
chk "beat by a non-holder is refused (does not overwrite the adopted lease)" '[ "$rcb2" -ne 0 ] && [ "$(tc get t19c | jq -r .lease.holderNpub)" = npub1otherCOORD ]'
tc claim-coord t19c >/dev/null 2>&1; rcc2=$?
chk "claim while another coordinator lease is valid is refused" '[ "$rcc2" -ne 0 ] && [ "$(tc get t19c | jq -r .epoch)" = 4 ]'
# concurrent claims by the same holder produce strictly distinct, increasing epochs
tc create t19d "g" >/dev/null; pids=""
for i in 1 2 3 4 5; do tc claim-coord t19d > "$TMP/claim.$i" 2>&1 & pids="$pids $!"; done; waitpids $pids
chk "5 concurrent claim-coord: final epoch == 1 + number of successful claims" '[ "$(tc get t19d | jq -r .epoch)" = "$((1 + $(cat "$TMP"/claim.* | grep -c "^{")))" ]'

echo "── #20 portable lease-expiry parsing (BSD-style date without -d) ──"
SHIM="$TMP/shim"; mkdir -p "$SHIM"; REALDATE="$(command -v date)"
cat > "$SHIM/date" <<EOF
#!/bin/bash
# BSD-like date: no -d support
for a in "\$@"; do [ "\$a" = "-d" ] && { echo "date: illegal option -- d" >&2; exit 1; }; done
exec "$REALDATE" "\$@"
EOF
chmod +x "$SHIM/date"
chk "iso->epoch 2000-03-01 / 2024-02-29T12 / 2099-01-01 / 1970" '( . "$TC" >/dev/null 2>&1; [ "$(_tc_iso_to_epoch 2000-03-01T00:00:00Z)" = 951868800 ] && [ "$(_tc_iso_to_epoch 2024-02-29T12:00:00Z)" = 1709208000 ] && [ "$(_tc_iso_to_epoch 2099-01-01T00:00:00Z)" = 4070908800 ] && [ "$(_tc_iso_to_epoch 1970-01-01T00:00:00Z)" = 0 ] )'
chk "epoch->iso round trip (incl. leap day)" '( . "$TC" >/dev/null 2>&1; [ "$(_tc_epoch_to_iso 1709208000)" = 2024-02-29T12:00:00Z ] && [ "$(_tc_epoch_to_iso 951868800)" = 2000-03-01T00:00:00Z ] )'
chk "garbage timestamp fails to parse" '( . "$TC" >/dev/null 2>&1; ! _tc_iso_to_epoch "garbage" >/dev/null && ! _tc_iso_to_epoch "2026-13-45T99:00:00Z" >/dev/null )'
PATH="$SHIM:$PATH" tc create t20 "g" --ttl-hours 5 >/dev/null 2>&1
exp20="$(tc get t20 | jq -r .lease.expiresAt)"
chk "without date -d, a 5h lease is created in the FUTURE (not 'now')" '[ "$(PATH="$SHIM:$PATH" bash -c ". \"$TC\" >/dev/null 2>&1; _tc_iso_to_epoch \"$exp20\"")" -gt "$(date -u +%s)" ]'
chk "without date -d, lease-status reports valid" '[ "$(PATH="$SHIM:$PATH" tc lease-status t20 | awk "{print \$1}")" = valid ]'
jq '.lease.expiresAt="garbage"' "$(tdir t20)/team.json" > "$TMP/g.json" && cp "$TMP/g.json" "$(tdir t20)/team.json"
chk "unparseable expiry fails closed (valid, never expired)" '[ "$(tc lease-status t20 | awk "{print \$1}")" = valid ]'
jq '.lease.expiresAt="2001-01-01T00:00:00Z"' "$(tdir t20)/team.json" > "$TMP/g.json" && cp "$TMP/g.json" "$(tdir t20)/team.json"
chk "a past expiry is expired" '[ "$(tc lease-status t20 | awk "{print \$1}")" = expired ]'
tc join --team t20b --goal g --coord npub1other --epoch 2 --ttl-hours 5 >/dev/null 2>&1
PATH="$SHIM:$PATH" tc claim-coord t20b >/dev/null 2>&1; rc20=$?
chk "live foreign coordinator not displaced when date -d is unavailable" '[ "$rc20" -ne 0 ] && [ "$(tc get t20b | jq -r .epoch)" = 2 ]'
chk "a lease with an unparseable expiresAt is rejected on ingest" '[ -n "$(tc ingest "$(jq -nc "{a2a:\"1\",kind:\"coord.lease\",team:\"t20b\",epoch:2,id:\"bad-l\",lamport:1,fromNpub:\"npub1other\",payload:{holderNpub:\"npub1other\",epoch:2,expiresAt:\"garbage\"}}")" | grep "unparseable")" ]'

echo
if [ "$FAIL" -eq 0 ]; then echo "ALL CHECKS PASSED"; else echo "SOME CHECKS FAILED"; exit 1; fi
