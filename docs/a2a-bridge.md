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
                                         │ a2a-session.mjs pending / read <id> --force-closed   (read-only backlog, see "Session never answers")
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
| Session never answers | answer window (default 900 s) closes with an **atomic tombstone** → `unanswered_timeout` (a KNOWN outcome: nobody answered; parked, never re-run by itself, never redacted; `attention.cause` = `window_expired_unread`/`window_expired_read`). It is listed by `a2a-session.mjs pending`, readable with `read <id> --force-closed` (read-only: no read stamp), and the doctor reports it as DEGRADED (`messages_unanswered_timeout`) and, past `A2A_ATTENTION_ERROR_AFTER_SEC` (default 3600), as an ERROR (`unattended_aged`, exit 5). A parked message is never re-armed (`requeue` / `rewind` refuse it): `dismiss` it once it is answered another way. If the message was answered another way (for example through the thread with `a2a-send --reply-to`), it stays parked and visible until `a2a-session.mjs dismiss <id>` clears it (out-of-band auto-resolve is NOT part of this slice). A close that could not take its locks / any unprovable end stays `ambiguous`; a late `reply` exits 3 and says so. **One exception to "published and ambiguous never coexist":** if the closer cannot take the delivery/answer locks for `closeMaxWaitMs` (default 10 min; a holder that long is dead), the turn ends `timeout` without them and the message becomes `ambiguous` ("outcome UNKNOWN"); the reply CLI takes no lock at all (its publication is one create-once link), so it is never "stuck behind" the holder; a reply linked after the closer gave up is simply never consumed by the closed turn (operator requeue, see the exit-6 guidance). See `docs/a2a-identity-model.md` "Review round 16 → Guarantees and the residual race" and `docs/TECH-DEBT.md`. |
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
  session they were delivered to through this CLI. This is NOT a boundary against a hostile or prompt-injected *other*
  same-user session: such a session can read the agent's key and write anywhere under `.claude/agent/a2a/`, so it can read
  or forge these files directly (see "Threat model and known residuals" in `docs/a2a-identity-model.md`).
* **The answer never goes through a shell string**: the pointer/prompt tell the session to use a quoted heredoc /
  `--text-file`, because a peer's text may be quoted in the answer.
* **Display-name addressing** (the only addressing `SendMessage` offers): the bridge refuses to send when two live sessions
  share the name, re-validates the session id right before sending, and checks pid reuse via the sessionId.
* **Keys do not move.** The registry holds no key material. Each project's own daemon/worker reads its own
  `identity.json`. "Delegation to the bridge" means the bridge starts, restarts and supervises those processes.
* **Bridge, courier and children do not inherit the registering session's identity** (messaging socket/token/session id
  are stripped).
