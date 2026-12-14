"""Private transport tests. No UDS, provider DNS, credentials, audio device or external calls."""
import asyncio
import json
from uuid import uuid4

import httpx
import pytest

from classroom_web.entrypoints import alpha_provider as rpc, alpha_provider_cloud as cloud


KEY = 'sk-synthetic.123_ABC-test'
_ORIGINAL_DIAL = cloud._dial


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

    async def connect(key):
        assert key == KEY
        peers.append(Peer())
        return peers[-1]

    monkeypatch.setattr(rpc, '_local', lambda: httpx.ASGITransport(app=service, client=None))
    monkeypatch.setattr(cloud, '_dial', connect)
    monkeypatch.setattr(cloud, '_https', lambda: pytest.fail('Unexpected provider call'))
    return rpc.ProviderClient(), service, peers


@pytest.mark.parametrize('model', rpc.ASR_MODELS)
def test_lazy_start_ordered_audio_and_terminal_drain(provider, model):
    client, service, peers = provider

    async def run():
        sid = str(uuid4())
        await client.start(sid, model, KEY)
        with pytest.raises(rpc.ProviderError):
            await client.start(str(uuid4()), model, KEY)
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


def test_abort_expiry_and_unconfirmed_usage(provider):
    client, service, peers = provider

    async def run():
        sid = str(uuid4())
        await client.start(sid, rpc.ASR_MODELS[0], KEY)
        assert (await client.finish(sid))['duration_seconds'] is None
        assert not peers
        for expired in ('end', 'deadline'):
            sid = str(uuid4())
            await client.start(sid, rpc.ASR_MODELS[0], KEY)
            setattr(service.stream, expired, 0)
            if expired == 'end':
                service.stream.touch()
            with pytest.raises(rpc.ProviderError):
                await client.push(sid, bytes(3200))
        assert not peers
        sid = str(uuid4())
        await client.start(sid, rpc.ASR_MODELS[0], KEY)
        await client.push(sid, bytes(3200))
        peers[-1].seconds = None
        assert (await client.finish(sid))['duration_seconds'] is None
        sid = str(uuid4())
        await client.start(sid, rpc.ASR_MODELS[0], KEY)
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
        await client.start(sid, rpc.ASR_MODELS[0], KEY)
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

        async def dial(key):
            entered.set()
            try:
                await asyncio.Future()
            finally:
                cancelled.set()

        monkeypatch.setattr(cloud, '_dial', dial)
        sid = str(uuid4())
        await client.start(sid, rpc.ASR_MODELS[0], KEY)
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
        await client.start(sid, rpc.ASR_MODELS[1], KEY)
        dialed = asyncio.Event()
        peer = Peer()
        peer.send = stalled

        async def dial(key):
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
        await client.start(sid, rpc.ASR_MODELS[0], KEY)
        await client.push(sid, bytes(3200))
        await client.abort(sid)

    asyncio.run(run())
    (url, options), = seen
    assert url == 'wss://dashscope.aliyuncs.com/api-ws/v1/inference'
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
    output = asyncio.run(client.ask(model, KEY, '为什么', '材料'))
    assert output == dict(answer='答复', input_tokens=22, output_tokens=5) and not peers
    request, = sent
    assert str(request.url) == 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions'
    assert request.headers['authorization'] == 'Bearer ' + KEY
    body = json.loads(request.content)
    assert body['model'] == model and body['max_tokens'] == 1024 and 'tools' not in body
    assert not body['enable_thinking'] and not body['enable_search'] and not body['stream']
    assert KEY.encode() not in request.content


@pytest.mark.parametrize('bad', ['redirect', 'oversize', 'unmetered', 'excess', 'echo', 'network'])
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
        return httpx.Response(200, json=dict(
            choices=[dict(message=dict(role='assistant', content=content), finish_reason='stop')],
            usage=None if bad == 'unmetered' else dict(prompt_tokens=12, completion_tokens=n, total_tokens=n+12)))

    monkeypatch.setattr(cloud, '_https', lambda: httpx.MockTransport(handler))
    with pytest.raises(rpc.ProviderError) as result:
        asyncio.run(client.ask('qwen-plus', KEY, '问', ''))
    assert len(seen) == 1 and KEY not in repr(result.value) and result.value.__context__ is None


def test_invalid_parameters_never_dial(provider):
    client, _, peers = provider

    async def run():
        for key in (' ' + KEY, KEY + '\n', KEY + '\\', KEY + ' ', 'x' * 513, 'x' * 15, 'sk-sp-deniedcredential', 'sk-unsupported+/=~'):
            with pytest.raises(rpc.ProviderError):
                await client.start(str(uuid4()), 'fun-asr-realtime', key)
        with pytest.raises(rpc.ProviderError):
            await client.start(str(uuid4()), 'fun-asr', KEY)
        for model, question, context in (('other', 'q', ''), ('qwen-flash', 'q' * 513, ''),
                                         ('qwen-flash', 'q', 'c' * 4001)):
            with pytest.raises(rpc.ProviderError):
                await client.ask(model, KEY, question, context)
        assert not peers

    asyncio.run(run())
