"""INT-7b-3: opt-in, real PostgreSQL policy, synthetic PCM and private object store."""
from base64 import b64decode
from datetime import timedelta
import json
from secrets import compare_digest, token_bytes
import time
from types import SimpleNamespace
from uuid import uuid4

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi.testclient import TestClient
import pytest
import sqlalchemy as sa

from classroom_web.application.cache_keys import CacheKeyService
from classroom_web.application.capture import CaptureRecordingAuthorizer
from classroom_web.domain.auth import AuthRejected, BrowserContext
from classroom_web.entrypoints import runtime_services, runtime_worker
from classroom_web.entrypoints.http import create_app
from classroom_web.infrastructure.cache_key_crypto import CacheKeyCrypto
from classroom_web.infrastructure.cache_key_repository import PgCacheKeyRepository
from deletion_support import as_user, auth, d, deploy, new_user, pg, services, one
from test_authentication import BASE, post
from test_cache_keys import ROOT, reauthorized, request_body, unlock
from test_capture_recovery import CONTENT, acquire, acquire_body, capture, command, headers, prepare, put
from test_deletion_lifecycle import delete
from test_int7b_cache_recovery import (
    assert_error, fresh_login, history, instant, logout, recover, recovery_body,
)


@pytest.fixture
def recording(capture):
    m = capture
    with m.pg.admin.begin() as connection:
        connection.execute(sa.text("""UPDATE identity_control.cache_policy SET enabled=true,history_enabled=true,
            policy_revision='recording-synthetic',reauth_window_seconds=120"""))
    m.capture.persistent_recovery = True
    m.crypto = CacheKeyCrypto({'synthetic': token_bytes(32)}, active_version='synthetic')
    m.cache = CacheKeyService(auth=m.a.service, repository=PgCacheKeyRepository(m.pg.db), crypto=m.crypto,
                              enabled=True, allow_recovery=True, recording_authorizer=CaptureRecordingAuthorizer(m.capture))
    contract = json.loads((ROOT / 'docs/web-alpha/architecture/contracts/openapi.json').read_text(encoding='utf8'))
    app = create_app(auth=m.a.service, contract=contract, origin='https://testserver', trust_device=True,
                     capture=m.capture, deletion=m.deletion, cache=m.cache, websocket_admission=m.a.ws_admission)
    with TestClient(app, base_url='https://testserver') as client:
        client.cookies.update(m.client.cookies)
        m.client = m.a.client = client
        yield m
    with m.pg.admin.begin() as connection:
        connection.execute(sa.text("UPDATE identity_control.cache_policy SET enabled=false,history_enabled=false"))


def recording_body(m, lease):
    return dict(request_body(m), scope='recording_recovery', class_session_id=str(m.classroom.id),
                capture_epoch_id=lease['capture_epoch_id'])


def issue(m, lease):
    response = unlock(m, recording_body(m, lease))
    assert response.status_code == 200, (response.status_code, list(m.client.app.state.errors))
    result = response.json()
    assert result['capture_epoch_id'] == lease['capture_epoch_id']
    assert response.headers['cache-control'] == 'no-store'
    return result


def stop(m, lease):
    response = command(m, lease, 'stop', manifest_sha256='a'*64, known_gaps=[])
    assert response.status_code == 200
    return one(m, 'SELECT wall_ended_at FROM capture_epochs WHERE id=:id',
               id=lease['capture_epoch_id'])['wall_ended_at']


def upload_grant(m, lease):
    body = dict(capture_epoch_id=lease['capture_epoch_id'], manifest_sha256='a'*64, known_last_seq=0,
                known_last_sample=16000, confirm_retired_epoch=True)
    return m.client.post(BASE+f'/class-sessions/{m.classroom.id}/capture/recovery-authorize',
                         json=body, headers=headers(m))


def check_export(m, lease, *, query=None):
    if query is None:
        query = {'capture_epoch_id': lease['capture_epoch_id']}
    response = m.client.get(BASE+f'/class-sessions/{m.classroom.id}/capture/recording-export', params=query)
    assert response.headers['cache-control'] == 'no-store'
    return response


def assert_export(m, lease, deadline):
    response = check_export(m, lease)
    assert response.status_code == 200, (response.status_code, list(m.client.app.state.errors))
    result = response.json()
    assert set(result) == {'class_session_id', 'capture_epoch_id', 'recording_destroy_at'}
    assert result['class_session_id'] == str(m.classroom.id)
    assert result['capture_epoch_id'] == lease['capture_epoch_id']
    assert instant(result['recording_destroy_at']) == deadline


