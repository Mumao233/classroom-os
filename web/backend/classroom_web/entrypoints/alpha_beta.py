"""PR-12c Web Alpha on the existing isolated database.

Business reads and edits use the same owners, sessions, receipts and admission
as the previous release. Provider credentials require administrator reauthentication.
The private bridge accepts only consent-bound, metered calls.
"""
from functools import partial
from pathlib import Path
from uuid import UUID

from sqlalchemy import text

from ..application.auth import AuthService
from .alpha_cloud_usage import CloudBillingAdmin, CloudBillingBrowser
from ..application.operations import OperationsService
from ..application.qa_browser import QaBrowser
from ..application.review_browser import ReviewBrowser
from ..application.sync_browser import SyncBrowser
from ..domain.auth import AuthRejected
from ..domain.identity import AuthorizationDenied
from ..infrastructure.billing_control import PgBillingAdminRepository
from .alpha_cloud_http import mount_cloud
from .alpha_registration import mount_registration
from .alpha_cache import cache_service, check_scope
from .http import PREFIX, create_app
from .owner_http import guard_parameters
from .runtime_config import ConfigurationError
from .runtime_static import FrontendFiles, SameOriginHeaders
from .text_beta import _ROUTES as TEXT_ROUTES, TextAuth, TextProxy, _build, _request, _select_routes, _services
from .text_beta_config import ORIGIN, _DB, _check_bundle, _load_verified


_REVOKE = frozenset(('revokeSession', 'revokeDevice'))
_MANAGE = frozenset(('adminUpdateUser', 'adminAdjustQuota'))
_OFFLINE = frozenset(('trustDevice', 'unlockCache', 'recoverCache'))
_ROUTES = {
    'GET': TEXT_ROUTES['GET'] | {
        'getQuota', 'getPreferences', 'listSessions', 'listDevices', 'listCourseMaterials',
        'listRecoverableCacheKeys',
        'listSlides', 'listMarks', 'getMark', 'listTasks', 'getTask', 'listQuestions', 'getQuestion',
        'getSourceSnapshot', 'bootstrapSync', 'getChanges', 'getOperationReceipt', 'getConflict',
        'search', 'listNotifications', 'adminListUsers', 'adminListInvitations', 'adminGetUserQuota',
        'adminGetUsage', 'adminGetSwitches', 'adminGetHealth', 'adminListAudit',
    },
    'POST': TEXT_ROUTES['POST'] | _REVOKE | _OFFLINE | {
        'writeCourseMaterial', 'createMark', 'syncOperations', 'resolveConflict',
        'reportCachePending', 'resolveRecoverableCacheKey',
        'readNotification', 'submitFeedback', 'adminAdjustQuota',
    },
    'PATCH': TEXT_ROUTES['PATCH'] | {'updateProfile', 'updatePreferences', 'updateMark', 'updateQuestion',
                                    'adminUpdateUser'},
}


def _check_frontend(frontend, manifest):
    _check_bundle(frontend, manifest, access='alpha-beta', forbidden=())


def _load_config(credentials, state, frontend, contract, passwords, build, origin):
    return _load_verified(credentials, state, frontend, contract, passwords, build, origin,
                          roles=(*_DB, 'gateway'), check_frontend=_check_frontend, cache_key=True)


class AlphaAuth(TextAuth):
    def _activated(self, principal):
        # Session management and admin functions authenticate again in their
        # dedicated SQL transactions. Check the one-way first-password gate
        # here too, releasing the session lock before those functions run.
        try:
            with self.database.authorized_transaction(principal):
                pass
        except AuthorizationDenied:
            raise AuthRejected() from None

    def principal(self, ctx):
        principal = super().principal(ctx)
        if _request.get().read_path.startswith(PREFIX + '/admin/'):
            self._activated(principal)
        return principal

    def list_contexts(self, ctx, kind, cursor=None, limit=None):
        self._activated(self.principal(ctx))
        return super().list_contexts(ctx, kind, cursor, limit)

    def admit_upload(self, ctx):
        # TextAuth.principal verifies both the live session and its tab CSRF.
        # Initial-password sessions cannot reserve the shared upload buffers.
        self._activated(self.principal(ctx))

    def reauthenticate(self, ctx, body, **options):
        operation = body['operation']
        purpose = operation['purpose']
        if purpose in _REVOKE | _MANAGE | _OFFLINE:
            self._activated(self.principal(ctx))
            if purpose in ('unlockCache', 'recoverCache'):
                check_scope(operation['candidate_parameters']['body'], recovery=purpose == 'recoverCache')
            return AuthService.reauthenticate(self, ctx, body, **options)
        return super().reauthenticate(ctx, body, **options)

    def trust_device(self, ctx, body, key):
        self._activated(self.principal(ctx))
        return super().trust_device(ctx, body, key)

    def change(self, ctx, body, key, purpose, *, target_id=None):
        if purpose in _REVOKE:
            self._activated(self.principal(ctx))
        return super().change(ctx, body, key, purpose, target_id=target_id)


