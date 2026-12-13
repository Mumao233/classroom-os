#requires -Version 7.4
[CmdletBinding(DefaultParameterSetName='View')]
param(
    [Parameter(ParameterSetName='Initialize', Mandatory)][switch] $Initialize,
    [Parameter(ParameterSetName='Verify', Mandatory)][switch] $Verify,
    [Parameter(ParameterSetName='Initialize', Mandatory)]
    [Parameter(ParameterSetName='Verify')]
    [Parameter(ParameterSetName='View')]
    [string] $Directory = $PSScriptRoot,
    [Parameter(ParameterSetName='Initialize')]
    [Parameter(ParameterSetName='Verify')]
    [switch] $Synthetic
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$phase = 'runtime'
try {
    if (-not $IsWindows -or -not [Environment]::Is64BitProcess) { throw 'Windows x64 required' }
    if (-not $Initialize -and -not $Verify -and [Threading.Thread]::CurrentThread.GetApartmentState() -ne 'STA') {
        throw 'STA required'
    }
    Add-Type -AssemblyName System.Windows.Forms, System.Drawing.Common, System.Security.Cryptography.ProtectedData
    $refs = @(Get-ChildItem -LiteralPath (Join-Path $PSHOME 'ref') -Filter '*.dll' -File | Select-Object -ExpandProperty FullName)
    foreach ($name in @('System.Drawing.Common', 'System.Windows.Forms', 'System.Windows.Forms.Primitives',
                        'System.Security.Cryptography.ProtectedData', 'System.Private.Windows.Core',
                        'System.Private.Windows.GdiPlus', 'System.Windows.Primitives')) {
        $file = Join-Path $PSHOME ($name + '.dll')
        if (Test-Path -LiteralPath $file -PathType Leaf) { $refs += $file }
    }
    $source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'Delivery.cs'))
    Add-Type -TypeDefinition $source -ReferencedAssemblies $refs -Language CSharp
    if ($Initialize) {
        $phase = 'initialize'
        [ClassroomBeta.Delivery]::Initialize($Directory, $Synthetic.IsPresent, $PSScriptRoot, $PSHOME)
        Write-Output '{"initialized":true,"public":"delivery.der"}'
    } elseif ($Verify) {
        $phase = 'verify'
        [ClassroomBeta.Delivery]::Verify($Directory, $Synthetic.IsPresent)
        Write-Output '{"verified":true,"students":10,"admins":1}'
    } else {
        $phase = 'view'
        [ClassroomBeta.Delivery]::View($Directory)
    }
} catch {
    # Never forward exceptions, package fragments, input values or stack traces.
    if ($Initialize -or $Verify) {
        [Console]::Error.WriteLine("Delivery unavailable ($phase)")
    } else {
        [void][System.Windows.Forms.MessageBox]::Show(
            '无法打开交付包。请使用初始化时的 Windows 账户，并确认文件齐全、摘要正确且目录仅本人可读。', '课间 · 首次登录')
    }
    exit 1
}
