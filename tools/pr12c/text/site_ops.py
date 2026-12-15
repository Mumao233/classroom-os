"""Private text-only beta. Fixed local targets. Never read secrets from argv or env."""
from contextlib import contextmanager
from datetime import datetime
from hashlib import sha256
import json
import os
from pathlib import Path
import secrets
import socket
from stat import S_ISREG
import subprocess
import sys
import time
from uuid import UUID

import sqlalchemy as sa


ROOT = Path('/opt/classroom-text/current')
CONF = Path('/etc/classroom-text')
PASSWORDS = CONF / 'passwords'
ISSUED = Path('/var/lib/classroom-issue/delivery.enc')
CREDENTIALS = Path('/run/credentials')
DB = 'classroom_text'
PG = '/run/classroom-pg'
SOCKET = '/run/classroom-text/http.sock'
WEAK_DIGEST = '177ee5c98048e6249839eb9d6bb89c64584c8ce9cbe457c09687627d43c1ca47'
ACTOR_SQL = "SELECT id FROM public.users WHERE role='admin' AND state='active'"
sys.path.insert(0, str(ROOT / 'web/backend'))
sys.path.insert(0, str(ROOT))


def require(value):
    if not value:
        raise RuntimeError('private deployment invariant failed')


def credentials(unit):
    folder = CREDENTIALS / ('classroom-' + unit + '.service')
    require(os.geteuid() != 0 and os.environ.get('CREDENTIALS_DIRECTORY') == str(folder))
    return folder


def serve():
    import uvicorn
    from classroom_web.entrypoints.text_beta import build_text_beta

    require(os.environ.get('LISTEN_PID') == str(os.getpid()) and os.environ.get('LISTEN_FDS') == '1')
    with socket.socket(fileno=3) as sock:
        require(sock.family == socket.AF_UNIX and sock.getsockname() == SOCKET
                and sock.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN))
        app = build_text_beta(credentials=credentials('text'), state=Path('/var/lib/classroom-text'),
                              frontend=ROOT / 'site', passwords=PASSWORDS,
                              contract=ROOT / 'openapi.json', build='web-alpha-0.1.0-pr09a')
        server = uvicorn.Server(uvicorn.Config(
            app, workers=1, proxy_headers=False, access_log=False, log_level='critical', server_header=False,
            ws='none', backlog=16, limit_concurrency=16, timeout_graceful_shutdown=20))
        server.run(sockets=[sock])
        require(server.started)


def create(path, data):
    with path.open('xb') as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    directory = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


@contextmanager
def connect(url):
    engine = sa.create_engine(url, hide_parameters=True, echo=False, poolclass=sa.pool.NullPool)
    try:
        yield engine
    finally:
        engine.dispose()


@contextmanager
def operator():
    require(os.geteuid() == 0 and not Path(SOCKET).exists())
    url = sa.URL.create('postgresql+psycopg', database=DB, username='classroom_operator',
                        query={'host': PG, 'port': '55437'})
    with connect(url) as engine, engine.connect() as db:
        with db.begin():
            require(db.scalar(sa.text("""SELECT current_database()='classroom_text'
                AND current_user='classroom_operator' AND session_user=current_user
                AND current_setting('server_version_num')::int BETWEEN 170000 AND 179999
                AND current_setting('log_parameter_max_length')='0'
                AND current_setting('log_parameter_max_length_on_error')='0'
                AND current_setting('log_statement')='none'
                AND pg_try_advisory_lock(hashtextextended('classroom-text-provision',0))""")))
        yield db


def login(db, kind):
    from psycopg import sql

    require(kind in ('bootstrap', 'runtime', 'session', 'verifier', 'period'))
    name = 'classroom_beta_bootstrap' if kind == 'bootstrap' else DB + '_' + kind
    password = secrets.token_urlsafe(48)
    dsn = sa.URL.create('postgresql+psycopg', username=name, password=password, host='127.0.0.1',
                        port=55437, database=DB)
    create(CONF / ('db-' + kind), dsn.render_as_string(hide_password=False).encode())
    verifier = db.connection.driver_connection.pgconn.encrypt_password(
        password.encode(), name.encode(), b'scram-sha-256').decode('ascii')
    stmt = sql.SQL("ALTER ROLE {} LOGIN PASSWORD {}").format(sql.Identifier(name), sql.Literal(verifier))
    with db.connection.driver_connection.cursor() as cursor:
        cursor.execute(stmt)


