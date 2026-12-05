# A2A identity model: one Unicity ID per persistent session (v1 design)

Status: gap 1 (profiles, bindings, create/attach/fork/show/list/release/revoke/root) and the bridge gate are implemented (`lib/a2a-identity.mjs`); see Usage at the end. Design, owner decision 2026-12-05: **one ID per new session; legacy IDs are kept.** Agreed scope with the Codex/Unibro developer:
direct messages and replies only; the recipient ID selects the session; the conversation (thread) ID is for history and reply
correlation, never for wake routing; no subscriptions or thread fan-out in v1.

## 1. How it works today (verified from the code, 1.1.0 + #90 + #92)

| Mode | ID source | Binding | Resume / fork |
|---|---|---|---|
| Interactive Claude | `<project>/.claude/agent/identity.json` (created by setup) | `a2a-bridge.sh register` binds that pubkey to ONE live `sessionId`; a second session needs `--replace` / `--takeover` | binding keeps the old `sessionId`; resumed or forked sessions are not modelled |
| Headless Claude (`lib/a2a-adapters/claude.mjs`) | same project identity | worker persists a session: `--session-id <uuid>` first, `--resume` after; never silently starts a new session if the old is gone | resume keeps the ID; no fork concept |
| Daemon / worker | each project runs its own `sphere-daemon` + `a2a-worker` reading its own `identity.json`; the bridge only supervises them and never holds keys | one bridge per host serves many projects | n/a |

Consequence: the ID belongs to the project directory. Two sessions in one project share one ID. Routing by recipient key already
works (key -> registered session); threads never decide routing.

## 2. Target model

**Identity profile** = a self-contained state root (the same layout as `<project>/.claude/agent`: `identity.json`,
`agent-registry.json`, `a2a-wake.json`, `a2a/` inbox and ledger, cursors) so every existing component works unchanged when
pointed at it with `--project`. Default location: `~/.unicity-a2a/identities/<id8>/` (0700), or the project's own
`.claude/agent` for a legacy identity.

**Session binding** (host-level record, one per identity, owned by the bridge/registry):

```
{ id (pubkey), host, os_principal, adapter (claude-interactive|claude-headless|codex-cli|codex-desktop|...),
  native_ref (claude sessionId | codex thread id), workspace, state_root, created, state: active|released|revoked }
```

Rules:
1. **Create**: `a2a-session create` mints a NEW keypair/profile and binds it to the calling session (explicit; nothing is
   created implicitly). A new session or an intentional fork always creates a new ID.
2. **Resume** keeps the ID: the session re-attaches by `native_ref` (`a2a-session attach`). If continuity cannot be proven
   (native session missing, different workspace or OS principal) the ID is NOT reused silently: `attach` fails and the
   operator decides (`rebind` with explicit confirmation).
3. **Fork**: `a2a-session fork` = create a new ID; the original stays bound to the original session.
4. **One active owner per ID**: a lock with fencing; a second owner is refused (existing `--takeover` semantics).
5. **Legacy IDs kept**: `claude-orchestrator`, `claude-dream_immersive` and every existing `identity.json` become the
   "project default" binding with no key change and no reassignment. A project can still have only one legacy-default
   session; additional sessions in that project use profiles.
6. Peers never supply paths, commands, model or target session. Recipient ID -> binding -> adapter is the only route.
7. Nothing is shared between profiles: keys, registry, cursors and spool are per identity; a session cannot read or send as
   another identity (the profile dir is 0700 and `a2a-session` identifies the caller by its native session id as today).
8. Revoked or unknown binding: the message stays durable in the spool and is never delivered to another session.

## 3. Delivery contract (per identity)

inbound DM -> validate recipient + sender authorization -> persist (dedup by relay event id) -> enqueue for the bound
destination -> adapter dispatch. One inbound turn at a time per session; busy / approval / outage / daemon restart keep it
pending. States tracked separately: `received -> queued -> adapter_accepted -> turn_started -> completed`, then
`reply_relay_accepted` and `peer_receipt` where verifiable. A queue id or relay ack is never proof of wake. An ambiguous
submit is reconciled against native state before any retry; if impossible it is surfaced as `ambiguous`, never re-submitted.
Polling (`a2a-session list|peek`) is read-only: it neither wakes nor consumes the automatic delivery.

## 4. Adapter interface (shared with the Codex developer)

```
submit({ identity, delivery_ref, prompt_ref })   -> { accepted: bool, native_turn_ref?, queue_receipt?, ambiguous?: bool, busy?: bool }
status({ native_turn_ref? | queue_receipt? })    -> queued | started | running | completed | failed | unknown   (+ native_turn_ref once observed)
reconcile({ identity, delivery_ref })            -> found(native_turn_ref) | found({queued:true, queue_receipt}) | absent | unknown
capabilities()                                   -> { wake_loaded, wake_busy, wake_unloaded, wake_app_closed } (each: yes|queue_only|no)
```

`delivery_ref` (the relay event id of the inbound message) is the stable key of a submission; `message_ref` is accepted as an alias (equal if both given). Persisted records, dedup and reconcile
use it. A harness that only queues returns `{accepted:true, queue_receipt}` with NO `native_turn_ref` (the validator accepts it; `accepted` still needs one of the two); `status({queue_receipt})`
is `queued` and `reconcile` is `found {queued:true, queue_receipt}` until the turn is observed, after which both carry the `native_turn_ref`. `status` and `reconcile` therefore work BEFORE a turn exists.
Ambiguous submissions are persisted across restarts: `durableSubmit(adapter, args, state)` saves the intent before calling the harness (the legacy shim does the same internally), reconciles first
after any crash, adopts a found queue receipt/turn, surfaces `unknown`, and allows exactly ONE resubmit after a verified absence; `durableObserve` later stores the native turn ref. Conformance tests:
receipt-before-turn and lost-response-after-acceptance, both across a simulated restart (`test/a2a-adapter-contract.test.mjs`, fake harness options `queueOnly`, `queueMs`, `ambiguousSubmit`, `crash()`).

Adapters get opaque references, never message text on the command line; text is read by the session through
`a2a-session read`. A fake-harness fixture lives in `test/lib/` so the Codex adapters can be built in parallel.

## 5. Gaps to close (implementation order)

1. Profile creation + binding registry + `create|attach|fork|show` commands (reusing `--project <state_root>`).
2. Daemon/worker per profile under the one host bridge (bridge already supervises several projects); fencing lock per ID.
3. Stage model: add `adapter_accepted` and `peer_receipt` to the ledger.
4. Isolation test: two profiles on one host, DM to A wakes only A; resume keeps ID; fork gets a new one.
5. Codex adapters (Unibro): CLI interactive/headless, local Desktop, Desktop Remote SSH, against the fixture.

Out of scope for v1: Dots, managed cloud sessions, group fan-out, directories/roles, cross-host identity migration.

## Usage (implemented)

