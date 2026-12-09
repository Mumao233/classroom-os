"""Short owner-scoped PostgreSQL transactions; no implicit database selection."""
from contextlib import contextmanager
from dataclasses import dataclass
from typing import TYPE_CHECKING

from sqlalchemy import create_engine, text
from sqlalchemy.engine import Connection, make_url
from sqlalchemy.exc import DBAPIError, SQLAlchemyError

from ..domain.data import InactiveOwner, OwnerContext
from ..domain.ports import CatalogRepository, TombstoneRepository

if TYPE_CHECKING:
    from .task_events import PgEventRepository, PgReceiptRepository
    from .task_repository import PgTaskRepository


@dataclass(frozen=True)
class UnitOfWork:
    connection: Connection
    catalog: CatalogRepository
    tombstones: TombstoneRepository
    tasks: 'PgTaskRepository'
    events: 'PgEventRepository'
    receipts: 'PgReceiptRepository'

    @property
    def billing(self):
        from .billing_repository import PgBillingRepository
        return PgBillingRepository(self)


class Database:
    def __init__(self, url: str, *, pool_size: int = 2, max_overflow: int = 0,
                 cursor_secret: bytes | None = None):
        if make_url(url).drivername != "postgresql+psycopg":
            raise ValueError("an explicit postgresql+psycopg URL is required")
        self.engine = create_engine(
            url, pool_size=pool_size, max_overflow=max_overflow,
            pool_pre_ping=True, hide_parameters=True,
            isolation_level="READ COMMITTED",
        )
        if cursor_secret is not None and (not isinstance(cursor_secret, bytes) or len(cursor_secret) < 32):
            raise ValueError('cursor secret must contain at least 32 bytes')
        self.cursor_secret = cursor_secret

    @contextmanager
    def _runtime_connection(self, isolation_level='READ COMMITTED'):
        if isolation_level not in ('READ COMMITTED', 'REPEATABLE READ'):
            raise ValueError('unsupported transaction isolation')
        with self.engine.connect().execution_options(isolation_level=isolation_level) as connection, connection.begin():
            unsafe = connection.scalar(text("""
                SELECT r.rolsuper OR r.rolbypassrls OR EXISTS (
                    SELECT 1 FROM pg_roles reader
                    WHERE reader.rolname IN ('classroom_web_feedback_admin','classroom_web_feedback_excerpt',
                                             'classroom_web_profile_writer','classroom_web_catalog_history',
                                             'classroom_web_statistics')
                      AND (pg_has_role(current_user, reader.oid, 'MEMBER')
                           OR pg_has_role(session_user, reader.oid, 'MEMBER'))
                ) OR EXISTS (
                    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                    WHERE n.nspname='public' AND c.relname IN (
                      'users','semesters','courses','course_material_versions',
                      'class_sessions','deletion_requests','deletion_tombstones','deletion_moved_snapshots',
                      'tasks','task_attempts','provider_results','operation_receipts',
                      'owner_event_counters','outbox_events','invitations',
                      'pending_registrations','identity_capacity','identity_mail_intents',
                      'identity_audit','identity_events','cache_keys','media_assets','media_uploads','media_tickets',
                      'qa_sources','qa_source_versions','source_snapshots','source_items','generation_plans','questions',
                      'review_batches','review_documents','review_revisions','review_document_history','review_conflicts',
                      'deletion_assets','deletion_executions','retention_policies','restore_task_quarantine',
                      'capture_policy','capture_consent_texts','consent_records','capture_epochs','capture_leases','capture_gaps',
                      'audio_chunks','capture_epoch_state','capture_recovery_grants','audio_chunk_state',
                      'asr_streams','asr_dispatches','asr_final_segments',
                      'filetrans_approvals','filetrans_runs','filetrans_versions','filetrans_segments',
                      'sync_operations','sync_conflicts','sync_resolutions','sync_preferences','sync_marks',
                      'portable_transfers','portable_transfer_media','portable_export_sources','portable_slots',
                      'portable_imported_classrooms','portable_import_assets','portable_task_bindings','portable_export_dependencies',
                      'notifications','feedback_reports','slides','slide_versions','generation_retry_intents',
                      'classroom_backup_confirmations')
                    AND pg_has_role(current_user, c.relowner, 'USAGE')
                ) FROM pg_roles r WHERE r.rolname=current_user
            """))
            if unsafe is not False:
                raise PermissionError("runtime must not be privileged, a table owner, feedback reader or catalog function owner")
            connection.execute(text("SET LOCAL search_path = public, pg_temp"))
            connection.execute(text("SET LOCAL timezone = 'UTC'"))
            from .auth_deadlines import remaining
            left=remaining();ms=15000 if left is None else max(1,min(15000,int(left*1000)))
            connection.execute(text("SELECT set_config('statement_timeout',:statement,true),set_config('lock_timeout',:lock,true)"),{'statement':str(ms),'lock':str(min(5000,ms))})
            yield connection
            remaining()

    @contextmanager
    def transaction(self, context: OwnerContext, *, isolation_level='READ COMMITTED', profile_write=False):
        """Commit once; any exception, including deferred constraints, rolls back."""
        from .repositories import PgCatalogRepository, PgTombstoneRepository
        from .task_events import PgEventRepository, PgReceiptRepository
        from .task_repository import PgTaskRepository

        if not isinstance(context, OwnerContext):
            raise TypeError("an authenticated OwnerContext is required")
        with self._runtime_connection(isolation_level) as connection:
            connection.execute(text("SELECT set_config('app.owner_id', :owner, true)"),
                               {"owner": str(context.owner_id)})
            if not connection.scalar(text("SELECT classroom_web_owner_active()")):
                raise InactiveOwner("principal is missing or inactive")
            try:
                owner_lock = ("SELECT classroom_web_catalog_lock_profile()" if profile_write
                              else "SELECT classroom_web_lock_owner()")
                connection.execute(text(owner_lock))
            except DBAPIError as error:
                # A user can become unavailable while FOR SHARE waits behind
                # an identity update. Treat that exact lock-boundary rejection
                # like owner_active=False so recovery reaches the same fallback.
                if getattr(error.orig, 'sqlstate', None) == '42501':
                    raise InactiveOwner("principal became unavailable while locking") from None
                raise
            catalog = PgCatalogRepository(connection, context.owner_id)
            events = PgEventRepository(connection, context.owner_id, self.cursor_secret)
            receipts = PgReceiptRepository(connection, context.owner_id)
            yield UnitOfWork(connection, catalog, PgTombstoneRepository(catalog),
                             PgTaskRepository(connection, context.owner_id, catalog, events, receipts),
                             events, receipts)

    QUOTA_PROJECTION_FUNCTIONS = ('billing_api.authorize_quota(text,uuid)', 'billing_api.lock_budget(timestamptz)',
                                  'billing_api.lock_switches()', 'public.classroom_web_owner_active()')
    QUOTA_PROJECTION_TABLES = ('public.quota_periods', 'public.reservation_allocations', 'public.quota_reservations')

    def require_billing_installation(self, gateway_installation, challenge):
        """Verify the runtime used for the quota projection at admin route mount.

        The gateway holds the advisory lock `challenge` in its open transaction: only a runtime connected
        to the same live database fails to take it. The quota projection locks rows (FOR SHARE), so a
        read-only runtime transaction is refused as well.
        """
        from .billing_repository import billing_runtime_safe

        try:
            with self._runtime_connection() as connection:
                # The same role and ownership check PgBillingRepository applies to the projection.
                ledger_role = billing_runtime_safe(connection)
                installation, read_only, unshared = connection.execute(text("""
                    SELECT billing_api.installation_id(), pg_catalog.current_setting('transaction_read_only'),
                      pg_catalog.pg_try_advisory_xact_lock(:challenge)
                """), {'challenge': challenge}).one()
                # Everything admin_quota() and PgBillingRepository.quota() use after a committed adjustment.
                missing_functions = [name for name in self.QUOTA_PROJECTION_FUNCTIONS if connection.scalar(text(
                    "SELECT pg_catalog.has_function_privilege(current_user, pg_catalog.to_regprocedure(:name), 'EXECUTE')"),
                    {'name': name}) is not True]
                missing_tables = [name for name in self.QUOTA_PROJECTION_TABLES if connection.scalar(text(
                    "SELECT pg_catalog.has_table_privilege(current_user, pg_catalog.to_regclass(:name), 'SELECT')"),
                    {'name': name}) is not True]
        except (SQLAlchemyError, PermissionError):
            raise ValueError('Billing admin could not verify the billing installation through the runtime connection. '
                             'See docs/web-alpha/pr11a/README.md') from None
        if installation != gateway_installation or unshared is not False:
            raise ValueError('Billing admin gateway and runtime must use the same billing installation.')
        if not ledger_role:
            raise ValueError('Billing admin runtime must be an unprivileged billing runtime login that owns no ledger table.')
        if missing_functions:
            raise ValueError('Billing admin runtime requires EXECUTE on ' + ', '.join(missing_functions) + '.')
        if missing_tables:
            raise ValueError('Billing admin runtime requires SELECT on ' + ', '.join(missing_tables) + '.')
        if read_only != 'off':
            raise ValueError('Billing admin runtime transactions must not be read-only.')

    def admin_quota(self, session_hash, recipient_id):
        """Read only the quota projection while the verified session and both users are locked."""
        from types import SimpleNamespace
        from ..domain.data import NotFound
        from ..domain.identity import AuthorizationDenied
        from .billing_repository import PgBillingRepository

        with self._runtime_connection() as connection:
            decision = connection.scalar(text('SELECT billing_api.authorize_quota(:session_hash,:recipient)'),
                                         dict(session_hash=session_hash, recipient=recipient_id))
            if decision == 'NOT_FOUND':
                raise NotFound()
            if decision != 'AUTHORIZED':
                raise AuthorizationDenied(decision)
            connection.execute(text("SELECT set_config('app.owner_id',:owner,true)"), {'owner': str(recipient_id)})
            if not connection.scalar(text('SELECT classroom_web_owner_active()')):
                raise NotFound()
            scoped = SimpleNamespace(connection=connection, catalog=SimpleNamespace(owner_id=recipient_id))
            return PgBillingRepository(scoped).quota()

    def dispose(self):
        self.engine.dispose()

    @contextmanager
    def authorized_transaction(self, principal, *, isolation_level='READ COMMITTED',activity=False, profile_write=False):
        """Web authorization port. PR-03b must supply verified session evidence.

        Activation does not return a Principal. Worker/internal OwnerContext UoW
        remains available; it must never be selected by an untrusted HTTP owner.
        """
        from ..domain.identity import AuthorizationDenied, Principal

        if not isinstance(principal, Principal):
            raise AuthorizationDenied()
        try:
            with self.transaction(OwnerContext(principal.user_id), isolation_level=isolation_level,
                                  profile_write=profile_write) as tx:
                now = tx.connection.scalar(text('SELECT clock_timestamp()'))
                if principal.expires_at <= now or not tx.connection.scalar(text(
                        'SELECT classroom_web_principal_valid(:uid,:epoch,:role)'),
                        {'uid': principal.user_id, 'epoch': principal.security_epoch, 'role': principal.role}):
                    raise AuthorizationDenied()
                check='classroom_web_touch_session' if activity else 'classroom_web_session_valid'
                if not tx.connection.scalar(text(
                        f'SELECT {check}(:uid,:sid,:did,:epoch,:role)'),
                        {'uid':principal.user_id,'sid':principal.session_id,'did':principal.device_id,
                         'epoch':principal.security_epoch,'role':principal.role}):
                    raise AuthorizationDenied()
                yield tx
        except InactiveOwner:
            raise AuthorizationDenied() from None
