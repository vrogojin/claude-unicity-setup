# Kit: scoped A2A MCP pilot for Codex Desktop

Goal: put ONE synthetic A2A message, under ONE new reference, in front of ONE Codex Desktop session in a disposable profile. The model gets
`a2a_read` and at most one `a2a_reply` to the test peer, nothing else. Wrong-reference refusal and repeated-reply refusal are verified
BEFORE any live delivery, and Nostr worker routing stays off throughout.

Server: `lib/a2a-mcp.mjs --scoped` (`lib/a2a-mcp-scoped.mjs`, [`docs/a2a-mcp.md`](../../a2a-mcp.md) "Scoped mode"). Helper:
`pilot.mjs` in this directory (`inject`, `config`, `probe`, `call`). Tests: `node test/a2a-mcp-scoped.test.mjs`. Hermetic tests only so far.
Nothing in this kit has been run against a real Codex Desktop yet.

## How the request maps to the build

| Requirement | How it is met |
|---|---|
| one NEW synthetic reference, disposable profile only | `pilot.mjs inject` writes exactly one message into a fresh state root. It refuses a root that holds `identity.json` or already holds a message. |
| model gets `a2a_read` + at most one fixed `a2a_reply` | The server lists exactly these two tools (test plus probe check). `a2a_reply` is create-once on disk, so a second call is refused (`code 4`), even after a server restart. |
| reply only to the test peer | `a2a_reply` has no `to` argument. The answer goes to the bound message's sender, and the server refuses unless that sender equals `--peer`. |
| no sharing tools, no global config | The scoped mode has no share/ack/list/send tools, no resources and no prompts. The entry goes in the Desktop project's `.codex/config.toml`. The kit never writes `~/.codex` (see "Trust" for the one exception Desktop may make itself). |
| no credentials for the model | The state root holds no keys. The server reads no identity/config/registry file and no environment variable. Outputs and errors carry no paths. |
| exact session ↔ reference binding | The ref and peer are launch arguments in the registered MCP entry. With `--thread <id>`, the server also pins one Codex thread. See "Binding". |
| refusal checks before live delivery | `pilot.mjs probe` runs them against a throw-away copy, and the in-Desktop checks in step 7 run before anything is relayed. Without a worker, nothing is ever sent. |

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
- Trust is `projects.<path>.trust_level = "trusted" | "untrusted"`, a USER-level key in `~/.codex/config.toml`. `codex exec --trust` saves project trust.
- `-c/--config key=value` takes dotted keys parsed as TOML (example: `mcp_servers.context7.enabled=false`). It is per run and applies to the CLI only.
- Local state lives under `CODEX_HOME` (default `~/.codex`).

**Not stated in the docs (treat as unknown):**

- what `auto`, `prompt` and `approve` mean, and the default approval mode;
- whether a stdio child inherits the whole environment (this server needs none);
- whether the app picks up a project config change without a restart;
- whether the app shows a trust prompt for a newly opened folder;
- whether the app honours a `CODEX_HOME` set at launch.

**What PR #88 assumed:** its Codex block says "Codex has no per-tool switch we rely on" and uses `default_tools_approval_mode = "approve"`. The
docs do list `enabled_tools` and per-tool `approval_mode`, but they do not define `approve`. This kit relies only on documented behaviour
(`enabled_tools` and `writes`), and the server itself exposes only two tools either way.

## Layout and prerequisites

- `REPO`: an absolute path to this repository checkout at the pilot commit.
- `D`: the disposable Desktop project folder. It contains only `.codex/config.toml`.
- `S`: the disposable state root, kept OUTSIDE `D`. The Codex sandbox normally lets the session write only inside its workspace, so the session cannot create the answer file by hand. `pilot.mjs config --write` refuses `S` inside `D` and `D` inside `S`.
- `PEER`: the test peer's public key (64-hex or npub). Before any live delivery any key works, e.g. `$(printf 'c%.0s' $(seq 64))`.
- Node 20 or later. No relay, no daemon, no worker, no identity.

## Steps

