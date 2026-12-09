#requires -Version 7.0
<#
.SYNOPSIS
  Host-only race test for broker.status.json. Needs no VM and no credentials.

.DESCRIPTION
  Rewrites a throwaway status file as fast as the broker heartbeat code allows,
  while several separate pwsh processes read it the way submitters do. Passes
  only when:
    - broker.ps1 writes every status update through Write-BrokerStatus, and
      submit.ps1 reads it through Read-BrokerStatus;
    - no status write ever throws (a throw would leave the broker loop and
      stop the broker), including one made while a reader holds the file
      locked for longer than every retry;
    - no reader ever gets a missing, partial or invalid status after retries,
      neither Read-BrokerStatus nor a plain one-shot Get-Content read.

  It uses broker-status.ps1 from -ToolsDir. When that file is absent (the code
  before this test existed), it falls back to the old behaviour: Write-Json
  extracted from broker.ps1, and submit.ps1's single
  Get-Content | ConvertFrom-Json read. That fallback is how the test is shown
  to fail on the old code.

  It never touches work/pr03b/vmware-broker: everything lives in a fresh temp
  folder that is removed afterwards.

.EXAMPLE
  pwsh -NoProfile -File tools/pr03b/vmware/test-broker-status.ps1
#>
[CmdletBinding()]
param(
    [string]$ToolsDir = $PSScriptRoot,
    [ValidateRange(1, 120)][int]$Seconds = 8,
    [ValidateRange(2, 16)][int]$Readers = 4
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$brokerScript = Join-Path $ToolsDir 'broker.ps1'
$submitScript = Join-Path $ToolsDir 'submit.ps1'
$helper = Join-Path $ToolsDir 'broker-status.ps1'
$legacy = -not (Test-Path -LiteralPath $helper -PathType Leaf)
$problems = [Collections.Generic.List[string]]::new()

function Get-ScriptAst([string]$Path) {
    $tokens = $null; $errors = $null
    $ast = [Management.Automation.Language.Parser]::ParseFile($Path, [ref]$tokens, [ref]$errors)
    if ($errors) { throw "Cannot parse ${Path}: $($errors[0].Message)" }
    $ast
}

# 1. Static wiring: every status write in broker.ps1 and the status read in
#    submit.ps1 must go through the tolerant helpers.
$brokerAst = Get-ScriptAst $brokerScript
$statusWrites = @($brokerAst.FindAll({
            param($n)
            $n -is [Management.Automation.Language.CommandAst] -and
            @($n.CommandElements | Where-Object { $_ -is [Management.Automation.Language.VariableExpressionAst] -and $_.VariablePath.UserPath -eq 'statusFile' }).Count -gt 0
        }, $true))
if (-not $statusWrites) { $problems.Add('broker.ps1: no command writes $statusFile.') }
foreach ($call in $statusWrites) {
    if ($call.GetCommandName() -ne 'Write-BrokerStatus') {
        $problems.Add("broker.ps1 line $($call.Extent.StartLineNumber): status written with '$($call.GetCommandName())', not Write-BrokerStatus.")
    }
}
$submitAst = Get-ScriptAst $submitScript
$submitReads = @($submitAst.FindAll({ param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Read-BrokerStatus' }, $true))
if (-not $submitReads) { $problems.Add('submit.ps1: broker.status.json is not read through Read-BrokerStatus.') }

# 2. Dynamic race.
$root = Join-Path ([IO.Path]::GetTempPath()) ("broker-status-test-" + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $root
$statusPath = Join-Path $root 'broker.status.json'

if ($legacy) {
    $writeJson = @($brokerAst.FindAll({ param($n) $n -is [Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Write-Json' }, $true))
    if (-not $writeJson) { throw 'Neither broker-status.ps1 nor a Write-Json function in broker.ps1 was found.' }
    . ([scriptblock]::Create($writeJson[0].Extent.Text))
    $writeStatus = { param($Path, $Value) Write-Json $Path $Value }
    Write-Host 'Mode: legacy (no broker-status.ps1; using Write-Json from broker.ps1 and a single Get-Content read)'
} else {
    . $helper
    # Write-BrokerStatus reports a failure as a returned message and never throws.
    $writeStatus = { param($Path, $Value) Write-BrokerStatus $Path $Value }
    Write-Host 'Mode: current (broker-status.ps1)'
}

$started = [DateTime]::UtcNow
function New-Status([long]$Seq) {
    [ordered]@{ Pid = $PID; StartedUtc = $started.ToString('o'); HeartbeatUtc = [DateTime]::UtcNow.ToString('o'); Seq = $Seq; VmxPath = 'C:\test\vm.vmx'; Share = [ordered]@{ Name = 'pr03b-src'; Ready = $true; Detail = ('x' * 2000) }; Busy = $null }
}
$null = & $writeStatus $statusPath (New-Status 0)

# Deterministic case: a reader holds the file open with no sharing for longer
# than every retry. The write may be skipped, but it must not throw.
$lock = [IO.FileStream]::new($statusPath, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::None)
try {
    $lockedResult = try { $null = & $writeStatus $statusPath (New-Status -1); 'returned' } catch { "threw: $($_.Exception.Message)" }
} finally { $lock.Dispose() }
Write-Host "Write while the file is locked: $lockedResult"
if ($lockedResult -ne 'returned') { $problems.Add("A status write while a reader locked the file $lockedResult; the broker would have stopped.") }
if (@(Get-ChildItem -LiteralPath $root -Filter '*.tmp').Count) { $problems.Add('A failed status write left a temp file behind.') }

# Reader styles: 'helper' = Read-BrokerStatus (submit.ps1 after the fix);
# 'plain' = one Get-Content | ConvertFrom-Json with no retry, as submit.ps1
# did before the fix and as untracked callers such as
# work/pr11b-backend/invoke.ps1 still do. In current mode half the readers are
# plain, to show the new writer alone keeps such callers safe.
$readerBlock = {
    param([string]$StatusPath, [string]$HelperPath, [string]$Style, [DateTime]$UntilUtc)
    Set-StrictMode -Version Latest
    $ErrorActionPreference = 'Stop'
    if ($Style -eq 'helper') { . $HelperPath }
    $reads = 0; $failures = 0; $first = $null
    while ([DateTime]::UtcNow -lt $UntilUtc) {
        try {
            if ($Style -eq 'helper') {
                $s = Read-BrokerStatus $StatusPath
            } else {
                $s = Get-Content -LiteralPath $StatusPath -Raw | ConvertFrom-Json
            }
            if (-not $s -or -not $s.PSObject.Properties['Pid'] -or -not $s.PSObject.Properties['Seq']) { throw 'status has no Pid/Seq' }
            $reads++
        } catch {
            $failures++
            if (-not $first) { $first = $_.Exception.Message }
        }
    }
    [pscustomobject]@{ Style = $Style; Reads = $reads; Failures = $failures; First = $first }
}

$warmup = 6
$until = [DateTime]::UtcNow.AddSeconds($warmup + $Seconds)
$jobs = @(1..$Readers | ForEach-Object {
        $style = if ($legacy -or $_ % 2 -eq 0) { 'plain' } else { 'helper' }
        Start-Job -ScriptBlock $readerBlock -ArgumentList $statusPath, $helper, $style, $until
    })
try {
    $writes = 0; $skipped = 0; $escaped = 0; $firstEscape = $null; $seq = 0
    while ([DateTime]::UtcNow -lt $until) {
        $seq++
        try {
            $problem = & $writeStatus $statusPath (New-Status $seq)
            if ($problem) { $skipped++ } else { $writes++ }
        } catch {
            # In broker.ps1 this exception would leave the main loop and stop the broker.
            $escaped++
            if (-not $firstEscape) { $firstEscape = $_.Exception.Message }
        }
    }
    $results = @($jobs | Wait-Job | Receive-Job)
} finally {
    $jobs | Remove-Job -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}

$reads = ($results | Measure-Object Reads -Sum).Sum
$readFailures = ($results | Measure-Object Failures -Sum).Sum
Write-Host ("Writer: {0} writes, {1} reported (skipped) writes, {2} escaped exceptions{3}" -f $writes, $skipped, $escaped, $(if ($firstEscape) { " (first: $firstEscape)" } else { '' }))
foreach ($group in $results | Group-Object Style) {
    $r = ($group.Group | Measure-Object Reads -Sum).Sum; $f = ($group.Group | Measure-Object Failures -Sum).Sum
    $firstFailure = @($group.Group | Where-Object First | ForEach-Object First) | Select-Object -First 1
    Write-Host ("Readers ({0}): {1} processes, {2} good reads, {3} failed reads{4}" -f $group.Name, $group.Count, $r, $f, $(if ($firstFailure) { " (first: $firstFailure)" } else { '' }))
}
if ($escaped) { $problems.Add("A status write threw $escaped time(s); the broker would have stopped.") }
if ($readFailures) { $problems.Add("Readers got $readFailures missing, partial or invalid status read(s) after retries.") }
if (@($results | Where-Object Reads -lt 1).Count) { $problems.Add('Readers made too few reads for the test to mean anything.') }
if ($writes -lt 50) { $problems.Add("Only $writes status writes succeeded; the writer barely ran.") }

if ($problems.Count) {
    Write-Host 'FAIL' -ForegroundColor Red
    $problems | ForEach-Object { Write-Host "  - $_" -ForegroundColor Red }
    exit 1
}
Write-Host 'PASS' -ForegroundColor Green
