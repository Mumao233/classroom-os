"""Exercise the Alpha upgrade and rollback with the VMware PostgreSQL fixture."""
from contextlib import ExitStack, contextmanager
from dataclasses import replace
from hashlib import sha256
import json
from secrets import token_bytes, token_urlsafe
from uuid import uuid4

from fastapi.testclient import TestClient
import pyotp
import pytest
import sqlalchemy as sa

from classroom_web.entrypoints import alpha_beta, text_beta
from classroom_web.entrypoints.http import PREFIX
from classroom_web.entrypoints.runtime_config import ConfigurationError
from classroom_web.entrypoints.text_beta_config import TextConfig, _check_frontend as check_text
from classroom_web.test_support import SYNTHETIC_PASSWORD
from conftest import ROOT
from test_text_beta import (CONTRACT, ORIGIN, SOURCE, _activate, _frontend, _isolated as _text_isolated,
                            _login, _post, _read, _student, _write_note)


def _offline_transition(db, urls, mode):
    sql = (ROOT / 'tools/pr12c/alpha/offline.sql').read_text(encoding='utf-8')
    db.execute(sa.text("SELECT set_config('classroom.offline', :mode, true)"), {'mode': mode})
    db.exec_driver_sql(sql.replace('classroom_text_session', urls['session'].username),
                       execution_options={'no_parameters': True})


def _cache(db, urls, enabled):
    # Pass through the exact previous release in both directions.
    for mode in (('upgrade', 'history') if enabled else ('history-rollback', 'rollback')):
        _offline_transition(db, urls, mode)


def _cloud(db, database, urls, enabled):
    assert database.name.startswith('pr02a_test_') and urls['gateway'].username.startswith('pr02a_observer_')
    sql = (ROOT / 'tools/pr12c/alpha/cloud.sql').read_text(encoding='utf-8')
    sql = sql.replace('classroom_text_gateway', urls['gateway'].username).replace('classroom_text', database.name)
    db.exec_driver_sql("SET LOCAL classroom.alpha_cloud = 'upgrade'" if enabled
                       else "SET LOCAL classroom.alpha_cloud = 'rollback'")
    db.exec_driver_sql(sql, execution_options={'no_parameters': True})


def _manage(db, database, urls, enabled):
    assert database.name.startswith('pr02a_test_') and urls['gateway'].username.startswith('pr02a_observer_')
    sql = (ROOT / 'tools/pr12c/alpha/manage.sql').read_text(encoding='utf-8')
    sql = sql.replace('classroom_text_gateway', urls['gateway'].username).replace('classroom_text', database.name)
    db.exec_driver_sql("SET LOCAL classroom.alpha_manage = 'upgrade'" if enabled
                       else "SET LOCAL classroom.alpha_manage = 'rollback'")
    db.exec_driver_sql(sql, execution_options={'no_parameters': True})


@contextmanager
def _isolated(pg, *, history=True):
    gateway = 'pr02a_observer_' + uuid4().hex
    try:
        with _text_isolated(pg) as (database, beta, urls):
            assert database.name.startswith('pr02a_test_')
            source = (ROOT / 'tools/pr12c/alpha/gateway.sql').read_text(encoding='utf-8')
            sql = source.replace('classroom_text_gateway', gateway).replace('classroom_text', database.name)
            observer = database.runtime_url.set(username=gateway, password=SYNTHETIC_PASSWORD)
            urls = dict(urls, gateway=observer)
            with database.admin.begin() as db:
                db.exec_driver_sql(sql, execution_options={'no_parameters': True})
                db.exec_driver_sql(f'ALTER ROLE "{gateway}" LOGIN')
                _manage(db, database, urls, True)
                _cloud(db, database, urls, True)
                _offline_transition(db, urls, 'upgrade')
                if history:
                    _offline_transition(db, urls, 'history')
            yield database, beta, urls
    finally:
        with pg.admin.begin() as db:
            db.exec_driver_sql(f'DROP ROLE IF EXISTS "{gateway}"')


def _site(tmp_path):
    directory = _frontend(tmp_path)
    index = directory / 'index.html'
    index.write_bytes(index.read_bytes().replace(b'text-only', b'alpha-beta'))
    return directory


