"""INT follow-up K6: real PostgreSQL admission, pausing and fee semantics."""
from types import SimpleNamespace
from uuid import uuid4

import pytest
import sqlalchemy as sa

from classroom_web.application.qa_worker import QaWorker
from classroom_web.application.review_worker import ReviewWorker
from classroom_web.infrastructure.deletion_repository import PgDeletionQueue
from classroom_web.infrastructure.qa_provider import FakeProvider
from classroom_web.infrastructure.qa_repository import PgQaRepository
from classroom_web.infrastructure.review_provider import FakeReviewProvider
from classroom_web.infrastructure.review_repository import PgReviewRepository
from classroom_web.test_support import SYNTHETIC_PASSWORD
from test_billing_integration import fee_control
from test_persistent_tasks import expire, persisted, scheduler, task_db
from test_pr07a_recovery import billed_qa, fee_state, pg, qa, qa_worker, question_row, question_task, send_intent
from test_pr07b_batches import billed_batch_review, drain, fee_family, saved_results, task_family
from test_pr07b_recovery import (
    assert_one_publication, billed_review, execute_review, prepare_review, review, review_task, revisions,
)


@pytest.fixture
def gate(pg):
    # Use the restricted queue's real admission token. No ledger or object service
    # is simulated here: this module exercises the PostgreSQL fence itself.
    name = 'pr02a_gate_' + uuid4().hex
    with pg.admin.begin() as connection:
        connection.exec_driver_sql(f'CREATE ROLE "{name}" LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS')
        connection.exec_driver_sql(f'GRANT classroom_web_deletion_worker TO "{name}"')
    url = pg.runtime_url.set(username=name, password=SYNTHETIC_PASSWORD)
    queue = PgDeletionQueue(url.render_as_string(hide_password=False))
    try:
        reopen(queue)
        yield queue
    finally:
        queue.dispose()
        with pg.admin.begin() as connection:
            connection.exec_driver_sql(f'DROP ROLE "{name}"')


def reopen(gate):
    previous = gate.admission()
    assert gate.open_admission(gate.close_admission())
    assert gate.admission() not in (None, previous)


@pytest.mark.parametrize('kind', ['qa', 'review'])
def test_missing_or_closed_admission_prevents_claim(kind, request, gate):
    model = request.getfixturevalue('billed_' + kind)
    task_fn, worker_type, provider_type = ((question_task, QaWorker, FakeProvider) if kind == 'qa'
                                          else (review_task, ReviewWorker, FakeReviewProvider))
    task = task_fn(model)
    gate.close_admission()
    for deletion in (None, SimpleNamespace(ready=True), gate):
        worker = worker_type(model.database, model.scheduler, provider_type(), worker_id='not-admitted',
                             enabled=True, billing=model.billing, deletion=deletion)
        assert not worker.run_once() and worker.provider.calls == 0
        assert persisted(model.pg, 'tasks', id=task.id)[0]['state'] == 'queued'
        assert not persisted(model.pg, 'task_attempts', task_id=task.id)
        assert fee_state(model, task)['state'] == 'reserved'


def test_closure_during_source_read_rolls_back_send_intent(billed_qa, gate, monkeypatch):
    model = billed_qa
    task = question_task(model)
    worker = qa_worker(model, billing=model.billing, deletion=gate)
    read = PgQaRepository.worker_input

    def close_during_read(repository, task_id):
        values = read(repository, task_id)
        gate.close_admission()
        return values

    with monkeypatch.context() as patch:
        patch.setattr(PgQaRepository, 'worker_input', close_during_read)
        patch.setattr(model.billing, 'before_submit', lambda *_: pytest.fail('billing invoked after withdrawal'))
        assert worker.run_once()
    assert gate.admission() is None and worker.provider.calls == 0
    attempt, = persisted(model.pg, 'task_attempts', task_id=task.id)
    assert attempt['submitted_at'] is None and attempt['state'] == 'planned'
    assert fee_state(model, task)['state'] == 'reserved'
    expire(model.pg, task.id)
    reopen(gate)
    assert worker.run_once() and worker.provider.calls == 1
    assert question_row(model, task)['answer_markdown']
    assert fee_state(model, task)['state'] == 'settled'


def test_closure_at_intent_commit_keeps_risk_without_provider_io(billed_qa, gate, monkeypatch):
    model = billed_qa
    task = question_task(model)
    worker = qa_worker(model, billing=model.billing, deletion=gate)
    submit = model.billing.before_submit

    def close_at_commit(tx, *args):
        submit(tx, *args)
        # After the last transaction check, before provider I/O. Commit still succeeds.
        sa.event.listen(tx.connection, 'commit', lambda _: gate.close_admission(), once=True)

    monkeypatch.setattr(model.billing, 'before_submit', close_at_commit)
    assert worker.run_once() and gate.admission() is None and worker.provider.calls == 0
    attempt, = persisted(model.pg, 'task_attempts', task_id=task.id)
    assert attempt['submitted_at'] is not None and attempt['provider_outcome'] == 'unknown'
    row = fee_state(model, task)
    assert row['state'] == 'unknown' and row['unknown'] > 0
    reopen(gate)
    assert not worker.run_once() and worker.provider.calls == 0
    assert persisted(model.pg, 'tasks', id=task.id)[0]['state'] == 'unknown'


