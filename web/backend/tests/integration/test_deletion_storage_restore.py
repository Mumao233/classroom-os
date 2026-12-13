"""PR-12a dual restore drill, separate from the frozen browser campaign."""
from contextlib import closing
import hashlib
import json
import time
from types import SimpleNamespace
from uuid import UUID, uuid4

from fastapi.testclient import TestClient
import pytest
import sqlalchemy as sa

from classroom_web.application.deletion import RestoreCoordinator
from classroom_web.application.media import stored
from classroom_web.domain.deletion import LedgerCorrupt
from cold_media import ColdMedia, digest, inventory, verified_copy
from deletion_support import (
    auth, build, classroom, d, deploy, ledger_store, new_user, object_key, one, pg, rows, services, versions,
)
from test_authentication import BASE, login
from test_capture_recovery import CONTENT, acquire, capture, command, prepare, put
from test_deletion_lifecycle import delete, finished, upload
from test_deletion_restore import Restored, backup
from test_private_media import access, headers


def test_cold_image_rejects_corruption_and_incomplete_files(tmp_path):
    image, destination = tmp_path / 'image', tmp_path / 'target'
    image.mkdir()
    destination.mkdir()
    (image / 'volume').write_bytes(b'synthetic')
    (image / 'index').write_bytes(b'one')
    expected = inventory(image)
    (image / 'index').write_bytes(b'two')
    with pytest.raises(ValueError, match='integrity mismatch'):
        verified_copy(image, destination, expected)
    (image / 'index').unlink()
    with pytest.raises(ValueError, match='integrity mismatch'):
        verified_copy(image, destination, expected)
    assert list(destination.iterdir()) == []


MANIFEST = """SELECT id, owner_id, class_session_id, kind, object_key, object_version, object_etag,
    sha256, size_bytes AS byte_length, first_cloud_received_at, expires_at
    FROM media_assets WHERE status='committed' ORDER BY id"""


def validate_media(store, manifest):
    assert {key for key, _ in store.keys()} == {row['object_key'] for row in manifest}
    for row in manifest:
        obj = stored(row)
        assert obj.version_id and obj.version_id != 'null'
        assert obj.version_id in store._versions(obj.key)
        data = store.read(obj, 0, obj.byte_length - 1)
        assert len(data) == obj.byte_length and hashlib.sha256(data).hexdigest() == row['sha256']


def coordinator(restored, application):
    return RestoreCoordinator(service=application.deletion, operator=restored.operator, worker=application.worker)


def refused_without_latest_ledger(restored, m, store, witness, old_cookie, ticket):
    # An intact but stale independent bucket still matches the old dump. The
    # separately retained post-deletion witness must stop even this restore.
    empty = 'pr12a-empty-' + uuid4().hex
    m.deploy.services.ledger.client().create_bucket(Bucket=empty)
    stale = ledger_store(m.deploy.services, empty)
    closed = restored.build(store=store, ledger=stale, reconcile=False)
    with pytest.raises(LedgerCorrupt):
        coordinator(restored, closed).run(ledger_witness=witness, revoked_owners=[])
    assert not closed.deletion.ready
    with TestClient(closed.app, base_url='https://testserver') as client:
        client.cookies.set('__Host-classroom_session', old_cookie)
        assert client.get(BASE + '/auth/session').status_code == 503
        refused = client.get(ticket).status_code
        assert refused == 503
    assert restored.rows('SELECT 1 FROM deletion_tombstones') == []


