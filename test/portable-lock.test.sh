#!/usr/bin/env bash
# Regression test for _pflock (claude_conf/hooks/agent-registry.sh, pflock.sh): the portable advisory lock used where flock(1) is absent
# (macOS/BSD). The hooks serialize JSON read-modify-writes with it; on a Mac the old `flock -w 5 9` made the fail-closed path refuse every
# write and the best-effort paths run UNLOCKED.
#
# History this test guards:
#  * flock-on-macOS: forced here with PFLOCK_FORCE_MKDIR=1 (the name is historical: it forces the portable path).
#  * mkdir is NOT a safe mutual-exclusion primitive everywhere: uutils coreutils (default on Ubuntu 25.10+) lets several concurrent `mkdir`
#    of the same path ALL succeed. The lock is therefore an exclusive-create FILE made by bash's own noclobber redirection (O_EXCL).
#    This test's overlap probe uses the same primitive, never `mkdir`, so it cannot be fooled by the same tool bug.
#  * stealing a crashed holder's lock must itself be mutually exclusive (several contenders, one dead pid).
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
AR="$HERE/../claude_conf/hooks/agent-registry.sh"

# shellcheck disable=SC1090
. "$AR" >/dev/null 2>&1
if ! declare -f _pflock >/dev/null 2>&1; then echo "FAIL: _pflock not defined by agent-registry.sh"; exit 1; fi

export PFLOCK_FORCE_MKDIR=1
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
# exclusive-create probe (bash builtin O_EXCL): true = we are the only one inside
enter() { ( set -C; : > "$1" ) 2>/dev/null; }

# 0. Self-check of the probe primitive: of 12 concurrent exclusive creates exactly one wins.
w=0; i=0; while [ "$i" -lt 12 ]; do ( enter "$tmp/p0" && echo won >> "$tmp/w0" ) & i=$((i + 1)); done; wait
w="$(wc -l < "$tmp/w0" 2>/dev/null | tr -d ' ')"
if [ "$w" = 1 ]; then echo "PASS: exclusive create is exclusive (1 of 12 won)"; else echo "FAIL: $w of 12 concurrent exclusive creates won"; exit 1; fi

# 1. Mutual exclusion: N concurrent locked increments of a counter file must land exactly N, with no two holders inside at once.
lk="$tmp/lock1"; cnt="$tmp/counter"; printf '0' > "$cnt"
N=8; t_start=$(date +%s)
inc() {
  ( _pflock "$lk" 5 || { echo "TIMEOUT after $(( $(date +%s) - t_start ))s" >> "$tmp/diag"; exit 9; }
    enter "$tmp/inside" || echo "OVERLAP" >> "$tmp/diag"
    n="$(cat "$cnt" 2>/dev/null || echo 0)"; n=$((n + 1))
    printf '%s' "$n" > "$cnt"
    rm -f "$tmp/inside"
  ) 9>"$lk"
}
i=0; while [ "$i" -lt "$N" ]; do inc & i=$((i + 1)); done
wait
got="$(cat "$cnt")"
if [ "$got" = "$N" ]; then echo "PASS: $N concurrent locked writes -> $got"; else echo "FAIL: count=$got (want $N)"; echo "--- diagnostics ---"; cat "$tmp/diag" 2>/dev/null || echo "(none)"; echo "bash=$BASH_VERSION mkdir=$(mkdir --version 2>&1 | head -1)"; exit 1; fi

# 2. Auto-release: the lock file must be gone once the subshell exits.
if [ -e "$lk.lk" ]; then echo "FAIL: lock $lk.lk not released after subshell exit"; exit 1; else echo "PASS: lock auto-released"; fi

# 3. Stale-steal: a lock owned by a dead PID must be reclaimable, not a deadlock.
lk2="$tmp/lock2"; echo 999999 > "$lk2.lk"   # PID (almost certainly) not alive
if ( _pflock "$lk2" 3 || exit 1; true ) 9>"$lk2"; then echo "PASS: stole stale lock from dead PID"; else echo "FAIL: could not steal stale lock (deadlock risk)"; exit 1; fi

# 4. Exclusion under a live holder: while one subshell HOLDS the lock, a second acquirer
#    with a short timeout must FAIL to acquire (return non-zero) rather than barge in.
lk3="$tmp/lock3"; res3="$tmp/res3"
( _pflock "$lk3" 30 || exit 1
  # Second acquirer, backgrounded, 2s timeout. It must NOT acquire while we hold the lock.
  ( if _pflock "$lk3" 2; then echo acquired > "$res3"; else echo blocked > "$res3"; fi ) 9>"$lk3" &
  child=$!
  wait "$child" 2>/dev/null
) 9>"$lk3"
if [ "$(cat "$res3" 2>/dev/null)" = blocked ]; then
  echo "PASS: contended acquire correctly blocked while lock held"
else
  echo "FAIL: second acquire got the lock while it was held (got: $(cat "$res3" 2>/dev/null))"; exit 1
fi

# 5. Crashed holder + MANY contenders (the steal path must itself be mutually exclusive): seed a lock whose pid is dead, then N
#    contenders race for it; at most one may be inside the critical section at any time.
overlaps=0; rounds=25
r=0; while [ "$r" -lt "$rounds" ]; do
  r=$((r + 1)); lk5="$tmp/lock5.$r"; probe="$tmp/probe5.$r"; echo 999999 > "$lk5.lk"; : > "$tmp/ov5.$r"
  j=0; while [ "$j" -lt 12 ]; do
    ( ( _pflock "$lk5" 20 || exit 9
        if enter "$probe"; then sleep 0.02; rm -f "$probe"; else echo overlap >> "$tmp/ov5.$r"; fi
      ) 9>"$lk5" ) &
    j=$((j + 1))
  done
  wait
  [ -s "$tmp/ov5.$r" ] && overlaps=$((overlaps + 1))
