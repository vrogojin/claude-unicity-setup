# A2A proactive send (`a2a_send`): one route, one session, fail closed

Status: opt-in, default OFF. Nothing changes until the operator runs `a2a-proactive.sh allow`. Supported caller: Codex Desktop (`docs/codex-desktop-experimental.md`, steps 3a/3d, 6b, 6c); the Codex session harness is not supported (`allow` refuses it).
Schemas: `schemas/a2a-proactive-policy.schema.json` (the grant file), `schemas/a2a-proactive-intent.schema.json`.
This version is deliberately the smallest useful slice: ONE operator-configured route for ONE authenticated session. The tool interface (`a2a_send {route?, text, reply_to?}`) and the file format (`{v:2, grants:[...]}`) are the generic ones, so several routes, other sessions and hosts can follow without breaking either; they are not in this version (see the follow-up list at the end).

## What it is

An answer (`a2a_reply`) derives its target from the claimed message and exists only while that message is claimed. A proactive send lets the registered Codex Desktop session send a follow-up on its own, **only on the route the operator configured**: one peer, one thread, text only, a SHORT mandatory expiry (at most 8 h) and small caps. The model can name no peer, pubkey or thread. By default every call is shown to the operator for approval (prompt mode); an explicit, short, audited per-tool opt-in can make ONLY `a2a_send` click-free (below).

```
model --a2a_send{route?, text, reply_to?}--> MCP server (surface "send", approval "prompt")  key-free, network-free
          authenticates the caller, resolves the route, validates the grant, audits, writes ONE create-once INTENT
                                    --> worker (ProactiveSendConsumer)                  holds the key of ITS identity only
          re-checks the grant, screens key material and content, stamps `materializing`, svc.createMessage(...) = a normal signed thread message
                                    --> existing outbox pump                            publish-time grant check, guard, recipient check, binding gate, relay_accepted, receipts
```

## Modules

| File | Role |
|---|---|
| `lib/a2a-proactive.mjs` | grant + tool contract shared by the front end, the worker and the CLI: `PROACTIVE_TOOLS`, strict grant/file validation (own keys, file mode and owner, no symlink, exactly one grant; fail closed), `resolveRoute`, `grantStatus`, `unattendedState`, `effectiveLimits`, `textProblem` |
| `lib/a2a-proactive-store.mjs` | intents (`scanIntents` with unreadable accounting, `writeIntent` through `openSafeDir`/`stageFile`), `submitIntent`, THE budget helper `budgetState`, the append-only audit log, `deliveryStage`, retention, `proactiveHealth` |
| `lib/a2a-proactive-cli.mjs` + `claude_conf/hooks/a2a-proactive.sh` | the ONLY writer of the grant file: `allow`, `show`, `revoke`, `status`, `audit`, `reset-budget`, `resolve`, `unattended-on`, `unattended-off`; every mutation under the `proactive-policy` lock, reading the current file inside it |
| `lib/a2a-mcp-send.mjs` | tool handlers (`a2a_send`, `a2a_send_status`); routed from `lib/a2a-mcp.mjs` (`--surface`) |
| `lib/a2a-proactive-worker.mjs` | `ProactiveSendConsumer`, `secretInText`, `driveProactive` (re-exports the gate) |
| `lib/a2a-proactive-gate.mjs` | LEAF module: `grantProblemFor`, `publishCheck` (the publish-time authorization, called by the worker pump and by `sendOutboxIds`, i.e. `a2a-thread.sh resend`) |

## The grant (`.claude/agent/a2a-proactive.json`, 0600, `{ "v": 2, "grants": [ one grant ] }`)