def _config(tmp_path, beta, urls):
    keys = dict(encryption=beta.encryption_key, commitment=beta.commitment_key, cursor=token_bytes(32),
                cache=token_bytes(32))
    return TextConfig(ORIGIN, _site(tmp_path), json.loads(CONTRACT.read_bytes()), 'v1',
                      urls, keys, beta.policy.path, beta.policy.approval)


def test_alpha_bundle_and_legacy_release_are_distinct(tmp_path):
    frontend = _site(tmp_path)

    def manifest():
        return {p.relative_to(frontend).as_posix(): sha256(p.read_bytes()).hexdigest()
                for p in frontend.rglob('*') if p.is_file()}

    module = frontend / 'assets/index-12345678.js'
    module.write_bytes(b'navigator.mediaDevices.getUserMedia')
    approved = manifest()
    alpha_beta._check_frontend(frontend, approved)
    with pytest.raises(ConfigurationError):
        check_text(frontend, approved)
    module.write_bytes(b'void 1')
    with pytest.raises(ConfigurationError):
        alpha_beta._check_frontend(frontend, approved)
    for marker in (b'mockServiceWorker', b'__classroomMock', b'MOCK-01', '此构建使用合成音频'.encode()):
        module.write_bytes(marker)
        with pytest.raises(ConfigurationError):
            alpha_beta._check_frontend(frontend, manifest())
    module.write_bytes(b'void 0')
    index = frontend / 'index.html'
    index.write_bytes(index.read_bytes().replace(b'alpha-beta', b'text-only'))
    with pytest.raises(ConfigurationError):
        alpha_beta._check_frontend(frontend, manifest())


@contextmanager
def _client(factory, config, state):
    with ExitStack() as stack:
        app = factory(config, state, stack)
        with TestClient(app, base_url=ORIGIN, client=None, headers=SOURCE) as client:
            yield client
            assert not app.app.state.errors


def _patch(client, path, csrf, **body):
    headers = {'Origin': ORIGIN, 'Sec-Fetch-Site': 'same-origin', 'X-CSRF-Token': csrf,
               'Idempotency-Key': str(uuid4())}
    return client.patch(PREFIX + path, headers=headers, json=body)


def _admin_login(client, database, account, *, pending):
    preauth, challenge = _login(client, account)
    assert challenge.json()['state'] == 'mfa_required'
    assert client.get(PREFIX + '/auth/session').status_code == 401
    with database.admin.connect() as db:
        step = db.scalar(sa.text('SELECT floor(extract(epoch FROM clock_timestamp())/30)::bigint')) + 1
    otp = pyotp.TOTP(account['totp']).at(step * 30)
    response = _post(client, '/auth/login/mfa', preauth, dict(factor_type='totp', code=otp,
                     challenge_id=challenge.json()['challenge_id']))
    assert response.status_code == 200 and response.json()['user']['role'] == 'admin'
    assert client.get(PREFIX + '/auth/session').headers['x-password-change-required'] == str(int(pending))
    return response.json()['csrf_token']


def _admin_paths(student):
    return ('/admin/users', '/admin/invitations', '/admin/usage', '/admin/switches',
            '/admin/health', '/admin/audit', f'/admin/users/{student}/quota')


