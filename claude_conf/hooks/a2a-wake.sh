#!/bin/bash
# a2a-wake.sh — operator entry point for A2A wake (event-driven Claude Code / Codex turns on DMs).
#
#   a2a-wake.sh enable  --harness claude|codex --workspace /abs/dir [--session NAME] [--peers hex,hex] [--no-services]
#   a2a-wake.sh enable  --harness codex-session [--thread-id ID] [--socket PATH] [--peers hex,hex] [--no-services]
#                                  wake the INTERACTIVE Codex thread (run inside it): same as a2a-bridge.sh register --harness codex (docs/a2a-codex-session.md)
#   a2a-wake.sh enable  --harness codex-desktop --thread-id UUID --codex-bin ABS --state-dir ABS [--accepted-version V] [--answer-timeout-sec S] [--mcp-server-name N] [--no-services]
#                                  EXPERIMENTAL, opt-in: wake one Codex Desktop thread (docs/codex-desktop-experimental.md)
#   a2a-wake.sh disable            rollback to MANUAL processing; queued work is preserved (never deleted)
#   a2a-wake.sh allow-peer <64-hex|registry-name> [--no-restart]
#                                  let ONE more authorized peer wake this agent: adds its key to "peers" in a2a-wake.json
#                                  (backed up, atomic) and restarts the worker, which reads the file only at start
#   a2a-wake.sh status [--json]    read-only health (a2a-doctor)
#   a2a-wake.sh install-units      systemd --user units: start at boot/login, restart on failure (Linux/WSL)
#   a2a-wake.sh uninstall-units    stop + remove the units
#   a2a-wake.sh supervise          portable restart-loop for hosts without systemd (macOS, WSL1)
#
# `enable` is the ONE configuration step for an already-paired agent: it keeps the existing identity,
# registry, grants and relays (no re-pairing) and only adds .claude/agent/a2a-wake.json.
set -uo pipefail
AW_HOOK_DIR="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo .)"
unset BASH_ENV ENV 2>/dev/null; _acl_a2a_wake=0
for _acf_a2a_wake in $(compgen -A function); do case "$_acf_a2a_wake" in _tc_*|team_identity_path) unset -f "$_acf_a2a_wake" 2>/dev/null; if declare -F "$_acf_a2a_wake" >/dev/null 2>&1; then _acl_a2a_wake=1; fi;; esac; done
if [ "$_acl_a2a_wake" = 0 ]; then . "$AW_HOOK_DIR/a2a-common.sh" 2>/dev/null || _acl_a2a_wake=1; fi
for _acf_a2a_wake in _tc_agent_dir team_identity_path _tc_sif_required_enabled _tc_sif_outbound_allows _tc_dm_verdict _tc_sphere_helper; do declare -F "$_acf_a2a_wake" >/dev/null 2>&1 || _acl_a2a_wake=1; done
case "$(declare -Fr 2>/dev/null)" in *"declare -fr _tc_"*|*"declare -fr team_identity_path"*) _acl_a2a_wake=1;; esac
if [ "$_acl_a2a_wake" != 0 ]; then for _acf_a2a_wake in $(compgen -A function); do case "$_acf_a2a_wake" in _tc_*|team_identity_path) unset -f "$_acf_a2a_wake" 2>/dev/null;; esac; done; echo "ERROR(a2a-wake): a2a-common.sh not loaded or incomplete (half-deployed or tampered hooks): re-run setup.sh - failing closed" >&2; unset _acl_a2a_wake _acf_a2a_wake; return 3 2>/dev/null || exit 3; fi; unset _acl_a2a_wake _acf_a2a_wake     # defines _tc_sphere_helper (helper resolver); fails closed
PROJECT="${CLAUDE_PROJECT_DIR:-$(CDPATH= cd "$AW_HOOK_DIR/../.." 2>/dev/null && pwd)}"
. "$AW_HOOK_DIR/a2a-wake-win.sh" || { echo "ERROR(a2a-wake): a2a-wake-win.sh is missing beside a2a-wake.sh (half-deployed hooks): re-run setup.sh" >&2; exit 3; }   # Git Bash helpers + jq shim PATH
CFG="$PROJECT/.claude/agent/a2a-wake.json"
err() { echo "ERROR(a2a-wake): $*" >&2; }
helper="$(type _tc_sphere_helper >/dev/null 2>&1 && _tc_sphere_helper)"
[ -n "$helper" ] || { err "cannot resolve sphere-helper.mjs (set TEAM_SPHERE_HELPER or re-run setup.sh)"; exit 3; }
LIB="$(CDPATH= cd "$(dirname "$helper")" && pwd)"
NODE="$(command -v node)" || { err "node not found"; exit 3; }
KEY="$(printf '%s' "$PROJECT" | { sha1sum 2>/dev/null || shasum 2>/dev/null; } | cut -c1-12)"
UDIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
MARK="$PROJECT/.claude/agent/a2a/managed-by-service"
have_systemd() { command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; }

