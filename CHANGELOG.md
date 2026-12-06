# Changelog

## Unreleased

* **A2A identity profiles, review round 24 - lock/sweep/prune/doctor fixes** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md) "Review round 24", [`docs/a2a-bridge.md`](docs/a2a-bridge.md)): lock paths, graves and steal guards are lstat-checked before any descent (a planted `x.lock -> /outside` symlink loses only the link, `/outside/owner` is never unlinked); a stale non-empty steal guard is parked as a grave (empty graves bounded, oldest first); a symlink AT the operator-chosen bridge directory is resolved once with realpath (symlinks below it stay refused, refusal messages say what to do); a missing project root is `absent` (prune drops the record without re-creating the project tree); the debris sweep keeps a retained directory stream per directory instead of a skip count (no hidden tail behind persistent entries); prune fsyncs every affected canonical directory before a give-up drop and keeps the first-failure time in memory (the 24 h abandonment fires even when the record cannot be rewritten); `a2a-doctor` validates the status documents, flags only recent events and reports a dead process's status as `stale status`; lock leftovers appear in worker/bridge status. Test `test/a2a-round25.test.mjs`.
* **A2A identity profiles, review round 23 - cheap local hardening + threat model** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md) "Threat model and known residuals", [`docs/TECH-DEBT.md`](docs/TECH-DEBT.md)): the A2A state under `.claude/agent/a2a` is NOT a security boundary against a hostile same-user session (the sandbox has no read deny-list, so such a session can read `identity.json` and already impersonate the agent); the hardening defends against accidents, stale/forged files and static symlink planting only. Fixed: `Inbox.withLock` removes lock dirs by unlinking `owner` + `rmdir` (never recursive; leftovers parked and reported); the debris sweep gives every directory its own delete quota and budget share with a rotating start, bounds the cursor skip and checks the deadline inside the traversal, keeps refused sub-directories in their own bounded set and re-evaluates replaced entries; prune reserves half of each pass for fresh records (busy retries back off and rotate) and never drops a record while a directory fsync fails (bounded by a 24 h give-up, reported `abandoned`), quarantine fsync failures included; `safeDebrisDir` checks the trusted root itself (lstat + realpath) and the canonical answers/prompts directories are lstat-checked before exact-name unlinks; the macOS/Windows fallback re-verifies before every rename and between migration ticks; refusals, persist errors and sweep counts are surfaced in `worker-status.json` / `bridge-status.json` and `a2a-doctor` (`debris_refused`, `bridge_prune_errors`, `bridge_unsafe_dirs`); `O_NOFOLLOW` on the worker-status temp, the `managed-by-service` marker and the thread index append. Deferred items (handle-anchored walk, swapped parents, hardlinks, remaining unrestricted writes, moving worker state out of the session tree) are in the tech-debt register. Test `test/a2a-round24.test.mjs`.
* **A2A identity profiles, review round 22 - debris hardening** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): SECURITY - the worker followed a symlink planted by the sandboxed session (`session-answers/.quarantine -> ~/anything`) and deleted files outside the project. Every debris directory is now opened through one gate, `safeDebrisDir` (`lib/a2a-safe-dir.mjs`): a real directory (never a symlink, parents below the state root too), owned by the user, not group/world-writable, opened `O_NOFOLLOW` and dev/ino-checked, with the handle-based operations going through `/proc/self/fd` on Linux (path-based canonical operations are not anchored: see round 23); used by the sweep, the legacy migration, `stageFile`, the quarantine writers, prune and the thread store's tmp sweep (sibling). No recursive delete in the sweep, prune or thread tmp sweep (only non-directories are unlinked; the Inbox lock directories followed in round 23). Progress: prune handles records one at a time from a rotating cursor and skips busy locks; the sweep has a per-directory rotating cursor and backs off undeletable entries; the legacy migration reads whole directories in bounded steps across timer ticks; the signature includes inode + ctime and is re-checked before the unlink; pruneAttempts persistence errors are reported and counted; directory fsync before the record unlink; quarantine retention from arrival (24 h rule only for `.staging`); record/registry temporaries staged in `.staging`. Test `test/a2a-round23.test.mjs`.
* **A2A identity profiles, review round 21 - debris redesign** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): answer/prompt debris moved out of the canonical directories: staged temporaries go to `session-answers/.staging/` / `session-prompts/.staging/`, quarantine copies to `session-answers/.quarantine/`, so the answers root holds canonical files only and no name pattern is matched any more. A debris entry is removed only after the worker observed it unchanged for the TTL (default 1 h, floor 10 min) on a MONOTONIC clock (wall-clock steps and backdated mtimes cannot accelerate it; a file older than 24 h that pre-dates the worker's first sweep goes on its next sweep); each sweep lists only the debris dirs (500 entries each, opendir) and removes at most 50, from the worker timer only. `prune` no longer lists the answers dir: it removes the message's canonical files by exact name and keeps the delivery record until every removal succeeded (retry with `pruneAttempts`; after 10 failed passes leftovers are moved to `.quarantine/`), reports record-unlink failures, and enumerates delivery names in a rotating, deadline-checked window. Earlier `.tmp.*` / `.stale-*` files in the canonical dirs are moved into the debris dirs by one bounded startup migration (exact anchored names only). Deleted: `sweepDebris(answersDir)`, `parseTmpName`, `TMP_FLOOR_MS`, the start token. Test `test/a2a-round22.test.mjs`.
* **A2A identity profiles, review round 20** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): `markConsumed` records the cycle of the answer the adapter actually read (never a fresh delivery lookup; `cycle: null` for an unstamped answer) and the reply CLI's post-check requires the evidence cycle to equal its own `doc.cycle` (an old publisher whose identical text was consumed in a later cycle now exits 6); the debris machinery was simplified to one age-only `sweepDebris`, deleting `sweepOrphans`, `sweepAnswerDebris`, `scanDir`/cursor, the liveness/`ps` path and the `debris-stuck.jsonl` marker (that age-only sweep was itself replaced in round 21).
* **A2A identity profiles, review round 19** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): the worker records a consumed session answer in ONE place (`markConsumed`: `answerSha` + delivery cycle, used by the settle path and every recovery path, so the reply CLI no longer exits 6 falsely after a recovery); consumption evidence is the last `finished` after the last rewind and must match the current cycle (operator requeue, equal-text); an orphan sweep collected abandoned staged/quarantine files with no delivery record (deleted in round 20); prune enumerates incrementally with one bounded budget per pass; the staged-file start token was used for pid-reuse detection (deleted in rounds 20-21); the exit-6 text gives new-pointer guidance; repeated unlink failures ended in a durable `debris_stuck` marker (deleted in round 20; since round 21 prune keeps the record and quarantines after 10 passes).
* **A2A identity profiles, review round 18** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): exit 0 only on affirmative evidence (an unreadable/unknown inbox or consumption without a matching answer hash is UNCERTAIN, exit 6); staged answer files carried message id + writer pid + start token and the debris sweep removed them only when the writer was dead or the file older than max(TTL, 10 min) (replaced in rounds 20-21); prune looped until the message's debris was gone before dropping its record (replaced in round 21); one `assertWritable()` guard for the read-only store; `a2a-session read` explains stale/uncertain answers; docs: exit codes in one canonical table, exit 6 guidance for a new pointer.
* **A2A identity profiles, review round 17** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): one read per answer decision (the adapter returns the object it validated); the answer always carries its writer and the stamp compares the delivery owner evidence in legacy projects too; a failing post-link check is the new UNCERTAIN outcome (reply CLI exit 6: published, unconfirmed, do not resend) instead of a false "will NOT be sent"; cycle refusals before the link exit 3 (not 2); documented exit-code table (SKILL.md); the heal also runs while waiting for the pointer; aged `.tmp.*`/`.stale-*` answer debris is swept under d->A; the CLI uses a read-only `BridgeStore` (never mkdirs); the write tripwire covers async fs paths. New test `test/a2a-round18.test.mjs`.

