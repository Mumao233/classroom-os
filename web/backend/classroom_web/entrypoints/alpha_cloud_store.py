"""PR-12c. Synchronous admission boundary for the two cloud protocols.

Only a *committed* begin may be used for one upstream request. For live PCM
advance must commit before each write. Neither protocol accepts a retry.
"""
from base64 import b64decode, b64encode
import json
import re
from secrets import token_bytes
from urllib.parse import urlsplit
from uuid import UUID

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
import sqlalchemy as sa

from ..domain.auth import AuthRejected
from ..infrastructure.auth_crypto import digest, random_token, scalar_password
from .alpha_endpoint import DEFAULT_MODELS, DEFAULT_URLS, valid_key, valid_model, valid_url
from .runtime_config import ConfigurationError


_ERRORS = {'FORBIDDEN': 403, 'REAUTH_REQUIRED': 403, 'VALIDATION_FAILED': 422,
           'REVISION_CONFLICT': 409, 'IDEMPOTENCY_MISMATCH': 409, 'TASK_CONFLICT': 409,
           'QUOTA_EXCEEDED': 429, 'BUDGET_EXCEEDED': 429, 'SERVICE_DISABLED': 503}
_CHECK = sa.text("""
    SELECT n.nspowner='classroom_web_session_writer'::regrole
      AND obj_description(n.oid,'pg_namespace')='classroom-alpha-cloud-1'
      AND has_schema_privilege(current_user,n.oid,'USAGE')
      AND NOT has_schema_privilege(current_user,n.oid,'CREATE')
      AND NOT has_function_privilege(current_user,'public.classroom_web_deletion_admission()','EXECUTE')
      AND NOT EXISTS (
        SELECT FROM aclexplode(n.nspacl) acl WHERE acl.grantee<>n.nspowner
          AND (acl.grantee<>current_user::regrole OR acl.is_grantable OR acl.privilege_type<>'USAGE'))
      AND 3=(SELECT count(*) FROM pg_class c WHERE c.relnamespace=n.oid AND c.relkind='r'
             AND c.relname IN ('credentials','changes','requests') AND c.relowner=n.nspowner)
      AND NOT EXISTS (
        SELECT FROM pg_class c WHERE c.relnamespace=n.oid AND c.relkind IN ('r','p','v','m')
          AND (has_any_column_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
            OR has_table_privilege(current_user,c.oid,'DELETE,TRUNCATE,TRIGGER')
            OR EXISTS (SELECT FROM aclexplode(c.relacl) acl WHERE acl.grantee<>n.nspowner)))
      AND 2=(SELECT count(*) FROM pg_proc p WHERE p.pronamespace=n.oid)
      AND EXISTS (
        SELECT FROM pg_proc p WHERE p.oid=to_regprocedure('alpha_cloud.access(jsonb)')
          AND p.proowner=n.nspowner AND p.prosecdef AND p.proconfig=ARRAY['search_path=pg_catalog']
          AND obj_description(p.oid,'pg_proc')='classroom-alpha-cloud-1'
          AND p.proacl IS NOT NULL AND has_function_privilege(current_user,p.oid,'EXECUTE')
          AND NOT EXISTS (SELECT FROM aclexplode(p.proacl) acl WHERE acl.grantee<>p.proowner
            AND (acl.grantee<>current_user::regrole OR acl.is_grantable)))
      AND EXISTS (
        SELECT FROM pg_proc p WHERE p.oid=to_regprocedure('alpha_cloud.limits(uuid,timestamptz,timestamptz)')
          AND p.proowner='classroom_web_runtime'::regrole AND p.prosecdef
          AND has_function_privilege(p.proowner,'public.classroom_web_deletion_admission()','EXECUTE')
          AND has_function_privilege(p.proowner,'public.classroom_web_ledger_witness()','EXECUTE')
          AND NOT has_function_privilege(p.proowner,'public.classroom_web_open_deletion_gate(xid8)','EXECUTE')
          AND NOT has_function_privilege(p.proowner,'public.classroom_web_close_deletion_gate()','EXECUTE')
          AND p.proconfig=ARRAY['search_path=pg_catalog']
          AND obj_description(p.oid,'pg_proc')='classroom-alpha-cloud-1'
          AND p.proacl IS NOT NULL AND has_function_privilege(n.nspowner,p.oid,'EXECUTE')
          AND NOT EXISTS (SELECT FROM aclexplode(p.proacl) acl WHERE acl.grantee<>p.proowner
            AND (acl.grantee<>n.nspowner OR acl.is_grantable)))
    FROM pg_namespace n WHERE n.nspname='alpha_cloud'
""")


