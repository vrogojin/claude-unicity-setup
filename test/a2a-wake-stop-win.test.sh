#!/bin/bash
# a2a-wake-stop-win.test.sh — hermetic proof of the shell side of the Windows (Git Bash) branch of `a2a-wake.sh disable` / stop_worker, emulated on any host with
# A2A_WAKE_UNAME=MINGW64_NT and a fake powershell. The verify-and-terminate decision itself lives in claude_conf/hooks/win-stop-worker.ps1 (ONE script that holds a
# process handle from the first look to the kill); THAT text is exercised against real processes by test/windows-real-smoke.test.mjs on windows-latest. Here: the
# preconditions read from worker-status.json, the mapping of every script answer to an outcome, the fail-closed paths (a failed or odd answer is never "gone"),
# the no-status-file proof, and the absence of any bare `taskkill /PID` in the shell hook.
set -uo pipefail
FAIL=0
pass() { printf '  PASS %s\n' "$1"; }
fail() { printf '  FAIL %s\n' "$1"; FAIL=1; }
chk()  { if eval "$2"; then pass "$1"; else fail "$1 — [$2]"; fi; }
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/a2a-stopwin.XXXXXX")"; trap 'rm -rf "$TMP" $SD' EXIT
P="$TMP/project"; WS="$TMP/ws"; BIN="$TMP/bin"; mkdir -p "$P/.claude/agent/a2a" "$WS" "$BIN"
cp -r "$REPO/claude_conf/hooks" "$P/.claude/hooks"; cp -r "$REPO/claude_conf/templates" "$P/.claude/templates"
SELF="$(printf 'b%.0s' $(seq 1 64))"
printf '{"public_key":"02%s","npub":"npub1x"}' "$SELF" > "$P/.claude/agent/identity.json"
printf '{"agent_nametag":"me","group":{"relays":["ws://127.0.0.1:1"]}}' > "$P/.claude/agent/config.json"
export CLAUDE_PROJECT_DIR="$P" TEAM_SPHERE_HELPER="$REPO/lib/sphere-helper.mjs" AGENT_REGISTRY_FILE="$P/.claude/agent/agent-registry.json" XDG_CONFIG_HOME="$TMP/xdg" A2A_WAKE_UNAME=MINGW64_NT A2A_WAKE_STOP_WAIT_S=1
SD="$(. "$P/.claude/hooks/state-dir.sh" && printf '%s' "$STATE_DIR")"; mkdir -p "$SD"
PID=4242; C0=638000000000000000
PN="$(if command -v cygpath >/dev/null 2>&1; then cygpath -m "$P"; else printf %s "$P"; fi)"   # the native spelling a Windows worker records
# Fake powershell. Two kinds of call:
#   -Command ... (the status query): ps.mode alive (prints $TMP/q.txt) | gone | fail (exit 1) | garbled | bare (the unmarked word NONE) | errexit0 (a WMI error that still
#       exits 0: stderr only) | stubborn (alive for ever)
#   -File win-stop-worker.ps1 (verify-and-stop; list mode too): logs its A2A_STOP_* inputs to stop.calls, then prints $TMP/stop.out (exit $TMP/stop.rc); a KILLED answer
#       turns the process into "gone" unless ps.mode is stubborn
cat > "$BIN/powershell" <<SH
#!/bin/bash
case "\$*" in
  *-File*)
    printf '%s|%s|%s|%s|%s\n' "\$A2A_STOP_MODE" "\$A2A_STOP_PID" "\$A2A_STOP_CREATION" "\$A2A_STOP_IMAGE" "\$A2A_STOP_ARGS" >> "$TMP/stop.calls"
    [ "\$A2A_STOP_MODE" = list ] && { [ "\$(cat "$TMP/ps.mode")" = fail ] && exit 1; cat "$TMP/list.txt"; exit 0; }
    cat "$TMP/stop.out"; case "\$(cat "$TMP/stop.out")" in QUERYOK:KILLED*) [ "\$(cat "$TMP/ps.mode")" = stubborn ] || echo gone > "$TMP/ps.mode";; esac
    exit "\$(cat "$TMP/stop.rc")" ;;
esac
echo "\$A2A_WAKE_QPID" >> "$TMP/ps.calls"
case "\$(cat "$TMP/ps.mode")" in
  alive|stubborn) cat "$TMP/q.txt" ;;
  gone) printf 'QUERYOK:NONE\r\n' ;;
  bare) printf 'NONE\r\n' ;;
  errexit0) echo 'Get-CimInstance : Access denied' >&2 ;;
  garbled) printf 'something else entirely\n' ;;
  fail) echo "boom" >&2; exit 1 ;;
