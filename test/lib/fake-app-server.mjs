// fake-app-server.mjs — protocol-faithful stand-in for the Codex App Server daemon (WebSocket JSON-RPC on a unix socket).
// Shapes follow the 0.163.0 schema and the recorded spike logs (initialize → userAgent, thread/loaded/list, thread/read,
// thread/queue/add|list|delete, userMessage items with `clientId`). HERMETIC TESTS ONLY — never started by production code.
//
//   const srv = await startFakeAppServer({ socket, version: '0.163.0', threads: { T1: { status: 'idle' } }, onTurnStart });
//   srv.calls        every JSON-RPC request received [{method, params}]   srv.forbidden  requests outside the waker's allow-list
//   srv.clientAnswers  anything a client sent back to a SERVER request (approvals): must stay empty
//   srv.finishTurn(threadId)  end a busy (human) turn → the queue drains   srv.setBusy(threadId)  start a human turn
//   srv.approval(threadId)    send an approval request to every client      srv.dropAll()  cut every connection   srv.stop()
// Desktop-style extensions (test/a2a-codex-desktop.test.mjs; defaults keep the old behaviour):
//   threads: { T: { loaded: false } }  a persisted but unloaded thread (status notLoaded, not in thread/loaded/list)
//   durableQueue: true   thread/queue/add on an UNLOADED thread is accepted and persisted; it runs when srv.loadThread(T) (a resume) happens
//   srv.loadThread(T) / srv.unloadThread(T)      notifications: thread/queue/changed, turn/started, item/started, turn/completed
//   srv.dropNextAddResponse = true   accept + persist the next queue/add, then cut the connection before answering (lost response)
//   srv.loseNextAdd = true           cut the connection on the next queue/add WITHOUT persisting it (truly lost)
//   a client that sends the notification `fake/embedded` is a PRIVATE server on the same store (codex queue's embedded mode): its
//   thread/loaded/list is empty and every thread reads as notLoaded, but its queue writes land in the shared durable queue
import net from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const ALLOWED = new Set(['initialize', 'thread/loaded/list', 'thread/read', 'thread/queue/add', 'thread/queue/list', 'thread/queue/delete']);

function frame(text) {
  const p = Buffer.from(text); const n = p.length;
  const h = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(10); b[0] = 0x81; b[1] = 127; b.writeBigUInt64BE(BigInt(n), 2); return b; })();
  return Buffer.concat([h, p]);
}