* **A2A identity profiles, review round 16 - simplification** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): the answer-request queue of rounds 12-15 (`session-answer-requests/`, promotion, sweep, claim/archive/trash/rejected machinery, the CLI's `queued` status and exit-5 queue-full) and the `.closing` marker are DELETED. The reply CLI is lock-free again, as on `main`: it only reads the bridge dir, checks the same conditions on one delivery snapshot and publishes one create-once answer in the project, now STAMPED with the delivery cycle `(inc, gen, tok, owner)` and owner/epoch; create-once is the mutual exclusion with the worker's tombstone, readers relay a stamped answer only for the exact cycle it observed, and the worker (both locks) moves a stale-cycle answer aside so the current owner can reply. New test `test/a2a-round17.test.mjs`; `a2a-round14/15/16` deleted.

* **A2A identity profiles, review round 15** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md), invariants I1-I8, each enforced in one function): the answer-request directory is now BOUNDED BY CONSTRUCTION - the reply CLI refuses to queue (exit 5, `request_queue_full`, nothing recorded) when it already holds 64 entries, and the worker lists it with a hard cap, oldest first (more = `overloaded`, logged) - which deleted the streaming offset/wrap/retry, the recursive directory removal and the capped claim scans; a request/claim whose exact answer exists is recorded `published` (never `rejected`) by every path (`recordRejection`); an existing name is not assumed durable (`createOnceFileEx` fsyncs on EEXIST: the two-pass archive hole); a claim sharing the request's inode is removed, not archived as a duplicate; directories are renamed to `.trash` and drained incrementally under ONE deadline object; `read` always reports the request outcome; permanently failing claims are evicted after 3 passes. Adapted: the two tests of the deleted offset machinery. New test: `test/a2a-round16.test.mjs`.

