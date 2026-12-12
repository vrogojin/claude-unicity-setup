#!/usr/bin/env node
// a2a-identity.mjs — per-session Unicity identity profiles and session bindings (design: docs/a2a-identity-model.md).
//
//   a2a-identity.mjs create  [--name N] [--adapter A] [--native-ref R] [--workspace DIR] [--register] [--project DIR]
//   a2a-identity.mjs attach  [--id ID] [--adapter A] [--native-ref R] [--workspace DIR] [--confirm-rebind] [--operator]
//   a2a-identity.mjs fork    [--from ID] [--name N] [--adapter A] [--native-ref R] [--workspace DIR] [--register]
//   a2a-identity.mjs show    [--id ID] [--json]       the caller's identity (or ID); a legacy project identity is reported read-only
//   a2a-identity.mjs list    [--json]                 every profile on this host + the legacy project default(s)
//   a2a-identity.mjs release [--id ID]                the session lets go of the ID (profile, keys and queue are kept)
//   a2a-identity.mjs revoke  --id ID                  the owner or --operator: nothing is ever delivered for this ID again until an operator re-attaches it
//   a2a-identity.mjs root    [--id ID]                print the state root the caller may act as (refuses other identities)
//   Cross-identity operations (--id of an ID the caller session does not own; fork --from X; rebinding or re-attaching a revoked ID) are REFUSED
//   unless the caller passes --operator: same-OS-user LOCAL operator privilege, documented and explicit, NOT an OS boundary.
//
// Model (all of it local, same-host, same-user):
//   * A PROFILE is a state root laid out like a project (`<root>/.claude/agent/{identity,config,daemon,agent-registry,a2a-wake,binding}.json`,
//     `<root>/.claude/agent/a2a/` spool + ledger), so every existing component works unchanged with `--project <root>`.
//     Default location ~/.unicity-a2a/identities/<id8>/ (0700, files 0600; override A2A_IDENTITY_ROOT).
//   * A BINDING (`binding.json` in the profile, authoritative; `index.json` host-wide is a derived cache rebuilt from the profiles) records
//     { id, host, os_principal, adapter, native_ref, workspace, state_root, created, state, epoch }. `epoch` is the fencing token: every
//     mutation takes the one serialized lock (Inbox.withLock), RE-READS the binding under it, re-validates ownership/state/continuity there, and
//     refuses (writing nothing) if the epoch/state the command observed has moved: a real compare-and-set, not a blind overwrite.
//   * create/fork mint a NEW keypair (sphere-helper create-identity; key material is written to identity.json and NEVER printed).
//   * attach re-binds by native_ref and refuses when continuity cannot be proven, unless an operator passes --confirm-rebind.
//   * A legacy <project>/.claude/agent/identity.json is exposed read-only as the project default (no key change, no reassignment).
//   * Peers never reach this code: paths, adapters and native refs come only from the local operator/session.
//   * Same-OS-user file permissions are NOT a security boundary against a hostile local process; they separate sessions, not users.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync, realpathSync, openSync, writeSync, fsyncSync, closeSync, symlinkSync, unlinkSync, lstatSync, rmSync, constants as FS } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { homedir, hostname, userInfo } from 'node:os';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { exitFlush } from './exit-flush.mjs';
import { Inbox, inboxRootFor, fsyncDir, writeFileDurable } from './a2a-inbox.mjs';
import { selfSession, BridgeStore, nativeOf } from './a2a-bridge-lib.mjs';
import { bindingOf, bindingProblem, hasBinding, HEX64, STATES, NATIVE_REF } from './a2a-binding.mjs';
import { renameRetry, sphereHelperOf } from './a2a-platform.mjs';
export { bindingOf, bindingProblem, STATES };

const LIB = dirname(fileURLToPath(import.meta.url));
export const ADAPTERS = ['claude-interactive', 'claude-headless', 'codex-cli', 'codex-desktop', 'session', 'other'];
const iso = () => new Date().toISOString();

export function identityRoot() { return resolve(process.env.A2A_IDENTITY_ROOT || join(homedir(), '.unicity-a2a', 'identities')); }
export const osPrincipal = () => { try { return `uid:${process.getuid ? process.getuid() : userInfo().uid}:${userInfo().username}`; } catch { return `uid:${process.getuid ? process.getuid() : 0}`; } };

// Who is calling? Pure (no store access): shared by IdentityStore and the sending CLI.
export function resolveCaller(o = {}, env = process.env) {
  let adapter = o.adapter; let native_ref = o['native-ref']; let workspace = o.workspace; let detected = false;
  if (!native_ref) { const s = selfSession(env, o.pid ? Number(o.pid) : undefined); if (s?.sessionId) { native_ref = s.sessionId; workspace = workspace || s.cwd; adapter = adapter || 'claude-interactive'; detected = true; } }
  else detected = true;
  workspace = workspace || (detected ? process.cwd() : undefined);
  if (adapter && !ADAPTERS.includes(adapter)) refuse(`--adapter must be one of ${ADAPTERS.join('|')}`);
  if (native_ref && !NATIVE_REF.test(native_ref)) refuse('--native-ref has unusable characters');
  let ws = null; if (workspace) { try { ws = realpathSync(resolve(workspace)); } catch { refuse(`workspace does not exist: ${workspace}`); } }
  return { adapter: adapter || null, native_ref: native_ref || null, workspace: ws, os_principal: osPrincipal(), host: hostname(), explicit: !!(o['native-ref']), operator: o.operator === true || o.operator === 'true' };
}