class _AlphaGateway(PgBillingAdminRepository):
    OPERATIONS = frozenset(('read_admin', 'alpha_manage'))

    def call(self, operation, payload):
        if operation == 'read_admin':
            return super().call(operation, payload)
        if operation in ('issue_admin_proof', 'apply_admin') and payload.get('purpose') in _MANAGE:
            return super().call('alpha_manage', dict(payload, mode=operation))
        raise AuthRejected('FORBIDDEN', 403)

    def require_current_schema(self, verify_runtime=None):
        with self._connection() as db:
            # Never grant the generic write functions to this HTTP gateway.
            restricted = db.scalar(text("""
                SELECT NOT rolreplication AND has_schema_privilege(current_user,'billing_api','USAGE')
                  AND NOT has_schema_privilege(current_user,'billing_api','CREATE')
                  AND has_function_privilege(current_user,'billing_api.read_admin(jsonb)','EXECUTE')
                  AND EXISTS (
                    SELECT FROM pg_proc p WHERE p.oid=to_regprocedure('billing_api.alpha_manage(jsonb)')
                      AND p.proowner='classroom_web_session_writer'::regrole AND p.prosecdef
                      AND p.proconfig=ARRAY['search_path=pg_catalog'] AND p.proacl IS NOT NULL
                      AND obj_description(p.oid,'pg_proc')='classroom-alpha-manage-1'
                      AND has_function_privilege(current_user,p.oid,'EXECUTE')
                      AND has_function_privilege(p.proowner,'public.classroom_web_beta_password_pending()','EXECUTE')
                      AND NOT EXISTS (
                        SELECT FROM aclexplode(p.proacl) acl
                        WHERE acl.grantee NOT IN (p.proowner,current_user::regrole)
                              OR (acl.grantee=current_user::regrole AND acl.is_grantable)
                      )
                  )
                  AND NOT EXISTS (
                    SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
                    WHERE n.nspname IN ('identity_api','billing_api')
                      AND p.oid NOT IN ('billing_api.read_admin(jsonb)'::regprocedure,
                                        'billing_api.installation_id()'::regprocedure,
                                        to_regprocedure('billing_api.alpha_manage(jsonb)'))
                      AND has_schema_privilege(current_user,n.oid,'USAGE')
                      AND has_function_privilege(current_user,p.oid,'EXECUTE')
                  ) AND NOT EXISTS (
                    SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                    WHERE n.nspname IN ('public','identity_control','billing_control','billing_api')
                      AND c.relkind IN ('r','p','v','m')
                      AND (has_any_column_privilege(current_user,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')
                           OR has_table_privilege(current_user,c.oid,'DELETE,TRUNCATE,TRIGGER'))
                  )
                FROM pg_roles WHERE rolname=current_user
            """))
            if restricted is not True:
                raise ConfigurationError('incorrect alpha observer grants')
        return super().require_current_schema(verify_runtime)


class _AlphaAdmin(CloudBillingAdmin):
    PURPOSES = _MANAGE

    def _principal(self, ctx, *, write=False):
        principal = super()._principal(ctx, write=write)
        if write:
            self.auth._activated(principal)
        return principal

    def validate_operation(self, owner_id, operation):
        if operation['purpose'] not in self.PURPOSES:
            raise AuthRejected('FORBIDDEN', 403)
        super().validate_operation(owner_id, operation)
        recipient = (operation['target']['id'] if operation['purpose'] == 'adminUpdateUser'
                     else operation['candidate_parameters']['body']['user_id'])
        if UUID(recipient) == UUID(str(owner_id)):
            raise AuthRejected('FORBIDDEN', 403)

    def user_quota(self, ctx, user_id):
        # The generic quota projection authenticates in SQL. Also bind the
        # read to this browser tab and require first-password activation.
        self._principal(ctx)
        return super().user_quota(ctx, user_id)


def workspace(config, state, stack, *, mailer=None):
    auth, admission, catalog = _services(config, state, stack, AlphaAuth, offline=True, draft_history=True)
    db = auth.database
    gateway = _AlphaGateway(config.database['gateway'])
    stack.callback(gateway.dispose)
    guard_parameters(gateway.engine)
    # Enable existing *readers* for authorized questions and source revisions.
    # The consent-bound single-turn API is separate from durable generation jobs.
    qa = QaBrowser(auth=auth, database=db, config={'enabled': True}, deletion=admission)
    app = create_app(
        auth=auth, contract=config.contract, origin=config.origin, deletion=admission, catalog=catalog,
        qa=qa, review=ReviewBrowser(auth=auth, database=db, config={'enabled': True}, qa=qa),
        billing=CloudBillingBrowser(auth, db, gateway), billing_admin=_AlphaAdmin(auth, db, gateway),
        cache=cache_service(config, auth), trust_device=True,
        operations=OperationsService(auth=auth, database=db), classroom=True,
        sync=SyncBrowser(auth=auth, database=db, enabled=True), stream_drafts=True)
    _select_routes(app, _ROUTES)
    mount_cloud(app, config, auth, gateway, admission)
    mount_registration(app, config, auth, gateway, admission, mailer=mailer)
    app.mount('/', FrontendFiles(config.frontend, config.build))
    app.add_middleware(SameOriginHeaders, origin=config.origin, microphone=True)
    return TextProxy(app)


def build_alpha_beta(*, credentials: Path, state: Path, frontend: Path, contract: Path,
                     passwords: Path, build: str, origin: str = ORIGIN, mailer=None):
    """Factory for the Unix socket service with proxy headers and access logs disabled."""
    return _build('alpha beta', partial(workspace, mailer=mailer), _load_config, credentials,
                  state, frontend, contract, passwords, build, origin)
