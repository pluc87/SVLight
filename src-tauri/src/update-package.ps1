# Embedded at build time. Values arrive via the host environment, never as commands.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$env:PSModulePath = Join-Path $PSHOME 'Modules'
$path = $env:SVU_FILE
$limit = 128MB
if ($env:SVU_MODE -eq 'check') {
    Add-Type -AssemblyName System.Net.Http
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.AllowAutoRedirect = $false
    $client = [Net.Http.HttpClient]::new($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(15)
    $client.DefaultRequestHeaders.UserAgent.ParseAdd('SVLight-Updater/1')
    $client.MaxResponseContentBufferSize = 128
    $origin = $env:SVU_BASE.TrimEnd('/')
    $version = $client.GetStringAsync("$origin/version.txt").GetAwaiter().GetResult().Trim()
    if ($version -notmatch '\A(0|[1-9][0-9]{0,4})(\.(0|[1-9][0-9]{0,4})){2}\z') { throw 'version' }
    if ([version]$version -le [version]$env:SVU_CURRENT -or $version -eq $env:SVU_LATER) { exit 0 }
    $response = $client.GetAsync("$origin/$version/svlight.exe",[Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
    if (-not $response.IsSuccessStatusCode -or $response.Content.Headers.ContentLength -gt $limit) { throw 'download' }
    $stream = $response.Content.ReadAsStreamAsync().GetAwaiter().GetResult()
    $output = [IO.File]::Open($path,'CreateNew','Write','None')
    try {
        $buf = [byte[]]::new(65536)
        while (($n = $stream.Read($buf,0,$buf.Length)) -gt 0) {
            if ($output.Length + $n -gt $limit) { throw 'size' }
            $output.Write($buf,0,$n)
        }
        $output.Flush($true)
    } finally { $output.Dispose(); $stream.Dispose(); $client.Dispose() }
}
$file = [IO.File]::Open($path,'Open','Read','Read')
try {
    if ($file.Length -gt $limit) { throw 'size' }
    $signature = Get-AuthenticodeSignature -LiteralPath $path
    if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or -not $signature.TimeStamperCertificate) { throw 'signature' }
    $sha = [Security.Cryptography.SHA256]::Create()
    $signer = [BitConverter]::ToString($sha.ComputeHash($signature.SignerCertificate.RawData)).Replace('-','')
    if ($signer -ine $env:SVU_PIN) { throw 'publisher' }
    $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($path)
    if ($info.ProductName -cne 'SVLight' -or ($version -and $version -cne $info.ProductVersion)) { throw 'product' }
    $reader = [IO.BinaryReader]::new($file)
    $file.Position = 60
    $file.Position = $reader.ReadUInt32()
    if ($reader.ReadUInt32() -ne 0x4550 -or $reader.ReadUInt16() -ne 0x8664) { throw 'architecture' }
    $file.Position = 0
    $digest = [BitConverter]::ToString($sha.ComputeHash($file)).Replace('-','')
    [Console]::WriteLine($info.ProductVersion + ' ' + $digest)
} finally { $file.Dispose() }
