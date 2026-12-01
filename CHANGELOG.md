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
* **Security: a peer can no longer get authorized under someone else's npub.** The registry used to match the *peer-claimed* npub stored
  on a pending entry before decoding the npub the owner typed, so `/authorize-agent <teammate-npub>` could grant a stranger's key. An npub
  now resolves by its decoded key only, and a stored npub is kept only if it decodes to the entry's own pubkey (present since the first
  registry release; fixed here). Names and intros stored for unknown senders are length-capped.
* **Intake no longer has message-size cliffs.** No message- or list-sized value goes through `jq`/bash command-line arguments any more
  (a single 25 KB message of control characters used to fail intake permanently; ~230 unknown senders silently froze the owner's pending
  list; ~7 large DMs broke the polling fallback). The unclassified backlog the legacy state file carries is capped (500, oldest overflow
  is stamped `overflow` and stays in the durable spool). The stamp pass is linear. Measured: 3000 messages x 20 KB (61 MB) runs in ~30 s
  per hook, under the daemon's 60 s timeout.

### Behaviour changes to know about

* A registry write that cannot get its lock **fails with exit 75** instead of proceeding unlocked.
* A `denied` peer is never re-authorized by an automatic path; only `authorize --owner` does.
* A classifier stamp failure is retried (the message stays unclassified) instead of being marked classified.
* A team lease is renewed only by its holder; claiming over a still-valid lease is refused. An event is marked seen only after its
  writes succeeded; a poison event is parked after 5 attempts (`event-fail`).
* `a2a-wake.sh disable` waits up to 30 s for the worker and exits 3 (restoring `enabled`) if it does not stop.
* A crashed turn with no process proof is `ambiguous` (operator decision) unless the build proved it never spawned.
* With threads enabled, `a2a-send` refuses plain messages unless `--legacy`.
* **A wake worker's workspace may not be `/`, your home directory, the project, an ancestor of the project, or a directory that is or
  sits inside another project** (a dedicated directory such as `~/a2a-workspaces/<name>` is what the docs always asked for). A worker
  whose existing config violates this reports `wake_config_invalid` and does not start until you point it at a dedicated directory.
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
* Residual risks (reused pid on the same boot, wall-clock bridge lease renewal, macOS-only paths covered by forced-fallback tests only):
  see the audit document.

### Verification at release

See "Release verification" in [`docs/a2a-upgrade.md`](docs/a2a-upgrade.md#release-verification-110): hermetic suites on Ubuntu and emulated macOS CI, four
real-relay live checks with real Claude and Codex, and a verbatim run of the upgrade procedure on a real project.
