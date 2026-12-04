// a2a-mcp-auth.mjs — pluggable CALLER-AUTHENTICATION strategies for the A2A MCP server (lib/a2a-mcp.mjs; docs/a2a-mcp.md).
//
// One interface, two strategies. The model can call any tool with any arguments, so a tool call is trusted only through something the model
// cannot write:
//
//   strategy                 who vouches for the caller                                             harnesses
//   codex   (meta)           Codex itself writes `_meta["x-codex-turn-metadata"] = {thread_id, turn_id}` into every tools/call   Codex (interactive)
//   launch  (binding)        the process was started FOR one registered session; the identity was fixed at spawn from a one-time nonce
//                            file the launcher wrote and this process consumed (and deleted) before serving a single request      ACP / any harness that spawns one MCP process per session
//
// Interface (everything else refuses; every refusal is the same indistinguishable "no such message", no oracle):
//   strategy.name
//   strategy.identify({ project, meta, store })                  -> { ok: true, caller: { strategy, key } } | { ok: false }      (share tools need only this)
//   strategy.authorizeMessage({ project, meta, id, nonce, store }) -> auth for readMessage/replyMessage | { ok: false, error, code }
//
// `_meta` is ignored by the launch strategy and the binding is ignored by the codex strategy: a harness cannot be talked into the other regime.
// Nothing here touches the network or the identity.

import { readFileSync, mkdirSync, renameSync, unlinkSync, lstatSync, fstatSync, openSync, writeSync, fsyncSync, closeSync, constants as FS } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Inbox, inboxRootFor } from './a2a-inbox.mjs';
import { BridgeStore, iso } from './a2a-bridge-lib.mjs';
import { authorizeCall, CodexDeliveries, pubkeyOfProject, sha256, stamp } from './a2a-codex-lib.mjs';

