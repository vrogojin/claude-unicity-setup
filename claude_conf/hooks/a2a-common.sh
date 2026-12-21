#!/bin/bash
# a2a-common.sh — the shared transport-helper-path and outbound-guard primitives the A2A hooks
# need, split out of team-coord.sh (seam S6) so A2A hooks no longer source the team engine.
#
# Holds EXACTLY: _tc_agent_dir, team_identity_path, _tc_sif_required_enabled,
# _tc_sif_outbound_allows (the ONE shared outbound content-guard contract), _tc_dm_verdict (the send-dm
# verdict label a2a.sh dm prints) and _tc_sphere_helper (the helper-path resolver). Function names and bodies are unchanged
# (moved verbatim) so every existing caller and test keeps working. team-coord.sh sources
# this file, so sourcing team-coord.sh still defines all of them.
#
# Sourcing only defines functions (no side effects, no `set` changes, no state dir; it never touches the caller's BASH_ENV/ENV).
# Threat model (docs/a2a-hook-threat-model.md): the hook environment is trusted like the user's shell; the sealed loads that source this file defend
# against stale/inherited definitions of OUR names and half-deployed hooks, not against an adversary who writes the environment. Node spawns hooks under `bash -p`.
TC_HOOK_DIR="$(_d="$(dirname -- "${BASH_SOURCE[0]:-$0}")" && [ -n "$_d" ] && CDPATH= cd -- "$_d" 2>/dev/null && pwd)" && [ -n "$TC_HOOK_DIR" ] || { echo "ERROR(a2a-common): cannot resolve the hooks directory - failing closed" >&2; return 3 2>/dev/null || exit 3; }

# ============================================================================
# Helper path, outbound guard, send verdict
# ============================================================================
_tc_agent_dir() {
  if [ -n "${CLAUDE_PROJECT_DIR:-}" ] && [ -d "$CLAUDE_PROJECT_DIR/.claude/agent" ]; then
    printf '%s' "$CLAUDE_PROJECT_DIR/.claude/agent"; return
  fi
  printf '%s' "$TC_HOOK_DIR/../agent"
}

team_identity_path() {
  [ -n "${TEAM_IDENTITY_FILE:-}" ] && { printf '%s' "$TEAM_IDENTITY_FILE"; return; }
  printf '%s' "$(_tc_agent_dir)/identity.json"
}

# OUTBOUND CONTENT GUARD (shared contract with a2a.sh / remote-coord.sh): a send is allowed ONLY IF the guard script (when it exists)
# exits 0 AND its whole stdout is exactly ONE line of JSON whose .decision is the string "pass". Non-zero exit, empty / multi-line /
# unparseable / contradictory output, or any other decision blocks. A MISSING guard script allows the send only when SIF is not
# enabled+required (env SIF_ENABLED/SIF_REQUIRED, else .sif.* of the agent config); enabled+required blocks.
# Usage: _tc_sif_outbound_allows <guard-script> <principal> <envelope-json> [<config.json>]     0 = allowed, 1 = blocked
_tc_sif_required_enabled() {
  local en="${SIF_ENABLED:-}" rq="${SIF_REQUIRED:-}" cfg="${1:-}"; [ -n "$cfg" ] || cfg="$(_tc_agent_dir)/config.json"
  if [ -f "$cfg" ]; then
    [ -n "$en" ] || en="$(jq -r '.sif.enabled // empty' "$cfg" 2>/dev/null)"
    [ -n "$rq" ] || rq="$(jq -r '.sif.required // empty' "$cfg" 2>/dev/null)"
  fi
  case "$en" in true|1|yes) ;; *) return 1;; esac
  case "$rq" in true|1|yes) return 0;; *) return 1;; esac
}

