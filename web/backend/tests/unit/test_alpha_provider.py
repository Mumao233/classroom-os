"""Private transport tests. No UDS, provider DNS, credentials, audio device or external calls."""
import asyncio
import json
import socket
from uuid import uuid4

import httpx
import pytest

from classroom_web.entrypoints import alpha_endpoint as endpoint, alpha_provider as rpc, alpha_provider_cloud as cloud


KEY = 'sk-synthetic.123_ABC-test'
_ORIGINAL_DIAL = cloud._dial
ASR = endpoint.DEFAULT_URLS['asr']
CHAT = endpoint.DEFAULT_URLS['ai']
ADDRESS = '8.8.8.8'  # numeric stand-in only, both transports are intercepted below


def address_record(ip):
    address = (ip, 443, 0, 0) if ':' in ip else (ip, 443)
    family = socket.AF_INET6 if ':' in ip else socket.AF_INET
    return family, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', address


class Peer:
    def __init__(self):
        self.transport = self
        self.incoming = asyncio.Queue()
        self.frames = []
        self.closed = False
        self.seconds = 1

    def abort(self):
        self.closed = True

    async def close(self):
        self.closed = True

    async def recv(self):
        return await self.incoming.get()

    def emit(self, event, **payload):
        self.incoming.put_nowait(json.dumps(dict(header=dict(event=event, task_id=self.id), payload=payload)))

    def transcript(self, number, text, final):
        sentence = dict(sentence_id=number, text=text, sentence_end=final)
        self.emit('result-generated', output=dict(sentence=sentence),
                  usage=dict(duration=self.seconds) if final and self.seconds is not None else None)

    async def send(self, frame):
        if isinstance(frame, bytes):
            self.frames.append(frame)
            self.transcript(1, '第一', False)
            return
        body = json.loads(frame)
        if body['header']['action'] == 'run-task':
            self.id = body['header']['task_id']
            self.model = body['payload']['model']
            assert body['payload']['parameters']['sample_rate'] == 16000
            self.emit('task-started')
        else:
            assert body['header']['action'] == 'finish-task' and body['header']['task_id'] == self.id
            self.transcript(2, '第二句', True)
            self.emit('task-finished', usage=None, output={})


@pytest.fixture
def provider(monkeypatch):
    service = cloud.ProviderService()
    peers = []

    async def resolve(host):
        assert host == 'dashscope.aliyuncs.com'
        return [address_record(ADDRESS)]

    async def connect(key, api_url):
        assert key == KEY and api_url == ASR
        peers.append(Peer())
        return peers[-1]

    monkeypatch.setattr(rpc, '_local', lambda: httpx.ASGITransport(app=service, client=None))
    monkeypatch.setattr(cloud, '_resolve', resolve)
    monkeypatch.setattr(cloud, '_dial', connect)
    monkeypatch.setattr(cloud, '_https', lambda: pytest.fail('Unexpected provider call'))
    return rpc.ProviderClient(), service, peers


@pytest.mark.parametrize('model', rpc.ASR_MODELS)
def test_lazy_start_ordered_audio_and_terminal_drain(provider, model):
    client, service, peers = provider

    async def run():
        sid = str(uuid4())
        await client.start(sid, model, KEY, api_url=ASR)
        with pytest.raises(rpc.ProviderError):
            await client.start(str(uuid4()), model, KEY, api_url=ASR)
        for invalid in (b'', bytes(1), bytes(32_002)):
            with pytest.raises(rpc.ProviderError):
                await client.push(sid, invalid)
        with pytest.raises(rpc.ProviderError):
            await client.push(str(uuid4()), bytes(3200))
        assert not peers
        packet = b'\x01\x02' * 1600 + bytes(1600)
        result = await client.push(sid, packet)
        peer, = peers
        assert result == dict(partial='第一', finals=[])
        assert peer.model == model and peer.frames == [packet[:3200], packet[3200:]]
        peer.transcript(1, '第一句', True)
        peer.transcript(1, '第一句', True)
        assert await client.push(sid, bytes(2)) == dict(partial='', finals=['第一句'])
        assert await client.finish(sid) == dict(partial='', finals=['第二句'], duration_seconds=1)
        assert peer.closed and not service.stream.key
        with pytest.raises(rpc.ProviderError):
            await client.push(sid, bytes(3200))
        assert len(peers) == 1 and len(peer.frames) == 3

    asyncio.run(run())


