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
  local d="${lf}.d" g="${lf}.d.steal" hp hp2 ino ino2 deadline now own0="" own_ino="" gd0="" stale nap=0.05
  # Use a sub-second nap where the platform's sleep supports it (BSD/GNU do — and the
  # mkdir path only runs where flock is absent, i.e. macOS/BSD); fall back to 1s on a
  # strict POSIX sleep. Coarse 1s naps would throttle throughput to ~1 acquire/sec and
  # make contended waiters spuriously time out.
  sleep 0.05 2>/dev/null || nap=1
  deadline=$(( $(date +%s) + to ))
  while ! mkdir "$d" 2>/dev/null; do
    now=$(date +%s); stale=0; hp=""; ino=""
    [ -f "$d/pid" ] && hp="$(cat "$d/pid" 2>/dev/null || true)"
    if [ -n "$hp" ]; then
      own0=""; own_ino=""
      kill -0 "$hp" 2>/dev/null || stale=1                       # recorded holder is gone (crashed)
    elif [ -d "$d" ]; then
      # No pid yet. A live holder writes it within milliseconds; a holder that died between mkdir and the pid write leaves an ownerless
      # dir. Treat it as stale only after the SAME dir (inode) has been seen ownerless for 3 s, so a quick succession of fresh holders is not mistaken for it.
      ino="$(ls -di "$d" 2>/dev/null | awk '{print $1}')"
      if [ -n "$ino" ] && [ "$ino" = "$own_ino" ]; then [ $(( now - own0 )) -ge 3 ] && stale=1; else own0=$now; own_ino=$ino; fi
    fi
    if [ "$stale" = 1 ]; then
      # Only ONE contender at a time may remove a lock (steal guard), and it re-verifies under the guard that the dir is still the very same
      # stale one. A holder removes its own dir (EXIT trap) before its pid disappears, and a third process may re-acquire in between; without
      # the guard + re-check, a contender holding an old verdict would delete that live lock (two holders at once).
      if mkdir "$g" 2>/dev/null; then
        hp2=""; [ -f "$d/pid" ] && hp2="$(cat "$d/pid" 2>/dev/null || true)"
        ino2="$(ls -di "$d" 2>/dev/null | awk '{print $1}')"
        if [ "$hp2" = "$hp" ]; then
          if [ -n "$hp" ]; then kill -0 "$hp" 2>/dev/null || { [ -n "${PFLOCK_TRACE:-}" ] && echo "rm-dead hp=$hp by=${BASHPID:-?} t=$now" >> "$PFLOCK_TRACE"; rm -rf "$d" 2>/dev/null || true; }          # still the same dead holder
          elif [ -n "$ino2" ] && [ "$ino2" = "$own_ino" ]; then [ -n "${PFLOCK_TRACE:-}" ] && echo "rm-ownerless ino=$ino2 by=${BASHPID:-?} t=$now" >> "$PFLOCK_TRACE"; rm -rf "$d" 2>/dev/null || true; fi    # still the same ownerless dir
        fi
        own0=""; own_ino=""
        rmdir "$g" 2>/dev/null || rm -rf "$g" 2>/dev/null || true
        continue
      fi
      # the guard exists: its owner is stealing right now, or died doing so (stuck guard recovered after 3 s of continuous sight)
      [ -n "$gd0" ] || gd0=$now
      if [ $(( now - gd0 )) -ge 3 ]; then [ -n "${PFLOCK_TRACE:-}" ] && echo "guard-recover gd0=$gd0 now=$now by=${BASHPID:-?}" >> "$PFLOCK_TRACE"; rm -rf "$g" 2>/dev/null || true; gd0=""; fi
    fi
    [ "$(date +%s)" -ge "$deadline" ] && return 1
    sleep "$nap"
  done
  # record the REAL holder: inside a ( … ) subshell $$ is the PARENT shell's pid (still alive if only the subshell dies), which would make the lock
  # un-stealable; `sh -c 'echo $PPID'` yields the subshell's own pid on bash 3.2 (no $BASHPID) and BSD alike.
  [ -n "${PFLOCK_TRACE:-}" ] && echo "acquired by=${BASHPID:-?}" >> "$PFLOCK_TRACE"
  sh -c 'echo $PPID' > "$d/pid" 2>/dev/null || true
  trap 'rm -rf "'"$d"'" 2>/dev/null || true' EXIT   # auto-release on subshell exit
  return 0
}
fi
