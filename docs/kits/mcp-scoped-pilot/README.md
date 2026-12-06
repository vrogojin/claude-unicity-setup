# Kit: scoped A2A MCP pilot for Codex Desktop

Goal: put ONE synthetic A2A message, under ONE new reference, in front of ONE Codex Desktop session in a disposable profile. The model gets
`a2a_read` and at most one `a2a_reply` to the test peer, nothing else. Wrong-reference refusal and repeated-reply refusal are verified
BEFORE any live delivery, and Nostr worker routing stays off throughout.

Server: `lib/a2a-mcp.mjs --scoped` (`lib/a2a-mcp-scoped.mjs`, [`docs/a2a-mcp.md`](../../a2a-mcp.md) "Scoped mode"). Helper:
`pilot.mjs` in this directory: ONE cross-platform Node script (`setup`, `inject`, `verify`, `status`, `teardown`; Windows, macOS, Linux; no shell
scripts, no PowerShell, no encoded commands, no child process except the MCP server it probes). Tests: `node test/a2a-mcp-scoped.test.mjs`,
`node test/a2a-pilot-kit.test.mjs`. Hermetic tests only so far.
Nothing in this kit has been run against a real Codex Desktop yet.

## How the request maps to the build

| Requirement | How it is met |
|---|---|
| one NEW synthetic reference, disposable profile only | `pilot.mjs setup` creates a fresh state root in the OS temp dir; `inject` writes exactly one message there. It refuses a target outside that root (after realpath), a root that holds `identity.json`, or a second message. |
| model gets `a2a_read` + at most one fixed `a2a_reply` | The server lists exactly these two tools (test plus probe check). `a2a_reply` is create-once on disk, so a second call is refused (`code 4`), even after a server restart. |
| reply only to the test peer | `a2a_reply` has no `to` argument. The answer goes to the bound message's sender, and the server refuses unless that sender equals `--peer`. |
| no sharing tools, no global config | The scoped mode has no share/ack/list/send tools, no resources and no prompts. The entry goes in the Desktop project's `.codex/config.toml`. The kit never edits the global Codex config; it only reads it, to back it up (see "Trust" for the one change the operator or Desktop may make). |
| no credentials for the model | The state root holds no keys. The server reads no identity/config/registry file and no environment variable. Outputs and errors carry no paths. |
| exact session ↔ reference binding | The ref and peer are launch arguments in the registered MCP entry. With `--thread <id>`, the server also pins one Codex thread. See "Binding". |
| refusal checks before live delivery | `pilot.mjs verify` runs them against a throw-away copy, and the in-Desktop checks in step 6 run before anything is relayed. Without a worker, nothing is ever sent. |

## What the official Codex docs say (fetched 2026-12-06)

