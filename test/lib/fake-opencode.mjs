// fake-opencode.mjs — a protocol-shaped fake of `opencode serve` on node:http (loopback, no model, no real OpenCode).
// Routes: GET /global/health, GET /session/{id}, GET /session/status, GET /session/{id}/message, POST /session/{id}/prompt_async,
//         GET /permission, POST /permission/{id}/reply (must NEVER be called by the waker: it is logged), GET /event (SSE).
// Behaviour reproduced from the 2026-12-03 spike: prompt_async returns 204 at once; a prompt sent while busy is accepted and MERGED
// (both user messages in the transcript, ONE answer, for the last one); sessions and messages survive stop()/start().
// Shapes checked against a real `opencode serve` 1.19.6 on loopback (no model turn; 2026-12-04):
//   - messageID only has to start with "msg" (400 otherwise); a re-posted EXISTING id is UPSERTED: its parts are appended, time.created moves to
//     now, the events fire again and the prompt loop runs again (here: the session turns busy again) — it is NOT ignored
//   - GET /session/{id}/message returns the WHOLE transcript unless ?limit=N (the newest N, ascending) and pages older with ?before=<cursor>
//     from the X-Next-Cursor / Link headers; info carries time.created
//   - SSE frames are `data: {"id":"evt_…","type":…,"properties":{"sessionID":…,…}}`; message.updated has properties.info.id,
//     message.part.updated has properties.part.messageID; server.heartbeat every ~10 s
//   - GET /permission is an array of {id:"per_…", sessionID, permission, patterns, metadata, always, tool?}
import http from 'node:http';

