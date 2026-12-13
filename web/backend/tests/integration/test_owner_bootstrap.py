"""Synthetic operator inputs, restricted PostgreSQL login and one fresh database per case."""
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import secrets
from types import SimpleNamespace
from uuid import uuid4
import warnings

import pyotp
import pytest
import sqlalchemy as sa

from classroom_web.domain.auth import AuthRejected
from classroom_web.entrypoints import owner_bootstrap as setup, owner_config
from classroom_web.entrypoints.runtime_config import ConfigurationError
from classroom_web.infrastructure.auth_crypto import Credentials
from classroom_web.test_support import SYNTHETIC_PASSWORD
from conftest import ROOT, migrated_database


@pytest.fixture
def profile(tmp_path, monkeypatch):
    owner_id = uuid4()
    password_list = tmp_path / 'list'
    password_list.write_text(sha256(b'synthetic-blocked-password').hexdigest()+'\n', encoding='ascii')
    monkeypatch.setattr(owner_config, 'PASSWORD_LIST', password_list)
    settings = dict(environment='owner-only', user_id=str(owner_id),
                    password_sha256=sha256(password_list.read_bytes()).hexdigest(),
                    password_expires=(datetime.now(timezone.utc)+timedelta(hours=1)).isoformat())
    # Validate the deployment parser without opening this URL. All connections
    # below use only the existing, guarded disposable VMware database fixture.
    url = sa.engine.URL.create('postgresql+psycopg', username='classroom_alpha_bootstrap',
                               password=secrets.token_hex(24), host='127.0.0.1',
                               port=5432, database='classroom_alpha')
    for name, value in [('deployment', json.dumps(settings)), ('db-bootstrap', url.render_as_string(hide_password=False)),
                        ('key-encryption', secrets.token_hex(32)), ('key-commitment', secrets.token_hex(32))]:
        path = tmp_path / name
        path.write_text(value, encoding='ascii')
        path.chmod(0o600)
    return setup.Bootstrap.load(tmp_path)


@pytest.fixture
def operator(pg, profile):
    # The production names must never be created by this suite.
    login = 'pr02a_owner_' + uuid4().hex
    ddl = (ROOT / 'tools/pr12c/owner/bootstrap.sql').read_text('utf8').replace('classroom_alpha_bootstrap', login)
    email = 'Synthetic.Owner@example.test'
    try:
        with migrated_database() as database:
            with database.admin.begin() as db:
                db.exec_driver_sql('UPDATE identity_capacity SET registration_enabled=false WHERE id=1')
                db.exec_driver_sql(ddl, execution_options={'no_parameters': True})
                db.exec_driver_sql(f'ALTER ROLE "{login}" LOGIN')
                db.execute(sa.text("""INSERT INTO identity_control.owner_bootstrap_authorization
                    (user_id,email_sha256,expires_at) VALUES(:uid,:digest,clock_timestamp()+interval '10 minutes')"""),
                    dict(uid=profile.user_id, digest=sha256(email.encode()).digest()))
            url = database.runtime_url.set(username=login, password=SYNTHETIC_PASSWORD)
            engine = sa.create_engine(url, hide_parameters=True, poolclass=sa.pool.NullPool)
            try:
                yield SimpleNamespace(engine=engine, pg=database, config=profile, email=email, login=login,
                                      seed=Credentials.new_seed(), password=secrets.token_urlsafe(24))
            finally:
                engine.dispose()
    finally:
        with pg.admin.begin() as db:
            db.exec_driver_sql(f'DROP ROLE IF EXISTS "{login}", "{login}_writer"')


def enter(operator, monkeypatch, *, email=None, password=None, code=None):
    email = email or operator.email
    password = password or operator.password
    code = code or pyotp.TOTP(operator.seed).now()
    entries = iter([email, email, password, password, operator.seed, code])
    monkeypatch.setattr(setup.getpass, 'getpass', lambda prompt: next(entries))
    setup.initialize(operator.config, operator.engine)


