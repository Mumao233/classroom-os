"""Authenticated explanation plans, simulated dispatch and real fee reservations."""
import hashlib
import time
from types import SimpleNamespace
from uuid import UUID, uuid4

import pytest
from sqlalchemy import text

from classroom_web.application.qa_worker import QaWorker
from classroom_web.domain.qa import QaRejected
from classroom_web.infrastructure.qa_provider import FakeProvider
from classroom_web.infrastructure.qa_repository import PgQaRepository
from classroom_web.infrastructure.slide_repository import PgSlideRepository
from generation_support import SyntheticAdmission
from test_authentication import BASE, auth, post
from test_billing_integration import fee_control
from test_persistent_tasks import scheduler, task_db
from test_pr07a_http import execute, prepare, qa_api
from test_pr07a_recovery import billed_qa, pg, qa, switch


@pytest.fixture
def explanation(qa_api, billed_qa):
    api = qa_api
    api.service.config = billed_qa.config
    api.service.billing = billed_qa.billing
    api.fee_control = billed_qa.fee_control
    # A ready deletion service, as create_app() supplies one when it is mounted.
    api.service.deletion = SyntheticAdmission()
    return api


def test_explanations_require_a_ready_deletion_service(explanation):
    api = explanation
    for deletion in (None, SyntheticAdmission(ready=False)):
        api.service.deletion = deletion
        refused = prepare(api, body=request())
        assert refused.status_code == 503 and refused.json()['error']['code'] == 'SERVICE_DISABLED'
    api.service.deletion = SyntheticAdmission()
    assert prepare(api, body=request()).status_code == 201


def request(scope='recent30', **options):
    return dict(kind='ai_explanation', scope=scope, seen_sources=[], include_images=scope == 'slides',
                accept_partial_scope=False) | options


def work(api, provider):
    return QaWorker(api.a.pg.db, api.scheduler, provider, worker_id='int5-explanation',
                    enabled=True, billing=api.service.billing, deletion=api.service.deletion).run_once()


def test_explanation_work_and_reads_follow_the_deletion_gate(explanation):
    api = explanation
    plan = prepare(api, body=request()).json()
    task = execute(api, plan).json()
    # Without a ready gate the worker neither reads nor sends the explanation; its lease lapses.
    held = FakeProvider()
    for deletion in (None, SyntheticAdmission(ready=False)):
        QaWorker(api.a.pg.db, api.scheduler, held, worker_id='int5-held', enabled=True,
                 billing=api.service.billing, deletion=deletion, lease_seconds=1).run_once()
    assert held.calls == 0
    with api.a.pg.db.transaction(api.owner) as tx:
        assert tx.connection.scalar(text('SELECT count(*) FROM task_attempts WHERE task_id=:task'),
                                    {'task': UUID(task['id'])}) == 0
    time.sleep(1.2)
    provider = FakeProvider()
    assert work(api, provider) and provider.calls == 1
    result = api.client.get(BASE + '/tasks/' + task['id']).json()
    assert result['state'] == 'succeeded'
    listed = lambda: api.client.get(BASE + '/questions', params={'class_session_id': str(api.classroom.id)}).json()['items']
    assert [item['id'] for item in listed()] == [result['result_id']]
    # A closed gate hides the answer and its evidence on every read path, lists included.
    api.service.deletion = SyntheticAdmission(ready=False)
    for path in ('/questions/' + result['result_id'], '/source-snapshots/' + result['source_snapshot_id']):
        refused = api.client.get(BASE + path)
        assert refused.status_code == 503 and refused.json()['error']['code'] == 'SERVICE_DISABLED', path
    assert listed() == []
    api.service.deletion = SyntheticAdmission()
    assert [item['id'] for item in listed()] == [result['result_id']]


