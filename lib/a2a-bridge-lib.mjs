// a2a-bridge-lib.mjs — shared state for the per-host A2A bridge: paths, session registry, session
// liveness, and the durable delivery queue. Used by the bridge (supervisor + courier), the `session`
// worker adapter and the receiving-session CLI.
//
// Layout (default ~/.local/state/unicity-a2a-bridge, mode 0700; override with A2A_BRIDGE_DIR):
//   registry.json        pubkey(hex) → {project, pid, sessionId, receiverClass, registeredAt}
//   deliveries/<key>.json  one record per pointer to deliver (pending → sending → delivered | failed)
//   bridge-status.json   heartbeat (adapter.ready() requires it fresh)
//   bridge.json          optional operator config {courier:{model, permissionMode}, ...}
//   bridge.log           operational log (ids and states only — never message bodies)
//
// Trust model: everything here is same-host, same-user and 0600/0700. The registry holds NO key
// material — it points at each project's own identity.json, which only the daemon/worker spawned
// for that project ever read. Peer message bodies never enter this directory.

import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync, statSync, lstatSync, fstatSync, readSync, openSync, writeSync, fsyncSync, closeSync, constants as FS, linkSync, unlinkSync, opendirSync, rmdirSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { Inbox, inboxRootFor, fsyncDir, writeFileDurable } from './a2a-inbox.mjs';
import { bindingOf as bindingDoc } from './a2a-binding.mjs';

export const HEX64 = /^[0-9a-f]{64}$/;
export const iso = () => new Date().toISOString();

export function bridgeRoot() {
  return resolve(process.env.A2A_BRIDGE_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'unicity-a2a-bridge'));
}
export function sessionsDir() {
  return process.env.A2A_SESSIONS_DIR || join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'sessions');
}

