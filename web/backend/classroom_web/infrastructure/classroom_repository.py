"""INT-5 owner-scoped reads and writes inside an authenticated transaction."""
from datetime import datetime
from uuid import UUID, uuid4

from sqlalchemy import text

from ..domain.auth import AuthRejected
from ..domain.data import Gone, NotFound, Resource, RevisionConflict
from ..domain.qa import QaRejected
from .asr_repository import PgAsrRepository
from .filetrans_repository import OtherGeneration, PgFiletransRepository
from .media_repository import PgMediaRepository
from .operations_repository import PgOperationsRepository
from .portable_lifecycle import PortableLifecycle
from .qa_repository import PgQaRepository, _hash, _json
from .task_sources import authorized_once


def update_question(tx, question_id, body, key):
    repo = PgQaRepository(tx)
    repo._serialize()
    # Lock ancestors and authorize the exact snapshot before consulting the receipt.
    repo.question(question_id)
    digest = _hash([str(question_id), body])
    receipt = tx.receipts.lock_and_get('updateQuestion', key, digest, require_v4=False)
    row = repo._one('questions', question_id, lock=True)
    if receipt:
        value = repo.question(question_id)
        previous = receipt['response_body']
        if previous['state'] == 'succeeded' and value['state'] != 'succeeded':
            raise NotFound()
        value.update(previous)
        if previous['state'] != 'succeeded':
            value.update(answer_markdown=None, cited_source_ids=[])
        return value
    if row['revision'] != body['base_revision']:
        raise RevisionConflict(row['revision'])
    repo._rows('''UPDATE questions SET understood=:flag, revision=revision+1,
        updated_at=clock_timestamp() WHERE owner_id=:owner AND id=:id''',
        flag=body['understood'], id=question_id)
    value = repo.question(question_id)
    metadata = {k: value[k] for k in ('revision', 'updated_at', 'understood', 'state')}
    repo._rows('''INSERT INTO operation_receipts
        (id,owner_id,operation,op_id,request_hash,resource_type,resource_id,response_status,response_body)
        VALUES(:id,:owner,'updateQuestion',:key,:digest,'question',:target,200,CAST(:body AS jsonb))''',
        id=uuid4(), key=key, digest=digest, target=question_id, body=_json(metadata))
    return value


class ReaderDisabled(AuthRejected):
    """This deployment has the task's reader switched off; its other tasks stay readable."""

    def __init__(self):
        super().__init__('SERVICE_DISABLED', 503)


