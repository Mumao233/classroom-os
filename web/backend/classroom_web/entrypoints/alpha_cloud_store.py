"""PR-12c. Synchronous admission boundary for the two Beijing providers.

Only a *committed* begin may be used for one upstream request. For live PCM
advance must commit before each write. Neither protocol accepts a retry.
"""
from base64 import b64decode, b64encode
import json
import re
from secrets import token_bytes
from uuid import UUID

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
import sqlalchemy as sa

from ..domain.auth import AuthRejected
from ..infrastructure.auth_crypto import digest, random_token, scalar_password
from .runtime_config import ConfigurationError


_MODELS = {'ai': ('qwen-plus', 'qwen-flash'),
           'asr': ('fun-asr-realtime', 'fun-asr-realtime-2026-02-28')}
_TOKEN = re.compile(r'sk-(?!sp-)[a-zA-Z0-9._-]{13,509}')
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
    if (type(kind) is not str or model not in _MODELS.get(kind, ())
            or type(revision) is not int or not 0 <= revision < 9007199254740991):
        raise AuthRejected('VALIDATION_FAILED', 422)


def _aad(kind, model, revision):
    return f'classroom/alpha-cloud/v1/cn-beijing/{kind}/{model}/{revision}'.encode('ascii')


class _Permit:
    # Deliberately no dataclass, mapping, pickle or repr of the credential.
    __slots__ = ('id', 'kind', 'model', 'revision', 'key', '_capability', '_gate')

    def __init__(self, op, kind, model, revision, key, capability, gate):
        self.id, self.kind, self.model, self.revision = op, kind, model, revision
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
    def _public(result):
        return {k: {name: result[k][name] for name in ('configured', 'model', 'revision')} for k in _MODELS}

    def status(self, ctx):
        self._auth.require_csrf(ctx, 'session')
        return self._public(self._call('status', token_hash=digest('session', ctx.session)))

    def configure(self, ctx, *, kind, model, key, password, mfa_code, revision, operation_id):
        auth = self._auth
        session = auth.require_csrf(ctx, 'session')
        if session['role'] != 'admin' or session['mfa_level'] != 'totp':
            raise AuthRejected('FORBIDDEN', 403)
        _validate(kind, model, revision)
        if (key is not None and (type(key) is not str or not _TOKEN.fullmatch(key))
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
            body = self._cipher.encrypt(nonce, key.encode('ascii'), _aad(kind, model, revision + 1))
            sealed = b64encode(nonce + body).decode('ascii')
        params = dict(token_hash=token, op=op, kind=kind, model=model, revision=revision, sealed=sealed)
        binding = auth.crypto.commitment('operation', dict(purpose='alphaCloudConfigure', **params))
        with auth.failure_budget(('mfa_fail', row['owner_id'])):
            proof, _ = auth._attest(row, 'reauth', binding=binding, code=mfa_code)
        return self._public(self._call('configure', **params, proof_hash=proof, commitment=binding))

    def begin(self, ctx, *, kind, classroom_id, operation_id, revision, model):
        self._auth.require_csrf(ctx, 'session')
        _validate(kind, model, revision)
        op, cap = _uuid(operation_id), random_token()
        result = self._call('begin', token_hash=digest('session', ctx.session), kind=kind,
                            classroom=_uuid(classroom_id), op=op, revision=revision, model=model,
                            capability=digest('alpha-cloud', cap))
        try:
            sealed = b64decode(result['sealed'], validate=True)
            raw = self._cipher.decrypt(sealed[:12], sealed[12:], _aad(kind, model, revision))
            key = raw.decode('ascii')
            if _TOKEN.fullmatch(key):
                return _Permit(op, kind, model, revision, key, cap, result['gate'])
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

    def finish(self, permit, *, seconds=None, cost_microyuan=None):
        """Accept only trusted provider usage. Any missing or ambiguous result remains at risk."""
        if not permit._capability:
            raise AuthRejected('TASK_CONFLICT', 409)
        value = seconds if permit.kind == 'asr' and cost_microyuan is None else (
            cost_microyuan if permit.kind == 'ai' and seconds is None else None)
        if type(value) is not int or not 0 < value <= 9007199254740991:
            value = None
        cap, permit._capability, permit.key = permit._capability, None, None
        return self._call('finish', op=permit.id, capability=digest('alpha-cloud', cap),
                          usage=value)['state']
