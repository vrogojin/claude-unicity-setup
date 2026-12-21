# A2A: waking an interactive Codex session (`codex-session` harness)

Opt-in. An explicitly registered, **loaded** thread on the **pinned** shared Codex App Server (0.163.0) is woken by putting a short pointer into the
thread's server-side queue. The thread may execute the pointer **without an attached terminal** (attachment cannot be detected through the API; see
"Capability limits"). Nothing changes on the wire, in `classify-inbound.sh`, the registry, the inbox stages or the outbox: the worker still owns
ordering, dedup, retries, receipts and the reply. This adds one worker adapter plus a small MCP server the session answers through.

```
peer DM -> daemon -> spool -> worker --(codex-session adapter)--> Codex App Server --> the registered thread
                               |  thread/queue/add {threadId, clientUserMessageId, pointer}      |
                               <-- a2a_read / a2a_reply / a2a_ack (lib/a2a-mcp.mjs, authenticated)
                               '- outbox -> relay-confirmed a2a.reply
```

## Modules

| File | Responsibility |
|---|---|
| `lib/a2a-ws.mjs` | RFC 6455 client over a unix socket (no dependency) |
| `lib/a2a-codex-rpc.mjs` | transport: socket trust check, method allow-list, version pin, explicit call outcomes, read-only probes |
| `lib/a2a-codex-delivery.mjs` | THE delivery-transition interface (`codexStep`, `applyCodexEvent`), the harness policy for `BridgeStore.ensureDelivery`, the one retraction procedure (`retractQueued`) |
| `lib/a2a-adapters/codex-session.mjs` | the worker adapter (extends `SessionAdapter`: answer window, heal, debris sweep and waits are inherited, not copied) |
| `lib/a2a-mcp.mjs` | stdio MCP server: caller authentication, `a2a_read`, `a2a_reply`, `a2a_ack` |
| `lib/a2a-codex-register.mjs` | bridge CLI side: register (validate everything, then write), liveness for `status`, retraction on unregister |
| `lib/a2a-peers.mjs` | the one `--peers` parser |

## Reuse of the session-delivery primitives

A Codex delivery is an ordinary **bridge delivery record** (`BridgeStore`, `<bridge>/deliveries/<msg>.<pk16>.json`) carrying `harness: "codex"`. No
new state directory, record format, lock or file primitive exists for this harness:

| Need | Primitive used | Change made to it |
|---|---|---|
| prompt + record creation, cycle restart, tombstone removal with a crash-safe order | `BridgeStore.ensureDelivery` | optional `harness` policy (`name`, `init(rec)` on create/restart, `wantsRestart(rec)`); a record marked `unresolved` is never restarted; a record of another harness is restarted clean for the caller |
| record transitions | `BridgeStore.casDelivery` (`d-<key>` lock, staged durable replace) | none |
| cycle / attempt fence | `fenceOf`, `sameGen`, `sameCycle`, `sameAttempt`, `newTok`, `restartCycle` | none |
| answer publication | `publishSessionAnswer` + `answerPublishable` (lock-free create-once, cycle stamped, post-checked) | registration compared through `nativeOf(entry)`; the post-publication check can no longer throw; optional `accept(d)` judged on the publisher's one snapshot |
| window close / heal, answer validity | `closeWindow`, `healWindow`, `answerRead`, `answerValidity` | none (inherited through `SessionAdapter`) |
| debris | `DebrisSweeper` | none (inherited) |
| safe directories, durability | `stageFile`/`openSafeDir`, `fsyncDir` | none |
| native owner of a registration | `nativeOf(entry)` (new, `lib/a2a-bridge-lib.mjs`) | the one helper for the bridge, identity cleanup, the publisher and the MCP server |

Not reused, and why: the bridge's **courier loop** (`Bridge.kick/deliver/monitor`) is the Claude transport; it skips every record with a `harness`
(and Codex records never use the `pending`/`sending` states it selects). `BridgeStore.prune` only removes `delivered`/`failed` records, and no Codex
state has either name: **no Codex delivery record, prompt or answer is removed automatically** (no new retention; storage grows by one record, one
prompt and at most one answer file per message until a retention policy exists; `a2a-bridge.sh prune-gone` still removes records of deleted projects).