Written only by the operator CLI; the MCP server and the worker open it read-only. Missing, unreadable, symlinked, writable by group/others, owned by another user, malformed, with an unknown key, or not exactly one grant means **no grant** (fail closed).
Fields: `grantId`, `route` (opaque, random), `label`, `enabled`, `self`, `bindingId`, `peer`, `tid`, `caller {harness: codex-desktop, threadId}`, `limits {maxChars 1000, perHour 3, perDay 8, minIntervalSec 60, maxUnanswered 1}` (bounds 2000/6/12/3600/2), `expiresAt` (MANDATORY, at most 8 h after creation), `createdAt`, `createdBy`, optional `budgetResetAt`, `revokedAt`, `unattended`.
`allow --peer P --thread T --expires <=8h --yes` refuses unless: threads are enabled, the peer is authorized with `chat`, the thread exists locally with exactly two participants (this identity and the peer), the Desktop thread bound to this identity is the native owner of the active binding, and no live grant exists. It prints the grant id and the ROUTE; give the session only the route (it may omit it: there is one).
`revoke --grant G --yes` writes a tombstone; it takes effect on the next call, the worker refuses its queued intents and the pump holds its materialized-but-unpublished messages. A new `allow` after a revoke or an expiry creates a new grant with a NEW route.
One MCP instance serves ONE session (its own project / identity root): the intent store, budget, audit log and signing identity of different sessions are separate by construction.

## Tool contract

* `a2a_send {route?, text, reply_to?}`: `route` is the opaque route id (optional: one route exists); unknown, malformed and another session's route are the same answer "no such route for this session"; a revoked or expired route answers "closed". `text` 1..`maxChars` (over the cap is refused, never truncated), plain text, no control or bidi characters, no lone surrogate, no `a2a-attachments` fence. `reply_to` (8..64 hex) must name exactly one message of the route's conversation; without it the message continues the conversation from its current frontier. Annotations: `readOnlyHint:false, destructiveHint:false, idempotentHint:false, openWorldHint:true`.
* `a2a_send_status {send_id}` (answer surface, read-only, listed only while a grant file exists): stages, never text.
* Result JSON `{ok, send_id, state: queued|relay_accepted|receipt_received|processing|reply_received|held|refused|publish_failed, route, tid, mid, left}`. Errors: code 2 refused, 3 closed or expired, 4 duplicate (one send per turn), 5 busy (retry the same call), 6 UNCERTAIN (recorded; do not call again; use the status tool).
* Surfaces: `a2a-mcp.mjs --surface send` serves ONLY `a2a_send`; the default surface refuses it as an unknown tool.
* The caller is identified by the harness-written `_meta["x-codex-turn-metadata"]` thread and turn ids (never an argument or env var).

## Enforcement

