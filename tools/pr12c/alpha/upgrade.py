"""Upgrade the existing private PR-12c site. No first-install or recovery actions.

Takes only the published bundle manifest digests and a pinned encrypted snapshot
digest. Run the reviewed release file with the dedicated Python 3.12 interpreter.
The existing virtual host and socket stay
in place. Only the HTTP process restarts. Both directions keep all user rows.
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

BASE = Path('/opt/classroom-text')
CURRENT = BASE / 'current'
OLD = BASE / '4e21e7fd4b4cf696354da9b82af3167a926fbfd1'
ORIGINAL = BASE / 'facf63c661797554da19e7db725f1a17b6471f92'
NEW = Path(__file__).resolve(strict=True).parents[3]
OPS = NEW / 'tools/pr12c/alpha'
LEGACY = OLD / 'tools/pr12c/alpha'
OLD_NGINX = ORIGINAL / 'tools/pr12c/alpha/class.mumao.cc.conf'
CONF = Path('/etc/classroom-text')
CACHE = CONF / 'key-cache'
SWEEP = 'classroom-cache-sweep'
TIMER = SWEEP + '.timer'
HBA = Path('/var/lib/classroom-pg/data/pg_hba.conf')
UNIT = Path('/etc/systemd/system/classroom-text.service')
BACKUP_UNIT = UNIT.with_name('classroom-backup.service')
BACKUP_TEMPLATE = Path('tools/pr12c/text/recovery') / BACKUP_UNIT.name
VHOST = Path('/etc/nginx/conf.d/classroom-text.conf')
BACKUPS = Path('/var/lib/classroom-backup')
RULE = b'host classroom_text classroom_text_gateway 127.0.0.1/32 scram-sha-256\n'
phase = 'preflight'

# Recovery is still disabled here, so the normal history sweep cannot run.
# Use its deduplicated day-180 notice even when the last pending report was 0.
RETIRE_OVERDUE = """
    WITH retired AS (
        UPDATE public.cache_keys SET wrapped_dek=NULL,destroyed_at=clock_timestamp()
        WHERE destroyed_at IS NULL AND destroy_at<=statement_timestamp()
        RETURNING owner_id,id,purpose,resolved_at
    )
    SELECT count(*)=count(public.int7b_cache_notice(owner_id,id,180))
    FROM retired WHERE purpose='draft' AND resolved_at IS NULL
