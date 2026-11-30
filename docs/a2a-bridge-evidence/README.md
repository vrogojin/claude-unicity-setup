# A2A bridge — live acceptance evidence

Gate: `node test/a2a-bridge-live.mjs` (see `docs/a2a-bridge.md`). **Nothing is faked on the path under test**: private relay
(real NIP-01/NIP-17 protocol), two throwaway identities, the real bridge supervising the receiver's real `sphere-daemon` and
`a2a-worker`, the real courier (`claude -p --model haiku --tools SendMessage`), and a **disposable receiver that is a real,
idle Claude Code session** (streaming headless, entrypoint `sdk-cli`, Haiku) which is woken by the pointer, runs
`a2a-session.mjs read`, and answers with `reply`. A check passes only when the *receiver model's own answer* (an uppercase
challenge token) comes back to the sender, correlated, and the message is `replied`. Raw message text is not stored here;
the logs hold truncated ids and timings only.

Host: one Linux machine, localhost relay, claude 2.1.322 (haiku courier and receiver). **Pilot numbers**, not a production guarantee.

## Final run (after the independent review's fixes + class tagging) — PASSED

| | prompting-mode receiver | bypass-mode receiver (class learned live) |
|---|---|---|
| exchanges correct & correlated | 20/20 | 8/8 |
| burst of 3 (busy receiver) | 3/3 | 3/3 |
| durable intake p50/p95/max (send→receiver spool), all | 909 / 984 / 996 ms | 954 / 985 / 985 ms |
| **observed wake** p50/p95/max (send→session ran `read`), all | 7116 / 7776 / 7961 ms | 7179 / 7422 / 7422 ms |
| courier turn (dispatch→pointer delivered), warm | 4104 / 4668 / 4668 ms | 4271 / 4513 / 4513 ms |
| pointer delivered→session read, warm | 1306 / 2337 / 2337 ms | 1271 / 1362 / 1362 ms |
| full round trip (send→reply at sender), warm | 9670 / 10743 / 10743 ms | 9689 / 10823 / 10823 ms |
| cold (first message): wake / round trip | 7776 / 10548 ms | 7342 / 10731 ms |
| courier classes used | prompting+bypass, prompting | prompting+bypass, bypass |

Targets: durable intake p95 ≤ 2 s — met (≈1.0 s). Wake (the user's budget was ~10 s) — met: p95 ≈ 7.8 s / 7.4 s. The wake
floor is the courier turn (headless CLI start + one model call to emit `SendMessage`, ≈4 s) plus the receiving session's own
model deciding to run `read` (≈1.3 s); intake adds ≈0.9 s. The receiving model's answer time (≈2.5 s) is not part of the wake.
"Observed wake" = the receiver's own `read` command ran (first model token is not observable through any interface).

Receiver-class learning, live: with the class unknown both couriers go out at once; for the bypass-mode receiver the first
message was read in 7342 ms (the mismatched pointer is held by Claude Code), and every later message used only the learned class.

Regression at the same commit: all 18 hermetic suites + syntax sweep pass (`final-run/regression-summary.txt`);
`node test/a2a-bridge.test.mjs` = 48 checks, 3 consecutive clean runs.

## Earlier runs (kept deliberately)

* `run1-before-review-fixes/` — first live pass. Prompting receiver 20/20 + burst 3/3. Bypass receiver 8/8, but the first message
  took 32 s: the sequential class guess was wrong, the bridge waited its 20 s grace and then fell back. **That check (≤15 s) failed.**
  Led to: shorter grace, learned class kept across re-registration, and finally the tagged both-at-once design.
* `run2-after-review-fixes-receiver-went-silent/` — after the review fixes, **prompting receiver passed 11/20 then stopped
  reading**: from #12 every pointer was delivered by the courier (`success:true`) but the disposable receiver never ran `read`; burst 0/3.
  The bypass run in the same batch passed 8/8 (first message 22.5 s with the 8 s grace). Cause **not determined**: receiver output was
  not captured in that run. Candidates are a stuck or API-limited disposable Haiku session, or Claude Code's cross-session inbound
  handling; the bridge side behaved correctly (delivered, no fallback because the class was learned, no loss; the messages stayed
  `started` and would have become `ambiguous` visibly at the answer-window end).
* `run3-diagnostic-rerun/` — identical code, receiver output captured: 20/20 + 3/3, receiver healthy throughout (diagnostics in
  `summary.json → receiverDiag`). The run-2 stall did not reproduce in the following 31 exchanges (`final-run`: 31 more). Treat it as an
  open, unexplained intermittent in the **test fixture** until it is reproduced with receiver diagnostics.

## What this does not show
* A *human-driven* interactive session (a TTY) — the receiver is the SDK streaming form of the same Claude Code binary and registers as an
  interactive peer, but no terminal UI is involved. The user-run idle-session ping to a real TUI (`vrogojin-27`) earlier in the project
  confirmed that cross-session messages wake an idle TUI.
* Cross-host, the production relay, or any live identity (all identities here are throwaway; no peer grants were changed).
* Hard-kill of the bridge under load, and long (hours) soak.
