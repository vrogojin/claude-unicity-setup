#!/bin/bash
# Hermetic test suite for one-time invite tickets (ticket.sh + sphere-helper ticket-sign/verify
# + v2 short tickets + classify-inbound routing). No live relay: emits are TEAM_DRY_RUN=1;
# the v2 relay publish/fetch goes through TICKET_RELAY_STUB (file-drop with the same JSON
# contract as the raw-ws path); inbound is crafted exactly as the daemon delivers it
# ({from:<hex>, body:<envelope-json>}) and fed to ingest-*.
# Real schnorr + AES-GCM crypto IS exercised, so a resolvable node_modules is required.
set -uo pipefail
# every line gets a CR before its line feed (the last one too, even unterminated), built by printf: BSD sed reads \r as "r" and MSYS strips/mangles a raw CR
crlf_lines() { local l; while IFS= read -r l || [ -n "$l" ]; do printf "%s\r\n" "$l"; done; }

REPO="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
HOOKS="$REPO/claude_conf/hooks"
HELPER="$REPO/lib/sphere-helper.mjs"
TICKET="$HOOKS/ticket.sh"
PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "  PASS: $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  FAIL: $1"; }

# --- sandbox ---
SBX="$(mktemp -d)"; trap 'rm -rf "$SBX"' EXIT
mkdir -p "$SBX/proj/.claude/agent" "$SBX/coord"
export CLAUDE_PROJECT_DIR="$SBX/proj" COORD_ROOT="$SBX/coord" \
  TEAM_SPHERE_HELPER="$HELPER" TEAM_IDENTITY_FILE="$SBX/proj/.claude/agent/identity.json" \
  AGENT_REGISTRY_FILE="$SBX/registry.json" TEAM_SELF_NAME="test-coord" TEAM_DRY_RUN=1 \
  TICKET_RELAY_STUB="$SBX/relay"
NP="$(cd "$(dirname "$HELPER")/.." && pwd)/node_modules"
helper() { NODE_PATH="$NP:${NODE_PATH:-}" node "$HELPER" "$@"; }
# ticket-sign/ticket-verify take their secret-bearing input on STDIN (never argv) — mirror
# how ticket.sh calls them, so the suite exercises the real no-argv-leak path.
hsign()   { printf '%s' "$2" | helper ticket-sign --identity "$1"; }   # <identity> <payload>
hverify() { printf '%s' "$1" | helper ticket-verify; }                 # <event>  (JSON on stdin)

helper create-identity > "$SBX/proj/.claude/agent/identity.json" 2>/dev/null
echo '{"agent_nametag":"test-coord"}' > "$SBX/proj/.claude/agent/config.json"
if ! jq -e .npub "$SBX/proj/.claude/agent/identity.json" >/dev/null 2>&1; then
  echo "SKIP: sphere-helper/SDK not resolvable (node_modules missing) — cannot run crypto tests"; exit 0
fi