esac
SH
cat > "$BIN/taskkill" <<SH
#!/bin/bash
echo "\$*" >> "$TMP/taskkill.calls"
SH
chmod +x "$BIN/powershell" "$BIN/taskkill"
export PATH="$BIN:$PATH"
W="bash $P/.claude/hooks/a2a-wake.sh"
ST="$P/.claude/agent/a2a/worker-status.json"
cfg_on() { printf '{"version":1,"enabled":true,"harness":"claude","workspace":"%s","session":"a2a-main","peers":[],"bridge":{}}' "$WS" > "$P/.claude/agent/a2a-wake.json"; }
EXEC='C:\Program Files\nodejs\node.exe'; SCRIPT='C:\u\lib\a2a-worker.mjs'
status() { # <pid> [project] [creation] [args-json]  (identity as the worker writes it: exec, script, ARGS as typed, project, creation ticks)
  jq -nc --arg pid "$1" --arg ex "$EXEC" --arg sc "$SCRIPT" --arg pr "${2:-$PN}" --arg cr "${3:-$C0}" --argjson ar "${4:-[\"run\",\"--project\",\"$PN\"]}" '{pid: ($pid|tonumber? // $pid), proc: {exec: $ex, script: $sc, args: $ar, project: $pr, creation: $cr}}' > "$ST"
}
query() { printf 'QUERYOK:OK\t%s\n' "$1" > "$TMP/q.txt"; }   # image
stop_says() { printf '%s\n' "$1" > "$TMP/stop.out"; echo "${2:-0}" > "$TMP/stop.rc"; }
run() { # <ps.mode>  -> RC
  echo "$1" > "$TMP/ps.mode"; : > "$TMP/taskkill.calls"; : > "$TMP/ps.calls"; : > "$TMP/stop.calls"; cfg_on
  $W disable >"$TMP/out" 2>"$TMP/err"; RC=$?
}
enabled() { jq -r .enabled "$P/.claude/agent/a2a-wake.json"; }

echo "-- identity handed to the ONE verify-and-stop script; its KILLED answer + a proven gone = success --"
status "$PID"; query node.exe; stop_says "QUERYOK:KILLED:2"; run alive
chk "disable succeeds"                                         '[ "$RC" -eq 0 ] && [ "$(enabled)" = false ]'
chk "the script got exactly the recorded pid, creation ticks, image and arguments (and no list mode)" '[ "$(cat "$TMP/stop.calls")" = "|$PID|$C0|node.exe|[\"run\",\"--project\",\"$PN\"]" ]'
chk "no bare taskkill by pid is ever issued from the shell (the kill happens inside the script, through the held handle)" '[ ! -s "$TMP/taskkill.calls" ] && ! grep -v "^ *#" "$P/.claude/hooks/a2a-wake-win.sh" | grep -qi "taskkill"'
chk "the stale worker-status.json is cleared after the verified stop" '[ ! -e "$ST" ]'
EXEC='C:\tools\node22.exe'; status "$PID"; query node22.exe; stop_says "QUERYOK:KILLED:0"; run alive
chk "a worker run by a differently named node binary: the RECORDED image is what the script verifies" '[ "$RC" -eq 0 ] && grep -q "|node22.exe|" "$TMP/stop.calls"'
EXEC='C:\Program Files\nodejs\node.exe'
status "$PID" "$PN" "$C0" '["run"]'; query node.exe; stop_says "QUERYOK:KILLED:0"; run alive
chk "a cwd-launched worker records no --project: arguments [run] reach the script as such" '[ "$RC" -eq 0 ] && grep -q "|\[\"run\"\]$" "$TMP/stop.calls"'

