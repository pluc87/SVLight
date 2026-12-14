#requires -Version 7
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$workspace = Join-Path (Join-Path $env:LOCALAPPDATA 'Temp') ("svlight-update-validation-" + [guid]::NewGuid())
$null = New-Item -ItemType Directory -Path $workspace
$lockPath = Join-Path $root 'src-tauri/Cargo.lock'
$lock = Get-Content -LiteralPath $lockPath -Raw
function LockedVersion([string] $Name, [string] $VersionPrefix = '') {
    $namePattern = [regex]::Escape($Name)
    $prefixPattern = [regex]::Escape($VersionPrefix)
    $match = [regex]::Match($lock, "(?m)^name = `"$namePattern`"\r?\nversion = `"($prefixPattern[\d.]+)`"")
    if (!$match.Success) { throw "Version verrouillée introuvable pour $Name." }
    return $match.Groups[1].Value
}

$source = (Join-Path $root 'src-tauri/src/update_coordinator.rs').Replace('\', '/')
$manifest = Join-Path $workspace 'Cargo.toml'
@"
#[path = "$source"]
pub mod update_coordinator;
"@ | Set-Content -LiteralPath (Join-Path $workspace 'lib.rs') -Encoding utf8
@"
[package]
name = "svlight-update-validation"
version = "0.0.0"
edition = "2024"

[lib]
path = "lib.rs"

[dependencies]
serde = { version = "=$(LockedVersion 'serde')", features = ["derive"] }
serde_json = "=$(LockedVersion 'serde_json')"
tempfile = "=$(LockedVersion 'tempfile')"

[target.'cfg(windows)'.dependencies]
windows-sys = { version = "=$(LockedVersion 'windows-sys' '0.61.')", features = ["Win32_Storage_FileSystem"] }
"@ | Set-Content -LiteralPath $manifest -Encoding utf8
Copy-Item -LiteralPath $lockPath -Destination (Join-Path $workspace 'Cargo.lock')
Write-Output "Validation isolée dans $workspace"
& cargo test --offline --manifest-path $manifest --target-dir (Join-Path $workspace 'target')
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
& cargo clippy --locked --offline --all-targets --manifest-path $manifest --target-dir (Join-Path $workspace 'target') -- -D warnings
exit $LASTEXITCODE