export class IdentityError extends Error { constructor(msg, code = 2) { super(msg); this.code = code; } }
const refuse = (m, code = 2) => { throw new IdentityError(m, code); };

// The profile's `.claude/hooks` link. POSIX: a directory symlink (unchanged). Windows: a symlink needs elevation or Developer Mode, so a DIRECTORY JUNCTION is created
// instead (no privilege needed; the target must be an absolute path of an existing directory). If the junction cannot be made (e.g. a non-NTFS volume) we FAIL CLOSED with
// a clear message: nothing is copied (a copy would go stale on hook updates and could not be told apart from a planted directory). `io` = { platform, symlink } (tests).
// A junction is reported by lstat() as a symbolic link, and removing it (unlink / non-recursive rm) removes only the link, never the target's contents.
// Staging removal. NEVER recursive through a link: every ancestor (the staging dir, `.claude`) is lstat-validated as a real directory first (an alias is removed as ONE
// entry with unlink, never walked), the hooks link is unlinked and POSITIVELY verified gone (lstat ENOENT), and only then is the recursive rm run. If any step cannot be
// confirmed (e.g. EPERM deleting a Windows junction: Node's rm fallback could follow it into the real hooks dir) the staging dir is KEPT as debris with a warning and no
// recursive rm is attempted. Returns true when the staging dir was removed. `io` = { lstat, unlink, rm } doubles for tests.
const gone = (lst, f) => { try { lst(f); return false; } catch (e) { return !!e && e.code === 'ENOENT'; } };
export function removeStaging(dir, io = {}) {
  const lst = io.lstat || lstatSync, unl = io.unlink || unlinkSync, rm = io.rm || rmSync;
  const keep = (why) => { try { process.stderr.write(`warning: identity staging ${dir} kept (${why}); remove it by hand, nothing was followed\n`); } catch {} return false; };
  const entryOnly = (f) => { try { unl(f); } catch (e) { return keep(`cannot unlink ${f}: ${(e && e.code) || e}`); } return gone(lst, f) ? true : keep(`${f} still present after unlink`); };
  let st; try { st = lst(dir); } catch (e) { return !!e && e.code === 'ENOENT'; }
  if (!st.isDirectory() || st.isSymbolicLink()) return entryOnly(dir);                 // an aliased staging dir: lose the alias entry only
  const cl = join(dir, '.claude'); let cs = null; try { cs = lst(cl); } catch (e) { if (!e || e.code !== 'ENOENT') return keep(`cannot inspect ${cl}: ${(e && e.code) || e}`); }
  if (cs) {
    if (cs.isSymbolicLink() || !cs.isDirectory()) { if (!entryOnly(cl)) return false; }   // an aliased .claude: remove the entry, never its target's children
    else {
      const hk = join(cl, 'hooks'); let hs = null; try { hs = lst(hk); } catch (e) { if (!e || e.code !== 'ENOENT') return keep(`cannot inspect ${hk}: ${(e && e.code) || e}`); }
      if (hs && hs.isSymbolicLink() && !entryOnly(hk)) return false;
    }
  }
  try { rm(dir, { recursive: true, force: true }); } catch { return keep('removal failed'); }
  return true;
}
export function linkHooksDir(target, link, io = {}) {
  const platform = io.platform || process.platform; const symlink = io.symlink || symlinkSync;
  if (platform !== 'win32') { symlink(target, link); return 'symlink'; }
  const abs = resolve(target);
  try { symlink(abs, link, 'junction'); return 'junction'; }
  catch (e) { refuse(`cannot link the hooks directory into the new identity profile: a directory junction ${link} -> ${abs} failed (${(e && e.code) || e}). Windows needs no administrator rights or Developer Mode for a junction, but it must be on an NTFS volume and the hooks directory must exist and be absolute. Create the identity on an NTFS volume (or set A2A_IDENTITY_ROOT to one); nothing was created.`, 3); }
}

// -> { durable }. The rename has HAPPENED when the parent-directory fsync runs: an EIO there is a durability WARNING (durable:false), never a thrown failure -
// throwing would tell the caller a write that is already visible did not happen (a revoke reported failed while the binding is in fact revoked).
function writeAtomic(file, content, mode = 0o600) {
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileDurable(tmp, content, mode);
  renameRetry(tmp, file);
  return dirDurable(dirname(file));   // the rename itself must survive power loss: otherwise a successful revoke could come back as the previous ACTIVE binding
}
let dirSync = fsyncDir;   // test seam (see _setDirSyncForTest)
export function _setDirSyncForTest(f) { const old = dirSync; dirSync = f || fsyncDir; return old; }
function dirDurable(dir) { try { dirSync(dir); return { durable: true }; } catch (e) { return { durable: false, warning: `directory fsync failed after the change was applied (${e.code || e.message})` }; } }
// fsync every directory of a (not yet published) tree, children first, so its entries are durable before the tree is renamed into place. Symlinks are not followed.
function fsyncTree(dir) {
  for (const e of readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) fsyncTree(join(dir, e.name));
  fsyncDir(dir);
}
const readJson = (f) => { try { return JSON.parse(readFileSync(f, 'utf-8')); } catch { return null; } };
const agentDir = (root) => join(root, '.claude', 'agent');
const bindingFile = (root) => join(agentDir(root), 'binding.json');

