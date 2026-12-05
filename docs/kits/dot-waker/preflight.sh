#!/usr/bin/env bash
# Read-only preflight for the Dot waker host. Prints PASS/WARN/FAIL lines; never prints secrets; changes nothing.
# Usage: preflight.sh [--state DIR] [--key-file PATH] [--public-port N] [--admin-port N] [--offline]
#
# Network: unless --offline, ONE curl HEAD request is sent to https://api.openai.com/ (no credentials, no body) to test egress.
# NOT checked here (manual Dot/browser checks, see docs/a2a-dot-waker.md stage 1): egress to the callback host, whether the plan/workspace
# offers Plugins, "Add custom MCP server" with a Tunnel connection, MCP Events, and workspace policy for event-triggered tasks.
set -u
STATE=${HOME:-.}/.local/state/dot-waker; KEY=${HOME:-.}/.config/dot-waker/runtime.key; PUB=8787; ADM=8788; OFFLINE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --state) STATE=$2; shift 2;;
    --key-file) KEY=$2; shift 2;;
    --public-port) PUB=$2; shift 2;;
    --admin-port) ADM=$2; shift 2;;
    --offline) OFFLINE=1; shift;;
    *) echo "unknown arg $1" >&2; exit 2;;
  esac
done
fail=0
p() { echo "PASS $*"; }
w() { echo "WARN $*"; }
f() { echo "FAIL $*"; fail=1; }
modeof() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1" 2>/dev/null; }
absdir() { (cd -- "$1" 2>/dev/null && pwd -P); }
in_git() { d=$(dirname -- "$1"); [ -d "$d" ] && [ "$(git -C "$d" rev-parse --is-inside-work-tree 2>/dev/null)" = "true" ]; }

if command -v node >/dev/null 2>&1; then
  v=$(node -p 'process.versions.node.split(".")[0]')
  if [ "$v" -ge 18 ]; then p "node $v"; else f "node >= 18 required (found $v)"; fi
else f "node not found"; fi

if command -v tunnel-client >/dev/null 2>&1; then
  p "tunnel-client present: $(tunnel-client --version 2>&1 | head -1)"
else w "tunnel-client not installed (stage a pinned, verified release; see docs/a2a-dot-waker.md stage 2)"; fi

# Runtime key: lives OUTSIDE the state dir and outside any git work tree; presence/mode only, the value is never read or printed.
if [ -n "${CONTROL_PLANE_API_KEY:-}" ]; then
  w "CONTROL_PLANE_API_KEY is set in this shell environment; prefer a 0600 key file referenced by the tunnel profile"
else p "no runtime key in this shell environment"; fi
if [ -e "$KEY" ]; then
  km=$(modeof "$KEY")
  if [ "$km" = "600" ]; then p "key file mode 600"; else f "key file mode is $km, expected 600 (chmod 600)"; fi
  if [ -s "$KEY" ]; then p "key file non-empty"; else f "key file is empty"; fi
  if in_git "$KEY"; then f "key file is inside a git work tree: move it outside any repository"; else p "key file is not inside a git work tree"; fi
  kd=$(absdir "$(dirname -- "$KEY")"); sd=$(absdir "$STATE")
  if [ -n "$kd" ] && [ -n "$sd" ] && { [ "$kd" = "$sd" ] || case "$kd/" in "$sd"/*) true;; *) false;; esac; }; then f "key file is inside the state dir: keep the runtime key apart from the state dir"; else p "key file is outside the state dir"; fi
else w "key file $KEY not found (human step, stage 3); pass --key-file PATH to check another location"; fi

port_listening() {
  if command -v ss >/dev/null 2>&1; then ss -ltn 2>/dev/null | awk '{print $4}' | grep -Eq "[:.]$1\$"
  elif command -v lsof >/dev/null 2>&1; then lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1
  else return 2; fi
}
for port in "$PUB" "$ADM"; do
  port_listening "$port"; rc=$?
  if [ $rc -eq 0 ]; then w "port $port already listening (fine if it is our gateway)"
  elif [ $rc -eq 1 ]; then p "port $port free"
  else w "cannot check port $port: neither ss nor lsof is available"; fi
done

if [ -d "$STATE" ]; then
  pm=$(modeof "$STATE")
  if [ "$pm" = "700" ]; then p "state dir mode 700"; else f "state dir mode is $pm, expected 700"; fi
  if in_git "$STATE/x" ; then
    if git -C "$STATE" check-ignore -q . 2>/dev/null; then w "state dir is inside a git work tree but ignored; prefer a location outside any repository"
    else f "state dir is inside a git work tree and not ignored: it holds secrets, move it or ignore it"; fi
  else p "state dir is not inside a git work tree"; fi
  for fl in admin.secret path.token connect-url.txt subscriptions.json ledger.jsonl pointers.json; do
    [ -e "$STATE/$fl" ] || continue
    pm=$(modeof "$STATE/$fl")
    if [ "$pm" = "600" ]; then p "$fl mode 600"; else f "$fl mode is $pm, expected 600"; fi
  done
else w "state dir $STATE does not exist yet (created on first serve)"; fi

if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  p "systemd --user available"
else w "no systemd --user; use another supervisor"; fi

if [ "$OFFLINE" = 1 ]; then w "offline: skipped the api.openai.com HEAD request"
elif command -v curl >/dev/null 2>&1; then
  if curl -sS -o /dev/null --max-time 8 -I https://api.openai.com/ 2>/dev/null; then p "outbound HTTPS to api.openai.com reachable (single HEAD request)"
  else w "cannot reach api.openai.com:443 (proxy? set it in the tunnel profile)"; fi
fi
w "MANUAL: confirm in ChatGPT that Plugins offers a custom MCP server with a Tunnel connection and that MCP Events is available; confirm egress to the callback host"
exit $fail