const NOPE = (id) => `no such message "${String(id || '').slice(0, 24)}" for this session`;
const fail = (id, m = NOPE(id), code = 2) => ({ ok: false, error: m, code });
const eqHash = (a, b) => { const x = Buffer.from(String(a)); const y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
const SAFE = /^[A-Za-z0-9._:@-]{1,128}$/;

// ---------------------------------------------------------------------------------------------------------------------------------------
// strategy (a): Codex turn metadata (+ per-message nonce) — message-level rules live in a2a-codex-lib.authorizeCall (unchanged)
// ---------------------------------------------------------------------------------------------------------------------------------------
export function codexStrategy() {
  return {
    name: 'codex',
    identify({ project, meta, store = new BridgeStore() }) {
      let selfHex; try { selfHex = pubkeyOfProject(project); } catch { return { ok: false }; }
      const e = store.entryFor(selfHex); if (!e || e.harness !== 'codex' || e.project !== project) return { ok: false };
      const tm = meta && typeof meta === 'object' ? meta['x-codex-turn-metadata'] : null;
      if (!tm || typeof tm.thread_id !== 'string' || typeof tm.turn_id !== 'string' || !tm.turn_id || tm.thread_id !== e.threadId) return { ok: false };
      return { ok: true, caller: { strategy: 'codex', key: `${tm.thread_id}/${tm.turn_id}` } };
    },
    authorizeMessage({ project, meta, id, nonce, store }) { return authorizeCall({ project, meta, id, nonce, store }); },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// strategy (b): per-session LAUNCH BINDING
// ---------------------------------------------------------------------------------------------------------------------------------------
// Files (all 0600, under <inbox root>/mcp-bindings):
//   <id>.json         the binding record: {id, project, harness, sessionKey, nonceHash, expiresAt, state: issued|bound|revoked, boundPid, boundAt}
//   <id>.nonce        the one-time secret, JSON {id, nonce}; written by the LAUNCHER, consumed (renamed, read, deleted) by the MCP process
// The binding is tied to the REGISTERED SESSION RECORD: at every call the bridge registry entry of this project must still exist, belong to this
// project and carry sessionId === binding.sessionKey (and the same harness) — a session that was re-registered or unregistered loses its tools.
export const bindingsDir = (project) => join(inboxRootFor(project), 'mcp-bindings');
const writeNew = (path, content, mode = 0o600) => { const fd = openSync(path, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, mode); try { writeSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); } };
// Replace a binding record atomically (a concurrent reader sees the old or the new record, never a truncated one).
const replaceRecord = (path, rec) => { const tmp = `${path}.tmp.${process.pid}.${randomBytes(3).toString('hex')}`; writeNew(tmp, JSON.stringify(rec)); renameSync(tmp, path); };
const ownerOnly = (st) => typeof process.getuid !== 'function' || st.uid === process.getuid();
// The bindings directory must be a real directory of this user that nobody else can write (else another user could plant or swap entries).
function trustedDir(dir) { const st = lstatSync(dir); return st.isDirectory() && ownerOnly(st) && !(st.mode & 0o022); }

// Issued by whatever starts the harness session (an adapter / the operator), BEFORE the harness (and its MCP child) starts.
// Returns { id, bindFile }: pass `bindFile` to the MCP child as `--bind-file F` (or env A2A_MCP_BIND_FILE=F).
export function issueBinding({ project, harness, sessionKey, ttlSec = 300, store = new BridgeStore() }) {
  project = resolve(project);
  if (!SAFE.test(String(harness || '')) || harness === 'codex') throw new Error('harness must be a short token other than "codex" (Codex uses turn metadata)');
  if (!SAFE.test(String(sessionKey || ''))) throw new Error('sessionKey must be the registered session id (short token)');
  const ttl = Number(ttlSec); if (!(ttl >= 5 && ttl <= 3600)) throw new Error('ttlSec must be 5..3600');
  const e = store.entryFor(pubkeyOfProject(project));
  if (!e || e.project !== project || e.sessionId !== sessionKey || (e.harness || 'claude') !== harness) throw new Error('no registered session record matches {project, harness, sessionKey} (register the session with the bridge first)');
  const dir = bindingsDir(project); mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!trustedDir(dir)) throw new Error(`${dir} must be a directory owned by this user and writable only by it (chmod 700)`);
  const id = randomBytes(12).toString('hex'); const nonce = randomBytes(24).toString('hex');
  writeNew(join(dir, `${id}.json`), JSON.stringify({ id, project, harness, sessionKey, nonceHash: sha256(nonce), createdAt: iso(), expiresAt: new Date(Date.now() + ttl * 1000).toISOString(), state: 'issued' }));
  const bindFile = join(dir, `${id}.nonce`); writeNew(bindFile, JSON.stringify({ id, nonce }));
  return { id, bindFile };
}
// Revocation is under the same lock as consumption, so a revoke can never be overwritten by a concurrent consume (or vice versa).
export function revokeBinding(project, id) {
  project = resolve(project); if (!/^[0-9a-f]{24}$/.test(String(id || ''))) return false;
  const f = join(bindingsDir(project), `${id}.json`);
  return new Inbox(inboxRootFor(project)).withLock(`mcpb-${id}`, () => {
    let r; try { r = JSON.parse(readFileSync(f, 'utf-8')); } catch { return false; }
    r.state = 'revoked'; r.revokedAt = iso(); replaceRecord(f, r);
    try { unlinkSync(join(bindingsDir(project), `${id}.nonce`)); } catch { /* already consumed */ }
    return true;
  });
}

// Called ONCE by the MCP process at startup. Single use: the nonce file is renamed to a private name first (atomic: a second claimer gets ENOENT),
// read, and deleted; the identity then lives only in memory. Returns { ok, binding } or { ok:false, reason } (the reason goes to stderr only).
export function consumeBinding({ project, bindFile, harness }) {
  project = resolve(project);
  try {
    if (typeof bindFile !== 'string' || !bindFile.startsWith('/')) return { ok: false, reason: 'bind file path must be absolute' };
    const dir = bindingsDir(project); if (dirname(bindFile) !== dir || !/^[0-9a-f]{24}\.nonce$/.test(bindFile.slice(dir.length + 1))) return { ok: false, reason: 'bind file is not in this project\'s mcp-bindings directory' };
    if (!trustedDir(dir)) return { ok: false, reason: 'mcp-bindings directory must be owned by this user and not group/world-writable' };
    const st = lstatSync(bindFile); if (!st.isFile() || !ownerOnly(st) || (st.mode & 0o077)) return { ok: false, reason: 'bind file must be a regular 0600 file owned by this user' };
    const claimed = `${bindFile}.claim.${process.pid}`; renameSync(bindFile, claimed);                  // atomic single-claim
    // Re-check what was actually claimed through the opened descriptor (O_NOFOLLOW): a file swapped in between lstat and rename is refused.
    let n; let fd;
    try {
      fd = openSync(claimed, FS.O_RDONLY | (FS.O_NOFOLLOW || 0)); const fst = fstatSync(fd);
      if (!fst.isFile() || !ownerOnly(fst) || (fst.mode & 0o077) || fst.size > 4096) return { ok: false, reason: 'bind file must be a regular 0600 file owned by this user' };
      n = JSON.parse(readFileSync(fd, 'utf-8'));
    } catch { return { ok: false, reason: 'bind file malformed' }; } finally { if (fd !== undefined) try { closeSync(fd); } catch { /* closed */ } try { unlinkSync(claimed); } catch { /* best effort */ } }
    if (!n || !/^[0-9a-f]{24}$/.test(n.id) || typeof n.nonce !== 'string' || bindFile.slice(dir.length + 1) !== `${n.id}.nonce`) return { ok: false, reason: 'bind file malformed' };
    const ib = new Inbox(inboxRootFor(project)); const rf = join(dir, `${n.id}.json`);
    return ib.withLock(`mcpb-${n.id}`, () => {
      let rec; try { rec = JSON.parse(readFileSync(rf, 'utf-8')); } catch { return { ok: false, reason: 'unknown binding' }; }
      if (rec.state !== 'issued') return { ok: false, reason: `binding is ${rec.state}` };
      if (!(Date.parse(rec.expiresAt) >= Date.now())) return { ok: false, reason: 'binding expired' };   // also refuses a missing/garbled expiry
      if (!eqHash(sha256(n.nonce), rec.nonceHash)) return { ok: false, reason: 'nonce mismatch' };
      if (rec.project !== project) return { ok: false, reason: 'binding is for another project' };
      if (harness && rec.harness !== harness) return { ok: false, reason: 'binding is for another harness' };
      rec.state = 'bound'; rec.boundPid = process.pid; rec.boundAt = iso(); replaceRecord(rf, rec);
      return { ok: true, binding: { id: rec.id, harness: rec.harness, sessionKey: rec.sessionKey } };
    });
  } catch (e) { return { ok: false, reason: `cannot consume binding (${e.code || 'error'})` }; }
}

// Per-message delivery records for launch-bound sessions: same shape and rules as the Codex ones (create-once nonce hash, first reader owns the
// answer), stored in their own directory. The adapter that dispatches a message to such a session calls grantMessage and puts the returned
// {id, nonce} into the pointer.
export const mcpDeliveries = (inboxRoot) => new CodexDeliveries(inboxRoot, 'mcp-deliveries');
export function grantMessage({ project, msgId, sessionKey }) {
  project = resolve(project); if (!/^[0-9a-f]{64}$/.test(msgId)) throw new Error('bad message id'); if (!SAFE.test(String(sessionKey || ''))) throw new Error('bad session key');
  const cd = mcpDeliveries(inboxRootFor(project)); const nonce = randomBytes(12).toString('hex');
  return cd.ib.withLock(`cd-${msgId.slice(0, 32)}`, () => {
    const ex = cd.get(msgId); if (ex) return { created: false, id: msgId.slice(0, 20), nonce: null };   // a repeat keeps the first nonce (the original pointer must keep working)
    cd._write(msgId, { msgId, sessionKey, project, cycle: 1, nonce, nonceHash: sha256(nonce), state: 'sending', createdAt: iso(), events: [{ t: iso(), stage: 'created' }] });
    return { created: true, id: msgId.slice(0, 20), nonce };
  });
}
export function closeGrant(project, msgId) { return mcpDeliveries(inboxRootFor(resolve(project))).update(msgId, (r) => { r.state = 'closed'; return stamp(r, 'closed'); }); }

// `binding` is the object consumeBinding returned (or null: nothing is authenticated and everything is refused).
export function launchStrategy(binding) {
  const live = ({ project, store = new BridgeStore() }) => {
    if (!binding) return null;
    let selfHex; try { selfHex = pubkeyOfProject(project); } catch { return null; }
    const e = store.entryFor(selfHex); if (!e || e.project !== project || e.sessionId !== binding.sessionKey || (e.harness || 'claude') !== binding.harness) return null;
    let rec; try { rec = JSON.parse(readFileSync(join(bindingsDir(project), `${binding.id}.json`), 'utf-8')); } catch { return null; }
    if (rec.state !== 'bound' || rec.boundPid !== process.pid) return null;                                 // revoked, or not this process's binding
    return e;
  };
  return {
    name: 'launch',
    identify(ctx) { return live(ctx) ? { ok: true, caller: { strategy: 'launch', key: binding.id } } : { ok: false }; },
    authorizeMessage({ project, id, nonce, store }) {
      if (!live({ project, store })) return fail(id);
      const m = /^([0-9a-f]{12,64})$/i.exec(String(id || '')); if (!m || typeof nonce !== 'string' || !/^[0-9a-f]{24}$/.test(nonce)) return fail(id);
      const cd = mcpDeliveries(inboxRootFor(project)); const hits = cd.byPrefix(m[1].toLowerCase());
      if (hits.length !== 1) return fail(id, hits.length > 1 ? `"${id}" is ambiguous — use a longer id` : NOPE(id));
      const rec = cd.get(hits[0]); if (!rec || rec.sessionKey !== binding.sessionKey || !eqHash(sha256(nonce), rec.nonceHash)) return fail(id);
      if (!['queued', 'started', 'sending'].includes(rec.state)) return fail(id, `message delivery is "${rec.state}" — it is closed`, 3);
      // `turnId` is what readMessage/replyMessage pin the answer to: with a launch binding the unit is the whole bound session.
      return { ok: true, cd, rec, msgId: hits[0], turnId: binding.id, project };
    },
  };
}

// Strategy chosen at server start. `--auth codex|launch`; default: launch when a bind file is given, else codex.
export function selectStrategy({ project, auth, bindFile, harness }) {
  const mode = auth || (bindFile ? 'launch' : 'codex');
  if (mode === 'codex') return { strategy: codexStrategy() };
  if (mode !== 'launch') return { strategy: launchStrategy(null), error: `unknown auth mode "${String(mode).slice(0, 20)}" (codex|launch)` };
  if (!bindFile) return { strategy: launchStrategy(null), error: 'launch auth needs --bind-file (or A2A_MCP_BIND_FILE)' };
  const c = consumeBinding({ project, bindFile, harness });
  return c.ok ? { strategy: launchStrategy(c.binding), binding: c.binding } : { strategy: launchStrategy(null), error: c.reason };
}