## Hard rules

1. **Allowed methods only**: `initialize`, `thread/loaded/list`, `thread/read`, `thread/queue/add|list|delete`. `turn/*`, `thread/start|resume|fork`
   and every override field are unsendable (allow-list in the client, refused config keys). Server requests (approvals) are counted and never answered.
2. **Pointer only**: the injected text holds 8 hex of the sender's public key, 20 hex of the message id, a per-cycle nonce and fixed instructions.
3. **Version pin**: the queue API is used only when the daemon reports exactly `codexSession.pinnedVersion` (default `0.163.0`). `strictVersion: false`
   relaxes only a *known* mismatch.
4. **Owner gates**: registration, plaintext reads and reply publication need the registered thread to be the native owner of an **active** binding
   (legacy project without `binding.json`: the registered thread). A reply also needs the **turn that read** the message (`_meta["x-codex-turn-metadata"]`,
   written by Codex, not by the model) and the cycle's nonce. Every refusal is the same "no such message".
5. **One outstanding A2A item per registered thread.**

## Delivery state / evidence transition table

`state` of the delivery record. Every STATE transition is one `applyCodexEvent` call = one compare-and-set under `d-<key>` on a fresh read, fenced by
the context that observed the record (below). The other writers of such a record are `BridgeStore.ensureDelivery` (creation and cycle restart, through
`codexPolicy`, also when another harness takes the record over: "Harness switch") and the store's bookkeeping fields; none of them moves a state of
this table. No state is named `delivered` or `failed`, so the bridge's terminal-record pruning never selects a Codex record.

| State (evidence) | Meaning | Events accepted -> next state | Allowed action |
|---|---|---|---|
| `prepared` (no add possible) | record + prompt durable; nothing was ever handed to the socket for this cycle | `claim` -> `prepared` · `intent` -> `intent` | persist intent, then submit |
| `intent` (durable add intent; outcome unknown) | a `queue/add` may have been sent | `not_sent`, `rejected` -> `prepared` · `accepted`, `seen_queued` -> `accepted` · `started`, `read` -> `started` · `duplicate`, `unknown`, `claim` -> `intent` | observe queue / history / authenticated read; **never submit** |
| `accepted` (queue acceptance known) | the item is (or was) in the queue: positive response, or seen in `queue/list` | `started`, `read` -> `started` · `retracted` -> `retracted` · `seen_queued`, `duplicate`, `unknown`, `claim` -> `accepted` | wait for start, or ONE fenced deletion |
| `retracted` (deletion confirmed) | the daemon answered `deleted: true` for the one item of this cycle that was ever seen, and no read had committed | (none; `ensureDelivery` restarts the cycle) | a new cycle may be created automatically |
| `started` (start observed) | our `clientUserMessageId` in a turn, an authenticated read, or a valid answer | `read` -> `started` | await the answer; a timeout does not prove non-execution |
| answer visible | a create-once answer file exists for this cycle | (file, not a record state) | caller told OK or UNCERTAIN, never "resend" |
| old cycle / owner / claim | the context's fence no longer matches | every event refused (`fenced`) | leave recovery to the current owner |
| dependency unreadable | this message's record, another record of this identity, the registry (at registration), the wake configuration, the queue or the history cannot be read | no event | hold or report uncertainty; never "absent", never permission (limits: "Unreadable state" below) |

`intent` and `accepted` carry `unresolved: true` on the record and `started` carries `ran: true` (what `ensureDelivery` reads before a restart); `read` is refused while the record carries the `unknown` annotation (next section).

Evidence rules:

* `intent` is written and **its directory entry fsynced** before the socket write. If the fsync fails the attempt takes its own intent back
  (`not_sent`); if that fails too the record stays `intent` (unknown).
* The add's transport outcome is one of `not_sent | rejected | accepted | unknown` (`CodexRpc.call`). Only `not_sent` (the connection was already
  closed, nothing was written) and `rejected` (a JSON-RPC error for our request) return to `prepared`. A lost response, a timeout, a close after the
  write, an unexpected result shape: `unknown`, the record stays `intent`.
