# Bibliothèque commune du banc SVLight x VS Code (chantier 4).
# Regles de securite absolues :
#   - ne jamais tuer un processus qui n'a pas ete lance par ce banc (verifie par StartTime) ;
#   - ne jamais ecrire hors de tools/bench/ et docs/bench/ ;
#   - ne manipuler que des profils temporaires crees par New-BenchTemp.

function ConvertTo-PathHash {
    # Replique de workspace::version() : sha256 hex des octets UTF-8 du chemin.
    param([Parameter(Mandatory)][string]$Path)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = [System.Text.Encoding]::UTF8.GetBytes($Path)
        return ([System.BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '').ToLowerInvariant()
    }
    finally { $sha.Dispose() }
}

function New-BenchTemp {
    param([string]$Prefix = 'svlight-bench')
    $base = [System.IO.Path]::GetTempPath()
    $root = Join-Path $base ("{0}-{1}" -f $Prefix, [Guid]::NewGuid().ToString('N'))
    $dir = New-Item -ItemType Directory -Path $root
    # Forme longue du chemin (pas de noms 8.3) : c'est ce que SVLight canonicalise.
    return $dir.FullName
}

function Get-ProcessMap {
    # Tous les processus : PID, parent, nom, date de creation.
    Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, CreationDate
}

function Get-ProcessTree {
    # Desccendants des racines, chaque PID une seule fois.
    param([int[]]$Roots, [array]$Map)
    $children = @{}
    foreach ($p in $Map) {
        if (-not $children.ContainsKey([int]$p.ParentProcessId)) { $children[[int]$p.ParentProcessId] = [System.Collections.Generic.List[int]]::new() }
        $children[[int]$p.ParentProcessId].Add([int]$p.ProcessId)
    }
    $seen = @{}
    $stack = [System.Collections.Generic.Stack[int]]::new()
    foreach ($r in $Roots) { $stack.Push($r) }
    while ($stack.Count -gt 0) {
        $procId = $stack.Pop()
        if ($seen.ContainsKey($procId)) { continue }
        $seen[$procId] = $true
        if ($children.ContainsKey($procId)) { foreach ($c in $children[$procId]) { $stack.Push($c) } }
    }
    return $seen.Keys
}

function Get-BenchSample {
    # Un echantillon : une ligne par processus de l'arbre des racines.
    # WsPrivate provient UNIQUEMENT du compteur WorkingSetPrivate ; si le
    # compteur est indisponible, la valeur est null et WsSource='indisponible'.
    # WorkingSet64 (working set total, mémoire partagée comprise) ne remplace
    # JAMAIS WorkingSetPrivate : ce sont des métriques différentes.
    param([int[]]$Roots, [hashtable]$PrevCpu)
    $map = Get-ProcessMap
    $tree = @(Get-ProcessTree -Roots $Roots -Map $map)
    # Attribution : chaque PID appartient a l'arbre d'exactement une racine.
    $rootOf = @{}
    foreach ($r in $Roots) {
        foreach ($procId in (Get-ProcessTree -Roots @($r) -Map $map)) { $rootOf[$procId] = $r }
    }
    $procs = @{}
    foreach ($procId in $tree) {
        $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
        if ($p) { $procs[$procId] = $p }
    }
    $perf = @{}
    $liveIds = @($tree | Where-Object { $procs.ContainsKey($_) })
    if ($liveIds.Count -gt 0) {
        $filter = 'IDProcess IN ({0})' -f ($liveIds -join ',')
        $rows = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -Filter $filter -ErrorAction SilentlyContinue
        if (-not $rows) {
            # Repli : requête sans filtre (le filtre IN peut echouer sur une longue liste).
            $rows = Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -ErrorAction SilentlyContinue
        }
        foreach ($r in @($rows)) { $perf[[int]$r.IDProcess] = $r }
    }
    $now = [DateTime]::UtcNow
    $byPid = @{}
    foreach ($row in $map) { $byPid[[int]$row.ProcessId] = $row }
    $rows = @()
    $newCpu = @{}
    # Ne retenir que les processus vivants : un PID mort encore liste par WMI ne compte pas.
    foreach ($procId in $liveIds) {
        $p = $procs[$procId]
        $meta = $byPid[$procId]
        $perfRow = $perf[$procId]
        $name = if ($meta) { $meta.Name } else { '?' }
        $ppid = if ($meta) { [int]$meta.ParentProcessId } else { -1 }
        $privateBytes = if ($perfRow -and $null -ne $perfRow.PrivateBytes) { [long]$perfRow.PrivateBytes }
                        elseif ($p) { [long]$p.PrivateMemorySize64 } else { 0 }
        $wsPrivate = $null; $wsSource = 'indisponible'
        if ($perfRow -and $null -ne $perfRow.WorkingSetPrivate) {
            $wsPrivate = [long]$perfRow.WorkingSetPrivate; $wsSource = 'perf'
        }
        $cpuSeconds = if ($p) { $p.TotalProcessorTime.TotalSeconds } else { 0.0 }
        $cpuPct = 0.0
        if ($p -and $PrevCpu -and $PrevCpu.ContainsKey($procId)) {
            $prev = $PrevCpu[$procId]
            $elapsed = ($now - $prev.Time).TotalSeconds
            if ($elapsed -gt 0.05) { $cpuPct = ($cpuSeconds - $prev.Cpu) / $elapsed * 100.0 }
        }
        $newCpu[$procId] = @{ Time = $now; Cpu = $cpuSeconds }
        $hasWindow = ($p -and $p.MainWindowHandle -ne 0)
        $title = if ($p) { [string]$p.MainWindowTitle } else { '' }
        $rows += [pscustomobject]@{
            Root = $rootOf[$procId]; Pid = $procId; Ppid = $ppid; Name = $name
            PrivateBytes = $privateBytes; WsPrivate = $wsPrivate; WsSource = $wsSource
            CpuPctCore = [math]::Round($cpuPct, 2)
            Threads = if ($p) { $p.Threads.Count } else { 0 }
            Handles = if ($p) { $p.HandleCount } else { 0 }
            HasWindow = [bool]$hasWindow; Title = $title
        }
    }
    return @{ Rows = $rows; NewCpu = $newCpu; Tree = $tree; Map = $map }
}

