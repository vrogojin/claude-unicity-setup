#!/bin/bash
# codex-desktop-runbook-1b.test.sh — runs the EXPERIMENTAL Codex Desktop runbook's step 1b block and its "failed 1b cleanup" block (docs/codex-desktop-experimental.md) VERBATIM against
# stub hooks in a temp HOME: a STOP after `identity create` prints PROTO_ID/PROFILE; the cleanup refuses another profile (name, binding, key, location) and
# revokes BEFORE it unregisters, so a refused revoke touches nothing. Hermetic; bash 3.2 compatible.
set -uo pipefail
FAIL=0
pass() { printf '  PASS %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1"; FAIL=1; }
chk()  { if eval "$2"; then pass "$1"; else fail "$1 — [$2]"; fi; }
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"; DOC="$REPO/docs/codex-desktop-experimental.md"
command -v jq >/dev/null || { echo "SKIP: no jq"; exit 0; }
TMP="$(mktemp -d "${TMPDIR:-/tmp}/rb1b.XXXXXX")"; trap 'rm -rf "$TMP"' EXIT
# the two blocks, exactly as written in the runbook
awk '/^Run inside the claude-orchestrator Claude Code session, from its project root:/{f=1;next} f&&/^```bash/{g=1;next} g&&/^```/{exit} g{print}' "$DOC" > "$TMP/block1b.sh"
awk '/^\*\*Failed 1b cleanup\*\*/{f=1;next} f&&/^```bash/{g=1;next} g&&/^```/{exit} g{print}' "$DOC" > "$TMP/cleanup.sh"
# every bash block of the runbook: no "!!" (history expansion in an interactive shell) and valid syntax
awk '/^```bash/{f=1;next} f&&/^```/{f=0;print "#---";next} f{print}' "$DOC" > "$TMP/allblocks.sh"
chk "no runbook bash block contains !! (interactive history expansion)"  '! grep -q "!!" "$TMP/allblocks.sh"'
chk "every runbook bash block parses (bash -n)" 'ok=1; awk -v d="$TMP" '"'"'/^#---$/{n++;next}{print > (d "/blk" n ".sh")}'"'"' "$TMP/allblocks.sh"; for b in "$TMP"/blk*.sh; do sed "s/<hex>/X/g; s/<id or prefix>/X/g; s/<clone>/X/g" "$b" | bash -n 2>/dev/null || ok=0; done; [ "$ok" = 1 ]'
chk "both blocks were found in the runbook" '[ -s "$TMP/block1b.sh" ] && [ -s "$TMP/cleanup.sh" ] && grep -q "identity create" "$TMP/block1b.sh" && grep -q "identity revoke" "$TMP/cleanup.sh"'

setup_env() {   # $1 = scenario dir
  local D="$1"; export HOME="$D/home"; export A2A_IDENTITY_ROOT="$HOME/.unicity-a2a/identities" XDG_STATE_HOME="$D/state" CLAUDE_CODE_MESSAGING_SOCKET=/tmp/x.sock
  mkdir -p "$A2A_IDENTITY_ROOT" "$XDG_STATE_HOME/unicity-a2a-bridge" "$D/clone/lib" "$D/orch/.claude/agent" "$D/orch/.claude/hooks"
  : > "$D/clone/lib/a2a-send.mjs"; : > "$D/clone/lib/sphere-helper.mjs"; printf 'process.exit(0)\n' > "$D/clone/lib/a2a-bridge.mjs"
  printf '{"public_key":"02%s","npub":"npub1orch"}' "$(printf 'a%.0s' $(seq 1 64))" > "$D/orch/.claude/agent/identity.json"
  printf '{"group":{"relays":["wss://relay.example"]},"network":"testnet"}' > "$D/orch/.claude/agent/config.json"
  printf '_tc_sphere_helper() { printf "%%s" "$TEAM_SPHERE_HELPER"; }\n' > "$D/orch/.claude/hooks/team-coord.sh"
  printf '#!/bin/bash\necho "$*" >> "%s/bridge.log"; exit 0\n' "$D" > "$D/orch/.claude/hooks/a2a-bridge.sh"
  printf '{"sessions":{"%s":{"project":"%s/orch"}}}' "$(printf 'a%.0s' $(seq 1 64))" "$D" > "$XDG_STATE_HOME/unicity-a2a-bridge/registry.json"
}
mkprofile() {   # $1 = dir name, $2 = key/id, $3 = nametag, $4 = relay
  local P="$A2A_IDENTITY_ROOT/$1"; mkdir -p "$P/.claude/agent" "$P/.claude/hooks"
  printf '{"public_key":"02%s"}' "$2" > "$P/.claude/agent/identity.json"; printf '{"id":"%s","state":"active"}' "$2" > "$P/.claude/agent/binding.json"
  printf '{"agent_nametag":"%s","group":{"relays":["%s"]}}' "$3" "$4" > "$P/.claude/agent/config.json"
  printf '#!/bin/bash\necho "%s $*" >> "%s/bridge.log"; exit ${REGISTER_RC:-0}\n' "$1" "$D" > "$P/.claude/hooks/a2a-bridge.sh"; printf '%s' "$P"
}
PKP="$(printf 'b%.0s' $(seq 1 64))"; PKV="$(printf 'c%.0s' $(seq 1 64))"

echo "── step 1b: a STOP after identity create prints PROTO_ID and PROFILE ──"
D="$TMP/s1"; mkdir -p "$D"; setup_env "$D"
PROF="$(mkprofile bbbbbbbb "$PKP" proto-claude wss://OTHER.relay)"   # relay mismatch -> STOP after create
cat > "$D/orch/.claude/hooks/a2a.sh" <<SH
#!/bin/bash
case "\$*" in "identity root") exit 3;; "identity create --name proto-claude") printf '{"id":"$PKP","state_root":"$PROF","state":"active"}\n'; exit 0;; esac; exit 9
SH
chmod +x "$D/orch/.claude/hooks/"*.sh
sed "s|ORCH_CLONE='/abs/path/to/your/claude-unicity-setup/clone'|ORCH_CLONE='$D/clone'|" "$TMP/block1b.sh" > "$D/run.sh"
OUT="$(cd "$D/orch" && bash "$D/run.sh" 2>&1)"
chk "the relay mismatch STOPs"                                  'printf "%s" "$OUT" | grep -q "STOP: relay mismatch"'
chk "and the exit trap prints PROTO_ID and PROFILE"             'printf "%s" "$OUT" | grep -q "STOPPED AFTER identity create: PROTO_ID=$PKP PROFILE=$PROF"'
chk "no env.sh is written on a STOP"                            '[ ! -f "$HOME/a2a-proto-orch/env.sh" ]'
D="$TMP/s1b"; mkdir -p "$D"; setup_env "$D"; PROF="$(mkprofile bbbbbbbb "$PKP" proto-claude wss://relay.example)"
cat > "$D/orch/.claude/hooks/a2a.sh" <<SH
#!/bin/bash
case "\$*" in "identity root") exit 3;; "identity create --name proto-claude") printf '{"id":"$PKP","state_root":"$PROF","state":"active"}\n'; exit 0;; esac; exit 9
SH
chmod +x "$D/orch/.claude/hooks/"*.sh; sed "s|ORCH_CLONE='/abs/path/to/your/claude-unicity-setup/clone'|ORCH_CLONE='$D/clone'|" "$TMP/block1b.sh" > "$D/run.sh"
OUT="$(cd "$D/orch" && REGISTER_RC=1 bash "$D/run.sh" 2>&1)"
chk "a failed registration also prints the values"             'printf "%s" "$OUT" | grep -q "PROTO_ID=$PKP PROFILE=$PROF"'
OUT="$(cd "$D/orch" && bash "$D/run.sh" 2>&1)"
chk "the success path writes env.sh and prints no STOP banner" '[ -f "$HOME/a2a-proto-orch/env.sh" ] && ! printf "%s" "$OUT" | grep -q "STOPPED AFTER" && grep -q "TEAM_SPHERE_HELPER=" "$HOME/a2a-proto-orch/env.sh"'

