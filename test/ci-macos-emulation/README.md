# macOS CI emulation (approximation, runs on Linux)

macOS cannot be run here, but the portability bugs that matter are bash 3.2 and BSD-userland differences. This image has the
real bash 3.2, Node 20.x (alpine 3.20: deliberately the OLDER-runtime compatibility check; ubuntu/macOS CI run Node 22 and are the supported configuration), jq, git, a busybox userland, and shims that make the GNU-only tools/flags macOS lacks FAIL
(removed outright: `sha1sum`, `sha256sum`, `timeout`, `flock`, `setsid`; flag-rejecting shims: `readlink -f`, `date -d`, `xargs -r`, bare `sed -i`, `stat -c`), with `TMPDIR`
behind a symlink like macOS. It runs the same steps as `.github/workflows/ci.yml`.

    docker build -t unicity-macos-emu test/ci-macos-emulation
    docker run --rm --user 1000:1000 -e HOME=/tmp/home -v "$PWD":/src:ro unicity-macos-emu   # NOT root: root ignores file permissions and hides real failures

The image is the only coverage of the Node 20 path (the helper's `--experimental-websocket` re-exec). The image has no npm and `run-ci.sh` never installs anything: it copies the source tree including the host's `node_modules` (installed there under Node 22), so Node 20 runs the code against those dependencies and npm / the SDK's `engines` check are not exercised. The test list it runs is the same `test/suites.list` as `ci.yml`.

Not Darwin: it can miss real-macOS-only behaviour and can report failures for code that is already tolerant on macOS
(compare against `main` to separate pre-existing noise). Real CI on macos-latest remains the authority.
