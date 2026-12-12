"""Cache expiry and KEK rotation against independent real PostgreSQL transactions."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from datetime import timedelta, timezone
from secrets import compare_digest, token_bytes
from threading import Event
from time import monotonic, sleep
from uuid import UUID, uuid4

import pytest
import sqlalchemy as sa

from classroom_web.entrypoints.cache_kek import remaining, rewrap_batch
from classroom_web.domain.data import OwnerContext
from classroom_web.infrastructure.cache_key_crypto import CacheKeyCrypto
from classroom_web.test_support import SYNTHETIC_PASSWORD, synthetic_connect_args
from conftest import migrated_database
from test_authentication import auth, post
from test_cache_keys import cache, request_body, unlock
from test_int7b_cache_recovery import (
    activate_history, assert_error, fresh_login, instant, recover, recovery_body,
    recovery_headers, release_draft,
)


@pytest.fixture
def pg():
    # Operator batches cover the entire deployment. Every envelope in this
    # disposable DB must belong to this test's synthetic key ring.
    with migrated_database() as database:
        yield database


def sweep(connection):
    connection.exec_driver_sql('SET LOCAL ROLE classroom_web_deletion_worker')
    return connection.scalar(sa.text('SELECT public.classroom_web_sweep_cache_keys(100)'))


def wait_for_lock(admin, backend_pid):
    end = monotonic() + 3
    with admin.connect().execution_options(isolation_level='AUTOCOMMIT') as probe:
        while monotonic() < end:
            if probe.scalar(sa.text("""
                SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database()
                              AND :pid=ANY(pg_blocking_pids(pid)))
            """), {'pid': backend_pid}):
                return
            sleep(.005)
    pytest.fail('The competing operation never waited on the database transaction')


@contextmanager
def operator(pg):
    name = 'pr02a_kek_' + uuid4().hex
    with pg.admin.begin() as connection:
        connection.exec_driver_sql(f'CREATE ROLE "{name}" LOGIN INHERIT NOSUPERUSER NOBYPASSRLS')
        connection.exec_driver_sql(f'GRANT classroom_web_cache_operator TO "{name}"')
    engine = sa.create_engine(pg.admin_url.set(username=name, password=SYNTHETIC_PASSWORD),
                              hide_parameters=True, connect_args=synthetic_connect_args())
    try:
        yield engine
    finally:
        engine.dispose()
        with pg.admin.begin() as connection:
            connection.exec_driver_sql(f'DROP ROLE "{name}"')


def test_destruction_commits_ahead_of_competing_release(cache):
    source = cache.session['device_id']
    original = release_draft(cache)
    fresh_login(cache)
    body = recovery_body(cache, source, original['key_id'])
    headers = recovery_headers(cache, body)
    with cache.a.pg.admin.begin() as setup:
        setup.execute(sa.text("""
            UPDATE auth_sessions SET established_at=clock_timestamp()-interval '182 days',
                   idle_deadline=clock_timestamp()-interval '180 days' WHERE device_id=:source
        """), {'source': source})
    with ThreadPoolExecutor(max_workers=1) as pool:
        with cache.a.pg.admin.begin() as destruction:
            pid = destruction.scalar(sa.text('SELECT pg_backend_pid()'))
            assert sweep(destruction) == 1
            future = pool.submit(recover, cache, body, headers)
            wait_for_lock(cache.a.pg.admin, pid)
        result = future.result(timeout=5)
    assert_error(result, 410, 'GONE')
    with cache.a.pg.admin.connect() as probe:
        assert probe.execute(sa.text("""
            SELECT wrapped_dek IS NULL, destroyed_at>=destroy_at FROM cache_keys WHERE id=:key
        """), {'key': body['key_id']}).one() == (True, True)
        assert probe.scalar(sa.text("""
            SELECT count(*) FROM identity_control.cache_recovery_releases WHERE key_id=:key
        """), {'key': body['key_id']}) == 0


def test_an_inflight_idle_renewal_keeps_its_device_current(cache):
    key = release_draft(cache)
    uid, did = cache.a.uid, cache.session['device_id']
    with cache.a.pg.admin.begin() as setup:
        sid, old_end = setup.execute(sa.text("""
            UPDATE auth_sessions SET updated_at=clock_timestamp()-interval '2 minutes',
                idle_deadline=clock_timestamp()+interval '2 seconds' WHERE device_id=:did
            RETURNING id,idle_deadline
        """), {'did': did}).one()
    with cache.a.pg.db.transaction(OwnerContext(uid)) as touch:
        assert touch.connection.scalar(sa.text("""
            SELECT classroom_web_touch_session(:uid,:sid,:did,1,'student')
        """), dict(uid=uid, sid=sid, did=did))
        # The renewal is valid and uncommitted. The worker's snapshot now
        # sees an expired session, but the locked owner is still in use.
        with cache.a.pg.admin.begin() as runner:
            runner.execute(sa.text('SELECT pg_sleep_until(:deadline)'), {'deadline': old_end})
            assert sweep(runner) == 0
    with cache.a.pg.admin.begin() as runner:
        assert sweep(runner) == 0
    with cache.a.pg.admin.connect() as probe:
        assert probe.execute(sa.text("""
            SELECT superseded_at,wrapped_dek IS NOT NULL FROM cache_keys WHERE id=:id
        """), {'id': key['key_id']}).one() == (None, True)


def test_release_crossing_day_180_rolls_back_even_with_sweeper_delayed(cache, monkeypatch):
    source = cache.session['device_id']
    key = release_draft(cache)
    fresh_login(cache)
    body = recovery_body(cache, source, key['key_id'])
    headers = recovery_headers(cache, body)
    with cache.a.pg.admin.begin() as setup:
        setup.execute(sa.text("""
            UPDATE auth_sessions SET established_at=clock_timestamp()-interval '181 days',
                idle_deadline=clock_timestamp()-interval '4320 hours'+interval '2 seconds'
            WHERE device_id=:source
        """), {'source': source})

    unwrapped = Event()
    unwrap = cache.service.crypto.unwrap
    def finish_at_deadline(row):
        material = unwrap(row)
        unwrapped.set()
        # Deterministically cross the database deadline during a real unwrap.
        with cache.a.pg.admin.connect() as probe:
            probe.execute(sa.text('SELECT pg_sleep_until(:deadline)'), {'deadline': row['destroy_at']})
        return material
    monkeypatch.setattr(cache.service.crypto, 'unwrap', finish_at_deadline)
    assert_error(recover(cache, body, headers), 410, 'GONE')
    assert unwrapped.is_set()
    with cache.a.pg.admin.connect() as probe:
        assert probe.scalar(sa.text('SELECT consumed_at FROM reauth_proofs WHERE operation_key=:id'),
                            {'id': headers['Idempotency-Key']}) is None
        assert probe.scalar(sa.text('SELECT count(*) FROM identity_control.cache_recovery_releases WHERE key_id=:id'),
                            {'id': key['key_id']}) == 0
    with cache.a.pg.admin.begin() as connection:
        assert sweep(connection) == 1


def test_resolution_honors_both_deadlines(cache):
    key = release_draft(cache)
    source = cache.session['device_id']
    # Two hours remain at full login. This particular key must retire before
    # the usual post-resolution 24 hours have elapsed.
    with cache.a.pg.admin.begin() as connection:
        end = connection.scalar(sa.text("""
            UPDATE auth_sessions SET established_at=clock_timestamp()-interval '181 days',
                idle_deadline=clock_timestamp()-interval '4318 hours' WHERE device_id=:source
            RETURNING idle_deadline
        """), {'source': source})
    fresh_login(cache)
    body = recovery_body(cache, source, key['key_id'])
    assert recover(cache, body).status_code == 200
    resolved = post(cache.a, f"/me/cache-recovery/{key['key_id']}/resolve",
                    dict(outcome='exported', resolution_confirmed=True), cache.session['csrf_token'])
    assert resolved.status_code == 200
    assert instant(resolved.json()['destroy_at']) == end.astimezone(timezone.utc) + timedelta(days=180)
    with cache.a.pg.admin.begin() as connection:
        assert sweep(connection) == 0
    with cache.a.pg.admin.connect() as connection:
        assert connection.scalar(sa.text('SELECT wrapped_dek IS NOT NULL FROM cache_keys WHERE id=:key'),
                                 {'key': key['key_id']})


def test_worker_destroys_a_resolved_key_only_after_24_hours(cache):
    key_id = release_draft(cache)['key_id']
    # Create two snapshots of a completed resolution, on opposite sides of
    # its grace period. Each has the same legitimate 180-day outer bound.
    with cache.a.pg.admin.begin() as connection:
        first, second = uuid4(), uuid4()
        for new_key, hours, version in ((first, 23, 2), (second, 24, 3)):
            connection.execute(sa.text("""
                INSERT INTO cache_keys(id,owner_id,device_id,purpose,wrapped_dek,kek_version,key_version,
                    superseded_at,resolved_at,resolution_outcome,destroy_at)
                SELECT :id,owner_id,device_id,purpose,wrapped_dek,kek_version,:version,
                    transaction_timestamp()-interval '2 days', transaction_timestamp()-:hours*interval '1 hour',
                    'synced',transaction_timestamp()+(24-:hours)*interval '1 hour'
                FROM cache_keys WHERE id=:source
            """), dict(id=new_key, hours=hours, version=version, source=key_id))
    with cache.a.pg.admin.begin() as connection:
        assert sweep(connection) == 1
    with cache.a.pg.admin.connect() as connection:
        rows = dict(connection.execute(sa.text("""
            SELECT id,wrapped_dek IS NULL FROM cache_keys WHERE id IN (:first,:second)
        """), dict(first=first, second=second)).all())
        assert rows == {first: False, second: True}
        assert connection.scalar(sa.text("SELECT count(*) FROM notifications WHERE object_id=:id"),
                                 {'id': second}) == 0


def test_rewrap_resumes_and_serializes_with_inflight_release(cache, monkeypatch):
    old, new = token_bytes(32), token_bytes(32)
    legacy = CacheKeyCrypto({'v1': old}, active_version='v1')
    ring = CacheKeyCrypto({'v1': old, 'v2': new}, active_version='v2')
    cache.service.crypto = legacy
    # The operator orders its batch by ID. An interrupted one-row run
    # therefore leaves the draft for the concurrent second run.
    ids = iter((UUID('00000000-0000-4000-8000-000000000001'), UUID('ffffffff-ffff-4fff-bfff-ffffffffffff')))
    monkeypatch.setattr('classroom_web.application.cache_keys.uuid4', lambda: next(ids))
    learning = unlock(cache, {**request_body(cache), 'scope': 'learning'})
    assert learning.status_code == 200
    body, original = activate_history(cache)
    cache.service.crypto = ring
    with operator(cache.a.pg) as engine:
        assert remaining(engine, 'v1') == 2
        with engine.connect() as connection:
            stale = connection.execute(sa.text(
                "SELECT id,wrapped_dek FROM classroom_web_cache_rewrap_batch('v2', 1)")).one()
        assert rewrap_batch(engine, ring, 1) == (1, 1)
        assert remaining(engine, 'v1') == 1
        with engine.begin() as connection:
            assert connection.scalar(sa.text("""
                SELECT classroom_web_cache_rewrap_cas(:id,'v1',:old,'v2',:replacement)
            """), dict(id=stale.id, old=stale.wrapped_dek, replacement=stale.wrapped_dek)) is False
        with cache.a.pg.admin.connect() as connection:
            assert not connection.scalar(sa.text("SELECT classroom_web_cache_keks_available(ARRAY['v2'])"))
        headers = recovery_headers(cache, body)
        at_unwrap, allow_return = Event(), Event()
        # Separate operator and HTTP crypto instances so only HTTP pauses.
        cache.service.crypto = CacheKeyCrypto({'v1': old, 'v2': new}, active_version='v2')
        unwrap = cache.service.crypto.unwrap
        def holding(row):
            material = unwrap(row)
            at_unwrap.set()
            assert allow_return.wait(6)
            return material
        monkeypatch.setattr(cache.service.crypto, 'unwrap', holding)
        with ThreadPoolExecutor(max_workers=2) as pool:
            release = pool.submit(recover, cache, body, headers)
            try:
                assert at_unwrap.wait(5)
                rotation = pool.submit(rewrap_batch, engine, ring, 100)
                with cache.a.pg.admin.connect() as probe:
                    pid = probe.scalar(sa.text("""
                        SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND usename=:runtime
                            AND state='idle in transaction' AND query LIKE '%clock_timestamp()%'
                    """), {'runtime': cache.a.pg.login})
                assert pid is not None
                wait_for_lock(cache.a.pg.admin, pid)
            finally:
                allow_return.set()
            assert rotation.result(timeout=5)[1] >= 1
            result = release.result(timeout=5)
        assert result.status_code == 200
        assert compare_digest(result.json()['key_material_b64'], original['key_material_b64'])
        assert remaining(engine, 'v1') == 0
        assert rewrap_batch(engine, ring, 100) == (0, 0)
        cache.service.crypto = CacheKeyCrypto({'v2': new}, active_version='v2')
        replay = recover(cache, body)
        assert replay.status_code == 200
        assert compare_digest(replay.json()['key_material_b64'], original['key_material_b64'])