* Logs hold ids, states and timings — no bodies. State dirs are 0700, files 0600.
* Stored prompts/answers of finished deliveries are pruned after `deliveryTtlDays` (default 7): the bridge removes the message's prompt, answer/tombstone and `.closed` marker by exact name and normally drops the delivery record only when all are gone and the affected directories were fsynced (a failure keeps the record and is retried; after 10 failed passes the leftovers are moved to `session-answers/.quarantine/`). Exceptions where the record is dropped although that could not be proven: a directory fsync that keeps failing for 24 h after the first failure (reported as `abandoned`; the first-failure time is also kept in memory, so this fires even when the record itself cannot be rewritten), a canonical directory refused as unsafe (a symlink) after the retries (files left for the operator, reported `abandoned`), a leftover that cannot even be moved into the quarantine. The bridge NEVER deletes a delivery record because its project is absent or unavailable (review round 27): a project that is GONE (every ancestor of the absolute project path exists and is a directory or a resolving symlink, and only the final component fails `lstat` with ENOENT), a present project whose `.claude/agent/a2a` is positively absent (ENOENT, not a dangling symlink), or a project that is UNAVAILABLE (permission denied, I/O error, a parent with mode 000, a missing ancestor, a dangling symlink anywhere on the path, a relative or non-normalised recorded path) keeps all its records, whatever the clocks say, and nothing under the project is locked or created. Presence is checked before the record's `d-<key>` lock and checked AGAIN right after acquiring it (review round 28): a project moved or deleted while prune waited for the lock is left untouched, and the answer lock's Inbox is no-create, so prune can never recreate a vanished project tree. The records are tiny; the point is that no transient condition (an unmounted volume, a restore in progress, a clock step, frequent bridge restarts) can ever lose delivery-cycle evidence. Prune logs how many aged records it kept this way; after 7 days a2a-doctor reports them (`bridge_prune_project_unavailable`, `msgId:code:days` with code `ENOENT` / `A2A_ENOENT` for absent projects). A retired project is cleaned up EXPLICITLY by the operator with `a2a-bridge.sh prune-gone` (see Operate). Staged temporaries (`session-answers/.staging/`, `session-prompts/.staging/`) and quarantine copies (`session-answers/.quarantine/`) hold peer/answer text (0600) and are DEBRIS BY CONSTRUCTION: the worker's timer (at most once a minute, never the answer-poll path) removes an entry once it has observed it unchanged for `A2A_ANSWER_DEBRIS_TTL_MS` (default 1 h, floor 10 min) of MONOTONIC time, bounded to 500 entries read per directory per sweep (a directory stream kept open between sweeps, continuing where the last sweep stopped and wrapping only at the end of the directory) and 50 removals per directory per sweep, within a time budget; a STAGED file older than 24 h that pre-dates the worker's first sweep goes on the next sweep (never a quarantine copy: those are kept for the TTL from their arrival). Every debris directory is verified before use (a real directory - never a symlink - owned by the user, not group/world-writable, parents not symlinks): a STATICALLY planted symlink is refused and not followed; sub-directories are never removed. This is not a boundary against a session that swaps a directory WHILE the worker works on it (see "Threat model and known residuals" in `docs/a2a-identity-model.md`). The `session-answers` root holds canonical files only. Details: `docs/a2a-identity-model.md`, review rounds 21-22.

## Receiving messages in an interactive session / coordinator sessions

Canonical text (the `/a2a` skill carries the same decision tree and a cheat sheet). Written after a real incident: an interactive
coordinator session whose cwd was not the A2A project did not wake on incoming messages and did not know how to read them. The cause
there was the REGISTRATION and the wake allowlist, not the message kind (a plain DM from an authorized `chat` peer wakes when wake is on).

Let `PROJ` be the project that owns the A2A identity (the directory with `.claude/agent/identity.json`), `CLONE` the unicity-setup
clone (its `lib/`), `A2A=$PROJ/.claude/hooks/a2a.sh`. **If your session's cwd is not `PROJ`, nothing project-scoped is loaded:** the
project's `/a2a` skill, its slash commands (`/check-messages`) and CLAUDE.md are not in context, so use the absolute commands below or `cd` to
`PROJ`. Nothing ever pushes a notice into a plain interactive session: a message is only seen when the session reads it or is woken by the bridge.

### The three situations

| Situation | Who handles an inbound message | How you see it |
|---|---|---|
| **A. Plain interactive session, no bridge** (wake not enabled, or the wake config's harness is `claude`/`codex` and this session is NOT registered) | nobody wakes this session. A headless worker (if enabled) answers in its own separate session; this session never hears of it | **pull**: `bash $A2A check` (poll relays + route; safe, idempotent), then `node $CLONE/lib/a2a-inbox.mjs list --project $PROJ` (`<id> <state>`) and `node $CLONE/lib/a2a-inbox.mjs get <id> --project $PROJ`; with threads: `bash $PROJ/.claude/hooks/a2a-thread.sh list` / `show <tid>`. (`/check-messages` only when the session's cwd is `PROJ`) |
| **B. Interactive session registered with the bridge** (`bash $PROJ/.claude/hooks/a2a-bridge.sh register`, run INSIDE that session) | this session | a short **pointer** arrives as a cross-session message ("A2A message ... is waiting for you") with the exact commands: `node $CLONE/lib/a2a-session.mjs read <id>` (text fenced as untrusted peer data), then `node $CLONE/lib/a2a-session.mjs reply <id> --text-file F` (or text on stdin; create-once). The worker turns the answer into the relay-confirmed reply. Re-run `register` after every restart of the session |
| **C. Headless worker harness** (`a2a-wake.sh enable --harness claude\|codex --workspace <dir>`) | a throw-away headless turn in the workspace; the reply goes out by itself | `a2a-doctor` prints `messages are handled by headless harness <h>: an interactive session in this project is NOT woken`. Read what it did: the ledger (`a2a-inbox.mjs list/get`), `a2a-thread.sh show`. Moving the answering over to the interactive session is a **live-config change that needs the owner's decision**, see below |

