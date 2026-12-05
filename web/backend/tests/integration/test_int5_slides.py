"""HTTP, PostgreSQL CAS/RLS, private storage and real deletion-worker coverage."""
from concurrent.futures import ThreadPoolExecutor
import io
import json
from threading import Barrier
from uuid import UUID, uuid4
from zipfile import ZipFile

from fastapi.testclient import TestClient
from PIL import Image
import pytest
from sqlalchemy import text

from classroom_web.application.portable_jobs import PortableTaskWorker
from classroom_web.domain.data import OwnerContext, RevisionConflict
from classroom_web.entrypoints.http import create_app
from classroom_web.infrastructure.operations_repository import PgOperationsRepository
from classroom_web.infrastructure.portable_lifecycle import PortableLifecycle
from classroom_web.infrastructure.slide_repository import PgSlideRepository
from classroom_web.infrastructure.sync_repository import PgSyncRepository
from deletion_support import BASE, auth, classroom, contract, d, deploy, login, new_user, pg, rows, services
from test_deletion_lifecycle import delete
from test_persistent_tasks import scheduler
from test_pr08c_jobs import enabled, enqueue_import, fetch_export, media_upload, response, write_headers
from test_private_media import available, create


@pytest.fixture
def pages(d, monkeypatch):
    monkeypatch.setattr(d.pg.db, 'cursor_secret', b'int5-classroom-synthetic-cursor-key')
    app = create_app(auth=d.a.service, contract=contract(), origin='https://testserver',
                     classroom=True, deletion=d.deletion, media=d.service, media_spool_directory=d.spool)
    with TestClient(app, base_url='https://testserver', cookies=dict(d.client.cookies)) as client:
        yield client


def test_slide_edits_accept_the_declared_uuidv7_operation_key(d, pages):
    _, asset = available(d)
    path = BASE + f'/class-sessions/{d.classroom.id}/slides'
    keys = ['01980000-0000-7000-8000-%012x' % n for n in (1, 2)]
    made = response(pages.post(path, headers=write_headers(d, keys[0]), json=slide_body(asset['id'])), 201)
    assert response(pages.post(path, headers=write_headers(d, keys[0]), json=slide_body(asset['id'])), 201) == made
    turned = response(pages.patch(BASE+'/slides/'+made['id'], headers=write_headers(d, keys[1]),
                                  json={'base_revision': 1, 'rotate': 'right'}), 200)
    assert turned['revision'] == 2 and turned['rotation'] == '90'


def slide_body(asset_id, **values):
    return dict({'asset_id': asset_id, 'title': 'Synthetic page', 'start_ms': 0, 'end_ms': None}, **values)


