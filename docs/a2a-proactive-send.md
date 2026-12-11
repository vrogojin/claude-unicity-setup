# A2A proactive send (`a2a_send`): one peer, one thread, operator-fixed

Status: opt-in, default OFF. Nothing changes until the operator runs `a2a-proactive.sh allow`. First target: Codex Desktop (`docs/codex-desktop-experimental.md`, steps 3d and 6b).
Design: contract "A2A proactive send contract v1". Schemas: `schemas/a2a-proactive-policy.schema.json`, `schemas/a2a-proactive-intent.schema.json`.

## What it is

An answer (`a2a_reply`) only exists while a peer message is claimed. A proactive send lets a registered Codex thread send a follow-up on its own, **to the one peer and the one thread the
operator configured**, with every call shown to the operator for approval. The model never names a recipient or a thread.

```
model --a2a_send{text, reply_to?}--> MCP server (surface "send", approval "prompt")      key-free, network-free
          validates caller + policy + budget, writes ONE create-once INTENT
                                    --> worker (ProactiveSendConsumer)                  holds the key
          re-checks everything, screens key material and content, svc.createMessage(...) = a normal signed thread message
                                    --> existing outbox pump                            guard, recipient check, binding gate, relay_accepted, receipts
```

## Modules

| File | Role |
|---|---|
| `lib/a2a-proactive.mjs` | contract core shared by every front end and the worker: policy read/validate (read-only, fail closed), tool descriptors (`PROACTIVE_TOOLS`), `submitIntent` (budget + idempotency + create-once under `Inbox.withLock('proactive-budget')`), intent store, `deliveryStage`, `proactiveHealth` (doctor) |
| `lib/a2a-proactive-cli.mjs` + `claude_conf/hooks/a2a-proactive.sh` | the ONLY writer of the policy: `allow`, `show`, `revoke`, `status`, `reset-budget` |
| `lib/a2a-mcp-send.mjs` | tool handlers (`a2a_send`, `a2a_send_status`); routed from `lib/a2a-mcp.mjs` (`--surface`) |
| `lib/a2a-proactive-worker.mjs` | `ProactiveSendConsumer` (intent -> signed message), `secretInText`, `driveProactive` (the one call `Worker.threadTick` makes) |

## Policy (`.claude/agent/a2a-proactive.json`, 0600)

Written only by `a2a-proactive.sh allow ... --yes`; the MCP server and the worker open it read-only. Missing, unreadable, symlinked, malformed, or with an unknown key means **no policy** (fail closed).
Fields: `policyId`, `enabled`, `self`, `bindingId`, `peer`, `tid`, `caller {harness, threadId}`, `limits {maxChars 4000, perHour 6, perDay 24, minIntervalSec 60, maxUnanswered 2}`, `expiresAt` (default 7d, max 30d), `createdAt`, `createdBy`, optional `budgetResetAt`, `revokedAt`.
`allow` refuses unless: threads are enabled, the peer is authorized with `chat`, the thread exists locally with exactly two participants (this identity and the peer), a Codex thread is bound to this identity (Desktop: `codexDesktop.bindings`; Codex session: the bridge registration) and is the native owner of the active binding.
Re-running `allow` replaces the policy with a new `policyId` (a fresh budget). `revoke --yes` writes a tombstone (`enabled:false`); it takes effect on the next call and the worker refuses queued intents.

## Tool contract

* `a2a_send {text, reply_to?}`: `text` 1..`maxChars` (over the cap is refused, never truncated), plain text, no control characters other than `\n` `\t`, no `a2a-attachments` fence. `reply_to` (8..64 hex) must name exactly one message of the configured thread; default is the worker's frontier. Annotations: `readOnlyHint:false, destructiveHint:false, idempotentHint:false, openWorldHint:true` (idempotent is deliberately not claimed: some clients relax approval for idempotent tools).
* `a2a_send_status {send_id}` (answer surface, read-only, listed only while a policy file exists): stages, never text.
* Result JSON `{ok, send_id, state: queued|relay_accepted|receipt_received|processing|reply_received|held|refused|publish_failed, tid, mid, left}`. Errors: code 2 refused, 3 closed or expired, 4 duplicate (one send per turn), 5 busy (retry the same call), 6 UNCERTAIN (recorded; do not call again; use the status tool).
* Surfaces: `a2a-mcp.mjs --surface send` serves ONLY `a2a_send`; the default surface refuses it as an unknown tool, so the auto-approve entry cannot reach it.

## Enforcement order

