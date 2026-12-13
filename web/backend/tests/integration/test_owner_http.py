"""VMware integration of the private HTTP boundary with real synthetic PG and object services."""
from types import SimpleNamespace
from uuid import uuid4

from fastapi.testclient import TestClient
import pyotp
import pytest
import sqlalchemy as sa

from classroom_web.application.deletion import DeletionService
from classroom_web.entrypoints.auth_grants import check_authentication_grants
from classroom_web.entrypoints.owner_http import OwnerAuth, check_policy, workspace
from classroom_web.entrypoints.runtime_config import ConfigurationError
from classroom_web.infrastructure.database import Database
from deletion_support import BASE, SECRET_KEY, auth, contract, deploy, pg, services
from test_authentication import PASSWORD, install_factor
from test_billing_integration import installed_fee_control


ORIGIN = 'https://class.example.org'
SERIAL = '1234567890ABCDEF'
PROOF = {'X-Classroom-Serial': SERIAL, 'X-Classroom-Verify': 'SUCCESS', 'X-Classroom-Source': '192.0.2.11'}


def test_owner_http_session_read_and_revocation(auth, deploy, tmp_path):
    static = tmp_path / 'frontend'
    (static / 'assets').mkdir(parents=True)
    (static / 'assets/index-12345678.js').write_text('void 0')
    (static / 'index.html').write_text('<meta name="classroom-build" content="v1">'
                                       '<script type="module" src="/assets/index-12345678.js"></script>')
    config = SimpleNamespace(frontend=static, build='v1', origin=ORIGIN, client_serial=SERIAL, contract=contract())
    pg = auth.pg
    database = Database(pg.runtime_url.render_as_string(hide_password=False), cursor_secret=SECRET_KEY)
    service = OwnerAuth(auth.repository, auth.crypto, auth.policy, owner_id=auth.uid,
                        hash_gate=auth.service.hash_gate)
    check_authentication_grants(auth.repository, trust_device=False)
    deletion = DeletionService(auth=service, database=database, queue=deploy.queue, store=deploy.store,
                               ledger=deploy.ledger, confirmation_secret=SECRET_KEY)
    try:
        with installed_fee_control(pg, existing_actor=auth.uid):
            check_policy(database)
            app = workspace(config, tmp_path, service, database, deletion)
            with TestClient(app, base_url=ORIGIN, client=None, headers=PROOF) as client:
                assert client.get('/').status_code == 200
                assert client.get('/', headers={'Host': 'other.example.org'}).status_code == 403
                assert client.get(BASE + '/meta').status_code == 503
                deletion.reconcile(witness=deploy.ledger.head())
                response = client.get(BASE + '/meta')
                assert response.status_code == 200 and not any(response.json()['features'].values())
                assert response.json()['capture_consents'] is None
                assert 'microphone=()' in response.headers['permissions-policy']
                assert client.get(BASE + '/courses').status_code == 401
                csrf = client.get(BASE + '/auth/csrf').json()['csrf_token']

                def post(path, body):
                    return client.post(BASE + path, json=body, headers={'Origin': ORIGIN,
                        'Sec-Fetch-Site': 'same-origin', 'X-CSRF-Token': csrf, 'Idempotency-Key': str(uuid4())})

                credentials = dict(email=auth.email, password=PASSWORD, remember_me=False, device_name='VMware')
                # Correct password, pinned UUID, wrong role. No cookie is issued.
                assert post('/auth/login', credentials).status_code == 401
                assert not client.cookies.get('__Host-classroom_session')
                _, seed = install_factor(auth, role='admin')
                challenge = post('/auth/login', credentials).json()
                assert challenge['state'] == 'mfa_required' and not client.cookies.get('__Host-classroom_session')
                session = post('/auth/login/mfa', dict(factor_type='totp', challenge_id=challenge['challenge_id'],
                                                      code=pyotp.TOTP(seed).now()))
                assert session.status_code == 200 and session.json()['state'] == 'authenticated'
                csrf = session.json()['csrf_token']
                for path in ('/auth/session', '/courses', '/review-documents', '/sync/bootstrap', '/me/preferences'):
                    assert client.get(BASE + path).status_code == 200, path
                for path in ('/courses', '/auth/register', '/auth/password/forgot', '/admin/invitations',
                             '/generation-plans', '/sync/operations', '/review-documents'):
                    assert post(path, {}).status_code in (404, 405), path
                assert client.patch(BASE + '/admin/switches', json={}).status_code in (404, 405)
                service.owner = str(uuid4())
                assert client.get(BASE + '/courses').status_code == 401
                service.owner = str(auth.uid)
                assert post('/auth/logout', {}).status_code == 200
                assert client.get(BASE + '/courses').status_code == 401
                deploy.queue.close_admission()
                assert client.get(BASE + '/meta').status_code == 503
            with pg.admin.begin() as cn:
                cn.execute(sa.text("UPDATE billing_control.switches SET flags=jsonb_set(flags,'{billing}','true')"))
            with pytest.raises(ConfigurationError):
                check_policy(database)
    finally:
        database.dispose()
