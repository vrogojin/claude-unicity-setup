// a2a-ws.mjs — minimal RFC 6455 WebSocket client over a UNIX socket, node built-ins only (no `ws` dependency).
//
// Why it exists: the Codex App Server daemon listens on a unix control socket and speaks JSON-RPC in WebSocket text frames.
// Node's global WebSocket cannot dial a unix socket, and the repo takes no new npm dependencies. Scope is deliberately small:
// client side only, text frames, ping/pong, fragmentation, close; no extensions, no compression.
//
// Conformance/DoS rules (each fails the connection, RFC 6455 §5.1/§5.2/§5.5/§7.1.7): a masked server frame, non-zero RSV bits (no extension
// was negotiated), an unknown opcode, a control frame that is fragmented or longer than 125 bytes, a continuation without a start, a new
// data frame inside a fragmented message, a message above MAX_MESSAGE (running total, never rescanned), more than MAX_FRAGMENTS fragments
// (so empty continuations cannot burn CPU/memory), and a handshake without `Upgrade: websocket` + a matching Sec-WebSocket-Accept.
// Incoming bytes are kept as a chunk list and joined only when a complete frame is present (no quadratic re-concatenation).
//
//   const ws = await wsConnect('/path/app-server.sock', { timeoutMs: 5000 });
//   ws.onmessage = (text) => …;  ws.onclose = (reason) => …;  ws.send(text);  ws.close();

import net from 'node:net';
import { randomBytes, createHash } from 'node:crypto';

export const MAX_MESSAGE = 16 * 1024 * 1024;
export const MAX_FRAGMENTS = 4096;
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

