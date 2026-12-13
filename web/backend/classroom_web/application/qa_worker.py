"""Bounded question execution over the existing persistent task engine.

The release composition permits deterministic simulated providers. Every send
intent commits before provider I/O. Saved output is validated and published
locally, including after an expired lease or a process restart.
"""
from contextlib import contextmanager
from uuid import uuid4

from sqlalchemy import text

from ..domain.billing import BillingBlocked
from ..domain.data import Gone, InactiveOwner, NotFound, OwnerContext, RevisionConflict
from ..domain.qa import ProviderReply, ProviderRequest, QaRejected
from ..domain.tasks import ResultConflict, StaleFence, UnsafeRetry
from ..infrastructure.qa_repository import PgQaRepository
from ..infrastructure.explanation_repository import PgExplanationRepository
from .task_worker import TaskWorker


class QaWorker(TaskWorker):
    schema_version = 'pr07a-1'
    purpose = 'ai_question'
    repository_type = PgQaRepository

    def __init__(self, database, scheduler, provider, *, worker_id,
                 billing=None, enabled=False, lease_seconds=30, deletion=None):
        super().__init__(database, scheduler, provider, worker_id=worker_id,
                         lease_seconds=lease_seconds, billing=billing)
        if type(enabled) is not bool:
            raise ValueError('question execution requires an explicit boolean gate')
        self.enabled = enabled
        self.deletion = deletion

    def _admission(self):
        check = getattr(self.deletion, 'admission', None)
        return check() if callable(check) else None

    @contextmanager
    def _generation_transaction(self, owner, admission):
        # Check after obtaining the owner lock, then again before committing.
        # A close/reopen is a new verification, even if it now says ready.
        with self.database.transaction(owner) as tx:
            if admission is None or self._admission() != admission:
                raise StaleFence('deletion admission withdrawn')
            yield tx
            if self._admission() != admission:
                raise StaleFence('deletion admission withdrawn')

    def reconcile_saved(self):
        admission = self._admission()
        if admission is None:
            return 0
        completed = 0
        for claim in self.scheduler.generation_results(schema_version=self.schema_version):
            try:
                with self._generation_transaction(OwnerContext(claim.owner_id), admission) as tx:
                    task = tx.tasks.get(claim.id)
                    if task.schema_version != self.schema_version:
                        continue
                    result = tx.tasks.reconcile_result(task.id, uuid4())
                completed += int(result.state in ('succeeded', 'failed'))
            except StaleFence:
                break
            except (Gone, InactiveOwner, NotFound, RevisionConflict, ResultConflict, QaRejected):
                continue
            finally:
                if self.billing is not None:
                    self.billing.synchronize(claim.owner_id, claim.id)
        return completed

    def _send_intent(self, tx, task, attempt, claim):
        admission = self._admission()
        if admission is None:
            # The gate closed after the claim: nothing is sent; the lapsed lease requeues it.
            return None
        # This rechecks and locks all frozen sources before the send boundary.
        try:
            repository = PgExplanationRepository(tx) if task.kind == 'ai_explanation' else self.repository_type(tx)
            values = repository.worker_input(task.id)
        except QaRejected:
            tx.tasks.fail_unsent(task.id, claim.lease_token, self.worker_id, 'SOURCE_UNAVAILABLE')
            return None
        if self._admission() != admission:
            raise StaleFence('deletion admission withdrawn')
        destination = values['destination']
        if (getattr(self.provider, 'provider', None) != destination['provider']
                or getattr(self.provider, 'model', None) != destination['model']):
            tx.tasks.fail_unsent(task.id, claim.lease_token, self.worker_id,
                                 'PROVIDER_CONFIG_CHANGED')
            return None
        tx.connection.execute(text('''UPDATE task_attempts SET provider=:provider,
            model=:model,price_revision=:price WHERE owner_id=:owner AND task_id=:task
            AND id=:attempt AND submitted_at IS NULL'''), dict(
                provider=destination['provider'], model=destination['model'],
                price=values['config']['price_version'], owner=task.owner_id,
                task=task.id, attempt=attempt.id))
        if self.billing is None:
            if values['reservation_id'] is not None:
                raise BillingBlocked('reserved questions require billing lifecycle hooks')
            tx.tasks.mark_submitting(task.id, attempt.id, claim.lease_token, self.worker_id)
        else:
            self.billing.before_submit(tx, task, attempt, claim, self.worker_id)
        return ProviderRequest(task_id=task.id, attempt_id=attempt.id,
            owner_id=task.owner_id, question=values['question'], selection=values['selection'],
            max_output_tokens=values['config']['max_output_tokens'],
            purpose='ai_explanation' if task.kind == 'ai_explanation' else self.purpose)

    def _unknown(self, owner, claim, attempt):
        with self.database.transaction(owner) as tx:
            tx.tasks.mark_unknown(claim.id, attempt.id, claim.lease_token, self.worker_id)

    def run_once(self):
        if not self.enabled:
            return False
        admission = self._admission()
        if admission is None:
            return False
        self.recover_expired()
        reconciled = self.reconcile_saved()
        if self._admission() != admission:
            return bool(reconciled)
        claims = self.scheduler.claim(self.worker_id, self.lease_seconds, 1,
                                      schema_version=self.schema_version)
        if not claims:
            return bool(reconciled)
        claim = claims[0]
        owner = OwnerContext(claim.owner_id)
        try:
            with self._generation_transaction(owner, admission) as tx:
                task = tx.tasks.get(claim.id)
                if task.schema_version != self.schema_version:
                    raise UnsafeRetry('question worker requires a question generation plan')
                attempt = tx.tasks.prepare_attempt(task.id, claim.lease_token, self.worker_id)
            if attempt.raw_output_ref is None:
                with self._generation_transaction(owner, admission) as tx:
                    request = self._send_intent(tx, task, attempt, claim)
                if request is None:
                    return True
                # The intent is durable. Never call the provider under an old
                # verification, clear that intent or make it eligible for resend.
                if self._admission() != admission:
                    self._unknown(owner, claim, attempt)
                    return True
                # No surrounding transaction, SDK retry, or fallback provider.
                try:
                    reply = self.provider.generate(request)
                    if not isinstance(reply, ProviderReply):
                        raise ValueError('provider returned an invalid envelope')
                except Exception:
                    self._unknown(owner, claim, attempt)
                    return True
                try:
                    try:
                        with self.database.transaction(owner) as tx:
                            result = tx.tasks.store_result(task.id, attempt.id, reply.raw_output)
                    finally:
                        # Usage belongs to the already authorized execution.
                        # Revoked source access or a failed body transaction
                        # cannot prevent the metadata-only ledger receiving it.
                        if self.billing is not None:
                            self.billing.completed(claim.owner_id, claim.id, reply.usage)
                except (ValueError, TypeError):
                    self._unknown(owner, claim, attempt)
                    return True
                if result.conflict_sha256 is not None:
                    return True
            # The durable reply and usage above survive a rollback here. Only
            # publication waits for reconciliation under a valid verification.
            with self._generation_transaction(owner, admission) as tx:
                tx.tasks.publish_result(task.id, attempt.id, claim.lease_token, self.worker_id)
        except (StaleFence, Gone, NotFound, InactiveOwner, UnsafeRetry,
                ResultConflict, RevisionConflict, BillingBlocked, QaRejected):
            # Committed intent is never cleared. Recovery has the authoritative
            # bytes and charge evidence even when this worker loses its fence.
            pass
        finally:
            if self.billing is not None:
                self.billing.synchronize(claim.owner_id, claim.id)
        return True
