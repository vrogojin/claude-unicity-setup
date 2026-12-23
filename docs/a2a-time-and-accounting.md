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
| `on-dm.sh`, `on-group-message.sh` numeric `created_at` | untrusted relay/daemon time | unix seconds `0..4102444800` only; anything else exits 65 (explicit, the daemon retries from the spool and then marks it failed), never echoed through as a raw number |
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
the same rule: if either cannot be made durable the cursor does not advance. A rejected input does NOT stall the cursor forever (that would let one poison event block
intake); it is quarantined, counted and visible. The one exception is a cycle with more rejections than the quarantine budget (200): the helper reports it incomplete and the cursor is held
(bounded relay-incomplete lookback rules then apply).

Dedup: by relay event id in the spool (`status:'dup'`); by the durable envelope alias `env|author|mid` (`aliases/`), which records the recipient: a re-wrap addressed to
another recipient is not a duplicate of the first; and by `sha1(from|body)` in the classifier. Replay window: the poll `since` overlaps by `MAX_WRAP_BACKDATE_SECONDS`, and the
helper always queries a rolling three-day gift-wrap lookback (`GIFTWRAP_LOOKBACK_SECONDS`).

## Quarantine (`lib/a2a-intake-account.mjs`)

`<a2a>/intake/rejected/<sha256(type:id)[:32]>.json`. Published complete: an fsynced temp file is linked create-once under the final name, so a crash or `ENOSPC` never leaves a
partial record there; an existing file is acknowledged as a duplicate only after it parses as this input's record, otherwise it is replaced atomically. Directories go through
`openSafeDir` (no symlink, ours, owner-only; a looser mode is tightened to 0700). At most `MAX_FILES` (200) and `MAX_AGE_MS` (7 days), pruned on every write AND on read (`rejected`);
a prune that cannot delete leaves the entries counted and an over-budget quarantine refuses the write (the cursor is held). It is not an inbox record: no hook, worker, bridge or model ever
reads it. A record holds `id`, `type`, `reason` (tokens), `from` (hex), and an `excerpt` of at most 80 printable ASCII characters (control and bidi characters replaced by `.`).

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

The JSON also carries `outcome`, `at`, `lastSuccess`, `cursor` (`{since, iso}` read from the daemon's `poll-cursor.json`, or null), `last`, `totals`, `cycles`. A failed or partial cycle never overwrites
`lastSuccess` and never moves the cursor (the daemon holds it); `a2a-intake-account.mjs fail` records a failed fallback poll. The fallback pollers use the same vocabulary: `ingest` quarantines and
accounts rejected input, prints the messages without the rejected records plus `state`, and exits 0/4/5; `agent-comms-check.sh` advances its last-poll floor only on 0, and `a2a.sh check` reports
`state=partial|unavailable` instead of "0 messages".

## Tests

`node test/a2a-time.test.mjs` (module, seeded property tests, quarantine publication/bounds/permissions, the four status states, lastSuccess preservation, ingest), `node test/a2a-intake-accounting.test.mjs`
(the real daemon against a stub helper: the incident shape, rejected input, partial answer, failed poll, 201 rejections, quarantine and status write failures, delayed/invalid accounting, partial backfill),
`node test/a2a-helper-signed.test.mjs` (the real helper against the mini relay with genuinely signed NIP-17 gift wraps and forged rumor times) and the bad_ts case in `test/a2a-thread-service.test.mjs`.
