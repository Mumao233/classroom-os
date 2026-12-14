#requires -Version 7.4
[CmdletBinding(DefaultParameterSetName='Verify')]
param(
    [Parameter(ParameterSetName='Initialize', Mandatory)][switch] $Initialize,
    [Parameter(ParameterSetName='Verify', Mandatory)][switch] $Verify,
    [Parameter(Mandatory)][string] $Directory,
    [Parameter(ParameterSetName='Verify', Mandatory)][string] $Archive,
    [Parameter(ParameterSetName='Verify', Mandatory)][string] $Digest,
    [switch] $Synthetic
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
    if (-not $IsWindows -or -not [Environment]::Is64BitProcess) { throw 'Windows x64 required' }
    Add-Type -AssemblyName System.Security.Cryptography.ProtectedData
    $refs = @(Get-ChildItem -LiteralPath (Join-Path $PSHOME 'ref') -Filter '*.dll' -File | Select-Object -ExpandProperty FullName)
    $refs += Join-Path $PSHOME 'System.Security.Cryptography.ProtectedData.dll'
    $source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'Backup.cs'))
    Add-Type -TypeDefinition $source -ReferencedAssemblies $refs -Language CSharp
    if ($Initialize) {
        [ClassroomBeta.Backup]::Initialize($Directory, $Synthetic.IsPresent)
        Write-Output '{"initialized":true,"public":"backup.der","pin":"backup.sha256"}'
    } elseif ($Verify) {
        $format = [ClassroomBeta.Backup]::Verify($Directory, $Synthetic.IsPresent, $Archive, $Digest)
        [ordered]@{verified=$true;format=$format} | ConvertTo-Json -Compress
    } else { throw 'Missing action' }
} catch {
    [Console]::Error.WriteLine('Backup operation unavailable')
    exit 1
}
