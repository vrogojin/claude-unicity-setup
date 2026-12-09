#!/usr/bin/env node
// a2a-inbox.mjs — durable inbound A2A spool + lifecycle ledger.
//
// The durable half of intake: one file per message keyed by the canonical relay event id (no shared
// read-modify-write file, no cap eviction), created with link(2) so a duplicate id never overwrites a
// record, data + directory fsync'd BEFORE put() returns (the daemon marks an id seen / advances its replay
// cursor only after that), under <project>/.claude/agent/a2a/ (persistent, 0700), NOT /tmp.
//
// AUTHORIZATION IS NOT DECIDED HERE: classify-inbound.sh + agent-registry.sh stay the only
// authorization/SIF/quarantine decision-makers; this ledger records their verdict and the lifecycle.
//
// Lifecycle (per message id) — each stage is stamped once, separately, with a timestamp:
//   received -> classified -> queued -> leased -> dispatched -> started -> finished
//            -> reply_queued -> replied
// Terminal/side states: skipped | denied | review | quarantined | failed | ambiguous |
//                       needs_approval | loop_suppressed
// The ledger NEVER claims exactly-once execution: a crash between `dispatched` and `finished`
// leaves the record at `dispatched`/`started`, which the worker treats as AMBIGUOUS (see
// docs/a2a-wake.md) rather than silently re-running potentially side-effecting work.

import {
  realpathSync, mkdirSync, openSync, closeSync, writeSync, fsyncSync, linkSync, unlinkSync, renameSync,
  readFileSync, readlinkSync, writeFileSync, readdirSync, fstatSync, readSync, statSync, lstatSync, existsSync, rmdirSync, constants as FS,
} from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';

// Version of the on-disk ledger record format.
export const SCHEMA_VERSION = 1;
// Ordered delivery lifecycle stages of an inbound message, from received to replied.
export const STAGES = ['received', 'classified', 'queued', 'leased', 'dispatched', 'started', 'finished', 'reply_queued', 'replied'];
// Milestones are stamped like stages (r.stages[name] + an event) but NEVER move r.state: older code that switches on `state` is unaffected and
// existing ledgers load unchanged. `adapter_accepted` = the harness took the message (not proof the model woke); `peer_receipt` = the peer confirmed.
/** Delivery milestones stamped like stages but never moving the record state, so older code switching on state and existing ledgers are unaffected. */
export const MILESTONES = ['adapter_accepted', 'peer_receipt'];
/** The states in which a ledger record is finished with no further processing: skipped, denied, review, quarantined, failed, ambiguous, needs_approval, loop_suppressed, and context_only (a thread message handed over as context only, which still counts as delivered for the thread gate). */
export const TERMINALS = ['skipped', 'denied', 'review', 'quarantined', 'failed', 'ambiguous', 'needs_approval', 'loop_suppressed', 'context_only'];
// The same 64-hex pattern as HEX64 in a2a-binding.mjs, kept private on purpose: this module is used standalone (the hooks find it next to sphere-helper.mjs, and tests copy it on its own), so it imports no sibling.
const HEX64 = /^[0-9a-f]{64}$/;
const SAFE_KEY = /^[A-Za-z0-9._-]{1,128}$/;

// The A2A state root of a project: <project>/.claude/agent/a2a.
export function inboxRootFor(projectDir) {
  return resolve(projectDir, '.claude', 'agent', 'a2a');
}

function nowIso() { return new Date().toISOString(); }

/** Fsyncs a directory so a newly created or renamed entry in it survives a crash; only EINVAL, EPERM, ENOTSUP and EISDIR (platforms that refuse it) are tolerated, every other error is thrown. */
export function fsyncDir(dir) {
  // Directory fsync makes the new directory entry itself durable. Not supported everywhere
  // (some platforms refuse O_RDONLY fsync on dirs) — best effort there, mandatory elsewhere.
  let fd;
  try { fd = openSync(dir, FS.O_RDONLY); fsyncSync(fd); } catch (e) {
    if (!['EINVAL', 'EPERM', 'ENOTSUP', 'EISDIR'].includes(e.code)) throw e;
  } finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
}

// fsync an existing file BY PATH (the duplicate-success paths: the file was published by someone else, possibly a moment ago).
function fsyncPath(path) {
  let fd;
  try { fd = openSync(path, FS.O_RDONLY); fsyncSync(fd); } catch (e) {
    if (e.code === 'ENOENT') return;   // vanished (pruned/replaced): nothing left to make durable
    if (!['EINVAL', 'EPERM', 'ENOTSUP', 'EISDIR'].includes(e.code)) throw e;
  } finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
}

// mkdir -p that also makes every NEWLY created directory entry durable (fsync of each new directory's parent).
function mkdirDurable(dir, mode = 0o700) {
  const missing = [];
  for (let d = resolve(dir); !existsSync(d); d = dirname(d)) { missing.push(d); if (dirname(d) === d) break; }
  if (!missing.length) return;
  mkdirSync(dir, { recursive: true, mode });
  for (const d of missing) fsyncDir(dirname(d));   // the new entry `d` lives in dirname(d)
}

// Thrown by a fenced mutation whose claim token is no longer the one on the record (another worker owns it now).
export class FenceError extends Error { constructor(msg) { super(msg); this.code = 'E_FENCE'; } }