# Compte les fenetres reelles (EnumWindows) dont le PID appartient a l'arbre.
# MainWindowHandle ne compte qu'une fenetre par processus : insuffisant pour
# une application multi-fenetres dans un seul processus.
$script:WindowApi = $null
function Get-WindowApi {
    if ($script:WindowApi) { return $script:WindowApi }
    $src = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class WinApi {
    public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc lpEnumFunc, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern int GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);
    public static string[] TopLevelWindows() {
        var list = new System.Collections.Generic.List<string>();
        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd)) return true;
            if (GetWindowTextLength(hWnd) == 0) return true;
            var sb = new StringBuilder(512);
            GetWindowText(hWnd, sb, 512);
            GetWindowThreadProcessId(hWnd, out uint pid);
            list.Add(pid + "|" + sb.ToString());
            return true;
        }, IntPtr.Zero);
        return list.ToArray();
    }
}
'@
    Add-Type -TypeDefinition $src -Language CSharp
    $script:WindowApi = [WinApi]
    return $script:WindowApi
}

function Get-TreeWindows {
    # Fenetres visibles reelles de l'arbre : liste de "pid|titre".
    param([int[]]$TreePids)
    $set = @{}
    foreach ($procId in $TreePids) { $set[$procId] = $true }
    $wins = @()
    foreach ($entry in (Get-WindowApi)::TopLevelWindows()) {
        $parts = $entry -split '\|', 2
        $winPid = [int]$parts[0]
        if ($set.ContainsKey($winPid)) { $wins += $entry }
    }
    return $wins
}

function Get-WindowCount {
    # Nombre de fenetres visibles reelles pour les PID de l'arbre (une fenetre = un hwnd).
    param([int[]]$TreePids)
    return @(Get-TreeWindows -TreePids $TreePids).Count
}

function Get-TreeTotals {
    param([array]$Rows, [int]$CoreCount)
    $private = ($Rows | Measure-Object -Property PrivateBytes -Sum).Sum
    $ws = ($Rows | Measure-Object -Property WsPrivate -Sum).Sum
    $cpu = ($Rows | Measure-Object -Property CpuPctCore -Sum).Sum
    $windows = @($Rows | Where-Object { $_.HasWindow }).Count
    [pscustomobject]@{
        Processes = $Rows.Count
        Windows = $windows
        PrivateBytesTotal = [long]$private
        WsPrivateTotal = [long]$ws
        CpuPctCoreTotal = [math]::Round($cpu, 2)
        CpuPctAllCores = [math]::Round($cpu / [math]::Max(1, $CoreCount), 2)
    }
}

