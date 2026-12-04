// fake-opencode.mjs — a protocol-shaped fake of `opencode serve` on node:http (loopback, no model, no real OpenCode).
// Routes: GET /global/health, GET /session/{id}, GET /session/status, GET /session/{id}/message, POST /session/{id}/prompt_async,
//         GET /permission, POST /permission/{id}/reply (must NEVER be called by the waker: it is logged), GET /event (SSE).
// Behaviour reproduced from the 2026-12-03 spike: prompt_async returns 204 at once; a prompt sent while busy is accepted and MERGED
// (both user messages in the transcript, ONE answer, for the last one); sessions and messages survive stop()/start().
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
  setBusy(id, on) { this.forcedBusy = on ? id : null; }
  emit(type, properties) { const d = `data: ${JSON.stringify({ type, properties })}\n\n`; for (const c of this.clients) { try { c.write(d); } catch {} } }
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
    if (req.method === 'GET' && (m = /^\/session\/([^/]+)\/message$/.exec(path))) { const s = this.sessions.get(m[1]); return s ? json(200, s.messages) : json(404, { name: 'NotFoundError' }); }
    if (req.method === 'POST' && (m = /^\/session\/([^/]+)\/prompt_async$/.exec(path))) {
      const s = this.sessions.get(m[1]); if (!s) return json(404, { name: 'NotFoundError' });
      const chunks = []; req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        let b; try { b = JSON.parse(Buffer.concat(chunks).toString('utf-8')); } catch { return json(400, { error: 'bad json' }); }
        if (!/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/.test(String(b.messageID || ''))) return json(400, { error: 'bad messageID' });
        const text = (b.parts || []).filter((p) => p.type === 'text').map((p) => p.text).join('\n');
        const wasBusy = this.isBusy(s.id);
        this.posts.push({ sessionId: s.id, messageID: b.messageID, text, wasBusy, body: b, t: Date.now() });
        if (this.ctl.mode === 'fail500') return json(500, { error: 'boom' });
        if (this.ctl.mode === 'hide') { res.writeHead(204); res.end(); return; }
        if (s.messages.some((x) => x.info.id === b.messageID)) { res.writeHead(204); res.end(); return; }   // same id: no second message
        const record = () => {
          s.messages.push({ info: { id: b.messageID, sessionID: s.id, role: 'user' }, parts: [{ id: `prt_${++this.seq}`, messageID: b.messageID, sessionID: s.id, type: 'text', text }] });
          s.busyUntil = Date.now() + this.ctl.turnMs;   // merge semantics: a busy session just extends the running turn
          this.emit('message.updated', { info: { id: b.messageID, sessionID: s.id, role: 'user' } });
          this.emit('message.part.updated', { part: { id: `prt_${this.seq}`, messageID: b.messageID, sessionID: s.id, type: 'text' } });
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
