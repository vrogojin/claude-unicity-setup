# A2A hook threat model

Scope: the shell hooks under `claude_conf/hooks/` (deployed to `<project>/.claude/hooks/`) and the Node code that spawns them
(`lib/a2a-hook-exec.mjs`, `a2a-outbound-guard.mjs`, `a2a-worker.mjs`, `a2a-thread-runtime.mjs`; helper `lib/a2a-hook-env.mjs`).

## What is trusted

The hook environment is trusted **like the user's own shell**: `PATH`, exported functions, `BASH_ENV`/`ENV`, `NODE_OPTIONS`,
`LD_PRELOAD` and the files under the project. Whoever can write that environment already runs code as the user and can call
`node lib/sphere-helper.mjs send-dm` directly with the readable identity, so no privilege boundary is crossed. A shell script
cannot defend against its own environment: bash imports exported functions for **every** name (`bash`, `jq`, `.`, `source`,
`declare`, `unset`, `command`, `builtin`...), and they win over builtins, so a cleanup loop cannot protect itself.

## What the hardening is for

The scrubs and fail-closed loads defend against **stale or accidental** inherited definitions of our own names and against
half-deployed or partly upgraded hooks, not against an adversary who writes the environment:

* the sealed `a2a-common.sh` load (unset inherited `_tc_*`/`team_*`, load, verify the required functions, reject readonly
  copies, `exit 3`): every wrapper that can send or launch uses it (`a2a`, `a2a-wake`, `a2a-bridge`, `a2a-identity`, `a2a-thread`,
  `a2a-share`, `a2a-proactive`, `daemon-session`, `ticket`, `classify-inbound`);
* inherited `_ar_*`, `registry_*`, `_pflock*` functions are discarded before `agent-registry.sh` loads (a failed load leaves them
  undefined, never foreign); `_tk_*` likewise in `ticket.sh`;
* every directory resolver runs `CDPATH= cd --`, so an exported `CDPATH` cannot print a second path into `A2A_HOOK_DIR`;
* the libraries `team-coord.sh` / `remote-coord.sh` unset `BASH_ENV`/`ENV` only when **run** as a script, never when sourced
  (a caller's environment is not ours to change); the executable wrappers unset them for their children.

A failed load exits **3** (never `|| true`). `on-dm.sh`/`on-group-message.sh` propagate it, the daemon retries from the spool
with backoff and, after `A2A_MAX_HOOK_ATTEMPTS`, parks the record as `failed` (`a2a-inbox.mjs rewind` re-arms it).
`classify-inbound.sh` treats a `ticket.sh ingest-*` exit 3 (engine load) or 75 (lock timeout) as a classify failure for the same
reason: the redeem is not consumed and the message is retried; ticket-level refusals (exit 1/2) stay final.

## Where we do sanitize: the Node spawn path

The daemon is long-lived and inherits whatever environment the session that started it had, and every inbound-triggered send
(classify -> team/rc auto-replies, ticket denials, the outbound guard) runs through a hook it spawns. So Node spawns our hooks as

    bash -p <hook> ...        with BASH_FUNC_*, BASH_ENV, ENV, SHELLOPTS, BASHOPTS, POSIXLY_CORRECT, CDPATH, GLOBIGNORE removed

(`hookBashArgs` / `hookSpawnEnv` in `lib/a2a-hook-env.mjs`). Privileged mode (`-p`) makes bash ignore `BASH_ENV`/`ENV`, imported
functions and `SHELLOPTS`/`BASHOPTS` when uid == euid (always true here). Verified on bash 5.2 and bash 3.2 (the macOS emulation
harness) and Git Bash; the hooks do not rely on any of the dropped variables. `test/a2a-hook-env.test.mjs` proves that exported
`bash`/`jq` shadows and a `BASH_ENV` file do not take effect through `runHook`, with a control run showing they do under plain
`bash`, and fails if a new `spawn('bash', ...)` of a hook in `lib/` omits `-p`.

Not covered, by design: `PATH` (a fake `dirname`/`jq`), `NODE_OPTIONS` (code injected into the helper), the file system. The
user-invoked front door `bin/a2a` (and `a2a-desktop-cli.mjs`) runs the user's own bash with the user's own environment and is
exempt. Direct invocations (`bash .claude/hooks/a2a.sh ...`, the Claude Code settings hooks) run in the caller's environment:
the in-script defences above apply, nothing more.
