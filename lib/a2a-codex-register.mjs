// a2a-codex-register.mjs — bridge-CLI side of the interactive Codex wake (docs/a2a-codex-session.md): register a loaded Codex thread, report whether it
// is live, and take back its queued pointers on unregister. Called by lib/a2a-bridge.mjs (which passes its own helpers in: no import cycle).
//
// A refused registration changes NOTHING: everything is validated before the first write (thread id, --peers through the one parser, the wake
// config, the owner gate, the daemon probe), and the registry mutation re-judges ownership and the peers rule under the registry lock and aborts by
// throwing before the registry is rewritten.

import { readFileSync, unlinkSync } from 'node:fs';
import { renameRetry, isAbsPath } from './a2a-platform.mjs';
import { join, resolve, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { writeFileDurable, fsyncDir } from './a2a-inbox.mjs';
import { checkWakeConfig } from './a2a-worker.mjs';
import { nativeOf, pubkeyOf, iso } from './a2a-bridge-lib.mjs';
import { CodexRpc, probeThread, defaultSocket, TESTED_VERSION } from './a2a-codex-rpc.mjs';
import { CODEX, ownerGate, retractAllQueued } from './a2a-codex-delivery.mjs';
import { parsePeers, samePeers } from './a2a-peers.mjs';

// path of a project's wake configuration
export const wakeFileOf = (project) => join(project, '.claude', 'agent', 'a2a-wake.json');
// atomic, DURABLE replace of a small JSON config (0600): exclusive fsynced temporary, rename, directory fsync (the canonical primitives of lib/a2a-inbox.mjs).
// Throws only BEFORE the rename (nothing changed). Once renamed the new content is in place: a failing directory fsync is a durability warning
// ({ durable: false, warning }), never a thrown "write failed" for a write that happened. -> { durable, warning? }
export function replaceJson(file, obj, syncDir = fsyncDir) {
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileDurable(tmp, JSON.stringify(obj, null, 2), 0o600);
  try { renameRetry(tmp, file); } catch (e) { try { unlinkSync(tmp); } catch { /* left for the operator */ } throw e; }
  try { syncDir(dirname(file)); } catch (e) { return { durable: false, warning: `directory fsync failed after the configuration was replaced (${e.code || e.message})` }; }
  return { durable: true };
}
// a2a-wake.json -> { cfg, raw } ({} and null when there is none; `raw` = the exact bytes, the file's revision) | { error }: an unreadable or malformed file is
// never read as "no configuration"
export function readWakeCfg(project) {
  let raw; try { raw = readFileSync(wakeFileOf(project), 'utf-8'); } catch (e) { return e.code === 'ENOENT' ? { cfg: {}, raw: null } : { error: `cannot read ${wakeFileOf(project)} (${e.code})` }; }
  try { const c = JSON.parse(raw); return c && typeof c === 'object' && !Array.isArray(c) ? { cfg: c, raw } : { error: `${wakeFileOf(project)} is not a JSON object` }; } catch { return { error: `${wakeFileOf(project)} is not valid JSON` }; }
}
// why the bridge registry cannot be trusted as read (present but unreadable / malformed) -> null | reason. BridgeStore.registry() reads such a file as empty:
// registering through it would treat an active registration as absent and rewrite the file without the other agents' entries.
export function registryProblem(store) {
  let raw; try { raw = readFileSync(store.regFile, 'utf-8'); } catch (e) { return e.code === 'ENOENT' ? null : `cannot read ${store.regFile} (${e.code})`; }
  try { const j = JSON.parse(raw); return j && typeof j === 'object' && j.sessions && typeof j.sessions === 'object' && !Array.isArray(j.sessions) ? null : `${store.regFile} is not a registry document`; } catch { return `${store.regFile} is not valid JSON`; }
}
// the project's own pin (codexSession.pinnedVersion / strictVersion), so register, status and unregister agree with the worker's gate
export const codexPin = (cfg) => { const c = (cfg && cfg.codexSession) || {}; return { pinned: typeof c.pinnedVersion === 'string' ? c.pinnedVersion : TESTED_VERSION, strict: c.strictVersion !== false }; };
// is a registered Codex thread reachable and loaded right now? -> { ok, name } | { ok: false, reason }
export async function codexLive(e) { const p = await probeThread({ socket: e.socket || defaultSocket(), threadId: e.threadId, ...codexPin(readWakeCfg(e.project).cfg) }); return p.ok ? { ok: true, name: `codex:${String(e.threadId).slice(0, 8)}` } : { ok: false, reason: p.reason }; }
// TOML basic strings accept JSON string escapes: a path with a quote or backslash cannot break (or inject into) the printed config
const tomlStr = (v) => JSON.stringify(String(v));

// Register a Codex thread for `project` -> { out } (the JSON to print) | { error, code }. `o`: parsed CLI options; deps: the bridge's waitWorkerGone,
// ensureBridgeRunning and lib directory (`syncDir`: the directory-fsync primitive, a test seam).
export async function registerCodex(o, project, store, { waitWorkerGone, ensureBridgeRunning, libDir, syncDir = fsyncDir }) {
  const no = (error, code = 2) => ({ error, code });
  const threadId = String(o['thread-id'] || process.env.CODEX_THREAD_ID || '');
  if (!/^[0-9A-Za-z-]{8,80}$/.test(threadId)) return no('cannot identify the Codex thread: run inside the Codex session (CODEX_THREAD_ID) or pass --thread-id');
  const socket = o.socket ? resolve(o.socket) : defaultSocket(); const pk = pubkeyOf(project);
  const pp = parsePeers(o.peers); if (!pp.ok) return no(`${pp.error} (the whole call is refused; nothing was changed)`);
  const rc = readWakeCfg(project); if (rc.error) return no(`${rc.error}; repair or remove it first (nothing was changed)`);
  const rp = registryProblem(store); if (rp) return no(`${rp}; repair it first (nothing was changed)`);
  const cfg = rc.cfg; const peersChange = pp.peers !== null && !samePeers(pp.peers, cfg.peers);
  const ACTIVE = 'refused: --peers would change the allowlist of an ACTIVE registration, and a running worker reads it only at start. Run `a2a-bridge.sh unregister` (it waits until the worker is gone), then register again with --peers (nothing was changed)';
  if (peersChange && (store.entryFor(pk) || !(await waitWorkerGone(store, project, pk, 0)).gone)) return no(ACTIVE);
  const OWNER = 'this identity profile is not active or is bound to another session: only its active owner session can register it (a2a-identity attach first; rebinding needs an operator)';
  if (!ownerGate(project, threadId).ok) return no(OWNER);
  if (cfg.harness && cfg.harness !== 'codex-session' && cfg.enabled === true && !o.replace) return no(`this agent already runs a ${cfg.harness} wake worker; re-run with --replace to switch it to this interactive Codex session (the old worker is not touched; stop it first: a2a-wake.sh disable)`);
  // the COMPLETE configuration this call would write is built and validated here, before the first write (the worker's own validator)
  const next = { ...cfg, version: 1, enabled: true, harness: 'codex-session', workspace: isAbsPath(cfg.workspace) ? cfg.workspace : project, session: cfg.session || 'a2a-main', codexSession: cfg.codexSession === undefined ? {} : cfg.codexSession, ...(pp.peers !== null ? { peers: pp.peers } : {}),
    rev: randomBytes(8).toString('hex') };   // PUBLICATION TOKEN: no two registrations ever publish the same bytes, so a rollback can tell its own publication from a successor's
  if (cfg.workspace !== undefined && next.workspace !== cfg.workspace) return no('the existing wake configuration has an unusable "workspace" (it must be an absolute path); repair or remove it first (nothing was changed)');
  if (!next.codexSession || typeof next.codexSession !== 'object' || Array.isArray(next.codexSession)) return no('the existing wake configuration has an unusable "codexSession" section (it must be an object); repair it first (nothing was changed)');
  if (next.peers !== undefined && !(Array.isArray(next.peers) && next.peers.every((k) => typeof k === 'string' && /^[0-9a-f]{64}$/.test(k)))) return no('the existing wake configuration has an unusable "peers" list (64-hex public keys); repair it first (nothing was changed)');
  const vc = checkWakeConfig(JSON.parse(JSON.stringify(next)), project); if (!vc.ok) return no(`the wake configuration this would write is not valid: ${vc.errors.join('; ')} (nothing was changed)`);
  const p = await probeThread({ socket, threadId, ...codexPin(cfg) });
  if (!p.ok) return no(`cannot register: ${p.reason}${p.reason === 'session_not_loaded' ? ' (the thread must be loaded on the shared Codex daemon: start the session with plain `codex`, or via `codex --remote unix://' + socket + '`)' : ''}`);
  const mine = { harness: CODEX, project, threadId, socket, codexVersion: p.version, registeredAt: iso() }; let result; let wrote = false; let warning = null; let published = null;
  const STALE = 'the wake configuration changed while this registration was probing the daemon (another registration or an operator edit): nothing was changed; run the command again';
  try {
    result = store.mutateRegistry((reg) => {
      const refuse = (m) => { throw Object.assign(new Error(m), { refused: true }); };
      // everything judged before the (blocking) probe and lock wait is judged AGAIN here: the registry file itself (BridgeStore.registry() reads a damaged one as
      // empty, and this write would then drop the other agents' entries), ownership, the allowlist rule
      const rp2 = registryProblem(store); if (rp2) refuse(`${rp2}; repair it first (nothing was changed)`);
      // COMMIT under the registry lock (every Codex registration publishes its configuration here, so two registrations are serialized): the configuration this
      // call validated must still be the one on disk - a concurrent registration's allowlist is never overwritten from a stale snapshot
      const now = readWakeCfg(project); if (now.error || now.raw !== rc.raw) refuse(STALE);
      const cur = reg.sessions[pk];
      if (!ownerGate(project, threadId).ok) refuse(OWNER);
      if (peersChange && cur) refuse(ACTIVE);
      if (cur && nativeOf(cur) !== threadId && !o.takeover) refuse(`pubkey already registered to another interactive session (${cur.harness || 'claude'}) - pass --takeover to move it here`);
      // one identity per Codex thread: two workers on one thread would each think they own its single outstanding A2A slot (and its MCP server)
      const other = Object.entries(reg.sessions).find(([k, v]) => k !== pk && v && v.harness === CODEX && v.threadId === threadId);
      if (other) refuse(`this Codex thread is already registered for another agent (${other[0].slice(0, 8)}..., ${other[1].project}); unregister that agent first`);
      const w = replaceJson(wakeFileOf(project), next, syncDir); wrote = true; published = readFileSync(wakeFileOf(project), 'utf-8'); warning = w.durable ? null : w.warning;   // a throw here is before its rename: nothing changed, the registry is not rewritten
      reg.sessions[pk] = mine; return { replaced: !!cur };
    });
  } catch (e) {
    if (e && e.refused) return no(e.message);
    if (!wrote) return no(`could not write ${wakeFileOf(project)} (${e.code || e.message}); nothing was changed`, 1);
    // The configuration was replaced but the registry write failed (the lock is released by now). ROLLBACK under the registry lock again, and only if the file on
    // disk is still the one THIS call published: a registration that committed meanwhile owns the configuration and is never overwritten or deleted.
    const cause = `could not write the bridge registry (${e.code || e.message})`; const file = wakeFileOf(project);
    try {
      return no(store.ib.withLock('registry', () => {
        let cur; try { cur = readFileSync(file, 'utf-8'); } catch (e2) { cur = e2.code === 'ENOENT' ? null : undefined; }
        if (cur !== published) return `${cause}; this registration did not happen. The wake configuration was changed by someone else meanwhile and was left as it is${store.entryFor(pk) ? ' (another registration of this identity is in place)' : ''}`;
        let durable = true;
        if (rc.raw === null) { unlinkSync(file); try { syncDir(dirname(file)); } catch { durable = false; } } else durable = replaceJson(file, rc.cfg, syncDir).durable;
        return `${cause}; the wake configuration was put back${durable ? '' : ' (not confirmed durable: its directory could not be fsynced)'}, this registration did not happen`;
      }), 1);
    } catch (e3) { return no(`${cause}; this registration did not happen and ${file} could NOT be put back (${e3.code || String(e3.message).slice(0, 60)}): restore it by hand`, 1); }
  }
  const br = o['no-start'] ? { started: false, skipped: true } : await ensureBridgeRunning(store);
  const mcp = `[mcp_servers.a2a]\ncommand = ${tomlStr(process.execPath)}\nargs = [${tomlStr(join(libDir, 'a2a-mcp.mjs'))}, "--project", ${tomlStr(project)}]\ndefault_tools_approval_mode = "approve"`
    + (process.env.A2A_BRIDGE_DIR ? `\nenv = { A2A_BRIDGE_DIR = ${tomlStr(store.root)} }` : '');   // the MCP server must read the SAME bridge registry
  return { out: { registered: true, harness: CODEX, pubkey: pk.slice(0, 16) + '…', thread: threadId.slice(0, 8) + '…', socket, codexVersion: p.version, replaced: result.replaced, peers: pp.peers === null ? 'unchanged' : pp.peers.length, bridge: br, ...(warning ? { warning } : {}),
    nextStep: 'add this MCP server to the Codex config of this session (this command does not edit the Codex config), then restart the session\'s MCP servers; until then a woken session cannot read or answer', mcpConfig: mcp } };
}

// unregister of a Codex thread (its worker is gone): take back OUR still-queued pointers through the adapter's own retraction procedure; a concurrent
// re-registration stops it. -> counts by outcome | { error }
export async function retractOnUnregister(store, project, pk, was) {
  const socket = was.socket || defaultSocket(); const pin = codexPin(readWakeCfg(project).cfg);
  try { return await retractAllQueued({ store, pubkey: pk, threadId: was.threadId, socket, connect: () => CodexRpc.connect(socket, { ...pin, timeoutMs: 3000 }), guard: () => !store.entryFor(pk) }); }
  catch (e) { return { error: String(e && e.message).slice(0, 100) }; }
}
