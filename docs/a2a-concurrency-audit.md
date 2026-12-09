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
| Spool / worker | claim and lease **fencing** (per-claim token + lease generation; every completion write fenced; a stalled worker cannot dispatch or settle); recovery adopts only **abandoned** claims; stopping the worker kills the child **process group**; a quiet transcript is `ambiguous` unless the old process is proven gone, a crash before spawn re-dispatches (`procTracked`); a queued/sent reply is reconciled at recovery (never ambiguous, never retransmitted); envelope alias + record published atomically; durable duplicate paths; admit errors **hold** (capped at 10 -> `review`, doctor `thread_admit_errors`) instead of dispatching ungated; locks are not stolen from a live holder on age alone; lock/lease/claim files carry boot id, pid namespace and process start time, so a reused pid cannot block or be mistaken for a holder |
| Threads | `creating` outbox state: creation, abort and heal are serialized under the manifest lock, an aborted message is never resurrected or sent, no abort once any record committed; resend never overwrites a live claim; placeholder read-modify-write locked (and resolved on the `stored` path); outbound ledger written before an outbox is claimable; `sent` outboxes reconciled into manifests; claim expiry judged by age, host and boot; fsync of duplicate/creation paths |
| Bridge | requeue after a closed answer window; prune re-checks under the delivery lock and ages from last activity; `unregister` waits for the worker before rolling back; lease/status ownership; uncertain liveness fails safe |
| Daemon | create-once identity pidfile (pid + start token + generation), verified `stop`, locale/TZ-invariant start token; per-record hook lock, orphan handling and drain on shutdown; atomic cursor/seen with a previous generation; recoverable backfill `.taken` job with backoff; hard-link fallback |
| Registry / message state | deny-stickiness decided inside the locked mutation; initializers under the lock; every `agent-messages.json` writer takes the shared lock; `publish_once`; stamp failures propagate; a lock timeout is not counted against the classify budget |
| Coordination | fail-closed locks; initializers under the lock; no-replace queues; dedup + apply + seen-mark in one locked transaction (an event is seen only after its writes succeeded; poison events park after 5 attempts via `event-fail`); epoch fencing under the team lock, only the holder renews a lease; bash-only lease date arithmetic (no `date -d`) |
| Operations | `a2a-wake.sh disable` waits for the worker and restores `enabled` on failure; `daemon-session.sh` never starts unlocked and no longer leaks its lock fd to the daemon |

## Lock and lease staleness rule (canonical; `Inbox.withLock`, `acquireLease`, `leaseState`)

A clock is never evidence against a live holder: wall clocks of two processes can disagree (a forward step, suspend/resume), and an unchanged
owner token proves nothing about whether its holder still runs. Owner and lease records carry `host`, `boot`, `pidns` (Linux
`readlink /proc/self/ns/pid`; `A2A_PIDNS_OVERRIDE` for tests, empty = unknown) and `st` (process start time, Linux `/proc/<pid>/stat`).
`sameLocal(rec)` (`lib/a2a-inbox.mjs`) is true only for the same host AND the same boot id (or either unknown) AND the same pid
namespace (a record without `pidns` counts as the same view). **A boot-id difference is never proof of death by itself** (two kernels or
containers can share a hostname and state dir), so a record from another boot, namespace or host takes the cross-host rule.

| Holder seen in `owner` / lease | Reclaimed when |
|---|---|
| `sameLocal`, **gone**: pid dead, zombie, or (Linux) a live pid whose start time differs from the recorded `st` (a **reused pid**) | at once (no clock involved) |
| `sameLocal`, **live** | lock: only after this process has watched the same owner token for `liveHolderStaleMs` (300000) of **monotonic** time, no wall-clock rule; lease: only when overdue by max(3 x ttl, 5 min) |
| **ownerless** lock dir (holder died between `mkdir` and its owner write) | wall age >= `ownerlessMs` (2 s) AND 2 s of monotonic observation of that same incarnation (inode + mtime); the count starts the first time the process sees it and is kept across `withLock` calls, so a caller with a 250 ms timeout builds it up over repeated calls |
| **not `sameLocal`** (another host, boot or pid namespace) | lock: wall age >= `staleMs` (30 s) AND `observeMs` (2 s) of monotonic observation; lease: wall expiry |

