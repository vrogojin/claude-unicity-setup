# A2A local thread lifecycle and retention: design

Status: **design only, nothing implemented.** No TTL, config or code changes, no deletions. Requested by a peer reviewer (relayed);
the owner asked for a design document first. Section 12 lists the decisions the owner still has to make.

Related: [`a2a-threads.md`](a2a-threads.md) (user spec), [`a2a-threads-design.md`](a2a-threads-design.md),
[`a2a-identity-model.md`](a2a-identity-model.md) (profiles, bindings, threat model), [`a2a-concurrency-audit.md`](a2a-concurrency-audit.md),
[`TECH-DEBT.md`](TECH-DEBT.md).

## 1. Goals and non-goals

Goals. An agent, acting for **its own** identity profile and within limits the owner delegated, can:

1. **Read back** every setting that affects it (threads, retention, budgets, allowed operations), with no secrets. It gets this when it
   connects and again after any change.
2. **Set the TTL** of automatic thread-content cleanup, or **turn that cleanup off**, within the owner/org floor and ceiling. A refused
   change is rejected explicitly, and the refusal carries the effective state.
3. **Archive** a thread to a local, encrypted, versioned file and **restore** it. Restoration is verified *before* any active content
   is dropped. Or **purge** an explicitly selected, *closed* thread, if policy allows it. All of this is local: nothing goes to peers,
   the relay or backups.
4. Keep **replay suppression**: no old relay event, recovery batch or late copy can restart work or wake a model after a thread is
   archived or purged.
5. **Refuse or defer** any cleanup while delivery, a receipt or gap recovery for the thread is still unresolved.
6. Keep **receiver-side durable dedup and catch-up** across worker restarts, rebinds and restores.

Non-goals (explicit):

* No change to current TTLs (`A2A_RETENTION_DAYS` = 30, `A2A_SPOOL_REDACT_DAYS` = 7, bridge `deliveryTtlDays` = 7) and no deletion of
  existing threads. The rollout starts with the feature off and behaviour unchanged.
* The Windows pilot is not expanded. Nothing in this design is validated on Windows, and the feature stays off there.
* No wire or protocol change. "Closed" is a local marker. Peers never learn about archive, purge or TTL settings.
* No remote or peer-driven retention. No A2A verb can change policy or trigger cleanup.
* No erasure guarantee. Section 10 lists what this design does not guarantee.

## 2. Current state (verified against `origin/main` c968dd2)

### 2.1 Every automatic cleanup and expiry mechanism today

