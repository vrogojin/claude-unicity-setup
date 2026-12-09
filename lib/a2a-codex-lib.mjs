// a2a-codex-lib.mjs — shared pieces of the interactive Codex wake (docs/a2a-codex-session.md):
//   * CodexRpc: JSON-RPC over WebSocket on the Codex App Server control socket, with a HARD method allow-list
//   * version gate for the experimental `thread/queue/*` API (pinned build only; unknown versions fail closed)
//   * the per-message delivery record (create-once, one nonce hash per delivery cycle)
//   * authorizeCall/readMessage/replyMessage: what the A2A MCP server (lib/a2a-mcp.mjs) runs for the session's tool calls
//
// Hard rules (each has a test):
//   - the ONLY write-ish method this client can send is thread/queue/add (+ thread/queue/delete for our OWN queued item);
//     turn/start, turn/steer, turn/interrupt, thread/start|resume|fork and every override field are not in the allow-list
//   - server → client requests (approvals, elicitations, tool calls) are NEVER answered here: the human's TUI owns them
//   - peer text is never part of anything sent to the daemon: the pointer carries a key prefix, a message id and a nonce only

import { readFileSync, readdirSync, existsSync, mkdirSync, unlinkSync, renameSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { wsConnect } from './a2a-ws.mjs';
import { Inbox, inboxRootFor, fsyncDir, writeFileDurable } from './a2a-inbox.mjs';
import { BridgeStore, createOnceFile, iso, answerRead, cycleStamp, withAnswerLockAt, pubkeyOf, MAX_REPLY } from './a2a-bridge-lib.mjs';
import { openSafeDir } from './a2a-safe-dir.mjs';
import { bindingOf } from './a2a-binding.mjs';
import { stamp, transition, READABLE_STATES } from './a2a-codex-delivery.mjs';

export const TESTED_VERSION = '0.163.0';
export const ALLOWED_METHODS = new Set(['initialize', 'thread/loaded/list', 'thread/read', 'thread/queue/add', 'thread/queue/list', 'thread/queue/delete']);
export const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
export const defaultSocket = (env = process.env) => join(env.CODEX_HOME || join(homedir(), '.codex'), 'app-server-control', 'app-server-control.sock');
export const uuidForCycle = (msgId, cycle) => { const h = sha256(`a2a-codex-session|${msgId}|${cycle}`); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`; };

export function versionOf(userAgent) { const m = /\/(\d+\.\d+\.\d+)/.exec(String(userAgent || '')); return m ? m[1] : ''; }
// Exact match only: thread/queue/* is experimental and its shapes were verified on the pinned build alone.
export const VERSION_RE = /^\d+\.\d+\.\d+$/;
export function versionGate(version, pinned = TESTED_VERSION) {
  if (!VERSION_RE.test(String(pinned || ''))) return { ok: false, reason: `codex_pinned_version_invalid (${String(pinned).slice(0, 20)})` };
  if (!version) return { ok: false, reason: 'codex_version_unknown (the daemon did not report a version; the experimental queue API is not used)' };
  if (version !== pinned) return { ok: false, reason: `codex_version_${version}_not_pinned_${pinned} (experimental thread/queue API verified only on ${pinned}; re-verify and set codexSession.pinnedVersion)` };
  return { ok: true };
}

export class CodexRpc {
  constructor(ws) { this.ws = ws; this.nextId = 1; this.pending = new Map(); this.notes = []; this.closed = false; this.unanswered = 0; this.version = ''; this.listeners = new Set();
    ws.onmessage = (t) => this._on(t); ws.onclose = (why) => { this.closed = true; this.closeReason = why; for (const [, p] of this.pending) p.reject(new Error(`daemon_connection_closed:${why}`)); this.pending.clear(); }; }
  static async connect(socket, { pinned = TESTED_VERSION, strict = true, timeoutMs = 5000 } = {}) {
    const sc = checkSocket(socket); if (!sc.ok) throw Object.assign(new Error(`daemon_unreachable:${sc.reason}`), { code: 'DAEMON_DOWN' });
    let ws; try { ws = await wsConnect(sc.path, { timeoutMs }); } catch (e) { throw Object.assign(new Error(`daemon_unreachable:${e.code || e.message}`), { code: 'DAEMON_DOWN' }); }
    // TOCTOU: connect used the resolved path; re-verify that the path still resolves to the same, still-trusted socket
    const sc2 = checkSocket(socket); if (!sc2.ok || sc2.path !== sc.path) { try { ws.close(); } catch {} throw Object.assign(new Error(`daemon_unreachable:socket_changed_during_connect`), { code: 'DAEMON_DOWN' }); }
    const c = new CodexRpc(ws);
    try {
      const r = await c.request('initialize', { clientInfo: { name: 'a2a-codex-session', title: 'Unicity A2A waker', version: '1.0.0' }, capabilities: { experimentalApi: true } }, timeoutMs);
      c.version = versionOf(r && r.userAgent); c._send({ jsonrpc: '2.0', method: 'initialized', params: {} });
    } catch (e) { c.close(); throw e; }
    const g = versionGate(c.version, pinned);
    // strictVersion:false (operator override after re-verifying) relaxes only a KNOWN mismatch; an unknown version or a bad pin never passes
    if (!g.ok && (strict || !c.version || !VERSION_RE.test(String(pinned || '')))) { c.close(); throw Object.assign(new Error(g.reason), { code: 'VERSION' }); }
    return c;
  }
  _send(o) { this.ws.send(JSON.stringify(o)); }
  request(method, params, timeoutMs = 15000) {
    if (!ALLOWED_METHODS.has(method)) return Promise.reject(Object.assign(new Error(`method_not_allowed:${method}`), { code: 'FORBIDDEN_METHOD', notSent: true }));
    if (this.closed) return Promise.reject(Object.assign(new Error('daemon_connection_closed'), { notSent: true }));   // nothing left this process
    return new Promise((resolve, reject) => {
      const id = this.nextId++; const t = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout:${method}`)); }, timeoutMs);
      this.pending.set(id, { resolve: (v) => { clearTimeout(t); resolve(v); }, reject: (e) => { clearTimeout(t); reject(e); } });
      this._send({ jsonrpc: '2.0', id, method, params: params || {} });
    });
  }
  _on(text) {
    let m; try { m = JSON.parse(text); } catch { return; }
    if (m.id !== undefined && !m.method && (m.result !== undefined || m.error !== undefined)) {
      const p = this.pending.get(m.id); if (!p) return; this.pending.delete(m.id);
      if (m.error) p.reject(Object.assign(new Error(`${m.error.message || 'rpc_error'} (${m.error.code})`), { rpc: m.error })); else p.resolve(m.result);
    } else if (m.id !== undefined && m.method) { this.unanswered++; this.lastServerRequest = String(m.method).slice(0, 80); }   // approvals etc.: deliberately never answered
    else if (m.method) { this.notes.push(String(m.method).slice(0, 80)); if (this.notes.length > 50) this.notes.shift(); for (const l of this.listeners) { try { l(m); } catch {} } }   // only method names are kept (a notification may be MBs)
  }
  close() { try { this.ws.close(); } catch {} }
}

