# Creates a desktop shortcut for TikTok Native (run from anywhere).
param(
    [string]$Target = (Join-Path (Split-Path -Parent $PSScriptRoot) 'TikTok Native.exe')
)

$desktop = [Environment]::GetFolderPath('Desktop')
$workdir = Split-Path -Parent $Target
$link = Join-Path $desktop 'TikTok Native.lnk'

if (-not (Test-Path -LiteralPath $Target)) { Write-Output "target missing: $Target"; exit 1 }

$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($link)
$shortcut.TargetPath = $Target
$shortcut.WorkingDirectory = $workdir
$shortcut.IconLocation = "$Target,0"
$shortcut.Description = 'TikTok Native - native TikTok client with DoomScroll'
$shortcut.WindowStyle = 1
$shortcut.Save()

$check = $shell.CreateShortcut($link)
Write-Output ("Desktop:      " + $desktop)
Write-Output ("Shortcut:     " + $link + "  (" + (Test-Path -LiteralPath $link) + ")")
Write-Output ("Target:       " + $check.TargetPath)
Write-Output ("Working dir:  " + $check.WorkingDirectory)
Write-Output ("Icon:         " + $check.IconLocation)