# helpers
# reference base64url encoder (padded, unwrapped): GNU basenc where present, else base64 (stock macOS has no basenc)
b64url_ref() { if command -v basenc >/dev/null 2>&1; then basenc --base64url -w0; else base64 | tr -d '\n' | tr '+/' '-_'; fi; }
new_peer() { helper create-identity > "$SBX/$1.json" 2>/dev/null; local n; n="$(jq -r .npub "$SBX/$1.json")"; local h; h="$(helper npub-to-hex "$n" 2>/dev/null | jq -r .hex)"; echo "$n $h"; }
issue()    { bash "$TICKET" issue "$@" 2>/dev/null; }
# v2 short tickets: the string IS the secret; tid derives from its hash.
secret_of(){ printf '%s' "${1#ut2_}"; }
tid_of()   { printf 't%s' "$(printf '%s' "${1#ut2_}" | sha256sum | cut -c1-12)"; }
# Resolve a v2 ticket's verified payload via the stub relay (mirrors tk_redeem's fetch+verify).
v2_payload_of() {
  local sec; sec="$(secret_of "$1")"
  local d;   d="$(printf '%s' "$sec" | sha256sum | awk '{print $1}')"
  local evs; evs="$(helper relay-fetch --dtag "$d" 2>/dev/null)"
  printf '%s' "$evs" | jq -c --arg s "$sec" '{secret:$s,events:.events}' | helper ticket2-verify 2>/dev/null | jq -c '.payload'
}
# v1 legacy extractors (for the --v1 compat tests).
v1_secret_of(){ local ev; ev="$(bash "$TICKET" decode "$1" 2>/dev/null)"; hverify "$ev" 2>/dev/null | jq -r '.payload.secret'; }
v1_tid_of()   { local ev; ev="$(bash "$TICKET" decode "$1" 2>/dev/null)"; hverify "$ev" 2>/dev/null | jq -r '.payload.tid'; }
redeem_msg(){ jq -nc --arg from "$1" --arg tid "$2" --arg secret "$3" --arg npub "$4" \
  '{from:$from,id:("m"+$tid+$from[0:6]),body:({a2a:"1",kind:"ticket.redeem",payload:{tid:$tid,secret:$secret,npub:$npub,name:"peer"}}|tojson)}'; }
authst(){ jq -r --arg h "$1" '.agents[$h].status // "absent"' "$SBX/registry.json"; }
tkst()  { jq -r --arg t "$1" '.tickets[]? | select(.tid==$t) | .status' "$SBX/coord/tickets.json"; }

echo "== 1. crypto: sign→verify, tamper, wrong-signer =="
read -r AN AH < <(new_peer alice)
P=$(jq -nc --arg iss "$AN" '{v:1,tid:"tcrypto000001",iss:$iss,issName:"a",relays:["wss://x"],secret:"s",caps:["consult"],grantBack:["consult"],exp:9999999999,bind:"",label:""}')
EV=$(hsign "$SBX/alice.json" "$P")
[ "$(hverify "$EV" | jq -r .valid)" = "true" ] && ok "valid ticket verifies" || bad "valid verify"
TAMP=$(echo "$EV" | jq -c '.content=(.content+"AA")')
[ "$(hverify "$TAMP" 2>/dev/null | jq -r '.valid')" = "false" ] && ok "tampered rejected" || bad "tampered"
EV2=$(hsign "$SBX/bob.json" "$P" 2>/dev/null); [ -z "$EV2" ] && { read -r BN BH < <(new_peer bob); EV2=$(hsign "$SBX/bob.json" "$P"); }
[ "$(hverify "$EV2" 2>/dev/null | jq -r '.reason')" = "iss-mismatch" ] && ok "wrong-signer (iss-mismatch)" || bad "wrong-signer"
# wrong-kind: a validly-signed NON-30777 event must be rejected before its content is trusted.
WK=$(printf '%s' "$P" | helper ticket-sign --identity "$SBX/alice.json" | jq -c '.kind=1')
[ "$(hverify "$WK" 2>/dev/null | jq -r '.reason')" = "wrong-kind" ] && ok "non-30777 kind rejected" || bad "wrong-kind not rejected"

echo "== 1b. v2 crypto: sign→publish→fetch→verify + commitment/tamper rejections =="
S2="$(LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 43)"
D2="$(printf '%s' "$S2" | sha256sum | awk '{print $1}')"
P2=$(jq -nc --arg iss "$AN" --arg s "$S2" '{secret:$s,payload:{iss:$iss,issName:"a",relays:["wss://x"],caps:["consult"],grantBack:["consult"],exp:9999999999,bind:"",label:"v2c"}}')
EV2=$(printf '%s' "$P2" | helper ticket2-sign --identity "$SBX/alice.json")
printf '%s' "$EV2" | helper relay-publish >/dev/null 2>&1
FE=$(helper relay-fetch --dtag "$D2" 2>/dev/null)
[ "$(printf '%s' "$FE" | jq '.events|length')" = "1" ] && ok "publish→fetch-by-#d round-trip" || bad "relay round-trip"
V2OK=$(printf '%s' "$FE" | jq -c --arg s "$S2" '{secret:$s,events:.events}' | helper ticket2-verify 2>/dev/null)
[ "$(printf '%s' "$V2OK" | jq -r .valid)" = "true" ] && [ "$(printf '%s' "$V2OK" | jq -r .payload.sh)" = "$D2" ] \
  && ok "v2 verify OK + hash commitment (payload.sh == sha256(secret) == #d)" || bad "v2 verify/commitment"
# event content is ciphertext: neither the secret nor the caps appear in the stored event
STORED="$SBX/relay/$(printf '%s' "$EV2" | jq -r .id).json"
if [ -f "$STORED" ] && ! grep -qF "$S2" "$STORED" && ! grep -qF '"caps"' "$STORED"; then
  ok "published event leaks neither secret nor plaintext payload"; else bad "relay event leaks payload"; fi
# wrong secret → no usable event (d-mismatch), fail closed
SW="$(LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 43)"
VW=$(printf '%s' "$FE" | jq -c --arg s "$SW" '{secret:$s,events:.events}' | helper ticket2-verify 2>/dev/null; true)
[ "$(printf '%s' "$VW" | jq -r .valid)" = "false" ] && ok "wrong secret rejected" || bad "wrong secret accepted!"
# impersonation: a validly-signed event by a NON-iss key whose payload names alice as iss
# (covers the copied-ciphertext-republished attack — same rejected check, iss-mismatch)
read -r CN CH < <(new_peer copycat)
FORGED=$(printf '%s' "$P2" | helper ticket2-sign --identity "$SBX/copycat.json" 2>/dev/null)
VF2=$(jq -nc --arg s "$S2" --argjson e "[$FORGED]" '{secret:$s,events:$e}' | helper ticket2-verify 2>/dev/null; true)
[ "$(printf '%s' "$VF2" | jq -r .reason)" = "iss-mismatch" ] && ok "non-iss signer rejected (iss-mismatch)" || bad "copycat event accepted: $VF2"
# tampered d-tag (repointed at another secret's hash) breaks the signature
TAMP2=$(printf '%s' "$EV2" | jq -c --arg d "$(printf '%s' "$SW" | sha256sum | awk '{print $1}')" '.tags=[["d",$d],.tags[1]]')
VT2=$(jq -nc --arg s "$SW" --argjson e "[$TAMP2]" '{secret:$s,events:$e}' | helper ticket2-verify 2>/dev/null; true)
[ "$(printf '%s' "$VT2" | jq -r .valid)" = "false" ] && ok "tampered d-tag rejected (sig covers the commitment)" || bad "tampered d accepted!"

echo "== 2. issue stores hash-only, ticket is one short line =="
T=$(issue --caps consult,claim-area --ttl 2h --name dev)
[ "$(jq -r '.tickets[-1] | has("secret")' "$SBX/coord/tickets.json")" = "false" ] && ok "no raw secret at rest" || bad "secret leak"
[ "$(printf '%s' "$T" | wc -l | tr -d " ")" = "0" ] && [ -n "$T" ] && ok "ticket is one copy-pasteable line" || bad "ticket format"
[ "${#T}" -le 64 ] && ok "ticket string ≤ 64 chars (${#T})" || bad "ticket too long: ${#T} chars"
printf '%s' "$T" | grep -Eq '^ut2_[A-Za-z0-9]{43}$' && ok "ut2_ + 43 alnum shape" || bad "unexpected v2 shape: $T"
EID=$(jq -r '.tickets[-1].eventId' "$SBX/coord/tickets.json")
[ -n "$EID" ] && [ -f "$SBX/relay/$EID.json" ] && ok "authorization event published at issue" || bad "no published event"

echo "== 3. happy path: redeem → redeemer authorized + grant emitted + ticket consumed =="
read -r RN RH < <(new_peer red)
TID=$(tid_of "$T"); SEC=$(secret_of "$T")
OUT=$(redeem_msg "$RH" "$TID" "$SEC" "$RN" | bash "$TICKET" ingest-redeem - 2>&1)
[ "$(authst "$RH")" = "authorized" ] && ok "redeemer authorized" || bad "redeemer not authorized"
[ "$(jq -rc --arg h "$RH" '.agents[$h].capabilities' "$SBX/registry.json")" = '["consult","claim-area"]' ] && ok "granted ticket caps" || bad "wrong caps"
echo "$OUT" | grep -q "DRY-RUN send.*ticket.grant" && ok "ticket.grant emitted" || bad "no grant emit"
[ "$(tkst "$TID")" = "redeemed" ] && ok "ticket consumed" || bad "ticket not consumed"

echo "== 4. replay from a DIFFERENT hex → deny already-redeemed, nothing authorized =="
read -r EN EH < <(new_peer eve)
OUT=$(redeem_msg "$EH" "$TID" "$SEC" "$EN" | bash "$TICKET" ingest-redeem - 2>&1)
echo "$OUT" | grep -q "already-redeemed" && ok "replay denied (already-redeemed)" || bad "replay not denied"
[ "$(authst "$EH")" = "absent" ] && ok "replayer NOT authorized" || bad "replayer authorized!"

echo "== 5. idempotent re-redeem: SAME hex → re-grant, single registry entry =="
OUT=$(redeem_msg "$RH" "$TID" "$SEC" "$RN" | bash "$TICKET" ingest-redeem - 2>&1)
echo "$OUT" | grep -q "DRY-RUN send.*ticket.grant" && ok "re-grant on same-hex re-redeem" || bad "no re-grant"

echo "== 6. bad secret → deny invalid, nothing authorized =="
T2=$(issue --caps consult --name b); TID2=$(tid_of "$T2")
read -r MN MH < <(new_peer mal)
OUT=$(redeem_msg "$MH" "$TID2" "WRONGSECRET" "$MN" | bash "$TICKET" ingest-redeem - 2>&1)
echo "$OUT" | grep -q "invalid" && ok "bad secret denied" || bad "bad secret not denied"
[ "$(authst "$MH")" = "absent" ] && ok "bad-secret sender not authorized" || bad "authorized on bad secret!"

echo "== 7. bind mismatch: --bind <alice>, redeem from red → deny, nothing authorized =="
TB=$(issue --caps consult --bind "$AN" --name bound); TIDB=$(tid_of "$TB"); SECB=$(secret_of "$TB")
OUT=$(redeem_msg "$RH" "$TIDB" "$SECB" "$RN" | bash "$TICKET" ingest-redeem - 2>&1)
echo "$OUT" | grep -q "bind-mismatch" && ok "bind mismatch denied" || bad "bind not enforced"
# and the bound peer (alice) CAN redeem it
OUT=$(redeem_msg "$AH" "$TIDB" "$SECB" "$AN" | bash "$TICKET" ingest-redeem - 2>&1)
[ "$(authst "$AH")" = "authorized" ] && ok "bound peer redeems ok" || bad "bound peer blocked"

echo "== 8. expiry: --ttl 1s, sleep, redeem → deny expired =="
TE=$(issue --caps consult --ttl 1s --name exp); TIDE=$(tid_of "$TE"); SECE=$(secret_of "$TE")
sleep 2
read -r XN XH < <(new_peer xp)
OUT=$(redeem_msg "$XH" "$TIDE" "$SECE" "$XN" | bash "$TICKET" ingest-redeem - 2>&1)
echo "$OUT" | grep -q "expired" && ok "expired ticket denied" || bad "expiry not enforced"
[ "$(authst "$XH")" = "absent" ] && ok "expired sender not authorized" || bad "authorized on expired!"

echo "== 9. wire cap-widening ignored: grant finalization uses LOCAL grantBack, not payload =="
# Redeemer side: record a redemption with grantBack=[consult], then feed a ticket.grant whose
# payload claims caps=[review-merge-pr] — the issuer must be authorized with LOCAL [consult].
read -r IN IH < <(new_peer iss9)
_rc_seed() { COORD_ROOT="$SBX/coord" bash -c '. '"$HOOKS"'/remote-coord.sh 2>/dev/null; _rc_write "'"$SBX"'/coord/redemptions.json" "$1" "${@:2}"'; }
jq -nc --arg iss "$IN" --arg hex "$IH" '{redemptions:[{tid:"tgrant9",issuerNpub:$iss,issuerHex:$hex,issuerName:"i9",grantBack:["consult"],exp:"2999-01-01T00:00:00Z",status:"sent",sentAt:"now",grantedAt:""}]}' > "$SBX/coord/redemptions.json"
GMSG=$(jq -nc --arg from "$IH" '{from:$from,id:"g9",body:({a2a:"1",kind:"ticket.grant",payload:{tid:"tgrant9",status:"granted",caps:["review-merge-pr","consult"],grantBack:["review-merge-pr"],issuerName:"i9"}}|tojson)}')
echo "$GMSG" | bash "$TICKET" ingest-grant - >/dev/null 2>&1
[ "$(authst "$IH")" = "authorized" ] && ok "issuer authorized via grant" || bad "grant not applied"
[ "$(jq -rc --arg h "$IH" '.agents[$h].capabilities' "$SBX/registry.json")" = '["consult"]' ] && ok "wire cap-widening IGNORED (local caps only)" || bad "wire caps leaked in!"

echo "== 10. grant from WRONG hex → ignored (no matching sent redemption) =="
read -r WN WH < <(new_peer wrong)
GMSG2=$(jq -nc --arg from "$WH" '{from:$from,id:"gw",body:({a2a:"1",kind:"ticket.grant",payload:{tid:"tgrant9",status:"granted",caps:["consult"],grantBack:["consult"]}}|tojson)}')
echo "$GMSG2" | bash "$TICKET" ingest-grant - >/dev/null 2>&1
[ "$(authst "$WH")" = "absent" ] && ok "grant from wrong hex ignored" || bad "wrong-hex grant applied!"

echo "== 11. concurrent double-redeem race: exactly one wins =="
TR=$(issue --caps consult --name race); TIDR=$(tid_of "$TR"); SECR=$(secret_of "$TR")
read -r R1N R1H < <(new_peer r1); read -r R2N R2H < <(new_peer r2)
redeem_msg "$R1H" "$TIDR" "$SECR" "$R1N" | bash "$TICKET" ingest-redeem - >/dev/null 2>&1 &
redeem_msg "$R2H" "$TIDR" "$SECR" "$R2N" | bash "$TICKET" ingest-redeem - >/dev/null 2>&1 &
wait
WINNERS=0
[ "$(authst "$R1H")" = "authorized" ] && WINNERS=$((WINNERS+1))
[ "$(authst "$R2H")" = "authorized" ] && WINNERS=$((WINNERS+1))
[ "$WINNERS" = "1" ] && ok "exactly one redeemer wins the race" || bad "race produced $WINNERS winners"

echo "== 12. revoke + reap =="
TV=$(issue --caps consult --name rev); TIDV=$(tid_of "$TV")
bash "$TICKET" revoke "$TIDV" >/dev/null 2>&1
[ "$(tkst "$TIDV")" = "revoked" ] && ok "revoke works" || bad "revoke failed"
read -r VN VH < <(new_peer rv)
OUT=$(redeem_msg "$VH" "$TIDV" "$(secret_of "$TV")" "$VN" | bash "$TICKET" ingest-redeem - 2>&1)
echo "$OUT" | grep -qiE "already-redeemed|invalid|deny" && ok "revoked ticket not redeemable" || bad "revoked still redeemable"

echo "== 13. rate-limit: >N failed redeems/hex/hr silently dropped (no oracle) =="
TL=$(TK_RATE_HEX_HOUR=3 issue --caps consult --name rl); TIDL=$(tid_of "$TL")
read -r LN LH < <(new_peer rl)
# 3 bad-secret attempts: each denied 'invalid' AND logged as a failed attempt.
for i in 1 2 3; do redeem_msg "$LH" "$TIDL" "BAD$i" "$LN" | TK_RATE_HEX_HOUR=3 bash "$TICKET" ingest-redeem - >/dev/null 2>&1; done
# 4th (still bad) must now be RATE-LIMITED (silent drop) — NOT a fresh 'invalid' oracle.
OUT=$(redeem_msg "$LH" "$TIDL" "BAD4" "$LN" | TK_RATE_HEX_HOUR=3 bash "$TICKET" ingest-redeem - 2>&1)
echo "$OUT" | grep -q "rate-limited" && ok "over-limit redeem dropped (rate-limited)" || bad "rate-limit not enforced"
[ "$(authst "$LH")" = "absent" ] && ok "rate-limited peer not authorized" || bad "rate-limited peer authorized!"

echo "== 14. deferred-replay (#14): authorizing the redeemer replays their stashed envelope =="
SD="$(. "$HOOKS/state-dir.sh" 2>/dev/null && printf '%s' "$STATE_DIR")"
TD=$(issue --caps consult --name defer); TIDD=$(tid_of "$TD"); SECD=$(secret_of "$TD")
read -r DN DH < <(new_peer d14)
# Stash a peer consult.request (arrived BEFORE authorization), exactly as classify-inbound would.
mkdir -p "$SD/agent-deferred/$DH"
DENV=$(jq -nc '{a2a:"1",kind:"consult.request",id:"defer-14",consult:"c14",area:"x",payload:{note:"pre-auth"}}')
jq -nc --arg b "$DENV" --arg np "$DN" '{body:$b,receivedAt:"2026-01-01T00:00:00Z",npub:$np,unicityName:"d14",kind:"consult.request"}' > "$SD/agent-deferred/$DH/defer-14.json"
# Redeem → authorizes DH with cap consult → fires the deferred-replay.
redeem_msg "$DH" "$TIDD" "$SECD" "$DN" | bash "$TICKET" ingest-redeem - >/dev/null 2>&1
if [ -f "$SD/agent-consult-events/${DH:0:16}-defer-14.json" ] && [ ! -d "$SD/agent-deferred/$DH" ]; then
  ok "stashed envelope replayed onto consult queue on ticket-authorize"
else
  bad "deferred envelope not replayed (#14)"
fi
rm -f "$SD/agent-consult-events/${DH:0:16}-defer-14.json"; rm -rf "$SD/agent-deferred/$DH"  # clean our shared-STATE_DIR footprint

echo "== 15. secret NEVER on child (node) argv — piped via stdin only =="
# Shim `node` on PATH to record every child invocation's argv; the secret-bearing input to
# ticket-verify (base64 event content) and send-dm (envelope body) must arrive on STDIN, so
# it must be ABSENT from the recorded argv. Pre-fix (input as argv) this fails.
BIN="$SBX/bin"; mkdir -p "$BIN"; REALNODE="$(command -v node)"
{ printf '#!/bin/bash\n'; printf 'printf "%%s\\0" "$@" >> "%s"\n' "$SBX/argv.log"; printf 'exec "%s" "$@"\n' "$REALNODE"; } > "$BIN/node"
chmod +x "$BIN/node"; : > "$SBX/argv.log"
TS=$(issue --v1 --caps consult --name argv); TSEV=$(bash "$TICKET" decode "$TS"); TSCONTENT=$(printf '%s' "$TSEV" | jq -r '.content')
printf '%s' "$TSEV" | PATH="$BIN:$PATH" node "$HELPER" ticket-verify >/dev/null 2>&1
SENT="SENTINELSECRET_DEADBEEF01234567"
BODY=$(jq -nc --arg s "$SENT" '{a2a:"1",kind:"ticket.redeem",payload:{tid:"tx",secret:$s}}')
printf '%s' "$BODY" | PATH="$BIN:$PATH" node "$HELPER" send-dm "npub1bogus" --identity "$SBX/proj/.claude/agent/identity.json" >/dev/null 2>&1 || true
# v2: drive the whole redeem verify path (relay-fetch + ticket2-verify) under the shim —
# the SECRET must reach the helper on stdin only; the dtag on argv is just its public hash.
TV2=$(issue --caps consult --name argv2); SV2="$(secret_of "$TV2")"
DV2="$(printf '%s' "$SV2" | sha256sum | awk '{print $1}')"
FEV2=$(PATH="$BIN:$PATH" node "$HELPER" relay-fetch --dtag "$DV2" 2>/dev/null)
printf '%s' "$FEV2" | jq -c --arg s "$SV2" '{secret:$s,events:.events}' | PATH="$BIN:$PATH" node "$HELPER" ticket2-verify >/dev/null 2>&1
if [ -s "$SBX/argv.log" ] && grep -aqF "ticket-verify" "$SBX/argv.log" && grep -aqF "ticket2-verify" "$SBX/argv.log" \
   && ! grep -aqF "$TSCONTENT" "$SBX/argv.log" && ! grep -aqF "$SENT" "$SBX/argv.log" && ! grep -aqF "$SV2" "$SBX/argv.log"; then
  ok "ticket secret (v1 + v2) never on child node argv (stdin only)"
else
  bad "secret leaked onto child node argv"
fi

echo "== 15b. ticket secrets NEVER on ANY child argv (jq, sha256sum, curl, node) — issue + redeem, v1 + v2 =="
# Shim every external command that could receive the value and log its FULL argv. The v1 payload build, the v2/v1
# redeem payload, the redeem envelope and the self-test must pass the secret through the environment or stdin only.
# a --timeout 0 redeem must have verified + SENT; the only tolerated error is the (expected) missing grant.
redeem_ok() { grep -q 'redeem sent to' "$1" && ! grep 'ERROR(ticket)' "$1" | grep -qv 'no grant within'; }
SBIN="$SBX/shimbin"; mkdir -p "$SBIN"; : > "$SBX/argv-all.log"; : > "$SBX/gen-secrets.log"
for c in jq node sha256sum curl awk tr; do
  rc="$(command -v $c 2>/dev/null)" || continue
  { printf '#!/bin/bash\n'; printf 'printf "%%s\\0" "$0" "$@" >> "%s"\n' "$SBX/argv-all.log"; printf 'exec "%s" "$@"\n' "$rc"; } > "$SBIN/$c"; chmod +x "$SBIN/$c"
done
# `head` generates the 43-char secrets (issue AND self-test): tee its output so the self-test's own secret can be searched too.
{ printf '#!/bin/bash\n'; printf 'printf "%%s\\0" "$0" "$@" >> "%s"\n' "$SBX/argv-all.log"
  printf '"%s" "$@" > "%s/head.out"; r=$?; cat "%s/head.out"; printf "%%s\\n" "$(cat "%s/head.out")" >> "%s"; exit $r\n' "$(command -v head)" "$SBX" "$SBX" "$SBX" "$SBX/gen-secrets.log"; } > "$SBIN/head"; chmod +x "$SBIN/head"
T15V2="$(PATH="$SBIN:$PATH" bash "$TICKET" issue --caps consult --name shimv2 2>/dev/null)"
T15V1="$(PATH="$SBIN:$PATH" bash "$TICKET" issue --v1 --caps consult --name shimv1 2>/dev/null)"
printf '%s' "$T15V2" > "$SBX/t15v2"; printf '%s' "$T15V1" > "$SBX/t15v1"
PATH="$SBIN:$PATH" bash "$TICKET" redeem --ticket-file "$SBX/t15v2" --yes --timeout 0 >"$SBX/r15a.out" 2>&1; R15A=$?
PATH="$SBIN:$PATH" bash "$TICKET" redeem --ticket-file "$SBX/t15v1" --yes --timeout 0 >"$SBX/r15b.out" 2>&1; R15B=$?
PATH="$SBIN:$PATH" bash "$TICKET" self-test >"$SBX/r15c.out" 2>&1; R15C=$?
S15V2="$(secret_of "$T15V2")"; S15V1="$(v1_secret_of "$T15V1")"
# every generated 43-char secret (issue v2, issue v1, self-test v2)
S15GEN="$(grep -E '^[A-Za-z0-9]{43}$' "$SBX/gen-secrets.log" | sort -u)"
[ "$R15C" -eq 0 ] && grep -q 'self-test OK' "$SBX/r15c.out" && ok "self-test succeeded under the argv shims" || bad "self-test did not succeed (rc=$R15C): $(head -c 200 "$SBX/r15c.out")"
redeem_ok "$SBX/r15a.out" && ok "v2 redeem reached the send step (rc=$R15A; only 'no grant within 0s' allowed)" || bad "v2 redeem failed: $(head -c 300 "$SBX/r15a.out")"
redeem_ok "$SBX/r15b.out" && ok "v1 redeem reached the send step (rc=$R15B; only 'no grant within 0s' allowed)" || bad "v1 redeem failed: $(head -c 300 "$SBX/r15b.out")"
if [ -s "$SBX/argv-all.log" ]; then
  LEAKED=0; NSEC=0
  for sec in "$S15V2" "$S15V1" $S15GEN; do
    [ "${#sec}" -ge 20 ] || { LEAKED=1; continue; }
    NSEC=$((NSEC+1)); grep -aqF -- "$sec" "$SBX/argv-all.log" && { LEAKED=1; echo "    leaked secret ${sec:0:6}…"; }
  done
  if [ "$NSEC" -ge 3 ] && [ "$(printf '%s\n' "$S15GEN" | wc -l)" -ge 3 ] && [ "$LEAKED" -eq 0 ]; then
    ok "all $NSEC generated secrets (issue v1/v2 + self-test) absent from every logged jq/node/sha256sum/curl/awk/tr/head argv"
  else
    bad "a ticket secret leaked onto a child argv, or secrets could not be recovered (searched $NSEC, generated $(printf '%s\n' "$S15GEN" | wc -l))"
  fi
else
  bad "argv shim recorded nothing (test harness broken)"
fi

echo "== 15c. portability: issue/redeem with NO sha256sum / basenc (stock macOS userland) is byte-identical =="
mk_path() {  # <dir> <excluded cmds…> : a PATH dir symlinking every tool except the excluded ones
  local d="$1"; shift; mkdir -p "$d"; local dir f n x
  local IFS=':'; for dir in $PATH; do
    [ -d "$dir" ] || continue
    for f in "$dir"/*; do n="${f##*/}"; [ -x "$f" ] && [ -f "$f" ] || continue
      for x in "$@"; do [ "$n" = "$x" ] && continue 2; done
      [ -e "$d/$n" ] || ln -s "$f" "$d/$n"
    done
  done
}
mk_path "$SBX/nogn" sha256sum basenc            # shasum (if present) + node fallbacks
mk_path "$SBX/nogn2" sha256sum basenc shasum    # openssl / node only
for NG in nogn nogn2; do
  [ "$NG" = nogn2 ] || command -v shasum >/dev/null 2>&1 || continue
  PATH="$SBX/$NG" command -v sha256sum >/dev/null 2>&1 && { bad "$NG still has sha256sum (harness)"; continue; }
  PATH="$SBX/$NG" command -v basenc >/dev/null 2>&1 && { bad "$NG still has basenc (harness)"; continue; }
  TP2="$(PATH="$SBX/$NG" bash "$TICKET" issue --caps consult --name "ng2$NG" 2>"$SBX/ng2.err")"
  TP1="$(PATH="$SBX/$NG" bash "$TICKET" issue --v1 --caps consult --name "ng1$NG" 2>>"$SBX/ng2.err")"
  # v2: recorded secretHash/tid must equal the GNU sha256 of the secret
  SEC="$(secret_of "$TP2")"; WANT="$(printf '%s' "$SEC" | sha256sum | awk '{print $1}')"
  GOT="$(jq -r --arg n "ng2$NG" '.tickets[] | select(.label==$n) | .secretHash' "$SBX/coord/tickets.json" 2>/dev/null)"
  [ "${#SEC}" -eq 43 ] && [ "$GOT" = "$WANT" ] && ok "[$NG] v2 secretHash identical to GNU sha256sum ($(printf %s "$WANT" | cut -c1-8)…)" || bad "[$NG] v2 secretHash differs (got '$GOT' want '$WANT')"
  # the v2 relay event is addressed by that hash: verify it with GNU tools end to end
  [ -n "$(v2_payload_of "$TP2")" ] && ok "[$NG] v2 ticket verifies via GNU-hash relay lookup" || bad "[$NG] v2 ticket not verifiable via GNU hash"
  # v1: the string must be byte-identical to a GNU basenc encoding of its own decoded event, and decode under GNU tools
  case "$TP1" in unicity-ticket:v1.*) ;; *) bad "[$NG] v1 ticket malformed: ${TP1:0:40}";; esac
  EVN="$(bash "$TICKET" decode "$TP1" 2>/dev/null)"
  RE="unicity-ticket:v1.$(printf '%s' "$EVN" | jq -c . | b64url_ref)"
  [ -n "$EVN" ] && [ "$RE" = "$TP1" ] && ok "[$NG] v1 string byte-identical to GNU basenc encoding" || bad "[$NG] v1 encoding differs from GNU basenc"
  GN="$(bash "$TICKET" decode "$TP1" 2>/dev/null)"; NGD="$(PATH="$SBX/$NG" bash "$TICKET" decode "$TP1" 2>/dev/null)"
  [ -n "$NGD" ] && [ "$GN" = "$NGD" ] && ok "[$NG] v1 decode identical with and without basenc" || bad "[$NG] v1 decode differs without basenc"
  [ -z "$(PATH="$SBX/$NG" bash "$TICKET" decode "unicity-ticket:v1.@@@@" 2>/dev/null)" ] && ok "[$NG] malformed base64url still rejected" || bad "[$NG] malformed base64url accepted"
  printf '%s' "$TP2" > "$SBX/ng-t"; PATH="$SBX/$NG" bash "$TICKET" redeem --ticket-file "$SBX/ng-t" --yes --timeout 0 >"$SBX/ng-r.out" 2>&1
  ! grep -qi 'command not found' "$SBX/ng-r.out" && redeem_ok "$SBX/ng-r.out" && ok "[$NG] v2 redeem runs without GNU sha256sum/basenc" || bad "[$NG] redeem error: $(head -c 300 "$SBX/ng-r.out")"