def migrate():
    """First installation only. No seed data, switch enablement or restore re-entry."""
    from alembic import command
    from alembic.config import Config
    from classroom_web.entrypoints import text_beta_install
    from classroom_web.infrastructure.billing_schema import candidate_ddl, integration_ddl

    require(sha256(PASSWORDS.read_bytes()).hexdigest() == WEAK_DIGEST)
    require(not ISSUED.exists() and not (CONF / 'key-encryption').exists())
    with operator() as db:
        with db.begin():
            require(db.scalar(sa.text("SELECT to_regclass('public.alembic_version') IS NULL")))
            db.exec_driver_sql('REVOKE ALL ON DATABASE classroom_text FROM PUBLIC')
        cfg = Config(str(ROOT / 'web/backend/alembic.ini'))
        cfg.set_main_option('script_location', str(ROOT / 'web/backend/migrations'))
        cfg.attributes['connection'] = db
        command.upgrade(cfg, '0029_admin_seat')
        with db.begin():
            db.exec_driver_sql(candidate_ddl() + integration_ddl(), execution_options={'no_parameters': True})
            require(db.exec_driver_sql('UPDATE public.identity_capacity SET registration_enabled=false WHERE id=1').rowcount == 1)
            text_beta_install.install(db, ROOT / 'tools/pr12c/owner/roles.sql')
            for kind in ('runtime', 'session', 'verifier', 'period'):
                login(db, kind)
            for key in ('encryption', 'commitment', 'cursor'):
                create(CONF / ('key-' + key), secrets.token_bytes(32))
    print('migration=0029_admin_seat access=closed')


def issue():
    from classroom_web.entrypoints.beta_accounts import initialize
    from classroom_web.infrastructure.auth_crypto import Credentials, ListApproval, LocalPasswordPolicy

    folder = credentials('issue')
    crypto = Credentials(encryption_key=(folder / 'key-encryption').read_bytes(),
                         commitment_key=(folder / 'key-commitment').read_bytes())
    approval = json.loads((folder / 'passwords-approval').read_bytes())
    require(approval['sha256'] == WEAK_DIGEST)
    policy = LocalPasswordPolicy(PASSWORDS, ListApproval(WEAK_DIGEST, datetime.fromisoformat(approval['expires_at'])))
    with connect((folder / 'db-bootstrap').read_text()) as engine:
        initialize(engine=engine, crypto=crypto, policy=policy, public_der=(folder / 'delivery.der').read_bytes(),
                   output=ISSUED)


def period():
    folder = credentials('period')
    with connect((folder / 'db-period').read_text()) as engine, engine.begin() as db:
        actor = UUID((folder / 'period-actor').read_text())
        result = db.scalar(sa.text('SELECT billing_api.maintain_period(:actor)'), {'actor': actor})
        require(result['stage'] == 10)


def check_issuance(db):
    info = ISSUED.lstat()
    require(S_ISREG(info.st_mode) and info.st_nlink == 1 and not info.st_mode & 0o077 and 0 < info.st_size < 32768)
    digest = sha256(ISSUED.read_bytes()).digest()
    require(db.scalar(sa.text("""SELECT consumed_at IS NOT NULL AND package_sha256=:digest
        AND recipient_sha256=:recipient FROM identity_control.beta_bootstrap_authorization"""),
        dict(digest=digest, recipient=sha256((CONF / 'delivery.der').read_bytes()).digest())))
    require(db.execute(sa.text('SELECT count(*),count(changed_at) FROM identity_control.beta_issuance')).one() == (11, 0))
    require(db.scalar(sa.text("""SELECT NOT rolcanlogin AND rolpassword IS NULL
        AND NOT has_database_privilege(oid,current_database(),'CONNECT')
        AND NOT EXISTS (SELECT FROM pg_stat_activity WHERE usename='classroom_beta_bootstrap')
        FROM pg_authid WHERE rolname='classroom_beta_bootstrap'""")))
    require(db.scalar(sa.text("""SELECT NOT registration_enabled AND activated_count=10
        AND max_active_users=10 AND identity_api.admission_used(10)=10 AND identity_api.admission_used(30)=11
        FROM public.identity_capacity WHERE id=1""")))
    print('issued=11 changed=0 encrypted_sha256=' + digest.hex())


