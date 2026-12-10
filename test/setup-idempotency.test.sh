#!/bin/bash
# Hermetic tests for setup.sh's idempotency / non-interactive / dry-run contract:
#   T1  bash -n clean
#   T2  --dry-run on a CONFIGURED project previews KEEPING the identity (not
#       regenerating it) and writes NOTHING anywhere in the project
#   T3  non-interactive re-run (--yes) on a configured project preserves the
#       identity byte-for-byte, every config value, unknown/extra config keys,
#       and hand-added daemon.json entries — and never prompts
#   T4  a second --yes run converges (config identical to after the first run)
#   T5  an explicit SETUP_* override changes exactly that one value
#   T6  FORCE_NEW_IDENTITY=1 --dry-run previews regeneration (faithful preview)
#       but still writes nothing
#   T7  fresh non-interactive install bootstraps: mints an identity, default
#       nametag, exits 0  [needs resolvable @unicitylabs/sphere-sdk — SKIP else]
#
# No network is touched: seeded group ids are non-placeholder (join skipped),
# SETUP_SKIP_VERIFY=1 skips the relay round-trip, docker is stubbed out, and
# HOME is sandboxed so the memory seed stays in the sandbox.
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
SETUP="$REPO/setup.sh"
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "  PASS: $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL: $1"; }
check() { if eval "$1"; then ok "$2"; else bad "$2"; fi }

SBX="$(mktemp -d)"; trap 'rm -rf "$SBX"' EXIT
export HOME="$SBX/home"; mkdir -p "$HOME"

# Stub docker so deploy_serena_mcp fails fast without touching host images/volumes.
mkdir -p "$SBX/bin"
printf '#!/bin/sh\nexit 1\n' > "$SBX/bin/docker"; chmod +x "$SBX/bin/docker"
export PATH="$SBX/bin:$PATH"

# Never hit the relay from tests.
export SETUP_SKIP_VERIFY=1

SDK_OK=true
( cd "$REPO/lib" && node -e "require.resolve('@unicitylabs/sphere-sdk')" ) >/dev/null 2>&1 || SDK_OK=false

seed_configured() { # $1 = project dir
  local p="$1"
  mkdir -p "$p/.git" "$p/.claude/agent"
  cat > "$p/.claude/agent/identity.json" <<'EOF'
{"created_at":"2026-01-01T00:00:00Z","mnemonic":"seed seed seed","public_key":"deadbeef","npub":"npub1seededagent","nsec":"nsec1seededsecret","derivation_path":"m/44'/0'/0'/0/0","nametag":"seeded-agent"}
EOF
  chmod 600 "$p/.claude/agent/identity.json"
  cat > "$p/.claude/agent/config.json" <<EOF
{
  "agent_nametag": "seeded-agent",
  "owner_npub": "npub1owner",
  "owner_nametag": "boss",
  "notification_url": "https://ntfy.sh/seeded-topic",
  "network": "testnet",
  "group": {"name": "UNICITY_DEV_AGENTS", "id": "realgroup123", "relays": ["wss://custom.relay.example"]},
  "transport": {"helper_path": "/old/clone/lib/sphere-helper.mjs"},
  "dep_tracking": {"enabled": true, "selected_deps": ["sphere-sdk"]},
  "custom_key": "KEEPME"
}
EOF
  cat > "$p/.claude/agent/daemon.json" <<EOF
{
  "relays": ["wss://custom.relay.example"],
  "subscriptions": {
    "groups": [{"id": "realgroup123", "name": "UNICITY_DEV_AGENTS"}],
    "dm_contacts": ["npub1owner", "npub1extracontact"]
  },
  "hooks": {"on_dm": ".claude/hooks/on-dm.sh", "on_group_message": ".claude/hooks/on-group-message.sh", "custom_hook": "keep.sh"}
}
EOF
}

echo "== T1: bash -n =="
check "bash -n '$SETUP' 2>/dev/null" "setup.sh parses clean (bash -n)"

