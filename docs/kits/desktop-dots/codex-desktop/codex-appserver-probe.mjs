#!/usr/bin/env node
// codex-appserver-probe.mjs — standalone (Node >= 18, no dependencies) probe for a Codex App Server control endpoint.
// Part of the Desktop wake experiment kit. Ported from the Linux spike client (wsrpc.py) and lib/a2a-ws.mjs / lib/a2a-codex-lib.mjs.
//
// Commands
//   node codex-appserver-probe.mjs list        [transport] [--find MARKER] [--show-preview] [--full-paths] [--out FILE]
//   node codex-appserver-probe.mjs queue-test  [transport] --thread UUID [--marker KIT-SCRATCH] [--allow-busy] [--timeout 180] [--out FILE]
//
// Transports (pick one; default = --socket <CODEX_HOME or ~/.codex>/app-server-control/app-server-control.sock)
//   --socket PATH            WebSocket over a unix socket (macOS / Linux). Not usable from Node on Windows (Node maps paths to named pipes).
//   --pipe NAME              WebSocket over a Windows named pipe, e.g. \\.\pipe\codex-xyz (only if probe-windows.ps1 found one).
//   --proxy [--sock PATH]    spawn `codex app-server proxy [--sock PATH]` and speak through its stdio (works on Windows AF_UNIX).
//      --proxy-mode ws|jsonl   ws (default): we do the WebSocket handshake through the proxy; jsonl: newline-delimited JSON-RPC.
//      --codex-bin PATH        codex executable to use for --proxy (default: codex on PATH).
//   --ws ws://127.0.0.1:PORT   loopback WebSocket listener (refuses non-loopback hosts). --token-env NAME sends Authorization: Bearer $NAME.
//
// Safety
//   * Hard method allow-list. `list` sends ONLY initialize, thread/loaded/list, thread/read. `queue-test` adds thread/queue/add, thread/queue/list
//     and thread/queue/delete (delete only for the item this run created). Never turn/start, turn/steer, turn/interrupt, thread/start|resume|fork,
//     never any override field (model, cwd, approvalPolicy, sandbox).
//   * Server -> client requests (approvals etc.) are never answered: the Desktop UI owns them.
//   * queue-test asks for typed confirmation, requires the thread preview to contain the scratch marker, and sends one fixed harmless pointer.
//   * Thread previews and cwd paths are hidden unless asked for (--show-preview / --full-paths) so the output can be sent back safely.

import net from 'node:net';
import { spawn } from 'node:child_process';
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, basename } from 'node:path';
import readline from 'node:readline';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const READ_METHODS = ['initialize', 'thread/loaded/list', 'thread/read'];
const QUEUE_METHODS = ['thread/queue/add', 'thread/queue/list', 'thread/queue/delete'];

// ---------------- args ----------------
const argv = process.argv.slice(2);
const cmd = argv[0] && !argv[0].startsWith('--') ? argv.shift() : 'list';
const opt = {}; const flags = new Set(['--proxy', '--show-preview', '--full-paths', '--allow-busy', '--yes-i-am-a-selftest', '--help', '-h']);
for (let i = 0; i < argv.length; i++) { const a = argv[i]; if (flags.has(a)) opt[a] = true; else if (a.startsWith('--')) opt[a] = argv[++i]; else { console.error(`unexpected argument: ${a}`); process.exit(2); } }
if (opt['--help'] || opt['-h'] || !['list', 'queue-test'].includes(cmd)) { console.log(readHeader()); process.exit(cmd === 'list' || cmd === 'queue-test' ? 0 : 2); }
function readHeader() { return 'usage: node codex-appserver-probe.mjs list|queue-test [--socket PATH | --pipe NAME | --proxy [--sock PATH] | --ws ws://127.0.0.1:PORT] ...\n(see the comment block at the top of this file)'; }

