# A2A concurrency audit (2026-12-01)

Two independent read-only race audits (Fable 5.2 and Astra) plus a standard and an adversarial review of PR #79 examined the A2A
stack: spool/ledger, worker, daemon, thread store/service, bridge, and the shell hooks. This file records what was **fixed**, what is
**open**, and the invariants found **sound**, so a later change can pick up the open items. Findings marked *demonstrated* were
reproduced with a stress script; *argued* ones come from reading the code.

## Fixed in PR #79

| # | Finding | Fix | Regression test |
|---|---|---|---|
| F0 | **`mkdir` is not an exclusive primitive on uutils coreutils (default on Ubuntu 25.10+): several concurrent `mkdir` of one path all succeed** (*demonstrated*: 3 of 12 won; the lock test failed 40/40 in an `ubuntu:25.10` container and intermittently on the CI runner). Every `mkdir`-based shell lock/claim was unsafe there | the lock is now an exclusive-create FILE made with bash's noclobber redirection (`set -C; : > f` = `open(O_EXCL)`, no external tool); `a2a-session-arm.sh`'s once-per-session claim uses the same primitive. The JS locks use `mkdirSync` (a syscall) and are unaffected | `test/portable-lock.test.sh` §0 (probe self-check) and all scenarios; passes in `ubuntu:25.10` |
| F1 | `pflock.sh` / `agent-registry.sh` (portable lock, the macOS path): a contender with an old "holder is dead" verdict could delete a lock a third process had just taken; several contenders could all steal one crashed holder's lock (*demonstrated*, 13/25 rounds) | stealing is serialized behind a `.lk.steal` guard and re-verified under it (same pid, or same inode for an empty lock file); an empty lock file is reclaimed after 3 s; a stuck guard is recovered | `test/portable-lock.test.sh` §5–7 |
| F2 | `Inbox.withLock` (JS lock under every spool/outbox/lease/manifest update): stale steal by `rename` is not compare-and-swap (*demonstrated*, 17/40 rounds with two holders) | same guard + owner-token re-verification | `test/a2a-inbox-lock.test.mjs` |
| F3 | `agent-messages.json` rewritten under two different locks (`.lock` by the intake hooks, `.classify.lock` by the classifier) and under `|| true` after a timeout (*demonstrated* with a widened window) | the classifier uses the same lock and skips the stamp on timeout (messages stay unclassified and are stamped on the next pass) | `test/a2a-intake-durability.test.sh` (existing) |
| F4 | `rollbackToManual` stamped `review` over a record a worker had just claimed (manual **and** automatic processing) (*demonstrated*) | compare-and-set inside the record lock; work item written in the same critical section | `test/a2a-worker.test.mjs` |
| F5 | bridge answer / tombstone / prompt created with `O_EXCL` then written: a reader (window-close tombstone, `reconcile`) could see an empty file | `createOnceFile` (tmp + fsync + `link`) | `test/a2a-bridge.test.mjs` |
| F6 | a thread-lock timeout permanently downgraded a signed thread reply to a plain reply | retried (6x, backoff) before any downgrade | `test/a2a-thread-worker.test.mjs` 18c |
| F8 | issue #80: `a2a dm <peer> -` sent a literal `-` (only `--body-file -` read stdin); the confirmation also hid what the transport reported | bare `-` reads stdin (rejected when combined with words/`--body-file`, empty stdin rejected); the confirmation prints the helper's event id and whether the relay confirmed storing it, and says it cannot confirm recipient ingestion | `test/a2a-dm-body-file.test.sh` 7–11 (now in CI) |
| F7 | legacy-reply detection never matched thread outbound records (keyed `sha256(mid\|to)`); an invalid thread header was less restricted than a legacy message | `origOutbound()`; the Thread note carries the same "no state changes until resent" sentence | worker tests 2c |

## Fixed in the follow-up PR (`fix/a2a-concurrency-audit`)

Every finding that was open after PR #79 was fixed with a regression test (new suites: `a2a-core-races`, `a2a-thread-races`, `a2a-bridge-races`, `a2a-daemon-races`, `shell-registry-races`, `coord-races`; all run in CI). Two Opus reviews of those fixes found 15 more defects, also fixed.