def test_terminal_receipt_drops_an_unfinished_preview(provider, monkeypatch):
    client, service, peers = provider

    async def run():
        sid = str(uuid4())
        await client.start(sid, rpc.ASR_MODELS[0], KEY, api_url=ASR)
        await client.push(sid, bytes(3200))
        peer, = peers

        async def finish(frame):
            assert json.loads(frame)['header']['action'] == 'finish-task'
            peer.transcript(1, '已定稿', True)
            peer.transcript(2, '未定稿', False)
            peer.emit('task-finished', usage=None, output={})

        monkeypatch.setattr(peer, 'send', finish)
        assert await client.finish(sid) == dict(partial='', finals=['已定稿'], duration_seconds=1)
        assert peer.closed and not service.stream.partial

    asyncio.run(run())


@pytest.mark.parametrize('action', ['push', 'finish'])
def test_caption_receipt_preserves_the_streams_total_character_budget(action):
    receipt = dict(partial='', finals=['𠮷' * 8192, '字' * 8192])
    if action == 'finish':
        receipt['duration_seconds'] = 1
    assert rpc.check_result(action, receipt) == receipt
    receipt['finals'].append('字')
    with pytest.raises(rpc.ProviderError):
        rpc.check_result(action, receipt)


def test_caption_character_budget_resets_for_each_receipt():
    async def run():
        stream = cloud.Stream(str(uuid4()), rpc.ASR_MODELS[0], KEY, ASR)

        def line(number, text):
            stream.sentence(dict(sentence_id=number, text=text, sentence_end=True))

        try:
            for number in (1, 2):
                line(number, '字' * 8192)
            assert len(stream.delta()['finals']) == 2
            line(3, '一')
            line(4, '二' * 8192)
            with pytest.raises(rpc.ProviderError):
                line(5, '三' * 8192)
        finally:
            stream.abort()

    asyncio.run(run())


def test_abort_expiry_and_unconfirmed_usage(provider):
    client, service, peers = provider

    async def run():
        sid = str(uuid4())
        await client.start(sid, rpc.ASR_MODELS[0], KEY, api_url=ASR)
        assert (await client.finish(sid))['duration_seconds'] is None
        assert not peers
        for expired in ('end', 'deadline'):
            sid = str(uuid4())
            await client.start(sid, rpc.ASR_MODELS[0], KEY, api_url=ASR)
            setattr(service.stream, expired, 0)
            if expired == 'end':
                service.stream.touch()
            with pytest.raises(rpc.ProviderError):
                await client.push(sid, bytes(3200))
        assert not peers
        sid = str(uuid4())
        await client.start(sid, rpc.ASR_MODELS[0], KEY, api_url=ASR)
        await client.push(sid, bytes(3200))
        peers[-1].seconds = None
        assert (await client.finish(sid))['duration_seconds'] is None
        sid = str(uuid4())
        await client.start(sid, rpc.ASR_MODELS[0], KEY, api_url=ASR)
        await client.push(sid, bytes(3200))
        await client.abort(str(uuid4()))
        assert not peers[-1].closed
        await client.abort(sid)
        assert peers[-1].closed
        with pytest.raises(rpc.ProviderError):
            await client.finish(sid)

    asyncio.run(run())


@pytest.mark.parametrize('failure', ['foreign', 'failed', 'echo', 'duplicate'])
def test_stream_failure_is_terminal(provider, failure):
    client, service, peers = provider

    async def run():
        sid = str(uuid4())
        await client.start(sid, rpc.ASR_MODELS[0], KEY, api_url=ASR)
        await client.push(sid, bytes(3200))
        peer, = peers
        if failure == 'foreign':
            peer.id = str(uuid4())
            peer.transcript(1, 'unrelated', True)
        elif failure == 'failed':
            peer.emit('task-failed', error_message=KEY)
        elif failure == 'echo':
            peer.transcript(1, KEY, True)
        else:
            peer.incoming.put_nowait('{"header":{},"header":{}}')
        await asyncio.sleep(0)
        assert peer.closed and service.stream.closed
        with pytest.raises(rpc.ProviderError) as result:
            await client.push(sid, bytes(3200))
        assert KEY not in repr(result.value) and result.value.__context__ is None
        assert len(peers) == len(peer.frames) == 1

    asyncio.run(run())


