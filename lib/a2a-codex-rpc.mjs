// a2a-codex-rpc.mjs — transport to the user's shared Codex App Server (docs/a2a-codex-session.md): JSON-RPC over WebSocket on the control socket,
// a HARD method allow-list, the version gate for the experimental `thread/queue/*` API, and explicit transport OUTCOMES.
//
// Outcomes (`call`): 'not_sent' (nothing left this process), 'rejected' (the server answered with an error), 'accepted' (the server answered with a
// result), 'unknown' (sent, no answer: timeout or the connection dropped after the write). Callers decide from the outcome, never from message text.
// Server -> client requests (approvals, elicitations) are counted and NEVER answered: the human's TUI owns them. Nothing here writes to disk.

import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { wsConnect } from './a2a-ws.mjs';

// The App Server build whose `thread/queue/*` shapes were verified (spike + live gate); any other version fails closed unless the operator re-pins.
export const TESTED_VERSION = '0.163.0';
// The ONLY methods this client can send: read/probe methods plus our own queue item's add/list/delete. No turn/*, thread/start|resume|fork.
export const ALLOWED_METHODS = Object.freeze(new Set(['initialize', 'thread/loaded/list', 'thread/read', 'thread/queue/add', 'thread/queue/list', 'thread/queue/delete']));
// The four transport outcomes of one request.
export const OUTCOMES = Object.freeze(['not_sent', 'rejected', 'accepted', 'unknown']);
// Default control socket of the shared App Server ($CODEX_HOME/app-server-control/app-server-control.sock).
export const defaultSocket = (env = process.env) => join(env.CODEX_HOME || join(homedir(), '.codex'), 'app-server-control', 'app-server-control.sock');
// The semantic version in an App Server userAgent ("codex/0.163.0 (...)"), '' when absent.
export function versionOf(userAgent) { const m = /\/(\d+\.\d+\.\d+)/.exec(String(userAgent || '')); return m ? m[1] : ''; }
// A well-formed pin.
export const VERSION_RE = /^\d+\.\d+\.\d+$/;
// Exact-match version gate: an unknown version or a malformed pin never passes.
export function versionGate(version, pinned = TESTED_VERSION) {
  if (!VERSION_RE.test(String(pinned || ''))) return { ok: false, reason: `codex_pinned_version_invalid (${String(pinned).slice(0, 20)})` };
  if (!version) return { ok: false, reason: 'codex_version_unknown (the App Server did not report a version; the experimental queue API is not used)' };
  if (version !== pinned) return { ok: false, reason: `codex_version_${version}_not_pinned_${pinned} (thread/queue verified only on ${pinned}; re-verify and set codexSession.pinnedVersion)` };
  return { ok: true };
}
const err = (code, message) => Object.assign(new Error(message), { code });

