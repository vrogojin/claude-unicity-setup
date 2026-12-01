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
# (reversed by the review: a STORED garbage expiry is genuine garbage — inbound garbage is rejected at ingest — and must read as expired so the team can be claimed again)
chk "stored unparseable expiry reads as EXPIRED (team can be claimed again)" '[ "$(tc lease-status t20 | awk "{print \$1}")" = expired ]'
jq '.lease.expiresAt="2001-01-01T00:00:00Z"' "$(tdir t20)/team.json" > "$TMP/g.json" && cp "$TMP/g.json" "$(tdir t20)/team.json"
chk "a past expiry is expired" '[ "$(tc lease-status t20 | awk "{print \$1}")" = expired ]'
tc join --team t20b --goal g --coord npub1other --epoch 2 --ttl-hours 5 >/dev/null 2>&1
PATH="$SHIM:$PATH" tc claim-coord t20b >/dev/null 2>&1; rc20=$?
chk "live foreign coordinator not displaced when date -d is unavailable" '[ "$rc20" -ne 0 ] && [ "$(tc get t20b | jq -r .epoch)" = 2 ]'
# (envelope built OUTSIDE eval: bash 3.2 brace-expands {a,b} inside an eval'd double-quoted substitution)
BADLEASE="$(jq -nc '{a2a:"1",kind:"coord.lease",team:"t20b",epoch:2,id:"bad-l",lamport:1,fromNpub:"npub1other",payload:{holderNpub:"npub1other",epoch:2,expiresAt:"garbage"}}')"
BADLEASE_OUT="$(tc ingest "$BADLEASE" 2>&1 | grep unparseable)"
chk "a lease with an unparseable expiresAt is rejected on ingest" '[ -n "$BADLEASE_OUT" ]'

echo "── review fixes: handler write failures, event retry budget, lease renewal, no-link fallback ──"
mkteam() { tc join --team "$1" --goal g --coord npub1other --epoch 1 --ttl-hours 5 >/dev/null 2>&1; }
ev() { jq -nc --arg k "$1" --arg t "$2" --arg id "$3" --argjson p "$4" '{a2a:"1",kind:$k,team:$t,epoch:1,id:$id,lamport:0,fromNpub:"npub1other",task:"tk1",payload:$p}'; }
mkteam rv1
echo 'garbage{' > "$(tdir rv1)/tasks.json"
tc ingest "$(ev task.cfp rv1 cfp-1 '{"subject":"s"}')" >/dev/null 2>&1; rcc=$?
chk "task.cfp with a failing write: ingest non-zero and NOT marked seen" '[ "$rcc" -ne 0 ] && ! tc seen-check rv1 cfp-1 >/dev/null 2>&1'
tc ingest "$(ev team.snapshot rv1 snap-1 '{"tasks":[{"taskId":"a"}]}')" >/dev/null 2>&1; rcs=$?
chk "team.snapshot with a failing write: ingest non-zero and NOT marked seen" '[ "$rcs" -ne 0 ] && ! tc seen-check rv1 snap-1 >/dev/null 2>&1'
rm -rf "$(tdir rv1)/knowledge"; : > "$(tdir rv1)/knowledge"
tc ingest "$(ev kb.publish rv1 kb-1 '{"fact":"f"}')" >/dev/null 2>&1; rck=$?
chk "kb.publish with a failing write: ingest non-zero and NOT marked seen" '[ "$rck" -ne 0 ] && ! tc seen-check rv1 kb-1 >/dev/null 2>&1'
echo '[]' > "$(tdir rv1)/tasks.json"; rm -f "$(tdir rv1)/knowledge"
tc ingest "$(ev task.cfp rv1 cfp-1 '{"subject":"s"}')" >/dev/null 2>&1; rcc2=$?
chk "after the fault is cleared the same cfp applies and is marked seen" '[ "$rcc2" -eq 0 ] && tc seen-check rv1 cfp-1 >/dev/null 2>&1'

# event-fail: poison event parked after 5 real attempts; lock timeouts (75) are not attempts
mkevent() { tc enqueue-event pkhex 2026-01-01T00:00:00Z "$1" npub1x nm >/dev/null 2>&1; }
mkevent "$(ev task.cfp rv1 poison-1 '"notanobject"' | jq -c '.task="tkpoison"')"
for i in 1 2 3 4; do
  tc ingest "$STATE_DIR/agent-team-events/poison-1.json" >/dev/null 2>&1 && break
  out="$(tc event-fail poison-1 1)"
