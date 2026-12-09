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

  A plain reader may be refused with a sharing violation for a moment while
  the writer's rename handle closes; that is contention, counted separately
  and allowed. A missing file, unparsable JSON or a status without Pid is a
  failure.

  It never touches work/pr03b/vmware-broker: everything lives in a fresh
  folder under this worktree's work/pr03b/broker-status-test that is removed
  afterwards.

.EXAMPLE
  pwsh -NoProfile -File tools/pr03b/vmware/test-broker-status.ps1
.EXAMPLE
  # Show the failure on the old code: point -ToolsDir at a folder holding
  # broker.ps1 and submit.ps1 from main.
  pwsh -NoProfile -File tools/pr03b/vmware/test-broker-status.ps1 -ToolsDir <folder>
#>
[CmdletBinding()]
param(
    [string]$ToolsDir = $PSScriptRoot,
    [ValidateRange(1, 120)][int]$Seconds = 8,
    [ValidateRange(2, 16)][int]$Readers = 4
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ToolsDir = (Resolve-Path -LiteralPath $ToolsDir).ProviderPath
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
# The wrapper must also be called where the broker publishes status: the
# heartbeat and the Busy update inside the polling loop, and StoppedUtc in the
# loop's finally block.
$updateCalls = @($brokerAst.FindAll({ param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Update-Status' }, $true))
function Test-InsideAst($Node, [scriptblock]$Predicate) {
    for ($p = $Node.Parent; $p; $p = $p.Parent) { if (& $Predicate $p $Node) { return $true } }
    $false
}
$loopUpdates = @($updateCalls | Where-Object { Test-InsideAst $_ { param($p) $p -is [Management.Automation.Language.WhileStatementAst] } })
$finallyUpdates = @($updateCalls | Where-Object {
        $call = $_
        Test-InsideAst $call { param($p) $p -is [Management.Automation.Language.TryStatementAst] -and $p.Finally -and $p.Finally.Extent.StartOffset -le $call.Extent.StartOffset -and $call.Extent.EndOffset -le $p.Finally.Extent.EndOffset }
    })
if ($loopUpdates.Count -lt 2) { $problems.Add("broker.ps1: expected the heartbeat and Busy status updates (Update-Status) in the polling loop, found $($loopUpdates.Count).") }
if ($finallyUpdates.Count -lt 1) { $problems.Add('broker.ps1: the StoppedUtc status update (Update-Status) is missing from the finally block.') }
$submitAst = Get-ScriptAst $submitScript
$submitReads = @($submitAst.FindAll({ param($n) $n -is [Management.Automation.Language.CommandAst] -and $n.GetCommandName() -eq 'Read-BrokerStatus' }, $true))
if (-not $submitReads) { $problems.Add('submit.ps1: broker.status.json is not read through Read-BrokerStatus.') }

# 2. Dynamic race.
$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..\..')).ProviderPath
$root = Join-Path $repo ('work\pr03b\broker-status-test\' + [guid]::NewGuid().ToString('N'))
$null = New-Item -ItemType Directory -Path $root
$signals = Join-Path $root 'signals'
$null = New-Item -ItemType Directory -Path $signals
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
if (-not $legacy) {
    # Relative paths resolve against the PowerShell location, as Get-Content did.
    Push-Location -LiteralPath $root
    try {
        $relative = try { $null = Write-BrokerStatus 'broker.status.json' (New-Status -2); [long](Read-BrokerStatus 'broker.status.json').Seq } catch { "threw: $($_.Exception.Message)" }
    } finally { Pop-Location }
    Write-Host "Relative-path write and read: Seq=$relative"
    if ($relative -ne -2) { $problems.Add("Relative status paths are not resolved against the PowerShell location (got $relative).") }
}
if ($lockedResult -ne 'returned') { $problems.Add("A status write while a reader locked the file $lockedResult; the broker would have stopped.") }
if (@(Get-ChildItem -LiteralPath $root -Filter '*.tmp').Count) { $problems.Add('A failed status write left a temp file behind.') }

# Reader styles: 'helper' = Read-BrokerStatus (submit.ps1 after the fix);
# 'plain' = one Get-Content | ConvertFrom-Json with no retry, as submit.ps1
# did before the fix and as untracked callers such as
# work/pr11b-backend/invoke.ps1 still do. In current mode half the readers are
# plain, to show the new writer alone keeps such callers safe.
$readerBlock = {
    param([string]$StatusPath, [string]$HelperPath, [string]$Style, [string]$SignalDir, [int]$Index)
    Set-StrictMode -Version Latest
    $ErrorActionPreference = 'Stop'
    if ($Style -eq 'helper') { . $HelperPath }
    # Ready barrier: report ready, then wait for the shared deadline.
    New-Item -ItemType File -Path (Join-Path $SignalDir "ready-$Index") | Out-Null
    $go = Join-Path $SignalDir 'go'
    $waitUntil = [DateTime]::UtcNow.AddMinutes(2)
    while (-not (Test-Path -LiteralPath $go)) {
        if ([DateTime]::UtcNow -gt $waitUntil) { return [pscustomobject]@{ Style = $Style; Reads = 0; Failures = 1; Contention = 0; First = 'no go signal' } }
        Start-Sleep -Milliseconds 20
    }
    $untilUtc = [DateTime]::new([long](Get-Content -LiteralPath $go -Raw), [DateTimeKind]::Utc)
    $reads = 0; $failures = 0; $contention = 0; $first = $null
    while ([DateTime]::UtcNow -lt $untilUtc) {
        try {
            if ($Style -eq 'helper') {
                $s = Read-BrokerStatus $StatusPath
            } else {
                $s = Get-Content -LiteralPath $StatusPath -Raw | ConvertFrom-Json
            }
            if (-not $s -or -not $s.PSObject.Properties['Pid'] -or -not $s.PSObject.Properties['Seq']) { throw 'status has no Pid/Seq' }
            $reads++
        } catch {
            $e = $_.Exception
            while ($e.InnerException -and $e -isnot [IO.IOException]) { $e = $e.InnerException }
            # 0x80070020 sharing violation / 0x80070021 lock violation: the file is
            # there and whole, just busy. Only plain readers can hit it.
            if ($Style -eq 'plain' -and $e -is [IO.IOException] -and $e -isnot [IO.FileNotFoundException] -and ($e.HResult -band 0xFFFF) -in 0x20, 0x21) {
                $contention++
            } else {
                $failures++
                if (-not $first) { $first = $_.Exception.Message }
            }
        }
    }
    [pscustomobject]@{ Style = $Style; Reads = $reads; Failures = $failures; Contention = $contention; First = $first }
}

$jobs = @(1..$Readers | ForEach-Object {
        $style = if ($legacy -or $_ % 2 -eq 0) { 'plain' } else { 'helper' }
        Start-Job -ScriptBlock $readerBlock -ArgumentList $statusPath, $helper, $style, $signals, $_
    })
try {
    $readyUntil = [DateTime]::UtcNow.AddMinutes(2)
    while (@(Get-ChildItem -LiteralPath $signals -Filter 'ready-*').Count -lt $Readers) {
        if ([DateTime]::UtcNow -gt $readyUntil) { throw 'Reader processes did not start within two minutes.' }
        Start-Sleep -Milliseconds 50
    }
    $until = [DateTime]::UtcNow.AddSeconds($Seconds)
    [IO.File]::WriteAllText((Join-Path $signals 'go.tmp'), [string]$until.Ticks)
    [IO.File]::Move((Join-Path $signals 'go.tmp'), (Join-Path $signals 'go'))
    $writes = 0; $skipped = 0; $escaped = 0; $firstEscape = $null; $seq = 0; $lastWritten = 0
    while ([DateTime]::UtcNow -lt $until) {
        $seq++
        try {
            $problem = & $writeStatus $statusPath (New-Status $seq)
            if ($problem) { $skipped++ } else { $writes++; $lastWritten = $seq }
        } catch {
            # In broker.ps1 this exception would leave the main loop and stop the broker.
            $escaped++
            if (-not $firstEscape) { $firstEscape = $_.Exception.Message }
        }
    }
    $results = @($jobs | Wait-Job | Receive-Job)
    # The last write reported as successful must be the one on disk.
    $published = try { [long]((Get-Content -LiteralPath $statusPath -Raw | ConvertFrom-Json).Seq) } catch { -1 }
} finally {
    $jobs | Remove-Job -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
    $parent = Split-Path $root
    if (-not @(Get-ChildItem -LiteralPath $parent -Force -ErrorAction SilentlyContinue).Count) { Remove-Item -LiteralPath $parent -Force -ErrorAction SilentlyContinue }
}

$reads = ($results | Measure-Object Reads -Sum).Sum
$readFailures = ($results | Measure-Object Failures -Sum).Sum
Write-Host ("Writer: {0} writes, {1} reported (skipped) writes, {2} escaped exceptions{3}" -f $writes, $skipped, $escaped, $(if ($firstEscape) { " (first: $firstEscape)" } else { '' }))
foreach ($group in $results | Group-Object Style) {
    $r = ($group.Group | Measure-Object Reads -Sum).Sum; $f = ($group.Group | Measure-Object Failures -Sum).Sum; $c = ($group.Group | Measure-Object Contention -Sum).Sum
    $firstFailure = @($group.Group | Where-Object First | ForEach-Object First) | Select-Object -First 1
    Write-Host ("Readers ({0}): {1} processes, {2} good reads, {3} busy (sharing violation) retries, {4} failed reads{5}" -f $group.Name, $group.Count, $r, $c, $f, $(if ($firstFailure) { " (first: $firstFailure)" } else { '' }))
}
if ($escaped) { $problems.Add("A status write threw $escaped time(s); the broker would have stopped.") }
if ($readFailures) { $problems.Add("Readers got $readFailures missing, partial or invalid status read(s) after retries.") }
if (@($results | Where-Object Reads -lt 1).Count) { $problems.Add('Readers made too few reads for the test to mean anything.') }
Write-Host "Last successful write Seq=$lastWritten; Seq on disk=$published"
if ($lastWritten -lt 1) { $problems.Add('No status write during the race succeeded.') }
elseif ($published -ne $lastWritten) { $problems.Add("The file holds Seq=$published, not the last successful write Seq=$lastWritten.") }

if ($problems.Count) {
    Write-Host 'FAIL' -ForegroundColor Red
    $problems | ForEach-Object { Write-Host "  - $_" -ForegroundColor Red }
    exit 1
}
Write-Host 'PASS' -ForegroundColor Green