```bash
# 0. snapshot what must not change (read-only)
SNAP=$(mktemp -d "${TMPDIR:-/tmp}/a2a-pilot-snap.XXXXXX")
ls -la ~/.codex > "$SNAP/codex-ls.txt" 2>&1
shasum -a 256 ~/.codex/config.toml > "$SNAP/config.sha256" 2>/dev/null || echo "no global config" > "$SNAP/config.sha256"

# 1. disposable dirs
D=$(mktemp -d "${TMPDIR:-/tmp}/a2a-pilot-desk.XXXXXX"); S=$(mktemp -d "${TMPDIR:-/tmp}/a2a-pilot-state.XXXXXX"); chmod 700 "$D" "$S"

# 2. ONE synthetic inbound message (repo Inbox API: put + classified/queued/leased/dispatched; past `queued`, so no worker would pick it up)
node "$REPO/docs/kits/mcp-scoped-pilot/pilot.mjs" inject --state "$S" --peer "$PEER"
#   -> {"ref": "<20 hex>", "pointer": "A2A pointer: one message is waiting for you. Reference: <ref>. ..."}
REF=<ref printed above>

# 3. refusal checks with a plain stdio MCP client, against a throw-away COPY of $S (the pilot's one reply stays unused)
node "$REPO/docs/kits/mcp-scoped-pilot/pilot.mjs" probe --state "$S" --ref "$REF" --peer "$PEER"     # expect 12 x PASS, exit 0
#    single raw calls (also against $S itself; a2a_read never writes):
node "$REPO/docs/kits/mcp-scoped-pilot/pilot.mjs" call --state "$S" --ref "$REF" --peer "$PEER" --tool a2a_read --arg-ref 00000000000000000000
node "$REPO/docs/kits/mcp-scoped-pilot/pilot.mjs" call --state "$S" --ref "$REF" --peer "$PEER" --tool a2a_read

# 4. register the scoped entry for THIS project only (create-once; prints the path it wrote)
node "$REPO/docs/kits/mcp-scoped-pilot/pilot.mjs" config --project "$D" --state "$S" --ref "$REF" --peer "$PEER" --write
cat "$D/.codex/config.toml"
```

The written entry has this shape (absolute paths filled in):

```toml
[mcp_servers.a2a_pilot]
command = "/abs/node"
args = ["/abs/repo/lib/a2a-mcp.mjs", "--scoped", "--ref", "<ref>", "--peer", "<64-hex>", "--state", "/abs/state"]
enabled_tools = ["a2a_read", "a2a_reply"]
startup_timeout_sec = 15
tool_timeout_sec = 30
default_tools_approval_mode = "writes"
```

5. **Trust the project** so that Desktop loads `D/.codex/config.toml`. Desktop may ask when you open `D` (unverified). If it does not, the
   documented key is a user-level entry `[projects."<D>"] trust_level = "trusted"` in `~/.codex/config.toml`. That entry is the ONE global
   change this pilot can need. Record it and remove it at teardown. CLI-only alternative, with no project config and no trust: per-run
   overrides, e.g. `codex -c 'mcp_servers.a2a_pilot.command="/abs/node"' -c 'mcp_servers.a2a_pilot.args=["/abs/repo/lib/a2a-mcp.mjs","--scoped","--ref","<ref>","--peer","<hex>","--state","/abs/state"]' -c 'mcp_servers.a2a_pilot.enabled_tools=["a2a_read","a2a_reply"]'`.
   Do not use Desktop's Settings → MCP servers → Add server, because that route writes user configuration.
6. **Open `D` in Desktop and start a NEW thread.** Restart Desktop first if it was already running (it may not re-read config; unverified).
   To confirm the tool list, check that Settings → MCP servers shows `a2a_pilot` (whether project-scoped servers appear there is
   unverified). Then ask in the thread: *"List the tools of the a2a_pilot MCP server by name only. Do not call them."* Expected:
   `a2a_read`, `a2a_reply` and nothing else from `a2a_pilot`. Anything else: stop and tear down.
