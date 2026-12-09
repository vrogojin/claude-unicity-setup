// a2a-thread-store.mjs — durable filesystem persistence for A2A threads (design: docs/a2a-threads-design.md §7-§10).
//
// Layout under <a2aRoot>/threads/ :
//   index.lines                        append-only "<mid> <tid>\n" lines (rebuildable cache; losing it loses nothing)
//   peers.json                         pubkey -> {capable, since, lastSeen, strikes, ignoredUntil}
//   tmp/                               staging for atomic writes (swept when stale)
//   <tid>/thread.json                  meta (create-once)
//   <tid>/msgs/<mid>.json              {v, msg, raw, prov[, redacted]}   create-once
//   <tid>/out/<mid>.json               outbound manifest (per-recipient state)  create-once, then locked RMW
//   <tid>/replies/<inboundMid>.json    pinned signed reply                create-once
//   <tid>/placeholders.json            atomic replace
//
// Durability idioms (copied from a2a-inbox.mjs): tmp file with O_EXCL + fsync, link(2) for create-once (all-or-nothing, a
// duplicate can never overwrite), rename for atomic replace, fsync of the parent directory, 0700 dirs / 0600 files.
// Every tid / mid / pubkey used in a path is validated as 64 lowercase hex, so path traversal is impossible.
// All methods are synchronous; failures throw Error with a `code` (bad_key, corrupt, conflict, bad_arg, ...).
// Zero dependencies (node: builtins + ./a2a-inbox.mjs for the cross-process lock + ./a2a-safe-dir.mjs for the tmp-dir sweep gate).

import {
  mkdirSync, openSync, closeSync, writeSync, fsyncSync, linkSync, unlinkSync, renameSync,
  readFileSync, readdirSync, statSync, lstatSync, appendFileSync, readSync, existsSync, constants as FS,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Inbox } from './a2a-inbox.mjs';
import { safeDebrisDir, O_NOFOLLOW, reportUnsafeDir } from './a2a-safe-dir.mjs';

const HEX64 = /^[0-9a-f]{64}$/;
const RECIPIENT_STATES = ['pending', 'relay_accepted', 'receipted', 'failed', 'held'];
const RESERVED_RECIPIENT_FIELDS = new Set(['state', 'since', 'attempts', 'recipient']);

function err(code, message) { const e = new Error(message); e.code = code; return e; }
function key(v, what) {
  if (typeof v !== 'string' || !HEX64.test(v)) throw err('bad_key', `invalid ${what}: ${String(v).slice(0, 20)}`);
  return v;
}

