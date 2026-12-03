#requires -Version 7.0
# Delivers the committed source of this worktree to the guest, runs guest.ps1 -Action Once there and
# collects evidence that names that commit and archive. Nothing already present on the guest is tested.
[CmdletBinding()]
param(
    [string]$AcceptanceScript, # A tracked file, relative to the worktree.
    [string]$GuestDeps,
    [string]$GuestWheelhouse,
    [switch]$KeepGuest,        # Leave the guest copy and its private state for inspection.
    [string]$BrokerRoot = 'J:\class-assistant\worktrees\web-pr03b-sessions'
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path -LiteralPath "$PSScriptRoot\..\..").Path
$dirty = @(git -C $root status --porcelain)
if ($LASTEXITCODE -or $dirty.Count) { throw 'Commit the source first. Evidence must name one commit.' }
$commit = (git -C $root rev-parse HEAD).Trim()
if ($AcceptanceScript) {
    git -C $root cat-file -e "${commit}:$($AcceptanceScript.Replace('\','/'))"
    if ($LASTEXITCODE) { throw 'AcceptanceScript must be a tracked path relative to the worktree' }
}
$tag = 'int3-' + [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssZ') + '-' + [Guid]::NewGuid().ToString('N').Substring(0,8)
$base = Join-Path $BrokerRoot 'work\pr03b\vmware-broker'
$submit = Join-Path $BrokerRoot 'tools\pr03b\vmware\submit.ps1'
$transfer = Join-Path $base $tag
$null = New-Item -ItemType Directory -Path $transfer
git -C $root archive --format=zip -o "$transfer\source.zip" $commit
if ($LASTEXITCODE) { throw 'Could not archive the source' }
$payload = @{
    Tag = $tag; Commit = $commit; Keep = [bool]$KeepGuest; Acceptance = $AcceptanceScript
    Sha256 = (Get-FileHash -LiteralPath "$transfer\source.zip").Hash.ToLowerInvariant(); Arguments = @{ Action = 'Once' }
}
if ($GuestDeps) { $payload.Arguments.Deps = $GuestDeps }
if ($GuestWheelhouse) { $payload.Arguments.Wheelhouse = $GuestWheelhouse }
$encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($payload | ConvertTo-Json -Compress)))
$script = Join-Path $base "scripts\$tag.ps1"
$guest = @'
$ErrorActionPreference = 'Stop'
$job = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__ARGUMENTS__')) | ConvertFrom-Json
$machine = Get-CimInstance Win32_ComputerSystem
if ($machine.Manufacturer -notmatch 'VMware' -and $machine.Model -notmatch 'VMware') { throw 'VMware TEST required' }
if (!(Test-Path -LiteralPath 'J:\') -and (Test-Path -LiteralPath 'C:\j')) {
    & subst.exe J: C:\j
    if ($LASTEXITCODE) { throw 'TEST guest workspace mapping failed' }
}
$root = "J:\class-assistant\worktrees\$($job.Tag)"
if (Test-Path -LiteralPath $root) { throw 'Existing guest copy' }
$null = New-Item -ItemType Directory -Path $root
$archive = "$root.zip"
try {
    Copy-Item -LiteralPath "\\vmware-host\Shared Folders\pr03b-src\work\pr03b\vmware-broker\$($job.Tag)\source.zip" -Destination $archive
    if ((Get-FileHash -LiteralPath $archive).Hash.ToLowerInvariant() -ne $job.Sha256) { throw 'Source archive SHA-256 mismatch' }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory($archive, $root)
} finally {
    Remove-Item -LiteralPath $archive -ErrorAction SilentlyContinue
}
@{ commit = $job.Commit; archive_sha256 = $job.Sha256 } | ConvertTo-Json | Set-Content -LiteralPath "$root\INT3-SOURCE.json" -Encoding Ascii
# The TEST guest runs no script files by default. Only this child process may, and only the delivered copy.
$guest = @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',"$root\tools\int3\guest.ps1")
$params = @()
foreach ($property in $job.Arguments.PSObject.Properties) { $params += "-$($property.Name)", $property.Value }
if ($job.Acceptance) { $params += '-AcceptanceScript', (Join-Path $root $job.Acceptance) }
$env:INT3_JOB_ID = $job.Tag
$code = 1
try {
    & powershell.exe @guest @params
    $code = $LASTEXITCODE
} finally {
    $artifact = "$root\outputs\int3\$($job.Tag)\evidence.zip"
    if (Test-Path -LiteralPath $artifact -PathType Leaf) {
        if (@(& subst.exe) -contains 'J:\: => C:\j') { $artifact = Join-Path 'C:\j' $artifact.Substring(3) }
        Write-Output "INT3-EVIDENCE=$artifact"
    }
    if (!$job.Keep) {
        # Only this run's own copy: its database, object stores and dependency copy.
        & powershell.exe @guest -Action Clean
        if ($LASTEXITCODE) {
            # It refuses while a process of the instance may still run. Deleting the files under it would hide that.
            Write-Output "INT3-CLEANUP-REFUSED=$root"
            if (!$code) { $code = 1 }
        } else {
            Remove-Item -LiteralPath "$root\work" -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
exit $code
'@
Set-Content -LiteralPath $script -Value $guest.Replace('__ARGUMENTS__',$encoded) -Encoding utf8BOM
& $submit -Id $tag -Script $script -TimeoutSeconds 3600 -TailLines 12
$testCode = $LASTEXITCODE
$record = Get-Content -Raw -LiteralPath (Join-Path $base "done\$tag.result.json") | ConvertFrom-Json
$lines = @(Get-Content -LiteralPath $record.Result.StdOutPath | Where-Object { $_ -cmatch '^INT3-EVIDENCE=' })
if ($lines.Count -ne 1) { throw "No completed evidence archive for $tag; see broker output" }
$artifact = $lines[0].Substring('INT3-EVIDENCE='.Length)
if (!$artifact.EndsWith("\outputs\int3\$tag\evidence.zip", [StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected evidence path' }
$copyId = "$tag-copy"
& $submit -Id $copyId -Kind copyFrom -GuestPath $artifact -TimeoutSeconds 120
if (!(Test-Path -LiteralPath (Join-Path $base "incoming\$copyId\evidence.zip"))) { throw 'Could not collect guest evidence' }
$output = Join-Path $root "outputs\int3\$tag"
New-Item -ItemType Directory -Path $output -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $base "incoming\$copyId\evidence.zip") -Destination $output
Expand-Archive -LiteralPath "$output\evidence.zip" -DestinationPath $output
$source = (Get-Content -Raw -LiteralPath "$output\results.json" | ConvertFrom-Json).source
if ($source.commit -ne $commit -or $source.archive_sha256 -ne $payload.Sha256) { throw 'Evidence names another source' }
Write-Output "evidence=$output commit=$commit exit=$testCode"
exit $testCode
