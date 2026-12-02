# Changelog

## 1.1.0 — A2A: durable intake, wake, bridge, threads (2026-12)

Upgrade with **[`docs/a2a-upgrade.md`](docs/a2a-upgrade.md)**: snapshot, stop every supervisor/worker/daemon, pull, `setup.sh`, verify,
restart. Read its risk register first. A bare `git pull && ./setup.sh` on a live host is not enough. Check which release a clone is
with `node lib/a2a-doctor.mjs --project <dir>` (`version:` line) or `package.json`.

### New (all opt-in beyond durable intake)

* **Durable intake** (always on after the upgrade). Every inbound DM is saved to an fsync'd spool (`.claude/agent/a2a/`) before it is
  acknowledged; hooks fail loudly instead of silently dropping; identical-text messages stay distinct. `a2a-doctor` reports health.
* **Wake worker** (Claude or Codex harness): an authorized peer's DM runs a real headless turn in a dedicated workspace and sends the
  correlated, relay-confirmed reply. Authorization, capabilities and tool permissions are never widened.
* **Per-host bridge** (interactive Claude sessions): an authorized DM wakes the session you work in, even when idle, through a
  throw-away helper turn that only sends a short pointer (it never sees message text). One bridge per host.
* **Threads** (`a2a-thread/1`, multi-party, causally ordered): thread id and topic, signed messages with parent references and
  timestamps, gap detection, recovery from the relay and from the sender, resend, branch and merge. The agent prompt now shows
  message times, the thread rules and a legacy-message upgrade request. Protocol and guide: [`docs/a2a-threads.md`](docs/a2a-threads.md).
  **Once enabled, every message an agent sends must belong to a thread and reference what it answers.**
* `a2a dm <peer> -` reads the message from stdin (it used to send a literal `-`). The confirmation shows the event id; it does not query
  the relay, so it reads "submitted, relay not confirmed" and cannot confirm the recipient's inbox (#80).
* Release marker: `package.json` version, shown by `a2a-doctor`.

### Hardening

* Two independent race audits (Fable 5.2 and Astra) plus Opus reviews: every finding fixed with a regression test
  ([`docs/a2a-concurrency-audit.md`](docs/a2a-concurrency-audit.md): fixed, residual risks, items found sound). Highlights: claim/lease
  fencing, abandoned-work-only recovery, process-group cleanup, atomic dedup, thread create/abort/heal under one lock, daemon identity
  pidfile with a verified `stop`, atomic cursor with a previous generation, deny-stickiness inside the locked registry mutation,
  fail-closed locks, epoch fencing for team leases.
* **Shell locks no longer use `mkdir`**: on uutils coreutils (default on Ubuntu 25.10+) concurrent `mkdir`s of one path can all
  succeed. Where `flock(1)` is absent (macOS) the lock is an exclusive-create file made with bash noclobber (bash 3.2 safe); Linux uses `flock`.
* `setup.sh` snapshots and restores `identity.json`, `config.json`, `daemon.json` and `agent-registry.json` around its framework copy,
  so a stray file in a clone can never overwrite a project's peer grants (#82).
* The classifier handles large backlogs: stamps go through a file (no 128 KB argument limit), messages are processed newest first
  within a time budget, and a spent budget is not an error (#83).
* **Security: a peer can no longer get authorized under someone else's identity.** Strings a peer chooses (the npub, name or `from` it
  claims) used to take part in resolving owner commands and outbound targets (present since the first registry release). Now an npub or a
  64-hex key resolves by key only, a hex prefix is matched against keys before any name, a pending entry whose normalised name equals a
  verified entry's label is flagged `impersonationSuspect` and cannot be authorized by name, outbound `--to <name>` resolves only to
  authorized entries, and every npub shown or used is derived from the entry's key (old registries keep stale claimed text, which is
  now ignored). Names and intros stored for unknown senders are length-capped.
