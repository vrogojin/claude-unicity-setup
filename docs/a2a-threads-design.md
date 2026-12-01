# A2A threads — ordered, causally-delivered conversations (design v2)

Status: IMPLEMENTED (design v2) — see a2a-threads.md for the user/operator guide
Revised after independent reviews by Fable 5.2 and Astra (gpt-6-astra); findings are folded in (see §12). Builds on the durable inbox/worker
([`a2a-wake.md`](a2a-wake.md)) and the bridge ([`a2a-bridge.md`](a2a-bridge.md)).
Operator decisions: **multi-party from day one**; **hold → recover → deliver flagged after a timeout**; **backward compatible, opt-in**; Nostr transport and the default-deny authorization model unchanged.

## 1. Problem and non-goals
Relays drop, delay and replay events; NIP-59 randomises timestamps ≤ 2 days; replies cross. A recipient cannot tell whether an earlier message was skipped, duplicated or re-ordered.
We add, per conversation (**thread**): id + topic, an explicit causal DAG (branches and merges), timestamps, missing-message detection and recovery from the relay and from participants.
Non-goals: total order (concurrent branches and different threads are unordered); confidentiality beyond NIP-17/59; Byzantine consensus; trusted clocks; deniability (signatures are a deliberate trade, §9).

## 2. State of the art (condensed; references in `a2a-threads.md`)
Official A2A: `contextId` groups, `messageId` creator-assigned, `referenceTaskIds` task-level and advisory, **no message timestamp, no parent pointer, ordering only per stream**, binary `role` (no multi-party), history "not a reliable delivery mechanism"; extensions are versioned by URI.
Nostr: NIP-10 single `reply` parent; NIP-17 rooms = participant set, no thread id; NIP-59 randomises wrap/seal time ⇒ only the unsigned rumor time is real; no adopted threading/ordering NIP.
Prior art copied: Matrix (content-hash ids, `prev_events` = sender frontier, range backfill with limits, timestamps only as tie-break), RFC 5256 (placeholders for missing parents, loop refusal), causal-broadcast buffers. ⇒ our DAG is *additional* to A2A (profile extension), new design for NIP-17.

## 3. Wire format (`a2a-thread/1`, backward-compatible superset of `a2a:1`)

```jsonc
{ "a2a": 1, "kind": "a2a.message",               // a2a.message | a2a.reply | a2a.thread.merge
  "id": "<mid>", "correlationId": "<tid>", "inReplyTo": "<re>",   // LEGACY LABELS: must equal the values derived from the header (else rejected)
  "receipts": true, "text": "…",
  "thread": { "v": 1, "tid": "<64hex>", "author": "<64hex>",
              "topic": "≤120 printable chars",           // genesis only
              "participants": ["<64hex>", …],           // genesis only; sorted, unique, 2..8, includes author
              "to": ["<64hex>", …],                     // addressees (subset of participants minus author); others get CONTEXT only
              "parents": ["<mid>", …],                  // non-genesis: 1..16 distinct (sender frontier incl. own last message)
              "re": "<mid>",                            // optional reply target: must be a parent or an ancestor of the parents
              "skill": "capability-name",               // optional, [A-Za-z0-9._-]{1,64}
              "ts": 1764500000123,                      // sender wall-clock ms, a CLAIM; integer 0..4102444800000
              "sig": "<128 hex>" } }                    // BIP-340 Schnorr by `author` over the mid bytes
```
Control kinds (never wake a model, handled by the thread service): `a2a.thread.sync` `{rid, tid, heads[≤16], want[≤32], cursor?}` and `a2a.thread.batch` `{rid, tid, messages[envelope…], part, of, cursor?}`.

