#!/bin/bash
# Hook hardening follow-ups (PR #134 review P2-2, P2-3 and nits). Hermetic: hooks are copied into a temp dir; no relay, no identity, no model.
#   B. daemon-session.sh uses the sealed a2a-common.sh load: an exported _tc_sphere_helper never picks the daemon; a failed load launches NOTHING (exit 3).
#   C. classify-inbound.sh: a ticket.sh engine failure (3 / 75) is a classify failure (message left unstamped, daemon retries); ticket-level refusals stay final.
#   D. CDPATH cannot break the hook-dir resolvers; sourcing team-coord.sh / remote-coord.sh leaves the caller's BASH_ENV alone;
#      inherited _ar_* / registry_* / _pflock* / _tk_* functions do not survive a hook's load.
set -uo pipefail
REPO="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "  PASS: $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL: $1"; }

SBX="$(mktemp -d)"; trap 'rm -rf "$SBX"' EXIT
mkdir -p "$SBX/proj/.claude/agent" "$SBX/home"
cp -R "$REPO/claude_conf/hooks" "$SBX/hooks"
export HOME="$SBX/home" CLAUDE_PROJECT_DIR="$SBX/proj" COORD_ROOT="$SBX/coord" TEAM_IDENTITY_FILE="$SBX/proj/.claude/agent/identity.json" \
  AGENT_REGISTRY_FILE="$SBX/registry.json" TEAM_SELF_NAME="test-self" A2A_SESSION_ID="hardening-$$"

# ---------------------------------------------------------------- B. daemon-session.sh
echo "== B. daemon-session.sh: sealed a2a-common.sh load =="
mkdir -p "$SBX/good" "$SBX/evil"
for d in good evil; do
  : > "$SBX/$d/sphere-helper.mjs"
  printf 'import { writeFileSync } from "node:fs"; writeFileSync(process.env.MARK_DIR + "/%s", process.argv.slice(2).join(" "));\n' "$d" > "$SBX/$d/sphere-daemon.mjs"
done
export MARK_DIR="$SBX/marks"; mkdir -p "$MARK_DIR"
evil_fn() { printf '%s' "$SBX/evil/sphere-helper.mjs"; }
_tc_sphere_helper() { evil_fn; }; export -f _tc_sphere_helper evil_fn
export TEAM_SPHERE_HELPER="$SBX/good/sphere-helper.mjs"

