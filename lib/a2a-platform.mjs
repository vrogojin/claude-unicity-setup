// a2a-platform.mjs - the few platform differences the durable layer must know about (native Windows: Node + Git Bash). Dependency-free.
//   nativePath / sphereHelperOf / helperPathProblem
//                  Git Bash hands native Node MSYS paths (/c/Users/...): converted (or reported) where a helper path is consumed.
//   isAbsPath      absolute-path test in the platform's own form (POSIX '/x'; win32 drive 'C:\x' / 'C:/x' or UNC '\\server\share'; never a '\\.\' device path).
//   renameRetry    THE rename for the tmp+rename publish step of a durable write: on win32 a rename over a file another process holds open
//                  (antivirus, indexer, a reader) fails transiently with EPERM/EBUSY/EACCES, so it is retried a bounded number of times (8 tries,
//                  ~1 s of waiting in all; the wait BLOCKS the caller's event loop, on a failing win32 rename only). Elsewhere (and for every other error code) it is exactly fs.renameSync: on POSIX those codes are real
//                  refusals, never transient. Decision-path renames (lock steal/grave, quarantine moves) do NOT use it.
//   withJqShim / installJqShim
//                  the jq shim directory in front of PATH on win32 (native jq.exe writes CRLF unless run with -b). installJqShim applies it ONCE to
//                  process.env at daemon and worker startup, so every hook child they (or the outbound guard / thread runtime) spawn inherits it.
//   processState / killTree
//                  win32 has no process groups: `kill(-pid, 0)` cannot say whether a detached child tree is alive. processState asks the OS by pid
//                  (PowerShell Win32_Process, locale independent, any query error = unknown) for the pid, its descendants and a session-id needle, and answers
//                  alive | gone | unknown; callers treat unknown as ALIVE (fail closed); with a recorded start time a reused root pid does not count.
//                  killTree is `taskkill /PID n /T /F`.
import { renameSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, delimiter as PATH_DELIMITER } from 'node:path';

export const isAbsPath = (p, platform = process.platform) => typeof p === 'string'
  && (platform === 'win32' ? /^[A-Za-z]:[\\/]/.test(p) || /^[\\/]{2}(?![.][\\/])[^\\/]+[\\/][^\\/]+/.test(p) : p.startsWith('/'));

// A path handed from Git Bash to native Windows Node: MSYS/Cygwin POSIX forms (/c/Users/x, /cygdrive/c/x) become C:\Users\x on win32; anything else is unchanged.
// POLICY: used ONLY for sphere-helper paths. '/c/...' could in principle be a current-drive-rooted folder named 'c' (\c\...); a helper exported from Git Bash
// is far more likely the MSYS drive form, so the MSYS reading wins here (backslash forms, UNC and multi-letter roots such as /tmp are never touched).
export function nativePath(p, platform = process.platform) {
  if (platform !== 'win32' || typeof p !== 'string') return p;
  const m = /^\/(?:cygdrive\/)?([A-Za-z])(?:\/(.*))?$/.exec(p); if (!m) return p;
  return `${m[1].toUpperCase()}:\\${(m[2] || '').replace(/\//g, '\\')}`;
}
// The sphere helper a native Node process runs: TEAM_SPHERE_HELPER (normalized by nativePath) or the clone's own helper.
export const sphereHelperOf = (fallback, env = process.env, platform = process.platform) => nativePath(env.TEAM_SPHERE_HELPER || fallback, platform);
// -> null, or {level, text}: 'info' for an MSYS form (nativePath converts it automatically; exporting the native form is still cleaner), 'fail' for another
// leading-slash or relative path that has no native form.
export function helperPathProblem(p, platform = process.platform) {
  if (platform !== 'win32' || typeof p !== 'string' || !p) return null;
  if (isAbsPath(p, 'win32')) return null;
  if (nativePath(p, platform) !== p) return { level: 'info', text: `MSYS-style POSIX path (${p}), converted to ${nativePath(p, platform)} automatically; cleaner: export it with cygpath -w` };
  return { level: 'fail', text: `not a native Windows absolute path (${p}): export it with cygpath -w` };
}

