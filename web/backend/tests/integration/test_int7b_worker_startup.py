"""TBD-03: a storage outage must not extend a recording envelope's lifetime."""
from dataclasses import replace
from datetime import timedelta
from secrets import token_bytes
import socket
from types import SimpleNamespace
from uuid import uuid4

import pytest
import sqlalchemy as sa

from classroom_web.domain.filetrans import DESTINATION
from classroom_web.domain.media import ObjectUnavailable
from classroom_web.entrypoints import runtime_services, runtime_worker
from classroom_web.entrypoints.runtime_config import ConfigurationError, Features, StoreSettings
from classroom_web.infrastructure.object_store import S3ObjectStore
from deletion_support import auth, d, deploy, one, pg, services
from object_service import ACCESS, REGION, SECRET
from test_billing_integration import fee_control
from test_capture_admission_switch import write_switch
from test_capture_recovery import acquire, capture
from test_int7b_recording import expire_lease, issue, recording


@pytest.fixture
def startup(recording, fee_control, tmp_path):
    # Isolated module database. Run every database check in build_shared with real restricted logins.
    m = recording
    stores = m.deploy.services
    destinations = dict(qa=('fake', 'qa-deterministic-v1', 'synthetic'),
                        review=('fake', 'review-deterministic-v1', 'synthetic'),
                        asr=('aliyun', 'qwen-audio-3.1-asr-flash-streaming', 'cn-beijing'),
                        filetrans=(DESTINATION['provider'], DESTINATION['model'], DESTINATION['region']))
    prices = {kind: uuid4() for kind in destinations}
    consents = {kind: dict(version='synthetic-v1', text='Synthetic ' + kind)
                for kind in ('microphone', 'recovery', 'asr')}
    with m.pg.admin.begin() as c:
        write_switch(c, fee_control.actor, True)
        c.execute(sa.text("""INSERT INTO capture_consent_texts(kind,version,body) VALUES(:kind,:version,:text)
            ON CONFLICT DO NOTHING"""), [dict(kind=kind, **item) for kind, item in consents.items()])
        c.execute(sa.text("""INSERT INTO price_catalog(id,provider,model,region,revision,currency,rates,
            minimum_microyuan,synthetic,effective_at) VALUES(:id,:p,:m,:r,:rev,'CNY','{}',0,true,now())"""),
                  [dict(id=prices[k], p=p, m=model, r=r, rev=str(prices[k]))
                   for k, (p, model, r) in destinations.items()])
    config = SimpleNamespace(
        database=dict(runtime=m.pg.runtime_url, deletion=m.deploy.worker_url,
                      scheduler=fee_control.scheduler.engine.url, billing_reconciler=fee_control.reconciler.url),
        features=Features(qa=False, review=False, sync=False, capture=True, asr=False, filetrans=False,
                          trust_device=True, cache_recovery=True),
        keys=dict(cursor=token_bytes(32), confirmation=token_bytes(32)), cache_keks=m.crypto._keys.copy(),
        media=StoreSettings(stores.media.endpoint, m.deploy.media_bucket, REGION, ACCESS, SECRET),
        ledger=StoreSettings(stores.ledger.endpoint, m.deploy.ledger_bucket, REGION, ACCESS, SECRET),
        prices=prices, capture_consents=consents, billing_actor=fee_control.actor, private_dir=tmp_path)
    # One key is within its reminder window and must be left completely alone.
    near = acquire(m, persistent_recovery=True)
    live = issue(m, near)['key_id']
    deadline = expire_lease(m, near, timedelta(hours=167)) + timedelta(hours=168)
    old = acquire(m, persistent_recovery=True, confirm_takeover=True, expected_lease_id=near['id'])
    due = issue(m, old)['key_id']
    ended = expire_lease(m, old, timedelta(hours=168))
    try:
        yield SimpleNamespace(m=m, config=config, live=live, due=due, deadline=deadline, ended=ended,
                              ready=tmp_path / 'ready')
    finally:
        m.deletion.reconcile()
        assert m.deletion.ready