def test_alpha_activation_and_observer_privileges(pg, tmp_path):
    with _isolated(pg) as (database, beta, urls):
        config = _config(tmp_path, beta, urls)
        with _client(alpha_beta.workspace, config, tmp_path) as client:
            csrf = _student(client, beta.accounts[1], initial=True)['csrf_token']
            for path in ('/me/sessions', '/me/devices', '/me/quota', '/me/preferences', '/search?q=lesson',
                         '/notifications', '/tasks', '/questions', '/sync/bootstrap', '/me/cache-recovery'):
                assert _read(client, path, csrf).status_code == 403, path
            assert _patch(client, '/me', csrf, base_revision=1, nickname='Blocked').status_code == 403
            student = _read(client, '/me', csrf).json()['id']
            assert _post(client, '/auth/logout', csrf, {}).status_code == 200
            client.cookies.clear()
            csrf = _admin_login(client, database, beta.accounts[0], pending=True)
            for path in _admin_paths(student):
                assert _read(client, path, csrf).status_code == 403, path
            body = dict(user_id=student, bucket_kind='summary_month_count', period_start='2026-01-01T00:00:00+08:00',
                        additional_units=1, reason='Synthetic')
            assert _post(client, '/admin/quota-adjustments', csrf, body).status_code == 403
            assert _patch(client, '/admin/users/' + student, csrf, status='disabled', base_revision=1,
                          reason='Synthetic').status_code == 403
            trust = dict(device_name='Synthetic', consent_version='tbd03-20261209', trust_confirmed=True)
            assert _post(client, '/me/devices/trust', csrf, trust).status_code == 403
            for path in ('/auth/register', '/auth/mfa/disable', '/ws-tickets', '/me/delete', '/media/uploads',
                         '/exports', '/admin/invitations', '/me/cache-recovery',
                         '/class-sessions/' + str(uuid4()) + '/generation-plans',
                         '/class-sessions/' + str(uuid4()) + '/capture/acquire'):
                assert _post(client, path, csrf, {}).status_code in (404, 405), path
            assert _patch(client, '/admin/switches', csrf).status_code in (404, 405)
        with database.admin.begin() as db:
            db.exec_driver_sql(f'GRANT EXECUTE ON FUNCTION billing_api.apply_admin(jsonb) TO "{urls["gateway"].username}"')
        with pytest.raises(ConfigurationError, match='observer grants'), ExitStack() as stack:
            alpha_beta.workspace(config, tmp_path, stack)


