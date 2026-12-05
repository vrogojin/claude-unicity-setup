#!/usr/bin/env node
// a2a-identity.mjs — per-session Unicity identity profiles and session bindings (design: docs/a2a-identity-model.md).
//
//   a2a-identity.mjs create  [--name N] [--adapter A] [--native-ref R] [--workspace DIR] [--register] [--project DIR]
//   a2a-identity.mjs attach  [--id ID] [--adapter A] [--native-ref R] [--workspace DIR] [--confirm-rebind]
//   a2a-identity.mjs fork    [--from ID] [--name N] [--adapter A] [--native-ref R] [--workspace DIR] [--register]
//   a2a-identity.mjs show    [--id ID] [--json]       the caller's identity (or ID); a legacy project identity is reported read-only
//   a2a-identity.mjs list    [--json]                 every profile on this host + the legacy project default(s)
//   a2a-identity.mjs release [--id ID]                the session lets go of the ID (profile, keys and queue are kept)
//   a2a-identity.mjs revoke  --id ID                  operator: nothing is ever delivered for this ID again until re-attached by an operator
//   a2a-identity.mjs root    [--id ID]                print the state root the caller may act as (refuses other identities)
//
// Model (all of it local, same-host, same-user):
//   * A PROFILE is a state root laid out like a project (`<root>/.claude/agent/{identity,config,daemon,agent-registry,a2a-wake,binding}.json`,
//     `<root>/.claude/agent/a2a/` spool + ledger), so every existing component works unchanged with `--project <root>`.
//     Default location ~/.unicity-a2a/identities/<id8>/ (0700, files 0600; override A2A_IDENTITY_ROOT).
//   * A BINDING (`binding.json` in the profile, authoritative; `index.json` host-wide is a derived cache rebuilt from the profiles) records
//     { id, host, os_principal, adapter, native_ref, workspace, state_root, created, state, epoch }. `epoch` is the fencing token: every
//     mutation is a compare-and-set under one serialized lock (Inbox.withLock: O_EXCL-style, stale locks are stolen serialized).
//   * create/fork mint a NEW keypair (sphere-helper create-identity; key material is written to identity.json and NEVER printed).
//   * attach re-binds by native_ref and refuses when continuity cannot be proven, unless an operator passes --confirm-rebind.
//   * A legacy <project>/.claude/agent/identity.json is exposed read-only as the project default (no key change, no reassignment).
//   * Peers never reach this code: paths, adapters and native refs come only from the local operator/session.
//   * Same-OS-user file permissions are NOT a security boundary against a hostile local process; they separate sessions, not users.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync, realpathSync, openSync, writeSync, fsyncSync, closeSync, symlinkSync, rmSync, constants as FS } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { homedir, hostname, userInfo } from 'node:os';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Inbox } from './a2a-inbox.mjs';
import { selfSession } from './a2a-bridge-lib.mjs';

const LIB = dirname(fileURLToPath(import.meta.url));
const HEX64 = /^[0-9a-f]{64}$/;
export const ADAPTERS = ['claude-interactive', 'claude-headless', 'codex-cli', 'codex-desktop', 'session', 'other'];
export const STATES = ['active', 'released', 'revoked'];
const NATIVE_REF = /^[A-Za-z0-9._:@-]{1,200}$/;
const iso = () => new Date().toISOString();

export function identityRoot() { return resolve(process.env.A2A_IDENTITY_ROOT || join(homedir(), '.unicity-a2a', 'identities')); }
export const osPrincipal = () => { try { return `uid:${process.getuid ? process.getuid() : userInfo().uid}:${userInfo().username}`; } catch { return `uid:${process.getuid ? process.getuid() : 0}`; } };

export class IdentityError extends Error { constructor(msg, code = 2) { super(msg); this.code = code; } }
const refuse = (m, code = 2) => { throw new IdentityError(m, code); };

