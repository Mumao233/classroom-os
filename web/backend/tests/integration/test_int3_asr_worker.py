"""Real PostgreSQL and SeaweedFS with the runtime’s in-process synthetic ASR worker."""
import asyncio

import sqlalchemy as sa

from classroom_web.entrypoints.runtime_worker import make_asr_worker
from deletion_support import auth, d, deploy, pg, services
from test_authentication import BASE
from test_billing_integration import fee_control
from test_capture_recovery import acquire, capture, prepare, put
from test_realtime_asr import create, finish, get, live


def test_runtime_asr_publishes_owned_final_and_settles_once_across_restart(live):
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
