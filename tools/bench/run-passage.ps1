# Un passage mesuré du banc (une cellule scenario x app x paire).
# Ne lance et ne tue que ses propres processus ; profils et dépôts temporaires.
#
# Exemple :
#   pwsh -File tools/bench/run-passage.ps1 -App svlight -Scenario B -Windows 3 `
#        -DurationSec 30 -ResidualSec 20 -PassageId B3-svlight-p1 -Order AB -Pair 1 -OutDir docs/bench/resultats/raw

[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('svlight', 'vscode')][string]$App,
    [Parameter(Mandatory)][ValidateSet('A', 'B', 'C', 'D', 'SIM', 'BS')][string]$Scenario,
    [int]$Windows = 1,
    [int]$Conversations = 0,
    [int]$Terminals = 0,
    [int]$DurationSec = 30,
    [int]$ResidualSec = 20,
    [Parameter(Mandatory)][string]$PassageId,
    [ValidateSet('AB', 'BA')][string]$Order = 'AB',
    [int]$Pair = 1,
    [int]$Seed = 1,
    [Parameter(Mandatory)][string]$OutDir,
    [string]$BenchRoot = (Resolve-Path "$PSScriptRoot\..\..").Path,
    [switch]$KeepTemp,
    [switch]$DebugSim
)

. "$PSScriptRoot\lib.ps1"
. "$PSScriptRoot\fixtures.ps1"

$ErrorActionPreference = 'Stop'
# Chemins absolus : les processus lances (simulateur, sonde) ont un autre cwd.
$OutDir = [System.IO.Path]::GetFullPath($OutDir)
$coreCount = [int](Get-CoreCount)
$passageDir = Join-Path $OutDir $PassageId
New-Item -ItemType Directory -Path $passageDir -Force | Out-Null
$samplesCsv = Join-Path $passageDir 'samples.csv'
$totalsCsv = Join-Path $passageDir 'totals.csv'
$residualCsv = Join-Path $passageDir 'residual.csv'
$windowsCsv = Join-Path $passageDir 'windows.csv'
Write-CsvHeader $windowsCsv @('ts', 'passage', 'app', 'scenario', 'windows', 'titles')
Write-CsvHeader $samplesCsv @('ts', 'passage', 'pair', 'order', 'app', 'scenario', 'root', 'pid', 'ppid', 'name', 'private_bytes', 'ws_private', 'ws_source', 'cpu_pct_core', 'threads', 'handles', 'has_window', 'title')
Write-CsvHeader $totalsCsv @('ts', 'passage', 'pair', 'order', 'app', 'scenario', 'root', 'processes', 'windows', 'private_bytes_total', 'ws_private_total', 'cpu_pct_core_total', 'cpu_pct_all_cores', 'conversations', 'terminals')
Write-CsvHeader $residualCsv @('ts', 'passage', 'app', 'scenario', 'root', 'pid', 'ppid', 'name', 'private_bytes', 'ws_private')

$node = (Get-Command node -ErrorAction Stop).Source
$pwshSelf = if (Test-Path (Join-Path $PSHOME 'pwsh.exe')) { Join-Path $PSHOME 'pwsh.exe' } else { (Get-Command pwsh -ErrorAction Stop).Source }
$simCodex = Join-Path $BenchRoot 'tools\bench\sim-codex.mjs'
$simTraffic = Join-Path $BenchRoot 'tools\bench\sim-traffic.mjs'
$driveSvlight = Join-Path $BenchRoot 'tools\bench\drive-svlight.mjs'
$driveVscode = Join-Path $BenchRoot 'tools\bench\drive-vscode.mjs'

$svlightExe = Join-Path $BenchRoot 'src-tauri\target\release\svlight.exe'
$vscodeExe = @(
    (Join-Path $env:LOCALAPPDATA 'Programs\Microsoft VS Code\Code.exe'),
    'C:\Program Files\Microsoft VS Code\Code.exe',
    (Join-Path $env:ProgramFiles 'Microsoft VS Code\Code.exe')
) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1

# Garde-fou : snapshot des processus cibles AVANT le passage.
$guard = @(Get-RunningTargets)

