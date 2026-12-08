---
name: redeem-ticket
description: Redeem a one-time invite TICKET from a coordinator/peer — single command that mutually authorizes both sides. Use after setup.sh, or fold it into setup.sh --ticket.
---

# redeem-ticket

Redeem an invite ticket you were given. One command ⇒ you and the issuer end up **mutually
authorized**; nothing to copy back to them.

## Fastest path (brand-new peer)

Fold it into install — a single command past `git clone`:

```bash
./setup.sh <your-project-dir> --ticket 'ut2_…'
```

## After an existing setup

Prefer the `--ticket-file` form: a ticket is a bearer secret, and `ticket.sh redeem 'ut2_…'` would put it on the
command line (visible in `ps` / `/proc/<pid>/cmdline` and shell history). `--ticket-file` takes a **path**, so write the
ticket to a private (0600) temp file read from stdin, redeem, then delete it. Keep it all in the one block above (a variable
assigned inside a `( … )` subshell is not visible after it, so splitting create / redeem / `rm` into separate statements would pass an
empty path and leave the secret on disk):

```bash
(
  umask 077
  f="$(mktemp "${TMPDIR:-/tmp}/ticket.XXXXXX")" || exit 1
  trap 'rm -f "$f"' EXIT                                  # creation, redemption and cleanup share ONE scope: removed on every exit path
  cat > "$f"                                              # paste the ticket, then Ctrl-D
  bash .claude/hooks/ticket.sh redeem --ticket-file "$f"  # [--relay <url>] if issued on a non-default relay
)
```

(The positional form `bash .claude/hooks/ticket.sh redeem 'ut2_…'` still works but exposes the secret on argv; avoid it on shared hosts.)

(Long `unicity-ticket:v1.…` strings from older issuers redeem with the same commands.)

For a short `ut2_` ticket the redeem **fetches the issuer-signed authorization event from
the relay** (addressed by the ticket's hash) and **verifies its signature, hash commitment,
issuer, and expiry BEFORE sending anything**, prints who you're about to mutually authorize
(issuer, the caps each side grants, expiry), sends a signed redeem, and waits (~120s) for
the issuer's grant — it polls on its own, so it works **before** the daemon is running. On
success it prints `MUTUAL AUTH OK`.

- The issuer must be reachable on the ticket's relay while you redeem (their daemon up). If
  it times out, the redemption is recorded and finalizes automatically when the grant
  arrives via the daemon — or just re-run the redeem.
- Then: start the daemon and `/consult-coordinator <issuer-name> "what I intend to work on"`.
- Sanity check: the ticket string's issuer/name is shown at redeem time — confirm it's who
  you expect before proceeding (a ticket is a bearer credential).

## Then enable wake for the issuer (separate gate)

Redeeming makes you mutually authorized, not mutually wakeable. Run `bash .claude/hooks/a2a.sh wake-allow <issuer-name-or-64-hex>`
(adds the issuer to your wake list and restarts your worker) and ask the issuer to do the same for you. The issuer ticket
must have granted `chat`; otherwise ask them to `a2a authorize <you> chat`. See the `a2a` skill.
