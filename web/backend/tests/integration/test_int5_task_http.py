"""Task detail, list and retry over authenticated HTTP and the real deletion gate."""
from types import SimpleNamespace
from uuid import UUID, uuid4

from fastapi.testclient import TestClient
from sqlalchemy import text

from classroom_web.application.qa_browser import QaBrowser
from classroom_web.application.review_browser import ReviewBrowser
from classroom_web.domain.data import OwnerContext
from classroom_web.entrypoints.http import create_app
from classroom_web.infrastructure.qa_provider import FakeProvider
from classroom_web.infrastructure.qa_repository import PgQaRepository
from deletion_support import auth, contract, d, deploy, pg, services
from test_authentication import BASE, login, post
from test_billing_integration import fee_control
from test_persistent_tasks import scheduler, task_db
from test_pr07a_recovery import billed_qa, qa, qa_worker
from test_pr08c_jobs import response


def task_app(d, *, qa=None, review=None):
    d.pg.db.cursor_secret = b'int5-synthetic-only-cursor-key-000000'
    return create_app(auth=d.a.service, contract=contract(), origin='https://testserver',
                      qa=qa, review=review, deletion=d.deletion, classroom=True)


def test_schema_one_nullable_outcome_uses_committed_send_evidence(d):
    expected = {}
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        for submitted in (False, True):
            task = tx.tasks.enqueue('ai_question', {'schema_version': 1},
                op_id=uuid4(), class_session_id=d.classroom.id)
            attempt = uuid4()
            tx.connection.execute(text('''INSERT INTO task_attempts
                (id,owner_id,task_id,attempt_number,state,submitted_at,provider_outcome)
                VALUES(:id,:owner,:task,1,:state,
                CASE WHEN :submitted THEN clock_timestamp() END,NULL)'''),
                dict(id=attempt, owner=d.uid, task=task.id, submitted=submitted,
                     state='submitting' if submitted else 'planned'))
            if submitted:
                tx.tasks._write(task, state='running')
            expected[str(task.id)] = (str(attempt), 'unknown' if submitted else 'not_submitted')
    with TestClient(task_app(d), base_url='https://testserver', cookies=dict(d.client.cookies)) as client:
        path = BASE + '/tasks'
        page = response(client.get(path, params={'class_session_id': str(d.classroom.id)}), 200)
        assert {item['id'] for item in page['items']} == set(expected)
        for item in page['items']:
            assert (item['attempt_id'], item['provider_outcome']) == expected[item['id']]
            assert response(client.get(path + '/' + item['id']), 200) == item


def test_http_explanation_retry_requires_csrf_and_returns_distinct_question(d, billed_qa):
    context = billed_qa
    db = d.pg.db
    qa_service = QaBrowser(auth=d.a.service, database=db, config=context.config, billing=context.billing)
    learning = ReviewBrowser(auth=d.a.service, database=db, config={'enabled': True}, qa=qa_service)
    app = task_app(d, qa=qa_service, review=learning)
    with db.transaction(OwnerContext(d.uid)) as tx:
        PgQaRepository(tx).add_source(d.classroom.id, kind='transcript_segment', object_id=uuid4(),
            text='Synthetic final segment for explanation retry.', start_ms=1000, end_ms=3000)
    with TestClient(app, base_url='https://testserver') as client:
        browser = SimpleNamespace(client=client, email=d.a.email)
        csrf = login(browser)['csrf_token']
        prepared = post(browser, f'/class-sessions/{d.classroom.id}/generation-plans',
            dict(kind='ai_explanation', scope='recent30', include_images=False,
                 seen_sources=[], accept_partial_scope=True), csrf)
        assert prepared.status_code == 201, prepared.text
        plan = prepared.json()
        submit = post(browser, '/generation-plans/' + plan['id'] + '/execute',
            dict(plan_sha256=plan['plan_sha256'], confirm_send=True, confirm_images=False,
                confirm_original_snapshot=False, confirm_partial_scope=True,
                confirmed_destination_revision=plan['destination']['configuration_revision']), csrf)
        assert submit.status_code == 202, submit.text
        original_id = submit.json()['id']
        provider = FakeProvider(output='{}')
        # Explanations run only behind a ready deletion gate.
        worker = qa_worker(context, provider, billing=context.billing, deletion=SimpleNamespace(ready=True))
        assert worker.run_once() and provider.calls == 1
        original = client.get(BASE + '/tasks/' + original_id).json()
        assert original['error_code'] == 'OUTPUT_INVALID' and original['result_id'] is None
        path = '/tasks/' + original_id + '/retry'
        body = dict(reason='explicit synthetic retry', original_attempt_id=original['attempt_id'],
                    confirm_duplicate_billing=True)
        assert post(browser, path, body, 'bad-csrf').status_code == 403
        key = {'Idempotency-Key': str(uuid4())}
        retry_reply = post(browser, path, body, csrf, **key)
        assert retry_reply.status_code == 202, retry_reply.text
        successor = retry_reply.json()
        assert successor['parent_task_id'] == original_id and successor['attempt_id'] != original['attempt_id']
        assert post(browser, path, body, csrf, **key).json()['id'] == successor['id']
        provider.output = None
        assert worker.run_once() and provider.calls == 2
        done = client.get(BASE + '/tasks/' + successor['id']).json()
        question = client.get(BASE + '/questions/' + done['result_id']).json()
        assert question['task_id'] == successor['id'] and question['answer_markdown']
        assert question['source_snapshot_id'] == plan['source_snapshot']['id']
        with d.pg.admin.connect() as connection:
            rows = connection.execute(text('''SELECT q.id,r.id AS fee,p.resource FROM questions q
                JOIN quota_reservations r ON r.owner_id=q.owner_id AND r.task_id=q.task_id
                JOIN reservation_allocations a ON a.owner_id=r.owner_id AND a.reservation_id=r.id
                JOIN quota_periods p ON p.owner_id=a.owner_id AND p.id=a.quota_period_id
                WHERE q.owner_id=:owner AND q.task_id=ANY(:ids)'''),
                {'owner': d.uid, 'ids': [UUID(original_id), UUID(successor['id'])]}).mappings().all()
        assert len(rows) == len({r['id'] for r in rows}) == len({r['fee'] for r in rows}) == 2
        assert {r['resource'] for r in rows} == {'interactive_month_count'}
