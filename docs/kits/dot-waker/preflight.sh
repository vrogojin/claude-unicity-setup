#!/usr/bin/env bash
# Read-only preflight for the Dot waker host. Prints PASS/WARN/FAIL lines; never prints secrets; changes nothing.
# Usage: preflight.sh [--state DIR] [--public-port N] [--admin-port N]
set -u
STATE=./dot-waker-state; PUB=8787; ADM=8788
while [ $# -gt 0 ]; do
  case "$1" in
    --state) STATE=$2; shift 2;;
    --public-port) PUB=$2; shift 2;;
    --admin-port) ADM=$2; shift 2;;
    *) echo "unknown arg $1" >&2; exit 2;;
  esac
done
fail=0
p() { echo "PASS $*"; }
w() { echo "WARN $*"; }
f() { echo "FAIL $*"; fail=1; }
modeof() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1" 2>/dev/null; }

if command -v node >/dev/null 2>&1; then
  v=$(node -p 'process.versions.node.split(".")[0]')
  if [ "$v" -ge 18 ]; then p "node $v"; else f "node >= 18 required (found $v)"; fi
else f "node not found"; fi

if command -v tunnel-client >/dev/null 2>&1; then
  p "tunnel-client present: $(tunnel-client --version 2>&1 | head -1)"
else w "tunnel-client not installed (stage a pinned, verified release; see docs/a2a-dot-waker.md stage 2)"; fi

# Presence only: the value is never printed.
if [ -n "${CONTROL_PLANE_API_KEY:-}" ]; then
  w "CONTROL_PLANE_API_KEY is set in this shell environment; prefer a 0600 key file referenced by the profile"
else p "no runtime key in this shell environment"; fi

if command -v ss >/dev/null 2>&1; then
  for port in "$PUB" "$ADM"; do
    if ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]$port\$"; then
      w "port $port already listening (fine if it is our gateway)"
    else p "port $port free"; fi
  done
fi

if [ -d "$STATE" ]; then
  pm=$(modeof "$STATE")
  if [ "$pm" = "700" ]; then p "state dir mode 700"; else f "state dir mode is $pm, expected 700"; fi
  for fl in admin.secret path.token connect-url.txt subscriptions.json; do
    [ -e "$STATE/$fl" ] || continue
    pm=$(modeof "$STATE/$fl")
    if [ "$pm" = "600" ]; then p "$fl mode 600"; else f "$fl mode is $pm, expected 600"; fi
  done
else w "state dir $STATE does not exist yet (created on first serve)"; fi

if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  p "systemd --user available"
else w "no systemd --user; use another supervisor"; fi

if command -v curl >/dev/null 2>&1; then
  if curl -sS -o /dev/null --max-time 8 -I https://api.openai.com/ 2>/dev/null; then p "outbound HTTPS to api.openai.com reachable (HEAD only)"
  else w "cannot reach api.openai.com:443 (proxy? set it in the tunnel profile)"; fi
fi
exit $fail
