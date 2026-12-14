#requires -Version 7
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $Binary,
    [Parameter(Mandatory)] [string] $OutputDirectory,
    [string] $Tag,
    [string] $MakeNsis = 'makensis.exe'
)

$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '../..')).Path
$binaryPath = (Resolve-Path -LiteralPath $Binary).Path
$outputPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
$compiler = (Get-Command $MakeNsis -CommandType Application).Source
$compilerVersion = & $compiler /VERSION
if ($LASTEXITCODE -ne 0 -or $compilerVersion -cne 'v3.11') {
    throw "Le paquet d'essai utilise NSIS 3.11."
}
if (Test-Path -LiteralPath $outputPath) {
    throw "Le dossier de sortie existe déjà : $outputPath"
}

Push-Location -LiteralPath $root
try {
    $version = (Get-Content -LiteralPath package.json -Raw | ConvertFrom-Json).version
    $npmLock = Get-Content -LiteralPath package-lock.json -Raw | ConvertFrom-Json -AsHashtable
    $tauriVersion = (Get-Content -LiteralPath src-tauri/tauri.conf.json -Raw | ConvertFrom-Json).version
    $metadata = & cargo metadata --manifest-path src-tauri/Cargo.toml --locked --no-deps --format-version 1
    if ($LASTEXITCODE -ne 0) { throw 'cargo metadata a échoué.' }
    $cargoVersion = ($metadata | ConvertFrom-Json).packages.Where({ $_.name -ceq 'svlight' }).version
    if ($version -cnotmatch '^\d+\.\d+\.\d+$' -or
        $version -cne $npmLock.version -or $version -cne $npmLock.packages[''].version -or
        $version -cne $tauriVersion -or $version -cne $cargoVersion) {
        throw 'Les versions npm, Cargo et Tauri doivent correspondre.'
    }
    if ([System.Diagnostics.FileVersionInfo]::GetVersionInfo($binaryPath).ProductVersion -cne $version) {
        throw "Le binaire fourni doit porter la version $version."
    }
    $pe = [System.IO.BinaryReader]::new([System.IO.File]::OpenRead($binaryPath))
    try {
        if ($pe.ReadUInt16() -ne 0x5A4D) { throw 'En-tête DOS manquant.' }
        $pe.BaseStream.Position = 0x3C
        $pe.BaseStream.Position = $pe.ReadUInt32()
        if ($pe.ReadUInt32() -ne 0x4550 -or $pe.ReadUInt16() -ne 0x8664) {
            throw 'Le binaire fourni doit être au format PE x64.'
        }
    } finally {
        $pe.Dispose()
    }

    $commit = & git rev-parse --verify HEAD
    if ($LASTEXITCODE -ne 0) { throw 'Impossible de déterminer le commit de construction.' }
    if ($Tag) {
        if ($Tag -cne "v$version") { throw "Le tag doit être v$version." }
        $tagCommit = & git rev-parse --verify "refs/tags/$Tag^{commit}"
        if ($LASTEXITCODE -ne 0 -or $tagCommit -cne $commit) {
            throw 'Le tag doit désigner le commit extrait par le workflow.'
        }
    }

    $null = New-Item -ItemType Directory -Path $outputPath
    Copy-Item -LiteralPath $binaryPath -Destination (Join-Path $outputPath 'svlight.exe')
    Copy-Item -LiteralPath LICENSE -Destination (Join-Path $outputPath 'LICENSE.txt')
    $example = & node docs/demo-planning.mjs
    if ($LASTEXITCODE -ne 0 -or -not $example) { throw "La génération de l'exemple a échoué." }
    # git archive exclut l'historique et garde les fichiers du dernier commit.
    & git -C $example archive --format=zip --prefix=Planning/ "--output=$(Join-Path $outputPath 'Exemple-SVLight.zip')" HEAD
    if ($LASTEXITCODE -ne 0) { throw "La création de l'archive de l'exemple a échoué." }
} finally {
    Pop-Location
}

$options = @()
$signing = 'unsigned'
if ($env:SVLIGHT_UPDATE_CERT_SHA256 -or $env:SVLIGHT_UPDATE_BASE_URL) {
    if ($env:SVLIGHT_UPDATE_BASE_URL -cnotmatch '^https://[^?#@\\]+$' -or
        $env:SVLIGHT_UPDATE_CERT_SHA256 -notmatch '^[a-f0-9]{64}$') {
        throw 'Adresse HTTPS et empreinte éditeur requises pour les mises à jour.'
    }
    $null = & (Join-Path $PSScriptRoot 'verify-windows-package.ps1') -Path (Join-Path $outputPath 'svlight.exe') `
        -ExpectedSha256 (Get-FileHash -LiteralPath $binaryPath).Hash -PublisherCertificateSha256 $env:SVLIGHT_UPDATE_CERT_SHA256
    $options += '/DUPDATER'
    $signing = 'signed-application-unsigned-setup'
}
& $compiler /V2 /WX /NOCD @options "/DPACKAGE_DIR=$outputPath" "/DVERSION=$version" "/DAPP_ICON=$(Join-Path $root 'src-tauri/icons/icon.ico')" (Join-Path $PSScriptRoot 'installer.nsi')
if ($LASTEXITCODE -ne 0) { throw "La compilation de l'installateur NSIS a échoué." }

[ordered]@{
    version = $version
    checkoutCommit = $commit
    architecture = 'x64'
    signing = $signing
} | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $outputPath 'build.json') -Encoding ascii
Get-ChildItem -LiteralPath $outputPath -File | Sort-Object Name | ForEach-Object {
    "$((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant())  $($_.Name)"
} | Set-Content -LiteralPath (Join-Path $outputPath 'SHA256SUMS.txt') -Encoding ascii
