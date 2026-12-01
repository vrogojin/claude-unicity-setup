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
chk "req and cfg share ONE private dir (no sibling paths)" '[ "$(grep -E "^(req|cfg|out) " "$SHIM_LOG" | awk "{print \$2}" | xargs -n1 dirname | sort -u | wc -l)" = 1 ]'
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
[ "$FAIL" = 0 ] && echo "ALL PASS" || { echo "FAILURES"; exit 1; }
