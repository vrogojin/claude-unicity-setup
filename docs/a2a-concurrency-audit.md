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

## Open (not fixed in this PR)

Ranked by estimated impact. None is a regression from PR #79; several were present before the threads work.

1. **Lease expiry does not fence the old worker** (`a2a-inbox.mjs` claim/lease, `a2a-worker.mjs` dispatch/settle) — *argued*. A stalled worker (or a forward clock step) resumes after another worker took the lease and dispatches or settles anyway. Fix: a generation token on claims, checked before dispatch and on every completion write.
2. **Recovery rewinds another live session's records** (`a2a-worker.mjs` `recover()`): enforce one worker per project, or persist claim ownership and recover only abandoned claims — *argued*.
3. **Automatic authorization can undo an owner's denial** (`agent-registry.sh`, the auto-authorize path reads then writes) — *argued*. Evaluate deny-stickiness inside the same locked mutation.
4. **Registry / team / remote-coord initializers run outside the lock** and can erase a concurrent first write; **most `_pflock … || true` callers still proceed unlocked after a timeout** (`agent-registry.sh`, `team-coord.sh`, `remote-coord.sh`) — *argued*. Propagate lock failure instead of continuing.
5. **Shell "create-once" queues** (`classify-inbound.sh`, `team-coord.sh`, `remote-coord.sh`) publish with an unconditional `mv`, so a racing producer can reset a processed record to `queued` — *argued*.
6. **Worker/daemon shutdown orphans in-flight children** (`claude -p`, daemon hooks): the restarted process may run a second turn or a second hook alongside the orphan — *argued*. Kill the child process group on shutdown or wait for the chain.
7. **Envelope alias check-then-link is not atomic** between the daemon and the worker's batch recovery: two records for one message (duplicate wake; the reply stays single thanks to the pin) — *argued*.
8. **Heal can resurrect an aborted own message**, and a partially created outbox can be claimed before creation fails (`a2a-thread-service.mjs` heal vs `_abortOwn`) — *argued*. Re-read `aborted` under the manifest lock; keep outboxes unclaimable until creation commits.
9. **Recovery ignores an already-queued reply**: a crash after `outboxPut` but before the `reply_queued` stamp can mark the record `ambiguous`; a crash between outbox `sent` and the `replied` stamp leaves `reply_queued` forever — *argued*.
10. **A tombstoned session answer makes requeue permanently dead** until the 7-day prune — *argued*. Requeue should clear the tombstone and reset the delivery.
11. **Receipt resend can overwrite a live outbox claim** (`a2a-thread-service.mjs` receipt timer vs CLI resend) — *argued*.
12. Smaller: daemon pid-file check-then-write and unconditional cleanup; poll cursor and seen-set written non-atomically under `/tmp`; backfill marker consumed before the poll succeeds; wall-clock expiries (30 s lock, 120 s outbox claim, 30 s bridge lease) misfire on suspend or clock steps; `team_beat` / `team_claim_coord` read the epoch outside the lock; the macOS `date -d` lease parse in `team-coord.sh` fails closed in the wrong direction; bridge pruning vs a worker retry; liveness checks across PID namespaces; power-loss durability of the duplicate-success paths.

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
