"""INT-7b-3: opt-in, real PostgreSQL policy, synthetic PCM and private object store."""
from base64 import b64decode
from datetime import timedelta
import json
from secrets import compare_digest, token_bytes
import time
from uuid import uuid4

from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from fastapi.testclient import TestClient
import pytest
import sqlalchemy as sa

from classroom_web.application.cache_keys import CacheKeyService
from classroom_web.application.capture import CaptureRecordingAuthorizer
from classroom_web.domain.auth import AuthRejected, BrowserContext
from classroom_web.entrypoints.http import create_app
from classroom_web.infrastructure.cache_key_crypto import CacheKeyCrypto
from classroom_web.infrastructure.cache_key_repository import PgCacheKeyRepository
from deletion_support import auth, d, deploy, pg, services, one
from test_authentication import BASE, post
from test_cache_keys import ROOT, reauthorized, request_body, unlock
from test_capture_recovery import CONTENT, acquire, acquire_body, capture, command, headers, prepare, put
from test_deletion_lifecycle import delete
from test_int7b_cache_migration import seed_key
from test_int7b_cache_recovery import (
    assert_error, fresh_login, history, instant, logout, recover, recovery_body,
)
from test_task_migrations import previous_schema, upgrade, version


def test_0027_upgrade_preserves_existing_envelopes_and_refuses_ambiguous_recordings(previous_schema):
    db = previous_schema
    upgrade(db, '0026_int7b_cache_recovery')
    device, ambiguous = uuid4(), uuid4()
    with db.engine.begin() as c:
        c.execute(sa.text("INSERT INTO devices(id,owner_id,device_name) VALUES(:d,:u,'Synthetic source')"),
                  dict(d=device, u=db.owner_id))
        key, crypto = seed_key(c, db.owner_id, device)
        query = sa.text('SELECT * FROM cache_keys WHERE id=:id')
        before = dict(c.execute(query, dict(id=key)).mappings().one())
        c.execute(sa.text("""INSERT INTO cache_keys(id,owner_id,device_id,purpose,class_session_id,key_version,
            wrapped_dek,kek_version) VALUES(:id,:owner,:device,'recording',:classroom,1,:envelope,'synthetic')"""),
            dict(id=ambiguous, owner=db.owner_id, device=device, classroom=db.classroom_id, envelope=token_bytes(61)))
    with pytest.raises(sa.exc.DBAPIError) as failed:
        upgrade(db, '0027_int7b_recording')
    assert 'unscoped recording envelope' in failed.value.orig.diag.message_primary
    assert version(db) == '0026_int7b_cache_recovery'
    with db.engine.begin() as c:
        c.execute(sa.text("UPDATE cache_keys SET wrapped_dek=NULL,destroyed_at=now() WHERE id=:id"), dict(id=ambiguous))
    upgrade(db, '0027_int7b_recording')
    assert version(db) == '0027_int7b_recording'
    with db.engine.begin() as c:
        after = c.execute(query, dict(id=key)).mappings().one()
        assert after['capture_epoch_id'] is None and all(after[k] == v for k, v in before.items())
        assert compare_digest(crypto.unwrap(before), crypto.unwrap(after))
        assert not c.scalar(sa.text('SELECT classroom_web_cache_history_enabled()'))
        assert not c.scalar(sa.text("""SELECT has_function_privilege('classroom_web_runtime',
                                     'public.classroom_web_expire_recordings(integer)','EXECUTE')"""))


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
    assert issue(m, resumed)['key_id'] == other['key_id']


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
    assert AESGCM(b64decode(local['key_material_b64'])).decrypt(nonce, encrypted, aad) == CONTENT
    logout(m)
    fresh_login(m)
    m.ctx = BrowserContext(session=m.client.cookies.get('__Host-classroom_session'), csrf=m.session['csrf_token'])
    body = dict(recovery_body(m, source, key['key_id']), scope='recording_recovery',
                class_session_id=str(m.classroom.id), capture_epoch_id=lease['capture_epoch_id'])
    result = recover(m, body)
    assert result.status_code == 200
    assert AESGCM(b64decode(result.json()['key_material_b64'])).decrypt(nonce, encrypted, aad) == CONTENT
    assert_error(upload_grant(m, lease), 410, 'GONE')
    delete(m, 'audio', m.classroom.id)
    assert_error(recover(m, body), 410, 'GONE')


@pytest.mark.parametrize('closed', [False, True])
def test_seven_days_blocks_unwrap_and_upload_before_worker_erases_envelope(recording, closed):
    m = recording
    lease = acquire(m, persistent_recovery=True)
    key = issue(m, lease)
    ended = expire_lease(m, lease, timedelta(hours=168))
    assert_error(unlock(m, recording_body(m, lease)), 410, 'GONE')
    assert_error(upload_grant(m, lease), 410, 'GONE')
    if closed:
        with m.pg.admin.begin() as c:
            c.execute(sa.text("UPDATE identity_control.cache_policy SET history_enabled=false"))
    drain(m)
    row = one(m, 'SELECT * FROM cache_keys WHERE id=:id', id=key['key_id'])
    assert row['wrapped_dek'] is None and row['destroyed_at'] is not None
    assert row['superseded_at'] is None and row['destroy_at'] == ended + timedelta(hours=168)


@pytest.mark.parametrize('scope', ['audio', 'class_session'])
def test_deleted_audio_or_classroom_prevents_key_and_pending_upload(recording, scope):
    m = recording
    lease = acquire(m, persistent_recovery=True)
    issue(m, lease)
    stop(m, lease)
    grant = upload_grant(m, lease).json()
    chunk = prepare(m, lease, token=grant['recovery_upload_token'])
    delete(m, scope, m.classroom.id)
    assert_error(unlock(m, recording_body(m, lease)), 410, 'GONE')
    assert_error(upload_grant(m, lease), 410, 'GONE')
    assert put(m, chunk).status_code == 410
