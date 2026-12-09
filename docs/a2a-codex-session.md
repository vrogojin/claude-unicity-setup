# A2A: waking an interactive Codex session (`codex-session`)

Status: opt-in, hermetically tested. Pinned to the Codex App Server **0.163.0** (the only build whose experimental `thread/queue/*` API was verified;
see "Facts about the App Server"). Not part of this feature: Codex Desktop, cross-host operation, other Codex versions, live reload of the wake
allowlist, operator commands that clear an unknown queue-add outcome, and automatic retention of Codex delivery records.

Nothing changes on the wire, in `classify-inbound.sh`, the registry, the spool, the inbox stages, the outbox or the reply path. The worker owns ordering,
dedup, retries, receipts and the reply; this adds one worker adapter (`codex-session`), a small MCP server the session answers through, and the
supervisor/registration pieces the bridge needs.

## Scope

**Delivered:** wake a Codex thread that was explicitly registered and is LOADED in the user's shared Codex App Server. A loaded thread drains its
queue whether or not a terminal is attached (verified live on 0.163.0: the model answered 1 and 12 minutes after the TUI detached); the owner's earlier
preference "act only on an attached thread" cannot be enforced by the App Server and is recorded as a preference, not a guarantee.

**Explicitly excluded:** live reload of the peer allowlist (a change to an ACTIVE registration's allowlist is refused before anything is written;
`unregister` followed by `register --peers ...` is the verified stop/restart path), clearing an unknown add outcome, cross-host recovery, Desktop,
new automatic retention (Codex delivery records are never pruned; storage grows by one small JSON file per woken message until a retention change
lands), and any change to the generic inbox claim format.

## How it works

```
peer DM -> daemon -> spool -> worker --(codex-session adapter)--> Codex App Server --> the registered, loaded Codex thread
                                |  thread/queue/add {threadId, clientUserMessageId, input:[pointer]}  | (drains when the thread is idle)
                                <-- a2a_read / a2a_reply (A2A MCP server, authenticated by Codex's own turn metadata) --'
                                '-- outbox -> relay-confirmed a2a.reply
```

1. **Register** (inside the Codex session): `bash .claude/hooks/a2a-bridge.sh register --harness codex [--thread-id ID] [--socket PATH] [--peers hex,hex] [--no-start] [--replace]`
   (same as `a2a-wake.sh enable --harness codex-session [--peers ...] [--no-services]`). It reads `CODEX_THREAD_ID` (or `--thread-id`), requires an active
   identity binding to name that thread (when the project is a profile), probes the App Server (pinned version, thread loaded, not ephemeral, not in
   error), refuses a thread another identity already registered, writes the bridge registry entry (`harness: codex`, `threadId`, optional `socket`;
   no key material) and `a2a-wake.json` (`harness: codex-session`), and starts the bridge. It prints the MCP server block for the Codex config; it
   never edits the Codex config. `unregister` rolls back (see "Unregister").
2. **Wake**: for each authorized message the adapter stores the prompt (create-once, 0600, served only to an authenticated `a2a_read`), creates the
   delivery record, writes the durable add intent, and sends `thread/queue/add` with exactly `threadId`, `clientUserMessageId` (derived from the
   message id and the delivery cycle) and one text input: a POINTER (8 hex of the sender's public key, 20 hex of the message id, the per-cycle nonce,
   fixed instructions). No peer text, name or intro ever enters it.
3. **Start is observed, not assumed**: queue acceptance is not start. Start evidence is our `clientUserMessageId` in a user message of a turn
   (`thread/read` with turns) or an authenticated `a2a_read`.
4. **Answer**: the session calls `a2a_read`, then `a2a_reply` (or `a2a_ack` for a peer reply); the answer is ONE create-once, cycle-stamped file that
   the worker turns into the normal reply.

## Facts about the App Server (0.163.0, from the spike and the live gate)

* The server does NOT dedupe `clientUserMessageId`: two adds with the same id are both accepted and both run. Duplicate prevention is entirely ours.
* `thread/read` with `includeTurns` exposes `clientId` on user items (start evidence, about 3 s after the add); history can lag the dequeue.
* Every MCP `tools/call` carries `_meta["x-codex-turn-metadata"].{thread_id,turn_id}` written by Codex itself (the model cannot set it).
* A human message typed while our item is queued steers the running turn; our item stays queued and runs as its own turn afterwards.
* The control socket (`$CODEX_HOME/app-server-control/app-server-control.sock`) is a symlink into `/tmp/codex-daemon-<uid>/`; `checkSocket` accepts
  it only if every link and the target are owned by this user and the target directory is not group/world writable.
* Server-to-client requests (approvals, elicitations) are never answered by the waker: the user's TUI owns them.

## Delivery state / evidence transition table

