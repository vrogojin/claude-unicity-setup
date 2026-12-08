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
6. Submits the FIXED prompt: `<marker> <ref> [a2a-ref:...]` plus the fixed instruction to call `fixture_read` with `ref`, then `fixture_receipt` with `ref` and `note` equal to the marker. (The runner subclasses the adapter and swaps this text in at the one `queue` spawn; all adapter gates, look-before-send and ambiguity records still apply.)
7. Polls for the one expected receipt file until it verifies or the single deadline passes (a receipt present at the deadline counts), waits a bounded settle time, checks for duplicate turns, prints exactly ONE JSON object on stdout and a human line on stderr. No tokens or secrets are printed.

## Files

Binding file (`--binding`, JSON, fixed scratch file):

```json
{ "threadId": "<thread uuid>", "codexBin": "C:\\...\\codex.exe", "receiptDir": "C:\\...\\receipts",
  "acceptedVersions": ["0.174.0-alpha.17"], "socket": "<optional absolute control socket path>" }
```

`threadId`, `codexBin` (absolute, the Desktop-bundled binary) and `receiptDir` (absolute) are required. `receiptDir` MUST be the folder that holds the fixture server file (`--fixture`): the fixture only writes its receipt inside its own folder, and the runner refuses if the two folders differ (realpath compare, case-insensitive on Windows). `acceptedVersions` is optional: it defaults to the adapter default (`0.163.0` only), so set it to the bundled build. `socket` is optional (observation).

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
| `--observe auto\|none` | `auto`: adapter observes the thread (socket on POSIX, proxy on Windows) for status and turn counts; `none`: blind queue, `native_start` stays `unmeasured` and turn counts are null |
| `--timeout-sec` | hard overall timeout, default 300, max 600 |

## Output

One JSON object: `pilot`, `marker`, `ref`, `adapter_sha256`, `verdict`, `reason`, and

- `queue_accepted`: `{ts}` when the queue command succeeded (queued, NOT started), else `null`.
- `completion_verified`: `{ok, ts, receipt, thread_match, ref_match, note_sha256}` or `{ok:false}`.
- `duplicate_count`: `{receipts (0 or 1: the fixture writes one file), turns_before, turns_after, marker_turns, reason}`; turn fields are `null` with a reason when no observer is available.
- `native_start`: `"unmeasured"` unless the adapter observer saw a turn start (`{observed_at, source}`, the observer's clock, not Desktop's).
- `verdict`: `ok | ambiguous | timeout | duplicate | refused`.

## Exit codes

`0` ok, `2` refused (usage, gates, definite submit refusal), `3` timeout, `4` ambiguous, `5` duplicate.

The runner never exits 0 without having printed one JSON verdict: if it is started as a script and produces none (or fails unexpectedly) it prints a `refused` verdict and exits 2. It runs when invoked as this file (realpath compare), when the file is named `pilot-runner.mjs`, or when `--run` is present.

Fail closed: no retry on ambiguity. An ambiguous or refused submit leaves the pair consumed. To use another pair, the operator issues a new one.

## Audit checklist

1. `sha256sum -c SHA256SUMS` from the repository root (PowerShell: `Get-FileHash -Algorithm SHA256 <file>` and compare). Files: `docs/kits/codex-desktop-pilot/pilot-runner.mjs`, `README.md`, `lib/a2a-adapters/codex-desktop.mjs`, and its imports `lib/a2a-ws.mjs`, `lib/a2a-codex-lib.mjs`.
2. Fixture server file sha256 equals `e76e186f9fca309b8cb75844566d2b40d670d77179782ccdad7a4d1d0bf527e2`.
3. Read `pilot-runner.mjs` (about 170 lines): confirm no `stdin`, no network call, one `queue` spawn through the adapter, the fixed template, the consume-before-send order.
4. Binding `codexBin` is the Desktop-bundled binary; its `--version` is listed in `acceptedVersions`.
5. Pairs file holds only pairs you issued; state file did not exist or contains no entry for the pair.
6. The pilot flag file exists only while you want the run to be possible.

## Unverified

The real `codex queue` receipt and exit behaviour, the live behaviour of the real fixture inside Codex Desktop (the receipt format is verified against the pinned fixture file, not against a live run), and whether a queued item wakes a loaded idle Desktop thread are NOT verified here. Tests (`node test/a2a-codex-desktop-pilot-runner.test.mjs`) use a fake Desktop and a fake `codex`.
