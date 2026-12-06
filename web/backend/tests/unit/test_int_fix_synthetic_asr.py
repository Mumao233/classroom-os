"""INT fix C2: the synthetic ASR peer keeps a long live window alive like a real provider."""
import asyncio
import json

from classroom_web.asr_dashscope.adapter import Deadlines
from classroom_web.infrastructure.synthetic_delivery import SyntheticAsrPeer

SECOND = bytes(2 * 16000)


def stream(peer, frames):
    async def run():
        await peer.connect()
        for frame in frames:
            await peer.send_binary(frame)
    asyncio.run(run())


def results(peer):
    events = []
    while not peer._inbound.empty():
        item = peer._inbound.get_nowait()
        events.append(json.loads(item.text)['header']['event'])
    return events


def test_peer_reports_progress_well_inside_the_adapter_read_timeout():
    peer = SyntheticAsrPeer({'provider_task_id': 'synthetic-task'})
    # 20 seconds of live audio, one second per frame as a browser would upload it.
    stream(peer, [SECOND] * 20)
    events = results(peer)
    assert set(events) == {'result-generated'}
    # One event at the first frame and then one per 3 seconds: never 15 seconds of silence.
    assert len(events) == 7
    assert Deadlines().read > 3 * SyntheticAsrPeer.PROGRESS_SAMPLES / 16000


def test_short_window_still_gets_a_single_partial():
    peer = SyntheticAsrPeer({'provider_task_id': 'synthetic-task'})
    stream(peer, [SECOND])
    assert results(peer) == ['result-generated']
