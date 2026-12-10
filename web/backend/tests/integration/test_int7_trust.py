from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
import time
from uuid import uuid4

import sqlalchemy as sa

from test_authentication import BASE, PASSWORD, auth, login, other_session, post
from test_cache_keys import TRUST_BODY, bound_headers, cache, pg, reauthorized, request_body, unlock


def trust(cache, headers, body=TRUST_BODY):
    return post(cache.a, '/me/devices/trust', body, cache.session['csrf_token'], **headers)


def proof(cache):
    return bound_headers(cache.a, cache.session, 'trustDevice', 'device', cache.session['device_id'], TRUST_BODY)


def test_wrong_operation_body_or_device(cache):
    headers = proof(cache)
    assert trust(cache, {**headers, 'Idempotency-Key': str(uuid4())}).status_code == 403
    assert trust(cache, headers, {**TRUST_BODY, 'device_name': 'Changed'}).status_code == 403
    cache.a.client.cookies.clear()
    cache.session = login(cache.a)
    assert trust(cache, headers).status_code == 403


def test_expiry_after_waiting_for_proof_lock(cache):
    headers = proof(cache)
    with ThreadPoolExecutor(max_workers=1) as pool, cache.a.pg.admin.begin() as lock:
        lock.execute(sa.text("SELECT id FROM reauth_proofs WHERE operation_key=:key FOR UPDATE"),
                     {'key': headers['Idempotency-Key']})
        future = pool.submit(trust, cache, headers)
        deadline = time.monotonic() + 3
        while time.monotonic() < deadline:
            with cache.a.pg.admin.connect() as probe:
                if probe.scalar(sa.text("""SELECT EXISTS(SELECT FROM pg_stat_activity WHERE datname=current_database()
                    AND wait_event_type='Lock' AND query LIKE 'SELECT identity_api.trust_current_device(%')""")):
                    break
            time.sleep(.01)
        else:
            raise AssertionError('trust request did not wait for proof lock')
        lock.execute(sa.text("""UPDATE reauth_proofs SET verified_at=clock_timestamp()-interval '2 minutes',
                     expires_at=clock_timestamp()+interval '60 milliseconds' WHERE operation_key=:key"""),
                     {'key': headers['Idempotency-Key']})
        time.sleep(.09)
    assert future.result().status_code == 403


def test_concurrent_trust_is_one_mutation(cache):
    headers = proof(cache)
    with cache.a.pg.admin.connect() as connection:
        before = connection.scalar(sa.text('SELECT revision FROM devices WHERE id=:id'), {'id': cache.session['device_id']})
    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(lambda _: trust(cache, headers), range(2)))
    assert [response.status_code for response in responses] == [201, 201]
    assert responses[0].json() == responses[1].json()
    with cache.a.pg.admin.connect() as connection:
        assert connection.scalar(sa.text('SELECT revision FROM devices WHERE id=:id'), {'id': cache.session['device_id']}) == before + 1
        assert connection.scalar(sa.text('SELECT consumed_at FROM reauth_proofs WHERE operation_key=:key'), {'key': headers['Idempotency-Key']})


def test_operation_key_cannot_trust_another_device_after_new_login(cache):
    first = proof(cache)
    original = trust(cache, first)
    assert original.status_code == 201
    cache.a.client.cookies.clear()
    cache.session = login(cache.a)
    new_device = cache.session['device_id']
    assert new_device != original.json()['id']
    assert trust(cache, first).status_code == 403
    key = first['Idempotency-Key']
    fresh = bound_headers(cache.a, cache.session, 'trustDevice', 'device', new_device, TRUST_BODY, key=key)
    conflict = trust(cache, fresh)
    assert conflict.status_code == 409 and conflict.json()['error']['code'] == 'IDEMPOTENCY_MISMATCH'
    with cache.a.pg.admin.connect() as c:
        assert c.scalar(sa.text('SELECT trusted FROM devices WHERE id=:id'), {'id': new_device}) is False
        receipts = c.execute(sa.text("""SELECT context_hash,result->>'id' FROM preauth_receipts
            WHERE operation='trustDevice' AND operation_key=:key"""), {'key': key}).all()
        assert receipts == [(str(cache.a.uid), original.json()['id'])]
    assert trust(cache, proof(cache)).status_code == 201


def test_distinct_owners_can_use_the_same_trust_operation_key(cache):
    first = proof(cache)
    assert trust(cache, first).status_code == 201
    cookie, _ = other_session(cache.a)
    cache.a.client.cookies.clear()
    cache.a.client.cookies.set('__Host-classroom_session', cookie)
    response = cache.a.client.get(BASE + '/auth/session')
    assert response.status_code == 200
    cache.session = response.json()
    assert cache.session['user']['id'] != str(cache.a.uid)
    key = first['Idempotency-Key']
    headers = bound_headers(cache.a, cache.session, 'trustDevice', 'device', cache.session['device_id'], TRUST_BODY, key=key)
    trusted = trust(cache, headers)
    assert trusted.status_code == 201 and trusted.json()['id'] == cache.session['device_id']


def test_unlock_lease_outlives_single_use_proof(cache):
    body = request_body(cache)
    headers = reauthorized(cache, body)
    response = unlock(cache, body, headers)
    assert response.status_code == 200
    expires = datetime.fromisoformat(response.json()['expires_at'].replace('Z', '+00:00'))
    with cache.a.pg.admin.connect() as connection:
        consumed, proof_end, session_end = connection.execute(sa.text("""SELECT r.consumed_at,r.expires_at,
            least(s.idle_deadline,s.absolute_deadline) FROM reauth_proofs r JOIN auth_sessions s ON s.id=r.session_id
            WHERE r.operation_key=:key"""), {'key': headers['Idempotency-Key']}).one()
    assert proof_end < expires == consumed + timedelta(seconds=1800) <= session_end


def test_actual_device_revoke_rejects_preissued_proof_and_retains_key(cache):
    first = unlock(cache)
    old_cookie = cache.a.client.cookies.get('__Host-classroom_session')
    body = request_body(cache)
    old = reauthorized(cache, body)
    target = dict(purpose="revokeDevice", target=dict(kind="device", id=body["device_id"]),
                  candidate_parameters=dict(idempotency_key=str(uuid4()), body={}))
    response = post(cache.a, "/auth/reauth", dict(password=PASSWORD, operation=target), cache.session["csrf_token"])
    assert response.status_code == 200
    revoke = post(cache.a, f"/me/devices/{body['device_id']}/revoke", {}, cache.session["csrf_token"], **{
        "Idempotency-Key": target["candidate_parameters"]["idempotency_key"], "X-Reauth-Token": response.json()["reauth_token"]})
    assert revoke.status_code == 200
    # The answer leaves the cookie in the jar (auth answers never expire it); the server refuses it.
    assert cache.a.client.cookies.get('__Host-classroom_session') == old_cookie
    assert unlock(cache, body, old).status_code == 401
    with cache.a.pg.admin.begin() as connection:
        assert connection.scalar(sa.text("SELECT trusted FROM devices WHERE id=:id"), {"id": body["device_id"]}) is False
        assert connection.scalar(sa.text("SELECT key_epoch FROM devices WHERE id=:id"), {"id": body["device_id"]}) == 2
        assert connection.scalar(sa.text("SELECT count(*) FROM cache_keys WHERE id=:id"), {"id": first.json()["key_id"]}) == 1
