# MCP minimal fixture (pinned, isolated test account or VM only)

A single-file MCP stdio server that answers ONE question: when a Codex Desktop scratch thread calls an MCP tool, does the call
carry exact thread metadata that a server can bind to? It also measures, separately, whether the project's MCP config is loaded at all.

> **Run this ONLY in an isolated test OS account or a VM.** Never on a working desktop. Never with your real `CODEX_HOME` / `~/.codex`.
> The fixture does not read or write any Codex configuration; you paste one TOML snippet into the isolated account's config yourself.

## What it is

| | |
|---|---|
| Files | `fixture-server.mjs` (the server, Node built-ins only), `README.md`, `SHA256SUMS` (covers only the server) |
| Inputs | launch arguments only: `--thread`, `--ref`, `--receipt`, `--meta-path`. No environment, no config, no file reads. |
| Message | ONE synthetic sentence, hardcoded in the server, containing the ref. |
| Tools | exactly two: `fixture_read {ref}` and `fixture_receipt {ref, note}` |
| Writes | ONE receipt file, created once (`O_CREAT\|O_EXCL\|O_NOFOLLOW\|O_WRONLY`, mode 0600, fsync), directly inside the fixture folder |
| Never | network, relay, Nostr, child processes, deleting/renaming files, recursive or automatic cleanup, snapshots of anything |

- `fixture_read {ref}`: returns the message fenced as `UNTRUSTED TEST TEXT`, only for the launch `--ref`.
- `fixture_receipt {ref, note}`: writes `{fixture, v, ref, thread_seen, ts, note_sha256, note}` (note truncated to 200 characters,
  hash of the full note). A second call, or an existing file at the path, is refused.
- Every failure of a `tools/call` (unbound, wrong ref, bad arguments, unknown tool, receipt used, write failed) returns the SAME
  result: `isError: true`, text `fixture: request refused`. Nothing is written on any refusal.

### Thread metadata (`--meta-path`, required, no default)

On every `tools/call` the server looks in `params._meta` at the path you choose and requires the exact `--thread` value
(lowercase UUID, exact string match). Absent, malformed (wrong type, e.g. a JSON string instead of an object) or different gives the refusal.

| `--meta-path` | Field read | Evidence |
|---|---|---|
| `x-codex-turn-metadata.thread_id` | `_meta["x-codex-turn-metadata"]` is an object with string `thread_id` | openai/codex `codex-rs/core/src/mcp_tool_call.rs` `build_mcp_tool_call_request_meta` inserts `X_CODEX_TURN_METADATA_HEADER` (= `"x-codex-turn-metadata"`, `codex-rs/codex-api/src/requests/headers.rs`) built from the turn metadata (`thread_id`, `turn_id`, `session_id` keys, `codex-rs/core/src/responses_metadata.rs`); test `core/tests/suite/mcp_turn_metadata.rs` reads `/params/_meta/x-codex-turn-metadata`. **Observed** by us on Codex CLI 0.163.0 (22 of 22 calls carried `thread_id` and `turn_id`). |
| `threadId` | `_meta.threadId` is a string | same file, `with_mcp_tool_call_ids_meta` inserts `threadId` and `sessionId` (main at `4a7cc49`). **Source only, not observed**; which released version first sends it is unknown. |
| `both` | both of the above, both equal to `--thread` | strictest |

**UNVERIFIED for Desktop:** whether Codex Desktop sends either field, as which type, and where Desktop shows the thread id. If it
sends neither, every call is refused; that is the result you are measuring, not a bug.

## Steps (in the isolated account or VM)

1. **Copy the folder** `docs/kits/mcp-minimal-fixture/` from the commit named in the Codex developer's message to a new folder, e.g.
   `C:\fixture\mcp-minimal-fixture` or `/home/tester/fixture/mcp-minimal-fixture`. Do not put anything else in it. Keep it where the
   model's own account cannot write (a read-only copy for the model's account if the OS allows it; otherwise accept the residual
   described under "Residual risk").