* **A2A identity profiles, review round 14** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md), invariants I1-I7): the reply CLI judges the window with the cycle/owner-aware predicates only (a tombstone/`.closing` of an older cycle or a previous owner's answer no longer refuses the current cycle); request disposal/finalization verifies the exact incarnation and restores with `link()` only (never `rename` over a path); a request/archive is removed only after the replacement record is durable; an existing answer matching the request's hash is recorded `published`, never `rejected`, on any non-publish outcome; `read` always reports the request outcome (also for closed/ambiguous messages) and only for the current delivery cycle; non-regular entries are deleted after a tiny reason record instead of being archived, and `rejected/` bounds every entry type; the sweep streams the directory from a persisted offset under ONE hard deadline and removes stale `.tmp.*`/`.claim.*`; the close retry uses short async slices (no multi-second event-loop block); the `closeMaxWaitMs` ceiling is documented as the exception to "published and ambiguous never coexist". Removed: the per-path give-up counter, `quarantineNonRegular`, the fixed-prefix scan, `windowStatus`. New test: `test/a2a-round15.test.mjs`.

* **A2A identity profiles, review round 13** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): publication and window closure share ONE decision point (the publisher writes its temp file BEFORE the locks and only judges + links under d-<key> + the answer lock; a closer that cannot take the locks never concludes - it leaves `.closing`, retries, and only concludes under the locks); queued answer-requests are untrusted input (bounded non-blocking read, no symlink/FIFO/directory/huge-file hang, strict answer validation, exact-incarnation finalization via rename-to-claim, kept until durable, bounded fair sweep, bounded `rejected/` with deterministic create-once archive names); the publish rule also requires `binding.id` = identity; no environment switch in production (the lock-deny seam is a test-only preload); a caller's remaining budget is an upper bound; the CLI refuses a doomed reply before queueing, prints `status: published|queued`, and `read` shows a rejected request. Tests: `test/a2a-round14.test.mjs`.

* **A2A identity profiles, review round 12** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): the reply CLI now works with ONLY project-local write access (a sandboxed session cannot create the bridge `d-<key>` lock): on a lock-creation failure it queues a create-once `session-answer-requests/<id>.json` (exit 0, `queued`), and the worker promotes it under d then the answer lock with full revalidation (or rejects it with a recorded reason); the answer wait polls queued requests; read paths are read-only. A CLI lock timeout is now exit 5 "busy" with a retry hint; the worker's in-lock guard no longer takes the lease lock. Resume uses the REMAINING answer-window budget; a close-lock timeout leaves a durable `.closing` marker and the publish rule checks the inbox state (no ack for a reply nobody consumes); a persistence failure while resuming keeps the fence, retries, then ends `ambiguous` explicitly; main-era records get an `inc`; docs state the exact lock exceptions (`casDelivery` = d only; monitor read = no lock). Tests: `test/a2a-round13.test.mjs`.

* **A2A identity profiles, review round 11** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): one lock order (`d-<key>` then the answer lock) for EVERY mutation of answer-window state, with the delivery cycle re-validated under both (`BridgeStore.closeWindow`, `BridgeStore.publishAnswer`; the answer-lock-only primitives are test seams); tombstones/markers/`.stale` copies are stamped with the `(inc, gen)` of their delivery cycle and ignored/removed when older than the current record, so an interrupted reopen heals in any crash order and `Worker.recover()` resumes it instead of marking the inbox ambiguous; the worker tells a delivery supersession (inbox claim still ours: reconcile/re-watch the current cycle) from a real inbox-claim takeover (drop). Tests: `test/a2a-round12.test.mjs`.

* **A2A identity profiles, review round 10** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): the delivery fence is now a true per-ATTEMPT claim token plus a per-record incarnation id (`inc`, `gen`, `tok`, `owner`), minted at every claim/recovery/retry/restart and compared by every courier/monitor/completion writer; answer-window close, reply publish, quarantine, reopen, prompt write and prune all run under the answer lock with a delivery fence (`closeAnswerWindow`/`publishAnswerOnce`/`quarantineStaleAnswer`/`reopenAnswerWindow` require an `expect`); `ensureDelivery` writes the restarted record before removing the tombstone/marker (crash-safe); `SessionAdapter.close()` cancels waits; the worker reconciles `held, ambiguous` instead of restoring the budget; null-owner completions re-check the binding; unused `resetDelivery` removed. Tests: `test/a2a-round11.test.mjs`, R11-3 in `test/a2a-worker.test.mjs`.

* **A2A identity profiles, review round 9** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): per-delivery GENERATION fence - every writer of a delivery record (bridge claim, courier completion/failure, monitor, recovery) is compare-and-set on (generation, state, owner) inside the delivery lock, so a stale courier or bridge pass can no longer mark a restarted or re-owned record delivered, skip a requeued message, or leave an owner mismatch; the owner is stamped at the sending transition; ownerless records use `sessionId` as evidence or restart for the current owner; one shared answer-validity predicate includes the epoch rule; the shim's closed state is part of the adapter guard; a late `held` (record exists) is ambiguous; the CI lists include the round8/9/10 tests; test `test/a2a-round10.test.mjs`.

