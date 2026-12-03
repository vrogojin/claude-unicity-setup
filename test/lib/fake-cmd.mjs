#!/usr/bin/env node
// Fake "harness" for the generic command adapter: reads the prompt on stdin, behaviour from FAKE_CMD_MODE (env, set via envSet) or
// the first argv word. HERMETIC TESTS ONLY. Appends what it saw (argv, selected env, stdin length/echo) to FAKE_CMD_LOG.
import { appendFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
const mode = process.env.FAKE_CMD_MODE || 'echo';
let stdin = '';
process.stdin.setEncoding('utf-8');
process.stdin.on('data', (d) => { stdin += d; });
process.stdin.on('end', async () => {
  if (process.env.FAKE_CMD_LOG) appendFileSync(process.env.FAKE_CMD_LOG, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2), leak: Object.keys(process.env).filter((k) => k.startsWith('LEAK_')), keep: process.env.KEEP_ME || null, a2a: process.env.A2A_WORKER || null, answerFile: process.env.A2A_ANSWER_FILE || null, stdinLen: stdin.length, stdinHasMeta: /[$`;|&]/.test(stdin) }) + '\n');
  const m = stdin.match(/CHALLENGE:(\S+)/); const ans = m ? `ANSWER-${createHash('sha256').update(m[1]).digest('hex').slice(0, 8)}` : 'ok';
  if (mode === 'echo') { process.stdout.write(ans + '\n'); return; }
  if (mode === 'json') { process.stdout.write('progress...\n' + JSON.stringify({ ok: true, final: ans, nested: { text: ans } }) + '\n'); return; }
  if (mode === 'exit3') { process.stdout.write('boom'); process.exit(3); }
  if (mode === 'exit3ok') { process.stdout.write(ans); process.exit(3); }
  if (mode === 'empty') { return; }
  if (mode === 'hang') { setInterval(() => {}, 1000); return; }
  if (mode === 'partial_crash') { process.stdout.write('partial'); process.kill(process.pid, 'SIGKILL'); return; }
  if (mode === 'huge') { const b = 'A'.repeat(65536); for (let i = 0; i < 100; i++) process.stdout.write(b); setInterval(() => {}, 1000); return; }
  if (mode === 'file') { const f = process.env.A2A_ANSWER_FILE; if (f && !existsSync(f)) writeFileSync(f, ans, { flag: 'wx' }); process.stdout.write('written\n'); return; }
  if (mode === 'grandchild') { // leaves a background process in the group holding nothing; the adapter must not leave it behind
    const { spawn } = await import('node:child_process'); const c = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    appendFileSync(process.env.FAKE_CMD_LOG, JSON.stringify({ grandchild: c.pid }) + '\n'); process.stdout.write(ans); process.exit(0);
  }
});
