#!/bin/bash
# probe-macos.sh — READ-ONLY discovery for the Codex Desktop wake experiment (macOS; also runs on Linux for the Linux desktop preview).
# bash 3.2 / BSD userland compatible. Writes nothing except its own report file in the current directory.
# It never starts, stops or restarts anything, never connects to the Desktop's private IPC socket, never prints env vars or auth files.
#
#   bash probe-macos.sh [--marker KIT-SCRATCH] [--no-node]
#
# Output: kit-desktop-probe-<timestamp>.txt (secrets/home path redacted). Send that file back.
set -u
MARKER="KIT-SCRATCH"; USE_NODE=1
while [ $# -gt 0 ]; do case "$1" in --marker) MARKER="$2"; shift 2;; --no-node) USE_NODE=0; shift;; -h|--help) sed -n '2,9p' "$0"; exit 0;; *) echo "unknown arg $1"; exit 2;; esac; done
HERE="$(cd "$(dirname "$0")" && pwd)"
TS="$(date +%Y%m%d-%H%M%S)"; OUT="$PWD/kit-desktop-probe-$TS.txt"
CH="${CODEX_HOME:-$HOME/.codex}"
umask 077

redact() { perl -pe 's/((?:token|secret|password|passwd|api[_-]?key|authorization|bearer|cookie)[A-Za-z_-]*["\x27]?\s*[=: ]\s*)\S+/$1<redacted>/gi; s/sk-[A-Za-z0-9_-]{8,}/sk-<redacted>/g' | sed "s#$HOME#~#g"; }
say() { printf '%s\n' "$*"; }
hdr() { printf '\n===== %s =====\n' "$*"; }
# run a command with a timeout (no coreutils `timeout` on macOS); kills only its own child PID
run_t() { local secs="$1"; shift; "$@" & local pid=$!; local i=0; while kill -0 "$pid" 2>/dev/null; do if [ "$i" -ge $((secs*10)) ]; then kill "$pid" 2>/dev/null; say "(timed out after ${secs}s)"; break; fi; sleep 0.1; i=$((i+1)); done; wait "$pid" 2>/dev/null; }

main() {
hdr "kit"; say "codex-desktop probe v1  $(date -u +%Y-%m-%dT%H:%M:%SZ)  marker=$MARKER"
hdr "os"; uname -a; if command -v sw_vers >/dev/null 2>&1; then sw_vers; fi

hdr "desktop app bundles"
FOUND_APP=0
for app in "/Applications/Codex.app" "/Applications/ChatGPT.app" "$HOME/Applications/Codex.app" "$HOME/Applications/ChatGPT.app"; do
  [ -d "$app" ] || continue; FOUND_APP=1; say "app: $app"
  if [ -x /usr/libexec/PlistBuddy ]; then
    for k in CFBundleIdentifier CFBundleShortVersionString CFBundleVersion; do say "  $k = $(/usr/libexec/PlistBuddy -c "Print :$k" "$app/Contents/Info.plist" 2>/dev/null)"; done
  fi
  find "$app/Contents" -maxdepth 7 -type f \( -name codex -o -name 'codex-*' \) -perm -u+x 2>/dev/null | head -5 | while read -r b; do say "  bundled binary: $b"; say "    version: $(run_t 10 "$b" --version 2>&1 | head -1)"; done
done
for d in /opt/ChatGPT /opt/Codex /usr/share/chatgpt /usr/lib/chatgpt "$HOME/.local/share/ChatGPT"; do [ -d "$d" ] && { FOUND_APP=1; say "linux app dir: $d"; }; done
[ "$FOUND_APP" = 1 ] || say "no Desktop app bundle found in the usual places"

hdr "codex cli"
if command -v codex >/dev/null 2>&1; then
  say "codex on PATH: $(command -v codex)"; say "version: $(run_t 10 codex --version 2>&1 | head -1)"
  say "-- codex app-server daemon version (prints JSON; read-only status query) --"; run_t 15 codex app-server daemon version 2>&1 | head -20
else say "codex CLI not on PATH (fine: Desktop bundles its own)"; fi

hdr "CODEX_HOME layout ($CH)"
for sub in app-server-control app-server-daemon ipc; do
  if [ -e "$CH/$sub" ]; then say "-- $sub/"; ls -la "$CH/$sub" 2>&1 | grep -v -E 'auth|token' ; else say "-- $sub/ absent"; fi
done
S="$CH/app-server-control/app-server-control.sock"
if [ -L "$S" ]; then say "control socket is a symlink -> $(readlink "$S")"; fi
if [ -S "$S" ] || [ -S "$(readlink "$S" 2>/dev/null)" ]; then say "CONTROL_SOCKET=present"; else say "CONTROL_SOCKET=absent"; fi
if [ -f "$CH/app-server-daemon/app-server.pid" ]; then say "-- app-server.pid content:"; head -c 400 "$CH/app-server-daemon/app-server.pid" | tr -d '\000' ; echo; fi
say "-- daemon tmp dirs:"; ls -ld /tmp/codex-daemon-* "${TMPDIR:-/tmp}"/codex-daemon-* 2>/dev/null | sort -u | grep . || say "(none)"
[ -e "$CH/ipc/ipc.sock" ] && say "NOTE: Desktop private window-router socket exists ($CH/ipc/ipc.sock). The kit never connects to it."

hdr "processes (codex / ChatGPT / Codex app)"
ps -axo pid=,ppid=,user=,etime=,command= 2>/dev/null | grep -i -E 'codex|chatgpt' | grep -v -E 'grep|probe-macos' | cut -c1-400
APS=$(ps -axo pid=,command= 2>/dev/null | grep -E 'codex[^ ]* app-server' | grep -v grep | awk '{print $1}')
for p in $APS; do
  hdr "app-server pid $p"
  pp=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' '); say "parent: $pp $(ps -o command= -p "$pp" 2>/dev/null | cut -c1-200)"
  say "args: $(ps -o command= -p "$p" 2>/dev/null | cut -c1-300)"
  if command -v lsof >/dev/null 2>&1; then
    say "-- fd 0/1 (PIPE => stdio child of its parent):"; lsof -nP -a -p "$p" -d 0,1 2>/dev/null | tail -n +2
    say "-- unix sockets:"; lsof -nP -a -p "$p" -U 2>/dev/null | tail -n +2 | head -20
    say "-- TCP listeners:"; lsof -nP -a -p "$p" -iTCP -sTCP:LISTEN 2>/dev/null | tail -n +2
  elif [ -d "/proc/$p/fd" ]; then
    say "-- fds:"; ls -l "/proc/$p/fd" 2>/dev/null | awk '{print $9,$10,$11}' | head -30
  fi
done
[ -z "$APS" ] && say "no 'codex app-server' process running"
if command -v lsof >/dev/null 2>&1; then hdr "all codex-owned listening unix sockets"; lsof -nP -a -U -c codex 2>/dev/null | grep -E 'sock|control' | head -20; fi
if command -v ss >/dev/null 2>&1; then hdr "ss unix listeners mentioning codex"; ss -xlp 2>/dev/null | grep -i codex | head -20; fi

if [ "$USE_NODE" = 1 ]; then
  hdr "JSON-RPC probe (read-only: initialize, thread/loaded/list, thread/read)"
  if ! command -v node >/dev/null 2>&1; then say "node not found: install Node >= 18 or run the probe later";
  elif [ -S "$S" ] || [ -S "$(readlink "$S" 2>/dev/null)" ]; then
    (cd "$PWD" && run_t 30 node "$HERE/codex-appserver-probe.mjs" list --socket "$S" --find "$MARKER" --out "$PWD/kit-list-$TS.json" 2>&1)
  else say "no control socket: Desktop is not on the shared daemon right now (or the daemon is stopped). Nothing to probe."; fi
fi

hdr "summary"
say "DESKTOP_APP_FOUND=$FOUND_APP"
say "APP_SERVER_PIDS=$(echo $APS)"
say "See README section 'Reading the result' to interpret."
}
main 2>&1 | redact | tee "$OUT"
chmod 600 "$OUT" 2>/dev/null
echo; echo "report: $OUT"