echo "== T2: --dry-run on configured project is faithful + writes nothing =="
P2="$SBX/proj2"; seed_configured "$P2"
cp -a "$P2" "$SBX/proj2.before"
OUT2="$(bash "$SETUP" "$P2" --dry-run </dev/null 2>&1)"; RC2=$?
check "[ $RC2 -eq 0 ]" "dry-run exits 0"
check "grep -q 'Keeping existing identity' <<< \"\$OUT2\"" "dry-run previews KEEPING the existing identity"
check "! grep -q 'Generating identity' <<< \"\$OUT2\"" "dry-run does NOT preview minting a new identity"
check "! grep -q '\[Y/n\]' <<< \"\$OUT2\"" "dry-run (no TTY) asked no prompts"
check "diff -r '$P2' '$SBX/proj2.before' >/dev/null" "dry-run wrote nothing"

echo "== T3: non-interactive re-run preserves everything =="
P3="$SBX/proj3"; seed_configured "$P3"
cp "$P3/.claude/agent/identity.json" "$SBX/id3.before"
OUT3="$(bash "$SETUP" "$P3" --yes </dev/null 2>&1)"; RC3=$?
C3="$P3/.claude/agent/config.json"; D3="$P3/.claude/agent/daemon.json"
check "[ $RC3 -eq 0 ]" "non-interactive run exits 0"
check "cmp -s '$P3/.claude/agent/identity.json' '$SBX/id3.before'" "identity.json untouched byte-for-byte"
check "grep -q 'Keeping existing identity' <<< \"\$OUT3\"" "identity reported as kept"
check "! grep -q '\[Y/n\]' <<< \"\$OUT3\"" "no prompts were shown"
check "[ \"\$(jq -r .agent_nametag '$C3')\" = seeded-agent ]" "agent_nametag preserved"
check "[ \"\$(jq -r .owner_npub '$C3')\" = npub1owner ]" "owner_npub preserved"
check "[ \"\$(jq -r .owner_nametag '$C3')\" = boss ]" "owner_nametag preserved"
check "[ \"\$(jq -r .notification_url '$C3')\" = https://ntfy.sh/seeded-topic ]" "notification_url preserved"
check "[ \"\$(jq -r .network '$C3')\" = testnet ]" "network preserved"
check "[ \"\$(jq -r '.group.id' '$C3')\" = realgroup123 ]" "group id preserved (join skipped)"
check "[ \"\$(jq -r '.group.relays[0]' '$C3')\" = wss://custom.relay.example ]" "custom relay preserved (network unchanged)"
check "[ \"\$(jq -r .custom_key '$C3')\" = KEEPME ]" "unknown config key survives (deep-merge, not rebuild)"
check "[ \"\$(jq -c '.dep_tracking.selected_deps' '$C3')\" = '[\"sphere-sdk\"]' ]" "dep tracking preserved"
check "[ \"\$(jq -r '.transport.helper_path' '$C3')\" = '$REPO/lib/sphere-helper.mjs' ]" "helper_path refreshed to this clone (framework-owned)"
check "jq -e '.subscriptions.dm_contacts | index(\"npub1extracontact\")' '$D3' >/dev/null" "hand-added daemon dm_contact kept"
check "jq -e '.relays | index(\"wss://custom.relay.example\")' '$D3' >/dev/null" "daemon relay kept"
check "[ \"\$(jq -r '.hooks.custom_hook' '$D3')\" = keep.sh ]" "extra daemon hook key kept"

echo "== T3b: user-accumulated settings survive the framework refresh =="
P3B="$SBX/proj3b"; seed_configured "$P3B"
mkdir -p "$P3B/.claude"
echo '{"permissions":{"allow":["Bash(my-custom-tool:*)"]},"userScalar":true}' > "$P3B/.claude/settings.local.json"
echo '{"env":{"MY_CUSTOM_ENV":"keepme"}}' > "$P3B/.claude/settings.json"
bash "$SETUP" "$P3B" --yes </dev/null >/dev/null 2>&1
SL3B="$P3B/.claude/settings.local.json"; SJ3B="$P3B/.claude/settings.json"
check "jq -e '.permissions.allow | index(\"Bash(my-custom-tool:*)\")' '$SL3B' >/dev/null" "user permission approval survives refresh"
check "jq -e '.permissions.allow | index(\"WebSearch\")' '$SL3B' >/dev/null" "template permissions also present (union)"
check "[ \"\$(jq -r .userScalar '$SL3B')\" = true ]" "unknown settings.local.json key survives"
check "[ \"\$(jq -r '.env.MY_CUSTOM_ENV' '$SJ3B')\" = keepme ]" "user env key in settings.json survives"
check "jq -e '.hooks' '$SJ3B' >/dev/null" "template settings.json content deployed"

