#!/usr/bin/env bash
# Hermetic tests for remote-coord hardening:
#   (1) side-aware advise-skill: coordinator -> /coordinator-advise, remote -> /consult-coordinator,
#       and the Stop hook (check-diagnostics.sh) suggests the matching skill.
#   (2) event-queue reap: processed (status:done) consult + team events are deleted past the TTL,
#       fresh/queued/failed ones are kept, under a fail-closed _pflock.
# No relay, no identity: crafted state in a temp tree; hooks copied there (never the live ones).
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
PASS=0; FAIL=0
chk() { local d="$1"; shift; if eval "$@"; then printf '  PASS %s\n' "$d"; PASS=$((PASS+1)); else printf '  FAIL %s\n' "$d"; FAIL=$((FAIL+1)); fi; }

PROJ="$TMP/proj"; mkdir -p "$PROJ/.claude"
cp -R "$REPO/claude_conf/hooks" "$PROJ/.claude/hooks"
HOOKS="$PROJ/.claude/hooks"; RC="$HOOKS/remote-coord.sh"
export CLAUDE_PROJECT_DIR="$PROJ"
export COORD_ROOT="$TMP/coord"
export TEAM_ROOT="$TMP/team"
unset RC_SELF_SIDE RC_COORD_DISMISS_ALL

echo "── (1) side-aware advise-skill ──"
chk "default side is coordinator"                    '[ "$(bash "$RC" self-side 2>/dev/null)" = coordinator ]'
chk "default advise-skill is /coordinator-advise"    '[ "$(bash "$RC" advise-skill 2>/dev/null)" = /coordinator-advise ]'
chk "RC_SELF_SIDE=remote -> /consult-coordinator"    '[ "$(RC_SELF_SIDE=remote bash "$RC" advise-skill 2>/dev/null)" = /consult-coordinator ]'
chk "RC_SELF_SIDE=coordinator -> /coordinator-advise" '[ "$(RC_SELF_SIDE=coordinator bash "$RC" advise-skill 2>/dev/null)" = /coordinator-advise ]'
mkdir -p "$COORD_ROOT/consults"
printf '{"cid":"cL","side":"local","status":"sent"}' > "$COORD_ROOT/consults/cL.json"
chk "derived remote from a side:local thread"        '[ "$(bash "$RC" self-side 2>/dev/null)" = remote ]'
printf '{"cid":"cR","side":"remote","status":"open"}' > "$COORD_ROOT/consults/cR.json"
chk "a side:remote thread -> coordinator wins"       '[ "$(bash "$RC" self-side 2>/dev/null)" = coordinator ]'
rm -f "$COORD_ROOT/consults/cR.json"
mkdir -p "$PROJ/.claude/agent"; printf '{"coordination":{"role":"coordinator"}}' > "$PROJ/.claude/agent/config.json"
chk "config .coordination.role overrides derivation" '[ "$(bash "$RC" self-side 2>/dev/null)" = coordinator ]'
rm -f "$PROJ/.claude/agent/config.json"