* **A2A identity profiles, review round 8** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): the CLI preserves `durable:false`/`warnings` (stderr WARNING); quarantine, guard re-check and delivery restart are one decision under the delivery + answer locks (deliveries are owner-stamped, restarted for the current owner); a genuine answer under a stale `.closed` marker is relayed; one shared `answerStatus` predicate for bridge and adapter; strict top-level shim/durable state validation; refusals before the harness clear the shim intent; `close()` refuses queued waiters; a failed provision is not cached; test `test/a2a-round9.test.mjs`.

* **A2A identity profiles, review round 7** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): the closed marker and the answer file contents are separate facts (`ensureDelivery` no longer deletes a genuine answer under a marker; only tombstones are unlinked, a previous owner's answer is moved to a copy); `ensureDelivery` re-checks `guard()` inside the delivery lock and the session adapter reports `held`, not `failed`, when the binding went inactive; the shim provisions once and runs one native turn per session; one reference validator covers results, durable records and shim state (malformed => `E_STATE_CORRUPT`); a directory-fsync EIO after `link()`/`rename()` is a `durable:false` warning, not a failure; corrupt-binding give-back is labelled `binding_corrupt` and tested.

* **A2A identity profiles, review round 6** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): one synchronous `guard()` (binding + owner/epoch + lease + claim token) is handed to every adapter and checked at the irreversible boundary itself (`turn/start`, the prompt write to the `claude -p` child after `onSpawn`, prompt publish / delivery record for the session adapter); a refusal is `held` and the worker rolls back without counting an attempt. Shim `reconcile` no longer deletes a newer intent or reports absence over it; falsy malformed durable records fail closed (`E_STATE_CORRUPT`); every rename in the identity/bridge libraries is followed by a directory fsync; the `.closed` marker is honored by every reader; `a2a-session reply` re-checks the binding inside the answer lock; the bridge gives back the attempt of a `sending` record recovered under a non-active binding. Remaining windows are listed precisely in the doc.

* **A2A identity profiles, review round 5** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): the worker re-checks the binding after the dispatch persistence (a revoke in the lock wait rolls the record back to `queued` without counting an attempt; the bridge delivery has the same re-check); a harness session without an ownership stamp is never resumed by an owned binding, `attach` invalidates the old session before the ownership commit, any `replaced` marker value is outstanding; one canonical binding validator (`lib/a2a-binding.mjs`) shared by every consumer; the answer window is always recorded as closed (tombstone or `.closed` marker) and adapter lock errors cannot escape `runTurn`. Contract library: claim heartbeat + fenced writes + `submit(args, {holds})`, longer default lease, shim `reconcile` never deletes an in-flight intent, `accepted` records need a turn ref or receipt (`E_STATE_CORRUPT` otherwise), renewal-aware stale-claim fallback for live-looking pids.

* **A2A identity profiles, review round 4** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): the harness-session replacement marker is stored in the same write as the new session and cleared only after recovery resolved every record (a crash in between can no longer let a record without `execSession` be requeued); the shim reconciles against the session a submission executed in (another owner cannot query it => ambiguous); `durableSubmit` holds a durable per-delivery claim (`fileState().claim`, link-published, stale steal serialized) so two handles/processes make ONE harness submit (`in_progress` otherwise); `fileState` fsyncs the directory and refuses corrupt/malformed state files (kept as `.corrupt-*`); answer quarantine + publication + window close are one locked step, quarantine only on an owner mismatch against an active binding, and a stale owner's answer no longer prevents the window-closed marker.

* **A2A identity profiles, review round 3** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): recovery after a rebind reconciles each orphan against the session its execution ran in (`execSession`), unverifiable ones become `ambiguous` (no replay); the binding is re-checked after outbox persistence, right before the publish ACK; `durableSubmit`/`durableObserve` serialize per `delivery_ref` and merge the current record after every await (plus an atomic `fileState` store); the shim keeps observed completion on adoption, refreshes pending turns, passes definite refusals through and ties its session to the native owner; a previous owner's answer is stale (not answered, quarantined) so the new owner can reply; `a2a-send` no longer claims "nothing was published" after an unknown earlier attempt and the ledger records `publish_failed` when held for the binding; the daemon holds like the worker when started while the binding is inactive.

* **A2A adapter contract: delivery_ref, queue receipts, durable submission.** Submissions are keyed by a stable `delivery_ref` (`message_ref` stays an alias); `submit` may return accepted-queued with a `queue_receipt` and no `native_turn_ref`; `status`/`reconcile` work before a turn exists (`queued`; `found {queued, queue_receipt}`); `durableSubmit`/`durableObserve` persist the intent and reconcile before any retry across restarts (one resubmit after verified absence); fake harness gained `queueOnly`/`queueMs`/`crash()`; conformance tests for receipt-before-turn and lost-response-after-acceptance. The claude/codex/session shim still conforms.