done

echo "== 15d. base64url decode: GNU basenc and node paths agree on the safe superset =="
mk_path "$SBX/nogn3" basenc
TP1D="$(bash "$TICKET" issue --v1 --caps consult --name b64d 2>/dev/null)"; WANTD="$(bash "$TICKET" decode "$TP1D" 2>/dev/null)"
PFX="unicity-ticket:v1."; B64D="${TP1D#"$PFX"}"
WRAP="$(printf '%s' "$B64D" | fold -w 20)"
for PV in default nogn3; do
  if [ "$PV" = default ]; then PP="$PATH"; else PP="$SBX/nogn3"; fi
  for FORM in plain nl wrapped wrapped-crlf; do
    case "$FORM" in plain) T="$TP1D";; nl) T="$TP1D"$'\n';; wrapped) T="$PFX$WRAP"$'\n';; wrapped-crlf) T="$PFX$(printf '%s' "$WRAP" | crlf_lines)";; esac
    GOTD="$(PATH="$PP" bash "$TICKET" decode "$T" 2>/dev/null)"
    [ -n "$WANTD" ] && [ "$GOTD" = "$WANTD" ] && ok "[$PV] $FORM ticket decodes identically" || bad "[$PV] $FORM ticket decode differs/failed"
  done
  for BADB in 'YQ==YQ==' 'YQ==YQ' 'YQ=A' '=YQ=' 'YQ=' 'Y@Q=' 'YWJj YQ='; do
    GOTD="$(PATH="$PP" bash "$TICKET" decode "${PFX}${BADB}" 2>/dev/null)"
    [ -z "$GOTD" ] && ok "[$PV] rejects invalid base64url '$BADB'" || bad "[$PV] accepted invalid base64url '$BADB'"
  done
