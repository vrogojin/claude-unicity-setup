# macOS CI emulation (approximation, runs on Linux)

macOS cannot be run here, but the portability bugs that matter are bash 3.2 and BSD-userland differences. This image has the
real bash 3.2, Node (alpine current; CI uses 22), jq, git, a busybox userland, and shims that make the GNU-only tools/flags macOS lacks FAIL
(removed outright: `sha1sum`, `sha256sum`, `timeout`, `flock`, `setsid`; flag-rejecting shims: `readlink -f`, `date -d`, `xargs -r`, bare `sed -i`, `stat -c`), with `TMPDIR`
behind a symlink like macOS. It runs the same steps as `.github/workflows/ci.yml`.

    docker build -t unicity-macos-emu test/ci-macos-emulation
    docker run --rm --user 1000:1000 -e HOME=/tmp/home -v "$PWD":/src:ro unicity-macos-emu   # NOT root: root ignores file permissions and hides real failures

Not Darwin: it can miss real-macOS-only behaviour and can report failures for code that is already tolerant on macOS
(compare against `main` to separate pre-existing noise). Real CI on macos-latest remains the authority.
