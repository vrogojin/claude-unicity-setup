// a2a-codex-rpc.mjs — transport to the shared Codex App Server for the interactive Codex wake (docs/a2a-codex-session.md).
//
//   * CodexRpc: JSON-RPC over WebSocket on the control socket with a HARD method allow-list and EXPLICIT call outcomes
//     (`not_sent | rejected | accepted | unknown`): callers decide from the outcome, never from an exception message
//   * checkSocket: only a unix socket owned by this user (symlink chain and directories verified) is ever dialled
//   * version pin for the experimental `thread/queue/*` API (unknown versions fail closed)
//   * read-only probes: threadState, listQueued, findStarted, probeThread
//
// Never sent: turn/start|steer|interrupt, thread/start|resume|fork, any override field, any answer to a server request (approvals).

import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { wsConnect } from './a2a-ws.mjs';

// the Codex build whose queue API shapes were verified (the default pin)
export const TESTED_VERSION = '0.163.0';
// every JSON-RPC method this client can send; anything else is refused before it reaches the socket
export const ALLOWED_METHODS = new Set(['initialize', 'thread/loaded/list', 'thread/read', 'thread/queue/add', 'thread/queue/list', 'thread/queue/delete']);
// the four transport outcomes of one call (docs/a2a-codex-session.md "Evidence rules")
export const OUTCOMES = Object.freeze(['not_sent', 'rejected', 'accepted', 'unknown']);
// shape of a usable version string / pin
export const VERSION_RE = /^\d+\.\d+\.\d+$/;
// default control socket of the shared daemon ($CODEX_HOME or ~/.codex)
export const defaultSocket = (env = process.env) => join(env.CODEX_HOME || join(homedir(), '.codex'), 'app-server-control', 'app-server-control.sock');

// the daemon version from an `initialize` userAgent ('' when absent)
export function versionOf(userAgent) { const m = /\/(\d+\.\d+\.\d+)/.exec(String(userAgent || '')); return m ? m[1] : ''; }
// exact-match version gate -> { ok } | { ok: false, reason }
export function versionGate(version, pinned = TESTED_VERSION) {
  if (!VERSION_RE.test(String(pinned || ''))) return { ok: false, reason: `codex_pinned_version_invalid (${String(pinned).slice(0, 20)})` };
  if (!version) return { ok: false, reason: 'codex_version_unknown (the daemon did not report a version; the experimental queue API is not used)' };
  if (version !== pinned) return { ok: false, reason: `codex_version_${version}_not_pinned_${pinned} (experimental thread/queue API verified only on ${pinned}; re-verify and set codexSession.pinnedVersion)` };
  return { ok: true };
}

