# A2A bridge — waking *interactive* Claude Code sessions from remote peers

Status: implemented on `feat/a2a-wake-adapters`; hermetic suite and live gate in
[`a2a-bridge-evidence/`](a2a-bridge-evidence/README.md). Builds on [`a2a-wake.md`](a2a-wake.md) (durable spool, ledger,
worker, outbox) and changes none of its authorization rules.

## What it does

An authorized remote peer (another host, Claude or Codex) sends a signed DM. The recipient's **interactive Claude Code
session** — the one you are typing in, even when idle — is woken, reads the message, answers, and the answer travels back
as a correlated, relay-confirmed reply. No keystroke injection, no polling, no email bridge.

There is **one bridge per host**. The first session that sets up A2A starts it; later sessions find it and register.

```
 remote peer ──signed DM──▶ relay ──▶ ┌─────────────── bridge (1 per host) ──────────────┐
                                      │ supervises, per registered session:               │
                                      │   sphere-daemon  (relay → fsync'd spool)          │
                                      │   a2a-worker     (authz re-check, outbox, receipts)│
                                      │ delivery queue ──▶ courier turn ──▶ SendMessage   │
                                      └──────────────────────────────┬─────────────────────┘
                                                                     │ pointer (id + commands, no text)
                                       interactive session ◀─────────┘   Claude Code cross-session messaging
                                         │ a2a-session.mjs read <id>      (peer text, fenced as UNTRUSTED)
                                         │ a2a-session.mjs reply <id>     (create-once answer file)
                                         ▼
                                       worker ──outbox──▶ relay-confirmed a2a.reply (stable id) ──▶ peer
```

## Why a "courier" turn exists