def test_statistics_refresh_cannot_undo_the_publication_around_it(explanation):
    api = explanation
    with api.a.pg.admin.connect() as admin, admin.begin():
        # A maintenance transaction holds the lock ANALYZE needs.
        admin.execute(text('LOCK TABLE qa_sources IN SHARE UPDATE EXCLUSIVE MODE'))
        with api.a.pg.db.transaction(api.owner) as tx:
            repository = PgQaRepository(tx)
            added = repository.add_source(api.classroom.id, kind='transcript_segment', object_id=uuid4(),
                                          text='Synthetic published segment.', start_ms=90000, end_ms=93000)
            before = tx.connection.scalar(text("SELECT current_setting('lock_timeout')"))
            started = time.monotonic()
            repository.refresh_statistics()
            assert time.monotonic() - started < 3
            assert tx.connection.scalar(text("SELECT current_setting('lock_timeout')")) == before
    with api.a.pg.db.transaction(api.owner) as tx:
        assert tx.connection.scalar(text('SELECT count(*) FROM qa_sources WHERE id=:id'), {'id': added.source_id}) == 1


def test_recent_and_explicit_thought_group_use_current_formal_segments(explanation):
    api = explanation
    with api.a.pg.db.transaction(api.owner) as tx:
        latest = PgQaRepository(tx).add_source(api.classroom.id, kind='transcript_segment',
            object_id=uuid4(), text='More recent synthetic evidence.', start_ms=40000, end_ms=43000)
    ref = dict(kind=api.first.kind, id=str(api.first.source_id), revision_id=str(api.first.revision_id),
               content_sha256=api.first.content_sha256)
    short = prepare(api, body=request()).json()
    assert [r['id'] for r in short['source_snapshot']['source_refs']] == [str(latest.source_id)]
    long = prepare(api, body=request('recent120')).json()
    assert {r['id'] for r in long['source_snapshot']['source_refs']} == {
        str(api.first.source_id), str(api.second.source_id), str(latest.source_id)}
    selected = prepare(api, body=request('thought_group', seen_sources=[ref]))
    assert selected.status_code == 201 and selected.json()['source_snapshot']['source_refs'] == [ref]
    empty = prepare(api, body=request('thought_group'))
    assert empty.status_code == 409 and empty.json()['error']['code'] == 'SOURCE_UNAVAILABLE'
    bad = prepare(api, body=request('thought_group', seen_sources=[dict(ref, content_sha256='0'*64)]))
    assert bad.status_code == 409 and bad.json()['error']['code'] == 'SOURCE_CHANGED'


def test_explanation_limits_the_chosen_segments_and_not_the_whole_class(explanation, monkeypatch):
    api = explanation
    stored = PgQaRepository._rows
    # Only a retranscription may hold more than 512 formal segments. What is selected does not depend on their origin.
    monkeypatch.setattr(PgQaRepository, '_rows', lambda self, query, **values: SimpleNamespace(one=lambda: {'n': 0})
                        if query.startswith('SELECT count(*) AS n FROM qa_sources') else stored(self, query, **values))
    ref = dict(kind=api.first.kind, id=str(api.first.source_id), revision_id=str(api.first.revision_id),
               content_sha256=api.first.content_sha256)
    with api.a.pg.db.transaction(api.owner) as tx:
        repository = PgQaRepository(tx)
        for index in range(513):
            start = 200_000 + index*1_000
            last = repository.add_source(api.classroom.id, kind='transcript_segment', object_id=uuid4(),
                text=f'Synthetic segment number {index}.', start_ms=start, end_ms=start+1_000)
        # As a retranscription publication does, in the same transaction and with the runtime's rights.
        # Without statistics the row policy of the source versions is planned as a check of every
        # segment, and 500 of them exceed the request deadline.
        repository.refresh_statistics()
    chosen = prepare(api, body=request('thought_group', seen_sources=[ref]))
    assert chosen.status_code == 201 and chosen.json()['source_snapshot']['source_refs'] == [ref]
    # Thirty one-second segments exceed the twelve excerpts of one answer, which is a partial scope.
    reads = []
    counted = PgQaRepository._rows
    with monkeypatch.context() as patch:
        patch.setattr(PgQaRepository, '_rows', lambda self, query, **values:
                      (reads.append(query), counted(self, query, **values))[1])
        recent = prepare(api, body=request(accept_partial_scope=True))
    assert recent.status_code == 201, recent.text
    # The selection and the stored snapshot are each read at once, however many segments they hold.
    assert 1 <= len([query for query in reads if 'FROM qa_source_versions' in query]) <= 2
    snapshot = recent.json()['source_snapshot']
    assert snapshot['end_ms'] == last.end_ms and snapshot['start_ms'] >= last.end_ms - 30_000
    # A window boundary inside a segment is still reported instead of silently dropped.
    with api.a.pg.db.transaction(api.owner) as tx:
        PgQaRepository(tx).add_source(api.classroom.id, kind='transcript_segment', object_id=uuid4(),
            text='Synthetic final words after a pause.', start_ms=last.end_ms+29_000, end_ms=last.end_ms+29_500)
    straddled = prepare(api, body=request())
    assert straddled.status_code == 409 and straddled.json()['error']['code'] == 'CONTEXT_INSUFFICIENT'
    accepted = prepare(api, body=request(accept_partial_scope=True)).json()['source_snapshot']
    assert 'unaligned_boundary_segment' in accepted['missing_reasons'] and accepted['start_ms'] == last.end_ms+29_000


