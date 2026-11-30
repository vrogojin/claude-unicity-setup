// a2a-thread-store.mjs — durable filesystem persistence for A2A threads (design: docs/a2a-threads-design.md §7-§10).
//
// Layout under <a2aRoot>/threads/ :
//   index.json                         mid -> tid (rebuildable cache; losing it loses nothing)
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
// Zero dependencies (node: builtins + ./a2a-inbox.mjs for the cross-process lock).

import {
  mkdirSync, openSync, closeSync, writeSync, fsyncSync, linkSync, unlinkSync, renameSync,
  readFileSync, readdirSync, statSync, constants as FS,
} from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Inbox } from './a2a-inbox.mjs';

const HEX64 = /^[0-9a-f]{64}$/;
const RECIPIENT_STATES = ['pending', 'relay_accepted', 'receipted', 'failed'];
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

function manifestWantsNoReceipt(m) { try { return JSON.parse(m.json).receipts === false; } catch { return false; } }

export class ThreadStore {
  constructor(a2aRoot, { now = () => Date.now() } = {}) {
    this.a2aRoot = a2aRoot;
    this.now = now;
    this.threadsDir = join(a2aRoot, 'threads');
    this.tmpDir = join(this.threadsDir, 'tmp');
    mkdirSync(this.tmpDir, { recursive: true, mode: 0o700 });
    this.inbox = new Inbox(a2aRoot);           // lock provider only
    this._usageCache = new Map();              // path -> {mtimeMs, size, author}
    this._sweepTmp();
  }

  // Test seam: called immediately before every rename()/link() that publishes a file. Tests override it to throw.
  _beforeRename(_path) {}

  // ---------- low-level ----------
  _sweepTmp(maxAgeMs = 10 * 60 * 1000) {
    try {
      for (const f of readdirSync(this.tmpDir)) {
        try { const p = join(this.tmpDir, f); if (this.now() - statSync(p).mtimeMs > maxAgeMs) unlinkSync(p); } catch {}
      }
    } catch {}
  }
  _tmp(tag) { return join(this.tmpDir, `${tag}.${process.pid}.${randomBytes(6).toString('hex')}`); }
  _mkdir(dir) { mkdirSync(dir, { recursive: true, mode: 0o700 }); }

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
      if (e.code === 'EEXIST') return false;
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
    if (this._createOnce(path, JSON.stringify(full))) return { status: 'new' };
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
    const created = this._createOnce(path, JSON.stringify({ v: 1, msg, raw, prov }));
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

