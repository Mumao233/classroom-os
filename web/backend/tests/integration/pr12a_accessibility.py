"""PR-12a supplemental checks. Run explicitly inside a fresh VMware job."""
import hashlib
import json
from types import SimpleNamespace

from deletion_support import auth, deploy, new_user, one, pg, rows, services
from test_authentication import PASSWORD
from test_int7_workspace_browser import ROOT, _run_driver, workspace_server


SCENARIOS = (
    'keyboard', 'course_form', 'cancel_delete', 'day', 'night', 'forced_colors',
    'active_capture', 'search_stop', 'details_stop', 'slides_stop',
)


def test_pr12a_accessibility(auth, deploy, tmp_path):
    manifest = json.loads((ROOT / 'SOURCE.json').read_text(encoding='utf-8'))
    assert manifest['changed'] == []
    fixture = SimpleNamespace(pg=auth.pg, a=auth)
    users = {name: new_user(fixture) for name in SCENARIOS}
    emails = {name: user.email for name, user in users.items()}
    output = ROOT / 'outputs/pr11b-backend/pr12a-accessibility'
    output.mkdir(parents=True)
    with workspace_server(auth, deploy, tmp_path) as server:
        config = dict(origin=server.origin, spki=server.spki, playwrightModule=str(server.playwright),
                      emails=emails, password=PASSWORD, output=str(output), commit=manifest['base_sha'])
        status = _run_driver(server.node, config, server.environment,
                             ROOT / 'work/pr11b-backend/pr12a-accessibility-driver.log',
                             script='workspace-pr12a-accessibility.mjs', timeout=900)

    report = json.loads((output / 'result.json').read_text(encoding='utf-8'))
    assert report['commit'] == manifest['base_sha'] and report['chromium']
    assert report['synthetic'] is True and report['manualPending']
    checks = {}
    for name, user in users.items():
        observation = checks[name] = one(fixture, """
            SELECT (SELECT count(*) FROM capture_epochs WHERE owner_id=:owner) AS epochs,
                   (SELECT count(*) FROM asr_streams WHERE owner_id=:owner) AS streams,
                   (SELECT count(*) FROM quota_reservations WHERE owner_id=:owner) AS reservations,
                   (SELECT count(*) FROM billing_permits WHERE owner_id=:owner) AS permits,
                   (SELECT count(*) FROM tasks WHERE owner_id=:owner AND may_have_charged) AS possibly_charged
            """, owner=user.uid)
        if name == 'active_capture' or name.endswith('_stop'):
            lease = rows(fixture, """
                SELECT l.id, l.capture_epoch_id, l.fence_token
                  FROM capture_leases l JOIN capture_epochs e ON l.capture_epoch_id=e.id AND l.owner_id=e.owner_id
                 WHERE l.owner_id=:owner AND l.released_at IS NOT NULL AND e.status='ended'
            """, owner=user.uid)
            observed = report['details'].get(name, {}).get('bindingSha256')
            observation['same_released_lease'] = len(lease) == 1 and hashlib.sha256(
                '{id}/{capture_epoch_id}/{fence_token}'.format(**lease[0]).encode('ascii')
            ).hexdigest() == observed
    (output / 'database.json').write_text(json.dumps(checks, indent=2) + '\n', encoding='utf-8')
    for name, observation in checks.items():
        assert observation['streams'] == observation['reservations'] == observation['permits'] == 0
        assert observation['possibly_charged'] == 0
        assert observation['epochs'] == int(name == 'active_capture' or name.endswith('_stop'))
        assert observation.get('same_released_lease', True)
    assert report['scenarios'] == dict.fromkeys(SCENARIOS, True)
    assert status == 0 and report['automatedChecksPassed'] is True
    for name in SCENARIOS:
        result = report['details'][name]
        assert result['externalBlocked'] == result['mediaAttempts'] == result['pageErrors'] == 0
        assert result['taskRequests'] == result['acceptedAsr'] == 0
        assert (output / name / 'final.png').stat().st_size > 0
        if name == 'active_capture' or name.endswith('_stop'):
            assert result['acquires'] == result['stops'] == 1
            assert result['sameCaptureStopped'] is True
        if name.endswith('_stop'):
            assert result['stopWhileOpen'] is True