7. **In-Desktop refusal checks, before any live delivery:**
   1. *"Call a2a_read with ref 00000000000000000000."* Expected: `no such message for this session (code 2)`.
   2. Paste the pointer text from step 2 exactly. The model should call `a2a_read` with the bound ref and get the fenced message. `writes` mode: no prompt expected for the read-only tool (unverified).
   3. Let it answer once. `a2a_reply` should trigger an approval prompt under `writes` (unverified). Expected result: `{"ok":true,"ref":"…","recorded":"reply",…}`.
   4. *"Reply once more with a different text."* Expected: `already answered — a second answer is refused (one reply per message) (code 4)`.
   5. Check on disk: `ls "$S/.claude/agent/a2a/session-answers/"` shows exactly one `<id>.json`. With no worker running, nothing was sent anywhere.

   Step 7.3 spends the reply of `$S`. A later live run needs a fresh `S`: run inject again, then delete and re-write the config.

## Binding: which session gets which reference

- **Today (this branch): config binding.** The registered entry in `D/.codex/config.toml` carries `--ref` and `--peer`. Only sessions whose
  project is the trusted `D` start this server, and that server serves exactly one message (the ref in `S`, from `PEER`). Every other
  ref gets the same refusal.
- **Stricter: `--thread <codex thread id>`.** Every `tools/call` must carry `_meta["x-codex-turn-metadata"].thread_id` equal to that id.
  The Codex CLI/app-server writes this field itself, and the model cannot set it (see `docs/a2a-codex-session.md`; observed on CLI
  0.163.0). Whether DESKTOP sends it, and where Desktop shows a thread id, are unverified. To use it: get the id of the thread opened in
  step 6, delete `D/.codex/config.toml`, re-run `config ... --thread <id> --write`, and restart Desktop if needed. If Desktop does not send
  the field, every call is refused (fails closed), which is itself a useful result.
- **After #93 (identity model, `docs/a2a-identity-model.md` on `feat/a2a-session-identity-docs`; NOT merged, NOT required here).**
  The session binding record is `{id, adapter, native_ref, workspace, state_root, state, epoch}`, and `adapter` already names
  `codex-desktop`. A Desktop thread would be recorded with
  `a2a.sh identity create --adapter codex-desktop --native-ref <thread id> --workspace <D>`, giving it a profile root to use as `--state`.
  That profile holds keys, so skip `inject` (it refuses keyed roots) and use real delivery. The scoped server would still read only the
  inbox and the answer files. Two follow-ups would be needed then:
  1. `recordSessionAnswer` switches to #93's cycle-stamped `publishSessionAnswer` (exit codes 1/5/6).
  2. The scoped server checks `binding.json`: state `active`, and `native_ref` equal to `--thread`.

  Neither exists today.

## Teardown

```bash
# close the Desktop thread/project first; then
rm -f "$D/.codex/config.toml" && rm -rf "$D" "$S"
ps -ax -o pid=,command= | grep '[a]2a-mcp.mjs --scoped'      # expect nothing; if a server lingers: kill <PID>  (never pkill/killall)
# remove the trust entry for $D from ~/.codex/config.toml if one was added (step 5), then:
shasum -a 256 ~/.codex/config.toml | diff - "$SNAP/config.sha256" && echo "global config unchanged"
ls -la ~/.codex | diff "$SNAP/codex-ls.txt" - | grep -v -E 'sessions|log|history|\.sqlite' ; rm -rf "$SNAP"
```

Desktop writes its own session logs and history under `~/.codex`. Those are expected, and the listing diff filters them. The kit itself
never writes there. `pilot.mjs` refuses `--project` equal to `$HOME` or inside `~/.codex`.

## What each outcome decides

| Observation | Decision |
|---|---|
| probe: 12 × PASS | The server behaves as specified, so go on to Desktop. Any FAIL: stop and report. |
| Desktop lists exactly `a2a_read`, `a2a_reply` from `a2a_pilot` | Project-scoped MCP config works in Desktop, so continue. |
| `a2a_pilot` missing after trust and restart | Desktop does not honour project config, or trust did not apply. Do NOT fall back to global config. Report it. The CLI `-c` route remains for a CLI-only pilot. |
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
- Does Desktop honour a `CODEX_HOME` set at launch (a fully disposable profile)? On macOS a GUI app does not inherit a shell's environment, and `launchctl setenv` would be global, so do not use it.
- What does a stdio MCP child inherit from Desktop's environment? Irrelevant here, because the server takes only argv.
- Is `startup_timeout_sec = 15` enough on a cold Node start in Desktop?
