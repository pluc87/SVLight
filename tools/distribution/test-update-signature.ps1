#requires -Version 7
param([Parameter(Mandatory)] [string] $SignedBinary)
$ErrorActionPreference = 'Stop'
$src = Join-Path $PSScriptRoot '../../src-tauri/src'
$script = Get-Content -Raw -LiteralPath (Join-Path $src 'update-package.ps1')
$public = (Get-Content -Raw -LiteralPath (Join-Path $src 'update-public-key.txt')).Trim()
$temp = Join-Path ([IO.Path]::GetTempPath()) ("svlight-test-" + [guid]::NewGuid() + ".exe")
function Test-Verification([string] $Key,[bool] $Expected) {
    $env:SVU_KEY = $Key
    $env:SVU_FILE = $temp
    $env:SVU_MODE = 'verify'
    $result = & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command $script 2>&1
    if ($Expected) {
        if ($LASTEXITCODE -ne 0 -or ($result -split ' ')[1] -cne (Get-FileHash -LiteralPath $temp).Hash) { throw "Échec de validation $result" }
    } elseif ($LASTEXITCODE -eq 0 -or "$result" -notmatch 'signature') { throw "Refus incorrect $result" }
}
$previous = @($env:SVU_MODE,$env:SVU_FILE,$env:SVU_KEY)
[IO.File]::Copy((Resolve-Path -LiteralPath $SignedBinary).Path,$temp)
try {
    Test-Verification $public $true
    $other = [Security.Cryptography.RSA]::Create(3072)
    try { Test-Verification ([Convert]::ToBase64String($other.ExportParameters($false).Modulus)) $false }
    finally { $other.Dispose() }
    $stream = [IO.File]::Open($temp,'Open','ReadWrite','None')
    try {
        $byte = $stream.ReadByte()
        $stream.Position = 0
        $stream.WriteByte($byte -bxor 1)
    } finally { $stream.Dispose() }
    Test-Verification $public $false
    'Signature valide acceptée, autre clé et fichier altéré refusés.'
} finally {
    $env:SVU_MODE,$env:SVU_FILE,$env:SVU_KEY = $previous
    [IO.File]::Delete($temp)
}
