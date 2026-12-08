// a2a-opencode-lib.mjs — shared pieces of the interactive OpenCode wake (docs/a2a-harnesses.md, "OpenCode class A"):
//   * OcClient: a tiny loopback-only HTTP/SSE client for ONE `opencode serve` instance, with a HARD route allow-list
//   * server URL / password-file validation (the password never appears in argv, logs, records or error text)
//   * the per-message delivery record (create-once, one nonce hash per delivery cycle, deterministic OpenCode message id)
//   * authorizeCall/readMessage/replyMessage: the read/reply HOOK. The CLI fallback (`a2a-session.mjs read|reply <id> --nonce N`)
//     and a future MCP tool or OpenCode plugin both call exactly these functions (see "Hook interface" below).
//
// Hard rules (each has a test):
//   - the ONLY write route this client can reach is POST /session/{id}/prompt_async for the BOUND session;
//     /permission/{id}/reply, /abort, /message (sync prompt), /session creation, /session/{other}/... are not in the allow-list
//   - the client never follows redirects, only talks http: to a loopback host, and never sends credentials anywhere else
//   - peer text is never part of anything sent to the server: the pointer carries a key prefix, a message id and a nonce only
//
// Hook interface (stable, documented in docs/a2a-harnesses.md):
//   authorizeCall({ project, id, nonce, callerSessionId?, store? }) -> { ok:true, od, rec, msgId, entry, via } | { ok:false, error, code }
//     id = the message-id prefix from the pointer (12-64 hex), nonce = the 24-hex nonce from the pointer.
//     callerSessionId = the OpenCode session id as reported BY THE HOST (plugin tool context, MCP session header). When given it must equal
//     the registered session; when absent (CLI) the nonce alone authenticates: it proves the caller was shown the pointer, which exists only
//     inside the bound session's own transcript (same-uid processes that read the 0600 record are outside the threat model).
//   readMessage(auth)  -> { ok:true, text } | { ok:false, error, code }   (marks the delivery `started`: an authenticated read is start evidence)
//   replyMessage(auth, text, via='reply'|'ack') -> { ok:true, id, recorded } | { ok:false, error, code }   (create-once answer file)
//   Every refusal uses the same "no such message" text for a wrong id, wrong nonce, wrong session or wrong project (no oracle).

import http from 'node:http';
import { readFileSync, readdirSync, existsSync, mkdirSync, unlinkSync, renameSync, lstatSync, openSync, writeSync, fsyncSync, closeSync, constants as FS } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Inbox, inboxRootFor } from './a2a-inbox.mjs';
import { BridgeStore, createOnceFile, iso, answerRead, cycleStamp, HEX64 } from './a2a-bridge-lib.mjs';
import { bindingOf } from './a2a-binding.mjs';

export const TESTED_VERSION = '1.19.6';
export const VERSION_RE = /^\d+\.\d+\.\d+$/;
export const SESSION_ID_RE = /^ses_[A-Za-z0-9]{8,64}$/;
export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
const B62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
// OpenCode message ids are `msg_` + 12 hex + 14 base62, where the 12 hex are the low 48 bits of (epoch ms * 4096 + counter) — verified against
// `opencode serve` 1.19.6 (msg_2404c3282001… ⇔ created 1796375065218). They are ASCENDING: the TUI orders a transcript by id and the server's
// prompt loop breaks time.created ties by id. So our id is minted in the SAME shape, at the moment of the cycle's FIRST POST (never earlier: an
// id minted before a long busy wait would sort before the human's later messages), stored durably before the POST, and reused verbatim by any
// re-post after an unknown outcome (the server UPSERTS a re-posted id — it appends the parts to that message and re-runs the loop, verified — so a
// re-post is only ever made after a readable history proved the id absent). The random tail keeps two deliveries in one millisecond apart.
export function ocMessageId(nowMs = Date.now()) {
  const v = (BigInt(Math.floor(nowMs)) * 4096n + 0xfffn) & 0xffffffffffffn;   // counter 0xfff: sorts after every id OpenCode minted in the same ms
  const rnd = randomBytes(14); let tail = ''; for (let i = 0; i < 14; i++) tail += B62[rnd[i] % 62];
  return `msg_${v.toString(16).padStart(12, '0')}${tail}`;
}
// the creation time encoded in an OpenCode id. Only the low 48 bits of ms*4096 are kept, so the clock wraps every 2^36 ms (~2.2 years): the time
// returned is the candidate nearest to `refMs`.
export function ocIdTimeMs(id, refMs = Date.now()) {
  const m = /^msg_([0-9a-f]{12})/.exec(String(id || '')); if (!m) return null;
  const low = Number(BigInt(`0x${m[1]}`) / 4096n); const wrap = 2 ** 36; const k = Math.round((refMs - low) / wrap); return low + k * wrap;
}

