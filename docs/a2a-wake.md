# A2A wake — authorized DMs start real Claude Code / Codex turns

A signed DM from an **authorized, opted-in peer** is persisted the moment it arrives, wakes a real
Claude Code or Codex turn when that agent is idle (or waits, durably, for the next safe turn boundary
when it is busy), and produces a **correlated reply** the original sender's own harness reads — with no
human prompt, keystroke injection, email bridge or periodic inbox polling on the normal path.

Transport (Sphere/Nostr NIP-17/59), identities and the authorization model are **unchanged**.
`classify-inbound.sh` + `agent-registry.sh` + `sif-guard.sh` remain the only deciders. This feature adds
a durable ledger, a worker and two harness adapters behind them.

## Quick start (already-paired agent, one step)

```bash
# 1. dedicated, empty workspace the harness will be bound to (never a path a peer can influence)
mkdir -p ~/a2a-workspace
# 2. opt in — keeps identity, registry, grants and relays; only adds .claude/agent/a2a-wake.json
bash .claude/hooks/a2a-wake.sh enable --harness claude --workspace ~/a2a-workspace   # or --harness codex
# 3. check
bash .claude/hooks/a2a-wake.sh status
```
`enable` installs and starts two systemd user units (daemon + worker; start at boot with linger, restart
on failure). Without systemd (macOS, WSL1): `bash .claude/hooks/a2a-wake.sh supervise` under nohup/tmux,
or run `node lib/sphere-daemon.mjs start --project . --live` and `node lib/a2a-worker.mjs run --project .`
under your own supervisor. Config example: `claude_conf/templates/a2a-wake.example.json`.

## Data flow

```
relay ─live watch─┐
                  ├─► daemon.dispatch ──► spool.put (fsync file + dir) ──► mark id seen ──► hook(on-dm.sh)
relay ─poll/replay┘   (cursor advances only after a COMPLETE poll whose messages are all durable)   │
                                                                                                     ▼
                                       classify-inbound.sh  (unchanged authz / SIF / quarantine; now fail-closed)
                                          │ unknown → review      denied → denied      SIF flag → quarantined
                                          │ coordination verbs → their existing queues
                                          │ authorized + opted in + capability ok → ledger `queued`   (single owner)
                                          │ otherwise → legacy work item (/process-agent-requests)
                                          ▼
   fs.watch(spool) ──► worker.drain ──► recheck authz/cap/recipient ──► lease(session) ──► adapter.runTurn
                                                                                              │
                              outbox (persisted BEFORE send, stable id) ◄── final answer ◄────┘
                                  │  send-dm --require-relay-ack (relay-confirmed or retried)
                                  ▼
                        peer: a2a.reply ─► its ledger ─► ITS worker wakes a turn that READS it (terminal)
```

## State machine and recovery semantics

One file per message at `<project>/.claude/agent/a2a/inbox/<relay-event-id>.json` (0600, outside `/tmp`).
Each stage is stamped separately with a timestamp; none implies the next.

| stage | meaning |
|---|---|
| `received` | durable on disk (daemon ack point) |
| `classified` | legacy hook + classifier succeeded |
| `queued` | classifier handed it to the worker (verdict recorded) |
| `leased` → `dispatched` | session lease held → recorded **before** the harness sees anything |
| `started` | harness turn observed started (Claude: `system/init`; Codex: `turn/started`) + thread/turn ids |
| `finished` | harness terminal event with success (`completed` only) |
| `reply_queued` → `replied` | reply persisted in outbox → relay **confirmed** the gift-wrap by id |
| side states | `skipped` `denied` `review` `quarantined` `failed` `ambiguous` `needs_approval` `loop_suppressed` |

