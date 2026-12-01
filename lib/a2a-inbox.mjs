#!/usr/bin/env node
// a2a-inbox.mjs — durable inbound A2A spool + lifecycle ledger.
//
// WHY THIS EXISTS. The legacy intake path (daemon -> on-dm.sh -> $STATE_DIR/agent-messages.json)
// lives under /tmp, is rewritten read-modify-write, is capped by dropping the oldest entries,
// and the daemon recorded "seen"/advanced its cursor BEFORE (and regardless of) whether the
// hook persisted anything. A message could therefore be lost with every component reporting
// success. This module is the narrow replacement for the *durability* half only:
//
//   * one file per message, keyed by the canonical relay event id  (no shared file -> no
//     read-modify-write race, no cap eviction, no "reset corrupt file" data loss)
//   * created with link(2) so a duplicate id can never overwrite an existing record
//   * data fsync'd, then the directory fsync'd, BEFORE put() returns -> the daemon may only
//     mark an id seen / advance its replay cursor after put() succeeded
//   * lives under <project>/.claude/agent/a2a/ (persistent, mode 0700), NOT /tmp
//
// AUTHORIZATION IS NOT RE-IMPLEMENTED HERE. classify-inbound.sh + agent-registry.sh remain the
// only authorization/SIF/quarantine decision-makers; this ledger only records their verdict
// and the lifecycle that follows. Nothing in this file decides who may do what.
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
  readFileSync, writeFileSync, readdirSync, statSync, existsSync, rmSync, constants as FS,
} from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { fileURLToPath } from 'node:url';

export const SCHEMA_VERSION = 1;
export const STAGES = ['received', 'classified', 'queued', 'leased', 'dispatched', 'started', 'finished', 'reply_queued', 'replied'];
// `context_only`: a thread message handed to the agent as CONTEXT only (not addressed to it / catch-up / merge) — it counts as delivered for the thread gate.
export const TERMINALS = ['skipped', 'denied', 'review', 'quarantined', 'failed', 'ambiguous', 'needs_approval', 'loop_suppressed', 'context_only'];
const HEX64 = /^[0-9a-f]{64}$/;
const SAFE_KEY = /^[A-Za-z0-9._-]{1,128}$/;

export function inboxRootFor(projectDir) {
  return resolve(projectDir, '.claude', 'agent', 'a2a');
}

function nowIso() { return new Date().toISOString(); }

function fsyncDir(dir) {
  // Directory fsync makes the new directory entry itself durable. Not supported everywhere
  // (some platforms refuse O_RDONLY fsync on dirs) — best effort there, mandatory elsewhere.
  let fd;
  try { fd = openSync(dir, FS.O_RDONLY); fsyncSync(fd); } catch (e) {
    if (!['EINVAL', 'EPERM', 'ENOTSUP', 'EISDIR'].includes(e.code)) throw e;
  } finally { if (fd !== undefined) try { closeSync(fd); } catch {} }
}

function writeFileDurable(path, data, mode = 0o600) {
  const fd = openSync(path, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, mode);
  try { writeSync(fd, data); fsyncSync(fd); } finally { closeSync(fd); }
}

// Canonical message id. A relay-delivered message always carries the 64-hex Nostr event id
// (the OUTER wrap id for NIP-59 DMs) — that is the identity: the same id arriving live, via
// replay, or via a retry is ONE message, while two distinct events with byte-identical text
// have different ids and stay distinct. Only a message with no usable relay id gets a
// synthetic content id (documented limitation: identical text in the same second collapses).
export function canonicalId(msg) {
  if (msg && typeof msg.id === 'string' && HEX64.test(msg.id)) return { id: msg.id, synthetic: false };
  const basis = JSON.stringify([msg?.type || '', msg?.from || msg?.pubkey || '', msg?.wrap_created_at ?? msg?.created_at ?? '', msg?.content ?? msg?.body ?? '']);
  return { id: createHash('sha256').update(basis).digest('hex'), synthetic: true };
}

// Logical conversation / correlation id. A peer-supplied envelope MAY carry one; it is only a
// correlation label (never an identity, never a path). Sanitised to a short safe token; absent
// -> the message's own id starts a new conversation.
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
export function envelopeIdOf(body) {
  try {
    const o = typeof body === 'string' ? JSON.parse(body) : body;
    if (o && typeof o === 'object' && typeof o.id === 'string' && SAFE_KEY.test(o.id)) return o.id;
  } catch {}
  return null;
}

