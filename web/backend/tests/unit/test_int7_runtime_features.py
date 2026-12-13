import json
from contextlib import ExitStack
from pathlib import Path
from threading import Event
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest

from classroom_web.entrypoints.runtime_config import ConfigurationError, Features, KEY_NAMES, load_keys


LEGACY = dict(qa=False, review=False, sync=False, capture=False, asr=False, filetrans=False)


@pytest.mark.parametrize(('overrides', 'expected'), [
    ({}, (False, False)), ({'trust_device': True}, (True, False)),
    ({'account_deletion': True}, (False, True)),
    ({'trust_device': True, 'account_deletion': True}, (True, True)),
])
def test_legacy_and_explicit_offline_features(overrides, expected):
    features = Features.from_settings({**LEGACY, **overrides})
    assert features.cache_recovery is False
    assert (features.trust_device, features.account_deletion) == expected


@pytest.mark.parametrize('setting', ['trust_device', 'account_deletion', 'cache_recovery'])
@pytest.mark.parametrize('value', [1, 'false', None])
def test_optional_features_still_require_json_booleans(setting, value):
    with pytest.raises(ConfigurationError, match=setting):
        Features.from_settings({**LEGACY, setting: value})


def test_only_int7_fields_may_be_omitted():
    with pytest.raises(ConfigurationError, match='features.review is required'):
        Features.from_settings({k: v for k, v in LEGACY.items() if k != 'review'})


def test_history_requires_trust_and_explicit_enablement():
    with pytest.raises(ConfigurationError, match='requires features.trust_device'):
        Features.from_settings({**LEGACY, 'cache_recovery': True})
    assert Features.from_settings({**LEGACY, 'trust_device': True, 'cache_recovery': True}).cache_recovery


@pytest.mark.parametrize('enabled', [True, False])
def test_recording_worker_is_independent_of_mail_and_release_policy(monkeypatch, tmp_path, enabled):
    from classroom_web.entrypoints import runtime_worker as worker

    for name in ('PortableTaskWorker', 'PgIdentityRepository', 'PgAuthMailRepository', 'create_engine'):
        monkeypatch.setattr(worker, name, Mock())
    config = SimpleNamespace(features=Features(**LEGACY, trust_device=True, cache_recovery=enabled),
                             database=dict(identity=None, auth_mail=None, billing_operator=None),
                             private_dir=tmp_path, origin='https://testserver', keys={'mail': bytes(32)},
                             billing_actor=uuid4())
    queue = Mock()
    shared = SimpleNamespace(database=object(), scheduler=object(), lifecycle=object(), queue=queue,
                             deletion=SimpleNamespace(ready=True), portable_jobs=object())
    with ExitStack() as stack:
        # When recovery is enabled even startup mail failures must be isolated.
        # The legacy path still checks its mailbox at startup.
        if not enabled:
            with pytest.raises(worker.WorkerStartupError, match='mailbox'):
                worker.build_groups(config, shared, stack)
            (tmp_path / 'mailbox').mkdir()
        groups = worker.build_groups(config, shared, stack)
        jobs = {name: action for group, _ in groups for name, action in group}
        assert ('cache-digest' in jobs) is enabled
        assert ('recording-expiry' in jobs) is not enabled
        assert ('cache-retention' in jobs) is enabled
        if enabled:
            mail, = [group for group, _ in groups if 'action-mail' in dict(group)]
            assert worker.poll(mail, Event(), startup=True) is False
        jobs['cache-retention' if enabled else 'recording-expiry']()
        (queue.sweep_cache_keys if enabled else queue.expire_recordings).assert_called_once_with()
        queue.reset_mock()
        shared.deletion.ready = False
        jobs['cache-retention' if enabled else 'recording-expiry']()
        queue.expire_recordings.assert_called_once_with()
        queue.sweep_cache_keys.assert_not_called()
        for name in ('legacy', 'qa', 'review', 'portable/deletion'):
            assert jobs[name]() is False
        if enabled:
            dispatcher = Mock()
            monkeypatch.setattr(worker, 'CacheDigestDispatcher', dispatcher)
            assert jobs['cache-digest']() is False
            dispatcher.assert_not_called()