// x-only hex public key of an identity.json ({public_key: '02'+hex | hex}); null if unusable. Never returns key MATERIAL.
export function pubkeyOfIdentity(file) {
  const j = readJson(file); if (!j) return null;
  const pk = String(j.public_key || ''); const hex = (pk.length === 66 ? pk.slice(2) : pk).toLowerCase();
  return HEX64.test(hex) ? { id: hex, npub: typeof j.npub === 'string' ? j.npub : '' } : null;
}

// Binding state of a state root: `bindingOf` (re-exported above) lives in lib/a2a-binding.mjs, the ONE canonical validator every consumer shares
// (null = legacy root, a complete binding, or {corrupt:true,state:'revoked'}: unreadable AND incomplete bindings fail CLOSED everywhere).

// Guard used by every long-running component (worker, daemon): may this state root still act? `pin` is what the caller last saw
// ({id, epoch, native_ref}) or null. A legacy root (no binding.json) is always ok. A binding that is released/revoked/corrupt/missing-after-pin,
// that names another identity, or whose epoch moved to a DIFFERENT native session fails closed. Same-session epoch bumps (release + attach by the
// same session) re-pin. Returns { ok, reason?, pin? }.
export function bindingGate(stateRoot, pin) {
  const b = bindingOf(stateRoot);
  if (!b) return pin ? { ok: false, reason: 'binding_missing' } : { ok: true, pin: null };
  if (b.corrupt) return { ok: false, reason: 'binding_corrupt' };
  if (b.state !== 'active') return { ok: false, reason: `binding_${b.state}` };
  const np = { id: b.id, epoch: b.epoch, native_ref: b.native_ref || null };
  if (!pin) return { ok: true, pin: np };
  if (pin.id !== b.id) return { ok: false, reason: 'binding_identity_changed' };
  if (pin.epoch !== b.epoch && pin.native_ref !== np.native_ref) return { ok: false, reason: 'binding_epoch_changed' };
  return { ok: true, pin: np };
}

// May `caller` SEND as the identity rooted at stateRoot? Same ownership rule as a2a-session: a legacy root (no binding.json) is unchanged; a
// profile root needs an ACTIVE binding owned by the caller's native session (or --operator, same-user local override). Returns { ok, reason?, pin? };
// `pin` ({id, epoch, native_ref}) is what a long send re-checks at its publish boundary (bindingGate).
export function sendGate(stateRoot, caller) {
  const b = bindingOf(stateRoot);
  if (!b) return { ok: true, pin: null };
  if (b.corrupt) return { ok: false, reason: 'binding_corrupt' };
  if (b.state !== 'active') return { ok: false, reason: `binding_${b.state}` };
  if (!caller?.operator && !(caller?.native_ref && b.native_ref === caller.native_ref)) return { ok: false, reason: 'binding_not_owner' };
  return { ok: true, pin: { id: b.id, epoch: b.epoch, native_ref: b.native_ref || null } };
}
// The persisted harness session of a profile (a2a-wake.json `session` key) belongs to the native session that provisioned it: drop it when the
// binding moves to another native session, so the new owner starts a fresh harness session instead of resuming the old one's conversation.
export function invalidateHarnessSession(stateRoot) {
  const wake = readJson(join(agentDir(stateRoot), 'a2a-wake.json')); const key = wake && typeof wake.session === 'string' ? wake.session : null; if (!key) return false;
  const ib = new Inbox(inboxRootFor(stateRoot)); const cur = ib.sessionGet(key); if (!cur) return false;
  ib.sessionPut(key, { invalidated: iso(), reason: 'binding_rebound' }); return true;
}

const pidIsAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

export class IdentityStore {
  constructor(root = identityRoot(), opts = {}) {
    this.root = root; this._io = opts.io || {};   // io: { platform, symlink } doubles for tests (see linkHooksDir)
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.ib = new Inbox(join(root, '.state'));     // lock + steal-serialization primitives only
    this.indexFile = join(root, 'index.json');
    this._seam = null;                              // test seam: called between a command's unlocked pre-check and its locked mutation
  }

  _locked(fn) {
    try { return this.ib.withLock('identity-index', fn, { timeoutMs: Number(process.env.A2A_IDENTITY_LOCK_TIMEOUT_MS) || 15000 }); }
    catch (e) {
      if (/^lock timeout/.test(String(e && e.message))) refuse(`the identity registry is busy: another a2a-identity command holds the lock (${String(e.message).replace(/^lock timeout: /, '')}). Retry in a few seconds; a stale lock is stolen automatically after 30s. If no a2a-identity process is running, inspect ${join(this.root, '.state')}/locks`, 3);
      throw e;
    }
  }

