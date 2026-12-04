# Desktop + Dots wake experiment kits

Two independent kits, each with its own README covering exact steps, expected output, pass/fail criteria, time, what to send back and cleanup.

| Kit | Folder | Owner time | Needs |
|---|---|---|---|
| Codex Desktop (X6) | `codex-desktop/` | ~20 min (+20 min optional remote-SSH variant) | macOS or Windows with Codex/ChatGPT Desktop, Node >= 18 |
| Dots (D0 to D7) | `dots/` | ~15 min setup + 45 to 75 min attended + background schedule | a Dot you own, custom MCP server permission, a tunnel, Node >= 18 |

`selftest/` holds hermetic checks used while building the kit (fake App Server, fake ChatGPT). They need no real Codex, Dot or network:
`node selftest/run-probe-selftest.mjs` and `node selftest/run-gateway-selftest.mjs`. The owner does not need to run them.