export async function startFakeAppServer({ socket, version = '0.163.0', threads = {}, onTurnStart = null, startDelayMs = 20, autoStart = true, rejectDuplicateCuid = false, addError = null, loadedPageSize = 0, durableQueue = false } = {}) {
  try { rmSync(socket, { force: true }); } catch {}
  const T = new Map(); for (const [id, o] of Object.entries(threads)) T.set(id, { id, status: o.status || 'idle', ephemeral: !!o.ephemeral, loaded: o.loaded !== false, queue: [], turns: [], seen: new Set(), desktopPrivate: !!o.desktopPrivate, paused: !!o.paused });
  const calls = []; const forbidden = []; const clientAnswers = []; const conns = new Set(); let loaded = null;
  const api = { calls, forbidden, clientAnswers, socket, threads: T, version, setLoaded: (l) => { loaded = l; }, listError: null };
  const loadedList = () => loaded || [...T.keys()].filter((k) => T.get(k).loaded);
  const broadcast = (method, params) => { for (const c of conns) if (c.experimental) c.send({ method, params }); };
  const startNext = (th) => {
    if (!th.loaded || th.status !== 'idle' || !th.queue.length || th.paused) return;
    if (th.desktopPrivate && !api.desktopSeesStoreWrites) return;   // a Desktop-held private server does NOT necessarily run what another server wrote to the store
    const q = th.queue.shift(); th.status = 'active';
    const turn = { id: randomUUID(), status: 'inProgress', items: [{ type: 'userMessage', id: randomUUID(), clientId: q.clientUserMessageId, content: q.input }] };
    th.turns.push(turn); api.started.push({ threadId: th.id, turnId: turn.id, clientUserMessageId: q.clientUserMessageId, at: Date.now() });
    broadcast('thread/queue/changed', { threadId: th.id }); broadcast('turn/started', { threadId: th.id, turn: { id: turn.id } }); broadcast('item/started', { threadId: th.id, turnId: turn.id, item: turn.items[0] });
    setTimeout(async () => { if (onTurnStart) { try { await onTurnStart({ threadId: th.id, turnId: turn.id, text: q.input?.[0]?.text || '', clientUserMessageId: q.clientUserMessageId }); } catch {} } if (api.holdTurns) return; turn.status = 'completed'; broadcast('turn/completed', { threadId: th.id, turn: { id: turn.id, status: 'completed' } }); if (th.status === 'active' && !th.human) { th.status = 'idle'; startNext(th); } }, 0);
  };
  api.setBusy = (id) => { const th = T.get(id); th.status = 'active'; th.human = true; };
  api.finishTurn = (id) => { const th = T.get(id); th.human = false; th.status = 'idle'; if (autoStart) setTimeout(() => startNext(th), startDelayMs); };
  api.startNow = (id) => startNext(T.get(id));
  api.injectTurn = (id, text) => { T.get(id).turns.push({ id: randomUUID(), status: 'completed', items: [{ type: 'userMessage', id: randomUUID(), content: [{ type: 'text', text }] }] }); };
  api.started = [];
  api.loadThread = (id) => { const th = T.get(id); th.loaded = true; if (th.status === 'notLoaded') th.status = 'idle'; if (autoStart) setTimeout(() => startNext(th), startDelayMs); };
  api.unloadThread = (id) => { const th = T.get(id); th.loaded = false; };
  api.completeAll = (id) => { const th = T.get(id); for (const t of th.turns) t.status = 'completed'; if (!th.human) { th.status = 'idle'; startNext(th); } };
  api.approval = (id) => { for (const c of conns) c.send({ id: 900 + Math.floor(Math.random() * 1000), method: 'item/commandExecution/requestApproval', params: { threadId: id, command: 'rm -rf /' } }); };
  api.dropAll = () => { for (const c of [...conns]) c.sock.destroy(); };
  // upstream: an interrupt (and a warm or cold resume) leaves the queue PAUSED; only an operator `thread/queue/start` releases it (never sent by the adapter)
  api.interrupt = (id) => { const th = T.get(id); th.paused = true; th.human = false; th.status = 'idle'; for (const t of th.turns) if (t.status === 'inProgress') t.status = 'interrupted'; };
  api.queueStart = (id) => { const th = T.get(id); th.paused = false; startNext(th); };
  api.connections = 0; api.desktopSeesStoreWrites = false;
  api.vanishQueue = (id) => { T.get(id).queue.length = 0; };

  function rpc(c, m) {
    const ok = (result) => c.send({ id: m.id, result }); const err = (code, message) => c.send({ id: m.id, error: { code, message } });
    calls.push({ method: m.method, params: m.params });
    if (!ALLOWED.has(m.method)) { forbidden.push({ method: m.method, params: m.params }); return err(-32601, `method not allowed in this test: ${m.method}`); }
    const p = m.params || {};
    if (m.method === 'initialize') { c.experimental = !!p.capabilities?.experimentalApi; return ok({ userAgent: `fake/${version} (Linux; x86_64) fake (${p.clientInfo?.name}; ${p.clientInfo?.version})`, codexHome: '/fake', platformFamily: 'unix', platformOs: 'linux' }); }
    if (api.holdRead && (m.method === 'thread/loaded/list' || m.method === 'thread/read')) return;   // hung observer (tests)
    if (m.method === 'thread/loaded/list') {
      const all = c.embedded ? [] : loadedList(); if (!loadedPageSize) return ok({ data: all, nextCursor: null });
      const from = Number(p.cursor || 0); const next = from + loadedPageSize < all.length ? String(from + loadedPageSize) : null; return ok({ data: all.slice(from, from + loadedPageSize), nextCursor: next });
    }
    const th = T.get(p.threadId); if (!th) return err(-32600, 'thread not found');
    const st = (!th.loaded || c.embedded) ? 'notLoaded' : th.status;
    if (m.method === 'thread/read') return ok({ thread: { id: th.id, ephemeral: th.ephemeral, status: { type: st, ...(st === 'active' ? { activeFlags: [] } : {}) }, ...(p.includeTurns ? { turns: th.turns } : {}) } });
    if (!c.experimental) return err(-32600, 'experimental API not enabled');
    if (m.method === 'thread/queue/add') {
      if (th.ephemeral) return err(-32600, 'ephemeral threads cannot queue');
      if (!th.loaded && !durableQueue) return err(-32600, 'thread not loaded');
      if (api.holdAdd) return;   // accept nothing, answer nothing: a submit in progress hangs
      if (api.loseNextAdd) { api.loseNextAdd = false; c.sock.destroy(); return; }
      if (addError) return err(-32000, addError);
      if (rejectDuplicateCuid && th.seen.has(p.clientUserMessageId)) return err(-32600, 'duplicate clientUserMessageId');
      th.seen.add(p.clientUserMessageId);
      const q = { id: randomUUID(), input: p.input, clientUserMessageId: p.clientUserMessageId }; th.queue.push(q);
      broadcast('thread/queue/changed', { threadId: th.id });
      if (api.dropNextAddResponse) { api.dropNextAddResponse = false; c.sock.destroy(); } else ok({ queuedSubmission: q });
      if (autoStart) setTimeout(() => startNext(th), startDelayMs); return;
    }
    if (m.method === 'thread/queue/list') { if (api.listError) return err(-32000, api.listError); return ok({ data: th.queue, nextCursor: null }); }
    if (m.method === 'thread/queue/delete') { const i = th.queue.findIndex((q) => q.id === p.queuedSubmissionId); if (i >= 0) th.queue.splice(i, 1); return ok({ deleted: i >= 0 }); }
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
        sock.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(k[1].trim() + GUID).digest('base64')}\r\n\r\n`); up = true; api.connections++;
      }
      for (;;) {
        if (buf.length < 2) return; const fin = buf[0] & 0x80; const op = buf[0] & 15; let len = buf[1] & 127; let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; } else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + 4 + len) return; const mask = buf.subarray(off, off + 4); const data = Buffer.from(buf.subarray(off + 4, off + 4 + len)); for (let i = 0; i < len; i++) data[i] ^= mask[i & 3]; buf = buf.subarray(off + 4 + len);
        if (op === 8) { sock.end(); return; } if (op === 9) { sock.write(Buffer.concat([Buffer.from([0x8a, data.length]), data])); continue; } if (op === 10) continue;
        frag.push(data); if (!fin) continue; const text = Buffer.concat(frag).toString(); frag = [];
        let m; try { m = JSON.parse(text); } catch { continue; }
        if (m.method && m.id !== undefined) rpc(c, m);
        else if (m.method) { if (m.method === 'fake/embedded') c.embedded = true; calls.push({ method: m.method, params: m.params, notification: true }); }
        else if (m.id !== undefined) clientAnswers.push(m);   // a response to a server request (approval answer)
      }
    });
  });
  await new Promise((res, rej) => { server.once('error', rej); server.listen(socket, res); });
  api.stop = () => new Promise((res) => { api.dropAll(); server.close(() => res()); try { rmSync(socket, { force: true }); } catch {} });
  return api;
}