echo "== T3c: malformed settings values cannot clobber user data =="
P3C="$SBX/proj3c"; seed_configured "$P3C"
mkdir -p "$P3C/.claude"
# "deny" is a SCALAR (user typo) — the merge must not throw, and the custom
# allow entry + deny list + unknown key must survive the framework refresh.
echo '{"permissions":{"allow":["Bash(my-tool:*)"],"deny":"Bash(rm:*)","ask":["Bash(sudo:*)"]},"userScalar":42}' > "$P3C/.claude/settings.local.json"
echo '{"env":"not-an-object"}' > "$P3C/.claude/settings.json"
OUT3C="$(bash "$SETUP" "$P3C" --yes </dev/null 2>&1)"; RC3C=$?
SL3C="$P3C/.claude/settings.local.json"
check "[ $RC3C -eq 0 ]" "run with malformed settings exits 0"
check "jq -e 'type == \"object\"' '$SL3C' >/dev/null" "settings.local.json still valid JSON"
check "jq -e '.permissions.allow | index(\"Bash(my-tool:*)\")' '$SL3C' >/dev/null" "custom allow entry survives despite malformed sibling"
check "jq -e '.permissions.ask | index(\"Bash(sudo:*)\")' '$SL3C' >/dev/null" "ask list survives (union)"
check "[ \"\$(jq -r .userScalar '$SL3C')\" = 42 ]" "unknown key survives despite malformed values"
check "jq -e '.env | type == \"object\"' '$P3C/.claude/settings.json' >/dev/null" "scalar env coerced, settings.json valid"
check "! ls '$P3C/.claude/'*.tmp 2>/dev/null | grep -q tmp" "no leftover .tmp files"

echo "== T3d: deny/ask permission union + multi-relay + relay-without-network =="
P3D="$SBX/proj3d"; seed_configured "$P3D"
mkdir -p "$P3D/.claude"
echo '{"permissions":{"deny":["Bash(dd:*)"]}}' > "$P3D/.claude/settings.local.json"
# multi-relay config + NO network field: both must survive a --yes re-run.
jq 'del(.network) | .group.relays = ["wss://custom.relay.example","wss://second.relay.example"]' \
  "$P3D/.claude/agent/config.json" > "$P3D/.claude/agent/config.json.new" \
  && mv "$P3D/.claude/agent/config.json.new" "$P3D/.claude/agent/config.json"
bash "$SETUP" "$P3D" --yes </dev/null >/dev/null 2>&1
C3D="$P3D/.claude/agent/config.json"
check "jq -e '.permissions.deny | index(\"Bash(dd:*)\")' '$P3D/.claude/settings.local.json' >/dev/null" "user deny entry survives refresh"
check "[ \"\$(jq -c '.group.relays' '$C3D')\" = '[\"wss://custom.relay.example\",\"wss://second.relay.example\"]' ]" "multi-relay array preserved untruncated"
check "[ \"\$(jq -r '.group.relays[0]' '$C3D')\" = wss://custom.relay.example ]" "custom relay preserved even with no network field"

echo "== T3e: identity nametag fill converges =="
P3E="$SBX/proj3e"; seed_configured "$P3E"
# identity has NO nametag; config does — first run fills it (additive), second
# run must then be byte-for-byte untouched.
jq 'del(.nametag)' "$P3E/.claude/agent/identity.json" > "$P3E/.claude/agent/identity.json.new" \
  && mv "$P3E/.claude/agent/identity.json.new" "$P3E/.claude/agent/identity.json"
bash "$SETUP" "$P3E" --yes </dev/null >/dev/null 2>&1
check "[ \"\$(jq -r .nametag '$P3E/.claude/agent/identity.json')\" = seeded-agent ]" "missing identity nametag filled from config"
check "[ \"\$(jq -r .npub '$P3E/.claude/agent/identity.json')\" = npub1seededagent ]" "keypair untouched by the fill"
cp "$P3E/.claude/agent/identity.json" "$SBX/id3e.after1"
bash "$SETUP" "$P3E" --yes </dev/null >/dev/null 2>&1
check "cmp -s '$P3E/.claude/agent/identity.json' '$SBX/id3e.after1'" "identity byte-for-byte on the following run"