def test_verified_owner_is_created_once_without_leaking_material(operator, monkeypatch, capsys):
    with operator.engine.connect() as db:
        assert db.scalar(sa.text("""SELECT NOT has_any_column_privilege(current_user,'public.users','INSERT')
            AND NOT has_any_column_privilege(current_user,'public.mfa_credentials','SELECT')
            AND NOT has_schema_privilege(current_user,'identity_control','USAGE')"""))
    enter(operator, monkeypatch)
    with pytest.raises(ConfigurationError):
        enter(operator, monkeypatch)
    with operator.pg.admin.connect() as db:
        user = db.execute(sa.text('SELECT * FROM users')).one()
        assert user.id == operator.config.user_id and user.normalized_email == operator.email
        assert user.role == 'admin' and user.state == 'active' and user.email_verified_at
        assert operator.config.crypto.verify(user.password_hash, operator.password)
        factor = db.execute(sa.text('SELECT * FROM mfa_credentials')).one()
        assert factor.state == 'active' and factor.confirmed_at is not None and factor.owner_id == user.id
        assert operator.config.crypto.open(str(user.id), str(factor.id), factor.encrypted_seed) == operator.seed
        assert factor.last_accepted_step >= 0
        assert db.scalar(sa.text('SELECT count(*) FROM auth_sessions')) == 0
        assert db.execute(sa.text('SELECT identity_api.admission_used(10),identity_api.admission_used(30)')).one() == (0, 1)
        assert db.execute(sa.text('SELECT registration_enabled,activated_count FROM identity_capacity')).one() == (False, 0)
        assert db.scalar(sa.text('SELECT consumed_at FROM identity_control.owner_bootstrap_authorization'))
        assert db.execute(sa.text("""SELECT actor_id,subject_id,target_id FROM identity_control.identity_control_audit
                                  WHERE action='bootstrap_admin'""")).one() == (user.id, user.id, user.id)
    assert capsys.readouterr() == ('', '')


def test_wrong_identity_policy_factor_and_stale_proof_are_refused(operator, monkeypatch):
    with pytest.raises(ConfigurationError):
        enter(operator, monkeypatch, email='wrong@example.test')
    for password in ('short', 'synthetic-blocked-password'):
        with pytest.raises(AuthRejected):
            enter(operator, monkeypatch, password=password)
    with pytest.raises(AuthRejected):
        enter(operator, monkeypatch, code='invalid')
    with operator.pg.admin.begin() as db:
        db.exec_driver_sql("""UPDATE identity_control.owner_bootstrap_authorization
            SET issued_at=clock_timestamp()-interval '2 minutes', expires_at=clock_timestamp()-interval '1 minute'""")
    with pytest.raises(ConfigurationError):
        enter(operator, monkeypatch)
    with operator.pg.admin.connect() as db:
        assert db.scalar(sa.text('SELECT count(*) FROM users')) == 0
        assert db.scalar(sa.text('SELECT consumed_at FROM identity_control.owner_bootstrap_authorization')) is None


def test_application_roles_and_nonempty_database_cannot_bootstrap(operator, monkeypatch):
    with operator.pg.admin.begin() as db:
        for role in (operator.pg.login, 'classroom_web_identity', 'classroom_web_session_writer'):
            assert not db.scalar(sa.text("""SELECT has_function_privilege(:role,
                'identity_api.bootstrap_owner(uuid,text,text,uuid,text,bigint)','EXECUTE')"""), dict(role=role))
        db.exec_driver_sql("INSERT INTO users(id,role,state) VALUES(gen_random_uuid(),'student','disabled')")
    with pytest.raises(ConfigurationError):
        enter(operator, monkeypatch)
    with operator.pg.admin.connect() as db:
        assert db.scalar(sa.text("SELECT count(*) FROM users WHERE role='admin'")) == 0
        assert db.scalar(sa.text('SELECT consumed_at FROM identity_control.owner_bootstrap_authorization')) is None


def test_failed_commit_check_preserves_grant_and_rolls_back_the_account(operator, monkeypatch):
    def expired(approval):
        raise AuthRejected('SERVICE_DISABLED', 503)
    with monkeypatch.context() as staged:
        staged.setattr(operator.config.policy, 'current', expired)
        with pytest.raises(AuthRejected):
            enter(operator, staged)
    with operator.pg.admin.connect() as db:
        assert db.scalar(sa.text('SELECT count(*) FROM users')) == 0
        assert db.scalar(sa.text('SELECT count(*) FROM mfa_credentials')) == 0
        assert db.scalar(sa.text("SELECT count(*) FROM identity_control.identity_control_audit WHERE action='bootstrap_admin'")) == 0
        assert db.scalar(sa.text('SELECT consumed_at FROM identity_control.owner_bootstrap_authorization')) is None
    enter(operator, monkeypatch)


def test_reject_service_credentials_and_getpass_fallback(profile, tmp_path, monkeypatch):
    path = tmp_path / 'db-bootstrap'
    path.write_text(profile.url.set(username='classroom_alpha_runtime').render_as_string(hide_password=False),
                    encoding='ascii')
    with pytest.raises(ConfigurationError):
        setup.Bootstrap.load(tmp_path)

    def fallback(prompt):
        warnings.warn('terminal cannot disable echo', setup.getpass.GetPassWarning)
        pytest.fail('plaintext fallback')
    monkeypatch.setattr(setup.getpass, 'getpass', fallback)
    with pytest.raises(setup.getpass.GetPassWarning):
        setup._secret('test')