def test_timed_material_cannot_supply_or_move_the_recent_explanation_window(explanation):
    api = explanation
    source, version = uuid4(), uuid4()
    material = 'Synthetic independent syllabus text.'
    digest = hashlib.sha256(material.encode()).hexdigest()
    with api.a.pg.db.transaction(api.owner) as tx:
        # The storage schema permits historic material rows with times. Selection
        # must check their type before deriving the newest transcript timestamp.
        params = dict(source=source, version=version, room=api.classroom.id, owner=api.a.uid,
                      pointer=api.classroom.course_material_version_id, material=material, digest=digest)
        tx.connection.execute(text("""INSERT INTO qa_sources
            (id,owner_id,class_session_id,kind,object_id,current_revision_id,origin,start_ms,end_ms)
            VALUES(:source,:owner,:room,'course_material_version',:pointer,:version,'material',90000,95000)"""), params)
        tx.connection.execute(text("""INSERT INTO qa_source_versions
            (id,owner_id,source_id,class_session_id,revision,text,content_sha256)
            VALUES(:version,:owner,:source,:room,1,:material,:digest)"""), params)
    plan = prepare(api, body=request()).json()
    assert {r['id'] for r in plan['source_snapshot']['source_refs']} == {
        str(api.first.source_id), str(api.second.source_id)}
    ref = dict(kind='course_material_version', id=str(source), revision_id=str(version), content_sha256=digest)
    wrong = prepare(api, body=request('recent120', seen_sources=[ref]))
    assert wrong.status_code == 422 and wrong.json()['error']['code'] == 'UNSUPPORTED_SCOPE'


def test_explanation_round_trip_result_and_revoked_receipt(explanation, owners):
    api, key = explanation, uuid4()
    plan = prepare(api, key=key, body=request()).json()
    accepted = execute(api, plan)
    assert accepted.status_code == 202
    task = accepted.json()
    provider = FakeProvider()
    assert task['kind'] == 'ai_explanation' and task['result_id'] is None
    assert work(api, provider) and provider.calls == 1
    result = api.client.get(BASE + '/tasks/' + task['id']).json()
    question = api.client.get(BASE + '/questions/' + result['result_id']).json()
    assert result['state'] == 'succeeded' and question['task_id'] == result['id']
    assert question['id'] == result['result_id'] and question['answer_markdown']
    assert question['class_session_id'] == result['class_session_id'] == str(api.classroom.id)
    assert question['understood'] is False and set(question['cited_source_ids']) == {'S1','S2'}
    assert question['source_snapshot_id'] == result['source_snapshot_id'] == plan['source_snapshot']['id']
    with api.a.pg.db.transaction(owners.b) as tx:
        with pytest.raises(QaRejected) as other:
            PgQaRepository(tx).question(UUID(question['id']))
        assert other.value.status == 404
    with api.a.pg.db.transaction(api.owner) as tx:
        PgQaRepository(tx).revoke_source(api.first.source_id)
    for path in ('/tasks/' + task['id'], '/questions/' + question['id'],
                 '/source-snapshots/' + question['source_snapshot_id']):
        assert api.client.get(BASE + path).status_code == 404
    assert prepare(api, key=key, body=request()).status_code == 404