echo "-- every answer of the script maps to an outcome; anything unrecognised is UNKNOWN (fail closed) --"
status "$PID"; query node.exe
stop_says "QUERYOK:GONE"; run alive;     chk "GONE -> success, status cleared"                         '[ "$RC" -eq 0 ] && [ ! -e "$ST" ]'
status "$PID"; stop_says "QUERYOK:NOTOURS"; run alive; chk "NOTOURS (a pid that merely reuses the number) -> success, nothing was touched, status cleared" '[ "$RC" -eq 0 ] && [ ! -e "$ST" ]'
status "$PID"; stop_says "QUERYOK:CREATION"; run alive
chk "CREATION (same image+arguments, other/unrecorded creation identity) -> exit 3, status kept, enabled:true, plain message" '[ "$RC" -eq 3 ] && [ -e "$ST" ] && [ "$(enabled)" = true ] && grep -q "NOT its recorded creation identity" "$TMP/err" && grep -q "remove $ST" "$TMP/err"'
stop_says "QUERYOK:ARGS"; run alive
chk "ARGS (same creation identity, other arguments: a contradiction) -> exit 3, status kept, enabled:true" '[ "$RC" -eq 3 ] && [ -e "$ST" ] && [ "$(enabled)" = true ] && grep -q "contradiction" "$TMP/err"'
for bad in "something else" "" "QUERYOK:KILLE" "KILLED:1" "QUERYOK:GONE extra"; do
  stop_says "$bad"; run alive; chk "unrecognised answer '$bad' -> exit 3, status kept"  '[ "$RC" -eq 3 ] && [ -e "$ST" ] && [ "$(enabled)" = true ]'
done
stop_says "QUERYOK:KILLED:1" 1; run alive
chk "the script FAILING (exit 1) is UNKNOWN even if it printed KILLED -> exit 3" '[ "$RC" -eq 3 ] && [ -e "$ST" ]'
stop_says "QUERYOK:KILLED:1"; run stubborn
chk "KILLED but the process is still listed afterwards -> exit 3 (success only on a proven gone)" '[ "$RC" -eq 3 ] && grep -q "not confirmed gone" "$TMP/err" && [ -e "$ST" ]'
mv "$P/.claude/hooks/win-stop-worker.ps1" "$P/.claude/hooks/win-stop-worker.ps1.off"; stop_says "QUERYOK:KILLED:1"; run alive
chk "a missing win-stop-worker.ps1 (half-deployed hooks) -> exit 3, nothing killed" '[ "$RC" -eq 3 ] && [ ! -s "$TMP/stop.calls" ]'
mv "$P/.claude/hooks/win-stop-worker.ps1.off" "$P/.claude/hooks/win-stop-worker.ps1"

echo "-- fail closed before the script: the status query cannot say the pid is gone --"
status "$PID"; query node.exe; stop_says "QUERYOK:KILLED:1"
run fail;    chk "query failing -> exit 3, the script is never run, status kept"  '[ "$RC" -eq 3 ] && [ ! -s "$TMP/stop.calls" ] && [ -e "$ST" ] && [ "$(enabled)" = true ]'
run garbled; chk "unrecognised query output -> exit 3"         '[ "$RC" -eq 3 ] && [ ! -s "$TMP/stop.calls" ]'
run errexit0; chk "a WMI/CIM error that EXITS 0 with no output is unknown, never gone -> exit 3, status kept" '[ "$RC" -eq 3 ] && [ ! -s "$TMP/stop.calls" ] && [ -e "$ST" ]'
run bare;    chk "the bare word NONE without the QUERYOK marker is not proof of absence -> exit 3" '[ "$RC" -eq 3 ] && [ ! -s "$TMP/stop.calls" ] && [ -e "$ST" ]'
chk "the PowerShell texts run with ErrorAction Stop and a catch that exits non-zero" 'grep -q "ErrorActionPreference = \"Stop\"" "$P/.claude/hooks/a2a-wake-win.sh" && grep -q "catch { exit 2 }" "$P/.claude/hooks/a2a-wake-win.sh" && grep -q "ErrorActionPreference = .Stop." "$P/.claude/hooks/win-stop-worker.ps1" && grep -q "catch { exit 2 }" "$P/.claude/hooks/win-stop-worker.ps1"'
A2A_WAKE_POWERSHELL=no-such-powershell-xyz run alive
chk "no PowerShell -> exit 3 with a clear message"             '[ "$RC" -eq 3 ] && grep -q "cannot query" "$TMP/err"'
echo "-- hostile or unusable pids never reach PowerShell --"
for bad in '4242; calc' '0' '1' '-5' 'abc' ''; do
  jq -nc --arg p "$bad" '{pid: $p}' > "$ST"; run alive
  chk "pid '$bad' -> exit 3, no query, no script"              '{ [ "$RC" -eq 3 ] || [ -z "$bad" ]; } && [ ! -s "$TMP/ps.calls" ] && [ ! -s "$TMP/stop.calls" ]'
