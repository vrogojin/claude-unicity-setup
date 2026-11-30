#!/usr/bin/env node
// mini-relay.mjs — a tiny, dependency-free NIP-01 relay for PRIVATE live/integration tests.
// It stores events, answers REQ with stored matches then EOSE, keeps subscriptions live, and ACKs
// EVENT with ["OK", id, true, ""]. It does NOT verify signatures or enforce any policy — it exists so
// tests never touch a public relay. Raw WebSocket framing (RFC 6455) so no `ws` package is needed.
//
//   node mini-relay.mjs --port 7777 [--store /path/events.json] [--log /path/relay.log] [--drop-file /path/drop.json]
//
// --drop-file: JSON {"dropTo": ["<hex pubkey>", ...]}, re-read on EVERY EVENT (tests change it live). An EVENT whose `p` tag matches an
// entry is ACKed ["OK", id, true, ""] but NOT stored and NOT forwarded: silent loss on the path to that recipient (logged as ev:"DROPPED").
// Optional "hidden": true in the same file: the dropped event is kept ONLY for lookup by id (`{"ids":[...]}`, which is how a sender confirms
// its publish — sphere-helper --require-relay-ack) and is invisible to every other REQ (#p / since / kinds) and never forwarded live: the
// sender sees a confirmed publish while the recipient's subscription AND later polls never see it (a relay that acks then loses).
//
// Test controls: SIGUSR1 → drop every client connection (events are kept), simulating a relay
// outage/disconnect. Kill + restart with the same --store → events survive a relay restart.

import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs';

const a = process.argv.slice(2); const opt = {};
for (let i = 0; i < a.length; i += 2) opt[a[i].replace(/^--/, '')] = a[i + 1];
const port = parseInt(opt.port || '7777', 10);
const storeFile = opt.store; const logFile = opt.log; const dropFile = opt['drop-file'];
const dropCfg = () => { if (!dropFile) return { dropTo: [], hidden: false }; try { const d = JSON.parse(readFileSync(dropFile, 'utf-8')); return { dropTo: Array.isArray(d.dropTo) ? d.dropTo : [], hidden: d.hidden === true }; } catch { return { dropTo: [], hidden: false }; } };
const events = new Map(); const hidden = new Map();
if (storeFile && existsSync(storeFile)) { try { for (const e of JSON.parse(readFileSync(storeFile, 'utf-8'))) events.set(e.id, e); } catch {} }
const log = (o) => { if (logFile) appendFileSync(logFile, JSON.stringify({ t: Date.now(), ...o }) + '\n'); };
const persist = () => { if (storeFile) writeFileSync(storeFile, JSON.stringify([...events.values()])); };
const clients = new Set();

function matches(ev, f) {
  if (f.ids && !f.ids.includes(ev.id)) return false;
  if (f.kinds && !f.kinds.includes(ev.kind)) return false;
  if (f.authors && !f.authors.includes(ev.pubkey)) return false;
  if (f.since !== undefined && ev.created_at < f.since) return false;
  if (f.until !== undefined && ev.created_at > f.until) return false;
  for (const k of Object.keys(f)) {
    if (k[0] !== '#') continue;
    const want = f[k]; const have = (ev.tags || []).filter((t) => t[0] === k.slice(1)).map((t) => t[1]);
    if (!want.some((w) => have.includes(w))) return false;
  }
  return true;
}

function frame(text) {
  const p = Buffer.from(text); const n = p.length;
  const h = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 255]) : (() => { const b = Buffer.alloc(10); b[0] = 0x81; b[1] = 127; b.writeBigUInt64BE(BigInt(n), 2); return b; })();
  return Buffer.concat([h, p]);
}

const server = createServer((req, res) => { res.writeHead(426); res.end('websocket only'); });
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')}\r\n\r\n`);
  const c = { socket, subs: new Map(), buf: Buffer.alloc(0), frag: '' };
  clients.add(c);
  const send = (arr) => { try { socket.write(frame(JSON.stringify(arr))); } catch {} };
  const handle = (msg) => {
    let m; try { m = JSON.parse(msg); } catch { return; }
    if (m[0] === 'EVENT') {
      const ev = m[1]; if (!ev || !ev.id) return send(['OK', ev?.id || '', false, 'invalid']);
      const dc = dropCfg(); const lossy = dc.dropTo; const pt = (ev.tags || []).filter((t) => t[0] === 'p').map((t) => t[1]);
      if (lossy.length && pt.some((x) => lossy.includes(x))) { log({ ev: 'DROPPED', id: ev.id, kind: ev.kind, p: pt }); if (dc.hidden) hidden.set(ev.id, ev); return send(['OK', ev.id, true, '']); }
      const dup = events.has(ev.id);
      if (!dup) { events.set(ev.id, ev); persist(); log({ ev: 'EVENT', id: ev.id, kind: ev.kind, p: (ev.tags || []).filter((t) => t[0] === 'p').map((t) => t[1]) }); for (const o of clients) for (const [sid, fs] of o.subs) if (fs.some((f) => matches(ev, f))) { try { o.socket.write(frame(JSON.stringify(['EVENT', sid, ev]))); } catch {} } }
      send(['OK', ev.id, true, dup ? 'duplicate:' : '']);
    } else if (m[0] === 'REQ') {
      const [, sid, ...filters] = m; c.subs.set(sid, filters);
      for (const f of filters) { let out = [...events.values(), ...(f.ids ? [...hidden.values()] : [])].filter((e) => matches(e, f)).sort((x, y) => x.created_at - y.created_at); if (f.limit) out = out.slice(-f.limit); for (const e of out) send(['EVENT', sid, e]); }
      send(['EOSE', sid]); log({ ev: 'REQ', sid });
    } else if (m[0] === 'CLOSE') c.subs.delete(m[1]);
  };
  socket.on('data', (d) => {
    c.buf = Buffer.concat([c.buf, d]);
    for (;;) {
      const b = c.buf; if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0; const op = b[0] & 0x0f; const masked = (b[1] & 0x80) !== 0; let len = b[1] & 0x7f; let off = 2;
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4; } else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10; }
      const need = off + (masked ? 4 : 0) + len; if (b.length < need) return;
      let payload = b.subarray(off + (masked ? 4 : 0), need);
      if (masked) { const mk = b.subarray(off, off + 4); payload = Buffer.from(payload.map((x, i) => x ^ mk[i % 4])); }
      c.buf = b.subarray(need);
      if (op === 8) { try { socket.end(); } catch {} return; }
      if (op === 9) { try { socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload])); } catch {} continue; }
      if (op === 1 || op === 0) { c.frag += payload.toString(); if (fin) { const t = c.frag; c.frag = ''; handle(t); } }
    }
  });
  socket.on('close', () => clients.delete(c)); socket.on('error', () => clients.delete(c));
});
process.on('SIGUSR1', () => { log({ ev: 'DROP', n: clients.size }); for (const c of clients) try { c.socket.destroy(); } catch {} clients.clear(); });
process.on('SIGTERM', () => process.exit(0));
server.listen(port, '127.0.0.1', () => { console.log(`mini-relay listening on ws://127.0.0.1:${port}`); });