MCP server (all before anything is written): caller from the harness `_meta` equals `policy.caller.threadId` and is still the bound thread -> `ownerGate` + `sendGate` + policy `bindingId` -> policy enabled and unexpired -> the turn holds **no claim** (Desktop: `turnTouched`; Codex session: a delivery with `readTurnId`) -> syntactic content checks -> `reply_to` -> budget and one-send-per-turn under one lock -> create-once intent.
All caller failures are the one generic text "a2a_send is not available for this session" (no oracle).
Worker (authoritative), per intent: policy unchanged (else `refused policy_changed`, nothing signed) -> binding pin -> recipient authorized (uncached registry) -> thread participants exactly {self, peer} and `re` in the thread -> key-material screen (`refused secret_material`: private-key hex, a scalar deriving our public key, `nsec1...`, PEM) -> outbound content guard -> under `pi-<sendId>`: stamp `materializing`, `createMessage`, stamp `materialized`.
Intent states: `intent`, `materializing`, `materialized`, `held` (terminal: quarantine, recipient, binding), `refused` (terminal). Guard, registry or signing outage keep the intent and retry every 30 s.

## Failure table (never blind resend)

| Situation | Behaviour |
|---|---|
| model or Codex retries the call | same turn and text: same `send_id`, the existing state; different text: refused (4) |
| MCP crash after the intent link | the intent is durable; the worker sends it once; the status tool tells the truth |
| worker down | the intent waits; doctor `proactive_intent_waiting` after 5 min; nothing lost or duplicated |
| worker crash during `materializing` | the next tick adopts our own message in the thread newer than the stamp with the same text hash (never one another intent owns); none found: created once (createMessage persists message and outbox before it returns) |
| relay down or no OK | the pump retries the SAME signed message (same mid); ledger `publish_failed outcome:unknown`; the consumer never creates a second one |
| guard quarantine | `held`; release only with `a2a-thread.sh release <id> --reviewed` for an already-created message; a held intent is never retried, the model may send a new one |
| binding changed in flight | `binding_held` (intent) or the pump's `releaseForBinding` (message) |
| policy revoked after the intent, before materialization | `refused policy_changed`; after materialization the message is an ordinary outbox record (hold it with `a2a-thread.sh`) |

## Threat model

Assets: the identity key, local files, operator intent, peers' trust in our identity. Adversaries: (a) the allowed peer, (b) a third party whose text reaches the model (peer-relayed text, web pages, repo files), (c) a local same-user process (out of scope: it can already run `a2a-send.mjs --operator`; the same accepted limit as `a2a_reply`, `_meta` is forgeable by it).
Primary scenario: prompt injection in text read via `a2a_read` makes the model call `a2a_send`. The attacker **cannot**: choose another recipient or thread, cc, reach a group, start a thread, send a legacy DM (not parameters; re-checked by the worker); attach or fetch files; use or reveal the key (the MCP process never loads it; the worker screens key material); bypass the content guard (worker and pump, independent of the model); exceed the caps or send twice in a turn; send from the turn that read the injection (claim refusal); reach the tool through the auto-approve entry (surface split).
Residual: at most `perDay` messages of at most `maxChars` to the peer the operator already trusts with `chat` in that thread, each shown in an approval prompt. Exfiltration of model-visible context to that peer is possible if the operator approves without reading; injected text persists in the Desktop thread history, so a later turn can still be steered. Controls that actually bound the damage, in order: fixed recipient and thread (policy, re-checked in the worker) > rate and length caps, one send per turn, `maxUnanswered` > guard and key screen > per-call approval (consent and visibility, **not** a security boundary: the server cannot see whether approval happened) > claimed-turn refusal > 7 day expiry. Refusal texts never contain peer-controlled text; status never includes message text. The intent file keeps the text in the local 0600 state directory (like the outbound ledger's `sent`).

## Operator verbs

```bash
bash .claude/hooks/a2a-proactive.sh allow --peer <hex|npub|name> --thread <tid|prefix> [--caller-thread <uuid>] [--per-hour N] [--per-day N] [--max-chars N] [--min-interval-sec N] [--max-unanswered N] [--expires 7d] --yes
bash .claude/hooks/a2a-proactive.sh show | status [--send-id X] | reset-budget --yes | revoke --yes
node lib/a2a-desktop-cli.mjs mcp-config --project "$P" --workspace "$DW" --server-name "$MCP_NAME" --send-only --write   # appends the prompt-mode <name>_send entry (Desktop)
node lib/a2a-desktop-cli.mjs user-mcp-check --workspace "$DW"                                                      # fails on any *_send entry that is not prompt mode
```

## Doctor

`proactive_policy_expired`, `proactive_policy_invalid`, `proactive_intent_waiting` (an intent unconsumed for 5 min), `proactive_send_held`, plus a `proactive_policy` note.

## Not verified hermetically

Whether Codex Desktop really prompts for **every** `a2a_send` call in `prompt` mode, and whether it records a persistent "always allow", is unverified on the pinned build: the server cannot see approval. The runbook's step 3d is a hard STOP gate. Vendor-neutral front ends (Claude Code, AstraOS) write the same intent through `submitIntent`; only the Codex `_meta` caller authentication exists today.
