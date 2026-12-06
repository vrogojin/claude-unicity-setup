# A2A MCP server (`lib/a2a-mcp.mjs`)

One small, dependency-free stdio MCP server that gives any MCP-capable harness the A2A verbs: read and answer a pointed-at message, and share files.
It never starts a turn (waking is the adapters' job: bridge, Codex queue, headless worker); it is the tool surface a woken session uses.

| Tool | Does |
|---|---|
| `a2a_read {id, nonce}` | returns the stored message (UNTRUSTED peer text) |
| `a2a_reply {id, nonce, text}` | records ONE answer (create-once); the worker turns it into the relay-confirmed reply |
| `a2a_ack {id, nonce}` | closes a peer REPLY (terminal, sends nothing) |
| `a2a_share_upload {file, backend, policy, ...}` | wraps `a2a-share.mjs upload` |
| `a2a_share_extract {text}` | wraps `a2a-share.mjs extract` (never fetches) |
| `a2a_share_fetch {text, index}` | wraps `a2a-share.mjs fetch` into `.claude/agent/quarantine` |

Files: `a2a-mcp.mjs` (protocol, dispatch, `bind`/`config` subcommands), `a2a-mcp-auth.mjs` (strategies), `a2a-mcp-share.mjs` (share tools), `a2a-mcp-config.mjs` (config blocks). Tests: `node test/a2a-mcp.test.mjs`.

## Caller authentication (pluggable)

The model controls tool arguments and can often read environment variables and files, so none of those is identity. A strategy is `{name, identify(ctx), authorizeMessage(ctx)}`; every refusal is the same "no such message" (no oracle); a server with no working strategy refuses everything.

| Strategy | Vouched for by | Harnesses |
|---|---|---|
| `codex` (`--auth codex`, default without a bind file) | Codex writes `_meta["x-codex-turn-metadata"] = {thread_id, turn_id}` into every `tools/call`; accepted for the registered thread only, with the per-message nonce; an answer only from the turn that read the message | Codex interactive (`a2a-bridge.sh register --harness codex`) |
| `launch` (`--auth launch`, default with `--bind-file` / `A2A_MCP_BIND_FILE`) | the process was started FOR one registered session: a launcher runs `a2a-mcp.mjs bind` (needs a matching registry entry: project, harness, `sessionId`), the MCP process consumes the one-time nonce file at startup (atomic rename, read, delete; wrong mode/location/owner, replay, expiry, wrong project or harness all refuse) and keeps the identity in memory. At every call the registry entry must still match the binding (re-register, unregister or `revokeBinding` / `a2a-mcp.mjs revoke --project P --id ID` cut the tools off; revocation and consumption share one lock). The bindings directory must be the user's own and not group/world-writable, the bind file is re-checked through the opened descriptor (`O_NOFOLLOW`, regular, 0600, owner) after the claim, its name must match the id inside, and a missing or garbled expiry counts as expired. Messages are granted per session (`grantMessage`: create-once record with a nonce hash); the first reader owns the answer | harnesses that spawn one MCP process per session: ACP clients (`session/new mcpServers` with env), OpenCode, Goose, Gemini CLI, Cline, OpenClaw, Hermes, generic |

`_meta` is ignored in launch mode and the binding in codex mode. Not covered: a same-UID process that can read the bind file between issue and consume (the window is the harness start-up; the nonce is single-use and the file is gone after), or that signals/ptraces the MCP process. Harness-provided session ids (OpenClaw `requesterSenderId`, Hermes `session_id`) would be a third strategy; the interface is there, none is implemented.

Static harness config cannot hold a one-time nonce, so the config blocks reference the environment variable `A2A_MCP_BIND_FILE`, which the launcher/adapter sets when it starts the harness session. Where a harness does not forward env to MCP children, use ACP `session/new`, which carries per-session env.

## Share tools and their guards

They run the real CLI (`process.execPath lib/a2a-share.mjs ...`, argv array, no shell), so the SSRF guard, caps, hash verification, encryption and quarantine rules are the sharing layer's, not copies. On top:

* a share tool needs an identified caller (same strategy) but no message;
* upload reads only regular files inside the project (or `share.mcp.upload_dirs`), after `realpath` (no traversal or symlink escape), never `.git`, `.claude`, `.ssh`, `.aws`, dotenv, key/cert names;
* backend/policy are enums; text arguments are type- and length-checked; no put/get URL, token, env-var name, allow-host, output directory or `--yes` argument exists (operator settings only, from `config.json` `share` and the environment); unknown arguments are ignored;
* fetch happens only inside an explicit `a2a_share_fetch` call, into `<project>/.claude/agent/quarantine` (0700; files 0600, verified); a bare link needs `share.mcp.allow_unverified_fetch: true`;
* `policy: "public"` (irrevocable: IPFS is permanent) is refused unless the operator sets `share.mcp.allow_public_upload: true` — these tools may run without a per-call approval (Codex `default_tools_approval_mode = "approve"`), so a prompt-injected model must not be able to publish project files on its own. `credentialed` + `share_with` still shares to the given address: operators who do not want that should leave gdrive unconfigured or approve uploads per call;
* the credential denylist is compared case-insensitively (macOS file systems are case-insensitive) and also covers `.envrc`, `.pgpass`, `.vault-token`, shell histories, `credentials.toml`, Terraform state/vars, GPG/JKS/OVPN files, `wallet.dat`, `kubeconfig`, and the `.azure`, `.ipfs`, `.password-store`, `.m2`, `.gradle`, `.cargo`, `.local` … directories. Hard links are not detected (creating one needs a shell, which already bypasses any tool guard);
* `share.mcp.enabled: false` disables the three tools; at most two run at once, 10 minute timeout, output capped (an over-cap result is dropped, not truncated); a sharing child is killed when the client closes stdin or the server gets SIGTERM/SIGINT/SIGHUP;
* the upload result necessarily contains the receiver's key/credential (the model must paste it into the message). Everything else is redacted: extract output, error text, server stderr. Tool results are untrusted data like any peer text.

## Protocol behaviour

Newline-delimited JSON-RPC 2.0. `initialize` answers the requested revision when it is one of `2025-06-18`, `2025-03-26`, `2024-11-05`, else the latest. Notifications (no `id`) are never answered and request methods sent as notifications are not executed; responses from the client are ignored; a batch array or non-object is `-32600`, unparsable JSON `-32700`, a line over 1 MiB is discarded while streaming (never buffered whole) and answered `-32600`, all with `id: null`; unknown methods `-32601`; unknown tools / non-object params `-32602`; tool failures are `isError` results. stdout carries protocol only and the server exits cleanly on EPIPE.

## Scoped mode (single reference; Codex Desktop pilot)

`node lib/a2a-mcp.mjs --scoped --ref <20..64 hex> --peer <64-hex | npub> --state </abs/disposable/root> [--thread <codex thread id>]` (`lib/a2a-mcp-scoped.mjs`). One process serves ONE message reference for ONE peer; both are fixed by the harness configuration that launches it, so the binding is the registered MCP entry itself (no strategy, no bind file, no registry).

| Tool | Does |
|---|---|
| `a2a_read {ref}` | the bound message only, peer text fenced as UNTRUSTED PEER TEXT; read-only (never consumes, never writes; repeatable); `readOnlyHint: true` |
| `a2a_reply {ref, text}` | ONE answer, max 4000 characters (over the cap is refused, never truncated); no `to`: the answer goes to the message's sender, which must equal `--peer` |

* Any other `ref` (existing or not), a bound ref that is absent or ambiguous, or whose sender is not `--peer`, and (with `--thread`) a call whose `_meta["x-codex-turn-metadata"].thread_id` differs, all get the same fixed `no such message for this session (code 2)`. A wrong ref is rejected by a constant-time comparison before anything touches the disk; tool arguments never become paths.
* Answers go through `lib/a2a-session-answer.mjs` (`recordSessionAnswer`), the same function `a2a-session.mjs reply|ack` uses: state window, reply-vs-ack, create-once answer file, tombstone, result codes 0 ok / 2 unknown / 3 closed or window ended / 4 already answered (shown as `(code N)`). The worker relays it as usual; this mode never sends.
* No share/ack/list/send tools, no resources, no prompts. The process takes nothing from the environment and reads no identity, config, registry or bridge file: it touches `<state>/.claude/agent/a2a/inbox/` (read) and `.../session-answers/` (one create-once write). Outputs and errors carry no paths, keys or stack traces.
* Launch arguments are parsed strictly (each option once, no positionals, values never start with `--`, `--ref` hex only, `--state` absolute and existing); anything else exits 2 without serving.
* When the identity-model work (#93, `docs/a2a-identity-model.md` on `feat/a2a-session-identity-docs`) lands, `recordSessionAnswer` is the one place to switch to its cycle-stamped `publishSessionAnswer` (exit codes 1/5/6), and the scoped mode follows.

Pilot runbook, binding/teardown and the list of unverified Desktop behaviour: [`docs/kits/mcp-scoped-pilot/README.md`](kits/mcp-scoped-pilot/README.md). Tests: `node test/a2a-mcp-scoped.test.mjs`.

## Config blocks (print-only)

`bash .claude/hooks/a2a-wake.sh mcp-config <harness>`, `node lib/a2a-doctor.mjs --project . --mcp-config <harness>` or `node lib/a2a-mcp.mjs config <harness> --project .` print the block for `codex|opencode|goose|gemini|cline|generic`. Nothing edits a user configuration. The Cline block auto-approves only `a2a_read`, `a2a_reply`, `a2a_ack` and `a2a_share_extract`; the Codex block's `default_tools_approval_mode = "approve"` covers every a2a tool (Codex has no per-tool switch we rely on), which is why public uploads and bare-link fetches are operator opt-ins. `a2a-mcp.mjs bind --project . --harness H --session-key K` prints the `A2A_MCP_BIND_FILE` env for the launcher. Shapes follow each harness's documented MCP format but only Codex's is exercised by a real binary elsewhere; the others are UNVERIFIED against real OpenCode/Goose/Gemini/Cline here (tests drive the server over real stdio as a generic client).

## Prior art: reuse vs reject

* **MCP spec 2025-06-18** (stdio, newline-delimited JSON-RPC, `tools/list`, `tools/call`, `isError`): REUSE; hand-rolled, no SDK dependency (no new npm packages).
* **ACP `session/new mcpServers`**: REUSE as the per-session injection point for the launch binding.
* **MCP HTTP/OAuth authorization**: REJECT for now. Remote transports would need real authn; stdio per session needs none beyond the binding. Revisit with a gateway only if exposed beyond the host.
* **Codex `_meta` turn metadata**: REUSE (strategy `codex`). **Trusting env vars / tool arguments for identity**: REJECT.
* **Agent Skills** (`SKILL.md`, frontmatter `name`/`description`): REUSE for `claude_conf/skills/a2a-mcp`; the AGENTS.md snippet covers harnesses without skills.

## Operations

Doctor: `a2a-doctor.mjs` is unchanged apart from `--mcp-config`. If tools refuse everything, check that the session is registered (`a2a-wake.sh status`), the launcher issued a fresh binding (ttl default 300 s, single use) and the server's stderr (one line "not authenticated (reason)").
