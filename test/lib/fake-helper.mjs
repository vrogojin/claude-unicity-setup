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
  if ((!only || only === kind) && n < failFirst) { console.log(JSON.stringify({ status: 'unconfirmed', relay_confirmed: false })); process.exit(2); }
  console.log(JSON.stringify({ status: 'sent', to, event_id: (n + 1).toString(16).padStart(64, 'e'), relay_confirmed: true })); process.exit(0);
}
if (cmd === 'check-messages') process.stdout.write('{"messages":[],"complete":true}');
// signing-key: hermetic stand-in for `sphere-helper signing-key` — returns the throwaway key in FAKE_SIGNING_PRIV (64 hex).
if (cmd === 'signing-key') {
  const { pubkeyXOnly } = await import('../../lib/a2a-thread-crypto.mjs');
  const priv = (process.env.FAKE_SIGNING_PRIV || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(priv)) { console.error('FAKE_SIGNING_PRIV not set'); process.exit(1); }
  process.stdout.write(JSON.stringify({ public_key_x: pubkeyXOnly(priv), private_key_hex: priv }));
}
