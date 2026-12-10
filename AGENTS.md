# AGENTS.md — index for coding agents

Read `CLAUDE.md` first (what this repo is, commands). This file is a map: where things live, who calls what, which document governs it,
and what never to do. [`docs/CODEMAP.md`](docs/CODEMAP.md) is GENERATED from the source (`node lib/gen-codemap.mjs`; exports, imports, importers, tests; a test fails when it is stale).
This index is the hand-written layer on top (responsibility, specs, invariants): when you add, remove or rename a file below, update it in the same change.

**Rules for any work here:** [`claude_conf/docs/codebase-work-rules.md`](claude_conf/docs/codebase-work-rules.md): map first, source second; code-health pass after tests; sync the map in the same change.

## Layout

```
setup.sh                    installer: copies claude_conf/ into a target project's .claude/ (idempotent; snapshot first, see docs/a2a-upgrade.md)
lib/                        Node ESM (no build step; deps pinned in package.json)
claude_conf/                SOURCE TREE of the deployed .claude/ (hooks, skills, settings, templates, reference); editing it changes nothing live
claude_conf/hooks/*.sh      bash 3.2 hooks and CLIs (no hooks/lib directory; shared helpers are the sourced files named below)
claude_conf/hooks/test/     hook-level test (a2a-session-arm)
test/*.test.sh|mjs          hermetic suites, one standalone file each; test/lib/ = fake harnesses/relay/helper; test/fixtures/
test/suites.list            THE list of CI suites (single source of truth); test/run-suites.mjs = the parallel runner (docs/test-runtime.md)
test/*-live.mjs, a2a-live.mjs   LIVE gates (real relay + real claude/codex); not in CI
test/ci-macos-emulation/    run-ci.sh: bash 3.2 + BSD-userland emulation of CI
docs/                       specs and operator guides (see the "Spec" column)
schemas/                    a2a-attachments.schema.json (must agree with LIMITS in lib/a2a-share-lib.mjs)
.github/workflows/ci.yml    CI (ubuntu + macOS)
```

## lib/ modules (one line each: responsibility; main exports/entry; callers; spec)

