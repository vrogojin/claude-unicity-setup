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

import { mkdirSync, readFileSync, renameSync, existsSync, readdirSync, statSync, lstatSync, realpathSync, lutimesSync, opendirSync, openSync, writeSync, fsyncSync, closeSync, constants as FS, linkSync, unlinkSync } from 'node:fs';
import { join, resolve, dirname, basename, isAbsolute, sep } from 'node:path';
import * as nodePath from 'node:path';
const platformPath = () => nodePath;   // the platform's path module (default of projectPresenceEx)
import { homedir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { Inbox, inboxRootFor, fsyncDir } from './a2a-inbox.mjs';
import { bindingOf as bindingDoc } from './a2a-binding.mjs';
import { safeDebrisDir, openSafeDir, myUid, canonicalDirRefusal, resolveOperatorRoot } from './a2a-safe-dir.mjs';
/** Re-export of the debris-directory gate (root/parent/owner/mode checks, handle or refusal) so bridge callers need not import a2a-safe-dir.mjs. */
export { safeDebrisDir } from './a2a-safe-dir.mjs';
/** Re-export of the throwing form of the same gate, for writers (staging, quarantine) that must stop when the directory is refused. */
export { openSafeDir } from './a2a-safe-dir.mjs';

/** Re-export of the single 64-character lowercase hex pattern (public keys, ids) defined in a2a-binding.mjs, so there is one definition. */
export { HEX64 } from './a2a-binding.mjs';
// Current time as an ISO-8601 string.
export const iso = () => new Date().toISOString();

// The bridge directory is chosen by the OPERATOR (A2A_BRIDGE_DIR or the documented default). If that path is itself a symlink (dotfile managers), it is resolved
// ONCE with realpath (logged at info level) and the realpath is the trusted root (round 25, item 3); symlinks BELOW it are still refused by safeDebrisDir.
/** Resolves the operator-chosen bridge state directory, realpath-ing a symlinked root once so that realpath becomes the trusted anchor for all debris checks. */
export function bridgeRoot() {
  return resolveOperatorRoot(process.env.A2A_BRIDGE_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'unicity-a2a-bridge'));
}
// Directory where Claude Code keeps per-session metadata files (<pid>.json).
export function sessionsDir() {
  return process.env.A2A_SESSIONS_DIR || join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'sessions');
}

