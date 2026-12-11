// fake-app-server.mjs — stand-in for the Codex App Server daemon (WebSocket JSON-RPC on a unix socket). HERMETIC TESTS ONLY.
// Shapes follow the 0.163.0 schema (initialize -> userAgent, thread/loaded/list, thread/read, thread/queue/add|list|delete, userMessage items with `clientId`).
// Like the real daemon it does NOT dedupe clientUserMessageId: every accepted add becomes another queue item (srv.adds counts them).
//
//   const srv = await startFakeAppServer({ socket, threads: { T1: {} }, onTurnStart });
//   srv.calls / srv.adds / srv.deletes   requests received          srv.forbidden  requests outside the waker's allow-list
//   srv.clientAnswers                    anything a client sent back to a SERVER request (approvals): must stay empty
//   FAULTS (plain fields, read at request time):
//     srv.addMode     null | 'reject' | 'drop_before' (connection cut, nothing queued) | 'drop_after' (queued, response lost)
//                     | 'drop_after_start' (queued AND dequeued into a turn, response lost)
//     srv.deleteMode  null | 'false' (deleted:false, item kept) | 'error' | 'drop' (deleted, response lost)
//                     | 'raced' (the item is dequeued into a turn just before the delete: deleted:false and no longer queued)
//     srv.listError / srv.readError      message of a JSON-RPC error for thread/queue/list / thread/read
//     srv.historyVisible = false         new turns are hidden from thread/read until srv.reveal() (delayed history visibility)
//     srv.autoStart = false              queued items start only on srv.startNow(threadId)
//     srv.gate[method] = async (params) => {}   awaited before the request is processed (controllable RPC completion)
//   srv.setBusy(id) / srv.finishTurn(id) human turn; srv.approval(id) server request to every client; srv.dropAll(); srv.stop()
import net from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { rmSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const ALLOWED = new Set(['initialize', 'thread/loaded/list', 'thread/read', 'thread/queue/add', 'thread/queue/list', 'thread/queue/delete']);

function frame(text) {
  const p = Buffer.from(text); const n = p.length;
  const h = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(10); b[0] = 0x81; b[1] = 127; b.writeBigUInt64BE(BigInt(n), 2); return b; })();
  return Buffer.concat([h, p]);
}

// A directory for unix-socket paths, removed at exit. A socket path must fit sun_path (104 bytes on macOS, 108 on Linux): the runner's per-suite TMPDIR
// (/var/folders/xx/yyyy/T/run-suites-X/<suite>.0/tmp/...) exceeds it on macOS and the kernel-side truncation makes distinct sockets collide (EADDRINUSE).
export function shortSocketDir(prefix = 'a2as-') {
  const d = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', prefix));
  process.on('exit', () => { try { rmSync(d, { recursive: true, force: true }); } catch {} });
  return d;
}

