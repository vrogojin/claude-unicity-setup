# Dot waker kit (optional managed waker)

Helpers for `docs/a2a-dot-waker.md`. Nothing here is imported by `lib/`; the A2A core and local adapters work without it.

* `dot-gateway.mjs`: loopback-only MCP server plus MCP Events emitter (Standard Webhooks signing), adapted from the kit in pending draft PR #91 (`docs/kits/desktop-dots`, not on main yet). Canary use: canned content only, never a Nostr identity. Commands: `serve | emit | status | report`. Callback SSRF policy, bounded retries, abuse caps (port 443 only, no userinfo, idempotent `events/unsubscribe` (always `{}`, no existence oracle; optional secret/id must match or nothing is removed), 15 s overall request deadline, 4 KB response cap, 1000 ms retry base) and ledger minimisation are described in the guide, section 4. Delivery is gated per request on a live, unexpired subscription (guide, delivery lifecycle rule; ledger `delivery_skipped_unsubscribed` / `delivery_skipped_expired`). It does not retry beyond 3 attempts and has no durable queue.
* `ssrf.mjs`: the callback-address policy (public addresses only, IPv4 and IPv6).
* `preflight.sh`: read-only host check (`--offline` skips its single HEAD request to api.openai.com). Never prints secrets.
* `selftest.mjs`: hermetic test (fake ChatGPT plus callback on 127.0.0.1): `node docs/kits/dot-waker/selftest.mjs`.

State dir (default `~/.local/state/dot-waker`, mode 0700, files 0600) holds the path token (the MCP URL is a password), the admin secret, subscriptions (contain the `whsec_` secrets) and the ledger. It is outside any repository by default; `dot-waker-state/` and `runtime.key` are also in `.gitignore`. Keep it out of git and logs.

The runtime API key is NEVER stored in the state dir. Put it in a separate file outside any git work tree (default `~/.config/dot-waker/runtime.key`, mode 0600, directory 0700) and reference it from the tunnel-client profile as `file:<absolute path>`. `preflight.sh --key-file PATH` checks mode 600, non-empty, not in a git work tree, not in the state dir.