  // Remove abandoned `.new-<pid>-<rand>` staging dirs (they hold freshly minted KEYS): owner pid dead, or older than an hour.
  cleanStaging() {
    let names = []; try { names = readdirSync(this.root); } catch { return 0; }
    let n = 0;
    for (const nm of names) {
      const m = /^\.new-(\d+)-[0-9a-f]+$/.exec(nm); if (!m) continue;
      let age = Infinity; try { age = Date.now() - lstatSync(join(this.root, nm)).mtimeMs; } catch { continue; }
      if (pidIsAlive(Number(m[1])) && age < 3600000) continue;
      // recursive removal JUSTIFIED (round 23 audit): the identity registry lives OUTSIDE every project tree (~/.unicity-a2a/identities, not session-writable through
      // the project), the name matched the exact `.new-<pid>-<hex>` staging pattern, and rmSync never follows symlinks (a symlink entry loses only the link)
      if (removeStaging(join(this.root, nm), this._io)) n++;
    }
    return n;
  }

  // Every profile's binding (authoritative = the per-profile file; the index is only a cache for fast host-wide lookups).
  bindings() {
    const out = [];
    let names = []; try { names = readdirSync(this.root); } catch {}
    for (const n of names.sort()) {
      if (n.startsWith('.') || !/^[0-9a-f]{8}$/.test(n)) continue;
      const b = bindingOf(join(this.root, n)); if (b && !b.corrupt) out.push(b); else if (b?.corrupt) out.push({ id: null, corrupt: true, state: 'revoked', state_root: join(this.root, n) });
    }
    return out;
  }
  // durability warnings of the CURRENT operation (the change itself was applied); public results carry `durable:false` when any occurred
  _begin() { this._warns = []; }                    // every public operation starts clean: a warning left by a throwing earlier operation never leaks into the next result
  _note(r) { if (r && r.durable === false) (this._warns = this._warns || []).push(r.warning); }
  _dur() { const w = this._warns || []; this._warns = []; return w.length ? { durable: false, warnings: w } : {}; }
  _writeIndex() {
    const identities = {}; for (const b of this.bindings()) if (b.id) identities[b.id] = { id8: b.id.slice(0, 8), state_root: b.state_root, adapter: b.adapter, native_ref: b.native_ref, state: b.state, epoch: b.epoch };
    this._note(writeAtomic(this.indexFile, JSON.stringify({ version: 1, identities }, null, 1)));
  }
  find(idPrefix) {
    if (!/^[0-9a-f]{8,64}$/i.test(String(idPrefix || ''))) refuse('--id must be 8..64 hex characters');
    const p = idPrefix.toLowerCase(); const hits = this.bindings().filter((b) => b.id && b.id.startsWith(p));
    if (hits.length > 1) refuse(`id prefix "${p}" is ambiguous`); return hits[0] || null;
  }
  byNativeRef(ref) { return ref ? this.bindings().filter((b) => b.id && b.native_ref === ref) : []; }

  // Resolve who is calling: explicit operator flags win; otherwise the live Claude Code session (its own sessionId + cwd).
  // `operator` (--operator) = same-user LOCAL operator privilege for cross-identity commands. It is a deliberate, documented, auditable override
  // and NOT an OS boundary: any process of the same OS user may pass it (see docs/a2a-identity-model.md).
  caller(o = {}, env = process.env) { return resolveCaller(o, env); }

  _owns(b, c) { return !!(c.native_ref && b && b.native_ref === c.native_ref); }

  // Resolve --id for a caller: ONLY identities the caller session owns (or any, for --operator). A non-owner gets exactly the answer for an
  // unknown id (no existence oracle through root/release/revoke/attach/fork, including no "ambiguous prefix" tell). Any state is returned; callers add state rules.
  // NOT covered: `show --id` and `list` deliberately disclose the PUBLIC facts (id, state) of every profile to any same-user caller; keys, paths and native refs are owner-only.
  _resolveFor(idPrefix, c, what = 'no such identity') {
    if (!/^[0-9a-f]{8,64}$/i.test(String(idPrefix || ''))) refuse('--id must be 8..64 hex characters');
    if (c.operator) { const t = this.find(idPrefix); if (!t) refuse(what, 3); return t; }
    const p = idPrefix.toLowerCase(); const hits = this.bindings().filter((b) => b.id && b.id.startsWith(p) && this._owns(b, c));
    if (hits.length === 0) refuse(what, 3);
    if (hits.length > 1) refuse(`id prefix "${p}" is ambiguous`);
    return hits[0];
  }