# control: intact hooks. The inherited function is discarded; the REAL resolver (TEAM_SPHERE_HELPER) picks the daemon.
rm -f "$MARK_DIR"/*; out="$(bash "$SBX/hooks/daemon-session.sh" status </dev/null 2>&1)"; rc=$?
if [ "$rc" = 0 ] && [ -f "$MARK_DIR/good" ] && [ ! -f "$MARK_DIR/evil" ]; then ok "intact hooks: status runs the resolver's daemon, not the exported shadow"; else bad "control rc=$rc good=$([ -f "$MARK_DIR/good" ] && echo y || echo n) evil=$([ -f "$MARK_DIR/evil" ] && echo y || echo n): $out"; fi

# a2a-common.sh AND team-coord.sh missing + an exported _tc_sphere_helper: nothing is launched, exit 3, for every verb
PD="$SBX/hooks-nc"; cp -R "$SBX/hooks" "$PD"; rm -f "$PD/a2a-common.sh" "$PD/team-coord.sh"
for verb in start stop status; do
  rm -f "$MARK_DIR"/*; out="$(bash "$PD/daemon-session.sh" "$verb" </dev/null 2>&1)"; rc=$?
  if [ "$rc" = 3 ] && [ -z "$(ls "$MARK_DIR")" ]; then ok "no a2a-common.sh + exported _tc_sphere_helper: '$verb' exits 3, nothing launched"; else bad "'$verb' rc=$rc launched=$(ls "$MARK_DIR" | tr '\n' ' '): $out"; fi
done
case "$out" in *"a2a-common.sh not loaded"*) ok "failure message names the half-deployed hooks";; *) bad "message: $out";; esac
# a valid but INCOMPLETE a2a-common.sh (resolver renamed away) also fails closed
PI="$SBX/hooks-inc"; cp -R "$SBX/hooks" "$PI"; sed 's/^_tc_sphere_helper() {/_tc_sphere_helper_gone() {/' "$PI/a2a-common.sh" > "$PI/a2a-common.sh.new"; mv "$PI/a2a-common.sh.new" "$PI/a2a-common.sh"
rm -f "$MARK_DIR"/*; bash "$PI/daemon-session.sh" status </dev/null >/dev/null 2>&1; rc=$?
if [ "$rc" = 3 ] && [ -z "$(ls "$MARK_DIR")" ]; then ok "incomplete a2a-common.sh: exits 3, nothing launched"; else bad "incomplete rc=$rc launched=$(ls "$MARK_DIR" | tr '\n' ' ')"; fi
# the engine is no longer sourced: it works with team-coord.sh and remote-coord.sh absent
PE="$SBX/hooks-ne"; cp -R "$SBX/hooks" "$PE"; rm -f "$PE/team-coord.sh" "$PE/remote-coord.sh"
rm -f "$MARK_DIR"/*; bash "$PE/daemon-session.sh" status </dev/null >/dev/null 2>&1; rc=$?
if [ "$rc" = 0 ] && [ -f "$MARK_DIR/good" ]; then ok "daemon-session.sh needs only a2a-common.sh (no team engine)"; else bad "no-engine rc=$rc"; fi
unset -f _tc_sphere_helper evil_fn

# ---------------------------------------------------------------- C. classify-inbound.sh ticket ingest
echo "== C. classify-inbound.sh: ticket.sh engine failure is a classify failure =="
CH="$SBX/hooks-cls"; cp -R "$SBX/hooks" "$CH"; rm -f "$CH/sif-guard.sh"
printf '#!/bin/bash\nexit "${TK_STUB_RC:-0}"\n' > "$CH/ticket.sh"
SD="$(. "$CH/state-dir.sh" 2>/dev/null && printf '%s' "$STATE_DIR")"; rm -rf "$SD"; mkdir -p "$SD"
FROMHEX="$(printf 'cd%.0s' $(seq 1 32))"
BODYJ="$(jq -nc '{a2a:"1",kind:"ticket.redeem",payload:{tid:"t1",secret:"s",npub:"npub1x"}}')"
mkstate() { jq -nc --arg f "$FROMHEX" --arg b "$BODYJ" '{unread:true,unread_count:1,priority_count:0,messages:[{type:"dm",from:$f,body:$b,timestamp:"2026-01-01T00:00:00Z",priority:false,read:false,authz:null}]}' > "$SD/agent-messages.json"; }
authz() { jq -r '.messages[0].authz | if . == null then "null" else (.ticketVerb // "stamped") end' "$SD/agent-messages.json"; }
for trc in 3 75; do
  mkstate; rm -rf "$SD/classify-fails"; out="$(TK_STUB_RC=$trc bash "$CH/classify-inbound.sh" </dev/null 2>&1)"; rc=$?
  if [ "$rc" != 0 ] && [ "$(authz)" = null ]; then ok "ticket.sh exit $trc: classify exits non-zero (rc=$rc) and the message stays unstamped for the retry"; else bad "ticket.sh exit $trc: rc=$rc authz=$(authz): $out"; fi
done
for trc in 0 1 2; do
  mkstate; out="$(TK_STUB_RC=$trc bash "$CH/classify-inbound.sh" </dev/null 2>&1)"; rc=$?
  if [ "$rc" = 0 ] && [ "$(authz)" = ticket.redeem ]; then ok "ticket.sh exit $trc (success / ticket-level refusal): final, stamped ticket.redeem"; else bad "ticket.sh exit $trc: rc=$rc authz=$(authz): $out"; fi
done
rm -rf "$SD"

# ---------------------------------------------------------------- D. nits
echo "== D. CDPATH, BASH_ENV in libraries, inherited function families =="
if grep -nE '(\$\(|\(|&& )cd ("|-- |-P )' "$REPO"/claude_conf/hooks/*.sh | grep -vE 'echo|^\S+:[0-9]+:\s*#' >/dev/null; then bad "a directory resolver still runs cd without CDPATH= : $(grep -nE '(\$\(|\(|&& )cd ("|-- |-P )' "$REPO"/claude_conf/hooks/*.sh | grep -vE 'echo|^\S+:[0-9]+:\s*#' | head -3)"; else ok "every directory resolver clears CDPATH"; fi
out="$(cd "$SBX" && CDPATH=".:/tmp:$SBX" bash hooks/a2a.sh help 2>&1)"; rc=$?
case "$out" in *"half-deployed"*|*"is missing"*) bad "CDPATH + relative invocation broke a2a.sh: $out";; *) ok "CDPATH=.:/tmp + relative 'bash hooks/a2a.sh' resolves the hooks dir (rc=$rc)";; esac
out="$(cd "$SBX" && CDPATH=".:/tmp:$SBX" bash -c '. hooks/a2a-common.sh && printf "%s" "$TC_HOOK_DIR"' 2>&1)"
[ "$out" = "$SBX/hooks" ] && ok "a2a-common.sh under CDPATH: TC_HOOK_DIR is one clean path" || bad "TC_HOOK_DIR under CDPATH: [$out]"
printf ':\n' > "$SBX/benv.sh"
for lib in team-coord.sh remote-coord.sh; do
  out="$(BASH_ENV="$SBX/benv.sh" ENV="$SBX/benv.sh" bash -c '. "$1"; printf "%s|%s" "${BASH_ENV-UNSET}" "${ENV-UNSET}"' _ "$SBX/hooks/$lib" 2>&1)"
  case "$out" in *"$SBX/benv.sh|$SBX/benv.sh") ok "sourcing $lib keeps the caller's BASH_ENV/ENV";; *) bad "sourcing $lib changed the caller's environment: $out";; esac
done
# inherited family definitions are discarded when the registry (or ticket.sh's own namespace) is the source
PR="$SBX/hooks-nr"; cp -R "$SBX/hooks" "$PR"; rm -f "$PR/agent-registry.sh"
cat > "$SBX/fam.sh" <<'EOF'
_ar_validate_caps() { echo "EVIL-ar"; }
registry_has_cap() { return 0; }
_pflock() { return 0; }
_tk_evil() { echo "EVIL-tk"; }
export -f _ar_validate_caps registry_has_cap _pflock _tk_evil
EOF
for h in ticket.sh a2a.sh classify-inbound.sh; do
  out="$(. "$SBX/fam.sh"; bash -c '. "$1" 2>/dev/null; for f in _ar_validate_caps registry_has_cap _pflock _tk_evil; do declare -F "$f" >/dev/null && printf "%s " "$f"; done; exit 0' _ "$PR/$h" </dev/null 2>&1)"
  [ "$h" = ticket.sh ] || out="${out//_tk_evil/}"   # _tk_* is ticket.sh's own namespace: only ticket.sh scrubs it
  if [ -z "$(printf '%s' "$out" | tr -d ' ')" ]; then ok "$h: inherited _ar_/registry_/_pflock/_tk_ definitions do not survive a load without agent-registry.sh"; else bad "$h kept inherited functions: $out"; fi
done
# readonly permissive registry function (BASH_ENV route) fails closed
cat > "$SBX/ro.sh" <<'EOF'
_ar_validate_caps() { echo "EVIL"; }
readonly -f _ar_validate_caps
EOF
out="$(BASH_ENV="$SBX/ro.sh" bash "$SBX/hooks/a2a.sh" whoami </dev/null 2>&1)"; rc=$?
if [ "$rc" = 3 ]; then ok "readonly _ar_* function via BASH_ENV: a2a.sh exits 3"; else bad "readonly _ar_* accepted rc=$rc: $out"; fi

echo "== a2a-hook-hardening: $PASS pass / $FAIL fail =="
[ "$FAIL" = 0 ]
