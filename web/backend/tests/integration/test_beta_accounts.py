"""Synthetic application accounts and disposable PostgreSQL roles only."""
from base64 import b64decode
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import secrets
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch
from uuid import uuid4

from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
import pytest
import sqlalchemy as sa

from classroom_web.domain.data import OwnerContext
from classroom_web.entrypoints import beta_accounts as setup
from classroom_web.infrastructure.auth_crypto import Credentials, ListApproval, LocalPasswordPolicy
from classroom_web.test_support import SYNTHETIC_PASSWORD, synthetic_connect_args
from conftest import migrated_database


def _der(private):
    return private.public_key().public_bytes(
        serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)


def _open(private, package):
    envelope = json.loads(package)
    assert set(envelope) == {'schema', 'key', 'nonce', 'data'}
    assert envelope['schema'] == 'classroom-text-beta-v1'
    key = private.decrypt(b64decode(envelope['key'], validate=True), padding.OAEP(
        mgf=padding.MGF1(hashes.SHA256()), algorithm=hashes.SHA256(), label=None))
    assert len(key) == 32
    clear = AESGCM(key).decrypt(b64decode(envelope['nonce'], validate=True),
                                b64decode(envelope['data'], validate=True),
                                envelope['schema'].encode('ascii'))
    payload = json.loads(clear)
    assert payload['schema'] == envelope['schema'] and payload['site'] == 'https://class.mumao.cc'
    return payload['accounts']


@contextmanager
def _operator(database):
    assert database.name.startswith('pr02a_test_')
    login = 'pr02a_beta_' + uuid4().hex
    ddl = setup.DDL.replace('classroom_beta_bootstrap', login).replace('classroom_text', database.name)
    private = rsa.generate_private_key(public_exponent=65537, key_size=3072)
    public = _der(private)
    encryption_key, commitment_key = secrets.token_bytes(32), secrets.token_bytes(32)
    crypto = Credentials(encryption_key=encryption_key, commitment_key=commitment_key)
    with TemporaryDirectory() as name:
        root = Path(name)
        local = root / 'synthetic-list'
        local.write_bytes(sha256(b'synthetic-blocked-password').hexdigest().encode() + b'\n')
        policy = LocalPasswordPolicy(local, ListApproval(
            sha256(local.read_bytes()).hexdigest(), datetime.now(timezone.utc) + timedelta(hours=1)))
        with database.admin.begin() as db:
            db.exec_driver_sql('UPDATE public.identity_capacity SET registration_enabled=false WHERE id=1')
            with patch.object(setup, 'DDL', ddl):
                setup.install(db, public)
            db.exec_driver_sql(f'ALTER ROLE "{login}" LOGIN')
            db.exec_driver_sql(f'GRANT CONNECT ON DATABASE "{database.name}" TO "{login}"')
        url = database.runtime_url.set(username=login, password=SYNTHETIC_PASSWORD)
        engine = sa.create_engine(url, hide_parameters=True, poolclass=sa.pool.NullPool,
                                  connect_args=synthetic_connect_args())
        try:
            output = root / 'delivery.enc'
            args = dict(engine=engine, crypto=crypto, policy=policy, public_der=public, output=output)
            yield SimpleNamespace(login=login, private=private, args=args, encryption_key=encryption_key,
                                  commitment_key=commitment_key, **args)
        finally:
            engine.dispose()
            # Both principals exist only inside this disposable fixture. Remove
            # their grants before the outer context releases its test database.
            with database.admin.begin() as db:
                db.exec_driver_sql(f'DROP OWNED BY "{login}", "{login}_writer" CASCADE')
                db.exec_driver_sql(f'DROP ROLE "{login}", "{login}_writer"')


@contextmanager
def launched_beta(database):
    """Shared by the HTTP and browser tests; no production aliases leave the guest."""
    with _operator(database) as beta:
        setup.initialize(**beta.args)
        with database.admin.begin() as db:
            db.exec_driver_sql(f'ALTER ROLE "{beta.login}" NOLOGIN')
        beta.accounts = _open(beta.private, beta.output.read_bytes())
        yield beta