export const RENAME_RETRY_CODES = ['EPERM', 'EBUSY', 'EACCES'];
export const RENAME_BACKOFF_MS = [25, 50, 100, 150, 200, 250, 250];   // 8 tries, 1025 ms of waiting in all: bounded, never a hang
const blockingSleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);   // only after a failing win32 rename

// opts (tests): { platform, rename, sleep, backoffMs }
export function renameRetry(from, to, opts = {}) {
  const { platform = process.platform, rename = renameSync, sleep = blockingSleep, backoffMs = RENAME_BACKOFF_MS } = opts;
  for (let i = 0; ; i++) {
    try { return rename(from, to); } catch (e) {
      if (platform !== 'win32' || !RENAME_RETRY_CODES.includes(e?.code) || i >= backoffMs.length) throw e;
      sleep(backoffMs[i]);
    }
  }
}

// env for a hook child: win32 only, and only when the shim directory exists beside the hooks. Returns a new object; the caller's env is untouched.
export function withJqShim(env, shimDir, { platform = process.platform, exists = existsSync, delimiter = PATH_DELIMITER } = {}) {
  if (platform !== 'win32' || !exists(join(shimDir, 'jq'))) return env;
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  if (env[key] && env[key].split(delimiter)[0] === shimDir) return env;   // already first: idempotent
  return { ...env, [key]: env[key] ? `${shimDir}${delimiter}${env[key]}` : shimDir };
}
// Mutates `env` (default process.env) in place; returns whether PATH changed. Call once at startup, before any hook child is spawned.
export function installJqShim(hooksDir, { env = process.env, ...opts } = {}) {
  const next = withJqShim(env, join(hooksDir, 'shim'), opts);
  if (next === env) return false;
  for (const k of Object.keys(next)) if (next[k] !== env[k]) env[k] = next[k];
  return true;
}

