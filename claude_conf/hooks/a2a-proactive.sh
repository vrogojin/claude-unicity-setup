#!/bin/bash
# a2a-proactive.sh — operator entry point for the project-scoped PROACTIVE SEND policy (docs/a2a-proactive-send.md).
#
#   a2a-proactive.sh allow --peer <hex|npub|name> --thread <tid|prefix> [--caller-thread <uuid>] [--max-chars N] [--per-hour N] [--per-day N]
#                          [--min-interval-sec N] [--max-unanswered N] [--expires 7d] --yes     write the policy: ONE peer, ONE thread
#   a2a-proactive.sh show [--json]                    the policy (shortened) and the remaining budget
#   a2a-proactive.sh revoke --yes                     disable a2a_send; queued intents are refused by the worker
#   a2a-proactive.sh status [--send-id X] [--json]    intents and their delivery stages (never text)
#   a2a-proactive.sh reset-budget --yes               the rate counters count from now
# Default OFF: nothing changes until `allow` is run. Only the operator writes the policy; the model-facing tool cannot. Exit: 0 ok / 2 refusal or usage / 3 setup problem / 4 policy file unusable.
set -uo pipefail
AP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || echo .)"
. "$AP_DIR/team-coord.sh" 2>/dev/null || true
PROJECT="${CLAUDE_PROJECT_DIR:-$(cd "$AP_DIR/../.." 2>/dev/null && pwd)}"
err() { echo "ERROR(a2a-proactive): $*" >&2; }
helper="$(type _tc_sphere_helper >/dev/null 2>&1 && _tc_sphere_helper)"
[ -n "$helper" ] || { err "cannot resolve sphere-helper.mjs (set TEAM_SPHERE_HELPER or re-run setup.sh)"; exit 3; }
LIB="$(cd "$(dirname "$helper")" && pwd)"
NODE="$(command -v node)" || { err "node not found"; exit 3; }
[ -f "$LIB/a2a-proactive-cli.mjs" ] || { err "a2a-proactive-cli.mjs not found next to $helper (re-run setup.sh)"; exit 3; }
export TEAM_SPHERE_HELPER="$helper" NODE_PATH="$LIB/../node_modules:${NODE_PATH:-}"

case "${1:-}" in
  allow|show|revoke|status|reset-budget) cmd="$1"; shift; exec "$NODE" "$LIB/a2a-proactive-cli.mjs" "$cmd" --project "$PROJECT" "$@" ;;
  *) sed -n 2,11p "$0"; exit 2 ;;
esac
