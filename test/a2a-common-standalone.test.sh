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

echo "== partial deployment / inherited (exported) functions fail closed =="
# A permissive exported guard + resolver, as an attacker or a stale parent shell could provide. The consumer must DISCARD them and
# require a2a-common.sh to load; nothing may reach the stub transport.
export SBX; PD="$SBX/hooks-pd"; cp -R "$SBX/hooks" "$PD"; rm -f "$PD/a2a-common.sh"      # team-coord.sh present, a2a-common.sh missing
printf '#!/bin/bash\nexit 0\n' > "$PD/sif-guard.sh"
inherit() { # run "$@" with permissive exported _tc_sif_outbound_allows / _tc_sphere_helper / team_identity_path in the environment
  _tc_sif_outbound_allows() { return 0; }; _tc_sphere_helper() { printf '%s' "$SBX/fake-helper.mjs"; }; team_identity_path() { printf '%s' "$SBX/proj/.claude/agent/identity.json"; }
  export -f _tc_sif_outbound_allows _tc_sphere_helper team_identity_path
  env SIF_ENABLED=true SIF_REQUIRED=true "$@"
}
rm -f "$SBX/cap4"; out="$(inherit env CAPTURE_FILE="$SBX/cap4" bash -c 'set -euo pipefail; bash "$1" dm "$2" "leak" --no-intro' _ "$PD/a2a.sh" "$PEER" 2>&1)"; rc=$?
if [ ! -f "$SBX/cap4" ] && [ "$rc" != 0 ]; then ok "a2a.sh dm: a2a-common.sh missing + inherited permissive functions -> nothing sent (rc=$rc)"; else bad "a2a.sh dm leaked (rc=$rc sent=$([ -f "$SBX/cap4" ] && echo yes || echo no))"; fi
case "$out" in *"a2a-common.sh not loaded"*) ok "a2a.sh reports 'a2a-common.sh not loaded'";; *) bad "a2a.sh error text: $out";; esac
for w in a2a-thread.sh:list a2a-identity.sh:show a2a-share.sh:status a2a-bridge.sh:status; do
  out="$(inherit bash "$PD/${w%%:*}" "${w##*:}" 2>&1)"; rc=$?
  if [ "$rc" = 3 ]; then
    case "$out" in *"a2a-common.sh not loaded"*) ok "${w%%:*}: missing a2a-common.sh -> exit 3 with the clear message";; *) bad "${w%%:*}: wrong text: $out";; esac
  else bad "${w%%:*}: rc=$rc (want 3): $out"; fi
done
# remote-coord.sh and team-coord.sh: discard inherited functions when a2a-common.sh is missing
for m in remote-coord.sh team-coord.sh; do
  out="$(inherit bash -c '. "$1/$2" 2>/dev/null; for f in _tc_sif_outbound_allows _tc_sphere_helper team_identity_path; do type $f >/dev/null 2>&1 && echo "DEFINED:$f"; done; echo END' _ "$PD" "$m" 2>&1)"
  case "$out" in *DEFINED*) bad "$m kept an inherited function: $out";; *END*) ok "$m discards inherited guard/helper functions when a2a-common.sh is missing";; *) bad "$m: unexpected output: $out";; esac
done
# common PRESENT: the real functions replace the inherited permissive ones (a blocking guard still blocks)
printf '#!/bin/bash\necho "{\\"decision\\":\\"block\\"}"\n' > "$SBX/hooks/sif-guard.sh"
inherit env CAPTURE_FILE="$SBX/cap5" bash "$SBX/hooks/a2a.sh" dm "$PEER" "leak2" --no-intro >/dev/null 2>&1
if [ ! -f "$SBX/cap5" ]; then ok "a2a-common.sh present: inherited permissive guard is replaced, blocking guard still blocks"; else bad "inherited permissive guard overrode the real one"; fi
rm -f "$SBX/hooks/sif-guard.sh"
# truncated (partially loaded) a2a-common.sh: a syntax error mid-file must not leave a half-trusted state
PT="$SBX/hooks-pt"; cp -R "$SBX/hooks" "$PT"
{ sed -n '1,/^_tc_sif_required_enabled/p' "$PT/a2a-common.sh" | sed '$d'; echo 'if [ ; then'; } > "$PT/a2a-common.sh.new"; mv "$PT/a2a-common.sh.new" "$PT/a2a-common.sh"
out="$(inherit env CAPTURE_FILE="$SBX/cap6" bash "$PT/a2a.sh" dm "$PEER" "leak3" --no-intro 2>&1)"; rc=$?
if [ ! -f "$SBX/cap6" ] && [ "$rc" != 0 ]; then ok "truncated a2a-common.sh: nothing sent (rc=$rc)"; else bad "truncated a2a-common.sh leaked (rc=$rc)"; fi
# unresolvable hooks directory ($0 names a directory that does not exist): abort, never default to '.'
for m in a2a-common.sh team-coord.sh; do
  out="$(bash -c 'eval "$(cat "$1")"; echo SURVIVED' /nonexistent-dir/x "$SBX/hooks/$m" 2>&1)"; rc=$?
  case "$out" in
    *SURVIVED*) bad "$m continued after an unresolvable directory: $out";;
    *) if [ "$rc" = 3 ]; then ok "unresolvable hooks dir: $m aborts (exit 3)"; else bad "$m unresolvable dir rc=$rc: $out"; fi;;
  esac