function writeAtomic(file, content, mode = 0o600) {
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  const fd = openSync(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL, mode);
  try { writeSync(fd, content); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(tmp, file);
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

// Binding state of a state root (used by the bridge): 'none' (not a profile → legacy/project default), or active|released|revoked|corrupt.
export function bindingOf(stateRoot) {
  const f = bindingFile(stateRoot);
  if (!existsSync(f)) return null;
  const b = readJson(f);
  return b && HEX64.test(b.id || '') && STATES.includes(b.state) ? b : { corrupt: true, state: 'revoked' };   // unreadable binding fails CLOSED
}

export class IdentityStore {
  constructor(root = identityRoot()) {
    this.root = root;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    this.ib = new Inbox(join(root, '.state'));     // lock + steal-serialization primitives only
    this.indexFile = join(root, 'index.json');
  }

  _locked(fn) { return this.ib.withLock('identity-index', fn, { timeoutMs: 15000 }); }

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
  _writeIndex() {
    const identities = {}; for (const b of this.bindings()) if (b.id) identities[b.id] = { id8: b.id.slice(0, 8), state_root: b.state_root, adapter: b.adapter, native_ref: b.native_ref, state: b.state, epoch: b.epoch };
    writeAtomic(this.indexFile, JSON.stringify({ version: 1, identities }, null, 1));
  }
  find(idPrefix) {
    if (!/^[0-9a-f]{8,64}$/i.test(String(idPrefix || ''))) refuse('--id must be 8..64 hex characters');
    const p = idPrefix.toLowerCase(); const hits = this.bindings().filter((b) => b.id && b.id.startsWith(p));
    if (hits.length > 1) refuse(`id prefix "${p}" is ambiguous`); return hits[0] || null;
  }
  byNativeRef(ref) { return ref ? this.bindings().filter((b) => b.id && b.native_ref === ref) : []; }

  // Resolve who is calling: explicit operator flags win; otherwise the live Claude Code session (its own sessionId + cwd).
  caller(o = {}, env = process.env) {
    let adapter = o.adapter; let native_ref = o['native-ref']; let workspace = o.workspace; let detected = false;
    if (!native_ref) { const s = selfSession(env, o.pid ? Number(o.pid) : undefined); if (s?.sessionId) { native_ref = s.sessionId; workspace = workspace || s.cwd; adapter = adapter || 'claude-interactive'; detected = true; } }
    else detected = true;
    workspace = workspace || (detected ? process.cwd() : undefined);
    if (adapter && !ADAPTERS.includes(adapter)) refuse(`--adapter must be one of ${ADAPTERS.join('|')}`);
    if (native_ref && !NATIVE_REF.test(native_ref)) refuse('--native-ref has unusable characters');
    let ws = null; if (workspace) { try { ws = realpathSync(resolve(workspace)); } catch { refuse(`workspace does not exist: ${workspace}`); } }
    return { adapter: adapter || null, native_ref: native_ref || null, workspace: ws, os_principal: osPrincipal(), host: hostname(), explicit: !!(o['native-ref']) };
  }

  _mintProfile({ name, caller, hooksDir, srcProject, forkedFrom }) {
    if (!caller.native_ref) refuse('cannot identify the calling session: run inside the session, or pass --adapter and --native-ref');
    if (!caller.adapter) refuse('--adapter is required when the session cannot be detected');
    if (!caller.workspace) refuse('--workspace is required');
    const helper = process.env.TEAM_SPHERE_HELPER || join(LIB, 'sphere-helper.mjs');
    return this._locked(() => {
      const existing = this.byNativeRef(caller.native_ref).filter((b) => b.state === 'active');
      if (existing.length) refuse(`this session is already bound to identity ${existing[0].id.slice(0, 8)} — use "attach" to resume it, or release it first (one session = one ID)`);
      // The keypair comes from the same code path as setup.sh (sphere-helper create-identity). stdout is parsed, never echoed; stderr is dropped.
      let idj;
      try { idj = JSON.parse(execFileSync(process.execPath, [helper, 'create-identity'], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, NODE_PATH: `${resolve(LIB, '..', 'node_modules')}:${process.env.NODE_PATH || ''}` }, timeout: 60000 })); }
      catch { refuse('could not mint a keypair (sphere-sdk unavailable? run npm install in the framework clone)', 3); }
      const pk = String(idj.public_key || ''); const id = (pk.length === 66 ? pk.slice(2) : pk).toLowerCase();
      if (!HEX64.test(id)) refuse('key generation returned no usable public key', 3);
      const id8 = id.slice(0, 8); const final = join(this.root, id8);
      if (existsSync(final)) refuse(`profile directory ${id8} already exists (id prefix collision) — retry`, 3);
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
        if (hooksDir) symlinkSync(hooksDir, join(stage, '.claude', 'hooks'));
        const binding = { id, host: caller.host, os_principal: caller.os_principal, adapter: caller.adapter, native_ref: caller.native_ref, workspace: caller.workspace, state_root: final, created: iso(), state: 'active', epoch: 1, ...(forkedFrom ? { forked_from: forkedFrom } : {}) };
        writeAtomic(bindingFile(stage), JSON.stringify(binding, null, 2));
        renameSync(stage, final);
      } catch (e) { try { rmSync(stage, { recursive: true, force: true }); } catch {} throw e; }
      this._writeIndex();
      return { binding: bindingOf(final), npub: pubkeyOfIdentity(join(agentDir(final), 'identity.json'))?.npub || '' };
    });
  }
  create(o, env = process.env) { return this._mintProfile({ name: o.name, caller: this.caller(o, env), hooksDir: hooksDirFor(o, env), srcProject: srcProjectOf(o, env) }); }
  // fork = a NEW ID for a (forked) session; the original binding is read to record lineage and is never modified.
  fork(o, env = process.env) {
    const orig = o.from ? this.find(o.from) : null; if (o.from && !orig) refuse('no such identity to fork from', 3);
    const r = this._mintProfile({ name: o.name, caller: this.caller(o, env), hooksDir: hooksDirFor(o, env), srcProject: srcProjectOf(o, env), forkedFrom: orig ? orig.id : undefined });
    return r;
  }

  _mutate(id, fn) {
    return this._locked(() => {
      const b = bindingOf(join(this.root, id.slice(0, 8))); if (!b || b.corrupt || b.id !== id) refuse('no such identity', 3);
      const before = b.epoch; const nb = fn({ ...b }); if (!nb) return b;
      nb.epoch = before + 1; nb.updated = iso();                                  // fencing: every change moves the epoch; readers can detect a stale view
      writeAtomic(bindingFile(nb.state_root), JSON.stringify(nb, null, 2)); this._writeIndex(); return nb;
    });
  }

  // attach: resume. Continuity must be PROVEN (same native_ref, same workspace, same OS user, binding not revoked) or an operator confirms.
  attach(o, env = process.env) {
    const c = this.caller(o, env); const confirm = o['confirm-rebind'] === true || o['confirm-rebind'] === 'true';
    let target = o.id ? this.find(o.id) : null;
    if (o.id && !target) refuse('no such identity', 3);
    if (!c.native_ref && !confirm) refuse('cannot prove continuity: the session has no native reference (pass --native-ref, or --confirm-rebind with --id as an operator decision)');
    const byRef = this.byNativeRef(c.native_ref).filter((b) => b.state !== 'revoked');
    if (!target) {
      if (byRef.length === 0) refuse(c.native_ref ? 'no identity is bound to this session (native reference unknown here): "create" a new one, or "attach --id <id> --confirm-rebind" if this is a resumed session' : 'no identity given');
      if (byRef.length > 1) refuse('this session matches more than one identity; pass --id');
      target = byRef[0];
    }
    if (target.state === 'revoked' && !confirm) refuse('identity is revoked; an operator must attach it with --id and --confirm-rebind');
    const problems = [];
    if (target.native_ref !== c.native_ref) problems.push('native session reference differs (the session was not resumed under the same id)');
    if (c.workspace && target.workspace !== c.workspace) problems.push('workspace differs');
    if (target.os_principal !== c.os_principal) problems.push('OS user differs');
    if (target.host !== c.host) problems.push('host differs');
    if (c.adapter && target.adapter !== c.adapter) problems.push('adapter differs');
    if (problems.length && !confirm) refuse(`continuity cannot be proven: ${problems.join('; ')}. The ID is NOT reused silently — re-run with --confirm-rebind if you are sure this is the same agent`);
    // an ACTIVE binding to a different native session is a second owner: only an explicit confirmation moves it
    const nb = this._mutate(target.id, (b) => {
      b.state = 'active'; if (problems.length) { b.rebinds = (b.rebinds || 0) + 1; b.native_ref = c.native_ref || b.native_ref; b.workspace = c.workspace || b.workspace; b.os_principal = c.os_principal; b.host = c.host; b.adapter = c.adapter || b.adapter; } return b;
    });
    return { binding: nb, rebound: problems.length > 0, problems };
  }

  release(o, env = process.env) {
    const c = this.caller(o, env); const t = this._ownIdentity(o, c);
    return { binding: this._mutate(t.id, (b) => { b.state = 'released'; return b; }) };
  }
  revoke(o) {   // operator action (no caller identity needed): fail closed forever until an operator re-attaches
    if (!o.id) refuse('--id required'); const t = this.find(o.id); if (!t) refuse('no such identity', 3);
    return { binding: this._mutate(t.id, (b) => { b.state = 'revoked'; return b; }) };
  }
  // The identity the CALLER owns. Another identity is never returned: no fallback, no sharing.
  _ownIdentity(o, c) {
    if (o.id) {
      const t = this.find(o.id); if (!t) refuse('no such identity', 3);
      if (c.explicit || c.native_ref) { if (t.native_ref !== c.native_ref || t.state !== 'active') refuse('no such identity', 3); }   // same answer as "unknown": no oracle for other IDs
      return t;
    }
    const mine = this.byNativeRef(c.native_ref).filter((b) => b.state === 'active');
    if (mine.length !== 1) refuse(mine.length ? 'ambiguous binding' : 'this session owns no active identity', 3);
    return mine[0];
  }
  stateRootFor(o, env = process.env) { const t = this._ownIdentity(o, this.caller(o, env)); return t.state_root; }

  show(o, env = process.env) {
    const c = this.caller(o, env); const asSession = !!c.native_ref;
    let b = null;
    if (o.id) b = this.find(o.id);
    else if (c.native_ref) b = this.byNativeRef(c.native_ref).find((x) => x.state === 'active') || this.byNativeRef(c.native_ref)[0] || null;
    if (!b && !o.id) { const lg = legacyOf(srcProjectOf(o, env)); if (lg) return lg; }
    if (!b) refuse(o.id ? 'no such identity' : 'no identity bound to this session', 3);
    return this._view(b, c, asSession);
  }
  _view(b, c, asSession) {
    const owner = !asSession || b.native_ref === c.native_ref;
    const npub = pubkeyOfIdentity(join(agentDir(b.state_root), 'identity.json'))?.npub || '';
    if (!owner) return { id: b.id, id8: b.id.slice(0, 8), state: b.state, legacy: false, owner: false };   // another session's identity: public facts only
    return { ...b, id8: b.id.slice(0, 8), npub, legacy: false, owner: true };
  }
  list(o, env = process.env) {
    const c = this.caller(o, env); const asSession = !!c.native_ref;
    const out = this.bindings().map((b) => (b.id ? this._view(b, c, asSession) : { corrupt: true, state: 'revoked', legacy: false }));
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
  if (existsSync(bindingFile(project))) return null;   // a profile root, not a legacy project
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
  const BOOL = ['json', 'register', 'confirm-rebind'];
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) { const k = argv[i].slice(2); if (BOOL.includes(k)) o[k] = true; else { if (argv[i + 1] === undefined) refuse(`--${k} needs a value`); o[k] = argv[i + 1]; i++; } }
    else o._.push(argv[i]);
  }
  return o;
}
const pub = (r) => { const b = r.binding; return { id: b.id, id8: b.id.slice(0, 8), npub: r.npub || pubkeyOfIdentity(join(agentDir(b.state_root), 'identity.json'))?.npub || '', adapter: b.adapter, native_ref: b.native_ref, workspace: b.workspace, state_root: b.state_root, state: b.state, epoch: b.epoch, ...(r.rebound !== undefined ? { rebound: r.rebound, problems: r.problems } : {}), ...(b.forked_from ? { forked_from: b.forked_from } : {}) }; };

