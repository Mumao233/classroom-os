"""PR-12c cloud HTTP assembly. Only the private provider RPC is mocked."""
from inspect import signature
import json
from secrets import token_urlsafe
from unittest.mock import AsyncMock, patch
from uuid import UUID, uuid4

from httpx import Cookies
from jsonschema import Draft202012Validator
import sqlalchemy as sa

from classroom_web.entrypoints import alpha_beta
from classroom_web.entrypoints.alpha_endpoint import DEFAULT_URLS
from classroom_web.entrypoints.alpha_provider import ProviderClient, ProviderError
from classroom_web.entrypoints.http import PREFIX
from conftest import ROOT as REPOSITORY
from test_alpha_beta import (_activate, _admin_login, _client, _config, _isolated, _post,
                             _read, _student, _write_note, ORIGIN)
from test_alpha_cloud_store import _state
from test_alpha_management import _totp


ROOT = '/alpha-cloud'


def _usage_contract():
    spec = json.loads((REPOSITORY / 'tools/pr12c/alpha/alpha-cloud-v2.openapi.json').read_text(encoding='utf8'))
    endpoint = spec['paths'][PREFIX + ROOT + '/usage']['get']
    assert {(p['in'], p['name']) for p in endpoint['parameters']} == {('query', 'month'), ('query', 'cursor')}
    response = endpoint['responses']['200']['content']['application/json']['schema']
    return Draft202012Validator(response | {'components': spec['components']},
                                format_checker=Draft202012Validator.FORMAT_CHECKER)


def _arguments(mock, method):
    call = getattr(mock, method).await_args
    return signature(getattr(ProviderClient, method)).bind(mock, *call.args, **call.kwargs).arguments


def _switch(client, cookies):
    client.cookies.clear()
    client.cookies.update(cookies)