// ---- server URL, credentials ----
export function parseServerUrl(raw) {
  let u; try { u = new URL(String(raw)); } catch { return { ok: false, reason: 'server_url_invalid' }; }
  if (u.protocol !== 'http:') return { ok: false, reason: 'server_url_must_be_http (OpenCode serves plain http on loopback)' };
  if (u.username || u.password) return { ok: false, reason: 'server_url_must_not_contain_credentials (use a password file)' };
  if ((u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) return { ok: false, reason: 'server_url_must_be_origin_only (http://127.0.0.1:PORT)' };
  const h = u.hostname.toLowerCase();
  const loop = h === 'localhost' || h === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
  if (!loop) return { ok: false, reason: 'server_url_not_loopback (the waker only talks to a server on this host: 127.0.0.1, ::1 or localhost)' };
  if (!u.port) return { ok: false, reason: 'server_url_needs_an_explicit_port' };
  // `localhost` is CONNECTED as 127.0.0.1 (what `opencode serve` binds by default): no DNS/hosts-file lookup can ever steer the credentialed
  // request elsewhere, and a resolver that prefers ::1 cannot make a 127.0.0.1-only server look down.
  return { ok: true, origin: `http://${u.host}`, hostname: h === '[::1]' ? '::1' : h === 'localhost' ? '127.0.0.1' : h, port: Number(u.port) };
}
// The password file must be a regular, non-symlink file owned by this user with mode 0600 (or stricter): it is the only way the secret reaches the worker.
export function checkPasswordFile(path) {
  if (typeof path !== 'string' || !path.startsWith('/')) return { ok: false, reason: 'password_file_must_be_an_absolute_path' };
  let st; try { st = lstatSync(path); } catch (e) { return { ok: false, reason: `password_file_unreadable:${e.code || 'error'}` }; }
  if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: 'password_file_must_be_a_regular_file' };
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return { ok: false, reason: 'password_file_not_owned_by_this_user' };
  if ((st.mode & 0o077) !== 0) return { ok: false, reason: 'password_file_permissions_too_open (chmod 600)' };
  return { ok: true };
}
export function loadCredentials(entry, env = process.env) {
  // returns { ok, header? } — the Authorization header value is only ever built here and handed to the client
  const user = typeof entry.username === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(entry.username) ? entry.username : 'opencode';
  if (entry.passwordFile) {
    const c = checkPasswordFile(entry.passwordFile); if (!c.ok) return c;
    let pw; try { pw = readFileSync(entry.passwordFile, 'utf-8').replace(/[\r\n]+$/, ''); } catch { return { ok: false, reason: 'password_file_unreadable' }; }
    if (!pw) return { ok: false, reason: 'password_file_empty' };
    return { ok: true, header: `Basic ${Buffer.from(`${user}:${pw}`).toString('base64')}`, authenticated: true };
  }
  const envName = typeof entry.passwordEnv === 'string' && /^[A-Z_][A-Z0-9_]{0,63}$/.test(entry.passwordEnv) ? entry.passwordEnv : null;
  if (envName && env[envName]) return { ok: true, header: `Basic ${Buffer.from(`${user}:${env[envName]}`).toString('base64')}`, authenticated: true };
  return { ok: true, header: null, authenticated: false };
}

