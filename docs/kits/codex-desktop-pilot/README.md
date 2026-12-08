# Codex Desktop pilot runner (P1, one idle thread)

`pilot-runner.mjs` runs ONE gated, noninteractive pilot run against an existing Codex Desktop thread, through
`lib/a2a-adapters/codex-desktop.mjs` in `bundled-cli` mode (`codex queue --thread <uuid> --message <text>`).
Node >= 22, no npm dependencies, never reads stdin, never touches the network. Windows and POSIX.

Only `--run P1` exists in v1 (one idle thread). P2+ and busy-thread modes are refused.

## What it does

1. Hashes the fixture server file; refuses unless sha256 is `e76e186f9fca309b8cb75844566d2b40d670d77179782ccdad7a4d1d0bf527e2`. This is the first check.
2. Prints the adapter file's sha256 (stderr and JSON) and refuses unless it equals `--adapter-sha256`.
3. Kill switch: refuses (verify only, nothing submitted) unless the `--pilot-flag` file exists.
4. Reads the binding file and the pre-issued pairs file. The binding must carry `acceptedVersions` with EXACTLY ONE verified build and `strictVersion: true`, else refused. Refuses unless `--marker` matches `^CHAIN-P[0-9]+-[0-9a-f]{8}$` and the exact `{marker, ref}` pair exists in the pairs file and is unused in the state file. Refuses if ANY file already exists at `receipt-<ref>.json` (a stale receipt must never be mistaken for this run). No inbound message is parsed; no peer text, command or path is forwarded.
5. PREFLIGHT (live runs always use `--observe auto`): through the adapter's documented observer (control socket on POSIX, proxy on Windows; `thread/loaded/list`, `thread/read`, `thread/queue/list`) the exact scratch thread must be LOADED and IDLE, with nothing queued, no turn in progress and no turn already carrying the marker. Otherwise the run is refused at the submission boundary. This also records the "before" thread-history count. There is no other IPC or proxy fallback.
6. Last gates, immediately before submit: the total deadline has not passed, the pilot flag file is STILL present, and no receipt file has appeared. Any failure here is `refused` and the pair is NOT consumed. Only then the state file (owner-only, fsync'd, atomic) marks the pair CONSUMED, before anything is sent. From here on the pair can never be sent again, whatever happens.
7. Submits the FIXED prompt: `<marker> <ref> [a2a-ref:...]` plus the fixed instruction to call `fixture_read` with `ref`, then `fixture_receipt` with `ref` and `note` equal to the marker. (The runner subclasses the adapter and swaps this text in at the one `queue` spawn; all adapter gates, look-before-send and ambiguity records still apply.) If the adapter answers `duplicate:true` (it adopted an item that already existed) the runner stops: verdict `duplicate`, `queue_accepted` stays `null`.
8. Polls for the one expected receipt file until it verifies. The receipt's own `ts` must lie inside the run window [run start, now]; it is reported as `receipt_ts`, separately from `observed_at` (when this runner saw it). One create-once file is NOT taken as proof of one invocation: after a short settle the thread history is read again and success needs EXACTLY ONE user-message turn carrying the marker. If history is not available or shows zero, the verdict is `unverified`; two or more is `duplicate`.
9. ONE total deadline (`--timeout-sec`, default 300, max 600, counted from process start) covers preflight, submit, wait, settle and the final checks. Prints exactly ONE JSON object on stdout and a human line on stderr. No tokens or secrets are printed.

## Files

Binding file (`--binding`, JSON, fixed scratch file):

```json
{ "threadId": "<thread uuid>", "codexBin": "C:\\...\\codex.exe", "receiptDir": "C:\\...\\receipts",
  "acceptedVersions": ["0.174.0-alpha.17"], "strictVersion": true, "socket": "<optional absolute control socket path>" }
```

`threadId`, `codexBin` (absolute, the Desktop-bundled binary) and `receiptDir` (absolute) are required. `receiptDir` MUST be the folder that holds the fixture server file (`--fixture`): the fixture only writes its receipt inside its own folder, and the runner refuses if the two folders differ (realpath compare, case-insensitive on Windows). `acceptedVersions` is REQUIRED and must hold exactly ONE entry, the single verified bundled build (its `codex --version`), together with `"strictVersion": true`; anything else is refused. `socket` is optional (observation).

Pairs file (`--pairs`, JSON): `[{"marker": "CHAIN-P1-1a2b3c4d", "ref": "0123456789abcdef0123456789abcdef"}, ...]`. `ref` is EXACTLY 32 lowercase hex characters (the only shape the fixture accepts).

State file (`--state`): created 0600 by the runner. The owner-only check is POSIX-ONLY; on Windows it is not enforced, so the operator must place the state file and its directory inside the test account's own profile (not shared, not world-writable). `<state>.lock` is created exclusively and removed at the end; a leftover lock is never stolen (a crashed run: check, then remove by hand). `<state>.adapter/` holds the adapter's own per-delivery record.

Receipt: launch the fixture with `--receipt <receiptDir>/receipt-<ref>.json` (exactly this name; `<ref>` = the `--ref` you give the runner and the fixture). The runner reads ONLY that one file; it never lists the directory. The real fixture writes one create-once file `{"fixture":"mcp-minimal-fixture","v":1,"ref":"<ref>","thread_seen":"<thread uuid>","ts":"...","note_sha256":"<sha256 of the note>","note":"<first 200 chars>"}`. Completion needs `fixture == "mcp-minimal-fixture"`, `v == 1`, `ref` equal, `thread_seen` equal to the bound `threadId`, and `note_sha256` and `note` equal to sha256 of the marker / the marker. The file is read defensively: it must be a regular file (symlinks, FIFOs, devices are skipped, never opened), at most 64 KiB, opened no-follow and non-blocking where the OS supports it, re-checked by fstat after opening.

The FIXED prompt tells the model to call `fixture_read` with `ref=<ref>`, then `fixture_receipt` with `ref=<ref>` and `note=<marker>`; only marker and ref are substituted.

## Invocation

Windows PowerShell (one line per argument shown for reading; run as one command):

```powershell
node C:\pilot\kit\pilot-runner.mjs `
  --run P1 --binding C:\pilot\scratch\binding.json --pairs C:\pilot\scratch\pairs.json --state C:\pilot\scratch\state.json `
  --marker CHAIN-P1-1a2b3c4d --ref 0123456789abcdef0123456789abcdef `
  --fixture C:\pilot\fixture\fixture-server.mjs --pilot-flag C:\pilot\scratch\PILOT_ON `
  --adapter-sha256 <sha256 of lib\a2a-adapters\codex-desktop.mjs from SHA256SUMS> --observe auto --timeout-sec 300
```

POSIX:

```sh
node /pilot/kit/pilot-runner.mjs \
  --run P1 --binding /pilot/scratch/binding.json --pairs /pilot/scratch/pairs.json --state /pilot/scratch/state.json \
  --marker CHAIN-P1-1a2b3c4d --ref 0123456789abcdef0123456789abcdef \
  --fixture /pilot/fixture/fixture-server.mjs --pilot-flag /pilot/scratch/PILOT_ON \
  --adapter-sha256 <sha256> --observe auto --timeout-sec 300
```

The runner expects its repository layout (`docs/kits/codex-desktop-pilot/` next to `lib/a2a-adapters/`). All path flags must be absolute.

## Flags

| Flag | Meaning |
|---|---|
| `--run P1` | the only supported run (idle thread) |
| `--binding` | binding JSON (thread id, bundled codex path, receipt dir) |
| `--pairs` | pre-issued `{marker, ref}` list; each pair is usable once |
| `--state` | owner-only run-state file; a consumed pair is never re-sent |
| `--marker`, `--ref` | the pair to use; must exist unused in `--pairs`; marker must match the regex above |
| `--fixture` | the fixture server file; sha256 pinned in the runner |
| `--pilot-flag` | kill switch: the file must exist; delete it to stop (runner verifies only) |
| `--adapter-sha256` | operator's pin of the adapter file; mismatch = refuse |
| `--observe auto` | the only live value (default): the adapter observes the thread (socket on POSIX, proxy on Windows) for preflight, status and history counts. `--observe none` is REFUSED in live runs; it exists only under an injected test-only option used by the test suite |
| `--timeout-sec` | ONE total deadline for the whole run (preflight and final checks included), default 300, max 600 |

## Output

One JSON object: `pilot`, `marker`, `ref`, `adapter_sha256`, `verdict`, `reason`, and

- `queue_accepted`: `{ts}` when the queue command succeeded (queued, NOT started), else `null`.
- `completion_verified`: `{ok, receipt, receipt_ts, observed_at, thread_match, ref_match, note_sha256}` or `{ok:false}`. `receipt_ts` is the fixture's own timestamp (validated to lie inside the run window); `observed_at` is when this runner saw the receipt.
- `duplicate_count`: `{receipts (0 or 1: the fixture writes one file), turns_before, turns_after, marker_turns, reason}`; turn fields are `null` with a reason when thread history is not available.
- `native_start`: `"unmeasured"` unless the adapter observer saw a turn start (`{observed_at, source}`, the observer's clock, not Desktop's).
- `verdict`: `ok | ambiguous | timeout | duplicate | unverified | refused`.
  `unverified` means: the receipt was seen, but the thread history could not PROVE exactly one matching user-message turn (history unavailable, null, or zero matches). It is not a success; do not count the run as passed. A `duplicate` verdict can also mean the adapter reported `duplicate:true` (then `queue_accepted` is `null`).

## Exit codes

`0` ok, `2` refused (usage, gates, preflight, definite submit refusal), `3` timeout, `4` ambiguous, `5` duplicate, `6` unverified (receipt seen, exactly-one-turn not proven).

The runner never exits 0 without having printed one JSON verdict: if it is started as a script and produces none (or fails unexpectedly) it prints a `refused` verdict and exits 2. It runs when invoked as this file (realpath compare), when the file is named `pilot-runner.mjs`, or when `--run` is present.

Fail closed: no retry on ambiguity. An ambiguous or refused submit leaves the pair consumed. To use another pair, the operator issues a new one.

## Audit checklist

1. `sha256sum -c SHA256SUMS` from the repository root (PowerShell: `Get-FileHash -Algorithm SHA256 <file>` and compare). Files: `docs/kits/codex-desktop-pilot/pilot-runner.mjs`, `README.md`, `lib/a2a-adapters/codex-desktop.mjs`, and its imports `lib/a2a-ws.mjs`, `lib/a2a-codex-lib.mjs`.
2. Fixture server file sha256 equals `e76e186f9fca309b8cb75844566d2b40d670d77179782ccdad7a4d1d0bf527e2`.
3. Read `pilot-runner.mjs` (about 190 lines): confirm no `stdin`, no network call, one `queue` spawn through the adapter, the fixed template, the consume-before-send order.
4. Binding `codexBin` is the Desktop-bundled binary; its `--version` is the single entry of `acceptedVersions`, with `strictVersion: true`. The scratch thread is idle and loaded in Desktop, and no `receipt-<ref>.json` exists.
5. Pairs file holds only pairs you issued; state file did not exist or contains no entry for the pair.
6. The pilot flag file exists only while you want the run to be possible.

## Unverified

The real `codex queue` receipt and exit behaviour, the live behaviour of the real fixture inside Codex Desktop (the receipt format is verified against the pinned fixture file, not against a live run), and whether a queued item wakes a loaded idle Desktop thread are NOT verified here. Tests (`node test/a2a-codex-desktop-pilot-runner.test.mjs`) use a fake Desktop and a fake `codex`.

## Change note (operator review round)

- Live runs require `--observe auto`; the exact thread is observed loaded and idle with an empty queue before submit (refused at the boundary otherwise).
- Single exact verified build and `strictVersion: true` required in the binding; adapter `duplicate:true` stops the run (exit 5, `queue_accepted: null`).
- Pre-existing receipt file refused; receipt `ts` validated against the run window and reported as `receipt_ts` apart from `observed_at`; success needs a supported before/after history proof of exactly one matching user-message turn, else the new `unverified` verdict (exit 6).
- One total deadline covers preflight and final checks; the pilot flag is re-checked immediately before submit (refusal before consumption leaves the pair unconsumed).