  // Mint under a per-staging dir with NO lock held (key generation takes seconds); the global lock is taken only for the check + publish rename.
  _mintProfile({ name, caller, hooksDir, srcProject, forkedFrom }) {
    if (!caller.native_ref) refuse('cannot identify the calling session: run inside the session, or pass --adapter and --native-ref');
    if (!caller.adapter) refuse('--adapter is required when the session cannot be detected');
    if (!caller.workspace) refuse('--workspace is required');
    this.cleanStaging();
    const early = this.byNativeRef(caller.native_ref).filter((b) => b.state === 'active');   // fail fast before the keygen; re-checked under the lock
    if (early.length) refuse(`this session is already bound to identity ${early[0].id.slice(0, 8)} — use "attach" to resume it, or release it first (one session = one ID)`);
    const helper = sphereHelperOf(join(LIB, 'sphere-helper.mjs'));
    // The keypair comes from the same code path as setup.sh (sphere-helper create-identity). stdout is parsed, never echoed; stderr is dropped.
    let idj;
    try { idj = JSON.parse(execFileSync(process.execPath, [helper, 'create-identity'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, NODE_PATH: `${resolve(LIB, '..', 'node_modules')}:${process.env.NODE_PATH || ''}` }, timeout: 60000 })); }
    catch { refuse('could not mint a keypair (sphere-sdk unavailable? run npm install in the framework clone)', 3); }
    const pk = String(idj.public_key || ''); const id = (pk.length === 66 ? pk.slice(2) : pk).toLowerCase();
    if (!HEX64.test(id)) refuse('key generation returned no usable public key', 3);
    const id8 = id.slice(0, 8); const final = join(this.root, id8);
    const stage = join(this.root, `.new-${process.pid}-${randomBytes(4).toString('hex')}`);
    try {
      const ad = agentDir(stage); mkdirSync(join(ad, 'a2a'), { recursive: true, mode: 0o700 });
      writeAtomic(join(ad, 'identity.json'), JSON.stringify(idj));
      // relays/group/owner come from the project that is creating the profile (never keys, never grants, never the peer registry)
      const src = srcProject ? agentDir(srcProject) : null; const sc = (src && readJson(join(src, 'config.json'))) || {};
      writeAtomic(join(ad, 'config.json'), JSON.stringify({ agent_nametag: name || '', owner_npub: sc.owner_npub || '', ...(sc.group ? { group: sc.group } : {}) }));
      const sd = src && readJson(join(src, 'daemon.json')); if (sd) writeAtomic(join(ad, 'daemon.json'), JSON.stringify(sd));
      const harness = caller.adapter === 'claude-headless' ? 'claude' : caller.adapter.startsWith('codex') ? 'codex' : 'session';
      writeAtomic(join(ad, 'a2a-wake.json'), JSON.stringify({ version: 1, enabled: false, harness, workspace: caller.workspace, session: `a2a-${id8}`, peers: [] }, null, 2));
      if (hooksDir) linkHooksDir(hooksDir, join(stage, '.claude', 'hooks'), this._io);
      const binding = { id, host: caller.host, os_principal: caller.os_principal, adapter: caller.adapter, native_ref: caller.native_ref, workspace: caller.workspace, state_root: final, created: iso(), state: 'active', epoch: 1, ...(forkedFrom ? { forked_from: forkedFrom } : {}) };
      writeAtomic(bindingFile(stage), JSON.stringify(binding, null, 2));
      this._seam?.('mint:before-lock');
      this._locked(() => {
        const existing = this.byNativeRef(caller.native_ref).filter((b) => b.state === 'active');
        if (existing.length) refuse(`this session is already bound to identity ${existing[0].id.slice(0, 8)} — use "attach" to resume it, or release it first (one session = one ID)`);
        if (existsSync(final)) refuse(`profile directory ${id8} already exists (id prefix collision) — retry`, 3);
        fsyncTree(stage); renameRetry(stage, final); this._note(dirDurable(this.root));   // profile publication: contents durable, then the new directory entry (a failing fsync after the rename is a warning)
        this._writeIndex();
      });
    } catch (e) { removeStaging(stage, this._io); throw e; }   // JUSTIFIED: `stage` is the private staging dir THIS call created in the registry root (outside any project)
    return { binding: bindingOf(final), npub: pubkeyOfIdentity(join(agentDir(final), 'identity.json'))?.npub || '', ...this._dur() };
  }
  create(o, env = process.env) { this._begin(); return this._mintProfile({ name: o.name, caller: this.caller(o, env), hooksDir: hooksDirFor(o, env), srcProject: srcProjectOf(o, env) }); }
  // fork = a NEW ID for a (forked) session; the original binding is read to record lineage and is never modified.
  // --from needs the caller to own the original or --operator; unknown and not-yours are the SAME error.
  fork(o, env = process.env) {
    this._begin(); const c = this.caller(o, env);
    const orig = o.from ? this._resolveFor(o.from, c, 'no such identity to fork from') : null;
    return this._mintProfile({ name: o.name, caller: c, hooksDir: hooksDirFor(o, env), srcProject: srcProjectOf(o, env), forkedFrom: orig ? orig.id : undefined });
  }

  // Compare-and-set for real: UNDER the lock the binding is re-read; the caller's observed epoch must still be current and `fn` re-validates
  // whatever it depends on (it may throw a refusal). A changed epoch refuses; nothing is written. _mutateLocked assumes the lock is held.
  _mutateLocked(id, fn, { expectEpoch } = {}) {
    const b = bindingOf(join(this.root, id.slice(0, 8))); if (!b || b.corrupt || b.id !== id) refuse('no such identity', 3);
    if (expectEpoch !== undefined && b.epoch !== expectEpoch) refuse(`identity ${id.slice(0, 8)} changed concurrently (epoch ${expectEpoch} -> ${b.epoch}); nothing was changed, re-run the command`);
    const nb = fn({ ...b }); if (!nb) return b;
    nb.epoch = b.epoch + 1; nb.updated = iso();                                  // fencing: every change moves the epoch; readers can detect a stale view
    this._note(writeAtomic(bindingFile(nb.state_root), JSON.stringify(nb, null, 2))); this._writeIndex(); return nb;
  }
  _mutate(id, fn, opts) { return this._locked(() => this._mutateLocked(id, fn, opts)); }

  // attach: resume. Continuity must be PROVEN (same native_ref, same workspace, same OS user, binding not revoked) or an operator confirms.
  // Everything is decided from a FRESH read UNDER the lock; if the target's id/state/epoch moved since the pre-check the attach is refused.
  _attachPlan(o, c, confirm) {
    if (!c.native_ref && !(c.operator && confirm && o.id)) refuse('cannot prove continuity: the session has no native reference (pass --native-ref; an operator may use --operator --confirm-rebind with --id)');
    let target = o.id ? this._resolveFor(o.id, c) : null;
    if (!target) {
      const byRef = this.byNativeRef(c.native_ref).filter((b) => b.state !== 'revoked');
      if (byRef.length === 0 && c.native_ref && this.byNativeRef(c.native_ref).some((b) => b.state === 'revoked')) refuse('this session\'s identity is revoked; only an operator can re-attach it: --id <id> --operator --confirm-rebind');
      if (byRef.length === 0) refuse(c.native_ref ? 'no identity is bound to this session (native reference unknown here): "create" a new one, or an operator can "attach --id <id> --operator --confirm-rebind" if this is a resumed session' : 'no identity given');
      if (byRef.length > 1) refuse('this session matches more than one identity; pass --id');
      target = byRef[0];
    }
    if (target.state === 'revoked' && !(c.operator && confirm)) refuse('identity is revoked; only an operator can re-attach it: --id <id> --operator --confirm-rebind');
    const problems = [];
    if (target.native_ref !== c.native_ref) problems.push('native session reference differs (the session was not resumed under the same id)');
    if (c.workspace && target.workspace !== c.workspace) problems.push('workspace differs');
    if (target.os_principal !== c.os_principal) problems.push('OS user differs');
    if (target.host !== c.host) problems.push('host differs');
    if (c.adapter && target.adapter !== c.adapter) problems.push('adapter differs');
    if (problems.length && !confirm) refuse(`continuity cannot be proven: ${problems.join('; ')}. The ID is NOT reused silently — re-run with --confirm-rebind if you are sure this is the same agent`);
    // moving the binding to a DIFFERENT native session takes the ID from its current owner: only an operator may do that
    if (target.native_ref && target.native_ref !== c.native_ref && !c.operator) refuse('this identity belongs to another native session; moving it needs --operator --confirm-rebind (same-user local operator decision)');
    return { target, problems };
  }
  attach(o, env = process.env) {
    this._begin(); const c = this.caller(o, env); const confirm = o['confirm-rebind'] === true || o['confirm-rebind'] === 'true';
    const pre = this._attachPlan(o, c, confirm);
    this._seam?.('attach:before-lock');
    const res = this._locked(() => {
      const cur = this._attachPlan(o, c, confirm);
      const a = pre.target; const t = cur.target;
      if (t.id !== a.id || t.epoch !== a.epoch || t.state !== a.state || t.native_ref !== a.native_ref) refuse(`identity ${a.id.slice(0, 8)} changed concurrently (state ${a.state} -> ${t.state}, epoch ${a.epoch} -> ${t.epoch}); nothing was changed, re-run the command`);
      // one ACTIVE identity per native session, decided inside the lock
      // uniqueness is enforced on the EFFECTIVE destination native ref: the caller's when the binding moves, else the one it keeps (an operator
      // shell with no native ref of its own must not reactivate an identity whose retained ref already owns another active identity)
      const dest = cur.problems.length ? (c.native_ref || t.native_ref) : t.native_ref;
      if (dest) { const others = this.byNativeRef(dest).filter((b) => b.state === 'active' && b.id !== t.id); if (others.length) refuse(`native session ${dest === c.native_ref ? 'this session' : 'of that identity'} already owns the active identity ${others[0].id.slice(0, 8)}: release it first (one session = one ID)`); }
      // The persisted harness session belongs to the OLD native session. It is invalidated BEFORE the ownership commit (same lock): a crash between the
      // two leaves the OLD owner with a replaced (fresh) harness session - conservative, never the reverse (new owner committed while the old owner's
      // conversation is still resumable). A session record that lacks the `bound` stamp is never resumed by an owned binding anyway (worker start).
      let warning;
      const moves = !!(t.native_ref && cur.problems.length && c.native_ref && c.native_ref !== t.native_ref);
      if (moves) { try { invalidateHarnessSession(t.state_root); } catch (e) { warning = `the persisted harness session could not be invalidated (${String(e && e.message).slice(0, 100)}); the worker refuses it at start (it records which native session it belongs to, and a record without that stamp is never resumed)`; console.error(`a2a-identity: warning: ${warning}`); } }
      const nb = this._mutateLocked(t.id, (b) => {
        b.state = 'active'; if (cur.problems.length) { b.rebinds = (b.rebinds || 0) + 1; b.native_ref = c.native_ref || b.native_ref; b.workspace = c.workspace || b.workspace; b.os_principal = c.os_principal; b.host = c.host; b.adapter = c.adapter || b.adapter; } return b;
      }, { expectEpoch: t.epoch });
      return { binding: nb, rebound: cur.problems.length > 0, problems: cur.problems, ...(warning ? { warning } : {}) };
    });
    // A rebind takes the ID from another native session: that session's bridge registration is stale and is invalidated here (the bridge and
    // `a2a-session` also compare the binding's native_ref, so the old session is already cut off even if this step were skipped).
    // The rebind has COMMITTED: a failure here (bridge-registry lock timeout) must not turn it into an error exit; the old session is cut off by the binding anyway.
    if (res.rebound && pre.target.native_ref && pre.target.native_ref !== res.binding.native_ref) {
      try { this._dropStaleRegistration(res.binding, pre.target.native_ref); }
      catch (e) { res.warning = `${res.warning ? res.warning + '; ' : ''}the rebind succeeded, but the old session's bridge registration could not be removed (${String(e && e.message).slice(0, 120)}); it is already cut off by the binding and the bridge drops it on its next reconcile`; console.error(`a2a-identity: warning: ${res.warning}`); }
    }
    return { ...res, ...this._dur() };
  }
  _dropStaleRegistration(b, oldRef) {
    const store = new BridgeStore();
    store.mutateRegistry((reg) => { const cur = reg.sessions[b.id]; if (cur && nativeOf(cur) === oldRef) delete reg.sessions[b.id]; });
  }

  // release/revoke: the owner (native_ref match) or --operator. The target is re-validated under the lock, so a delayed command can never
  // release/revoke an identity that another session owns by then.
  release(o, env = process.env) {
    this._begin(); const c = this.caller(o, env); const t = this._ownIdentity(o, c);
    this._seam?.('release:before-lock');
    return { binding: this._mutate(t.id, (b) => { if (!c.operator && (b.native_ref !== c.native_ref || b.state !== 'active')) refuse('no such identity', 3); if (b.state !== 'active') refuse(`identity is ${b.state}: release applies only to an active identity (a revoked identity stays revoked until an operator re-attaches it)`); b.state = 'released'; return b; }, { expectEpoch: t.epoch }), ...this._dur() };
  }
  revoke(o, env = process.env) {
    this._begin(); if (!o.id) refuse('--id required');
    const c = this.caller(o, env); const t = this._resolveFor(o.id, c);
    this._seam?.('revoke:before-lock');
    return { binding: this._mutate(t.id, (b) => { if (!c.operator && b.native_ref !== c.native_ref) refuse('no such identity', 3); b.state = 'revoked'; return b; }, { expectEpoch: t.epoch }), ...this._dur() };
  }
  // The identity the CALLER owns (or any, for --operator). Another identity is never returned to a non-owner: no fallback, no sharing,
  // no "nobody detected, so allowed": a caller with no session and no --operator gets the same answer as for an unknown id.
  _ownIdentity(o, c) {
    if (o.id) {
      const t = this._resolveFor(o.id, c);
      if (!c.operator && t.state !== 'active') refuse('no such identity', 3);
      return t;
    }
    if (!c.native_ref) refuse('cannot identify the calling session: run inside the session, or pass --adapter and --native-ref (an operator names the identity with --id --operator)', 3);
    const mine = this.byNativeRef(c.native_ref).filter((b) => b.state === 'active');
    if (mine.length !== 1) refuse(mine.length ? 'ambiguous binding' : 'this session owns no active identity', 3);
    return mine[0];
  }
  stateRootFor(o, env = process.env) { const t = this._ownIdentity(o, this.caller(o, env)); return t.state_root; }

  show(o, env = process.env) {
    const c = this.caller(o, env);
    let b = null;
    if (o.id) b = this.find(o.id);   // public facts (id, state) of an existing profile are visible to any caller (same as `list`); everything else is owner-only (_view). Not an existence-hiding path.
    else if (c.native_ref) b = this.byNativeRef(c.native_ref).find((x) => x.state === 'active') || this.byNativeRef(c.native_ref)[0] || null;
    if (!b && !o.id) { const lg = legacyOf(srcProjectOf(o, env)); if (lg) return lg; }
    if (!b) refuse(o.id ? 'no such identity' : 'no identity bound to this session', 3);
    return this._view(b, c);
  }
  // Full view only for the owner session or --operator; everyone else (including a caller with no detectable session) gets public facts only.
  _view(b, c) {
    const owner = c.operator || this._owns(b, c);
    const npub = pubkeyOfIdentity(join(agentDir(b.state_root), 'identity.json'))?.npub || '';
    if (!owner) return { id: b.id, id8: b.id.slice(0, 8), state: b.state, legacy: false, owner: false };
    return { ...b, id8: b.id.slice(0, 8), npub, legacy: false, owner: true };
  }
  list(o, env = process.env) {
    const c = this.caller(o, env); this.cleanStaging();
    const out = this.bindings().map((b) => (b.id ? this._view(b, c) : { corrupt: true, state: 'revoked', legacy: false }));
    const seen = new Set();
    for (const p of [srcProjectOf(o, env), ...bridgeProjects()]) { if (!p || seen.has(p) || p.startsWith(this.root + '/')) continue; seen.add(p); const lg = legacyOf(p); if (lg) out.push(lg); }
    return out;
  }
}