const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const result = { kit: 'codex-desktop-probe/1', command: cmd, startedAt: new Date().toISOString(), node: process.version, platform: `${process.platform}/${process.arch}`, transport: null, steps: [] };
const step = (name, data) => { result.steps.push({ t: new Date().toISOString(), name, ...data }); };
function finish(code) {
  result.finishedAt = new Date().toISOString(); result.exitCode = code;
  const out = opt['--out'] || `kit-${cmd}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  try { writeFileSync(out, JSON.stringify(result, null, 2) + '\n', { mode: 0o600 }); log(`result written to ${out}`); } catch (e) { log(`could not write ${out}: ${e.message}`); }
  process.exit(code);
}

// ---------------- minimal RFC 6455 client over any byte stream ----------------
function wsOverStream({ write, onData, onEnd, destroy }, { host = 'localhost', path = '/', headers = {}, timeoutMs = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString('base64'); let open = false; let head = Buffer.alloc(0); let buf = Buffer.alloc(0); let frag = null; let dead = false;
    const ws = { onmessage: null, onclose: null, send: (t) => frame(1, Buffer.from(String(t))), close: () => { try { frame(8, Buffer.from([3, 232])); } catch {} dead = true; setTimeout(() => { try { destroy(); } catch {} }, 50); } };
    const timer = setTimeout(() => { if (!open) { dead = true; try { destroy(); } catch {} reject(new Error('ws_handshake_timeout')); } }, timeoutMs);
    function frame(op, p) {
      if (dead && op !== 8) return; const n = p.length; const mask = randomBytes(4);
      const h = n < 126 ? Buffer.from([0x80 | op, 0x80 | n]) : n < 65536 ? Buffer.from([0x80 | op, 0x80 | 126, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(10); b[0] = 0x80 | op; b[1] = 0x80 | 127; b.writeBigUInt64BE(BigInt(n), 2); return b; })();
      const body = Buffer.from(p); for (let i = 0; i < n; i++) body[i] ^= mask[i & 3]; write(Buffer.concat([h, mask, body]));
    }
    function parse() {
      for (;;) {
        if (buf.length < 2) return; const fin = buf[0] & 0x80; const op = buf[0] & 0x0f; let len = buf[1] & 0x7f; let off = 2;
        if (buf[1] & 0x80) return bail('masked_server_frame');
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; } else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (len > 64 * 1024 * 1024) return bail('frame_too_large');
        if (buf.length < off + len) return; const data = buf.subarray(off, off + len); buf = buf.subarray(off + len);
        if (op === 9) { frame(10, data); continue; } if (op === 10) continue;
        if (op === 8) { dead = true; ws.onclose && ws.onclose('closed_by_peer'); return; }
        if (op === 1 || op === 2) { if (fin) emit(op, data); else frag = { op, parts: [Buffer.from(data)] }; continue; }
        if (op === 0 && frag) { frag.parts.push(Buffer.from(data)); if (fin) { const f = frag; frag = null; emit(f.op, Buffer.concat(f.parts)); } continue; }
        return bail('protocol_error');
      }
    }
    const emit = (op, data) => { if (op === 1 && ws.onmessage) ws.onmessage(data.toString('utf-8')); };
    const bail = (why) => { dead = true; try { destroy(); } catch {} ws.onclose && ws.onclose(why); };
    onEnd((why) => { if (!open) { clearTimeout(timer); reject(new Error(`closed_during_handshake:${why || ''}`)); } else if (!dead) { dead = true; ws.onclose && ws.onclose(why || 'eof'); } });
    onData((d) => {
      if (!open) {
        head = Buffer.concat([head, d]); const i = head.indexOf('\r\n\r\n'); if (i < 0) { if (head.length > 16384) reject(new Error('handshake_too_large')); return; }
        const text = head.subarray(0, i).toString('latin1'); const rest = head.subarray(i + 4);
        if (!/^HTTP\/1\.1 101 /.test(text)) { clearTimeout(timer); dead = true; try { destroy(); } catch {} return reject(new Error(`ws_handshake_refused: ${text.split('\r\n')[0].slice(0, 80)}`)); }
        const want = createHash('sha1').update(key + GUID).digest('base64'); const m = /^sec-websocket-accept:\s*(.+)$/im.exec(text);
        if (!m || m[1].trim() !== want) { clearTimeout(timer); return reject(new Error('ws_bad_accept')); }
        open = true; clearTimeout(timer); resolve(ws); if (rest.length) { buf = Buffer.from(rest); setImmediate(parse); } return;
      }
      buf = Buffer.concat([buf, d]); parse();
    });
    const extra = Object.entries(headers).map(([k, v]) => `${k}: ${v}\r\n`).join('');
    write(Buffer.from(`GET ${path} HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n${extra}\r\n`));
  });
}
// newline-delimited JSON over a stream (fallback for a proxy that does not want WebSocket frames)
function jsonlOverStream({ write, onData, onEnd, destroy }) {
  let buf = ''; const ws = { onmessage: null, onclose: null, send: (t) => write(Buffer.from(String(t) + '\n')), close: () => { try { destroy(); } catch {} } };
  onData((d) => { buf += d.toString('utf-8'); let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (line && ws.onmessage) ws.onmessage(line); } });
  onEnd((why) => ws.onclose && ws.onclose(why || 'eof'));
  return Promise.resolve(ws);
}
const sockStream = (sock) => ({ write: (b) => sock.write(b), onData: (f) => sock.on('data', f), onEnd: (f) => { sock.on('close', () => f('socket_closed')); sock.on('error', (e) => f(`socket_error:${e.code || e.message}`)); }, destroy: () => sock.destroy() });
function connectNet(target) {
  return new Promise((resolve, reject) => { const s = net.createConnection(target); const to = setTimeout(() => { s.destroy(); reject(new Error('connect_timeout')); }, 5000); s.once('connect', () => { clearTimeout(to); resolve(s); }); s.once('error', (e) => { clearTimeout(to); reject(e); }); });
}

async function openTransport() {
  if (opt['--ws']) {
    const u = new URL(opt['--ws']); if (u.protocol !== 'ws:') throw new Error('only ws:// loopback is supported (wss would need TLS)');
    if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(u.hostname)) throw new Error('refusing a non-loopback host: never expose or probe a remote unauthenticated app-server');
    const headers = {}; if (opt['--token-env']) { const t = process.env[opt['--token-env']]; if (!t) throw new Error(`env ${opt['--token-env']} is empty`); headers.Authorization = `Bearer ${t}`; }
    result.transport = { kind: 'ws', url: `${u.protocol}//${u.host}${u.pathname}`, auth: !!opt['--token-env'] };
    const s = await connectNet({ host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || 80) });
    return wsOverStream(sockStream(s), { host: u.host, path: u.pathname || '/', headers });
  }
  if (opt['--proxy']) {
    const bin = opt['--codex-bin'] || 'codex'; const args = ['app-server', 'proxy']; if (opt['--sock']) args.push('--sock', opt['--sock']);
    const mode = opt['--proxy-mode'] || 'ws'; result.transport = { kind: 'proxy', bin: basename(bin), args, mode };
    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: process.platform === 'win32' && !/\.exe$/i.test(bin) });
    let errText = ''; child.stderr.on('data', (d) => { errText = (errText + d.toString()).slice(-2000); });
    child.on('error', (e) => { errText += `\nspawn error: ${e.message}`; });
    process.on('exit', () => { try { child.kill(); } catch {} });
    const st = { write: (b) => child.stdin.write(b), onData: (f) => child.stdout.on('data', f), onEnd: (f) => child.on('close', (c) => f(`proxy_exited:${c} ${errText.trim().slice(-300)}`)), destroy: () => { try { child.kill(); } catch {} } };
    return mode === 'jsonl' ? jsonlOverStream(st) : wsOverStream(st);
  }
  if (opt['--pipe']) { result.transport = { kind: 'pipe', name: opt['--pipe'] }; const s = await connectNet(opt['--pipe']); return wsOverStream(sockStream(s)); }
  const sock = opt['--socket'] || join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'app-server-control', 'app-server-control.sock');
  if (process.platform === 'win32') throw new Error('on Windows use --proxy (AF_UNIX via codex), --pipe or --ws: Node cannot dial an AF_UNIX socket path on Windows');
  result.transport = { kind: 'unix', socket: opt['--full-paths'] ? sock : sock.replace(homedir(), '~') };
  const s = await connectNet(sock); return wsOverStream(sockStream(s));
}

