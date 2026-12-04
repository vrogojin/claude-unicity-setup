#!/usr/bin/env node
// Stub transport helper: records every send-dm (to a log) and can fail the first N sends.
import { readFileSync, appendFileSync, writeFileSync } from 'node:fs';
const cmd = process.argv[2];
if (cmd === 'send-dm') {
  const body = readFileSync(0, 'utf-8'); const to = process.argv[3];
  let kind = ''; try { kind = JSON.parse(body).kind; } catch {}
  const only = process.env.FAKE_HELPER_FAIL_KIND;            // when set, only that envelope kind is subject to injected failures
  // the counter file exists only when FAKE_HELPER_COUNT is set (it used to write a stray ./undefined into the cwd)
  const cf = process.env.FAKE_HELPER_COUNT ? process.env.FAKE_HELPER_COUNT + (only ? `.${kind}` : '') : ''; let n = 0;
  if (cf) { try { n = parseInt(readFileSync(cf, 'utf-8'), 10) || 0; } catch {} writeFileSync(cf, String(n + 1)); }
  const failFirst = parseInt(process.env.FAKE_HELPER_FAIL_FIRST || '0', 10);
  if (process.env.FAKE_HELPER_LOG) appendFileSync(process.env.FAKE_HELPER_LOG, JSON.stringify({ n: n + 1, to, body }) + '\n');
  const evid = (n + 1).toString(16).padStart(64, 'e');
  // FAKE_HELPER_FAIL_OUTCOME=rejected -> the injected failure is an explicit relay rejection (exit 3); default = unknown (exit 2)
  if ((!only || only === kind) && n < failFirst) { const rej = process.env.FAKE_HELPER_FAIL_OUTCOME === 'rejected'; console.log(JSON.stringify({ status: rej ? 'rejected' : 'unconfirmed', outcome: rej ? 'rejected' : 'unknown', event_id: evid, relay: 'ws://fake', ts: new Date().toISOString(), published: true, reason: rej ? 'blocked: fake' : 'timeout', relay_confirmed: false })); process.exit(rej ? 3 : 2); }
  console.log(JSON.stringify({ status: 'sent', outcome: 'accepted', evidence: 'ok', to, event_id: evid, relay: 'ws://fake', ts: new Date().toISOString(), relay_confirmed: true })); process.exit(0);
}
// relay-has: FAKE_HELPER_HAS=1 -> the prior ambiguous event IS on the relay (exit 0), else not found (exit 2); every call is logged to FAKE_HELPER_LOG.has (kept apart so send counters never see it)
if (cmd === 'relay-has') { const f = process.env.FAKE_HELPER_HAS === '1'; if (process.env.FAKE_HELPER_LOG) appendFileSync(process.env.FAKE_HELPER_LOG + '.has', JSON.stringify({ relayHas: process.argv[3], ids: process.argv.slice(3).filter((x) => /^[0-9a-f]{64}$/.test(x)) }) + '\n'); const ids = process.argv.slice(3).filter((x) => /^[0-9a-f]{64}$/.test(x)); const only = process.env.FAKE_HELPER_HAS_ID; const hit = f ? ids.filter((x) => !only || x === only) : []; console.log(JSON.stringify({ found: hit.length > 0, found_ids: hit })); process.exit(hit.length ? 0 : 2); }
if (cmd === 'check-messages') process.stdout.write('{"messages":[],"complete":true}');
// signing-key: hermetic stand-in for `sphere-helper signing-key` — returns the throwaway key in FAKE_SIGNING_PRIV (64 hex).
if (cmd === 'signing-key') {
  const { pubkeyXOnly } = await import('../../lib/a2a-thread-crypto.mjs');
  const priv = (process.env.FAKE_SIGNING_PRIV || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(priv)) { console.error('FAKE_SIGNING_PRIV not set'); process.exit(1); }
  process.stdout.write(JSON.stringify({ public_key_x: pubkeyXOnly(priv), private_key_hex: priv }));
}
