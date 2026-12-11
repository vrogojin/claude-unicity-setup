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
//   processStateAsync / killVerifiedAsync / processCreationTicksAsync / findTaggedAsync / processIdentityAsync / defaultRunAsync
//                  the same operations for the DAEMON: asynchronous, each bounded by a timeout, any failure = unknown (never execFileSync; a blocked
//                  event loop would stall intake). They share the script builders and the output parsers with the sync versions above.
//   findRealJq / installJqReal
//                  win32: the absolute native jq.exe (first one on PATH that is not the shim), probed once (`-b` must print a literal CR escape and an
//                  LF) and exported as A2A_JQ_REAL + A2A_JQ_SHIM_MODE=binary; the hooks (jq-real.sh) then call it directly instead of through the shim.
import { renameSync, existsSync, statSync, accessSync, readFileSync, constants as FSC } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { execFileSync, execFile } from 'node:child_process';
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

// Asynchronous, bounded run: { status, stdout }; a timeout, a spawn failure or a non-zero exit is a non-zero status (callers read that as unknown).
export const defaultRunAsync = (cmd, args, env, { timeoutMs = 15000, signal } = {}) => new Promise((resolveP) => {
  try {
    const c = execFile(cmd, args, { encoding: 'utf-8', timeout: timeoutMs, windowsHide: true, signal, maxBuffer: 1 << 20, ...(env ? { env: { ...process.env, ...env } } : {}) },
      (e, stdout) => resolveP(e ? { status: typeof e.code === 'number' ? e.code : 1, stdout: '' } : { status: 0, stdout: String(stdout) }));
    c.stdin?.end();
  } catch { resolveP({ status: 1, stdout: '' }); }
});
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
const stateInvocation = (pid, startedAtMs, sessionId) => {
  const needle = typeof sessionId === 'string' && NEEDLE.test(sessionId) ? sessionId : '';
  return ['powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_STATE_SCRIPT(pid, startedAtMs)], { A2A_PS_NEEDLE: needle }];
};
const parseState = (r, startedAtMs) => {
  const m = r.status === 0 ? /^QUERYOK:TREE:([01]):(\d+):(\d+):(\d+)$/.exec(String(r.stdout || '').trim()) : null;
  if (!m) return 'unknown';
  const ownRoot = m[1] === '1' && (!Number.isFinite(startedAtMs) || Math.abs(Number(m[2]) - startedAtMs) <= START_TOLERANCE_MS);
  return ownRoot || Number(m[3]) > 0 || Number(m[4]) > 0 ? 'alive' : 'gone';
};
export function processState(pid, { run = defaultRun, startedAtMs, sessionId } = {}) {
  if (!safePid(pid)) return 'unknown';
  return parseState(run(...stateInvocation(pid, startedAtMs, sessionId)), startedAtMs);
}
export async function processStateAsync(pid, { run = defaultRunAsync, startedAtMs, sessionId, timeoutMs, signal } = {}) {
  if (!safePid(pid)) return 'unknown';
  const [cmd, args, env] = stateInvocation(pid, startedAtMs, sessionId);
  return parseState(await run(cmd, args, env, { timeoutMs, signal }), startedAtMs);
}
// The AUTHORITATIVE creation identity of a process: its Process.StartTime as UTC ticks (100 ns), read through a held handle (the same source win-stop-worker.ps1 compares against). The worker records its
// own at startup (proc.creation) and `a2a-wake.sh disable` demands EXACT equality with the live process's value: unlike a start time estimated from the clock, a
// reused pid cannot match it. null = could not be established (callers treat that as UNKNOWN, never as a match). Windows only.
// "No such process" is an explicit QUERYOK:NONE and ACCESS DENIED while opening an existing process (another user, SYSTEM, elevated: error 5) an explicit
// QUERYOK:DENIED (both exit 0): every other failure (the process exited meanwhile, WMI trouble ...) is unknown (exit 2).
export const PS_TICKS_SCRIPT = (pid) => `$ErrorActionPreference = 'Stop'; try { $p = $null; try { $p = Get-Process -Id ${pid} -ErrorAction Stop } catch { if ($_.FullyQualifiedErrorId -like 'NoProcessFoundForGivenId*') { 'QUERYOK:NONE'; exit 0 } else { throw } }; try { [void]$p.Handle; 'QUERYOK:TICKS:' + $p.StartTime.ToUniversalTime().Ticks } catch { if ($_.Exception -is [System.UnauthorizedAccessException] -or ($_.Exception -is [System.ComponentModel.Win32Exception] -and $_.Exception.NativeErrorCode -eq 5) -or ($_.Exception.InnerException -is [System.ComponentModel.Win32Exception] -and $_.Exception.InnerException.NativeErrorCode -eq 5)) { 'QUERYOK:DENIED'; exit 0 } else { throw } } } catch { exit 2 }`;
const parseTicksDetailed = (r) => { const t = r.status === 0 ? String(r.stdout || '').trim() : ''; const m = /^QUERYOK:TICKS:(\d{10,})$/.exec(t); return m ? m[1] : t === 'QUERYOK:NONE' ? false : t === 'QUERYOK:DENIED' ? 'denied' : null; };
const parseTicks = (r) => { const d = parseTicksDetailed(r); return typeof d === 'string' && /^\d+$/.test(d) ? d : null; };
export function processCreationTicks(pid, { run = defaultRun } = {}) {
  if (!safePid(pid)) return null;
  return parseTicks(run('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_TICKS_SCRIPT(pid)]));
}
// -> the ticks string, false (no such process: explicit), 'denied' (it exists but cannot be opened: not ours to prove) or null (could not be established: UNKNOWN)
export async function processCreationTicksAsync(pid, { run = defaultRunAsync, timeoutMs, signal } = {}) {
  if (!safePid(pid)) return null;
  return parseTicksDetailed(await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_TICKS_SCRIPT(pid)], undefined, { timeoutMs, signal }));
}
const killArgv = (pid) => ['taskkill', ['/PID', String(pid), '/T', '/F']];
export function killTree(pid, { run = defaultRun } = {}) { return safePid(pid) && run(...killArgv(pid)).status === 0; }
// VERIFY and TERMINATE in ONE script, holding the process handle from the first look to the kill (same design as hooks/win-stop-worker.ps1: a separate
// query followed by `taskkill /PID` has a check-to-kill race, the pid can be reused in between). The expected creation identity (Process.StartTime ticks)
// must be EXACTLY equal; descendants (each created after its parent, verified by pid + creation time) die through their own handles. Input only through
// the environment: A2A_KILL_PID, A2A_KILL_TICKS. Output: QUERYOK:GONE | QUERYOK:NOTOURS (nothing touched) | QUERYOK:KILLED:n; anything else = unknown.
export const PS_KILL_SCRIPT = "$ErrorActionPreference = 'Stop'; try { $id = [int]$env:A2A_KILL_PID; $want = [string]$env:A2A_KILL_TICKS; if ($id -le 1 -or $want -notmatch '^\\d{10,}$') { exit 2 }; $proc = $null; try { $proc = Get-Process -Id $id -ErrorAction Stop } catch { if ($_.FullyQualifiedErrorId -like 'NoProcessFoundForGivenId*') { 'QUERYOK:GONE'; exit 0 } else { throw } }; [void]$proc.Handle; $ticks = [string]$proc.StartTime.ToUniversalTime().Ticks; if ($ticks -ne $want) { 'QUERYOK:NOTOURS'; exit 0 }; $all = @(Get-CimInstance Win32_Process -ErrorAction Stop); $seen = @{}; $seen[$id] = [int64]$ticks; $kids = New-Object System.Collections.ArrayList; do { $n = 0; foreach ($p in $all) { $i = [int]$p.ProcessId; if ($seen.ContainsKey($i) -or -not $p.CreationDate) { continue }; $ct = $p.CreationDate.ToUniversalTime().Ticks; if ($seen.ContainsKey([int]$p.ParentProcessId) -and $ct -ge ([int64]$seen[[int]$p.ParentProcessId] - 10000)) { $seen[$i] = $ct; [void]$kids.Add($p); $n++ } } } while ($n -gt 0); $k = 0; foreach ($c in $kids) { try { $kp = Get-Process -Id ([int]$c.ProcessId) -ErrorAction Stop; [void]$kp.Handle; if ([math]::Abs($kp.StartTime.ToUniversalTime().Ticks - $c.CreationDate.ToUniversalTime().Ticks) -le 10000) { $kp.Kill(); $k++ } } catch { } }; $proc.Kill(); 'QUERYOK:KILLED:' + $k } catch { exit 2 }";
// -> 'killed' | 'gone' | 'notours' | 'unknown' (a failed script, odd output, an invalid pid or a malformed identity is unknown: nothing may be concluded)
export async function killVerifiedAsync(pid, ticks, { run = defaultRunAsync, timeoutMs, signal } = {}) {
  if (!safePid(pid) || typeof ticks !== 'string' || !/^\d{10,}$/.test(ticks)) return 'unknown';
  const r = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_KILL_SCRIPT], { A2A_KILL_PID: String(pid), A2A_KILL_TICKS: ticks }, { timeoutMs, signal });
  const t = r.status === 0 ? String(r.stdout || '').trim() : '';
  return /^QUERYOK:KILLED:\d+$/.test(t) ? 'killed' : t === 'QUERYOK:GONE' ? 'gone' : t === 'QUERYOK:NOTOURS' ? 'notours' : 'unknown';
}

