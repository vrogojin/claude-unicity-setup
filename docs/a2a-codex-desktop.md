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
          transport socket : WebSocket on $CODEX_HOME/app-server-control/app-server-control.sock     (Linux, macOS, remote-SSH host)
          transport proxy  : WebSocket over the stdio of `codex app-server proxy [--sock PATH]`       (Windows)
          transport embedded (opt-in): JSONL over a private `codex app-server --listen stdio://` on the same CODEX_HOME → durable thread queue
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
  after the request left this process is `ambiguous`, and the caller reconciles before any retry. A local advisory record (refs and states only, in
  `stateDir`) prevents a false `absent`. If something may have been sent, absence needs two looks `absentConfirmMs` apart. An item that was accepted earlier but
  is now neither queued nor visible in a turn is reported `unknown`, never `absent`.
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

| State | socket / proxy | embedded (opt-in) |
|---|---|---|
| `wake_loaded` (thread open and idle) | `queue_only`; `yes` only with `verified.wake_loaded: true` | same |
| `wake_busy` (human turn running) | `queue_only`; `yes` only with `verified.wake_busy: true` | same |
| `wake_unloaded` | `no` (refused, message stays queued); `queue_only` with `queueWhenUnloaded: true` (runs at the next resume) | `queue_only` (the owner cannot be seen) |
| `wake_app_closed` | `no` (the control socket/server is gone, so nothing can be queued) | `queue_only` (durable queue; runs when the thread is next opened) |
| control socket missing / proxy fails / bad config | all `no` | all `no` if the private server cannot start |

`verified` is how the operator records the kit's evidence. It is per install, so it can be per platform, transport and version. The adapter never infers `yes` on its own.

### Configuration (`codexDesktop` block)

`bindings` {identity: threadId} (required) · `transport` socket|proxy|embedded (default: socket, or proxy on Windows) · `socket` · `codexBin` (absolute; proxy and
embedded) · `codexHome` · `allowEmbeddedServer` · `queueWhenUnloaded` · `acceptedVersions` (default `["0.163.0"]`; each >= 0.148.0) · `strictVersion` ·
`verified` · `maxQueued` · `stateDir` · `requestTimeoutMs` · `absentConfirmMs`. Refused: `model`, `effort`, `approvalPolicy`, `sandbox`, `cwd`, `permissionMode`,
`serverArgs`, `threadId`. No secret ever goes on a child's command line: the proxy gets `app-server proxy [--sock PATH]` and the embedded server gets
`app-server --listen stdio://`.

## 2. What is verified, what is claimed, what is unverified