def _uuid(value):
    if isinstance(value, UUID):
        return str(value)
    if type(value) is str and len(value) == 36:
        try:
            if str(UUID(value)) == value.lower():
                return value.lower()
        except ValueError:
            pass
    raise AuthRejected('VALIDATION_FAILED', 422)


def _validate(kind, model, revision):
    if (type(kind) is not str or kind not in DEFAULT_URLS or not valid_model(model)
            or type(revision) is not int or not 0 <= revision < 9007199254740991):
        raise AuthRejected('VALIDATION_FAILED', 422)


def _aad(kind, model, revision, api_url=None):
    if api_url is None:
        return f'classroom/alpha-cloud/v1/cn-beijing/{kind}/{model}/{revision}'.encode('ascii')
    return json.dumps(['classroom/alpha-cloud/v2', kind, model, revision, api_url],
                      separators=(',', ':')).encode('ascii')


class _Permit:
    # Deliberately no dataclass, mapping, pickle or repr of the credential.
    __slots__ = ('id', 'kind', 'model', 'revision', 'api_url', 'key', '_capability', '_gate')

    def __init__(self, op, kind, model, revision, api_url, key, capability, gate):
        self.id, self.kind, self.model, self.revision = op, kind, model, revision
        self.api_url = api_url
        self.key, self._capability = key, capability
        self._gate = gate

    def __reduce_ex__(self, protocol):
        raise TypeError('provider permits are process local')


def cloud_call(gateway, action, **params):
    try:
        with gateway._connection() as db:
            result = db.scalar(sa.text('SELECT alpha_cloud.access(CAST(:p AS jsonb))'),
                               {'p': json.dumps(dict(action=action, **params))})
    except (sa.exc.SQLAlchemyError, PermissionError):
        raise AuthRejected('STORAGE_UNAVAILABLE', 503) from None
    # Some denials also expire a stale reservation. Commit before raising.
    if not isinstance(result, dict):
        raise AuthRejected('STORAGE_UNAVAILABLE', 503)
    if 'error' in result:
        code = result['error']
        if code not in _ERRORS:
            raise AuthRejected('STORAGE_UNAVAILABLE', 503)
        raise AuthRejected(code, _ERRORS[code])
    return result


_SITE_LIMITS = {
    'mail': {'enabled': None, 'email_day': (1, 100), 'ip_hour': (1, 1000),
             'site_day': (1, 10000), 'site_total': (1, 1000000000), 'cooldown_seconds': (30, 600),
             'expires_in': (60, 600), 'max_attempts': (1, 5), 'verify_ip': (1, 300), 'verify_total': (1, 10000)},
    'cloud': {'ai_enabled': None, 'asr_enabled': None, 'cloud_month': (0, 400), 'asr_month': (0, 160),
              'ai_month': (0, 105), 'ai_requests': (0, 100000), 'asr_minutes': (0, 1440)},
}


def _valid_settings(section, values):
    if type(values) is not dict or type(section) is not str:
        return False
    if section == 'help':
        if values.keys() != {'guide', 'faq'}:
            return False
        for items in values.values():
            if type(items) is not list or not 1 <= len(items) <= 16:
                return False
            for item in items:
                if type(item) is not dict or item.keys() != {'title', 'body'}:
                    return False
                for key, maximum in (('title', 60), ('body', 1500)):
                    text = item[key]
                    if type(text) is not str or not text.strip() or len(text) > maximum or any(
                            not c.isprintable() and c not in ('\n', '\u3000') for c in text):
                        return False
        return len(json.dumps(values, ensure_ascii=False, separators=(',', ':')).encode()) <= 47000
    fields = _SITE_LIMITS.get(section)
    if not fields or values.keys() != fields.keys():
        return False
    for name, bounds in fields.items():
        value = values[name]
        if bounds is None:
            if type(value) is not bool:
                return False
        elif type(value) is not int or not bounds[0] <= value <= bounds[1]:
            return False
    return True


