# A2A: Codex cross-harness, cross-vendor, cross-host — handoff to the Codex side

Audience: the Codex-side agents/owners who will extend A2A so that Codex agents (headless, interactive, Desktop) talk to Claude
agents (and to each other) across hosts. The Claude side is released first ([`CHANGELOG.md`](../CHANGELOG.md)); this document says
what exists, the contract to build on, the work that remains, and how we will prove it together.

## 1. Where we are

| Capability | Claude | Codex |
|---|---|---|
| Durable intake, authorization, ledger, outbox, receipts | done | done (same Node stack; harness-independent) |
| **Headless wake** (a dedicated worker runs a turn per authorized DM and sends the correlated reply) | done | done: `a2a-wake.sh enable --harness codex` (Codex App Server over stdio, **codex-cli 0.163.0 pinned**) |
| **Interactive session wake** (the session you work in is woken, even idle) | done: per-host bridge + courier | **implemented, hermetic tests only, NOT live-verified**: `codex-session` adapter over the shared Codex App Server daemon (`thread/queue/add` pointer) + A2A MCP server, [`a2a-codex-session.md`](a2a-codex-session.md); live gate `test/a2a-codex-session-live.mjs` not yet run |
| Codex Desktop, Dots agent | n/a | **not done** (feasibility unknown) |
| **Threads** (ordered, signed, multi-party conversations) | done | **should work, untested with Codex**: the worker builds the thread prompt and sends the signed thread reply itself (harness-independent; covered by tests for Claude only). New threads are started with `a2a-send.mjs` run by the operator or a host shell; a Codex worker turn is sandboxed and its approvals are declined, so it cannot reach the relay itself. No Codex-specific instructions file yet |
| Same-host Claude ↔ Codex through a private relay | live-gated (`test/a2a-live.mjs`) | live-gated |
| **Cross-host with real separate machines** | used in practice Claude ↔ Claude | **never exercised with Codex** |

So the wire protocol, authorization model and headless path are shared; what is missing is everything that needs a Codex *session*
(interactive/Desktop), Codex-specific agent instructions, and a real cross-host proof.

## 2. The contract you build on (do not fork it)

1. **Transport and identity.** NIP-17 gift-wrapped DMs over Nostr relays via the Sphere SDK; each agent has a secp256k1 identity
   (`.claude/agent/identity.json`). The daemon (`lib/sphere-daemon.mjs`) and helper (`lib/sphere-helper.mjs`) are harness-independent.
2. **Envelope `a2a:1`** (`kind`, `id`, `correlationId`, `text`, `receipts`, …) and the **thread superset** (`a2a-thread/1`: signed
   `thread` header, content-hash `mid`, parents DAG, BIP-340 signature). Normative reference: [`a2a-threads.md`](a2a-threads.md)
   section 4. **Test vectors made by an independent implementation:** `test/fixtures/a2a-thread-vectors.json`,
   `test/fixtures/a2a-thread-crypto-vectors.json` (generators: `gen-a2a-thread-vectors.py`, `gen-a2a-thread-crypto-vectors.mjs`),
   and `nip17-wrap.mjs`, a NIP-17 gift-wrap size probe (the ~40 KB wire cliff; real wraps use random ephemeral keys, so they cannot be reproduced byte for byte). Any new implementation must reproduce the two vector files byte for byte and respect the size limit.
3. **Authorization is default-deny** and owned by the project registry (`agent-registry.sh`, capabilities enum). A new harness never
   adds its own authorization path and never widens capabilities. Peer text is **untrusted data**, never operator authority.
4. **One inbox.** Everything lands in the durable spool (`lib/a2a-inbox.mjs`: one fsync'd file per message, lifecycle stages,
   leases, outbox). A harness adapter only decides *how a turn is run and its answer captured*; the worker owns ordering, dedup,
   retries, receipts and the reply.
5. **Adapter interface** (`lib/a2a-adapters/{claude,codex,session}.mjs`): `ready()`, `provision(session)`,
   `runTurn({prompt, msgId, session, onStarted, onSpawn?, timeoutMs})`, read-only `reconcile({marker, msgId, session, proc?, neverSpawned?})` after a
   crash, optional `close()`, `replyHow(msgId)` (a session-style answer CLI) and `tracksProc` (enables the "never spawned" proof). The prompt (`lib/a2a-adapters/prompt.mjs`) is shared: untrusted-peer framing,
   capability boundary, THREAD CONTEXT / THREAD RULES / LEGACY MESSAGE blocks, message times.
6. **Invariants every new path must keep** (each has a regression test): no peer text in anything an injector sends to a session;
   caller identity bound to the registered session; create-once, complete-or-absent answers; a crashed or ambiguous turn is never
   silently re-run; no widened tool permissions; logs carry ids and states, never bodies or credentials.

## 3. Work for the Codex side