echo "== T4: second run converges (idempotent) =="
cp "$C3" "$SBX/cfg.after1"
bash "$SETUP" "$P3" --yes </dev/null >/dev/null 2>&1
check "[ \"\$(jq -S . '$C3')\" = \"\$(jq -S . '$SBX/cfg.after1')\" ]" "config.json identical after a second run"
check "cmp -s '$P3/.claude/agent/identity.json' '$SBX/id3.before'" "identity.json still untouched after a second run"

echo "== T5: explicit SETUP_* override changes exactly that value =="
SETUP_OWNER_NPUB="npub1newowner" bash "$SETUP" "$P3" --yes </dev/null >/dev/null 2>&1
check "[ \"\$(jq -r .owner_npub '$C3')\" = npub1newowner ]" "SETUP_OWNER_NPUB applied"
check "[ \"\$(jq -r .owner_nametag '$C3')\" = boss ]" "other values (owner_nametag) untouched"
check "cmp -s '$P3/.claude/agent/identity.json' '$SBX/id3.before'" "identity untouched by an override run"

echo "== T6: FORCE_NEW_IDENTITY=1 --dry-run previews regeneration, writes nothing =="
P6="$SBX/proj6"; seed_configured "$P6"
cp -a "$P6" "$SBX/proj6.before"
OUT6="$(FORCE_NEW_IDENTITY=1 bash "$SETUP" "$P6" --dry-run </dev/null 2>&1)"
check "grep -q 'FORCE_NEW_IDENTITY=1' <<< \"\$OUT6\"" "destructive intent surfaced loudly"
check "grep -q 'Generating identity' <<< \"\$OUT6\"" "dry-run faithfully previews the regeneration"
check "diff -r '$P6' '$SBX/proj6.before' >/dev/null" "still wrote nothing under --dry-run"

echo "== T7: fresh non-interactive install bootstraps =="
if [ "$SDK_OK" = "true" ]; then
  P7="$SBX/fresh-proj"
  mkdir -p "$P7/.git" "$P7/.claude/agent"
  # Seed ONLY a group id so Phase 7 skips the live join (keeps the test hermetic).
  echo '{"group":{"id":"pretendgroup456","name":"UNICITY_DEV_AGENTS"}}' > "$P7/.claude/agent/config.json"
  OUT7="$(bash "$SETUP" "$P7" --yes </dev/null 2>&1)"; RC7=$?
  I7="$P7/.claude/agent/identity.json"
  check "[ $RC7 -eq 0 ]" "fresh install exits 0"
  check "[ -f '$I7' ]" "identity.json created"
  check "[ -n \"\$(jq -r '.npub // empty' '$I7' 2>/dev/null)\" ]" "minted identity has an npub"
  check "[ \"\$(jq -r '.nametag' '$I7')\" = claude-fresh-proj ]" "default nametag stamped"
  check "grep -q 'Generating identity' <<< \"\$OUT7\"" "identity was minted (none existed)"
  check "! grep -q '\[Y/n\]' <<< \"\$OUT7\"" "no prompts during fresh non-interactive install"
else
  echo "  SKIP: @unicitylabs/sphere-sdk not resolvable — run npm install in $REPO"
fi