done
# the unit itself, byte-exact, on both paths
for PV in default nogn3; do
  if [ "$PV" = default ]; then PP="$PATH"; else PP="$SBX/nogn3"; fi
  R="$(PATH="$PP" bash -c ". '$TICKET' >/dev/null 2>&1; printf 'YWJj\nZGVm\n' | _tk_b64url_dec")"
  [ "$R" = "abcdef" ] && ok "[$PV] _tk_b64url_dec joins wrapped lines" || bad "[$PV] wrapped lines gave '$R'"
  PATH="$PP" bash -c ". '$TICKET' >/dev/null 2>&1; printf 'YQ==YQ==' | _tk_b64url_dec" >/dev/null 2>&1 && bad "[$PV] concatenated padding accepted" || ok "[$PV] concatenated padding rejected"
done

echo "== 15e. SKILL.md documented --ticket-file snippet, run literally =="
SK="$REPO/claude_conf/skills/redeem-ticket/SKILL.md"
awk '/^```bash/{blk="";inb=1;next} /^```/{if(inb&&blk ~ /ticket-file/)print blk; inb=0; next} inb{blk=blk $0 "\n"}' "$SK" > "$SBX/snippet.sh"
SNP="$SBX/snip"; mkdir -p "$SNP/.claude/hooks" "$SNP/tmp"
cat > "$SNP/.claude/hooks/ticket.sh" <<'STUB'
#!/bin/bash
# dry-run redeem: record the path/content/mode it was given, never contact a relay
[ "$1" = redeem ] && [ "$2" = --ticket-file ] || exit 2
[ -n "$3" ] && [ -f "$3" ] || { echo "EMPTY-OR-MISSING-PATH:[$3]" > "$SNIP_REC"; exit 3; }
{ echo "path=$3"; echo "content=$(cat "$3")"; echo "mode=$(stat -c %a "$3" 2>/dev/null || stat -f %Lp "$3")"; } > "$SNIP_REC"
STUB
[ -s "$SBX/snippet.sh" ] && ok "snippet extracted from SKILL.md" || bad "no ticket-file snippet found in SKILL.md"
( cd "$SNP" && printf 'ut2_SECRETTICKET' | SNIP_REC="$SNP/rec" TMPDIR="$SNP/tmp" bash "$SBX/snippet.sh" ) >/dev/null 2>&1; SRC=$?
grep -q '^content=ut2_SECRETTICKET$' "$SNP/rec" 2>/dev/null && ok "redeem received a real path holding the ticket" || bad "redeem got no/empty path: $(cat "$SNP/rec" 2>/dev/null)"
grep -q '^mode=600$' "$SNP/rec" 2>/dev/null && ok "ticket file is 0600" || bad "ticket file mode not 600"
[ -z "$(ls -A "$SNP/tmp")" ] && ok "secret-bearing temp file removed after redeem" || bad "temp file left behind: $(ls "$SNP/tmp")"
cat > "$SNP/.claude/hooks/ticket.sh" <<'STUB'
#!/bin/bash
exit 7
STUB
( cd "$SNP" && printf 'ut2_X' | TMPDIR="$SNP/tmp" bash "$SBX/snippet.sh" ) >/dev/null 2>&1
[ -z "$(ls -A "$SNP/tmp")" ] && ok "temp file removed even when redeem fails" || bad "temp file left after failed redeem"

