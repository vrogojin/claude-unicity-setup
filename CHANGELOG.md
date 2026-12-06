# Changelog

## Unreleased

* **Pilot kit, round 3: the model may write the pilot dir.** `verify`/`status`/`inject`/`teardown` first walk `state/` and `project/` with `lstat` and refuse any
  symlink, junction or hard link (every realpath inside the pilot dir); `verify` copies the inbox with an explicit link-refusing walker into a random folder INSIDE
  the pilot dir, removes only that folder, and checks the real answer's stamp against the stamp the probe's own server run wrote. The trust anchor for the global
  config is the operator: `setup` prints a teardown key (`--expect-sha256 <hex>|none`), `status` and `teardown` require it (exit 3 without it) and compare the
  current config AND the backup against it; `teardown` also requires `--desktop-closed`. All writes are `O_CREAT|O_EXCL|O_NOFOLLOW` on random names then
  renamed; the state file's `platform` is ignored; CRLF configs redact usefully; unexpected errors print a code and a hint. README: PowerShell/cmd command lines.
* **Pilot kit: state file treated as untrusted, no config values printed.** `pilot.mjs teardown --restore-global` now needs `--expect-sha256 <hash printed by setup>`, recomputes the global-config and backup
  paths (they must equal what `pilot-state.json` recorded, else it refuses), never deletes the global config, and `verify` always spawns `process.execPath` (never the state file's node path); the state file is
  schema-validated. The teardown diff prints only section headers, key names and `trust_level` (every value, comment and multi-line continuation redacted). The final cleanup deletes only setup-created files of a
  marked `a2a-pilot-XXXXXX` dir directly in the OS temp dir (no links). The CLI runs through a symlinked path (realpath main check) and an unknown/absent subcommand prints usage and exits 2. `verify` has 16 checks
  (UTF-8 byte cap, now 12000 bytes in scoped mode so it can trigger; reply-to-reply refusal). Trust snippet uses `realpath.native`; `Next:` hints print the README command.
* **Scoped pilot kit hardened for a Windows Codex Desktop machine.** `docs/kits/mcp-scoped-pilot/pilot.mjs` is now the ONE operator script (`setup|inject|verify|status|teardown`, plain Node, no shell/PowerShell/encoded
  commands): disposable dirs in the OS temp dir, project-only `.codex/config.toml` (TOML literal strings for Windows paths), a COPY + SHA-256 backup of the global Codex config (never edited by the kit), 14-check `verify`
  (wrong-ref identical refusals, repeated-reply refusal, answer provenance stamp), `teardown` that diffs the global config, offers `--restore-global`, and never deletes the snapshot on a hash mismatch. Server fixes (scoped mode):
  reply-to-reply is a plain refusal (no `ack` hint), reply cap counts code points (plus a UTF-8 byte cap), answers carry a `stamp`. README: Windows/macOS/Linux-neutral, expanded unverified list, "Divergence after PR #93". Tests: `node test/a2a-pilot-kit.test.mjs`.
* **Scoped single-reference MCP mode for a Codex Desktop pilot (hermetic tests only; Desktop behaviour unverified).** `a2a-mcp.mjs --scoped --ref R --peer K --state DIR [--thread T]`
  (`lib/a2a-mcp-scoped.mjs`) exposes exactly `a2a_read` (the one bound message, fenced as UNTRUSTED PEER TEXT, read-only/repeatable) and `a2a_reply` (one answer, max 4000 characters, refused not
  truncated, no `to`: only the bound message's sender, which must equal `--peer`). Every other reference gets the same fixed "no such message" before any disk access. No share/ack/list tools, no
  resources/prompts, no identity/config/registry/env reads, no paths in output; strict launch-argument parsing. Answers go through the new shared `lib/a2a-session-answer.mjs`
  (`recordSessionAnswer`), now also used by `a2a-session.mjs reply|ack` (behaviour unchanged). `fence` exported from `a2a-adapters/prompt.mjs`. Pilot kit with injector, config writer and probe client:
  [`docs/kits/mcp-scoped-pilot/README.md`](docs/kits/mcp-scoped-pilot/README.md). Tests: `node test/a2a-mcp-scoped.test.mjs` (CI + macOS emulation).
* **Harness-neutral A2A MCP server (hermetic tests only; non-Codex config shapes unverified against real binaries).** `lib/a2a-mcp.mjs` now serves `a2a_read/reply/ack` plus `a2a_share_upload|extract|fetch`
  (wrapping the real `a2a-share.mjs` CLI: same SSRF/size/hash/quarantine guards; project-only uploads, no credentials/URL/out-dir arguments). Caller authentication is pluggable
  (`lib/a2a-mcp-auth.mjs`): Codex turn metadata + nonce (unchanged), or a per-session launch binding (one-time nonce file consumed at startup, tied to the registered session record) for ACP/OpenCode/Goose/Gemini/Cline-style harnesses;
  everything else is refused. Print-only config blocks: `a2a-wake.sh mcp-config <harness>`, `a2a-doctor.mjs --mcp-config`. New skill `a2a-mcp` (+ AGENTS.md snippet). `a2a_reply` now rejects non-string text. Design and prior art: [`docs/a2a-mcp.md`](docs/a2a-mcp.md).
  Validation fixes: JSON-RPC conformance (notifications never executed/answered, client responses ignored, `-32700`/`-32600` with `id: null`, version negotiation, streaming 1 MiB line cap), sharing children killed on stdin close/SIGTERM and EPIPE-safe exit; launch bindings: trusted-directory check, `O_NOFOLLOW` re-check after the claim, id/file-name match, garbled expiry = expired, revoke under the consume lock (+ `a2a-mcp.mjs revoke`); upload: case-insensitive, wider credential denylist and `policy: public` behind `share.mcp.allow_public_upload`; Cline block no longer auto-approves upload/fetch; bridge Codex block pins `--auth codex`.
* **Interactive Codex wake (C2), opt-in, hermetic tests only, not yet verified against a real Codex.** New `codex-session` worker harness: an
  authorized DM puts a pointer-only message into the bound Codex thread's queue on the shared Codex App Server daemon (`thread/queue/add` with
  `threadId` + `clientUserMessageId` only; never `turn/start|steer|interrupt`, never override fields, approvals never answered, version-gated to the pinned
  0.163.0). The session reads/answers through the new stdio MCP server `lib/a2a-mcp.mjs`, authenticated by Codex's own turn metadata (thread id, turn id) plus a
  per-message nonce. Register inside the session with `a2a-bridge.sh register --harness codex` (or `a2a-wake.sh enable --harness codex-session`); doctor rows
  added. Wire, ledger stages and reply path unchanged. Design, risks, prior art: [`docs/a2a-codex-session.md`](docs/a2a-codex-session.md). Live gate:
  `test/a2a-codex-session-live.mjs` (not in CI, not yet run).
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