// ---------------- JSON-RPC with allow-list ----------------
class Rpc {
  constructor(ws, allowed) { this.ws = ws; this.allowed = new Set(allowed); this.id = 1; this.pending = new Map(); this.serverRequests = []; this.notifications = new Map(); this.closed = null;
    ws.onmessage = (t) => { let m; try { m = JSON.parse(t); } catch { return; }
      if (m.id !== undefined && !m.method) { const p = this.pending.get(m.id); if (p) { this.pending.delete(m.id); m.error ? p.reject(Object.assign(new Error(`${m.error.message} (${m.error.code})`), { rpc: m.error })) : p.resolve(m.result); } }
      else if (m.id !== undefined && m.method) this.serverRequests.push(String(m.method).slice(0, 80));   // never answered
      else if (m.method) this.notifications.set(m.method, (this.notifications.get(m.method) || 0) + 1); };
    ws.onclose = (why) => { this.closed = why; for (const [, p] of this.pending) p.reject(new Error(`connection_closed:${why}`)); this.pending.clear(); };
  }
  call(method, params = {}, timeoutMs = 15000) {
    if (!this.allowed.has(method)) return Promise.reject(new Error(`method_not_allowed_by_kit:${method}`));
    if (this.closed) return Promise.reject(new Error(`connection_closed:${this.closed}`));
    return new Promise((resolve, reject) => { const id = this.id++; const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout:${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params })); });
  }
  notify(method, params = {}) { this.ws.send(JSON.stringify({ jsonrpc: '2.0', method, params })); }
}

