# Campagne complete du banc (chantier 4) : scenarios x applications x paires AB/BA.
# Chaque passage tourne dans un processus pwsh separe, en environnements temporaires.
#
# Usage :
#   pwsh -File tools/bench/run-bench.ps1 -Pairs 6 -DurationSec 60 -ResidualSec 60
#   pwsh -File tools/bench/run-bench.ps1 -Pairs 2 -DurationSec 30 -ResidualSec 20   # campagne courte

[CmdletBinding()]
param(
    [int]$Pairs = 2,
    [int]$DurationSec = 30,
    [int]$ResidualSec = 20,
    [string]$OutDir = '',
    [int]$Seed = 20261213,
    [ValidateSet('court', '6paires', 'contre')][string]$Mode = 'court'
)

$ErrorActionPreference = 'Stop'
$benchRoot = (Resolve-Path "$PSScriptRoot\..\..").Path
if (-not $OutDir) {
    $OutDir = switch ($Mode) {
        '6paires' { Join-Path $benchRoot 'docs\bench\resultats\raw-6paires' }
        'contre' { Join-Path $benchRoot 'docs\bench\resultats\raw-contre' }
        default { Join-Path $benchRoot 'docs\bench\resultats\raw' }
    }
}
$OutDir = (New-Item -ItemType Directory -Path $OutDir -Force).FullName
$pwsh = (Get-Command pwsh).Source

# Matrice des scenarios selon le mode. Les resultats des campagnes precedentes
# sont conserves separement (un repertoire raw par mode).
$plan = @()
$nonComparable = @()
if ($Mode -eq '6paires') {
    # Au moins six paires alternées pour 1, 3 et 5 fenetres, les deux apps.
    foreach ($w in 1, 3, 5) {
        $plan += @{ app = 'svlight'; scenario = 'B'; windows = $w; conversations = 0; terminals = 0 }
        $plan += @{ app = 'vscode'; scenario = 'B'; windows = $w; conversations = 0; terminals = 0 }
    }
}
elseif ($Mode -eq 'contre') {
    # Contre-epreuve : profil temporaire PARTAGE entre fenetres d'une meme app,
    # 1, 3 et 5 fenetres. Les passages existants (meme protocole : 45 s, residu
    # 15 s, meme version des scripts) sont reutilises tels quels.
    foreach ($w in 1, 3, 5) {
        $plan += @{ app = 'svlight'; scenario = 'BS'; windows = $w; conversations = 0; terminals = 0 }
        $plan += @{ app = 'vscode'; scenario = 'BS'; windows = $w; conversations = 0; terminals = 0 }
    }
}
else {
$plan = @(
    @{ app = 'svlight'; scenario = 'A'; windows = 1; conversations = 0; terminals = 0 },
    @{ app = 'vscode';  scenario = 'A'; windows = 1; conversations = 0; terminals = 0 }
    @{ app = 'svlight'; scenario = 'B'; windows = 1; conversations = 0; terminals = 0 },
    @{ app = 'svlight'; scenario = 'B'; windows = 3; conversations = 0; terminals = 0 },
    @{ app = 'svlight'; scenario = 'B'; windows = 5; conversations = 0; terminals = 0 },
    @{ app = 'vscode';  scenario = 'B'; windows = 1; conversations = 0; terminals = 0 },
    @{ app = 'vscode';  scenario = 'B'; windows = 3; conversations = 0; terminals = 0 },
    @{ app = 'vscode';  scenario = 'B'; windows = 5; conversations = 0; terminals = 0 }
    @{ app = 'svlight'; scenario = 'C'; windows = 1; conversations = 1;  terminals = 0 },
    @{ app = 'svlight'; scenario = 'C'; windows = 1; conversations = 5;  terminals = 0 },
    @{ app = 'svlight'; scenario = 'C'; windows = 1; conversations = 10; terminals = 0 },
    @{ app = 'svlight'; scenario = 'D'; windows = 5; conversations = 2;  terminals = 0 },
    @{ app = 'svlight'; scenario = 'D'; windows = 1; conversations = 10; terminals = 0 },
    @{ app = 'svlight'; scenario = 'SIM'; windows = 1; conversations = 0; terminals = 1 },
    @{ app = 'svlight'; scenario = 'SIM'; windows = 1; conversations = 0; terminals = 5 },
    @{ app = 'svlight'; scenario = 'SIM'; windows = 1; conversations = 0; terminals = 10 },
    @{ app = 'vscode';  scenario = 'SIM'; windows = 1; conversations = 0; terminals = 1 },
    @{ app = 'vscode';  scenario = 'SIM'; windows = 1; conversations = 0; terminals = 5 },
    @{ app = 'vscode';  scenario = 'SIM'; windows = 1; conversations = 0; terminals = 10 }
)

# Entrees non comparables declarees telles (conservées dans le rapport).
$nonComparable = @(
    @{ app = 'vscode'; scenario = 'C'; conversations = 1 },
    @{ app = 'vscode'; scenario = 'C'; conversations = 5 },
    @{ app = 'vscode'; scenario = 'C'; conversations = 10 },
    @{ app = 'vscode'; scenario = 'D'; windows = 5; conversations = 2 },
    @{ app = 'vscode'; scenario = 'D'; windows = 1; conversations = 10 }
)
} # fin du mode 'court'

