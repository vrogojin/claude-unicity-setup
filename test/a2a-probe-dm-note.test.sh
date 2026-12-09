#!/bin/bash
# Hermetic test: `a2a.sh dm` ends with the loud "legacy DM never wakes" note, and `a2a.sh probe <peer>` is the one-command peer check
# (resolved npub/hex vs registry, relay result, echo, ONE verdict line). TEAM_SPHERE_HELPER is a FAKE helper (no relay, no SDK, no network);
# FAKE_ECHO=1 makes check-messages return the probe body (a peer that echoed), FAKE_RC makes send-dm fail like the real helper's exit codes.
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
A2A="$REPO/claude_conf/hooks/a2a.sh"
REG="$REPO/claude_conf/hooks/agent-registry.sh"
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "  PASS: $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL: $1"; }
has() { printf '%s' "$1" | grep -qF -- "$2"; }

SBX="$(mktemp -d)"; trap 'rm -rf "$SBX"' EXIT
mkdir -p "$SBX/proj/.claude/agent" "$SBX/coord"
echo '{"npub":"npub1selfselfselfselfselfselfselfselfselfselfselfselfselfselfsel"}' > "$SBX/proj/.claude/agent/identity.json"
echo '{}' > "$SBX/proj/.claude/agent/config.json"

cat > "$SBX/fake-helper.mjs" <<'EOF'
import { readFileSync, writeFileSync } from 'node:fs';
const sent = process.env.FAKE_SENT;
if (process.argv[2] === 'send-dm') {
  writeFileSync(sent, readFileSync(0, 'utf-8'));
  const rc = parseInt(process.env.FAKE_RC || '0', 10); const ev = 'cd'.repeat(32);
  console.log(JSON.stringify({ status: rc === 0 ? 'sent' : 'rejected', event_id: ev, reason: 'blocked', relay_confirmed: rc === 0 }));
  process.exit(rc);
}
if (process.argv[2] === 'check-messages') {
  let body = ''; try { body = readFileSync(sent, 'utf-8'); } catch {}
  console.log(JSON.stringify({ messages: process.env.FAKE_ECHO === '1' ? [{ id: 'm1', body }] : [] }));
  process.exit(0);
}
process.exit(0);
EOF

export CLAUDE_PROJECT_DIR="$SBX/proj" COORD_ROOT="$SBX/coord" TEAM_SPHERE_HELPER="$SBX/fake-helper.mjs" \
  TEAM_IDENTITY_FILE="$SBX/proj/.claude/agent/identity.json" AGENT_REGISTRY_FILE="$SBX/registry.json" TEAM_SELF_NAME="test-self" \
  FAKE_SENT="$SBX/sent" A2A_PROBE_POLL=1
HEX="$(printf 'ab%.0s' $(seq 32))"

echo "== dm: loud legacy note =="
OUT="$(bash "$A2A" dm "$HEX" hello --no-intro 2>&1)"; rc=$?
if [ "$rc" = 0 ] && has "$OUT" 'legacy DM: never wakes the recipient, parks for its owner; no delivery receipt' && has "$OUT" 'a2a-send --thread/--reply-to or --new-thread'; then ok "dm prints the legacy-DM note"; else bad "dm note missing (rc=$rc): $OUT"; fi
OUT="$(FAKE_RC=3 bash "$A2A" dm "$HEX" hello --no-intro 2>&1)"
if ! has "$OUT" 'legacy DM: never wakes'; then ok "no wake note on a failed send"; else bad "note printed although nothing was sent"; fi

echo "== probe: unknown peer, no echo =="
OUT="$(bash "$A2A" probe "$HEX" --timeout 2 2>&1)"; rc=$?
if [ "$rc" = 2 ] && has "$OUT" "resolved     $HEX" && has "$OUT" "hex pubkey   $HEX" && has "$OUT" 'NOT in the local registry' && has "$OUT" 'VERDICT: peer unreachable: no daemon echoed; likely stale/wrong npub or daemon down'; then ok "unreachable verdict, registry miss named"; else bad "probe no-echo output wrong (rc=$rc): $OUT"; fi

echo "== probe: echo =="
OUT="$(FAKE_ECHO=1 bash "$A2A" probe "$HEX" --timeout 3 2>&1)"; rc=$?
if [ "$rc" = 0 ] && has "$OUT" 'VERDICT: peer reachable: it echoed the probe' && has "$OUT" 'does NOT prove the peer did'; then ok "reachable verdict"; else bad "probe echo output wrong (rc=$rc): $OUT"; fi

echo "== probe: registry entry shown =="
bash "$REG" authorize "$HEX" chat --owner >/dev/null 2>&1
OUT="$(FAKE_ECHO=1 bash "$A2A" probe "$HEX" --timeout 3 2>&1)"
if has "$OUT" 'registry     authorized'; then ok "registry status printed"; else bad "registry line missing: $OUT"; fi

echo "== probe: relay refusal and invalid target =="
OUT="$(FAKE_RC=3 bash "$A2A" probe "$HEX" --timeout 2 2>&1)"; rc=$?
if [ "$rc" = 1 ] && has "$OUT" 'REJECTED by relay' && has "$OUT" 'VERDICT: probe not sent'; then ok "refused send is never 'unreachable'"; else bad "refusal output wrong (rc=$rc): $OUT"; fi
OUT="$(bash "$A2A" probe npub1notavalidnpub --timeout 1 2>&1)"
if has "$OUT" 'not decodable'; then ok "undecodable npub is flagged"; else bad "bad npub not flagged: $OUT"; fi

echo "== skill + docs carry the trigger and the decision tree =="
SK="$REPO/claude_conf/skills/a2a/SKILL.md"
if head -4 "$SK" | grep -qi 'not waking' && head -4 "$SK" | grep -qi 'read A2A messages'; then ok "skill description triggers on 'not waking' / 'read A2A messages'"; else bad "skill description lacks the triggers"; fi
if grep -q '^## Receiving messages' "$SK" && grep -q 'a2a-session.mjs' "$SK" && grep -q 'a2a.sh probe' "$SK" && grep -q 'Receiving messages in an interactive session' "$REPO/docs/a2a-bridge.md"; then ok "skill section + canonical doc present"; else bad "receiving section missing"; fi

echo
echo "a2a-probe-dm-note: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