// --- POSIX process identity (creation token + process group) ---
export const PS_ENV = { ...process.env, LC_ALL: 'C', LC_TIME: 'C', LANG: 'C', TZ: 'UTC' };   // lstart text depends on locale/timezone: pin them
const procStat = (st) => st.slice(st.lastIndexOf(')') + 2).split(' ');   // fields from `state` on: [state, ppid, pgrp, session, ...]; starttime is index 19
// /proc only (no process spawn, never blocks): `lx:<starttime>` or null
export function procStartToken(pid) {
  try { const f = procStat(readFileSync(`/proc/${pid}/stat`, 'utf-8')); if (f[19]) return `lx:${f[19]}`; } catch {}
  return null;
}
// SYNC, with a `ps` fallback (bounded 3 s): CLI and lock-owner checks only; the daemon's termination path uses processIdentityAsync.
export function processStartToken(pid) {
  const t = procStartToken(pid); if (t) return t;
  try {
    const o = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, env: PS_ENV }).trim();
    if (o) return `ps:${o.replace(/\s+/g, ' ')}`;
  } catch {}
  return null;
}
// ASYNC: { token, pgid } of a live process (token as processStartToken), or null (gone or unreadable). Never blocks the event loop.
export async function processIdentityAsync(pid, { run = defaultRunAsync, timeoutMs } = {}) {
  if (!safePid(pid)) return null;
  try { const f = procStat(await readFile(`/proc/${pid}/stat`, 'utf-8')); if (f[19]) return { token: `lx:${f[19]}`, pgid: Number(f[2]) }; } catch {}
  const r = await run('ps', ['-o', 'lstart=,pgid=', '-p', String(pid)], PS_ENV, { timeoutMs });
  const m = r.status === 0 ? /^(.*\S)\s+(\d+)\s*$/.exec(String(r.stdout).trim()) : null;
  return m ? { token: `ps:${m[1].replace(/\s+/g, ' ')}`, pgid: Number(m[2]) } : null;
}
// Processes whose command line carries the execution tag, each BOUND to what was observed:
//   win32 -> [{ pid, id: 'win:<ticks>' | null }]  ONE script per match: it opens the process handle FIRST and accepts the CIM row (command line) only when
//            the row's creation time equals the held process's start time, so the identity is the identity of the process that carried the tag
//   else  -> [{ pid, pgid, id: <start token> | null }]  `ps -A` lists candidates, then token, command line and token again are read and the match is kept
//            only when the token is unchanged and the command line still carries the tag
// id null = the process exists but its identity could not be read: it stays in the list (alive, UNKNOWN: it can be neither killed nor ignored). A process
// that is PROVEN gone (no such process, replaced by another one) is omitted. [] when none, null when the scan itself failed. Never matches the scanner.
export const PS_FIND_SCRIPT = "$ErrorActionPreference = 'Stop'; try { $nd = $env:A2A_PS_NEEDLE; $self = $PID; $out = @(); foreach ($p in @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.ProcessId -ne $self -and $nd -and $_.CommandLine -and $_.CommandLine.Contains($nd) })) { $id = [string]$p.ProcessId; try { $g = Get-Process -Id ([int]$p.ProcessId) -ErrorAction Stop; try { [void]$g.Handle; $t = $g.StartTime.ToUniversalTime().Ticks; if (-not $p.CreationDate) { $out += ($id + '@?') } elseif ([math]::Abs($p.CreationDate.ToUniversalTime().Ticks - $t) -le 10000) { $out += ($id + '@' + [string]$t) } } catch { $out += ($id + '@?') } } catch { if ($_.FullyQualifiedErrorId -notlike 'NoProcessFoundForGivenId*') { $out += ($id + '@?') } } }; 'QUERYOK:PIDS:' + ($out -join ',') } catch { exit 2 }";
const pidExists = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
// The command line of a live process (/proc, else `ps -o args=`), or null.
export async function processCmdlineAsync(pid, { run = defaultRunAsync, timeoutMs } = {}) {
  if (!safePid(pid)) return null;
  try { const c = (await readFile(`/proc/${pid}/cmdline`, 'utf-8')).replace(/\0/g, ' ').trim(); if (c) return c; } catch {}
  const r = await run('ps', ['-o', 'args=', '-p', String(pid)], PS_ENV, { timeoutMs });
  return r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
}
export async function findTaggedAsync(tag, { platform = process.platform, run = defaultRunAsync, timeoutMs, signal, identityOf = processIdentityAsync, cmdlineOf = processCmdlineAsync } = {}) {
  if (typeof tag !== 'string' || !NEEDLE.test(tag)) return null;
  if (platform === 'win32') {
    const r = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', PS_FIND_SCRIPT], { A2A_PS_NEEDLE: tag }, { timeoutMs, signal });
    const m = r.status === 0 ? /^QUERYOK:PIDS:((?:\d+@(?:\d+|\?))?(?:,\d+@(?:\d+|\?))*)$/.exec(String(r.stdout || '').trim()) : null;
    return m ? m[1].split(',').filter(Boolean).map((x) => { const [a, b] = x.split('@'); return { pid: Number(a), id: b === '?' ? null : `win:${b}` }; }).filter((x) => safePid(x.pid)) : null;
  }
  const r = await run('ps', ['-A', '-o', 'pid=,pgid=,args='], undefined, { timeoutMs, signal });
  if (r.status !== 0) return null;
  const out = []; const o = { run, timeoutMs };   // identityOf / cmdlineOf: injectable for tests
  for (const line of String(r.stdout).split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m || Number(m[1]) === process.pid || !m[3].includes(`--a2a-exec=${tag}`) || !safePid(Number(m[1]))) continue;
    const pid = Number(m[1]);
    const t1 = await identityOf(pid, o); const cmd = t1 ? await cmdlineOf(pid, o) : null; const t2 = t1 ? await identityOf(pid, o) : null;
    if (t1 && t2 && t1.token === t2.token && cmd) { if (cmd.includes(`--a2a-exec=${tag}`)) out.push({ pid, pgid: t2.pgid, id: t2.token }); continue; }   // bound: same process observed carrying the tag
    if (t1 && t2 && t1.token !== t2.token) continue;                    // replaced while we looked: the observed process is gone
    if (pidExists(pid)) out.push({ pid, pgid: Number(m[2]), id: null }); // alive but not readable: UNKNOWN, never silently absent
  }
  return out;
}

