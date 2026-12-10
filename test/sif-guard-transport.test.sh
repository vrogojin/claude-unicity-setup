#!/bin/bash
# sif-guard-transport.test.sh — sif-guard private temp dir / modes / cleanup, curl config auth, HTTP status handling.
# Uses shim curls (no network). SIF_GUARD_UNDER_TEST overrides the script (to show the test fails on old code).
set -uo pipefail
FAIL=0
pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=1; }
chk()  { if eval "$2"; then pass "$1"; else fail "$1 — [$2]"; fi; }
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
G="${SIF_GUARD_UNDER_TEST:-$REPO/claude_conf/hooks/sif-guard.sh}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/sif-transport.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
mkdir -p "$TMP/p/.claude/agent" "$TMP/tmp" "$TMP/bin"; echo '{}' > "$TMP/p/.claude/agent/config.json"
export CLAUDE_PROJECT_DIR="$TMP/p" SIF_ENABLED=1 SIF_GUARD_URL="http://guard.invalid/check" TMPDIR="$TMP/tmp"
unset SIF_REQUIRED SIF_GUARD_TOKEN SIF_GUARD_HOST
PERM() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }

# shim: logs mode+path of every file arg / @file / -K file / -o file; behaviour from $SHIM_MODE
cat > "$TMP/bin/curl" <<'SH'
#!/bin/bash
LOG="$SHIM_LOG"; echo "$*" >> "$SHIM_LOG.argv"; out=""; wfmt=""; cfg=""; bad=0
while [ $# -gt 0 ]; do case "$1" in
  -o) out="$2"; shift 2;; -w) wfmt="$2"; shift 2;; -K) cfg="$2"; shift 2;;
  -H) case "$2" in @*) bad=1;; esac; shift 2;;
  --data-binary) f="${2#@}"; echo "req $f" >> "$LOG"; shift 2;;
  --max-time|-X) shift 2;; *) shift;; esac; done
[ -n "$cfg" ] && { echo "cfg $cfg" >> "$LOG"; grep -q '^header = "Authorization: Bearer ' "$cfg" && echo "auth-in-cfg" >> "$LOG"; }
[ -n "$out" ] && echo "out $out" >> "$LOG"
for f in $(awk '{print $2}' "$LOG" | grep -v '^$'); do [ -e "$f" ] && echo "mode $(stat -c %a "$f" 2>/dev/null || stat -f %Lp "$f") $f" >> "$LOG"; done
d="$(dirname "$cfg")"; [ -d "$d" ] && echo "dirmode $(stat -c %a "$d" 2>/dev/null || stat -f %Lp "$d")" >> "$LOG"
[ "$SHIM_MODE" = "hang" ] && { echo started >> "$LOG"; sleep 5; }
code=200; body='{"flagged":false}'
case "$SHIM_MODE" in
  401) code=401; body='{"error":"unauthorized"}';; 500) code=500; body='oops';;
  flag) body='{"flagged":true,"reasons":["x"]}';; noverdict) body='{"hello":"world"}';;
  legacy) [ "$bad" = 1 ] && { code=401; body='{"error":"unauthorized"}'; } ;;
esac
[ -n "${SHIM_BODY+x}" ] && body="$SHIM_BODY"
[ -n "$out" ] && printf '%s' "$body" > "$out" || printf '%s' "$body"
printf '%s' "$wfmt" | grep -q http_code && printf '%s' "$code"
exit 0
SH
chmod +x "$TMP/bin/curl"
export SHIM_LOG="$TMP/shim.log"
run() { : > "$SHIM_LOG"; SHIM_MODE="$1" PATH="$TMP/bin:$PATH" bash "$G" check --direction outbound <<< "secret ticket.redeem body" 2>/dev/null; }

