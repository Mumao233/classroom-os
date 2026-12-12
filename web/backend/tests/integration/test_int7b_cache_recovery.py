"""Contract 0.6.0 over HTTPS and real role-separated PostgreSQL (synthetic guest only)."""
from datetime import datetime, timedelta, timezone
from dataclasses import replace
from secrets import compare_digest
from types import SimpleNamespace
from uuid import uuid4

import pytest
import sqlalchemy as sa

from classroom_web.application.catalog import CatalogService
from classroom_web.domain.data import OwnerContext
from classroom_web.entrypoints.runtime_config import Features
from classroom_web.entrypoints.runtime_http import deployment_meta
from classroom_web.infrastructure.auth_crypto import digest, random_token
from classroom_web.infrastructure.billing_schema import candidate_ddl, integration_ddl
from test_authentication import auth, BASE, PASSWORD, login, other_session, post
from test_cache_keys import cache, pg, bound_headers, request_body, trust_current, unlock


def assert_error(response, status, code):
    assert response.status_code == status
    assert response.json()["error"]["code"] == code


def instant(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def recovery_body(cache, source, key_id):
    return dict(request_body(cache), source_device_id=source, key_id=key_id, recovery_confirmed=True)


def recovery_headers(cache, body, *, password=PASSWORD):
    key = str(uuid4())
    operation = dict(purpose="recoverCache", target=dict(kind="device", id=cache.session["device_id"]),
                     candidate_parameters=dict(idempotency_key=key, body=body))
    response = post(cache.a, "/auth/reauth", dict(password=password, operation=operation), cache.session["csrf_token"])
    assert response.status_code == 200
    return {"Idempotency-Key": key, "X-Reauth-Token": response.json()["reauth_token"]}


def recover(cache, body, headers=None):
    if headers is None:
        headers = recovery_headers(cache, body)
    return post(cache.a, "/me/cache-recover", body, cache.session["csrf_token"], **headers)


def release_draft(cache):
    result = unlock(cache)
    assert result.status_code == 200
    return result.json()


def logout(cache):
    response = post(cache.a, "/auth/logout", {}, cache.session["csrf_token"])
    assert response.status_code == 200


def fresh_login(cache, password=PASSWORD):
    cache.a.client.cookies.clear()
    if password == PASSWORD:
        cache.session = login(cache.a)
    else:
        csrf = cache.a.client.get(BASE + "/auth/csrf").json()["csrf_token"]
        response = post(cache.a, "/auth/login", dict(email=cache.a.email, password=password,
                        remember_me=False, device_name="Synthetic recovery"), csrf)
        assert response.status_code == 200 and response.json()["state"] == "authenticated"
        cache.session = response.json()


def history(cache, **params):
    response = cache.a.client.get(BASE + "/me/cache-recovery", params=params)
    assert response.status_code == 200
    return response.json()


def activate_history(cache):
    source = cache.session["device_id"]
    key = release_draft(cache)
    logout(cache)
    fresh_login(cache)
    return recovery_body(cache, source, key["key_id"]), key


@pytest.mark.parametrize("event", ["logout", "expiry", "device_revoked", "password_reset", "stale_epoch"])
def test_historical_release_after_real_session_end(cache, event):
    a = cache.a
    source = cache.session["device_id"]
    key = release_draft(cache)
    password = PASSWORD
    if event == "logout":
        logout(cache)
    elif event == "expiry":
        with a.pg.admin.begin() as connection:
            connection.execute(sa.text("UPDATE auth_sessions SET idle_deadline=clock_timestamp() WHERE device_id=:device"),
                               {"device": source})
    elif event == "device_revoked":
        headers = bound_headers(a, cache.session, "revokeDevice", "device", source, {})
        response = post(a, f"/me/devices/{source}/revoke", {}, cache.session["csrf_token"], **headers)
        assert response.status_code == 200
    elif event == "stale_epoch":
        with a.pg.admin.begin() as connection:
            connection.execute(sa.text("UPDATE users SET security_epoch=security_epoch+1 WHERE id=:owner"),
                               {"owner": a.uid})
    else:
        password = "Synthetic-int7b-after-reset-20261211"
        token = random_token()
        with a.pg.admin.begin() as connection:
            connection.execute(sa.text("""
                INSERT INTO email_actions(id,owner_id,purpose,token_hash,security_epoch,expires_at)
                VALUES(:id,:owner,'reset',:hash,1,clock_timestamp()+interval '5 minutes')
            """), dict(id=uuid4(), owner=a.uid, hash=digest("email_action", token)))
        a.client.cookies.clear()
        csrf = a.client.get(BASE + "/auth/csrf").json()["csrf_token"]
        assert post(a, "/auth/password/reset", dict(token=token, new_password=password), csrf).status_code == 200

    with a.pg.admin.begin() as connection:
        ended = connection.scalar(sa.text("""
            SELECT max(least(revoked_at,idle_deadline,absolute_deadline)) FROM auth_sessions WHERE device_id=:device
        """), {"device": source})
    fresh_login(cache, password)
    page = history(cache)
    assert page["next_cursor"] is None and len(page["items"]) == 1
    item = page["items"][0]
    assert item["key_id"] == key["key_id"] and item["source_device_id"] == source
    assert item["reason"] == ("device_revoked" if event == "device_revoked" else "session_ended")
    assert instant(item["superseded_at"]) == ended
    # Elapsed time: adding days in the server's local zone would shift by an hour across a DST change.
    assert instant(item["destroy_at"]) == ended.astimezone(timezone.utc) + timedelta(days=180)
    assert item["reported_pending"] is None and not item["requires_new_login"]
    assert "wrapped_dek" not in item and "key_material_b64" not in item

    body = recovery_body(cache, source, key["key_id"])
    with a.pg.admin.begin() as connection:
        session_end = connection.scalar(sa.text("""
            UPDATE auth_sessions SET idle_deadline=clock_timestamp()+interval '5 minutes'
            WHERE device_id=:device RETURNING idle_deadline
        """), {"device": cache.session["device_id"]})
    response = recover(cache, body, recovery_headers(cache, body, password=password))
    assert response.status_code == 200
    result = response.json()
    assert result["source_device_id"] == source and result["key_version"] == key["key_epoch"]
    assert compare_digest(result["key_material_b64"], key["key_material_b64"])
    assert instant(result["expires_at"]) <= session_end
    assert response.headers["cache-control"] == "no-store"


def test_login_before_event_remains_too_old_after_cookie_rotation(cache):
    a = cache.a
    key = release_draft(cache)
    source = cache.session["device_id"]
    fresh_login(cache)  # The source session still lives.
    assert history(cache)["items"] == []
    headers = bound_headers(a, cache.session, "revokeDevice", "device", source, {})
    assert post(a, f"/me/devices/{source}/revoke", {}, cache.session["csrf_token"], **headers).status_code == 200
    body = recovery_body(cache, source, key["key_id"])
    assert history(cache)["items"][0]["requires_new_login"]
    assert_error(recover(cache, body), 403, "REAUTH_REQUIRED")

    # Model the session successor created by cookie rotation: new token and row, same logical login.
    new_cookie = random_token()
    previous = a.client.get(BASE + "/auth/session").json()["session_id"]
    with a.pg.admin.begin() as connection:
        connection.execute(sa.text("""
            INSERT INTO auth_sessions(id,owner_id,device_id,token_hash,logical_session_id,security_epoch,role,
                                      mfa_level,idle_deadline,absolute_deadline)
            SELECT :id,owner_id,device_id,:token_hash,logical_session_id,security_epoch,role,mfa_level,
                   idle_deadline,absolute_deadline FROM auth_sessions WHERE id=:old
        """), dict(id=uuid4(), token_hash=digest("session", new_cookie), old=previous))
        connection.execute(sa.text("UPDATE auth_sessions SET revoked_at=clock_timestamp() WHERE id=:old"),
                           dict(old=previous))
    a.client.cookies.clear()
    a.client.cookies.set("__Host-classroom_session", new_cookie)
    cache.session = a.client.get(BASE + "/auth/session").json()
    assert history(cache)["items"][0]["requires_new_login"]
    assert_error(recover(cache, body), 403, "REAUTH_REQUIRED")


def test_historical_recording_requires_its_exact_classroom(cache):
    a = cache.a
    source = cache.session["device_id"]
    with a.pg.db.transaction(OwnerContext(a.uid)) as tx:
        semester = tx.catalog.create_semester("Synthetic")
        course = tx.catalog.create_course(semester.id, "Synthetic")
        classroom = tx.catalog.create_class_session(course.id, "Synthetic")
    # 7b-1 can read a historical recording row without issuing a new recording key.
    key_id = uuid4()
    metadata = dict(id=key_id, owner_id=a.uid, device_id=source, purpose="recording",
                    class_session_id=classroom.id, key_version=1)
    envelope = cache.crypto.create(metadata)
    with a.pg.admin.begin() as connection:
        connection.execute(sa.text("""
            INSERT INTO cache_keys(id,owner_id,device_id,purpose,class_session_id,key_version,wrapped_dek,kek_version)
            VALUES(:id,:owner_id,:device_id,:purpose,:class_session_id,:key_version,:wrapped_dek,:kek_version)
        """), dict(metadata, **envelope))
    logout(cache)
    fresh_login(cache)
    [item] = history(cache)["items"]
    assert item["scope"] == "recording_recovery" and item["class_session_id"] == str(classroom.id)
    body = dict(recovery_body(cache, source, str(key_id)), scope=item["scope"], class_session_id=item["class_session_id"])
    assert_error(recover(cache, dict(body, class_session_id=str(uuid4()))), 404, "NOT_FOUND")
    result = recover(cache, body)
    assert result.status_code == 200
    assert compare_digest(result.json()["key_material_b64"], cache.crypto.unwrap(dict(metadata, **envelope)))


def test_recovery_target_binding_and_fresh_single_use_proof(cache):
    body, key = activate_history(cache)
    for change in ({"source_device_id": str(uuid4())}, {"key_id": str(uuid4())},
                   {"scope": "recording_recovery"}, {"class_session_id": str(uuid4())}):
        assert_error(recover(cache, dict(body, **change)), 404, "NOT_FOUND")
    headers = recovery_headers(cache, body)
    assert_error(recover(cache, dict(body, device_id=str(uuid4())), headers), 404, "NOT_FOUND")
    assert_error(recover(cache, body, dict(headers, **{"Idempotency-Key": str(uuid4())})), 403, "REAUTH_REQUIRED")
    with cache.a.pg.admin.begin() as connection:
        connection.execute(sa.text("""
            UPDATE reauth_proofs SET verified_at=clock_timestamp()-interval '2 minutes',
                expires_at=clock_timestamp()-interval '1 second' WHERE token_hash=:hash
        """), {"hash": digest("reauth", headers["X-Reauth-Token"])})
    assert_error(recover(cache, body, headers), 403, "REAUTH_REQUIRED")
    headers = recovery_headers(cache, body)
    assert recover(cache, body, headers).status_code == 200
    assert_error(recover(cache, body, headers), 403, "REAUTH_REQUIRED")
    with cache.a.pg.admin.begin() as connection:
        assert not connection.scalar(sa.text("""
            SELECT EXISTS(SELECT FROM operation_receipts WHERE owner_id=:owner AND operation='recoverCache')
        """), dict(owner=cache.a.uid))

    cookie, _ = other_session(cache.a)
    cache.a.client.cookies.clear()
    cache.a.client.cookies.set("__Host-classroom_session", cookie)
    cache.session = cache.a.client.get(BASE + "/auth/session").json()
    assert history(cache)["items"] == []
    assert_error(recover(cache, recovery_body(cache, body["source_device_id"], key["key_id"])), 404, "NOT_FOUND")

def test_pending_key_ownership_and_signed_history_pages(cache):
    a = cache.a
    source = cache.session["device_id"]
    first = release_draft(cache)
    first_id = first["key_id"]
    report = dict(device_id=source, key_id=first_id, pending_items=7)
    route = "/me/cache-pending"
    idempotency = {"Idempotency-Key": str(uuid4())}
    recorded = post(a, route, report, cache.session["csrf_token"], **idempotency)
    assert recorded.status_code == 200 and recorded.json()["pending_items"] == 7
    assert post(a, route, report, cache.session["csrf_token"], **idempotency).json() == recorded.json()
    assert_error(post(a, route, dict(report, pending_items=4), cache.session["csrf_token"], **idempotency),
                 409, "IDEMPOTENCY_MISMATCH")
    assert unlock(cache, dict(request_body(cache), scope="learning")).status_code == 200
    logout(cache)
    fresh_login(cache)
    second_source = cache.session["device_id"]
    assert_error(post(a, route, dict(report, device_id=second_source), cache.session["csrf_token"]), 403, "FORBIDDEN")
    trust_current(a, cache.session)
    assert_error(post(a, route, dict(report, device_id=second_source), cache.session["csrf_token"]), 404, "NOT_FOUND")
    second_id = release_draft(cache)["key_id"]
    logout(cache)
    fresh_login(cache)

    first_page = history(cache, limit=1)
    assert first_page["items"][0]["key_id"] == first_id and first_page["items"][0]["reported_pending"] == 7
    cursor = first_page["next_cursor"]
    second_page = history(cache, limit=1, cursor=cursor)
    assert second_page["items"][0]["key_id"] == second_id and second_page["next_cursor"] is None
    assert instant(first_page["items"][0]["destroy_at"]) < instant(second_page["items"][0]["destroy_at"])
    assert_error(a.client.get(BASE + "/me/cache-recovery", params={"cursor": cursor + "A"}), 422, "VALIDATION_FAILED")
    for query in ("limit=101", "limit=2&limit=3", "other=1"):
        assert_error(a.client.get(BASE + "/me/cache-recovery?" + query), 422, "VALIDATION_FAILED")

    # Both bodies identify eligible keys. Only the proved body may consume this token.
    body = recovery_body(cache, source, first_id)
    headers = recovery_headers(cache, body)
    assert_error(recover(cache, recovery_body(cache, second_source, second_id), headers), 403, "REAUTH_REQUIRED")
    assert recover(cache, body, headers).status_code == 200

    foreign_cookie, _ = other_session(a)
    a.client.cookies.clear()
    a.client.cookies.set("__Host-classroom_session", foreign_cookie)
    assert_error(a.client.get(BASE + "/me/cache-recovery", params={"cursor": cursor}), 422, "VALIDATION_FAILED")


def test_resolve_only_from_releasing_session_and_original_replay(cache):
    body, key = activate_history(cache)
    with cache.a.pg.admin.begin() as connection:
        connection.exec_driver_sql("SET LOCAL ROLE classroom_web_deletion_worker")
        for _ in range(50):
            if not connection.scalar(sa.text("SELECT public.classroom_web_sweep_cache_keys(100)")):
                break
        else:
            pytest.fail("cache sweep did not finish the synthetic backlog")
    response = recover(cache, body)
    assert response.status_code == 200
    released_cookie = cache.a.client.cookies.get("__Host-classroom_session")
    released_session = cache.session
    key_id = key["key_id"]
    path = f"/me/cache-recovery/{key_id}/resolve"
    resolution = dict(outcome="exported", resolution_confirmed=True)
    headers = {"Idempotency-Key": str(uuid4())}
    fresh_login(cache)
    assert_error(post(cache.a, path, resolution, cache.session["csrf_token"], **headers), 403, "REAUTH_REQUIRED")
    cache.a.client.cookies.clear()
    cache.a.client.cookies.set("__Host-classroom_session", released_cookie)
    cache.session = released_session
    csrf = cache.session["csrf_token"]
    first = post(cache.a, path, resolution, csrf, **headers)
    assert first.status_code == 200
    result = first.json()
    assert result["key_id"] == key_id and result["outcome"] == "exported"
    assert instant(result["destroy_at"]) == instant(result["resolved_at"]) + timedelta(hours=24)
    with cache.a.pg.admin.connect() as connection:
        assert connection.execute(sa.text("""
            SELECT count(*),count(resolved_at) FROM notifications
            WHERE object_id=:key AND message_code='CACHE_KEY_RECOVERY_DUE'
        """), {"key": key_id}).one() == (1, 1)
    assert history(cache)["items"] == []
    assert post(cache.a, path, resolution, csrf, **headers).json() == result
    changed = dict(resolution, outcome="abandoned")
    assert_error(post(cache.a, path, changed, csrf, **headers), 409, "IDEMPOTENCY_MISMATCH")
    assert_error(post(cache.a, path, changed, csrf), 410, "GONE")
    assert_error(recover(cache, body), 410, "GONE")


def test_policy_and_deployment_disable_the_four_routes_and_proof(cache):
    a = cache.a
    body, key = activate_history(cache)
    key_id = key["key_id"]
    operation = dict(purpose="recoverCache", target=dict(kind="device", id=body["device_id"]),
                     candidate_parameters=dict(body=body, idempotency_key=str(uuid4())))
    writes = (
        ("/me/cache-recover", body), ("/me/cache-pending", dict(device_id=body["device_id"], key_id=key_id, pending_items=0)),
        (f"/me/cache-recovery/{key_id}/resolve", dict(outcome="synced", resolution_confirmed=True)),
        ("/auth/reauth", dict(password=PASSWORD, operation=operation)),
    )
    for deployment, database in [(False, True), (True, False)]:
        cache.service.allow_recovery = deployment
        with a.pg.admin.begin() as connection:
            connection.execute(sa.text("UPDATE identity_control.cache_policy SET history_enabled=:enabled"),
                               {"enabled": database})
        assert_error(a.client.get(BASE + "/me/cache-recovery"), 503, "SERVICE_DISABLED")
        for path, data in writes:
            assert_error(post(a, path, data, cache.session["csrf_token"]), 503, "SERVICE_DISABLED")


def test_meta_uses_deployment_and_live_database_history_policy(cache):
    a = cache.a
    with a.pg.admin.begin() as connection:
        connection.exec_driver_sql(candidate_ddl() + integration_ddl(), execution_options={"no_parameters": True})
    config = SimpleNamespace(features=Features(qa=False, review=False, sync=False, capture=False, asr=False,
                                               filetrans=False, trust_device=True), minimum_client_build="synthetic")
    shared = SimpleNamespace(database=a.pg.db, media=SimpleNamespace(policy=SimpleNamespace(max_bytes=2000000)))
    current = deployment_meta(config, shared)
    catalog = CatalogService(auth=a.service, database=a.pg.db, deployment_meta=current)
    def feature():
        response = catalog.meta().body
        assert response["contract_version"] == "0.6.0"
        return response["features"]["cache_recovery"]

    assert not feature()
    config.features = replace(config.features, cache_recovery=True)
    assert feature()
    with a.pg.admin.begin() as connection:
        connection.execute(sa.text("UPDATE identity_control.cache_policy SET history_enabled=false"))
    assert not feature()