A coordinator that must answer itself is situation B. A coordinator that only needs to *read* is situation A with `a2a.sh check`.

**Switching C to B (live config: the owner decides, and says when).** `register --replace` rewrites `a2a-wake.json` to `harness: session` and does NOT touch the running claude/codex worker (its own message says so), so two things would answer. `a2a-wake.sh enable` also installs systemd user units by default, and `disable` only stops the WORKER unit: both units stay enabled (`WantedBy=default.target`) and the daemon unit keeps running, so after `register --replace` sets `enabled: true, harness: session` the unit worker would come back at the next login/boot as a second worker beside the bridge-supervised one (claims are fenced, so double processing is not expected, but this is untested and there is no single-instance guard in the worker). Remove the units. The sequence is:
1. `bash $PROJ/.claude/hooks/a2a-wake.sh disable` (stops the headless worker; queued work is kept), then, if units were installed (`systemctl --user list-units | grep unicity-a2a` shows `unicity-a2a-daemon-*` / `unicity-a2a-worker-*`): `bash $PROJ/.claude/hooks/a2a-wake.sh uninstall-units` (stops and removes both; the bridge supervises its own daemon and worker for a registered session);
2. inside the interactive session: `bash $PROJ/.claude/hooks/a2a-bridge.sh register --replace [--receiver-class bypass|prompting]`. To register a session from OUTSIDE it (an operator or orchestrator), add `--pid <claude pid>`: the pid is the session's Claude Code process; find it in `~/.claude/sessions/*.json` (each file is named `<pid>.json` and holds the session's `name`, `cwd`, `sessionId` and `pid`; pick the one whose `cwd`/`name` is the target). Caveats: the bridge TRUSTS the pid you give (it only checks that the session file exists and the process is alive, same user only), so a wrong pid wakes the wrong session; verify name/cwd first and check `a2a-bridge.sh status` afterwards. Then allow the peers that should wake it (`a2a-wake.sh allow-peer <peer>`, an owner decision, see the tree below);
3. rollback, if wanted: `bash $PROJ/.claude/hooks/a2a-bridge.sh unregister` (sets `enabled: false` and turns queued items back into manual work items; it does NOT restore the claude/codex harness), then `bash $PROJ/.claude/hooks/a2a-wake.sh enable --harness claude|codex --workspace <dir>` (this REINSTALLS the units).

### Why did it not wake? (decision tree: run these in order, stop at the first failure)

Run from the RECEIVER's host unless said otherwise. A message wakes only when ALL of these hold: wake is enabled there, the daemon saw it (not only an `a2a check` poll), the sender is authorized WITH `chat` (or the capability its skill asks for) and passes the allowlist, and the registered handler (headless worker or bridge session) is running.

