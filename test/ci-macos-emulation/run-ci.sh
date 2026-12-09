#!/bin/bash
# Runs the portability CI steps (.github/workflows/ci.yml) inside the macOS-emulation container, against /src (mounted read-only).
# The suite list is test/suites.list (shared with ci.yml via test/run-suites.mjs; test/suites-list.test.mjs fails on divergence).
export PATH="/opt/shims:$PATH"
export TMPDIR=/vfolders/zz/T/                       # a SYMLINKED temp dir ending in "/", like macOS ($TMPDIR -> /var/folders/.. -> /private/var/..)
export HOME=${HOME:-/tmp/home} GIT_AUTHOR_NAME=ci GIT_AUTHOR_EMAIL=ci@x GIT_COMMITTER_NAME=ci GIT_COMMITTER_EMAIL=ci@x
# NOT under /tmp or $TMPDIR: setup.sh refuses an installer in a temp dir (its own test suite copies the installer next to the repo)
W="${WORK:-/var/tmp/work}"; rm -rf "$W" && cp -a /src "$W" && cd "$W" || exit 2
echo "bash: $(/bin/bash --version | head -1)"; echo "node: $(node --version)"; for t in sha1sum flock setsid timeout; do printf '  %-8s %s\n' "$t" "$(command -v $t >/dev/null 2>&1 && $t --version >/dev/null 2>&1 && echo present || echo '(absent/unusable — as on macOS)')"; done
rc=0
echo "== syntax sweep (shell) =="; while IFS= read -r f; do /bin/bash -n "$f" || { echo "  FAIL $f"; rc=1; }; done < <(find . -name '*.sh' -not -path './.git/*')
echo "== syntax check (JS) =="; while IFS= read -r f; do node --check "$f" || { echo "  FAIL $f"; rc=1; }; done < <(find . -name '*.mjs' -not -path './.git/*' -not -path './node_modules/*')
echo "== hermetic suites (parallel runner; list = test/suites.list, minus @ci-only) =="
node test/run-suites.mjs --profile emu --jobs "${SUITES_JOBS:-4}" --retry-flaky 1 --max-flaky 2 </dev/null || rc=1
echo "== setup.sh --dry-run smoke =="; target="$(mktemp -d)"; git init -q "$target"
if bash setup.sh "$target" --dry-run --yes </dev/null > /tmp/out.$$ 2>&1; then echo "  PASS setup dry-run"; else echo "  FAIL setup dry-run"; tail -8 /tmp/out.$$ | sed 's/^/      /'; rc=1; fi
echo; [ $rc -eq 0 ] && echo "EMULATED-CI: ALL PASSED" || echo "EMULATED-CI: FAILURES PRESENT"
exit $rc
