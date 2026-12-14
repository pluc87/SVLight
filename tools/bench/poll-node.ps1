# Sonde de diagnostic : journalise les processus suspects (node, codex, cmd,
# powershell) avec leur ligne de commande, toutes les 200 ms, plus un
# heartbeat toutes les 5 s. Utilise par run-passage.ps1 -DebugSim.
param(
    [Parameter(Mandatory)][string]$OutFile,
    [Parameter(Mandatory)][int]$RootPid,
    [int]$DurationSec = 90
)
function Write-Log($line) {
    try { [System.IO.File]::AppendAllText($OutFile, $line + "`n") } catch {}
}
Write-Log ('{"heartbeat":"start","root":' + $RootPid + '}')
$sw = [System.Diagnostics.Stopwatch]::StartNew()
$seen = @{}
$lastBeat = [DateTime]::UtcNow
while ($sw.Elapsed.TotalSeconds -lt $DurationSec) {
    try {
        $rows = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
            Where-Object { $_.Name -match 'node|codex|cmd\.exe|powershell|pwsh' } |
            Select-Object ProcessId, ParentProcessId, Name, CreationDate, CommandLine
        foreach ($r in $rows) {
            $key = "$($r.ProcessId)|$($r.CreationDate)"
            if (-not $seen.ContainsKey($key)) {
                $seen[$key] = $true
                Write-Log ((ConvertTo-Json $r -Compress))
            }
        }
        if ((([DateTime]::UtcNow) - $lastBeat).TotalSeconds -ge 5) {
            $lastBeat = [DateTime]::UtcNow
            Write-Log ('{"heartbeat":"alive","t":' + [int]$sw.Elapsed.TotalSeconds + '}')
        }
    } catch { Write-Log ('{"error":"' + $_.Exception.Message + '"}') }
    Start-Sleep -Milliseconds 200
}
Write-Log ('{"heartbeat":"end"}')
