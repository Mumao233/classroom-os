"""Explicit VMware checks of the Windows receivers with disposable credentials only."""
from hashlib import sha256
import io
import json
import os
from secrets import token_bytes
import subprocess

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import pytest

from classroom_web.entrypoints.beta_accounts import _encrypt, _recipient
from conftest import ROOT
from test_text_beta import _isolated


@pytest.fixture(scope='module')
def _powershell(tmp_path_factory):
    assert os.name == 'nt' and os.environ['PLAYWRIGHT_BROWSERS_PATH']
    # The host provides the pinned official distribution via the read-only broker share.
    archive = ROOT / 'work/pr11b-backend/pwsh.zip'
    assert archive.is_file() and sha256(archive.read_bytes()).hexdigest() == (
        '07ddb0d00b660459560ef82a9841da7705b27cd5dcca5a0d7b025a98eca29eca')
    powershell = tmp_path_factory.mktemp('text-receivers') / 'ps7'
    result = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
                             'Add-Type -AssemblyName System.IO.Compression.FileSystem; '
                             '[IO.Compression.ZipFile]::ExtractToDirectory($env:TEXT_PWSH_ZIP,$env:TEXT_PWSH_DIR)'],
                            env=dict(os.environ, TEXT_PWSH_ZIP=str(archive), TEXT_PWSH_DIR=str(powershell)))
    assert result.returncode == 0
    return powershell / 'pwsh.exe'


def _receiver(powershell, script, directory):
    def invoke(action, ok, *args):
        cmd = [str(powershell), '-NoLogo', '-NoProfile', '-NonInteractive',
               '-STA', '-File', str(script), action, '-Directory', str(directory), '-Synthetic', *args]
        process = subprocess.run(cmd, capture_output=True, timeout=60,
                                 env=dict(os.environ, POWERSHELL_TELEMETRY_OPTOUT='1',
                                          POWERSHELL_UPDATECHECK='Off', DOTNET_CLI_TELEMETRY_OPTOUT='1'))
        if ok:
            assert process.returncode == 0
            return json.loads(process.stdout)
        assert process.returncode != 0 and not process.stdout
    return invoke


def test_windows_receiver_opens_only_the_confirmed_package(tmp_path, pg, _powershell):
    directory = tmp_path.resolve() / 'delivery-synthetic'
    invoke = _receiver(_powershell, ROOT / 'tools/pr12c/text/delivery/Delivery.ps1', directory)
    assert invoke('-Initialize', True)['initialized']
    invoke('-Initialize', False)
    with _isolated(pg) as (_, beta, _):
        package = _encrypt(_recipient((directory / 'delivery.der').read_bytes()), beta.accounts)
        blob = directory / 'delivery.enc'
        attestation = directory / 'package.sha256'
        blob.write_bytes(package)
        attestation.write_text('0' * 64, encoding='ascii')
        invoke('-Verify', False)
        attestation.write_text(sha256(package).hexdigest(), encoding='ascii')
        assert invoke('-Verify', True) == {'verified': True, 'admins': 1, 'students': 10}
        invalid = json.loads(package)
        invalid['data'] = ('A' if invalid['data'][0] != 'A' else 'B') + invalid['data'][1:]
        blob.write_bytes(json.dumps(invalid).encode())
        attestation.write_text(sha256(blob.read_bytes()).hexdigest(), encoding='ascii')
        invoke('-Verify', False)
        for file in directory.iterdir():
            if file.is_file():
                raw = file.read_bytes()
                for row in beta.accounts:
                    assert row['password'].encode() not in raw
                    if row['totp']:
                        assert row['totp'].encode() not in raw