def test_http_slide_rotation_replay_returns_exact_version_and_reauthorizes(d, pages):
    room = d.classroom.id
    path = BASE + f'/class-sessions/{room}/slides'
    template, _ = create(d)
    pending = pages.post(path, headers=write_headers(d), json=slide_body(template['asset_id']))
    assert response(pending, 409)['error']['code'] == 'SOURCE_UNAVAILABLE'
    _, asset = available(d)
    key, body = uuid4(), slide_body(asset['id'], end_ms=7)
    first = response(pages.post(path, headers=write_headers(d, key), json=body), 201)
    detail = BASE + f'/slides/{first["id"]}'
    assert (first['revision'],first['rotation'],first['removed']) == (1,'0',False)
    same_key, rotation = uuid4(), {'base_revision': 1, 'rotate': 'left'}
    def patch(payload, identity=None):
        return pages.patch(detail, headers=write_headers(d, identity), json=payload)
    rotated = response(patch(rotation, same_key), 200)
    assert rotated['version_id'] != first['version_id'] and rotated['rotation'] == '270'
    assert response(patch(rotation, same_key), 200) == rotated
    assert response(patch({'base_revision': 1, 'rotate': 'right'}, same_key), 409)['error']['code'] == 'IDEMPOTENCY_MISMATCH'
    stale = response(patch(rotation), 409)['error']
    assert stale['code'] == 'REVISION_CONFLICT' and stale['current_revision'] == 2
    assert patch({'base_revision': 2, 'start_ms': 8}).status_code == 422
    removed = response(patch({'base_revision': 2, 'removed': True}), 200)
    assert response(pages.get(path), 200)['items'] == [removed]
    assert response(pages.post(path, headers=write_headers(d, key), json=body), 201) == first
    assert response(patch(rotation, same_key), 200) == rotated
    assert patch({'base_revision': 3}).status_code == 422
    second = response(pages.post(path, headers=write_headers(d), json=body), 201)
    other_target = pages.patch(BASE+'/slides/'+second['id'], headers=write_headers(d,same_key), json=rotation)
    assert response(other_target, 409)['error']['code'] == 'IDEMPOTENCY_MISMATCH'
    # A lost response is recovered through the operation lookup, without page content.
    def lookup(operation, identity):
        with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
            return PgSyncRepository(tx).receipt(operation, identity)
    created, turned = lookup('createSlide', key), lookup('updateSlide', same_key)
    assert (created['status'], created['object_id'], created['revision']) == ('applied', first['id'], 1)
    assert (turned['status'], turned['object_id'], turned['revision']) == ('applied', first['id'], 2)
    assert 'title' not in created and 'title' not in turned
    with d.pg.admin.begin() as connection:
        connection.execute(text('UPDATE media_assets SET access_revoked_at=clock_timestamp() WHERE id=:id'),
                           dict(id=UUID(asset['id'])))
    assert response(pages.get(path), 200) == dict(items=[], next_cursor=None)
    assert lookup('createSlide', key)['status'] == 'deleted' and lookup('createSlide', key)['object_id'] is None
    assert pages.post(path, headers=write_headers(d, key), json=body).status_code == 404
    assert patch(rotation, same_key).status_code == 404
    assert patch({'base_revision': 3, 'removed': False}).status_code == 404


def test_slides_page_cursor_authority_and_class_deletion(d, pages):
    _, asset = available(d)
    classroom_id = d.classroom.id
    path = BASE + f'/class-sessions/{classroom_id}/slides'
    another = BASE + f'/class-sessions/{classroom(d).id}/slides'
    assert pages.post(another, headers=write_headers(d), json=slide_body(asset['id'])).status_code == 404
    made = [response(pages.post(path, headers=write_headers(d), json=slide_body(asset['id'], start_ms=start)), 201)
            for start in (10, 5, 5)]
    ordered = sorted(made, key=lambda row: (row['start_ms'], row['id']))
    first = response(pages.get(path, params={'limit': 2}), 200)
    assert first['items'] == ordered[:2]
    cursor = first['next_cursor']
    assert response(pages.get(path, params={'cursor': cursor}), 200) == dict(items=ordered[2:], next_cursor=None)
    for url in (path+'?limit=3&limit=1', path+'?bad=1', path+'?cursor=x', another+'?cursor='+cursor):
        assert response(pages.get(url), 422)['error']['code'] == 'VALIDATION_FAILED'
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        expired = PgOperationsRepository(tx).pages.encode(['listSlides', str(classroom_id), 'start_ms,id'], 0, 5, made[0]['id'])
    assert response(pages.get(path, params={'cursor': expired}), 409)['error']['code'] == 'CURSOR_EXPIRED'
    other = new_user(d)
    with d.pg.db.transaction(OwnerContext(other.uid)) as tx:
        assert tx.connection.execute(text('SELECT * FROM slide_versions')).all() == []
    # Leaving a TestClient context stops the app's workers; this app is used again below.
    other.client = foreign = TestClient(pages.app, base_url='https://testserver')
    other.session = login(other)
    assert foreign.get(path).status_code == 404
    assert foreign.get(path, params={'cursor':cursor}).status_code == 422
    assert foreign.post(path, headers=write_headers(other), json=slide_body(asset['id'])).status_code == 404
    assert foreign.patch(BASE+'/slides/'+made[0]['id'], headers=write_headers(other),
                         json={'base_revision':1, 'removed':True}).status_code == 404
    delete(d, 'class_session', classroom_id)
    assert pages.get(path, params={'cursor':cursor}).status_code == 404
    d.worker.drain()
    assert rows(d, 'SELECT id FROM slide_versions WHERE slide_id=ANY(:ids)',
                ids=[UUID(row['id']) for row in made]) == []


