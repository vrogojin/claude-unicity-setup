# A2A: waking an interactive Codex session (C2)

Status: **implemented and hermetically tested; verified live on one host (Codex 0.163.0, CLI TUI, disposable `CODEX_HOME`)** - see "Risks and what is unverified"
for the results and for what is still unproven (Codex Desktop, cross-host, other versions). The opt-in live gate
(`test/a2a-codex-session-live.mjs`) is not part of CI. Design inputs: the
Stage 0 spike (Codex 0.163.0 pin and 0.173.0), the research reports, and [`a2a-codex-handoff.md`](a2a-codex-handoff.md) item C2.

Nothing changes on the wire, in `classify-inbound.sh`, the registry, the spool, the ledger stages or the reply path. The worker owns ordering,
dedup, retries, receipts and the reply; this adds one more worker adapter (`codex-session`) plus a small MCP server the session answers through.

## How it works

```
peer DM ─▶ daemon ─▶ spool ─▶ worker ──(codex-session adapter)──▶ Codex App Server daemon ──▶ the user's Codex session (TUI)
                                │  thread/queue/add {threadId, clientUserMessageId, pointer}        │ (queue drains when the thread is idle,
                                │                                                                   │  after the human's turn when busy)
                                ◀── a2a_read / a2a_reply (A2A MCP server, authenticated) ───────────┘
                                └─ outbox ─▶ relay-confirmed a2a.reply
```

1. **Attach**: the session must be on the shared Codex App Server daemon (plain `codex` auto-starts it; control socket
   `$CODEX_HOME/app-server-control/app-server-control.sock`). A managed launch (`codex --remote unix://PATH`) works the same with
   `--socket PATH`. A session started with `--no-daemon` cannot be reached (spike S7).
