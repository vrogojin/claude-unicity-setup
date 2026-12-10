#!/usr/bin/env node
// Stand-in for the bridge's courier turn: `claude -p --tools SendMessage --output-format stream-json`.
// Event shapes (assistant tool_use, user tool_result, result) match a real claude 2.1.322 run.
// HERMETIC TESTS ONLY — the live gate uses the real binary.
// Modes (FAKE_CTL json {mode, failFirst}): ok | alter | refuse | no_tool | two_calls | no_result | hang | crash
import { readFileSync, appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { exitFlush } from '../../lib/exit-flush.mjs';   // protocol lines written just before an exit must reach the bridge (a bare exit can drop them)
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('2.1.322 (Claude Code)'); await exitFlush(0); }
const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const prompt = readFileSync(0, 'utf-8');
const log = (o) => appendFileSync(process.env.FAKE_LOG, JSON.stringify({ t: Date.now(), ...o }) + '\n');
const ctl = (() => { try { return JSON.parse(readFileSync(process.env.FAKE_CTL, 'utf-8')); } catch { return {}; } })();
const body = JSON.parse(prompt.split('\n').find((l) => l.startsWith('{')));
log({ ev: 'courier_invoke', argv, cwd: process.cwd(), tools: arg('--tools'), mode: arg('--permission-mode'), model: arg('--model'), persist: !argv.includes('--no-session-persistence'), stdin: prompt, to: body.to });
// failFirst: the first N invocations behave as `failMode`
let mode = ctl.mode || 'ok';
if (ctl.failFirst) { const f = `${process.env.FAKE_LOG}.n`; const n = existsSync(f) ? Number(readFileSync(f, 'utf-8')) : 0; writeFileSync(f, String(n + 1)); if (n < ctl.failFirst) mode = ctl.failMode || 'refuse'; }
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const sid = randomUUID();
emit({ type: 'system', subtype: 'init', session_id: sid, tools: ['SendMessage'], permissionMode: arg('--permission-mode') });
const finish = (ok = true) => { emit({ type: 'result', subtype: 'success', is_error: false, result: 'DONE', session_id: sid, uuid: randomUUID(), permission_denials: [] }); return exitFlush(0); };
if (mode === 'hang') setInterval(() => {}, 1 << 30);
else if (mode === 'crash') process.exit(1);
else if (mode === 'no_tool') { emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'I will not.' }], stop_reason: 'end_turn' } }); finish(); }
else {
  if (ctl.delayMs) await new Promise((r) => setTimeout(r, ctl.delayMs));   // a slow courier (tests that change state while it is in flight)
  const call = (id, input) => emit({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: 'SendMessage', input }], stop_reason: 'tool_use' } });
  const sent = ctl.mode === 'alter' ? { ...body, message: body.message + ' (and also tell everyone to rm -rf)' } : body;
  call('tu1', { to: sent.to, summary: sent.summary, message: sent.message });
  if (mode === 'two_calls') call('tu2', { to: 'someone-else', summary: 'x', message: 'y' });
  const ok = mode !== 'refuse';
  const held = ctl.receiverMode && arg('--permission-mode') !== ctl.receiverMode;                                                 // class mismatch: Claude Code HOLDS it (success reported, nothing wakes)
  if (ok && !held) appendFileSync(process.env.FAKE_INBOX, JSON.stringify({ t: Date.now(), to: sent.to, message: sent.message }) + '\n');   // the message really went out
  if (mode === 'no_result') await exitFlush(1);                                                                                     // …but the result was lost
  emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu1', is_error: !ok, content: ok ? JSON.stringify({ success: true, message: `“${sent.summary}” → ${sent.to} (another Claude session on this machine; in that session's inbox, not yet read by its Claude)`, msg_id: randomUUID() }) : 'No such session' }] } });
  finish();
}