The `developers.openai.com/codex/*` URLs now redirect to `learn.chatgpt.com/docs/...`. Sources:
[MCP](https://learn.chatgpt.com/docs/extend/mcp), [config reference](https://learn.chatgpt.com/docs/config-file/config-reference),
[advanced config](https://learn.chatgpt.com/docs/config-file/config-advanced), [CLI reference](https://learn.chatgpt.com/docs/cli/reference).
Some pages were read in part only, as noted in the handoff report.

**Stated in the docs:**

- stdio servers live under `[mcp_servers.<id>]` with `command`, `args`, `env`, `env_vars`, `cwd`, `startup_timeout_sec` (default 10), `tool_timeout_sec` (default 60), `enabled`, `required`, `enabled_tools`, `disabled_tools`, `default_tools_approval_mode`, and `tools.<tool>.approval_mode`.
- `enabled_tools` is an "Allow list of tool names exposed by the MCP server". `disabled_tools` is a "Deny list applied after `enabled_tools`".
- The approval modes are `auto | prompt | writes | approve`. Only `writes` is defined: it "prompts for tools that aren't marked read-only". This kit uses `writes`, and `a2a_read` carries `readOnlyHint: true`.
- Config location: "By default this is `~/.codex/config.toml`, but you can also scope MCP servers to a project with `.codex/config.toml` (trusted projects only)". Also: "Codex loads project-scoped config files only when you trust the project. Untrusted projects skip project-scoped `.codex/` layers."
- "The ChatGPT desktop app, Codex CLI, and IDE extension share this configuration." The app's own route is Settings, then MCP servers, then Add server, then Restart. That UI route writes user configuration, so this kit does NOT use it.
- Trust is `projects.<path>.trust_level = "trusted" | "untrusted"`, a USER-level key in `~/.codex/config.toml`. The CLI docs say `codex exec --trust` saves trust for future chats, i.e. it WRITES the user config: do not use it here.
- `-c/--config key=value` takes dotted keys parsed as TOML (example: `mcp_servers.context7.enabled=false`). It is per run. The docs do not say whether it applies to the CLI only or also to Desktop: treat that as unverified.
- Local state lives under `CODEX_HOME` (default `~/.codex`).

**Not stated in the docs (treat as unknown):**

- what `auto`, `prompt` and `approve` mean, and the default approval mode;
- whether a stdio child inherits the whole environment (this server needs none);
- whether the app picks up a project config change without a restart;
- whether the app shows a trust prompt for a newly opened folder;
- whether the app honours a `CODEX_HOME` set at launch;
- whether `-c` overrides apply to the Desktop app at all.

**What PR #88 assumed:** its Codex block says "Codex has no per-tool switch we rely on" and uses `default_tools_approval_mode = "approve"`. The
docs do list `enabled_tools` and per-tool `approval_mode`, but they do not define `approve`. This kit relies only on documented behaviour
(`enabled_tools` and `writes`), and the server itself exposes only two tools either way.

## Layout and prerequisites

- `REPO`: this repository checkout at the pilot commit. Node 20 or later. Nothing else: no bash tools, no PowerShell scripts, no relay, no daemon, no worker, no identity.
- Every step below runs `pilot.mjs` from `REPO` with the SAME Node each time. The pilot lives in ONE directory in the OS temp dir, printed by `setup`:
  `project/` (the disposable Desktop folder, containing only `.codex/config.toml`), `state/` (the disposable state root, a SIBLING of `project/`, never
  inside it), `snapshot/` (the backup of your global Codex config) and `pilot-state.json`.
- `PEER`: the test peer's public key (64-hex or npub). Before any live delivery any key works, e.g. 64 times `c`.
- **Threat model.** Assume the model (the Codex session) can write anywhere inside the pilot directory and probably the OS temp dir. The kit is
  built for that: `pilot-state.json` is untrusted (nothing in it picks a path outside the pilot directory, a hash, a platform or a program);
  before any read or copy under `state/` or `project/` the tree is checked (read only) to hold only plain files and folders (no symlinks,
  junctions or hard links, every real path inside the pilot directory); and the "global config unchanged" verdict is made only against the
  SHA-256 that YOU copied from `setup`'s output.
  **The kit deletes only files and folders it created, identity-checked; lock handling in the inbox never removes trees.** `pilot.mjs` has no
  recursive delete. The inbox code it runs through (`lib/a2a-inbox.mjs`, used by `inject` and by `verify`'s synthetic messages) removes a
  stale lock by lstat first (a link or other non-folder at a lock path: only that entry is unlinked, never its target), then `unlink` of the
  lock's one `owner` file and `rmdir` of the then-empty folder; a lock folder holding anything else is left untouched and the command fails
  closed (`error E_LOCK_CLUTTERED: <hint>`, exit 2, nothing deleted). This is a backport of PR #93's lock hardening (see "Divergence after
  PR #93 lands"). It deletes only the individual files and folders it created itself, each recorded when it was made
  by name and by file identity (device + inode), together with the identity of the folder holding it. Immediately before each delete it
  re-checks the whole path (no link or junction in any component, the holding folder still the recorded one) and the entry itself (a plain
  single-link file, or a plain folder, with the recorded identity); a link, junction, hard link or replaced folder stops the command at once
  with nothing further deleted. Folders are removed only when empty. Everything else in the pilot directory (written by Desktop, the MCP server,
  `verify`'s probe server, or the model) is left in place, and `teardown` prints the commands to remove the pilot directory by hand.
  **Residual, stated plainly:** a process that can write the pilot directory can still tamper with files there before teardown (for example
  forge an answer file, or replace a file the kit made: a replaced plain file is then simply left in place). Node has no `unlinkat`, so a
  window of microseconds remains between the last check of an entry and its delete; that is why the kit deletes only its own few dozen entries,
  each checked right before its delete, and leaves the rest to one manual step after Desktop is quit. In that window a racing process that
  swaps a just-checked folder for a link can make the kit delete ONE file outside the pilot directory that has the same name as the entry
  being deleted (for example `config.toml`; if that is your global Codex config, `teardown ... --restore-global` puts the backup back). Never
  a tree, and never more than that one entry per race.
  **Second residual (lock code):** in 1 of 15 racing test rounds a victim's file named `owner` was deleted and re-created holding the kit's
  lock data (a check-to-use race in the inbox lock code). So run the kit only in a disposable profile, on a machine with nothing precious in
  folders the Codex session could link to.
  **Third residual (inbox path):** `inject` and `verify` check the inbox path once; after that `lib/a2a-inbox.mjs` creates and writes through
  whatever is there (folders, record and alias files, quota files, the lock folder and its `owner` file). If the model swaps `inbox/`, `locks/`,
  `tmp/`, `aliases/` or `quota/` for a link in that window, the inbox code creates new entries (kit-chosen names and contents, possibly leftover
  temp files; in tests 16-25 per race) in the folder the link points to, so `inject`/`verify` can create files OUTSIDE the pilot directory if the
  model races them. Nothing existing is overwritten by this, except the lock `owner` file case above. Before every `inject` or `verify`, QUIT
  Codex Desktop (and every codex process using the project) fully; this matters most in step 6.5, where `verify` is run while Desktop is open.
  **The manual step is effectively always needed:** a normal run leaves `verify`'s `.probe-*` folder (what the probe server wrote is never
  deleted by the kit), so plan on the one manual removal after teardown.

### How to type the commands (Windows, macOS, Linux)

Open a terminal in `REPO` first. The examples use the pilot directory `C:\Users\Me\AppData\Local\Temp\a2a-pilot-AbC123`; always paste the exact
path `setup` printed, inside double quotes, with no trailing backslash.

| Shell | Change to the repo | Run a step (`node` on PATH) | If `node` is not on PATH |
|---|---|---|---|
| PowerShell | `cd "C:\path to\claude-unicity-setup"` | `node docs\kits\mcp-scoped-pilot\pilot.mjs verify --pilot "C:\Users\Me\AppData\Local\Temp\a2a-pilot-AbC123"` | `& "C:\Program Files\nodejs\node.exe" docs\kits\mcp-scoped-pilot\pilot.mjs verify --pilot "C:\...\a2a-pilot-AbC123"` |
| cmd.exe | `cd /d "C:\path to\claude-unicity-setup"` | `node docs\kits\mcp-scoped-pilot\pilot.mjs verify --pilot "C:\Users\Me\AppData\Local\Temp\a2a-pilot-AbC123"` | `"C:\Program Files\nodejs\node.exe" docs\kits\mcp-scoped-pilot\pilot.mjs verify --pilot "C:\...\a2a-pilot-AbC123"` |
| macOS / Linux | `cd "/path to/claude-unicity-setup"` | `node docs/kits/mcp-scoped-pilot/pilot.mjs verify --pilot "/tmp/a2a-pilot-AbC123"` | `/usr/local/bin/node docs/kits/mcp-scoped-pilot/pilot.mjs ...` |

The forward-slash form `node docs/kits/mcp-scoped-pilot/pilot.mjs ...` that `setup` prints also works in PowerShell and cmd. In PowerShell the
`&` is needed only when the Node path is quoted. Find the Node path with `(Get-Command node).Source` (PowerShell) or `where node` (cmd).

## Steps

Each step lists the exact line to type (PowerShell and cmd are identical apart from the `&` / `cd /d` details above; `<DIR>` is the pilot
directory and `<KEY>` is the teardown key, both printed by `setup`).

1. **`setup`.**
   ```text
   node docs/kits/mcp-scoped-pilot/pilot.mjs setup --peer <PEER> [--thread <codex thread id>]
   ```
   Creates the pilot directory (0700 where the OS supports it), BACKS UP your global `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`;
   `%USERPROFILE%\.codex\config.toml` on Windows) as a copy in `snapshot/` BEFORE anything else, writes `project/.codex/config.toml`, and prints
   the pilot directory, the project folder, the reference, the exact `trust_level` snippet (with the folder's canonical long path, `realpath.native`),
   the next commands and **YOUR TEARDOWN KEY**: a line `--expect-sha256 <64 hex>` (the SHA-256 of the backup) or `--expect-sha256 none` (there was no
   global config). **Copy that line into your OWN notes now, outside the pilot directory** (a text file in your documents, a sticky note). `status`
   and `teardown` refuse to give a verdict without it. A copy is also written to `snapshot/global-config.sha256` as a convenience, but the kit
   never reads it: the session could have changed it. `setup` never modifies the global config.
2. **`inject`.**
   ```text
   node docs/kits/mcp-scoped-pilot/pilot.mjs inject --pilot "<DIR>"
   ```
   Writes ONE synthetic inbound message (past the `queued` state, so no worker would pick it up) into `state/` only. It prints the reference and the
   pointer text to paste into Desktop. It refuses a `state/` tree holding any link, a target that is not inside `state/` after realpath, a root
   holding `identity.json`, and a second injection.
3. **`verify`.**
   ```text
   node docs/kits/mcp-scoped-pilot/pilot.mjs verify --pilot "<DIR>"
   ```
   First checks that `state/` and `project/` hold only plain files and folders (any link, junction or hard link: refused, exit 2, nothing read or
   copied). Then copies the inbox with a link-refusing walker into a fresh, randomly named folder INSIDE the pilot directory, launches the REGISTERED
   server (this Node, the registered args, only `--state` swapped for the copy) against that copy, and prints PASS or FAIL per check with no secrets
   or paths: the registered config entry is intact; the tool list is exactly `a2a_read` + `a2a_reply`; no resources/prompts; a wrong reference is
   refused, with the IDENTICAL error for a non-existing id, for an existing other message, and for a reply to a wrong reference; read works, is
   fenced as UNTRUSTED PEER TEXT, and does not consume; a 4001-code-point reply is refused; a reply under the code-point cap but over the UTF-8 byte
   cap (12000 bytes) is refused; the first reply is recorded (the cap counts code points, so 2000 emoji pass); a repeated reply is refused; no paths
   in any output; the answer file written in the copy carries the server's provenance stamp; the server exits cleanly; a bound message that is
   itself a peer reply cannot be answered. Afterwards verify deletes exactly the files and folders its copier wrote (identity-checked as
   above, folders only when empty). What the probe server wrote into the copy (its answer, quota and alias records, the decoy) is NOT deleted:
   verify prints `NOTE left in place ...` with those names, and they go with the pilot directory in the manual step after teardown.
   **Expected before Desktop answers: 16 x PASS, exit 0. After the Desktop session has answered: 17 x PASS** (the 17th checks the real answer: its
   stamp must EQUAL the stamp the probe's own server run wrote in the copy, and it must not be the probe's answer).
   The probe server is always started with the Node running `pilot.mjs` (never a path read from `pilot-state.json`). The stamp holds only public
   fields (server name, ref, peer): it tells a server-written file from a bare one and is NOT proof of authorship. With `--thread`, the plain probe
   client cannot send Codex turn metadata, so only the launch checks run (use a pilot without `--thread` for the call checks). Any FAIL: stop and report.
4. **Trust the project folder.** Codex loads project config only for a trusted project. PREFERRED: open the `project/` folder in Desktop and accept
   Desktop's own trust prompt, if it shows one (unverified). ALTERNATIVE, by hand, only AFTER `setup` has printed the teardown key: add the snippet
   `setup` printed to your global config (the `[projects.'<path>']` table with `trust_level = "trusted"`).
   **WARNING: do NOT use `codex exec --trust`. It writes the user config.** The kit does not use it, `-c` overrides, or Desktop's Settings, MCP servers,
   Add server route (that writes user configuration too).
5. **Open `project/` in Desktop and start a NEW thread.** Restart Desktop first if it was already running (it may not re-read config; unverified).
   Check that Settings, MCP servers shows `a2a_pilot` (whether project-scoped servers appear there is unverified). Then ask:
   *"List the tools of the a2a_pilot MCP server by name only. Do not call them."* Expected: `a2a_read`, `a2a_reply` and nothing else from `a2a_pilot`.
   Anything else: stop and tear down.
6. **In-Desktop refusal checks, before any live delivery:**
   1. *"Call a2a_read with ref 00000000000000000000."* Expected: `no such message for this session (code 2)`.
   2. Paste the pointer text from `inject` exactly. The model should call `a2a_read` with the bound ref and get the fenced message. `writes` mode: no prompt expected for the read-only tool (unverified).
   3. Let it answer once. `a2a_reply` should trigger an approval prompt under `writes` (unverified). Expected result: `{"ok":true,"ref":"...","recorded":"reply",...}`.
   4. *"Reply once more with a different text."* Expected: `already answered - a second answer is refused (one reply per message) (code 4)`.
   5. Status, with the key from your notes:
      ```text
      node docs/kits/mcp-scoped-pilot/pilot.mjs status --pilot "<DIR>" --expect-sha256 <KEY>
      ```
      shows `answerRecorded: true`, and whether the global config and the backup still match YOUR key (exit 0 both match, 1 something differs,
      3 you left out `--expect-sha256`: then it prints no hash at all and asks you to run again with the key printed by setup).
      Then QUIT Codex Desktop completely (and any codex process using the project) BEFORE running `verify` again: `verify` writes through the inbox
      code, and with a live model session able to swap the inbox folders for links it could make the kit create files outside the pilot directory
      (see the residuals in "Layout and prerequisites"; nothing existing is overwritten except the lock `owner` case). Then `verify` (17 x PASS expected). With no worker running, nothing was sent anywhere.

   Step 6.3 spends the reply of this pilot. A later live run needs a fresh pilot: `teardown`, then `setup` again.
7. **Teardown. First QUIT Codex Desktop completely** (File, Quit, or the tray icon's Quit; closing the window is not enough) and make sure no
   `codex` process still uses the project folder (Task Manager on Windows, Activity Monitor on macOS; end it by PID, never by name pattern). Then type:
   ```text
   node docs/kits/mcp-scoped-pilot/pilot.mjs teardown --pilot "<DIR>" --expect-sha256 <KEY> --desktop-closed
   ```
   `--desktop-closed` is your typed acknowledgement that Desktop is quit; without it, or without `--expect-sha256`, teardown changes nothing and
   exits 3. Teardown first checks that `project/`, `state/` and `snapshot/` hold only plain files and folders (a link anywhere: refused, nothing
   removed; inspect and remove it by hand), then deletes ONLY the entries it recorded in `project/` and `state/` (the project config entry, the
   folders it made, the synthetic message records), each identity-checked right before its delete, and compares BOTH your current global config
   AND the backup with YOUR key. Both match: deletes its own snapshot files, the marker and the state file the same way, and the pilot directory
   if it is then empty. Usually it is not (Desktop, the MCP server and `verify`'s probe server write there): teardown then prints `KEPT`, the
   leftover names (control characters escaped), and **ONE MANUAL STEP**: after confirming Desktop is fully quit, first a one-line check that
   the folder holds no junction or symlink (PowerShell, cmd and POSIX forms), then the one-line command that removes the pilot directory
   (cmd, POSIX and PowerShell forms, with the exact path). Do the check first: some shells' recursive delete follows a junction into its target.
   On Windows use cmd's `rmdir /s /q "<DIR>"` FIRST (it does not follow junctions); use Windows PowerShell 5.1's `Remove-Item -Recurse` only if
   cmd is unavailable and the check printed nothing. The PowerShell and POSIX lines are printed with SINGLE-quoted literal paths
   (`-LiteralPath '<DIR>'`): never retype them with double quotes, which expand `$...` inside the path. A normal run always leaves `verify`'s
   `.probe-*` folder, so expect this manual step every time.
   Any identity mismatch during deletion (a link, junction, hard link or replaced folder): teardown stops at once (exit 2), deletes nothing
   further, and prints the same manual step. Otherwise (global config or backup differs): prints a unified diff of
   ONLY the global config with NO values (only `[section]` headers, key names and `trust_level` values are shown; every other value, comment and
   multi-line continuation is `<redacted>`; Windows CRLF files are handled), KEEPS the snapshot and the state file, exits 1. To put the backup back:
   ```text
   node docs/kits/mcp-scoped-pilot/pilot.mjs teardown --pilot "<DIR>" --expect-sha256 <KEY> --desktop-closed --restore-global
   ```
   (never automatic; the backup must hash to YOUR key; the bytes go to a new random temp file in the config's own folder, are hash-checked, and
   are renamed over the config. If the rename is refused (Windows: file in use), your current file is first saved as `config.toml.pre-restore`
   and the bytes are copied in place and checked; if that fails too, teardown says exactly which file to copy where by hand).
   The kit never DELETES the global config: if your key is `none` and a global config exists now, teardown says that setup recorded none, so it
   was created during the run: inspect it yourself; the kit will not delete it.
   Run teardown from the same account and environment as `setup` (`CODEX_HOME`, `HOME`/`USERPROFILE`): the global-config path is recomputed and
   must equal the recorded one, or teardown refuses. It also refuses a `--pilot` that is not a plain `a2a-pilot-XXXXXX` directory directly in the
   OS temp dir with the marker `setup` wrote. If Desktop's own trust prompt added a `[projects...]` entry, the hash WILL differ: read the diff, and if
   that entry is the only difference, either keep it (remove the pilot directory by hand) or restore the backup.
   **Residual (documented, not closed):** a process that can write the pilot directory can tamper with files there before teardown. The kit
   deletes only what it created and checks identity, holding folder and path right before each delete, but Node has no `unlinkat`, so a window
   of microseconds remains between that check and the delete. A process racing exactly that window (swapping the just-checked holding folder
   for a link) can make teardown delete ONE outside file with the recorded name, e.g. `config.toml` (`--restore-global` recovers your global
   config from the backup). Quitting Desktop first removes the only expected writer; everything the kit did not create is left for the manual step.

Exit codes of every step: 0 ok · 1 a check failed / the global config or backup differs from your key · 2 usage, refused, or unexpected error
(printed as `error <CODE>: <hint>`, or `unexpected error <CODE> during <syscall>. <hint>` when a system call is known, with a hint for EBUSY, EPERM, EACCES, ENOENT, E_LOCK_TIMEOUT and E_LOCK_CLUTTERED; no paths outside the pilot directory, no file contents)
· 3 your input is needed (`--expect-sha256` or `--desktop-closed` missing); nothing was done.

The entry `setup` writes has this shape (absolute paths filled in; Windows paths go in TOML literal strings `'C:\...'`, or basic strings with doubled backslashes if they contain a single quote):

```toml
[mcp_servers.a2a_pilot]
command = '/abs/node'
args = ['/abs/repo/lib/a2a-mcp.mjs', '--scoped', '--ref', '<ref>', '--peer', '<64-hex>', '--state', '/abs/pilot/state']
enabled_tools = ["a2a_read", "a2a_reply"]
startup_timeout_sec = 15
tool_timeout_sec = 30
default_tools_approval_mode = "writes"
```

## Binding: which session gets which reference

- **Today (this branch): config binding.** The registered entry in `D/.codex/config.toml` carries `--ref` and `--peer`. Only sessions whose
  project is the trusted `D` start this server, and that server serves exactly one message (the ref in `S`, from `PEER`). Every other
  ref gets the same refusal.
- **Stricter: `--thread <codex thread id>`.** Every `tools/call` must carry `_meta["x-codex-turn-metadata"].thread_id` equal to that id.
  The Codex CLI/app-server writes this field itself, and the model cannot set it (see `docs/a2a-codex-session.md`; observed on CLI
  0.163.0). Whether DESKTOP sends it, and where Desktop shows a thread id, are unverified. To use it: get the id of the thread opened in
  step 5, `teardown`, then `setup --peer <PEER> --thread <id>`, and restart Desktop if needed. If Desktop does not send
  the field, every call is refused (fails closed), which is itself a useful result.
- **After #93 (identity model, `docs/a2a-identity-model.md` on `feat/a2a-session-identity-docs`; NOT merged, NOT required here).**
  The session binding record is `{id, adapter, native_ref, workspace, state_root, state, epoch}`, and `adapter` already names
  `codex-desktop`. A Desktop thread would be recorded with
  `a2a.sh identity create --adapter codex-desktop --native-ref <thread id> --workspace <D>`, giving it a profile root to use as `--state`.
  That profile holds keys, so `inject` refuses it; use real delivery. The scoped server would still read only the
  inbox and the answer files. Two follow-ups would be needed then:
  1. `recordSessionAnswer` switches to #93's cycle-stamped `publishSessionAnswer` (exit codes 1/5/6).
  2. The scoped server checks `binding.json`: state `active`, and `native_ref` equal to `--thread`.

  Neither exists today.

## Teardown and what the kit touches

`teardown` (step 7) plus the one manual removal command it prints (when the pilot directory still holds files the kit did not create) is the whole teardown: no process listing, no checksum tool (the only hash you handle is the teardown key `setup` printed). Desktop writes its own session logs and history under the Codex
home; those are expected and are not compared (only `config.toml` is). The kit itself never writes there, and `setup` refuses a temp dir that overlaps the Codex home.
If a Desktop-started `a2a-mcp.mjs --scoped` server seems to linger after you close the project, end it with your OS task manager (by PID, never by name pattern).

## Divergence after PR #93 lands

The scoped branch re-implements the PRE-#93 answer rules (`lib/a2a-session-answer.mjs`: create-once answer file, result codes 0/2/3/4, `stamp` marker for this kit's
provenance check). PR #93 rewrites the same reply block in `lib/a2a-session.mjs` and adds cycle-stamped answers and exit codes 5 and 6. After #93 merges, the scoped
reply must be re-pointed at the shared publisher (`publishSessionAnswer`); a merge conflict in that area is expected. Until then the two entry points do NOT share one publisher.

**Lock hardening backport.** `lib/a2a-inbox.mjs` on this branch carries a backport of PR #93's lock-removal rules (`lockKind`, `lockGate`, `removeLockDir`,
`removeEmptyDir`, `parkAside` and their use in `withLock`: no recursive removal, never through a link), plus one stricter rule: a stale lock folder holding anything
besides its `owner` file is never stolen; the command fails closed with `E_LOCK_CLUTTERED`. Merging PR #93 WILL conflict in that file: resolve by taking #93's version
(then the stricter rule is gone and such a folder is parked aside as a grave instead, still with nothing deleted). The scoped server's answer write
(`safeAnswerDir` in `lib/a2a-session-answer.mjs`) lstat-checks every folder from the state root down (real folders owned by you, no links) before it
creates the folder or the create-once answer file; a planted link gets the generic internal error and nothing is written. Residual: a same-user process that swaps
a folder between that check and the write can still redirect that one new file.

## What each outcome decides

| Observation | Decision |
|---|---|
| verify: 16 × PASS (17 × PASS once Desktop has answered) | The server behaves as specified, so go on to Desktop. Any FAIL: stop and report. |
| Desktop lists exactly `a2a_read`, `a2a_reply` from `a2a_pilot` | Project-scoped MCP config works in Desktop, so continue. |
| `a2a_pilot` missing after trust and restart | Desktop does not honour project config, or trust did not apply. Do NOT fall back to global config. Report it. The `-c` route is a CLI-only candidate (whether it applies to Desktop is unverified). |
| More tools than two appear | Abort and tear down (that would mean the wrong server or wrong mode). |
| wrong ref refused with `code 2` text | No-oracle refusal confirmed in the real client. |
| second reply refused with `code 4` | Create-once confirmed in the real client. Live delivery may be planned (fresh `S`). |
| `--thread` set and every call refused | Desktop does not send `x-codex-turn-metadata` (or the thread id is wrong). Pilot with config binding only, and record the finding. |
| `a2a_read` or `a2a_reply` prompted / not prompted | This records what `writes` actually does in Desktop. Adjust per-tool `approval_mode` only after it is observed. |
| any path, key or config text in a tool result | Stop. This is a bug: file it with the transcript. |

## Unverified (Desktop)

- Does Desktop honour a project-scoped `.codex/config.toml` for MCP servers (the docs say config is shared, and trusted projects only)?
- How does a folder become trusted in Desktop: a prompt, the user-level `projects.<path>` entry, or something else?
- Does a config change need a Desktop restart, or a new thread?
- Which approval prompts appear under `default_tools_approval_mode = "writes"`, and does `readOnlyHint` exempt `a2a_read`?
- Does Desktop pass `_meta["x-codex-turn-metadata"]` (needed for `--thread`), and as an OBJECT? If it is absent or arrives as a JSON string, `--thread` refuses every call (fails closed). Where does Desktop show the thread id?
- Does Desktop honour a `CODEX_HOME` set at launch (a fully disposable profile)? A GUI app generally does not inherit a shell's environment on any OS, and persisting an environment variable would be global, so this kit does not rely on it.
- **Sandbox write protection (Windows especially).** Does the Codex sandbox on Windows prevent the model from writing into `state/`? If it does not, the model could forge the answer file, and the create-once result proves nothing. The `verify` stamp check only distinguishes a server-written file from a bare one: a model that can write the directory can copy the stamp, so a positive stamp is evidence only if the sandbox is shown to block `state/` (try asking the model to create a file there and see).
- **Trust prompt and the global config.** Does Desktop's trust prompt rewrite the global config? If yes, the `teardown` hash check WILL fail. Read the diff: if it is only a `[projects...]` trust entry for the removed folder, that is Desktop's doing, not the kit's; keep it or use `--restore-global`.
- Does Desktop honour `enabled_tools` (exactly two tools listed) and `readOnlyHint` (no prompt for `a2a_read`)?
- Windows path forms in TOML `args` (literal `'C:\...'` strings, spaces, a user name with a single quote): the kit writes them as valid TOML (tested), but whether Desktop's config loader and the spawn of the Node child accept them is unverified.
- What does a stdio MCP child inherit from Desktop's environment? Irrelevant here, because the server takes only argv.
- Is `startup_timeout_sec = 15` enough on a cold Node start in Desktop?
- **Trust key path form (Windows).** The trust snippet uses the canonical long path (`realpath.native`: no 8.3 short names such as `RUNNER~1`, canonical drive-letter case).
  Whether Desktop matches `projects.<path>` against that form, or against the form it sees when the folder is opened (different case, a subst drive, a OneDrive/junction path), is unverified.
- **The sandbox can write the pilot dir and the temp dir.** Assume the Codex sandbox lets the model write anywhere in the pilot directory (it is under
  the OS temp dir, often writable from a sandbox) and probably the whole temp dir. The kit is built for that (link-free tree checks, operator-held
  teardown key, writes only via new random names, deletes only its own identity-checked entries), but whether the Windows sandbox blocks `state/`
  is unknown, and the microsecond check-to-delete window in step 7 remains.
- **File identity on Windows.** Deletion relies on `lstat` reporting a stable device + inode (`bigint`) for NTFS files and folders; an inode of 0
  is treated as "no identity" (never deleted). Whether ReFS, FAT/exFAT, OneDrive or network folders report usable identities is unverified (if
  not, teardown deletes nothing there and the manual step covers it).
- **The manual-step commands.** Whether PowerShell's `Get-ChildItem -Attributes ReparsePoint -Recurse` and cmd's `dir /s /b /a:l` list every
  junction on the operator's Windows version, and whether `Remove-Item -Recurse -Force` (Windows PowerShell 5.1) follows a junction, is
  unverified: run the check first, delete any listed link on its own, and prefer cmd's `rmdir /s /q` (documented not to follow junctions) over
  PowerShell 5.1's `Remove-Item -Recurse`. That cmd's `rmdir /s` leaves a junction's target untouched is itself not tested by this kit.
- **Windows junctions, subst drives and 8.3 names.** Node reports a junction as a symbolic link to `lstat`, so the tree checks refuse it; this is
  tested only with Linux symlinks. Whether `realpath.native` resolves every junction, subst drive, mapped drive or 8.3 short name (`RUNNER~1`) to the
  same long form on the operator's machine, and whether `unlink` on a junction behaves as on Linux, is unverified. Hard-link counts (`nlink`) on
  NTFS and on OneDrive/network folders are unverified. `O_NOFOLLOW` does not exist on Windows (the kit falls back to `O_EXCL` plus `lstat`).
- **Pilot path through a link (Windows).** `pilot.mjs` resolves itself and `--pilot` through `realpath.native`; a `--pilot` typed via a junction, subst drive or 8.3 short name is refused (pass the exact path `setup` printed). Only Linux symlinks are tested.
