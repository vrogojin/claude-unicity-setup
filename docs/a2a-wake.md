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
                                  │  send-dm (accepted on a relay OK for the exact event id, else retried)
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
Four facts are kept apart: **relay accepted** (sender ledger: the relay answered OK for the exact encrypted event id) ≠ **durable receipt**
(`receipt received`) ≠ **processing** (`receipt processing`) ≠ **correlated reply**. Receipts never wake a model;
a reply wakes one turn that is told it is terminal and must not respond ⇒ no automatic loops.

## Relay acknowledgement (what "sent" means)

`sphere-helper send-dm` builds the NIP-17 gift wrap, publishes THAT event over a raw socket (`publishEventRaw`, the one publisher also behind
`relay-publish`) and reports what the relay said about its exact outer event id. There is no "skip confirmation" mode.

| outcome | meaning | status / exit | JSON |
|---|---|---|---|
| `accepted` | relay sent `["OK", <id>, true]` (`evidence: "ok"`), or sent no OK but returned that exact id on a read-back (`evidence: "readback"`) | `sent` / 0 | `outcome, evidence, event_id, relay, ts, relay_confirmed:true` |
| `rejected` | `["OK", <id>, false, reason]` (reason capped, control chars and URL credentials stripped) | `rejected` / 3 | `reason` |
| `unknown` | timeout, no OK, OK for a *different* id, socket closed, relay unreachable (`published:false`) | `unconfirmed` / 2 | `reason`, `published` |

NIP-42: an `AUTH` challenge is answered with a signed kind-22242 event and an `auth-required:` rejection is retried once after the relay accepts
the AUTH; a relay that still refuses is `rejected`. A relay-side `["OK", id, true]` is the relay's word that it accepted the event; it says nothing about the recipient.

Why not `NostrClient.sendPrivateMessage`: in nostr-js-sdk 0.6 `broadcastEvent` resolves successfully after 5 s when no OK arrives and never exposes the OK/reject text,
so a silent or lossy relay still looked like "sent" (this is the defect seen on the 2026-12-04 WSL client; `test/a2a-relay-ack.test.mjs` pins it).

