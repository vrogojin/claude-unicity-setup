#!/bin/bash
# a2a-proactive.sh — operator entry point for the project-scoped PROACTIVE SEND policy (docs/a2a-proactive-send.md).
#
#   a2a-proactive.sh allow --peer <hex|npub|name> --thread <tid|prefix> [--label L] [--caller-thread <uuid>] [--max-chars N] [--per-hour N] [--per-day N]
#                          [--min-interval-sec N] [--max-unanswered N] [--expires 7d] --yes     add ONE grant (one session, one peer, one thread); prints its ROUTE id
#   a2a-proactive.sh allow --peer <hex|npub|name> --new-thread (--text - | --text-file F) [--topic T] [--label L] --expires <=2h --yes   ONE-SHOT new-thread grant: the owner approves the EXACT text; this process stays in the FOREGROUND as its only publisher
#   a2a-proactive.sh show [--grant G] [--json]        the grants (shortened) and each one's remaining budget
#   a2a-proactive.sh revoke (--grant G | --all) --yes   end one grant (the others are untouched); queued intents are refused by the worker
#   a2a-proactive.sh status [--grant G] [--send-id X] [--json]   intents and their delivery stages (never text)
#   a2a-proactive.sh audit [--grant G] [--json]                   the append-only audit log (hashes and lengths, never text unless an unattended window opted in)
#   a2a-proactive.sh reset-budget --grant G --yes     that grant's rate counters count from now
#   a2a-proactive.sh resolve --send-id X (--dismiss | --adopt <mid>) --yes   MANUAL end of an intent left `materializing` (never retried automatically)
#   a2a-proactive.sh unattended-on --grant G --expires <=8h [--per-hour N] [--per-day N] [--max-unanswered N] [--max-chars N] [--log-text] --workspace DIR --yes
#                                                     opt in to a short unattended window (ONLY a2a_send, tighter caps); `unattended-off --grant G --yes` ends it
#   a2a-proactive.sh doctor-acl                       read-only private-state check; on Windows prints the icacls command YOU run (never run by us); allow / unattended-on refuse while it fails
# Default OFF: nothing changes until `allow` is run. Only the operator writes the policy; the model-facing tool cannot. Exit: 0 ok / 2 refusal or usage / 3 setup problem / 4 policy file unusable.
set -uo pipefail
AP_DIR="$(CDPATH= cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo .)"
unset BASH_ENV ENV 2>/dev/null; _acl_a2a_proactive=0
for _acf_a2a_proactive in $(compgen -A function); do case "$_acf_a2a_proactive" in _tc_*|team_identity_path) unset -f "$_acf_a2a_proactive" 2>/dev/null; if declare -F "$_acf_a2a_proactive" >/dev/null 2>&1; then _acl_a2a_proactive=1; fi;; esac; done
if [ "$_acl_a2a_proactive" = 0 ]; then . "$AP_DIR/a2a-common.sh" 2>/dev/null || _acl_a2a_proactive=1; fi
for _acf_a2a_proactive in _tc_agent_dir team_identity_path _tc_sif_required_enabled _tc_sif_outbound_allows _tc_dm_verdict _tc_sphere_helper; do declare -F "$_acf_a2a_proactive" >/dev/null 2>&1 || _acl_a2a_proactive=1; done
case "$(declare -Fr 2>/dev/null)" in *"declare -fr _tc_"*|*"declare -fr team_identity_path"*) _acl_a2a_proactive=1;; esac
if [ "$_acl_a2a_proactive" != 0 ]; then for _acf_a2a_proactive in $(compgen -A function); do case "$_acf_a2a_proactive" in _tc_*|team_identity_path) unset -f "$_acf_a2a_proactive" 2>/dev/null;; esac; done; echo "ERROR(a2a-proactive): a2a-common.sh not loaded or incomplete (half-deployed or tampered hooks): re-run setup.sh - failing closed" >&2; unset _acl_a2a_proactive _acf_a2a_proactive; return 3 2>/dev/null || exit 3; fi; unset _acl_a2a_proactive _acf_a2a_proactive
PROJECT="${CLAUDE_PROJECT_DIR:-$(CDPATH= cd "$AP_DIR/../.." 2>/dev/null && pwd)}"
err() { echo "ERROR(a2a-proactive): $*" >&2; }
helper="$(type _tc_sphere_helper >/dev/null 2>&1 && _tc_sphere_helper)"
[ -n "$helper" ] || { err "cannot resolve sphere-helper.mjs (set TEAM_SPHERE_HELPER or re-run setup.sh)"; exit 3; }
LIB="$(CDPATH= cd "$(dirname "$helper")" && pwd)"
NODE="$(command -v node)" || { err "node not found"; exit 3; }
[ -f "$LIB/a2a-proactive-cli.mjs" ] || { err "a2a-proactive-cli.mjs not found next to $helper (re-run setup.sh)"; exit 3; }
export TEAM_SPHERE_HELPER="$helper" NODE_PATH="$LIB/../node_modules:${NODE_PATH:-}"

case "${1:-}" in
  allow|show|revoke|status|audit|reset-budget|resolve|unattended-on|unattended-off|doctor-acl) cmd="$1"; shift; exec "$NODE" "$LIB/a2a-proactive-cli.mjs" "$cmd" --project "$PROJECT" "$@" ;;
  *) sed -n 2,16p "$0"; exit 2 ;;
esac