* **Security: team coordination no longer trusts the identity a peer claims.** The sender of every team/consult verb is the transport key
  (the registry derives the npub from it), never `fromNpub`/`holderNpub`/`coordinatorNpub`. A lease must be claimed by its own sender,
  expire within 30 days and can be renewed only by its holder; a takeover is accepted only after the current lease expired. Snapshots,
  cfp/award/accept/reject are accepted only from the current coordinator, progress/result only from the task's assignee; a snapshot can
  never create or change a task assigned to us. Every peer-fed jq program uses `--arg`/`--argjson` (a crafted `task.award` could run
  arbitrary jq and read environment variables).
* **Free real-time conversation is guaranteed.** Two authorized agents can exchange up to 10 messages per minute per direction (tested at
  20/min per direction for 30 virtual minutes with branching threads, bursts of 60/min, and 300+ threads with one peer) with nothing
  throttled, flagged, struck or dropped: every limiter has 3x or more headroom for authorized peers and keeps its tight value for
  unauthorized senders (the table is in [`docs/a2a-threads.md`](docs/a2a-threads.md) section 7.4a). The worker's per-peer wake rate default is
  60 turns/min (it defers, never drops), the thread-per-peer cap counts the last 30 days instead of a lifetime, and authorized peers, the
  owner and our own key are exempt from the unauthorized-sender spool quota.
* **Security: team membership and failover.** Team membership keys come only from transport identities. A coordinator's roster is adopted only
  while its lease is valid, and an award enrols its winner only while the awarding coordinator's lease is valid (teams created before this
  release count their legacy roster and task assignees). A lease claim, result or progress from a not-yet-member is held (50 events, 5 per
  sender, 7 days; a dissolved team holds nothing) and replayed on the same membership rule after re-checking that the sender is still
  authorized in our registry with the verb's capability, so a denied or revoked sender is dropped. Only canonical-key roster tokens are adopted. An award from a coordinator whose lease lapsed is not applied for a third party. Broadcast verbs go only to roster peers
  authorized by exact key in our own registry (a registry that fails `registry-ok` sends nothing and is retryable; one failing recipient no longer fails a broadcast another recipient got); directed and coordinator-bound sends are unchanged.
  Takeover by a member after expiry works but is manual (`claim-coord`); the new coordinator accepts results for its predecessor's awards.
  Team events are deduplicated by (sender key, envelope id). Progress/result are accepted only from the task's assignee. Bids must be plain
  numbers 0..1000000 (a bad score used to count as 0) and auto-award considers members only; awarding a non-member needs
  `award --winner-npub`. Members are only added, never removed (no revoke verb yet).
* **Pending-cap holds are actionable.** `a2a-doctor` reports `pending_cap_held` (full public key and count per held sender, never bodies);
  `agent-registry.sh held` lists them, `authorize <pubkey>` re-evaluates their held messages (`requeue-held <pubkey>` does it alone), and a reserved
  slice of the pending list (`AR_PENDING_RESERVE`, `AR_PENDING_RESERVE_MIN_AGE`) reduces, but does not eliminate, the chance that a flood displaces a genuine
  new contact. The commands work from any shell (the project is derived from the registry location).
* Thread limits check authorization from one registry snapshot per 10 s (a hostile author count no longer stalls the worker; a large
  registry or a failing refresh keeps the last good snapshot for up to 10 minutes), the thread send check fails closed on a registry read failure, and the 30-day thread window counts our receipt time,
  not the sender's signed timestamp.
