"""Explicit, ledger-backed AI retries. All work runs in the caller's owner UoW."""
from uuid import UUID, uuid4

from ..domain.billing import BillingBlocked, ReservationRequest, period
from ..domain.qa import QaRejected
from .qa_repository import _hash, _json


def _original_attempt(repo, task, attempt_id, batches):
    row = repo._rows('''SELECT task_id FROM task_attempts WHERE owner_id=:owner AND id=:id''',
                     id=attempt_id).one_or_none()
    eligible = {batch['task_id'] for batch in batches} if batches else {task.id}
    if row is None or row['task_id'] not in eligible:
        raise QaRejected('REVISION_CONFLICT', 409)
    selected = repo.tx.tasks._load(row['task_id'], lock=True)
    attempt = repo.tx.tasks._attempt(selected.id, lock=True)
    if (selected.state not in ('failed', 'unknown') or attempt is None or attempt.id != attempt_id
            or (batches and repo._completed_batch(selected.id) is not None)):
        raise QaRejected('REVISION_CONFLICT', 409)
    # A late reply that is saved but not yet validated may complete this attempt
    # locally (reconcileTask) without another submission or reservation. Only a
    # validated invalid or conflicting result leaves the attempt open to a retry.
    _, saved = repo.tx.tasks._saved_result([attempt])
    if saved is not None and saved['validation_status'] == 'pending' and saved['conflict_sha256'] is None:
        raise QaRejected('REVISION_CONFLICT', 409)
    return selected, attempt


def _confirm_plan(repo, task, plan, config):
    if plan['expires_at'] <= repo._now():
        raise QaRejected('PLAN_EXPIRED', 409)
    if plan['config'] != repo._config(config):
        raise QaRejected('PLAN_CHANGED', 409)
    previous = repo._rows('''SELECT consent_task_id FROM generation_retry_intents
        WHERE owner_id=:owner AND successor_plan_id=:plan''', plan=task.plan_id).one_or_none()
    origin = previous['consent_task_id'] if previous else task.id
    receipt = repo._rows('''SELECT response_body->'execution_consent' AS consent
        FROM operation_receipts WHERE owner_id=:owner AND operation='executeGeneration'
        AND resource_id=:task AND response_body ? 'execution_consent' ''', task=origin).one_or_none()
    view = repo.plan(plan['id'])
    if receipt is None:
        raise QaRejected('PLAN_CHANGED', 409)
    consent = receipt['consent']
    if (consent['confirm_images'] != view['contains_images']
            or (view['source_status'] == 'changed' and not consent['confirm_original_snapshot'])
            or (not view['source_snapshot']['scope_complete'] and not consent['confirm_partial_scope'])):
        raise QaRejected('PLAN_CHANGED', 409)
    if not config['billing_required']:
        raise BillingBlocked('retry requires an independent reservation')
    price = repo.tx.billing._price(UUID(config['price_id']))
    destination = config['destination']
    if (not price.synthetic or price.provider != destination['provider'] or price.model != destination['model']
            or price.region != destination['region'] or price.revision != config['price_version']):
        raise QaRejected('PLAN_CHANGED', 409)
    return origin


def _manifest(repo, successor, plan, batches, selected):
    # Physical slot zero is the submitting root in the PR-07b protocol.
    # Preserve logical indices and exact source aliases from the frozen plan.
    ordered = sorted(batches, key=lambda b: b['task_id'] != selected.id)
    for slot, batch in enumerate(ordered):
        reused = None
        if slot and batch['task_id'] is not None:
            if repo._completed_batch(batch['task_id']) is None:
                raise QaRejected('REVISION_CONFLICT', 409)
            reused = batch.get('reused_batch_id') or batch['id']
        repo._rows('''INSERT INTO review_batches(id,owner_id,plan_id,class_session_id,
            batch_index,frozen_batch_index,snapshot_id,source_keys,reused_batch_id,task_id,child_plan_id)
            VALUES(:id,:owner,:plan,:classroom,:slot,:index,:snapshot,CAST(:keys AS jsonb),
            :reused,:task,:child_plan)''', id=uuid4(), plan=successor.plan_id, classroom=successor.class_session_id,
            slot=slot, index=batch['batch_index'], snapshot=plan['snapshot_id'], keys=_json(batch['source_keys']),
            reused=reused, task=successor.id if slot == 0 else None, child_plan=successor.plan_id if slot == 0 else None)


def _billing_risk(selected, attempt, original):
    if selected.state == 'unknown' or attempt.provider_outcome == 'unknown':
        return True
    if original and original['state'] == 'settled':
        return original['settled_microyuan'] != 0
    return bool(selected.may_have_charged or attempt.submitted_at
                or (original and original['state'] in ('submitted', 'unknown')))