// The control socket is full control over the user's Codex: only talk to a real unix socket owned by this user (never a planted path or another
// user's socket, which could feed us fake "started" evidence or harvest pointers). POSIX only; on platforms without getuid the owner check is skipped.
// Codex 0.163.0 publishes its control socket / --listen path as a SYMLINK into /tmp/codex-daemon-<uid>/<hash>. A symlink is accepted only if every link
// in the chain is owned by this user, the resolved target is a socket owned by this user, its directory is owned by this user and not group/world
// writable, and every higher ancestor is root/user-owned and either not group/world writable or sticky (/tmp). Returns the RESOLVED path to connect to.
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

export async function withRpc(socket, opts, fn) { const c = await CodexRpc.connect(socket, opts); try { return await fn(c); } finally { c.close(); } }

// Is the thread loaded in the daemon, and what is it doing? Read-only. Never starts, resumes or forks anything.
export async function threadState(c, threadId) {
  let loaded = false; let cursor = null;
  for (let i = 0; i < 20 && !loaded; i++) {   // paginated: a busy daemon may list our thread on a later page
    const l = await c.request('thread/loaded/list', cursor ? { cursor } : {}); loaded = Array.isArray(l?.data) && l.data.includes(threadId);
    cursor = l?.nextCursor; if (!cursor) break;
  }
  if (!loaded) return { loaded: false, status: 'notLoaded' };
  const r = await c.request('thread/read', { threadId }); const th = r?.thread || {};
  return { loaded: true, status: String(th.status?.type || 'unknown'), ephemeral: th.ephemeral === true };
}
// Evidence that OUR queued item started a turn: a user message carrying our clientUserMessageId in some turn of the thread.
export async function findStarted(c, threadId, cuid) {
  const r = await c.request('thread/read', { threadId, includeTurns: true });
  for (const t of r?.thread?.turns || []) for (const it of t.items || []) if (it && it.type === 'userMessage' && it.clientId === cuid) return { turnId: t.id };
  return null;
}
export async function findQueued(c, threadId, cuid) {
  let cursor = null;
  for (let i = 0; i < 20; i++) {
    const r = await c.request('thread/queue/list', cursor ? { threadId, cursor } : { threadId });
    for (const q of r?.data || []) if (q.clientUserMessageId === cuid) return q;
    cursor = r?.nextCursor; if (!cursor) return null;
  }
  return null;
}
// The ONE retraction implementation (adapter window end and bridge unregister): find OUR queued submission (by the id the daemon gave us, else by clientUserMessageId) and delete it.
// -> { deleted: true } only on the daemon's positive `deleted:true`; { deleted: false, refused: true } when `guardOk` flipped before the mutation; otherwise { deleted: false }.
// Errors propagate (a failed lookup/delete is "unproven", never "absent"); the caller owns the connection.
export async function retractOwnQueued(rpc, threadId, rec, { guardOk = () => true } = {}) {
  let qid = rec.submissionId && rec.submissionId !== 'unknown' ? rec.submissionId : null;
  if (!qid) qid = (await findQueued(rpc, threadId, rec.cuid))?.id || null;
  if (!qid) return { deleted: false };
  if (!guardOk()) return { deleted: false, refused: true };   // judged AGAIN right before the only mutation: the reconnect/lookup above can take a while
  const r = await rpc.request('thread/queue/delete', { threadId, queuedSubmissionId: qid });
  return { deleted: r?.deleted === true };
}
export async function probeThread({ socket, threadId, pinned, strict }) {
  try { return await withRpc(socket, { pinned, strict, timeoutMs: 3000 }, async (c) => { const st = await threadState(c, threadId); return { ok: st.loaded && !st.ephemeral && st.status !== 'systemError', version: c.version, ...st, reason: !st.loaded ? 'session_not_loaded' : st.ephemeral ? 'thread_is_ephemeral' : st.status === 'systemError' ? 'thread_system_error' : undefined }; }); }
  catch (e) { return { ok: false, reason: e.code === 'VERSION' ? e.message : e.code === 'DAEMON_DOWN' ? `codex_daemon_unreachable (${e.message.slice(0, 80)})` : `probe_failed:${String(e.message).slice(0, 80)}` }; }
}

