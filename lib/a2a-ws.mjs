// a2a-ws.mjs — minimal RFC 6455 WebSocket client over a UNIX socket, node built-ins only (no `ws` dependency).
//
// Why it exists: the Codex App Server daemon listens on a unix control socket and speaks JSON-RPC in WebSocket text frames.
// Node's global WebSocket cannot dial a unix socket, and the repo takes no new npm dependencies. Scope is deliberately small:
// client side only, text frames, ping/pong, fragmentation, close; a hard cap on frame size; no extensions, no compression.
//
//   const ws = await wsConnect('/path/app-server.sock', { timeoutMs: 5000 });
//   ws.onmessage = (text) => …;  ws.onclose = (reason) => …;  ws.send(text);  ws.close();

import net from 'node:net';
import { randomBytes, createHash } from 'node:crypto';

const MAX_FRAME = 16 * 1024 * 1024;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function wsConnect(path, { timeoutMs = 5000, host = 'localhost' } = {}) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection(path);
    let settled = false; let head = Buffer.alloc(0); let open = false;
    const key = randomBytes(16).toString('base64');
    const fail = (e) => { if (settled) return; settled = true; clearTimeout(timer); try { sock.destroy(); } catch {} reject(e instanceof Error ? e : new Error(String(e))); };
    const timer = setTimeout(() => fail(new Error('ws_connect_timeout')), timeoutMs);
    const ws = { onmessage: null, onclose: null, closed: false, send, close };
    let buf = Buffer.alloc(0); let frag = null; let fragOp = 0;

    function writeFrame(op, payload) {
      if (sock.destroyed) return;
      const n = payload.length; const mask = randomBytes(4);
      const h = n < 126 ? Buffer.from([0x80 | op, 0x80 | n]) : n < 65536 ? Buffer.from([0x80 | op, 0x80 | 126, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(10); b[0] = 0x80 | op; b[1] = 0x80 | 127; b.writeBigUInt64BE(BigInt(n), 2); return b; })();
      const body = Buffer.from(payload); for (let i = 0; i < n; i++) body[i] ^= mask[i & 3];
      sock.write(Buffer.concat([h, mask, body]));
    }
    function send(text) { writeFrame(1, Buffer.from(String(text))); }
    function close() { try { writeFrame(8, Buffer.alloc(0)); } catch {} setTimeout(() => { try { sock.destroy(); } catch {} }, 50).unref?.(); }
    const finish = (why) => { if (ws.closed) return; ws.closed = true; try { ws.onclose && ws.onclose(why); } catch {} };

    function parse() {
      for (;;) {
        if (buf.length < 2) return;
        const fin = (buf[0] & 0x80) !== 0; const op = buf[0] & 0x0f; const masked = (buf[1] & 0x80) !== 0; let len = buf[1] & 0x7f; let off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; const b = buf.readBigUInt64BE(2); if (b > BigInt(MAX_FRAME)) { sock.destroy(); finish('frame_too_large'); return; } len = Number(b); off = 10; }
        if (len > MAX_FRAME) { sock.destroy(); finish('frame_too_large'); return; }
        if (masked) off += 4;
        if (buf.length < off + len) return;
        const data = Buffer.from(buf.subarray(off, off + len));
        if (masked) { const m = buf.subarray(off - 4, off); for (let i = 0; i < len; i++) data[i] ^= m[i & 3]; }
        buf = buf.subarray(off + len);
        if (op === 9) { writeFrame(10, data); continue; }
        if (op === 10) continue;
        if (op === 8) { try { writeFrame(8, data.subarray(0, 2)); } catch {} sock.end(); finish('closed_by_peer'); return; }
        if (op === 1 || op === 2) { if (frag) { sock.destroy(); finish('protocol_error'); return; } if (fin) emit(op, data); else { frag = [data]; fragOp = op; } continue; }
        if (op === 0) {
          if (!frag) { sock.destroy(); finish('protocol_error'); return; }
          frag.push(data); if (frag.reduce((a, b) => a + b.length, 0) > MAX_FRAME) { sock.destroy(); finish('frame_too_large'); return; }
          if (fin) { const all = Buffer.concat(frag); frag = null; emit(fragOp, all); }
          continue;
        }
        sock.destroy(); finish('protocol_error'); return;
      }
    }
    const emit = (op, data) => { if (op === 1 && ws.onmessage) { try { ws.onmessage(data.toString('utf-8')); } catch {} } };

    sock.on('connect', () => sock.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`));
    sock.on('error', (e) => { if (!open) fail(e); else finish(`socket_error:${e.code || e.message}`); });
    sock.on('close', () => { if (!open) fail(new Error('ws_closed_during_handshake')); else finish('socket_closed'); });
    sock.on('data', (d) => {
      if (!open) {
        head = Buffer.concat([head, d]); const i = head.indexOf('\r\n\r\n');
        if (i < 0) { if (head.length > 16384) fail(new Error('ws_handshake_too_large')); return; }
        const text = head.subarray(0, i).toString('latin1'); const rest = head.subarray(i + 4);
        if (!/^HTTP\/1\.1 101 /.test(text)) return fail(new Error(`ws_handshake_refused:${text.split('\r\n')[0].slice(0, 60)}`));
        const want = createHash('sha1').update(key + GUID).digest('base64');
        const m = /^sec-websocket-accept:\s*(.+)$/im.exec(text);
        if (!m || m[1].trim() !== want) return fail(new Error('ws_bad_accept'));
        open = true; settled = true; clearTimeout(timer); resolve(ws);
        if (rest.length) { buf = Buffer.concat([buf, rest]); parse(); }
        return;
      }
      buf = Buffer.concat([buf, d]); parse();
    });
  });
}
