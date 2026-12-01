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

import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync, openSync, writeSync, fsyncSync, closeSync, constants as FS, linkSync, unlinkSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { Inbox } from './a2a-inbox.mjs';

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
export function createOnceFile(path, content, mode = 0o600) {
  const tmp = join(dirname(path), `.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
  const fd = openSync(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, mode);
  try { writeSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
  try { linkSync(tmp, path); return true; }
  catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  finally { try { unlinkSync(tmp); } catch {} }
}

export class BridgeStore {
  constructor(root = bridgeRoot()) {
    this.root = root;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.deliveries = join(root, 'deliveries'); mkdirSync(this.deliveries, { recursive: true, mode: 0o700 });
    this.ib = new Inbox(join(root, 'state'));             // reuse its battle-tested lock + lease primitives only
    this.regFile = join(root, 'registry.json');
  }

  // ---- registry ----
  registry() { try { const j = JSON.parse(readFileSync(this.regFile, 'utf-8')); return j && typeof j.sessions === 'object' ? j : { version: 1, sessions: {} }; } catch { return { version: 1, sessions: {} }; } }
  mutateRegistry(fn) {
    return this.ib.withLock('registry', () => {
      const reg = this.registry(); const out = fn(reg);
      const tmp = `${this.regFile}.tmp.${process.pid}.${randomBytes(3).toString('hex')}`;
      writeFileSync(tmp, JSON.stringify(reg, null, 1), { mode: 0o600 }); renameSync(tmp, this.regFile);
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
    const rec = { key, msgId, pubkey, project, peer8: String(peer || '').replace(/[^0-9a-f]/g, '').slice(0, 8), kind, state: 'pending', attempts: 0, nextAttemptAt: 0, createdAt: iso(), events: [{ t: iso(), stage: 'pending' }] };
    const tmp = join(this.deliveries, `.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
    const fd = openSync(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, 0o600);
    try { writeSync(fd, JSON.stringify(rec)); fsyncSync(fd); } finally { closeSync(fd); }
    try { linkSync(tmp, p); return { status: 'new', rec }; }
    catch (e) { if (e.code === 'EEXIST') return { status: 'dup', rec: this.getDelivery(key) }; throw e; }
    finally { try { unlinkSync(tmp); } catch {} }
  }
  // A worker retry of an UNDELIVERED message (the bridge gave up on it) starts a fresh delivery cycle; closed messages stay closed.
  resetDelivery(key) {
    return this.updateDelivery(key, (r) => { if (r.state !== 'failed' || /^message_closed/.test(r.lastError || '')) return r; r.state = 'pending'; r.attempts = 0; r.nextAttemptAt = 0; r.lastError = undefined; r.events.push({ t: iso(), stage: 'reset_by_worker_retry' }); return r; });
  }
  // TTL pruning of finished deliveries (and the stored prompt/answer files of their messages)
  prune(ttlDays) {
    const cutoff = Date.now() - ttlDays * 86400000; let n = 0;
    for (const d of this.listDeliveries((x) => (x.state === 'delivered' || x.state === 'failed') && Date.parse(x.createdAt) < cutoff)) {
      try { unlinkSync(this.dpath(d.key)); n++; } catch {}
      const base = join(d.project, '.claude', 'agent', 'a2a');
      for (const f of [join(base, 'session-prompts', `${d.msgId}.txt`), join(base, 'session-answers', `${d.msgId}.json`)]) { try { unlinkSync(f); } catch {} }
    }
    return n;
  }
  updateDelivery(key, fn) {
    return this.ib.withLock(`d-${key}`, () => {
      const r = this.getDelivery(key); if (!r) return null; const out = fn(r) || r;
      const tmp = `${this.dpath(key)}.tmp.${process.pid}.${randomBytes(3).toString('hex')}`;
      writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 }); renameSync(tmp, this.dpath(key)); return out;
    });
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
  if (!pidAlive(entry.pid)) return { ok: false, reason: 'session_not_running' };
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
