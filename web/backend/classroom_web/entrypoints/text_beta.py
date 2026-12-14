"""PR-12c HTTPS workspace for the isolated, text-only beta."""
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from ipaddress import ip_address
from pathlib import Path

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from starlette.datastructures import Headers, MutableHeaders
from starlette.responses import Response

from ..application.auth import AuthService
from ..application.catalog import CatalogService
from ..application.review_browser import ReviewBrowser
from ..domain.auth import AuthRejected
from ..domain.capture import MAX_CHUNK_BYTES
from ..domain.identity import AuthorizationDenied
from ..domain.media import MediaPolicy
from ..domain.portable import PackageLimits
from ..infrastructure.auth_admission import HashAdmission
from ..infrastructure.auth_crypto import Credentials, LocalPasswordPolicy
from ..infrastructure.auth_repository import PgAuthRepository
from ..infrastructure.database import Database
from .auth_grants import check_authentication_grants
from .http import PREFIX, create_app
from .owner_http import SCHEMA, check_policy, guard_parameters
from .runtime_config import ConfigurationError, checking
from .runtime_static import FrontendFiles, SameOriginHeaders
from .text_beta_config import ORIGIN, load_config
from .text_beta_install import ADMISSION


_ROUTES = {
    'GET': {'getMeta', 'getCsrf', 'getSessionContext', 'getMe', 'listSemesters', 'getSemester',
            'listCourses', 'getCourse', 'listClassSessions', 'getClassSession', 'listReviewDocuments',
            'getReviewDocument', 'listReviewRevisions', 'getReviewRevision'},
    'POST': {'login', 'completeLoginMfa', 'logout', 'logoutAll', 'reauthenticate', 'changePassword',
             'createSemester', 'createCourse', 'createClassSession', 'createPersonalNote',
             'writePersonalRevision', 'adoptReviewRevision'},
    'PATCH': {'updateSemester', 'updateCourse', 'updateClassSession', 'updateReviewDocument'},
}


@dataclass
class _Request:
    read_path: str
    pending: bool | None = None


# http.py copies the request context into its bounded worker pool. Only a
# validated GET /auth/session may set a response header via this request.
_request: ContextVar[_Request] = ContextVar('text_request')
_active = ContextVar('beta_transaction', default=None)


class TextDatabase(Database):
    @contextmanager
    def transaction(self, *args, **kwargs):
        # Classroom and question readers recheck the admission during an owner
        # transaction. Keep this check on its connection: with two runtime
        # slots, two readers must never each hold one and wait for the other.
        with super().transaction(*args, **kwargs) as tx:
            token = _active.set((self, tx.connection))
            try:
                yield tx
            finally:
                _active.reset(token)

    @contextmanager
    def authorized_transaction(self, principal, **options):
        with super().authorized_transaction(principal, **options) as tx:
            # Same owner, session and transaction as the business read/write.
            pending = tx.connection.scalar(text('SELECT public.classroom_web_beta_password_pending()'))
            request = _request.get()
            if type(pending) is not bool:
                raise AuthRejected('SERVICE_DISABLED', 503)
            if request.read_path == PREFIX + '/auth/session':
                request.pending = pending
            elif pending and request.read_path != PREFIX + '/me':
                raise AuthRejected('FORBIDDEN', 403)
            yield tx


class TextAuth(AuthService):
    def __init__(self, *args, database, **kwargs):
        super().__init__(*args, **kwargs)
        self.database = database

    def _call(self, operation, payload, **options):
        result = super()._call(operation, payload, **options)
        if result is not None and operation in ('locate_auth', 'validate_session'):
            if result.get('role') not in ('student', 'admin'):
                return None
            if result['role'] == 'admin':
                if operation == 'locate_auth' and not result.get('factor_id'):
                    return None
                if operation == 'validate_session' and result.get('mfa_level') != 'totp':
                    return None
        return result

    def login_mfa(self, ctx, body, key):
        if body['factor_type'] != 'totp':
            raise AuthRejected()
        return super().login_mfa(ctx, body, key)

    def session(self, ctx):
        reply = super().session(ctx)
        try:
            # The browser needs the session's CSRF token before using business GETs.
            with self.database.authorized_transaction(super().principal(ctx)):
                return reply
        except AuthorizationDenied:
            raise AuthRejected() from None

    def principal(self, ctx):
        principal = super().principal(ctx)
        # Bind private GETs as well as writes to the session the tab signed in with.
        self.require_csrf(ctx, 'session')
        return principal

    def reauthenticate(self, ctx, body, **options):
        operation = body['operation']
        if operation['purpose'] not in ('changePassword', 'logoutAll'):
            raise AuthRejected('SERVICE_DISABLED', 503)
        if operation['purpose'] == 'changePassword':
            proposed = operation['candidate_parameters']['body']['new_password']
            if proposed == body['password']:
                raise AuthRejected('VALIDATION_FAILED', 422)
        return super().reauthenticate(ctx, body, **options)


class TextAdmission:
    """Observe the operator's restart-sensitive PG admission; HTTP cannot open it."""
    def __init__(self, auth, database):
        self.auth, self.database = auth, database

    def admission(self):
        try:
            with self.database._runtime_connection() as db:
                return db.scalar(ADMISSION)
        except (SQLAlchemyError, PermissionError):
            return None

    @property
    def ready(self):
        current = _active.get()
        if current is not None and current[0] is self.database:
            return current[1].scalar(ADMISSION) is not None
        return self.admission() is not None


