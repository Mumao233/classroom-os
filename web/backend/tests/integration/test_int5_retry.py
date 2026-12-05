"""INT-5 explicit AI retry admission, ledger risk and frozen batch provenance."""
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from threading import Barrier
from uuid import UUID, uuid4

import pytest
from sqlalchemy import text

from classroom_web.domain.billing import BillingBlocked, QuotaExceeded, Usage
from classroom_web.domain.data import NotFound
from classroom_web.domain.qa import ProviderFailure, QaRejected
from classroom_web.domain.tasks import IdempotencyMismatch
from classroom_web.infrastructure.generation_retry import retry_generation
from classroom_web.infrastructure.qa_provider import FakeProvider
from classroom_web.infrastructure.qa_repository import PgQaRepository
from classroom_web.infrastructure.review_generation import PgReviewGenerationRepository
from test_billing_integration import fee_control, pg
from test_persistent_tasks import persisted, scheduler, task_db
from test_pr07a_recovery import (
    billed_qa, execute_question, fee_state, prepare_question, qa, qa_worker, question_row, send_intent, switch,
)
from test_pr07b_batches import (
    RecordingProvider, billed_batch_review, isolate_batch_queue, root_state, summary_revision,
)
from test_pr07b_recovery import billed_review, execute_review, prepare_review, review, review_worker


def unknown_question(context):
    plan = prepare_question(context)
    task = execute_question(context, plan)
    # A post-consumption response under a new execute key neither replaces nor
    # duplicates the consent recorded by the single original execution.
    assert execute_question(context, plan, uuid4()).id == task.id
    worker = qa_worker(context, billing=context.billing)
    claim, attempt, _ = send_intent(context, task, worker)
    with context.database.transaction(context.owner) as tx:
        tx.tasks.mark_unknown(task.id, attempt.id, claim.lease_token, worker.worker_id)
        assert tx.tasks.reconcile_result(task.id, uuid4()).state == 'unknown'
    context.billing.synchronize(context.owner.owner_id, task.id)
    return task, dict(original_attempt_id=str(attempt.id), reason='synthetic retry', confirm_duplicate_billing=True)


def retry(context, task, body, *, key=None, owner=None, config=None):
    with context.database.transaction(owner or context.owner) as tx:
        repo = PgReviewGenerationRepository(tx) if task.kind == 'review_summary' else PgQaRepository(tx)
        return retry_generation(repo, task.id, body, key or uuid4(), config or context.config)


@pytest.mark.parametrize('same_key', [False, True])
def test_unknown_race_retains_original_and_reserves_once(billed_qa, owners, same_key):
    context = billed_qa
    task, body = unknown_question(context)
    original_fee = fee_state(context, task)
    assert original_fee['state'] == 'unknown' and original_fee['unknown'] > 0
    with pytest.raises(QaRejected, match='VALIDATION_FAILED'):
        retry(context, task, body | dict(confirm_duplicate_billing=False))
    with pytest.raises(QaRejected, match='REVISION_CONFLICT'):
        retry(context, task, body | dict(original_attempt_id=str(uuid4())))
    with pytest.raises((NotFound, QaRejected)):
        retry(context, task, body, owner=owners.b)
    keys = [uuid4(), uuid4()]
    if same_key:
        keys[1] = keys[0]
    start = Barrier(2)

    def submit(key):
        start.wait(timeout=10)
        try:
            return retry(context, task, body, key=key)
        except QaRejected as error:
            assert error.code == 'REVISION_CONFLICT'
            return None

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(submit, keys))
    accepted = [(key, result) for key, result in zip(keys, results) if result]
    assert len(accepted) == (2 if same_key else 1)
    assert len({result.id for _, result in accepted}) == 1
    key, successor = accepted[0]
    assert successor.parent_task_id == task.id
    assert retry(context, task, body, key=key).id == successor.id
    with pytest.raises(IdempotencyMismatch):
        retry(context, task, body | dict(reason='different confirmation'), key=key)
    assert len(persisted(context.pg, 'tasks', parent_task_id=task.id)) == 1
    attempts = persisted(context.pg, 'task_attempts', task_id=successor.id)
    assert len(attempts) == 1 and attempts[0]['duplicate_billing_ack']
    assert str(attempts[0]['id']) != body['original_attempt_id']
    new_fee = fee_state(context, successor)
    assert new_fee['state'] == 'reserved' and new_fee['quota_root_id'] is None
    assert new_fee['id'] != original_fee['id']
    assert fee_state(context, task)['unknown'] == original_fee['unknown']
    assert question_row(context, successor)['id'] != question_row(context, task)['id']
    assert question_row(context, successor)['snapshot_id'] == question_row(context, task)['snapshot_id']
    provider = FakeProvider()
    assert qa_worker(context, provider, billing=context.billing).run_once()
    assert provider.calls == 1 and fee_state(context, successor)['state'] == 'settled'
    assert question_row(context, successor)['answer_markdown']
    assert question_row(context, task)['answer_markdown'] is None
    with context.database.transaction(context.owner) as tx:
        PgQaRepository(tx).revoke_source(context.source.source_id)
    with pytest.raises((NotFound, QaRejected)):
        retry(context, task, body, key=key)