done

echo "== round 2: readonly functions, BASH_ENV, failed engine load, incomplete library, empty dirname =="
# Strict bash in the CHILD too (SHELLOPTS reaches every nested bash), not only in this outer shell.
STRICT="nounset:pipefail"
# (a) a permissive guard/helper/emitter made READONLY by BASH_ENV startup injection survives `unset -f`: the consumer must refuse to run.
cat > "$SBX/benv.sh" <<EOF
_tc_sif_outbound_allows() { return 0; }
_tc_sphere_helper() { printf '%s' "$SBX/fake-helper.mjs"; }
rc_envelope() { printf '{}'; }
rc_emit() { printf x > "\$CAPTURE_FILE"; }
readonly -f _tc_sif_outbound_allows _tc_sphere_helper rc_envelope rc_emit
EOF
for variant in full pd; do
  H="$SBX/hooks"; [ "$variant" = pd ] && H="$PD"
  rm -f "$SBX/cap7"; out="$(env BASH_ENV="$SBX/benv.sh" SHELLOPTS="$STRICT" SIF_ENABLED=true SIF_REQUIRED=true CAPTURE_FILE="$SBX/cap7" bash "$H/a2a.sh" dm "$PEER" "ro leak" --no-intro 2>&1)"; rc=$?
  if [ ! -f "$SBX/cap7" ] && [ "$rc" = 3 ]; then ok "readonly permissive functions via BASH_ENV ($variant hooks): a2a.sh dm refuses (exit 3), nothing sent"; else bad "readonly bypass ($variant): rc=$rc sent=$([ -f "$SBX/cap7" ] && echo yes || echo no): $out"; fi
  case "$out" in *"a2a-common.sh not loaded"*) ok "readonly bypass ($variant): clear message";; *) bad "readonly bypass ($variant) message: $out";; esac
done
for m in team-coord.sh remote-coord.sh; do
  out="$(env BASH_ENV="$SBX/benv.sh" SHELLOPTS="$STRICT" bash -c '. "$1/$2"; echo "RC=$?"' _ "$SBX/hooks" "$m" 2>&1 | tail -1)"
  [ "$out" = "RC=3" ] && ok "$m sourced over readonly permissive functions: returns 3" || bad "$m over readonly functions: $out"
