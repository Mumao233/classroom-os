"""Private RPC boundary. The HTTP application has no provider network access."""
import asyncio
from base64 import b64decode, b64encode
import json
import re
from uuid import UUID

import httpx

from .alpha_endpoint import DEFAULT_MODELS, valid_key, valid_model, valid_url


SOCKET = '/run/classroom-cloud.sock'
ASR_MODELS = DEFAULT_MODELS['asr']
CHAT_MODELS = DEFAULT_MODELS['ai']
MAX_REQUEST = 65_536
MAX_RESPONSE = 131_072
MAX_FINAL_CHARS = 16_384
TIMEOUT = {'start': 3, 'push': 12, 'finish': 11, 'abort': 3, 'ask': 30}
_FIELDS = {'start': {'stream_id', 'model', 'key', 'api_url'}, 'push': {'stream_id', 'pcm'},
           'finish': {'stream_id'}, 'abort': {'stream_id'},
           'ask': {'model', 'key', 'api_url', 'question', 'context'}}


class ProviderError(RuntimeError):
    def __init__(self):
        super().__init__('PROVIDER_UNAVAILABLE')


def require(condition):
    if not condition:
        raise ProviderError()


def _unique(pairs):
    obj = {}
    for k, v in pairs:
        require(k not in obj)
        obj[k] = v
    return obj


def _reject(_):
    raise ProviderError()


def decode(data):
    value = json.loads(data.decode('utf-8'), object_pairs_hook=_unique, parse_constant=_reject)
    require(type(value) is dict)
    return value


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(',', ':'), allow_nan=False).encode('utf-8')


def check_text(value, limit, *, empty=False):
    require(type(value) is str and len(value) <= limit and (empty or value.strip()))
    require(not re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff]', value))


def validate(action, data):
    require(action in _FIELDS and type(data) is dict and data.keys() == _FIELDS[action])
    if 'stream_id' in data:
        stream_id = data['stream_id']
        require(type(stream_id) is str and str(UUID(stream_id)) == stream_id)
    if 'key' in data:
        key, url = data['key'], data['api_url']
        require(valid_url('asr' if action == 'start' else 'ai', url) and valid_key(key, url)
                and valid_model(data['model']) and key not in data['model'])
    if action == 'ask':
        check_text(data['question'], 512)
        check_text(data['context'], 4000, empty=True)
        require(key not in data['context'] and key not in data['question'])
    elif action == 'push':
        require(type(data['pcm']) is str and 4 <= len(data['pcm']) <= 42_668)
        pcm = b64decode(data['pcm'], validate=True)
        require(0 < len(pcm) <= 32_000 and len(pcm) % 2 == 0)
        return pcm


def check_result(action, result, *, key=None):
    require(type(result) is dict)
    if action in ('start', 'abort'):
        require(not result)
    elif action == 'ask':
        require(result.keys() - {'reasoning_content'} == {'answer', 'input_tokens', 'output_tokens'})
        check_text(result['answer'], 16_384)
        reasoning = result.get('reasoning_content')
        if reasoning is not None:
            check_text(reasoning, 16_384, empty=True)
        if 'reasoning_content' in result and (reasoning is None or not reasoning.strip()):
            result = {k: v for k, v in result.items() if k != 'reasoning_content'}
        if key is not None:
            require(key not in result['answer'] and key not in result.get('reasoning_content', ''))
        for meter, limit in (('input_tokens', 1_048_576), ('output_tokens', 1024)):
            require(type(result[meter]) is int and 0 < result[meter] <= limit)
    else:
        fields = {'partial', 'finals'}
        if action == 'finish':
            fields.add('duration_seconds')
            seconds = result.get('duration_seconds')
            require(seconds is None or type(seconds) is int and 0 < seconds <= 86_400)
        require(result.keys() == fields)
        check_text(result['partial'], 8192, empty=True)
        require(type(result['finals']) is list and len(result['finals']) <= 128)
        remaining = MAX_FINAL_CHARS
        for sentence in result['finals']:
            check_text(sentence, 8192)
            remaining -= len(sentence)
            require(remaining >= 0)
    return result


async def exchange(transport, url, data, headers, *, server_hostname=None):
    """One bounded POST. Never decompress, redirect, replay or log the body."""
    async with httpx.AsyncClient(transport=transport, follow_redirects=False, trust_env=False,
                                 timeout=httpx.Timeout(25, connect=4, write=5)) as http:
        extensions = {'sni_hostname': server_hostname} if server_hostname else {}
        async with http.stream('POST', url, content=encode(data), extensions=extensions, headers={
                'Content-Type': 'application/json', 'Accept-Encoding': 'identity', **headers}) as response:
            require(response.status_code == 200 and response.headers.get('content-encoding', 'identity') == 'identity')
            require(response.headers.get('content-type', '').split(';', 1)[0].strip().lower() == 'application/json')
            raw = bytearray()
            async for piece in response.aiter_bytes():
                require(len(raw) + len(piece) <= MAX_RESPONSE)
                raw.extend(piece)
            return decode(raw)


def _local():
    return httpx.AsyncHTTPTransport(uds=SOCKET, retries=0, trust_env=False)


class ProviderClient:
    async def _call(self, action, **data):
        try:
            validate(action, data)
            async with asyncio.timeout(TIMEOUT[action]):
                result = await exchange(_local(), 'http://localhost/' + action, data, {})
                return check_result(action, result, key=data.get('key'))
        except Exception:
            # Raise outside the handler so provider or codec diagnostics cannot
            # escape in an exception chain or as the exception's message.
            pass
        raise ProviderError()

    async def start(self, stream_id: str, model: str, key: str, *, api_url: str) -> None:
        await self._call('start', stream_id=stream_id, model=model, key=key, api_url=api_url)

    async def push(self, stream_id: str, pcm: bytes) -> dict:
        require(type(pcm) is bytes and 0 < len(pcm) <= 32_000 and len(pcm) % 2 == 0)
        return await self._call('push', stream_id=stream_id, pcm=b64encode(pcm).decode('ascii'))

    async def finish(self, stream_id: str) -> dict:
        return await self._call('finish', stream_id=stream_id)

    async def abort(self, stream_id: str) -> None:
        await self._call('abort', stream_id=stream_id)

    async def ask(self, model: str, key: str, question: str, context: str, *, api_url: str) -> dict:
        return await self._call('ask', model=model, key=key, question=question, context=context, api_url=api_url)
