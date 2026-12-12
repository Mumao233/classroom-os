from contextlib import ExitStack, contextmanager
import hashlib
import time
from types import SimpleNamespace
from uuid import uuid4

import pytest
import sqlalchemy as sa
from botocore.exceptions import ClientError, ReadTimeoutError
from fastapi.testclient import TestClient

from classroom_web.domain.auth import AuthRejected, BrowserContext
from classroom_web.domain.data import OwnerContext
from classroom_web.domain.deletion import DeletionIntent
from classroom_web.infrastructure.deletion_repository import PgDeletionRepository
from deletion_support import BASE, auth, build, deploy, ledger_store, login, pg, seed_legacy_package_upload, services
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
        yield SimpleNamespace(a=auth, service=built.deletion, worker=built.worker,
                              session=session, body=body, headers=headers)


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


def test_seal_destroys_live_and_historical_envelopes_and_cancels_reminders_with_recovery_off(account):
    admin = account.a.pg.admin
    ids = dict(owner=account.a.uid, current=account.session['device_id'], source=uuid4(),
               live_key=uuid4(), old_key=uuid4(), envelope=b's' * 61)
    with admin.begin() as c:
        assert not c.scalar(sa.text('SELECT public.classroom_web_cache_history_enabled()'))
        c.execute(sa.text("INSERT INTO devices(id,owner_id,device_name) VALUES(:source,:owner,'Prior synthetic device')"), ids)
        c.execute(sa.text("""
            INSERT INTO cache_keys(id,owner_id,device_id,purpose,key_version,kek_version,wrapped_dek,superseded_at,destroy_at)
            VALUES (:live_key,:owner,:current,'draft',1,'fixture',:envelope,NULL,NULL),
                   (:old_key,:owner,:source,'draft',1,'fixture',:envelope,now()-interval '720 hours',now()+interval '3600 hours')
        """), ids)
        c.exec_driver_sql("""UPDATE identity_control.cache_policy SET enabled=true,history_enabled=true,
            policy_revision='synthetic-erasure',reauth_window_seconds=120""")
        assert c.scalar(sa.text('SELECT public.classroom_web_sweep_cache_keys(10)')) == 1
        # Seed the exact persisted state after a dispatcher claimed and encrypted
        # the digest, before transport. No message leaves this fixture.
        assert c.execute(sa.text("""UPDATE identity_control.cache_recovery_mail SET state='sending',attempts=1,
            lease_id=gen_random_uuid(),lease_until=now()+interval '1 minute',encrypted_payload=:envelope
            WHERE owner_id=:owner AND state='waiting'"""), ids).rowcount == 1
        c.exec_driver_sql('UPDATE identity_control.cache_policy SET enabled=false,history_enabled=false')
    response = submit(account)
    assert response.status_code == 202, response.text
    with admin.begin() as c:
        assert not c.scalar(sa.text('SELECT public.classroom_web_cache_history_enabled()'))
        assert c.execute(sa.text("""SELECT count(*),count(destroyed_at),count(wrapped_dek) FROM cache_keys
            WHERE owner_id=:owner AND id IN (:live_key,:old_key)"""), ids).one() == (2,2,0)
        assert c.execute(sa.text("""SELECT message_code,resolved_at IS NOT NULL FROM notifications
            WHERE owner_id=:owner AND object_id=:old_key"""), ids).one() == ('CACHE_KEY_RECOVERY_DUE',True)
        assert c.execute(sa.text("""SELECT state,lease_id,lease_until,encrypted_payload FROM identity_control.cache_recovery_mail
            WHERE owner_id=:owner"""), ids).one() == ('discarded',None,None,None)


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


@pytest.mark.parametrize(('status', 'code'), [(403, 'AccessDenied'), (400, 'InvalidDigest'), (405, 'MethodNotAllowed')])
def test_ledger_unavailable_keeps_same_proof_retryable(account, monkeypatch, status, code):
    def rejected(**kwargs):
        raise ClientError({'Error': {'Code': code}, 'ResponseMetadata': {'HTTPStatusCode': status}}, 'PutObject')

    with monkeypatch.context() as patch:
        patch.setattr(account.service.ledger._bounded, 'put_object', rejected)
        response = submit(account)
    assert response.status_code == 503 and response.json()['error']['code'] == 'STORAGE_UNAVAILABLE'
    assert response.json()['error']['retryable'] is True
    assert state(account) == ('active', 1, 1, 0)
    assert submit(account).status_code == 202