def retry_generation(repo, task_id, body, op_id, config):
    """Return the single successor for an exact, explicitly confirmed attempt."""
    repo._serialize()
    # One normalized configuration for comparison, price lookup and reservation.
    config = repo._config(config)
    task = repo.tx.tasks.get(task_id)
    if task.schema_version not in ('pr07a-1', 'pr07b-1'):
        raise QaRejected('REVISION_CONFLICT', 409)
    repo.task_view(task_id)
    plan = repo._plan_row(task.plan_id)
    repo.validate_target(task.class_session_id, plan['request'])
    digest = _hash(dict(task_id=str(task_id), body=body))
    old = repo.tx.receipts.lock_and_get('retryTask', op_id, digest)
    if old:
        repo.task_view(old['resource_id'])
        return repo.tx.tasks.get(old['resource_id'])
    if (not isinstance(body.get('reason'), str) or not body['reason'].strip() or len(body['reason']) > 500
            or type(body.get('confirm_duplicate_billing')) is not bool):
        raise QaRejected('VALIDATION_FAILED', 422)
    try:
        attempt_id = UUID(body['original_attempt_id'])
    except (ValueError, KeyError, TypeError, AttributeError):
        raise QaRejected('VALIDATION_FAILED', 422) from None
    # Match ledger lock order with concurrent settlement. Recheck task state
    # under row lock so late recovery cannot race the retry decision.
    if plan['config']['billing_required']:
        repo.tx.billing._budget(period(repo._now())[0])
    task = repo.tx.tasks._load(task_id, lock=True)
    if task.state not in ('failed', 'unknown'):
        raise QaRejected('REVISION_CONFLICT', 409)
    batches = repo._batches(task.plan_id) if task.kind == 'review_summary' else []
    selected, attempt = _original_attempt(repo, task, attempt_id, batches)
    exists = repo._rows('''SELECT 1 FROM generation_retry_intents
        WHERE owner_id=:owner AND original_attempt_id=:id''', id=attempt.id).first()
    if exists:
        raise QaRejected('REVISION_CONFLICT', 409)
    original = repo.tx.billing.for_task(selected.id) if plan['config']['billing_required'] else None
    if _billing_risk(selected, attempt, original) and not body['confirm_duplicate_billing']:
        raise QaRejected('VALIDATION_FAILED', 422)
    origin = _confirm_plan(repo, task, plan, config)
    if original is None:
        raise BillingBlocked('original reservation is unavailable')
    active = repo._rows('''SELECT count(*) AS n FROM tasks WHERE owner_id=:owner
        AND schema_version IN ('pr07a-1','pr07b-1') AND state IN ('queued','running','unknown','cancel_requested')''').one()['n']
    if active >= 4:
        raise QaRejected('RATE_LIMITED', 429)
    successor_plan = uuid4()
    cloned = repo._rows('''INSERT INTO generation_plans(id,owner_id,class_session_id,snapshot_id,kind,created_at,
        plan_hash,request,config,expires_at) SELECT :id,owner_id,class_session_id,snapshot_id,kind,statement_timestamp(),
        plan_hash,request,config,expires_at FROM generation_plans WHERE owner_id=:owner AND id=:original
        AND expires_at>statement_timestamp() RETURNING id''', id=successor_plan, original=plan['id']).first()
    if cloned is None:
        raise QaRejected('PLAN_EXPIRED', 409)
    repo._rows('''INSERT INTO generation_retry_intents(owner_id,original_attempt_id,parent_task_id,
        consent_task_id,successor_plan_id) VALUES(:owner,:attempt,:parent,:origin,:plan)''',
        attempt=attempt.id, parent=task.id, origin=origin, plan=successor_plan)
    quota_root = None
    if task.kind == 'review_summary':
        quota_root = original['quota_root_id'] or (None if original['state'] == 'released' else original['id'])
    reservation = repo.tx.billing.reserve(ReservationRequest(op_id=successor_plan, purpose=task.kind,
        price_id=UUID(config['price_id']), maximum_units=dict(original['maximum_units']),
        task_max_microyuan=config['maximum_cost_microyuan'], input_ref=task.input_ref,
        class_session_id=task.class_session_id, quota_root_id=quota_root, schema_version=task.schema_version,
        plan_id=successor_plan, parent_task_id=task.id, original_attempt_id=attempt.id))
    successor = repo.tx.tasks.get(reservation['task_id'])
    repo._rows('''UPDATE generation_plans SET consumed_task_id=:task,consumed_at=clock_timestamp()
        WHERE owner_id=:owner AND id=:plan''', task=successor.id, plan=successor_plan)
    repo._rows('''INSERT INTO task_attempts(id,owner_id,task_id,attempt_number,state,provider_outcome,
        duplicate_billing_ack) VALUES(:id,:owner,:task,1,'planned','not_submitted',:ack)''',
        id=uuid4(), task=successor.id, ack=body['confirm_duplicate_billing'])
    if batches:
        _manifest(repo, successor, plan, batches, selected)
    else:
        repo.created_task(successor, repo._plan_row(successor_plan))
    if plan['expires_at'] <= repo._now():
        raise QaRejected('PLAN_EXPIRED', 409)
    repo._remember('retryTask', op_id, digest, 'task', successor.id, 202)
    return successor
