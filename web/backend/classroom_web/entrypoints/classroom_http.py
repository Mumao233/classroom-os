"""Classroom operations registered on the shared HTTPS/contract boundary."""
from datetime import datetime
from uuid import UUID

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError

from ..domain.auth import AuthRejected, AuthReply
from ..domain.data import Gone, InactiveOwner, NotFound, OwnerContext, RevisionConflict
from ..domain.identity import AuthorizationDenied
from ..domain.media import ObjectUnavailable
from ..domain.qa import QaRejected
from ..domain.tasks import IdempotencyMismatch
from ..infrastructure.auth_crypto import digest
from ..infrastructure.classroom_repository import ClassroomTaskReader, update_question
from ..infrastructure.filetrans_repository import OtherGeneration
from ..infrastructure.operations_repository import PgOperationsRepository
from ..infrastructure.slide_repository import PgSlideRepository


ROUTES = {
    'listSlides': ('get', '/class-sessions/{class_session_id}/slides'),
    'createSlide': ('post', '/class-sessions/{class_session_id}/slides'),
    'updateSlide': ('patch', '/slides/{slide_id}'),
    'updateQuestion': ('patch', '/questions/{question_id}'),
    'listTasks': ('get', '/tasks'),
    'getTask': ('get', '/tasks/{task_id}'),
    'retryTask': ('post', '/tasks/{task_id}/retry'),
    'adminGetHealth': ('get', '/admin/health'),
    'adminListAudit': ('get', '/admin/audit'),
}