function Get-PassageId($spec, $pair) {
    $bits = @($spec.scenario)
    if ($spec.windows -gt 1) { $bits += "w$($spec.windows)" }
    if ($spec.conversations -gt 0) { $bits += "c$($spec.conversations)" }
    if ($spec.terminals -gt 0) { $bits += "t$($spec.terminals)" }
    "{0}-{1}-p{2}" -f ($bits -join ''), $spec.app, $pair
}

foreach ($nc in $nonComparable) {
    foreach ($pair in 1..$Pairs) {
        $id = Get-PassageId $nc $pair
        $dir = Join-Path $OutDir $id
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        $meta = [ordered]@{
            passageId = $id; pair = $pair; order = 'AB'; app = $nc.app; scenario = $nc.scenario
            windows = $nc.windows; conversations = $nc.conversations; terminals = 0
            comparable = $false
            reason = "VS Code sans compte agent : aucune conversation IA active possible sans appel payant ni profil utilisateur reel. Charge non comparable, declaree."
            startedAt = (Get-Date).ToString('o'); finishedAt = (Get-Date).ToString('o')
        }
        [System.IO.File]::WriteAllText((Join-Path $dir 'passage.json'), ($meta | ConvertTo-Json -Depth 6))
    }
}

for ($pair = 1; $pair -le $Pairs; $pair++) {
    $order = if ($pair % 2 -eq 1) { 'AB' } else { 'BA' }
    $sequence = if ($order -eq 'AB') { $plan } else { @($plan | Sort-Object { $_.app } -Descending) }
    Write-Host "=== Paire $pair/$Pairs (ordre $order) ==="
    foreach ($spec in $sequence) {
        $id = Get-PassageId $spec $pair
        $dir = Join-Path $OutDir $id
        if (Test-Path (Join-Path $dir 'passage.json')) { continue }
        Write-Host "  $id ..."
        $args = @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'run-passage.ps1'),
            '-App', $spec.app, '-Scenario', $spec.scenario,
            '-Windows', $spec.windows, '-Conversations', $spec.conversations, '-Terminals', $spec.terminals,
            '-DurationSec', $DurationSec, '-ResidualSec', $ResidualSec,
            '-PassageId', $id, '-Order', $order, '-Pair', $pair, '-Seed', $Seed,
            '-OutDir', $OutDir, '-BenchRoot', $benchRoot)
        & $pwsh @args
        if ($LASTEXITCODE -ne 0) {
            $dir2 = Join-Path $OutDir "$id-ECHEC"
            Write-Host "  ECHEC de $id (voir $id-ECHEC)"
        }
    }
}

$campaign = [ordered]@{
    startedAt = (Get-Date).ToString('o'); pairs = $Pairs; durationSec = $DurationSec
    residualSec = $ResidualSec; seed = $Seed
    referenceCommit = (& git -C $benchRoot rev-parse HEAD)
}
[System.IO.File]::WriteAllText((Join-Path $OutDir 'campaign.json'), ($campaign | ConvertTo-Json -Depth 4))
Write-Host "Campagne terminee. Donnees dans $OutDir"
