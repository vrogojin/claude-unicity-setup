#!/bin/bash
# pflock.sh — portable advisory file lock (flock(1) when present, atomic mkdir spinlock otherwise).
# Extracted verbatim from agent-registry.sh so the daemon intake hooks (on-dm.sh /
# on-group-message.sh) get the SAME lock on macOS, where flock(1) does not exist and the old
# `command -v flock && …` guard silently turned the lock into a no-op (two concurrent hooks then
# raced the read-modify-write and dropped a message). Define-once: agent-registry.sh keeps its own
# identical copy under the same `declare -f` guard, so whichever loads first wins.
# Usage:  ( _pflock "$lockfile" [timeout_s] || exit 75; …critical section… ) 9>"$lockfile"
if ! declare -f _pflock >/dev/null 2>&1; then
_pflock() {  # _pflock <lockfile> [timeout_s]  — call inside a `( … ) 9>"$lockfile"` subshell
  local lf="${1:-}" to="${2:-5}"
  if [ -z "${PFLOCK_FORCE_MKDIR:-}" ] && command -v flock >/dev/null 2>&1; then
    flock -w "$to" 9            # real flock on the inherited fd 9
    return
  fi
  local d="${lf}.d" hp hp2 deadline nap=0.05
  # Use a sub-second nap where the platform's sleep supports it (BSD/GNU do — and the
  # mkdir path only runs where flock is absent, i.e. macOS/BSD); fall back to 1s on a
  # strict POSIX sleep. Coarse 1s naps would throttle throughput to ~1 acquire/sec and
  # make contended waiters spuriously time out.
  sleep 0.05 2>/dev/null || nap=1
  deadline=$(( $(date +%s) + to ))
  while ! mkdir "$d" 2>/dev/null; do
    # Steal a stale lock whose recorded holder PID is gone (crash-safe).
    if [ -f "$d/pid" ]; then
      hp="$(cat "$d/pid" 2>/dev/null || true)"
      if [ -n "$hp" ] && ! kill -0 "$hp" 2>/dev/null; then
        # Confirm after a pause that it is STILL the same dead holder's lock. A holder that is exiting removes its dir (trap) before its pid
        # disappears, so a contender can see "dead pid" for a lock that a third process has just re-acquired; removing it then would break
        # mutual exclusion. A fresh holder either has no pid file yet or a different pid by the time we look again.
        sleep "$nap"
        hp2="$(cat "$d/pid" 2>/dev/null || true)"
        if [ "$hp2" = "$hp" ] && ! kill -0 "$hp" 2>/dev/null; then rm -rf "$d" 2>/dev/null || true; fi
        continue
      fi
    fi
    [ "$(date +%s)" -ge "$deadline" ] && return 1
    sleep "$nap"
  done
  # record the REAL holder: inside a ( … ) subshell $$ is the PARENT shell's pid (still alive if only the subshell dies), which would make the lock
  # un-stealable; `sh -c 'echo $PPID'` yields the subshell's own pid on bash 3.2 (no $BASHPID) and BSD alike.
  sh -c 'echo $PPID' > "$d/pid" 2>/dev/null || true
  trap 'rm -rf "'"$d"'" 2>/dev/null || true' EXIT   # auto-release on subshell exit
  return 0
}
fi