* The verdict of a retraction is given on the record: when the `unknown` annotation cannot be written (lock or persistence failure) the record is read
  without the lock; a read that committed meanwhile is a start that is waited on, and a record that cannot be read is `held` (reconciled), not unknown.
  An unexpected error after a committed read likewise ends the turn `pending`.
* A missing queue item, an empty history, a timeout or a failed lookup never changes a state. At the end of the observation window an `intent` or
  `accepted` record is annotated (`unknown`) and the turn result is `timeout` (the worker marks the message `ambiguous`).
* `retracted` needs `deleted: true` from `thread/queue/delete` for the submission id we hold. `deleted: false`, an error or a lost response: nothing.
  There is exactly one deletion per retraction, sent right after guard, fence and state were judged on fresh reads.
* **Duplicate items**: the daemon does not dedupe client ids. The record keeps every distinct submission id observed for the cycle (`seenIds`). Two
  items in one listing, a second id in a LATER listing (the first has left the queue), or a copy in the queue read that follows the deletion: the
  record gets the sticky `duplicate` mark: nothing (more) is deleted and the cycle can never be `retracted` - one
  confirmed deletion cannot prove that no other copy runs. The outcome stays unknown (operator).
* **Read versus retraction**: both are compare-and-set under `d-<key>`. The `read` event is accepted in `intent`/`accepted`/`started`; `retracted`
  only in `accepted` (a read moves the record to `started`). Whichever commits first wins: after a read the retraction is refused and the delivery is `started`;
  after a retraction the read is refused ("delivery is closed") and no plaintext is returned.
