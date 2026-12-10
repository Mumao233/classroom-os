from types import SimpleNamespace
import hashlib

import pytest
import sqlalchemy as sa
from fastapi.testclient import TestClient

from classroom_web.domain.auth import BrowserContext
from classroom_web.domain.data import OwnerContext
from classroom_web.domain.deletion import LedgerUnavailable
from classroom_web.infrastructure.deletion_repository import PgDeletionRepository
from deletion_support import BASE, auth, build, deploy, login, pg, seed_legacy_package_upload, services
from test_authentication import post
from test_cache_keys import bound_headers


@pytest.fixture
def account(auth, deploy, tmp_path):
    built = build(auth, deploy, tmp_path, account_deletion=True)
    with TestClient(built.app, base_url='https://testserver') as client:
        auth.client = client
        session = login(auth)
        with auth.pg.db.transaction(OwnerContext(auth.uid)) as tx:
            semester = tx.catalog.create_semester('Synthetic semester')
            course = tx.catalog.create_course(semester.id, 'Synthetic course')
            tx.catalog.create_class_session(course.id, 'Synthetic session')
        context = BrowserContext(session=client.cookies.get('__Host-classroom_session'), csrf=session['csrf_token'])
        package = dict(purpose='import_package', class_session_id=None, mime_type='application/json',
                       byte_length=2, sha256=hashlib.sha256(b'{}').hexdigest(), filename='synthetic.json')
        seed_legacy_package_upload(SimpleNamespace(service=built.service, ctx=context), package)
        preview = client.get(BASE + '/me/deletion-preview')
        assert preview.status_code == 200, preview.text
        value = preview.json()
        assert value['scope_id'] == str(auth.uid) and value['scope_type'] == 'account'
        assert value['class_session_count'] == 1 and value['media_bytes'] == 2
        body = dict(base_revision=value['revision'], confirmation_token=value['confirmation_token'])
        headers = bound_headers(auth, session, 'deleteAccount', 'account', auth.uid, body)
        yield SimpleNamespace(a=auth, service=built.deletion, session=session, body=body, headers=headers)


def submit(account):
    return post(account.a, '/me/delete', account.body, account.session['csrf_token'], **account.headers)


def state(account):
    with account.a.pg.admin.connect() as connection:
        return connection.execute(sa.text("""SELECT state,
          (SELECT count(*) FROM devices WHERE owner_id=:uid AND revoked_at IS NULL),
          (SELECT count(*) FROM auth_sessions WHERE owner_id=:uid AND revoked_at IS NULL),
          (SELECT count(*) FROM deletion_tombstones WHERE owner_id=:uid AND resource_type='account')
          FROM users WHERE id=:uid"""), {'uid': account.a.uid}).one()


def test_preview_then_submit_invalidates_old_session(account):
    response = submit(account)
    assert response.status_code == 202, response.text
    assert response.json()['scope_type'] == 'account' and response.json()['scope_id'] == str(account.a.uid)
    assert state(account) == ('erasing', 0, 0, 1)
    assert account.a.client.get(BASE + '/me/deletion-preview').status_code == 401


@pytest.mark.parametrize('invalid', ['expired', 'consumed'])
def test_proof_must_be_fresh_and_unused(account, invalid):
    with account.a.pg.admin.begin() as connection:
        key = {'key': account.headers['Idempotency-Key']}
        assert connection.scalar(sa.text("SELECT expires_at <= verified_at+interval '120 seconds' FROM reauth_proofs WHERE operation_key=:key"), key)
        fields = ("verified_at=clock_timestamp()-interval '121 seconds',expires_at=clock_timestamp()-interval '1 second'"
                  if invalid == 'expired' else 'consumed_at=clock_timestamp()')
        connection.execute(sa.text(f'UPDATE reauth_proofs SET {fields} WHERE operation_key=:key'), key)
    assert submit(account).status_code == 403
    assert state(account) == ('active', 1, 1, 0)


def test_scope_change_requires_new_preview(account):
    with account.a.pg.db.transaction(OwnerContext(account.a.uid)) as tx:
        tx.catalog.create_semester('Another synthetic semester')
    assert submit(account).status_code in (409, 422)
    assert state(account) == ('active', 1, 1, 0)


def test_ledger_unavailable_keeps_same_proof_retryable(account, monkeypatch):
    def unavailable(intent):
        raise LedgerUnavailable()

    with monkeypatch.context() as patch:
        patch.setattr(account.service.ledger, 'append', unavailable)
        response = submit(account)
    assert response.status_code == 503 and response.json()['error']['code'] == 'STORAGE_UNAVAILABLE'
    assert state(account) == ('active', 1, 1, 0)
    assert submit(account).status_code == 202


def test_reconcile_after_append_before_database_commit(account, monkeypatch):
    attempted = []

    def interrupt(repo, intent, generation, settle_seconds):
        attempted.append((intent.request_id, generation))
        raise RuntimeError('synthetic stop after append')

    with monkeypatch.context() as patch:
        patch.setattr(PgDeletionRepository, 'apply', interrupt)
        assert submit(account).status_code == 503
    assert state(account) == ('active', 1, 1, 0)
    account.service.reconcile()
    assert state(account) == ('erasing', 0, 0, 1)
    with account.a.pg.admin.connect() as connection:
        assert connection.execute(sa.text("SELECT d.id,x.ledger_generation FROM deletion_requests d JOIN deletion_executions x ON x.request_id=d.id WHERE d.owner_id=:uid AND d.scope_type='account'"), {'uid': account.a.uid}).all() == attempted
