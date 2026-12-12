"""Real, disposable PostgreSQL. All relative times are anchored to the database clock."""
from contextlib import contextmanager
from datetime import timedelta, timezone
import json
import secrets
from types import SimpleNamespace
from uuid import uuid4

import pytest
import sqlalchemy as sa

from classroom_web.infrastructure.auth_mail import PgAuthMailRepository
from classroom_web.infrastructure.cache_key_crypto import CacheKeyCrypto
from classroom_web.infrastructure.cache_recovery_mail import CACHE_DIGEST_CALLS, CacheDigestCipher, CacheDigestDispatcher
from classroom_web.infrastructure.deletion_repository import PgDeletionQueue
from classroom_web.infrastructure.synthetic_delivery import SyntheticMailbox
from classroom_web.test_support import SYNTHETIC_PASSWORD
from conftest import migrated_database


@pytest.fixture(scope='module')
def workers():
    with migrated_database() as pg:
        suffix = uuid4().hex[:12]
        mail_login = 'pr02a_mail_' + suffix
        worker_login = 'pr02a_sweep_' + suffix
        with pg.admin.begin() as db:
            db.exec_driver_sql(f'CREATE ROLE "{worker_login}" LOGIN INHERIT')
            db.exec_driver_sql(f'GRANT classroom_web_deletion_worker TO "{worker_login}"')
            db.exec_driver_sql(f'CREATE ROLE "{mail_login}" LOGIN NOINHERIT')
            db.exec_driver_sql(f'GRANT USAGE ON SCHEMA identity_api TO "{mail_login}"')
            for name in CACHE_DIGEST_CALLS:
                db.exec_driver_sql(f'GRANT EXECUTE ON FUNCTION identity_api.{name}(jsonb) TO "{mail_login}"')
            db.exec_driver_sql("""UPDATE identity_control.cache_policy SET enabled=true, history_enabled=true,
                policy_revision='synthetic-sweeper', reauth_window_seconds=120""")
        worker_url = pg.admin_url.set(username=worker_login, password=SYNTHETIC_PASSWORD)
        queue = PgDeletionQueue(worker_url.render_as_string(hide_password=False))
        mail_url = pg.admin_url.set(username=mail_login, password=SYNTHETIC_PASSWORD)
        repo = PgAuthMailRepository(mail_url.render_as_string(hide_password=False))
        try:
            yield SimpleNamespace(pg=pg, queue=queue, repo=repo, cipher=CacheDigestCipher(secrets.token_bytes(32)))
        finally:
            queue.dispose()
            repo.dispose()
            with pg.admin.begin() as db:
                for name in (worker_login, mail_login):
                    db.exec_driver_sql(f'DROP OWNED BY "{name}"')
                    db.exec_driver_sql(f'DROP ROLE "{name}"')


@pytest.fixture
def make_owner(workers):
    owners = []

    def make():
        uid = uuid4()
        with workers.pg.admin.begin() as db:
            db.execute(sa.text("""INSERT INTO users(id,normalized_email,role,state,email_verified_at)
                VALUES(:uid,:email,'student','active',clock_timestamp())"""),
                dict(uid=uid, email=str(uid)+'@example.test'))
        owners.append(uid)
        return uid

    yield make
    with workers.pg.admin.begin() as db:
        for uid in owners:
            db.execute(sa.text("UPDATE users SET state='erasing' WHERE id=:uid"), dict(uid=uid))


def historical_key(workers, owner, elapsed, *, count=None, purpose='draft'):
    # Provision sessions already ended at a chosen DB timestamp. Let the real
    # sweeper derive superseded_at and retirement; never overwrite a fixed deadline.
    did, sid, kid = uuid4(), uuid4(), uuid4()
    with workers.pg.admin.begin() as db:
        ended = db.scalar(sa.text("SELECT clock_timestamp() - make_interval(secs=>:seconds)"),
                          dict(seconds=elapsed.total_seconds())).astimezone(timezone.utc)  # Elapsed time, not local days.
        started = ended - timedelta(hours=2)
        db.execute(sa.text("""INSERT INTO devices(id,owner_id,device_name,created_at)
            VALUES(:did,:uid,'synthetic private device label',:started)"""),
            dict(did=did, uid=owner, started=started))
        db.execute(sa.text("""INSERT INTO auth_sessions(id,owner_id,device_id,logical_session_id,
            token_hash,established_at,security_epoch,role,mfa_level,idle_deadline,absolute_deadline,revoked_at)
            VALUES(:sid,:uid,:did,:sid,:token,:started,1,'student','none',:deadline,:deadline,:ended)"""),
            dict(sid=sid, uid=owner, did=did, token=secrets.token_hex(32), started=started,
                 deadline=ended+timedelta(hours=1), ended=ended))
        meta = dict(id=kid, owner_id=owner, device_id=did, purpose=purpose, class_session_id=None, key_version=1)
        envelope = CacheKeyCrypto({'v1': secrets.token_bytes(32)}, active_version='v1').create(meta)
        db.execute(sa.text("""INSERT INTO cache_keys(id,owner_id,device_id,purpose,key_version,wrapped_dek,
            kek_version,created_at,reported_pending,reported_at)
            VALUES(:id,:owner_id,:device_id,:purpose,1,:wrapped_dek,:kek_version,:created,:count,:reported)"""),
            dict(**meta, **envelope, created=started, count=count, reported=started if count is not None else None))
    return kid, ended


