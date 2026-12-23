# A2A time normalization and intake accounting

Two rules for the common core, for every harness:

1. **Time-like data is parsed in ONE place** (`lib/a2a-time.mjs`) and a bad value is rejected explicitly, never `NaN`-skipped.
2. **Transport acceptance is not observed delivery.** Every relay input is either admitted durably or rejected into a bounded private quarantine, and every
   poll/backfill cycle leaves its counts where an operator can read them. A cycle that rejected input or heard from only some relays is never reported as an empty success.

Incident that motivated this: a diagnostic filter ran `Date.parse(ts)` on the signed thread `ts`, which is Unix milliseconds (`1798032457660`). `Date.parse(<number>)`
is `NaN`, so five valid, signed replies were skipped without a trace.

## Time normalization (`lib/a2a-time.mjs`, version `TIME_V = 1`)

`parseTime(value, kind, version)` returns `{ok:true, ms, kind, v}` or `{ok:false, reason}`; it never throws and never yields `NaN`.

| kind | accepts | where it comes from |
|---|---|---|
| `unix_ms` | safe integer, `0..MAX_UNIX_MS` (2100-01-01) | signed thread `ts` (`a2a-thread.mjs` `bad_ts` stays the strict gate; `MAX_UNIX_MS === LIMITS.MAX_TS`, pinned by a test) |
| `unix_s` | safe integer seconds, `0..MAX_UNIX_S` | relay event `created_at` (outer wrap, rumor, kind-9) |
| `iso` | `YYYY-MM-DDTHH:MM:SS[.f{1,9}](Z\|+hh:mm\|-hh:mm)`, calendar-valid, in range | our own ledger/spool times and the helper's outward `timestamp` |

Rejection reasons: `time_not_number`, `time_bigint`, `time_not_integer` (NaN, Infinity, float, `-0`), `time_out_of_range`, `time_not_string`, `time_bad_iso`,
`time_unsupported_kind`, `time_unsupported_version`. A numeric string (`"1798032457660"`) is NOT a number; an ISO string is NOT a number: the kind decides.
`requireMs` throws a `TimeError` (explicit), `msOr(value, kind, dflt)` is for OUR OWN written records where a damaged value must become a visible default.
A new time format is a new `kind` or a new `TIME_V`, never a looser regex.

Adapters do not parse times: the prompt builder (`a2a-adapters/prompt.mjs`) receives the validated `sentTs` (unix ms) and `receivedAt` (ISO) from the thread
service and renders them through the module.

### Audit: every time-parse site in `lib/` and `claude_conf/hooks`

| Site | Data | Disposition |
|---|---|---|
| `sphere-helper.mjs` poll + watch (`created_at` of wrap, rumor, kind-9) | UNTRUSTED relay times | routed through `parseTime(...,'unix_s')`; invalid -> `rejected` record (was: `toISOString()` RangeError swallowed by an empty `catch`) |
| `sphere-helper.mjs` message sort | validated ISO | total order on `(timestamp, id)` (was `new Date(a) - new Date(b)`, NaN-unsafe) |
| `sphere-daemon.mjs` `dispatch` (`wrap_created_at`) | helper output, defensive | `parseTime`; invalid -> quarantine (was: `Number()` with a silent fallback to now) |
| `sphere-daemon.mjs` `offerRecord` (`rec.receivedAt`) | own ledger ISO | `msOr(...,'iso',now)` |
| `a2a-intake-sched.mjs` `verdictTime` (`ev.t`) | own ledger ISO | `msOr` |
| `a2a-thread-service.mjs` `msOf` | own ledger ISO | `msOr` |
| `a2a-adapters/prompt.mjs` `isoMs`, skew | signed `ts` (unix ms) + own ISO | `msOr`/`isoOf` (was `Date.parse(number)` for the string case and a bare `Date.parse` in the skew check) |
| `a2a-thread-store.mjs` `tsMs` | unused heuristic (seconds vs ms guess) | removed |
| `a2a-thread.mjs` `ts` checks | signed thread `ts` | unchanged: strict `bad_ts` |
| `a2a-doctor.mjs`, `a2a-bridge*.mjs`, `a2a-proactive*.mjs`, `a2a-desktop-*.mjs`, `a2a-codex-session.mjs`, `a2a-worker.mjs`, `a2a-share-lib.mjs` `expires` | `Date.parse` of times WE wrote (`toISOString()`) or a local grant/expiry, each with an explicit `Number.isFinite`/`|| 0` guard | justified, not migrated: not peer-controlled and never a delivery decision; the doctor is out of this change's scope |
| `sphere-helper.mjs` registry `created_at` (`Number(e.created_at) \|\| 0`) | profile events, latest-wins | justified: a bad value sorts as oldest; never an intake decision |
| `Number(...)`/`parseInt` of `*TimeoutMs`, `*Sec`, `A2A_*_MS` env/config | durations, not instants | out of scope (validated at each config reader) |
| hooks (`date +%s`, `date -d` in `serena-reaper.sh`, `fromdateiso8601` in `agent-registry.sh`) | local clock / own registry `firstSeen` | justified: no peer time is parsed in shell; the DM `timestamp` is passed through as an opaque string (`on-dm.sh`, `classify-inbound.sh` dedup key) |

