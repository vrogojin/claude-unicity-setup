#!/usr/bin/env node
// fake-codex-desktop.mjs — stand-in for the `codex` binary as the Codex Desktop adapter uses it. HERMETIC TESTS ONLY.
//   codex --version                                   -> "codex-cli $FAKE_CODEX_VERSION" (default 0.163.0)
//   codex app-server proxy [--sock PATH]              -> raw byte pipe stdin/stdout <-> unix socket (default $CODEX_HOME/app-server-control/app-server-control.sock),
//                                                        like the real `codex app-server proxy` (codex-rs/cli/tests/app_server_proxy.rs)
//   codex app-server --listen stdio://                -> a PRIVATE app server on the same store: JSONL on stdio, bridged to the fake server at
//                                                        $FAKE_DESKTOP_STORE_SOCK, flagged `fake/embedded` (empty loaded list, threads read notLoaded)
// Every invocation's argv is appended to $FAKE_CODEX_ARGV_LOG (one JSON line) so tests can check no secret/text reaches a command line.
import net from 'node:net';
import { appendFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
if (process.env.FAKE_CODEX_ARGV_LOG) { try { appendFileSync(process.env.FAKE_CODEX_ARGV_LOG, JSON.stringify(argv) + '\n'); } catch {} }
if (process.env.FAKE_CODEX_MODE === 'exit' && argv[0] !== '--version') process.exit(3);   // dies at startup (initialize write hits EPIPE)
if (argv[0] === '--version') { console.log(`codex-cli ${process.env.FAKE_CODEX_VERSION || '0.163.0'}`); process.exit(0); }

if (argv[0] === 'queue') {
  // codex queue --thread <uuid> --message <text>   (FAKE_CODEX_QUEUE_MODE: ok | no-receipt | fail-landed | fail-not-landed | hang | flood | refuse)
  const mode = process.env.FAKE_CODEX_QUEUE_MODE || 'ok';
  const th = argv[argv.indexOf('--thread') + 1]; const msg = argv[argv.indexOf('--message') + 1];
  // NOTE: the receipt this fake prints on success ({queuedSubmission:{...}}) is INVENTED for tests; the real `codex queue` receipt format is unverified.
  if (process.env.FAKE_CODEX_PIDFILE) writeFileSync(process.env.FAKE_CODEX_PIDFILE, String(process.pid));
  if (mode === 'hang-ignore-term') { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); }
  else if (mode === 'hang') setInterval(() => {}, 1000);
  else if (mode === 'flood') { process.stdout.write('x'.repeat(2 * 1024 * 1024)); setInterval(() => {}, 1000); }
  else if (mode === 'fail-not-landed' || mode === 'refuse') { process.stderr.write('queue refused\n'); process.exit(1); }
  else {
    const here = fileURLToPath(new URL('../../lib/a2a-ws.mjs', import.meta.url));
    const { wsConnect } = await import(here);
    const ws = await wsConnect(process.env.FAKE_DESKTOP_STORE_SOCK, { timeoutMs: 3000 });
    const waiters = new Map(); ws.onmessage = (t) => { const m = JSON.parse(t); if (m.id && waiters.has(m.id)) waiters.get(m.id)(m); };
    const call = (id, method, params) => new Promise((res) => { waiters.set(id, res); ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params })); });
    await call(1, 'initialize', { clientInfo: { name: 'fake-codex-queue', version: '0' }, capabilities: { experimentalApi: true } });
    ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }));
    const r = await call(2, 'thread/queue/add', { threadId: th, clientUserMessageId: '00000000-0000-4000-8000-0000000000aa', input: [{ type: 'text', text: msg, text_elements: [] }] });
    if (r.error) { process.stderr.write(`queue failed: ${r.error.message}\n`); process.exit(1); }
    if (mode === 'ok') console.log(JSON.stringify({ queuedSubmission: r.result.queuedSubmission }));
    else if (mode === 'no-receipt') console.log('queued');
    ws.close(); process.exit(mode === 'fail-landed' ? 1 : 0);
  }
} else if (argv[0] === 'app-server' && argv[1] === 'proxy') {
  const i = argv.indexOf('--sock');
  const sock = i > 0 ? argv[i + 1] : join(process.env.CODEX_HOME || '/nonexistent', 'app-server-control', 'app-server-control.sock');
  const c = net.createConnection(sock);
  c.on('error', (e) => { process.stderr.write(`failed to connect to socket at ${sock}: ${e.code}\n`); process.exit(1); });
  c.on('connect', () => { process.stdin.pipe(c); c.pipe(process.stdout); });
  c.on('close', () => process.exit(0));
  process.stdin.on('end', () => c.end());
} else if (argv[0] === 'app-server' && argv.includes('stdio://')) {
  const here = fileURLToPath(new URL('../../lib/a2a-ws.mjs', import.meta.url));
  const { wsConnect } = await import(here);
  let ws;
  try { ws = await wsConnect(process.env.FAKE_DESKTOP_STORE_SOCK, { timeoutMs: 3000 }); } catch (e) { process.stderr.write(`store unreachable: ${e.message}\n`); process.exit(1); }
  if (process.env.FAKE_CODEX_MODE === 'flood') { process.stdout.write('x'.repeat(3 * 1024 * 1024)); setInterval(() => {}, 1000); }   // a line that never ends
  ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'fake/embedded', params: {} }));
  ws.onmessage = (t) => process.stdout.write(t + '\n');
  ws.onclose = () => process.exit(0);
  const rl = createInterface({ input: process.stdin });
  rl.on('line', (l) => { if (l.trim()) ws.send(l); });
  rl.on('close', () => { ws.close(); setTimeout(() => process.exit(0), 50); });
} else { process.stderr.write(`fake codex: unsupported ${argv.join(' ').slice(0, 80)}\n`); process.exit(2); }
