#!/bin/bash
# Hermetic test: `a2a.sh dm` ends with the "legacy DM: no receipt, no tracking" note (it does NOT claim the DM never wakes: it can), and `a2a.sh probe <peer>` /
# `verify` are safe and honest: strict --timeout validation BEFORE anything is sent, a valid-npub (checksum) check, no false registry warning for hex/npub of a
# known peer, the outbound content guard, an inconclusive (not "unreachable") verdict on silence, and a loud failure when a2a-probe.sh is missing.
# TEAM_SPHERE_HELPER is a FAKE helper (no relay, no SDK, no network); FAKE_ECHO=1 returns the probe body (a peer that answered), FAKE_RC makes send-dm fail
# like the real helper's exit codes; the fake records every send in $FAKE_SENT (absent file = nothing was sent).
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
  writeFileSync(sent, readFileSync(0, 'utf-8') + '\n' + process.argv[3]);
  const rc = parseInt(process.env.FAKE_RC || '0', 10); const ev = 'cd'.repeat(32);
  console.log(JSON.stringify({ status: rc === 0 ? 'sent' : 'rejected', event_id: ev, reason: 'blocked', relay_confirmed: rc === 0 }));
  process.exit(rc);
}
if (process.argv[2] === 'check-messages') {
  let body = ''; try { body = readFileSync(sent, 'utf-8'); } catch {}
  console.log(JSON.stringify({ messages: process.env.FAKE_ECHO === '1' ? [{ id: 'm1', body, from: process.env.FAKE_FROM || '' }] : [] }));
  process.exit(0);
}
process.exit(0);
EOF

export CLAUDE_PROJECT_DIR="$SBX/proj" COORD_ROOT="$SBX/coord" TEAM_SPHERE_HELPER="$SBX/fake-helper.mjs" \
  TEAM_IDENTITY_FILE="$SBX/proj/.claude/agent/identity.json" AGENT_REGISTRY_FILE="$SBX/registry.json" TEAM_SELF_NAME="test-self" \
  FAKE_SENT="$SBX/sent" A2A_PROBE_POLL=1
# a hooks copy whose ticket.sh self-test is stubbed (the real one needs the SDK and is not what is under test): `verify` can then reach its send step
H2="$SBX/h2"; mkdir -p "$H2"; cp -r "$REPO/claude_conf/hooks/." "$H2/"; printf '#!/bin/bash\nexit 0\n' > "$H2/ticket.sh"
V2="$H2/a2a.sh"
HEX="$(printf 'ab%.0s' $(seq 32))"
HEXUP="$(printf '%s' "$HEX" | tr 'a-f' 'A-F')"

echo "== dm: the legacy note says what is true =="
OUT="$(bash "$A2A" dm "$HEX" hello --no-intro 2>&1)"; rc=$?
if [ "$rc" = 0 ] && has "$OUT" 'legacy DM: no delivery receipt and no delivery tracking' && has "$OUT" 'wake being enabled' && has "$OUT" 'authorized with chat and in its wake allowlist' && has "$OUT" 'a2a-send for a confirmed, tracked message'; then ok "dm prints the legacy-DM note"; else bad "dm note missing (rc=$rc): $OUT"; fi
if ! has "$OUT" 'never wakes'; then ok "the note never claims a legacy DM cannot wake (it can)"; else bad "false 'never wakes' claim is back: $OUT"; fi
OUT="$(FAKE_RC=3 bash "$A2A" dm "$HEX" hello --no-intro 2>&1)"
if ! has "$OUT" 'legacy DM:'; then ok "no note on a failed send"; else bad "note printed although nothing was sent"; fi

echo "== probe: unknown peer, no reply =="
rm -f "$SBX/sent"
OUT="$(bash "$A2A" probe "$HEX" --timeout 2 2>&1)"; rc=$?
if [ "$rc" = 2 ] && has "$OUT" "resolved     $HEX" && has "$OUT" "hex pubkey   $HEX" && has "$OUT" 'NOT in the local registry' && has "$OUT" 'VERDICT: no reply within 2s (inconclusive)' && has "$OUT" 'a2a-send'; then ok "inconclusive verdict, registry miss named"; else bad "probe no-reply output wrong (rc=$rc): $OUT"; fi
if ! has "$OUT" 'unreachable' && ! has "$OUT" 'stale/wrong npub or daemon down'; then ok "silence is never called 'unreachable' / blamed on the npub"; else bad "premature blame in the verdict: $OUT"; fi