// ---- registration (rides on the bridge registry so the bridge supervises the project's daemon + worker) ----
export function codexEntry(store, selfHex) { const e = store.entryFor(selfHex); return e && e.harness === 'codex' ? e : null; }

// ---- delivery records ----
export const codexDirs = (inboxRoot) => ({ deliveries: join(inboxRoot, 'codex-deliveries'), prompts: join(inboxRoot, 'session-prompts'), answers: join(inboxRoot, 'session-answers') });
export class CodexDeliveries {
  constructor(inboxRoot) { this.root = inboxRoot; this.dirs = codexDirs(inboxRoot); this.ib = new Inbox(inboxRoot); mkdirSync(inboxRoot, { recursive: true, mode: 0o700 }); this.refused = null;
    this.reopen();
    for (const d of [this.dirs.prompts, this.dirs.answers]) mkdirSync(d, { recursive: true, mode: 0o700 }); }   // the records directory is written by this module: a symlinked one is refused (E_UNSAFE_DIR), never followed (prompts/answers are gated at their own use sites)
  // (re)check the records directory: refused (symlink, wrong owner...) = never followed, reads see nothing, writes throw, ready() reports it; ready() calls this again so a repaired directory recovers without a restart
  reopen() {
    try { openSafeDir(this.dirs.deliveries, { root: this.root, strict: false, create: true }).close(); this.refused = null; } catch (e) { if (e.code !== 'E_UNSAFE_DIR') throw e; this.refused = e.message; }
  }
  path(msgId) { if (!/^[0-9a-f]{64}$/.test(msgId)) throw new Error('bad message id'); return join(this.dirs.deliveries, `${msgId}.json`); }
  get(msgId) { if (this.refused) return null; try { return JSON.parse(readFileSync(this.path(msgId), 'utf-8')); } catch { return null; } }
  list(f = () => true) { const o = []; if (this.refused) return o; try { for (const n of readdirSync(this.dirs.deliveries)) if (n.endsWith('.json')) { try { const r = JSON.parse(readFileSync(join(this.dirs.deliveries, n), 'utf-8')); if (f(r)) o.push(r); } catch {} } } catch {} return o; }
  byPrefix(prefix) { if (this.refused || !/^[0-9a-f]{12,64}$/.test(prefix)) return []; try { return readdirSync(this.dirs.deliveries).filter((n) => n.startsWith(prefix) && n.endsWith('.json')).map((n) => n.slice(0, -5)); } catch { return []; } }
  // read-modify-write under one lock; the record is replaced atomically (tmp + rename inside Inbox is not exposed, so use create-once on a fresh tmp name)
  update(msgId, fn) {
    return this.ib.withLock(`cd-${msgId.slice(0, 32)}`, () => {
      const r = this.get(msgId); if (!r) return null; const out = fn(r) || r;
      this._write(msgId, out); return out;
    });
  }
  // The ONE way a record changes state: `event` goes through the transition table (lib/a2a-codex-delivery.mjs) under the delivery lock. -> { applied, rec } (rec = the record after; null if none).
  transition(msgId, event, data) {
    let res = { applied: false, rec: null };
    this.update(msgId, (r) => { res = transition(r, event, data); return r; });
    return res;
  }
  _write(msgId, rec) { if (this.refused) throw Object.assign(new Error(this.refused), { code: 'E_UNSAFE_DIR' }); const h = openSafeDir(this.dirs.deliveries, { root: this.root, strict: false }); try { writeAtomic(this.path(msgId), JSON.stringify(rec), h); } finally { h.close(); } }   // every write goes through the verified directory handle
  // Create-once. The cycle's nonce is kept in the 0600 record (beside its hash) so a re-send after an unknown outcome repeats the SAME pointer:
  // rotating it would make the original pointer's reads fail if that one did reach the session. It is no secret beyond the thread-id check
  // (the pointer sits in the thread's own history); same-UID file readers are outside the threat model.
  ensure({ msgId, threadId, project }) {
    return this.ib.withLock(`cd-${msgId.slice(0, 32)}`, () => {
      let r = this.get(msgId); const nonce = randomBytes(12).toString('hex');
      if (!r) { r = { msgId, threadId, project, cycle: 1, inc: randomBytes(8).toString('hex'), gen: 0, cuid: uuidForCycle(msgId, 1), nonce, nonceHash: sha256(nonce), state: 'sending', createdAt: iso(), events: [{ t: iso(), stage: 'created' }] }; this._write(msgId, r); return { rec: r, nonce, created: true }; }
      dirSync(dirname(this.path(msgId)));   // an earlier ensure may have renamed the record and then failed its dir fsync: every call re-proves durability before dispatch proceeds
      return { rec: r, nonce: null, created: false };
    });
  }
  // Every other state file of a delivery (prompt, answer) also goes through a verified safe directory handle: a symlinked prompts/answers directory is refused, never followed.
  // Create-once prompt for `a2a_read`; true when this call created it (an existing one is kept: a re-send repeats the SAME pointer).
  storePrompt(msgId, text) {
    const h = openSafeDir(this.dirs.prompts, { root: this.root, strict: false, create: true });
    try { return createOnceFile(join(this.dirs.prompts, `${msgId}.txt`), text); } finally { h.close(); }   // createOnceFile stages beside the target in its own safe `.staging` directory
  }
  // Remove the previous cycle's answer/tombstone/stale file BEFORE the cycle advances (caller advances only when this returned): runs under the answer lock, judged against the
  // record AS IT WILL BE (`next`), through the verified answers handle. Throws on any failure (the old cycle stays untouched and the next attempt retries).
  clearStaleAnswer(msgId, next, project, lock = (f, fn) => withAnswerLockAt(this.root, f, fn)) {
    const af = join(this.dirs.answers, `${msgId}.json`); const h = openSafeDir(this.dirs.answers, { root: this.root, strict: false });
    try {
      lock(af, () => {
        const k = answerRead(af, project, next).kind;
        if (h.same() && (k === 'tombstone' || k === 'stale' || (k === 'none' && existsSync(af)))) unlinkSync(h.join(`${msgId}.json`));
      });
    } finally { h.close(); }
  }
}
// Durable replace: the record must survive a host crash BEFORE the daemon can hold a queue item for it (a lost record would skip look-before-send).
let dirSync = fsyncDir;   // test seam (see _setDirSyncForTest)
export function _setDirSyncForTest(f) { const old = dirSync; dirSync = f || fsyncDir; return old; }
function writeAtomic(path, content, h) {
  const name = basename(path); const tmpName = `${name}.tmp.${process.pid}.${randomBytes(3).toString('hex')}`;
  if (!h.same()) throw Object.assign(new Error(`unsafe directory ${h.dir}: replaced`), { code: 'E_UNSAFE_DIR' });
  const tmp = h.join(tmpName);
  writeFileDurable(tmp, content);
  renameSync(tmp, h.join(name));
  dirSync(h.path);   // the canonical primitive tolerates only the documented unsupported-fsync-on-dir errnos; a genuine failure (EIO ...) propagates
}
export { stamp };