// ---- HTTP client with a hard route allow-list ----
const ROUTES = [
  ['GET', /^\/global\/health$/], ['GET', /^\/session\/status$/], ['GET', /^\/permission$/], ['GET', /^\/event$/],
  ['GET', /^\/session\/(ses_[A-Za-z0-9]+)$/], ['GET', /^\/session\/(ses_[A-Za-z0-9]+)\/message\?limit=\d{1,4}(?:&before=[A-Za-z0-9%_.-]{1,1536})?$/],
  ['POST', /^\/session\/(ses_[A-Za-z0-9]+)\/prompt_async$/],
];
// History is read NEWEST-FIRST in pages (`?limit=N` returns the newest N in ascending order, `X-Next-Cursor` pages older; verified on 1.19.6).
// An unpaged GET returns the whole transcript, which for a long session is megabytes per poll. A lookup stops once a page reaches messages
// created before our first POST (minus a skew margin): our message can not be older than that. Hitting the page bound first is NOT "absent".
export const HISTORY_PAGE = 50, HISTORY_MAX_PAGES = 40, HISTORY_SKEW_MS = 60000;
const CURSOR_RE = /^[A-Za-z0-9+/=_-]{1,1024}$/;
export class OcClient {
  constructor({ baseUrl, header = null, sessionId, timeoutMs = 5000, maxBytes = 8 * 1024 * 1024 }) {
    const p = parseServerUrl(baseUrl); if (!p.ok) throw Object.assign(new Error(p.reason), { code: 'BAD_URL' });
    this.p = p; this.header = header; this.sessionId = sessionId; this.timeoutMs = timeoutMs; this.maxBytes = maxBytes;
  }
  _opts(method, path, extra = {}) {
    if (!ROUTES.some(([m, re]) => { const x = re.exec(path); return m === method && x && (!x[1] || x[1] === this.sessionId); })) throw Object.assign(new Error(`route_not_allowed:${method} ${path.slice(0, 40)}`), { code: 'FORBIDDEN_ROUTE' });
    const headers = { accept: 'application/json', ...(this.header ? { authorization: this.header } : {}), ...extra };
    return { hostname: this.p.hostname, port: this.p.port, method, path, headers, agent: false };
  }
  _req(method, path, body) {
    return new Promise((resolve, reject) => {
      let o; try { o = this._opts(method, path, body !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}); } catch (e) { reject(e); return; }
      const req = http.request(o, (res) => {
        const chunks = []; let n = 0;
        res.on('data', (c) => { n += c.length; if (n > this.maxBytes) { req.destroy(Object.assign(new Error('response_too_large'), { code: 'TOO_LARGE' })); return; } chunks.push(c); });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf-8') }));
        res.on('error', (e) => reject(Object.assign(new Error(`http_error:${e.code || e.message}`), { code: 'DOWN' })));
      });
      req.setTimeout(this.timeoutMs, () => req.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })));
      req.on('error', (e) => reject(Object.assign(new Error(`server_unreachable:${e.code || e.message}`.slice(0, 100)), { code: e.code === 'TIMEOUT' || e.code === 'TOO_LARGE' ? e.code : 'DOWN' })));
      if (body !== undefined) req.write(body);
      req.end();
    });
  }
  async json(method, path, body) {
    const r = await this._req(method, path, body === undefined ? undefined : JSON.stringify(body));
    if (r.status === 401 || r.status === 403) throw Object.assign(new Error('server_auth_refused (check the password file)'), { code: 'AUTH' });
    if (r.status === 404) return { missing: true, status: 404 };
    if (r.status < 200 || r.status >= 300) throw Object.assign(new Error(`server_status_${r.status}`), { code: 'STATUS', status: r.status });
    if (!r.text) return { status: r.status, data: null, headers: r.headers };
    try { return { status: r.status, data: JSON.parse(r.text), headers: r.headers }; } catch { throw Object.assign(new Error('server_bad_json'), { code: 'BAD_JSON' }); }
  }
  health() { return this.json('GET', '/global/health'); }
  session() { return this.json('GET', `/session/${this.sessionId}`); }
  async busy() {   // map of non-idle sessions; ours is idle only when it is ABSENT (or explicitly idle)
    const r = await this.json('GET', '/session/status'); const m = r.data && typeof r.data === 'object' ? r.data : {};
    const s = m[this.sessionId]; return !!(s && s.type !== 'idle');
  }
  async permissions() {   // read-only: pending permission requests for OUR session. This client never replies to one.
    const r = await this.json('GET', '/permission'); const l = Array.isArray(r.data) ? r.data : [];
    return l.filter((p) => p && p.sessionID === this.sessionId).map((p) => ({ id: String(p.id || '').slice(0, 40), title: String(p.title || p.permission || p.type || '').slice(0, 60) }));
  }
  // one page of history: { list, next } (next = the server's cursor for the page of OLDER messages, or null when this was the oldest)
  async messagesPage({ limit = HISTORY_PAGE, before = null } = {}) {
    if (before !== null && !CURSOR_RE.test(before)) throw Object.assign(new Error('server_bad_cursor'), { code: 'BAD_JSON' });
    const r = await this.json('GET', `/session/${this.sessionId}/message?limit=${Math.max(1, Math.min(9999, limit | 0))}${before !== null ? `&before=${encodeURIComponent(before)}` : ''}`);
    if (r.missing) return null; if (!Array.isArray(r.data)) throw Object.assign(new Error('server_bad_history'), { code: 'BAD_JSON' });
    const nx = r.headers && r.headers['x-next-cursor']; return { list: r.data, next: typeof nx === 'string' && nx ? nx : null };
  }
  // null = provably absent (the whole history, or every message since `sinceMs - skew`, was read and our id is not there); throws when that can
  // not be established (session gone: NO_SESSION; page bound reached: HISTORY_LIMIT; any transport/parse error).
  async findMessage(ocId, { sinceMs = null, pageSize = HISTORY_PAGE, maxPages = HISTORY_MAX_PAGES } = {}) {
    let before = null; const seenCursors = new Set();
    for (let p = 0; p < maxPages; p++) {
      const pg = await this.messagesPage({ limit: pageSize, before }); if (pg === null) throw Object.assign(new Error('session_missing'), { code: 'NO_SESSION' });
      const hit = pg.list.find((m) => m && m.info && m.info.id === ocId && (!m.info.sessionID || m.info.sessionID === this.sessionId)); if (hit) return hit;
      if (!pg.list.length || !pg.next) return null;   // reached the oldest message
      if (sinceMs !== null) {
        const ts = pg.list.map((m) => Number(m?.info?.time?.created)).filter((x) => Number.isFinite(x) && x > 0);
        if (ts.length === pg.list.length && Math.min(...ts) < sinceMs - HISTORY_SKEW_MS) return null;   // paged past the moment of our first POST
      }
      if (seenCursors.has(pg.next)) throw Object.assign(new Error('server_cursor_loop'), { code: 'BAD_JSON' }); seenCursors.add(pg.next); before = pg.next;
    }
    throw Object.assign(new Error(`history_too_long_to_verify (more than ${maxPages * pageSize} messages since the first post)`), { code: 'HISTORY_LIMIT' });
  }
  // the ONE mutating call: pointer text only
  postPrompt(ocId, text) { return this.json('POST', `/session/${this.sessionId}/prompt_async`, { messageID: ocId, parts: [{ type: 'text', text }] }); }
  // SSE: invokes onEvent(parsedJson) for each event of our session; returns {close()}. Connection errors are reported once via onClose.
  events(onEvent, onClose = () => {}) {
    let req = null; let closed = false; const fin = (why) => { if (closed) return; closed = true; try { req && req.destroy(); } catch {} onClose(why); };
    try {
      const o = this._opts('GET', '/event', { accept: 'text/event-stream' });
      req = http.request(o, (res) => {
        if (res.statusCode !== 200) { res.resume(); fin(`status_${res.statusCode}`); return; }
        let buf = '';
        res.setEncoding('utf-8');
        res.on('data', (c) => {
          buf += c; if (buf.length > 4 * 1024 * 1024) { fin('sse_overflow'); return; }
          let i; while ((i = buf.indexOf('\n\n')) >= 0) {
            const frame = buf.slice(0, i); buf = buf.slice(i + 2);
            const data = frame.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n'); if (!data) continue;
            let j; try { j = JSON.parse(data); } catch { continue; }
            try { onEvent(j); } catch {}
          }
        });
        res.on('end', () => fin('ended')); res.on('error', () => fin('error'));
      });
      req.on('error', () => fin('error')); req.end();
    } catch { fin('error'); }
    return { close: () => fin('closed'), get closed() { return closed; } };
  }
}
// does an event (or history entry) mention OUR message id in OUR session? Only ids are compared; text is never inspected.
export function eventMentions(ev, ocId, sessionId) {
  const p = ev && ev.properties; if (!p || typeof p !== 'object') return false;
  const sid = p.sessionID || p.info?.sessionID || p.part?.sessionID;
  if (sid && sid !== sessionId) return false;
  return p.info?.id === ocId || p.part?.messageID === ocId || p.messageID === ocId;
}

