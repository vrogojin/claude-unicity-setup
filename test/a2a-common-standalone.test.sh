#!/bin/bash
# Seam S6 contract: the A2A hooks need only a2a-common.sh (transport-helper path + outbound guard),
# NOT the team engine. Copies the hooks into a temp dir, DELETES team-coord.sh and remote-coord.sh,
# and checks the helper-only A2A hooks still run, `a2a.sh dm` still sends through a fake helper
# (no relay, no network) and the outbound-guard contract is unchanged (a guard that does not pass,
# or an enabled+required guard that is missing, still blocks and nothing is sent).
set -uo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "  PASS: $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL: $1"; }

SBX="$(mktemp -d)"; trap 'rm -rf "$SBX"' EXIT
mkdir -p "$SBX/proj/.claude/agent" "$SBX/coord" "$SBX/home"
cp -R "$REPO/claude_conf/hooks" "$SBX/hooks"
rm -f "$SBX/hooks/team-coord.sh" "$SBX/hooks/remote-coord.sh"
[ -f "$SBX/hooks/a2a-common.sh" ] && ok "a2a-common.sh is shipped with the hooks" || bad "a2a-common.sh missing from claude_conf/hooks"
if [ ! -e "$SBX/hooks/team-coord.sh" ] && [ ! -e "$SBX/hooks/remote-coord.sh" ]; then ok "team-coord.sh and remote-coord.sh removed from the temp hooks"; else bad "could not remove team engine"; fi

cat > "$SBX/fake-helper.mjs" <<'JS'
import { readFileSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
if (argv[0] === 'send-dm') { writeFileSync(process.env.CAPTURE_FILE, readFileSync(0, 'utf-8')); console.log(JSON.stringify({ ok: true })); process.exit(0); }
process.exit(0);
JS

# The thread/identity/bridge CLIs live in lib/ next to the helper: point the helper path at the real lib.
export HOME="$SBX/home" CLAUDE_PROJECT_DIR="$SBX/proj" COORD_ROOT="$SBX/coord" \
  TEAM_SPHERE_HELPER="$REPO/lib/sphere-helper.mjs" \
  TEAM_IDENTITY_FILE="$SBX/proj/.claude/agent/identity.json" \
  AGENT_REGISTRY_FILE="$SBX/registry.json" TEAM_SELF_NAME="test-self"

echo "== helper-only A2A hooks without the team engine =="
out="$(bash "$SBX/hooks/a2a-thread.sh" list 2>&1)"; rc=$?
if [ "$rc" = 0 ]; then ok "a2a-thread.sh list resolves the helper and runs"; else bad "a2a-thread.sh list rc=$rc: $out"; fi
out="$(bash "$SBX/hooks/a2a-identity.sh" show 2>&1)"; rc=$?
case "$out" in
  *"cannot resolve sphere-helper"*|*"command not found"*) bad "a2a-identity.sh show: helper/function unresolved: $out";;
  *) ok "a2a-identity.sh show resolves the helper (rc=$rc: no identity bound in the empty sandbox is expected)";;
esac
out="$(bash "$SBX/hooks/a2a-bridge.sh" status 2>&1)"; rc=$?
case "$out" in
  *"cannot resolve sphere-helper"*|*"command not found"*) bad "a2a-bridge.sh status: helper/function unresolved: $out";;
  *) ok "a2a-bridge.sh status resolves the helper (rc=$rc)";;
esac

echo "== a2a.sh dm (target resolution still lives in remote-coord.sh: seam S7/S9, not this one) =="
PEER="npub1faketestpeer00000000000000000000000000000000000000000000000"
export TEAM_SPHERE_HELPER="$SBX/fake-helper.mjs"
CAPTURE_FILE="$SBX/cap0" bash "$SBX/hooks/a2a.sh" dm "$PEER" "no engine" --no-intro >/dev/null 2>&1; rc=$?
if [ "$rc" != 0 ] && [ ! -f "$SBX/cap0" ]; then ok "without the engine a2a.sh dm fails closed (rc=$rc), nothing sent"; else bad "a2a.sh dm without the engine rc=$rc sent=$([ -f "$SBX/cap0" ] && echo yes || echo no)"; fi

# Same hooks WITH the team engine restored: a2a.sh still sends through a2a-common.sh's guard + verdict.
cp "$REPO/claude_conf/hooks/team-coord.sh" "$REPO/claude_conf/hooks/remote-coord.sh" "$SBX/hooks/"
CAPTURE_FILE="$SBX/cap1" bash "$SBX/hooks/a2a.sh" dm "$PEER" "hello standalone" --no-intro >/dev/null 2>&1
if [ -f "$SBX/cap1" ] && [ "$(cat "$SBX/cap1")" = "hello standalone" ]; then ok "a2a.sh dm sends through the helper"; else bad "a2a.sh dm did not send (got: $(cat "$SBX/cap1" 2>/dev/null))"; fi

echo "== outbound-guard contract unchanged =="
printf '#!/bin/bash\necho "{\\"decision\\":\\"block\\"}"\n' > "$SBX/hooks/sif-guard.sh"
CAPTURE_FILE="$SBX/cap2" bash "$SBX/hooks/a2a.sh" dm "$PEER" "should be blocked" --no-intro >/dev/null 2>&1
if [ ! -f "$SBX/cap2" ]; then ok "a guard that does not pass blocks the send"; else bad "blocked message was SENT"; fi
rm -f "$SBX/hooks/sif-guard.sh"
SIF_ENABLED=true SIF_REQUIRED=true CAPTURE_FILE="$SBX/cap3" bash "$SBX/hooks/a2a.sh" dm "$PEER" "no guard installed" --no-intro >/dev/null 2>&1
if [ ! -f "$SBX/cap3" ]; then ok "missing guard with SIF enabled+required blocks the send"; else bad "message sent with required guard missing"; fi

echo "== moved functions are defined by a2a-common.sh alone =="
for fn in _tc_agent_dir team_identity_path _tc_sphere_helper _tc_sif_outbound_allows _tc_sif_required_enabled _tc_dm_verdict; do
  if bash -c ". '$SBX/hooks/a2a-common.sh' && type $fn >/dev/null 2>&1"; then ok "$fn"; else bad "$fn not defined by a2a-common.sh"; fi
done
echo "== a2a-common-standalone: $PASS pass / $FAIL fail =="
[ "$FAIL" = 0 ]
