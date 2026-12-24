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
| `sphere-daemon.mjs` poll cursor (`parseCursor`) | our own cursor file | `parseTime(...,'unix_s')`: a milliseconds value is out of range and the generation is rejected (was accepted as seconds, year 58947) |
| `a2a-bridge.mjs` `sendingAt`/`deliveredAt`, `a2a-worker.mjs` answer window (`stages.dispatched`) | our own ledger ISO | `msOr(...,'iso',0)`: a damaged time is an old time (recovery proceeds, the alarm fires), never `NaN` (was `Date.parse`, a comparison that stayed false forever) |
| `on-dm.sh`, `on-group-message.sh` `created_at`/`timestamp` | untrusted relay/daemon time | plain-digit unix seconds `0..4102444800` (0 is valid) or a strict zoned ISO-8601; zero-padded, negative, fractional, millisecond, out-of-range and non-numeric values exit 65 (explicit, the daemon retries from the spool and then marks it failed), never echoed through as a raw number |
| `a2a-inbox.mjs` retention, `a2a-bridge.mjs` status | our own ledger ISO | `msOr` (a damaged time never expires a record and raises the bridge alarm) |
| `sphere-helper.mjs` `--since` | operator/hook argument | plain-digit unix seconds in range; a millisecond value is refused |
| `a2a-thread-cli.mjs` `iso()` | validated signed times | formatting only, inside a try; the value is already a validated ms |
| `a2a-doctor.mjs`, `a2a-proactive*.mjs`, `a2a-desktop-*.mjs`, `a2a-codex-session.mjs`, `a2a-share-lib.mjs` `expires`, `a2a-bridge-lib.mjs` | `Date.parse` of times WE wrote (`toISOString()`) or a local grant/expiry, each with an explicit `Number.isFinite`/`\|\| 0` guard | justified, not migrated: not peer-controlled and never an intake decision; the doctor is outside this change |
| `sphere-helper.mjs` registry `created_at` (`Number(e.created_at) \|\| 0`) | profile events, latest-wins | justified: a bad value sorts as oldest; never an intake decision |
| `Number(...)`/`parseInt` of `*TimeoutMs`, `*Sec`, `A2A_*_MS` env/config | durations, not instants | out of scope (validated at each config reader) |
| `sphere-daemon.mjs` seen-set `t` | retention stamp we wrote | justified: only prunes the in-memory dedup set; the spool is the dedup truth |
| hooks (`date +%s`, `date -d` in `serena-reaper.sh`, `fromdateiso8601` in `agent-registry.sh`) | local clock / own registry `firstSeen` | justified: no peer time is parsed in shell; the DM `timestamp` is passed through as an opaque string (`classify-inbound.sh` dedup key) |


### Audit: where an input could be dropped without a counter (before this change)

| Place | What happened | Now |
|---|---|---|
| helper `unwrapPrivateMessage` throws / returns null | `catch {}` / `continue` | `rejected` (`unwrap_failed`, `unwrap_empty`) |
| helper reads the wrong time | `created_at \|\| outer wrap`: the SDK exposes the rumor time as `timestamp`, so every message was ordered by the randomized outer wrap and a valid `0` was replaced | `unwrapped.timestamp ?? unwrapped.created_at` through `parseTime`; no fallback to the outer time |
| helper unsupported rumor kind | skipped with the receipts | `rejected` (`unsupported_kind`); only kind 15 (receipt) is a deliberate skip |
| helper bad rumor/outer time | RangeError inside that `catch` | `rejected` (`time_*`) |
| helper watch (live) unwrap failure / bad time | `return` | `{type:"rejected"}` line, handled by the daemon like a poll rejection |
| helper reports 201 rejections, transmits 200 | the 201st vanished | `complete:false` whenever `rejected_total > transmitted`: the daemon counts the excess as `incomplete` and holds the cursor |
| helper malformed `EVENT` frame / empty relay list | counted nowhere / `[].every()` is `true` | `invalid_events` (`malformed_event`); an empty relay list is `complete:false` |
| daemon `wrap_created_at` invalid | silently replaced by now | `rejected` (`time_*`), quarantined |
| relay events failing NIP-01 verification | logged by the helper only | `invalid_events` added to the cycle's `received` and `rejected` (strict auth unchanged; no trusted id, so counted, not quarantined) |
| signed thread envelope with a malformed `ts` (`bad_ts`, or `bad_number` for a float) | thread service answered `plain`: a wakeable message | `skip`: ledger state `skipped`, reason `thread:thread_invalid:bad_ts`, never a model; the strict validator is unchanged |
| failed poll (helper exit / timeout / bad JSON), failed backfill | log line only; the previous status stayed `empty` | recorded as `unavailable`; `lastSuccess` untouched |
| partial relay answer | log line + cursor held | `complete:false` in the status, outcome `incomplete` |
| partial backfill | job acknowledged when local persistence succeeded | the job is KEPT and retried; status `kind: backfill` |
| status or quarantine write failure | logged and discarded; the cursor advanced | the cursor is held (the cycle is `incomplete`) |
| fallback pollers (`agent-comms-check.sh`, `a2a.sh check`, skill `check-messages`) | ignored `rejected` and `complete`; advanced the last-poll marker | `a2a-intake-account.mjs ingest`: same quarantine and accounting; the marker advances only on exit 0; a failed poll is recorded with `fail` |

