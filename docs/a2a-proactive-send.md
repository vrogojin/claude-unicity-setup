# A2A proactive send (`a2a_send`): operator-managed grants, opaque routes

Status: opt-in, default OFF. Nothing changes until the operator runs `a2a-proactive.sh allow`. Supported caller: Codex Desktop (`docs/codex-desktop-experimental.md`, steps 3a/3d, 6b, 6c); the Codex session harness is not supported (`allow` refuses it).
Contract "A2A proactive send contract v2". Schemas: `schemas/a2a-proactive-policy.schema.json` (the grant set), `schemas/a2a-proactive-intent.schema.json`.

## What it is

An answer (`a2a_reply`) derives its target from the claimed message and exists only while that message is claimed. A proactive send lets a registered session send a follow-up on its own, **only on a ROUTE the operator
configured for that session**. The operator manages a SET of independent GRANTS; a grant is keyed by (authenticated caller session, peer, conversation) and carries its own id, opaque route id, expiry, caps, optional
unattended window, audit trail and revocation. The model sees ONE generic tool and the route ids of its OWN grants; it can name no peer, pubkey or thread. Every call is shown to the operator for approval (or, in an
explicit short per-grant unattended window, not).

```
model --a2a_send{route?, text, reply_to?}--> MCP server (surface "send", approval "prompt")  key-free, network-free, ONE instance per session
          authenticates the caller, resolves the route among THAT caller's grants, validates the grant, audits, writes ONE create-once INTENT
                                    --> worker (ProactiveSendConsumer)                  holds the key of ITS identity only
          re-checks the grant, screens key material and content, records the signed id, svc.createMessage(...) = a normal signed thread message
                                    --> existing outbox pump                            publish-time grant check, guard, recipient check, binding gate, relay_accepted, receipts
```

## Modules

| File | Role |
|---|---|
| `lib/a2a-proactive.mjs` | grant set + tool contract shared by every front end, the worker and the CLI: `PROACTIVE_TOOLS`, strict grant/file validation (own keys, unique ids and routes, file mode and owner, no symlink; fail closed; a v1 single-policy file reads as one grant), `resolveRoute`, `grantStatus`, `unattendedState`, `effectiveLimits`, `textProblem` |
| `lib/a2a-proactive-store.mjs` | intents (`scanIntents` with unreadable accounting, `writeIntent` through `openSafeDir`/`stageFile`), `submitIntent`, THE budget helper `budgetState` (per grant), the append-only audit log, `deliveryStage`, retention, `proactiveHealth` |
| `lib/a2a-proactive-cli.mjs` + `claude_conf/hooks/a2a-proactive.sh` | the ONLY writer of the grant file: `allow`, `show`, `revoke`, `status`, `audit`, `reset-budget`, `unattended-on`, `unattended-off`, each acting on ONE grant (`--grant`); every mutation under the `proactive-policy` lock, reading the current file inside it |
| `lib/a2a-mcp-send.mjs` | tool handlers (`a2a_send`, `a2a_send_status`); routed from `lib/a2a-mcp.mjs` (`--surface`) |
| `lib/a2a-proactive-worker.mjs` | `ProactiveSendConsumer`, `grantProblemFor` / `publishCheck` (the pump calls it before it claims a record), `secretInText`, `driveProactive` |

## Grants (`.claude/agent/a2a-proactive.json`, 0600, `{ "v": 2, "grants": [...] }`)

Written only by the operator CLI; the MCP server and the worker open it read-only. Missing, unreadable, symlinked, writable by group/others, owned by another user, malformed, with an unknown key, a duplicate grant id or route, or more than 16 grants means **no grants** (fail closed).
A grant: `grantId`, `route` (opaque, random, per grant), `label`, `enabled`, `self`, `bindingId`, `peer`, `tid`, `caller {harness: codex-desktop, threadId}`, `limits {maxChars 4000, perHour 6, perDay 24, minIntervalSec 60, maxUnanswered 2}`, `expiresAt` (default 7d, max 30d), `createdAt`, `createdBy`, optional `budgetResetAt`, `revokedAt`, `unattended`.
`allow` adds ONE grant and refuses unless: threads are enabled, the peer is authorized with `chat`, the thread exists locally with exactly two participants (this identity and the peer), the Desktop thread bound to this identity is the native owner of the active binding, no live grant for the same (session, peer, thread) exists, and the session has no unattended window. It prints the grant id and the ROUTE; give the session only the route.
`revoke --grant G` writes a tombstone for that grant only (`--all` for every grant); the others are untouched. A revoked grant takes effect on the next call, the worker refuses its queued intents and the pump holds its materialized-but-unpublished messages.
A v1 file (one policy) is read as one grant (`grantId` = its `policyId`, a derived stable route, label `legacy`) and is rewritten as v2 by the first mutation.
Each MCP instance serves ONE session (its own project / identity root); several Codex sessions talking to the same agent each have their own project, grant file, intent store, budgets, audit log and signing identity. Within a file a route resolves only for the caller it belongs to; sharing one MCP process between sessions is not supported (it would need verified per-call caller isolation).

