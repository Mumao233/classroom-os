"""Seal a restored, disconnected PG17 clone. This tool has no admission operation."""
import os
from pathlib import Path
import sys

import sqlalchemy as sa

if __name__ == '__main__':
    root = Path(__file__).resolve(strict=True).parents[4]
    sys.path.insert(0, str(root))
    sys.path.insert(0, str(root / 'web/backend'))

from tools.pr12c.text.recovery.archive import require
from tools.pr12c.text.recovery.backup import DB, validate_database


RESTORE_SOCKET = '/run/classroom-restore'
RESTORE_DATA = '/var/lib/classroom-restore/data'


def seal_restored(db):
    """Caller has proved this is a new isolated restore or disposable drill database."""
    require(db.in_transaction() and not db.connection.driver_connection.autocommit)
    require(db.scalar(sa.text('SELECT public.classroom_web_deletion_admission()')) is None)
    validate_database(db)
    count = db.scalar(sa.text('SELECT count(*) FROM public.users'))
    if db.scalar(sa.text("SELECT to_regnamespace('alpha_registration') IS NOT NULL")):
        db.exec_driver_sql('UPDATE alpha_registration.settings SET enabled=false WHERE singleton')
        db.exec_driver_sql("UPDATE alpha_registration.codes SET state='closed' WHERE state<>'closed'")
        require(db.scalar(sa.text("""SELECT NOT enabled AND NOT EXISTS (
            SELECT FROM alpha_registration.codes WHERE state<>'closed')
            FROM alpha_registration.settings WHERE singleton""")) is True)
    db.exec_driver_sql('SELECT public.classroom_web_close_deletion_gate()')
    # A snapshot cannot establish which credentials were revoked since it was taken.
    # Invalidate all derived grants and quarantine accounts, including the operator's
    # application account, until checked against independent current evidence.
    result = db.scalar(sa.text('SELECT public.classroom_web_restore_seal()'))
    require(result == {'accounts_sealed': count, 'leases_cleared': 0, 'tasks_quarantined': 0})
    db.exec_driver_sql("""UPDATE public.auth_challenges SET consumed_at=clock_timestamp()
                          WHERE consumed_at IS NULL""")
    db.exec_driver_sql("""UPDATE public.devices SET revoked_at=clock_timestamp() WHERE revoked_at IS NULL""")
    # Revoking the device alone normally *enables* recovery after a full login.
    # Never resurrect a resolved or revoked grant using an older snapshot. Only
    # quarantine on this disconnected clone. Leave the archive untouched.
    db.exec_driver_sql("""UPDATE public.cache_keys SET revoked_at=clock_timestamp()
                         WHERE revoked_at IS NULL AND destroyed_at IS NULL""")
    db.exec_driver_sql("""UPDATE public.users SET state='disabled',revision=revision+1,updated_at=clock_timestamp()
                          WHERE state='active'""")
    require(db.scalar(sa.text("""SELECT public.classroom_web_deletion_admission() IS NULL
        AND NOT EXISTS (SELECT FROM public.users WHERE state<>'disabled')
        AND NOT EXISTS (SELECT FROM public.devices WHERE revoked_at IS NULL)
        AND NOT EXISTS (SELECT FROM public.cache_keys WHERE revoked_at IS NULL AND destroyed_at IS NULL)
        AND NOT EXISTS (SELECT FROM public.auth_sessions WHERE revoked_at IS NULL)
        AND NOT EXISTS (SELECT FROM public.auth_challenges WHERE consumed_at IS NULL)
        AND NOT EXISTS (SELECT FROM public.reauth_proofs WHERE consumed_at IS NULL)
        AND NOT EXISTS (SELECT FROM public.email_actions WHERE consumed_at IS NULL)
        AND NOT has_any_column_privilege('classroom_web_runtime','public.users','SELECT,INSERT,UPDATE')
        AND (SELECT count(*)=5 AND bool_and(c.relrowsecurity AND c.relforcerowsecurity)
            FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
            WHERE n.nspname='public' AND c.relname IN ('courses','class_sessions',
                'semesters','review_documents','review_revisions'))
        AND NOT EXISTS (SELECT FROM pg_constraint WHERE NOT convalidated AND contype='f')
        AND NOT EXISTS (SELECT FROM public.review_revisions r LEFT JOIN public.review_documents d
            ON d.id=r.document_id AND d.owner_id=r.owner_id AND d.class_session_id=r.class_session_id
            WHERE d.id IS NULL)""")) is True)


def main():
    require(sys.platform == 'linux' and len(sys.argv) == 1 and os.geteuid() == 0
            and not any(k.upper().startswith('PG') for k in os.environ)
            and Path(RESTORE_DATA).resolve(strict=True) == Path(RESTORE_DATA)
            and Path(RESTORE_SOCKET).resolve(strict=True) == Path(RESTORE_SOCKET))
    url = sa.URL.create('postgresql+psycopg', username='classroom_restore', database=DB,
                        query={'host': RESTORE_SOCKET, 'port': '55439'})
    engine = sa.create_engine(url, hide_parameters=True, poolclass=sa.pool.NullPool,
                              connect_args={'connect_timeout': 5, 'options': '-c statement_timeout=30000'})
    try:
        with engine.begin() as db:
            require(db.scalar(sa.text("""SELECT current_user='classroom_restore' AND session_user=current_user
                AND current_database()='classroom_text' AND inet_server_addr() IS NULL
                AND current_setting('listen_addresses')='' AND current_setting('port')='55439'
                AND current_setting('data_directory')=:data AND current_setting('unix_socket_directories')=:socket
                AND current_setting('log_statement')='none' AND current_setting('log_min_error_statement')='panic'
                AND current_setting('log_parameter_max_length')='0'
                AND current_setting('log_parameter_max_length_on_error')='0'
                AND NOT EXISTS (SELECT FROM pg_stat_activity WHERE pid<>pg_backend_pid()
                                AND backend_type='client backend')
                AND NOT EXISTS (SELECT FROM pg_authid WHERE rolpassword IS NOT NULL)
                AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname='classroom_beta_bootstrap' AND rolcanlogin)
                AND NOT EXISTS (SELECT FROM pg_roles WHERE rolname IN
                   ('classroom_text_session','classroom_text_verifier','classroom_text_runtime',
                    'classroom_text_gateway')
                   AND (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication))"""),
                dict(data=RESTORE_DATA, socket=RESTORE_SOCKET)) is True)
            seal_restored(db)
        print('restore=sealed admission=closed active_accounts=0 active_sessions=0')
    finally:
        engine.dispose()


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit('Classroom restore unverified. Keep isolated.')