write_cfg() { # harness workspace session peers_csv enabled
  local h="$1" ws="$2" sess="$3" peers="$4" en="$5" tmp
  mkdir -p "$(dirname "$CFG")"; tmp="$CFG.tmp.$$"
  local base='{}'; [ -f "$CFG" ] && base="$(cat "$CFG")"
  printf '%s' "$base" | jq --arg h "$h" --arg ws "$ws" --arg s "$sess" --arg peers "$peers" --argjson en "$en" '
      . + {version:1, enabled:$en, harness:$h, workspace:$ws, session:$s}
      | (if $peers != "" then .peers = ($peers | split(",") | map(select(length==64))) else . end)' > "$tmp" \
    && chmod 600 "$tmp" && mv "$tmp" "$CFG"
}

cmd_install_units() {
  have_systemd || { err "systemd --user is not available here. Use: a2a-wake.sh supervise   (or run the two node commands from your own supervisor — docs/a2a-wake.md)"; return 1; }
  mkdir -p "$UDIR" "$PROJECT/.claude/agent/a2a"
  local t
  for t in daemon worker; do
    # templates ship beside the deployed hooks (.claude/templates) and in the clone (claude_conf/templates)
    local tpl=""; for d in "$AW_HOOK_DIR/../templates/systemd" "$LIB/../claude_conf/templates/systemd"; do [ -f "$d/unicity-a2a-$t.service" ] && { tpl="$d/unicity-a2a-$t.service"; break; }; done
    [ -n "$tpl" ] || { err "systemd template unicity-a2a-$t.service not found"; return 1; }
    sed -e "s|@KEY@|$KEY|g" -e "s|@PROJECT@|$PROJECT|g" -e "s|@LIB@|$LIB|g" -e "s|@NODE@|$NODE|g" -e "s|@PATH@|$PATH|g" \
      "$tpl" > "$UDIR/unicity-a2a-$t-$KEY.service" || return 1
  done
  : > "$MARK"
  systemctl --user daemon-reload
  # An interactive-session daemon may already hold the pidfile; hand over cleanly.
  "$NODE" "$LIB/sphere-daemon.mjs" stop --project "$PROJECT" >/dev/null 2>&1 || true
  systemctl --user enable --now "unicity-a2a-daemon-$KEY.service" "unicity-a2a-worker-$KEY.service" || return 1
  loginctl enable-linger "$USER" >/dev/null 2>&1 || echo "NOTE: could not enable linger — services start at login, not at host boot. Run: sudo loginctl enable-linger $USER" >&2
  echo "installed + started: unicity-a2a-daemon-$KEY.service unicity-a2a-worker-$KEY.service"
}
cmd_uninstall_units() {
  if have_systemd; then systemctl --user disable --now "unicity-a2a-worker-$KEY.service" "unicity-a2a-daemon-$KEY.service" >/dev/null 2>&1 || true; fi
  rm -f "$UDIR/unicity-a2a-worker-$KEY.service" "$UDIR/unicity-a2a-daemon-$KEY.service" "$MARK"
  have_systemd && systemctl --user daemon-reload
  echo "units removed (queue untouched)"
}
# codex-desktop guard: a CLAUDE_PROJECT_DIR inherited from another session must never redirect enable/disable to a project these hooks do not belong to.
_aw_hooks_project() { (CDPATH= cd "$AW_HOOK_DIR/../.." 2>/dev/null && pwd -P); }
_aw_is_desktop_cfg() { jq -e '.harness == "codex-desktop"' "$1/.claude/agent/a2a-wake.json" >/dev/null 2>&1; }
_aw_project_guard() {   # $1 = action; returns 1 (refuse) when CLAUDE_PROJECT_DIR is set and is not the project of these hooks
  [ -n "${CLAUDE_PROJECT_DIR:-}" ] || return 0
  local a b; a="$(CDPATH= cd "$CLAUDE_PROJECT_DIR" 2>/dev/null && pwd -P)"; b="$(_aw_hooks_project)"
  [ -n "$a" ] && [ "$a" = "$b" ] && return 0
  err "CLAUDE_PROJECT_DIR ($CLAUDE_PROJECT_DIR) is not the project these hooks belong to (${b:-unknown}): refusing '$1' for codex-desktop; re-run as CLAUDE_PROJECT_DIR=\"${b}\" bash ${b}/.claude/hooks/a2a-wake.sh $1 ..."; return 1
}
stop_worker() {
  if have_systemd && systemctl --user is-enabled "unicity-a2a-worker-$KEY.service" >/dev/null 2>&1; then systemctl --user stop "unicity-a2a-worker-$KEY.service" 2>/dev/null; fi
  local pid; pid="$(jq -r '.pid // empty' "$PROJECT/.claude/agent/a2a/worker-status.json" 2>/dev/null)"
  if _aw_msys; then   # Git Bash: fail closed. No status file = prove no worker runs; an unreadable status or empty pid is never "stopped"
    [ -e "$PROJECT/.claude/agent/a2a/worker-status.json" ] || { _aw_win_no_worker; return; }
    [ -n "$pid" ] || { echo "a2a-wake: worker-status.json is unreadable or has no pid — NOT rolling back; stop the worker window, fix or remove the file, then retry" >&2; return 1; }
    _aw_stop_win "$pid"; return
  fi
  # by PID, never pkill -f; and only a pid whose command line really is the A2A worker (a stale status file can carry a reused pid)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    local _cmd; _cmd="$(ps -p "$pid" -o command= 2>/dev/null)"
    case "$_cmd" in
      "") kill -0 "$pid" 2>/dev/null || return 0   # exited between the liveness check and ps: nothing left to stop
          echo "a2a-wake: cannot verify that pid $pid is the A2A worker (ps unsupported or unusable?) — not rolling back" >&2; return 1 ;;   # FAIL CLOSED: alive but unidentifiable
      *a2a-worker*) kill -TERM "$pid" 2>/dev/null
        # WAIT for it to exit (bounded): a rollback while the worker still owns records would hand the same message to a manual work item AND the worker
        local n=0; while kill -0 "$pid" 2>/dev/null && [ "$n" -lt "${A2A_WAKE_STOP_WAIT_S:-30}" ]; do sleep 1; n=$((n + 1)); done
        if kill -0 "$pid" 2>/dev/null; then echo "a2a-wake: worker pid $pid did not exit within 30s — NOT rolling back (queued work stays with the worker); retry 'a2a-wake.sh disable' once it is gone" >&2; return 1; fi ;;
      *) : ;;   # not the worker (stale pid): nothing to stop
    esac
  fi
  return 0
}