def drain(workers, batch=2):
    for _ in range(32):
        if workers.queue.sweep_cache_keys(batch) == 0:
            return
    pytest.fail('bounded cache sweep did not converge')


def test_points_outage_empty_and_learning(workers, make_owner):
    uid = make_owner()
    points = (0, 30, 60, 90, 120, 150, 173, 179)
    keys = {point: historical_key(workers, uid, timedelta(days=point)) for point in points}
    just_before, _ = historical_key(workers, uid, timedelta(days=180, minutes=-5), count=0)
    empty_due, _ = historical_key(workers, uid, timedelta(days=180), count=0)
    due, _ = historical_key(workers, uid, timedelta(days=180))
    learning, _ = historical_key(workers, uid, timedelta(seconds=1), purpose='learning')
    revoked, _ = historical_key(workers, uid, timedelta(days=179))
    revoked_due, _ = historical_key(workers, uid, timedelta(days=180))
    with workers.pg.admin.begin() as db:
        db.execute(sa.text('UPDATE cache_keys SET revoked_at=clock_timestamp() WHERE id IN (:old,:due)'),
                   dict(old=revoked, due=revoked_due))
    drain(workers)
    assert workers.queue.sweep_cache_keys(100) == 0
    with workers.pg.admin.connect() as db:
        rows = db.execute(sa.text("""SELECT id,superseded_at,destroy_at,destroyed_at,wrapped_dek,last_reminder_day
            FROM cache_keys WHERE owner_id=:uid"""), dict(uid=uid)).mappings()
        by_id = {row['id']: row for row in rows}
        notices = list(db.execute(sa.text("""SELECT object_id,message_code,dedupe_key,kind FROM notifications
            WHERE owner_id=:uid"""), dict(uid=uid)))
        assert len(notices) == len(points) + 4
        for day, (kid, ended) in keys.items():
            row = by_id[kid]
            assert row['superseded_at'] == ended and row['destroy_at']-ended == timedelta(days=180)
            assert row['destroyed_at'] is None and row['wrapped_dek'] is not None and row['last_reminder_day'] == day
            assert (kid, 'CACHE_KEY_RECOVERY_DUE', f'cache-key:{kid}:{day}', 'security') in notices
        assert (due, 'CACHE_KEY_DESTROYED', f'cache-key:{due}:180', 'security') in notices
        assert (revoked_due, 'CACHE_KEY_DESTROYED', f'cache-key:{revoked_due}:180', 'security') in notices
        assert by_id[revoked]['superseded_at'] is not None and by_id[revoked]['last_reminder_day'] is None
        assert by_id[revoked]['wrapped_dek'] is not None
        assert by_id[just_before]['wrapped_dek'] is not None and by_id[just_before]['last_reminder_day'] == 179
        assert (just_before, 'CACHE_KEY_RECOVERY_DUE', f'cache-key:{just_before}:179', 'security') in notices
        assert (empty_due, 'CACHE_KEY_DESTROYED', f'cache-key:{empty_due}:180', 'security') in notices
        for kid in (due, empty_due, learning, revoked_due):
            assert by_id[kid]['destroyed_at'] is not None and by_id[kid]['wrapped_dek'] is None
        # Exact microsecond boundary separately from the wall time taken by this test.
        for day, before in ((173, 150), (179, 173)):
            assert db.execute(sa.text("""SELECT
                public.int7b_reminder_point(n,n+:day*interval '24 hours'-interval '1 microsecond'),
                public.int7b_reminder_point(n,n+:day*interval '24 hours') FROM (SELECT now() n) t"""),
                dict(day=day)).one() == (before, day)


