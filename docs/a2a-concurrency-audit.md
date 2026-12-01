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

## Residual risks (documented, not fixed)

* A dead holder whose pid was reused by an unrelated live process on the SAME boot keeps a lock/lease for up to an hour (the boot id covers reboots).
* The old and a new bridge can both run for up to 8 s after a lease steal (until the old one's next renewal); bridge lease renewal is still wall-clock based.
* Codex and the session adapter have no process proof at reconcile (they rely on `thread/read` and the delivery record).
* A thread send already on the wire cannot be recalled by an abort; the manifest stamp is refused instead.
* The macOS boot-id and `ps` start-token paths are covered by code reading and forced-fallback tests only (no real macOS run).
* Coordination handlers are idempotent but a crash between apply and seen can re-apply non-terminal fields (bids, progress).
* Hung-but-alive same-host lock/lease holders block their session until killed or the one-hour bound.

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