| File | Responsibility, entry points, callers | Spec |
|---|---|---|
| `a2a-platform.mjs` | the platform differences of the durable layer (native Windows): `isAbsPath` (POSIX / drive / UNC), `processCreationTicks` (the worker's own Process.StartTime ticks, recorded as `proc.creation`), `renameRetry` (THE rename of a tmp+rename durable publish: bounded EPERM/EBUSY/EACCES retry on win32 only, plain `renameSync` elsewhere; never used by lock steal/grave or quarantine moves), `withJqShim`/`installJqShim` (jq -b shim dir first on PATH, applied once to process.env at daemon and worker startup on win32), `processState`/`killTree` (win32 process query by pid and `taskkill /T /F`; unknown counts as alive); dependency-free; used by inbox, identity, thread store/service, bridge(-lib), adapter-contract, worker, daemon | a2a-wake.md (Native Windows), test/windows-portability.test.mjs |
| `a2a-lock-core.mjs` | the lock primitives of `Inbox.withLock`, shared with other locks: process identity (`bootId`, `pidNs`, `selfStart`, `sameLocal`, `pidGone`), the lock-directory machinery (lstat gates, graves, leftover reports, monotonic observation) and the steal guard (`acquireStealGuard`/`releaseStealGuard`), `writeFileDurable`; re-exported by `a2a-inbox.mjs`; never re-implement guard recovery elsewhere | a2a-concurrency-audit.md |
| `exit-flush.mjs` | the ONE exit-after-flush helper: `exitFlush([code])` sets `process.exitCode`, waits until stdout/stderr have flushed (pipe output is asynchronous once the pipe buffer is full, on Linux too, always on macOS), then exits with `process.exitCode ?? 0`; async stream errors (EPIPE, write-after-end) and already-ended streams never change the code; no timeout (a slow reader gets everything); returns a never-settling promise, so use `await exitFlush(n)` in CLI entry points after printing anything large (bridge/doctor/share/thread-cli/identity/session `read`/sphere-helper); `a2a-send.mjs` and `a2a-worker.mjs rollback` flush too; the direct `process.exit` calls that remain in `lib/` follow only usage/error lines or one short fixed-shape JSON line, except `size-lint.mjs` (a repo maintenance tool that prints its file lists and then exits, not part of the runtime CLIs); a site that prints a list or any unbounded array must use `exitFlush`. Any test sandbox that copies a fixed lib list must include it when it copies a module that imports it (`a2a-identity.mjs` does) | exit-flush.test.mjs (also used by test/lib/fake-courier.mjs) |
| `a2a-inbox.mjs` | durable spool + lifecycle ledger + outbox + leases + `withLock`; `Inbox`, `inboxRootFor`, `scheduleRetention`, `FenceError`, `STAGES`/`MILESTONES`/`TERMINALS`, durable-write primitive `fsyncDir` (identity and lock primitives are re-exported from `a2a-lock-core.mjs`), `npubToHex`, CLI for the hooks (`put|stage|get|state|list|rewind`); imported by every stateful lib module (daemon, worker, bridge, bridge-lib, identity, adapter-contract, thread store/service/runtime, doctor, send, session); named JS locks are `Inbox.withLock` (the daemon pidfile and per-record hook lock are the exceptions) | a2a-wake.md, a2a-concurrency-audit.md |
| `a2a-worker.mjs` | wake worker: drain/dispatch/reply, outbox pump, thread tick (per-message history scans go through the cached `scanInbox`, never `Inbox.list` (`recover()`/`rollbackToManual` still do one full `list` per start); scan records are shared read-only objects, write via `inbox.update`; `Inbox.io` counts inbox and outbox parses/dirents); `Worker`, `loadWakeConfig`, `workspaceRuleViolation`, `rollbackToManual`; run by `a2a-wake.sh`/bridge, read by doctor | a2a-wake.md, a2a-threads.md |
| `a2a-harnesses.mjs` | THE harness registry: names (`claude`, `codex`, `session`, `codex-session`, experimental `codex-desktop`), adapter class, config key, `validate`, `create`, contract capabilities, enable-able set; `HARNESSES`, `isHarness`, `validateHarnessConfig`, `createAdapter`, `contractView`; the worker (`loadWakeConfig`, `Worker`, `check-harness`) and `a2a-wake.sh enable` read it. Add a harness here and nowhere else | a2a-wake.md |
| `a2a-adapters/codex-session.mjs`, `a2a-codex-delivery.mjs`, `a2a-codex-rpc.mjs`, `a2a-ws.mjs`, `a2a-mcp.mjs`, `a2a-codex-register.mjs` | interactive Codex wake. `codex-session.mjs`: `CodexSessionAdapter` (extends `SessionAdapter`: answer window, heal, waits, debris inherited), `pointerText`, `validateConfig`. `a2a-codex-delivery.mjs`: THE transition interface of a Codex delivery (a bridge delivery record with `harness: 'codex'`): `codexStep` (pure reducer), `applyCodexEvent` (the only writer: one compare-and-set under `d-<key>`), `codexPolicy` (for `ensureDelivery`), `claimDelivery`, `observeDelivery`, `retractQueued`/`retractAllQueued` (the one retraction procedure: adapter timeout and unregister; exactly one deletion, never after two items of a cycle were seen), `readDelivery` / `listOwnDeliveries` (STRICT readers: unreadable or invalid is not absent, never skipped), `ownerGate` + `registeredThread` (asked again after every blocking step). `a2a-codex-rpc.mjs`: `CodexRpc` (`call` -> `not_sent\|rejected\|accepted\|unknown`, method allow-list), `checkSocket`, version pin, read-only probes; `a2a-ws.mjs`: RFC 6455 client on a unix socket. `a2a-mcp.mjs`: stdio MCP server (`a2a_read`/`a2a_reply`/`a2a_ack`; `read` goes through `applyCodexEvent`, `reply` through `publishSessionAnswer`; deletes nothing). `a2a-codex-register.mjs`: the bridge CLI side (`registerCodex`: everything validated before the first write, `codexLive`, `retractOnUnregister`, `readWakeCfg`: a corrupt wake config is not an absent one). Never add a second writer of a Codex delivery STATE, never submit from any state but `prepared`, never conclude from a missing observation, never use `BridgeStore.listDeliveries`/`getDelivery` for a Codex safety decision (they read unreadable as absent) | a2a-codex-session.md |
| `a2a-adapters/codex-desktop.mjs`, `a2a-desktop-state.mjs`, `a2a-desktop-receipt.mjs`, `a2a-desktop-ledger.mjs`, `a2a-desktop-answer.mjs`, `a2a-desktop-harness.mjs`, `a2a-desktop-cli.mjs` | EXPERIMENTAL, opt-in Codex DESKTOP wake (harness `codex-desktop`, default off; `docs/codex-desktop-experimental.md`). Adapter: blind `codex queue` of a pointer with a single-use nonce, durable record BEFORE the CLI runs, never resent on an unknown outcome (ambiguous/held only, operator `clear-ambiguous`/`release`), one pointer per thread. State: nonce hashes, create-once claim receipts, held markers, delivered `cdx-mid-*`. Receipt: MCP `a2a_read` claim authenticated by Codex `_meta` turn metadata (exactly one), `a2a_reply` only from the reading turn (routed from `a2a-mcp.mjs` when `A2A_DESKTOP_STATE_DIR` is set). Ledger: causal parents via `a2a-thread-service.mjs` `ledgerRecordFor`/`stateOutcome`. Answer: worker-side consumer of the stamped answer file. Harness: HOLD at window end, opt-in releases. CLI: probe/enable/mcp-config/user-mcp-check/arm-nonce/status/release/clear-ambiguous. Tests: `test/a2a-codex-desktop.test.mjs`, `a2a-desktop-receipt`, `a2a-desktop-answer`, `a2a-desktop-passthrough` (e2e), `codex-desktop-runbook-1b.test.sh` |
| `a2a-peers.mjs` | the ONE `--peers` parser (`parsePeers`, `samePeers`): omitted keeps, empty / any malformed element refuses the whole value; used by `a2a-bridge.mjs register --harness codex` (and through it by `a2a-wake.sh enable --harness codex-session`) | a2a-codex-session.md |
| `a2a-adapters/{claude,codex,session}.mjs` | one harness each (`ClaudeAdapter`, `CodexAdapter`, `SessionAdapter`, `validateConfig`); `prompt.mjs` builds the untrusted-text-fenced prompt (`buildPrompt`, `THREAD_RULES`); loaded by the worker, which calls `ready/provision/runTurn/reconcile/close` (+ `replyHow/awaitAnswer/answerWindowMs` for `session`); `session.mjs` `sessionDirs` is also used by `a2a-session.mjs` | a2a-wake.md, a2a-bridge.md |
| `a2a-bridge.mjs`, `a2a-bridge-lib.mjs` | per-host bridge supervising registered sessions (`Bridge`, `courierSend`, `ensureBridgeRunning`); lib = `BridgeStore` (registry, delivery queue), create-once files (`createOnceFile`, `stageFile`/`linkStaged`), the delivery fence (`fenceOf`, `sameGen/sameCycle/sameAttempt`, `cycleStamp`), the answer-window protocol (`answerRead`, `answerValidity`, `publishSessionAnswer`, `closeAnswerWindow`, `reopenAnswerWindow`), `DebrisSweeper`/`LegacyMigrator`, session discovery (`selfSession`, `liveSession`) and `nativeOf(entry)` (THE native owner of a registration: Claude session id or Codex thread id; never compare `sessionId`/`threadId` directly). The bridge supervises one daemon+worker pair per registration and stops a pair only through `Bridge.retire()` (monotonic; no replacement while a retired pair has a live process); its courier loop skips every record with a `harness`; `ensureDelivery` never restarts a record marked `unresolved` and restarts a record of another harness clean for the caller (harness switch); lock order `d-<key>` then the answer lock; run by `a2a-bridge.sh` | a2a-bridge.md |
| `a2a-identity.mjs` | per-session identity profiles + bindings (`IdentityStore`, `bindingGate`, `sendGate`, `resolveCaller`, `legacyOf`; re-exports `bindingOf`); `create/attach/fork/show/list/release/revoke/root`; run by `hooks/a2a-identity.sh` / `a2a.sh identity`; the bridge, worker, daemon and `a2a-session.mjs` consult `bindingOf`/`bindingGate` (non-active or rebound binding holds everything); cross-identity commands need ownership or `--operator` | a2a-identity-model.md |
| `a2a-binding.mjs` | dependency-free ONE reader/validator of an identity profile's `binding.json` (`bindingOf`, `bindingProblem`, `bindingFileOf`, `HEX64`, `STATES`, `NATIVE_REF`); invalid on disk = corrupt, fails closed; imported by `a2a-identity.mjs`, `a2a-bridge-lib.mjs`, `a2a-doctor.mjs` and `a2a-thread-runtime.mjs` | a2a-identity-model.md |
| `a2a-safe-dir.mjs` | THE gate for every directory an unsandboxed process creates in, moves into, lists or deletes from (`safeDebrisDir`, `openSafeDir`, `canonicalDirRefusal`, `resolveOperatorRoot`, `myUid`, unsafe-dir reporting); re-exported by `a2a-bridge-lib.mjs`; used by the DebrisSweeper, `stageFile`, prune/quarantine, LegacyMigrator, thread store | a2a-identity-model.md "Threat model and known residuals" |
| `a2a-session.mjs` | `read`/`reply`/`ack` CLI an interactive session uses to answer a pointer (session adapter's answer file); writes only inside the project, takes no lock; exit codes 0-6 each mean one thing (file header) | a2a-bridge.md |
| `a2a-adapter-contract.mjs` | vendor-neutral adapter contract (`submit/status/reconcile/capabilities`), validators, `submitWithReconcile` (never blind-resubmit), `durableSubmit`/`durableObserve` over `fileState`, `legacyShim` for the claude/codex/session adapters (one identity per shim, adoption/ambiguity remembered, optional persistence hook); fixture `test/lib/fake-adapter-harness.mjs`. the worker builds that view per harness through `contractView` in `a2a-harnesses.mjs`, checks its static conformance and reports it in `worker-status.json`, but still dispatches through the adapter's own `runTurn`/`reconcile` (the ledger needs the answer text and the recovery rules) | a2a-identity-model.md section 4 |
| `a2a-send.mjs` | `a2a-send` CLI: plain and thread messages through the outbox (guards before writing); a profile root is sent from only by its active owner (`projectSendGate`) | a2a-threads.md |
| `a2a-share.mjs` | file-sharing CLI (`upload`, `extract`, `fetch`, `verify`, `backends`, `schema`); run by `hooks/a2a-share.sh` and skill `a2a-share`; never part of the wire | a2a-sharing.md |
| `a2a-share-lib.mjs` | PURE: manifest validation/extraction/compose, streaming AEAD (`EncryptStream`, `DecryptStream`), `Tap`, `sanitizeFilename`, `redactText`, `LIMITS`; `schemas/a2a-attachments.schema.json` must agree | a2a-sharing.md |
| `a2a-share-net.mjs` | SSRF-guarded `guardedGet` (vetted, pinned address, manual redirects) and plain `request` for backends | a2a-sharing.md section 6 |
| `a2a-share-xfer.mjs` | `uploadFile` and `fetchEntry` (quarantine, verify, decrypt) | a2a-sharing.md |
| `a2a-share-backends/{kubo,gdrive,http,local,index}.mjs` | one upload backend each (common contract in `index.mjs`) + `loadShareConfig` | a2a-sharing.md |
| `gen-codemap.mjs`, `size-lint.mjs` | `gen-codemap.mjs` writes `docs/CODEMAP.md` deterministically from the source (`--check`, `--stdout`); `size-lint.mjs` is the ratcheting size lint: `docs/size-baseline.json` records lines per lib/hook/setup file, growth or an unrecorded file fails, shrinkage passes and says so, `--update` rewrites the baseline (refuses growth without `--allow-growth`; a baseline that parses but is malformed, e.g. a non-integer value, is refused unless `--update --force-malformed`). Tests: `test/codemap-fresh.test.mjs` | this file |
| `a2a-doctor.mjs` | READ-ONLY health report (`--project`, exit 0/4/3); never writes or prints bodies; notes line `headless_harness` when an enabled claude/codex worker (not the interactive session) answers | a2a-wake.md, a2a-bridge.md |
| `a2a-outbound-guard.mjs` | the one outbound content-guard check (sync + async, breaker); `outboundGuardCheck[Async]`, `guardOutboxRecord`, `guardEnabled`, `GUARD_*_REASON`; used by runtime, worker, thread-cli, a2a-send, service (injected) | a2a-wake.md "Outbound content guard" |
| `a2a-thread.mjs` | PURE protocol: `strictParse`, `commitOf`, `midOf`, `validateEnvelope`, `validateControl`, `ThreadGraph`, `planParents`, `outboxIdFor`, `LIMITS` | a2a-threads.md, a2a-threads-design.md |
| `a2a-thread-crypto.mjs` | dependency-free SHA-256/BIP-340 (`schnorrSign/Verify`); used by thread, service, runtime, helper | a2a-threads.md |
| `a2a-thread-store.mjs` | create-once fs store (`ThreadStore`): messages, manifests, reply pins, placeholders, retention | a2a-threads.md |
| `a2a-thread-service.mjs` | engine (`ThreadService`): gate, recovery serving/sync, heal, holds, send; injected clock, no timers | a2a-threads.md sections 4-7 |
| `a2a-thread-runtime.mjs` | wiring to a real project: config, registry adapter (`makeRegistry`, `makeCanSendTo`), `openThreadRuntime`; ALSO the generic outbox send path used for plain sends too (`claimOutbox`, `finalizeOutbox`, `holdOutbox`, `sendOutboxRecord`, `relaySend`, `projectSendGate`, `resolvePeer`) | a2a-threads.md 9.1 |
| `a2a-thread-cli.mjs` | operator CLI behind `hooks/a2a-thread.sh` (`runCli`: status, gaps, pending, resend, release, peer...) | a2a-threads.md |
| `sphere-daemon.mjs` | background relay listener: poll/subscribe, persist-then-ack, cursor/seen, pidfile identity, hooks dispatch; started by `daemon-session.sh` and `a2a.sh daemon`, supervised by the bridge; also exports `stateDirFor`/`readHeartbeat` (used by worker and doctor) | a2a-wake.md, a2a-upgrade.md |
| `sphere-helper.mjs` | CLI over sphere-sdk (identity, send-dm, groups, `signing-key`, event verification); used by hooks, setup, runtime | agent-coordination.md |

## claude_conf/hooks (workflow gates, comms plumbing, engines)

* **Gates (settings.json):** `branch-guard`, `prefer-serena`, `pre-commit-check`, `check-diagnostics`, `steelman-plan`; async: `remote-sync-check`,
  `dep-update-check`, `agent-comms-check`, `roadmap-sync-check`; session: `serena-reaper`, `a2a-session-arm`, `recall-prior-work`. Helpers sourced by others:
  `state-dir`, `notify`, `state-overflow`, `pflock` (portable lock; `agent-registry.sh` carries an identical inline copy, change both). `_tc_sphere_helper`
  (how every hook finds `lib/`), `team_identity_path` and `_tc_sif_outbound_allows` live in `team-coord.sh`; the thin wrappers source it for them.
* **Intake:** `on-dm`, `on-group-message` (daemon hooks) -> `classify-inbound` (SOLE authorization decider, fails closed) -> `agent-registry`
  (default-deny registry, locked mutations) -> capability processors `a2a`, `team-coord`, `remote-coord`, `ticket`, `onboard-teammate`.
* **Egress:** `sif-guard` (content guard; exit 0 only on a clean pass); `a2a.sh dm`, `team-coord.sh` (`team_emit`) and `remote-coord.sh` (`rc_emit`) all call
  `_tc_sif_outbound_allows` in `team-coord.sh` (one shell contract; HTTP-response parsing stays inside `sif-guard.sh`).
* **Operator entry points:** `a2a.sh` (incl. `probe <peer>`: one-command peer check; `dm` is the untracked legacy kind (no receipt) and says so; `verify`/`probe` live in `a2a-probe.sh` (shared identity check: bech32 checksum, resolved-key registry lookup; the answer must come from the probed key), a probe is a message the peer must answer (silence is inconclusive); receiving/why-not-waking tree: a2a-bridge.md "Receiving messages in an interactive session", skill `a2a`), `a2a-wake.sh`, `a2a-bridge.sh` (incl. `prune-gone` for delivery records of deleted projects), `a2a-identity.sh`, `a2a-thread.sh`, `a2a-share.sh`, `daemon-session.sh`, `a2a-queue-watch.sh`
* **Windows (Git Bash):** `hooks/a2a-wake-win.sh` (sourced by `a2a-wake.sh`: fail-closed stop; `hooks/win-stop-worker.ps1` verifies and kills in ONE script through a held process handle, a failed query is never "gone", and the `hooks/shim/jq` PATH shim) and `lib/a2a-platform.mjs`; `.gitattributes` pins LF (`test/line-endings.test.mjs`); `--profile win` / `@no-win=<reason>` in `test/suites.list`. Groundwork: the windows-latest CI job runs the Windows profile and a real PowerShell/taskkill smoke test (`test/windows-real-smoke.test.mjs`); the stop and recovery DECISION logic is tested against fake PowerShell/taskkill; no live wake run on Windows yet (see "Native Windows" in `docs/a2a-wake.md`).
  (`a2a-identity|bridge|thread|share.sh` resolve `lib/`, add `--project`/`--hooks` where needed, whitelist subcommands and `exec node` the CLI: `a2a-thread.sh` runs `lib/a2a-thread-cli.mjs`, the others `lib/<name>.mjs`).
* Specs: agent-coordination.md (registry/authorization), team-coordination.md (teams), onboarding-ticket-design.md + TEAMMATE-ONBOARDING.md (tickets),
  serena-memory-hardening.md, a2a-identity-model.md (profiles/bindings), a2a-sharing.md.

## Where to start

* **Add an A2A verb / control kind:** classifier `case` lists in `classify-inbound.sh`; capability name in `agent-registry.sh`; handler in `a2a.sh`
  or `team-coord.sh`/`remote-coord.sh`; thread control kinds: docs/a2a-threads.md 9.3 (`validateControl` -> `ThreadService._processControl` ->
  `loop_suppressed` in `Worker.threadControl`). Add a hermetic test next to the neighbouring one.
* **Change authorization:** only `classify-inbound.sh` and `agent-registry.sh` decide; never add a second decider. Authorization may only restrict.
* **Touch locks / leases / the outbox / claims:** read `docs/a2a-concurrency-audit.md` first (the rules, residuals and "found sound" list); lock code is
  `Inbox.withLock`, `acquireLease`, `claimOutbox`, `pflock.sh`. Lock order for holds: `mf-<mid>` then the outbox record lock.
* **Change binding validation:** only `lib/a2a-binding.mjs` (`bindingOf`/`bindingProblem`); never parse `binding.json` elsewhere. Tests `a2a-identity`, `a2a-identity-cli`.
* **Create / list / delete files in a2a state directories (debris, staging, quarantine) or bridge prune/sweep:** go through `safeDebrisDir`/`openSafeDir` in
  `lib/a2a-safe-dir.mjs`; prune and the DebrisSweeper live in `lib/a2a-bridge-lib.mjs` (`BridgeStore.prune`, which never deletes an absent/unavailable project's records, `projectPresenceEx`, the operator's `BridgeStore.pruneGone` behind `a2a-bridge.sh prune-gone` (strict option validation and a full continuation command, round 31; an ENOENT on the bridge's own lock dir is a failed prune), `DebrisSweeper`). Read the threat
  model in `docs/a2a-identity-model.md` first; regression tests are `test/a2a-round*.test.mjs`.
* **Change the outbound guard contract:** `lib/a2a-outbound-guard.mjs` + `team-coord.sh` `_tc_sif_outbound_allows` must stay equivalent; tests
  `a2a-outbound-guard`, `sif-guard-transport`, `coord-races`, `a2a-dm-body-file`.
* **Touch the Codex session wake:** read `docs/a2a-codex-session.md` first (state/evidence table, lock order, residual races). A new transition is a new event in `codexStep` plus a row in the doc table and in `test/a2a-codex-delivery.test.mjs` (table, exploration world, oracle); run `node test/a2a-codex-mutations.mjs` (not CI) and add a mutant for a new invariant.
* **Add a harness:** one entry in `lib/a2a-harnesses.mjs` (adapter module, `validate`, `create`, capabilities); then `test/a2a-harnesses.test.mjs`. Regenerate the map (`node lib/gen-codemap.mjs`) and, if a file grew or was added, `node lib/size-lint.mjs --update` (add `--allow-growth` only for a deliberate increase).
* **Add a test (hermetic pattern):** copy `claude_conf/hooks` into a temp dir, fake `CLAUDE_PROJECT_DIR`, feed crafted inbound messages through the real
  hooks with outbound in dry-run (shell); for Node use `test/lib/` fakes (`mini-relay`, `fake-claude`, `fake-codex`, `fake-helper`) and an injected clock. No
  network, no real identity, no state outside the temp dir. Then add the file to BOTH CI lists (below).
* **Invariants:** `docs/a2a-concurrency-audit.md` and `docs/a2a-threads.md` 9.4 ("Invariants a change must keep"). Upgrading deployments: `docs/a2a-upgrade.md`.

## Commands

```bash
bash -n claude_conf/hooks/<script>.sh        # shell syntax
node --check lib/<module>.mjs                # JS syntax
bash test/<name>.test.sh                     # one shell suite
node test/<name>.test.mjs                    # one Node suite
node test/run-suites.mjs                     # ALL hermetic suites in parallel (12 jobs, longest-first); the way to run tests
node test/run-suites.mjs --changed           # only the suites related to what you changed vs origin/main
node test/run-suites.mjs --only a2a-thread   # substring or /regex/; --jobs N, --retry-flaky 1, --list, --profile emu
bash test/ci-macos-emulation/run-ci.sh       # CI steps under bash 3.2 / BSD userland
node lib/a2a-doctor.mjs --project .          # read-only A2A health
```

Mutation check (not in CI, a few minutes): `node test/a2a-codex-mutations.mjs` plants one fault per invariant of the Codex session wake into a copy and expects the named test to fail.

Live gates (real relay, real claude/codex; exit 3 when a harness is missing): `test/a2a-live.mjs`, `test/a2a-bridge-live.mjs`, `test/a2a-identity-live.mjs` (two disposable identities). Cost benchmark (not in CI): `test/a2a-scale-bench.mjs`. Real-relay hermetic-ish
suites not in the CI list: `test/a2a-transport.test.mjs`, `test/a2a-thread-transport.test.mjs`. Also in neither CI list (run by hand):
`test/daemon-liveness.test.sh`, `test/serena-reaper.test.sh`, `test/poller-nip59.test.{sh,mjs}`, `claude_conf/hooks/test/a2a-session-arm.test.sh`.

**CI list rule:** a new or renamed suite is added to `test/suites.list` ONLY. `ci.yml` and `run-ci.sh` both invoke `test/run-suites.mjs` (the emulation with `--profile emu`),
so they cannot diverge; `test/suites-list.test.mjs` fails on a second copy, a missing file, or a `test/*.test.*` file that is neither listed nor deliberately excluded.
The one documented difference is the `@ci-only` tag (`lib/size-lint.mjs` and the soak `test/a2a-conversation-soak.test.mjs --n 60`), skipped by `--profile emu`
(the emulation is how a macOS-only break is caught without a Mac). Run the suite set with the runner (parallel), not in a sequential `for` loop; a single suite is fine through `node test/run-suites.mjs --only <name>` or directly while iterating.

## What NOT to do

* Never `|| true` around a persistence step (spool, ledger, outbox, cursor, registry write) or a lock-protected read-modify-write; hook exit codes are
  meaningful (non-zero makes the daemon retry from the spool).
* Never use `mkdir` (or any coreutils call) for mutual exclusion: uutils lets concurrent `mkdir`s of one path all succeed. Use bash noclobber
  (`( set -C; : > f )`), `flock`, `pflock.sh` or `Inbox.withLock`; stealing a stale lock must be serialized.
* Never `pkill -f <pattern>` or `killall` (it can kill your own shell); kill by PID.
* bash 3.2 and BSD userland only: no `setsid`, `flock` assumptions, GNU-only `sed`/`date -d`/`stat -c`/`mktemp`, associative arrays, `${var^^}`.
* Keep the daemon's poll/IO async; never add an unbounded blocking call to the daemon or worker. The worker pump's guard (`outboundGuardCheckAsync`) is async; its registry
  checks (`agent-registry.sh` via `execFileSync`, 15 s timeout) and `Inbox.withLock` (busy-wait with a bounded timeout) are synchronous but bounded per call (a pump over many pending records can add up), and thread recovery
  serving runs the sync guard inside the per-requester budget. Never `eval` command text; whitelist and use `cd --`.
* Never pass secrets or message-sized values through argv or `jq --arg` of big text; use stdin or a file.
* Never put history narration ("round N", "was: ...") in code comments, docs or the changelog; state the current rule once, in its canonical document, and link to it.
* Do not add another copy of a primitive that exists: durable write / create-once (`a2a-inbox.mjs`, `a2a-bridge-lib.mjs`), locks (`Inbox.withLock`, `pflock.sh`),
  binding validation (`a2a-binding.mjs`), the outbound guard (`a2a-outbound-guard.mjs`), registry reads (`agent-registry.sh`, never parse `agent-registry.json` in new code).
* Do not name a test after a review round; name it after the behaviour it protects.
* Do not edit `claude_conf/` expecting live effect; do not run `setup.sh` against a live project without the snapshot procedure in `docs/a2a-upgrade.md`.