// Create-once publication of a COMPLETE file: write + fsync a private temporary, then link() it into place (EEXIST if the name is taken).
// O_EXCL on the final name would expose an empty/partial file to readers (and poison the name if the writer crashed before writing).
// Returns true if this call created it, false if it already existed. Same directory as the target so link() never crosses a filesystem.
// test seam: the directory-fsync primitive (lets a test inject an EIO AFTER a link/rename has happened)
let dirSync = fsyncDir;
// Test seam that swaps the directory-fsync primitive (to inject errors after a link/rename); returns the previous one.
export function _setDirSyncForTest(f) { const old = dirSync; dirSync = f || fsyncDir; return old; }
// Two halves of a create-once publication (createOnceFileEx; the reply CLI's publishSessionAnswer uses them directly to report durability):
// stageFile = write + fsync a private temporary in the target directory's `.staging/` subdirectory; linkStaged = the single create-once link (+ directory fsync of the
// target directory). The caller unlinks the temporary.
// DEBRIS DIRECTORIES (round 21): a temporary is NEVER created next to canonical files. `<dir>/.staging/` holds only staged temporaries and `<dir>/.quarantine/` only
// quarantine copies, so everything in them is debris by construction (the DebrisSweeper needs no name patterns) and the canonical directory holds canonical files only.
// `.staging/` is a subdirectory of the target directory: same filesystem, so link() never crosses one.
const monoNow = () => Number(process.hrtime.bigint() / 1000000n);
/** Maximum delivery records examined per prune pass, so one pass stays bounded however many records exist. */
export const PRUNE_SCAN_MAX = 2000;
/** Failed prune passes tolerated per record before its leftovers are moved into the quarantine directory instead of being retried forever. */
export const PRUNE_MAX_ATTEMPTS = 10;
/** Time (24 h after the first failure) a record is kept while a directory fsync keeps failing; after that it is dropped and reported as abandoned. */
export const PRUNE_FSYNC_GIVEUP_MS = 86400000;
// Round 28: prune NEVER deletes a delivery record (or anything else) because its project is GONE, UNAVAILABLE or its a2a state root is missing: a transient
// condition (an unmounted volume, a restore in progress, a clock step) can therefore never lose delivery-cycle evidence. Such records only go through the explicit
// operator command `a2a-bridge.sh prune-gone` (BridgeStore.pruneGone). PRUNE_UNAVAILABLE_WARN_MS: an aged record whose project has not been present for longer
// than this is reported (bridge-status -> a2a-doctor `bridge_prune_project_unavailable`, pointing at prune-gone). PRUNE_GONE_DEFAULT_DAYS: prune-gone's default age.
/** Age (7 days) after which a record whose project has been absent is reported as prune-unavailable, because prune never deletes records for a missing project. */
export const PRUNE_UNAVAILABLE_WARN_MS = 7 * 86400000;
/** Default minimum age (30 days) for records the operator command prune-gone may remove when their project is gone. */
export const PRUNE_GONE_DEFAULT_DAYS = 30;
// Where is a delivery's project? -> { where: 'present' | 'gone' | 'a2a_missing' | 'unavailable', code }. Never creates anything. Round 29 (item 2):
//  * the record's path must be ABSOLUTE and NORMALISED (path.isAbsolute, equal to path.resolve(itself) - so no trailing slash, no `.`/`..`, no `//` - and no
//    NUL): anything else is 'unavailable' with code 'bad_path' (listed by prune-gone with that reason, never deleted);
//  * every ANCESTOR is lstat()ed from the root down: each must exist and be a real directory, or a symlink whose realpath resolves to a directory. A missing
//    ancestor, a dangling ancestor symlink (e.g. ~/work -> an unmounted disk), a non-directory ancestor or ANY other lstat error -> 'unavailable';
//  * 'gone' ONLY when every ancestor is fine and the FINAL component alone fails lstat with ENOENT (a final component that is a symlink - dangling or not -
//    is never 'gone': dangling -> 'unavailable' EDANGLING);
//  * 'a2a_missing': the project is a directory and the a2a state root is POSITIVELY absent: walking .claude -> agent -> a2a, every existing component is a directory
//    and the first missing one fails BOTH stat and lstat with ENOENT (a dangling symlink is not "missing");
//  * 'unavailable' (with the error code): any other lstat/stat error (EACCES, EIO, a parent with mode 000), a non-directory project or a2a component.
// RESIDUAL (docs/TECH-DEBT.md): an unmounted volume whose mount-point DIRECTORY still exists looks exactly like a deleted project ('gone') - nothing on the
// path distinguishes them. Only prune-gone acts on 'gone' / 'a2a_missing'; the automatic prune only reports them.
/** Classifies where a delivery project is (present, gone, a2a_missing, unavailable) with an error code, never creating anything, so transient volume issues are not mistaken for deletion. */
export function projectPresenceEx(project, { path: pm = platformPath(), fs: xf = null } = {}) {
  // round 30: `pm` = the path module (path.win32 in tests), `xf` = optional { lstatSync, statSync, realpathSync } doubles. The ancestor walk starts at
  // pm.parse(project).root ('/', 'C:\\', '\\\\server\\share\\') and joins components ONTO it, so a Windows or UNC project never looks up a bogus `\C:` / `\server`.
  const lstatF = (xf && xf.lstatSync) || lstatSync; const statF = (xf && xf.statSync) || statSync; const realF = (xf && xf.realpathSync) || realpathSync;
  if (typeof project !== 'string' || project === '' || project.includes('\0') || !pm.isAbsolute(project) || pm.resolve(project) !== project) return { where: 'unavailable', code: 'bad_path' };
  const root = pm.parse(project).root;
  const comps = project.slice(root.length).split(pm.sep).filter(Boolean);
  const bad = (e) => ({ where: 'unavailable', code: (e && e.code) || 'EIO' });
  // round 31: a Windows drive / UNC share root is never assumed present (an unavailable drive or share answers ENOENT to every lookup below it, which must
  // not read as 'gone'): the ROOT itself must be an accessible directory, else 'unavailable'. POSIX '/' is always present: unchanged.
  if (root !== '/') {
    let rs; try { rs = lstatF(root); if (rs.isSymbolicLink()) rs = statF(root); } catch (e) { return { where: 'unavailable', code: e && e.code === 'ENOENT' ? 'EROOT' : (e && e.code) || 'EIO' }; }
    if (!rs.isDirectory()) return { where: 'unavailable', code: 'EROOT' };
  }
  let anc = root;
  for (let i = 0; i < comps.length - 1; i++) {
    anc = pm.join(anc, comps[i]);
    let st; try { st = lstatF(anc); } catch (e) { return e && e.code === 'ENOENT' ? { where: 'unavailable', code: 'EANCESTOR' } : bad(e); }
    if (st.isSymbolicLink()) {
      try { realF(anc); st = statF(anc); } catch (e) { return { where: 'unavailable', code: e && e.code === 'ENOENT' ? 'EDANGLING' : (e && e.code) || 'EIO' }; }
    }
    if (!st.isDirectory()) return { where: 'unavailable', code: 'ENOTDIR' };
  }
  let st; try { st = lstatF(project); } catch (e) { return e && e.code === 'ENOENT' ? { where: 'gone', code: 'ENOENT' } : bad(e); }
  if (st.isSymbolicLink()) { try { st = statF(project); } catch (e) { return { where: 'unavailable', code: e && e.code === 'ENOENT' ? 'EDANGLING' : (e && e.code) || 'EIO' }; } }
  if (!st.isDirectory()) return { where: 'unavailable', code: 'ENOTDIR' };
  let p = project;
  for (const comp of ['.claude', 'agent', 'a2a']) {
    p = pm.join(p, comp);
    let cs; try { cs = statF(p); } catch (e) {
      if (!e || e.code !== 'ENOENT') return bad(e);
      try { lstatF(p); return { where: 'unavailable', code: 'EDANGLING' }; } catch (e2) { return e2 && e2.code === 'ENOENT' ? { where: 'a2a_missing', code: 'ENOENT' } : bad(e2); }
    }
    if (!cs.isDirectory()) return { where: 'unavailable', code: 'ENOTDIR' };
  }
  return { where: 'present', code: null };
}
/** Name of the per-directory staging subdirectory: temp files are written there, on the target's filesystem, so link() never crosses one. */
export const STAGING = '.staging';
/** Name of the per-directory quarantine subdirectory that receives leftovers the sweeper will not relay or keep in place. */
export const QUARANTINE = '.quarantine';
// The .staging directory beside a file path, where temp files are written before being linked into place.
export const stagingDirOf = (path) => join(dirname(path), STAGING);
// The .quarantine directory beside a file path, where stale or foreign files are moved aside.
export const quarantineDirOf = (path) => join(dirname(path), QUARANTINE);
// H1 (round 22): `.staging` is opened through safeDebrisDir (a planted symlink / foreign / group-writable directory is refused: E_UNSAFE_DIR, nothing written) and the
// temporary is created THROUGH the verified open directory. The returned path is the logical one (link/unlink of a name we just created with a random suffix).
// `root` (trusted anchor) defaults to the target directory's PARENT, so the canonical directory itself (session-answers, session-prompts, deliveries) must not be a
// symlink either; the registry writer passes the bridge root (its target directory IS the root).
/** Writes content to a temporary file inside a verified .staging directory (refusing symlinked or unsafe directories) and returns the logical path for later link or rename. */
export function stageFile(path, content, mode = 0o600, { root = dirname(dirname(path)) } = {}) {
  const sd = stagingDirOf(path); if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const h = openSafeDir(sd, { root, create: true });
  // the name carries the target's base name and the writer pid (attribution when debugging only: nothing ever parses it)
  const name = `${basename(path).replace(/[^0-9A-Za-z_.-]/g, '_')}.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    const fd = openSync(h.join(name), FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, mode);
    try { writeSync(fd, content); fsyncSync(fd); } catch (e) { try { closeSync(fd); } catch {} try { unlinkSync(h.join(name)); } catch {} throw e; }
    closeSync(fd);
  } finally { h.close(); }
  return join(sd, name);
}
/** Links a staged temp file to its final name create-once; EEXIST yields {created:false} for the caller to re-judge, and a failed directory fsync after the link returns {created:true, durable:false, warning} instead of throwing. */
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
// Create a file atomically via staging + link, never overwriting; returns {created, durable}.
export function createOnceFileEx(path, content, mode = 0o600) {
  const tmp = stageFile(path, content, mode);
  try { return linkStaged(tmp, path); } finally { try { unlinkSync(tmp); } catch {} }
}
// Boolean form of createOnceFileEx: true only if this call created the file.
export function createOnceFile(path, content, mode = 0o600) { return createOnceFileEx(path, content, mode).created; }

// File-backed state of the per-host bridge (registry, delivery records, locks, config) with fenced compare-and-set updates.
export class BridgeStore {
  // `readOnly` (the sandboxed reply CLI): NOTHING is created - a missing root simply reads as "no registry / no delivery" - and any mutation (the lazy lock Inbox) throws.
  // `create: false` (round 29, `prune-gone --yes`): writable, but NO directory is ever created - neither the root/deliveries here nor the state/ tree of the lock
  // Inbox (no-create: E_NOSTATE when state/locks is missing). Only lock entries inside an existing locks directory and record unlinks happen.
  constructor(root = bridgeRoot(), { readOnly = false, create = true } = {}) {
    this.root = resolveOperatorRoot(root); this.readOnly = !!readOnly; this.create = !!create && !this.readOnly;   // a symlink AT the operator-chosen root is resolved once (round 25, item 3)
    // READ-ONLY (a sandboxed session's `a2a-session.mjs` can read the bridge dir but not write under it): an existing directory is never even mkdir'ed (no write ATTEMPT at
    // all), and the lock/lease Inbox is built LAZILY (only a mutation needs it), so every read path (registry, deliveries, answerStatus) makes no bridge-dir write.
    const mk = (d) => { if (!existsSync(d)) mkdirSync(d, { recursive: true, mode: 0o700 }); };
    this.deliveries = join(this.root, 'deliveries');
    if (this.create) { mk(this.root); mk(this.deliveries); }
    this.regFile = join(this.root, 'registry.json');
  }
  // ONE guard for every mutation primitive of a read-only store (locks, record writes, sweeps, prune): throws E_READONLY
  assertWritable() { if (this.readOnly) throw Object.assign(new Error('read-only BridgeStore: no lock/lease/mutation'), { code: 'E_READONLY' }); }
  get ib() { this.assertWritable(); if (!this._ib) this._ib = new Inbox(join(this.root, 'state'), { create: this.create }); return this._ib; }   // reuse its battle-tested lock + lease primitives only

  // ---- registry ----
  registry() { try { const j = JSON.parse(readFileSync(this.regFile, 'utf-8')); return j && typeof j.sessions === 'object' ? j : { version: 1, sessions: {} }; } catch { return { version: 1, sessions: {} }; } }
  mutateRegistry(fn) {
    this.assertWritable();
    return this.ib.withLock('registry', () => {
      const reg = this.registry(); const out = fn(reg);
      this._replaceDurable(this.regFile, JSON.stringify(reg, null, 1));   // staged in <root>/.staging (a crash leaves debris there, collected by the sweep)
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
    // `inLock`: the caller must NOT take other locks (lease renewal) while d-<key> + the answer lock are held. A refusal may carry a reason string (round 27, item 2:
    // the worker's 'guard refused: lease renewal due'), returned as `reason` so that the caller can renew OUTSIDE the locks and retry.
    let why = null;
    const guardOk = () => { if (typeof guard !== 'function') return true; let g; try { g = guard({ inLock: true }); } catch { g = false; } if (g === true) return true; why = typeof g === 'string' ? g.slice(0, 120) : null; return false; };
    const HELD = () => ({ status: 'held', rec: null, clearedTombstone: false, ...(why ? { reason: why } : {}) });
    return this.ib.withLock(`d-${key}`, () => {
      if (!guardOk()) return HELD();
      const af = answerFileOf(project, msgId);
      return withAnswerLock(project, af, () => {
        if (!guardOk()) return HELD();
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
  _write(key, out) { this.assertWritable(); this._replaceDurable(this.dpath(key), JSON.stringify(out)); }
  // atomic durable replace: the temporary is staged in `<dir>/.staging/` (stageFile: never next to canonical files, so a crash between stage and rename leaves debris only
  // where the DebrisSweeper looks - deliveries/.staging, <root>/.staging), renamed into place (same filesystem), then the directory is fsynced (warning only)
  _replaceDurable(file, data) {
    const tmp = stageFile(file, data, 0o600, { root: dirname(file) === this.root ? this.root : dirname(dirname(file)) });
    try { renameSync(tmp, file); } catch (e) { try { unlinkSync(tmp); } catch {} throw e; }
    this._dirSync(dirname(file));
  }
  // fsync of a directory AFTER the rename already happened: a failure is a durability warning (counted here), never a failed write the caller would retry
  _dirSync(d) { if (!fsyncDirSafe(d)) this.durabilityWarnings = (this.durabilityWarnings || 0) + 1; }
  // TTL pruning of finished deliveries (and the stored prompt/answer files of their messages).
  //  * age is measured from the LAST ACTIVITY (delivered/failed/reset), not creation: a recently retried old record is not old
  //  * the decision is re-made UNDER the delivery lock from a fresh read: a worker retry (ensureDelivery/reset) holds the same lock
  //  * the delivery record is the create-once dedup guard of the message: it (and the prompt/answer) is kept until the INBOX record is
  //    terminal too - an open (queued/dispatched/started/finished/...) message may still be retried or answered
  //  * PROGRESS (round 22): readdirSync reads the whole deliveries directory (names only - nothing is parsed or stat'ed up front); records are then handled ONE AT A
  //    TIME from a rotating cursor, each fully (read, judge, lock, remove) before the next, with the deadline checked before every record, and the cursor advances by
  //    the records actually handled - every pass makes progress whatever the directory size. At most PRUNE_SCAN_MAX records per pass. A record whose lock is busy
  //    (short wait: `lockMs`) is SKIPPED, never waited on, and retried by a later pass (`_pruneRetry`, exponential back-off, rotating order); the retry phase gets
  //    at most HALF of each pass (time and records), the rest is reserved for the regular cursor: busy records can never starve the others (round 23).
  //    It never lists the answers or prompts directories: it removes the message's CANONICAL files by exact name (prompt, answer or tombstone, closed marker).
  //    Quarantine copies and staged temporaries live in the debris directories and are collected by the worker's DebrisSweeper, not here.
  //  * the record is deleted ONLY IF every removal succeeded (or ENOENT) AND the parent directories of the removed files were fsynced (the removals are durable
  //    before the record - the dedup guard - goes). Otherwise the record is kept with `pruneAttempts`/`pruneError` and retried by later passes; the first failure
  //    is reported (pruneInfo.failed). A failure to PERSIST pruneAttempts (ENOSPC/EIO) is reported (pruneInfo.persistErrors) and counted in memory, so the retry
  //    limit still applies (round 25: so is the first-failure time, so the 24 h give-up below still fires). After PRUNE_MAX_ATTEMPTS failed passes the leftovers are MOVED (rename, same filesystem) into `session-answers/.quarantine/` (a verified
  //    debris directory: safeDebrisDir) where the DebrisSweeper collects them, and the record is deleted (pruneInfo.quarantined; a leftover that cannot even be moved
  //    is reported in pruneInfo.abandoned). A failing unlink of the delivery record itself is reported too (pruneInfo.failed, `record:`).
  //    DURABILITY (round 23): a failing directory fsync (also of the quarantine directory after a give-up move) KEEPS the record, also past PRUNE_MAX_ATTEMPTS, until
  //    PRUNE_FSYNC_GIVEUP_MS after the first failure; only then is it dropped, reported as `<id>:fsync_dir:abandoned`. A canonical directory that is a symlink (or under
  //    a symlinked a2a root) is refused before any unlink (`unsafe_dir`); after the retries the record is dropped and the files are left for the operator.
  //  * ABSENCE (round 28): a record whose project is GONE (see projectPresenceEx: existing ancestors, final component ENOENT), whose a2a state root is positively
  //    missing, or whose project is UNAVAILABLE (EACCES, EIO, a parent with mode 000, a dangling symlink on the path, a missing ancestor, a bad path) is NEVER
  //    deleted here (round 29: presence is re-checked right after taking d-<key>, and the answer lock's Inbox is no-create), whatever the clocks say: no lock under the project is taken, nothing is (re)created, and
  //    the record is counted (pruneInfo.absent / pruneInfo.unavailable). Its first such observation is persisted ONCE (`unavailableFirstAt` + code, cleared when
  //    the project is seen present again); past PRUNE_UNAVAILABLE_WARN_MS it is listed in pruneInfo.unavailableLong (bridge-status -> a2a-doctor). That stamp only
  //    feeds the warning: it never drives a deletion. Retired projects are cleaned up by the operator with `a2a-bridge.sh prune-gone` (pruneGone below).
  prune(ttlDays, { budgetMs = 3000, lockMs = 60 } = {}) {
    this.assertWritable();
    const cutoff = Date.now() - ttlDays * 86400000; let n = 0; const t0 = monoNow(); const over = () => monoNow() - t0 > budgetMs;
    this.pruneInfo = { failed: [], quarantined: [], abandoned: [], persistErrors: [], busy: 0, foreignLocks: 0, absent: 0, unavailable: 0, unavailableLong: [], truncated: false };
    if (!this._pruneMem) this._pruneMem = new Map();
    let names = []; try { names = readdirSync(this.deliveries).filter((x) => x.endsWith('.json')); } catch { return 0; }
    // busy-lock retries (round 23, item 4): a Map name -> { n: consecutive busy passes, due: pass number }; retried with exponential back-off (1, 2, 4, 8
    // passes), in rotating order, ONLY by the retry phase (the regular cursor skips them), and the retry phase may use at most HALF of the time budget and of
    // PRUNE_SCAN_MAX: the other half is reserved for the regular cursor, so any number of busy records can never exhaust a pass.
    const pass = (this._prunePass = (this._prunePass || 0) + 1);
    const present = new Set(names); const prev = this._pruneRetry instanceof Map ? this._pruneRetry : new Map(); this._pruneRetry = new Map();
    for (const [nm, r] of prev) if (present.has(nm)) this._pruneRetry.set(nm, r);
    const handle = (nm) => {
      const snap = readJsonFile(join(this.deliveries, nm));
      if (!snap || typeof snap !== 'object' || typeof snap.key !== 'string') { this._pruneRetry.delete(nm); return; }
      const terminal = snap.state === 'delivered' || snap.state === 'failed';
      const pres = projectPresenceEx(snap.project);   // never creates anything
      if (pres.where === 'present') {
        // bookkeeping only (d-<key> alone, on a fresh read of the same incarnation; a write ONLY when something changed - never one per visit)
        if (snap.unavailableFirstAt) { try { this._patchRecord(snap, (d) => { if (!d.unavailableFirstAt) return null; const r = { ...d }; delete r.unavailableFirstAt; delete r.unavailableCode; return r; }); } catch { /* busy / unwritable: retried next visit */ } }
        if (terminal) { try { this._observeInbox(snap); } catch { /* busy / unwritable: retried next visit */ } }
      }
      if (!terminal || lastActivityMs(snap) >= cutoff) { this._pruneRetry.delete(nm); return; }
      if (pres.where !== 'present') {
        if (pres.where === 'unavailable') this.pruneInfo.unavailable++; else this.pruneInfo.absent++;
        this._noteUnavailable(snap, pres.where === 'gone' ? 'ENOENT' : pres.where === 'a2a_missing' ? 'A2A_ENOENT' : pres.code);
        this._pruneRetry.delete(nm); return;
      }
      let inAnswer = false;
      try {
        // round 29 (item 1): presence is RE-CHECKED immediately after acquiring d-<key> and BEFORE any answer-lock Inbox exists (the project may have been moved or
        // deleted while we waited for the lock); not present -> released, nothing touched (counted; the next pass notes it). The answer lock's Inbox is NO-CREATE:
        // a vanished a2a tree can never be recreated by prune (its missing locks directory throws E_NOSTATE -> counted as unavailable, record untouched).
        n += this.ib.withLock(`d-${snap.key}`, () => {
          const again = projectPresenceEx(snap.project);
          if (again.where !== 'present') { if (again.where === 'unavailable') this.pruneInfo.unavailable++; else this.pruneInfo.absent++; return 0; }
          inAnswer = true; try { return withAnswerLock(snap.project, answerFileOf(snap.project, snap.msgId), () => this._pruneOneLocked(snap, cutoff), { timeoutMs: lockMs, create: false }); }
          catch (e) { if (e && e.code === 'E_NOSTATE') { this.pruneInfo.unavailable++; return 0; } throw e; }
        }, { timeoutMs: lockMs });
        this._pruneRetry.delete(nm);
      } catch (e) {
        if (/^lock timeout/.test(String(e && e.message))) {   // busy: skipped, retried by a later pass (back-off)
          // round 27 (item 6a): a lock directory owned by ANOTHER uid is not ordinary contention: it blocks until its owner or the operator removes it - counted apart
          if (/owned by another uid/.test(String(e.message))) this.pruneInfo.foreignLocks++;
          this.pruneInfo.busy++; const r = this._pruneRetry.get(nm); const k = r ? Math.min(r.n + 1, 4) : 1;
          if (r || this._pruneRetry.size < PRUNE_SCAN_MAX) this._pruneRetry.set(nm, { n: k, due: pass + 2 ** (k - 1) });
        } else if (e && e.code === 'ENOENT' && e.syscall === 'mkdir' && !this._bridgeEnoent(e, !inAnswer)) this.pruneInfo.unavailable++;   // round 30/31: ENOENT under the PROJECT's tree (it vanished): unavailable; the bridge's own lock directory missing is a FAILED prune (next branch)
        else if (e && e.code === 'ENOENT' && e.syscall === 'mkdir') this.pruneInfo.failed.push(`${String(snap.msgId || nm).slice(0, 20)}:bridge_lock_dir_missing:ENOENT`);
        else this.pruneInfo.failed.push(`${String(snap.msgId || nm).slice(0, 20)}:error:${(e && (e.code || e.message)) || 'EIO'}`);
      }
    };
    const retried = new Set(); const half = budgetMs / 2; const retryCap = Math.floor(PRUNE_SCAN_MAX / 2);
    const due = [...this._pruneRetry].filter(([, r]) => r.due <= pass).map(([nm]) => nm);
    const rs = due.length ? (this._pruneRetryAt || 0) % due.length : 0; let rdone = 0;
    for (; rdone < due.length && rdone < retryCap; rdone++) {
      if (monoNow() - t0 > half) { this.pruneInfo.truncated = true; break; }
      const nm = due[(rs + rdone) % due.length]; retried.add(nm); handle(nm);
    }
    this._pruneRetryAt = rs + rdone;
    const total = names.length; const start = total ? (this._pruneAt || 0) % total : 0; const cap = Math.min(total, PRUNE_SCAN_MAX); let done = 0;
    for (; done < cap; done++) {
      if (over()) { this.pruneInfo.truncated = true; break; }
      const nm = names[(start + done) % total]; if (retried.has(nm) || this._pruneRetry.has(nm)) continue;   // a busy record is handled by the (capped, rotating) retry phase only
      handle(nm);
    }
    this._pruneAt = start + done;   // advanced by the records actually handled
    return n;
  }
  // round 31: is this ENOENT from a lock-directory mkdir on the BRIDGE's own state (a real failure: the bridge state is damaged) rather than under the project's
  // tree (the project vanished: unavailable)? `ambiguous` says what to assume when the error carries no path.
  _bridgeEnoent(e, ambiguous = true) {
    const p = e && typeof e.path === 'string' ? e.path : null; if (p === null) return ambiguous;
    return p === this.root || p.startsWith(this.root + sep) || p === this.ib.dirs.locks || p.startsWith(this.ib.dirs.locks + sep);
  }
  // (takes d-<key>) apply fn(freshRecord) -> new record | null (unchanged), for the SAME incarnation only
  _patchRecord(snap, fn, lockMs = 60) {
    return this.ib.withLock(`d-${snap.key}`, () => {
      const d = this.getDelivery(snap.key); if (!d || (d.inc || null) !== (snap.inc || null) || genOf(d) !== genOf(snap)) return;
      const nd = fn(d); if (nd) this._write(d.key, nd);
    }, { timeoutMs: lockMs });
  }
  // the project is present: `inboxOpenSeen` = the inbox record was observed OPEN while the project was present (set when observed open, removed when observed
  // closed). Written ONLY on a change (round 28: no periodic refresh), under the delivery lock on a fresh read. prune-gone lists it and skips such a record
  // unless --include-open (its answer may still be unconsumed).
  _observeInbox(snap) {
    const due = (d) => (inboxOpen(d.project, d.msgId) ? !d.inboxOpenSeen : !!d.inboxOpenSeen);
    if (!due(snap)) return;
    this._patchRecord(snap, (d) => {
      if (projectPresenceEx(d.project).where !== 'present' || !due(d)) return null;
      const r = { ...d }; if (inboxOpen(d.project, d.msgId)) r.inboxOpenSeen = iso(); else delete r.inboxOpenSeen; return r;
    });
  }
  // an aged record kept because its project is not present (gone / a2a root missing / unavailable): the first such observation is persisted ONCE (unavailableFirstAt
  // + code); after PRUNE_UNAVAILABLE_WARN_MS it is listed in pruneInfo.unavailableLong (the bridge reports it; a2a-doctor shows a degraded line pointing at
  // prune-gone). A failed write only delays the warning. The record itself is never dropped for this.
  _noteUnavailable(snap, code) {
    const valid = (s) => { const t = Date.parse(s || ''); return Number.isFinite(t) && t <= Date.now() ? t : null; };
    const t = valid(snap.unavailableFirstAt);
    if (t === null) {
      try { this._patchRecord(snap, (d) => (valid(d.unavailableFirstAt) !== null ? null : { ...d, unavailableFirstAt: iso(), unavailableCode: String(code || 'EIO').slice(0, 16) })); }
      catch (e) { if (!/^lock timeout/.test(String(e && e.message))) this.pruneInfo.persistErrors.push(`${String(snap.msgId).slice(0, 20)}:unavailableFirstAt:${e.code || 'EIO'}`); }
      return;
    }
    if (Date.now() - t >= PRUNE_UNAVAILABLE_WARN_MS && this.pruneInfo.unavailableLong.length < 20) this.pruneInfo.unavailableLong.push(`${String(snap.msgId).slice(0, 20)}:${String(code || snap.unavailableCode || 'EIO').slice(0, 16)}:${Math.floor((Date.now() - t) / 86400000)}d`);
  }
  // OPERATOR COMMAND (`a2a-bridge.sh prune-gone`, round 28): the explicit way to retire delivery records of projects that are POSITIVELY absent - the project path's
  // FINAL component fails lstat with ENOENT under existing, resolving ancestors ('gone') or its .claude/agent/a2a root is positively ENOENT ('a2a_missing'); see
  // projectPresenceEx. An UNAVAILABLE project (EACCES, EIO, a dangling symlink anywhere on the path, a missing ancestor) is never listed: it may come back. A record
  // whose project path is relative / not normalised is listed with action `skip:bad_path` and never deleted.
  // -> { rows: [{ key, msgId, project, where, reason, state, ageDays, inboxOpenSeen, action }], deleted, failed: [...], truncated, scanned, fsyncWarnings }
  //  * without `yes` nothing is written (dry run; use a readOnly store: nothing is created either); `action` says what --yes would do;
  //  * with `yes`, ONLY a terminal record older than `olderThanDays` (age = last activity; unknown age is skipped) and - unless `includeOpen` - without
  //    `inboxOpenSeen` is deleted, and each one is RE-VERIFIED immediately before its unlink, under `d-<key>`, on a fresh read of the SAME incarnation: still
  //    terminal, still old enough, still without inboxOpenSeen, and projectPresenceEx() still 'gone' / 'a2a_missing'. The answer lock is NOT taken: its lock
  //    tree lives under the project's (absent) a2a root and taking it would re-create it; every other writer of the record takes `d-<key>` first (lock order
  //    d -> A) and the lock-free reply CLI writes only inside the absent project. With a `create: false` store the only entries created anywhere are the
  //    `d-<key>` lock entries inside the bridge's EXISTING state/locks directory.
  //  * SCALE / LIMIT SEMANTICS (round 30): all record filenames are read and sorted (names only) and scanned in ONE bounded streaming loop, one record parsed at a time.
//    `limit` (default 5000) counts only CANDIDATE rows (those `--yes` would delete: positively absent, terminal, old enough, not open-or-included); skipped rows
//    (`skip:*`) are listed up to a SEPARATE cap (`skipCap`, default 500; `skipsTruncated` when more existed) and never stop the scan or count toward `limit`. The
//    scan also stops at an overall time budget (`budgetMs`, default 30 s; at least one record is always examined). When it stops early (`truncated: true`: limit or
//    budget) `next` is the key of the last record examined: continue with `after: next` (CLI `--after KEY`). `scanned` = records examined, `candidates` = candidate
//    rows found, `skipped` = skip rows seen, `unavailable` = records whose project is unavailable (never listed). A failing directory fsync after deletes is reported
//    as `fsyncWarnings`.
  pruneGone({ olderThanDays = PRUNE_GONE_DEFAULT_DAYS, includeOpen = false, yes = false, lockMs = 2000, limit = 5000, skipCap = 500, budgetMs = 30000, after = null, nowMs = monoNow } = {}) {
    if (yes) this.assertWritable();
    const minAge = olderThanDays * 86400000; const rows = []; const failed = []; let deleted = 0; let truncated = false; let scanned = 0;
    let candidates = 0; let skipped = 0; let skipsOmitted = 0; let skipsTruncated = false; let listedSkips = 0; let unavailable = 0; let next = null;
    const warn0 = this.durabilityWarnings || 0; const t0 = nowMs();
    let names = []; try { names = readdirSync(this.deliveries).filter((x) => x.endsWith('.json')).sort(); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    const total = names.length; names = names.filter((x) => /^[0-9a-f]{64}\.[0-9a-f]{16}\.json$/.test(x));   // round 32: a stray non-key *.json is counted in `total` but never examined and never a continuation key
    if (typeof after === 'string' && after !== '') { const a = `${after}.json`; names = names.filter((x) => x > a); }
    const judge = (d) => {
      const pr = projectPresenceEx(d.project); const where = pr.where;
      if (where === 'unavailable' && pr.code === 'bad_path') return { where, reason: 'bad_path', age: null, action: 'skip:bad_path' };
      if (where !== 'gone' && where !== 'a2a_missing') return { where, action: null };
      const act = lastActivityMs(d); const age = act > 0 ? Date.now() - act : null;
      const action = !(d.state === 'delivered' || d.state === 'failed') ? 'skip:not_terminal' : age === null ? 'skip:age_unknown' : age < minAge ? 'skip:too_young'
        : d.inboxOpenSeen && !includeOpen ? 'skip:inbox_open' : 'delete';
      return { where, reason: where, age, action };
    };
    for (const nm of names) {
      if (candidates >= limit || (scanned > 0 && nowMs() - t0 > budgetMs)) { truncated = true; break; }
      scanned++; next = nm.slice(0, -5);
      const snap = readJsonFile(join(this.deliveries, nm));
      if (!snap || typeof snap !== 'object' || typeof snap.key !== 'string' || `${snap.key}.json` !== nm) continue;
      const j = judge(snap); if (!j.action) { if (j.where === 'unavailable') unavailable++; continue; }
      const isCand = j.action === 'delete';
      if (isCand) candidates++; else { skipped++; if (listedSkips >= skipCap) { skipsTruncated = true; skipsOmitted++; continue; } listedSkips++; }
      const row = { key: snap.key, msgId: String(snap.msgId || ''), project: String(snap.project || ''), where: j.where, reason: j.reason, state: String(snap.state || ''), ageDays: j.age === null ? null : Math.floor(j.age / 86400000), inboxOpenSeen: !!snap.inboxOpenSeen, action: yes ? j.action : (j.action === 'delete' ? 'would_delete' : j.action) };
      rows.push(row);
      if (!yes || j.action !== 'delete') continue;
      try {
        row.action = this.ib.withLock(`d-${snap.key}`, () => {
          const d = this.getDelivery(snap.key);
          if (!d || (d.inc || null) !== (snap.inc || null) || genOf(d) !== genOf(snap)) return 'skip:changed';
          const again = judge(d); if (again.action !== 'delete') return again.action ? again.action : `skip:now_${again.where}`;
          try { unlinkSync(this.dpath(d.key)); } catch (e) { if (e.code === 'ENOENT') return 'skip:changed'; throw e; }
          deleted++; return 'deleted';
        }, { timeoutMs: lockMs });
        if (row.action.startsWith('skip:')) { candidates--; skipped++; if (listedSkips >= skipCap) { rows.pop(); skipsTruncated = true; skipsOmitted++; } else listedSkips++; }   // round 33: the skip display cap applies after reclassification too   // round 31/32: a candidate that turned into a skip under the lock is a skip row, counted once (not also a candidate)
      } catch (e) { if (e && e.code === 'ENOENT' && e.syscall === 'mkdir' && !this._bridgeEnoent(e, true)) { row.action = 'skip:unavailable'; candidates--; skipped++; unavailable++; if (listedSkips >= skipCap) { rows.pop(); skipsTruncated = true; skipsOmitted++; } else listedSkips++; continue; }
        row.action = `failed:${/^lock timeout/.test(String(e && e.message)) ? 'busy' : (e && e.code === 'ENOENT' && e.syscall === 'mkdir') ? 'bridge_lock_dir_missing' : (e && e.code) || 'EIO'}`; failed.push(`${row.msgId.slice(0, 20)}:${row.action}`); }
    }
    if (deleted) this._dirSync(this.deliveries);
    return { rows, deleted, failed, truncated, scanned, candidates, skipped, skipsOmitted, skipsTruncated, unavailable, next: truncated ? next : null, total, fsyncWarnings: (this.durabilityWarnings || 0) - warn0 };
  }
  // (caller holds d-<key> then the answer lock) one record -> 1 if the record was deleted
  _pruneOneLocked(snap, cutoff) {
    // the decision is re-made inside BOTH locks from a fresh read, and only for the SAME incarnation we listed: a recreated record is a different delivery and is
    // never deleted by an old snapshot. Prompt/answer/marker writers all hold the answer lock, so none can interleave. Files first, the record LAST.
    const d = this.getDelivery(snap.key); if (!d || (d.inc || null) !== (snap.inc || null) || genOf(d) !== genOf(snap) || !(d.state === 'delivered' || d.state === 'failed')) return 0;
    if (lastActivityMs(d) >= cutoff) return 0;
    if (inboxOpen(d.project, d.msgId)) {
      // remembered (once), so that if the project later disappears prune-gone knows the answer may still be unconsumed (skipped unless --include-open)
      if (!d.inboxOpenSeen) { try { this._write(d.key, { ...d, inboxOpenSeen: iso() }); } catch (e) { this.pruneInfo.persistErrors.push(`${d.msgId.slice(0, 20)}:inboxOpenSeen:${e.code || 'EIO'}`); } }
      return 0;
    }
    const af = answerFileOf(d.project, d.msgId); const pf = promptFileOf(d.project, d.msgId); const files = [pf, af, closedMarkerOf(af)];
    const left = []; let err = null;
    // round 23 (item 7): the canonical directories are lstat-checked (with the trusted a2a root) BEFORE the exact-name unlinks: a statically symlinked
    // session-answers / session-prompts is refused (nothing unlinked through it), counted like a failed removal
    const unsafe = canonicalDirRefusal(dirname(pf)) || canonicalDirRefusal(dirname(af));
    if (unsafe) { left.push(...files); err = 'unsafe_dir'; }
    else for (const f of files) { try { unlinkSync(f); } catch (e) { if (e.code !== 'ENOENT') { left.push(f); err = err || e.code || 'EIO'; } } }
    // the removals must be DURABLE before the record (the message's dedup guard) is deleted (and, after a give-up move, the quarantine directory too)
    const tag = d.msgId.slice(0, 20); const memKey = `${d.key}|${d.inc || ''}|${genOf(d)}`;
    // round 26 (item 3): an outstanding quarantine-fsync OBLIGATION (an earlier pass moved a leftover into the quarantine but its directory fsync failed) is
    // persisted (pruneQuarantined) AND kept in memory, and is retried on EVERY pass - whether or not this pass moves anything - until it succeeds or the 24 h
    // abandonment applies; the record (the dedup guard) is never dropped while it is outstanding
    const qObligation = !!d.pruneQuarantined || !!(this._pruneMem.get(memKey) || {}).q;
    if (!left.length) {
      const dirs = new Set([dirname(pf), dirname(af)]); if (qObligation) dirs.add(quarantineDirOf(af));
      for (const dir of dirs) { if (existsSync(dir) && !fsyncDirSafe(dir)) err = err || 'fsync_dir'; }
    }
    // round 25 (item 7): the FIRST-FAILURE time is kept in memory next to the attempt count (`_pruneMem`), so the 24 h give-up still fires when persisting
    // pruneFirstFailAt itself keeps failing (ENOSPC/EIO); the earlier of the persisted and the in-memory time wins
    const mem = this._pruneMem.get(memKey) || null;
    const firstFailMs = () => { const p = Date.parse(d.pruneFirstFailAt || ''); const m = mem && Number.isFinite(mem.first) ? mem.first : NaN; const v = Math.min(Number.isFinite(p) ? p : Infinity, Number.isFinite(m) ? m : Infinity); return Number.isFinite(v) ? v : null; };
    const keep = (attempts, why, extra = {}) => {   // keep the record (the dedup guard), counted in memory AND persisted (a persistence error is reported, not swallowed)
      const first = firstFailMs() ?? Date.now();
      this._pruneMem.delete(memKey); if (this._pruneMem.size >= 10000) this._pruneMem.delete(this._pruneMem.keys().next().value);
      this._pruneMem.set(memKey, { attempts, first, q: qObligation || !!extra.pruneQuarantined });
      try { this._write(d.key, { ...d, pruneAttempts: attempts, pruneError: why, pruneFirstFailAt: new Date(first).toISOString(), ...extra }); }
      catch (e) { this.pruneInfo.persistErrors.push(`${tag}:pruneAttempts:${e.code || 'EIO'}`); }   // NOT lock contention: a persistence error, reported
      return 0;
    };
    if (left.length || err) {
      const attempts = Math.max(Number.isInteger(d.pruneAttempts) ? d.pruneAttempts : 0, (mem && mem.attempts) || 0) + 1;
      if (attempts === 1) this.pruneInfo.failed.push(`${tag}:${err}`);   // reported ONCE; later passes retry silently
      if (attempts < PRUNE_MAX_ATTEMPTS) return keep(attempts, err);
      // DURABILITY (round 23, item 6): nothing left to move but the directory fsync still fails -> the record is KEPT (dropping it would make the removals'
      // durability unprovable); only after PRUNE_FSYNC_GIVEUP_MS since the first failure is it dropped, logged as `abandoned` (`:fsync_dir:abandoned`)
      if (!left.length) {
        const first = firstFailMs() ?? Date.now();
        if (Date.now() - first < PRUNE_FSYNC_GIVEUP_MS) return keep(attempts, err);
        this.pruneInfo.abandoned.push(`${tag}:${err}:abandoned`);
      } else if (unsafe) {
        // a refused canonical directory: nothing is moved through it; the record is dropped after the retries, the files are left for the operator
        for (const f of left) this.pruneInfo.abandoned.push(`${tag}:${basename(f)}:${err}`);
      } else {
        // give up removing in place: move the leftovers into the (verified) quarantine directory, collected by the DebrisSweeper. The record is dropped only once
        // both directory entries are durable; a failed directory fsync keeps it (pruneQuarantined: the next pass re-checks the fsyncs above)
        let moved = 0; let q = null; let fsyncOk = true;
        try { q = openSafeDir(quarantineDirOf(af), { root: dirname(dirname(af)), create: true }); } catch (e) { for (const f of left) this.pruneInfo.abandoned.push(`${tag}:${basename(f)}:${e.code || 'EIO'}`); }
        if (q) {
          try {
            for (const f of left) {
              const to = q.join(`pruned-${basename(f)}-${randomBytes(3).toString('hex')}`);
              if (!q.same()) { this.pruneInfo.abandoned.push(`${tag}:${basename(f)}:E_UNSAFE_DIR`); continue; }   // non-procfs fallback: re-verified before EVERY rename
              try { renameSync(f, to); stampArrival(to); moved++; } catch (e) { if (e.code !== 'ENOENT') this.pruneInfo.abandoned.push(`${tag}:${basename(f)}:${e.code || 'EIO'}`); }
            }
            if (moved) this.pruneInfo.quarantined.push(`${tag}:${moved}`);
            if ((moved || qObligation) && !fsyncDirSafe(q.path)) fsyncOk = false;   // this pass's moves AND any earlier pass's outstanding obligation
          } finally { q.close(); }
        } else if (qObligation) fsyncOk = false;   // the obligation cannot even be checked (quarantine directory refused/unopenable): kept until the give-up age
        // round 25 (item 6): EVERY affected canonical directory is fsynced before the record goes - also one whose file was unlinked by THIS or an EARLIER pass
        // (prompt removed, answer stuck): the prompts directory and the answers directory (answer + closed marker), besides the quarantine directory above
        for (const cd of new Set([dirname(pf), dirname(af), dirname(closedMarkerOf(af))])) if (existsSync(cd) && !fsyncDirSafe(cd)) fsyncOk = false;
        if (!fsyncOk) {
          // kept (pruneQuarantined: the next pass re-checks the fsyncs) until PRUNE_FSYNC_GIVEUP_MS after the first failure, then dropped as `abandoned`
          if (Date.now() - (firstFailMs() ?? Date.now()) < PRUNE_FSYNC_GIVEUP_MS) return keep(attempts, 'fsync_quarantine', { pruneQuarantined: true });
          this.pruneInfo.abandoned.push(`${tag}:fsync_quarantine:abandoned`);
        }
      }
    }
    try { unlinkSync(this.dpath(d.key)); } catch (e) { if (e.code === 'ENOENT') return 0; this.pruneInfo.failed.push(`${tag}:record:${e.code || 'EIO'}`); return 0; }
    this._pruneMem.delete(memKey);
    this._dirSync(this.deliveries); return 1;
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
/** Returns a delivery record generation as a non-negative integer (0 when absent or invalid), the monotonic cycle counter that fences stale writers. */
export const genOf = (r) => (Number.isInteger(r && r.gen) && r.gen >= 0 ? r.gen : 0);
// The owner or session id recorded on a delivery, or null: the evidence an answer's owner must match.
export const deliveryOwnerEvidence = (r) => (r && (r.owner || r.sessionId)) || null;
// THE FENCE. Every record has `inc` (random INCARNATION id, fresh whenever a record is created: a pruned-and-recreated record can never be mistaken for the one an old
// observer saw), `gen` (monotonic CYCLE: bumped by restartCycle) and `tok` (a per-ATTEMPT claim token: random id + monotonic seq, regenerated at EVERY transition into
// `pending` or `sending` - claim, recovery, retry, hold, class fallback, restart). An observation is a `fenceOf(record)`; a write is applied only if `sameAttempt`
// (courier/claim/monitor writers) or `sameCycle` (answer-window waiters, which span several attempts) still holds on a fresh read inside the lock.
/** Regenerates a record per-attempt claim token (monotonic sequence plus random id) at every transition into pending or sending, so older attempts cannot write. */
export const newTok = (r) => { r.tokSeq = (Number.isInteger(r.tokSeq) && r.tokSeq >= 0 ? r.tokSeq : 0) + 1; r.tok = `${r.tokSeq}.${randomBytes(8).toString('hex')}`; return r; };
// Snapshot of a delivery record's cycle identity {inc, gen, tok, owner} used as the fence that later writes must still match.
export const fenceOf = (r) => ({ inc: (r && r.inc) || null, gen: genOf(r), tok: (r && r.tok) || null, owner: (r && r.owner) || null });
// True if the record is still the same incarnation and generation as the observed fence.
export const sameGen = (r, f) => !!r && !!f && (r.inc || null) === f.inc && genOf(r) === f.gen;
// True if the generation matches and the delivery owner is unchanged since the fence was taken.
export const sameCycle = (r, f) => sameGen(r, f) && (r.owner || null) === f.owner;
// True if the cycle matches and the attempt token is unchanged: the strictest fence for courier/claim writers.
export const sameAttempt = (r, f) => sameCycle(r, f) && (r.tok || null) === f.tok;
// WINDOW STATE IS TIED TO THE DELIVERY CYCLE THAT CREATED IT. A tombstone / `.closed` marker / `.stale` copy is stamped with the (inc, gen) of the delivery record at the moment it
// was written (under both locks). A stamp OLDER than the current record (another incarnation, or a lower generation) belongs to a finished cycle: it is STALE - readers ignore it and
// every writer that holds both locks removes it. Unstamped state (main-era files) is never stale: it keeps the old behaviour.
/** Builds the {inc, gen} cycle stamp written onto tombstones and markers, or null for an unstamped main-era record, tying window state to the delivery cycle that created it. */
export const cycleStamp = (r) => (r && r.inc ? { inc: r.inc, gen: genOf(r) } : null);
// True if a cycle stamp belongs to an older incarnation or generation than the record, so readers ignore it and writers remove it.
export const stampStale = (s, rec) => !!(s && typeof s.inc === 'string' && s.inc && rec && rec.inc && (s.inc !== rec.inc || (Number.isInteger(s.gen) ? s.gen : 0) < genOf(rec)));
const readJsonFile = (f) => { try { return JSON.parse(readFileSync(f, 'utf-8')); } catch { return undefined; } };
// A main-era record has no `inc`: cycleStamp() would return null for it forever (tombstones unstamped, crash healing disabled). The first restart / bridge transition under
// d-<key> gives it a random incarnation id, and it is used from then on.
/** Gives a main-era record a random incarnation id on its first transition so cycle stamping and crash healing work for it from then on. */
export const ensureInc = (r) => { if (r && !r.inc) r.inc = randomBytes(8).toString('hex'); return r; };
// Begin a new delivery cycle: bump the generation and clear everything the previous cycle observed (pointer session, owner), logging the stage.
export function restartCycle(r, stage, owner = null) {
  ensureInc(r); newTok(r); r.gen = genOf(r) + 1; r.owner = owner || undefined; r.sessionId = undefined; r.sessionName = undefined; r.sendingAt = undefined;
  r.state = 'pending'; r.attempts = 0; r.nextAttemptAt = 0; r.lastError = undefined; r.resetAt = iso();
  r.deliveredAt = undefined; r.classChecked = undefined; r.altTried = undefined; r.useClass = undefined; r.waitingFor = undefined;
  r.events.push({ t: iso(), stage }); return r;
}
const tms = (x) => { const v = Date.parse(x); return Number.isFinite(v) ? v : 0; };
// Latest of a delivery record's timestamps in epoch ms, used to judge idleness for pruning.
export const lastActivityMs = (d) => Math.max(tms(d.createdAt), tms(d.deliveredAt), tms(d.failedAt), tms(d.resetAt));
// Maximum characters of a session's reply text kept by the reply CLI (longer is truncated with a marker).
export const MAX_REPLY = 16000;                       // the reply CLI truncates a session's text to this (+ the "[truncated]" marker)
// Path of the stored prompt file a session reads for a message in a project.
export const promptFileOf = (project, msgId) => join(project, '.claude', 'agent', 'a2a', 'session-prompts', `${msgId}.txt`);
// Path of the answer file a session writes for a message in a project.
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
/** False when there is no delivery record or the answer's cycle (inc, gen) differs from it, or when the owner the answer observed (a.cycle.owner) is set and differs from the record's owner evidence (including a record with none); the writer (a.owner) is compared only when the record has owner evidence, and absent writer fields are not themselves rejected. */
export const answerStampMatches = (a, rec) => {
  if (!rec || !sameGen(rec, a.cycle)) return false; const ev = deliveryOwnerEvidence(rec);
  if (a.owner && ev && ev !== a.owner) return false;
  if (a.cycle.owner && ev !== a.cycle.owner) return false;
  return true;
};
const stampedAnswer = (a) => !!(a && !a.tombstone && a.cycle && typeof a.cycle === 'object' && !Array.isArray(a.cycle));
/** Classifies an answer as valid, stale (other cycle), foreign (not the active owner's) or unverifiable (stamped answer without a record, or a released, revoked or corrupt binding): unverifiable answers are ignored by readers and must never be treated as removable. */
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
// True if an answer is anything but valid for the current record, so it must not be relayed.
export function staleOwnerAnswer(project, a, rec) { return answerValidity(project, a, rec) !== 'valid'; }
// Describes the FILE CONTENTS only (the window-closed marker is a separate fact: answerWindowClosed). 'none' | 'answer' | 'tombstone' | 'stale' | 'unreadable' (exists but not parseable:
// treated as an answer by callers - fail safe, never re-point). `rec`: the CURRENT delivery record - a tombstone stamped with an older cycle does not exist for it ('none'), an answer
// stamped with another cycle or written by a previous owner is 'stale' (answerValidity).
// ONE READ, ONE DECISION (review round 17): answerRead reads the file ONCE and returns the kind AND the parsed object that kind was decided on, so no caller re-reads the path after
// validating it (a second read could return different bytes). `answer` is set only for kind 'answer'.
/** Reads an answer file once and returns its kind plus the parsed object that decision was made on, so callers never re-read a path that could have changed. */
export function answerRead(file, project = null, rec = undefined) {
  let raw; try { raw = readFileSync(file, 'utf-8'); } catch (e) { return { kind: e.code === 'ENOENT' ? 'none' : 'unreadable' }; }
  let j; try { j = JSON.parse(raw); } catch { return { kind: 'unreadable' }; }
  if (j && j.tombstone === true) return { kind: stampStale(j, rec) ? 'none' : 'tombstone' };
  return staleOwnerAnswer(project, j, rec) ? { kind: 'stale' } : { kind: 'answer', answer: j };
}
// Kind of an answer file (answer, tombstone, stale, unreadable ...) decided from a single read.
export const answerKind = (file, project = null, rec = undefined) => answerRead(file, project, rec).kind;
// May this answer file be MOVED aside by a both-lock writer? Only when it is PROVABLY not live: a previous owner's ('foreign', binding active) or another cycle's ('stale': stamp
// mismatch with the fresh record). A binding that is merely released/revoked/corrupt proves nothing about who wrote an unstamped answer: never moved (readers ignore it meanwhile).
/** True only when an answer file is provably not live (a previous owner while binding is active, or another cycle), so a both-lock writer may move it aside. */
export function answerMovable(project, a, rec) { const v = answerValidity(project, a, rec); return v === 'foreign' || v === 'stale'; }
// True if an answer was written by a previous owner of the delivery (binding active, owner differs).
export function ownerMismatch(project, a, rec) { return answerValidity(project, a, rec) === 'foreign'; }
// ONE serialized step per answer file (an Inbox lock of the project, shared by the worker-side writers: window close, heal, restart, prune). The reply CLI never takes it.
// `opts.create === false` (prune): the project's Inbox is no-create (E_NOSTATE when its locks directory is missing; nothing is (re)made under the project).
/** Runs fn serialized by a per-answer-file lock in the project Inbox, shared by worker-side writers (close, heal, restart, prune) and never taken by the reply CLI. */
export function withAnswerLock(project, file, fn, opts) {
  const key = `answer-${createHash('sha256').update(resolve(file)).digest('hex').slice(0, 32)}`;
  const { create = true, ...lo } = opts || {};
  return new Inbox(inboxRootFor(project), { create }).withLock(key, fn, lo);
}
// (caller holds the answer lock) Move the CURRENT contents aside iff they are provably not live (answerMovable): the file is read, judged and renamed in the same critical section.
// Atomic rename; the quarantined copy is kept for the operator.
// The quarantine copy lives in `<answers>/.quarantine/` (debris by construction, collected by the DebrisSweeper) and names the message and the cycle that moved it.
// H1: the quarantine directory is opened through safeDebrisDir (trusted root = the a2a state dir, so `session-answers` itself must not be a symlink either) and the
// rename TARGET goes through the verified open directory (its SOURCE is a plain path in the canonical directory: not anchored, see docs/TECH-DEBT.md); an unsafe directory throws E_UNSAFE_DIR (nothing moved). The moved entry is stamped with its ARRIVAL time
// (stampArrival: lutimes, never following a symlink) so quarantine retention is measured from the move, not from the file's old mtime.
const staleBase = (file, stamp) => `${basename(file)}.stale-${Date.now()}-${randomBytes(2).toString('hex')}${stamp ? `.${stamp.inc.slice(0, 8)}-g${stamp.gen}` : ''}`;
// rename into the quarantine directory, then make both directory entries durable (warnings only: the move happened)
function moveToQuarantine(file, stamp) {
  const q = openSafeDir(quarantineDirOf(file), { root: dirname(dirname(file)), create: true });
  try {
    // round 23 (item 8): on the non-procfs fallback q.join() is a plain path - the directory is re-verified (same()) right before the rename (a no-op through /proc)
    if (!q.same()) throw Object.assign(new Error(`unsafe directory ${q.dir}: changed before the move`), { code: 'E_UNSAFE_DIR' });
    const to = q.join(staleBase(file, stamp)); renameSync(file, to); stampArrival(to); fsyncDirSafe(dirname(file)); fsyncDirSafe(q.path);
  } finally { q.close(); }
}
// round 23 (item 7): before an exact-name unlink / rename FROM a canonical directory (session-answers, session-prompts) by plain path, the directory and the trusted
// a2a root are lstat-checked (canonicalDirRefusal): a statically symlinked directory is refused (E_UNSAFE_DIR) instead of followed. Not race-free (docs/TECH-DEBT.md).
function assertCanonicalDir(file) {
  const why = canonicalDirRefusal(dirname(file));
  if (why) throw Object.assign(new Error(`unsafe directory ${dirname(file)}: ${why}`), { code: 'E_UNSAFE_DIR', reason: why });
}
// Touch a moved file with lutimes (never following symlinks) so quarantine retention counts from the move.
export function stampArrival(p) { try { const now = new Date(); lutimesSync(p, now, now); } catch { /* best effort: the sweep still needs TTL of observation */ } }
function quarantineLocked(file, project, stamp = null, rec = undefined) {
  let a; try { a = JSON.parse(readFileSync(file, 'utf-8')); } catch { return false; }   // absent/unreadable: nothing provably stale
  if (!a || a.tombstone || !answerMovable(project, a, rec)) return false;
  try { moveToQuarantine(file, stamp); return true; } catch (e) { return e.code === 'ENOENT'; }
}
// (caller holds BOTH locks) Remove window state (tombstone file, .closed marker) stamped with a cycle OLDER than `rec` - garbage left by an interrupted restart - and move aside an
// answer STAMPED with another cycle than `rec` (a reply that raced a restart: it can never be relayed and must not block the current owner's create-once reply). -> true if anything moved.
function healStaleWindowLocked(file, rec) {
  if (!rec) return false; let n = 0; assertCanonicalDir(file);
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
// ---- DEBRIS (round 21 design, hardened in round 22) ----
// Debris = staged temporaries (`<dir>/.staging/`) and quarantine copies (`<answers>/.quarantine/`). Those directories hold NOTHING else, so every entry is debris by
// construction: no name pattern is ever matched and no canonical file can be mistaken for debris.
// SAFETY (round 22, H1): every debris directory is opened through safeDebrisDir (lib/a2a-safe-dir.mjs) before anything is listed, moved or removed in it: the directory
// and every parent below the trusted state root must be real directories (lstat, never a symlink), the directory owned by our uid and not group/world-writable, and
// the opened handle must be the lstat'ed inode. A refused directory is reported once and left alone. Inside a verified directory only NON-directories are unlinked (an
// unlink never follows a symlink: a symlink entry loses the link itself, never its target); a sub-directory is never removed (counted as refused, reported once). On
// Linux every lstat/unlink goes through /proc/self/fd/<fd> of the verified open directory; elsewhere the directory is re-verified before every unlink.
// REMOVAL RULE (immune to wall-clock steps): an entry is removed only when THIS process has observed it unchanged (same name, inode, size, mtimeMs and ctimeMs) in sweeps
// at least `debrisTtlMs()` (floor 10 minutes) apart on a MONOTONIC clock, and it is lstat'ed AGAIN immediately before the unlink (a replaced or re-touched file restarts
// its clock). A wall-clock step changes neither the monotonic clock nor the signature, so it never accelerates a removal. The only wall-clock rule is an absolute bound
// for STAGED files (`.staging` only - never `.quarantine`) that ALREADY EXISTED when this process first swept (a restarted worker has an empty map): such a file whose mtime
// is more than 24 h old is removed when a LATER sweep observes it unchanged too. Quarantine entries are stamped with their ARRIVAL time when moved there (stampArrival),
// and are only ever removed after TTL of observation.
// RESTART: the observation map is in memory; a restarted worker starts it again, so removal then needs two sweeps >= TTL apart (or the 24 h bound for old staged files).
// BOUNDED + PROGRESS: each sweep reads at most DEBRIS_LIST_MAX further names per directory from a RETAINED per-directory directory stream (opendir, never a full
// readdir) that continues where the previous sweep stopped and wraps only at its end, removes at most DEBRIS_DELETE_MAX entries PER DIRECTORY, and stops at
// `budgetMs` (shared fairly). An entry whose removal failed DEBRIS_FAIL_MAX times (e.g. immutable) is skipped for DEBRIS_BACKOFF_MS and reported once. Progress is
// bounded by the budget: a directory whose share of the budget is always exhausted (an extremely slow filesystem) advances only as far as each share allows.
// RESIDUAL: a publisher stalled for more than the TTL between staging and linking can lose its staged file; the CURRENT reply CLI restages (3 stagings in total) and only
// if all three are lost exits 1 with nothing published. A main-era (pre-round-21) publisher does NOT restage: if the one-time legacy migration moves its in-flight temp,
// its link fails and that reply is lost (it reports the failure; the session can answer again).
/** Ten-minute floor on how long the sweeper must observe a debris file unchanged before removal, whatever TTL is configured; the only shorter path is the 24 h bound for old staged files that pre-date the first sweep. */
export const DEBRIS_TTL_FLOOR_MS = 600000;
// Debris retention in ms from A2A_ANSWER_DEBRIS_TTL_MS, never below the 10-minute floor.
export const debrisTtlMs = () => { const v = process.env.A2A_ANSWER_DEBRIS_TTL_MS; const n = v !== undefined && v !== '' && Number(v) >= 0 ? Number(v) : 3600000; return Math.max(n, DEBRIS_TTL_FLOOR_MS); };
/** Wall-clock age (24 h) after which a staged file that already existed at this process's first sweep may be removed once a later sweep sees it unchanged, without waiting for the TTL. */
export const DEBRIS_ABS_MS = 86400000;                // absolute bound (wall clock) for STAGED files that pre-date this process's first sweep
/** Maximum names read from one debris directory stream per sweep, so a huge directory is covered over several sweeps. */
export const DEBRIS_LIST_MAX = 500;
/** Maximum entries removed from one debris directory per sweep (each directory has its own quota). */
export const DEBRIS_DELETE_MAX = 50;
// Upper bound on the debris observation map across all directories.
export const DEBRIS_TRACK_MAX = 20000;                // observation-map bound (all directories)
/** Failed removals of one debris entry tolerated before that entry is skipped for DEBRIS_BACKOFF_MS and reported as stuck. */
export const DEBRIS_FAIL_MAX = 3;
/** How long (6 h) a debris entry whose removal keeps failing is skipped; other entries of the same directory keep progressing. */
export const DEBRIS_BACKOFF_MS = 6 * 3600000;
// the debris directories of one project: answers staging + quarantine, prompts staging. `root` = the trusted state root (the project's a2a dir): every component
// between it and the debris directory is verified too. Default: the canonical directory's parent (then the canonical directory itself is verified).
/** Lists the debris directories of one project (answer staging and quarantine, prompt staging) with the trusted root every path component must be verified against. */
export const debrisDirsOf = (answersDir, promptsDir, root) => [
  { dir: join(answersDir, STAGING), root: root || dirname(answersDir) }, { dir: join(answersDir, QUARANTINE), root: root || dirname(answersDir) },
  ...(promptsDir ? [{ dir: join(promptsDir, STAGING), root: root || dirname(promptsDir) }] : []),
];
const monoMs = monoNow;
// One tracker per process (the worker's session adapter owns one). `mono` / `wall` / `opendir` / `uid` are injectable (tests: controllable monotonic source, fake
// wall clock, spied directory stream, simulated foreign owner).
// FAIRNESS (round 23): every debris directory gets its OWN delete quota (DEBRIS_DELETE_MAX) and an equal share of what is left of the time budget per sweep, and the
// directory the sweep starts with rotates, so a session-fillable directory (answers/.staging) can never starve `.quarantine`, prompts/.staging or deliveries/.staging.
// CURSOR (round 25, item 5): each debris directory keeps a RETAINED directory stream (opendir, like the LegacyMigrator) across sweeps: a sweep reads at most
// DEBRIS_LIST_MAX further names (per-pass entry budget, deadline checked inside the read loop) into a small pending buffer, judges from that buffer, and the next
// sweep continues exactly where this one stopped. The stream wraps (is closed and reopened) ONLY at its end of directory. No skip count exists any more, so
// persistent entries (refused sub-directories, backed-off undeletable files) cannot pin the cursor or hide a tail: every entry of a directory of N names is reached
// within ceil(N / DEBRIS_LIST_MAX) sweeps that get their share of the budget. A resumed stream is used only if the freshly verified directory handle is the same
// inode (dev/ino) the stream was opened on; otherwise it is dropped and the directory restarts from its head.
// REFUSED ENTRIES (sub-directories) live in their own small bounded map (DEBRIS_REFUSED_MAX), never in the observation map, so they cannot saturate it; a refused
// entry is lstat'ed on every visit and re-evaluated as soon as its inode/type changes (a directory replaced by a regular file is judged like any other entry).
// DIAGNOSTICS: totals are cumulative since start; `totals.recent` keeps the latest occurrence (with its wall-clock time) of each refusal/stuck event, so a2a-doctor
// can flag only RECENT problems (round 25, item 8).
/** Cap on the small bounded map of refused debris entries (sub-directories), kept apart from the observation map so they cannot saturate it. */
export const DEBRIS_REFUSED_MAX = 1000;
/** How many of the latest refusal and stuck events the sweeper keeps for diagnostics (a2a-doctor flags only recent problems). */
export const DEBRIS_RECENT_MAX = 20;
/** Minimum interval (1 h) between reports that refused sub-directories exceeded the tracking cap and are only counted. */
export const DEBRIS_UNTRACKED_EVERY_MS = 3600000;
/** Bounded sweeper that removes staging and quarantine files after observing them unchanged for the TTL (age plus unchanged observation, so a publisher stalled longer than that can lose its staged file), refuses unsafe directories and keeps diagnostics. */
export class DebrisSweeper {
  constructor({ mono = monoMs, wall = Date.now, opendir = opendirSync, ttlMs = debrisTtlMs, uid = myUid(), log = null } = {}) {
    this.mono = mono; this.wall = wall; this.opendir = opendir; this.ttlMs = ttlMs; this.uid = uid; this.log = log;
    this.seen = new Map(); this.refused = new Map(); this.streams = new Map(); this.cycle = new Map(); this.reported = new Set(); this.sweeps = 0; this.info = null; this.rot = 0;
    this.totals = { refusedDirs: 0, refusedEntries: 0, stuck: 0, lastRefusedDirs: [], recent: [] };   // cumulative (worker-status.json diagnostics)
  }
  _once(key, msg) { if (this.reported.has(key)) return; if (this.reported.size >= 1000) this.reported.clear(); this.reported.add(key); try { this.log?.(msg); } catch { /* best effort */ } }
  _event(what) {
    const r = this.totals.recent; const i = r.findIndex((x) => x.what === what); if (i >= 0) r.splice(i, 1);
    let at; try { at = new Date(this.wall()).toISOString(); } catch { at = new Date().toISOString(); }
    r.push({ what, at }); if (r.length > DEBRIS_RECENT_MAX) r.shift();
  }
  _closeStream(dir) { const s = this.streams.get(dir); if (!s) return; this.streams.delete(dir); try { s.d.closeSync(); } catch { /* already closed */ } }
  close() { for (const dir of [...this.streams.keys()]) this._closeStream(dir); }
  // -> number removed (details in this.info). `dirs`: strings or { dir, root }. Never throws.
  sweep(dirs, { budgetMs = 2000 } = {}) {
    const ttl = Math.max(typeof this.ttlMs === 'function' ? this.ttlMs() : this.ttlMs, DEBRIS_TTL_FLOOR_MS); const first = this.sweeps === 0; this.sweeps++;
    const t0 = this.mono(); const overAll = () => this.mono() - t0 > budgetMs;
    this.info = { removed: 0, refusedDirs: [], refusedEntries: 0, untrackedRefused: 0, stuck: 0, perDir: {} };
    const list = (dirs || []).map((ent) => (typeof ent === 'string' ? { dir: ent, root: dirname(ent) } : ent));
    const n = list.length; if (!n) return 0;
    const start = this.rot % n; this.rot = (this.rot + 1) % 1000000;   // the starting directory rotates sweep by sweep
    for (let i = 0; i < n; i++) {
      if (overAll()) break;
      const { dir, root } = list[(start + i) % n];
      const h = safeDebrisDir(dir, { root: root || dirname(dir), uid: this.uid, report: !this.log });
      if (!h.ok) {
        this._closeStream(dir);
        if (!h.absent) {
          const tag = `${dir}:${h.reason}`; this.info.refusedDirs.push(tag); this.totals.refusedDirs++;
          this.totals.lastRefusedDirs = [...this.totals.lastRefusedDirs.filter((x) => x !== tag), tag].slice(-10); this._event(`refused_dir:${tag}`);
          this._once(`dir|${dir}|${h.reason}`, `debris: refusing ${dir}: ${h.reason} (nothing listed or removed there)`);
        }
        continue;
      }
      // an equal share of what is left of the budget for each remaining directory (a small directory leaves its unused share to the next ones)
      const d0 = this.mono(); const share = Math.max(1, (budgetMs - (d0 - t0)) / (n - i)); const over = () => overAll() || this.mono() - d0 > share;
      try { this._sweepDir(h, dir, ttl, first, over); } catch { this._closeStream(dir); /* never throws */ } finally { h.close(); }
    }
    this.totals.refusedEntries += this.info.refusedEntries; this.totals.stuck += this.info.stuck;
    if (this.info.untrackedRefused) {
      this.totals.untrackedRefused = this.info.untrackedRefused;   // the latest sweep's count (entries met while the tracking map was full)
      if (this._untrackedAt === undefined || this.mono() - this._untrackedAt >= DEBRIS_UNTRACKED_EVERY_MS) {
        this._untrackedAt = this.mono(); this._event('refused_entries_untracked');
        try { this.log?.(`debris: ${this.info.untrackedRefused} more refused sub-directories than can be tracked (${DEBRIS_REFUSED_MAX}); counted, not reported one by one - left for the operator`); } catch { /* best effort */ }
      }
    }
    return this.info.removed;
  }
  _sweepDir(h, dir, ttl, first, over) {
    const staging = basename(dir) !== QUARANTINE; const cyc = this.cycle.get(dir) || 0;
    let s = this.streams.get(dir);
    if (s && (s.dev !== h.dev || s.ino !== h.ino)) { this._closeStream(dir); s = null; }   // another directory now sits at this path: restart from its head
    if (!s) {
      let d; try { d = this.opendir(h.path); } catch { return; }
      s = { d, dev: h.dev, ino: h.ino, pending: [], eof: false }; this.streams.set(dir, s);
    }
    // per-pass entry budget: read at most DEBRIS_LIST_MAX further names (the pending buffer never exceeds it), deadline checked inside the read loop
    for (let reads = 0; !s.eof && s.pending.length < DEBRIS_LIST_MAX; reads++) {
      if ((reads & 63) === 63 && over()) break;
      let e; try { e = s.d.readSync(); } catch { e = null; }
      if (e === null) { s.eof = true; break; }
      s.pending.push(e.name);
      const id = `${dir}/${e.name}`; const o = this.seen.get(id); if (o) o.cyc = cyc; const rf = this.refused.get(id); if (rf) rf.cyc = cyc;
    }
    let quota = DEBRIS_DELETE_MAX; let removed = 0; let abort = false; let judged = 0;
    while (s.pending.length) {
      if (quota <= 0 || (judged > 0 && over())) break;   // the rest of the buffer is judged first by the next sweep (at least one entry per visit: never stuck)
      judged++;
      const nm = s.pending.shift();
      const id = `${dir}/${nm}`; const o = this.seen.get(id);
      if (o && o.until && this.mono() < o.until) continue;   // an entry in failure backoff: skipped (reported once)
      let st; try { st = lstatSync(h.join(nm)); } catch { this.refused.delete(id); continue; }
      const rf = this.refused.get(id);
      if (st.isDirectory()) {   // never removed (no recursive delete anywhere): left for the operator
        this.info.refusedEntries++; const mark = `${st.dev}:${st.ino}`;
        // round 26 (item 8): the `refused_entry` event (what a2a-doctor's recent-only `debris_refused` alarm reads) is renewed ONLY when the entry is first seen or
        // its inode changed - a persistent, unchanged refused sub-directory ages out of the doctor's window instead of re-alarming on every sweep
        // round 27 (item 4): an entry that cannot be TRACKED (the map is at DEBRIS_REFUSED_MAX) emits no per-entry event - it would look "first seen" on every visit and
        // keep the alarm recent forever; it is counted instead and reported as ONE aggregate `refused_entries_untracked` event, renewed at most once per hour
        if (!rf || rf.mark !== mark) {
          if (rf || this.refused.size < DEBRIS_REFUSED_MAX) { this.refused.set(id, { mark, cyc }); this._event(`refused_entry:${id}`); this._once(`sub|${id}|${mark}`, `debris: ${id} is a directory - never removed by the sweep, left for the operator`); }
          else this.info.untrackedRefused++;
        }
        if (o) this.seen.delete(id);
        continue;
      }
      if (rf) this.refused.delete(id);   // replaced by a non-directory: judged from scratch below
      const sig = `${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`; const now = this.mono();
      if (!o || o.sig !== sig) {   // first sighting (or changed / replaced): the clock (re)starts
        if (o) { o.sig = sig; o.at = now; o.pre = false; } else if (this.seen.size < DEBRIS_TRACK_MAX) this.seen.set(id, { sig, at: now, pre: first, cyc });
        continue;
      }
      const observed = now - o.at >= ttl; const ancient = staging && o.pre && this.wall() - st.mtimeMs > DEBRIS_ABS_MS;
      if (!observed && !ancient) continue;
      // REVALIDATE immediately before the unlink: the same inode and signature, still not a directory, and the directory still the verified one
      let st2; try { st2 = lstatSync(h.join(nm)); } catch { this.seen.delete(id); continue; }
      const sig2 = `${st2.ino}:${st2.size}:${st2.mtimeMs}:${st2.ctimeMs}`;
      if (sig2 !== o.sig || st2.isDirectory()) { o.sig = sig2; o.at = now; o.pre = false; continue; }
      if (!h.same()) { this._once(`moved|${dir}`, `debris: ${dir} changed while it was swept - stopped`); abort = true; break; }
      try { unlinkSync(h.join(nm)); this.seen.delete(id); removed++; quota--; this.info.removed++; }   // a removal spends THIS directory's quota (time stays bounded by `over`)
      catch (e) {
        if (e.code === 'ENOENT') { this.seen.delete(id); continue; }
        o.fails = (o.fails || 0) + 1;
        if (o.fails >= DEBRIS_FAIL_MAX) { o.fails = 0; o.until = this.mono() + DEBRIS_BACKOFF_MS; this.info.stuck++; this._event(`stuck:${id}`); this._once(`stuck|${id}`, `debris: cannot remove ${id} (${e.code || 'error'}) after ${DEBRIS_FAIL_MAX} attempts - skipped for ${DEBRIS_BACKOFF_MS / 3600000} h`); }
      }
    }
    this.info.perDir[dir] = removed;
    if (removed) fsyncDirSafe(h.path);
    if (abort) { this._closeStream(dir); return; }
    if (s.eof && !s.pending.length) {
      // a full pass over the directory ended: the stream wraps (reopened by the next sweep), and entries not listed during this whole cycle are forgotten
      this._closeStream(dir); this.cycle.set(dir, cyc + 1);
      const pre = `${dir}/`; const mine = (id) => id.startsWith(pre) && !id.slice(pre.length).includes('/');
      for (const [id, o] of this.seen) if (mine(id) && o.cyc < cyc) this.seen.delete(id);
      for (const [id, r] of this.refused) if (mine(id) && r.cyc < cyc) this.refused.delete(id);
    }
  }
}
// LEGACY MIGRATION (worker): main-era / earlier-round debris in the CANONICAL directories, recognised ONLY by the exact generated names (anchored regexes), is MOVED into
// the debris directories (`.tmp.*` -> `.staging/`, `.stale-*` -> `.quarantine/` stamped with its arrival time; old `<key>.json.tmp.*` delivery temps and
// `registry.json.tmp.*` registry temps of the bridge dir -> `deliveries/.staging/`, `<bridge>/.staging/`) where the observation rule above collects it. Every directory is
// opened through safeDebrisDir (a symlinked canonical or debris directory is refused). A move never deletes text. A main-era publisher whose in-flight temp is moved
// loses that reply (see RESIDUAL above). BOUNDED + COMPLETE: LegacyMigrator.step() reads at most LEGACY_BATCH names and moves at most LEGACY_MOVE_MAX within
// `budgetMs`, keeping the open directory stream between steps (the worker's timer calls one step per tick), so the WHOLE directory is processed across ticks however
// large it is. A resumed step first re-verifies the directory and its opened targets (same(): a no-op through /proc; on the macOS/Windows path fallback a directory
// swapped between ticks is abandoned and reported in `refused`), and every rename is preceded by same() too (round 23); `done` (logged once by the adapter) = every canonical directory was read to its end. It restarts from the beginning on every worker start.
/** Patterns of pre-staging temporary file names that the legacy migration moves into the staging or quarantine directories. */
export const LEGACY_TMP_RE = [/^\.tmp\.[0-9A-Za-z_-]+\.\d+\.\d+\.[0-9a-f]{12}$/, /^\.tmp\.\d+\.[0-9a-f]{12}$/];
// Patterns of pre-staging debris names (stale answers, delivery and registry temp files) that the legacy migration moves into .staging/.quarantine.
export const LEGACY_STALE_RE = /^[0-9a-f]{64}\.json\.stale-\d{13}-[0-9a-f]{4}(\.[0-9a-f]{8}-g\d+)?$/;
// Pattern of pre-staging delivery-record temp files (<key>.<hex>.json.tmp.*) that the legacy migration moves into staging.
export const LEGACY_DELIVERY_TMP_RE = /^[0-9a-f]{64}\.[0-9a-f]{16}\.json\.tmp\.\d+\.[0-9a-f]{6}$/;
// Pattern of pre-staging registry temp files (registry.json.tmp.*) that the legacy migration moves into staging.
export const LEGACY_REGISTRY_TMP_RE = /^registry\.json\.tmp\.\d+\.[0-9a-f]{6}$/;
/** Maximum directory entry names the legacy migrator reads per step, bounding the work of one step. */
export const LEGACY_BATCH = 5000;
/** Maximum entries the legacy migrator moves per step. */
export const LEGACY_MOVE_MAX = 500;
// the migration plan: [{ dir, root, rules: [[regex, subdir]] }]
export function legacyPlanOf({ answersDir, promptsDir, root, deliveriesDir, bridgeRoot }) {
  const plan = [];
  if (answersDir) plan.push({ dir: answersDir, root: root || dirname(answersDir), rules: [...LEGACY_TMP_RE.map((r) => [r, STAGING]), [LEGACY_STALE_RE, QUARANTINE]] });
  if (promptsDir) plan.push({ dir: promptsDir, root: root || dirname(promptsDir), rules: LEGACY_TMP_RE.map((r) => [r, STAGING]) });
  if (deliveriesDir) plan.push({ dir: deliveriesDir, root: bridgeRoot || dirname(deliveriesDir), rules: [[LEGACY_DELIVERY_TMP_RE, STAGING]] });
  if (bridgeRoot) plan.push({ dir: bridgeRoot, root: dirname(bridgeRoot), rules: [[LEGACY_REGISTRY_TMP_RE, STAGING]] });
  return plan;
}
// Resumable, budgeted migration that moves old-layout temp and stale files into staging/quarantine, re-verifying directories each step.
export class LegacyMigrator {
  constructor(plan) { this.plan = plan || []; this.i = 0; this.cur = null; this.moved = 0; this.done = this.plan.length === 0; this.refused = []; }
  _curStillSafe() { const c = this.cur; if (!c.h.same()) return false; for (const t of c.subs.values()) if (t && !t.same()) return false; return true; }
  _closeCur() {
    const c = this.cur; if (!c) return; this.cur = null;
    if (c.dirty) { fsyncDirSafe(c.h.path); for (const t of c.subs.values()) if (t) fsyncDirSafe(t.path); }
    try { c.d.closeSync(); } catch {} c.h.close(); for (const t of c.subs.values()) if (t) t.close();
  }
  _next() { this._closeCur(); this.i++; if (this.i >= this.plan.length) this.done = true; }
  close() { this._closeCur(); }
  // -> { moved, done }
  step({ budgetMs = 1000, batch = LEGACY_BATCH, moveMax = LEGACY_MOVE_MAX } = {}) {
    const t0 = monoMs(); let moved = 0; let scanned = 0;
    // round 23 (item 8): a stream kept from an earlier tick is resumed only after the directory (and every opened target) is re-verified; on the non-procfs fallback
    // (paths, not descriptors) a directory swapped between ticks is abandoned, never followed
    if (this.cur && !this._curStillSafe()) { this.refused.push(`${this.plan[this.i].dir}:changed_between_steps`); this._next(); }
    while (!this.done && moved < moveMax && scanned < batch && monoMs() - t0 <= budgetMs) {
      const ent = this.plan[this.i];
      if (!this.cur) {
        const h = safeDebrisDir(ent.dir, { root: ent.root, strict: false });
        if (!h.ok) { if (!h.absent) this.refused.push(`${ent.dir}:${h.reason}`); this._next(); continue; }
        let d; try { d = opendirSync(h.path); } catch { h.close(); this._next(); continue; }
        this.cur = { h, d, subs: new Map(), dirty: false };
      }
      let e; try { e = this.cur.d.readSync(); } catch { e = null; }
      if (e === null) { this._next(); continue; }
      scanned++;
      const nm = e.name; const rule = ent.rules.find(([re]) => re.test(nm)); if (!rule) continue;
      const sub = rule[1]; let t = this.cur.subs.get(sub);
      if (t === undefined) { t = safeDebrisDir(join(ent.dir, sub), { root: ent.root, create: true }); if (!t.ok) { this.refused.push(`${join(ent.dir, sub)}:${t.reason}`); t = null; } this.cur.subs.set(sub, t); }
      if (!t) continue;
      if (!this.cur.h.same() || !t.same()) { this.refused.push(`${ent.dir}:changed_during_step`); this._next(); continue; }   // re-verified before EVERY rename (no-op through /proc)
      try { renameSync(this.cur.h.join(nm), t.join(nm)); if (sub === QUARANTINE) stampArrival(t.join(nm)); moved++; this.cur.dirty = true; } catch { /* gone or not movable: left alone */ }
    }
    if (this.cur && this.cur.dirty) { fsyncDirSafe(this.cur.h.path); for (const t of this.cur.subs.values()) if (t) fsyncDirSafe(t.path); this.cur.dirty = false; }
    if (this.refused.length > 20) this.refused = this.refused.slice(-20);
    this.moved += moved; return { moved, done: this.done };
  }
}
// one bounded migration pass of an answers/prompts pair (compat wrapper; the adapter steps a LegacyMigrator across timer ticks) -> number moved
export function migrateLegacyDebris(answersDir, promptsDir, { budgetMs = 1000, root } = {}) {
  const m = new LegacyMigrator(legacyPlanOf({ answersDir, promptsDir, root }));
  try { return m.step({ budgetMs, batch: Infinity }).moved; } finally { m.close(); }
}
// Move a stale (previous-owner) answer file aside so the CURRENT owner can answer (create-once would otherwise refuse with "already answered").
// `expect` is REQUIRED: it runs inside the answer lock; a falsy result moves nothing. -> true if a stale answer was quarantined. (TEST/OPERATOR SEAM)
const needExpect = (f, who) => { if (typeof f !== 'function') throw new TypeError(`${who}: an expect/check function is required (every answer-file writer carries a fence)`); };
// Move a previous owner's stale answer aside under the answer lock so the current owner can answer; expect() must approve first.
export function quarantineStaleAnswer(file, project, expect) { needExpect(expect, 'quarantineStaleAnswer'); return withAnswerLock(project, file, () => (expect() ? quarantineLocked(file, project) : false)); }
// Publish an answer under the answer lock: quarantine a previous owner's stale answer, then create-once. -> true if this call created it.
// (TEST/OPERATOR SEAM: answer lock only. NO production caller - the reply CLI publishes lock-free through publishSessionAnswer; a grep test enforces it.)
/** Publishes an answer create-once under the answer lock after quarantining a stale one and returns durability details, a test and operator seam with no production caller. */
export function publishAnswerOnceEx(file, project, content, check) {
  needExpect(check, 'publishAnswerOnce');
  return withAnswerLock(project, file, () => {
    if (!check()) return { result: null, durable: true };
    if (answerWindowClosed(file)) return { result: false, durable: true };
    quarantineLocked(file, project);
    const c = createOnceFileEx(file, content); return { result: c.created, durable: c.durable, ...(c.warning ? { warning: c.warning } : {}) };
  });
}
// Publish an answer under the answer lock (quarantining a stale one first), create-once; true if this call created it.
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
/** Decides the answer window status (closed, tombstone, answered, open) for the current cycle and returns the answer object the decision used. */
export function answerStatusRead(file, project = null, rec = undefined) {
  if (answerWindowClosed(file, rec)) return { status: 'closed' };
  const r = answerRead(file, project, rec);
  return r.kind === 'tombstone' ? { status: 'tombstone' } : r.kind === 'answer' ? { status: 'answered', answer: r.answer } : r.kind === 'unreadable' ? { status: 'answered' } : { status: 'open' };
}
// Window status of an answer file (open, answered, tombstone, closed) as a plain string.
export const answerStatus = (file, project = null, rec = undefined) => answerStatusRead(file, project, rec).status;
// I1 - THE ONE window verdict for every consumer that decides "may this session still answer / what do I tell it" (the reply CLI and `read`): one call, the CURRENT delivery record,
// cycle/owner-aware. `ended` = the window is closed / tombstoned for THIS cycle; `status` = answerStatus. Never raw file existence, never a raw read of the answer file.
/** The single answer-window decision for the reply CLI and read: given the current delivery record it reports whether the window ended for this cycle and its status. */
export function windowVerdict(file, project, rec) {
  const status = answerStatus(file, project, rec);
  return { status, ended: status === 'closed' || status === 'tombstone' };
}
// The native_ref of the project's active identity binding, or null when absent, corrupt or not active.
export const activeOwner = (project) => { const b = project ? bindingDoc(project) : null; return b && !b.corrupt && b.state === 'active' && b.native_ref ? b.native_ref : null; };
// (caller holds the answer lock) Reopen a closed window from a FRESH read. Two independent facts: (1) the file - only a TOMBSTONE is removed; a provably-not-live answer (previous owner /
// another cycle: answerMovable) is MOVED to a quarantine copy; a genuine answer or unreadable file is never touched; (2) the closed marker - removed when no
// genuine/unverifiable answer remains under it, OR when the genuine answer under it belongs to the CURRENT active binding's session with a valid epoch (a
// release landed between that answer and the worker's read, the worker closed the window on a stale view, the same session re-attached: its answer is real and
// must be relayed - for an UNSTAMPED answer; a stamped one of the old epoch is foreign). -> { cleared, markerReleased }
// `dry` = PURE plan (nothing touched): { cleared, markerReleased, open } where `open` = the window WOULD be open afterwards (no genuine/unverifiable answer remains).
function reopenLocked(file, project, dry = false, rec = undefined) {
  const res = { cleared: false, markerReleased: false, open: false }; let raw = null;
  if (!dry) assertCanonicalDir(file);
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
/** Closes a delivery answer window with a create-once tombstone (or a .closed marker) under the answer lock after expect() approves, test and operator seam only. */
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
// True if the message's inbox ledger record is still non-terminal; unknown is closed, unreadable is open (fail safe).
export function inboxOpen(project, msgId) {
  let raw; try { raw = readFileSync(join(project, '.claude', 'agent', 'a2a', 'inbox', `${msgId}.json`), 'utf-8'); } catch (e) { return e.code === 'ENOENT' ? false : true; }
  try { return OPEN_STATES.includes(JSON.parse(raw).state); } catch { return true; }
}

// ONE publishability rule for a session's answer (reply CLI), judged on ONE fresh snapshot of the delivery record (`dNow`), read-only. `observed` = what the CLI saw before its (possibly
// slow) stdin read: { owner, epoch|null, fence:{inc,gen}, reg:{pid,sessionId} }. The inbox record must also be NOT terminal/ambiguous: a reply the worker will never consume is refused.
const CONSUMED = ['finished', 'reply_queued', 'replied'];   // inbox states that prove the worker already took the answer
// Inbox states in which the worker will never consume an answer, so a reply is refused.
export const INBOX_CLOSED = ['skipped', 'denied', 'review', 'quarantined', 'failed', 'ambiguous', 'needs_approval'];
const INBOX_OPEN = ['queued', 'leased', 'dispatched', 'started'];   // affirmative "the worker has not taken the answer yet and will": the only evidence (besides consumption) for exit 0
const inboxRecord = (project, msgId) => { try { const j = JSON.parse(readFileSync(join(project, '.claude', 'agent', 'a2a', 'inbox', `${msgId}.json`), 'utf-8')); return j && typeof j === 'object' ? j : null; } catch { return null; } };
const inboxState = (project, msgId) => { const j = inboxRecord(project, msgId); return j && typeof j.state === 'string' ? j.state : null; };
// the worker records sha256(answer text)[:12] on the `finished` event: consumption evidence is only evidence for THIS answer when it matches
const answerSha12 = (text) => createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 12);
// Consumption evidence = the LAST `finished` event AFTER the LAST `rewind:*` event (an operator requeue starts a new attempt: what an earlier attempt consumed is history), recorded by the
// worker's single markConsumed (answerSha + the delivery cycle {inc, gen} the answer belonged to). -> { sha, cycle|null } | null
/** Extracts consumption evidence (answer hash and cycle) from the last finished event after the last rewind event, so an earlier attempt is history and not proof. */
export const consumedEvidence = (rec) => {
  const ev = rec && Array.isArray(rec.events) ? rec.events : []; let from = 0; for (let i = ev.length - 1; i >= 0; i--) if (ev[i] && typeof ev[i].stage === 'string' && ev[i].stage.startsWith('rewind:')) { from = i + 1; break; }
  for (let i = ev.length - 1; i >= from; i--) { const e = ev[i]; if (e && e.stage === 'finished' && typeof e.answerSha === 'string') return { sha: e.answerSha, cycle: e.cycle && typeof e.cycle === 'object' ? e.cycle : null }; }
  return null;
};
// Does the inbox record prove that the worker consumed exactly THIS answer? `doc` = the answer document the PUBLISHER wrote. The text hash must match, AND when the document is
// STAMPED (doc.cycle) the evidence must carry the SAME (inc, gen): evidence without a cycle (an unstamped answer, or an older worker) is not evidence for a stamped answer.
// An unstamped document (main-era publisher) binds by hash only. (The evidence is the cycle of the answer the worker actually read, not the publisher's later view of the record.)
/** True when the inbox record proves the worker consumed exactly this answer, matching the text hash and, for a stamped answer, the same incarnation and generation. */
export const consumedAnswerMatches = (ir, doc) => {
  const e = consumedEvidence(ir); if (!e || !doc || e.sha !== answerSha12(doc.text)) return false;
  if (doc.cycle && typeof doc.cycle === 'object') return !!(e.cycle && e.cycle.inc === doc.cycle.inc && e.cycle.gen === doc.cycle.gen);
  return true;
};
// Single read-only rule deciding whether a session answer may be published, judged on one fresh delivery snapshot.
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
/** Lock-free publication path of the reply CLI that links a create-once answer then rechecks validity against a fresh record, returning published, uncertain, ended, answered, refused or busy and never resending. */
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

// True if a process with this pid exists (EPERM counts as alive).
export function pidAlive(pid) { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

// The session that is running THIS process: Claude Code exports its inbox socket path to hooks and Bash
// commands (CLAUDE_CODE_MESSAGING_SOCKET=…/<pid>.sock). The per-session metadata file (never the .key
// credential beside it) gives the stable sessionId and the current display name.
/** Identifies the Claude Code session running this process from its messaging socket path, reading the per-session metadata file (never the credential) for session id and display name. */
export function selfSession(env = process.env, pidOverride) {
  let pid = pidOverride;
  if (!pid && env.CLAUDE_CODE_MESSAGING_SOCKET) { const m = /\/(\d+)\.sock$/.exec(env.CLAUDE_CODE_MESSAGING_SOCKET); if (m) pid = Number(m[1]); }
  if (!pid) return null;
  const j = readSessionFile(pid); if (!j || !pidAlive(pid)) return null;
  return { pid, sessionId: j.sessionId, name: j.name, cwd: j.cwd, status: j.status };
}
// Read and parse a Claude Code session metadata file by pid; null if missing or invalid.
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
/** Returns a copy of the environment without the registering session identity (messaging socket, token, session id) so the bridge and courier never act as children of that session. */
export function cleanEnv(env = process.env) {
  const o = { ...env }; for (const k of Object.keys(o)) if (/^CLAUDE_CODE_(MESSAGING|SESSION|CHILD)/.test(k) || k === 'CLAUDE_PID' || k === 'CLAUDECODE') delete o[k]; return o;
}

// Quote a string for safe shell use, leaving simple tokens bare.
export function shellQuote(s) { return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`; }