def envelope(m, key):
    return one(m, """SELECT wrapped_dek IS NULL AS erased, destroyed_at, destroy_at, last_reminder_day
                     FROM cache_keys WHERE id=:id""", id=key)


@pytest.mark.parametrize(('stage', 'enabled'), [('media', False), ('media', True), ('capture', True), ('ledger', True)])
def test_failed_bucket_check_expires_only_due_recordings(startup, stage, enabled, monkeypatch):
    s = startup
    m, config = s.m, s.config
    config.features = replace(config.features, cache_recovery=enabled)
    with m.pg.admin.begin() as c:
        c.execute(sa.text('UPDATE identity_control.cache_policy SET history_enabled=:enabled'), dict(enabled=enabled))
    assert m.deletion.ready and not envelope(m, s.due)['erased']
    assert envelope(m, s.live) == dict(erased=False, destroy_at=s.deadline, destroyed_at=None, last_reminder_day=None)
    with socket.socket() as offline:
        # A bound, non-listening loopback port makes the selected SDK probe fail without stopping a shared service.
        offline.bind(('127.0.0.1', 0))
        endpoint = f'http://127.0.0.1:{offline.getsockname()[1]}'
        expected = 'media verification failed (ObjectUnavailable)'
        if stage == 'ledger':
            config.ledger = replace(config.ledger, endpoint=endpoint)
            expected = 'ledger verification failed (LedgerUnavailable)'
        elif stage == 'media':
            config.media = replace(config.media, endpoint=endpoint)
        else:
            # Inject only the second check racing another real verifier. No admission before that check.
            original = S3ObjectStore.validate_private
            checks = []

            def race(store):
                checks.append(m.deploy.queue.admission())
                if len(checks) == 2:
                    m.deletion.reconcile()
                    assert m.deletion.ready
                    raise ObjectUnavailable('do not log raw storage diagnostics')
                original(store)

            monkeypatch.setattr(S3ObjectStore, 'validate_private', race)
        with pytest.raises(runtime_services.DeletionAdmissionError) as failure:
            runtime_worker.run(config, once=True, ready_file=s.ready)
        assert str(failure.value) == expected
        if stage == 'capture':
            assert checks == [None, None]
    assert not s.ready.exists() and m.deploy.queue.admission() is None and not m.deletion.ready
    due = envelope(m, s.due)
    assert due['erased'] and due['destroyed_at'] is not None and due['destroy_at'] == s.ended + timedelta(hours=168)
    assert envelope(m, s.live) == dict(erased=False, destroy_at=s.deadline, destroyed_at=None, last_reminder_day=None)
    assert one(m, 'SELECT count(*) AS n FROM notifications WHERE object_id IN (:due,:live)',
               due=s.due, live=s.live)['n'] == 0
    assert one(m, 'SELECT count(*) AS n FROM identity_control.cache_recovery_mail WHERE owner_id=:owner',
               owner=m.uid)['n'] == 0


@pytest.mark.parametrize(('fault', 'diagnostic'), [('role', 'database.deletion'), ('catalog', 'prices.qa'),
                                                   ('settings', 'media verification failed (ValueError)')])
def test_bad_settings_never_authorize_expiry(startup, fault, diagnostic):
    s = startup
    config, m = s.config, s.m
    if fault == 'role':
        m.deploy.queue.close_admission()
        config.database['deletion'] = m.pg.runtime_url
    elif fault == 'catalog':
        config.prices['qa'] = uuid4()
    else:
        config.media = replace(config.media, bucket='!')
    before = envelope(m, s.due)
    assert not before['erased']
    with pytest.raises(ConfigurationError) as failure:
        runtime_worker.run(config, once=True, ready_file=s.ready)
    assert type(failure.value) is ConfigurationError and str(failure.value).startswith(diagnostic)
    assert not s.ready.exists() and m.deploy.queue.admission() is None
    assert envelope(m, s.due) == before
