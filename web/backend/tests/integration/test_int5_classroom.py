"""INT-5 HTTP projections with real sessions, owner RLS, object store and deletion gate."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import datetime
import json
from threading import Barrier
from types import SimpleNamespace
from uuid import UUID, uuid4

from fastapi.testclient import TestClient
import pyotp
import pytest
import sqlalchemy as sa

from classroom_web.application.billing_browser import BillingAdmin
from classroom_web.application.qa_browser import QaBrowser
from classroom_web.application.review_browser import ReviewBrowser
from classroom_web.domain.data import OwnerContext
from classroom_web.entrypoints.http import create_app
from classroom_web.infrastructure.qa_repository import PgQaRepository
from deletion_support import auth, contract, d, deploy, new_user, pg, services
from test_authentication import BASE, PASSWORD, install_factor, login, post
from test_billing_integration import fee_control, headers, prove
from test_capture_recovery import capture
from test_deletion_lifecycle import delete
from test_filetrans import execute, filetrans, plan, seal, source
from test_pr07a_sources import CONFIG, REQUEST, confirmation, seeded
from test_pr07b_versions import prepare_review
from test_persistent_tasks import scheduler
from test_pr08c_jobs import PortableTaskWorker, enabled, enqueue_import, pack, response, write_headers
from test_realtime_asr import create, finish, live, run


@pytest.fixture(autouse=True)
def whole_pages(monkeypatch):
    """Page contents in these tests do not depend on how fast the guest runs."""
    from classroom_web.infrastructure import classroom_repository
    monkeypatch.setattr(classroom_repository, 'PAGE_WORK_SECONDS', 60)


@contextmanager
def browser(m, **components):
    db = m.pg.db
    db.cursor_secret = b'int5-synthetic-stable-owner-cursor-key'
    qa = QaBrowser(auth=m.a.service, database=db, config=CONFIG)
    review = ReviewBrowser(auth=m.a.service, database=db, config=CONFIG, qa=qa)
    app = create_app(auth=m.a.service, contract=contract(), origin='https://testserver',
                     deletion=m.deletion, classroom=True, qa=qa, review=review, **components)
    # Copy the jar with each cookie's domain and path, so a cookie the server sets replaces its
    # copy here as it would in a browser instead of being sent beside it under the same name.
    with TestClient(app, base_url='https://testserver', cookies=m.client.cookies) as client:
        yield client


def question(m):
    with m.pg.db.transaction(OwnerContext(m.uid)) as tx:
        qa = PgQaRepository(tx)
        p = qa.prepare(m.classroom.id, REQUEST, uuid4(), CONFIG)
        task = qa.execute(UUID(p['id']), confirmation(p), uuid4(), CONFIG)
        return task, qa.question(qa.result_id(task.id))


def test_task_and_question_authority_replay_pagination_and_cas(d):
    owner = OwnerContext(d.uid)
    visible_source = seeded(d.pg, owner, d)
    task, q = question(d)
    other_task, other = question(d)
    _, review = prepare_review(d.pg, owner, d)
    with browser(d) as client:
        query = dict(class_session_id=str(d.classroom.id), state='queued', limit=1)
        url = BASE + '/tasks'
        first = response(client.get(url, params=query), 200)
        assert first['next_cursor']
        for suffix in ('&state=queued', '&extra=1'):
            assert client.get(url+'?state=queued'+suffix).status_code == 422
        assert client.get(url, params=query | {'cursor': first['next_cursor'], 'state': 'running'}).status_code == 422
        assert client.get(url, params={'cursor': first['next_cursor']+'x'}).status_code == 422
        with d.pg.db.transaction(owner) as tx:
            from classroom_web.infrastructure.operations_repository import PgOperationsRepository
            scope = ['listTasks', str(d.classroom.id), 'queued', 'created_at DESC,id DESC']
            expired = PgOperationsRepository(tx).pages.encode(scope, 0, task.created_at.isoformat(), task.id)
        expired_page = client.get(url, params=query | {'cursor':expired})
        assert response(expired_page, 409)['error']['code'] == 'CURSOR_EXPIRED'
        items, page = [], first
        while True:
            items.extend(page['items'])
            if page['next_cursor'] is None:
                break
            page = response(client.get(url, params=query | {'cursor': page['next_cursor']}), 200)
        assert [i['id'] for i in items] == [str(t.id) for t in (review, other_task, task)]
        assert items == [response(client.get(url+'/'+i['id']), 200) for i in items]

        path = BASE+'/questions/'+q['id']
        key = uuid4()
        body = dict(base_revision=q['revision'], understood=True)
        def patch(body, key=key, target=path):
            return client.patch(target, json=body, headers=write_headers(d, key))
        assert patch(body | {'answer_markdown': 'synthetic edit'}).status_code == 422
        assert patch(body, target=BASE+'/questions/'+UUID(q['id']).hex).status_code == 422
        # Ordinary floats would round this to the current revision.
        inexact = json.dumps(body).replace(f'"base_revision": {q["revision"]}', f'"base_revision": {q["revision"]}.00000000000000001')
        assert inexact != json.dumps(body)
        assert client.patch(path, content=inexact, headers=write_headers(d, uuid4())
                            | {'content-type': 'application/json'}).status_code == 422
        updated = response(patch(body), 200)
        assert updated == q | dict(understood=True, revision=q['revision']+1, updated_at=updated['updated_at'])
        assert response(patch(body | {'understood': False}), 409)['error']['code'] == 'IDEMPOTENCY_MISMATCH'
        assert response(patch(body, target=BASE+'/questions/'+other['id']), 409)['error']['code'] == 'IDEMPOTENCY_MISMATCH'
        barrier = Barrier(2)
        def write(flag):
            barrier.wait(timeout=10)
            return patch(dict(base_revision=updated['revision'], understood=flag), uuid4())
        with ThreadPoolExecutor(max_workers=2) as pool:
            replies = sorted(pool.map(write, [True, False]), key=lambda r: r.status_code)
        winner = response(replies[0], 200)
        conflict = response(replies[1], 409)['error']
        assert conflict['code'] == 'REVISION_CONFLICT' and conflict['current_revision'] == winner['revision']
        assert response(patch(body), 200) == updated
        assert response(client.get(path), 200) == winner
        with d.pg.db.transaction(owner) as tx:
            from classroom_web.infrastructure.sync_repository import PgSyncRepository
            recorded = PgSyncRepository(tx).receipt('updateQuestion', key)
        assert (recorded['status'], recorded['object_id'], recorded['revision']) == ('applied', q['id'], updated['revision'])
        # The other account must fail even when it holds an authentic cursor/target.
        account_filter = {'state':'queued', 'limit':1}
        account_page = response(client.get(url, params=account_filter), 200)
        assert account_page['next_cursor']
        cookies = dict(client.cookies)
        client.cookies.clear()
        actor = new_user(d)
        session = login(SimpleNamespace(client=client, email=actor.email))
        assert client.get(url, params=query).status_code == 404
        assert response(client.get(url, params=account_filter), 200) == {'items':[], 'next_cursor':None}
        wrong_owner = client.get(url, params=account_filter | {'cursor':account_page['next_cursor']})
        assert response(wrong_owner, 422)['error']['code'] == 'VALIDATION_FAILED'
        assert client.get(url+'/'+str(task.id)).status_code == 404
        assert client.patch(path, json=body, headers=headers(session)).status_code == 404
        client.cookies.clear()
        client.cookies.update(cookies)
        with d.pg.db.transaction(owner) as tx:
            PgQaRepository(tx).revoke_source(visible_source.source_id)
        assert patch(body).status_code == 404
        assert client.get(url+'/'+str(task.id)).status_code == 404
        assert response(client.get(url, params=query), 200) == {'items': [], 'next_cursor': None}


def test_list_projects_real_asr_filetrans_and_portable_across_pages(filetrans, enabled, monkeypatch):
    m = filetrans
    jobs, portable_client = enabled
    lease, _ = source(m)
    stream = response(create(m, lease), 201)
    response(finish(m, stream), 200)
    run(m)
    seal(m, lease)
    prepared = response(plan(m, scope='range', start_ms=8, end_ms=10), 201)
    admitted = response(execute(m, prepared), 202)
    export = response(portable_client.post(BASE+'/exports', headers=write_headers(m),
        json=dict(scope='class_session', scope_id=str(m.classroom.id), format='zip',
                  include_audio=False, confirmed_audio_privacy=False, allow_missing=False)), 202)
    with browser(m, capture=m.capture, asr=m.asr, filetrans=m.ftrans, portable_jobs=jobs,
                 media=m.service, media_spool_directory=m.spool, websocket_admission=m.a.ws_admission) as client:
        url = BASE+'/tasks'
        with monkeypatch.context() as unreadable:
            unreadable.setattr(m.capture.store, 'synthetic_loopback', False)
            kinds = [item['kind'] for item in response(client.get(url), 200)['items']]
            assert kinds == ['export', 'asr_live']
            assert response(client.get(url+'/'+admitted['id']), 503)['error']['code'] == 'SERVICE_DISABLED'
        params = {'limit':1}
        for position, (kind, identity) in enumerate((('export', export['id']),
                ('asr_retranscribe', admitted['id']), ('asr_live', stream['task_id']))):
            page = response(client.get(url, params=params), 200)
            item, = page['items']
            assert (item['kind'],item['id']) == (kind,identity)
            assert item == response(client.get(url+'/'+identity), 200)
            if position < 2:
                assert page['next_cursor']
                params['cursor'] = page['next_cursor']
            else:
                assert page['next_cursor'] is None
        scoped = response(client.get(url, params={'class_session_id':str(m.classroom.id)}), 200)
        assert [i['id'] for i in scoped['items']] == [admitted['id'],stream['task_id']]
        assert response(client.get(url, params={'state':'succeeded'}), 200)['items'] == [item]


def test_portable_tasks_without_classroom(d, enabled):
    jobs, old_client = enabled
    data, _ = pack(d)
    task, _, _ = enqueue_import(d, old_client, data)
    with browser(d, media=d.service, media_spool_directory=d.spool, portable_jobs=jobs) as client:
        result = response(client.get(BASE+'/tasks'), 200)
        assert result['items'] == [response(client.get(BASE+'/tasks/'+str(task)), 200)]
        assert result['items'][0]['kind'] == 'import' and result['items'][0]['class_session_id'] is None
        assert response(client.get(BASE+'/tasks', params={'class_session_id': str(d.classroom.id)}), 200)['items'] == []


def test_import_task_disappears_with_its_result_classroom(d, enabled, scheduler):
    jobs, old_client = enabled
    data, _ = pack(d)
    task, body, key = enqueue_import(d, old_client, data)
    worker = PortableTaskWorker(jobs, scheduler, worker_id='int5-import')
    while response(old_client.get(BASE+'/tasks/'+str(task)), 200)['state'] == 'queued':
        assert worker.run_once()  # Jobs other tests left in the same queue come first.
    def every_reply():
        url = BASE+'/tasks/'+str(task)
        return [old_client.get(url), old_client.post(url+'/cancel', json={}, headers=write_headers(d)),
                old_client.post(BASE+'/imports/commit', json=body, headers=write_headers(d, key))]
    assert {reply.json()['result_id'] for reply in every_reply()} == {
        response(old_client.get(BASE+'/tasks/'+str(task)), 200)['result_id']}
    with browser(d, media=d.service, media_spool_directory=d.spool, portable_jobs=jobs) as client:
        item, = response(client.get(BASE+'/tasks'), 200)['items']
        assert item == response(client.get(BASE+'/tasks/'+str(task)), 200) and item['state'] == 'succeeded'
        delete(d, 'class_session', UUID(item['result_id']))
        # Read, cancel and the receipt replay in the composition without classroom routes agree.
        assert all(reply.status_code in (404, 410) for reply in every_reply())
        assert client.get(BASE+'/tasks/'+str(task)).status_code == 404
        assert response(client.get(BASE+'/tasks'), 200)['items'] == []


def test_a_disabled_reader_hides_only_its_own_tasks_and_a_page_authorizes_a_class_once(d, enabled, monkeypatch):
    jobs, old_client = enabled
    export = response(old_client.post(BASE+'/exports', headers=write_headers(d), json=dict(
        scope='class_session', scope_id=str(d.classroom.id), format='zip', include_audio=False,
        confirmed_audio_privacy=False, allow_missing=False)), 202)
    components = dict(media=d.service, media_spool_directory=d.spool, portable_jobs=jobs)
    with browser(d, **components) as client:
        seeded(d.pg, OwnerContext(d.uid), d)
        tasks = [question(d)[0] for _ in range(3)]
        statements = []
        def record(conn, cursor, statement, params, context, executemany):
            statements.append(statement)
        def reads():
            statements.clear()
            items = response(client.get(BASE+'/tasks'), 200)['items']
            return len(statements), items
        sa.event.listen(d.pg.db.engine, 'before_cursor_execute', record)
        try:
            count, items = reads()
            locked = [s for s in statements if 'FROM class_sessions' in s and 'FOR SHARE' in s]
        finally:
            sa.event.remove(d.pg.db.engine, 'before_cursor_execute', record)
        assert [item['id'] for item in items] == [str(t.id) for t in reversed(tasks)] + [export['id']]
        # One shared authorization for three questions; the export checks its own source once more.
        assert len(locked) <= 3 and count < 160
    monkeypatch.setitem(CONFIG, 'enabled', False)
    with browser(d, **components) as client:
        assert response(client.get(BASE+'/tasks'), 200) == {'items': [export], 'next_cursor': None}
        assert response(client.get(BASE+'/tasks/'+str(tasks[0].id)), 503)['error']['code'] == 'SERVICE_DISABLED'
        # The update returns the stored answer, so the question reader's switch governs it too.
        with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
            target = PgQaRepository(tx).result_id(tasks[0].id)
        refused = client.patch(f'{BASE}/questions/{target}', json=dict(base_revision=1, understood=True), headers=write_headers(d))
        assert response(refused, 503)['error']['code'] == 'SERVICE_DISABLED'
        with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
            assert PgQaRepository(tx).question(target)['understood'] is not True
    # A reader this deployment does not mount is unavailable, not missing.
    with browser(d) as client:
        assert response(client.get(BASE+'/tasks/'+export['id']), 503)['error']['code'] == 'SERVICE_DISABLED'
        assert response(client.get(BASE+'/tasks'), 200) == {'items': [], 'next_cursor': None}
        assert response(client.get(BASE+'/tasks/'+str(uuid4())), 404)['error']['code'] == 'NOT_FOUND'


def test_a_page_past_its_work_budget_ends_early_and_the_cursor_continues(d, monkeypatch):
    from classroom_web.infrastructure import classroom_repository
    seeded(d.pg, OwnerContext(d.uid), d)
    tasks = [question(d)[0] for _ in range(3)]
    with browser(d) as client:
        url = BASE+'/tasks'
        whole = response(client.get(url), 200)
        assert [item['id'] for item in whole['items']] == [str(t.id) for t in reversed(tasks)]
        monkeypatch.setattr(classroom_repository, 'PAGE_WORK_SECONDS', 0)
        items, params, pages = [], {}, 0
        while True:
            page = response(client.get(url, params=params), 200)
            pages += 1
            # Each page stops after the first row it examines.
            assert len(page['items']) <= 1
            items.extend(page['items'])
            if page['next_cursor'] is None:
                break
            params['cursor'] = page['next_cursor']
        assert items == whole['items'] and pages >= 3


def test_export_task_disappears_with_source(d, enabled):
    jobs, old_client = enabled
    body, key = dict(scope='class_session', scope_id=str(d.classroom.id), format='zip',
                include_audio=False, confirmed_audio_privacy=False, allow_missing=False), uuid4()
    export = response(old_client.post(BASE+'/exports', headers=write_headers(d, key), json=body), 202)
    with browser(d, media=d.service, media_spool_directory=d.spool, portable_jobs=jobs) as client:
        assert response(client.get(BASE+'/tasks'), 200)['items'] == [export]
        deletion = delete(d, 'class_session', d.classroom.id)
        assert deletion['state'] == 'pending_delete' and deletion['id']
        url = BASE+'/tasks/'+export['id']
        for reply in (old_client.get(url), old_client.post(url+'/cancel', json={}, headers=write_headers(d)),
                      old_client.post(BASE+'/exports', headers=write_headers(d, key), json=body)):
            assert reply.status_code in (404, 410)
        assert client.get(BASE+'/tasks/'+export['id']).status_code == 404
        assert response(client.get(BASE+'/tasks'), 200)['items'] == []


def ledger_audits(conn, actor, other):
    # One operation key is reused by two actors and for two operations. Include
    # a third actor's operator-only call and an action with the wrong receipt.
    key = uuid4()
    expected = {}
    for uid, action, operation, target in (
            (actor,'quota_adjustment','adminAdjustQuota',other),
            (other,'quota_adjustment','adminAdjustQuota',actor),
            (actor,'switches','adminUpdateSwitches',None),
            (other,'switches',None,None),
            (uuid4(),'quota_adjustment',None,None)):
        audit = uuid4()
        conn.execute(sa.text('''INSERT INTO billing_control.audit(id,op_id,actor_id,action,reason,detail)
            VALUES(:id,:op,:actor,:action,:reason,'{}')'''),
            dict(id=audit, op=key, actor=uid, action=action, reason='Synthetic ledger audit '+str(audit)))
        if operation:
            conn.execute(sa.text('''INSERT INTO preauth_receipts(context_hash,operation,operation_key,commitment,result)
                VALUES(:actor,:operation,:key,:hash,CASE WHEN CAST(:target AS uuid) IS NULL
                    THEN '{}'::jsonb ELSE jsonb_build_object('user_id',CAST(:target AS uuid)) END)'''),
                dict(actor=str(uid), operation=operation, key=key, hash='c'*64, target=target))
            expected[str(audit)] = (str(uid),operation,'user' if target else 'platform',str(target) if target else None)
    return expected


# A separate, freshly migrated fixture instance makes the NULL/zero assertions
# independent of which other tests ran previously on this guest.
@pytest.mark.parametrize('pg', ['int5-empty-admin-baseline'], indirect=True, scope='module')
def test_admin_real_invitation_audit_and_observations(pg, d, fee_control, monkeypatch):
    assert pg is d.pg is fee_control.pg
    admin = BillingAdmin(d.a.service, d.pg.db, fee_control.gateway)
    with browser(d, billing_admin=admin) as client:
        audit_url, health_url = BASE+'/admin/audit', BASE+'/admin/health'
        probes = []
        def probe(original=d.deletion.store.validate_private):
            # The observation has ended: no runtime connection waits for the object service.
            probes.append(d.pg.db.engine.pool.checkedout())
            return original()
        monkeypatch.setattr(d.deletion.store, 'validate_private', probe)
        for path in (audit_url, health_url):
            assert response(client.get(path), 403)['error']['code'] == 'FORBIDDEN'
        api = SimpleNamespace(a=d.a, client=client)
        # A real sign-out: the answer leaves the revoked session cookie in the jar, where it
        # must not lift the pending second factor below into an administrator session.
        signed_in = response(client.get(BASE+'/auth/session'), 200)['csrf_token']
        response(post(api, '/auth/logout', {}, signed_in), 200)
        revoked = client.cookies.get('__Host-classroom_session')
        assert revoked
        assert client.get(health_url).status_code == client.get(audit_url).status_code == 401
        csrf = response(client.get(BASE+'/auth/csrf'), 200)['csrf_token']
        assert client.get(health_url).status_code == client.get(audit_url).status_code == 401
        _, seed = install_factor(d.a, role='admin')
        challenge = response(post(api, '/auth/login', dict(email=d.a.email, password=PASSWORD,
            remember_me=False, device_name='Synthetic administrator'), csrf), 200)
        assert challenge['state'] == 'mfa_required'
        assert client.cookies.get('__Host-classroom_session') == revoked
        assert client.get(health_url).status_code == client.get(audit_url).status_code == 403
        session = response(post(api, '/auth/login/mfa', dict(factor_type='totp',
            challenge_id=challenge['challenge_id'], code=pyotp.TOTP(seed).now()), csrf), 200)
        baseline = response(client.get(health_url), 200)
        assert probes == [0]
        assert baseline['last_backup_at'] is None and baseline['worker_heartbeat_at'] is None
        assert all(baseline[k] == 0 for k in ('oldest_queued_seconds','unknown_task_count',
            'pending_delete_count','failed_delete_count','active_asr_streams'))
        assert response(client.get(audit_url), 200) == {'items':[], 'next_cursor':None}
        # Both PostgreSQL transactions must reach the observation function
        # together, including its ordinary TOTP/session authorization.
        at_observation = Barrier(2)
        def synchronize_read(conn, cursor, statement, params, context, executemany):
            if 'classroom_web_admin_observe(' in statement:
                at_observation.wait(timeout=4)
        sa.event.listen(pg.db.engine, 'before_cursor_execute', synchronize_read)
        try:
            with ThreadPoolExecutor(max_workers=2) as readers:
                health_read = readers.submit(client.get, health_url)
                audit_read = readers.submit(client.get, audit_url)
                assert response(health_read.result(timeout=10), 200)['database'] == 'healthy'
                assert response(audit_read.result(timeout=10), 200)['items'] == []
        finally:
            sa.event.remove(pg.db.engine, 'before_cursor_execute', synchronize_read)
        body = dict(kind='email_bound', email=uuid4().hex+'@example.test', reason='Synthetic invitation')
        proof = prove(api, session, seed, 'adminCreateInvitation', body, str(uuid4()))
        created = response(client.post(BASE+'/admin/invitations', headers=headers(session, **proof), json=body), 201)
        different_actor = fee_control.actor
        with d.pg.admin.begin() as conn:
            tie = conn.execute(sa.text('''INSERT INTO identity_control.identity_control_audit
                (id,actor_id,action,target_id,reason,created_at)
                SELECT :id,actor_id,'adminRevokeInvitation',target_id,'Synthetic revoke',created_at
                FROM identity_control.identity_control_audit WHERE target_id=:inv RETURNING id'''),
                dict(id=uuid4(), inv=UUID(created['invitation']['id']))).scalar_one()
            expected_ledger = ledger_audits(conn, d.uid, different_actor)
        items = []
        page = response(client.get(audit_url, params={'limit': 1}), 200)
        cursor = page['next_cursor']
        assert cursor
        while True:
            items.extend(page['items'])
            if page['next_cursor'] is None:
                break
            page = response(client.get(audit_url, params={'limit': 1,'cursor':page['next_cursor']}), 200)
        assert all(set(i) == {'target_id','target_type','id','actor_id','operation','reason','created_at'} for i in items)
        assert created['one_time_token'] not in str(items)
        observed_ledger = {i['id']:(i['actor_id'],i['operation'],i['target_type'],i['target_id']) for i in items
                           if i['operation'] in ('adminAdjustQuota','adminUpdateSwitches')}
        assert observed_ledger == expected_ledger
        pair = [i for i in items if i['target_id']==created['invitation']['id']]
        assert len(pair)==2 and pair[0]['id']<pair[1]['id'] and str(tie) in [r['id'] for r in pair]
        invited, = [i for i in pair if i['operation']=='adminCreateInvitation']
        assert (invited['actor_id'], invited['reason'], invited['target_type']) == (str(d.uid),body['reason'],'invitation')
        # Erasing an adjusted account removes its UUID and reason before paging; the rows stay.
        with d.pg.admin.begin() as conn:
            conn.execute(sa.text('SET LOCAL session_replication_role=replica'))
            conn.execute(sa.text("""INSERT INTO deletion_tombstones(id,owner_id,request_id,resource_type,resource_id,
                erasure_epoch,ledger_sequence) VALUES(:id,:target,:id,'account',:target,1,1)"""),
                dict(id=uuid4(), target=different_actor))
        left = response(client.get(audit_url, params={'limit': 100}), 200)['items']
        assert [i['id'] for i in left] == [i['id'] for i in items if i['target_id'] != str(different_actor)]
        assert len(left) < len(items) and str(different_actor) not in {i['target_id'] for i in left}
        with d.pg.admin.begin() as conn:
            conn.execute(sa.text('SET LOCAL session_replication_role=replica'))
            conn.execute(sa.text('DELETE FROM deletion_tombstones WHERE resource_id=:target'), dict(target=different_actor))
        assert response(client.get(health_url + '?detail=1'), 422)['error']['code'] == 'VALIDATION_FAILED'
        student = new_user(d)
        owner = OwnerContext(student.uid)
        worker = 'int5-health-synthetic'
        with d.pg.db.transaction(owner) as tx:
            queued = tx.tasks.enqueue('export', {'schema_version':1}, op_id=uuid4())
        claim, = fee_control.scheduler.claim(worker)
        assert claim.id == queued.id
        with d.pg.db.transaction(owner) as tx:
            tx.tasks.heartbeat(claim.id,claim.lease_token,worker)
            attempt = tx.tasks.prepare_attempt(claim.id,claim.lease_token,worker)
            tx.tasks.mark_submitting(claim.id,attempt.id,claim.lease_token,worker)
            tx.tasks.mark_unknown(claim.id,attempt.id,claim.lease_token,worker)
        with d.pg.admin.begin() as conn:
            backup_at = conn.scalar(sa.text('INSERT INTO classroom_backup_confirmations VALUES(clock_timestamp()) RETURNING completed_at'))
            heartbeat_at = conn.scalar(sa.text('SELECT worker_heartbeat_at FROM tasks WHERE id=:id'),{'id':claim.id})
            conn.execute(sa.text("""INSERT INTO tasks(id,owner_id,created_at,kind,state,input_ref)
                VALUES(:id,:owner,clock_timestamp()-interval '2 minutes','export','queued',
                    jsonb_build_object('schema_version',1))"""), dict(id=uuid4(),owner=student.uid))
            expected = conn.execute(sa.text("""SELECT
                (SELECT count(*) FROM tasks WHERE state='unknown'),
                (SELECT count(*) FROM deletion_requests WHERE state IN ('access_revoked','pending')),
                (SELECT count(*) FROM deletion_requests WHERE state='failed'),
                (SELECT count(*) FROM asr_streams WHERE state IN ('idle','streaming','catching_up','draining'))""")).one()
        health = response(client.get(health_url), 200)
        assert health['database'] == health['objects'] == 'healthy'
        assert datetime.fromisoformat(health['last_backup_at']) == backup_at
        assert datetime.fromisoformat(health['worker_heartbeat_at']) == heartbeat_at
        assert health['oldest_queued_seconds'] >= 120 and health['unknown_task_count'] == 1
        assert tuple(health[k] for k in ('unknown_task_count','pending_delete_count','failed_delete_count','active_asr_streams')) == expected
        # Make a required observation genuinely unreadable at the SQL privilege boundary.
        try:
            with d.pg.admin.begin() as conn:
                conn.exec_driver_sql('REVOKE SELECT(state) ON asr_streams FROM classroom_web_session_writer')
            assert response(client.get(health_url), 503)['error']['code'] == 'SERVICE_DISABLED'
        finally:
            with d.pg.admin.begin() as conn:
                conn.exec_driver_sql('GRANT SELECT(state) ON asr_streams TO classroom_web_session_writer')
        client.cookies.clear()
        login(SimpleNamespace(client=client, email=new_user(d).email))
        assert client.get(audit_url, params={'cursor': cursor}).status_code == 403
