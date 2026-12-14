$ErrorActionPreference = 'Stop'

$project = Split-Path -Parent $PSScriptRoot
$release = Join-Path $project 'src-tauri\target\release\svlight.exe'
$cache = Join-Path $project '.vslight-state\desktop-launches'
$snapshotName = '^svlight-[a-f0-9]{64}\.exe$'

try {
    [IO.Directory]::CreateDirectory($cache) | Out-Null
    $target = $null
    try {
        # A running copy must not lock Cargo's output. Holding the source open
        # for reading also prevents the linker from replacing it mid-copy.
        $source = [IO.File]::Open($release, 'Open', 'Read', 'Read')
        try {
            if ($source.ReadByte() -ne 77 -or $source.ReadByte() -ne 90) {
                throw 'Le build Windows de SVLight est illisible.'
            }
            $source.Position = 0
            $digest = [Security.Cryptography.SHA256]::Create()
            try {
                $hash = [BitConverter]::ToString($digest.ComputeHash($source)).Replace('-', '').ToLowerInvariant()
            } finally { $digest.Dispose() }
            $snapshot = Join-Path $cache "svlight-$hash.exe"
            if (!(Test-Path -LiteralPath $snapshot -PathType Leaf)) {
                $temporary = Join-Path $cache ([guid]::NewGuid().ToString('N') + '.tmp')
                try {
                    $copy = [IO.File]::Open($temporary, 'CreateNew', 'Write', 'None')
                    try {
                        $source.Position = 0
                        $source.CopyTo($copy)
                    } finally { $copy.Dispose() }
                    try { [IO.File]::Move($temporary, $snapshot) }
                    catch [IO.IOException] {
                        if (!(Test-Path -LiteralPath $snapshot -PathType Leaf)) { throw }
                    }
                } finally {
                    if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
                }
            }
            $target = $snapshot
        } finally { $source.Dispose() }
    } catch {
        # The release can be temporarily unavailable while a build is running.
        $target = Get-ChildItem -LiteralPath $cache -File |
            Where-Object Name -Match $snapshotName |
            Sort-Object LastWriteTimeUtc -Descending |
            Select-Object -First 1 -ExpandProperty FullName
        if (!$target) { throw }
    }

    try { [IO.File]::SetLastWriteTimeUtc($target, [DateTime]::UtcNow) }
    catch [IO.IOException] { }
    Start-Process -FilePath $target -WorkingDirectory $project

    $expiry = [DateTime]::UtcNow.AddDays(-2)
    Get-ChildItem -LiteralPath $cache -File | Where-Object {
        $_.Name -match $snapshotName -and $_.LastWriteTimeUtc -lt $expiry -and
            !(Get-Process -Name $_.BaseName -ErrorAction SilentlyContinue)
    } | ForEach-Object { Remove-Item -LiteralPath $_.FullName -ErrorAction SilentlyContinue }
} catch {
    Add-Type -AssemblyName System.Windows.Forms
    [Windows.Forms.MessageBox]::Show($_.Exception.Message, 'SVLight') | Out-Null
    exit 1
}