done
if [ "$overlaps" -eq 0 ]; then echo "PASS: crashed-holder steal with 12 contenders x $rounds rounds: no overlapping critical sections"; else echo "FAIL: $overlaps/$rounds rounds had overlapping critical sections after stealing a crashed lock (bash=$BASH_VERSION)"; exit 1; fi

# 6. Ownerless lock (holder died between create and the pid write) is reclaimed, within the timeout, but not instantly.
lk6="$tmp/lock6"; : > "$lk6.lk"
t0=$(date +%s)
if ( _pflock "$lk6" 15 || exit 1; true ) 9>"$lk6"; then t1=$(date +%s); echo "PASS: ownerless lock reclaimed after $((t1 - t0))s"; else echo "FAIL: ownerless lock was never reclaimed (permanent stall)"; exit 1; fi

# 7. A stuck steal guard (stealer died mid-steal) does not block stealing forever.
lk7="$tmp/lock7"; echo 999999 > "$lk7.lk"; : > "$lk7.lk.steal"
if ( _pflock "$lk7" 15 || exit 1; true ) 9>"$lk7"; then echo "PASS: stuck steal guard recovered"; else echo "FAIL: stuck steal guard blocked the lock"; exit 1; fi

# 8. daemon-session.sh: the detached daemon must not inherit (and so hold for its whole life) the daemon-session.lock flock, and a busy lock
#    must not stop a daemon from being started when none is running. Needs a real flock(1) (that is where the fd-9 inheritance bites).
if command -v flock >/dev/null 2>&1; then
  unset PFLOCK_FORCE_MKDIR
  ds="$tmp/ds"; mkdir -p "$ds/proj/.claude/agent" "$ds/bin" "$ds/lib" "$ds/fake"
  cp -r "$HERE/../claude_conf/hooks" "$ds/proj/.claude/hooks"
  echo '{}' > "$ds/proj/.claude/agent/daemon.json"
  : > "$ds/lib/sphere-helper.mjs"
  cat > "$ds/bin/node" <<NODEEOF
#!/bin/bash
FAKE="$ds/fake"
case "\$2" in
  start) echo \$\$ > "\$FAKE/pid"; exec sleep 40;;
  status) if [ -f "\$FAKE/pid" ] && kill -0 "\$(cat "\$FAKE/pid")" 2>/dev/null; then echo "daemon is running"; else echo "daemon not running"; fi;;
  stop) [ -f "\$FAKE/pid" ] && kill "\$(cat "\$FAKE/pid")" 2>/dev/null; rm -f "\$FAKE/pid";;
esac
NODEEOF
  chmod +x "$ds/bin/node"
  dsrun() { PATH="$ds/bin:$PATH" CLAUDE_PROJECT_DIR="$ds/proj" TEAM_SPHERE_HELPER="$ds/lib/sphere-helper.mjs" A2A_SESSION_ID=s1 bash "$ds/proj/.claude/hooks/daemon-session.sh" "$@" </dev/null >"$ds/out" 2>&1; }
  dsstate="$(CLAUDE_PROJECT_DIR="$ds/proj" bash -c '. "$1/state-dir.sh" 2>/dev/null; printf %s "$STATE_DIR"' _ "$ds/proj/.claude/hooks")"
  [ -n "$dsstate" ] || { echo "FAIL: could not resolve the state dir"; exit 1; }
  mkdir -p "$dsstate"
  dsrun start
  if [ -f "$ds/fake/pid" ] && kill -0 "$(cat "$ds/fake/pid")" 2>/dev/null; then
    if flock -n "$dsstate/daemon-session.lock" true; then echo "PASS: the detached daemon does not hold the daemon-session.lock"
    else echo "FAIL: the long-lived daemon inherited fd 9 and holds the daemon-session.lock"; kill "$(cat "$ds/fake/pid")" 2>/dev/null; exit 1; fi
    # restart-on-start must now actually run (the lock is free): a NEW daemon pid replaces the old one
    old="$(cat "$ds/fake/pid")"
    A2A_DAEMON_RESTART_ON_START=1 dsrun start
    new="$(cat "$ds/fake/pid" 2>/dev/null)"
    if [ -n "$new" ] && [ "$new" != "$old" ]; then echo "PASS: A2A_DAEMON_RESTART_ON_START restarted the daemon"; else echo "FAIL: restart-on-start did not run (old=$old new=$new)"; cat "$ds/out"; exit 1; fi
    # busy lock + no daemon running -> still starts one
    kill "$(cat "$ds/fake/pid")" 2>/dev/null; rm -f "$ds/fake/pid"; sleep 0.3
    ( flock "$dsstate/daemon-session.lock" sleep 12 ) & holdp=$!
    sleep 0.5
    dsrun start
    if [ -f "$ds/fake/pid" ] && kill -0 "$(cat "$ds/fake/pid")" 2>/dev/null; then echo "PASS: a busy lock does not leave the agent without a daemon"; else echo "FAIL: lock busy and no daemon was started"; cat "$ds/out"; kill "$holdp" 2>/dev/null; exit 1; fi
    kill "$holdp" 2>/dev/null; wait "$holdp" 2>/dev/null
    kill "$(cat "$ds/fake/pid")" 2>/dev/null
  else echo "FAIL: fake daemon did not start"; cat "$ds/out"; exit 1; fi
  rm -rf "$dsstate"
else echo "SKIP: daemon-session lock inheritance (no flock(1) on this host)"; fi

echo "ALL PASS: portable-lock"