The delivery record is a bridge delivery record (`BridgeStore`, key `<msgId>.<pubkey16>`, `harness: "codex"`): the same fence (`inc`, `gen`,
`owner`), the same create-once and durable-replace primitives, the same answer-window files. Codex-specific fields: `state` (below), `threadId`,
`sessionId` (= `threadId`: the owner evidence every answer reader already checks), `nonce`/`nonceHash`, `cuid`, `submissionId`, `readTurnId`,
`addIntentAt`, `queuedAt`, `addUnknownAt`. The bridge's courier loop, monitor and prune never act on `harness: "codex"` records (their states are
not `pending`/`sending`/`delivered`/`failed`).

Every transition is ONE compare-and-set under `d-<key>` (`codexTransition` in `lib/a2a-codex-delivery.mjs`): it is applied only if the record is
still the cycle (`inc`, `gen`, `owner`) the operation started from, and the pure table `codexStep` permits it from the CURRENT state. Dispatch,
recovery, timeout/retraction, the MCP read and `unregister` all go through it.

| State / evidence | Meaning | Permitted next transitions (event -> state) | Automatic dispatch outcome |
|---|---|---|---|
| `prepared` | no add could have been sent in this cycle (fresh, or the last add was proven not sent / rejected) | `add_intent` -> `adding` (guard re-checked inside the lock); `auth_read` -> `started` (evidence wins) | send the pointer |
| `adding` = **durable add intent, outcome unknown** | the add may have reached the server | `add_accepted` -> `queued`; `add_not_sent` / `add_rejected` -> `prepared` (only on a transport outcome that proves nothing was queued); `add_unknown` -> `adding` (stamped); `seen_queued` -> `queued`; `seen_started` / `auth_read` -> `started` | look (queue, then history, then the record) until the delivery window ends; nothing found -> `timeout` (ambiguous). NEVER re-sent |
| `queued` = **queue acceptance positively known** | the server returned the queued submission | `seen_started` / `auth_read` -> `started`; `delete_confirmed` -> `retracted` (only from `queued`); `delete_unproven` -> `queued` (stamped) | wait for start; at the window end a fenced `thread/queue/delete` |
| `retracted` = **deletion positively confirmed, no authenticated read won** | `deleted: true` was returned while the record was still `queued` | none (terminal for the cycle; reads are refused) | `failed` with `startedAt: null`: the worker may retry, which starts a NEW cycle (new nonce, new `clientUserMessageId`) |
| `started` = **start positively observed** | history showed our item in a turn, or the session read it | `auth_read` -> `started` (records the first reading turn) | `pending`: await the answer; a missing answer at the window end closes the window (tombstone) and is `timeout` (ambiguous), never a retry |
| **answer visible** (answer file valid for the cycle) | the session published an answer | none (the record is not touched by publication) | `pending` / `completed`; the publisher can only ever get OK or UNCERTAIN |
| **old cycle / owner / claim** | the record's `inc`/`gen`/`owner` changed, the binding moved, or the worker's inbox claim is gone | every transition of the stale operation is refused (compare-and-set fails; the guard refuses) | `held` (nothing sent) or `held` + ambiguous (something may be queued: reconcile first); an old waiter gets `E_FENCE` |
| **dependency unreadable** | the delivery record exists but cannot be read/parsed, the history/queue cannot be read, or a lock/persistence step fails | none | treated as "may have happened": hold/ambiguous, never "absent", never "not started" |

Winning transition, read vs retraction: `auth_read` is permitted from every state except `retracted`; `delete_confirmed` only from `queued`. Both are
compare-and-set under `d-<key>`, so whichever commits first wins: a read recorded first makes the deletion result irrelevant (`started`, the worker
awaits the answer); a deletion recorded first refuses every later read of that cycle.

New cycle (the only way a second pointer for the same message can be sent): `BridgeStore.ensureDelivery` with the Codex policy restarts the cycle
under `d-<key>` then the answer lock only when the window is open and (a) the cycle is `retracted`, (b) the window was closed (tombstone; only an
operator requeue re-dispatches such a message), or (c) the owner evidence moved (the binding names another Codex thread, or the registration moved to
another thread): the old pointer is void because every read it could make is refused by the thread/binding/nonce checks. `prepared`, `adding`,
`queued` and `started` never restart.

Crash-safe ordering of cycle advancement: (1) the restarted record (new `gen`, nonce, `clientUserMessageId`, state `prepared`) is durably written,
(2) only then is the old window state (tombstone/marker) removed. Every tombstone, marker and answer carries the cycle stamp it was written for, so a
crash between (1) and (2) leaves only state that every reader ignores as stale and that the next both-lock writer (`ensureDelivery`, the waiter's
`healWindow`, `closeWindow`) removes. A late publisher of the old cycle links a stale-stamped answer: readers ignore it and the current waiter's heal
moves it to the quarantine, so it can never block the successor's create-once answer.

