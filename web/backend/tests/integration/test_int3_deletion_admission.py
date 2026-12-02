"""Cross-process admission on a real migrated database and independent synthetic S3 ledger."""
from multiprocessing import get_context
from types import SimpleNamespace

import pytest
import sqlalchemy as sa

from classroom_web.application.deletion import DeletionService
from classroom_web.domain.data import OwnerContext
from classroom_web.domain.deletion import LedgerCorrupt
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
        assert not service.ready and not queue.admitted()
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
        connection.exec_driver_sql('REVOKE EXECUTE ON FUNCTION public.classroom_web_deletion_admitted() '
                                   'FROM classroom_web_deletion_worker')
    try:
        assert not d.deletion.ready
    finally:
        with d.pg.admin.begin() as connection:
            connection.exec_driver_sql('GRANT EXECUTE ON FUNCTION public.classroom_web_deletion_admitted() '
                                       'TO classroom_web_deletion_worker')
    assert d.deletion.ready


def test_owner_login_cannot_issue_admission_and_worker_cannot_bypass_fence(d):
    with pytest.raises(sa.exc.DBAPIError), d.pg.db.transaction(OwnerContext(d.uid)) as tx:
        tx.connection.exec_driver_sql('SELECT public.classroom_web_close_deletion_gate()')
    with pytest.raises(sa.exc.DBAPIError), d.deploy.queue.engine.begin() as connection:
        connection.exec_driver_sql('SELECT public.classroom_web_feedback_admit(true)')
