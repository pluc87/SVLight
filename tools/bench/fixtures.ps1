# Fabrique les depots synthetiques du banc : contenu deterministe, graine donnee.
# Chaque essai a son propre depot, son propre profil, son propre historique.

. "$PSScriptRoot\lib.ps1"

function New-FixtureRepo {
    param(
        [Parameter(Mandatory)][string]$Path,
        [int]$Seed = 1,
        [int]$BigFileLines = 0
    )
    # Creation complete (fichiers + historique git) par le helper Node :
    # evite les pieges de quoting PowerShell autour de git.
    $node = (Get-Command node -ErrorAction Stop).Source
    $helper = Join-Path $PSScriptRoot 'make-fixture.mjs'
    $out = & $node $helper --path $Path --seed $Seed --big-lines $BigFileLines 2>&1 | Out-String
    if ($LASTEXITCODE -ne 0) { throw "Echec de la fixture $Path : $out" }
    return ((Get-Item -LiteralPath $Path).FullName)
}

function New-TrustMarker {
    # Pre-pose le marqueur de confiance dans un profil temporaire SVLight.
    param([Parameter(Mandatory)][string]$DataDir, [Parameter(Mandatory)][string]$RepoRoot)
    $dir = Join-Path $DataDir 'trusted-workspaces'
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $marker = Join-Path $dir (ConvertTo-PathHash $RepoRoot)
    [System.IO.File]::WriteAllText($marker, 'trusted-workspace-v1')
    return $marker
}

function New-SimCodexEntry {
    # Ecrit app-server.js a la racine d'un depot fixture : SVLight lance
    # `node app-server` avec cwd = racine du depot, donc node execute ce fichier,
    # qui importe le simulateur via VSLIGHT_SIM_CODEX. Aucun .cmd requis.
    param(
        [Parameter(Mandatory)][string]$RepoRoot,
        [Parameter(Mandatory)][string]$SimScript
    )
    $entry = Join-Path $RepoRoot 'app-server.js'
    $simUrl = 'file:///' + ($SimScript -replace '\\', '/')
    $lines = @(
        '// Pont vers le simulateur Codex du banc (charge reelle simulee, aucun appel payant).'
        "import { appendFileSync } from 'node:fs';"
        "const trace = process.env.VSLIGHT_SIM_TRACE || '.pont.jsonl';"
        "const log = (entry) => { try { appendFileSync(trace, JSON.stringify(entry) + '\n'); } catch {} };"
        "log({ event: 'pont-start', argv: process.argv.slice(1), sim: process.env.VSLIGHT_SIM_CODEX || null, cwd: process.cwd(), simLog: process.env.SIM_LOG || null });"
        "const sim = process.env.VSLIGHT_SIM_CODEX || '" + $simUrl + "';"
        "const url = sim.startsWith('file:') ? sim : 'file:///' + sim.split('\\').join('/');"
        "import(url).then("
        "  () => log({ event: 'pont-importe' }),"
        "  (error) => { log({ event: 'pont-echec', url, error: String(error && error.stack || error) }); process.exit(1); }"
        ');'
    )
    [System.IO.File]::WriteAllText($entry, ($lines -join "`r`n") + "`r`n")
    return $entry
}