echo "── private dir, modes, cleanup ──"
( umask 022; export SIF_GUARD_TOKEN=tok123; run 200 >/dev/null; echo $? > "$TMP/rc" )
chk "normal run exit 0" '[ "$(cat $TMP/rc)" = 0 ]'
chk "every file given to curl is 0600" '! grep "^mode " "$SHIM_LOG" | grep -vq "^mode 600 "'
chk "request file was seen with mode 600" 'grep -q "^mode 600 .*req\|^mode 600 " "$SHIM_LOG" && grep -q "^req " "$SHIM_LOG"'
chk "private dir is 0700" 'grep -q "^dirmode 700" "$SHIM_LOG"'
chk "req and cfg share ONE private dir (no sibling paths)" '[ "$(grep -E "^(req|cfg|out) " "$SHIM_LOG" | awk "{print \$2}" | xargs -n1 dirname | sort -u | wc -l | tr -d "[:space:]")" = 1 ]'
chk "token goes through the curl config file" 'grep -q auth-in-cfg "$SHIM_LOG"'
chk "no temp files left after normal exit" '[ -z "$(ls -A "$TMP/tmp")" ]'
( umask 022; SIF_GUARD_TOKEN=t run flag >/dev/null )
chk "no temp files left after quarantine exit" '[ -z "$(ls -A "$TMP/tmp")" ]'
# SIGTERM while curl hangs
: > "$SHIM_LOG"
( umask 022; SHIM_MODE=hang PATH="$TMP/bin:$PATH" SIF_GUARD_TOKEN=t bash -c 'echo $$ > "$0"; exec bash "$1" check --direction outbound' "$TMP/gpid" "$G" <<< body >/dev/null 2>&1 ) & SP=$!
for _ in $(seq 1 80); do grep -q started "$SHIM_LOG" && break; sleep 0.1; done
GP="$(cat "$TMP/gpid" 2>/dev/null)"
chk "guard was mid-curl when signalled" 'grep -q started "$SHIM_LOG"'
kill -TERM "$GP" 2>/dev/null; sleep 1
chk "temp dir removed after SIGTERM" '[ -z "$(ls -A "$TMP/tmp")" ]'
kill $SP 2>/dev/null; wait $SP 2>/dev/null

echo "── HTTP status / verdict handling ──"
o="$(run 401)"; rc=$?
chk "401 JSON error body, not required: error-failopen (not clean)" 'printf %s "$o" | jq -e ".status==\"error-failopen\"" >/dev/null && [ $rc = 0 ]'
o="$(SIF_REQUIRED=1 run 401)"; rc=$?
chk "401, required: quarantine exit 10 error-failclosed" '[ $rc = 10 ] && printf %s "$o" | jq -e ".status==\"error-failclosed\"" >/dev/null'
o="$(SIF_REQUIRED=1 run 500)"; rc=$?
chk "500, required: quarantine exit 10" '[ $rc = 10 ]'
o="$(run 500)"; rc=$?
chk "500, not required: pass with error-failopen" '[ $rc = 0 ] && printf %s "$o" | jq -e ".status==\"error-failopen\"" >/dev/null'
o="$(SIF_REQUIRED=1 run noverdict)"; rc=$?
chk "200 without verdict field, required: quarantine" '[ $rc = 10 ]'
o="$(SIF_REQUIRED=1 run 200)"; rc=$?
chk "200 clean: pass, status clean" '[ $rc = 0 ] && printf %s "$o" | jq -e ".status==\"clean\"" >/dev/null'
o="$(SIF_REQUIRED=1 run flag)"; rc=$?
chk "200 flagged: quarantine, status flagged" '[ $rc = 10 ] && printf %s "$o" | jq -e ".status==\"flagged\"" >/dev/null'
o="$(SIF_REQUIRED=1 SIF_GUARD_TOKEN=tok run legacy)"; rc=$?
chk "old-curl shim (rejects -H @file) + token + required: still authenticates, passes clean" '[ $rc = 0 ] && printf %s "$o" | jq -e ".status==\"clean\"" >/dev/null'
chk "token never on curl argv" '[ -s "$SHIM_LOG.argv" ] && ! grep -q "tok" "$SHIM_LOG.argv"'
echo "── round 12: verdict typing, single document, stale sweep ──"
bodyrun() { : > "$SHIM_LOG"; SHIM_MODE=200 SHIM_BODY="$1" PATH="$TMP/bin:$PATH" bash "$G" check --direction outbound <<< "x" 2>/dev/null; }
NL=$'\n'
for B in '{"verdict":"block","action":1}' '{"decision":{"label":"block"}}' '{"flagged":"true"}' '{"allowed":"false"}' \
         '{"flagged":true}'"$NL"'{"flagged":false}' '{"flagged":false} {"flagged":true}' '[{"flagged":true}]' '{"flagged":false,"action":null}' '{"verdict":"suspicious-ish"}'; do
  o="$(SIF_REQUIRED=1 bodyrun "$B")"; rc=$?
  chk "required + unreadable verdict $(printf %s "$B" | tr '\n' ' ' | cut -c1-44): quarantine exit 10" '[ $rc = 10 ]'
  o="$(bodyrun "$B")"; rc=$?
  chk "not required + unreadable verdict: pass error-failopen (never clean)" '[ $rc = 0 ] && printf %s "$o" | jq -e ".status==\"error-failopen\"" >/dev/null'
