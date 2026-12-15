"""Consent-bound live captions, single-turn questions and site administration.

One HTTP worker owns one live stream. Only a committed reservation reaches
the private provider. A missing receipt never authorizes replay.
"""
import asyncio
from contextlib import suppress
from dataclasses import dataclass, field
from uuid import uuid4

from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse

from ..domain.auth import AuthRejected
from ..infrastructure.auth_crypto import digest
from .alpha_cloud_store import CloudStore, _uuid
from .alpha_endpoint import DEFAULT_MODELS, DEFAULT_URLS
from .alpha_provider import ProviderClient, ProviderError, check_text
from .http import PREFIX, failure, request_context, strict_json


BASE = PREFIX + '/alpha-cloud/'
_OFFER = {'class_session_id', 'confirmed', 'consent', 'model', 'host', 'revision'}
_FIELDS = {'configuration': {'kind', 'model', 'api_url', 'key', 'revision', 'password', 'mfa_code',
                             'price_confirmed'},
           'publish': {'section', 'values', 'revision', 'password', 'mfa_code'},
           'ask': _OFFER | {'context', 'question'}, 'open': _OFFER, 'finish': set(), 'abort': set()}


def _invalid():
    raise AuthRejected('VALIDATION_FAILED', 422)


async def _body(request, action):
    binary = action == 'frames'
    media = 'application/octet-stream' if binary else 'application/json'
    if (len(request.headers.getlist('content-type')) != 1
            or request.headers['content-type'].lower().split(';')[0].strip() != media
            or 'content-encoding' in request.headers):
        _invalid()
    raw = bytearray()
    async with asyncio.timeout(6):
        async for piece in request.stream():
            if len(raw) + len(piece) > (32000 if binary else 65536):
                _invalid()
            raw.extend(piece)
    if binary:
        if not raw or len(raw) % 2:
            _invalid()
        return bytes(raw)
    data = strict_json(raw)
    if type(data) is not dict or data.keys() != _FIELDS[action]:
        _invalid()
    if action in ('ask', 'open'):
        if data['confirmed'] is not True or data['consent'] != 'alpha-cloud-v2':
            _invalid()
        if action == 'ask':
            try:
                check_text(data['question'], 512)
                check_text(data['context'], 4000, empty=True)
            except ProviderError:
                _invalid()
    return data


def _charge(model, result, api_url):
    # Beijing non-thinking tiers, in hundredths of a microyuan per token.
    # Round up once. No free-credit assumptions, no refund for a missing meter.
    count = result['input_tokens']
    tier = 0 if count <= 128000 else 1 if count <= 256000 else 2
    rates = {'qwen-plus': ((80, 200), (240, 2000), (480, 4800)),
             'qwen-flash': ((15, 150), (60, 600), (120, 1200))}
    # A custom route cannot claim the Beijing discount by using a familiar name.
    prompt, generated = (rates[model][tier] if api_url == DEFAULT_URLS['ai'] and model in DEFAULT_MODELS['ai']
                         else (480, 4800))
    return (count * prompt + result['output_tokens'] * generated + 99) // 100


@dataclass(repr=False)
class _Stream:
    permit: object
    session: str
    id: str = field(default_factory=lambda: str(uuid4()))
    samples: int = 0
    sequence: int = 0
    busy: bool = False
    timer: asyncio.TimerHandle | None = None


class _Live:
    def __init__(self, store, provider):
        self.store = store
        self.provider = provider
        self.current = None
        self.tasks = set()

    async def close(self, stream, *, completed=False, seconds=None):
        if self.current is not stream:
            return
        self.current = None
        if stream.timer:
            stream.timer.cancel()
        try:
            if not completed:
                with suppress(ProviderError):
                    await self.provider.abort(stream.id)
        finally:
            await run_in_threadpool(self.store.finish, stream.permit, seconds=seconds)

    def idle(self, stream):
        async def expire():
            with suppress(AuthRejected, ProviderError):
                if not stream.busy:
                    await self.close(stream)
        task = asyncio.create_task(expire())
        self.tasks.add(task)
        task.add_done_callback(self.tasks.discard)

    def arm(self, stream):
        stream.timer = asyncio.get_running_loop().call_later(15, self.idle, stream)

    async def open(self, ctx, permit):
        stream = _Stream(permit, digest('session', ctx.session))
        self.current = stream
        try:
            await self.provider.start(stream.id, permit.model, permit.key, api_url=permit.api_url)
            permit.key = None
            self.arm(stream)
            return {'stream_id': stream.id}
        except BaseException:
            await self.close(stream)
            raise

    async def handle(self, ctx, action, params, data):
        stream = self.current
        if not stream or stream.id != params['stream_id']:
            raise AuthRejected('NOT_FOUND', 404)
        if not ctx.session or stream.session != digest('session', ctx.session):
            raise AuthRejected('FORBIDDEN', 403)
        if stream.busy or self.current is not stream:
            raise AuthRejected('TASK_CONFLICT', 409)
        if action == 'frames' and params['sequence'] != str(stream.sequence):
            raise AuthRejected('TASK_CONFLICT', 409)
        stream.busy = True
        stream.timer.cancel()
        try:
            if action == 'abort':
                await self.close(stream)
                return {'accepted': True}
            if action == 'frames':
                stream.samples += len(data) // 2
                await run_in_threadpool(self.store.advance, ctx, stream.permit, stream.samples)
                stream.sequence += 1
                result = await self.provider.push(stream.id, data)
                await run_in_threadpool(self.store.recheck, ctx, stream.permit)
                self.arm(stream)
                return result
            await run_in_threadpool(self.store.recheck, ctx, stream.permit)
            result = await self.provider.finish(stream.id)
            await run_in_threadpool(self.store.recheck, ctx, stream.permit)
            await self.close(stream, completed=True, seconds=result.pop('duration_seconds'))
            return result
        except BaseException:
            await self.close(stream)
            raise
        finally:
            stream.busy = False