// ---- registration lookup (rides on the bridge registry, so the bridge supervises the project's daemon + worker) ----
export function ocEntry(store, selfHex) { const e = store.entryFor(selfHex); return e && e.harness === 'opencode' ? e : null; }
export function pubkeyOfProject(project) {
  const id = JSON.parse(readFileSync(join(project, '.claude', 'agent', 'identity.json'), 'utf-8')); const pk = String(id.public_key || ''); const hex = pk.length === 66 ? pk.slice(2) : pk;
  if (!HEX64.test(hex)) throw new Error('identity.json has no usable public key'); return hex;
}
export function clientFor(entry, { timeoutMs, env } = {}) {
  const cr = loadCredentials(entry, env); if (!cr.ok) throw Object.assign(new Error(cr.reason), { code: 'CREDS' });
  return { client: new OcClient({ baseUrl: entry.baseUrl, header: cr.header, sessionId: entry.sessionId, timeoutMs }), authenticated: cr.authenticated };
}
// Is the registered server reachable and the bound session present? Read-only. Used by register, status and ready().
export async function probeSession(entry, { env, pinned = TESTED_VERSION, strict = false } = {}) {
  let c; try { c = clientFor(entry, { timeoutMs: 3000, env }); } catch (e) { return { ok: false, reason: e.message }; }
  try {
    const h = await c.client.health(); if (h.missing || !h.data || h.data.healthy === false) return { ok: false, reason: 'server_unhealthy' };
    const version = String(h.data.version || '');
    if (strict && version !== pinned) return { ok: false, reason: `opencode_version_${version || 'unknown'}_not_pinned_${pinned}`, version };
    const s = await c.client.session(); if (s.missing) return { ok: false, reason: 'session_not_found (it was deleted or the server uses another data directory)', version };
    if (s.data && s.data.id && s.data.id !== entry.sessionId) return { ok: false, reason: 'session_id_mismatch', version };
    return { ok: true, version, authenticated: c.authenticated };
  } catch (e) { return { ok: false, reason: e.code === 'AUTH' ? e.message : e.code === 'DOWN' || e.code === 'TIMEOUT' ? `opencode_server_unreachable (${e.message.slice(0, 60)})` : `probe_failed:${String(e.message).slice(0, 80)}`, version: undefined }; }
}

