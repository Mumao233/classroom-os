"""Windows VMware only. PostgreSQL is online only during the selected operation."""
from __future__ import annotations

import ctypes
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import sys
from uuid import UUID, uuid4


BASE = Path('C:/j/class-assistant')
HOME = BASE / 'private/pr12b-ledger-v1'
DATA = HOME / 'data'
JOB = Path(__file__).resolve().parents[3]
OUTPUT = JOB / 'output'
BACKEND = JOB / 'web/backend'
BIN = BASE / 'worktrees/web-pr03b-sessions/work/pr03b/toolchains/pg17.11-win64-53b5364a5a04e8ec/runtime/Library/bin'
SITE = BASE / 'worktrees/web-pr04a-storage/work/pr04a/venv/Lib/site-packages'
HOST, PORT = '127.0.0.1', 55438
DATABASE, ADMIN, READER = 'pr12b_budget', 'pr12b_custodian', 'pr12b_audit'
TOOLS = {
    'initdb': '587415066e861200eda2dd283e4dbba6f5ddf5fab9ad898c9e8ee858f269e217',
    'pg_ctl': '2c13b3cf9b131233dd1a4cc12a6003874eff40c252ddfb71aff49503b820a634',
    'postgres': '48e25d1dc7530d91c40694efda8ada1d2de2ac423420a9be76cb6cf5c2b738c3',
    'pg_dump': 'e85f2478d318d4c45957c8eac3ce0bf3bac7e2805a9027344fae0e2e96a12de2',
    'pg_restore': 'a43b32907c1482d4a6085753f56669b53b1bb764417577be1a18fe558d7a999d',
}
CONFIG = """
listen_addresses='127.0.0.1'
port=55438
max_connections=12
shared_buffers='32MB'
fsync=on
synchronous_commit=on
full_page_writes=on
password_encryption='scram-sha-256'
log_statement='none'
log_min_error_statement='panic'
log_parameter_max_length=0
log_parameter_max_length_on_error=0
log_min_messages='warning'
"""
HBA = f"""host all {ADMIN} 127.0.0.1/32 scram-sha-256
host {DATABASE} {READER} 127.0.0.1/32 scram-sha-256
host all all 0.0.0.0/0 reject
host all all ::/0 reject
"""
RECORD = """SELECT billing_api.check_development_history(
    :installation,:source,:requests,:inputs,:outputs,:estimate,:paid)"""
SECRETS = HOME / 'custodian.dpapi'
AUDITOR = HOME / 'auditor.dpapi'
BOOTSTRAP = HOME / 'bootstrap.dpapi'
INTENT = HOME / 'install.dpapi'
INITIALIZED = HOME / 'initialized.dpapi'
CLUSTER = HOME / 'cluster.dpapi'
LOCK = HOME / 'operation.lock'
PENDING = HOME / 'anchor.pending.dpapi'
ANCHOR = HOME / 'anchor.dpapi'
report = {}


def require(valid):
    if not valid:
        raise ValueError('guard failed')


def digest(path):
    return sha256(path.read_bytes()).hexdigest()


def write_once(path, data):
    with path.open('xb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


class Blob(ctypes.Structure):
    _fields_ = [('size', ctypes.c_uint32), ('data', ctypes.c_void_p)]


def dpapi(raw, *, protect):
    """CurrentUser binding. Never enable machine scope or interactive prompts."""
    buf = ctypes.create_string_buffer(raw)
    src, dest = Blob(len(raw), ctypes.addressof(buf)), Blob()
    lib = ctypes.windll.crypt32
    call = lib.CryptProtectData if protect else lib.CryptUnprotectData
    require(call(ctypes.byref(src), None, None, None, None, 1, ctypes.byref(dest)))
    try:
        return ctypes.string_at(dest.data, dest.size)
    finally:
        ctypes.memset(dest.data, 0, dest.size)
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(dest.data))


def publish(source, target):
    # Same private NTFS directory, MOVEFILE_WRITE_THROUGH, no replace/copy.
    require(source.parent == target.parent == HOME)
    if not ctypes.windll.kernel32.MoveFileExW(str(source), str(target), 8):
        raise ctypes.WinError()


def save(path, data):
    temp = HOME / (uuid4().hex + '.pending')
    write_once(temp, dpapi(json.dumps(data, sort_keys=True).encode(), protect=True))
    require(load(temp) == data)
    publish(temp, path)
    require(load(path) == data)


