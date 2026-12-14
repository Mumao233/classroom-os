"""VMware integration of the private HTTP boundary with real synthetic PG and object services."""
from types import SimpleNamespace
from uuid import uuid4

from fastapi.testclient import TestClient
import pyotp
import pytest
import sqlalchemy as sa

from classroom_web.application.deletion import DeletionService
from classroom_web.entrypoints.auth_grants import check_authentication_grants
from classroom_web.entrypoints.owner_http import OwnerAuth, check_policy, guard_parameters, reconcile_checkpoint, workspace
from classroom_web.entrypoints.runtime_config import ConfigurationError
from classroom_web.infrastructure.database import Database
from classroom_web.test_support import SYNTHETIC_PASSWORD
from deletion_support import BASE, SECRET_KEY, auth, contract, deploy, pg, services
from test_authentication import PASSWORD, install_factor
from test_billing_integration import installed_fee_control


ORIGIN = 'https://class.example.org'
SERIAL = '1234567890ABCDEF'
PROOF = {'X-Classroom-Serial': SERIAL, 'X-Classroom-Verify': 'SUCCESS', 'X-Classroom-Source': '192.0.2.11'}


def test_login_logging_rechecked_after_reconnect(pg):
    login = 'pr02a_private_' + uuid4().hex[:16]
    engine = sa.create_engine(pg.runtime_url.set(username=login, password=SYNTHETIC_PASSWORD),
                              hide_parameters=True)
    guard_parameters(engine)
    with pg.admin.begin() as db:
        db.exec_driver_sql(f'CREATE ROLE "{login}" LOGIN')
    try:
        for ordinary, errors in ((0, 0), (-1, 0), (0, 32)):
            with pg.admin.begin() as db:
                db.exec_driver_sql(f'ALTER ROLE "{login}" SET log_parameter_max_length={ordinary}')
                db.exec_driver_sql(f'ALTER ROLE "{login}" SET log_parameter_max_length_on_error={errors}')
            engine.dispose()
            if not (ordinary or errors):
                with engine.connect() as connection:
                    assert connection.scalar(sa.text('SELECT 1')) == 1
            else:
                with pytest.raises(ConfigurationError, match='private database'):
                    engine.connect()
    finally:
        engine.dispose()
        with pg.admin.begin() as db:
            db.exec_driver_sql(f'DROP ROLE "{login}"')


def test_owner_http_session_read_and_revocation(auth, deploy, tmp_path, monkeypatch):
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
        with installed_fee_control(pg, existing_actor=auth.uid, open_period=False) as control:
            with pytest.raises(ConfigurationError, match='current owner budget'):
                check_policy(database)
            with database.engine.connect() as cn:
                assert not cn.scalar(sa.text("""SELECT has_function_privilege(current_user,
                    'billing_api.maintain_period(uuid)','EXECUTE')"""))
            with control.operator.begin() as cn:
                for opened in (True, False):
                    result = cn.scalar(sa.text('SELECT billing_api.maintain_period(:actor)'), {'actor': auth.uid})
                    assert result['opened'] is opened and result['stage'] == 10
            check_policy(database)
            app = workspace(config, tmp_path, service, database, deletion)
            with TestClient(app, base_url=ORIGIN, client=None, headers=PROOF) as client:
                assert client.get('/').status_code == 200
                assert client.get('/', headers={'Host': 'other.example.org'}).status_code == 403
                assert client.get(BASE + '/meta').status_code == 503
                head = deploy.ledger.head()
                with pytest.raises(ConfigurationError, match='checkpoint'):
                    reconcile_checkpoint(deletion, head)
                assert deploy.queue.witness() is None and not deletion.ready
                deploy.queue.witness(head)
                later = (head[0] + 1, 'a' * 64)
                with monkeypatch.context() as patch:
                    reconcile = deletion.reconcile

                    def concurrent_statement():
                        reconcile()
                        deploy.queue.witness(later)

                    patch.setattr(deletion, 'reconcile', concurrent_statement)
                    with pytest.raises(ConfigurationError, match='admission'):
                        reconcile_checkpoint(deletion, head)
                assert deploy.queue.witness() == later and not deletion.ready
                with pytest.raises(ConfigurationError, match='checkpoint'):
                    reconcile_checkpoint(deletion, head)
                assert deploy.queue.witness() == later
                # Restore only this deliberately artificial witness on the disposable test database.
                deploy.queue.witness(head)
                reconcile_checkpoint(deletion, head)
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
                quota = client.get(BASE + '/me/quota')
                assert quota.status_code == 200 and quota.json()['buckets']
                assert not quota.json()['asr_enabled'] and not quota.json()['ai_enabled']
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
