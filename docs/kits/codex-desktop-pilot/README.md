# Codex Desktop pilot runner (P1, one idle thread)

`pilot-runner.mjs` runs ONE gated, noninteractive pilot run against an existing Codex Desktop thread, through
`lib/a2a-adapters/codex-desktop.mjs` in `bundled-cli` mode (`codex queue --thread <uuid> --message <text>`).
Node >= 22, no npm dependencies, never reads stdin, never touches the network. Windows and POSIX.

Only `--run P1` exists in v1 (one idle thread). P2+ and busy-thread modes are refused.

## What it does

1. Hashes the fixture server file; refuses unless sha256 is `e76e186f9fca309b8cb75844566d2b40d670d77179782ccdad7a4d1d0bf527e2`. This is the first check.
2. Prints the adapter file's sha256 (stderr and JSON) and refuses unless it equals `--adapter-sha256`.
3. Kill switch: refuses (verify only, nothing submitted) unless the `--pilot-flag` file exists.
4. Reads the binding file and the pre-issued pairs file. Refuses unless `--marker` matches `^CHAIN-P[0-9]+-[0-9a-f]{8}$` and the exact `{marker, ref}` pair exists in the pairs file and is unused in the state file. No inbound message is parsed; no peer text, command or path is forwarded.
5. Writes the state file (owner-only, fsync'd, atomic) marking the pair CONSUMED, before anything is sent. From here on the pair can never be sent again, whatever happens.
6. Submits the FIXED prompt: `<marker> <ref> [a2a-ref:...]` plus the fixed instruction to call `fixture_read` then `fixture_receipt` with `note` equal to the marker. (The runner subclasses the adapter and swaps this text in at the one `queue` spawn; all adapter gates, look-before-send and ambiguity records still apply.)
7. Polls the receipt directory until a receipt matches or the deadline passes, waits a short settle time, counts duplicates, prints ONE JSON object on stdout and a human line on stderr. No tokens or secrets are printed.

## Files

Binding file (`--binding`, JSON, fixed scratch file):

```json
{ "threadId": "<thread uuid>", "codexBin": "C:\\...\\codex.exe", "receiptDir": "C:\\...\\receipts",
  "acceptedVersions": ["0.174.0-alpha.17"], "socket": "<optional absolute control socket path>" }
```

`threadId`, `codexBin` (absolute, the Desktop-bundled binary) and `receiptDir` (absolute) are required. `acceptedVersions` is optional: it defaults to the adapter default (`0.163.0` only), so set it to the bundled build. `socket` is optional (observation).

Pairs file (`--pairs`, JSON): `[{"marker": "CHAIN-P1-1a2b3c4d", "ref": "ref-0001-abcdef"}, ...]`. `ref` is 8-64 chars of `A-Za-z0-9._-`.

State file (`--state`): created 0600 by the runner (POSIX: a state file readable by others or owned by someone else is refused). `<state>.lock` is created exclusively and removed at the end; a leftover lock is never stolen (a crashed run: check, then remove by hand). `<state>.adapter/` holds the adapter's own per-delivery record.

Receipt files in `receiptDir`: `*.json` with `{ref, uuid, note | note_sha256, ts}`. ASSUMPTION, unverified against the real fixture server: `uuid` is the thread id. Completion needs `ref` equal, `uuid` equal to the bound thread, and sha256 of `note` (or `note_sha256`) equal to sha256 of the marker.

## Invocation

Windows PowerShell (one line per argument shown for reading; run as one command):

```powershell
node C:\pilot\kit\pilot-runner.mjs `
  --run P1 --binding C:\pilot\scratch\binding.json --pairs C:\pilot\scratch\pairs.json --state C:\pilot\scratch\state.json `
  --marker CHAIN-P1-1a2b3c4d --ref ref-0001-abcdef `
  --fixture C:\pilot\fixture\fixture-server.mjs --pilot-flag C:\pilot\scratch\PILOT_ON `
  --adapter-sha256 <sha256 of lib\a2a-adapters\codex-desktop.mjs from SHA256SUMS> --observe auto --timeout-sec 300
```

POSIX:

```sh
node /pilot/kit/pilot-runner.mjs \
  --run P1 --binding /pilot/scratch/binding.json --pairs /pilot/scratch/pairs.json --state /pilot/scratch/state.json \
  --marker CHAIN-P1-1a2b3c4d --ref ref-0001-abcdef \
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
| `--observe auto\|none` | `auto`: adapter observes the thread (socket on POSIX, proxy on Windows) for status and turn counts; `none`: blind queue, `native_start` stays `unmeasured` and turn counts are null |
| `--timeout-sec` | hard overall timeout, default 300, max 600 |

## Output

One JSON object: `pilot`, `marker`, `ref`, `adapter_sha256`, `verdict`, `reason`, and

- `queue_accepted`: `{ts}` when the queue command succeeded (queued, NOT started), else `null`.
- `completion_verified`: `{ok, ts, receipt, uuid_match, ref_match, note_sha256}` or `{ok:false}`.
- `duplicate_count`: `{receipts, turns_before, turns_after, marker_turns, reason}`; turn fields are `null` with a reason when no observer is available.
- `native_start`: `"unmeasured"` unless the adapter observer saw a turn start (`{observed_at, source}`, the observer's clock, not Desktop's).
- `verdict`: `ok | ambiguous | timeout | duplicate | refused`.

## Exit codes

`0` ok, `2` refused (usage, gates, definite submit refusal), `3` timeout, `4` ambiguous, `5` duplicate.

Fail closed: no retry on ambiguity. An ambiguous or refused submit leaves the pair consumed. To use another pair, the operator issues a new one.

## Audit checklist

1. `sha256sum -c SHA256SUMS` from the repository root (PowerShell: `Get-FileHash -Algorithm SHA256 <file>` and compare). Files: `docs/kits/codex-desktop-pilot/pilot-runner.mjs`, `README.md`, `lib/a2a-adapters/codex-desktop.mjs`, and its imports `lib/a2a-ws.mjs`, `lib/a2a-codex-lib.mjs`.
2. Fixture server file sha256 equals `e76e186f9fca309b8cb75844566d2b40d670d77179782ccdad7a4d1d0bf527e2`.
3. Read `pilot-runner.mjs` (about 135 lines): confirm no `stdin`, no network call, one `queue` spawn through the adapter, the fixed template, the consume-before-send order.
4. Binding `codexBin` is the Desktop-bundled binary; its `--version` is listed in `acceptedVersions`.
5. Pairs file holds only pairs you issued; state file did not exist or contains no entry for the pair.
6. The pilot flag file exists only while you want the run to be possible.

## Unverified

The real `codex queue` receipt and exit behaviour, the real fixture receipt format (see assumption above), and whether a queued item wakes a loaded idle Desktop thread are NOT verified here. Tests (`node test/a2a-codex-desktop-pilot-runner.test.mjs`) use a fake Desktop and a fake `codex`.
