# Render with prepare.ps1. Windows PowerShell in the existing VMware guest.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$machine = Get-CimInstance Win32_ComputerSystem
if ($machine.Manufacturer -notmatch 'VMware' -and $machine.Model -notmatch 'VMware') { throw 'VMware required' }
$job = 'C:\j\class-assistant\worktrees\__RUN__'
$homeDir = 'C:\j\class-assistant\private\pr12b-ledger-v1'
$action = '__ACTION__'
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
function New-LedgerDirectory([string]$Directory) {
    $null = New-Item -ItemType Directory -Path $Directory
    $acl = Get-Acl -LiteralPath $Directory
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($sid)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
        $sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    Set-Acl -LiteralPath $Directory -AclObject $acl
}
function Assert-LedgerDirectory([string]$Directory) {
    $acl = Get-Acl -LiteralPath $Directory
    $entries = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
    if (-not $acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]) -ne $sid -or
        $entries.Count -ne 1 -or $entries[0].IdentityReference -ne $sid -or
        $entries[0].AccessControlType -ne 'Allow' -or
        $entries[0].FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl) {
        throw 'Private guest ACL required'
    }
}
foreach ($dir in 'C:\j','C:\j\class-assistant','C:\j\class-assistant\worktrees','C:\j\class-assistant\private',$homeDir) {
    if ((Test-Path -LiteralPath $dir) -and
        ((Get-Item -LiteralPath $dir -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Linked path rejected' }
}
if ($action -eq 'install' -and (Test-Path -LiteralPath $homeDir)) { throw 'Existing ledger path. No installation.' }
if ($action -ne 'install') { Assert-LedgerDirectory $homeDir }
New-LedgerDirectory $job
Assert-LedgerDirectory $job
$old = 'C:\j\class-assistant\worktrees\web-pr03b-sessions'
$python = "$old\work\pr03b\vmware-broker\payload\python-base\python.exe"
$share = '\\vmware-host\Shared Folders\pr03b-src\work\pr03b\vmware-broker\__RUN__'
$env:TEMP = $job
$env:TMP = $job
$env:PYTHONUTF8 = '1'
$env:PYTHONDONTWRITEBYTECODE = '1'
$null = New-Item -ItemType Directory -Path "$job\output"
Copy-Item -LiteralPath "$share\source.zip" -Destination "$job\source.zip"
if ((Get-FileHash -LiteralPath "$job\source.zip").Hash -ne '__SHA__') { throw 'Source mismatch' }
Add-Type -AssemblyName System.IO.Compression.FileSystem
[IO.Compression.ZipFile]::ExtractToDirectory("$job\source.zip", $job)
Set-Location -LiteralPath $job
$entry = "$job\tools\pr12b\ledger\guest.py"
$code = 1
try {
    & $python -I -B -X utf8 $entry preflight '__SHA__' $action
    if ($LASTEXITCODE -ne 0) { throw 'Ledger preflight refused' }
    if ($action -eq 'install') {
        if (-not (Test-Path -LiteralPath 'C:\j\class-assistant\private')) {
            $null = New-Item -ItemType Directory -Path 'C:\j\class-assistant\private'
        }
        New-LedgerDirectory $homeDir
    }
    Assert-LedgerDirectory $homeDir
    & $python -I -B -X utf8 $entry $action '__SHA__' 'id=__INSTALLATION__'
    $code = $LASTEXITCODE
} finally {
    $archive = "$job\evidence.zip"
    [IO.Compression.ZipFile]::CreateFromDirectory("$job\output", $archive)
    Write-Output "evidence=$archive sha256=$((Get-FileHash -LiteralPath $archive).Hash.ToLowerInvariant()) exit=$code"
}
exit $code