done

echo "-- preconditions: not this project's / not the recorded image / no identity --"
status "$PID"; query svchost.exe; stop_says "QUERYOK:KILLED:1"; run alive
chk "another image (a service) does not block disable; the script is never run, status cleared" '[ "$RC" -eq 0 ] && [ ! -s "$TMP/stop.calls" ] && [ ! -e "$ST" ]'
EXEC='C:\tools\node22.exe'; status "$PID"; query node.exe; run alive
chk "node.exe is NOT it when node22.exe was recorded"          '[ "$RC" -eq 0 ] && [ ! -s "$TMP/stop.calls" ]'
EXEC='C:\Program Files\nodejs\node.exe'
status "$PID" "$TMP/some-other-project"; query node.exe; run alive
chk "a status file recorded for another project -> exit 3, script never run, message names both projects" '[ "$RC" -eq 3 ] && [ ! -s "$TMP/stop.calls" ] && grep -q "was recorded for project" "$TMP/err"'
status "$PID" "$PN/." ; query node.exe; stop_says "QUERYOK:KILLED:1"; run alive
chk "a project recorded with a trailing '/.' is canonically the same project"  '[ "$RC" -eq 0 ] && [ -s "$TMP/stop.calls" ]'
jq -nc --argjson p "$PID" '{pid: $p}' > "$ST"; query node.exe; run alive
chk "a status file with no process identity + a live node.exe -> exit 3 (never guessed)" '[ "$RC" -eq 3 ] && [ ! -s "$TMP/stop.calls" ] && grep -q "no process identity" "$TMP/err"'
jq -nc --argjson p "$PID" '{pid: $p}' > "$ST"; query explorer.exe; run alive
chk "... but a live non-node image is simply not the worker (exit 0)" '[ "$RC" -eq 0 ] && [ ! -s "$TMP/stop.calls" ]'
status "$PID"; jq 'del(.proc.args)' "$ST" > "$ST.n"; mv "$ST.n" "$ST"; query node.exe; run alive
chk "an identity but no recorded arguments -> exit 3, script never run" '[ "$RC" -eq 3 ] && [ ! -s "$TMP/stop.calls" ] && grep -q "records no worker arguments" "$TMP/err"'
status "$PID"; run gone
chk "already gone (structured answer QUERYOK:NONE, no English text) -> success, status cleared, script never run" '[ "$RC" -eq 0 ] && [ ! -s "$TMP/stop.calls" ] && [ ! -e "$ST" ]'

echo "-- no usable status file: never an automatic success --"
nostatus() { rm -f "$ST"; printf 'QUERYOK:LIST\n' > "$TMP/list.txt"; }
nostatus; run gone
chk "no status file and proof that no worker runs (empty list) -> disable succeeds, list mode requested" '[ "$RC" -eq 0 ] && grep -q "^list|" "$TMP/stop.calls" && [ "$(enabled)" = false ]'
lst() { printf 'QUERYOK:LIST\n%s\n' "$1" > "$TMP/list.txt"; rm -f "$ST"; }
lst "$(printf '4300\t%s' "$PN")"; run gone
chk "no status file but a worker runs for THIS project -> exit 3, enabled:true restored" '[ "$RC" -eq 3 ] && [ "$(enabled)" = true ] && grep -q "pid 4300" "$TMP/err"'
lst "$(printf '4303\t%s/.' "$PN")"; run gone
chk "... also when its --project is spelled <project>/. (canonical comparison)" '[ "$RC" -eq 3 ] && grep -q "pid 4303" "$TMP/err"'
lst "$(printf '4301\t')"; run gone
chk "a worker with no (or an unreadable) --project cannot be excluded -> exit 3"  '[ "$RC" -eq 3 ] && grep -q "pid 4301" "$TMP/err"'
lst "$(printf '4306\t.')"; run gone
chk "a RELATIVE --project cannot be excluded -> exit 3"           '[ "$RC" -eq 3 ]'
lst "$(printf '4302\tC:\\elsewhere\\proj')"; run gone
chk "a worker of ANOTHER absolute project does not block disable" '[ "$RC" -eq 0 ]'
nostatus; run fail
chk "no status file and the script FAILS -> exit 3"                '[ "$RC" -eq 3 ] && [ "$(enabled)" = true ]'
printf 'garbage\n' > "$TMP/list.txt"; rm -f "$ST"; run gone
chk "no status file and an unrecognised listing -> exit 3"         '[ "$RC" -eq 3 ]'
A2A_WAKE_POWERSHELL=no-such-powershell-xyz run gone
chk "no status file and no PowerShell -> exit 3"                    '[ "$RC" -eq 3 ]'
printf '{"pid": 42' > "$ST"; run gone
chk "a MALFORMED status file is never 'stopped' -> exit 3, enabled:true" '[ "$RC" -eq 3 ] && [ -e "$ST" ] && [ ! -s "$TMP/stop.calls" ]'
printf '{"pid": null}' > "$ST"; run gone
chk "a status file with no pid -> exit 3"                          '[ "$RC" -eq 3 ]'

