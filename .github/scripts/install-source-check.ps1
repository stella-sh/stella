param(
    [Parameter(Mandatory)] [string] $Root,
    [Parameter(Mandatory)] [string] $Guide,
    [Parameter(Mandatory, ValueFromRemainingArguments)] [string[]] $Urls
)
$ErrorActionPreference = 'Stop'

$handoff = Join-Path $Root 'download-source'
if (-not (Test-Path -LiteralPath $handoff)) {
    Write-Host "::error::the launcher didn't hand over its download address ($handoff is missing)"
    exit 1
}
$lines = @(Get-Content -LiteralPath $handoff | Where-Object { $_.Trim() })
Write-Host "download-source:"
$lines | ForEach-Object { Write-Host "  $_" }
$missing = @($Urls | Where-Object { $lines -notcontains $_ })
$extra = @($lines | Where-Object { $Urls -notcontains $_ })
if ($missing.Count -or $extra.Count) {
    Write-Host "::error::download-source should list exactly the download's addresses (missing: $($missing -join ', '); extra: $($extra -join ', '))"
    exit 1
}

$state = Join-Path $Root (Join-Path 'stella-home' (Join-Path 'state' 'install-source.json'))
if (-not (Test-Path -LiteralPath $state)) {
    Write-Host "::error::Stella didn't record where it was installed from ($state is missing)"
    exit 1
}
$source = Get-Content -LiteralPath $state -Raw | ConvertFrom-Json
Write-Host "install-source.json: guideId=$($source.guideId) title=$($source.guide.title)"
if ($source.guideId -ne $Guide) {
    Write-Host "::error::Stella named guide '$($source.guideId)', expected '$Guide'"
    exit 1
}
Write-Host "install source handed over: $Guide"
