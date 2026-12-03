"""Real PostgreSQL and SeaweedFS with the runtime’s in-process synthetic ASR worker."""
import asyncio
from concurrent.futures import ThreadPoolExecutor
from time import monotonic, sleep

import sqlalchemy as sa

from classroom_web.application.asr_worker import ASR_SCHEMA
from classroom_web.entrypoints.runtime_worker import make_asr_worker
from deletion_support import auth, d, deploy, pg, services
from test_authentication import BASE
from test_billing_integration import fee_control
from test_capture_recovery import acquire, capture, prepare, put
from test_realtime_asr import create, finish, get, live


def test_runtime_asr_publishes_owned_final_and_settles_once_across_restart(live, monkeypatch):
    lease = acquire(live)
    chunk = prepare(live, lease)
    assert put(live, chunk).status_code == 200
    response = create(live, lease)
    assert response.status_code == 201
    stream = response.json()
    assert finish(live, stream).status_code == 200
    fees = live.fees
    live.deletion.reconcile(admit=False)
    assert not asyncio.run(make_asr_worker(live.asr, fees.scheduler, fees.lifecycle).run_once())
    live.deletion.reconcile()
    # The gate closes after the claim, and then while the claimed audio is read. Nothing was submitted either time.
    worker = make_asr_worker(live.asr, fees.scheduler, fees.lifecycle)
    claim = worker.queue.claim
    store = live.asr.capture.store
    read = store.read

    def close_after_claim(*args, **kwargs):
        claims = claim(*args, **kwargs)
        live.deletion.reconcile(admit=False)
        return claims

    reads = []

    def close_after_read(*args, **kwargs):
        pcm = read(*args, **kwargs)
        reads.append(len(pcm))
        live.deletion.reconcile(admit=False)
        return pcm

    for target, name, closing in ((worker.queue, 'claim', close_after_claim), (store, 'read', close_after_read)):
        with monkeypatch.context() as race:
            race.setattr(target, name, closing)
            assert asyncio.run(worker.run_once())
        live.deletion.reconcile()
        assert get(live, stream)['state'] == 'idle'
        with live.pg.admin.begin() as connection:
            assert connection.scalar(sa.text('SELECT state FROM quota_reservations WHERE task_id=:task'),
                                     {'task': stream['task_id']}) == 'reserved'
            assert connection.scalar(sa.text('SELECT count(*) FROM task_attempts WHERE task_id=:task'),
                                     {'task': stream['task_id']}) == 0
            connection.execute(sa.text("UPDATE tasks SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=:task"),
                               {'task': stream['task_id']})
    assert len(reads) == 1
    assert asyncio.run(make_asr_worker(live.asr, fees.scheduler, fees.lifecycle).run_once())
    assert get(live, stream)['state'] == 'succeeded'
    assert not asyncio.run(make_asr_worker(live.asr, fees.scheduler, fees.lifecycle).run_once())

    versions = live.client.get(BASE + f'/class-sessions/{live.classroom.id}/transcript-versions')
    assert versions.status_code == 200
    version, = versions.json()['items']
    segments = live.client.get(BASE + f"/transcript-versions/{version['id']}/segments")
    assert segments.status_code == 200
    segment, = segments.json()['items']
    assert segment['source_chunk_ids'] == [chunk['id']]
    assert (segment['text'], segment['end_ms']) == ('合成课堂字幕。', 1000)
    with live.pg.admin.connect() as connection:
        state, amount = connection.execute(sa.text("""
            SELECT state, settled_microyuan FROM quota_reservations WHERE task_id=:task
        """), {'task': stream['task_id']}).one()
        assert (state, amount) == ('settled', 11)


def test_asr_worker_waits_for_the_session_before_locking_capture_rows(live):
    """A web request holds the session row and then asks for the capture locks. The worker must not hold them meanwhile."""
    lease = acquire(live)
    chunk = prepare(live, lease)
    assert put(live, chunk).status_code == 200
    stream = create(live, lease).json()
    worker = make_asr_worker(live.asr, live.fees.scheduler, live.fees.lifecycle)
    claim, = worker.queue.claim(worker.worker_id, lease_seconds=60, schema_version=ASR_SCHEMA)
    partials = []
    worker.on_partial = lambda *event: partials.append(event)
    data, epoch = {'provider_request_id': None}, {'timeline_offset_ms': 0}
    operations = (lambda: worker._candidate(claim),
                  lambda: worker._persist_product_event(claim, data, 'asr.partial', epoch))
    with ThreadPoolExecutor(max_workers=1) as pool:
        for operation in operations:
            with live.pg.admin.begin() as request:
                request.execute(sa.text('SELECT id FROM auth_sessions WHERE owner_id=:owner FOR UPDATE'),
                                {'owner': claim.owner_id})
                waiting = pool.submit(operation)
                deadline = monotonic() + 4
                while not request.scalar(sa.text("""SELECT EXISTS(SELECT FROM pg_locks
                        WHERE NOT granted AND pg_backend_pid()=ANY(pg_blocking_pids(pid)))""")):
                    assert not waiting.done() and monotonic() < deadline
                    sleep(0.02)
                # The request can take both locks, so it finishes first and the worker goes on afterwards.
                assert request.scalar(sa.text("""SELECT pg_try_advisory_xact_lock(
                    hashtextextended(CAST(:owner AS text)||'capture',0))"""), {'owner': claim.owner_id})
                assert request.scalar(sa.text('SELECT id FROM asr_streams WHERE task_id=:task FOR UPDATE NOWAIT'),
                                      {'task': claim.id}) is not None
            waiting.result(timeout=10)
    assert partials == [(claim.owner_id, data, 0)]
