"""Expire local-cache envelopes and publish due in-app notices. No mail dispatcher."""
import os
from pathlib import Path
import stat
import sys

import sqlalchemy as sa

if __name__ == '__main__':
    sys.path.insert(0, str(Path(__file__).resolve(strict=True).parents[3] / 'web/backend'))

from classroom_web.entrypoints.alpha_cache import cache_version, history_ready
from classroom_web.entrypoints.text_beta_install import ADMISSION


def require(ok):
    if ok is not True:
        raise RuntimeError('cache sweep refused')


def credential_version():
    directory = Path(os.environ['CREDENTIALS_DIRECTORY'])
    require(directory == Path('/run/credentials/classroom-cache-sweep.service')
            and directory.resolve(strict=True) == directory)
    with open(directory / 'key-cache', 'rb', opener=_credential_fd) as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and not (info.st_mode & 0o077))
        return cache_version(stream.read(33))


def _credential_fd(path, flags):
    return os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK)


def sweep_batch(db, version):
    """One top-level READ COMMITTED transaction. Never open or repair a closed gate."""
    if not db.scalar(sa.text("""SELECT pg_try_advisory_xact_lock(
                              hashtextextended('classroom-text-provision',0))""")):
        return None
    # A concurrent backup, policy rollback or gate closure must be ordered
    # before or after the whole batch, including the in-app notification.
    db.exec_driver_sql("""LOCK TABLE pr11c_feedback.deletion_admission,
        pr11c_feedback.deletion_witness, identity_control.cache_policy IN SHARE MODE""")
    require(db.scalar(ADMISSION) is not None)
    require(db.scalar(sa.text("""SELECT public.classroom_web_schema_revision()='0029_admin_seat'
        AND NOT public.classroom_web_unsealed_account_append()
        AND EXISTS (SELECT FROM public.capture_policy WHERE id AND NOT enabled)
        AND NOT EXISTS (SELECT FROM public.capture_epochs)""")))
    if not db.scalar(sa.text('SELECT public.classroom_web_cache_history_enabled()')):
        return None
    require(history_ready(db, version))
    # No service login or new database grant. The function owner enforces
    # owner locking, deadlines, idempotent reminders and envelope destruction.
    db.exec_driver_sql('SET LOCAL ROLE classroom_web_deletion_worker')
    return db.scalar(sa.text('SELECT public.classroom_web_sweep_cache_keys(100)'))


def main():
    require(sys.platform == 'linux' and sys.version_info[:2] == (3, 12) and os.geteuid() == 0
            and len(sys.argv) == 1 and not any(k.upper().startswith('PG') for k in os.environ))
    version = credential_version()
    url = sa.URL.create('postgresql+psycopg', username='classroom_operator', database='classroom_text',
                        query={'host': '/run/classroom-pg', 'port': '55437'})
    engine = sa.create_engine(url, hide_parameters=True, poolclass=sa.pool.NullPool,
                              connect_args={'connect_timeout': 5, 'options': '-c statement_timeout=5000 '
                                            '-c lock_timeout=1000 -c search_path=pg_catalog'})
    try:
        with engine.connect() as db:
            with db.begin():
                require(db.scalar(sa.text("""SELECT current_user=session_user
                    AND current_user='classroom_operator' AND current_database()='classroom_text'
                    AND inet_server_addr() IS NULL AND current_setting('port')='55437'
                    AND current_setting('server_version_num')::int BETWEEN 170000 AND 179999
                    AND current_setting('log_statement')='none'
                    AND current_setting('log_parameter_max_length')='0'
                    AND current_setting('log_parameter_max_length_on_error')='0'""")))
            # One owner per call. Bound work and release locks between owners.
            for _ in range(16):
                with db.begin():
                    count = sweep_batch(db, version)
                if count is None:
                    print('cache sweep deferred')
                    return
                if not count:
                    break
            print('cache sweep complete')
    finally:
        engine.dispose()


if __name__ == '__main__':
    try:
        main()
    except Exception:
        print('cache sweep refused or failed')
        sys.exit(1)