## Tool contract

* `a2a_send {route?, text, reply_to?}`: `route` is an opaque route id of THIS caller (optional only while it has exactly one live grant; several live grants and no route is refused and lists the caller's own routes); unknown, malformed, wrong-session and replayed routes are the same answer "no such route for this session"; a revoked or expired route is found by its owner and answers "closed". `text` 1..`maxChars` (over the cap is refused, never truncated), plain text, no control or bidi characters, no lone surrogate, no `a2a-attachments` fence. `reply_to` (8..64 hex) must name exactly one message of the route's conversation; without it the message continues the conversation from its current frontier. Annotations: `readOnlyHint:false, destructiveHint:false, idempotentHint:false, openWorldHint:true`.
* `a2a_send_status {send_id}` (answer surface, read-only, listed only while a grant file exists): stages, never text; only for intents of the caller's own grants.
* Result JSON `{ok, send_id, state: queued|relay_accepted|receipt_received|processing|reply_received|held|refused|publish_failed, route, tid, mid, left}`. Errors: code 2 refused, 3 closed or expired, 4 duplicate (one send per turn per grant), 5 busy (retry the same call), 6 UNCERTAIN (recorded; do not call again; use the status tool).
* Surfaces: `a2a-mcp.mjs --surface send` serves ONLY `a2a_send`; the default surface refuses it as an unknown tool.
* Caller identification is per harness: Codex Desktop uses the harness-written `_meta["x-codex-turn-metadata"]` thread and turn ids (never an argument or env var). A harness that cannot supply a trustworthy caller identity has no grants.

## Enforcement

MCP server (all before anything is written): the caller from `_meta` is authenticated per grant (`grant.caller.threadId` equals it, it is the thread bound to the grant's identity, `ownerGate` + `sendGate` + the grant's `bindingId`); only grants that authenticate enter the caller's set (no grant authenticates: the generic refusal "a2a_send is not available for this session", no oracle) -> route resolution inside that set -> grant `ok` (enabled, unexpired, its unattended window not expired) -> the caller's other grants are not closed by an unattended window -> the turn may not be answering a peer message (it touched a pointer, OR any pointer in this thread is still unread: an adapter-started pointer turn that has not called `a2a_read` yet cannot be told from an operator turn; fail closed on an unreadable state directory) -> syntactic content checks -> `reply_to` -> that grant's budget, accounting completeness and one-send-per-turn under the grant's lock -> audit line -> create-once intent.
`maxUnanswered` is measured against the LOCAL delivery time of messages from the peer that this host actually delivered, never the peer's own `ts`. Caps in force are the grant's, and while ITS unattended window is open the tighter of both. If ANY intent record cannot be read the accounting is incomplete and admission is refused (a damaged file is not absence).
Worker, per intent: the grant the intent was admitted under (`grantProblemFor`: still present, enabled, unexpired, same peer / thread / caller / identity, not closed by an unattended window of its caller), binding pin, recipient authorized by the uncached registry, thread has exactly {self, peer}, `re` in the thread -> key-material screen (`secret_material`) -> outbound content guard (async) -> under `pi-<sendId>`: the authority AGAIN (a revoke or rebind during the guard wait wins and no outbox record is created), reconcile, stamp, `createMessage`, stamp. It signs only as the identity of its own project (`grant.self` must equal it). The worker is authoritative for where a message goes and what it may contain; the budget, one-send-per-turn and the caller's identity are the front end's.
Publish time: the pump calls `publishCheck` before it claims a proactive message, on the first attempt, on every RETRY of the same record and after a worker RESTART: a grant revoked, replaced, removed, disabled or expired (or a binding that changed) since materialization HOLDS the record (`proactive_policy_changed` / `proactive_<binding reason>`) and writes a `cancelled` audit line. A record the pump has already claimed is inside its relay call and is not recalled.
Intent states: `intent`, `materializing`, `materialized`, `held` (terminal), `refused` (terminal). Transient causes keep the intent and retry every 30 s; a create that keeps failing is refused after 5 attempts (or at once for a permanent error such as `bad_text`).

## Never two messages for one intent (recovery)

`createMessage` persists the recoverable outbound manifest, then the message file, then the outbox record; a crash can leave any prefix, and the thread service's heal restores a message from its manifest later. So the signed message id is written into the intent durably (`onBuilt`) BEFORE anything of the message is persisted. Recovery reconciles that id under the intent lock: a manifest, a message file or an outbox record for it is evidence of the first attempt and is adopted; evidence that cannot be read is UNRESOLVED (the intent waits visibly, doctor `proactive_intent_stuck`, nothing is created); only a recorded id with no evidence at all, or an aborted manifest, allows a new creation. Crash-point tests cover every step.

## Audit and retention

`proactive/audit.jsonl` is append-only, one line per `allow`, `intent`, refusal, `materialized`, `held`, `refused`, `cancelled`, `revoke`, `reset_budget`, `unattended_on/off`, each carrying the `grantId`. It holds hashes and lengths, never message text, except for an unattended window opened with `--log-text`. A policy change whose audit line cannot be written is not applied; an intent whose audit line cannot be written is not recorded.
The text of a finished intent is redacted after `A2A_RETENTION_DAYS` (default 30; the skeleton stays for the budget windows) and the skeleton is removed after twice that. Intent files are parsed once per change (cached).

## Unattended window (opt-in, per grant, short)

`a2a-proactive.sh unattended-on --grant G --expires <=8h [--per-hour N --per-day N --max-unanswered N --max-chars N] [--log-text] [--workspace DIR] --yes`: the expiry is mandatory (no default, at most 8 h, never beyond the grant), the caps are tighter than any normal grant (defaults 3/h, 8/day, 1 unanswered, 1000 chars), still ONE bound chat, ONE peer, ONE thread, text only. `mcp-config --send-only --unattended` then emits, only while some grant has a live window, the documented per-tool key `[mcp_servers.<name>_send.tools.a2a_send] approval_mode = "approve"`; the entry's own default stays `prompt`; it is never emitted for the answer entry or the global user config.
The approval mode is per TOOL per ENTRY, not per grant: while any grant of a session carries an unattended section (live, or expired until `unattended-off`) that session's OTHER grants are CLOSED (they would run click-free too), `unattended-on` refuses while the session has other live prompt-mode grants, and `allow` refuses to add a prompt-mode grant to such a session.
`user-mcp-check --workspace` and the doctor (`proactive_unattended_entry`, via the recorded `--workspace`) reject an approve-mode `a2a_send` that is not backed by a LIVE unattended grant, any other per-tool table, and a `--surface send` server under a name not ending in `_send`. When a window expires its grant is closed until `unattended-off --grant G --yes`.

## Failure table (never blind resend)

| Situation | Behaviour |
|---|---|
| model or Codex retries the call | same turn, route and text: same `send_id`, the existing state; different text: refused (4) |
| MCP crash after the intent link | the intent is durable; the worker sends it once; the status tool tells the truth |
| worker down | the intent waits; doctor `proactive_intent_waiting` after 5 min; nothing lost or duplicated |
| worker crash during `materializing` | reconcile by the recorded id (previous section) |
| relay down or no OK | the pump retries the SAME signed message (same mid), re-checking the grant each time; ledger `publish_failed outcome:unknown`; the consumer never creates a second one |
| guard quarantine | `held`; a held intent is never retried, the model may send a new one |
| grant revoked / expired / removed / binding changed in flight | before creation: `held`/`refused`, no outbox record; after materialization: the pump holds the record at publish time (first attempt, retry, restart) |

## Threat model

Assets: the identity key, local files, operator intent, peers' trust in our identity. Adversaries: (a) the allowed peers, (b) a third party whose text reaches the model (peer-relayed text, web pages, repo files), (c) another session or a local same-user process (a local process can already run `a2a-send.mjs --operator`; `_meta` is forgeable by it, the same accepted limit as `a2a_reply`).
Primary scenario: prompt injection in text read via `a2a_read` makes the model call `a2a_send`. The attacker **cannot**: choose another recipient or thread, cc, reach a group, start a thread, send a legacy DM (a route fixes both; the worker re-checks them); use another session's route; attach or fetch files; use or reveal the key; bypass the content guard (worker and pump); exceed a grant's caps or send twice in a turn on one grant; send from a turn that may be answering a peer message; reach the tool through the auto-approve entry.
Residual: per grant, at most `perDay` messages of at most `maxChars` to a peer the operator already trusts with `chat` in that conversation; a model holding several routes can use each of them. Exfiltration of model-visible context to those peers is possible if the operator approves without reading, and in an unattended window it needs no approval at all (bounded by the tighter caps, the short expiry, the guard and the key screen); injected text persists in the Desktop thread history. Per-call approval is consent and visibility, **not** a security boundary: the server cannot see whether approval happened.

## Limitations (exact list)

1. Codex Desktop honouring `default_tools_approval_mode = "prompt"` on every call, and not persisting "always allow", is unverified on the pinned build (runbook 3d is a STOP gate).
2. The per-tool key `approval_mode = "approve"` is accepted by CLI 0.174.0-alpha.17, but whether the Desktop RUNTIME honours it, and whether a running thread reloads it, is unverified (runbook 6c is a STOP gate).
3. Only Codex Desktop is a supported caller; the Codex session harness is refused until it has tests. Other harnesses must declare how their caller is identified before they can hold a grant.
4. One MCP instance serves one session. A shared multi-session process is not supported; the route model would need verified per-call caller isolation first.
5. The harness `_meta` is forgeable by a local same-user process (same accepted limit as `a2a_reply`).
6. A revoke is not instantaneous for a record the pump has already claimed (the relay call is in flight); the check runs before the claim.
7. The turn rule is conservative: any unread pointer in the thread closes `a2a_send` (a HELD pointer blocks sends until the operator releases it).
8. The content guard can be disabled or fail-open by configuration, and the key screen is not general secret detection; neither prevents exfiltration of model-visible context to an allowed peer.
9. An unattended window affects the whole session (per-tool approval is per entry): its other grants are closed while it exists, and an expired window closes its grant until `unattended-off`.
10. The audit log is append-only by convention (a same-user process can edit it); it is evidence, not a tamper-proof ledger.
11. A workspace-write model can edit `<workspace>/.codex/config.toml` unless Codex protects it; the doctor and `user-mcp-check` detect an approve-mode entry afterwards, they do not prevent the edit.
12. At most 16 grants per file; the file is per project, so a session with a different identity is configured in its own project.

## Operator verbs

```bash
bash .claude/hooks/a2a-proactive.sh allow --peer <hex|npub|name> --thread <tid|prefix> [--label L] [--caller-thread <uuid>] [--per-hour N] [--per-day N] [--max-chars N] [--min-interval-sec N] [--max-unanswered N] [--expires 7d] --yes
bash .claude/hooks/a2a-proactive.sh show [--grant G] | status [--grant G] [--send-id X] | audit [--grant G] | reset-budget --grant G --yes | revoke (--grant G | --all) --yes
bash .claude/hooks/a2a-proactive.sh unattended-on --grant G --expires 2h [--per-hour N ...] [--log-text] [--workspace DIR] --yes | unattended-off --grant G --yes
node lib/a2a-desktop-cli.mjs mcp-config --project "$P" --workspace "$DW" --server-name "$MCP_NAME" --with-send --write                # step 3a: both entries
node lib/a2a-desktop-cli.mjs mcp-config --project "$P" --workspace "$DW" --server-name "$MCP_NAME" --send-only --unattended --write # step 6c: ONLY the per-tool table
node lib/a2a-desktop-cli.mjs user-mcp-check --project "$P" --workspace "$DW"      # fails on any *_send entry that is not prompt mode (or approve without a live unattended grant)
```
`--grant` takes the grant id or a unique prefix and may be omitted only while exactly one grant exists (`revoke` always names what it ends).

## Doctor

One `proactive_grant` note per grant (status, peer, thread, expiry, unattended window) and the findings `proactive_policy_expired`, `proactive_policy_invalid`, `proactive_unattended_expired`, `proactive_unattended_entry`, `proactive_intent_unreadable`, `proactive_intent_waiting` (unconsumed for 5 min), `proactive_intent_stuck` (materializing for 5 min), `proactive_send_held`.