* **A read after the verdict**: once an operation ended with the `unknown` annotation (the worker is about to mark the message `ambiguous`), `read`
  is refused until a new operation claims the delivery. A session can therefore not be told OK for an answer nobody will relay; a read that committed
  before the annotation makes the delivery `started` and is waited on (also when it lands while the adapter's last reconnect fails).
* **A new cycle** (new nonce, new `clientUserMessageId`) is created only from `prepared` and `retracted`. `ensureDelivery` never restarts a record
  marked `unresolved` (`intent`, `accepted`) or `ran` (`started`): not after a closed answer window, not after an owner change or rebind, not for
  another harness, not on an operator `requeue`. A started turn may still be working on what it read; nothing re-runs it.
* **Results follow the record**: every adapter result that is not `pending` is judged against the record once more. A start recorded during any await
  (the session read while the daemon could not be reached, for instance) makes the result `pending`, never `busy` or `failed` (the worker would
  requeue); a start that belongs to a previous owner of the identity is an explicit unknown.
* **No `unknown` without its verdict**: `timeout` ("outcome unknown") is reported only when the `unknown` annotation is on the record, which closes it
  to a later read - on every exit: the retraction, the daemon-unreachable branch, a take-back that failed, an unexpected error. When the annotation
  cannot be written (or the operation never got its claim, for instance a delivery-lock timeout) the result is held + ambiguous: the worker keeps the
  delivery, reconciles and dispatches again (it only observes), so a read that lands afterwards is waited on. While the fault persists (the record
  readable but its lock or directory failing) the message re-cycles: about 15 s of retry delay plus at least the 30 s observation floor per round,
  one queue lookup each, no second pointer; it converges when the dependency recovers and shows as a `dispatched` message with a growing attempt log
  (not bounded by an escalation to `ambiguous`: that verdict could not be made durable either).
* **The answer wait** has one exit that cannot close the answer window (its close locks stay unavailable past the ceiling). For this harness that
  exit is `busy`, not `timeout`: the message is dispatched again, the started record is adopted without a second pointer and the wait resumes, so a
  reply that is accepted while the window is open is always consumed. (The Claude `session` harness keeps its `timeout` there.)
* A restart that is vetoed touches nothing on the answer path either: an answer of the same owner sitting behind a stale closed marker is not
  released by a requeue of a started record (the message stays `ambiguous` with the answer on disk; operator).

### Operator limitation (unknown outcomes)

A delivery left in `intent` or `accepted` with the `unknown` annotation stays on disk and is listed by `a2a-doctor` (`codex_delivery_outcome_unknown`).
There is no command that re-arms it: `requeue` re-dispatches the message, the adapter observes again (it adopts a pointer it finds in the queue, a
turn it finds in the history or a read), and ends `ambiguous` again when nothing is found. If the pointer never ran, answer the peer manually.

### Operator exits

* **Unknown outcome** (`intent` / `accepted` + `unknown`): look at the Codex thread; answer the peer manually (`a2a.sh dm`). Nothing re-arms it.
* **Started, never answered** (answer window closed, message `ambiguous`): `requeue` does not start a second turn (the cycle is never restarted); the
  wait ends at once on the closed window. Answer manually.
* **Started or unresolved under Codex, identity now on Claude (or on another Codex thread)**: the record is refused there (`timeout`, `ambiguous`).
  Either answer manually, or - only after checking in the Codex thread that the turn is finished or never ran - move the record OUTSIDE the bridge directory
  (`<bridge dir>/deliveries/<message id>.<first 16 hex of the public key>.json`; a copy left inside `deliveries/` under another name is counted as an
  unreadable record of the identity and holds every dispatch), together with its prompt/answer files under the project's
  `.claude/agent/a2a/session-prompts|session-answers/`, and `requeue`: the message is then delivered as a new one. That is a deliberate re-run.
* The asymmetry is intended: a Claude record met by the Codex path is restarted (a Claude pointer is idempotent and its read is refused once the
  registration moved), a Codex record that ran is not (its App Server turn cannot be stopped from here).

## Immutable operation context

Every asynchronous operation carries one frozen context: `{ msgId, key, threadId, socket, fence: {inc, gen, tok, owner}, guard }`.

* `fence` is the delivery incarnation/generation, the per-attempt token minted by this operation's `claim`, and the owner stamp.
* `guard` is the worker's guard: not stopped, lease renewed, binding active at the pinned owner/epoch, inbox claim token still on the record.
* Worker-side events need `sameAttempt(fresh record, fence)`. A second worker generation mints a new token with `claim`, so a late completion of the
  first one changes nothing. The `claim` itself judges the claimant's guard inside `d-<key>`, after the lock wait: a claimant that lost its authority
  while waiting (a stale worker, an unregister overtaken by a re-registration) does not take the token. The MCP `read` is fenced by the cycle
  (`sameGen`) plus the nonce hash, and re-checks registration and binding inside the lock and again before plaintext leaves.
* Before `queue/add` and before the one `queue/delete`, after the last blocking step: `guard()`, then a fresh record read (`sameAttempt`, expected
  state), for the add also the registration (the thread is still the registered one), then the connection check, then the synchronous socket write.

## Lock order

`d-<key>` (bridge state), then the answer lock (project state). `applyCodexEvent` takes `d-<key>` only. `ensureDelivery`, `closeWindow` and
`healWindow` take both, in that order. The MCP server takes `d-<key>` for `read` and **no lock** for `reply`/`ack` (create-once publication). The
inbox record lock is never held together with either. Lease renewal never happens inside these locks.

## Answers

`a2a_reply`/`a2a_ack` publish through `publishSessionAnswer`: one create-once file stamped with writer, binding epoch and delivery cycle.

* Create-once on the answer path is the mutual exclusion with the worker's tombstone: whoever links first wins.
* The publisher never deletes or renames anything. An occupant that is not live for the current cycle (an older tombstone, a late answer of an older
  cycle or a previous owner) is moved aside by the worker under both locks (`healWindow`, polled by the answer wait); until then the tool says `busy`.
* Once the link exists the tool result is `ok` or `UNCERTAIN` (do not resend for this pointer), whatever fails afterwards. There is no bookkeeping
  write after publication.
* **Cycle advance, crash-safe order** (`ensureDelivery`): 1. the restarted record (new `gen`, state `prepared`) is written; 2. the old window state is
  removed. Window state and answers carry the cycle that wrote them, so a crash between the two leaves state that every reader ignores and the next
  both-lock writer removes. A new cycle therefore neither inherits an old answer/tombstone nor is blocked by a late old publisher.

## Harness switch

One message has one delivery record, whichever harness is registered. When the registration changes harness, the next dispatch meets a record of the
other one:

* **Codex record, Claude path** (`SessionAdapter`, no policy): only a record PROVEN not started - `prepared` or `retracted` - is restarted, as a clean
  Claude record (`harness`, the Codex fields and the cycle evidence are dropped in the same write; the courier delivers it). An `unresolved` record
  (its pointer may still run) and a `started` one (its turn may still be working on what it read; stopping the worker does not stop the App Server
  turn) are never touched: Claude's `reconcile` reports them as in progress (worker recovery does not requeue), a dispatch ends `timeout`, the message
  becomes `ambiguous` and stays with the operator ("Operator exits"). Nothing re-runs it under the other harness.
* **Claude record, Codex path**: restarted as a `prepared` Codex delivery (as after an owner change on the Claude path).

Both need the answer window to be open (no accepted answer on the path).

## Unreadable state

Held, never read as absent: this message's delivery record (also one that parses but is not a valid record), any other delivery record of the same
identity (the one-outstanding-item gate, unregister and the doctor enumerate strictly), a bridge deliveries directory that cannot be listed or
created (`ready()` reports it), and at registration the wake configuration and the registry file (judged before the daemon probe and again under the
registry lock). Not covered: `BridgeStore.registry()` itself still reads an unparseable registry as empty for every other caller (the adapter and the
MCP server then see "not registered" and refuse or hold), and delivery records of OTHER identities are not this adapter's concern.

## Supervisor retirement

`Bridge.retire()` is the one way a supervised child pair stops being current (unregister, inactive binding, rebind, a registration that names
another native owner). A retired pair is moved to a retirement list, is never restarted and never becomes current again. No replacement for that
identity is started while a retired pair still has a live process (SIGTERM, then SIGKILL after `retireKillMs`). Exit handlers act only on the pair
they were created for. A child `error` event counts as an exit only for a process that never started.

## `--peers` (one parser: `lib/a2a-peers.mjs`)

| Input | Interpretation |
|---|---|
| option omitted | the configured allowlist is kept |
| empty value | refused |
| any element that is not exactly 64 hex characters (an empty element from a stray comma, whitespace, a short key) | the whole call is refused |
| valid list | lower-cased, duplicates removed, order kept; replaces the configured list |

A refused call changes nothing. Changing the allowlist of an **active** registration (a registry entry for the identity, or a running worker) is
refused before anything is written: `a2a-bridge.sh unregister` (which waits until the worker is gone), then register with `--peers`. The worker reads
the list at start only. `a2a-wake.sh enable --harness codex-session` forwards the option untouched to the same parser; `--peers` of the headless
harnesses is unchanged. `a2a-wake.sh allow-peer` (edit the list, then restart the worker) refuses a `codex-session` configuration before writing.

## Register / operate

* Run inside the session: `bash .claude/hooks/a2a-bridge.sh register --harness codex [--thread-id ID] [--socket PATH] [--peers hex,hex] [--no-start]`
  (same as `a2a-wake.sh enable --harness codex-session ...`). It reads `CODEX_THREAD_ID`, verifies the daemon version and that the thread is loaded,
  non-ephemeral and not in error, writes the registry entry (`harness: codex`, `threadId`, `socket`) and `a2a-wake.json`, starts the bridge and prints
  the MCP server block. It never edits the Codex config.
* A registry or wake configuration that exists but cannot be parsed refuses the registration (it is never treated as empty and rewritten). The
  complete configuration the call would write is validated by the worker's own validator (`checkWakeConfig`) before the first write, and written with
  the durable primitives (fsynced temporary, rename, directory fsync; a directory fsync that fails after the rename is a reported warning, since the
  new file is in place). The configuration is published under the registry lock, where the file must still be byte-identical to the one this call
  validated: a registration that probed the daemon while another one (or an operator) changed the configuration is refused and changes nothing. If
  the registry write then fails, the previous configuration is put back - under the registry lock again, and only if the file is still the one this
  call published (every publication carries a random `rev` token, so identical inputs never produce identical bytes; a registration that committed
  meanwhile is left alone and reported). Order and crash window: `registry` lock -> write
  `a2a-wake.json` -> write `registry.json`; a crash between the two writes leaves an enabled `codex-session` configuration without a registry entry,
  which is fail-closed (`not_registered_with_bridge`, doctor `codex_session_not_registered`; register again). The Claude register and unregister
  paths are one registry transaction each (entry and `a2a-wake.json` in the same critical section). The registry lock is never held together with `d-<key>` or the answer lock.
* `a2a-bridge.sh unregister`: after the worker is gone, still-queued pointers are taken back through the same retraction procedure the adapter uses.
* `node lib/a2a-doctor.mjs --project .`: registration, adapter readiness, `codex_pointer_queued_not_started`, `codex_delivery_outcome_unknown`.
  A refused state directory is reported there (`adapter_not_ready`, unsafe-directory events); the worker stays up and holds.

```toml
[mcp_servers.a2a]
command = "node"
args = ["<clone>/lib/a2a-mcp.mjs", "--project", "<project>"]
default_tools_approval_mode = "approve"
```

The MCP server is started by Codex itself (not inside the command sandbox). It reads the bridge registry and delivery records, records an `a2a_read`
in the delivery record under the `d-<key>` lock (both in the bridge state directory), and otherwise writes only inside the project (the read stamp
of the inbox record, the answer file). When the bridge directory is not the default,
the printed block carries `A2A_BRIDGE_DIR`.

MCP result codes (the tool TEXT carries the guidance): 1 not recorded (cannot write), 2 unknown / not yours, 3 closed or cycle changed, 4 already
answered, 5 busy (retry), 6 UNCERTAIN (published; do not resend for this pointer).

## Supported residual races

* **Final check to syscall**: between the last guard/fence check and the socket write there is no server-side fence. A process stalled exactly
  there can submit or delete after it lost ownership. The submitted pointer is found by its `clientUserMessageId` by the current owner; a deletion
  of an already-read item is refused by the daemon. No atomic server-side fencing is claimed.
* **No server-side dedup** of `clientUserMessageId` (verified on 0.163.0): duplicate prevention is entirely the record's state.
* **Crash after the intent fsync, before the write**: indistinguishable from a lost response; ends `ambiguous` (operator), never a second add.
* **History lag**: start evidence can appear after the observation window; the message is then already `ambiguous`. The session's read is refused
  (the record carries `unknown`, then the inbox is closed); nothing is relayed.
* **An unseen duplicate**: if the check-to-syscall residual produced a second queue item that was dequeued before any queue read saw two, the
  remaining single item can still be retracted while the other copy runs. Its nonce is the old cycle's: it can read nothing after the restart.
* Safe-directory gate, lock staleness and pid-reuse residuals are those of `docs/a2a-identity-model.md` and `docs/a2a-concurrency-audit.md`.
* This is not end-to-end exactly-once: transport retries and relay dedup keep their existing contract.

## Capability limits

Pinned to Codex 0.163.0 on one host. Not supported: Codex Desktop, cross-host recovery, other versions, live reload of the peers allowlist,
re-arming an unknown delivery, any automatic retention of Codex records. A loaded thread drains its queue with no terminal attached; "act only on
an attached thread" cannot be enforced. The daemon socket is full control for same-UID unsandboxed processes (out of scope by decision).

Tests: `node test/a2a-codex-rpc.test.mjs`, `node test/a2a-codex-delivery.test.mjs` (transition table against the reducer; a capped exploration and
seeded walks of a HAND-MODELLED world around the production reducer: evidence about the transition rules, not a proof of the adapter or worker),
`node test/a2a-codex-session.test.mjs` (adapter, MCP, worker, outbox), `node test/a2a-codex-bridge.test.mjs` (register, peers, retirement,
unregister). Mutation check (not in CI): `node test/a2a-codex-mutations.mjs`.
