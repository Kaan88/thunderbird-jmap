# Stage a mach package ZIP. Pass the maintainer's MAR script for release assets,
# or use -ZipOnly for a local test ZIP without the GitHub update policy.
[CmdletBinding(DefaultParameterSetName = 'Release')]
param(
    [Parameter(Mandatory)]
    [string]$Package,

    [Parameter(Mandatory)]
    [string]$OutputDirectory,

    [Parameter(Mandatory, ParameterSetName = 'Release')]
    [string]$MakeMar,

    [Parameter(Mandatory, ParameterSetName = 'Local')]
    [switch]$ZipOnly
)

$ErrorActionPreference = 'Stop'
$repo = 'Kaan88/thunderbird-jmap'
$packagePath = (Resolve-Path -LiteralPath $Package).Path
$outputPath = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
if (Test-Path -LiteralPath $outputPath) {
    throw "Output directory already exists: $outputPath"
}
if (!$ZipOnly) {
    $makeMarPath = (Resolve-Path -LiteralPath $MakeMar).Path
    $bash = 'C:\mozilla-build\msys2\usr\bin\bash.exe'
    $cygpath = 'C:\mozilla-build\msys2\usr\bin\cygpath.exe'
}

New-Item -ItemType Directory -Path $outputPath | Out-Null
$stage = Join-Path $outputPath '.stage'
New-Item -ItemType Directory -Path $stage | Out-Null
try {
    Expand-Archive -LiteralPath $packagePath -DestinationPath $stage
    $app = Join-Path $stage 'thunderbird'
    $ini = Get-Content -LiteralPath (Join-Path $app 'application.ini')
    $buildId = ($ini | Select-String '^BuildID=(\d{14})$').Matches.Groups[1].Value
    $version = ($ini | Select-String '^Version=(\d[\da-zA-Z.]+)$').Matches.Groups[1].Value
    if (!$version -or !$buildId) {
        throw 'The packaged application.ini must contain a Thunderbird version and build ID.'
    }
    $tag = "v$version-$buildId"
    $base = "thunderbird-jmap-$version-$buildId-win64"
    $distribution = Join-Path $app 'distribution'
    $utf8 = New-Object Text.UTF8Encoding $false

    # Thunderbird installs distribution\extensions into profiles on first run.
    $xpi = & (Join-Path $PSScriptRoot '..\ai-assistant\build.ps1')
    $extensions = Join-Path $distribution 'extensions'
    New-Item -ItemType Directory -Force $extensions | Out-Null
    Copy-Item -LiteralPath $xpi -Destination (Join-Path $extensions 'ai-assistant@thunderbird-jmap.xpi')

    if (!$ZipOnly) {
        $policies = @{
            policies = @{ AppUpdateURL = "https://github.com/$repo/releases/latest/download/update.xml" }
        } | ConvertTo-Json -Depth 4
        [IO.File]::WriteAllText((Join-Path $distribution 'policies.json'), $policies, $utf8)
    }

    Compress-Archive -LiteralPath $app -DestinationPath (Join-Path $outputPath "$base.zip")
    if (!$ZipOnly) {
        $mar = Join-Path $outputPath "$base.complete.mar"
        $env:MOZILLABUILD = 'C:\mozilla-build\'
        & $bash -l (& $cygpath -u $makeMarPath) (& $cygpath -u $app) (& $cygpath -u $mar)
        if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $mar)) {
            throw 'The MAR script failed to produce the signed update.'
        }

        $hash = (Get-FileHash -Algorithm SHA512 -LiteralPath $mar).Hash.ToLowerInvariant()
        $size = (Get-Item -LiteralPath $mar).Length
        $url = "https://github.com/$repo/releases/download/$tag/$base.complete.mar"
        $xml = @"
<?xml version="1.0" encoding="UTF-8"?>
<updates>
  <update type="minor" displayVersion="$version" appVersion="$version" platformVersion="$version" buildID="$buildId" detailsURL="https://github.com/$repo/releases/tag/$tag">
    <patch type="complete" URL="$url" hashFunction="sha512" hashValue="$hash" size="$size"/>
  </update>
</updates>
"@
        [IO.File]::WriteAllText((Join-Path $outputPath 'update.xml'), $xml, $utf8)
    }

    "tag=$tag"
    Get-ChildItem -LiteralPath $outputPath -File | Select-Object Name, Length
} finally {
    Remove-Item -LiteralPath $stage -Recurse -Force
}