_tc_sif_outbound_allows() {
  local guard="$1" principal="$2" body="$3" cfg="${4:-}"
  if [ ! -f "$guard" ]; then _tc_sif_required_enabled "$cfg" && return 1; return 0; fi
  local out grc
  out="$(printf '%s' "$body" | bash "$guard" check --direction outbound --principal "$principal" --source agent-comms 2>/dev/null)"; grc=$?
  [ "$grc" = 0 ] || return 1
  [ -n "$out" ] || return 1
  case "$out" in *$'\n'*) return 1;; esac
  # ONE document, an object, .decision == "pass": slurp the WHOLE captured output (so `{} {"decision":"pass"}` or a trailing/partial
  # second document cannot pass on the last result alone); no substring counting (a clean pass may mention "decision" in .reasons).
  printf '%s' "$out" | jq -e -s 'length == 1 and (.[0] | type == "object") and (.[0].decision == "pass")' >/dev/null 2>&1 || return 1
  # CANONICAL FORM: the line must equal its own compact re-serialization. jq collapses duplicate keys (last wins), so any
  # duplicate-key object (at any depth, any value type: {"decision":{"x":1},"decision":"pass"}) differs from its re-serialization and
  # is blocked. The real guard prints `jq -c` output, so genuine output is unaffected; a guard must print compact one-line JSON.
  [ "$(printf '%s' "$out" | jq -c . 2>/dev/null)" = "$out" ]
}

_tc_sphere_helper() {
  # setup.sh COPIES these hooks into <project>/.claude/hooks/, but the transport helper must
  # stay under the framework clone (it loads @unicitylabs/sphere-sdk from the clone's
  # node_modules). So the relative candidates below cannot reach it on a fresh peer — the
  # recorded absolute path can. Resolution order: explicit env → recorded config → candidates.
  # (1) Explicit override.
  if [ -n "${TEAM_SPHERE_HELPER:-}" ] && [ -f "${TEAM_SPHERE_HELPER}" ]; then
    printf '%s' "$TEAM_SPHERE_HELPER"; return
  fi
  # (2) transport.helper_path recorded in the agent config by setup.sh.
  local cfg; cfg="$(_tc_agent_dir)/config.json"
  if [ -f "$cfg" ]; then
    local hp; hp="$(jq -r '.transport.helper_path // ""' "$cfg" 2>/dev/null || echo "")"
    [ -n "$hp" ] && [ -f "$hp" ] && { printf '%s' "$hp"; return; }
  fi
  # (3) Fallback: relative candidates — only reachable when the hooks run IN PLACE under the clone.
  local cands=(
    "${CLAUDE_PROJECT_DIR:-}/../lib/sphere-helper.mjs"
    "${CLAUDE_PROJECT_DIR:-}/lib/sphere-helper.mjs"
    "$TC_HOOK_DIR/../../lib/sphere-helper.mjs"
    "$TC_HOOK_DIR/../../../lib/sphere-helper.mjs"
  )
  local c; for c in "${cands[@]}"; do [ -f "$c" ] && { printf '%s' "$c"; return; }; done
  printf ''
}

# ── send-dm verdict (shared by team_emit, rc_emit, a2a.sh) ───────────────────────────
# `sphere-helper send-dm` prints one JSON line and exits 0 = relay ACCEPTED the exact event (OK for its id, or the id read back),
# 3 = relay REJECTED it (explicit OK false), 2 = UNKNOWN (timeout / no OK / wrong id: the relay MAY still hold it), other = helper failure.
# Relay acceptance is NOT recipient receipt. Callers treat any non-zero as "not delivered" but must SAY which: use this to label it.
#   _tc_dm_verdict <helper-exit-code> <helper-stdout-json>  -> one-line label on stdout (never the message body)
_tc_dm_verdict() {
  local rc="$1" j="${2:-}" ev reason
  ev="$(printf '%s' "$j" | jq -r '.event_id // empty' 2>/dev/null | cut -c1-16)"
  reason="$(printf '%s' "$j" | jq -r '.reason // empty' 2>/dev/null | tr '\n\r' '  ' | cut -c1-80)"
  case "$rc" in
    0) printf 'relay accepted%s' "${ev:+ (event ${ev}...)}";;
    3) printf 'REJECTED by relay%s%s' "${reason:+: $reason}" "${ev:+ (event ${ev}...)}";;
    2) printf 'submitted, relay NOT confirmed%s%s (may still be delivered; do not blindly re-send)' "${reason:+: $reason}" "${ev:+ (event ${ev}...)}";;
    *) printf 'send failed (transport)';;
  esac
}

