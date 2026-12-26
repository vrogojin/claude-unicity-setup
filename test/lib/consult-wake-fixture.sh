# shared fixture for test/a2a-consult-wake.test.sh and test/a2a-consult-wake-faults.test.sh (sourced; defines the hermetic project, fake guard, helpers)
FAIL=0
pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=1; }
chk()  { if eval "$2"; then pass "$1"; else fail "$1 — [$2]"; fi; }

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/a2a-cwake.XXXXXX")"
STATE_DIRS=""
cleanup() { rm -rf "$TMP"; [ -n "${STATE_DIRS:-}" ] && rm -rf $STATE_DIRS; }
trap cleanup EXIT

hex() { printf '%02x%s' "$1" "$(printf 'e%.0s' $(seq 1 62))"; }   # distinct high-order bytes: id prefixes never collide
SELF="$(printf 'b%.0s' $(seq 1 64))"
CONSULTER="$(printf 'a%.0s' $(seq 1 63))1"
NOCONSULT="$(printf 'a%.0s' $(seq 1 63))2"
STRANGER="$(printf 'a%.0s' $(seq 1 63))3"
OFFLIST="$(printf 'a%.0s' $(seq 1 63))4"
CONSULTONLY="$(printf 'a%.0s' $(seq 1 63))5"
CHATPEER="$(printf 'a%.0s' $(seq 1 63))6"

P="$TMP/project"; L="$TMP/lib"
mkdir -p "$P/.claude/agent" "$L"
cp -r "$REPO/claude_conf/hooks" "$P/.claude/hooks"
for _m in a2a-inbox.mjs sphere-daemon.mjs a2a-identity.mjs a2a-bridge-lib.mjs a2a-binding.mjs a2a-safe-dir.mjs a2a-lock-core.mjs exit-flush.mjs a2a-platform.mjs a2a-hook-exec.mjs a2a-hook-env.mjs a2a-hook-term.mjs a2a-hook-run.mjs a2a-hook-release.mjs a2a-intake-sched.mjs a2a-thread.mjs a2a-thread-crypto.mjs; do cp "$REPO/lib/$_m" "$L/"; done
echo "// stub" > "$L/sphere-helper.mjs"
printf '{"public_key":"02%s"}' "$SELF" > "$P/.claude/agent/identity.json"
printf '{"agent_nametag":"me","owner_npub":"","owner_nametag":"","group":{"relays":["ws://127.0.0.1:1"]}}' > "$P/.claude/agent/config.json"
HK="$P/.claude/hooks"
SD="$(. "$HK/state-dir.sh" 2>/dev/null && printf '%s' "$STATE_DIR")"
rm -rf "$SD"; mkdir -p "$SD"; STATE_DIRS="$SD"
export CLAUDE_PROJECT_DIR="$P" AGENT_REGISTRY_FILE="$P/.claude/agent/agent-registry.json" TEAM_SPHERE_HELPER="$L/sphere-helper.mjs"

# jq fault injection: a PATH wrapper that exits 5 when the argv of a jq call contains $JQFAIL_PAT (unset = transparent)
mkdir -p "$TMP/fakebin"; REALJQ="$(command -v jq)"
cat > "$TMP/fakebin/jq" <<SH
#!/bin/bash
if [ -n "\${JQCOUNT:-}" ]; then
  n=\$(( \$(cat "\$JQCOUNT" 2>/dev/null || echo 0) + 1 )); echo "\$n" > "\$JQCOUNT"; echo "\$n \$*" | cut -c1-700 >> "\$JQCOUNT.all"
  if [ -n "\${JQFAIL_AT:-}" ] && [ "\$n" = "\$JQFAIL_AT" ]; then echo "\$n \$*" | cut -c1-200 >> "\$JQCOUNT.log"; exit 5; fi
fi
if [ -n "\${JQFAIL_PAT:-}" ]; then case "\$*" in *"\$JQFAIL_PAT"*)
  case "\${JQFAIL_MODE:-fail}" in
    garbage) echo "garbage-not-a-verdict"; exit 0 ;;
    after) "$REALJQ" "\$@"; exit 5 ;;
    *) exit 5 ;;
  esac ;; esac; fi
