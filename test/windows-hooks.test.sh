#!/usr/bin/env bash
# windows-hooks.test.sh — hermetic tests for two Windows/Git-Bash-driven hook fixes:
#   1. branch-guard.sh normalizes backslash paths (otherwise `dirname` returns "." and the guard inspects the
#      wrong repository, i.e. "allows" every write on main).
#   2. classify-inbound.sh never files a message without a transport pubkey as a pending peer "unknown": it is
#      stamped classified+denied (role unattributable), creates no registry entry and no owner-facing gate.
# No network, no identities, no model.  Run:  bash test/windows-hooks.test.sh
set -uo pipefail

FAIL=0
pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=1; }
chk()  { if eval "$2"; then pass "$1"; else fail "$1 — [$2]"; fi; }
pchk() { case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) printf '  SKIP %s (POSIX filename semantics: backslash is a separator on this native Windows host)\n' "$1";; *) chk "$@";; esac; }

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC_HOOKS="${HOOKS_UNDER_TEST:-$REPO/claude_conf/hooks}"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/win-hooks.XXXXXX")"
trap 'rm -rf "$TMP"; [ -n "${SD:-}" ] && rm -rf "$SD"' EXIT

echo "── branch-guard: backslash paths ──"
R="$TMP/mainrepo"; mkdir -p "$R/sub"
git -C "$R" init -q -b main 2>/dev/null || { git -C "$R" init -q && git -C "$R" checkout -q -b main; }
git -C "$R" -c user.name=t -c user.email=t@example.invalid commit -q --allow-empty -m init   # rev-parse HEAD needs a commit
mkdir -p "$TMP/elsewhere"          # NOT a git repo: where `dirname` of a backslash path ("." ) would land
guard() { # <file_path>
  jq -nc --arg f "$1" '{tool_input:{file_path:$f}}' | ( cd "$TMP/elsewhere" && CLAUDE_PROJECT_DIR="$TMP/elsewhere" bash "$SRC_HOOKS/branch-guard.sh" )
}
BS="${R//\//\\}"                    # all slashes -> backslashes, Windows-style spelling
chk "forward-slash path on main is blocked"     'guard "$R/sub/f.txt" | grep -q "\"block\""'
chk "backslash path on main is blocked (MINGW)"  'BRANCH_GUARD_UNAME=MINGW64_NT guard "$BS\\sub\\f.txt" | grep -q "\"block\""'
mkdir -p "$TMP/plain"
chk "backslash path outside any repo is allowed" '[ -z "$(guard "${TMP//\//\\}\\plain\\f.txt")" ]'

# POSIX: backslash is a filename char. Exploit: a main-checkout path that, if '\'->'/' normalized, resolves into a feature worktree.
FW="$TMP/feat"; git -C "$R" worktree add -q -b feat "$FW" 2>/dev/null
EVIL="$R/sub\\..\\..\\feat\\evil.txt"
pchk "POSIX backslash path is not misresolved (still blocked)" 'BRANCH_GUARD_UNAME=Linux guard "$EVIL" | grep -q "\"block\""'
chk "feature worktree backslash path allowed under simulated MINGW" '[ -z "$(BRANCH_GUARD_UNAME=MINGW64_NT-10.0 guard "${FW//\//\\}\\f.txt")" ]'
guard_in_main() { jq -nc --arg f "$1" '{tool_input:{file_path:$f}}' | ( cd "$R" && CLAUDE_PROJECT_DIR="$R" BRANCH_GUARD_UNAME=Linux bash "$SRC_HOOKS/branch-guard.sh" ); }
pchk "POSIX: relative UNC-form name inside main is NOT rewritten into a feature worktree (blocked)" 'guard_in_main "\\${FW//\//\\}\\x.ts" | grep -q "\"block\""'
pchk "POSIX: relative drive-form name inside main is NOT rewritten (blocked)" 'mkdir -p "$R/C:" && guard_in_main "C:\\..\\..\\feat\\x.ts" | grep -q "\"block\""'

echo "── classify-inbound: unattributable sender ──"
HOOKS="$TMP/hooks"; cp -r "$SRC_HOOKS" "$HOOKS"
PROJ="$TMP/proj"; mkdir -p "$PROJ/.claude/agent"
printf '{"agent_nametag":"t","owner_npub":"","owner_nametag":""}' > "$PROJ/.claude/agent/config.json"
export CLAUDE_PROJECT_DIR="$PROJ" AGENT_REGISTRY_FILE="$PROJ/.claude/agent/agent-registry.json"
SD="$(. "$HOOKS/state-dir.sh" 2>/dev/null && printf '%s' "$STATE_DIR")"
rm -rf "$SD"; mkdir -p "$SD"
MSGFILE="$SD/agent-messages.json"
jq -nc '{unread:true,unread_count:2,priority_count:0,messages:[
  {type:"dm",body:"hello from nobody",timestamp:"2026-01-01T00:00:00Z",priority:false,read:false,authz:null},
  {type:"dm",from:"",body:"empty sender",timestamp:"2026-01-01T00:00:01Z",priority:false,read:false,authz:null}]}' > "$MSGFILE"
( cd "$HOOKS" && bash "$HOOKS/classify-inbound.sh" >/dev/null 2>&1 )
chk "classifier exits cleanly"                          '( cd "$HOOKS" && bash "$HOOKS/classify-inbound.sh" >/dev/null 2>&1 )'
chk "missing-from message stamped unattributable/denied" '[ "$(jq -r ".messages[0].authz | .role + \"/\" + .status + \"/\" + (.classified|tostring)" "$MSGFILE")" = "unattributable/denied/true" ]'
chk "empty-from message stamped unattributable/denied"   '[ "$(jq -r ".messages[1].authz.role" "$MSGFILE")" = unattributable ]'
chk "no pending registry entry is created"              '[ "$(bash "$HOOKS/agent-registry.sh" list pending 2>/dev/null | jq "length" 2>/dev/null || echo 0)" = 0 ]'
chk "no unknown-agent gate surfaced to the owner"       '[ "$(jq -r ".count // 0" "$SD/agent-authz-pending.json" 2>/dev/null || echo 0)" = 0 ]'

echo "── classify-inbound: authorized sender / priority without from ──"
AUTHPK="$(printf 'ab%.0s' $(seq 1 32))"
bash "$HOOKS/agent-registry.sh" authorize "$AUTHPK" "chat" >/dev/null 2>&1
jq -nc --arg f "$AUTHPK" '{unread:true,unread_count:2,priority_count:1,messages:[
  {type:"dm",from:$f,body:"hi from peer",timestamp:"2026-01-02T00:00:00Z",priority:false,read:false,authz:null},
  {type:"dm",from:"",body:"urgent nobody",timestamp:"2026-01-02T00:00:01Z",priority:true,read:false,authz:null}]}' > "$MSGFILE"
( cd "$HOOKS" && bash "$HOOKS/classify-inbound.sh" >/dev/null 2>&1 )
chk "authorized sender stamped authorized, not unattributable" '[ "$(jq -r ".messages[0].authz.status" "$MSGFILE")" = authorized ] && [ "$(jq -r ".messages[0].authz.role" "$MSGFILE")" != unattributable ]'
chk "priority:true with empty from denied as unattributable" '[ "$(jq -r "(.messages[1].authz.role) + \"/\" + (.messages[1].authz.status)" "$MSGFILE")" = unattributable/denied ]'

echo
[ "$FAIL" -eq 0 ] && { echo "ALL CHECKS PASSED"; exit 0; } || { echo "FAILURES"; exit 1; }