def test_abort_cancels_a_dial_without_sending_audio(provider, monkeypatch):
    client, service, _ = provider

    async def run():
        entered = asyncio.Event()
        cancelled = asyncio.Event()

        async def dial(key, api_url):
            entered.set()
            try:
                await asyncio.Future()
            finally:
                cancelled.set()

        monkeypatch.setattr(cloud, '_dial', dial)
        sid = str(uuid4())
        await client.start(sid, rpc.ASR_MODELS[0], KEY, api_url=ASR)
        sending = asyncio.create_task(client.push(sid, bytes(3200)))
        await asyncio.wait_for(entered.wait(), 2)
        await client.abort(sid)
        with pytest.raises(rpc.ProviderError):
            await sending
        assert cancelled.is_set() and service.stream.closed

    asyncio.run(run())


def test_interrupted_rpc_aborts_the_stream_and_never_resends(provider, monkeypatch):
    client, service, _ = provider

    async def run():
        sid = str(uuid4())
        await client.start(sid, rpc.ASR_MODELS[1], KEY, api_url=ASR)
        dialed = asyncio.Event()
        peer = Peer()
        peer.send = stalled

        async def dial(key, api_url):
            dialed.set()
            return peer

        monkeypatch.setattr(cloud, '_dial', dial)
        raw = rpc.encode({'stream_id': sid, 'pcm': 'AAA='})
        scope = dict(type='http', method='POST', client=None, path='/push', raw_path=b'/push',
                     headers=[(b'host', b'localhost'), (b'content-type', b'application/json'),
                              (b'content-length', str(len(raw)).encode())])
        parts = [dict(type='http.request', body=raw)]

        async def receive():
            if parts:
                return parts.pop()
            await dialed.wait()
            return dict(type='http.disconnect')

        async def send(_):
            pytest.fail('No response after disconnect')

        await asyncio.wait_for(service(scope, receive, send), 2)
        assert peer.closed and service.stream.closed and not service.stream.key
        with pytest.raises(rpc.ProviderError):
            await client.push(sid, bytes(2))

    async def stalled(_):
        await asyncio.Future()

    asyncio.run(run())


def test_fixed_wss_handshake_never_follows_redirects(provider, monkeypatch):
    client, _, _ = provider
    seen = []

    async def handshake(url, **options):
        seen.append((url, options))
        return Peer()

    no_redirect = cloud._SingleDial.process_redirect
    diagnostic = RuntimeError('synthetic redirect')
    assert no_redirect(None, diagnostic) is diagnostic
    monkeypatch.setattr(cloud, '_dial', _ORIGINAL_DIAL)
    monkeypatch.setattr(cloud, '_SingleDial', handshake)

    async def run():
        sid = str(uuid4())
        await client.start(sid, rpc.ASR_MODELS[0], KEY, api_url=ASR)
        await client.push(sid, bytes(3200))
        await client.abort(sid)

    asyncio.run(run())
    (url, options), = seen
    assert url == 'wss://dashscope.aliyuncs.com/api-ws/v1/inference'
    assert options['host'] == ADDRESS and options['port'] == 443 and options['server_hostname'] == 'dashscope.aliyuncs.com'
    assert options['ssl'].check_hostname and options['proxy'] is None and options['compression'] is None
    assert options['additional_headers'] == {'Authorization': 'Bearer ' + KEY}


@pytest.mark.parametrize('model', rpc.CHAT_MODELS)
def test_chat_is_nonreasoning_single_request_with_exact_meter(provider, monkeypatch, model):
    client, _, peers = provider
    sent = []

    def handler(request):
        sent.append(request)
        return httpx.Response(200, json=dict(
            choices=[dict(message=dict(role='assistant', content='答复'), finish_reason='stop')],
            usage=dict(prompt_tokens=22, completion_tokens=5, total_tokens=27)))

    monkeypatch.setattr(cloud, '_https', lambda: httpx.MockTransport(handler))
    output = asyncio.run(client.ask(model, KEY, '为什么', '材料', api_url=CHAT))
    assert output == dict(answer='答复', input_tokens=22, output_tokens=5) and not peers
    request, = sent
    assert str(request.url) == f'https://{ADDRESS}/compatible-mode/v1/chat/completions'
    assert request.headers['host'] == request.extensions['sni_hostname'] == 'dashscope.aliyuncs.com'
    assert request.headers['authorization'] == 'Bearer ' + KEY
    body = json.loads(request.content)
    assert body['model'] == model and body['max_tokens'] == 1024 and 'tools' not in body
    assert not body['enable_thinking'] and not body['enable_search'] and not body['stream']
    assert 'thinking' not in body
    assert KEY.encode() not in request.content


