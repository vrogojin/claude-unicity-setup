#!/bin/bash
# a2a-bridge.sh — operator/skill entry point for the per-host A2A bridge.
#
#   a2a-bridge.sh register [--receiver-class bypass|prompting] [--replace] [--takeover]
#         Run INSIDE the interactive Claude Code session that should be woken by remote peers. Finds the host's
#         bridge (starts one if none is running), registers this session under this project's Nostr identity,
#         and switches this agent's wake config to the `session` harness. Grants/identity/relays are untouched.
#   a2a-bridge.sh register --harness codex [--thread-id ID] [--socket PATH] [--peers hex,hex] [--replace] [--takeover] [--no-start]
#         Run INSIDE the interactive Codex session: registers its loaded thread on the shared Codex App Server (docs/a2a-codex-session.md).
#   a2a-bridge.sh unregister      roll this agent back to MANUAL processing (queued work becomes ordinary work items)
#   a2a-bridge.sh status [--json] bridge + registered sessions + delivery queue (exit 0 ok / 4 degraded / 3 down)
#   a2a-bridge.sh start | stop    start (detached, idempotent) / stop the host bridge
#   a2a-bridge.sh install-unit | uninstall-unit    systemd --user unit so the bridge starts at boot/login (Linux/WSL)
#   a2a-bridge.sh prune-gone [--older-than DAYS] [--include-open] [--yes] [--limit N] [--budget-sec N] [--after KEY] [--json]
#         List (dry run, the default; read-only, creates nothing) the delivery records whose project directory or
#         .claude/agent/a2a is positively absent; with --yes delete those older than DAYS (default 30), re-verified one by
#         one (needs the existing bridge state; creates only lock entries in its state/locks). --limit: CANDIDATE rows per run
#         (default 5000; skips never count); --budget-sec: scan time budget (default 30); --after KEY: continue a stopped scan. `--older-than 0` = ALL AGES (removes the age floor; with --yes it warns on stderr; max 36500). Options are `--name value` or `--name=value`; the subcommand comes first; an unknown option/subcommand, a stray argument, a repeated option (register/unregister/status: allowed, the last value wins) or a missing value is a usage error (exit 1, nothing deleted).
#         Exit 0 ok / 1 usage error or no bridge state / 2 a delete failed.
set -uo pipefail
AB_DIR="$(CDPATH= cd -- "$(dirname -- "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo .)"   # absolute (pwd), so A2A_BRIDGE_INVOKED_AS below is a runnable path even for `bash a2a-bridge.sh` without a slash
# round 30: `prune-gone` is dispatched BEFORE sourcing a2a-common.sh (previously team-coord.sh -> state-dir.sh which ran `mkdir -p /tmp/claude/<hash>`), so its dry run creates nothing.
# The helper is resolved here without sourcing anything: $TEAM_SPHERE_HELPER, then transport.helper_path of the agent config, then in-place candidates.
if [ "${1:-}" = "prune-gone" ]; then
  _pg_proj="${CLAUDE_PROJECT_DIR:-$(CDPATH= cd "$AB_DIR/../.." 2>/dev/null && pwd)}"; _pg_h=""
  if [ -n "${TEAM_SPHERE_HELPER:-}" ] && [ -f "$TEAM_SPHERE_HELPER" ]; then _pg_h="$TEAM_SPHERE_HELPER"; fi
  if [ -z "$_pg_h" ] && [ -f "$_pg_proj/.claude/agent/config.json" ] && command -v jq >/dev/null 2>&1; then
    _pg_hp="$(jq -r '.transport.helper_path // ""' "$_pg_proj/.claude/agent/config.json" 2>/dev/null || echo "")"; [ -n "$_pg_hp" ] && [ -f "$_pg_hp" ] && _pg_h="$_pg_hp"
  fi
  if [ -z "$_pg_h" ]; then for _pg_c in "$_pg_proj/../lib/sphere-helper.mjs" "$_pg_proj/lib/sphere-helper.mjs" "$AB_DIR/../../lib/sphere-helper.mjs" "$AB_DIR/../../../lib/sphere-helper.mjs"; do [ -f "$_pg_c" ] && { _pg_h="$_pg_c"; break; }; done; fi
  [ -n "$_pg_h" ] || { echo "ERROR(a2a-bridge): cannot resolve sphere-helper.mjs (set TEAM_SPHERE_HELPER or re-run setup.sh)" >&2; exit 3; }
  _pg_lib="$(CDPATH= cd "$(dirname "$_pg_h")" && pwd)"; _pg_node="$(command -v node)" || { echo "ERROR(a2a-bridge): node not found" >&2; exit 3; }
  shift
  A2A_BRIDGE_INVOKED_AS="$AB_DIR/$(basename -- "${BASH_SOURCE[0]:-$0}")" NODE_PATH="$_pg_lib/../node_modules:${NODE_PATH:-}" exec "$_pg_node" "$_pg_lib/a2a-bridge.mjs" prune-gone "$@"
fi
unset BASH_ENV ENV 2>/dev/null; _acl_a2a_bridge=0
for _acf_a2a_bridge in $(compgen -A function); do case "$_acf_a2a_bridge" in _tc_*|team_identity_path) unset -f "$_acf_a2a_bridge" 2>/dev/null; if declare -F "$_acf_a2a_bridge" >/dev/null 2>&1; then _acl_a2a_bridge=1; fi;; esac; done
if [ "$_acl_a2a_bridge" = 0 ]; then . "$AB_DIR/a2a-common.sh" 2>/dev/null || _acl_a2a_bridge=1; fi
for _acf_a2a_bridge in _tc_agent_dir team_identity_path _tc_sif_required_enabled _tc_sif_outbound_allows _tc_dm_verdict _tc_sphere_helper; do declare -F "$_acf_a2a_bridge" >/dev/null 2>&1 || _acl_a2a_bridge=1; done
case "$(declare -Fr 2>/dev/null)" in *"declare -fr _tc_"*|*"declare -fr team_identity_path"*) _acl_a2a_bridge=1;; esac
if [ "$_acl_a2a_bridge" != 0 ]; then for _acf_a2a_bridge in $(compgen -A function); do case "$_acf_a2a_bridge" in _tc_*|team_identity_path) unset -f "$_acf_a2a_bridge" 2>/dev/null;; esac; done; echo "ERROR(a2a-bridge): a2a-common.sh not loaded or incomplete (half-deployed or tampered hooks): re-run setup.sh - failing closed" >&2; unset _acl_a2a_bridge _acf_a2a_bridge; return 3 2>/dev/null || exit 3; fi; unset _acl_a2a_bridge _acf_a2a_bridge
PROJECT="${CLAUDE_PROJECT_DIR:-$(CDPATH= cd "$AB_DIR/../.." 2>/dev/null && pwd)}"
err() { echo "ERROR(a2a-bridge): $*" >&2; }
helper="$(type _tc_sphere_helper >/dev/null 2>&1 && _tc_sphere_helper)"
[ -n "$helper" ] || { err "cannot resolve sphere-helper.mjs (set TEAM_SPHERE_HELPER or re-run setup.sh)"; exit 3; }
LIB="$(CDPATH= cd "$(dirname "$helper")" && pwd)"
NODE="$(command -v node)" || { err "node not found"; exit 3; }
export TEAM_SPHERE_HELPER="$helper" NODE_PATH="$LIB/../node_modules:${NODE_PATH:-}"
UDIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"; UNIT="$UDIR/unicity-a2a-bridge.service"
have_systemd() { command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; }
BR=("$NODE" "$LIB/a2a-bridge.mjs")

