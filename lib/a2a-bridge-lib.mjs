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

import { mkdirSync, readFileSync, renameSync, existsSync, readdirSync, statSync, lstatSync, opendirSync, rmSync, openSync, writeSync, fsyncSync, closeSync, constants as FS, linkSync, unlinkSync } from 'node:fs';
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
// Two halves of a create-once publication (createOnceFileEx; the reply CLI's publishSessionAnswer uses them directly to report durability):
// stageFile = write + fsync a private temporary in the target directory's `.staging/` subdirectory; linkStaged = the single create-once link (+ directory fsync of the
// target directory). The caller unlinks the temporary.
// DEBRIS DIRECTORIES (round 21): a temporary is NEVER created next to canonical files. `<dir>/.staging/` holds only staged temporaries and `<dir>/.quarantine/` only
// quarantine copies, so everything in them is debris by construction (the DebrisSweeper needs no name patterns) and the canonical directory holds canonical files only.
// `.staging/` is a subdirectory of the target directory: same filesystem, so link() never crosses one.
const monoNow = () => Number(process.hrtime.bigint() / 1000000n);
export const PRUNE_SCAN_MAX = 2000; export const PRUNE_MAX_ATTEMPTS = 10;
export const STAGING = '.staging'; export const QUARANTINE = '.quarantine';
export const stagingDirOf = (path) => join(dirname(path), STAGING);
export const quarantineDirOf = (path) => join(dirname(path), QUARANTINE);
export function stageFile(path, content, mode = 0o600) {
  const sd = stagingDirOf(path); mkdirSync(sd, { recursive: true, mode: 0o700 });
  // the name carries the target's base name and the writer pid (attribution when debugging only: nothing ever parses it)
  const tmp = join(sd, `${basename(path).replace(/[^0-9A-Za-z_.-]/g, '_')}.${process.pid}.${randomBytes(6).toString('hex')}`);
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
  catch (e) { if (e.code !== 'EEXIST') throw e; return { created: false, durable: true }; }   // the name is taken: create-once refuses (the caller re-judges what is there)
}
export function createOnceFileEx(path, content, mode = 0o600) {
  const tmp = stageFile(path, content, mode);
  try { return linkStaged(tmp, path); } finally { try { unlinkSync(tmp); } catch {} }
}
export function createOnceFile(path, content, mode = 0o600) { return createOnceFileEx(path, content, mode).created; }

export class BridgeStore {
  // `readOnly` (the sandboxed reply CLI): NOTHING is created - a missing root simply reads as "no registry / no delivery" - and any mutation (the lazy lock Inbox) throws.
  constructor(root = bridgeRoot(), { readOnly = false } = {}) {
    this.root = root; this.readOnly = !!readOnly;
    // READ-ONLY (a sandboxed session's `a2a-session.mjs` can read the bridge dir but not write under it): an existing directory is never even mkdir'ed (no write ATTEMPT at
    // all), and the lock/lease Inbox is built LAZILY (only a mutation needs it), so every read path (registry, deliveries, answerStatus) makes no bridge-dir write.
    const mk = (d) => { if (!existsSync(d)) mkdirSync(d, { recursive: true, mode: 0o700 }); };
    this.deliveries = join(root, 'deliveries');
    if (!this.readOnly) { mk(root); mk(this.deliveries); }
    this.regFile = join(root, 'registry.json');
  }
  // ONE guard for every mutation primitive of a read-only store (locks, record writes, sweeps, prune): throws E_READONLY
  assertWritable() { if (this.readOnly) throw Object.assign(new Error('read-only BridgeStore: no lock/lease/mutation'), { code: 'E_READONLY' }); }
  get ib() { this.assertWritable(); if (!this._ib) this._ib = new Inbox(join(this.root, 'state')); return this._ib; }   // reuse its battle-tested lock + lease primitives only