@pytest.mark.parametrize('same_key', [True,False])
def test_concurrent_patch_has_one_successful_revision(d, pages, same_key):
    _, asset = available(d)
    path = BASE + f'/class-sessions/{d.classroom.id}/slides'
    first = response(pages.post(path, headers=write_headers(d), json=slide_body(asset['id'])), 201)
    identity = UUID(first['id'])
    ready, key = Barrier(2), uuid4()
    def rotate(index):
        with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
            ready.wait(timeout=5)
            try:
                return PgSlideRepository(tx).update(identity, dict(base_revision=1,rotate='right'),
                                                    key if index == 0 or same_key else uuid4())
            except RevisionConflict as exc:
                return exc.current_revision
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(rotate, (0,1)))
    current = response(pages.get(path), 200)['items'][0]
    assert current['revision'] == 2 and current['rotation'] == '90'
    assert results.count(current) == (2 if same_key else 1)
    assert results.count(2) == (0 if same_key else 1)
    assert len(rows(d, 'SELECT id FROM slide_versions WHERE slide_id=:id', id=identity)) == 2


def test_reexporting_an_imported_classroom_carries_each_restored_slide_once(d, enabled, scheduler):
    jobs, client = enabled
    image = io.BytesIO()
    Image.new('RGB', (2, 3), 'blue').save(image, 'PNG')
    _, asset = media_upload(d, client, image.getvalue(), mime='image/png', purpose='slide', classroom=str(d.classroom.id))
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        repo = PgSlideRepository(tx)
        first = repo.create(d.classroom.id, slide_body(asset['id']), uuid4())
        repo.update(UUID(first['id']), {'base_revision': 1, 'rotate': 'right', 'start_ms': 2000}, uuid4())
    body = dict(scope='class_session', scope_id=str(d.classroom.id), format='zip',
                include_audio=False, confirmed_audio_privacy=False, allow_missing=False)
    task = response(client.post(BASE+'/exports', json=body, headers=write_headers(d)), 202)
    assert PortableTaskWorker(jobs, scheduler, worker_id='int5-export-a').run_once()
    imported, _, _ = enqueue_import(d, client, fetch_export(d, client, task['id']))
    worker = PortableTaskWorker(jobs, scheduler, worker_id='int5-import-a')
    while response(client.get(BASE+'/tasks/'+str(imported)), 200)['state'] == 'queued':
        assert worker.run_once()
    copy = response(client.get(BASE+'/tasks/'+str(imported)), 200)
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        restored, = PgSlideRepository(tx).list(UUID(copy['result_id']))['items']
        # One open export per account: the first one is done with.
        life = PortableLifecycle(tx)
        for row in life.rows("""SELECT id FROM portable_transfers WHERE owner_id=:owner AND kind='export'
                                AND state<>'closed'""").all():
            life.close(row['id'])
    # Exporting the copy after an edit carries the page once, at its live version, with its whole history.
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        PgSlideRepository(tx).update(UUID(restored['id']), {'base_revision': 2, 'title': 'Edited synthetic page'}, uuid4())
    again = response(client.post(BASE+'/exports', json=dict(body, scope_id=copy['result_id']), headers=write_headers(d)), 202)
    assert PortableTaskWorker(jobs, scheduler, worker_id='int5-reexport').run_once()
    with ZipFile(io.BytesIO(fetch_export(d, client, again['id']))) as archive:
        prefix = UUID(copy['result_id']).hex + '/'
        page, = json.loads(archive.read(prefix+'session.json'))['slides']
        assert (page['version'], page['title'], page['rotation']) == (3, 'Edited synthetic page', 90)
        assert [item['version'] for item in page['versions']] == [1, 2]
        media = json.loads(archive.read(prefix+'manifest.json'))['media']
        assert sorted(entry['version'] for entry in media) == [1, 2, 3]
        assert len({entry['archive_path'] for entry in media}) == 1