echo "== 16. least-privilege + short-lived defaults (#25 a/e) =="
TDEF=$(issue --name defaults)                 # NO --caps / --ttl → defaults apply
DPL=$(v2_payload_of "$TDEF")
DCAPS=$(printf '%s' "$DPL" | jq -r '.caps | join(",")')
DEXP=$(printf '%s' "$DPL" | jq -r '.exp'); NOWS=$(date -u +%s); DELTA=$(( DEXP - NOWS ))
[ "$DCAPS" = "consult,claim-area" ] && ok "default caps are minimal (consult,claim-area)" || bad "default caps = '$DCAPS' (want consult,claim-area)"
{ [ "$DELTA" -gt 0 ] && [ "$DELTA" -le 1800 ]; } && ok "default ttl is minutes-scale (exp in ${DELTA}s ≤ 30m)" || bad "default ttl not minutes-scale (exp in ${DELTA}s)"
# still overridable
TOVR=$(issue --caps consult,claim-area,task-bid --ttl 2h --name ovr)
OCAPS=$(v2_payload_of "$TOVR" | jq -r '.caps | join(",")')
[ "$OCAPS" = "consult,claim-area,task-bid" ] && ok "explicit --caps still honored" || bad "override --caps = '$OCAPS'"

echo "== 17. v2 redeemer path: hash→fetch→verify→send, fail-closed variants =="
# happy verify path via the real tk_redeem CLI (stub relay, dry-run send, no grant poll)
T17=$(issue --caps consult --name r17)
OUT=$(printf '%s' "$T17" > "$SBX/t17"; bash "$TICKET" redeem --ticket-file "$SBX/t17" --yes --timeout 0 2>&1; true)
echo "$OUT" | grep -q "DRY-RUN send.*ticket.redeem" && ok "redeem verifies + sends ticket.redeem (dry-run)" || bad "no redeem send: $OUT"
TID17=$(tid_of "$T17")
[ "$(jq -r --arg t "$TID17" '.redemptions[]? | select(.tid==$t) | .status' "$SBX/coord/redemptions.json")" = "sent" ] \
  && ok "redemption recorded (status=sent)" || bad "redemption not recorded"