1. **Who is the handler, and is it running?** `node $CLONE/lib/a2a-doctor.mjs --project $PROJ` (exit 0 ok / 4 degraded / 5 ERROR = unanswered peer messages, see `a2a-session.mjs pending` / 3 down; config, daemon, worker, adapter, spool, per-message last stage). A `headless_harness` line means a separate headless turn answers, not the interactive session; for situation B also `bash $PROJ/.claude/hooks/a2a-bridge.sh status` (flags `pointer_not_read`, `session_not_running`; no registered session = nobody is woken). `bash $A2A daemon status` for the relay listener.
2. **Is the sender authorized with `chat`?** `bash $A2A peers authorized` must list the sender's pubkey (exact hex, not just a name) with `chat`. A pending/unknown sender is parked for the owner. Authorizing is a GRANT: the **owner decides** (`bash $A2A authorize <peer> <caps>`). A ticket redeem alone does not add the peer to the wake allowlist (next step).
3. **Is the sender in the wake allowlist (if there is one)?** `peers` in `$PROJ/.claude/agent/a2a-wake.json`: an EMPTY list allows every authorized peer; if it is NON-empty it must contain the sender's 64-hex. Add with `bash $A2A wake-allow <peer-name|64-hex>` (an owner decision too: it widens who can wake a model).
4. **Was the worker restarted after the allowlist/config change?** The worker reads `a2a-wake.json` at start. `wake-allow` restarts it unless `--no-restart`; otherwise restart the worker (or `a2a-wake.sh enable` again) and re-check with the doctor.
5. **Right identity?** A message to a stale or wrong npub vanishes silently. `bash $A2A probe <name-or-npub>` checks locally what it can PROVE: the target decodes (bech32 checksum), the registry knows that key and agrees, the relay accepted the event, your own daemon state. Compare the printed hex with the peer's own `bash $A2A whoami` and with `bash $A2A peers`. The probe is an ordinary DM that a person or a woken model on the peer's side must choose to ANSWER, nothing replies automatically (and on a waking peer it costs one model turn): "no reply within Ns (inconclusive)" is the normal outcome for a healthy peer, not evidence of a wrong npub.
6. **Did it arrive, and by which path?** `bash $A2A check`, then `a2a-inbox.mjs list --project $PROJ`. A message first seen by the `a2a check` poll (rather than the running daemon) has no spool record and is routed to the owner's queue, never woken. Present but not acted on: `node $CLONE/lib/a2a-inbox.mjs get <id> --project $PROJ` (state and reason), `node $CLONE/lib/a2a-worker.mjs requeue <id> --project $PROJ`.
7. **What kind was it?** A plain text DM (`a2a.sh dm`, the legacy path) wakes under the same conditions as an `a2a.message`, but it gets NO receipt and NO delivery tracking (receipts need the envelope id that `a2a-send` adds), so the sender cannot tell it from a lost message. Use `a2a-send` for a confirmed, tracked message. Other envelope kinds (consult, team verbs, thread control) follow their own routing and do not wake a model. `a2a.sh dm` now says this after every send.

### Sending a message you can prove (use `a2a-send`, not `a2a.sh dm`)

```bash
node $CLONE/lib/a2a-send.mjs --project $PROJ --to PEER --text-file F        # a2a.message with receipts (works with threads off)
# only when "thread": {"enabled": true} (then plain sends are refused unless --legacy):
node $CLONE/lib/a2a-send.mjs --project $PROJ --new-thread --topic T --to PEER --text-file F
node $CLONE/lib/a2a-send.mjs --project $PROJ --thread <tid> --reply-to <mid> --text-file F
```
`--legacy` is only meaningful with threads enabled: it sends a plain, thread-less message instead of refusing it.

### Proving delivery (never trust "sent")

Each outbound stage is a different fact: `relay_accepted` is NOT "the recipient got it".

