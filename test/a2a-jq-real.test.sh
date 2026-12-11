#!/bin/bash
# a2a-jq-real.test.sh - the direct-jq prologue of the intake hooks (claude_conf/hooks/jq-real.sh) and the hooks' timing/exec forwarding.
# A fake NATIVE jq (counts its calls, runs the real jq with -b) stands in for jq.exe, a counting PATH shim for hooks/shim/jq. Hermetic; bash 3.2 compatible.
#   - with A2A_JQ_REAL the hooks call the real binary directly: ZERO shim invocations, output/status/stdin/stderr identical
#   - without it (or with an unusable path) the PATH shim stays the fallback, exactly as before
#   - paths with spaces and Unicode, a literal CR in a value, empty arguments, the exit status, stdin, child bash processes, repeated sourcing
#   - on-dm.sh hands --a2a-exec=<tag> to the classifier and forwards ONLY its A2A_TIMING lines to the daemon's stderr
set -uo pipefail
FAIL=0
pass() { printf '  PASS %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1"; FAIL=1; }
chk()  { if eval "$2"; then pass "$1"; else fail "$1 - [$2]"; fi; }
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; HOOKS="$REPO/claude_conf/hooks"
REALJQ="$(command -v jq)" || { echo "SKIP: no jq on this host"; exit 0; }
"$REALJQ" -b -n 1 >/dev/null 2>&1 || { echo "SKIP: this jq has no -b"; exit 0; }
TMP="$(mktemp -d "${TMPDIR:-/tmp}/jqreal.XXXXXX")"; TMP="$(cd "$TMP" && pwd)"
trap 'rm -rf "$TMP"' EXIT

REALDIR="$TMP/déjà vu dir"; REALDIR="$TMP/déjà vu dir"; SHIMD="$TMP/shim"; mkdir -p "$REALDIR" "$SHIMD"
cat > "$REALDIR/jq" <<SH
#!/bin/bash
echo "real \$# \$1" >> "$TMP/calls"
exec "$REALJQ" "\$@"
SH
cat > "$SHIMD/jq" <<SH
#!/bin/bash
echo "shim" >> "$TMP/calls"
exec "$REALJQ" -b "\$@"
SH
chmod +x "$REALDIR/jq" "$SHIMD/jq"
count() { grep -c "^$1" "$TMP/calls" 2>/dev/null || true; }
reset() { : > "$TMP/calls"; }
PFX=". '$HOOKS/jq-real.sh'; "

reset; out="$(A2A_JQ_REAL="$REALDIR/jq" PATH="$SHIMD:$PATH" bash -c "$PFX"'echo "{\"a\":\"x y\"}" | jq -r .a')"
chk "the real binary is called (path with spaces and Unicode), output unchanged" '[ "$out" = "x y" ]'
chk "zero shim invocations when A2A_JQ_REAL is set" '[ "$(count shim)" = 0 ] && [ "$(count real)" -ge 1 ]'
chk "-b is always the first argument" 'grep -q "^real [0-9]* -b$" "$TMP/calls"'

reset; cr="$(A2A_JQ_REAL="$REALDIR/jq" PATH="$SHIMD:$PATH" bash -c "$PFX"'echo "{\"a\":\"x\\ry\"}" | jq -r .a | od -An -c | tr -d " \n"')"
chk "a literal CR inside a value is preserved byte for byte" '[ "$cr" = "x\ry\n" ]'
e="$(A2A_JQ_REAL="$REALDIR/jq" bash -c "$PFX"'jq -n --arg x "" --arg y "" "\$x + \"|\" + \$y + \"|\" + (\$x|length|tostring)"')"
chk "empty arguments (--arg x \"\") are forwarded" '[ "$e" = "\"||0\"" ] || [ "$e" = "||0" ]'
A2A_JQ_REAL="$REALDIR/jq" bash -c "$PFX"'echo "{\"a\":false}" | jq -e .a >/dev/null'; rc=$?
chk "the exit status passes through (jq -e on false = 1)" '[ "$rc" = 1 ]'
A2A_JQ_REAL="$REALDIR/jq" bash -c "$PFX"'jq -n "error(\"boom\")" 2>"'"$TMP"'/err"'; rc=$?
chk "stderr and a failing status pass through" '[ "$rc" = 5 ] && grep -q boom "$TMP/err"'
reset; A2A_JQ_REAL="$REALDIR/jq" PATH="$SHIMD:$PATH" bash -c "$PFX"'bash -c "jq -n 1" >/dev/null; sh -c "echo ok" >/dev/null'
chk "a child bash inherits the exported function (still no shim)" '[ "$(count shim)" = 0 ] && [ "$(count real)" -ge 1 ]'
reset; A2A_JQ_REAL="$REALDIR/jq" PATH="$SHIMD:$PATH" bash -c "$PFX$PFX"'jq -n 1 >/dev/null'
chk "sourcing twice is harmless" '[ "$(count real)" = 1 ]'

reset; A2A_JQ_REAL="$TMP/nowhere/jq" PATH="$SHIMD:$PATH" bash -c "$PFX"'jq -n 1 >/dev/null'
chk "an unusable A2A_JQ_REAL falls back to the PATH shim" '[ "$(count shim)" = 1 ] && [ "$(count real)" = 0 ]'
reset; env -u A2A_JQ_REAL PATH="$SHIMD:$PATH" bash -c "$PFX"'jq -n 1 >/dev/null'
chk "without A2A_JQ_REAL the PATH shim stays in force" '[ "$(count shim)" = 1 ]'

# ---- on-dm.sh: exec tag forwarded to the classifier, only its timing lines forwarded to stderr ----
P="$TMP/proj"; mkdir -p "$P/.claude/agent"; cp -r "$HOOKS" "$P/.claude/hooks"
cat > "$P/.claude/hooks/classify-inbound.sh" <<'SH'
#!/bin/bash
echo "ARGS:$*" >> "$STUB_LOG"
echo "classifier diagnostic that must stay private" >&2
echo "A2A_TIMING cls secs=1 verdicts=none" >&2
exit 0
SH
export CLAUDE_PROJECT_DIR="$P" STUB_LOG="$TMP/stub.log"
SD="$(. "$P/.claude/hooks/state-dir.sh" 2>/dev/null && printf '%s' "$STATE_DIR")"; rm -rf "$SD"; mkdir -p "$SD"
msg='{"id":"'"$(printf 'e%.0s' $(seq 1 64))"'","type":"dm","from":"'"$(printf 'a%.0s' $(seq 1 64))"'","body":"hi","timestamp":"2026-01-01T00:00:00Z"}'
reset; err="$(printf '%s' "$msg" | A2A_JQ_REAL="$REALDIR/jq" PATH="$SHIMD:$PATH" bash "$P/.claude/hooks/on-dm.sh" --a2a-exec=0123456789abcdef 2>&1 >/dev/null)"; rc=$?
chk "on-dm.sh succeeds with the direct jq" '[ "$rc" = 0 ]'
chk "on-dm.sh makes NO shim call when A2A_JQ_REAL is set (many real ones)" '[ "$(count shim)" = 0 ] && [ "$(count real)" -ge 3 ]'
chk "the classifier receives --a2a-exec=<tag>" 'grep -q "^ARGS:--a2a-exec=0123456789abcdef$" "$STUB_LOG"'
chk "only the A2A_TIMING line reaches the daemon's stderr" '[ "$err" = "A2A_TIMING cls secs=1 verdicts=none" ]'
: > "$STUB_LOG"; rm -f "$SD/agent-messages.json"
err="$(printf '%s' "$msg" | bash "$P/.claude/hooks/on-dm.sh" 2>&1 >/dev/null)"
chk "without an exec argument the classifier gets none" 'grep -q "^ARGS:$" "$STUB_LOG"'
: > "$STUB_LOG"; rm -f "$SD/agent-messages.json"
printf '%s' "$msg" | PATH="$SHIMD:$PATH" bash "$P/.claude/hooks/on-dm.sh" '--a2a-exec=x;rm -rf /' >/dev/null 2>&1
chk "a malformed tag argument is dropped, never forwarded or evaluated" 'grep -q "^ARGS:$" "$STUB_LOG"'

[ "$FAIL" = 0 ] && echo "all passed" || { echo "FAILED"; exit 1; }