The lock primitives (process identity, the lock-directory machinery, the steal guard) live in `lib/a2a-lock-core.mjs`, re-exported by `a2a-inbox.mjs`. **Removal is ownership-safe**: checking an owner and then unlinking or renaming the path is a race (the checker can be suspended after the check, the entry replaced by a successor, and the resumed checker then removes the successor's). So every removal first moves the entry with ONE atomic rename to a uniquely named grave (`takeAside`) and only then verifies what it moved (owner token, incarnation); a mismatch puts the entry back (a file with `link()`, never over an occupied path; a directory with `rename()` while the path is still free, one `lstat` wide because rename(2) has no no-replace mode for directories) and nothing is removed. This covers the stale-lock removal in `Inbox.withLock` (`removeStaleLock`), the guard release (`releaseStealGuard`), the guard reclaim (`reclaimGuard`) and the cleanup of a guard whose initialization failed. The steal guard is a directory holding an `owner` record (the acquirer's own token plus its process identity): release and reclaim verify THAT token on the grave (a releaser that cannot read its own owner file is identified by its own inode), a guard whose recorded same-host owner is gone is reclaimed at once, and a failed initialization removes only its own incarnation. Observation (`observeUnchanged`), the owner parser (`tokenOf`, an owner record without a string token is an ownerless lock) and the identity record (`identityRecord`) exist once. Deterministic coverage: `test/a2a-lock-core.test.mjs` (fault seam `_setLockFaultsForTest`: takeover between the check and the rename, takeover during release, init write/fsync failure). Mixed old/new code on one spool: `docs/a2a-upgrade.md` R22. A stuck steal guard (`<lock>.steal`, a stealer that died mid-steal) is reclaimed (`reclaimGuard`) once its AGE is at least 30 s AND this process has
observed that same guard incarnation unchanged for 5 s of monotonic time. AGE is the larger of its wall age (clamped at 0: an mtime in the future counts as
"now", so clock skew or a backward step never extends the block) and this process's monotonic observation of it, which is kept across `withLock` calls (a
sequence of short-timeout callers builds it up); so a dead stealer's guard blocks for at most 30 s of observation by one process. A guard owned by another
uid is never read, renamed or removed. The `lock timeout` error names the holder (`held by pid <pid> on host <host> <pidns>, acquired <ISO>, age <N>s`) followed
by what is known about it (`holder alive`, `holder NOT running`, or `liveness unknown` for another host); for a lock directory owned by another uid it says
that the holder was not inspected (live or crashed is unknown) and that it blocks until its owner releases it or the operator removes it (a2a-doctor:
`lock_foreign_owner` after 10 minutes). The outbox send
claim (`outboxStale` / `claimTtlMs`, `lib/a2a-thread-runtime.mjs`) follows the same principle and the same liveness rule: the claim records `claimPid`, host, boot and, on Linux, the process start time `claimSt`; it is reclaimable after `CLAIM_STALE_MS` (120 s) when `pidGone(pid, st)` (dead, zombie or reused pid), another host or boot (a pid there proves nothing), and after `CLAIM_HARD_MS` (1 h) of silence when its sender is a live process on this host and boot (also a claim without `claimSt`, as on macOS). Holds and rearms re-check the observed claim (token and `sendingAt`) inside the record lock (`sameClaim`). Tests:
`test/a2a-core-races.test.mjs` section 6, `test/a2a-inbox-lock.test.mjs`, `test/a2a-worker-drain.test.mjs` section 1.

## Residual risks (documented, not fixed)

