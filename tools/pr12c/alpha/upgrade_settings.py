"""PR-12c cloud settings cutover from the deployed GitHub #69 bundle.

Use the new release's Python 3.12 -I -B script with
upgrade|rollback|recover OLD_MANIFEST_SHA256 NEW_MANIFEST_SHA256 BACKUP_SHA256.
After interruption, recover follows the committed database policy. It only
repairs the two known releases' pointers and workers, never the database.
Only the application pointer, release descriptor and cloud policy change.
The HTTP and provider socket units stay up. Never restore a snapshot here.
"""
from hashlib import sha256
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import time
from uuid import uuid4

import psycopg


phase = 'preflight'


def _helpers():
    # Isolated Python deliberately omits the script directory from sys.path.
    # Check the unchanged #69 helper before executing any of it as root.
    path = Path(__file__).resolve(strict=True).with_name('upgrade.py')
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022
            or sha256(path.read_bytes()).hexdigest() !=
            '9e8bc1a51766703df156d516a4e672736ba69358b774e27b60024a36afea2b39'):
        raise RuntimeError('release helper mismatch')
    spec = importlib.util.spec_from_file_location('classroom_upgrade', path)
    helper = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(helper)
    return helper


if __name__ == '__main__':
    try:
        u = _helpers()
    except BaseException:
        sys.exit('Classroom transition incomplete at helper')
else:
    from tools.pr12c.alpha import upgrade as u

require, read, run, replace = u.require, u.read, u.run, u.replace
OLD = u.BASE / 'd9b563a4948b4665a9a085f0bc276de4ef6a7b06'
NEW = u.NEW
FIXED = OLD / 'tools/pr12c/alpha'
TEXT = OLD / 'tools/pr12c/text'
HTTP_SOCKET = u.UNIT.with_name('classroom-text.socket')
RELEASE = u.CONF / 'release'
HTTP = u.UNIT.name
SWEEPER = u.SWEEP + '.service'
ACTIVE = ('classroom-pg.service', HTTP_SOCKET.name, 'nginx.service', u.LISTENER,
          'classroom-backup.timer', u.TIMER)
IDLE = (u.BACKUP_UNIT.name, 'classroom-issue.service', 'classroom-period.service', SWEEPER)


def prop(unit, name):
    return run('systemctl', 'show', unit, '-p', name, '--value')


def snapshot(pin, fresh):
    info = u.BACKUPS.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o700)
    recipient = sha256(read(u.CONF / 'backup.der', 0o600)).hexdigest()
    require(read(u.CONF / 'backup.sha256', 0o600).strip() == recipient.encode())
    matches = []
    for path in u.BACKUPS.glob('text-*.json'):
        manifest = json.loads(read(path, 0o600))
        if manifest['sha256'] == pin:
            matches.append((path.with_suffix('.ctb'), manifest))
    require(len(matches) == 1)
    path, manifest = matches[0]
    require(path.name == manifest['file'] and manifest['recipient_sha256'] == recipient)
    archive = read(path, 0o600)
    require(archive.startswith(b'CSTXBKP2') and len(archive) == manifest['bytes']
            and sha256(archive).hexdigest() == pin)
    if fresh:
        require(0 <= time.time() - path.stat().st_mtime <= 3600)