def test_ledger_mutex_obeys_http_deadline_and_releases_account_lock(account):
    ledger = account.service.ledger
    # Hold the mutex until after the response. A detached worker waiting past
    # HTTP timeout could otherwise still consume the proof and erase the account.
    with ledger._lock:
        response = submit(account)
        assert response.status_code == 503 and response.json()['error']['code'] == 'STORAGE_UNAVAILABLE'
        with account.a.pg.admin.begin() as connection:
            assert connection.scalar(sa.text('SELECT id FROM users WHERE id=:uid FOR UPDATE NOWAIT'),
                                     {'uid': account.a.uid}) == account.a.uid
    assert state(account) == ('active', 1, 1, 0)
    assert submit(account).status_code == 202


@pytest.mark.parametrize('failure', [
    'lost_reply_after_put', 'lost_reply_without_put', 'deadline_after_put', 'server_error', 'service_unavailable',
])
def test_uncertain_append_fences_authorized_account_until_reconcile(account, deploy, tmp_path, monkeypatch, failure):
    ledger = account.service.ledger
    put_object = ledger._bounded.put_object
    landed = failure in ('lost_reply_after_put', 'deadline_after_put')

    def uncertain(**kwargs):
        if landed:
            reply = put_object(**kwargs)
            if failure == 'deadline_after_put':
                ledger._local.deadline = time.monotonic()
                return reply
        if failure in ('server_error', 'service_unavailable'):
            status, code = (500, 'InternalError') if failure == 'server_error' else (503, 'SlowDown')
            raise ClientError({'Error': {'Code': code}, 'ResponseMetadata': {'HTTPStatusCode': status}}, 'PutObject')
        raise ReadTimeoutError(endpoint_url=ledger.endpoint)

    with monkeypatch.context() as patch:
        patch.setattr(ledger._bounded, 'put_object', uncertain)
        response = submit(account)
    assert response.status_code == 503 and response.json()['error']['code'] == 'RESULT_UNKNOWN'
    assert response.json()['error']['retryable'] is False
    assert state(account) == ('erasing', 0, 0, 1)
    assert account.a.client.get(BASE + '/auth/session').status_code == 401
    intent = DeletionIntent.for_scope(account.a.uid, 'account', account.a.uid)

    def execution():
        return [row['ledger_generation'] for row in account.service.queue.ledger_state()
                if row['intent_id'] == intent.intent_id]

    assert execution() == [None]
    assert len([e for e in ledger.entries() if e.intent == intent]) == int(landed)
    account.worker.drain()
    assert state(account) == ('erasing', 0, 0, 1)

    # A new adapter and a new service start with no process-local knowledge of the PUT.
    fresh_ledger = ledger_store(deploy.services, deploy.ledger_bucket)
    restarted = build(account.a, deploy, tmp_path, ledger=fresh_ledger, reconcile=False).deletion
    assert not restarted.ready
    assert restarted.reconcile()['unresolved'] == [] and restarted.ready
    entry, = [e for e in fresh_ledger.entries() if e.intent == intent]
    assert execution() == [entry.generation]
    assert restarted.reconcile()['unresolved'] == []
    account.worker.drain()
    assert state(account)[0] == 'erased'


