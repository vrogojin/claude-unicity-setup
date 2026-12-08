# A2A wake for other agent harnesses (ACP and command adapters)

Claude and Codex have native adapters (`docs/a2a-wake.md`). Two generic adapters extend the same worker to most other coding agents
without changing the wire format, the classifier, the registry, the spool or the outbox:

| Adapter | File | Use it for | `a2a-wake.sh enable --harness` |
|---|---|---|---|
| `acp` | `lib/a2a-adapters/acp.mjs` | any agent that speaks the Agent Client Protocol over stdio (OpenCode, Gemini CLI, Goose, Cline, Hermes, Grok Build, Qwen Code, ...) | `acp:<profile>` |
| `command` | `lib/a2a-adapters/command.mjs` | a headless CLI or script that reads the prompt on stdin and prints the answer (Aider, `openclaw agent exec`, `goose run -i -`, `gemini -p`, `pi -p`, LangGraph/CrewAI/Agents SDK scripts) | `command` |

Both implement the usual adapter contract (`ready`, `provision`, `runTurn`, read-only `reconcile`, `close`, `tracksProc`). The worker
keeps its own one-turn-at-a-time lease per session, so nothing relies on a harness queueing messages (a harness that silently merges a
second input into a running turn would lose a message).

## Wake classes

| Class | Meaning | Who gets it |
|---|---|---|
| **A** | push into a live session a human is sitting in | Claude (bridge, `docs/a2a-bridge.md`). **OpenCode** (server, below). Planned: OpenClaw (gateway), Hermes (runs API), pi (RPC) |
| **B** | headless worker turn per message in a dedicated workspace and a persisted session | Claude, Codex, **every ACP profile**, **every command profile** |
| **C** | polling at human cadence (hooks, `/check-messages`) | everything else, e.g. Windsurf (no programmatic turn start exists) |

Class B means the harness runs on its own in the workspace you bind it to. It is not the window you type in.

## Enabling

```bash
# an ACP agent with a shipped profile
bash .claude/hooks/a2a-wake.sh enable --harness acp:opencode --workspace /abs/dedicated/dir
# an ACP agent without a profile
bash .claude/hooks/a2a-wake.sh enable --harness acp:generic --workspace /abs/dir \
  --harness-config '{"bin":"my-agent","args":["--acp"]}'
# a command harness (argv is an array; the prompt arrives on stdin; the answer is stdout)
bash .claude/hooks/a2a-wake.sh enable --harness command --workspace /abs/dir \
  --harness-config '{"argv":["aider","--message-file","/dev/stdin","--dry-run"]}'
```

`enable` validates the harness section with the code the worker runs (`a2a-worker.mjs check-harness`), refuses anything that approves
actions automatically, and checks the executable exists before writing `a2a-wake.json`. `a2a-wake.sh disable` rolls back exactly as for
the other harnesses. The doctor shows `acp:<profile>` and the adapter state; a profile whose verified version differs from the installed
one shows `harness_version_untested`.

## ACP adapter

Config (`a2a-wake.json` -> `acp`):

| Key | Meaning |
|---|---|
| `profile` | one of `opencode gemini goose cline hermes grok qwen generic` (data table `PROFILES` in `acp.mjs`) |
| `bin`, `args` | override the profile, or supply them for `generic`. `args` is an array, never a shell string |
| `env` | extra environment variable NAMES to pass through (for example `OPENAI_API_KEY`); `envSet` = fixed `NAME: "constant"` values |
| `pinnedVersion` | refuse to start on any other `--version` output |
| `reconcile` | `replay` or `none` (profile default) |
| `maxAnswerBytes`, `cancelGraceMs`, `requestTimeoutMs`, `versionCheck` | limits and escape hatches |

Behaviour:

* One long-lived `<agent> acp` child per worker (own process group). `initialize` advertises **no `fs` and no `terminal`** client
  capability, so the agent cannot use the worker as a file or shell proxy. Agents without `loadSession` are refused (resume would be
  impossible).
* `session/new` runs once, while no session id is persisted; afterwards the persisted id is `session/load`ed. An unknown session is an
  error, never silently replaced (same rule as Codex).