"""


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


def fixed_backup(template, release):
    # The app symlink can move back after cache envelopes have been issued.
    marker = b'/opt/classroom-text/current'
    require(template.count(marker) == 2 and re.fullmatch('[0-9a-f]{40}', release))
    return template.replace(marker, b'/opt/classroom-text/' + release.encode('ascii'))


def pin_backup():
    global phase
    phase = 'backup-unit'
    original = read(OLD / BACKUP_TEMPLATE)
    require(original == read(NEW / BACKUP_TEMPLATE))
    pinned = fixed_backup(original, OLD.name)
    installed = read(BACKUP_UNIT, 0o644)
    require(installed == pinned and read(OLD / 'tools/pr12c/text/recovery/backup.py') ==
            read(NEW / 'tools/pr12c/text/recovery/backup.py'))

    def prop(name):
        return run('systemctl', 'show', BACKUP_UNIT.name, '-p', name, '--value')

    def check_unit():
        require(prop('FragmentPath') == bytes(BACKUP_UNIT) and not prop('DropInPaths')
                and prop('ActiveState') == b'inactive')

    check_unit()
    require(read(BACKUP_UNIT, 0o644) == pinned and prop('NeedDaemonReload') == b'no'
            and prop('WorkingDirectory') == bytes(OLD)
            and bytes(OLD / 'tools/pr12c/text/recovery/backup.py') in prop('ExecStart')
            and run('systemctl', 'is-active', 'classroom-backup.timer') == b'active')


def sweep_files():
    service = UNIT.with_name(SWEEP + '.service')
    template = read(OPS / service.name)
    marker = bytes(CURRENT)
    require(marker + b'/tools/pr12c/alpha/sweep.py' in template)
    return {service: template.replace(marker, bytes(NEW)), UNIT.with_name(TIMER): read(OPS / TIMER)}


def check_sweep():
    for path, payload in sweep_files().items():
        require(read(path, 0o644) == payload)
        require(run('systemctl', 'show', path.name, '-p', 'FragmentPath', '--value') == bytes(path))
        require(not run('systemctl', 'show', path.name, '-p', 'DropInPaths', '--value'))
        require(run('systemctl', 'show', path.name, '-p', 'NeedDaemonReload', '--value') == b'no')
    require(bytes(NEW / 'tools/pr12c/alpha/sweep.py') in
            run('systemctl', 'show', SWEEP + '.service', '-p', 'ExecStart', '--value'))


def install_sweep():
    global phase
    phase = 'prepare-sweep'
    files = sweep_files()
    for path, payload in files.items():
        require(not run('systemctl', 'show', path.name, '-p', 'DropInPaths', '--value'))
        if os.path.lexists(path):
            require(read(path, 0o644) == payload)
        else:
            require(run('systemctl', 'show', path.name, '-p', 'LoadState', '--value') == b'not-found')
        require(run('systemctl', 'show', path.name, '-p', 'ActiveState', '--value') == b'inactive')
    for path, payload in files.items():
        if not os.path.lexists(path):
            temp = path.with_name('.classroom-' + secrets.token_hex(12))
            with temp.open('xb') as stream:
                stream.write(payload)
                stream.flush()
                os.fchmod(stream.fileno(), 0o644)
                os.fsync(stream.fileno())
            os.link(temp, path)
            temp.unlink()
            sync(path.parent)
    run('systemd-analyze', 'verify', *(str(path) for path in files))
    run('systemctl', 'daemon-reload')
    check_sweep()


def start_timer():
    global phase
    phase = 'activate-sweep'
    run('systemctl', 'enable', '--now', TIMER)
    require(run('systemctl', 'is-enabled', TIMER) == b'enabled'
            and run('systemctl', 'is-active', TIMER) == b'active')


def stop_timer():
    # A running job cannot reach any key with the provision lock held.
    check_sweep()
    run('systemctl', 'disable', '--now', TIMER)
    require(run('systemctl', 'show', TIMER, '-p', 'ActiveState', '--value') == b'inactive')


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
                                                          'cache_recovery', 'persistent_recovery'), False)
                    | {'trusted_cache': True, 'cache_recovery': path == NEW})
            require(run('systemctl', 'is-active', UNIT.name) == b'active')
            return
        except subprocess.CalledProcessError:
            continue
    raise RuntimeError('HTTP not ready')


def verify_cache(db):
    key = read(CACHE, 0o600)
    require(len(key) == 32 and any(key) and all(
        read(CONF / name, 0o600) != key for name in ('key-encryption', 'key-commitment', 'key-cursor')))
    version = sha256(b'classroom-alpha-cache-v1\x00' + key).hexdigest()
    require(db.execute('SELECT public.classroom_web_cache_keks_available(%s::text[])',
                       ([version],)).fetchone() == (True,))


def policy(db, upgrade):
    global phase
    phase = 'permissions'
    with db.transaction():
        db.execute("SET LOCAL lock_timeout = '4s'")
        db.execute("SET LOCAL statement_timeout = '10s'")
        if upgrade:
            # No key from an unknown device, a previous restore or an expired
            # deployment may be made recoverable at initial cutover.
            require(db.execute("""SELECT NOT EXISTS (
                SELECT FROM public.cache_keys k WHERE k.destroyed_at IS NULL AND (
                    k.purpose NOT IN ('draft','learning')
                    OR NOT EXISTS (SELECT FROM public.auth_sessions s
                         WHERE (s.owner_id,s.device_id)=(k.owner_id,k.device_id)))
            )""").fetchone() == (True,))
            # A rollback can outlast a deadline with the timer inactive.
            # Retire only envelopes already due, preserving their audit rows.
            require(db.execute(RETIRE_OVERDUE).fetchone() == (True,))
            db.execute("SET LOCAL classroom.offline = 'history'")
        else:
            db.execute("SET LOCAL classroom.offline = 'history-rollback'")
        db.execute(read(OPS / 'offline.sql').decode('utf-8'))
        require(db.execute("""SELECT public.classroom_web_trusted_cache_enabled(),
            public.classroom_web_cache_history_enabled(), to_regprocedure('billing_api.alpha_manage(jsonb)') IS NOT NULL,
            has_function_privilege('classroom_text_gateway','billing_api.apply_admin(jsonb)','EXECUTE'),
            has_function_privilege('classroom_text_session','identity_api.trust_current_device(jsonb)','EXECUTE'),
            count(*) FROM pg_constraint WHERE conname LIKE 'text_only_%' AND convalidated
        """).fetchone() == (True, upgrade, True, False, True, 20))


def switch(path):
    global phase
    phase = 'config'
    replace(UNIT, read((OPS if path == NEW else LEGACY) / UNIT.name))
    run('systemd-analyze', 'verify', str(UNIT), '/etc/systemd/system/classroom-text.socket')
    run('systemctl', 'daemon-reload')
    phase = 'publish'
    replace(CONF / 'release', read(path / 'release.json'))
    replace(CURRENT, path)
    run('systemctl', 'restart', UNIT.name, timeout=85)
    phase = 'readiness'
    health(path)
    headers = run('curl', '-fsSI', '--max-time', '8', '--resolve', 'class.mumao.cc:443:127.0.0.1',
                  'https://class.mumao.cc/').lower()
    require(headers.count(b'permissions-policy:') == 1 and b'microphone=(self)' in headers)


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
    require(VHOST.is_symlink() and VHOST.readlink() == OLD_NGINX)
    require(read(OLD_NGINX) == read(nginx))
    original = read(OLD / 'tools/pr12c/text/pg_hba.conf')
    require(read(HBA, 0o600, HBA.parent.stat().st_uid) == RULE + original)
    for name in ['classroom-pg.service', UNIT.name, 'classroom-text.socket', 'nginx.service']:
        if name != UNIT.name or upgrade:
            require(run('systemctl', 'is-active', name) == b'active')
    for name in ['classroom-backup.service', 'classroom-issue.service', 'classroom-period.service']:
        require(run('systemctl', 'show', name, '-p', 'ActiveState', '--value') == b'inactive')
    phase = 'snapshot'
    matches = [f for f in BACKUPS.glob('text-*.json') if json.loads(read(f, 0o600))['sha256'] == backup_pin]
    require(len(matches) == 1)
    snapshot = matches[0].with_suffix('.ctb')
    archive = read(snapshot, 0o600)
    require(archive.startswith(b'CSTXBKP2') and sha256(archive).hexdigest() == backup_pin)
    del archive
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
        if upgrade:
            health(before)
        pin_backup()
        phase = 'credential'
        verify_cache(db)
        if upgrade:
            install_sweep()
            policy(db, True)
            try:
                start_timer()
                switch(NEW)
            except BaseException:
                print('upgrade interrupted at ' + phase, flush=True)
                policy(db, False)
                switch(OLD)
                stop_timer()
                phase = 'rolled-back'
                raise
        else:
            check_sweep()
            policy(db, False)
            switch(OLD)
            stop_timer()
        print('active=' + CURRENT.resolve(strict=True).name + ' socket=active database=preserved')


if __name__ == '__main__':
    try:
        main()
    except BaseException:
        sys.exit('Classroom transition incomplete at ' + phase)
