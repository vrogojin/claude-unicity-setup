#!/bin/bash
# a2a-identity.sh — per-session A2A identity profiles (docs/a2a-identity-model.md). Also reachable as: a2a.sh identity <cmd> ...
#
#   a2a-identity.sh create  [--name N] [--register]      mint a NEW Unicity ID and bind it to THIS session (nothing is created implicitly)
#   a2a-identity.sh attach  [--id ID] [--confirm-rebind] resume: re-bind this session to its ID; refuses when continuity cannot be proven
#   a2a-identity.sh fork    [--from ID] [--register]     a forked session gets a NEW ID; the original binding is untouched
#   a2a-identity.sh show    [--id ID] [--json]           this session's ID (a legacy project identity is shown read-only as "legacy")
#   a2a-identity.sh list    [--json]                     every profile on this host + legacy project defaults
#   a2a-identity.sh release [--id ID]                    let go of the ID (keys, spool and grants are kept)
#   a2a-identity.sh revoke  --id ID                      the owner or --operator: stop all delivery for the ID
#   a2a-identity.sh root    [--id ID]                    print the state root this session may act as (e.g. CLAUDE_PROJECT_DIR=$(... root))
# Adapters (detected inside Claude Code; otherwise pass --adapter + --native-ref): claude-interactive|claude-headless|codex-cli|codex-desktop|session|other
# Profiles live in ~/.unicity-a2a/identities/<id8>/ (0700). Key material is never printed. Exit: 0 ok / 2 refusal or usage / 3 not found or unavailable.
set -uo pipefail
AI_DIR="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo .)"
unset BASH_ENV ENV 2>/dev/null; _acl_a2a_identity=0
for _acf_a2a_identity in $(compgen -A function); do case "$_acf_a2a_identity" in _tc_*|team_identity_path) unset -f "$_acf_a2a_identity" 2>/dev/null; if declare -F "$_acf_a2a_identity" >/dev/null 2>&1; then _acl_a2a_identity=1; fi;; esac; done
if [ "$_acl_a2a_identity" = 0 ]; then . "$AI_DIR/a2a-common.sh" 2>/dev/null || _acl_a2a_identity=1; fi
for _acf_a2a_identity in _tc_agent_dir team_identity_path _tc_sif_required_enabled _tc_sif_outbound_allows _tc_dm_verdict _tc_sphere_helper; do declare -F "$_acf_a2a_identity" >/dev/null 2>&1 || _acl_a2a_identity=1; done
case "$(declare -Fr 2>/dev/null)" in *"declare -fr _tc_"*|*"declare -fr team_identity_path"*) _acl_a2a_identity=1;; esac
if [ "$_acl_a2a_identity" != 0 ]; then for _acf_a2a_identity in $(compgen -A function); do case "$_acf_a2a_identity" in _tc_*|team_identity_path) unset -f "$_acf_a2a_identity" 2>/dev/null;; esac; done; echo "ERROR(a2a-identity): a2a-common.sh not loaded or incomplete (half-deployed or tampered hooks): re-run setup.sh - failing closed" >&2; unset _acl_a2a_identity _acf_a2a_identity; return 3 2>/dev/null || exit 3; fi; unset _acl_a2a_identity _acf_a2a_identity
PROJECT="${CLAUDE_PROJECT_DIR:-$(CDPATH= cd "$AI_DIR/../.." 2>/dev/null && pwd)}"
err() { echo "ERROR(a2a-identity): $*" >&2; }
helper="$(type _tc_sphere_helper >/dev/null 2>&1 && _tc_sphere_helper)"
[ -n "$helper" ] || { err "cannot resolve sphere-helper.mjs (set TEAM_SPHERE_HELPER or re-run setup.sh)"; exit 3; }
LIB="$(CDPATH= cd "$(dirname "$helper")" && pwd)"
NODE="$(command -v node)" || { err "node not found"; exit 3; }
[ -f "$LIB/a2a-identity.mjs" ] || { err "a2a-identity.mjs not found next to $helper (re-run setup.sh)"; exit 3; }
export TEAM_SPHERE_HELPER="$helper" NODE_PATH="$LIB/../node_modules:${NODE_PATH:-}"

case "${1:-}" in
  create|attach|fork|show|list|release|revoke|root) cmd="$1"; shift; exec "$NODE" "$LIB/a2a-identity.mjs" "$cmd" --project "$PROJECT" --hooks "$AI_DIR" "$@" ;;
  *) sed -n 2,15p "$0"; exit 2 ;;
esac