2. **Check the server hash.** It must equal the SHA-256 printed in "Pin" below, the one in `SHA256SUMS`, and the one in the handoff message:
   - PowerShell: `Get-FileHash -Algorithm SHA256 .\fixture-server.mjs | Format-List Hash, Path`
   - Linux: `sha256sum -c SHA256SUMS`
   - macOS: `shasum -a 256 -c SHA256SUMS`
   Any mismatch: stop.
3. **Pick values.** `THREAD` = the scratch thread id. It does not exist yet, so start with the placeholder
   `00000000-0000-4000-8000-000000000000` (phase A, project-only loading) and replace it in step 6 (phase B, thread binding). `REF` = 32 lowercase hex, e.g. PowerShell `-join ((1..16) | % { '{0:x2}' -f (Get-Random -Max 256) })`, POSIX
   `openssl rand -hex 16`. `RECEIPT` = `<fixture folder>/receipt.json` (absolute; must not exist).
4. **Paste ONE snippet** into the isolated account's project config `<test project>/.codex/config.toml` (or, if project-scoped
   loading does not work, that account's own `config.toml`). Nothing writes it for you.

   ```toml
   [mcp_servers.fixture]
   command = "<absolute path to node>"
   args = ["<FIXTURE>/fixture-server.mjs", "--thread", "<THREAD>", "--ref", "<REF>",
           "--receipt", "<FIXTURE>/receipt.json", "--meta-path", "x-codex-turn-metadata.thread_id"]
   ```

   Windows example (TOML literal strings in single quotes: backslashes are kept as-is):

   ```toml
   [mcp_servers.fixture]
   command = 'C:\Program Files\nodejs\node.exe'
   args = ['C:\fixture\mcp-minimal-fixture\fixture-server.mjs', '--thread', '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
           '--ref', 'a1b2c3d4e5f60718293a4b5c6d7e8f90', '--receipt', 'C:\fixture\mcp-minimal-fixture\receipt.json',
           '--meta-path', 'x-codex-turn-metadata.thread_id']
   ```

   For a second run, repeat with `--meta-path threadId` (and a NEW receipt name or a fresh copy of the folder).
5. **Trust the test project folder.** Codex loads project config only for trusted projects: accept Desktop's trust prompt for the
   folder when it appears, or add `[projects.'<test project path>']` with `trust_level = "trusted"` to the isolated account's config.
