#!/bin/bash
# a2a-wake-ops.test.sh — hermetic proof of the operator workflow: one-step opt-in for an already-paired
# agent (no re-pairing), rollback to manual WITHOUT deleting queued work, and service-unit rendering.
set -uo pipefail
FAIL=0
pass() { printf '  \033[32mPASS\033[0m %s\n' "$1"; }
fail() { printf '  \033[31mFAIL\033[0m %s\n' "$1"; FAIL=1; }
chk()  { if eval "$2"; then pass "$1"; else fail "$1 — [$2]"; fi; }
REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/a2a-ops.XXXXXX")"; trap 'rm -rf "$TMP" $SD' EXIT
P="$TMP/project"; WS="$TMP/ws"; BIN="$TMP/bin"; mkdir -p "$P/.claude/agent" "$WS" "$BIN" "$TMP/xdg"
cp -r "$REPO/claude_conf/hooks" "$P/.claude/hooks"; cp -r "$REPO/claude_conf/templates" "$P/.claude/templates"
SELF="$(printf 'b%.0s' $(seq 1 64))"; PEER="$(printf 'a%.0s' $(seq 1 64))"
printf '{"public_key":"02%s","npub":"npub1x"}' "$SELF" > "$P/.claude/agent/identity.json"
printf '{"agent_nametag":"me","group":{"relays":["ws://127.0.0.1:1"]}}' > "$P/.claude/agent/config.json"
printf '#!/bin/sh\necho fake\n' > "$BIN/claude"; chmod +x "$BIN/claude"
export PATH="$BIN:$PATH" CLAUDE_PROJECT_DIR="$P" TEAM_SPHERE_HELPER="$REPO/lib/sphere-helper.mjs" AGENT_REGISTRY_FILE="$P/.claude/agent/agent-registry.json" XDG_CONFIG_HOME="$TMP/xdg"
SD="$(. "$P/.claude/hooks/state-dir.sh" && printf '%s' "$STATE_DIR")"; mkdir -p "$SD"
W="bash $P/.claude/hooks/a2a-wake.sh"
bash "$P/.claude/hooks/agent-registry.sh" upsert-pending --pubkey "$PEER" --name peer --intro hi >/dev/null 2>&1
bash "$P/.claude/hooks/agent-registry.sh" authorize "$PEER" chat >/dev/null 2>&1
ID_SUM="$(cksum "$P/.claude/agent/identity.json")"; REG_SUM="$(cksum "$AGENT_REGISTRY_FILE")"

echo "── enable: one step, no re-pairing ──"
chk "relative workspace is refused"            '! $W enable --harness claude --workspace rel/dir --no-services >/dev/null 2>&1'
chk "missing workspace dir is refused"         '! $W enable --harness claude --workspace "$TMP/nope" --no-services >/dev/null 2>&1'
chk "unknown harness is refused"               '! $W enable --harness gpt --workspace "$WS" --no-services >/dev/null 2>&1'
chk "missing harness binary is refused"        '! $W enable --harness codex --workspace "$WS" --no-services >/dev/null 2>&1 || command -v codex >/dev/null'
OUT="$($W enable --harness claude --workspace "$WS" --session ops-test --no-services 2>&1)"
chk "enable writes a2a-wake.json (0600) with enabled:true"  '[ "$(jq -r .enabled "$P/.claude/agent/a2a-wake.json")" = true ] && [ "$(jq -r .harness "$P/.claude/agent/a2a-wake.json")" = claude ] && [ "$(stat -c %a "$P/.claude/agent/a2a-wake.json" 2>/dev/null || stat -f %Lp "$P/.claude/agent/a2a-wake.json")" = 600 ]'
chk "existing identity + registry/grants are untouched (no re-pairing)" '[ "$ID_SUM" = "$(cksum "$P/.claude/agent/identity.json")" ] && [ "$REG_SUM" = "$(cksum "$AGENT_REGISTRY_FILE")" ]'
chk "enable ends with the doctor report (shows ENABLED + degraded reasons with fixes)" 'echo "$OUT" | grep -q "ENABLED" && echo "$OUT" | grep -q "→"'
chk "re-running enable is idempotent (config merge, same result)" '$W enable --harness claude --workspace "$WS" --session ops-test --no-services >/dev/null 2>&1; [ "$(jq -r .session "$P/.claude/agent/a2a-wake.json")" = ops-test ]'
chk "enable with --peers keeps only valid 64-hex allowlist entries" '$W enable --harness claude --workspace "$WS" --peers "$PEER,junk" --no-services >/dev/null 2>&1; [ "$(jq -c .peers "$P/.claude/agent/a2a-wake.json")" = "[\"$PEER\"]" ]'

