"""Opt-in email registration for the isolated Web Alpha only.

An email challenge never creates a session, resets a password or grants an
invitation. Mail is sent outside the database lock and never retried.
"""
import asyncio
from ipaddress import ip_address, ip_network
import json
import re
import secrets
from urllib.parse import urlsplit
from uuid import UUID

import sqlalchemy as sa
from starlette.concurrency import run_in_threadpool
from starlette.requests import Request
from starlette.responses import JSONResponse

from ..domain.auth import AuthRejected
from ..domain.identity import IdentityRejected, normalize_email
from ..infrastructure.auth_crypto import scalar_password
from .http import PREFIX, request_context, strict_json


BASE = PREFIX + '/alpha-registration/'
PRIVACY = 'alpha-privacy-v2'
TERMS = 'alpha-terms-v1'
_VERSIONS = {'privacy_version': PRIVACY, 'terms_version': TERMS}
_FIELDS = {'code': {'email'}, 'register': {'email', 'password', 'code', 'privacy_accepted',
                                         'terms_accepted', *_VERSIONS}}
_HEADERS = {'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'}
_HTTP = {'INVALID_CODE': 400, 'FORBIDDEN': 403, 'VALIDATION_FAILED': 422,
         'RATE_LIMITED': 429, 'SERVICE_DISABLED': 503}
_DISABLED = {'enabled': False, **_VERSIONS, 'cooldown_seconds': 60, 'expires_in': 600}


def _timing(values):
    cooldown, expiry = values.get('cooldown_seconds'), values.get('expires_in')
    if (type(cooldown) is not int or not 30 <= cooldown <= 600
            or type(expiry) is not int or not 60 <= expiry <= 600):
        raise AuthRejected('SERVICE_DISABLED', 503)
    return {'cooldown_seconds': cooldown, 'expires_in': expiry}


def _invalid():
    raise AuthRejected('VALIDATION_FAILED', 422)


def _email(value):
    try:
        address = normalize_email(value)
    except IdentityRejected:
        _invalid()
    local = address.split('@')[0]
    # No display names, quoted addresses, delimiters or header syntax.
    if not re.fullmatch(r'[A-Za-z0-9_+%-]+(?:\.[A-Za-z0-9_+%-]+)*', local):
        _invalid()
    return address


def _source(value):
    address = ip_address(value)
    if address.version == 6:
        if address.ipv4_mapped:
            return str(address.ipv4_mapped)
        return str(ip_network((address, 64), strict=False))
    return str(address)


def _operation(value):
    if type(value) is str and len(value) == 36:
        try:
            operation = UUID(value)
            if str(operation) == value.lower() and operation.version == 4:
                return str(operation)
        except ValueError:
            pass
    _invalid()


async def _body(request, action):
    headers = request.headers
    if (len(headers.getlist('content-type')) != 1 or 'content-encoding' in headers
            or headers['content-type'].split(';')[0].strip().lower() != 'application/json'):
        _invalid()
    raw = bytearray()
    async with asyncio.timeout(6):
        async for part in request.stream():
            if len(raw) + len(part) > 16384:
                _invalid()
            raw.extend(part)
    data = strict_json(raw)
    if type(data) is not dict or data.keys() != _FIELDS[action]:
        _invalid()
    return data


def _call(gateway, action, *, before_commit=None, **values):
    with gateway._connection() as db:
        answer = db.scalar(sa.text('SELECT alpha_registration.access(CAST(:payload AS jsonb))'),
                           {'payload': json.dumps(dict(action=action, **values))})
        if not isinstance(answer, dict):
            raise AuthRejected('SERVICE_DISABLED', 503)
        if before_commit and 'error' not in answer:
            before_commit()
    # Persist failed attempts before raising. Never reveal SQL or mailer errors.
    if 'error' in answer and answer['error'] != 'COLLISION':
        code = answer['error'] if answer['error'] in _HTTP else 'SERVICE_DISABLED'
        raise AuthRejected(code, _HTTP[code])
    return answer


def _preauth(auth, ctx):
    if auth.signed_in_scope(ctx) != 'preauth':
        raise AuthRejected('FORBIDDEN', 403)
    try:
        auth.require_csrf(ctx, 'preauth')
    except AuthRejected as exc:
        if exc.status in (401, 403):
            raise AuthRejected('FORBIDDEN', 403) from None
        raise


