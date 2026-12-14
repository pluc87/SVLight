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
    # GitHub resolves latest to a tag and then to a short-lived asset URL.
    function Get-Asset([string]$name) {
        $url = [uri]"$origin/$name"
        for ($i=0; $i -lt 4; $i++) {
            $r = $client.GetAsync($url,[Net.Http.HttpCompletionOption]::ResponseHeadersRead).GetAwaiter().GetResult()
            if ([int]$r.StatusCode -eq 200) { return $r }
            try {
                if ([int]$r.StatusCode -notin 301,302,303,307,308 -or !$r.Headers.Location) { throw 'download' }
                $url = [uri]::new($url,$r.Headers.Location)
                if ($url.Scheme -ne 'https' -or $url.UserInfo -or !$url.IsDefaultPort -or
                    $origin -cne 'https://github.com/pluc87/SVLight/releases/latest/download' -or
                    $url.Host -notin 'github.com','release-assets.githubusercontent.com','objects.githubusercontent.com') { throw 'redirect' }
            } finally { $r.Dispose() }
        }
        throw 'redirect limit'
    }
    $meta = Get-Asset 'version.txt'
    try {
        $meta.Content.LoadIntoBufferAsync(128).GetAwaiter().GetResult() | Out-Null
        $version = $meta.Content.ReadAsStringAsync().GetAwaiter().GetResult().Trim()
    } finally { $meta.Dispose() }
    if ($version -notmatch '\A(0|[1-9][0-9]{0,4})(\.(0|[1-9][0-9]{0,4})){2}\z') { throw 'version' }
    if ([version]$version -le [version]$env:SVU_CURRENT -or $version -eq $env:SVU_LATER) { exit 0 }
    $response = Get-Asset 'svlight.exe'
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
    # The last 384 bytes are an RSA-3072 signature over the entire PE payload.
    $remaining = $file.Length - 384
    if ($remaining -le 0) { throw 'size' }
    $sha = [Security.Cryptography.SHA256]::Create()
    $buf = [byte[]]::new(65536)
    while ($remaining -gt 0) {
        $n = $file.Read($buf,0,[Math]::Min([long]$buf.Length,$remaining))
        if (!$n) { throw 'truncated' }
        $null = $sha.TransformBlock($buf,0,$n,$buf,0)
        $remaining -= $n
    }
    $null = $sha.TransformFinalBlock($buf,0,0)
    $signature = [byte[]]::new(384)
    if ($file.Read($signature,0,384) -ne 384) { throw 'signature' }
    $params = [Security.Cryptography.RSAParameters]::new()
    $params.Modulus = [Convert]::FromBase64String($env:SVU_KEY)
    $params.Exponent = [byte[]](1,0,1)
    $rsa = [Security.Cryptography.RSA]::Create()
    $rsa.ImportParameters($params)
    if (!$rsa.VerifyHash($sha.Hash,$signature,[Security.Cryptography.HashAlgorithmName]::SHA256,[Security.Cryptography.RSASignaturePadding]::Pkcs1)) { throw 'signature' }
    $sha.Initialize()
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