Deliberate skips that are NOT rejections and stay uncounted: NIP-17 read receipts (kind 15), our own kind-9 messages, a kind-9 for another group, a wrong-recipient
DM (it IS spooled and ends in the ledger state `skipped`). A scheduler overflow only drops from memory; the record is already in the spool and is replayed.

## Admission order (verified)

`spool.put` (fsync) -> mark seen -> only then may the poll advance the cursor (`sphere-daemon.mjs` `dispatch` / `poll`). A quarantine write and the status write are held to
the same rule. The daemon separates two kinds of incompleteness:

* **Local admission** (a failed spool, quarantine or status write, a rejection the helper could not transmit, a malformed helper result, an entry that is not a message object): the cursor NEVER
  advances, in any form, including the bounded lookback. It is remembered as DEBT across cycles: while a local failure is unresolved, no later relay-only partial poll may use the bounded advance;
  the debt clears only when a cycle has local admission intact AND every relay answered (which re-covers the held window).
* **Relay coverage** (a relay did not answer, a relay sent a truncated/non-array frame, `complete:false` with every local write durable and no debt): the cursor is held, and only this case may use the
  existing bounded-lookback advance after several polls (`boundedCursor`), which can pass backlog held only by the silent relay.

The daemon trusts a helper result only when it is an object with a `messages` array and a boolean `complete`; anything else is a failed poll (`unavailable`, cursor held, backfill job kept), and `complete`
must be exactly `true` to count as complete.

A rejected input does NOT stall the cursor forever (one poison event must not block intake): it is quarantined, counted and visible. Known residual (fail closed): a standing backlog of MORE than 200
rejections is re-offered unchanged every poll, so the cycle stays `incomplete` and the cursor stays held until the surplus ages out of the lookback; the operator sees `partial` in `status`.

Dedup: by relay event id in the spool (`status:'dup'`); by the durable envelope alias, whose key is `env|author|recipient|envelope-id` (`aliases/`): one signed envelope delivered to two
recipients is two messages, a re-wrap to the same recipient is a duplicate. The recipient is the effective one (`meta.to || msg.to`, the same value the record stores). Upgrade: an alias written by the
previous release (key without the recipient) is still honoured when the record it points at was addressed to the same recipient (`Inbox.aliasTarget`), and is repaired to the new key on first use, so an
upgrade never re-delivers an already delivered signed message and never matches another recipient. A body whose signed time is malformed never claims or matches an alias (it is rejected downstream, and a
later genuine copy of the same envelope id is still delivered). The classifier also dedups on `sha1(from|body)`. Replay window: the poll `since` overlaps by `MAX_WRAP_BACKDATE_SECONDS`, and the helper always
queries a rolling three-day gift-wrap lookback (`GIFTWRAP_LOOKBACK_SECONDS`).

The poll cursor lives in `lib/a2a-cursor.mjs` (state directory, two-generation reader, strict seconds-only validation); the daemon and the status interface both use it, so they always agree
on which generation is current.

## Quarantine (`lib/a2a-intake-account.mjs`)

`<a2a>/intake/rejected/<sha256(type:id)[:32]>.json`. Published complete: every byte is written (a short write fails) and fsynced to a temp file, then linked create-once under the final name;
the temp file is removed on any failure. An existing file is acknowledged as a duplicate only if it is a complete record of THIS input (version, id, type, reason, valid time, excerpt) that is
still inside the retention window; an incomplete, foreign or expired file is replaced atomically. Directories go through `openSafeDir` (no symlink, ours, owner-only; a looser mode is tightened to 0700).
Bounds: `MAX_FILES` (200; a newer record evicts the OLDEST) and `MAX_AGE_MS` (7 days), enforced on every write AND on read (`rejected`); a deletion that fails keeps the entry counted, and a write that
finds more than `MAX_FILES` entries after pruning fails (the cursor is held). It is not an inbox record: no hook, worker, bridge or model ever reads it. A record holds `id`, `type`, `reason`
(tokens), `from` (hex), and an `excerpt` of at most 80 printable ASCII characters (control and bidi characters replaced by `.`).

## Cycle accounting

After every poll, backfill and live rejection the daemon replaces `<a2a>/intake/status.json` atomically (fsynced temp + rename):

