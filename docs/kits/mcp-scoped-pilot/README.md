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

- `REPO`: this repository checkout at the pilot commit. Node 20 or later. Nothing else: no bash tools, no PowerShell, no relay, no daemon, no worker, no identity.
- Every step below is `node docs/kits/mcp-scoped-pilot/pilot.mjs <subcommand>` run from `REPO` (quote paths that contain spaces).
- The pilot lives in ONE directory in the OS temp dir, printed by `setup`: `project/` (the disposable Desktop folder, containing only `.codex/config.toml`),
  `state/` (the disposable state root, a SIBLING of `project/`, never inside it, so the session cannot normally create the answer file by hand: see "Unverified"),
  `snapshot/` (the backup of your global Codex config) and `pilot-state.json`.
- `PEER`: the test peer's public key (64-hex or npub). Before any live delivery any key works, e.g. 64 times `c`.

## Steps

```text
node docs/kits/mcp-scoped-pilot/pilot.mjs setup --peer <PEER> [--thread <codex thread id>]
```

1. **`setup`.** Creates the pilot directory (0700 where the OS supports it), BACKS UP your global `~/.codex/config.toml` (or `$CODEX_HOME/config.toml`;
   a copy in `snapshot/` plus its SHA-256, both recorded in `pilot-state.json`) BEFORE anything else, writes `project/.codex/config.toml`, and prints the
   pilot directory, the project folder, the reference, the exact `trust_level` snippet (with the folder's canonical long path, `realpath.native`),
   the backup's SHA-256 and the next commands. **Write the SHA-256 down**: `teardown --restore-global` asks you to type it. It never modifies the global config.
2. **`inject --pilot <DIR>`.** Writes ONE synthetic inbound message (past the `queued` state, so no worker would pick it up) into `state/` only.
   It prints the reference and the pointer text to paste into Desktop. It refuses a target that is not inside `state/` after realpath, any symlinked
   component of the inbox path, a root holding `identity.json`, and a second injection.
3. **`verify --pilot <DIR>`.** Launches the REGISTERED server (the `command` and `args` recorded at setup) against a throw-away COPY of `state/` and prints
   PASS or FAIL per check, with no secrets or paths: the registered config entry is intact; the tool list is exactly `a2a_read` + `a2a_reply`; no
   resources/prompts; a wrong reference is refused, with the IDENTICAL error for a non-existing id and for an existing other message, and for a reply
   to a wrong reference; read works, is fenced as UNTRUSTED PEER TEXT, and does not consume; an oversize reply is refused; the first reply is recorded
   a 4001-code-point reply is refused; a reply under the code-point cap but over the UTF-8 byte cap (12000 bytes) is refused; the first reply is recorded
   (the cap counts code points, so 2000 emoji pass); a repeated reply is refused; no paths in any output; the answer file carries the server's
   provenance stamp; the server exits cleanly; a bound message that is itself a peer reply cannot be answered. Expected: 16 x PASS, exit 0.
   The probe server is always started with the Node running `pilot.mjs` (never a path read from `pilot-state.json`); run `verify` with the same Node as `setup`.
   The stamp holds only public fields (server name, ref, peer): it tells a server-written file from a bare one and is NOT proof of authorship. (With `--thread`, the plain probe client cannot send Codex turn metadata,
   so only the launch checks run: use a pilot without `--thread` for the call checks.) Any FAIL: stop and report.
   Run `verify` again after the Desktop session has answered: it then also checks that the real answer file carries the stamp.
4. **Trust the project folder.** Codex loads project config only for a trusted project. PREFERRED: open the `project/` folder in Desktop and accept
   Desktop's own trust prompt, if it shows one (unverified). ALTERNATIVE, by hand, only AFTER `setup` has printed the backup line: add the snippet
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
   5. `node docs/kits/mcp-scoped-pilot/pilot.mjs status --pilot <DIR>` shows `answerRecorded: true`; `verify` (again) checks the stamp. With no worker running, nothing was sent anywhere.

   Step 6.3 spends the reply of this pilot. A later live run needs a fresh pilot: `teardown`, then `setup` again.
7. **`teardown --pilot <DIR> [--restore-global --expect-sha256 <HEX>]`.** Close the Desktop thread/project first. Removes the project config entry, the disposable project
   and state root, then compares your global config with the backup. Same hash: deletes the snapshot, the marker and the state file one by one and says so
   (anything in the pilot directory that `setup` did not create keeps the directory, and is named). Different hash:
   prints a unified diff of ONLY that file with NO values (only `[section]` headers, key names and `trust_level` values are shown; every other value,
   comment and multi-line continuation is `<redacted>`), KEEPS the snapshot and the state file, exits 1. To put the backup back, run teardown again with
   `--restore-global --expect-sha256 <the SHA-256 setup printed>` (never automatic; the typed hash must equal both the recorded hash and the backup file's hash,
   and the restored hash is checked afterwards). The kit never DELETES the global config: if it did not exist at setup, teardown prints its path and you remove it by hand.
   `pilot-state.json` is treated as untrusted (the session may be able to write next to `project/`): it is schema-checked, and the global-config path and
   backup path are recomputed (`$CODEX_HOME`/home, and `snapshot/global-config.toml`) and must equal what was recorded, or teardown refuses. Teardown also refuses
   a `--pilot` that is not a plain `a2a-pilot-XXXXXX` directory directly in the OS temp dir with the marker `setup` wrote. Run it from the same account and environment as `setup`.
   If Desktop's own trust prompt added a `[projects...]` entry, the hash WILL differ: read the diff, and if that entry is the only difference, either
   keep it (remove the snapshot by hand) or restore the backup.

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

`teardown` (step 7) is the whole teardown: no `rm`, no process listing, no checksum tool. Desktop writes its own session logs and history under the Codex
home; those are expected and are not compared (only `config.toml` is). The kit itself never writes there, and `setup` refuses a temp dir that overlaps the Codex home.
If a Desktop-started `a2a-mcp.mjs --scoped` server seems to linger after you close the project, end it with your OS task manager (by PID, never by name pattern).

## Divergence after PR #93 lands

The scoped branch re-implements the PRE-#93 answer rules (`lib/a2a-session-answer.mjs`: create-once answer file, result codes 0/2/3/4, `stamp` marker for this kit's
provenance check). PR #93 rewrites the same reply block in `lib/a2a-session.mjs` and adds cycle-stamped answers and exit codes 5 and 6. After #93 merges, the scoped
reply must be re-pointed at the shared publisher (`publishSessionAnswer`); a merge conflict in that area is expected. Until then the two entry points do NOT share one publisher.

## What each outcome decides

| Observation | Decision |
|---|---|
| verify: 16 × PASS | The server behaves as specified, so go on to Desktop. Any FAIL: stop and report. |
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
- **Pilot path through a link (Windows).** `pilot.mjs` resolves itself and `--pilot` through `realpath.native`; a `--pilot` typed via a junction, subst drive or 8.3 short name is refused (pass the exact path `setup` printed). Only Linux symlinks are tested.