| Fact | Status | Source |
|---|---|---|
| `thread/queue/add|list|delete` + `clientUserMessageId` -> `clientId` on the started user item; queue drains after a human turn; server does not dedupe the client id; detached thread drains headlessly | **verified** (CLI TUI, Linux, 0.163.0) | our live gate, [`a2a-codex-session.md`](a2a-codex-session.md); memory note "Codex wake spike results" |
| `thread/queue/{add,list,update,delete,reorder,start}` and notification `thread/queue/changed` are `#[experimental]`; they need `capabilities.experimentalApi` | **sourced** | `openai/codex` `codex-rs/app-server-protocol/src/protocol/common.rs` (main, 2026-12-06) |
| The queue API first appears in **rust-v0.148.0** (absent in 0.147.0), so it is present in 0.151.0 and 0.163.0 | **sourced** | `common.rs` at tags rust-v0.147.0 / 0.148.0 / 0.151.0 / 0.163.0 |
| The queue is **durable**: an item added for a NOT-loaded thread is persisted and dispatched on the next `thread/resume` (cold resume); the queue holds at most 100 items; an interrupt preserves the queue (it then waits for `thread/queue/start` or resume); queued turns carry `turn_trigger: "queue"` in turn metadata | **sourced** (tests in 0.151.0 and main) | `codex-rs/app-server/tests/suite/v2/thread_queue.rs` (`cold_thread_resume_dispatches_a_persisted_queued_submission`, `queue_rejects_messages_after_reaching_its_capacity`, `interrupt_preserves_queue_...`, `idle_queue_dispatch_preserves_client_id`) |
| `codex queue --thread` without `--remote` uses the local daemon if one runs, or else an **embedded** app server ("cannot queue through an embedded app server while a local app-server daemon is running"); `--no-daemon` is refused; a resume rejected with "thread already has an active writer" still counts as success | **sourced** | `codex-rs/tui/src/session_queue_commands.rs`, `codex-rs/cli/tests/queue.rs` |
| Local Codex Desktop talks to its own app server over **stdio** ("local stdio desktop sessions (`Codex Desktop`)") | **sourced** | `codex-rs/app-server/README.md` (main), User verification section |
| `codex app-server proxy [--sock PATH]` is a raw byte pipe between stdio and the control socket (default `app_server_control_socket_path(CODEX_HOME)`) | **sourced** | `codex-rs/cli/src/main.rs`, `codex-rs/cli/tests/app_server_proxy.rs` |
| The daemon supports Linux, macOS and Windows; Windows auto-attach needs the canonical AF_UNIX path to fit 108 bytes (use a shorter `CODEX_HOME`); Windows start needs a non-elevated terminal; state under `CODEX_HOME/app-server-daemon/` | **sourced** | `codex-rs/app-server-daemon/README.md` |
| `--listen unix://` = "WebSocket connections over Codex's default app-server control socket"; WebSocket on TCP is "experimental and unsupported"; thread status values `notLoaded|idle|systemError|active` (+`activeFlags` such as `waitingOnApproval`); an idle thread with no subscriber unloads after 60 s by default (`thread_unload_delay_secs`), with `thread/status/changed` then `thread/closed` | **sourced** | learn.chatgpt.com/docs/app-server (developers.openai.com/codex/app-server redirects there) |
| Desktop remote-SSH projects start the remote app server over SSH ("using the remote user's login shell"); the commands seen are `codex app-server --listen unix://` and `codex app-server proxy`; on a native Windows **host** the proxy fails with os error 10050 (issue open) | **sourced** (docs + issue) | learn.chatgpt.com/docs/remote-connections; github.com/openai/codex/issues/22965 |
| Windows Store Desktop with standalone CLI 0.151.0 on Rocinante: no control socket and no daemon pid file; Desktop owns two loopback TCP listeners (protocol unidentified, never connected); antimalware blocks PowerShell probe scripts | **claimed, unverified** | Unibro report (Codex side) |
| Dec 5: the bundled Windows CLI's queue woke the exact already-loaded native Desktop scratch thread without UI input and completed a real turn | **claimed, unverified**. This fits the sourced embedded-queue mechanism above, which the `embedded` transport reproduces | Unibro report |
| Queue acceptance alone is not wake; cold Desktop, macOS/Linux Desktop, SSH Desktop and Nostr-to-Desktop are unverified | **claimed** (and we agree) | Unibro report |
| Thread continuity (the turn appears in the ORIGINAL Desktop thread), behaviour when busy/unloaded/app-closed on Desktop, latency | **unverified** on every platform | kit evidence matrix |

### Where the official sources differ from our memory notes (2026-12-03/04)

