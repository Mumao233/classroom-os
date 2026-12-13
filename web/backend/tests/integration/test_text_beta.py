"""Text beta on a fresh, migrated VMware PostgreSQL instance with synthetic credentials."""
from contextlib import ExitStack, contextmanager
from hashlib import sha256
import json
from secrets import token_bytes, token_urlsafe
from uuid import uuid4

from fastapi.testclient import TestClient
import pyotp
import pytest
import sqlalchemy as sa

from classroom_web.entrypoints.http import PREFIX
from classroom_web.entrypoints.runtime_config import ConfigurationError
from classroom_web.entrypoints.text_beta import workspace
from classroom_web.entrypoints.text_beta_config import TextConfig, _check_frontend
from classroom_web.entrypoints.text_beta_install import ROLES, admit_text, install_guards, role_sql
from classroom_web.infrastructure.billing_schema import candidate_ddl, integration_ddl
from classroom_web.test_support import SYNTHETIC_PASSWORD
from conftest import ROOT, migrated_database
from test_beta_accounts import launched_beta


ORIGIN = 'https://class.example.org'
SOURCE = {'X-Classroom-Source': '192.0.2.8'}
CONTRACT = ROOT / 'docs/web-alpha/architecture/contracts/openapi.json'
TEMPLATE = ROOT / 'tools/pr12c/owner/roles.sql'


def _frontend(tmp_path):
    frontend = tmp_path / 'frontend'
    (frontend / 'assets').mkdir(parents=True)
    (frontend / 'assets/index-12345678.js').write_bytes(b'void 0')
    (frontend / 'index.html').write_bytes(
        b'<meta name="classroom-build" content="v1"><meta name="classroom-access" content="text-only">'
        b'<script type="module" src="/assets/index-12345678.js"></script>')
    return frontend


def test_only_verified_text_bundle(tmp_path):
    frontend = _frontend(tmp_path)

    def manifest():
        return {p.relative_to(frontend).as_posix(): sha256(p.read_bytes()).hexdigest()
                for p in frontend.rglob('*') if p.is_file()}

    approved = manifest()
    _check_frontend(frontend, approved)
    module = frontend / 'assets/index-12345678.js'
    module.write_bytes(b'void 1')
    with pytest.raises(ConfigurationError):
        _check_frontend(frontend, approved)
    module.write_bytes(b'navigator.mediaDevices.getUserMedia')
    with pytest.raises(ConfigurationError):
        _check_frontend(frontend, manifest())
    module.write_bytes(b'void 0')
    index = frontend / 'index.html'
    index.write_bytes(index.read_bytes().replace(b'text-only', b'owner-only'))
    with pytest.raises(ConfigurationError):
        _check_frontend(frontend, manifest())


@contextmanager
def _isolated(pg):
    prefix = 'pr02a_text_' + uuid4().hex[:12] + '_'
    try:
        with migrated_database() as database:
            with database.admin.begin() as db:
                db.exec_driver_sql(candidate_ddl() + integration_ddl(), execution_options={'no_parameters': True})
                db.exec_driver_sql('UPDATE public.identity_capacity SET registration_enabled=false WHERE id=1')
                sql = role_sql(TEMPLATE).replace('classroom_text_', prefix)
                with pytest.raises(sa.exc.DBAPIError, match='owner role provisioning refused'), db.begin_nested():
                    db.exec_driver_sql(sql, execution_options={'no_parameters': True})
                sql = sql.replace("'classroom_text'", f"'{database.name}'")
                db.exec_driver_sql(sql, execution_options={'no_parameters': True})
                install_guards(db)
                for role in ('runtime', 'session', 'verifier', 'period'):
                    db.exec_driver_sql(f'ALTER ROLE "{prefix}{role}" LOGIN')
            with pytest.raises(ConfigurationError), database.admin.begin() as db:
                admit_text(db)
            with database.admin.begin() as db:
                db.exec_driver_sql("SELECT public.classroom_web_state_ledger_witness(0,repeat('0',64))")
                with pytest.raises(sa.exc.IntegrityError), db.begin_nested():
                    db.exec_driver_sql("UPDATE billing_control.switches SET flags=jsonb_set(flags,'{billing}','true')")
                with pytest.raises(sa.exc.IntegrityError), db.begin_nested():
                    db.exec_driver_sql('UPDATE public.identity_capacity SET registration_enabled=true')
            with database.admin.begin() as db:
                admit_text(db)
            with launched_beta(database) as beta:
                urls = {role: database.runtime_url.set(username=prefix + role, password=SYNTHETIC_PASSWORD)
                        for role in ('runtime', 'session', 'verifier', 'period')}
                period = sa.create_engine(urls.pop('period'), hide_parameters=True, poolclass=sa.pool.NullPool)
                try:
                    with database.admin.begin() as db:
                        actor = db.scalar(sa.text("SELECT id FROM public.users WHERE role='admin'"))
                    for expected in (True, False):
                        with period.begin() as db:
                            policy = db.scalar(sa.text('SELECT billing_api.maintain_period(:actor)'), {'actor': actor})
                            assert policy['stage'] == 10 and policy['opened'] is expected
                    yield database, beta, urls
                finally:
                    period.dispose()
    finally:
        with pg.admin.begin() as db:
            for role in ROLES:
                db.exec_driver_sql(f'DROP ROLE IF EXISTS "{prefix}{role}"')


