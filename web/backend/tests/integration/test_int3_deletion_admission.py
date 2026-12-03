"""Cross-process admission on a real migrated database and independent synthetic S3 ledger."""
import asyncio
import json
from multiprocessing import get_context
import time
from types import SimpleNamespace

import pytest
import sqlalchemy as sa

from classroom_web.application.deletion import DeletionService
from classroom_web.domain.data import OwnerContext
from classroom_web.domain.deletion import LedgerCorrupt, LedgerUnavailable
from classroom_web.entrypoints.deletion_http import DeletionGate
from classroom_web.entrypoints.http import failure
from classroom_web.infrastructure.deletion_repository import PgDeletionQueue
from deletion_support import SECRET_KEY, auth, d, deploy, ledger_store, pg, services
from test_authentication import BASE, post
from test_private_media import CONTENT, access, available
from test_pr11c_operations import browser, result, search


def _verify_in_separate_process(url, endpoint, bucket):
    # Build fresh clients and pools in the spawned process. Simulate an independent
    # verifier finding that the ledger is behind its externally recorded witness.
    queue = PgDeletionQueue(url)
    try:
        ledger = ledger_store(SimpleNamespace(ledger=SimpleNamespace(endpoint=endpoint)), bucket)
        service = DeletionService(auth=None, database=None, queue=queue, store=None, ledger=ledger,
                                  confirmation_secret=SECRET_KEY)
        with pytest.raises(LedgerCorrupt):
            service.reconcile(witness=(ledger.head()[0] + 1, '0' * 64))
        assert not service.ready and queue.admission() is None
    finally:
        queue.dispose()


def test_second_process_withdraws_search_and_connected_event_feed(d):
    marker = 'INT3 private course'
    _, asset = available(d)
    download = access(d, asset)
    assert d.client.get(download).content == CONTENT
    with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        tx.catalog.create_course(d.semester.id, marker)
    process = get_context('spawn').Process(target=_verify_in_separate_process, args=(
        d.deploy.worker_url.render_as_string(hide_password=False),
        d.deploy.services.ledger.endpoint, d.deploy.ledger_bucket))
    with browser(d) as member:
        assert result(search(member, marker))['items'][0]['title'] == marker
        with d.pg.db.transaction(OwnerContext(d.uid)) as tx:
            cursor = tx.events.watermark()
        ticket = result(post(member, '/ws-tickets', dict(channel='events', class_session_id=None,
                             capture_epoch_id=None, fence_token=None), member.csrf), 201)['ticket']
        with member.client.websocket_connect('wss://testserver' + BASE + '/ws/events',
                subprotocols=['classroom.v1'], headers={'Origin': 'https://testserver'}) as ws:
            ws.send_json({'type': 'authenticate', 'ticket': ticket})
            ws.send_json({'type': 'resume.after', 'cursor': cursor})
            assert ws.receive_json()['type'] == 'replay.complete'
            process.start()
            try:
                process.join(30)
                assert process.exitcode == 0
            finally:
                if process.is_alive():
                    process.terminate()
                    process.join(10)
                process.close()
            assert ws.receive()['type'] == 'websocket.close'
        denied = search(member, marker)
        assert result(denied, 503)['error']['code'] == 'SERVICE_DISABLED' and marker not in denied.text
        assert result(d.client.get(download), 503)['error']['code'] == 'SERVICE_DISABLED'
        assert not d.deletion.ready
        # A restarted process has no witness of its own and must not reopen over the same ledger.
        for restarted in (d.deletion, DeletionService(auth=None, database=d.pg.db, queue=d.deploy.queue, store=None,
                ledger=ledger_store(d.deploy.services, d.deploy.ledger_bucket), confirmation_secret=SECRET_KEY)):
            with pytest.raises(LedgerCorrupt):
                restarted.reconcile()
            assert not restarted.ready
        # The operator states the head that is really recorded elsewhere.
        assert not d.deletion.reconcile(witness=d.deploy.ledger.head())['unresolved']
        assert not d.deletion.reconcile()['unresolved']
        assert result(search(member, marker))['items'][0]['title'] == marker


def test_stale_verifier_cannot_reopen_after_new_closure(d):
    queue = d.deploy.queue
    old, latest = queue.close_admission(), queue.close_admission()
    assert old != latest and not queue.open_admission(old) and not d.deletion.ready
    assert queue.open_admission(latest) and d.deletion.ready
    assert not queue.open_admission(latest)  # each proof is consumed once


def test_missing_or_unreadable_proof_closes_previously_verified_service(d):
    assert d.deletion.ready
    with d.pg.admin.begin() as connection:
        connection.exec_driver_sql('DELETE FROM pr11c_feedback.deletion_admission')
    assert not d.deletion.ready
    d.deletion.reconcile()
    assert d.deletion.ready
    with d.pg.admin.begin() as connection:
        connection.exec_driver_sql('REVOKE EXECUTE ON FUNCTION public.classroom_web_deletion_admission() '
                                   'FROM classroom_web_deletion_worker')
    try:
        assert not d.deletion.ready
    finally:
        with d.pg.admin.begin() as connection:
            connection.exec_driver_sql('GRANT EXECUTE ON FUNCTION public.classroom_web_deletion_admission() '
                                       'TO classroom_web_deletion_worker')
    assert d.deletion.ready