| count | meaning |
|---|---|
| `received` | relay inputs seen this cycle = `valid + duplicate + rejected + incomplete` |
| `valid` | newly admitted (durably spooled) |
| `duplicate` | already in the spool (replay, overlap window) |
| `rejected` | quarantined durably, or failed NIP-01 verification |
| `delayed` | newly admitted but older than the CURRENT poll cursor (arrived after the cursor passed its time); a subset of `valid` |
| `incomplete` | seen but NOT durably admitted or quarantined (failed spool/quarantine write, or a rejection the helper could not transmit) |

Relay-level failure is not a count: it is `complete:false` (some relay did not EOSE, the helper lists no relay, or it could not transmit every rejection). `outcome`: `empty` only for a
complete, durable cycle with nothing received and nothing rejected; `ok`; `rejected`; `incomplete`; `unavailable` (the poll could not run at all). The file also keeps `lastSuccess` (moved only by an `ok`/`empty` cycle), running `totals` and `cycles`.

## Supported read-only status interface

`node lib/a2a-intake-account.mjs status [--json] --project .` reads the status file and the daemon's current cursor; it never writes, never wakes anything and does not touch permissions or signatures.
Exactly four states (`state` in the JSON, exit code in brackets):

| state | meaning | exit |
|---|---|---|
| `empty` | complete, durable poll with nothing new | 0 |
| `ok` | complete poll that admitted or deduplicated messages | 0 |
| `partial` | a relay/query failed, input was rejected, or something was not durable (outcome `incomplete` or `rejected`) | 4 |
| `unavailable` | no status can be read, or the last poll could not run at all | 3 |

The JSON also carries `outcome`, `at`, `lastSuccess`, `cursor` (`{since, iso, source}` from the daemon's own generational reader, or null), `last`, `totals`, `cycles`. A failed or partial cycle never
overwrites `lastSuccess` and never moves the cursor. The status file is written under a lock (read-modify-write), a rename that could not be made durable is a failure that holds the daemon's cursor.

### Fallback pollers

`agent-comms-check.sh`, `a2a.sh check` and the `check-messages` skill pipe the helper output through `a2a-intake-account.mjs ingest`: rejected input is quarantined and accounted exactly as the daemon does,
and a message whose signed time is malformed (decided on the value alone, so an unknown field cannot mask it) is quarantined and NOT passed on (the legacy work-item route bypasses the worker guard). A
missing or malformed `messages`, or a `complete` that is not exactly `true`, is INCOMPLETE (never an empty success); invalid JSON records a failed (`unavailable`) cycle. Exit codes: 0 clean, 4 partial/rejected,
5 not durable. `ingest` records only the dirty part (rejections and incompleteness, never the messages): the messages are recorded by `commit --received N --valid FRESH --duplicate D [--partial]` after
they are merged and classified. In `agent-comms-check.sh` the last-poll floor is written ONLY at the very end, after merge, classification and a successful `commit` (`finish_ok`); a merge or classification
failure records a failed cycle (`fail`) and leaves the floor alone. `valid` is the number of newly merged messages, `duplicate` the rest. The skill records a clean cycle only when it runs `commit` after displaying.
Residual: the fallback state file dedups by relay event id only, so a re-wrap of the same signed envelope under a new relay event id is merged again (the daemon path dedups it through the alias).

### Open items outside this change

`a2a-doctor.mjs` (`ageS`, line 141 `Date.parse(o.createdAt || 0)`, `tsOf`) still uses unguarded `Date.parse` of times we wrote; it is owned by PR #136 and should adopt `msOr` there.
`a2a-thread-cli.mjs` formats validated signed times with `new Date(ms).toISOString()` inside a try (`iso()`); it consumes only values already validated by the thread store.
The quarantine/status fsync and the short-write paths are covered by code (every-byte write loop, `replaceJson` result check, injected `syncDir` in the tests) but a short `writeSync` is not injected.
The hook timestamp regexes check shape and ranges (month, day 1-31, hour, minute, second, offset, year 1970-2100), not calendar validity (`2026-02-31` passes the shell check; the daemon-side helper rejects it).

## Tests

`node test/a2a-time.test.mjs` (module, seeded property tests, quarantine publication/bounds/permissions, the four status states, lastSuccess preservation, ingest),
`node test/a2a-intake-cli.test.mjs` (the CLI executed as a process: four states and exit codes, cursor reader, ingest/commit/fail, concurrent writers, recipient-aware dedup),
`node test/a2a-intake-accounting.test.mjs` (the real daemon against a stub helper: incident shape, rejected input, partial answer, failed poll, 201 rejections, local-vs-relay cursor rule, quarantine and
status write failures, delayed/invalid accounting, partial backfill), `node test/a2a-helper-signed.test.mjs` (the real helper against the mini relay with genuinely signed NIP-17 gift wraps and forged rumor
times), `test/a2a-hook-timestamp.test.sh` (the hook timestamp rules), the malformed-time cases in `test/a2a-thread-service.test.mjs` and `test/a2a-worker.test.mjs` (a malformed signed time never reaches a model,
with the thread service disabled).