* The prompt (built by `prompt.mjs`: untrusted-text fence, marker, capability line) travels only inside the `session/prompt` JSON-RPC
  frame. argv holds the profile's fixed arguments. The environment is an allowlist (`proc.mjs`), stderr is never logged.
* `session/request_permission` is answered `cancelled` (never an allow option) and the turn ends `needs_approval` (declined). `fs/*` and
  `terminal/*` requests get method-not-found.
* Timeout: `session/cancel`, a grace period, then the whole process group is killed if the agent did not stop; the result is `timeout`
  (ambiguous, never re-run). A crash after the prompt left is `crashed` (ambiguous). A definite JSON-RPC rejection before any output is
  a retryable `failed`. Answers are capped (`maxAnswerBytes`, default 256 KiB) and a single protocol line over 8 MiB kills the agent.
* The agent pid is recorded before every prompt, so recovery can prove "old execution terminated".
* `initialize` must answer `protocolVersion: 1`; any other version is refused. A permission request counts as "turn started" (the
  agent was acting on the prompt), so a later JSON-RPC error is never retried blindly. A second `runTurn` while one is in progress
  (including during `session/load`) is `busy`.
* `reconcile`: `neverSpawned` is proof the agent never saw the message. With `reconcile: replay` a terminated old process plus a
  non-empty `session/load` replay without the marker proves "never seen" (safe re-dispatch); an empty replay proves nothing. A replay
  that CONTAINS the marker is always ambiguous, even with agent text after it: ACP history carries no stop reason, so that text may be
  a truncated answer of a turn that died mid-stream, and it is never mailed to the peer as if complete. `none` is always ambiguous.
  Only OpenCode (verified) and Goose (documented) default to `replay`: a partial replay would turn "marker not in the replayed tail"
  into a false "never seen" and a re-run, and for Gemini/Cline only `loadSession: true` was observed, not replay completeness.

### Per-harness profile notes (from the 2026-12-03 survey)

| Profile | Verified | Notes |
|---|---|---|
| `opencode` | 1.19.6: `initialize`, full turn and a declined permission over ACP | free hosted default model exists; never use `--auto`; a legacy `prompt_async` HTTP route silently merges a prompt sent while busy, so the worker lease matters |
| `gemini` | 0.72.0: `initialize` (`loadSession: true`), `session/new` fails cleanly without a key | paid key/Vertex/gateway only since 2026-06-18 (free access moved to the closed Antigravity CLI); `-y/--yolo` refused |
| `goose` | 1.61.1: `initialize`, `session/new` fails cleanly without a provider | set `GOOSE_PROVIDER`/`GOOSE_MODEL` via `envSet`; never `GOOSE_MODE=auto` |
| `cline` | 3.0.76: `initialize`; `session/new` needs authentication first | prompt mode defaults to yolo, this profile only uses `--acp` and `--auto-approve` (true) is refused |
| `hermes`, `grok`, `qwen` | not verified locally | docs only; `reconcile: none`; Grok Build (formerly Cursor CLI, renamed 2026-11-30) flags are in flux, pin the version |

## OpenCode, class A (interactive session)

`lib/a2a-adapters/opencode-session.mjs` wakes the OpenCode session a human is working in, when that session is served by
`opencode serve` and the TUI is attached to the same server (`opencode attach <url> -s <session>`). It is the OpenCode counterpart of
the Claude bridge: the session answers the message itself, so it has the session's context and tools. Use class B (`acp:opencode`)
when you want a headless worker instead.

```bash
# server side (once, by you): password in a 0600 file, loopback only
OPENCODE_SERVER_PASSWORD="$(cat ~/.config/a2a/oc.pw)" opencode serve --hostname 127.0.0.1 --port 4096
# agent side
bash .claude/hooks/a2a-wake.sh enable --harness opencode-session \
  --server-url http://127.0.0.1:4096 --session-id ses_XXXXXXXX --password-file ~/.config/a2a/oc.pw
```