// Create-once publication of a COMPLETE file: write + fsync a private temporary, then link() it into place (EEXIST if the name is taken).
// O_EXCL on the final name would expose an empty/partial file to readers (and poison the name if the writer crashed before writing).
// Returns true if this call created it, false if it already existed. Same directory as the target so link() never crosses a filesystem.
// test seam: the directory-fsync primitive (lets a test inject an EIO AFTER a link/rename has happened)
let dirSync = fsyncDir;
export function _setDirSyncForTest(f) { const old = dirSync; dirSync = f || fsyncDir; return old; }
// Two halves of a create-once publication, so a caller that must decide under a lock can do the SLOW half (temp write + fsync) BEFORE taking it:
// stageFile = write + fsync a private temporary next to `path`; linkStaged = the single create-once link (+ directory fsync). The caller unlinks the temporary.
export function stageFile(path, content, mode = 0o600) {
  const tmp = join(dirname(path), `.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
  const fd = openSync(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, mode);
  try { writeSync(fd, content); fsyncSync(fd); } catch (e) { try { closeSync(fd); } catch {} try { unlinkSync(tmp); } catch {} throw e; }
  closeSync(fd); return tmp;
}
export function linkStaged(tmp, path) {
  try {
    linkSync(tmp, path);
    // The file EXISTS now. A failing directory fsync afterwards is a durability WARNING, not a failure: throwing here would make the retry
    // see EEXIST and report "already answered" for a file this very call created.
    try { dirSync(dirname(path)); } catch (e) { return { created: true, durable: false, warning: `directory fsync failed after publication (${e.code || e.message})` }; }
    return { created: true, durable: true };
  }
  catch (e) {
    if (e.code !== 'EEXIST') throw e;
    // I3: the name was taken - by an EARLIER attempt of this very operation whose directory fsync failed, or by another writer. The existing entry is NOT known to be durable: it is
    // made durable HERE (file, then directory) before this call may claim it, else `durable:false` (callers that remove an input after this must then sync strictly or keep it).
    const fileOk = fsyncFileSafe(path); let dirOk = true; try { dirSync(dirname(path)); } catch { dirOk = false; }
    return fileOk && dirOk ? { created: false, durable: true } : { created: false, durable: false, warning: 'the existing entry could not be made durable (fsync failed)' };
  }
}
// fsync an EXISTING regular file by path (no symlink following, no FIFO hang). false = not a regular file / any failure.
function fsyncFileSafe(p) {
  let fd; try { fd = openSync(p, FS.O_RDONLY | (FS.O_NOFOLLOW || 0) | (FS.O_NONBLOCK || 0)); if (!fstatSync(fd).isFile()) return false; fsyncSync(fd); return true; } catch { return false; }
  finally { if (fd !== undefined) { try { closeSync(fd); } catch {} } }
}
export function createOnceFileEx(path, content, mode = 0o600) {
  const tmp = stageFile(path, content, mode);
  try { return linkStaged(tmp, path); } finally { try { unlinkSync(tmp); } catch {} }
}
export function createOnceFile(path, content, mode = 0o600) { return createOnceFileEx(path, content, mode).created; }

export class BridgeStore {
  constructor(root = bridgeRoot()) {
    this.root = root;
    // READ-ONLY TOLERANT (a sandboxed session's `a2a-session.mjs` can read the bridge dir but not write under it): creating a directory that already exists must not need write
    // access, and the lock/lease Inbox is built LAZILY (only a mutation needs it), so every read path (registry, deliveries, answerStatus) works without any bridge-dir write.
    const mk = (d) => { try { mkdirSync(d, { recursive: true, mode: 0o700 }); } catch (e) { if (!(existsSync(d) && ['EACCES', 'EPERM', 'EROFS'].includes(e.code))) throw e; } };
    mk(root);
    this.deliveries = join(root, 'deliveries'); mk(this.deliveries);
    this.regFile = join(root, 'registry.json');
  }
  get ib() { if (!this._ib) this._ib = new Inbox(join(this.root, 'state')); return this._ib; }   // reuse its battle-tested lock + lease primitives only

  // ---- registry ----
  registry() { try { const j = JSON.parse(readFileSync(this.regFile, 'utf-8')); return j && typeof j.sessions === 'object' ? j : { version: 1, sessions: {} }; } catch { return { version: 1, sessions: {} }; } }
  mutateRegistry(fn) {
    return this.ib.withLock('registry', () => {
      const reg = this.registry(); const out = fn(reg);
      const tmp = `${this.regFile}.tmp.${process.pid}.${randomBytes(3).toString('hex')}`;
      writeFileDurable(tmp, JSON.stringify(reg, null, 1)); renameSync(tmp, this.regFile); this._dirSync(dirname(this.regFile));
      return out;
    });
  }
  entryFor(pubkey) { return this.registry().sessions[pubkey] || null; }
  findByMsg(prefix) {   // locate which registered project holds a message (receiver CLI)
    if (!/^[0-9a-f]{12,64}$/.test(prefix)) return [];
    const hits = [];
    for (const [pk, e] of Object.entries(this.registry().sessions)) {
      const dir = join(e.project, '.claude', 'agent', 'a2a', 'inbox');
      try { for (const f of readdirSync(dir)) if (f.startsWith(prefix) && f.endsWith('.json')) hits.push({ pubkey: pk, entry: e, msgId: f.slice(0, -5) }); } catch {}
    }
    return hits;
  }

  // ---- status / config ----
  status() { try { const j = JSON.parse(readFileSync(join(this.root, 'bridge-status.json'), 'utf-8')); return { ...j, ageS: Math.floor(Date.now() / 1000) - (j.ts || 0), alive: pidAlive(j.pid) && Math.floor(Date.now() / 1000) - (j.ts || 0) < 20 }; } catch { return null; } }
  config() {
    let c = {}; try { c = JSON.parse(readFileSync(join(this.root, 'bridge.json'), 'utf-8')); } catch {}
    const cc = c.courier || {};
    return {
      courier: { model: cc.model || 'haiku', bin: cc.bin || process.env.A2A_CLAUDE_BIN || 'claude', timeoutSec: Number(cc.timeoutSec) > 0 ? Number(cc.timeoutSec) : 60,
        // The courier only has the SendMessage tool and sees only routing metadata (never a message body). Its permission mode must match
        // the RECEIVER's class or the harness holds the pointer for approval: bypass↔bypass, prompting↔prompting.
        permissionModeByClass: { bypass: cc.bypassMode || 'bypassPermissions', prompting: cc.promptingMode || 'default' } },
      readGraceSec: Number(c.readGraceSec) > 0 ? Number(c.readGraceSec) : 8,
      deliveryTtlDays: Number(c.deliveryTtlDays) > 0 ? Number(c.deliveryTtlDays) : 7,
      concurrency: Number(c.concurrency) > 0 ? Number(c.concurrency) : 3,
      maxDeliveryAttempts: Number(c.maxDeliveryAttempts) > 0 ? Number(c.maxDeliveryAttempts) : 6,
      backoffSec: Array.isArray(c.backoffSec) && c.backoffSec.length ? c.backoffSec.map(Number) : [2, 5, 15, 60, 120],
    };
  }

  // ---- durable delivery queue ----
  keyFor(msgId, pubkey) { return `${msgId}.${pubkey.slice(0, 16)}`; }
  dpath(key) { if (!/^[0-9a-f]{64}\.[0-9a-f]{16}$/.test(key)) throw new Error('bad delivery key'); return join(this.deliveries, `${key}.json`); }
  getDelivery(key) { try { return JSON.parse(readFileSync(this.dpath(key), 'utf-8')); } catch { return null; } }
  listDeliveries(f = () => true) { const out = []; try { for (const n of readdirSync(this.deliveries)) { if (!n.endsWith('.json')) continue; try { const r = JSON.parse(readFileSync(join(this.deliveries, n), 'utf-8')); if (f(r)) out.push(r); } catch {} } } catch {} return out; }
  // create-once: an existing record (retry after worker restart) is returned unchanged → no second pointer.
  putDelivery({ msgId, pubkey, project, peer, kind }) {
    const key = this.keyFor(msgId, pubkey); const p = this.dpath(key);
    const owner = activeOwner(project); const rec = { key, msgId, pubkey, project, inc: randomBytes(8).toString('hex'), gen: 1, ...(owner ? { owner } : {}), peer8: String(peer || '').replace(/[^0-9a-f]/g, '').slice(0, 8), kind, state: 'pending', attempts: 0, nextAttemptAt: 0, createdAt: iso(), events: [{ t: iso(), stage: 'pending' }] }; newTok(rec);
    const c = createOnceFileEx(p, JSON.stringify(rec)); return c.created ? { status: 'new', rec, ...(c.durable ? {} : { durable: false, warning: c.warning }) } : { status: 'dup', rec: this.getDelivery(key) };
  }
  // The worker's entry point for (re)dispatching a message, ATOMIC with the pruner, the window close, the reply publisher and other restarts. LOCK ORDER (the only one for every mutation of ANSWER-WINDOW state - answer file, marker, tombstone,
  // `.stale` copy, prompt file - and for the restart/close/publish/prune paths): `d-<key>` then the answer lock. EXCEPTIONS, exactly: the bridge's transitions of a delivery record
  // (claim, completion, failure, hold, recovery, monitor classChecked, class fallback) go through casDelivery, which takes `d-<key>` ONLY; the bridge monitor's answer-state read and the
  // CLI/doctor status reads take NO lock (read-only; a torn read only delays class learning / a status line). EVERYTHING ensureDelivery mutates - prompt file,
  // delivery record, tombstone/marker/quarantine - happens inside both locks:
  //   * no record -> the prompt is stored (create-once), then the record is created (create-once; stamped with the CURRENT owner and a fresh incarnation id)
  //   * the window would be reopened (tombstone / previous owner's answer / closed marker) and then OPEN -> the delivery restarts as a fresh cycle for the CURRENT owner.
  //     ORDER: the restarted record is written FIRST, the tombstone/marker removed AFTER. Every tombstone/marker carries the (inc, gen) of the delivery cycle that created it, so
  //     a crash in between is SELF-HEALING in any order: window state stamped with an OLDER cycle than the current record is stale (removed under both locks by the next
  //     ensureDelivery / reply / close, ignored by every reader meanwhile - SessionAdapter.reconcile, readAnswer, the bridge claim), and Worker.recover() resumes the delivery
  //     instead of finding a "closed window". Window state WITHOUT a stamp (main-era files) keeps the old rule: a still-reopenable window restarts again.
  //   * a delivery stamped with ANOTHER owner than the current active binding's restarts too, and a record in `failed` (not message_closed) restarts while the window is open
  // `guard` (optional, synchronous) runs INSIDE the d-lock before anything is published AND again INSIDE the answer lock before the prompt, the answer file or the record
  // is touched: a refusal returns { status: 'held' } with nothing mutated. `prompt` (string, optional) is the peer-text file the session's `read` serves.
  // Returns { status: 'new'|'dup'|'restarted'|'held', rec, clearedTombstone }.
  ensureDelivery({ msgId, pubkey, project, peer, kind, guard, prompt }) {
    const key = this.keyFor(msgId, pubkey);
    const guardOk = () => { if (typeof guard !== 'function') return true; try { return guard({ inLock: true }) === true; } catch { return false; } };   // `inLock`: the caller must NOT take other locks (lease renewal) while d-<key> + the answer lock are held
    const HELD = { status: 'held', rec: null, clearedTombstone: false };
    return this.ib.withLock(`d-${key}`, () => {
      if (!guardOk()) return HELD;
      const af = answerFileOf(project, msgId);
      return withAnswerLock(project, af, () => {
        if (!guardOk()) return HELD;
        if (typeof prompt === 'string') { const pf = promptFileOf(project, msgId); mkdirSync(dirname(pf), { recursive: true, mode: 0o700 }); if (!existsSync(pf)) createOnceFile(pf, prompt); }
        const put = this.putDelivery({ msgId, pubkey, project, peer, kind });
        if (put.status === 'new') return { ...put, clearedTombstone: false };
        if (!put.rec) return { status: 'dup', rec: null, clearedTombstone: false };
        let rec = put.rec;
        const healed = healStaleWindowLocked(af, rec);   // window state of an OLDER cycle (an interrupted earlier restart) is garbage under this record: removed first
        const plan = reopenLocked(af, project, true, rec);   // PURE: what reopening would do, nothing touched yet
        const closing = closingPending(af, rec);              // a waiter's close that could not lock left a pending-close marker for THIS cycle: reopening it is a restart too
        const cur = activeOwner(project);
        // ownership evidence of a record: its owner stamp (set when the bridge claimed it for sending), else the session the pointer went to. A record with NEITHER (written
        // before owner stamping) cannot be proven to belong to the current owner: under an active binding it restarts for the current owner (pending: nothing was sent, harmless).
        const ev = deliveryOwnerEvidence(rec);
        const ownerMoved = !!(cur && ev && ev !== cur);
        const ownerUnknown = !!(cur && !ev);
        const failedRetry = rec.state === 'failed' && !/^message_closed/.test(rec.lastError || '');
        if (plan.open && (plan.cleared || closing || ownerMoved || ownerUnknown || failedRetry)) {
          rec = restartCycle(rec, (plan.cleared || closing) ? 'restarted_after_closed_window' : (ownerMoved || ownerUnknown) ? 'restarted_after_owner_change' : 'reset_by_worker_retry', cur);
          this._write(key, rec);                                   // 1. the new cycle is durable ...
          if (this._afterRestartWrite) this._afterRestartWrite();   // (test seam: crash point between the two steps)
          const info = reopenLocked(af, project, false, rec);      // 2. ... and only then is the old window state removed
          try { unlinkSync(closingMarkerOf(af)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
          return { status: 'restarted', rec, clearedTombstone: info.cleared };
        }
        reopenLocked(af, project, false, rec);   // no restart: at most a same-owner genuine answer is released from a stale marker (relayed by the worker; nothing to resend)
        return { status: 'dup', rec, clearedTombstone: false, ...(healed ? { healedStaleWindow: true } : {}) };
      });
    });
  }
  // THE ONE LOCK ORDER for every writer of answer-window state: `d-<key>` THEN the answer lock. `fn({ key, af, rec })` runs inside both with `rec` a FRESH read of the delivery
  // record (null if none), so a cycle/owner check made in `fn` cannot be invalidated by a bridge transition (made under d) between the check and the write.
  // A failure to CREATE a lock (the directory is not writable: a sandboxed session, a read-only mount) is tagged `e.lockUnavailable = true` and is distinct from a lock TIMEOUT
  // (`e.lockBusy = true`) and from an error thrown by `fn` (untagged): the reply CLI queues an answer-request for the former, tells the caller to retry for the second.
  withBoth({ msgId, pubkey, project }, fn, opts = {}) {
    const key = this.keyFor(msgId, pubkey); const af = answerFileOf(project, msgId);
    let inside = false;
    try {
      return this.ib.withLock(`d-${key}`, () => withAnswerLock(project, af, () => { inside = true; return fn({ key, af, rec: this.getDelivery(key) }); }, opts.answer), opts.d);
    } catch (e) {
      if (!inside && e && !e.lockBusy && !e.lockUnavailable) {
        if (/^lock timeout/.test(String(e.message))) e.lockBusy = true;
        else if (e.code) e.lockUnavailable = true;
      }
      throw e;
    }
  }
  // Pending-close evidence (NO lock needed): the waiter's close could not take d-<key>/the answer lock in time. It leaves a create-once, cycle-stamped `.closing` marker; every
  // publisher (under both locks) refuses behind it, and the next closer / restart removes it. The reply CLI therefore cannot ack a reply nobody will consume.
  markClosing({ msgId, project, cycle }) { const af = answerFileOf(project, msgId); return createOnceFile(closingMarkerOf(af), JSON.stringify({ closedAt: iso(), ...(cycle && cycle.inc ? { inc: cycle.inc, gen: cycle.gen } : {}) })); }
  // Close the answer window (worker waiter). Under BOTH locks: `isClosed()` (adapter closed) and the waiter's CYCLE (inc, gen, owner) are judged on a fresh read, then the tombstone
  // (stamped with that cycle) is written. null = superseded / adapter closed: nothing touched. -> true | false | null (see closeAnswerWindowLocked)
  closeWindow({ msgId, pubkey, project, cycle, isClosed, opts }) {
    return this.withBoth({ msgId, pubkey, project }, ({ af, rec }) => {
      if (typeof isClosed === 'function' && isClosed()) return null;
      if (!(cycle ? sameCycle(rec, cycle) : rec === null)) return null;
      return closeAnswerWindowLocked(af, project, rec);
    }, opts);
  }
  // Publish a session's answer (reply CLI). Under BOTH locks; `check(rec)` (REQUIRED) is judged on a fresh read of the delivery record adjacent to the publish; stale window state
  // of an older cycle is removed first; a live marker / tombstone refuses. -> { result: true|false|null, durable }
  // THE ONE DECISION POINT for publication: the slow part (temp file write + fsync) happens BEFORE the locks; under d-<key> + the answer lock the window state, `.closing`, the
  // inbox state (via `check`) and the binding are judged and the single create-once link follows with nothing slow in between. A publisher that cannot get the locks publishes nothing;
  // the closer (closeWindow) concludes only under the same locks, so "published" and "closed/ambiguous" are mutually exclusive.
  publishAnswer({ msgId, pubkey, project, content, check, opts }) {
    needExpect(check, 'publishAnswer');
    const af = answerFileOf(project, msgId); mkdirSync(dirname(af), { recursive: true, mode: 0o700 });
    const tmp = stageFile(af, content);
    try {
      return this.withBoth({ msgId, pubkey, project }, ({ af: af2, rec }) => {
        if (!check(rec)) return { result: null, durable: true };
        healStaleWindowLocked(af2, rec);
        if (windowVerdict(af2, project, rec).ended) return { result: false, durable: true };
        quarantineLocked(af2, project, cycleStamp(rec));
        const c = linkStaged(tmp, af2); return { result: c.created, durable: c.durable, ...(c.warning ? { warning: c.warning } : {}) };
      }, opts);
    } finally { try { unlinkSync(tmp); } catch {} }
  }
  // PROMOTE a queued answer-request (written by a sandboxed reply CLI that could not take the bridge locks) into a real answer. Runs in an UNSANDBOXED process (the worker).
  // The request file is UNTRUSTED INPUT (docs/a2a-identity-model.md "Review round 13": project write access is NOT a security boundary against a hostile same-user process; the
  // rules below only make a malformed / stale / forged-by-mistake file harmless): it is read BOUNDED and non-blocking (no symlink following, no FIFO hang, size cap), parsed
  // strictly, validated (envelope, hash, answer shape, observed owner/epoch/fence) and then published under d-<key> THEN the answer lock with the SAME rule as the CLI
  // (answerPublishable + the window checks inside publishAnswer). Finalization (delete / archive to session-answer-requests/rejected/) is by rename-to-claim and re-verifies the exact
  // INCARNATION (device, inode, size, mtime, bytes) it decided about, so a replacement request queued meanwhile is put back, never deleted.
  // -> { status: 'none'|'busy'|'published'|'published-pending-durable'|'rejected', reason? }
  promoteAnswerRequest({ msgId, pubkey, project, opts, dl = deadlineIn(DEFAULT_BUDGET_MS) }) {
    if (dl.expired()) return { status: 'busy', reason: 'deadline' };
    const rf = requestFileOf(project, msgId);
    const rd = readBounded(rf, MAX_REQUEST_BYTES);
    if (rd.kind === 'none') return { status: 'none' };
    if (rd.kind === 'error') return { status: 'busy', reason: rd.reason };
    if (rd.kind === 'bad') {   // not a regular file / too large: never opened or followed; claimed, verified, reason recorded durably, then removed (disposeBad). Retried every pass until it works.
      try { const r = disposeBad(rf, msgId, rd, dl); return r === 'gone' ? { status: 'none' } : r === 'displaced' ? { status: 'busy', reason: 'displaced' } : { status: 'rejected', reason: rd.reason }; }
      catch (e) { return { status: 'busy', reason: `dispose_failed:${e.code || 'error'}` }; }
    }
    const snap = { raw: rd.raw, ident: rd.ident };
    // ONE finalization wrapper: what finalizeRequest decided -> a promote status. Retried by every pass on failure (no give-up state).
    const fin = (reason) => {
      let o; try { o = finalizeRequest(rf, snap, reason, dl); } catch (e) { return { status: 'busy', reason: `finalize_failed:${e.code || String(e.message).slice(0, 40)}` }; }
      if (o === 'published') return { status: 'published', recovered: true };            // I4 (recordRejection): the exact answer already exists
      if (o === 'pending') return { status: 'published-pending-durable' };
      if (o === 'displaced') return { status: 'busy', reason: 'displaced' };
      if (o === 'gone') return { status: 'none' };
      return null;
    };
    const reject = (reason) => fin(reason) || { status: 'rejected', reason };
    const v = validateRequest(rd.raw, msgId, pubkey); if (v.reason) return reject(v.reason);
    const req = v.req; let reason = null; let pub;
    try {
      pub = this.publishAnswer({ msgId, pubkey, project, content: req.content, opts: opts || { d: { timeoutMs: 1500 }, answer: { timeoutMs: 1500 } },
        check: (dNow) => { const r = answerPublishable(this, { project, msgId, pubkey, observed: req.observed }, dNow); if (!r.ok) reason = r.reason; return r.ok; } });
    } catch (e) { return { status: 'busy', reason: String(e && e.message).slice(0, 100) }; }   // lock busy / transient: left in place, the next poll retries
    if (pub.result === true) {
      // I3: the request is removed only once the PUBLISHED answer is durable (directory fsync); until then it stays and the next pass finishes the job
      let durable = false; for (let i = 0; i < 3 && !durable; i++) durable = fsyncDirSafe(dirname(answerFileOf(project, msgId)));
      if (!durable) return { status: 'published-pending-durable' };
      const f = fin(null); return f && f.status === 'busy' && f.reason !== 'displaced' ? f : { status: 'published' };   // (a replacement request that took the path stays for the next pass; the answer IS published)
    }
    // Any other outcome (window closed, already answered, check refused...) is a REJECTION - and recordRejection (I4) turns it into `published` when the exact answer is already there.
    return reject(pub.result === null ? (reason || 'refused') : 'window_closed_or_already_answered');
  }
  _write(key, out) { const tmp = `${this.dpath(key)}.tmp.${process.pid}.${randomBytes(3).toString('hex')}`; writeFileDurable(tmp, JSON.stringify(out)); renameSync(tmp, this.dpath(key)); this._dirSync(dirname(this.dpath(key))); }
  // fsync of a directory AFTER the rename already happened: a failure is a durability warning (counted here), never a failed write the caller would retry
  _dirSync(d) { if (!fsyncDirSafe(d)) this.durabilityWarnings = (this.durabilityWarnings || 0) + 1; }
  // TTL pruning of finished deliveries (and the stored prompt/answer files of their messages).
  //  * age is measured from the LAST ACTIVITY (delivered/failed/reset), not creation: a recently retried old record is not old
  //  * the decision is re-made UNDER the delivery lock from a fresh read: a worker retry (ensureDelivery/reset) holds the same lock
  //  * the delivery record is the create-once dedup guard of the message: it (and the prompt/answer) is kept until the INBOX record is
  //    terminal too — an open (queued/dispatched/started/finished/...) message may still be retried or answered
  prune(ttlDays) {
    const cutoff = Date.now() - ttlDays * 86400000; let n = 0;
    for (const snap of this.listDeliveries((x) => x.state === 'delivered' || x.state === 'failed')) {
      try {
        n += this.ib.withLock(`d-${snap.key}`, () => withAnswerLock(snap.project, answerFileOf(snap.project, snap.msgId), () => {
          // the decision is re-made inside BOTH locks (d-<key> then the answer lock - the order ensureDelivery uses) from a fresh read, and only for the SAME incarnation we
          // listed: a recreated record is a different delivery and is never deleted by an old snapshot. Prompt/answer/marker writers all hold the answer lock, so none can
          // interleave with these deletions. Files first, the record LAST: a crash in between leaves an aged terminal record that the next pass finishes.
          const d = this.getDelivery(snap.key); if (!d || (d.inc || null) !== (snap.inc || null) || genOf(d) !== genOf(snap) || !(d.state === 'delivered' || d.state === 'failed')) return 0;
          if (lastActivityMs(d) >= cutoff) return 0;
          if (inboxOpen(d.project, d.msgId)) return 0;
          const af = answerFileOf(d.project, d.msgId);
          for (const f of [promptFileOf(d.project, d.msgId), af, closedMarkerOf(af), closingMarkerOf(af)]) { try { unlinkSync(f); } catch {} }
          try { unlinkSync(this.dpath(d.key)); } catch { return 0; }
          return 1;
        }, { timeoutMs: 2000 }), { timeoutMs: 2000 });
      } catch { /* lock busy: someone is working on this record - leave it for the next pass */ }
    }
    // the rejected-request archives are bounded too (count + bytes on every archive; here also by age, with the finished deliveries' TTL)
    const seen = new Set(); for (const d of this.listDeliveries()) if (d.project && !seen.has(d.project)) { seen.add(d.project); try { boundRejected(rejectedDirOf(d.project), ttlDays * 86400000); } catch {} }
    return n;
  }
  // COMPARE-AND-SET: every writer that acted on an OBSERVATION made before taking the lock (a bridge pass, a courier that returned after a restart, a monitor
  // snapshot) goes through here. `expect(r)` is judged on a fresh read INSIDE the delivery lock - normally (generation, state, owner) - and a failing check drops
  // the write (nothing is touched). -> { applied, rec }
  casDelivery(key, expect, fn) {
    return this.ib.withLock(`d-${key}`, () => {
      const r = this.getDelivery(key); if (!r || !expect(r)) return { applied: false, rec: r };
      const out = fn(r) || r; ensureInc(out); this._write(key, out); return { applied: true, rec: out };
    });
  }
  // UNFENCED read-modify-write: test/operator seam ONLY (no production path calls it; every production writer goes through casDelivery with an attempt/cycle fence).
  updateDelivery(key, fn) {
    return this.ib.withLock(`d-${key}`, () => {
      const r = this.getDelivery(key); if (!r) return null; const out = fn(r) || r;
      this._write(key, out); return out;
    });
  }
}

// A restart / reset / owner change begins a NEW cycle: `gen` (monotonic) is bumped, and everything the previous cycle observed (pointer session, owner) is cleared; `owner`
// is the CURRENT active owner (or none). A writer that observed an older generation can never mutate this record again (casDelivery).
export const genOf = (r) => (Number.isInteger(r && r.gen) && r.gen >= 0 ? r.gen : 0);
export const deliveryOwnerEvidence = (r) => (r && (r.owner || r.sessionId)) || null;
// THE FENCE. Every record has `inc` (random INCARNATION id, fresh whenever a record is created: a pruned-and-recreated record can never be mistaken for the one an old
// observer saw), `gen` (monotonic CYCLE: bumped by restartCycle) and `tok` (a per-ATTEMPT claim token: random id + monotonic seq, regenerated at EVERY transition into
// `pending` or `sending` - claim, recovery, retry, hold, class fallback, restart). An observation is a `fenceOf(record)`; a write is applied only if `sameAttempt`
// (courier/claim/monitor writers) or `sameCycle` (answer-window waiters, which span several attempts) still holds on a fresh read inside the lock.
export const newTok = (r) => { r.tokSeq = (Number.isInteger(r.tokSeq) && r.tokSeq >= 0 ? r.tokSeq : 0) + 1; r.tok = `${r.tokSeq}.${randomBytes(8).toString('hex')}`; return r; };
export const fenceOf = (r) => ({ inc: (r && r.inc) || null, gen: genOf(r), tok: (r && r.tok) || null, owner: (r && r.owner) || null });
export const sameGen = (r, f) => !!r && !!f && (r.inc || null) === f.inc && genOf(r) === f.gen;
export const sameCycle = (r, f) => sameGen(r, f) && (r.owner || null) === f.owner;
export const sameAttempt = (r, f) => sameCycle(r, f) && (r.tok || null) === f.tok;
// WINDOW STATE IS TIED TO THE DELIVERY CYCLE THAT CREATED IT. A tombstone / `.closed` marker / `.stale` copy is stamped with the (inc, gen) of the delivery record at the moment it
// was written (under both locks). A stamp OLDER than the current record (another incarnation, or a lower generation) belongs to a finished cycle: it is STALE - readers ignore it and
// every writer that holds both locks removes it. Unstamped state (main-era files) is never stale: it keeps the old behaviour.
export const cycleStamp = (r) => (r && r.inc ? { inc: r.inc, gen: genOf(r) } : null);
export const stampStale = (s, rec) => !!(s && typeof s.inc === 'string' && s.inc && rec && rec.inc && (s.inc !== rec.inc || (Number.isInteger(s.gen) ? s.gen : 0) < genOf(rec)));
const readJsonFile = (f) => { try { return JSON.parse(readFileSync(f, 'utf-8')); } catch { return undefined; } };
// A main-era record has no `inc`: cycleStamp() would return null for it forever (tombstones unstamped, crash healing disabled). The first restart / bridge transition under
// d-<key> gives it a random incarnation id, and it is used from then on.
export const ensureInc = (r) => { if (r && !r.inc) r.inc = randomBytes(8).toString('hex'); return r; };
export function restartCycle(r, stage, owner = null) {
  ensureInc(r); newTok(r); r.gen = genOf(r) + 1; r.owner = owner || undefined; r.sessionId = undefined; r.sessionName = undefined; r.sendingAt = undefined;
  r.state = 'pending'; r.attempts = 0; r.nextAttemptAt = 0; r.lastError = undefined; r.resetAt = iso();
  r.deliveredAt = undefined; r.classChecked = undefined; r.altTried = undefined; r.useClass = undefined; r.waitingFor = undefined;
  r.events.push({ t: iso(), stage }); return r;
}
const tms = (x) => { const v = Date.parse(x); return Number.isFinite(v) ? v : 0; };
export const lastActivityMs = (d) => Math.max(tms(d.createdAt), tms(d.deliveredAt), tms(d.failedAt), tms(d.resetAt));
// Queued answers (a reply CLI that cannot take the bridge locks): create-once, project-local, 0600. See BridgeStore.promoteAnswerRequest.
export const MAX_REPLY = 16000;                       // the reply CLI truncates a session's text to this (+ the "[truncated]" marker)
export const MAX_REQUEST_BYTES = 128 * 1024;          // a request file larger than this is never read
export const requestsDirOf = (project) => join(project, '.claude', 'agent', 'a2a', 'session-answer-requests');
export const requestFileOf = (project, msgId) => join(requestsDirOf(project), `${msgId}.json`);
export const rejectedDirOf = (project) => join(requestsDirOf(project), 'rejected');
const REJECTED_MAX_FILES = 100; const REJECTED_MAX_BYTES = 4 * 1024 * 1024; const REJECTED_LIST_CAP = 512;
// THE DIRECTORY IS BOUNDED BY CONSTRUCTION (I8). Producer: queueAnswerRequest refuses (`full`) when the directory already holds >= MAX_REQUESTS entries of ANY kind (requests, claims, temporaries,
// rejected/, .trash, junk); one request per message id already holds (create-once name). Consumer: listRequestDir reads at most LIST_CAP = MAX_REQUESTS*4 entries and reports anything
// beyond as `overloaded`. No streaming offset, no wrap, no hidden state.
export const MAX_REQUESTS = 64; const LIST_CAP = MAX_REQUESTS * 4; const DEFAULT_BUDGET_MS = 250;
// ONE deadline object, passed to every step of a worker pass (listing, claim recovery, trash draining, promotion, archive trimming) and checked before each step and inside loops.
export const deadlineIn = (ms) => { const at = Date.now() + ms; return { at, left: () => Math.max(0, at - Date.now()), expired: () => Date.now() >= at }; };
function countEntries(dir, cap) { let d; try { d = opendirSync(dir); } catch { return 0; } let n = 0; try { while (n < cap && d.readSync()) n++; } catch {} finally { try { d.closeSync(); } catch {} } return n; }
export function queueAnswerRequest({ project, msgId, pubkey, content, observed, via }) {
  const dir = requestsDirOf(project); mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { lstatSync(requestFileOf(project, msgId)); return { created: false, durable: true }; } catch (e) { if (e.code !== 'ENOENT') throw e; }   // one request per message id
  if (countEntries(dir, MAX_REQUESTS) >= MAX_REQUESTS) return { created: false, full: true };                                                  // the queue is full: the CLI answers BUSY, nothing is recorded
  return createOnceFileEx(requestFileOf(project, msgId), JSON.stringify({ v: 1, msgId, pubkey, content, hash: createHash('sha256').update(content).digest('hex'), observed, via, createdAt: iso() }));
}
// The worker's ONE bounded listing: -> null (no directory) | { ids (valid request ids, OLDEST FIRST), stale (crash-leftover names), count, overloaded }
export function listRequestDir(project) {
  let d; try { d = opendirSync(requestsDirOf(project)); } catch { return null; }
  const ids = []; const stale = []; let count = 0; let overloaded = false;
  try {
    for (;;) {
      const e = d.readSync(); if (!e) break; if (++count > LIST_CAP) { overloaded = true; count = LIST_CAP; break; }
      const m = /^([0-9a-f]{64})\.json$/.exec(e.name); if (m) ids.push(m[1]); else if (e.name.startsWith('.claim.') || e.name.startsWith('.tmp.')) stale.push(e.name);
    }
  } catch { /* a read error ends the listing: what was read is processed, the rest next pass */ } finally { try { d.closeSync(); } catch {} }
  const dir = requestsDirOf(project); const timed = ids.map((id) => { let t = 0; try { t = lstatSync(join(dir, `${id}.json`)).mtimeMs; } catch {} return { id, t }; });
  timed.sort((x, y) => x.t - y.t || (x.id < y.id ? -1 : 1)); stale.sort();
  return { ids: timed.map((x) => x.id), stale, count, overloaded };
}
// BOUNDED, NON-BLOCKING read of an untrusted file: lstat first (a symlink / FIFO / directory / device is never opened), then open with O_NOFOLLOW|O_NONBLOCK where the platform has them,
// fstat the DESCRIPTOR (regular file, size <= cap) and read at most cap+1 bytes. -> { kind: 'none' } | { kind: 'error', reason } (transient: retry) | { kind: 'bad', reason } | { kind: 'ok', raw, ident }
const identOf = (st) => ({ dev: st.dev, ino: st.ino, size: st.size, mtimeMs: st.mtimeMs });
const sameIdent = (a, b) => !!a && !!b && a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs;
export function readBounded(file, cap) {
  let ls; try { ls = lstatSync(file); } catch (e) { return e.code === 'ENOENT' ? { kind: 'none' } : { kind: 'error', reason: `stat_${e.code || 'error'}` }; }
  const bad = (reason, st = ls) => ({ kind: 'bad', reason, ident: identOf(st) });   // the exact directory-entry incarnation that was judged: disposal re-verifies it
  if (ls.isSymbolicLink()) return bad('symlink');
  if (ls.isDirectory()) return bad('directory');
  if (!ls.isFile()) return bad('not_regular');
  if (ls.size > cap) return bad('too_large');
  let fd; try { fd = openSync(file, FS.O_RDONLY | (FS.O_NOFOLLOW || 0) | (FS.O_NONBLOCK || 0)); } catch (e) { return e.code === 'ENOENT' ? { kind: 'none' } : e.code === 'ELOOP' ? bad('symlink') : { kind: 'error', reason: `open_${e.code || 'error'}` }; }
  try {
    const st = fstatSync(fd); if (!st.isFile()) return bad('not_regular', st); if (st.size > cap) return bad('too_large', st);
    const buf = Buffer.alloc(cap + 1); let n = 0;
    for (;;) { const r = readSync(fd, buf, n, buf.length - n, null); if (r <= 0) break; n += r; if (n > cap) return bad('too_large', st); }
    return { kind: 'ok', raw: buf.subarray(0, n).toString('utf-8'), ident: identOf(st) };
  } catch (e) { return { kind: 'error', reason: `read_${e.code || 'error'}` }; }
  finally { try { closeSync(fd); } catch {} }
}
export const requestPresent = (project, msgId) => { try { lstatSync(requestFileOf(project, msgId)); return true; } catch { return false; } };
const NATIVE_REF_RE = /^[A-Za-z0-9._:@-]{1,200}$/; const isHex64 = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
// STRICT validation of a queued request (raw file text) -> { req } | { reason }. The answer inside is plain JSON of exactly the shape the reply CLI writes.
export function validateRequest(raw, msgId, pubkey) {
  let req; try { req = JSON.parse(raw); } catch { return { reason: 'unparseable' }; }
  const plain = (x) => !!x && typeof x === 'object' && !Array.isArray(x);
  if (!plain(req) || req.v !== 1 || req.msgId !== msgId || req.pubkey !== pubkey || typeof req.content !== 'string' || !plain(req.observed) || !plain(req.observed.reg) || !plain(req.observed.fence)) return { reason: 'malformed' };
  const o = req.observed; const f = o.fence;
  if (typeof o.owner !== 'string' || !NATIVE_REF_RE.test(o.owner) || !(o.epoch === null || (Number.isInteger(o.epoch) && o.epoch >= 1)) || !(f.inc === null || (typeof f.inc === 'string' && f.inc.length <= 64)) || !Number.isInteger(f.gen) || f.gen < 0
    || !Number.isInteger(o.reg.pid) || o.reg.pid <= 0 || typeof o.reg.sessionId !== 'string' || o.reg.sessionId.length > 200) return { reason: 'malformed' };
  if (!['reply', 'ack'].includes(req.via)) return { reason: 'bad_via' };
  if (!isHex64(req.hash) || createHash('sha256').update(req.content).digest('hex') !== req.hash) return { reason: 'hash_mismatch' };
  let c; try { c = JSON.parse(req.content); } catch { return { reason: 'answer_unparseable' }; }
  if (!plain(c)) return { reason: 'answer_not_object' };
  for (const k of Object.keys(c)) if (!['text', 'repliedAt', 'readAt', 'via', 'owner', 'epoch'].includes(k)) return { reason: 'answer_unexpected_field' };   // incl. `tombstone`: a request can never publish a tombstone
  if (typeof c.text !== 'string' || c.text.length > MAX_REPLY + 16) return { reason: 'answer_text_invalid' };
  if (c.via !== req.via) return { reason: 'answer_via_mismatch' };
  if (typeof c.repliedAt !== 'string' || c.repliedAt.length > 40 || !(c.readAt === null || (typeof c.readAt === 'string' && c.readAt.length <= 40))) return { reason: 'answer_malformed' };
  if (o.epoch === null) { if (c.owner !== undefined || c.epoch !== undefined) return { reason: 'answer_owner_mismatch' }; }
  else if (c.owner !== o.owner || c.epoch !== o.epoch) return { reason: 'answer_owner_mismatch' };
  return { req };
}
// REJECTED ARCHIVE (session-answer-requests/rejected/): only ever small REGULAR files, under a DETERMINISTIC create-once name (<id>.<hash16>.json; archiving the same bytes again is a no-op).
// I3: archiveRecord returns only once the record is DURABLE (it throws otherwise), so every caller removes its input strictly after it. (I6: this is the ONLY writer of rejected/.)
const projectOfRequestFile = (rf) => resolve(dirname(rf), '..', '..', '..', '..');
const syncDirStrict = (dir) => { for (let i = 0; i < 3; i++) if (fsyncDirSafe(dir)) return; throw Object.assign(new Error('archive_not_durable'), { code: 'E_NOT_DURABLE' }); };
function archiveRecord(project, name, body, dl) {
  const dir = rejectedDirOf(project); mkdirSync(dir, { recursive: true, mode: 0o700 });
  const c = createOnceFileEx(join(dir, name), JSON.stringify(body)); if (!c.durable) syncDirStrict(dir);   // (an EXISTING archive is not assumed durable either: createOnceFileEx fsyncs it on EEXIST)
  boundRejected(dir, Infinity, dl); return c;
}
const sha256 = (x) => createHash('sha256').update(x).digest('hex');
function archiveRequest(project, msgId, raw, reason, dl) {
  let parsed; try { parsed = JSON.parse(raw); } catch { parsed = { unparseable: true, bytes: Buffer.byteLength(raw) }; }
  return archiveRecord(project, `${msgId}.${sha256(raw).slice(0, 16)}.json`, { rejected: { reason, at: iso() }, request: parsed }, dl);
}
// A NON-REGULAR entry (symlink, FIFO, directory, device, oversized file) is never archived: only a tiny reason record is written, then the entry is removed (trashEntry).
function archiveNonRegular(project, msgId, reason, ident, dl) {
  return archiveRecord(project, `${msgId}.${reason}.${ident ? `${ident.ino}-${Math.floor(ident.mtimeMs)}` : Date.now()}.json`, { rejected: { reason, at: iso() }, request: { nonRegular: true } }, dl);
}
// ---- trash (I6): a directory is NEVER recursed into on the spot nor archived: it is renamed (O(1)) to a random name in `<requests>/.trash` and removed INCREMENTALLY by drainTrash under the
// worker's deadline. Non-directories are simply unlinked. At most TRASH_SLOTS entries live in .trash; if they are all busy the entry stays where it is and the caller retries next pass.
const TRASH_SLOTS = 16; const TRASH_OPS = 64; const TRASH_BATCH = 32; const TRASH_DEPTH = 24;
const trashDirOf = (rdir) => join(rdir, '.trash');
export function trashEntry(rdir, p, dl = deadlineIn(DEFAULT_BUDGET_MS)) {
  const ls = lstatSync(p); if (!ls.isDirectory()) { unlinkSync(p); fsyncDirSafe(dirname(p)); return 'removed'; }
  const td = trashDirOf(rdir); mkdirSync(td, { recursive: true, mode: 0o700 });
  if (countEntries(td, TRASH_SLOTS) >= TRASH_SLOTS) { drainTrash(rdir, dl); if (countEntries(td, TRASH_SLOTS) >= TRASH_SLOTS) throw Object.assign(new Error('trash full'), { code: 'ENOSPC' }); }
  renameSync(p, join(td, randomBytes(8).toString('hex'))); fsyncDirSafe(dirname(p)); return 'trashed';
}
// One bounded pass over .trash: at most TRASH_OPS removals, deadline checked before every entry and every batch. Children are deleted in batches of TRASH_BATCH (never collected whole);
// a subdirectory deeper than TRASH_DEPTH is re-parented to a trash slot of its own (flattening), so every pass makes progress. -> number of removals
export function drainTrash(rdir, dl = deadlineIn(DEFAULT_BUDGET_MS)) {
  const td = trashDirOf(rdir); const names = []; let d; try { d = opendirSync(td); } catch { return 0; }
  try { for (let e = d.readSync(); e && names.length < TRASH_SLOTS; e = d.readSync()) names.push(e.name); } catch {} finally { try { d.closeSync(); } catch {} }
  const budget = { n: TRASH_OPS }; let done = 0;
  for (const nm of names) { if (dl.expired() || budget.n <= 0) break; const before = budget.n; try { shrink(join(td, nm), budget, dl, 0, td); } catch { /* this entry is retried next pass; the others continue */ } done += before - budget.n; }
  return done;
}
function shrink(p, budget, dl, depth, td) {
  let ls; try { ls = lstatSync(p); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (!ls.isDirectory()) { unlinkSync(p); budget.n--; return; }
  for (;;) {
    if (dl.expired() || budget.n <= 0) return;
    const names = []; const d = opendirSync(p);
    try { for (let e = d.readSync(); e && names.length < TRASH_BATCH; e = d.readSync()) names.push(e.name); } finally { try { d.closeSync(); } catch {} }
    if (!names.length) { try { rmdirSync(p); budget.n--; } catch (e) { if (e.code !== 'ENOENT' && e.code !== 'ENOTEMPTY') throw e; } return; }
    let progress = 0;
    for (const n of names) {
      if (dl.expired() || budget.n <= 0) return; const c = join(p, n); const before = budget.n; let cs; try { cs = lstatSync(c); } catch (e) { if (e.code === 'ENOENT') continue; throw e; }
      if (!cs.isDirectory()) { unlinkSync(c); budget.n--; progress++; continue; }
      if (depth >= TRASH_DEPTH) { if (countEntries(td, TRASH_SLOTS) < TRASH_SLOTS) { renameSync(c, join(td, randomBytes(8).toString('hex'))); fsyncDirSafe(td); fsyncDirSafe(p); budget.n--; progress++; } continue; }
      shrink(c, budget, dl, depth + 1, td); if (budget.n < before) progress++;
    }
    if (!progress) return;
  }
}
// Rejected archive bound: count + bytes (+ age). EVERY entry is accounted: a non-regular entry counts as the WHOLE byte budget (it can never hide usage) and is removed through trashEntry.
export function boundRejected(dir, maxAgeMs = Infinity, dl = deadlineIn(DEFAULT_BUDGET_MS)) {
  const ents = []; let d; try { d = opendirSync(dir); } catch { return 0; }
  try { for (let i = 0; i < REJECTED_LIST_CAP; i++) { if (dl.expired()) return 0; const e = d.readSync(); if (!e) break; try { const st = lstatSync(join(dir, e.name)); ents.push({ n: e.name, t: st.mtimeMs, sz: st.isFile() ? st.size : REJECTED_MAX_BYTES }); } catch {} } } finally { try { d.closeSync(); } catch {} }
  ents.sort((a, b) => a.t - b.t); let total = ents.reduce((a, e) => a + e.sz, 0); let count = ents.length; let removed = 0; const now = Date.now();
  for (const e of ents) { if (dl.expired()) break; if (count <= REJECTED_MAX_FILES && total <= REJECTED_MAX_BYTES && now - e.t <= maxAgeMs) break; try { trashEntry(dirname(dir), join(dir, e.n), dl); removed++; count--; total -= e.sz; } catch {} }
  return removed;
}
const claimName = (dir, msgId) => join(dir, `.claim.${msgId}.${Date.now()}.${randomBytes(3).toString('hex')}`);
// NO-REPLACE restore of a claimed entry: link() only (EEXIST = something lives at the path). Never rename over a path. -> 'restored' | 'exists' | 'failed'
// A crash or failure between the link and the unlink leaves the request path and the claim as the SAME inode: that is "restored", not a duplicate - an EEXIST whose dev/ino equal the claim's
// just removes the claim. The directory is fsynced after the link and after the unlink; an unlink error is NOT swallowed (the claim stays, recoverClaims finishes it).
function restoreNoReplace(claim, rf) {
  const dir = dirname(rf);
  try { linkSync(claim, rf); }
  catch (e) {
    if (e.code !== 'EEXIST') return 'failed';
    let a; let b; try { a = lstatSync(rf); b = lstatSync(claim); } catch { return 'failed'; }
    if (a.dev !== b.dev || a.ino !== b.ino) return 'exists';
  }
  if (!fsyncDirSafe(dir)) return 'failed';   // the link is not durable yet: keep the claim (a crash cannot lose both)
  unlinkSync(claim); fsyncDirSafe(dir); return 'restored';
}
// I4 - THE ONE PLACE where a request's fate "rejected" is decided: evidence of PRIOR publication first. If an answer file exists whose bytes hash to the request's content, the request WAS published
// (and may have been relayed): never archived as rejected. The hash equality is evidence INDEPENDENT of the delivery cycle (the answer is that exact text whatever cycle/owner it was published
// for); it is deliberately a raw read of the answer file, not a window predicate. -> 'published' (durable) | 'pending' (not yet durable: keep the input) | 'rejected' (archived, durable)
function recordRejection(project, msgId, raw, reason, dl) {
  let req = null; try { req = JSON.parse(raw); } catch {}
  if (req && typeof req.content === 'string') {
    const ex = readBounded(answerFileOf(project, msgId), MAX_REQUEST_BYTES);
    if (ex.kind === 'ok' && sha256(ex.raw) === sha256(req.content)) { for (let i = 0; i < 3; i++) if (fsyncDirSafe(dirname(answerFileOf(project, msgId)))) return 'published'; return 'pending'; }
  }
  archiveRequest(project, msgId, raw, reason, dl); return 'rejected';
}
// I2 - THE ONE PLACE where a request-path entry is consumed: it is CLAIMED by an atomic rename (so it cannot change under us), then verified to be the exact incarnation that was judged
// (device, inode, size, mtime and - when `judged.raw` is given - the bytes). A different incarnation is settled (put back with link(), or kept as an archived duplicate).
// -> { gone } | { displaced } | { claim, dir, project, msgId }
function claimExact(rf, judged, dl) {
  const dir = dirname(rf); const msgId = basename(rf, '.json'); const project = projectOfRequestFile(rf); const claim = claimName(dir, msgId);
  try { renameSync(rf, claim); } catch (e) { if (e.code === 'ENOENT') return { gone: true }; throw e; }
  fsyncDirSafe(dir);
  let same = sameIdent(identOf(lstatSync(claim)), judged.ident);
  if (same && typeof judged.raw === 'string') { const now = readBounded(claim, MAX_REQUEST_BYTES); same = now.kind === 'ok' && now.raw === judged.raw && sameIdent(now.ident, judged.ident); }
  if (!same) { settleDisplaced(claim, rf, project, msgId, dl); return { displaced: true }; }
  return { claim, dir, project, msgId };
}
// A BAD entry (see readBounded) is removed only after its reason record is durable. -> 'gone' | 'displaced' | 'disposed'
function disposeBad(rf, msgId, rd, dl = deadlineIn(DEFAULT_BUDGET_MS)) {
  const c = claimExact(rf, { ident: rd.ident }, dl); if (c.gone) return 'gone'; if (c.displaced) return 'displaced';
  archiveNonRegular(c.project, msgId, rd.reason, rd.ident, dl);   // durable BEFORE the removal
  trashEntry(c.dir, c.claim, dl); return 'disposed';
}
// a claimed entry that is NOT what the caller decided about: restore it (no replace); if the path is taken by a different request, keep ours as an archived duplicate (regular; recordRejection:
// unless its exact answer was already published) or remove it after a reason record (other types). Any other failure leaves it under its claim name for recoverClaims.
function settleDisplaced(claim, rf, project, msgId, dl = deadlineIn(DEFAULT_BUDGET_MS)) {
  const now = readBounded(claim, MAX_REQUEST_BYTES);
  if (now.kind === 'bad') { archiveNonRegular(project, msgId, `displaced_${now.reason}`, now.ident, dl); trashEntry(dirname(claim), claim, dl); return 'archived'; }   // a non-regular entry is never restored or kept
  const r = restoreNoReplace(claim, rf); if (r !== 'exists') return r;   // 'restored' | 'failed' (e.g. EIO): kept under its claim name, recoverClaims retries
  if (now.kind === 'ok') { if (recordRejection(project, msgId, now.raw, 'displaced_duplicate', dl) === 'pending') return 'failed'; unlinkSync(claim); fsyncDirSafe(dirname(claim)); return 'archived'; }
  return r;
}
// -> 'gone' | 'displaced' | 'removed' (reason null) | 'published' | 'rejected' (reason given) | 'pending' (the exact answer exists but is not durable yet: input kept)
function finalizeRequest(rf, snap, reason, dl = deadlineIn(DEFAULT_BUDGET_MS)) {
  const c = claimExact(rf, snap, dl); if (c.gone) return 'gone'; if (c.displaced) return 'displaced';
  let out = 'removed';
  if (reason) {
    // (error path: the original error is rethrown; if the put-back fails too, the claim stays for recoverClaims)
    try { out = recordRejection(c.project, c.msgId, snap.raw, reason, dl); } catch (e) { try { restoreNoReplace(c.claim, rf); } catch {} throw e; }   // III: not durable -> the input is put back, never deleted
    if (out === 'pending') { restoreNoReplace(c.claim, rf); return 'pending'; }
  }
  unlinkSync(c.claim); fsyncDirSafe(c.dir); return out;
}
export const _requestInternals = { disposeBad, settleDisplaced, finalizeRequest, trashEntry, drainTrash, restoreNoReplace, claimExact };   // TEST seam: the incarnation-exact primitives
// Crash leftovers. A '.claim.*' older than 2 minutes is restored (no replace) / settled; a '.tmp.*' older than 10 minutes is removed. Only ATTEMPTED operations count against the per-pass cap
// (young / foreign names are free). A name that keeps failing is tracked in `failures` (in memory, pruned to the names currently listed: bounded by the listing cap) and, after CLAIM_MAX_FAILS
// failed passes, EVICTED to .trash so it cannot hide the entries behind it.
const RECOVER_OPS = 16; const CLAIM_MAX_FAILS = 3;
export function recoverClaims(project, names, dl = deadlineIn(DEFAULT_BUDGET_MS), failures = new Map()) {
  const dir = requestsDirOf(project); let n = 0; let ops = 0; const live = new Set(names);
  for (const f of names) {
    if (dl.expired() || ops >= RECOVER_OPS) break;
    const isTmp = /^\.tmp\.\d+\.[0-9a-f]{12}$/.test(f); const m = /^\.claim\.([0-9a-f]{64})\.(\d+)\.[0-9a-f]{6}$/.exec(f); if (!isTmp && !m) continue;
    try {
      if (isTmp) { let st; try { st = lstatSync(join(dir, f)); } catch (e) { if (e.code === 'ENOENT') { failures.delete(f); continue; } throw e; } if (Date.now() - st.mtimeMs <= 600000) continue; ops++; unlinkSync(join(dir, f)); n++; failures.delete(f); continue; }
      if (Date.now() - Number(m[2]) < 120000) continue;
      ops++; const claim = join(dir, f); const r = readBounded(claim, MAX_REQUEST_BYTES);
      if (r.kind === 'error') throw Object.assign(new Error(r.reason), { code: r.reason });
      if (r.kind === 'bad') { archiveNonRegular(project, m[1], `displaced_${r.reason}`, r.ident, dl); trashEntry(dir, claim, dl); n++; }
      else if (r.kind === 'ok') { if (settleDisplaced(claim, join(dir, `${m[1]}.json`), project, m[1], dl) === 'failed') throw Object.assign(new Error('settle_failed'), { code: 'E_SETTLE' }); n++; }
      failures.delete(f);
    } catch {
      const k = (failures.get(f) || 0) + 1; failures.set(f, k);
      if (k >= CLAIM_MAX_FAILS) { try { trashEntry(dir, join(dir, f), dl); failures.delete(f); n++; } catch { /* kept: evicted by a later pass */ } }
    }
  }
  for (const k of [...failures.keys()]) if (!live.has(k)) failures.delete(k);
  return n;
}
// The reasons for which a session's queued answers were rejected IN THE CURRENT DELIVERY CYCLE `rec` (newest first), for `a2a-session read` and the worker log: an archive whose request observed an
// older cycle (or, without a fence, was recorded before this cycle began) belongs to a finished cycle and is not reported.
export function rejectedRequestsFor(project, msgId, rec = null) {
  const dir = rejectedDirOf(project); const out = []; let d; try { d = opendirSync(dir); } catch { return out; }
  const since = rec ? Math.max(tms(rec.resetAt), tms(rec.createdAt)) : 0;
  try {
    for (let i = 0; i < 5000; i++) {
      const e = d.readSync(); if (!e) break; const n = e.name; if (!n.startsWith(`${msgId}.`)) continue;
      let at = 0; try { at = lstatSync(join(dir, n)).mtimeMs; } catch {} let reason = null; let fence = null;
      const r = readBounded(join(dir, n), MAX_REQUEST_BYTES);
      if (r.kind === 'ok') { try { const j = JSON.parse(r.raw); reason = j?.rejected?.reason || null; fence = j?.request?.observed?.fence || null; } catch {} } else reason = n.split('.')[1] || null;
      if (rec && (fence && typeof fence === 'object' ? !sameGen(rec, fence) : at < since)) continue;
      out.push({ reason: String(reason || 'unknown').slice(0, 60), at });
    }
  } catch {} finally { try { d.closeSync(); } catch {} }
  return out.sort((a, b) => b.at - a.at);
}
export const promptFileOf = (project, msgId) => join(project, '.claude', 'agent', 'a2a', 'session-prompts', `${msgId}.txt`);
export const answerFileOf = (project, msgId) => join(project, '.claude', 'agent', 'a2a', 'session-answers', `${msgId}.json`);
// Describes the FILE CONTENTS only (the window-closed marker is a separate fact: answerWindowClosed). 'none' | 'answer' | 'tombstone' | 'stale' | 'unreadable' (exists but not parseable: treated as an answer by callers — fail safe, never re-point).
// With `project` given, an answer written by a PREVIOUS owner of an identity-profile binding is 'stale' (identity model: a rebind never lets the old
// owner's answer count): the same rule as SessionAdapter.readAnswer (owner stamp must equal the CURRENT active binding's native session).
// (the binding is read through lib/a2a-binding.mjs `bindingOf`, the ONE canonical validator: an incomplete binding is `corrupt` here exactly as everywhere else.)
// ONE shared answer-validity rule (readAnswer, answerStatus, reconcile, bridge, quarantine, marker release all use it): under a binding an answer is
//   'valid'        only if it is stamped with the CURRENT active owner AND a sane epoch (integer, 1 <= epoch <= the binding's epoch);
//   'foreign'      (provably not this owner's: no/other owner, or epoch missing/0/too new) while the binding is active - may be quarantined;
//   'unverifiable' while the binding is released/revoked/corrupt - ignored by readers, never moved.
// No binding at all (legacy project) -> 'valid'.
export function answerValidity(project, a) {
  if (!project || !a || a.tombstone) return 'valid';
  const b = bindingDoc(project); if (!b) return 'valid';
  if (b.corrupt || b.state !== 'active') return 'unverifiable';
  if (!a.owner || (b.native_ref && a.owner !== b.native_ref)) return 'foreign';
  if (!Number.isInteger(a.epoch) || a.epoch < 1 || a.epoch > b.epoch) return 'foreign';
  return 'valid';
}
export function staleOwnerAnswer(project, a) { return answerValidity(project, a) !== 'valid'; }
// `rec` (optional): the CURRENT delivery record - a tombstone stamped with an older cycle is stale and does not exist for this record ('none').
export function answerKind(file, project = null, rec = null) {
  let raw; try { raw = readFileSync(file, 'utf-8'); } catch (e) { return e.code === 'ENOENT' ? 'none' : 'unreadable'; }
  try { const j = JSON.parse(raw); return j && j.tombstone === true ? (stampStale(j, rec) ? 'none' : 'tombstone') : staleOwnerAnswer(project, j) ? 'stale' : 'answer'; } catch { return 'unreadable'; }
}
// An answer is from a PREVIOUS owner only when it carries a stamp (or none) that DIFFERS from the owner of the current ACTIVE binding. Used to decide whether a
// file may be MOVED: a binding that is merely released/revoked/corrupt at this instant proves nothing about who wrote the answer (the worker's check and the
// reply may straddle a release), so such an answer is never quarantined; readers still ignore it (staleOwnerAnswer) until the binding is active again.
export function ownerMismatch(project, a) { return answerValidity(project, a) === 'foreign'; }
// ONE serialized step per answer file (an Inbox lock shared by every process of this project: the reply CLI, the worker's window close, the adapter):
// stale-check + quarantine + publication happen under it, so two concurrent writers can never interleave "check stale / move aside / publish".
export function withAnswerLock(project, file, fn, opts) {
  const key = `answer-${createHash('sha256').update(resolve(file)).digest('hex').slice(0, 32)}`;
  return new Inbox(inboxRootFor(project)).withLock(key, fn, opts);
}
// (caller holds the answer lock) Move the CURRENT contents aside iff they are a previous owner's answer: the file is read, judged and renamed in the same
// critical section, so only the exact stale file is ever moved. Atomic rename; the quarantined copy is kept for the operator.
const staleName = (file, stamp) => `${file}.stale-${Date.now()}-${randomBytes(2).toString('hex')}${stamp ? `.${stamp.inc.slice(0, 8)}-g${stamp.gen}` : ''}`;   // the quarantine copy names the cycle that moved it
function quarantineLocked(file, project, stamp = null) {
  let a; try { a = JSON.parse(readFileSync(file, 'utf-8')); } catch { return false; }   // absent/unreadable/partial: nothing provably stale
  if (!ownerMismatch(project, a)) return false;
  try { renameSync(file, staleName(file, stamp)); fsyncDirSafe(dirname(file)); return true; } catch (e) { return e.code === 'ENOENT'; }
}
// (caller holds BOTH locks) Remove window state (tombstone file, .closed marker) stamped with a cycle OLDER than `rec`: garbage left by an interrupted restart. -> true if anything was removed.
function healStaleWindowLocked(file, rec) {
  if (!rec) return false; let n = 0;
  const m = readJsonFile(closedMarkerOf(file)); if (m && stampStale(m, rec)) { try { unlinkSync(closedMarkerOf(file)); n++; } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  const c = readJsonFile(closingMarkerOf(file)); if (c && stampStale(c, rec)) { try { unlinkSync(closingMarkerOf(file)); n++; } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  const t = readJsonFile(file); if (t && t.tombstone === true && stampStale(t, rec)) { try { unlinkSync(file); n++; } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  if (n) fsyncDirSafe(dirname(file));
  return n > 0;
}
// Move a stale (previous-owner) answer file aside so the CURRENT owner can answer (create-once would otherwise refuse with "already answered").
// `expect` is REQUIRED: it runs inside the answer lock; a falsy result moves nothing. -> true if a stale answer was quarantined.
const needExpect = (f, who) => { if (typeof f !== 'function') throw new TypeError(`${who}: an expect/check function is required (every answer-file writer carries a fence)`); };
export function quarantineStaleAnswer(file, project, expect) { needExpect(expect, 'quarantineStaleAnswer'); return withAnswerLock(project, file, () => (expect() ? quarantineLocked(file, project) : false)); }
// Publish an answer: quarantine a previous owner's stale answer, then create-once, as one step. -> true if this call created it.
// `check` (REQUIRED) runs INSIDE the lock, adjacent to the publish: a falsy result publishes nothing and returns null (refused), so a revoke / delivery restart between the
// caller's own earlier check and this publish cannot be reported ok.
// (TEST/OPERATOR SEAM: answer lock only. NO production caller - the reply CLI goes through BridgeStore.publishAnswer, which takes d-<key> first; a grep test enforces it.)
export function publishAnswerOnceEx(file, project, content, check) {
  needExpect(check, 'publishAnswerOnce');
  return withAnswerLock(project, file, () => {
    if (!check()) return { result: null, durable: true };
    if (answerWindowClosed(file)) return { result: false, durable: true };
    quarantineLocked(file, project);
    const c = createOnceFileEx(file, content); return { result: c.created, durable: c.durable, ...(c.warning ? { warning: c.warning } : {}) };
  });
}
export function publishAnswerOnce(file, project, content, check) { return publishAnswerOnceEx(file, project, content, check).result; }
// The window-closed marker for a message whose answer file cannot be replaced by a tombstone (a stale or unverifiable answer that must not be moved).
export const closedMarkerOf = (file) => `${file}.closed`;
// The pending-close marker (see BridgeStore.markClosing): exists only between a waiter's failed close and the next closer / restart.
export const closingMarkerOf = (file) => `${file}.closing`;
export const closingPending = (file, rec = null) => { if (!existsSync(closingMarkerOf(file))) return false; const m = readJsonFile(closingMarkerOf(file)); return !(m && rec && stampStale(m, rec)); };
// `rec` (optional): the current delivery record - a marker stamped with an older cycle is stale and does not close this record's window.
export const answerWindowClosed = (file, rec = null) => existsSync(closedMarkerOf(file)) && !(rec && stampStale(readJsonFile(closedMarkerOf(file)), rec));
// Is the window closed, answered, or open? THE ONE predicate (adapter readAnswer, bridge skip/monitor/status all use it):
//   closed   = the `.closed` marker exists (nothing under it is ever relayed; the reply CLI refuses); tombstone = the worker closed the window with a tombstone file (reopened by a requeue)
//   answered = no marker and a relayable answer (or an unparseable file: fail safe, never re-point)
//   open     = no marker and no file, or a previous owner's answer that no reader accepts
export function answerStatus(file, project = null, rec = null) {
  if (answerWindowClosed(file, rec)) return 'closed';
  const k = answerKind(file, project, rec);
  return k === 'tombstone' ? 'tombstone' : (k === 'answer' || k === 'unreadable') ? 'answered' : 'open';
}
// I1 - THE ONE window verdict for every consumer that decides "may this session still answer / what do I tell it" (the publisher, the reply CLI's refusal and `read`): one call, the CURRENT delivery
// record, cycle/owner-aware. `ended` = the window is closed / tombstoned / pending-close for THIS cycle; `status` = answerStatus. Never raw file existence, never a raw read of the answer file.
export function windowVerdict(file, project, rec) {
  const status = answerStatus(file, project, rec);
  return { status, ended: status === 'closed' || status === 'tombstone' || closingPending(file, rec) };
}
export const activeOwner = (project) => { const b = project ? bindingDoc(project) : null; return b && !b.corrupt && b.state === 'active' && b.native_ref ? b.native_ref : null; };
// (caller holds the answer lock) Reopen a closed window from a FRESH read. Two independent facts: (1) the file - only a TOMBSTONE is removed; a previous
// owner's provably-stale answer is MOVED to a quarantine copy; a genuine answer or unreadable file is never touched; (2) the closed marker - removed when no
// genuine/unverifiable answer remains under it, OR when the genuine answer under it belongs to the CURRENT active binding's session with a valid epoch (a
// release landed between that answer and the worker's read, the worker closed the window on a stale view, the same session re-attached: its answer is real and
// must be relayed). -> { cleared, markerReleased }
// `dry` = PURE plan (nothing touched): { cleared, markerReleased, open } where `open` = the window WOULD be open afterwards (no genuine/unverifiable answer remains).
function reopenLocked(file, project, dry = false, rec = null) {
  const res = { cleared: false, markerReleased: false, open: false }; let raw = null;
  try { raw = readFileSync(file, 'utf-8'); } catch (e) { if (e.code !== 'ENOENT') return res; }
  let a; let parsed = false; if (raw !== null) { try { a = JSON.parse(raw); parsed = true; } catch {} }
  if (raw !== null && !parsed) return res;
  if (a && a.tombstone === true) { if (!dry) { try { unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; } } res.cleared = true; }
  else if (a) {
    if (!ownerMismatch(project, a)) {
      const ownAnswer = !!bindingDoc(project) && answerValidity(project, a) === 'valid';
      if (ownAnswer && answerWindowClosed(file)) { if (!dry) { try { unlinkSync(closedMarkerOf(file)); } catch (e) { if (e.code !== 'ENOENT') throw e; } } res.markerReleased = true; }
      return res;   // a genuine / unverifiable answer remains: not open
    }
    if (!dry) { renameSync(file, staleName(file, cycleStamp(rec))); fsyncDirSafe(dirname(file)); } res.cleared = true;
  }
  if (answerWindowClosed(file)) { if (!dry) { try { unlinkSync(closedMarkerOf(file)); } catch (e) { if (e.code !== 'ENOENT') throw e; } } res.cleared = true; }
  res.open = true; return res;
}
// -> true if the window was reopened (TEST/OPERATOR SEAM: answer lock only, no production caller - ensureDelivery reopens under both locks)
export function reopenAnswerWindow(file, project, expect) { needExpect(expect, 'reopenAnswerWindow'); return withAnswerLock(project, file, () => { if (!expect()) return false; const r = reopenLocked(file, project); return r.cleared || r.markerReleased; }); }
function fsyncDirSafe(d) { try { dirSync(d); return true; } catch { return false; } }   // after the action happened: a durability warning, never a failure
// Close the answer window (worker). The window-closed fact is ALWAYS recorded, whatever the binding state: a verified previous-owner answer is moved
// aside and the tombstone takes its place; an answer that is stale-looking but NOT provably a previous owner's (binding released/revoked/corrupt at this
// instant) is left alone, and a create-once `<file>.closed` marker records the closure instead - publishAnswerOnce refuses behind it, so a later owner's
// reply is refused with "window closed" and never reported ok-but-unsent. -> true if this call wrote the tombstone; false = a real answer (or a tombstone,
// or the marker) already exists.
// `expect()` (REQUIRED) is judged under the answer lock; the adapter's closure does a FRESH read of the delivery record the waiter waited on: a delivery that was restarted (new cycle), re-owned
// or recreated meanwhile makes this close STALE - nothing is touched and `null` is returned (ensureDelivery restarts under the same lock, so the read is consistent).
// -> true if this call wrote the tombstone; false = a real answer (or a tombstone / the marker) already exists; null = superseded (dropped).
// (TEST/OPERATOR SEAM: answer lock only. NO production caller - the worker's waiter goes through BridgeStore.closeWindow: d-<key> then answer lock, cycle re-validated under both.)
export function closeAnswerWindow(file, project, expect, rec = null) {
  needExpect(expect, 'closeAnswerWindow');
  return withAnswerLock(project, file, () => (expect() ? closeAnswerWindowLocked(file, project, rec) : null));
}
// (caller holds BOTH locks and has validated the cycle) `rec` = the delivery record of that cycle: the tombstone / marker is stamped with its (inc, gen).
function closeAnswerWindowLocked(file, project, rec = null) {
  const stamp = cycleStamp(rec);
  healStaleWindowLocked(file, rec);
  try { unlinkSync(closingMarkerOf(file)); } catch (e) { if (e.code !== 'ENOENT') throw e; }   // this closure IS (or supersedes) the pending close
  quarantineLocked(file, project, stamp);
  if (createOnceFile(file, JSON.stringify({ tombstone: true, closedAt: iso(), ...(stamp || {}) }))) return true;
  // a file is there: either a genuine answer that won the race (it stays, no marker), or one no reader accepts right now (stale/unverifiable)
  let a = null; try { a = JSON.parse(readFileSync(file, 'utf-8')); } catch { /* unreadable: treated as an answer by callers (fail safe) */ return false; }
  if (a && !a.tombstone && staleOwnerAnswer(project, a)) createOnceFile(closedMarkerOf(file), JSON.stringify({ closedAt: iso(), ...(stamp || {}) }));
  return false;
}
// Is the message's ledger record still open (non-terminal)? Unknown/missing record → closed. Unreadable → open (fail safe).
const OPEN_STATES = ['received', 'classified', 'queued', 'leased', 'dispatched', 'started', 'finished', 'reply_queued'];
export function inboxOpen(project, msgId) {
  let raw; try { raw = readFileSync(join(project, '.claude', 'agent', 'a2a', 'inbox', `${msgId}.json`), 'utf-8'); } catch (e) { return e.code === 'ENOENT' ? false : true; }
  try { return OPEN_STATES.includes(JSON.parse(raw).state); } catch { return true; }
}

// ONE publishability rule for a session's answer, shared by the reply CLI (inline publish) and the worker's promotion of a queued answer-request. Judged by the caller INSIDE
// d-<key> and the answer lock on a fresh delivery record (`dNow`). `observed` = what the CLI saw when it was written: { owner, epoch|null, fence:{inc,gen}, reg:{pid,sessionId} }.
// The inbox record must also be NOT terminal/ambiguous: a reply the worker will never consume is refused, not acked (review round 12).
export const INBOX_CLOSED = ['skipped', 'denied', 'review', 'quarantined', 'failed', 'ambiguous', 'needs_approval'];
export function answerPublishable(store, { project, msgId, pubkey, observed }, dNow) {
  const no = (reason) => ({ ok: false, reason });
  const b = bindingDoc(project);
  if (observed.epoch == null) { if (b) return no('binding_appeared'); }
  else {
    if (!b || b.corrupt || b.state !== 'active') return no('binding_not_active');
    if (b.id !== pubkey) return no('binding_identity_mismatch');   // the binding must be THIS identity's (the delivery/registration key is the identity public key)
    if (b.native_ref && b.native_ref !== observed.owner) return no('binding_owner_changed');
    if (b.epoch !== observed.epoch) return no('binding_epoch_changed');
  }
  const reg = store.entryFor(pubkey);
  if (!reg || reg.project !== project || reg.pid !== observed.reg.pid || reg.sessionId !== observed.reg.sessionId || reg.sessionId !== observed.owner) return no('registration_changed');
  if (!dNow || !sameGen(dNow, observed.fence)) return no('delivery_cycle_changed');
  const ev = deliveryOwnerEvidence(dNow); if (b && ev && ev !== observed.owner) return no('delivery_owner_changed');
  let ir = null; try { ir = JSON.parse(readFileSync(join(project, '.claude', 'agent', 'a2a', 'inbox', `${msgId}.json`), 'utf-8')); } catch { return no('inbox_record_unreadable'); }
  if (INBOX_CLOSED.includes(ir.state)) return no(`inbox_${ir.state}`);
  return { ok: true };
}

export function pidAlive(pid) { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

// The session that is running THIS process: Claude Code exports its inbox socket path to hooks and Bash
// commands (CLAUDE_CODE_MESSAGING_SOCKET=…/<pid>.sock). The per-session metadata file (never the .key
// credential beside it) gives the stable sessionId and the current display name.
export function selfSession(env = process.env, pidOverride) {
  let pid = pidOverride;
  if (!pid && env.CLAUDE_CODE_MESSAGING_SOCKET) { const m = /\/(\d+)\.sock$/.exec(env.CLAUDE_CODE_MESSAGING_SOCKET); if (m) pid = Number(m[1]); }
  if (!pid) return null;
  const j = readSessionFile(pid); if (!j || !pidAlive(pid)) return null;
  return { pid, sessionId: j.sessionId, name: j.name, cwd: j.cwd, status: j.status };
}
export function readSessionFile(pid) { try { return JSON.parse(readFileSync(join(sessionsDir(), `${pid}.json`), 'utf-8')); } catch { return null; } }

// Is the registered session still the same live session? (pid reuse is caught by the sessionId check.)
export function liveSession(entry) {
  if (!entry) return { ok: false, reason: 'not_registered' };
  if (!pidAlive(entry.pid)) {
    // ESRCH is ambiguous across PID namespaces (a session in another container/namespace is invisible to kill(0)) and after a crash that left
    // its metadata behind. If the metadata file still names the SAME sessionId and was touched recently, report `uncertain`: callers that could
    // STEAL the registration (register without --takeover) must then refuse; delivery just holds, as for any not-live session.
    const j0 = readSessionFile(entry.pid); let recent = false;
    try { recent = Date.now() - statSync(join(sessionsDir(), `${entry.pid}.json`)).mtimeMs < 120000; } catch {}
    return { ok: false, reason: 'session_not_running', uncertain: !!(j0 && j0.sessionId === entry.sessionId && recent) };
  }
  const j = readSessionFile(entry.pid);
  if (!j) return { ok: false, reason: 'session_metadata_missing' };
  if (j.sessionId !== entry.sessionId) return { ok: false, reason: 'session_replaced' };
  if (!j.name || /[\r\n]/.test(j.name) || j.name.length > 200) return { ok: false, reason: 'session_name_unusable' };
  // Messages are addressed by display name: refuse if another LIVE session shares it (could be the wrong recipient).
  let same = 0; try { for (const f of readdirSync(sessionsDir())) { if (!/^\d+\.json$/.test(f)) continue; try { const o = JSON.parse(readFileSync(join(sessionsDir(), f), 'utf-8')); if (o.name === j.name && pidAlive(o.pid)) same++; } catch {} } } catch {}
  if (same > 1) return { ok: false, reason: 'session_name_not_unique' };
  return { ok: true, name: j.name, status: j.status, sessionId: j.sessionId };
}

// The bridge, courier and children must not inherit the REGISTERING session's identity (its messaging socket/token/session id):
// they would otherwise act as children of that session.
export function cleanEnv(env = process.env) {
  const o = { ...env }; for (const k of Object.keys(o)) if (/^CLAUDE_CODE_(MESSAGING|SESSION|CHILD)/.test(k) || k === 'CLAUDE_PID' || k === 'CLAUDECODE') delete o[k]; return o;
}

export function shellQuote(s) { return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`; }
