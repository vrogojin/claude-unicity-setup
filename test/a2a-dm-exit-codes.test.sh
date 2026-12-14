#!/bin/bash
# Hermetic test: every shell caller of `sphere-helper send-dm` treats the helper's exit codes correctly and SAYS which failure it was.
#   0 = relay accepted the exact event -> "sent"      3 = relay rejected -> never "sent", "REJECTED"
#   2 = submitted, relay NOT confirmed -> never "sent", "NOT confirmed" + do-not-blindly-resend      other = transport failure
# TEAM_SPHERE_HELPER points at a FAKE helper (exit code + JSON from env); no relay, no SDK, no network.
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
A2A="$REPO/claude_conf/hooks/a2a.sh"
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "  PASS: $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL: $1"; }

SBX="$(mktemp -d)"; trap 'rm -rf "$SBX"' EXIT
mkdir -p "$SBX/proj/.claude/agent" "$SBX/coord"

cat > "$SBX/fake-helper.mjs" <<'EOF'
import { readFileSync } from 'node:fs';
if (process.argv[2] === 'send-dm') {
  readFileSync(0, 'utf-8');
  const rc = parseInt(process.env.FAKE_RC || '0', 10); const ev = 'cd'.repeat(32);
  if (rc === 0) console.log(JSON.stringify({ status: 'sent', outcome: 'accepted', evidence: 'ok', event_id: ev, relay_confirmed: true }));
  else if (rc === 3) console.log(JSON.stringify({ status: 'rejected', outcome: 'rejected', event_id: ev, reason: 'blocked: not on allow-list', relay_confirmed: false }));
  else if (rc === 2) console.log(JSON.stringify({ status: 'unconfirmed', outcome: 'unknown', event_id: ev, reason: 'timeout', relay_confirmed: false }));
  process.exit(rc);
}
process.exit(0);
EOF

export CLAUDE_PROJECT_DIR="$SBX/proj" COORD_ROOT="$SBX/coord" \
  TEAM_SPHERE_HELPER="$SBX/fake-helper.mjs" \
  TEAM_IDENTITY_FILE="$SBX/proj/.claude/agent/identity.json" \
  AGENT_REGISTRY_FILE="$SBX/registry.json" TEAM_SELF_NAME="test-self"
PEER="$(node "$REPO/test/lib/gen-nostr-key.mjs" npub)"   # generated per run

echo "== a2a dm: exit-code handling =="
OUT="$(FAKE_RC=0 bash "$A2A" dm "$PEER" hello --no-intro 2>&1)"; rc=$?
if [ "$rc" = 0 ] && printf '%s' "$OUT" | grep -q '^sent' && printf '%s' "$OUT" | grep -q 'relay accepted' && printf '%s' "$OUT" | grep -q 'cdcdcdcdcdcdcdcd'; then ok "rc 0: sent, relay accepted, event id shown"; else bad "rc 0 output wrong (rc=$rc): $OUT"; fi

OUT="$(FAKE_RC=3 bash "$A2A" dm "$PEER" hello --no-intro 2>&1)"; rc=$?
if [ "$rc" != 0 ] && ! printf '%s' "$OUT" | grep -q '^sent' && printf '%s' "$OUT" | grep -q 'REJECTED by relay' && printf '%s' "$OUT" | grep -q 'allow-list'; then ok "rc 3: failure, never 'sent', says REJECTED with the relay reason"; else bad "rc 3 output wrong (rc=$rc): $OUT"; fi

OUT="$(FAKE_RC=2 bash "$A2A" dm "$PEER" hello --no-intro 2>&1)"; rc=$?
if [ "$rc" != 0 ] && ! printf '%s' "$OUT" | grep -q '^sent' && printf '%s' "$OUT" | grep -q 'relay NOT confirmed' && printf '%s' "$OUT" | grep -qi 'blindly re-send'; then ok "rc 2: failure, never 'sent', says submitted/not confirmed + do not blindly re-send"; else bad "rc 2 output wrong (rc=$rc): $OUT"; fi

OUT="$(FAKE_RC=1 bash "$A2A" dm "$PEER" hello --no-intro 2>&1)"; rc=$?
if [ "$rc" != 0 ] && ! printf '%s' "$OUT" | grep -q '^sent' && printf '%s' "$OUT" | grep -q 'send failed (transport)'; then ok "rc 1: transport failure"; else bad "rc 1 output wrong (rc=$rc): $OUT"; fi

echo "== shared verdict function =="
( . "$REPO/claude_conf/hooks/team-coord.sh" 2>/dev/null
  J='{"event_id":"'"$(printf 'ab%.0s' $(seq 32))"'","reason":"blocked: x\ny"}'
  a="$(_tc_dm_verdict 0 "$J")"; b="$(_tc_dm_verdict 3 "$J")"; c="$(_tc_dm_verdict 2 "$J")"; d="$(_tc_dm_verdict 1 '')"
  case "$a" in "relay accepted (event abababababababab...)") echo OK_A;; *) echo "BAD_A $a";; esac
  case "$b" in "REJECTED by relay: blocked: x y"*) echo OK_B;; *) echo "BAD_B $b";; esac
  case "$c" in "submitted, relay NOT confirmed"*) echo OK_C;; *) echo "BAD_C $c";; esac
  [ "$d" = "send failed (transport)" ] && echo OK_D || echo "BAD_D $d" ) > "$SBX/verdict.out" 2>&1
for k in A B C D; do if grep -q "^OK_$k" "$SBX/verdict.out"; then ok "_tc_dm_verdict case $k"; else bad "_tc_dm_verdict case $k: $(grep BAD_$k "$SBX/verdict.out" || cat "$SBX/verdict.out")"; fi; done

echo
echo "a2a-dm-exit-codes: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