$tmp = New-BenchTemp -Prefix "svlight-bench-$PassageId"
$tracked = @()
$roots = @()
$startup = @()
$drivers = @()
$launchSpec = @()
$meta = [ordered]@{
    passageId = $PassageId; pair = $Pair; order = $Order; app = $App; scenario = $Scenario
    windows = $Windows; conversations = $Conversations; terminals = $Terminals
    seed = $Seed; durationSec = $DurationSec; residualSec = $ResidualSec
    coreCount = $coreCount; startedAt = (Get-Date).ToString('o')
    comparable = $true; reason = ''
}

try {
    # --- Depots et profils temporaires -------------------------------------
    $repos = @()
    for ($i = 1; $i -le $Windows; $i++) {
        $big = if ($Scenario -eq 'SIM') { 20000 } else { 0 }
        $repos += New-FixtureRepo -Path (Join-Path $tmp "repo$i") -Seed ($Seed * 100 + $i) -BigFileLines $big
    }
    $portBase = 20000 + (Get-Random -Minimum 0 -Maximum 20000)
    # VSLIGHT_CODEX = node.exe ; chaque depot fixture recoit app-server.js (voir New-SimCodexEntry).
    $codexExe = $node

    # --- Diagnostic optionnel : spawn du simulateur comme le fait SVLight -----
    if ($DebugSim) {
        $repo0 = $repos[0]
        New-SimCodexEntry -RepoRoot $repo0 -SimScript $simCodex | Out-Null
        $psi = [System.Diagnostics.ProcessStartInfo]::new()
        $psi.FileName = $node
        $psi.Arguments = 'app-server'
        $psi.UseShellExecute = $false
        $psi.RedirectStandardInput = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.WorkingDirectory = $repo0
        $psi.Environment['NoDefaultCurrentDirectoryInExePath'] = '1'
        $psi.Environment['SIM_LOG'] = Join-Path $passageDir 'dbg-sim.jsonl'
        $psi.Environment['VSLIGHT_SIM_TRACE'] = Join-Path $passageDir 'dbg-pont.jsonl'
        $psi.Environment['VSLIGHT_SIM_CODEX'] = $simCodex
        function Invoke-NodeProbe($arguments) {
            $q = [System.Diagnostics.ProcessStartInfo]::new()
            $q.FileName = $node
            $q.Arguments = $arguments
            $q.UseShellExecute = $false
            $q.RedirectStandardOutput = $true
            $q.RedirectStandardError = $true
            $q.WorkingDirectory = $repo0
            $q.Environment['NoDefaultCurrentDirectoryInExePath'] = '1'
            $proc = [System.Diagnostics.Process]::Start($q)
            $tOut = $proc.StandardOutput.ReadToEndAsync()
            $tErr = $proc.StandardError.ReadToEndAsync()
            if (-not $proc.WaitForExit(10000)) { $proc.Kill($true) | Out-Null; $proc.WaitForExit(3000) | Out-Null }
            return @{ args = $arguments; exit = $proc.ExitCode; stdout = $tOut.Result; stderr = $tErr.Result }
        }
        $probes = @(
            (Invoke-NodeProbe '--version'),
            (Invoke-NodeProbe 'app-server.js'),
            (Invoke-NodeProbe 'app-server')
        )
        [System.IO.File]::WriteAllText((Join-Path $passageDir 'sim-spawn-test.json'), (@{
            node = $node; repo = $repo0; probes = $probes
            pontRepo = (Get-Content (Join-Path $repo0 '.pont.jsonl') -Raw -ErrorAction SilentlyContinue)
            pontEnv = (Get-Content (Join-Path $passageDir 'dbg-pont.jsonl') -Raw -ErrorAction SilentlyContinue)
            simLog = (Get-Content (Join-Path $passageDir 'dbg-sim.jsonl') -Raw -ErrorAction SilentlyContinue)
        } | ConvertTo-Json -Depth 4))
    }

    # --- Lancement des instances (toutes suivies) ----------------------------
    # Scenario BS : profil TEMPORAIRE PARTAGE entre les fenetres d'une meme app.
    #   svlight : une seule instance, fenetres en plus via la route window/new.
    #   vscode  : un seul --user-data-dir, fenetres en plus via --new-window.
    $launchCount = if ($Scenario -eq 'BS' -and $App -eq 'svlight') { 1 } else { $Windows }
    for ($i = 1; $i -le $launchCount; $i++) {
        $repo = $repos[[Math]::Min($i, $Windows) - 1]
        $dataDir = if ($Scenario -eq 'BS') { Join-Path $tmp 'data-partage' } else { Join-Path $tmp "data$i" }
        New-Item -ItemType Directory -Path $dataDir -Force | Out-Null
        $port = $portBase + $i
        if ($App -eq 'svlight') {
            if (-not (Test-Path -LiteralPath $svlightExe)) { throw "Binaire de reference introuvable : $svlightExe (voir freeze-reference.ps1)" }
            New-TrustMarker -DataDir $dataDir -RepoRoot $repo | Out-Null
            New-SimCodexEntry -RepoRoot $repo -SimScript $simCodex | Out-Null
            $env2 = @{
                VSLIGHT_DATA_DIR = $dataDir
                VSLIGHT_CODEX = $codexExe
                VSLIGHT_SIM_CODEX = $simCodex
                CODEX_HOME = Join-Path $tmp "codex-home$i"
                SIM_SEED = "$Seed"
                SIM_LOG = Join-Path $passageDir "sim-codex-$i.jsonl"
                VSLIGHT_SIM_TRACE = Join-Path $passageDir "pont-$i.jsonl"
                WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = "--remote-debugging-port=$port"
            }
            if ($DebugSim) { [System.IO.File]::WriteAllText((Join-Path $passageDir 'env-svlight.json'), ($env2 | ConvertTo-Json)) }
            $rec = Start-TrackedProcess -Exe $svlightExe -Args @($repo) -Env $env2 -WorkingDir $tmp
        }
        else {
            if (-not $vscodeExe) { throw 'VS Code introuvable.' }
            $uDir = if ($Scenario -eq 'BS') { Join-Path $tmp 'u-partage' } else { Join-Path $tmp "u$i" }
            $eDir = if ($Scenario -eq 'BS') { Join-Path $tmp 'e-partage' } else { Join-Path $tmp "e$i" }
            $args2 = @(
                '--user-data-dir', $uDir,
                '--extensions-dir', $eDir,
                "--remote-debugging-port=$port"
            )
            if ($Scenario -eq 'BS' -and $i -gt 1) { $args2 += '--new-window' }
            if ($Scenario -eq 'SIM') { $args2 += (Join-Path $repo 'gros-fichier.txt') }
            $args2 += $repo
            $rec = Start-TrackedProcess -Exe $vscodeExe -Args $args2 -WorkingDir $tmp
        }
        $tracked += $rec
        $roots += $rec.Pid
        $launchSpec += @{ exe = if ($App -eq 'svlight') { $svlightExe } else { $vscodeExe }; args = if ($App -eq 'svlight') { @($repo) } else { $args2 }; env = if ($App -eq 'svlight') { $env2 } else { @{} } }
        $startup += @{ root = $rec.Pid; port = $port; dataDir = $dataDir; repo = $repo; windowMs = $null; readyMs = $null }
    }

    # --- Demarrage : premiere fenetre avec titre ----------------------------
    foreach ($s in $startup) {
        $rec = $tracked | Where-Object { $_.Pid -eq $s.root } | Select-Object -First 1
        $deadline = [DateTime]::UtcNow.AddSeconds(90)
        while ([DateTime]::UtcNow -lt $deadline) {
            $p = Get-Process -Id $s.root -ErrorAction SilentlyContinue
            if (-not $p) { break }
            if ($p.MainWindowHandle -ne 0 -and $p.MainWindowTitle -ne '') {
                $s.windowMs = [int][math]::Round(([DateTime]::UtcNow - $rec.StartTime.ToUniversalTime()).TotalMilliseconds)
                break
            }
            Start-Sleep -Milliseconds 100
        }
    }

    # --- Pilotage headless (conversations / terminaux) ----------------------
    if (($Conversations -gt 0 -or $Terminals -gt 0 -or ($Scenario -eq 'BS' -and $App -eq 'svlight'))) {
        $poll = $null
        if ($DebugSim) {
            $pollFile = Join-Path $passageDir 'node-procs.jsonl'
            $poll = Start-TrackedProcess -Exe $pwshSelf -Args @('-NoProfile', '-File', (Join-Path $PSScriptRoot 'poll-node.ps1'), '-OutFile', $pollFile, '-RootPid', "$($roots[0])", '-DurationSec', '90') -WorkingDir $tmp
        }
        foreach ($s in $startup) {
            $t0 = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
            $stateFile = Join-Path $passageDir "conv-$($s.root).json"
            $driverArgs = @(
                $driveSvlight, '--port', "$($s.port)", '--t0', "$t0", '--state', $stateFile,
                '--conversations', "$Conversations", '--terminals', "$Terminals", '--sim', $simTraffic
            )
            if ($Scenario -eq 'BS' -and $App -eq 'svlight') { $driverArgs += @('--newwindows', [string]($Windows - 1)) }
            if ($App -eq 'vscode') {
                $driverArgs = @($driveVscode, '--port', "$($s.port)", '--terminals', "$Terminals", '--sim', $simTraffic, '--state', $stateFile)
            }
            $out = & $node @driverArgs 2>&1 | Out-String
            $driverFile = Join-Path $passageDir "driver-$($s.root).json"
            [System.IO.File]::WriteAllText($driverFile, $out)
            try {
                $rep = $out | ConvertFrom-Json
                $s.readyMs = $rep.tReadyMs
                $drivers += $rep
            }
            catch { $meta.reason = "Pilote non concluant : $out"; $meta.comparable = $false }
        }
        if ($poll) { Stop-TrackedProcess $poll | Out-Null }
    }

    # --- Echantillonnage 1 Hz ------------------------------------------------
    $prevCpu = @{}
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.Elapsed.TotalSeconds -lt $DurationSec) {
        $ts = (Get-Date).ToString('o')
        $sample = Get-BenchSample -Roots $roots -PrevCpu $prevCpu
        $prevCpu = $sample.NewCpu
        $conv = 0; $term = 0
        foreach ($s in $startup) {
            $stateFile = Join-Path $passageDir "conv-$($s.root).json"
            if (Test-Path -LiteralPath $stateFile) {
                try {
                    $st = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
                    $conv += [int]$st.conversations; $term += [int]$st.terminals
                } catch {}
            }
        }
        foreach ($row in $sample.Rows) {
            Add-CsvRow $samplesCsv @($ts, $PassageId, $Pair, $Order, $App, $Scenario, $row.Root, $row.Pid, $row.Ppid, $row.Name,
                $row.PrivateBytes, $row.WsPrivate, $row.WsSource, $row.CpuPctCore, $row.Threads, $row.Handles, [int]$row.HasWindow, $row.Title)
        }
        $totals = Get-TreeTotals -Rows $sample.Rows -CoreCount $coreCount
        # Fenetres reelles (EnumWindows) : un processus multi-fenetres compte chaque hwnd.
        $treeWins = @(Get-TreeWindows -TreePids @($sample.Tree))
        $totals.Windows = $treeWins.Count
        $titles = ($treeWins | ForEach-Object { ($_ -split '\|', 2)[1] }) -join ' ;; '
        Add-CsvRow $windowsCsv @($ts, $PassageId, $App, $Scenario, $treeWins.Count, $titles)
        Add-CsvRow $totalsCsv @($ts, $PassageId, $Pair, $Order, $App, $Scenario, ($roots -join '+'), $totals.Processes, $totals.Windows,
            $totals.PrivateBytesTotal, $totals.WsPrivateTotal, $totals.CpuPctCoreTotal, $totals.CpuPctAllCores, $conv, $term)
        $next = [math]::Ceiling($sw.Elapsed.TotalSeconds + 0.001)
        $sleepMs = [int](($next - $sw.Elapsed.TotalSeconds) * 1000)
        if ($sleepMs -gt 0) { Start-Sleep -Milliseconds $sleepMs }
    }

    # --- Scenario A : second lancement sur profil rechauffe ------------------
    $warm = $null
    if ($Scenario -eq 'A') {
        $rec0 = $tracked[0]
        Stop-TrackedProcess $rec0 | Out-Null
        Start-Sleep -Seconds 2
        $spec = $launchSpec[0]
        $rec = Start-TrackedProcess -Exe $spec.exe -Args $spec.args -Env $spec.env -WorkingDir $tmp
        $tracked += $rec; $roots = @($rec.Pid)
        $deadline = [DateTime]::UtcNow.AddSeconds(60)
        while ([DateTime]::UtcNow -lt $deadline) {
            $p = Get-Process -Id $rec.Pid -ErrorAction SilentlyContinue
            if ($p -and $p.MainWindowHandle -ne 0) {
                $warm = [int][math]::Round(([DateTime]::UtcNow - $rec.StartTime.ToUniversalTime()).TotalMilliseconds)
                break
            }
            Start-Sleep -Milliseconds 100
        }
    }

    # --- Demantelement (serie F) : on ne tue que nos processus ---------------
    foreach ($rec in $tracked) { Stop-TrackedProcess $rec | Out-Null }
    Start-Sleep -Seconds 2
    $prevCpu = @{}
    $residual = [System.Diagnostics.Stopwatch]::StartNew()
    while ($residual.Elapsed.TotalSeconds -lt $ResidualSec) {
        $ts = (Get-Date).ToString('o')
        $sample = Get-BenchSample -Roots $roots -PrevCpu $prevCpu
        $prevCpu = $sample.NewCpu
        foreach ($row in $sample.Rows) {
            Add-CsvRow $residualCsv @($ts, $PassageId, $App, $Scenario, $row.Root, $row.Pid, $row.Ppid, $row.Name, $row.PrivateBytes, $row.WsPrivate)
        }
        Start-Sleep -Milliseconds 1000
    }
    $lastSample = Get-BenchSample -Roots $roots -PrevCpu $prevCpu
    $residualProcesses = $lastSample.Rows.Count

    # --- Verification : chaque fenetre affiche-t-elle le projet attendu ? -----
    $expected = @($repos | ForEach-Object { Split-Path $_ -Leaf })
    $windowAnomalies = @()
    if (Test-Path -LiteralPath $windowsCsv) {
        $seen = @{}
        foreach ($line in (Get-Content -LiteralPath $windowsCsv | Select-Object -Skip 1)) {
            $cols = $line -split ',', 6
            $titles = if ($cols.Length -ge 6) { $cols[5].Trim('"') } else { '' }
            foreach ($t in ($titles -split ' ;; ')) {
                if ($t -and -not $seen.ContainsKey($t)) {
                    $seen[$t] = $true
                    $ok = $false
                    foreach ($e in $expected) { if ($t -like "*$e*") { $ok = $true; break } }
                    if (-not $ok) { $windowAnomalies += "Fenetre inattendue: '$t' (attendu: $($expected -join ', '))" }
                }
            }
        }
        $meta.windowCountSeen = $seen.Count
        $meta.windowTitles = @($seen.Keys)
    }
    $meta.windowAnomalies = $windowAnomalies

    # --- Garde-fou final ------------------------------------------------------
    # Incident reel seulement si le PID disparu faisait partie de NOTRE arbre :
    # un processus preexistant qui s'arrete seul (autre agent) n'est pas un incident.
    $ourPids = @{}
    if (Test-Path -LiteralPath $samplesCsv) {
        foreach ($line in (Get-Content -LiteralPath $samplesCsv | Select-Object -Skip 1)) {
            $cols = $line -split ','
            if ($cols.Length -gt 7) { $ourPids[$cols[7]] = $true }
        }
    }
    $guardIncidents = @(Test-GuardIntact -Guard $guard | Where-Object {
        $m = [regex]::Match($_, 'PID (\d+)')
        $m.Success -and $ourPids.ContainsKey($m.Groups[1].Value)
    })
    $guardDisparitionsHorsBanc = @(Test-GuardIntact -Guard $guard | Where-Object {
        $m = [regex]::Match($_, 'PID (\d+)')
        -not ($m.Success -and $ourPids.ContainsKey($m.Groups[1].Value))
    })
}
finally {
    foreach ($rec in $tracked) { Stop-TrackedProcess $rec | Out-Null }
    if (-not $KeepTemp) { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
    else { $meta.keepTemp = $tmp }
}

$meta.startup = $startup | ForEach-Object { @{ root = $_.root; windowMs = $_.windowMs; readyMs = $_.readyMs } }
$meta.startupWarmMs = $warm
$meta.drivers = $drivers
$meta.residualProcesses = $residualProcesses
$meta.guardIncidents = $guardIncidents
$meta.guardDisparitionsHorsBanc = $guardDisparitionsHorsBanc
$meta.finishedAt = (Get-Date).ToString('o')
[System.IO.File]::WriteAllText((Join-Path $passageDir 'passage.json'), ($meta | ConvertTo-Json -Depth 6))
Write-Host ("Passage {0} termine : {1} fenetre(s), residu {2} processus, incidents {3}" -f $PassageId, $Windows, $residualProcesses, $guardIncidents.Count)