done
for B in '{"flagged":true}' '{"verdict":"block"}' '{"action":"quarantine"}' '{"allowed":false}' '{"safe":false}' '{"decision":"deny"}' '{"blocked":true}'; do
  o="$(bodyrun "$B")"; rc=$?
  chk "genuine flag $B quarantines even when not required" '[ $rc = 10 ] && printf %s "$o" | jq -e ".status==\"flagged\"" >/dev/null'
done
for B in '{"flagged":false}' '{"allowed":true,"safe":true}' '{"decision":"allow"}' '{"verdict":"safe","flagged":false,"reasons":[]}'; do
  o="$(SIF_REQUIRED=1 bodyrun "$B")"; rc=$?
  chk "clean $B passes when required" '[ $rc = 0 ] && printf %s "$o" | jq -e ".status==\"clean\"" >/dev/null'
done
# round 15: an EMPTY / whitespace verdict string is never clean (guard error through _failmode)
for B in '{"decision":""}' '{"action":""}' '{"verdict":""}' '{"decision":"  "}' '{"flagged":false,"decision":""}'; do
  o="$(SIF_REQUIRED=1 bodyrun "$B")"; rc=$?
  chk "empty verdict $B, required: quarantine error-failclosed" '[ $rc = 10 ] && printf %s "$o" | jq -e ".status==\"error-failclosed\"" >/dev/null'
  o="$(bodyrun "$B")"; rc=$?
  chk "empty verdict $B, not required: error-failopen (never clean)" '[ $rc = 0 ] && printf %s "$o" | jq -e ".status==\"error-failopen\"" >/dev/null'
done
for B in '{"action":"none"}' '{"decision":"approved"}'; do
  o="$(SIF_REQUIRED=1 bodyrun "$B")"; rc=$?
  chk "recognised verdict $B still clean" '[ $rc = 0 ] && printf %s "$o" | jq -e ".status==\"clean\"" >/dev/null'
done
# round 15: every verdict branch prints compact one-line JSON equal to its own re-serialization (the canonical-form contract)
for spec in "disabled|SIF_ENABLED=0 run 200" "clean|run 200" "flag|run flag" "failopen|run 500" "failclosed|SIF_REQUIRED=1 run 500"; do
  o="$(eval "${spec#*|}")"
  chk "canonical compact output: ${spec%%|*}" '[ "$(printf %s "$o" | jq -c .)" = "$o" ] && [ "$(printf %s "$o" | wc -l | tr -d " ")" = 0 ]'
done
# stale sweep
rm -rf "$TMP/tmp"; mkdir -p "$TMP/tmp"
mkdir -p "$TMP/tmp/sif-guard.OLD123" "$TMP/tmp/sif-guard.NEW123" "$TMP/tmp/other.OLD123" "$TMP/tmp/sif-guard.OLD123x" "$TMP/victim"
echo secret > "$TMP/tmp/sif-guard.OLD123/body"; echo keep > "$TMP/victim/f"; ln -s "$TMP/victim" "$TMP/tmp/sif-guard.LNK123"
touch -t 202001010000 "$TMP/tmp/sif-guard.OLD123" "$TMP/tmp/other.OLD123" "$TMP/tmp/sif-guard.OLD123x"; touch -h -t 202001010000 "$TMP/tmp/sif-guard.LNK123" 2>/dev/null
o="$(run 200)"
chk "sweep removed the stale sif-guard dir" '[ ! -e "$TMP/tmp/sif-guard.OLD123" ]'
chk "sweep kept a fresh sif-guard dir" '[ -d "$TMP/tmp/sif-guard.NEW123" ]'
chk "sweep kept non-matching names (other prefix, wrong suffix length)" '[ -d "$TMP/tmp/other.OLD123" ] && [ -d "$TMP/tmp/sif-guard.OLD123x" ]'
chk "sweep never followed a symlink" '[ -f "$TMP/victim/f" ] && [ -L "$TMP/tmp/sif-guard.LNK123" ]'
# round 15: TMPDIR that is a SYMLINK without a trailing slash is still swept (find does not traverse a command-line symlink without -H)
rm -rf "$TMP/real" "$TMP/lnk"; mkdir -p "$TMP/real/sif-guard.OLD999" "$TMP/real/sif-guard.NEW999"; ln -s "$TMP/real" "$TMP/lnk"
touch -t 202001010000 "$TMP/real/sif-guard.OLD999"
o="$(TMPDIR="$TMP/lnk" run 200)"
chk "symlinked TMPDIR (no trailing slash): stale dir swept" '[ ! -e "$TMP/real/sif-guard.OLD999" ]'
chk "symlinked TMPDIR: fresh dir kept" '[ -d "$TMP/real/sif-guard.NEW999" ]'
[ "$FAIL" = 0 ] && echo "ALL PASS" || { echo "FAILURES"; exit 1; }