def load(path):
    require(path.resolve(strict=True) == path and path.stat().st_nlink == 1)
    return json.loads(dpapi(path.read_bytes(), protect=False))


def run(tool, *args, password=None):
    env = {k: os.environ[k] for k in ('SystemRoot', 'TEMP', 'TMP')}
    env.update(WINDIR=env['SystemRoot'], COMSPEC=env['SystemRoot'] + r'\System32\cmd.exe')
    env['PATH'] = str(BIN) + ';' + os.environ['SystemRoot'] + r'\System32'
    if password is not None:
        # libpq child only. Never set the parent environment, command line or a passfile.
        env.update(PGPASSWORD=password, PGREQUIREAUTH='scram-sha-256', PGSSLMODE='disable',
                   PGGSSENCMODE='disable', PGCONNECT_TIMEOUT='5')
    # A Windows postmaster can inherit pg_ctl's output pipe and keep
    # communicate() waiting for EOF after pg_ctl already reported success.
    result = subprocess.run([str(BIN / (tool + '.exe')), *map(str, args)], cwd=HOME, env=env,
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.STDOUT,
                            timeout=180, creationflags=subprocess.CREATE_NO_WINDOW)
    if result.returncode:
        report.update(tool=tool, tool_exit=result.returncode)
        raise RuntimeError('private PostgreSQL operation failed')