@pytest.mark.parametrize('kind', ['qa', 'review'])
@pytest.mark.parametrize('missing_usage', [True, False])
def test_reverification_in_flight_holds_publication_without_resending(kind, missing_usage, request, gate, monkeypatch):
    model = request.getfixturevalue('billed_' + kind)
    task_fn, worker_type, provider_type = ((question_task, QaWorker, FakeProvider) if kind == 'qa'
                                          else (review_task, ReviewWorker, FakeReviewProvider))
    task = task_fn(model)
    provider = provider_type(missing_usage=missing_usage)
    generate = provider.generate

    def reverify(request):
        reply = generate(request)
        reopen(gate)
        return reply

    monkeypatch.setattr(provider, 'generate', reverify)
    worker = worker_type(model.database, model.scheduler, provider, worker_id='in-flight',
                         enabled=True, billing=model.billing, deletion=gate)
    assert worker.run_once() and provider.calls == 1
    saved, = saved_results(model, task.id)
    assert saved['validation_status'] == 'pending'
    if kind == 'qa':
        assert question_row(model, task)['answer_markdown'] is None
    else:
        assert not revisions(model, task)
    fee = fee_state(model, task)
    assert fee['state'] == ('unknown' if missing_usage else 'settled')
    assert fee['unknown' if missing_usage else 'settled'] > 0
    expire(model.pg, task.id)
    worker.recover_expired()
    gate.close_admission()
    assert worker.reconcile_saved() == 0
    assert saved_results(model, task.id)[0]['validation_status'] == 'pending'
    reopen(gate)
    assert worker.run_once() and provider.calls == 1
    if kind == 'qa':
        assert question_row(model, task)['answer_markdown']
    else:
        assert_one_publication(model, task)
    assert fee_state(model, task)['state'] == fee['state']
    assert len(persisted(model.pg, 'task_attempts', task_id=task.id)) == 1


def test_saved_unknown_reconciliation_rolls_back_when_verification_changes(billed_qa, gate, monkeypatch):
    model = billed_qa
    task = question_task(model)
    worker = qa_worker(model, billing=model.billing, deletion=gate)
    claim, attempt, reply = send_intent(model, task, worker, save=True)
    model.billing.completed(model.owner.owner_id, task.id, reply.usage)
    with model.database.transaction(model.owner) as tx:
        tx.tasks.mark_unknown(task.id, attempt.id, claim.lease_token, worker.worker_id)
    assert task.id in {item.id for item in model.scheduler.question_results()}
    finish = PgQaRepository.finish

    def reverify_before_commit(repository, task, payload):
        result = finish(repository, task, payload)
        reopen(gate)
        return result

    gate.close_admission()
    assert worker.reconcile_saved() == 0
    reopen(gate)
    proof = gate.admission()
    with monkeypatch.context() as patch:
        patch.setattr(PgQaRepository, 'finish', reverify_before_commit)
        assert worker.reconcile_saved() == 0
    assert gate.admission() not in (None, proof)
    assert question_row(model, task)['answer_markdown'] is None
    assert saved_results(model, task.id)[0]['validation_status'] == 'pending'
    assert worker.reconcile_saved() == 1 and worker.provider.calls == 1
    assert question_row(model, task)['answer_markdown']
    assert fee_state(model, task)['state'] == 'settled'


def test_review_child_pause_and_final_publication_rollback(billed_batch_review, gate, monkeypatch):
    model = billed_batch_review
    plan = prepare_review(model)
    task = execute_review(model, plan)
    provider = FakeReviewProvider()
    worker = ReviewWorker(model.database, model.scheduler, provider, worker_id='multi-batch',
                          enabled=True, billing=model.billing, deletion=gate)
    assert worker.run_once() and provider.calls == 1
    child = task_family(model, task)[1]
    assert child['state'] == 'queued'
    gate.close_admission()
    assert not worker.batch_worker.run_once() and not worker.advance_pending()
    assert provider.calls == 1 and not persisted(model.pg, 'task_attempts', task_id=child['id'])
    assert fee_family(model, task)[1]['state'] == 'reserved'
    reopen(gate)
    publish = PgReviewRepository.publish

    def close_before_commit(repository, *args, **kwargs):
        result = publish(repository, *args, **kwargs)
        gate.close_admission()
        return result

    with monkeypatch.context() as patch:
        patch.setattr(PgReviewRepository, 'publish', close_before_commit)
        for _ in range(plan['estimated_batches'] + 2):
            worker.run_once()
            if gate.admission() is None:
                break
    assert gate.admission() is None and provider.calls == plan['estimated_batches']
    assert not revisions(model, task) and not worker.advance_pending()
    assert all(row['state'] == 'settled' for row in fee_family(model, task))
    reopen(gate)
    assert drain(model, task, worker, plan['estimated_batches'])['state'] == 'succeeded'
    assert len(revisions(model, task)) == plan['estimated_batches'] + 1
    assert provider.calls == plan['estimated_batches']