`enable` is `a2a-bridge.sh register --harness opencode ...`: it probes the server with the credential (health, then that exact
session), records `{baseUrl, sessionId, passwordFile}` in the bridge registry (the bridge then supervises this project's daemon and
worker), and writes `harness: "opencode-session"` to `a2a-wake.json`. Peers never choose the URL, the session or the file; they only
influence the text of a message, which never travels to the server.

### Flow

1. The worker stores the prompt locally (0600) and creates one delivery record (create-once) with a one-time nonce (hash kept for
   checking) and the cycle number. The OpenCode message id is minted later, at the cycle's first POST, in OpenCode's own ascending
   shape (`msg_` + 12 hex of `ms*4096+counter` + 14 base62), so the pointer sorts after everything the human typed while the item waited
   (the TUI orders a transcript by id).
2. Gate, evaluated by the worker, not by OpenCode: no other A2A item of this session is outstanding in our own records
   (`sending|posted|started`, unanswered, ledger still open), **and** `GET /session/status` has no entry for the session, **and**
   `GET /permission` shows nothing pending for it. Otherwise the message stays queued in the worker (`busy`, retried every 5 s, no
   dispatch attempt consumed). OpenCode itself would accept a prompt while busy and merge it into the running turn (verified in the 2026-12-03
   spike: both user messages stored, one answer for the last), so nothing relies on its queue.
3. `POST /session/{id}/prompt_async` with that message id and a pointer only: sender key prefix, message id, nonce and the
   command line `node <lib>/a2a-session.mjs read|reply <id> --nonce N`. The event stream (`GET /event`) is opened before the POST.
4. `204` is not "started". Started is an event (`message.updated`/`message.part.updated`) for our message id, the id in
   history (`GET /session/{id}/message?limit=50`, paged newest-first with the server's `X-Next-Cursor`, stopping at messages older than
   the first POST; an unpaged GET would return the whole transcript), or an authenticated read. Not observed within `deliveryTimeoutSec` (default 60) is a retryable failure
   that never counts as seen.
5. The session reads (`a2a-session.mjs read <id> --nonce N`, untrusted-text framing, marks started) and answers once
   (`reply`, create-once answer file). The worker turns the answer into the normal relay-confirmed reply. No answer within
   `answerTimeoutSec` (default 900) writes a tombstone and the message becomes `ambiguous`; it is never re-run.

### Unknown outcomes

The delivery record is made durable before the POST. A crash, timeout or connection reset around the POST leaves `sending`/`posted`.
The next attempt reads the history first: our id present means started (no second POST). A history that cannot be read (server down,
bad page cursor, more than 2000 messages since the first POST) is never read as "absent" (nothing is sent). A readable history that,
`settleMs` (default 4 s) after the last POST could still have been in flight (5 s client timeout), still lacks the id means the POST never
took effect, and only then the **same** message id and nonce are posted again. This matters: OpenCode **upserts** a re-posted id (it
appends the parts to that message and runs the loop again; verified on 1.19.6), so a blind re-post would be a second turn. A closed
delivery that an operator requeues starts a new cycle (new id, new nonce, tombstone cleared). `reconcile` is read-only: only an
observed start is "pending".

Registration moves (`register --takeover`) to another OpenCode session: a pointer the old session was observed to receive is never sent
again (`ambiguous`; the old session can no longer answer, the hook requires the registered session); an unobserved one is re-bound as a
fresh cycle, so its old nonce stops working. The bridge restarts the supervised worker when an identity moves between the Claude and the
OpenCode harness, and drops (does not hold forever) a Claude pointer still queued for an identity that moved to OpenCode.

### Read/reply hook

Caller identity cannot come from Claude's messaging socket here. `lib/a2a-opencode-lib.mjs` exports the hook every caller uses:

| Function | Meaning |
|---|---|
| `authorizeCall({project, id, nonce, callerSessionId?})` | `id` = 12-64 hex prefix from the pointer, `nonce` = 24 hex from the pointer. If `callerSessionId` is given (a host-provided session id: OpenCode plugin tool context, MCP session header) it must equal the registered session; the CLI has none, so there the nonce alone authenticates |
| `readMessage(auth)` | returns the stored prompt, marks the delivery `started` (an authenticated read is start evidence) |
| `replyMessage(auth, text, 'reply'\|'ack')` | create-once answer; refused before a read, after a window close, for a closed cycle, or a second time |

