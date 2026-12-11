#!/bin/bash
# slow-hook.sh - test double for a daemon hook on a slow platform (native Windows pays ~125 ms per process event): sleeps A2A_TEST_PRE_MS, runs the REAL
# hook ($A2A_TEST_REAL_HOOK, with this script's own arguments and stdin, so the state file, classifier and ledger are all real), sleeps A2A_TEST_POST_MS.
# A2A_TEST_HANG=1 (or a file named by A2A_TEST_HANG_ONCE that exists, removed on use): ignores SIGTERM and leaves a grandchild running, to exercise termination.
ms() { printf '%d.%03d' $(( $1 / 1000 )) $(( $1 % 1000 )); }
if [ -n "${A2A_TEST_HANG_ONCE:-}" ] && [ -f "$A2A_TEST_HANG_ONCE" ]; then rm -f "$A2A_TEST_HANG_ONCE"; A2A_TEST_HANG=1; fi
if [ "${A2A_TEST_HANG:-0}" = 1 ]; then
  trap '' TERM
  cat >/dev/null
  sleep 600 &
  [ -z "${A2A_TEST_HANG_PIDFILE:-}" ] || echo $! > "$A2A_TEST_HANG_PIDFILE"
  wait
  exit 0
fi
MSG="$(cat)"
sleep "$(ms "${A2A_TEST_PRE_MS:-0}")"
printf '%s' "$MSG" | bash "$A2A_TEST_REAL_HOOK" "$@"
rc=$?
sleep "$(ms "${A2A_TEST_POST_MS:-0}")"
exit "$rc"
