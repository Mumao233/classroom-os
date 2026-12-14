#requires -Version 7
# Creates only an inert source bundle and script. Does not enqueue a broker job.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('Install','Resume','Audit','Backup','RestoreCheck')][string]$Action,
    [Parameter(Mandatory)][string]$BrokerRoot,
    [string]$ExpectedInstallation = '',
    [string]$ReviewedReport = '',
    [string]$ReviewedSha256 = '',
    [string]$InstallSourceSha256 = ''
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath "$PSScriptRoot/../../..").Path
$broker = (Resolve-Path -LiteralPath $BrokerRoot).Path
if ((Split-Path $broker -Leaf) -ne 'vmware-broker' -or
    -not (Test-Path -LiteralPath "$broker/scripts" -PathType Container)) { throw 'Existing broker required' }
$install = $Action -eq 'Install'
if ($Action -ne 'Resume' -and $InstallSourceSha256) { throw 'Install source pin is for Resume only' }
$binding = "id=$ExpectedInstallation"
if ($install) {
    if ($ExpectedInstallation -or $ReviewedSha256 -cnotmatch '^[0-9a-f]{64}$') { throw 'Missing historical evidence pin' }
    $raw = [IO.File]::ReadAllBytes((Resolve-Path -LiteralPath $ReviewedReport).Path)
    $hash = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($raw)).ToLowerInvariant()
    if ($hash -cne $ReviewedSha256) { throw 'Historical evidence digest changed' }
    $report = [Text.UTF8Encoding]::new($false, $true).GetString($raw)
    $line = [regex]::Matches($report,'(?m)^\| 合计 \| (\d+) \| (\d+) \| (\d+) \| ([\d,]+) \|\r?$')
    if ($line.Count -ne 1 -or $report -notmatch '目录总价和应付金额均显示 0' -or
        $report -notmatch 'qwen-audio-3\.1-asr-flash-streaming') { throw 'Review aggregate or disposition changed' }
    $fields = $line[0].Groups
    $aggregate = [ordered]@{
        source = $hash
        requests = [int64]$fields[1].Value
        inputs = [int64]$fields[2].Value
        outputs = [int64]$fields[3].Value
        estimate = [int64]$fields[4].Value.Replace(',','')
        paid = 0
    }
} elseif ($Action -eq 'Resume') {
    if ($ExpectedInstallation -or $ReviewedReport -or $ReviewedSha256 -or
        $InstallSourceSha256 -cnotmatch '\A[0-9a-f]{64}\z') { throw 'Only the original installation source pin is allowed' }
    $binding = "source=$InstallSourceSha256"
} elseif ($ExpectedInstallation -cnotmatch '\A[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z' -or
    $ReviewedReport -or $ReviewedSha256) { throw 'Supply the installation ID from the independent archived first receipt' }

$id = 'ledger-' + [guid]::NewGuid().ToString('N').Substring(0,16)
$dir = Join-Path $broker $id
$null = New-Item -ItemType Directory -Path $dir
$script = Join-Path $broker "scripts/$id.ps1"
$archive = Join-Path $dir 'source.zip'
$backend = Join-Path $repo 'web/backend'
$bundle = [IO.Compression.ZipFile]::Open($archive, 'Create')
try {
    $files = @("$PSScriptRoot/guest.py", "$backend/alembic.ini", "$backend/migrations/env.py")
    $files += Get-ChildItem -LiteralPath "$backend/migrations/versions" -File |
        Where-Object { $_.Extension -in '.py','.sql' } | Select-Object -ExpandProperty FullName
    foreach ($name in 'billing_schema','billing_integration','development_budget','development_history') {
        $files += "$backend/classroom_web/infrastructure/$name.sql"
    }
    foreach ($item in $files) {
        $file = Get-Item -LiteralPath $item
        if ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Unexpected linked source' }
        $path = [IO.Path]::GetRelativePath($repo, $file.FullName).Replace('\','/')
        if ($path.StartsWith('..')) { throw 'Source outside checkout' }
        $null = [IO.Compression.ZipFileExtensions]::CreateEntryFromFile($bundle, $file.FullName, $path)
    }
    if ($install) {
        $entry = $bundle.CreateEntry('aggregate.json')
        $stream = [IO.StreamWriter]::new($entry.Open(), [Text.UTF8Encoding]::new($false))
        try { $stream.Write(($aggregate | ConvertTo-Json -Compress)) } finally { $stream.Dispose() }
    }
} finally { $bundle.Dispose() }
$sha = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
$body = [IO.File]::ReadAllText("$PSScriptRoot/guest.in.ps1").Replace('__RUN__',$id).Replace('__SHA__',$sha).
    Replace('__ACTION__',$Action.ToLowerInvariant()).Replace('__BINDING__',$binding)
$writer = [IO.StreamWriter]::new([IO.File]::Open($script, 'CreateNew', 'Write'), [Text.UTF8Encoding]::new($true))
try { $writer.Write($body) } finally { $writer.Dispose() }
[pscustomobject]@{
    Id = $id
    Script = $script
    GuestEvidence = "C:\j\class-assistant\worktrees\$id\evidence.zip"
    SourceSha256 = $sha
    ScriptSha256 = (Get-FileHash -LiteralPath $script -Algorithm SHA256).Hash.ToLowerInvariant()
}