def test_password_clipboard_is_local_and_expires_only_its_own_copy(tmp_path, _powershell):
    import winreg

    with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, r'HARDWARE\DESCRIPTION\System\BIOS') as bios:
        assert 'vmware' in winreg.QueryValueEx(bios, 'SystemManufacturer')[0].lower()
    # Compile the actual viewer with an in-assembly probe. Never launch the
    # viewer, open a delivery package or attach to an interactive clipboard.
    src = ROOT / 'tools/pr12c/text/delivery'
    bootstrap, marker, _ = (src / 'Delivery.ps1').read_text(encoding='utf8').partition('    if ($Initialize) {')
    assert marker and bootstrap.rstrip().endswith('-Language CSharp')
    script = tmp_path / 'probe.ps1'
    script.write_text(bootstrap + r"""
    [ClassroomBeta.ClipboardProbe]::Run()
} catch {
    if ($_.Exception.Message -match '\bCS[0-9]{4}\b') { [Console]::WriteLine($Matches[0]) }
    else { [Console]::WriteLine('bootstrap') }
    exit 1
}
""", encoding='utf8')
    probe = r"""
public static class ClipboardProbe
{
    [DllImport("user32.dll")] static extern IntPtr CreateWindowStationW(
        [MarshalAs(UnmanagedType.LPWStr)] string name, uint flags, uint access, IntPtr security);
    [DllImport("user32.dll")] static extern bool SetProcessWindowStation(IntPtr station);
    [DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll")] static extern IntPtr CreateDesktopW(
        [MarshalAs(UnmanagedType.LPWStr)] string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr security);
    [DllImport("user32.dll")] static extern bool SetThreadDesktop(IntPtr desktop);
    [DllImport("user32.dll", SetLastError=true)] static extern int CountClipboardFormats();
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern uint RegisterClipboardFormat(string name);
    [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(uint format);
    [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr owner);
    [DllImport("user32.dll")] static extern bool CloseClipboard();
    [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
    [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr handle);
    [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr handle);

    static void Check(bool ok) { if (!ok) throw new InvalidOperationException(); }
    static bool Empty() => CountClipboardFormats() == 0 && Marshal.GetLastWin32Error() == 0;

    static void CheckCopy(Form owner, string value)
    {
        Check(OpenClipboard(owner.Handle));
        try {
            Check(IsClipboardFormatAvailable(RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing")));
            foreach (uint format in new[] { 13u, RegisterClipboardFormat("CanIncludeInClipboardHistory"),
                                            RegisterClipboardFormat("CanUploadToCloudClipboard") }) {
                var handle = GetClipboardData(format);
                Check(handle != IntPtr.Zero);
                var p = GlobalLock(handle);
                Check(p != IntPtr.Zero);
                try { Check(format == 13 ? Marshal.PtrToStringUni(p) == value : Marshal.ReadInt32(p) == 0); }
                finally { GlobalUnlock(handle); }
            }
        } finally { Check(CloseClipboard()); }
    }

    public static void Run()
    {
        // CWF_CREATE_ONLY prevents reusing any station. All handles belong
        // to this disposable process and are released when the child exits.
        const uint maximumAllowed = 0x02000000;
        Console.WriteLine("create-station");
        var station = CreateWindowStationW(Guid.NewGuid().ToString("N"), 1, maximumAllowed, IntPtr.Zero);
        Check(station != IntPtr.Zero);
        Console.WriteLine("set-station");
        Check(SetProcessWindowStation(station));
        Console.WriteLine("create-desktop");
        var desktop = CreateDesktopW("Default", IntPtr.Zero, IntPtr.Zero, 0, maximumAllowed, IntPtr.Zero);
        Check(desktop != IntPtr.Zero);
        string phase = "attach-desktop";
        var worker = new System.Threading.Thread(() => {
            try {
                Check(SetThreadDesktop(desktop) && GetProcessWindowStation() == station);
                phase = "private-empty";
                Check(Empty());
                phase = "copy";
                using var owner = new Form();
                using var first = new PasswordClipboard(owner);
                string Sample() => Convert.ToHexString(RandomNumberGenerator.GetBytes(32))[..43];
                var value = Sample();
                Check(!first.Copy(value[..32]) && Empty());
                Check(first.Copy(value));
                phase = "privacy-flags";
                CheckCopy(owner, value);
                phase = "replacement";
                using (var second = new PasswordClipboard(owner)) {
                    var replacement = Sample();
                    Check(second.Copy(replacement) && first.ClearIfOwned());
                    CheckCopy(owner, replacement);
                }
                Check(Empty());
                phase = "expiry";
                var elapsed = System.Diagnostics.Stopwatch.StartNew();
                Check(first.Copy(value));
                while (!Empty() && elapsed.Elapsed.TotalSeconds < 36) {
                    Application.DoEvents();
                    System.Threading.Thread.Sleep(50);
                }
                Check(Empty() && elapsed.Elapsed.TotalSeconds >= 29.5);
                phase = "passed";
            } catch { /* Only the fixed phase name may leave the worker. */ }
        });
        worker.SetApartmentState(System.Threading.ApartmentState.STA);
        worker.Start();
        worker.Join();
        Console.WriteLine(phase);
    }
}
"""
    (tmp_path / 'Delivery.cs').write_text((src / 'Delivery.cs').read_text(encoding='utf8') + '\n' + probe,
                                         encoding='utf8')
    process = subprocess.run([str(_powershell), '-NoLogo', '-NoProfile', '-NonInteractive', '-STA',
                              '-File', str(script)], capture_output=True, timeout=65)
    assert process.returncode == 0 and process.stdout.splitlines() == [
        b'create-station', b'set-station', b'create-desktop', b'passed',
    ], process.stdout