def expire_lease(m, lease, age):
    with m.pg.admin.begin() as c:
        return c.scalar(sa.text("""UPDATE capture_leases SET expires_at=clock_timestamp()-:age
            WHERE capture_epoch_id=:id RETURNING expires_at"""), dict(id=lease['capture_epoch_id'], age=age))


def drain(m):
    for _ in range(32):
        if m.deploy.queue.sweep_cache_keys() == 0:
            return
    pytest.fail('cache sweep did not converge')


def test_disabled_and_unconsented_epochs_never_issue_keys(recording):
    m = recording
    m.capture.persistent_recovery = False
    path = BASE+f'/class-sessions/{m.classroom.id}/capture/acquire'
    assert_error(m.client.post(path, json=acquire_body(m, persistent_recovery=True), headers=headers(m)),
                 503, 'SERVICE_DISABLED')
    m.capture.persistent_recovery = True
    lease = acquire(m)
    assert_error(unlock(m, recording_body(m, lease)), 403, 'CONSENT_REQUIRED')
    assert_error(check_export(m, lease), 403, 'CONSENT_REQUIRED')
    with m.pg.admin.begin() as c:
        c.execute(sa.text("UPDATE identity_control.cache_policy SET history_enabled=false"))
        assert not c.scalar(sa.text('SELECT EXISTS(SELECT FROM cache_keys WHERE owner_id=:id)'), dict(id=m.uid))
    assert_error(m.client.post(path, json=acquire_body(m, persistent_recovery=True), headers=headers(m)),
                 503, 'SERVICE_DISABLED')


def test_untrusted_recording_refresh_resume_epoch_proof_and_envelope_isolation(recording):
    m = recording
    assert not one(m, 'SELECT trusted FROM devices WHERE id=:id', id=m.session['device_id'])['trusted']
    original = acquire(m, persistent_recovery=True)
    result = issue(m, original)
    assert result['recording_destroy_at'] is None
    assert compare_digest(result['key_material_b64'], issue(m, original)['key_material_b64'])
    assert_error(unlock(m), 403, 'FORBIDDEN')
    old_body = recording_body(m, original)
    proof = reauthorized(m, old_body)
    assert command(m, original, 'pause').status_code == 200
    resumed = command(m, original, 'resume').json()
    assert_error(unlock(m, recording_body(m, resumed), proof), 403, 'REAUTH_REQUIRED')
    assert unlock(m, old_body, proof).status_code == 200
    other = issue(m, resumed)
    assert other['key_id'] != result['key_id']
    assert not compare_digest(result['key_material_b64'], other['key_material_b64'])
    row = one(m, 'SELECT *,clock_timestamp() AS observed FROM cache_keys WHERE id=:id', id=other['key_id'])
    assert row['observed'] < instant(other['expires_at']) <= row['observed'] + timedelta(minutes=30)
    with pytest.raises(AuthRejected):
        m.crypto.unwrap(dict(row, capture_epoch_id=original['capture_epoch_id']))
    assert_error(unlock(m, dict(old_body, capture_epoch_id=str(uuid4()))), 404, 'NOT_FOUND')
    with m.pg.admin.begin() as c:
        c.execute(sa.text("""UPDATE consent_records SET revoked_at=clock_timestamp() WHERE
            id=(SELECT recovery_consent_id FROM capture_epoch_state WHERE epoch_id=:epoch)"""),
            dict(epoch=original['capture_epoch_id']))
    assert_error(unlock(m, old_body), 403, 'CONSENT_REQUIRED')
    assert_error(check_export(m, original), 403, 'CONSENT_REQUIRED')
    assert issue(m, resumed)['key_id'] == other['key_id']