echo "── failed-1b cleanup: only the proto-claude profile this session owns; revoke before unregister ──"
cleanup() {   # $1 PROTO_ID, $2 PROFILE, $3 revoke rc
  sed -e "s|ORCH_CLONE='PASTE'|ORCH_CLONE='$D/clone'|" -e "s|PROTO_ID='PASTE'|PROTO_ID='$1'|" -e "s|PROFILE='PASTE'|PROFILE='$2'|" "$TMP/cleanup.sh" > "$D/clean.sh"
  printf '#!/bin/bash\necho "a2a.sh $*" >> "%s/bridge.log"; [ "$1 $2" = "identity revoke" ] && exit %s; exit 9\n' "$D" "$3" > "$D/orch/.claude/hooks/a2a.sh"; chmod +x "$D/orch/.claude/hooks/a2a.sh"
  (cd "$D/orch" && bash "$D/clean.sh" 2>&1)
}
D="$TMP/s2"; mkdir -p "$D"; setup_env "$D"; PROF="$(mkprofile bbbbbbbb "$PKP" proto-claude wss://relay.example)"; VICT="$(mkprofile cccccccc "$PKV" someone-else wss://relay.example)"
REGF="$XDG_STATE_HOME/unicity-a2a-bridge/registry.json"; jq --arg k "$PKP" --arg v "$PKV" '.sessions[$k]={project:"p"} | .sessions[$v]={project:"v"}' "$REGF" > "$REGF.t" && mv "$REGF.t" "$REGF"; RSUM="$(cksum < "$REGF")"
OUT="$(cleanup "$PKV" "$VICT" 0)";     chk "another session's profile (name) is refused before anything runs" 'printf "%s" "$OUT" | grep -q "STOP: the profile is not named proto-claude" && [ ! -s "$D/bridge.log" ] && [ "$RSUM" = "$(cksum < "$REGF")" ]'
OUT="$(cleanup "$PKP" "$VICT" 0)";     chk "a PROTO_ID that does not match the profile's binding is refused" 'printf "%s" "$OUT" | grep -q "STOP: the profile.s binding is not" && [ ! -s "$D/bridge.log" ]'
OUT="$(cleanup "$PKP" "$TMP/nowhere" 0)"; chk "a bad PROFILE prints a STOP line (no raw cd error)" 'printf "%s" "$OUT" | grep -q "STOP: PROFILE .* is not a directory" && ! printf "%s" "$OUT" | grep -q "No such file"'
mkdir -p "$TMP/outside/.claude/agent"; cp "$PROF/.claude/agent/"*.json "$TMP/outside/.claude/agent/"
OUT="$(cleanup "$PKP" "$TMP/outside" 0)"; chk "a profile outside the identity store is refused" 'printf "%s" "$OUT" | grep -q "is not under the identity store" && [ ! -s "$D/bridge.log" ]'
OUT="$(cleanup "$PKP" "$PROF" 3)";     chk "a refused revoke names the operator path" 'printf "%s" "$OUT" | grep -q -- "--operator"'
OUT="$(cleanup "$PKP" "$PROF" 3)";     chk "a refused revoke aborts with NOTHING touched (no unregister)" 'printf "%s" "$OUT" | grep -q "STOP: revoke refused" && ! grep -q "unregister" "$D/bridge.log" && [ "$RSUM" = "$(cksum < "$REGF")" ]'
: > "$D/bridge.log"
OUT="$(cleanup "$PKP" "$PROF" 0)";     chk "the proto profile: revoke first, then unregister of ITS key only" '[ "$(head -1 "$D/bridge.log")" = "a2a.sh identity revoke --id $PKP" ] && grep -q "^bbbbbbbb unregister" "$D/bridge.log" && ! grep -q "^cccccccc" "$D/bridge.log"'
chk "the final check refers to the proto key (entry still present in the stub registry -> STOP)" 'printf "%s" "$OUT" | grep -q "STOP: a bridge entry for proto-claude remains"'
: > "$D/bridge.log"
OUT="$(REGISTER_RC=4 cleanup "$PKP" "$PROF" 0)"; chk "a failing unregister prints the re-run STOP" 'printf "%s" "$OUT" | grep -q "STOP: unregister failed; re-run this cleanup"'
jq --arg k "$PKP" 'del(.sessions[$k])' "$REGF" > "$REGF.t" && mv "$REGF.t" "$REGF"; : > "$D/bridge.log"
OUT="$(cleanup "$PKP" "$PROF" 0)";     chk "with the entry gone it reports cleaned; the victim's entry is untouched" 'printf "%s" "$OUT" | grep -q "^cleaned: profile $PKP revoked" && jq -e --arg v "$PKV" ".sessions[\$v]" "$REGF" >/dev/null'
rm -f "$REGF"; : > "$D/bridge.log"
OUT="$(cleanup "$PKP" "$PROF" 0)";     chk "no registry file at all: no false STOP" 'printf "%s" "$OUT" | grep -q "^cleaned:"'

echo; if [ "$FAIL" -eq 0 ]; then echo "ALL PASSED"; else echo "FAILURES PRESENT"; fi
exit "$FAIL"
