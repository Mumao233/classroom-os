"""Read-only learning workspace for one certificate holder and one MFA-bound administrator."""
from contextlib import ExitStack
from dataclasses import asdict
from ipaddress import ip_address
import os
from pathlib import Path
import socket
import sys

from sqlalchemy import event, text
from starlette.datastructures import Headers
from starlette.responses import Response
import uvicorn

from ..application.auth import AuthService
from ..application.billing_browser import BillingBrowser
from ..application.catalog import CatalogService
from ..application.deletion import DeletionService
from ..application.operations import OperationsService
from ..application.review_browser import ReviewBrowser
from ..application.sync_browser import SyncBrowser
from ..domain.auth import AuthRejected
from ..domain.capture import MAX_CHUNK_BYTES
from ..domain.media import MediaPolicy
from ..domain.portable import PackageLimits
from ..infrastructure.auth_admission import HashAdmission
from ..infrastructure.auth_crypto import Credentials, ListApproval, LocalPasswordPolicy
from ..infrastructure.auth_repository import PgAuthRepository
from ..infrastructure.billing_control import PgBillingAdminRepository
from ..infrastructure.database import Database
from ..infrastructure.deletion_ledger import S3DeletionLedger
from ..infrastructure.deletion_repository import PgDeletionQueue
from ..infrastructure.object_store import S3ObjectStore
from ..infrastructure.ws_admission import WebSocketAdmission
from .auth_grants import check_authentication_grants
from .http import PREFIX, create_app
from .owner_config import OwnerConfig, checking, require
from .owner_credentials import HTTP_NAMES, HTTP_UNIT, credential_directory
from .runtime_static import FrontendFiles, SameOriginHeaders

SOCKET = '/run/classroom-os-owner.sock'
RELEASE = Path('/opt/classroom-os/current')
STATE = Path('/var/lib/classroom-os-owner')
SCHEMA = '0029_admin_seat'
SWITCHES = {'billing', 'registration', 'new_capture', 'asr_streaming', 'asr_filetrans',
            'ai_interaction', 'ai_summary'}
# Only session lifecycle and the event handshake may POST. No changes to learning data.
SESSION = {'login', 'completeLoginMfa', 'logout', 'createWsTicket'}
READS = {
    'getCsrf', 'getSessionContext', 'getMeta', 'getMe', 'getPreferences', 'getQuota',
    'listSemesters', 'getSemester', 'listCourses', 'getCourse', 'listCourseMaterials',
    'listClassSessions', 'getClassSession', 'listMarks', 'getMark', 'listReviewDocuments',
    'getReviewDocument', 'listReviewRevisions', 'getReviewRevision', 'bootstrapSync',
    'getChanges', 'listNotifications', 'search',
}


class OwnerAuth(AuthService):
    """Apply the owner restriction to both the password step and server-side session checks."""
    def __init__(self, *args, owner_id, **kwargs):
        super().__init__(*args, **kwargs)
        self.owner = str(owner_id)

    def _call(self, operation, payload, **options):
        value = super()._call(operation, payload, **options)
        if value is not None and operation in ('locate_auth', 'validate_session'):
            if value.get('owner_id') != self.owner or value.get('role') != 'admin':
                return None
            if operation == 'locate_auth' and not value.get('factor_id'):
                return None
            if operation == 'validate_session' and value.get('mfa_level') != 'totp':
                return None
        return value

    def login_mfa(self, ctx, body, key):
        if body.get('factor_type') != 'totp':
            raise AuthRejected()
        return super().login_mfa(ctx, body, key)

    def ws_ticket(self, ctx, body):
        if body.get('channel') != 'events':
            raise AuthRejected('SERVICE_DISABLED', 503)
        return super().ws_ticket(ctx, body)