| Mechanism | Where | What it does | Schedule / knob |
|---|---|---|---|
| Spool content redaction | `Inbox.redactOld` (`lib/a2a-inbox.mjs`), scheduled by `scheduleRetention` (same file), started in `lib/sphere-daemon.mjs` | For finished records (`replied, skipped, loop_suppressed, denied, classified, quarantined`) older than `ttlDays`: blanks `body`, `raw`, `rawBodyKeys`, `answer` and sets `pruned`. **Keeps** the record (id, state, stages, events) and its alias file. Never touches in-flight, `ambiguous` or `needs_approval` records. | Hourly (first run after 60 s). `A2A_RETENTION_DAYS` (default 30) |
| Unauthorized/terminal fast path | same function | `skipped/denied/failed` after `A2A_SPOOL_REDACT_DAYS` (7); `review/quarantined` after 2x that (14) | env |
| Quota skeleton **deletion** | same function | Body-less `sender_quota` skeletons are **unlinked** after 2x `A2A_SPOOL_REDACT_DAYS`. This is the only place a spool record file is deleted today. | same pass |
| Quota counters | `Inbox.syncQuota` | Recomputes `quota/<sha256(from)>.json` and drops senders with nothing left | same pass |
| Thread content redaction | `ThreadStore.redactOld` (`lib/a2a-thread-store.mjs`), called from `Worker.threadTick` (`lib/a2a-worker.mjs`) | For messages older than `ttlDays` by *our* storage time (`prov.receivedAt`, never the sender's `ts`) with no outstanding recipient (`_hasOutstanding`): blanks `raw` and `msg.text`, drops `sig`, sets `redacted`. Also blanks manifest `json` and reply-pin bytes. **Keeps** mid, tid, author, parents, re, ts and kind, so dedup and the DAG skeleton survive. | Hourly, inside the worker. `A2A_RETENTION_DAYS` |
| Thread store tmp sweep | `ThreadStore._sweepTmp` | Unlinks stale staging files under `threads/tmp` | On construction, 10 min age |
| Bridge delivery prune | `BridgeStore.prune` (`lib/a2a-bridge-lib.mjs`), called hourly from `lib/a2a-bridge.mjs` | Removes the stored prompt, answer/tombstone and `.closed` marker of *finished* deliveries by exact name, then the delivery record. Never deletes because a project is gone. | `deliveryTtlDays` (default 7, host bridge config) |
| Gone-project prune | `BridgeStore.pruneGone`, `a2a-bridge.sh prune-gone` | Operator-only; dry run unless `--yes` | Manual, default 30 days |
| Debris sweep | `DebrisSweeper` (`lib/a2a-bridge-lib.mjs`) via the worker | Non-directory debris in the verified `.staging` / `.quarantine` dirs | Worker timer |
| Identity staging | `IdentityStore` (`lib/a2a-identity.mjs`) | Removes abandoned `.new-<pid>-<hex>` key staging dirs (dead owner, or older than 1 h) | On create/list |
| Daemon seen-set | `pruneSeen` / `seenPruneFloor` (`lib/sphere-daemon.mjs`) | Forgets a relay event id only once its outer `created_at` is below `now - LOOKBACK - 2d skew`, i.e. once the relay can no longer offer it again | Every persist; `GIFTWRAP_LOOKBACK_SECONDS` (default 3 days) |
| Poll cursor | `boundedCursor` (same file) | Holds the cursor during a total outage and lets it advance past `lookbackSec` after repeated partial polls | Per poll |
| Thread backfill marker | `consumeBackfillRequest` (same file) | Rejects `since` older than `BACKFILL_MAX_AGE_S` (8 days) | Per request |
| Leases / claims / locks | `acquireLease` (120 s), `CLAIM_STALE_MS` / `CLAIM_HARD_MS` (`lib/a2a-thread-runtime.mjs`), `Inbox.withLock` | Liveness timeouts, not retention | n/a |
| Registry cache | `makeRegistry` (`ttlMs` 10 s, `staleMaxMs` 10 min) | Authorization cache freshness, not retention | n/a |
| Share credentials | `auth.expires` (`lib/a2a-share-xfer.mjs`) | Expiry declared by the sender and checked on fetch. Not local retention. | n/a |

### 2.2 How dedup works today (what retention must never break)

* **Relay event id.** `Inbox.put` creates `inbox/<id>.json` create-once by canonical event id. The daemon marks an id seen and advances
  its cursor only after `put` returned.
* **Envelope alias.** `aliases/<sha256("env|from|envelopeId")>.json` points at the record. If the alias target record is **absent**,
  the alias is treated as dangling and **re-pointed**, and the message is accepted again. So deleting a spool record re-opens it to
  replay. Redacting the record (as `redactOld` does) does not. For a thread message the envelope id **is** the mid
  (`a2a-thread.mjs` builds `{id: mid}` and rejects `id_mismatch`) and `from` is the author (live: `validateEnvelope` requires
  transport sender = author; recovery: `_ingestBatch` puts `{id: mid, from: msg.author}`). So alias `env|author|mid` is the
  **primary replay barrier for both live and recovery paths**: a re-wrapped live copy or a batch entry of a kept record returns `dup`
  from `Inbox.put` and never reaches `_admit`.
* **Thread mid.** `ThreadStore.putMessage` is create-once by mid. `ThreadService._ingest` and `_ingestBatch` skip a mid when
  `store.hasMessage(tid, mid)` or the inbox already has a record for it. The ledger state of a thread message is read through the alias
  `env|author|mid` (`ledgerStateOf`, `lib/a2a-thread-runtime.mjs`).
* **Thread gate outcome** (`a2a-threads.md` 5.1): `delivered | opaque | pending | missing`. A `missing` parent creates a placeholder,
  and that triggers sync requests to peers and a relay backfill. **If retention removes a mid's file, the thread layer would treat that
  mid as missing and ask peers for it again.** `_outcome` finds the ledger record through the alias only when it knows the author
  (from the stored message or the graph's participants); after purge it knows neither, and our **own** mids never had an inbound
  record at all, so a purged parent resolves `missing` even though its spool record survives. Purge must prevent that (section 6).
* `_serve` answers recovery only for threads with `thread.json`, and never serves redacted messages.

### 2.3 Gaps and drift found while writing this design

* **Outbox and outbound-ledger bodies are never redacted.** `ThreadService._makeOutbox` stores the full message JSON as the outbox
  record's `body` and up to 4000 characters of text in the outbound ledger (`sent`). Neither `Inbox.redactOld` (it scans only
  `inbox/`) nor `ThreadStore.redactOld` touches them. Content therefore outlives the 30-day TTL there. Recommendation: fix this in its
  own PR (open question Q5).
* `a2a-threads.md` 7.5 says `ThreadStore.redactOld` "is not scheduled anywhere yet". It is scheduled hourly in `Worker.threadTick`.
  The same section lists `index.json`, but the code uses `index.lines`. These are doc fixes for a follow-up and are not made here.
* No "closed thread" concept exists. A thread has no local lifecycle state today.
* Policy is env-only (`A2A_RETENTION_DAYS`, `A2A_SPOOL_REDACT_DAYS`) plus the host bridge config. Nothing reads it back, and no
  agent-facing knob exists. **One env knob drives both** the daemon's spool pass and the worker's thread pass, and both bail out on
  `!(ttlDays > 0)`: `A2A_RETENTION_DAYS=0`, a negative value or a typo (`Number('30d')` is `NaN`) silently **disables** all content
  redaction today. `A2A_SPOOL_REDACT_DAYS=0` likewise disables the fast path and skeleton deletion. "Disable" is therefore not new; what
  is new is a per-profile, agent-requested, policy-bounded and read-back value. Read-back must report the env-disabled case as
  `enabled: false, source: "env:..."`, and the policy module must not reproduce the NaN-disables trap for its own values.
* The thread store budget (`budgetOk`: 64 MiB total, 8 MiB per author) is the only bound on growth. Disabling cleanup moves an agent
  toward `thread_budget:*` skips.

## 3. Threat model

The baseline is the threat model in `a2a-identity-model.md` ("Threat model and known residuals"). A same-OS-user process, including
a prompt-injected session, can read `identity.json` and write anything under `.claude/agent/`. **This design limits what the supported
CLIs and the worker will do. It is not an OS security boundary.** Each threat below has its mitigation.

| # | Threat | Mitigation |
|---|---|---|
| T1 | **An agent shortens its own audit trail** (sets TTL to 0.01 days, or purges to hide what it did) | The owner/org **floor** (`minTtlDays`) can only be lowered by owner policy. Purge is off by default, needs a policy grant, a closed thread and a cool-off period. Each archive/purge appends a content-free audit line (section 5.6). Spool ledger records (state, stages) are never deleted by these operations. |
| T2 | **A prompt-injected peer asks the woken agent to purge** ("delete our thread") | There is no A2A verb for any of this, so `classify-inbound.sh` never routes it. Destructive operations are refused inside a turn woken by the same thread (`woken_turn`, section 5.1) and need a two-step plan + confirm across the cool-off. A peer can at most persuade an agent; the policy limits still apply. An interactive (bridge `session`) turn gets no worker env, so there the gate is U6 (any open answer window of T refuses). |
| T3 | **Replay after purge**: an old relay event, a second outer wrap of the same envelope, a recovery batch, or a late copy of a lost parent | Spool records and aliases are kept: they alone already turn every live or batch copy of an inbound mid into `dup` (2.2). A per-thread **tombstone** lists every mid, our own included, and closes the remaining hole, the graph gate: tombstoned mids resolve as outcome `purged`, never a placeholder, never asked for in sync, never served. Section 6. |
| T4 | **Cleanup races delivery or gap recovery** (purge while a child is held on a placeholder, while a receipt is due, while the pump sends, while `_ingest` stores a new message) | The precondition set "nothing unresolved" (section 5.2) is checked under the thread locks (`thread-<tid>`, `ph-<tid>`, every `mf-<mid>`), and checked again after the plan cool-off. The tombstone is written *before* anything is removed. **Today `_ingest`/`putMessage` take no thread lock** (create-once only), so phase 3 must make the tombstone check + `putThreadMeta`/`putMessage` run under `thread-<tid>` and purge must hold it across P1–P3; otherwise a message admitted just before P1 is stored after P3 and resurrects a half thread dir. |
| T5 | **Crash in the middle of archive or purge** | Every step is idempotent and crash-ordered: archive file, then verification, then a create-once marker, then the content drop (A5 resumable: re-running `archive --drop` on an archived thread re-verifies and continues). Tombstone first, then removal; `confirm` re-run after P1 continues from the existing tombstone. Section 7. |
| T6 | **Key loss for an encrypted archive** | Active content is dropped only after a full decrypt-and-compare verification **and** a check that the key file is present. Read-back shows `keyPresent`. Losing the key after the drop makes that archive unreadable: that is the stated cost, and it equals crypto-shredding. |
| T7 | **A peer tries to grant itself or the agent more power** | Policy is read only from local files: the host-level owner/org file and the profile's request file. Nothing in a message can change policy. An owner-signed policy is verified against the owner key in the local `config.json`, never against a key a message supplies. |
| T8 | **Stale or tampered policy file** | One validator module (pattern of `lib/a2a-binding.mjs`). A corrupt, conflicting or unverifiable policy falls back to **today's built-in behaviour**, which is the safe side for retention: keep content, refuse new destructive operations. Doctor reports it as degraded. A same-user writer can still replace the file with a *valid* unsigned `operator-local` one; that is T10, and read-back always shows `policySource` and `policyHash` so the change is visible. |
| T9 | **Restoring into the wrong identity, or restored content waking a model** | The archive is bound to the profile pubkey (checked after decryption). Restore writes only to the thread store and never changes a ledger state. Restored messages are therefore never re-queued. |
| T10 | **The agent passes `--operator` itself** (policy set, `--accept-unresolved`, owner override) | `--operator` is same-user privilege, not authenticated (identity-model doc): any session can type it. So it is **not** a boundary against the agent. Mitigations: `policy set --operator` refuses when a harness turn is detected (`CLAUDECODE`, `A2A_TURN_*`; best effort); the policy file lives outside the default sandbox write scope; every `--operator` use is audited. An unsandboxed harness (e.g. Codex full access, skip-permissions) is the stated residual (Q12). |
| T11 | **Tombstone and audit growth** | Tombstones are never pruned in v1 and count toward `budgetOk`, so a purge-heavy agent eventually hits `thread_budget:*` (fails safe: new content skipped, nothing replayed). Size bound in section 6; expiry is Q13. The audit file is appended by the CLI only and is never rotated by these operations. |

## 4. Policy model

### 4.1 Layers and precedence

```
org policy (host)      ceiling/floor, allow-flags        signed by org key, or operator-local
  └ owner policy (host) ceiling/floor, allow-flags        signed by owner key, or operator-local; only NARROWS org
      └ profile default  today's values (env/built-in)     source "env:..." or "builtin"
          └ agent request (profile)  ttl / disabled          only within the effective [floor, ceiling] and allow-flags
```

* Effective bounds: `floor = max(org.floor, owner.floor)`, `ceiling = min(org.ceiling, owner.ceiling)`. Allow flags are combined with
  AND. If `floor > ceiling`, the result is `policy_conflict`: all layers are ignored, behaviour is today's, and doctor reports degraded.
* **No silent clamping of a new request.** An out-of-range request is refused (`ttl_below_floor`, `ttl_above_ceiling`,
  `disable_not_allowed`), nothing is written, and the effective state is returned. If an *already stored* request later falls outside
  a changed owner policy, the owner policy wins and the read-back shows `agentRequest.overridden: true` with the reason.
* With no org/owner file, the built-in defaults reproduce today exactly: threads TTL = `A2A_RETENTION_DAYS` (30, or disabled when
  `<= 0`/NaN, see 2.3), `floor = 30`, `ceiling = 365`, `allowDisable` per Q3, archive/purge **not allowed**. Floor and ceiling bound
  only the **agent request**; they never re-interpret an operator's env value (an env TTL of 10 stays 10).

### 4.2 Where policy lives and how it is validated

| Layer | File | Writer | Validation |
|---|---|---|---|
| org / owner | `~/.unicity-a2a/policy/retention-policy.json` (override `A2A_POLICY_ROOT`). Host-level, outside every project and profile, outside the default sandbox write scope. | `a2a-identity.sh policy set --operator` (local operator; not a boundary against the agent, T10/Q12), or a file dropped in place that carries a valid signature | `lib/a2a-retention-policy.mjs` (new, phase 1): strict schema. `sig` is optional BIP-340 (`schnorrVerify`, `lib/a2a-thread-crypto.mjs`) over `sha256(canonical JSON without sig)`, checked against `issuer`. `issuer` must equal the profile's configured owner (`owner_npub` in `config.json`), or the org key pinned in the same host file by the operator. An unsigned file is accepted only as `source: "operator-local"` and labelled as such. |
| profile default | none (env and code constants) | n/a | Reported as `source: "env:A2A_RETENTION_DAYS"` or `"builtin"` |
| agent request | `<stateRoot>/.claude/agent/retention.json` (`{schema, rev, threadsContent: {ttlDays}|{disabled:true}, setAt, setBy}`) | Only `a2a-thread.sh retention set` (CLI), gated by the **active binding owner** (same rule as `sendGate` in `lib/a2a-identity.mjs`; legacy root: unchanged project rule; `--operator`: same-user override, audited) | Same module, single reader. A corrupt file is ignored (today's behaviour) and reported as `agentRequest: {corrupt: true}` |

`binding.json` is still read only through `bindingOf` (`lib/a2a-binding.mjs`). The policy module calls `bindingOf`/`sendGate` and
never parses the binding itself. Writes use the established idiom: tmp `O_EXCL` + fsync + rename under `Inbox.withLock('retention')`,
compare-and-set on `rev`. A concurrent change gets `rev_conflict` plus the current state.

### 4.3 Policy rules (v1 vocabulary)

```json
{ "schema": "a2a-retention-policy/1", "issuer": "<owner hex>", "issuedAt": "2026-12-08T00:00:00Z", "profiles": ["*"],
  "threadsContent": { "minTtlDays": 30, "maxTtlDays": 365, "allowDisable": true },
  "archive": { "allow": false },
  "purge":   { "allow": false, "minClosedHours": 24, "allowInWokenTurn": false },
  "sig": "<128 hex, optional>" }
```

Only `threadsContent` becomes agent-mutable. Spool, bridge, seen-set and outbox retention stay operator/host settings and are
reported as `mutable: false` (open question Q5 covers the outbox gap).

## 5. Operations

All operations are new subcommands of `a2a-thread.sh` (`lib/a2a-thread-cli.mjs`). Exit codes: 0 ok, 2 refusal, 3 not found (as that
CLI uses them today), plus a **new** 4 for verification failure. Every refusal prints `{ok:false, code, reason, effective}` with `--json`.

### 5.1 Common gates (checked first, in this order)

| Code | Condition |
|---|---|
| `feature_disabled` | The phase flag `retention.agentControl` (or `.archive` / `.purge`) in `a2a-wake.json` is not `true` |
| `binding_<state>` / `binding_corrupt` / `binding_not_owner` | `sendGate` refusal, passed through verbatim: binding not active, unreadable, or caller is not its owner (no `--operator`) |
| `threads_disabled` | `thread.enabled` is false (thread operations only; read-back still works) |
| `policy_conflict` / `policy_invalid` | Effective policy could not be computed (destructive ops refused; read-back works) |
| `woken_turn` | Destructive op (shorten TTL, archive-drop, purge) inside a harness turn woken by a message **of the same tid**, unless `purge.allowInWokenTurn`. The worker would pass a **new** `A2A_TURN_TID` to headless harnesses (it does not today). Defence in depth only: the env is not authenticated, and bridge `session` turns never get it (U6 covers them). |
| `lock_busy` | `thread-<tid>` / `ph-<tid>` / `mf-<mid>` not obtained within the timeout (retry; nothing changed) |

### 5.2 "Unresolved": the exact predicate

A thread T is **unresolved** if any of the following is true. It is evaluated under the thread lock against the spool ledger (the
single delivery truth) and the thread store.

| # | Source | Unresolved when | Refusal code |
|---|---|---|---|
| U1 | spool records of T's inbound mids (alias `env|author|mid`) and of queued records whose body carries `thread.tid = T` | state in `received, queued` (includes `thread_hold`), `leased, dispatched, started, reply_queued`; or `finished` while a correlated reply outbox record is not settled; or in `ambiguous, needs_approval, review, quarantined, failed`. Resolved: `replied, skipped, denied, loop_suppressed, context_only`, `classified` without a wake verdict, `finished` with nothing outstanding. | `unresolved_inbound` |
| U2 | outbound manifests `threads/T/out/*` | `ThreadStore._hasOutstanding(man)` (pending, relay_accepted awaiting a receipt, failed not final), the same predicate `redactOld` uses | `unresolved_outbound` |
| U3 | outbox records `sha256(mid|recipient)` of T's mids, plus receipts/replies we owe for T's inbound messages | state in `creating, pending, sending` | `unresolved_outbox` |
| U4 | `held` recipients | **Purge/archive-drop only:** a `held` recipient counts as done for automatic retention (`_recipientDone`), but dropping its bytes makes `resend` impossible. Refused unless `--drop-held` | `held_recipients` |
| U5 | `threads/T/placeholders.json` | any placeholder not yet declared lost, any outstanding sync rid for T, or a pending `backfill-request.json` / `.taken` job | `unresolved_gap` |
| U6 | bridge delivery for any of T's inbound records | `answerStatus` is `open`, or a durable submit is unresolved (already implied by U1 states; checked explicitly for the `session` harness) | `unresolved_bridge` |

Two points:

* **A durable upstream receipt is not terminal processing.** `receipted` on our manifest means only that the peer persisted our
  message. Our `received` receipt to a peer means only that we persisted theirs. U1 needs terminal local processing, not a receipt. U2
  needs `receipted` (or done-without-receipt), and that is exactly why the peer still holds a copy and why tombstoned mids must never
  be requested from it (section 6).
* Lost placeholders do not block. Their mids are written into the tombstone as `lostMids`, so a late arrival is context-only and never
  wakes a model.

`--operator --accept-unresolved failed|review|quarantined` lets the operator pass U1 for those terminal-but-reviewable states only.
It is audited. No flag passes U2, U3, U5 or U6.

### 5.3 `retention set-ttl <days>` / `retention disable` / `retention default`

```
request -> gates(5.1) -> validate(policy module) --out of range--> REFUSED {code, effective}   (nothing written)
                                   \--ok--> CAS write retention.json (rev+1) -> APPLIED {effective, rev}
worker: re-reads policy on mtime/rev change (at most every 60 s) -> next redact pass uses the new TTL; worker-status.json gets retention.rev
```

* `set-ttl` shorter than the current effective TTL counts as destructive for the `woken_turn` gate. Longer does not.
* `disable` sets `{disabled:true}` and needs `allowDisable`. Automatic thread redaction for this profile stops. The doctor warns as
  the store approaches `budgetOk`.
* `default` removes the request (back to the profile default).
* The new TTL applies only to the **automatic** pass. It is evaluated by storage age exactly as today. A shortened TTL never removes
  anything `redactOld` would skip (outstanding recipients, `keep`).

### 5.4 `close <tid>` / `reopen <tid>` (local marker, phase 2)

`close` writes `threads/T/closed.json` `{closedAt, by}` create-once (refused while unresolved). **A closed thread is not frozen.** A
new message stored after `closedAt` reopens it implicitly: the marker is treated as stale, and `purge`/`archive` refuse with
`not_closed`. Peers are not told.

### 5.5 `archive <tid>` / `restore <archive>` (phase 2)

```
archive:  PRE  closed (or --no-close-required for archive-without-drop), not unresolved, archive.allow
          A1 build plaintext stream -> EncryptStream -> archive/<aid>.partial (O_EXCL)   key -> keys/<aid>.key create-once 0600
          A2 fsync, link() to archive/<aid>.a2aarc, fsync dir
          A3 VERIFY: re-open, decrypt fully, recompute each mid (midOf) and sig (schnorrVerify where present),
             compare per-file sha256 with the live files read under the thread lock      --fail--> ARCHIVE_UNVERIFIED (nothing dropped)
          A4 threads/T/archived.json {aid, archiveSha256, verifiedAt, fileCount} create-once
          A5 (only with --drop) re-check unresolved + key file present + archive sha == marker, then redact every message,
             manifest and pin exactly like redactOld but ignoring age; redact T's outbox bodies and outbound excerpts
          A6 audit line
restore:  PRE  same profile (pubkey in the decrypted header), archived.json present, key present, version supported
          R1 decrypt and authenticate the WHOLE archive into memory/tmp before writing anything (STREAM final-record check)
          R2 per file: create-once if absent; replace only a REDACTED record whose mid equals the restored one; any other
             difference -> restore_conflict (nothing further written)
          R3 replace archived.json with {..., restoredAt}; archive file is kept; audit line
```

* Restore **never changes a ledger state**. A restored message is never queued, so it never wakes a model. A2A dedup is unaffected,
  because spool records and aliases were never removed.
* Archive without `--drop` is a plain encrypted export. It is useful on its own and lower risk.
* Refusal codes: `not_closed`, `archive_not_allowed`, `archive_unverified`, `archive_key_missing`, `archive_profile_mismatch`,
  `archive_version_unsupported`, `archive_corrupt`, `restore_conflict`, `not_archived`.

### 5.6 `purge plan <tid>` / `purge confirm <nonce>` (phase 3)

```
plan:     PRE  closed for >= purge.minClosedHours, not unresolved, purge.allow
          write threads/purge-plans/<nonce>.json {tid, mids, planHash, createdAt}; print what will be removed and what is KEPT
confirm:  PRE  plan exists, age >= cool-off (default = minClosedHours, at least 1 h), re-check ALL of 5.1 + 5.2, planHash unchanged
          (P1-P3 run holding thread-<tid>; _ingest takes the same lock around its tombstone check + store write, see T4)
          P1 threads/tombstones/<tid>.json create-once  {v, tid, purgedAt, mids[], lostMids[], genesisAuthor, participants[],
             firstSeenAt, policyHash}
          P2 redact spool records of T (body/raw/answer) and outbox/outbound bodies (same update idiom as Inbox.redactOld)
          P3 remove threads/<tid>/ files by exact name through safeDebrisDir/openSafeDir (msgs, out, replies, placeholders,
             closed.json, archived.json, thread.json, then the dirs); index.lines entries are kept
          P4 audit line in threads/retention-audit.jsonl {t, op, tid, mids:n, actor, policySource, policyHash} (no content)
```

* An archived thread may be purged. The archive file and key are **not** removed unless `--include-archive` is given. With that flag,
  the key file is unlinked first (crypto-shred), then the archive.
* Bridge prompt/answer files of T's records are removed only if `BridgeStore.prune` would remove them (finished deliveries). Otherwise
  they are left and listed in the result.
* Refusal codes: `purge_not_allowed`, `not_closed`, `closed_too_recently`, `plan_missing`, `plan_stale`, `cooloff_pending`, plus every
  U-code.

## 6. Replay-suppression minimum

**Kept after purge, always:**

1. **Spool ledger records and alias files** of every inbound mid of T: id, state, stages, events, `pruned`. These are never deleted.
   A dangling alias would re-open replay (section 2.2).
2. **Daemon seen-set and cursor**: untouched.
3. **Outbox records** of T's own mids, with the body blanked: they remain the dedup key for our sends and for receipt matching.
4. **Tombstone** `threads/tombstones/<tid>.json`: sorted mids (64 hex each, **our own included**: they have no inbound record, so
   only the tombstone stops them resolving `missing`), `lostMids`, `genesisAuthor` and `firstSeenAt`, so `_threadsOf` per-peer
   counting is not reset by a purge (it is a **lifetime** count for unauthorized authors: without this a purge would raise their
   cap), and `participants` (keys only), so the graph can treat the purged genesis as known.

The alias (item 1) is what stops re-ingestion of kept inbound mids; the tombstone is what stops the **gate** from treating purged
mids as gaps. Both are needed.

**How each component treats tombstoned mids** (phase 3 code, honoured **unconditionally** once shipped, even with the flag off):

| Path | Behaviour |
|---|---|
| `_ingest` (live, same or new outer event) | Normally unreachable (alias `dup`). If reached (e.g. a record whose alias was lost): mid in tombstone → spool record `skipped`, reason `thread:purged`. No store write, no wake. |
| `_ingestBatch` (recovery) | tombstoned entries dropped before verification (saves the signature budget; `Inbox.put` would return `dup` anyway) |
| gate outcome of a parent | new outcome `purged` = treated like `opaque` (no hold, no placeholder, no sync, no backfill) |
| `_serve` | `unknown_thread` (as today without `thread.json`) |
| new mid (not tombstoned) citing a purged parent | delivered normally with flag `history_purged`, rendered like `GAP` ("earlier history was deleted locally") |
| new mid on a tid whose genesis was purged | graph seeded from the tombstone (`participants`, `genesisAuthor`) as genesis-known; otherwise it would sit unverified, count against `maxUnresolvedGenesisPerPeer`, lose the `self_not_participant` / `not_participant` checks and end as `unverified_thread` |
| genesis re-arrival (`mid == tid`) | suppressed (tid is in `mids`) |
| `findMessage` / `index.lines` | entries of purged mids are skipped via the tombstone (a stale entry otherwise falls back to a scan of every thread) and dropped on the next rebuild |

**Size bound.** Each mid costs about 67 bytes, so a tombstone is roughly `67 * (messages + lostMids) + 300` bytes. 10 000 messages
come to about 0.7 MB. Tombstones count toward `budgetOk`. They are never compressed into a probabilistic filter: a false positive would
silently drop a legitimate message. Retained spool records stay as they are today after `redactOld`. Purge does not reduce them.

**Wording rule.** CLI output, read-back and docs say "purged locally (ids and delivery metadata kept for replay protection)". They never
say "erased" or "deleted permanently".

## 7. Interaction with ledger, threads, bridge and worker

* **Ledger.** Archive and purge only *redact* spool records, through the same update path as `Inbox.redactOld`. `Inbox.rewind`
  already refuses a pruned record, so a purged message can never be re-run by an operator rewind.
* **Thread service.** Read and write the store only under `withThreadLock(tid)`, then `ph-<tid>`, then each `mf-<mid>`. The
  established `mf-<mid>` → outbox-record order (AGENTS.md) is kept. The CLI runs in its own process and cannot invalidate the
  worker's in-memory caches: `_graph` already rebuilds when a known file vanished, but `_pend`/`_u` are refreshed only hourly, so every
  reader of a manifest or message must treat a vanished file of a tombstoned mid as done (phase 3 test).
* **Worker.** It is the only automatic actor. Its hourly `threadStore.redactOld(ret)` takes `ret` from the effective policy instead of
  the raw env. With no policy the value is identical. Archive and purge run only from the CLI. The worker never initiates them.
* **Bridge.** No new behaviour. U6 consults `answerStatus`. Purge removes bridge files only under the prune rules. Host-level
  `deliveryTtlDays` is not agent-mutable.
* **Daemon.** No change. The tombstone check sits in the thread service (worker), after `classify-inbound.sh`, which stays the only
  authorization decider.
* **Handoffs** (rebind, worker restart, bridge takeover). All retained state lives in the profile state root and moves with the
  binding. Archives are bound to the profile pubkey, not to a native session. Catch-up after a handoff works as today. Tombstones only
  remove purged mids from consideration.

## 8. Archive format

Recommendation: **reuse, do not invent.** Encryption is the STREAM construction already in `lib/a2a-share-lib.mjs`
(`EncryptStream`/`DecryptStream`, AES-256-GCM, 8-byte nonce prefix + 32-bit counter, final-record flag), with a **domain-separated AAD
label** `a2a-archive/1` instead of `a2a-share/1` (a one-parameter change to the existing class, see Q7). The integrity of the contents
uses the thread layer's own primitives (`midOf`, `schnorrVerify`, `sha256hex`).

```
file  = "A2AARC\n" || header_json "\n" || ciphertext
header_json (cleartext, minimal) = {"format":"a2a-thread-archive","v":1,"alg":"AES-256-GCM-STREAM/1","aad":"a2a-archive/1",
                                    "chunk":1048576,"aid":"<32 hex>","createdAt":"..."}
plaintext (JSON lines):
  {"kind":"header","aid":..., "v":1, "profile":"<pubkey hex>", "tid":..., "files":[{"path":"msgs/<mid>.json","sha256":...,"size":...}, ...]}
  {"kind":"file","path":"thread.json","b64":"..."}  ... one per file (thread.json, msgs, out, replies, placeholders, closed.json)
  {"kind":"end","count":N}
```

* The cleartext header carries no tid, topic or participants. Today `aadOf` hard-codes `"a2a-share/1" || final-flag`, so the header
  is **not** authenticated by the AEAD itself. Recommended: the label parameter takes `"a2a-archive/1|" || sha256(header bytes)`, so
  every record authenticates the exact header (and `aid`). The `aid` and `v` are also repeated inside the plaintext and compared.
  `chunk` must pass `checkChunk` (4 KiB–16 MiB) before any read.
* **Versioning.** Restore accepts `v` it knows and refuses anything else (`archive_version_unsupported`). A future `v2` adds a reader
  and never changes `v1`.
* **Key custody.** One random 256-bit key per archive (`newKey`), stored at `~/.unicity-a2a/archive-keys/<aid>.key`, 0600, read through
  `readSecretFile`. This is host-level and outside the profile and project. The key is never derived from the identity key: that key
  is readable by the session, and a rotation or revoke must not brick archives. Exporting the key is the operator's job. Read-back shows
  only `keyPresent: true|false`, never the path contents.
* **Storage.** `<stateRoot>/.claude/agent/a2a/archive/<aid>.a2aarc`, 0600, in a 0700 dir. Never uploaded. `a2a-share` is not involved.
* **Verification** (A3) is mandatory and repeated on restore (R1). Nothing is dropped or written on any mismatch.

## 9. Read-back

Delivered by `a2a-thread.sh settings [--json]` (also `a2a-identity.sh show --settings`). It is printed in short form by the
SessionStart arm hook (`a2a-session-arm.sh`) on connect, and announced as one content-free line in the next wake prompt when the
effective `rev` changed ("A2A settings changed (rev 7 → 8); run a2a-thread.sh settings"). It contains no key material, tokens, key-file
contents or message text.

```json
{
  "schema": "a2a-profile-settings/1",
  "generatedAt": "2026-12-08T12:00:00Z",
  "rev": 8,
  "policyHash": "sha256:9f2c...",
  "profile": { "id": "<64 hex pubkey>", "kind": "profile", "bindingState": "active", "epoch": 3 },
  "threads": { "enabled": true, "gapTimeoutSec": 120, "catchUpSec": 3600, "receiptWaitSec": 90, "contextMessages": 8 },
  "retention": {
    "threads.content": {
      "enabled": true, "ttlDays": 60,
      "scope": "this profile's thread messages, outbound manifests, reply pins",
      "action": "redact: raw, text and sig blanked; mid, tid, author, parents, ts, kind kept",
      "age": "local storage time (prov.receivedAt), never the sender ts",
      "nextDeadline": { "oldestEligibleAt": "2027-01-02T09:14:00Z", "eligibleNow": 0, "skippedOutstanding": 2 },
      "source": "agent-request",
      "agentRequest": { "ttlDays": 60, "setAt": "2026-12-08T11:58:00Z", "overridden": false },
      "mutable": { "byAgent": true, "minTtlDays": 30, "maxTtlDays": 365, "disableAllowed": true, "policySource": "operator-local" }
    },
    "spool.content":       { "enabled": true, "ttlDays": 30, "action": "redact body/raw/answer of finished records; record and alias kept", "source": "env:A2A_RETENTION_DAYS", "mutable": { "byAgent": false } },
    "spool.unauthorized":  { "enabled": true, "ttlDays": 7, "action": "redact skipped/denied/failed; review/quarantined at 14; quota skeletons deleted at 14", "source": "builtin", "mutable": { "byAgent": false } },
    "bridge.deliveries":   { "enabled": true, "ttlDays": 7, "action": "remove prompt/answer files of finished deliveries, then the record", "source": "host:bridge-config", "mutable": { "byAgent": false } },
    "daemon.seenSet":      { "enabled": true, "window": "lookback 3 d + skew 2 d", "action": "forget relay event ids the relay can no longer offer", "source": "builtin", "mutable": { "byAgent": false } },
    "outbox.bodies":       { "enabled": false, "action": "none (not redacted today, see design 2.3)", "source": "builtin", "mutable": { "byAgent": false } }
  },
  "operations": {
    "archive": { "allowed": false, "reason": "policy:archive.allow=false" },
    "restore": { "allowed": true },
    "purge":   { "allowed": false, "reason": "phase_not_enabled", "minClosedHours": 24, "allowInWokenTurn": false }
  },
  "budgets": { "threadStoreBytes": 1843200, "totalMax": 67108864, "authorMax": 8388608 },
  "notGuaranteed": ["copies held by peers, relays, backups, snapshots and harness transcripts", "ids and delivery metadata are retained"]
}
```

## 10. What this design does NOT guarantee

* **No erasure.** Ids, states, stages, timestamps, author keys, DAG structure and tombstones remain. Purge is local content removal plus
  retained replay metadata.
* **Nothing outside this host's A2A state.** Peers keep their copies (a `receipted` recipient holds ours), relays keep events until
  their own retention expires, and backups, filesystem snapshots, swap and SSD remanence keep whatever they captured. Harness
  transcripts (Claude Code session logs, Codex sessions), terminal scrollback and any file the agent wrote from message text are
  untouched.
* **No protection against a hostile same-user process.** It can read the identity key, edit policy and request files, or delete files
  directly. The guarantees cover the supported CLIs and the worker only (identity-model threat model).
* **No guaranteed future readability of archives** after key loss, and no tamper-proof audit log: the audit file is append-only by
  convention, not cryptographically chained.
* **No peer-visible semantics.** Closing or purging does not stop peers from sending. New messages arrive flagged `history_purged`.

## 11. Phased rollout

Each phase sits behind its own flag in `a2a-wake.json` → `retention` (`readBack` is always on once shipped because it is read-only;
`agentControl`, `archive`, `purge` default `false`). Each phase ships alone and is reviewed by Opus with an Astra pass, per the
repository's model policy. With flags off, retention, delivery and wake behaviour is identical; the only change once phase 0 ships is
read-only output (the `settings` command, a `retention` field in `worker-status.json`, the SessionStart line). With no policy files the
worker's effective TTL must equal today's `Number(env ?? 30)`, including the `<= 0`/NaN-disables case (a phase-1 test). The phase-3
tombstone reader is unconditional but a no-op while no tombstone exists. Not enabled on the Windows pilot.

| Phase | Ships | Test plan (hermetic, added to both CI lists) | Rollback |
|---|---|---|---|
| **0 read-back** | `settings` command, doctor `retention` section, `worker-status.json.retention`, SessionStart line | Output matches env/builtin for legacy and profile roots. A secret scan of the output finds no key, token or path contents. Every existing suite passes unchanged. Corrupt config is reported, not fatal. | Remove the command. Nothing is written to disk. |
| **1 policy + TTL** | `lib/a2a-retention-policy.mjs`, `retention set-ttl/disable/default`, worker reads effective TTL | Hierarchy matrix (org/owner/default/request; floor > ceiling). Every refusal code returns the effective state. CAS race between two setters. Signature valid, invalid, wrong issuer, unsigned. Corrupt request falls back to today's behaviour. Non-owner session or revoked binding refused. A crafted inbound message cannot reach any of it (classifier test). Worker applies the new TTL within 60 s, and `redactOld` still skips outstanding recipients. | Flag off: request file ignored (left on disk), env/builtin TTL in force. |
| **2 close + archive/restore** | `close/reopen`, `archive [--drop]`, `restore`, AAD label parameter | Crash injection at A1–A6 and R1–R3 (pattern of the `_beforeRename` seam). Key missing before and after the drop. Bit flip, truncation, reorder, wrong `v`/`alg`/`aid`/profile. Restore is idempotent and after new messages gives `restore_conflict` or a merge. No ledger state changes and no wake (fake harness counts zero turns). Every U-code with a live child held on a placeholder, a due receipt, a sending outbox record, an open bridge window. | Flag off: archive refused, **restore stays available**. Dropped threads equal today's redacted skeletons. |
| **3 purge + tombstones** | `purge plan/confirm`, tombstone reader in `_ingest`/`_ingestBatch`/gate/`_serve`, `history_purged` flag | Replay matrix: same event id; second outer wrap of the same envelope; recovery batch entry; sync request for a tombstoned mid (we neither answer nor ask); late arrival of a lost parent; genesis re-arrival; new mid on a purged tid. Deterministic interleavings purge-vs-ingest, purge-vs-pump, purge-vs-placeholder tick. Crash after P1/P2/P3. `_threadsOf` count unchanged. Tombstone size bound. Audit line written. | Flag off: purge refused. **Tombstones keep being honoured**: the reader is not behind the flag, otherwise replay would reopen. |

## 12. Open questions for the owner

| # | Question | Recommendation |
|---|---|---|
| Q1 | How is owner/org policy authenticated: owner-signed (BIP-340 by `owner_npub`) or an operator-local unsigned file? | Accept both, labelled by `policySource`. v1 uses operator-local. Require a signature only for org-distributed policy, once an owner signing tool exists. |
| Q2 | Default floor: may an agent shorten its thread TTL below today's 30 days without owner policy? | No. Floor 30 by default. Only owner policy lowers it. |
| Q3 | May an agent disable automatic cleanup by default? | Yes (keeping longer is not destructive), bounded by the store budget, with a doctor warning at 80 %. |
| Q4 | Purge default and cool-off? | Off unless owner policy allows it. `minClosedHours` 24. Never inside a turn woken by the same thread. |
| Q5 | Fix the existing gap that outbox `body` and the outbound-ledger `sent` excerpt are never redacted? | Yes, in a separate small PR, applying the same `A2A_RETENTION_DAYS` to settled outbox records. Not bundled with this feature. |
| Q6 | Archive key custody: per-archive random key file, key derived from the identity key, or passphrase? | Per-archive random key at host level (`~/.unicity-a2a/archive-keys/`). The operator exports it separately. No derivation from the identity key. |
| Q7 | Reuse share-lib STREAM unchanged (AAD `a2a-share/1`) or add a label parameter (`a2a-archive/1`)? | Add the label parameter (domain separation) and include the header digest in it (section 8). Same construction, reviewed once; share stays byte-identical. |
| Q8 | Should "closed" ever be signalled to peers? | No. Local marker only, no wire change. |
| Q9 | A new message on a purged thread: deliver flagged `history_purged`, or drop? | Deliver flagged. Only tombstoned (old) mids are suppressed. |
| Q10 | Can `failed`/`review`/`quarantined` records block purge forever? | They block by default. The operator passes them with `--accept-unresolved`, which is audited. |
| Q11 | Should spool content TTL (`spool.content`) also become agent-mutable per profile? | Not in v1. Revisit after phase 1 has run. |
| Q12 | `--operator` is typeable by the agent (T10). Should policy writes require a step a sandboxed agent cannot do (edit the host file by hand only, no CLI writer)? | Yes for org/owner policy: no CLI writer in v1, file edited by the owner outside the sandbox. Keep `--operator` for request-level overrides, audited. |
| Q13 | Tombstones: keep forever, or expire them (e.g. after N x the relay/peer retention horizon)? | Keep forever in v1 (cheap, and peers may re-serve indefinitely). Revisit with real sizes. |
| Q14 | Should `purge confirm` execute in the CLI or hand the confirmed plan to the worker (single process with ingest and the caches)? | Worker-executed is simpler to make race-free; decide before phase 3. |

## 13. Rejected alternatives (brief)

* **Deleting spool records on purge**: re-opens replay through dangling aliases (section 2.2).
* **A Bloom filter instead of a mid list**: false positives drop legitimate messages.
* **A peer-visible `a2a.thread.close` verb**: a wire change, and it invites peer-driven deletion (T2).
* **Clamping out-of-range requests silently**: the agent would believe a TTL that is not in force. Explicit refusal plus effective state
  is required.