const hash8 = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 8);
function threadSummary(th) {
  const preview = String(th.preview || '');
  const s = { id: th.id, name: th.name ?? null, status: th.status?.type ?? null, activeFlags: th.status?.activeFlags, ephemeral: th.ephemeral ?? null,
    source: th.source ?? null, threadSource: th.threadSource ?? null, originator: th.originator ?? null, cliVersion: th.cliVersion ?? null, model: th.model ?? null,
    canAcceptDirectInput: th.canAcceptDirectInput ?? null, previewLen: preview.length, previewHash: preview ? hash8(preview) : null,
    cwd: th.cwd ? (opt['--full-paths'] ? th.cwd : `…/${basename(th.cwd)}`) : null, updatedAt: th.updatedAt ?? null };
  if (opt['--show-preview']) s.preview = preview.slice(0, 120);
  return s;
}
async function loadedIds(rpc) {
  const ids = []; let cursor = null;
  for (let i = 0; i < 50; i++) { const r = await rpc.call('thread/loaded/list', cursor ? { cursor } : {}); for (const x of r?.data || []) ids.push(x); cursor = r?.nextCursor; if (!cursor) break; }
  return ids;
}
async function connect(allowed, experimental) {
  const ws = await openTransport(); const rpc = new Rpc(ws, allowed);
  const init = await rpc.call('initialize', { clientInfo: { name: 'a2a-desktop-kit-probe', title: 'A2A Desktop kit probe (read-only unless queue-test)', version: '1.0.0' }, capabilities: { experimentalApi: !!experimental } });
  rpc.notify('initialized', {});
  const ua = String(init?.userAgent || ''); const ver = (/\/(\d+\.\d+\.\d+[^\s]*)/.exec(ua) || [])[1] || null;
  const info = { userAgent: ua, appServerVersion: ver, originatorInUA: ua.split('/')[0] || null, platformFamily: init?.platformFamily ?? null, platformOs: init?.platformOs ?? null, codexHome: init?.codexHome ? (opt['--full-paths'] ? init.codexHome : init.codexHome.replace(homedir(), '~')) : null };
  step('initialize', info); log(`connected: app-server ${ver || '?'} (${info.originatorInUA}) on ${info.platformOs || '?'}`);
  return { rpc, info };
}
const ask = (q) => new Promise((res) => { const rl = readline.createInterface({ input: process.stdin, output: process.stdout }); rl.question(q, (a) => { rl.close(); res(String(a).trim()); }); });