def test_slide_times_accept_integral_json_numbers_only(d, pages):
    _, asset = available(d)
    path = BASE + f'/class-sessions/{d.classroom.id}/slides'
    made = response(pages.post(path, headers=write_headers(d), json=slide_body(asset['id'], start_ms=1000.0, end_ms=2e3)), 201)
    assert (made['start_ms'], made['end_ms']) == (1000, 2000)
    # The integer spelling of the same request replays it under the same key.
    detail, key = BASE + '/slides/' + made['id'], uuid4()
    moved = response(pages.patch(detail, headers=write_headers(d, key), json={'base_revision': 1, 'start_ms': 1500.0}), 200)
    assert response(pages.patch(detail, headers=write_headers(d, key), json={'base_revision': 1, 'start_ms': 1500}), 200) == moved
    refused = pages.patch(detail, headers=write_headers(d), json={'base_revision': 2, 'start_ms': 1500.5})
    assert refused.status_code == 422, refused.text


def test_native_slide_zip_has_one_asset_for_two_immutable_versions(d, enabled, scheduler):
    jobs, client = enabled
    image = io.BytesIO()
    Image.new('RGB', (2, 3), 'red').save(image, 'PNG')
    _, asset = media_upload(d, client, image.getvalue(), mime='image/png', purpose='slide', classroom=str(d.classroom.id))
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        repo = PgSlideRepository(tx)
        first = repo.create(d.classroom.id, slide_body(asset['id']), uuid4())
        repo.update(UUID(first['id']), {'base_revision': 1, 'rotate':'right','start_ms':2000}, uuid4())
    body = dict(scope='class_session',scope_id=str(d.classroom.id),format='zip',
                include_audio=False,confirmed_audio_privacy=False,allow_missing=False)
    task = response(client.post(BASE+'/exports', json=body, headers=write_headers(d)), 202)
    assert PortableTaskWorker(jobs,scheduler,worker_id='int5-export').run_once()
    exported = fetch_export(d, client, task['id'])
    with ZipFile(io.BytesIO(exported)) as archive:
        prefix = d.classroom.id.hex + '/'
        page, = json.loads(archive.read(prefix+'session.json'))['slides']
        assert (page['version'],page['rotation'],page['start']) == (2,90,2)
        old, = page['versions']
        assert (old['version'],old['rotation'],old['start']) == (1,0,0)
        manifest = json.loads(archive.read(prefix+'manifest.json'))
        assert {entry['original_path'] for entry in manifest['media']} == {old['path'],page['path']}
        assert len({entry['archive_path'] for entry in manifest['media']}) == 1
    # Importing the archive recreates the page with its history in an independent classroom.
    imported, _, _ = enqueue_import(d, client, exported)
    worker = PortableTaskWorker(jobs, scheduler, worker_id='int5-import')
    while response(client.get(BASE+'/tasks/'+str(imported)), 200)['state'] == 'queued':
        assert worker.run_once()
    copy = response(client.get(BASE+'/tasks/'+str(imported)), 200)
    assert copy['state'] == 'succeeded'
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        restored, = PgSlideRepository(tx).list(UUID(copy['result_id']))['items']
    assert (restored['revision'], restored['rotation'], restored['start_ms'], restored['title']) == (2, '90', 2000, 'Synthetic page')
    assert restored['id'] != first['id'] and restored['asset_id'] != asset['id']
    assert [row['revision'] for row in rows(d, 'SELECT revision FROM slide_versions WHERE slide_id=:id ORDER BY revision',
                                            id=UUID(restored['id']))] == [1, 2]
    # A slide-only archive depends on the course that owns the bound material, not only on its media.
    result = response(client.get(BASE+'/tasks/'+task['id']), 200)['result_id']
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        destination = tx.catalog.create_course(d.semester.id, 'Synthetic destination')
        tx.catalog.move_class_session(d.classroom.id, 1, destination.id)
    open_archive = lambda: client.post(f'{BASE}/media/{result}/access', json={}, headers=write_headers(d)).status_code
    assert open_archive() == 200
    delete(d, 'course', d.course.id)
    assert open_archive() in (404, 410)
    assert client.get(BASE+'/tasks/'+task['id']).status_code in (404, 410)
