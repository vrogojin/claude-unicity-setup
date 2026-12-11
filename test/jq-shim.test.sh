#!/bin/bash
# jq-shim.test.sh — the jq PATH shim (claude_conf/hooks/shim/jq) against fake native jq builds: one that writes CRLF unless -b (jq >= 1.7 on Windows),
# one that rejects -b (older jq). Output bytes, stdin, exit codes and self-recursion. Hermetic; bash 3.2 compatible.
set -uo pipefail
FAIL=0
pass() { printf '  PASS %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1"; FAIL=1; }
chk()  { if eval "$2"; then pass "$1"; else fail "$1 — [$2]"; fi; }
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; SHIM="$REPO/claude_conf/hooks/shim"
# native Windows: a suite started by node sees D:/a/x, whose colon would split a PATH entry; PATH entries must be POSIX-spelled (/d/a/x)
SHIM="$(cygpath -u "$SHIM" 2>/dev/null || printf %s "$SHIM")"
REALJQ="$(command -v jq)" || { echo "SKIP: no jq on this host"; exit 0; }
TMP="$(mktemp -d "${TMPDIR:-/tmp}/jqshim.XXXXXX")"; TMP="$(cd "$TMP" && pwd)"   # POSIX spelling: a Windows D:\\x path would be split at its colon inside PATH
trap 'rm -rf "$TMP"' EXIT
B="$TMP/binary-capable"; O="$TMP/old"; E="$TMP/empty"; mkdir -p "$B" "$O" "$E"
# CR is produced by printf inside the fakes (no literal CR in the generated script, no sed \r: BSD sed reads it as 'r', MSYS mangles a raw CR); an unterminated last line
# keeps no line feed, like `sed 's/$/\r/'`
CRLF_FN='crlf() { local l; while IFS= read -r l; do printf "%s\\r\\n" "$l"; done; [ -z "$l" ] || printf "%s\\r" "$l"; }'
# jq >= 1.7 on Windows: CRLF output unless -b is given
cat > "$B/jq" <<SH
#!/bin/bash
$CRLF_FN
echo "\$*" >> "$TMP/calls.B"
if [ "\${1:-}" = -b ]; then shift; exec "$REALJQ" -b "\$@"; fi
"$REALJQ" -b "\$@" | crlf; exit \${PIPESTATUS[0]}
SH
# an older jq: rejects -b like jq 1.6 ("Unknown option"), always CRLF
cat > "$O/jq" <<SH
#!/bin/bash
$CRLF_FN
for a in "\$@"; do [ "\$a" = -b ] && { echo "jq: Unknown option: -b" >&2; exit 2; }; done
"$REALJQ" -b "\$@" | crlf; exit \${PIPESTATUS[0]}
SH
chmod +x "$B/jq" "$O/jq"
BASH_ABS="$(command -v bash)"   # the no-jq cases run `$BASH_ABS shim` with a PATH of the shim dir + an empty dir (copying bash.exe away from its DLLs breaks under MSYS)
hexout() { od -An -tx1 | tr -d ' \n'; }   # hex bytes: the -c rendering differs between GNU, BSD (macOS) and MSYS od

echo "── a jq that needs -b (Windows jq >= 1.7) ──"
chk "the fake really writes CRLF without -b"                '[ "$(printf "{\"a\":\"x\"}" | "$B/jq" -r .a | hexout)" = "780d0a" ]'
chk "through the shim: LF only (x \\n)"                      '[ "$(printf "{\"a\":\"x\"}" | PATH="$SHIM:$B:/usr/bin:/bin" jq -r .a | hexout)" = "780a" ]'
chk "the shim passes -b to the real jq"                     'grep -q "^-b -r .a$" "$TMP/calls.B"'
chk "stdin is passed through (multi-line input)"            '[ "$(printf "{\"a\":1}\n{\"a\":2}\n" | PATH="$SHIM:$B:/usr/bin:/bin" jq -c .a | tr "\n" ,)" = "1,2," ]'
chk "exit status preserved (-e on null -> 1)"               'printf "{}" | PATH="$SHIM:$B:/usr/bin:/bin" jq -e .missing >/dev/null 2>&1; [ $? -eq 1 ]'
chk "exit status preserved (parse error -> non-zero, stderr kept)" 'out="$(printf "{bad" | PATH="$SHIM:$B:/usr/bin:/bin" jq . 2>&1 >/dev/null)"; rc=$?; [ $rc -ne 0 ] && [ -n "$out" ]'
chk "inside \$(...) comparisons work (what the hooks do)"   '[ "$(printf "{\"a\":\"x\"}" | PATH="$SHIM:$B:/usr/bin:/bin" jq -r .a)" = x ]'
chk "A2A_JQ_SHIM_MODE=binary skips the per-call probe"      ': > "$TMP/calls.B"; printf "{}" | A2A_JQ_SHIM_MODE=binary PATH="$SHIM:$B:/usr/bin:/bin" jq -c . >/dev/null; [ "$(wc -l < "$TMP/calls.B" | tr -d " ")" = 1 ]'

echo "── a jq without -b (older): CR stripped, exit codes kept ──"
chk "through the shim: LF only"                              '[ "$(printf "{\"a\":\"x\"}" | PATH="$SHIM:$O:/usr/bin:/bin" jq -r .a | hexout)" = "780a" ]'
chk "exit status preserved through the strip pipe (-e -> 1)" 'printf "{}" | PATH="$SHIM:$O:/usr/bin:/bin" jq -e .missing >/dev/null 2>&1; [ $? -eq 1 ]'
chk "parse error still non-zero through the strip pipe"      'printf "{bad" | PATH="$SHIM:$O:/usr/bin:/bin" jq . >/dev/null 2>&1; [ $? -ne 0 ]'

echo "── resolution ──"
chk "no real jq on PATH: exit 127 with the install hint"    'out="$(PATH="$SHIM:$E" "$BASH_ABS" "$SHIM/jq" -n 1 2>&1)"; rc=$?; [ $rc -eq 127 ] && printf "%s" "$out" | grep -q "jq shim: no real jq on PATH" && printf "%s" "$out" | grep -q "winget install --id jqlang.jq"'
chk "the shim never resolves to itself (shim dir listed twice)" 'out="$(PATH="$SHIM:$SHIM:$E" "$BASH_ABS" "$SHIM/jq" -n 1 2>&1)"; [ $? -eq 127 ] && printf "%s" "$out" | grep -q "jq shim: no real jq"'
chk "the first real jq after the shim wins"                  ': > "$TMP/calls.B"; PATH="$SHIM:$B:$O:/usr/bin:/bin" jq -n 1 >/dev/null; grep -q "^-b -n 1$" "$TMP/calls.B"'
echo "── candidate checks, symlinks, spaces, recursion ──"
NX="$TMP/not-exec"; DJ="$TMP/dir-jq"; XE="$TMP/exe-only"; SP="$TMP/with space"; L="$TMP/linked"; S2="$TMP/second-shim"; mkdir -p "$NX" "$DJ/jq" "$XE" "$SP" "$L" "$S2"
printf 'echo WRONG\n' > "$NX/jq"; chmod 644 "$NX/jq"                          # [ -x ] must skip it (no shebang: MSYS would call a shebang file executable)
cp "$B/jq" "$XE/jq.exe"; chmod +x "$XE/jq.exe"; cp "$B/jq" "$SP/jq"; chmod +x "$SP/jq"
ln -s "$SHIM/jq" "$L/jq" 2>/dev/null; cp "$SHIM/jq" "$S2/jq"; chmod +x "$S2/jq"
chk "a non-executable jq file is skipped ([ -x ])"           '[ "$(printf "{\"a\":\"x\"}" | PATH="$SHIM:$NX:$B:/usr/bin:/bin" jq -r .a)" = x ]'
chk "a DIRECTORY named jq is skipped ([ -f ])"               '[ "$(printf "{\"a\":\"x\"}" | PATH="$SHIM:$DJ:$B:/usr/bin:/bin" jq -r .a)" = x ]'
chk "jq.exe is a candidate (native Windows name)"           'r="$(PATH="$SHIM:$XE:$E" A2A_JQ_SHIM_WHICH=1 "$BASH_ABS" "$SHIM/jq")"; { [ "$r" = "real=$XE/jq.exe mode=auto" ] || [ "$r" = "real=$XE/jq mode=auto" ]; }   # MSYS resolves a bare "jq" to jq.exe'
chk "a PATH entry with spaces works"                        'r="$(PATH="$SHIM:$SP:$E" A2A_JQ_SHIM_WHICH=1 "$BASH_ABS" "$SHIM/jq")"; [ "$r" = "real=$SP/jq mode=auto" ] && [ "$(printf "{\"a\":\"x\"}" | PATH="$SHIM:$SP:/usr/bin:/bin" jq -r .a | hexout)" = "780a" ]'
[ -L "$L/jq" ] && chk "a symlink to the shim never resolves to the shim itself" 'r="$(PATH="$L:$SHIM:$B:/usr/bin:/bin" A2A_JQ_SHIM_WHICH=1 jq)"; [ "$r" = "real=$B/jq mode=auto" ]'
chk "the diagnostics show the cached mode"                  'r="$(PATH="$SHIM:$B:$E" A2A_JQ_SHIM_MODE=binary A2A_JQ_SHIM_WHICH=1 "$BASH_ABS" "$SHIM/jq")"; [ "$r" = "real=$B/jq mode=binary" ]'
# portable hang guard (no GNU timeout on macOS): run in the background, kill it if it is still alive after 10 s
( printf "{\"a\":\"x\"}" | PATH="$SHIM:$S2:$B:/usr/bin:/bin" jq -r .a > "$TMP/two.out" 2>&1; echo $? > "$TMP/two.rc" ) & G=$!
n=0; while kill -0 "$G" 2>/dev/null && [ "$n" -lt 50 ]; do sleep 0.2; n=$((n + 1)); done
if kill -0 "$G" 2>/dev/null; then kill -9 "$G" 2>/dev/null; HUNG=1; else HUNG=0; fi
chk "TWO copies of the shim on PATH: it returns at once (no runaway nesting; killed after 10 s otherwise)" '[ "$HUNG" = 0 ]'
chk "... the second copy is SKIPPED: the first real jq answers, exit 0, LF only" '[ "$(cat "$TMP/two.rc" 2>/dev/null)" = 0 ] && [ "$(hexout < "$TMP/two.out")" = "780a" ]'
S3="$TMP/third-shim"; S4="$TMP/fourth-shim"; mkdir -p "$S3" "$S4"; cp "$SHIM/jq" "$S3/jq"; cp "$SHIM/jq" "$S4/jq"; chmod +x "$S3/jq" "$S4/jq"
( printf "{\"a\":\"x\"}" | PATH="$SHIM:$S2:$S3:$S4:$B:/usr/bin:/bin" jq -r .a > "$TMP/four.out" 2>&1; echo $? > "$TMP/four.rc" ) & G=$!
n=0; while kill -0 "$G" 2>/dev/null && [ "$n" -lt 50 ]; do sleep 0.2; n=$((n + 1)); done
if kill -0 "$G" 2>/dev/null; then kill -9 "$G" 2>/dev/null; HUNG=1; else HUNG=0; fi
chk "FOUR copies of the shim on PATH: no recursion (every earlier copy is remembered), real jq answers" '[ "$HUNG" = 0 ] && [ "$(cat "$TMP/four.rc" 2>/dev/null)" = 0 ] && [ "$(hexout < "$TMP/four.out")" = "780a" ]'
chk "four copies and NO real jq: exit 127, never a loop"      'out="$(PATH="$SHIM:$S2:$S3:$S4:$E" "$BASH_ABS" "$SHIM/jq" -n 1 2>&1)"; [ $? -eq 127 ]'
chk "two copies and NO real jq: exit 127, never a loop"       'out="$(PATH="$SHIM:$S2:$E" "$BASH_ABS" "$SHIM/jq" -n 1 2>&1)"; [ $? -eq 127 ]'
echo "-- CRs that are data survive --"
chk "strip mode removes only the CR before the line feed (embedded CR kept)" '[ "$(printf "{\"a\":\"one\\\\rtwo\"}" | PATH="$SHIM:$O:/usr/bin:/bin" jq -r .a | hexout)" = "6f6e650d74776f0a" ]'
chk "binary mode keeps an embedded CR too"                    '[ "$(printf "{\"a\":\"one\\\\rtwo\"}" | PATH="$SHIM:$B:/usr/bin:/bin" jq -r .a | hexout)" = "6f6e650d74776f0a" ]'
chk "strip mode passes an UNTERMINATED last line byte for byte (a data CR at the very end survives)" '[ "$(printf "{\"a\":\"x\\\\r\"}" | PATH="$SHIM:$O:/usr/bin:/bin" jq -j .a | od -An -tx1 | tr -d " ")" = "$(printf "{\"a\":\"x\\\\r\"}" | "$O/jq" -j .a | od -An -tx1 | tr -d " ")" ]'
# an old jq (rejects -b) that already writes plain LF: no CR to strip, every byte must survive (a shim that always drops the last char of a line would not)
L="$TMP/lf-only"; mkdir -p "$L"; cat > "$L/jq" <<SH
#!/bin/bash
for a in "\$@"; do [ "\$a" = -b ] && { echo "jq: Unknown option: -b" >&2; exit 2; }; done
exec "$REALJQ" "\$@"
SH
chmod +x "$L/jq"
chk "strip mode on an LF-only jq: lines ending in plain LF are untouched (two lines, no CR)" '[ "$(printf "{\"a\":\"ab\",\"b\":\"cd\"}" | PATH="$SHIM:$L:/usr/bin:/bin" jq -r ".a, .b" | hexout)" = "61620a63640a" ]'
chk "strip mode keeps the exit status" 'printf "{}" | PATH="$SHIM:$O:/usr/bin:/bin" jq -e .missing >/dev/null 2>&1; [ $? -eq 1 ]'
chk "the guard does not leak into the caller (a second call still works)" '[ "$(printf "{\"a\":\"x\"}" | PATH="$SHIM:$B:/usr/bin:/bin" jq -r .a)" = x ]'
chk "the shim file has LF line endings and is executable"    '! grep -q "$(printf "\r")" "$SHIM/jq" && [ -x "$SHIM/jq" ]'

echo; if [ "$FAIL" -eq 0 ]; then echo "ALL PASSED"; else echo "FAILURES PRESENT"; fi
exit "$FAIL"