// ---- tool-call side (a2a-mcp.mjs) ----
// Identity binding gate (same rule as the Claude path and replyMessage): under a binding the caller must be the ACTIVE owner. A revoked/released/corrupt binding, or one
// bound to another session, refuses registration and every pointer read/answer, so a previously registered thread cannot read plaintext after a revoke/rebind.
export const bindingBlocks = (project, threadId) => { const b = bindingOf(project); return !!(b && (b.state !== 'active' || (b.native_ref && b.native_ref !== threadId))); };
const NOPE = (id) => `no such message "${String(id || '').slice(0, 24)}" for this session`;
// meta = the `_meta` object of an MCP tools/call; Codex writes `x-codex-turn-metadata.{thread_id,turn_id}` itself (the model cannot).
// Every failure says the same thing as "no such message" (no oracle for which ids exist or why a caller was refused).
export function authorizeCall({ project, meta, id, nonce, store = new BridgeStore() }) {
  const fail = (m = NOPE(id), code = 2) => ({ ok: false, error: m, code });
  let selfHex; try { selfHex = pubkeyOf(project); } catch { return fail(); }
  const entry = codexEntry(store, selfHex); if (!entry || entry.project !== project) return fail();
  const tm = meta && typeof meta === 'object' ? meta['x-codex-turn-metadata'] : null;
  if (!tm || typeof tm.thread_id !== 'string' || typeof tm.turn_id !== 'string' || !tm.turn_id) return fail();
  if (tm.thread_id !== entry.threadId) return fail();
  if (bindingBlocks(project, entry.threadId)) return fail();
  const m = /^([0-9a-f]{12,64})$/i.exec(String(id || '')); if (!m || typeof nonce !== 'string' || !/^[0-9a-f]{24}$/.test(nonce)) return fail();
  const cd = new CodexDeliveries(inboxRootFor(project)); const hits = cd.byPrefix(m[1].toLowerCase());
  if (hits.length !== 1) return fail(hits.length > 1 ? `"${id}" is ambiguous — use a longer id` : NOPE(id));
  const rec = cd.get(hits[0]); if (!rec || rec.threadId !== entry.threadId) return fail();
  const a = Buffer.from(sha256(nonce)); const b = Buffer.from(String(rec.nonceHash || ''));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return fail();
  if (!READABLE_STATES.includes(rec.state)) return fail(`message delivery is "${rec.state}" — it is closed`, 3);
  return { ok: true, cd, rec, msgId: hits[0], entry, turnId: tm.turn_id, project };
}
export function readMessage(auth) {
  const { cd, msgId, turnId, project } = auth; const pf = join(cd.dirs.prompts, `${msgId}.txt`);
  if (bindingBlocks(project, auth.entry.threadId)) return { ok: false, error: NOPE(msgId), code: 2 };
  if (!existsSync(pf)) return { ok: false, error: 'this message has not been dispatched to a session (nothing to read yet)', code: 3 };
  const ib = new Inbox(inboxRootFor(project)); const rec = ib.get(msgId); if (!rec) return { ok: false, error: NOPE(msgId), code: 2 };
  if (!['queued', 'leased', 'dispatched', 'started', 'finished', 'reply_queued', 'replied'].includes(rec.state)) return { ok: false, error: `message is in state "${rec.state}" — it is closed`, code: 3 };
  // Under the delivery lock, re-check the cycle is still open AND the nonce is still this cycle's (the worker may have retracted/closed it, or
  // started a new cycle, since authorizeCall looked): the read and a retraction can never both win.
  let okRead = false;
  cd.update(msgId, (r) => {
    if (!READABLE_STATES.includes(r.state) || r.nonceHash !== auth.rec.nonceHash || bindingBlocks(project, auth.entry.threadId)) return r;   // binding re-checked INSIDE the lock: a revoke that landed while we waited wins
    okRead = true; if (!r.readTurnId) { r.readTurnId = turnId; r.readAt = iso(); r.state = 'started'; r.turnId = r.turnId || turnId; stamp(r, 'authenticated_read'); } return r;
  });
  if (!okRead) return { ok: false, error: 'message delivery is closed', code: 3 };
  ib.update(msgId, (r) => { if (!r.sessionReadAt) { r.sessionReadAt = iso(); r.events.push({ t: iso(), stage: 'session_read', via: 'codex-mcp' }); } return r; });
  const ex = answerRead(join(cd.dirs.answers, `${msgId}.json`), project, cd.get(msgId) || null).kind;
  const text = readFileSync(pf, 'utf-8');
  if (bindingBlocks(project, auth.entry.threadId)) return { ok: false, error: NOPE(msgId), code: 2 };   // last check, after every lock and immediately before plaintext leaves
  return { ok: true, text: text + (ex === 'answer' ? '\n(note: this message has already been answered)' : ex === 'tombstone' ? '\n(note: the answer window for this message has ended)' : '') };
}
export function replyMessage(auth, text, via = 'reply') {
  const { cd, msgId, turnId, project } = auth; const ib = new Inbox(inboxRootFor(project)); const rec = ib.get(msgId); if (!rec) return { ok: false, error: NOPE(msgId), code: 2 };
  const cur = cd.get(msgId);
  if (!cur || cur.nonceHash !== auth.rec.nonceHash || !READABLE_STATES.includes(cur.state)) return { ok: false, error: 'message delivery is closed', code: 3 };
  if (!cur.readTurnId) return { ok: false, error: 'read the message first (a2a_read) — answers are accepted only from the turn that read it', code: 3 };
  if (cur.readTurnId !== turnId) return { ok: false, error: NOPE(msgId), code: 2 };
  if (['skipped', 'denied', 'review', 'quarantined', 'failed', 'ambiguous', 'needs_approval'].includes(rec.state)) return { ok: false, error: `message is closed (state "${rec.state}"); the answer window has ended — ask the operator (a2a-doctor shows why)`, code: 3 };
  const isReplyKind = rec.verdict?.kind === 'a2a.reply' || rec.verdict?.noReply;
  let t = '';
  if (via === 'ack') { if (!isReplyKind) return { ok: false, error: '`a2a_ack` is only for a peer REPLY; answer a message with `a2a_reply`', code: 2 }; }
  else {
    if (isReplyKind) return { ok: false, error: 'this is a peer REPLY (terminal): use a2a_ack, not a2a_reply — replying to a reply is suppressed', code: 2 };
    t = String(text ?? '').trim(); if (!t) return { ok: false, error: 'empty answer', code: 2 }; if (t.length > MAX_REPLY) t = t.slice(0, MAX_REPLY) + '\n[truncated]';
  }
  const af = join(cd.dirs.answers, `${msgId}.json`);
  // STAMPED ANSWER (docs/a2a-identity-model.md, same shape as `a2a-session.mjs reply`): the answer carries its writer (`owner` = the Codex thread id, which is the identity
  // binding's native_ref), the binding `epoch` it observed and the delivery CYCLE stamp (`cycle: {inc, gen}`), so every reader (`answerRead`) accepts it only for the cycle and owner
  // it was written for. Under an identity binding the caller must be the ACTIVE owner (same answer as an unknown id otherwise); the binding is re-read immediately before publishing.
  const bnd0 = bindingOf(project);
  if (bnd0 && (bnd0.state !== 'active' || (bnd0.native_ref && bnd0.native_ref !== auth.entry.threadId))) return { ok: false, error: NOPE(msgId), code: 2 };
  const bnd1 = bindingOf(project);
  if (bnd1 && (bnd1.state !== 'active' || (bnd1.native_ref && bnd1.native_ref !== auth.entry.threadId) || !bnd0 || bnd1.epoch !== bnd0.epoch)) return { ok: false, error: NOPE(msgId), code: 2 };
  // ONE snapshot: the answer is stamped with the cycle of the record `cur` that the nonce and the reading turn were validated against (never a separately fetched, possibly newer cycle),
  // and a cycle/nonce change between that validation and publication is refused: a stale turn can never publish into its successor's cycle.
  const dl = cur; const cyc = cycleStamp(dl);
  const now2 = cd.get(msgId); const cyc2 = cycleStamp(now2);
  if (!now2 || now2.nonceHash !== cur.nonceHash || cyc2?.inc !== cyc?.inc || cyc2?.gen !== cyc?.gen) return { ok: false, error: 'message delivery is closed', code: 3 };
  const BUSY = 'busy: the answer slot still holds a previous delivery cycle\'s state that the worker has not cleared yet; nothing was recorded; retry the same call in ~10 seconds, and tell the operator if it persists';
  // an occupant that is not live for THIS cycle (a previous cycle's answer) is cleared by the worker when the cycle restarts: nothing was recorded, retry
  if (answerRead(af, project, dl).kind === 'stale') return { ok: false, error: BUSY, code: 5 };
  const doc = { text: t, repliedAt: iso(), readAt: rec.sessionReadAt || null, via, owner: auth.entry.threadId, ...(bnd1 ? { epoch: bnd1.epoch } : {}), ...(cyc ? { cycle: { inc: cyc.inc, gen: cyc.gen, tok: null, owner: null } } : {}) };
  // FENCED PUBLISH: the cycle/nonce re-check, the create-once write and the post-check all run under the SAME answer lock the worker takes to clear the slot for a successor cycle.
  // A reply paused before this point either publishes while its cycle is still current (the worker's restart then clears it) or sees the successor and is refused: a stale answer
  // can never occupy the create-once slot. If it still ends up invalid (binding changed), only OUR OWN file is removed again.
  const UNCERTAIN = { ok: false, error: 'UNCERTAIN: your answer was written, but finishing the publication failed; do NOT resend for THIS pointer; if a NEW pointer for this message arrives, answer that one, otherwise tell the operator', code: 6 };
  const PUBLISHED = { ok: false, error: 'PUBLISHED: your answer is recorded and the worker will relay it; only the bookkeeping write failed. Do NOT resend; tell the operator only if no reply reaches the peer', code: 6 };
  const payload = JSON.stringify(doc); let out; let wrote = false;
  try {
    out = withAnswerLockAt(cd.root, af, () => {
      const now3 = cd.get(msgId); const cyc3 = cycleStamp(now3);
      if (!now3 || now3.nonceHash !== cur.nonceHash || !READABLE_STATES.includes(now3.state) || cyc3?.inc !== cyc?.inc || cyc3?.gen !== cyc?.gen) return { ok: false, error: 'message delivery is closed', code: 3 };
      if (!createOnceFile(af, payload)) {
        const k = answerRead(af, project, cd.get(msgId)).kind;
        return k === 'tombstone' ? { ok: false, error: 'the answer window for this message has ended (the worker closed it) — your answer was NOT sent; tell the operator', code: 3 } : k === 'stale' ? { ok: false, error: BUSY, code: 5 } : { ok: false, error: 'already answered — a second answer is refused (one reply per message)', code: 4 };
      }
      wrote = true;
      // post-check with the readers' OWN predicate: published but not affirmatively valid for the current cycle/owner = UNCERTAIN (never resend for this pointer)
      const post = answerRead(af, project, cd.get(msgId));
      if (post.kind === 'answer') return null;
      try { if (readFileSync(af, 'utf-8') === payload) unlinkSync(af); } catch {}
      return { ok: false, error: `UNCERTAIN: your answer was published, but it is not valid for the current delivery cycle/owner any more (${post.kind}); do NOT resend for THIS pointer; if a NEW pointer for this message arrives, answer that one, otherwise tell the operator`, code: 6 };
    });
  } catch (e) {
    // a failure AFTER our create-once write (e.g. a directory fsync / lock release error): the file was visible from the moment it was linked and the worker reads answers WITHOUT the lock,
    // so it may already have relayed it: never "nothing was recorded" and never a delete here (outside the lock a compare-then-unlink could remove a successor's answer): UNCERTAIN
    if (wrote) return UNCERTAIN;
    // a cause that retrying cannot clear (unsafe state directory, full disk, read-only/denied) must not tell the model to retry in 10 s
    if (['E_UNSAFE_DIR', 'ENOSPC', 'EROFS', 'EACCES', 'EPERM'].includes(e?.code)) return { ok: false, error: `the answer could not be recorded (${e.code}); nothing was recorded and retrying will not help: tell the operator (a2a-doctor shows why)`, code: 5 };
    return { ok: false, error: BUSY, code: 5 };
  }
  if (out) return out;
  // the answer is already visible: a failure of this bookkeeping write is the same UNCERTAIN outcome, never a generic error that invites a second answer
  try { cd.update(msgId, (r) => stamp(r, 'answered')); } catch { return PUBLISHED; }
  return { ok: true, id: msgId.slice(0, 20), recorded: via };
}