* **A2A identity profiles, review round 2** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): `a2a-send` / `a2a-thread resend` refuse a profile root unless the caller owns the active binding (`--operator` override); the binding is re-checked at the pre-publication ACK boundary and on every fallback relay (a revoke mid-send leaves the outbox record pending, nothing published); `a2a-session reply` re-checks binding owner/epoch/registration after reading the answer and stamps it, and recovery refuses a previous owner's answer; a worker started while the binding was inactive stays held until restarted and the persisted harness session is bound to its native session and invalidated on rebind; the adapter shim persists the submission intent before `runTurn` and covers reconcile + resubmit with one in-flight reservation; operator `attach` enforces one-active-per-session on the effective native ref, `release --operator` refuses non-active identities, and a post-commit registry cleanup failure is a warning.

* **A2A identity isolation tests**: `test/a2a-identity.test.mjs` (two profiles, real daemons/DMs over the mini-relay: routing, duplicate delivery, restart, resume, fork, no cross-identity access, revoked/unknown bindings held) and the live gate `test/a2a-identity-live.mjs` (two disposable identities on the testnet relay, exits 3 if unavailable).

* **A2A adapter contract** (`lib/a2a-adapter-contract.mjs`): `submit/status/reconcile/capabilities` with validators, the reconcile-before-retry policy (`submitWithReconcile`: an ambiguous submit is reconciled, adopted if found, resubmitted at most once after a verified absence, otherwise surfaced as ambiguous) and a thin shim for the existing claude/codex/session adapters; configurable fake harness `test/lib/fake-adapter-harness.mjs` (busy, approval wait, outage, ambiguous submit, duplicate delivery, delayed start) for adapter authors. The shim is bound to one identity, remembers adoption/ambiguity (a duplicate delivery reconciles first and never re-runs blindly) and has an optional persistence hook. Ledger milestones `adapter_accepted` and `peer_receipt` (stamped like stages, honour the fence, cleared by a rewind, never change `state`; existing ledgers load unchanged). Test: `test/a2a-adapter-contract.test.mjs`.

* **A2A per-session identities** ([`docs/a2a-identity-model.md`](docs/a2a-identity-model.md)): `a2a.sh identity create|attach|fork|show|list|release|revoke|root` (`lib/a2a-identity.mjs`, `hooks/a2a-identity.sh`). One NEW keypair per new session in a self-contained profile (`~/.unicity-a2a/identities/<id8>/`, usable as `--project`); attach refuses when continuity cannot be proven unless `--confirm-rebind`; fork always mints a new ID; legacy project identities stay untouched and read-only. The bridge never supervises or delivers for a released/revoked/mismatched binding. Review hardening: every mutation re-validates under the lock and compare-and-sets on the epoch; cross-identity commands (root/release/revoke/attach/fork --from, rebind, re-attach revoked) need ownership or the explicit `--operator` flag (same-user local privilege, not an OS boundary; non-owners cannot tell an existing id from an unknown one); one active ID per native session; the worker, daemon and `a2a-session` enforce the binding too (held, nothing dropped), a rebind cuts the old session off and drops its registration; key generation no longer holds the global lock and stale staging dirs are cleaned. Test: `test/a2a-identity-cli.test.mjs`.

* **Fix: A2A DMs were reported "sent" without relay acceptance.** `send-dm` used `NostrClient.sendPrivateMessage`, whose `broadcastEvent` resolves successfully after 5 s even when no relay `OK` arrives, and it discarded the OK/reject text.
  Now the helper publishes the exact gift wrap itself and reports `outcome` `accepted` (OK true for that event id, or that id read back) / `rejected` (OK false + reason, exit 3) / `unknown` (timeout, no OK, wrong-id OK, closed; exit 2) with `event_id`, `relay`, `ts`; confirmation is no longer optional.
  NIP-42 AUTH challenges are answered. The outbox records per-attempt `eventId/relay/ts/outcome` (never bodies) and re-checks an ambiguous attempt by event id before re-publishing; the shell callers say "submitted, relay NOT confirmed" vs "REJECTED". New `relay-has` helper command; new tests `test/a2a-relay-ack.test.mjs`, `test/a2a-dm-exit-codes.test.sh`; docs: `docs/a2a-wake.md` "Relay acknowledgement".
  Validator hardening: first verdict wins; NIP-42 replacement challenges and stale duplicate `auth-required` handled; refused AUTH / close after `auth-required` = `rejected`; hostile non-array frames no longer crash the helper (also `watch`); reason text strips URL query/credentials; helper exits once its verdict is flushed; Node 20 re-exec with `--experimental-websocket`; ack timeout capped at 30 s; announced event id persisted as an `in_flight` attempt before publishing; re-check covers all retained ambiguous ids in one `relay-has` call per relay.
  Second review round: the publish now waits for the sender's durable `in_flight` save (`--ack-fd` handshake; sender crash or persistence failure = nothing published, exit 4 `not_published`); a stale `auth-required` after the authenticated re-send stays `unknown` (read-back / re-check) instead of `rejected`; non-string OK/AUTH reason fields can no longer crash the helper; the helper deadline kills the whole process group (the Node 20/21 re-exec child also exits when orphaned), so a stalled child cannot block the worker pump.
  Event-id retention and read-back confirmation first shipped in **1.1.0** (commit 8139c67); clients older than 1.1.0 (e.g. afe873e) print `sent` with no event id. Even 1.1.0 still printed `sent` for plain `send-dm` callers and could not tell rejection from timeout: upgrade past this fix.

