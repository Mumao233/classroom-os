"""Admission at the shared account limit, with real admin and registration logins."""
from concurrent.futures import ThreadPoolExecutor
from threading import Event
import time
from uuid import uuid4

import pytest
import sqlalchemy as sa

from conftest import migrated_database
from classroom_web.application.identity import token_digest
from classroom_web.domain.identity import IdentityRejected
from classroom_web.infrastructure.auth_crypto import random_token
from test_admin_identity_writes import (
    admin, audit, auth, create_student, fee_api, invitation, proof,
    registration, rejected, write,
)
from test_billing_integration import installed_fee_control


pytestmark = pytest.mark.parametrize('fee_api', ['formal'], indirect=True)
ACTIVE_COUNT = sa.text("SELECT count(*) FROM users WHERE state='active' AND deleted_at IS NULL")


@pytest.fixture
def pg():
    """Committed writes on either login belong to this test's disposable database."""
    with migrated_database() as database:
        yield database


@pytest.fixture
def fee_control(pg, request):
    # The ten-student deployment uses the first admin as its billing actor.
    # Keep the two-admin fixture for legacy and duplicate-admin coverage.
    owner = request.getfixturevalue('auth').uid if getattr(request, 'param', None) == 'shared' else None
    with installed_fee_control(pg, existing_actor=owner) as control:
        yield control


def record_bootstrap(api):
    with api.c.pg.admin.begin() as db:
        db.execute(sa.text("""INSERT INTO identity_control.identity_control_audit
                    (id,actor_id,subject_id,action,target_id)
                    VALUES (:audit,:owner,:owner,'bootstrap_admin',:owner)"""),
                   dict(audit=uuid4(), owner=api.a.uid))


def prepare_seats(api, *, stage, available, activated):
    with api.c.pg.admin.begin() as db:
        initial = 1 if api.c.actor == api.a.uid else 2
        assert db.scalar(ACTIVE_COUNT) == initial
        total = stage - available + int(stage == 10 and initial == 1)
        db.execute(sa.text("INSERT INTO users(id,role,state) VALUES(:id,'student','active')"),
                   [dict(id=uuid4()) for _ in range(total - initial)])
        db.execute(sa.text('UPDATE identity_capacity SET max_active_users=:stage,activated_count=:count WHERE id=1'),
                   dict(stage=stage, count=activated))
        assert db.scalar(ACTIVE_COUNT) == total


def restore_request(api, target):
    body = dict(base_revision=1, status='active', reason='Synthetic account re-enabled')
    credential = proof(api, 'adminUpdateUser', body, 'user', target)
    return '/admin/users/' + str(target), body, credential


@pytest.mark.parametrize('fee_control', ['shared'], indirect=True)
def test_first_admin_and_ten_verified_students_keep_budget_and_activation_history(admin, registration):
    record_bootstrap(admin)
    budget = sa.text('SELECT stage,budget_microyuan,pools FROM billing_control.platform_budgets')
    with admin.c.pg.admin.connect() as db:
        before = db.execute(budget).one()
        assert before.stage == 10
        password_hash = db.scalar(sa.text('SELECT password_hash FROM users WHERE id=:id'), dict(id=admin.a.uid))
    with registration.engine.connect() as db:
        assert db.execute(sa.text('SELECT identity_api.admission_used(10),identity_api.admission_used(30)')).one() == (0, 1)
        assert not db.scalar(sa.text("SELECT has_any_column_privilege(current_user,'public.mfa_credentials','SELECT')"))
    for number in range(11):
        invite_id, token = invitation(admin)
        email, proof_hash = uuid4().hex + '@example.test', token_digest(random_token())
        registration.register(email, password_hash, token_digest(token), proof_hash, {})
        if number < 10:
            assert registration.activate(proof_hash)
    with pytest.raises(IdentityRejected, match='CAPACITY_FULL'):
        registration.activate(proof_hash)
    with admin.c.pg.admin.begin() as db:
        assert db.scalar(ACTIVE_COUNT) == 11
        assert db.scalar(sa.text("SELECT count(*) FROM users WHERE role='student' AND email_verified_at IS NOT NULL")) == 10
        assert db.scalar(sa.text("SELECT status FROM invitations WHERE id=:id"), dict(id=invite_id)) == 'open'
        assert db.execute(budget).one() == before
        db.execute(sa.text("UPDATE users SET state='disabled' WHERE id=(SELECT id FROM users WHERE role='student' LIMIT 1)"))
    # Disabling a student cannot recycle the historical admission.
    with pytest.raises(IdentityRejected, match='CAPACITY_FULL'):
        registration.activate(proof_hash)
    with admin.c.pg.admin.connect() as db:
        assert db.scalar(sa.text('SELECT activated_count FROM identity_capacity WHERE id=1')) == 10
        assert db.scalar(sa.text('SELECT status FROM invitations WHERE id=:id'), dict(id=invite_id)) == 'open'