@pytest.mark.parametrize('host,path,reasoning', [
    ('api.deepseek.com', '/chat/completions', ' 逐项分析。\n再求和。 '),
    ('api.deepseek.com', '/v1/chat/completions', '甲' * 16_384),
    ('chat.example.com', '/chat/completions', None),
    ('chat.example.com', '/chat/completions', ''),
    ('chat.example.com', '/chat/completions', ' \n\t'),
], ids=['deepseek', 'deepseek-v1-limit', 'null', 'empty', 'whitespace'])
def test_chat_carries_only_explicit_nonblank_reasoning_with_final_answer(provider, monkeypatch, host, path, reasoning):
    client, _, _ = provider
    sent = []

    async def resolve(name):
        assert name == host
        return [address_record(ADDRESS)]

    def handler(request):
        sent.append(request)
        message = dict(role='assistant', content='答复', reasoning_content=reasoning, reasoning='忽略其他字段')
        return httpx.Response(200, json=dict(
            choices=[dict(message=message, finish_reason='stop')],
            usage=dict(prompt_tokens=30, completion_tokens=5, total_tokens=35,
                       completion_tokens_details=dict(reasoning_tokens=3))))

    monkeypatch.setattr(cloud, '_resolve', resolve)
    monkeypatch.setattr(cloud, '_https', lambda: httpx.MockTransport(handler))
    output = asyncio.run(client.ask('deepseek-flash', KEY, '为什么', '材料', api_url=f'https://{host}{path}'))
    expected = dict(answer='答复', input_tokens=30, output_tokens=5)
    if reasoning and reasoning.strip():
        expected['reasoning_content'] = reasoning
    assert output == expected
    request, = sent
    assert str(request.url) == f'https://{ADDRESS}{path}'
    assert request.headers['host'] == request.extensions['sni_hostname'] == host
    assert request.headers['authorization'] == 'Bearer ' + KEY and KEY.encode() not in request.content
    body = json.loads(request.content)
    assert [item['role'] for item in body.pop('messages')] == ['system', 'user']
    assert body == dict(model='deepseek-flash', max_tokens=1024, stream=False)


@pytest.mark.parametrize('bad', ['redirect', 'oversize', 'unmetered', 'excess', 'echo', 'network', 'bad_total'])
def test_chat_rejects_untrusted_evidence_without_diagnostics_or_retry(provider, monkeypatch, bad):
    client, _, _ = provider
    seen = []

    def handler(request):
        seen.append(request)
        if bad == 'redirect':
            return httpx.Response(307, headers={'Location': 'https://example.invalid'})
        if bad == 'oversize':
            return httpx.Response(200, json={'answer': 'x' * rpc.MAX_RESPONSE})
        if bad == 'network':
            raise RuntimeError(KEY)
        content = KEY if bad == 'echo' else '答复'
        n = 1025 if bad == 'excess' else 5
        total = n + (11 if bad == 'bad_total' else 12)
        return httpx.Response(200, json=dict(
            choices=[dict(message=dict(role='assistant', content=content, reasoning_content='推理'), finish_reason='stop')],
            usage=None if bad == 'unmetered' else dict(prompt_tokens=12, completion_tokens=n, total_tokens=total)))

    monkeypatch.setattr(cloud, '_https', lambda: httpx.MockTransport(handler))
    with pytest.raises(rpc.ProviderError) as result:
        asyncio.run(client.ask('qwen-plus', KEY, '问', '', api_url=CHAT))
    assert len(seen) == 1 and KEY not in repr(result.value) and result.value.__context__ is None


@pytest.mark.parametrize('invalid', [
    {'reasoning_content': '甲' * 16_385}, {'reasoning_content': '隐藏\x00内容'},
    {'reasoning_content': ['非文本']}, {'reasoning_content': '泄漏' + KEY},
    {'content': ' \n'}, {'content': None}, {'tool_calls': [{'type': 'function'}]}, {'function_call': {'name': 'x'}},
])
def test_reasoning_never_replaces_an_answer_or_bypasses_provider_checks(provider, monkeypatch, invalid):
    client, _, _ = provider
    sent = []

    def handler(request):
        sent.append(request)
        message = dict(role='assistant', content='答复', reasoning_content='推理') | invalid
        return httpx.Response(200, json=dict(
            choices=[dict(message=message, finish_reason='stop')],
            usage=dict(prompt_tokens=30, completion_tokens=5, total_tokens=35)))

    monkeypatch.setattr(cloud, '_https', lambda: httpx.MockTransport(handler))
    with pytest.raises(rpc.ProviderError) as result:
        asyncio.run(client.ask('qwen-plus', KEY, '问', '', api_url=CHAT))
    assert len(sent) == 1 and KEY not in repr(result.value) and result.value.__context__ is None