* **Security: the outbound content guard fails closed, everywhere.** `team_emit`, `a2a.sh dm` and `rc_emit` piped the guard into
  `jq … || echo pass`; under `pipefail` a quarantine verdict (exit 10) became "quarantine\npass" and the flagged message was SENT. One
  rule now applies to every sender: a send is allowed only when the guard exits 0 and prints exactly one `{"decision":"pass"}` line (a
  crash, empty/multi-line/malformed output or a quarantine blocks; a missing guard blocks only when SIF is enabled and required; a
  disabled or unconfigured guard still passes, so fresh installs are unchanged). **Thread sends (`a2a-send --new-thread/--thread`,
  CLI resend, worker `thread-msg`) and plain `a2a-send` were never screened and now are**; a blocked message is held as
  `content_guard_quarantine` (visible in `a2a-doctor`, never silently dropped). The guard itself no longer treats an HTTP error, an empty
  or verdict-less body as "clean" (an error goes through `sif.required`), keeps its request/token/response files in a private 0700
  directory removed on every exit path (the request, which holds the full body, used to be world-readable), and sends the bearer token
  in a curl config file so it works with any curl (older curl silently dropped the `-H @file` header and failed open).
* **Security: ticket secrets stay off process argv** (v1 issue/redeem payloads, the self-test, remote-coord envelopes use the
  environment); redeem with `--ticket-file`. `ticket.sh` works without GNU `sha256sum`/`basenc` (stock macOS).
* **Team coordination (round 11):** target-bearing verbs (`task.award`, `task.result_accept/reject`) exit 4 when the named target was not
  reached, even if other members received them; `get-authorized` selects and returns from one registry read and returns only
  `authorized` entries; registry READ errors are distinct from negative answers (exit 5, `status --strict`), so broadcasts return 3 and
  held events are kept; snapshot and award roster adoption takes canonical keys only. Thread registry snapshots are age-capped (10 min)
  on every access, and a registry read failure holds a send as `registry_unavailable` (re-armed by `a2a-thread.sh resend`).
* **Outbound guard, round 12:** a blocked plain `a2a-send` message is created directly as `held` (never visible as `pending`); the worker pump also
  screens `plain-msg`. The guard's deadline is `max(sif.timeout_ms, 4000) + 2000` ms (it was a fixed 15 s) and a deadline expiry follows
  `sif.required` (block when required, otherwise send with a logged warning); the worker uses a non-blocking check and yields between
  records, so a slow guard no longer freezes wake handling for other peers. The guard answer must be exactly one JSON object with typed
  verdict fields: a stream of documents, a wrong type or an unrecognised value is a guard error (previously several such answers were read
  as "clean" even with `sif.required`). Thread recovery batches (`a2a.thread.batch`, which carry full message envelopes) are screened per
  requester: a message the guard blocks for a requester, or whose copy for it is held, is omitted from its batch. Authorization holds are
  compare-and-set and can no longer overwrite a `content_guard_quarantine`; `a2a-thread.sh release <outboxId> --reviewed` re-screens a
  quarantined message and re-arms it only if the guard passes. Team: the guard parser requires one document with one `decision`;
  `reject-result` keeps the owner so a retried reject still exits 4; a registry read error aborts nametag resolution instead of falling back
  to the network; `get-authorized`/`has-cap` validate and query one registry snapshot (read error, empty file, directory, broken symlink,
  invalid JSON => exit 5). Stray sif-guard private directories left by a killed process are swept after 60 minutes. Ticket base64url decoding
  is identical with and without GNU `basenc`; the documented `redeem --ticket-file` snippet is fixed.
* **Fixed a lost-reply race (found by the end-to-end soak under load):** `Inbox.withLock` judged a lock stale by the clock alone, so a live
  holder's lock could be stolen (after a forward clock jump, or any skew between processes), and a late no-op write then overwrote a
  reply's `replied` stamp, leaving the record in `reply_queued` although the reply had been sent. **Lock staleness rule (final):** a lock held by
  a live process on the same host and boot is never taken on clock evidence; it is reclaimed only after 5 minutes of unchanged monotonic
  observation (`liveHolderStaleMs`). A dead, zombie, previous-boot or (on Linux, via the recorded process start time) reused-pid holder is
  reclaimed at once; an ownerless lock after 2 s of observation of that same lock directory (counted across calls); another host's lock after
  30 s of wall age plus 2 s of observation. A failed steal re-check backs off instead of spinning, and the worker keeps and retries a failed
  `replied` stamp instead of discarding it.