echo "== T8: a malformed daemon.json groups member does not hard-abort the upgrade =="
P8="$SBX/proj8"; seed_configured "$P8"
# Poison subscriptions.groups with a non-object member (a bare string) — must NOT
# throw in unique_by(.id) and abort the whole --yes upgrade; it is filtered out.
cat > "$P8/.claude/agent/daemon.json" <<'EOF'
{
  "relays": ["wss://custom.relay.example"],
  "subscriptions": {
    "groups": ["oops-a-bare-string", {"id": "realgroup123", "name": "UNICITY_DEV_AGENTS"}],
    "dm_contacts": ["npub1owner"]
  },
  "hooks": {"on_dm": ".claude/hooks/on-dm.sh"}
}
EOF
OUT8="$(bash "$SETUP" "$P8" --yes </dev/null 2>&1)"; RC8=$?
D8="$P8/.claude/agent/daemon.json"
check "[ $RC8 -eq 0 ]" "malformed groups member did not abort the upgrade (exit 0)"
check "! grep -q 'daemon.json merge failed' <<< \"\$OUT8\"" "no daemon.json merge-failed die was reached"
check "jq -e '.subscriptions.groups | index(\"oops-a-bare-string\")' '$D8' >/dev/null; [ \$? -ne 0 ]" "bare-string groups member filtered out"
check "jq -e '.subscriptions.groups | map(select(type==\"object\")) | any(.id == \"realgroup123\")' '$D8' >/dev/null" "valid group object preserved"

echo "== T9: a STRAY agent state file in the source tree never overwrites the project's live registry/identity =="
# setup.sh refuses to run from an installer under /tmp or $TMPDIR, so this copy lives next to the repo (removed on exit)
SRC9="$REPO/.setup-stray-test.$$"; mkdir -p "$SRC9"; trap 'rm -rf "$SBX" "$SRC9"' EXIT; cp "$REPO/setup.sh" "$SRC9/"; cp -r "$REPO/claude_conf" "$SRC9/claude_conf"; ln -s "$REPO/lib" "$SRC9/lib"; [ -e "$REPO/node_modules" ] && ln -s "$REPO/node_modules" "$SRC9/node_modules"
for f in agent-registry.json identity.json config.json daemon.json a2a-wake.json; do echo '{"STRAY":"must-never-reach-a-project"}' > "$SRC9/claude_conf/agent/$f"; done
P9="$SBX/proj9"; seed_configured "$P9"
echo '{"version":1,"enabled":true,"harness":"claude","workspace":"/home/real/ws"}' > "$P9/.claude/agent/a2a-wake.json"; WAKE9="$(cat "$P9/.claude/agent/a2a-wake.json")"
echo '{"version":1,"updated_at":"2026-12-01T00:00:00Z","agents":{"abc":{"status":"authorized","capabilities":["chat"]}}}' > "$P9/.claude/agent/agent-registry.json"
BEFORE9="$(cd "$P9/.claude/agent" && sha256sum identity.json agent-registry.json 2>/dev/null || shasum -a 256 identity.json agent-registry.json)"
OUT9="$(bash "$SRC9/setup.sh" "$P9" --yes </dev/null 2>&1)"; RC9=$?
AFTER9="$(cd "$P9/.claude/agent" && sha256sum identity.json agent-registry.json 2>/dev/null || shasum -a 256 identity.json agent-registry.json)"
check "[ $RC9 -eq 0 ]" "setup with a stray source state file exits 0"
check "[ \"\$BEFORE9\" = \"\$AFTER9\" ]" "identity.json and agent-registry.json are byte-identical after the upgrade"
check "! grep -q STRAY '$P9/.claude/agent/agent-registry.json' '$P9/.claude/agent/identity.json' '$P9/.claude/agent/config.json' '$P9/.claude/agent/daemon.json'" "no stray content reached any state file"
check "grep -q 'restored agent-registry.json' <<< \"\$OUT9\"" "the restore is announced (so the stray source file gets noticed)"
check "[ \"\$(cat '$P9/.claude/agent/a2a-wake.json')\" = \"\$WAKE9\" ]" "a project's a2a-wake.json is byte-identical (the stray source one never replaces it)"
P9B="$SBX/proj9b"; mkdir -p "$P9B/.git"; OUT9B="$(bash "$SRC9/setup.sh" "$P9B" --yes </dev/null 2>&1)"
check "[ ! -f '$P9B/.claude/agent/agent-registry.json' ] || ! grep -q STRAY '$P9B/.claude/agent/agent-registry.json'" "a project with NO registry does not get the stray one either"
check "[ ! -f '$P9B/.claude/agent/a2a-wake.json' ]" "a project with NO a2a-wake.json does not get the stray one"