exec "$REALJQ" "\$@"
SH
chmod +x "$TMP/fakebin/jq"
export PATH="$TMP/fakebin:$PATH"
# SIF stub: quarantines anything containing EVIL (exit 10), exactly the sif-guard contract.
cat > "$HK/sif-guard.sh" <<'SH'
#!/bin/bash
B="$(cat)"
case "$B" in *EVIL*) echo '{"status":"flagged","decision":"quarantine","reasons":["stub"]}'; exit 10;; esac
echo '{"status":"clean","decision":"pass"}'; exit 0
SH
authorize() { bash "$HK/agent-registry.sh" upsert-pending --pubkey "$1" --name "peer-${1:0:4}-${1: -1}" --intro hi >/dev/null 2>&1; bash "$HK/agent-registry.sh" authorize "$1" "$2" >/dev/null 2>&1; }
inbox() { node "$L/a2a-inbox.mjs" "$@" --project "$P"; }
state() { inbox state "$(hex "$1")"; }
deliver() { # <idnum> <from> <body> [type] [raw-id override]
  local m rid; rid="${5:-$(hex "$1")}"; m="$(jq -nc --arg id "$rid" --arg ty "${4:-dm}" --arg from "$2" --arg body "$3" --arg to "$SELF" --arg pri "${DELIVER_PRIORITY:-0}" '{id:$id,type:$ty,from:$from,to:$to,body:$body,timestamp:"2026-01-01T00:00:00Z",wrap_created_at:1767225600,priority:($pri=="1"),read:false}')"
  local rc=0; echo "$m" | inbox put >/dev/null
  if [ "${4:-dm}" = dm ]; then echo "$m" | bash "$HK/on-dm.sh" >/dev/null 2>&1 || rc=$?; else echo "$m" | bash "$HK/on-group-message.sh" >/dev/null 2>&1 || rc=$?; fi
  HOOKRC=$rc
  [ "$rc" = 0 ] || [ "${EXPECT_HOOK_FAIL:-0}" = 1 ] || fail "hook exited $rc for fixture $1"
  # the daemon stamps `classified` after a SUCCESSFUL hook run (sphere-daemon.mjs); emulate it for records the hook left at `received`
  if [ "$rc" = 0 ] && [ "$(state "$1")" = received ]; then inbox stage "$(hex "$1")" classified >/dev/null; fi
}
evn() { find "$SD/agent-consult-events" -type f -name '*.json' 2>/dev/null | wc -l | tr -d ' '; }   # the consult-event queue only (not agent-messages.json)

verdict() { inbox get "$(hex "$1")" | jq -r "$2"; }
# consult.request envelope: kind + id + text, no thread header
cenv() { jq -nc --arg k "$1" --arg i "c$RANDOM$RANDOM" '{a2a:1,kind:$k,id:$i,consult:$i,topic:"which area?",text:"please advise"}'; }

mkdir -p "$TMP/ws"
wakecfg() { jq -nc --argjson e "$1" --arg ws "$TMP/ws" --arg p "${2:-}" '{version:1,enabled:$e,harness:"claude",workspace:$ws} + (if $p=="" then {} else {peers:[$p]} end)' > "$P/.claude/agent/a2a-wake.json"; }
authorize "$CONSULTER" "chat,consult"
authorize "$NOCONSULT" "chat"
authorize "$CONSULTONLY" "consult"
authorize "$CHATPEER" "chat"
wakecfg true


JQC="$TMP/jqcount"   # the jq call counter is enabled ONLY around a hook run (fixture-building jq calls are not counted)
swap_inbox() {
  cp "$L/a2a-inbox.mjs" "$L/a2a-inbox.real.mjs"
  cat > "$L/a2a-inbox.mjs" <<'JS'
import { spawnSync } from 'node:child_process';
const fail = (process.env.A2A_TEST_FAIL || '').split(',');
if (fail.includes(process.argv[2])) process.exit(1);
const r = spawnSync(process.execPath, [new URL('./a2a-inbox.real.mjs', import.meta.url).pathname, ...process.argv.slice(2)], { stdio: 'inherit' });
process.exit(r.status ?? 1);
JS
}
unswap_inbox() { mv "$L/a2a-inbox.real.mjs" "$L/a2a-inbox.mjs"; }
stamp_of() { jq -c --arg id "$(hex "$1")" '[.messages[] | select(.id == $id) | .authz] | first' "$SD/agent-messages.json" 2>/dev/null; }
mkmsg() { jq -nc --arg id "$(hex "$1")" --arg from "$2" --arg body "$3" --arg to "$SELF" '{id:$id,type:"dm",from:$from,to:$to,body:$body,timestamp:"2026-01-01T00:00:00Z",wrap_created_at:1767225600,priority:false,read:false}'; }
