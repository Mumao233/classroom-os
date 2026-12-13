"""PR-12a. Explicit VMware guest entry for independent production browser journeys."""
import json
from types import SimpleNamespace

from deletion_support import auth, deploy, new_user, pg, services
from test_authentication import PASSWORD
from test_int7_workspace_browser import ROOT, _run_driver, workspace_server


SCENARIOS = (
    'revoke_peer', 'logout_all', 'change_password', 'csrf_logout', 'archive_roundtrip',
    'course_cascade', 'compare_versions', 'understood_peer', 'keep_adopted', 'stale_personal',
    'draft_isolation',
)


def test_pr12a_workspace(auth, deploy, tmp_path):
    manifest = json.loads((ROOT / 'SOURCE.json').read_text(encoding='utf-8'))
    assert manifest['changed'] == []
    fixture = SimpleNamespace(pg=auth.pg, a=auth)
    emails = {name: new_user(fixture).email for name in SCENARIOS}
    output = ROOT / 'outputs/pr11b-backend/pr12a-workspace'
    output.mkdir(parents=True)
    with workspace_server(auth, deploy, tmp_path) as server:
        info = dict(origin=server.origin, spki=server.spki, playwrightModule=str(server.playwright),
                    emails=emails, password=PASSWORD, output=str(output), commit=manifest['base_sha'])
        code = _run_driver(server.node, info, server.environment, ROOT / 'work/pr11b-backend/pr12a-driver.log',
                           script='workspace-pr12a.mjs', timeout=900)

    report = json.loads((output / 'result.json').read_text(encoding='utf-8'))
    assert report['commit'] == manifest['base_sha'] and report['chromium'] and report['synthetic'] is True
    assert code == 0 and report['passed'] is True
    assert report['scenarios'] == dict.fromkeys(SCENARIOS, True)
    for scenario in SCENARIOS:
        assert (output / scenario / 'final.png').stat().st_size > 0
