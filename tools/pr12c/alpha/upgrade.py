"""Upgrade the existing private PR-12c site. No first-install or recovery actions.

Takes only the published bundle manifest digests and a pinned encrypted snapshot
digest. Run the reviewed release file with the dedicated Python 3.12 interpreter.
The old application stays online while preparing the new observer. The socket
continues to queue requests during the single HTTP service restart.
"""
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys
import time

import psycopg
from psycopg import sql
from sqlalchemy import URL

BASE = Path('/opt/classroom-text')
CURRENT = BASE / 'current'
OLD = BASE / '34e365d51e059342eb6c5b0251eeba49a2ecd0f2'
OLD_NGINX = BASE / '81e4a40066e79bc0635153edad5911383c845c48/tools/pr12c/text/class.mumao.cc.conf'
NEW = Path(__file__).resolve(strict=True).parents[3]
OPS = NEW / 'tools/pr12c/alpha'
LEGACY = OLD / 'tools/pr12c/text'
CONF = Path('/etc/classroom-text')
CREDENTIAL = CONF / 'db-gateway'
HBA = Path('/var/lib/classroom-pg/data/pg_hba.conf')
UNIT = Path('/etc/systemd/system/classroom-text.service')
VHOST = Path('/etc/nginx/conf.d/classroom-text.conf')
BACKUPS = Path('/var/lib/classroom-backup')
ROLE = 'classroom_text_gateway'
RULE = b'host classroom_text classroom_text_gateway 127.0.0.1/32 scram-sha-256\n'
phase = 'preflight'


def require(ok):
    if not ok:
        raise RuntimeError('upgrade condition not met')


def run(*args, timeout=65):
    return subprocess.check_output(args, timeout=timeout, stderr=subprocess.DEVNULL,
                                   stdin=subprocess.DEVNULL).strip()


def read(path, mode=None, uid=0):
    info = path.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_uid == uid
            and not info.st_mode & 0o022 and (mode is None or stat.S_IMODE(info.st_mode) == mode))
    return path.read_bytes()


def validate(path, expected):
    require(path.parent == BASE and path.resolve(strict=True) == path
            and re.fullmatch('[0-9a-f]{40}', path.name))
    raw = read(path / 'bundle.json')
    require(sha256(raw).hexdigest() == expected)
    bundle = json.loads(raw)
    require(bundle['candidate'] == path.name)
    files = bundle['files']
    seen = set()
    for item in [path, *path.rglob('*')]:
        info = item.lstat()
        require(info.st_uid == 0 and not info.st_mode & 0o022)
        if stat.S_ISDIR(info.st_mode):
            continue
        name = item.relative_to(path).as_posix()
        if name != 'bundle.json':
            require(sha256(read(item)).hexdigest() == files[name])
            seen.add(name)
    require(seen == set(files))
    release = json.loads(read(path / 'release.json'))
    require(release['frontend'] == {k[5:]: v for k, v in files.items() if k.startswith('site/')})
    require(release['build'] == 'web-alpha-0.1.0-pr09a' and files['openapi.json'] == release['contract_sha256'])
    return {name: digest for name, digest in files.items()
            if name.startswith('web/backend/migrations/') or name in ('openapi.json', 'web/backend/requirements.lock')}


