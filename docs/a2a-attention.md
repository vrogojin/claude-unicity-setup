# A2A attention queue (early slice)

Goal: a peer message that nobody answered must never be lost silently. This slice covers states, read paths and the doctor; digest pointers, hooks, reopen and migration are later work.

## States (lib/a2a-inbox.mjs)
| State | Meaning |
|---|---|
| `unanswered_timeout` | The answer window closed CLEANLY: our create-once tombstone won, so no answer can exist for that cycle. Known outcome, parked, never re-run by itself, never redacted. `attention.cause` = `window_expired_unread` / `window_expired_read`; `attention.kind` = `message` / `reply`. |
| `answered_out_of_band` | Answered through the thread: an own signed message with `re = <mid>`, relay-accepted for the sender (`ThreadService.answeredOutOfBand`). Held, pending or no-`re` copies never count. |
| `ambiguous` | Unchanged: the outcome is unprovable (crash, a close that could not take its locks, an answer present that could not be proven valid). It MAY already have been answered. Never auto-reclassified. |

The adapter returns `unanswered` only when it closed the window itself (or found its own tombstone); the `.closed` marker (an unprovable answer exists) stays `timeout` -> `ambiguous`.

## Read paths (lib/a2a-session.mjs, read-only, registered session only)
- `pending [--all] [--json] [--limit N]`: parked messages, oldest first (`--all` adds `ambiguous` as UNVERIFIED). No bodies; peer metadata is framed as untrusted. Creates nothing.
- `read <id> --force-closed`: prints a closed message without stamping anything; the prompt file or, if pruned, a framed spool render (`textOf` + `fence`).
- `reply` / `ack` on a parked message are refused (exit 3). An operator requeue (`a2a-worker.mjs requeue <id>`) re-arms it and clears the old attention state.

## Doctor
`unattended_aged` ERROR (exit 5) when a parked non-reply message is older than `A2A_ATTENTION_ERROR_AFTER_SEC` (default 3600); younger or reply-kind: DEGRADED `messages_unanswered_timeout`. Precedence 3 > 5 > 4.

## Worker cost
`attentionPass` runs at most every 15 s, examines at most 25 parked records per pass (round-robin) and memoises "no evidence" per record until the thread's msgs/out directories change.
