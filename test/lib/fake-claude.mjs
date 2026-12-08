#!/usr/bin/env node
// Protocol-faithful stand-in for `claude -p --output-format stream-json` (shapes verified against a
// real claude 2.1.322 run). HERMETIC FAILURE-MODE TESTS ONLY — never counts toward the live gate.
import { readFileSync, appendFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
const argv = process.argv.slice(2);
if (argv.includes('--version')) { console.log('2.1.322 (Claude Code)'); process.exit(0); }
const arg = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const prompt = readFileSync(0, 'utf-8');
const ctl = (() => { try { return JSON.parse(readFileSync(process.env.FAKE_CTL, 'utf-8')); } catch { return {}; } })();
const log = (o) => appendFileSync(process.env.FAKE_LOG, JSON.stringify({ t: Date.now(), ...o }) + '\n');
log({ ev: 'invoke', argv, cwd: process.cwd(), promptLen: prompt.length, prompt });
const store = process.env.FAKE_STORE; mkdirSync(store, { recursive: true });
const sid = arg('--session-id') || arg('--resume');
const known = existsSync(`${store}/${sid}`);
if (arg('--session-id') && known) { console.error(`Error: Session ID ${sid} is already in use.`); process.exit(1); }
if (arg('--resume') && !known) { console.error('No conversation found'); process.exit(1); }
const mode = ctl.mode || 'ok';
if (mode === 'no_init_fail') { console.error('boom: cannot start'); process.exit(1); }
writeFileSync(`${store}/${sid}`, '1');
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');
emit({ type: 'system', subtype: 'init', session_id: sid, cwd: process.cwd(), uuid: randomUUID(), model: 'fake' });
log({ ev: 'init' });
if (mode === 'crash_after_init') process.exit(1);
if (mode === 'hang') setInterval(() => {}, 1 << 30);
else setTimeout(() => {
  const m = prompt.match(/CHALLENGE:(\S+)/);
  const text = m ? `ANSWER-${createHash('sha256').update(m[1]).digest('hex').slice(0, 8)}` : 'ok';
  emit({ type: 'assistant', message: { content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
  if (mode === 'error_result') emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '', session_id: sid, uuid: randomUUID() });
  else emit({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: sid, uuid: randomUUID(), num_turns: 1, permission_denials: mode === 'deny_tool' ? [{ tool_name: 'Bash' }] : [] });
  log({ ev: 'done' });
  process.exit(0);
}, ctl.delayMs || 0);
