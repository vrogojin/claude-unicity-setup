#!/bin/bash
# a2a-hook-timestamp.test.sh - on-dm.sh / on-group-message.sh accept exactly the shared time module's shapes (unix SECONDS 0..4102444800 as plain digits, or a strict
# ISO-8601 with a zone) and reject everything else with exit 65: zero/negative/fractional/millisecond/out-of-range/non-numeric. No network, no identity.
set -uo pipefail
FAIL=0
pass() { printf '  PASS %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1"; FAIL=1; }
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/a2a-hts.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT
P="$TMP/project"; mkdir -p "$P/.claude/agent"; cp -r "$REPO/claude_conf/hooks" "$P/.claude/hooks"
printf '{"agent_nametag":"me","owner_npub":"","owner_nametag":"","group":{"relays":[]}}' > "$P/.claude/agent/config.json"
export CLAUDE_PROJECT_DIR="$P" AGENT_REGISTRY_FILE="$P/.claude/agent/agent-registry.json"
ID="$(printf 'a%.0s' $(seq 1 64))"

rc_of() { # <hook> <json> -> exit code
  printf '%s' "$2" | bash "$P/.claude/hooks/$1" >/dev/null 2>&1; echo $?
}
n=0
for hook in on-dm.sh on-group-message.sh; do
  for good in '"created_at":0' '"created_at":1700000000' '"created_at":4102444800' '"timestamp":"2026-12-23T10:00:00Z"' '"timestamp":"2026-12-23T10:00:00.123+02:00"'; do
    n=$((n + 1)); json="{\"id\":\"$(printf '%064x' "$n")\",\"from\":\"$ID\",\"to\":\"$ID\",\"body\":\"x\",$good}"
    rc="$(rc_of "$hook" "$json")"; if [ "$rc" != 65 ]; then pass "$hook accepts $good (rc=$rc)"; else fail "$hook rejected valid $good"; fi
  done
  for bad in '"created_at":4102444801' '"created_at":1798032457660' '"created_at":-5' '"created_at":1.5' '"created_at":"abc"' '"created_at":"1700000000.5"' '"timestamp":"yesterday"' '"timestamp":"2026-02-31"' '"timestamp":"2026-12-23 10:00:00"' '"timestamp":"2101-01-01T00:00:00Z"' '"timestamp":"2026-12-23T10:00:00+25:12"' '"timestamp":"2026-13-01T10:00:00Z"' '"created_at":"000123"'; do
    n=$((n + 1)); json="{\"id\":\"$(printf '%064x' "$n")\",\"from\":\"$ID\",\"to\":\"$ID\",\"body\":\"x\",$bad}"
    rc="$(rc_of "$hook" "$json")"; if [ "$rc" = 65 ]; then pass "$hook rejects $bad (65)"; else fail "$hook did not reject $bad (rc=$rc)"; fi
  done
done
exit $FAIL