def test_alpha_upgrade_existing_sessions_learning_admin_and_rollback(pg, tmp_path):
    with _isolated(pg) as (database, beta, urls):
        config = _config(tmp_path, beta, urls)
        previous = replace(config, frontend=_frontend(tmp_path / 'old'),
                           database={k: v for k, v in urls.items() if k != 'gateway'})
        # Simulate a pre-existing administrator whose first password was changed.
        admin = dict(beta.accounts[0], password=token_urlsafe(24))
        with database.admin.begin() as db:
            _cloud(db, database, urls, False)
            _cache(db, urls, False)
            _manage(db, database, urls, False)
            db.execute(sa.text("""UPDATE public.users SET security_epoch=security_epoch+1,
                password_hash=:phc WHERE role='admin'"""), {'phc': beta.crypto.hash(admin['password'])})
        with _client(text_beta.workspace, previous, tmp_path) as old:
            assert not any(old.get(PREFIX + '/meta').json()['features'].values())
            user, csrf = _activate(old, beta.accounts[1])
            _, course, room, document, revision = _write_note(old, csrf)
            cookies = old.cookies
        with database.admin.begin() as db:
            _manage(db, database, urls, True)
            _cache(db, urls, True)
            _cloud(db, database, urls, True)
        with _client(alpha_beta.workspace, config, tmp_path) as client:
            client.cookies.update(cookies)
            assert client.get(PREFIX + '/auth/session').headers['x-password-change-required'] == '0'
            for path in ('/dashboard', '/courses', '/classrooms', '/review', '/settings', '/account/security',
                         '/admin', '/notifications', '/search', '/feedback', '/tasks'):
                page = client.get(path)
                assert page.status_code == 200 and b'alpha-beta' in page.content
                assert page.headers['permissions-policy'] == 'microphone=(self), camera=(), geolocation=()'
            meta = client.get(PREFIX + '/meta').json()
            assert {k for k, enabled in meta['features'].items() if enabled} == {'trusted_cache', 'cache_recovery'}
            assert meta['capture_consents'] is None
            assert _read(client, revision, csrf).json()['body_markdown'] == '持久内容，第二稿'
            me = _read(client, '/me', csrf).json()
            assert _patch(client, '/me', csrf, base_revision=me['revision'], nickname='Synthetic').status_code == 200
            for path in ('/me/sessions', '/me/devices', '/me/quota', '/me/preferences', '/notifications', '/me/cache-recovery',
                         '/sync/bootstrap', room + '/slides', room + '/marks', '/search?q=lesson',
                         '/tasks?class_session_id=' + room.split('/')[-1],
                         '/questions?class_session_id=' + room.split('/')[-1]):
                assert client.get(PREFIX + path).status_code == 403, path
                assert _read(client, path, csrf).status_code == 200, path
            for path in _admin_paths(me['id']):
                assert _read(client, path, csrf).status_code == 403, path
            assert not _read(client, '/me/quota', csrf).json()['ai_enabled']
            prefs = _read(client, '/me/preferences', csrf).json()
            assert _patch(client, '/me/preferences', csrf, base_revision=prefs['revision'], theme='night').status_code == 200
            materials = course + '/materials'
            first = _read(client, materials, csrf).json()['items'][0]
            body = dict(base_revision=first['revision'], syllabus='第一讲', glossary=[], language='zh')
            assert _post(client, materials, csrf, body).status_code == 201
            mark = dict(kind='important', note='需复习', anchor=dict(
                kind='review_revision', document_id=document.split('/')[-1], revision_id=revision.split('/')[-1],
                content_sha256=sha256('持久内容，第二稿'.encode()).hexdigest()))
            response = _post(client, room + '/marks', csrf, mark)
            assert response.status_code == 201
            mark_path = '/marks/' + response.json()['id']
            assert _patch(client, mark_path, csrf, base_revision=1, note='已复习').status_code == 200
            results = _read(client, '/search?q=持久内容', csrf).json()['items']
            assert any(hit['revision_id'] == revision.split('/')[-1] for hit in results)
            feedback = dict(build_id='v1', category='other', description='Synthetic feedback',
                            request_id=None, confirmed_excerpt='', confirm_send_excerpt=False)
            assert _post(client, '/feedback', csrf, feedback).status_code == 202
            # A still-open page from the previous release can save after the upgrade.
            detail = _read(client, document, csrf).json()
            edit = dict(base_revision=detail['revision'], base_content_revision_id=revision.split('/')[-1],
                        draft_id=str(uuid4()), body_markdown='升级后保存', personal_note='')
            result = _post(client, document + '/personal-revisions', csrf, edit)
            assert result.status_code == 201
            latest = '/review-revisions/' + result.json()['id']
            assert _post(client, '/auth/logout', csrf, {}).status_code == 200
            _, another = _activate(client, beta.accounts[2])
            for path in (latest, materials, mark_path, room + '/slides'):
                assert _read(client, path, another).status_code == 404, path
            assert _read(client, '/search?q=升级后保存', another).json()['items'] == []
            assert _post(client, '/auth/logout', another, {}).status_code == 200
            client.cookies.clear()
            admin_csrf = _admin_login(client, database, admin, pending=False)
            for path in _admin_paths(me['id']):
                assert client.get(PREFIX + path).status_code == 403, path
                assert _read(client, path, admin_csrf).status_code == 200, path
            assert len(_read(client, '/admin/users', admin_csrf).json()['items']) == 11
            health = _read(client, '/admin/health', admin_csrf).json()
            assert health['database'] == 'healthy' and health['objects'] == 'unavailable'
            assert _read(client, latest, admin_csrf).status_code == 404
            assert _post(client, '/auth/logout', admin_csrf, {}).status_code == 200
            session = _student(client, user, initial=False)
            csrf, device, key = session['csrf_token'], session['device_id'], str(uuid4())
            assert _read(client, mark_path, csrf).json()['note'] == '已复习'
            assert _read(client, materials, csrf).json()['items'][0]['syllabus'] == '第一讲'
            assert _read(client, '/me/preferences', csrf).json()['theme'] == 'night'
            operation = dict(purpose='revokeDevice', target=dict(kind='device', id=device),
                             candidate_parameters=dict(idempotency_key=key, body={}))
            proof = _post(client, '/auth/reauth', csrf, dict(password=user['password'], operation=operation))
            assert proof.status_code == 200
            bound = {'Idempotency-Key': key, 'X-Reauth-Token': proof.json()['reauth_token']}
            assert _post(client, '/me/devices/' + device + '/revoke', csrf, {}, **bound).status_code == 200
            assert _read(client, latest, csrf).status_code == 401
        with database.admin.begin() as db:
            _cloud(db, database, urls, False)
            _cache(db, urls, False)
            _manage(db, database, urls, False)
        with _client(text_beta.workspace, previous, tmp_path) as old:
            csrf = _student(old, user, initial=False)['csrf_token']
            assert _read(old, latest, csrf).json()['body_markdown'] == '升级后保存'
            assert old.get(PREFIX + '/admin/users').status_code == 404
            assert 'microphone=()' in old.get('/').headers['permissions-policy']
