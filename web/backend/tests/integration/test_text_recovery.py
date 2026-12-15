"""Exercise encrypted text backup, real pg_restore and a permanently closed synthetic clone."""
from contextlib import ExitStack, contextmanager
from hashlib import sha256
import io
import json
import os
from pathlib import Path
from secrets import token_bytes
import subprocess
from uuid import uuid4

from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import rsa
from fastapi.testclient import TestClient
import pytest
import sqlalchemy as sa

from classroom_web.domain.data import OwnerContext
from classroom_web.entrypoints.http import PREFIX
from classroom_web.entrypoints.text_beta import workspace
from classroom_web.entrypoints.text_beta_config import TextConfig
from classroom_web.infrastructure.auth_crypto import digest
from classroom_web.infrastructure.database import Database
from classroom_web.test_support import validate_test_database_target
from conftest import ROOT
from test_text_beta import CONTRACT, ORIGIN, SOURCE, _activate, _frontend, _isolated, _write_note


def _tools():
    if os.name == 'nt':
        default = ROOT / 'work/pr03b/toolchains/pg17.11-win64-53b5364a5a04e8ec/runtime/Library/bin'
    else:
        default = Path('/usr/lib/postgresql/17/bin')
    folder = Path(os.environ.get('PR04B_PG_BIN') or default)
    assert folder.is_absolute()
    suffix = '.exe' if os.name == 'nt' else ''
    for executable in ('pg_dump', 'pg_dumpall', 'pg_restore'):
        assert (folder / (executable + suffix)).is_file(), 'PostgreSQL 17 tool absent: ' + executable
    return folder, folder / ('pg_restore' + suffix)


def _environment():
    assert not any(key.upper().startswith('PG') for key in os.environ)
    return {key: value for key, value in os.environ.items() if key.upper() in (
        'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TMP', 'TEMP', 'PATH', 'LANG', 'LC_ALL', 'LD_LIBRARY_PATH')}


@contextmanager
def _restored(url, dump):
    target = 'pr02a_textrestore_' + uuid4().hex[:24]
    validated = validate_test_database_target(url.render_as_string(hide_password=False))
    assert validated.database.startswith('pr02a_test_')
    control = sa.create_engine(validated, poolclass=sa.pool.NullPool, isolation_level='AUTOCOMMIT')
    owned = False
    try:
        with control.connect() as db:
            db.exec_driver_sql(f'CREATE DATABASE "{target}" TEMPLATE template0 ENCODING \'UTF8\'')
            owned = True
        proc = subprocess.run([_tools()[1], '-h', validated.host, '-p', str(validated.port), '-U',
                               validated.username, '-w', '--exit-on-error', '--single-transaction',
                               '-d', target, dump], env=_environment(), stdin=subprocess.DEVNULL,
                              capture_output=True, timeout=180, creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
        assert proc.returncode == 0, proc.stderr[-1200:].decode('utf8', errors='replace')
        duplicate = sa.create_engine(validated.set(database=target), poolclass=sa.pool.NullPool)
        try:
            yield duplicate, target
        finally:
            duplicate.dispose()
    finally:
        if owned:
            with control.connect() as db:
                db.exec_driver_sql(f'DROP DATABASE "{target}" WITH (FORCE)')
        control.dispose()


def test_backup_service_follows_fixed_release_after_http_rollback(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT))
    from tools.pr12c.alpha import upgrade

    template = (ROOT / upgrade.BACKUP_TEMPLATE).read_bytes()
    candidate = 'b' * 40
    pinned = upgrade.fixed_backup(template, candidate)
    base = b'/opt/classroom-text/' + candidate.encode('ascii')
    assert b'/opt/classroom-text/current' not in pinned
    assert b'WorkingDirectory=' + base in pinned
    assert b' -I -B ' + base + b'/tools/pr12c/text/recovery/backup.py' in pinned
    with pytest.raises(RuntimeError):
        upgrade.fixed_backup(pinned, candidate)
    with pytest.raises(RuntimeError):
        upgrade.fixed_backup(template, '../current')