done
chk "poison event (payload not an object): ingest fails every time" '! tc ingest "$STATE_DIR/agent-team-events/poison-1.json" >/dev/null 2>&1'
chk "after 4 failures the event is still queued with attempts=4" '[ "$(jq -r .status "$STATE_DIR/agent-team-events/poison-1.json")" = queued ] && [ "$(jq -r .attempts "$STATE_DIR/agent-team-events/poison-1.json")" = 4 ]'
out5="$(tc event-fail poison-1 1)"
chk "5th failure parks it as failed (file kept, not listed as queued)" '[ "$out5" = failed ] && [ "$(jq -r .status "$STATE_DIR/agent-team-events/poison-1.json")" = failed ] && ! tc events | grep -q poison-1 && tc events failed | grep -q poison-1'
mkevent "$(ev task.cfp rv1 lockev-1 '{}')"
for i in 1 2 3 4 5 6 7 8; do tc event-fail lockev-1 75 >/dev/null; done
chk "8 lock-timeout failures (rc 75) burn no attempts and keep it queued" '[ "$(jq -r ".attempts // 0" "$STATE_DIR/agent-team-events/lockev-1.json")" = 0 ] && [ "$(jq -r .status "$STATE_DIR/agent-team-events/lockev-1.json")" = queued ]'
# the skill drain loop only marks done after a successful ingest
mkevent "$(ev task.cfp rv1 good-1 '{"subject":"ok"}')"
f="$STATE_DIR/agent-team-events/good-1.json"; if tc ingest "$f" >/dev/null 2>&1; then tc event-done good-1 >/dev/null; else tc event-fail good-1 $? >/dev/null; fi
chk "successful ingest then event-done" '[ "$(jq -r .status "$f")" = done ]'
RQD="$(ls -d "$STATE_DIR"/agent-*events 2>/dev/null | grep -v team | head -1)"
if [ -n "$RQD" ]; then
  rc enqueue-event pkhex 2026-01-01T00:00:00Z '{"a2a":"1","kind":"peer.announce","id":"rpoison","payload":{}}' npub1x nm >/dev/null 2>&1
  for i in 1 2 3 4 5; do rc event-fail rpoison 1 >/dev/null; done
  chk "remote-coord: event-fail parks a poison event after 5 attempts" '[ "$(jq -r .status "$RQD/rpoison.json")" = failed ] && [ "$(jq -r .attempts "$RQD/rpoison.json")" = 5 ]'
fi

# lease renewal only by the current holder
tc join --team rv2 --goal g --coord npub1holderH --epoch 1 --ttl-hours 5 >/dev/null 2>&1
exp_before="$(tc get rv2 | jq -r .lease.expiresAt)"
LR() { jq -nc --arg id "$1" --arg h "$2" '{a2a:"1",kind:"coord.lease",team:"rv2",epoch:1,id:$id,lamport:0,fromNpub:$h,payload:{holderNpub:$h,epoch:1,expiresAt:"2099-01-01T00:00:00Z"}}'; }
tc ingest "$(LR lr-1 npub1zzzNonHolder)" >/dev/null 2>&1
chk "a non-holder with a higher npub cannot extend a valid lease" '[ "$(tc get rv2 | jq -r .lease.expiresAt)" = "$exp_before" ]'
tc ingest "$(LR lr-2 npub1holderH)" >/dev/null 2>&1
chk "the current holder can renew its lease" '[ "$(tc get rv2 | jq -r .lease.expiresAt)" = 2099-01-01T00:00:00Z ]'

# no hard links: create-once files fall back to a noclobber exclusive create
export A2A_FORCE_NO_LINK=1
tc create rv3 "nolink goal" >/dev/null 2>&1; rcn=$?
chk "A2A_FORCE_NO_LINK: team creation initializes tasks/seen/lamport (rc 0)" '[ "$rcn" -eq 0 ] && [ -f "$(tdir rv3)/tasks.json" ] && [ -f "$(tdir rv3)/seen.json" ] && [ -f "$(tdir rv3)/lamport" ]'
echo 'keep' > "$(tdir rv3)/lamport"; tc create rv3 "again" >/dev/null 2>&1
chk "A2A_FORCE_NO_LINK: re-init never replaces an existing file" '[ "$(cat "$(tdir rv3)/lamport")" = keep ]'
tc enqueue-event pkhex 2026-01-01T00:00:00Z '{"a2a":"1","kind":"task.bid","team":"rv3","id":"nl-1","payload":{}}' npub1x nm >/dev/null 2>&1
tc event-done nl-1 >/dev/null
tc enqueue-event pkhex 2026-01-01T00:00:01Z '{"a2a":"1","kind":"task.bid","team":"rv3","id":"nl-1","payload":{}}' npub1x nm >/dev/null 2>&1
chk "A2A_FORCE_NO_LINK: queue record is create-once (done stays done)" '[ "$(jq -r .status "$STATE_DIR/agent-team-events/nl-1.json")" = done ]'
unset A2A_FORCE_NO_LINK