* **The queue is durable and has more methods.** The notes treat `thread/queue/*` as add/list/delete on loaded threads. Current sources (already in 0.151.0)
  also have `update`, `reorder`, `start` and the `thread/queue/changed` notification. Items for unloaded threads persist and run on resume. Capacity is 100.
  After an interrupt the queue **pauses** until `thread/queue/start` or a resume. Consequence: an A2A pointer can sit behind an interrupted turn, and the
  adapter will not unpause it (that would start the human's queued head).
* **Thread unload.** The notes say the thread stayed loaded for 12 minutes or more after detach (0.163.0 daemon). Current docs say an idle thread with no
  subscriber unloads after 60 s by default. The difference is unexplained (version, or the daemon's own subscription). Treat `unloaded` as a normal state.
* **`codex queue` has an embedded fallback.** It does not always use the daemon. This is the likely mechanism behind Unibro's Windows Desktop result, and it
  contradicts the kit note "a local Desktop thread is probably not wakeable".
* **The Feb 2026 "Desktop uses a stdio child" statement still holds** for local Desktop (README, main), so the control socket does not reach a local Desktop thread.
* **The daemon README has changed.** It no longer documents the control-socket path or a proxy (those are in `cli/src/main.rs`). It documents the 108-byte
  Windows AF_UNIX rule and `daemon_updates` policy.
* `thread/inject_items` exists ("append raw Responses API items ... without starting a user turn"). It is rejected for waking: it does not start a turn.

## 3. Per-platform support matrix

| Platform / mode | Transport | Reaches the Desktop thread? | Adapter default capabilities | Evidence |
|---|---|---|---|---|
| **Windows, local Desktop** | `proxy` reaches only a control-socket server (none was found on Rocinante); `embedded` (opt-in) writes the durable queue that Desktop's stdio server is expected to drain | proxy: **no**, unless a daemon owns the thread. embedded: **claimed yes** for a loaded idle thread (Dec 5) | proxy: per probe (all `no` when the socket is missing). embedded: all `queue_only` | unverified; Unibro runs the kit |
| **macOS, local Desktop** | `socket` (CLI daemon threads); `embedded` (opt-in) for Desktop's private server | socket: only if Desktop's thread lives on the daemon (sources say it does not). embedded: unknown | `queue_only` / `no` | none |
| **Linux, local** (Desktop preview, or CLI TUI) | `socket` | CLI TUI on the daemon: **yes** (verified, 0.163.0). Desktop: unknown | `queue_only` until `verified` | CLI verified; Desktop none |
| **Desktop remote-SSH project** (Linux/macOS host) | `socket` on the **host** (the server Desktop starts with `--listen unix://`) | expected yes: the thread is loaded on the host's control-socket server | `queue_only` until `verified` | unverified. A native Windows host is broken upstream (#22965) |
| Any platform, Desktop closed | socket/proxy: refused; embedded: queued durably | runs only when the thread is next opened | `no` / `queue_only` | unverified |

## 4. Limits

* Nothing here is proven for Desktop. The `yes` capability values must come from the kit's evidence, per platform, transport and version.
* `embedded` starts a private Codex app server on your `CODEX_HOME`. That is the same thing `codex queue` does, but it is still a second process touching
  the session store. It is opt-in (`allowEmbeddedServer`). It cannot see whether the owning Desktop is open, loaded or busy, and its version may differ from Desktop's bundled server.
* A pointer that needs an approval waits for the human. A pointer behind an interrupted turn waits for the next resume or queue start. Neither is unblocked by us.
* `thread/read` with turns can be large. Status polling is the caller's choice; the adapter itself does not poll.
* Same-UID hostile processes are out of scope (owner decision), as for the CLI wake.
* Version gate: `acceptedVersions` must list the build; the default is the only one we verified (`0.163.0`). Anything below 0.148.0 is always refused.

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

1. On Rocinante, does `probe --try-embedded` report `Desktop-private app server`, and does `queue-test --transport embedded --state loaded` reproduce Dec 5
   at >= 19/20 in the original thread?
2. Which binary ran Dec 5: the MSIX-bundled `codex.exe` or the standalone 0.151.0, and was its `CODEX_HOME` the same as Desktop's?
3. busy / unloaded / app-closed rows: does a durable item run when the thread is reopened, and is it visible live or only after a reload?
4. Is there any build where Desktop exposes the control socket locally (a daemon-attached Desktop)? If yes, `proxy` is preferable to `embedded`.
5. Remote-SSH from Windows to a Linux host: does the host's `--listen unix://` server list the Desktop thread in `thread/loaded/list`?