def test_source_revoked_during_send_stops_publication(explanation):
    api = explanation
    plan = prepare(api, body=request()).json()
    task = execute(api, plan).json()

    class RevokingProvider(FakeProvider):
        def generate(self, value):
            with api.a.pg.db.transaction(api.owner) as tx:
                PgQaRepository(tx).revoke_source(api.first.source_id)
            return super().generate(value)

    provider = RevokingProvider()
    assert work(api, provider) and provider.calls == 1
    assert api.client.get(BASE + '/tasks/' + task['id']).status_code == 404
    with api.a.pg.admin.connect() as conn:
        question = conn.execute(text('SELECT id,answer_markdown FROM questions WHERE task_id=:task'),
                                {'task':UUID(task['id'])}).one()
        assert question.answer_markdown is None
    assert api.client.get(BASE + '/questions/' + str(question.id)).status_code == 404
    assert api.client.get(BASE + '/source-snapshots/' + plan['source_snapshot']['id']).status_code == 404


@pytest.mark.parametrize('outcome', ['failed','unknown','cancelled'])
def test_nonpublished_explanation_and_reconciliation(explanation, outcome):
    api = explanation
    task = execute(api, prepare(api, body=request()).json()).json()

    class LostReply(FakeProvider):
        def generate(self, value):
            self.calls += 1
            raise TimeoutError('synthetic lost reply')

    provider = LostReply() if outcome == 'unknown' else FakeProvider(output='{}')
    if outcome == 'cancelled':
        cancel = post(api.browser, '/tasks/' + task['id'] + '/cancel', {}, api.csrf)
        assert cancel.status_code == 200
    work(api, provider)
    view = api.client.get(BASE + '/tasks/' + task['id']).json()
    assert view['state'] == outcome and view['result_id'] is None
    question = api.client.get(BASE + '/questions', params={'class_session_id':str(api.classroom.id)}).json()['items'][0]
    assert question['answer_markdown'] is None and question['cited_source_ids'] == []
    if outcome == 'failed':
        assert view['error_code'] == 'OUTPUT_INVALID'
    if outcome == 'unknown':
        check = post(api.browser, '/tasks/' + task['id'] + '/reconcile', {}, api.csrf)
        assert check.status_code == 200 and check.json()['new_submission'] is False
        assert not work(api, provider)
        with api.a.pg.admin.connect() as conn:
            assert conn.scalar(text('SELECT state FROM quota_reservations WHERE task_id=:id'),
                               {'id':UUID(task['id'])}) == 'unknown'
    assert provider.calls == (0 if outcome == 'cancelled' else 1)