@pytest.mark.parametrize('failure', ['apply', 'commit'])
def test_reconcile_after_append_before_database_commit(account, monkeypatch, failure):
    authorized = account.service.database.authorized_transaction

    def interrupt(repo, intent, generation, settle_seconds):
        raise RuntimeError('synthetic stop after append')

    @contextmanager
    def failed_commit(*args, **kwargs):
        with authorized(*args, **kwargs) as tx:
            yield tx
            raise RuntimeError('synthetic stop before commit')

    with monkeypatch.context() as patch:
        if failure == 'apply':
            patch.setattr(PgDeletionRepository, 'apply', interrupt)
        else:
            patch.setattr(account.service.database, 'authorized_transaction', failed_commit)
        response = submit(account)
    assert response.status_code == 503 and response.json()['error']['code'] == 'RESULT_UNKNOWN'
    assert state(account) == ('active', 1, 1, 0)
    assert account.service.queue.admission() is None
    assert account.a.client.get(BASE + '/auth/session').status_code == 503
    entry, = [e for e in account.service.ledger.entries() if e.intent.owner_id == account.a.uid]
    account.service.reconcile()
    assert state(account) == ('erasing', 0, 0, 1)
    with account.a.pg.admin.connect() as connection:
        assert connection.execute(sa.text("SELECT d.id,x.ledger_generation FROM deletion_requests d JOIN deletion_executions x ON x.request_id=d.id WHERE d.owner_id=:uid AND d.scope_type='account'"), {'uid': account.a.uid}).all() == [(entry.intent.request_id, entry.generation)]


@pytest.mark.parametrize(('local_failure', 'close_fails'), [('apply', False), ('commit', False), ('commit', True)])
def test_late_put_and_failed_local_fence_stay_closed_across_restart(account, deploy, tmp_path, monkeypatch,
                                                                   local_failure, close_fails):
    ledger = account.service.ledger
    restarted = build(account.a, deploy, tmp_path,
                      ledger=ledger_store(deploy.services, deploy.ledger_bucket), reconcile=False).deletion
    intent = DeletionIntent.for_scope(account.a.uid, 'account', account.a.uid)
    delayed, reached = {}, []
    authorized = account.service.database.authorized_transaction

    def lost_reply(**kwargs):
        delayed.update(kwargs)
        # A verifier may see the marker while the original transaction still owns
        # the account lock. Other accounts can keep using its verification.
        assert restarted.reconcile()['unresolved'] == [] and restarted.ready
        with account.a.pg.admin.connect() as connection:
            reached.append(connection.scalar(sa.text(
                'SELECT submitting_xid::text FROM pr11c_feedback.account_append_guards WHERE request_id=:request'),
                {'request': intent.request_id}))
        raise ReadTimeoutError(endpoint_url=ledger.endpoint)

    def failed_seal(repo, local_intent, generation, settle):
        assert local_intent == intent and generation is None
        reached.append('apply')
        raise RuntimeError('synthetic failure installing local seal')

    @contextmanager
    def failed_commit(*args, **kwargs):
        with authorized(*args, **kwargs) as tx:
            yield tx
            reached.append('commit')
            raise RuntimeError('synthetic rollback after installing local seal')

    close = account.service.queue.close_admission
    observed = []
    original_submit = account.service.submit_account

    def close_after_failure():
        if len(reached) == 2:
            observed.append('close_failed')
            raise sa.exc.OperationalError(None, None, OSError('synthetic gate database unavailable'))
        return close()

    def observe_service_result(*args, **kwargs):
        # The response middleware can independently replace a write reply after a closure.
        try:
            return original_submit(*args, **kwargs)
        except AuthRejected as error:
            observed.append(error.code)
            raise

    with monkeypatch.context() as patch:
        if close_fails:
            patch.setattr(account.service.queue, 'close_admission', close_after_failure)
        patch.setattr(account.service, 'submit_account', observe_service_result)
        patch.setattr(ledger._bounded, 'put_object', lost_reply)
        if local_failure == 'apply':
            patch.setattr(PgDeletionRepository, 'apply', failed_seal)
        else:
            patch.setattr(account.service.database, 'authorized_transaction', failed_commit)
        response = submit(account)
    assert len(reached) == 2 and reached[0] and reached[1] == local_failure
    assert observed == (['close_failed', 'RESULT_UNKNOWN'] if close_fails else ['RESULT_UNKNOWN'])
    assert not account.service.ready
    assert response.status_code == 503 and response.json()['error']['code'] == 'RESULT_UNKNOWN'
    assert state(account) == ('active', 1, 1, 0)
    assert account.a.client.get(BASE + '/auth/session').status_code == 503

    # The earlier verification finished before the PUT. Starting another verification,
    # even repeatedly, cannot reopen on an empty read or erase solely on the guard.
    assert restarted.queue.admission() is None
    for _ in range(2):
        assert restarted.reconcile()['unresolved'] == [dict(generation=None, reason='UnconfirmedAccountAppend')]
        assert not restarted.ready and restarted.queue.admission() is None
    with restarted.queue.account_append_guard() as mark, pytest.raises(sa.exc.DBAPIError):
        mark(intent, reached[0], armed=False)
    assert state(account) == ('active', 1, 1, 0)
    assert all(e.intent != intent for e in restarted.ledger.entries())

    # The original conditional PUT finally lands. The ledger alone now authorizes
    # replay; the same transaction seals the user and removes the surviving guard.
    ledger.client.put_object(**delayed)
    assert restarted.reconcile()['unresolved'] == [] and restarted.ready
    assert not restarted.queue.unsealed_account_append()
    assert state(account) == ('erasing', 0, 0, 1)
    entry, = [e for e in restarted.ledger.entries() if e.intent == intent]
    assert [r['ledger_generation'] for r in restarted.queue.ledger_state()
            if r['intent_id'] == intent.intent_id] == [entry.generation]