  // ---- registry ----
  registry() { try { const j = JSON.parse(readFileSync(this.regFile, 'utf-8')); return j && typeof j.sessions === 'object' ? j : { version: 1, sessions: {} }; } catch { return { version: 1, sessions: {} }; } }
  mutateRegistry(fn) {
    this.assertWritable();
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
    this.assertWritable();
    const key = this.keyFor(msgId, pubkey); const p = this.dpath(key);
    const owner = activeOwner(project); const rec = { key, msgId, pubkey, project, inc: randomBytes(8).toString('hex'), gen: 1, ...(owner ? { owner } : {}), peer8: String(peer || '').replace(/[^0-9a-f]/g, '').slice(0, 8), kind, state: 'pending', attempts: 0, nextAttemptAt: 0, createdAt: iso(), events: [{ t: iso(), stage: 'pending' }] }; newTok(rec);
    const c = createOnceFileEx(p, JSON.stringify(rec)); return c.created ? { status: 'new', rec, ...(c.durable ? {} : { durable: false, warning: c.warning }) } : { status: 'dup', rec: this.getDelivery(key) };
  }
  // The worker's entry point for (re)dispatching a message, ATOMIC with the pruner, the window close, the heal and other restarts (the reply CLI takes no lock: its create-once link of a cycle-stamped answer is judged by readers). LOCK ORDER (the only one for every mutation of ANSWER-WINDOW state - answer file, marker, tombstone,
  // `.stale` copy, prompt file - and for the restart/close/heal/prune paths): `d-<key>` then the answer lock. EXCEPTIONS, exactly: the bridge's transitions of a delivery record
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
    this.assertWritable();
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
        const healed = healStaleWindowLocked(af, rec);   // window state / a stamped answer of an OLDER cycle (an interrupted earlier restart, a reply that raced it) is garbage under this record: removed first
        const plan = reopenLocked(af, project, true, rec);   // PURE: what reopening would do, nothing touched yet
        const cur = activeOwner(project);
        // ownership evidence of a record: its owner stamp (set when the bridge claimed it for sending), else the session the pointer went to. A record with NEITHER (written
        // before owner stamping) cannot be proven to belong to the current owner: under an active binding it restarts for the current owner (pending: nothing was sent, harmless).
        const ev = deliveryOwnerEvidence(rec);
        const ownerMoved = !!(cur && ev && ev !== cur);
        const ownerUnknown = !!(cur && !ev);
        const failedRetry = rec.state === 'failed' && !/^message_closed/.test(rec.lastError || '');
        if (plan.open && (plan.cleared || ownerMoved || ownerUnknown || failedRetry)) {
          rec = restartCycle(rec, plan.cleared ? 'restarted_after_closed_window' : (ownerMoved || ownerUnknown) ? 'restarted_after_owner_change' : 'reset_by_worker_retry', cur);
          this._write(key, rec);                                   // 1. the new cycle is durable ...
          if (this._afterRestartWrite) this._afterRestartWrite();   // (test seam: crash point between the two steps)
          const info = reopenLocked(af, project, false, rec);      // 2. ... and only then is the old window state removed
          return { status: 'restarted', rec, clearedTombstone: info.cleared };
        }
        reopenLocked(af, project, false, rec);   // no restart: at most a same-owner genuine answer is released from a stale marker (relayed by the worker; nothing to resend)
        return { status: 'dup', rec, clearedTombstone: false, ...(healed ? { healedStaleWindow: true } : {}) };
      });
    });
  }
  // THE ONE LOCK ORDER for every writer of answer-window state: `d-<key>` THEN the answer lock. `fn({ key, af, rec })` runs inside both with `rec` a FRESH read of the delivery
  // record (null if none), so a cycle/owner check made in `fn` cannot be invalidated by a bridge transition (made under d) between the check and the write.
  // Only UNSANDBOXED processes (worker, bridge) call it: the reply CLI takes no lock at all (publishSessionAnswer).
  withBoth({ msgId, pubkey, project }, fn, opts = {}) {
    this.assertWritable();
    const key = this.keyFor(msgId, pubkey); const af = answerFileOf(project, msgId);
    return this.ib.withLock(`d-${key}`, () => withAnswerLock(project, af, () => fn({ key, af, rec: this.getDelivery(key) }), opts.answer), opts.d);
  }
  // Close the answer window (worker waiter). Under BOTH locks: `isClosed()` (adapter closed) and the waiter's CYCLE (inc, gen, owner) are judged on a fresh read, then the tombstone
  // (stamped with that cycle) is written create-once. The reply CLI's create-once link of the answer is the competing writer of the SAME path: whoever links first wins.
  // null = superseded / adapter closed: nothing touched. -> true | false | null (see closeAnswerWindowLocked)
  closeWindow({ msgId, pubkey, project, cycle, isClosed, opts }) {
    this.assertWritable();
    return this.withBoth({ msgId, pubkey, project }, ({ af, rec }) => {
      if (typeof isClosed === 'function' && isClosed()) return null;
      if (!(cycle ? sameCycle(rec, cycle) : rec === null)) return null;
      return closeAnswerWindowLocked(af, project, rec);
    }, opts);
  }
  // HEAL the answer path for the CURRENT cycle (worker waiter poll): under BOTH locks, on a fresh read, remove what provably does not belong to the current delivery cycle - a
  // tombstone / `.closed` marker stamped with an older cycle, an answer STAMPED with another cycle (a reply that raced a restart), a previous owner's answer (foreign) - so the
  // current owner's create-once reply can land. Nothing live is ever touched (windowNeedsHeal is judged again inside the locks). -> true if anything was removed/moved.
  healWindow({ msgId, pubkey, project, opts }) {
    this.assertWritable();
    return this.withBoth({ msgId, pubkey, project }, ({ af, rec }) => {
      if (!windowNeedsHeal(af, project, rec)) return false;
      const a = healStaleWindowLocked(af, rec); const b = quarantineLocked(af, project, cycleStamp(rec), rec);
      return a || b;
    }, opts);
  }
  _write(key, out) { this.assertWritable(); const tmp = `${this.dpath(key)}.tmp.${process.pid}.${randomBytes(3).toString('hex')}`; writeFileDurable(tmp, JSON.stringify(out)); renameSync(tmp, this.dpath(key)); this._dirSync(dirname(this.dpath(key))); }
  // fsync of a directory AFTER the rename already happened: a failure is a durability warning (counted here), never a failed write the caller would retry
  _dirSync(d) { if (!fsyncDirSafe(d)) this.durabilityWarnings = (this.durabilityWarnings || 0) + 1; }
  // TTL pruning of finished deliveries (and the stored prompt/answer files of their messages).
  //  * age is measured from the LAST ACTIVITY (delivered/failed/reset), not creation: a recently retried old record is not old
  //  * the decision is re-made UNDER the delivery lock from a fresh read: a worker retry (ensureDelivery/reset) holds the same lock
  //  * the delivery record is the create-once dedup guard of the message: it (and the prompt/answer) is kept until the INBOX record is
  //    terminal too - an open (queued/dispatched/started/finished/...) message may still be retried or answered
  //  * BOUNDED: one pass lists at most PRUNE_SCAN_MAX record NAMES (readdir, nothing parsed), starting at a rotating offset so successive passes cover the whole
  //    directory (nothing is hidden by a cap), orders that window oldest-first by mtime, and checks the deadline BEFORE every stat/read/lock. It never lists the
  //    answers or prompts directories: it removes the message's CANONICAL files by exact name (prompt, answer or tombstone, closed marker). Quarantine copies and
  //    staged temporaries live in the debris directories and are collected by the worker's DebrisSweeper, not here.
  //  * the record is deleted ONLY IF every removal succeeded (or ENOENT). Otherwise the record is kept with `pruneAttempts`/`pruneError` and retried by later
  //    passes; the first failure is reported (pruneInfo.failed). After PRUNE_MAX_ATTEMPTS failed passes the leftovers are MOVED (rename, same filesystem) into
  //    `session-answers/.quarantine/` where the DebrisSweeper collects them, and the record is deleted (pruneInfo.quarantined; a leftover that cannot even be moved is
  //    reported in pruneInfo.abandoned). A failing unlink of the delivery record itself is reported too (pruneInfo.failed, `record:`).
  prune(ttlDays, { budgetMs = 3000 } = {}) {
    this.assertWritable();
    const cutoff = Date.now() - ttlDays * 86400000; let n = 0; const t0 = monoNow(); const over = () => monoNow() - t0 > budgetMs;
    this.pruneInfo = { failed: [], quarantined: [], abandoned: [], truncated: false };
    let names = []; try { names = readdirSync(this.deliveries).filter((x) => x.endsWith('.json')); } catch { return 0; }
    const start = names.length ? (this._pruneAt || 0) % names.length : 0; const window = names.slice(start, start + PRUNE_SCAN_MAX);
    if (window.length < PRUNE_SCAN_MAX && start > 0) window.push(...names.slice(0, Math.min(start, PRUNE_SCAN_MAX - window.length)));
    this._pruneAt = start + window.length;
    const aged = []; for (const nm of window) { if (over()) { this.pruneInfo.truncated = true; break; } try { aged.push([statSync(join(this.deliveries, nm)).mtimeMs, nm]); } catch {} }
    aged.sort((a, b) => a[0] - b[0]);
    for (const [, nm] of aged) {
      if (over()) { this.pruneInfo.truncated = true; break; }
      const snap = readJsonFile(join(this.deliveries, nm)); if (!snap || !(snap.state === 'delivered' || snap.state === 'failed') || lastActivityMs(snap) >= cutoff) continue;
      try {
        n += this.ib.withLock(`d-${snap.key}`, () => withAnswerLock(snap.project, answerFileOf(snap.project, snap.msgId), () => {
          // the decision is re-made inside BOTH locks (d-<key> then the answer lock - the order ensureDelivery uses) from a fresh read, and only for the SAME incarnation we
          // listed: a recreated record is a different delivery and is never deleted by an old snapshot. Prompt/answer/marker writers all hold the answer lock, so none can
          // interleave with these deletions. Files first, the record LAST, and only when every file is gone.
          const d = this.getDelivery(snap.key); if (!d || (d.inc || null) !== (snap.inc || null) || genOf(d) !== genOf(snap) || !(d.state === 'delivered' || d.state === 'failed')) return 0;
          if (lastActivityMs(d) >= cutoff) return 0;
          if (inboxOpen(d.project, d.msgId)) return 0;
          const af = answerFileOf(d.project, d.msgId); const files = [promptFileOf(d.project, d.msgId), af, closedMarkerOf(af)];
          const left = []; let err = null;
          for (const f of files) { try { unlinkSync(f); } catch (e) { if (e.code !== 'ENOENT') { left.push(f); err = err || e.code || 'EIO'; } } }
          const tag = d.msgId.slice(0, 20);
          if (left.length) {
            const attempts = (Number.isInteger(d.pruneAttempts) ? d.pruneAttempts : 0) + 1;
            if (attempts < PRUNE_MAX_ATTEMPTS) {
              if (attempts === 1) this.pruneInfo.failed.push(`${tag}:${err}`);   // reported ONCE; later passes retry silently
              this._write(d.key, { ...d, pruneAttempts: attempts, pruneError: err }); return 0;
            }
            // give up removing in place: move the leftovers into the debris directory (collected by the DebrisSweeper), then drop the record
            const q = quarantineDirOf(af); let moved = 0;
            for (const f of left) { try { mkdirSync(q, { recursive: true, mode: 0o700 }); renameSync(f, join(q, `pruned-${basename(f)}-${randomBytes(3).toString('hex')}`)); fsyncDirSafe(dirname(f)); moved++; } catch (e) { if (e.code !== 'ENOENT') this.pruneInfo.abandoned.push(`${tag}:${basename(f)}:${e.code || 'EIO'}`); } }
            if (moved) { fsyncDirSafe(q); this.pruneInfo.quarantined.push(`${tag}:${moved}`); }
          }
          try { unlinkSync(this.dpath(d.key)); } catch (e) { if (e.code === 'ENOENT') return 0; this.pruneInfo.failed.push(`${tag}:record:${e.code || 'EIO'}`); return 0; }
          this._dirSync(this.deliveries); return 1;
        }, { timeoutMs: 2000 }), { timeoutMs: 2000 });
      } catch { /* lock busy: someone is working on this record - leave it for the next pass */ }
    }
    return n;
  }
  // COMPARE-AND-SET: every writer that acted on an OBSERVATION made before taking the lock (a bridge pass, a courier that returned after a restart, a monitor
  // snapshot) goes through here. `expect(r)` is judged on a fresh read INSIDE the delivery lock - normally (generation, state, owner) - and a failing check drops
  // the write (nothing is touched). -> { applied, rec }
  casDelivery(key, expect, fn) {
    this.assertWritable();
    return this.ib.withLock(`d-${key}`, () => {
      const r = this.getDelivery(key); if (!r || !expect(r)) return { applied: false, rec: r };
      const out = fn(r) || r; ensureInc(out); this._write(key, out); return { applied: true, rec: out };
    });
  }
  // UNFENCED read-modify-write: test/operator seam ONLY (no production path calls it; every production writer goes through casDelivery with an attempt/cycle fence).
  updateDelivery(key, fn) {
    this.assertWritable();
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
export const MAX_REPLY = 16000;                       // the reply CLI truncates a session's text to this (+ the "[truncated]" marker)
export const promptFileOf = (project, msgId) => join(project, '.claude', 'agent', 'a2a', 'session-prompts', `${msgId}.txt`);
export const answerFileOf = (project, msgId) => join(project, '.claude', 'agent', 'a2a', 'session-answers', `${msgId}.json`);
// ONE shared answer-validity rule (readAnswer, answerStatus, reconcile, bridge, quarantine, marker release, heal and the reply CLI's post-publication check all use it).
// `rec` = the CURRENT delivery record (null = no record). Pass `undefined` ONLY from a caller that has no cycle context (test/operator seams): a STAMPED answer is then 'unverifiable'.
//   * CYCLE STAMP (review round 16): an answer published by the lock-free reply CLI carries `cycle: { inc, gen, tok, owner }` = the delivery cycle it observed. It belongs to that
//     cycle ONLY: if `rec` is not the same (inc, gen) - or its owner evidence names another session than the answer's writer - the answer is 'stale' FOREVER (gen is monotonic, inc is
//     random per incarnation): never relayed, and removable by a both-lock writer (healStaleWindowLocked). `tok` is informational only: a pointer re-sent within the cycle (class
//     fallback, recovery) must not invalidate an answer to the earlier pointer.
//   * IDENTITY: under a binding an answer is 'valid' only if written by the CURRENT active owner with a sane epoch: unstamped (main-era) answers 1 <= epoch <= binding epoch (unchanged);
//     STAMPED answers epoch === binding epoch exactly (a release/attach ends the in-flight answers of the old epoch, like it ends the session's access).
//     'foreign' (provably not this owner's, binding active) may be quarantined; 'unverifiable' (binding released/revoked/corrupt) is ignored by readers and never moved.
// No binding at all (legacy project) -> 'valid' (after the cycle check).
// Review round 17: the answer ALWAYS carries its writer (`owner`), and BOTH the writer and the owner evidence the writer observed (`cycle.owner`) must still be the current delivery owner
// evidence (a re-registration that changes the delivery's session without an (inc, gen) change ends the answer) - in binding AND legacy projects.
export const answerStampMatches = (a, rec) => {
  if (!rec || !sameGen(rec, a.cycle)) return false; const ev = deliveryOwnerEvidence(rec);
  if (a.owner && ev && ev !== a.owner) return false;
  if (a.cycle.owner && ev !== a.cycle.owner) return false;
  return true;
};
const stampedAnswer = (a) => !!(a && !a.tombstone && a.cycle && typeof a.cycle === 'object' && !Array.isArray(a.cycle));
export function answerValidity(project, a, rec) {
  if (!a || a.tombstone) return 'valid';
  const stamped = stampedAnswer(a);
  if (stamped) { if (rec === undefined) return 'unverifiable'; if (!answerStampMatches(a, rec)) return 'stale'; }
  if (!project) return 'valid';
  const b = bindingDoc(project); if (!b) return 'valid';
  if (b.corrupt || b.state !== 'active') return 'unverifiable';
  if (!a.owner || (b.native_ref && a.owner !== b.native_ref)) return 'foreign';
  if (!Number.isInteger(a.epoch) || a.epoch < 1 || a.epoch > b.epoch) return 'foreign';
  if (stamped && a.epoch !== b.epoch) return 'foreign';
  return 'valid';
}
export function staleOwnerAnswer(project, a, rec) { return answerValidity(project, a, rec) !== 'valid'; }
// Describes the FILE CONTENTS only (the window-closed marker is a separate fact: answerWindowClosed). 'none' | 'answer' | 'tombstone' | 'stale' | 'unreadable' (exists but not parseable:
// treated as an answer by callers - fail safe, never re-point). `rec`: the CURRENT delivery record - a tombstone stamped with an older cycle does not exist for it ('none'), an answer
// stamped with another cycle or written by a previous owner is 'stale' (answerValidity).
// ONE READ, ONE DECISION (review round 17): answerRead reads the file ONCE and returns the kind AND the parsed object that kind was decided on, so no caller re-reads the path after
// validating it (a second read could return different bytes). `answer` is set only for kind 'answer'.
export function answerRead(file, project = null, rec = undefined) {
  let raw; try { raw = readFileSync(file, 'utf-8'); } catch (e) { return { kind: e.code === 'ENOENT' ? 'none' : 'unreadable' }; }
  let j; try { j = JSON.parse(raw); } catch { return { kind: 'unreadable' }; }
  if (j && j.tombstone === true) return { kind: stampStale(j, rec) ? 'none' : 'tombstone' };
  return staleOwnerAnswer(project, j, rec) ? { kind: 'stale' } : { kind: 'answer', answer: j };
}
export const answerKind = (file, project = null, rec = undefined) => answerRead(file, project, rec).kind;
// May this answer file be MOVED aside by a both-lock writer? Only when it is PROVABLY not live: a previous owner's ('foreign', binding active) or another cycle's ('stale': stamp
// mismatch with the fresh record). A binding that is merely released/revoked/corrupt proves nothing about who wrote an unstamped answer: never moved (readers ignore it meanwhile).
export function answerMovable(project, a, rec) { const v = answerValidity(project, a, rec); return v === 'foreign' || v === 'stale'; }
export function ownerMismatch(project, a, rec) { return answerValidity(project, a, rec) === 'foreign'; }
// ONE serialized step per answer file (an Inbox lock of the project, shared by the worker-side writers: window close, heal, restart, prune). The reply CLI never takes it.
export function withAnswerLock(project, file, fn, opts) {
  const key = `answer-${createHash('sha256').update(resolve(file)).digest('hex').slice(0, 32)}`;
  return new Inbox(inboxRootFor(project)).withLock(key, fn, opts);
}
// (caller holds the answer lock) Move the CURRENT contents aside iff they are provably not live (answerMovable): the file is read, judged and renamed in the same critical section.
// Atomic rename; the quarantined copy is kept for the operator.
// The quarantine copy lives in `<answers>/.quarantine/` (debris by construction, collected by the DebrisSweeper) and names the message and the cycle that moved it.
const staleName = (file, stamp) => { const q = quarantineDirOf(file); mkdirSync(q, { recursive: true, mode: 0o700 }); return join(q, `${basename(file)}.stale-${Date.now()}-${randomBytes(2).toString('hex')}${stamp ? `.${stamp.inc.slice(0, 8)}-g${stamp.gen}` : ''}`); };
// rename into the quarantine directory, then make both directory entries durable (warnings only: the move happened)
function moveToQuarantine(file, stamp) { const to = staleName(file, stamp); renameSync(file, to); fsyncDirSafe(dirname(file)); fsyncDirSafe(dirname(to)); }
function quarantineLocked(file, project, stamp = null, rec = undefined) {
  let a; try { a = JSON.parse(readFileSync(file, 'utf-8')); } catch { return false; }   // absent/unreadable: nothing provably stale
  if (!a || a.tombstone || !answerMovable(project, a, rec)) return false;
  try { moveToQuarantine(file, stamp); return true; } catch (e) { return e.code === 'ENOENT'; }
}
// (caller holds BOTH locks) Remove window state (tombstone file, .closed marker) stamped with a cycle OLDER than `rec` - garbage left by an interrupted restart - and move aside an
// answer STAMPED with another cycle than `rec` (a reply that raced a restart: it can never be relayed and must not block the current owner's create-once reply). -> true if anything moved.
function healStaleWindowLocked(file, rec) {
  if (!rec) return false; let n = 0;
  const m = readJsonFile(closedMarkerOf(file)); if (m && stampStale(m, rec)) { try { unlinkSync(closedMarkerOf(file)); n++; } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  const t = readJsonFile(file);
  if (t && t.tombstone === true && stampStale(t, rec)) { try { unlinkSync(file); n++; } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  else if (stampedAnswer(t) && !answerStampMatches(t, rec)) { try { moveToQuarantine(file, cycleStamp(rec)); n++; } catch (e) { if (e.code !== 'ENOENT') throw e; } }
  if (n) fsyncDirSafe(dirname(file));
  return n > 0;
}
// READ-ONLY: does the answer path hold something a both-lock writer should remove for the CURRENT cycle `rec` (BridgeStore.healWindow judges it again inside the locks)?
export function windowNeedsHeal(file, project, rec) {
  if (!rec) return false;
  const m = readJsonFile(closedMarkerOf(file)); if (m && stampStale(m, rec)) return true;
  const t = readJsonFile(file); if (!t || typeof t !== 'object') return false;
  return t.tombstone === true ? stampStale(t, rec) : answerMovable(project, t, rec);
}
// ---- DEBRIS (round 21 design) ----
// Debris = staged temporaries (`<dir>/.staging/`) and quarantine copies (`<answers>/.quarantine/`). Those directories hold NOTHING else, so every entry is debris by
// construction: no name pattern is ever matched, no canonical file can be mistaken for debris, and a capped listing cannot hide anything permanently (each listed entry is
// eventually removed, which makes room for the next ones).
// REMOVAL RULE (immune to wall-clock steps): an entry is removed only when THIS process has observed it unchanged (same name, size and mtimeMs) in sweeps at least
// `debrisTtlMs()` (floor 10 minutes) apart on a MONOTONIC clock. A re-touched or replaced file has a new signature and restarts its clock. A wall-clock step forward or
// backward changes neither the monotonic clock nor the file's signature, so it can never accelerate a removal. The only wall-clock rule is an absolute bound for files
// that ALREADY EXISTED when this process first swept (a restarted worker has an empty map): such a file whose mtime is more than 24 h old is removed when a LATER sweep
// observes it unchanged too. A file first seen after the first sweep is never judged by wall time.
// RESTART: the observation map is in memory; a restarted worker starts it again, so removal then needs two sweeps >= TTL apart (or the 24 h bound for pre-existing files).
// RESIDUAL: a publisher stalled for more than the TTL between staging and linking can lose its staged file; it restages (3 stagings in total) and only if all three are
// lost does the reply CLI exit 1 with nothing published.
export const DEBRIS_TTL_FLOOR_MS = 600000;            // whatever A2A_ANSWER_DEBRIS_TTL_MS says, nothing is removed before 10 minutes of observed (monotonic) time
export const debrisTtlMs = () => { const v = process.env.A2A_ANSWER_DEBRIS_TTL_MS; const n = v !== undefined && v !== '' && Number(v) >= 0 ? Number(v) : 3600000; return Math.max(n, DEBRIS_TTL_FLOOR_MS); };
export const DEBRIS_ABS_MS = 86400000;                // absolute bound (wall clock) for files that pre-date this process's first sweep
export const DEBRIS_LIST_MAX = 500; export const DEBRIS_DELETE_MAX = 50;
// the debris directories of one project: answers staging + quarantine, prompts staging
export const debrisDirsOf = (answersDir, promptsDir) => [join(answersDir, STAGING), join(answersDir, QUARANTINE), ...(promptsDir ? [join(promptsDir, STAGING)] : [])];
const monoMs = monoNow;
// list at most `max` names of `dir` in readdir order WITHOUT reading the whole directory (opendir + bounded reads)
export function listDirCapped(dir, max) {
  let d; try { d = opendirSync(dir); } catch { return []; }
  const out = []; try { let e; while (out.length < max && (e = d.readSync()) !== null) out.push(e.name); } catch { /* unreadable mid-way: what we have */ } finally { try { d.closeSync(); } catch {} }
  return out;
}
// One tracker per process (the worker's session adapter owns one). `mono` / `wall` / `list` are injectable (tests: controllable monotonic source, fake wall clock, spied listing).
export class DebrisSweeper {
  constructor({ mono = monoMs, wall = Date.now, list = listDirCapped, ttlMs = debrisTtlMs } = {}) { this.mono = mono; this.wall = wall; this.list = list; this.ttlMs = ttlMs; this.seen = new Map(); this.sweeps = 0; }
  // -> number removed. Lists only the given debris directories (each capped at DEBRIS_LIST_MAX entries), removes at most DEBRIS_DELETE_MAX files per call, never throws.
  sweep(dirs, { budgetMs = 2000 } = {}) {
    const ttl = Math.max(typeof this.ttlMs === 'function' ? this.ttlMs() : this.ttlMs, DEBRIS_TTL_FLOOR_MS); const first = this.sweeps === 0; this.sweeps++;
    const t0 = this.mono(); let n = 0; const listed = new Set();
    for (const dir of dirs) {
      let removed = 0; let names = []; try { names = this.list(dir, DEBRIS_LIST_MAX) || []; } catch { names = []; }
      for (const nm of names.slice(0, DEBRIS_LIST_MAX)) {
        const id = `${dir}/${nm}`; listed.add(id);
        if (n >= DEBRIS_DELETE_MAX || this.mono() - t0 > budgetMs) continue;   // over budget: still remembered as listed (its observation stands), judged next sweep
        let st; try { st = lstatSync(join(dir, nm)); } catch { continue; }
        const sig = `${st.size}:${st.mtimeMs}`; const now = this.mono(); const o = this.seen.get(id);
        if (!o || o.sig !== sig) { this.seen.set(id, { sig, at: now, preexisting: first }); continue; }   // first sighting (or changed): the clock (re)starts
        const observed = now - o.at >= ttl; const ancient = o.preexisting && this.wall() - st.mtimeMs > DEBRIS_ABS_MS;
        if (!observed && !ancient) continue;
        try { if (st.isDirectory()) rmSync(join(dir, nm), { recursive: true, force: true }); else unlinkSync(join(dir, nm)); this.seen.delete(id); n++; removed++; }
        catch { /* not removable now: retried next sweep (the observation stands) */ }
      }
      if (removed) fsyncDirSafe(dir);
    }
    // forget names no longer listed (vanished/removed): the map stays bounded by DEBRIS_LIST_MAX per directory
    for (const id of [...this.seen.keys()]) if (!listed.has(id)) this.seen.delete(id);
    return n;
  }
}
// ONE-TIME MIGRATION (worker startup): main-era / earlier-round debris in the CANONICAL directories, recognised ONLY by the exact generated names (anchored regexes),
// is MOVED into the debris directories (`.tmp.*` -> `.staging/`, `.stale-*` -> `.quarantine/`) where the observation rule above collects it. A move never deletes text, and a
// live old-version publisher whose temp is moved simply restages. Bounded: at most LEGACY_SCAN_MAX entries listed and LEGACY_MOVE_MAX moved within `budgetMs`; it runs on
// every worker start, so a larger backlog is finished over restarts. -> number moved
export const LEGACY_TMP_RE = [/^\.tmp\.[0-9A-Za-z_-]+\.\d+\.\d+\.[0-9a-f]{12}$/, /^\.tmp\.\d+\.[0-9a-f]{12}$/];
export const LEGACY_STALE_RE = /^[0-9a-f]{64}\.json\.stale-\d{13}-[0-9a-f]{4}(\.[0-9a-f]{8}-g\d+)?$/;
export const LEGACY_SCAN_MAX = 20000; export const LEGACY_MOVE_MAX = 500;
export function migrateLegacyDebris(answersDir, promptsDir, { budgetMs = 1000, list = listDirCapped } = {}) {
  const t0 = monoMs(); let n = 0;
  for (const [dir, stale] of [[answersDir, true], ...(promptsDir ? [[promptsDir, false]] : [])]) {
    for (const nm of list(dir, LEGACY_SCAN_MAX)) {
      if (n >= LEGACY_MOVE_MAX || monoMs() - t0 > budgetMs) return n;
      const sub = LEGACY_TMP_RE.some((r) => r.test(nm)) ? STAGING : stale && LEGACY_STALE_RE.test(nm) ? QUARANTINE : null; if (!sub) continue;
      try { mkdirSync(join(dir, sub), { recursive: true, mode: 0o700 }); renameSync(join(dir, nm), join(dir, sub, nm)); fsyncDirSafe(dir); fsyncDirSafe(join(dir, sub)); n++; } catch { /* gone or not movable: left alone */ }
    }
  }
  return n;
}
// Move a stale (previous-owner) answer file aside so the CURRENT owner can answer (create-once would otherwise refuse with "already answered").
// `expect` is REQUIRED: it runs inside the answer lock; a falsy result moves nothing. -> true if a stale answer was quarantined. (TEST/OPERATOR SEAM)
const needExpect = (f, who) => { if (typeof f !== 'function') throw new TypeError(`${who}: an expect/check function is required (every answer-file writer carries a fence)`); };
export function quarantineStaleAnswer(file, project, expect) { needExpect(expect, 'quarantineStaleAnswer'); return withAnswerLock(project, file, () => (expect() ? quarantineLocked(file, project) : false)); }
// Publish an answer under the answer lock: quarantine a previous owner's stale answer, then create-once. -> true if this call created it.
// (TEST/OPERATOR SEAM: answer lock only. NO production caller - the reply CLI publishes lock-free through publishSessionAnswer; a grep test enforces it.)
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
// `rec` (optional): the current delivery record - a marker stamped with an older cycle is stale and does not close this record's window.
export const answerWindowClosed = (file, rec = null) => existsSync(closedMarkerOf(file)) && !(rec && stampStale(readJsonFile(closedMarkerOf(file)), rec));
// Is the window closed, answered, or open? THE ONE predicate (adapter readAnswer, bridge skip/monitor/status all use it):
//   closed   = the `.closed` marker exists (nothing under it is ever relayed; the reply CLI refuses); tombstone = the worker closed the window with a tombstone file (reopened by a requeue)
//   answered = no marker and a relayable answer for THIS cycle (or an unparseable file: fail safe, never re-point)
//   open     = no marker and no file, or something no reader accepts for this cycle (a previous owner's / another cycle's answer, an older cycle's tombstone)
// answerStatusRead -> { status, answer }: `answer` is the object the 'answered' decision was made on (absent for an unparseable file).
export function answerStatusRead(file, project = null, rec = undefined) {
  if (answerWindowClosed(file, rec)) return { status: 'closed' };
  const r = answerRead(file, project, rec);
  return r.kind === 'tombstone' ? { status: 'tombstone' } : r.kind === 'answer' ? { status: 'answered', answer: r.answer } : r.kind === 'unreadable' ? { status: 'answered' } : { status: 'open' };
}
export const answerStatus = (file, project = null, rec = undefined) => answerStatusRead(file, project, rec).status;
// I1 - THE ONE window verdict for every consumer that decides "may this session still answer / what do I tell it" (the reply CLI and `read`): one call, the CURRENT delivery record,
// cycle/owner-aware. `ended` = the window is closed / tombstoned for THIS cycle; `status` = answerStatus. Never raw file existence, never a raw read of the answer file.
export function windowVerdict(file, project, rec) {
  const status = answerStatus(file, project, rec);
  return { status, ended: status === 'closed' || status === 'tombstone' };
}
export const activeOwner = (project) => { const b = project ? bindingDoc(project) : null; return b && !b.corrupt && b.state === 'active' && b.native_ref ? b.native_ref : null; };
// (caller holds the answer lock) Reopen a closed window from a FRESH read. Two independent facts: (1) the file - only a TOMBSTONE is removed; a provably-not-live answer (previous owner /
// another cycle: answerMovable) is MOVED to a quarantine copy; a genuine answer or unreadable file is never touched; (2) the closed marker - removed when no
// genuine/unverifiable answer remains under it, OR when the genuine answer under it belongs to the CURRENT active binding's session with a valid epoch (a
// release landed between that answer and the worker's read, the worker closed the window on a stale view, the same session re-attached: its answer is real and
// must be relayed - for an UNSTAMPED answer; a stamped one of the old epoch is foreign). -> { cleared, markerReleased }
// `dry` = PURE plan (nothing touched): { cleared, markerReleased, open } where `open` = the window WOULD be open afterwards (no genuine/unverifiable answer remains).
function reopenLocked(file, project, dry = false, rec = undefined) {
  const res = { cleared: false, markerReleased: false, open: false }; let raw = null;
  try { raw = readFileSync(file, 'utf-8'); } catch (e) { if (e.code !== 'ENOENT') return res; }
  let a; let parsed = false; if (raw !== null) { try { a = JSON.parse(raw); parsed = true; } catch {} }
  if (raw !== null && !parsed) return res;
  if (a && a.tombstone === true) { if (!dry) { try { unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; } } res.cleared = true; }
  else if (a) {
    if (!answerMovable(project, a, rec)) {
      const ownAnswer = !!bindingDoc(project) && answerValidity(project, a, rec) === 'valid';
      if (ownAnswer && answerWindowClosed(file)) { if (!dry) { try { unlinkSync(closedMarkerOf(file)); } catch (e) { if (e.code !== 'ENOENT') throw e; } } res.markerReleased = true; }
      return res;   // a genuine / unverifiable answer remains: not open
    }
    if (!dry) moveToQuarantine(file, cycleStamp(rec)); res.cleared = true;
  }
  if (answerWindowClosed(file)) { if (!dry) { try { unlinkSync(closedMarkerOf(file)); } catch (e) { if (e.code !== 'ENOENT') throw e; } } res.cleared = true; }
  res.open = true; return res;
}
// -> true if the window was reopened (TEST/OPERATOR SEAM: answer lock only, no production caller - ensureDelivery reopens under both locks)
export function reopenAnswerWindow(file, project, expect) { needExpect(expect, 'reopenAnswerWindow'); return withAnswerLock(project, file, () => { if (!expect()) return false; const r = reopenLocked(file, project); return r.cleared || r.markerReleased; }); }
function fsyncDirSafe(d) { try { dirSync(d); return true; } catch { return false; } }   // after the action happened: a durability warning, never a failure
// Close the answer window (worker). The window-closed fact is ALWAYS recorded, whatever the binding state: a provably-not-live answer (previous owner / another cycle) is moved
// aside and the tombstone takes its place; an answer that is stale-looking but NOT provably so (binding released/revoked/corrupt at this instant) is left alone, and a create-once
// `<file>.closed` marker records the closure instead - the reply CLI refuses behind it (windowVerdict: closed).
// The tombstone is written CREATE-ONCE: if the reply CLI linked its answer first, the tombstone is refused and the answer (valid for this cycle) is relayed by the waiter.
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
  quarantineLocked(file, project, stamp, rec);
  if (createOnceFile(file, JSON.stringify({ tombstone: true, closedAt: iso(), ...(stamp || {}) }))) return true;
  // a file is there: either a genuine answer that won the race (it stays, no marker), or one no reader accepts right now (unverifiable)
  let a = null; try { a = JSON.parse(readFileSync(file, 'utf-8')); } catch { /* unreadable: treated as an answer by callers (fail safe) */ return false; }
  if (a && !a.tombstone && staleOwnerAnswer(project, a, rec)) createOnceFile(closedMarkerOf(file), JSON.stringify({ closedAt: iso(), ...(stamp || {}) }));
  return false;
}
// Is the message's ledger record still open (non-terminal)? Unknown/missing record → closed. Unreadable → open (fail safe).
const OPEN_STATES = ['received', 'classified', 'queued', 'leased', 'dispatched', 'started', 'finished', 'reply_queued'];
export function inboxOpen(project, msgId) {
  let raw; try { raw = readFileSync(join(project, '.claude', 'agent', 'a2a', 'inbox', `${msgId}.json`), 'utf-8'); } catch (e) { return e.code === 'ENOENT' ? false : true; }
  try { return OPEN_STATES.includes(JSON.parse(raw).state); } catch { return true; }
}

// ONE publishability rule for a session's answer (reply CLI), judged on ONE fresh snapshot of the delivery record (`dNow`), read-only. `observed` = what the CLI saw before its (possibly
// slow) stdin read: { owner, epoch|null, fence:{inc,gen}, reg:{pid,sessionId} }. The inbox record must also be NOT terminal/ambiguous: a reply the worker will never consume is refused.
const CONSUMED = ['finished', 'reply_queued', 'replied'];   // inbox states that prove the worker already took the answer
export const INBOX_CLOSED = ['skipped', 'denied', 'review', 'quarantined', 'failed', 'ambiguous', 'needs_approval'];
const INBOX_OPEN = ['queued', 'leased', 'dispatched', 'started'];   // affirmative "the worker has not taken the answer yet and will": the only evidence (besides consumption) for exit 0
const inboxRecord = (project, msgId) => { try { const j = JSON.parse(readFileSync(join(project, '.claude', 'agent', 'a2a', 'inbox', `${msgId}.json`), 'utf-8')); return j && typeof j === 'object' ? j : null; } catch { return null; } };
const inboxState = (project, msgId) => { const j = inboxRecord(project, msgId); return j && typeof j.state === 'string' ? j.state : null; };
// the worker records sha256(answer text)[:12] on the `finished` event: consumption evidence is only evidence for THIS answer when it matches
const answerSha12 = (text) => createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 12);
// Consumption evidence = the LAST `finished` event AFTER the LAST `rewind:*` event (an operator requeue starts a new attempt: what an earlier attempt consumed is history), recorded by the
// worker's single markConsumed (answerSha + the delivery cycle {inc, gen} the answer belonged to). -> { sha, cycle|null } | null
export const consumedEvidence = (rec) => {
  const ev = rec && Array.isArray(rec.events) ? rec.events : []; let from = 0; for (let i = ev.length - 1; i >= 0; i--) if (ev[i] && typeof ev[i].stage === 'string' && ev[i].stage.startsWith('rewind:')) { from = i + 1; break; }
  for (let i = ev.length - 1; i >= from; i--) { const e = ev[i]; if (e && e.stage === 'finished' && typeof e.answerSha === 'string') return { sha: e.answerSha, cycle: e.cycle && typeof e.cycle === 'object' ? e.cycle : null }; }
  return null;
};
// Does the inbox record prove that the worker consumed exactly THIS answer? `doc` = the answer document the PUBLISHER wrote. The text hash must match, AND when the document is
// STAMPED (doc.cycle) the evidence must carry the SAME (inc, gen): evidence without a cycle (an unstamped answer, or an older worker) is not evidence for a stamped answer.
// An unstamped document (main-era publisher) binds by hash only. (The evidence is the cycle of the answer the worker actually read, not the publisher's later view of the record.)
export const consumedAnswerMatches = (ir, doc) => {
  const e = consumedEvidence(ir); if (!e || !doc || e.sha !== answerSha12(doc.text)) return false;
  if (doc.cycle && typeof doc.cycle === 'object') return !!(e.cycle && e.cycle.inc === doc.cycle.inc && e.cycle.gen === doc.cycle.gen);
  return true;
};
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
  const ev = deliveryOwnerEvidence(dNow); if (ev && ev !== observed.owner) return no('delivery_owner_changed');   // binding or legacy project alike
  const st = inboxState(project, msgId); if (st === null) return no('inbox_record_unreadable');
  if (INBOX_CLOSED.includes(st)) return no(`inbox_${st}`);
  return { ok: true };
}