| failure | behaviour |
|---|---|
| spool write fails | id **not** marked seen, cursor **not** advanced → re-offered |
| hook/classifier fails or times out | record stays `received`; retried with backoff; after N attempts `failed` (visible, body retained) |
| relay partially answers | cursor held; backlog re-queried |
| daemon restarts | unfinished `received` records replayed from the spool |
| worker dies at `leased` | re-queued |
| worker dies at `dispatched`/`started` | read-only reconcile against harness history (Claude transcript / Codex `thread/read`): *model never saw it* → re-dispatch; *finished* → recover answer, **no re-run**; *seen, no terminal event or unverifiable* → `ambiguous` (operator) |
| harness fails before starting | bounded retry with backoff, then `failed` |
| harness fails/hangs after starting | `failed` / `ambiguous` — never auto re-run |
| approval needed | surfaced `needs_approval`; the request is **declined**, never accepted, never retried as a new turn |
| reply send fails | retried with the same stable id; `failed` outbox record after the bound |
| authorization revoked/narrowed before dispatch | `skipped`, harness never invoked |

**There is no exactly-once claim across an external harness.** The guarantees are: no silent loss of an
accepted message, at-most-one confirmed reply per message, and visible `ambiguous`/`failed` states where
execution cannot be reconciled.

**Identity & dedup.** Canonical id = relay event id (same event live/replay/retry ⇒ one message;
distinct events with identical text stay distinct). Signed envelope `id` (`a2a:1`) is an additional alias, so a
relay re-wrapping the same ciphertext (new outer id) or an outbox retry is still one logical message.
Residual: a plain-text DM (no envelope) re-wrapped by a hostile relay can be delivered once more.

## Envelope (versioned, backwards compatible)

Plain-text DMs still work. `a2a:1` envelopes: `a2a.message{id,correlationId,receipts,text,skill?}`,
`a2a.receipt{id,inReplyTo,stage:received|processing}`, `a2a.reply{id,correlationId,inReplyTo,text}`.
Four facts are kept apart: **relay accepted** (sender ledger, relay returned the event) ≠ **durable receipt**
(`receipt received`) ≠ **processing** (`receipt processing`) ≠ **correlated reply**. Receipts never wake a model;
a reply wakes one turn that is told it is terminal and must not respond ⇒ no automatic loops.

## Authorization & safety

* Intake classification is the existing default-deny flow. Wake additionally requires `a2a-wake.json enabled`,
  a DM with a canonical id, the capability (`chat`, or the requested `skill` which must be granted) and the optional
  `peers` allowlist. Anything else keeps the legacy work-item path. Exactly **one owner** per item.
