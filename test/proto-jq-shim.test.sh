#!/bin/bash
# proto-jq-shim.test.sh — the PROTOTYPE jq PATH shim (proto-shim/jq) against fake native jq builds: one that writes CRLF unless -b (jq >= 1.7 on Windows),
# one that rejects -b (older jq). Output bytes, stdin, exit codes and self-recursion. Hermetic; bash 3.2 compatible.
set -uo pipefail
FAIL=0
pass() { printf '  PASS %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1"; FAIL=1; }
chk()  { if eval "$2"; then pass "$1"; else fail "$1 — [$2]"; fi; }
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; SHIM="$REPO/proto-shim"
REALJQ="$(command -v jq)" || { echo "SKIP: no jq on this host"; exit 0; }
TMP="$(mktemp -d "${TMPDIR:-/tmp}/jqshim.XXXXXX")"; trap 'rm -rf "$TMP"' EXIT
B="$TMP/binary-capable"; O="$TMP/old"; E="$TMP/empty"; mkdir -p "$B" "$O" "$E"
# jq >= 1.7 on Windows: CRLF output unless -b is given
cat > "$B/jq" <<SH
#!/bin/bash
echo "\$*" >> "$TMP/calls.B"
if [ "\${1:-}" = -b ]; then shift; exec "$REALJQ" "\$@"; fi
"$REALJQ" "\$@" | sed 's/\$/\r/'; exit \${PIPESTATUS[0]}
SH
# an older jq: rejects -b like jq 1.6 ("Unknown option"), always CRLF
cat > "$O/jq" <<SH
#!/bin/bash
for a in "\$@"; do [ "\$a" = -b ] && { echo "jq: Unknown option: -b" >&2; exit 2; }; done
"$REALJQ" "\$@" | sed 's/\$/\r/'; exit \${PIPESTATUS[0]}
SH
chmod +x "$B/jq" "$O/jq"
ln -s "$(command -v bash)" "$E/bash"   # PATH for the no-jq cases: bash (for the shim's #!/usr/bin/env bash) and NOTHING else
hexout() { od -An -c | tr -s ' ' | sed 's/^ //'; }

echo "── a jq that needs -b (Windows jq >= 1.7) ──"
chk "the fake really writes CRLF without -b"                '[ "$(printf "{\"a\":\"x\"}" | "$B/jq" -r .a | hexout)" = "x \\r \\n" ]'
chk "through the shim: LF only (x \\n)"                      '[ "$(printf "{\"a\":\"x\"}" | PATH="$SHIM:$B:/usr/bin:/bin" jq -r .a | hexout)" = "x \\n" ]'
chk "the shim passes -b to the real jq"                     'grep -q "^-b -r .a$" "$TMP/calls.B"'
chk "stdin is passed through (multi-line input)"            '[ "$(printf "{\"a\":1}\n{\"a\":2}\n" | PATH="$SHIM:$B:/usr/bin:/bin" jq -c .a | tr "\n" ,)" = "1,2," ]'
chk "exit status preserved (-e on null -> 1)"               'printf "{}" | PATH="$SHIM:$B:/usr/bin:/bin" jq -e .missing >/dev/null 2>&1; [ $? -eq 1 ]'
chk "exit status preserved (parse error -> non-zero, stderr kept)" 'out="$(printf "{bad" | PATH="$SHIM:$B:/usr/bin:/bin" jq . 2>&1 >/dev/null)"; rc=$?; [ $rc -ne 0 ] && [ -n "$out" ]'
chk "inside \$(...) comparisons work (what the hooks do)"   '[ "$(printf "{\"a\":\"x\"}" | PATH="$SHIM:$B:/usr/bin:/bin" jq -r .a)" = x ]'
chk "A2A_JQ_SHIM_MODE=binary skips the per-call probe"      ': > "$TMP/calls.B"; printf "{}" | A2A_JQ_SHIM_MODE=binary PATH="$SHIM:$B:/usr/bin:/bin" jq -c . >/dev/null; [ "$(wc -l < "$TMP/calls.B" | tr -d " ")" = 1 ]'

echo "── a jq without -b (older): CR stripped, exit codes kept ──"
chk "through the shim: LF only"                              '[ "$(printf "{\"a\":\"x\"}" | PATH="$SHIM:$O:/usr/bin:/bin" jq -r .a | hexout)" = "x \\n" ]'
chk "exit status preserved through the strip pipe (-e -> 1)" 'printf "{}" | PATH="$SHIM:$O:/usr/bin:/bin" jq -e .missing >/dev/null 2>&1; [ $? -eq 1 ]'
chk "parse error still non-zero through the strip pipe"      'printf "{bad" | PATH="$SHIM:$O:/usr/bin:/bin" jq . >/dev/null 2>&1; [ $? -ne 0 ]'

echo "── resolution ──"
chk "no real jq on PATH: exit 127 with the install hint"    'out="$(PATH="$SHIM:$E" "$SHIM/jq" -n 1 2>&1)"; rc=$?; [ $rc -eq 127 ] && printf "%s" "$out" | grep -q "jq shim: no real jq on PATH" && printf "%s" "$out" | grep -q "winget install --id jqlang.jq"'
chk "the shim never resolves to itself (shim dir listed twice)" 'out="$(PATH="$SHIM:$SHIM:$E" "$SHIM/jq" -n 1 2>&1)"; [ $? -eq 127 ] && printf "%s" "$out" | grep -q "jq shim: no real jq"'
chk "the first real jq after the shim wins"                  ': > "$TMP/calls.B"; PATH="$SHIM:$B:$O:/usr/bin:/bin" jq -n 1 >/dev/null; grep -q "^-b -n 1$" "$TMP/calls.B"'
chk "the shim file has LF line endings and is executable"    '! grep -q "$(printf "\r")" "$SHIM/jq" && [ -x "$SHIM/jq" ]'

echo; if [ "$FAIL" -eq 0 ]; then echo "ALL PASSED"; else echo "FAILURES PRESENT"; fi
exit "$FAIL"