* **Outbound guard circuit breaker:** after a guard deadline expiry or spawn failure further checks short-circuit for 30 s
  (`A2A_GUARD_BREAKER_SEC`, 0 disables; `sif.required` => re-armable hold `guard_unavailable`, otherwise fail-open with one warning per
  window; one half-open probe afterwards). A thread recovery serve call tolerates at most 2 guard deadline expirations and omits the
  rest; the synchronous check kills the guard's whole process group. A plain `a2a-send` blocked by a guard outage is held as
  `guard_unavailable` (send again later), not as a content quarantine.
* **Guard outage vs quarantine, round 14:** a guard outage (`sif-guard.sh` exit 10 with `status:"error-failclosed"`: server down, 5xx, timeout,
  malformed answer under `sif.required`) is `guard_unavailable` on every send path, never `content_guard_quarantine`. The worker no longer holds
  or stages `review` on an outage: it defers the reply (retry after the breaker window, bounded by `maxGuardDeferrals`, default 20, then a
  re-armable `guard_unavailable` hold), so replies recover without manual action; only a genuine quarantine holds and stages `review`. A verdict
  with duplicate top-level `decision` keys no longer passes (node and `a2a.sh`). The `replied` stamp retry is capped (20 attempts, exponential
  backoff). Thread recovery serving is bounded: no screening cost when the guard is not enabled, only entries that fit a batch are screened
  (examination is windowed at 4x the batch capacity and a truncated answer carries a continuation cursor; see Rounds 19 and 20 for the final rules), clean verdicts are cached per message and requester for 10 minutes, each serve call has a 1500 ms guard
  wall-time budget, and a requester that exhausts it is served only cached verdicts for 30 s. Team: `rejectedOwnerNpub` is honoured only while
  the task is in `todo`/`rejected` and is cleared by a new award, a cfp, or a snapshot that assigns the task.
* **Round 15:** the guard-answer check in the shell paths (`a2a.sh`, team and remote coordination) also requires the single line to equal its own
  compact re-serialization, so duplicate keys with nested values are blocked (guards must print compact one-line JSON, as `sif-guard.sh` does); an
  empty verdict string is a guard error; the stale sif-guard directory sweep works with a symlinked `TMPDIR`; a hex-addressed target no longer
  makes a successful team delivery return exit 4. The thread heal pass keeps reply pins whose repair failed transiently in a bounded retry set;
  `a2a-thread.sh release --reviewed` re-arms the manifest recipient inside the outbox record lock as a compare-and-set (a concurrent
  re-quarantine can no longer be overwritten); a stopped worker, or one that lost its lease, never holds, claims or sends after an asynchronous
  guard verdict.
* **Round 17:** the outbound-guard deferral (round 14) also covers a stale `sending` outbox record: it is converted to `pending` with a counted
  deferral instead of being left behind; `guardDeferrals` resets when a record is re-armed, so a re-armed record gets a fresh budget. `a2a-doctor`
  gains a row for records held as, or deferred by, `guard_unavailable`. The thread heal retry set is bounded (256 entries; 60 tries each) and the
  `_serve` guard log lines are rate-limited (1 per 30 s per reason). Docs corrected: guard duplicate-key handling (node: exactly one top-level
  `decision`; shell: canonical compact form), `guardEnabled` (sif enabled AND (required OR script present)), lock/claim staleness constants
  (`liveHolderStaleMs` 5 min, claim 120 s / 1 h), the heal retry description, the suite count (45 `test/*.test.*` files + 1 hook test), and a
  `guard_unavailable` troubleshooting row.
