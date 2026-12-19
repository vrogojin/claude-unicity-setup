<#
probe-windows.ps1 - READ-ONLY discovery for the Codex Desktop wake experiment (Windows 10/11, Windows PowerShell 5.1 or PowerShell 7).
It never starts, stops or restarts anything, never connects to the Desktop's private IPC, never prints environment variables or auth files.
Writes only its report file (kit-desktop-probe-<timestamp>.txt) in the current directory.

  powershell -NoProfile -ExecutionPolicy Bypass -File .\probe-windows.ps1 [-Marker KIT-SCRATCH] [-NoNode] [-TryLoopbackWs]

-TryLoopbackWs : also try a read-only JSON-RPC 'list' against loopback TCP listeners owned by codex app-server processes.
#>
param([string]$Marker = 'KIT-SCRATCH', [switch]$NoNode, [switch]$TryLoopbackWs)
$ErrorActionPreference = 'Continue'
$Here = Split-Path -Parent $MyInvocation.MyCommand.Path
$Ts = Get-Date -Format 'yyyyMMdd-HHmmss'
$Out = Join-Path (Get-Location) "kit-desktop-probe-$Ts.txt"
$CH = if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }
$lines = New-Object System.Collections.Generic.List[string]
function Say([string]$s) { $lines.Add($s); Write-Host $s }
function Hdr([string]$s) { Say ''; Say "===== $s =====" }
function Redact([string]$s) {
  if ($null -eq $s) { return '' }
  $s = [regex]::Replace($s, '(?i)((token|secret|password|api[_-]?key|authorization|bearer|cookie)[A-Za-z_-]*["'']?\s*[=: ]\s*)\S+', '$1<redacted>')
  $s = [regex]::Replace($s, 'sk-[A-Za-z0-9_-]{8,}', 'sk-<redacted>')
  return $s.Replace($env:USERPROFILE, '%USERPROFILE%')
}
function RunT([string]$exe, [string[]]$argList, [int]$secs = 15) {
  # runs a short read-only command with a timeout; kills only its own process
  try {
    if ($exe -match '(?i)\.ps1$') { $cmdShim = [regex]::Replace($exe, '(?i)\.ps1$', '.cmd'); if (Test-Path -LiteralPath $cmdShim) { $exe = $cmdShim } }
    $psi = New-Object System.Diagnostics.ProcessStartInfo; $psi.FileName = $exe; $psi.Arguments = ($argList -join ' ')
    if ($exe -match '(?i)\.(cmd|bat)$') { $psi.FileName = $env:ComSpec; $psi.Arguments = "/d /c `"`"$exe`" " + ($argList -join ' ') + "`"" }
    $psi.RedirectStandardOutput = $true; $psi.RedirectStandardError = $true; $psi.UseShellExecute = $false; $psi.CreateNoWindow = $true
    $p = [System.Diagnostics.Process]::Start($psi)
    if (-not $p.WaitForExit($secs * 1000)) { try { $p.Kill() } catch {}; return "(timed out after ${secs}s)" }
    return ($p.StandardOutput.ReadToEnd() + $p.StandardError.ReadToEnd()).Trim()
  } catch { return "(could not run: $($_.Exception.Message))" }
}

Hdr 'kit'; Say ("codex-desktop probe v1  {0}  marker={1}" -f (Get-Date).ToUniversalTime().ToString('s'), $Marker)
Hdr 'os'
try { $os = Get-CimInstance Win32_OperatingSystem; Say ("{0} build {1} {2}" -f $os.Caption, $os.BuildNumber, $os.OSArchitecture) } catch { Say ([Environment]::OSVersion.VersionString) }
Say ("PowerShell {0}" -f $PSVersionTable.PSVersion)

Hdr 'desktop app packages (MSIX)'
$bundled = @()
$pkgs = @(Get-AppxPackage -Name 'OpenAI.Codex*' -ErrorAction SilentlyContinue) + @(Get-AppxPackage -Name 'OpenAI.ChatGPT*' -ErrorAction SilentlyContinue)
if (-not $pkgs -or $pkgs.Count -eq 0) { Say 'no OpenAI.Codex* / OpenAI.ChatGPT* package found' }
foreach ($p in $pkgs) {
  if (-not $p) { continue }
  Say ("package: {0}  version {1}  family {2}" -f $p.Name, $p.Version, $p.PackageFamilyName)
  try {
    $exes = Get-ChildItem -Path $p.InstallLocation -Recurse -Filter 'codex*.exe' -ErrorAction SilentlyContinue | Select-Object -First 5
    foreach ($e in $exes) { $bundled += $e.FullName; Say ("  bundled: {0}" -f (Redact $e.FullName)) }
  } catch { Say '  (install folder not listable: normal for WindowsApps; the process list below shows the running binary)' }
}

Hdr 'codex cli'
$cli = Get-Command codex -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
if (-not $cli) { $cli = Get-Command codex -ErrorAction SilentlyContinue | Select-Object -First 1 }
if ($cli) {
  Say ("codex on PATH: {0}" -f (Redact $cli.Source)); Say ("version: {0}" -f (RunT $cli.Source @('--version') 10))
  Say '-- codex app-server daemon version (JSON status query; read-only) --'; Say (Redact (RunT $cli.Source @('app-server', 'daemon', 'version') 15))
} else { Say 'codex CLI not on PATH (fine: Desktop bundles its own)' }

Hdr ("CODEX_HOME layout ({0})" -f (Redact $CH))
foreach ($sub in 'app-server-control', 'app-server-daemon', 'ipc') {
  $d = Join-Path $CH $sub
  if (Test-Path -LiteralPath $d) { Say "-- $sub\"; Get-ChildItem -LiteralPath $d -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -notmatch 'auth|token' } | ForEach-Object { Say ("   {0,-40} {1,10}  {2}  {3}" -f $_.Name, $_.Length, $_.Attributes, $_.LastWriteTime) } }
  else { Say "-- $sub\ absent" }
}
$Sock = Join-Path $CH 'app-server-control\app-server-control.sock'
$sockPresent = Test-Path -LiteralPath $Sock
Say ("CONTROL_SOCKET={0}  (AF_UNIX socket files show as ReparsePoint; path length {1}, daemon needs <=108 bytes)" -f ($(if ($sockPresent) { 'present' } else { 'absent' })), $Sock.Length)
$pidFile = Join-Path $CH 'app-server-daemon\app-server.pid'
if (Test-Path -LiteralPath $pidFile) { Say '-- app-server.pid content:'; Say (Redact ((Get-Content -LiteralPath $pidFile -Raw -ErrorAction SilentlyContinue) -replace '\s+', ' ')) }
if (Test-Path -LiteralPath (Join-Path $CH 'ipc')) { Say 'NOTE: a Desktop private ipc folder exists. The kit never connects to it.' }

Hdr 'named pipes mentioning codex/openai/chatgpt'
try { $pipes = [System.IO.Directory]::GetFiles('\\.\pipe\') | Where-Object { $_ -match '(?i)codex|openai|chatgpt' }; if ($pipes) { $pipes | ForEach-Object { Say "  $_" } } else { Say '  (none)' } } catch { Say "  (could not enumerate: $($_.Exception.Message))" }

Hdr 'processes (codex / ChatGPT / Codex)'
$procs = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -match '(?i)codex|chatgpt' })
$byId = @{}; Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | ForEach-Object { $byId[[int]$_.ProcessId] = $_ }
foreach ($p in $procs) {
  $par = $byId[[int]$p.ParentProcessId]; $parName = if ($par) { $par.Name } else { '?' }
  $cl = Redact ([string]$p.CommandLine); if ($cl.Length -gt 300) { $cl = $cl.Substring(0, 300) + '...' }
  Say ("pid {0,-7} ppid {1,-7} ({2})  {3}  {4}" -f $p.ProcessId, $p.ParentProcessId, $parName, $p.Name, $cl)
}
$aps = @($procs | Where-Object { [string]$_.CommandLine -match 'app-server' })
$wsTargets = @()
foreach ($p in $aps) {
  Hdr ("app-server pid {0}" -f $p.ProcessId)
  $par = $byId[[int]$p.ParentProcessId]; Say ("parent: {0} {1}" -f $p.ParentProcessId, $(if ($par) { $par.Name } else { '?' }))
  Say ("has --listen: {0}" -f ([string]$p.CommandLine -match '--listen'))
  try { $l = Get-NetTCPConnection -State Listen -OwningProcess $p.ProcessId -ErrorAction SilentlyContinue; if ($l) { foreach ($x in $l) { Say ("  TCP listen {0}:{1}" -f $x.LocalAddress, $x.LocalPort); if ($x.LocalAddress -in '127.0.0.1', '::1') { $wsTargets += $x.LocalPort } } } else { Say '  no TCP listeners' } } catch { Say '  (Get-NetTCPConnection unavailable)' }
}
if ($aps.Count -eq 0) { Say "no 'codex ... app-server' process running" }

if (-not $NoNode) {
  Hdr 'JSON-RPC probe (read-only: initialize, thread/loaded/list, thread/read)'
  $node = Get-Command node -ErrorAction SilentlyContinue
  if (-not $node) { Say 'node not found: install Node >= 18 (no packages needed) and re-run' }
  else {
    $probe = Join-Path $Here 'codex-appserver-probe.mjs'
    $codexBin = $null; if ($cli) { $codexBin = $cli.Source } elseif ($bundled.Count -gt 0) { $codexBin = $bundled[0] } elseif ($aps.Count -gt 0) { $codexBin = $aps[0].ExecutablePath }
    if ($sockPresent -and $codexBin) {
      Say "-- via 'codex app-server proxy' (Node cannot dial AF_UNIX on Windows) --"
      Say (Redact (RunT $node.Source @("`"$probe`"", 'list', '--proxy', '--sock', "`"$Sock`"", '--codex-bin', "`"$codexBin`"", '--find', $Marker, '--out', "`"kit-list-$Ts.json`"") 40))
      Say '-- same, jsonl framing (in case the proxy is not WebSocket) --'
      Say (Redact (RunT $node.Source @("`"$probe`"", 'list', '--proxy', '--proxy-mode', 'jsonl', '--sock', "`"$Sock`"", '--codex-bin', "`"$codexBin`"", '--find', $Marker, '--out', "`"kit-list-jsonl-$Ts.json`"") 40))
    } else { Say 'no control socket (or no codex binary to proxy through): Desktop is not on a shared daemon right now.' }
    if ($TryLoopbackWs) { foreach ($port in ($wsTargets | Select-Object -Unique)) { Say "-- loopback ws://127.0.0.1:$port --"; Say (Redact (RunT $node.Source @("`"$probe`"", 'list', '--ws', "ws://127.0.0.1:$port", '--find', $Marker, '--out', "`"kit-list-ws$port-$Ts.json`"") 30)) } }
  }
}

Hdr 'summary'
Say ("DESKTOP_PACKAGES={0}" -f (($pkgs | Where-Object { $_ } | ForEach-Object { "$($_.Name)@$($_.Version)" }) -join ','))
Say ("APP_SERVER_PIDS={0}" -f (($aps | ForEach-Object { $_.ProcessId }) -join ','))
Say "See README section 'Reading the result' to interpret."
$lines | ForEach-Object { Redact $_ } | Set-Content -LiteralPath $Out -Encoding UTF8
Write-Host ''; Write-Host "report: $Out"
