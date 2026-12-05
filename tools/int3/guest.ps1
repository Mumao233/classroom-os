# Run inside the Windows VMware TEST guest, also usable as the command of the guest broker.
[CmdletBinding()]
param(
    [ValidateSet('Start','Stop','Clean','Once')][string]$Action = 'Start',
    [string]$PgBin = 'J:\class-assistant\worktrees\web-pr03b-sessions\work\pr03b\toolchains\pg17.11-win64-53b5364a5a04e8ec\runtime\Library\bin',
    [string]$Weed = 'J:\class-assistant\worktrees\web-pr04a-storage\work\pr04a\seaweedfs\weed.exe',
    [string]$Node = 'J:\class-assistant\worktrees\web-pr03b-sessions\work\pr03b\vmware-broker\payload\node\node.exe',
    [string]$Python = 'J:\class-assistant\worktrees\web-pr04a-storage\work\pr04a\venv\Scripts\python.exe',
    [string]$Modules = 'J:\class-assistant\worktrees\web-pr03b-sessions\web\frontend\node_modules',
    [string]$Deps,
    [string]$Wheelhouse,
    [string]$Browsers = 'J:\class-assistant\worktrees\web-pr03b-sessions\work\pr03b\vmware-broker\payload\ms-playwright',
    [string]$AcceptanceScript
)
$ErrorActionPreference = 'Stop'
$machine = Get-CimInstance Win32_ComputerSystem
if ($machine.Manufacturer -notmatch 'VMware' -and $machine.Model -notmatch 'VMware') { throw 'Windows VMware TEST guest required' }
$root = (Resolve-Path -LiteralPath "$PSScriptRoot\..\..").Path
$work = Join-Path $root 'work\int3'
$state = Join-Path $work 'guest'
if ($root -notmatch '^[D-Z]:\\') { throw 'Run from the prepared non-C guest workspace' }
function Test-PlainDirectory([string]$Path) {
    if ((Test-Path -LiteralPath $Path) -and
        ((Get-Item -Force -LiteralPath $Path).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw "Refusing reparse point: $Path" }
}
foreach ($p in @($root, "$root\work", $work, $state)) { Test-PlainDirectory $p }
# Keep new data and private credentials off shared folders. The previous TEST image uses
# a local volume mapped to J:; an ordinary local D:/J: volume also works.
if ([IO.DriveInfo]::new($root.Substring(0,3)).DriveType -ne [IO.DriveType]::Fixed) { throw 'Local fixed guest disk required' }
$env:PYTHONDONTWRITEBYTECODE = '1'
$env:PYTHONUTF8 = '1'
$env:PYTHONNOUSERSITE = '1'
$env:INT3_VMWARE_GUEST = '1'
if ($Action -in @('Stop','Clean') -and !(Test-Path -LiteralPath $state)) { Write-Output 'INT-3 stopped'; exit 0 }
if (!(Test-Path -LiteralPath $state)) {
    New-Item -ItemType Directory -Force -Path $work | Out-Null
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true,$false)
    $acl.SetOwner($sid)
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
    $acl.AddAccessRule($rule)
    if ($PSVersionTable.PSEdition -eq 'Desktop') {
        [IO.Directory]::CreateDirectory($state, $acl) | Out-Null
    } else {
        [IO.FileSystemAclExtensions]::Create([IO.DirectoryInfo]::new($state), $acl)
    }
    Set-Content -LiteralPath "$state\int3-owned" -Encoding Ascii -Value 'INT3_SYNTHETIC_V1'
}
if (!(Test-Path -LiteralPath "$state\int3-owned" -PathType Leaf) -or
    (Get-Content -Raw -LiteralPath "$state\int3-owned").Trim() -ne 'INT3_SYNTHETIC_V1') { throw 'Guest state ownership marker missing' }
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$acl = Get-Acl -LiteralPath $state
if (!$acl.AreAccessRulesProtected -or $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid) { throw 'Private guest state ACL required' }
foreach ($rule in $acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])) {
    if ($rule.IdentityReference.Value -ne $sid) { throw 'Unexpected guest state ACL' }
}
$env:TEMP = $state
$env:TMP = $state
$env:INT3_PG_BIN = $PgBin
$env:INT3_WEED = $Weed
$env:INT3_NODE = $Node
$env:PLAYWRIGHT_BROWSERS_PATH = $Browsers
if ($Action -in @('Start','Once')) {
    foreach ($p in @("$PgBin\postgres.exe",$Weed,$Python,$Node)) {
        if (!(Test-Path -LiteralPath $p -PathType Leaf)) { throw "Missing guest tool: $p" }
    }
    if (!(Test-Path -LiteralPath "$work\node_modules\vite\bin\vite.js")) {
        if (Test-Path -LiteralPath "$root\web\frontend\node_modules\vite\bin\vite.js") { $Modules = "$root\web\frontend\node_modules" }
        if (!(Test-Path -LiteralPath "$Modules\vite\bin\vite.js")) { throw 'Missing prepared offline frontend modules' }
        & robocopy.exe $Modules "$work\node_modules" /E /SL /SJ /R:1 /W:1 /XD .vite .vite-temp | Out-Null
        if ($LASTEXITCODE -ge 8) { throw 'Offline frontend dependency copy failed' }
    }
    if (!$Deps -and !$Wheelhouse) {
        $knownDeps = 'J:\class-assistant\worktrees\pr11c-20261126-195003-44ee372c\work\pr11c\deps'
        if (Test-Path -LiteralPath "$work\deps\PIL\__init__.py") { $Deps = "$work\deps" }
        elseif (Test-Path -LiteralPath "$knownDeps\PIL\__init__.py") { $Deps = $knownDeps }
        elseif (Test-Path -LiteralPath "$work\wheels") { $Wheelhouse = "$work\wheels" }
    }
    if ($Wheelhouse) {
        $Deps = "$work\deps"
        # A clean interpreter also needs the backend itself. The prepared TEST environment has it.
        & $Python -B -c "import importlib.util as u, sys; sys.exit(any(u.find_spec(m) is None for m in 'sqlalchemy alembic boto3 psycopg fastapi uvicorn pytest'.split()))"
        $backend = if ($LASTEXITCODE) { @('-r', "$root\web\backend\requirements.lock") } else { @() }
        & $Python -I -B -m pip install --disable-pip-version-check --no-cache-dir --no-index --find-links $Wheelhouse --target $Deps @backend -r "$root\automation\validation-requirements.txt" Pillow==13.0.0
        if ($LASTEXITCODE) { throw 'Offline validation dependencies failed' }
    }
}
$env:PYTHONPATH = "$root\web\backend"
if ($Deps) { $env:PYTHONPATH += ";$((Resolve-Path -LiteralPath $Deps).Path)" }
if ($Action -in @('Start','Once')) {
    & $Python -B -c "import PIL, sqlalchemy, alembic, jsonschema, httpx, websockets.sync.client, boto3; assert PIL.__version__ == '13.0.0'"
    if ($LASTEXITCODE) { throw 'Missing offline dependencies. Supply -Deps or -Wheelhouse (Pillow 13.0.0 and the pinned validation wheels).' }
}
$arguments = @('-B',"$PSScriptRoot\guest.py",$Action.ToLowerInvariant())
if ($AcceptanceScript) {
    if ($Action -ne 'Once') { throw 'AcceptanceScript requires Once' }
    $arguments += @('--acceptance',(Resolve-Path -LiteralPath $AcceptanceScript).Path)
}
& $Python @arguments
exit $LASTEXITCODE
