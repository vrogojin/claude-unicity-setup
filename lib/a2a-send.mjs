#!/usr/bin/env node
// a2a-send.mjs — send a correlated A2A message and track what actually happened to it.
//
//   node a2a-send.mjs --project <dir> --to <hex|npub|registry-name> (--text <s> | --text-file <path> | stdin)
//                     [--correlation <id>] [--no-receipts]
//     --legacy   send a plain, thread-less message even though threads are enabled (otherwise refused, exit 2)
//   threads (needs "thread": {"enabled": true} in a2a-wake.json; docs/a2a-threads.md §7):
//     --new-thread --topic <T> --to a,b[,c] [--cc d,e] [--skill <S>]      start a multi-party thread
//     --thread <tid|prefix> [--reply-to <mid|prefix>] [--to a,b] [--cc c]  post into an existing thread
//   stdout then: {mid, tid, topic?, recipients:[{to, relayAccepted, relayEventId?, error?}], merges}; exit 0 all accepted, 2 otherwise.
//
// Outbound ledger (per message id, in <project>/.claude/agent/a2a/outbound/) — each stage is a
// DIFFERENT fact and none implies the next:
//   publish_attempted  we are about to hand the DM to the relay
//   relay_accepted     the relay returned the stored gift-wrap by id (NOT "the recipient got it")
//   receipt_received   the recipient's worker durably queued it   (a2a.receipt stage=received)
//   processing         the recipient dispatched it to its harness (a2a.receipt stage=processing)
//   reply_received     a correlated a2a.reply arrived and was durably recorded locally
//   reply_read_by_harness  the originating harness turn that was woken for the reply finished
// `publish_failed` is recorded when the relay never confirmed; the command then exits non-zero —
// it never prints "sent" without relay evidence.
//
// stdout: one JSON object {id, correlationId, to, relayAccepted, relayEventId, timings}.

import { readFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Inbox, inboxRootFor } from './a2a-inbox.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const a = process.argv.slice(2); const opt = {};
for (let i = 0; i < a.length; i++) { if (a[i].startsWith('--')) { const k = a[i].slice(2); if (k === 'no-receipts' || k === 'new-thread' || k === 'legacy') opt[k] = true; else { opt[k] = a[i + 1]; i++; } } }
const fail = (m, c = 1) => { console.error(`a2a-send: ${m}`); process.exit(c); };

const project = resolve(opt.project || process.env.CLAUDE_PROJECT_DIR || process.cwd());
if (opt['new-thread'] || opt.thread !== undefined) {
  const { runThreadSend } = await import('./a2a-thread-runtime.mjs');
  const readText = () => {
    let t = opt.text;
    if (t === undefined && opt['text-file']) t = readFileSync(opt['text-file'], 'utf-8');
    if (t === undefined) { try { t = readFileSync(0, 'utf-8'); } catch { t = ''; } }
    return t;
  };
  const r = await runThreadSend({ project, opt, readText });
  if (r.out && r.out.error) console.error(`a2a-send: ${r.out.error}`);
  console.log(JSON.stringify(r.out));
  process.exit(r.code);
}
if (!opt.to) fail('--to is required');
let text = opt.text;
if (text === undefined && opt['text-file']) text = readFileSync(opt['text-file'], 'utf-8');
if (text === undefined) { try { text = readFileSync(0, 'utf-8'); } catch { text = ''; } }
if (!String(text).trim()) fail('empty message');
{
  const { plainSendPolicy } = await import('./a2a-thread-runtime.mjs');
  const pol = plainSendPolicy(project, opt);
  if (!pol.ok) fail(pol.error, 2);
}

// Resolve the recipient to a hex pubkey: hex | npub (helper decodes) | a registry name.
let to = opt.to;
if (!/^[0-9a-f]{64}$/.test(to) && !to.startsWith('npub1')) {
  try { to = JSON.parse(execFileSync('bash', [join(project, '.claude', 'hooks', 'agent-registry.sh'), 'get', to], { encoding: 'utf-8', env: { ...process.env, CLAUDE_PROJECT_DIR: project } })).pubkey; }
  catch { fail(`cannot resolve "${opt.to}" in the authorized-agents registry`); }
}
if (!to) fail('recipient has no pubkey');

const ib = new Inbox(inboxRootFor(project));
const id = randomBytes(16).toString('hex');
const corr = opt.correlation && /^[A-Za-z0-9._-]{1,128}$/.test(opt.correlation) ? opt.correlation : id;
const env = { a2a: 1, kind: 'a2a.message', id, correlationId: corr, receipts: !opt['no-receipts'], text: String(text) };

const identityFile = join(project, '.claude', 'agent', 'identity.json');
const conf = JSON.parse(readFileSync(join(project, '.claude', 'agent', 'config.json'), 'utf-8'));
const relays = conf.group?.relays?.length ? conf.group.relays : ['wss://nostr-relay.testnet.unicity.network'];
const helper = process.env.TEAM_SPHERE_HELPER || join(__dirname, 'sphere-helper.mjs');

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
    process.exit(2);
  }
}
const t0 = new Date().toISOString();
ib.outboundStage(id, 'publish_attempted', { to, convId: corr }, { to, convId: corr, sent: String(text).slice(0, 4000) });   // `sent` stays in the local 0600 ledger only: it lets the turn that reads the reply see what it had asked   // durable BEFORE the network call
let eventId = null; let lastErr = 'no_relay_confirmed';
for (const relay of relays) {
  const r = spawnSync('node', [helper, 'send-dm', to, '--identity', identityFile, '--relay', relay, '--require-relay-ack'], {
    input: JSON.stringify(env), encoding: 'utf-8', timeout: 60000,
    env: { ...process.env, NODE_PATH: resolve(__dirname, '..', 'node_modules') + ':' + (process.env.NODE_PATH || '') },
  });
  let j = null; try { j = JSON.parse(r.stdout); } catch {}
  if (r.status === 0 && j?.status === 'sent' && j.relay_confirmed === true) { eventId = j.event_id; break; }
  lastErr = `relay ${relay}: ${(j && j.status) || (r.stderr || '').trim().split('\n').pop() || 'failed'}`.slice(0, 200);
}
if (!eventId) {
  ib.outboundStage(id, 'publish_failed', { reason: lastErr });
  console.log(JSON.stringify({ id, correlationId: corr, to, relayAccepted: false, error: lastErr }));
  process.exit(2);
}
const rec = ib.outboundStage(id, 'relay_accepted', { relayEventId: eventId });
console.log(JSON.stringify({ id, correlationId: corr, to, relayAccepted: true, relayEventId: eventId, timings: { publishAttempted: rec.stages.publish_attempted, relayAccepted: rec.stages.relay_accepted, started: t0 } }));