class TextProxy:
    """Accept HTTP only via the restricted Unix listener behind the local Nginx vhost."""
    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope['type'] == 'websocket':
            await send({'type': 'websocket.close', 'code': 1008})
            return
        if scope['type'] != 'http':
            return await self.app(scope, receive, send)
        headers = Headers(scope=scope)
        source = headers.getlist('x-classroom-source')
        try:
            if (scope.get('client') is not None or scope.get('root_path') or len(source) != 1
                    or '%' in source[0] or any(len(headers.getlist(name)) > 1 for name in (
                        'origin', 'cookie', 'sec-fetch-site', 'x-csrf-token', 'x-reauth-token', 'idempotency-key'))):
                raise ValueError
            address = str(ip_address(source[0]))
        except ValueError:
            return await Response(status_code=403, headers={'Cache-Control': 'no-store'})(scope, receive, send)
        clean = [(k, v) for k, v in scope['headers'] if not k.lower().startswith(
            (b'x-classroom-', b'x-forwarded-', b'forwarded', b'x-real-ip'))]
        scope = dict(scope, client=(address, 0), scheme='https', headers=clean)
        request = _Request(scope['path'] if scope['method'] == 'GET' else '')

        async def respond(message):
            if (request.pending is not None and message['type'] == 'http.response.start'
                    and message['status'] == 200):
                MutableHeaders(scope=message)['X-Password-Change-Required'] = '1' if request.pending else '0'
            await send(message)

        token = _request.set(request)
        try:
            await self.app(scope, receive, respond)
        finally:
            _request.reset(token)


def _select_routes(app, routes=_ROUTES):
    required = {name: method for method, names in routes.items() for name in names}
    selected = []
    for route in app.router.routes:
        name = getattr(route, 'operation_id', None)
        if name in required:
            if route.methods != {required[name]} or any(item.operation_id == name for item in selected):
                raise ConfigurationError('unexpected text route')
            selected.append(route)
    if len(required) != len(selected):
        raise ConfigurationError('missing text route')
    app.router.routes[:] = selected
    app.router.redirect_slashes = False


def _services(config, state, stack, auth_type, *, offline=False, draft_history=False):
    def owned(resource):
        stack.callback(resource.dispose)
        return resource

    auth_repository = owned(PgAuthRepository(verifier_url=config.database['verifier'],
                                             session_url=config.database['session']))
    database = owned(TextDatabase(config.database['runtime'], cursor_secret=config.keys['cursor']))
    for engine in [database.engine, *auth_repository.engines.values()]:
        guard_parameters(engine)
    check_authentication_grants(auth_repository, trust_device=offline)
    check_policy(database, offline=offline, draft_history=draft_history)
    with database._runtime_connection() as db:
        if not db.scalar(text("""SELECT has_function_privilege(current_user,
                'public.classroom_web_beta_password_pending()','EXECUTE') AND NOT (
                has_function_privilege(current_user,'public.classroom_web_open_deletion_gate(xid8)','EXECUTE')
                OR has_function_privilege(current_user,'public.classroom_web_close_deletion_gate()','EXECUTE'))""")):
            raise ConfigurationError('incorrect text runtime privileges')

    crypto = Credentials(encryption_key=config.keys['encryption'], commitment_key=config.keys['commitment'])
    policy = LocalPasswordPolicy(config.passwords, config.approval)
    policy.current(config.approval)
    auth = auth_type(auth_repository, crypto, policy, database=database, hash_gate=HashAdmission(state / 'hash-slots'))
    admission = TextAdmission(auth, database)
    if not admission.ready:
        raise ConfigurationError('text database not admitted')

    def metadata():
        check_policy(database, offline=offline, draft_history=draft_history)
        return dict(product_version='web-alpha-0.1.0', schema_revision=SCHEMA, minimum_client_build=config.build,
                    features=dict(registration=False, asr=False, ai=False, persistent_recovery=False,
                                  trusted_cache=offline, cache_recovery=draft_history),
                    limits=dict(max_upload_bytes=MediaPolicy().max_bytes, max_archive_entries=PackageLimits().files,
                                max_audio_chunk_bytes=MAX_CHUNK_BYTES))

    return auth, admission, CatalogService(auth=auth, database=database, deployment_meta=metadata)


def workspace(config, state, stack):
    auth, admission, catalog = _services(config, state, stack, TextAuth)
    app = create_app(auth=auth, contract=config.contract, origin=config.origin, deletion=admission, catalog=catalog,
                     review=ReviewBrowser(auth=auth, database=auth.database, config={'enabled': True}))
    _select_routes(app)
    app.mount('/', FrontendFiles(config.frontend, config.build))
    app.add_middleware(SameOriginHeaders, origin=config.origin)
    return TextProxy(app)


def build_text_beta(*, credentials: Path, state: Path, frontend: Path, contract: Path,
                    passwords: Path, build: str, origin: str = ORIGIN):
    """Factory for a single systemd service, with proxy_headers and access_log disabled."""
    return _build('text beta', workspace, load_config, credentials, state, frontend, contract, passwords, build, origin)


def _build(label, factory, loader, credentials, state, frontend, contract, passwords, build, origin):
    resources = ExitStack()
    try:
        with checking(label):
            config = loader(credentials, state, frontend, contract, passwords, build, origin)
            service = factory(config, state, resources)
    except BaseException:
        resources.close()
        raise

    async def app(scope, receive, send):
        if scope['type'] == 'lifespan':
            with resources:
                return await service(scope, receive, send)
        return await service(scope, receive, send)

    return app
