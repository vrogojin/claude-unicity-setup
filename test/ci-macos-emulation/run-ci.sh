#!/bin/bash
# Runs the portability CI steps (.github/workflows/ci.yml) inside the macOS-emulation container, against /src (mounted read-only).
# Keep the test list in sync with ci.yml.
export PATH="/opt/shims:$PATH"
export TMPDIR=/vfolders/zz/T/                       # a SYMLINKED temp dir ending in "/", like macOS ($TMPDIR -> /var/folders/.. -> /private/var/..)
export HOME=${HOME:-/tmp/home} GIT_AUTHOR_NAME=ci GIT_AUTHOR_EMAIL=ci@x GIT_COMMITTER_NAME=ci GIT_COMMITTER_EMAIL=ci@x
# NOT under /tmp or $TMPDIR: setup.sh refuses an installer in a temp dir (its own test suite copies the installer next to the repo)
W="${WORK:-/var/tmp/work}"; rm -rf "$W" && cp -a /src "$W" && cd "$W" || exit 2
echo "bash: $(/bin/bash --version | head -1)"; echo "node: $(node --version)"; for t in sha1sum flock setsid timeout; do printf '  %-8s %s\n' "$t" "$(command -v $t >/dev/null 2>&1 && $t --version >/dev/null 2>&1 && echo present || echo '(absent/unusable — as on macOS)')"; done
rc=0
echo "== syntax sweep (shell) =="; while IFS= read -r f; do /bin/bash -n "$f" || { echo "  FAIL $f"; rc=1; }; done < <(find . -name '*.sh' -not -path './.git/*')
echo "== syntax check (JS) =="; while IFS= read -r f; do node --check "$f" || { echo "  FAIL $f"; rc=1; }; done < <(find . -name '*.mjs' -not -path './.git/*' -not -path './node_modules/*')
echo "== hermetic tests =="
for t in test/portable-lock.test.sh test/ticket-secret-gen.test.sh test/gitignore-append.test.sh test/remote-sync-fetch-failure.test.sh test/a2a-intake-durability.test.sh test/a2a-wake-ops.test.sh test/a2a-thread-classifier.test.sh test/a2a-dm-body-file.test.sh test/shell-registry-races.test.sh test/coord-races.test.sh test/intake-limits.test.sh test/sif-guard-limits.test.sh test/sif-guard-transport.test.sh test/setup-idempotency.test.sh test/a2a-daemon-lifecycle.test.sh test/team-coordination.test.sh test/windows-hooks.test.sh test/rc-emit-hardening.test.sh test/onboarding-ticket.test.sh test/a2a-share-hook.test.sh test/a2a-dm-exit-codes.test.sh test/proto-jq-shim.test.sh test/proto-runbook-1b.test.sh; do
  [ -f "$t" ] || continue
  echo "-- $t"; if bash "$t" </dev/null > /tmp/out.$$ 2>&1; then echo "  PASS $t"; else echo "  FAIL $t"; grep -E "FAIL|Error|illegal|not found" /tmp/out.$$ | head -12 | sed 's/^/      /'; rc=1; fi
done
for t in test/a2a-worker.test.mjs test/a2a-bridge.test.mjs test/a2a-codex-session.test.mjs test/a2a-codex-desktop.test.mjs test/a2a-desktop-receipt.test.mjs test/a2a-desktop-answer.test.mjs test/a2a-desktop-passthrough.test.mjs test/a2a-desktop-proto-fixes.test.mjs test/a2a-thread-crypto.test.mjs test/a2a-thread-core.test.mjs test/a2a-thread-store.test.mjs test/a2a-thread-service.test.mjs test/a2a-thread-cli.test.mjs test/a2a-thread-worker.test.mjs test/a2a-thread-prompt.test.mjs test/a2a-inbox-lock.test.mjs test/a2a-thread-races.test.mjs test/a2a-core-races.test.mjs test/a2a-daemon-races.test.mjs test/a2a-bridge-races.test.mjs test/nostr-event-verify.test.mjs test/a2a-spool-retention.test.mjs test/a2a-sustained-rate.test.mjs test/a2a-thread-snapshot.test.mjs test/a2a-outbound-guard.test.mjs test/a2a-thread-guard.test.mjs test/a2a-worker-drain.test.mjs test/a2a-scale.test.mjs test/a2a-share-crypto.test.mjs test/a2a-share-manifest.test.mjs test/a2a-share-ssrf.test.mjs test/a2a-share-backends.test.mjs test/a2a-share-fetch.test.mjs test/a2a-share-cli.test.mjs test/a2a-share-kubo-real.test.mjs test/a2a-relay-ack.test.mjs test/a2a-identity-cli.test.mjs test/a2a-adapter-contract.test.mjs test/a2a-harnesses.test.mjs test/a2a-bugfixes.test.mjs test/codemap-fresh.test.mjs test/a2a-identity.test.mjs test/a2a-round8.test.mjs test/a2a-round9.test.mjs test/a2a-round10.test.mjs test/a2a-round11.test.mjs test/a2a-round12.test.mjs test/a2a-round13.test.mjs test/a2a-round17.test.mjs test/a2a-round18.test.mjs test/a2a-round19.test.mjs test/a2a-round20.test.mjs test/a2a-round21.test.mjs test/a2a-round22.test.mjs test/a2a-round23.test.mjs test/a2a-round24.test.mjs test/a2a-round25.test.mjs test/a2a-round26.test.mjs test/a2a-round27.test.mjs test/a2a-round28.test.mjs test/a2a-round29.test.mjs test/a2a-round30.test.mjs test/a2a-round31.test.mjs test/a2a-round32.test.mjs test/a2a-round33.test.mjs; do
  [ -f "$t" ] || continue
  echo "-- $t"; if node "$t" </dev/null > /tmp/out.$$ 2>&1; then echo "  PASS $t"; else echo "  FAIL $t"; grep -E "FAIL|Error|illegal|not found" /tmp/out.$$ | head -12 | sed 's/^/      /'; rc=1; fi
done
echo "== setup.sh --dry-run smoke =="; target="$(mktemp -d)"; git init -q "$target"
if bash setup.sh "$target" --dry-run --yes </dev/null > /tmp/out.$$ 2>&1; then echo "  PASS setup dry-run"; else echo "  FAIL setup dry-run"; tail -8 /tmp/out.$$ | sed 's/^/      /'; rc=1; fi
echo; [ $rc -eq 0 ] && echo "EMULATED-CI: ALL PASSED" || echo "EMULATED-CI: FAILURES PRESENT"
exit $rc