* Pid reuse on the SAME boot is detected only where `/proc` exists (Linux). Elsewhere (macOS), and for owner records without `st`, a dead holder whose pid now belongs to an unrelated live process keeps a lock until a long-lived process (worker, daemon, bridge) has watched it for 5 min, or until that process exits. Short CLI callers time out (fail closed, retried) in the meantime. Leases: until `expires` + max(3 x ttl, 5 min) passes.
* The outbox send claim (`claimPid`, `lib/a2a-thread-runtime.mjs`) judges a sender by host, boot and pid only, not the PID namespace: a pid from another container on the same host and boot could look live (claim kept up to `CLAIM_HARD_MS`) or dead. Without `/proc` (macOS) there is no `claimSt`, so a reused pid also counts as live.
* A hung LIVE same-host lock holder is never stolen by a fresh short-lived CLI (it cannot accumulate the 5 min observation); the timeout error names the holder pid, host, namespace and age so the operator can inspect or kill it.
* The old and a new bridge can both run for up to 8 s after a lease steal (until the old one's next renewal); bridge lease renewal is still wall-clock based.
* Codex and the session adapter have no process proof at reconcile (they rely on `thread/read` and the delivery record).
* A thread send already on the wire cannot be recalled by an abort; the manifest stamp is refused instead.
* The macOS boot-id and `ps` start-token paths are covered by code reading and forced-fallback tests only (no real macOS run).
* Coordination handlers are idempotent but a crash between apply and seen can re-apply non-terminal fields (bids, progress).
* Hung-but-alive same-host lock holders block contenders until killed, or until a long-lived contender has watched them for 5 min (`liveHolderStaleMs`). A short-lived CLI never builds up 5 min, so it times out and fails closed. A process stopped (SIGSTOP / heavy swap) inside a critical section for more than 5 min while a long-lived contender watches can still be overtaken.
* Ownerless reclaim has a narrow check-then-rename window. A holder stuck for more than 2 s between `mkdir` and its owner write that writes the owner exactly between the stealer's re-check and its `rename` keeps running after its dir was moved away. This needs a >2 s stall at that exact instruction.
* `ThreadService.heal()` (`lib/a2a-thread-service.mjs`): a pass that hits a lock timeout still moves `_healSince` forward; the bounded retry set that rescues such pins is described in [`a2a-threads.md`](a2a-threads.md#operational-notes).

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

## Async file lock (`lib/a2a-file-lock.mjs`, Codex Desktop per-thread look-then-send)

`Inbox.withLock` is synchronous; a section that awaits uses the file lock. Same rules (owner token + process identity, no wall-clock evidence, serialized steal re-verified under the shared guard) plus a FENCE, because a holder can be suspended after it passed a check:

* the holder heartbeats the lock's mtime; a heartbeat that fails, finds the lock gone or not ours, or fires `staleMs` or more after the previous one marks the lock lost for good (`assertHeld()` throws, `held()` is false);
* a stealer re-checks, under the guard, that the lock is the very incarnation it judged stale (same token, inode and mtime: a heartbeat since the verdict means alive), removes it with the shared ownership-safe `takeAside` (the grave must hold the judged token, else it is restored with `link()`, never over a path); release is the same removal, so a releaser suspended after its last check cannot remove a successor's lock;
* the adapter re-verifies ownership immediately before every pre-send record write (after the temp file is durable, before the rename) and again right before the send, in the same tick the frame leaves; a post-send outcome is still recorded even if the lock was lost (losing evidence is worse) but only as `putOutcome`: it replaces the record only while that is still this attempt's own `intent`, otherwise only stronger evidence replaces it (accepted > ambiguous > intent > rejected), so a late timeout never erases a successor's `accepted`;
* durations are finite and within range (`waitMs` 0..24 h, `staleMs` 100 ms..24 h, `ownerlessMs` 50 ms..24 h; the adapter caps its step durations at 30 min so the derived defaults stay valid); every wait yields to the event loop.

Residual: a process suspended between the last `held()` and the instruction that puts the frame on the socket is not preventable in user space; the window is one synchronous tick, and the successor still needs the lock stale for `lockStaleMs` plus the intent grace period and two looks before it may resend. Operator actions (`clearAmbiguous`, `retract`) take no lock; `clearAmbiguous` therefore refuses an `intent` younger than `lockStaleMs` (a submit that holds the lock may still be sending). Tests: `test/a2a-file-lock.test.mjs` (real child processes: concurrent steals including a dead stealer's guard, a SIGSTOPped holder), `test/a2a-codex-desktop.test.mjs`.