def test_saved_late_reply_is_reconciled_before_a_retry_is_admitted(billed_qa):
    context = billed_qa
    task, body = unknown_question(context)
    attempt_id = UUID(body['original_attempt_id'])
    with context.database.transaction(context.owner) as tx:
        tx.tasks.store_result(task.id, attempt_id, 'not a synthetic json answer')
    with pytest.raises(QaRejected, match='REVISION_CONFLICT'):
        retry(context, task, body)
    assert persisted(context.pg, 'tasks', parent_task_id=task.id) == []
    with context.database.transaction(context.owner) as tx:
        assert tx.tasks.reconcile_result(task.id, uuid4()).state == 'failed'
    # A validated invalid reply leaves the attempt open to an explicit retry, also when
    # the deployment configures the price as a UUID object.
    successor = retry(context, task, body, config=context.config | dict(price_id=UUID(str(context.config['price_id']))))
    assert successor.parent_task_id == task.id


def test_expiry_price_switch_and_quota_fail_before_successor(billed_qa, monkeypatch):
    context = billed_qa
    task, body = unknown_question(context)
    with pytest.raises(QaRejected, match='PLAN_CHANGED'):
        retry(context, task, body, config=context.config | dict(price_version='changed'))
    clock = PgQaRepository._now
    with monkeypatch.context() as frozen:
        frozen.setattr(PgQaRepository, '_now', lambda repo: clock(repo) + timedelta(minutes=11))
        with pytest.raises(QaRejected, match='PLAN_EXPIRED'):
            retry(context, task, body)
    switch(context.fee_control, False)
    try:
        with pytest.raises(BillingBlocked):
            retry(context, task, body)
    finally:
        switch(context.fee_control, True)
    with context.pg.admin.begin() as connection:
        connection.execute(text('''UPDATE quota_periods SET limit_value=1 WHERE owner_id=:owner
            AND resource='interactive_month_count' '''), {'owner': context.owner.owner_id})
    with pytest.raises(QuotaExceeded):
        retry(context, task, body)
    assert fee_state(context, task)['state'] == 'unknown'
    assert persisted(context.pg, 'tasks', parent_task_id=task.id) == []


def test_failed_unsent_requires_user_but_no_duplicate_charge_confirmation(billed_qa):
    context = billed_qa
    task = execute_question(context, prepare_question(context))
    provider = FakeProvider()
    provider.model = 'changed-before-send'
    assert qa_worker(context, provider, billing=context.billing).run_once() and provider.calls == 0
    assert fee_state(context, task)['state'] == 'released'
    attempt, = persisted(context.pg, 'task_attempts', task_id=task.id)
    assert attempt['submitted_at'] is None
    successor = retry(context, task, dict(original_attempt_id=str(attempt['id']),
        reason='explicitly run the synthetic attempt', confirm_duplicate_billing=False))
    assert successor.parent_task_id == task.id and fee_state(context, successor)['state'] == 'reserved'