def test_owner_login_cannot_issue_admission_and_worker_cannot_bypass_fence(d):
    with pytest.raises(sa.exc.DBAPIError), d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        tx.connection.exec_driver_sql('SELECT public.classroom_web_close_deletion_gate()')
    with pytest.raises(sa.exc.DBAPIError), d.deploy.queue.engine.begin() as connection:
        connection.exec_driver_sql('SELECT public.classroom_web_feedback_admit(true)')


@pytest.mark.parametrize('status', [200, 404, 409])
@pytest.mark.parametrize('method,code,retryable', [('GET', 'SERVICE_DISABLED', True), ('POST', 'RESULT_UNKNOWN', False)])
def test_reply_prepared_before_a_reverification_is_replaced_and_its_work_stops(d, method, code, retryable, status):
    produced, sent = [], []

    async def app(scope, receive, send):
        # The verification that closed and reopened the gate may have revoked what this reply holds.
        await asyncio.to_thread(d.deletion.reconcile)
        assert d.deletion.ready
        await send({'type': 'http.response.start', 'status': status, 'headers': []})
        for block in range(3):
            produced.append(block)
            await send({'type': 'http.response.body', 'body': b'private', 'more_body': block < 2})

    async def send(message):
        sent.append(message)

    gate = DeletionGate(app, deletion=d.deletion, failure=failure, prefix=BASE)
    asyncio.run(gate(dict(type='http', method=method, path=BASE + '/courses', root_path='', headers=[]), None, send))
    assert [message['type'] for message in sent] == ['http.response.start', 'http.response.body']
    error = json.loads(sent[1]['body'])['error']
    assert (sent[0]['status'], error['code'], error['retryable']) == (503, code, retryable)
    assert produced == []


@pytest.mark.parametrize('more', [False, True])
def test_a_body_is_cut_off_when_the_gate_closes_behind_its_headers(d, more):
    sent = []

    async def app(scope, receive, send):
        await send({'type': 'http.response.start', 'status': 200, 'headers': []})
        await asyncio.to_thread(d.deletion.reconcile)
        await send({'type': 'http.response.body', 'body': b'private', 'more_body': more})

    async def send(message):
        sent.append(message['type'])

    gate = DeletionGate(app, deletion=d.deletion, failure=failure, prefix=BASE)
    with pytest.raises(ConnectionError):
        asyncio.run(gate(dict(type='http', method='GET', path=BASE + '/courses', root_path='', headers=[]), None, send))
    assert sent == ['http.response.start']


def test_a_revocation_that_keeps_failing_does_not_hold_back_the_others(d, monkeypatch):
    assets = [available(d)[1]['id'] for _ in range(2)]
    with d.pg.admin.begin() as connection:
        connection.execute(sa.text('''UPDATE media_assets SET expires_at=clock_timestamp()+interval '1 second'
                                      WHERE id=ANY(CAST(:ids AS uuid[]))'''), dict(ids=assets))
    time.sleep(1.3)

    def away(*_, **__):
        raise LedgerUnavailable('away')

    with monkeypatch.context() as outage:
        outage.setattr(d.deletion.ledger, 'append', away)
        assert d.deletion.expire_due() == 2
    accept, broken = d.deletion._accept, []

    def refuse_first(row):
        broken[:] = broken or [row['request_id']]
        if row['request_id'] == broken[0]:
            raise ValueError('unusable')
        return accept(row)

    with monkeypatch.context() as damaged:
        damaged.setattr(d.deletion, '_accept', refuse_first)
        assert [d.deletion.accept_pending(limit=1) for _ in range(3)] == [(0, 1), (1, 0), (0, 1)]
    assert d.deletion.accept_pending(limit=1) == (1, 0) and d.deletion.accept_pending() == (0, 0)


def test_expiry_journals_itself_once_the_ledger_returns_without_a_restart(d, monkeypatch):
    _, asset = available(d)
    with d.pg.admin.begin() as connection:
        connection.execute(sa.text("UPDATE media_assets SET expires_at=clock_timestamp()+interval '1 second' WHERE id=:id"),
                           dict(id=asset['id']))

    time.sleep(1.3)

    def away(*_, **__):
        raise LedgerUnavailable('away')

    with monkeypatch.context() as outage:
        outage.setattr(d.deletion.ledger, 'append', away)
        assert d.deletion.expire_due() == 1
        assert d.deletion.accept_pending() == (0, 1)
    assert d.deletion.ready
    assert d.deletion.accept_pending() == (1, 0) and d.deletion.accept_pending() == (0, 0)
    assert d.deletion.ready
    with d.pg.admin.connect() as connection:
        assert connection.scalar(sa.text("""SELECT x.ledger_generation FROM deletion_executions x
            JOIN deletion_requests r ON r.owner_id=x.owner_id AND r.id=x.request_id WHERE r.scope_id=:id"""), dict(id=asset['id']))