Every refusal reads "no such message ... for this session" (wrong id, nonce, session or project look the same). The CLI fallback is
`a2a-session.mjs read|reply|ack <id> --nonce N [--text-file -]` and is what the pointer tells the model to run. An MCP tool or an
OpenCode plugin that knows the session id from its host can call the same three functions with `callerSessionId`; that is the stronger
binding and needs no change in the adapter. Allow the `a2a-session.mjs` command in the OpenCode permission config (the waker never
answers permission requests); without it the session waits in the TUI for the human.

### Safety rules (each has a test)

* The HTTP client has a route allow-list: the only write is `prompt_async` of the bound session. `/permission/*/reply`, `/abort`,
  sync prompts, session creation and any other session are unreachable. Permission requests are only **observed**: the item waits,
  `a2a-doctor` says `opencode_waiting_for_permission`.
* Loopback `http:` origins only (`127.x`, `::1`, `localhost`, explicit port, no credentials or path in the URL); no redirects;
  `localhost` is connected as `127.0.0.1`, so no resolver or hosts file is consulted. Responses are capped at 8 MB, the event stream
  buffer at 4 MB (overflow closes it; history polling still sees the start).
* Password: a file that must be regular, not a symlink, owned by you, mode 0600 (re-checked on every use), or an environment variable
  NAME (the bridge-supervised worker only sees that variable if the bridge was started with it; prefer the file). The value never appears in argv, logs, records, status output or error text. A server without a password still registers, with a
  warning and the doctor code `opencode_server_unauthenticated`.
* Config refuses `password`, `serverUrl`, `sessionId`, `permission*`, `model`, `agent`, `bin`. The version gate is advisory by default
  (`harness_version_untested`; tested 1.19.6), `strictVersion: true` refuses any other.
* One identity per OpenCode session and one outstanding item per session.

### What is verified and what is not

Hermetic tests (`node test/a2a-opencode-session.test.mjs`, fake server `test/lib/fake-opencode.mjs`). Verified against a real OpenCode
1.19.6 in the spike: password auth, `prompt_async` 204, `/session/status`, `session.status` and `message.part.updated` events, merge when
busy, persistence across restart. Verified on 2026-12-04 against a real `opencode serve` 1.19.6 on loopback **without any model turn**
(`noReply: true` prompts, no provider call): 401 without the password; `/session/status` is `{}` when idle; a client-chosen `messageID`
is accepted if it starts with `msg` (400 otherwise) and our minted id sorts last; a re-posted id is upserted (parts appended,
`time.created` moved); `GET /session/{id}/message` returns everything unpaged, `?limit=N` returns the newest N ascending with
`X-Next-Cursor`/`Link` for older pages, and our client pages it correctly; SSE frames are `{id, type, properties:{sessionID, ...}}` with
`message.updated.properties.info.id` and `message.part.updated.properties.part.messageID`, plus `server.heartbeat`; `GET /permission`
is `[{id:"per_…", sessionID, permission, patterns, metadata, always, tool?}]` (schema; no live request was raised); the
`/permission/*/reply` route exists and is unreachable from the client; 1.19.6's prompt loop picks the latest user message by
`time.created`, then id. **Not verified live**: a real busy turn's status shape beyond `{type:"busy"}`, a real pending permission
request, and the TUI's behaviour when a pointer arrives mid-typing. Run one real turn (a free model is enough) before relying on it.

## Command adapter

Config (`a2a-wake.json` -> `command`):

| Key | Meaning |
|---|---|
| `argv` | array; `argv[0]` is the program, run directly: an absolute path or a bare name looked up on the absolute `PATH` entries. Placeholders: `{sessionId}`, `{answerFile}` only |
| `answer` | `"stdout"` (default), `{"jsonPath":"a.b"}` (a dotted path into JSON stdout; last JSON line wins), or `{"file":true}` (the tool writes `$A2A_ANSWER_FILE`, create-once) |
| `okExitCodes` | default `[0]` |
| `env`, `envSet`, `maxOutputBytes`, `answerDir`, `killGraceMs` | as above; stdout (and answer file) cap default 256 KiB; `answerDir` absolute (default `<workspace>/.a2a-answers`); timeout sends SIGTERM to the group, SIGKILL after `killGraceMs` (default 2000) |