def test_export_check_is_read_only_and_scope_bound(recording):
    m = recording
    lease = acquire(m, persistent_recovery=True)
    issue(m, lease)
    pair = ('capture_epoch_id', lease['capture_epoch_id'])
    for query in ([], [pair, pair], [('capture_epoch_id', 'invalid')], [pair, ('other', '1')]):
        assert_error(check_export(m, lease, query=query), 422, 'VALIDATION_FAILED')
    assert_error(check_export(m, lease, query={'capture_epoch_id': str(uuid4())}), 404, 'NOT_FOUND')
    assert_error(check_export(m, lease), 409, 'LEASE_CONFLICT')
    # The lease elapsed, but there is no stop command or manifest. Reading the
    # export decision must never seal it, mint an upload grant or touch login.
    deadline = expire_lease(m, lease, timedelta(seconds=1)) + timedelta(hours=168)
    def state():
        return one(m, """SELECT s.idle_deadline,e.manifest_sha256,
               (SELECT count(*) FROM capture_recovery_grants WHERE owner_id=:owner) AS grants,
               (SELECT count(*) FROM operation_receipts WHERE owner_id=:owner) AS receipts
            FROM auth_sessions s CROSS JOIN capture_epoch_state e
            WHERE s.device_id=:device AND s.owner_id=:owner AND s.revoked_at IS NULL AND e.epoch_id=:epoch""",
            owner=m.uid, device=m.session['device_id'], epoch=lease['capture_epoch_id'])
    before = state()
    assert before['grants'] == 0 and before['manifest_sha256'] is None
    assert_export(m, lease, deadline)
    assert state() == before
    m.capture.persistent_recovery = False
    assert_error(check_export(m, lease), 503, 'SERVICE_DISABLED')
    m.capture.persistent_recovery = True
    with m.pg.admin.begin() as c:
        c.execute(sa.text("UPDATE identity_control.cache_policy SET history_enabled=false"))
    assert_error(check_export(m, lease), 503, 'SERVICE_DISABLED')
    with m.pg.admin.begin() as c:
        c.execute(sa.text("UPDATE identity_control.cache_policy SET history_enabled=true"))
    as_user(m, new_user(m).email)
    assert_error(check_export(m, lease), 404, 'NOT_FOUND')


def test_export_refuses_missing_or_revoked_recording_key(recording):
    m = recording
    lease = acquire(m, persistent_recovery=True)
    stop(m, lease)
    assert_error(check_export(m, lease), 403, 'FORBIDDEN')
    another = acquire(m, persistent_recovery=True)
    key = issue(m, another)
    deadline = stop(m, another) + timedelta(hours=168)
    assert_export(m, another, deadline)
    with m.pg.admin.begin() as c:
        c.execute(sa.text("UPDATE cache_keys SET revoked_at=clock_timestamp() WHERE id=:id"), dict(id=key['key_id']))
    assert_error(check_export(m, another), 403, 'FORBIDDEN')


def test_historical_recording_requires_its_exact_classroom_epoch_and_fresh_release(recording):
    m = recording
    source = m.session['device_id']
    lease = acquire(m, persistent_recovery=True)
    key = issue(m, lease)
    pending = prepare(m, lease)
    deadline = stop(m, lease) + timedelta(hours=168)
    assert instant(issue(m, lease)['recording_destroy_at']) == deadline
    assert history(m)['items'] == []
    response = post(m.a, '/me/cache-pending', dict(device_id=source, key_id=key['key_id'], pending_items=1),
                    m.session['csrf_token'])
    assert response.status_code == 200
    logout(m)
    fresh_login(m)
    m.ctx = BrowserContext(session=m.client.cookies.get('__Host-classroom_session'), csrf=m.session['csrf_token'])
    [item] = history(m)['items']
    assert item['capture_epoch_id'] == lease['capture_epoch_id'] and item['reported_pending'] == 1
    assert item['class_session_id'] == str(m.classroom.id) and item['scope'] == 'recording_recovery'
    assert instant(item['destroy_at']) == deadline
    assert_error(upload_grant(m, lease), 403, 'FORBIDDEN')
    assert_error(check_export(m, lease), 403, 'FORBIDDEN')
    assert_error(unlock(m, recording_body(m, lease)), 404, 'NOT_FOUND')
    body = dict(recovery_body(m, source, key['key_id']), scope=item['scope'],
                class_session_id=item['class_session_id'], capture_epoch_id=item['capture_epoch_id'])
    for field in ('class_session_id', 'capture_epoch_id'):
        assert_error(recover(m, dict(body, **{field: str(uuid4())})), 404, 'NOT_FOUND')
    result = recover(m, body)
    assert result.status_code == 200, (result.status_code, list(m.client.app.state.errors))
    recovered = result.json()
    assert recovered['capture_epoch_id'] == lease['capture_epoch_id']
    assert instant(recovered['recording_destroy_at']) == deadline
    assert compare_digest(recovered['key_material_b64'], key['key_material_b64'])
    assert_export(m, lease, deadline)
    grant = upload_grant(m, lease).json()
    assert instant(grant['expires_at']) <= instant(recovered['expires_at'])
    chunk = prepare(m, lease, token=grant['recovery_upload_token'])
    assert chunk['id'] == pending['id']
    idem = str(uuid4())
    durable = put(m, chunk, key=idem).json()
    assert durable['state'] == 'durable'
    assert put(m, chunk, key=idem).json() == durable
    with m.pg.admin.begin() as c:
        c.execute(sa.text("""UPDATE identity_control.cache_recovery_releases SET expires_at=clock_timestamp()
            WHERE key_id=:id"""), dict(id=key['key_id']))
    assert_error(upload_grant(m, lease), 403, 'FORBIDDEN')
    assert_error(check_export(m, lease), 403, 'FORBIDDEN')
    assert_error(put(m, chunk, key=idem), 403, 'FORBIDDEN')