// THE REPLY PUBLISHER (review round 16). Runs in the SANDBOXED session's CLI: it takes NO lock and writes NOTHING outside the project. Reads (read-only): binding, registry, delivery
// record, inbox. On ONE snapshot of the delivery record it applies answerPublishable + windowVerdict, then publishes ONE create-once answer file (a staged 0600 temp file in session-answers/.staging,
// link()ed into place in the answers directory) STAMPED with the observed (owner, epoch) and the snapshot's cycle (inc, gen, tok, owner evidence).
//   * create-once on the answer path IS the mutual exclusion with the worker's tombstone (closeWindow): whoever links first wins. EEXIST -> re-judged on a fresh snapshot:
//     ended (closed/tombstone for this cycle) -> 'ended', a valid answer for this cycle -> 'answered'. An occupant that is provably NOT live for this cycle (an older cycle's
//     tombstone, another cycle's or a previous owner's answer) is removed ONLY by the worker (BridgeStore.healWindow, both locks; its answer wait polls it): the CLI waits up to
//     `waitMs` for that and retries, else 'busy' (nothing recorded). The CLI never removes or renames anything.
//   * after a successful link the SAME reader predicate (answerValidity against a FRESH delivery record) + the inbox state are re-checked. A failing check is 'uncertain', never
//     "will not be sent": the worker may have consumed the answer already, or a terminal inbox may be requeued later. The publisher must NOT resend (create-once refuses anyway).
// A record without `inc` (main-era) is not stamped: the answer keeps the main-era rules (owner/epoch only).
// -> { status: 'published'|'uncertain'|'ended'|'answered'|'refused'|'busy', reason?, durable?, warning? }
export function publishSessionAnswer(store, { project, msgId, pubkey, observed, answer, waitMs = 15000, pauseMs = 250 }) {
  const af = answerFileOf(project, msgId); const key = store.keyFor(msgId, pubkey); const until = Date.now() + Math.max(0, waitMs);
  const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  const verdictOf = (d) => { const wv = windowVerdict(af, project, d); return wv.ended ? { status: 'ended' } : wv.status === 'answered' ? { status: 'answered' } : null; };
  for (;;) {
    const d = store.getDelivery(key);                                                     // ONE snapshot for every check below
    const chk = answerPublishable(store, { project, msgId, pubkey, observed }, d); if (!chk.ok) return { status: 'refused', reason: chk.reason };
    const v0 = verdictOf(d); if (v0) return v0;
    const doc = { ...answer, owner: observed.owner, ...(observed.epoch != null ? { epoch: observed.epoch } : {}), ...(d.inc ? { cycle: { inc: d.inc, gen: genOf(d), tok: d.tok || null, owner: deliveryOwnerEvidence(d) } } : {}) };
    if (!existsSync(dirname(af))) mkdirSync(dirname(af), { recursive: true, mode: 0o700 });   // inside the project
    // restaged (bounded: 3 stagings) if the staged file vanished before the link (the worker's DebrisSweeper removes a staged file only after observing it unchanged for >= 10 minutes
    // of MONOTONIC time, so only a publisher stalled that long between stage and link can see this; three losses in a row -> the ENOENT is thrown, nothing was published)
    let c; for (let tries = 0; ; tries++) {
      const tmp = stageFile(af, JSON.stringify(doc));
      try { c = linkStaged(tmp, af); break; } catch (e) { if (e.code !== 'ENOENT' || tries >= 2) throw e; } finally { try { unlinkSync(tmp); } catch {} }
    }
    if (c.created) {
      // post-check with the readers' own predicate. A failure does NOT prove "will not be sent" (the worker may already have consumed the answer, and a terminal inbox is
      // not a quarantine: an operator requeue can still relay it): consumption evidence (the inbox moved past the answer) -> published, else 'uncertain' (do not resend).
      const d2 = store.getDelivery(key); const ir = inboxRecord(project, msgId); const st = ir && typeof ir.state === 'string' ? ir.state : null; const v = answerValidity(project, doc, d2);
      const base = { durable: c.durable, ...(c.warning ? { warning: c.warning } : {}) };
      // ONLY affirmative evidence yields 'published': a valid answer for this cycle AND a known open inbox state, or consumption of exactly THIS answer (matching recorded hash).
      // A missing/unreadable/unknown inbox, an unknown validity, or consumption without a matching hash is 'uncertain'.
      if (CONSUMED.includes(st) && consumedAnswerMatches(ir, doc)) return { status: 'published', ...base };
      if (v === 'valid' && INBOX_OPEN.includes(st)) return { status: 'published', ...base };
      const why = v !== 'valid' ? `answer_${v}_after_publish` : CONSUMED.includes(st) ? `inbox_${st}_answer_not_confirmed` : `inbox_${st === null ? 'unreadable' : st}`;
      return { status: 'uncertain', reason: why, ...base };
    }
    const v1 = verdictOf(store.getDelivery(key)); if (v1) return v1;
    if (Date.now() >= until) return { status: 'busy', reason: 'stale_occupant' };   // a not-live occupant the worker has not cleared yet (worker down / slow)
    pause(pauseMs);
  }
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