echo "── disable = rollback to manual, nothing deleted ──"
cat > "$TMP/seed.mjs" <<JS
import { Inbox } from '$REPO/lib/a2a-inbox.mjs';
const ib = new Inbox('$P/.claude/agent/a2a'); const h = (n) => n.toString(16).padStart(64, '0');
for (const [n, st] of [[1, 'queued'], [2, 'queued'], [3, 'replied'], [4, 'ambiguous']]) {
  ib.put({ id: h(n), type: 'dm', from: '$PEER', to: '$SELF', body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'e' + n, text: 'hello ' + n }) });
  ib.stage(h(n), 'classified'); ib.stage(h(n), 'queued', { verdict: { wake: true, kind: 'a2a.message', skill: '', noReply: false } });
  if (st === 'replied') { ib.stage(h(n), 'finished'); ib.stage(h(n), 'replied'); } if (st === 'ambiguous') ib.stage(h(n), 'ambiguous', { reason: 'x' });
}
JS
node "$TMP/seed.mjs"
BEFORE="$(ls "$P/.claude/agent/a2a/inbox" | wc -l | tr -d ' ')"
$W disable >/dev/null 2>&1
st() { node "$REPO/lib/a2a-inbox.mjs" state "$(printf '%064x' "$1")" --project "$P"; }
chk "config now enabled:false"                                '[ "$(jq -r .enabled "$P/.claude/agent/a2a-wake.json")" = false ]'
chk "queued items became legacy work items for /process-agent-requests" '[ -f "$SD/agent-workitems/$(printf "%064x" 1).json" ] && [ -f "$SD/agent-workitems/$(printf "%064x" 2).json" ] && [ "$(jq -r .status "$SD/agent-workitems/$(printf "%064x" 1).json")" = queued ] && [ "$(jq -r .body "$SD/agent-workitems/$(printf "%064x" 1).json")" = "hello 1" ]'
chk "work item carries the CURRENT registry grant (not a stale snapshot)" '[ "$(jq -r ".capabilities[0]" "$SD/agent-workitems/$(printf "%064x" 1).json")" = chat ]'
chk "rolled-back ledger records are marked review (visible), not dropped" '[ "$(st 1)" = review ] && [ "$(st 2)" = review ]'
chk "replied / ambiguous items were NOT touched"             '[ "$(st 3)" = replied ] && [ "$(st 4)" = ambiguous ]'
chk "nothing was deleted from the durable spool"             '[ "$(ls "$P/.claude/agent/a2a/inbox" | wc -l | tr -d " ")" = "$BEFORE" ]'
chk "disable is idempotent"                                  '$W disable >/dev/null 2>&1 && [ "$(st 1)" = review ]'
chk "a disabled worker exits 3 (so a supervisor does not restart-loop it)" '(cd "$P" && node "$REPO/lib/a2a-worker.mjs" run --project "$P" >/dev/null 2>&1; [ $? -eq 3 ])'

