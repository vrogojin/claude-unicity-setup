// Hermetic self-test of codex-appserver-probe.mjs against a fake App Server on a temp unix socket. No real Codex is touched.
import { startFakeAppServer } from './fake-app-server.mjs';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os'; import { join, dirname } from 'node:path'; import { fileURLToPath } from 'node:url';
const here = dirname(fileURLToPath(import.meta.url)); const probe = join(here, '..', 'codex-desktop', 'codex-appserver-probe.mjs');
const d = mkdtempSync(join(process.env.KIT_TMP || tmpdir(), 'kp-')); const socket = join(d, 's.sock');
let srv;
srv = await startFakeAppServer({ socket, threads: { 'aaaaaaaa-1111-4111-8111-000000000001': { status: 'idle', preview: 'KIT-SCRATCH hello' }, 'bbbbbbbb-2222-4222-8222-000000000002': { status: 'idle', preview: 'private user text' } },
  onTurnStart: ({ threadId, text }) => { const th = srv.threads.get(threadId); const n = /KIT-PING (\w+)/.exec(text)?.[1]; th.turns.at(-1).items.push({ type: 'agentMessage', text: `KIT-PONG ${n}` }); } });
const run = (args) => new Promise((res) => { const c = spawn(process.execPath, [probe, ...args, '--socket', socket], { cwd: d }); let o = ''; c.stdout.on('data', (x) => o += x); c.stderr.on('data', (x) => o += x); c.on('close', (code) => res({ code, o })); });
let fails = 0; const check = (n, ok) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${n}`); if (!ok) fails++; };
let r = await run(['list', '--find', 'KIT-SCRATCH', '--out', join(d, 'l.json')]); const L = JSON.parse(readFileSync(join(d, 'l.json')));
check('list exit 0', r.code === 0); check('list finds marker', L.verdict.markerFound === true); check('list hides previews', !JSON.stringify(L).includes('private user text'));
check('list sent only read methods', srv.calls.every((c) => ['initialize', 'initialized', 'thread/loaded/list', 'thread/read'].includes(c.method)));
r = await run(['queue-test', '--thread', 'bbbbbbbb-2222-4222-8222-000000000002', '--yes-i-am-a-selftest', '--out', join(d, 'q0.json')]);
check('queue-test refuses a thread without marker', r.code === 3 && !srv.calls.some((c) => c.method === 'thread/queue/add'));
r = await run(['queue-test', '--thread', 'aaaaaaaa-1111-4111-8111-000000000001', '--yes-i-am-a-selftest', '--timeout', '15', '--out', join(d, 'q.json')]); const Q = JSON.parse(readFileSync(join(d, 'q.json')));
check('queue-test pass', r.code === 0 && Q.verdict.started && Q.verdict.replied);
const adds = srv.calls.filter((c) => c.method === 'thread/queue/add'); check('exactly one queue/add', adds.length === 1);
check('no override fields in queue/add', Object.keys(adds[0].params).sort().join() === 'clientUserMessageId,input,threadId');
check('no forbidden methods', srv.forbidden.length === 0);
srv.stop?.(); rmSync(d, { recursive: true, force: true });
if (fails) { console.log(r.o); process.exit(1); } console.log('all probe self-tests passed');
