# A2A: waking a Codex Desktop thread (adapter design, evidence, limits)

Status: **adapter implemented and hermetically tested (`test/a2a-codex-desktop.test.mjs`). It has NOT been verified against a real Codex Desktop on any
platform.** It is not wired into the worker yet. That waits for PR #93's contract shim (`durableSubmit`/`durableObserve`). The adapter passes PR #93's
`submitWithReconcile`, `durableSubmit` (across a simulated restart) and `durableObserve` when that module is placed beside it. That check was run by hand;
it is not in CI, because the module is not on this branch. Independent verification on Windows (Rocinante) belongs to Unibro, using
[`kits/codex-desktop-adapter/`](kits/codex-desktop-adapter/README.md).

Related: [`a2a-codex-session.md`](a2a-codex-session.md) (the interactive Codex **CLI** wake this builds on), [`a2a-codex-handoff.md`](a2a-codex-handoff.md) item C3,
PR #93 `docs/a2a-identity-model.md` section 4 (the adapter contract).

## 1. What the adapter does

```
worker/durableSubmit ──submit({identity, delivery_ref, prompt_ref})──▶ CodexDesktopAdapter
                                                                        │ bindings[identity] = exact Desktop thread id (operator config only)
                                                                        │ thread/read (exists, not ephemeral)  → look for our marker in queue, then turns
                                                                        │ thread/loaded/list (socket/proxy)    → loaded? busy?
                                                                        └ thread/queue/add {threadId, clientUserMessageId=uuid(marker), input:[pointer]}
                                                                              │
          transport socket : WebSocket on $CODEX_HOME/app-server-control/app-server-control.sock     (Linux, macOS; remote-SSH hosts are unsupported in v1)
          transport proxy  : WebSocket over the stdio of `codex app-server proxy [--sock PATH]`       (Windows)
          transport embedded: EXPERIMENTAL, OFF by default, not part of the kit steps (see "Experimental: embedded" below)
                                                                              ▼
                                         the app server that owns the thread runs the pointer as a new turn when the thread is idle
◀── {accepted:true, queue_receipt}  (no native_turn_ref yet)
status({queue_receipt}) → queued … → {started|running|completed, native_turn_ref} once a turn carrying the marker is visible in thread/read
reconcile({identity, delivery_ref}) → found{queued, queue_receipt} | found{native_turn_ref} | absent | unknown
```

