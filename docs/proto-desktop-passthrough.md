# PROTOTYPE: Claude -> Codex Desktop -> Claude A2A pass-through

Status: **prototype; one live testnet round trip passed on native Windows Codex Desktop on 2026-12-10.** Branch `proto/codex-desktop-passthrough` =
PR #104 at `4c43f9a` (`feat/a2a-desktop-claim-receipt`, round-2 review fixes) + PR #112 at `807c4fb` (`feat/a2a-desktop-answer-consumer`; its import of
`claimReceipt` is re-pointed to `a2a-desktop-state.mjs`, where #104 moved it) + the prototype wiring below. The proper track (PRs #87, #95, #104,
#112, under review) replaces it; this branch is built so that switching is a checkout update, not a re-pairing (see "Swap to the proper stack").

## Validation record: native Windows single-message canary

**PASS (2026-12-10).** A signed testnet request from the disposable Claude identity automatically started a turn in the original native Codex Desktop thread. Codex called the project-local MCP read and reply tools once each and sent one matching `PONG`. The bridge automatically woke the same initiating Claude session, which read and acknowledged that one reply without manual polling. Nobody clicked or typed during the live exchange; there was no resend.

| Check | Evidence |
| --- | --- |
| Tested revision | `d0037a1be9d181bc8604dc6e795eeee139c541ff` |
| Build and scope | Native Windows Codex Desktop, bundled CLI `0.174.0-alpha.17`; isolated project, testnet and chat-only peer grant; no control proxy or production configuration changes |
| Preflight | Windows `jq 1.8.2` with binary-output shim; user-wide A2A MCP absent; daemon and worker healthy; local MCP arm passed and its nonce was revoked before the canary |
| Desktop | One claim receipt for the original thread and its new turn; inbound ledger reached `replied`, with one relay-accepted reply |
| Claude | Same session woke and read the matching reply once; outbound stages include `reply_read_by_harness` and `reply_received` |
| Timing | Sent at 14:37:51 UTC; Desktop claim at 14:38:45 UTC; Claude reply read at about 14:39:07 UTC, roughly 76 seconds end to end |

The temporary listener and worker were stopped after confirmation. This result covers one message with Codex Desktop already open. Repeated delivery, a busy or closed Desktop thread, duplicate and gap recovery, other hosts, and production readiness remain unverified. Keep the single-canary evidence separate from the sequencing and busy checks in step 7.

Goal: the claude-orchestrator session sends an A2A message to a DISPOSABLE Unicity identity whose wake harness is a Codex Desktop thread; the Desktop thread
is woken by a queued pointer, reads the message through the a2a MCP server, answers once, and the answer travels back to the SAME Claude session as the
normal relay-confirmed `a2a.reply`, which wakes it.

Path: relay -> daemon -> `classify-inbound.sh` (sole authorization decider) -> ledger `queued` -> worker (harness `codex-desktop`) -> Desktop adapter
`bundled-cli` + `observe:"receipt"`: `codex queue --thread <bound uuid> --message <pointer with nonce>` (blind queue add, no observer) -> Desktop runs
the pointer as a turn -> model calls MCP `a2a_read {id, nonce}` (caller = `_meta["x-codex-turn-metadata"]` thread+turn, written by Codex) -> claim receipt
+ body (UNTRUSTED framing) -> model calls `a2a_reply {id, nonce, text}` -> create-once answer file -> `DesktopAnswerConsumer` -> worker `markConsumed` ->
outbox -> relay-confirmed reply -> the orchestrator's bridge wakes its session.

Owner refinements (2026-12-09): prove Claude -> Desktop -> the SAME Claude session, plus a short loop (6 sequential round trips and 2 messages sent while
Desktop is busy, fixed synthetic text). Both ends are NEW disposable identities with a NEW grant only between them. Inherited open findings are accepted
as-is, except anything that allows a double send, a body served to the wrong turn, or an unauthenticated reply (fixed, see "Corners cut").

## Gap list

What was missing between the combined #104 + #112 branch and a Desktop session that wakes and answers, and the decision per gap.

