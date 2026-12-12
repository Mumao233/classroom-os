"""TBD-03. Explicit VMware acceptance on a signed, isolated Windows browser.

Run this module by exact path with the guest's dedicated parameters. The regular
suite keeps exercising its own bundled Chromium in test_int7_workspace_browser.
"""
from hashlib import sha256
import json
import os
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import sqlalchemy as sa

from deletion_support import auth, deploy, new_user, pg, services
from test_authentication import PASSWORD
from test_int7_workspace_browser import ROOT, _run_driver, workspace_server


SCENARIOS = ('password_reset', 'draft_restart', 'recording_relogin', 'recovery_export',
             'shared_exit', 'draft_expiry', 'draft_quota', 'recording_quota', 'clear_site')


def _reset_token(account, owner_id):
    """Issue a synthetic action for one student. Only the digest enters the database."""
    from classroom_web.infrastructure.auth_crypto import digest, random_token

    token = random_token()
    with account.pg.admin.begin() as connection:
        inserted = connection.execute(sa.text("""
            INSERT INTO email_actions(id, owner_id, purpose, token_hash, security_epoch, expires_at)
            SELECT :id, id, 'reset', :token_hash, security_epoch, clock_timestamp() + interval '10 minutes'
            FROM users WHERE id = :owner AND role = 'student' AND state = 'active'
        """), dict(id=uuid4(), owner=owner_id, token_hash=digest('email_action', token)))
        assert inserted.rowcount == 1
    return token


def test_stable_recovery(auth, deploy, tmp_path):
    work = ROOT / 'work/pr11b-backend'
    profiles = work / 'stable-profiles'
    assert Path(os.environ['INT7_PROFILE_ROOT']).samefile(profiles)
    assert not any(profiles.iterdir())
    channel = os.environ['INT7_STABLE_CHANNEL']
    assert channel in ('chrome', 'edge')
    version = os.environ['INT7_STABLE_VERSION']
    exe = Path(os.environ['INT7_STABLE_EXE']).resolve(strict=True)
    assert exe.is_relative_to((work / 'stable').resolve(strict=True))
    assert exe.name == {'chrome': 'chrome.exe', 'edge': 'msedge.exe'}[channel]
    manifest = json.loads((ROOT / 'SOURCE.json').read_text(encoding='utf-8'))
    assert manifest['base_sha'] == os.environ['INT7_COMMIT'] and not manifest['changed']

    fixture = SimpleNamespace(pg=auth.pg, a=auth)
    users = {scenario: new_user(fixture) for scenario in SCENARIOS}
    other = new_user(fixture)
    output = ROOT / 'outputs/pr11b-backend/tbd03' / channel
    output.mkdir(parents=True)
    with workspace_server(auth, deploy, tmp_path) as server:
        info = dict(origin=server.origin, spki=server.spki, playwrightModule=str(server.playwright),
                    emails={name: user.email for name, user in users.items()}, otherEmail=other.email,
                    resetToken=_reset_token(auth, users['password_reset'].uid), password=PASSWORD,
                    output=str(output))
        code = _run_driver(server.node, info, server.environment, profiles / 'driver.log',
                           script='workspace-stable.mjs', timeout=900)

    report = json.loads((output / 'result.json').read_text(encoding='utf-8'))
    assert report['commit'] == manifest['base_sha']
    assert report['channel'] == channel and report['version'] == version
    assert report['executableSha256'] == sha256(exe.read_bytes()).hexdigest()
    assert code == 0 and report['passed'] is True
    assert report['scenarios'] == dict.fromkeys(SCENARIOS, True)
    for scenario in SCENARIOS:
        assert (output / scenario / 'final.png').stat().st_size > 0
    with auth.pg.admin.connect() as connection:
        for name in ('recording_quota', 'recording_relogin'):
            assert not connection.scalar(sa.text('SELECT EXISTS(SELECT FROM devices WHERE owner_id=:id AND trusted)'),
                                         dict(id=users[name].uid))
