#!/usr/bin/env node
// a2a-send.mjs — send a correlated A2A message and track what actually happened to it.
//
//   node a2a-send.mjs --project <dir> --to <hex|npub|registry-name> (--text <s> | --text-file <path> | stdin)
//                     [--correlation <id>] [--no-receipts]
//     --legacy   send a plain, thread-less message even though threads are enabled (otherwise refused, exit 2)
//   identity profiles (docs/a2a-identity-model.md): when --project is a profile root (binding.json) only the session that owns the ACTIVE binding may
//     send (caller = this Claude Code session, or --native-ref); `--operator` is the explicit same-user local override. Legacy roots are unchanged.
//   threads (needs "thread": {"enabled": true} in a2a-wake.json; docs/a2a-threads.md §7):
//     --new-thread --topic <T> --to a,b[,c] [--cc d,e] [--skill <S>]      start a multi-party thread
//     --thread <tid|prefix> [--reply-to <mid|prefix>] [--to a,b] [--cc c]  post into an existing thread
//   stdout then: {mid, tid, topic?, recipients:[{to, relayAccepted, relayEventId?, error?}], merges}; exit 0 all accepted, 2 otherwise.
//
// Outbound ledger (per message id, in <project>/.claude/agent/a2a/outbound/) — each stage is a
// DIFFERENT fact and none implies the next:
//   publish_attempted  we are about to hand the DM to the relay
//   relay_accepted     the relay answered OK for the exact outer event id (or returned that id on a read-back) - NOT "the recipient got it"
//   receipt_received   the recipient's worker durably queued it   (a2a.receipt stage=received)
//   processing         the recipient dispatched it to its harness (a2a.receipt stage=processing)
//   reply_received     a correlated a2a.reply arrived and was durably recorded locally
//   reply_read_by_harness  the originating harness turn that was woken for the reply finished
// `publish_failed` is recorded when the relay did not confirm (event outcome: `rejected` = explicit OK false, `unknown` = timeout/no OK/wrong id; attemptEventId/relay kept, never the body); the command then exits non-zero —
// it never prints "sent" without relay evidence.
//
// stdout: one JSON object {id, correlationId, to, relayAccepted, relayEventId, timings}.

import { readFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Inbox, inboxRootFor } from './a2a-inbox.mjs';
import { relaySend, lastAttemptExtra, plainSendPolicy, runThreadSend, resolvePeer, relaysFor, projectSendGate } from './a2a-thread-runtime.mjs';
import { exitFlush } from './exit-flush.mjs';
import { sphereHelperOf } from './a2a-platform.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const a = process.argv.slice(2); const opt = {};
for (let i = 0; i < a.length; i++) { if (a[i].startsWith('--')) { const k = a[i].slice(2); if (k === 'no-receipts' || k === 'new-thread' || k === 'legacy' || k === 'operator') opt[k] = true; else { opt[k] = a[i + 1]; i++; } } }
const fail = (m, c = 1) => { console.error(`a2a-send: ${m}`); process.exit(c); };

const project = resolve(opt.project || process.env.CLAUDE_PROJECT_DIR || process.cwd());
const readText = () => {   // --text, else --text-file, else stdin
  let t = opt.text;
  if (t === undefined && opt['text-file']) { try { t = readFileSync(opt['text-file'] === '-' ? 0 : opt['text-file'], 'utf-8'); } catch (e) { fail(`cannot read text file: ${e.code}`); } }   // `-` = stdin, like a2a-session.mjs
  if (t === undefined) { try { t = readFileSync(0, 'utf-8'); } catch { t = ''; } }
  return t;
};
if (opt['new-thread'] || opt.thread !== undefined) {
  const r = await runThreadSend({ project, opt, readText });
  if (r.out && r.out.error) console.error(`a2a-send: ${r.out.error}`);
  console.log(JSON.stringify(r.out));
  await exitFlush(r.code);
}
if (!opt.to) fail('--to is required');
const sg = projectSendGate(project, opt); if (sg.error) fail(sg.error, 2);
const text = readText();
if (!String(text).trim()) fail('empty message');
{
  const pol = plainSendPolicy(project, opt);
  if (!pol.ok) fail(pol.error, 2);
}

// Resolve the recipient to a hex pubkey: hex | npub | a registry name (the shared resolver the thread send uses).
const to = resolvePeer(project, join(project, '.claude', 'hooks'), opt.to);
if (!to) fail(`cannot resolve "${opt.to}" (hex, npub or authorized-agents registry name)`);

const ib = new Inbox(inboxRootFor(project));
const id = randomBytes(16).toString('hex');
const corr = opt.correlation && /^[A-Za-z0-9._-]{1,128}$/.test(opt.correlation) ? opt.correlation : id;
const env = { a2a: 1, kind: 'a2a.message', id, correlationId: corr, receipts: !opt['no-receipts'], text: String(text) };

