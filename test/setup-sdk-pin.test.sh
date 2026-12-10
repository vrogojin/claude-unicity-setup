#!/usr/bin/env bash
# setup-sdk-pin.test.sh — setup.sh's ensure_sphere_sdk installs EXACTLY the pinned SDK: `npm ci` with a lockfile, else the exact version
# from package.json; a clone path containing a quote is handled (path passed as data); an unreadable pin FAILS (never npm "latest").
# Hermetic: the function is extracted from setup.sh and run with a fake `npm` that only records its arguments.   bash test/setup-sdk-pin.test.sh
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"; REPO="$(dirname "$HERE")"
T="$(mktemp -d)"; T="$(cd "$T" && pwd)"   # POSIX spelling: a native D:\\x path would be split at its colon inside PATH (see jq-shim.test.sh)
trap 'rm -rf "$T"' EXIT
mkdir -p "$T/bin"; printf '#!/bin/sh\necho "$@" >> "$NPM_LOG"\nexit 0\n' > "$T/bin/npm"; chmod +x "$T/bin/npm"
sed -n '/^ensure_sphere_sdk()/,/^}/p' "$REPO/setup.sh" > "$T/fn.sh"
[ -s "$T/fn.sh" ] || { echo "FAIL: ensure_sphere_sdk not found in setup.sh"; exit 1; }
pass=0; fail=0
ok() { pass=$((pass+1)); echo "  PASS $1"; }
bad() { fail=$((fail+1)); echo "  FAIL $1"; }
run() {  # $1 = clone dir; the fake npm records its arguments in $T/npm.log; returns the function's status
  NPM_LOG="$T/npm.log"; : > "$NPM_LOG"
  ( cd "$T" && export NPM_LOG PATH="$T/bin:$PATH"; unset NODE_PATH; SCRIPT_DIR="$1"; DRY_RUN=false; NONINTERACTIVE=true; TARGET_DIR=""
    info() { :; }; warn() { echo "warn: $*" >&2; }; die() { echo "die: $*" >&2; exit 9; }
    . "$T/fn.sh"; ensure_sphere_sdk ) 2>"$T/err"
}
mk() { mkdir -p "$1/lib"; : > "$1/lib/sphere-helper.mjs"; printf '%s\n' "$2" > "$1/package.json"; }

case "$(uname -s 2>/dev/null)" in
  MINGW*|MSYS*|CYGWIN*) echo "  SKIP quote in the clone path (a single quote in a native Windows path: the installer's path-as-argv handling is not verified there; docs/TECH-DEBT.md)";;
  *)
  D1="$T/it's a clone"; mk "$D1" '{"dependencies":{"@unicitylabs/sphere-sdk":"0.19.2"}}'
  run "$D1"; rc=$?
  { [ $rc = 0 ] && [ "$(cat "$T/npm.log")" = "install --no-save @unicitylabs/sphere-sdk@0.19.2 --no-audit --no-fund" ]; } && ok "quote in the clone path, no lockfile: exact pinned version" || bad "pinned version (rc=$rc, log: $(cat "$T/npm.log"))"
  ;;
esac

D2="$T/lock"; mk "$D2" '{"dependencies":{"@unicitylabs/sphere-sdk":"0.19.2"}}'; echo '{}' > "$D2/package-lock.json"
run "$D2"; rc=$?
{ [ $rc = 0 ] && [ "$(cat "$T/npm.log")" = "ci --no-audit --no-fund" ]; } && ok "lockfile present: npm ci" || bad "npm ci (rc=$rc, log: $(cat "$T/npm.log"))"

D3="$T/nopin"; mk "$D3" '{"dependencies":{}}'
run "$D3"; rc=$?
{ [ $rc != 0 ] && [ ! -s "$T/npm.log" ] && grep -q "refusing" "$T/err"; } && ok "unreadable pin: fails, npm never called (no fallback to latest)" || bad "missing pin (rc=$rc, log: $(cat "$T/npm.log"))"

D4="$T/range"; mk "$D4" '{"dependencies":{"@unicitylabs/sphere-sdk":"^0.19.2"}}'
run "$D4"; rc=$?
{ [ $rc != 0 ] && [ ! -s "$T/npm.log" ]; } && ok "a range (not an exact pin): refused" || bad "range pin (rc=$rc, log: $(cat "$T/npm.log"))"

for bad_pin in '0.19.2\n||0.20.0' '0.19.2\n0.20.0' '0.19.2||0.20.0' '0.19.2 - 0.20.0' '>=0.19.2' '0.19.x' '0.19.2;touch' 'latest'; do
  D5="$T/pin$RANDOM"; mk "$D5" "{\"dependencies\":{\"@unicitylabs/sphere-sdk\":\"$bad_pin\"}}"
  run "$D5"; rc=$?
  { [ $rc != 0 ] && [ ! -s "$T/npm.log" ]; } && ok "non-exact pin '$bad_pin': refused" || bad "pin '$bad_pin' (rc=$rc, log: $(cat "$T/npm.log"))"
done
D6="$T/pre"; mk "$D6" '{"dependencies":{"@unicitylabs/sphere-sdk":"0.20.0-rc.1"}}'
run "$D6"; rc=$?
{ [ $rc = 0 ] && [ "$(cat "$T/npm.log")" = "install --no-save @unicitylabs/sphere-sdk@0.20.0-rc.1 --no-audit --no-fund" ]; } && ok "exact prerelease pin accepted as ONE argv element" || bad "prerelease (rc=$rc, log: $(cat "$T/npm.log"))"

echo "$pass passed, $fail failed"; [ "$fail" = 0 ]
