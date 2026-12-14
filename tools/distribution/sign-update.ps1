#requires -Version 7
[CmdletBinding()]
param([Parameter(Mandatory)] [string] $Path)
$ErrorActionPreference = 'Stop'
$src = Join-Path $PSScriptRoot '../../src-tauri/src'
$public = (Get-Content -Raw -LiteralPath (Join-Path $src 'update-public-key.txt')).Trim()
$certs = @(Get-ChildItem Cert:\CurrentUser\My | Where-Object {
    if ($_.HasPrivateKey -and $_.Subject -eq 'CN=SVLight OTA 2026') {
        $pub = [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPublicKey($_)
        try { [Convert]::ToBase64String($pub.ExportParameters($false).Modulus) -ceq $public }
        finally { $pub.Dispose() }
    }
})
if ($certs.Count -ne 1) { throw 'Clé de signature SVLight absente ou ambiguë.' }
$key = [Security.Cryptography.X509Certificates.RSACertificateExtensions]::GetRSAPrivateKey($certs[0])
$file = [IO.File]::Open((Resolve-Path -LiteralPath $Path).Path,'Open','ReadWrite','None')
try {
    if ($file.Length + 384 -gt 128MB) { throw 'Exécutable trop grand.' }
    $signature = $key.SignData($file,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $file.Write($signature,0,$signature.Length)
    $file.Flush($true)
} finally { $file.Dispose(); $key.Dispose() }
# Validate with the same Windows PowerShell runtime as the installed launcher.
$previous = @($env:SVU_MODE,$env:SVU_FILE,$env:SVU_KEY)
try {
    $env:SVU_MODE = 'verify'
    $env:SVU_FILE = (Resolve-Path -LiteralPath $Path).Path
    $env:SVU_KEY = $public
    $script = Get-Content -Raw -LiteralPath (Join-Path $src 'update-package.ps1')
    $result = & "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command $script
    if ($LASTEXITCODE -ne 0 -or !$result -or ($result -split ' ')[1] -cne (Get-FileHash -LiteralPath $Path).Hash) {
        throw 'Échec de la vérification du paquet signé.'
    }
} finally { $env:SVU_MODE,$env:SVU_FILE,$env:SVU_KEY = $previous }