* **A2A file sharing** ([`docs/a2a-sharing.md`](docs/a2a-sharing.md)): large files and binaries as Markdown links plus an optional `a2a-attachments` manifest (JSON Schema `schemas/a2a-attachments.schema.json`); wire formats unchanged.
  Per-file policy `public` / `encrypted` (streaming AES-256-GCM, key only in the manifest) / `credentialed`; backends Kubo IPFS, Google Drive (API or command mode), generic HTTP / presigned PUT, same-host local dir.
  `hooks/a2a-share.sh` (`upload`, `extract`, `fetch`, `verify`, `backends`, `schema`) and skill `/a2a-share`. Fetch is explicit, size-capped, hash-verified, into a quarantine dir behind an SSRF guard
  (resolved-address vetting, pinned connection, re-vetted redirects, credentials only to the original origin). Credentials inside messages are covered by the outbound content guard (see the threat model).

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

**Spool cost.** A woken message no longer parses the whole inbox several times: the worker's control pass, flood guard, queued-thread
index work from one cached stat scan, an in-memory per-peer counter of started turns (`maxPerPeerPerMin` resets when the
worker restarts; busy or spawn-failed retries do not count) and restart recovery no longer rewrites every historical reply (it still does one full
inbox listing per start). Per-message cost is therefore a stat pass (O(records), cheap, no JSON parse of settled inbox history; the outbox pump
stat-scans every pump and fully re-parses every 30th), not yet O(active); the full fix (active-set markers) is planned for v1.1.1. Measure: `test/a2a-scale-bench.mjs`; counters asserted by `test/a2a-scale.test.mjs`.

Every item has a regression test. Two independent race audits plus review passes produced the lock, lease and claim rules in
[`docs/a2a-concurrency-audit.md`](docs/a2a-concurrency-audit.md) (fixed, residual risks, items found sound).

**Outbound content screening** (rule and guard-outage handling: [`docs/a2a-wake.md`](docs/a2a-wake.md), "Outbound content guard")

* **Security: the outbound content guard fails closed, everywhere.** `team_emit`, `a2a.sh dm` and `rc_emit` piped the guard into
  `jq … || echo pass`; under `pipefail` a quarantine verdict (exit 10) became "quarantine\npass" and the flagged message was SENT. One rule now
  applies to every sender (the shell senders share one function): a send is allowed only when the guard exits 0 and prints exactly one
  compact `{"decision":"pass"}` line. A crash, empty, multi-line, malformed or duplicate-key output, or a quarantine blocks; a missing
  guard blocks only when SIF is enabled and required; a disabled or unconfigured guard still passes, so fresh installs are unchanged.
  **Thread sends (`a2a-send --new-thread/--thread`, CLI resend, worker `thread-msg`) and plain `a2a-send` were never screened and now are**;
  a blocked plain message is created directly as `held` (never visible as `pending`) and the worker pump screens `plain-msg` again.
* **A guard outage is not a quarantine.** Exit 10 with `status:"error-failclosed"`, a deadline expiry, a spawn failure, an open breaker or a
  missing script while required is `guard_unavailable` on every send path. The worker defers (breaker window or exponential backoff, at
  most `maxGuardDeferrals`, default 20) and then holds the record re-armably; only a real quarantine holds `content_guard_quarantine`
  permanently and stages `review`. `a2a-thread.sh resend <outbox-id|msg-id>` re-arms a `guard_unavailable` hold; `a2a-doctor` has a
  `guard_outage` row. A `pass` with `status:"error-failopen"` is allowed but never cached.
* **Deadline and breaker.** The node deadline is `max(sif.timeout_ms, 4000) + 2000` ms and follows `sif.required` on expiry; the worker
  checks asynchronously and yields between records, so a slow guard does not stall the worker pump; thread recovery serving runs the synchronous check, bounded per requester by the guard budget; the synchronous check kills the guard's
  whole process group. After an expiry or spawn failure the breaker short-circuits checks for 30 s (`A2A_GUARD_BREAKER_SEC`, 0 disables) with
  one half-open probe.
* **The guard script itself:** an HTTP error, an empty or verdict-less body is an error (through `sif.required`), never "clean"; the request,
  token and response live in a private 0700 directory removed on every exit path (the request holds the full body and used to be
  world-readable; stale directories left by a killed process are swept after 60 minutes, also with a symlinked `TMPDIR`); the bearer token
  travels in a curl config file (older curl silently dropped `-H @file` and failed open); the request is sent from a file, so ~11 KB of
  control characters can no longer push it past the argument limit and fail open.