def test_private_rpc_rechecks_reasoning_for_credential_echo(provider, monkeypatch):
    client, _, _ = provider

    def handler(request):
        return httpx.Response(200, json=dict(answer='答复', input_tokens=30, output_tokens=5, reasoning_content=KEY))

    monkeypatch.setattr(rpc, '_local', lambda: httpx.MockTransport(handler))
    with pytest.raises(rpc.ProviderError) as result:
        asyncio.run(client.ask('qwen-plus', KEY, '问', '', api_url=CHAT))
    assert KEY not in repr(result.value) and result.value.__context__ is None


def test_invalid_parameters_never_dial(provider):
    client, _, peers = provider

    async def run():
        for key in (' ' + KEY, KEY + '\n', KEY + '\\', KEY + ' ', 'x' * 513, 'x' * 15, 'sk-sp-deniedcredential', 'sk-unsupported+/=~'):
            with pytest.raises(rpc.ProviderError):
                await client.start(str(uuid4()), 'fun-asr-realtime', key, api_url=ASR)
        with pytest.raises(rpc.ProviderError):
            await client.start(str(uuid4()), 'fun asr', KEY, api_url=ASR)
        for model, question, context in (('bad\nmodel', 'q', ''), ('qwen-flash', 'q' * 513, ''),
                                         ('qwen-flash', 'q', 'c' * 4001)):
            with pytest.raises(rpc.ProviderError):
                await client.ask(model, KEY, question, context, api_url=CHAT)
        assert not peers

    asyncio.run(run())


@pytest.mark.parametrize('invalid', [
    'http://api.example.com/v1', 'wss://api.example.com/v1', 'https://LOCALHOST/v1',
    'https://internal/v1', 'https://api.local/v1', 'https://metadata.google.internal/v1',
    'https://alias.home.arpa/api', 'https://127.0.0.1/api', 'https://[::1]/v1',
    'https://127.1/api', 'https://0x7f000001/api', 'https://api.example.com./v1',
    'https://domain.com:443/v1', 'https://user@domain.com/v1', 'https://domain.com',
    'https://domain.com/', 'https://domain.com/./v1', 'https://domain.com/p/../v1',
    'https://domain.com/%2e%2e/v1', 'https://domain.com/v1/?query', 'https://domain.com/v1#fragment',
    'https://domain.com/v1\n', 'https://api.-invalid.com/v1', 'https://domain.com\\@api.example.com/v1',
    'https://domain.com//other', 'https://api.example.com/' + 'z' * 500, 'https://api..example.com/v1',
    'https://' + 'a' * 64 + '.com/v1', 'https://api.example.com/递交', None, {},
])
def test_invalid_url_cannot_cross_private_rpc(invalid):
    assert not endpoint.valid_url('ai', invalid)
    with pytest.raises(rpc.ProviderError):
        rpc.validate('ask', dict(model='other', key=KEY, api_url=invalid, question='q', context=''))


def test_model_and_key_are_not_sent_as_public_parameters():
    other = 'https://api.example.com:8443/v1'
    assert not endpoint.valid_url('ai', other)
    other = 'https://api.example.com/v1'
    assert endpoint.valid_url('ai', other) and endpoint.valid_url('asr', ASR)
    assert endpoint.valid_model('Vendor/model-v2.1:fast_1')
    for bad in (None, {}, 'x' * 129, 'a?b', 'a\n', '.foo', 'a bar', 'a\\b'):
        assert not endpoint.valid_model(bad)
    assert endpoint.valid_key('a' * 16, other) and endpoint.valid_key('~+/-._' * 85 + '==', other)
    assert not endpoint.valid_key('a' * 16, CHAT)
    for bad in ('a' * 15, 'a' * 513, 'a' * 16 + '===', KEY + '\t', KEY + '\n', KEY + '@', KEY + '=c'):
        assert not endpoint.valid_key(bad, other)
    with pytest.raises(rpc.ProviderError):
        rpc.validate('ask', dict(model=KEY, key=KEY, api_url=other, question='q', context=''))
    with pytest.raises(rpc.ProviderError):
        rpc.validate('ask', dict(model='m', key=KEY, api_url=other + '/' + KEY, question='q', context=''))
    with pytest.raises(rpc.ProviderError):
        rpc.validate('start', dict(stream_id=str(uuid4()), model='m', key=KEY))