def static_services():
    # The Nginx symlink and sweep job must keep referring to the immutable
    # #69 tree. The original pin_backup helper checks the separate #67 pin.
    require(u.VHOST.is_symlink() and u.VHOST.readlink() == FIXED / u.NEW_NGINX.name
            and read(u.VHOST.readlink()) == read(u.NEW_NGINX))
    run('nginx', '-t')
    u.pin_backup()
    u.check_cloud()
    sweep = read(FIXED / SWEEPER)
    require(sweep == read(u.OPS / SWEEPER) and read(FIXED / 'sweep.py') == read(u.OPS / 'sweep.py')
            and read(FIXED / HTTP) == read(u.OPS / HTTP))
    u.check_units({
        u.UNIT: read(FIXED / HTTP),
        HTTP_SOCKET: read(TEXT / HTTP_SOCKET.name),
        u.UNIT.with_name(SWEEPER): sweep.replace(bytes(u.CURRENT), bytes(OLD)),
        u.UNIT.with_name(u.TIMER): read(FIXED / u.TIMER),
    })
    require(bytes(FIXED / 'sweep.py') in prop(SWEEPER, 'ExecStart')
            and prop(SWEEPER, 'WorkingDirectory') == bytes(OLD)
            and bytes(u.CURRENT / 'tools/pr12c/alpha/serve.py') in prop(HTTP, 'ExecStart')
            and prop(HTTP, 'WorkingDirectory') == prop(u.CLOUD, 'WorkingDirectory') == bytes(u.CURRENT))
    for unit in ACTIVE:
        require(prop(unit, 'ActiveState') == b'active')
    for unit in IDLE:
        require(prop(unit, 'ActiveState') == b'inactive')
    for unit in (u.TIMER, u.LISTENER):
        require(run('systemctl', 'is-enabled', unit) == b'enabled')
    import grp
    for path, group in ((u.PRIVATE_SOCKET, 'classroom-text'), (Path('/run/classroom-text/http.sock'), 'www-data')):
        info = path.lstat()
        require(stat.S_ISSOCK(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o660
                and info.st_gid == grp.getgrnam(group).gr_gid)


def pointer(path):
    require(u.CURRENT.is_symlink() and u.CURRENT.resolve(strict=True) == path
            and read(RELEASE, 0o600) == read(path / 'release.json'))


def check_workers(*paths, allow_stopped=False):
    for name in (HTTP, u.CLOUD):
        pid = prop(name, 'MainPID')
        if allow_stopped and pid == b'0':
            require(prop(name, 'ActiveState') in (b'inactive', b'failed') and prop(name, 'MainPID') == pid)
            continue
        require(re.fullmatch(rb'[1-9][0-9]*', pid) and int(pid) > 1)
        # /proc/.../cwd points at the directory opened by the running process,
        # independently of the current release symlink and unit template.
        require((Path('/proc') / pid.decode('ascii') / 'cwd').readlink() in paths)
        require(prop(name, 'ActiveState') == b'active' and prop(name, 'MainPID') == pid)


def provider_health():
    # Abort an unknown stream on the Unix listener. No DNS, audio or inference.
    require(run('curl', '-q', '-fsS', '--noproxy', '*', '--unix-socket', str(u.PRIVATE_SOCKET),
                '--max-time', '12', '-H', 'Content-Type: application/json', '--data-binary',
                json.dumps({'stream_id': str(uuid4())}), 'http://localhost/abort') == b'{}')
    require(prop(u.CLOUD, 'ActiveState') == b'active')


def local_get(endpoint, *options):
    return run('curl', '-q', '-fsS', '--noproxy', '*', '--max-time', '6', '--resolve',
               'class.mumao.cc:443:127.0.0.1', *options, 'https://class.mumao.cc' + endpoint)


def health(path):
    pointer(path)
    for _ in range(12):
        require(prop(HTTP, 'ActiveState') != b'failed')
        try:
            require(local_get('/') == read(path / 'site/index.html').strip())
            meta = json.loads(local_get('/api/web/v1/meta'))
            require(meta['schema_revision'] == '0029_admin_seat' and meta['contract_version'] == '0.7.0'
                    and meta['features'] == {'registration': False, 'asr': False, 'ai': False,
                                             'trusted_cache': True, 'cache_recovery': True,
                                             'persistent_recovery': False})
            headers = local_get('/', '-I').lower()
            require(headers.count(b'permissions-policy:') == 1 and b'microphone=(self)' in headers)
            require(u.status_code('http', 80) == b'403' and u.status_code('https', 443) in (b'401', b'403'))
            for name in ('mumao.cc', 'tree.mumao.cc'):
                require(run('curl', '-q', '-sS', '--noproxy', '*', '--max-time', '6', '--resolve',
                            name + ':443:127.0.0.1', '-o', '/dev/null', '-w', '%{http_code} %{ssl_verify_result}',
                            'https://' + name + '/') == b'200 0')
            check_workers(path)
            return
        except subprocess.CalledProcessError:
            time.sleep(.5)
    raise RuntimeError('site not ready')


def database_guard(db):
    require(db.execute("""
        SELECT current_user=session_user AND current_user='classroom_operator'
          AND current_database()='classroom_text' AND inet_server_addr() IS NULL
          AND current_setting('port')='55437' AND NOT pg_is_in_recovery()
          AND current_setting('server_version_num')::int BETWEEN 170000 AND 179999
          AND current_setting('log_statement')='none'
          AND current_setting('log_min_error_statement')='panic'
          AND current_setting('log_parameter_max_length')='0'
          AND current_setting('log_parameter_max_length_on_error')='0'
          AND current_setting('hba_file')='/var/lib/classroom-pg/data/pg_hba.conf'
          AND public.classroom_web_deletion_admission() IS NOT NULL
          AND public.classroom_web_schema_revision()='0029_admin_seat'
          AND NOT public.classroom_web_unsealed_account_append()
          AND (SELECT count(*)=11 AND count(*) FILTER (WHERE role='admin')=1
                  AND count(*) FILTER (WHERE role='student')=10 FROM public.users)
          AND (SELECT count(*)=11 FROM identity_control.beta_issuance)
          AND (SELECT count(*)=1 FROM public.mfa_credentials m JOIN public.users u ON u.id=m.owner_id
               WHERE u.role='admin' AND m.state='active')
          AND (SELECT max_active_users=10 AND activated_count=10 AND NOT registration_enabled
               FROM public.identity_capacity WHERE id=1)
          AND EXISTS (SELECT FROM public.classroom_web_ledger_witness()
                      WHERE generation=0 AND entry_hash=repeat('0',64))
          AND NOT EXISTS (SELECT FROM public.tasks WHERE state IN ('queued','running','unknown','cancel_requested'))
          AND public.classroom_web_trusted_cache_enabled() AND public.classroom_web_cache_history_enabled()
          AND (SELECT count(*)=20 FROM pg_constraint WHERE conname LIKE 'text_only_%' AND convalidated)
          AND has_function_privilege('classroom_text_session','identity_api.trust_current_device(jsonb)','EXECUTE')
          AND has_function_privilege('classroom_text_gateway','billing_api.alpha_manage(jsonb)','EXECUTE')
          AND NOT has_function_privilege('classroom_text_gateway','billing_api.apply_admin(jsonb)','EXECUTE')
          AND has_schema_privilege('classroom_text_gateway','alpha_cloud','USAGE')
          AND NOT has_schema_privilege('classroom_text_gateway','alpha_cloud','CREATE')
          AND has_function_privilege('classroom_text_gateway','alpha_cloud.access(jsonb)','EXECUTE')
          AND NOT has_function_privilege('classroom_text_gateway',
                                        'alpha_cloud.limits(uuid,timestamptz,timestamptz)','EXECUTE')
          AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace='alpha_cloud'::regnamespace
              AND relkind IN ('r','p','v','m') AND (
                has_any_column_privilege('classroom_text_gateway',oid,'SELECT,INSERT,UPDATE,REFERENCES')
                OR has_table_privilege('classroom_text_gateway',oid,'DELETE,TRUNCATE,TRIGGER')))
          AND (SELECT count(*)=2 AND bool_and(kind IN ('ai','asr')) FROM alpha_cloud.credentials)
    """).fetchone() == (True,))


# Compare every credential, configuration receipt and reservation on the
# server. Only booleans cross the DB boundary. Normalize the three fields
# missing in #69, excluding only the intentional legacy_mode toggle.
FINGERPRINTS = """
    SELECT 'credentials' AS relation, kind AS id, sha256(convert_to((
        jsonb_build_object('envelope_version',1,'api_url',CASE kind
            WHEN 'asr' THEN 'wss://dashscope.aliyuncs.com/api-ws/v1/inference'
            ELSE 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions' END)
        || (to_jsonb(c)-'legacy_mode'))::text,'UTF8')) AS digest
      FROM alpha_cloud.credentials c
    UNION ALL
    SELECT 'changes', operation_id::text, sha256(convert_to(to_jsonb(c)::text,'UTF8'))
      FROM alpha_cloud.changes c
    UNION ALL
    SELECT 'requests', operation_id::text, sha256(convert_to(to_jsonb(r)::text,'UTF8'))
      FROM alpha_cloud.requests r
"""
IDLE_SQL = """SELECT NOT EXISTS (SELECT FROM alpha_cloud.requests WHERE state='active'
                                 AND last_seen>clock_timestamp()-interval '90 seconds')"""


def mode_ok(db, path):
    # #69 can be either the untouched v1 installation or a v2 legacy cutback.
    return db.execute("""
        SELECT bool_and(coalesce((to_jsonb(c)->>'legacy_mode')::boolean,true)=%s)
        FROM alpha_cloud.credentials c
    """, (path == OLD,)).fetchone() == (True,)


def lock_cloud(db):
    global phase
    phase = 'cloud-idle'
    db.execute("SET LOCAL lock_timeout='4s'")
    db.execute("SET LOCAL statement_timeout='12s'")
    db.execute('LOCK TABLE alpha_cloud.credentials, alpha_cloud.requests, alpha_cloud.changes IN ACCESS EXCLUSIVE MODE')
    require(db.execute(IDLE_SQL).fetchone() == (True,))


def policy(db, before, target):
    global phase
    lock_cloud(db)
    require(mode_ok(db, before))
    phase = 'cloud-migration'
    db.execute('CREATE TEMP TABLE previous_cloud ON COMMIT DROP AS ' + FINGERPRINTS)
    db.execute("SET LOCAL classroom.alpha_cloud='upgrade'" if target == NEW
               else "SET LOCAL classroom.alpha_cloud='legacy'")
    db.execute(read(u.OPS / 'cloud.sql').decode('utf-8'))
    phase = 'cloud-integrity'
    require(db.execute('WITH present AS (' + FINGERPRINTS + """)
        SELECT NOT EXISTS (
          SELECT FROM pg_temp.previous_cloud a FULL JOIN present b USING (relation,id)
          WHERE a.digest IS DISTINCT FROM b.digest)
    """).fetchone() == (True,))
    require(mode_ok(db, target))
    database_guard(db)


def publish(path, *, recovering=False):
    global phase
    phase = 'publish'
    replace(RELEASE, read(path / 'release.json'))
    replace(u.CURRENT, path)
    pointer(path)
    phase = 'provider-restart'
    provider_failed = False
    try:
        run('systemctl', 'restart', u.CLOUD)
        provider_health()
    except BaseException:
        if not recovering:
            raise
        # The HTTP process can still serve notes and account operations.
        # Try to restore it even when the private worker cannot be started.
        provider_failed = True
    phase = 'http-restart'
    run('systemctl', 'restart', HTTP, timeout=85)
    if provider_failed:
        phase = 'provider-restart'
        raise RuntimeError('private worker unavailable')
    phase = 'health'
    health(path)


def connection():
    return psycopg.connect(host='/run/classroom-pg', port=55437, dbname='classroom_text',
                           user='classroom_operator', autocommit=True, connect_timeout=5)


def maintenance_lock(db):
    result = db.execute("SELECT pg_try_advisory_lock(hashtextextended('classroom-text-provision',0))")
    require(result.fetchone() == (True,))


def committed_release(db):
    # The first deployment can be interrupted before any v2 columns commit.
    # A partial schema or different function body is not a #69 installation.
    columns, = db.execute("""
        SELECT array_agg(attname::text ORDER BY attnum) FROM pg_attribute
        WHERE attrelid='alpha_cloud.credentials'::regclass AND attnum>0 AND NOT attisdropped
    """).fetchone()
    original = ['kind', 'model', 'revision', 'sealed']
    if columns == original:
        target, source = OLD, FIXED
    else:
        require(columns == original + ['api_url', 'envelope_version', 'legacy_mode'])
        legacy, current = db.execute("""
            SELECT count(*) FILTER (WHERE legacy_mode), count(*) FILTER (WHERE NOT legacy_mode)
            FROM alpha_cloud.credentials
        """).fetchone()
        require((legacy, current) in ((2, 0), (0, 2)))
        target, source = (OLD if legacy else NEW), u.OPS
    sql = read(source / 'cloud.sql')
    for name, signature in (('access', 'jsonb'), ('limits', 'uuid,timestamptz,timestamptz')):
        _, body, _ = sql.split(b'$' + name.encode('ascii') + b'$')
        require(db.execute("""
            SELECT prosecdef AND proconfig=ARRAY['search_path=pg_catalog']
                AND sha256(convert_to(prosrc,'UTF8'))=%s
            FROM pg_proc WHERE oid=to_regprocedure(%s)
        """, (sha256(body).digest(), f'alpha_cloud.{name}({signature})')).fetchone() == (True,))
    return target


def recover(db):
    global phase
    # The caller already verified both bundles, snapshot, static units and
    # maintenance lock. No migration, DML or guessing from a partial publish.
    with db.transaction():
        lock_cloud(db)
        phase = 'recover-policy'
        database_guard(db)
        target = committed_release(db)
        phase = 'recover-files'
        require(u.CURRENT.is_symlink() and u.CURRENT.lstat().st_uid == 0
                and u.CURRENT.readlink() in (OLD, NEW)
                and read(RELEASE, 0o600) in (read(OLD / 'release.json'), read(NEW / 'release.json')))
        check_workers(OLD, NEW, allow_stopped=True)
        publish(target, recovering=True)
        phase = 'recover-verify'
        require(db.execute(IDLE_SQL).fetchone() == (True,) and committed_release(db) == target)
    return target


def restore(db, before, target):
    global phase
    phase = 'rollback-policy'
    require(u.CURRENT.is_symlink() and u.CURRENT.resolve(strict=True) in (before, target))
    if not mode_ok(db, before):
        with db.transaction():
            policy(db, target, before)
    try:
        publish(before, recovering=True)
    except BaseException:
        phase = 'rollback-' + phase
        raise
    phase = 'rolled-back'


def transition(db, before, target):
    global phase
    changed = False
    try:
        # Hold only the cloud tables across activation. The socket listeners
        # continue queueing work and normal classroom writes stay independent.
        # Until commit no new settings or paid admissions can reach a worker.
        with db.transaction():
            policy(db, before, target)
            changed = True
            publish(target)
            require(db.execute(IDLE_SQL).fetchone() == (True,))
            phase = 'commit'
    except BaseException:
        if changed:
            print('transition interrupted at ' + phase, flush=True)
            # The transaction has unwound. Verify that it was aborted before
            # switching the workers back. Never overwrite live edits or costs.
            if db.closed:
                phase = 'rollback-reconnect'
                with connection() as replacement:
                    maintenance_lock(replacement)
                    database_guard(replacement)
                    restore(replacement, before, target)
            else:
                restore(db, before, target)
        raise


def main():
    global phase
    os.umask(0o077)
    require(sys.platform == 'linux' and os.geteuid() == 0 and sys.version_info[:2] == (3, 12)
            and sys.flags.isolated and sys.dont_write_bytecode
            and not any(key.upper().startswith('PG') for key in os.environ))
    mode, old_pin, new_pin, backup_pin = sys.argv[1:]
    require(mode in ('upgrade', 'rollback', 'recover') and NEW not in (OLD, u.OLD)
            and all(re.fullmatch('[a-f0-9]{64}', pin) for pin in (old_pin, new_pin, backup_pin)))
    upgrade = mode == 'upgrade'
    phase = 'bundles'
    require(u.validate(OLD, old_pin) == u.validate(NEW, new_pin))
    require(b'content="alpha-beta"' in read(NEW / 'site/index.html'))
    require(read(u.HBA, 0o600, u.HBA.parent.stat().st_uid) == u.RULE + read(TEXT / 'pg_hba.conf'))
    phase = 'snapshot'
    snapshot(backup_pin, upgrade)
    phase = 'guard'
    with connection() as db:
        maintenance_lock(db)
        database_guard(db)
        require(db.execute(IDLE_SQL).fetchone() == (True,))
        u.verify_cache(db)
        phase = 'services'
        static_services()
        if mode == 'recover':
            target = recover(db)
        else:
            before, target = (OLD, NEW) if upgrade else (NEW, OLD)
            pointer(before)
            require(mode_ok(db, before))
            if upgrade:
                phase = 'current-health'
                health(before)
                provider_health()
            transition(db, before, target)
        print('active=' + target.name + ' socket=active database=preserved')


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        sys.exit('Classroom transition incomplete at ' + phase)