def checked_item(item):
    require(set(item) == {'requests', 'inputs', 'outputs', 'estimate', 'paid', 'source'}
            and re.fullmatch('[0-9a-f]{64}', item['source']) and item['source'] != '0' * 64
            and all(type(item[k]) is int and 0 <= item[k] < 2**63 for k in item if k != 'source')
            and item['requests'] > 0 and item['paid'] == 0 and item['estimate'] > 0
            and item['estimate'] == item['inputs'] * 6 + (item['outputs'] * 9 + 1) // 2)
    return item


def schema_manifest():
    return {f.relative_to(BACKEND).as_posix(): digest(f) for f in BACKEND.rglob('*') if f.is_file()}


def preflight(action, *, allocated=False):
    require(action in ('install', 'resume', 'audit', 'backup', 'restorecheck'))
    require(os.name == 'nt' and sys.version_info[:2] == (3, 12) and sys.flags.isolated)
    require(JOB.parent == BASE / 'worktrees' and re.fullmatch('ledger-[0-9a-f]{16}', JOB.name))
    require(digest(JOB / 'source.zip') == sys.argv[2] and HOME.resolve() == HOME and not HOME.is_symlink())
    require(not any(name.upper().startswith('PG') for name in os.environ))
    # A non-interactive Tools session may lack a loaded user profile. Refuse
    # before allocating a persistent directory if CurrentUser DPAPI is absent.
    sample = secrets.token_bytes(32)
    require(dpapi(dpapi(sample, protect=True), protect=False) == sample)
    require(psycopg.pq.version() >= 160000)
    for tool, expected in TOOLS.items():
        require(digest(BIN / (tool + '.exe')) == expected)
    with socket.socket() as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        probe.bind((HOST, PORT))
    if action == 'install':
        require(HOME.exists() == allocated and (JOB / 'aggregate.json').is_file())
        checked_item(json.loads((JOB / 'aggregate.json').read_bytes()))
    else:
        require(DATA.resolve(strict=True) == DATA and not (DATA / 'postmaster.pid').exists())
    # Resolve imports once before allocating any permanent state.
    require(sa.__version__.startswith('2.') and psycopg.__version__.startswith('3.'))


def credentials(role, password, dbname):
    return dict(host=HOST, port=PORT, dbname=dbname, user=role, password=password, connect_timeout=5,
                sslmode='disable', gssencmode='disable', require_auth='scram-sha-256')


def connect(role, password, dbname=DATABASE, *, autocommit=False):
    return psycopg.connect(**credentials(role, password, dbname), autocommit=autocommit)


def cluster_id(connection):
    directory, listen, port, version, system = connection.execute("""
        SELECT current_setting('data_directory'),current_setting('listen_addresses'),
            current_setting('port'),current_setting('server_version_num'),system_identifier::text
        FROM pg_control_system()""").fetchone()
    require(Path(directory).resolve(strict=True) == DATA and listen == HOST and int(port) == PORT
            and 170000 <= int(version) < 180000)
    return system


def initialize_cluster():
    require(list(HOME.iterdir()) == [LOCK])
    item = checked_item(json.loads((JOB / 'aggregate.json').read_bytes()))
    save(INTENT, dict(source=sys.argv[2], item=item, schema=schema_manifest()))
    # Persist and verify all three credentials before initializing PostgreSQL.
    # The transient initdb file is not the recovery copy.
    bootstrap = secrets.token_urlsafe(36)
    save(BOOTSTRAP, bootstrap)
    save(SECRETS, secrets.token_urlsafe(36))
    save(AUDITOR, secrets.token_urlsafe(36))
    temp = HOME / 'first-use'
    stream = temp.open('xb')
    try:
        with stream:
            stream.write(bootstrap.encode() + b'\n')
        run('initdb', '-D', DATA, '-U', ADMIN, '--encoding=UTF8', '--locale=C',
            '--data-checksums', '--auth=scram-sha-256', f'--pwfile={temp}')
    finally:
        temp.unlink()
    save(INITIALIZED, {name: digest(DATA / name) for name in ('postgresql.conf', 'pg_hba.conf')})


def finish_configuration():
    # Only complete a known successful initdb. Never rewrite a provisioned
    # cluster, an unrecognized file or an already-running instance.
    require(DATA.resolve(strict=True) == DATA and not (DATA / 'postmaster.pid').exists())
    require(not ANCHOR.exists() and not PENDING.exists() and not (HOME / 'first-use').exists())
    originals = load(INITIALIZED)
    for name, text in [('postgresql.conf', CONFIG), ('pg_hba.conf', HBA)]:
        path = DATA / name
        require(path.resolve(strict=True) == path and path.stat().st_nlink == 1)
        if path.read_bytes() != text.encode():
            require(digest(path) == originals[name])
            temp = DATA / (uuid4().hex + '.pending')
            write_once(temp, text.encode())
            temp.replace(path)


def verify_config():
    require(DATA.resolve(strict=True) == DATA and not (DATA / 'postmaster.pid').exists())
    require((DATA / 'PG_VERSION').read_text().strip() == '17')
    for file, approved in [('postgresql.conf', CONFIG), ('pg_hba.conf', HBA)]:
        path = DATA / file
        require(path.resolve(strict=True) == path and path.read_bytes() == approved.encode())
    auto = DATA / 'postgresql.auto.conf'
    require(auto.resolve(strict=True) == auto)
    require(all(not line.strip() or line.lstrip().startswith('#') for line in auto.read_text().splitlines()))


def rotate_password(admin):
    with connect(ADMIN, load(BOOTSTRAP), 'postgres', autocommit=True) as conn:
        system = cluster_id(conn)
        if not CLUSTER.exists():
            save(CLUSTER, system)
        require(load(CLUSTER) == system)
        require(conn.execute('SELECT rolname FROM pg_roles WHERE rolcanlogin').fetchall() == [(ADMIN,)])
        # CREATE DATABASE cannot share the password transaction. Reuse only
        # this cluster's empty database if that statement already succeeded.
        if conn.execute('SELECT 1 FROM pg_database WHERE datname=%s', (DATABASE,)).fetchone() is None:
            conn.execute(f'CREATE DATABASE {DATABASE} TEMPLATE template0')
        with connect(ADMIN, load(BOOTSTRAP)) as fresh:
            require(cluster_id(fresh) == system and fresh.execute("""
                SELECT pg_get_userbyid(datdba)=current_user AND NOT EXISTS (
                    SELECT FROM pg_namespace WHERE left(nspname,3)<>'pg_'
                      AND nspname NOT IN ('public','information_schema'))
                    AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace='public'::regnamespace)
                FROM pg_database WHERE datname=current_database()""").fetchone()[0])

        def verifier(role, password):
            return sql.Literal(conn.pgconn.encrypt_password(password.encode(), role.encode(),
                                                            b'scram-sha-256').decode('ascii'))

        with conn.transaction():
            conn.execute(sql.SQL(f'ALTER ROLE {ADMIN} PASSWORD {{}}').format(verifier(ADMIN, admin)))
            conn.execute(sql.SQL(f'CREATE ROLE {READER} LOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS NOCREATEDB '
                                 'NOCREATEROLE NOREPLICATION CONNECTION LIMIT 1 PASSWORD {}')
                         .format(verifier(READER, load(AUDITOR))))
            conn.execute(f'ALTER ROLE {READER} SET default_transaction_read_only=on')
            conn.execute(f'REVOKE ALL ON DATABASE {DATABASE} FROM PUBLIC')
            conn.execute(f'GRANT CONNECT ON DATABASE {DATABASE} TO {READER}')


def provision(admin):
    if BOOTSTRAP.exists():
        require(not PENDING.exists() and not ANCHOR.exists())
        if CLUSTER.exists():
            # A disconnect during COMMIT may have left the new password live.
            try:
                probe = connect(ADMIN, admin, 'postgres')
            except psycopg.OperationalError:
                rotate_password(admin)
            else:
                with probe:
                    require(cluster_id(probe) == load(CLUSTER))
        else:
            rotate_password(admin)
    system = load(CLUSTER)
    with connect(ADMIN, admin) as conn:
        conn.execute('SET TRANSACTION READ ONLY')
        require(cluster_id(conn) == system and conn.execute("""
            SELECT rolcanlogin AND NOT (rolinherit OR rolsuper OR rolbypassrls OR rolcreatedb
                OR rolcreaterole OR rolreplication) AND rolconnlimit=1
                AND 'default_transaction_read_only=on'=ANY(rolconfig)
            FROM pg_roles WHERE rolname=%s""", (READER,)).fetchone()[0])
    if BOOTSTRAP.exists():
        BOOTSTRAP.unlink()
    report['rotation_verified'] = True
    return system


def install(item):
    admin = load(SECRETS)
    system = provision(admin)
    with connect(ADMIN, admin) as conn:
        conn.execute('SET TRANSACTION READ ONLY')
        require(cluster_id(conn) == system)
        prepared, empty = conn.execute("""
            SELECT EXISTS (SELECT FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
                           WHERE n.nspname='billing_api' AND p.proname='installation_id' AND p.pronargs=0),
                   NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                           WHERE n.nspname IN ('billing_control','billing_api')
                             AND c.relname IN ('development_budget','development_history'))""").fetchone()
        if PENDING.exists():
            anchor = load(PENDING)
            require(prepared and anchor['system'] == system and anchor['item'] == item)
            installation, status = conn.execute("""
                SELECT billing_api.installation_id()::text, pg_xact_status(%s::xid8)""",
                (anchor['xid'],)).fetchone()
            require(installation == anchor['installation'])
            if status == 'committed':
                require(not empty)
                return anchor
            require(status == 'aborted' and empty and re.fullmatch('[0-9]+', anchor['xid']))
            publish(PENDING, HOME / ('aborted-' + anchor['xid'] + '.dpapi'))
        require(empty)
    engine = sa.create_engine('postgresql+psycopg://', creator=lambda: connect(ADMIN, admin),
                              poolclass=sa.pool.NullPool, echo=False, hide_parameters=True)
    try:
        def execute_asset(db, name):
            file = BACKEND / 'classroom_web/infrastructure' / (name + '.sql')
            db.exec_driver_sql(file.read_text('utf8'), execution_options={'no_parameters': True})

        if not prepared:
            report['phase'] = 'migration'
            cfg = Config(str(BACKEND / 'alembic.ini'))
            with engine.connect() as db:
                cfg.attributes['connection'] = db
                command.upgrade(cfg, 'head')
            report['phase'] = 'billing'
            with engine.begin() as db:
                execute_asset(db, 'billing_schema')
                execute_asset(db, 'billing_integration')
        with engine.begin() as db:
            report['phase'] = 'history'
            execute_asset(db, 'development_budget')
            execute_asset(db, 'development_history')
            report['phase'] = 'record'
            installation = db.scalar(sa.text('SELECT billing_api.installation_id()'))
            require(installation.version == 4)
            args = dict(installation=installation, **item)
            require(db.scalar(sa.text(RECORD), args) is True)
            require(db.scalar(sa.text(RECORD), args) is False)
            db.exec_driver_sql(f'GRANT USAGE ON SCHEMA billing_api TO {READER}')
            db.exec_driver_sql(f'GRANT SELECT ON billing_api.development_history TO {READER}')
            # Commit only after a recoverable, exclusive copy exists. A resume
            # must prove the fate of this exact transaction before proceeding.
            anchor = dict(system=system, installation=str(installation), item=item,
                          xid=db.scalar(sa.text('SELECT pg_current_xact_id()::text')))
            save(PENDING, anchor)
            report.update(phase='commit', installation_id=str(installation))
        return anchor
    finally:
        engine.dispose()


def read_summary(conn, anchor):
    require(conn.execute('SHOW transaction_read_only').fetchone()[0] == 'on')
    require(conn.execute("""SELECT current_user=%s AND NOT has_schema_privilege(
              current_user,'billing_control','USAGE') AND NOT has_table_privilege(
              current_user,'billing_api.development_history','UPDATE') AND
              NOT has_function_privilege(current_user,
              'billing_api.check_development_history(uuid,text,bigint,bigint,bigint,bigint,bigint)','EXECUTE')
             """, (READER,)).fetchone()[0])
    rows = conn.execute("""SELECT installation::text,source_sha256,requests,input_tokens,output_tokens,
            estimated_microyuan,net_microyuan,unresolved_microyuan,total_microyuan,pause_microyuan,
            observed_floor_microyuan,available_microyuan,coverage_complete,approval_present,billing_enabled,
            recorded_at FROM billing_api.development_history""").fetchall()
    item = anchor['item']
    require(len(rows) == 1 and rows[0][:-1] == (
        anchor['installation'], item['source'], item['requests'], item['inputs'], item['outputs'],
        item['estimate'], item['paid'], None, 100_000_000, 80_000_000, item['estimate'],
        None, False, False, False))
    return dict(installation_id=anchor['installation'], source_sha256=item['source'],
                requests=item['requests'], input_tokens=item['inputs'], output_tokens=item['outputs'],
                estimate_microyuan=item['estimate'], net_microyuan=item['paid'],
                verified_floor_microyuan=item['estimate'], recorded_at=rows[0][-1].isoformat(),
                total_microyuan=100_000_000, pause_microyuan=80_000_000, unresolved_microyuan=None,
                available_microyuan=None, coverage_complete=False, approval_present=False, billing_enabled=False)


def verify_closed(conn, anchor):
    require(cluster_id(conn) == anchor['system'])
    require(conn.execute("""SELECT billing_api.installation_id()::text=%s
        AND NOT EXISTS (SELECT FROM public.users) AND NOT EXISTS (SELECT FROM public.tasks)
        AND NOT EXISTS (SELECT FROM public.quota_reservations)
        AND NOT EXISTS (SELECT FROM billing_control.exposures)
        AND NOT EXISTS (SELECT FROM public.billing_permits)
        AND (SELECT count(*) FROM pg_roles WHERE rolcanlogin)=2
        AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=(SELECT oid FROM pg_roles WHERE rolname=%s))
        AND (SELECT count(*) FROM pg_constraint WHERE contype='c' AND convalidated AND
             conname IN ('history_no_charges','history_no_permit','history_no_users','history_no_tasks',
                         'history_no_approval','history_no_switch','history_no_registration'))=7
        AND (SELECT count(*) FROM pg_trigger WHERE tgenabled='O'
             AND tgname IN ('frozen_history','frozen_budget'))=2
        """, (anchor['installation'], READER)).fetchone()[0])


def backup(admin, anchor, summary, restore):
    path = OUTPUT / 'ledger.dump'
    args = ['-h', HOST, '-p', PORT, '-U', ADMIN, '-w']
    report['phase'] = 'backup'
    require(not path.exists())
    run('pg_dump', *args, '--format=custom', '--no-tablespaces', '--file', path, DATABASE, password=admin)
    require(path.read_bytes().startswith(b'PGDMP'))
    report['backup_sha256'] = digest(path)
    if not restore:
        return
    report['phase'] = 'restore'
    name = 'verify_' + uuid4().hex
    with connect(ADMIN, admin, 'postgres', autocommit=True) as ctl:
        require(cluster_id(ctl) == anchor['system'])
        ctl.execute(f'CREATE DATABASE {name} TEMPLATE template0')
        ctl.execute(f'REVOKE ALL ON DATABASE {name} FROM PUBLIC')
        # HBA permits only the custodian in this disposable restore target.
        run('pg_restore', *args, '--exit-on-error', '--single-transaction', '--dbname', name, path,
            password=admin)
        with connect(ADMIN, admin, name) as restored:
            restored.execute('SET TRANSACTION READ ONLY')
            verify_closed(restored, anchor)
            restored.execute(f'SET LOCAL ROLE {READER}')
            require(read_summary(restored, anchor) == summary)
        require(digest(path) == report['backup_sha256'] and re.fullmatch(r'verify_[0-9a-f]{32}', name))
        ctl.execute(f'DROP DATABASE {name}')
    report['restore_verified'] = True


def operate(action):
    report['phase'] = 'identity'
    anchor = None
    installing = action in ('install', 'resume')
    if installing:
        if action == 'install':
            require(sys.argv[3] == 'id=')
            report['phase'] = 'initdb'
            initialize_cluster()
        intent = load(INTENT)
        if action == 'resume':
            require(re.fullmatch('source=[0-9a-f]{64}', sys.argv[3]) and
                    sys.argv[3] == 'source=' + intent['source'])
        else:
            require(intent['source'] == sys.argv[2])
        require(intent['schema'] == schema_manifest())
        item = checked_item(intent['item'])
        report['install_source_sha256'] = intent['source']
        if ANCHOR.exists():
            # The confirmation may have landed just before losing the receipt.
            require(action == 'resume' and not PENDING.exists() and not BOOTSTRAP.exists())
            anchor = load(ANCHOR)
            require(anchor['item'] == item and anchor['system'] == load(CLUSTER))
    else:
        expected = sys.argv[3].removeprefix('id=')
        require(not PENDING.exists() and not BOOTSTRAP.exists())
        anchor = load(ANCHOR)
        require(anchor['installation'] == expected and UUID(expected).version == 4)
    report['phase'] = 'configuration'
    if installing and BOOTSTRAP.exists() and not CLUSTER.exists():
        finish_configuration()
    verify_config()
    report['phase'] = 'start'
    run('pg_ctl', '-D', DATA, '-l', HOME / 'private-postgres.log', '-w', '-t', '40', 'start')
    try:
        if anchor is None:
            report['phase'] = 'provision'
            anchor = install(item)
        require(UUID(anchor['installation']).version == 4)
        report.update(phase='audit', installation_id=anchor['installation'])
        with connect(READER, load(AUDITOR)) as conn:
            summary = read_summary(conn, anchor)
        report.update(summary=summary, audit_read_only=True)
        if action != 'audit':
            admin = load(SECRETS)
            with connect(ADMIN, admin) as conn:
                conn.execute('SET TRANSACTION READ ONLY')
                verify_closed(conn, anchor)
                if installing and PENDING.exists():
                    require(conn.execute('SELECT pg_xact_status(%s::xid8)',
                                         (anchor['xid'],)).fetchone()[0] == 'committed')
            if installing:
                report['phase'] = 'confirm'
                if PENDING.exists():
                    require(load(PENDING) == anchor)
                    publish(PENDING, ANCHOR)
                require(load(ANCHOR) == anchor)
                report['anchor_confirmed'] = True
            if action in ('backup', 'restorecheck'):
                backup(admin, anchor, summary, action == 'restorecheck')
    finally:
        # Never run this branch after a start timeout or on an existing cluster.
        run('pg_ctl', '-D', DATA, '-m', 'fast', '-w', '-t', '40', 'stop')
        require(not (DATA / 'postmaster.pid').exists())
        report['stopped'] = True
    report['phase'] = 'complete'


if __name__ == '__main__':
    report.update(phase='imports', passed=False, action=sys.argv[1], source_sha256=sys.argv[2])
    try:
        sys.path.append(str(SITE))
        import psycopg
        from psycopg import sql
        import sqlalchemy as sa
        from alembic import command
        from alembic.config import Config

        report['phase'] = 'preflight'
        if sys.argv[1] == 'preflight':
            preflight(sys.argv[3])
            sys.exit(0)
        action = sys.argv[1]
        preflight(action, allocated=True)
        import msvcrt

        # Serialize the check, startup, confirmation and shutdown together.
        # A process exit closes the handle even if the receipt was lost.
        require(LOCK.resolve() == LOCK)
        with LOCK.open('x+b' if action == 'install' else 'a+b') as lock:
            require(LOCK.stat().st_nlink == 1)
            lock.seek(0)
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            operate(action)
        report['passed'] = True
    except Exception as exc:
        # No connection strings, source rows, SQL, command lines, private paths,
        # stdout/stderr from a subprocess, or exception messages enter evidence.
        report.update(error=type(exc).__name__, sqlstate=getattr(getattr(exc, 'orig', exc), 'sqlstate', None))
        trace = exc.__traceback__
        while trace:
            if trace.tb_frame.f_code.co_filename == __file__ and trace.tb_frame.f_code.co_name != 'require':
                report['line'] = trace.tb_lineno
            trace = trace.tb_next
    write_once(OUTPUT / 'result.json', json.dumps(report, indent=2).encode())
    print(json.dumps(report))
    sys.exit(0 if report['passed'] else 1)