// One JSON-RPC connection. `call` never throws: it returns { outcome, result?, error? }.
export class CodexRpc {
  constructor(ws) {
    this.ws = ws; this.nextId = 1; this.pending = new Map(); this.closed = false; this.unanswered = 0; this.version = '';
    ws.onmessage = (t) => this._on(t);
    ws.onclose = (why) => { this.closed = true; this.closeReason = why; for (const [, p] of this.pending) p.settle({ outcome: 'unknown', error: `connection_closed:${why}` }); this.pending.clear(); };
  }
  // Connect, verify the socket (before and after), initialize, apply the version gate. Throws DAEMON_DOWN or VERSION (nothing was sent but probes).
  static async connect(socket, { pinned = TESTED_VERSION, strict = true, timeoutMs = 5000 } = {}) {
    const sc = checkSocket(socket); if (!sc.ok) throw err('DAEMON_DOWN', `daemon_unreachable:${sc.reason}`);
    let ws; try { ws = await wsConnect(sc.path, { timeoutMs }); } catch (e) { throw err('DAEMON_DOWN', `daemon_unreachable:${e.code || e.message}`); }
    const sc2 = checkSocket(socket); if (!sc2.ok || sc2.path !== sc.path) { try { ws.close(); } catch {} throw err('DAEMON_DOWN', 'daemon_unreachable:socket_changed_during_connect'); }
    const c = new CodexRpc(ws);
    const r = await c.call('initialize', { clientInfo: { name: 'a2a-codex-session', title: 'Unicity A2A waker', version: '1.0.0' }, capabilities: { experimentalApi: true } }, timeoutMs);
    if (r.outcome !== 'accepted') { c.close(); throw err('DAEMON_DOWN', `daemon_unreachable:initialize_${r.outcome}`); }
    c.version = versionOf(r.result && r.result.userAgent); c._send({ jsonrpc: '2.0', method: 'initialized', params: {} });
    const g = versionGate(c.version, pinned);
    if (!g.ok && (strict || !c.version || !VERSION_RE.test(String(pinned || '')))) { c.close(); throw err('VERSION', g.reason); }
    return c;
  }
  _send(o) { this.ws.send(JSON.stringify(o)); }
  // One request -> { outcome: 'not_sent'|'rejected'|'accepted'|'unknown', result?, error? }.
  call(method, params, timeoutMs = 15000) {
    if (!ALLOWED_METHODS.has(method)) return Promise.resolve({ outcome: 'not_sent', error: `method_not_allowed:${method}` });
    if (this.closed || this.ws.closed) return Promise.resolve({ outcome: 'not_sent', error: 'connection_closed' });
    return new Promise((resolve) => {
      const id = this.nextId++; let done = false;
      const settle = (o) => { if (done) return; done = true; clearTimeout(t); this.pending.delete(id); resolve(o); };
      const t = setTimeout(() => settle({ outcome: 'unknown', error: `timeout:${method}` }), timeoutMs);
      this.pending.set(id, { settle });
      try { this._send({ jsonrpc: '2.0', id, method, params: params || {} }); } catch (e) { settle({ outcome: 'not_sent', error: `send_failed:${e.code || e.message}` }); }
    });
  }
  _on(text) {
    let m; try { m = JSON.parse(text); } catch { return; }
    if (m.id !== undefined && !m.method && (m.result !== undefined || m.error !== undefined)) {
      const p = this.pending.get(m.id); if (!p) return;
      if (m.error) p.settle({ outcome: 'rejected', error: `${String(m.error.message || 'rpc_error').slice(0, 120)} (${m.error.code})` }); else p.settle({ outcome: 'accepted', result: m.result });
    } else if (m.id !== undefined && m.method) { this.unanswered++; }   // approvals etc.: deliberately never answered
  }
  close() { this.closed = true; try { this.ws.close(); } catch {} }
}