def _handle(auth, gateway, admission, mailer, ctx, action, operation, data):
    _preauth(auth, ctx)
    gate = admission.admission()
    if mailer is None or gate is None:
        raise AuthRejected('SERVICE_DISABLED', 503)
    address = _email(data['email'])
    commit = auth.crypto.commitment
    # Normalize the domain with the existing identity rules. A case variant
    # shares the send budget but cannot use the proof for another local part.
    scope = dict(operation=operation, gate=gate, email_key=commit('alpha-registration-email', address.lower()),
                 ip_key=commit('alpha-registration-ip', _source(ctx.source)))

    def proof(code):
        return commit('alpha-registration-verify-v1', [address, code])

    if action == 'code':
        for _ in range(4):
            code = f'{secrets.randbelow(1_000_000):06d}'
            reservation = _call(gateway, 'reserve', **scope, proof=proof(code))
            if 'error' not in reservation:
                break
        else:
            raise AuthRejected('SERVICE_DISABLED', 503)
        timing = _timing(reservation)
        # Delivery failure (including an ambiguous timeout) leaves a charged
        # rate-limit slot and an unusable pending challenge. Never auto-send again.
        if mailer.send_verification(address, code) is False:
            raise AuthRejected('SERVICE_DISABLED', 503)
        _call(gateway, 'delivered', **scope)
        return {'accepted': True, **timing}

    if (data['privacy_accepted'] is not True or data['terms_accepted'] is not True
            or any(data[key] != version for key, version in _VERSIONS.items())
            or type(data['code']) is not str or not re.fullmatch(r'[0-9]{6}', data['code'])):
        _invalid()
    password = scalar_password(data['password'], 6)
    scope.update(proof=proof(data['code']), request_key=commit('alpha-registration-submit-v2', [
        operation, ctx.preauth, address, data['code'], password, PRIVACY, TERMS]))
    # Guessing does not take the shared password hashing slots from sign-in.
    checked = _call(gateway, 'verify', **scope)
    approval = auth.password_policy.validate(password, 'student')
    phc = auth._hash(password)
    _preauth(auth, ctx)
    # Inside this transaction the DB locks and verifies the same admission
    # used for verification. A close/reopen during hashing cannot be missed.
    answer = _call(gateway, 'activate', **scope, challenge=checked['challenge'], email=address,
                   phc=phc, privacy_accepted=True, terms_accepted=True, **_VERSIONS,
                   before_commit=lambda: auth.password_policy.current(approval))
    if answer.get('accepted') is not True:
        raise AuthRejected('SERVICE_DISABLED', 503)
    return {'accepted': True}


def mount_registration(app, config, auth, gateway, admission, *, mailer=None):
    """Mount after Alpha's route selection and before the static fallback."""
    slots = asyncio.Semaphore(4)
    host = urlsplit(config.origin).netloc

    def endpoint(action):
        async def respond(request: Request):
            try:
                headers = request.headers
                if (request.scope.get('query_string') or request.url.scheme != 'https'
                        or headers.getlist('host') != [host] or headers.get('origin') not in (None, config.origin)
                        or headers.get('sec-fetch-site') not in (None, 'same-origin', 'none')):
                    raise AuthRejected('FORBIDDEN', 403)
                if action == 'help':
                    if not await run_in_threadpool(lambda: admission.ready) or slots.locked():
                        raise AuthRejected('SERVICE_DISABLED', 503)
                    async with slots:
                        payload = await run_in_threadpool(_call, gateway, 'help')
                        return JSONResponse({'content': payload['content']}, headers=_HEADERS)
                if action == 'status':
                    if mailer is None or not await run_in_threadpool(lambda: admission.ready):
                        return JSONResponse(_DISABLED, headers=_HEADERS)
                    state = await run_in_threadpool(_call, gateway, 'status')
                    status = {'enabled': state.get('enabled') is True, **_VERSIONS, **_timing(state)}
                    if state.get('enabled') is False and state.get('verification_allowed') is True:
                        status['verify_only'] = True
                    return JSONResponse(status, headers=_HEADERS)
                if headers.get('origin') != config.origin or headers.get('sec-fetch-site') != 'same-origin':
                    raise AuthRejected('FORBIDDEN', 403)
                if slots.locked():
                    raise AuthRejected('RATE_LIMITED', 429)
                async with slots:
                    operation = _operation(headers.get('idempotency-key'))
                    ctx = request_context(request)
                    data = await _body(request, action)
                    answer = await run_in_threadpool(_handle, auth, gateway, admission, mailer, ctx, action, operation, data)
                    return JSONResponse(answer, headers=_HEADERS)
            except AuthRejected as exc:
                code = exc.code if exc.code in _HTTP else 'SERVICE_DISABLED'
            except Exception:
                if action == 'status':
                    return JSONResponse(_DISABLED, headers=_HEADERS)
                code = 'SERVICE_DISABLED'
            return JSONResponse({'code': code}, status_code=_HTTP[code], headers=_HEADERS)
        return respond

    for action in ('status', 'help', 'code', 'register'):
        app.add_route(BASE + action, endpoint(action), methods=['GET' if action in ('status', 'help') else 'POST'])