@pytest.mark.parametrize('failure', ['ledger', 'before', 'during'])
def test_closed_startup_expires_only_until_stopped(monkeypatch, tmp_path, failure):
    from classroom_web.entrypoints import runtime_services, runtime_worker

    ready, stop = tmp_path / 'ready', tmp_path / 'stop'
    disposed = Event()
    deletion = SimpleNamespace(ready=failure == 'during')

    def start(config, stack):
        stack.callback(disposed.set)
        if failure == 'ledger':
            raise runtime_services.DeletionAdmissionError('ledger')
        return SimpleNamespace(deletion=deletion)

    def close():
        deletion.ready = False

    monkeypatch.setattr(runtime_services, 'build_shared', start)
    groups = Mock(return_value=[([('close', close)], 30)])
    monkeypatch.setattr(runtime_worker, 'build_groups', groups)
    queue = Mock()
    monkeypatch.setattr(runtime_worker, 'PgDeletionQueue', Mock(return_value=queue))

    def expire():
        assert disposed.is_set() and not ready.exists()
        if queue.expire_recordings.call_count == 2:
            stop.touch()
        return 100

    queue.expire_recordings.side_effect = expire
    config = SimpleNamespace(database={'deletion': 'restricted-worker'})
    with pytest.raises(runtime_services.DeletionAdmissionError):
        runtime_worker.run(config, stop_file=stop, ready_file=ready)
    assert groups.call_count == int(failure == 'during')
    assert not ready.exists() and queue.expire_recordings.call_count == 2
    queue.sweep_cache_keys.assert_not_called()
    queue.open_admission.assert_not_called()
    queue.dispose.assert_called_once_with()


def test_other_configuration_errors_do_not_start_expiry(monkeypatch):
    from classroom_web.entrypoints import runtime_services, runtime_worker

    monkeypatch.setattr(runtime_services, 'build_shared', Mock(side_effect=ConfigurationError('prices')))
    queue = Mock()
    monkeypatch.setattr(runtime_worker, 'PgDeletionQueue', queue)
    with pytest.raises(ConfigurationError, match='prices'):
        runtime_worker.run(object(), once=True)
    queue.assert_not_called()


def test_unconfigured_http_app_exposes_four_disabled_operations():
    from fastapi.testclient import TestClient
    from classroom_web.entrypoints.http import PREFIX, create_app

    root = Path(__file__).resolve().parents[4]
    contract = json.loads((root / 'docs/web-alpha/architecture/contracts/openapi.json').read_text(encoding='utf8'))
    app = create_app(auth=object(), contract=contract, origin='https://testserver')
    with TestClient(app, base_url='https://testserver') as client:
        requests = [('GET', '/me/cache-recovery'), ('POST', '/me/cache-recover'),
                    ('POST', f'/me/cache-recovery/{uuid4()}/resolve'), ('POST', '/me/cache-pending')]
        for method, path in requests:
            response = client.request(method, PREFIX + path, headers={'Origin': 'https://testserver',
                'Sec-Fetch-Site': 'same-origin', 'Content-Type': 'application/json'})
            assert response.status_code == 503
            assert response.json()['error']['code'] == 'SERVICE_DISABLED'
            assert response.headers['cache-control'] == 'no-store'


def test_versioned_keks_preserve_legacy_envelopes_and_require_distinct_material():
    refs = {name: bytes([i] * 32).hex() for i, name in enumerate(KEY_NAMES)}
    def read(value, _name):
        return value
    keys, old, active = load_keys(refs, read)
    assert active == 'int3-v1' and old == {active: keys['cache']}
    versions = {'int3-v1': refs['cache'], 'v2': 'ff' * 32}
    ring = {**refs, 'cache': {'versions': versions, 'active_version': 'v2'}}
    keys, keks, active = load_keys(ring, read)
    assert active == 'v2' and keks == {**old, 'v2': keys['cache']}
    for invalid in ({'active_version': 'missing', 'versions': versions},
                    {'active_version': 'v2', 'versions': {**versions, 'v2': refs['mail']}},
                    {'active_version': 'v2', 'versions': {**versions, 'v2': refs['cache']}}):
        with pytest.raises(ConfigurationError):
            load_keys({**refs, 'cache': invalid}, read)