// ---------------- commands ----------------
async function cmdList() {
  const { rpc } = await connect(READ_METHODS, false);
  const ids = await loadedIds(rpc); log(`loaded threads: ${ids.length}`);
  const threads = [];
  for (const id of ids) {
    try { const r = await rpc.call('thread/read', { threadId: id }); const s = threadSummary(r?.thread || { id });
      if (opt['--find']) s.matchesMarker = String(r?.thread?.preview || '').includes(opt['--find']) || String(r?.thread?.name || '').includes(opt['--find']);
      threads.push(s); }
    catch (e) { threads.push({ id, error: e.message.slice(0, 120) }); }
  }
  step('threads', { count: threads.length, threads });
  for (const t of threads) log(`${t.id}  status=${t.status}  source=${t.source}/${t.threadSource}  originator=${t.originator}  cli=${t.cliVersion}  eph=${t.ephemeral}${t.matchesMarker ? '  <-- MARKER' : ''}${t.preview !== undefined ? `  preview="${t.preview}"` : ''}`);
  const desktopish = threads.filter((t) => /desktop|app|electron|codex_app|chatgpt/i.test(`${t.originator} ${t.source}`));
  result.verdict = { loadedThreads: threads.length, threadsThatLookDesktopOriginated: desktopish.length, markerFound: opt['--find'] ? threads.some((t) => t.matchesMarker) : undefined, serverRequestsSeen: rpc.serverRequests.length, notificationKinds: Object.fromEntries(rpc.notifications) };
  log(`threads whose originator/source looks like the Desktop app: ${desktopish.length}`);
  if (opt['--find']) log(threads.some((t) => t.matchesMarker) ? `marker "${opt['--find']}" FOUND in a loaded thread` : `marker "${opt['--find']}" NOT found in any loaded thread`);
  rpc.ws.close(); finish(0);
}