def test_cloud_invited_http(pg, tmp_path):
    provider = AsyncMock(spec=ProviderClient)
    provider.start.return_value = provider.abort.return_value = None
    provider.ask.return_value = dict(answer='复利计息。', input_tokens=167, output_tokens=9)
    provider.push.return_value = dict(partial='复利', finals=[])
    provider.finish.return_value = dict(partial='', finals=['复利计息。'], duration_seconds=1)
    with _isolated(pg) as (database, beta, urls):
        config = _config(tmp_path, beta, urls)
        admin = dict(beta.accounts[0], password=token_urlsafe(24))
        with database.admin.begin() as db:
            db.execute(sa.text("""UPDATE public.users SET security_epoch=security_epoch+1,
                password_hash=:phc WHERE role='admin'"""), dict(phc=beta.crypto.hash(admin['password'])))
        with patch('classroom_web.entrypoints.alpha_cloud_http.ProviderClient', return_value=provider), \
                _client(alpha_beta.workspace, config, tmp_path) as client:
            status = ROOT + '/status'
            usage = ROOT + '/usage'
            assert _read(client, status, 'missing').status_code in (401, 403)
            assert _read(client, usage, 'missing').status_code in (401, 403)
            student, csrf = _activate(client, beta.accounts[1])
            owner = _read(client, '/me', csrf).json()['id']
            assert _read(client, usage, csrf).status_code == 403
            room = _write_note(client, csrf)[2].split('/')[-1]
            first = Cookies(client.cookies)
            assert client.get(PREFIX + status).status_code == 403
            empty = _read(client, status, csrf)
            assert empty.status_code == 200 and 'no-store' in empty.headers['cache-control']
            assert all(value['configured'] is False for value in empty.json().values())
            common = dict(class_session_id=room, confirmed=True, consent='alpha-cloud-v2',
                          host='dashscope.aliyuncs.com')
            ask = dict(common, question='如何计息？', context='仅本次选中的句子', model='qwen-plus', revision=1)
            live = dict(common, model='fun-asr-realtime', revision=1)
            for path, data in (('/ask', ask), ('/open', live)):
                assert _post(client, ROOT + path, csrf, dict(data, revision=0)).status_code == 503
            client.cookies.clear()
            second_token = _student(client, student, initial=False)['csrf_token']
            second = Cookies(client.cookies)
            client.cookies.clear()
            admin_token = _admin_login(client, database, admin, pending=False)
            admin_cookies = Cookies(client.cookies)
            actor = _read(client, '/me', admin_token).json()['id']
            assert _read(client, usage, csrf).status_code == 403
            empty = _read(client, usage, admin_token)
            assert empty.status_code == 200 and empty.json()['items'] == []
            contract = _usage_contract()
            contract.validate(empty.json())
            month = empty.json()['month']
            cursor = month.replace('-', '') + '01' + '1'*64
            query = f'?month={month}&cursor={cursor}'
            assert _read(client, usage + query, admin_token).status_code == 200
            # The decoded query is valid, but raw query bytes also have a limit.
            oversized = ''.join(c if c in '?=&' else f'%{ord(c):02X}' for c in query)
            for query in ('?month=2026-13', '?month=2026-1', '?month=2026-01&month=2026-02',
                          '?cursor=123', '?month=2026-01&cursor=' + '0'*72, '?owner=any',
                          oversized, f'?cursor={cursor}&cursor={cursor}'):
                assert _read(client, usage + query, admin_token).status_code == 422
            assert _read(client, status + '?month=' + month, admin_token).status_code == 403
            secret = 'sk-test._-' + token_urlsafe(24)
            for kind, model in (('ai', ask['model']), ('asr', live['model'])):
                change = dict(kind=kind, model=model, revision=0, password=admin['password'],
                              api_url=DEFAULT_URLS[kind], price_confirmed=False,
                              key=secret, mfa_code=_totp(database, admin, actor))
                saved = _post(client, ROOT + '/configuration', admin_token, change)
                assert saved.status_code == 200 and 'no-store' in saved.headers['cache-control']
                assert saved.json()[kind] == dict(model=model, revision=1, configured=True,
                                                  api_url=DEFAULT_URLS[kind], host=common['host'])
                assert secret not in saved.text and admin['password'] not in saved.text
            # An administrator cannot spend against a student's classroom.
            for path, data in (('/ask', ask), ('/open', live)):
                assert _post(client, ROOT + path, admin_token, data).status_code in (403, 404)
            _switch(client, first)
            assert _post(client, ROOT + '/configuration', csrf, change).status_code == 403
            current = _read(client, status, csrf)
            assert current.json() == {k: dict(v, api_url=None) for k, v in saved.json().items()}
            assert secret not in current.text
            with patch('classroom_web.entrypoints.alpha_cloud_http._body', new_callable=AsyncMock) as read:
                assert _post(client, ROOT + '/ask', second_token, ask).status_code == 403
                read.assert_not_awaited()
            assert _post(client, ROOT + '/ask', csrf, ask, Origin='https://other.example.org').status_code == 403
            for path, data in (('/ask', ask), ('/open', live)):
                for bad in (dict(confirmed=False), dict(consent='alpha-cloud-v1'),
                            dict(api_url='https://elsewhere.example.org/v1')):
                    assert _post(client, ROOT + path, csrf, data | bad).status_code in (403, 422)
                assert _post(client, ROOT + path, csrf, dict(data, host='elsewhere.example.org')).status_code == 409
                assert _post(client, ROOT + path, csrf, dict(data, revision=0)).status_code == 409
            for bad in (dict(question='问'*513), dict(context='文'*4001), dict(reasoning_content='旧记录'),
                        dict(input_tokens=1), dict(output_tokens=1), dict(total_tokens=1)):
                assert _post(client, ROOT + '/ask', csrf, ask | bad).status_code == 422
            assert not provider.mock_calls

            def submit(path, body, op):
                return _post(client, ROOT + path, csrf, body, **{'Idempotency-Key': op})

            question_id = str(uuid4())
            response = submit('/ask', ask, question_id)
            assert response.status_code == 200 and response.json() == {'answer': '复利计息。'}
            args = _arguments(provider, 'ask')
            assert args['api_url'] == DEFAULT_URLS['ai']
            assert args['key'] == secret and args['model'] == ask['model']
            assert args['question'] == ask['question'] and args['context'] == ask['context']
            assert _state(database, question_id) == ('settled', 0, 1, 152)
            assert submit('/ask', ask, question_id).status_code == 409
            provider.ask.assert_awaited_once()
            provider.ask.side_effect = ProviderError()
            lost = str(uuid4())
            failure = submit('/ask', ask, lost)
            assert failure.status_code in (502, 503) and 'error' in failure.json()
            assert secret not in failure.text and ask['context'] not in failure.text
            assert _state(database, lost) == ('unknown', 0, 1, 5082317)
            assert submit('/ask', ask, lost).status_code == 409 and provider.ask.await_count == 2

            def open_stream(op):
                response = submit('/open', live, op)
                assert response.status_code == 200
                return ROOT + '/streams/' + str(UUID(response.json()['stream_id']))

            def frame(stream, number, token=csrf):
                return client.post(PREFIX + stream + '/frames/' + str(number), content=pcm,
                                   headers={'Content-Type': 'application/octet-stream', 'Origin': ORIGIN,
                                            'Sec-Fetch-Site': 'same-origin', 'Idempotency-Key': str(uuid4()),
                                            'X-CSRF-Token': token})

            pcm = b'\x01\x00' * 8000
            recording = str(uuid4())
            stream = open_stream(recording)
            _switch(client, second)
            assert frame(stream, 0, second_token).status_code in (403, 404, 409)
            provider.push.assert_not_awaited()
            _switch(client, first)
            for number in (0, 1):
                reply = frame(stream, number)
                assert reply.status_code == 200 and reply.json() == dict(partial='复利', finals=[])
            assert _arguments(provider, 'start')['key'] == secret
            assert _arguments(provider, 'start')['api_url'] == DEFAULT_URLS['asr']
            assert _arguments(provider, 'push')['pcm'] == pcm
            end = _post(client, stream + '/finish', csrf, {})
            assert end.status_code == 200 and end.json() == dict(partial='', finals=['复利计息。'])
            assert _state(database, recording) == ('settled', 16000, 1, 330)
            assert submit('/open', live, recording).status_code == 409
            assert _post(client, stream + '/finish', csrf, {}).status_code in (404, 409)
            provider.finish.assert_awaited_once()

            stream = open_stream(str(uuid4()))
            assert frame(stream, 0).status_code == 200
            assert frame(stream, 0).status_code in (404, 409)
            assert frame(stream, 2).status_code in (404, 409)
            assert provider.push.await_count == 3
            assert _post(client, stream + '/abort', csrf, {}).status_code in (200, 404, 409)

            # Replacing only the destination invalidates old consent even when model names match.
            _switch(client, admin_cookies)
            custom = {'ai': 'https://chat.example.org/v1/chat/completions',
                      'asr': 'wss://voice.example.org/dashscope/inference'}
            keys = {kind: 'vm.' + token_urlsafe(22) for kind in custom}
            for kind, model in (('ai', 'qwen-plus'), ('asr', 'classroom/voice:2')):
                data = dict(kind=kind, model=model, revision=1, api_url=custom[kind], price_confirmed=True,
                            key=keys[kind], password=admin['password'], mfa_code=_totp(database, admin, actor))
                for bad in (dict(price_confirmed=False), dict(key=''), dict(api_url='http://127.0.0.1/local')):
                    assert _post(client, ROOT + '/configuration', admin_token, data | bad).status_code == 422
                updated = _post(client, ROOT + '/configuration', admin_token, data)
                assert updated.status_code == 200 and keys[kind] not in updated.text
                assert updated.json()[kind]['api_url'] == custom[kind]
            assert provider.ask.await_count == 2 and provider.start.await_count == 2
            _switch(client, first)
            info = _read(client, status, csrf)
            assert info.json()['ai']['host'] == 'chat.example.org' and '/v1/chat' not in info.text
            assert info.json()['asr']['host'] == 'voice.example.org' and '/dashscope/' not in info.text
            for old, path in ((ask, '/ask'), (live, '/open')):
                assert submit(path, old, str(uuid4())).status_code == 409
            assert provider.ask.await_count == 2 and provider.start.await_count == 2
            provider.ask.side_effect = None
            provider.ask.return_value = dict(answer='复利计息。', reasoning_content='先看本金。\n再看利率。',
                                             input_tokens=167, output_tokens=9)
            custom_id = str(uuid4())
            answer = submit('/ask', dict(ask, revision=2, host='chat.example.org'), custom_id)
            assert answer.status_code == 200 and 'no-store' in answer.headers['cache-control']
            assert answer.json() == dict(answer='复利计息。', reasoning_content='先看本金。\n再看利率。')
            args = _arguments(provider, 'ask')
            assert args['key'] == keys['ai'] and args['api_url'] == custom['ai']
            assert _state(database, custom_id) == ('settled', 0, 1, 1234)
            assert submit('/ask', dict(ask, revision=2, host='chat.example.org'), custom_id).status_code == 409
            assert provider.ask.await_count == 3
            live = dict(live, model='classroom/voice:2', revision=2, host='voice.example.org')
            stream = open_stream(str(uuid4()))
            args = _arguments(provider, 'start')
            assert args['key'] == keys['asr'] and args['api_url'] == custom['asr']
            _switch(client, admin_cookies)
            active = _read(client, usage, admin_token).json()
            contract.validate(active)
            pending, = [row for row in active['items'] if row['model'] == live['model']]
            assert (pending['pending'], pending['reported'], pending['missing'], pending['asr_seconds']) == (1, 0, 0, None)
            _switch(client, first)
            assert _post(client, stream + '/abort', csrf, {}).status_code == 200
            _switch(client, admin_cookies)
            report = _read(client, usage + '?month=' + month, admin_token)
            assert report.status_code == 200 and 'no-store' in report.headers['cache-control']
            contract.validate(report.json())
            assert all(value not in report.text for value in (secret, *keys.values(), ask['context'], ask['question'],
                                                               '复利计息。', '先看本金。', question_id, room))
            assert report.json()['month'] == month and report.json()['next_cursor'] is None
            rows = report.json()['items']
            assert len(rows) == 3 and all(row['user_id'] == owner and row['email'] == student['login']
                                         and row['day'].startswith(month + '-') for row in rows)
            ai, = [row for row in rows if row['kind'] == 'ai']
            # Same model after a settings change; duplicate submits and reasoning
            # do not add tokens. The provider failure remains explicitly missing.
            assert ai == dict(day=ai['day'], user_id=owner, email=student['login'], kind='ai', model='qwen-plus',
                              requests=3, reported=2, pending=0, missing=1, input_tokens=334, output_tokens=18,
                              total_tokens=352, asr_seconds=None)
            voice, = [row for row in rows if row['model'] == 'fun-asr-realtime']
            assert voice == dict(day=voice['day'], user_id=owner, email=student['login'], kind='asr',
                                 model='fun-asr-realtime', requests=2, reported=1, pending=0, missing=1,
                                 input_tokens=None, output_tokens=None, total_tokens=None, asr_seconds=1)
            aborted, = [row for row in rows if row['model'] == live['model']]
            assert aborted == pending | dict(pending=0, missing=1)
            assert _read(client, usage, admin_token).json() == report.json()
            assert provider.ask.await_count == provider.start.await_count == 3