// JSON-RPC client. `call()` never rejects: it resolves { outcome, result?, error? }.
//   not_sent  nothing was handed to the socket (method refused, or the connection was already closed)
//   rejected  the daemon answered OUR request with a JSON-RPC error
//   accepted  the daemon answered OUR request with a result
//   unknown   the request was written and no answer arrived (timeout, connection closed afterwards)
export class CodexRpc {
  constructor(ws) {
    this.ws = ws; this.nextId = 1; this.pending = new Map(); this.closed = false; this.unanswered = 0; this.version = '';
    ws.onmessage = (t) => this._on(t);
    ws.onclose = (why) => { this.closed = true; this.closeReason = why; for (const [, p] of this.pending) p({ outcome: 'unknown', error: `daemon_connection_closed:${why}` }); this.pending.clear(); };
  }
  static async connect(socket, { pinned = TESTED_VERSION, strict = true, timeoutMs = 5000 } = {}) {
    const down = (m) => Object.assign(new Error(`daemon_unreachable:${m}`), { code: 'DAEMON_DOWN' });
    const sc = checkSocket(socket); if (!sc.ok) throw down(sc.reason);
    let ws; try { ws = await wsConnect(sc.path, { timeoutMs }); } catch (e) { throw down(e.code || e.message); }
    // connect used the resolved path: the configured path must still resolve to the same trusted socket
    const sc2 = checkSocket(socket); if (!sc2.ok || sc2.path !== sc.path) { try { ws.close(); } catch {} throw down('socket_changed_during_connect'); }
    const c = new CodexRpc(ws);
    try {
      const r = await c.request('initialize', { clientInfo: { name: 'a2a-codex-session', title: 'Unicity A2A waker', version: '1.0.0' }, capabilities: { experimentalApi: true } }, timeoutMs);
      c.version = versionOf(r && r.userAgent); c.ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'initialized', params: {} }));
    } catch (e) { c.close(); throw e; }
    const g = versionGate(c.version, pinned);
    // strict:false (operator override after re-verifying) relaxes only a KNOWN mismatch; an unknown version or a bad pin never passes
    if (!g.ok && (strict || !c.version || !VERSION_RE.test(String(pinned || '')))) { c.close(); throw Object.assign(new Error(g.reason), { code: 'VERSION' }); }
    return c;
  }
  call(method, params, timeoutMs = 15000) {
    if (!ALLOWED_METHODS.has(method)) return Promise.resolve({ outcome: 'not_sent', error: `method_not_allowed:${method}`, code: 'FORBIDDEN_METHOD' });
    if (this.closed || this.ws.closed) return Promise.resolve({ outcome: 'not_sent', error: 'daemon_connection_closed' });
    return new Promise((resolve) => {
      const id = this.nextId++;
      const t = setTimeout(() => { this.pending.delete(id); resolve({ outcome: 'unknown', error: `timeout:${method}` }); }, timeoutMs);
      this.pending.set(id, (o) => { clearTimeout(t); resolve(o); });
      this.ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params: params || {} }));   // synchronous hand-over to the socket
    });
  }
  // read-only convenience: the result, or a throw carrying the outcome
  async request(method, params, timeoutMs) {
    const r = await this.call(method, params, timeoutMs); if (r.outcome === 'accepted') return r.result;
    throw Object.assign(new Error(String(r.error || r.outcome)), { outcome: r.outcome, ...(r.code ? { code: r.code } : {}) });
  }
  _on(text) {
    let m; try { m = JSON.parse(text); } catch { return; }
    if (m.id !== undefined && !m.method && (m.result !== undefined || m.error !== undefined)) {
      const p = this.pending.get(m.id); if (!p) return; this.pending.delete(m.id);
      p(m.error ? { outcome: 'rejected', error: `${m.error.message || 'rpc_error'} (${m.error.code})` } : { outcome: 'accepted', result: m.result });
    } else if (m.id !== undefined && m.method) { this.unanswered++; this.lastServerRequest = String(m.method).slice(0, 80); }   // approvals etc.: never answered
  }
  close() { try { this.ws.close(); } catch {} }
}
const dialable = (p, max = process.platform === 'darwin' ? 103 : 107) => (Buffer.byteLength(p) > max ? { ok: false, reason: `socket_path_too_long:${Buffer.byteLength(p)}_bytes_over_${max}` } : { ok: true, path: p });   // connect() dials the RESOLVED path; past sun_path (macOS 104, Linux 108, NUL included) the kernel truncates it and distinct sockets collide
const REAL_FS = { lstat: lstatSync, readlink: readlinkSync, realpath: realpathSync, uid: () => (typeof process.getuid === 'function' ? process.getuid() : null) };
// Only a real unix socket owned by this user is trusted. Codex 0.163.0 publishes its control socket as a SYMLINK into /tmp/codex-daemon-<uid>/: a
// symlink is accepted only if every link is owned by this user, the target is a socket owned by this user, its directory is user-owned and not
// group/world writable, and every higher ancestor is root/user-owned and not writable (unless sticky). -> { ok, path (resolved) } | { ok: false, reason }
// `fsx` injects lstat / readlink / realpath / uid (tests).
export function checkSocket(path, fsx = {}) {
  const f = { ...REAL_FS, ...fsx }; const me = f.uid();
  if (typeof path !== 'string' || !path.startsWith('/')) return { ok: false, reason: 'socket_path_not_absolute' };
  const owned = (st) => me === null || st.uid === me;
  let st; try { st = f.lstat(path); } catch (e) { return { ok: false, reason: e.code || 'socket_missing' }; }
  if (!st.isSymbolicLink()) {
    if (!st.isSocket()) return { ok: false, reason: 'not_a_socket' };
    if (!owned(st)) return { ok: false, reason: 'socket_not_owned_by_this_user' };
    return dialable(path);
  }
  let cur = path; let hops = 0;
  try {
    while (st.isSymbolicLink()) {
      if (++hops > 8) return { ok: false, reason: 'socket_symlink_chain_too_long' };
      if (!owned(st)) return { ok: false, reason: 'socket_symlink_not_owned_by_this_user' };
      const t = f.readlink(cur); cur = t.startsWith('/') ? t : join(dirname(cur), t); st = f.lstat(cur);
    }
  } catch (e) { return { ok: false, reason: e.code || 'socket_symlink_dangling' }; }
  if (!st.isSocket()) return { ok: false, reason: 'not_a_socket' };
  if (!owned(st)) return { ok: false, reason: 'socket_not_owned_by_this_user' };
  let real; try { real = f.realpath(cur); } catch (e) { return { ok: false, reason: e.code || 'socket_symlink_dangling' }; }
  let dir = dirname(real); let first = true;
  try {
    for (;;) {
      const ds = f.lstat(dir); const mode = ds.mode & 0o7777;
      if (first) { if (!owned(ds) || (mode & 0o022)) return { ok: false, reason: 'socket_dir_unsafe' }; }
      else if ((me !== null && ds.uid !== me && ds.uid !== 0) || ((mode & 0o022) && !(mode & 0o1000))) return { ok: false, reason: 'socket_ancestor_unsafe' };
      first = false; const up = dirname(dir); if (up === dir) break; dir = up;
    }
  } catch (e) { return { ok: false, reason: e.code || 'socket_dir_unreadable' }; }
  return dialable(real);
}