class ClassroomTaskReader:
    def __init__(self, learning, asr, filetrans, portable):
        self.learning, self.asr = learning, asr
        self.filetrans, self.portable = filetrans, portable

    def detail(self, tx, task_id):
        task = tx.tasks.get(task_id)
        if task.schema_version in ('pr07a-1', 'pr07b-1', 'pr07b-batch-1') and self.learning:
            try:
                repo, config = self.learning.repository(tx, 'getTask', {}, {'task_id': str(task_id)})
            except AuthRejected as error:
                if error.code == 'SERVICE_DISABLED':
                    raise ReaderDisabled() from None
                raise
            if not config.get('enabled'):
                raise ReaderDisabled()
            return repo.task_view(task_id)
        if task.schema_version == 'pr06c-1' and self.filetrans:
            repo = PgFiletransRepository(tx)
            repo.run(task_id)
            self.filetrans.require_ready()
            return repo.task_view(task_id)
        if task.schema_version == 'pr06b-1' and self.asr:
            repo = PgAsrRepository(tx, tx.catalog.owner_id)
            repo.window(task=task_id, lock=False)
            return self.asr.task_view(repo, task_id)
        if task.schema_version == 'pr08c-1' and self.portable:
            life = PortableLifecycle(tx)
            binding = self.portable._binding(life, task_id)
            if binding is None:
                raise NotFound()
            transfer_id = binding['transfer_id']
            if task.kind == 'export':
                media = PgMediaRepository(tx, tx.catalog.owner_id)
                sources = life.sources(transfer_id)
                if not sources:
                    raise NotFound()
                self.portable.transfers._authorize_sources(media, sources)
                self.portable.transfers.authorize_dependencies(life, media, transfer_id)
            else:
                destination = life.rows('''SELECT destination_course_id FROM portable_transfers
                    WHERE owner_id=:owner AND id=:id''', id=transfer_id).one()
                tx.catalog._load(Resource.COURSE, destination['destination_course_id'], share=True)
                # Row security hides a revoked classroom, so name the one the task would return.
                if task.state == 'succeeded':
                    tx.tasks.sources.authorize(binding['result_id'], {'schema_version': 1})
            return self.portable._view(tx, task, binding)
        # Schema 1 tasks predate generation plans. An explanation needs a verifiable snapshot.
        if task.schema_version != '1' or task.kind == 'ai_explanation':
            raise NotFound()
        attempt = tx.tasks._attempt(task_id)
        reservation = None
        if tx.connection.scalar(text("SELECT to_regclass('public.quota_reservations') IS NOT NULL")):
            reservation = tx.billing.for_task(task_id)
        return dict(id=str(task_id), revision=task.revision, created_at=task.created_at.isoformat(),
            updated_at=task.updated_at.isoformat(), kind=task.kind, state=task.state,
            class_session_id=str(task.class_session_id) if task.class_session_id else None,
            parent_task_id=str(task.parent_task_id) if task.parent_task_id else None,
            attempt_id=str(attempt.id) if attempt else None, completed_units=0, total_units=None,
            error_code=task.error_code, source_snapshot_id=None, result_id=None,
            provider_outcome=tx.tasks.provider_outcome(task, attempt),
            may_have_charged=task.may_have_charged,
            maximum_cost_microyuan=str(reservation['reserved_microyuan']) if reservation else '0',
            settled_cost_microyuan=str(reservation['settled_microyuan'])
                if reservation and reservation['settled_microyuan'] is not None else None)

    def page(self, tx, params):
        pages = PgOperationsRepository(tx)
        classroom = UUID(params['class_session_id']) if 'class_session_id' in params else None
        if classroom:
            tx.tasks.sources.authorize(classroom, {'schema_version': 1})
        state = params.get('state')
        scope = ['listTasks', str(classroom), state, 'created_at DESC,id DESC']
        limit = params.get('limit', 50)
        before = identity = None
        if 'cursor' in params:
            stamp, last = pages.page_anchor(params['cursor'], scope)
            before, identity = datetime.fromisoformat(stamp), UUID(last)
        with authorized_once(tx.connection):
            return self._page(tx, pages, scope, classroom, state, limit, before, identity)

    def _page(self, tx, pages, scope, classroom, state, limit, before, identity):
        items = []
        while True:
            rows = pages._execute('''SELECT id,created_at FROM tasks WHERE owner_id=:owner
                AND (CAST(:classroom AS uuid) IS NULL OR class_session_id=:classroom)
                AND (CAST(:state AS text) IS NULL OR state=:state)
                AND (CAST(:before AS timestamptz) IS NULL OR (created_at,id)<(:before,:id))
                ORDER BY created_at DESC,id DESC LIMIT :count''', classroom=classroom, state=state,
                before=before, id=identity, count=limit+1).mappings().all()
            for row in rows:
                before, identity = row['created_at'], row['id']
                try:
                    item = self.detail(tx, identity)
                except (NotFound, Gone, OtherGeneration, ReaderDisabled):
                    continue
                except (AuthRejected, QaRejected) as error:
                    if error.status in (404, 410):
                        continue
                    raise
                if state and item['state'] != state:
                    continue
                if len(items) == limit:
                    last = items[-1]
                    return dict(items=items, next_cursor=pages.page_cursor(scope, last['created_at'], last['id']))
                items.append(item)
            if len(rows) < limit+1:
                return dict(items=items, next_cursor=None)