// --- the real jq (win32) ---
const isRegularExe = (p) => { try { if (!statSync(p).isFile()) return false; if (process.platform !== 'win32') accessSync(p, FSC.X_OK); return true; } catch { return false; } };
// -> the absolute path of the first jq / jq.exe on PATH that is not in `shimDir`, or null.
export function findRealJq(shimDir, { env = process.env, platform = process.platform, delimiter = PATH_DELIMITER, isExe = isRegularExe } = {}) {
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const names = platform === 'win32' ? ['jq.exe', 'jq'] : ['jq'];
  const norm = (p) => (platform === 'win32' ? p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase() : p);   // win32 paths: case-insensitive, either separator
  for (const d of String(env[key] || '').split(delimiter)) {
    if (!d || norm(d) === norm(shimDir) || !isAbsPath(d, platform)) continue;
    for (const n of names) { const c = `${d.replace(/[\\/]+$/, '')}${platform === 'win32' ? '\\' : '/'}${n}`; if (isExe(c)) return c; }
  }
  return null;
}
export const JQ_PROBE_PROGRAM = '"a\\rb"';
export const JQ_PROBE_EXPECT = '"a\\rb"\n';
// win32 only. Resolves the real jq once (bounded), probes `-b`, and exports A2A_JQ_REAL + A2A_JQ_SHIM_MODE=binary into `env`; on any failure exports
// NEITHER (the PATH shim stays in force exactly as before). -> the absolute path, or null.
export async function installJqReal(hooksDir, { env = process.env, platform = process.platform, run = defaultRunAsync, timeoutMs = 5000, ...opts } = {}) {
  if (platform !== 'win32') return null;
  // An inherited A2A_JQ_REAL (and the shim mode that goes with it) is only honoured after THIS probe passes.
  const clear = () => { delete env.A2A_JQ_REAL; delete env.A2A_JQ_SHIM_MODE; return null; };   // both: an inherited binary mode alone would make the fallback shim call a rejected -b
  const real = findRealJq(join(hooksDir, 'shim'), { env, platform, ...opts });
  if (!real) return clear();
  const r = await run(real, ['-b', '-n', JQ_PROBE_PROGRAM], undefined, { timeoutMs });
  if (r.status !== 0 || r.stdout !== JQ_PROBE_EXPECT) return clear();
  env.A2A_JQ_REAL = real; env.A2A_JQ_SHIM_MODE = 'binary';
  return real;
}