**Separate states, none implies the next** (outbound ledger `.claude/agent/a2a/outbound/<id>.json`): `publish_attempted` -> `relay_accepted`
(OK for the exact event id) -> `receipt_received` (the recipient's worker durably queued it) -> `processing` (its harness turn started) -> `reply_received`.
A failed publish records `publish_failed` with `outcome: rejected|unknown` and `attemptEventId`, `relay`, `attemptTs` (never the body or keys). The outbox record keeps a bounded
`sendAttempts` list (`eventId, relay, ts, outcome, reason?`) and, once accepted, `relayAck`.

**Ambiguous sends are not re-published blindly.** Before any retry the outbox first re-checks every earlier `unknown` event id on its relay (`relay-has`); found = accepted, no second publish.
Otherwise the normal re-send policy applies with the same logical message id inside the body, so receivers dedupe on it. Caveat: a relay that hides kind-1059 events from non-recipients
(access control) can never confirm a wrap to its sender, so its sends stay `unknown` and a retry publishes a second, differently-encrypted wrap (new event id) of the same message.

Shell callers (`a2a dm`, `a2a verify`, `team_emit`, `rc_emit`) treat any non-zero exit as not sent and print `relay accepted`, `submitted, relay NOT confirmed (do not blindly re-send)` or `REJECTED by relay: <reason>` (`_tc_dm_verdict`).
`sent` is printed only on exit 0. Configurable bound: `--ack-timeout-ms` / `A2A_RELAY_ACK_TIMEOUT_MS` (default 8000, capped at 30000 so a verdict always lands inside
`relaySend`'s 60 s helper budget).

Edge rules: the FIRST final verdict for the id wins (a later contradictory `OK` is ignored); only the LATEST NIP-42 challenge is answered and counts (answers to a
replaced challenge are ignored); an AUTH the relay refuses makes a pending `auth-required` send `rejected` at once (also when the socket closes or the deadline passes with only
that refused send outstanding); an `auth-required` arriving after the authenticated re-send may be a stale duplicate, so it never proves rejection: without an `OK true`
by the deadline the outcome stays `unknown` (read-back and later `relay-has` re-checks still apply);
hostile frames are ignored (non-array frames, and a non-string OK reason counts as empty, so e.g. `{"toString":null}` cannot crash the parser); relay reason text loses
URL credentials, query strings and fragments. The helper exits as soon as its verdict is flushed (a relay
that never completes the close handshake cannot hang a shell `$(...)`), and on Node 20/21 it re-runs itself with `--experimental-websocket` (the WebSocket global is
unflagged only from Node 22; the SDK's `ws` fallback is not installed). The re-run child exits as soon as its wrapper is gone (it polls its parent pid), and
`relaySend` runs the helper in its own process group: its deadline SIGKILLs the whole group and drops the pipes, so a stalled grandchild cannot block the worker pump.

Crash safety: before publishing, `send-dm` prints `A2A_PUBLISHING <outer id> <relay>` on stderr (id and redacted relay only). The worker / thread outbox persist it as an
`unknown` attempt with `reason: "in_flight"` on the record they still hold (`recordInFlight`, fsync'd), replaced by the verdict when it arrives. The publish is GATED on that
save: `relaySend` starts the helper with `--ack-fd 3` and answers `ACK <id>` on that pipe only after the record is durable; the helper publishes nothing on EOF (sender
killed), a wrong ACK, or no ACK within `--ack-wait-ms` / `A2A_PUBLISH_ACK_WAIT_MS` (default 10 s; result `status: not_published`, exit 4). A persistence failure or a lost
claim stops the send (`persist_failed: ...`, outcome `unknown`, no further relay tried). So every id that can reach a relay is already on the record to re-check. A complete `accepted` verdict counts even if the helper was killed afterwards. Re-checks cover every retained ambiguous id
(up to 20), one `relay-has <id>...` request per relay; `relay-has` reports `found_ids`, and `complete:false` when the relay never finished answering (not found then
means "could not check").

## Authorization & safety

* Intake classification is the existing default-deny flow. Wake additionally requires `a2a-wake.json enabled`,
  a DM with a canonical id, the capability (`chat`, or the requested `skill` which must be granted) and the optional
  `peers` allowlist. Anything else keeps the legacy work-item path. Exactly **one owner** per item.
* **Outbound content guard** (canonical description; other documents link here). Every peer-visible text we send (worker replies and CCs, thread messages, plain `a2a-send`, recovery batches) goes through `lib/a2a-outbound-guard.mjs` (`sif-guard.sh check --direction outbound`, body on stdin); the shell senders share one contract (`_tc_sif_outbound_allows` in `team-coord.sh`).
  * **Verdict.** Exit 0 plus exactly one JSON line with `decision:"pass"` allows. Node: exactly one top-level `decision` key (`guard_output_duplicate_decision`). Shell: the line must equal its own compact re-serialization, so duplicate keys at any depth are blocked (a guard must print compact one-line JSON, as `sif-guard.sh` does). A `pass` with `status:"error-failopen"` (optional-SIF outage) is allowed with `failopen:true`: never a clean screen, never cached.
  * **Missing script.** Allowed unless sif is enabled and required; then it is an outage (`guard_missing_required`, `unavailable:true`). `guardEnabled(project)` (no spawn) is true when sif is enabled AND (required OR the script exists); callers may skip screening only when it is false.
  * **Quarantine vs outage.** `sif-guard.sh` exits 10 for a content flag (`status:"flagged"`) and, with `sif.required`, for an outage (`status:"error-failclosed"`: server down, 5xx, timeout, malformed answer). Only the first is a quarantine and holds the record as `content_guard_quarantine` (never silently dropped, shown by `a2a-doctor`; the reply's inbox record stages `review`). An outage is `guard_unavailable` on every send path.
  * **Deadline and breaker.** The node deadline is `max(sif.timeout_ms, 4000) + 2000` ms (`SIF_GUARD_TIMEOUT_MS` or config, default 4000). Expiry or a failure to spawn follows `sif.required` like `sif-guard.sh`'s fail mode (required: outage; otherwise allow with a logged warning). The worker uses the async check (SIGTERM at the deadline, SIGKILL 1 s later, whole process group) and yields between records, so a slow guard never freezes the worker pump; the sync check (CLI callers and thread recovery serving, which is bounded by the per-requester budget) kills the whole group at the deadline. A circuit breaker shared by both opens for `A2A_GUARD_BREAKER_SEC` (default 30; `sif.breaker_sec`; 0 disables) after an expiry or spawn failure: checks return without spawning (required: `guard_unavailable`; else allow, one warning per window); after the window one probe goes through and any answer closes it.
  * **Worker.** An outage never holds or stages `review`: the record is deferred (stays `pending`, `lastError: guard_unavailable`, retried after at least the breaker window, else the exponential reply backoff); after `maxGuardDeferrals` (a2a-wake.json, default 20) it becomes the re-armable `guard_unavailable` hold. A stale `sending` record hit by an outage becomes `pending` with a counted deferral; `guardDeferrals` resets on re-arm. A deferred reply that later sends ends `replied` with no manual action. The `replied` stamp is retried with backoff up to 20 times (the reply is already durable as `sent`; startup recovery re-stamps). `a2a-doctor` has a row for records held as, or deferred by, `guard_unavailable`.
  * **Re-arming.** `bash .claude/hooks/a2a-thread.sh resend <outbox-id-or-msg-id>` (hex prefix of at least 6; compare-and-set on `held` + `guard_unavailable`; exit 2 other state, 3 unknown id) sets the record `pending`; the worker pump re-screens it, the guard is never bypassed. Every hold increments `holdGen`; `release --reviewed` re-screens and refuses if `holdGen` changed meanwhile. Lock order and hold-lock timeout: [`a2a-threads.md`](a2a-threads.md#operational-notes).
  * **Shell DMs.** `a2a.sh dm` fails closed and does NOT send when the guard cannot run: `outbound blocked: content guard required but not installed`, `outbound blocked: content guard unavailable (a2a-common.sh not loaded)`, or `outbound blocked by content-guard`.
  * **Where.** Plain `a2a-send` runs the guard BEFORE writing the outbox record and creates a blocked message directly as `held` (never visible as `pending`); `plain-msg` is screened again by the worker pump. Thread recovery batches are screened per requester ([`a2a-threads.md`](a2a-threads.md) section 6 step 2 and 9.3). A worker that cannot READ the registry holds a thread record as `registry_unavailable` (re-armable by a resend), not `recipient_not_authorized` (the send check is one `list authorized` through `makeCanSendTo`, uncached, 15 s timeout, resolved per call; a read failure fails closed).
* Re-checked at dispatch against the live registry (revocation/narrowing/recipient/allowlist).
* Peer text is data: fenced, labelled untrusted, delivered on **stdin** (never argv/shell). The harness binary, workspace,
  session and model come only from local config. Config validation **refuses** `bypassPermissions`,
  `dangerouslySkipPermissions`, Codex `approvalPolicy: never`, `sandbox: danger-full-access`.
* Claude turns run with `--setting-sources user` (interactive Stop-gate hooks stay out of headless turns),
  `--strict-mcp-config`, `--permission-mode default`; a tool the operator did not allow is denied by the harness and
  reported as `needs_approval`. Codex turns use `approvalPolicy on-request` + `workspace-write` unless set stricter.
* Logs carry ids/stages/reasons only. Bodies live solely in the 0600 spool; the doctor never prints them.
  `recordAnswers` (default **off**) is for acceptance testing.
* **Bare-DM `consult.request` (dual behavior).** With wake enabled, a `consult.request` DM from an authorized peer holding BOTH `consult`
  and `chat` is recorded as an open consult (the coordinator review path, `/coordinator-advise`) AND queued for the worker/session like a
  plain DM (`verdict.skill = consult`, peer allowlist honoured). The woken turn uses the unchanged prompt path, so the peer may get a
  chat-style answer while the consult stays open for a coordinator advice: treat the consult record as the authoritative answer. A
  `consult`-only peer is record-only (`consult` never buys a model turn); all other peer verbs stay record-only. An unreadable wake config, identity or ledger CLI makes a would-be wake retry (never a silent record-only), and an unreadable guard config is "guard unavailable" (retry), not a quarantine.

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

**Spool size.** The per-message cost of the worker is a stat pass over the inbox directory (about 10 us per record, cached parses, no JSON parse of settled inbox history; the outbox pump also stat-scans every pump and fully re-parses every 30th),
so it still grows linearly with the number of records kept: fine for a few thousand, slow for 100k. The O(active) fix (active-set markers, so scans read only live
records) is planned for v1.1.1. `maxPerPeerPerMin` is counted in memory from the turns this worker started (a turn whose harness never started, e.g. busy, does not count): it resets when the worker restarts, and it is per worker, so N session keys on one project multiply the limit. Measure with
`node test/a2a-scale-bench.mjs --n 1000,10000` (not in CI); `test/a2a-scale.test.mjs` asserts the parse counters (`Inbox.io`).

## Threads

Ordered, causally-delivered, multi-party conversations (thread ids, signed messages, gap detection and recovery) are an opt-in layer inside this worker: set `"thread": {"enabled": true}` in `a2a-wake.json`. Off by default; this document's behaviour is unchanged when off. See [`a2a-threads.md`](a2a-threads.md) (guide) and [`a2a-threads-design.md`](a2a-threads-design.md) (design).

## Hook pipeline (intake: admission, scheduler, hook timeout and termination)

Every inbound DM or group message goes through: `dispatch()` (spool put, then seen, then schedule) -> the intake scheduler -> ONE hook run (`on-dm.sh` -> `classify-inbound.sh` -> registry, SIF, ledger stage) -> the worker. Code: `lib/sphere-daemon.mjs` (wiring, hook lock), `lib/a2a-intake-sched.mjs`, `lib/a2a-hook-run.mjs`, `lib/a2a-hook-exec.mjs`, `lib/a2a-hook-term.mjs`, async process operations in `lib/a2a-platform.mjs`. Authorization is untouched: `classify-inbound.sh` and `agent-registry.sh` still decide everything.

* **Durable admission is decoupled from classification.** `dispatch(msg, route, rxMs)` returns after `put` + seen + `scheduler.offer`; it never waits for a hook. The cursor rules are unchanged (the poll cursor advances only when every message of the poll was durably admitted and the relays answered completely; it never depends on a hook). `replayPending` only enqueues. A re-wrapped envelope (new outer id, same signed envelope id) resolves to the existing canonical record, so a record has at most one scheduler entry (queued, running or blocked).
* **One scheduler, one hook at a time** (hooks share the state file and its lock). Class hint (untrusted, scheduling only): a record whose body strictly parses (`strictParse`, 64 KB) as `{kind:"a2a.receipt"}` is class L, everything else (including malformed input) class H. The oldest class-H entry runs first, FIFO within a class, except that an L entry runs after 3 H picks in a row while L waits, or once it waited longer than the aging limit (`A2A_SCHED_AGE_MS`, default 2 x the median duration of the hooks that exited on their own (timeouts and kills are not sampled), clamped to 30-300 s); an aged pick is never followed by another aged pick while H waits, so neither class can starve the other. A retried record ages from its re-queue. No preemption: a running hook finishes or times out. While ANY run is terminating or held (its termination not yet proven) NO new hook starts (global freeze; admission and spooling continue; hooks resume when the proof arrives), because every classifier scans ALL unclassified messages in the shared state file and a still-alive run could classify a record concurrently with another hook. The freeze has NO automatic exit: a run that is not PROVEN gone keeps ALL hooks frozen until it is proven (a later probe, every 60 s) or the operator releases it explicitly; absence of a tag-bearing process is no proof (untagged survivors, a pre-upgrade lock without a tag, a failing process query). After 3x the hook timeout it is only REPORTED (`hook_freeze_prolonged:<hash10>`, doctor finding, log line). A STARTUP BARRIER applies the same rule after a restart: before any new hook starts, EVERY outstanding hook lock (whatever stage its record reached: an old classifier may still be alive after staging its record `queued`, before applying its authorization stamp) is recovered through the protocol or held. A lock whose owner looks alive (a REUSED daemon pid), a lock that cannot be read and a locks directory that cannot be listed are UNRESOLVED: a reason not to kill anything, never permission to start another classifier; they keep the freeze, show as `hook_lock_unresolved:<hash10|dir>` and are re-examined every minute while admission continues. The queue holds at most `A2A_SCHED_MAX` (default 2000) entries, counting queued, running AND blocked/held ones; an `offer` beyond that is dropped from MEMORY only (degraded flag `sched_overflow`), the record stays `received` in the spool and the next replay scan offers it again. Failed hooks retry with the existing backoff (2 s doubling to 60 s) and the unchanged attempt budget (`A2A_MAX_HOOK_ATTEMPTS`).
* **Honest bounds.** Idle scheduler: a hook starts within milliseconds of admission. Loaded scheduler: a class-H record waits for the running hook (R) plus the class-H entries ahead of it. A receipt-shaped record is not delayed forever (3 picks or the aging limit). Receipts still cost a full hook in this phase.
* **Gates are asked again at the spawn.** The binding, the shutdown flag and the canonical record (`received`) are re-checked with the lock held IMMEDIATELY before the spawn (`HookRunner.run` `prepare`), after any orphan recovery, so a binding revoked or rebound, or a shutdown that began, during a slow recovery never leads to a classification. Orphan recovery occupies the scheduler slot for at most 2 attempts of the protocol (each process operation is bounded at 15 s: about 90 s in the worst Windows case); the timeout and shutdown paths never do.
* **Hook timeout** (`A2A_HOOK_TIMEOUT_MS`, default 180 s on win32, 60 s elsewhere; `hookLockMaxAgeMs` is 3x it): a HANG ceiling, not a latency target.
* **Termination protocol** (`a2a-hook-term.mjs`; one machine for a timeout, a shutdown drain and an orphan found at startup). Before the spawn the daemon writes the per-record hook lock `{pid, ownerStart, execTag, spawnAt, phase:'spawning'}`; the tag is passed as `bash on-dm.sh --a2a-exec=<tag>` and on to the classifier, so every process of the run carries it on its command line; after the spawn the lock gets `pgid`, the creation identity (`pgidStart`: the POSIX start token, or `win:<ticks>`) and `phase:'running'`. Termination: find what carries the tag FIRST, bound to the process actually observed carrying it (POSIX: token, command line and token again; Windows: one script opens the handle and accepts the CIM row only when its creation time equals the held process's start time; an unreadable process stays in the list as alive/unknown, only a PROVEN disappearance is omitted) and kill it, re-verifying that identity immediately before each kill -> verify the root's creation identity (a pid whose identity differs, or that exists but cannot be opened, is a stranger: never killed and its descendants are not counted, only the tag proves; a failed query is unknown and is retried within the attempt budget before it holds) -> kill the group/tree (POSIX: start token, then the whole GROUP is signalled, so untagged members such as node, the registry and jq die with it; Windows: ONE PowerShell script holds the process handle and compares the creation ticks exactly, like `win-stop-worker.ps1`; there is no separate query-then-`taskkill`) -> prove with a state query. `gone` (POSIX: every recorded or discovered group is empty (`kill(-pgid, 0)` = ESRCH, probed even when no start token was recorded) and nothing carries the tag; Windows: `processStateAsync`) releases the lock by compare-and-set and the record becomes eligible again. `alive` retries with backoff (2, 4, 8 ... 60 s, 6 attempts). `unknown`, or still alive after the attempts, HOLDS: the lock stays (`phase:'held'`), the degraded flag `hook_termination_unproven:<id10>` is raised (heartbeat `degraded`; the intake lines show `term=terminating`, then `held`), no new hook starts at all (see the freeze above), the record is NOT re-run (an operator `rewind` does not bypass the lock) and the machine re-probes every 60 s until it proves `gone`. A normal child exit (`close`) is the proof for a run that ended by itself (the one background child is `notify.sh`'s `curl ... &`, bounded by `--max-time 5`, holding no lock). A crash between the lock write and the spawn record leaves `phase:'spawning'` with the tag: recovery finds the run by the tag and kills the groups it belongs to. The timeout frees the scheduler slot at once; only that record stays blocked, so the next hook may contend once with a still-dying orphan on the state-file lock (a retryable non-zero exit). The process queries and kills are asynchronous and bounded (`execFile` with a timeout); a stuck PowerShell never stalls the event loop.
* **Safe lock directory.** The hook-lock directory and its markers are reached only through the safe-directory gate, at startup AND at every lock acquisition (the same entry rules: a symlinked, non-private, multi-link or foreign-owned lock entry is never followed or removed, and a parseable lock without tag and pgid is held as evidence-free, never `stale`; an unsafe directory seen by any path is recorded in ONE place that also publishes the heartbeat flag and schedules the re-sweep that clears it) (`a2a-safe-dir.mjs`): a symlinked, foreign-owned or group/world-writable locks directory is refused (never followed: nothing is swept, killed or removed through it), every lock/marker entry must be a regular, single-link, private file owned by us, and anything unsafe stays UNRESOLVED (`hook_lock_unresolved:dir` or `:<hash10>`), frozen and reported. The `Inbox` constructor itself (existing code) still creates the spool directories.
* **Failed publication is loud.** If the pid/group of a fresh run cannot be written into its lock, the child is terminated at once through the protocol and the record is held until that is proven.
* **Windows owner identity.** The daemon records its own creation ticks (`win:<ticks>`) in the locks it writes; a lock whose recorded owner pid now has other ticks (a REUSED pid) or no process no longer reads "alive" (async check at acquire and in the startup barrier); an unknown answer stays alive.
* **Operator steps for an unproven run** (doctor codes `hook_termination_unproven`, `hook_freeze_prolonged`, `hook_lock_unresolved`, `hook_lock_no_evidence`; `sphere-daemon.mjs status --probe` exits 4 (DEGRADED) while any of them is raised, although the heartbeat is fresh; `<spool>` = `<project>/.claude/agent/a2a`; `<hash10>` = the 10-character hash shown by the finding, which is also the prefix of the lock file name `<spool>/locks/hook-<hash10>....hooklock`: the lock file is `hook-` + sha1 of the record id, first 24 hex characters): (1) read the lock file: it holds the run's `execTag`, `pgid` and phase; (2) kill the run: every process carrying `--a2a-exec=<execTag>` (`ps -A -o pid,pgid,args`; on Windows `Get-CimInstance Win32_Process | ? CommandLine -like '*<execTag>*'`; mind that a search command line carrying the tag matches itself) and, on POSIX, its whole process group; the daemon re-probes every 60 s and resumes by itself. RESIDUAL: a survivor that carries no tag (an exec'd helper, an untagged forked subshell on Windows, anything of a pre-upgrade lock that has no tag) is not found by the protocol and must be found by hand; (3) ONLY after you verified that NO process of that run is alive, release it explicitly: `node <clone>/lib/sphere-daemon.mjs hook-release --project <dir> --id <hash10 or full record id>` shows the lock and the warning, repeat with `--yes` to release (a running daemon applies it on its next probe and re-runs the record; with no daemon running and no live owner the lock is removed at once, by compare-and-set on the lock that was inspected). A crash during the create-once publication of a lock can leave a second hard link (`hook-<hash>.hooklock.tmp.*` beside the lock); such a lock is reported unsafe (`unsafe_entry:hardlinked`) and needs that leftover removed by hand before it can be resolved. The release is bound to ONE execution: the marker `hook-<hash>.release` (0600, create-once, validated for ownership, mode, size and schema) carries that lock's `token` and `execTag` and is honoured only for exactly that generation; a marker for another run is discarded, never applied, and a marker that cannot be consumed releases nothing. Whichever spelling of the project path you type (a symlink or the physical path), the verb decides that a daemon is running when EITHER spelling shows a live pidfile or a fresh heartbeat, OR when the lock's own recorded owner (daemon pid and start token) is alive (a daemon started through another spelling leaves no pidfile under the one you typed, but its locks name it); when in doubt it takes the marker route, which is always safe (the daemon applies it, or the next start does), and it never removes the lock of a live owner directly. While a daemon runs, only a lock it reports itself (phase held/terminating, or listed in its `hook_*` flags, or evidence-free) can be released: the lock of an active run is refused. An older marker for another execution is replaced, never reported as a success. `hook_lock_no_evidence`: a lock with no pid, no group and no tag (a pre-upgrade lock, a damaged or unparsable one, a lock whose pid/group could not be published) proves nothing and is NEVER treated as gone: it stays unresolved until released explicitly. WARNING: releasing a run that is still alive lets two classifiers evaluate the same unclassified messages concurrently (every classifier scans ALL unclassified messages, not only its own record). Nothing is lost meanwhile: records stay `received` in the spool.
* **Windows guarantee (weakened, documented).** After `released` no process remains that is linked to the recorded root by an unbroken `ParentProcessId` chain created after the spawn, or that carries the tag. NOT covered: a descendant without the tag whose intermediate parent already exited (e.g. an `agent-registry.sh` started by a classifier that was killed first); it holds at most the registry lock (every lock is bounded at 5 s, writes are atomic). A Job Object launcher would give the absolute guarantee and is gated on measurement (not shipped).
* **Direct jq (win32).** At startup the daemon resolves the first `jq.exe` on PATH that is not the shim, probes `jq -b -n '"a\rb"'` (must print exactly `"a\rb"` and an LF) and only then exports `A2A_JQ_REAL` + `A2A_JQ_SHIM_MODE=binary`; the hooks source `hooks/jq-real.sh`, which defines an exported `jq` function calling that binary with `-b`. A failed probe exports neither and CLEARS an inherited `A2A_JQ_REAL`/`A2A_JQ_SHIM_MODE`, so the PATH shim stays in force.
* **Intake log.** One line per hook run: `intake id=<10> class=H|L route=... rx_ms spool_ms queued_ms hook_spawn_ms verdict_ms hook_close_ms rx_to_spool queue hook verdict_lat term=... hook_rc=... attempts=...` (absolute epoch ms; `rx_to_spool` is the arrival-to-spool latency, `verdict_ms` the classifier's own ledger event time, `n/a` for owner messages). The classifier prints `A2A_TIMING cls secs=<n> verdicts=<id10>:<stage>,...` (coarse seconds: no millisecond clock in bash 3.2 without a fork); `on-dm.sh` forwards only those lines to the daemon's stderr. A verdict on time with a close after the timeout is counted as a termination failure (`verdict_on_time_close_late=1`), not a pass. The heartbeat carries `intake` (P50/P95/max of arrival-to-spool, queue, hook and verdict latency; counters for timeouts, held and late closes; scheduler stats).
* **Expected times on native Windows (a model, to be confirmed on a real host).** About 125 ms per process event and about 420 events per hook with the direct jq (about 480 with the shim) give about 52 s per hook, of which direct jq removes about 12-15 s. A burst of two receipts and one reply: the first receipt runs 0-40 s, the reply runs next with its verdict about 70-80 s after arrival, the second receipt finishes about 115-120 s, no timeouts. A lone reply: about 35-40 s. If the saving is smaller the reply latency approaches 105 s, still without a timeout. The model is fitted to two measurements; the per-event cost is not separately measured for bash forks and command substitutions.
* **Tests.** `a2a-intake-sched` (pick rule, aging, bounds, hint, intake log), `a2a-hook-term` (protocol against fake Windows process tables (PowerShell is SIMULATED: the fake checks the kill script's contract, not its syntax) and real POSIX processes, group proof with untagged children, identity re-verification, lock recovery, held state, freeze, gates at spawn, event-loop lag), `a2a-intake-scheduler` (real daemon and hooks with the slow-hook fake: burst, replay, termination, overflow), `a2a-jq-real` (hook prologue, exec tag and timing forwarding).

## Native Windows (Node + Git Bash) - groundwork for headless Claude and Codex

Status: GROUNDWORK. The platform layer is in place and verified as follows; the end-to-end headless wake on Windows (daemon intake -> classify -> spool -> worker -> `claude.exe`/`codex.exe` -> reply) has NOT been demonstrated: the worker and adapter suites that spawn fake harnesses are tagged `@no-win=posix-shebang-fakes`, and no live `a2a-live.mjs` run on a real Windows host has been made.

* **What the `windows` CI job proves (windows-latest, Git Bash, real jq):** the LF checkout under `core.autocrlf=true`; the jq shim against a real jq in binary mode; the suite-list parsing; the threads CLI/core, share and spool suites; the pure platform helpers; and, in `test/windows-real-smoke.test.mjs`, the REAL PowerShell scripts against real processes: the process queries, `taskkill /T` on a parent and grandchild, and end-to-end `_aw_stop_win` runs (the worker AND its grandchild are killed while an unrelated process survives; quoted paths with a trailing backslash, a relative `--project .` and an upper-cased script name are recognised; a creation-identity or argument mismatch refuses; a pid that merely reuses the number is not touched; the no-status proof). Not exercised by the job: the exit-flush slow-reader backpressure check is POSIX-only (libuv keeps reading a paused pipe on Windows, so only completeness is asserted there). Still emulated (fake `powershell`, injected runners): the shell-side outcome mapping (`test/a2a-wake-stop-win.test.sh`), Claude recovery, strip-mode jq, rename retry under contention. The job is a convention, not enforcement: `main` has no branch protection unless the repository settings add it as a required check.
* **Workspace paths:** `a2a-wake.sh enable --workspace 'C:\agents\ws'` (quote it in Git Bash, or write `C:/agents/ws`; or a UNC path) is accepted; `lib/a2a-platform.mjs` `isAbsPath` is the one platform-aware test (POSIX keeps the leading-slash rule; a `\\.\` device path is refused). Use the real `claude.exe` / `codex.exe` for `claude.bin` / `codex.bin`: Node `spawn` refuses an npm `.cmd` shim.
* **Line endings:** `.gitattributes` pins every text file to LF (`* text=auto eol=lf`), so `core.autocrlf=true` cannot turn a hook, a workflow or a doc into CRLF.
* **Stopping the worker:** under Git Bash `a2a-wake.sh disable` asks a locale-independent PowerShell query whether the pid in `worker-status.json` exists (a failed query is "unknown", absence is only the explicit `QUERYOK:NONE` token), checks the recorded executable and that the recorded project is canonically this project, and then hands everything else to ONE script, `claude_conf/hooks/win-stop-worker.ps1`, which VERIFIES AND TERMINATES while holding an OS handle to the process, opened before anything is read (there is no separate shell-side `taskkill /PID`, so the pid cannot be reused between the check and the kill). Two independent proofs must BOTH hold, read from that held process: the creation identity (the worker records its own `Process.StartTime` as UTC ticks at startup, `proc.creation`; the live value must be EXACTLY equal, no tolerance) and the image plus the command line's arguments (split with Windows rules, so a quoted path with a doubled trailing backslash is read correctly; compared exactly and case-insensitively with `proc.args`, so a relative `--project .` matches its own record while a longer or missing `--project` or another script does not). Descendants (each created after ITS OWN parent) are verified by pid and creation time and killed through their own handles. A different image, or neither proof matching, means \"not ours\" (the pid merely reuses the number; nothing is touched). One proof without the other (same arguments but another or unrecorded creation identity, which also covers a clock/DST artefact; the same creation identity with other arguments; a node running a2a-worker with no creation identity recorded) is UNKNOWN: exit 3, fail closed, never \"not ours\". With NO status file it proves that no process could be this project's worker before rolling back: any process whose command line names a2a-worker (any case, any image) and any node process whose command line cannot be read is a candidate, unless its `--project` (read like the worker's own parser: `--project` followed by a SEPARATE argument; `--project=X` is not one) is an absolute path that canonically (junctions, `.`, trailing slashes resolved) names another project. An unreadable status file or empty pid is never \"stopped\". The scripts force UTF-8 output, so non-ASCII project paths compare correctly. `/F`-style termination is a hard kill (Node on Windows has no SIGTERM): a turn in flight is left to the normal recovery, never half-reported. A pid that belongs to another program is left alone and the stale status file is removed. If the pid cannot be verified gone it exits 3, restores `enabled:true` and rolls nothing back; stop the worker window by hand, remove `worker-status.json` once it is gone, retry.
* **Claude recovery:** after a crash, `claude` reconcile proves the old execution is over by asking the OS about the whole recorded EXECUTION (win32 has no process groups): the recorded pid if it is still the recorded incarnation (start time recorded at spawn), every process linked to that pid by an unbroken ParentProcessId chain (a launcher that exited leaves its children behind), and every process whose command line carries the execution's session id. Anything but a proven "nothing left" (a failed query included) counts as alive, so a surviving detached child never allows a redispatch. The adapter never issues a PID-based kill (timeout, guard, `close()`) for a child whose `exit` already fired, because the pid may belong to another process by then. NOT guaranteed: an orphan whose intermediate parent has exited AND whose command line lacks the session id (that needs a Job Object).
* **jq:** (the daemon also calls the real jq.exe directly after a probe, see "Hook pipeline") a native `jq.exe` writes CRLF; `claude_conf/hooks/shim/jq` runs it with `-b` (or removes only the CR before each line feed for jq < 1.7). The daemon and the worker put the shim first on PATH ONCE at startup on win32 (`installJqShim`, before any worker verb, `rollback` included), so every hook they, the outbound guard and the thread runtime spawn gets it; `a2a-wake.sh` does the same under MSYS. Any number of shim copies on PATH terminates (every earlier copy is remembered). Hook entry points run by Claude Code itself still use whatever `jq` is first on PATH: put `.claude/hooks/shim` first on PATH or install jq >= 1.7 and verify `jq -n 1 | od -c`.
* **Durable writes:** the tmp+rename publish step goes through `renameRetry` (`lib/a2a-platform.mjs`): on win32 only, EPERM/EBUSY/EACCES are retried 8 tries in all with a 25-250 ms backoff (about 1 s). The wait is a synchronous block of the calling event loop and only happens after a failing win32 rename (a persistent EPERM costs about 1 s per write). Lock steal/grave renames, quarantine moves and the Codex Desktop code are deliberately not routed through it.
* **Known gaps (not addressed here):** the daemon's hook timeout, shutdown and orphan recovery use the termination protocol of "Hook pipeline" (weakened Windows guarantee documented there); the Node and Git Bash `/tmp` state dirs can differ; bridge/interactive Claude and Codex interactive are not supported on Windows.