// ---- delivery records ----
export const ocDirs = (inboxRoot) => ({ deliveries: join(inboxRoot, 'opencode-deliveries'), prompts: join(inboxRoot, 'session-prompts'), answers: join(inboxRoot, 'session-answers') });
export class OcDeliveries {
  constructor(inboxRoot) { this.root = inboxRoot; this.dirs = ocDirs(inboxRoot); this.ib = new Inbox(inboxRoot); for (const d of Object.values(this.dirs)) mkdirSync(d, { recursive: true, mode: 0o700 }); }
  path(msgId) { if (!/^[0-9a-f]{64}$/.test(msgId)) throw new Error('bad message id'); return join(this.dirs.deliveries, `${msgId}.json`); }
  get(msgId) { try { return JSON.parse(readFileSync(this.path(msgId), 'utf-8')); } catch { return null; } }
  list(f = () => true) { const o = []; try { for (const n of readdirSync(this.dirs.deliveries)) if (n.endsWith('.json')) { try { const r = JSON.parse(readFileSync(join(this.dirs.deliveries, n), 'utf-8')); if (f(r)) o.push(r); } catch {} } } catch {} return o; }
  byPrefix(prefix) { if (!/^[0-9a-f]{12,64}$/.test(prefix)) return []; try { return readdirSync(this.dirs.deliveries).filter((n) => n.startsWith(prefix) && n.endsWith('.json')).map((n) => n.slice(0, -5)); } catch { return []; } }
  update(msgId, fn) {
    return this.ib.withLock(`od-${msgId.slice(0, 32)}`, () => { const r = this.get(msgId); if (!r) return null; const out = fn(r) || r; writeAtomic(this.path(msgId), JSON.stringify(out)); return out; });
  }
  // Create-once. The nonce stays in the 0600 record beside its hash so a re-post after an unknown outcome repeats the SAME pointer.
  ensure({ msgId, sessionId, project }) {
    return this.ib.withLock(`od-${msgId.slice(0, 32)}`, () => {
      let r = this.get(msgId); if (r) return { rec: r, created: false };
      const nonce = randomBytes(12).toString('hex');
      r = { msgId, sessionId, project, cycle: 1, inc: randomBytes(8).toString('hex'), gen: 0, ocId: null, nonce, nonceHash: sha256(nonce), state: 'sending', createdAt: iso(), events: [{ t: iso(), stage: 'created' }] };
      writeAtomic(this.path(msgId), JSON.stringify(r)); return { rec: r, created: true };
    });
  }
  prune(ttlDays, isOpen) {
    const cutoff = Date.now() - ttlDays * 86400000; let n = 0;
    // any state: a delivery left `sending`/`posted` whose ledger message has since closed (failed, ambiguous) is dead too — isOpen guards the rest
    for (const r of this.list(() => true)) {
      const last = Date.parse(r.updatedAt || r.createdAt) || 0; if (last >= cutoff || isOpen(r.msgId)) continue;
      for (const f of [this.path(r.msgId), join(this.dirs.prompts, `${r.msgId}.txt`), join(this.dirs.answers, `${r.msgId}.json`)]) { try { unlinkSync(f); } catch {} }
      n++;
    }
    return n;
  }
}
function writeAtomic(path, content) {
  const tmp = `${path}.tmp.${process.pid}.${randomBytes(3).toString('hex')}`;
  const fd = openSync(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600);
  try { writeSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, path);
  try { const d = openSync(dirname(path), 'r'); try { fsyncSync(d); } finally { closeSync(d); } } catch {}
}
export const stamp = (r, stage, extra = {}) => { r.updatedAt = iso(); (r.events = r.events || []).push({ t: iso(), stage, ...extra }); if (r.events.length > 50) r.events.splice(1, r.events.length - 50); return r; };