* **Round 20:** corrects round 19. `deadByBoot(rec)` is `sameLocal(rec) && otherBoot(rec)`: a boot-id difference proves a holder dead only when
  the hostname matches and the pid namespaces are equal (an old record without `pidns` counts as the same view); a record whose `pidns` we cannot
  match falls to the cross-host rule (lock: 30 s wall plus 2 s own observation; lease: wall expiry). This replaces the round-19 statement that
  the boot check ignores the namespace; residual: reboot plus clock rollback plus a different `pidns` waits for wall expiry. Recovery serving
  (no wire change): a truncated answer is always continuable (when the first examined entry is a temporary skip, the cursor is the last packed
  entry; otherwise it never passes the first temporary skip), the cursor no longer hides entries named exactly in `want`, and leading temporary
  skips that nothing wants are re-served only on a later cursorless sync. After a deferral the requester's follow-up cursor is the cursor of the
  request being answered (or none). The temporary-hold index covers the outbox `msgId` and the signed reply id; a held own message is checked
  before the left-the-building test, an unreadable outbox counts as a temporary hold, and the hold set is built once per serve call. A cached
  quarantine verdict is a permanent skip (content verdict; a cursorless sync re-serves it after the 10 min cache expiry), not recoverable by
  continuation. Walk bounds: every examined entry counts toward `WINDOW`; at `WINDOW` the walk stops if something is packed or a temporary drop
  was seen; with nothing packed it stops at the first temporary drop for a cooling or budget-exhausted requester; `MAX_EXAMINE` (20000) bounds
  only a run of consecutive permanent skips (one rate-limited 'hard stall' log line; documented hard stall: the answer is `nothing_to_send`).
  Worker: the pump does one outbox scan per run (`scheduleOutbox` reuses its due times) and `outboxScan()` caches terminal records by
  mtime/inode/size; watcher events coalesce into one trailing `kickOutboxIfAny()` kick (250 ms, at least 1000 ms apart) while the sweep timer
  keeps its cadence and forces a kick (this replaces "every watcher tick pumps"). If the manifest lock times out while applying a hold, nothing
  is held: `sendOutboxRecord` returns `hold_lock_timeout` (`retryAfterMs` 5000), the CLI prints `NOT SENT ... retried in ~5s` and exits 2, and
  the worker re-arms the claim to `pending` (`holdRetries`, claim-token fenced), never stamping `review`; retries are not capped. The `release`
  comment now states the lock order (`mf-<mid>`, then the outbox lock). The doctor test runs the real doctor; test seams `holdTestSeam.lockTimeoutMs`
  and `obStats`.
* **Round 19:** reverses part of round 18. There is no cursor-only batch: `messages: []` is rejected as `bad_messages` again, and the wire
  protocol of 1.1.0 is unchanged from the round-14 baseline. Recovery serving examines the closure in order with `WINDOW` = batch capacity x 4
  (1280 by default); past it the walk stops once it has batch material (continuation cursor on the last part), and while nothing is servable it
  keeps walking up to `MAX_EXAMINE` = 20000 entries, then answers `nothing_to_send` (logged once per 30 s as `examine_cap`). Permanent skips
  (redacted, missing, unparsable, oversize, cached quarantine verdict, a manifest hold outside `TEMP_HOLDS`) cost no guard call and never block
  the cursor; temporary skips (guard budget, cooldown, outage or uncached non-quarantine deny, an own message not yet relay-accepted, a hold with
  `registry_unavailable`, `guard_unavailable` or `recipient_not_authorized`) freeze the cursor at the last entry before them so the requester
  re-examines them. Residual: a never-resolving temporary skip stalls the cursor behind it. The previous-boot check (`deadByBoot`: same host,
  different boot id) applied regardless of the PID namespace (superseded in round 20: it now needs the same namespace too), so such lock and lease holders were reclaimed at once; pid liveness and reuse
  reasoning needs the same host and namespace. The worker's sweep and (superseded in round 20: coalesced and debounced) every inbox-watch tick pump the outbox when a `pending` or `sending`
  record exists, so `a2a-thread.sh resend <id>` on an idle worker sends within one sweep; the worker pump claims with `requireDue` and refuses a
  record whose `nextAttemptAt` is in the future (CLI paths keep claim-now). `holdContentGuard` and `holdUnauthorized` apply the outbox hold and
  the manifest `held` under the manifest lock `mf-<mid>` and then the outbox lock, the order `release --reviewed` uses, closing the
  hold-versus-release race. `resend <msg-id>` filters to held `guard_unavailable` records before the ambiguity check, plain-msg sends write the
  same outbound-ledger stages as thread-msg, `a2a-send` points to `a2a-thread.sh resend <id>`, worker finalisation deletes `guardDeferrals`
  (and clears `lastError: guard_unavailable` on success), and the doctor's `deferring` count covers pending records only.