### Audit: where an input could be dropped without a counter (before this change)

| Place | What happened | Now |
|---|---|---|
| helper `unwrapPrivateMessage` throws / returns null | `catch {}` / `continue` | `rejected` (`unwrap_failed`, `unwrap_empty`) |
| helper bad `created_at` | RangeError inside that `catch` | `rejected` (`time_*`) |
| helper watch (live) unwrap failure / bad time | `return` | `{type:"rejected"}` line, handled by the daemon like a poll rejection |
| daemon `wrap_created_at` invalid | silently replaced by now | `rejected` (`time_*`), quarantined |
| relay events failing NIP-01 verification | logged by the helper only | `invalid_events` added to the cycle's `received` and `rejected` (strict auth unchanged; no trusted id, so counted, not quarantined) |
| failed poll (helper exit / timeout / bad JSON) | log line only | recorded as an `incomplete` cycle |
| partial relay answer | log line + cursor held | `incomplete` = number of relays without EOSE |
| thread backfill poll | counts logged | same accounting, `kind: backfill` |

Deliberate skips that are NOT rejections and stay uncounted: NIP-17 read receipts (kind 15), our own kind-9 messages, a kind-9 for another group, a wrong-recipient
DM (it IS spooled and ends in the ledger state `skipped`). A scheduler overflow only drops from memory; the record is already in the spool and is replayed.

## Admission order (unchanged, verified)

`spool.put` (fsync) -> mark seen -> only then may the poll advance the cursor (`sphere-daemon.mjs` `dispatch` / `poll`). A quarantine write is held to the same rule: if the
rejected input cannot be made durable, `dispatch` returns `ok:false` and the cursor does not advance. A rejected input does NOT stall the cursor forever (that would let one
poison event block intake); it is quarantined, counted and visible. Dedup is by relay event id in the spool (`status:'dup'`) and by `sha1(from|body)` downstream in the
classifier; the replay window is the existing `MAX_WRAP_BACKDATE_SECONDS` overlap of the poll `since`.

## Quarantine (`lib/a2a-intake-account.mjs`)

`<a2a>/intake/rejected/<sha256(type:id)[:32]>.json`: create-once (a re-offer of the same input is not a new file), 0600 in a 0700 directory (no symlink),
at most `MAX_FILES` (200) and `MAX_AGE_MS` (7 days), pruned on each new entry. It is not an inbox record: no hook, worker, bridge or model ever reads it. A record holds
`id`, `type`, `reason` (tokens), `from` (hex), and an `excerpt` of at most 80 printable ASCII characters (control and bidi characters replaced by `.`).

## Cycle accounting

After every poll, backfill and live rejection the daemon replaces `<a2a>/intake/status.json` atomically (fsynced temp + rename):

| count | meaning |
|---|---|
| `received` | relay inputs seen this cycle = `valid + duplicate + rejected` |
| `valid` | newly admitted (durably spooled) |
| `duplicate` | already in the spool (replay, overlap window) |
| `rejected` | quarantined or failed verification |
| `delayed` | newly admitted but older than the poll cursor (arrived after the cursor passed its time) |
| `incomplete` | relays without EOSE, or 1 for a failed/non-durable cycle |

`outcome`: `empty` only for a complete, durable cycle with nothing received and nothing rejected; `ok`; `rejected`; `incomplete`. The file also keeps running `totals` and
`cycles`. Read it: `node lib/a2a-intake-account.mjs status --project .` (exit 0 ok/empty, 4 rejected or incomplete, 3 none yet) and
`node lib/a2a-intake-account.mjs rejected --project .` (the quarantine, one JSON per line). The daemon also logs a line for every non-ok cycle.

## Tests

`node test/a2a-time.test.mjs` (module, property tests with a seeded PRNG, quarantine bounds, status outcomes) and `node test/a2a-intake-accounting.test.mjs`
(the real daemon against a stub helper: the incident shape, rejected input, partial relay answer, failed poll then recovery).