function Get-CoreCount {
    (Get-CimInstance Win32_Processor | Measure-Object -Property NumberOfLogicalProcessors -Sum).Sum
}

function Start-TrackedProcess {
    # Lance un processus ENREGISTRE par le banc. Ne jamais appeler sur un PID existant.
    param(
        [Parameter(Mandatory)][string]$Exe,
        [string[]]$Args = @(),
        [hashtable]$Env = @{},
        [string]$WorkingDir = (Get-Location).Path
    )
    if (-not (Test-Path -LiteralPath $Exe)) { throw "Executable introuvable : $Exe" }
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $Exe
    $quoted = foreach ($a in $Args) { if ($a -match '\s') { '"{0}"' -f ($a -replace '"', '\"') } else { $a } }
    $psi.Arguments = [string]::Join(' ', $quoted)
    $psi.UseShellExecute = $false
    $psi.WorkingDirectory = $WorkingDir
    $psi.CreateNoWindow = $false
    foreach ($k in $Env.Keys) { $psi.Environment[$k] = [string]$Env[$k] }
    $p = [System.Diagnostics.Process]::Start($psi)
    return @{
        Pid = $p.Id
        StartTime = $p.StartTime
        Exe = (Get-Item -LiteralPath $Exe).FullName
        Args = [string]::Join(' ', $Args)
    }
}

function Stop-TrackedProcess {
    # Tue UNIQUEMENT un processus lance par le banc : le PID doit exister ET avoir
    # exactement le StartTime enregistre (sinon le PID a ete reutilise : on ne touche a rien).
    param([Parameter(Mandatory)]$Record)
    try {
        $p = Get-Process -Id $Record.Pid -ErrorAction Stop
        if ($p.StartTime -ne $Record.StartTime) {
            return "PID {0} reutilise depuis le lancement : non tue (protection)." -f $Record.Pid
        }
        $p.Kill($true) # arbre complet : uniquement les enfants de notre processus
        $p.WaitForExit(15000) | Out-Null
        return "PID {0} termine." -f $Record.Pid
    }
    catch {
        return "PID {0} deja absent ({1})." -f $Record.Pid, $_.Exception.Message
    }
}

function Wait-WindowTitle {
    # Attend la premiere fenetre avec titre d'un processus, pas 100 ms.
    param([int]$ProcessId, [int]$TimeoutMs = 60000)
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
        $p = Get-Process -Id $ProcessId -ErrorAction SilentlyContinue
        if (-not $p) { return $null }
        if ($p.MainWindowHandle -ne 0 -and $p.MainWindowTitle -ne '') {
            return [int]$sw.ElapsedMilliseconds
        }
        Start-Sleep -Milliseconds 100
    }
    return $null
}

function ConvertTo-CsvLine {
    param([array]$Values)
    ($Values | ForEach-Object {
        $s = if ($null -eq $_) { '' } else { [string]$_ }
        if ($s -match '[",\r\n]') { '"{0}"' -f $s.Replace('"', '""') } else { $s }
    }) -join ','
}

function Write-CsvHeader {
    param([string]$Path, [string[]]$Columns)
    if (-not (Test-Path -LiteralPath $Path)) {
        [System.IO.File]::WriteAllText($Path, (ConvertTo-CsvLine $Columns) + [Environment]::NewLine)
    }
}

function Add-CsvRow {
    param([string]$Path, [array]$Values)
    [System.IO.File]::AppendAllText($Path, (ConvertTo-CsvLine $Values) + [Environment]::NewLine)
}

function Get-RunningTargets {
    # PID des applications cibles presentes AVANT le passage (garde-fou).
    param([string[]]$Names = @('svlight', 'Code', 'msedgewebview2', 'node'))
    Get-Process -Name $Names -ErrorAction SilentlyContinue |
        Select-Object Id, ProcessName, StartTime
}

function Test-GuardIntact {
    # Verifie que tous les processus presents avant le passage sont toujours vivants.
    param([array]$Guard)
    $incidents = @()
    foreach ($g in $Guard) {
        $p = Get-Process -Id $g.Id -ErrorAction SilentlyContinue
        if (-not $p -or $p.StartTime -ne $g.StartTime) {
            $incidents += "PID {0} ({1}) present avant le passage a disparu ou a ete remplace." -f $g.Id, $g.ProcessName
        }
    }
    return $incidents
}
