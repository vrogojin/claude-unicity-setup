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
| **A** | push into a live session a human is sitting in | Claude (bridge, `docs/a2a-bridge.md`). Planned: OpenCode (server), OpenClaw (gateway), Hermes (runs API), pi (RPC). Not in this change |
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

Hermetic only: `node test/a2a-acp.test.mjs` (fake ACP agent in `test/lib/fake-acp.mjs`: streaming, permission, fs probe, cancel,
crash, malformed and oversized output, hang, replay) and `node test/a2a-command.test.mjs` (`test/lib/fake-cmd.mjs`). Both also run a
message through the real Worker. `test/a2a-wake-ops.test.sh` covers `enable --harness acp:...|command`. The fakes prove failure-mode
handling, not real agents. **No live gate exists yet**: run one real turn per profile (OpenCode needs no key) before trusting a profile
in production, and record the version in `PROFILES[...].tested`.

## Registry and contract

`acp` and `command` are entries in the single harness registry (`lib/a2a-harnesses.mjs`): name, config key, `validate`, host-side `preflight`, `create` and contract capabilities (headless: `wake_loaded: yes`, `wake_busy: no`). `loadWakeConfig`, `Worker` and `a2a-worker.mjs check-harness` (which `a2a-wake.sh enable` calls, with `--config`/`--workspace` for the sub-config and preflight) all read it; there is no other harness switch. The worker builds the adapter-contract view (`legacyShim`) for them like for claude/codex; dispatch still uses the adapters' own `runTurn`/`reconcile`.