// The control socket is full control over the user's Codex: talk only to a unix socket owned by this user. A symlink chain is accepted only if every
// link and the target are owned by this user, the target directory is owned by this user and not group/world writable, and every higher ancestor is
// root/user-owned and not writable unless sticky. Returns the RESOLVED path to connect to. POSIX only (no getuid: the owner checks are skipped).
const REAL_FS = { lstat: lstatSync, readlink: readlinkSync, realpath: realpathSync, uid: () => (typeof process.getuid === 'function' ? process.getuid() : null) };
export function checkSocket(path, fsx = {}) {
  const f = { ...REAL_FS, ...fsx }; const me = f.uid();
  if (typeof path !== 'string' || !path.startsWith('/')) return { ok: false, reason: 'socket_path_not_absolute' };
  const owned = (st) => me === null || st.uid === me;
  let st; try { st = f.lstat(path); } catch (e) { return { ok: false, reason: e.code || 'socket_missing' }; }
  if (!st.isSymbolicLink()) {
    if (!st.isSocket()) return { ok: false, reason: 'not_a_socket' };
    if (!owned(st)) return { ok: false, reason: 'socket_not_owned_by_this_user' };
    return { ok: true, path };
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
  return { ok: true, path: real };
}

// ---- read helpers: any outcome other than 'accepted' THROWS (E_UNREADABLE): an unreadable dependency is never "absent" ----
const need = async (c, method, params) => { const r = await c.call(method, params); if (r.outcome !== 'accepted') throw err('E_UNREADABLE', `${method}_${r.outcome}:${String(r.error || '').slice(0, 80)}`); return r.result; };
// Is the thread loaded, and in what state? Read-only (never starts, resumes or forks anything).
export async function threadState(c, threadId) {
  let loaded = false; let cursor = null;
  for (let i = 0; i < 20 && !loaded; i++) {
    const l = await need(c, 'thread/loaded/list', cursor ? { cursor } : {}); loaded = Array.isArray(l?.data) && l.data.includes(threadId);
    cursor = l?.nextCursor; if (!cursor) break;
  }
  if (!loaded) return { loaded: false, status: 'notLoaded' };
  const r = await need(c, 'thread/read', { threadId }); const th = r?.thread || {};
  return { loaded: true, status: String(th.status?.type || 'unknown'), ephemeral: th.ephemeral === true };
}
// Start evidence: a user message carrying our clientUserMessageId in some turn -> { turnId } | null.
export async function findStarted(c, threadId, cuid) {
  const r = await need(c, 'thread/read', { threadId, includeTurns: true });
  for (const t of r?.thread?.turns || []) for (const it of t.items || []) if (it && it.type === 'userMessage' && it.clientId === cuid) return { turnId: String(t.id) };
  return null;
}
// Our item in the thread's queue -> { id } | null (paginated, bounded).
export async function findQueued(c, threadId, cuid) {
  let cursor = null;
  for (let i = 0; i < 20; i++) {
    const r = await need(c, 'thread/queue/list', cursor ? { threadId, cursor } : { threadId });
    for (const q of r?.data || []) if (q && q.clientUserMessageId === cuid) return { id: String(q.id) };
    cursor = r?.nextCursor; if (!cursor) return null;
  }
  throw err('E_UNREADABLE', 'thread/queue/list_too_many_pages');
}
// thread/queue/add -> { outcome, submissionId? }. 'accepted' without a submission id is 'unknown' (the server may have queued it).
export async function queueAdd(c, { threadId, cuid, text }) {
  const r = await c.call('thread/queue/add', { threadId, clientUserMessageId: cuid, input: [{ type: 'text', text, text_elements: [] }] });
  if (r.outcome !== 'accepted') return r;
  const id = r.result && r.result.queuedSubmission && r.result.queuedSubmission.id;
  return id ? { outcome: 'accepted', submissionId: String(id) } : { outcome: 'unknown', error: 'queue_add_response_without_submission' };
}
// thread/queue/delete -> { confirmed: true } ONLY on a positive `deleted: true`; anything else is { confirmed: false, outcome, error }.
export async function queueDelete(c, { threadId, submissionId }) {
  const r = await c.call('thread/queue/delete', { threadId, queuedSubmissionId: submissionId });
  return { confirmed: r.outcome === 'accepted' && r.result && r.result.deleted === true, outcome: r.outcome, error: r.error || (r.outcome === 'accepted' ? 'deleted_not_true' : undefined) };
}
// Readiness probe: connect, version gate, thread loaded / not ephemeral / not in error. -> { ok, reason?, version, status }
export async function probeThread({ socket, threadId, pinned, strict, connect = CodexRpc.connect }) {
  let c;
  try { c = await connect(socket, { pinned, strict, timeoutMs: 3000 }); }
  catch (e) { return { ok: false, reason: e.code === 'VERSION' ? e.message : `codex_daemon_unreachable (${String(e.message).slice(0, 80)})` }; }
  try {
    const st = await threadState(c, threadId);
    const reason = !st.loaded ? 'session_not_loaded' : st.ephemeral ? 'thread_is_ephemeral' : st.status === 'systemError' ? 'thread_system_error' : undefined;
    return { ok: !reason, version: c.version, ...st, ...(reason ? { reason } : {}) };
  } catch (e) { return { ok: false, reason: `probe_failed:${String(e.message).slice(0, 80)}`, version: c.version }; }
  finally { c.close(); }
}