* **Contract** (PR #93, implemented by interface; `lib/a2a-adapter-contract.mjs` is not imported). `delivery_ref` is the stable key, and `message_ref` is
  accepted as an alias. The marker is `sha256("a2a-codex-desktop|identity|delivery_ref")[:24]`. It is carried twice in the queued item: as `clientUserMessageId`
  (a uuid derived from the marker) and as `[a2a-ref:<marker>]` in the text. The text copy matters when a path does not preserve `clientId`. `submit`, `status`
  and `reconcile` all look **in the queue first, then in the turns**, so an item that moves from the queue into a turn between the two reads is still found.
* **Accepted means queued.** The result is `{accepted:true, queue_receipt}` with no `native_turn_ref`. The receipt is
  `cdx:<threadId>:q:<submissionId>:<marker>`. `status` and `reconcile` work before a turn exists. The turn ref is `cdx:<threadId>:turn:<turnId>`.
* **Ambiguity.** An explicit JSON-RPC error from `thread/queue/add` is a definite refusal. A dropped connection, a timeout, or a missing `queuedSubmission`
  after the request left this process is `ambiguous`, and the caller reconciles before any retry. `stateDir` is **required** for any adapter that can
  submit. It holds a tiny record per delivery (refs and states only), written **before** the queue write. `reconcile` returns `absent` only when the marker
  was verifiably never queued: no send record exists (nothing was ever sent from this state dir), or the record says the add was refused or the item was
  retracted, or a send record is older than `absentGraceMs` (default 10 minutes) **and** two looks `absentConfirmMs` apart show no marker in the queue or in
  the turns. Everything else that may have been sent is `unknown`, including an item that was accepted earlier but is now neither queued nor visible in a
  turn (it may sit between the queue and the persisted history). `submit` for a delivery with an unresolved earlier send returns `ambiguous` instead of
  sending a second item.
  **bundled-cli process limits.** On a timeout or output cap only the direct child is killed (`kill()`, then a forced kill after `killGraceMs`, default 1.5 s); grandchildren the binary may start are not reached.
  **bundled-cli, ambiguous results.** A `codex queue` run that exits non-zero, times out or floods leaves the record in state `ambiguous` (the pointer may have landed). It is never
  cleared by elapsed time alone. Observable (a socket/proxy answers): `submit` first adopts a landed item; otherwise it clears the record only on a **verified absent** (grace passed
  AND two marker lookups find nothing). Blind (nothing can observe the thread, `allowBlindQueue`): the record stays unresolved **forever**, `submit` returns `ambiguous` without
  spawning, and `reconcile` stays `unknown`, until an operator checks the Desktop thread and clears it with `adapter.clearAmbiguous({identity, delivery_ref})` or the kit's
  `clear-ambiguous --state-dir <dir> --ref <64 hex>` (typed `CLEAR`). Clearing means a later submit may queue a second pointer, so clear only when the first is verifiably not there.
* **Paused or stalled queue.** After an interrupt, and after a warm or cold resume, the queue stays **paused**; only `thread/queue/start` releases it
  (upstream test `interrupt_preserves_queue_and_queue_start_can_resume_a_non_head_item`). With `maxQueued: 1` every later pointer would then get `busy`
  forever. The adapter therefore checks: an **idle, loaded thread with no running turn that still has queued items for longer than `stallAfterMs`
  (default 30 s)** is reported as stalled. `status` returns `{status:'queued', stalled:true, detail:'queue_stalled: ...'}`, `submit` returns
  `{accepted:false, busy:true, stalled:true, error:'queue_stalled: ...'}` (nothing is added behind a stuck head), `probe` returns `ok:false, state:'stalled'`,
  `capabilities()` reports all `no`, and `diagnostics()` gives the reason. The adapter **never calls `thread/queue/start`**: it starts the **head** of the
  queue, which may be the human's own queued message, so releasing a paused queue is an operator action in Desktop. The state clears by itself on the next
  `probe`/`status` once the queue progresses.
  Timers are kept per thread id. Only a thread with earlier activity (a turn seen running, one of our items completed, a queued item that later left the
  queue) is reported as stalled with the wording "queue stopped progressing (could be paused or the item was removed)" (a human deleting a queued item in Desktop looks the same); otherwise the report says "no dispatch observed (unknown build behaviour)", because a build that never dispatches on an
  idle `queue/add` would look the same. `status` reads only the thread status, never the history, and a terminal turn is cached; a lost connection is
  `unknown` (`connection_lost`), never "not started".
* **Support tiers.** *Supported* means a loaded, idle thread (and busy, if each pointer ran after the human turn) as measured in the kit's evidence matrix.
  *Queued, not started* covers unloaded (`queue_only`) and app-closed (capability `no` for socket/proxy: nothing to talk to; a pointer queued earlier may be delivered when the thread is next resumed): the pointer is **queued, not started**. It is not a wake. `submit` returns
  `note:'queued, not started'` and `status` returns `detail:'queued, not started'`; the adapter never says "delivered".
* **`close()`** aborts requests in flight. A submit whose write had already left returns `ambiguous` (reconcile later). Message size is capped while reading
  (`maxMessageBytes`, default 4 MB). A child process that dies, errors or fills its pipes never raises an uncaught exception; the transport reports a
  clean failure and capabilities become `no`.
* **Idempotency.** Duplicate deliveries (sequential, concurrent, or after a restart with the same `stateDir`) return the same receipt or turn and send no
  second `queue/add`. The server does **not** dedupe `clientUserMessageId` (verified live on 0.163.0), so look-before-send is required.
* **One outstanding pointer per thread** by default (`maxQueued`). A second message gets `{accepted:false, busy:true}` and keeps its place in the durable spool.
* **Target.** Only `bindings[identity]`, an exact uuid. One thread per identity. Never a title, never "most recent", never anything taken from a peer
  (`threadId`/`thread`/`target`/`text` arguments are refused). An unknown or ephemeral thread is refused; a substitute thread is never used.
* **Pointer only.** The adapter never reads `prompt_ref`. The item holds the delivery id prefix, the marker, an optional 24-hex nonce for the MCP read, and
  fixed instructions. The session reads the message through the A2A tools (`a2a_read`, the `a2a-session` read command).
* **Method allow-list** (reused `CodexRpc` from `a2a-codex-lib.mjs`): `initialize`, `thread/loaded/list`, `thread/read`, `thread/queue/add|list|delete`. The
  following can never be sent: `turn/start` (on a busy thread it merges into the human's turn, spike S3), `turn/steer|interrupt`, `thread/resume` (it
  takes ownership of the thread; "thread already has an active writer"), `thread/queue/start` (it starts the **head** of the queue, which may be the human's own
  queued message), `thread/inject_items` (it adds model-visible history without a user turn, which is the wrong semantics, and it is used for Guardian reviews),
  and override fields. Approvals are never answered.
* **No side effects on Desktop.** No session-file edits, no config edits, no focus changes, no UI automation, no connection to Desktop's private IPC or
  its unidentified loopback listeners.

### Capabilities (per state; `capabilities()` uses the last `probe()`/`submit()` result)

| State | tier | socket / proxy | embedded (experimental, off) |
|---|---|---|---|
| `wake_loaded` (thread open and idle) | supported | `queue_only`; `yes` only with `verified.wake_loaded: true` | same |
| `wake_busy` (human turn running) | supported | `queue_only`; `yes` only with `verified.wake_busy: true` | same |
| `wake_unloaded` | queued, not started | `no` (refused, message stays queued); `queue_only` with `queueWhenUnloaded: true` | `queue_only` |
| `wake_app_closed` | queued, not started (may be delivered when the thread is next resumed; NOT a wake) | `no` (the control socket/server is gone, so nothing can be queued) | `queue_only` |
| control socket missing / proxy fails / bad config / queue stalled / `mode: remote-ssh` | none | all `no`, with the reason in `diagnostics()` | all `no` |

`verified` is how the operator records the kit's evidence (only the *supported* tier can become `yes`). It is per install, so it can be per platform, transport and version. The adapter never infers `yes` on its own.

### Configuration (`codexDesktop` block)

`bindings` {identity: threadId} (required) · `stateDir` (**required**, absolute) · `transport` socket|proxy|bundled-cli|embedded (default: socket, or proxy on Windows) ·
`socket` · `codexBin` (absolute; proxy and embedded) · `codexHome` · `queueWhenUnloaded` · `acceptedVersions` (default `["0.163.0"]`; each >= 0.148.0) ·
`strictVersion` · `verified` · `maxQueued` · `requestTimeoutMs` · `absentConfirmMs` · `absentGraceMs` · `stallAfterMs` · `maxMessageBytes` · `mode` (only
`local`; bundled-cli only: `observe` auto|socket|proxy|none, `allowBlindQueue`, `cliTimeoutMs` (30000), `cliMaxOutputBytes` (65536); anything else, such as `remote-ssh`, is refused: unsupported in v1). Embedded only: `allowEmbeddedExperimental`, `desktopCodexVersion`, `maxEmbeddedSpawns`. Refused: `model`, `effort`, `approvalPolicy`, `sandbox`, `cwd`, `permissionMode`,
`serverArgs`, `threadId`. No secret ever goes on a child's command line: the proxy gets `app-server proxy [--sock PATH]` and the embedded server gets
`app-server --listen stdio://`.

## 2. What is verified, what is claimed, what is unverified

| Fact | Status | Source |
|---|---|---|
| `thread/queue/add|list|delete` + `clientUserMessageId` -> `clientId` on the started user item; queue drains after a human turn; server does not dedupe the client id; detached thread drains headlessly | **verified** (CLI TUI, Linux, 0.163.0) | our live gate, [`a2a-codex-session.md`](a2a-codex-session.md); memory note "Codex wake spike results" |
| `thread/queue/{add,list,update,delete,reorder,start}` and notification `thread/queue/changed` are `#[experimental]`; they need `capabilities.experimentalApi` | **sourced** | `openai/codex` `codex-rs/app-server-protocol/src/protocol/common.rs` (main, 2026-12-06) |
| The queue API first appears in **rust-v0.148.0** (absent in 0.147.0), so it is present in 0.151.0 and 0.163.0 | **sourced** | `common.rs` at tags rust-v0.147.0 / 0.148.0 / 0.151.0 / 0.163.0 |
| The queue is **durable**: an item added for a NOT-loaded thread is persisted and dispatched on the next `thread/resume` (cold resume); the queue holds at most 100 items; an interrupt preserves the queue, which then stays **paused**; warm and cold resume do not release it either, only `thread/queue/start` does; queued turns carry `turn_trigger: "queue"` in turn metadata | **sourced** (tests in 0.151.0 and main) | `codex-rs/app-server/tests/suite/v2/thread_queue.rs` (`cold_thread_resume_dispatches_a_persisted_queued_submission`, `queue_rejects_messages_after_reaching_its_capacity`, `interrupt_preserves_queue_...`, `idle_queue_dispatch_preserves_client_id`) |
| `codex queue --thread` without `--remote` uses the local daemon if one runs, or else an **embedded** app server. It **refuses** to queue through an embedded server while a local daemon answers ("cannot queue through an embedded app server while a local app-server daemon is running") and treats `--no-daemon` as forbidden, to avoid writing through a separate server; a resume rejected with "thread already has an active writer" still counts as success | **sourced** | `codex-rs/tui/src/session_queue_commands.rs`, `codex-rs/cli/tests/queue.rs` |
| Local Codex Desktop talks to its own app server over **stdio** ("local stdio desktop sessions (`Codex Desktop`)") | **sourced** | `codex-rs/app-server/README.md` (main), User verification section |
| `codex app-server proxy [--sock PATH]` is a raw byte pipe between stdio and the control socket (default `app_server_control_socket_path(CODEX_HOME)`) | **sourced** | `codex-rs/cli/src/main.rs`, `codex-rs/cli/tests/app_server_proxy.rs` |
| The daemon supports Linux, macOS and Windows; Windows auto-attach needs the canonical AF_UNIX path to fit 108 bytes (use a shorter `CODEX_HOME`); Windows start needs a non-elevated terminal; state under `CODEX_HOME/app-server-daemon/` | **sourced** | `codex-rs/app-server-daemon/README.md` |
| `--listen unix://` = "WebSocket connections over Codex's default app-server control socket"; WebSocket on TCP is "experimental and unsupported"; thread status values `notLoaded|idle|systemError|active` (+`activeFlags` such as `waitingOnApproval`); an idle thread with no subscriber unloads after 60 s by default (`thread_unload_delay_secs`), with `thread/status/changed` then `thread/closed` | **sourced** | learn.chatgpt.com/docs/app-server (developers.openai.com/codex/app-server redirects there) |
| Desktop remote-SSH projects start the remote app server over SSH ("using the remote user's login shell"); the commands seen are `codex app-server --listen unix://` and `codex app-server proxy`; on a native Windows **host** the proxy fails with os error 10050 (issue open) | **sourced** (docs + issue) | learn.chatgpt.com/docs/remote-connections; github.com/openai/codex/issues/22965 |
| Windows Store Desktop with standalone CLI 0.151.0 on Rocinante: no control socket and no daemon pid file; Desktop owns two loopback TCP listeners (protocol unidentified, never connected); antimalware blocks PowerShell probe scripts | **claimed, unverified** | Unibro report (Codex side) |
| Dec 5: the bundled Windows CLI's queue woke the exact already-loaded native Desktop scratch thread without UI input and completed a real turn | **claimed, unverified**. It may be the `codex queue` embedded fallback, but upstream forbids that combination and nobody has shown it safe; our hermetic tests do not prove it | Unibro report |
| Queue acceptance alone is not wake; cold Desktop, macOS/Linux Desktop, SSH Desktop and Nostr-to-Desktop are unverified | **claimed** (and we agree) | Unibro report |
| Thread continuity (the turn appears in the ORIGINAL Desktop thread), behaviour when busy/unloaded/app-closed on Desktop, latency | **unverified** on every platform | kit evidence matrix |

### Where the official sources differ from our memory notes (2026-12-03/04)

* **The queue is durable and has more methods.** The notes treat `thread/queue/*` as add/list/delete on loaded threads. Current sources (already in 0.151.0)
  also have `update`, `reorder`, `start` and the `thread/queue/changed` notification. Items for unloaded threads persist and run on resume. Capacity is 100.
  After an interrupt the queue **pauses**. Warm and cold resume leave it paused; only `thread/queue/start` releases it (upstream test
  `interrupt_preserves_queue_and_queue_start_can_resume_a_non_head_item`). Consequence: an A2A pointer can sit behind an interrupted turn, and the adapter
  will not unpause it (that would start the human's queued head). It detects and reports the stall instead (see the paused-queue bullet above).
* **Thread unload.** The notes say the thread stayed loaded for 12 minutes or more after detach (0.163.0 daemon). Current docs say an idle thread with no
  subscriber unloads after 60 s by default. The difference is unexplained (version, or the daemon's own subscription). Treat `unloaded` as a normal state.
* **`codex queue` has an embedded fallback, and forbids the risky use of it.** It may be the mechanism behind Unibro's Windows Desktop result, but it
  refuses to queue through an embedded server while a daemon answers and treats `--no-daemon` as forbidden. So we do not ship it as a normal path.
* **The Feb 2026 "Desktop uses a stdio child" statement still holds** for local Desktop (README, main), so the control socket does not reach a local Desktop thread.
* **The daemon README** mentions the control socket but does not give the proxy command or the default path (those are in `cli/src/main.rs`). It documents
  the 108-byte Windows AF_UNIX rule and the `daemon_updates` policy.
* `thread/inject_items` exists ("append raw Responses API items ... without starting a user turn"). It is rejected for waking: it does not start a turn.

## 3. Per-platform support matrix

| Platform / mode | Transport | Reaches the Desktop thread? | Adapter default capabilities | Evidence |
|---|---|---|---|---|
| **Windows, local Desktop** | `proxy` reaches only a control-socket server (none was found on Rocinante). Embedded: experimental, off, see below | proxy: **no**, unless a daemon owns the thread. embedded: claimed (Dec 5), unproven and forbidden upstream | proxy: per probe (all `no` when the socket is missing) | unverified; the Codex side runs the kit |
| **macOS, local Desktop** | `socket` (CLI daemon threads) | socket: only if Desktop's thread lives on the daemon (sources say it does not) | `queue_only` / `no` | none |
| **Linux, local** (Desktop preview, or CLI TUI) | `socket` | CLI TUI on the daemon: **yes** (verified, 0.163.0). Desktop: unknown | `queue_only` until `verified` | CLI verified; Desktop none |
| **Desktop remote-SSH project** | **UNSUPPORTED in v1 (deferred technical debt)** | not tested: no SSH test host, and upstream Windows remote-SSH is broken (openai/codex #22965, open) | all `no`, reason "remote-ssh unsupported in v1" (`mode: remote-ssh`) | none |
| Any platform, Desktop closed | socket/proxy: refused | nothing is queued | `no` | unverified |
| Any platform, thread unloaded (`queueWhenUnloaded`) | socket/proxy: queued durably | runs when the thread is next resumed: **queued, not started, not a wake** | `queue_only` | unverified |

## 4. Limits

* Nothing here is proven for Desktop. The `yes` capability values must come from the kit's evidence, per platform, transport and version.
* A pointer that needs an approval waits for the human. A pointer behind an interrupted turn waits for an operator's `thread/queue/start`. Neither is unblocked by us.
* `thread/read` with turns can be large. Status polling is the caller's choice; the adapter itself does not poll.
* Same-UID hostile processes are out of scope (owner decision), as for the CLI wake.
* Version gate: `acceptedVersions` must list the build; the default is the only one we verified (`0.163.0`). Anything below 0.148.0 is always refused.

## Experimental: embedded

Off by default. It is not a step of the kit, and the kit has no default path to it. **Upstream forbids this combination and nobody has shown it safe.**
`codex queue` refuses to queue through an embedded app server while a local daemon answers, and treats `--no-daemon` as forbidden, to avoid writing through
a separate server. Our `embedded` transport starts a private `codex app-server --listen stdio://` on your real `CODEX_HOME`. That server reads saved logins at
start, it cannot see whether Desktop's own server has the thread loaded or busy, and Desktop's server is not known to run an item that a different
server wrote. The hermetic test for it exercises the **fake** only (the fake models both outcomes); it is not evidence about a real Desktop.

It runs only with all of: `allowEmbeddedExperimental: true` (kit: `--allow-embedded-experimental`), an explicit absolute `codexBin` (kit: `--codex`), and
`desktopCodexVersion` equal to the version the private server reports (kit: `--desktop-codex-version`, from Help, About). It is refused when a daemon pid is
alive or any control socket answers (Windows: probed through `codex app-server proxy`), when the socket state cannot be verified, on a version mismatch,
and after `maxEmbeddedSpawns` private servers (the kit uses 1). Status is read over **one** connection. All capabilities stay `queue_only`/`no` until evidence
exists. We are waiting for the Codex developer's answer before going further.

## Experimental: observe `receipt` (no proxy, hermetic-tested only)

`codexDesktop.observe: "receipt"` (explicit; `auto` never picks it; `bundled-cli` transport; Windows OK) queues the pointer with `codex queue` and observes nothing:
status/reconcile report the queue as `unobserved`, and `started` comes ONLY from an authenticated claim. Submit issues a single-use nonce bound to (thread, marker)
(only its hash is stored) and puts it in the pointer. Run the a2a MCP server with `A2A_DESKTOP_STATE_DIR=<codexDesktop.stateDir>`: `a2a_read` then takes the thread and
turn id ONLY from the harness-written `_meta["x-codex-turn-metadata"]` (never a tool argument), verifies the nonce, and the first valid claim writes a create-once receipt
(`cdx-receipt-<marker>.json`: thread, turn, time). Wrong/absent metadata, nonce or thread, a second or racing claim are refused with no body. A receipt proves pickup, not completion.
Before returning text `a2a_read` consults the durable ledger by signed inner MID (a repeated pointer returns `duplicate:true`, no body) and checks causal parents (absent parent:
gap result + one bounded `a2a.thread.sync` request via the outbox, no body, item stays recoverable). Submit is per-thread serial in this mode and on the blind path:
any record for the thread in `intent|accepted|ambiguous` without a claim receipt answers `busy:true` with no CLI call; an operator releases a never-claimed one with
`clearAccepted` (or `clearAmbiguous` for intent/ambiguous) after checking Desktop. `clearAccepted` leaves a `released` tombstone (the same delivery is never queued again) and revokes the old nonce.
A crash at submission leaves `intent`, i.e. ambiguous: never resent. UNVERIFIED against a live Desktop.

Read path (`lib/a2a-desktop-receipt.mjs`, files in `lib/a2a-desktop-state.mjs`, ledger view in `lib/a2a-desktop-ledger.mjs`, adapter rules in `lib/a2a-adapters/codex-desktop-receipt.mjs`):

* **Eligibility is affirmative.** A read is served only for a ledger record the worker already dispatched with a wake verdict (`queued|leased|dispatched|started`); anything else is refused.
* **Framing.** The text is the worker's own prompt (`session-prompts/<id>.txt`, staged before the pointer is queued, with registry label/capabilities and thread context); until the worker is wired
  to this adapter a degraded minimal `buildPrompt` framing is used. Peer text is always UNTRUSTED and fenced.
* **Reply/ack.** `a2a_reply`/`a2a_ack` work for Desktop deliveries only from the turn that holds the claim, with the Desktop nonce. The delivery record they use carries the nonce hash with a
  `desktop:` prefix, so the legacy Codex authorizer can never accept a Desktop credential (before or after revocation); a record created by another harness is never reused. The MCP server
  routes to this path only for a nonce this adapter issued, so `A2A_DESKTOP_STATE_DIR` does not affect other pointers. The answer is the standard create-once, cycle-stamped file; the worker does
  the worker consumes it through the answer consumer (next section).
* **Delivered = ledger entry.** The order is: bind the delivery record, link the receipt, set the read turn, write `cdx-mid-<mid>.json` LAST. A receipt without that entry is not a claim and not
  delivery; if anything fails in between, the SAME turn reading again resumes the unfinished claim, any other turn is refused. Receipt/ledger files are published through the canonical create-once
  primitive and a publication whose directory fsync failed is an error (no body returned).
* **Parents.** Resolved with the thread service's own lookup (`ledgerRecordFor`/`stateOutcome`): envelope alias, a parent we authored is delivered, skipped/denied parents never block. A parent
  dispatched to this adapter whose pointer was not delivered by a claim (queued, held, released, unreadable state) is pending. A held read is NOT delivery, so a held child never satisfies its own child.
* **Held reads.** A read answered "not ready" writes a hold bound to that attempt's nonce hash. It releases the per-thread gate (a child waiting on its parent cannot block the parent) but keeps the
  nonce valid. The next `submit` of the same delivery after `holdRetryMs` (default 60 s) re-issues the pointer under a NEW nonce that revokes the old one, at most `maxReissues` (default 5) times.
* **Gate and corruption.** Submits are serialized per thread inside one adapter process (two adapter processes sharing one state dir are not coordinated: run exactly one). The gate, the parent check and
  submit fail closed: an unreadable directory, a corrupt or invalid-shaped record of another delivery blocks; an unreadable record of the same delivery is ambiguous and reconcile says `unknown`.
* **Release.** `clearAccepted` revokes the nonce first, then writes the `released` tombstone (never resent, reads refused); a repeat on a `released` record finishes an interrupted release.
  `clearAmbiguous` and ambiguous results keep the nonce hash so the next attempt revokes the previous credential.

### Answer consumer (`lib/a2a-desktop-answer.mjs`, `test/a2a-desktop-answer.test.mjs`)

`DesktopAnswerConsumer` is the worker's side of the answer file, in the worker's async-wait protocol (`async`, `awaitAnswer`, `reconcile`, `answerWindowMs`). The worker settles what it
returns exactly like any other harness (`markConsumed` -> `afterFinished` -> relay-confirmed reply); the consumer itself relays nothing. Registering the Desktop adapter as a worker harness
(and composing it with the consumer) still waits for PR #93's contract shim; the tests compose them by hand under a real Worker.

* **An answer counts only if** the delivery record is bound to the thread that read the pointer (`desktopMarker`, `readTurnId`), a claim receipt for that marker has the same thread and turn
  and is not a body-less duplicate, the answer carries a delivery-cycle stamp (`replyMessage` always writes one), `answerRead` (cycle, owner, identity binding) says `answer`, and `owner`
  equals that thread. Anything else is not relayed and the reason is logged once (including a receipt that is missing or unreadable: check that the worker and the MCP server use the same
  `A2A_DESKTOP_STATE_DIR`; `a2a-doctor` reports `desktop_state_dir_mismatch` when the worker's `codexDesktop.stateDir` and the `.mcp.json` env differ). Same-user processes that can copy
  `inc`/`gen` out of `codex-deliveries` and forge the claim-receipt state can forge an answer: outside the threat model, as for every file-based harness.
* **First valid reply wins** (create-once answer file); one read, one decision. A crash between the read and the relay re-reads the same immutable file in `reconcile`; the inbox
  state machine (`finished` is idempotent, the reply is queued by record id) decides, so a reply is never relayed twice. A crash after `finished` with no recorded answer is recovered the
  same way; when the execution session is unknown the record stays `ambiguous` and nothing is relayed.
* **The window** is the shared lifecycle `lib/a2a-answer-window.mjs` (also used by `codex-session`; the bridge `session` adapter shares its `Waiters` but keeps its own two-lock closure).
  The closure is a create-once tombstone under the delivery lock (`CodexDeliveries.closeWindow`), only for the cycle the wait started with: a delivery that moved under the wait is
  `E_FENCE` (the worker reconciles the current cycle), never closed by the old waiter. A failing closure is retried (`closeRetries`, default 5, `closePauseMs`), then reported as `timeout`
  with "outcome UNKNOWN" (the worker marks the message `ambiguous`; the delivery record is closed so late replies are refused). The worker never re-runs a timed-out message; an operator
  requeue after a window close ends `ambiguous` again, because the Desktop adapter never starts a new cycle for a delivery it already sent.
* **A window that closes with the pointer never read releases the delivery:** the consumer calls #104's `releaseAccepted` (nonce revoked first, then the `released` tombstone; needs the
  adapter in the consumer's ctx), so later deliveries on that thread are not answered `busy` until an operator acts and the pointer is never resent. A pointer that was picked up is
  untouched (its receipt already released the gate).
* **Never resend on an unknown outcome:** the Desktop thread cannot be observed, so `reconcile` answers `pending` (keep waiting) without an answer, never "not started". A crash between
  the worker's dispatch and the adapter's submit therefore ends as `ambiguous` after the window (operator), not as a second pointer.
* Not in this change: the cross-process per-thread submit lock (`lib/a2a-file-lock.mjs`, PR #95); it lands once #95 and #104 are combined.

## Technical debt

* **Remote-SSH verification**: skipped for v1 (no SSH test host; upstream Windows remote-SSH failure openai/codex #22965 is open). The adapter refuses the mode;
  the Praxis dev platform is expected to pick it up.
* **Embedded mode**: experimental, off, pending the Codex developer's answers (questions below).
* **Open races**: the stall detector and the unresolved-send grace use wall-clock thresholds, not queue-history evidence; two worker processes sharing one
  `stateDir` are not coordinated by a lock; an item that moves from the queue into a turn between two reads is covered by queue-then-turns order, but history
  lag longer than `absentGraceMs` could still produce a false `absent`; the worker integration (PR #93 `durableSubmit`) is not wired yet.

## 5. Rollback

The adapter is not wired into any worker or bridge yet, so there is nothing to roll back on a running host. Delete the `codexDesktop` config block if you
added one. Retract a stray pointer with `adapter.retract({identity, delivery_ref})`, which deletes only an item carrying that marker, or remove it from the
thread's queue in Desktop. The adapter keeps advisory records in `stateDir` (refs and states only); delete that directory. Revert the code by reverting
`lib/a2a-adapters/codex-desktop.mjs` and the `stream` option in `lib/a2a-ws.mjs` (unused by other callers).

## 6. Reused and rejected

Reused: `CodexRpc` (hard method allow-list, approvals never answered), `checkSocket` (owner-checked symlinks), `versionOf`, the dependency-free WebSocket
client (now also over a duplex stream), the look-before-send and queue-then-history order of the CLI adapter, the fake app server (extended), and the official
`codex app-server proxy` and the `codex queue` embedded-server pattern. Rejected: `turn/start`/`turn/steer` injection, `thread/resume`, `thread/queue/start`,
`thread/inject_items`, Desktop's private IPC and its unidentified loopback listeners, UI automation, focus stealing, session-file edits, and substitute CLI
threads.

## 7. Open questions for Unibro

1. On Rocinante, does `probe` (without embedded) report `Desktop-private app server`? And, for the Codex developer: is queueing through a separate embedded
   server into a Desktop-held thread supported or safe, given that upstream `codex queue` forbids it?
2. **bundled-cli (developer-reported, unverified here).** The Dec 5 wake is reported to have used the Store-bundled `codex.exe queue --thread <uuid> --message <marker>` (codex-cli 0.174.0-alpha.17, no `--resume`/`--remote`), Desktop open, thread loaded and idle; the bundled `queue --help` lists `--thread/--message/--resume`, the standalone 0.151.0 only `--thread/--message`; the Desktop-owned bundled app server had no explicit `--listen`/WebSocket. The adapter's `bundled-cli` transport runs exactly `[queue, --thread, <uuid>, --message, <pointer>]` (argv array, inherited env, timeout, output caps; non-zero exit/timeout after spawn is AMBIGUOUS and reconciled by marker before any retry) and observes through socket/proxy when one answers, otherwise `unknown` (never absent; blind queueing needs `allowBlindQueue`). OPEN: the receipt format printed on success (we parse JSON `queuedSubmission.id`/`id`, else record "queued (no receipt)"); the behaviour on an unloaded thread (does the CLI fall back to an embedded server?); back-to-back queueing (is a second `queue` while one is pending/running safe?); whether the binary has any read-only subcommand to observe a thread (none is used); the effect of the binary's own CODEX_HOME resolution.
3. Which binary ran Dec 5: the MSIX-bundled `codex.exe` or the standalone 0.151.0, and was its `CODEX_HOME` the same as Desktop's?
4. busy / unloaded / app-closed rows: does a durable item run when the thread is reopened, and is it visible live or only after a reload?
5. Is there any build where Desktop exposes the control socket locally (a daemon-attached Desktop)? If yes, `proxy` is the route (embedded stays off).
6. Can the Store package's `WindowsApps` executable be launched directly by path (the package directory is access-restricted on many installs)? The kit refuses a `--codex` that cannot answer `--version`.
7. Can `codex queue` start a daemon (or a private server) when Desktop is closed, and would that give the thread a second owner?
8. Remote-SSH from Windows to a Linux host: does the host's `--listen unix://` server list the Desktop thread in `thread/loaded/list`? (Deferred technical debt: unsupported in v1.)