def test_zero_before_offline_work_preserves_draft_notices_and_digest_until_resolved(workers, make_owner, tmp_path):
    uid = make_owner()
    points = (0, 30, 60, 90, 120, 150, 173, 179)
    keys = {day: historical_key(workers, uid, timedelta(days=day), count=0) for day in points}
    handled, _ = historical_key(workers, uid, timedelta(days=179, hours=1), count=0)
    with workers.pg.admin.begin() as db:
        # History was already listed after the source session ended. No further
        # count can arrive, and the worker must select the key by reminder time.
        db.execute(sa.text("""SELECT public.classroom_web_mark_cache_device(owner_id,device_id,id)
            FROM cache_keys WHERE owner_id=:uid"""), dict(uid=uid))
        db.execute(sa.text("""UPDATE cache_keys SET resolved_at=clock_timestamp(),resolution_outcome='exported'
            WHERE id=:kid"""), dict(kid=handled))
    drain(workers, batch=1)
    assert workers.queue.sweep_cache_keys(100) == 0
    with workers.pg.admin.connect() as db:
        rows = db.execute(sa.text("""SELECT id,reported_pending,last_reminder_day FROM cache_keys
            WHERE owner_id=:uid"""), dict(uid=uid)).all()
        assert set(rows) == {(kid, 0, day) for day, (kid, _) in keys.items()} | {(handled, 0, None)}
        notices = db.execute(sa.text("""SELECT object_id,dedupe_key FROM notifications WHERE owner_id=:uid
            AND message_code='CACHE_KEY_RECOVERY_DUE' AND resolved_at IS NULL"""), dict(uid=uid)).all()
        assert len(notices) == len(points)
        assert set(notices) == {(kid, f'cache-key:{kid}:{day}') for day, (kid, _) in keys.items()}
    dispatcher = CacheDigestDispatcher(workers.repo, workers.cipher, SyntheticMailbox(tmp_path, 'https://testserver'))
    assert dispatcher.dispatch_once() == dict(claimed=1, sent=1, discarded=0, failed=0)
    message, = tmp_path.glob('*.json')
    assert json.loads(message.read_bytes()) == {
        'email': str(uid)+'@example.test', 'purpose': 'cache_recovery',
        'body': {'count': len(points)-1,
                 'earliest_deadline': (keys[179][1]+timedelta(days=180)).strftime('%Y-%m-%dT%H:%M:%S.%fZ')}}


def test_interrupted_batch_and_two_real_worker_connections(workers, make_owner):
    orphan, *owners = sorted(make_owner() for _ in range(3))
    orphan_key, _ = historical_key(workers, orphan, timedelta(days=180))
    with workers.pg.admin.begin() as db:
        # A legacy fixture with no login record has no defensible end time.
        # This first owner must neither lose its key nor starve eligible owners.
        db.execute(sa.text("DELETE FROM auth_sessions WHERE owner_id=:uid"), dict(uid=orphan))
    keys = [historical_key(workers, uid, timedelta(days=150))[0] for uid in owners]
    with workers.queue.engine.connect() as first:
        tx = first.begin()
        workers.queue._check(first)
        assert first.scalar(sa.text("SELECT public.classroom_web_sweep_cache_keys(1)")) == 1
        # First transaction is still open. The independent worker skips its
        # locked owner and commits exactly one different notice.
        assert workers.queue.sweep_cache_keys(1) == 1
        tx.rollback()
    with workers.pg.admin.connect() as db:
        assert db.scalar(sa.text('SELECT count(*) FROM notifications WHERE object_id IN (:a,:b)'),
                         dict(a=keys[0], b=keys[1])) == 1
    drain(workers, batch=1)
    with workers.pg.admin.connect() as db:
        assert db.scalar(sa.text("SELECT superseded_at IS NULL AND wrapped_dek IS NOT NULL FROM cache_keys WHERE id=:id"),
                         dict(id=orphan_key))
        assert set(db.execute(sa.text("""SELECT object_id,count(*) FROM notifications
            WHERE object_id IN (:a,:b) GROUP BY object_id"""), dict(a=keys[0], b=keys[1]))) == {
                (keys[0], 1), (keys[1], 1)}


def test_sweep_after_outage_skips_intermediate_points_and_resolves_handled_notices(workers, make_owner):
    uid = make_owner()
    near, near_end = historical_key(workers, uid, timedelta(days=179))
    expired, expired_end = historical_key(workers, uid, timedelta(days=180))
    with workers.pg.admin.begin() as db:
        for kid, ended in ((near, near_end), (expired, expired_end)):
            db.execute(sa.text("""SELECT public.classroom_web_mark_cache_device(owner_id,device_id,id)
                FROM cache_keys WHERE id=:kid"""), dict(kid=kid))
            db.execute(sa.text('UPDATE cache_keys SET last_reminder_day=0 WHERE id=:kid'), dict(kid=kid))
            db.execute(sa.text('SELECT public.int7b_cache_notice(:uid,:kid,0)'), dict(uid=uid, kid=kid))
            db.execute(sa.text('UPDATE notifications SET created_at=:ended WHERE object_id=:kid'),
                       dict(kid=kid, ended=ended))
    drain(workers)
    with workers.pg.admin.connect() as db:
        rows = db.execute(sa.text("""SELECT object_id,dedupe_key,resolved_at IS NOT NULL FROM notifications
            WHERE owner_id=:uid ORDER BY object_id,dedupe_key"""), dict(uid=uid)).all()
        assert set(rows) == {
            (near, f'cache-key:{near}:0', False), (near, f'cache-key:{near}:179', False),
            (expired, f'cache-key:{expired}:0', True), (expired, f'cache-key:{expired}:180', False)}


