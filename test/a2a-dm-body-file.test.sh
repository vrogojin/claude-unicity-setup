#!/bin/bash
# Focused, hermetic test for `a2a dm --body-file` (regression: flag text was sent as the
# literal message body because a2a_dm had no --body-file parsing). No relay/network is
# touched — TEAM_SPHERE_HELPER points at a FAKE node stub that captures the piped stdin body,
# and a raw npub1… peer resolves locally (rc_resolve_target passes npub through). No crypto /
# node_modules needed, so this suite never SKIPs.
set -uo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
A2A="$REPO/claude_conf/hooks/a2a.sh"
PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "  PASS: $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL: $1"; }

SBX="$(mktemp -d)"; trap 'rm -rf "$SBX"' EXIT
mkdir -p "$SBX/proj/.claude/agent" "$SBX/coord"

# Fake sphere-helper: for `send-dm`, dump the piped stdin body to $CAPTURE_FILE and succeed.
cat > "$SBX/fake-helper.mjs" <<'EOF'
import { readFileSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
if (argv[0] === 'send-dm') {
  const body = readFileSync(0, 'utf-8');
  writeFileSync(process.env.CAPTURE_FILE, body);
  console.log(JSON.stringify({ ok: true }));
  process.exit(0);
}
process.exit(0);
EOF

export CLAUDE_PROJECT_DIR="$SBX/proj" COORD_ROOT="$SBX/coord" \
  TEAM_SPHERE_HELPER="$SBX/fake-helper.mjs" \
  TEAM_IDENTITY_FILE="$SBX/proj/.claude/agent/identity.json" \
  AGENT_REGISTRY_FILE="$SBX/registry.json" TEAM_SELF_NAME="test-self"

PEER="npub1faketestpeer00000000000000000000000000000000000000000000000"

echo "== a2a dm --body-file =="

# 1. --body-file sends the FILE CONTENTS (not the flag string). The body deliberately
#    contains flag-looking text that the OLD parser would have swallowed as argv and sent
#    literally. Trailing newline is trimmed by the usual $(cat) idiom (same as the positional
#    and stdin forms), so we compare against that trimmed content, not the raw file.
printf 'line one\nline two with --flag looking text\n' > "$SBX/msg.txt"
EXPECT1="$(cat "$SBX/msg.txt")"
CAPTURE_FILE="$SBX/cap1" bash "$A2A" dm "$PEER" --body-file "$SBX/msg.txt" --no-intro >/dev/null 2>&1 || true
if [ -f "$SBX/cap1" ] && [ "$(cat "$SBX/cap1")" = "$EXPECT1" ] && grep -q -- '--flag looking text' "$SBX/cap1"; then
  ok "--body-file sends file contents (incl. flag-looking text), not the flag string"
else
  bad "--body-file did not send file contents (got: $(cat "$SBX/cap1" 2>/dev/null))"
fi

# 2. Positional form is unchanged: `a2a dm <peer> "message text"`.
CAPTURE_FILE="$SBX/cap2" bash "$A2A" dm "$PEER" "hello world" --no-intro >/dev/null 2>&1 || true
if [ -f "$SBX/cap2" ] && [ "$(cat "$SBX/cap2")" = "hello world" ]; then
  ok "positional message still works unchanged"
else
  bad "positional message broke (got: $(cat "$SBX/cap2" 2>/dev/null))"
fi

# 3. --body-file - reads stdin.
printf 'from stdin body' | CAPTURE_FILE="$SBX/cap3" bash "$A2A" dm "$PEER" --body-file - --no-intro >/dev/null 2>&1 || true
if [ -f "$SBX/cap3" ] && [ "$(cat "$SBX/cap3")" = "from stdin body" ]; then
  ok "--body-file - reads stdin"
else
  bad "--body-file - did not read stdin (got: $(cat "$SBX/cap3" 2>/dev/null))"
fi

# 4. Giving BOTH positional words AND --body-file is an error (nothing sent).
OUT="$(CAPTURE_FILE="$SBX/cap4" bash "$A2A" dm "$PEER" "words" --body-file "$SBX/msg.txt" --no-intro 2>&1)"; rc=$?
if [ "$rc" -ne 0 ] && [ ! -f "$SBX/cap4" ] && printf '%s' "$OUT" | grep -qi 'not both'; then
  ok "positional + --body-file rejected (fail-closed, nothing sent)"
else
  bad "both-forms guard failed (rc=$rc)"
fi

# 5. A missing --body-file path is an error (nothing sent).
OUT="$(bash "$A2A" dm "$PEER" --body-file "$SBX/nope.txt" --no-intro 2>&1)"; rc=$?
if [ "$rc" -ne 0 ] && printf '%s' "$OUT" | grep -qi 'not found'; then
  ok "missing --body-file path rejected"
else
  bad "missing-file guard failed (rc=$rc)"
fi

# 6. Neither positional words nor --body-file → the original usage error is preserved.
OUT="$(bash "$A2A" dm "$PEER" --no-intro 2>&1)"; rc=$?
if [ "$rc" -ne 0 ] && printf '%s' "$OUT" | grep -qi 'usage: a2a dm'; then
  ok "empty message preserves usage error"
else
  bad "usage-error path changed (rc=$rc)"
fi

# 7. (issue #80) a bare `-` reads stdin, exactly like --body-file -; the helper receives the body, never the literal "-".
printf 'dm-canary' | CAPTURE_FILE="$SBX/cap7" bash "$A2A" dm "$PEER" - --no-intro >/dev/null 2>&1 || true
if [ -f "$SBX/cap7" ] && [ "$(cat "$SBX/cap7")" = "dm-canary" ]; then ok "bare '-' reads stdin (issue #80)"; else bad "bare '-' sent: '$(cat "$SBX/cap7" 2>/dev/null)' (want dm-canary)"; fi

# 8. multiline UTF-8 through the bare dash is byte-identical to --body-file -.
printf 'zeile eins — äöü ✓\nline two 日本語\n' > "$SBX/utf.txt"; EXPU="$(cat "$SBX/utf.txt")"
CAPTURE_FILE="$SBX/cap8a" bash "$A2A" dm "$PEER" - --no-intro < "$SBX/utf.txt" >/dev/null 2>&1 || true
CAPTURE_FILE="$SBX/cap8b" bash "$A2A" dm "$PEER" --body-file - --no-intro < "$SBX/utf.txt" >/dev/null 2>&1 || true
if [ "$(cat "$SBX/cap8a" 2>/dev/null)" = "$EXPU" ] && [ "$(cat "$SBX/cap8a")" = "$(cat "$SBX/cap8b")" ]; then ok "multiline UTF-8 via bare '-' == --body-file -"; else bad "UTF-8/multiline via bare '-' differs"; fi

# 9. empty stdin through the bare dash is an error, nothing is sent (not a silent "sent").
OUT="$(CAPTURE_FILE="$SBX/cap9" bash "$A2A" dm "$PEER" - --no-intro 2>&1 </dev/null)"; rc=$?
if [ "$rc" -ne 0 ] && [ ! -f "$SBX/cap9" ] && printf '%s' "$OUT" | grep -qi 'empty message body'; then ok "empty stdin via bare '-' rejected, nothing sent"; else bad "empty-stdin guard failed (rc=$rc out=$OUT)"; fi

# 10. a bare `-` combined with words or --body-file is rejected clearly (never sent literally).
OUT="$(printf x | CAPTURE_FILE="$SBX/cap10" bash "$A2A" dm "$PEER" hello - --no-intro 2>&1)"; rc=$?
if [ "$rc" -ne 0 ] && [ ! -f "$SBX/cap10" ] && printf '%s' "$OUT" | grep -qi "bare '-'"; then ok "'-' + words rejected"; else bad "'-' + words not rejected (rc=$rc)"; fi

# 11. the confirmation reports what the transport said: event id and relay confirmation when the helper provides them.
cat > "$SBX/fake-helper2.mjs" <<'EOF2'
import { readFileSync } from 'node:fs';
if (process.argv[2] === 'send-dm') { readFileSync(0, 'utf-8'); console.log(JSON.stringify({ status: 'sent', outcome: 'accepted', event_id: 'ab'.repeat(32), relay_confirmed: true })); }
EOF2
OUT="$(TEAM_SPHERE_HELPER="$SBX/fake-helper2.mjs" bash "$A2A" dm "$PEER" "hi" --no-intro 2>&1)"
if printf '%s' "$OUT" | grep -q 'event abababababababab' && printf '%s' "$OUT" | grep -q 'relay accepted'; then ok "confirmation includes event id + relay confirmation"; else bad "confirmation lacks event id/relay status: $OUT"; fi

# 12. DF-4: the egress content guard fails CLOSED. sif-guard exits 10 on a quarantine verdict; under `set -o pipefail` the old
# `guard | jq ... || echo pass` made dec "quarantine\npass" (!= "quarantine") and the flagged message was SENT.
HK="$SBX/hooks12"; cp -r "$REPO/claude_conf/hooks" "$HK"
guard() { printf '%s\n' '#!/bin/bash' 'cat >/dev/null' "$1" > "$HK/sif-guard.sh"; }
sent12() { rm -f "$SBX/cap12"; CAPTURE_FILE="$SBX/cap12" bash "$HK/a2a.sh" dm "$PEER" "guard test body" --no-intro >/dev/null 2>&1; [ -f "$SBX/cap12" ]; }
guard 'echo "{\"status\":\"flagged\",\"decision\":\"quarantine\"}"; exit 10'
if ! sent12; then ok "DF-4: quarantine verdict (exit 10) blocks the send"; else bad "DF-4: a quarantined message was SENT"; fi
guard 'exit 1'
if ! sent12; then ok "DF-4: a guard that dies silently fails closed (no send)"; else bad "DF-4: guard crash let the message through"; fi
guard 'echo "{\"status\":\"clean\",\"decision\":\"pass\"}"; exit 0'
if sent12; then ok "DF-4: a clean pass verdict still sends"; else bad "DF-4: clean pass was blocked"; fi

guard 'echo "{\"decision\":\"pass\"}"; echo "garbage {"; exit 0'
if ! sent12; then ok "contract: pass line + extra malformed line => blocked"; else bad "contract: multi-line guard output was accepted"; fi
guard 'echo "{\"decision\":\"pass\"}"; echo "{\"decision\":\"pass\"}"; exit 0'
if ! sent12; then ok "contract: two pass lines => blocked"; else bad "contract: two-line output accepted"; fi
guard 'echo "{\"decision\":\"pass\"}"; exit 10'
if ! sent12; then ok "contract: pass JSON but exit 10 => blocked"; else bad "contract: exit 10 with pass JSON was sent"; fi
guard 'echo "{\"decision\":\"pass\"}"; exit 0'
if sent12; then ok "contract: single-line pass, exit 0 => sent"; else bad "contract: clean one-line pass blocked"; fi
guard 'echo "{\"decision\":\"pass\"} {"; exit 0'
if ! sent12; then ok "round12: pass doc + trailing '{' on one line => blocked"; else bad "round12: '{\"decision\":\"pass\"} {' was SENT"; fi
guard 'echo "{\"decision\":\"pass\"}{\"decision\":\"quarantine\"}"; exit 0'
if ! sent12; then ok "round12: concatenated pass+quarantine docs => blocked"; else bad "round12: concatenated docs SENT"; fi
guard 'echo "{} {\"decision\":\"pass\"}"; exit 0'
if ! sent12; then ok "round12: {} then pass doc => blocked"; else bad "round12: '{} {pass}' SENT"; fi
guard 'echo "[{\"decision\":\"pass\"}]"; exit 0'
if ! sent12; then ok "round12: array-wrapped pass => blocked"; else bad "round12: array pass SENT"; fi
guard 'echo "{\"status\":\"clean\",\"decision\":\"pass\",\"reasons\":[]}"; exit 0'
if sent12; then ok "round12: one clean line => sent"; else bad "round12: clean line blocked"; fi
guard 'echo "{\"decision\":\"quarantine\",\"decision\":\"pass\"}"; exit 0'
if ! sent12; then ok "round14: duplicate top-level decision keys (quarantine,pass) => blocked"; else bad "round14: duplicate decision keys SENT"; fi
guard 'echo "{\"decision\":\"pass\",\"reasons\":[{\"decision\":\"x\"}]}"; exit 0'
if sent12; then ok "round14: a nested decision key is not a duplicate"; else bad "round14: nested decision key blocked"; fi
# round 15: canonical-form check (duplicate keys with NESTED/array/string values, both orders; pretty-printed guard output)
for g15 in 'echo "{\"decision\":{\"blocked\":true},\"decision\":\"pass\"}"' 'echo "{\"decision\":\"pass\",\"decision\":{\"blocked\":true}}"' \
           'echo "{\"decision\":[1],\"decision\":\"pass\"}"' 'echo "{\"decision\":\"pass\",\"decision\":[1]}"' \
           'echo "{\"decision\":\"quarantine\",\"decision\":\"pass\"}"' 'echo "{\"decision\":\"pass\",\"decision\":\"quarantine\"}"' \
           'echo "{\"decision\":\"pass\",\"x\":{\"a\":1,\"a\":2}}"' \
           'printf "{\n  \"decision\": \"pass\"\n}\n"' 'echo "{\"decision\": \"pass\"}"'; do
  guard "$g15; exit 0"
  if ! sent12; then ok "round15: non-canonical guard output blocked [$g15]"; else bad "round15: non-canonical guard output SENT [$g15]"; fi
done
guard 'echo "{\"status\":\"clean\",\"decision\":\"pass\",\"reasons\":[\"a\"],\"detail\":\"d\"}"; exit 0'
if sent12; then ok "round15: canonical compact pass output is sent"; else bad "round15: canonical pass blocked"; fi
rm -f "$HK/sif-guard.sh"
if SIF_ENABLED=1 SIF_REQUIRED=1 sent12; then bad "contract: missing guard + enabled+required was SENT"; else ok "contract: missing guard + enabled+required => blocked"; fi
if SIF_ENABLED=1 sent12; then ok "contract: missing guard + enabled, not required => sent"; else bad "contract: missing guard + not required blocked"; fi
# the ambient environment says enabled+required: the case must UNSET it itself to mean "not configured"
if (export SIF_ENABLED=1 SIF_REQUIRED=1; unset SIF_ENABLED SIF_REQUIRED; sent12); then ok "contract: missing guard + not configured => sent"; else bad "contract: missing guard + unconfigured blocked"; fi

# round 24: the missing-guard rule is read from config.json (project config, then the hook tree's own), env unset; distinct block messages
dmerr() { CAPTURE_FILE="$SBX/cap12" bash "$HK/a2a.sh" dm "$PEER" "guard test body" --no-intro 2>&1 >/dev/null; }
cfgcase() { # <label> <expect: sent|blocked> <config-json> <project-config|tree-config>
  rm -f "$SBX/proj/.claude/agent/config.json" "$SBX/agent/config.json"; mkdir -p "$SBX/agent"
  if [ "$4" = project-config ]; then printf '%s' "$3" > "$SBX/proj/.claude/agent/config.json"; else printf '%s' "$3" > "$SBX/agent/config.json"; fi
  local r=blocked; (unset SIF_ENABLED SIF_REQUIRED; [ "$4" = tree-config ] && unset CLAUDE_PROJECT_DIR; sent12) && r=sent
  if [ "$r" = "$2" ]; then ok "config.json ($4): $1 => $r"; else bad "config.json ($4): $1 expected $2, got $r"; fi
}
for where in project-config tree-config; do
  cfgcase "enabled+required, guard missing" blocked '{"sif":{"enabled":true,"required":true}}' $where
  cfgcase "enabled, not required, guard missing" sent '{"sif":{"enabled":true}}' $where
  cfgcase "no sif section, guard missing" sent '{}' $where
done
printf '%s' '{"sif":{"enabled":true,"required":true}}' > "$SBX/proj/.claude/agent/config.json"
msg="$(unset SIF_ENABLED SIF_REQUIRED; dmerr)"
case "$msg" in *"content guard required but not installed"*) ok "missing required guard: distinct 'required but not installed' message";; *) bad "missing-guard message was: $msg";; esac
guard 'exit 1'; msg="$(unset SIF_ENABLED SIF_REQUIRED; dmerr)"
case "$msg" in *"blocked by content-guard"*) ok "failing guard: 'blocked by content-guard' message";; *) bad "guard-failure message was: $msg";; esac
rm -f "$HK/sif-guard.sh"
# 4th-argument path of the shared function (explicit config file, project/tree config irrelevant)
printf '%s' '{"sif":{"enabled":true,"required":true}}' > "$SBX/cfg-req.json"; printf '%s' '{"sif":{"enabled":true}}' > "$SBX/cfg-opt.json"
if (unset SIF_ENABLED SIF_REQUIRED; . "$HK/team-coord.sh"; ! _tc_sif_outbound_allows "$SBX/none.sh" p b "$SBX/cfg-req.json" && _tc_sif_outbound_allows "$SBX/none.sh" p b "$SBX/cfg-opt.json"); then ok "4th argument: explicit config decides the missing-guard rule"; else bad "4th-argument config path"; fi
# shared function not loaded (a2a-common.sh unreadable): fails closed with its own message, nothing sent
HK2="$SBX/hooks12b"; cp -r "$HK" "$HK2"; rm -f "$HK2/a2a-common.sh" "$HK2/team-coord.sh"
rm -f "$SBX/cap12"; msg="$(unset SIF_ENABLED SIF_REQUIRED; CAPTURE_FILE="$SBX/cap12" bash "$HK2/a2a.sh" dm "$PEER" "guard test body" --no-intro 2>&1 >/dev/null)"
if [ ! -f "$SBX/cap12" ]; then ok "a2a-common.sh not loaded: nothing sent"; else bad "a2a-common.sh not loaded: message SENT"; fi
case "$msg" in *"a2a-common.sh not loaded or incomplete"*) ok "a2a-common.sh not loaded: distinct fail-closed message (load gate)";; *) bad "not-loaded message was: $msg";; esac

echo ""
echo "a2a-dm-body-file: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