@pytest.mark.parametrize('hidden', [
    '0.0.0.0', '10.12.0.1', '127.0.0.1', '100.100.100.200', '168.63.129.16', '169.254.169.254',
    '172.16.10.1', '192.168.1.1', '192.0.2.1', '198.18.0.1', '224.0.0.1', '240.1.2.3',
    '::', '::1', '::ffff:127.0.0.1', 'fd00:ec2::254', 'fe80::1', 'ff02::2', '2001:db8::1',
    '64:ff9b::a9fe:a9fe', '2002:7f00:1::1',
])
def test_mixed_dns_answers_rejected_before_either_connection(provider, monkeypatch, hidden):
    client, _, peers = provider
    resolutions = []

    async def resolve(host):
        resolutions.append(host)
        return [address_record(ADDRESS), address_record(hidden)]

    monkeypatch.setattr(cloud, '_resolve', resolve)
    monkeypatch.setattr(cloud, '_dial', _ORIGINAL_DIAL)
    monkeypatch.setattr(cloud, '_SingleDial', lambda *a, **kw: pytest.fail('Unsafe connection'))

    async def run():
        sid = str(uuid4())
        await client.start(sid, 'asr-renamed', KEY, api_url=ASR)
        assert resolutions == []
        with pytest.raises(rpc.ProviderError):
            await client.push(sid, bytes(3200))
        with pytest.raises(rpc.ProviderError):
            await client.ask('chat-renamed', KEY, 'q', '', api_url=CHAT)
        assert resolutions == ['dashscope.aliyuncs.com'] * 2 and not peers

    asyncio.run(run())


def test_custom_endpoints_use_pinned_ip_and_original_authority(provider, monkeypatch):
    client, _, _ = provider
    urls = {'asr': 'wss://voice.example.com/ws/recognize', 'ai': 'https://chat.example.com/v2/chat/completions'}
    key = 'demo~provider.Token+01/02=='
    resolved, sent, dials = [], [], []
    peer = Peer()

    async def resolve(host):
        resolved.append(host)
        # A second lookup for a name must not happen during one call.
        if resolved.count(host) != 1:
            return [address_record('10.0.0.1')]
        return [address_record('2606:4700:4700::1111'), address_record(ADDRESS)]

    async def dial(url, **options):
        dials.append((url, options))
        return peer

    def handler(request):
        sent.append(request)
        return httpx.Response(200, json=dict(
            choices=[dict(message=dict(role='assistant', content='custom'), finish_reason='stop')],
            usage=dict(prompt_tokens=12, completion_tokens=2, total_tokens=14)))

    monkeypatch.setattr(cloud, '_resolve', resolve)
    monkeypatch.setattr(cloud, '_dial', _ORIGINAL_DIAL)
    monkeypatch.setattr(cloud, '_SingleDial', dial)
    monkeypatch.setattr(cloud, '_https', lambda: httpx.MockTransport(handler))

    async def run():
        sid = str(uuid4())
        await client.start(sid, 'Speech/vendor:v2', key, api_url=urls['asr'])
        assert not resolved
        await client.push(sid, b'\x01\x02')
        await client.finish(sid)
        assert peer.model == 'Speech/vendor:v2'
        response = await client.ask('Vendor/gpt:1', key, 'q', 'context', api_url=urls['ai'])
        assert response == dict(answer='custom', input_tokens=12, output_tokens=2)

    asyncio.run(run())
    assert resolved == ['voice.example.com', 'chat.example.com']
    (url, opts), = dials
    assert url == urls['asr'] and opts['host'] == ADDRESS and opts['server_hostname'] == 'voice.example.com'
    assert opts['ssl'].check_hostname and opts['proxy'] is None and opts['additional_headers']['Authorization'] == 'Bearer ' + key
    request, = sent
    assert str(request.url) == f'https://{ADDRESS}/v2/chat/completions'
    assert request.extensions['sni_hostname'] == request.headers['host'] == 'chat.example.com'
    assert request.headers['authorization'] == 'Bearer ' + key
    body = json.loads(request.content)
    assert body['model'] == 'Vendor/gpt:1' and body['max_tokens'] == 1024 and body['stream'] is False
    assert set(body) == {'model', 'messages', 'stream', 'max_tokens'}
    assert key.encode() not in request.content
