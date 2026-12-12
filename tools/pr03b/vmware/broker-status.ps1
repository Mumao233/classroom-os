#requires -Version 7.0
<#
.SYNOPSIS
  Shared helpers for the broker's JSON files. Dot-source this file; it defines
  functions only and holds no credentials.

.DESCRIPTION
  broker.status.json is rewritten by the broker on every poll and read by
  submitters at any moment. Move-Item -Force replaces an existing file by
  deleting it and then renaming the temp file. A reader that has the file open
  makes that step fail ("Cannot create a file when that file already exists"),
  and a reader that arrives between the two steps finds no file at all. The
  first ended the broker on 2026-12-09.

  Write-JsonAtomic writes a uniquely named temp file in the same folder and
  swaps it in with one File.Move(overwrite) call, retrying briefly while a
  reader blocks the swap. Readers therefore see either the old or the new
  complete file, never a missing or half-written one.

  Write-BrokerStatus wraps that for the heartbeat: it never throws, it returns
  the failure message instead, so one skipped heartbeat cannot stop the loop.

  Read-BrokerStatus opens the file with read, write and delete sharing, so it
  does not block the writer's swap, and retries a failed or invalid read a few
  times before giving up.
#>

function Write-JsonAtomic {
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)]$Value,
        [ValidateRange(1, 1000)][int]$Attempts = 20,
        [ValidateRange(1, 2000)][int]$DelayMilliseconds = 25
    )
    # .NET resolves relative paths against the process directory, not the
    # PowerShell location, so resolve them the PowerShell way first.
    $Path = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
    $json = $Value | ConvertTo-Json -Depth 6
    $directory = [IO.Path]::GetDirectoryName($Path)
    $tmp = Join-Path $directory ('{0}.{1}.tmp' -f [IO.Path]::GetFileName($Path), [guid]::NewGuid().ToString('N'))
    try {
        [IO.File]::WriteAllText($tmp, $json + [Environment]::NewLine, [Text.UTF8Encoding]::new($false))
        for ($attempt = 1; ; $attempt++) {
            try {
                [IO.File]::Move($tmp, $Path, $true)
                return
            } catch [IO.IOException], [UnauthorizedAccessException] {
                if ($attempt -ge $Attempts) { throw }
                Start-Sleep -Milliseconds $DelayMilliseconds
            }
        }
    } finally {
        if ([IO.File]::Exists($tmp)) { try { [IO.File]::Delete($tmp) } catch { } }
    }
}

function Write-BrokerStatus {
    # Returns $null on success, or the failure message. Never throws.
    param(
        [Parameter(Mandatory)][string]$Path,
        [Parameter(Mandatory)]$Value,
        [ValidateRange(1, 1000)][int]$Attempts = 20
    )
    try {
        Write-JsonAtomic -Path $Path -Value $Value -Attempts $Attempts
        $null
    } catch {
        [string]$_.Exception.Message
    }
}

function Read-BrokerStatus {
    # Returns the parsed status object. Throws only after every attempt failed,
    # which callers treat as "the broker is not running".
    param(
        [Parameter(Mandatory)][string]$Path,
        [ValidateRange(1, 100)][int]$Attempts = 10,
        [ValidateRange(1, 5000)][int]$DelayMilliseconds = 100
    )
    $Path = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path)
    $last = $null
    for ($attempt = 1; $attempt -le $Attempts; $attempt++) {
        try {
            $share = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
            $stream = [IO.FileStream]::new($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, $share)
            try {
                $reader = [IO.StreamReader]::new($stream, [Text.UTF8Encoding]::new($false), $true)
                $text = $reader.ReadToEnd()
            } finally { $stream.Dispose() }
            $status = $text | ConvertFrom-Json
            if ($null -eq $status -or -not $status.PSObject.Properties['Pid']) {
                throw 'Broker status has no Pid.'
            }
            return $status
        } catch {
            $last = $_.Exception.Message
            if ($attempt -lt $Attempts) { Start-Sleep -Milliseconds $DelayMilliseconds }
        }
    }
    throw "Cannot read broker status '$Path' after $Attempts attempts: $last"
}