echo "== probe: reply =="
OUT="$(FAKE_ECHO=1 FAKE_FROM="$HEX" bash "$A2A" probe "$HEX" --timeout 3 2>&1)"; rc=$?
if [ "$rc" = 0 ] && has "$OUT" 'VERDICT: peer reachable: it replied with the token' && has "$OUT" 'does NOT prove the peer did'; then ok "reachable verdict"; else bad "probe reply output wrong (rc=$rc): $OUT"; fi

echo "== probe: a known peer gets no false registry warning (hex lower/upper, npub) =="
bash "$REG" authorize "$HEX" chat --owner >/dev/null 2>&1
NPUB="$(bash "$REG" get "$HEX" | jq -r .npub)"
NPUBUP="$(printf '%s' "$NPUB" | tr 'a-z' 'A-Z')"
for arg in "$HEX" "$HEXUP" "$NPUB" "$NPUBUP"; do
  OUT="$(FAKE_ECHO=1 FAKE_FROM="$HEX" bash "$A2A" probe "$arg" --timeout 3 2>&1)"; rc=$?
  if [ "$rc" = 0 ] && has "$OUT" 'registry     authorized' && has "$OUT" "hex pubkey   $HEX" && ! has "$OUT" '[WARN]'; then ok "no [WARN], registry shown, for $(printf '%s' "$arg" | cut -c1-12)..."; else bad "false warning or wrong output for '$arg' (rc=$rc): $OUT"; fi
done

echo "== probe: a mistyped npub (bad checksum) is refused BEFORE anything is sent =="
BAD="$(printf '%s' "$NPUB" | sed 's/.$/q/; s/^\(.*\)\(.\)q$/\1\2q/')"; [ "$BAD" != "$NPUB" ] || BAD="${NPUB%?}p"
rm -f "$SBX/sent"
OUT="$(bash "$A2A" probe "$BAD" --timeout 2 2>&1)"; rc=$?
if [ "$rc" = 1 ] && has "$OUT" 'not decodable' && has "$OUT" 'VERDICT: not probed: invalid identity' && [ ! -e "$SBX/sent" ]; then ok "bad checksum: not probed, nothing sent"; else bad "bad npub handling wrong (rc=$rc, sent=$([ -e "$SBX/sent" ] && echo yes || echo no)): $OUT"; fi
rm -f "$SBX/sent"
OUT="$(bash "$A2A" probe npub1notavalidnpub --timeout 1 2>&1)"
if has "$OUT" 'not decodable' && [ ! -e "$SBX/sent" ]; then ok "garbage npub: not probed"; else bad "garbage npub: $OUT"; fi