case "${1:-}" in
  register)   shift; exec "${BR[@]}" register --project "$PROJECT" "$@" ;;
  unregister) shift; exec "${BR[@]}" unregister --project "$PROJECT" "$@" ;;
  status)     shift; exec "${BR[@]}" status "$@" ;;
  start)      shift; exec "${BR[@]}" start "$@" ;;
  stop)       shift; exec "${BR[@]}" stop "$@" ;;
  prune-gone) shift; exec "${BR[@]}" prune-gone "$@" ;;
  install-unit)
    have_systemd || { err "systemd --user is not available. Use: a2a-bridge.sh start (detached) or run '${BR[*]} run' under your own supervisor."; exit 1; }
    tpl=""; for d in "$AB_DIR/../templates/systemd" "$LIB/../claude_conf/templates/systemd"; do [ -f "$d/unicity-a2a-bridge.service" ] && { tpl="$d/unicity-a2a-bridge.service"; break; }; done
    [ -n "$tpl" ] || { err "unicity-a2a-bridge.service template not found"; exit 1; }
    mkdir -p "$UDIR"; sed -e "s|@LIB@|$LIB|g" -e "s|@NODE@|$NODE|g" -e "s|@PATH@|$PATH|g" "$tpl" > "$UNIT" || exit 1
    [ -n "${A2A_BRIDGE_DIR:-}" ] && sed -i.bak "/^\[Service\]/a Environment=A2A_BRIDGE_DIR=$A2A_BRIDGE_DIR" "$UNIT" && rm -f "$UNIT.bak"
    "${BR[@]}" stop >/dev/null 2>&1 || true; sleep 1
    systemctl --user daemon-reload && systemctl --user enable --now unicity-a2a-bridge.service || exit 1
    loginctl enable-linger "$USER" >/dev/null 2>&1 || echo "NOTE: could not enable linger — the bridge starts at login, not at host boot. Run: sudo loginctl enable-linger $USER" >&2
    echo "installed + started: unicity-a2a-bridge.service" ;;
  uninstall-unit)
    have_systemd && systemctl --user disable --now unicity-a2a-bridge.service >/dev/null 2>&1; rm -f "$UNIT"; have_systemd && systemctl --user daemon-reload
    echo "unit removed (registrations and queue untouched)" ;;
  ""|help|-h|--help) sed -n 2,16p "$0" ;;
  *) err "unknown subcommand: $1"; sed -n 2,16p "$0" >&2; exit 1 ;;
esac