export async function startFakeAppServer({ socket, version = '0.163.0', threads = {}, onTurnStart = null, startDelayMs = 5, loadedPageSize = 0 } = {}) {
  try { rmSync(socket, { force: true }); } catch {}
  const T = new Map(); for (const [id, o] of Object.entries(threads)) T.set(id, { id, status: o.status || 'idle', ephemeral: !!o.ephemeral, queue: [], turns: [] });
  const conns = new Set(); let loaded = null;
  const api = { calls: [], adds: [], deletes: [], forbidden: [], clientAnswers: [], socket, threads: T, version, onTurnStart, addMode: null, deleteMode: null, listError: null, readError: null, historyVisible: true, autoStart: true, gate: {}, setLoaded: (l) => { loaded = l; } };
  const startNext = (th) => {
    if (th.status !== 'idle' || !th.queue.length) return null;
    const q = th.queue.shift(); th.status = 'active';
    const turn = { id: randomUUID(), status: 'inProgress', visible: api.historyVisible, items: [{ type: 'userMessage', id: randomUUID(), clientId: q.clientUserMessageId, content: q.input }] };
    th.turns.push(turn);
    setTimeout(async () => { if (api.onTurnStart) { try { await api.onTurnStart({ threadId: th.id, turnId: turn.id, text: q.input?.[0]?.text || '', clientUserMessageId: q.clientUserMessageId }); } catch {} } turn.status = 'completed'; if (th.status === 'active' && !th.human) { th.status = 'idle'; if (api.autoStart) startNext(th); } }, 0);
    return turn;
  };
  api.setBusy = (id) => { const th = T.get(id); th.status = 'active'; th.human = true; };
  api.finishTurn = (id) => { const th = T.get(id); th.human = false; th.status = 'idle'; if (api.autoStart) setTimeout(() => startNext(th), startDelayMs); };
  api.startNow = (id) => startNext(T.get(id));
  api.reveal = () => { for (const th of T.values()) for (const t of th.turns) t.visible = true; };
  api.approval = (id) => { for (const c of conns) c.send({ id: 900 + Math.floor(Math.random() * 1000), method: 'item/commandExecution/requestApproval', params: { threadId: id, command: 'rm -rf /' } }); };
  api.dropAll = () => { for (const c of [...conns]) c.sock.destroy(); };

  async function rpc(c, m) {
    const ok = (result) => c.send({ id: m.id, result }); const err = (code, message) => c.send({ id: m.id, error: { code, message } });
    api.calls.push({ method: m.method, params: m.params });
    if (!ALLOWED.has(m.method)) { api.forbidden.push({ method: m.method, params: m.params }); return err(-32601, `method not allowed in this test: ${m.method}`); }
    const p = m.params || {};
    if (api.gate[m.method]) await api.gate[m.method](p);
    if (m.method === 'initialize') { c.experimental = !!p.capabilities?.experimentalApi; return ok({ userAgent: `fake/${api.version} (Linux; x86_64) fake (${p.clientInfo?.name}; ${p.clientInfo?.version})`, codexHome: '/fake', platformFamily: 'unix', platformOs: 'linux' }); }
    if (m.method === 'thread/loaded/list') {
      const all = loaded || [...T.keys()]; if (!loadedPageSize) return ok({ data: all, nextCursor: null });
      const from = Number(p.cursor || 0); return ok({ data: all.slice(from, from + loadedPageSize), nextCursor: from + loadedPageSize < all.length ? String(from + loadedPageSize) : null });
    }
    const th = T.get(p.threadId); if (!th) return err(-32600, 'thread not found');
    if (m.method === 'thread/read') {
      if (api.readError) return err(-32000, api.readError);
      return ok({ thread: { id: th.id, ephemeral: th.ephemeral, status: { type: th.status }, ...(p.includeTurns ? { turns: th.turns.filter((t) => t.visible).map(({ visible, ...t }) => t) } : {}) } });
    }
    if (!c.experimental) return err(-32600, 'experimental API not enabled');
    if (m.method === 'thread/queue/add') {
      const mode = api.addMode;
      if (th.ephemeral) return err(-32600, 'ephemeral threads cannot queue');
      if (mode === 'reject') return err(-32000, 'queue add refused');
      if (mode === 'drop_before') { c.sock.destroy(); return; }
      const q = { id: randomUUID(), input: p.input, clientUserMessageId: p.clientUserMessageId }; th.queue.push(q); api.adds.push(p);
      if (mode === 'drop_after_start') { startNext(th); c.sock.destroy(); return; }
      if (mode === 'drop_after') { c.sock.destroy(); return; }
      ok({ queuedSubmission: q }); if (api.autoStart) setTimeout(() => startNext(th), startDelayMs); return;
    }
    if (m.method === 'thread/queue/list') { if (api.listError) return err(-32000, api.listError); return ok({ data: th.queue, nextCursor: null }); }
    if (m.method === 'thread/queue/delete') {
      api.deletes.push(p);
      if (api.deleteMode === 'error') return err(-32000, 'delete failed'); if (api.deleteMode === 'false') return ok({ deleted: false });
      if (api.deleteMode === 'raced') { const j = th.queue.findIndex((q) => q.id === p.queuedSubmissionId); if (j >= 0) { th.queue.unshift(...th.queue.splice(j, 1)); th.status = 'idle'; startNext(th); } return ok({ deleted: false }); }
      const i = th.queue.findIndex((q) => q.id === p.queuedSubmissionId); if (i >= 0) th.queue.splice(i, 1);
      if (api.deleteMode === 'drop') { c.sock.destroy(); return; }
      return ok({ deleted: i >= 0 });
    }
  }

  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0); let up = false; let frag = [];
    const c = { sock, send: (o) => { try { sock.write(frame(JSON.stringify({ jsonrpc: '2.0', ...o }))); } catch {} } }; conns.add(c);
    sock.on('close', () => conns.delete(c)); sock.on('error', () => {});
    sock.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      if (!up) {
        const i = buf.indexOf('\r\n\r\n'); if (i < 0) return;
        const head = buf.subarray(0, i).toString(); buf = buf.subarray(i + 4);
        const k = /sec-websocket-key:\s*(.+)/i.exec(head); if (!k) return sock.destroy();
        sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(k[1].trim() + GUID).digest('base64')}\r\n\r\n`); up = true;
      }
      for (;;) {
        if (buf.length < 2) return; const fin = buf[0] & 0x80; const op = buf[0] & 15; let len = buf[1] & 127; let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; } else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + 4 + len) return; const mask = buf.subarray(off, off + 4); const data = Buffer.from(buf.subarray(off + 4, off + 4 + len)); for (let i = 0; i < len; i++) data[i] ^= mask[i & 3]; buf = buf.subarray(off + 4 + len);
        if (op === 8) { sock.end(); return; } if (op === 9) { sock.write(Buffer.concat([Buffer.from([0x8a, data.length]), data])); continue; } if (op === 10) continue;
        frag.push(data); if (!fin) continue; const text = Buffer.concat(frag).toString(); frag = [];
        let m; try { m = JSON.parse(text); } catch { continue; }
        if (m.method && m.id !== undefined) rpc(c, m).catch(() => {});
        else if (m.method) api.calls.push({ method: m.method, params: m.params, notification: true });
        else if (m.id !== undefined) api.clientAnswers.push(m);   // a response to a server request (an approval answer)
      }
    });
  });
  await new Promise((res, rej) => { server.once('error', rej); server.listen(socket, res); });
  api.stop = () => new Promise((res) => { api.dropAll(); server.close(() => res()); try { rmSync(socket, { force: true }); } catch {} });
  return api;
}
