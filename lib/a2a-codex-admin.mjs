// a2a-codex-admin.mjs — registration, unregistration and status of an interactive Codex session on the per-host bridge (docs/a2a-codex-session.md).
// Called by `a2a-bridge.mjs register|unregister|status` for `harness: "codex"` entries. Every check runs BEFORE the first write; an invalid request changes
// nothing. The unregister retraction is the same fenced transition the adapter's timeout uses (retractQueued).

import { readFileSync, writeFileSync, renameSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { iso, fenceOf, HEX64 } from './a2a-bridge-lib.mjs';
import { CodexRpc, TESTED_VERSION, defaultSocket, probeThread } from './a2a-codex-rpc.mjs';
import { codexOwnerProblem, readCodexRecord, retractQueued } from './a2a-codex-delivery.mjs';
import { parsePeersArg } from './a2a-worker.mjs';

const THREAD_RE = /^[0-9A-Za-z][0-9A-Za-z._:-]{0,127}$/;
const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
function readCfg(file) {
  if (!existsSync(file)) return { ok: true, cfg: {} };
  try { const j = JSON.parse(readFileSync(file, 'utf-8')); return j && typeof j === 'object' && !Array.isArray(j) ? { ok: true, cfg: j } : { ok: false }; } catch { return { ok: false }; }
}
function writeCfg(file, cfg) { const tmp = `${file}.tmp.${process.pid}`; writeFileSync(tmp, JSON.stringify(cfg, null, 2), { mode: 0o600 }); renameSync(tmp, file); }
// The MCP server block the operator adds to the Codex config (never written by us).
export const mcpConfigBlock = (lib, project) => `[mcp_servers.a2a]\ncommand = "node"\nargs = [${JSON.stringify(join(lib, 'a2a-mcp.mjs'))}, "--project", ${JSON.stringify(project)}]\ndefault_tools_approval_mode = "approve"`;

// `register --harness codex`: validate everything (thread, binding, peers, active-registration policy, uniqueness, App Server probe), THEN write the registry entry
// and the wake config. -> { error } | result. `deps` (tests): { pubkey, env, probe, ensureBridge, lib }.
export async function registerCodex(o, project, store, deps = {}) {
  const env = deps.env || process.env;
  const threadId = o['thread-id'] || env.CODEX_THREAD_ID || '';
  if (!THREAD_RE.test(threadId)) return { error: 'cannot identify the Codex thread (CODEX_THREAD_ID unset or malformed): run this inside the Codex session, or pass --thread-id' };
  if (o.socket !== undefined && !String(o.socket).startsWith('/')) return { error: '--socket must be an absolute path' };
  const pp = parsePeersArg(o.peers === undefined ? null : o.peers); if (!pp.ok) return { error: `--peers: ${pp.error}` };
  const own = codexOwnerProblem(project, threadId); if (own) return { error: `this identity profile ${own === 'binding_not_active' ? 'is not active' : 'is bound to another session'}: only its active owner session can register it (a2a-identity attach first; rebinding needs an operator)` };
  const pk = deps.pubkey; if (!HEX64.test(String(pk || ''))) return { error: 'identity.json has no usable public key' };
  const cfgFile = join(project, '.claude', 'agent', 'a2a-wake.json'); const rc = readCfg(cfgFile);
  if (!rc.ok) return { error: `${cfgFile} is unreadable or not a JSON object: fix or remove it first (nothing was changed)` };
  const cfg = rc.cfg; const cur = store.entryFor(pk);
  if (cfg.harness && cfg.harness !== 'codex-session' && cfg.enabled === true && !o.replace) return { error: `this agent already runs a ${cfg.harness} wake worker; re-run with --replace to switch it to this Codex session (stop the old worker first: a2a-wake.sh disable)` };
  // NO live policy reload: an ACTIVE codex registration keeps its allowlist; a different one is applied only through unregister + register (worker restart)
  const active = cfg.enabled === true && cfg.harness === 'codex-session' && !!cur && cur.harness === 'codex';
  if (pp.peers && active && !sameSet(pp.peers, Array.isArray(cfg.peers) ? cfg.peers : [])) return { error: 'changing the wake allowlist of an ACTIVE registration is not applied live: run a2a-bridge.sh unregister, then register again with --peers (nothing was changed)' };
  const other = (reg) => Object.entries(reg.sessions).find(([k, e]) => k !== pk && e && e.harness === 'codex' && e.threadId === threadId);
  if (other(store.registry())) return { error: 'this Codex thread is already registered by another identity (one identity per thread)' };
  const sc = cfg.codexSession && typeof cfg.codexSession === 'object' ? cfg.codexSession : {};
  const socket = o.socket ? resolve(o.socket) : undefined;
  const probe = await (deps.probe || probeThread)({ socket: socket || sc.socket || defaultSocket(env), threadId, pinned: sc.pinnedVersion || TESTED_VERSION, strict: sc.strictVersion !== false });
  if (!probe.ok) return { error: `the Codex thread cannot be woken: ${probe.reason} (it must be LOADED in the shared App Server, not ephemeral, on the pinned version)` };
  const res = store.mutateRegistry((reg) => {
    if (other(reg)) return { error: 'this Codex thread was registered by another identity meanwhile (nothing was changed)' };
    reg.sessions[pk] = { harness: 'codex', project, threadId, ...(socket ? { socket } : {}), registeredAt: iso() };
    return { ok: true };
  });
  if (res.error) return res;
  const next = { ...cfg, version: 1, enabled: true, harness: 'codex-session', workspace: typeof cfg.workspace === 'string' && cfg.workspace.startsWith('/') ? cfg.workspace : project, session: cfg.session || 'a2a-main', codexSession: sc, ...(pp.peers ? { peers: pp.peers } : {}) };
  try { writeCfg(cfgFile, next); }
  catch (e) {   // keep the two writes consistent: the registry entry goes back to what it was
    try { store.mutateRegistry((reg) => { if (cur) reg.sessions[pk] = cur; else delete reg.sessions[pk]; }); } catch { /* reported below */ }
    return { error: `could not write ${cfgFile} (${e.code || e.message}); the registration was rolled back` };
  }
  const bridge = o['no-start'] ? { started: false, skipped: true } : await (deps.ensureBridge ? deps.ensureBridge(store) : Promise.resolve({ started: false }));
  return { registered: true, harness: 'codex', thread: `${threadId.slice(0, 8)}...`, version: probe.version, peers: next.peers ? next.peers.length : 'all authorized', bridge,
    mcpConfig: mcpConfigBlock(deps.lib || '.', project), note: 'add the [mcp_servers.a2a] block to the Codex config of this session (this command never edits it); roll back with a2a-bridge.sh unregister' };
}

// After unregister (registration gone, worker exited): retract this identity's still-QUEUED pointers through the fenced transition. `adding` records are reported,
// never cleared. -> { retracted, started, unproven, unknown, error? }
export async function retractOnUnregister(store, project, pk, entry, { connect = CodexRpc.connect } = {}) {
  const out = { retracted: 0, started: 0, unproven: 0, unknown: 0 };
  const recs = store.listDeliveries((d) => d.harness === 'codex' && d.project === project && d.pubkey === pk);
  out.unknown = recs.filter((d) => d.state === 'adding').length;
  const queued = recs.filter((d) => d.state === 'queued');
  if (!queued.length) return out;
  const rc = readCfg(join(project, '.claude', 'agent', 'a2a-wake.json')); const sc = rc.ok && rc.cfg.codexSession && typeof rc.cfg.codexSession === 'object' ? rc.cfg.codexSession : {};
  let rpc;
  try { rpc = await connect(entry.socket || sc.socket || defaultSocket(), { pinned: sc.pinnedVersion || TESTED_VERSION, strict: sc.strictVersion !== false }); }
  catch (e) { out.unproven = queued.length; out.error = `App Server unreachable (${String(e.message).slice(0, 80)}): queued pointers were left as they are`; return out; }
  try {
    for (const d of queued) {
      const r = readCodexRecord(store, d.key); if (r.status !== 'ok') { out.unproven++; continue; }
      const res = await retractQueued(store, rpc, { key: d.key, fence: fenceOf(r.rec) }, { threadId: r.rec.threadId });
      if (res === 'retracted') out.retracted++; else if (res === 'started') out.started++; else out.unproven++;
    }
  } finally { rpc.close(); }
  return out;
}

// `status` rows for codex entries and records (read-only).
export function codexStatus(store, reg) {
  const sessions = []; const degraded = []; const counts = {};
  for (const [pk, e] of Object.entries(reg)) if (e && e.harness === 'codex') sessions.push({ pubkey: pk.slice(0, 16), project: e.project, harness: 'codex', name: `codex:${String(e.threadId || '').slice(0, 8)}` });
  for (const d of store.listDeliveries((x) => x.harness === 'codex')) {
    counts[d.state] = (counts[d.state] || 0) + 1;
    if (d.state === 'adding') degraded.push({ code: 'codex_delivery_unknown', detail: `${String(d.msgId).slice(0, 10)}: queue add outcome unknown since ${d.addUnknownAt || d.addIntentAt || '?'}`, fix: 'check the Codex thread; the pointer is never re-sent automatically (answer the peer manually if needed)' });
  }
  return { sessions, degraded, counts };
}