// ---- read/reply hook ----
const NOPE = (id) => `no such message "${String(id || '').slice(0, 24)}" for this session`;
const MAX_REPLY = 16000;
const OPEN = ['sending', 'posted', 'started'];
export function authorizeCall({ project, id, nonce, callerSessionId, store = new BridgeStore() }) {
  const fail = (m = NOPE(id), code = 2) => ({ ok: false, error: m, code });
  let selfHex; try { selfHex = pubkeyOfProject(project); } catch { return fail(); }
  const entry = ocEntry(store, selfHex); if (!entry || entry.project !== project) return fail();
  if (callerSessionId !== undefined && callerSessionId !== null && callerSessionId !== entry.sessionId) return fail();
  const m = /^([0-9a-f]{12,64})$/i.exec(String(id || '')); if (!m || typeof nonce !== 'string' || !/^[0-9a-f]{24}$/.test(nonce)) return fail();
  const od = new OcDeliveries(inboxRootFor(project)); const hits = od.byPrefix(m[1].toLowerCase());
  if (hits.length !== 1) return fail(hits.length > 1 ? `"${id}" is ambiguous — use a longer id` : NOPE(id));
  const rec = od.get(hits[0]); if (!rec || rec.sessionId !== entry.sessionId) return fail();
  const a = Buffer.from(sha256(nonce)); const b = Buffer.from(String(rec.nonceHash || ''));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return fail();
  if (!OPEN.includes(rec.state)) return fail(`message delivery is "${rec.state}" — it is closed`, 3);
  return { ok: true, od, rec, msgId: hits[0], entry, project, via: callerSessionId ? 'host-session' : 'cli-nonce' };
}
export function readMessage(auth) {
  const { od, msgId, project } = auth; const pf = join(od.dirs.prompts, `${msgId}.txt`);
  if (!existsSync(pf)) return { ok: false, error: 'this message has not been dispatched to a session (nothing to read yet)', code: 3 };
  const ib = new Inbox(inboxRootFor(project)); const rec = ib.get(msgId); if (!rec) return { ok: false, error: NOPE(msgId), code: 2 };
  if (!['queued', 'leased', 'dispatched', 'started', 'finished', 'reply_queued', 'replied'].includes(rec.state)) return { ok: false, error: `message is in state "${rec.state}" — it is closed`, code: 3 };
  let okRead = false;   // under the delivery lock: the cycle must still be open and the nonce still this cycle's
  od.update(msgId, (r) => { if (!OPEN.includes(r.state) || r.nonceHash !== auth.rec.nonceHash) return r; okRead = true; if (!r.readAt) { r.readAt = iso(); r.state = 'started'; stamp(r, 'authenticated_read', { via: auth.via }); } return r; });
  if (!okRead) return { ok: false, error: 'message delivery is closed', code: 3 };
  ib.update(msgId, (r) => { if (!r.sessionReadAt) { r.sessionReadAt = iso(); r.events.push({ t: iso(), stage: 'session_read', via: 'opencode' }); } return r; });
  const ex = answerRead(join(od.dirs.answers, `${msgId}.json`), project, od.get(msgId) || null).kind;
  return { ok: true, text: readFileSync(pf, 'utf-8') + (ex === 'answer' ? '\n(note: this message has already been answered)' : ex === 'tombstone' ? '\n(note: the answer window for this message has ended)' : '') };
}
export function replyMessage(auth, text, via = 'reply') {
  const { od, msgId, project } = auth; const ib = new Inbox(inboxRootFor(project)); const rec = ib.get(msgId); if (!rec) return { ok: false, error: NOPE(msgId), code: 2 };
  const cur = od.get(msgId);
  if (!cur || cur.nonceHash !== auth.rec.nonceHash || !OPEN.includes(cur.state)) return { ok: false, error: 'message delivery is closed', code: 3 };
  if (!cur.readAt) return { ok: false, error: 'read the message first — answers are accepted only after an authenticated read', code: 3 };
  if (['skipped', 'denied', 'review', 'quarantined', 'failed', 'ambiguous', 'needs_approval'].includes(rec.state)) return { ok: false, error: `message is closed (state "${rec.state}"); the answer window has ended — ask the operator (a2a-doctor shows why)`, code: 3 };
  const isReplyKind = rec.verdict?.kind === 'a2a.reply' || rec.verdict?.noReply;
  let t = '';
  if (via === 'ack') { if (!isReplyKind) return { ok: false, error: '`ack` is only for a peer REPLY; answer a message with `reply`', code: 2 }; }
  else {
    if (isReplyKind) return { ok: false, error: 'this is a peer REPLY (terminal): use ack, not reply — replying to a reply is suppressed', code: 2 };
    t = String(text ?? '').trim(); if (!t) return { ok: false, error: 'empty answer', code: 2 }; if (t.length > MAX_REPLY) t = t.slice(0, MAX_REPLY) + '\n[truncated]';
  }
  const af = join(od.dirs.answers, `${msgId}.json`);
  // STAMPED ANSWER (docs/a2a-identity-model.md, same shape as `a2a-session.mjs reply`): the answer carries its writer (`owner` = the registered OpenCode session id, the identity
  // binding's native_ref), the binding `epoch` it observed and the delivery CYCLE stamp (`cycle: {inc, gen}`), so every reader (`answerRead`) accepts it only for the cycle and owner
  // it was written for. Under an identity binding the delivery's session must be the ACTIVE owner (else the oracle-free "no such message"); the binding is re-read immediately before publishing.
  // The CLI caller is authenticated by the pointer's nonce only (an OpenCode shell has no session identity of its own): `owner` is the REGISTERED session, not a proven caller.
  const owner = auth.entry.sessionId;
  const bnd0 = bindingOf(project);
  if (bnd0 && (bnd0.state !== 'active' || (bnd0.native_ref && bnd0.native_ref !== owner))) return { ok: false, error: NOPE(msgId), code: 2 };
  const bnd1 = bindingOf(project);
  if (bnd1 && (bnd1.state !== 'active' || (bnd1.native_ref && bnd1.native_ref !== owner) || !bnd0 || bnd1.epoch !== bnd0.epoch)) return { ok: false, error: NOPE(msgId), code: 2 };
  const dl = od.get(msgId); const cyc = cycleStamp(dl);
  const BUSY = 'busy: the answer slot still holds a previous delivery cycle\'s state that the worker has not cleared yet; nothing was recorded; retry the same command in ~10 seconds, and tell the operator if it persists';
  if (answerRead(af, project, dl).kind === 'stale') return { ok: false, error: BUSY, code: 5 };
  const doc = { text: t, repliedAt: iso(), readAt: rec.sessionReadAt || null, via, owner, ...(bnd1 ? { epoch: bnd1.epoch } : {}), ...(cyc ? { cycle: { inc: cyc.inc, gen: cyc.gen, tok: null, owner: null } } : {}) };
  if (!createOnceFile(af, JSON.stringify(doc))) {
    const k = answerRead(af, project, od.get(msgId)).kind;
    return k === 'tombstone' ? { ok: false, error: 'the answer window for this message has ended (the worker closed it) — your answer was NOT sent; tell the operator', code: 3 } : k === 'stale' ? { ok: false, error: BUSY, code: 5 } : { ok: false, error: 'already answered — a second answer is refused (one reply per message)', code: 4 };
  }
  // post-check with the readers' OWN predicate: published but not affirmatively valid for the current cycle/owner = UNCERTAIN (never resend for this pointer)
  const post = answerRead(af, project, od.get(msgId));
  if (post.kind !== 'answer') return { ok: false, error: `UNCERTAIN: your answer was published, but it is not valid for the current delivery cycle/owner any more (${post.kind}); do NOT resend for THIS pointer; if a NEW pointer for this message arrives, answer that one, otherwise tell the operator`, code: 6 };
  od.update(msgId, (r) => stamp(r, 'answered')); return { ok: true, id: msgId.slice(0, 20), recorded: via };
}
