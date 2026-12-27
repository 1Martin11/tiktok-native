# Builds the release exe and packs the portable ZIP into dist/.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$app = Join-Path $root 'app'
$version = (Get-Content (Join-Path $app 'tauri.conf.json') -Raw | ConvertFrom-Json).version

# Keep local source paths out of the published binary.
$env:RUSTFLAGS = "--remap-path-prefix=$env:USERPROFILE=~"
Push-Location $app
try {
    cargo build --release --locked
    if ($LASTEXITCODE -ne 0) { throw "cargo build failed ($LASTEXITCODE)" }
} finally { Pop-Location }

$name = "TikTok-Native-$version-windows-x64-portable"
$dist = Join-Path $root 'dist'
$stage = Join-Path $dist $name
if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse }
New-Item -ItemType Directory -Path $stage -Force | Out-Null
Copy-Item (Join-Path $app 'target/release/tiktok-native.exe') (Join-Path $stage 'TikTok Native.exe')
Copy-Item (Join-Path $root 'LICENSE') (Join-Path $stage 'LICENSE.txt')
Copy-Item (Join-Path $PSScriptRoot 'portable-readme.txt') (Join-Path $stage 'README.txt')

$zip = Join-Path $dist "$name.zip"
Compress-Archive -Path $stage -DestinationPath $zip -Force
$hash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
"$hash  $name.zip" | Set-Content (Join-Path $dist "$name.zip.sha256") -Encoding ascii
Write-Output "$zip"
Write-Output "SHA256 $hash"
