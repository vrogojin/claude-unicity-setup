# Test runtime

How long the hermetic CI list takes, why, and how to run it fast. The list is `test/suites.list` (124 entries, including `test/suites-list.test.mjs`); the runner is `test/run-suites.mjs`.

## Run it

```bash
node test/run-suites.mjs                    # everything, 12 jobs, longest-first from test/.suite-timings.json (gitignored)
node test/run-suites.mjs --changed          # only suites related to your diff vs origin/main (CODEMAP "imported by tests" + importers, test files, name references)
node test/run-suites.mjs --only a2a-thread  # substring or /regex/, repeatable
node test/run-suites.mjs --list             # what would run, with recorded timings
```

Options: `--jobs N` (default `$SUITES_JOBS` or 12; CI uses 2), `--timeout SEC` (default 480 per suite; the suite's process group, i.e. its descendants that stayed in it, is killed by group id: SIGTERM, then SIGKILL after 3 s), `--retry-flaky N` (N retries = N+1 attempts; a failure followed by a pass is reported FLAKY and still exits 0, with a `::warning` annotation under GitHub Actions; failing every attempt fails), `--max-flaky K` (fail the run when more than K suites were flaky; CI uses 2), `--pass-env NAME`, `--profile emu` (skip `@ci-only`), `--profile win` (skip `@no-win=<reason>`: the windows-latest job; reasons are in the header of `test/suites.list`, assigned by static inspection and then corrected against real windows-latest runs; the Windows runner is slow (a2a-thread-cli ~210 s, a2a-spool-retention ~70 s against the 480 s per-suite timeout: raise `--timeout` before adding a slower suite there); on win32 a timed-out suite is killed with `taskkill /T /F`, there are no process groups), `--keep`, `--no-timings`. Passing suites are silent; a failing suite prints its captured output. Each suite gets its own `TMPDIR`, `HOME` and XDG dirs. `TMPDIR` is built from the original `$TMPDIR` (a symlinked path ending in `/`, like macOS, is kept as is). `A2A_*`, `SIF_*`, `CLAUDE_*` and `CODEX_*` variables are scrubbed from every suite's environment unless named with `--pass-env`, so a developer's live agent identity or session cannot leak into a hermetic test. SIGINT/SIGTERM/SIGHUP kill every running suite group and remove the temp root. `--changed` runs ALL suites on any doubt: a git error, a doc/config change (`docs/*.md`, `CHANGELOG.md`, `AGENTS.md`, `package-lock.json`, `claude_conf/settings*.json`, `.github/`), or a changed file no suite can be tied to. Untracked files count as changed unless they are tooling state (`node_modules/`, `.claude/`, `.serena/`, the timings file); a stray untracked file elsewhere forces a wider (usually full) selection. `docs/CODEMAP.md` and `docs/ROADMAP.md` (any `docs/*.md`) deliberately force a full run: suites read them, so a doc change is never narrowed. An `--only` that matches nothing is an error. The scrub list is `A2A_*`, `SIF_*`, `CLAUDE_*`, `CLAUDECODE`, `CODEX_*`, `SPHERE_HELPER*`.

**Running it from a tool with a command timeout:** a full run takes minutes (about 4 on a busy host), longer than the Bash tool's default 120 s. Run it with a 600 s timeout or in the background and read the summary when it exits.

## Measurements (48-core host shared with other sessions, load 12-19)

| Mode | Wall time |
|---|---|
| Sequential (`--jobs 1`; what a hand-run loop does) | 2196 s (36.6 min) |
| Parallel, `--jobs 12`, first run (no recorded timings) | 291 s (4.9 min) |
| Parallel, `--jobs 12`, longest-first (two runs, 83/83 pass each, 0 flaky) | 227 s and 232 s (3.8 min) |

Sum of suite times is about 2200 s either way: parallelism did not slow the suites measurably. The parallel wall time is bounded by the longest single suite (`coord-races`, 205-232 s) plus scheduling order, not by CPU. Without recorded timings the first run schedules alphabetically; later runs are longest-first.

The "hours" the fix agents see are not the suites' inherent cost: it is the sequential execution of ~85 files at the time of measurement (the list has since grown to 124; about 37 min even on a quiet host), repeated per fix round, multiplied by contention with other sessions on shared cores, and the macOS-emulation container run on top.

## Ranked table (solo = sequential run, parallel = 12 jobs)

| Suite | solo s | parallel s | Cause |
|---|---|---|---|
| test/coord-races.test.sh | 232 | 205 | ~1000 lines of shell: hundreds of `team-coord.sh`/`remote-coord.sh` invocations (bash + jq + node spawn each) plus deliberate lock-timeout waits (`TC_LOCK_TIMEOUT=1`) |
| test/a2a-sustained-rate.test.mjs | 150 | 160 | in-process CPU: 1200-message and 5000-sender simulations on a virtual clock; no sleeps. Now run as 4 parallel shards (`RATE_ONLY=...` list entries): critical path 203 s avg -> ~88-140 s; the single test 1 (1200 messages) is irreducible |
| test/onboarding-ticket.test.sh | 147 | 125 | ticket issue/redeem spawns node per call; two fixed `sleep 2` for real TTL expiry |
| test/intake-limits.test.sh | 132 | 114 | 60-140 KB bodies, 300 pending senders, 700 stamps through jq-heavy hooks; CPU |
| test/shell-registry-races.test.sh | 125 | 123 | intentional lock holders (1.2-5 s each) and registry timeouts |
| test/a2a-thread-guard.test.mjs | 100 | 92 | many real `ThreadService` rounds, fsync-heavy stores |
| test/a2a-identity.test.mjs | 99 | 104 | real daemons + workers + private relay: fixed settle sleeps (0.6-9 s each, ~40 s total) |
| test/a2a-thread-worker.test.mjs | 93 | 89 | real worker + fake harness processes |
| test/a2a-worker.test.mjs | 88 | 83 | same |
| test/a2a-relay-ack.test.mjs | 73 | 79 | scripted relays, 500 ms boot sleep per relay + ack timeouts |
| test/a2a-bridge.test.mjs | ~77 | 77 | fake courier flows, `sleep(1500..2500)` settle waits |
| test/a2a-conversation-soak.test.mjs `--n 60` (@ci-only) | ~65 | 65 | end-to-end 60-message conversation through real hooks, CPU |
| test/a2a-intake-durability.test.sh | ~62 | 62 | lock holders (4 s), real lease races |
| test/a2a-thread-service.test.mjs | ~62 | 62 | service rounds with real BIP-340 signing |

Everything else is under 55 s; the remaining suites are shorter still (per-suite timings: `node test/run-suites.mjs --list` after a run). No suite uses a long fixed `sleep` for correctness that dwarfs its work: the waits are seconds, not minutes. The cost is process spawning (shell hooks run bash + jq + node per call), fsync-heavy stores and real-time lock/TTL semantics.

## Collisions audit (concurrent runs)

* Hard-coded ports: only `a2a-relay-ack` used `20100 + random(600)` for its mini-relays; no other suite binds a fixed port (`sif-guard-limits` and others use port 0). Two concurrent runners could collide on it, so it now asks the OS for a free port.
* Shared `/tmp` names: suites use `mktemp -d "${TMPDIR:-/tmp}/..."`; the runner points `TMPDIR` at a per-suite directory. Hook state dirs (`/tmp/claude/<key>`) are keyed by project path, which is per-suite temp.
* Shared fixtures: `test/fixtures` is read-only. Two full parallel runs plus a sequential run completed without a collision.
* Tests that asserted `ci.yml`/`run-ci.sh` name them (rounds 25, 27-31) now assert `test/suites.list`.

## Not in the list (run by hand)

`a2a-transport`, `a2a-thread-transport` (real relay DMs), `daemon-liveness`, `serena-reaper`, `poller-nip59.{sh,mjs}`, live gates (`*-live.mjs`), benches. `test/suites-list.test.mjs` keeps this exclusion list explicit.

## Follow-ups (not done)

The wall time is bounded by the longest suites (`coord-races`, `onboarding-ticket`, `intake-limits`, `shell-registry-races`, and the `sustained-rate` shard with test 1). `a2a-sustained-rate` is already sharded; the shell suites share fixtures across sections and need care to split (running the `coord-races` fuzz ingests 4 at a time gained only ~14% and was dropped). No suite assertion was changed to gain speed.

Notes: recorded timings are keyed by the list entry (file, args, env), so the soak is `test/a2a-conversation-soak.test.mjs --n 60` and each sustained-rate shard has its own key; an old file-path key is simply ignored.