case "${1:-}" in
  enable)
    shift; H=""; WS=""; SESS="a2a-main"; PEERS=""; PEERS_SET=0; SVC=1; TID=""; CSOCK=""; CBIN=""; SDIR=""; AVER=""; ATO=""; MSN=""
    while [ $# -gt 0 ]; do case "$1" in
      --harness) H="$2"; shift 2;; --workspace) WS="$2"; shift 2;; --session) SESS="$2"; shift 2;;
      --thread-id) TID="$2"; shift 2;; --socket) CSOCK="$2"; shift 2;;
      --codex-bin) CBIN="$2"; shift 2;; --state-dir) SDIR="$2"; shift 2;; --accepted-version) AVER="$2"; shift 2;; --answer-timeout-sec) ATO="$2"; shift 2;; --mcp-server-name) MSN="$2"; shift 2;;
      --peers) PEERS="$2"; PEERS_SET=1; shift 2;; --no-services) SVC=0; shift;; *) err "unknown option $1"; exit 2;; esac; done
    if [ "$H" = codex-session ]; then
      # Interactive Codex thread: the bridge owns registration + supervision. Every option is handed over UNPARSED; `--peers=VALUE` keeps "given but
      # empty" distinct from "omitted", and the one parser (lib/a2a-peers.mjs, in the bridge) decides. Nothing is written here.
      export TEAM_SPHERE_HELPER="$helper" NODE_PATH="$LIB/../node_modules:${NODE_PATH:-}"
      set -- register --harness codex --project "$PROJECT"
      [ -n "$TID" ] && set -- "$@" --thread-id "$TID"
      [ -n "$CSOCK" ] && set -- "$@" --socket "$CSOCK"
      [ "$PEERS_SET" = 1 ] && set -- "$@" "--peers=$PEERS"
      [ "$SVC" = 0 ] && set -- "$@" --no-start   # this command does not START the bridge; one that already runs still reconciles the registration
      exec "$NODE" "$LIB/a2a-bridge.mjs" "$@"
    fi
    if [ "$H" = codex-desktop ]; then
      # EXPERIMENTAL Codex Desktop thread: the node CLI validates and writes a2a-wake.json (identity/registry/grants untouched); then the usual services + doctor step
      [ -f "$LIB/a2a-desktop-cli.mjs" ] || { err "this lib has no codex-desktop harness: update the claude-unicity-setup clone ($LIB)"; exit 2; }
      _aw_project_guard enable || exit 2
      [ "$PEERS_SET" = 0 ] || { err "--peers is not supported with --harness codex-desktop (the grant between the two ends is the allowlist; use a2a-wake.sh allow-peer later)"; exit 2; }
      [ -z "$WS$CSOCK" ] || { err "--workspace / --socket are not used by --harness codex-desktop"; exit 2; }
      set -- enable --project "$PROJECT" --session "$SESS" --thread-id "$TID" --codex-bin "$CBIN" --state-dir "$SDIR" --accepted-version "$AVER"
      [ -n "$ATO" ] && set -- "$@" --answer-timeout-sec "$ATO"
      [ -n "$MSN" ] && set -- "$@" --mcp-server-name "$MSN"
      "$NODE" "$LIB/a2a-desktop-cli.mjs" "$@" || exit 2
      if [ "$SVC" = 1 ]; then cmd_install_units || echo "services not installed automatically; start manually: a2a-wake.sh supervise   (or: node $LIB/sphere-daemon.mjs start --project $PROJECT --live &  node $LIB/a2a-worker.mjs run --project $PROJECT &)"; fi
      sleep 2; exec "$NODE" "$LIB/a2a-doctor.mjs" --project "$PROJECT"
    fi
    [ -z "$CBIN$SDIR$AVER$ATO$MSN" ] || { err "--codex-bin/--state-dir/--accepted-version/--answer-timeout-sec/--mcp-server-name apply to --harness codex-desktop only"; exit 2; }
    [ -z "$TID$CSOCK" ] || { err "--thread-id and --socket apply to --harness codex-session only"; exit 2; }
    # The accepted harnesses come from ONE registry (lib/a2a-harnesses.mjs, asked through the worker's check-harness verb); a lib older than these hooks
    # does not know the verb, and an old worker treats any command as "run": never invoke a verb the lib does not name.
    grep -q "'check-harness'" "$LIB/a2a-worker.mjs" 2>/dev/null || { err "this lib does not support the harness check (a2a-worker.mjs is older than these hooks): update the claude-unicity-setup clone ($LIB) and retry"; exit 2; }
    _hm="$("$NODE" "$LIB/a2a-worker.mjs" check-harness --harness "$H" 2>&1 >/dev/null)" || { err "${_hm:---harness claude|codex required}"; exit 2; }
    case "$WS" in /*|[A-Za-z]:[\\/]*|\\\\*) ;; *) err "--workspace must be an absolute path"; exit 2;; esac   # POSIX, or a Windows drive/UNC path (Git Bash); lib/a2a-worker.mjs check-workspace is the authority
    [ -d "$WS" ] || { err "workspace does not exist: $WS (create a DEDICATED directory; the harness is bound to it)"; exit 2; }
    # Workspace rules: ONE implementation (lib/a2a-worker.mjs workspaceRuleViolation, the same check the worker applies at start).
    command -v "$NODE" >/dev/null 2>&1 || { err "node is required to validate the workspace ($NODE not found)"; exit 2; }
    # FAIL CLOSED on a half-upgrade (hooks newer than lib): an old a2a-worker.mjs treats ANY command as "run the worker", so never invoke
    # a verb the lib does not name. Refusal by the rules is exit 2 (rule text); a lib without the verb is exit 64 -> update the clone.
    _upd="this lib does not support the workspace check (a2a-worker.mjs is older than these hooks): update the claude-unicity-setup clone ($LIB) and retry"
    grep -q "'check-workspace'" "$LIB/a2a-worker.mjs" 2>/dev/null || { err "$_upd"; exit 2; }
    _wsr="$("$NODE" "$LIB/a2a-worker.mjs" check-workspace --project "$PROJECT" --workspace "$WS" 2>&1 >/dev/null)"; _wrc=$?
    [ "$_wrc" -eq 64 ] && { err "$_upd"; exit 2; }
    [ "$_wrc" -eq 0 ] || { err "${_wsr:-workspace check failed}"; exit 2; }
    command -v "$H" >/dev/null 2>&1 || { err "'$H' CLI not found on PATH"; exit 2; }
    [ -f "$PROJECT/.claude/agent/identity.json" ] || { err "no identity at $PROJECT/.claude/agent — pair this agent first (setup.sh); wake never creates identities"; exit 2; }
    write_cfg "$H" "$WS" "$SESS" "$PEERS" true || { err "could not write $CFG"; exit 1; }
    echo "wrote $CFG (harness=$H session=$SESS workspace=$WS) — existing identity/registry/grants untouched"
    if [ "$SVC" = 1 ]; then cmd_install_units || echo "services not installed automatically; start manually (docs/a2a-wake.md): node $LIB/sphere-daemon.mjs start --project $PROJECT --live &  node $LIB/a2a-worker.mjs run --project $PROJECT &"; fi
    sleep 2; exec "$NODE" "$LIB/a2a-doctor.mjs" --project "$PROJECT" ;;
  disable)
    if _aw_is_desktop_cfg "$PROJECT" || { _hp="$(_aw_hooks_project)"; [ -n "$_hp" ] && _aw_is_desktop_cfg "$_hp"; }; then _aw_project_guard disable || exit 2; fi
    [ -f "$CFG" ] && { tmp="$CFG.tmp.$$"; jq '.enabled=false' "$CFG" > "$tmp" && chmod 600 "$tmp" && mv "$tmp" "$CFG"; }
    if ! stop_worker; then
      # the rollback did not happen: leave a CONSISTENT state (still enabled) so the retry message below is true
      if [ -f "$CFG" ]; then
        tmp="$CFG.tmp.$$"
        if jq '.enabled=true' "$CFG" > "$tmp" && chmod 600 "$tmp" && mv "$tmp" "$CFG"; then echo "a2a-wake: restored enabled=true in $CFG (disable did not complete; nothing was rolled back)" >&2
        else rm -f "$tmp"; echo "a2a-wake: WARNING could not restore enabled=true in $CFG — set it manually" >&2; fi
      fi
      exit 3
    fi
    # new DMs now take the legacy path (classifier reads enabled:false); move what is still waiting
    "$NODE" "$LIB/a2a-worker.mjs" rollback --project "$PROJECT"
    echo "wake DISABLED. Queued items were converted to ordinary work items for /process-agent-requests; nothing was deleted."
    echo "In-flight/ambiguous/needs_approval items remain in the ledger (see: a2a-wake.sh status). Re-enable any time with: a2a-wake.sh enable …" ;;
  allow-peer)
    shift; WHO="${1:-}"; RESTART=1
    [ -n "$WHO" ] || { err "usage: a2a-wake.sh allow-peer <64-hex|registry-name> [--no-restart]"; exit 2; }
    shift; case "${1:-}" in --no-restart) RESTART=0;; "") : ;; *) err "unknown option $1"; exit 2;; esac
    [ -f "$CFG" ] || { err "no $CFG: enable wake first (a2a-wake.sh enable ...)"; exit 2; }
    # an interactive Codex registration has ONE way to change its allowlist (docs/a2a-codex-session.md "--peers"): refused here before anything is written
    if [ "$(jq -r '.harness // ""' "$CFG" 2>/dev/null)" = codex-session ]; then err "allow-peer does not apply to a codex-session registration: run a2a-bridge.sh unregister, then a2a-bridge.sh register --harness codex --peers <full list> (nothing was changed)"; exit 2; fi
    ENTRY=""
    # a hex-looking argument must be a COMPLETE key: the registry matches key PREFIXES, so a mistyped 63-char key would silently pick a peer
    if [[ "$WHO" =~ ^[0-9a-fA-F]+$ ]] && [ "${#WHO}" -ne 64 ]; then err "'$WHO' looks like a pubkey but has ${#WHO} characters (need 64): copy the full key from a2a.sh peers"; exit 2; fi
    if [[ "$WHO" =~ ^[0-9a-fA-F]{64}$ ]]; then HEX="$(printf '%s' "$WHO" | tr 'A-F' 'a-f')"
    else
      ENTRY="$(CLAUDE_PROJECT_DIR="$PROJECT" bash "$AW_HOOK_DIR/agent-registry.sh" get "$WHO" 2>/dev/null)"
      HEX="$(printf '%s' "$ENTRY" | jq -r '.pubkey // empty' 2>/dev/null)"
    fi
    [[ "$HEX" =~ ^[0-9a-f]{64}$ ]] || { err "cannot resolve '$WHO' to a 64-hex pubkey (use the full key from: a2a.sh peers; never retype it)"; exit 2; }
    if [ -z "$ENTRY" ]; then ENTRY="$(CLAUDE_PROJECT_DIR="$PROJECT" bash "$AW_HOOK_DIR/agent-registry.sh" get "$HEX" 2>/dev/null)"; fi
    if ! printf '%s' "$ENTRY" | jq -e '.status=="authorized" and (.capabilities|index("chat"))' >/dev/null 2>&1; then
      echo "WARNING(a2a-wake): ${HEX:0:8}... is not an authorized peer holding the \"chat\" capability, so its messages still will not wake you. Grant it: a2a.sh authorize $HEX chat" >&2
    fi
    if [ "$(jq -r '(.peers // []) | length' "$CFG")" = "0" ]; then
      echo "a2a-wake: \"peers\" is empty, which already allows EVERY authorized peer to wake you; nothing to add (adding one key would RESTRICT wake to that key)."; exit 0
    fi
    if jq -e --arg h "$HEX" '.peers | index($h)' "$CFG" >/dev/null 2>&1; then echo "a2a-wake: ${HEX:0:8}... is already in peers"
    else
      tmp="$CFG.tmp.$$"; cp -p "$CFG" "$CFG.bak-allow-peer" || { err "could not back up $CFG"; exit 1; }
      jq --arg h "$HEX" '.peers = ((.peers // []) + [$h] | unique)' "$CFG" > "$tmp" && chmod 600 "$tmp" && mv "$tmp" "$CFG" || { rm -f "$tmp"; err "could not update $CFG"; exit 1; }
      echo "a2a-wake: added ${HEX:0:8}... to peers (previous file: $CFG.bak-allow-peer)"
    fi
    if [ "$RESTART" = 1 ]; then
      if have_systemd && systemctl --user is-enabled "unicity-a2a-worker-$KEY.service" >/dev/null 2>&1; then systemctl --user restart "unicity-a2a-worker-$KEY.service" && echo "a2a-wake: worker restarted (systemd)"
      else
        _wpid="$(jq -r '.pid // empty' "$PROJECT/.claude/agent/a2a/worker-status.json" 2>/dev/null)"
        if [ -z "$_wpid" ] || ! kill -0 "$_wpid" 2>/dev/null; then
          echo "a2a-wake: no worker is running; the new peer list takes effect when you start it (a2a-wake.sh status)"
        elif [ ! -e "$MARK" ]; then
          # a hand-started worker has no supervisor: stopping it would leave the agent unwakeable
          err "worker pid $_wpid is not supervised (no bridge/service marker), so it was NOT stopped; restart it yourself: the new peer list is only read at worker start"; exit 3
        elif stop_worker; then echo "a2a-wake: worker stopped; the bridge / supervise loop respawns it within ~30s with the new list (check: a2a-wake.sh status)"
        else err "worker did not stop; restart it yourself, the new peer list is only read at worker start"; exit 3; fi
      fi
    else echo "a2a-wake: NOT restarted: the worker reads peers only at start; restart it before testing"; fi ;;
  status) shift; exec "$NODE" "$LIB/a2a-doctor.mjs" --project "$PROJECT" "$@" ;;
  install-units) cmd_install_units ;;
  uninstall-units) cmd_uninstall_units ;;
  supervise)
    # Portable fallback (no systemd): restart-loop with backoff. Run under nohup/tmux or a login item.
    # The node children are recorded by PID and killed by PID on stop (killing only the loop subshells would orphan them),
    # and the service marker is removed on exit so a later interactive session manages the daemon again.
    SUPDIR="$(mktemp -d "${TMPDIR:-/tmp}/a2a-sup.XXXXXX")" || exit 1
    MARK_MINE=0; [ -e "$MARK" ] || MARK_MINE=1      # the marker is also written by the systemd units and the bridge: only remove what THIS run created
    trap 'for f in "$SUPDIR"/*.pid; do [ -f "$f" ] && kill "$(cat "$f")" 2>/dev/null; done; kill $(jobs -p) 2>/dev/null; [ "$MARK_MINE" = 1 ] && rm -f "$MARK"; rm -rf "$SUPDIR"; exit 0' TERM INT EXIT
    export CLAUDE_PROJECT_DIR="$PROJECT" TEAM_SPHERE_HELPER="$helper" NODE_PATH="$LIB/../node_modules:${NODE_PATH:-}"
    : > "$MARK" 2>/dev/null
    ( while :; do "$NODE" "$LIB/sphere-daemon.mjs" start --project "$PROJECT" --live & echo $! > "$SUPDIR/daemon.pid"; wait $!; rm -f "$SUPDIR/daemon.pid"; sleep 3; done ) &
    ( while :; do "$NODE" "$LIB/a2a-worker.mjs" run --project "$PROJECT" & echo $! > "$SUPDIR/worker.pid"; wait $!; rc=$?; rm -f "$SUPDIR/worker.pid"; [ "$rc" -eq 3 ] && { echo "wake disabled — worker not restarted"; break; }; sleep 5; done ) &
    wait ;;
  *) sed -n 2,16p "$0" ;;
esac