// `stream` (optional): an already-connected duplex byte stream used instead of dialing `path` — e.g. the stdio of
// `codex app-server proxy`, which pipes raw bytes to the app-server control socket (the Windows route, where Node cannot dial AF_UNIX).
export function wsConnect(path, { timeoutMs = 5000, host = 'localhost', maxMessage = MAX_MESSAGE, stream = null } = {}) {
  return new Promise((resolve, reject) => {
    const sock = stream || net.createConnection(path);
    let settled = false; let head = Buffer.alloc(0); let open = false;
    const key = randomBytes(16).toString('base64');
    const fail = (e) => { if (settled) return; settled = true; clearTimeout(timer); try { sock.destroy(); } catch {} reject(e instanceof Error ? e : new Error(String(e))); };
    const timer = setTimeout(() => fail(new Error('ws_connect_timeout')), timeoutMs);
    const ws = { onmessage: null, onclose: null, closed: false, send, close };
    let chunks = []; let have = 0; let frag = null; let fragLen = 0; let fragOp = 0; let dead = false;

    function writeFrame(op, payload) {
      if (sock.destroyed || dead) return;
      const n = payload.length; const mask = randomBytes(4);
      const h = n < 126 ? Buffer.from([0x80 | op, 0x80 | n]) : n < 65536 ? Buffer.from([0x80 | op, 0x80 | 126, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(10); b[0] = 0x80 | op; b[1] = 0x80 | 127; b.writeBigUInt64BE(BigInt(n), 2); return b; })();
      const body = Buffer.from(payload); for (let i = 0; i < n; i++) body[i] ^= mask[i & 3];
      sock.write(Buffer.concat([h, mask, body]));
    }
    function send(text) { writeFrame(1, Buffer.from(String(text))); }
    function close() { try { writeFrame(8, Buffer.from([0x03, 0xe8])); } catch {} dead = true; setTimeout(() => { try { sock.destroy(); } catch {} }, 50).unref?.(); }
    const finish = (why) => { if (ws.closed) return; ws.closed = true; dead = true; try { ws.onclose && ws.onclose(why); } catch {} };
    const abort = (why) => { dead = true; chunks = []; have = 0; frag = null; try { sock.destroy(); } catch {} finish(why); };
    // contiguous view of the first n buffered bytes (joins chunks only when needed)
    const peek = (n) => { if (chunks[0].length < n) { chunks = [Buffer.concat(chunks)]; } return chunks[0]; };
    const consume = (n) => { let left = n; while (left > 0) { const c = chunks[0]; if (c.length <= left) { left -= c.length; chunks.shift(); } else { chunks[0] = c.subarray(left); left = 0; } } have -= n; };

    function parse() {
      while (!dead) {
        if (have < 2) return;
        let b = peek(Math.min(have, 14));
        const fin = (b[0] & 0x80) !== 0; const rsv = b[0] & 0x70; const op = b[0] & 0x0f; const masked = (b[1] & 0x80) !== 0; let len = b[1] & 0x7f; let off = 2;
        if (rsv) return abort('protocol_error:rsv');
        if (masked) return abort('protocol_error:masked_server_frame');
        if (![0, 1, 2, 8, 9, 10].includes(op)) return abort('protocol_error:opcode');
        const control = op >= 8;
        if (control && (!fin || len > 125)) return abort('protocol_error:control_frame');
        if (len === 126) { if (have < 4) return; len = b.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (have < 10) return; const big = b.readBigUInt64BE(2); if (big > BigInt(maxMessage)) return abort('frame_too_large'); len = Number(big); off = 10; }
        if (!control && (op === 0 ? fragLen : 0) + len > maxMessage) return abort('frame_too_large');
        if (have < off + len) return;
        b = peek(off + len);
        const data = Buffer.from(b.subarray(off, off + len)); consume(off + len);
        if (op === 9) { writeFrame(10, data); continue; }
        if (op === 10) continue;
        if (op === 8) { try { writeFrame(8, data.length >= 2 ? data.subarray(0, 2) : Buffer.alloc(0)); } catch {} dead = true; sock.end(); finish('closed_by_peer'); return; }
        if (op === 1 || op === 2) { if (frag) return abort('protocol_error:interleaved'); if (fin) emit(op, data); else { frag = [data]; fragLen = len; fragOp = op; } continue; }
        // op === 0: continuation
        if (!frag) return abort('protocol_error:orphan_continuation');
        frag.push(data); fragLen += len;
        if (frag.length > MAX_FRAGMENTS) return abort('protocol_error:too_many_fragments');
        if (fin) { const all = Buffer.concat(frag, fragLen); frag = null; fragLen = 0; emit(fragOp, all); }
      }
    }
    const emit = (op, data) => { if (op === 1 && ws.onmessage) { try { ws.onmessage(data.toString('utf-8')); } catch {} } };

    const hello = () => sock.write(`GET / HTTP/1.1\r\nHost: ${host}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\nSec-WebSocket-Version: 13\r\n\r\n`);
    if (stream) setImmediate(hello); else sock.on('connect', hello);
    sock.on('error', (e) => { if (!open) fail(e); else finish(`socket_error:${e.code || e.message}`); });
    sock.on('close', () => { if (!open) fail(new Error('ws_closed_during_handshake')); else finish('socket_closed'); });
    sock.on('data', (d) => {
      if (dead) return;
      if (!open) {
        head = Buffer.concat([head, d]); const i = head.indexOf('\r\n\r\n');
        if (i < 0) { if (head.length > 16384) fail(new Error('ws_handshake_too_large')); return; }
        const text = head.subarray(0, i).toString('latin1'); const rest = head.subarray(i + 4); head = Buffer.alloc(0);
        if (!/^HTTP\/1\.1 101 /.test(text)) return fail(new Error(`ws_handshake_refused:${text.split('\r\n')[0].slice(0, 60)}`));
        if (!/^upgrade:\s*websocket\s*$/im.test(text) || !/^connection:.*\bupgrade\b/im.test(text)) return fail(new Error('ws_bad_upgrade_headers'));
        if (/^sec-websocket-extensions:/im.test(text)) return fail(new Error('ws_unrequested_extension'));
        const want = createHash('sha1').update(key + GUID).digest('base64');
        const m = /^sec-websocket-accept:\s*(.+)$/im.exec(text);
        if (!m || m[1].trim() !== want) return fail(new Error('ws_bad_accept'));
        open = true; settled = true; clearTimeout(timer); resolve(ws);
        // bytes that came with the handshake are parsed on the next turn: the caller attaches onmessage/onclose right after the await, and a
        // message or close processed before that would be lost (a lost close leaves requests hanging until their timeouts)
        if (rest.length) { chunks.push(Buffer.from(rest)); have += rest.length; setImmediate(parse); }
        return;
      }
      chunks.push(d); have += d.length; parse();
    });
  });
}