def test_pg_and_cold_media_replay_live_ledger_before_access(capture, tmp_path, record_testsuite_property):
    # Real synthetic PCM goes through the capture endpoints. No device or cloud call.
    m = capture
    lease = acquire(m)
    chunk = prepare(m, lease)
    response = put(m, chunk)
    assert response.status_code == 200 and response.json()['state'] == 'durable'
    assert command(m, lease, 'stop', manifest_sha256='a' * 64, known_gaps=[]).status_code == 200
    audio = one(m, 'SELECT asset_id FROM audio_chunks WHERE id=:id', id=chunk['id'])['asset_id']
    audio_key = object_key(m, audio)
    source = build(m.a, m.deploy, tmp_path)
    with TestClient(source.app, base_url='https://testserver') as client:
        client.cookies.update(m.client.cookies)
        m = SimpleNamespace(**{**vars(m), **vars(source), 'client': client})
        kept, kept_data = upload(m, marker='kept')
        room = classroom(m, 'Revoked after backup')
        gone, _ = upload(m, room, 'deleted')
        gone_key = object_key(m, gone['id'])
        old_cookie = client.cookies.get('__Host-classroom_session')
        old_ticket = access(m, kept)
        old_bytes = client.get(old_ticket).content
        assert old_cookie and old_bytes == kept_data
        blocked, peer = new_user(m), new_user(m)
        # Keep a second version under the revoked key, without changing the
        # immutable pointer to the original bytes in PostgreSQL.
        m.store.client.put_object(Bucket=m.store.bucket, Key=gone_key, Body=b'synthetic extra version')
        history = set(versions(m, gone_key))
        assert len(history) == 2
        image = ColdMedia(m.deploy)
        with m.pg.admin.begin() as c:
            c.execute(sa.text("""UPDATE media_assets SET expires_at=clock_timestamp()+interval '10 seconds'
                WHERE id=:id AND kind='audio_chunk'"""), dict(id=audio))
        manifest = rows(m, MANIFEST)
        assert len(manifest) == 3 and all(row['owner_id'] == m.uid for row in manifest)
        assert next(row['sha256'] for row in manifest if row['id'] == audio) == hashlib.sha256(CONTENT).hexdigest()
        validate_media(m.store, manifest)
        assert m.deploy.ledger.head()[0] == 0
        # No writes between the database dump and the stopped-media image.
        assert one(m, 'SELECT expires_at>clock_timestamp() AS live FROM media_assets WHERE id=:id', id=audio)['live']
        dump = backup(m, tmp_path / 'dual.dump')
        assert one(m, 'SELECT expires_at>clock_timestamp() AS live FROM media_assets WHERE id=:id', id=audio)['live']
        pg_hash = digest(dump)
        image.snapshot()
        with m.pg.admin.begin() as c:
            c.execute(sa.text("UPDATE users SET state='disabled' WHERE id=:id"), dict(id=blocked.uid))
        deletion = delete(m, 'class_session', room.id)
        m.worker.drain()
        assert finished(m, deletion['id']) and versions(m, gone_key) == []
        witness = m.deploy.ledger.head()
        assert witness[0] == 1
        # A post-backup object proves the live bucket is not the restore source.
        late, _ = upload(m, marker='outside-snapshot')
        late_key = object_key(m, late['id'])
        assert m.store.inspect(late_key) is not None

    started = time.monotonic()
    assert digest(dump) == pg_hash
    with image as store, closing(Restored(m, dump)) as restored:
        assert restored.name != m.pg.admin_url.database
        assert restored.rows(MANIFEST) == manifest
        assert store.inspect(late_key) is None and set(store._versions(gone_key)) == history
        validate_media(store, manifest)
        refused_without_latest_ledger(restored, m, store, witness, old_cookie, old_ticket)
        assert set(store._versions(gone_key)) == history
        remaining = restored.rows('SELECT expires_at-clock_timestamp() AS left_for FROM media_assets WHERE id=:id',
                                  id=audio)[0]['left_for'].total_seconds()
        assert remaining <= 10
        if remaining > 0:
            time.sleep(remaining + 0.05)
        assert restored.rows('SELECT 1 FROM media_assets WHERE id=:id AND expires_at<=clock_timestamp()', id=audio)
        opened = restored.build(store=store, reconcile=False)
        runner = coordinator(restored, opened)
        assert not opened.deletion.ready
        report = runner.run(ledger_witness=witness, revoked_owners=[blocked.uid])
        assert report['ready'] and opened.deletion.ready
        assert report['ledger_head'] == 1 and report['reconcile']['applied'] == [1]
        assert report['expired'] == 1 and report['reconcile']['unresolved'] == []
        assert report['blocked'] == dict(requested=1, blocked=1)
        assert not any(report['audit'][key] for key in ('exposed_media', 'unaccepted_requests', 'dispatchable_tasks'))
        tombstone = """SELECT t.request_id,x.ledger_generation FROM deletion_tombstones t
            JOIN deletion_executions x USING (owner_id,request_id)
            WHERE t.owner_id=:owner AND t.resource_type='class_session' AND t.resource_id=:id"""
        expected = [dict(request_id=UUID(deletion['id']), ledger_generation=witness[0])]
        assert restored.rows(tombstone, owner=m.uid, id=room.id) == expected
        assert restored.rows("SELECT 1 FROM users WHERE id=:id AND state='disabled'", id=blocked.uid)
        for key in (gone_key, audio_key):
            assert store._versions(key) == [] and store.inspect(key) is None
            assert restored.rows("""SELECT 1 FROM media_assets WHERE object_key=:key AND status='deleted'
                AND access_revoked_at IS NOT NULL AND deleted_at IS NOT NULL""", key=key)
        validate_media(store, [row for row in manifest if str(row['id']) == kept['id']])
        with TestClient(opened.app, base_url='https://testserver') as client:
            client.cookies.set('__Host-classroom_session', old_cookie)
            assert client.get(BASE + '/auth/session').status_code == 401
            client.cookies.clear()
            restored.a.client = client
            session = login(restored.a)
            view = SimpleNamespace(client=client, ctx=SimpleNamespace(csrf=session['csrf_token']))
            denied = client.get(old_ticket).status_code
            assert denied == 403
            for asset in (gone['id'], audio):
                assert client.post(BASE + f'/media/{asset}/access', json={}, headers=headers(view)).status_code == 410
            assert client.get(BASE + f'/class-sessions/{room.id}/deletion-preview').status_code == 410
            saved = client.get(access(view, kept))
            assert saved.status_code == 200 and saved.content == kept_data
            client.cookies.clear()
            restored.a.email = peer.email
            view.ctx.csrf = login(restored.a)['csrf_token']
            denied = client.post(BASE + f'/media/{kept["id"]}/access', json={}, headers=headers(view))
            assert denied.status_code == 404
        latest = opened.deletion.ledger.head()
        assert latest[0] == 2
        again = runner.run(ledger_witness=latest, revoked_owners=[blocked.uid])
        assert again['ready'] and not again['reconcile']['applied'] and again['expired'] == 0
        assert opened.deletion.ledger.head() == latest
        assert restored.rows(tombstone, owner=m.uid, id=room.id) == expected

    # Only digests, counts and elapsed time go into the existing job's JUnit.
    record_testsuite_property('pr12a_dump_sha256', pg_hash)
    encoded = json.dumps(image.manifest, sort_keys=True).encode()
    record_testsuite_property('pr12a_media_manifest_sha256', hashlib.sha256(encoded).hexdigest())
    record_testsuite_property('pr12a_image_bytes', sum(item[0] for item in image.manifest.values() if item))
    record_testsuite_property('pr12a_revoked_versions', len(history))
    record_testsuite_property('pr12a_audio_expired', report['expired'])
    record_testsuite_property('pr12a_drill_seconds', round(time.monotonic() - started, 3))