## Lock order

1. `d-<key>` (bridge state locks) THEN the answer lock (`answer-<hash>` in the project's inbox locks) — the one order of every writer of a delivery
   record together with answer-window state (`ensureDelivery`, `closeWindow`, `healWindow`, prune). A Codex transition takes `d-<key>` alone.
2. The worker's inbox record lock (`Inbox.update`/`stage`/`rewind`) is never held together with either lock above: the adapter is called with no
   inbox lock held, and the MCP server does not write the inbox.
3. Nothing is awaited while a lock is held (every lock is the synchronous `Inbox.withLock`); every network call happens outside all locks.
4. The answer publisher (`a2a_reply`) takes NO lock: its create-once link is the mutual exclusion with the worker's tombstone (whoever links first wins).

## Answer publication

`a2a_reply` uses the shared publisher `publishSessionAnswer` (the same code the Claude reply CLI runs), with the Codex checks added on the SAME
delivery snapshot it stamps the answer from: the caller is the registered thread (= the active binding's `native_ref`), the nonce matches the
cycle's `nonceHash`, the caller's turn is the turn that first read the message, and the cycle is not `retracted`. Rules:

* Before the link: any refusal says "nothing was recorded" with an actionable next step (retry for `busy`; tell the operator otherwise).
* After the link (answer visible): the result is `published` only on affirmative evidence (valid for the current cycle and owner, inbox open), else
  `UNCERTAIN` — "do NOT resend for this pointer". An exception thrown after the link is mapped to `UNCERTAIN` by checking whether our exact answer is
  now visible. There is no bookkeeping write after the link. Publication never deletes or renames anything, so it can never remove a successor's answer.

## Progress (every owned nonterminal operation ends somewhere)

* `runTurn` returns `pending` (the worker starts a waiter), `failed`/`busy` with nothing in flight (the worker schedules a retry), `held` (rolled
  back, retry scheduled), `held` + ambiguous (the worker reconciles first), or `timeout` (explicit `ambiguous`).
* A persistence failure of the add intent is a definite "nothing sent" (`busy`). A failure of a later transition write leaves the record in the
  more-uncertain state (`adding`/`queued`), which the next attempt resolves by looking, never by sending.
* The answer waiter closes the window with short lock slices and async pauses (shared `SessionAdapter.awaitAnswer`); a waiter whose cycle moved gets
  `E_FENCE` and the worker reconciles the current cycle (`resumeCurrentCycle`), ending in a waiter, a retry or an explicit `ambiguous`.
* `close()` cancels every wait; a stopped worker writes nothing and recovery reconciles.

## Supervisor retirement (bridge)

One mechanism (`Bridge.retire`) for every caller: registration replaced by another native session (A -> B, and back to A), unregister, revoke/release
(binding not active), rebind (binding names another native session). Retiring moves the pair of children out of the live table into a retiring set
and SIGTERMs them (SIGKILL after 10 s). A replacement for the same identity starts only after BOTH old children exited. Exit callbacks close over
their own child object, so a late exit can never mark, restart or count the replacement. The native owner of a registration is read through ONE
helper, `nativeOf(entry)` (`threadId` for Codex, `sessionId` for Claude), used by the bridge, the identity store's stale-registration cleanup and
the answer publisher's registration check.

## Peer allowlist input (one parser)

`parsePeersArg` in `lib/a2a-worker.mjs` (CLI: `a2a-worker.mjs check-peers --peers VALUE`) is the only parser; `a2a-wake.sh enable` (every harness)
and `a2a-bridge.mjs register --harness codex` both use it. Interpretation: option omitted = keep the configured list; an empty value, an empty element
(leading/trailing/double comma), whitespace, or any element that is not a 64-hex key refuses the WHOLE call, names the first bad element, and writes
nothing; valid keys are lowercased and de-duplicated. A registration that is already active refuses a different allowlist (nothing written); apply it
with `unregister` then `register --peers ...` (the worker restarts and reads the new list).

## Transport outcomes

`CodexRpc.call()` reports `not_sent` (the request never left this process: closed connection, synchronous send failure), `rejected` (the server
answered with an error), `accepted` (the server answered with a result) or `unknown` (sent, no answer: timeout, connection lost after the write). The
adapter decides only from these outcomes, never from error-message spelling. Only `initialize`, `thread/loaded/list`, `thread/read`,
`thread/queue/add`, `thread/queue/list` and `thread/queue/delete` can be sent (`ALLOWED_METHODS`); `turn/*`, `thread/start|resume|fork` and every
override field are unsendable. `thread/queue/delete` counts as confirmed only on a positive `deleted: true`.

## Caller identity (the A2A MCP server)

`CODEX_THREAD_ID` is forgeable by any command the model runs, so it is not trusted. `lib/a2a-mcp.mjs --project DIR` accepts a call only when
`_meta["x-codex-turn-metadata"].thread_id` is the registered thread and (under a profile) the active binding's `native_ref`, the nonce matches the
current cycle, and a reply comes from the turn that read the message. Refusals that could reveal which ids exist all say "no such message".

```toml
[mcp_servers.a2a]
command = "node"
args = ["<clone>/lib/a2a-mcp.mjs", "--project", "<project>"]
default_tools_approval_mode = "approve"   # lets the a2a tools run without a prompt; limit it to this server only
```

Isolation scope (owner decision): sibling agents and prompt-injected peers, not hostile same-UID processes (the App Server socket is full control for
any unsandboxed same-UID process; see the threat model in `docs/a2a-identity-model.md`).

## Unregister

`a2a-bridge.sh unregister` removes the registration, disables the wake config, waits for the worker to exit, then retracts this identity's still
`queued` pointers through the same fenced transition (`retracted` only on `deleted: true`; anything else is left as it is and reported), then rolls
queued messages back to manual processing. Records in `adding` are reported, never cleared.

## Supported residual races and operator limitations

* **Final-check-to-syscall race (documented, not fixed):** the guard (binding, lease, claim) is checked after every blocking step and immediately
  before `thread/queue/add`/`thread/queue/delete`, but the App Server has no server-side fencing; a revoke that lands between the last check and the
  write syscall is not seen. This is the same residual as the other harnesses (`docs/a2a-identity-model.md`, round 5).
* **Unknown add outcome is permanent for that message:** a record left in `adding` with no evidence stays there (inspectable: `a2a-doctor` reports
  `codex_delivery_unknown`, `a2a-bridge.sh status` lists it). The message is `ambiguous`; an operator requeue looks again but never re-sends. To answer
  the peer anyway, handle the message manually (`a2a-wake.sh disable` / the legacy work item). There is deliberately no command that clears the intent.
* **Lost confirmation of a deletion:** if `deleted: true` was returned but recording `retracted` failed, the record stays `queued`; the next attempt
  cannot find the item and ends `ambiguous` (never a second pointer).
* **Rebind while a pointer is queued:** the old thread may still run the old pointer; every read it makes is refused (thread, binding and nonce
  checks), so the model never sees the text twice.
* **History lag:** an item that left the queue but is not yet in the history is treated as possibly started (never as absent).
* **Storage:** Codex delivery records are kept (no automatic retention).
* **Unverified:** Codex Desktop, cross-host, versions other than 0.163.0, a very long thread whose history read exceeds the 16 MiB frame cap (start
  detection then relies on the authenticated read).

## Reused primitives (and the one justified copy)

Reused unchanged: `BridgeStore.casDelivery` (every transition), `createOnceFile`, `_replaceDurable`/`stageFile` (durable, safe-directory writes),
`closeWindow`/`healWindow` (window close and heal, via the inherited `SessionAdapter.awaitAnswer`), `answerRead`/`answerValidity`/`cycleStamp`,
`publishSessionAnswer`, `DebrisSweeper` (inherited `sweepDebris`), `Inbox.withLock`, `bindingOf`/`activeOwner`, `canonicalDirRefusal`.
Generalised: `ensureDelivery` (an optional per-harness policy: initial fields, restart rule, restart fields), `answerPublishable` (registration
compared through `nativeOf`, plus an optional same-snapshot check), the bridge supervisor (one retirement mechanism).
New: the transport (`lib/a2a-ws.mjs`, `lib/a2a-codex-rpc.mjs`, carried over from the earlier Codex branch), the pure transition table and its fenced
executor (`lib/a2a-codex-delivery.mjs`), the MCP server (`lib/a2a-mcp.mjs`), the adapter (`lib/a2a-adapters/codex-session.mjs`, a subclass of
`SessionAdapter`). No existing primitive is copied.

## Operate

`node lib/a2a-doctor.mjs --project .` shows the adapter's readiness (App Server reachable, version, thread loaded, unsafe state directory) and
`codex_delivery_unknown` / `codex_pointer_queued_not_started`. `a2a-bridge.sh status` lists the session as `codex:<thread8>`.
Tests: `node test/a2a-codex-session.test.mjs` (adapter, transport, MCP, bridge), `node test/a2a-codex-model.test.mjs` (bounded model exploration +
seeded random traces of the delivery state machine).

## Invariants and their tests

See the table at the end of `test/a2a-codex-session.test.mjs` (the invariant numbers 1-12 of the acceptance brief map to named test cases there and in
`test/a2a-codex-model.test.mjs`).
