#requires -Version 7.0
# The source and optional acceptance program must already exist on the guest's local disk.
[CmdletBinding()]
param(
    [string]$GuestRoot = 'J:\class-assistant\worktrees\web-int3-runtime',
    [string]$GuestAcceptanceScript,
    [string]$GuestDeps,
    [string]$GuestWheelhouse,
    [string]$BrokerRoot = 'J:\class-assistant\worktrees\web-pr03b-sessions'
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath "$PSScriptRoot\..\..").Path
$tag = 'int3-' + [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssZ') + '-' + [Guid]::NewGuid().ToString('N').Substring(0,8)
$base = Join-Path $BrokerRoot 'work\pr03b\vmware-broker'
$submit = Join-Path $BrokerRoot 'tools\pr03b\vmware\submit.ps1'
$payload = @{ Root = $GuestRoot; Tag = $tag; Arguments = @{ Action = 'Once' } }
if ($GuestAcceptanceScript) { $payload.Arguments.AcceptanceScript = $GuestAcceptanceScript }
if ($GuestDeps) { $payload.Arguments.Deps = $GuestDeps }
if ($GuestWheelhouse) { $payload.Arguments.Wheelhouse = $GuestWheelhouse }
$encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($payload | ConvertTo-Json -Compress)))
$script = Join-Path $base "scripts\$tag.ps1"
$guest = @'
$ErrorActionPreference = 'Stop'
$job = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__ARGUMENTS__')) | ConvertFrom-Json
$machine = Get-CimInstance Win32_ComputerSystem
if ($machine.Manufacturer -notmatch 'VMware' -and $machine.Model -notmatch 'VMware') { throw 'VMware TEST required' }
if ($job.Root -match '^J:\\' -and !(Test-Path -LiteralPath 'J:\') -and (Test-Path -LiteralPath 'C:\j')) {
    & subst.exe J: C:\j
    if ($LASTEXITCODE) { throw 'TEST guest workspace mapping failed' }
}
$params = @{}
foreach ($property in $job.Arguments.PSObject.Properties) { $params[$property.Name] = $property.Value }
$env:INT3_JOB_ID = $job.Tag
& (Join-Path $job.Root 'tools\int3\guest.ps1') @params
$code = $LASTEXITCODE
$artifact = Join-Path $job.Root "outputs\int3\$($job.Tag)\evidence.zip"
if (Test-Path -LiteralPath $artifact -PathType Leaf) {
    if ($artifact -match '^J:\\' -and @(& subst.exe) -contains 'J:\: => C:\j') {
        $artifact = Join-Path 'C:\j' $artifact.Substring(3)
    }
    Write-Output "INT3-EVIDENCE=$artifact"
}
exit $code
'@
Set-Content -LiteralPath $script -Value $guest.Replace('__ARGUMENTS__',$encoded) -Encoding utf8BOM
& $submit -Id $tag -Script $script -TimeoutSeconds 3600 -TailLines 5
$testCode = $LASTEXITCODE
$record = Get-Content -Raw -LiteralPath (Join-Path $base "done\$tag.result.json") | ConvertFrom-Json
$lines = @(Get-Content -LiteralPath $record.Result.StdOutPath | Where-Object { $_ -cmatch '^INT3-EVIDENCE=' })
if ($lines.Count -ne 1) { throw "No completed evidence archive for $tag; see broker output" }
$artifact = $lines[0].Substring('INT3-EVIDENCE='.Length)
if (!$artifact.EndsWith("\outputs\int3\$tag\evidence.zip", [StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected evidence path' }
$copyId = "$tag-copy"
& $submit -Id $copyId -Kind copyFrom -GuestPath $artifact -TimeoutSeconds 120
if ($LASTEXITCODE) { throw 'Could not collect guest evidence' }
$output = Join-Path $root "outputs\int3\$tag"
New-Item -ItemType Directory -Path $output -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $base "incoming\$copyId\evidence.zip") -Destination $output
Write-Output "evidence=$output\evidence.zip exit=$testCode"
exit $testCode