def seal(db):
    # Commit the login revocation independently of all subsequent checks.
    with db.begin():
        db.exec_driver_sql('ALTER ROLE classroom_beta_bootstrap NOLOGIN PASSWORD NULL')
        db.exec_driver_sql('REVOKE CONNECT ON DATABASE classroom_text FROM classroom_beta_bootstrap')
    # NOLOGIN does not terminate an already connected issuer. Never kill a
    # transaction with an uncertain outcome or try to issue a replacement.
    deadline = time.monotonic() + 10
    while True:
        with db.begin():
            if db.scalar(sa.text("""SELECT NOT EXISTS (SELECT FROM pg_stat_activity
                                    WHERE usename='classroom_beta_bootstrap')""")):
                return
        require(time.monotonic() < deadline)
        time.sleep(.2)


def finish_issuance(db):
    """Complete the committed batch without issuing a new credential or changing the actor."""
    with db.begin():
        check_issuance(db)
        actor = db.execute(sa.text(ACTOR_SQL)).scalar_one()
    path = CONF / 'period-actor'
    expected = str(actor).encode('ascii')
    try:
        info = path.lstat()
    except FileNotFoundError:
        create(path, expected)
        info = path.lstat()
    require(S_ISREG(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o077
            and info.st_nlink == 1 and info.st_size == len(expected) and path.read_bytes() == expected)
    # maintain_period serializes by Shanghai calendar month and returns the
    # existing period if an earlier invocation committed before interruption.
    subprocess.run(['/usr/bin/systemctl', 'start', 'classroom-period.service'], timeout=60, check=True)
    with db.begin():
        require(db.scalar(sa.text("""SELECT EXISTS (
            SELECT FROM billing_control.platform_budgets b JOIN billing_control.audit a
            ON a.action='open_period' AND a.actor_id=:actor
               AND (a.detail->>'period_start')::timestamptz=b.period_start
            WHERE b.stage=10 AND b.period_start<=clock_timestamp() AND clock_timestamp()<b.period_end
        )"""), {'actor': actor}))
    print('period=confirmed stage=10')


def seal_and_verify():
    with operator() as db:
        seal(db)
        finish_issuance(db)


def provision():
    from classroom_web.entrypoints.beta_accounts import install

    require(not ISSUED.exists())
    with operator() as db:
        with db.begin():
            install(db, (CONF / 'delivery.der').read_bytes())
            db.exec_driver_sql('GRANT CONNECT ON DATABASE classroom_text TO classroom_beta_bootstrap')
            login(db, 'bootstrap')
            db.exec_driver_sql("""DO $block$ BEGIN EXECUTE format(
                'ALTER ROLE classroom_beta_bootstrap VALID UNTIL %L', clock_timestamp()+interval '10 minutes');
                END $block$""", execution_options={'no_parameters': True})
        try:
            subprocess.run(['/usr/bin/systemctl', 'start', 'classroom-issue.service'], timeout=150, check=True)
        finally:
            seal(db)
        finish_issuance(db)


def genesis():
    """Only after recording this cluster's empty witness at a separate site."""
    with operator() as db, db.begin():
        check_issuance(db)
        require(not db.scalar(sa.text("SELECT EXISTS(SELECT FROM public.classroom_web_ledger_witness())")))
        db.exec_driver_sql("SELECT public.classroom_web_state_ledger_witness(0, repeat('0',64))")


def admit():
    """External restore and backup evidence must be verified before invoking this operation."""
    from classroom_web.entrypoints.text_beta_install import admit_text
    from tools.pr12c.text.recovery.backup import validate_accounts

    with operator() as db, db.begin():
        validate_accounts(db)
        require(db.scalar(sa.text("""SELECT NOT rolcanlogin AND rolpassword IS NULL FROM pg_authid
                                    WHERE rolname='classroom_beta_bootstrap'""")))
        admit_text(db)


def main():
    os.umask(0o077)
    require(sys.platform == 'linux' and sys.version_info[:2] == (3, 12)
            and not any(k.upper().startswith(('INT3_', 'PG', 'AWS_')) for k in os.environ)
            and len(sys.argv) == 2)
    actions = {'serve': serve, 'issue': issue, 'period': period, 'migrate': migrate,
               'provision': provision, 'seal': seal_and_verify, 'genesis': genesis, 'admit': admit}
    actions[sys.argv[1]]()


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print('Classroom operation refused (' + type(exc).__name__ + ')', file=sys.stderr)
        sys.exit(1)