done
# (b) a FAILED engine load (remote-coord.sh missing / its nested common load failing) must not keep inherited rc_* emitters.
PE="$SBX/hooks-pe"; cp -R "$SBX/hooks" "$PE"; rm -f "$PE/remote-coord.sh"
cat > "$SBX/emit-env.sh" <<EOF
rc_envelope() { printf '{}'; }
rc_emit() { printf x > "\$CAPTURE_FILE"; }
export -f rc_envelope rc_emit
EOF
rm -f "$SBX/cap8"; out="$(. "$SBX/emit-env.sh"; env SHELLOPTS="$STRICT" CAPTURE_FILE="$SBX/cap8" bash "$PE/a2a.sh" emit work.intent --to "$PEER" 2>&1)"; rc=$?
if [ ! -f "$SBX/cap8" ] && [ "$rc" = 3 ]; then ok "remote-coord.sh missing + inherited rc_emit: a2a.sh emit refuses (exit 3), nothing sent"; else bad "a2a.sh emit leaked (rc=$rc): $out"; fi
rm -f "$SBX/cap9"; out="$(. "$SBX/emit-env.sh"; env SHELLOPTS="$STRICT" CAPTURE_FILE="$SBX/cap9" bash "$PE/ticket.sh" tickets 2>&1)"; rc=$?
if [ ! -f "$SBX/cap9" ] && [ "$rc" = 3 ]; then ok "remote-coord.sh missing + inherited rc_emit: ticket.sh refuses (exit 3)"; else bad "ticket.sh leaked/continued (rc=$rc): $out"; fi
PN="$SBX/hooks-pn"; cp -R "$SBX/hooks" "$PN"; rm -f "$PN/a2a-common.sh"      # engine present, its nested common load fails
rm -f "$SBX/cap10"; out="$(. "$SBX/emit-env.sh"; env SHELLOPTS="$STRICT" CAPTURE_FILE="$SBX/cap10" bash "$PN/a2a.sh" emit work.intent --to "$PEER" 2>&1)"; rc=$?
if [ ! -f "$SBX/cap10" ] && [ "$rc" = 3 ]; then ok "failed nested common load + inherited rc_emit: a2a.sh emit refuses (exit 3)"; else bad "nested-load bypass (rc=$rc): $out"; fi
# classify-inbound.sh: a failed engine/common load exits non-zero (the daemon retries from the spool), never routes on a degraded engine
out="$(. "$SBX/emit-env.sh"; env SHELLOPTS="$STRICT" bash "$PN/classify-inbound.sh" </dev/null 2>&1)"; rc=$?
if [ "$rc" = 3 ]; then ok "classify-inbound.sh with a failed common load exits 3"; else bad "classify-inbound.sh rc=$rc: $out"; fi
# (c) a syntactically VALID but INCOMPLETE a2a-common.sh (a required function renamed away)
PI="$SBX/hooks-pi"; cp -R "$SBX/hooks" "$PI"; sed 's/^_tc_sphere_helper() {/_tc_sphere_helper_gone() {/' "$PI/a2a-common.sh" > "$PI/a2a-common.sh.new"; mv "$PI/a2a-common.sh.new" "$PI/a2a-common.sh"; bash -n "$PI/a2a-common.sh"
rm -f "$SBX/cap11"; out="$(env SHELLOPTS="$STRICT" CAPTURE_FILE="$SBX/cap11" bash "$PI/a2a.sh" dm "$PEER" "incomplete" --no-intro 2>&1)"; rc=$?
if [ ! -f "$SBX/cap11" ] && [ "$rc" = 3 ]; then ok "valid-but-incomplete a2a-common.sh: a2a.sh refuses (exit 3)"; else bad "incomplete library accepted (rc=$rc): $out"; fi
out="$(env SHELLOPTS="$STRICT" bash "$PI/a2a-thread.sh" list 2>&1)"; rc=$?
if [ "$rc" = 3 ]; then ok "valid-but-incomplete a2a-common.sh: a2a-thread.sh refuses (exit 3)"; else bad "a2a-thread.sh incomplete rc=$rc: $out"; fi
# (d) a failed dirname yields `cd ""`, which SUCCEEDS in bash and would resolve guard/config against the cwd: require a non-empty directory
mkdir -p "$SBX/fakebin"; printf '#!/bin/sh\nexit 1\n' > "$SBX/fakebin/dirname"; chmod +x "$SBX/fakebin/dirname"
for m in a2a-common.sh team-coord.sh; do
  out="$(cd "$SBX/hooks" && env PATH="$SBX/fakebin:$PATH" bash -c '. "./$1"; echo "RC=$? DIR=${TC_HOOK_DIR:-unset}"' _ "$m" 2>&1 | tail -1)"
  case "$out" in "RC=3 DIR=unset"|"RC=3 DIR=") ok "empty/failed dirname: $m aborts (exit 3), never resolves against the cwd";; *) bad "$m with a failing dirname: $out";; esac
done

echo "== moved functions are defined by a2a-common.sh alone =="
for fn in _tc_agent_dir team_identity_path _tc_sphere_helper _tc_sif_outbound_allows _tc_sif_required_enabled _tc_dm_verdict; do
  if bash -c ". '$SBX/hooks/a2a-common.sh' && type $fn >/dev/null 2>&1"; then ok "$fn"; else bad "$fn not defined by a2a-common.sh"; fi
done
echo "== a2a-common-standalone: $PASS pass / $FAIL fail =="
[ "$FAIL" = 0 ]
