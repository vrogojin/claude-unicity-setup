#!/usr/bin/env bash
# Regression test for the flock-on-macOS bug.
#
# The hooks serialized JSON read-modify-writes with `flock -w 5 9`. flock(1) does
# NOT exist on macOS/BSD, so on a Mac the fail-closed path (_rc_write) refused every
# coordinated write (blocking ticket redemption), and the best-effort paths silently
# ran UNLOCKED. The fix is `_pflock` (in agent-registry.sh): prefer real flock when
# present, else an atomic mkdir spinlock that auto-releases on subshell exit.
#
# This test forces the mkdir path (PFLOCK_FORCE_MKDIR=1) so it exercises the macOS
# code path even on a Linux CI runner, and asserts genuine mutual exclusion.
set -uo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
AR="$HERE/../claude_conf/hooks/agent-registry.sh"

# shellcheck disable=SC1090
. "$AR" >/dev/null 2>&1
if ! declare -f _pflock >/dev/null 2>&1; then echo "FAIL: _pflock not defined by agent-registry.sh"; exit 1; fi

export PFLOCK_FORCE_MKDIR=1
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT

# 1. Mutual exclusion: N concurrent locked increments of a counter file must land
#    exactly N. Without a real lock, racing read-modify-write loses updates (< N).
lk="$tmp/lock1"; cnt="$tmp/counter"; printf '0' > "$cnt"
N=8
inc() {
  ( _pflock "$lk" 5 || { echo "TIMEOUT after $(( $(date +%s) - t_start ))s" >> "$tmp/diag"; exit 9; }
    # overlap probe: at most one holder may be inside at a time
    if ! mkdir "$tmp/inside" 2>/dev/null; then echo "OVERLAP holder=$(cat "$lk.d/pid" 2>/dev/null || echo none) lockdir=$([ -d "$lk.d" ] && echo present || echo absent)" >> "$tmp/diag"; fi
    n="$(cat "$cnt" 2>/dev/null || echo 0)"; n=$((n + 1))
    printf '%s' "$n" > "$cnt"
    rmdir "$tmp/inside" 2>/dev/null
  ) 9>"$lk"
}
t_start=$(date +%s)
i=0; while [ "$i" -lt "$N" ]; do inc & i=$((i + 1)); done
wait
got="$(cat "$cnt")"
if [ "$got" = "$N" ]; then echo "PASS: $N concurrent locked writes -> $got"; else echo "FAIL: count=$got (want $N)"; echo "--- diagnostics ---"; cat "$tmp/diag" 2>/dev/null || echo "(none: neither a timeout nor an overlap was observed)"; echo "bash=$BASH_VERSION sh=$(readlink -f /bin/sh 2>/dev/null) cpus=$(nproc 2>/dev/null || echo ?)"; exit 1; fi

# 2. Auto-release: the lock directory must be gone once the subshell exits.
if [ -d "$lk.d" ]; then echo "FAIL: lockdir $lk.d not released after subshell exit"; exit 1; else echo "PASS: lock auto-released"; fi

# 3. Stale-steal: a lockdir owned by a dead PID must be reclaimable, not a deadlock.
lk2="$tmp/lock2"; mkdir "$lk2.d"; echo 999999 > "$lk2.d/pid"   # PID (almost certainly) not alive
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


# 5. Crashed holder + MANY contenders (the steal path must itself be mutually exclusive): seed a lock dir whose pid is dead, then N
#    contenders race for it; at most one may be inside the critical section at any time (probe = mkdir of a marker dir).
overlaps=0; rounds=25
r=0; while [ "$r" -lt "$rounds" ]; do
  r=$((r + 1)); lk5="$tmp/lock5.$r"; probe="$tmp/probe5.$r"; mkdir "$lk5.d"; echo 999999 > "$lk5.d/pid"; : > "$tmp/ov5.$r"; : > "$tmp/tr5.$r"; export PFLOCK_TRACE="$tmp/tr5.$r"
  j=0; while [ "$j" -lt 12 ]; do
    ( ( _pflock "$lk5" 20 || exit 9
        if mkdir "$probe" 2>/dev/null; then sleep 0.02; rmdir "$probe"; else echo overlap >> "$tmp/ov5.$r"; fi
      ) 9>"$lk5" ) &
    j=$((j + 1))
  done
  wait
  if [ -s "$tmp/ov5.$r" ]; then overlaps=$((overlaps + 1)); echo "--- round $r trace (overlap) ---"; cat "$tmp/tr5.$r"; echo "pid999999 alive? $(kill -0 999999 2>/dev/null && echo YES || echo no); bash=$BASH_VERSION"; fi
done
unset PFLOCK_TRACE
if [ "$overlaps" -eq 0 ]; then echo "PASS: crashed-holder steal with 12 contenders x $rounds rounds: no overlapping critical sections"; else echo "FAIL: $overlaps/$rounds rounds had overlapping critical sections after stealing a crashed lock"; exit 1; fi

# 6. Ownerless lock dir (holder died between mkdir and the pid write) is reclaimed, within the timeout, but not instantly.
lk6="$tmp/lock6"; mkdir "$lk6.d"
t0=$(date +%s)
if ( _pflock "$lk6" 15 || exit 1; true ) 9>"$lk6"; then t1=$(date +%s); echo "PASS: ownerless lock dir reclaimed after $((t1 - t0))s"; else echo "FAIL: ownerless lock dir was never reclaimed (permanent stall)"; exit 1; fi

# 7. A stuck steal guard (stealer died mid-steal) does not block stealing forever.
lk7="$tmp/lock7"; mkdir "$lk7.d"; echo 999999 > "$lk7.d/pid"; mkdir "$lk7.d.steal"
if ( _pflock "$lk7" 15 || exit 1; true ) 9>"$lk7"; then echo "PASS: stuck steal guard recovered"; else echo "FAIL: stuck steal guard blocked the lock"; exit 1; fi
echo "ALL PASS: portable-lock"