@pytest.mark.parametrize('fee_control', ['shared'], indirect=True)
def test_exemption_requires_one_live_verified_first_admin_and_confirmed_factor(admin, registration):
    used = sa.text('SELECT identity_api.admission_used(10)')
    with registration.engine.connect() as db:
        assert db.scalar(used) == 1  # MFA alone cannot establish bootstrap provenance.
    record_bootstrap(admin)
    with admin.c.pg.admin.connect() as db:
        assert db.scalar(used) == 0
        for change in (
            "UPDATE users SET email_verified_at=NULL",
            "UPDATE users SET password_hash=NULL",
            "UPDATE mfa_credentials SET confirmed_at=NULL",
            "UPDATE mfa_credentials SET last_accepted_step=-1",
            "UPDATE mfa_credentials SET state='revoked',revoked_at=clock_timestamp()",
            "INSERT INTO users(id,role,state) VALUES(gen_random_uuid(),'admin','disabled')",
        ):
            with db.begin_nested() as trial:
                db.exec_driver_sql(change)
                assert db.scalar(used) == 1
                trial.rollback()
        with db.begin_nested() as trial:
            db.exec_driver_sql("INSERT INTO users(id,role,state) VALUES(gen_random_uuid(),'admin','active')")
            assert db.scalar(used) == 2
            trial.rollback()
        db.exec_driver_sql("UPDATE users SET state='disabled'")
        db.exec_driver_sql("INSERT INTO users(id,role,state) VALUES(gen_random_uuid(),'student','active')")
        assert db.scalar(used) == 1


@pytest.mark.parametrize('fee_control', ['separate', 'shared'], indirect=True)
def test_reenable_disabled_user(admin):
    record_bootstrap(admin)
    target, _ = create_student(admin, 'disabled')
    path, body, credential = restore_request(admin, target)
    # Restoring a previously admitted account consumes a seat but no new registration.
    prepare_seats(admin, stage=10, available=1, activated=10)
    response = write(admin, 'PATCH', path, body, credential)
    assert response.status_code == 200, response.text
    assert (response.json()['status'], response.json()['revision']) == ('active', 2)
    with admin.c.pg.admin.connect() as db:
        assert db.scalar(ACTIVE_COUNT) == (11 if admin.c.actor == admin.a.uid else 10)
        assert db.scalar(sa.text('SELECT activated_count FROM identity_capacity WHERE id=1')) == 10


@pytest.mark.parametrize('stage', [10, 30])
@pytest.mark.parametrize('fee_control', ['separate', 'shared'], indirect=True)
def test_reenable_rejected_when_stage_is_full(admin, stage):
    record_bootstrap(admin)
    target, _ = create_student(admin, 'disabled')
    path, body, credential = restore_request(admin, target)
    prepare_seats(admin, stage=stage, available=0, activated=stage)
    rejected(write(admin, 'PATCH', path, body, credential), 422, 'VALIDATION_FAILED')
    assert audit(admin, 'adminUpdateUser', target) == []
    with admin.c.pg.admin.connect() as db:
        assert db.scalar(ACTIVE_COUNT) == stage + int(stage == 10 and admin.c.actor == admin.a.uid)
        assert db.execute(sa.text('SELECT state,revision FROM users WHERE id=:id'), dict(id=target)).one() == ('disabled', 1)
        key = dict(op=credential['Idempotency-Key'])
        assert db.scalar(sa.text('SELECT count(*) FROM preauth_receipts WHERE operation_key=:op'), key) == 0
        assert db.execute(sa.text('SELECT consumed_at FROM reauth_proofs WHERE operation_key=:op'), key).scalar_one() is None


@pytest.mark.parametrize('fee_control', ['separate', 'shared'], indirect=True)
def test_registration_and_restore_compete_for_last_seat(admin, registration, monkeypatch):
    record_bootstrap(admin)
    target, _ = create_student(admin, 'disabled')
    path, body, credential = restore_request(admin, target)
    _, invite_token = invitation(admin)
    email, mail_proof = uuid4().hex + '@example.test', token_digest(random_token())
    with admin.c.pg.admin.connect() as db:
        password_hash = db.scalar(sa.text('SELECT password_hash FROM users WHERE id=:id'), dict(id=admin.a.uid))
    registration.register(email, password_hash, token_digest(invite_token), mail_proof, {})

    # Hold registration just before commit until PostgreSQL observes the admin
    # gateway actually waiting on this connection. Poll on the existing writer.
    holds_seat = Event()
    original_audit = registration._audit
    gateway_login = admin.c.gateway.engine.url.username

    def wait_for_restore(db, action, **kwargs):
        original_audit(db, action, **kwargs)
        assert action == 'account_activated'
        holds_seat.set()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            db.execute(sa.text('SELECT pg_stat_clear_snapshot()'))
            if db.scalar(sa.text('''SELECT EXISTS(SELECT FROM pg_stat_activity WHERE usename=:gateway
                AND pg_backend_pid()=ANY(pg_blocking_pids(pid)))'''), dict(gateway=gateway_login)):
                return
            time.sleep(.01)
        pytest.fail('admin restoration did not block on the registration connection')

    monkeypatch.setattr(registration, '_audit', wait_for_restore)
    prepare_seats(admin, stage=10, available=1, activated=9)
    with ThreadPoolExecutor(max_workers=1) as pool:
        activation = pool.submit(registration.activate, mail_proof)
        assert holds_seat.wait(timeout=5)
        response = write(admin, 'PATCH', path, body, credential)
        assert activation.result(timeout=5) is not None
        rejected(response, 422, 'VALIDATION_FAILED')
        with admin.c.pg.admin.connect() as db:
            assert db.scalar(ACTIVE_COUNT) == (11 if admin.c.actor == admin.a.uid else 10)
            assert db.scalar(sa.text('SELECT activated_count FROM identity_capacity WHERE id=1')) == 10
            assert db.scalar(sa.text('SELECT state FROM users WHERE id=:id'), dict(id=target)) == 'disabled'
            assert db.scalar(sa.text('SELECT state FROM users WHERE normalized_email=:email'), dict(email=email)) == 'active'