class OwnerProxy:
    """Trust only a systemd Unix socket open to the dedicated local Nginx frontend."""
    def __init__(self, app, serial):
        self.app, self.serial = app, serial

    async def __call__(self, scope, receive, send):
        kind = scope['type']
        if kind not in ('websocket', 'http'):
            return await self.app(scope, receive, send)
        headers = Headers(scope=scope)
        source = headers.getlist('x-classroom-source')
        try:
            if (scope.get('client') is not None or headers.getlist('x-classroom-verify') != ['SUCCESS']
                    or headers.getlist('x-classroom-serial') != [self.serial]
                    or len(source) != 1 or '%' in source[0]):
                raise ValueError
            address = str(ip_address(source[0]))
        except ValueError:
            if kind == 'websocket':
                await send({'type': 'websocket.close', 'code': 1008})
                return
            return await Response(status_code=403, headers={'Cache-Control': 'no-store'})(scope, receive, send)
        clean = [(k, v) for k, v in scope['headers'] if not k.lower().startswith(
            (b'x-classroom-', b'x-forwarded-', b'forwarded', b'x-real-ip'))]
        scope = dict(scope, headers=clean, client=(address, 0), scheme='wss' if kind == 'websocket' else 'https')
        return await self.app(scope, receive, send)


def private_routes(app):
    """Default deny. A new contract route cannot silently extend this deployment."""
    selected, seen = [], set()
    for route in app.router.routes:
        name = getattr(route, 'operation_id', None)
        if name in READS | SESSION:
            require(route.methods == ({'GET'} if name in READS else {'POST'}) and name not in seen, 'route')
        elif route.path == PREFIX + '/ws/events' and not hasattr(route, 'methods'):
            name = 'events'
            require(name not in seen, 'events')
        else:
            continue
        seen.add(name)
        selected.append(route)
    require(seen == READS | SESSION | {'events'}, 'missing owner route')
    app.router.routes[:] = selected
    app.router.redirect_slashes = False


def guard_parameters(engine):
    """Check each physical login, including replacements after a disconnect."""
    @event.listens_for(engine, 'connect')
    def check(connection, _record):
        try:
            with connection.cursor() as cursor:
                cursor.execute("""SELECT current_user=session_user
                    AND current_setting('log_parameter_max_length')='0'
                    AND current_setting('log_parameter_max_length_on_error')='0'
                    AND NOT EXISTS (
                        SELECT FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
                        WHERE (n.nspname,p.proname) IN (('public','classroom_web_state_ledger_witness'),
                                                      ('billing_api','maintain_period'))
                          AND has_function_privilege(current_user,p.oid,'EXECUTE'))""")
                require(cursor.fetchone() == (True,), 'private database login')
        finally:
            connection.rollback()


def check_policy(database, *, offline=False, draft_history=False):
    with database._runtime_connection() as cn:
        # Match quota()'s lock order. Only the operator opens a new month.
        with checking('current owner budget'):
            stage = cn.scalar(text("""SELECT billing_api.lock_budget(
                date_trunc('month',clock_timestamp() AT TIME ZONE 'Asia/Shanghai')
                AT TIME ZONE 'Asia/Shanghai')->'stage'"""))
            require(stage == 10, 'owner budget stage')
        version, schema, capture, trusted, history, flags, billing_current = cn.execute(text("""
            SELECT current_setting('server_version_num')::integer, public.classroom_web_schema_revision(),
                (SELECT enabled FROM public.capture_policy WHERE id),
                public.classroom_web_trusted_cache_enabled(), public.classroom_web_cache_history_enabled(),
                billing_api.lock_switches()->'flags',
                obj_description(to_regprocedure('billing_api.adjust_quota(uuid,uuid,uuid,bigint,text)'),
                                'pg_proc') = :revision AND
                obj_description(to_regprocedure('billing_api.apply_admin(jsonb)'), 'pg_proc') = :revision
        """), {'revision': PgBillingAdminRepository.SQL_REVISION}).one()
    require(170000 <= version < 180000 and schema == SCHEMA, 'PostgreSQL or schema version')
    require(billing_current is True, 'billing installation')
    require(capture is False and trusted is offline and history is draft_history and (not history or trusted)
            and isinstance(flags, dict) and flags.keys() == SWITCHES
            and all(flag is False for flag in flags.values()), 'owner-only switches')