echo "-- the scripts' text: the handle comes first, the kill goes through it, parsing follows Windows rules --"
PS1="$P/.claude/hooks/win-stop-worker.ps1"
chk "the process object is obtained and its handle opened BEFORE anything is read"  '[ "$(grep -n "Get-Process -Id \$id" "$PS1" | head -1 | cut -d: -f1)" -lt "$(grep -n "Get-CimInstance Win32_Process -ErrorAction Stop)" "$PS1" | sed -n 2p | cut -d: -f1)" ] && grep -q "\[void\]\$proc.Handle" "$PS1"'
chk "termination is Process.Kill() on held objects, descendants verified by pid + creation time" 'grep -q "\$proc.Kill()" "$PS1" && grep -q "\$kp.Kill()" "$PS1" && grep -q "StartTime.ToUniversalTime().Ticks" "$PS1"'
chk "the script has no taskkill and no bare-pid termination"        '! grep -v "^ *#" "$PS1" | grep -qi "taskkill\|Stop-Process"'
chk "command lines are split with Windows rules (backslashes double only before a quote)" 'grep -q "ParseWinArgs" "$PS1" && grep -q "Floor(\$k / 2)" "$PS1"'
chk "a descendant must be created AFTER ITS PARENT (not merely after the worker): a dead launcher's orphan keeps a pid Windows may hand to an unrelated process" 'grep -q "ge (\[int64\]\$seen\[\[int\]\$p.ParentProcessId\] - 10000)" "$PS1" && ! grep -q "ge (\[int64\]\$ticks - 10000)" "$PS1"'
chk "no [IO.Path] call on arbitrary arguments (.NET Framework throws on < > | and quotes)" '! grep -v "^ *#" "$PS1" | grep -q "GetFileName"'
chk "the PowerShell texts force UTF-8 output (non-ASCII project paths)" 'grep -q "OutputEncoding = \[System.Text.Encoding\]::UTF8" "$PS1" && grep -q "OutputEncoding = \[System.Text.Encoding\]::UTF8" "$P/.claude/hooks/a2a-wake-win.sh"'
chk "the no-worker listing matches a2a-worker case-insensitively and reads --project like the worker (separate argument only)" 'grep -q "IndexOf(.a2a-worker., \[StringComparison\]::OrdinalIgnoreCase)" "$PS1" && grep -q "StartsWith(.--.)" "$PS1" && ! grep -v "^ *#" "$PS1" | grep -q -- "--project="'
chk "no English tasklist sentence is parsed anywhere in the hooks" '! grep -v "^ *#" "$P/.claude/hooks/a2a-wake-win.sh" "$PS1" | grep -qi "no tasks\|tasklist"'

echo "-- the jq shim is in front of PATH under MSYS --"
chk "sourcing a2a-wake-win.sh under MSYS puts hooks/shim first on PATH" '[ "$(AW_HOOK_DIR="$P/.claude/hooks" A2A_WAKE_UNAME=MINGW64_NT bash -c ". \"\$AW_HOOK_DIR/a2a-wake-win.sh\"; printf %s \"\$PATH\"" | cut -d: -f1)" = "$P/.claude/hooks/shim" ] && [ -x "$P/.claude/hooks/shim/jq" ]'
chk "... and leaves PATH alone elsewhere"  '[ "$(AW_HOOK_DIR="$P/.claude/hooks" A2A_WAKE_UNAME=Linux bash -c ". \"\$AW_HOOK_DIR/a2a-wake-win.sh\"; printf %s \"\$PATH\"")" = "$PATH" ]'

echo; if [ "$FAIL" -eq 0 ]; then echo "ALL PASSED"; else echo "FAILURES PRESENT"; fi
exit "$FAIL"