* Outbound content guard: every peer-visible text we send (worker replies and CCs, thread messages, plain `a2a-send`) goes through `lib/a2a-outbound-guard.mjs` (`sif-guard.sh check --direction outbound`, body on stdin). Only exit 0 plus exactly one JSON line `decision:"pass"` allows the send; anything else holds the outbox record as `content_guard_quarantine` (never silently dropped, shown by `a2a-doctor`). Missing guard script: allowed unless sif is enabled and required; enabled+required with the script missing is an OUTAGE (`guard_missing_required`, `unavailable:true`), handled like any other outage below (deferred, then a re-armable `guard_unavailable` hold; never a content quarantine or a terminal `review`). Timeouts: the node-side deadline is `max(sif.timeout_ms, 4000) + 2000` ms (`sif.timeout_ms` from `SIF_GUARD_TIMEOUT_MS` or `.claude/agent/config.json`, default 4000), so it is never shorter than the guard's own curl limit. A deadline expiry or a guard that cannot be started follows `sif.required` like `sif-guard.sh`'s fail mode: enabled+required holds the record (`guard_timeout`), otherwise the send is allowed with a logged warning (never an unconditional block). The worker uses the async variant (`outboundGuardCheckAsync`: `spawn`, SIGTERM at the deadline, SIGKILL 1 s later, whole process group) and yields to the event loop between records, so a slow or blackholed guard never freezes wake handling, lease renewal or other peers' timers; the sync `outboundGuardCheck` (same deadline) is for CLI callers; it runs the guard through a tiny node wrapper that spawns it in its own process group and SIGKILLs the whole group at the deadline (no lingering curl). A CIRCUIT BREAKER shared by both variants opens for `A2A_GUARD_BREAKER_SEC` seconds (default 30; `sif.breaker_sec`; 0 disables) after a check ends by deadline expiry or spawn failure: while open, checks return immediately without spawning (`sif.required` => `guard_unavailable`, a RE-ARMABLE hold distinct from `content_guard_quarantine`, re-screened by a later `resend`; not required => allow with one logged warning per window); after the window one probe is let through, and any answer from the guard (pass, quarantine, even a non-zero crash) closes it. OUTAGE vs QUARANTINE (round 14): `sif-guard.sh` exits 10 both for a content flag (`status:"flagged"`) and, with `sif.required`, for an outage (`status:"error-failclosed"`: server down, HTTP 5xx, curl timeout, malformed answer). Only the first is `quarantine`; exit 10 with `error-failclosed` is `guard_unavailable` (`unavailable:true`) everywhere (plain send, thread send, resend pre-check, worker). The WORKER never holds or stages `review` for an outage: it DEFERS the outbox record like a transient send failure (state stays `pending`, `lastError: guard_unavailable`, next attempt after at least the breaker window, else its exponential reply backoff, one counts-only log line per deferral); after `maxGuardDeferrals` (a2a-wake.json, default 20) deferrals it holds the record as the re-armable `guard_unavailable`, never `content_guard_quarantine` and never a terminal `review`. A stale `sending` record (claim older than the claim-stale window) hit by an outage is converted to `pending` with a counted deferral, like a pending one; `guardDeferrals` resets when the record is re-armed (`resend` / `release --reviewed`). `a2a-doctor` has a row for records held as, or deferred by, `guard_unavailable`. Only a genuine quarantine holds `content_guard_quarantine` and stages the reply's inbox record `review` (terminal); a deferred reply that later sends ends `replied` with no manual action. A guard `pass` whose JSON says `status:"error-failopen"` (optional SIF outage) is allowed but carries `failopen:true` from `interpret()`: it is not a clean screen and the thread `_serve` path never caches it. An exhausted `guard_unavailable` hold on a PLAIN (non-thread) reply or message is re-armed with `bash .claude/hooks/a2a-thread.sh resend <outbox-id-or-msg-id>` (hex prefix of at least 6 characters; compare-and-set on `state: held` + `lastError: guard_unavailable`: state becomes `pending`, `nextAttemptAt` now, `guardDeferrals` cleared; exit 2 if the record is in any other state, 3 for an unknown id); the worker pump then re-screens it through the guard, which is never bypassed. Every hold (`applyHold`) increments the record's `holdGen`; `release --reviewed` captures `holdGen` before re-screening and its compare-and-set refuses if it changed (a re-quarantine in between cannot be released by an older review). A verdict JSON with duplicate keys never passes. In node (`interpret`) the output must contain exactly one top-level `decision` key (reason `guard_output_duplicate_decision`); in the shell paths (`a2a.sh`, team and remote coordination) the single output line must equal its own compact re-serialization (jq keeps the last duplicate, so any duplicate at any depth differs and is blocked), so a guard must print compact one-line JSON, as `sif-guard.sh` does. `guardEnabled(project)` (exported by `lib/a2a-outbound-guard.mjs`, no spawn) is true when sif is enabled (`SIF_ENABLED` > config `.sif.enabled`) AND (`sif.required` OR the script exists). Enabled+required with the script missing is therefore true: the checks then block the send (screening is never skipped). Callers may skip screening only when it is false (sif disabled, or enabled, not required and no script). The worker's `replied` stamp retries with exponential backoff at most 20 times per message, then logs once and gives up (the reply is already durable as `sent`; startup recovery re-stamps). The thread `_serve` path screens at most 2 deadline expirations per call, then omits the remaining entries (the requester sees a gap); its guard log lines are rate-limited to 1 per 30 s per reason. Plain `a2a-send` runs the guard BEFORE writing the outbox record and creates a blocked message directly as `held` (one atomic link, never visible as `pending`); `plain-msg` is also screened by the worker pump (defence in depth). A worker that cannot READ the registry holds a thread record as `registry_unavailable` (re-armable by a resend), not `recipient_not_authorized` (`agent-registry.sh status --strict`, exit 5).
* Re-checked at dispatch against the live registry (revocation/narrowing/recipient/allowlist).
* Peer text is data: fenced, labelled untrusted, delivered on **stdin** (never argv/shell). The harness binary, workspace,
  session and model come only from local config. Config validation **refuses** `bypassPermissions`,
  `dangerouslySkipPermissions`, Codex `approvalPolicy: never`, `sandbox: danger-full-access`.