Claude Code offers **no supported way for a non-model process to deliver into, or wake, a session** (cross-session
messaging is a model tool; the inbox socket is documented only for a session's own children). So the bridge does the one
thing that is supported: a throw-away headless turn whose only job is a single `SendMessage` call.

| Property | Value |
|---|---|
| Command | `claude -p --model haiku --no-session-persistence --setting-sources project --strict-mcp-config --tools SendMessage --permission-mode <by receiver class>` |
| History | none (`--no-session-persistence`); cwd is an empty private dir |
| Tools | exactly one: `SendMessage` |
| Sees | routing metadata only: the target session name and a pointer made of **locally-derived tokens** (8 hex of the sender's public key, the message id, fixed command text). Never message text, never a peer-claimed name/intro. |
| Verified | the tool call is compared **verbatim** (`to`, `message`) and its result must say `success:true`; any deviation or extra tool call is a terminal failure (not retried) |
| Stopped | as soon as the verified result is seen (no closing "DONE" turn, ≈2.5 s saved) |
| Cost | ≈ $0.001 and ≈3–4 s per message |

The pointer is **at-least-once** (an uncertain courier result is retried); the **reply is exactly-once** (the answer file is
created with `O_EXCL`, and the outbox id is a hash of the message id).

## Receiver class: why `auto`

Claude Code **holds** a cross-session message for approval when the sender's and receiver's permission *classes*
(bypass vs prompting) differ, and exposes no way to read the receiver's class. The courier must therefore match it
(measured: a bypass courier did not wake a prompting session; a default-mode courier did).

`register --receiver-class auto` (default) *learns* it from evidence. While the class is unknown, every pointer goes out through
**both** couriers at once (a `prompting`-class and a `bypass`-class one); Claude Code holds the one that does not match. Each
pointer carries a class tag (`id <20hex>.p` / `.b`); when the session runs `a2a-session.mjs read <id>.<tag>`, the tag it copied
tells the bridge which pointer it actually saw, and that class is remembered (and survives re-registration). From then on only
that class is used. If a learned class stops working (e.g. the session restarted in the other mode) and the session is idle, one
fallback to the other class is sent after `readGraceSec` (default 8 s) and the evidence updates the memory. A busy session never
triggers a fallback. Pin it with `--receiver-class bypass|prompting` to skip learning — and the one stray approval dialog the
held pointer of the unmatched class can raise the first time.
`bypass` here means the *courier* runs in bypassPermissions with the single `SendMessage` tool — that is the user-accepted
posture for this feature; nothing else in the stack is widened.

## State and recovery

Per message the existing ledger applies (`received → classified → queued → leased → dispatched → started → finished →
reply_queued → replied`, plus `skipped/failed/ambiguous/needs_approval/...`). The bridge adds a **delivery record**
(`<bridge>/deliveries/<msgId>.<pubkey16>.json`: `pending → sending → delivered | failed`).

| Failure | Outcome |
|---|---|
| Bridge restarts mid-send (`sending`) | recovered after 90 s → re-sent (pointer idempotent); worker keeps waiting meanwhile |
| Worker restarts after the pointer landed | `reconcile` → *pending*: keeps waiting for the answer; **no second pointer** |
| Session not running / replaced / name ambiguous | message stays **queued** (durable, nothing sent); delivered when the session registers again |
| Courier refuses/crashes/times out | retry with backoff (2,5,15,60,120 s), then `failed`; a worker retry resets it |
| Courier alters the message / extra tool call | **terminal** `failed`, visible, never retried |
| Session never answers | answer window (default 900 s) closes with an **atomic tombstone** → `ambiguous` (visible, never re-run); a late `reply` exits 3 and says so. **One exception to "published and ambiguous never coexist":** if the closer cannot take the delivery/answer locks for `closeMaxWaitMs` (default 10 min; a holder that long is dead), the turn ends `timeout` without them and the message becomes `ambiguous` ("outcome UNKNOWN"); a publisher stuck behind the same dead holder could in principle still publish later. See `docs/a2a-identity-model.md` round 14. |
| Session answers twice | second `reply` exits 4; one outbox reply |
| Authorization revoked between intake and dispatch | `skipped`, no pointer |
| Unregister | wake disabled, registry entry removed, queued → ordinary work items; nothing deleted |
| Bridge killed hard | children keep running (they are self-contained); a new bridge's duplicates exit on the existing lease/pidfile and back off. Pointers/replies are unaffected |

One unanswered message does **not** block the queue: pointers go out as messages arrive (`maxInFlight`, default 5, per session;
the rest wait durably queued and the sender still gets its receipt). Answers may arrive in any order.

## Security model

* **Authorization is unchanged**: `classify-inbound.sh` + the project's default-deny registry decide; the worker re-checks
  at dispatch; destructive capabilities still go to the owner-confirmed legacy path.
* **Peer text never enters the courier or the pointer** (tested: a hostile body, a hostile name made of plain words, and
  metacharacters). The text exists only in the session-readable prompt file, fenced as untrusted, served by `read`.
* **Caller identity**: `read/reply/ack` identify the caller from Claude Code's own `CLAUDE_CODE_MESSAGING_SOCKET` →
  session metadata → `sessionId`, which must equal the registered session **and** the one the pointer was sent to. Any
  other caller gets the same "no such message" as for a nonexistent id (no oracle). Messages are only visible to the
  session they were delivered to — a prompt-injected *other* session cannot read or forge them.
* **The answer never goes through a shell string**: the pointer/prompt tell the session to use a quoted heredoc /
  `--text-file`, because a peer's text may be quoted in the answer.
* **Display-name addressing** (the only addressing `SendMessage` offers): the bridge refuses to send when two live sessions
  share the name, re-validates the session id right before sending, and checks pid reuse via the sessionId.
* **Keys do not move.** The registry holds no key material. Each project's own daemon/worker reads its own
  `identity.json`. "Delegation to the bridge" means the bridge starts, restarts and supervises those processes.
* **Bridge, courier and children do not inherit the registering session's identity** (messaging socket/token/session id
  are stripped).
* Logs hold ids, states and timings — no bodies. State dirs are 0700, files 0600.
* Stored prompts/answers of finished deliveries are pruned after `deliveryTtlDays` (default 7).

## Operate

```bash
# inside the interactive session that should be woken (also available as the /a2a-bridge skill)
bash .claude/hooks/a2a-bridge.sh register              # finds/starts the bridge, registers THIS session for this project's identity
bash .claude/hooks/a2a-bridge.sh register --receiver-class bypass   # pin the class (skips learning)
bash .claude/hooks/a2a-bridge.sh status [--json]       # exit 0 ok / 4 degraded / 3 down; flags pointer_not_read, session_not_running
bash .claude/hooks/a2a-bridge.sh install-unit          # systemd --user: start at boot/login (needs linger); `start` is the portable form
bash .claude/hooks/a2a-bridge.sh unregister            # roll this agent back to manual processing (queue preserved)
```

Re-run `register` whenever the session is restarted (new session id). One session per pubkey; `--takeover` moves it.
`register` refuses to replace an already-configured claude/codex wake worker unless `--replace`.

Config: `<bridge>/bridge.json` — `{courier:{model,bypassMode,promptingMode,timeoutSec}, readGraceSec, concurrency,
maxDeliveryAttempts, backoffSec, deliveryTtlDays}`; per-agent `a2a-wake.json` → `bridge:{answerTimeoutSec, deliveryTimeoutSec,
maxInFlight}`. Bridge dir: `~/.local/state/unicity-a2a-bridge` (override `A2A_BRIDGE_DIR`).

### Upgrade / rollback
Upgrade: follow [`a2a-upgrade.md`](a2a-upgrade.md) (snapshot, stop the bridge/daemons/workers, pull, `setup.sh`, verify, restart) — do not just merge and re-run `setup.sh` on a live host — then `register` from each session. Existing
`a2a-wake.sh` claude/codex workers are untouched. Rollback per agent: `unregister`. Rollback entirely: `a2a-bridge.sh stop`
(+ `uninstall-unit`); registrations and queued work remain on disk.

## Tests

```bash
node test/a2a-bridge.test.mjs                 # hermetic: fake courier, simulated session through the REAL a2a-session CLI
node test/a2a-bridge-live.mjs --count 20      # LIVE: real relay, real bridge/daemon/worker, real courier, disposable idle Claude session
node test/a2a-bridge-live.mjs --count 8 --receiver-mode bypassPermissions   # live class learning
```

## Sandbox: the session CLI never needs a write outside the project

The deployed `settings.local.json` enables the Claude Code sandbox (`autoAllowBashIfSandboxed`), and the pointer tells the SESSION to run `a2a-session.mjs read|reply|ack` through its Bash tool. A sandboxed session can write inside the project but NOT under `~/.local/state/unicity-a2a-bridge`, where the delivery lock lives. So the CLI is written to need only project-local writes: `read` and all validation are read-only against the bridge dir; `reply` first tries the locked publish and, if the bridge lock cannot be created (EACCES/EPERM/EROFS...), queues a create-once `session-answer-requests/<id>.json` (0600) inside the project and exits 0 printing `{"ok":true,"status":"queued","queued":true,"published":false}` (a published reply prints `"status":"published"`; queued = "the worker publishes it unless it rejects it"). Before queueing, the CLI runs the same read-only checks as the locked path and refuses a doomed reply with exit 3 (window ended / pending close) or 4 (already answered/queued); `a2a-session read` reports a queued request and, later, a REJECTED one of the CURRENT delivery cycle (reason, "NOT sent"), also for a closed/ambiguous message. The request file is untrusted input: read bounded and non-blocking (no symlink following, no FIFO hang, 128 KiB cap), the answer inside is validated (plain JSON of the CLI's shape, text length, via, owner/epoch/fence equal to what was observed and to the current binding/delivery, never a tombstone), non-regular entries are deleted after a durable reason record (never archived), the request directory is bounded by construction (the CLI refuses to queue - exit 5, `request_queue_full` - at 64 entries of any kind; the worker lists at most 256 entries, oldest request first, and logs `overloaded` beyond that), the worker sweep runs under ONE 250 ms deadline object (listing, claim recovery, incremental `.trash` draining, promotions), directories at a request path are renamed to `.trash` and drained in small batches (never recursed into on the spot), finalization is by exact incarnation (rename-to-claim; a replacement request is put back; a request whose exact answer already exists is recorded published, never rejected), the request is kept until the published answer is durable, and `rejected/` is capped (100 files / 4 MiB, pruned with old deliveries). The worker (unsandboxed) promotes it under the same locks with full revalidation (binding owner/epoch, registration, delivery cycle, inbox not terminal, window open) or rejects it with a recorded reason (`session-answer-requests/rejected/`). Exit codes: 0 ok/queued, 2 usage/not yours, 3 closed, 4 already answered/queued, 5 BUSY (a lock is held, or the request queue is full; nothing recorded; retry in ~5 s / ~30 s). Lock claims: `casDelivery` takes `d-<key>` only; the monitor's answer-state read holds no lock (read-only); every answer-window mutation takes d-<key> then the answer lock. `register`/`unregister`/`status` write under the bridge dir and must run outside the sandbox (one-time operator actions). Not exercised in a real sandboxed Claude session in the hermetic suite (simulated by an unwritable lock dir).

## Known limits

* Needs a running Claude Code session; it cannot start one (that is inherent: nothing can).
* The pointer is delivered by display name; names are unique per host in practice, and the bridge refuses ambiguity, but a
  rename between the check and the send is a (narrow) residual race.
* With `auto`, the first message(s) to a session whose class is not yet learned cost one extra courier and leave one *held*
  pointer in the session of the mismatched class (it may show one approval dialog, expiring in 5 min); pin the class to avoid it.
* A hard-killed bridge leaves children running until the new bridge's duplicates back off (harmless, documented).
* One host, localhost relay, pilot numbers — see the evidence README.

## Measured results (pilot, one host, private relay)

Live gate, final run — details and every earlier run in [`a2a-bridge-evidence/`](a2a-bridge-evidence/README.md):

| | prompting receiver | bypass receiver |
|---|---|---|
| correct, correlated exchanges | 20/20 (+ burst 3/3) | 8/8 (+ burst 3/3) |
| durable intake p95 | 984 ms | 985 ms |
| wake (send → session ran `read`) p50 / p95 | 7116 / 7776 ms | 7179 / 7422 ms |
| full round trip p50 (warm) | 9670 ms | 9689 ms |

One earlier run had a disposable receiver stop reading after 11 messages (cause undetermined, not reproduced in 31 later exchanges);
it is kept in the evidence. **Live acceptance gate for the bridge: PASSED for the SDK-streaming receiver; not yet exercised with a
human-driven TTY session.**

