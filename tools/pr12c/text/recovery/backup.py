"""One encrypted Classroom backup. Root peer access to one local PostgreSQL 17."""
from contextlib import contextmanager
from datetime import datetime, timezone
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import secrets
import shutil
import stat
import subprocess
import sys

import sqlalchemy as sa

if __name__ == '__main__':
    root = Path(__file__).resolve(strict=True).parents[4]
    sys.path.insert(0, str(root))
    sys.path.insert(0, str(root / 'web/backend'))

from tools.pr12c.text.recovery.archive import FILES, LIMIT, MiB, exclusive, pack, require, sync_directory
from classroom_web.entrypoints.text_beta_install import _VERIFIED


CONF = Path('/etc/classroom-text')
DEST = Path('/var/lib/classroom-backup')
BINARY = Path('/opt/classroom-text/pg/usr/lib/postgresql/17/bin')
LIB = '/opt/classroom-text/pg/usr/lib/x86_64-linux-gnu'
PG = '/run/classroom-pg'
DB = 'classroom_text'
CAP = 1024 * MiB
RESERVE = 4096 * MiB


def validate_accounts(db):
    # One statement snapshot, even if a student registers while the backup runs.
    # Only the original eleven accounts may lack a verified sign-up receipt.
    current = db.scalar(sa.text("SELECT to_regnamespace('alpha_registration') IS NOT NULL"))
    consents = ('alpha_registration.consents' if current else
                '(SELECT NULL::uuid AS owner_id WHERE false)')
    count = db.scalar(sa.text(f"""
        SELECT count(*) FROM public.users u
          LEFT JOIN identity_control.beta_issuance i ON i.user_id=u.id
          LEFT JOIN {consents} c ON c.owner_id=u.id
        HAVING count(*)=count(i.user_id)
          AND count(*) FILTER (WHERE c.owner_id IS NULL)=11
          AND count(*) FILTER (WHERE u.role='admin' AND c.owner_id IS NULL)=1
          AND count(*) FILTER (WHERE u.role='student')=count(*)-1
          AND bool_and(c.owner_id IS NULL OR (i.changed_at IS NOT NULL AND u.email_verified_at IS NOT NULL))
          AND count(*)-1=(SELECT activated_count FROM public.identity_capacity
                          WHERE id=1 AND max_active_users=10 AND NOT registration_enabled)
          AND (SELECT count(*)=1 FROM public.mfa_credentials m JOIN public.users a ON a.id=m.owner_id
               WHERE a.role='admin' AND m.state='active')
    """))
    require(count is not None and count >= 11)
    return count


def validate_database(db):
    require(db.scalar(sa.text(_VERIFIED)) is True)
    validate_accounts(db)
    require(db.scalar(sa.text("""SELECT
        current_setting('server_version_num')::int BETWEEN 170000 AND 179999
        AND public.classroom_web_schema_revision()='0029_admin_seat' AND NOT pg_is_in_recovery()
        AND current_user=session_user AND NOT public.classroom_web_unsealed_account_append()
        AND (SELECT consumed_at IS NOT NULL AND package_sha256 IS NOT NULL
             FROM identity_control.beta_bootstrap_authorization WHERE singleton)
        AND NOT EXISTS (SELECT FROM public.deletion_tombstones)
        AND NOT EXISTS (SELECT FROM public.media_assets)
        AND NOT EXISTS (SELECT FROM public.tasks)
        AND NOT EXISTS (SELECT FROM public.quota_reservations)
        AND NOT EXISTS (SELECT FROM public.billing_permits)
        AND NOT EXISTS (SELECT FROM public.deletion_requests)""")) is True)


@contextmanager
def _output(command, env):
    # No temporary plaintext, shell, inherited libpq configuration or tool diagnostics.
    with subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          env=env, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0)) as proc:
        try:
            with proc.stdout as stream:
                yield stream
            require(proc.wait(timeout=20) == 0)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=10)


@contextmanager
def _read_file(path):
    require(not path.is_symlink())
    with path.open('rb') as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
        if os.name == 'posix':
            require(info.st_uid == 0 and not info.st_mode & (0o027 if path.name == 'passwords' else 0o077))
        yield stream


def pg_sources(directory, *, database, host, port, user, env):
    suffix = '.exe' if os.name == 'nt' else ''
    common = ['-h', host, '-p', str(port), '-U', user, '-w']
    return {
        'roles.sql': _output([directory / ('pg_dumpall' + suffix), *common, '-l', database,
                              '--roles-only', '--no-role-passwords'], env),
        'classroom.dump': _output([directory / ('pg_dump' + suffix), *common, '-Fc', '-Z', '1',
                                   '--lock-wait-timeout=5s', '--no-unlogged-table-data', database], env),
    }