// connect, run fn(client), always close
export async function withRpc(socket, opts, fn) { const c = await CodexRpc.connect(socket, opts); try { return await fn(c); } finally { c.close(); } }

// Is the thread loaded, and what is it doing? Read-only (paginated loaded list). Throws when a read fails: a failed read is never "not loaded".
export async function threadState(c, threadId) {
  let loaded = false; let cursor = null;
  for (let i = 0; i < 20 && !loaded; i++) {
    const l = await c.request('thread/loaded/list', cursor ? { cursor } : {}); loaded = Array.isArray(l?.data) && l.data.includes(threadId);
    cursor = l?.nextCursor; if (!cursor) break;
  }
  if (!loaded) return { loaded: false, status: 'notLoaded' };
  const r = await c.request('thread/read', { threadId }); const th = r?.thread || {};
  return { loaded: true, status: String(th.status?.type || 'unknown'), ephemeral: th.ephemeral === true };
}
// START evidence: a user message carrying our clientUserMessageId in a turn -> { turnId } | null (not visible). Throws when the read fails.
export async function findStarted(c, threadId, cuid) {
  const r = await c.request('thread/read', { threadId, includeTurns: true });
  for (const t of r?.thread?.turns || []) for (const it of t.items || []) if (it && it.type === 'userMessage' && it.clientId === cuid) return { turnId: String(t.id) };
  return null;
}
// QUEUE evidence: EVERY item of the thread queue carrying this client id (the daemon does not dedupe them) -> queued submissions ([] = none listed).
// Throws when the read fails or the list does not end.
export async function listQueued(c, threadId, cuid) {
  let cursor = null; const out = [];
  for (let i = 0; i < 20; i++) {
    const r = await c.request('thread/queue/list', cursor ? { threadId, cursor } : { threadId });
    for (const q of r?.data || []) if (q && q.clientUserMessageId === cuid && typeof q.id === 'string') out.push(q);
    cursor = r?.nextCursor; if (!cursor) return out;
  }
  throw new Error('queue_list_too_long');
}
// one-shot readiness probe used by ready(), register and status -> { ok, version?, status?, reason? }
export async function probeThread({ socket, threadId, pinned, strict }) {
  try {
    return await withRpc(socket, { pinned, strict, timeoutMs: 3000 }, async (c) => {
      const st = await threadState(c, threadId);
      const reason = !st.loaded ? 'session_not_loaded' : st.ephemeral ? 'thread_is_ephemeral' : st.status === 'systemError' ? 'thread_system_error' : undefined;
      return { ok: !reason, version: c.version, ...st, reason };
    });
  } catch (e) { return { ok: false, reason: e.code === 'VERSION' ? e.message : e.code === 'DAEMON_DOWN' ? `codex_daemon_unreachable (${e.message.slice(0, 80)})` : `probe_failed:${String(e.message).slice(0, 80)}` }; }
}
