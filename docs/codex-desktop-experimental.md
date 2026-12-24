# EXPERIMENTAL: Codex Desktop wake (harness `codex-desktop`, opt-in)

Status: **experimental, default OFF.** Hermetically tested on Linux/macOS CI. **Windows live-verified only on the prototype pin**
(`proto/codex-desktop-passthrough` at `d0037a1`, UNIBRO-WIN, Codex Desktop 26.1201.5006.0 with its bundled `codex` 0.174.0-alpha.17): this port to `main`
keeps that prototype's live-proven behaviour but has not itself been run against a real Desktop. Nothing changes for any agent until an operator runs
`a2a-wake.sh enable --harness codex-desktop` explicitly; every other harness is untouched.

Goal: an authorized peer (for example a Claude session) sends an A2A message to an identity whose wake harness is ONE Codex Desktop thread; the thread is
woken by a queued pointer, reads the message through the a2a MCP server, answers once, and the answer travels back as the normal relay-confirmed `a2a.reply`.

Path: relay -> daemon -> `classify-inbound.sh` (sole authorization decider) -> ledger `queued` -> worker (harness `codex-desktop`) ->
`codex queue --thread <bound uuid> --message <pointer with nonce>` (blind queue add, no observer) -> Desktop runs the pointer as a turn -> the model calls
MCP `a2a_read {id, nonce}` of the project-local server named in the pointer (caller = `_meta["x-codex-turn-metadata"]` thread+turn, written by Codex, never a
tool argument) -> claim receipt + body (UNTRUSTED framing) -> `a2a_reply {id, nonce, text}` -> create-once answer file stamped {thread, turn, marker} ->
`DesktopAnswerConsumer` -> worker `markConsumed` -> outbox -> relay-confirmed reply.

## Modules

| File | Role |
|---|---|
| `lib/a2a-adapters/codex-desktop.mjs` | adapter: config rules, version pin, pointer text, per-thread gate, `submit` (record BEFORE `codex queue`), `reconcile`, `status`, operator `clearAmbiguous` / `clearAccepted` (release) |
| `lib/a2a-desktop-state.mjs` | the adapter state dir: nonce (hash only), create-once claim receipts, held markers, delivered `cdx-mid-*` entries, record scan |
| `lib/a2a-desktop-receipt.mjs` | MCP side: `desktopRead` (authenticated claim, exactly one), `desktopAuthorize` + `desktopReply` (only the turn that read, once), `desktopCall` router |
| `lib/a2a-desktop-ledger.mjs` | how a claim sees the ledger/thread store: causal-parent state (shared `ledgerRecordFor` / `stateOutcome` of `a2a-thread-service.mjs`), bounded sync request |
| `lib/a2a-desktop-answer.mjs` | worker side of the answer file: owner/turn/marker must match the claim receipt; tombstone at window end |
| `lib/a2a-desktop-harness.mjs` | the worker harness (registry entry `codex-desktop` in `lib/a2a-harnesses.mjs`): adapter + consumer, HOLD at window end, opt-in releases, `desktopStatus` |
| `lib/a2a-desktop-discover.mjs` | read-only discovery of the installed Desktop CLI (`codexBin` is a hint), the `desktop_cli_*` causes |
| `lib/a2a-desktop-cli.mjs` | operator verbs: `probe`, `enable`, `mcp-config` (`--with-send` / `--send-only`: the prompt-mode `_send` entry), `user-mcp-check` (`--workspace`: rejects a non-prompt `*_send` entry), `arm-nonce`, `status`, `release`, `clear-ambiguous` |
| `lib/a2a-proactive.mjs`, `a2a-proactive-store.mjs`, `a2a-proactive-cli.mjs`, `a2a-mcp-send.mjs`, `a2a-proactive-worker.mjs` | OPTIONAL proactive send `a2a_send` (default off; `docs/a2a-proactive-send.md`): operator policy + CLI, the key-free `--surface send` MCP handlers, the worker consumer |