echo "── disable on Git Bash / MSYS: a native Windows worker pid that kill -0 cannot see is never assumed stopped ──"
cat > "$TMP/seed5.mjs" <<JS
import { Inbox } from '$REPO/lib/a2a-inbox.mjs';
const ib = new Inbox('$P/.claude/agent/a2a'); const id = (5).toString(16).padStart(64, '0');
ib.put({ id, type: 'dm', from: '$PEER', to: '$SELF', body: JSON.stringify({ a2a: 1, kind: 'a2a.message', id: 'e5', text: 'hello 5' }) });
ib.stage(id, 'classified'); ib.stage(id, 'queued', { verdict: { wake: true, kind: 'a2a.message', skill: '', noReply: false } });
JS
node "$TMP/seed5.mjs"
WPID=4190001; while kill -0 "$WPID" 2>/dev/null; do WPID=$((WPID + 1)); done   # a pid this shell cannot see (stands in for a native node.exe pid)
printf '{"pid":%s}' "$WPID" > "$P/.claude/agent/a2a/worker-status.json"
TB1="$TMP/tb-alive"; TB2="$TMP/tb-gone"; TB3="$TMP/tb-fail"; TB4="$TMP/tb-garbled"; mkdir -p "$TB1" "$TB2" "$TB3" "$TB4"
# CSV form, as `tasklist /FI "PID eq N" /FO CSV /NH` prints it; the args are logged to prove the switches arrive unconverted
printf '#!/bin/sh\necho "$*" >> "%s"\nprintf "\\"node.exe\\",\\"%s\\",\\"Console\\",\\"1\\",\\"50,000 K\\"\\r\\n"\n' "$TMP/tl-args" "$WPID" > "$TB1/tasklist"
printf '#!/bin/sh\necho "INFO: No tasks are running which match the specified criteria."\n' > "$TB2/tasklist"
printf '#!/bin/sh\necho "ERROR: The RPC server is unavailable." >&2\nexit 1\n' > "$TB3/tasklist"
printf '#!/bin/sh\necho "Zugriff verweigert / something unexpected"\n' > "$TB4/tasklist"
chmod +x "$TB1/tasklist" "$TB2/tasklist" "$TB3/tasklist" "$TB4/tasklist"
en() { jq '.enabled=true' "$P/.claude/agent/a2a-wake.json" > "$TMP/c.json" && mv "$TMP/c.json" "$P/.claude/agent/a2a-wake.json"; }
en
chk "MSYS, tasklist shows the pid alive: disable refuses (nonzero), record stays queued, config stays enabled" '! A2A_WAKE_UNAME=MINGW64_NT-10.0 PATH="$TB1:$PATH" $W disable >/dev/null 2>&1 && [ "$(st 5)" = queued ] && [ "$(jq -r .enabled "$P/.claude/agent/a2a-wake.json")" = true ]'
chk "tasklist received plain /FI /FO CSV /NH switches (no MSYS path conversion)" 'grep -q "^/FI PID eq $WPID /FO CSV /NH$" "$TMP/tl-args"'
chk "MSYS without tasklist: cannot verify, refuses"              '! A2A_WAKE_UNAME=MINGW64_NT-10.0 $W disable >/dev/null 2>&1 && [ "$(st 5)" = queued ]'
chk "MSYS, tasklist itself FAILS: cannot verify, refuses (never read as gone)" '! A2A_WAKE_UNAME=MINGW64_NT-10.0 PATH="$TB3:$PATH" $W disable >/dev/null 2>&1 && [ "$(st 5)" = queued ]'
chk "MSYS, garbled tasklist output: cannot verify, refuses"     '! A2A_WAKE_UNAME=MINGW64_NT-10.0 PATH="$TB4:$PATH" $W disable >/dev/null 2>&1 && [ "$(st 5)" = queued ]'
chk "a confirmation for ANOTHER pid does not unlock it"          '! A2A_WAKE_UNAME=MINGW64_NT-10.0 A2A_WAKE_CONFIRM_STOPPED_PID=1 PATH="$TB4:$PATH" $W disable >/dev/null 2>&1 && [ "$(st 5)" = queued ]'
chk "MSYS, tasklist says the pid is gone: disable proceeds"      'A2A_WAKE_UNAME=MINGW64_NT-10.0 PATH="$TB2:$PATH" $W disable >/dev/null 2>&1 && [ "$(st 5)" = review ]'
en
chk "an operator confirmation for exactly that pid unlocks an unverifiable tasklist" 'A2A_WAKE_UNAME=MINGW64_NT-10.0 A2A_WAKE_CONFIRM_STOPPED_PID="$WPID" PATH="$TB4:$PATH" $W disable >/dev/null 2>&1 && [ "$(jq -r .enabled "$P/.claude/agent/a2a-wake.json")" = false ]'
rm -f "$P/.claude/agent/a2a/worker-status.json"
BEFORE="$(ls "$P/.claude/agent/a2a/inbox" | wc -l | tr -d ' ')"   # one more record now