def test_public_signup_restore_quarantines_added_accounts_and_codes(pg, tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT))
    from tools.pr12c.text.recovery import backup, check_restore
    from test_alpha_registration import _site, _send, _body, _post, REGISTER

    with _site(pg, tmp_path) as (client, csrf, mail, database, _beta, _switch):
        address = 'recovery@example.org'
        data = _body(address, _send(client, csrf, mail, address))
        assert _post(client, REGISTER, csrf, data).status_code == 200
        _send(client, csrf, mail, 'pending@example.org')
        url = validate_test_database_target(database.admin_url.render_as_string(hide_password=False))
        dump = tmp_path / 'signup.dump'
        sources = backup.pg_sources(_tools()[0], database=url.database, user=url.username, host=url.host,
                                    port=url.port, env=_environment())
        with sources['classroom.dump'] as stream:
            dump.write_bytes(stream.read())
        with _restored(url, dump) as (clone, _target), clone.begin() as db:
            check_restore.seal_restored(db)
            assert db.scalar(sa.text("""SELECT (SELECT count(*) FROM public.users WHERE state='disabled')=12
                AND (SELECT count(*) FROM alpha_registration.consents)=1
                AND (SELECT NOT enabled AND sent_total=2 FROM alpha_registration.settings)
                AND NOT EXISTS (SELECT FROM alpha_registration.codes WHERE state<>'closed')"""))
        with database.admin.begin() as db:
            assert db.scalar(sa.text("""SELECT (SELECT count(*) FROM public.users WHERE state='active')=12
                AND (SELECT enabled AND sent_total=2 FROM alpha_registration.settings)
                AND (SELECT count(*)=1 FROM alpha_registration.codes WHERE state='sent')"""))