def workspace(config, state, auth, db, deletion):
    def metadata():
        check_policy(db)
        return dict(product_version='web-alpha-0.1.0', schema_revision=SCHEMA, minimum_client_build=config.build,
                    features=dict(registration=False, asr=False, ai=False, persistent_recovery=False,
                                  trusted_cache=False, cache_recovery=False),
                    limits=dict(max_upload_bytes=MediaPolicy().max_bytes, max_archive_entries=PackageLimits().files,
                                max_audio_chunk_bytes=MAX_CHUNK_BYTES))

    app = create_app(auth=auth, contract=config.contract, origin=config.origin,
                     websocket_admission=WebSocketAdmission(state, auth.crypto), deletion=deletion,
                     catalog=CatalogService(auth=auth, database=db, deployment_meta=metadata),
                     operations=OperationsService(auth=auth, database=db),
                     billing=BillingBrowser(auth, db, None),
                     review=ReviewBrowser(auth=auth, database=db, config={'enabled': True}),
                     sync=SyncBrowser(auth=auth, database=db, enabled=True))
    private_routes(app)
    app.mount('/', FrontendFiles(config.frontend, config.build))
    app.add_middleware(SameOriginHeaders, origin=config.origin)
    return OwnerProxy(app, config.client_serial)


def reconcile_checkpoint(deletion, expected):
    """Only an operator may state a witness. Never overwrite it from a release file."""
    queue = deletion.queue
    queue.close_admission()
    try:
        require(queue.witness() == expected and deletion.ledger.head() == expected, 'ledger checkpoint')
        deletion.reconcile()
        require(deletion.ready and queue.witness() == expected and deletion.ledger.head() == expected,
                'deletion admission')
    except Exception:
        queue.close_admission()
        raise


def build_owner(config, state, stack):
    def owned(resource):
        stack.callback(resource.dispose)
        return resource

    credentials = Credentials(encryption_key=config.keys['encryption'], commitment_key=config.keys['commitment'])
    approval = ListApproval(config.password_digest, config.password_expiry)
    policy = LocalPasswordPolicy(config.password_list, approval)
    policy.current(approval)
    repository = owned(PgAuthRepository(verifier_url=config.database['verifier'], session_url=config.database['session']))
    for engine in repository.engines.values():
        guard_parameters(engine)
    check_authentication_grants(repository, trust_device=False)
    auth = OwnerAuth(repository, credentials, policy, owner_id=config.user_id, hash_gate=HashAdmission(state / 'hash-slots'))
    db = owned(Database(config.database['runtime'], cursor_secret=config.keys['cursor'], pool_size=2, max_overflow=0))
    queue = owned(PgDeletionQueue(config.database['deletion']))
    for engine in (db.engine, queue.engine, queue.guard_engine):
        guard_parameters(engine)
    queue.close_admission()
    check_policy(db)
    store = S3ObjectStore(**asdict(config.media))
    stack.callback(store.client.close)
    store.validate_private()
    ledger = S3DeletionLedger(**asdict(config.ledger))
    stack.callback(ledger.client.close)
    stack.callback(ledger._bounded.close)
    deletion = DeletionService(auth=auth, database=db, queue=queue, store=store, ledger=ledger,
                               confirmation_secret=config.keys['confirmation'])
    app = workspace(config, state, auth, db, deletion)
    reconcile_checkpoint(deletion, config.witness)
    return app


def main():
    try:
        require(sys.platform == 'linux' and sys.version_info[:2] == (3, 12) and os.geteuid() != 0,
                'Linux runtime')
        require(os.environ.get('LISTEN_PID') == str(os.getpid()) and os.environ.get('LISTEN_FDS') == '1'
                and not any(k.upper().startswith(('INT3_', 'PG', 'AWS_')) for k in os.environ), 'systemd activation')
        with socket.socket(fileno=3) as listener, ExitStack() as stack:
            require(listener.family == socket.AF_UNIX and listener.getsockname() == SOCKET
                    and listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN), 'Unix listener')
            directory = credential_directory(HTTP_UNIT, HTTP_NAMES)
            config = OwnerConfig.load(directory, RELEASE)
            app = build_owner(config, STATE, stack)
            server = uvicorn.Server(uvicorn.Config(
                app, workers=1, proxy_headers=False, access_log=False, server_header=False, log_level='critical',
                backlog=16, limit_concurrency=16, timeout_graceful_shutdown=20, ws_max_size=4096, ws_max_queue=4))
            server.run(sockets=[listener])
            require(server.started, 'server startup')
    except Exception as error:
        sys.exit(f'Owner service unavailable ({type(error).__name__})')


if __name__ == '__main__':
    main()
