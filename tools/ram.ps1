# Sums the private memory of every process in the TikTok Native process tree.
$root = Get-Process -Name 'TikTok Native' -ErrorAction SilentlyContinue
if (-not $root) { Write-Output "app is not running"; exit 0 }

$all = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CommandLine
$ids = @($root.Id)
$changed = $true
while ($changed) {
    $changed = $false
    foreach ($p in $all) {
        if ($ids -contains $p.ParentProcessId -and $ids -notcontains $p.ProcessId) {
            $ids += $p.ProcessId
            $changed = $true
        }
    }
}

$sum = 0
foreach ($id in $ids) {
    $proc = Get-Process -Id $id -ErrorAction SilentlyContinue
    if (-not $proc) { continue }
    $sum += $proc.PrivateMemorySize64
    $kind = 'browser'
    $entry = $all | Where-Object { $_.ProcessId -eq $id }
    if ($entry.CommandLine -match '--type=([a-z-]+)') { $kind = $Matches[1] }
    Write-Output ("{0,-16} {1,5} MB" -f $kind, [math]::Round($proc.PrivateMemorySize64 / 1MB))
}
Write-Output ("TOTAL private: {0} MB in {1} processes" -f [math]::Round($sum / 1MB), $ids.Count)