Behaviour: prompt on stdin only; process group per turn; timeout and output-cap kill the whole group (`kill(-pgid)`, no `setsid`, works
on bash 3.2 / macOS); leftover group members are killed when the turn ends; pid recorded before the prompt is written. After the prompt
is written nothing is re-run: signal death is `crashed`, a non-zero exit is `failed`, timeout is `timeout`. `reconcile` proves only
`neverSpawned`, or "recorded pid group dead and the create-once answer file exists". Everything else is ambiguous, so prefer
`{"file":true}` where the tool can write a file. No conversation continuity is promised beyond what `{sessionId}` gives the tool.

The answer file lives where the agent can write, so it is read defensively: the answer directory and the file must not be symlinks
(`O_NOFOLLOW`; a planted link to, say, the identity file is never read and mailed), only a regular file is read, and at most
`maxOutputBytes` of it. Answer files are named by the full message id.

Executable rules (both adapters; `validateConfig` plus the host-side `preflight` that `ready()` and `a2a-wake.sh enable` run):
a relative `argv[0]`/`bin` with a slash is refused (it would resolve inside the workspace); the resolved, symlink-followed executable
must lie OUTSIDE the workspace (the agent could rewrite it) and must not be a shell or launcher (`sh bash zsh dash ... busybox env sudo
doas nohup nice timeout xargs stdbuf setsid script time strace ssh awk osascript ...`, compared case-insensitively with version
suffixes stripped, so `/bin/BASH`, `python3.12`, or a symlink `my-agent -> /bin/sh` are caught); interpreters given inline code
(`python -c`, `node -e/-p/--eval`, `perl -e`, `ruby -e`, `php -r`, `npx/npm/pnpm/yarn -c|--call`) are refused, a script file argument
is fine. This is a safety net over operator-owned config, not a sandbox: a renamed copy of a shell cannot be recognised, and a script
argument inside the workspace can still be rewritten by the agent, so keep host scripts outside it. Approve-all environment values
(`GOOSE_MODE=auto`, `CLINE_AUTO_APPROVE=true`, `GEMINI_APPROVAL_MODE=yolo|auto_edit`) are refused in `envSet` and, at `ready()`, in
the effective passed-through environment.

Refused everywhere: `--yes`, `--yes-always`, `-y`, `--yolo`, `--auto`, `--always-approve`, `--force`, `--dangerously-skip-permissions`,
`--full-auto`, `--approval-mode yolo|auto|auto_edit`, `--auto-approve` unless followed by `false`, `--permission-mode
bypassPermissions|dontAsk`, `--ask-for-approval`/`-a never`, `--sandbox`/`-s danger-full-access`, and `key=value` overrides such as
`-c approval_policy=never` or `sandbox_mode=danger-full-access`. Aider's `--yes` therefore cannot be used; run it
read-only (`--dry-run`) or not at all. Example profiles: `openclaw agent exec --message-file - --json --cwd <ws> --state-dir <dir>`
(`jsonPath: final`), `goose run -i - -q --no-profile -n {sessionId} -r`, `gemini -p "" -o json` (`jsonPath: response`).

## Safety model (unchanged, restated)

Peer text is untrusted data. The harness's own permission configuration is the boundary; these adapters never widen it, they only
refuse to configure the "approve everything" switches and decline interactive approvals. Because a declined turn cannot act, a turn that
needs an action ends `needs_approval` and waits for the operator (`a2a-worker.mjs requeue <id>` after acting out of band). Tools that
have no approval model (pi, Aider) must be given a restricted tool set by the operator; this change does not add them as profiles.

## Prior art: reuse or reject