function bridgeProjects() {
  try { const dir = process.env.A2A_BRIDGE_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'unicity-a2a-bridge'); const r = readJson(join(dir, 'registry.json')); return r?.sessions ? Object.values(r.sessions).map((e) => e.project).filter(Boolean) : []; } catch { return []; }
}
// Legacy project default: READ-ONLY view (public key + paths only). Nothing here can mint, move or rewrite it.
export function legacyOf(project) {
  if (!project) return null; const p = pubkeyOfIdentity(join(agentDir(project), 'identity.json')); if (!p) return null;
  if (hasBinding(project)) return null;   // a profile root (also an unreadable / dangling binding.json: never legacy), not a legacy project
  return { id: p.id, id8: p.id.slice(0, 8), npub: p.npub, legacy: true, state: 'active', state_root: resolve(project), adapter: 'project-default', native_ref: null, note: 'legacy project identity: kept as is (no key change, no reassignment)' };
}
const srcProjectOf = (o, env) => (o.project ? resolve(o.project) : (env.CLAUDE_PROJECT_DIR ? resolve(env.CLAUDE_PROJECT_DIR) : null));
function hooksDirFor(o, env) {
  for (const d of [o.hooks, srcProjectOf(o, env) && join(srcProjectOf(o, env), '.claude', 'hooks'), join(LIB, '..', 'claude_conf', 'hooks')]) {
    if (d && existsSync(join(d, 'on-dm.sh'))) { try { return realpathSync(d); } catch {} }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------- CLI
function parse(argv) {
  const BOOL = ['json', 'register', 'confirm-rebind', 'operator'];
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) { const k = argv[i].slice(2); if (BOOL.includes(k)) o[k] = true; else { if (argv[i + 1] === undefined) refuse(`--${k} needs a value`); o[k] = argv[i + 1]; i++; } }
    else o._.push(argv[i]);
  }
  return o;
}
const pub = (r) => { const b = r.binding; return { id: b.id, id8: b.id.slice(0, 8), npub: r.npub || pubkeyOfIdentity(join(agentDir(b.state_root), 'identity.json'))?.npub || '', adapter: b.adapter, native_ref: b.native_ref, workspace: b.workspace, state_root: b.state_root, state: b.state, epoch: b.epoch, ...(r.rebound !== undefined ? { rebound: r.rebound, problems: r.problems } : {}), ...(r.warning ? { warning: r.warning } : {}), ...(r.durable === false ? { durable: false, warnings: r.warnings || [] } : {}), ...(b.forked_from ? { forked_from: b.forked_from } : {}) }; };