echo "== T10: an ABORTED setup (read-only target file) still restores the project identity and leaves no secret snapshot =="
P10="$SBX/proj10"; seed_configured "$P10"; mkdir -p "$P10/.claude/hooks"; echo '# ro' > "$P10/.claude/hooks/notify.sh"; chmod 0444 "$P10/.claude/hooks/notify.sh"
ID10_BEFORE="$(cat "$P10/.claude/agent/identity.json")"; T10TMP="$SBX/tmp10"; mkdir -p "$T10TMP"
_ro="$SBX/ro-probe"; mkdir -p "$_ro/src" "$_ro/dst"; echo new > "$_ro/src/f"; echo old > "$_ro/dst/f"; chmod 0444 "$_ro/dst/f"
if [ "$(id -u)" = 0 ]; then echo "  SKIP T10 abort case (root can overwrite a 0444 file)"
elif cp -r "$_ro/src/." "$_ro/dst/" 2>/dev/null; then echo "  SKIP T10 abort case (this cp silently overwrites read-only files, e.g. busybox; GNU/BSD cp refuse)"
else
  OUT10="$(TMPDIR="$T10TMP" bash "$SRC9/setup.sh" "$P10" --yes </dev/null 2>&1)"; RC10=$?
  check "[ $RC10 -ne 0 ]" "setup aborts on the unwritable target file (rc=$RC10)"
  check "[ \"\$(cat '$P10/.claude/agent/identity.json')\" = \"\$ID10_BEFORE\" ]" "the project's identity.json is byte-identical after the abort"
  check "! grep -rq STRAY '$P10/.claude/agent/'" "no stray content left in the project's agent state after the abort"
  check "[ -z \"\$(ls -A '$T10TMP' | grep '^unicity-agent-state')\" ]" "no unicity-agent-state.* snapshot directory (it holds the nsec) is left in TMPDIR"
fi
chmod 0644 "$P10/.claude/hooks/notify.sh"
echo "== T11: the success path leaves no snapshot dir, and the snapshot is created 0700 =="
P11="$SBX/proj11"; seed_configured "$P11"; T11TMP="$SBX/tmp11"; mkdir -p "$T11TMP"
TMPDIR="$T11TMP" bash "$SRC9/setup.sh" "$P11" --yes </dev/null >/dev/null 2>&1; RC11=$?
check "[ $RC11 -eq 0 ]" "setup succeeds"
check "[ -z \"\$(ls -A '$T11TMP' | grep '^unicity-agent-state')\" ]" "no snapshot directory left after success"
grep -q 'umask 077; mktemp -d "${TMPDIR:-/tmp}/unicity-agent-state' "$REPO/setup.sh" && ok "snapshot dir is created under umask 077 (+ chmod 700)" || bad "snapshot dir creation is not 0700"

echo "== T12: a2a-wake disable fails CLOSED when ps cannot identify a live worker pid; enable refuses a workspace that contains a project =="
P12="$SBX/proj12"; seed_configured "$P12"; cp -r "$REPO/claude_conf/hooks" "$P12/.claude/hooks.t" 2>/dev/null
HK12="$REPO/claude_conf/hooks"; mkdir -p "$P12/.claude/agent/a2a" "$SBX/bin12"
printf '#!/bin/sh\nexit 1\n' > "$SBX/bin12/ps"; chmod +x "$SBX/bin12/ps"
echo '{"version":1,"enabled":true,"harness":"claude","workspace":"'"$SBX"'/ws12"}' > "$P12/.claude/agent/a2a-wake.json"
sleep 60 & SLP=$!
echo '{"pid":'"$SLP"'}' > "$P12/.claude/agent/a2a/worker-status.json"
OUT12="$(PATH="$SBX/bin12:$PATH" CLAUDE_PROJECT_DIR="$P12" bash "$HK12/a2a-wake.sh" disable 2>&1)"; RC12=$?
kill -0 "$SLP" 2>/dev/null; ALIVE12=$?; kill "$SLP" 2>/dev/null; wait "$SLP" 2>/dev/null
check "[ $RC12 -eq 3 ]" "disable exits 3 when the pid cannot be verified (rc=$RC12)"
check "grep -q 'cannot verify that pid' <<< \"\$OUT12\"" "the refusal says the pid cannot be verified"
check "[ $ALIVE12 -eq 0 ]" "the unverifiable pid was NOT signalled"
check "[ \"\$(jq -r .enabled '$P12/.claude/agent/a2a-wake.json')\" = true ]" "enabled=true is restored"
mkdir -p "$SBX/ws13/a/b/proj/.claude/agent" "$SBX/bin13"; echo '{}' > "$SBX/ws13/a/b/proj/.claude/agent/identity.json"
printf '#!/bin/sh\nexit 0\n' > "$SBX/bin13/claude"; chmod +x "$SBX/bin13/claude"
OUT13="$(PATH="$SBX/bin13:$PATH" CLAUDE_PROJECT_DIR="$P12" bash "$HK12/a2a-wake.sh" enable --harness claude --workspace "$SBX/ws13" --no-services 2>&1)"; RC13=$?
check "[ $RC13 -ne 0 ] && grep -q 'must not contain another project' <<< \"\$OUT13\"" "enable refuses a workspace with a project below it"

