"""One-time, operator-only installation for a new text-only database.

There is no writer for an external deletion ledger in this deployment. Its only
admissible head is independently recorded genesis. Validated SQL constraints
forbid every deletion, tombstone, media asset, recording, task and reservation.
Remove this profile and deploy the full reconciliation service *before* enabling
any of them. A restored database or a restarted postmaster is closed until an
operator separately verifies its backup, credentials and witness and re-admits it.
"""
from pathlib import Path

from sqlalchemy import text

from .runtime_config import ConfigurationError


DATABASE = 'classroom_text'
ROLES = ('runtime', 'session', 'verifier', 'period', 'checkpoint', 'deletion')
GENESIS = (0, '0' * 64)
_RULES = {
    'public.users': "deleted_at IS NULL AND state IN ('active','disabled')",
    'public.identity_capacity': 'max_active_users=10 AND NOT registration_enabled',
    'public.semesters': 'deleted_at IS NULL',
    'public.courses': 'deleted_at IS NULL',
    'public.class_sessions': 'deleted_at IS NULL',
    'public.capture_policy': 'NOT enabled',
    'identity_control.cache_policy': 'NOT enabled AND NOT history_enabled',
    'billing_control.switches': """flags = '{"billing":false,"registration":false,
        "new_capture":false,"asr_streaming":false,"asr_filetrans":false,
        "ai_interaction":false,"ai_summary":false}'::jsonb""",
    **{'public.' + item: 'false' for item in (
        'deletion_requests', 'deletion_tombstones', 'deletion_executions',
        'invitations', 'pending_registrations', 'media_assets', 'media_uploads', 'capture_epochs',
        'tasks', 'quota_reservations', 'billing_permits', 'restore_task_quarantine',
    )},
}
# The constraints belong to a dedicated deployment, never to the shared Alembic history.
_CONSTRAINTS = ','.join(f"('{table}','text_only_{table.split('.')[1]}')" for table in _RULES)
_VERIFIED = f"""
    SELECT NOT EXISTS (
        SELECT FROM (VALUES {_CONSTRAINTS}) AS required(relation_name, constraint_name)
        WHERE NOT EXISTS (
            SELECT FROM pg_catalog.pg_constraint c
            JOIN pg_catalog.pg_class t ON t.oid=c.conrelid
            JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
            WHERE n.nspname || '.' || t.relname = required.relation_name
              AND c.conname=required.constraint_name AND c.contype='c' AND c.convalidated
        )
    ) AND EXISTS (SELECT FROM public.classroom_web_ledger_witness()
                  WHERE generation=0 AND entry_hash=repeat('0',64))
"""
ADMISSION = text(f"""SELECT public.classroom_web_deletion_admission() WHERE ({_VERIFIED})""")


def role_sql(owner_roles: Path) -> str:
    """Reuse the audited isolated role grants with a different database name."""
    source = owner_roles.read_text(encoding='utf8')
    if source.count("current_database() <> 'classroom_alpha'") != 1:
        raise ConfigurationError('unexpected private role template')
    return source.replace('classroom_alpha', DATABASE)


def install(db, owner_roles: Path) -> None:
    """Run once after billing SQL, before creating any user, in a migration transaction."""
    db.exec_driver_sql(role_sql(owner_roles), execution_options={'no_parameters': True})
    install_guards(db)


def install_guards(db) -> None:
    for table, condition in _RULES.items():
        # All identifiers and predicates are compile-time constants.
        db.exec_driver_sql(f"ALTER TABLE {table} ADD CONSTRAINT text_only_{table.split('.')[1]} "
                           f"CHECK ({condition})", execution_options={'no_parameters': True})
    db.exec_driver_sql("""GRANT EXECUTE ON FUNCTION public.classroom_web_deletion_admission(),
        public.classroom_web_ledger_witness() TO classroom_web_runtime""")
    db.exec_driver_sql('SELECT public.classroom_web_close_deletion_gate()')


def admit_text(db) -> None:
    """Operator only. Never install, advance or overwrite a witness during admission."""
    if not db.scalar(text(_VERIFIED)):
        raise ConfigurationError('text-only restrictions or external genesis missing')
    verification = db.scalar(text('SELECT public.classroom_web_close_deletion_gate()::text'))
    if db.scalar(text('SELECT public.classroom_web_open_deletion_gate(CAST(:x AS xid8))'),
                 {'x': verification}) is not True or not db.scalar(ADMISSION):
        raise ConfigurationError('text-only admission refused')