const defaultRun = (cmd, args, env) => { try { return { status: 0, stdout: execFileSync(cmd, args, { encoding: 'utf-8', timeout: 15000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], ...(env ? { env: { ...process.env, ...env } } : {}) }) }; } catch (e) { return { status: e.status ?? 1, stdout: '' }; } };
const safePid = (pid) => Number.isInteger(pid) && pid > 1;
export const START_TOLERANCE_MS = 10000;
// The PowerShell text of the EXECUTION-TREE query. Get-CimInstance reports a WMI failure as a NON-terminating error and then returns nothing, which would read as
// "nothing is running": ErrorAction Stop + try/catch turn every failure into exit 2, and the only success output is the QUERYOK:TREE line.
// Tree = the recorded pid plus every process linked to it by ParentProcessId (transitively, created no earlier than the recorded start minus the tolerance; the
// recorded pid itself need not be alive: a launcher that exited leaves its children pointing at it), plus every process whose command line carries the needle
// (the execution's session id: it catches an orphan whose intermediate parent is gone). The needle travels in the environment, never in the text.
export const PS_STATE_SCRIPT = (pid, startedAtMs) => {
  const min = Number.isFinite(startedAtMs) ? Math.max(0, Math.trunc(startedAtMs) - START_TOLERANCE_MS) : 0;
  return `$ErrorActionPreference = 'Stop'; try { $all = @(Get-CimInstance Win32_Process -ErrorAction Stop); $self = $PID; $set = @{}; $set[${pid}] = [int64]${min}; do { $n = 0; foreach ($p in $all) { $i = [int]$p.ProcessId; if ($i -ne $self -and -not $set.ContainsKey($i) -and $set.ContainsKey([int]$p.ParentProcessId) -and $p.CreationDate) { $cm = [int64]([datetimeoffset]$p.CreationDate).ToUnixTimeMilliseconds(); if ($cm -ge [int64]$set[[int]$p.ParentProcessId]) { $set[$i] = $cm; $n++ } } } } while ($n -gt 0); $r = $all | Where-Object { $_.ProcessId -eq ${pid} } | Select-Object -First 1; $rs = 0; if ($r -and $r.CreationDate) { $rs = [int64]([datetimeoffset]$r.CreationDate).ToUnixTimeMilliseconds() }; $nd = $env:A2A_PS_NEEDLE; $s = 0; if ($nd) { $s = @($all | Where-Object { $_.ProcessId -ne $self -and $_.CommandLine -and $_.CommandLine.Contains($nd) }).Count }; $ra = 0; if ($r) { $ra = 1 }; 'QUERYOK:TREE:' + $ra + ':' + $rs + ':' + ($set.Count - 1) + ':' + $s } catch { exit 2 }`;
};
const NEEDLE = /^[A-Za-z0-9._-]{8,128}$/;
// Windows only (callers branch on platform): alive | gone | unknown for the recorded EXECUTION (its pid, its descendants, and, with opts.sessionId, any process
// carrying that session id). "gone" only on a successful query that found none of them; a failed query, odd output or an invalid pid is "unknown". With
// opts.startedAtMs (recorded at spawn) a live root whose creation time differs by more than the tolerance is a REUSED pid and does not count as the recorded process.
// Guarantee: nothing linked to the recorded pid by an unbroken ParentProcessId chain, and nothing carrying the session id, is alive. NOT guaranteed: an orphaned
// descendant whose intermediate parent already exited AND whose command line lacks the session id (Windows has no process groups; a Job Object would be needed).
export function processState(pid, { run = defaultRun, startedAtMs, sessionId } = {}) {
  if (!safePid(pid)) return 'unknown';
  const needle = typeof sessionId === 'string' && NEEDLE.test(sessionId) ? sessionId : '';
  const r = run('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_STATE_SCRIPT(pid, startedAtMs)], needle ? { A2A_PS_NEEDLE: needle } : { A2A_PS_NEEDLE: '' });
  const m = r.status === 0 ? /^QUERYOK:TREE:([01]):(\d+):(\d+):(\d+)$/.exec(String(r.stdout || '').trim()) : null;
  if (!m) return 'unknown';
  const ownRoot = m[1] === '1' && (!Number.isFinite(startedAtMs) || Math.abs(Number(m[2]) - startedAtMs) <= START_TOLERANCE_MS);
  return ownRoot || Number(m[3]) > 0 || Number(m[4]) > 0 ? 'alive' : 'gone';
}
// The AUTHORITATIVE creation identity of a process: its Process.StartTime as UTC ticks (100 ns), read through a held handle (the same source win-stop-worker.ps1 compares against). The worker records its
// own at startup (proc.creation) and `a2a-wake.sh disable` demands EXACT equality with the live process's value: unlike a start time estimated from the clock, a
// reused pid cannot match it. null = could not be established (callers treat that as UNKNOWN, never as a match). Windows only.
export const PS_TICKS_SCRIPT = (pid) => `$ErrorActionPreference = 'Stop'; try { $p = Get-Process -Id ${pid} -ErrorAction Stop; [void]$p.Handle; 'QUERYOK:TICKS:' + $p.StartTime.ToUniversalTime().Ticks } catch { exit 2 }`;
export function processCreationTicks(pid, { run = defaultRun } = {}) {
  if (!safePid(pid)) return null;
  const r = run('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_TICKS_SCRIPT(pid)]);
  const m = r.status === 0 ? /^QUERYOK:TICKS:(\d{10,})$/.exec(String(r.stdout || '').trim()) : null;
  return m ? m[1] : null;
}
export function killTree(pid, { run = defaultRun } = {}) { return safePid(pid) && run('taskkill', ['/PID', String(pid), '/T', '/F']).status === 0; }