  // ---------- mid -> tid index ----------
  _indexPath() { return join(this.threadsDir, 'index.json'); }
  _indexLoad() {
    try { const j = this._read(this._indexPath()); return j && typeof j === 'object' ? j : null; } catch (e) { if (e.code === 'corrupt') return null; throw e; }
  }
  _indexAdd(mid, tid) {
    this.inbox.withLock('thread-index', () => {
      let idx = this._indexLoad();
      if (idx === null) idx = this._scanIndex();
      if (idx[mid] === tid) return;
      idx[mid] = tid;
      this._replace(this._indexPath(), JSON.stringify(idx));
    }, { timeoutMs: 10000 });
  }
  _scanIndex() {
    const idx = {};
    for (const tid of this.listThreads()) for (const mid of this._listJson(join(this.threadsDir, tid, 'msgs'))) idx[mid] = tid;
    return idx;
  }
  // Rescan msgs/ directories (filenames only, no parsing) and atomically replace the index. Returns entry count.
  rebuildIndex() {
    return this.inbox.withLock('thread-index', () => {
      const idx = this._scanIndex();
      this._replace(this._indexPath(), JSON.stringify(idx));
      return Object.keys(idx).length;
    }, { timeoutMs: 30000 });
  }
  // Look a mid up across threads. Index miss falls back to an existence probe per thread (cheap) and repairs the index.
  findMessage(mid) {
    key(mid, 'mid');
    const idx = this._indexLoad();
    let tid = idx ? idx[mid] : undefined;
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
  putOutManifest(tid, mid, { recipients, json, createdAt }) {
    if (!Array.isArray(recipients) || !recipients.length) throw err('bad_arg', 'recipients required');
    const created = createdAt ?? this.now();
    const state = {};
    for (const r of recipients) state[key(r, 'recipient')] = { state: 'pending', since: created, attempts: 0 };
    const man = { v: 1, tid, mid, recipients: [...recipients], json, createdAt: created, state };
    return { status: this._createOnce(this._outPath(tid, mid), JSON.stringify(man)) ? 'new' : 'dup' };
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
  markRecipient(tid, mid, recipient, state, extra = {}) {
    if (!RECIPIENT_STATES.includes(state)) throw err('bad_arg', `bad recipient state: ${state}`);
    key(recipient, 'recipient');
    const path = this._outPath(tid, mid);
    return this.inbox.withLock(`mf-${mid}`, () => {
      const man = this._read(path);
      if (!man) throw err('enoent', `no manifest for ${mid.slice(0, 8)}`);
      const cur = man.state[recipient];
      if (!cur) throw err('bad_arg', 'recipient not in manifest');
      if (cur.state === 'receipted') return cur;
      const extras = Object.fromEntries(Object.entries(extra).filter(([k]) => !RESERVED_RECIPIENT_FIELDS.has(k)));
      const next = { ...cur, ...extras, state, since: cur.state === state ? cur.since : this.now(),
        attempts: cur.attempts + ((state === 'relay_accepted' || state === 'failed') ? 1 : 0) };
      man.state[recipient] = next;
      this._replace(path, JSON.stringify(man));
      return next;
    });
  }
  _outstanding(rec) { return rec.state !== 'receipted' && !(rec.state === 'failed' && rec.final === true); }
  // Outstanding = pending | relay_accepted (awaiting receipt) | failed (not final).
  pendingRecipients() {
    const out = [];
    for (const m of this.listOutManifests()) for (const [recipient, rec] of Object.entries(m.state || {})) {
      // A message sent with receipts:false (replies, merges, --no-receipts) is DONE once the relay accepted it: no receipt will ever come.
      if (rec.state === 'relay_accepted' && manifestWantsNoReceipt(m)) continue;
      if (this._outstanding(rec)) out.push({ tid: m.tid, mid: m.mid, recipient, state: rec.state, since: rec.since, attempts: rec.attempts });
    }
    return out;
  }

  // ---------- reply pinning ----------
  // CREATE-ONCE: the second call returns the first pin unchanged, even if it passes different bytes.
  pinReply(tid, inboundMid, { mid, json }) {
    key(mid, 'mid');
    const path = this._pinPath(tid, inboundMid);
    const pin = { v: 1, inboundMid, mid, json, pinnedAt: this.now() };
    if (this._createOnce(path, JSON.stringify(pin))) return { pinned: 'new', pin };
    return { pinned: 'existing', pin: this._read(path) };
  }
  getReplyPin(tid, inboundMid) { return this._read(this._pinPath(tid, inboundMid)); }

  // ---------- placeholders ----------
  loadPlaceholders(tid) { return this._read(join(this._tdir(tid), 'placeholders.json')) || {}; }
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
  usage() {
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
  // Redacts messages older than ttlDays (by msg.ts): raw and msg.text -> '', `redacted:<iso>` set, sig dropped (a redacted
  // record can no longer be forwarded); mid/tid/author/parents/re/ts/kind/... stay so dedup and the DAG skeleton survive.
  // Skips a message with any outstanding recipient in its manifest and any mid in opts.keep (Set). Also blanks the
  // manifest bytes and a reply pin's bytes once nothing is outstanding. Takes per-record locks, not the thread lock.
  // Returns the number of messages redacted.
  redactOld(ttlDays, { keep = new Set() } = {}) {
    if (!(ttlDays > 0)) return 0;
    const cutoff = this.now() - ttlDays * 86400000;
    const iso = new Date(this.now()).toISOString();
    let n = 0;
    for (const tid of this.listThreads()) {
      for (const mid of this._listJson(join(this.threadsDir, tid, 'msgs'))) {
        if (keep.has(mid)) continue;
        try {
          const peek = this._read(this._msgPath(tid, mid));
          if (!peek || peek.redacted || tsMs(peek.msg?.ts) >= cutoff) continue;
          const man = this._read(this._outPath(tid, mid));
          if (man && Object.values(man.state || {}).some((r) => this._outstanding(r))) continue;
          let did = false;
          this.inbox.withLock(`mf-${mid}`, () => {
            // re-check under the lock: a manifest may have been created/changed meanwhile
            const m2 = this._read(this._outPath(tid, mid));
            if (m2 && Object.values(m2.state || {}).some((r) => this._outstanding(r))) return;
            const rec = this._read(this._msgPath(tid, mid));
            if (!rec || rec.redacted) return;
            const { sig: _s, ...msg } = rec.msg;
            this._replace(this._msgPath(tid, mid), JSON.stringify({ ...rec, raw: '', msg: { ...msg, text: '' }, redacted: iso }));
            if (m2 && m2.json !== '') this._replace(this._outPath(tid, mid), JSON.stringify({ ...m2, json: '', redacted: iso }));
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
    return n;
  }
}