### 3.1 Strictness (one schema for verification, classification and prompting)
Thread envelopes are parsed with a **strict JSON reader**: duplicate keys, lone surrogates, non-integer/out-of-range numbers, unknown keys outside `{a2a,kind,id,correlationId,inReplyTo,receipts,text,thread}` / the thread key set above, uppercase or odd-length hex, and alias fields the classifier accepts for legacy envelopes (`capability`, `skillId`, `method`, `message`, `task`) are all **rejected**. `correlationId` must equal `tid`, `inReplyTo` must equal `re` (or `""`/absent when no `re`), `id` must equal the recomputed `mid`. Size limits are by serialized UTF-8 bytes: envelope ≤ 30 000, `text` ≤ 16 000 chars, batch DM ≤ 34 000 (batch entries are envelope objects, so one maximum envelope always fits one batch). These are derived from the **measured** NIP-17 ceiling, not from the NIP-44 plaintext cap: a body is gift-wrapped twice (message → seal → wrap; the outer layer encrypts the seal's base64, ≈ 1.33× larger) and the SDK wraps a DM body iff `bytes(JSON.stringify(body)) ≤ 40 684` (the body is JSON-escaped once into the rumor; NIP-44 pads the rumor to 40 960 and the next padding step, 49 152, overflows 65 535 after base64). Because quote/backslash-heavy text doubles under that escaping, the sender additionally enforces `bytes(JSON.stringify(json)) ≤ 37 000` per envelope and `≤ 38 000` per batch (`LIMITS.MAX_ENVELOPE_WIRE` / `MAX_BATCH_WIRE`, ≥ 2.6 KB margin); the server packs batches by both raw and escaped size. Tests wrap the largest legal envelopes and batches with the real SDK (skipped when it is absent) and pin the analytic model (`test/fixtures/nip17-wrap.mjs`).

### 3.2 Message identity (canonical commit — no JSON canonicalisation involved)
`commit` = these ASCII lines joined by `\n` (trailing `\n`), all hex lowercase:
```
a2a-thread/1
author:<64hex>
kind:<kind>
tid:<64hex | "genesis">
topic:<hex of the UTF-8 bytes | empty>
participants:<comma-joined sorted hex | empty>
to:<comma-joined sorted hex | empty>
parents:<comma-joined sorted hex | empty>
re:<64hex | empty>
ts:<decimal>
skill:<name | empty>
receipts:<0|1>
text:<sha256 hex of the UTF-8 bytes of text>
```
`mid = sha256hex(commit)`. Genesis ⇔ `tid` absent/`"genesis"` ∧ `parents` empty; its `tid` (in the envelope) must equal its own `mid`. Test vectors are published in `test/fixtures/a2a-thread-vectors.json` and re-derived by an independent Python implementation in the test suite.
`sig = schnorr_sign(mid, author_private_key)`; verification uses `author` from the header. `author` must equal the transport-authenticated sender for **direct** deliveries; recovered/forwarded copies are accepted on `sig` alone. Dedup by `mid` runs **before** signature verification.

### 3.3 Timestamps
`ts` is a claim: display and tie-break `(ts, mid)` only; never causality, security or recovery windows. Receivers also record `receivedAt`. No skew flags in v1.

## 4. Local authorization binding (default-deny preserved)
* A thread is **fully bound** locally iff every participant is an authorized peer in the registry with `chat`. Otherwise it is **restricted**: messages are stored and shown, the gate never holds on parents authored by unauthorized participants (they resolve as `opaque:unauthorized`), we **never send to, or serve, an unauthorized participant**, and the prompt flags `unauthorized_participants`. Authorization is re-checked per recipient at send and serve time and per delivery.
* **Recovered/forwarded messages go through the existing classifier**: each verified batch entry is injected into the spool as a synthetic message (`id = mid`, `from = author`, `route = thread-recovery`) and flows through `on-dm.sh → classify-inbound.sh` (authorization, SIF, capability, destructive-cap exclusion) like any live DM; the later arrival of the same message by relay collapses by alias. A message the classifier rejects/quarantines is a resolved-**opaque** node: it satisfies the gate (flagged), is never re-requested, never delivered. There is no second inbox.
* Control kinds are accepted only from authorized peers who are participants of the named thread, taken from the transport sender (never from a field).

## 5. Receiver semantics (the thread service, runs in the worker)

**Single source of truth for delivery = the ledger.** The thread store holds structure and provenance; "delivered" is derived from the ledger record of that mid (alias `env|author|mid`): `delivered` ⇔ state ∈ {dispatched, started, finished, reply_queued, replied, ambiguous, needs_approval, failed-after-dispatch, **context_only**}; `opaque` ⇔ state ∈ {skipped, denied, quarantined, review, loop_suppressed} or unauthorized author; our own messages are `delivered`. No cross-store write ordering to get wrong.

1. **Validate** (cheap first, all limits): dedup by `mid`; strict parse; recompute `mid`; `sig`; author ∈ participants (genesis known) ; `tid` consistency; parents ≤ 16 distinct; `re` rule; genesis `participants` 2..8 ∋ author. Invalid thread header ⇒ the message is delivered once as a **plain message with flag `thread_invalid:<reason>`** (equals legacy behaviour; no thread context is attached; per-peer rate-limited ≥ 10/min then dropped); invalid control messages are dropped and counted.
2. **Gate** `admit(record)` (non-blocking; evaluated on every drain pass for queued thread records): `deliver` (all parents delivered/opaque, or declared lost), `context` (see §6), or `hold` (sets `nextAttemptAt = earliest placeholder deadline`; the drain loop already skips records whose time has not come — no spin). A missing parent becomes a **placeholder** `{mid, firstReferencedAt, citedBy}`. **The timer lives on the placeholder, not the message:** after `gapTimeoutSec` (default 120, deadline persisted) the placeholder is *declared lost*; every message citing it is delivered immediately with `gap:{missing:[…], lost:true}` and gap flags **propagate to descendants** (`inheritedGap`). Per-author budget: ≤ 8 distinct unresolved placeholders attributable to one author; beyond that, citing messages deliver immediately flagged `gap_budget` (a peer citing fabricated parents cannot stall a thread).
3. **Late arrival**: when a lost placeholder's content arrives (and passes the classifier) it is a normal record; it wakes only if addressed to us ∧ we have not already answered a descendant ∧ not catch-up; the prompt says so ("late arrival — you may already have replied downstream"). Delivery history is append-only; the *thread view* (`a2a-thread show`) is the reconstructed DAG.
4. **Head semantics**: heads = messages with no known children, including gap-delivered ones; placeholders are never heads.
5. **Equivocation** (v1): no per-author sequence. Two causally-concurrent messages by one author are valid branches; nothing is flagged. (v2 candidate: signed per-author sequence + portable proofs.)
6. **Expiry never tombstones a mid**: held records stay durable in the spool; a later valid copy is always accepted. Retention follows `A2A_RETENTION_DAYS` (content redacted, headers/mids kept for dedup and the skeleton).

## 6. Wake policy (no N² storms)
* `to` is committed by the author. Only **addressees** wake their harness; other recipients store the message as **context** (ledger `context_only`) and see it in the thread block of their next wake.
* Defaults: genesis `to` = `--to`; `--cc` participants are context-only. A worker's reply to X has `to = [author(X)]`; everyone else receives it as context. Terminal `a2a.reply` handling is unchanged (no reply to a reply).
* **Catch-up / supersession**: **age is NOT a criterion** (a worker that was down for hours must still answer what it missed). On delivery a message addressed to me becomes `context_only` when (a) it already has a *delivered descendant* (flag `catch_up`), or (b) it has a descendant that is *also addressed to me and still queued/held* (flag `superseded`). For (b) the service first ingests every other queued, classified record of the thread (validated exactly like an admit, no change to their ledger state) so the graph is complete; the newest addressed head then wakes once and its prompt carries the earlier messages as context. N addressed messages queued during an outage therefore wake the model once, not N times; siblings on different branches are unaffected (two independent branches wake twice); a descendant not addressed to me never supersedes.
* `a2a.thread.merge` (empty text, `to=[]`) is created by the sender only when its frontier exceeds 16 heads; it is context-only for everyone.

## 7. Sending and fan-out (durable, idempotent, per recipient)
* Under a cross-process lock `withLock("thread-<tid>")`: read the frontier, build the message (`parents` = frontier ∪ own last message; ≤ 16 else merge first), sign, persist **message + recipient manifest** atomically (`threads/<tid>/msgs/<mid>.json`, `threads/<tid>/out/<mid>.json`), then release. `a2a-send` and the worker both use this path.
* Delivery records are keyed `sha256(mid|recipient)[:32]` in the existing outbox/outbound ledger (identical bytes per recipient, independent retries, independent relay-ack/receipt/processing state). Receipts are matched by recomputing that key from `(inReplyTo, from)`. Recipients must be authorized and (multi-party) thread-capable at send time.
* **Reply idempotency**: before emitting a reply for inbound X the worker pins the **signed reply** in `threads/<tid>/replies/<X>.json` (create-once). Crash/recover re-sends the pinned bytes — same `mid`, never a second different reply.
* **Reliability by the sender, not periodic gossip**: if no receipt arrives for a thread-capable recipient within `receiptWaitSec` (default 90) after relay acceptance, resend the identical bytes (backoff 90/300/900 s, ≤ 3). This covers "all initial deliveries lost" and **tail loss** (nothing newer exists to reference the lost message).
* Offline participant for days: pending recipients are retried by the above and by `a2a-thread resend`; on return it syncs on demand (§8). Doctor lists undelivered (mid, recipient) pairs.

## 8. Recovery (on demand only; bounded; no periodic anti-entropy)
Triggers: a placeholder parent, an unknown genesis, a `re` we cannot place. Per thread: ≤ 5 rounds per placeholder set, per-(tid, mid, peer) negative cache 10 min, jitter, sequential peers.
1. Ask **the sender of the citing message first** (it cited the parent), then other participants one at a time: `a2a.thread.sync{rid, tid, heads, want}`. The responder returns the **causal closure of `want` and of everything it has that is not an ancestor of the requester's `heads`, oldest first**, paginated into ≤ 34 000-byte `a2a.thread.batch` DMs (`part/of`, `cursor` for the next request) — range sync, so a deep chain converges in a few round trips.
2. **Relay deep backfill is the expensive fallback** (after ≥ 15 s unresolved): request the daemon (`threads/backfill-request.json {since}`) to poll `[oldest known receivedAt − 3 days, now]` (covers NIP-59 skew), ≥ 30 s apart, ≤ 7 days; documented coverage limit.
3. Batch entries are verified (`sig`) and injected through the classifier (§4); entries failing validation count against the responder (3 strikes ⇒ ignored 1 h).
* **Serving rules**: requester = transport sender; must be an authorized participant of the thread and we a participant; only that thread's messages; ≤ 5 batch DMs per request; 1 request / 10 s per (requester, tid), 20 / min global; **recovery of long threads**: a response of up to 5 parts is ingested part by part; each part verifies at most `maxBatchEntriesPerCall` (32) new entries and the per-peer verification budget may drop more — dropped entries count as *deferred*, and the requester sends **one** follow-up per response (cursor = the earliest deferred point across all parts; a follow-up also carries the current wants and is never sent in the same tick as a placeholder sync to the same peer, since the responder serves one request per (requester, tid) per 10 s; an unanswered follow-up is retried ≤ 3×). The follow-up budget is a time window (20 per 10 min per (tid, peer)) that resets whenever a follow-up made progress (new messages stored), not a lifetime counter; unauthorized/unknown/redacted/nothing-to-send ⇒ **no response at all** (no oracle, no forced DM); never wakes a model; heads advertised only for the thread concerned.

## 9. Security notes
Transport authenticates `author` for direct deliveries; `sig` authenticates forwarded copies and removes NIP-17 deniability for thread messages (explicit trade for multi-party recovery). Replay across threads is impossible (`tid` in the commit); transplanting a parent from another thread is rejected when its content is known (`parent.tid != tid`). Membership is **immutable in v1** (to add someone, start a new thread; `related` links are v2). Bounds: parents ≤ 16, participants ≤ 8, topic ≤ 120, placeholders ≤ 64/thread, unresolved genesis ids ≤ 32/peer, threads ≤ 200/peer, new threads ≤ 20/peer/hour, per-peer invalid-header rate, thread store ≤ 64 MB total (per-peer ≤ 8 MB); overflow is a visible, rate-limited flag with a durable outcome, never a crash.

## 10. Integration map
`classify-inbound.sh` (sole authz decider): additionally routes `a2a.thread.sync|batch` as control kinds (authorized peers only) — nothing else changes. Worker: `admit()` in `_drain` (no spin; held records excluded from "stalled" in the doctor and treated like `queued` by `rollbackToManual`), independent thread timer + control chain (not blocked by a long harness turn), thread-aware reply/fan-out, accurate multi-party prompts. Prompt: thread block (topic, participants as short labels, parents, flags, last K=8 delivered excerpts, fenced). Daemon: backfill-request marker. CLI `a2a-thread.mjs {show|list|gaps|resend|peer}`; `a2a-send.mjs --new-thread --topic T --to a,b [--cc c] | --thread TID [--reply-to M]`. Config `a2a-wake.json` → `"thread": {"enabled": true, "gapTimeoutSec": 120, "catchUpSec": 3600, "receiptWaitSec": 90, "contextMessages": 8}` (default **off** ⇒ today's behaviour byte-for-byte).
Store `.claude/agent/a2a/threads/<tid>/{thread.json, msgs/, out/, replies/, placeholders.json}` plus `threads/peers.json` (capability: a peer is **thread-capable** once it sent a valid thread header, or via `a2a-thread peer --capable`). Multi-party genesis requires all participants capable; 2-party may start with an unknown/legacy peer (header ignored by it; its thread-less replies attach as local *legacy-reply annotations*, never DAG nodes, never forwarded). Control kinds are only ever sent to capable peers.

## 11. Module contracts (frozen interfaces)
* `lib/a2a-thread-crypto.mjs` — zero-dependency: `sha256hex(strOrBytes)`, `pubkeyXOnly(privHex)`, `schnorrSign(msgHex32, privHex32) -> sigHex128` (BIP-340, deterministic aux), `schnorrVerify(sigHex128, msgHex32, pubXHex) -> boolean`. Verified against fixtures produced by an independent implementation (@noble/curves).
* `lib/a2a-thread.mjs` — pure: `strictParse(text)`, `commitOf(fields)`, `midOf(fields)`, `buildMessage({privHex, kind, tid, topic, participants, to, parents, re, skill, ts, text, receipts})`, `validateEnvelope(envObj, {transportSender?, now})` → `{ok, msg}`|`{ok:false, reason}`, `class ThreadGraph` (add/dedup, placeholders, heads, ancestry, closure(want, requesterHeads), topo order, parent-outcome hooks), limits constants.
* `lib/a2a-thread-store.mjs` — fs persistence, per-thread lock, atomic create-once files, budgets.
* `lib/a2a-thread-service.mjs` — admit/gate, wake policy, timers, recovery, serving, batch ingestion, resend, context building (all I/O injected for tests).

## 12. Review findings → disposition
Folded in: forwarded-author authorization via the classifier; explicit signed `author` + strict schema + derived legacy labels; precise commit format and vectors; gap propagation and late-arrival semantics; non-spinning gate with independent timers; frontier ≤ 16 + merge message; per-(mid, recipient) outbox + reply pinning; cross-process lock; range sync + cursor; on-demand jittered recovery only; per-placeholder timers and budgets; wake policy and catch-up; size limits under the NIP-44 ceiling; capability gating for control kinds and multi-party; registry binding of participants (restricted threads); ledger as single delivery truth; no mid tombstones on expiry; real crypto in hermetic tests via a dependency-free BIP-340. Deferred to v2: per-author sequence/equivocation proofs, receipt-piggybacked heads, periodic anti-entropy, timestamp skew flags, A2A wire profile publication, membership changes, `related` thread links.

## 13. Test strategy (what "done" means)
Crypto: fixtures from @noble + independent Python commit vectors (CI-hermetic, real signatures). Core: unit + property tests under adversarial senders (fabricated/wrong-thread parents, forks, duplicate keys, lone surrogates, oversize, uppercase hex, alias fields, unsigned-field mutation); conditional properties (stored DAG converges; delivery order is causal *or flagged*). Service with injected clock/transport: hold/recover/lost/late/gap-propagation/budget/backlog-newest-first/15-head frontier/merge; restricted threads; revoked author forwarded by an authorized peer; SIF-quarantined parent recovered by batch; wake counts for N=8 (no storms); catch-up. Persistence: crash injection between store and ledger, reply idempotency under `recover()`, hold deadline across restart, cross-process race (`a2a-send` vs worker). Real relay (mini-relay, drop events): recovered by sync from the author, by a third participant, by deep backfill; all-initial-lost recovered by resend; size at the limit; legacy interop in both directions (no control kinds to legacy peers). Emulated-macOS CI run.

## Addendum: delta-review hardening (second fix pass)

* **heal()** repairs half-created own messages after a crash. It is a *sliced* walk bounded by `healBudgetMs` (≈ 50 ms per call, resumed on the next tick): done manifests are skipped by one `stat()` unless changed since the previous pass; manifests with outstanding recipients get cheap checks only (message file present, every outstanding recipient's outbox file present) and the full `validateEnvelope` + signature check runs only when a repair is actually needed. Reply pins are examined when newer than the previous pass (all on the first pass after a restart).
* **Aborted creations are never healed.** `_persistOwn` writes the manifest first so a crash is recoverable. An *ordinary in-process exception* after that write (ENOSPC, meta conflict, budget) makes `createMessage` throw — the CLI tells the user it failed — and the manifest (plus any merge manifests created by the same call) is marked `aborted`: outbox records are held (`message_aborted`), the stored message is discarded, and heal skips it. Only a real crash (no abort marker) is healed. Pinned replies are exempt (they are retried by design).
* **Recipient state `held`** (send-time authorization refusal) counts as *done* for `pendingRecipients`, retention (`redactOld`) and heal, so it no longer blocks retention or is rechecked every tick; an explicit CLI resend re-arms it (`markRecipient(..., 'pending')`) once the recipient is authorized again. `stats().heldRecipients` reports them.
* The mid → tid index remembers the file's inode with its offset: a rebuild by another process (rename over the file) triggers a full reload.
