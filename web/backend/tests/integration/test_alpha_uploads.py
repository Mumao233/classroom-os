"""Unbuffered Alpha requests against the real VMware PostgreSQL application."""
import asyncio
import json
from uuid import uuid4

import pytest

from classroom_web.entrypoints import alpha_beta, http
from test_alpha_beta import _client, _config, _isolated
from test_text_beta import ORIGIN, _activate, _post, _read, _student


@pytest.fixture
def alpha(pg, tmp_path):
    with _isolated(pg) as (_, beta, urls):
        with _client(alpha_beta.workspace, _config(tmp_path, beta, urls), tmp_path) as client:
            yield client, beta.accounts[1]


async def _stream(client, path, csrf, receive, *, anonymous=False):
    path = http.PREFIX + path
    request = client.build_request('POST', path, headers={
        'Origin': ORIGIN, 'Sec-Fetch-Site': 'same-origin', 'X-CSRF-Token': csrf,
        'Content-Type': 'application/json', 'Idempotency-Key': str(uuid4())})
    excluded = {b'content-length'} | ({b'cookie'} if anonymous else set())
    headers = [(name.lower(), value) for name, value in request.headers.raw if name.lower() not in excluded]
    headers.append((b'transfer-encoding', b'chunked'))
    scope = dict(type='http', asgi={'version': '3.0'}, http_version='1.1', method='POST', scheme='https',
                 path=path, raw_path=path.encode(), query_string=b'', root_path='', client=None,
                 server=('class.example.org', 443), headers=headers)
    sent = []

    async def send(message):
        sent.append(message)

    await client.app(scope, receive, send)
    return sent[0]['status'], json.loads(b''.join(message.get('body', b'') for message in sent))


def _slow(client, path, csrf, body, *, delay=.45):
    raw = json.dumps(body, ensure_ascii=False).encode()
    parts = [raw[:13], raw[13:33], raw[33:]]

    async def receive():
        await asyncio.sleep(delay)
        return {'type': 'http.request', 'body': parts.pop(0), 'more_body': bool(parts)}

    return asyncio.run(_stream(client, path, csrf, receive))


def test_streamed_note_revision_sync_and_resolution_have_fresh_processing_time(alpha):
    client, account = alpha
    _, csrf = _activate(client, account)
    semester = _post(client, '/semesters', csrf, dict(name='慢速网络')).json()['id']
    course = _post(client, '/courses', csrf, dict(semester_id=semester, name='经济学')).json()['id']
    room = _post(client, '/class-sessions', csrf, dict(course_id=course, title='第一课')).json()['id']
    # 5.7 seconds exceeds even the normal *processing* deadline, with progress throughout.
    content = '中文笔记' * 12000
    status, note = _slow(client, '/review-documents', csrf, dict(
        class_session_id=room, title='原稿', body_markdown=content, draft_id=str(uuid4())), delay=1.9)
    assert status == 201
    document = '/review-documents/' + note['id']
    first = note['latest_personal_revision_id']
    assert _read(client, '/review-revisions/' + first, csrf).json()['body_markdown'] == content
    body = dict(base_revision=note['revision'], base_content_revision_id=first, draft_id=str(uuid4()),
                body_markdown='第二稿', personal_note='')
    status, saved = _slow(client, document + '/personal-revisions', csrf, body)
    assert status == 201
    draft = str(uuid4())
    stale = dict(op_id=str(uuid4()), object_type='personal_revision', object_id=note['id'], draft_id=draft,
                 base_revision=note['revision'], payload=dict(body, draft_id=draft, body_markdown='离线分支'))
    status, result = _slow(client, '/sync/operations', csrf, {'operations': [stale]})
    assert status == 200
    receipt = result['receipts'][0]
    assert receipt['status'] == 'conflict'
    path = '/sync/conflicts/' + receipt['conflict_id'] + '/resolve'
    status, resolved = _slow(client, path, csrf, dict(base_revision=receipt['revision'], resolution='use_server'))
    assert status == 200 and resolved['status'] == 'applied'
    assert _read(client, '/review-revisions/' + saved['id'], csrf).json()['body_markdown'] == '第二稿'
    # An unrelated small write retains its original one-second body budget.
    assert _slow(client, '/semesters', csrf, dict(name='超时'))[0] == 429


def test_alpha_upload_authentication_deadlines_capacity_and_release(alpha, monkeypatch):
    client, account = alpha
    path = '/review-documents'

    async def unread():
        pytest.fail('must reject before requesting any body bytes')

    pending = _student(client, account, initial=True)['csrf_token']
    assert asyncio.run(_stream(client, path, pending, unread))[0] == 403
    assert _post(client, '/auth/logout', pending, {}).status_code == 200
    _, csrf = _activate(client, account)

    async def scenario():
        for target in (path, path + '/' + str(uuid4()) + '/personal-revisions',
                       '/sync/operations', '/sync/conflicts/' + str(uuid4()) + '/resolve'):
            assert (await _stream(client, target, csrf, unread, anonymous=True))[0] == 401
            assert (await _stream(client, target, 'wrong', unread))[0] == 403

        async def idle():
            await asyncio.Event().wait()

        async def trickle():
            await asyncio.sleep(.03)
            return {'type': 'http.request', 'body': b' ', 'more_body': True}

        with monkeypatch.context() as short:
            short.setattr(http, '_UPLOAD_IDLE_SECONDS', .15)
            assert (await asyncio.wait_for(_stream(client, path, csrf, idle), 3))[0] == 429
        with monkeypatch.context() as short:
            short.setattr(http, '_DRAFT_UPLOAD_SECONDS', .3)
            assert (await asyncio.wait_for(_stream(client, '/sync/operations', csrf, trickle), 3))[0] == 429

        for target, size, expected in ((path, 2_000_001, 422), ('/sync/operations', 8_000_001, 413)):
            async def overflow():
                return {'type': 'http.request', 'body': b' ' * size, 'more_body': False}
            assert (await _stream(client, target, csrf, overflow))[0] == expected

        # Both slots must still be available. A third writer is rejected before reading.
        waiting = [asyncio.Event(), asyncio.Event()]
        release = asyncio.Event()

        def hold(index):
            async def receive():
                waiting[index].set()
                await release.wait()
                return {'type': 'http.disconnect'}
            return receive

        uploads = [asyncio.create_task(_stream(client, target, csrf, hold(i)))
                   for i, target in enumerate((path, '/sync/operations'))]
        await asyncio.wait_for(asyncio.gather(*(event.wait() for event in waiting)), 4)
        assert (await _stream(client, path, csrf, unread))[0] == 429
        uploads[0].cancel()
        with pytest.raises(asyncio.CancelledError):
            await uploads[0]
        release.set()
        assert (await uploads[1])[0] == 422

        async def revoke():
            assert (await asyncio.to_thread(_post, client, '/auth/logout', csrf, {})).status_code == 200
            body = dict(class_session_id=str(uuid4()), title='拒绝', body_markdown='未提交', draft_id=str(uuid4()))
            return {'type': 'http.request', 'body': json.dumps(body).encode(), 'more_body': False}

        assert (await _stream(client, path, csrf, revoke))[0] == 401

    asyncio.run(scenario())