# malformed short string → refused before ANY fetch/send
OUT=$(bash "$TICKET" redeem "ut2_tooshort" --yes 2>&1; true)
echo "$OUT" | grep -q "malformed v2 ticket" && ok "mangled paste refused loudly" || bad "mangled ticket not refused"
# unknown/bad secret (well-formed) → no event on the relay → refused before any send
BADSEC="ut2_$(LC_ALL=C tr -dc 'A-Za-z0-9' < /dev/urandom | head -c 43)"
OUT=$(bash "$TICKET" redeem "$BADSEC" --yes 2>&1; true)
echo "$OUT" | grep -q "no ticket event" && ok "unknown secret refused (no event)" || bad "bad secret not refused: $OUT"
# expired ticket → redeemer-side expiry check refuses BEFORE any send
T17E=$(issue --caps consult --ttl 1s --name r17e); sleep 2
OUT=$(printf '%s' "$T17E" > "$SBX/t17e"; bash "$TICKET" redeem --ticket-file "$SBX/t17e" --yes 2>&1; true)
echo "$OUT" | grep -q "EXPIRED" && ok "expired ticket refused at redeemer" || bad "expired not refused: $OUT"

echo "== 18. v1 compat: issue --v1 still redeemable end-to-end =="
TV1=$(issue --v1 --caps consult --name legacy)
printf '%s' "$TV1" | grep -q '^unicity-ticket:v1\.' && ok "--v1 emits the legacy self-contained format" || bad "--v1 format wrong"
TIDV1=$(v1_tid_of "$TV1"); SECV1=$(v1_secret_of "$TV1")
read -r ZN ZH < <(new_peer legacyp)
redeem_msg "$ZH" "$TIDV1" "$SECV1" "$ZN" | bash "$TICKET" ingest-redeem - >/dev/null 2>&1
[ "$(authst "$ZH")" = "authorized" ] && ok "v1 ticket ingest still authorizes" || bad "v1 ingest broken"