echo "== probe: a mixed-case npub is invalid bech32 (refused before anything is sent) =="
MIXED="npub1$(printf '%s' "${NPUB#npub1}" | tr 'a-z' 'A-Z')"   # lower-case prefix + upper-case tail = mixed case
rm -f "$SBX/sent"
OUT="$(bash "$A2A" probe "$MIXED" --timeout 2 2>&1)"; rc=$?
if [ "$rc" = 1 ] && has "$OUT" 'not decodable' && has "$OUT" 'no mixed case' && [ ! -e "$SBX/sent" ]; then ok "mixed-case npub: not probed, nothing sent"; else bad "mixed-case npub accepted (rc=$rc, sent=$([ -e "$SBX/sent" ] && echo yes || echo no)): $OUT"; fi

echo "== probe: only a reply FROM the probed peer counts =="
OUT="$(FAKE_ECHO=1 FAKE_FROM="$(printf 'ee%.0s' $(seq 32))" bash "$A2A" probe "$HEX" --timeout 2 2>&1)"; rc=$?
if [ "$rc" = 2 ] && has "$OUT" 'inconclusive'; then ok "a token echoed by a different sender is not an answer"; else bad "reply from another key accepted (rc=$rc): $OUT"; fi

echo "== probe: the registry is looked up by the RESOLVED key, not the raw name (name shared with a pending entry) =="
HEX2="$(printf 'cd%.0s' $(seq 32))"; HEX3="$(printf 'ef%.0s' $(seq 32))"
bash "$REG" authorize "$HEX2" chat --owner >/dev/null 2>&1; bash "$REG" set-name "$HEX2" dupname >/dev/null 2>&1
bash "$REG" upsert-pending --pubkey "$HEX3" --name dupname --type dm >/dev/null 2>&1
OUT="$(FAKE_ECHO=1 FAKE_FROM="$HEX2" bash "$A2A" probe dupname --timeout 3 2>&1)"; rc=$?
if [ "$rc" = 0 ] && has "$OUT" "hex pubkey   $HEX2" && has "$OUT" 'registry     authorized' && ! has "$OUT" 'NOT in the local registry'; then ok "an ambiguous raw name still shows the authorized entry (resolved key used)"; else bad "registry looked up by the raw name (rc=$rc): $OUT"; fi

echo "== verify --peer applies the same identity checks (nothing sent for an invalid peer) =="
rm -f "$SBX/sent"
OUT="$(bash "$V2" verify --peer "$BAD" --timeout 2 2>&1)"; rc=$?
if [ "$rc" = 1 ] && has "$OUT" 'not decodable' && has "$OUT" 'RESULT: FAIL (peer: invalid identity' && [ ! -e "$SBX/sent" ]; then ok "verify --peer with a bad npub: refused, nothing sent"; else bad "verify --peer sent to an unchecked argument (rc=$rc, sent=$([ -e "$SBX/sent" ] && echo yes || echo no)): $OUT"; fi
OUT="$(bash "$V2" verify --peer "$HEX" --timeout 2 2>&1)"
if has "$OUT" "hex pubkey   $HEX" && has "$OUT" 'registry     authorized' && has "$OUT" 'inconclusive'; then ok "verify --peer shows the identity/registry lines and calls silence inconclusive"; else bad "verify --peer output: $OUT"; fi

echo "== probe/verify: --timeout is validated BEFORE anything is sent =="
for args in "--timeout" "--timeout abc" "--timeout 0" "--timeout 99999" "--timeout -5" '--timeout a[$(touch '"$SBX"'/pwned)]'; do
  rm -f "$SBX/sent" "$SBX/pwned"
  # shellcheck disable=SC2086
  OUT="$(bash "$A2A" probe "$HEX" $args 2>&1)"; rc=$?
  if [ "$rc" = 1 ] && [ ! -e "$SBX/sent" ] && [ ! -e "$SBX/pwned" ] && has "$OUT" 'nothing sent'; then ok "probe $args: rejected, nothing sent"; else bad "probe $args (rc=$rc, sent=$([ -e "$SBX/sent" ] && echo yes || echo no), pwned=$([ -e "$SBX/pwned" ] && echo yes || echo no)): $OUT"; fi
done
rm -f "$SBX/sent" "$SBX/pwned"
OUT="$(bash "$A2A" verify --peer "$HEX" --timeout 2>&1)"; rc=$?
if [ "$rc" = 1 ] && [ ! -e "$SBX/sent" ] && has "$OUT" 'nothing sent'; then ok "verify --timeout without a value: rejected (no endless loop)"; else bad "verify --timeout (rc=$rc): $OUT"; fi
OUT="$(bash "$A2A" verify --timeout 'x$(touch '"$SBX"'/pwned)' 2>&1)"; rc=$?
if [ "$rc" = 1 ] && [ ! -e "$SBX/pwned" ]; then ok "verify --timeout with a command substitution: rejected, nothing executed"; else bad "verify injection (rc=$rc, pwned=$([ -e "$SBX/pwned" ] && echo yes || echo no))"; fi

echo "== probe: relay refusal =="
OUT="$(FAKE_RC=3 bash "$A2A" probe "$HEX" --timeout 2 2>&1)"; rc=$?
if [ "$rc" = 1 ] && has "$OUT" 'REJECTED by relay' && has "$OUT" 'VERDICT: probe not sent'; then ok "refused send is never 'inconclusive'"; else bad "refusal output wrong (rc=$rc): $OUT"; fi

echo "== probe: the outbound content guard applies (required guard, none installed) =="
cp "$SBX/proj/.claude/agent/config.json" "$SBX/config.bak"
echo '{"sif":{"enabled":true,"required":true}}' > "$SBX/proj/.claude/agent/config.json"
rm -f "$SBX/sent"
OUT="$(bash "$A2A" probe "$HEX" --timeout 2 2>&1)"; rc=$?
if [ "$rc" = 1 ] && [ ! -e "$SBX/sent" ] && has "$OUT" 'outbound blocked by content-guard - NOT sent'; then ok "probe is blocked (nothing sent) by a required guard that does not pass"; else bad "guard bypass (rc=$rc, sent=$([ -e "$SBX/sent" ] && echo yes || echo no)): $OUT"; fi
mkdir -p "$SBX/h3"; cp -r "$REPO/claude_conf/hooks/." "$SBX/h3/"; rm -f "$SBX/h3/sif-guard.sh"
OUT="$(bash "$SBX/h3/a2a.sh" probe "$HEX" --timeout 2 2>&1)"; rc=$?
if [ "$rc" = 1 ] && [ ! -e "$SBX/sent" ] && has "$OUT" 'content guard required but not installed - NOT sent'; then ok "required-but-missing guard is worded like a2a dm says it (not 'blocked by')"; else bad "missing-guard wording (rc=$rc): $OUT"; fi
cp "$SBX/config.bak" "$SBX/proj/.claude/agent/config.json"

echo "== probe: an unreadable registry is an ERROR, not 'no such peer' =="
mkdir -p "$SBX/regdir"
OUT="$(AGENT_REGISTRY_FILE="$SBX/regdir" bash "$A2A" probe somepeername --timeout 2 2>&1)"; rc=$?
if [ "$rc" = 1 ] && has "$OUT" 'registry could not be READ' && ! has "$OUT" 'unresolvable peer name'; then ok "registry unreadable is reported as such"; else bad "unreadable registry mis-reported (rc=$rc): $OUT"; fi

echo "== a2a.sh fails loudly when a2a-probe.sh is missing =="
mkdir -p "$SBX/hooks-copy"; cp -r "$REPO/claude_conf/hooks/." "$SBX/hooks-copy/"; rm -f "$SBX/hooks-copy/a2a-probe.sh"
OUT="$(bash "$SBX/hooks-copy/a2a.sh" verify 2>&1)"; rc=$?
if [ "$rc" = 3 ] && has "$OUT" 'a2a-probe.sh is missing'; then ok "missing a2a-probe.sh: rc 3 and a named error"; else bad "silent degradation (rc=$rc): $OUT"; fi

echo "== skill + docs carry the trigger, the decision tree and the corrected claims =="
SK="$REPO/claude_conf/skills/a2a/SKILL.md"; DOC="$REPO/docs/a2a-bridge.md"
if head -4 "$SK" | grep -qi 'not waking' && head -4 "$SK" | grep -qi 'read A2A messages'; then ok "skill description triggers on 'not waking' / 'read A2A messages'"; else bad "skill description lacks the triggers"; fi
if grep -q '^## Receiving messages' "$SK" && grep -q 'a2a-session.mjs' "$SK" && grep -q 'a2a.sh probe' "$SK" && grep -q 'Receiving messages in an interactive session' "$DOC"; then ok "skill section + canonical doc present"; else bad "receiving section missing"; fi
if ! grep -rqi 'never wakes the recipient\|legacy `a2a.sh dm` kind \*\*never wakes\|(legacy `a2a dm` never does)' "$SK" "$DOC" "$REPO/claude_conf/CLAUDE.md" "$REPO/AGENTS.md"; then ok "no doc claims a legacy DM never wakes"; else bad "false 'never wakes' claim in the docs"; fi
if grep -q 'a2a-wake.sh disable' "$DOC" && grep -q 'enabled: false' "$DOC" && grep -q 'owner' "$DOC" && grep -q 'EMPTY list allows every authorized peer' "$DOC" && grep -q 'a2a-worker.mjs requeue <id> --project' "$DOC" && ! grep -q -- '--new-thread --topic T --to PEER --text-file F   *(NOT' "$SK"; then ok "decision tree: disable->register->unregister->enable, owner decisions, empty allowlist, full requeue command"; else bad "decision tree corrections missing"; fi

if grep -q 'a2a-wake.sh uninstall-units' "$DOC" && grep -q 'a2a-wake.sh uninstall-units' "$SK" && grep -q 'systemctl --user list-units | grep unicity-a2a' "$DOC" && grep -q 'REINSTALLS the units' "$DOC" && grep -q -- '--pid <claude pid>' "$DOC" && grep -q -- '~/.claude/sessions/\*.json' "$DOC" && grep -q 'TRUSTS the pid' "$SK"; then ok "C->B switch: uninstall-units, units reinstalled by the rollback enable, register --pid with its caveats"; else bad "C->B switch docs incomplete"; fi
echo
echo "a2a-probe-dm-note: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
