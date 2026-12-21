# A2A attention queue (early slice)

Goal: a peer message that nobody answered must never be lost silently. This slice covers states, read paths, dismissal and the doctor; digest pointers, hooks, reopen and migration are later work.

**Out-of-band auto-resolve is NOT part of this slice.** A message answered another way (for example through the thread with `a2a-send --reply-to`) stays parked and visible until the operator or the registered session dismisses it (`a2a-session.mjs dismiss <id>`). The double-answer race between channels is a later design item (a create-once answer-slot claim), not a background resolver.

## States (lib/a2a-inbox.mjs)
| State | Meaning |
|---|---|
| `unanswered_timeout` | The answer window closed CLEANLY: our create-once tombstone won, so no answer can exist for that cycle. Known outcome, parked, never re-run by itself, never redacted. `attention.cause` = `window_expired_unread` / `window_expired_read` (derived inside the record lock); `attention.kind` = `message` / `reply`. |
| `dismissed` | A parked message that someone decided needs no answer. Terminal, nothing is sent. Set by `a2a-session.mjs dismiss`, a compare-and-set under the record lock on the state and a monotonic attention generation. |
| `ambiguous` | Unchanged: the outcome is unprovable (crash, a close that could not take its locks, an answer present that could not be proven valid). It MAY already have been answered. Never auto-reclassified. |

The adapter returns `unanswered` ONLY when the close it performed itself in that call won the create-once race. Anything else is `timeout` -> `ambiguous`: a tombstone it did not write (an earlier closer's, a resumed wait, another harness's), the `.closed` marker (an unprovable answer exists), a delivery record or answer file that stays unreadable (reads are retried a few times, then the outcome is UNKNOWN), a lock ceiling. There is no `windowOpen` / busy / resume path.

Every post-dispatch write of a wait (settle, ambiguous, finished, park, queue-answer, recovery) runs under the claim token AND dispatch stamp captured ONCE before the first await and is re-checked inside the record lock (`Inbox.update` / `Inbox.updateIf`); a mismatch is a stale actor, which just stops. Nothing is retried: if the outcome write fails, a dispatch-keyed marker is written (`park-failed/<id>.<dispatch hash>.json`; doctor `unanswered_park_failed`), `a2a-session reply` then refuses with the true state, and the next worker start handles the record as it always did (`ambiguous`, never re-run). Startup recovery never queues an interactive session's recovered answer (ambiguous; pruning never deletes that answer file).

## Read paths and dismissal (lib/a2a-session.mjs, registered session only)
- `pending [--all] [--json] [--limit N]`: parked messages, oldest first (`--all` adds `ambiguous` as UNVERIFIED). No bodies; peer metadata is framed as untrusted. Creates nothing.
- `read <id> --force-closed`: prints a closed message without stamping anything; the prompt file or, if pruned, a framed spool render (`textOf` + `fence`). A normal `read` stamps the read time only while the record is still open (compare-and-set on the state).
- `dismiss <id> [--reason TEXT]`: parked -> `dismissed`. `reply` / `ack` on a parked message are refused (exit 3). A parked message is NEVER re-armed in this slice (`a2a-worker.mjs requeue` / `a2a-inbox.mjs rewind` refuse it): requeue-of-parked and recovery-parking were cut as too much concurrency surface. It stays parked and visible (doctor) until dismissed.

## Doctor
`unattended_aged` ERROR (exit 5) when a parked non-reply message is older than `A2A_ATTENTION_ERROR_AFTER_SEC` (default 3600); younger or reply-kind: DEGRADED `messages_unanswered_timeout`. Precedence 3 > 5 > 4.
