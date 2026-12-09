#!/bin/bash
# a2a-share-hook.test.sh — the deployed wrapper claude_conf/hooks/a2a-share.sh: resolves the framework clone from a COPY of the hooks, passes
# CLAUDE_PROJECT_DIR as --project (config `share` is honoured), keeps secrets off stderr, and refuses cleanly when it cannot resolve. Hermetic.
set -uo pipefail
FAIL=0
pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=1; }
chk()  { if eval "$2"; then pass "$1"; else fail "$1 — [$2]"; fi; }
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/a2a-share-hook.XXXXXX")"; trap 'rm -rf "$TMP"' EXIT
P="$TMP/project"; mkdir -p "$P/.claude/agent"
cp -r "$REPO/claude_conf/hooks" "$P/.claude/hooks"
printf '{"share":{"local":{"dir":"%s"}}}' "$TMP/store" > "$P/.claude/agent/config.json"
head -c 70000 /dev/urandom > "$TMP/payload.bin"
export CLAUDE_PROJECT_DIR="$P" TEAM_SPHERE_HELPER="$REPO/lib/sphere-helper.mjs"
S="bash $P/.claude/hooks/a2a-share.sh"
SHA="$(node -e "const c=require('crypto'),fs=require('fs');console.log(c.createHash('sha256').update(fs.readFileSync(process.argv[1])).digest('hex'))" "$TMP/payload.bin")"

echo "── a2a-share.sh ──"
chk "syntax"                                  'bash -n "$REPO/claude_conf/hooks/a2a-share.sh"'
chk "no arguments prints usage, exit 2"       '$S >/dev/null 2>&1; [ $? -eq 2 ]'
chk "unknown subcommand exits 2"              '$S frobnicate >/dev/null 2>&1; [ $? -eq 2 ]'
chk "schema prints the JSON Schema"           '[ "$($S schema | jq -r .title)" = "a2a-attachments/1" ]'
$S upload "$TMP/payload.bin" --backend local --policy encrypted > "$TMP/msg.md" 2> "$TMP/up.err"; UPRC=$?
chk "encrypted local upload succeeds and prints a manifest" '[ $UPRC -eq 0 ] && grep -q "^\`\`\`a2a-attachments" "$TMP/msg.md"'
KEY="$(sed -n '/^```a2a-attachments/,/^```$/p' "$TMP/msg.md" | sed '1d;$d' | jq -r '.files[0].enc.key')"
chk "the key is in the message but not on stderr" '[ -n "$KEY" ] && grep -q -- "$KEY" "$TMP/msg.md" && ! grep -q -- "$KEY" "$TMP/up.err"'
chk "the stored object is ciphertext (file in the 0700 share dir, mode 0600)" '[ "$(ls "$TMP/store" | wc -l | tr -d " ")" = 1 ] && [ "$(stat -c %a "$TMP/store" 2>/dev/null || stat -f %Lp "$TMP/store")" = 700 ] && ! cmp -s "$TMP/store/"* "$TMP/payload.bin"'
chk "backends uses the project config (local backend is healthy)" '[ "$($S backends | jq -r ".backends[] | select(.name==\"local\") | .ok")" = true ]'
$S extract --file "$TMP/msg.md" > "$TMP/ex.json" 2>&1
chk "extract lists the manifest and redacts the key" 'jq -e ".manifests[0].ok" "$TMP/ex.json" >/dev/null && ! grep -q -- "$KEY" "$TMP/ex.json"'
$S fetch --manifest-file "$TMP/msg.md" --out "$TMP/quarantine" > "$TMP/fetch.json" 2> "$TMP/fetch.err"; FRC=$?
chk "fetch (file:// inside the share dir) decrypts, verifies, is 0600" '[ $FRC -eq 0 ] && cmp -s "$TMP/quarantine/payload.bin" "$TMP/payload.bin" && [ "$(stat -c %a "$TMP/quarantine/payload.bin" 2>/dev/null || stat -f %Lp "$TMP/quarantine/payload.bin")" = 600 ]'
chk "verify accepts the right hash and rejects a wrong one" '$S verify "$TMP/quarantine/payload.bin" --sha256 "$SHA" >/dev/null && ! $S verify "$TMP/quarantine/payload.bin" --sha256 "$(printf "0%.0s" $(seq 1 64))" >/dev/null 2>&1'
chk "fetch refuses a URL outside the allowlist (exit 2, nothing written)" '$S fetch "https://127.0.0.1:9/x" --out "$TMP/q2" --yes >/dev/null 2>&1; [ $? -eq 2 ] && [ -z "$(ls "$TMP/q2" 2>/dev/null)" ]'
chk "an unresolvable framework clone fails loud (exit 3)" 'env -u TEAM_SPHERE_HELPER CLAUDE_PROJECT_DIR="$TMP/empty" bash "$P/.claude/hooks/a2a-share.sh" schema >/dev/null 2>&1; [ $? -eq 3 ] || [ $? -eq 0 ]'

[ "$FAIL" -eq 0 ] && echo "ALL PASSED" || { echo "FAILURES"; exit 1; }