@pytest.mark.parametrize('blocked', ['guard_connections', 'guard_table'])
def test_account_guard_wait_leaves_owner_available_and_proof_retryable(account, blocked):
    queue = account.service.queue
    with account.a.pg.admin.begin() as observer, ExitStack() as occupied:
        if blocked == 'guard_connections':
            # Hold every checkout in the dedicated pool until after the response.
            for _ in range(queue.guard_engine.pool.size()):
                occupied.enter_context(queue.account_append_guard())
        else:
            # SHARE permits admission's reads but blocks the guard INSERT.
            observer.exec_driver_sql('LOCK TABLE pr11c_feedback.account_append_guards IN SHARE MODE')
        response = submit(account)
        assert response.status_code == 503 and response.json()['error']['code'] == 'STORAGE_UNAVAILABLE'
        assert observer.scalar(sa.text('SELECT id FROM users WHERE id=:uid FOR UPDATE NOWAIT'),
                               {'uid': account.a.uid}) == account.a.uid
        assert not queue.unsealed_account_append() and account.service.ready
    assert state(account) == ('active', 1, 1, 0)
    assert submit(account).status_code == 202


def test_guard_commit_reply_lost_before_ledger_put_is_not_retryable(account, monkeypatch):
    queue = account.service.queue
    ledger = account.service.ledger
    commit = queue.guard_engine.dialect.do_commit
    attempted = []
    owner = {'uid': account.a.uid}
    has_marker = sa.text('SELECT EXISTS(SELECT FROM pr11c_feedback.account_append_guards WHERE owner_id=:uid)')

    def lose_marker_ack(dbapi_connection):
        commit(dbapi_connection)
        with account.a.pg.admin.connect() as observer:
            if observer.scalar(has_marker, owner):
                attempted.append('marker_committed')
                raise sa.exc.OperationalError(None, None, OSError('synthetic lost PostgreSQL commit reply'))

    def unexpected_put(**kwargs):
        attempted.append('ledger_put')
        raise AssertionError('PUT before guard confirmation')

    with monkeypatch.context() as patch:
        patch.setattr(queue.guard_engine.dialect, 'do_commit', lose_marker_ack)
        patch.setattr(ledger._bounded, 'put_object', unexpected_put)
        response = submit(account)
    assert attempted == ['marker_committed']
    assert response.status_code == 503 and response.json()['error']['code'] == 'RESULT_UNKNOWN'
    assert response.json()['error']['retryable'] is False
    assert state(account) == ('active', 1, 1, 0) and queue.unsealed_account_append()

    # Fixture isolation: this fault intercepted the commit before a PUT could be sent.
    with account.a.pg.admin.begin() as operator:
        assert operator.execute(sa.text('DELETE FROM pr11c_feedback.account_append_guards WHERE owner_id=:uid'),
                                owner).rowcount == 1
    assert account.service.reconcile()['unresolved'] == []