def cache_source(db, path):
    # A rollback turns off unlock, but must not discard the existing key.
    if not os.path.lexists(path):
        require(db.scalar(sa.text("""SELECT NOT public.classroom_web_trusted_cache_enabled()
                AND public.classroom_web_cache_keks_available(ARRAY[]::text[])""")) is True)
        return {}
    with _read_file(path) as stream:
        key = stream.read(33)
    require(len(key) == 32 and any(key))
    version = sha256(b'classroom-alpha-cache-v1\x00' + key).hexdigest()
    require(db.scalar(sa.text('SELECT public.classroom_web_cache_keks_available(CAST(:versions AS text[]))'),
                      {'versions': [version]}) is True)
    return {'key-cache': BytesIO(key)}


def capacity(directory):
    used = sum(item.lstat().st_size for item in directory.iterdir())
    limit = min(LIMIT, CAP - used - 4096, shutil.disk_usage(directory).free - RESERVE - 4096)
    require(limit >= MiB)
    return limit


def main():
    os.umask(0o077)
    require(sys.platform == 'linux' and sys.version_info[:2] == (3, 12) and os.geteuid() == 0
            and len(sys.argv) == 1 and not any(k.upper().startswith('PG') for k in os.environ))
    info = DEST.lstat()
    require(DEST.resolve(strict=True) == DEST and stat.S_ISDIR(info.st_mode)
            and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o700)
    with _read_file(CONF / 'backup.der') as stream:
        public = stream.read(1025)
    pin = sha256(public).hexdigest()
    with _read_file(CONF / 'backup.sha256') as stream:
        require(stream.read(128).decode('ascii').strip() == pin)
    url = sa.URL.create('postgresql+psycopg', username='classroom_operator', database=DB,
                        query={'host': PG, 'port': '55437'})
    engine = sa.create_engine(url, hide_parameters=True, poolclass=sa.pool.NullPool,
                              connect_args={'connect_timeout': 5, 'options': '-c statement_timeout=7000'})
    try:
        with engine.connect() as db:
            with db.begin():
                require(db.scalar(sa.text("""SELECT current_user='classroom_operator'
                    AND current_database()='classroom_text' AND inet_server_addr() IS NULL
                    AND current_setting('port')='55437' AND current_setting('log_statement')='none'
                    AND current_setting('log_parameter_max_length')='0'
                    AND current_setting('log_parameter_max_length_on_error')='0'
                    AND pg_try_advisory_lock(hashtextextended('classroom-text-provision',0))
                    AND NOT EXISTS (SELECT FROM pg_database WHERE NOT datistemplate
                                    AND datname NOT IN ('postgres','classroom_text'))""")))
                require(db.scalar(sa.text("""SELECT recipient_sha256 <> :digest
                    FROM identity_control.beta_bootstrap_authorization WHERE singleton"""),
                    dict(digest=sha256(public).digest())) is True)
                validate_database(db)
            # The session-level maintenance lock excludes another backup, issuance
            # and deployment. The HTTP service can continue using the database.
            limit = capacity(DEST)
            started = datetime.now(timezone.utc)
            path = DEST / (started.strftime('text-%Y%m%dT%H%M%SZ-') + secrets.token_hex(8) + '.ctb')
            sources = pg_sources(BINARY, database=DB, host=PG, port=55437, user='classroom_operator',
                                 env={'LD_LIBRARY_PATH': LIB, 'PATH': '/usr/bin:/bin', 'LC_ALL': 'C'})
            with db.begin():
                sources.update(cache_source(db, CONF / 'key-cache'))
            sources.update({name: _read_file(CONF / name) for name in FILES if name not in sources})
            digest = pack(path, public, sources, limit=limit)
            with db.begin():
                validate_database(db)
            require(shutil.disk_usage(DEST).free >= RESERVE)
            manifest = dict(file=path.name, bytes=path.stat().st_size, sha256=digest,
                            recipient_sha256=pin, started_utc=started.isoformat(),
                            finished_utc=datetime.now(timezone.utc).isoformat())
            with exclusive(path.with_suffix('.json')) as receipt:
                receipt.write(json.dumps(manifest, sort_keys=True).encode('ascii'))
                receipt.flush()
                os.fsync(receipt.fileno())
            sync_directory(DEST)
            print(json.dumps(manifest, sort_keys=True))
    finally:
        engine.dispose()


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit('Classroom backup incomplete')