def test_slide_preview_requires_image_confirmation_and_rechecks_access(explanation):
    api = explanation
    asset = uuid4()
    with api.a.pg.db.transaction(api.owner) as tx:
        tx.connection.execute(text("""INSERT INTO media_assets(id,owner_id,class_session_id,kind,
            sha256,size_bytes,mime_type,status,confirmed_at,first_cloud_received_at,object_key,object_etag)
            VALUES(:asset,:owner,:room,'slide',:digest,1,'image/png','committed',clock_timestamp(),
            clock_timestamp(),:key,'fixture')"""), dict(asset=asset, owner=api.a.uid, room=api.classroom.id,
            digest='a'*64, key=f'media/{api.a.uid.hex}/{asset.hex}/'+'a'*64))
        slide = PgSlideRepository(tx).create(api.classroom.id, dict(start_ms=0,end_ms=None,title='Fixture',
                                                                    asset_id=str(asset)), uuid4())
    original_budget = api.service.config['input_token_budget']
    api.service.config['input_token_budget'] = 512
    over_budget = prepare(api, body=request('slides', accept_partial_scope=True))
    assert over_budget.status_code == 409 and over_budget.json()['error']['code'] == 'CONTEXT_INSUFFICIENT'
    api.service.config['input_token_budget'] = original_budget
    plan = prepare(api, body=request('slides')).json()
    snapshot = plan['source_snapshot']
    assert plan['contains_images'] and snapshot['items'] == [dict(alias='S1', kind='slide_version',
        source_id=slide['id'], revision_id=slide['version_id'], class_session_id=str(api.classroom.id),
        start_ms=0, end_ms=None, rotation='0', asset_id=str(asset), content_sha256='a'*64)]
    assert execute(api, plan).status_code == 409
    with api.a.pg.db.transaction(api.owner) as tx:
        PgSlideRepository(tx).update(UUID(slide['id']),dict(base_revision=1,rotate='right'),uuid4())
    historic = prepare(api, body=request('slides', seen_sources=snapshot['source_refs'])).json()
    assert historic['source_snapshot']['items'] == snapshot['items']
    assert historic['source_status'] == 'changed'
    assert execute(api, plan, confirm_images=True).status_code == 409
    task = execute(api, plan, confirm_images=True, confirm_original_snapshot=True).json()
    assert work(api, FakeProvider())
    result = api.client.get(BASE + '/tasks/' + task['id']).json()
    assert result['result_id'] and result['source_snapshot_id'] == snapshot['id']
    with api.a.pg.db.transaction(api.owner) as tx:
        PgSlideRepository(tx).update(UUID(slide['id']), dict(base_revision=2, removed=True), uuid4())
    new_plan = prepare(api, body=request('slides'))
    assert new_plan.status_code == 409 and new_plan.json()['error']['code'] == 'SOURCE_UNAVAILABLE'
    assert prepare(api, body=request('slides', seen_sources=snapshot['source_refs'])).status_code == 404
    assert api.client.get(BASE + '/source-snapshots/' + snapshot['id']).json() == snapshot
    assert api.client.get(BASE + '/questions/' + result['result_id']).json()['cited_source_ids'] == ['S1']
    with api.a.pg.db.transaction(api.owner) as tx:
        # Source types have independent UUID namespaces. A text source with
        # the same ID must not make a revoked image live for recovery.
        PgQaRepository(tx).add_source(api.classroom.id, kind='transcript_segment',
            object_id=uuid4(), text='Independent synthetic transcript.', start_ms=1, end_ms=2,
            origin='live_asr', asr_identity=(UUID(slide['version_id']),uuid4()))
        tx.connection.execute(text('UPDATE media_assets SET access_revoked_at=clock_timestamp() WHERE id=:id'),
                              {'id':asset})
    with api.a.pg.admin.begin() as conn:
        conn.exec_driver_sql('SET LOCAL ROLE classroom_web_task_dispatcher')
        assert conn.scalar(text('SELECT classroom_web_qa_plan_available(:plan,:owner)'),
                           {'plan':UUID(plan['id']), 'owner':api.a.uid}) is False
    for path in ('/tasks/'+task['id'], '/questions/'+result['result_id'], '/source-snapshots/'+snapshot['id']):
        assert api.client.get(BASE + path).status_code == 404


def test_interactive_fee_bucket_and_switch_gate(explanation):
    api = explanation
    first = prepare(api, body=request()).json()
    task = execute(api, first).json()
    with api.a.pg.admin.begin() as conn:
        assert conn.scalar(text('SELECT purpose FROM quota_reservations WHERE task_id=:id'),
                           {'id':UUID(task['id'])}) == 'ai_explanation'
        conn.execute(text("UPDATE quota_periods SET limit_value=1 WHERE owner_id=:id AND resource='interactive_month_count'"),
                     {'id':api.a.uid})
    second = prepare(api, body=request()).json()
    denied = execute(api, second)
    assert denied.status_code == 409 and denied.json()['error']['code'] == 'QUOTA_EXCEEDED'
    switch(api.fee_control, False)
    provider = FakeProvider()
    work(api, provider)
    assert provider.calls == 0