echo "== 19. DENY is STICKY: a denied peer re-redeeming its ticket stays denied + is surfaced =="
# Live evidence: a denied agent RE-AUTHORIZED itself by re-redeeming an already-redeemed ticket.
# The ticket re-redeem path must NOT un-deny; only an OWNER-explicit authorize may.
REG="$HOOKS/agent-registry.sh"
# The surface lands in the per-repo STATE_DIR (derived by state-dir.sh from the hooks path,
# exactly where the Stop gate reads it) — capture it the same way section 14 does.
SD19="$(. "$HOOKS/state-dir.sh" 2>/dev/null && printf '%s' "$STATE_DIR")"
SURF="$SD19/agent-denied-reauth.json"
rm -f "$SURF"
TS19=$(issue --caps consult,claim-area --name sticky); TID19=$(tid_of "$TS19"); SEC19=$(secret_of "$TS19")
read -r SN SH < <(new_peer sticky)
# a) first redeem → authorized + ticket consumed (baseline)
redeem_msg "$SH" "$TID19" "$SEC19" "$SN" | bash "$TICKET" ingest-redeem - >/dev/null 2>&1
[ "$(authst "$SH")" = "authorized" ] && ok "peer authorized on first redeem" || bad "first redeem did not authorize"
# b) owner DENIES the peer
bash "$REG" deny "$SH" >/dev/null 2>&1
[ "$(authst "$SH")" = "denied" ] && ok "owner deny recorded" || bad "deny not recorded"
# c) DENIED peer re-redeems the SAME (already-redeemed) ticket → MUST stay denied, NO re-grant
OUT=$(redeem_msg "$SH" "$TID19" "$SEC19" "$SN" | bash "$TICKET" ingest-redeem - 2>&1)
[ "$(authst "$SH")" = "denied" ] && ok "re-redeem did NOT un-deny (deny sticky)" || bad "denied peer re-authorized itself via re-redeem!"
echo "$OUT" | grep -q "DRY-RUN send.*ticket.grant" && bad "grant emitted to a denied peer!" || ok "no grant emitted to a denied peer"
# d) attempt is surfaced to the owner (Stop-gate state file)
[ "$(jq -r '.count // 0' "$SURF" 2>/dev/null)" -gt 0 ] 2>/dev/null && ok "denied re-auth surfaced to owner" || bad "denied re-auth NOT surfaced"
[ "$(jq -r --arg h "$SH" 'any(.items[]?; .pubkey==$h)' "$SURF" 2>/dev/null)" = "true" ] && ok "surface names the denied pubkey" || bad "surface missing the pubkey"
# e) a bare (non-owner) direct authorize is ALSO refused — the chokepoint is in the registry
bash "$REG" authorize "$SH" consult >/dev/null 2>&1 && bad "non-owner authorize un-denied!" || ok "non-owner authorize refused (exit non-zero)"
[ "$(authst "$SH")" = "denied" ] && ok "still denied after non-owner authorize" || bad "un-denied by non-owner authorize"
# f) OWNER-explicit authorize (--owner) is the ONLY un-deny → succeeds + clears the surface
bash "$REG" authorize "$SH" consult --owner >/dev/null 2>&1 && ok "owner --owner authorize succeeds" || bad "owner authorize failed"
[ "$(authst "$SH")" = "authorized" ] && ok "owner re-authorized the peer (un-deny)" || bad "owner authorize did not un-deny"
[ "$(jq -r '.count // 0' "$SURF" 2>/dev/null)" = "0" ] && ok "surface cleared after owner un-deny" || bad "surface not cleared"
rm -f "$SURF"  # clean our shared-STATE_DIR footprint (repo-default dir, like section 14)

echo "== 20. verify: verdict shape + optional signed scope (opaque, tamper-evident) =="
# 20a. BACKWARD COMPAT: a scope-less ticket's verdict is EXACTLY the pre-scope 5-key object.
# Asserted key-for-key (not just "ok:true") because every existing consumer — the AMC deck
# login among them — parses this JSON, and an added key or reordering is a wire change.
T20=$(issue --caps deck --ttl 5m)
V20=$(bash "$TICKET" verify "$T20" --require-cap deck 2>/dev/null)
[ "$(printf '%s' "$V20" | jq -r '[keys_unsorted[]]|join(",")')" = "ok,tid,iss,exp,caps" ] \
  && ok "scope-less verdict keeps the exact legacy shape {ok,tid,iss,exp,caps}" || bad "scope-less verdict shape changed: $V20"
[ "$(printf '%s' "$V20" | jq -r '.tid')" = "$(tid_of "$T20")" ] && ok "verdict tid matches the secret hash" || bad "verdict tid"
[ "$(printf '%s' "$V20" | jq -r 'has("scope")')" = "false" ] && ok "no scope key for a scope-less ticket" || bad "scope key leaked onto a scope-less verdict"
# …and the ledger record is likewise unchanged (no stray scope key).
[ "$(jq -r --arg t "$(tid_of "$T20")" '.tickets[]|select(.tid==$t)|has("scope")' "$SBX/coord/tickets.json")" = "false" ] \
  && ok "tickets.json record unchanged for a scope-less ticket" || bad "scope key added to a scope-less ledger record"
# A wrong required cap still fails closed, with scope in the picture or not.
# NB: verify EXITS NON-ZERO on a deny, and this suite runs under `set -o pipefail` — so the
# verdict is captured first and asserted separately, never piped straight into jq.
VNC=$(bash "$TICKET" verify "$T20" --require-cap consult 2>/dev/null)
printf '%s' "$VNC" | jq -e '.ok==false and .error=="missing-required-cap"' >/dev/null \
  && ok "missing-required-cap still fails closed" || bad "require-cap gate: $VNC"

# 20b. ROUND-TRIP: --scope survives issue → sign → publish → fetch → verify, VERBATIM.
# The wrapper key is the CONSUMER's ("amc" is what the AMC deck's unwrapSignedScope reads);
# ticket.sh never looks inside it.
SC='{"amc":{"view":["product:acme/*"],"actions":["read","summaries.read"],"deny":["tag:private"],"no_delegate":true}}'
T21=$(issue --caps deck --ttl 5m --scope "$SC")
V21=$(bash "$TICKET" verify "$T21" --require-cap deck 2>/dev/null)
[ "$(printf '%s' "$V21" | jq -r '.ok')" = "true" ] && ok "scoped v2 ticket verifies" || bad "scoped v2 verify: $V21"
[ "$(printf '%s' "$V21" | jq -c '.scope')" = "$(printf '%s' "$SC" | jq -c .)" ] \
  && ok "scope round-trips verbatim through the verdict" || bad "scope mangled: $(printf '%s' "$V21" | jq -c '.scope')"
[ "$(printf '%s' "$V21" | jq -r '[keys_unsorted[]]|join(",")')" = "ok,tid,iss,exp,caps,scope" ] \
  && ok "scope is APPENDED (legacy keys keep their positions)" || bad "scoped verdict shape"
# The signed payload on the relay carries it too (i.e. it is inside what the signature covers).
[ "$(v2_payload_of "$T21" | jq -c '.scope')" = "$(printf '%s' "$SC" | jq -c .)" ] \
  && ok "scope lives inside the signed+encrypted v2 payload" || bad "scope not in the signed payload"
# …and the issuer's ledger records it (so `list` can show what was granted).
[ "$(jq -c --arg t "$(tid_of "$T21")" '.tickets[]|select(.tid==$t)|.scope' "$SBX/coord/tickets.json")" = "$(printf '%s' "$SC" | jq -c .)" ] \
  && ok "tickets.json records the scope" || bad "scope not recorded in the ledger"

# 20c. v1 (legacy self-contained format) carries scope on the same seam.
T22=$(issue --v1 --caps deck --ttl 5m --scope "$SC")
V22=$(bash "$TICKET" verify "$T22" --require-cap deck 2>/dev/null)
[ "$(printf '%s' "$V22" | jq -c '.scope')" = "$(printf '%s' "$SC" | jq -c .)" ] && ok "v1 scope round-trips" || bad "v1 scope: $V22"
# 20d. OLD-FORMAT ticket (a payload minted with NO scope field at all) still verifies under the
# new code — hand-signed here exactly as pre-scope ticket.sh built it.
POLD=$(jq -nc --arg iss "$AN" '{v:1,tid:"toldformat001",iss:$iss,issName:"a",relays:["wss://x"],secret:"s",caps:["deck"],grantBack:["deck"],exp:9999999999,bind:"",label:""}')
TOLD="unicity-ticket:v1.$(hsign "$SBX/alice.json" "$POLD" | jq -c . | b64url_ref)"
VOLD=$(bash "$TICKET" verify "$TOLD" --require-cap deck 2>/dev/null)
[ "$(printf '%s' "$VOLD" | jq -r '.ok')" = "true" ] && ok "old-format (pre-scope) ticket still verifies" || bad "old-format verify broke: $VOLD"
[ "$(printf '%s' "$VOLD" | jq -r 'has("scope")')" = "false" ] && ok "old-format verdict carries no scope" || bad "scope invented for an old-format ticket"

