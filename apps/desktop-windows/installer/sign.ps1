[CmdletBinding()]
param(
    [Parameter(Mandatory)] [string] $Installer,
    [Parameter(Mandatory)] [ValidatePattern('^[a-fA-F0-9]{40}$')] [string] $CertificateThumbprint,
    [Parameter(Mandatory)] [Uri] $TimestampUrl
)
$ErrorActionPreference = 'Stop'
$path = (Resolve-Path -LiteralPath $Installer).Path
$tool = (Get-Command signtool.exe -ErrorAction Stop).Source
& $tool sign /s My /sha1 $CertificateThumbprint /fd SHA256 /tr $TimestampUrl.AbsoluteUri /td SHA256 $path
if ($LASTEXITCODE -ne 0) { throw 'Authenticode signing failed.' }
& $tool verify /pa /all /v $path
if ($LASTEXITCODE -ne 0) { throw 'Installer signature verification failed.' }
