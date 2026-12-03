# Heartforge: stop every process started from the installation directory, plus every process they
# started (the Harness host, terminals, a local llama-server), so install and uninstall can replace files.
# The installer or uninstaller that runs this script, and its own parents, are never stopped.
param([Parameter(Mandatory = $true)][string]$InstallDir)
$ErrorActionPreference = 'SilentlyContinue'
$root = [IO.Path]::GetFullPath($InstallDir).TrimEnd('\') + '\'
for ($round = 0; $round -lt 3; $round++) {
  $all = @(Get-CimInstance Win32_Process -OperationTimeoutSec 15)
  if ($all.Count -eq 0) { $all = @(Get-WmiObject Win32_Process) }
  $byId = @{}
  foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }
  $keep = @{}
  $id = [int]$PID
  while ($id -gt 0 -and -not $keep.ContainsKey($id)) {
    $keep[$id] = $true
    $p = $byId[$id]
    if ($null -eq $p) { break }
    $id = [int]$p.ParentProcessId
  }
  $stop = @{}
  foreach ($p in $all) {
    $path = [string]$p.ExecutablePath
    if ($path -and $path.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -and -not $keep.ContainsKey([int]$p.ProcessId)) {
      $stop[[int]$p.ProcessId] = $p
    }
  }
  do {
    $count = $stop.Count
    foreach ($p in $all) {
      $pid2 = [int]$p.ProcessId
      $parent = $stop[[int]$p.ParentProcessId]
      if ($null -ne $parent -and -not $stop.ContainsKey($pid2) -and -not $keep.ContainsKey($pid2) -and $p.CreationDate -ge $parent.CreationDate) {
        $stop[$pid2] = $p
      }
    }
  } while ($stop.Count -ne $count)
  if ($stop.Count -eq 0) { break }
  foreach ($key in @($stop.Keys)) { Stop-Process -Id $key -Force }
  Start-Sleep -Milliseconds 500
}
exit 0
