// proc.mjs — process helpers shared by the generic adapters (acp.mjs, command.mjs).
//
// Portable to bash 3.2 / macOS: no setsid/flock. A child is spawned `detached` (its own process group, pgid == pid) and stopped with
// `kill(-pgid)`, which works the same on Linux and BSD. Environments are ALLOWLISTED: a harness child never inherits the worker's
// whole environment (which may hold relay credentials), only what the operator names.
//
// The argv denylists below are a SAFETY NET over operator-owned local config (never peer input): they catch an approve-everything switch
// or a shell/launcher indirection that would hide one. They are best-effort by nature (a renamed copy of a shell cannot be recognised);
// the operator remains responsible for pointing argv[0] at the real program.

import { realpathSync, statSync } from 'node:fs';
import { join, isAbsolute, sep } from 'node:path';

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
// Always passed through (needed for a CLI to find its own config/cache). Nothing credential-like is on this list.
const BASE_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TMPDIR', 'TERM', 'SHELL', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME'];
// Environment settings that switch a harness into approve-everything mode (checked on envSet AND on the passed-through values).
const APPROVE_ALL_ENV = { GOOSE_MODE: /^(auto)$/i, CLINE_AUTO_APPROVE: /^(1|true|yes)$/i, GEMINI_APPROVAL_MODE: /^(yolo|auto_edit)$/i };

export function validateEnvConfig(cfg = {}, prefix = '') {
  const errs = [];
  if (cfg.env !== undefined) {
    if (!Array.isArray(cfg.env) || !cfg.env.every((n) => typeof n === 'string' && ENV_NAME.test(n))) errs.push(`${prefix}env must be an array of environment variable NAMES to pass through`);
  }
  if (cfg.envSet !== undefined) {
    const o = cfg.envSet;
    if (!o || typeof o !== 'object' || Array.isArray(o) || !Object.entries(o).every(([k, v]) => ENV_NAME.test(k) && typeof v === 'string' && !v.includes('\0'))) errs.push(`${prefix}envSet must be an object of NAME -> constant string`);
    else { const bad = envApproveAll(o); if (bad.length) errs.push(`${prefix}envSet ${bad.join(', ')} — refused: this worker never auto-approves`); }
  }
  return errs;
}

// Names in `env` whose value would make the harness approve everything.
export function envApproveAll(env = {}) {
  const bad = [];
  for (const [k, re] of Object.entries(APPROVE_ALL_ENV)) if (env[k] !== undefined && re.test(String(env[k]).trim())) bad.push(`${k}=${String(env[k]).slice(0, 20)}`);
  return bad;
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
const APPROVE_ALL = new Set(['--yes', '--yes-always', '-y', '--yolo', '--auto', '--always-approve', '--force', '--full-auto', '--dangerously-skip-permissions', '--allow-dangerously-skip-permissions', '--dangerously-bypass-approvals-and-sandbox', '--trust-all-tools', '--allow-all-tools', '--allow-all']);
// key=value config overrides (codex -c, generic --config/--set …) that disable approvals or the sandbox
const APPROVE_ALL_KV = /(approval[_-]?policy\s*=\s*["']?never|sandbox[_-]?mode\s*=\s*["']?danger-full-access|permission[_-]?mode\s*=\s*["']?(bypassPermissions|dontAsk)|approval[_-]?mode\s*=\s*["']?(yolo|auto_edit))/i;
export function refusedArgs(args = [], extra = []) {
  const bad = []; const x = new Set(extra);
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]); const eq = a.indexOf('=');
    const flag = a.startsWith('--') && eq > 0 ? a.slice(0, eq) : a; const val = a.startsWith('--') && eq > 0 ? a.slice(eq + 1) : args[i + 1];
    if (APPROVE_ALL.has(flag) || x.has(flag)) bad.push(flag);
    else if (flag === '--approval-mode' && /^(yolo|auto|auto_edit)$/i.test(String(val))) bad.push(`${flag} ${val}`);
    else if (flag === '--auto-approve' && !/^(false|0|no)$/i.test(String(val))) bad.push(flag);
    else if (flag === '--mode' && /^(auto|yolo)$/i.test(String(val))) bad.push(`${flag} ${val}`);
    else if (flag === '--permission-mode' && /^(bypassPermissions|dontAsk)$/i.test(String(val))) bad.push(`${flag} ${val}`);
    else if ((flag === '--ask-for-approval' || flag === '-a') && /^never$/i.test(String(val))) bad.push(`${flag} ${val}`);
    else if ((flag === '--sandbox' || flag === '-s') && /^danger-full-access$/i.test(String(val))) bad.push(`${flag} ${val}`);
    else if (APPROVE_ALL_KV.test(a)) bad.push(a.slice(0, 60));
  }
  return bad;
}

// argv[0] that is a shell or a launcher (it would run ANOTHER program whose flags this file cannot see), or an interpreter given inline code.
const LAUNCHERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'ash', 'fish', 'csh', 'tcsh', 'rc', 'busybox', 'toybox', 'cmd', 'powershell', 'pwsh',
  'env', 'sudo', 'doas', 'su', 'runuser', 'pkexec', 'nohup', 'nice', 'ionice', 'timeout', 'gtimeout', 'xargs', 'stdbuf', 'setsid', 'chroot', 'script',
  'exec', 'command', 'builtin', 'time', 'strace', 'ltrace', 'unbuffer', 'flock', 'caffeinate', 'arch', 'ssh', 'watch', 'parallel', 'nsenter', 'unshare',
  'awk', 'gawk', 'mawk', 'nawk', 'osascript', 'expect']);