# Stop hook end-to-end: one fresh open consult must block, naming the right skill.
printf '{"cid":"cL","side":"local","status":"open","openedAt":"%s"}' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$COORD_ROOT/consults/cL.json"
stop_reason() { printf '{}' | bash "$HOOKS/check-diagnostics.sh" 2>/dev/null | jq -r '.reason // ""' 2>/dev/null; }
R_REMOTE="$(stop_reason)"
chk "Stop hint names /consult-coordinator on the remote side" 'printf %s "$R_REMOTE" | grep -q "Run /consult-coordinator to process"'
printf '{"cid":"cR","side":"remote","status":"open","openedAt":"%s"}' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$COORD_ROOT/consults/cR.json"
R_COORD="$(stop_reason)"
chk "Stop hint names /coordinator-advise on the coordinator side" 'printf %s "$R_COORD" | grep -q "Run /coordinator-advise to process"'
rm -f "$COORD_ROOT/consults"/*.json

echo "── (2) event-queue reap (consult + team) ──"
iso_ago() { # <hours>
  local t=$(( $(date -u +%s) - $1 * 3600 ))
  date -u -d "@$t" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || date -u -r "$t" +%Y-%m-%dT%H:%M:%SZ
}
CE="$TMP/ce"; TE="$TMP/te"; mkdir -p "$CE" "$TE"
OLD="$(iso_ago 48)"; NEW="$(iso_ago 0)"
seed() {
  rm -f "$CE"/*.json "$TE"/*.json
  printf '{"id":"a","status":"done","processedAt":"%s"}' "$OLD" > "$CE/a.json"
  printf '{"id":"b","status":"done","processedAt":"%s"}' "$NEW" > "$CE/b.json"
  printf '{"id":"c","status":"queued"}'                         > "$CE/c.json"
  printf '{"id":"d","status":"done"}'                           > "$CE/d.json"   # legacy done, no timestamp
  printf '{"id":"f","status":"failed","failedAt":"%s"}' "$OLD"  > "$CE/f.json"
  printf '{"id":"t","status":"done","processedAt":"%s"}' "$OLD" > "$TE/t.json"
  printf '{"id":"u","status":"queued"}'                         > "$TE/u.json"
}
# Drive the engine functions with the queue dirs pointed at isolated temp dirs.
run_fn() { ( set +u; . "$RC" >/dev/null 2>&1; CONSULT_EVENTS_DIR="$CE"; TEAM_EVENTS_DIR="$TE"; "$@" ); }

seed
run_fn _rc_reap_events force; RCR=$?
chk "reap returns 0"                                  '[ "$RCR" -eq 0 ]'
chk "aged done consult event deleted"                 '[ ! -f "$CE/a.json" ]'
chk "legacy done (no processedAt) deleted"            '[ ! -f "$CE/d.json" ]'
chk "fresh done kept"                                 '[ -f "$CE/b.json" ]'
chk "queued consult event kept"                       '[ -f "$CE/c.json" ]'
chk "failed (poison) event kept"                      '[ -f "$CE/f.json" ]'
chk "aged done team event deleted"                    '[ ! -f "$TE/t.json" ]'
chk "queued team event kept"                          '[ -f "$TE/u.json" ]'

# Fail closed: a live holder keeps the lock => the second reaper times out (rc 75), deletes nothing.
seed
( set +u; . "$RC" >/dev/null 2>&1
  ( _pflock "$CE.reap.lock" 5 || exit 9; sleep 4 ) 9>"$CE.reap.lock" &
  holder=$!
  sleep 1
  RC_EVENT_REAP_LOCK_TIMEOUT=1 CONSULT_EVENTS_DIR="$CE" TEAM_EVENTS_DIR="$TE" _rc_reap_events force; echo "rc=$?" > "$TMP/contend.out"
  wait "$holder"
) 2>/dev/null
chk "contended reap fails closed (rc 75)"             'grep -q "rc=75" "$TMP/contend.out"'
chk "contended dir is left untouched (per-dir lock)"   '[ -f "$CE/a.json" ] && [ -f "$CE/d.json" ]'

# event-done reaps opportunistically, throttled by RC_EVENT_REAP_EVERY (stamp file).
seed
rm -f "$CE.reap.stamp"
printf '{"id":"z","status":"queued"}' > "$CE/z.json"
run_fn _rc_cli event-done z >/dev/null 2>&1
chk "event-done opportunistically reaps aged done events" '[ ! -f "$CE/a.json" ] && [ ! -f "$TE/t.json" ]'
chk "the just-done event itself is kept"              '[ "$(jq -r .status "$CE/z.json")" = done ]'
seed
run_fn _rc_cli event-done z >/dev/null 2>&1
chk "throttled: a second event-done in the window does not re-scan" '[ -f "$CE/a.json" ]'

echo
echo "  ${PASS} passed, ${FAIL} failed"
[ "$FAIL" -eq 0 ] && { echo "ALL CHECKS PASSED"; exit 0; } || { echo "FAILURES"; exit 1; }
