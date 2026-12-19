#!/bin/bash
# a2a-wake-win.sh - SOURCED by a2a-wake.sh: the native-Windows (Git Bash / MSYS / Cygwin) pieces, kept out of the main script so it stays small.
# Sourcing it under MSYS also puts hooks/shim (the jq -b shim: a native jq.exe writes CRLF) first on PATH. Tests: test/a2a-wake-stop-win.test.sh (preconditions, outcome
# mapping, fail-closed paths; fake PowerShell) and test/windows-real-smoke.test.mjs (the REAL scripts against real processes on a real Windows host).
# Needs AW_HOOK_DIR (set by the caller). Defines _aw_msys, _aw_lc, _aw_norm, _aw_canon, _aw_win_query, _aw_ps_script, _aw_stop_win, _aw_win_no_worker; changes
# nothing elsewhere.
#
# Why this is not `kill`: under MSYS `kill -0`/`ps` see MSYS pids, not the native pid a node.exe worker records, and there are no process groups. The stop is
#   1. a LOCALE-INDEPENDENT structured query (PowerShell Win32_Process; UTF-8 output). A query that FAILED (WMI down, access denied, ...) is "unknown", never "gone":
#      the scripts run with ErrorAction Stop, and absence is an explicit token printed only by the success branch;
#   2. preconditions read from worker-status.json here (recorded executable, project canonically equal to this one, recorded arguments present);
#   3. ONE PowerShell script (win-stop-worker.ps1) that VERIFIES and TERMINATES while holding an OS handle to the process, obtained before anything is read, so the pid
#      cannot be reused between the check and the kill (there is no separate shell-side `taskkill /PID`). Two independent proofs, BOTH required, read from that handle /
#      that process: the creation identity (the worker records its own Process.StartTime as UTC ticks at startup, proc.creation; EXACT equality, no tolerance) and the
#      image plus the command line's arguments (parsed with Windows rules, compared exactly, case-insensitively, with the recorded proc.args). Neither = "not ours";
#      one without the other = UNKNOWN, fail closed, never "not ours". Descendants are verified by pid + creation time and killed through their own handles. This is a
#      HARD kill (Node on Windows has no SIGTERM: a turn in flight is left to recovery);
#   4. a re-query: only a proven "gone" returns success. Everything else fails closed (exit 3 in `disable`, nothing rolled back).
_aw_msys() { case "${A2A_WAKE_UNAME:-$(uname -s 2>/dev/null)}" in MINGW*|MSYS*|CYGWIN*) return 0;; esac; return 1; }
# Comparable form of a PATH: lower case, native slashes turned to '/', no trailing slash. _aw_norm first asks cygpath for the native spelling of an MSYS path
# (/c/Users/x -> C:/Users/x).
_aw_lc() { printf '%s' "$1" | tr 'A-Z\\' 'a-z/' | sed 's#/*$##'; }
_aw_norm() { local p="$1"; command -v cygpath >/dev/null 2>&1 && p="$(cygpath -m "$1" 2>/dev/null || printf '%s' "$1")"; _aw_lc "$p"; }
# Canonical form of a PROJECT path (native spelling or MSYS): when the directory exists, its physical path (junctions/symlinks resolved, `.`/`..`/doubled and trailing
# slashes gone); otherwise the lexical form (`/./` and a trailing `/.` removed).
_aw_canon() {
  local p="$1" u r
  if command -v cygpath >/dev/null 2>&1; then u="$(cygpath -u "$p" 2>/dev/null || printf '%s' "$p")"; else u="$p"; fi
  if [ -d "$u" ] && r="$(CDPATH= cd -P "$u" 2>/dev/null && pwd -P)" && [ -n "$r" ]; then _aw_norm "$r"; return; fi
  _aw_lc "$(printf '%s' "$p" | tr '\\' '/' | sed 's#/\./#/#g; s#//*#/#g; s#/\.$##')"
}
# $1 = numeric pid. Prints NONE (the query SUCCEEDED and found no such process) or OK<TAB>image; returns 1 when the query failed or answered anything else (unknown).
# The pid travels in the environment, never inside the PowerShell text.
_aw_win_query() {
  local ps="${A2A_WAKE_POWERSHELL:-powershell}" out rc tab; tab="$(printf '\t')"
  command -v "$ps" >/dev/null 2>&1 || return 1
  out="$(A2A_WAKE_QPID="$1" "$ps" -NoProfile -NonInteractive -Command '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $ErrorActionPreference = "Stop"; try { $p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]$env:A2A_WAKE_QPID) -ErrorAction Stop; if ($p) { "QUERYOK:OK`t" + $p.Name } else { "QUERYOK:NONE" } } catch { exit 2 }' 2>/dev/null)"; rc=$?
  [ "$rc" -eq 0 ] || return 1
  out="$(printf '%s' "$out" | tr -d '\r')"; out="${out#$'\xEF\xBB\xBF'}"
  case "$out" in QUERYOK:NONE) printf 'NONE\n';; QUERYOK:OK"$tab"*) printf '%s\n' "$(printf '%s\n' "${out#QUERYOK:}" | head -n 1)";; *) return 1;; esac
}
# Runs win-stop-worker.ps1 (mode and inputs in A2A_STOP_*; the caller sets them) and prints its output (BOM and CRs dropped); returns 1 on any failure (unknown).
_aw_ps_script() {
  local ps="${A2A_WAKE_POWERSHELL:-powershell}" script out rc
  command -v "$ps" >/dev/null 2>&1 || return 1
  script="$AW_HOOK_DIR/win-stop-worker.ps1"; [ -f "$script" ] || return 1
  command -v cygpath >/dev/null 2>&1 && script="$(cygpath -w "$script")"
  out="$("$ps" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$script" 2>/dev/null)"; rc=$?
  [ "$rc" -eq 0 ] || return 1
  out="$(printf '%s' "$out" | tr -d '\r')"; out="${out#$'\xEF\xBB\xBF'}"; printf '%s\n' "$out"
}
# $1 = native pid from worker-status.json. 0 = the worker is certainly gone (or that pid is not this project's worker); 1 = it may still run (FAIL CLOSED).
_aw_stop_win() {
  local pid="$1" st q img tok n=0 rexec rscript rproj rcreation want
  st="$PROJECT/.claude/agent/a2a/worker-status.json"
  case "$pid" in ''|*[!0-9]*|0|1) echo "a2a-wake: worker-status.json holds an unusable pid ('$pid') — NOT rolling back; fix or remove $st after checking the worker is stopped" >&2; return 1;; esac
  q="$(_aw_win_query "$pid")" || { echo "a2a-wake: cannot query pid $pid (no powershell, or the query failed) — cannot verify the worker has exited; NOT rolling back (stop it from its window, then retry)" >&2; return 1; }
  if [ "$q" = NONE ]; then rm -f "$st"; return 0; fi
  img="$(printf '%s' "$q" | cut -f2)"
  rexec="$(jq -r '.proc.exec // empty' "$st" 2>/dev/null)"; rscript="$(jq -r '.proc.script // empty' "$st" 2>/dev/null)"
  rproj="$(jq -r '.proc.project // empty' "$st" 2>/dev/null)"; rcreation="$(jq -r '.proc.creation // empty' "$st" 2>/dev/null)"
  # image first (another user's / SYSTEM process cannot be the worker): the RECORDED executable's name, else node.exe / node
  if [ -n "$rexec" ]; then want="$(basename "$(printf '%s' "$rexec" | tr '\\' '/')")"; [ "$(_aw_lc "$img")" = "$(_aw_lc "$want")" ] || { rm -f "$st"; return 0; }
  else want="node.exe"; case "$(_aw_lc "$img")" in node.exe|node) : ;; *) rm -f "$st"; return 0;; esac; fi
  if [ -z "$rexec" ] || [ -z "$rscript" ] || [ -z "$rproj" ]; then
    echo "a2a-wake: pid $pid is alive but $st carries no process identity (written by an older worker?) — cannot prove it is this project's worker; NOT rolling back (stop the worker window, then retry)" >&2; return 1
  fi
  [ "$(_aw_canon "$rproj")" = "$(_aw_canon "$PROJECT")" ] || { echo "a2a-wake: worker-status.json was recorded for project $rproj, this project is $PROJECT (another project, or a junction/short-name spelling) — NOT rolling back" >&2; return 1; }
  jq -e '.proc.args | type == "array"' "$st" >/dev/null 2>&1 || { echo "a2a-wake: $st records no worker arguments (written by an older worker?) — cannot prove pid $pid is this project's worker; NOT rolling back (stop the worker window, then retry)" >&2; return 1; }
  tok="$(A2A_STOP_PID="$pid" A2A_STOP_CREATION="$rcreation" A2A_STOP_IMAGE="$want" A2A_STOP_ARGS="$(jq -c '.proc.args' "$st")" _aw_ps_script)" || { echo "a2a-wake: the verify-and-stop script failed or answered nothing for pid $pid — it may still run; NOT rolling back (stop it from its window, then retry)" >&2; return 1; }
  tok="$(printf '%s\n' "$tok" | head -n 1)"
  case "$tok" in
    QUERYOK:GONE|QUERYOK:NOTOURS) rm -f "$st"; return 0 ;;   # no such process / another process that merely holds the pid now: nothing was touched
    QUERYOK:CREATION) echo "a2a-wake: pid $pid has this worker's image and arguments but NOT its recorded creation identity ($( [ -n "$rcreation" ] && echo "recorded $rcreation" || echo "none recorded")): a reused pid, or a worker that could not record it — NOT stopping automatically, NOT rolling back. If the worker is no longer running, remove $st and retry; otherwise stop it from its window" >&2; return 1 ;;
    QUERYOK:ARGS) echo "a2a-wake: pid $pid has this worker's creation identity but its command line does not carry the recorded arguments — a contradiction; NOT stopping automatically, NOT rolling back; stop it from its window, then retry" >&2; return 1 ;;
    QUERYOK:KILLED:*) : ;;
    *) echo "a2a-wake: unrecognised answer from the verify-and-stop script for pid $pid — NOT rolling back" >&2; return 1 ;;
  esac
  while [ "$n" -lt "${A2A_WAKE_STOP_WAIT_S:-30}" ]; do
    q="$(_aw_win_query "$pid")" && [ "$q" = NONE ] && { rm -f "$st"; return 0; }
    sleep 1; n=$((n + 1))
  done
  echo "a2a-wake: worker pid $pid is not confirmed gone after the stop — NOT rolling back (queued work stays with the worker); retry 'a2a-wake.sh disable' once it is gone" >&2
  return 1
}
# No status file at all (a worker that never published one, or that failed to): the stop is proven only if NO process could be this project's worker. Candidates are
# listed by win-stop-worker.ps1 (mode list): any process whose command line names a2a-worker (any case, any image, renamed node binaries included), and any node* process
# whose command line cannot be read (UNKNOWN). The project is read like the worker's own argv parser (`--project` + a SEPARATE argument; `--project=X` is not one).
# A candidate whose project is an absolute path that CANONICALLY names another project is not ours; a relative or missing project, or an unreadable command line,
# blocks. 0 = proven none; 1 = a candidate exists or the query failed (FAIL CLOSED).
_aw_win_no_worker() {
  local out line lpid lproj here cands tab; here="$(_aw_canon "$PROJECT")"; tab="$(printf '\t')"
  out="$(A2A_STOP_MODE=list _aw_ps_script)" || { echo "a2a-wake: no worker-status.json and the process query failed — cannot prove the worker is not running; NOT rolling back" >&2; return 1; }
  [ "$(printf '%s\n' "$out" | head -n 1)" = "QUERYOK:LIST" ] || { echo "a2a-wake: no worker-status.json and the process listing was not recognised — NOT rolling back" >&2; return 1; }
  cands="$(printf '%s\n' "$out" | tail -n +2 | while IFS= read -r line; do
    [ -n "$line" ] || continue
    lpid="${line%%"$tab"*}"; lproj=""; case "$line" in (*"$tab"*) lproj="${line#*"$tab"}";; esac   # "(" before each pattern: bash 3.2 (macOS) cannot parse a bare ")" of a case inside $( )
    case "$lproj" in ([A-Za-z]:[\\/]*|\\\\*|/*) [ "$(_aw_canon "$lproj")" = "$here" ] || continue;; esac
    printf '%s\n' "$lpid"
  done)"
  if [ -n "$cands" ]; then
    echo "a2a-wake: no worker-status.json, but pid $(printf '%s' "$cands" | head -n 1) may be this project's worker (it runs a2a-worker, or is a node process whose command line cannot be read) — NOT rolling back; stop it from its window, then retry" >&2
    return 1
  fi
  return 0
}
# PATH entries must be POSIX-spelled: a D:/x spelling (a caller started by a native process) would be split at its colon
_aw_msys && [ -f "$AW_HOOK_DIR/shim/jq" ] && PATH="$(cygpath -u "$AW_HOOK_DIR/shim" 2>/dev/null || printf %s "$AW_HOOK_DIR/shim"):$PATH"
true   # a missing shim is not an error