def test_expired_lease_bounds_unlock_grants_and_notices_even_without_logout(recording):
    m = recording
    lease = acquire(m, persistent_recovery=True)
    key = issue(m, lease)
    ended = expire_lease(m, lease, timedelta(days=7, minutes=-5))
    deadline = ended + timedelta(hours=168)
    assert instant(issue(m, lease)['expires_at']) == deadline
    assert instant(upload_grant(m, lease).json()['expires_at']) <= deadline
    # A later takeover must not restart the seven-day clock.
    acquire(m, confirm_takeover=True, expected_lease_id=lease['id'])
    drain(m)
    assert one(m, 'SELECT destroy_at FROM cache_keys WHERE id=:id', id=key['key_id'])['destroy_at'] == deadline
    assert one(m, """SELECT count(*) AS n FROM notifications WHERE message_code='CACHE_KEY_RECOVERY_DUE'
              AND object_id=:id""", id=key['key_id'])['n'] == 1
    assert history(m)['items'] == []


@pytest.mark.parametrize('hours', [167, 168])
def test_reported_empty_recording_still_suppresses_notices_without_delaying_expiry(recording, hours):
    m = recording
    lease = acquire(m, persistent_recovery=True)
    key = issue(m, lease)
    report = dict(device_id=m.session['device_id'], key_id=key['key_id'], pending_items=0)
    assert post(m.a, '/me/cache-pending', report, m.session['csrf_token']).status_code == 200
    ended = expire_lease(m, lease, timedelta(hours=hours))
    drain(m)
    row = one(m, 'SELECT * FROM cache_keys WHERE id=:id', id=key['key_id'])
    assert row['destroy_at'] == ended + timedelta(hours=168)
    assert (row['wrapped_dek'] is None) == (row['destroyed_at'] is not None) == (hours == 168)
    assert row['reported_pending'] == 0 and row['last_reminder_day'] is None
    assert one(m, 'SELECT count(*) AS n FROM notifications WHERE object_id=:id', id=key['key_id'])['n'] == 0


def test_cloud_cutoff_preserves_local_export_but_never_upload_or_deleted_audio(recording):
    m = recording
    with m.pg.admin.begin() as c:
        c.execute(sa.text("""INSERT INTO retention_policies(version,media_kind,max_lifetime,approval_reference,synthetic)
            VALUES('synthetic-local-only','audio_chunk',interval '5 seconds','VMware expiry fixture',true)"""))
        c.execute(sa.text("UPDATE capture_policy SET retention_policy_version='synthetic-local-only'"))
    source = m.session['device_id']
    lease = acquire(m, persistent_recovery=True)
    key = issue(m, lease)
    aad, nonce = lease['capture_epoch_id'].encode(), token_bytes(12)
    encrypted = AESGCM(b64decode(key['key_material_b64'])).encrypt(nonce, CONTENT, aad)
    deadline = stop(m, lease) + timedelta(hours=168)
    # Wait on the real database deadline without mutating immutable capture state.
    remaining = one(m, """SELECT extract(epoch FROM hard_expire_at-clock_timestamp()) AS seconds
        FROM capture_epoch_state WHERE epoch_id=:id""", id=lease['capture_epoch_id'])['seconds']
    time.sleep(max(0, float(remaining)) + 0.05)
    assert_error(upload_grant(m, lease), 410, 'GONE')
    local = issue(m, lease)
    assert instant(local['recording_destroy_at']) == deadline
    assert_export(m, lease, deadline)
    assert AESGCM(b64decode(local['key_material_b64'])).decrypt(nonce, encrypted, aad) == CONTENT
    logout(m)
    fresh_login(m)
    m.ctx = BrowserContext(session=m.client.cookies.get('__Host-classroom_session'), csrf=m.session['csrf_token'])
    body = dict(recovery_body(m, source, key['key_id']), scope='recording_recovery',
                class_session_id=str(m.classroom.id), capture_epoch_id=lease['capture_epoch_id'])
    result = recover(m, body)
    assert result.status_code == 200
    assert AESGCM(b64decode(result.json()['key_material_b64'])).decrypt(nonce, encrypted, aad) == CONTENT
    assert_export(m, lease, deadline)
    assert_error(upload_grant(m, lease), 410, 'GONE')
    delete(m, 'audio', m.classroom.id)
    assert_error(check_export(m, lease), 410, 'GONE')
    assert_error(recover(m, body), 410, 'GONE')