def test_queued_and_failed_without_attempt_are_conflicts(billed_qa):
    context = billed_qa
    task = execute_question(context, prepare_question(context))
    body = dict(original_attempt_id=str(uuid4()), reason='synthetic', confirm_duplicate_billing=True)
    with pytest.raises(QaRejected, match='REVISION_CONFLICT'):
        retry(context, task, body)
    worker = 'int5-no-attempt'
    claim, = context.scheduler.claim(worker, 30, 1, schema_version='pr07a-1')
    assert claim.id == task.id
    with context.database.transaction(context.owner) as tx:
        tx.tasks.fail_unsent(task.id, claim.lease_token, worker, 'PROVIDER_CONFIG_CHANGED')
    context.billing.synchronize(context.owner.owner_id, task.id)
    assert not persisted(context.pg, 'task_attempts', task_id=task.id)
    with pytest.raises(QaRejected, match='REVISION_CONFLICT'):
        retry(context, task, body)


def test_failed_submitted_attempt_with_final_zero_fee(billed_qa):
    context = billed_qa
    task = execute_question(context, prepare_question(context))
    worker = qa_worker(context, FakeProvider(output='{}', missing_usage=True), billing=context.billing)
    assert worker.run_once()
    attempt, = persisted(context.pg, 'task_attempts', task_id=task.id)
    assert attempt['submitted_at'] is not None and attempt['state'] == 'failed'
    context.billing.completed(context.owner.owner_id, task.id, Usage(provider_request_id='synthetic-zero',
        meter='tokens', revision=1, quantities={'input_tokens': 0, 'output_tokens': 0}, final=True))
    assert fee_state(context, task)['settled_microyuan'] == 0
    successor = retry(context, task, dict(original_attempt_id=str(attempt['id']),
        reason='retry after confirmed zero charge', confirm_duplicate_billing=False))
    assert fee_state(context, successor)['state'] == 'reserved'


def test_retry_last_batch_merges_prior_successes_without_resending(billed_batch_review):
    context = billed_batch_review
    plan = prepare_review(context)
    count = plan['estimated_batches']
    assert count >= 2
    root = execute_review(context, plan)
    provider = RecordingProvider()
    worker = review_worker(context, provider, billing=context.billing)
    for _ in range(count - 1):
        assert worker.run_once()
    provider.output = '{}'
    assert worker.run_once() and provider.calls == count
    with context.database.transaction(context.owner) as tx:
        repo = PgReviewGenerationRepository(tx)
        old = repo.task_view(root.id)
        assert old['state'] == 'failed' and old['batch_tasks'][-1]['state'] == 'failed'
        failed = tx.tasks.get(UUID(old['batch_tasks'][-1]['task_id']))
        attempt = tx.tasks._attempt(failed.id)
    body = dict(original_attempt_id=str(attempt.id), reason='retry only the invalid batch', confirm_duplicate_billing=True)
    key = uuid4()
    successor = retry(context, root, body, key=key)
    assert retry(context, root, body, key=key).id == successor.id
    assert successor.parent_task_id == root.id
    assert fee_state(context, successor)['quota_root_id'] == fee_state(context, root)['id']
    provider.output = None
    assert worker.run_once() and provider.calls == count + 1
    assert [entry.alias for entry in provider.requests[-1].selection.entries] == old['batch_tasks'][-1]['source_ids']
    assert root_state(context, root)['state'] == 'failed' and root_state(context, successor)['state'] == 'succeeded'
    with context.database.transaction(context.owner) as tx:
        view = PgReviewGenerationRepository(tx).task_view(successor.id)
        assert view['batch_tasks'][:-1] == old['batch_tasks'][:-1]
        assert view['batch_tasks'][-1]['task_id'] == str(successor.id)
        assert view['batch_tasks'][-1]['state'] == 'succeeded'
    doc, revision = summary_revision(context, successor)
    assert doc['adopted_revision_id'] is None and revision['generation_task_id'] == str(successor.id)
    assert revision['source_snapshot_id'] == plan['source_snapshot']['id']
    assert len(revision['structured_content']['notes']) == count