| Item | Verdict | Reason |
|---|---|---|
| Agent Client Protocol | **reuse** (own ~150-line client, no dependency) | verified on four agents; sessions, streaming, permission requests and `session/load` map one-to-one onto the Codex adapter's lifecycle |
| `openclaw/acpx` | reference only | extra dependency and a second session store; useful for per-agent launch quirks |
| `claude-agent-acp`, `codex-acp` | reject | native Claude and Codex adapters have stronger reconcile; the Codex shim is archived |
| MCP | reuse later for read/reply tools (stage 3, not here) | does not start turns |
| Google A2A 1.0 | reject as transport | needs reachable HTTP endpoints, no answer to waking a local harness; the owner decision is no wire change |
| `coder/agentapi`, PTY/tmux nudgers | reject | screen scraping, archived or inject peer text and widen permissions |
| agentgateway and similar proxies | reject for the core | adds a daemon and attack surface for a local stdio plus Nostr design |

## Tests

Hermetic only: `node test/a2a-opencode-session.test.mjs` (OpenCode class A), `node test/a2a-acp.test.mjs` (fake ACP agent in `test/lib/fake-acp.mjs`: streaming, permission, fs probe, cancel,
crash, malformed and oversized output, hang, replay) and `node test/a2a-command.test.mjs` (`test/lib/fake-cmd.mjs`). Both also run a
message through the real Worker. `test/a2a-wake-ops.test.sh` covers `enable --harness acp:...|command`. The fakes prove failure-mode
handling, not real agents. **No live gate exists yet**: run one real turn per profile (OpenCode needs no key) before trusting a profile
in production, and record the version in `PROFILES[...].tested`.

## Registry and contract

`acp` and `command` are entries in the single harness registry (`lib/a2a-harnesses.mjs`): name, config key, `validate`, host-side `preflight`, `create` and contract capabilities (headless: `wake_loaded: yes`, `wake_busy: no`). `loadWakeConfig`, `Worker` and `a2a-worker.mjs check-harness` (which `a2a-wake.sh enable` calls, with `--config`/`--workspace` for the sub-config and preflight) all read it; there is no other harness switch. The worker builds the adapter-contract view (`legacyShim`) for them like for claude/codex; dispatch still uses the adapters' own `runTurn`/`reconcile`.

`opencode-session` is a registry entry too (config key `opencodeSession`, interactive, not enable-able through the generic path: `a2a-wake.sh enable --harness opencode-session ...` hands over to `a2a-bridge.sh register --harness opencode`). Its capabilities are the interactive set (`wake_loaded: yes`, `wake_busy: queue_only`, `wake_unloaded: no`, `wake_app_closed: no`); it is an `async` pointer adapter (`runTurn` returns `pending` once the pointer is observed, the answer is awaited separately). `a2a-worker.mjs check-harness --harness NAME --config JSON` validates any registered harness's sub-config; without `--config` it answers "may `enable` take this harness".

### Guard and stamped answers (OpenCode)

* The adapter honours the worker's `guard()`: before anything is recorded or sent (refusal = `held`, definite), immediately before `prompt_async` (after the durable intent write; still definite, nothing posted) and while waiting for the start (refusal = `held` + `ambiguous`; the pointer was posted, the next owner looks for it by id).
* **Answers are stamped like `a2a-session.mjs reply`** (docs/a2a-identity-model.md): `a2a-session.mjs reply <id> --nonce N` writes ONE create-once answer carrying `owner` (the registered OpenCode session id = the binding's `native_ref`), `epoch` (when a profile binding exists) and `cycle: {inc, gen}` (every new delivery cycle bumps `gen`). Readers use bridge-lib `answerRead` with the delivery record, so an unstamped answer under a binding, an answer of a previous cycle or of a previous owner is `stale` and never relayed. Exit codes follow the Claude reply CLI: 0 published, 2 unknown/not yours/identity changed, 3 closed or window ended, 4 already answered, 5 busy (a previous cycle's answer still occupies the slot: retry), 6 UNCERTAIN (published, but no longer valid for the current cycle/owner: do not resend).
* Known gaps: the CLI caller is authenticated by the pointer's nonce only (an OpenCode shell has no session identity), so `owner` is the REGISTERED session, not a proven caller; the delivery record is `opencode-deliveries/`, not a bridge delivery record, so the cycle stamp is `{inc, gen}` with no `tok`/`owner` evidence; the adapter has no DebrisSweeper (a new cycle removes the previous cycle's answer/tombstone itself).
