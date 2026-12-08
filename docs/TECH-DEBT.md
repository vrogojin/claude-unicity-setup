# Technical debt register

This file lists known gaps that the owner decided to defer. Each entry says what is missing and why it is deferred. Every item here is owner-approved for deferral and is meant to be worked later by automation on the Praxis dev platform (nothing in this file is scheduled by hand). The A2A threat model these items belong to is in [`a2a-identity-model.md`](a2a-identity-model.md#threat-model-and-known-residuals). In short: the Claude Code sandbox has no read deny-list, so a hostile session in the project can read `identity.json` and impersonate the agent. The A2A state under `.claude/agent/a2a` is therefore not a security boundary against such a session. The items in the first section matter only for accidents and for the residual hardening value of the A2A state.

## A2A state-file hardening (deferred after PR #93 review round 23, owner decision 2026-12-06)

- **Parent-replacement race in `safeDebrisDir`** (`lib/a2a-safe-dir.mjs`). The gate lstats the trusted root, each parent and the directory, then opens the directory. A parent swapped for a symlink between those checks and the open (or between the checks and a later path operation) redirects the operation. Fix: a handle-anchored directory walk (openat-style: open the root, then open each component relative to the previous descriptor with `O_NOFOLLOW`). Node has no direct `openat`, so this needs either `/proc/self/fd/<fd>/<name>` chaining on Linux or a native helper.
- **Canonical-file operations through swapped parents.** Exact-name unlinks of the prompt, answer, tombstone and `.closed` marker (prune, heal, reopen), the source side of the quarantine renames, and fsync by path all go through plain paths. Round 23 added an lstat check of the canonical directory and of the trusted root right before them (`canonicalDirRefusal`). That stops static symlinks but not a concurrent swap.
- **Hardlink redirection of truncating or appending writes.** A file the worker opens by name to truncate or append (the worker-status temporary, `rescan`, thread `index.lines`) can be a hardlink, made by the session, to another file the same user owns. `O_NOFOLLOW` does not detect hardlinks. Fix: create-once temporaries (`O_EXCL`) everywhere, plus an `nlink == 1` check on files that are appended to.
- **Remaining unrestricted writes made before PR #93** (by path, following a symlink at the final component):
  - `.claude/agent/a2a/rescan`: `Inbox` (`lib/a2a-inbox.mjs`, rewind to `received`) and `ThreadService` (`lib/a2a-thread-service.mjs`) write it with `writeFileSync`.
  - Thread files written by `atomicWrite` in `lib/a2a-thread-service.mjs`: the temporary `<path>.<pid>.tmp` is opened without `O_EXCL`/`O_NOFOLLOW` before the rename.
  - `.claude/agent/a2a-wake.json.tmp.<pid>`, written by `a2a-bridge.mjs register|unregister`.
  - `daemon-heartbeat.json` (`lib/sphere-daemon.mjs`) and the `agent-workitems/*.tmp.<pid>` of `rollbackToManual` (`lib/a2a-worker.mjs`), both in the `/tmp/claude/...` state dir.
  - `bridge-status.json.<pid>` and the `bridge.log` truncation in the bridge root. The bridge root is outside the project tree, so the session cannot reach these through the project.
- **Worker-owned state inside the session-writable tree.** The structural fix for everything above is to move what only the worker and bridge write (locks, debris directories, delivery-side answer state, `worker-status.json`) out of `.claude/agent/a2a` into a directory the sandbox cannot write, such as the bridge root or an XDG state dir. That requires reworking the reply-CLI handoff, because today the session publishes its answer into `session-answers/`.
- **Fallback window on macOS and Windows.** Without `/proc/self/fd`, `same()` is re-verified right before each rename or unlink. A swap can still land in the microseconds between the check and the operation. The fix is the same handle-anchored walk.

## Codex / harness integration

- **Codex Desktop remote-SSH verification**: deferred. The adapter transport exists in draft PR #95 but has not been verified. Windows remote-SSH has an open upstream failure (openai/codex issue #22965), and no SSH test host is available. v1 supports local Desktop only (Windows, macOS, Linux); remote-SSH is documented as unsupported. Revisit when the local path is proven and the upstream issue moves.
- **Codex Desktop embedded app-server mode**: experimental and off by default. Upstream `codex queue` forbids writing through an embedded server while a daemon answers. The decision waits on the Codex developer's answers to the questions sent on 2026-12-06.

## Open races in PR #93 (documented in `a2a-identity-model.md`, not closed)

- **Publish, then rebind/release before the worker reads the answer.** An answer can be published and the binding then released or moved before the worker reads it. The cycle and owner stamps decide most of these cases at read time, but not every interleaving.
- **Close timeout ceiling** (`closeMaxWaitMs`, default 10 min). If the closer cannot take `d-<key>` plus the answer lock for that long, it returns `timeout` without the locks and the message becomes `ambiguous`. The reply CLI publishes lock-free (a create-once link of a cycle-stamped answer), so it is not held back by that holder and can still publish after the closer gave up. This is the documented exception to "published and ambiguous are mutually exclusive".
- **Claim-lease stall.** A claim holder that stalls (suspended process) holds the delivery until its lease expires. There is no pre-emption.

## Refactor backlog after PR #93

- God files: `a2a-bridge-lib.mjs`, `a2a-worker.mjs`, `a2a-thread-service.mjs`, `sphere-daemon.mjs` and `sphere-helper.mjs` exceed 850 lines each and mix several concerns. Split them by responsibility.
- Duplicated primitives: several atomic-write, create-once, fsync-dir and JSON-read helpers exist across modules. Consolidate them into one module.
- Harness registry: harnesses (claude, codex, session) are wired by hand in the worker. A registry would let adapters declare themselves.
- Adapter-contract wiring: `lib/a2a-adapter-contract.mjs` checks the contract in tests only. Wire it into adapter loading.
- A generated CODEMAP plus a freshness (staleness) test and a ratcheting size lint: generate `AGENTS.md`'s module map from the source, fail CI when the generated map is stale, and fail CI when a file grows past its recorded size.
- Round-test consolidation: `test/a2a-round*.test.mjs` are review-round snapshots. Fold them into subsystem test files (debris, prune, window, identity) without losing coverage.
- Behaviour bugs found by the structure audit, each to be fixed in its own step and never folded into a refactor: (B1) thread-service `atomicWrite` has no fsync and a fixed temporary name; (B2) inbox `pidAlive(0)` returns true; (B3) inbox `npubToHex` lacks the padding check; (B4) `a2a-share.mjs` main detection is not realpath-based (it silently does nothing under a symlinked TMPDIR); (B5) `team_enqueue_event` has no create-once fallback (classify-inbound retries forever on filesystems without hard links); (B6) a personal home path is hard-coded in a deployed hook (`onboard-teammate.sh`).

## Added after PR #93 review round 24

- **Lock-path lstat then unlink/rename is not atomic.** `Inbox.withLock` lstat()s a lock path, grave or steal guard before descending into it (round 25), which defeats a STATICALLY planted symlink. A same-user process that swaps the path between the lstat and the unlink/rename can still redirect the `owner` unlink. Closing it needs `unlinkat` relative to a verified directory handle (same root cause as the handle-anchored walk above).
- **Lock graves with contents are never emptied.** Only empty graves are removed once there are more than 32; graves holding planted files stay until the operator removes them (reported in worker/bridge status).

## Added after PR #93 review round 25

- **Steal-guard rename-back is lstat-then-rename.** `reclaimGuard` re-checks the guard's identity immediately before parking it and verifies the grave afterwards; if it moved a newer guard by mistake it renames it back only when the name is free, but Node has no `RENAME_NOREPLACE` for directories, so a guard created in the microseconds between that lstat and the rename-back would be replaced. Mitigated by the 30 s minimum guard age.
- **Gone-project records are never auto-deleted; use `a2a-bridge.sh prune-gone`.** Since review round 27 the bridge's prune never deletes a delivery record because its project is gone, its `.claude/agent/a2a` is missing, or it is unavailable (EACCES, EIO, a dangling symlink); the records stay (small) until the operator runs `a2a-bridge.sh prune-gone [--older-than DAYS] [--include-open] --yes` (dry run without `--yes`). a2a-doctor reports such records after 7 days (`bridge_prune_project_unavailable`). An unavailable project's records are never listed by prune-gone: fix access, or remove `deliveries/<key>.json` by hand. Review round 28: `gone` means the recorded path is absolute and normalised, every ancestor exists (a real directory or a symlink that resolves) and ONLY the final component is ENOENT (and is not a symlink); a dangling ancestor symlink, a missing ancestor, a trailing slash or a relative/odd path is `unavailable` (a bad path is listed as `skip:bad_path`, never deleted). A retired project whose whole parent was removed is therefore never listed (missing ancestor): remove its records by hand.
- **Unmounted volumes: one documented residual.** Since nothing is dropped automatically, an unmounted volume loses nothing on its own. A volume reached through a symlink that now dangles (e.g. `~/work -> /mnt/disk/work`) is `unavailable` and never listed (review round 28). The RESIDUAL: a volume unmounted under a mount-point directory that still exists (empty) looks exactly like a deleted project (`gone`: existing ancestors, final component ENOENT); an operator running `prune-gone --yes` then could delete its records (they are listed by the dry run first; the age threshold defaults to 30 days).

## Added after PR #93 review round 26

- **Foreign-owned lock directories need the operator.** A lock directory (or steal guard) owned by another uid is never read, renamed or removed, so a crashed holder of that uid blocks that lock permanently; prune counts such records (`foreignLocks`) and a2a-doctor shows `lock_foreign_owner` after 10 minutes, but only the operator (or that user) can remove it.
- (Removed in review round 27: the absence-rule entries "absence rules need one long-lived bridge process" and "`a2a_missing` retirement drops evidence after 30 days" - the automatic dropping they described no longer exists; see the prune-gone entry above.)