class CloudStore:
    def __init__(self, config, auth, gateway):
        self._auth, self._gateway = auth, gateway
        self._cipher = AESGCM(HKDF(algorithm=hashes.SHA256(), length=32, salt=None,
                                   info=b'classroom/alpha-cloud/v1/provider-credential-kek')
                              .derive(config.keys['encryption']))
        try:
            with gateway._connection() as db:
                if db.scalar(_CHECK) is not True:
                    raise ConfigurationError('incorrect cloud gateway grants')
        except (sa.exc.SQLAlchemyError, PermissionError):
            raise ConfigurationError('cloud gateway unavailable') from None

    def _call(self, action, **params):
        return cloud_call(self._gateway, action, **params)

    @staticmethod
    def _public(result, *, admin):
        output = {}
        for kind in DEFAULT_URLS:
            item = result[kind]
            url = item['api_url']
            if not valid_url(kind, url) or not valid_model(item['model']):
                raise AuthRejected('SERVICE_DISABLED', 503)
            output[kind] = dict(configured=item['configured'], model=item['model'], revision=item['revision'],
                                host=urlsplit(url).hostname, api_url=url if admin else None)
        return output

    def status(self, ctx):
        session = self._auth.require_csrf(ctx, 'session')
        return self._public(self._call('status', token_hash=digest('session', ctx.session)),
                            admin=session['role'] == 'admin' and session['mfa_level'] == 'totp')

    def usage(self, ctx, *, month=None, cursor=None):
        session = self._auth.require_csrf(ctx, 'session')
        if session['role'] != 'admin' or session['mfa_level'] != 'totp':
            raise AuthRejected('FORBIDDEN', 403)
        if ((month is not None and not re.fullmatch('[1-9][0-9]{3}-(0[1-9]|1[0-2])', month))
                or (cursor is not None and not re.fullmatch('[0-9]{8}[0-9a-f]{64}', cursor))):
            raise AuthRejected('VALIDATION_FAILED', 422)
        return self._call('meters', token_hash=digest('session', ctx.session), month=month, cursor=cursor)

    def site_settings(self, ctx):
        session = self._auth.require_csrf(ctx, 'session')
        if session['role'] != 'admin' or session['mfa_level'] != 'totp':
            raise AuthRejected('FORBIDDEN', 403)
        return self._call('settings', token_hash=digest('session', ctx.session))

    def publish(self, ctx, *, section, values, revision, operation_id, password, mfa_code):
        current = self.site_settings(ctx)
        if (type(revision) is not int or not 0 <= revision < 9007199254740991
                or type(mfa_code) is not str or not re.fullmatch('[0-9]{6}', mfa_code)
                or not _valid_settings(section, values)):
            raise AuthRejected('VALIDATION_FAILED', 422)
        if revision != current['revision']:
            raise AuthRejected('REVISION_CONFLICT', 409)
        auth = self._auth
        token = digest('session', ctx.session)
        scalar_password(password, 1)
        row = auth._need(auth._call('locate_auth', dict(lookup='session', token_hash=token), verifier=True))
        auth.check_current_password(row, password, ctx.source)
        params = dict(token_hash=token, op=_uuid(operation_id), section=section, values=values, revision=revision)
        binding = auth.crypto.commitment('operation', dict(purpose='alphaSitePublish', **params))
        with auth.failure_budget(('mfa_fail', row['owner_id'])):
            proof, _ = auth._attest(row, 'reauth', binding=binding, code=mfa_code)
        return self._call('publish', **params, proof_hash=proof, commitment=binding)

    def configure(self, ctx, *, kind, model, api_url, key, password, mfa_code, revision, operation_id,
                  price_confirmed):
        auth = self._auth
        session = auth.require_csrf(ctx, 'session')
        if session['role'] != 'admin' or session['mfa_level'] != 'totp':
            raise AuthRejected('FORBIDDEN', 403)
        _validate(kind, model, revision)
        if (not valid_url(kind, api_url) or type(price_confirmed) is not bool
                or key is not None and (not valid_key(key, api_url) or key in model or key in api_url
                                        or not price_confirmed and (api_url != DEFAULT_URLS[kind]
                                                                    or model not in DEFAULT_MODELS[kind]))
                or type(mfa_code) is not str or not re.fullmatch('[0-9]{6}', mfa_code)):
            raise AuthRejected('VALIDATION_FAILED', 422)
        scalar_password(password, 1)
        token = digest('session', ctx.session)
        op = _uuid(operation_id)
        self._call('status', token_hash=token)  # also checks the first-password gate
        row = auth._need(auth._call('locate_auth', dict(lookup='session', token_hash=token), verifier=True))
        auth.check_current_password(row, password, ctx.source)
        sealed = None
        if key is not None:
            nonce = token_bytes(12)
            body = self._cipher.encrypt(nonce, key.encode('ascii'), _aad(kind, model, revision + 1, api_url))
            sealed = b64encode(nonce + body).decode('ascii')
        params = dict(token_hash=token, op=op, kind=kind, model=model, revision=revision, sealed=sealed,
                      api_url=api_url, price_confirmed=price_confirmed)
        binding = auth.crypto.commitment('operation', dict(purpose='alphaCloudConfigure', **params))
        with auth.failure_budget(('mfa_fail', row['owner_id'])):
            proof, _ = auth._attest(row, 'reauth', binding=binding, code=mfa_code)
        return self._public(self._call('configure', **params, proof_hash=proof, commitment=binding), admin=True)

    def begin(self, ctx, *, kind, classroom_id, operation_id, revision, model, host):
        self._auth.require_csrf(ctx, 'session')
        _validate(kind, model, revision)
        if type(host) is not str or not 1 <= len(host) <= 253 or not re.fullmatch('[a-z0-9.-]+', host):
            raise AuthRejected('VALIDATION_FAILED', 422)
        op, cap = _uuid(operation_id), random_token()
        result = self._call('begin', token_hash=digest('session', ctx.session), kind=kind,
                            classroom=_uuid(classroom_id), op=op, revision=revision, model=model, host=host,
                            capability=digest('alpha-cloud', cap))
        try:
            sealed = b64decode(result['sealed'], validate=True)
            url, version = result['api_url'], result['envelope_version']
            if not valid_url(kind, url) or urlsplit(url).hostname != host:
                raise ValueError()
            if version == 1 and url == DEFAULT_URLS[kind] and model in DEFAULT_MODELS[kind]:
                aad = _aad(kind, model, revision)
            elif version == 2:
                aad = _aad(kind, model, revision, url)
            else:
                raise ValueError()
            raw = self._cipher.decrypt(sealed[:12], sealed[12:], aad)
            key = raw.decode('ascii')
            if valid_key(key, url) and key not in model and key not in url:
                return _Permit(op, kind, model, revision, url, key, cap, result['gate'])
        except (ValueError, TypeError, KeyError, InvalidTag):
            pass
        self._call('finish', op=op, capability=digest('alpha-cloud', cap))
        raise AuthRejected('SERVICE_DISABLED', 503)

    def advance(self, ctx, permit, total_samples):
        if (permit.kind != 'asr' or not permit._capability or type(total_samples) is not int
                or not 0 < total_samples <= 86400 * 16000):
            raise AuthRejected('VALIDATION_FAILED', 422)
        self._auth.require_csrf(ctx, 'session')
        self._call('advance', token_hash=digest('session', ctx.session), op=permit.id,
                   kind=permit.kind, model=permit.model, revision=permit.revision,
                   capability=digest('alpha-cloud', permit._capability), gate=permit._gate, samples=total_samples)

    def recheck(self, ctx, permit):
        self._auth.require_csrf(ctx, 'session')
        self._call('recheck', token_hash=digest('session', ctx.session), op=permit.id,
                   kind=permit.kind, model=permit.model, revision=permit.revision,
                   capability=digest('alpha-cloud', permit._capability), gate=permit._gate)

    def finish(self, permit, *, seconds=None, cost_microyuan=None, input_tokens=None, output_tokens=None):
        """Accept only trusted provider usage. Any missing or ambiguous result remains at risk."""
        if not permit._capability:
            raise AuthRejected('TASK_CONFLICT', 409)
        value = seconds if permit.kind == 'asr' and cost_microyuan is None else (
            cost_microyuan if permit.kind == 'ai' and seconds is None else None)
        if type(value) is not int or not 0 < value <= 9007199254740991:
            value = None
        # No client-supplied meter. Only the internal, validated AI response
        # may provide a pair. A malformed pair cannot lower the reservation.
        if input_tokens is not None or output_tokens is not None:
            if (permit.kind != 'ai' or type(input_tokens) is not int or not 0 < input_tokens <= 1_048_576
                    or type(output_tokens) is not int or not 0 < output_tokens <= 1024):
                input_tokens = output_tokens = value = None
        cap, permit._capability, permit.key = permit._capability, None, None
        return self._call('finish', op=permit.id, capability=digest('alpha-cloud', cap),
                          usage=value, input_tokens=input_tokens, output_tokens=output_tokens)['state']
