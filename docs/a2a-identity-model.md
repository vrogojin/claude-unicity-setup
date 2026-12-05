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
submit({ identity, message_ref, prompt_ref })   -> { accepted: bool, native_turn_ref?, ambiguous?: bool }
status({ native_turn_ref })                      -> started | running | completed | failed | unknown
reconcile({ identity, message_ref })             -> found(native_turn_ref) | absent | unknown
capabilities()                                   -> { wake_loaded, wake_busy, wake_unloaded, wake_app_closed } (each: yes|queue_only|no)
```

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
a2a.sh identity show|list|release|revoke|root
```
Layout: `~/.unicity-a2a/identities/<id8>/.claude/agent/{identity,config,daemon,a2a-wake,binding}.json` plus `a2a/` (0700/0600; `A2A_IDENTITY_ROOT` overrides);
`.claude/hooks` is a symlink to the deployed hooks. `binding.json` is authoritative; `index.json` is a derived host-wide cache. `epoch` in the binding is the fencing
counter (every change is a compare-and-set under one serialized lock, `Inbox.withLock`). `--register` runs `a2a-bridge.mjs register --project <state_root>` for
claude-interactive; headless/Codex profiles enable the worker with `CLAUDE_PROJECT_DIR=<state_root> a2a-wake.sh enable`.
The bridge skips a profile whose binding is not `active` and holds deliveries whose binding `native_ref` differs from the registered session.
Limits: same-OS-user file permissions separate sessions, not hostile local processes; a new profile starts with an EMPTY peer registry (authorize peers per profile).

## Adapter contract (implemented)

`lib/a2a-adapter-contract.mjs` is the executable form of section 4: validators (`validateSubmitResult`, `validateStatusResult`, `validateReconcileResult`,
`validateCapabilities`, `validateAdapter`), the retry policy `submitWithReconcile`, and `legacyShim(adapter, {readFile, markerFor})` that exposes the existing
claude/codex/session adapters through it. Documented deviations/additions: `status` also has `queued` (accepted, not yet started: a queue id is not a wake);
`submit` may return `busy:true` for a definite refusal; `status.detail` carries `approval_wait` / `needs_approval`; `reconcile` returns `{result: found|absent|unknown}`.
Build a new adapter against `test/lib/fake-adapter-harness.mjs` (options: busy, approvalWait, outage, ambiguousSubmit, ambiguousOnce, duplicateDelivery, idempotent,
startDelayMs, turnMs, blindReconcile) and `test/a2a-adapter-contract.test.mjs`.
Ledger: `adapter_accepted` and `peer_receipt` are MILESTONES in `lib/a2a-inbox.mjs` (`MILESTONES`): stamped like stages (`stages[name]`, an event) but they never change
`state`, so old ledgers and old code are unaffected. Follow-up: the worker does not stamp them yet (legacy adapters report accepted == started), and the receipt
handler does not stamp `peer_receipt` yet; both are one-line `ib.stage(id, name)` calls once an adapter reports them.

## Isolation tests (implemented)

* `node test/a2a-identity-cli.test.mjs` - profile/binding commands (17 checks, hermetic).
* `node test/a2a-identity.test.mjs` - two profiles on one host, real daemons and real DMs over `test/lib/mini-relay.mjs`, real wake workers on the fake claude harness:
  a DM to A wakes only A; resume keeps the ID; fork gets a new ID and the original binding is untouched; a session cannot resolve/read/release another identity (same
  answer as an unknown id); a replayed relay backlog starts one turn; a restart with pending messages resumes without cross-routing; revoked, mismatched and unknown
  bindings are held by the bridge and never delivered to another session.
* `node test/a2a-identity-live.mjs [--count N]` - LIVE gate (exit 3 if the relay or sphere-sdk is unavailable): two disposable profiles in a temp dir on
  `wss://nostr-relay.testnet.unicity.network`, N (default 2, max 5) messages A to B plus one B to A; checks exactly-once receipt and no cross-delivery; deletes everything.
Not covered by the hermetic tests: a real interactive Claude session registered under a profile (`--register`) and the real courier path (use `test/a2a-bridge-live.mjs` with a profile state root).