echo "── service units ──"
cat > "$BIN/systemctl" <<'SH'
#!/bin/sh
echo "$*" >> "$SYSTEMCTL_LOG"
case "$*" in *show-environment*) exit 0;; *is-enabled*) exit 0;; esac
exit 0
SH
printf '#!/bin/sh\nexit 0\n' > "$BIN/loginctl"; chmod +x "$BIN/systemctl" "$BIN/loginctl"; export SYSTEMCTL_LOG="$TMP/systemctl.log"
$W install-units >/dev/null 2>&1
UD="$TMP/xdg/systemd/user"; D="$(ls "$UD"/unicity-a2a-daemon-*.service 2>/dev/null | head -1)"; WK="$(ls "$UD"/unicity-a2a-worker-*.service 2>/dev/null | head -1)"
chk "daemon + worker units rendered with absolute paths and no leftover placeholders" '[ -f "$D" ] && [ -f "$WK" ] && ! grep -q "@[A-Z]*@" "$D" "$WK"'
chk "daemon unit runs the live subscription for THIS project"  'grep -q "sphere-daemon.mjs start --project $P --live" "$D"'
chk "worker unit runs the worker and is ordered after the daemon, restarts on failure" 'grep -q "a2a-worker.mjs run --project $P" "$WK" && grep -q "^After=unicity-a2a-daemon" "$WK" && grep -q "^Restart=always" "$WK"'
chk "disabled-worker exit code 3 is excluded from restart"      'grep -q "RestartPreventExitStatus=3" "$WK"'
chk "units enabled+started (startup after host restart) and linger requested" 'grep -q "enable --now" "$SYSTEMCTL_LOG"'
chk "service-managed marker written"                            '[ -f "$P/.claude/agent/a2a/managed-by-service" ]'
chk "interactive session end does NOT stop a service-managed daemon" 'out="$(bash "$P/.claude/hooks/daemon-session.sh" stop </dev/null 2>&1)"; echo "$out" | grep -q "service-managed"'
$W uninstall-units >/dev/null 2>&1
chk "uninstall removes units + marker, queue untouched"         '[ ! -f "$D" ] && [ ! -f "$WK" ] && [ ! -f "$P/.claude/agent/a2a/managed-by-service" ] && [ "$(ls "$P/.claude/agent/a2a/inbox" | wc -l | tr -d " ")" = "$BEFORE" ]'

echo; echo "── supervise (portable fallback): stop must not orphan the children ──"
SUPBIN="$TMP/supbin"; mkdir -p "$SUPBIN"; printf '#!/bin/sh\nexec sleep 300\n' > "$SUPBIN/node"; chmod +x "$SUPBIN/node"   # stands in for the daemon and the worker
rm -f "$P/.claude/agent/a2a/managed-by-service"
( PATH="$SUPBIN:$PATH" TMPDIR="$TMP" exec bash "$P/.claude/hooks/a2a-wake.sh" supervise </dev/null >/dev/null 2>&1 ) &
SUP=$!; sleep 3
chk "supervise started two children and wrote the service marker" '[ -f "$P/.claude/agent/a2a/managed-by-service" ] && [ "$(ls "$TMP"/a2a-sup.*/ 2>/dev/null | grep -c pid)" -ge 2 ]'
CH="$(cat "$TMP"/a2a-sup.*/*.pid 2>/dev/null | tr '\n' ' ')"
kill -TERM "$SUP" 2>/dev/null; sleep 2
chk "after stop NO child process is left running" '[ -n "$CH" ] && alive=0 && for c in $CH; do kill -0 "$c" 2>/dev/null && alive=1; done; [ "$alive" = 0 ]'
chk "after stop the service marker is removed (interactive sessions manage the daemon again)" '[ ! -f "$P/.claude/agent/a2a/managed-by-service" ]'
: > "$P/.claude/agent/a2a/managed-by-service"          # a marker owned by someone else (systemd units / the bridge)
( PATH="$SUPBIN:$PATH" TMPDIR="$TMP" exec bash "$P/.claude/hooks/a2a-wake.sh" supervise </dev/null >/dev/null 2>&1 ) &
SUP2=$!; sleep 3; kill -TERM "$SUP2" 2>/dev/null; sleep 2
chk "stopping supervise does NOT remove a marker it did not create" '[ -f "$P/.claude/agent/a2a/managed-by-service" ]'
rm -f "$P/.claude/agent/a2a/managed-by-service"