function maybeRegister(r, o) {
  if (!o.register) return null;
  if (r.binding.adapter !== 'claude-interactive') return { skipped: `--register only applies to claude-interactive sessions (adapter ${r.binding.adapter}); enable the wake worker for this profile instead` };
  const a = [join(LIB, 'a2a-bridge.mjs'), 'register', '--project', r.binding.state_root]; if (o.pid) a.push('--pid', o.pid);
  const p = spawnSync(process.execPath, a, { encoding: 'utf-8', env: process.env });
  return { exit: p.status, ...(p.status === 0 ? {} : { error: String(p.stderr || '').trim().split('\n').pop()?.slice(0, 200) }) };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const o = parse(argv); const cmd = o._[0]; const store = () => new IdentityStore();
  const out = (v) => console.log(JSON.stringify(v, null, o.json ? 0 : 1));
  switch (cmd) {
    case 'create': { const r = store().create(o, env); const reg = maybeRegister(r, o); out({ ...pub(r), ...(reg ? { register: reg } : { next: 'start waking: a2a-bridge.sh register (interactive) or a2a-wake.sh enable (headless) with CLAUDE_PROJECT_DIR=<state_root>' }), note: 'key material was written to the profile (0600) and is never printed; back it up from there' }); return 0; }
    case 'fork': { const r = store().fork(o, env); const reg = maybeRegister(r, o); out({ ...pub(r), ...(reg ? { register: reg } : {}) }); return 0; }
    case 'attach': { const r = store().attach(o, env); const reg = maybeRegister(r, o); out({ ...pub(r), ...(reg ? { register: reg } : {}) }); return 0; }
    case 'release': out(pub(store().release(o, env))); return 0;
    case 'revoke': out(pub(store().revoke(o))); return 0;
    case 'root': console.log(store().stateRootFor(o, env)); return 0;
    case 'show': { const v = store().show(o, env); out(v); return 0; }
    case 'list': {
      const l = store().list(o, env);
      if (o.json) { out(l); return 0; }
      for (const b of l) console.log(`${b.legacy ? 'legacy ' : 'profile'} ${b.id ? b.id.slice(0, 8) : '????????'}  ${String(b.state).padEnd(8)} ${b.adapter || ''} ${b.owner === false ? '(another session)' : (b.state_root || '')}`);
      if (!l.length) console.log('(no identities)'); return 0;
    }
    default: console.log(readFileSync(fileURLToPath(import.meta.url), 'utf-8').split('\n').slice(1, 11).join('\n')); return cmd ? 2 : 0;
  }
}
const isMain = (() => { try { return realpathSync(process.argv[1] || '') === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) main().then((c) => process.exit(c || 0)).catch((e) => { console.error(`a2a-identity: ${e.message}`); process.exit(e instanceof IdentityError ? e.code : 1); });