const identityFile = join(project, '.claude', 'agent', 'identity.json');
let relays; try { relays = relaysFor(project); } catch (e) { fail(e.message, 2); }
const helper = sphereHelperOf(join(__dirname, 'sphere-helper.mjs'));

// Outbound content guard (shared contract: lib/a2a-outbound-guard.mjs): a blocked message is never sent, never dropped silently — it is
// recorded as a HELD outbox record (visible in a2a-doctor) with reason content_guard_quarantine, and the command exits 2.
{
  const { outboundGuardCheck, GUARD_HELD_REASON, GUARD_UNAVAILABLE_REASON } = await import('./a2a-outbound-guard.mjs');
  const v = outboundGuardCheck({ project, to, text: String(text) });
  if (!v.allow) {
    const heldReason = v.unavailable ? GUARD_UNAVAILABLE_REASON : GUARD_HELD_REASON;   // guard outage (breaker/deadline, sif.required) vs a real quarantine
    try { ib.outboxPut({ id, kind: 'plain-msg', to, convId: corr, msgId: id, body: JSON.stringify(env), state: 'held', lastError: heldReason }); }   /* created complete in its FINAL state in one atomic link: never visible as `pending`, so no worker can claim and send it */ catch (e) { console.error(`a2a-send: could not record the held message: ${e.message}`); }
    console.error(`a2a-send: NOT SENT: the outbound content guard blocked this message (${heldReason}); it is recorded as held in the outbox (see a2a-doctor, outbox_held).${v.unavailable ? ' The guard was unavailable: once it is healthy, re-arm THIS record with `a2a-thread.sh resend <id>` (id above); do not send the text again (that would double-send).' : ''}`);
    console.log(JSON.stringify({ id, correlationId: corr, to, relayAccepted: false, held: true, error: heldReason }));
    await exitFlush(2);
  }
}
const t0 = new Date().toISOString();
ib.outboundStage(id, 'publish_attempted', { to, convId: corr }, { to, convId: corr, sent: String(text).slice(0, 4000) });   // `sent` stays in the local 0600 ledger only: it lets the turn that reads the reply see what it had asked   // durable BEFORE the network call
const sent = await relaySend({ helper, identityFile, relays, to, body: JSON.stringify(env), ...(sg.gate ? { gate: sg.gate } : {}) });   // accepted only on a relay OK for the exact outer event id (or that id read back); see docs/a2a-wake.md
const eventId = sent.ok ? sent.eventId : null; const lastErr = sent.error || 'no_relay_confirmed';
if (sent.bindingHeld) {   // revoked/rebound while the send was in flight: this command published nothing AFTER the change
  // an EARLIER relay attempt of this same command may have returned an unknown verdict (the relay may hold that event): never claim "nothing was published" then
  const earlier = (sent.attempts || []).some((a) => a && a.outcome === 'unknown' && a.reason !== 'in_flight');
  ib.outboundStage(id, 'publish_failed', { reason: 'binding_held', outcome: 'unknown', ...(earlier ? { earlierAttemptUnknown: true } : {}), ...lastAttemptExtra(sent) });
  console.error(earlier
    ? 'a2a-send: NOT CONFIRMED: the identity binding changed while sending (released/revoked/rebound); an earlier relay attempt returned an UNKNOWN verdict, so the relay may already hold the message — do not blindly re-send (see the outbound ledger)'
    : 'a2a-send: NOT SENT: the identity binding changed while sending (released/revoked/rebound); nothing was published');
  console.log(JSON.stringify({ id, correlationId: corr, to, relayAccepted: false, outcome: 'unknown', error: 'binding_held', ...(earlier ? { earlierAttemptUnknown: true } : {}) })); await exitFlush(2);
}
if (!eventId) {
  ib.outboundStage(id, 'publish_failed', { reason: lastErr, outcome: sent.outcome, ...lastAttemptExtra(sent) });   // outcome rejected = the relay said no; unknown = submitted, NOT confirmed (it may still hold the event)
  const verdict = sent.outcome === 'rejected' ? 'rejected by the relay' : 'submitted, relay not confirmed (the relay may still hold it; do not blindly re-send)';
  console.error(`a2a-send: ${verdict}`);
  console.log(JSON.stringify({ id, correlationId: corr, to, relayAccepted: false, outcome: sent.outcome, error: lastErr, attempts: sent.attempts }));
  await exitFlush(2);
}
const rec = ib.outboundStage(id, 'relay_accepted', { relayEventId: eventId, relay: sent.relay, outcome: 'accepted', evidence: sent.evidence });
console.log(JSON.stringify({ id, correlationId: corr, to, relayAccepted: true, outcome: 'accepted', relay: sent.relay, relayEventId: eventId, timings: { publishAttempted: rec.stages.publish_attempted, relayAccepted: rec.stages.relay_accepted, started: t0 } }));