* Claude turns run with `--setting-sources user` (interactive Stop-gate hooks stay out of headless turns),
  `--strict-mcp-config`, `--permission-mode default`; a tool the operator did not allow is denied by the harness and
  reported as `needs_approval`. Codex turns use `approvalPolicy on-request` + `workspace-write` unless set stricter.
* Logs carry ids/stages/reasons only. Bodies live solely in the 0600 spool; the doctor never prints them.
  `recordAnswers` (default **off**) is for acceptance testing.

## Claude Code adapter

Headless `claude -p --output-format stream-json --verbose`, dedicated persisted session (`--session-id <uuid>` first,
`--resume` afterwards; "already in use" falls back to resume). Verified on **2.1.322**. **Channels evaluated, not adopted
for the core:** a research-preview MCP feature that pushes into an *already running* session started with `--channels`; it
does not acknowledge delivery, needs claude.ai auth/org enablement, and may change — so it cannot wake a stopped
session and is not a dependency ([docs](https://code.claude.com/docs/en/channels)). `claude --help` on 2.1.322 does not list it,
so it was not exercised here. Ownership rule: a session is owned by **either** the headless worker (default) **or** an
interactive/Channels session, never both — wake mode removes the legacy work item for that message.

## Codex adapter

Codex App Server over stdio, schema generated from the installed build (**codex-cli 0.163.0**, pinned; mismatch ⇒ adapter
`not ready` unless `codex.pinnedVersion`/`strictVersion` is changed after re-verifying). `initialize`+`initialized`;
`thread/start` only when no thread id is persisted, else `thread/resume` (a missing thread is an error, never replaced);
`turn/start` only when `thread/read` says idle; `turn/started`/`turn/completed`/`item/completed` matched on **thread id and turn id**;
only `completed` counts; answer = that turn's `final_answer` agentMessage. Codex session files are never written. A managed
ChatGPT Dot waking from A2A is a separate platform integration and is out of scope here.

## Operations

* `a2a-wake.sh status [--json]` / `node lib/a2a-doctor.mjs --project .` — read-only; exit 0 ok · 4 degraded · 3 down. Shows relay/subscription
  health, last confirmed event, queue depth/oldest age, adapter readiness, worker liveness, last confirmed stage per message id, and a
  fix for every degraded reason.
* Operator actions: `node lib/a2a-worker.mjs requeue <id> --project .` (re-arm `ambiguous`/`failed`), `node lib/a2a-inbox.mjs get <id>`.
* **Rollback to manual**: `a2a-wake.sh disable` — sets `enabled:false`, stops the worker, converts still-queued items into ordinary work items for
  `/process-agent-requests` (ledger records become `review`), deletes nothing. A disabled worker exits 3 so supervisors do not restart-loop it.
* **Upgrade**: follow [`a2a-upgrade.md`](a2a-upgrade.md) — snapshot, stop the supervisors/worker/daemon of the project, pull, `setup.sh`, verify, restart (a bare `systemctl --user restart unicity-a2a-*` also restarts every other project's units and does not protect your state). The queue is durable; the worker reconciles in-flight items on start.
  Spool schema `v:1`; unknown fields are ignored. After upgrading a harness CLI, re-run the live gate.

## Tests

```bash
bash test/a2a-intake-durability.test.sh      # spool, hooks, classifier, daemon (hermetic)
node test/a2a-worker.test.mjs                # worker + both adapters, fake harnesses (hermetic)
bash test/a2a-wake-ops.test.sh               # enable / rollback / units (hermetic)
node test/a2a-transport.test.mjs             # real relay protocol + real DMs: outage, backfill, restart, hostile payloads (no model)
node test/a2a-live.mjs --count 20 --burst 5  # LIVE gate: real claude + real codex, private relay, throwaway identities,
                                             #   + busy-agent burst (receipt time, idle→next-dispatch delay)
```
`a2a-live.mjs` exits 0 = passed, 1 = a check failed, 3 = a real harness is unavailable (**gate not passed**, exact blocker printed).
It needs `claude` and `codex` installed and logged in; it uses throwaway identities and a private relay (`test/lib/mini-relay.mjs`),
temp workspaces, and never touches live identities, peer grants or the public relay. Each exchange makes ~3 real model turns.
Fakes (`test/lib/fake-*.mjs`) mirror real protocol shapes and exist only for failure injection; they never count toward the live gate.

## Findings fixed in the existing intake path

Daemon recorded "seen"/advanced its cursor before and regardless of hook success (hook was fire-and-forget); `on-dm.sh`/`on-group-message.sh` exited 0 on lock
timeout and jq failure and had no lock without `flock` (macOS); classifier failures were swallowed (`|| true`) and write failures were swallowed *then
stamped classified*; work items were keyed `sha1(from|body)` (merged distinct identical messages, ignored legitimate repeats); the message cap could evict
unclassified messages; a corrupt state file was truncated; a poll with a silent relay counted as complete; team/consult enqueue swallowed write errors.
Each has a regression test in `test/a2a-intake-durability.test.sh`.

## Measured results (pilot, private relay, real harnesses)

Full raw data, per-message stage tables and the history of earlier runs: `docs/a2a-wake-evidence/` (redacted).

| (warm, ms from publish attempt, n=19 + 1 cold per direction) | claude→codex p50 / p95 / max | codex→claude p50 / p95 / max |
|---|---|---|
| durable intake | 915 / 1054 / 1054 | 915 / 1252 / 1252 |
| observed harness start | 1775 / 1994 / 1994 | 2843 / 3841 / 3841 |
| receiver turn finished | 3489 / 4191 / 4191 | 5829 / 7092 / 7092 |
| reply durable at originator | 4598 / 5183 / 5183 | 6780 / 8085 / 8085 |
| originator's harness started reading | 6511 / 6944 / 6944 | 7686 / 8969 / 8969 |
| full round trip | 9923 / — / 33549* | 9694 / 11078 / 11078 |

\*one slow originating-model reading turn (~27 s); intake and receiver were normal. Targets (p95 ≤ 2 s intake, ≤ 15 s harness start) met in both
directions. Busy receiver (5-message burst): durable receipt ≈ 0.9 s while busy, next dispatch 171–248 ms after the previous turn finished, FIFO.
These are pilot numbers on one host with localhost relay latency — not a production guarantee.

**Known limits.** Plain-text DMs re-wrapped by a hostile relay can be delivered once more (envelope DMs cannot). The SDK does not expose the rumor's own
recipient tag, so the recipient check is wrap-level. `ambiguous` items need an operator decision by design. Claude Channels were evaluated from docs only.
Codex tests are pinned to 0.163.0 and Claude to 2.1.322; re-run the live gate after upgrading either.

## Threads

Ordered, causally-delivered, multi-party conversations (thread ids, signed messages, gap detection and recovery) are an opt-in layer inside this worker: set `"thread": {"enabled": true}` in `a2a-wake.json`. Off by default; this document's behaviour is unchanged when off. See [`a2a-threads.md`](a2a-threads.md) (guide) and [`a2a-threads-design.md`](a2a-threads-design.md) (design).