def test_one_shot_encrypted_delivery_and_pending_gate(capsys):
    with migrated_database() as pg, _operator(pg) as beta:
        with beta.engine.connect() as db:
            assert db.scalar(sa.text("""SELECT NOT has_any_column_privilege(current_user,'public.users','INSERT')
                AND NOT has_any_column_privilege(current_user,'public.mfa_credentials','SELECT')
                AND NOT has_schema_privilege(current_user,'identity_control','USAGE')"""))
        setup.initialize(**beta.args)
        package = beta.output.read_bytes()
        if os.name == 'posix':
            assert not beta.output.stat().st_mode & 0o077
        accounts = _open(beta.private, package)
        assert len(accounts) == len({a['password'] for a in accounts}) == 11
        assert all(len(a['password']) == 43 and a['password'].encode() not in package for a in accounts)
        assert accounts[0]['totp'].encode() not in package
        assert all(a['totp'] is None for a in accounts[1:])
        with pg.admin.connect() as db:
            assert db.scalar(sa.text("""SELECT package_sha256 FROM identity_control.beta_bootstrap_authorization
                WHERE consumed_at IS NOT NULL""")) == sha256(package).digest()
            assert db.execute(sa.text('SELECT registration_enabled,activated_count FROM identity_capacity')).one() == (False, 10)
            assert db.execute(sa.text('SELECT identity_api.admission_used(10),identity_api.admission_used(30)')).one() == (10, 11)
            assert db.scalar(sa.text('SELECT count(*) FROM public.auth_sessions')) == 0
            assert db.scalar(sa.text('SELECT count(*) FROM public.invitations')) == 0
            assert db.scalar(sa.text('SELECT count(*) FROM public.identity_mail_intents')) == 0
            assert db.scalar(sa.text('SELECT count(*) FROM identity_control.authentication_mail_jobs')) == 0
            assert db.scalar(sa.text("SELECT count(*) FROM identity_audit WHERE action='account_activated'")) == 10
            assert db.scalar(sa.text("SELECT count(*) FROM identity_events WHERE kind='account_activated'")) == 10
            rows = db.execute(sa.text('SELECT * FROM public.users ORDER BY normalized_email')).all()
            assert len(rows) == 11
            for i, (row, account) in enumerate(zip(rows, accounts, strict=True)):
                local = f'student{i:02}' if i else 'admin'
                assert row.normalized_email == account['login'] == local + '@class.mumao.cc'
                assert row.role == account['role'] == ('student' if i else 'admin')
                assert row.state == 'active' and row.email_verified_at is not None
                assert beta.crypto.verify(row.password_hash, account['password'])
            factor = db.execute(sa.text('SELECT * FROM public.mfa_credentials')).one()
            assert factor.state == 'active' and factor.confirmed_at and factor.last_accepted_step > 0
            assert factor.owner_id == rows[0].id
            assert beta.crypto.open(str(rows[0].id), str(factor.id), factor.encrypted_seed) == accounts[0]['totp']
            for role in (pg.login, 'classroom_web_identity', 'classroom_web_session_writer'):
                assert not db.scalar(sa.text("""SELECT has_function_privilege(:role,
                    'identity_api.bootstrap_beta(uuid[],text[],uuid,text,bigint,bytea,bytea)','EXECUTE')"""),
                    dict(role=role))
        # Neither overwrite the delivery nor start another batch at a fresh path.
        with pytest.raises(setup.BootstrapUnconfirmed):
            setup.initialize(**beta.args)
        alternate = beta.output.with_suffix('.second')
        with pytest.raises(setup.BootstrapUnconfirmed):
            setup.initialize(**(beta.args | {'output': alternate}))
        assert not alternate.exists() and beta.output.read_bytes() == package

        def pending(index):
            with pg.db.transaction(OwnerContext(rows[index].id)) as tx:
                return tx.connection.scalar(sa.text('SELECT public.classroom_web_beta_password_pending()'))

        assert all(pending(i) for i in range(11))
        with pg.admin.begin() as db:
            db.execute(sa.text('UPDATE users SET security_epoch=security_epoch+1 WHERE id=:uid'),
                       dict(uid=rows[1].id))
        assert pending(1)
        with pg.admin.begin() as db:
            db.execute(sa.text("""UPDATE users SET security_epoch=security_epoch+1,password_hash=:phc
                WHERE id=:uid"""), dict(uid=rows[1].id, phc=beta.crypto.hash(secrets.token_urlsafe(32))))
        assert not pending(1) and pending(0) and pending(2)
        assert capsys.readouterr() == ('', '')


def test_bad_recipient_expired_authorization_and_rollback():
    with migrated_database() as pg, _operator(pg) as beta:
        wrong = rsa.generate_private_key(public_exponent=65537, key_size=3072)
        with pytest.raises(setup.BootstrapUnconfirmed):
            setup.initialize(**(beta.args | {'public_der': _der(wrong)}))
        assert not beta.output.exists()
        with patch.object(beta.policy, 'current', side_effect=ValueError('synthetic change during commit')):
            with pytest.raises(setup.BootstrapUnconfirmed) as failure:
                setup.initialize(**beta.args)
        assert 'synthetic change' not in str(failure.value) and failure.value.__context__ is None
        # Preserve the unconfirmed ciphertext. It must never be accepted without
        # the matching committed digest or overwritten on a later invocation.
        assert beta.output.exists()
        with pg.admin.begin() as db:
            assert db.scalar(sa.text('SELECT count(*) FROM public.users')) == 0
            assert db.scalar(sa.text('SELECT count(*) FROM public.mfa_credentials')) == 0
            assert db.scalar(sa.text('SELECT count(*) FROM identity_control.beta_issuance')) == 0
            assert db.scalar(sa.text('SELECT activated_count FROM public.identity_capacity')) == 0
            assert db.scalar(sa.text('SELECT consumed_at FROM identity_control.beta_bootstrap_authorization')) is None
            db.exec_driver_sql("""UPDATE identity_control.beta_bootstrap_authorization
                SET issued_at=clock_timestamp()-interval '2 minutes',expires_at=clock_timestamp()-interval '1 minute'""")
        fresh = beta.output.with_suffix('.late')
        with pytest.raises(setup.BootstrapUnconfirmed):
            setup.initialize(**(beta.args | {'output': fresh}))
        assert not fresh.exists()