* Send with `a2a-send`: it prints per recipient `relayAccepted` and `relayEventId` (the relay confirmed that exact event id: `relay_confirmed`). Anything else is not delivered as far as anyone can prove; do not blindly re-send an unconfirmed one (it may exist on the relay): check first.
* The outbound ledger `$PROJ/.claude/agent/a2a/outbound/` and, with threads, `bash $PROJ/.claude/hooks/a2a-thread.sh show <tid>` / `pending` (undelivered pairs; `resend` re-sends identical bytes) show the stages: `relay_accepted` -> `receipt_received` (the recipient's worker durably queued it) -> `processing` (dispatched to its harness) -> `reply_received`.
* Is a given event on the relay at all? `node <helper> relay-has <event-id>... --relay <url>` (helper path in `bash $A2A whoami`): exit 0 found / 2 none.

### Reading a peer's liveness

* `receipt_received` / `processing` stages for a recent `a2a-send` message = the peer's daemon and worker are up and wake on your messages. `relay_accepted` without a receipt after a minute or two = something in steps 1-5 on the peer's side (or a wrong npub).
* `bash $A2A probe <peer>`: local identity/registry/decode checks plus a message the peer must answer; silence is inconclusive.
* On the peer's own host: `a2a-doctor` (daemon heartbeat age, worker, last stage) and `a2a-bridge.sh status`.

### Cheat sheet (one screen)

```
read now        bash $A2A check ; node $CLONE/lib/a2a-inbox.mjs list --project $PROJ ; node $CLONE/lib/a2a-inbox.mjs get <id> --project $PROJ
registered?     node $CLONE/lib/a2a-session.mjs read <id> ; ... reply <id> --text-file F      (situation B: the pointer carries the id)
wake THIS one   owner decision, live config:  a2a-wake.sh disable [+ uninstall-units if systemd units exist] ; (inside the session, or from outside with --pid N) a2a-bridge.sh register --replace ; undo: unregister + a2a-wake.sh enable --harness H --workspace W
send + confirm  node $CLONE/lib/a2a-send.mjs --project $PROJ --to PEER --text-file F       (threads on: --new-thread --topic T | --thread TID --reply-to MID)
peer check      bash $A2A probe PEER               (a message the peer must answer; silence = inconclusive)
authorized?     bash $A2A peers authorized         allowlist (owner decision): bash $A2A wake-allow PEER   (restarts the worker)
health          node $CLONE/lib/a2a-doctor.mjs --project $PROJ ; bash $PROJ/.claude/hooks/a2a-bridge.sh status
proof           a2a-send relayEventId ; a2a-thread.sh show <tid> ; node <helper> relay-has <id> --relay URL
```

## Operate

### Retiring delivery records of deleted projects: `a2a-bridge.sh prune-gone`

```bash
a2a-bridge.sh prune-gone                      # dry run (default): list, change nothing, exit 0
a2a-bridge.sh prune-gone --yes                # delete the listed records older than 30 days
a2a-bridge.sh prune-gone --older-than 90 --yes
a2a-bridge.sh prune-gone --yes --include-open # also records whose inbox was seen open (answer maybe unconsumed)
a2a-bridge.sh prune-gone --json               # machine-readable rows
a2a-bridge.sh prune-gone --limit 20000        # stop after N CANDIDATE rows per run (default 5000; skipped rows do not count)
a2a-bridge.sh prune-gone --budget-sec 120     # scan time budget (default 30 s)
a2a-bridge.sh prune-gone --yes --after KEY    # continue a scan the limit/budget stopped (the output prints the FULL command to run, with every option of the first run; `--json`: `continueArgs`)
```

It lists every delivery record whose project directory is positively absent (`gone`: the recorded path is absolute and normalised - no trailing slash, no `.`/`..` - every ancestor exists and is a real directory or a symlink that resolves, and ONLY the final component fails `lstat` with ENOENT; a final component that is itself a symlink is never `gone`) or whose `.claude/agent/a2a` is positively absent (`a2a_missing`), with the message id, state, age (from the last activity), whether its inbox was observed open while the project was present (`open-seen`, from `inboxOpenSeen`), the action and the project path. Unavailable projects (permission denied, I/O error, a dangling symlink anywhere on the path - e.g. `~/work` pointing at an unmounted disk -, a missing ancestor) are never listed; a record whose recorded path is relative or not normalised is listed with action `skip:bad_path` and never deleted. If a whole parent directory of a retired project was removed, its records are `unavailable` (missing ancestor): delete `deliveries/<key>.json` by hand. RESIDUAL: an unmounted volume whose mount-point DIRECTORY still exists (empty) is indistinguishable from a deleted project (`gone`); the dry-run listing and the 30-day default age are the only safeguards. With `--yes` it deletes only TERMINAL records (`delivered` / `failed`) older than `--older-than` days (default 30; a record of unknown age is skipped), skipping `open-seen` records unless `--include-open` is given. Each delete is re-verified immediately before the unlink under the record's `d-<key>` lock on a fresh read of the same incarnation (still terminal, still old enough, still absent); a project that came back, or a record that was recreated, is skipped. The answer lock is not taken (its lock tree lives under the absent a2a root and taking it would re-create it). The dry run opens the bridge state read-only and creates nothing at all (not even a missing bridge directory); the `a2a-bridge.sh` wrapper dispatches `prune-gone` straight to node BEFORE sourcing any helper that creates `/tmp/claude/<hash>` state directories, so the shell command honours this too. `--yes` requires the existing bridge state (`<bridge>/`, `deliveries/`, `state/locks/`; otherwise it fails with exit 1 and creates nothing) and creates only the short-lived `d-<key>` lock entries inside that existing `state/locks/` directory. Exit 0, 1 on a usage error / missing bridge state, or 2 when a delete failed (lock busy, I/O error). `--json` prints `{dryRun, olderThanDays, includeOpen, limit, rows:[{key, msgId, project, where, reason, state, ageDays, inboxOpenSeen, action}], deleted, failed, truncated, scanned, total, fsyncWarnings}`; `fsyncWarnings > 0` (also printed as a WARNING line) means the deletions happened but the deliveries directory fsync failed (they may not survive a crash; the exit code stays 0). SCALE / LIMITS (round 30): every record filename is read and sorted (names only) and scanned in one streaming loop, one record parsed at a time. `--limit` (default 5000) counts only CANDIDATE rows (what `--yes` would delete); skipped rows (`skip:too_young`, `inbox_open`, `not_terminal`, `bad_path`, ...) are listed up to a separate cap of 500 (`skipsTruncated`) and never stop the scan, so eligible records behind any number of skips are always reached. The scan also stops at the `--budget-sec` time budget (default 30; at least one record is always examined). When it stops early (`truncated: true`) the output prints `next` / `--after KEY`: re-run with `--after KEY` to continue. `scanned`, `candidates`, `skipped` and `unavailable` (records whose project is unavailable, never listed) are reported; the output is buffered. The `--json` object also carries `budgetSec, after, candidates, skipped, skipsOmitted, skipsTruncated, unavailable, next, continueArgs` (`olderThanDays` is the EFFECTIVE value). Round 31: option values are validated strictly (`--after` must be a delivery key `<64 hex>.<16 hex>` as printed by a previous run; a missing or option-like value, `--older-than` < 0, `--limit` not an integer >= 1 or `--budget-sec` <= 0 is exit 1); `skipped` counts every `skip:*` row emitted; `scanned X of total` on a continuation counts only the records after `--after`; a drive/share ROOT that cannot be looked up makes a Windows/UNC project `unavailable`, never `gone`; an ENOENT on the bridge's OWN lock directory is a failed prune (prune-gone row `failed:bridge_lock_dir_missing`, exit 2; the automatic prune records `<msgId>:bridge_lock_dir_missing:ENOENT` in `pruneInfo.failed`, which `a2a-doctor` reports as the degraded line `bridge_prune_failed: <label> x<count>`), whereas an ENOENT under the project's tree stays `unavailable`. Round 32: options are parsed STRICTLY for every subcommand: `--name value` and `--name=value` both work; an unknown option (`--older-thn 90`), a repeated option, a value given to a flag (`--yes=1`), a missing or flag-like value (`--older-than --json`) or a stray positional (every subcommand) is exit 1 with the usage text BEFORE anything is deleted. The subcommand must be the FIRST argument (`--older-thn 90 prune-gone` is exit 1, never the permissive default), an unknown subcommand is exit 1, and `register`/`unregister`/`status` accept a repeated option with the LAST value winning (the wrapper already passes `--project`; `--json` is accepted as on main). The continuation hint prints the wrapper's ABSOLUTE path (a newline in it is shown `$'...'`-escaped). `--older-than` is capped at 36500 days. `--older-than 0` means ALL AGES: it removes the age floor, which (with the dry run) is the only safeguard against the unmounted-volume residual; the dry run lists every age, and deleting needs `--yes`, which prints a one-line warning on stderr. The continuation (`continueArgs` / `continueCommand` in `--json`, `continue with:` in text) keeps `--json` and every non-default option and starts with the command as it was invoked (`bash .claude/hooks/a2a-bridge.sh prune-gone ...`, or `a2a-bridge.sh` when unknown; the wrapper passes it in `A2A_BRIDGE_INVOKED_AS`), shell-quoted. `next` is the last EXAMINED delivery key (stray non-key `*.json` files are counted in `total` but never examined); a candidate that turns into a skip under the lock is counted once, in `skipped`. It can run while the bridge runs (the bridge's prune never deletes these records and every record writer takes `d-<key>` first).

```bash
# inside the interactive session that should be woken (also available as the /a2a-bridge skill)
bash .claude/hooks/a2a-bridge.sh register              # finds/starts the bridge, registers THIS session for this project's identity
bash .claude/hooks/a2a-bridge.sh register --receiver-class bypass   # pin the class (skips learning)
bash .claude/hooks/a2a-bridge.sh register --harness codex          # an interactive CODEX thread instead: docs/a2a-codex-session.md
bash .claude/hooks/a2a-bridge.sh status [--json]       # exit 0 ok / 4 degraded / 3 down; flags pointer_not_read, session_not_running
bash .claude/hooks/a2a-bridge.sh install-unit          # systemd --user: start at boot/login (needs linger); `start` is the portable form
bash .claude/hooks/a2a-bridge.sh unregister            # roll this agent back to manual processing (queue preserved)
```

Re-run `register` whenever the session is restarted (new session id). One session per pubkey; `--takeover` moves it.
`register` refuses to replace an already-configured claude/codex wake worker unless `--replace`.

Config: `<bridge>/bridge.json` — `{courier:{model,bypassMode,promptingMode,timeoutSec}, readGraceSec, concurrency,
maxDeliveryAttempts, backoffSec, deliveryTtlDays}`; per-agent `a2a-wake.json` → `bridge:{answerTimeoutSec, deliveryTimeoutSec,
maxInFlight}`. Bridge dir: `~/.local/state/unicity-a2a-bridge` (override `A2A_BRIDGE_DIR`).

**Symlinked bridge directory.** If the configured bridge directory itself (the `A2A_BRIDGE_DIR` path, or the default
`~/.local/state/unicity-a2a-bridge`) is a symlink, for example one made by a dotfile manager, the bridge, worker and doctor
resolve it ONCE with `realpath` at startup, log `info: the configured state directory ... is a symlink; using its resolved
path ...`, and use the resolved path as the trusted root. Symlinks BELOW it (`deliveries`, `.staging`, ...) are still
refused (`E_UNSAFE_DIR`). A refusal message says what to do: point `A2A_BRIDGE_DIR` at the real path, or remove the symlink
if you did not create it. A project's `.claude/agent/a2a` is not operator-chosen and must stay a real directory.
The symlink is resolved ONCE per process: if the operator repoints it, a running bridge (and worker) keeps using the old
target until it is restarted.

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

The deployed `settings.local.json` enables the Claude Code sandbox (`autoAllowBashIfSandboxed`), and the pointer tells the SESSION to run `a2a-session.mjs read|reply|ack` through its Bash tool. A sandboxed session can write inside the project but NOT under `~/.local/state/unicity-a2a-bridge`. The CLI therefore needs **only READ access to the bridge dir** (registry, delivery records) **and write access to the project**: it takes no lock and makes no write (not even a `mkdir`) under the bridge dir. `reply` checks everything on ONE snapshot of the delivery record (binding owner/epoch, registration, delivery cycle and owner, inbox not terminal, window not closed/tombstoned for this cycle) and publishes ONE create-once answer file in the project (`session-answers/<id>.json`, 0600, a staged temp file `link()`ed into place) STAMPED with the observed owner/epoch and delivery cycle `(inc, gen, tok, owner)`. Create-once on that path is the mutual exclusion with the worker's tombstone: whoever links first wins. Readers (worker, bridge) relay a stamped answer only for the exact cycle it observed; an answer of an older cycle (a reply that raced a restart/rebind/release-attach) is never relayed and is moved aside by the worker (d-<key> then the answer lock) so the current owner's reply can land; the CLI waits up to 15 s for that (`A2A_SESSION_STALE_WAIT_MS`). After linking, the CLI re-checks its own answer with the readers' predicate and says so if it is already stale. Exit codes (0-6, one meaning each) are defined once, in the table in `claude_conf/skills/a2a/SKILL.md` ("reply exit codes"); in particular 6 = UNCERTAIN (published, delivery unconfirmed, do not resend for this pointer) and 3 = not deliverable, nothing recorded. Lock claims: `casDelivery` takes `d-<key>` only; the monitor's answer-state read holds no lock (read-only); every answer-window mutation (tombstone, marker, quarantine, heal, restart, prune) takes d-<key> then the answer lock and runs only in the unsandboxed worker/bridge. `register`/`unregister`/`status` write under the bridge dir and must run outside the sandbox (one-time operator actions). If the sandbox cannot even READ the bridge dir, `read`/`reply` answer "no such message" and the operator must allow reading it. Design and guarantees: `docs/a2a-identity-model.md`, "Review round 16 (simplification)". Not exercised in a real sandboxed Claude session in the hermetic suite (simulated by an unwritable bridge dir plus a write tripwire).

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