@pytest.mark.parametrize('closed', [False, True])
def test_seven_days_blocks_unwrap_and_upload_before_worker_erases_envelope(recording, closed):
    m = recording
    lease = acquire(m, persistent_recovery=True)
    key = issue(m, lease)
    ended = expire_lease(m, lease, timedelta(hours=168))
    assert_error(unlock(m, recording_body(m, lease)), 410, 'GONE')
    assert_error(check_export(m, lease), 410, 'GONE')
    assert_error(upload_grant(m, lease), 410, 'GONE')
    if closed:
        with m.pg.admin.begin() as c:
            c.execute(sa.text("UPDATE identity_control.cache_policy SET history_enabled=false"))
    drain(m)
    row = one(m, 'SELECT * FROM cache_keys WHERE id=:id', id=key['key_id'])
    assert row['wrapped_dek'] is None and row['destroyed_at'] is not None
    assert row['superseded_at'] is None and row['destroy_at'] == ended + timedelta(hours=168)


@pytest.mark.parametrize('enabled', [False, True])
def test_closed_worker_start_expires_only_due_recordings(recording, enabled, monkeypatch, tmp_path):
    m = recording
    recent = acquire(m, persistent_recovery=True)
    live_id = issue(m, recent)['key_id']
    live_deadline = stop(m, recent) + timedelta(hours=168)
    lease = acquire(m, persistent_recovery=True)
    due_id = issue(m, lease)['key_id']
    ended = expire_lease(m, lease, timedelta(hours=168))
    with m.pg.admin.begin() as c:
        c.execute(sa.text("UPDATE identity_control.cache_policy SET history_enabled=:enabled"), dict(enabled=enabled))

    # Only the ledger startup error is injected. Admission and the restricted
    # worker login, expiry query and committed envelopes are real PostgreSQL.
    def unavailable(config, stack):
        raise runtime_services.DeletionAdmissionError('ledger verification failed')

    monkeypatch.setattr(runtime_services, 'build_shared', unavailable)
    config = SimpleNamespace(database={'deletion': m.deploy.worker_url},
                             features=SimpleNamespace(cache_recovery=enabled))
    ready = tmp_path / 'worker-ready'
    m.deploy.queue.close_admission()
    try:
        assert not m.deletion.ready
        with pytest.raises(runtime_services.DeletionAdmissionError, match='ledger verification failed'):
            runtime_worker.run(config, once=True, ready_file=ready)
        assert not ready.exists() and m.deploy.queue.admission() is None
        query = 'SELECT wrapped_dek IS NULL AS erased, destroyed_at, destroy_at FROM cache_keys WHERE id=:id'
        due = one(m, query, id=due_id)
        assert due['erased'] and due['destroyed_at'] is not None
        assert due['destroy_at'] == ended + timedelta(hours=168)
        assert one(m, query, id=live_id) == dict(erased=False, destroyed_at=None, destroy_at=live_deadline)
        assert one(m, 'SELECT count(*) AS n FROM notifications WHERE object_id IN (:due,:live)',
                   due=due_id, live=live_id)['n'] == 0
        assert one(m, 'SELECT count(*) AS n FROM identity_control.cache_recovery_mail WHERE owner_id=:owner',
                   owner=m.uid)['n'] == 0
    finally:
        m.deletion.reconcile()
        assert m.deletion.ready


@pytest.mark.parametrize('scope', ['audio', 'class_session'])
def test_deleted_audio_or_classroom_prevents_key_and_pending_upload(recording, scope):
    m = recording
    lease = acquire(m, persistent_recovery=True)
    issue(m, lease)
    stop(m, lease)
    grant = upload_grant(m, lease).json()
    chunk = prepare(m, lease, token=grant['recovery_upload_token'])
    delete(m, scope, m.classroom.id)
    assert_error(check_export(m, lease), 410, 'GONE')
    assert_error(unlock(m, recording_body(m, lease)), 410, 'GONE')
    assert_error(upload_grant(m, lease), 410, 'GONE')
    assert put(m, chunk).status_code == 410