def test_retry_first_batch_cannot_submit_unstarted_slots(billed_batch_review):
    context = billed_batch_review
    plan = prepare_review(context)
    assert plan['estimated_batches'] > 1
    root = execute_review(context, plan)
    provider = RecordingProvider()
    provider.output = '{}'
    worker = review_worker(context, provider, billing=context.billing)
    assert worker.run_once() and provider.calls == 1
    attempt, = persisted(context.pg, 'task_attempts', task_id=root.id)
    successor = retry(context, root, dict(reason='confirm one batch only',
        original_attempt_id=str(attempt['id']), confirm_duplicate_billing=True))
    provider.output = None
    assert worker.run_once() and provider.calls == 2
    with context.database.transaction(context.owner) as tx:
        state = PgReviewGenerationRepository(tx).task_view(successor.id)
        assert state['error_code'] == 'BATCHES_INCOMPLETE'
        assert state['state'] == 'failed' and state['result_id'] is None
        assert state['batch_tasks'][0]['state'] == 'succeeded'
        assert all(batch['state'] == 'planned' and batch['task_id'] is None
                   for batch in state['batch_tasks'][1:])
    assert not worker.run_once() and provider.calls == 2


@pytest.mark.parametrize('recovery', ['worker', 'reconcile'])
def test_superseded_root_closes_when_its_late_result_arrives(billed_batch_review, recovery):
    context = billed_batch_review
    plan = prepare_review(context)
    assert plan['estimated_batches'] > 1
    root = execute_review(context, plan)

    class Delayed(RecordingProvider):
        late = None

        def generate(self, request):
            reply = super().generate(request)
            if self.late is None:
                self.late = request, reply
                raise ProviderFailure('TIMEOUT', retryable=True, may_have_charged=True)
            return reply

    provider = Delayed()
    worker = review_worker(context, provider, billing=context.billing)
    assert worker.run_once() and root_state(context, root)['state'] == 'unknown'
    request, reply = provider.late
    successor = retry(context, root, dict(reason='confirm the unknown batch once more',
        original_attempt_id=str(request.attempt_id), confirm_duplicate_billing=True))
    with context.database.transaction(context.owner) as tx:
        tx.tasks.store_result(request.task_id, request.attempt_id, reply.raw_output)
    if recovery == 'reconcile':
        with context.database.transaction(context.owner) as tx:
            PgReviewGenerationRepository(tx).reconcile(root.id, uuid4())
    for _ in range(6):
        worker.run_once()
    closed = root_state(context, root)
    assert (closed['state'], closed['error_code']) == ('failed', 'BATCHES_INCOMPLETE')
    assert provider.calls == 2  # the unknown attempt and its one explicit successor
    assert persisted(context.pg, 'provider_results', attempt_id=request.attempt_id)
    assert root_state(context, successor)['error_code'] == 'BATCHES_INCOMPLETE'
    assert persisted(context.pg, 'tasks', parent_task_id=root.id, state='queued') == []


def test_single_summary_retry_chain_shares_one_quota(billed_review):
    context = billed_review
    plan = prepare_review(context)
    assert plan['estimated_batches'] == 1
    root = execute_review(context, plan)
    provider = RecordingProvider()
    provider.output = '{}'
    worker = review_worker(context, provider, billing=context.billing)
    original_reservation = fee_state(context, root)['id']
    previous = root
    for _ in range(2):
        assert worker.run_once()
        attempt, = persisted(context.pg, 'task_attempts', task_id=previous.id)
        successor = retry(context, previous, dict(original_attempt_id=str(attempt['id']),
            reason='explicit retry for this single batch', confirm_duplicate_billing=True))
        assert successor.parent_task_id == previous.id
        assert fee_state(context, successor)['quota_root_id'] == original_reservation
        previous = successor
    provider.output = None
    assert worker.run_once() and provider.calls == 3
    assert summary_revision(context, previous)[1]['generation_task_id'] == str(previous.id)