def sync(path):
    fd = os.open(path, os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def replace(path, value):
    temp = path.with_name('.classroom-' + secrets.token_hex(12))
    if isinstance(value, Path):
        temp.symlink_to(value)
    else:
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
        with temp.open('xb') as stream:
            stream.write(value)
            stream.flush()
            os.fchown(stream.fileno(), info.st_uid, info.st_gid)
            os.fchmod(stream.fileno(), stat.S_IMODE(info.st_mode))
            os.fsync(stream.fileno())
    os.replace(temp, path)
    sync(path.parent)


def install_reader(db):
    global phase
    phase = 'observer'
    require(not os.path.lexists(CREDENTIAL))
    require(not db.execute("SELECT FROM pg_roles WHERE rolname=%s", (ROLE,)).fetchall())
    password = secrets.token_urlsafe(48)
    dsn = URL.create('postgresql+psycopg', username=ROLE, password=password, host='127.0.0.1',
                     port=55437, database='classroom_text')
    verifier = db.pgconn.encrypt_password(password.encode(), ROLE.encode(), b'scram-sha-256').decode('ascii')
    with db.transaction():
        db.execute(read(OPS / 'gateway.sql').decode('utf-8'))
        db.execute(sql.SQL('ALTER ROLE {} LOGIN PASSWORD {}').format(sql.Identifier(ROLE), sql.Literal(verifier)))
        with CREDENTIAL.open('xb') as stream:
            stream.write(dsn.render_as_string(hide_password=False).encode('ascii'))
            stream.flush()
            os.fsync(stream.fileno())
        sync(CONF)


def reload_hba(db, body):
    replace(HBA, body)
    require(db.execute("SELECT NOT EXISTS(SELECT FROM pg_hba_file_rules WHERE error IS NOT NULL)"
                       " AND pg_reload_conf()").fetchone() == (True,))


def check_reader():
    from sqlalchemy.engine import make_url
    url = make_url(read(CREDENTIAL, 0o600).decode('ascii'))
    require(url.username == ROLE and url.database == 'classroom_text' and url.host == '127.0.0.1'
            and url.port == 55437 and not url.query)
    for _ in range(20):
        try:
            with psycopg.connect(user=ROLE, password=url.password, host=url.host, port=url.port,
                                 dbname=url.database, connect_timeout=3) as db:
                require(db.execute("""SELECT current_user, billing_api.installation_id() IS NOT NULL,
                    has_function_privilege(current_user,'billing_api.read_admin(jsonb)','EXECUTE'),
                    has_function_privilege(current_user,'billing_api.apply_admin(jsonb)','EXECUTE')
                """).fetchone() == (ROLE, True, True, False))
                return
        except psycopg.OperationalError:
            time.sleep(.25)
    raise RuntimeError('reader unavailable')


def health(path):
    def fetch(endpoint):
        return run('curl', '-fsS', '--max-time', '6', '--resolve', 'class.mumao.cc:443:127.0.0.1',
                   'https://class.mumao.cc' + endpoint)
    for _ in range(15):
        time.sleep(.6)
        require(run('systemctl', 'show', UNIT.name, '-p', 'ActiveState', '--value') != b'failed')
        try:
            require(fetch('/') == read(path / 'site/index.html').strip())
            meta = json.loads(fetch('/api/web/v1/meta'))
            require(meta['schema_revision'] == '0029_admin_seat' and meta['contract_version'] == '0.7.0'
                    and meta['features'] == dict.fromkeys(('registration', 'asr', 'ai', 'trusted_cache',
                                                          'cache_recovery', 'persistent_recovery'), False))
            require(run('systemctl', 'is-active', UNIT.name) == b'active')
            return
        except subprocess.CalledProcessError:
            continue
    raise RuntimeError('HTTP not ready')

def switch(path, vhost):
    global phase
    phase = 'config'
    unit = path / 'tools/pr12c' / ('alpha' if path == NEW else 'text') / UNIT.name
    replace(UNIT, read(unit))
    replace(VHOST, vhost)
    run('nginx', '-t')
    run('systemd-analyze', 'verify', str(UNIT), '/etc/systemd/system/classroom-text.socket')
    run('systemctl', 'daemon-reload')
    phase = 'publish'
    replace(CONF / 'release', read(path / 'release.json'))
    replace(CURRENT, path)
    run('systemctl', 'restart', UNIT.name, timeout=85)
    phase = 'readiness'
    health(path)
    run('systemctl', 'reload', 'nginx')
    time.sleep(1)
    health(path)
    headers = run('curl', '-fsSI', '--max-time', '8', '--resolve', 'class.mumao.cc:443:127.0.0.1',
                  'https://class.mumao.cc/').lower()
    require((b'microphone=(self)' if path == NEW else b'microphone=()') in headers)


def main():
    global phase
    os.umask(0o077)
    require(sys.platform == 'linux' and os.geteuid() == 0 and sys.version_info[:2] == (3, 12)
            and not any(key.upper().startswith('PG') for key in os.environ))
    mode, old_pin, new_pin, backup_pin = sys.argv[1:]
    require(mode in ('upgrade', 'rollback') and NEW != OLD
            and all(re.fullmatch('[a-f0-9]{64}', pin) for pin in (old_pin, new_pin, backup_pin)))
    upgrade = mode == 'upgrade'
    before = OLD if upgrade else NEW
    require(CURRENT.is_symlink() and CURRENT.resolve(strict=True) == before)
    require(validate(OLD, old_pin) == validate(NEW, new_pin))
    require(b'content="alpha-beta"' in read(NEW / 'site/index.html'))
    require(read(CONF / 'release', 0o600) == read(before / 'release.json'))
    require(read(UNIT, 0o644) == read((LEGACY if upgrade else OPS) / UNIT.name))
    require(not run('systemctl', 'show', UNIT.name, '-p', 'DropInPaths', '--value'))
    nginx = OPS / 'class.mumao.cc.conf'
    require(VHOST.is_symlink() and VHOST.readlink() == (OLD_NGINX if upgrade else nginx))
    require(read(OLD_NGINX) == read(LEGACY / 'class.mumao.cc.conf'))
    original = read(LEGACY / 'pg_hba.conf')
    require(read(HBA, 0o600, HBA.parent.stat().st_uid) == (original if upgrade else RULE + original))
    for name in ['classroom-pg.service', UNIT.name, 'classroom-text.socket', 'nginx.service']:
        require(run('systemctl', 'is-active', name) == b'active')
    for name in ['classroom-backup.service', 'classroom-issue.service', 'classroom-period.service']:
        require(run('systemctl', 'show', name, '-p', 'ActiveState', '--value') == b'inactive')
    phase = 'snapshot'
    matches = [f for f in BACKUPS.glob('text-*.json') if json.loads(read(f, 0o600))['sha256'] == backup_pin]
    require(len(matches) == 1)
    snapshot = matches[0].with_suffix('.ctb')
    require(sha256(read(snapshot, 0o600)).hexdigest() == backup_pin)
    if upgrade:
        require(0 <= time.time() - snapshot.stat().st_mtime <= 3600)
    phase = 'guard'
    with psycopg.connect(host='/run/classroom-pg', port=55437, dbname='classroom_text',
                         user='classroom_operator', autocommit=True, connect_timeout=5) as db:
        require(db.execute("""SELECT current_setting('log_statement')='none'
          AND current_setting('log_min_error_statement')='panic'
          AND current_setting('log_parameter_max_length')='0'
          AND current_setting('log_parameter_max_length_on_error')='0'
          AND current_setting('hba_file')='/var/lib/classroom-pg/data/pg_hba.conf'
          AND public.classroom_web_deletion_admission() IS NOT NULL
          AND public.classroom_web_schema_revision()='0029_admin_seat'
          AND (SELECT count(*)=11 FROM public.users)
          AND (SELECT count(*)=11 FROM identity_control.beta_issuance)
          AND EXISTS (SELECT FROM public.classroom_web_ledger_witness()
                      WHERE generation=0 AND entry_hash=repeat('0',64))
          AND pg_try_advisory_lock(hashtextextended('classroom-text-provision',0))""").fetchone() == (True,))
        health(before)
        if upgrade:
            install_reader(db)
            publishing = False
            try:
                phase = 'reload-reader'
                reload_hba(db, RULE + original)
                check_reader()
                publishing = True
                switch(NEW, nginx)
            except BaseException:
                print('upgrade interrupted at ' + phase, flush=True)
                phase = 'revert'
                if publishing:
                    switch(OLD, OLD_NGINX)
                reload_hba(db, original)
                db.execute('ALTER ROLE classroom_text_gateway NOLOGIN PASSWORD NULL')
                phase = 'rolled-back'
                raise
        else:
            switch(OLD, OLD_NGINX)
            reload_hba(db, original)
            db.execute('ALTER ROLE classroom_text_gateway NOLOGIN PASSWORD NULL')
        print('active=' + CURRENT.resolve(strict=True).name + ' socket=active database=preserved')


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        sys.exit('Classroom transition incomplete at ' + phase)