* **Round 18:** the outbound guard marks a `pass` whose JSON status is `error-failopen` as `failopen:true` and the thread serve path never
  caches it. A missing guard script with `sif.required` (`guard_missing_required`) is now an outage (`unavailable:true`): deferred, then a
  re-armable `guard_unavailable` hold, never a content quarantine or terminal `review`. New `a2a-thread.sh resend <outbox-id-or-msg-id>`
  re-arms an exhausted `guard_unavailable` hold on a plain reply or message (compare-and-set; exit 2 other state, 3 unknown id; hex prefix of
  at least 6). Every hold increments `holdGen` on the outbox record and `release --reviewed` refuses if it changed since the re-screen. Lock
  owner and lease records carry the PID namespace (`pidns`); a holder in a foreign namespace is judged like a cross-host one (30 s wall plus 2 s
  monotonic), old records keep host-only behaviour; the outbox send claim (`claimPid`) still uses host and boot only (residual). The lock
  timeout error names the holder (`held by pid <pid> on host <host> <pidns>, acquired <ISO>, age <N>s`); a hung live same-host holder is never
  stolen by a short-lived CLI, so the operator inspects or kills the named pid.
* **Security: relay events are signature-checked.** Group events (and nametag/profile lookups) were accepted without verifying their id or
  Schnorr signature, so a malicious relay could forge an authorized peer's message. Every raw event is now verified (NIP-01 id + BIP-340);
  forged ones are dropped and counted (`invalid_events`).
* **Security: the content guard (SIF) can no longer be bypassed by padding.** The request was passed to `curl` as one argument, so ~11 KB of
  control characters made it fail open; it is now sent from a file.
* **Intake no longer has message-size cliffs.** No message- or list-sized value goes through `jq`/bash command-line arguments any more
  (a single 25 KB message of control characters used to fail intake permanently; ~230 unknown senders silently froze the owner's pending
  list; ~7 large DMs broke the polling fallback). The unclassified backlog the legacy state file carries is capped (500, oldest overflow
  is stamped `overflow` and stays in the durable spool). The stamp pass is linear. Measured: 3000 messages x 20 KB (61 MB) runs in ~30 s
  per hook, under the daemon's 60 s timeout. The backlog cap never overflows owner/priority messages or messages from authorized senders;
  an overflowed message is staged `review` (reason `state_backlog_overflow`) in the ledger so `a2a-doctor` shows it, and a re-delivered
  one is re-evaluated. (The polling fallback has no spool, so overflowed stranger messages there are logged and not recoverable.)
* **Bounded growth under hostile traffic:** the registry keeps at most 500 pending entries (never an authorized/denied entry); only entries older than a day (`AR_PENDING_MIN_AGE`) are evicted, flagged impersonators first, and when the list is full of fresh entries a new contact is held out of the list and recorded in the ledger as `review` / `pending_cap_full` (visible in `a2a-doctor`);
  the spool redacts `skipped`/`denied`/`failed` records after 7 days and `review`/`quarantined` after 14, stores each body once, and keeps
  a per-sender quota for unauthorized senders (200 full records, then body-less skeletons); `a2a-doctor` streams the spool (flat memory) and
  reports `spool_unauth_quota` / `spool_bytes`. Tunables: `AR_MAX_PENDING`, `A2A_SPOOL_REDACT_DAYS`, `A2A_UNAUTH_PER_SENDER`,
  `A2A_UNAUTH_SKELETON_MAX`, `A2A_SPOOL_WARN_MB`, `AR_PENDING_MIN_AGE`. A record now takes about as much disk as its body (~1x).