| Area | Findings fixed |
|---|---|
| Spool / worker | claim and lease **fencing** (per-claim token + lease generation; every completion write fenced; a stalled worker cannot dispatch or settle); recovery adopts only **abandoned** claims; stopping the worker kills the child **process group**; a quiet transcript is `ambiguous` unless the old process is proven gone, a crash before spawn re-dispatches (`procTracked`); a queued/sent reply is reconciled at recovery (never ambiguous, never retransmitted); envelope alias + record published atomically; durable duplicate paths; admit errors **hold** (capped at 10 -> `review`, doctor `thread_admit_errors`) instead of dispatching ungated; locks are not stolen from a live holder on age alone; reboot-surviving lock/lease/claim files carry a **boot id** so a reused pid never blocks them |
| Threads | `creating` outbox state: creation, abort and heal are serialized under the manifest lock, an aborted message is never resurrected or sent, no abort once any record committed; resend never overwrites a live claim; placeholder read-modify-write locked (and resolved on the `stored` path); outbound ledger written before an outbox is claimable; `sent` outboxes reconciled into manifests; claim expiry judged by pid/host/boot; fsync of duplicate/creation paths |
| Bridge | requeue after a closed answer window; prune re-checks under the delivery lock and ages from last activity; `unregister` waits for the worker before rolling back; lease/status ownership; uncertain liveness fails safe |
| Daemon | create-once identity pidfile (pid + start token + generation), verified `stop`, locale/TZ-invariant start token; per-record hook lock, orphan handling and drain on shutdown; atomic cursor/seen with a previous generation; recoverable backfill `.taken` job with backoff; hard-link fallback |
| Registry / message state | deny-stickiness decided inside the locked mutation; initializers under the lock; every `agent-messages.json` writer takes the shared lock; `publish_once`; stamp failures propagate; a lock timeout is not counted against the classify budget |
| Coordination | fail-closed locks; initializers under the lock; no-replace queues; dedup + apply + seen-mark in one locked transaction (an event is seen only after its writes succeeded; poison events park after 5 attempts via `event-fail`); epoch fencing under the team lock, only the holder renews a lease; bash-only lease date arithmetic (no `date -d`) |
| Operations | `a2a-wake.sh disable` waits for the worker and restores `enabled` on failure; `daemon-session.sh` never starts unlocked and no longer leaks its lock fd to the daemon |

## Lock staleness rule (`Inbox.withLock`, release round 15)

A clock is never evidence against a live holder. Round 13 required 2 s of monotonic observation of an unchanged owner token on top of
the wall-clock verdict, but 2 s of an unchanged token does not show that the holder stopped running. With wall-clock skew above
`absoluteStaleMs` (1 h), a live critical section longer than 2 s was still stolen and the old holder's later write overwrote the new
holder's update (Astra round-13 review, HIGH; *demonstrated* by `test/a2a-worker-drain.test.mjs` with 3 s / 6 s holders). The current rule:

| Holder seen in `owner` | Reclaimed when |
|---|---|
| same host and pid namespace, **gone**: pid dead, zombie, previous boot id, or (Linux) a live pid whose `/proc/<pid>/stat` start time differs from the `st` recorded in the owner (a **reused pid**) | at once (no clock involved) |
| same host, **live** (pid alive, same boot, start time matches or unknown) | only after this process has watched the same owner token for `liveHolderStaleMs` (default 300000, the old `hardStaleMs`) of **monotonic** time. No wall-clock rule applies; `absoluteStaleMs` is ignored |
| **ownerless** dir (holder died between `mkdir` and its owner write) | wall age >= `ownerlessMs` (2 s) AND 2 s of monotonic observation of that same incarnation (inode + mtime). The count starts the first time the process sees it and is kept across `withLock` calls, so a caller with a 250 ms timeout builds it up over repeated calls. A new incarnation starts a new count |
| **another host**, or the same host in a **different PID namespace** (round 18) | unchanged: wall age >= `staleMs` (30 s) AND `observeMs` (2 s) of monotonic observation |

Round 18: lock owner and lease records carry `pidns` (Linux `readlink /proc/self/ns/pid`; `A2A_PIDNS_OVERRIDE` overrides it for tests, empty = unknown). `sameLocal(rec)` (`lib/a2a-inbox.mjs`) is true only for the same host AND the same namespace; only pid liveness, reuse and `st` reasoning needs it. Round 19/20: the previous-boot check (`deadByBoot(rec)` = `sameLocal(rec) && otherBoot(rec)`: same host, equal pid namespace and a different boot id) is evaluated first, so a lock or lease written in an earlier boot is reclaimed at once (also with a lease expiry in the future; `leaseState` reports it `dead`); a record without `pidns` (older build, or no `/proc`) counts as the same view. Round 19 applied the boot check regardless of the pid namespace; round 20 withdrew that, because two live kernels or containers can share a hostname and state dir, and a boot-id difference then proves nothing. A record whose `pidns` does not match ours falls to the cross-host rule (lock: 30 s wall age plus 2 s own observation; lease: wall expiry). Honest residual: a reboot combined with a clock rollback and a different `pidns` waits for wall expiry. Hostname plus boot id do not prove a shared PID namespace: two containers can both have a pid N with different start times, so pid liveness and `st` checks across namespaces would be meaningless. Leases (`acquireLease`, `leaseState`) use the same `sameLocal`. The `lock timeout` error text now names the holder (`held by pid <pid> on host <host> <pidns>, acquired <ISO>, age <N>s`).