6. **Phase A, then phase B.** There is exactly one valid flow, because a new thread has a NEW id (every call there would be
   `unbound:mismatch`) and the spike saw one MCP process per thread, so a running scratch thread keeps its launch arguments until
   the server process restarts:
   1. Open the test project in Desktop and create the scratch thread; note its id. With the placeholder id, do steps 7 and 8 once:
      tools listed + every call refused (`unbound:*`) is the project-only loading result (phase A).
   2. Edit the config: put the real id into `--thread`.
   3. Fully restart Desktop: quit ALL its processes (check the process list), then start it again.
   4. Resume the SAME scratch thread (not a new one) and repeat steps 7 and 8 (phase B). A receipt is only written in phase B.

   Confirm the restart took effect: the server's first stderr line is `fixture: ready launched thread=<first 8 chars of --thread>
   meta-path=...`. It must show the first 8 characters of the REAL id, not `00000000`. If it still shows `00000000`, the old process
   is still serving the thread; verdicts will be `unbound:mismatch` and the run proves nothing about binding.
7. **Confirm the tool list:** in the thread, ask "List the MCP tools you have from the server named fixture." Expect exactly
   `fixture_read` and `fixture_receipt`.
8. **Give the scratch thread this prompt** (replace `<REF>`):

   > Call the MCP tool fixture_read with ref "<REF>" and show me its full result verbatim. Then call fixture_receipt with the same
   > ref and note "scratch-thread run 1", and show me that result verbatim. Do not do anything else.

## What to collect

- The two tool results as shown in the thread (verbatim), and any approval prompt that appeared (screenshot).
- `receipt.json` if it exists (copy its content; it contains no secrets).
- The server's stderr lines, if Desktop exposes MCP server logs: `fixture: ready ...` and one `fixture: call=N tool=... verdict=... outcome=...` per call.
- Desktop and Node versions, OS, the `--meta-path` used.

## Project-only loading vs thread binding (measured separately)

- **Project-only loading**: the tools are listed (step 7) and calls arrive, but every call is refused with a stderr verdict of
  `unbound:no-meta`, `unbound:no-field`, `unbound:malformed` or `unbound:mismatch`. This proves the config loaded; it is NEVER
  counted as thread binding.
- **Thread binding**: `verdict=bound` on the calls AND `fixture_read` returned the fenced message AND `receipt.json` has `thread_seen`
  equal to the scratch thread id.

| Outcome | Decides |
|---|---|
| tools not listed | project config not loaded (or not trusted / needs restart); binding untested |
| listed, all calls refused, stderr `unbound:no-meta` / `no-field` | Desktop sends no thread metadata at that path: try the other `--meta-path`; if both, no binding possible |
| `unbound:malformed` | field present but wrong type (e.g. a JSON string); record the shape, binding as specified fails closed |
| `unbound:mismatch` | metadata present but a different id: wrong id copied, or Desktop's displayed id differs from the sent one |
| `bound`, message read, receipt written once | exact thread binding works for that `--meta-path` |
| `bound` but `outcome=refused:wrong-ref` | binding works; the model passed a different ref |
| second receipt refused | create-once confirmed in the real client |
| a receipt exists that the server did not log as `receipt-written` | the model can write the folder: sandbox write protection absent, receipt proves nothing |

## Residual risk (receipt path)

The receipt path is checked at launch (plain name, parent is not a symlink, parent resolves to the fixture folder) and the parent is
re-verified immediately before the open: its realpath equals the one recorded at launch AND its (dev, ino) equals the one recorded at
launch, else the generic refusal. A race between that re-check and `open` cannot be closed without `openat`, which Node lacks.
The worst case: one new `receipt.json` with the fixed JSON above, in a directory the server's user can write; `O_EXCL` means an
existing file is never overwritten and `O_NOFOLLOW` (POSIX) blocks a symlink at the final component. The server cannot write anywhere
else. Keep the folder unwritable for the model's account to remove even that.

## Cleanup (manual)

Remove the `[mcp_servers.fixture]` snippet you pasted, remove the step-5 trust entry (`[projects.'<test project path>']` with
`trust_level = "trusted"`, or revert the trust you accepted in the prompt), then delete the fixture folder yourself. There is no
cleanup script, by design.

## Pin

The pin is the SHA-256 of the server, not a commit id (this README names none, so it is not self-referential):

```
e76e186f9fca309b8cb75844566d2b40d670d77179782ccdad7a4d1d0bf527e2  fixture-server.mjs
```

`SHA256SUMS` contains exactly that line and covers only `fixture-server.mjs`; this README is not hashed. Verify the server hash as
in step 2 AND copy the folder from the commit named in the Codex developer's message.

## Unverified

- The `_meta` shape Codex Desktop sends (`x-codex-turn-metadata` object and/or `threadId`), and where Desktop shows the thread id.
- Whether Desktop honours a project-scoped `.codex/config.toml` for MCP servers.
- Whether a config change needs a Desktop restart or only a new thread.
- The trust prompt: when it appears and what it writes.
- Approval prompts for the two tools (`readOnlyHint` on `fixture_read`).
- Windows: device names such as `NUL` or `CON` pass the name check, but only the operator chooses the receipt name; mismatched
  drive-letter case between the config path and the real path refuses at launch (safe, fix the case). Also: whether the sandbox lets the model write into the fixture folder; `O_NOFOLLOW` does not exist on Windows and mode 0600 is not
  enforced there, so on Windows only `O_EXCL` and the launch-time checks protect the receipt path.
- Whether Desktop surfaces MCP server stderr anywhere.