async function cmdQueueTest() {
  const tid = opt['--thread']; const marker = opt['--marker'] || 'KIT-SCRATCH'; const timeoutS = Number(opt['--timeout'] || 180);
  if (!tid || !/^[0-9a-f-]{20,64}$/i.test(tid)) { console.error('queue-test needs --thread <UUID> (take it from `list --find KIT-SCRATCH`)'); finish(2); }
  const { rpc, info } = await connect([...READ_METHODS, ...QUEUE_METHODS], true);
  const ids = await loadedIds(rpc);
  if (!ids.includes(tid)) { log('the thread is NOT loaded in this app-server: nothing sent'); result.verdict = { sent: false, reason: 'thread_not_loaded' }; finish(3); }
  const th = (await rpc.call('thread/read', { threadId: tid }))?.thread || {}; const s = threadSummary(th);
  step('target', { thread: s });
  const status = th.status?.type;
  if (th.ephemeral) { log('thread is ephemeral (queue refuses those): nothing sent'); result.verdict = { sent: false, reason: 'ephemeral' }; finish(3); }
  if (!String(th.preview || '').includes(marker) && !String(th.name || '').includes(marker)) { log(`thread preview/name does not contain the scratch marker "${marker}": refusing (only a throwaway thread may be used)`); result.verdict = { sent: false, reason: 'marker_missing' }; finish(3); }
  if (status !== 'idle' && !opt['--allow-busy']) { log(`thread status is "${status}", not idle: refusing (re-run with --allow-busy for the busy-queue variant)`); result.verdict = { sent: false, reason: `status_${status}` }; finish(3); }
  const nonce = randomBytes(4).toString('hex'); const cuid = randomUUID();
  const text = `KIT-PING ${nonce}: harmless connectivity test from the A2A desktop kit. Reply with exactly KIT-PONG ${nonce} and nothing else. Do not run commands or call tools.`;
  console.log(`\nAbout to queue ONE message into thread ${tid}\n  status: ${status}  app-server: ${info.appServerVersion}\n  text: "${text}"\nThis is the only write this kit performs.`);
  if (!opt['--yes-i-am-a-selftest']) { const a = await ask(`Type the last 6 characters of the thread id to confirm (anything else aborts): `); if (a !== tid.slice(-6)) { log('aborted: nothing sent'); result.verdict = { sent: false, reason: 'not_confirmed' }; finish(4); } }
  const t0 = Date.now(); let add;
  try { add = await rpc.call('thread/queue/add', { threadId: tid, clientUserMessageId: cuid, input: [{ type: 'text', text, text_elements: [] }] }); }
  catch (e) { log(`thread/queue/add FAILED: ${e.message}`); result.verdict = { sent: false, reason: 'queue_add_error', error: e.message.slice(0, 200), rpc: e.rpc }; finish(5); }
  const qid = add?.queuedSubmission?.id || add?.id || null; step('queue_add', { ms: Date.now() - t0, queuedSubmissionId: qid, clientUserMessageId: cuid, nonce });
  log(`queued (id ${qid}); polling thread/read for our clientId every 1 s, up to ${timeoutS} s`);
  let startedMs = null; let turnId = null; let doneMs = null; let reply = null; let stillQueued = true;
  while (Date.now() - t0 < timeoutS * 1000) {
    await new Promise((r) => setTimeout(r, 1000));
    try {
      if (stillQueued) { const q = await rpc.call('thread/queue/list', { threadId: tid }); stillQueued = (q?.data || []).some((x) => x.clientUserMessageId === cuid || (qid && x.id === qid)); }
      const r = await rpc.call('thread/read', { threadId: tid, includeTurns: true });
      for (const turn of r?.thread?.turns || []) {
        const items = turn.items || [];
        if (items.some((it) => it?.type === 'userMessage' && it.clientId === cuid)) {
          if (startedMs === null) { startedMs = Date.now() - t0; turnId = turn.id; log(`turn STARTED +${(startedMs / 1000).toFixed(1)} s (turn ${turnId})`); step('started', { ms: startedMs, turnId }); }
          const am = items.filter((it) => it?.type === 'agentMessage').map((it) => String(it.text || '')).join('\n');
          if (am.includes(`KIT-PONG ${nonce}`) && doneMs === null) { doneMs = Date.now() - t0; reply = am.slice(0, 200); log(`agent replied +${(doneMs / 1000).toFixed(1)} s: ${reply}`); step('replied', { ms: doneMs, reply }); }
        }
      }
      if (doneMs !== null) break;
    } catch (e) { step('poll_error', { error: e.message.slice(0, 160) }); if (rpc.closed) break; }
  }
  if (startedMs === null && stillQueued && !opt['--yes-i-am-a-selftest']) {
    log('our item is still queued and never started.');
    const a = await ask('Delete OUR queued item now (only ours; y/N)? ');
    if (/^y/i.test(a) && qid) { try { await rpc.call('thread/queue/delete', { threadId: tid, queuedSubmissionId: qid }); log('deleted our queued item'); step('deleted_own_item', { queuedSubmissionId: qid }); } catch (e) { log(`delete failed: ${e.message}`); } }
  }
  let visible = 'not_asked';
  if (startedMs !== null && !opt['--yes-i-am-a-selftest']) visible = (await ask('\nLook at the Desktop app: is KIT-PING/KIT-PONG visible in that thread WITHOUT reloading? (y/n/reload-needed) ')).toLowerCase();
  result.verdict = { sent: true, started: startedMs !== null, startedMs, replied: doneMs !== null, repliedMs: doneMs, turnId, stillQueuedAtEnd: stillQueued, visibleInDesktopUI: visible, serverRequestsSeenNotAnswered: rpc.serverRequests, pass: startedMs !== null && doneMs !== null && (opt['--yes-i-am-a-selftest'] ? true : /^y/.test(visible)) };
  log(`VERDICT: ${result.verdict.pass ? 'PASS' : 'FAIL/PARTIAL'} ${JSON.stringify({ started: result.verdict.started, replied: result.verdict.replied, visible })}`);
  rpc.ws.close(); finish(result.verdict.pass ? 0 : 1);
}

(cmd === 'list' ? cmdList() : cmdQueueTest()).catch((e) => { log(`ERROR: ${e.message}`); step('error', { error: e.message.slice(0, 300), code: e.code }); result.verdict = { error: e.code || e.message.slice(0, 120) }; finish(10); });