**Thread recovery** (algorithm: [`docs/a2a-threads.md`](docs/a2a-threads.md) section 6 step 2; wire format unchanged, an empty batch is `bad_messages`)

* Serving is strict-prefix: permanent skips are passed over (20000 consecutive ones end the answer, logged), the first temporary skip ends it,
  and a `cursor` appears only on an answer truncated by batch capacity or by the guard budget after at least one packed entry, naming the last packed entry. A terminally failed own message that never left the building, an unreadable or non-object outbox record of an own message that never left (and one for a requester who was not a recipient, while no recipient's copy is still in flight) and an unreadable manifest are permanent skips. Nothing is screened when the guard would
  not run; clean verdicts are cached 10 minutes per (message, requester); a serve call has a 1500 ms guard budget; when it runs out with nothing packed (or the guard expires) the requester is
  served cached verdicts only for 30 s and gets `nothing_to_send` (or, when entries were already packed, that prefix without a cursor); serve log lines are rate-limited. Recovery batches are screened per requester.
* Thread limits check authorization from one registry snapshot per 10 s (a hostile author count no longer stalls the worker; a failing refresh
  keeps the last good snapshot up to 10 minutes); the thread send check fails closed on a registry read failure and holds the record as
  `registry_unavailable` (re-armed by `resend`); the 30-day thread window counts our receipt time. The heal pass keeps a bounded retry set for
  reply pins whose repair failed transiently.

**Durable hold and release**

* Holds and `release --reviewed` take the manifest lock `mf-<mid>` and then the outbox record lock, so they are totally ordered; every hold
  increments `holdGen` and a release refuses if it changed since its re-screen. A hold that cannot take its lock holds nothing
  (`hold_lock_timeout`, retried after 5 s, never stamping `review`). Authorization holds cannot overwrite a quarantine.

**Locks, leases, claims** (rules: audit document)

* **Fixed a lost-reply race (found by the end-to-end soak under load):** `Inbox.withLock` judged a lock stale by the clock alone, so a live
  holder's lock could be stolen and a late no-op write overwrote a reply's `replied` stamp. A clock is now never evidence against a live
  holder (reclaim only after 5 minutes of the process's own monotonic observation); a dead, zombie or reused-pid holder is reclaimed at once.
  Owner and lease records carry the PID namespace; **another boot id, namespace or host is never proof of death** (wall age plus own
  observation for locks, wall expiry for leases). The lock timeout error names the holder. Send claims expire after 120 s (dead, zombie or reused pid, or another host/boot), or 1 h for a live
  same-host sender; delivery is at-least-once with receiver dedup by envelope id. The worker keeps and retries a failed `replied` stamp (20 attempts).
* **Shell locks no longer use `mkdir`**: on uutils coreutils (default on Ubuntu 25.10+) concurrent `mkdir`s of one path can all
  succeed. Where `flock(1)` is absent (macOS) the lock is an exclusive-create file made with bash noclobber (bash 3.2 safe); Linux uses `flock`.
* Other audit fixes: claim/lease fencing, abandoned-work-only recovery, process-group cleanup, atomic dedup, thread create/abort/heal under one
  lock, daemon identity pidfile with a verified `stop`, atomic cursor with a previous generation, deny-stickiness inside the locked registry
  mutation, fail-closed locks, epoch fencing for team leases.

**Worker scheduling**

* The outbox pump does one scan per run (terminal records cached by file identity, full re-parse every 30th scan), the sweep pumps it (so an
  operator re-arm is sent within one sweep), it never claims a record that is not due, and nothing is held, claimed or sent after a stop or
  lease loss. A stale `sending` record hit by a guard outage becomes `pending` with a counted deferral.

**Intake, registry and security**

* **Security: a peer can no longer get authorized under someone else's identity.** Strings a peer chooses (the npub, name or `from` it
  claims) used to take part in resolving owner commands and outbound targets. Now an npub or a 64-hex key resolves by key only, a hex prefix is
  matched against keys before any name, a pending entry whose normalised name equals a verified entry's label is flagged
  `impersonationSuspect` and cannot be authorized by name, outbound `--to <name>` resolves only to authorized entries, and every npub shown
  or used is derived from the entry's key. Names and intros stored for unknown senders are length-capped.
* **Security: relay events are signature-checked.** Group events (and nametag/profile lookups) were accepted without verifying their id or
  Schnorr signature, so a malicious relay could forge an authorized peer's message. Every raw event is now verified (NIP-01 id + BIP-340);
  forged ones are dropped and counted (`invalid_events`).
* **Intake has no message-size cliffs.** No message- or list-sized value goes through `jq`/bash arguments any more (a 25 KB message of
  control characters used to fail intake permanently; ~230 unknown senders froze the owner's pending list). The classifier stamps through a
  file, processes newest first within a time budget (a spent budget is not an error) and the unclassified backlog the legacy state file carries
  is capped (500, never owner, priority or authorized messages; an overflowed message is staged `review` / `state_backlog_overflow`). Measured:
  3000 messages x 20 KB runs in ~30 s per hook, under the daemon's 60 s timeout.
* **Bounded growth under hostile traffic:** the registry keeps at most 500 pending entries (never an authorized/denied entry; only entries older
  than `AR_PENDING_MIN_AGE`, a day, are evicted, impersonators first; a new contact that does not fit is recorded as `review` /
  `pending_cap_full`); pending-cap holds are actionable (`a2a-doctor` `pending_cap_held`, `agent-registry.sh held`, `authorize <pubkey>` or
  `requeue-held <pubkey>`; a reserved slice `AR_PENDING_RESERVE` reduces the chance that a flood displaces a genuine new contact); the spool
  redacts `skipped`/`denied`/`failed` records after 7 days and `review`/`quarantined` after 14, stores each body once, and keeps a per-sender
  quota for unauthorized senders (200 full records, then body-less skeletons). Tunables: `AR_MAX_PENDING`, `A2A_SPOOL_REDACT_DAYS`,
  `A2A_UNAUTH_PER_SENDER`, `A2A_UNAUTH_SKELETON_MAX`, `A2A_SPOOL_WARN_MB`.
* **Free real-time conversation is guaranteed.** Two authorized agents can exchange up to 10 messages per minute per direction (tested at
  20/min for 30 virtual minutes with branching threads, bursts of 60/min and 300+ threads with one peer) with nothing throttled, flagged,
  struck or dropped: every limiter has 3x or more headroom for authorized peers and keeps its tight value for unauthorized senders (table:
  [`docs/a2a-threads.md`](docs/a2a-threads.md) section 7.4a). The worker's per-peer wake rate default is 60 turns/min (it defers, never
  drops), the thread-per-peer cap counts the last 30 days, and authorized peers, the owner and our own key are exempt from the
  unauthorized-sender spool quota.
* **Security: ticket secrets stay off process argv** (v1 issue/redeem payloads, the self-test and remote-coord envelopes use the
  environment); redeem with `--ticket-file`. `ticket.sh` works without GNU `sha256sum`/`basenc` (stock macOS) and decodes base64url identically.

**Team coordination**

* **Security: team coordination no longer trusts the identity a peer claims.** The sender of every team/consult verb is the transport key
  (the registry derives the npub from it), never `fromNpub`/`holderNpub`/`coordinatorNpub`. A lease must be claimed by its own sender,
  expire within 30 days and can be renewed only by its holder; a takeover is accepted only after the current lease expired (manual:
  `claim-coord`; the new coordinator accepts results for its predecessor's awards). Snapshots, cfp/award/accept/reject are accepted only from
  the current coordinator, progress/result only from the task's assignee; a snapshot can never create or change a task assigned to us. Every
  peer-fed jq program uses `--arg`/`--argjson` (a crafted `task.award` could run arbitrary jq and read environment variables).
* **Security: membership and failover.** Membership keys come only from transport identities, and only canonical-key roster tokens are
  adopted. A coordinator's roster is adopted, and an award enrols its winner, only while that coordinator's lease is valid (teams created
  before this release count their legacy roster and task assignees). A lease claim, result or progress from a not-yet-member is held (50
  events, 5 per sender, 7 days; a dissolved team holds nothing) and replayed on the same rule after re-checking that the sender is still
  authorized with the verb's capability. Broadcast verbs go only to roster peers authorized by exact key in our own registry (a registry that
  fails `registry-ok` sends nothing and is retryable; one failing recipient no longer fails a broadcast another recipient got). Events are
  deduplicated by (sender key, envelope id). Bids must be plain numbers 0..1000000; auto-award considers members only (`award --winner-npub`
  for a non-member). Members are only added, never removed (no revoke verb yet).
* Target-bearing verbs (`task.award`, `task.result_accept/reject`) exit 4 when the named target was not reached, even if other members got them
  (not after a successful delivery to a hex-addressed target); `reject-result` keeps the owner in `rejectedOwnerNpub` while the task is in
  `todo`/`rejected` (cleared by a new award, a cfp or a snapshot that assigns it), so a retried reject still exits 4. Registry READ errors are
  distinct from negative answers (exit 5, `status --strict`): broadcasts return 3, held events are kept, nametag resolution aborts instead of
  falling back to the network, and `get-authorized` / `has-cap` validate and query one snapshot and return only `authorized` entries.

**Operations, test and CI**

* **macOS:** ticket redemption computed an empty expiry (GNU `date -d`) and denied every ticket as "expired" on a Mac without Xcode tools;
  `steelman-plan.sh` used GNU `stat -c`. Both are portable now. CI installs the npm dependencies (the suites need the SDK) and runs an
  emulated bash 3.2 / BSD-userland job beside Ubuntu.
* `setup.sh` snapshots and restores `identity.json`, `config.json`, `daemon.json`, `agent-registry.json` and `a2a-wake.json` around its
  framework copy (a stray file in a clone can never overwrite a project's peer grants, #82), removes its secret-bearing snapshot on **any**
  exit, and refuses jq < 1.6.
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
