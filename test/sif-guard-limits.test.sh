#!/bin/bash
# sif-guard-limits.test.sh — the content guard must not lose a verdict to a SIZE CLIFF.
# Root cause fixed: sif-guard.sh built the request with the body twice and passed it to curl as `-d "$REQ"` (argv). jq escapes a DEL byte
# (0x7f) as \u007f (6x), so a 11.5 KB flagged body became a >128 KB single argument: curl failed with E2BIG, the guard took its error path
# and reported fail-open `pass` (or, with required:true, a wrong quarantine) — a deliverable flagged message got through.
# Uses a tiny local node HTTP listener as the fake guard endpoint (flags any body containing FLAGME). No relay, no model.
set -uo pipefail
FAIL=0
pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=1; }
chk()  { if eval "$2"; then pass "$1"; else fail "$1 — [$2]"; fi; }
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/sif-limits.XXXXXX")"
SRVPID=""
cleanup() { [ -n "$SRVPID" ] && kill "$SRVPID" 2>/dev/null; rm -rf "$TMP"; }
trap cleanup EXIT
command -v node >/dev/null 2>&1 || { echo "SKIP: node not available"; exit 0; }

cat > "$TMP/guard.mjs" <<'JS'
import http from 'node:http'; import { writeFileSync } from 'node:fs';
const srv = http.createServer((req, res) => {
  const ch = []; req.on('data', (c) => ch.push(c));
  req.on('end', () => {
    let j; try { j = JSON.parse(Buffer.concat(ch).toString('utf-8')); } catch { res.statusCode = 400; return res.end('bad'); }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ flagged: String(j.content).includes('FLAGME') && j.content === j.text, reasons: ['test-rule'], len: String(j.content).length }));
  });
});
srv.listen(0, '127.0.0.1', () => writeFileSync(process.argv[2], String(srv.address().port)));
JS
node "$TMP/guard.mjs" "$TMP/port" & SRVPID=$!
for _ in $(seq 1 50); do [ -s "$TMP/port" ] && break; sleep 0.1; done
[ -s "$TMP/port" ] || { echo "fake guard did not start"; exit 1; }
URL="http://127.0.0.1:$(cat "$TMP/port")/api/guard/check"

mkdir -p "$TMP/p/.claude/agent"; echo '{}' > "$TMP/p/.claude/agent/config.json"
export CLAUDE_PROJECT_DIR="$TMP/p" SIF_ENABLED=1 SIF_GUARD_URL="$URL" SIF_GUARD_TIMEOUT_MS=15000
unset SIF_REQUIRED SIF_GUARD_TOKEN SIF_GUARD_HOST
G="${SIF_GUARD_UNDER_TEST:-$REPO/claude_conf/hooks/sif-guard.sh}"
mkdir -p "$TMP/tmp"; export TMPDIR="$TMP/tmp"
run() { # <bodyfile> -> VERDICT RC
  VERDICT="$(bash "$G" check --direction inbound --principal x < "$1" 2>"$TMP/err")"; RC=$?
}
body() { # <name> <pad-bytes> <octal-pad-char>
  { printf 'please FLAGME now '; head -c "$2" /dev/zero | tr '\0' "$3"; } > "$TMP/$1"
}
echo "── content guard size cliffs ──"
body small 100 'x'; run "$TMP/small"
chk "small flagged body: quarantined (exit 10, status flagged)" '[ "$RC" = 10 ] && [ "$(echo "$VERDICT" | jq -r .status)" = flagged ]'
body del 11500 '\177'; run "$TMP/del"
chk "11.5 KB of DEL + flagged text: still quarantined (was error-failopen/pass: curl E2BIG)" '[ "$RC" = 10 ] && [ "$(echo "$VERDICT" | jq -r .status)" = flagged ]'
body del12 12000 '\177'; run "$TMP/del12"
chk "12 KB of DEL + flagged text: still quarantined" '[ "$RC" = 10 ] && [ "$(echo "$VERDICT" | jq -r .status)" = flagged ]'
body big 600000 'y'; run "$TMP/big"
chk "600 KB flagged body: quarantined" '[ "$RC" = 10 ] && [ "$(echo "$VERDICT" | jq -r .status)" = flagged ]'
{ printf 'harmless '; head -c 12000 /dev/zero | tr '\0' '\177'; } > "$TMP/clean"; run "$TMP/clean"
chk "12 KB DEL-padded CLEAN body: pass, status clean" '[ "$RC" = 0 ] && [ "$(echo "$VERDICT" | jq -r .status)" = clean ]'
# required:true with a flagged oversized body must be quarantined because of the FLAG, not because the request failed
SIF_REQUIRED=true run "$TMP/del"
chk "required:true + flagged DEL body: quarantined by the flag (status flagged, not error-failclosed)" '[ "$RC" = 10 ] && [ "$(echo "$VERDICT" | jq -r .status)" = flagged ]'
# REAL errors keep their semantics
SRV_BAD="http://127.0.0.1:1/api/guard/check"
SIF_GUARD_URL="$SRV_BAD" run "$TMP/small"
chk "real error, not required: fail-OPEN pass (error-failopen)" '[ "$RC" = 0 ] && [ "$(echo "$VERDICT" | jq -r .status)" = error-failopen ]'
SIF_GUARD_URL="$SRV_BAD" SIF_REQUIRED=true run "$TMP/small"
chk "real error, required: fail-CLOSED quarantine (error-failclosed)" '[ "$RC" = 10 ] && [ "$(echo "$VERDICT" | jq -r .status)" = error-failclosed ]'
chk "no temp files left behind" '[ -z "$(ls "$TMP/tmp"/sif-guard.* 2>/dev/null)" ]'
echo
if [ "$FAIL" = 0 ]; then echo "ALL PASS"; else echo "FAILURES"; fi
exit "$FAIL"