export class Inbox {
  constructor(root) {
    this.root = root;
    this.dirs = {
      inbox: join(root, 'inbox'), tmp: join(root, 'tmp'), locks: join(root, 'locks'),
      leases: join(root, 'leases'), outbox: join(root, 'outbox'), dead: join(root, 'dead'),
      aliases: join(root, 'aliases'), sessions: join(root, 'sessions'), outbound: join(root, 'outbound'),
    };
    for (const d of Object.values(this.dirs)) mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  path(id) {
    if (!HEX64.test(id)) throw new Error(`invalid message id: ${String(id).slice(0, 20)}`);
    return join(this.dirs.inbox, `${id}.json`);
  }

  // put(msg, meta) -> {status:'new'|'dup', id}. Throws if the record could not be made durable;
  // the caller MUST then neither mark the id seen nor advance the replay cursor.
  put(msg, meta = {}) {
    const { id, synthetic } = canonicalId(msg);
    const final = this.path(id);
    if (existsSync(final)) return { status: 'dup', id };
    const body = msg.content ?? msg.body ?? '';
    const envId = envelopeIdOf(body);
    const from0 = msg.from || msg.pubkey || '';
    const aliasFile = envId ? join(this.dirs.aliases, `${createHash('sha256').update(`env|${from0}|${envId}`).digest('hex')}.json`) : null;
    if (aliasFile && existsSync(aliasFile)) return { status: 'dup', id, aliasOf: JSON.parse(readFileSync(aliasFile, 'utf-8')).id };
    const t = nowIso();
    const rec = {
      v: SCHEMA_VERSION, id, synthetic,
      type: msg.type || 'dm',
      from: msg.from || msg.pubkey || '',
      to: meta.to || msg.to || '',
      envelopeId: envId,
      route: meta.route || 'live',
      convId: correlationOf(body, id),
      wrapCreatedAt: msg.wrap_created_at ?? msg.created_at ?? null,
      receivedAt: t,
      body,                       // raw peer text: untrusted DATA. Never logged by default.
      raw: msg,                   // original daemon message, so hooks can be replayed verbatim
      state: 'received',
      stages: { received: t },
      attempts: { hook: 0, dispatch: 0, reply: 0 },
      events: [],
    };
    const tmp = join(this.dirs.tmp, `${id}.${process.pid}.${randomBytes(4).toString('hex')}`);
    writeFileDurable(tmp, JSON.stringify(rec));
    try {
      try { linkSync(tmp, final); } catch (e) {
        if (e.code === 'EEXIST') return { status: 'dup', id };
        throw e;
      }
      fsyncDir(this.dirs.inbox);
      if (aliasFile) {
        // Alias is written AFTER the record is durable: a crash in between leaves a record with
        // no alias (a later re-wrap would be delivered once more — safe), never an alias with no
        // record (which would swallow a message).
        const at = `${tmp}.alias`;
        writeFileDurable(at, JSON.stringify({ id }));
        try { linkSync(at, aliasFile); } catch (e) { if (e.code !== 'EEXIST') throw e; } finally { try { unlinkSync(at); } catch {} }
        fsyncDir(this.dirs.aliases);
      }
    } finally { try { unlinkSync(tmp); } catch {} }
    return { status: 'new', id };
  }

  get(id) {
    try { return JSON.parse(readFileSync(this.path(id), 'utf-8')); } catch (e) {
      if (e.code === 'ENOENT') return null;
      throw e;
    }
  }

  list(filter = () => true) {
    const out = [];
    for (const f of readdirSync(this.dirs.inbox)) {
      if (!f.endsWith('.json')) continue;
      try {
        const r = JSON.parse(readFileSync(join(this.dirs.inbox, f), 'utf-8'));
        if (filter(r)) out.push(r);
      } catch { /* a torn read is impossible (rename/link publish); skip anything unparsable */ }
    }
    return out.sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)) || a.id.localeCompare(b.id));
  }

  // Per-record mutual exclusion via mkdir (portable: no flock on macOS). Hardened after review:
  //  * an owner token is written and the lock is released ONLY if that token is still ours
  //    (a stolen/expired lock is never deleted out from under its new holder)
  //  * stealing a dead/expired lock is serialized behind a steal guard and re-verified under it (same owner token), then the stale
  //    directory is renamed away and removed — two waiters can no longer both delete a fresh lock
  //  * every read of the lock directory tolerates it vanishing mid-check (holder released) → just retry
  withLock(name, fn, { timeoutMs = 5000, staleMs = 30000 } = {}) {
    if (!SAFE_KEY.test(name)) throw new Error('bad lock name');
    const dir = join(this.dirs.locks, `${name}.lock`);
    const token = randomBytes(8).toString('hex');
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        mkdirSync(dir, { mode: 0o700 });
        try { writeFileDurable(join(dir, 'owner'), JSON.stringify({ pid: process.pid, host: hostname(), t: Date.now(), token })); }
        catch (e) { rmSync(dir, { recursive: true, force: true }); throw e; }
        break;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
        let stale = false; let judged = null;   // judged = the owner token we saw when we decided it was stale (null = ownerless dir)
        try {
          const o = JSON.parse(readFileSync(join(dir, 'owner'), 'utf-8'));
          judged = typeof o.token === 'string' ? o.token : null;
          stale = (o.host === hostname() && !pidAlive(o.pid)) || Date.now() - o.t > staleMs;
        } catch (e2) {
          // owner file absent/unreadable: either the holder is between mkdir and writing owner (fresh) or died there
          try { stale = Date.now() - statSync(dir).mtimeMs > staleMs; } catch { continue; /* released meanwhile */ }
        }
        if (stale) {
          // Only ONE waiter at a time may remove a lock (steal guard), and it re-verifies under the guard that the dir still holds the very
          // owner it judged stale. A bare rename is not compare-and-swap: with two waiters holding the same verdict, the second rename would
          // move a lock that a third process had just acquired (two holders at once).
          const guard = `${dir}.steal`;
          let have = false;
          try { mkdirSync(guard, { mode: 0o700 }); have = true; } catch (e3) {
            if (e3.code !== 'EEXIST') throw e3;
            try { if (Date.now() - statSync(guard).mtimeMs > 5000) rmSync(guard, { recursive: true, force: true }); } catch { /* released meanwhile */ }   // a stealer that died mid-steal
          }
          if (have) {
            try {
              let still = false;
              try { still = JSON.parse(readFileSync(join(dir, 'owner'), 'utf-8')).token === judged && judged !== null; } catch {
                try { still = judged === null && Date.now() - statSync(dir).mtimeMs > staleMs; } catch { /* gone */ }
              }
              if (still) { const grave = `${dir}.stale.${process.pid}.${randomBytes(4).toString('hex')}`; try { renameSync(dir, grave); rmSync(grave, { recursive: true, force: true }); } catch { /* gone */ } }
            } finally { try { rmSync(guard, { recursive: true, force: true }); } catch {} }
            continue;
          }
        }
        if (Date.now() > deadline) throw new Error(`lock timeout: ${name}`);
        sleepMs(15);
      }
    }
    try { return fn(); } finally {
      try { if (JSON.parse(readFileSync(join(dir, 'owner'), 'utf-8')).token === token) rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  }

  // Read-modify-write ONE record, atomically (tmp + fsync + rename + dir fsync) under its lock.
  update(id, mutate) {
    return this.withLock(`rec-${id}`, () => {
      const rec = this.get(id);
      if (!rec) throw new Error(`no such message: ${id}`);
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
  stage(id, name, extra = {}, { force = false } = {}) {
    return this.update(id, (r) => {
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
    });
  }

  // Compare-and-set `queued` → `leased`. Two workers (or a worker and a recovery pass) can never both
  // claim the same record: the check and the stamp happen under the record lock.
  claim(id, extra = {}) {
    let won = false;
    this.update(id, (r) => {
      if (r.state !== 'queued') return r;
      const t = nowIso(); r.stages.leased = t; r.state = 'leased'; r.events.push({ t, stage: 'leased', ...redactExtra(extra) }); won = true; return r;
    });
    return won;
  }

  bump(id, counter) {
    return this.update(id, (r) => { r.attempts[counter] = (r.attempts[counter] || 0) + 1; return r; });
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
    const cutoff = Date.now() - ttlDays * 86400000; let n = 0; let i = 0;
    let names = []; try { names = readdirSync(this.dirs.inbox).filter((f) => f.endsWith('.json')); } catch { return 0; }
    for (const f of names) {
      if (++i % chunk === 0) await new Promise((r) => setImmediate(r));
      let rec; try { rec = JSON.parse(readFileSync(join(this.dirs.inbox, f), 'utf-8')); } catch { continue; }
      if (rec.pruned || !DONE.has(rec.state) || !(Date.parse(rec.receivedAt) < cutoff)) continue;
      try { this.update(rec.id, (r) => { if (!DONE.has(r.state) || r.pruned) return r; r.body = ''; r.raw = undefined; r.answer = undefined; r.pruned = nowIso(); r.events.push({ t: nowIso(), stage: 'content_redacted' }); return r; }); n++; } catch {}
    }
    return n;
  }

  rewind(id, to, reason) {
    if (!STAGES.includes(to)) throw new Error(`cannot rewind to ${to}`);
    const res = this.update(id, (r) => {
      if (r.pruned) throw new Error('refusing: this record\'s content was removed by retention (nothing left to process)');
      const t = nowIso();
      for (const st of STAGES.slice(STAGES.indexOf(to) + 1)) delete r.stages[st];
      r.state = to;
      if (to === 'received') r.attempts.hook = 0;
      r.events.push({ t, stage: `rewind:${to}`, reason: String(reason || '').slice(0, 200) });
      return r;
    });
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
    if (existsSync(final)) return { status: 'dup', id: rec.id };
    const tmp = join(this.dirs.tmp, `ob.${rec.id}.${process.pid}.${randomBytes(4).toString('hex')}`);
    writeFileDurable(tmp, JSON.stringify({ v: SCHEMA_VERSION, state: 'pending', attempts: 0, nextAttemptAt: 0, createdAt: nowIso(), ...rec }));
    try { try { linkSync(tmp, final); } catch (e) { if (e.code === 'EEXIST') return { status: 'dup', id: rec.id }; throw e; } fsyncDir(this.dirs.outbox); }
    finally { try { unlinkSync(tmp); } catch {} }
    return { status: 'new', id: rec.id };
  }
  outboxList(filter = () => true) {
    const out = [];
    for (const f of readdirSync(this.dirs.outbox)) { if (!f.endsWith('.json')) continue;
      try { const r = JSON.parse(readFileSync(join(this.dirs.outbox, f), 'utf-8')); if (filter(r)) out.push(r); } catch {} }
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
  outboundList() {
    const out = [];
    for (const f of readdirSync(this.dirs.outbound)) { if (!f.endsWith('.json')) continue; try { out.push(JSON.parse(readFileSync(join(this.dirs.outbound, f), 'utf-8'))); } catch {} }
    return out;
  }

  // ---- per-session lease (serialises work per harness session; crash recovery by expiry) ----
  // Exclusive create (O_EXCL). A lease whose holder is dead (same host) or expired is stolen.
  acquireLease(sessionKey, holder, ttlMs = 120000) {
    if (!SAFE_KEY.test(sessionKey)) throw new Error('bad session key');
    const file = join(this.dirs.leases, `${sessionKey}.lease`);
    const token = randomBytes(8).toString('hex');
    // Whole check-steal-create sequence runs under a lock, so two stealers cannot each rename the other's
    // fresh lease away (the review's double-owner window).
    return this.withLock(`lease-${sessionKey}`, () => {
      let cur = null; try { cur = JSON.parse(readFileSync(file, 'utf-8')); } catch (e) { if (e.code !== 'ENOENT') cur = { corrupt: true, expires: 0 }; }
      if (cur) {
        const dead = cur.host === hostname() && !pidAlive(cur.pid);
        if (!(dead || cur.corrupt || cur.expires < Date.now())) return null;      // held by a live worker
        try { unlinkSync(file); } catch {}
      }
      writeFileDurable(file, JSON.stringify({ token, pid: process.pid, host: hostname(), holder, expires: Date.now() + ttlMs }));
      return { token, file, key: sessionKey };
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
  releaseLease(lease) {
    try { this.withLock(`lease-${lease.key}`, () => { const cur = JSON.parse(readFileSync(lease.file, 'utf-8')); if (cur.token === lease.token) unlinkSync(lease.file); }); } catch {}
  }
}

// Never let free-form stage metadata smuggle message bodies or secrets into the event log.
function redactExtra(extra) {
  const out = {};
  for (const [k, v] of Object.entries(extra || {})) {
    if (['body', 'raw', 'nsec', 'secret', 'token', 'mnemonic', 'text', 'answer'].includes(k)) continue;
    out[k] = typeof v === 'string' ? v.slice(0, 300) : v;
  }
  return out;
}

function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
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