| # | Gap | Decision | Notes / risk |
|---|---|---|---|
| G1 | `codex-desktop` is not in `lib/a2a-harnesses.mjs`; the worker cannot construct it (the #112 tests compose adapter + consumer by hand) | **built** | `lib/a2a-desktop-harness.mjs` (`DesktopHarness` = adapter `submit` + consumer `awaitAnswer`/`reconcile`), one registry entry, config key `codexDesktop` |
| G2 | `loadWakeConfig` drops unknown sections: `codexDesktop` never reaches the harness | **built** | one-key touch point in `lib/a2a-worker.mjs` |
| G3 | Result mapping adapter -> worker statuses | **built** | accepted = `pending` (answer awaited), busy = `busy` (rewind + retry, nothing sent), ambiguous / released = `crashed` (ledger `ambiguous`, never resent), definite refusal = `failed` before start (the adapter record says nothing was sent), claim lost = `held` |
| G4 | Recovery: the consumer's `reconcile` is always `pending`, so a crash between `dispatched` and the submit waits a whole window | **built** | no adapter record at all (written BEFORE the CLI runs) = verified absent = re-dispatch; anything else falls through to the consumer |
| G5 | MCP tool surface for Desktop | **already present** (#104 `lib/a2a-mcp.mjs` + `A2A_DESKTOP_STATE_DIR`) | the separate PR #88 server is not used |
| G6 | Installing the MCP server into Desktop's config | **built (project-local)** | `mcp-config --workspace DIR --write --server-name <unique>` writes `DIR/.codex/config.toml` for the test thread's project only (G25); the global user config is a marked fallback that needs the coordinator's go |
| G7 | Enable path | **built** | `a2a-wake.sh enable --harness codex-desktop` -> `a2a-desktop-harness.mjs enable` (validates, writes `a2a-wake.json` atomically, keeps the first backup); `--peers`/`--workspace` are refused for this harness |
| G8 | Config validation | **built** | adapter `validateConfig` + prototype rules: `bundled-cli`, `receipt`, exactly one binding keyed by this agent's 64-hex pubkey |
| G9 | Doctor line | **built** | `desktop:` line; `codex_desktop_pointer_unclaimed` (> 5 min), `codex_desktop_ambiguous` (ambiguous, corrupt, or a submit stuck > 10 min; an in-flight submit is NOT a warning), full ids |
| G10 | Bridge wiring | **deferred** | not needed: plain worker harness, run in the foreground on the VM |
| G11 | Delivery of config to the Windows VM | **cut corner** | runbook steps; `setup.sh` gained `SETUP_SKIP_GROUP=1` / `SETUP_SKIP_SERENA=1` for an isolated install |
| G12 | Cross-process per-thread submit lock (PR #95) | **deferred** | exactly ONE worker per state dir (the worker's session lease enforces one per project) |
| G13 | Operator release of a stuck pointer | **built** | `release` / `clear-ambiguous --id <full id or unique prefix>`; `status` lists full ids |
| G14 | Threads on the Desktop side | **deferred** | Desktop replies are plain `a2a.reply`; an incoming thread message is still served (envelope validated, parents checked) |
| G15 | Inherited findings that could double-send, serve a body to the wrong turn, or accept an unauthenticated reply | **fixed (most in #104 `4c43f9a`, the rest here) + direct tests** | see "Corners cut"; `test/a2a-desktop-proto-fixes.test.mjs` |
| G22 | `a2a_read` framing: #104 serves the worker's own prompt from `session-prompts/<id>.txt` when it exists (degraded framing otherwise) | **built** | the harness stages the worker's prompt (registry label, capabilities, thread context, MCP `replyHow`) there, 0600, BEFORE the pointer is queued |
| G16 | Version gate for the VM build (bundled codex-cli `0.174.0-alpha.17`, Desktop 26.1201.5006.0) | **built** | `PROTO_PINNED_VERSION = '0.174.0-alpha.17'` is the default `acceptedVersions`; exact string (`-alpha.18`, `0.174.0`, `0.174.1-alpha.17`, `0.163.0` refused; tested) |
| G17 | Transport probe that sends nothing to a real thread | **built** | `a2a-desktop-harness.mjs probe --codex-bin <exe> [--reach]` (runbook step 1) |
| G18 | Node v26 on the VM (v26.13.0) | **checked on Linux only** | no removed/deprecated API in `lib/`; the desktop + worker suites were run on the author's Linux host under the default Node v22.23.4 and under the official v26.13.0 linux-x64 binary (npm package `node-linux-x64@26.13.0`, on PATH for the hooks too). Node v26 on Windows is unverified |
| G19 | Native Windows paths (`C:\...`) | **fixed** | the worker's workspace check required a leading `/`, so the generated config could not start the worker on Windows; now `isAbsPath` is platform-aware (win32: drive or UNC; POSIX unchanged), with tests using an injected platform |
| G20 | CRLF checkouts on Windows (`core.autocrlf=true`) | **fixed** | `.gitattributes` forces LF for `*.sh *.mjs *.js *.json *.toml *.service setup.sh`; runbook clones with `-c core.autocrlf=false`; `probe` fails on CRLF in `claude_conf/hooks/*.sh` or `setup.sh` |
| G21 | Rollback on Git Bash | **fixed** | `stop_worker` no longer treats a failed MSYS `kill -0` as "stopped": on MINGW/MSYS/Cygwin only a SUCCESSFUL `tasklist /FO CSV` enumeration (path conversion off) that prints the `No tasks` line counts as gone; a pid line, a failed or garbled enumeration refuse (`cannot verify`); `A2A_WAKE_CONFIRM_STOPPED_PID=<pid>` is the explicit operator override; tested |
| G24 | jq on Windows (a native jq.exe writes CRLF under Git Bash unless `-b`; UNIBRO-WIN now runs the official portable jq 1.8.2) | **built** | prerequisite: official jq >= 1.7 (`winget install --id jqlang.jq -e`; `-b` exists since 1.7). The hooks are not patched: `proto-shim/jq` (bash 3.2, resolves the next real jq on PATH, never itself; `exec jq -b "$@"`, or `| tr -d '\r'` with pipefail for a jq without `-b`) is put first on PATH by `env.sh`; a recursion guard (`A2A_JQ_SHIM_ACTIVE`) stops a second copy of the shim on PATH with exit 126; `A2A_JQ_SHIM_MODE=binary` (cached by step 1a) makes each call ONE jq process. The probe reports raw jq (present, version, CRLF with/without `-b`) and the shim path separately; tested with fake jq builds (`test/proto-jq-shim.test.sh`, `a2a-desktop-proto-fixes`) |
| G25 | MCP server registration without touching the shared Desktop config | **built** | `mcp-config --workspace DIR --write` writes `DIR/.codex/config.toml` (project-local, trusted projects only, documented by Codex); `--target global` is a marked fallback that requires the coordinator's go; the arm check (3b) proves the load without a restart |
| G27 | Pointer and arm checks must name the project-local server | **built** | `codexDesktop.mcpServerName` (enable `--mcp-server-name`, forwarded by `a2a-wake.sh`) makes the pointer say "the MCP server <name> tool a2a_read"; step 3a STOPs when `user-mcp-check` finds any a2a* server in the USER config (tables, quoted names, dotted keys, inline entries, `mcp_servers = {...}`, `[profiles.<p>.mcp_servers.*]`, and ANY server whose command runs `a2a-mcp.mjs`); an unreadable user config is a STOP (fail closed) |
| G26 | Ambiguous must stay held | **built** | defaults `releaseOnWindowEnd`/`releaseOnShutdown` = false: a window that ends with no claim keeps the delivery (ledger `dispatched`, nonce valid, gate held, `cdx-windowend-<marker>.json`), `status`/doctor list it HELD with full id, age and evidence; a late claim is served and its answer relayed; only an operator `release`/`clear-ambiguous` ends it (`ambiguous`); the old behaviour is opt-in; tested |
| G23 | Outstanding pointers after a stop / rollback | **fixed** | a graceful worker shutdown releases every outstanding UNCLAIMED delivery (nonce revoked, tombstone), so a stale queued pointer cannot read or answer; a claimed one survives; a released delivery reconciles to `ambiguous` at the next start; `codexDesktop.releaseOnShutdown:false` opts out; tested (e2e + unit) |

### If the adapter's transport cannot reach Desktop's app server on the VM

The prototype route does **not** use `codex app-server proxy` (the route that failed on UNIBRO-WIN with os error 10050). In receipt mode the adapter never opens
an observer connection: its only external call is the bundled CLI, `codex.exe queue --thread <uuid> --message <pointer>`, and the CLI finds Desktop's app
server by its own means. If that call cannot reach it:

* **The CLI cannot start** (bad path, Store package not executable, a `.cmd` shim): `cli_spawn_failed`, nothing sent, retried `maxDispatchAttempts` times, then `failed`.
* **The CLI starts but exits non-zero**: the adapter cannot tell "refused" from "queued then crashed", so the delivery is `ambiguous` and never resent. Every
  message would end `ambiguous`: safe but useless. This is why runbook step 1 probes first.
* **The probe's `reach` PASS** only shows that `codex queue` reaches a thread-aware app server, not that it is Desktop's own; only the step 6 claim proves that.
* **The CLI exits 0 but queued into a server that does not own the thread** (for example an embedded fallback): no claim arrives; the pointer is `unclaimed`,
  the window ends, the delivery is released. Visible in `status` / doctor; nothing resent.

Fallback routes, cheapest first (none built; each needs its own canary):

| Route | What it is | Cost | Risk |
|---|---|---|---|
| R1 `codex queue` (current) | bundled CLI, its own route to Desktop's server | built | unverified on UNIBRO-WIN (proven only on Rocinante); the step 1 probe answers it |
| R2 `codex queue --remote <addr>` | the CLI talks to an explicit app-server WebSocket address | small (one argv pair + config key), only if the bundled CLI lists `--remote` (the probe reports it) | needs a listener that owns the thread; Desktop's loopback listeners are unidentified and connecting to them is rejected by design (docs/a2a-codex-desktop.md); WebSocket on TCP is "experimental and unsupported" upstream |
| R3 another socket/pipe route | dial the AF_UNIX control socket from Node, or a named pipe | medium | Node on Windows treats a path as a named pipe, not AF_UNIX; 10050 points at the AF_UNIX path itself; no Desktop named pipe is known; not recommended |
| R4 `embedded` transport (exists, OFF) | a private `codex app-server --listen stdio://` on Desktop's CODEX_HOME | config only | upstream `codex queue` forbids it while a daemon answers; a second writer on the thread; Desktop may never run an item another server wrote |
| R5 no wake, polling | a loop prompt that calls `a2a_read` | none | not a wake; out of scope |

### Windows: what remains unverified

Nothing below has run on native Windows; CI runs Ubuntu and macOS (plus a bash 3.2 emulation), and `test/windows-hooks.test.sh` is an emulation.

* The daemon -> `on-dm.sh` -> `classify-inbound.sh` -> `jq` intake under Git Bash with native `node.exe` and `jq.exe` (the probe's `bash`, `jq`, `bash+jq` lines check the basics).
* **State dir split.** Node resolves `stateDirFor()` to `/tmp/claude/<key>`, which on Windows means `C:\tmp\claude\<key>` with a key hashed from `c:\...`;
  the bash hooks use Git Bash's `/tmp` with a key hashed from `/c/...`. The durable ledger (`<project>/.claude/agent/a2a/`) is shared, so wake works, but the
  daemon's pid/heartbeat/seen files and the hooks' state files live in different directories, and `a2a-wake.sh disable` writes rolled-back work items to
  the Node directory, where `/process-agent-requests` (bash) does not look. The ledger still marks those records `review` (visible in the doctor).
* Create-once files use hard links (NTFS supports them); directory fsync is skipped on Windows.
* `spawn('codex.exe', ['queue', '--thread', uuid, '--message', <multi-line text with quotes>])` without a shell (Node quotes arguments for CreateProcess).
* Desktop loading a PROJECT-LOCAL `.codex/config.toml` MCP server for a new thread in a newly trusted project without a restart (step 3b demonstrates it).
* Desktop spawning `node.exe lib/a2a-mcp.mjs` from `config.toml`, passing `_meta["x-codex-turn-metadata"]` and honouring `default_tools_approval_mode`
  (that key was used by the codex-session pilot on CLI 0.163.0, spike S6; unverified on Desktop 0.174).
* jq on Windows: MSYS still converts arguments that look like POSIX paths for a native jq.exe (for example `--arg p /tmp/x` arrives as `C:/.../tmp/x`); file
  arguments need that conversion, so the shim leaves it on; a hook that compares such an `--arg` value inside jq could see the converted form.
* jq on Windows: the official jq.exe honouring `-b` (UNIBRO-WIN, jq 1.8.2: CRLF without `-b`, none with `-b`, shim LF: reported by the operator), the shim found first on PATH inside the bash.exe that a native `node.exe` (daemon, worker) spawns
  (Windows PATH -> MSYS PATH conversion at bash start), and the shim's per-call overhead under MSYS forks.
* `tasklist` PID checks from Git Bash (which stream the `No tasks` line uses: both are read); Ctrl-C in a mintty window reaching a native `node.exe` as SIGINT
  (if it does not, the shutdown release does not run: release by hand as in step 8); Node v26 on Windows.

## What the end-to-end hermetic tests prove

`node test/a2a-desktop-passthrough.test.mjs` and `node test/a2a-desktop-proto-fixes.test.mjs` (both in both CI lists). Real in the e2e test: `a2a-send` on the
Claude side, intake on both ends (`a2a-inbox.mjs put` + `on-dm.sh` -> `classify-inbound.sh`), two real Workers (Claude side harness `claude` with
`test/lib/fake-claude.mjs` standing in for the interactive session; Desktop side harness `codex-desktop` built by the registry from the config `enable`
wrote), the stdio MCP server process `lib/a2a-mcp.mjs` with `A2A_DESKTOP_STATE_DIR`. Fake: one shared transport log (`test/lib/fake-helper.mjs`, the
"relay"), a `codex` binary (queue appends to the thread queue; it knows only the bound thread; `app-server proxy` fails with 10050), and a Desktop "model"
that runs each queued pointer as one turn: `a2a_read` with Codex turn metadata, then `a2a_reply`.

| Test | Asserts |
|---|---|
| one round trip | one `codex queue` call / one pointer -> one claim receipt (turn-1) -> body with UNTRUSTED framing -> answer relayed exactly once (outbox `sent` with a relay event id, ledger `replied`) -> it reaches the SAME Claude agent (outbound ledger `relay_accepted`, `reply_received`, `reply_read_by_harness`; its harness turn saw the answer); extra pump rounds change nothing |
| short loop | 2 messages while Desktop is busy: ONE pointer queued (per-thread serial gate), the second waits; both answered afterwards; then 6 sequential round trips; 8 answers, each once, in order, 8 pointers |
| worker crash mid-flow | a killed worker (no shutdown code) restarted after the pointer and again after the claim: no second pointer; the later answer relayed once |
| operator shutdown | Ctrl-C/SIGTERM (`stop('signal')`) releases the unread pointer (read and reply refused, message `ambiguous` at the next start, never resent); a claimed delivery survives and its answer is relayed once |
| lease-loss stop | a stop without a signal (the lease-lost path) releases nothing: the pointer stays readable and the next lease holder relays the answer once |
| ambiguous stays held (default) | window end with no claim: ledger stays `dispatched`, `status` lists it HELD with its full id and evidence, nonce valid, thread gate held (the next message is not queued), nothing released or resent; the pointer runs late and its answer is relayed once; an operator `release` ends it `ambiguous`; `releaseOnWindowEnd:true` and `releaseOnShutdown:true` restore release (opt-in); a default operator shutdown releases nothing |
| unknown outcome | `codex queue` queues then exits non-zero: ledger `ambiguous`, never resent (also after a restart), the stray pointer's read is refused, nothing relayed |
| forged turn | another thread id or no Codex metadata: no body, reply refused; another turn of the bound thread cannot answer |
| Claude thread messages | `a2a-send --new-thread`, then `--thread <tid> --reply-to <mid>`: both round trip through the Desktop identity |
| probe + pin | pinned prerelease passes exactly, neighbour builds fail; `--reach` never targets the bound thread and queues nothing |
| proto fixes (separate file) | the default hold (window-end marker, nonce live, late claim proceeds, operator release ends it); shutdown release only with opt-in + signal; `mcp-config` project-local block (create-only, `.git` root, pinned state dir) and the marked global fallback; corrupt current record -> ambiguous with zero CLI calls and reconcile `unknown`; invalid-shaped foreign record -> busy; revoked nonce -> "no such message" for read/reply/ack and the codex-session authorizer is never consulted; interrupted release (both orders) finished by a re-run and a released marker refused by `a2a_read`; replaced nonce revoked; held parent pending, claimed parent delivered, unreadable dir pending; tombstone write failure -> timeout; window timeout without a claim releases the delivery, a claimed one is left alone; win32/POSIX workspace check with an injected platform; TOML strings, id prefixes, status buckets, reach classification |

Not proven hermetically: anything about a real Desktop or native Windows (see the list above). The live canary exists for exactly these.

## Windows operator runbook (Unibro, UNIBRO-WIN). NOT executed by the author.

Two ends, both NEW and DISPOSABLE: **proto-claude** (a new identity profile owned by the claude-orchestrator session) and **proto-desktop** (a new project and
identity on the VM). The only grant created is `chat` between these two. Every place the procedure touches shared state is listed in "Effects and how to
undo them" below; read it before step 1b. Use a NEW Desktop thread created for this test, never a working thread.

Conventions:
* Git Bash on the VM; everything under `$HOME/a2a-proto` (= `%USERPROFILE%\a2a-proto`, readable only by your user by default; do not use `C:\a2a-proto`,
  whose inherited ACL gives Authenticated Users modify rights).
* `REVIEWED_SHA` is the commit the coordinator hands you; never check out the moving branch.
* **Guarded blocks.** Every block that creates or changes something runs inside `( set -euo pipefail; ... )`: a failed precondition prints `STOP: ...` and
  ends the WHOLE block, so nothing after it runs. Values later steps need are written to an env file (`$HOME/a2a-proto/env.sh` on the VM,
  `$HOME/a2a-proto-orch/env.sh` on the orchestrator host) and every later block starts by sourcing it. A block that printed `STOP` or ended with a non-zero
  status: stop the procedure, keep the output, report it. No step needs a retry loop.
* **Explicit targets.** Every command that could act on a project names it (`CLAUDE_PROJECT_DIR=...`, `--project`, `--id`); `a2a-wake.sh` additionally
  refuses `enable`/`disable` for codex-desktop when an inherited `CLAUDE_PROJECT_DIR` is not the project its hooks belong to. The only commands run against
  the orchestrator's own session/project are `identity create` (creates a NEW profile) and the read-only `a2a-bridge.sh status`.

### 0. Prerequisites (VM)

* Codex Desktop 26.1201.5006.0 signed in; the absolute path of its bundled `codex.exe` (the one whose `--version` printed `0.174.0-alpha.17`). It must be the
  real `.exe`, not a `.cmd` shim. Git for Windows (Git Bash 5.3.15 reported), Node v26.13.0.
* **jq 1.7 or newer, the official Windows build**: `winget install --id jqlang.jq -e` (PowerShell), then open a NEW Git Bash. jq 1.7 is the first release with
  `--binary`/`-b` (jq 1.7 release notes: "Add --binary/-b on Windows for binary output. To get \n instead of \r\n line endings."; manual v1.7: "Windows
  users using WSL, MSYS2, or Cygwin, should use this option when using a native jq.exe, otherwise jq will turn newlines (LFs) into carriage-return-then-newline
  (CRLF)"; the 1.6 manual and release notes have no such option). Verify in Git Bash:
  ```bash
  jq --version                                   # jq-1.7 or later
  printf '{"a":"x"}' | jq -b -r .a | od -c       # must show:  x  \n        (no \r)
  printf '{"a":"x"}' | jq -r .a | od -c          # a native jq.exe typically shows  x  \r  \n : that is why the hooks run through the shim below
  ```
* **The jq PATH shim.** The hooks call `jq` in hundreds of places and compare its output byte for byte, so they are not patched: `proto-shim/jq` (in the clone)
  runs the real jq with `-b` (or strips CR from a jq without `-b`), passing stdin, stdout, stderr and the exit status through. Every VM window that runs
  `setup.sh`, a hook, the daemon or the worker must have `$CLONE/proto-shim` FIRST on PATH: step 1 writes `export PATH="<clone>/proto-shim:$PATH"` into
  `env.sh`, and every later block sources `env.sh`. The daemon spawns the hooks with its own environment (`spawn('bash', [hook], { env: { ...process.env } })`),
  and the worker runs `agent-registry.sh` the same way, so they inherit the shim from the window they were started in. The MCP server Desktop starts does not
  run jq.

### 1. VM: TRANSPORT-ONLY probe (sends nothing to any real thread; no identity, no config, no daemon)

```bash
export REVIEWED_SHA='PASTE-THE-40-HEX-SHA'  CODEX='C:\Path\To\codex.exe'      # edit both values first; the block refuses placeholders
( set -euo pipefail
  [[ "$REVIEWED_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "STOP: REVIEWED_SHA is not a 40-hex commit sha"; exit 1; }
  [ -f "$(cygpath -u "$CODEX")" ] || { echo "STOP: CODEX does not point at an existing file"; exit 1; }
  [ ! -e "$HOME/a2a-proto" ] || { echo "STOP: $HOME/a2a-proto already exists (this procedure needs NEW directories)"; exit 1; }
  mkdir "$HOME/a2a-proto" && cd "$HOME/a2a-proto"
  git clone -c core.autocrlf=false https://github.com/vrogojin/claude-unicity-setup.git clone
  cd clone && git -c advice.detachedHead=false checkout --detach "$REVIEWED_SHA"
  [ "$(git rev-parse HEAD)" = "$REVIEWED_SHA" ] || { echo "STOP: HEAD is not $REVIEWED_SHA"; exit 1; }
  npm install
  printf 'export CODEX=%q REVIEWED_SHA=%q CLONE=%q\n' "$CODEX" "$REVIEWED_SHA" "$HOME/a2a-proto/clone" > "$HOME/a2a-proto/env.sh"
  printf 'export PATH="$CLONE/proto-shim:$PATH"\n' >> "$HOME/a2a-proto/env.sh"     # the jq shim, first on PATH for every later block (expanded when sourced)
  echo "step 1 setup OK"; git rev-parse HEAD )
. "$HOME/a2a-proto/env.sh"; cd "$CLONE"
node lib/a2a-desktop-harness.mjs probe --codex-bin "$CODEX"          # command 1: local checks only (runs even without jq; FAILs jq with the install text)
# OPTIONAL command 2 (not needed for the live phase): also queues to a fresh RANDOM thread id
#   node lib/a2a-desktop-harness.mjs probe --codex-bin "$CODEX" --reach
```
Once command 1 says `PROBE RESULT: PASS`, cache the shim mode and time the shim (step 1a):
```bash
( set -euo pipefail; . "$HOME/a2a-proto/env.sh"; cd "$CLONE"
  OUT1="$(node lib/a2a-desktop-harness.mjs probe --codex-bin "$CODEX")" || { printf '%s\n' "$OUT1"; echo "STOP: probe command 1 did not pass"; exit 1; }
  printf '%s\n' "$OUT1" | grep -q '^PASS jq shim mode: .*export A2A_JQ_SHIM_MODE=binary' || { echo "STOP: no 'jq shim mode' line (raw jq does not honour -b)"; exit 1; }
  grep -q '^export A2A_JQ_SHIM_MODE=binary$' "$HOME/a2a-proto/env.sh" || echo 'export A2A_JQ_SHIM_MODE=binary' >> "$HOME/a2a-proto/env.sh"
  . "$HOME/a2a-proto/env.sh"; T0=$(date +%s%N)
  for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40 41 42 43 44 45 46 47 48 49 50; do printf '{"a":1}' | jq -c .a >/dev/null; done
  MS=$(( ($(date +%s%N) - T0) / 50000000 )); echo "jq via the shim: ${MS} ms per call; one intake runs roughly 120 jq calls (classify-inbound ~69, on-dm ~29, agent-registry ~26)"
  [ "$MS" -le 400 ] || echo "WARNING: ${MS} ms per call: one intake may take $(( MS * 120 / 1000 )) s; keep A2A_HOOK_TIMEOUT_MS=240000 for the daemon (step 4) and report the number" )
```
Expected: well under 100 ms per call on a normal VM (about 12 s per intake at 100 ms). The daemon is started with `A2A_HOOK_TIMEOUT_MS=240000` for the
canary in any case (step 4), so a slow intake is retried instead of being cut at the default 60 s.
Paste back `git rev-parse HEAD` and the full output of both probes. Reading it (one `PASS|FAIL|INFO <check>` line each, then `PROBE RESULT: PASS|FAIL|INCONCLUSIVE`):
* `node`, `checkout` (modules import, entry points syntax-check), `line endings` (no CRLF in hooks/`setup.sh`), `deps`, `bash`: the checkout can run here.
* `jq`: `jq present: yes|no; version: ...; emits CRLF without -b: yes|no; with -b: yes|no|n/a`. FAIL (with the exact install text) when jq is missing, rejects
  `-b` (older than 1.7) or still writes CR with `-b`. `jq shim`: the jq the hooks will actually run (the shim first on PATH) gives LF output that compares
  equal inside bash; FAIL otherwise. `bash+jq (no shim)`: INFO when raw jq does not compare equal (expected for a native jq.exe; the shim is what counts).
  Command 1 reports every other check even when jq is missing; send that output, install jq, and re-run it until `jq` and `jq shim` are PASS.
* `codex --version`: PASS only for exactly `0.174.0-alpha.17`. `codex queue --help`: the `queue --thread --message` form exists (it also notes `--remote`, fallback R2).
* `reach` (OPTIONAL command 2 only; attempted only if the `codex --version` and `codex queue --help` checks passed, it is not gated on jq): connection, socket, pipe, "no such file", daemon and embedded-server
  messages are checked FIRST and are **FAIL**; **PASS** only when a server rejected the random id with a thread-lookup error naming that uuid. PASS shows
  that `codex queue` reaches *a* thread-aware app server; it does **not** prove it is Desktop's own server (only the step 6 claim does). An item ACCEPTED for
  the random id is FAIL (stop and report; it targets no real thread). Anything else is INFO (`INCONCLUSIVE`): paste it back.

Continue with `PROBE RESULT: PASS` from command 1 and step 1a done. The live phase (step 6) does not require command 2.

### 1b. Orchestrator host: create the disposable Claude end and an invite ticket

**What `a2a.sh identity create --name proto-claude --register` does to THIS session** (read from `lib/a2a-identity.mjs` `_mintProfile`, `main`/`maybeRegister`
and `lib/a2a-bridge.mjs` `register`; nothing was run):
* `create` mints a NEW keypair into a NEW profile `~/.unicity-a2a/identities/<id8>/` and writes a `binding.json` whose `native_ref` is THIS Claude Code
  session's id: the session becomes the owner of proto-claude ("one session = one ID": it is refused if this session already owns an active profile). It
  copies `agent_nametag` (set to the new name), `owner_npub` and the `group` block (relays are under `group`; a top-level `relays` key is not copied) from the
  current project's `config.json`, and copies its `daemon.json`; it does NOT touch the project's `identity.json`, peer registry, grants, `a2a-wake.json`,
  daemon or bridge registration. The shared identity index is updated.
* After it, anything that asks "which identity is THIS session" without naming one resolves to proto-claude: `a2a.sh identity show` and `identity root`
  (the skill pattern `CLAUDE_PROJECT_DIR="$(a2a.sh identity root)"`) now return the PROFILE (before, `root` refused and `show` showed the legacy project
  identity). The legacy project identity keeps working unchanged whenever it is named explicitly (`--project <orchestrator project>`, or `CLAUDE_PROJECT_DIR`
  = the project): a legacy root has no binding and no owner gate.
* `--register` (= `a2a-bridge.mjs register --project <PROFILE>`) adds ONE registry entry keyed by proto-claude's pubkey pointing at this session, switches the
  PROFILE's own `a2a-wake.json` to the session harness (enabled), and starts the host bridge if none runs; the bridge then supervises a daemon and a worker
  for the profile. The orchestrator project's own registration entry (a different pubkey) is not touched. Pointers for both identities wake the same session;
  `a2a-session.mjs read/reply` resolve each pointer to its own identity (per-message project), so answers go out as the right identity.
* Cleanup (`revoke`) ends delivery for proto-claude only; afterwards `identity show` in this session still shows the revoked profile until the session is
  restarted (harmless; the legacy identity is unaffected).

**Risk for the live orchestrator identity:** no write to its keys, registry, grants, wake config or registration. The residual risk is behavioural: while
proto-claude is bound, an agent or skill in this session that relies on `identity root`/`identity show` would act as proto-claude. The safe sequence below
therefore (1) checks the session owns no profile, (2) creates WITHOUT `--register` and checks, (3) records the bridge state, (4) registers explicitly, (5)
verifies the orchestrator's own registration entry is byte-identical before and after. `identity root` is used exactly once, BEFORE create, as a read-only
check that the session owns no profile; it is never used to choose a target (every command names
`$PROFILE` or the orchestrator project explicitly). If the owner wants ZERO binding change on the orchestrator session, run 1b from a THROWAWAY Claude
Code session started in the orchestrator project instead: identical commands; the reply then wakes the throwaway session, not the orchestrator (the
"same session" goal is given up).

Run inside the claude-orchestrator Claude Code session, from its project root:
```bash
export ORCH_CLONE='/abs/path/to/your/claude-unicity-setup/clone'      # edit first: the clone whose lib/ this session uses
export TEAM_SPHERE_HELPER="$ORCH_CLONE/lib/sphere-helper.mjs"          # the profile's hooks cannot find the helper on their own (its config has no transport.helper_path)
( set -euo pipefail
  [ -f "$ORCH_CLONE/lib/a2a-send.mjs" ] || { echo "STOP: ORCH_CLONE is not a claude-unicity-setup clone"; exit 1; }
  # PRE-CHECKS that must pass BEFORE anything is created (a failure after create would leave a bound profile):
  [ -f "$TEAM_SPHERE_HELPER" ] || { echo "STOP: $TEAM_SPHERE_HELPER missing"; exit 1; }
  [ "$(bash -c '. "$1/.claude/hooks/team-coord.sh" >/dev/null 2>&1; _tc_sphere_helper' _ "$PWD")" = "$TEAM_SPHERE_HELPER" ] || { echo "STOP: the hooks do not resolve TEAM_SPHERE_HELPER"; exit 1; }
  [ -n "${CLAUDE_CODE_MESSAGING_SOCKET:-}" ] || { echo "STOP: not inside a Claude Code session with cross-session messaging (register would fail)"; exit 1; }
  node "$ORCH_CLONE/lib/a2a-bridge.mjs" status >/dev/null 2>&1 || echo "(bridge status not readable yet: register will start the bridge)"
  ORCH_CFG="$PWD/.claude/agent/config.json"; [ -f "$ORCH_CFG" ] || { echo "STOP: run this from the orchestrator project root"; exit 1; }
  HP="$(jq -r '.transport.helper_path // empty' "$ORCH_CFG")"
  [ -z "$HP" ] || [ "$HP" = "$TEAM_SPHERE_HELPER" ] || echo "===== WARNING: ORCH_CLONE ($TEAM_SPHERE_HELPER) differs from this project's transport.helper_path ($HP): the profile would run a DIFFERENT clone than the orchestrator; fix ORCH_CLONE unless that is intended ====="
  [ ! -e "$HOME/a2a-proto-orch" ] || { echo "STOP: $HOME/a2a-proto-orch exists (left from an earlier run)"; exit 1; }
  ORCH_HEX="$(jq -r '.public_key' "$PWD/.claude/agent/identity.json" | sed 's/^0[23]//')"
  REG="${A2A_BRIDGE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/unicity-a2a-bridge}/registry.json"
  BEFORE="$(jq -cS --arg k "$ORCH_HEX" '.sessions[$k] // null' "$REG" 2>/dev/null || echo null)"
  BB="$(mktemp "${TMPDIR:-/tmp}/a2a-proto-bridge-before.XXXXXX")"; CREATED=0; DONE=0; PROTO_ID=''; PROFILE=''
  on_exit() { rm -f "$BB"; if [ "$CREATED" = 1 ] && [ "$DONE" != 1 ]; then echo "===== STOPPED AFTER identity create: PROTO_ID=${PROTO_ID:-unknown} PROFILE=${PROFILE:-unknown}. Run the failed-1b cleanup with these values (if unknown: bash .claude/hooks/a2a.sh identity show prints id and state_root) ====="; fi; }
  trap on_exit EXIT
  bash .claude/hooks/a2a-bridge.sh status > "$BB" 2>&1 || true            # read-only; records whether a bridge already ran
  # (1) this session must own NO profile (create would refuse anyway; never release or reuse an existing one)
  if bash .claude/hooks/a2a.sh identity root >/dev/null 2>&1; then echo "STOP: this session already owns an active profile: use a fresh session"; exit 1; fi
  # (2) create WITHOUT --register
  OUT="$(bash .claude/hooks/a2a.sh identity create --name proto-claude)" || { echo "STOP: identity create was refused"; exit 1; }
  CREATED=1; PROTO_ID="$(jq -r '.id // empty' <<<"$OUT" || true)"; PROFILE="$(jq -r '.state_root // empty' <<<"$OUT" || true)"   # from here on every STOP prints both
  jq -e '.id and .state_root and .state == "active"' <<<"$OUT" >/dev/null || { echo "STOP: unexpected create output"; echo "$OUT" | jq '{id, state_root, state}'; exit 1; }
  PROFILE="$(jq -r .state_root <<<"$OUT")"; PROTO_ID="$(jq -r .id <<<"$OUT")"
  # (4) register the PROFILE explicitly (never the orchestrator project)
  CLAUDE_PROJECT_DIR="$PROFILE" bash "$PROFILE/.claude/hooks/a2a-bridge.sh" register || { echo "STOP: bridge registration of the profile failed: the profile $PROTO_ID exists and is bound to this session: run the 'failed 1b' cleanup below with PROTO_ID=$PROTO_ID PROFILE=$PROFILE"; exit 1; }
  # (5) the orchestrator's own registration entry is unchanged
  AFTER="$(jq -cS --arg k "$ORCH_HEX" '.sessions[$k] // null' "$REG" 2>/dev/null || echo null)"
  [ "$BEFORE" = "$AFTER" ] || { echo "STOP: the orchestrator's own bridge registration changed: report (before $BEFORE / after $AFTER)"; exit 1; }
  PROTO_CLAUDE_HEX="$(jq -r '.public_key[2:]' "$PROFILE/.claude/agent/identity.json")"
  RELAY="$(jq -r '.group.relays[0] // .relays[0] // empty' "$ORCH_CFG")"; NETWORK="$(jq -r '.network // empty' "$ORCH_CFG")"
  PRELAY="$(jq -r '.group.relays[0] // .relays[0] // empty' "$PROFILE/.claude/agent/config.json")"
  [ -n "$RELAY" ] && [ "$RELAY" = "$PRELAY" ] || { echo "STOP: relay mismatch: orchestrator '$RELAY' vs profile '$PRELAY'"; exit 1; }
  mkdir -m 700 "$HOME/a2a-proto-orch"; cp "$BB" "$HOME/a2a-proto-orch/bridge-before.txt"
  [ -n "$NETWORK" ] || echo "===== WARNING: $ORCH_CFG has NO network key: using NETWORK=testnet. Confirm with the owner that the orchestrator is on testnet before handing it to the VM ====="
  printf 'export PROFILE=%q PROTO_ID=%q PROTO_CLAUDE_HEX=%q RELAY=%q NETWORK=%q ORCH_CLONE=%q TEAM_SPHERE_HELPER=%q\n' "$PROFILE" "$PROTO_ID" "$PROTO_CLAUDE_HEX" "$RELAY" "${NETWORK:-testnet}" "$ORCH_CLONE" "$TEAM_SPHERE_HELPER" > "$HOME/a2a-proto-orch/env.sh"
  DONE=1; echo "proto-claude id $PROTO_ID hex $PROTO_CLAUDE_HEX relay $RELAY network ${NETWORK:-testnet (no network key in the orchestrator config)}" )
bash .claude/hooks/a2a-bridge.sh status                                 # read-only: proto-claude listed, its daemon alive
( set -euo pipefail; . "$HOME/a2a-proto-orch/env.sh"
  CLAUDE_PROJECT_DIR="$PROFILE" bash "$PROFILE/.claude/hooks/ticket.sh" issue --name proto-desktop --caps chat --grant-back chat --ttl 30m --relay "$RELAY" )
```
**Failed 1b cleanup** (only if the block stopped AFTER `identity create`; paste the values it printed). Self-contained; it acts ONLY on a profile that proves to
be proto-claude (binding id, key, `agent_nametag` and location all agree) and revokes BEFORE it unregisters: `revoke` succeeds only for a profile THIS
session owns, so a refusal stops with nothing touched; it can never touch the orchestrator's own identity, registration or another session's profile. Every
STOP of the 1b block after `identity create` prints the two values (`STOPPED AFTER identity create: PROTO_ID=... PROFILE=...`); `test/proto-runbook-1b.test.sh`
runs both blocks verbatim against stubs:
```bash
( set -euo pipefail; ORCH_CLONE='PASTE'; PROTO_ID='PASTE'; PROFILE='PASTE'; export TEAM_SPHERE_HELPER="$ORCH_CLONE/lib/sphere-helper.mjs"
  [ -f "$TEAM_SPHERE_HELPER" ] || { echo "STOP: ORCH_CLONE is not a clone"; exit 1; }
  [[ "$PROTO_ID" =~ ^[0-9a-f]{64}$ ]] || { echo "STOP: PROTO_ID is not 64 hex"; exit 1; }
  IDROOT="$(cd "${A2A_IDENTITY_ROOT:-$HOME/.unicity-a2a/identities}" 2>/dev/null && pwd -P)" || { echo "STOP: no identity store"; exit 1; }
  PR="$(cd "$PROFILE" 2>/dev/null && pwd -P)" || { echo "STOP: PROFILE '$PROFILE' is not a directory"; exit 1; }
  case "$PR/" in "$IDROOT"/*/) ;; *) echo "STOP: $PROFILE is not under the identity store $IDROOT"; exit 1;; esac
  [ "$(jq -r '.id // empty' "$PROFILE/.claude/agent/binding.json" 2>/dev/null)" = "$PROTO_ID" ] || { echo "STOP: the profile's binding is not $PROTO_ID"; exit 1; }
  PK="$(jq -r '.public_key[2:] // empty' "$PROFILE/.claude/agent/identity.json" 2>/dev/null)"; [ "$PK" = "$PROTO_ID" ] || { echo "STOP: the profile's key is not $PROTO_ID"; exit 1; }
  [ "$(jq -r '.agent_nametag // empty' "$PROFILE/.claude/agent/config.json" 2>/dev/null)" = proto-claude ] || { echo "STOP: the profile is not named proto-claude"; exit 1; }
  # revoke FIRST: it succeeds only for a profile THIS session owns (binding.native_ref), so a refusal aborts with nothing touched
  bash .claude/hooks/a2a.sh identity revoke --id "$PROTO_ID" || { echo "STOP: revoke refused (the profile is not owned by this session): nothing was changed. If the session that created it was restarted, an operator revokes it explicitly after checking the four values above: bash .claude/hooks/a2a.sh identity revoke --id $PROTO_ID --operator, then re-run this cleanup"; exit 1; }
  REG="${A2A_BRIDGE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/unicity-a2a-bridge}/registry.json"
  if [ -f "$REG" ] && jq -e --arg k "$PK" '.sessions[$k]' "$REG" >/dev/null 2>&1; then CLAUDE_PROJECT_DIR="$PROFILE" bash "$PROFILE/.claude/hooks/a2a-bridge.sh" unregister || { echo "STOP: unregister failed; re-run this cleanup"; exit 1; }; fi
  [ ! -f "$REG" ] || jq -e --arg k "$PK" '.sessions[$k] | not' "$REG" >/dev/null || { echo "STOP: a bridge entry for proto-claude remains"; exit 1; }
  echo "cleaned: profile $PROTO_ID revoked, no bridge entry for it" )
```
A host bridge that 1b started keeps running after this cleanup (it is shared; stop it with `a2a-bridge.sh stop` only if `bridge-before.txt` shows none ran before and
nothing else is registered).

Hand the VM operator, over a private channel: the `ut2_...` ticket (a bearer secret, valid 30 min, single use), `PROTO_CLAUDE_HEX`, `RELAY`, `NETWORK`.
`bridge-before.txt` records whether a host bridge already ran (if not, registering started one: see the effects table).

### 2. VM: a new disposable project, its identity, and the ticket redemption

```bash
export PROTO_CLAUDE_HEX='PASTE-FROM-1b'  RELAY='PASTE-FROM-1b'  NETWORK='PASTE-FROM-1b'      # edit first; the block refuses placeholders
( set -euo pipefail; . "$HOME/a2a-proto/env.sh"
  [[ "$RELAY" =~ ^wss?:// ]] || { echo "STOP: RELAY is not a ws(s):// URL"; exit 1; }
  case "$NETWORK" in testnet|mainnet|devnet) ;; *) echo "STOP: NETWORK must be testnet, mainnet or devnet"; exit 1;; esac
  P="$HOME/a2a-proto/desktop-proj"; S="$HOME/a2a-proto/desktop-state"
  [ ! -e "$P" ] && [ ! -e "$S" ] || { echo "STOP: $P or $S already exists"; exit 1; }   # S is created in step 3a
  [[ "$PROTO_CLAUDE_HEX" =~ ^[0-9a-f]{64}$ ]] || { echo "STOP: PROTO_CLAUDE_HEX is not 64 hex"; exit 1; }
  mkdir "$P" && git -C "$P" init -q && cd "$CLONE"
  SETUP_AGENT_NAMETAG=proto-desktop SETUP_RELAY_URL="$RELAY" SETUP_NETWORK="$NETWORK" SETUP_SKIP_GROUP=1 SETUP_SKIP_SERENA=1 SETUP_DEPS=none \
    ./setup.sh "$P" --yes > "$HOME/a2a-proto/setup.log" 2>&1 || { echo "STOP: setup failed (exit $?); see the END of setup.log locally, never share it"; exit 1; }
  [ -f "$P/.claude/agent/identity.json" ] || { echo "STOP: no identity after setup"; exit 1; }
  printf 'export P=%q S=%q PROTO_CLAUDE_HEX=%q RELAY=%q\n' "$P" "$S" "$PROTO_CLAUDE_HEX" "$RELAY" >> "$HOME/a2a-proto/env.sh"
  echo "step 2a OK" )
```
`setup.log` contains the new identity's **mnemonic**: never share or paste it; report only the exit code and the lines you are asked for. Then redeem the ticket
WITHOUT putting it in argv or shell history:
```bash
( umask 077; printf 'paste the ticket, then Enter: ' >&2; IFS= read -rs T; printf '%s' "$T" > "$HOME/a2a-proto/ticket.txt"; unset T ); echo
( set -euo pipefail; . "$HOME/a2a-proto/env.sh"; trap 'rm -f "$HOME/a2a-proto/ticket.txt"' EXIT
  if ! CLAUDE_PROJECT_DIR="$P" bash "$P/.claude/hooks/ticket.sh" redeem --ticket-file "$HOME/a2a-proto/ticket.txt" --relay "$RELAY" --yes > "$HOME/a2a-proto/redeem.out" 2>&1; then cat "$HOME/a2a-proto/redeem.out"; echo "STOP: redemption failed"; exit 1; fi
  cat "$HOME/a2a-proto/redeem.out"; grep -q '^MUTUAL AUTH OK with' "$HOME/a2a-proto/redeem.out" || { echo "STOP: redemption did not report MUTUAL AUTH OK"; exit 1; }
  E="$(CLAUDE_PROJECT_DIR="$P" bash "$P/.claude/hooks/agent-registry.sh" get "$PROTO_CLAUDE_HEX")"
  jq -e '.status == "authorized" and (.capabilities | index("chat"))' <<<"$E" >/dev/null || { echo "STOP: proto-claude is not authorized with chat"; exit 1; }
  DESKTOP_HEX="$(jq -r '.public_key[2:]' "$P/.claude/agent/identity.json")"; printf 'export DESKTOP_HEX=%q\n' "$DESKTOP_HEX" >> "$HOME/a2a-proto/env.sh"
  echo "proto-desktop $DESKTOP_HEX"; CLAUDE_PROJECT_DIR="$P" bash "$P/.claude/hooks/a2a.sh" peers )
```
Success = `MUTUAL AUTH OK with <proto-claude>`, the `peers` list shows only `PROTO_CLAUDE_HEX` with `chat`. Send `DESKTOP_HEX` to the orchestrator, which
checks it (from its session):
```bash
( set -euo pipefail; . "$HOME/a2a-proto-orch/env.sh"; read -rp 'DESKTOP_HEX: ' D; [[ "$D" =~ ^[0-9a-f]{64}$ ]] || { echo "STOP: not 64 hex"; exit 1; }
  CLAUDE_PROJECT_DIR="$PROFILE" bash "$PROFILE/.claude/hooks/agent-registry.sh" get "$D" | jq -e '.status == "authorized" and (.capabilities | index("chat"))' >/dev/null || { echo "STOP: not authorized"; exit 1; }
  printf 'export DESKTOP_HEX=%q\n' "$D" >> "$HOME/a2a-proto-orch/env.sh"; echo "proto-desktop verified" )
```
The nametag `proto-desktop` is only a label: every send uses the verified hex.
* **Redeem failed** (STOP in the block above): the project has an identity but no grant (partially onboarded). The ticket file is already deleted. Inspect
  `peers` on both ends and `redeem.out`. Retry only by asking the orchestrator for a NEW ticket and repeating the two redeem blocks; never re-run `setup.sh`
  with `FORCE_NEW_IDENTITY`. A half-grant on the orchestrator side is removed there with
  `CLAUDE_PROJECT_DIR="$PROFILE" bash "$PROFILE/.claude/hooks/a2a.sh" deny <hex>` only if the owner agrees.

### 3. VM: project-local MCP server, the test thread, then enable

The a2a MCP server is configured **project-locally**: a NEW folder `desktop-ws` becomes the Desktop project of the test thread, and its
`.codex/config.toml` carries the `[mcp_servers.<MCP_NAME>]` block (a unique name, `a2a_proto_<8 hex>`; the pointers name it too). No user/global `config.toml` edit and no Desktop restart are planned. Basis (how sure: medium):
the Codex MCP docs (learn.chatgpt.com/docs/extend/mcp) say "you can also scope MCP servers to a project with `.codex/config.toml` (trusted projects only)"
and that "The ChatGPT desktop app, Codex CLI, and IDE extension share this configuration"; the advanced-config page says Codex walks from the project root
(a directory containing `.git`) to the working directory loading every `.codex/config.toml`, only when the project is trusted, and `mcp_servers` is not in
the list of keys a project file may not set. The same docs say a server added through Desktop's UI needs "Restart"; whether a NEW thread in a newly trusted
project picks up its project-local server without a restart is NOT documented: step 3b proves it on UNIBRO-WIN.

3a. Write the project-local block BEFORE the thread exists (the state dir is fixed now and reused by `enable` in 3c):
```bash
( set -euo pipefail; . "$HOME/a2a-proto/env.sh"; cd "$CLONE"
  node lib/a2a-desktop-harness.mjs user-mcp-check || { echo "STOP: the USER Codex config defines an a2a* MCP server, or cannot be read (it could answer the pointers): report; do not edit it yourself"; exit 1; }
  DW="$HOME/a2a-proto/desktop-ws"; [ ! -e "$DW" ] && [ ! -e "$S" ] || { echo "STOP: $DW or $S already exists"; exit 1; }
  mkdir "$DW" "$S"; git -C "$DW" init -q
  DW_WIN="$(cygpath -w "$DW")"; S_WIN="$(cygpath -w "$S")"; MCP_NAME="a2a_proto_${DESKTOP_HEX:0:8}"   # a name no other config can carry
  node lib/a2a-desktop-harness.mjs mcp-config --project "$P" --workspace "$DW_WIN" --state-dir "$S_WIN" --server-name "$MCP_NAME" --write
  printf 'export DW=%q DW_WIN=%q S_WIN=%q MCP_NAME=%q\n' "$DW" "$DW_WIN" "$S_WIN" "$MCP_NAME" >> "$HOME/a2a-proto/env.sh"; echo "Desktop project folder: $DW_WIN; MCP server name: $MCP_NAME" )
```

3b. In Desktop: open the folder printed above as a project, accept the trust prompt for THAT folder only, create a NEW thread in it (do not restart Desktop),
and in that thread type:
`Call the tool a2a_read of the MCP server <MCP_NAME> with {"id":"00000000000000000000","nonce":"x"} and tell me exactly what it returned. a2a-proto-marker-<a few random digits>`
(use the printed `MCP_NAME`; note the marker word). **Success:** a server with that unique name exists in this thread, its tool runs without an approval
prompt and returns exactly `no such message "00000000000000000000" for this session`: the project-local server was loaded by a new thread without a restart.
This check does NOT prove that `A2A_DESKTOP_STATE_DIR` was picked up (a dummy nonce never takes the Desktop path); step 5 proves that. **If the tool is missing or not loaded: STOP and report.** Do NOT fall back to the global config and
do NOT restart Desktop on your own: the global fallback (`mcp-config --target global`) edits the shared user config and needs a restart, so it requires the
coordinator's explicit go first ("if a restart is mandatory, stop and flag it before proceeding"). If the coordinator approves it: back up the user `config.toml` first,
append the block (never replace an existing block), and restore that backup at cleanup. An approval prompt means `default_tools_approval_mode`
(a documented per-server key: auto|prompt|writes|approve) is not honoured here: report it; a permanent approval granted in Desktop is a setting to remove
at cleanup.

Then find the thread id: Desktop writes the thread's rollout under its CODEX_HOME (default `%USERPROFILE%\.codex`); the file name ends with the thread uuid:
```bash
( set -euo pipefail; . "$HOME/a2a-proto/env.sh"; read -rp 'marker word from 3b: ' WORD
  F="$(grep -rl -- "$WORD" "${CODEX_HOME:-$HOME/.codex}/sessions" 2>/dev/null | tail -1)"; [ -n "$F" ] || { echo "STOP: no rollout file contains the word (search %LOCALAPPDATA%\\Packages\\*Codex* the same way, or report)"; exit 1; }
  TID="$(basename "$F" .jsonl | grep -oE '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')" || { echo "STOP: no uuid in $F"; exit 1; }
  printf 'export TID=%q\n' "$TID" >> "$HOME/a2a-proto/env.sh"; echo "thread $TID ($F)" )
```

3c. Enable the harness for that thread with the SAME state dir:
```bash
( set -euo pipefail; . "$HOME/a2a-proto/env.sh"; cd "$CLONE"
  CLAUDE_PROJECT_DIR="$P" bash "$P/.claude/hooks/a2a-wake.sh" enable --harness codex-desktop --thread-id "$TID" --codex-bin "$CODEX" --state-dir "$S_WIN" --answer-timeout-sec 900 --mcp-server-name "$MCP_NAME" --no-services || echo "(enable ended non-zero: expected exit 3 from the doctor while the daemon is down; the config below is what counts)"
  jq -e '.harness == "codex-desktop" and .enabled == true' "$P/.claude/agent/a2a-wake.json" >/dev/null || { echo "STOP: config not written"; exit 1; }
  jq -e --arg s "$S_WIN" '.codexDesktop.stateDir == $s' "$P/.claude/agent/a2a-wake.json" >/dev/null || { echo "STOP: stateDir differs from the one in desktop-ws/.codex/config.toml"; exit 1; }
  jq -e --arg n "$MCP_NAME" '.codexDesktop.mcpServerName == $n' "$P/.claude/agent/a2a-wake.json" >/dev/null || { echo "STOP: mcpServerName not recorded (the pointers would not name the project-local server)"; exit 1; }
  jq '{harness, enabled, codexDesktop}' "$P/.claude/agent/a2a-wake.json"
  node lib/a2a-desktop-harness.mjs probe --project "$P" )   # the config line must be PASS (no --reach needed)
```
`enable --no-services` ends by running the doctor, which exits **3 (down)** here because the daemon and worker are not running yet: that non-zero exit does
NOT mean nothing changed. `acceptedVersions` defaults to the pin; `--answer-timeout-sec 900` sets the answer window. **Ambiguous stays held:** by default a
window that ends with no claim releases nothing (see step 6); `releaseOnWindowEnd` / `releaseOnShutdown` stay unset (false) for the canary.

### 4. VM: start the daemon and the worker (two Git Bash windows, foreground)

```bash
. "$HOME/a2a-proto/env.sh"; cd "$CLONE"; A2A_HOOK_TIMEOUT_MS=240000 CLAUDE_PROJECT_DIR="$P" node lib/sphere-daemon.mjs start --project "$P" --live   # window 1 (hooks get 240 s, see step 1a)
. "$HOME/a2a-proto/env.sh"; cd "$CLONE"; CLAUDE_PROJECT_DIR="$P" node lib/a2a-worker.mjs run --project "$P"                      # window 2: exactly ONE worker for this state dir
. "$HOME/a2a-proto/env.sh"; cd "$CLONE"; node lib/a2a-doctor.mjs --project "$P"                          # window 3: adapter ready, harness codex-desktop, "desktop:" line, exit 0
```
If the worker exits immediately, paste its output (config errors are printed one per line) and STOP. Use window 3 for every later VM command; each starts
by sourcing `env.sh` as above.

### 5. Arm check with a one-off Desktop nonce (daemon and worker running, no A2A message yet)

```bash
. "$HOME/a2a-proto/env.sh"; cd "$CLONE"; node lib/a2a-desktop-harness.mjs arm-nonce --project "$P" --server-name "$MCP_NAME"
```
Type the printed line into the SAME test thread. **Success:** the answer is exactly `no such message for this session` (WITHOUT the id in quotes): the call
took the Desktop path, so the server reads the adapter's state dir (`A2A_DESKTOP_STATE_DIR` picked up). The quoted form `no such message
"00000000000000000000" for this session` means it did NOT: STOP and report (no fallback, no restart). Either way, then revoke the one-off nonce:
`node lib/a2a-desktop-harness.mjs arm-nonce --project "$P" --clear`. (This check does not prove that Desktop sends the turn metadata; step 6 does.)

### 6. LIVE PHASE: ONE correlated synthetic round trip (the pickup canary)

Exactly ONE message, bound to the disposable Desktop thread `TID` and the two disposable identities. Nothing else is sent until it has passed or failed.
No `--reach` probe is involved. The correlation marker is generated once and recorded on both hosts.

Orchestrator session:
```bash
( set -euo pipefail; . "$HOME/a2a-proto-orch/env.sh"
  [ -z "${RT1:-}" ] || { echo "STOP: RT1 already set ($RT1): the round trip was already sent; never send it again"; exit 1; }
  RT1="A2A-PROTO-RT1-$(node -e 'process.stdout.write(require("crypto").randomBytes(4).toString("hex"))')"
  OUT="$(node "$ORCH_CLONE/lib/a2a-send.mjs" --project "$PROFILE" --to "$DESKTOP_HEX" --text "$RT1: synthetic A2A round trip. Reply with exactly: PONG $RT1")"
  printf '%s\n' "$OUT"
  jq -e '.relayAccepted == true' <<<"$OUT" >/dev/null || { echo "STOP: the relay did not confirm the send (see above); do NOT resend: report"; exit 1; }
  printf 'export RT1=%q RT1_ID=%q\n' "$RT1" "$(jq -r .id <<<"$OUT")" >> "$HOME/a2a-proto-orch/env.sh"
  echo "sent $RT1 (outbound id $(jq -r .id <<<"$OUT")); give the marker to the VM operator" )
```
VM (window 3), after a minute; set the marker you were given:
```bash
. "$HOME/a2a-proto/env.sh"; cd "$CLONE"; RT1='PASTE-THE-MARKER'
node lib/a2a-desktop-harness.mjs status --project "$P"          # claimed 1, unclaimed 0, ambiguous 0 (ids printed in full)
cat "$S"/cdx-receipt-*.json                                     # exactly one receipt: threadId == $TID, turnId set (no secrets in it)
node lib/a2a-inbox.mjs list --project "$P"                      # exactly one a2a.message record: state replied
```
Orchestrator, to finish:
```bash
( set -euo pipefail; . "$HOME/a2a-proto-orch/env.sh"; REC="$PROFILE/.claude/agent/a2a/outbound/$RT1_ID.json"
  jq '{stages: (.stages | keys)}' "$REC"
  jq -e '.stages.relay_accepted and .stages.reply_received' "$REC" >/dev/null || { echo "NOT YET: no reply_received (see the failure table; do NOT resend)"; exit 1; }
  RM="$(jq -r '[.events[] | select(.stage == "reply_received")][0].replyMsg' "$REC")"
  TEXT="$(node "$ORCH_CLONE/lib/a2a-inbox.mjs" get "$RM" --project "$PROFILE" | jq -r '.body | fromjson | .text')"
  [ "$TEXT" = "PONG $RT1" ] && echo "ROUND TRIP OK: $TEXT" || { echo "STOP: the reply text is: $TEXT"; exit 1; } )
```

**Record** (VM, window 3; paste the whole output back):
```bash
( set -euo pipefail; . "$HOME/a2a-proto/env.sh"; RT1='PASTE-THE-MARKER'
  echo "marker: $RT1"
  echo "pointer records (expect 1): $(ls "$S" | grep -cE '^cdx-[0-9a-f]{24}\.json$')"
  echo "claim receipt(s) (expect exactly 1):"; for f in "$S"/cdx-receipt-*.json; do jq -c '{threadId, turnId, claimedAt, duplicate}' "$f"; done
  echo "thread bound: $TID"
  echo "ledger records (id state; expect ONE message record 'replied' plus receipts/replies of the protocol):"; node "$CLONE/lib/a2a-inbox.mjs" list --project "$P"
  echo "reply receipt (outbox, expect 1 sent with a relay event id):"; for f in "$P"/.claude/agent/a2a/outbox/*.json; do jq -c 'select(.kind == "reply") | {state, relayEventId, msgId}' "$f"; done )
```
Orchestrator: the finishing block above prints `ROUND TRIP OK: PONG <marker>` and the outbound stages.

**Success = all of:**
1. VM `status`: `claimed 1`, `unclaimed 0`, `submitting 0`, `ambiguous 0`.
2. VM: exactly ONE `cdx-receipt-*.json`, with `threadId` equal to `TID` and a `turnId`.
3. VM ledger: exactly one `a2a.message` record, state `replied`; the worker log shows one reply sent with a relay event id.
4. Orchestrator outbound record for `RT1_ID`: stages include `relay_accepted` and `reply_received`; the reply text the orchestrator session was woken with is
   exactly `PONG <RT1>`.
5. The orchestrator session was woken by the bridge with that reply (no manual polling).

**Failure table** (whatever happens: NEVER resend the round trip; a pointer that should not be read any more is RELEASED, not repeated)

| Symptom | What to read | Do | Never |
|---|---|---|---|
| send printed no `relayAccepted:true` | the send output; orchestrator `a2a.sh` outbound record | report | resend (the relay may still deliver it) |
| VM ledger has no record after 2 min | VM daemon window (relay connected? hook errors / timeouts); `a2a-inbox.mjs list` | report the daemon log lines | restart things in a loop; resend |
| record `review` / `quarantined` / `skipped` | `a2a-inbox.mjs get <id>` reason; `a2a.sh peers` on the VM | report (authorization or content guard) | authorize anything else |
| record `dispatched`, `status` shows `unclaimed 1` (after the window: `HELD`) | the Desktop thread (did a turn start? approval prompt? tools visible?); `status` (full id, held for N s, evidence); doctor `codex_desktop_pointer_unclaimed` | look. The delivery stays HELD: nothing is released or resent automatically, and a late run of the pointer is still served. Only after checking Desktop may the OPERATOR end it: `release --id <id> --yes` (pointer never read) | resend; type the pointer into Desktop by hand; `thread/queue/start`; release before looking |
| worker log `cli_spawn_failed` / version refused | worker window | fix the path/version, report | clear records by hand |
| record `ambiguous` at once, `status` `ambiguous 1` | doctor `codex_desktop_ambiguous`; the Desktop thread queue | report; `clear-ambiguous --id <id> --yes` only after you checked Desktop | resend |
| model says "no such message for this session" | `config.toml` `A2A_DESKTOP_STATE_DIR` vs `codexDesktop.stateDir`; whether Desktop sends `_meta` turn metadata | report: the prototype cannot work on this build without `_meta` | retry with tool arguments carrying ids |
| claimed, but no `replied` within the window | the thread (did the model call `a2a_reply`? error text?) | report the model's tool output | answer on its behalf |
| `replied` on the VM, nothing at the orchestrator | VM outbox record (`sent`, relay event id); orchestrator daemon/bridge status | report | resend the reply |

### 7. Sequencing and busy checks (ONLY after step 6 passed)

* Send `CANARY-2` .. `CANARY-7` one after another (the step 6 command with a new marker each time), each after the previous reply arrived: 6 sequential
  round trips.
* Then type a long request into the thread (a human turn) and, while it runs, send `BUSY-1` and `BUSY-2`: only one pointer is queued until the first is read;
  both are answered afterwards, in order. If the human turn outlasts the answer window (900 s), BUSY-1 is listed HELD by `status` but NOT released: it is
  still answered when the thread finally runs it, and BUSY-2 follows.
* Totals counting the step 6 round trip: **9 messages, 9 replies, each exactly once; `status` shows `claimed 9`**.

### 8. Rollback to manual and cleanup

What makes a still-queued pointer unreadable: ONLY an operator `release` (the default config releases nothing on its own: ambiguous stays held; the opt-in
`releaseOnShutdown:true` would release on Ctrl-C/SIGTERM, `releaseOnWindowEnd:true` at window end; a lease-loss stop never releases). Rollback therefore
releases each unclaimed delivery explicitly, after checking Desktop:
nonce revoked, `released` tombstone, so a pointer still sitting in the Desktop queue gets "no such message" and cannot answer. A claimed delivery is left
alone (its turn may still answer; the next worker start relays it). A worker that was killed (window closed, crash) released nothing: release each
unclaimed id by hand (below). Order:
```bash
# VM window 2: Ctrl-C the worker (graceful: releases unclaimed pointers). Then in window 3:
( set -euo pipefail; . "$HOME/a2a-proto/env.sh"; cd "$CLONE"
  WPID="$(jq -r .pid "$P/.claude/agent/a2a/worker-status.json")"
  TL="$(MSYS_NO_PATHCONV=1 tasklist /FI "PID eq $WPID" /FO CSV /NH 2>&1)" || { echo "STOP: tasklist failed: $TL"; exit 1; }
  printf '%s\n' "$TL" | tr -d '\r' | grep -q '^INFO: No tasks' || { echo "STOP: worker pid $WPID still listed (or unrecognised tasklist output): stop it first"; exit 1; }
  node lib/a2a-desktop-harness.mjs status --project "$P"
  ST="$(node lib/a2a-desktop-harness.mjs status --project "$P" --json)"            # a failing status fails the block (never skip the releases)
  IDS="$(jq -r '.unclaimed[].id // empty' <<<"$ST")"
  for id in $IDS; do node lib/a2a-desktop-harness.mjs release --project "$P" --id "$id" --yes; done
  [ "$(node lib/a2a-desktop-harness.mjs status --project "$P" --json | jq '.unclaimed | length')" = 0 ] || { echo "STOP: unclaimed deliveries remain"; exit 1; }
  CLAUDE_PROJECT_DIR="$P" bash "$P/.claude/hooks/a2a-wake.sh" disable )
```
What `disable` does: sets `enabled:false` (new DMs take the manual path), stops a worker it can verify (on Git Bash it refuses unless a SUCCESSFUL
`tasklist` shows the pid gone; an operator who verified otherwise can confirm with `A2A_WAKE_CONFIRM_STOPPED_PID=<pid>`), and converts still-`queued` records
into manual work items (`review` in the ledger). It does NOT touch `dispatched`/`started`/`ambiguous` records, does not retract items from the Desktop queue
(released ones are refused on read, see above), and does not stop the daemon.

Then:
1. VM window 1: Ctrl-C the daemon.
2. VM: in Desktop, archive the test thread and remove/untrust the `desktop-ws` project; revoke any permanent tool approval granted at step 3b/5. No
   restart and no `config.toml` restore are needed (nothing global was edited). Only if the coordinator approved the global fallback: restore the backup
   taken then and restart Desktop.
3. Orchestrator session, profile-scoped and in this order (unregister FIRST, it needs the profile root):
   ```bash
   ( set -euo pipefail; . "$HOME/a2a-proto-orch/env.sh"
     CLAUDE_PROJECT_DIR="$PROFILE" bash "$PROFILE/.claude/hooks/a2a-bridge.sh" unregister
     bash .claude/hooks/a2a.sh identity revoke --id "$PROTO_ID" )
   ```
   Never run a bare `a2a-bridge.sh unregister` in the orchestrator session: it targets the session's OWN project (its registration, wake config, worker
   and queued work).
4. Delete `$HOME/a2a-proto` on the VM and `$HOME/a2a-proto-orch` on the orchestrator host.

### Effects and how to undo them

| Where | Effect | Undo |
|---|---|---|
| VM `$HOME/a2a-proto` | clone, new project, new identity (mnemonic in `setup.log`), state dir, env file | delete the directory after step 8 |
| VM Desktop project `desktop-ws` | a NEW folder with `.codex/config.toml` (the project-local `[mcp_servers.<MCP_NAME>]` block); no user/global `config.toml` edit by us, no Desktop restart | delete it with `$HOME/a2a-proto`; remove the project from Desktop |
| VM Desktop trust | Desktop records that `desktop-ws` is trusted (the CLI keeps such trust as a `[projects."<path>"]` entry in the user config; where Desktop keeps it is unverified) | untrust / remove the project in Desktop |
| VM jq | the official jq installed by winget (user-level package; winget adds it to the user PATH / its Links directory) | `winget uninstall jqlang.jq` if it was installed only for this test |
| VM Desktop test thread | the `a2a-proto` thread and its A2A turns stay in Desktop's history | archive/delete it in Desktop |
| VM Desktop approvals | a permanent approval of the a2a tools, if granted at step 5 | revoke it in Desktop |
| VM bridge root | the step 5 arm check falls through to the legacy authorizer, whose default `BridgeStore` creates the shared bridge root and its `deliveries/` directory if absent (`$XDG_STATE_HOME`/`~/.local/state/unicity-a2a-bridge`); no registry change, no bridge started | remove that directory if it did not exist before |
| VM network | the new identity's nametag `proto-desktop` (and its keys) are published/used on the relay; the setup relay self-test DMs itself | none needed (disposable identity) |
| VM shared Claude memory | setup Phase 9 writes a memory record under `~/.claude/projects/<slug-of-the-new-project>/memory/` | delete that slug directory |
| VM group / Serena | **not joined** (`SETUP_SKIP_GROUP=1`); Serena/Docker not touched (`SETUP_SKIP_SERENA=1`) | none |
| VM temp | hook state under Git Bash `/tmp/claude/<key>`, daemon state under `C:\tmp\claude\<key>` | delete both after step 8 |
| Orchestrator identity index | a new profile under `~/.unicity-a2a/identities/<id8>/` bound to the session | `a2a.sh identity revoke --id "$PROTO_ID"` |
| Orchestrator bridge | `--register` adds the profile to the bridge registry, STARTS the host bridge if none runs, and the bridge supervises a daemon + worker for the profile | `CLAUDE_PROJECT_DIR="$PROFILE" bash "$PROFILE/.claude/hooks/a2a-bridge.sh" unregister`; a bridge started only for this test can then be stopped (`a2a-bridge.sh stop`) if nothing else is registered |
| Orchestrator `$HOME/a2a-proto-orch` | env file (no secrets) | delete |
| Relay | the ticket's encrypted authorization event; the A2A messages | expires (30 min) / none |
| Grants | `chat` between proto-claude and proto-desktop only | revoking the profile and deleting the VM project ends both |

## Swap to the proper stack

Identical to the proper track, so the VM is updated by a checkout and re-verified, not re-paired: config key `codexDesktop` with the adapter's own fields
(`transport`, `observe`, `codexBin`, `stateDir`, `bindings`, `acceptedVersions`), the adapter state layout in `stateDir` (`cdx-<marker>.json`, `cdx-nonce-*`,
`cdx-receipt-*`, `cdx-held-*`, `cdx-mid-*`), the answer files (`session-answers/`, `codex-deliveries/`), the MCP server CLI `lib/a2a-mcp.mjs --project` +
`A2A_DESKTOP_STATE_DIR`, the identity, registry and grants, the worker/daemon/doctor CLIs and `a2a-wake.sh disable`. Prototype-only, to be replaced: the
harness name `codex-desktop`, `lib/a2a-desktop-harness.mjs` (verbs `probe|enable|mcp-config|status|release|clear-ambiguous`), the `a2a-wake.sh enable --harness
codex-desktop` branch, the keys `answerTimeoutSec|pollMs|maxInFlight` in `codexDesktop`, and `cdx-issued-*` marker files (harmless if left). If the proper
stack names the harness differently, only `harness` in `a2a-wake.json` changes.

## Corners cut and findings

Shortcuts taken by the prototype:

| Corner | Risk | OK for this prototype? |
|---|---|---|
| One worker process per `stateDir`; the per-thread gate is in-process only (PR #95's lock is not on this branch) | two workers sharing a state dir could each queue a pointer | yes: one worker per project (session lease); the runbook starts exactly one |
| MCP server registered by appending a printed block to the shared `config.toml` | hand-edit mistakes; affects all Desktop threads (the tools refuse everything without a valid nonce) | yes: backup/restore + arm check |
| Desktop side non-threaded; a thread message held on a missing parent is served only if the model reads again | liveness on causal gaps | yes: the canary is non-threaded |
| An unclaimed pointer is HELD, not released, when its answer window ends or the worker stops (defaults); the ledger record stays `dispatched` (not the terminal `ambiguous`) so that a late read can still be served | the thread gate stays held until the operator decides; `status` shows `HELD` with the evidence to check | yes (owner rule: ambiguous stays held pending evidence) |
| `capabilities` reported as `queue_only`/`no` | none | yes |
| A submit in flight at shutdown (`codex queue` running) stays `intent` with a live nonce | the pointer may be queued and readable; it is never resent | yes: `status` lists it under `submitting`; after checking Desktop, `clear-ambiguous --id <id>` (its next attempt revokes the old nonce) |
| Shutdown release vs a claim landing at the same instant (microseconds) | the claim may win the receipt and then lose the delivery to the release: the message ends `ambiguous`, nothing is resent, no body is served after the release | yes |
| `a2a-worker.mjs once` is refused for codex-desktop | it would exit right after queueing | yes: use `run` |
| **Canary precondition (ledger compatibility with #104):** while a pointer is queued and unread the worker holds the record in `dispatched`; the harness never stages `finished` or `failed` for it. Mapping: accepted -> `pending` (stays `dispatched` until the answer), window end without an answer -> `started`+`ambiguous`, released / unknown outcome -> `ambiguous`; `finished` only after a valid answer. A definite refusal (nothing queued) ends `failed` after `maxDispatchAttempts`; #104's ledger still counts a `failed` record that had a `dispatched` stage as a delivered parent, which matters only for thread children (#104 fixes the ledger side) | out-of-order children / body-less duplicate if violated | yes; asserted by the e2e test "ledger state while a pointer is queued and unread" |
| Windows directory fsync skipped; state dir split between Node and Git Bash (see "unverified") | a power loss could lose a receipt; rolled-back work items land in the Node state dir | yes for a disposable canary |
| No installer support for the VM; isolation via `SETUP_SKIP_GROUP` / `SETUP_SKIP_SERENA` | operator steps | yes |

Fixed even for the prototype (each could lead to a double send, a body served to the wrong turn, or an unauthenticated reply). After the rebase onto #104
`4c43f9a`, the #104 items are fixed upstream (the prototype's own versions of those fixes were dropped in favour of upstream's); each one keeps a direct test in
`test/a2a-desktop-proto-fixes.test.mjs` so the prototype notices a regression:

| Finding (source) | Where fixed | Test |
|---|---|---|
| Corrupt/unreadable record of the CURRENT delivery read as "no record": submit resends, reconcile says absent (#104 r2 P1-3) | #104 `4c43f9a` (`receiptPreflight`, `readRec`): ambiguous before any CLI call, reconcile `unknown`; invalid-shaped foreign records block the gate | "corrupt CURRENT delivery record", "invalid-shaped record of ANOTHER delivery" |
| Revoked Desktop nonce falls through to the codex-session authorizer (#104 r2 P1-5) | #104 `4c43f9a` (`desktop:`-prefixed nonce hash on the delivery record) | "revoked Desktop nonce" (with a codex-session registration for the same thread) |
| Interrupted `clearAccepted` leaves a live nonce (#104 r2 P1-4) | #104 `4c43f9a` (`releaseAccepted`: revoke first, re-run finishes; reads refuse a released delivery) | "release: revoke-then-tombstone" |
| Nonce replacement loses the previous nonce (#104 r2 P2) | #104 `4c43f9a` | "replaced nonce" |
| Held parent counted as delivered; unreadable state fails open (#104 r2 P1-1, Opus) | #104 `4c43f9a` (`a2a-desktop-ledger.mjs`: delivered = `cdx-mid` entry; held/unread/unreadable = pending) | "causal parents" |
| Tombstone write failure strands the message (#112 P1-1) | here (`a2a-desktop-answer.mjs`): the wait ends as `timeout` (ledger `ambiguous`); `replyMessage` refuses an ambiguous message | "tombstone write failure" |
| (prototype) unread pointer at window end | here (harness): by DEFAULT it stays HELD (no release, no resend; a late claim is served; the operator releases); release at window end only with `releaseOnWindowEnd:true` | "harness DEFAULT hold", "harness opt-in releaseOnWindowEnd", "hold never ends by itself" |

Accepted as-is (owner decision "accept all as-is"; in a single-worker, non-threaded, disposable setup none can double-send, serve a body to the wrong turn
or accept an unauthenticated reply):

* #104 r2 P1-2: locally authored thread parents keep a peer's reply pending (liveness, threads only).
* #104 r2 code health: a second create-once primitive in `a2a-desktop-receipt.mjs`; copied parent lookup diverging from `ThreadService`; ineffective recovery branch in `desktopAuthorize`; review-round narration in `test/a2a-desktop-receipt.test.mjs`; adapter size.
* #112 P1-2: an old waiter can close a replacement delivery cycle (needs an operator-driven cycle restart; none in the prototype). #112 P2: answer-window machinery duplicated from the session adapter.
* #95 r3 P1-1..3 and P2-1..3 (`a2a-file-lock.mjs` races, turn adoption not persisted, ownerless lock records, unbounded waits, stalled grading sample): that code is not on this branch (older #95 head); replaced by "one worker".
* Opus: a failure right after the claim loses the body (message ends `ambiguous`; never resent); single process only; remaining nonce lifecycle gaps (held markers not bound to a nonce generation).
* Wall-clock stall detection / grace periods (observer modes only; unused in receipt mode). Remote-SSH and embedded modes: unsupported / off.

## Remaining steps for a live canary

1. VM: probe command 1 at `REVIEWED_SHA` (step 1) passed on UNIBRO-WIN at `83ce10c` (operator report); re-run it at the new `REVIEWED_SHA`, then step 1a
   (cache `A2A_JQ_SHIM_MODE=binary`, time the shim). `--reach` is optional and not part of the live phase.
2. Orchestrator: create `proto-claude` + ticket (1b). VM: setup + redeem (2), thread id + enable + MCP block (3), daemon + worker (4).
3. Arm check (5), then the LIVE PHASE: ONE correlated synthetic round trip (6) with its success criteria; report them.
4. Only after step 6 passed: sequencing and busy checks (7), then rollback and cleanup (8).