def test_text_backup_authentication_and_isolated_restore(pg, tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT))
    from tools.pr12c.text.recovery import archive, backup, check_restore

    private = rsa.generate_private_key(public_exponent=65537, key_size=4096)
    public = private.public_key().public_bytes(serialization.Encoding.DER,
                                               serialization.PublicFormat.SubjectPublicKeyInfo)

    def unwrap(wrapped):
        return private.decrypt(wrapped, archive.OAEP)

    with _isolated(pg) as (database, beta, urls):
        keys = dict(encryption=beta.encryption_key, commitment=beta.commitment_key, cursor=token_bytes(32))
        backup_key = token_bytes(32)
        key_version = sha256(b'classroom-alpha-cache-v1\x00' + backup_key).hexdigest()
        config = TextConfig(ORIGIN, _frontend(tmp_path), json.loads(CONTRACT.read_bytes()), 'v1',
                            urls, keys, beta.policy.path, beta.policy.approval)
        with ExitStack() as resources:
            app = workspace(config, tmp_path, resources)
            with TestClient(app, base_url=ORIGIN, headers=SOURCE, client=None) as client:
                _, csrf = _activate(client, beta.accounts[1])
                _write_note(client, csrf)
                assert client.get(PREFIX + '/auth/session').status_code == 200
                old = digest('session', client.cookies.get('__Host-classroom_session'))

        url = validate_test_database_target(database.admin_url.render_as_string(hide_password=False))
        with database.admin.begin() as db:
            backup.validate_database(db)
            assert db.scalar(sa.text('SELECT public.classroom_web_deletion_admission()'))
            ids = db.execute(sa.text('SELECT id FROM public.users ORDER BY normalized_email')).scalars().all()
            # This synthetic envelope belonged to a live device at snapshot time.
            # A restore cannot tell whether the owner subsequently resolved it.
            cache_id = db.scalar(sa.text("""INSERT INTO public.cache_keys
                (id,owner_id,device_id,purpose,wrapped_dek,kek_version,key_version)
                SELECT gen_random_uuid(),owner_id,device_id,'draft',:wrapped,:version,1
                FROM public.auth_sessions WHERE revoked_at IS NULL RETURNING id"""),
                {'wrapped': token_bytes(61), 'version': key_version})
            assert cache_id is not None
        sources = backup.pg_sources(_tools()[0], database=url.database, user=url.username, host=url.host,
                                    port=url.port, env=_environment())
        components = {'key-' + name: value for name, value in keys.items()}
        components.update({'key-cache': backup_key, 'period-actor': str(ids[0]).encode(), 'passwords': beta.policy.path.read_bytes(),
                           'passwords-approval': b'{"synthetic":true}', 'release': b'{"synthetic":true}'})
        sources.update({name: io.BytesIO(data) for name, data in components.items()})
        path = tmp_path / 'fixture.ctb'
        expected = archive.pack(path, public, sources)
        data = path.read_bytes()
        assert data.startswith(archive.OFFLINE_MAGIC) and sha256(data).hexdigest() == expected
        assert backup_key not in data
        legacy = tmp_path / 'legacy.ctb'
        minimal = {name: io.BytesIO(token_bytes(low)) for name, (low, _) in archive.FILES.items()}
        legacy_digest = archive.pack(legacy, public, minimal)
        assert legacy.read_bytes().startswith(archive.MAGIC)
        assert archive.verify(legacy, legacy_digest, unwrap, public)
        assert all(value not in data for value in keys.values())
        assert archive.verify(path, expected, unwrap, public)
        offline = tmp_path / 'offline.ctb'
        cache_secret = token_bytes(32)
        extended = {name: io.BytesIO(token_bytes(low)) for name, (low, _) in archive.FILES.items()}
        extended['key-cache'] = io.BytesIO(cache_secret)
        checksum = archive.pack(offline, public, extended)
        assert offline.read_bytes().startswith(archive.OFFLINE_MAGIC) and cache_secret not in offline.read_bytes()
        restored = tmp_path.resolve() / 'offline-recovery'
        assert archive.extract(offline, checksum, unwrap, public, restored)
        assert (restored / 'key-cache').read_bytes() == cache_secret
        with pytest.raises(FileExistsError):
            archive.pack(path, public, sources)
        destination = tmp_path.resolve() / 'new-recovery'
        with pytest.raises(ValueError):
            archive.extract(path, '0' * 64, unwrap, public, destination)
        forged = tmp_path / 'tampered.ctb'
        forged.write_bytes(data[:-1] + bytes([data[-1] ^ 1]))
        with pytest.raises(InvalidTag):
            archive.extract(forged, sha256(forged.read_bytes()).hexdigest(), unwrap, public, destination)
        assert not destination.exists()
        assert archive.extract(path, expected, unwrap, public, destination)
        with pytest.raises(FileExistsError):
            archive.extract(path, expected, unwrap, public, destination)
        assert (destination / 'verified.sha256').read_text() == expected
        assert all((destination / name).read_bytes() == value for name, value in components.items())
        roles = (destination / 'roles.sql').read_bytes()
        assert b'CREATE ROLE' in roles and urls['runtime'].username.encode() in roles
        assert b'SCRAM-SHA-256$' not in roles and b' PASSWORD ' not in roles
        # Same disposable cluster as the source, so shared roles already exist.
        # A real recovery restores them in an independent, empty cluster first.
        with _restored(url, destination / 'classroom.dump') as (clone, target):
            active = sa.text('SELECT count(*) FROM public.auth_sessions WHERE revoked_at IS NULL')
            with clone.begin() as db:
                assert db.scalar(active) == 1
                assert db.scalar(sa.text('SELECT public.classroom_web_deletion_admission()')) is None
                check_restore.seal_restored(db)
            with clone.begin() as db:
                assert db.scalar(active) == 0
                assert db.scalar(sa.text("""SELECT revoked_at IS NOT NULL FROM public.cache_keys
                                      WHERE id=:id"""), {'id': cache_id}) is True
                assert db.scalar(sa.text("SELECT count(*) FROM public.users WHERE state='disabled'")) == 11
                assert db.scalar(sa.text('SELECT count(*) FROM billing_control.platform_budgets')) == 1
                # Only the two known synthetic owners are re-enabled in this disposable
                # clone for RLS verification. HTTP admission stays closed throughout.
                db.execute(sa.text("""UPDATE public.users SET state='active',security_epoch=security_epoch+1,
                                     revision=revision+1 WHERE id IN (:a,:b)"""), {'a': ids[1], 'b': ids[2]})
                assert db.scalar(sa.text("""SELECT identity_api.validate_session(
                    jsonb_build_object('token_hash',CAST(:token AS text)))"""), {'token': old}) is None
                assert db.scalar(sa.text('SELECT public.classroom_web_deletion_admission()')) is None
            runtime = Database(urls['runtime'].set(database=target))
            try:
                with runtime.transaction(OwnerContext(ids[1])) as tx:
                    assert tx.connection.scalar(sa.text("""SELECT EXISTS(SELECT FROM public.review_revisions
                        WHERE body_markdown='持久内容，第二稿')"""))
                with runtime.transaction(OwnerContext(ids[2])) as tx:
                    assert tx.connection.scalar(sa.text('SELECT count(*) FROM public.review_revisions')) == 0
                    assert tx.connection.scalar(sa.text('SELECT count(*) FROM public.courses')) == 0
            finally:
                runtime.dispose()
        with database.admin.begin() as db:
            assert db.scalar(sa.text('SELECT public.classroom_web_deletion_admission()'))
            assert db.scalar(active) == 1
