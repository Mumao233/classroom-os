"""Explicit VMware check of the Windows receiver with disposable credentials only."""
from hashlib import sha256
import json
import os
import subprocess

from classroom_web.entrypoints.beta_accounts import _encrypt, _recipient
from conftest import ROOT
from test_text_beta import _isolated


def test_windows_receiver_opens_only_the_confirmed_package(tmp_path, pg):
    assert os.name == 'nt' and os.environ['PLAYWRIGHT_BROWSERS_PATH']
    zip_file = (ROOT.parent / 'web-pr03b-sessions/work/pr03b/vmware-broker/payload').resolve()
    # The host provides the pinned official distribution via the read-only broker share.
    archive = ROOT / 'work/pr11b-backend/pwsh.zip'
    assert zip_file.is_dir() and sha256(archive.read_bytes()).hexdigest() == (
        '07ddb0d00b660459560ef82a9841da7705b27cd5dcca5a0d7b025a98eca29eca')
    powershell = tmp_path / 'ps7'
    result = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command',
                             'Add-Type -AssemblyName System.IO.Compression.FileSystem; '
                             '[IO.Compression.ZipFile]::ExtractToDirectory($env:TEXT_PWSH_ZIP,$env:TEXT_PWSH_DIR)'],
                            env=dict(os.environ, TEXT_PWSH_ZIP=str(archive), TEXT_PWSH_DIR=str(powershell)))
    assert result.returncode == 0
    directory = tmp_path.resolve() / 'delivery-synthetic'
    script = ROOT / 'tools/pr12c/text/delivery/Delivery.ps1'

    def invoke(action, ok):
        cmd = [str(powershell / 'pwsh.exe'), '-NoLogo', '-NoProfile', '-NonInteractive',
               '-STA', '-File', str(script), action, '-Directory', str(directory), '-Synthetic']
        process = subprocess.run(cmd, capture_output=True, timeout=60,
                                 env=dict(os.environ, POWERSHELL_TELEMETRY_OPTOUT='1',
                                          POWERSHELL_UPDATECHECK='Off', DOTNET_CLI_TELEMETRY_OPTOUT='1'))
        if ok:
            assert process.returncode == 0
            return json.loads(process.stdout)
        assert process.returncode != 0 and not process.stdout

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
