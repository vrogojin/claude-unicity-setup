# jq-real.sh - sourced by the intake hooks (on-dm, on-group-message, classify-inbound). On native Windows the daemon resolves and probes the real jq.exe once
# (lib/a2a-platform.mjs installJqReal) and exports A2A_JQ_REAL; this defines `jq` as that binary with -b (no CRLF), exported to child bash processes, so no
# per-call shim bash is forked (about 60 fork+exec pairs per hook). Without A2A_JQ_REAL nothing changes: the PATH shim (hooks/shim/jq) stays the fallback.
if [ -n "${A2A_JQ_REAL:-}" ] && [ -f "$A2A_JQ_REAL" ] && [ -x "$A2A_JQ_REAL" ]; then
  jq() { "$A2A_JQ_REAL" -b "$@"; }; export -f jq
fi