// interpreter → the argv spellings that hand it inline code (a script FILE argument is fine)
const JS_INLINE = /^(-[A-Za-z]*[ep]|--eval|--print|eval)(=.*)?$/;
const PKG_INLINE = /^(-c|--call)(=.*)?$/;   // npx -c / npm exec -c run a SHELL command line
const INTERPRETERS = { python: /^-[A-Za-z]*c$/, pypy: /^-[A-Za-z]*c$/, node: JS_INLINE, nodejs: JS_INLINE, bun: JS_INLINE, deno: JS_INLINE, perl: /^-[A-Za-z]*[eE]$/,
  ruby: /^-[A-Za-z]*e$/, php: /^-[A-Za-z]*r$/, lua: /^-[A-Za-z]*e$/, luajit: /^-[A-Za-z]*e$/, rscript: /^-e$/, npx: PKG_INLINE, bunx: PKG_INLINE, pnpx: PKG_INLINE,
  npm: PKG_INLINE, pnpm: PKG_INLINE, yarn: PKG_INLINE };
export const progName = (p) => String(p).split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat|com)$/, '').replace(/[\d.\-_]+$/, '');
export function launcherViolation(argv, label = 'argv') {
  if (!Array.isArray(argv) || !argv.length) return null;
  const n = progName(argv[0]);
  if (LAUNCHERS.has(n)) return `${label}[0] "${String(argv[0]).slice(0, 80)}" is a shell/launcher — refused (point at the real program or a script; no shell-string or wrapper indirection)`;
  const re = Object.prototype.hasOwnProperty.call(INTERPRETERS, n) ? INTERPRETERS[n] : null;
  if (re) { const f = argv.slice(1).find((a) => re.test(String(a))); if (f) return `${label}: interpreter "${n}" with inline code (${String(f).slice(0, 20)}) — refused (put the code in a script file outside the workspace)`; }
  return null;
}

// Where the executable resolves to. Relative paths containing a slash are refused (they would resolve against the agent-writable
// workspace); bare names are looked up on PATH using ABSOLUTE entries only. Returns { path } or { error }.
export function resolveExe(exe, pathEnv = process.env.PATH || '') {
  exe = String(exe || '');
  if (!exe) return { error: 'empty executable' };
  if (exe.includes('/') || exe.includes('\\')) {
    if (!isAbsolute(exe)) return { error: `executable "${exe}" is a relative path — use an absolute path or a bare name on PATH` };
    try { if (!(statSync(exe).isFile() && statSync(exe).mode & 0o111)) return { error: `not an executable file: ${exe}` }; } catch { return { error: `not found: ${exe}` }; }
    return { path: exe };
  }
  for (const d of pathEnv.split(':')) {
    if (!d || !isAbsolute(d)) continue;   // '' / '.' / relative PATH entries would resolve inside the workspace (cwd)
    const p = join(d, exe);
    try { const st = statSync(p); if (st.isFile() && st.mode & 0o111) return { path: p }; } catch {}
  }
  return { error: `not found on PATH: ${exe}` };
}

// The executable as it will really run: resolved, symlinks followed, NOT inside the agent's workspace (the agent could rewrite it), and
// not a shell/launcher under a harmless-looking name (a symlink `my-agent -> /bin/sh`).
export function exeViolation(argv, workspace, pathEnv = process.env.PATH || '', label = 'argv') {
  const r = resolveExe(argv[0], pathEnv);
  if (r.error) return r.error;
  let real; try { real = realpathSync(r.path); } catch (e) { return `cannot resolve ${r.path}: ${e.code || e.message}`; }
  if (workspace) {
    let ws; try { ws = realpathSync(workspace); } catch { ws = workspace; }
    if (real === ws || real.startsWith(ws.endsWith(sep) ? ws : ws + sep)) return `${label}[0] resolves inside the workspace (${real}) — the agent could rewrite it; install it outside the workspace`;
  }
  return launcherViolation([real, ...argv.slice(1)], label);
}

export function groupAlive(pid) { if (!Number.isInteger(pid) || pid <= 1) return false; try { process.kill(-pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }
// Group only: never fall back to kill(pid) — once the group is gone the bare pid may already belong to an unrelated, recycled process.
export function killGroup(pid, sig) { if (!Number.isInteger(pid) || pid <= 1) return false; try { process.kill(-pid, sig); return true; } catch { return false; } }
export function sleepSync(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// Synchronous (the worker exits right after): SIGTERM the whole group, short grace, then SIGKILL.
export function closeGroups(pids, graceMs = 300) {
  pids = pids.filter(Boolean);
  for (const pid of pids) killGroup(pid, 'SIGTERM');
  const end = Date.now() + graceMs;
  while (pids.some(groupAlive) && Date.now() < end) sleepSync(40);
  for (const pid of pids) if (groupAlive(pid)) killGroup(pid, 'SIGKILL');
}