MCP server (all before anything is written): the caller from `_meta` authenticates against the grant (`grant.caller.threadId`, the thread bound to the grant's identity, `ownerGate` + `sendGate` + `bindingId`); no grant authenticates: the generic refusal "a2a_send is not available for this session" (no oracle) -> route -> grant `ok` (enabled, unexpired, unattended window not expired) -> the turn may not be answering a peer message (it touched a pointer, OR any pointer in this thread is still unread: an adapter-started pointer turn that has not called `a2a_read` yet cannot be told from an operator turn; fail closed on an unreadable state directory) -> syntactic content checks -> `reply_to` -> budget, accounting completeness and one-send-per-turn under one lock -> audit line -> create-once intent.
`maxUnanswered` is measured against the LOCAL delivery time of peer messages this host actually delivered, never the peer's own `ts`. If ANY intent record cannot be read the accounting is incomplete and admission is refused (a damaged file is not absence).
Worker, per intent: the grant the intent was admitted under (`grantProblemFor`: still present, enabled, unexpired, same peer / thread / caller / identity), binding pin, recipient authorized by the uncached registry, thread has exactly {self, peer}, `re` in the thread -> key-material screen (`secret_material`) -> outbound content guard (async) -> under `pi-<sendId>`: the authority AGAIN (a revoke or rebind during the guard wait wins and no outbox record is created), stamp, `createMessage`, stamp. It signs only as the identity of its own project. The worker is authoritative for where a message goes and what it may contain; the budget, one-send-per-turn and the caller's identity are the front end's.
Publish time. Every message a proactive intent produced carries PROVENANCE `{proactive: {sendId, grantId}}`: `createMessage` writes it into the recoverable manifest BEFORE any outbox record can be claimable and copies it into the outbox record of the user message, healed ones included, so the decision never depends on a lookup that a crash can leave empty. Derived records carry none (merge messages the thread service adds when the frontier is wide, which hold no user text; the re-created record of an already delivered message, whose bytes were published before): see TECH-DEBT. `publishCheck` decides from the record: no provenance = not ours (allowed); provenance whose intent is missing, unreadable, unreconciled (`materializing`), closed (`refused` / `held`, e.g. dismissed), or names another message HOLDS the record (`proactive_intent_unknown|unreadable`, `proactive_unreconciled`, `proactive_intent_closed`, `proactive_intent_mismatch`); a revoked, removed, disabled, expired or replaced grant, a changed binding (`proactive_policy_changed`, `proactive_<binding reason>`), or an earlier UNCONFIRMED attempt (`proactive_outcome_unknown`) holds it too, each with a `cancelled` audit line. The check runs on EVERY publish path: the worker pump (before the claim, again on the CLAIMED record read fresh, and before every relay attempt through the relay gate) and `sendOutboxIds` (the thread CLI's `resend`, the same three points). The remaining window is the relay call itself, a few milliseconds after the last gate; a revoke cannot recall bytes already handed to the relay.

## Fail closed on ambiguity (never a second message)

`createMessage` persists the recoverable outbound manifest, then the message file, then the outbox record; a crash or an error can leave any prefix, and the thread service's heal may restore a message later. So the intent is stamped `materializing` durably BEFORE `createMessage`, and an intent in that state is **never touched again** by the worker: no retry, no second `createMessage`, no adoption by guessing, no matter what evidence exists or cannot be read (crash between the stamp and the end, an error from `createMessage`, unreadable records). It waits for MANUAL reconciliation: doctor `proactive_intent_manual_reconcile`; the operator inspects the thread (`a2a-thread.sh show|pending`) and ends it with `a2a-proactive.sh resolve --send-id X --dismiss --yes` (nothing was sent; it never will be) or `--adopt <full mid> --yes` (the message exists in the thread store: the normal outbox tracks and delivers it). Errors thrown before anything is persisted (`bad_text`, `bad_re`, ...) end the intent as `refused`.
The same rule holds after materialization: a message whose first publication did not end in a confirmed `relay_accepted` (outcome unknown, rejected, a claim that died) is HELD at the next publish check for the operator, never retried automatically. "Never retried" holds ACROSS claims; inside ONE claim a proactive record makes at most one UNKNOWN-outcome relay attempt (`singleAttempt`: no fallback to the next relay after an unknown outcome; an explicit rejection may still try the next relay, which is certain not to have delivered). A crash that leaves a healed record behind (manifest persisted, intent not finished) cannot publish: the record carries provenance and its intent is `materializing`, so the pump HOLDS it (`proactive_unreconciled`). `resolve --adopt <full mid>` (which requires the record's provenance to name this intent) marks the intent materialized AND re-arms that held record to `pending`, still behind the publish check (a dead grant or an unconfirmed earlier attempt holds it again); `resolve --dismiss` leaves it held for good. A record held for `proactive_policy_changed` or `proactive_outcome_unknown` is not re-armed by anything here: the tool will not publish it, and the operator may send a fresh message instead. Crash-point tests pump the healed record after revoke, expiry and dismiss at every point.

## Audit and retention

`proactive/audit.jsonl` is append-only: one line per `allow`, `intent`, refusal, `materialized`, `ambiguous`, `held`, `refused`, `cancelled`, `resolve`, `revoke`, `reset_budget`, `unattended_on/off`, each with the `grantId`. It holds hashes and lengths, never message text, except for an unattended window opened with `--log-text`. A policy change whose audit line cannot be written is not applied; an intent whose audit line cannot be written is not recorded.
The text of a FINISHED intent (refused, held, or materialized and already published) is redacted after `A2A_RETENTION_DAYS` (default 30; the skeleton stays for the budget windows) and the skeleton is removed after twice that; an intent whose message is not yet delivered is never touched, and the directory is opened through the safe-directory primitive first (a symlinked `proactive/` is refused, nothing is read or deleted through it).

## Unattended window (explicit per-tool opt-in, short, audited)

`a2a-proactive.sh unattended-on --expires <=8h [--per-hour N --per-day N --max-unanswered N --max-chars N] [--log-text] --workspace DIR --yes`: the expiry is mandatory (no default, at most 8 h, never beyond the grant), the caps are tighter than any normal grant (defaults 3/h, 8/day, 1 unanswered, 1000 chars; bounds 6/12/2/2000), still the ONE bound chat, peer and thread, text only. `a2a-desktop-cli.mjs mcp-config --send-only --unattended --write` then emits, only while the live unattended grant exists, the documented per-tool key `[mcp_servers.<name>_send.tools.a2a_send] approval_mode = "approve"` (the entry's own default stays `prompt`); it is never emitted for the answer entry or the global user config. `user-mcp-check --workspace` and the doctor (`proactive_unattended_entry`, via the recorded `--workspace`) reject an approve-mode `a2a_send` that is not backed by a LIVE unattended grant, any other per-tool table, and a `--surface send` server under a name not ending in `_send`. `--workspace` (the Desktop project folder) is mandatory and is KEPT on the grant after the window ends; `mcp-config --unattended` emits ONLY into that recorded workspace (another folder is refused), and `unattended-on --workspace B` is refused while the recorded workspace A still holds a problem (it is never switched away from). When the window expires the grant is CLOSED (the server cannot see the entry's approval mode). `unattended-off --yes` is REFUSED, and so is a new `allow`, while that config still holds the approve table (or any form the checker cannot read): the operator removes the table first, so the grant never reopens click-free; the doctor keeps checking the recorded workspace. The checker is a line-based reader, not a TOML parser: dotted or inline `tools` keys, root-level dotted overrides and unreadable forms are REJECTED (fail closed); any other sub-table of a send server (a parent `tools` table, `env`, array tables) is rejected too; a send surface in a multi-line `args` array under another name is recognized, one hidden behind a wrapper command (`sh -c "node a2a-mcp.mjs --surface send"`) or any other indirection is NOT (it is inside limitation 11).

## Failure table

| Situation | Behaviour |
|---|---|
| model or Codex retries the call | same turn and text: same `send_id`, the existing state; different text: refused (4) |
| MCP crash after the intent link | the intent is durable; the worker sends it once; the status tool tells the truth |
| worker down | the intent waits; doctor `proactive_intent_waiting` after 5 min; nothing lost or duplicated |
| crash / error while `materializing` | held for MANUAL reconciliation (previous section) |
| relay outcome unknown | the record is held at the next publish check; the operator decides; no automatic retry |
| guard quarantine | `held`; a held intent is never retried, the model may send a new one |
| grant revoked / expired / binding changed in flight | before creation: `held`/`refused`, no outbox record; after materialization: the pump holds the record at publish time |

## Threat model

Assets: the identity key, local files, operator intent, the peer's trust in our identity. Adversaries: (a) the allowed peer, (b) a third party whose text reaches the model (peer-relayed text, web pages, repo files), (c) another session or a local same-user process (it can already run `a2a-send.mjs --operator`; `_meta` is forgeable by it, the same accepted limit as `a2a_reply`).
Primary scenario: prompt injection in text read via `a2a_read` makes the model call `a2a_send`. The attacker **cannot**: choose another recipient or thread, cc, reach a group, start a thread, send a legacy DM (a route fixes both; the worker re-checks them); attach or fetch files; use or reveal the key; bypass the content guard (worker and pump); exceed the caps or send twice in a turn; send from a turn that may be answering a peer message; reach the tool through the auto-approve entry.
Residual: at most `perDay` messages of at most `maxChars` to a peer the operator already trusts with `chat` in that conversation, for at most 8 h. Exfiltration of model-visible context to that peer is possible if the operator approves without reading, and in an unattended window it needs no approval at all (bounded by the tighter caps, the short expiry, the guard and the key screen); injected text persists in the Desktop thread history. Per-call approval is consent and visibility, **not** a security boundary: the server cannot see whether approval happened.

## Limitations (exact list)

1. Codex Desktop honouring `default_tools_approval_mode = "prompt"` on every call, and not persisting "always allow", is unverified on the pinned build (runbook 3d is a STOP gate).
2. The per-tool key `approval_mode = "approve"` is accepted by CLI 0.174.0-alpha.17, but whether the Desktop RUNTIME honours it, and whether a running thread reloads it, is unverified (runbook 6c is a STOP gate).
3. ONE route for ONE session in this version; several routes, several callers and other hosts are a follow-up. Only Codex Desktop is a supported caller.
4. The harness `_meta` is forgeable by a local same-user process (same accepted limit as `a2a_reply`).
5. The publish check is repeated before the claim, after the claim and before every relay attempt, but a revoke that lands in the few milliseconds between the last gate and the relay call cannot recall bytes already handed to the relay. A revoke before the claim, during the guard wait, or between the checks is caught.
6. The turn rule is conservative: any unread pointer in the thread closes `a2a_send` (a HELD pointer blocks sends until the operator releases it).
7. The content guard can be disabled or fail-open by configuration, and the key screen is not general secret detection; neither prevents exfiltration of model-visible context to the allowed peer.
8. An ambiguous outcome is never resolved automatically. A crash or a `createMessage` error leaves the intent `materializing`: `resolve --dismiss` (never sent) or `resolve --adopt <mid>` (marks the intent materialized and, when the pump already holds the healed record as `proactive_unreconciled`, re-arms it behind the publish check; if the pump holds the record only after that read, or the process dies between the two writes, the record stays held and no public verb releases it: the tool never publishes it and the operator sends a fresh message; see TECH-DEBT). A message whose publication is unconfirmed (relay outcome unknown) is held for good: the tool never publishes it again, the operator checks the relay and may send a fresh message. That is the price of never sending twice.
9. An expired unattended window closes the grant until `unattended-off`.
10. The audit log is append-only by convention (a same-user process can edit it); it is evidence, not a tamper-proof ledger.
11. The checker is a line-based reader, not a TOML parser: it rejects forms it cannot read, but it does not see a send surface behind a wrapper command (`sh -c ...`) or other indirection. A model that can edit `<workspace>/.codex/config.toml` can flip approval AND can add an arbitrary MCP server command (executed with host privileges, outside the caps, peer and thread of this grant). That follows from the project-local config design of the Desktop adapter (#123), not from `a2a_send`; whether the pinned Desktop protects that file or gates such launches is UNVERIFIED. The doctor and `user-mcp-check` detect an approve-mode entry (and reject forms they cannot read) afterwards; they do not prevent the edit and are not a sandbox.
12. Not in this version (follow-up branch `feat/a2a-proactive-grants`): multiple grants / routes and their UX, automatic crash-recovery reconciliation, per-caller route scoping inside one file, shared MCP hosting, other harnesses.

## Operator verbs

```bash
bash .claude/hooks/a2a-proactive.sh allow --peer <hex|npub|name> --thread <tid|prefix> --expires 2h [--label L] [--per-hour N] [--per-day N] [--max-chars N] [--min-interval-sec N] [--max-unanswered N] --yes
bash .claude/hooks/a2a-proactive.sh show | status [--send-id X] | audit | reset-budget --yes | revoke --grant G --yes
bash .claude/hooks/a2a-proactive.sh resolve --send-id X (--dismiss | --adopt <mid>) --yes
bash .claude/hooks/a2a-proactive.sh unattended-on --expires 2h [--per-hour N ...] [--log-text] [--workspace DIR] --yes | unattended-off --yes
node lib/a2a-desktop-cli.mjs mcp-config --project "$P" --workspace "$DW" --server-name "$MCP_NAME" --with-send --write                # step 3a: both entries
node lib/a2a-desktop-cli.mjs mcp-config --project "$P" --workspace "$DW" --server-name "$MCP_NAME" --send-only --unattended --write # step 6c: ONLY the per-tool table
node lib/a2a-desktop-cli.mjs user-mcp-check --project "$P" --workspace "$DW"      # fails on any *_send entry that is not prompt mode (or approve without a live unattended grant)
```
`--grant` takes the grant id or a unique prefix and is optional while one grant exists (`revoke` always names what it ends).

## Private state on Windows (the ACL gate)

"Private state" means the policy file and the directories holding intents, audit and the Desktop state are writable only by the operator. On POSIX that is mode/owner (`mode & 0o022`, uid). On native Windows a checkout under the user home usually INHERITS Modify for other groups (a sandbox group, another SID), so the mode rule says nothing there; `lib/a2a-private-state.mjs` (`privateStateProblem`, the ONE implementation for both) reads the ACL instead and refuses unless every principal holding write / modify / full / delete / change-permission rights (inherited included) is the current user, SYSTEM (`S-1-5-18`) or Administrators (`S-1-5-32-544`), and the owner is one of those. The ACL is read as SDDL through PowerShell `Get-Acl` (SIDs and right bits only, nothing localized); if PowerShell fails, `icacls <path>` is parsed (right flags are language independent; principal names are trusted only when equal to the `whoami` name, `SYSTEM`, or a known spelling of Administrators: an unknown name is refused, not guessed, and `icacls` does not show the owner, so that fallback cannot check it). Any query error, an unparsable ACL, a missing DACL or an unknown right is a refusal. DENY entries are ignored (they never widen access). Results from the real OS are cached for 15 s (PowerShell start-up is slow; injected checks are not).

Where it applies: `readPolicyFile` (a failing ACL makes the policy "corrupt": `a2a_send` is refused, fail closed), `allow` and `unattended-on` (refused with exit 4), `a2a-desktop-cli mcp-config --unattended` (no approve-mode block is emitted), and the doctor finding `proactive_private_state`. On Windows the checked paths are the agent dir, the policy file, the inbox root, `proactive/` and the Desktop `stateDir`; on POSIX only the policy file.

```bash
bash .claude/hooks/a2a-proactive.sh doctor-acl     # read-only; exit 0 = private; exit 4 + the command to run when not
```
We NEVER change an ACL or an OS setting: the verb only PRINTS the command, which the operator runs themselves in a Windows terminal (SIDs, so it works in any language):
```
icacls "<dir>" /inheritance:r /grant:r "*<YOUR-USER-SID>:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"
```
(`/inheritance:r` removes the inherited Modify of the sandbox group; the three grants leave you, SYSTEM and Administrators with full control. Your SID: `whoami /user`.) Verify with `doctor-acl` again, and `icacls "<dir>"` should list only those three. Caveat: a Desktop sandbox that runs as another account then cannot write the directory; give it access deliberately outside this directory, never inside it.

## Doctor

A `proactive_grant` note (status, peer, thread, expiry, unattended window) and the findings `proactive_policy_expired`, `proactive_policy_invalid`, `proactive_unattended_expired`, `proactive_unattended_entry`, `proactive_intent_unreadable`, `proactive_intent_waiting` (unconsumed for 5 min), `proactive_intent_manual_reconcile` (any intent left `materializing`), `proactive_send_held`, `proactive_private_state` (the ACL / mode gate above).