2. **Register** (run inside the session): `bash .claude/hooks/a2a-bridge.sh register --harness codex` (same as
   `a2a-wake.sh enable --harness codex-session`). It reads `CODEX_THREAD_ID` (or `--thread-id`), connects to the daemon, and fails closed unless
   the daemon is on the pinned version and the thread is **loaded, non-ephemeral and not in error** (the loaded list also holds an ephemeral title thread, so
   a thread is never auto-picked). It writes the registry entry (`harness: codex`, `threadId`, `socket`, no key material) and
   `a2a-wake.json` (`harness: codex-session`), starts the bridge (which supervises the project's daemon and worker as for Claude), and prints the MCP
   server block to add to the session's Codex config. **It never edits the Codex config.** Roll back with `a2a-bridge.sh unregister`.
   Options (also accepted by `a2a-wake.sh enable --harness codex-session`): `--peers hex,hex` restricts which authorized peers may wake the session (it
   replaces the `peers` list in `a2a-wake.json`; omitted = the configured list is kept, and an empty list means every authorized peer). The value is validated
   as a whole: an empty value or ANY element that is not a 64-hex public key refuses the call (the offending element is named and nothing is changed). The
   running worker re-reads the list on every recheck, so narrowing or widening it applies to already-queued work without a restart. `--no-services`
   (`--no-start` on the bridge) only skips STARTING the bridge from this command: a bridge that is already running still reconciles the new registration
   and starts its daemon and worker within about 5 seconds.
3. **Wake**: for each authorized message the adapter stores the prompt (0600, read by the MCP server), creates a create-once delivery record, and
   sends `thread/queue/add` with exactly `threadId`, `clientUserMessageId` (derived from the message id and delivery cycle) and one text input: a
   **pointer** (8 hex of the sender's public key, message id, per-delivery nonce, fixed instructions). No peer text, name or intro ever enters it.
4. **Started is observed, not assumed**: queue acceptance is not start. `started` needs our `clientUserMessageId` in a user message of a turn
   (`thread/read`) or an authenticated `a2a_read`. If nothing starts within `deliveryTimeoutSec` (default 900) the adapter retracts its own queued item
   (`thread/queue/delete`) and reports a retryable failure (no surprise turn later).
5. **Answer**: the session calls `a2a_read` then `a2a_reply` (one answer, create-once file), the worker turns it into the normal reply.

### Hard rules (each has a test in `test/a2a-codex-session.test.mjs`)

* The client can only send `initialize`, `thread/loaded/list`, `thread/read`, `thread/queue/add|list|delete`. `turn/start`, `turn/steer`,
  `turn/interrupt`, `thread/start|resume|fork` and any override field (model, effort, cwd, approval policy, sandbox) are unsendable. Overrides persist in the
  user's session (spike S4); `turn/start` on a busy thread merges into the human's turn (S3).
* **Approvals are never answered.** Server requests are counted and ignored; the user's TUI owns them. A pointer turn that needs approval stays pending
  until the user answers (or the pointer window ends and it is retracted).
* **Version gate**: the experimental `thread/queue/*` API is used only when the daemon reports exactly the pinned version (`0.163.0`, `codexSession.pinnedVersion`
  to re-pin after re-verification; `register` and `status` honour the same pin). Different versions: `ready()` is not ok, messages stay durable and queued.
  `codexSession.strictVersion: false` relaxes only a *known* mismatch; an unknown version or a malformed pin never passes.
* **One outstanding A2A item per bound session** (`busy` for the next message until the first is answered or closed); later messages keep their order.
* **Daemon down / session not loaded**: nothing is lost; the worker defers. There is no headless fallback; a headless worker answers only if the owner
  configures `harness: codex` for that identity.
* **No duplicate pointer**: a delivery in an unknown state (crash around `queue/add`) is looked up in the thread queue first, then in the turns (that order
  sees an item that moves from the queue into a turn between the two reads). A failed lookup is never read as "absent" (nothing is sent; retry later).
  A pointer found nowhere is re-sent with the **same** nonce and `clientUserMessageId` (rotating the nonce would break the original pointer's reads if it
  did land). A previously *accepted* item that left the queue without visible start evidence is never re-sent before its delivery window ends.
* **Restart**: only an observed start is resumed as "awaiting the answer". A queued pointer is re-dispatched: the adapter finds it in the queue (no second
  `queue/add`), keeps start detection, and retracts it if it never starts. The delivery window runs from queue acceptance, not from the restart.
* **Ownership**: the worker passes an ownership check; a stopped or fenced-out worker never adds or deletes a queue item (it leaves a queued one for the
  next owner). A retraction and an authenticated read take the same lock: if the session read at the deadline, the read wins.
* **One identity per Codex thread**: `register` refuses a thread that another agent already registered.
* **Transport**: the socket must be a unix socket owned by the current user. The WebSocket client fails the connection on masked server frames, RSV bits,
  unknown opcodes, fragmented or >125-byte control frames, more than 4096 fragments, or a message above 16 MiB. Started detection polls the cheap
  `thread/queue/list` and reads the thread history (which can be large) only once the item has left the queue, with backoff.
* **Unproven queue add**: a `queue/add` whose outcome is unknown (response lost, crash, or ownership lost right after the write-ahead) is never re-sent and ends `ambiguous`. After checking the Codex session (the pointer did not run), the operator clears the flag with `a2a-bridge.sh codex-clear-add --msg <id> --operator` and re-arms the message with `a2a-worker.mjs requeue <id>`. A lease held by another host (or under a changed hostname, e.g. macOS or containers) is refused; once you verified that no worker anywhere still works on the message, add `--force-foreign-claim` (needs `--operator`, prints a warning).
* **Unregister** retracts this agent's still-queued pointers (best effort). A stray pointer is harmless: its read is refused.

## Caller identity (the A2A MCP server)

`CODEX_THREAD_ID` is forgeable by any command the model runs, so it is not trusted. Codex writes `_meta["x-codex-turn-metadata"].{thread_id,turn_id}` into
every MCP `tools/call` (one MCP process per thread). `lib/a2a-mcp.mjs --project DIR` accepts a call only when the `thread_id` is the registered thread,
the **per-message nonce** matches the stored hash of the current delivery cycle, and a reply comes from the **turn that read** the message. Every refusal
returns the same "no such message" text (no oracle). Tools: `a2a_read`, `a2a_reply`, `a2a_ack` (file sharing tools can come later).

Session config (printed by `register`):

```toml
[mcp_servers.a2a]
command = "node"
args = ["<clone>/lib/a2a-mcp.mjs", "--project", "<project>"]
default_tools_approval_mode = "approve"   # lets the a2a tools run without a prompt (spike S6); limit it to this server only
```

Isolation scope (owner decision): **sibling agents and prompt-injected peers**, not hostile same-UID processes. A process that can read the spool files and
open the daemon socket as the same user is outside this model (the daemon socket is full control for unsandboxed same-UID processes; a sandboxed Codex
command cannot reach it, spike S6).

## Operate

`node lib/a2a-doctor.mjs --project .` shows `codex-session` registration, the adapter's readiness (daemon reachable, version, thread loaded) and
`codex_pointer_queued_not_started` when a pointer sits in the queue for more than two minutes (long human turn, pending approval, or not attached).
`a2a-bridge.sh status` lists the Codex session as `codex:<thread8>`. Tests: `node test/a2a-codex-session.test.mjs`. Live gate (not CI, needs a disposable
`CODEX_HOME`): `node test/a2a-codex-session-live.mjs --i-understand-this-runs-real-codex-turns --codex-home DIR`.

## Risks and what is unverified

| Risk | Handling / status |
|---|---|
| `thread/queue/*` is experimental | exact version gate; shapes taken from the 0.163.0 schema and spike logs |
| A thread with no TUI attached still drains the queue and attachment cannot be detected | **Verified live (0.163.0)**: with no terminal attached the queue drains and the model answers headlessly (1 min and 12 min after detach); the exchange is recorded in the thread and visible on a later `codex resume <thread> --remote unix://...`. The thread stayed loaded for at least 12 min (only stopping the daemon unloads it; that case is deferred). This conflicts with the owner's earlier default "act only on an attached thread", which cannot be enforced; **to revisit with the owner** |
| An approval-needing turn blocks | never answered here; doctor flags it; the pointer is retracted if it never starts |
| Daemon socket is full control for same-UID unsandboxed processes | out of scope by decision; socket lives in the user's Codex home |
| 0.173 self-updating daemon can drift from the pin (its update loop survived `daemon stop`; kill by PID) | version gate fails closed |
| **Verified live on 0.163.0** (one host, disposable `CODEX_HOME`): the server does **not** dedupe `clientUserMessageId` (two adds with the same id were both accepted), so the adapter's local create-once record and look-before-send are required, not optional; `thread/read` with `includeTurns` exposes `clientId` on user items (the adapter's start evidence, ~3.2 s after send); real MCP calls carry `_meta["x-codex-turn-metadata"].{thread_id,turn_id}` on every call; human-first ordering: a human message typed while an item is queued steers the running turn and the A2A item stays queued and runs as its own turn afterwards (never merged into a human turn); daemon down is retried, nothing lost | gate results: 20/20 correlated replies, 3/3 burst, one reply per message; wake-to-turn-start about 3-4 s |
| **Control socket is a symlink** (0.163.0 publishes `$CODEX_HOME/app-server-control/app-server-control.sock` and `--listen unix://PATH` as links into `/tmp/codex-daemon-<uid>/`) | `checkSocket()` accepts a symlink only if every link in the chain and the resolved socket are owned by this user, the target directory is user-owned and not group/world writable, and higher ancestors are root/user-owned and not writable (unless sticky); it connects to the resolved path and re-verifies after connecting. Dangling links, non-sockets, other owners and long chains are refused |
| **Not verified**: Codex Desktop; cross-host operation; daemon start failure; versions other than 0.163.0 | live gate only ran on one host with the CLI TUI |
| Codex 0.163.0's `thread/read` without `includeTurns` status field names | used `status.type`, as recorded in the spike logs |
| A very long thread's history can exceed the 16 MiB message cap | start detection then relies on the authenticated `a2a_read` (checked first on every poll); the history read just fails and is retried with backoff |

## Prior art: reused and rejected

Reused: the Codex App Server protocol and generated schema (JSON-RPC, `thread/loaded/list`, `thread/queue/*`), MCP (stdio) for the session-side tools,
Warren's idea of attaching to the daemon control socket (but queue, not `turn/start`), Agent Relay's loaded-list ownership check, and this repository's
`session` adapter, answer files and bridge supervision. The WebSocket client is a ~100-line RFC 6455 implementation on `node:net` (no new dependency; Node's
global WebSocket cannot dial a unix socket).
Rejected: agent-bridge (a second App Server writer on the same thread, invisible to the open TUI), tmux/PTY keystroke injection, ACP/Codex SDK for waking,
`turn/start`/`turn/steer` injection, attestation/agent-identity for caller identity, Codex Desktop private IPC (undocumented, build-specific).

## Registry, adapter contract and stamped answers (rebased onto the #93/#99 main)

* `codex-session` is an entry of the single harness registry (`lib/a2a-harnesses.mjs`: config key `codexSession`, interactive, not enable-able by `a2a-wake.sh enable`, which hands it to `a2a-bridge.sh register --harness codex`). The worker builds the adapter-contract view (`legacyShim`) for it; capabilities are the interactive set (`wake_loaded: yes`, `wake_busy: queue_only`, `wake_unloaded: no`, `wake_app_closed: no`). It is an `async` pointer adapter: `runTurn` returns `pending` once the pointer is queued and started, which the shim reports as an accepted turn without a result; the answer arrives through `awaitAnswer`.
* The adapter honours the worker's `guard()`: it is checked before anything is written to the daemon (refusal = `held`, nothing sent), immediately before `thread/queue/add`, and while waiting (refusal = `held` + `ambiguous`: the pointer is queued and is left for the next owner to find, never blindly re-sent).
* **Answers are stamped like `a2a-session.mjs reply`** (docs/a2a-identity-model.md): `a2a_reply`/`a2a_ack` write ONE create-once file carrying `owner` (the Codex thread id = the binding's `native_ref`), `epoch` (the binding epoch, when a profile binding exists) and `cycle: {inc, gen}` (the delivery cycle; every new cycle bumps `gen`). Every reader uses bridge-lib `answerRead` with the delivery record, so an unstamped answer under a binding, an answer of a previous cycle or of a previous owner is `stale` and is never relayed. Under a binding the caller must be the ACTIVE owner (else the oracle-free "no such message", code 2); the binding is re-read immediately before publishing. Result codes of the MCP tools: 2 unknown/not yours, 3 closed or window ended, 4 already answered, 5 busy (a previous cycle's answer still occupies the slot: retry), 6 UNCERTAIN (published, but the post-check finds it no longer valid for the current cycle/owner: do not resend); `1` (cannot write inside the project) surfaces as an internal error.
* Known gaps: a new delivery cycle removes the previous cycle's answer/tombstone itself (the Codex adapter has no DebrisSweeper); the `a2a_*` tools take no lock of the bridge store and read the Codex delivery record (`codex-deliveries/`), not a bridge delivery record, so the cycle stamp is `{inc, gen}` of that record with no `tok`/`owner` evidence.