def mount_cloud(app, config, auth, gateway, admission):
    store = CloudStore(config, auth, gateway)
    provider = ProviderClient()
    live = _Live(store, provider)
    asking = False
    slots = asyncio.Semaphore(8)

    async def dispatch(request, action, ctx):
        nonlocal asking
        headers = request.headers
        if ((action != 'usage' and request.scope.get('query_string')) or headers.get('origin') not in (None, config.origin)
                or headers.get('sec-fetch-site') not in (None, 'same-origin', 'none')):
            raise AuthRejected('FORBIDDEN', 403)
        if action == 'status':
            return await run_in_threadpool(store.status, ctx)
        if action == 'settings':
            return await run_in_threadpool(store.site_settings, ctx)
        if action == 'usage':
            if len(request.scope.get('query_string', b'')) > 256:
                _invalid()
            query = request.query_params
            if set(query) - {'month', 'cursor'} or len(query.multi_items()) != len(query):
                _invalid()
            return await run_in_threadpool(store.usage, ctx, month=query.get('month'), cursor=query.get('cursor'))
        if headers.get('origin') != config.origin or headers.get('sec-fetch-site') != 'same-origin':
            raise AuthRejected('FORBIDDEN', 403)
        operation = _uuid(headers.get('idempotency-key'))
        data = await _body(request, action)
        if action != 'abort' and not await run_in_threadpool(lambda: admission.ready):
            raise AuthRejected('SERVICE_DISABLED', 503)
        if action == 'configuration':
            return await run_in_threadpool(store.configure, ctx, operation_id=operation, **data)
        if action == 'publish':
            return await run_in_threadpool(store.publish, ctx, operation_id=operation, **data)
        if action in ('abort', 'finish', 'frames'):
            return await live.handle(ctx, action, request.path_params, data)
        kind = 'ai' if action == 'ask' else 'asr'
        if (kind == 'ai' and asking) or (kind == 'asr' and live.current):
            raise AuthRejected('TASK_CONFLICT', 409)
        if kind == 'ai':
            asking = True
        try:
            permit = await run_in_threadpool(store.begin, ctx, kind=kind, operation_id=operation,
                                            classroom_id=data['class_session_id'], model=data['model'],
                                            revision=data['revision'], host=data['host'])
            if kind == 'asr':
                return await live.open(ctx, permit)
            cost = input_tokens = output_tokens = None
            try:
                reply = await provider.ask(permit.model, permit.key, data['question'], data['context'],
                                           api_url=permit.api_url)
                cost = _charge(permit.model, reply, permit.api_url)
                input_tokens, output_tokens = reply['input_tokens'], reply['output_tokens']
                await run_in_threadpool(store.recheck, ctx, permit)
                response = {'answer': reply['answer']}
                if 'reasoning_content' in reply:
                    response['reasoning_content'] = reply['reasoning_content']
                return response
            finally:
                await run_in_threadpool(store.finish, permit, cost_microyuan=cost,
                                        input_tokens=input_tokens, output_tokens=output_tokens)
        finally:
            if kind == 'ai':
                asking = False

    def endpoint(action):
        async def respond(request: Request):
            try:
                # Authenticate before reserving a body slot. DeletionGate also
                # checks the admission generation on entry and before every reply.
                ctx = request_context(request)
                await run_in_threadpool(auth.require_csrf, ctx, 'session')
                if slots.locked():
                    raise AuthRejected('RATE_LIMITED', 429)
                async with slots:
                    response = await dispatch(request, action, ctx)
                    return JSONResponse(response, headers={'Cache-Control': 'no-store',
                                                           'X-Content-Type-Options': 'nosniff'})
            except AuthRejected as exc:
                return failure(exc, str(uuid4()))
            except Exception:
                # No validation diagnostics, provider body, key or content in errors.
                return failure(AuthRejected('SERVICE_DISABLED', 503), str(uuid4()))
        return respond

    for action in ('status', 'usage', 'settings', 'publish', 'configuration', 'open', 'ask', 'frames', 'finish', 'abort'):
        part = ('streams/{stream_id}/' if action in ('frames', 'finish', 'abort') else '') + action
        if action == 'frames':
            part += '/{sequence}'
        app.add_route(BASE + part, endpoint(action), methods=['GET' if action in ('status', 'usage', 'settings') else 'POST'])