class ClassroomRoutes:
    def __init__(self, auth, deletion, qa, review, asr, filetrans, portable_jobs):
        if deletion is None or deletion.auth is not auth or deletion.database.cursor_secret is None:
            raise ValueError('classroom routes require shared deletion, auth and stable cursor signing')
        self.deletion, self.auth, self.database = deletion, auth, deletion.database
        for service in (qa, review, asr, filetrans, portable_jobs.media if portable_jobs else None):
            if service and (service.auth is not auth or service.database is not self.database):
                raise ValueError('classroom readers must share authentication and database')
        self.reader = ClassroomTaskReader(review or qa, asr, filetrans, portable_jobs)

    def register(self, app, contract, prefix, endpoint):
        for name, (method, path) in ROUTES.items():
            operation = contract['paths'][path][method]
            if operation['operationId'] != name:
                raise ValueError('classroom route does not match approved contract')
            app.add_api_route(prefix + path, endpoint(path, method, operation),
                              methods=[method.upper()], operation_id=name)

    def _admin(self, tx, ctx, operation, params):
        pages = PgOperationsRepository(tx)
        scope = ['adminListAudit', 'created_at DESC,id ASC']
        before = identity = None
        if 'cursor' in params:
            stamp, last = pages.page_anchor(params['cursor'], scope)
            before, identity = datetime.fromisoformat(stamp), UUID(last)
        limit = params.get('limit', 20)
        value = tx.connection.scalar(text('''SELECT public.classroom_web_admin_observe(
            :session,:name,:size,:before,:id)'''), dict(session=digest('session', ctx.session),
            name=operation, size=limit, before=before, id=identity))
        if isinstance(value, dict) and 'error' in value:
            code = value['error']
            raise AuthRejected(code, {'UNAUTHENTICATED': 401, 'FORBIDDEN': 403}[code])
        if operation == 'adminGetHealth':
            return value
        cursor = None
        if len(value) > limit:
            value = value[:limit]
            cursor = pages.page_cursor(scope, value[-1]['created_at'], value[-1]['id'])
        return dict(items=value, next_cursor=cursor)

    def _admin_awaits_totp(self, ctx):
        try:
            hashed = digest('preauth', ctx.preauth)
        except AuthRejected:
            return False
        with self.database._runtime_connection() as connection:
            return bool(connection.scalar(text('SELECT public.classroom_web_admin_awaits_totp(:hash)'), {'hash': hashed}))

    def dispatch(self, operation, ctx, body, key, params):
        try:
            if key:
                self.auth.require_csrf(ctx, 'session')
            admin = operation in ('adminListAudit', 'adminGetHealth')
            try:
                principal = self.auth.principal(ctx)
            except AuthRejected as error:
                # No session the server accepts. A session cookie may outlive its session (answers
                # never expire it), so the pending second factor is checked here, not by cookie presence.
                if error.status == 401 and admin and ctx.preauth and self._admin_awaits_totp(ctx):
                    raise AuthRejected('FORBIDDEN', 403) from error
                raise
            if admin:
                if principal.role != 'admin' or principal.mfa_level != 'totp':
                    raise AuthRejected('FORBIDDEN', 403)
                # admin_observe authenticates and locks the session in this transaction.
                # Pre-locking that row FOR SHARE here would deadlock two concurrent readers.
                with self.database.transaction(OwnerContext(principal.user_id)) as tx:
                    if not self.deletion.ready:
                        raise AuthRejected('SERVICE_DISABLED', 503)
                    value = self._admin(tx, ctx, operation, params)
                if operation == 'adminGetHealth':
                    # A slow object service must not hold the session row or a database connection.
                    value['objects'] = 'unavailable'
                    store = getattr(self.deletion, 'store', None)
                    if store is not None:
                        try:
                            store.validate_private()
                            value['objects'] = 'healthy'
                        except ObjectUnavailable:
                            pass
                return AuthReply(value)
            with self.database.authorized_transaction(principal, activity=bool(key)) as tx:
                if not self.deletion.ready:
                    raise AuthRejected('SERVICE_DISABLED', 503)
                if operation == 'getTask':
                    return AuthReply(self.reader.detail(tx, UUID(params['task_id'])))
                if operation == 'listTasks':
                    return AuthReply(self.reader.page(tx, params))
                if operation == 'listSlides':
                    return AuthReply(PgSlideRepository(tx).list(UUID(params['class_session_id']),
                        params.get('limit', 50), params.get('cursor')))
                # The shared handler has checked the key against each operation's declared format.
                op_id = UUID(key)
                if operation == 'createSlide':
                    return AuthReply(PgSlideRepository(tx).create(UUID(params['class_session_id']), body, op_id))
                if operation == 'updateSlide':
                    return AuthReply(PgSlideRepository(tx).update(UUID(params['slide_id']), body, op_id))
                if operation == 'updateQuestion':
                    # The reply carries the answer, so it needs the same switches as getQuestion.
                    self.reader.learning_repository(tx, 'getQuestion', question_id=params['question_id'])
                    return AuthReply(update_question(tx, UUID(params['question_id']), body, op_id))
                # Resolve through owner RLS. Each retry handler reauthorizes in its own write UoW.
                task = tx.tasks.get(UUID(params['task_id']))
                service = {'ai_question': self.reader.learning, 'ai_explanation': self.reader.learning,
                           'review_summary': self.reader.learning, 'asr_live': self.reader.asr,
                           'asr_retranscribe': self.reader.filetrans}.get(task.kind)
                if service is None:
                    raise AuthRejected('REVISION_CONFLICT', 409)
            return service.dispatch(operation, ctx, body, key, params)
        except (NotFound, Gone, OtherGeneration):
            raise AuthRejected('NOT_FOUND', 404) from None
        except (InactiveOwner, AuthorizationDenied):
            raise AuthRejected() from None
        except QaRejected as error:
            raise AuthRejected(error.code, error.status) from None
        except IdempotencyMismatch:
            raise AuthRejected('IDEMPOTENCY_MISMATCH', 409) from None
        except RevisionConflict as conflict:
            error = AuthRejected('REVISION_CONFLICT', 409)
            error.current_revision = conflict.current_revision
            raise error from None
        except SQLAlchemyError:
            if operation in ('adminGetHealth', 'adminListAudit'):
                raise AuthRejected('SERVICE_DISABLED', 503) from None
            raise
        except (TypeError, ValueError):
            raise AuthRejected('VALIDATION_FAILED', 422) from None