def _post(client, path, csrf, body, **extra):
    headers = {'Origin': ORIGIN, 'Sec-Fetch-Site': 'same-origin', 'X-CSRF-Token': csrf,
               'Idempotency-Key': str(uuid4()), **extra}
    return client.post(PREFIX + path, headers=headers, json=body)


def _read(client, path, csrf):
    return client.get(PREFIX + path, headers={'X-CSRF-Token': csrf})


def _login(client, account):
    csrf = client.get(PREFIX + '/auth/csrf').json()['csrf_token']
    body = dict(email=account['login'], password=account['password'], device_name='VMware', remember_me=False)
    response = _post(client, '/auth/login', csrf, body)
    assert response.status_code == 200
    return csrf, response


def _student(client, account, *, initial):
    _, response = _login(client, account)
    assert response.json()['state'] == 'authenticated'
    cookie = response.headers['set-cookie'].lower()
    assert cookie.startswith('__host-classroom_session=') and 'secure' in cookie and 'httponly' in cookie
    assert 'samesite=lax' in cookie and 'path=/' in cookie and 'domain=' not in cookie
    session = client.get(PREFIX + '/auth/session')
    assert session.status_code == 200
    assert session.headers['x-password-change-required'] == ('1' if initial else '0')
    assert session.json()['csrf_token'] == response.json()['csrf_token']
    assert session.json()['user']['email'] == account['login']
    return session.json()


def _activate(client, account):
    session = _student(client, account, initial=True)
    csrf, key = session['csrf_token'], str(uuid4())
    assert _read(client, '/me', csrf).status_code == 200
    assert _read(client, '/semesters', csrf).status_code == 403
    assert _read(client, '/review-documents', csrf).status_code == 403
    assert _post(client, '/semesters', csrf, {'name': 'pending'}).status_code == 403

    def reauth(new_password):
        operation = dict(purpose='changePassword', target=dict(kind='account', id=session['user']['id']),
                         candidate_parameters=dict(idempotency_key=key, body=dict(new_password=new_password)))
        return _post(client, '/auth/reauth', csrf, dict(password=account['password'], operation=operation))

    assert reauth(account['password']).status_code == 422
    changed = token_urlsafe(24)
    proof = reauth(changed)
    assert proof.status_code == 200
    bound = {'Idempotency-Key': key, 'X-Reauth-Token': proof.json()['reauth_token']}
    assert _post(client, '/auth/password/change', csrf, {'new_password': changed}, **bound).status_code == 200
    assert client.get(PREFIX + '/auth/session').status_code == 401
    active = dict(account, password=changed)
    return active, _student(client, active, initial=False)['csrf_token']


def _write_note(client, csrf):
    def create(path, **body):
        response = _post(client, path, csrf, body)
        assert response.status_code == 201, (path, response.status_code)
        return response.json()['id']

    semester = create('/semesters', name='第一学期')
    course = create('/courses', semester_id=semester, name='经济学')
    room = create('/class-sessions', course_id=course, title='第一课')
    note = create('/review-documents', class_session_id=room, title='随堂笔记', body_markdown='初稿',
                  draft_id=str(uuid4()))
    document = '/review-documents/' + note
    initial = _read(client, document, csrf).json()
    first = initial['latest_personal_revision_id']
    assert _read(client, '/review-revisions/' + first, csrf).json()['body_markdown'] == '初稿'
    edit = dict(base_revision=initial['revision'], base_content_revision_id=first,
                draft_id=str(uuid4()), body_markdown='持久内容，第二稿', personal_note='')
    key = {'Idempotency-Key': str(uuid4())}
    target = document + '/personal-revisions'
    result = _post(client, target, csrf, edit, **key)
    assert result.status_code == 201
    revision = result.json()['id']
    assert _post(client, target, csrf, edit, **key).json()['id'] == revision
    stale = dict(edit, body_markdown='旧标签页的编辑', draft_id=str(uuid4()))
    conflict = _post(client, target, csrf, stale)
    assert conflict.status_code == 409 and conflict.json()['error']['code'] == 'REVISION_CONFLICT'
    assert _read(client, document, csrf).json()['latest_personal_revision_id'] == revision
    return ('/semesters/' + semester, '/courses/' + course, '/class-sessions/' + room,
            document, '/review-revisions/' + revision)