* **macOS:** ticket redemption computed an empty expiry (GNU `date -d`, python3 fallback) and denied every ticket as "expired" on a Mac without
  Xcode tools; `steelman-plan.sh` used GNU `stat -c`. Both are portable now. CI installs the npm dependencies (the suites need the SDK).
* `setup.sh` restores the agent state files and removes its secret-bearing snapshot on **any** exit, including a failed copy; it refuses jq < 1.6.
* `a2a-wake.sh disable` fails closed (exit 3, `enabled` restored) when it cannot verify that the pid it would stop is the worker.

### Behaviour changes to know about

* A registry write that cannot get its lock **fails with exit 75** instead of proceeding unlocked.
* A `denied` peer is never re-authorized by an automatic path; only `authorize --owner` does.
* A classifier stamp failure is retried (the message stays unclassified) instead of being marked classified.
* A team lease is renewed only by its holder; claiming over a still-valid lease is refused; a lease expiry more than 30 days ahead is rejected. Team snapshots/awards from anyone but the coordinator are ignored.
* `deny`/`authorize`/`set-name` by a NAME that more than one entry claims is refused (use the public key); the pending list shows full keys. An event is marked seen only after its
  writes succeeded; a poison event is parked after 5 attempts (`event-fail`).
* `a2a-wake.sh disable` waits up to 30 s for the worker and exits 3 (restoring `enabled`) if it does not stop.
* A crashed turn with no process proof is `ambiguous` (operator decision) unless the build proved it never spawned.
* With threads enabled, `a2a-send` refuses plain messages unless `--legacy`.
* **A wake worker's workspace may not be `/`, your home directory, the project, an ancestor of the project, a directory that is or
  sits inside another project, or one that CONTAINS another project (bounded scan, depth 4)** (a dedicated directory such as `~/a2a-workspaces/<name>` is what the docs always asked for). A worker
  whose existing config violates this reports `wake_config_invalid` and does not start until you point it at a dedicated directory.
* The worker CLI refuses an unknown command (exit 64) instead of starting a worker, and `a2a-wake.sh enable` refuses (exit 2) when the lib is older than the hooks.
* `setup.sh`'s state guard also protects `a2a-wake.json`; the settings merge still re-adds template permissions you had removed (risk R17).
* The daemon pidfile now carries a process identity (line 1 is still the pid); the daemon's `stop` verifies it.

### Compatibility

* Wire formats: envelope `a2a:1` (unchanged), thread header `a2a-thread/1` (an optional superset: legacy peers ignore it and keep
  exchanging plain messages). Node >= 20; bash 3.2 and BSD userland (macOS); Linux. Windows is not supported.
* Tested harnesses: claude 2.1.322, **codex-cli 0.163.0** (pinned; a different version reports `adapter_not_ready` until re-verified).
* Downgrading: stop everything first and read risks R8/R9 of the upgrade document (new `creating` outbox state, record fields, lock
  files).

### Not included yet

* Interactive Codex sessions, Codex Desktop and the Dots agent cannot be woken (headless Codex works).
  Plan and acceptance criteria: [`docs/a2a-codex-handoff.md`](docs/a2a-codex-handoff.md).
* Names are compared after ASCII lowercasing only: a Unicode look-alike of a teammate's name is a different (pending) name and is not
  flagged; always authorize and deny by public key. A name claimed by more than one entry is refused by `deny`/`authorize`/`set-name`.
* Residual risks (reused pid on the same boot, wall-clock bridge lease renewal, macOS-only paths covered by forced-fallback tests only):
  see the audit document.

### Verification at release

See "Release verification" in [`docs/a2a-upgrade.md`](docs/a2a-upgrade.md#release-verification-110): hermetic suites on Ubuntu and emulated macOS CI, four
real-relay live checks with real Claude and Codex, and a verbatim run of the upgrade procedure on a real project.