```
a2a.sh identity create [--name N] [--register]       # inside the session; or --adapter A --native-ref R --workspace DIR
a2a.sh identity attach [--id ID] [--confirm-rebind]
a2a.sh identity fork   [--from ID] [--register]
a2a.sh identity show|list|release|root
a2a.sh identity revoke --id ID                        # the owner session, or --operator
a2a.sh identity attach --id ID --operator --confirm-rebind   # rebind to another native session / re-attach a revoked ID (same-user local operator decision)
```
Layout: `~/.unicity-a2a/identities/<id8>/.claude/agent/{identity,config,daemon,a2a-wake,binding}.json` plus `a2a/` (0700/0600; `A2A_IDENTITY_ROOT` overrides);
`.claude/hooks` is a symlink to the deployed hooks. `binding.json` is authoritative; `index.json` is a derived host-wide cache. `epoch` in the binding is the fencing
counter: every change takes the one serialized lock (`Inbox.withLock`), RE-READS the binding under it, re-validates ownership, state, continuity and
"one active ID per native session" there, and refuses (writing nothing) when the epoch/state the command observed has moved (a real compare-and-set; a delayed
`release` can never release an identity another session owns by then, an `attach` racing a `revoke` never un-revokes). `--register` runs `a2a-bridge.mjs register --project <state_root>` for
claude-interactive; headless/Codex profiles enable the worker with `CLAUDE_PROJECT_DIR=<state_root> a2a-wake.sh enable`.
**Who may do what (`--operator`).** Cross-identity operations are refused unless the caller session OWNS the ID (its native session ref equals the binding's) or passes
`--operator`: `root|release|revoke|attach --id X`, `fork --from X`, rebinding an ID to a different native session, re-attaching a revoked ID (`--operator --confirm-rebind`),
and the full view of `show --id X` / `list` (others get public facts only). A caller with no detectable session (plain shell, `--pid 1`, headless, Codex) and no `--operator` is
treated as a stranger: there is NO "nobody detected, so allowed". A non-owner gets exactly the answer for an unknown id (including `fork --from`: unknown and not-yours are
indistinguishable). `--operator` is same-OS-user LOCAL operator privilege, deliberately explicit and auditable; it is NOT an OS boundary: any process of the same user can pass it.
One native session owns at most one ACTIVE ID (checked inside the lock by create and attach).

**Enforcement is in every component, not only the bridge.** `bindingGate` (`lib/a2a-identity.mjs`) is consulted from disk before each action:
* `a2a-worker.mjs`: before each dispatch (before claiming and again right before the harness sees the prompt) and before each outbound claim/send. A released, revoked, corrupt or missing
  binding, or an epoch move to a DIFFERENT native session, holds everything (`degraded: binding_*` in `worker-status.json`); the inbound message stays `queued`, the outbox record stays
  `pending`, nothing is dropped. Same-session release+attach re-pins and resumes; after a deliberate rebind restart the worker.
* `sphere-daemon.mjs`: a non-active binding means no spool write, no seen-mark, no cursor advance and no hook; the relay keeps the backlog and a poll after re-attach delivers it once.
* `a2a-session.mjs read|reply|ack`: the CURRENT binding must be active and owned by the calling session, on top of the bridge registration and the pointer recipient, so a session that lost
  the ID by rebind can neither read nor answer an outstanding prompt. A rebind (`attach --operator --confirm-rebind`) also drops the old session's bridge registration; the bridge drops a stale one
  it finds, and `a2a-bridge register` refuses a session that is not the binding's active owner.
* The bridge skips a profile whose binding is not `active` and holds deliveries whose binding `native_ref` differs from the registered session.
* `a2a-send.mjs` and `a2a-thread.sh resend` (the supported sending CLIs; `projectSendGate` in `lib/a2a-thread-runtime.mjs`): when `--project` is a profile root (it has `binding.json`) only the session
  that owns the ACTIVE binding may send (caller = this Claude Code session, or `--native-ref`); a released, revoked, corrupt or foreign-owned binding is refused (exit 2, "refuses to send"); `--operator`
  is the explicit same-user override; legacy roots without `binding.json` are unchanged. Holding the profile directory is therefore not enough to send as the identity through the CLIs. (Anything that
  reads `identity.json` directly can still sign: same-OS-user files are not a security boundary.)
* **In-flight sends.** `relaySend({gate})` re-checks the binding before every relay attempt and again at the pre-publication ACK boundary (after the helper announced its event id, before it may publish). A
  revoke/rebind in that window withholds the ACK: nothing is published, no in-flight attempt is recorded, and the outbox record goes back to `pending` (`lastError: binding_held`, retry in 15 s, no attempt
  counted, no claim kept), so it is neither lost nor double-sent and no fallback relay is tried. The worker pump, `sendOutboxRecord` and `a2a-send` all use the gate.
* **Answer fence.** `a2a-session reply` validates, reads the answer (stdin may be slow) and then RE-CHECKS, immediately before the create-once write, that the binding is still active, owned by this session at
  the same epoch, and that this session is still the registered one; the answer is stamped `owner`/`epoch`. The session adapter refuses (treats as absent) an answer whose `owner` is not the binding's current
  owner, or that is unstamped under a binding, so a late answer from a previous owner is never turned into a relay reply.
* **Worker pin and harness session.** The worker pins the binding it saw at start. A worker that STARTS while the binding is not active never adopts a later owner: it stays held
  (`binding_restart_required`) until it is restarted (the bridge restarts the workers it supervises once the binding is active again). The persisted harness session (the thread/conversation the harness resumes)
  is stamped `bound: {id, native_ref}`; `attach` to a DIFFERENT native session invalidates it (inside the lock) and the worker also refuses a stamped session of another owner at start, so the new owner never
  resumes the old owner's conversation.
* **Restarts after a rebind.** A worker that runs OUTSIDE the bridge (started by hand, systemd, `a2a-wake.sh`) is held by the rebind and must be restarted by whoever runs it; only bridge-supervised workers are
  restarted automatically.
* **Hold duration vs relay retention.** A hold keeps messages durable locally and the daemon does not advance its cursor, so the relay keeps the backlog; but relays have their own retention. A hold of days can outlive
  it, and messages older than the relay's retention are lost (never delivered after re-attach). Re-attach or revoke promptly; the sender's own retry/outbox is the only other copy.
* `show --id X` and `list` deliberately disclose the PUBLIC facts (id, state) of any existing profile to any same-user caller; they are NOT existence-hiding (unlike `root|release|revoke|attach|fork`, where
  not-yours and unknown are indistinguishable). Keys, paths and native refs stay owner-only.
* Operator edge cases: `attach --operator --confirm-rebind` enforces one-active-per-session on the EFFECTIVE destination native ref (a retained one included); `release --operator` refuses anything that is not
  `active` (it can no longer turn `revoked` into `released`); if the bridge-registry cleanup fails after a rebind has committed, `attach` exits 0 with a `warning` (the old session is cut off by the binding anyway).
* Adapter shim: the submission INTENT (and the session it runs in) is persisted before `runTurn` is entered, so a crash after the harness accepted leaves an unresolved record and the next submit reconciles first;
  one in-flight reservation covers reconcile + resubmit, so concurrent duplicates of an unresolved message start at most one new run.

Creation mints the key under a private `.new-<pid>-<rand>` staging dir WITHOUT the global lock (key generation takes seconds); the lock is taken only to re-check and publish the dir. Abandoned staging dirs
(owner pid dead, or older than an hour; they hold keys) are removed by the next create/list. A lock timeout (`A2A_IDENTITY_LOCK_TIMEOUT_MS`, default 15 s) fails with an actionable message (exit 3).
Limits: same-OS-user file permissions separate sessions, not hostile local processes; a new profile starts with an EMPTY peer registry (authorize peers per profile).

## Adapter contract (implemented)

`lib/a2a-adapter-contract.mjs` is the executable form of section 4: validators (`validateSubmitResult`, `validateStatusResult`, `validateReconcileResult`,
`validateCapabilities`, `validateAdapter`), the retry policy `submitWithReconcile`, and `legacyShim(adapter, {readFile, markerFor, identity?, state?})` that exposes the existing
claude/codex/session adapters through it. A shim is bound to ONE identity (the first it sees, or `identity:`): another identity's submit is refused (`identity_mismatch`) and its reconcile is
`unknown`, so identical message refs of two identities never share a turn. A reconcile that finds a turn ADOPTS it (later submits return it, `runTurn` is never called again), and an ambiguous/unknown
submit stays unresolved: every later delivery reconciles first and is never re-run blindly. Persistence: with `state: {load(), save(obj)}` the identity, turns (no prompt text) and unresolved set survive
a restart; WITHOUT the hook this memory is in-memory only and a restarted shim has forgotten (the worker then relies on the ledger and `adapter.reconcile`, as the legacy worker always did). Documented deviations/additions: `status` also has `queued` (accepted, not yet started: a queue id is not a wake);
`submit` may return `busy:true` for a definite refusal; `status.detail` carries `approval_wait` / `needs_approval`; `reconcile` returns `{result: found|absent|unknown}`.
Build a new adapter against `test/lib/fake-adapter-harness.mjs` (options: busy, approvalWait, outage, ambiguousSubmit, ambiguousOnce, duplicateDelivery, idempotent,
startDelayMs, turnMs, blindReconcile) and `test/a2a-adapter-contract.test.mjs`.
Ledger: `adapter_accepted` and `peer_receipt` are MILESTONES in `lib/a2a-inbox.mjs` (`MILESTONES`): stamped like stages (`stages[name]`, an event) but they never change
`state`, so old ledgers and old code are unaffected. They honour the claim `fence` like any stage, and a `rewind` (retry) clears `adapter_accepted` (when rewinding before `started`) and `peer_receipt` (before `replied`). Follow-up: the worker does not stamp them yet (legacy adapters report accepted == started), and the receipt
handler does not stamp `peer_receipt` yet; both are one-line `ib.stage(id, name)` calls once an adapter reports them.

## Isolation tests (implemented)

* `node test/a2a-identity-cli.test.mjs` - profile/binding commands, the `--operator` gate, deterministic attach/release/revoke interleavings (test seam between pre-check and lock), one-active-per-session, keygen outside the lock, staging cleanup, lock-timeout message, `bindingGate`, rebind cutting the old session off (31 checks, hermetic).
* `node test/a2a-identity.test.mjs` - two profiles on one host, real daemons and real DMs over `test/lib/mini-relay.mjs`, real wake workers on the fake claude harness:
  a DM to A wakes only A; resume keeps the ID; fork gets a new ID and the original binding is untouched; a session cannot resolve/read/release another identity (same
  answer as an unknown id); a replayed relay backlog starts one turn; a restart with pending messages resumes without cross-routing; revoked, mismatched and unknown
  bindings are held by the bridge and never delivered to another session; a revoked binding holds the standalone worker (no dispatch, no outbound send, messages stay durable) and the daemon
  (nothing persisted or acknowledged, delivered once after re-attach); a rebind stops the old worker.
* `node test/a2a-identity-live.mjs [--count N]` - LIVE gate (exit 3 if the relay or sphere-sdk is unavailable): two disposable profiles in a temp dir on
  `wss://nostr-relay.testnet.unicity.network`, N (default 2, max 5) messages A to B plus one B to A; checks exactly-once receipt and no cross-delivery; deletes everything.
Not covered by the hermetic tests: a real interactive Claude session registered under a profile (`--register`) and the real courier path (use `test/a2a-bridge-live.mjs` with a profile state root).

## Review round 3 (implemented)

* **Recovery after a rebind reconciles against the ORIGINAL session.** The worker records the harness session an execution ran in on the message record at dispatch (`execSession`, no `bound` stamp, no message text). `recover()` reconciles an orphan against THAT session, not the freshly provisioned one: a turn that completed in the old session before a crash is recovered from its history, never requeued (no replay). A record without `execSession` after the harness session was replaced (invalidated by a rebind, or stamped for another owner) cannot be verified and becomes `ambiguous` (`harness_session_replaced_original_session_unknown`), never `absent -> requeue`.
* **Publish boundary after persistence.** `relaySend` re-checks the binding AFTER the `onAttempt` persistence callback (outbox lock, durable writes) and immediately before the ACK that lets the helper publish. A revoke/rebind during that wait withholds the ACK; the in-flight id stays recorded (re-checked by id later), no attempt is counted and the record returns to `pending` (`binding_held`). The ledger gets `publish_failed {reason: binding_held}` after `publish_attempted` (worker pump and thread sender too); `a2a-send` says "NOT CONFIRMED ... earlier relay attempt returned an UNKNOWN verdict" (and `earlierAttemptUnknown:true`) instead of "nothing was published" when a previous relay attempt of the same command was unknown.
* **Durable adapter state.** `durableSubmit`/`durableObserve` serialize per `delivery_ref` (in-flight map per state object: two concurrent submits make ONE harness turn) and always read-modify-write the CURRENT map after every await (a stale map is never saved back, so another delivery's record is neither deleted nor resurrected). Separate PROCESSES sharing one state file need `state.update(fn)` (locked read-modify-write): use `fileState(file)` (`Inbox.withLock`, serialized stale steal, tmp+fsync+rename) or an external lock; a plain `{load, save}` pair is single-process.
* **Shim.** An adopted turn keeps the completion native reconcile reported; an unfinished turn (e.g. the session adapter's `pending`) is refreshed from reconcile at most once per `refreshMs` until final; a duplicate submit waiting on a first submit that got a definite refusal (busy / spawn_failed) returns that refusal; the persisted harness session is tied to the NATIVE session (`nativeRef` option), not only the identity, so a rebind never resumes the old owner's conversation.
* **Stale owner answers.** After a rebind the previous owner's answer file (stamped `owner`) is `stale`: it does not count as answered for the bridge (the pointer is not suppressed, class learning ignores it) and is quarantined (`<id>.json.stale-<ts>`, atomic rename) by `a2a-session reply` and the session adapter before they create-once the new owner's answer.
* **Daemon.** `sphere-daemon.mjs` now holds like the worker: a daemon that STARTS while the binding is not active never adopts a later owner (`binding_restart_required:<state>`); restart it after a deliberate rebind.

## Review round 4 (implemented)

Each fix is a durable invariant, not a patch of the reported symptom.

* **A session replacement is durable until every affected record is resolved.** The `replaced` marker (`{at, reason}`) is written in the SAME atomic write that stores the replacement harness session (`stampBound` re-adds it to every later write of the session record), and it is cleared only AFTER `recover()` returned `complete` (not stopped, no record left to another live worker). A crash between replacement and recovery therefore restarts into the marker, never into "a normal, empty session". Invariant: a record WITHOUT `execSession` is never reconciled against a session that did not exist when it was dispatched; while a marker exists such a record is `ambiguous` (`harness_session_replaced_original_session_unknown`), never requeued.
* **The shim reconciles against the session a submission EXECUTED in.** Each unresolved record stores `exec: {owner (native ref), session}` at intent time (refs only). `reconcile`/retry query THAT session; if it belongs to another native owner than this shim's, or was never recorded (old state), the answer is `unknown` (ambiguous), never `absent`. Owner A runs M and crashes, owner B retries M: B cannot query A's session, M is not run again; the same owner A can.
* **A durable per-delivery claim.** `fileState(file).claim(delivery_ref)` publishes a complete claim file with `link()` (pid, start token, host/boot/pidns, lease); `durableSubmit` holds it from before the intent is written until the outcome is recorded, so reconcile -> submit -> record is one critical section per delivery across state objects AND processes. A second claimant waits (default 5 s), then re-reads the record: a finished holder is a duplicate; a still-running holder yields outcome `in_progress` (nothing submitted). A claim whose owner is provably gone (same host/boot/pidns, dead pid or reused pid) is stolen under an `Inbox` lock, re-verified against the claim that was judged; another host/namespace only after its lease (10 min default) expires. A hung but alive owner keeps its claim (safe direction; operator action). A plain `{load, save}` state remains single-process only. Release removes only the holder's own claim token.
* **Answer publication is one serialized step.** `withAnswerLock` (an `Inbox` lock shared by `a2a-session reply`, the adapter and the worker's window close) wraps stale-check + quarantine + create-once (`publishAnswerOnce`, `closeAnswerWindow`); the quarantine reads, judges and renames the CURRENT file inside the lock, so only the exact stale file is moved and a concurrent writer can never move the new owner's answer aside.
* **Quarantine only on an owner mismatch.** `ownerMismatch`: an ACTIVE, readable binding whose `native_ref` differs from the answer's `owner` stamp (or the answer has none). A released/revoked/corrupt binding at that instant never causes a move (readers still ignore the answer until the binding is active again).
* **A stale owner's answer never prevents the window-closed marker.** The worker closes the window through `closeAnswerWindow` (quarantine stale + create-once tombstone, locked). The new owner's later reply then finds the tombstone and is REFUSED with "the answer window for this message has ended ... NOT sent" (exit 3): it is never accepted-but-unsent.
* **fileState durability.** The parent directory is fsynced after the atomic rename (same `fsyncDir` as the inbox). A state file that is not a plain object of well-formed records (array, scalar, null, bad JSON, malformed record) is never read as empty or overwritten: a copy is kept as `<file>.corrupt-<ts>-<hash>` and every load/update throws `E_STATE_CORRUPT` until the operator repairs or removes the file; only an absent file is empty state.
* **Corrected claims.** The round-3 sentence that `fileState` alone made separate processes safe is superseded by the claim above (the locked update only protected single read-modify-writes, not the whole reconcile -> submit sequence). A daemon/worker that STARTS while the binding is inactive stays held until it is restarted; only bridge-supervised ones are restarted, because the bridge stops them when the binding leaves `active` and starts them again afterwards.
* Tests: `test/a2a-adapter-contract.test.mjs` (R4-* cases, incl. two handles, two real child processes, two-process answer interleaving), `test/a2a-worker.test.mjs` (crash between replacement and recovery). Unverified: behaviour of the claim across PID namespaces/hosts sharing one state directory (lease path), and macOS start-token reuse detection (no `/proc`).

## Review round 5 (implemented)

Each fix states the invariant it protects; sibling code paths with the same defect shape were audited and are listed.

* **Check -> blocking persistence -> act: the check is repeated AFTER the persistence.** The worker re-reads the binding (owner + epoch, `bindingOk`) after the two writes that stamp `dispatched` (record lock + fsync) and immediately before the harness can see anything. A revoke/rebind in that wait rolls the record back to `queued` in ONE fenced write (`Inbox.rewind(..., {fence, also})`) that also gives back the dispatch attempt (a refused dispatch is not an attempt; `execSession` and the claim are removed). A stopped worker or lost lease writes nothing more (recovery reconciles). Siblings audited: the outbox claim path (`relaySend` re-checks the binding after the claim, after the ledger stage, per relay attempt and again after the in-flight persistence, before the publish ACK: already correct); thread sends (same `relaySend`); recovery (never dispatches: a requeued record goes through the drain, which gates); the bridge `deliver()` (fixed: it re-reads the binding after the `sending` stamp, immediately before the courier acts, and on a change returns the delivery to `pending` without counting the attempt). Residual: the claude/codex adapters spawn immediately after this check; the session harness's pointer is gated again by the bridge and by `a2a-session read/reply`.
* **A harness-session record without an ownership stamp is UNBOUND-UNKNOWN.** A binding with an owner (every profile) resumes a persisted harness session only if it carries a well-formed `bound` stamp naming this identity and this native session. A record without it (older code, or the invalidation that a crashed `attach` never wrote) is never resumed: a fresh session is provisioned and the replacement marker is written in the same durable write, so records without `execSession` stay `ambiguous`. A legacy root (no `binding.json`) is unchanged. `attach` now invalidates the old session BEFORE the ownership commit (same lock): a crash in between leaves the OLD owner with a replaced session (conservative), never the new owner committed while the old conversation is still resumable. It is still two files, so it is not one atomic transaction; the unbound-unknown rule is what closes the remaining window.
* **ONE canonical binding validator** (`lib/a2a-binding.mjs`, used by `bindingOf`, `bindingGate`, the bridge, `a2a-session`, the session adapter and the answer quarantine). A binding needs a 64-hex id, a known state, an integer epoch >= 1 and a usable native_ref; anything else on disk (incl. `{"state":"active","native_ref":"B"}`) is `corrupt`: held everywhere, never a reason to quarantine. The session adapter no longer carries its own copy of the stale-answer rule (it uses `staleOwnerAnswer`).
* **The answer window is always recorded as closed.** When the window closes the tombstone is written; if the answer file cannot be replaced because the stale answer may not be moved (binding released/revoked at that instant: nothing proves who wrote it), a create-once `<answer>.closed` marker records the closure. `publishAnswerOnce` refuses behind either, so a later owner's reply is refused ("window closed"), never reported ok but unsent. Stale answers are still moved aside only on a verified owner mismatch against an active binding. An operator requeue (`ensureDelivery`) clears the tombstone or the marker.
* **Adapter errors do not escape `runTurn`.** A failing `quarantineStaleAnswer` (lock timeout, missing `ctx.project`) is `spawn_failed` ("cannot prepare the answer slot") before any pointer exists, so the worker retries; a failing window close in `awaitAnswer` ends the turn `timeout` (ambiguous) instead of stranding the record.
* **Any `replaced` marker value is outstanding.** A malformed value (not an object, `null`, a number, ...) is an outstanding marker of unknown origin (`replaced_marker_malformed`), never stripped silently.
* **Contract library: claim heartbeat and fencing** (not yet wired into `lib/`). `durableSubmit` renews the delivery claim while the attempt runs (`state.heartbeatMs`, default 5 s), and every state write after the claim is conditional on the claim token still being ours, checked under the claim lock that a steal also needs (`E_CLAIM_LOST`; atomic). The same check is passed to the adapter as `submit(args, {holds})` so it can refuse to start the irreversible harness call (`legacyShim` does, before the intent and again after persisting it). A holder that lost its claim returns `ambiguous` ("claim lost"), submits nothing more and never writes over the new owner's record. The default lease (`DEFAULT_CLAIM_LEASE_MS`, 15 min) exceeds the shim's default turn timeout (10 min). Limit: an adapter that ignores `ctx.holds` and is paused INSIDE its harness call cannot be stopped by the library; use heartbeats (an event loop that runs keeps its claim) and honour `holds`.
* **Shim: public `reconcile(M)` respects an in-flight `submit(M)`.** While a submit of M is in flight the answer is `unknown` (never `absent`) and the intent is untouched; a lost response after the harness accepted leaves the unresolved record, and a restarted shim reconciles first (found: adopt), so a delivery is never executed twice. Cross-process exclusion remains the claim's job.
* **State validation.** One record rule (`durableRecordProblem`): an `accepted` record must carry a `native_turn_ref` or `queue_receipt`, like an accepted submit result. It is applied by `fileState` AND by `durableSubmit`/`durableObserve` on any state object: a malformed record fails closed with `E_STATE_CORRUPT`, never suppresses a delivery as a duplicate.
* **Claims whose PID looks alive** (macOS: no start token, reused pid). A same-host claim whose pid is alive is judged by renewal: a live holder with a fresh heartbeat (changing `beat`) is never stolen; one unchanged for `liveHolderStaleMs` (default 5 min, monotonic observation by the contender, clock-free) is, so a delivery cannot block forever. Another host/namespace: the lease counted from the LAST renewal.
* Tests: `test/a2a-adapter-contract.test.mjs` (R5-C/D/E/G/H/I/J), `test/a2a-worker.test.mjs` (R5-A/B/F). Unverified: the bridge `deliver()` re-check has no dedicated interleaving test; real macOS pid reuse; behaviour across hosts sharing one claim directory.


## Review round 6 (implemented)

Root cause class: **a binding/claim check followed by ANY await or persistence before the irreversible action** (harness prompt write, `turn/start`, spawn, relay publish). The rule now is: the LAST check is at the irreversible boundary itself, inside the adapter, synchronously, with no await between the check and the action.

* **`guard()` in the adapter context.** The worker hands every adapter ONE synchronous callback, `guard()`: not stopped, lease still ours, binding active with the pinned owner/epoch (`bindingOk`, re-read from disk) and the claim token still on the record. Each adapter calls it immediately before its irreversible step and returns `{status: 'held'}` (definite refusal, nothing acted on) when it fails: `codex` right before `turn/start` (after the resume/idle awaits; the request is written to the pipe synchronously), `claude` before the spawn AND again right before the prompt is written to the child's stdin (after `onSpawn` persisted the pid record; a refusal kills the child), `session` right before the prompt file is published and again right before the delivery record the bridge turns into a pointer. The worker rolls a `held` result back in one fenced write (`binding_held_at_harness`: state `queued`, the dispatch attempt NOT counted, the previous `execSession` restored) and keeps its own pre-checks as a fast-fail, including one directly before `runTurn` that now sits after the processing-receipt emit and the status write. The contract shim builds the same `guard` from `ctx.holds()` (the delivery claim) and an optional `ctx.guard`, passes it into the wrapped adapter and maps `held` to a definite `accepted: false` (the intent is removed: nothing ran).
* **Shim: public `reconcile(M)` vs `submit(M)`.** The absence verdict of a reconcile that started before a submit took its reservation is compared against the EXACT intent it observed (compare-and-delete, never a blind delete); if a submit has taken the reservation (or completed) during the await, the answer is `unknown` (or `found` for a completed turn), never `absent`, and the new intent is untouched. A restart therefore reconciles (found) instead of running M again.
* **Falsy malformed records.** Existence is decided with an own-property check, never truthiness: `null`, `false`, `0` and `""` under a delivery key are EXISTING malformed records and raise `E_STATE_CORRUPT` from `durableSubmit`, `durableObserve` and the shim's state load (a malformed `turns`/`unresolved` entry), also for a plain `{load, save}` store.
* **Directory fsync after every rename.** `binding.json` / the index / profile files go through `writeAtomic` (temp fsync, rename, `fsyncDir(parent)`); profile publication fsyncs every directory of the staged tree, renames it, then fsyncs the profiles root. The bridge registry, delivery records, answer/prompt publication (`createOnceFile`) and the stale-answer quarantine rename do the same (`fsyncDir`/`writeFileDurable` from `lib/a2a-inbox.mjs`). A successful revoke therefore survives power loss; it can no longer come back as the previous ACTIVE binding.
* **`.closed` marker = closed everywhere.** `SessionAdapter.readAnswer` (hence `reconcile` and the answer wait) and `answerKind` treat the marker as a closed window even when an answer file exists under it (a briefly released then re-attached owner's answer is never sent after the window closed), not only `publishAnswerOnce`.
* **`a2a-session reply`: binding check inside the answer lock.** `publishAnswerOnce(file, project, content, check)` runs `check` (binding still active, same owner and epoch, session still the registered one) INSIDE the answer lock, adjacent to the create-once publish; a failed check prints the refusal, never `ok`.
* **Bridge `deliver`.** Interleaving test for the post-`sending` re-check. A crash between the `sending` stamp (attempt counted) and the re-check no longer keeps the counted attempt: the 90 s recovery of a `sending` record gives it back when the binding is not active at that moment (it only affects the retry budget; the pointer is idempotent).
* **Remaining windows, stated precisely.** (1) An adapter that does not call `guard()` (third-party or an older adapter) only has the worker's fast-fail checks: a revoke after them and before the irreversible call is not caught. (2) `guard()` is a check, not a lock: a process that is stopped (SIGSTOP, VM pause) in the instructions between the final `guard()` and the write/`turn/start` syscall, or a revoke that lands in that instant, still acts; no user-space ordering can close that, only the next check (recovery reconciles). (3) The contract library's claim is renewed by a heartbeat in the holder's own event loop: a holder that is SIGSTOPped for longer than the lease (another host) or `liveHolderStaleMs` (same host, pid alive) can lose its claim; when it resumes, `holds()`/`guard()` refuse before the irreversible call, but a holder stopped exactly between that check and the call is the same instant window as (2). (4) The processing receipt can already have been emitted for a dispatch that `guard()` then refuses (the peer sees `processing` and later the real receipt). (5) `fsyncDir` is best effort where the platform refuses directory fsync (EINVAL/EPERM/ENOTSUP).
* Tests: `test/a2a-adapter-contract.test.mjs` (R6-1 codex/claude/session/shim, R6-2, R6-3, R6-4, R6-c, R6-d), `test/a2a-worker.test.mjs` (R6-a, R6-1 claude/codex, stolen claim), `test/a2a-bridge-races.test.mjs` (R6-b). Unverified: real power-loss durability (only a static check that every rename is followed by `fsyncDir`); the session adapter's guard between its two checks against a real bridge.

## Review round 7 (implemented)

Root cause classes: (a) **two facts folded into one** (the window-closed marker vs the contents of the answer file) and (b) **a durability step after an action that already happened reported as the action's failure**.

* **Marker vs file contents.** `answerKind(file)` describes the FILE only (`none|answer|tombstone|stale|unreadable`); `answerWindowClosed(file)` is the marker. `ensureDelivery` reopens a closed window through `reopenAnswerWindow` (answer lock, fresh read): only a file whose JSON is a tombstone is unlinked; a provably previous owner's answer is MOVED to a `.stale-*` copy; a genuine, unparseable or unverifiable answer is never touched and the marker stays (the message stays closed and answered; `Bridge.deliver` keeps skipping it). The marker is removed only when nothing genuine remains under it.
* **Guard inside the delivery lock.** `ensureDelivery({..., guard})` evaluates `guard()` synchronously after the `d-<key>` lock is acquired, immediately before publishing; a refusal returns `{status: 'held'}` with nothing written. The session adapter maps a refusal, a lock-wait failure under a no-longer-active binding, and a delivery wait that ends under a non-active binding to `held`, never `failed` (which would mark the message permanently failed on a worker's last attempt).
* **Shim: one provision, one execution per session.** Provisioning is a single in-flight promise (two deliveries on a fresh shim create one native session UUID). An adapter that is not `async` (cannot queue) takes a FIFO session-wide execution slot: the second delivery waits, it never starts a second native turn in the same session. `async` pointer adapters (session) are not serialized.
* **One reference validator.** `isRef`/`refProblems` (non-empty string, at most 300 characters, no control characters) validate EVERY supplied `native_turn_ref`/`queue_receipt` in submit, status and reconcile results before anything is persisted, in durable records, and in the shim loader. The shim never persists a ref the loader would reject (falls back to the delivery ref).
* **Shim restoration.** `turns[M]` needs a valid `ref` and boolean flags/object `final`; an `unresolved` value is an intent object (with a well-formed `exec`) or the legacy bare `true`/non-empty string. Anything else, including `false`/`0`/`''`/`null`, is `E_STATE_CORRUPT`.
* **Directory fsync after the action.** `createOnceFileEx` / `publishAnswerOnceEx` return `durable:false` + `warning` when the fsync after `link()` fails (the file exists; a retry would otherwise say "already answered"); `a2a-session reply` prints it. Registry/delivery `rename` writes count a warning; `writeAtomic` returns `{durable}` and `IdentityStore` create/attach/release/revoke results carry `durable:false` + `warnings`; the claim file's link/unlink fsync can no longer strand a claim. Still fail-closed by design: the intent write before a harness call and the `a2a-inbox` ledger sites (the daemon retries from the spool).
* **Bridge give-back with a corrupt binding.** A corrupt binding (fail-closed as `revoked`) is labelled `binding_corrupt` (`bindingHold`), never confused with a real revoke; the semantics are explicit and tested: the delivery stays pending/held, nothing is sent, and an attempt counted for a pointer that may never have gone out is returned.
* Tests: `test/a2a-round8.test.mjs` (R8-1..R8-6), `test/a2a-bridge-races.test.mjs` (R8-7). Unverified: real EIO on a real filesystem (injected through `_setDirSyncForTest`), the `a2a-inbox` fsync sites.

## Review round 8 (implemented)

Root cause classes: (a) **a decision split across two locks or two call sites** (quarantine here, delivery restart there; guard checked before a second lock wait), (b) **a refusal path that keeps state meant for a dispatched attempt**, (c) **a construct without a shutdown/failure story** (shim queue, provisioning promise).

* **Durability is visible in the CLI.** `create|attach|fork|release|revoke` print `durable:false` and `warnings:[...]` in the JSON and a `WARNING ... NOT confirmed durable` line on stderr when a directory fsync failed AFTER the change was applied. The exit code stays 0 (the change is applied; a failing exit would invite a retry of an applied change). Warnings are reset at the start of every operation, so one that was noted by an operation that then threw never leaks into the next result.
* **One decision under the delivery lock AND the answer lock.** `SessionAdapter.runTurn` no longer quarantines on its own. `ensureDelivery` (lock order: `d-<key>`, then the answer lock; nothing takes them in the other order) re-checks `guard()` inside the answer lock immediately before any mutation, reopens the window (tombstone removed, previous owner's answer quarantined, marker released), and, if the window is then OPEN, restarts the delivery for the CURRENT owner. Delivery records carry an `owner` stamp (the active binding's native session at creation); a record stamped with another owner than the current active binding is restarted too, and `SessionAdapter.reconcile` reports `found:false, verified:true` for it (the pointer went to the previous owner's session, never to this one).
* **A genuine answer under a stale `.closed` marker is relayed.** When the answer's `owner` equals the current ACTIVE binding's session and its `epoch` is an integer between 1 and the binding's epoch, the requeue removes the marker (the worker closed the window on a view taken while the binding was released); otherwise the message stays closed. A previous owner's answer is still moved to a quarantine copy.
* **One predicate.** `answerStatus(file, project)` (`closed` = marker, `tombstone`, `answered`, `open`) is used by the adapter reader, the bridge's deliver/monitor/status. The bridge no longer points a session at a message whose window is closed by the marker. A `failed` record is restarted only while the window is open (a closed window refuses the reply anyway).
* **Top-level state shape.** A shim state / durable-submission state whose top level is not a plain object (array, `false`, `0`, `""`, a string) is `E_STATE_CORRUPT`; only `undefined`/`null` is absent. The shim state accepts exactly `identity, turns, unresolved, native_ref, session` with their types.
* **Shim intent hygiene.** A refusal or throw BEFORE the harness is invoked (claim lost / closed while the intent was recorded, or the intent persist failing) removes that exact intent (compare-and-delete), so a later submit does not reconcile a never-dispatched attempt forever. An adapter that returns no `status` is ambiguous (the harness was invoked) and nothing malformed is persisted.
* **Shim lifecycle.** `close()` sets a flag that is checked at submit start, after acquiring the execution slot, after provisioning and before the intent; queued waiters are rejected on close with a definite refusal (`shim_closed`), not executed. Provisioning starts on a microtask and clears itself from a `finally` that runs after the assignment, so a synchronous throw from `provision()` is not cached.
* **Accuracy.** A `held` after the delivery record exists says so (the record exists, a retry reuses it, the bridge may still point). The `fileState` directory fsync after the rename is FAIL-CLOSED on purpose (an intent whose durability is unproven is never followed by a harness call), unlike identity/answer files where the same failure is a warning.
* Tests: `test/a2a-round9.test.mjs` (R9-A..R9-J). Unverified: real EIO on a real filesystem; the lock order d-<key> -> answer lock against a second process under contention.

## Review round 9 (implemented)

Common root of the delivery findings (A-D): a delivery record could be mutated by a **stale actor** - a courier, a bridge pass or an observation of the previous owner - that looked at the state BEFORE a restart, reset or rebind. The fix is a **generation fence**:

* **`gen` (monotonic, per delivery record).** Created as 1; bumped by every restart/reset/owner change (`restartCycle`, used by `ensureDelivery` and `resetDelivery`); a restart also clears what the previous cycle observed (`sessionId`, `sessionName`, `sendingAt`) and re-stamps `owner` from the CURRENT active binding. Legacy records without `gen` read as 0.
* **Every writer is compare-and-set INSIDE the `d-<key>` lock** (`BridgeStore.casDelivery(key, expect, fn)`: a failing `expect` drops the write). The bridge's claim (pending -> sending) re-evaluates window status (answered/closed), inbox state and the binding from FRESH reads in the callback and only writes if the record is still `pending` with the generation it observed (B: a worker requeue that landed after the stale `closed` observation is never overwritten with `delivered`/`skipped_window_closed`). The `owner` is stamped there, from the binding at that moment (C), not only at creation. Completion/failure/retry writes require `(gen, state=sending, owner)`; a stale courier (A) changes nothing, and a completion that finds the binding moved to another owner re-queues the record instead of marking it delivered (the pointer went to the previous owner's session; pointers are idempotent, so a stale send is harmless).
* **Ownerless records (D).** Ownership evidence is `owner`, else the `sessionId` the pointer went to. `ensureDelivery` and `SessionAdapter.reconcile` treat a record whose evidence differs from the current binding's native session, or that has none (written before owner stamping), as NOT the current owner's: it restarts for the current owner (once - it is stamped then) and reconcile reports "not delivered".
* **One answer-validity predicate (F).** `answerValidity(project, answer)` = `valid` | `foreign` | `unverifiable`: under an active binding an answer is valid only with the current owner AND an integer epoch with `1 <= epoch <= binding.epoch`. `readAnswer`, `answerStatus`, `reconcile`, the bridge's skip/monitor, quarantine (`ownerMismatch` = `foreign`) and the marker release all use it, so an own-owner answer with epoch 99/0/none is not accepted, does not suppress the pointer, and is quarantined (the window reopens) instead of blocking the reply forever. (Round 8's test expecting such an answer to keep the marker was updated.)
* **Shim lifecycle (E).** The shim's `closed` state is part of the ONE `guard()` handed to every adapter. Codex/Claude already call `guard()` after their server-init/spawn awaits, immediately before `turn/start` / the stdin write, so a `close()` during delayed initialisation now makes that final check refuse.
* **`held` after publication (H).** The session adapter marks the late `held` (delivery record already exists) `ambiguous`; the shim keeps the intent unresolved and reports `ambiguous`, instead of "nothing ran".
* **Writers of a delivery record and their fence:** creation (`putDelivery`) is create-once (`gen` 1); `ensureDelivery`/`resetDelivery` run under `d-<key>` and bump `gen`; the bridge claim, hold, hold-after-persist, completion, failure/retry, recovery-from-sending and monitor writes are `casDelivery` on `gen` (+ `state`, + `owner` after the claim); the pruner re-reads and re-decides under the lock.
* Tests: `test/a2a-round10.test.mjs` (R10-A..H; all ten fail on the round-9 code). CI lists (`.github/workflows/ci.yml`, `test/ci-macos-emulation/run-ci.sh`) now include round8/9/10. Unverified: a real multi-process interleaving (the tests inject the restart at the lock boundary); a real `claude -p` courier outliving a rebind.

## Review round 10 (implemented)

Root of the round-10 findings: the `(gen, owner, state)` fence was not a unique per-ATTEMPT token (a recovery or a replacement bridge re-claimed the very same `gen`/`owner`, so a courier of the earlier attempt still passed), a pruned-and-recreated record restarted its generation namespace at 1, and some writers (answer-window close, prune, reopen, prompt write) sat outside the fence.

* **Fence = `(inc, gen, tok, owner)`** (`fenceOf` / `sameAttempt` / `sameCycle` / `sameGen` in `lib/a2a-bridge-lib.mjs`). `inc` is a random INCARNATION id minted when a record is created (it survives nothing a prune removes: a recreated record can never equal an old observation, whatever its `gen`); `gen` is the monotonic cycle (`restartCycle`); `tok` is a per-ATTEMPT claim token (monotonic `tokSeq` + random id) regenerated at EVERY transition into `pending` or `sending`: claim, recovery (`recovered_from_sending`), retry, hold-after-persist, owner-moved requeue, class fallback, restart. Courier/claim/monitor writers use `sameAttempt` (all four); answer-window waiters, which span several attempts, use `sameCycle` (`inc`, `gen`, `owner`).
* **Answer-window close carries the delivery.** `awaitAnswer` takes the cycle fence runTurn returned (a recovery wait snapshots the current record); `closeAnswerWindow(file, project, expect)` judges `expect()` UNDER the answer lock on a fresh read of the delivery record. A restarted/re-owned/recreated delivery (or a closed adapter) drops the close and the waiter throws `E_FENCE` (the worker discards it like a claim takeover). `SessionAdapter.close()` cancels every outstanding wait.
* **Every answer-file/marker/prompt mutation takes the answer lock AND a fence.** `quarantineStaleAnswer`, `publishAnswerOnce[Ex]`, `closeAnswerWindow`, `reopenAnswerWindow` now REQUIRE an `expect`/`check` function (TypeError otherwise). The reply CLI's check also re-reads the delivery under the lock (same `inc`/`gen`, no other owner). The prompt file is written by `ensureDelivery` inside `d-<key>` + answer lock after the guard (not by `runTurn` before the locks), and `prune` takes both locks, re-checks the SAME incarnation is still terminal/aged/inbox-terminal, deletes files first and the record last.
* **Crash-ordered restart.** `ensureDelivery` plans the reopen purely (`reopenLocked(..., dry)`), writes the restarted record FIRST and removes the tombstone/marker/quarantines AFTER. A crash in between leaves a `pending` record next to the old window state; the retry sees the window still reopenable and restarts again (pointer sent), never `dup` forever.
* **Worker: `held, ambiguous:true`** (binding changed while awaiting an already-published delivery) is no longer a definite refusal: no rollback, no dispatch-budget restore, no requeue until `reconcile` proves absence (found/completed -> reply, pending -> keep waiting, proven absent -> rollback, else `ambiguous`).
* **Null-owner completion.** A legacy (no-binding) send whose binding became active mid-flight is re-queued (`owner_moved_after_send`), not recorded as delivered. The unfenced, unused `resetDelivery` was removed; `updateDelivery` is a documented test-only seam (no production caller).

Writers and their fence (all in `lib/`; `d` = `d-<key>` lock, `A` = answer lock):

| Writer | Target | Locks | Fence |
|---|---|---|---|
| `putDelivery` (inside `ensureDelivery`) | delivery record (create) | d + A + guard x2 | create-once link; fresh `inc`, `gen` 1, fresh `tok`; owner = current active owner |
| `ensureDelivery` restart | delivery record | d + A + guard x2 | fresh read in both locks; `gen`+1, new `tok`; record written BEFORE window state is removed |
| bridge recovery `sending`->`pending` | delivery record | d (casDelivery) | state `sending` + `(inc,gen,tok,owner)` of the observation; mints new `tok` |
| bridge claim (`pending`->`sending` / skip / closed-msg / hold) | delivery record | d | state `pending` + `(inc,gen,tok,owner)` of the observation; mints new `tok`; stamps owner |
| `holdPending` | delivery record | d | state `pending` + `(inc,gen,tok,owner)` |
| hold-after-persist, completion (delivered / owner-moved requeue), failure/retry/failed | delivery record | d | state `sending` + the claim's `(inc,gen,tok,owner)`; completion also needs `ownerNow() === claim owner` (null included) |
| monitor `classChecked`, class fallback | delivery record | d | state `delivered` + `(inc,gen,tok,owner)` of the snapshot; fallback mints new `tok` |
| `prune` | record + prompt + answer + marker | d + A | same `inc`, terminal, aged, inbox terminal (re-read inside both locks) |
| `ensureDelivery` prompt write | `session-prompts/<id>.txt` | d + A + guard | create-once, after the guard, before the record is visible |
| reply CLI (`publishAnswerOnceEx`, incl. its quarantine) | answer file | A | `check()`: binding active + owner + epoch, registration, delivery `(inc,gen)` unchanged and no other owner; marker refuses |
| `closeAnswerWindow` (tombstone, marker, quarantine) | answer file / marker | A | `expect()`: delivery still `sameCycle(inc,gen,owner)` as waited on; adapter not closed |
| `reopenLocked` via `ensureDelivery` (tombstone/marker removal, quarantine) | answer file / marker | d + A + guard x2 | after the restarted record is durable; plan decided from the same fresh read |
| `reopenAnswerWindow`, `quarantineStaleAnswer` (exported, no production caller) | answer file | A | caller-supplied `expect` REQUIRED |

Tests: `test/a2a-round11.test.mjs` (R11-1, 2, 4..8) and R11-3 in `test/a2a-worker.test.mjs`; all fail on the round-10 code. CI lists include the new file. Unverified: a real multi-process crash (SIGKILL) between the two ensureDelivery steps (injected throw only); the reply CLI's new delivery check has no dedicated test.

## Review round 11 (implemented)

Root of the round-11 findings: (a) a reader-then-writer fence taken under ONE lock (the answer lock) was not atomic with transitions made under the OTHER (`d-<key>`: bridge completion owner-moved requeue, next claim), so owner/cycle could change between the check and the write; (b) window state (tombstone / `.closed` marker) was not tied to the delivery cycle it belongs to, so recovery of an interrupted reopen depended on crash ORDERING; (c) `E_FENCE` was conflated with an inbox-claim takeover.

* **One lock order: `d-<key>` THEN the answer lock** for every mutation of answer-window state (answer file, marker, tombstone, `.stale` copy, prompt file) and for `ensureDelivery` / close / publish / prune. EXCEPTIONS (exact list, see round 12): the bridge's delivery-record transitions use `casDelivery`, which takes `d-<key>` ONLY; the monitor's answer-state read and the status/doctor reads take NO lock. The worker's window close (`BridgeStore.closeWindow`) and the reply CLI's publish (`BridgeStore.publishAnswer`) now take both (through `withBoth`), re-validate the delivery CYCLE `(inc, gen, owner)` (reply: `check(rec)`) on a FRESH read under both, and only then write. Every mutator of answer-window state holds `d`, so a reader under `d` alone (the bridge claim, the monitor) sees a consistent view. The answer-lock-only primitives (`closeAnswerWindow`, `publishAnswerOnce[Ex]`, `reopenAnswerWindow`, `quarantineStaleAnswer`) stay exported as test/operator seams only; a test greps `lib/` for production callers.
* **Window state is stamped with its cycle.** A tombstone, `.closed` marker (and the quarantine copy's name: `.stale-<ts>-<rand>.<inc8>-g<gen>`) carries the `(inc, gen)` of the delivery record at the moment it was written. State whose stamp is OLDER than the current record (another incarnation, or a lower generation) belongs to a finished cycle and is STALE: `answerStatus` / `answerKind` / `answerWindowClosed` (given the record) ignore it (`SessionAdapter.readAnswer`, `reconcile`, the bridge claim, monitor, status), and every writer holding both locks (`ensureDelivery`, `closeWindow`, `publishAnswer`) removes it first. An interrupted reopen (restarted record durable, tombstone/marker still there) is therefore self-healing in ANY crash order: `Worker.recover()` -> `reconcile` sees an open window and a pending delivery -> re-dispatch -> `ensureDelivery` heals (status `dup`, no second restart). Unstamped (main-era) state is never stale and keeps the old behaviour (a still-reopenable window restarts again).
* **E_FENCE has two kinds.** The adapter's `delivery_superseded` error now carries `kind: 'delivery'`; the worker (`onWaitError`) drops the waiter only when the INBOX claim is really lost. If the claim is still ours (a main-era `sending` delivery re-owned without a new cycle, a class-fallback re-claim, a rebind restart) it reconciles the CURRENT delivery cycle: completed -> finish, pending -> re-watch, proven never pointed -> re-queue (same delivery record, no second pointer), otherwise `ambiguous` with a reason (`delivery_superseded_*`); bounded at 5 resumes. The message can no longer sit in `started` forever.
* The `ensureDelivery` comment that overstated crash recovery was rewritten to match.

Every writer of a delivery record, answer file, marker, tombstone, `.stale` copy or prompt file (`d` = `d-<key>`, `A` = answer lock; order is always d then A):

| Writer | Target | Lock order | Cycle fields re-validated under BOTH |
|---|---|---|---|
| `ensureDelivery` create (`putDelivery`) | delivery record | d -> A (+ guard in each) | create-once link; fresh `inc`, `gen` 1, `tok` |
| `ensureDelivery` restart | delivery record | d -> A | fresh read: `inc`, `gen`, `owner` evidence, state; stale window state healed first; `gen`+1, new `tok` |
| `ensureDelivery` heal / reopen | tombstone, marker, `.stale` | d -> A | record `(inc, gen)` vs the file's stamp; restarted record already durable |
| `ensureDelivery` prompt write | `session-prompts/<id>.txt` | d -> A | after the guard, create-once, before the record is visible |
| `BridgeStore.closeWindow` (adapter waiter) | tombstone, marker, `.stale` | d -> A | waiter's `sameCycle(inc, gen, owner)` on a fresh read; adapter not closed; tombstone/marker stamped with `(inc, gen)` |
| `BridgeStore.publishAnswer` (reply CLI) | answer file, `.stale` | d -> A | `check(rec)`: binding + owner/epoch + registration + `sameGen(inc, gen)` + no other owner; stale marker/tombstone healed; live marker refuses |
| `prune` | record, prompt, answer, marker | d -> A | same `inc` and `gen`, terminal state, aged, inbox terminal |
| bridge recovery `sending`->`pending`, claim, `holdPending`, hold-after-persist, completion, failure/retry, monitor `classChecked`, class fallback | delivery record | d (`casDelivery`); claim also READS window state, consistent because every window mutator holds d | state + `(inc, gen, tok, owner)` of the observation; completion also `ownerNow() === claim owner`; window status read with the claimed record (stale stamps ignored) |
| `updateDelivery` | delivery record | d | none: test seam, no production caller |
| `closeAnswerWindow`, `publishAnswerOnce[Ex]`, `reopenAnswerWindow`, `quarantineStaleAnswer` | answer-file state | A (primitives) | caller-supplied expect; test/operator seams, no production caller (grep test) |

Tests: `test/a2a-round12.test.mjs` (R12-1, 2, 3a-c, 5, siblings S1-S3), the R11-5b crash-ordering case now also runs through the real `Worker.recover()` (R12-2); the new tests that fail on the round-11 code are listed in the PR notes. Unverified: a real multi-process interleaving of the bridge and the waiter (the tests inject the competing transition from inside the critical section and assert it is blocked); SIGKILL crash points.

## Review round 12 (implemented)

Root of the round-12 findings: the reply CLI runs INSIDE the (sandboxed) session through its Bash tool, but the round-11 publish takes `d-<key>` under the bridge state dir (`~/.local/state/unicity-a2a-bridge`), which a Claude Code sandbox cannot write (the deployed `settings.local.json` enables `sandbox` + `autoAllowBashIfSandboxed`); `withLock` threw and every bridged reply was lost. Plus: lock timeouts were uncaught, a close-lock timeout left no evidence, a persistence failure while resuming stranded a message, and main-era records never got an `inc`.

* **The reply CLI needs write access ONLY inside the project.** It tries the locked publish; if the bridge locks cannot be created (`EACCES`/`EPERM`/`EROFS`/any non-timeout failure to create the lock, tagged `e.lockUnavailable` by `BridgeStore.withBoth`) it writes a create-once, 0600 `answer-request` (`<project>/.claude/agent/a2a/session-answer-requests/<id>.json`: the answer content, the observed owner/epoch/delivery fence/registration, a sha256) and exits 0 with `{"ok":true,"queued":true}` and a "queued" note on stderr. The UNSANDBOXED worker promotes it (`BridgeStore.promoteAnswerRequest`): under d-<key> then the answer lock with the SAME rule the CLI applies inline (`answerPublishable`: binding active + same owner/epoch, registration, delivery `(inc, gen)` and owner, inbox record NOT terminal/ambiguous, then the window checks inside `publishAnswer`), it publishes exactly once or REJECTS with a recorded reason (moved to `session-answer-requests/rejected/` with the reason, never published); the request is removed only after the outcome is durable. The answer wait polls it (and tries once more right before it would close the window, so a valid queued request is never lost to the timeout); the worker sweep rejects stale requests whose wait is gone. Read paths are read-only (`BridgeStore` creates its lock/lease `Inbox` lazily and tolerates unwritable existing dirs).
* **Busy is not failure.** A lock TIMEOUT in the CLI (now a 15 s wait, `A2A_SESSION_LOCK_WAIT_MS` to override) exits **5** with `{"ok":false,"busy":true,"retryAfterSec":5}` and a retry hint, nothing recorded. The worker's `guard` is handed `{inLock:true}` by `ensureDelivery` and then accepts a lease renewed within TTL/3 instead of taking the lease lock (up to 5 s) while d-<key> and the answer lock are held.
* **Resume with the REMAINING window budget** (`Worker.waitDeadline` / `remainingWindowMs`): a supersession resume no longer opens a fresh answer window (up to ~6x the budget). The `onWaitError` comment now says a class fallback does NOT supersede a cycle (`sameCycle` ignores `tok`); `read` judges "window ended" with `windowStatus` (a stale tombstone of an older cycle prints nothing).
* **Close-lock timeout leaves durable evidence.** When the waiter's close cannot take its locks it writes a create-once, cycle-stamped `<answer>.closing` marker (no lock needed) and retries once with a longer wait (a reply that won is used; otherwise the real tombstone replaces the marker). Every publisher (under both locks) refuses behind a live `.closing` marker (the CLI exits 3), `ensureDelivery` treats it like a closed window (restart), prune and heal remove it. The publish rule (`answerPublishable`) also requires the inbox record to be non-terminal, so a CLI blocked on stdin cannot ack a reply the worker already gave up on.
* **Persistence failure while resuming** (`Worker.resumeCurrentCycle`): the fence is kept, retries back off (250 ms doubling, 6 tries), then an explicit `ambiguous` (`resume_persist_failed_after_6_tries:...`) whose own write is retried until it lands; an owned record never has no waiter and no retry.
* **`inc` for main-era records:** `restartCycle` and every `casDelivery` write initialize a random `inc` when absent, so later windows are stamped and interrupted restarts heal.
* **Lock claims, exactly:** `ensureDelivery`, `closeWindow`, `publishAnswer`, `promoteAnswerRequest`, `prune` take `d-<key>` THEN the answer lock; the bridge's delivery-record transitions (`casDelivery`) take `d-<key>` ONLY; the bridge monitor's answer-state read and the CLI/doctor status reads hold NO lock (read-only, tolerate a torn read); `updateDelivery` is a test seam.
* Tests: `test/a2a-round13.test.mjs`. Unverified: a REAL sandboxed Claude Code session (the sandbox is simulated by an unwritable lock directory / `A2A_TEST_BRIDGE_LOCK_DENY`), and whether the sandbox can read the bridge dir at all (assumed readable; if not, `read`/`reply` cannot find the message and the operator must allow reading it). `a2a-bridge.sh register`/`unregister` ALSO write under the bridge dir and need the sandbox exemption (they are one-time operator actions, not part of the reply path).

## Review round 13 (implemented)

Findings concentrated in the answer-request queue. Decisions:

* **One decision point for publish vs close.** `BridgeStore.publishAnswer` stages its temp file (write + fsync) BEFORE taking d-<key> and the answer lock; under both it judges (`check`, window state, `.closing`, inbox state) and does the single create-once `link()`. A publisher that cannot get the locks publishes nothing. The closer (`SessionAdapter.awaitAnswer` -> `closeWindow`) concludes only UNDER the locks: when it cannot take them it writes a durable `.closing` marker (a failed marker write is logged), then retries with async sleeps until it holds the locks, the adapter closes, or `closeMaxWaitMs` (default 10 min) passes - only then `timeout` with "outcome UNKNOWN". "Published" and "closed/ambiguous" are therefore mutually exclusive.
* **Request files are untrusted input** (malformed, stale, forged by mistake, FIFO, symlink, huge, duplicated). Project write access is NOT a security boundary against a hostile same-user process: a hostile process can write the answer file or the delivery record directly; these rules only make accidents harmless. Read: lstat, `O_NOFOLLOW|O_NONBLOCK`, fstat of the descriptor, 128 KiB cap, bounded read. Non-regular / oversized entries are renamed into `rejected/` once (count-limited retries). The sweep reads at most 2000 directory entries and handles at most 32 requests / 250 ms per pass from a rotating start; after one lock-busy result the rest of the pass waits 100 ms per lock.
* **Answer validation** before publication: envelope, hash, `via` in {reply, ack}, plain-object answer with only `text/repliedAt/readAt/via/owner/epoch` (no tombstone), text <= 16000 (+ truncation marker), owner/epoch equal to `observed`; then `answerPublishable` compares observed with the current binding (`binding.id` = identity, owner, epoch), registration, delivery `(inc, gen)` and owner, and the inbox state.
* **Finalization by exact incarnation**: rename-to-claim, verify device/inode/size/mtime/bytes against the snapshot decided about; a different file (a replacement) is linked back. Archive names are `<id>.<hash16>.json` (create-once: no repeated archiving); `rejected/` is capped at 100 files / 4 MiB (oldest first, also by age with the delivery TTL). A request stays until the published answer is durable (`published-pending-durable`); a crash between publish and delete is recognised by the answer's hash and recorded as published.
* **CLI contract**: `status: published|queued` in the JSON (exit 0 for both); a doomed reply is refused before queueing (exit 3/4); `read` reports a queued and a rejected request; the worker logs every verdict.
* The lock-deny test seam is `test/lib/lock-deny-preload.mjs` (`node --import`), not an environment switch in production code. A caller-supplied remaining window is an upper bound (`min`).

State transitions of a request file:

| Transition | Lock | Single decision point | Failure behavior |
|---|---|---|---|
| created (CLI, sandbox) | none (create-once link in the project) | `link()` EEXIST = already queued (exit 4), after the read-only refusal checks | project dir unwritable: exit 1, nothing recorded |
| claimed/read (worker) | none (read-only, bounded) | `readBounded` verdict none/error/bad/ok | error: busy, retried; bad: quarantined once |
| validated | none | `validateRequest` (pure) then `answerPublishable` inside the locks | reject with reason |
| published | d-<key> then answer lock | `check` + window/closing checks + one `link()` under both | lock busy: request kept, retried; not durable: kept (`published-pending-durable`) |
| rejected | finalize: rename-to-claim (atomic) | incarnation verified, deterministic archive record written, then claim removed | failure counted, gives up quietly after 5; archive name makes repeats no-ops |
| deleted | rename-to-claim (atomic) | exact incarnation match; a replacement is linked back | crash leaves `.claim.*`, restored/archived by a later sweep |

Tests: `test/a2a-round14.test.mjs`. Unverified: a real sandboxed Claude Code session; a real multi-process stall of a publisher between its check and link (the lock-held cases model it).
