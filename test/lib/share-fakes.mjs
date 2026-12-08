// share-fakes.mjs — hermetic fakes for the A2A file-sharing suites: a tiny test runner and loopback servers (node:http) that speak just enough of the
// Kubo add API + gateway, Drive REST v3 (resumable upload, permissions, webContentLink) and a presigned object store. No network beyond 127.0.0.1.
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function runner(label) {
  const only = process.env.ONLY || ''; const state = { failed: 0, passed: 0 }; const tmps = [];
  process.on('exit', () => { for (const d of tmps) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } } });
  return {
    tmp: (p = 'a2a-share-') => { const d = mkdtempSync(join(tmpdir(), p)); tmps.push(d); return d; },
    async t(name, fn) {
      if (only && !name.includes(only)) return;
      try { await fn(); state.passed++; console.log(`  \x1b[32mPASS\x1b[0m ${name}`); } catch (e) { state.failed++; console.log(`  \x1b[31mFAIL\x1b[0m ${name}\n        ${String(e.stack || e.message).split('\n').slice(0, 6).join('\n        ')}`); }
    },
    done() { console.log(`\n${label}: ${state.passed} passed, ${state.failed} failed`); if (state.failed) process.exit(1); console.log('ALL PASSED'); },
  };
}

export async function listen(handler) {
  const server = http.createServer((req, res) => { Promise.resolve(handler(req, res)).catch((e) => { try { res.statusCode = 500; res.end(String(e.message)); } catch { /* socket gone */ } }); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return { server, port, url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}
export const body = (req) => new Promise((resolve, reject) => { const p = []; req.on('data', (d) => p.push(d)); req.on('end', () => resolve(Buffer.concat(p))); req.on('error', reject); });
const json = (res, code, o) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(o)); };

// Kubo: POST /api/v0/add (multipart), POST /api/v0/version, GET /ipfs/<cid> (the gateway).
export async function fakeKubo() {
  const store = new Map(); const f = { store, adds: [], gets: [] };
  const srv = await listen(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/api/v0/version') { await body(req); return json(res, 200, { Version: '0.99-fake' }); }
    if (u.pathname === '/api/v0/add' && req.method === 'POST') {
      const raw = await body(req); const b = /boundary=(.+)$/.exec(req.headers['content-type'] || '')[1];
      const start = raw.indexOf('\r\n\r\n') + 4; const end = raw.lastIndexOf(`\r\n--${b}--`);
      const content = raw.subarray(start, end); const cid = `bafkrei${createHash('sha256').update(content).digest('hex').slice(0, 44)}`;
      store.set(cid, Buffer.from(content)); f.adds.push({ query: u.search, size: content.length });
      res.setHeader('content-type', 'application/json'); return res.end(`${JSON.stringify({ Name: 'blob', Hash: cid, Size: String(content.length) })}\n`);
    }
    const m = /^\/ipfs\/([A-Za-z0-9]+)$/.exec(u.pathname);
    if (m && store.has(m[1])) { f.gets.push(m[1]); res.setHeader('content-length', store.get(m[1]).length); return res.end(store.get(m[1])); }
    res.statusCode = 404; res.end('no');
  });
  return Object.assign(f, srv);
}

// Drive: bearer `token` for the API; per file {bytes, meta, permissions[]}; public download at /uc?id=; API download at /drive/v3/files/<id>?alt=media (bearer `userToken`).
export async function fakeDrive({ token = 'drive-token', userToken = 'user-token' } = {}) {
  const files = new Map(); const sessions = new Map(); const f = { files, log: [], token, userToken }; let n = 0;
  const srv = await listen(async (req, res) => {
    const u = new URL(req.url, 'http://x'); const auth = req.headers.authorization || '';
    f.log.push({ method: req.method, path: u.pathname, auth });
    const base = `http://${req.headers.host}`;
    if (u.pathname === '/upload/drive/v3/files' && req.method === 'POST') {
      if (auth !== `Bearer ${token}`) { await body(req); return json(res, 401, {}); }
      const meta = JSON.parse((await body(req)).toString()); const sid = `s${++n}`; sessions.set(sid, { meta, len: Number(req.headers['x-upload-content-length']) });
      res.setHeader('location', `${base}/upload/session/${sid}`); res.statusCode = 200; return res.end();
    }
    const s = /^\/upload\/session\/(\w+)$/.exec(u.pathname);
    if (s && req.method === 'PUT') {
      const ses = sessions.get(s[1]); const bytes = await body(req); const id = `file${String(++n).padStart(6, '0')}abc`;
      if (!ses || bytes.length !== ses.len) return json(res, 400, { error: 'length' });
      files.set(id, { bytes, meta: ses.meta, permissions: [] }); return json(res, 200, { id });
    }
    const p = /^\/drive\/v3\/files\/(\w+)\/permissions$/.exec(u.pathname);
    if (p && req.method === 'POST') { const b = JSON.parse((await body(req)).toString()); if (auth !== `Bearer ${token}`) return json(res, 401, {}); files.get(p[1]).permissions.push(b); return json(res, 200, { id: 'perm' }); }
    const g = /^\/drive\/v3\/files\/(\w+)$/.exec(u.pathname);
    if (g && u.searchParams.get('alt') === 'media') {
      if (auth !== `Bearer ${userToken}`) return json(res, 401, {});
      const file = files.get(g[1]); if (!file) return json(res, 404, {}); res.setHeader('content-length', file.bytes.length); return res.end(file.bytes);
    }
    if (g) { if (auth !== `Bearer ${token}`) return json(res, 401, {}); return json(res, 200, { webContentLink: `${base}/uc?id=${g[1]}&export=download` }); }
    if (u.pathname === '/drive/v3/about') return auth === `Bearer ${token}` ? json(res, 200, { user: {} }) : json(res, 401, {});
    if (u.pathname === '/uc') {
      const file = files.get(u.searchParams.get('id'));
      if (!file || !file.permissions.some((x) => x.type === 'anyone')) return json(res, 403, {});
      res.setHeader('content-length', file.bytes.length); return res.end(file.bytes);
    }
    res.statusCode = 404; res.end('no');
  });
  return Object.assign(f, srv);
}

// Presigned object store: PUT /put/<id>?sig=S and GET /get/<id>?sig=S (S must equal `sig`); optional bearer on GET (`getBearer`).
export async function fakeStore({ sig = 'SIG123', getBearer = null } = {}) {
  const objs = new Map(); const f = { objs, log: [], sig };
  const srv = await listen(async (req, res) => {
    const u = new URL(req.url, 'http://x'); f.log.push({ method: req.method, path: u.pathname, auth: req.headers.authorization || '', ctype: req.headers['content-type'], xtest: req.headers['x-test'] });
    const m = /^\/(put|get)\/([\w.-]+)$/.exec(u.pathname);
    if (!m) { res.statusCode = 404; return res.end(); }
    if (m[1] === 'put' && (req.method === 'PUT' || req.method === 'POST')) {
      const b = await body(req); if (u.searchParams.get('sig') !== sig) { res.statusCode = 403; return res.end(); }
      objs.set(m[2], b); res.statusCode = 200; return res.end();
    }
    if (m[1] === 'get') {
      if (u.searchParams.get('sig') !== sig || (getBearer && req.headers.authorization !== `Bearer ${getBearer}`) || !objs.has(m[2])) { res.statusCode = 403; return res.end(); }
      res.setHeader('content-length', objs.get(m[2]).length); return res.end(objs.get(m[2]));
    }
    res.statusCode = 405; res.end();
  });
  return Object.assign(f, srv);
}