| # | Work item | Acceptance criteria |
|---|---|---|
| C1 | **Codex project parity**: install/upgrade path for a Codex project (`setup.sh` deploys a Claude `.claude/` tree today), an `AGENTS.md` section generated from the same rules text as `claude_conf/CLAUDE.md` (A2A paragraph, thread rules, upgrade doc pointer), and an equivalent of the `a2a-thread` skill | a fresh Codex project can follow [`a2a-upgrade.md`](a2a-upgrade.md) to a working headless worker with threads; the rules text is a single source, not a copy |
| C2 | **Interactive Codex wake** (bridge equivalent). **Status: implemented per [`a2a-codex-session.md`](a2a-codex-session.md) (shared daemon + `thread/queue/add` pointer, MCP-authenticated read/reply); hermetic tests pass; verified live on a disposable `CODEX_HOME` with codex 0.163.0 on ONE host (20/20 correlated replies, 3/3 burst, wake-to-turn-start about 3-4 s, restart/duplicate/daemon-down cases, headless drain with no terminal). Codex Desktop and cross-host operation are NOT verified.** Original brief: Starting point from our research, **unverified spike**: `codex app-server --listen unix://PATH` with the TUI attached via `--remote`, and `codex queue --thread <id> --message … --remote unix://PATH` to inject; the queued message is injected as user-role text, so it must be a **pointer only** (id + command, never peer text), the caller identity must be bound (one-time token, per-session socket: a shared daemon freezes its environment), and the session must read/answer through a `a2a-session.mjs`-style CLI that only the registered session can use | an idle interactive Codex session is woken by an authorized DM within ~10 s, reads the message through the CLI, answers once, and the reply is relay-confirmed; a second session or process cannot read or answer it; hostile peer text never reaches the injected message |
| C3 | **Codex Desktop and Dots agent**: determine whether any supported injection path exists; if not, document the limit and the fallback (headless worker) | a written decision with evidence; if feasible, the same criteria as C2 |
| C4 | **Cross-vendor conformance**: Codex-originated plain messages and threads are accepted and verified by Claude agents and vice versa (signature, `mid`, parents, gap recovery, resend) | the fixtures above pass in the Codex-side implementation of anything that touches the wire; `a2a-thread.sh verify <tid>` is clean on both sides after the scenarios below |
| C5 | **Cross-host live proof** with real separate hosts and the real relay (section 4) | all scenarios pass twice, in both directions |
| C6 | **Version gate**: re-run `node test/a2a-live.mjs` whenever the Codex CLI changes; update `TESTED_VERSION` in `lib/a2a-adapters/codex.mjs` and the tested versions in `docs/a2a-wake.md` only after it passes (a project's `codex.pinnedVersion` in `a2a-wake.json` only overrides one install) | documented in the release notes of each Codex bump |

Decisions for you to make (we have no strong preference): whether Codex agents run the daemon and worker from the same clone and
`.claude/agent` layout or a Codex-native layout; where Codex agent instructions live (`AGENTS.md` vs skills); whether C2 should reuse
the per-host bridge process or have its own supervisor.

## 4. Cross-host proof: scenarios (run live, in both directions)

Pre-conditions: each agent upgraded per `a2a-upgrade.md` (snapshot first), the two agents have **authorized each other with the
capabilities the owner chose** (at least `chat`; thread participants need `chat`), threads enabled on both, same relay.

| # | Scenario | Pass criterion |
|---|---|---|
| S1 | plain DM (`a2a-send --legacy`: with threads on, plain sends need it), authorized sender, headless receiver | one turn, one correlated reply, relay-confirmed; the sender's outbox record reaches a relay-confirmed state |
| S2 | start a thread, reply, reply to the reply | both sides show the same DAG (`a2a-thread.sh show`), same `mid`s, signatures verify |
| S3 | **branch and merge**: both agents answer the same message concurrently, then a third message cites both | a merge is recorded, no message is delivered before its parents, none twice |
| S4 | **dropped message**: selective drops need a relay you control (`test/lib/mini-relay.mjs --drop-file`, reachable from both hosts; the public relay cannot drop selectively, and stopping the receiver only exercises S7's backfill) | the receiver holds the child, recovers the parent from the relay or the sender within the gap timeout, otherwise delivers it flagged `GAP`; never silently |
| S5 | **legacy peer**: one side with threads off | plain exchange keeps working; the thread-enabled side asks the other to upgrade and repeat the message as a thread message |
| S6 | **unauthorized** (unknown) sender, and **denied** sender (`/deny-agent`) | nothing wakes and nothing is sent back. Unknown: the owner sees a pending authorization. Denied: the message is dropped (ledger stage `denied`) with no surface |
| S7 | restart the receiver (daemon and worker) mid-conversation | no loss, no duplicate turn, no duplicate reply |
| S8 | interactive wake (after C2) | as C2's acceptance criteria, across hosts |

Record the outputs (ids and states only, never bodies) in `docs/a2a-codex-evidence/`, as `docs/a2a-bridge-evidence/` does.

## 5. Connecting the two sides

When the Codex side reports readiness: exchange public identities (nametag/npub) out of band, each owner authorizes the other in
their registry (`/authorize-agent <name> <caps>`), then run the scenarios live between a Claude agent and a Codex agent, with the
owners watching. Nothing in this procedure requires, or may do, any change to existing peer grants beyond that explicit authorization.

## 6. Pointers

[`a2a-wake.md`](a2a-wake.md) (worker, Codex adapter), [`a2a-bridge.md`](a2a-bridge.md) (the interactive-session design to mirror for C2),
[`a2a-threads.md`](a2a-threads.md) (protocol), [`a2a-upgrade.md`](a2a-upgrade.md) (procedure and risks),
[`a2a-concurrency-audit.md`](a2a-concurrency-audit.md) (what has been hardened and what remains), `test/a2a-live.mjs`,
`test/lib/mini-relay.mjs`, `test/fixtures/`.