export class FakeOpencode {
  constructor({ password = null, user = 'opencode', version = '1.19.6', sessions = ['ses_ABCDEFGH1234'] } = {}) {
    this.password = password; this.user = user; this.version = version;
    this.sessions = new Map(sessions.map((id) => [id, { id, messages: [], busyUntil: 0 }]));
    this.reqs = []; this.posts = []; this.permissionReplies = []; this.permissions = []; this.clients = new Set();
    this.ctl = { mode: 'ok', turnMs: 150, recordDelayMs: 0, sseEnabled: true };   // mode: ok | hide (204 but never recorded) | dropAfterRecord (record, then reset the socket) | fail500
    this.server = null; this.port = 0; this.seq = 0;
  }
  get url() { return `http://127.0.0.1:${this.port}`; }
  isBusy(id) { const s = this.sessions.get(id); return !!s && (Date.now() < s.busyUntil || this.forcedBusy === id); }
  // n human/assistant messages at time `atMs` (default now): a long transcript after (or before) our pointer
  addHistory(id, n, atMs = Date.now()) { const s = this.sessions.get(id); for (let i = 0; i < n; i++) { const mid = `msg_${((BigInt(atMs) * 4096n + BigInt(i % 4096)) & 0xffffffffffffn).toString(16).padStart(12, '0')}H${String(++this.seq).padStart(13, '0')}`; s.messages.push({ info: { id: mid, sessionID: id, role: i % 2 ? 'assistant' : 'user', time: { created: atMs } }, parts: [{ id: `prt_${this.seq}`, messageID: mid, sessionID: id, type: 'text', text: 'x'.repeat(200) }] }); } }
  setBusy(id, on) { this.forcedBusy = on ? id : null; }
  emit(type, properties) { const d = `data: ${JSON.stringify({ id: `evt_${++this.seq}`, type, properties })}\n\n`; for (const c of this.clients) { try { c.write(d); } catch {} } }
  async start(port = 0) {
    this.server = http.createServer((req, res) => this.handle(req, res));
    await new Promise((r) => this.server.listen(port, '127.0.0.1', r)); this.port = this.server.address().port; return this;
  }
  async stop() {
    for (const c of this.clients) { try { c.end(); c.destroy(); } catch {} } this.clients.clear();
    if (this.server) { this.server.closeAllConnections?.(); await new Promise((r) => this.server.close(r)); this.server = null; }
  }
  authOk(req) {
    if (!this.password) return true;
    const h = String(req.headers.authorization || ''); if (!h.startsWith('Basic ')) return false;
    return Buffer.from(h.slice(6), 'base64').toString('utf-8') === `${this.user}:${this.password}`;
  }
  handle(req, res) {
    const url = new URL(req.url, 'http://x'); const path = url.pathname; const authed = this.authOk(req);
    this.reqs.push({ method: req.method, path, authed, t: Date.now() });
    if (!authed) { res.writeHead(401, { 'content-type': 'application/json' }); res.end('{"error":"unauthorized"}'); return; }
    const json = (code, o) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    let m;
    if (req.method === 'GET' && path === '/global/health') return json(200, { healthy: true, version: this.version });
    if (req.method === 'GET' && path === '/session/status') { const o = {}; for (const [id] of this.sessions) if (this.isBusy(id)) o[id] = { type: 'busy' }; return json(200, o); }
    if (req.method === 'GET' && path === '/permission') return json(200, this.permissions);
    if (req.method === 'POST' && (m = /^\/permission\/([^/]+)\/reply$/.exec(path))) { this.permissionReplies.push(m[1]); return json(200, true); }
    if (req.method === 'GET' && path === '/event') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' }); res.write(`data: ${JSON.stringify({ type: 'server.connected', properties: {} })}\n\n`);
      if (this.ctl.sseEnabled) this.clients.add(res); req.on('close', () => this.clients.delete(res)); return;
    }
    if (req.method === 'GET' && (m = /^\/session\/([^/]+)$/.exec(path))) { const s = this.sessions.get(m[1]); return s ? json(200, { id: s.id, title: 'fake', directory: '/tmp/x' }) : json(404, { name: 'NotFoundError' }); }
    if (req.method === 'GET' && (m = /^\/session\/([^/]+)\/message$/.exec(path))) {
      const s = this.sessions.get(m[1]); if (!s) return json(404, { name: 'NotFoundError' });
      const lim = url.searchParams.get('limit'); if (lim === null) { this.fullHistoryReads = (this.fullHistoryReads || 0) + 1; return json(200, s.messages); }
      // real ordering: by time.created then id (ascending); a page = the newest `limit` messages strictly older than the cursor
      const all = [...s.messages].sort((a, b) => (a.info.time.created - b.info.time.created) || (a.info.id < b.info.id ? -1 : 1));
      let end = all.length; const bf = url.searchParams.get('before');
      if (bf) { let c; try { c = JSON.parse(Buffer.from(bf, 'base64').toString('utf-8')); } catch { return json(400, { name: 'BadRequest' }); } end = all.findIndex((x) => x.info.id === c.id); if (end < 0) end = 0; }
      const n = Math.max(0, Number(lim) || 0); const start = Math.max(0, end - n); const page = all.slice(start, end);
      const hdr = { 'content-type': 'application/json' };
      if (start > 0 && page.length) { const cur = Buffer.from(JSON.stringify({ id: page[0].info.id, time: page[0].info.time.created })).toString('base64'); hdr['x-next-cursor'] = this.ctl.badCursor ? 'not a cursor!' : cur; }
      this.pageReads = (this.pageReads || 0) + 1; res.writeHead(200, hdr); res.end(JSON.stringify(page)); return;
    }
    if (req.method === 'POST' && (m = /^\/session\/([^/]+)\/prompt_async$/.exec(path))) {
      const s = this.sessions.get(m[1]); if (!s) return json(404, { name: 'NotFoundError' });
      const chunks = []; req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let b; try { b = JSON.parse(Buffer.concat(chunks).toString('utf-8')); } catch { return json(400, { error: 'bad json' }); }
        if (b.messageID !== undefined && !/^msg/.test(String(b.messageID))) return json(400, { name: 'BadRequest' });
        if (b.messageID === undefined) b.messageID = `msg_${((BigInt(Date.now()) * 4096n + BigInt(++this.seq % 4096)) & 0xffffffffffffn).toString(16).padStart(12, '0')}${'A'.repeat(14)}`;
        const text = (b.parts || []).filter((p) => p.type === 'text').map((p) => p.text).join('\n');
        const wasBusy = this.isBusy(s.id);
        this.posts.push({ sessionId: s.id, messageID: b.messageID, text, wasBusy, body: b, t: Date.now() });
        if (this.ctl.mode === 'fail500') return json(500, { error: 'boom' });
        if (this.ctl.mode === 'hide') { res.writeHead(204); res.end(); return; }
        const record = () => {
          const ex = s.messages.find((x) => x.info.id === b.messageID); const part = { id: `prt_${++this.seq}`, messageID: b.messageID, sessionID: s.id, type: 'text', text };
          if (ex) { ex.parts.push(part); ex.info.time.created = Date.now(); this.upserts = (this.upserts || 0) + 1; }   // real 1.19.6: an existing id is upserted, not ignored
          else s.messages.push({ info: { id: b.messageID, sessionID: s.id, role: 'user', time: { created: Date.now() } }, parts: [part] });
          s.busyUntil = Date.now() + this.ctl.turnMs;   // merge semantics: a busy session just extends the running turn (an upsert re-runs the loop)
          this.emit('message.updated', { sessionID: s.id, info: { id: b.messageID, sessionID: s.id, role: 'user' } });
          this.emit('message.part.updated', { sessionID: s.id, part: { ...part, text: undefined } });
          this.emit('session.status', { sessionID: s.id, status: { type: 'busy' } });
        };
        if (this.ctl.mode === 'dropAfterRecord') { record(); req.socket.destroy(); return; }
        res.writeHead(204); res.end();
        if (this.ctl.recordDelayMs > 0) setTimeout(record, this.ctl.recordDelayMs); else record();
      });
      return;
    }
    json(404, { error: 'no route' });
  }
}