def test_encrypted_digest_is_once_per_day_and_mail_failure_does_not_hold_destruction(workers, make_owner, tmp_path):
    uid = make_owner()
    historical_key(workers, uid, timedelta(days=30), count=4)
    _, oldest = historical_key(workers, uid, timedelta(days=179))
    assert workers.queue.sweep_cache_keys(1) == 1
    assert workers.repo.call('claim_cache_digest', {}) is None  # still one unprocessed key for that owner
    drain(workers, batch=1)

    class Unavailable:
        def prepare_digest(self, **kwargs):
            raise OSError('synthetic disk unavailable')

    assert CacheDigestDispatcher(workers.repo, workers.cipher, Unavailable()).dispatch_once() == {
        'claimed': 1, 'sent': 0, 'discarded': 0, 'failed': 1}
    expired, _ = historical_key(workers, uid, timedelta(days=180))
    drain(workers)
    with workers.pg.admin.begin() as db:
        assert db.scalar(sa.text('SELECT wrapped_dek IS NULL FROM cache_keys WHERE id=:id'), dict(id=expired))
        row = db.execute(sa.text("""SELECT id,encrypted_payload,state FROM identity_control.cache_recovery_mail
            WHERE owner_id=:uid"""), dict(uid=uid)).one()
        assert row.state == 'sending' and row.encrypted_payload is not None
        assert str(uid).encode() not in bytes(row.encrypted_payload)
        db.execute(sa.text("""UPDATE identity_control.cache_recovery_mail SET lease_until=clock_timestamp()
            WHERE id=:id"""), dict(id=row.id))
    dispatcher = CacheDigestDispatcher(workers.repo, workers.cipher, SyntheticMailbox(tmp_path, 'https://testserver'))
    assert dispatcher.dispatch_once() == dict(claimed=1, sent=1, discarded=0, failed=0)
    # More work can become due later on the same UTC date. Keep one sent digest.
    historical_key(workers, uid, timedelta(days=90))
    drain(workers)
    assert dispatcher.dispatch_once() == dict(claimed=0, sent=0, discarded=0, failed=0)
    message, = tmp_path.glob('*.json')
    assert json.loads(message.read_bytes()) == {
        'email': str(uid)+'@example.test', 'purpose': 'cache_recovery',
        'body': {'count': 2, 'earliest_deadline': (oldest+timedelta(days=180)).strftime('%Y-%m-%dT%H:%M:%S.%fZ')}}
    with workers.pg.admin.connect() as db:
        assert db.execute(sa.text("""SELECT state,encrypted_payload FROM identity_control.cache_recovery_mail
            WHERE owner_id=:uid"""), dict(uid=uid)).one() == ('sent', None)


def test_erasure_between_mail_encryption_and_publication_cancels_delivery(workers, make_owner, tmp_path):
    uid = make_owner()
    kid, _ = historical_key(workers, uid, timedelta(days=173))
    drain(workers)

    class EraseBeforePublish(SyntheticMailbox):
        @contextmanager
        def prepare_digest(self, **kwargs):
            with super().prepare_digest(**kwargs) as publish:
                with workers.pg.admin.begin() as db:
                    # The seal transaction has committed. Erasure now wins the
                    # delivery fence; even a staged synthetic file stays private.
                    assert db.scalar(sa.text("""SELECT encrypted_payload IS NOT NULL
                        FROM identity_control.cache_recovery_mail WHERE owner_id=:uid"""), dict(uid=uid))
                    db.execute(sa.text("UPDATE users SET state='erasing' WHERE id=:uid"), dict(uid=uid))
                yield publish

    dispatcher = CacheDigestDispatcher(workers.repo, workers.cipher, EraseBeforePublish(tmp_path, 'https://testserver'))
    assert dispatcher.dispatch_once()['sent'] == 0
    assert not list(tmp_path.iterdir())
    with workers.pg.admin.connect() as db:
        assert db.execute(sa.text("""SELECT state,encrypted_payload FROM identity_control.cache_recovery_mail
            WHERE owner_id=:uid"""), dict(uid=uid)).one() == ('discarded', None)
        assert db.scalar(sa.text("SELECT wrapped_dek IS NULL FROM cache_keys WHERE id=:id"), dict(id=kid))
        assert db.scalar(sa.text("SELECT resolved_at IS NOT NULL FROM notifications WHERE object_id=:id"),
                         dict(id=kid))
