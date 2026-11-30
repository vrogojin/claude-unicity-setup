# A2A wake — live acceptance evidence (redacted)

Real `claude` 2.1.322 and real `codex-cli` 0.163.0, real Sphere/Nostr send/watch/poll code, **private relay**
(`test/lib/mini-relay.mjs`), two **throwaway identities**, two disposable workspaces. No stubs, no echo scripts.
Reproduce: `node test/a2a-live.mjs --count 20 --burst 5`. Ids are truncated; the only message text kept is the benign
random challenge. Logs carry ids/stages/reasons only (checked: no keys, mnemonics, or message bodies).

## What each exchange proves
A fresh random challenge → the *sending* agent's real harness composes the message (one real model turn) → published via the
production send path (relay-confirmed) → receiver's daemon spools it durably → classifier authorizes → worker wakes a **real**
turn in the receiver's harness, which must answer `ACK-<UPPERCASE(challenge)>` → correlated `a2a.reply` returns → the
*originating* agent's worker wakes a **real** turn of its own harness whose answer must quote the reply. Checked per message:
receiver answered correctly · reply carried the answer · correlation intact · originating harness read it · exactly one reply.
Direction 1: Claude → Codex → Claude. Direction 2: Codex → Claude → Codex.

## Final run — PASSED (`final-run/`)
40/40 exchanges + both busy bursts passed. Pilot targets (healthy/idle, warm, from publish attempt, n=19 warm + 1 cold per direction):

| target | claude→codex p95 | codex→claude p95 | met |
|---|---:|---:|---|
| durable intake ≤ 2 s | 1.05 s | 1.25 s | yes |
| observed harness start ≤ 15 s | 1.99 s | 3.84 s | yes |

"Harness start" = Claude: `system/init` event of the headless turn; Codex: `turn/started`. First-model-token time is not separately observable
through either interface. Cold-start (first message per direction) numbers are in `summary.md`. Full reply latency (p50 ≈ 9.7–9.9 s round trip) is
reported separately and is dominated by three real model turns. One warm outlier (claude→codex #19, 33.5 s round trip): intake, the Codex turn and the reply were normal;
the originating Claude's own reply-reading turn took ~27 s (model latency).
Busy agent (5 back-to-back messages to a receiver mid-turn): durable receipt p95 0.92–0.94 s while busy; previous turn finished → next dispatch 171–248 ms;
all replied, all correct, strictly FIFO.

## Earlier runs, kept on purpose
* `earlier-runs/run1-reverse-task/` — first attempt used a string-REVERSAL challenge. Pipeline checks were all true, but a fast model mis-reversed
  12-hex strings 3 times in 26 (dropped/doubled characters). That measured model skill, not delivery, so the challenge was simplified to an uppercase transform.
* `earlier-runs/run2-before-async-poll-fix/` — 40/40 passed but codex→claude intake p95 was 2.7 s (2 of 20 slow). Cause: the daemon's 60 s belt poll used a
  synchronous child process and froze the event loop, so a live DM arriving mid-poll sat unread. Fixed (async poll); regression test added.
* `earlier-runs/run3-answer-ordering-race/` — NOT PASSED: 2 of 40 failed `originatorHarnessReadIt`. The worker stamped `finished` before writing the
  recorded answer, so the checker read the record in between (and crash-recovery relied on that answer). Fixed (answer first); regression test added.

## Honest limits of this evidence
* The turn that *composes* a message and the turn that *reads* its reply are different sessions of the same harness (the reply-reading turn is given the sender's
  original text from the local outbound ledger as context). A deployed agent that sends from inside its A2A session keeps one session.
* Single host, private relay, localhost latency — a pilot measurement, not a production benchmark or guarantee.
* Claude Code Channels were evaluated from documentation only (not exposed by this build) and are not used.
* Harness sessions/threads created by the runs live in the operator's normal Claude/Codex history under temp-workspace names.
