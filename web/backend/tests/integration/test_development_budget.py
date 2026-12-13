"""PR-12b development budget. Real PostgreSQL, fictitious prices and no provider."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from threading import Barrier
from types import SimpleNamespace
from uuid import uuid4

import pytest
import sqlalchemy as sa

from classroom_web.application.billing import reconciliation_transaction
from classroom_web.domain.billing import BillingBlocked, DEVELOPMENT_YUAN, MICROYUAN, period, platform_limits
from classroom_web.infrastructure.billing_repository import PgBillingRepository
from classroom_web.infrastructure.billing_schema import development_budget_ddl
from conftest import migrated_database
from test_billing import ledger, measurement
from test_billing_integration import installed_fee_control


@pytest.fixture
def billing_pg():
    # The lifetime budget must not be reset between runs. Each test therefore
    # owns its entire database, including the pre-existing PR-11a fixtures.
    with migrated_database() as pg, installed_fee_control(pg) as control:
        yield SimpleNamespace(admin=pg.admin, db=pg.db, scheduler=control.scheduler,
                              reconciler=control.reconciler)


@pytest.fixture
def validation(ledger):
    price = uuid4()
    with ledger.pg.admin.begin() as db:
        db.execute(sa.text("""INSERT INTO price_catalog
            (id,provider,model,region,revision,currency,rates,minimum_microyuan,synthetic,effective_at,verified_at)
            VALUES (:id,'fixture','validation','test','1','CNY',
              CAST(:rates AS jsonb),0,false,'2020-01-01',clock_timestamp())"""),
            dict(id=price, rates='{"input_tokens":{"microyuan":1,"units":1}}'))

    selected = 'a' * 64

    @contextmanager
    def transaction(owner=None, at=None, *, approval=None):
        with ledger.pg.db.transaction(owner or ledger.owner) as tx:
            repo = PgBillingRepository(tx, synthetic_only=False,
                                       development_approval_sha256=selected if approval is None else approval)
            repo._now = lambda: at or ledger.now
            yield repo

    def reserve(amount, *, owner=None, at=None, op=None):
        request = ledger.request(price_id=price, op_id=op or uuid4(), task_max_microyuan=amount,
                                 maximum_units={'input_tokens': amount})
        with transaction(owner, at) as repo:
            return dict(repo.reserve(request))

    def policy():
        with ledger.pg.admin.connect() as db:
            return db.execute(sa.text('SELECT * FROM billing_control.development_budget')).mappings().one()

    def install():
        with ledger.pg.admin.begin() as db:
            db.exec_driver_sql(development_budget_ddl(), execution_options={'no_parameters': True})

    def activate(digest='a' * 64, *, expired=False):
        nonlocal selected
        with ledger.pg.admin.begin() as db:
            db.execute(sa.text("""UPDATE billing_control.development_budget SET approval_sha256=:digest,
                active_until=clock_timestamp()+:hours*interval '1 hour'"""),
                {'digest': digest, 'hours': -1 if expired else 1})
        selected = digest

    return SimpleNamespace(price=price, transaction=transaction, reserve=reserve, policy=policy,
                           install=install, activate=activate)


def next_cycle(ledger):
    start = period(ledger.now)[1]
    with ledger.pg.admin.begin() as db:
        db.execute(sa.text("SELECT billing_api.open_period(:start,10,:actor,:op,'fixture second cycle')"),
                   dict(start=start, actor=ledger.actor, op=uuid4()))
    return start


WORKER = 'validation-fixture'


def prepare(ledger, row):
    claim, = ledger.pg.scheduler.claim(WORKER, 3600, 1)
    assert claim.id == row['task_id']
    with ledger.transaction() as repo:
        attempt = repo.tx.tasks.prepare_attempt(claim.id, claim.lease_token, WORKER)
    return (row['id'], attempt.id, claim.lease_token, WORKER)


def test_missing_inactive_and_wrong_mode_all_fail_closed(ledger, validation):
    v = validation
    with pytest.raises(BillingBlocked, match='unavailable'):
        v.reserve(1)
    v.install()
    p = v.policy()
    assert (p['total_microyuan'], p['pause_microyuan']) == (100 * MICROYUAN, 80 * MICROYUAN)
    assert p['total_microyuan'] == DEVELOPMENT_YUAN['total'] * MICROYUAN
    assert p['pause_microyuan'] == DEVELOPMENT_YUAN['pause'] * MICROYUAN
    assert p['approval_sha256'] is p['active_until'] is None
    with pytest.raises(BillingBlocked):
        v.reserve(1)
    with pytest.raises(sa.exc.DBAPIError), ledger.transaction() as repo:
        repo.connection.exec_driver_sql('UPDATE billing_control.development_budget SET risk_microyuan=0')
    v.activate()
    with pytest.raises(BillingBlocked):
        ledger.reserve(ledger.request(price_id=v.price))
    with pytest.raises(BillingBlocked), v.transaction() as repo:
        repo.reserve(ledger.request())
    with pytest.raises(BillingBlocked):
        v.reserve(0)
    assert ledger.budget()['held'] == 0
    with ledger.pg.admin.connect() as db:
        assert db.scalar(sa.text('SELECT count(*) FROM tasks')) == 0
    ledger.reserve()
    budget, limits = ledger.budget(), platform_limits(10)
    assert (budget['budget_microyuan'], budget['fixed_microyuan'], budget['safety_microyuan'],
            budget['pools']) == (limits['total'], limits['fixed'], limits['safety'], limits['pools'])
    assert budget['held'] == 100
    assert v.policy()['risk_microyuan'] == 0


def test_concurrent_cross_month_reservations_share_one_limit(ledger, validation):
    v = validation
    v.install()
    v.activate()
    following = next_cycle(ledger)
    barrier = Barrier(2)

    def reserve(owner, at):
        barrier.wait(timeout=10)
        try:
            return v.reserve(50 * MICROYUAN, owner=owner, at=at)
        except BillingBlocked:
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        calls = [pool.submit(reserve, ledger.owner, ledger.now), pool.submit(reserve, ledger.other, following)]
        assert sum(call.result() is not None for call in calls) == 1
    assert ledger.budget()['held'] + ledger.budget(following)['held'] == 50 * MICROYUAN
    op = uuid4()
    row = v.reserve(30 * MICROYUAN, op=op)
    assert row['id'] == v.reserve(30 * MICROYUAN, op=op)['id']
    assert v.policy()['risk_microyuan'] == 80 * MICROYUAN
    with pytest.raises(BillingBlocked):
        v.reserve(1, owner=ledger.other, at=following)
    with v.transaction() as repo:
        repo.release_unsent(row['id'])
    assert v.policy()['risk_microyuan'] == 50 * MICROYUAN
    v.reserve(30 * MICROYUAN, owner=ledger.other, at=following)


def test_approval_binding_and_permit_recheck(ledger, validation):
    v = validation
    v.install()
    v.activate()
    row = v.reserve(80 * MICROYUAN)
    args = prepare(ledger, row)
    with pytest.raises(BillingBlocked), ledger.transaction() as repo:
        repo.authorize_send(*args)
    v.activate('b' * 64)
    with pytest.raises(BillingBlocked), v.transaction() as repo:
        repo.authorize_send(*args)
    with v.transaction() as repo:
        repo.release_unsent(row['id'])

    row = v.reserve(80 * MICROYUAN)
    args = prepare(ledger, row)
    with v.transaction() as repo:
        repo.authorize_send(*args)
    permit = (row['id'], uuid4(), {'input_tokens': 1}, args[2], WORKER)
    with pytest.raises(BillingBlocked), ledger.transaction() as repo:
        repo.consume_permit(*permit)
    with v.transaction() as repo:
        repo.consume_permit(*permit)
    v.activate('b' * 64, expired=True)
    with pytest.raises(BillingBlocked), v.transaction() as repo:
        repo.consume_permit(row['id'], uuid4(), {'input_tokens': 1}, args[2], WORKER)
    with ledger.pg.admin.connect() as db:
        assert db.scalar(sa.text('SELECT count(*) FROM billing_permits')) == 1
    assert v.policy()['risk_microyuan'] == 80 * MICROYUAN


def test_old_executor_cannot_borrow_a_new_approval_or_outlive_it(ledger, validation):
    v = validation
    v.install()
    stale = 'a' * 64
    v.activate(stale)
    v.activate('b' * 64)
    for approval in (None, 'not-a-digest'):
        with pytest.raises(BillingBlocked), ledger.pg.db.transaction(ledger.owner) as tx:
            PgBillingRepository(tx, synthetic_only=False, development_approval_sha256=approval)
    with pytest.raises(BillingBlocked), v.transaction(approval=stale) as repo:
        repo.reserve(ledger.request(price_id=v.price))
    assert v.policy()['risk_microyuan'] == ledger.budget()['held'] == 0
    with ledger.pg.admin.connect() as db:
        assert db.scalar(sa.text('SELECT count(*) FROM tasks')) == 0

    row = v.reserve(MICROYUAN)
    args = prepare(ledger, row)
    with pytest.raises(BillingBlocked), v.transaction(approval=stale) as repo:
        repo.authorize_send(*args)
    with v.transaction() as repo:
        repo.authorize_send(*args)
    request = (row['id'], uuid4(), {'input_tokens': 1}, args[2], WORKER)
    with pytest.raises(BillingBlocked), v.transaction(approval=stale) as repo:
        repo.consume_permit(*request)
    with v.transaction() as repo:
        permit = repo.consume_permit(*request)
    assert permit['expires_at'] == min(row['expires_at'], v.policy()['active_until'])
    assert v.policy()['risk_microyuan'] == MICROYUAN


def test_adjusting_pause_keeps_prior_holds_across_pools(ledger, validation):
    v = validation
    v.install()
    v.activate()
    v.reserve(3 * MICROYUAN)
    asr = uuid4()
    with ledger.pg.admin.begin() as db:
        db.execute(sa.text("""UPDATE billing_control.development_budget SET pause_microyuan=:pause"""),
                   dict(pause=4 * MICROYUAN))
        db.execute(sa.text("""INSERT INTO price_catalog
            (id,provider,model,region,revision,currency,rates,minimum_microyuan,synthetic,effective_at,verified_at)
            VALUES (:id,'fixture','audio','test','1','CNY',
              CAST(:rates AS jsonb),0,false,'2020-01-01',clock_timestamp())"""),
            dict(id=asr, rates='{"audio_duration_ms":{"microyuan":1000,"units":1}}'))
    with v.transaction() as repo:
        repo.reserve(ledger.request(price_id=asr, purpose='asr_live', maximum_units={'audio_duration_ms': 1000},
                                    task_max_microyuan=MICROYUAN))
    assert ledger.budget()['pool_risk'] == {'ai': 3 * MICROYUAN, 'asr': MICROYUAN}
    with pytest.raises(BillingBlocked):
        v.reserve(1)
    assert v.policy()['risk_microyuan'] == 4 * MICROYUAN


def test_partial_unknown_and_overrun_survive_expiry_and_reconciliation(ledger, validation):
    v = validation
    v.install()
    v.activate()
    row = v.reserve(60 * MICROYUAN)
    args = prepare(ledger, row)
    with v.transaction() as repo:
        repo.authorize_send(*args)
    with v.transaction() as repo:
        repo.reconcile(row['id'], measurement(row, quantity=20 * MICROYUAN, final=False))
        repo.reconcile(row['id'], measurement(row, revision=2, quantity=None))
    assert ledger.budget()['unknown'] == 40 * MICROYUAN
    assert v.policy()['risk_microyuan'] == 60 * MICROYUAN
    following = next_cycle(ledger)
    with pytest.raises(BillingBlocked):
        v.reserve(20 * MICROYUAN + 1, at=following)
    v.activate(expired=True)
    usage = measurement(row, revision=3, quantity=101 * MICROYUAN)
    with reconciliation_transaction(ledger.pg.reconciler, ledger.owner.owner_id) as repo:
        for _ in range(2):
            repo.reconcile(row['id'], usage)
        receipt = repo.connection.scalar(sa.text('SELECT id FROM usage_receipts WHERE metric_revision=3'))
    assert v.policy()['risk_microyuan'] == 101 * MICROYUAN
    v.activate('c' * 64)
    with pytest.raises(BillingBlocked):
        v.reserve(1, at=following)
    with reconciliation_transaction(ledger.pg.reconciler, ledger.owner.owner_id) as repo:
        repo.reconcile(row['id'], measurement(row, revision=4, quantity=79 * MICROYUAN,
                                              adjustment_of=receipt))
    assert v.policy()['risk_microyuan'] == 79 * MICROYUAN
    v.reserve(MICROYUAN, at=following)
    assert v.policy()['risk_microyuan'] == 80 * MICROYUAN


def test_missing_meter_preserves_observed_overrun_across_months(ledger, validation):
    from dataclasses import replace

    v = validation
    v.install()
    v.activate()
    price = uuid4()
    with ledger.pg.admin.begin() as db:
        db.execute(sa.text("""INSERT INTO price_catalog
            (id,provider,model,region,revision,currency,rates,minimum_microyuan,synthetic,effective_at,verified_at)
            VALUES (:id,'fixture','two-meters','test','1','CNY',
              CAST(:rates AS jsonb),0,false,'2020-01-01',clock_timestamp())"""),
            dict(id=price, rates='{"input_tokens":{"microyuan":1,"units":2},'
                                 '"output_tokens":{"microyuan":2,"units":3}}'))
    with v.transaction() as repo:
        row = dict(repo.reserve(ledger.request(price_id=price, task_max_microyuan=30 * MICROYUAN,
            maximum_units={'input_tokens': 20 * MICROYUAN, 'output_tokens': 30 * MICROYUAN})))
    args = prepare(ledger, row)
    with v.transaction() as repo:
        repo.authorize_send(*args)
    prior = replace(measurement(row, final=False),
                    quantities={'input_tokens': 2 * MICROYUAN, 'output_tokens': 3 * MICROYUAN})
    over = measurement(row, revision=2, quantity=120 * MICROYUAN + 1)
    with v.transaction() as repo:
        repo.reconcile(row['id'], prior)
        repo.reconcile(row['id'], measurement(row, revision=3, quantity=None))
    assert v.policy()['risk_microyuan'] == 30 * MICROYUAN
    with v.transaction() as repo:
        repo.reconcile(row['id'], over)
    assert v.policy()['risk_microyuan'] == 80 * MICROYUAN + 1
    with v.transaction() as repo:
        repo.reconcile(row['id'], measurement(row, revision=4, quantity=None))
    # Known ¥3 plus ¥77.000001 pending. The missing output meter retains
    # its original upper bound. A blank later receipt cannot reset the risk.
    budget = ledger.budget()
    assert budget['settled'] == 3 * MICROYUAN
    assert budget['unknown'] == 77 * MICROYUAN + 1
    assert v.policy()['risk_microyuan'] == 80 * MICROYUAN + 1
    following = next_cycle(ledger)
    with pytest.raises(BillingBlocked):
        v.reserve(1, at=following)
    final = replace(over, revision=5, quantities={**over.quantities, 'output_tokens': 3 * MICROYUAN})
    with reconciliation_transaction(ledger.pg.reconciler, ledger.owner.owner_id) as repo:
        repo.reconcile(row['id'], final)
    assert ledger.budget()['unknown'] == 0
    assert v.policy()['risk_microyuan'] == 62 * MICROYUAN + 1
    v.reserve(18 * MICROYUAN - 1, at=following)
    assert v.policy()['risk_microyuan'] == 80 * MICROYUAN