echo "── identity round 3: outbound targets come from AUTHORIZED keys only; npub derived from the key; large envelopes ──"
b32() { node -e '
const CH="qpzry9x8gf2tvdw0s3jn54khce6mua7l",G=[0x3b6a57b2,0x26508e6d,0x1ea119fa,0x3d4233dd,0x2a1462b3];
const pm=v=>{let c=1;for(const x of v){const b=c>>>25;c=((c&0x1ffffff)<<5)^x;for(let i=0;i<5;i++)if((b>>i)&1)c^=G[i];}return c>>>0;};
const hx=process.argv[1],by=[...Buffer.from(hx,"hex")];let acc=0,bits=0;const d=[];
for(const b of by){acc=(acc<<8)|b;bits+=8;while(bits>=5){bits-=5;d.push((acc>>bits)&31);}}if(bits)d.push((acc<<(5-bits))&31);
const hrp=[3,3,3,3,0,14,16,21,2];const m=pm(hrp.concat(d,[0,0,0,0,0,0]))^1;
const cs=[];for(let i=0;i<6;i++)cs.push((m>>(5*(5-i)))&31);
console.log("npub1"+d.concat(cs).map(i=>CH[i]).join(""));' "$1"; }
ID_ALICE="$(printf '1%.0s' $(seq 1 64))"; ID_STR="$(printf 'f%.0s' $(seq 1 64))"; ID_BOB="$(printf 'e%.0s' $(seq 1 64))"
N_ALICE="$(b32 "$ID_ALICE")"; N_STR="$(b32 "$ID_STR")"; N_BOB="$(b32 "$ID_BOB")"
RGS="$HOOKS/agent-registry.sh"
export AGENT_REGISTRY_FILE="$PROJ/.claude/agent/id-registry.json"; rm -f "$AGENT_REGISTRY_FILE"
# 1d: a pending stranger claiming "alice" is never an outbound target by name
bash "$RGS" upsert-pending --pubkey "$ID_STR" --name alice >/dev/null
OUT1D="$(rcf rc_resolve_target alice 2>&1)"; RC1D=$?
chk "1d: rc_resolve_target <name claimed by a pending stranger> does not return its npub" '[ "$RC1D" != 0 ] && ! grep -q "$N_STR" <<< "$OUT1D"'
OUT1D="$(tc_dummy=1 rcf rc_emit '{"a2a":"1","kind":"consult.open","id":"x1","payload":{}}' --to alice 2>&1)"; RC1D=$?
chk "1d: rc_emit --to <pending stranger name> sends nothing" '[ "$RC1D" != 0 ] && ! grep -q "DRY-RUN send" <<< "$OUT1D"'
bash "$RGS" authorize "$ID_ALICE" chat --owner --note "teammate: alice" >/dev/null
chk "1d: the AUTHORIZED teammate's name resolves to the npub derived from ITS key (verified beats pending)" '[ "$(rcf rc_resolve_target alice 2>/dev/null)" = "$N_ALICE" ]'
chk "1d: ...and rc_emit --to alice goes to the teammate" 'rcf rc_emit "{\"a2a\":\"1\",\"kind\":\"consult.open\",\"id\":\"x2\",\"payload\":{}}" --to alice 2>&1 | grep -q "DRY-RUN send → $N_ALICE"'
# 7: legacy registry: the authorized stranger-keyed entry carries the VICTIM's npub as stored text
bash "$RGS" authorize "$ID_STR" chat --owner >/dev/null
jq --arg k "$ID_STR" --arg n "$N_BOB" '.agents[$k].npub=$n' "$AGENT_REGISTRY_FILE" > "$AGENT_REGISTRY_FILE.x" && mv "$AGENT_REGISTRY_FILE.x" "$AGENT_REGISTRY_FILE"
chk "7: _rc_npub_authorized does not trust a stored npub on the wrong key (victim npub is NOT authorized)" '! rcf _rc_npub_authorized "$N_BOB"'
chk "7: ...while the entry's own key-derived npub is" 'rcf _rc_npub_authorized "$N_STR"'
OUT7="$(rcf rc_emit '{"a2a":"1","kind":"consult.open","id":"x3","payload":{}}' --to-all-peers 2>&1)"
chk "7: --to-all-peers sends to key-derived npubs only (never the stored victim npub)" 'grep -q "→ $N_STR" <<< "$OUT7" && grep -q "→ $N_ALICE" <<< "$OUT7" && ! grep -q "$N_BOB" <<< "$OUT7"'
# large envelope: no E2BIG anywhere on the enqueue path (150 KB body)
BIGF="$TMP/big-env.json"
node -e 'const b="x".repeat(150000);process.stdout.write(JSON.stringify({a2a:"1",kind:process.argv[1],team:"bigteam",consult:"cbig",id:process.argv[2],fromNpub:process.argv[3],payload:{intent:b,note:b}}))' consult.open bigrc-1 "$N_ALICE" > "$BIGF"
node -e 'const b="x".repeat(150000);process.stdout.write(JSON.stringify({a2a:"1",kind:"task.bid",team:"bigteam",id:"bigtc-1",payload:{note:b}}))' > "$TMP/big-team.json"
rcf bash -c 'true' >/dev/null 2>&1
bash -c '. "$1" >/dev/null 2>&1; e="$(cat "$2")"; rc_enqueue_event pkhex 2026-01-01T00:00:00Z "$e" npub1x nm' _ "$RC" "$BIGF" >/dev/null 2>&1; RCB1=$?
chk "rc_enqueue_event: a 150 KB envelope enqueues (no E2BIG) and round-trips intact" '[ "$RCB1" = 0 ] && [ "$(jq -r ".envelope.payload.intent|length" "$STATE_DIR/agent-consult-events/bigrc-1.json")" = 150000 ]'
bash -c '. "$1" >/dev/null 2>&1; e="$(cat "$2")"; team_enqueue_event pkhex 2026-01-01T00:00:00Z "$e" npub1x nm' _ "$TC" "$TMP/big-team.json" >/dev/null 2>&1; RCB2=$?
chk "team_enqueue_event: a 150 KB envelope enqueues (no E2BIG) and round-trips intact" '[ "$RCB2" = 0 ] && [ "$(jq -r ".envelope.payload.note|length" "$STATE_DIR/agent-team-events/bigtc-1.json")" = 150000 ]'
rc ingest "$STATE_DIR/agent-consult-events/bigrc-1.json" >"$TMP/bigi.out" 2>&1; RCB3=$?
chk "rc ingest of a 150 KB-payload verb is rejected cleanly (exit 0, explicit message), not an E2BIG retry loop" '[ "$RCB3" = 0 ] && grep -q "REJECTED" "$TMP/bigi.out"'
tc ingest "$STATE_DIR/agent-team-events/bigtc-1.json" >"$TMP/bigt.out" 2>&1; RCB4=$?
chk "tc ingest of a 150 KB-payload verb is rejected cleanly" '[ "$RCB4" = 0 ] && grep -q "REJECTED" "$TMP/bigt.out"'
# ingest derives the sender npub from the transport key, not the envelope's claim
export AGENT_REGISTRY_FILE="$PROJ/.claude/agent/id-registry2.json"; rm -f "$AGENT_REGISTRY_FILE"
bash "$RGS" authorize "$ID_STR" consult,claim-area --owner >/dev/null
jq -nc --arg from "$ID_STR" --arg claim "$N_BOB" '{from_pubkey:$from, envelope:{a2a:"1",kind:"consult.request",consult:"cid-spoof",id:"sp-1",fromNpub:$claim,payload:{intent:"hi"}}}' > "$TMP/spoof.json"
rc ingest "$TMP/spoof.json" >"$TMP/spoof.out" 2>&1

chk "ingest: the consult peer is the key-derived npub, not the envelope's fromNpub claim" 'grep -q "from $N_STR" "$TMP/spoof.out" && ! grep -q "$N_BOB" "$TMP/spoof.out"'

echo
if [ "$FAIL" -eq 0 ]; then echo "ALL CHECKS PASSED"; else echo "SOME CHECKS FAILED"; exit 1; fi
