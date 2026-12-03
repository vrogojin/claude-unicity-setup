// proc.mjs — process helpers shared by the generic adapters (acp.mjs, command.mjs).
//
// Portable to bash 3.2 / macOS: no setsid/flock. A child is spawned `detached` (its own process group, pgid == pid) and stopped with
// `kill(-pgid)`, which works the same on Linux and BSD. Environments are ALLOWLISTED: a harness child never inherits the worker's
// whole environment (which may hold relay credentials), only what the operator names.

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// Always passed through (needed for a CLI to find its own config/cache). Nothing credential-like is on this list.
const BASE_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM', 'SHELL', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME'];

export function validateEnvConfig(cfg = {}, prefix = '') {
  const errs = [];
  if (cfg.env !== undefined) {
    if (!Array.isArray(cfg.env) || !cfg.env.every((n) => typeof n === 'string' && ENV_NAME.test(n))) errs.push(`${prefix}env must be an array of environment variable NAMES to pass through`);
  }
  if (cfg.envSet !== undefined) {
    const o = cfg.envSet;
    if (!o || typeof o !== 'object' || Array.isArray(o) || !Object.entries(o).every(([k, v]) => ENV_NAME.test(k) && typeof v === 'string' && !v.includes('\0'))) errs.push(`${prefix}envSet must be an object of NAME -> constant string`);
  }
  return errs;
}

// Strict allowlist: base + cfg.env (names) + cfg.envSet (constants). A2A_WORKER=1 marks the child as a worker-driven turn.
export function buildEnv(cfg = {}, source = process.env) {
  const out = {};
  for (const n of [...BASE_ENV, ...(Array.isArray(cfg.env) ? cfg.env : [])]) if (ENV_NAME.test(n) && source[n] !== undefined) out[n] = source[n];
  if (cfg.envSet && typeof cfg.envSet === 'object') for (const [k, v] of Object.entries(cfg.envSet)) if (ENV_NAME.test(k)) out[k] = String(v);
  out.A2A_WORKER = '1';
  return out;
}

// Flags that make a harness approve everything on its own. The worker never auto-approves, so these are refused wherever they appear.
const APPROVE_ALL = new Set(['--yes', '--yes-always', '-y', '--yolo', '--auto', '--always-approve', '--force', '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--dangerously-bypass-approvals-and-sandbox', '--trust-all-tools', '--allow-all-tools', '--allow-all']);
export function refusedArgs(args = [], extra = []) {
  const bad = []; const x = new Set(extra);
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]); const eq = a.indexOf('=');
    const flag = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a; const val = eq > 0 ? a.slice(eq + 1) : args[i + 1];
    if (APPROVE_ALL.has(flag) || x.has(flag)) bad.push(flag);
    else if (flag === '--approval-mode' && /^(yolo|auto|auto_edit)$/i.test(String(val))) bad.push(`${flag} ${val}`);
    else if (flag === '--auto-approve' && !/^(false|0|no)$/i.test(String(val))) bad.push(flag);
    else if (flag === '--mode' && /^(auto|yolo)$/i.test(String(val))) bad.push(`${flag} ${val}`);
  }
  return bad;
}

export function groupAlive(pid) { try { process.kill(-pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
export function killGroup(pid, sig) { try { process.kill(-pid, sig); return true; } catch { try { process.kill(pid, sig); return true; } catch { return false; } } }
export function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// Synchronous (the worker exits right after): SIGTERM the whole group, short grace, then SIGKILL.
export function closeGroups(pids, graceMs = 300) {
  pids = pids.filter(Boolean);
  for (const pid of pids) killGroup(pid, 'SIGTERM');
  const end = Date.now() + graceMs;
  while (pids.some(groupAlive) && Date.now() < end) sleepSync(40);
  for (const pid of pids) if (groupAlive(pid)) killGroup(pid, 'SIGKILL');
}