// LOCK DIRECTORY REMOVAL (round 23, item 1; round 25, items 1-2): never recursive, and never THROUGH a symlink. Before anything descends into a lock directory, a
// grave or a steal guard, it is lstat()ed: it must be a REAL directory (not a symlink) owned by our uid. A symlink or other non-directory at that path is never a lock
// (withLock only ever mkdir's real directories): only the entry ITSELF is unlinked (unlink never follows a symlink and never removes a directory), never its target,
// and it is reported. A foreign-owned directory is never descended into (reported, left). A real lock directory holds exactly one file, `owner` (written by withLock
// with O_EXCL); it is removed by unlinking THAT file and then rmdir of the (now empty) directory. Anything else inside makes rmdir fail with ENOTEMPTY: the directory
// is LEFT and reported once. An ownerless lock dir is reclaimed by the serialized steal path (renamed to a `.stale.*` grave), and a stale steal guard that cannot be
// rmdir'ed (a stray file inside) is renamed aside to a `.steal.grave.*` grave (reclaimGuard: identity re-checked in the same step as the rename, minimum age 30 s, grave
// verified afterwards), so such a leftover does not block the lock. A FOREIGN-owned lock directory or guard is never read, renamed or removed (round 26). Graves keep their contents for the
// operator; when there are more than LOCK_GRAVE_MAX, the oldest EMPTY ones are removed (rmdir only). The one leftover that DOES block: an entry at the lock path that
// cannot be unlinked/renamed at all (permissions, immutable flag) - reported, and the waiter times out with that report.
// THREAT MODEL: static planting only. A same-user process that swaps the path between the lstat and the unlink is out of scope (docs/a2a-identity-model.md).
const lockLeftovers = new Map();
/** Lock obstructions that could not be cleared (foreign owner, immutable): [{ path, code, at }], newest last, for worker and bridge status. */
export const lockLeftoverReports = () => [...lockLeftovers.values()];
// Cap on parked stale-lock leftovers kept beside a lock path before the oldest empty ones are removed.
export const LOCK_GRAVE_MAX = 32;
const GRAVE_RE = /\.lock\.(stale|steal\.grave)\.\d+\.[0-9a-f]{8}$/;
// round 27 (item 6a): each report keeps its FIRST time (`firstAt`) next to the latest (`at`), so a2a-doctor can tell a lock that has been blocked by a foreign-owned
// directory for minutes from a momentary one; `uid` = the owning uid of a foreign directory (from lstat only).
// round 28 (item 2): a `foreign_owner` report is keyed by the obstruction's INCARNATION (path, dev, ino, uid): a foreign directory that is released and replaced
// later by another one (new inode or uid) starts a NEW report with its own firstAt (the old one is dropped), and clearForeignLockReport() drops the report as soon as
// the path is seen free / ours again (lock acquired, or no longer foreign) - an old age is never inherited.
function reportLockLeftover(path, code, uid = null, inc = null) {
  const foreign = code === 'foreign_owner';
  const k = foreign ? `${path}|${code}|${inc}|${uid}` : `${path}|${code}`;
  if (foreign) for (const [kk, v] of lockLeftovers) if (kk !== k && v.path === path && v.code === code) lockLeftovers.delete(kk);   // another incarnation: superseded
  const prev = lockLeftovers.get(k); const first = !prev;
  lockLeftovers.delete(k); if (lockLeftovers.size >= 100) lockLeftovers.delete(lockLeftovers.keys().next().value);
  const at = nowIso();
  lockLeftovers.set(k, { path, code, at, firstAt: prev && prev.firstAt ? prev.firstAt : at, ...(Number.isInteger(uid) ? { uid } : {}) });
  if (!first) return;
  const what = code === 'foreign_owner' ? `a directory owned by another uid${Number.isInteger(uid) ? ` (${uid})` : ''}: its holder was NOT inspected (it may be a live process of that user or a crashed one); never read, renamed or removed here - it blocks this lock until its owner releases it or the operator removes it`
    : /unlinked$/.test(code) ? 'a non-directory at a lock path: the entry itself was unlinked (its target, if a symlink, was not touched)'
    : /parked$/.test(code) ? 'a stale steal guard holding other entries was renamed aside to a grave (contents kept for the operator)'
      : code === 'guard_restored' ? 'a steal guard that replaced the one judged stale was moved by mistake and renamed back (nothing else touched)'
        : code === 'guard_misparked' ? 'a steal guard that replaced the one judged stale was moved and could not be renamed back (the name is taken): left in this grave for the operator'
      : 'not removed; left for the operator (nothing outside it was touched)';
  try { process.stderr.write(`[a2a] lock path ${path} (${code}): ${what}\n`); } catch { /* no stderr */ }
}
const uidOf = (p) => { try { return lstatSync(p).uid; } catch { return null; } };
// the obstruction is gone (the path is free or a directory of ours): its foreign_owner report ends here
export function clearForeignLockReport(path) { if (!lockLeftovers.size) return; for (const [k, v] of lockLeftovers) if (v.path === path && v.code === 'foreign_owner') lockLeftovers.delete(k); }
// report a foreign-owned directory at a lock path with its incarnation (dev:ino) and owning uid (lstat only: never read or descended into)
function reportForeign(p) { let st = null; try { st = lstatSync(p); } catch { /* vanished: reported without an incarnation */ } reportLockLeftover(p, 'foreign_owner', st ? st.uid : null, st ? `${st.dev}:${st.ino}` : null); }
let lockUidOverride; // test seam (round 26, item 4): simulate another uid's directories without root
// Test seam: simulate another uid owning lock directories without needing root; returns the previous override.
export function _setLockUidForTest(u) { const o = lockUidOverride; lockUidOverride = u; return o; }
const lockUid = () => (lockUidOverride !== undefined ? lockUidOverride : typeof process.getuid === 'function' ? process.getuid() : null);
// Round 26 (item 2) / round 27 (item 6b): a steal guard is reclaimed only when its AGE is at least GUARD_MIN_AGE_MS (a freshly created live guard is never touched)
// AND it has been observed unchanged for GUARD_OBSERVE_MS of our monotonic time. AGE = max(wall age, monotonic observation): the wall age is clamped at 0 (an mtime in
// the FUTURE - clock skew, a backward clock step - counts as "now", it never extends the block), and the monotonic observation of the same incarnation (lockWatch,
// kept across withLock calls, so short-lived callers accumulate it) is itself a lower bound on the guard's real age. Total block of a dead stealer's guard: at most
// max(GUARD_MIN_AGE_MS, GUARD_OBSERVE_MS) of observation by one process (30 s; well under the 5-minute cap). Test seam: _setGuardTimingForTest.
let GUARD_MIN_AGE_MS = 30000; let GUARD_OBSERVE_MS = 5000;
// Test seam: shorten the steal-guard minimum age and observation windows; returns the previous values.
export function _setGuardTimingForTest({ minAgeMs, observeMs } = {}) { const o = { minAgeMs: GUARD_MIN_AGE_MS, observeMs: GUARD_OBSERVE_MS }; if (minAgeMs !== undefined) GUARD_MIN_AGE_MS = minAgeMs; if (observeMs !== undefined) GUARD_OBSERVE_MS = observeMs; return o; }
const guardAgeOk = (mtimeMs, observedMs) => Math.max(Math.max(0, Date.now() - mtimeMs), observedMs) >= GUARD_MIN_AGE_MS;
// Round 26 (item 2): reclaim a STALE steal guard by parking it aside, serialized against every other contender's reclaim:
//  * the guard is lstat()ed IMMEDIATELY before the rename and must still be the very incarnation (dev, ino, mtime) the caller observed, a real directory of ours,
//    and at least GUARD_MIN_AGE_MS old;
//  * after the rename the GRAVE is lstat()ed: if its (dev, ino) is not the observed one we moved someone else's (live) guard in the window between the lstat and the
//    rename; it is renamed BACK only if the guard name is still free (lstat ENOENT immediately before), else the grave is left and reported (`guard_misparked`);
//  * a parked grave of the observed incarnation is rmdir'ed when empty, else kept for the operator (`stale_guard_parked`).
// RESIDUAL: rename(2) has no no-replace mode for directories in node, so the rename-back is lstat-then-rename (a same-user process racing it is out of scope).
// -> true if the observed guard was removed or parked
function reclaimGuard(guard, obs) {
  let pre; try { pre = lstatSync(guard); } catch { return false; }
  const u = lockUid();
  if (pre.isSymbolicLink() || !pre.isDirectory() || (u != null && pre.uid !== u)) return false;
  if (pre.dev !== obs.dev || pre.ino !== obs.ino || pre.mtimeMs !== obs.mtimeMs) return false;
  if (!guardAgeOk(pre.mtimeMs, obs.observedMs || 0)) return false;
  const grave = `${guard}.grave.${process.pid}.${randomBytes(4).toString('hex')}`;
  try { renameSync(guard, grave); } catch { return false; }
  let post = null; try { post = lstatSync(grave); } catch { /* vanished */ }
  if (!post || post.dev !== obs.dev || post.ino !== obs.ino) {
    if (!post) return false;
    let free = false; try { lstatSync(guard); } catch (e) { free = e.code === 'ENOENT'; }
    if (free) { try { renameSync(grave, guard); reportLockLeftover(guard, 'guard_restored'); return false; } catch { /* fall through */ } }
    reportLockLeftover(grave, 'guard_misparked'); return false;
  }
  try { rmdirSync(grave); } catch { reportLockLeftover(guard, 'stale_guard_parked'); }
  pruneLockGraves(dirname(guard));
  return true;
}
// -> 'dir' (a real directory owned by us) | 'absent' | 'foreign' (a real directory, another uid) | 'other' (symlink / file / socket ...) | 'error'
function lockKind(p) {
  let st; try { st = lstatSync(p); } catch (e) { return e.code === 'ENOENT' ? 'absent' : 'error'; }
  if (st.isSymbolicLink() || !st.isDirectory()) return 'other';
  const u = lockUid(); if (u != null && st.uid !== u) return 'foreign';
  return 'dir';
}
// a non-directory at a lock path: unlink ONLY that entry (never its target). -> true if it is gone
function unlinkNonDir(p) {
  try { unlinkSync(p); reportLockLeftover(p, 'not_a_directory_unlinked'); return true; }
  catch (e) { if (e.code === 'ENOENT') return true; reportLockLeftover(p, `not_a_directory_${e.code || 'error'}`); return false; }
}
// -> null to proceed with a real, own directory; otherwise the boolean result for the caller (removed / not removed)
function lockGate(d) {
  const k = lockKind(d);
  if (k === 'dir' || k === 'absent') clearForeignLockReport(d);   // round 29: never on 'error' (state unknown)
  if (k === 'dir') return null;
  if (k === 'absent') return true;
  if (k === 'other') return unlinkNonDir(d);
  if (k === 'foreign') reportForeign(d); else reportLockLeftover(d, 'lstat_failed'); return false;
}
function removeEmptyDir(d) {
  const g = lockGate(d); if (g !== null) return g;
  try { rmdirSync(d); return true; } catch (e) { if (e.code === 'ENOENT') return true; reportLockLeftover(d, e.code || 'error'); return false; }
}
function removeLockDir(d) {
  const g = lockGate(d); if (g !== null) return g;   // a symlink is never descended into: its target's `owner` is not ours
  try { unlinkSync(join(d, 'owner')); } catch (e) { if (e.code !== 'ENOENT') { reportLockLeftover(d, `owner_${e.code || 'error'}`); return false; } }
  return removeEmptyDir(d);
}
// bounded graves: when the locks directory holds more than LOCK_GRAVE_MAX graves, the oldest EMPTY ones are removed (rmdir: a grave with contents is never emptied)
function pruneLockGraves(locksDir) {
  let names; try { names = readdirSync(locksDir).filter((n) => GRAVE_RE.test(n)); } catch { return; }
  if (names.length <= LOCK_GRAVE_MAX) return;
  const aged = []; for (const n of names) { try { const st = lstatSync(join(locksDir, n)); aged.push([st.mtimeMs, n]); } catch { /* gone */ } }
  aged.sort((a, b) => a[0] - b[0]); let count = aged.length;
  for (const [, n] of aged) {
    if (count <= LOCK_GRAVE_MAX) break;
    const p = join(locksDir, n); const k = lockKind(p);
    if (k === 'dir') { try { rmdirSync(p); count--; } catch { /* holds leftovers: kept for the operator */ } }
    else if (k === 'other') { if (unlinkNonDir(p)) count--; } else if (k === 'absent') count--;
  }
  if (count > LOCK_GRAVE_MAX) reportLockLeftover(locksDir, 'lock_graves_with_contents');
}
// rename a lock path aside to a grave (rename never descends and never follows a symlink: the entry itself moves). -> grave path | null
function parkAside(p, kind) {
  const grave = `${p}.${kind}.${process.pid}.${randomBytes(4).toString('hex')}`;
  try { renameSync(p, grave); } catch { return null; }
  pruneLockGraves(dirname(p)); return grave;
}
/** Creates a NEW file exclusively (O_EXCL) and fsyncs its data; it does not fsync the directory entry, so the caller must call fsyncDir before treating the record as published. */
export function writeFileDurable(path, data, mode = 0o600) {
  const fd = openSync(path, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, mode);
  try { writeSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
}

// Canonical message id. A relay-delivered message always carries the 64-hex Nostr event id
// (the OUTER wrap id for NIP-59 DMs) — that is the identity: the same id arriving live, via
// replay, or via a retry is ONE message, while two distinct events with byte-identical text
// have different ids and stay distinct. Only a message with no usable relay id gets a
// synthetic content id (documented limitation: identical text in the same second collapses).
/** Returns the canonical message identity: the relay event id (outer wrap id for NIP-59) so live, replayed and retried copies dedupe to one message; a message without a usable 64-hex relay id gets a synthetic hash of type, sender, time and text, under which identical messages collapse. */
export function canonicalId(msg) {
  if (msg && typeof msg.id === 'string' && HEX64.test(msg.id)) return { id: msg.id, synthetic: false };
  const basis = JSON.stringify([msg?.type || '', msg?.from || msg?.pubkey || '', msg?.wrap_created_at ?? msg?.created_at ?? '', msg?.content ?? msg?.body ?? '']);
  return { id: createHash('sha256').update(basis).digest('hex'), synthetic: true };
}

// Logical conversation / correlation id. A peer-supplied envelope MAY carry one; it is only a
// correlation label (never an identity, never a path). Sanitised to a short safe token; absent
// -> the message's own id starts a new conversation.
/** Derives the logical conversation id from a peer envelope (sanitised to a short safe token, never an identity or path), falling back to the message own id to start a new conversation. */
export function correlationOf(body, fallbackId) {
  try {
    const o = typeof body === 'string' ? JSON.parse(body) : body;
    if (o && typeof o === 'object') {
      const c = o.correlationId ?? o.conversationId ?? o.corrId ?? o.inReplyTo;
      if (typeof c === 'string' && SAFE_KEY.test(c)) return c;
    }
  } catch {}
  return fallbackId;
}

// Sender-chosen envelope id, taken from the SIGNED message content (a2a envelope `id`). Because it
// is inside the authenticated payload it survives a relay re-wrapping the same ciphertext under a
// new outer event id, so it is the right alias for "same logical message, new outer id". Distinct
// messages with identical text carry distinct envelope ids and therefore stay distinct. Plain-text
// DMs have no such id: they dedup on the outer event id only (documented residual: a hostile relay
// can cause one extra delivery of a plain-text DM by re-wrapping it).
/** Extracts the envelope id of an a2a message, the alias for the same logical message arriving under a new outer wrap id; plain-text DMs have none and dedupe on the outer id only. */
export function envelopeIdOf(body) {
  try {
    const o = typeof body === 'string' ? JSON.parse(body) : body;
    if (o && typeof o === 'object' && typeof o.id === 'string' && SAFE_KEY.test(o.id)) return o.id;
  } catch {}
  return null;
}

// The original daemon message, WITHOUT the body fields that duplicate `rec.body` (a 40 KB message used to be stored twice). rawBodyKeys names the
// fields to restore; a field whose value differs from `body` stays in raw untouched. Old records (full raw, no rawBodyKeys) replay unchanged.
/** Returns the original daemon message minus body fields that duplicate the record body, so large messages are not stored twice; old full-raw records still replay unchanged. */
export function compactRaw(msg, body) {
  if (!msg || typeof msg !== 'object') return { raw: msg };
  const raw = { ...msg }; const keys = [];
  for (const k of ['content', 'body']) if (typeof raw[k] === 'string' && raw[k] === body && body !== '') { keys.push(k); delete raw[k]; }
  return keys.length ? { raw, rawBodyKeys: keys } : { raw };
}
// Rebuild the original daemon message from a ledger record, restoring the body fields that compactRaw stripped.
export function replayMessage(rec) {
  const m = { ...(rec.raw || {}) };
  for (const k of rec.rawBodyKeys || []) m[k] = rec.body;
  return m;
}

// The durable spool, lifecycle ledger, outbox, leases and locks of one A2A state root; the single delivery truth shared by hooks, daemon, worker and bridge.
export class Inbox {
  // `create: false` (round 29: the bridge's automatic prune and `prune-gone --yes`): NOTHING is created - no state directory is ever (re)made, so a project tree
  // or bridge directory that vanished cannot be recreated through this Inbox. The locks directory must already exist as a real directory (lstat, no symlink):
  // otherwise the constructor throws E_NOSTATE. withLock then creates only lock entries inside that existing directory.
  constructor(root, { create = true } = {}) {
    this.root = root;
    this.dirs = {
      inbox: join(root, 'inbox'), tmp: join(root, 'tmp'), locks: join(root, 'locks'),
      leases: join(root, 'leases'), outbox: join(root, 'outbox'), dead: join(root, 'dead'),
      aliases: join(root, 'aliases'), sessions: join(root, 'sessions'), outbound: join(root, 'outbound'),
      quota: join(root, 'quota'),
    };
    if (create) { for (const d of Object.values(this.dirs)) mkdirDurable(d); return; }
    let st = null; try { st = lstatSync(this.dirs.locks); } catch { /* absent / unreadable */ }
    if (!st || !st.isDirectory()) throw Object.assign(new Error(`no lock directory at ${this.dirs.locks} (not created: this Inbox is no-create)`), { code: 'E_NOSTATE' });
  }

  path(id) {
    if (!HEX64.test(id)) throw new Error(`invalid message id: ${String(id).slice(0, 20)}`);
    return join(this.dirs.inbox, `${id}.json`);
  }

  // put(msg, meta) -> {status:'new'|'dup', id}. Throws if the record could not be made durable;
  // the caller MUST then neither mark the id seen nor advance the replay cursor.
  // A 'dup' answer is only returned once the record it refers to is durable too (a duplicate-success path must not acknowledge a
  // publication whose directory entry another process has linked but not yet fsynced).
  put(msg, meta = {}) {
    const { id, synthetic } = canonicalId(msg);
    const final = this.path(id);
    const dupOf = (of) => { fsyncPath(of); fsyncDir(dirname(of)); return of; };
    if (existsSync(final)) { dupOf(final); return { status: 'dup', id }; }
    const body = msg.content ?? msg.body ?? '';
    const envId = envelopeIdOf(body);
    const from0 = msg.from || msg.pubkey || '';
    const aliasKey = envId ? createHash('sha256').update(`env|${from0}|${envId}`).digest('hex') : null;
    const aliasFile = aliasKey ? join(this.dirs.aliases, `${aliasKey}.json`) : null;
    const t = nowIso();
    // Per-sender quota for UNAUTHORIZED senders (an open relay lets anyone DM us): past the cap the message is recorded as a tiny body-less
    // skeleton (still dedup-correct, visible to the doctor) and, far past it, only a per-sender counter is bumped (no record). The OWNER, our own key,
    // registry `authorized`/`peer` entries and thread recovery are exempt (see quotaDecision), so a legitimate message never lands here.
    const q = this.quotaDecision(msg, meta, from0);
    if (q === 'aggregate') return { status: 'dup', id, quota: 'aggregate' };
    const skeleton = q === 'skeleton';
    const rec = skeleton ? {
      v: SCHEMA_VERSION, id, synthetic, type: msg.type || 'dm', from: from0, to: meta.to || msg.to || '', envelopeId: null,
      route: meta.route || 'live', convId: id, wrapCreatedAt: msg.wrap_created_at ?? msg.created_at ?? null, receivedAt: t,
      body: '', state: 'review', reason: 'sender_quota', skeleton: true, pruned: t,
      stages: { received: t, review: t }, attempts: { hook: 0, dispatch: 0, reply: 0 },
      events: [{ t, stage: 'review', reason: 'sender_quota' }],
    } : {
      v: SCHEMA_VERSION, id, synthetic,
      type: msg.type || 'dm',
      from: msg.from || msg.pubkey || '',
      to: meta.to || msg.to || '',
      envelopeId: envId,
      route: meta.route || 'live',
      convId: correlationOf(body, id),
      wrapCreatedAt: msg.wrap_created_at ?? msg.created_at ?? null,
      receivedAt: t,
      body,                       // raw peer text: untrusted DATA. Never logged by default. Stored ONCE (see compactRaw)
      ...compactRaw(msg, body),   // original daemon message minus the duplicated body; replayMessage(rec) rebuilds it verbatim
      state: 'received',
      stages: { received: t },
      attempts: { hook: 0, dispatch: 0, reply: 0 },
      events: [],
    };
    const tmp = join(this.dirs.tmp, `${id}.${process.pid}.${randomBytes(4).toString('hex')}`);
    const publish = () => {
      writeFileDurable(tmp, JSON.stringify(rec));
      try { linkSync(tmp, final); } catch (e) {
        if (e.code === 'EEXIST') { dupOf(final); return { status: 'dup', id }; }
        throw e;
      }
      fsyncDir(this.dirs.inbox);
      return { status: 'new', id };
    };
    try {
      if (!aliasFile || skeleton) return publish();   // a skeleton gets no alias file (the record itself dedups by id)
      // Alias claim + record publication are ONE critical section per (sender, envelope id). Two producers (the daemon and the
      // worker's batch recovery) of the same signed envelope under different outer event ids therefore can never both pass the
      // check and publish two records. Order inside the section: alias FIRST (create-once, complete file via link), then the record.
      // A crash between the two leaves a DANGLING alias (alias -> no record); the next producer, holding the lock, sees the target
      // record is absent and re-points the alias at itself, so a dangling alias never swallows a message.
      return this.withLock(`alias-${aliasKey}`, () => {
        if (existsSync(final)) { dupOf(final); return { status: 'dup', id }; }
        let cur = null; try { cur = JSON.parse(readFileSync(aliasFile, 'utf-8')); } catch { /* absent or corrupt: treated as no alias */ }
        if (cur && typeof cur.id === 'string' && HEX64.test(cur.id) && cur.id !== id && existsSync(this.path(cur.id))) {
          dupOf(this.path(cur.id)); fsyncPath(aliasFile); fsyncDir(this.dirs.aliases);
          return { status: 'dup', id, aliasOf: cur.id };
        }
        const at = `${tmp}.alias`;
        writeFileDurable(at, JSON.stringify({ id }));
        try {
          if (existsSync(aliasFile)) renameSync(at, aliasFile);        // dangling/corrupt alias (target record absent): re-point it, atomically
          else { try { linkSync(at, aliasFile); } catch (e) { if (e.code !== 'EEXIST') throw e; renameSync(at, aliasFile); } }
        } finally { try { unlinkSync(at); } catch {} }
        fsyncDir(this.dirs.aliases);
        return publish();
      }, { timeoutMs: 15000 });
    } finally { try { unlinkSync(tmp); } catch {} }
  }

  // ---- per-sender quota (unauthorized senders only) ----
  // -> 'full' | 'skeleton' | 'aggregate'. Counters live in quota/<sha256(from)>.json ({from, full, skeleton, aggregate}); redactOld() recomputes them
  // from the spool every pass (self-healing). The authorized-sender lookup stats the registry file and re-reads it only when it changed.
  quotaDecision(msg, meta, from) {
    const max = Number(process.env.A2A_UNAUTH_PER_SENDER ?? 200);
    if (!(max > 0) || !from) return 'full';
    if (meta.route === 'thread-recovery' || (meta.to || msg.to) === from) return 'full';   // thread recovery is bounded by the thread layer; a self-probe is ours
    if (this.senderExempt(msg, from)) return 'full';
    const skelMax = Number(process.env.A2A_UNAUTH_SKELETON_MAX ?? max * 10);
    const file = join(this.dirs.quota, `${createHash('sha256').update(from).digest('hex')}.json`);
    try {
      return this.withLock(`quota-${createHash('sha256').update(from).digest('hex').slice(0, 32)}`, () => {
        let c = { from, full: 0, skeleton: 0, aggregate: 0 };
        try { c = { ...c, ...JSON.parse(readFileSync(file, 'utf-8')) }; } catch {}
        let verdict;
        if (c.full < max) { c.full++; verdict = 'full'; } else if (c.skeleton < skelMax) { c.skeleton++; verdict = 'skeleton'; } else { c.aggregate++; verdict = 'aggregate'; }
        c.last = nowIso(); c.first = c.first || c.last;
        const tmp = join(this.dirs.tmp, `quota.${process.pid}.${randomBytes(4).toString('hex')}`);
        writeFileDurable(tmp, JSON.stringify(c)); renameSync(tmp, file);
        return verdict;
      }, { timeoutMs: 5000 });
    } catch { return 'full'; }   // a counter that cannot be updated must not lose a message; the durable record is the truth
  }

  // Owner / self resolved BY KEY from config.json (owner_npub: hex or bech32) and identity.json (public_key), re-read only when the files change.
  // The owner is never in the registry, so without this its DMs counted against the unauthorized quota. A nametag hint (owner_nametag vs
  // msg.from_name, as classify-inbound.sh does) is honoured only when no owner key could be resolved.
  senderExempt(msg, from) {
    const lc = String(from).toLowerCase();
    if (this.senderAuthorized(from)) return true;
    const dir = join(this.root, '..'); const files = [join(dir, 'config.json'), join(dir, 'identity.json')];
    let key = ''; for (const f of files) { try { const st = statSync(f); key += `${st.mtimeMs}:${st.size};`; } catch { key += '-;'; } }
    if (!this._own || this._own.key !== key) {
      const keys = new Set(); let ownerKey = false; let nametag = '';
      try {
        const c = JSON.parse(readFileSync(files[0], 'utf-8'));
        const h = npubHex(c.owner_npub); if (h) { keys.add(h); ownerKey = true; }
        nametag = String(c.owner_nametag || '').replace(/^@/, '').toLowerCase();
      } catch {}
      try { let k = String(JSON.parse(readFileSync(files[1], 'utf-8')).public_key || '').toLowerCase(); if (k.length === 66) k = k.slice(2); if (/^[0-9a-f]{64}$/.test(k)) keys.add(k); } catch {}
      this._own = { key, keys, nametag: ownerKey ? '' : nametag };
    }
    if (this._own.keys.has(lc)) return true;
    const fn = String(msg.from_name || '').replace(/^@/, '').toLowerCase();
    return !!(this._own.nametag && fn && fn === this._own.nametag);
  }

  senderAuthorized(from) {
    const f = join(this.root, '..', 'agent-registry.json');
    let st; try { st = statSync(f); } catch { return false; }   // no registry yet: default-deny, nobody is authorized
    const key = `${st.mtimeMs}:${st.size}`;
    if (!this._reg || this._reg.key !== key) {
      let set = new Set();
      try {
        const j = JSON.parse(readFileSync(f, 'utf-8'));
        for (const [k, e] of Object.entries(j.agents || {})) if (e && (e.status === 'authorized' || e.status === 'peer')) { set.add(String(k).toLowerCase()); if (e.pubkey) set.add(String(e.pubkey).toLowerCase()); }
      } catch { set = new Set(); }   // unreadable: treat nobody as authorized, i.e. APPLY the quota
      this._reg = { key, set };
    }
    return this._reg.set.has(String(from).toLowerCase());
  }

  quotaStats() {
    const out = [];
    let names = []; try { names = readdirSync(this.dirs.quota); } catch { return out; }
    for (const f of names) { if (!f.endsWith('.json')) continue; try { const c = JSON.parse(readFileSync(join(this.dirs.quota, f), 'utf-8')); out.push({ from: String(c.from || '').slice(0, 16), full: c.full || 0, skeleton: c.skeleton || 0, aggregate: c.aggregate || 0, last: c.last || null }); } catch {} }
    return out;
  }

  // Visit every record WITHOUT retaining it (the doctor must not hold every body in memory). fn(rec, bytes).
  scan(fn) {
    let names = []; try { names = readdirSync(this.dirs.inbox); } catch { return; }
    Inbox.io.dirents += names.length;
    let buf = Buffer.allocUnsafe(256 * 1024);   // one reusable read buffer: no per-record external-memory garbage
    for (const f of names) {
      if (!f.endsWith('.json')) continue;
      let fd;
      try {
        fd = openSync(join(this.dirs.inbox, f), FS.O_RDONLY);
        const size = fstatSync(fd).size;
        if (size > buf.length) buf = Buffer.allocUnsafe(Math.min(size, 64 * 1024 * 1024));
        let off = 0; while (off < size) { const n = readSync(fd, buf, off, Math.min(size - off, buf.length - off), off); if (!n) break; off += n; }
        Inbox.io.parses++;
        fn(JSON.parse(buf.toString('utf-8', 0, off)), size);
      } catch { /* unparsable/vanished: skip */ } finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
    }
  }

  get(id) {
    try { return JSON.parse(readFileSync(this.path(id), 'utf-8')); } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  list(filter = () => true) {
    const out = [];
    const names = readdirSync(this.dirs.inbox); Inbox.io.dirents += names.length;
    for (const f of names) {
      if (!f.endsWith('.json')) continue;
      try {
        Inbox.io.parses++;
        const r = JSON.parse(readFileSync(join(this.dirs.inbox, f), 'utf-8'));
        if (filter(r)) out.push(r);
      } catch { /* a torn read is impossible (rename/link publish); skip anything unparsable */ }
    }
    return out.sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)) || a.id.localeCompare(b.id));
  }

  // Per-record mutual exclusion via mkdir (portable: no flock on macOS; the rules are in docs/a2a-concurrency-audit.md).
  //  * the owner token is written, and released ONLY if still ours; stealing is serialized behind a steal guard and re-verified under it
  //  * a clock is never evidence against a LIVE holder (clocks disagree, suspend/resume): same host + holder GONE (dead pid, zombie, reused
  //    pid, see sameLocal) is reclaimed at once; a LIVE holder only after liveHolderStaleMs of unchanged token in MONOTONIC time;
  //    an OWNERLESS dir after ownerlessMs wall age AND monotonic observation of the same incarnation (inode + mtime, kept across calls);
  //    ANOTHER host after staleMs wall age AND observeMs of observation. The observation map (lockWatch) persists across calls.
  withLock(name, fn, { timeoutMs = 5000, staleMs = 30000, liveHolderStaleMs = 300000, ownerlessMs = 2000, observeMs = 2000 } = {}) {
    if (!SAFE_KEY.test(name)) throw new Error('bad lock name');
    const dir = join(this.dirs.locks, `${name}.lock`);
    const token = randomBytes(8).toString('hex');
    const deadline = performance.now() + timeoutMs; let unlinked = 0;
    for (;;) {
      try {
        mkdirSync(dir, { mode: 0o700 });
        try { writeFileDurable(join(dir, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), boot: bootId(), pidns: pidNs(), st: selfStart(), t: Date.now(), token })); }
        catch (e) {
          // the dir vanished under us (an ownerless-lock reclaim judged us dead while we were between mkdir and this write): we do NOT hold the lock — retry; never rm a path that may now be someone else's lock
          if (e && e.code === 'ENOENT') continue;
          removeLockDir(dir); throw e;
        }
        lockWatch.delete(dir); clearForeignLockReport(dir);
        break;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        // round 25 (item 1): lstat the lock path BEFORE anything reads or descends into it. A symlink / non-directory is never a lock: only the entry itself is
        // unlinked (never its target) and the mkdir is retried; one that cannot be unlinked blocks (reported; the deadline below reports the timeout)
        const kind = lockKind(dir);
        if (kind === 'absent') continue;
        // round 26 (item 4): a FOREIGN-owned directory (another uid) is rejected like an lstat error BEFORE any owner inspection: never read, descended into,
        // renamed or removed - reported once, and the waiter times out with that report
        let blocked = kind === 'error' || kind === 'foreign';
        // round 29: the report is cleared ONLY when the path is positively free or a directory of ours - never on an lstat error (state unknown) or a non-directory
        if (kind === 'foreign') reportForeign(dir); else if (kind === 'dir') clearForeignLockReport(dir);
        if (kind === 'other') { if (unlinkNonDir(dir) && ++unlinked <= 3) continue; blocked = true; }   // re-planted again and again: back off (never spin)
        let stale = false; let judged = null;   // judged = the owner token we saw when we decided it was stale (null = ownerless dir)
        let judgedInc = null;                   // ownerless: the incarnation (inode:mtime) we watched
        // How long (monotonic) THIS process has watched the same owner `tok` (or ownerless incarnation) sit on this lock. Never reset by a
        // lock timeout: only by a different owner/incarnation, or when we acquire/release the lock ourselves.
        const observed = (tok) => {
          const seen = lockWatch.get(dir);
          if (!seen || seen.token !== tok) {
            if (lockWatch.size >= LOCKWATCH_MAX) lockWatch.delete(lockWatch.keys().next().value);
            lockWatch.set(dir, { token: tok, mono: performance.now() }); return 0;
          }
          return performance.now() - seen.mono;
        };
        let o = null;
        if (!blocked) try { o = JSON.parse(readFileSync(join(dir, 'owner'), 'utf-8')); if (!o || typeof o !== 'object') o = null; } catch { o = null; }
        if (blocked) { /* nothing to judge: fall through to the deadline + back-off */ }
        else if (o) {
          judged = typeof o.token === 'string' ? o.token : null;
          const watched = observed(`t:${judged}`);
          if (sameLocal(o)) stale = pidGone(o.pid, o.st) || watched > liveHolderStaleMs;
          else stale = Date.now() - o.t > staleMs && watched > observeMs;
        } else {
          // owner file absent/unreadable (or still empty): either the holder is between mkdir and writing owner (milliseconds) or was killed there. Reclaim after
          // ownerlessMs, of wall age AND of our own monotonic observation of THIS incarnation (not the 30 s a live same-host holder is given): the holder's own
          // owner write then fails with ENOENT and it retries, so a late writer cannot proceed unlocked.
          let st; try { st = lstatSync(dir); } catch { continue; /* released meanwhile */ }
          if (st.isSymbolicLink() || !st.isDirectory()) continue;   // replaced meanwhile: re-judged from the top
          judgedInc = `${st.ino}:${st.mtimeMs}`;
          const watched = observed(`o:${judgedInc}`);
          stale = Date.now() - st.mtimeMs > ownerlessMs && watched > ownerlessMs;
        }
        if (stale) {
          // Only ONE waiter at a time may remove a lock (steal guard), and it re-verifies under the guard that the dir still holds the very
          // owner it judged stale. A bare rename is not compare-and-swap: with two waiters holding the same verdict, the second rename would
          // move a lock that a third process had just acquired (two holders at once).
          const guard = `${dir}.steal`;
          let have = false;
          try { mkdirSync(guard, { mode: 0o700 }); have = true; clearForeignLockReport(guard); } catch (e3) {
            if (e3.code !== 'EEXIST') throw e3;
            // a stealer that died mid-steal: its guard is reclaimed once its age (max of the clamped wall age and our monotonic observation, guardAgeOk) reaches
            // GUARD_MIN_AGE_MS (30 s) AND we observed that same guard incarnation for GUARD_OBSERVE_MS (5 s) (a live stealer holds it for microseconds; on wall
            // age alone a skewed clock would remove a live stealer's guard and let two stealers act on one verdict). A stale guard holding a stray file is parked (renamed to a `.steal.grave.*` grave), so a
            // leftover guard never blocks every contender forever. Round 26 (items 2, 4): a symlink / non-directory guard loses only the entry itself; a FOREIGN guard is never touched (reported); a stale guard of ours
            // is reclaimed only through reclaimGuard (identity re-checked in the same step as the rename, minimum age, grave verified after the rename)
            try {
              const gk = lockKind(guard);
              if (gk === 'dir' || gk === 'absent') clearForeignLockReport(guard);   // round 30: only when positively free or ours - never on 'error' / 'other' / 'foreign'
              if (gk === 'other') unlinkNonDir(guard);
              else if (gk === 'foreign') reportForeign(guard);
              else if (gk === 'dir') {
                const gs = lstatSync(guard); const inc = `g:${gs.dev}:${gs.ino}:${gs.mtimeMs}`; const seen = lockWatch.get(guard);
                if (!seen || seen.token !== inc) { if (lockWatch.size >= LOCKWATCH_MAX) lockWatch.delete(lockWatch.keys().next().value); lockWatch.set(guard, { token: inc, mono: performance.now() }); }
                else {
                  const watchedMs = performance.now() - seen.mono;
                  if (watchedMs > GUARD_OBSERVE_MS && guardAgeOk(gs.mtimeMs, watchedMs)) { lockWatch.delete(guard); reclaimGuard(guard, { dev: gs.dev, ino: gs.ino, mtimeMs: gs.mtimeMs, observedMs: watchedMs }); }
                }
              }
            } catch { /* released meanwhile */ }
          }
          if (have) {
            let still = false;
            try {
              let cur = null; try { cur = JSON.parse(readFileSync(join(dir, 'owner'), 'utf-8')); if (!cur || typeof cur !== 'object') cur = null; } catch { cur = null; }
              if (cur) still = judgedInc === null && judged !== null && cur.token === judged;
              else if (judgedInc !== null) {
                // still ownerless AND still the very incarnation we watched (a new holder's dir, or its owner-file creation, changes inode/mtime)
                try { const st = lstatSync(dir); still = !st.isSymbolicLink() && st.isDirectory() && `${st.ino}:${st.mtimeMs}` === judgedInc; } catch { /* gone */ }
              }
              if (still) { const grave = parkAside(dir, 'stale'); if (grave) removeLockDir(grave); }   // removeLockDir lstat-checks the grave before descending
            } finally { if (!removeEmptyDir(guard) && lockKind(guard) === 'dir') parkAside(guard, 'grave'); }   // our own guard, something planted inside: parked
            if (still) continue;   // removed: retry the mkdir at once. Otherwise the verdict was outdated: fall through to the deadline + back-off (never spin)
          }
        }
        if (performance.now() > deadline) {
          let h = '';
          // round 27 (item 6a): say what is actually known about the holder - a foreign directory's holder is unknown (never inspected), an own holder is live / not running
          if (blocked) { const fu = kind === 'foreign' ? uidOf(dir) : null; h = kind === 'foreign' ? ` (the lock path is a directory owned by another uid${Number.isInteger(fu) ? ` (${fu})` : ''}: its holder was not inspected - live or crashed is unknown; it blocks this lock until its owner releases it or the operator removes it)` : ` (the lock path cannot be inspected${kind === 'other' ? ': an entry that cannot be unlinked' : ''}; left for the operator)`; }
          else try {
            const ho = o || JSON.parse(readFileSync(join(dir, 'owner'), 'utf-8'));
            const age = Number.isFinite(ho.t) ? Math.max(0, Math.round((Date.now() - ho.t) / 1000)) : null;
            let live = ''; try { if (sameLocal(ho)) live = pidGone(ho.pid, ho.st) ? ' - holder NOT running (reclaimable by a later waiter)' : ' - holder alive'; else live = ' - holder on another host/namespace (liveness unknown)'; } catch { live = ''; }
            h = ` (held by pid ${ho.pid ?? '?'} on host ${ho.host ?? '?'}${ho.pidns ? ` ${ho.pidns}` : ''}, acquired ${Number.isFinite(ho.t) ? new Date(ho.t).toISOString() : 'unknown'}${age === null ? '' : `, age ${age}s`})${live}`;
          } catch { h = ' (holder unknown: owner record missing or unreadable)'; }
          throw new Error(`lock timeout: ${name}${h}`);
        }
        sleepMs(15);
      }
    }
    try { return fn(); } finally {
      lockWatch.delete(dir);
      let mine = false; try { mine = JSON.parse(readFileSync(join(dir, 'owner'), 'utf-8')).token === token; } catch { /* not ours / gone */ }
      if (mine) removeLockDir(dir);
    }
  }

  // Read-modify-write ONE record, atomically (tmp + fsync + rename + dir fsync) under its lock.
  // `fence` (a claim token): the mutation is applied ONLY while that token is still the record's claim — otherwise FenceError, nothing written.
  update(id, mutate, { fence = null } = {}) {
    return this.withLock(`rec-${id}`, () => {
      const rec = this.get(id);
      if (!rec) throw new Error(`no such message: ${id}`);
      if (fence && rec.claim?.token !== fence) throw new FenceError(`claim on ${id.slice(0, 10)} is no longer ours`);
      const next = mutate(structuredClone(rec)) || rec;
      const final = this.path(id);
      const tmp = join(this.dirs.tmp, `${id}.upd.${process.pid}.${randomBytes(4).toString('hex')}`);
      writeFileDurable(tmp, JSON.stringify(next));
      renameSync(tmp, final);
      fsyncDir(this.dirs.inbox);
      return next;
    });
  }

  // Stamp a lifecycle stage. Stages are monotone: re-stamping an earlier-or-equal stage is a
  // no-op (idempotent retries), a terminal state is sticky unless `force` (operator action).
  stage(id, name, extra = {}, { force = false, fence = null } = {}) {
    return this.update(id, (r) => {
      if (MILESTONES.includes(name)) {
        if (r.stages[name] && !force) return r;
        const tm = nowIso(); r.stages[name] = tm; r.events.push({ t: tm, stage: name, ...redactExtra(extra) });
        if (r.events.length > 200) r.events = r.events.slice(-200);
        return r;
      }
      const isTerminal = TERMINALS.includes(name);
      if (!isTerminal && !STAGES.includes(name)) throw new Error(`unknown stage ${name}`);
      if (TERMINALS.includes(r.state) && !force) return r;
      if (!isTerminal && r.stages[name] && !force) return r;
      const t = nowIso();
      r.stages[name] = t;
      if (isTerminal || STAGES.indexOf(name) > STAGES.indexOf(r.state)) r.state = name;
      r.events.push({ t, stage: name, ...redactExtra(extra) });
      if (r.events.length > 200) r.events = r.events.slice(-200);
      for (const k of ['verdict', 'harnessTurnId', 'harnessThreadId', 'sessionKey', 'reason', 'replyId'])
        if (extra[k] !== undefined) r[k] = extra[k];
      return r;
    }, { fence });
  }

  // Compare-and-set `queued` → `leased`. Two workers (or a worker and a recovery pass) can never both claim the same record: the check and
  // the stamp happen under the record lock. The winner's ownership is PERSISTED on the record (`claim`: session key, lease token + generation,
  // pid/host, and a fresh per-claim fence token), so (a) recovery can tell an abandoned claim from another live worker's, and (b) every later
  // mutation by the claimant can be fenced on that token (a stalled worker whose claim was taken over writes nothing).
  // claimOwned() -> {token, ...} | null ; claim() -> boolean (compat).
  claimOwned(id, extra = {}) {
    let owned = null;
    this.update(id, (r) => {
      if (r.state !== 'queued') return r;
      const t = nowIso(); r.stages.leased = t; r.state = 'leased'; r.events.push({ t, stage: 'leased', ...redactExtra(extra) });
      owned = { token: randomBytes(8).toString('hex'), sessionKey: extra.sessionKey ?? null, leaseToken: extra.leaseToken ?? null, gen: extra.gen ?? null, pid: process.pid, host: hostname(), at: t };
      r.claim = owned; return r;
    });
    return owned;
  }
  claim(id, extra = {}) { return !!this.claimOwned(id, extra); }

  // Take over the claim of a record IFF `pred(record)` (evaluated under the record lock) says it is abandoned. -> new claim | null.
  adopt(id, pred, extra = {}) {
    let owned = null;
    this.update(id, (r) => {
      if (!pred(r)) return r;
      const t = nowIso();
      owned = { token: randomBytes(8).toString('hex'), sessionKey: extra.sessionKey ?? null, leaseToken: extra.leaseToken ?? null, gen: extra.gen ?? null, pid: process.pid, host: hostname(), at: t, adoptedFrom: r.claim ? { sessionKey: r.claim.sessionKey ?? null, gen: r.claim.gen ?? null } : null };
      r.claim = owned; r.events.push({ t, stage: 'claim_adopted', ...redactExtra({ sessionKey: extra.sessionKey }) }); return r;
    });
    return owned;
  }

  bump(id, counter, opts = {}) {
    return this.update(id, (r) => { r.attempts[counter] = (r.attempts[counter] || 0) + 1; return r; }, opts);
  }


  // Operator / recovery action: move a record BACK to an earlier stage (e.g. a crashed worker's
  // `leased` item that never reached the harness). Clears every later stage timestamp and records
  // why. This is the only way a terminal or advanced state is un-done, and it is always logged.
  // Retention: drop the CONTENT of finished records older than ttlDays but keep the record (id, state, stages, aliases).
  // The tombstone is what keeps dedup correct — a relay replaying a 40-day-old event must still be recognised as seen, never re-woken.
  // Async + chunked so a big spool never blocks the daemon's event loop. Records still in flight, failed, ambiguous or awaiting
  // an operator are never touched.
  async redactOld(ttlDays, { chunk = 100 } = {}) {
    const DONE = new Set(['replied', 'skipped', 'loop_suppressed', 'denied', 'classified', 'quarantined']);
    if (!(ttlDays > 0)) return 0;
    // Terminal states an unauthorized/unknown sender can produce are redacted sooner (an open relay lets anyone fill the spool): default 7 days
    // (A2A_SPOOL_REDACT_DAYS); `review` and `quarantined` keep 2x because the owner may still decide. NEVER in-flight, `ambiguous` or `needs_approval`.
    const base = Number(process.env.A2A_SPOOL_REDACT_DAYS ?? 7);
    const stateTtl = (st) => {
      let d = DONE.has(st) ? ttlDays : null;
      if (base > 0) { const u = (st === 'review' || st === 'quarantined') ? base * 2 : (st === 'skipped' || st === 'denied' || st === 'failed') ? base : null; if (u !== null) d = d === null ? u : Math.min(d, u); }
      return d;
    };
    const COUNTED = new Set(['received', 'review', 'skipped', 'denied', 'quarantined', 'failed']);
    const counts = new Map();   // sender -> {full, skeleton}: non-redacted records an unauthorized sender could have produced
    let n = 0; let i = 0;
    let names = []; try { names = readdirSync(this.dirs.inbox).filter((f) => f.endsWith('.json')); } catch { return 0; }
    const expired = (rec) => { const d = stateTtl(rec.state); return d !== null && Date.parse(rec.receivedAt) < Date.now() - d * 86400000; };
    for (const f of names) {
      if (++i % chunk === 0) await new Promise((r) => setImmediate(r));
      let rec; try { rec = JSON.parse(readFileSync(join(this.dirs.inbox, f), 'utf-8')); } catch { continue; }
      if (rec.from && COUNTED.has(rec.state)) {
        if (rec.skeleton && !(base > 0 && Date.parse(rec.receivedAt) < Date.now() - base * 2 * 86400000)) { const c = counts.get(rec.from) || { full: 0, skeleton: 0 }; c.skeleton++; counts.set(rec.from, c); }
        else if (!rec.skeleton && !rec.pruned && !expired(rec)) { const c = counts.get(rec.from) || { full: 0, skeleton: 0 }; c.full++; counts.set(rec.from, c); }
      }
      if (rec.skeleton) {   // a body-less quota skeleton carries no content to redact: delete it after the review TTL (the per-sender counter file stays)
        if (base > 0 && Date.parse(rec.receivedAt) < Date.now() - base * 2 * 86400000) { try { unlinkSync(join(this.dirs.inbox, f)); n++; } catch {} }
        continue;
      }
      if (rec.pruned || !expired(rec)) continue;
      try { this.update(rec.id, (r) => { if (r.pruned || !expired(r)) return r; r.body = ''; r.raw = undefined; r.rawBodyKeys = undefined; r.answer = undefined; r.pruned = nowIso(); r.events.push({ t: nowIso(), stage: 'content_redacted' }); return r; }); n++; } catch {}
    }
    try { this.syncQuota(counts); } catch {}
    return n;
  }

  // Replace the per-sender counters with the numbers measured by a full scan (drops senders with nothing left). Keeps `aggregate`.
  syncQuota(counts) {
    let names = []; try { names = readdirSync(this.dirs.quota).filter((f) => f.endsWith('.json')); } catch { return; }
    const seen = new Set();
    const write = (from, c) => {
      const h = createHash('sha256').update(from).digest('hex'); const file = join(this.dirs.quota, `${h}.json`); seen.add(`${h}.json`);
      this.withLock(`quota-${h.slice(0, 32)}`, () => {
        let cur = { from, aggregate: 0 }; try { cur = JSON.parse(readFileSync(file, 'utf-8')); } catch {}
        const next = { ...cur, from, full: c.full, skeleton: c.skeleton };
        if (!next.full && !next.skeleton && !next.aggregate) { try { unlinkSync(file); } catch {} return; }
        const tmp = join(this.dirs.tmp, `quota.${process.pid}.${randomBytes(4).toString('hex')}`);
        writeFileDurable(tmp, JSON.stringify(next)); renameSync(tmp, file);
      }, { timeoutMs: 5000 });
    };
    for (const [from, c] of counts) { try { write(from, c); } catch {} }
    for (const f of names) {
      if (seen.has(f)) continue;   // a sender with no remaining counted record: zero full/skeleton, keep only a non-zero aggregate
      try { const cur = JSON.parse(readFileSync(join(this.dirs.quota, f), 'utf-8')); if (cur.from) write(cur.from, { full: 0, skeleton: 0 }); } catch {}
    }
  }

  // opts: { fence } (conditional on our claim) and { also(record) } (extra mutation applied in the SAME atomic write, e.g. giving back an attempt count).
  rewind(id, to, reason, opts = {}) {
    if (!STAGES.includes(to)) throw new Error(`cannot rewind to ${to}`);
    const { also = null, ...uopts } = opts;
    const res = this.update(id, (r) => {
      if (r.pruned) throw new Error('refusing: this record\'s content was removed by retention (nothing left to process)');
      const t = nowIso();
      for (const st of STAGES.slice(STAGES.indexOf(to) + 1)) delete r.stages[st];
      // milestones belong to the attempt they were stamped in: a rewind (retry) clears the ones that attempt had not yet earned
      if (STAGES.indexOf(to) < STAGES.indexOf('started')) delete r.stages.adapter_accepted;
      if (STAGES.indexOf(to) < STAGES.indexOf('replied')) delete r.stages.peer_receipt;
      r.state = to;
      if (STAGES.indexOf(to) < STAGES.indexOf('leased')) { delete r.claim; delete r.harnessProc; delete r.procTracked; }   // un-claimed: the next claimant starts from a clean ownership record
      if (to === 'received') r.attempts.hook = 0;
      r.events.push({ t, stage: `rewind:${to}`, reason: String(reason || '').slice(0, 200) });
      if (also) also(r);
      return r;
    }, uopts);
    // tell a running daemon to rescan now instead of waiting for its 10-minute full scan
    if (to === 'received') { try { writeFileSync(join(this.root, 'rescan'), String(Date.now())); } catch {} }
    return res;
  }

  // ---- durable per-session harness state (thread id / session uuid) ----
  // Written atomically; never contains message text. One file per configured session key.
  sessionGet(key) {
    if (!SAFE_KEY.test(key)) throw new Error('bad session key');
    try { return JSON.parse(readFileSync(join(this.dirs.sessions, `${key}.json`), 'utf-8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  }
  sessionPut(key, obj) {
    if (!SAFE_KEY.test(key)) throw new Error('bad session key');
    const final = join(this.dirs.sessions, `${key}.json`);
    const tmp = join(this.dirs.tmp, `sess.${key}.${process.pid}.${randomBytes(4).toString('hex')}`);
    writeFileDurable(tmp, JSON.stringify(obj));
    renameSync(tmp, final); fsyncDir(this.dirs.sessions);
  }

  // ---- outbox: replies/receipts are persisted BEFORE any send, under a STABLE id ----
  // `id` is also the envelope id carried inside the signed DM, so a retried send (new wrap id) is
  // still ONE logical message to the receiver (envelope-id alias dedup in put()).
  outboxPut(rec) {
    if (!/^[0-9a-f]{32}$/.test(rec.id)) throw new Error('outbox id must be 32 hex');
    const final = join(this.dirs.outbox, `${rec.id}.json`);
    if (existsSync(final)) { fsyncPath(final); fsyncDir(this.dirs.outbox); return { status: 'dup', id: rec.id }; }
    const tmp = join(this.dirs.tmp, `ob.${rec.id}.${process.pid}.${randomBytes(4).toString('hex')}`);
    writeFileDurable(tmp, JSON.stringify({ v: SCHEMA_VERSION, state: 'pending', attempts: 0, nextAttemptAt: 0, createdAt: nowIso(), ...rec }));
    try { try { linkSync(tmp, final); } catch (e) { if (e.code === 'EEXIST') { fsyncPath(final); fsyncDir(this.dirs.outbox); return { status: 'dup', id: rec.id }; } throw e; } fsyncDir(this.dirs.outbox); }
    finally { try { unlinkSync(tmp); } catch {} }
    return { status: 'new', id: rec.id };
  }
  outboxGet(id) { if (!/^[0-9a-f]{32}$/.test(String(id))) return null; try { return JSON.parse(readFileSync(join(this.dirs.outbox, `${id}.json`), 'utf-8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
  outboxList(filter = () => true) {
    const out = [];
    const names = readdirSync(this.dirs.outbox); Inbox.io.outDirents += names.length;
    for (const f of names) { if (!f.endsWith('.json')) continue;
      try { Inbox.io.outParses++; const r = JSON.parse(readFileSync(join(this.dirs.outbox, f), 'utf-8')); if (r && typeof r === 'object' && !Array.isArray(r) && filter(r)) out.push(r); } catch {} }
    return out.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  }
  outboxUpdate(id, mutate) {
    return this.withLock(`ob-${id}`, () => {
      const final = join(this.dirs.outbox, `${id}.json`);
      const cur = JSON.parse(readFileSync(final, 'utf-8'));
      const next = mutate(structuredClone(cur)) || cur;
      const tmp = join(this.dirs.tmp, `obu.${id}.${process.pid}.${randomBytes(4).toString('hex')}`);
      writeFileDurable(tmp, JSON.stringify(next)); renameSync(tmp, final); fsyncDir(this.dirs.outbox);
      return next;
    });
  }

  // ---- outbound ledger (initiator side): what happened to messages WE sent ----
  // publish_attempted -> relay_accepted -> receipt_received -> processing -> reply_received
  // (relay_accepted is "the relay stored it", never "the recipient got it").
  outboundGet(id) { if (!SAFE_KEY.test(String(id))) return null; try { return JSON.parse(readFileSync(join(this.dirs.outbound, `${id}.json`), 'utf-8')); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
  outboundStage(id, stage, extra = {}, base = {}) {
    if (!SAFE_KEY.test(String(id))) throw new Error('bad outbound id');
    return this.withLock(`obd-${id}`, () => {
      const cur = this.outboundGet(id) || { v: SCHEMA_VERSION, id, stages: {}, events: [], ...base };
      const t = nowIso();
      if (!cur.stages[stage]) cur.stages[stage] = t;
      cur.events.push({ t, stage, ...redactExtra(extra) });
      for (const k of ['relayEventId', 'to', 'convId']) if (extra[k] !== undefined) cur[k] = extra[k];
      const tmp = join(this.dirs.tmp, `obd.${id}.${process.pid}.${randomBytes(4).toString('hex')}`);
      writeFileDurable(tmp, JSON.stringify(cur)); renameSync(tmp, join(this.dirs.outbound, `${id}.json`)); fsyncDir(this.dirs.outbound);
      return cur;
    });
  }

  // ---- per-session lease (serialises work per harness session; crash recovery by expiry) ----
  // Exclusive create (O_EXCL). A lease whose holder is dead (same host) is stolen at once. A lease whose holder is a LIVE process on this
  // host is NOT stolen merely because `expires` (wall clock) passed — a clock step or a suspend/resume would otherwise let a second worker
  // in while the first is alive — only when it is overdue by max(3 x ttl, 5 min) (a hung worker). Either way the correctness barrier is
  // the FENCE, not the expiry: every lease carries a generation (monotone per session key, kept in <key>.gen) and a token; a worker that
  // lost the lease fails leaseHolds()/renewLease() and its claims are fenced on the record (see claimOwned/FenceError).
  acquireLease(sessionKey, holder, ttlMs = 120000) {
    if (!SAFE_KEY.test(sessionKey)) throw new Error('bad session key');
    const file = join(this.dirs.leases, `${sessionKey}.lease`);
    const genFile = join(this.dirs.leases, `${sessionKey}.gen`);
    const token = randomBytes(8).toString('hex');
    // Whole check-steal-create sequence runs under a lock, so two stealers cannot each rename the other's
    // fresh lease away (the review's double-owner window).
    return this.withLock(`lease-${sessionKey}`, () => {
      let cur = null; try { cur = JSON.parse(readFileSync(file, 'utf-8')); } catch (e) { if (e.code !== 'ENOENT') cur = { corrupt: true, expires: 0 }; }
      if (cur) {
        const sameHost = sameLocal(cur);
        const dead = sameHost && pidGone(cur.pid, cur.st);
        const overdue = sameHost ? cur.expires + Math.max(3 * ttlMs, 300000) < Date.now() : cur.expires < Date.now();
        if (!(dead || cur.corrupt || overdue)) return null;      // held by a live worker
        try { unlinkSync(file); } catch {}
      }
      let gen = 0; try { gen = Number(readFileSync(genFile, 'utf-8')) || 0; } catch {}
      if (cur && Number.isFinite(cur.gen) && cur.gen > gen) gen = cur.gen;
      gen += 1;
      const gt = `${genFile}.${process.pid}.${randomBytes(3).toString('hex')}`;
      writeFileDurable(gt, String(gen)); renameSync(gt, genFile);
      writeFileDurable(file, JSON.stringify({ token, gen, pid: process.pid, host: hostname(), boot: bootId(), pidns: pidNs(), st: selfStart(), holder, expires: Date.now() + ttlMs }));
      fsyncDir(this.dirs.leases);
      return { token, gen, file, key: sessionKey };
    });
  }
  renewLease(lease, ttlMs = 120000) {
    return this.withLock(`lease-${lease.key}`, () => {
      let cur; try { cur = JSON.parse(readFileSync(lease.file, 'utf-8')); } catch { return false; }
      if (cur.token !== lease.token) return false;                                 // someone legitimately took over
      const tmp = `${lease.file}.r.${process.pid}`; try { unlinkSync(tmp); } catch {}
      writeFileDurable(tmp, JSON.stringify({ ...cur, expires: Date.now() + ttlMs }));
      renameSync(tmp, lease.file); return true;
    });
  }
  // Does `lease` (as returned by acquireLease) still own its session key RIGHT NOW? Token compare under the lease lock; never extends it.
  leaseHolds(lease) {
    if (!lease) return false;
    try { return this.withLock(`lease-${lease.key}`, () => { try { return JSON.parse(readFileSync(lease.file, 'utf-8')).token === lease.token; } catch { return false; } }); } catch { return false; }
  }
  // Liveness of whoever holds the lease for `sessionKey`: 'none' (no lease), 'live', or 'dead' (holder pid gone on this host / corrupt / expired on another host).
  // A live same-host holder stays 'live' even if its `expires` passed (see acquireLease).
  leaseState(sessionKey) {
    if (!SAFE_KEY.test(String(sessionKey))) return 'none';
    let cur; try { cur = JSON.parse(readFileSync(join(this.dirs.leases, `${sessionKey}.lease`), 'utf-8')); } catch (e) { return e.code === 'ENOENT' ? 'none' : 'dead'; }
    if (sameLocal(cur)) return pidGone(cur.pid, cur.st) ? 'dead' : 'live';
    return cur.expires < Date.now() ? 'dead' : 'live';
  }
  releaseLease(lease) {
    try { this.withLock(`lease-${lease.key}`, () => { const cur = JSON.parse(readFileSync(lease.file, 'utf-8')); if (cur.token === lease.token) unlinkSync(lease.file); }); } catch {}
  }
}
// Process-wide cost counters for history scans (list/scan/worker scanInbox and the thread queued-index readdir; `out*` = outboxList/worker outboxScan):
// `parses` = records JSON-parsed, `dirents` = names listed. By-id reads are not counted.
Inbox.io = { parses: 0, dirents: 0, outParses: 0, outDirents: 0 };

// Never let free-form stage metadata smuggle message bodies or secrets into the event log.
export function redactExtra(extra) {
  const out = {};
  for (const [k, v] of Object.entries(extra || {})) {
    if (['body', 'raw', 'nsec', 'secret', 'token', 'mnemonic', 'text', 'answer'].includes(k)) continue;
    out[k] = typeof v === 'string' ? v.slice(0, 300) : v;
  }
  return out;
}

const lockWatch = new Map();   // lock dir -> {token, mono}: how long (monotonic) this process has watched one owner hold a lock
const LOCKWATCH_MAX = 256;
// Number of lock owners currently being watched (test hook for the bounded watch map).
export function lockWatchSize() { return lockWatch.size; }   // tests
// Boot identity: lock/lease/claim files survive a reboot, and after one a stale owner's pid may belong to an unrelated live process. Records
// carry the boot id of the writer; a record from a DIFFERENT boot is NOT proof of a dead owner by itself: it is judged like a cross-host record (see sameLocal).
// A2A_BOOT_ID_OVERRIDE (tests) wins; an empty override means "unknown". Unknown on either side => behave as before (pid check only).
let _bootId;
// Identity of the current OS boot, stamped on lock/lease/claim records so owners from another boot are not trusted by pid alone.
export function bootId() {
  if (process.env.A2A_BOOT_ID_OVERRIDE !== undefined) return process.env.A2A_BOOT_ID_OVERRIDE || null;
  if (_bootId !== undefined) return _bootId;
  _bootId = null;
  try { const v = readFileSync('/proc/sys/kernel/random/boot_id', 'utf-8').trim(); if (v) _bootId = v; } catch {}
  if (!_bootId && process.platform === 'darwin') {
    try { const m = /sec\s*=\s*(\d+)/.exec(execFileSync('sysctl', ['-n', 'kern.boottime'], { encoding: 'utf-8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] })); if (m) _bootId = `boot-${m[1]}`; } catch {}
  }
  return _bootId;
}
// true when `rec` (a lock owner / lease / claim record) was written in a different boot than the current one
export function otherBoot(rec) { const mine = bootId(); return !!(mine && rec && typeof rec.boot === 'string' && rec.boot && rec.boot !== mine); }
// PID namespace id (Linux: readlink /proc/self/ns/pid, e.g. `pid:[4026531836]`). Hostname + boot id do not prove a shared PID namespace: two
// containers on one host/boot can both have a pid N with different start times. A2A_PIDNS_OVERRIDE (tests); empty = unknown.
let _pidNs;
// The PID namespace id of this process; pid numbers are only comparable between processes sharing it.
export function pidNs() {
  if (process.env.A2A_PIDNS_OVERRIDE !== undefined) return process.env.A2A_PIDNS_OVERRIDE || null;
  if (_pidNs === undefined) { try { _pidNs = readlinkSync('/proc/self/ns/pid') || null; } catch { _pidNs = null; } }
  return _pidNs;
}
// Can THIS process reason about `rec`'s pid? Only when it is the same host, the same pid namespace AND the same boot id (or the boot id is
// unknown on either side). A boot-id difference is NEVER proof of death by itself (a pid namespace id does not prove a shared kernel), so a
// record from another boot, another namespace or another host is judged by the cross-host rule (lock: 30 s wall age + 2 s own observation;
// lease: wall expiry). Old-format records (no pidns) keep the host-only behaviour.
/** Tells whether this process can reason about a record's pid: same host, same boot (a missing boot id is not treated as a different boot) and same pid namespace, where an old-format record without a namespace is accepted on host alone; otherwise liveness is judged by the cross-host wall-clock rules. */
export function sameLocal(rec) {
  if (!rec || rec.host !== hostname() || otherBoot(rec)) return false;
  const theirs = typeof rec.pidns === 'string' && rec.pidns ? rec.pidns : null;
  if (!theirs) return true;
  return theirs === pidNs();
}
// True when a process with this pid exists (EPERM counts as alive); says nothing about whether it is the original owner.
export function pidAlive(pid) { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
// Process identity beyond the pid (Linux: /proc/<pid>/stat starttime, clock ticks since boot — clock-free and exact). A lock/lease owner
// records its own (`st`); a contender that reads a DIFFERENT start for that live pid knows the pid was reused by an unrelated process.
// No /proc (macOS): null on both sides => no reuse detection (documented residual; a spawn of `ps` per lock is too costly for hook CLIs).
function procStat(pid) {
  try { const s = readFileSync(`/proc/${pid}/stat`, 'utf-8'); const f = s.slice(s.lastIndexOf(')') + 2).split(' '); return f[19] ? { state: f[0], st: `lx:${f[19]}` } : null; } catch { return null; }
}
let _selfStart;
// This process's start time (Linux /proc starttime), recorded in owner records to detect pid reuse.
export function selfStart() { if (_selfStart === undefined) { const p = procStat(process.pid); _selfStart = p ? p.st : null; } return _selfStart; }
// A same-host owner (lock/lease/send claim) whose process no longer runs: dead pid, zombie, or a reused pid (recorded start `st` differs).
export function pidGone(pid, st) {
  if (!Number.isInteger(pid) || pid <= 0 || !pidAlive(pid)) return true;
  const p = procStat(pid);
  if (p && p.state === 'Z') return true;
  return !!(p && typeof st === 'string' && /^lx:\d+$/.test(st) && st !== p.st);
}
function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// ---------------------------------------------------------------------------------------------
// CLI for the bash hooks:  a2a-inbox.mjs <cmd> --project <dir> [...]
//   put            (stdin: daemon message JSON)  -> prints {"status","id"}, exit 0 only if durable
//   stage <id> <stage> [--reason r] [--verdict v]
//   get <id> | list [--state s] | state <id>
// ---------------------------------------------------------------------------------------------
// realpath BOTH sides: a symlinked invocation (macOS $TMPDIR is under /var -> /private/var) must still run the CLI, not exit 0 silently
function isMain() { try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } }
if (isMain()) {
  const a = process.argv.slice(2);
  const cmd = a.shift();
  const opt = {}; const pos = [];
  for (let i = 0; i < a.length; i++) { if (a[i].startsWith('--')) { opt[a[i].slice(2)] = a[i + 1]; i++; } else pos.push(a[i]); }
  const project = opt.project || process.env.CLAUDE_PROJECT_DIR || process.cwd();
  try {
    const ib = new Inbox(inboxRootFor(project));
    if (cmd === 'put') {
      const msg = JSON.parse(readFileSync(0, 'utf-8'));
      console.log(JSON.stringify(ib.put(msg, { route: opt.route || 'hook', to: opt.to })));
    } else if (cmd === 'stage') {
      const extra = {}; if (opt.reason) extra.reason = opt.reason;
      if (opt.verdict) { try { extra.verdict = JSON.parse(opt.verdict); } catch { extra.verdict = opt.verdict; } }
      // Exit 3 = "no ledger record for this id" (e.g. a message that arrived via the polling
      // fallback and never went through the spool). Distinct from a real failure (exit 1) so the
      // classifier can fall back to the legacy path instead of retrying forever or losing it.
      if (!ib.get(pos[0])) { console.log(JSON.stringify({ id: pos[0], absent: true })); process.exit(3); }
      const r = ib.stage(pos[0], pos[1], extra); console.log(JSON.stringify({ id: r.id, state: r.state }));
    } else if (cmd === 'get') { console.log(JSON.stringify(ib.get(pos[0]))); }
    else if (cmd === 'state') { const r = ib.get(pos[0]); console.log(r ? r.state : 'absent'); }
    else if (cmd === 'rewind') {   // operator recovery: put a record back at a stage (e.g. `rewind <id> received` re-arms a record whose intake hook failed; resets the hook counter)
      if (!pos[0] || !pos[1]) { console.error('usage: a2a-inbox.mjs rewind <id> <stage> [--reason why] --project <dir>'); process.exit(2); }
      if (!ib.get(pos[0])) { console.error('no such message'); process.exit(1); }
      const r = ib.rewind(pos[0], pos[1], opt.reason || 'operator_rewind'); console.log(JSON.stringify({ id: r.id, state: r.state }));
    }
    else if (cmd === 'list') { for (const r of ib.list((x) => !opt.state || x.state === opt.state)) console.log(`${r.id} ${r.state}`); }
    else { console.error('usage: a2a-inbox.mjs <put|stage|get|state|list|rewind> --project <dir>'); process.exit(2); }
  } catch (e) { console.error(`a2a-inbox: ${e.message}`); process.exit(1); }
}

// bech32 npub (BIP-173, 32-byte payload, checksum verified, zero-dep) -> 64-hex, else null.
export function npubToHex(npub) {
  const s = String(npub).toLowerCase(); const pos = s.lastIndexOf('1');
  if (pos < 1 || s.slice(0, pos) !== 'npub' || s.length - pos - 1 < 6) return null;
  const CH = 'qpzry9x8gf2tvdw0s3jn54khce6mua7l'; const data = [];
  for (const c of s.slice(pos + 1)) { const v = CH.indexOf(c); if (v < 0) return null; data.push(v); }
  const gen = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
  let chk = 1; const expand = [...[...'npub'].map((c) => c.charCodeAt(0) >> 5), 0, ...[...'npub'].map((c) => c.charCodeAt(0) & 31)];
  for (const v of [...expand, ...data]) { const b = chk >>> 25; chk = ((chk & 0x1ffffff) << 5) ^ v; for (let i = 0; i < 5; i++) if ((b >>> i) & 1) chk ^= gen[i]; }
  if (chk !== 1) return null;
  let acc = 0; let bits = 0; const out = [];
  for (const v of data.slice(0, -6)) { acc = (acc << 5) | v; bits += 5; if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 255); acc &= (1 << bits) - 1; } }
  if (bits >= 5 || acc !== 0) return null;   // leftover bits are padding: fewer than 5 and all zero (BIP-173 / NIP-19 canonical form)
  return out.length === 32 ? Buffer.from(out).toString('hex') : null;
}
// npub or 64-hex (trimmed, case-insensitive) -> lowercase hex, else ''.
function npubHex(v) {
  const q = String(v || '').trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(q) ? q : npubToHex(q) || '';
}

// Retention + per-sender quota resync, hourly (first run after 60s), in EVERY daemon mode. Injectable timers for tests. Returns the tick.
export function scheduleRetention(spool, { retDays = 30, log = () => {}, setTimeoutFn = setTimeout, setIntervalFn = setInterval } = {}) {
  const tick = () => spool.redactOld(retDays).then((n) => { if (n) log(`retention: redacted/removed ${n} finished or skeleton record(s) older than their TTL (ids/states kept for dedup where content-only)`); }).catch((e) => log(`retention error: ${e.message}`));
  setTimeoutFn(tick, 60000)?.unref?.(); setIntervalFn(tick, 3600000)?.unref?.();
  return tick;
}