echo "── allow-peer: add one authorized peer to the wake list ──"
OTHER="$(printf 'c%.0s' $(seq 1 64))"; NOCHAT="$(printf 'd%.0s' $(seq 1 64))"
bash "$P/.claude/hooks/agent-registry.sh" upsert-pending --pubkey "$OTHER" --name other --intro hi >/dev/null 2>&1
bash "$P/.claude/hooks/agent-registry.sh" authorize "$OTHER" chat >/dev/null 2>&1
bash "$P/.claude/hooks/agent-registry.sh" upsert-pending --pubkey "$NOCHAT" --name nochat --intro hi >/dev/null 2>&1
bash "$P/.claude/hooks/agent-registry.sh" authorize "$NOCHAT" consult >/dev/null 2>&1
printf '{"version":1,"enabled":true,"harness":"session","workspace":"%s","session":"a2a-main","peers":["%s"],"thread":{"enabled":true},"bridge":{}}' "$WS" "$PEER" > "$P/.claude/agent/a2a-wake.json"
chk "allow-peer by registry name adds the key, keeps the old one and every other field" '$W allow-peer other --no-restart >/dev/null 2>&1 && [ "$(jq -c ".peers|sort" "$P/.claude/agent/a2a-wake.json")" = "$(printf "[\"%s\",\"%s\"]" "$PEER" "$OTHER")" ] && [ "$(jq -r .harness "$P/.claude/agent/a2a-wake.json")" = session ] && [ "$(jq -r .thread.enabled "$P/.claude/agent/a2a-wake.json")" = true ]'
chk "allow-peer keeps a backup of the previous file"        '[ "$(jq -c .peers "$P/.claude/agent/a2a-wake.json.bak-allow-peer")" = "[\"$PEER\"]" ]'
chk "allow-peer is idempotent"                              '$W allow-peer "$OTHER" --no-restart >/dev/null 2>&1 && [ "$(jq ".peers|length" "$P/.claude/agent/a2a-wake.json")" = 2 ]'
chk "allow-peer without --no-restart reports the worker step (no worker running is not an error)" '$W allow-peer "$OTHER" 2>&1 | grep -qiE "worker (stopped|restarted)|NOT restarted|no worker is running|not supervised"'
chk "allow-peer rejects a 63-char key"                      '! $W allow-peer "${OTHER:1}" --no-restart >/dev/null 2>&1'
chk "allow-peer rejects an uppercase 8-char hex prefix"       '! $W allow-peer ABCDEF12 --no-restart >/dev/null 2>&1'
chk "allow-peer rejects an unknown name"                    '! $W allow-peer nobody-here --no-restart >/dev/null 2>&1'
WARN_OUT="$($W allow-peer nochat --no-restart 2>&1)"
chk "allow-peer warns when the peer lacks chat"             'printf "%s" "$WARN_OUT" | grep -q "capability"'
printf '{"version":1,"enabled":true,"harness":"session","workspace":"%s","session":"a2a-main","peers":[],"bridge":{}}' "$WS" > "$P/.claude/agent/a2a-wake.json"
chk "allow-peer never turns an open (empty) list into a restriction" '$W allow-peer "$OTHER" --no-restart >/dev/null 2>&1 && [ "$(jq ".peers|length" "$P/.claude/agent/a2a-wake.json")" = 0 ]'

echo "── codex-desktop: an inherited CLAUDE_PROJECT_DIR never redirects enable/disable to another project ──"
OTHERP="$TMP/other-project"; mkdir -p "$OTHERP/.claude/agent"; printf '{"version":1,"enabled":true,"harness":"claude","workspace":"%s"}' "$WS" > "$OTHERP/.claude/agent/a2a-wake.json"
printf '{"version":1,"enabled":true,"harness":"codex-desktop","session":"a2a-main","codexDesktop":{}}' > "$P/.claude/agent/a2a-wake.json"
OSUM="$(cksum "$OTHERP/.claude/agent/a2a-wake.json")"
chk "disable via P's hooks with CLAUDE_PROJECT_DIR=<other> is refused; neither config changes" '! CLAUDE_PROJECT_DIR="$OTHERP" bash "$P/.claude/hooks/a2a-wake.sh" disable >/dev/null 2>&1 && [ "$OSUM" = "$(cksum "$OTHERP/.claude/agent/a2a-wake.json")" ] && [ "$(jq -r .enabled "$P/.claude/agent/a2a-wake.json")" = true ]'
chk "enable --harness codex-desktop via P's hooks with CLAUDE_PROJECT_DIR=<other> is refused before anything is written" '! CLAUDE_PROJECT_DIR="$OTHERP" bash "$P/.claude/hooks/a2a-wake.sh" enable --harness codex-desktop --thread-id 019b0000-0000-7000-8000-000000000001 --codex-bin /bin/true --state-dir "$TMP/ds" --no-services >/dev/null 2>&1 && [ "$OSUM" = "$(cksum "$OTHERP/.claude/agent/a2a-wake.json")" ] && [ ! -e "$TMP/ds" ]'
OUT2="$(CLAUDE_PROJECT_DIR="$OTHERP" bash "$P/.claude/hooks/a2a-wake.sh" disable 2>&1)"
chk "the refusal names the right project"                       'printf "%s" "$OUT2" | grep -q "is not the project these hooks belong to"'
chk "with the matching CLAUDE_PROJECT_DIR disable proceeds"      'CLAUDE_PROJECT_DIR="$P" bash "$P/.claude/hooks/a2a-wake.sh" disable >/dev/null 2>&1 && [ "$(jq -r .enabled "$P/.claude/agent/a2a-wake.json")" = false ]'

echo; if [ "$FAIL" -eq 0 ]; then echo "ALL PASSED"; else echo "FAILURES PRESENT"; fi
exit "$FAIL"
