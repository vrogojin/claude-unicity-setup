# Dot waker kit (optional managed waker)

Helpers for `docs/a2a-dot-waker.md`. Nothing here is imported by `lib/`; the A2A core and local adapters work without it.

* `dot-gateway.mjs`: loopback-only MCP server plus MCP Events emitter (Standard Webhooks signing), adapted from the draft PR #91 kit. Canary use: canned content only, never a Nostr identity. Commands: `serve | emit | status | report`.
* `preflight.sh`: read-only host check. Never prints secrets.
* `selftest.mjs`: hermetic test (fake ChatGPT plus callback on 127.0.0.1): `node docs/kits/dot-waker/selftest.mjs`.

State dir (default `./dot-waker-state`, mode 0700) holds the path token (the MCP URL is a password), the admin secret, subscriptions (contain the `whsec_` secrets, mode 0600) and the ledger. Keep it out of git and out of logs. The runtime API key is NOT stored here: use a 0600 key file referenced from the tunnel-client profile (`file:`).
