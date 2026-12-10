# Approximates the macOS CI job on a Linux host: REAL bash 3.2 + a strict userland where the GNU-only tools/flags macOS lacks fail.
# It is an approximation (musl/busybox, not Darwin) — it catches the portability class that has bitten this repo, not everything.
FROM bash:3.2 AS b32
# alpine 3.20 ships Node 20.15: intentionally the OLDER-runtime check (CI on ubuntu/macOS runs Node 22; see README).
FROM alpine:3.20
RUN apk add --no-cache nodejs jq git ncurses-libs curl
COPY --from=b32 /usr/local/bin/bash /opt/bash3/bash
RUN ln -sf /opt/bash3/bash /bin/bash && ln -sf /opt/bash3/bash /usr/local/bin/bash && /bin/bash --version | head -1
# tools macOS does not have must be ABSENT (not stubbed): scripts probe them with `command -v`
RUN for t in flock setsid timeout sha1sum sha256sum; do for d in /bin /usr/bin /sbin /usr/sbin; do rm -f $d/$t; done; done; ! command -v flock && ! command -v sha1sum
COPY shims/ /opt/shims/
RUN chmod +x /opt/shims/* && mkdir -p /private/var/folders/zz/T && chmod 1777 /private/var/folders/zz/T && ln -s /private/var/folders /vfolders && mkdir -p /tmp/home && chmod 1777 /tmp/home
COPY run-ci.sh /opt/run-ci.sh
RUN chmod +x /opt/run-ci.sh
ENTRYPOINT ["/opt/run-ci.sh"]
