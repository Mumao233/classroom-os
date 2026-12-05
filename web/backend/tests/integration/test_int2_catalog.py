"""INT-2 contract over real PostgreSQL sessions, capture leases and the deletion ledger."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime
from hashlib import sha256
import json
from threading import Barrier, Event
from types import SimpleNamespace
from uuid import NAMESPACE_URL, UUID, uuid4, uuid5

import pytest
import sqlalchemy as sa
from fastapi.testclient import TestClient

from catalog_support import catalog_for
from classroom_web.application.operations import OperationsService
from classroom_web.domain.data import OwnerContext, Resource
from classroom_web.entrypoints.http import create_app
from classroom_web.infrastructure.auth_crypto import digest
from classroom_web.infrastructure import deletion_repository
from classroom_web.infrastructure.repositories import PgCatalogRepository
from classroom_web.infrastructure.sync_repository import PgSyncRepository
from deletion_support import auth, as_user, contract, d, deploy, new_user, one, pg, services
from test_authentication import BASE, login
from test_capture_recovery import acquire_body, capture, command_body, headers
from test_deletion_lifecycle import delete, preview, submit
from test_private_media import access, available


def catalog_app(m):
    return create_app(auth=m.a.service, contract=contract(), origin='https://testserver',
                      deletion=m.deletion, capture=m.capture, catalog=m.catalog,
                      operations=OperationsService(auth=m.a.service, database=m.pg.db))


@pytest.fixture
def catalog(capture):
    m = capture
    m.catalog = catalog_for(m)
    with TestClient(catalog_app(m), base_url='https://testserver') as client:
        client.cookies.update(m.client.cookies)
        m.client = m.a.client = client
        yield m


def result(response, status=200):
    assert response.status_code == status, response.text
    assert response.headers['cache-control'] == 'no-store'
    return response.json()


def error(response, status, code):
    detail = result(response, status)['error']
    assert detail['code'] == code
    return detail


def get(m, path, **params):
    return result(m.client.get(BASE + path, params=params))


def create(m, path, body, key=None):
    return result(m.client.post(BASE + path, headers=headers(m, key), json=body), 201)


def patch(m, path, body, key=None):
    return m.client.patch(BASE + path, headers=headers(m, key), json=body)


def test_two_accounts_material_language_move_and_revocation(catalog):
    m = catalog
    term = create(m, '/semesters', dict(name='合成学期', starts_on='2026-01-01', ends_on='2026-06-30'))
    term_url = '/semesters/' + term['id']
    english = create(m, '/courses', dict(semester_id=term['id'], name='物理', english_name='Physics', language='en'))
    course_url = '/courses/' + english['id']
    materials = course_url + '/materials'
    first, = get(m, materials)['items']
    assert (first['revision'], first['language'], first['glossary'], first['syllabus']) == (1, 'en', [], '')
    a = create(m, '/class-sessions', dict(course_id=english['id'], title='合成 A'))
    assert a['language'] == 'en' and a['flows']['capture'] == 'idle'
    long_text = '合成教材' * 6000
    key = str(uuid5(NAMESPACE_URL, term_url))
    body = dict(base_revision=1, syllabus=long_text, glossary=[], language='zh')
    second = create(m, materials, body, key)
    assert second['id'] != first['id'] and second['syllabus'] == long_text and second['revision'] == 2
    assert create(m, materials, body, key) == second
    assert error(m.client.post(BASE + materials, headers=headers(m), json=body),
                 409, 'REVISION_CONFLICT')['current_revision'] == 2
    b = create(m, '/class-sessions', dict(course_id=english['id'], title='合成 B'))
    b_url = '/class-sessions/' + b['id']
    assert b['language'] == 'zh'
    b = result(patch(m, b_url, dict(base_revision=b['revision'], language='mixed')))
    assert b['language'] == 'mixed'
    updated_course = get(m, course_url)
    assert updated_course['language'] == 'zh' and updated_course['revision'] == english['revision'] + 1
    result(patch(m, course_url, dict(base_revision=updated_course['revision'], language='en')))
    explicit = create(m, '/class-sessions', dict(course_id=english['id'], title='显式自动', language='auto'))
    inherited = create(m, '/class-sessions', dict(course_id=english['id'], title='后续课堂'))
    assert explicit['language'] == 'auto' and inherited['language'] == 'en'
    assert get(m, materials)['items'] == [second, first]
    a_url = '/class-sessions/' + a['id']
    assert get(m, a_url, revision=a['revision']) == a
    assert get(m, b_url) == b
    other_course = create(m, '/courses', dict(semester_id=str(m.semester.id), name='目标课程'))
    assert other_course['language'] == 'auto'
    move = dict(base_revision=a['revision'], course_id=other_course['id'])
    move_key = str(uuid4())
    def move_receipt():
        with m.pg.db.authorized_transaction(m.a.service.principal(m.ctx)) as tx:
            return PgSyncRepository(tx).receipt('updateClassSession', UUID(move_key))

    moved = result(patch(m, a_url, move, move_key))
    assert moved['language'] == 'en' and moved['course_id'] == other_course['id']
    assert one(m, 'SELECT course_material_version_id AS id FROM class_sessions WHERE id=:id',
               id=UUID(a['id']))['id'] == UUID(first['id'])
    assert result(patch(m, a_url, move, move_key)) == moved
    assert move_receipt()['revision'] == moved['revision']
    # The client can recompute this value from its own request, without a server key.
    sent = ('{"body":{"base_revision":%d,"course_id":"%s"},"target":{"class_session_id":"%s"}}'
            % (a['revision'], other_course['id'], a['id']))
    assert move_receipt()['request_sha256'] == sha256(sent.encode()).hexdigest()
    assert error(m.client.get(BASE + a_url, params=dict(revision=1)), 409, 'REVISION_CONFLICT')['current_revision'] == 2
    assert get(m, '/courses', q=' hYs ', semester_id=term['id'])['items'] == [get(m, course_url)]
    assert get(m, '/search', q='合成 B')['items'][0]['object_id'] == b['id']
    page = get(m, '/semesters', limit=1)
    assert page['next_cursor'] and get(m, '/semesters', limit=1, cursor=page['next_cursor'])['items']
    error(patch(m, term_url, dict(base_revision=1, ends_on='2025-01-01')), 422, 'VALIDATION_FAILED')
    archived = result(patch(m, term_url, dict(base_revision=1, archived=True, ends_on=None)))
    assert archived['archived'] and archived['ends_on'] is None and archived == get(m, term_url, revision=2)
    assert get(m, '/courses', semester_id=term['id'])['items'] == [get(m, course_url)]

    owner_email = m.a.email
    as_user(m, new_user(m).email)
    other_term = create(m, '/semesters', dict(name=term['name']))
    own_course = create(m, '/courses', dict(name='物理', semester_id=other_term['id']))
    create(m, '/courses/' + own_course['id'] + '/materials', dict(body, syllabus='第二账号'))
    own_class = create(m, '/class-sessions', dict(course_id=own_course['id'], title='合成 B'))
    assert own_class['language'] == 'zh'
    for url in (term_url, course_url, materials, a_url, b_url):
        error(m.client.get(BASE + url), 404, 'NOT_FOUND')
    error(patch(m, b_url, dict(base_revision=b['revision'], title='外部写入')), 404, 'NOT_FOUND')
    error(m.client.get(BASE + '/semesters', params=dict(limit=1, cursor=page['next_cursor'])), 422, 'VALIDATION_FAILED')
    assert get(m, '/search', q='合成 B')['items'][0]['object_id'] == own_class['id']
    as_user(m, owner_email)
    delete(m, 'course', UUID(english['id']))
    for url in (course_url, materials, b_url, a_url):
        error(m.client.get(BASE + url), 410, 'GONE')
    error(patch(m, a_url, move, move_key), 410, 'GONE')
    assert move_receipt()['status'] == 'deleted'
    error(m.client.post(BASE + materials, json=body, headers=headers(m, key)), 410, 'GONE')
    assert get(m, '/courses', semester_id=term['id'])['items'] == []
    assert get(m, '/class-sessions', course_id=other_course['id'])['items'] == []


def test_moved_class_content_closes_with_the_course_that_owns_its_material(capture):
    m = capture
    media = SimpleNamespace(**dict(vars(m), client=TestClient(m.app, base_url='https://testserver')))
    media.client.cookies.update(m.client.cookies)
    _, asset = available(media)
    path = access(media, asset)
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        destination = tx.catalog.create_course(m.semester.id, 'Synthetic destination')
        tx.catalog.move_class_session(m.classroom.id, 1, destination.id)
    assert media.client.get(path).status_code == 200
    # The preview names the classroom that closes with the material (B, 2026-12-05).
    shown = preview(m, 'course', m.course.id).json()
    assert shown['moved_class_sessions'] == [dict(id=str(m.classroom.id), title=m.classroom.title,
                                                  course_id=str(destination.id))]
    delete(m, 'course', m.course.id)
    assert media.client.get(path).status_code in (404, 410)
    error(media.client.post(BASE + f'/media/{asset["id"]}/access', json={}, headers=headers(m)), 410, 'GONE')
    error(media.client.post(BASE + '/media/uploads', headers=headers(m), json=dict(
        purpose='slide', class_session_id=str(m.classroom.id), mime_type='image/png', byte_length=1,
        sha256='0'*64, filename='synthetic.png')), 410, 'GONE')
    room = f'/class-sessions/{m.classroom.id}'
    error(m.client.post(BASE + room + '/capture/acquire', json=acquire_body(m), headers=headers(m)), 410, 'GONE')
    assert one(m, 'SELECT count(*) AS n FROM capture_leases WHERE owner_id=:owner', owner=m.uid)['n'] == 0
    # The owner can still erase what the moved classroom holds.
    delete(m, 'class_session', m.classroom.id)


def test_deletion_previews_list_and_bind_classrooms_moved_out_of_the_scope(capture, monkeypatch):
    m = capture
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        nearby = tx.catalog.create_course(m.semester.id, 'Synthetic nearby course')
        other_term = tx.catalog.create_semester('Synthetic other term')
        far = tx.catalog.create_course(other_term.id, 'Synthetic far course')
        rooms = [tx.catalog.create_class_session(m.course.id, title) for title in ('移出一', '移出二')]
        tx.catalog.move_class_session(rooms[0].id, 1, nearby.id)
        tx.catalog.move_class_session(rooms[1].id, 1, far.id)
    shown = preview(m, 'course', m.course.id).json()
    assert shown['moved_class_sessions'] == sorted([dict(id=str(rooms[0].id), title='移出一', course_id=str(nearby.id)),
        dict(id=str(rooms[1].id), title='移出二', course_id=str(far.id))], key=lambda room: room['id'])
    # Inside the semester only the classroom in the other term is outside the scope.
    term = preview(m, 'semester', m.semester.id).json()
    assert [room['id'] for room in term['moved_class_sessions']] == [str(rooms[1].id)]
    assert 'moved_class_sessions' not in preview(m, 'class_session', m.classroom.id).json()
    # A list longer than the contract allows is refused, never cut short.
    with monkeypatch.context() as patch:
        patch.setattr(deletion_repository, 'MOVED_CLASS_SESSIONS_LIMIT', 1)
        error(preview(m, 'course', m.course.id), 422, 'CAPACITY_EXCEEDED')
        assert preview(m, 'semester', m.semester.id).status_code == 200
    # The confirmation covers exactly the listed classrooms.
    delete(m, 'class_session', rooms[0].id)
    error(submit(m, 'course', m.course.id, shown), 422, 'VALIDATION_FAILED')
    fresh = preview(m, 'course', m.course.id).json()
    assert [room['id'] for room in fresh['moved_class_sessions']] == [str(rooms[1].id)]
    # So does every shown record: a rename after the preview needs a fresh one.
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        tx.catalog.update_class_session(rooms[1].id, tx.catalog.get_class_session(rooms[1].id).revision, title='移出二改名')
    error(submit(m, 'course', m.course.id, fresh), 422, 'VALIDATION_FAILED')
    fresh = preview(m, 'course', m.course.id).json()
    assert [room['title'] for room in fresh['moved_class_sessions']] == ['移出二改名']
    assert submit(m, 'course', m.course.id, fresh).status_code == 202
    # Closed with the material, as the preview said.
    room = f'/class-sessions/{rooms[1].id}'
    error(m.client.post(BASE + room + '/capture/acquire', json=acquire_body(m), headers=headers(m)), 410, 'GONE')


def test_profile_functions_require_the_matching_live_session(catalog):
    m = catalog
    session = digest('session', m.ctx.session)
    read = sa.text('SELECT classroom_web_catalog_me(:session)')
    write = sa.text("SELECT classroom_web_catalog_profile(:session,1,'{\"nickname\":\"synthetic\"}')")
    other = new_user(m)
    # A worker knows an account UUID but holds no browser session; another account's session is no substitute.
    for owner, proof in ((m.uid, '0'*64), (m.uid, None), (other.uid, session)):
        with m.pg.db.transaction(OwnerContext(owner)) as tx:
            assert tx.connection.scalar(read, {'session': proof}) is None
        with pytest.raises(sa.exc.DBAPIError) as refused, m.pg.db.transaction(OwnerContext(owner)) as tx:
            tx.connection.execute(write, {'session': proof})
        assert refused.value.orig.sqlstate == '42501'
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        shown = tx.connection.scalar(read, {'session': session})
    # The function locks the session row, so the request must wait for this transaction to end.
    assert shown == get(m, '/me')


def test_write_whose_commit_acknowledgement_is_lost_is_unknown_and_replays(catalog, monkeypatch):
    m = catalog
    body, key = dict(name='提交确认丢失'), str(uuid4())
    original = m.pg.db.authorized_transaction

    @contextmanager
    def lost(*args, **kwargs):
        with original(*args, **kwargs) as tx:
            yield tx
        raise sa.exc.OperationalError('COMMIT', {}, Exception('connection lost'), connection_invalidated=True)

    with monkeypatch.context() as outage:
        outage.setattr(m.pg.db, 'authorized_transaction', lost)
        shown = m.client.post(BASE + '/semesters', json=body, headers={**headers(m), 'Idempotency-Key': key})
        assert error(shown, 503, 'RESULT_UNKNOWN')['retryable'] is False
        # A read changes nothing, so an ordinary storage failure stays retryable.
        assert error(m.client.get(BASE + '/semesters'), 503, 'STORAGE_UNAVAILABLE')['retryable'] is True
    replayed = m.client.post(BASE + '/semesters', json=body, headers={**headers(m), 'Idempotency-Key': key})
    assert replayed.status_code == 201
    assert [item['id'] for item in get(m, '/semesters')['items'] if item['name'] == body['name']] == [replayed.json()['id']]


def test_material_upload_may_take_longer_than_an_ordinary_request(catalog):
    m = catalog
    path = BASE + f'/courses/{m.course.id}/materials'
    content = json.dumps(dict(base_revision=1, syllabus='慢速上传', glossary=[], language='auto')).encode()
    request = m.client.build_request('POST', path, content=content,
                                     headers={**headers(m), 'Content-Type': 'application/json'})
    scope = dict(type='http', asgi={'version': '3.0'}, http_version='1.1', method='POST', scheme='https',
                 path=path, raw_path=path.encode(), query_string=b'', root_path='', client=('127.0.0.1', 1),
                 server=('testserver', 443), headers=[(name.lower(), value) for name, value in request.headers.raw])
    parts, sent = [content[:20], content[20:40], content[40:]], []

    async def receive():
        if not parts:
            await asyncio.Event().wait()
        await asyncio.sleep(2)  # 6 seconds in all: past the old limit and past the 5 second request budget.
        part = parts.pop(0)
        return dict(type='http.request', body=part, more_body=bool(parts))

    async def send(message):
        sent.append(message)

    asyncio.run(m.client.app(scope, receive, send))
    body = b''.join(message.get('body', b'') for message in sent)
    assert sent[0]['status'] == 201, body
    assert json.loads(body)['syllabus'] == '慢速上传'


def test_material_upload_rechecks_the_deletion_gate_after_the_body_arrives(catalog, monkeypatch):
    m = catalog
    path = BASE + f'/courses/{m.course.id}/materials'
    content = json.dumps(dict(base_revision=1, syllabus='门已关闭', glossary=[], language='auto')).encode()
    request = m.client.build_request('POST', path, content=content,
                                     headers={**headers(m), 'Content-Type': 'application/json'})
    scope = dict(type='http', asgi={'version': '3.0'}, http_version='1.1', method='POST', scheme='https',
                 path=path, raw_path=path.encode(), query_string=b'', root_path='', client=('127.0.0.1', 1),
                 server=('testserver', 443), headers=[(name.lower(), value) for name, value in request.headers.raw])
    parts, sent = [content[:20], content[20:]], []

    async def receive():
        if not parts:
            await asyncio.Event().wait()
        if len(parts) == 1:
            # Admission closes while the upload is paused half way (``ready`` reads the shared admission).
            monkeypatch.setattr(m.deletion, 'admission', lambda: None)
        part = parts.pop(0)
        return dict(type='http.request', body=part, more_body=bool(parts))

    async def send(message):
        sent.append(message)

    asyncio.run(m.client.app(scope, receive, send))
    body = b''.join(message.get('body', b'') for message in sent)
    assert sent[0]['status'] == 503, body
    # The shared gate (INT-3) sees admission withdrawn before the reply and cannot tell whether a
    # write committed, so the client gets RESULT_UNKNOWN; the rows below show none did.
    assert json.loads(body)['error']['code'] == 'RESULT_UNKNOWN'
    monkeypatch.undo()
    assert get(m, f'/courses/{m.course.id}')['revision'] == 1
    assert one(m, 'SELECT count(*) AS n FROM course_material_versions WHERE owner_id=:owner AND course_id=:course',
               owner=m.uid, course=m.course.id)['n'] == 1


def test_resource_ids_are_compared_as_uuids(catalog):
    m = catalog
    course = str(m.course.id)
    assert get(m, '/courses/' + course.upper()) == get(m, '/courses/' + course)
    listed = get(m, '/class-sessions?course_id=' + course)
    assert listed['items'] and get(m, '/class-sessions?course_id=' + course.upper())['items'] == listed['items']
    # A retry that spells the path identifier differently settles the same write.
    key, body = str(uuid4()), dict(base_revision=1, name='大小写重放')
    first = result(patch(m, '/courses/' + course.upper(), body, key))
    assert result(patch(m, '/courses/' + course, body, key)) == first


def test_material_upload_admits_the_caller_before_reading_the_body(catalog):
    m = catalog
    path = BASE + f'/courses/{m.course.id}/materials'
    content = json.dumps(dict(base_revision=1, syllabus='合成', glossary=[], language='zh')).encode()

    async def call(receive, *, session=m.ctx.session, csrf=m.ctx.csrf):
        sent = []
        async def send(message):
            sent.append(message)
        fields = {'host': 'testserver', 'origin': 'https://testserver', 'sec-fetch-site': 'same-origin',
                  'content-type': 'application/json', 'idempotency-key': str(uuid4()), 'x-csrf-token': csrf}
        if session is not None:
            fields['cookie'] = '__Host-classroom_session=' + session
        await m.client.app(dict(
            type='http', asgi={'version': '3.0'}, http_version='1.1', method='POST', scheme='https', path=path,
            raw_path=path.encode(), root_path='', query_string=b'', client=('127.0.0.1', 50000),
            server=('testserver', 443), headers=[(k.encode(), v.encode()) for k, v in fields.items()]), receive, send)
        return sent[0]['status']

    async def scenario():
        reads = []
        async def untouched():
            reads.append(1)
            return {'type': 'http.disconnect'}
        assert await call(untouched, session=None) == 401
        assert await call(untouched, csrf='A'*43) == 403
        assert reads == []
        waiting, full, opened = [], asyncio.Event(), asyncio.Event()
        def held():
            done = []
            async def receive():
                if done:
                    return {'type': 'http.disconnect'}
                done.append(1)
                waiting.append(1)
                if len(waiting) == 4:
                    full.set()
                await opened.wait()
                return {'type': 'http.request', 'body': content, 'more_body': False}
            return receive
        uploads = [asyncio.create_task(call(held())) for _ in range(4)]
        await asyncio.wait_for(full.wait(), 5)
        assert await call(untouched) == 429 and reads == []
        opened.set()
        assert sorted(await asyncio.gather(*uploads)) == [201, 409, 409, 409]
        assert await call(held()) == 409  # every slot came back

    asyncio.run(scenario())


def test_account_cas_replay_csrf_and_session_revocation(catalog):
    m = catalog
    me = get(m, '/me')
    assert me['id'] == str(m.uid)
    body = dict(base_revision=me['revision'], nickname='合成昵称', school='测试学校')
    key = str(uuid4())
    def revision_patch(raw):
        return m.client.patch(BASE + '/me', headers={**headers(m), 'Content-Type': 'application/json'},
                              content='{"nickname":"synthetic","base_revision":' + raw + '}')
    error(revision_patch(str(me['revision']) + '.000000000000000001'), 422, 'VALIDATION_FAILED')
    assert error(revision_patch('1e100'), 409, 'REVISION_CONFLICT')['current_revision'] == me['revision']
    missing_csrf = headers(m)
    del missing_csrf['X-CSRF-Token']
    error(m.client.patch(BASE + '/me', json=body, headers=missing_csrf), 403, 'FORBIDDEN')
    for url, field in (('/me', 'nickname'), ('/semesters/' + str(m.semester.id), 'name'),
                       ('/courses/' + str(m.course.id), 'name'), ('/class-sessions/' + str(m.classroom.id), 'title')):
        error(patch(m, url, dict(base_revision=1)), 422, 'VALIDATION_FAILED')
        error(patch(m, url, {field: '没有版本'}), 422, 'VALIDATION_FAILED')
    changed = result(patch(m, '/me', body, key))
    assert changed == get(m, '/me') == result(patch(m, '/me', body, key))
    error(patch(m, '/me', dict(body, school='不同正文'), key), 409, 'IDEMPOTENCY_MISMATCH')
    assert changed['revision'] == me['revision'] + 1
    with TestClient(catalog_app(m), base_url='https://testserver') as second:
        other = SimpleNamespace(client=second, email=m.a.email)
        second_headers = dict(headers(m), **{'X-CSRF-Token': login(other)['csrf_token']})
        start = Barrier(2)
        def submit(client, request_headers, major):
            start.wait(timeout=5)
            return client.patch(BASE + '/me', headers=request_headers, json=dict(base_revision=changed['revision'], major=major))
        with ThreadPoolExecutor(max_workers=2) as pool:
            pending = [pool.submit(submit, m.client, headers(m), '甲'), pool.submit(submit, second, second_headers, '乙')]
            responses = sorted((future.result(timeout=10) for future in pending), key=lambda r: r.status_code)
    winner = result(responses[0])
    assert error(responses[1], 409, 'REVISION_CONFLICT')['current_revision'] == winner['revision']
    assert winner['revision'] == changed['revision'] + 1 and result(patch(m, '/me', body, key)) == winner
    cleared = result(patch(m, '/me', dict(base_revision=winner['revision'], nickname='')))
    assert cleared['nickname'] == '' and cleared['school'] == body['school']
    with m.pg.admin.begin() as conn:
        conn.execute(sa.text('UPDATE users SET security_epoch=security_epoch+1 WHERE id=:id'), {'id': m.uid})
    error(m.client.get(BASE + '/me'), 401, 'UNAUTHENTICATED')
    error(patch(m, '/me', body, key), 401, 'UNAUTHENTICATED')


@pytest.mark.parametrize('first', ['patch', 'acquire'])
def test_first_epoch_and_language_patch_serialize(catalog, monkeypatch, first):
    m = catalog
    room = '/class-sessions/' + str(m.classroom.id)
    initial = result(patch(m, room, dict(base_revision=1, language='mixed')))
    locked, contender = Event(), Event()
    original = PgCatalogRepository._load

    # Both devices use distinct sessions. Meet at the actual class row lock.
    def observe(repo, resource, identity, *, write=False, share=False):
        target = resource == Resource.CLASS_SESSION and identity == m.classroom.id and (share or write)
        leader = (first == 'patch') == write
        if target and not leader:
            contender.set()
        row = original(repo, resource, identity, write=write, share=share)
        if target and leader and not locked.is_set():
            locked.set()
            assert contender.wait(3)
        return row

    with TestClient(catalog_app(m), base_url='https://testserver') as device:
        session = login(SimpleNamespace(client=device, email=m.a.email))
        def change():
            return device.patch(BASE + room, headers=dict(headers(m), **{'X-CSRF-Token': session['csrf_token']}),
                                json=dict(base_revision=initial['revision'], language='en'))
        def capture_first_epoch():
            return m.client.post(BASE + room + '/capture/acquire', headers=headers(m), json=acquire_body(m))
        with monkeypatch.context() as hooks, ThreadPoolExecutor(max_workers=2) as pool:
            hooks.setattr(PgCatalogRepository, '_load', observe)
            first_call, next_call = (change, capture_first_epoch) if first == 'patch' else (capture_first_epoch, change)
            lead = pool.submit(first_call)
            assert locked.wait(3)
            follow = pool.submit(next_call)
            replies = [lead.result(timeout=10), follow.result(timeout=10)]
    changed, acquired = replies if first == 'patch' else reversed(replies)
    lease = result(acquired, 201)
    if first == 'patch':
        language = result(changed)['language']
        assert language == 'en'
    else:
        assert error(changed, 409, 'CLASS_LANGUAGE_LOCKED')['retryable'] is False
        language = 'mixed'
    state = get(m, room)
    first_epoch = one(m, 'SELECT min(wall_started_at) AS t FROM capture_epochs WHERE class_session_id=:id',
                      id=m.classroom.id)['t']
    assert state['language'] == language and state['flows']['capture'] == 'recording'
    assert state == get(m, '/class-sessions', course_id=str(m.course.id))['items'][0]
    course = get(m, '/courses/' + str(m.course.id))
    assert get(m, '/courses', semester_id=str(m.semester.id))['items'] == [course]
    assert datetime.fromisoformat(course['last_class_session_at']) == datetime.fromisoformat(state['started_at']) == first_epoch
    result(m.client.post(BASE + room + '/capture/stop', headers=headers(m),
                         json=command_body(lease, manifest_sha256='1'*64, known_gaps=[])))
    after = get(m, room)
    titled = result(patch(m, room, dict(base_revision=after['revision'], language=language, title='停采后标题')))
    assert error(patch(m, room, dict(base_revision=after['revision'], language='zh')),
                 409, 'REVISION_CONFLICT')['current_revision'] == titled['revision']
    error(patch(m, room, dict(base_revision=titled['revision'], title='整笔回滚', language='zh')),
          409, 'CLASS_LANGUAGE_LOCKED')
    assert get(m, room) == titled


def test_anonymous_meta_publishes_one_immutable_policy_and_old_consent_is_rejected(catalog):
    m = catalog
    kinds = ('microphone', 'recovery', 'asr')
    v1, v2 = str(uuid4()), str(uuid4())
    def publish_text(conn, kind, version):
        notice = dict(kind=kind, version=version, body=f'合成联调授权原文 {kind} {version}')
        conn.execute(sa.text('INSERT INTO capture_consent_texts(kind,version,body) VALUES(:kind,:version,:body)'), notice)
        return dict(version=version, text=notice['body'])
    with m.pg.admin.begin() as conn:
        conn.execute(sa.text("""UPDATE capture_policy SET microphone_consent_version=:version,
            recovery_consent_version=:version, asr_consent_version=:version"""), {'version': v1})
        published = {kind: publish_text(conn, kind, v1) for kind in kinds[:2]}
    # No cookie, CSRF or prior login on this client.
    with TestClient(catalog_app(m), base_url='https://testserver') as anonymous:
        def meta():
            return result(anonymous.get(BASE + '/meta'))
        error(anonymous.get(BASE + '/me'), 401, 'UNAUTHENTICATED')
        error(anonymous.post(BASE + '/semesters', json={'name': 'Synthetic'}, headers=headers(m)), 401, 'UNAUTHENTICATED')
        assert meta()['capture_consents'] is None
        with m.pg.admin.begin() as conn:
            published['asr'] = publish_text(conn, 'asr', v1)
        shown = meta()
        assert shown['capture_consents'] == published
        assert shown['minimum_client_build'] == m.catalog.deployment_meta()['minimum_client_build']
        assert shown['features'] == m.catalog.deployment_meta()['features']
        assert shown['limits'] == dict(m.catalog.deployment_meta()['limits'], heartbeat_seconds=None, capture_lease_seconds=30)
        assert datetime.fromisoformat(shown['server_time']).tzinfo is not None
        with m.pg.admin.begin() as conn:
            updated = publish_text(conn, 'asr', v2)
            conn.execute(sa.text('UPDATE capture_policy SET asr_consent_version=:version'), {'version': v2})
        assert meta()['capture_consents'] == dict(published, asr=updated)
        acquire_url = BASE + f'/class-sessions/{m.classroom.id}/capture/acquire'
        versions = {kind + '_consent_version': v1 for kind in kinds}
        error(m.client.post(acquire_url, headers=headers(m), json=acquire_body(m, **versions)), 403, 'CONSENT_REQUIRED')
        assert one(m, 'SELECT count(*) AS n FROM capture_leases WHERE owner_id=:owner', owner=m.uid)['n'] == 0
        assert one(m, 'SELECT count(*) AS n FROM consent_records WHERE owner_id=:owner', owner=m.uid)['n'] == 0
        versions['asr_consent_version'] = v2
        result(m.client.post(acquire_url, headers=headers(m), json=acquire_body(m, **versions)), 201)
        with m.pg.admin.begin() as conn:
            conn.execute(sa.text('UPDATE capture_policy SET enabled=false'))
        assert meta()['capture_consents'] is None and meta()['limits']['capture_lease_seconds'] is None
    for statement in ('UPDATE capture_consent_texts SET body=body', 'DELETE FROM capture_consent_texts',
                      'TRUNCATE capture_consent_texts'):
        with pytest.raises(sa.exc.DBAPIError), m.pg.admin.begin() as conn:
            conn.exec_driver_sql(statement)


def test_catalog_read_and_write_obey_restore_gate_and_strict_queries(catalog):
    m = catalog
    error(m.client.get(BASE + '/courses', params=[('limit', '1'), ('limit', '2')]), 422, 'VALIDATION_FAILED')
    error(m.client.get(BASE + '/courses', params={'limit': 101}), 422, 'VALIDATION_FAILED')
    error(m.client.get(BASE + '/me', params={'owner_id': str(m.uid)}), 422, 'VALIDATION_FAILED')
    m.deletion.reconcile(admit=False)
    error(m.client.get(BASE + '/courses'), 503, 'SERVICE_DISABLED')
    error(patch(m, '/me', dict(base_revision=1, nickname='Synthetic')), 503, 'SERVICE_DISABLED')