echo "== T12b: disable succeeds when the worker exits between the liveness check and ps; enable and the worker's check-workspace CLI give the same verdict =="
mkdir -p "$SBX/bin12b"; printf '#!/bin/sh\nsleep 2\nexit 1\n' > "$SBX/bin12b/ps"; chmod +x "$SBX/bin12b/ps"
echo '{"version":1,"enabled":true,"harness":"claude","workspace":"'"$SBX"'/ws12"}' > "$P12/.claude/agent/a2a-wake.json"
GONE12="$(sh -c 'sleep 1 >/dev/null 2>&1 & echo $!')"   # an orphan: reaped by init as soon as it exits (no zombie that kill -0 still sees)
echo '{"pid":'"$GONE12"'}' > "$P12/.claude/agent/a2a/worker-status.json"
OUT12B="$(PATH="$SBX/bin12b:$PATH" CLAUDE_PROJECT_DIR="$P12" bash "$HK12/a2a-wake.sh" disable 2>&1)"; RC12B=$?
check "[ $RC12B -eq 0 ]" "disable succeeds when the pid vanished while ps ran (rc=$RC12B)"
check "[ \"\$(jq -r .enabled '$P12/.claude/agent/a2a-wake.json')\" = false ]" "enabled=false stays (the rollback happened)"
mkdir -p "$SBX/home12" "$SBX/ded12" "$SBX/ws13/a/b/proj/sub"
for case12 in "ded12:allowed" "/:refused" "home12:refused" "proj12:refused" ".:refused" "ws13:refused" "ws13/a/b/proj/sub:refused"; do
  d="${case12%%:*}"; want="${case12##*:}"
  case "$d" in /*) w="$d";; .) w="$SBX";; *) w="$SBX/$d";; esac
  OUTE="$(HOME="$SBX/home12" PATH="$SBX/bin13:$PATH" CLAUDE_PROJECT_DIR="$P12" bash "$HK12/a2a-wake.sh" enable --harness claude --workspace "$w" --no-services 2>&1)"; ERC=$?
  # the refusal is the CLI's rule text (one implementation); an allowed workspace gets past the rules (the enable then writes the config)
  HOME="$SBX/home12" node "$REPO/lib/a2a-worker.mjs" check-workspace --project "$P12" --workspace "$w" >/dev/null 2>&1; CRC=$?
  if [ "$want" = allowed ]; then
    check "[ $CRC -eq 0 ] && grep -q '^wrote ' <<< \"\$OUTE\"" "workspace '$d': allowed by the CLI and by enable"
  else
    check "[ $CRC -eq 2 ] && [ $ERC -eq 2 ] && grep -q 'workspace rule' <<< \"\$OUTE\"" "workspace '$d': refused by the CLI (rc=$CRC) and by enable (rc=$ERC) with the rule text"
  fi
done

echo "== T13: an abort WHILE the agent-state snapshot is being taken never deletes the project's real state files =="
if [ "$(id -u)" = 0 ]; then echo "  SKIP: running as root (file modes are not enforced)"; else
SRC13="$REPO/.setup-snap-abort-test.$$"; mkdir -p "$SRC13"; cp "$REPO/setup.sh" "$SRC13/"; cp -r "$REPO/claude_conf" "$SRC13/claude_conf"; ln -s "$REPO/lib" "$SRC13/lib"; [ -e "$REPO/node_modules" ] && ln -s "$REPO/node_modules" "$SRC13/node_modules"
trap 'rm -rf "$SBX" "${SRC9:-}" "${SRC13:-}"' EXIT
P13="$SBX/proj13"; seed_configured "$P13"
echo '{"version":1,"updated_at":"2026-12-01T00:00:00Z","agents":{"abc":{"status":"authorized","capabilities":["chat"]}}}' > "$P13/.claude/agent/agent-registry.json"
echo '{"harness":"claude"}' > "$P13/.claude/agent/a2a-wake.json"
B13="$(cd "$P13/.claude/agent" && sha256sum identity.json agent-registry.json a2a-wake.json daemon.json 2>/dev/null || shasum -a 256 identity.json agent-registry.json a2a-wake.json daemon.json)"
chmod 000 "$P13/.claude/agent/config.json"        # the snapshot loop cannot read this one
TD13="$SBX/tmp13"; mkdir -p "$TD13"
OUT13="$(TMPDIR="$TD13" bash "$SRC13/setup.sh" "$P13" --yes </dev/null 2>&1)"; RC13=$?
chmod 600 "$P13/.claude/agent/config.json"
A13="$(cd "$P13/.claude/agent" && sha256sum identity.json agent-registry.json a2a-wake.json daemon.json 2>/dev/null || shasum -a 256 identity.json agent-registry.json a2a-wake.json daemon.json)"
check "[ $RC13 -ne 0 ]" "setup fails (it could not snapshot an unreadable state file)"
check "[ \"\$B13\" = \"\$A13\" ]" "identity, registry, wake config and daemon.json are all still there and byte-identical (nothing was 'removed as stray')"
check "[ -z \"\$(ls \"$TD13\" | grep unicity-agent-state)\" ]" "the partial snapshot (it holds secrets) was removed"
check "! grep -q 'removed stray' <<< \"\$OUT13\"" "no 'removed stray' warning"
fi

echo "== T14: setup refuses a jq that is too old for --rawfile =="
mkdir -p "$SBX/oldjq"; printf '#!/bin/sh\necho jq-1.5\n' > "$SBX/oldjq/jq"; chmod +x "$SBX/oldjq/jq"
P14="$SBX/proj14"; seed_configured "$P14"
OUT14="$(PATH="$SBX/oldjq:$PATH" bash "$SETUP" "$P14" --dry-run --yes </dev/null 2>&1)"; RC14=$?
check "[ $RC14 -ne 0 ] && grep -q 'too old' <<< \"\$OUT14\"" "jq 1.5 is rejected with a clear message"

echo "== T15: SETUP_SKIP_GROUP=1 / SETUP_SKIP_SERENA=1 (isolated installs, docs/codex-desktop-experimental.md step 2) =="
P15="$SBX/proj15"; mkdir -p "$P15/.git"
OUT15="$(SETUP_SKIP_GROUP=1 SETUP_SKIP_SERENA=1 SETUP_AGENT_NAMETAG=iso-agent SETUP_DEPS=none bash "$SETUP" "$P15" --yes </dev/null 2>&1)"; RC15=$?
check "grep -q 'Serena MCP skipped (SETUP_SKIP_SERENA=1)' <<< \"\$OUT15\"" "SETUP_SKIP_SERENA skips the Serena deploy"
check "[ ! -f '$P15/.mcp.json' ] || ! grep -q serena '$P15/.mcp.json'" "no Serena MCP config written"
if [ "$SDK_OK" = true ]; then
  check "[ $RC15 -eq 0 ] && grep -q 'Group join skipped (SETUP_SKIP_GROUP=1)' <<< \"\$OUT15\"" "SETUP_SKIP_GROUP skips the group join (setup still succeeds)"
  check "! grep -q 'Joining UNICITY_DEV_AGENTS' <<< \"\$OUT15\"" "no join attempted"
  check "jq -e '.group.id | startswith(\"unicity-dev-agents-\")' '$P15/.claude/agent/config.json' >/dev/null" "the group id stays a placeholder, so a later run without the flag joins"
fi

echo ""
echo "== setup-idempotency: $PASS passed, $FAIL failed =="
[ "$FAIL" -eq 0 ]
