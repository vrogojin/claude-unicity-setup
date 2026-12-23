# A2A attention (visibility slice)

Goal: a recorded peer message that is still unresolved must never go unnoticed. This slice is **visibility only**. It adds read-side code, a doctor alert and a session-start reminder. It changes **no** record lifecycle: no new states, no requeue/rewind/recovery/publication changes, no new writes to the ledger.

## The guarantee (and what it is not)
Unresolved recorded messages are **discoverable and surfaced for review**. That is all. An entry does **not** prove that nobody answered: a message may have been answered through the thread (`a2a-send --reply-to`), by another session, or by a worker turn the ledger never recorded. Review the thread before acting. Nothing here answers, re-runs, requeues or dismisses a message.

"Unresolved recorded" means a ledger record that is `ambiguous`, or still `dispatched` / `started` for longer than `A2A_ATTENTION_ERROR_AFTER_SEC` (default 3600 s; a custom threshold is your choice). The threshold has ONE parser (`lib/a2a-attention.mjs`, mirrored in the hook): a positive integer of at most 9 digits; unset, 0, negative, fractional, hex, `Infinity` or text all mean 3600. Peer replies (which only need an ack) are not counted by the doctor and alert hook.

## Read paths (`lib/a2a-session.mjs`, registered session only)
- `pending [--json] [--limit N] [--offset N]`: those records, oldest first, with peer prefix (8 hex), age, state and the recorded reason. No bodies; peer-controlled metadata (a thread topic) is cleaned to one line and framed as untrusted. Paginated honestly (`--offset`; the footer always says how many of the total are NOT shown). Strictly read-only: nothing is stamped, locked or created (the spool is read straight from its files; no ledger object is constructed). Any other caller gets the same empty answer.
- `read <id> --force-closed`: prints the message as a framed render of the spool body via `textOf` + `fence` (so a peer cannot fake the end of the frame; the stored prompt is never served) without a read stamp, event or lock, under the SAME delivery-session ownership check as an ordinary `read` (a session that took over another's registration reads nothing). It never prints the stored prompt (that carries reply instructions): only the framed human text (control characters other than newline/tab removed), with the review-only warning in the same output. Content is shown ONLY when a delivery record positively names this session with a NONEMPTY session id on both sides (a pruned or missing record, or a missing id, = refused, exit 3). Unsupported options are refused (exit 2), and the forced path never constructs a ledger object. The `pending` reason column shows only the diagnostic CODE (never free text), and a spool record whose own id differs from its file name is ignored. `pending` shows a thread topic only under the same condition and only for a strictly valid thread envelope. Allowed for `ambiguous`, `dispatched`, `started`, `failed`, `needs_approval`.

## Doctor
`unattended_aged` is an **ERROR** (exit 5; precedence 3 > 5 > 4; `errors[]` in `--json`) when any unresolved recorded non-reply message is older than the threshold. Younger ambiguous records keep the existing DEGRADED `messages_ambiguous` line. Counts and 8-hex peer prefixes only, never text.

## Session-start reminder (`claude_conf/hooks/a2a-session-arm.sh`)
One informational line in the SessionStart context when such records exist (counts only; one `jq` over the spool bounded by `timeout`/`gtimeout`; a missing timeout binary, a jq failure on ANY file or a timeout is completely silent - never a partial count; the line prints the real threshold; always exit 0; nothing is blocked).

## Not in this slice (a later redesign)
Parking states, dismissal, requeue/reopen, recovery changes, out-of-band auto-resolve, digest pointers, Stop hooks. The lifecycle machinery attempted earlier was removed after review found concurrency defects in effects that run outside a single fenced write; it is preserved as a patch for the redesign, not shipped.
