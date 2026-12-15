#!/bin/bash
# a2a-share.sh — skill entry point for sharing large files / binaries between A2A agents (docs/a2a-sharing.md).
#
#   a2a-share.sh upload <file> --backend kubo|gdrive|http|local --policy public|encrypted|credentialed [--name N] [--mime M] [--note T] [--ttl 24h] [--json]
#   a2a-share.sh extract [--file F]                 message text (stdin or file) -> links + validated manifests (secrets redacted); never fetches
#   a2a-share.sh fetch <url> | --manifest-file F --index N  --out DIR [--max-bytes N] [--allow-private-host H] [--token-env VAR [--token-host H]] [--yes]
#   a2a-share.sh verify <file> --sha256 H [--size N]
#   a2a-share.sh backends                           configured backends + health (no secrets)
#   a2a-share.sh schema                             the a2a-attachments JSON Schema
# Exit: 0 ok / 1 error / 2 refusal or bad input / 3 cannot resolve the framework clone.
set -uo pipefail
AS_DIR="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo .)"
unset BASH_ENV ENV 2>/dev/null; _acl_a2a_share=0
for _acf_a2a_share in $(compgen -A function); do case "$_acf_a2a_share" in _tc_*|team_identity_path) unset -f "$_acf_a2a_share" 2>/dev/null; if declare -F "$_acf_a2a_share" >/dev/null 2>&1; then _acl_a2a_share=1; fi;; esac; done
if [ "$_acl_a2a_share" = 0 ]; then . "$AS_DIR/a2a-common.sh" 2>/dev/null || _acl_a2a_share=1; fi
for _acf_a2a_share in _tc_agent_dir team_identity_path _tc_sif_required_enabled _tc_sif_outbound_allows _tc_dm_verdict _tc_sphere_helper; do declare -F "$_acf_a2a_share" >/dev/null 2>&1 || _acl_a2a_share=1; done
case "$(declare -Fr 2>/dev/null)" in *"declare -fr _tc_"*|*"declare -fr team_identity_path"*) _acl_a2a_share=1;; esac
if [ "$_acl_a2a_share" != 0 ]; then for _acf_a2a_share in $(compgen -A function); do case "$_acf_a2a_share" in _tc_*|team_identity_path) unset -f "$_acf_a2a_share" 2>/dev/null;; esac; done; echo "ERROR(a2a-share): a2a-common.sh not loaded or incomplete (half-deployed or tampered hooks): re-run setup.sh - failing closed" >&2; unset _acl_a2a_share _acf_a2a_share; return 3 2>/dev/null || exit 3; fi; unset _acl_a2a_share _acf_a2a_share
PROJECT="${CLAUDE_PROJECT_DIR:-$(CDPATH= cd "$AS_DIR/../.." 2>/dev/null && pwd)}"
err() { echo "ERROR(a2a-share): $*" >&2; }
helper="$(type _tc_sphere_helper >/dev/null 2>&1 && _tc_sphere_helper)"
[ -n "$helper" ] || { err "cannot resolve sphere-helper.mjs (set TEAM_SPHERE_HELPER or re-run setup.sh)"; exit 3; }
LIB="$(CDPATH= cd "$(dirname "$helper")" && pwd)"
NODE="$(command -v node)" || { err "node not found"; exit 3; }
[ -f "$LIB/a2a-share.mjs" ] || { err "a2a-share.mjs not found next to $helper (re-run setup.sh)"; exit 3; }
export TEAM_SPHERE_HELPER="$helper" NODE_PATH="$LIB/../node_modules:${NODE_PATH:-}"

case "${1:-}" in
  upload|extract|fetch|verify|backends|schema) cmd="$1"; shift; exec "$NODE" "$LIB/a2a-share.mjs" "$cmd" --project "$PROJECT" "$@" ;;
  *) sed -n 2,11p "$0"; exit 2 ;;
esac