function fsyncDir(dir) {
  let fd;
  try { fd = openSync(dir, FS.O_RDONLY); fsyncSync(fd); } catch (e) {
    if (!['EINVAL', 'EPERM', 'ENOTSUP', 'EISDIR'].includes(e.code)) throw e;
  } finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
}
function writeFileDurable(path, data, mode = 0o600) {
  const fd = openSync(path, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, mode);
  try { writeSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
}
function stable(v) {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}
// ts may be epoch seconds or milliseconds; normalise to ms for retention decisions.
function tsMs(ts) { const n = Number(ts); if (!Number.isFinite(n)) return 0; return n < 1e11 ? n * 1000 : n; }

// `noReceipt` is stamped when the manifest bytes are redacted, so a blanked manifest keeps its completion semantics
function manifestWantsNoReceipt(m) { if (typeof m.noReceipt === 'boolean') return m.noReceipt; try { return JSON.parse(m.json).receipts === false; } catch { return false; } }
const IDX_LINE = /^[0-9a-f]{64} [0-9a-f]{64}$/;
const USAGE_RECOMPUTE_MS = 3600000;
const PEND_RESCAN_MS = 60000;

/** Create-once filesystem store for threads (messages, index, peers, manifests, reply pins, staging) with atomic writes; only the index can be rebuilt from the message files, the other records are not reconstructible from them. */
export class ThreadStore {
  constructor(a2aRoot, { now = () => Date.now() } = {}) {
    this.a2aRoot = a2aRoot;
    this.now = now;
    this.threadsDir = join(a2aRoot, 'threads');
    this.tmpDir = join(this.threadsDir, 'tmp');
    mkdirSync(this.tmpDir, { recursive: true, mode: 0o700 });
    this.inbox = new Inbox(a2aRoot);           // lock provider only
    this._usageCache = new Map();              // path -> {mtimeMs, size, author}
    this._u = null;                            // running usage counters {at, totalBytes, perThread, perAuthor} (lazy, hourly recompute)
    this._pend = null;                         // cache {at, keys: Map} of manifests that still have outstanding recipients
    this._idx = { map: new Map(), off: 0, ino: null, loaded: false };   // in-memory view of the append-only index
    this._sweepTmp();
  }

  // Test seam: called immediately before every rename()/link() that publishes a file. Tests override it to throw.
  _beforeRename(_path) {}

  // ---------- low-level ----------
  // Deletes by listing, so (review round 22, H1) the tmp dir is opened through safeDebrisDir (threads/ and threads/tmp real directories - never a symlink - tmp owned
  // by us and not group/world-writable; refused = reported once, nothing deleted), every entry is lstat()ed through the verified open directory, and only
  // NON-directories are unlinked (unlink never follows a symlink; a sub-directory is left alone).
  _sweepTmp(maxAgeMs = 10 * 60 * 1000) {
    const h = safeDebrisDir(this.tmpDir, { root: this.a2aRoot }); if (!h.ok) return;
    try {
      for (const f of readdirSync(h.path)) {
        try { const p = h.join(f); const st = lstatSync(p); if (!st.isDirectory() && this.now() - st.mtimeMs > maxAgeMs && h.same()) unlinkSync(p); } catch {}
      }
    } catch {} finally { h.close(); }
  }
  _tmp(tag) { return join(this.tmpDir, `${tag}.${process.pid}.${randomBytes(6).toString('hex')}`); }
  // mkdir -p that also makes the NEW directory entries durable: every directory this call created is fsynced, and so is the parent
  // that gained the entry (otherwise a power loss can drop a fsynced file together with the directory that held it).
  _mkdir(dir) {
    if (existsSync(dir)) return;
    const created = [];
    for (let d = dir; !existsSync(d); d = dirname(d)) { created.push(d); if (dirname(d) === d) break; }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const d of created.reverse()) { fsyncDir(d); fsyncDir(dirname(d)); }
  }
  // fsync an existing regular file (the duplicate-success paths: an earlier writer's link may not be durable yet)
  _fsyncFile(path) {
    let fd;
    try { fd = openSync(path, FS.O_RDONLY); fsyncSync(fd); } catch (e) { if (e.code !== 'ENOENT' && !['EINVAL', 'EPERM', 'ENOTSUP', 'EISDIR'].includes(e.code)) throw e; }
    finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
  }

  // Create-once: returns true if this call created `final`, false if it already existed. All-or-nothing (link(2)).
  _createOnce(final, data) {
    this._mkdir(join(final, '..'));
    const tmp = this._tmp('co');
    writeFileDurable(tmp, data);
    try {
      this._beforeRename(final);
      linkSync(tmp, final);
    } catch (e) {
      try { unlinkSync(tmp); } catch {}
      if (e.code === 'EEXIST') {                  // a duplicate is only "success" once the existing record is durable too
        this._fsyncFile(final); fsyncDir(join(final, '..'));
        return false;
      }
      throw e;
    }
    try { unlinkSync(tmp); } catch {}
    fsyncDir(join(final, '..'));
    return true;
  }
  // Atomic replace (readers see the old or the new file, never a torn one).
  _replace(final, data) {
    this._mkdir(join(final, '..'));
    const tmp = this._tmp('rp');
    writeFileDurable(tmp, data);
    try {
      this._beforeRename(final);
      renameSync(tmp, final);
    } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
    fsyncDir(join(final, '..'));
  }
  // null if absent; throws code:'corrupt' if present but unparseable.
  _read(path) {
    let s;
    try { s = readFileSync(path, 'utf-8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
    try { return JSON.parse(s); } catch { const e = err('corrupt', `corrupt record: ${path}`); e.path = path; throw e; }
  }

  _tdir(tid) { return join(this.threadsDir, key(tid, 'tid')); }
  _msgPath(tid, mid) { return join(this._tdir(tid), 'msgs', `${key(mid, 'mid')}.json`); }
  _outPath(tid, mid) { return join(this._tdir(tid), 'out', `${key(mid, 'mid')}.json`); }
  _pinPath(tid, mid) { return join(this._tdir(tid), 'replies', `${key(mid, 'mid')}.json`); }
  _listJson(dir) {
    try { return readdirSync(dir).filter((f) => f.endsWith('.json') && HEX64.test(f.slice(0, -5))).map((f) => f.slice(0, -5)); }
    catch (e) { if (e.code === 'ENOENT') return []; throw e; }
  }

  // Cross-process lock (`thread-<tid>`). NOT re-entrant: do not nest on the same tid (the lock would time out).
  withThreadLock(tid, fn, { timeoutMs = 5000 } = {}) {
    return this.inbox.withLock(`thread-${key(tid, 'tid')}`, fn, { timeoutMs });
  }

  // ---------- threads ----------
  hasThread(tid) { try { return statSync(join(this._tdir(tid), 'thread.json')).isFile(); } catch (e) { if (e.code === 'ENOENT') return false; throw e; } }
  listThreads() {
    let names; try { names = readdirSync(this.threadsDir); } catch { return []; }
    return names.filter((n) => HEX64.test(n)).sort();
  }
  getThread(tid) { return this._read(join(this._tdir(tid), 'thread.json')); }
  // Create-once. Identical re-put -> {status:'dup'}; different content for an existing tid -> throws code:'conflict'.
  putThreadMeta(tid, meta) {
    const full = { ...meta, tid };
    const path = join(this._tdir(tid), 'thread.json');
    const data = JSON.stringify(full);
    if (this._createOnce(path, data)) { this._bump(tid, null, Buffer.byteLength(data)); return { status: 'new' }; }
    const cur = this._read(path);
    if (stable(cur) === stable(JSON.parse(JSON.stringify(full)))) return { status: 'dup' };
    throw err('conflict', `thread ${tid.slice(0, 8)} already exists with different meta`);
  }

  // ---------- messages ----------
  // prov: {route, carrier, receivedAt, recordId, direct}. Create-once by mid: exactly one writer wins.
  putMessage(msg, raw, prov = {}) {
    if (!msg || typeof msg !== 'object') throw err('bad_arg', 'msg required');
    const { tid, mid } = msg;
    const path = this._msgPath(tid, mid);
    if (typeof raw !== 'string') throw err('bad_arg', 'raw must be a string');
    const data = JSON.stringify({ v: 1, msg, raw, prov });
    const created = this._createOnce(path, data);
    if (created) this._bump(tid, msg.author, Buffer.byteLength(data));
    this._indexAdd(mid, tid);                  // also heals a missing entry after a crash between message and index writes
    return { status: created ? 'new' : 'dup' };
  }
  hasMessage(tid, mid) { try { return statSync(this._msgPath(tid, mid)).isFile(); } catch (e) { if (e.code === 'ENOENT') return false; throw e; } }
  getMessage(tid, mid) { return this._read(this._msgPath(tid, mid)); }

  // Cost: one readFile + JSON.parse per message of the thread (O(thread bytes)); no cache. Sorted by (msg.ts, mid).
  // `errors` is an optional out-array: unreadable/corrupt records are skipped and pushed as {mid, code, path}.
  listMessages(tid, errors = []) {
    const out = [];
    for (const mid of this._listJson(join(this._tdir(tid), 'msgs'))) {
      try {
        const rec = this._read(this._msgPath(tid, mid));
        if (rec && rec.msg) out.push(rec); else errors.push({ mid, code: 'corrupt', path: this._msgPath(tid, mid) });
      } catch (e) { errors.push({ mid, code: e.code || 'error', path: e.path }); }
    }
    out.sort((a, b) => {
      const x = a.msg.ts, y = b.msg.ts;
      const c = (typeof x === 'number' && typeof y === 'number') ? x - y : String(x).localeCompare(String(y));
      return c || (a.msg.mid < b.msg.mid ? -1 : a.msg.mid > b.msg.mid ? 1 : 0);
    });
    return out;
  }

  // ---------- mid -> tid index (append-only) ----------
  // One "<mid> <tid>\n" line per message, appended (O_APPEND, no rewrite, no fsync: it is a rebuildable cache). The in-memory
  // map is refreshed incrementally from the file tail. Truncation or a malformed line => rebuild from the msgs/ directories.
  _indexPath() { return join(this.threadsDir, 'index.lines'); }
  _indexSync() {
    const ix = this._idx;
    let st;
    try { st = statSync(this._indexPath()); } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      ix.map.clear(); ix.off = 0; ix.ino = null;
      if (!ix.loaded) { ix.loaded = true; if (this.listThreads().length) this.rebuildIndex(); }
      return ix;
    }
    ix.loaded = true;
    // truncated, or REPLACED (another process's rebuildIndex renamed a new file over it: new inode): reload from scratch
    if (st.size < ix.off || (ix.ino !== null && st.ino !== ix.ino)) { ix.map.clear(); ix.off = 0; }
    ix.ino = st.ino;
    if (st.size === ix.off) return ix;
    const len = st.size - ix.off; const buf = Buffer.alloc(len);
    const fd = openSync(this._indexPath(), FS.O_RDONLY);
    let got = 0;
    try { while (got < len) { const n = readSync(fd, buf, got, len - got, ix.off + got); if (n <= 0) break; got += n; } } finally { closeSync(fd); }
    const text = buf.slice(0, got).toString('utf-8');
    const lastNl = text.lastIndexOf('\n');
    if (lastNl < 0) return ix;                                          // only a partial line so far: wait for the rest
    let corrupt = false;
    for (const line of text.slice(0, lastNl).split('\n')) {
      if (line === '') continue;
      if (!IDX_LINE.test(line)) { corrupt = true; break; }
      ix.map.set(line.slice(0, 64), line.slice(65));
    }
    ix.off += Buffer.byteLength(text.slice(0, lastNl + 1));
    if (corrupt) { this.rebuildIndex(); }
    return ix;
  }
  _indexAdd(mid, tid) {
    const ix = this._indexSync();
    if (ix.map.get(mid) === tid) return;
    const line = `${mid} ${tid}\n`;
    // O_NOFOLLOW (round 23, item 10): a symlink planted at index.lines is refused (ELOOP, reported) instead of appended through
    try { appendFileSync(this._indexPath(), line, { mode: 0o600, flag: FS.O_WRONLY | FS.O_CREAT | FS.O_APPEND | O_NOFOLLOW }); }
    catch (e) { if (e && e.code === 'ELOOP') reportUnsafeDir(this._indexPath(), 'index_is_a_symlink'); throw e; }
    ix.map.set(mid, tid); this._bump(null, null, line.length);
  }
  _scanIndex() {
    const idx = new Map();
    for (const tid of this.listThreads()) for (const mid of this._listJson(join(this.threadsDir, tid, 'msgs'))) idx.set(mid, tid);
    return idx;
  }
  // Rescan msgs/ directories (filenames only, no parsing) and atomically replace the index. Returns entry count.
  rebuildIndex() {
    return this.inbox.withLock('thread-index', () => {
      const idx = this._scanIndex();
      const data = [...idx].map(([m, t]) => `${m} ${t}\n`).join('');
      this._replace(this._indexPath(), data);
      this._u = null;                                   // the index file was replaced: recount lazily
      let ino = null; try { ino = statSync(this._indexPath()).ino; } catch { /* ignore */ }
      this._idx.map = idx; this._idx.off = Buffer.byteLength(data); this._idx.ino = ino; this._idx.loaded = true;   // in place: callers may hold the object
      return idx.size;
    }, { timeoutMs: 30000 });
  }
  // Look a mid up across threads. Index miss falls back to an existence probe per thread (cheap) and repairs the index.
  findMessage(mid) {
    key(mid, 'mid');
    let tid = this._indexSync().map.get(mid);
    if (tid && !this.hasMessage(tid, mid)) tid = undefined;
    if (!tid) {
      for (const t of this.listThreads()) if (this.hasMessage(t, mid)) { tid = t; break; }
      if (!tid) return null;
      this._indexAdd(mid, tid);
    }
    const rec = this.getMessage(tid, mid);
    return rec ? { tid, mid, ...rec } : null;
  }

  // ---------- outbound manifests ----------
  // `ob` (optional) = {recipient: {kind, msgId}}: how the outbox record of each recipient is built, so heal() can recreate it exactly.
  putOutManifest(tid, mid, { recipients, json, createdAt, ob }) {
    if (!Array.isArray(recipients) || !recipients.length) throw err('bad_arg', 'recipients required');
    const created = createdAt ?? this.now();
    const state = {};
    for (const r of recipients) state[key(r, 'recipient')] = { state: 'pending', since: created, attempts: 0 };
    const man = { v: 1, tid, mid, recipients: [...recipients], json, createdAt: created, state };
    if (ob) man.ob = ob;
    const data = JSON.stringify(man);
    const made = this._createOnce(this._outPath(tid, mid), data);
    if (made) { this._bump(tid, null, Buffer.byteLength(data)); if (this._pend) this._pend.keys.set(`${tid}|${mid}`, [tid, mid]); }
    return { status: made ? 'new' : 'dup' };
  }
  getOutManifest(tid, mid) { return this._read(this._outPath(tid, mid)); }
  listOutManifests(tid) {
    const tids = tid === undefined ? this.listThreads() : [key(tid, 'tid')];
    const out = [];
    for (const t of tids) for (const mid of this._listJson(join(this.threadsDir, t, 'out'))) {
      try { const m = this._read(this._outPath(t, mid)); if (m) out.push(m); } catch (e) { if (e.code !== 'corrupt') throw e; }
    }
    return out;
  }
  // Atomic RMW under a per-manifest lock. `receipted` is sticky. attempts counts send outcomes (relay_accepted / failed).
  // extra.final===true on a `failed` recipient marks it permanently failed (no longer outstanding).
  // `locked:true`: the caller already holds `mf-<mid>` (not re-entrant).
  markRecipient(tid, mid, recipient, state, extra = {}, { locked = false } = {}) {
    if (!RECIPIENT_STATES.includes(state)) throw err('bad_arg', `bad recipient state: ${state}`);
    key(recipient, 'recipient');
    const path = this._outPath(tid, mid);
    return (locked ? (fn) => fn() : (fn) => this.inbox.withLock(`mf-${mid}`, fn))(() => {
      const man = this._read(path);
      if (!man) throw err('enoent', `no manifest for ${mid.slice(0, 8)}`);
      const cur = man.state[recipient];
      if (!cur) throw err('bad_arg', 'recipient not in manifest');
      if (cur.state === 'receipted') return cur;
      if (man.aborted) throw err('aborted', `manifest ${mid.slice(0, 8)} was aborted`);
      const extras = Object.fromEntries(Object.entries(extra).filter(([k]) => !RESERVED_RECIPIENT_FIELDS.has(k)));
      const next = { ...cur, ...extras, state, since: cur.state === state ? cur.since : this.now(),
        attempts: cur.attempts + ((state === 'relay_accepted' || state === 'failed') ? 1 : 0) };
      man.state[recipient] = next;
      this._replace(path, JSON.stringify(man));
      if (this._pend) { if (this._hasOutstanding(man)) this._pend.keys.set(`${tid}|${mid}`, [tid, mid]); else this._pend.keys.delete(`${tid}|${mid}`); }
      return next;
    });
  }
  // ONE completion predicate shared by pendingRecipients() and redactOld(): a recipient is DONE when receipted, permanently
  // failed, or (for a receipts:false message: replies, merges, --no-receipts) once the relay accepted it - no receipt will ever come.
  // `held` (send-time authorization refusal) is DONE for retention/heal/pending: nothing automatic will ever happen for it; an explicit
  // CLI resend re-arms it (markRecipient(..., 'pending')) once the recipient is authorized again.
  _recipientDone(rec, noReceipt) {
    if (rec.state === 'receipted' || rec.state === 'held') return true;
    if (rec.state === 'failed' && rec.final === true) return true;
    return rec.state === 'relay_accepted' && noReceipt === true;
  }
  _hasOutstanding(man) {
    if (man && man.aborted) return false;                       // an aborted creation is never sent, never retained, never healed
    const nr = manifestWantsNoReceipt(man);
    return Object.values(man.state || {}).some((r) => !this._recipientDone(r, nr));
  }
  // Mark a manifest whose creation FAILED in-process (the caller was told so) as aborted: heal() will never complete it, nothing is
  // outstanding for it. Refused (returns false) once any recipient reached a relay: then the message is real. Idempotent.
  // `locked:true`: the caller already holds the `mf-<mid>` lock (the lock is not re-entrant).
  abortManifest(tid, mid, reason = 'create_failed', { locked = false } = {}) {
    const path = this._outPath(tid, mid);
    const run = (fn) => (locked ? fn() : this.inbox.withLock(`mf-${mid}`, fn));
    return run(() => {
      const man = this._read(path);
      if (!man) return false;
      if (man.aborted) return true;
      if (Object.values(man.state || {}).some((r) => r.state === 'relay_accepted' || r.state === 'receipted')) return false;
      this._replace(path, JSON.stringify({ ...man, aborted: this.now(), abortReason: String(reason).slice(0, 80) }));
      if (this._pend) this._pend.keys.delete(`${tid}|${mid}`);
      return true;
    });
  }
  // Remove a stored message that was never sent (aborted creation) so it can't poison the DAG frontier. No-op when absent.
  discardMessage(tid, mid) {
    try { unlinkSync(this._msgPath(tid, mid)); this._u = null; return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
  }
  // Recipients in state `held` across all manifests: [{tid, mid, recipient}]. Cost O(manifests): for stats/doctor, not hot paths.
  heldRecipients() {
    const out = [];
    for (const m of this.listOutManifests()) { if (m.aborted) continue; for (const [r, st] of Object.entries(m.state || {})) if (st && st.state === 'held') out.push({ tid: m.tid, mid: m.mid, recipient: r }); }
    return out;
  }
  // [tid, mid] of manifests that may still have outstanding recipients (cached set, rescanned at most every PEND_RESCAN_MS).
  outstandingManifests() {
    this._pendRefresh();
    return [...this._pend.keys.values()];
  }
  _pendRefresh() {
    const t = this.now();
    if (!this._pend || t - this._pend.at >= PEND_RESCAN_MS) {
      const keys = new Map();
      for (const m of this.listOutManifests()) if (this._hasOutstanding(m)) keys.set(`${m.tid}|${m.mid}`, [m.tid, m.mid]);
      this._pend = { at: t, keys };
    }
  }
  // Outstanding = pending | relay_accepted (awaiting receipt) | failed (not final).
  // Cost: O(manifests that still have outstanding recipients). The set is cached and rescanned from disk at most every 60 s
  // (or touched by putOutManifest/markRecipient in this process); each cached manifest is re-read so states are always fresh.
  pendingRecipients() {
    this._pendRefresh();
    const out = [];
    for (const [k, [tid, mid]] of [...this._pend.keys]) {
      let m = null;
      try { m = this._read(this._outPath(tid, mid)); } catch (e) { if (e.code !== 'corrupt') throw e; }
      if (!m || m.aborted) { this._pend.keys.delete(k); continue; }
      const nr = manifestWantsNoReceipt(m);
      let any = false;
      for (const [recipient, rec] of Object.entries(m.state || {})) {
        if (this._recipientDone(rec, nr)) continue;
        any = true;
        out.push({ tid: m.tid, mid: m.mid, recipient, state: rec.state, since: rec.since, attempts: rec.attempts });
      }
      if (!any) this._pend.keys.delete(k);
    }
    return out;
  }

  // ---------- reply pinning ----------
  // CREATE-ONCE: the second call returns the first pin unchanged, even if it passes different bytes.
  pinReply(tid, inboundMid, { mid, json }) {
    key(mid, 'mid');
    const path = this._pinPath(tid, inboundMid);
    const pin = { v: 1, inboundMid, mid, json, pinnedAt: this.now() };
    const data = JSON.stringify(pin);
    if (this._createOnce(path, data)) { this._bump(tid, null, Buffer.byteLength(data)); return { pinned: 'new', pin }; }
    return { pinned: 'existing', pin: this._read(path) };
  }
  getReplyPin(tid, inboundMid) { return this._read(this._pinPath(tid, inboundMid)); }
  listReplyPins(tid) { return this._listJson(join(this._tdir(tid), 'replies')); }

  // ---------- placeholders ----------
  loadPlaceholders(tid) { return this._read(join(this._tdir(tid), 'placeholders.json')) || {}; }
  // Read-modify-write of a thread's placeholders under ONE per-thread lock (`ph-<tid>`): overlapping runtimes (daemon, worker, CLI) can no
  // longer lose a citation, reset a deadline or resurrect a resolved gap. fn(ph) mutates in place and returns true when it changed
  // something. Returns the (fresh) placeholder object. Lock timeout throws: the caller retries (fail closed, never an unlocked write).
  updatePlaceholders(tid, fn, { timeoutMs = 5000 } = {}) {
    return this.inbox.withLock(`ph-${key(tid, 'tid')}`, () => {
      const ph = this.loadPlaceholders(tid);
      if (fn(ph)) this.savePlaceholders(tid, ph);
      return ph;
    }, { timeoutMs });
  }
  savePlaceholders(tid, obj) {
    for (const k of Object.keys(obj)) key(k, 'placeholder mid');
    this._replace(join(this._tdir(tid), 'placeholders.json'), JSON.stringify(obj));
  }

  // ---------- peers ----------
  _peersPath() { return join(this.threadsDir, 'peers.json'); }
  _peersLoad() { return this._read(this._peersPath()) || {}; }
  getPeer(pubkey) { return this._peersLoad()[key(pubkey, 'pubkey')] || null; }
  setPeer(pubkey, patch) {
    key(pubkey, 'pubkey');
    return this.inbox.withLock('thread-peers', () => {
      const all = this._peersLoad();
      const cur = all[pubkey] || { capable: false, since: this.now(), lastSeen: null, strikes: 0, ignoredUntil: 0 };
      const next = { ...cur, ...patch };
      if (patch.capable === true && !cur.capable && patch.since === undefined) next.since = this.now();
      all[pubkey] = next;
      this._replace(this._peersPath(), JSON.stringify(all));
      return next;
    });
  }

  // ---------- budgets ----------
  // Cost: a readdir+stat walk of every file under threads/ (O(files)); message files are additionally parsed once to
  // learn their author, then cached by (path, mtime, size), so repeated calls only re-stat. perAuthor counts the bytes
  // of that author's message records. totalBytes includes meta, manifests, pins, placeholders, index and peers.
  // O(1): running counters bumped by every create-once write of this process; recomputed from disk lazily on first use and at most
  // hourly (picks up other processes' writes and replaced files); redactOld() invalidates them.
  usage() {
    const t = this.now();
    if (!this._u || t - this._u.at >= USAGE_RECOMPUTE_MS) this._u = { at: t, ...this._walkUsage() };
    return { totalBytes: this._u.totalBytes, perThread: { ...this._u.perThread }, perAuthor: { ...this._u.perAuthor } };
  }
  _bump(tid, author, bytes) {
    const u = this._u; if (!u) return;
    u.totalBytes += bytes;
    if (tid) u.perThread[tid] = (u.perThread[tid] || 0) + bytes;
    if (author) u.perAuthor[author] = (u.perAuthor[author] || 0) + bytes;
  }
  _walkUsage() {
    let totalBytes = 0; const perThread = {}; const perAuthor = {}; const seen = new Set();
    const walk = (dir, tid, inMsgs) => {
      let ents; try { ents = readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const p = join(dir, e.name);
        if (e.isDirectory()) { if (dir === this.threadsDir && !HEX64.test(e.name)) continue; walk(p, tid || (HEX64.test(e.name) ? e.name : null), e.name === 'msgs'); continue; }
        let st; try { st = statSync(p); } catch { continue; }
        totalBytes += st.size;
        if (tid) perThread[tid] = (perThread[tid] || 0) + st.size;
        if (inMsgs) {
          seen.add(p);
          let c = this._usageCache.get(p);
          if (!c || c.mtimeMs !== st.mtimeMs || c.size !== st.size) {
            let author = null; try { author = JSON.parse(readFileSync(p, 'utf-8'))?.msg?.author ?? null; } catch {}
            c = { mtimeMs: st.mtimeMs, size: st.size, author }; this._usageCache.set(p, c);
          }
          if (c.author) perAuthor[c.author] = (perAuthor[c.author] || 0) + st.size;
        }
      }
    };
    walk(this.threadsDir, null, false);
    for (const p of [...this._usageCache.keys()]) if (!seen.has(p)) this._usageCache.delete(p);
    return { totalBytes, perThread, perAuthor };
  }
  // addBytes: size of the record about to be stored (optional).
  budgetOk({ totalMax = 64 * 1048576, authorMax = 8 * 1048576, addBytes = 0 } = {}, author) {
    const u = this.usage();
    if (u.totalBytes + addBytes > totalMax) return { ok: false, reason: 'total' };
    if (author && (u.perAuthor[author] || 0) + addBytes > authorMax) return { ok: false, reason: 'author' };
    return { ok: true };
  }

  // ---------- retention ----------
  // Redacts messages older than ttlDays: raw and msg.text -> '', `redacted:<iso>` set, sig dropped (a redacted
  // record can no longer be forwarded); mid/tid/author/parents/re/ts/kind/... stay so dedup and the DAG skeleton survive.
  // AGE = when WE stored it (prov.receivedAt; for our own messages their creation), NEVER the sender-claimed msg.ts: a peer
  // that sends ts:0 must not get its message blanked on the next sweep.
  // Skips a message with any outstanding recipient in its manifest (same predicate as pendingRecipients) and any mid in
  // opts.keep (Set). Also blanks the manifest bytes and a reply pin's bytes once nothing is outstanding. Takes per-record
  // locks, not the thread lock. Returns the number of messages redacted. Caches are invalidated afterwards.
  redactOld(ttlDays, { keep = new Set() } = {}) {
    if (!(ttlDays > 0)) return 0;
    const cutoff = this.now() - ttlDays * 86400000;
    const iso = new Date(this.now()).toISOString();
    let n = 0;
    const storedAt = (peek, man, path) => {
      const r = peek.prov && peek.prov.receivedAt;
      if (Number.isFinite(r)) return r;
      if (man && Number.isFinite(man.createdAt)) return man.createdAt;
      try { return statSync(path).mtimeMs; } catch { return this.now(); }
    };
    try {
      for (const tid of this.listThreads()) {
        for (const mid of this._listJson(join(this.threadsDir, tid, 'msgs'))) {
          if (keep.has(mid)) continue;
          try {
            const peek = this._read(this._msgPath(tid, mid));
            if (!peek || peek.redacted) continue;
            const man = this._read(this._outPath(tid, mid));
            if (storedAt(peek, man, this._msgPath(tid, mid)) >= cutoff) continue;
            if (man && this._hasOutstanding(man)) continue;
            let did = false;
            this.inbox.withLock(`mf-${mid}`, () => {
              // re-check under the lock: a manifest may have been created/changed meanwhile
              const m2 = this._read(this._outPath(tid, mid));
              if (m2 && this._hasOutstanding(m2)) return;
              const rec = this._read(this._msgPath(tid, mid));
              if (!rec || rec.redacted) return;
              const { sig: _s, ...msg } = rec.msg;
              this._replace(this._msgPath(tid, mid), JSON.stringify({ ...rec, raw: '', msg: { ...msg, text: '' }, redacted: iso }));
              if (m2 && m2.json !== '') this._replace(this._outPath(tid, mid), JSON.stringify({ ...m2, noReceipt: manifestWantsNoReceipt(m2), json: '', redacted: iso }));
              n++; did = true;
            });
            if (!did) continue;
            const pins = this._listJson(join(this.threadsDir, tid, 'replies'));
            for (const inb of pins) {
              const pin = this._read(this._pinPath(tid, inb));
              if (pin && pin.mid === mid && pin.json !== '') this._replace(this._pinPath(tid, inb), JSON.stringify({ ...pin, json: '', redacted: iso }));
            }
          } catch (e) { if (e.code !== 'corrupt') throw e; }
        }
      }
    } finally { if (n > 0) { this._u = null; this._pend = null; } }
    return n;
  }
}
