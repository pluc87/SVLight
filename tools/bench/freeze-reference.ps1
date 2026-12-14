# Fige la reference du chantier 4 AVANT toute optimisation :
# commit 594439a, hash du binaire svlight.exe, version de VS Code, fiche machine.
# Ecrit docs/bench/reference.json et docs/bench/configuration.md.

[CmdletBinding()]
param(
    [string]$BenchRoot = (Resolve-Path "$PSScriptRoot\..\..").Path,
    [string]$DocsDir = (Join-Path $BenchRoot 'docs\bench')
)

$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Path $DocsDir -Force | Out-Null

$commit = (& git -C $BenchRoot rev-parse HEAD).Trim()
$commitShort = (& git -C $BenchRoot rev-parse --short HEAD).Trim()
$commitDate = (& git -C $BenchRoot log -1 --format=%cI).Trim()
$branch = (& git -C $BenchRoot rev-parse --abbrev-ref HEAD).Trim()

$exe = Join-Path $BenchRoot 'src-tauri\target\release\svlight.exe'
$exeHash = $null; $exeSize = $null; $exeDate = $null
if (Test-Path -LiteralPath $exe) {
    $item = Get-Item -LiteralPath $exe
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $stream = [System.IO.File]::OpenRead($exe)
        try { $exeHash = ([System.BitConverter]::ToString($sha.ComputeHash($stream))).Replace('-', '').ToLowerInvariant() }
        finally { $stream.Dispose() }
    }
    finally { $sha.Dispose() }
    $exeSize = $item.Length
    $exeDate = $item.LastWriteTime.ToString('o')
}

# Version de VS Code sans lancer l'application.
$vscodeExe = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Microsoft VS Code\Code.exe'),
    'C:\Program Files\Microsoft VS Code\Code.exe',
    (Join-Path $env:ProgramFiles 'Microsoft VS Code\Code.exe')
) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
$vscodeVersion = $null
if ($vscodeExe) {
    # Deux dispositions : resources/app/product.json a la racine, ou sous un
    # sous-dossier versionne (c1c08d4bc3/...) pour les installations recentes.
    $candidates = @(Join-Path (Split-Path $vscodeExe) 'resources\app\product.json') + @(
        Get-ChildItem (Split-Path $vscodeExe) -Directory -ErrorAction SilentlyContinue |
            ForEach-Object { Join-Path $_.FullName 'resources\app\product.json' })
    $product = $candidates | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if ($product) {
        $vscodeVersion = (Get-Content -LiteralPath $product -Raw | ConvertFrom-Json).version
    }
}

$webview2 = $null
$wvRoot = 'C:\Program Files (x86)\Microsoft\EdgeWebView\Application'
if (Test-Path $wvRoot) {
    $webview2 = @(Get-ChildItem $wvRoot -Directory |
        Where-Object { $_.Name -match '^\d+\.\d+\.\d+\.\d+$' } |
        Sort-Object Name -Descending | Select-Object -First 1).Name
}

$cs = Get-CimInstance Win32_ComputerSystem
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$os = Get-CimInstance Win32_OperatingSystem
$gpu = Get-CimInstance Win32_VideoController | Select-Object -First 1
$power = $null
try { $power = (& powercfg /getactivescheme 2>$null) -join ' ' } catch { $power = 'inconnu' }

$reference = [ordered]@{
    frozenAt = (Get-Date).ToString('o')
    commit = $commit; commitShort = $commitShort; commitDate = $commitDate; branch = $branch
    expectedCommit = '594439aaf0110c3b8d7b6e96014b09dd4523d194'
    svlightBinary = [ordered]@{ path = 'src-tauri/target/release/svlight.exe'; sha256 = $exeHash; sizeBytes = $exeSize; lastWriteTime = $exeDate }
    vscode = [ordered]@{ exe = 'Code.exe'; version = $vscodeVersion }
    webview2Runtime = $webview2
    tooling = [ordered]@{
        node = (& node --version).Trim()
        pwsh = $PSVersionTable.PSVersion.ToString()
    }
}
[System.IO.File]::WriteAllText((Join-Path $DocsDir 'reference.json'), ($reference | ConvertTo-Json -Depth 5))

$md = @"
# Fiche de configuration de la machine de banc

Generee le $($reference.frozenAt) par ``tools/bench/freeze-reference.ps1``.

| Element | Valeur |
| --- | --- |
| Commit SVLight fige | ``$($commit)`` ($branch, $commitDate) |
| Binaire SVLight | SHA-256 ``$($exeHash)``, $exeSize octets, modifie le $exeDate |
| VS Code | version $vscodeVersion |
| Runtime WebView2 | $webview2 |
| Systeme | $($os.Caption) $($os.Version) build $($os.BuildNumber) |
| Machine | $($cs.Manufacturer) $($cs.Model), RAM $($cs.TotalPhysicalMemory / 1GB) Gio |
| Processeur | $($cpu.Name), $($cpu.NumberOfCores) cœurs / $($cpu.NumberOfLogicalProcessors) logiques |
| Carte graphique | $($gpu.Name) |
| Plan d'alimentation | $power |
| Node.js | $($reference.tooling.node) |
| PowerShell | $($reference.tooling.pwsh) |

La meme machine, le meme plan d'alimentation et les memes reglages d'affichage
sont utilises pour tous les passages d'une campagne.
"@
[System.IO.File]::WriteAllText((Join-Path $DocsDir 'configuration.md'), $md)
Write-Host "Reference figee : $commitShort -> docs/bench/reference.json"
