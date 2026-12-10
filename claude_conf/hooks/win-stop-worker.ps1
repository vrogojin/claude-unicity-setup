# win-stop-worker.ps1 - run by a2a-wake-win.sh (`powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ...`): VERIFY and TERMINATE the A2A worker in ONE
# script, holding an OS handle to the process from the first look until the kill. A bare `taskkill /PID n` after a separate query has a check/use race (the worker can
# exit and its pid be reused in between); here the Process object is obtained FIRST and its handle opened, so the pid cannot be reused while it is held.
#
# Input (environment; nothing is interpolated into script text):
#   A2A_STOP_PID       numeric pid from worker-status.json
#   A2A_STOP_CREATION  recorded creation identity: Process.StartTime in UTC ticks, as the worker recorded it for itself
#   A2A_STOP_IMAGE     recorded executable's file name (e.g. node.exe)
#   A2A_STOP_ARGS      JSON array: the arguments the worker recorded for itself (process.argv.slice(2))
# Mode (A2A_STOP_MODE=list): print QUERYOK:LIST and one `pid<TAB>project` line per process that could be a worker (command line names a2a-worker, any case, any image;
# or a node* process whose command line cannot be read: project empty). The project is read like the worker's own argv parser: `--project` followed by a SEPARATE
# argument, last one wins; `--project=X` is NOT a project. Used for the no-status-file proof.
# Stop-mode output, exactly one line on success (anything else, or a non-zero exit, is UNKNOWN for the caller: fail closed):
#   QUERYOK:GONE       no such process
#   QUERYOK:NOTOURS    image differs, or neither the creation identity nor the arguments match (the pid merely reuses the number): NOTHING was touched
#   QUERYOK:CREATION   the arguments match but the creation identity does not (reused pid, clock artefact, none recorded): nothing touched
#   QUERYOK:ARGS       the creation identity matches but the arguments differ (a contradiction): nothing touched
#   QUERYOK:KILLED:n   both proofs hold: the worker and n verified descendants were terminated through their held handles
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8   # non-ASCII project paths survive the pipe
$ErrorActionPreference = 'Stop'
try {
  $q = [char]34; $bs = [char]92
  # the last path component, lower-cased, WITHOUT [IO.Path]: .NET Framework throws on '<', '>', '|', quotes ... which an arbitrary argument may contain
  function Leaf([string]$t) { $u = $t.Replace('/', '\'); return $u.Substring($u.LastIndexOf('\') + 1).ToLowerInvariant() }
  function ParseWinArgs([string]$s) {   # Windows command-line splitting (CommandLineToArgvW rules): backslashes double only before a quote
    $out = New-Object System.Collections.ArrayList; $i = 0; $n = $s.Length
    while ($i -lt $n) {
      while ($i -lt $n -and ($s[$i] -eq ' ' -or $s[$i] -eq "`t")) { $i++ }
      if ($i -ge $n) { break }
      $sb = New-Object System.Text.StringBuilder; $inq = $false
      while ($i -lt $n) {
        $c = $s[$i]
        if ($c -eq $bs) {
          $k = 0; while ($i -lt $n -and $s[$i] -eq $bs) { $k++; $i++ }
          if ($i -lt $n -and $s[$i] -eq $q) { [void]$sb.Append($bs, [int][math]::Floor($k / 2)); if ($k % 2 -eq 1) { [void]$sb.Append($q); $i++ } }
          else { [void]$sb.Append($bs, $k) }
          continue
        }
        if ($c -eq $q) { $inq = -not $inq; $i++; continue }
        if (-not $inq -and ($c -eq ' ' -or $c -eq "`t")) { break }
        [void]$sb.Append($c); $i++
      }
      [void]$out.Add($sb.ToString())
    }
    return , @($out.ToArray())
  }
  if ($env:A2A_STOP_MODE -eq 'list') {
    $everything = @(Get-CimInstance Win32_Process -ErrorAction Stop)
    'QUERYOK:LIST'
    foreach ($p in $everything) {
      if ($p.ProcessId -eq $PID) { continue }
      $c = [string]$p.CommandLine
      $isWorker = $c -and ($c.IndexOf('a2a-worker', [StringComparison]::OrdinalIgnoreCase) -ge 0)
      if (-not ($isWorker -or ((-not $c) -and ($p.Name -like 'node*')))) { continue }
      $proj = ''
      if ($isWorker) {
        $a = ParseWinArgs $c; $start = 0
        for ($i = 0; $i -lt $a.Count; $i++) { if ((Leaf ([string]$a[$i])) -eq 'a2a-worker.mjs') { $start = $i + 1; break } }
        $opt = @{}; $i = $start
        while ($i -lt $a.Count) { $t = [string]$a[$i]; if ($t.StartsWith('--')) { $v = ''; if ($i + 1 -lt $a.Count) { $v = [string]$a[$i + 1] }; $opt[$t.Substring(2)] = $v; $i += 2 } else { $i++ } }
        if ($opt.ContainsKey('project')) { $proj = [string]$opt['project'] }
      }
      [string]$p.ProcessId + "`t" + $proj
    }
    exit 0
  }
  $id = [int]$env:A2A_STOP_PID
  if ($id -le 1) { exit 2 }
  # 1. the handle FIRST
  $proc = $null
  try { $proc = Get-Process -Id $id -ErrorAction Stop } catch { if ($_.FullyQualifiedErrorId -like 'NoProcessFoundForGivenId*') { 'QUERYOK:GONE'; exit 0 } else { throw } }
  [void]$proc.Handle                                    # opens the handle: from here the pid cannot be recycled while $proc is alive
  $ticks = [string]$proc.StartTime.ToUniversalTime().Ticks
  # 2. everything else is read about THIS process
  $all = @(Get-CimInstance Win32_Process -ErrorAction Stop)
  $row = $all | Where-Object { $_.ProcessId -eq $id } | Select-Object -First 1
  if (-not $row -or -not $row.CreationDate) { exit 2 }
  if ([math]::Abs($row.CreationDate.ToUniversalTime().Ticks - [int64]$ticks) -gt 10000) { exit 2 }   # the row must describe the process we hold (CIM keeps microseconds)
  $imageOk = (($proc.ProcessName + '.exe').ToLowerInvariant() -eq $env:A2A_STOP_IMAGE.ToLowerInvariant()) -or ($proc.ProcessName.ToLowerInvariant() -eq $env:A2A_STOP_IMAGE.ToLowerInvariant())
  if (-not $imageOk) { 'QUERYOK:NOTOURS'; exit 0 }
  $cmd = [string]$row.CommandLine
  if (-not $cmd) { exit 2 }
  $live = ParseWinArgs $cmd
  $js = [string]$env:A2A_STOP_ARGS
  # Windows PowerShell 5.1 emits a top-level JSON array as ONE pipeline object: capture it unenumerated, then wrap
  $rec = @(); if ($js -and $js.Trim() -ne '[]') { $parsed = ConvertFrom-Json $js; $rec = @($parsed) }
  $idx = -1
  for ($i = 1; $i -lt $live.Count; $i++) { if ((Leaf ([string]$live[$i])) -eq 'a2a-worker.mjs') { $idx = $i; break } }
  $argsOk = $false
  if ($idx -ge 0) {
    $tail = @(); if ($idx + 1 -lt $live.Count) { $tail = @($live[($idx + 1)..($live.Count - 1)]) }
    if ($tail.Count -eq $rec.Count) {
      $argsOk = $true
      for ($i = 0; $i -lt $tail.Count; $i++) { if (-not ([string]$tail[$i]).Equals([string]$rec[$i], [StringComparison]::OrdinalIgnoreCase)) { $argsOk = $false; break } }
    }
  }
  $cOk = ($env:A2A_STOP_CREATION -and $env:A2A_STOP_CREATION -eq $ticks)
  if ($argsOk -and -not $cOk) { 'QUERYOK:CREATION'; exit 0 }
  if ($cOk -and -not $argsOk) { 'QUERYOK:ARGS'; exit 0 }
  # no creation identity was recorded and the arguments do not normalize, yet this is a node running a2a-worker: not provably another process -> unknown
  if (-not $argsOk -and -not $cOk -and -not $env:A2A_STOP_CREATION -and $cmd.IndexOf('a2a-worker', [StringComparison]::OrdinalIgnoreCase) -ge 0) { 'QUERYOK:CREATION'; exit 0 }
  if (-not $argsOk -and -not $cOk) { 'QUERYOK:NOTOURS'; exit 0 }
  # 3. both proofs hold: descendants (each verified by pid + creation time, handle held) and then the worker, all through their handles
  $kids = New-Object System.Collections.ArrayList; $seen = @{}; $seen[$id] = [int64]$ticks
  do {
    $added = 0
    foreach ($p in $all) {
      $pid2 = [int]$p.ProcessId
      if ($seen.ContainsKey($pid2) -or -not $p.CreationDate) { continue }
      # a child must have been created AFTER ITS PARENT: a dead launcher's orphan keeps its dead parent's pid, which Windows may later hand to an unrelated process
      if ($seen.ContainsKey([int]$p.ParentProcessId) -and $p.CreationDate.ToUniversalTime().Ticks -ge ([int64]$seen[[int]$p.ParentProcessId] - 10000)) { $seen[$pid2] = $p.CreationDate.ToUniversalTime().Ticks; [void]$kids.Add($p); $added++ }
    }
  } while ($added -gt 0)
  $killed = 0
  foreach ($k in $kids) {
    try {
      $kp = Get-Process -Id ([int]$k.ProcessId) -ErrorAction Stop; [void]$kp.Handle
      if ([math]::Abs($kp.StartTime.ToUniversalTime().Ticks - $k.CreationDate.ToUniversalTime().Ticks) -le 10000) { $kp.Kill(); $killed++ }   # a pid reused since the snapshot has another start time: not killed
    } catch { }                                          # already gone
  }
  $proc.Kill()
  'QUERYOK:KILLED:' + $killed
} catch { exit 2 }