A stuck steal guard (`<lock>.steal`, a stealer that died mid-steal) is removed after 5 s of wall age AND 5 s of monotonic observation of
that same guard (it was wall age only before). Leases use the same gone-holder test (`holderGone`: dead / zombie / other boot / reused pid)
and record `st` too. Tests: `test/a2a-core-races.test.mjs` §6, `test/a2a-inbox-lock.test.mjs`, `test/a2a-worker-drain.test.mjs` §1.

## Residual risks (documented, not fixed)

* Pid reuse on the SAME boot is detected only where `/proc` exists (Linux). Elsewhere (macOS), and for owner records written before round 15 (no `st`), a dead holder whose pid now belongs to an unrelated live process keeps a lock until a long-lived process (worker, daemon, bridge) has watched it for 5 min, or until that process exits. Short CLI callers time out (fail closed, retried) in the meantime. Leases: until `expires` + max(3 x ttl, 5 min) passes.
* `claimPid` in `lib/a2a-thread-runtime.mjs` (the outbox send claim) still reasons on host and boot only; it does not use the PID namespace (round 18 changed lock owner and lease records, not claims). A pid from another container on the same host/boot could look live (kept up to `CLAIM_HARD_MS`) or dead.
* A hung LIVE same-host lock holder is never stolen by a fresh short-lived CLI (it cannot accumulate the 5 min observation); the timeout error names the holder pid, host, namespace and age so the operator can inspect or kill it.
* The old and a new bridge can both run for up to 8 s after a lease steal (until the old one's next renewal); bridge lease renewal is still wall-clock based.
* Codex and the session adapter have no process proof at reconcile (they rely on `thread/read` and the delivery record).
* A thread send already on the wire cannot be recalled by an abort; the manifest stamp is refused instead.
* The macOS boot-id and `ps` start-token paths are covered by code reading and forced-fallback tests only (no real macOS run).
* Coordination handlers are idempotent but a crash between apply and seen can re-apply non-terminal fields (bids, progress).
* Hung-but-alive same-host lock holders block contenders until killed, or until a long-lived contender has watched them for 5 min (`liveHolderStaleMs`). A short-lived CLI never builds up 5 min, so it times out and fails closed. A process stopped (SIGSTOP / heavy swap) inside a critical section for more than 5 min while a long-lived contender watches can still be overtaken.
* Ownerless reclaim has a narrow check-then-rename window. A holder stuck for more than 2 s between `mkdir` and its owner write that writes the owner exactly between the stealer's re-check and its `rename` keeps running after its dir was moved away. This needs a >2 s stall at that exact instruction.
* `ThreadService.heal()` (`lib/a2a-thread-service.mjs`): a pass that hits a lock timeout still moves `_healSince` forward, but a reply pin whose repair failed transiently is kept in a bounded retry set (`_healRetry`, 1 s backoff, 60 tries, then it gives up and logs; the next full pass after a restart retries it) and is retried regardless of mtime. Entries are removed on success or give-up; the set is capped (256 as of round 17). Closes Astra round 13 MEDIUM #4.

## Checked and found sound (with the invariant)

* Spool/outbox/delivery/thread-store publication: tmp + fsync + `link`/`rename`, so a reader never sees a torn record and a duplicate never overwrites.
* Record claim, stage monotonicity, terminal stickiness: decided inside the record lock (sound as long as `withLock` holds — see F2).
* Daemon intake ordering: persist before marking seen or advancing the cursor; polls never overlap; hooks run on one serial chain.
* Worker drain/pump/thread-control: one promise chain each, coalesced kicks, record re-read before acting.
* Outbox claim protocol: token + heartbeat; finalize is conditional on the token; duplicate wire sends dedupe by envelope-id alias.
* Reply pin: create-once under the thread lock before any outbox write; recovery re-emits the same bytes.
* Manifest state, append-only thread index, placeholders (single writer), control coalescing, bridge delivery loop (single process under the lease).
* `upsert-pending` never changes an authorized/denied entry (decision inside the jq filter under the registry lock).

Reproduction scripts for the demonstrated findings were run from throw-away directories and are not kept in the repository; the regression tests listed above encode the cases.