def test_windows_backup_receiver_requires_digest_recipient_and_authentication(tmp_path, _powershell, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT))
    from tools.pr12c.text.recovery import archive

    directory = tmp_path.resolve() / 'backup-synthetic'
    script = ROOT / 'tools/pr12c/text/backup-receiver/Backup.ps1'
    invoke = _receiver(_powershell, script, directory)
    assert invoke('-Initialize', True) == {'initialized': True, 'public': 'backup.der', 'pin': 'backup.sha256'}
    invoke('-Initialize', False)
    public = (directory / 'backup.der').read_bytes()
    pin = sha256(public).digest()
    assert (directory / 'backup.sha256').read_bytes() == pin.hex().encode('ascii')
    assert archive.recipient(public).key_size == 4096

    # The production packer supplies the valid interop fixture, including a
    # multi-block PG stream. All secrets and content here are synthetic.
    marker = token_bytes(32)
    sources = {name: io.BytesIO(token_bytes(minimum)) for name, (minimum, _) in archive.FILES.items()}
    sources['classroom.dump'] = io.BytesIO(b'PGDMP' + marker + token_bytes(archive.CHUNK))
    path = directory / 'synthetic.ctb'
    digest = archive.pack(path, public, sources)
    package = path.read_bytes()
    assert digest == sha256(package).hexdigest()

    def verify(expected, ok=False):
        return invoke('-Verify', ok, '-Archive', str(path), '-Digest', expected)

    verify('0' * 64)
    assert verify(digest, True) == {'verified': True, 'format': 'CTB1'}
    # Even a separately updated digest cannot hide a damaged GCM tag.
    path.write_bytes(package[:-1] + bytes([package[-1] ^ 1]))
    verify(sha256(path.read_bytes()).hexdigest())
    # Encrypt well-formed synthetic data to the correct RSA public key with
    # a deliberately wrong pin, then malformed records with a correct pin.
    valid = b''.join(archive.LENGTH.pack(size) + token_bytes(size) + archive.LENGTH.pack(0)
                     for size, _ in archive.FILES.values())
    for recipient, records in ((token_bytes(32), valid), (pin, valid + b'trailing')):
        key, nonce = token_bytes(32), token_bytes(12)
        wrapped = archive.recipient(public).encrypt(key, archive.OAEP)
        header = archive.HEADER.pack(archive.MAGIC, recipient, wrapped, nonce)
        path.write_bytes(header + AESGCM(key).encrypt(nonce, records, header))
        verify(sha256(path.read_bytes()).hexdigest())
    assert {file.name for file in directory.iterdir()} == {
        'backup.der', 'backup.sha256', 'backup.dpapi', 'synthetic.ctb'}
    assert all(marker not in file.read_bytes() for file in directory.iterdir())