def test_text_beta_session_persistence_isolation_and_admission(pg, tmp_path):
    with _isolated(pg) as (database, beta, urls), ExitStack() as stack:
        keys = dict(encryption=beta.encryption_key, commitment=beta.commitment_key, cursor=token_bytes(32))
        config = TextConfig(ORIGIN, _frontend(tmp_path), json.loads(CONTRACT.read_bytes()), 'v1',
                            urls, keys, beta.policy.path, beta.policy.approval)
        app = workspace(config, tmp_path, stack)
        with TestClient(app, base_url=ORIGIN, client=None, headers=SOURCE) as client:
            assert client.get('/').status_code == 200
            assert client.get('/', headers={'Host': 'other.example.org'}).status_code == 403
            assert client.get('/', headers={'X-Classroom-Source': 'invalid'}).status_code == 403
            tcp = TestClient(app, base_url=ORIGIN, headers=SOURCE)
            stack.callback(tcp.close)
            assert tcp.get('/').status_code == 403
            meta = client.get(PREFIX + '/meta')
            assert meta.status_code == 200 and not any(meta.json()['features'].values())
            assert 'microphone=()' in meta.headers['permissions-policy']
            assert client.get(PREFIX + '/auth/session').status_code == 401
            for path in ('/auth/register', '/auth/password/forgot', '/auth/mfa/disable', '/admin/invitations',
                         '/ws-tickets', '/me/delete', '/media/uploads', '/sync/operations', '/questions',
                         '/class-sessions/' + str(uuid4()) + '/capture/acquire',
                         '/class-sessions/' + str(uuid4()) + '/generation-plans'):
                assert _post(client, path, 'unused', {}).status_code in (404, 405)
            assert client.patch(PREFIX + '/admin/switches', json={}).status_code in (404, 405)

            first, csrf = _activate(client, beta.accounts[1])
            assert client.get(PREFIX + '/courses').status_code == 403
            assert _post(client, '/semesters', csrf, {'name': 'bad'}, Origin='https://invalid.test').status_code == 403
            assert _post(client, '/semesters', 'invalid', {'name': 'bad'}).status_code == 403
            paths = _write_note(client, csrf)
            assert _post(client, '/auth/logout', csrf, {}).status_code == 200
            assert _read(client, paths[-1], csrf).status_code == 401
            _, another = _activate(client, beta.accounts[2])
            assert _read(client, '/semesters', csrf).status_code == 403
            for path in paths:
                assert _read(client, path, another).status_code == 404
            assert _read(client, '/review-documents?kind=note&limit=100', another).json()['items'] == []
            assert _post(client, '/auth/logout', another, {}).status_code == 200
            # Reconnect every SQL pool to demonstrate persistence beyond pooled connections.
            app.app.state.auth.database.dispose()
            app.app.state.auth.repository.dispose()
            fresh = _student(client, first, initial=False)['csrf_token']
            for path in paths:
                assert _read(client, path, fresh).status_code == 200
            for path in ('/semesters?limit=100', '/courses?archived=false&limit=100',
                         '/class-sessions?limit=100', '/review-documents?kind=note&limit=100'):
                assert len(_read(client, path, fresh).json()['items']) == 1
            assert _read(client, paths[-1], fresh).json()['body_markdown'] == '持久内容，第二稿'
            assert _post(client, '/auth/logout', fresh, {}).status_code == 200

            client.cookies.clear()
            admin = beta.accounts[0]
            preauth, challenge = _login(client, admin)
            assert challenge.json()['state'] == 'mfa_required' and not client.cookies.get('__Host-classroom_session')
            assert client.get(PREFIX + '/auth/session').status_code == 401
            with database.admin.connect() as db:
                # The current step may already have been used to bootstrap this synthetic administrator.
                step = db.scalar(sa.text('SELECT floor(extract(epoch FROM clock_timestamp())/30)::bigint')) + 1
            otp = pyotp.TOTP(admin['totp']).at(step * 30)
            auth = _post(client, '/auth/login/mfa', preauth, dict(factor_type='totp', code=otp,
                                                                  challenge_id=challenge.json()['challenge_id']))
            assert auth.status_code == 200 and auth.json()['user']['role'] == 'admin'
            assert client.get(PREFIX + '/auth/session').headers['x-password-change-required'] == '1'
            assert _read(client, '/courses', auth.json()['csrf_token']).status_code == 403
            assert not app.app.state.errors
            with database.admin.begin() as db:
                db.exec_driver_sql("SELECT public.classroom_web_state_ledger_witness(1,repeat('a',64))")
            assert client.get(PREFIX + '/auth/session').status_code == 503
            with pytest.raises(ConfigurationError), database.admin.begin() as db:
                admit_text(db)
