"""INT fix F: requests of one session no longer queue behind each other's session lock.

Real PostgreSQL. A business transaction that is still open holds the session row; the
next request of the same session must still authenticate within its 500 ms lock wait.
"""
import time
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import sqlalchemy as sa

from test_authentication import BASE, auth, login, post  # noqa: F401  (fixture)


def _row(a):
    with a.pg.admin.connect() as sql:
        return sql.execute(sa.text('SELECT id,device_id,security_epoch,role,token_hash,updated_at,idle_deadline FROM auth_sessions '
                                   'WHERE owner_id=:u AND revoked_at IS NULL'), dict(u=a.uid)).one()


def _touch(sql, a, s):
    """What a business transaction with activity does first, inside its own transaction."""
    sql.execute(sa.text("SELECT set_config('app.owner_id',:u,true),set_config('lock_timeout','5s',true)"), dict(u=str(a.uid)))
    return sql.scalar(sa.text('SELECT classroom_web_touch_session(:u,:s,:d,:e,:r)'),
                      dict(u=a.uid, s=s.id, d=s.device_id, e=s.security_epoch, r=s.role))


def _age(a, seconds):
    with a.pg.admin.begin() as sql:
        sql.execute(sa.text("UPDATE auth_sessions SET updated_at=updated_at-make_interval(secs=>:n) WHERE owner_id=:u"), dict(n=seconds, u=a.uid))


def _revoke(sql, token_hash):
    sql.execute(sa.text("SELECT set_config('lock_timeout','5s',true)"))
    return sql.scalar(sa.text('SELECT identity_api.revoke_session(CAST(:p AS jsonb))'),
                      dict(p='{"token_hash":"%s","audit_id":"%s"}' % (token_hash, uuid4())))


def test_open_activity_transaction_does_not_block_authentication_of_the_same_session(auth):
    a = auth; l = login(a); s = _row(a)
    with a.pg.admin.begin() as held:
        # Renewed less than a minute ago (at login): the open transaction only shares the row.
        assert _touch(held, a, s) is True
        for _ in range(3):
            r = a.client.get(BASE + '/auth/session'); assert r.status_code == 200, r.text
        r = post(a, '/ws-tickets', dict(channel='events', class_session_id=None, capture_epoch_id=None, fence_token=None), l['csrf_token'])
        assert r.status_code != 503, r.text
    assert _row(a).updated_at == s.updated_at


def test_activity_renews_at_most_once_while_due_and_never_twice_concurrently(auth):
    a = auth; login(a)
    with a.pg.admin.begin() as sql: assert _touch(sql, a, _row(a)) is True
    first = _row(a)
    with a.pg.admin.begin() as sql: assert _touch(sql, a, first) is True
    assert _row(a).updated_at == first.updated_at and _row(a).idle_deadline == first.idle_deadline
    _age(a, 120); due = _row(a)
    with ThreadPoolExecutor(1) as pool, a.pg.admin.connect() as one, a.pg.admin.connect() as two:
        t1 = one.begin(); assert _touch(one, a, due) is True
        t2 = two.begin(); later = pool.submit(_touch, two, a, due)
        time.sleep(0.4)
        assert not later.done()  # both chose UPDATE from the start: the second waits, no upgrade deadlock
        t1.commit(); renewed = _row(a)
        assert later.result(timeout=10) is True; t2.commit()
    assert renewed.updated_at > due.updated_at and renewed.idle_deadline > due.idle_deadline
    # The second saw the fresh renewal after its lock and wrote nothing.
    assert _row(a).updated_at == renewed.updated_at


def test_two_concurrent_logouts_end_without_deadlock_and_the_session_is_refused(auth):
    a = auth; login(a); s = _row(a)
    with ThreadPoolExecutor(1) as pool, a.pg.admin.connect() as one, a.pg.admin.connect() as two:
        t1 = one.begin(); assert _revoke(one, s.token_hash) == {}
        t2 = two.begin(); later = pool.submit(_revoke, two, s.token_hash)
        time.sleep(0.4)
        assert not later.done()
        t1.commit()
        assert later.result(timeout=10) is None; t2.commit()
    assert a.client.get(BASE + '/auth/session').status_code == 401


def test_revocation_waits_for_a_sharing_request_and_then_refuses_access(auth):
    a = auth; login(a); s = _row(a)
    with ThreadPoolExecutor(1) as pool, a.pg.admin.connect() as held, a.pg.admin.connect() as other:
        th = held.begin(); assert _touch(held, a, s) is True
        to = other.begin(); later = pool.submit(_revoke, other, s.token_hash)
        time.sleep(0.4)
        assert not later.done()  # the shared row still blocks a revocation until the request ends
        th.commit()
        assert later.result(timeout=10) == {}; to.commit()
    assert a.client.get(BASE + '/auth/session').status_code == 401
    with a.pg.admin.begin() as sql: assert _touch(sql, a, s) is False