function maybeRegister(r, o) {
  if (!o.register) return null;
  if (r.binding.adapter !== 'claude-interactive') return { skipped: `--register only applies to claude-interactive sessions (adapter ${r.binding.adapter}); enable the wake worker for this profile instead` };
  const a = [join(LIB, 'a2a-bridge.mjs'), 'register', '--project', r.binding.state_root]; if (o.pid) a.push('--pid', o.pid);
  const p = spawnSync(process.execPath, a, { encoding: 'utf-8', env: process.env });
  return { exit: p.status, ...(p.status === 0 ? {} : { error: (String(p.stderr || '').split('\n').find((l) => /^a2a-bridge: /.test(l)) || String(p.stderr || '').trim()).slice(0, 500) }) };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const o = parse(argv); const cmd = o._[0]; const store = () => new IdentityStore();
  const out = (v) => { console.log(JSON.stringify(v, null, o.json ? 0 : 1)); if (v && v.durable === false) for (const w of (v.warnings && v.warnings.length ? v.warnings : ['durability not confirmed'])) console.error(`a2a-identity: WARNING: the change was applied but is NOT confirmed durable: ${w}`); };
  switch (cmd) {
    case 'create': { const r = store().create(o, env); const reg = maybeRegister(r, o); out({ ...pub(r), ...(reg ? { register: reg } : { next: 'start waking: a2a-bridge.sh register (interactive) or a2a-wake.sh enable (headless) with CLAUDE_PROJECT_DIR=<state_root>' }), note: 'key material was written to the profile (0600) and is never printed; back it up from there' }); return 0; }
    case 'fork': { const r = store().fork(o, env); const reg = maybeRegister(r, o); out({ ...pub(r), ...(reg ? { register: reg } : {}) }); return 0; }
    case 'attach': { const r = store().attach(o, env); const reg = maybeRegister(r, o); out({ ...pub(r), ...(reg ? { register: reg } : {}) }); return 0; }
    case 'release': out(pub(store().release(o, env))); return 0;
    case 'revoke': out(pub(store().revoke(o, env))); return 0;
    case 'root': console.log(store().stateRootFor(o, env)); return 0;
    case 'show': { const v = store().show(o, env); out(v); return 0; }
    case 'list': {
      const l = store().list(o, env);
      if (o.json) { out(l); return 0; }
      for (const b of l) console.log(`${b.legacy ? 'legacy ' : 'profile'} ${b.id ? b.id.slice(0, 8) : '????????'}  ${String(b.state).padEnd(8)} ${b.adapter || ''} ${b.owner === false ? '(another session)' : (b.state_root || '')}`);
      if (!l.length) console.log('(no identities)'); return 0;
    }
    default: console.log(readFileSync(fileURLToPath(import.meta.url), 'utf-8').split("\n").slice(1, 14).join('\n')); return cmd ? 2 : 0;
  }
}
const isMain = (() => { try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
// exitFlush, not process.exit: `list --json` / `show` print one large document that a bare exit truncates when the reader is a pipe
// (this module is imported by the daemon, so test sandboxes that copy a fixed lib list must also copy exit-flush.mjs).
if (isMain) main().then((c) => exitFlush(c || 0)).catch((e) => { console.error(`a2a-identity: ${e.message}`); return exitFlush(e instanceof IdentityError ? e.code : 1); });