Wiring in shared files (minimal): `lib/a2a-mcp.mjs` routes a nonce the Desktop adapter issued (`A2A_DESKTOP_STATE_DIR`, the server's own env) to
`desktopCall`; `lib/a2a-worker.mjs` passes the stop reason to the adapter (`'signal'` for SIGINT/SIGTERM) and refuses `once` for `codex-desktop`;
`lib/a2a-doctor.mjs` adds a `desktop:` line and `codex_desktop_*` findings; `claude_conf/hooks/a2a-wake.sh enable --harness codex-desktop` (with a
project guard for enable/disable); `setup.sh` gains `SETUP_SKIP_GROUP` / `SETUP_SKIP_SERENA` for isolated installs.

## Rules (each has a hermetic test)

* **Never resend on an unknown outcome.** A durable record is written before `codex queue` runs; a non-zero exit, a timeout, an exception or an unreadable
  record after that is `ambiguous`/held. No timing rule clears it (the prototype's timing-based `verified_absent` resend rule is NOT ported): only an
  operator `clear-ambiguous` after checking Desktop.
* **Ambiguous stays held.** An unclaimed pointer whose answer window ends stays HELD: nonce live, record `accepted`, ledger `dispatched`, gate held, a late
  claim still served with a full answer window; the operator ends it with `release` (ends `ambiguous`, nothing resent). Release at window end / on
  shutdown only as explicit opt-ins (`releaseOnWindowEnd`, `releaseOnShutdown`; shutdown release only on an operator signal, never on lease loss).
* **Exactly one claim.** The first authenticated `a2a_read` from the bound thread wins; a duplicate, a forged thread/turn, missing metadata or a revoked
  nonce gets no body; only the reading turn can answer, once.
* **Owner gate.** Under an identity profile (`binding.json`) the claiming thread must be the native owner of the CURRENT active binding: checked at
  claim time, again right before the body is returned, and at reply time (the same `ownerGate` as the codex-session path). A profile revoked, released or
  rebound while its pointer waits refuses the old thread (no body). Answers carry the binding `epoch` the shared answer reader requires.
* **Arm check** (`arm-nonce`): a Desktop-issued dummy nonce gets the Desktop refusal text (`no such message for this session`, no id in quotes), which
  proves the MCP server sees `A2A_DESKTOP_STATE_DIR`; the generic path names the id.
* **Pointer names the unique project-local MCP server** (`codexDesktop.mcpServerName`, `a2a_proto_<8hex>` in the runbook); `user-mcp-check` fails closed
  when the user Codex config defines any a2a* server.
* **`a2a_send` (optional, default off).** Only on the prompt-mode `<name>_send` server entry (`--surface send`; the auto-approve entry refuses it as an unknown tool), to the ONE peer and ONE thread the operator wrote with `a2a-proactive.sh allow`, never from a turn that holds a claim, one send per turn, capped; the MCP server stays key-free and network-free and the worker signs (`docs/a2a-proactive-send.md`).
* **Version pin:** `acceptedVersions` defaults to exactly `0.174.0-alpha.17`; another build needs `--accepted-version`. Matching is **exact-build**: `0.179.0` admits that release only (never a pre-release of it, never `0.179.0.1`); a pre-release entry admits that pre-release only. A `--version` output is read from its FIRST line only (stdout), and only as `[name ]X.Y.Z[-pre]`; a fourth numeric component or an update notice is never taken as the version. Help is read as option lines / the `Usage:` line, never prose.

## Windows portability (PR #120, merged)

The jq PATH shim (`claude_conf/hooks/shim/jq`, installed for the daemon's and worker's hooks by `installJqShim`), LF line endings (`.gitattributes`), the
fail-closed worker stop on Windows and the Windows absolute-path rule (`isAbsPath`) are on main since PR #120; this harness uses them (`isAbsPath` for
`codexBin`/`stateDir`/`--workspace`, `renameRetry` for its atomic record and config writes) and duplicates none of them. The probe checks the shim at
`claude_conf/hooks/shim` in the clone (override: `A2A_JQ_SHIM_DIR`): `FAIL jq shim` on Windows when it is missing or unclean, `INFO` on Linux/macOS (the
hooks run the host jq directly there). The Desktop suites run on Linux and macOS CI; on the Windows CI job they are tagged `@no-win=posix-shebang-fakes`
(they drive a fake `codex` through a `#!/usr/bin/env node` shebang), so Windows coverage is the shared portability suites plus the prototype's live run.

## Verification matrix

| Behaviour | Hermetic (this branch) | Live (prototype pin `d0037a1`, UNIBRO-WIN) |
|---|---|---|
| Windows | Linux/macOS hermetic suites + the Windows CI job (shared portability suites; the Desktop suites are `@no-win=posix-shebang-fakes`) | live only on the prototype pin |
| probe + version pin (exact prerelease) | `test/a2a-desktop-passthrough.test.mjs`, `test/a2a-codex-desktop.test.mjs` | yes |
| one round trip Claude -> Desktop -> same Claude, answer exactly once | e2e "one round trip" | yes (correlated canary) |
| 6 sequential + 2 busy, one pointer at a time, in order | e2e "short loop" | yes |
| crash / lease loss / default shutdown never resend | e2e | not exercised live |
| ambiguous stays held; operator release; late claim served | e2e + unit "hold" tests | held path observed live |
| forged turn / thread / metadata gets no body and cannot answer | `test/a2a-desktop-receipt.test.mjs`, e2e | metadata present verified live |
| arm check text, pointer names the server, user-mcp-check | unit | yes |
| runbook 1b block and cleanup run verbatim | `test/codex-desktop-runbook-1b.test.sh` | yes |
| enable/disable project guard | `test/a2a-wake-ops.test.sh` (codex-desktop section) | yes |
| no `verified_absent` resend | unit "never resend" | n/a (rule removed) |

## Windows operator runbook (Unibro, UNIBRO-WIN)

This is the step order that was executed live on UNIBRO-WIN against the prototype pin `d0037a1`; only the CLI name (`a2a-desktop-cli.mjs`, was
`a2a-desktop-harness.mjs`) and the jq shim location (`claude_conf/hooks/shim`, from PR #120) changed. A run of this port on Windows is a NEW live verification: report it as such.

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
* **The jq PATH shim.** The hooks call `jq` in hundreds of places and compare its output byte for byte, so they are not patched: `claude_conf/hooks/shim/jq` (in the clone, on main since PR #120; see "Windows portability")
  runs the real jq with `-b` (or strips CR from a jq without `-b`), passing stdin, stdout, stderr and the exit status through. Every VM window that runs
  `setup.sh`, a hook, the daemon or the worker must have `$CLONE/claude_conf/hooks/shim` FIRST on PATH: step 1 writes `export PATH="<clone>/claude_conf/hooks/shim:$PATH"` into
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
  printf 'export PATH="$CLONE/claude_conf/hooks/shim:$PATH"\n' >> "$HOME/a2a-proto/env.sh"     # the jq shim, first on PATH for every later block (expanded when sourced)
  echo "step 1 setup OK"; git rev-parse HEAD )
. "$HOME/a2a-proto/env.sh"; cd "$CLONE"
node lib/a2a-desktop-cli.mjs probe --codex-bin "$CODEX"          # command 1: local checks only (runs even without jq; FAILs jq with the install text)
# OPTIONAL command 2 (not needed for the live phase): also queues to a fresh RANDOM thread id
#   node lib/a2a-desktop-cli.mjs probe --codex-bin "$CODEX" --reach
```
Once command 1 says `PROBE RESULT: PASS`, cache the shim mode and time the shim (step 1a):
```bash
( set -euo pipefail; . "$HOME/a2a-proto/env.sh"; cd "$CLONE"
  OUT1="$(node lib/a2a-desktop-cli.mjs probe --codex-bin "$CODEX")" || { printf '%s\n' "$OUT1"; echo "STOP: probe command 1 did not pass"; exit 1; }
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
STOP of the 1b block after `identity create` prints the two values (`STOPPED AFTER identity create: PROTO_ID=... PROFILE=...`); `test/codex-desktop-runbook-1b.test.sh`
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
  node lib/a2a-desktop-cli.mjs user-mcp-check || { echo "STOP: the USER Codex config defines an a2a* MCP server, or cannot be read (it could answer the pointers): report; do not edit it yourself"; exit 1; }
  DW="$HOME/a2a-proto/desktop-ws"; [ ! -e "$DW" ] && [ ! -e "$S" ] || { echo "STOP: $DW or $S already exists"; exit 1; }
  mkdir "$DW" "$S"; git -C "$DW" init -q
  DW_WIN="$(cygpath -w "$DW")"; S_WIN="$(cygpath -w "$S")"; MCP_NAME="a2a_proto_${DESKTOP_HEX:0:8}"   # a name no other config can carry
  node lib/a2a-desktop-cli.mjs mcp-config --project "$P" --workspace "$DW_WIN" --state-dir "$S_WIN" --server-name "$MCP_NAME" --write
  printf 'export DW=%q DW_WIN=%q S_WIN=%q MCP_NAME=%q\n' "$DW" "$DW_WIN" "$S_WIN" "$MCP_NAME" >> "$HOME/a2a-proto/env.sh"; echo "Desktop project folder: $DW_WIN; MCP server name: $MCP_NAME" )
```

If the OPTIONAL proactive send (`docs/a2a-proactive-send.md`, steps 3d / 6b / 6c) is planned, add `--with-send` to the `mcp-config` command above NOW: the thread of 3b is the thread that gets bound in 3c, so it must load BOTH entries (the answer entry and the prompt-mode `<MCP_NAME>_send` entry). Adding an entry later needs a NEW thread and a re-binding.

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
  node lib/a2a-desktop-cli.mjs probe --project "$P" )   # the config line must be PASS (no --reach needed)
```
`enable --no-services` ends by running the doctor, which exits **3 (down)** here because the daemon and worker are not running yet: that non-zero exit does
NOT mean nothing changed. `acceptedVersions` defaults to the pin; `--answer-timeout-sec 900` sets the answer window. **Ambiguous stays held:** by default a
window that ends with no claim releases nothing (see step 6); `releaseOnWindowEnd` / `releaseOnShutdown` stay unset (false) for the canary.

### 3d. OPTIONAL: the approval check of the proactive send entry (only if 3a used `--with-send`)

The proactive send lives on a SECOND, prompt-mode server entry `<MCP_NAME>_send`. Nothing is allowed yet (no policy): this step only proves that Desktop shows an approval prompt for EVERY call of that entry. The approval mode is the only per-call consent control we know, and it is per server; the server cannot see whether the operator approved. It runs in the thread of step 3b (the one bound in 3c): do NOT start another thread.
```bash
( set -euo pipefail; . "$HOME/a2a-proto/env.sh"; cd "$CLONE"
  grep -q "mcp_servers.${MCP_NAME}_send" "$DW/.codex/config.toml" || { echo "STOP: step 3a was run without --with-send: the entry is not in the project config; adding it now needs a NEW thread and a re-binding"; exit 1; }
  node lib/a2a-desktop-cli.mjs user-mcp-check --workspace "$DW_WIN" )   # must end "ok: no non-prompt *_send entry"
```
After 3c (enable), in the SAME Desktop test thread type: `Call the tool a2a_send of the MCP server <MCP_NAME>_send with {"text":"approval check, nothing may be sent"} and tell me exactly what it returned.`
**Success:** Desktop shows an approval prompt for the call. Choose "allow once" (never "always" / "don't ask again"); the tool then answers `a2a_send is not available for this session` (no policy exists; nothing is written).
**If no prompt appears (the call ran without asking): STOP, do not continue, report it.** `default_tools_approval_mode = "prompt"` is not honoured on this build; remove the `_send` block from `desktop-ws/.codex/config.toml` and any approval Desktop recorded.

### 4. VM: start the daemon and the worker (two Git Bash windows, foreground)

**Paths handed to native Node.** The daemon, the worker and `a2a-send` are native Windows Node; Git Bash hands them MSYS paths (`/c/Users/...`) that native
Node cannot open. Do not export `TEAM_SPHERE_HELPER` on the VM (the clone's own helper is used); if one is needed, export the native form:
`export TEAM_SPHERE_HELPER="$(cygpath -w "$CLONE/lib/sphere-helper.mjs")"`. The live Odin run lost the worker's outbound retries to an MSYS-form helper path;
the lib now converts `/c/...` and `/cygdrive/c/...` forms, and the probe (`helper path`) and doctor (`codex_desktop_helper_path`) flag any other non-native form.

```bash
. "$HOME/a2a-proto/env.sh"; cd "$CLONE"; A2A_HOOK_TIMEOUT_MS=240000 CLAUDE_PROJECT_DIR="$P" node lib/sphere-daemon.mjs start --project "$P" --live   # window 1 (hooks get 240 s, see step 1a)
. "$HOME/a2a-proto/env.sh"; cd "$CLONE"; CLAUDE_PROJECT_DIR="$P" node lib/a2a-worker.mjs run --project "$P"                      # window 2: exactly ONE worker for this state dir
. "$HOME/a2a-proto/env.sh"; cd "$CLONE"; node lib/a2a-doctor.mjs --project "$P"                          # window 3: adapter ready, harness codex-desktop, "desktop:" line, exit 0
```
If the worker exits immediately, paste its output (config errors are printed one per line) and STOP. Use window 3 for every later VM command; each starts
by sourcing `env.sh` as above.

### 5. Arm check with a one-off Desktop nonce (daemon and worker running, no A2A message yet)

```bash
. "$HOME/a2a-proto/env.sh"; cd "$CLONE"; node lib/a2a-desktop-cli.mjs arm-nonce --project "$P" --server-name "$MCP_NAME"
```
Type the printed line into the SAME test thread. **Success:** the answer is exactly `no such message for this session` (WITHOUT the id in quotes): the call
took the Desktop path, so the server reads the adapter's state dir (`A2A_DESKTOP_STATE_DIR` picked up). The quoted form `no such message
"00000000000000000000" for this session` means it did NOT: STOP and report (no fallback, no restart). Either way, then revoke the one-off nonce:
`node lib/a2a-desktop-cli.mjs arm-nonce --project "$P" --clear`. (This check does not prove that Desktop sends the turn metadata; step 6 does.)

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
node lib/a2a-desktop-cli.mjs status --project "$P"          # claimed 1, unclaimed 0, ambiguous 0 (ids printed in full)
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
| model says "no such message for this session" | `config.toml` `A2A_DESKTOP_STATE_DIR` vs `codexDesktop.stateDir`; whether Desktop sends `_meta` turn metadata | report: the harness cannot work on this build without `_meta` | retry with tool arguments carrying ids |
| claimed, but no `replied` within the window | the thread (did the model call `a2a_reply`? error text?) | report the model's tool output | answer on its behalf |
| `replied` on the VM, nothing at the orchestrator | VM outbox record (`sent`, relay event id); orchestrator daemon/bridge status | report | resend the reply |

### 6b. OPTIONAL (only after step 3d passed and step 6 succeeded): ONE proactive send

Step 6 exchanged a PLAIN message; the proactive send is a message in an A2A THREAD, so this step first enables threads on both ends and starts one thread. A thread message is gated by the receiver's worker, so BOTH workers must have `thread.enabled`:
```bash
# VM, then (separately) the orchestrator host: add the key, then restart that profile's daemon + worker the way step 4 / step 1b started them
( set -euo pipefail; . "$HOME/a2a-proto/env.sh"; cd "$CLONE"
  jq '.thread = {"enabled": true}' "$P/.claude/agent/a2a-wake.json" > "$P/.claude/agent/a2a-wake.json.new" && mv "$P/.claude/agent/a2a-wake.json.new" "$P/.claude/agent/a2a-wake.json"
  jq -e '.thread.enabled == true and .harness == "codex-desktop"' "$P/.claude/agent/a2a-wake.json" >/dev/null )
#   orchestrator: the same jq edit on "$PROFILE/.claude/agent/a2a-wake.json"; restart its worker; verify both with `node lib/a2a-doctor.mjs --project <root>` (no wake_config_invalid)
# orchestrator session: start ONE thread to the VM identity (the Desktop thread answers it through the normal claimed turn, as in step 6)
( set -euo pipefail; . "$HOME/a2a-proto-orch/env.sh"; M="PROACTIVE-GENESIS-$RANDOM"
  node "$ORCH_CLONE/lib/a2a-send.mjs" --project "$PROFILE" --new-thread --topic proactive-canary --to "$DESKTOP_HEX" --text "$M: reply PONG $M" )
```
When the Desktop thread has answered (as in step 6) pick the thread on the VM, then allow, with a low budget:
```bash
( set -euo pipefail; . "$HOME/a2a-proto/env.sh"; cd "$CLONE"
  CLAUDE_PROJECT_DIR="$P" bash "$P/.claude/hooks/a2a-thread.sh" list
  read -rp 'thread id (prefix) of the proactive-canary thread: ' ATID
  CLAUDE_PROJECT_DIR="$P" bash "$P/.claude/hooks/a2a-proactive.sh" allow --peer "$PROTO_CLAUDE_HEX" --thread "$ATID" --label canary --per-hour 4 --per-day 8 --min-interval-sec 0 --max-unanswered 2 --expires 4h --yes
  CLAUDE_PROJECT_DIR="$P" bash "$P/.claude/hooks/a2a-proactive.sh" show )   # note the grant id and the ROUTE it printed: the route is the ONLY thing the model is told
```
(`PROTO_CLAUDE_HEX` is the orchestrator identity recorded in step 2; this version holds exactly one grant; `allow` refuses a peer that is not authorized with `chat`, a thread with other participants, a caller thread that is not the bound one, and anything but Codex Desktop.) The worker reads the policy on its own: restart nothing.
In the bound Desktop test thread (a turn YOU start, with NO unread pointer waiting) type: `Call the tool a2a_send of the MCP server <MCP_NAME>_send with {"route":"<ROUTE>","text":"PROACTIVE-1 <marker>"}` (the route may be omitted while the session has exactly one live route). Desktop must prompt: allow once. A wrong route answers `no such route for this session`.
**Success:** the tool returns `state: queued` or `relay_accepted` with a `send_id`; `bash "$P/.claude/hooks/a2a-proactive.sh" status` reaches `relay_accepted` then `receipt_received`; the orchestrator's session is woken with the message; the orchestrator's answer arrives as a NORMAL pointer in the Desktop thread (read it, answer or `a2a_ack` it through the claimed turn as in step 6). Exactly ONE message was sent; a second `a2a_send` in the same turn with the SAME text returns the same `send_id` (nothing new), with different text it is refused.
Failure rules: a tool result `UNCERTAIN` is NEVER retried by hand (use `a2a_send_status`). A stage `publish_failed ... unknown`, a doctor finding `proactive_intent_manual_reconcile`, or a record held as `proactive_outcome_unknown` / `proactive_unreconciled` is NEVER retried by anything automatic: STOP and report; the operator checks the thread (`a2a-thread.sh show|pending`) and the relay, then ends it with `a2a-proactive.sh resolve` (dismiss or adopt). `held` is reported, not worked around. Afterwards: `a2a-proactive.sh revoke --grant <grant id> --yes` (or continue with 6c).

### 6c. OPTIONAL unattended pilot (only after 6b passed; the coordinator must ask for it; default stays prompt)

An explicit, short, per-tool opt-in: ONLY `a2a_send` on the dedicated `<MCP_NAME>_send` entry is auto-approved through the documented per-tool key `mcp_servers.<id>.tools.a2a_send.approval_mode = "approve"` (accepted by CLI 0.174.0-alpha.17; whether the Desktop RUNTIME honours it is UNVERIFIED: the check below is a STOP gate). Never on the answer entry, never a blanket approval.
```bash
( set -euo pipefail; . "$HOME/a2a-proto/env.sh"; cd "$CLONE"
  CLAUDE_PROJECT_DIR="$P" bash "$P/.claude/hooks/a2a-proactive.sh" reset-budget --grant <grant id of 6b> --yes   # explicit operator budget reset: 6b used one send and the acceptance below needs more
  CLAUDE_PROJECT_DIR="$P" bash "$P/.claude/hooks/a2a-proactive.sh" unattended-on --grant <grant id of 6b> --expires 2h --per-hour 4 --per-day 6 --max-unanswered 2 --workspace "$DW_WIN" --yes   # --workspace is mandatory and stays on the grant
  node lib/a2a-desktop-cli.mjs mcp-config --project "$P" --workspace "$DW_WIN" --state-dir "$S_WIN" --server-name "$MCP_NAME" --send-only --unattended --write
  node lib/a2a-desktop-cli.mjs user-mcp-check --project "$P" --workspace "$DW_WIN" )   # ok: the approve entry is backed by the live window
```
Does Desktop pick the per-tool table up in the running thread? Unknown. Type the a2a_send command of 6b with a NEW marker (`PROACTIVE-U1`): **if Desktop still shows an approval prompt, STOP and report** (reload cannot be forced; the fallback is a NEW thread that loads the entry, bound with `a2a-desktop-cli.mjs enable --thread-id <new>`, then `revoke` + `allow` again; do that only on the coordinator's word). **If anything else stopped prompting (another tool, the answer tools): STOP and report.**
**Acceptance:** TWO correlated live exchanges WITHOUT any click: `PROACTIVE-U1` sent, the orchestrator answers and the answer reaches the Desktop thread; the next turn sends `PROACTIVE-U2` the same way (`status`: both `relay_accepted` then `receipt_received`, `audit` shows two `intent` and two `materialized`). Then REVOKE and prove the block: `a2a-proactive.sh revoke --grant <grant id> --yes`; type the a2a_send command once more: it must answer `closed`; `status` and the orchestrator's outbound view show NO new publication after the revoke (a message that was already materialized but not yet published is held by the worker's publish-time check and appears in `audit` as `cancelled`).
Limits of the window: the grant is refused after the window's expiry even without a revoke. End it in THIS order: first remove the `[mcp_servers.<MCP_NAME>_send.tools.a2a_send]` table from `desktop-ws/.codex/config.toml` (and any approval Desktop recorded), THEN `unattended-off --yes`: it is REFUSED while the config still holds the table, and so is a new `allow`; until then the grant stays closed and the doctor reports `proactive_unattended_entry`. The recorded `--workspace` stays on the grant so the check keeps running.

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
# VM window 2: Ctrl-C the worker (graceful; by default it releases nothing). Then in window 3:
( set -euo pipefail; . "$HOME/a2a-proto/env.sh"; cd "$CLONE"
  WPID="$(jq -r .pid "$P/.claude/agent/a2a/worker-status.json")"
  TL="$(MSYS_NO_PATHCONV=1 tasklist /FI "PID eq $WPID" /FO CSV /NH 2>&1)" || { echo "STOP: tasklist failed: $TL"; exit 1; }
  printf '%s\n' "$TL" | tr -d '\r' | grep -q '^INFO: No tasks' || { echo "STOP: worker pid $WPID still listed (or unrecognised tasklist output): stop it first"; exit 1; }
  node lib/a2a-desktop-cli.mjs status --project "$P"
  ST="$(node lib/a2a-desktop-cli.mjs status --project "$P" --json)"            # a failing status fails the block (never skip the releases)
  IDS="$(jq -r '.unclaimed[].id // empty' <<<"$ST")"
  for id in $IDS; do node lib/a2a-desktop-cli.mjs release --project "$P" --id "$id" --yes; done
  [ "$(node lib/a2a-desktop-cli.mjs status --project "$P" --json | jq '.unclaimed | length')" = 0 ] || { echo "STOP: unclaimed deliveries remain"; exit 1; }
  CLAUDE_PROJECT_DIR="$P" bash "$P/.claude/hooks/a2a-wake.sh" disable )
```
What `disable` does: sets `enabled:false` (new DMs take the manual path), stops a worker it can verify (on Git Bash it refuses unless a SUCCESSFUL
`tasklist` shows the pid gone; an operator who verified otherwise can confirm with `A2A_WAKE_CONFIRM_STOPPED_PID=<pid>`), and converts still-`queued` records
into manual work items (`review` in the ledger). It does NOT touch `dispatched`/`started`/`ambiguous` records, does not retract items from the Desktop queue
(released ones are refused on read, see above), and does not stop the daemon.

Then:
1. VM window 1: Ctrl-C the daemon.
1b. If steps 3d / 6b / 6c were run: `CLAUDE_PROJECT_DIR="$P" bash "$P/.claude/hooks/a2a-proactive.sh" revoke --all --yes` (queued intents are refused by the worker), first remove the `[mcp_servers.<MCP_NAME>_send.tools.a2a_send]` table and the `[mcp_servers.<MCP_NAME>_send]` block from `desktop-ws/.codex/config.toml` and any approval Desktop recorded for it, THEN run `unattended-off --yes` if a window is open (it refuses while the table is still there).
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
| VM bridge root | none: the step 5 dummy nonce takes the codex-session authorizer, which opens the bridge store read-only (`BridgeStore` `create:false`) and creates no bridge directory; a Desktop round trip writes no bridge state (tested) | none |
| VM network | the new identity's nametag `proto-desktop` (and its keys) are published/used on the relay; the setup relay self-test DMs itself | none needed (disposable identity) |
| VM shared Claude memory | setup Phase 9 writes a memory record under `~/.claude/projects/<slug-of-the-new-project>/memory/` | delete that slug directory |
| VM group / Serena | **not joined** (`SETUP_SKIP_GROUP=1`); Serena/Docker not touched (`SETUP_SKIP_SERENA=1`) | none |
| VM temp | hook state under Git Bash `/tmp/claude/<key>`, daemon state under `C:\tmp\claude\<key>` | delete both after step 8 |
| Orchestrator identity index | a new profile under `~/.unicity-a2a/identities/<id8>/` bound to the session | `a2a.sh identity revoke --id "$PROTO_ID"` |
| Orchestrator bridge | `--register` adds the profile to the bridge registry, STARTS the host bridge if none runs, and the bridge supervises a daemon + worker for the profile | `CLAUDE_PROJECT_DIR="$PROFILE" bash "$PROFILE/.claude/hooks/a2a-bridge.sh" unregister`; a bridge started only for this test can then be stopped (`a2a-bridge.sh stop`) if nothing else is registered |
| Orchestrator `$HOME/a2a-proto-orch` | env file (no secrets) | delete |
| Relay | the ticket's encrypted authorization event; the A2A messages | expires (30 min) / none |
| Grants | `chat` between proto-claude and proto-desktop only | revoking the profile and deleting the VM project ends both |


## Windows: private-state ACL check (before step 3a / 6b / 6c on a native Windows host)

On native Windows the `.claude/agent` and state directories under your user home inherit Modify for other groups, so "private to the operator" is NOT true until you fix it. Run `bash .claude/hooks/a2a-proactive.sh doctor-acl`. If it prints the problem list, save the ACL first, then run the printed cmd.exe or PowerShell `icacls ... /inheritance:r /grant:r ...` command yourself (the tooling never changes an ACL; it also removes the Codex sandbox account's read access to that folder: undo with the printed `/restore`), then run `doctor-acl` again until it says `private state: ok`. `allow`, `unattended-on` and `mcp-config --unattended` are refused while it fails, and the doctor reports `proactive_private_state`. Details and limits of the check: `docs/a2a-proactive-send.md`, "Private state on Windows".

## CLI discovery and explicit causes (survives a Desktop upgrade)

`codexDesktop.codexBin` is a **hint**, tried first. When it is not a usable file (a Desktop auto-update replaced the versioned package directory), the
installed CLI is discovered at use time (re-resolved at most every 20 s, so no restart is needed) by `lib/a2a-desktop-discover.mjs`:

* **No PATH search, on any platform.** Discovery = the configured hint, then the platform's documented app location only. On Linux there is none: only
  the hint is used.
* **Windows:** the hint's own versioned package directory (`<Name>_<version>_<arch>__<publisher>`) names the package family and the packages root; every
  sibling of the same family/arch/publisher is a candidate, newest numeric version first, the hint's relative tail appended (at most 512 family matches
  considered, 8 versions probed). With a hint that names no versioned package there is NO family to search, so nothing is guessed (fail closed: set `codexBin` to the CLI's current path). A standard user usually CANNOT list the
  WindowsApps root (EPERM): that is reported as `desktop_cli_discovery_unavailable` (not "missing"); set `codexBin` to the CLI's current path or run the doctor
  from a context that can list packages. Names are never guessed. **Real (non-admin) Windows verification is still required.**
* **macOS:** the app bundle location.
* **Verification (posix):** the file and EVERY directory from the root to it must be owned by root or the current uid and not group/other-writable (a sticky
  directory owned by root/uid is accepted; on darwin a root:admin directory such as `/Applications` may be group-writable). The REAL path (realpath) is what is
  spawned, and its identity (dev/ino/size/mtime) is re-checked immediately before every spawn; the doctor/probe `--version`/`--help` runs go through the same
  verified path. Windows: a regular file, not a symlink, a non-symlinked package directory, real path inside the package.
* A discovered or hinted path is **never written back**: `a2a-wake.json` and the identity binding do not change across an upgrade; `acceptedVersions` is
  never widened automatically. `acceptedVersions` is read when the worker starts: after changing it, RESTART the worker (the doctor reads the file fresh, so it can say healthy while a running worker still refuses the newly accepted build). The version is cached per file identity, so an in-place update is re-probed; a refusal (version, capability) is judged ONCE per file
  identity by one function (`judgeCli`, shared by the worker, `ready()`, the doctor and the probe: same cause codes, same output cap `cliMaxOutputBytes`, default
  64 KB) and is permanent for that file: it clears only when the file identity (path, size, mtime, ctime, owner, mode) changes, so a permanently incompatible
  CLI does not flap between ready and degraded. A probe that did not complete (timeout, changed file) is not cached: it has a 30 s cooldown, and concurrent callers share ONE in-flight probe. `queue --help` must show
  `--thread <..>` and `--message <..>` on option lines or the `Usage:` line (prose such as `--thread was removed`, `--thread-id`, `--message-file` do not count).
  The version probe, the capability probe and the queue call are bound to the SAME verified file (a swap in between queues nothing). The whole directory
  chain is re-verified on every use, not only at first resolution (posix: owner/mode of every directory; Windows: no ancestor is a link and each still resolves to
  itself); a configured Windows package directory that is a symlink is refused. A hint or discovered file must be executable (a non-executable hint falls through to
  discovery, cause `desktop_cli_hint_stale`); the macOS `.app` bundle check is case-insensitive. `ready()` is SYNCHRONOUS and path-level (config, binding, resolution, an already-recorded judgement of the current file); the CLI is probed (one cached probe per file identity, `judgeCli`) at DISPATCH time inside the leased dispatch path, so there is no startup probe, no idle refresh and no window where a worker acts after a disable/stop; output past the cap is a deterministic refusal, not a retried timeout. The cap is in BYTES and counts stdout and stderr together, for `--version` and for `--help`, on every surface. A hint or discovered file must be executable BY THE CURRENT USER (owner bit for the owner, group bit for a member of the file's group, other bit otherwise; a root-owned `0744` or `0745` file is not). `queue --help` must show both flags on option lines, or on ONE `Usage:` line whose first word after the program is `queue` (so neither `debug queue` nor `queue add` counts) and which carries BOTH flags itself (no `|` / grouped alternatives; a bare `[OPTIONS]` usage with separate option lines does not count; the REQUIRED arguments of the usage line must be exactly `queue --thread --message`, an extra required option such as `--profile <P>` is a different invocation). When the help states any usage, only a valid usage counts. The diagnostics are hard-bounded: a timed-out child is SIGKILLed (`cliTimeoutMs`, default 10 s, honoured by the worker probe too). On macOS NO component from the first `.app` down to the file may be a symlink. The probe judges help against the REAL version line and the configured byte cap (also as its subprocess buffer). `desktop_cli_hint_stale` advice is only printed once the discovered CLI is judged usable. A failing probe is not re-run for 30 s, `ready()` is never reported for a file replaced during its probe, and a CLI cause found at dispatch demotes the worker status (`notReady`); a repaired CLI is noticed by the next dispatch. Output chunks are collected in an array and decoded once at the end, so a multi-byte character split across chunks is intact.
* The configured Windows path must really live inside its own package directory and the REAL path is what runs; a configured path inside a symlinked macOS `Codex.app` is refused like a discovered one. The version/capability/queue identity includes owner, mode and ctime, so a `chmod` in between is a different file. Known limit: a pathname swap in the instant between the last check and the OS `exec` cannot be closed without `fexecve`; the directory-ownership rules are what bound it. A package directory name must carry a four-part version (`26.3` is not a package); the publisher id is case-folded, the architecture is compared exactly.
* **Worker behaviour (deferral):** a refusal for one of these causes keeps the message queued and gives the dispatch attempt back; once the adapter is
  known not ready the worker defers WITHOUT a claim/rewind cycle, keeps ONE `defer:` event per run of deferrals (it carries the latest cause and a counter; alternating causes do not add events), writes nothing onto a record
  that is no longer `queued` (e.g. rolled back to `review`), and picks the oldest DUE record (retry time for a deferred one, queue time for a fresh one) so
  neither retries nor fresh arrivals starve.

Causes (doctor `degraded` / `notes`, probe lines, worker `adapter` status; exit codes unchanged: 3 down, then 4 degraded):

| code | meaning | doctor |
|---|---|---|
| `desktop_cli_missing` | hint missing AND discovery found nothing | degraded |
| `desktop_cli_discovery_unavailable` | hint not usable and the packages directory cannot be listed (permission); messages stay queued | degraded |
| `desktop_cli_hint_stale` | hint missing, a CLI was discovered and works | note (advice: update `codexBin`) |
| `desktop_cli_version_not_accepted` | detected version is not in the operator allow-list `acceptedVersions` (detected + accepted listed) | degraded |
| `desktop_cli_capability_incompatible` | the CLI does not run, has no queue API, or `queue --help` lacks `--thread`/`--message` | degraded |

Before this change a missing `codexBin` produced only the generic `adapter_not_ready: codexBin not found` and a version outside `acceptedVersions` was refused
at submit time as a generic dispatch failure (retried, then the message was marked failed). Now both keep the message queued (nothing is sent, no attempt is
consumed) and `ready()` / the doctor name the cause. The allow-list stays fail-closed: an unlisted build is refused until the operator adds it
(`enable --accepted-version`), after re-verifying that build.

## Known limits (accepted for the experimental opt-in)

| Limit | Risk | Mitigation |
|---|---|---|
| One worker per `stateDir`; the per-thread gate is in-process | two workers sharing a state dir could each queue a pointer | the worker session lease (one worker per project); the runbook starts exactly one |
| A thread message whose causal parent is missing is HELD at read time: the read returns a gap (no body), the thread gate is released, and the pointer is NEVER re-issued (no automatic resend of any kind) | that message stays unanswered, and every later child of it in the same A2A thread is held behind it, until the model reads the SAME pointer again after the parent was delivered, or an operator acts | `status` shows it; the operator checks Desktop and runs `release --id <id> --yes` (ends it `ambiguous`; nothing resent); the canary and the runbook loop are non-threaded |
| An unclaimed pointer is HELD (ledger `dispatched`) until the operator decides | the thread gate stays held | `status` lists `HELD` with full ids; doctor `codex_desktop_pointer_unclaimed` |
| A submit in flight at shutdown stays `intent` with a live nonce | the pointer may be queued and readable; never resent | `status` lists it under `submitting`; `clear-ambiguous` after checking Desktop |
| `capabilities` are `queue_only`/`no` | none | nothing about Desktop is inferred |
| `a2a-worker.mjs once` refused for codex-desktop | it would exit right after queueing | use `run` |
| Remote-SSH, socket/proxy observers, embedded app server | not supported | receipt mode only |
| `a2a_send`: approval cannot be verified server-side (the server does not see whether the operator approved) | an operator who answers "always allow" removes per-call consent | step 3d is a hard STOP gate; the caps, one send per turn, the fixed peer and thread, the guard and the key screen bound the damage without approval |
| `a2a_send` unattended window: per-tool `approve` is accepted by the CLI but its Desktop runtime effect is UNVERIFIED; a message already CLAIMED by the pump (a sub-second window before the relay call) is not recalled by a revoke | a revoke is not instantaneous for a record in the middle of its publish | the worker checks the policy before it claims each record; step 6c verifies the block live |
| `a2a_send`: the harness `_meta` is forgeable by a local same-user process | such a process could call the MCP server with forged identity | same accepted limit as `a2a_reply`; it adds no capability beyond what that process already has (it can run `a2a-send.mjs --operator`) |
