#!/bin/bash
# a2a-thread.sh — operator/skill entry point for A2A threads (docs/a2a-threads-design.md).
#
#   a2a-thread.sh list [--json]                    every thread (topic, messages, heads, gaps)
#   a2a-thread.sh show <tid|prefix> [--text] [--json]   topological view of one thread
#   a2a-thread.sh gaps [tid|prefix] [--json]       missing (cited but never seen) messages
#   a2a-thread.sh pending [--json]                 undelivered (message, recipient) pairs
#   a2a-thread.sh resend [--tid T] [--all] [--json]     re-send pending pairs (identical bytes)
#   a2a-thread.sh release <outboxId> --reviewed   re-screen + re-arm a content_guard_quarantine record (never bypasses the guard)
#   a2a-thread.sh peer <hex|npub|name> --capable|--legacy   record whether a peer speaks threads
#   a2a-thread.sh verify <tid|prefix> [--json]     re-validate every stored message (read-only)
# Exit: 0 ok / 2 usage or refusal / 3 not found / 4 verify found problems.
set -uo pipefail
AT_DIR="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo .)"
unset BASH_ENV ENV 2>/dev/null; _acl_a2a_thread=0
for _acf_a2a_thread in $(compgen -A function); do case "$_acf_a2a_thread" in _tc_*|team_identity_path) unset -f "$_acf_a2a_thread" 2>/dev/null; if declare -F "$_acf_a2a_thread" >/dev/null 2>&1; then _acl_a2a_thread=1; fi;; esac; done
if [ "$_acl_a2a_thread" = 0 ]; then . "$AT_DIR/a2a-common.sh" 2>/dev/null || _acl_a2a_thread=1; fi
for _acf_a2a_thread in _tc_agent_dir team_identity_path _tc_sif_required_enabled _tc_sif_outbound_allows _tc_dm_verdict _tc_sphere_helper; do declare -F "$_acf_a2a_thread" >/dev/null 2>&1 || _acl_a2a_thread=1; done
case "$(declare -Fr 2>/dev/null)" in *"declare -fr _tc_"*|*"declare -fr team_identity_path"*) _acl_a2a_thread=1;; esac
if [ "$_acl_a2a_thread" != 0 ]; then for _acf_a2a_thread in $(compgen -A function); do case "$_acf_a2a_thread" in _tc_*|team_identity_path) unset -f "$_acf_a2a_thread" 2>/dev/null;; esac; done; echo "ERROR(a2a-thread): a2a-common.sh not loaded or incomplete (half-deployed or tampered hooks): re-run setup.sh - failing closed" >&2; unset _acl_a2a_thread _acf_a2a_thread; return 3 2>/dev/null || exit 3; fi; unset _acl_a2a_thread _acf_a2a_thread
PROJECT="${CLAUDE_PROJECT_DIR:-$(CDPATH= cd "$AT_DIR/../.." 2>/dev/null && pwd)}"
err() { echo "ERROR(a2a-thread): $*" >&2; }
helper="$(type _tc_sphere_helper >/dev/null 2>&1 && _tc_sphere_helper)"
[ -n "$helper" ] || { err "cannot resolve sphere-helper.mjs (set TEAM_SPHERE_HELPER or re-run setup.sh)"; exit 3; }
LIB="$(CDPATH= cd "$(dirname "$helper")" && pwd)"
NODE="$(command -v node)" || { err "node not found"; exit 3; }
[ -f "$LIB/a2a-thread-cli.mjs" ] || { err "a2a-thread-cli.mjs not found next to $helper (re-run setup.sh)"; exit 3; }
export TEAM_SPHERE_HELPER="$helper" NODE_PATH="$LIB/../node_modules:${NODE_PATH:-}"
TH=("$NODE" "$LIB/a2a-thread-cli.mjs")

case "${1:-}" in
  list|show|gaps|pending|resend|release|peer|verify) cmd="$1"; shift; exec "${TH[@]}" "$cmd" --project "$PROJECT" "$@" ;;
  *) sed -n 2,13p "$0"; exit 2 ;;
esac