# 20e. TAMPER-EVIDENCE: the scope is inside the signed content, so editing it post-issue
# invalidates the ticket rather than silently WIDENING the bearer's ceiling.
EVS=$(hsign "$SBX/alice.json" "$(printf '%s' "$POLD" | jq -c --argjson s "$SC" '.scope=$s')")
WIDE=$(printf '%s' "$EVS" | jq -c '.content=(.content|@base64d|fromjson|.scope.amc.view=["*"]|tojson|@base64)' | jq -c '.content=(.content|gsub("\\+";"-")|gsub("/";"_")|gsub("=";""))')
TW="unicity-ticket:v1.$(printf '%s' "$WIDE" | jq -c . | b64url_ref)"
VTW=$(bash "$TICKET" verify "$TW" --require-cap deck 2>/dev/null)
printf '%s' "$VTW" | jq -e '.ok==false and .error=="signature-invalid"' >/dev/null \
  && ok "post-issue scope widening is rejected (signature-invalid)" || bad "a widened scope verified: $VTW"
# Stripping the scope entirely is equally fatal (a downgrade attempt is not silent).
STRIP=$(printf '%s' "$EVS" | jq -c '.content=(.content|@base64d|fromjson|del(.scope)|tojson|@base64)' | jq -c '.content=(.content|gsub("\\+";"-")|gsub("/";"_")|gsub("=";""))')
TS="unicity-ticket:v1.$(printf '%s' "$STRIP" | jq -c . | b64url_ref)"
VTS=$(bash "$TICKET" verify "$TS" --require-cap deck 2>/dev/null)
printf '%s' "$VTS" | jq -e '.ok==false' >/dev/null \
  && ok "post-issue scope STRIPPING is rejected" || bad "a stripped scope verified: $VTS"

# 20f. FEATURE PROBE: a consumer can ask whether this ticket.sh understands `scope` at all.
FEAT=$(bash "$TICKET" features 2>/dev/null)
[ "$(printf '%s' "$FEAT" | jq -r '.features|index("scope")|type')" = "number" ] \
  && ok "features advertises scope" || bad "features probe: $FEAT"
[ "$(printf '%s' "$FEAT" | jq -r '.formats|join(",")')" = "v1,v2" ] && ok "features advertises both formats" || bad "features formats"
# The probe is only useful because an OLD ticket.sh — which has no `features` subcommand —
# fails it LOUDLY (usage + non-zero), which is what lets a consumer fail closed. Assert that
# an unknown subcommand still behaves that way, since the whole scheme rests on it.
UNK=$(bash "$TICKET" definitely-not-a-subcommand 2>&1); URC=$?
[ "$URC" -ne 0 ] && ok "unknown subcommand exits non-zero (probe fails closed on old code)" || bad "unknown subcommand exited 0"
printf '%s' "$UNK" | jq -e . >/dev/null 2>&1 && bad "unknown subcommand emitted JSON" || ok "unknown subcommand emits no JSON"

echo "== 21. --scope validation: malformed input is refused AT ISSUE, nothing recorded =="
NT_BEFORE=$(jq '.tickets|length' "$SBX/coord/tickets.json")
badscope() {  # <label> <value>
  local out; out=$(bash "$TICKET" issue --caps deck --ttl 5m --scope "$2" 2>&1)
  if printf '%s' "$out" | grep -q '^ut2_\|^unicity-ticket:'; then bad "malformed scope ACCEPTED ($1)"
  else printf '%s' "$out" | grep -q 'ERROR(ticket): --scope' && ok "rejected $1" || bad "rejected $1 but without a --scope error: $out"; fi
}
badscope "non-JSON"       'not json at all'
badscope "truncated JSON" '{"amc":{'
badscope "a JSON array"   '[1,2,3]'
badscope "a JSON string"  '"just-a-string"'
badscope "a JSON number"  '42'
badscope "JSON null"      'null'
badscope "an empty object" '{}'
badscope "an EMPTY --scope value" ''
badscope "over the size cap" "{\"amc\":{\"view\":[\"$(head -c 5000 /dev/zero | tr '\0' 'x')\"]}}"
[ "$(jq '.tickets|length' "$SBX/coord/tickets.json")" = "$NT_BEFORE" ] \
  && ok "no ticket recorded for any rejected scope" || bad "a rejected --scope still recorded a ticket"
# The cap is env-tunable rather than hard-wired (house style).
CAPOUT=$(TK_SCOPE_MAX_BYTES=20 bash "$TICKET" issue --caps deck --ttl 5m --scope "$SC" 2>&1)
printf '%s' "$CAPOUT" | grep -q 'over the 20B cap' \
  && ok "TK_SCOPE_MAX_BYTES tunes the cap" || bad "TK_SCOPE_MAX_BYTES not honoured: $CAPOUT"
# The cap counts BYTES: 12 three-byte chars is 12 characters but >36 bytes on the wire.
MBS='{"a":"€€€€€€€€€€€€"}'
MBOUT=$(TK_SCOPE_MAX_BYTES=25 bash "$TICKET" issue --caps deck --ttl 5m --scope "$MBS" 2>&1)
printf '%s' "$MBOUT" | grep -q 'over the 25B cap' \
  && ok "size cap counts bytes, not characters (multibyte scope refused)" || bad "multibyte scope slipped under a char-count cap: $MBOUT"

echo "== _tk_epoch_to_iso works without GNU 'date -d', BSD 'date -r' and python3 (macOS without Xcode tools made every ticket look expired) =="
mkdir -p "$SBX/nodate"; REALDATE="$(command -v date)"
printf '#!/bin/sh\ncase "$*" in *"-d "*|*"-r "*) exit 1;; esac\nexec %s "$@"\n' "$REALDATE" > "$SBX/nodate/date"; chmod +x "$SBX/nodate/date"
BADE=0
for t in 0 59 86399 86400 951782400 951868800 1709164800 1796130000 2000000000 4102444799; do
  GOT="$( PATH="$SBX/nodate:$PATH" bash -c ". '$TICKET' >/dev/null 2>&1; _tk_epoch_to_iso $t" )"; WANT="$("$REALDATE" -u -d "@$t" +%Y-%m-%dT%H:%M:%SZ 2>/dev/null || echo "$GOT")"
  [ "$GOT" = "$WANT" ] || { BADE=1; echo "    epoch $t: got [$GOT] want [$WANT]"; }
done
[ "$BADE" = 0 ] && ok "pure-bash epoch->ISO equals the reference for 10 samples (leap day, 2038+, 2099 included)" || bad "epoch->ISO mismatch without date -d/-r"
[ -z "$(PATH="$SBX/nodate:$PATH" bash -c ". '$TICKET' >/dev/null 2>&1; _tk_epoch_to_iso notanumber" 2>/dev/null)" ] && ok "a non-numeric epoch yields nothing (never a bogus date)" || bad "non-numeric epoch accepted"

echo ""
echo "════════════════════════════════════════"
echo "  onboarding-ticket: $PASS passed, $FAIL failed"
echo "════════════════════════════════════════"
[ "$FAIL" -eq 0 ]
