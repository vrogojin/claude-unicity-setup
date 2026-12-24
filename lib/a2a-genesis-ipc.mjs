// a2a-genesis-ipc.mjs — the LOCAL channel between a new-thread grant's foreground publisher (lib/a2a-genesis-publisher.mjs) and its callers (the key-free MCP tool, the operator's `revoke`).
// A Unix domain socket in a private directory (mode 0700) on POSIX, a Windows named pipe on win32. One request line (JSON), one reply line, then the connection closes. It carries only an opaque route and the
// authenticated caller's thread / turn ids (`{op: 'trigger'|'revoke'|'status', ...}`), never message text, peer or keys. Nothing here touches the network.
import net from 'node:net';
import { mkdirSync, chmodSync, unlinkSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export function ipcPathFor(grantId) {
  if (process.platform === 'win32') return `\\\\.\\pipe\\a2a-genesis-${grantId}`;
  const dir = join(tmpdir(), `a2a-g-${typeof process.getuid === 'function' ? process.getuid() : 'u'}`); mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700);
  const st = lstatSync(dir); if (!st.isDirectory() || st.isSymbolicLink() || (typeof process.getuid === 'function' && st.uid !== process.getuid()) || (st.mode & 0o077) !== 0) throw Object.assign(new Error('the channel directory is not private to this user'), { code: 'EPRIVATE' });   // fail closed
  return join(dir, `${grantId}.sock`);
}
// -> { close } ; `handler(req)` -> Promise<reply object>. A stale socket file of a dead publisher is removed first.
export function serveIpc(path, handler) {
  if (process.platform !== 'win32') { try { unlinkSync(path); } catch { /* none */ } }
  const server = net.createServer((c) => {
    let buf = ''; c.setEncoding('utf8'); c.on('error', () => {});
    c.on('data', async (d) => { buf += d; if (buf.length > 4096) { c.destroy(); return; } const k = buf.indexOf('\n'); if (k < 0) return; let req = null; try { req = JSON.parse(buf.slice(0, k)); } catch { /* answered below */ } buf = '';
      let rep; try { rep = req && typeof req === 'object' ? await handler(req) : { ok: false, reason: 'bad_request' }; } catch (e) { rep = { ok: false, reason: `error:${(e && e.code) || 'internal'}` }; } c.end(`${JSON.stringify(rep)}\n`); });
  });
  return new Promise((res, rej) => { server.once('error', rej); server.listen(path, () => { if (process.platform !== 'win32') { try { chmodSync(path, 0o600); } catch (e) { server.close(); try { unlinkSync(path); } catch { /* gone */ } rej(e); return; } } res({ close: () => new Promise((r) => { server.close(() => { if (process.platform !== 'win32') { try { unlinkSync(path); } catch { /* gone */ } } r(); }); }) }); }); });
}
// -> reply object, or { ok: false, reason: 'no_publisher' } when nothing listens (the publisher is dead: its grant is dead). `lost: true` = the request WAS delivered and the answer was lost (the caller must not assume "not done").
export function callIpc(path, req, timeoutMs = 90000) {
  return new Promise((res) => {
    let done = false; let connected = false; const fin = (v) => { if (!done) { done = true; clearTimeout(t); try { c.destroy(); } catch { /* closed */ } res(v); } }; let buf = '';
    const c = net.connect(path); const t = setTimeout(() => fin({ ok: false, reason: 'timeout', ...(connected ? { lost: true } : {}) }), timeoutMs); c.setEncoding('utf8');
    c.on('connect', () => { connected = true; c.write(`${JSON.stringify(req)}\n`); }); c.on('data', (d) => { buf += d; const k = buf.indexOf('\n'); if (k >= 0) { try { fin(JSON.parse(buf.slice(0, k))); } catch { fin({ ok: false, reason: 'bad_reply', lost: true }); } } });
    c.on('error', (e) => fin({ ok: false, reason: e && (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') ? 'no_publisher' : 'ipc_error', ...(connected ? { lost: true } : {}) })); c.on('close', () => fin({ ok: false, reason: 'closed', ...(connected ? { lost: true } : {}) }));
  });
}
