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
// --mode-file: JSON re-read on EVERY EVENT / connection (tests change it live) that scripts how the relay ANSWERS a publish (for relay-ack tests):
//   {"ack":"ok"|"reject"|"silent"|"wrongid", "reason":"blocked: no", "store":true|false, "auth":true, "withholdIds":true}
//   ack      ok (default) = ["OK", id, true, ""]; reject = ["OK", id, false, reason] and not stored; silent = no OK frame at all;
//            wrongid = an OK for a DIFFERENT id (all zeros) instead of the real one.
//   store    keep the event for REQ/lookup (default true except for reject). store:false with ack ok = a relay that acks then loses it.
//   auth     NIP-42: send ["AUTH", challenge] on connect; an EVENT from a connection that has not answered with a valid kind-22242 event
//            (matching challenge, id hash verified) gets ["OK", id, false, "auth-required: ..."] and is not stored.
//   withholdIds  a lookup by `ids` never returns kind-1059 events (access-controlled relay hiding wraps from non-recipients).
//   authBad  every AUTH answer is refused (["OK", authId, false, ...]).      junk  send hostile non-array frames (null, 42, "x") before every reply.
//   ack "rejectthenok" = OK false then OK true for the same id (contradictory frames: the FIRST verdict must win).
//   authReplace  send a SECOND challenge right after the first (only the latest is valid).   dupAuthRequired  an authed EVENT first draws a stale
//   duplicate ["OK", id, false, "auth-required: ..."], then OK true.   closeOnAuthRequired  close the socket right after an auth-required.
//   authReason  raw JSON value sent as the reason of a refused AUTH (hostile-field tests; `reason` is likewise sent raw for ack reject).
//   noClose  ignore the client's close frame and keep the TCP socket open (a relay that never completes the close handshake).
// Without --mode-file behaviour is unchanged.
//
// Test controls: SIGUSR1 → drop every client connection (events are kept), simulating a relay
// outage/disconnect. Kill + restart with the same --store → events survive a relay restart.

import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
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
const modeCfg = () => { const f = opt['mode-file']; if (!f) return {}; try { return JSON.parse(readFileSync(f, 'utf-8')) || {}; } catch { return {}; } };
const idOf = (e) => createHash('sha256').update(JSON.stringify([0, e.pubkey, e.created_at, e.kind, e.tags, e.content])).digest('hex');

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
  const c = { socket, subs: new Map(), buf: Buffer.alloc(0), frag: '', authed: false, challenge: null };
  clients.add(c);
  const send = (arr) => { try { socket.write(frame(JSON.stringify(arr))); } catch {} };
  if (modeCfg().auth) { c.challenge = randomBytes(16).toString('hex'); send(['AUTH', c.challenge]); if (modeCfg().authReplace) { c.challenge = randomBytes(16).toString('hex'); send(['AUTH', c.challenge]); } }
  const handle = (msg) => {
    let m; try { m = JSON.parse(msg); } catch { return; }
    if (modeCfg().junk) { try { for (const j of ['null', '42', '"x"', '{}']) socket.write(frame(j)); } catch {} }
    if (m[0] === 'AUTH') {
      const ae = m[1]; const tg = (k) => ((ae && ae.tags) || []).find((t) => t[0] === k)?.[1];
      const good = !modeCfg().authBad && ae && ae.kind === 22242 && c.challenge && tg('challenge') === c.challenge && typeof tg('relay') === 'string' && idOf(ae) === ae.id;
      if (good) c.authed = true; log({ ev: 'AUTH', id: ae?.id, ok: !!good });
      return send(['OK', ae?.id || '', !!good, good ? '' : (modeCfg().authReason !== undefined ? modeCfg().authReason : 'invalid: bad auth event')]);
    }
    if (m[0] === 'EVENT') {
      const ev = m[1]; if (!ev || !ev.id) return send(['OK', ev?.id || '', false, 'invalid']);
      const mode = modeCfg(); const ack = mode.ack || 'ok';
      if (mode.auth && !c.authed) { log({ ev: 'AUTH_REQUIRED', id: ev.id }); send(['OK', ev.id, false, 'auth-required: please authenticate']); if (mode.closeOnAuthRequired) { try { socket.destroy(); } catch {} } return; }
      if (mode.auth && mode.dupAuthRequired) send(['OK', ev.id, false, 'auth-required: stale duplicate']);
      if (ack !== 'ok' || mode.store === false) {
        log({ ev: 'EVENT', id: ev.id, kind: ev.kind, ack, p: (ev.tags || []).filter((t) => t[0] === 'p').map((t) => t[1]) });
        if (ack === 'reject') return send(['OK', ev.id, false, mode.reason || 'blocked: not allowed']);
        if (mode.store !== false) events.set(ev.id, ev);
        if (ack === 'silent') return;
        if (ack === 'wrongid') return send(['OK', '0'.repeat(64), true, '']);
        if (ack === 'rejectthenok') { send(['OK', ev.id, false, 'blocked: first verdict']); return send(['OK', ev.id, true, '']); }
        return send(['OK', ev.id, true, '']);
      }
      const dc = dropCfg(); const lossy = dc.dropTo; const pt = (ev.tags || []).filter((t) => t[0] === 'p').map((t) => t[1]);
      if (lossy.length && pt.some((x) => lossy.includes(x))) { log({ ev: 'DROPPED', id: ev.id, kind: ev.kind, p: pt }); if (dc.hidden) hidden.set(ev.id, ev); return send(['OK', ev.id, true, '']); }
      const dup = events.has(ev.id);
      if (!dup) { events.set(ev.id, ev); persist(); log({ ev: 'EVENT', id: ev.id, kind: ev.kind, p: (ev.tags || []).filter((t) => t[0] === 'p').map((t) => t[1]) }); for (const o of clients) for (const [sid, fs] of o.subs) if (fs.some((f) => matches(ev, f))) { try { o.socket.write(frame(JSON.stringify(['EVENT', sid, ev]))); } catch {} } }
      send(['OK', ev.id, true, dup ? 'duplicate:' : '']);
    } else if (m[0] === 'REQ') {
      const [, sid, ...filters] = m; c.subs.set(sid, filters);
      for (const f of filters) { let out = [...events.values(), ...(f.ids ? [...hidden.values()] : [])].filter((e) => matches(e, f) && !(f.ids && modeCfg().withholdIds && e.kind === 1059)).sort((x, y) => x.created_at - y.created_at); if (f.limit) out = out.slice(-f.limit); for (const e of out) send(['EVENT', sid, e]); }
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
      if (op === 8) { if (modeCfg().noClose) return; try { socket.end(); } catch {} return; }
      if (op === 9) { try { socket.write(Buffer.concat([Buffer.from([0x8a, payload.length]), payload])); } catch {} continue; }
      if (op === 1 || op === 0) { c.frag += payload.toString(); if (fin) { const t = c.frag; c.frag = ''; handle(t); } }
    }
  });
  socket.on('close', () => clients.delete(c)); socket.on('error', () => clients.delete(c));
});
process.on('SIGUSR1', () => { log({ ev: 'DROP', n: clients.size }); for (const c of clients) try { c.socket.destroy(); } catch {} clients.clear(); });
process.on('SIGTERM', () => process.exit(0));
server.listen(port, '127.0.0.1', () => { console.log(`mini-relay listening on ws://127.0.0.1:${port}`); });
