#requires -Version 7
[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $Path,
    [Parameter(Mandatory)] [ValidatePattern('\A[0-9a-fA-F]{64}\z')] [string] $ExpectedSha256,
    [Parameter(Mandatory)] [ValidatePattern('\A[0-9a-fA-F]{64}\z')] [string[]] $PublisherCertificateSha256
)

$ErrorActionPreference = 'Stop'
$package = Get-Item -LiteralPath $Path
if ($package.PSIsContainer -or $package.Extension -ine '.exe') {
    throw 'Choisissez un installateur Windows SVLight au format .exe.'
}

# Read sharing keeps the checked file stable during the two checks.
$file = [System.IO.File]::Open($package.FullName, 'Open', 'Read', 'Read')
try {
    $hash = (Get-FileHash -InputStream $file -Algorithm SHA256).Hash
    if ($hash -ine $ExpectedSha256) {
        throw "L'empreinte SHA-256 du paquet ne correspond pas à la valeur attendue."
    }

    $signature = Get-AuthenticodeSignature -LiteralPath $package.FullName
    if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or
        $null -eq $signature.SignerCertificate) {
        throw "Signature Authenticode invalide ou absente ($($signature.Status))."
    }
    if ($null -eq $signature.TimeStamperCertificate) {
        throw "L'horodatage Authenticode est absent."
    }

    $sha256 = [System.Security.Cryptography.SHA256]::Create()
    try {
        $signer = [BitConverter]::ToString($sha256.ComputeHash($signature.SignerCertificate.RawData)).Replace('-', '')
    } finally {
        $sha256.Dispose()
    }
    if ($signer -notin $PublisherCertificateSha256) {
        throw 'Le certificat de signature ne figure pas parmi les certificats SVLight approuvés.'
    }
    [pscustomobject]@{ Path = $package.FullName; Sha256 = $hash; PublisherCertificateSha256 = $signer }
} finally {
    $file.Dispose()
}
