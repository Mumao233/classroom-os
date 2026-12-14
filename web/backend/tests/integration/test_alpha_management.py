"""Real HTTP + PostgreSQL checks for the two invitation-only Alpha admin mutations."""
from contextlib import ExitStack
from secrets import token_urlsafe
from uuid import uuid4

from httpx import Cookies
import pyotp
import pytest
import sqlalchemy as sa

from classroom_web.entrypoints import alpha_beta
from classroom_web.entrypoints.http import PREFIX
from classroom_web.entrypoints.runtime_config import ConfigurationError
from test_alpha_beta import (_activate, _admin_login, _client, _config, _isolated, _manage,
                             _patch, _post, _read, _student, ORIGIN)


def test_alpha_manage_upgrade_is_limited_and_reversible(pg, tmp_path):
    with _isolated(pg) as (database, beta, urls):
        config = _config(tmp_path, beta, urls)
        gateway = urls['gateway'].username
        with database.admin.begin() as db:
            _manage(db, database, urls, True)
            db.exec_driver_sql(f'SET LOCAL ROLE "{gateway}"')
            for purpose in ('adminCreateInvitation', 'adminUpdateSwitches', 'adminRevokeInvitation', None):
                for mode in ('issue_admin_proof', 'apply_admin'):
                    value = db.scalar(sa.text("""SELECT billing_api.alpha_manage(jsonb_build_object(
                        'purpose', CAST(:purpose AS text), 'mode', CAST(:mode AS text)))"""),
                        dict(mode=mode, purpose=purpose))
                    assert value == {'error': 'FORBIDDEN'}
            for name in ('issue_admin_proof', 'apply_admin'):
                with pytest.raises(sa.exc.DBAPIError), db.begin_nested():
                    db.exec_driver_sql(f"SELECT billing_api.{name}('{{}}'::jsonb)")
            with pytest.raises(sa.exc.DBAPIError), db.begin_nested():
                db.exec_driver_sql('SELECT id FROM public.users LIMIT 1')
        with database.admin.begin() as db:
            for _ in range(2):
                _manage(db, database, urls, False)
            assert db.scalar(sa.text("SELECT to_regprocedure('billing_api.alpha_manage(jsonb)') IS NULL"))
            assert not db.scalar(sa.text("""SELECT has_function_privilege('classroom_web_session_writer',
                'public.classroom_web_beta_password_pending()', 'EXECUTE')"""))
        with pytest.raises(ConfigurationError, match='observer grants'), ExitStack() as stack:
            alpha_beta.workspace(config, tmp_path, stack)
        with database.admin.begin() as db:
            _manage(db, database, urls, True)
            db.exec_driver_sql("COMMENT ON FUNCTION billing_api.alpha_manage(jsonb) IS 'foreign version'")
            for enabled in (True, False):
                with pytest.raises(sa.exc.DBAPIError, match='unrecognized alpha management'), db.begin_nested():
                    _manage(db, database, urls, enabled)
        with pytest.raises(ConfigurationError, match='observer grants'), ExitStack() as stack:
            alpha_beta.workspace(config, tmp_path, stack)


def _totp(database, account, owner):
    # Advance independent MFA ceremonies without a real 30 s delay. Only the
    # disposable fixture's replay cursor is reset. Password, TOTP and binding
    # still pass through the normal verifier, gateway and PostgreSQL checks.
    assert database.name.startswith('pr02a_test_')
    with database.admin.begin() as db:
        step = db.scalar(sa.text('SELECT floor(extract(epoch FROM clock_timestamp())/30)::bigint'))
        assert db.execute(sa.text("""UPDATE public.mfa_credentials SET last_accepted_step=:step
            WHERE owner_id=:owner AND state='active'"""), dict(step=step-2, owner=owner)).rowcount == 1
    return pyotp.TOTP(account['totp']).at(step * 30)


def _protected_state(database):
    with database.admin.connect() as db:
        return db.execute(sa.text("""SELECT
          (SELECT jsonb_agg(b ORDER BY period_start) FROM billing_control.platform_budgets b),
          (SELECT count(*) FROM billing_control.exposures),
          (SELECT to_jsonb(s) FROM billing_control.switches s),
          (SELECT to_jsonb(c) FROM public.identity_capacity c),
          (SELECT count(*) FROM public.invitations),
          (SELECT count(*) FROM identity_control.beta_issuance)""")).one()


def test_alpha_student_status_and_current_quota(pg, tmp_path):
    with _isolated(pg) as (database, beta, urls):
        config = _config(tmp_path, beta, urls)
        admin = dict(beta.accounts[0], password=token_urlsafe(24))
        with database.admin.begin() as db:
            db.execute(sa.text("""UPDATE public.users SET security_epoch=security_epoch+1,
                password_hash=:phc WHERE role='admin'"""), {'phc': beta.crypto.hash(admin['password'])})
        before = _protected_state(database)
        assert before[3]['activated_count'] == 10 and before[5] == 11
        with _client(alpha_beta.workspace, config, tmp_path) as client:
            account, csrf = _activate(client, beta.accounts[1])
            student = _read(client, '/me', csrf).json()['id']
            path = '/admin/users/' + student
            student_session = Cookies(client.cookies)
            denial = dict(status='disabled', base_revision=1, reason='Synthetic denial')
            assert _patch(client, path, csrf, **denial).status_code == 403
            client.cookies.clear()
            csrf = _admin_login(client, database, admin, pending=False)
            actor = _read(client, '/me', csrf).json()['id']
            assert _read(client, '/admin/users/' + actor + '/quota', csrf).status_code == 200
            users = _read(client, '/admin/users', csrf).json()['items']
            revision = next(item['revision'] for item in users if item['id'] == student)
            patch = dict(denial, base_revision=revision, reason='Synthetic disable')
            quota = _read(client, path + '/quota', csrf).json()
            bucket = next(b for b in quota['buckets'] if b['kind'] == 'summary_month_count')
            increase = dict(user_id=student, bucket_kind=bucket['kind'], period_start=bucket['period_start'],
                            additional_units=3, reason='Synthetic quota increase')
            quota_path = '/admin/quota-adjustments'

            def request_proof(purpose, body, target, *, otp=False):
                key = str(uuid4())
                kind = 'user' if purpose == 'adminUpdateUser' else 'account'
                operation = dict(purpose=purpose, target=dict(kind=kind, id=target),
                                 candidate_parameters=dict(idempotency_key=key, body=body))
                data = dict(password=admin['password'], operation=operation)
                if otp:
                    data['mfa_code'] = _totp(database, admin, actor)
                return key, _post(client, '/auth/reauth', csrf, data)

            def authorize(purpose, body):
                target = student if purpose == 'adminUpdateUser' else actor
                key, response = request_proof(purpose, body, target, otp=True)
                assert response.status_code == 200
                return {'Idempotency-Key': key, 'X-Reauth-Token': response.json()['reauth_token']}

            def change(body, proof):
                headers = {'Origin': ORIGIN, 'Sec-Fetch-Site': 'same-origin', 'X-CSRF-Token': csrf, **proof}
                return client.patch(PREFIX + path, headers=headers, json=body)

            for purpose, body in [('adminUpdateUser', patch), ('adminAdjustQuota', dict(increase, user_id=actor))]:
                _, denied = request_proof(purpose, body, actor)
                assert denied.status_code == 403 and denied.json()['error']['code'] == 'FORBIDDEN'
            _, no_mfa = request_proof('adminUpdateUser', patch, student)
            assert no_mfa.status_code == 401
            assert change(patch, {'Idempotency-Key': str(uuid4())}).status_code == 403
            proof = authorize('adminUpdateUser', patch)
            assert change(patch, proof | {'X-CSRF-Token': 'invalid'}).status_code == 403
            tampered = change(dict(patch, status='active'), proof)
            assert tampered.status_code == 403 and tampered.json()['error']['code'] == 'REAUTH_REQUIRED'
            for _ in range(2):
                result = change(patch, proof)
                assert result.status_code == 200 and result.json()['status'] == 'disabled'
                assert result.json()['revision'] == revision+1
            stale = dict(patch, status='active')
            conflict = change(stale, authorize('adminUpdateUser', stale))
            assert conflict.status_code == 409 and conflict.json()['error']['code'] == 'REVISION_CONFLICT'
            denied = _post(client, quota_path, csrf, increase, **authorize('adminAdjustQuota', increase))
            assert denied.status_code == 422
            restored = dict(stale, base_revision=revision+1, reason='Synthetic restore')
            result = change(restored, authorize('adminUpdateUser', restored))
            assert result.status_code == 200 and result.json()['status'] == 'active'
            assert result.json()['revision'] == revision+2
            for invalid in (dict(increase, period_start='2000-01-01T00:00:00+08:00'),
                            dict(increase, additional_units=9007199254740991)):
                denied = _post(client, quota_path, csrf, invalid, **authorize('adminAdjustQuota', invalid))
                assert denied.status_code == 422 and denied.json()['error']['code'] == 'VALIDATION_FAILED'
            proof = authorize('adminAdjustQuota', increase)
            assert _post(client, quota_path, csrf, dict(increase, additional_units=4), **proof).status_code == 403
            for _ in range(2):
                result = _post(client, quota_path, csrf, increase, **proof)
                assert result.status_code == 201
                current = next(b for b in result.json()['buckets'] if b['kind'] == bucket['kind'])
                assert current['limit'] == bucket['limit']+3
            client.cookies.clear()
            client.cookies.update(student_session)
            assert client.get(PREFIX + '/auth/session').status_code == 401
            client.cookies.clear()
            new = _student(client, account, initial=False)
            updated = _read(client, '/me/quota', new['csrf_token']).json()['buckets']
            assert next(b for b in updated if b['kind'] == bucket['kind'])['limit'] == bucket['limit']+3
            assert _post(client, quota_path, new['csrf_token'], increase, **proof).status_code == 403
        assert _protected_state(database) == before
        with database.admin.connect() as db:
            assert db.scalar(sa.text("SELECT identity_api.admission_used(10)")) == 10
            assert db.scalar(sa.text("""SELECT count(*) FROM identity_control.identity_control_audit
                WHERE action='adminUpdateUser' AND actor_id=:actor AND target_id=:student"""),
                dict(actor=actor, student=student)) == 2
            assert db.scalar(sa.text("""SELECT count(*) FROM billing_control.audit
                WHERE actor_id=:actor AND action='quota_adjustment'"""), dict(actor=actor)) == 1
            assert db.scalar(sa.text("""SELECT count(*) FROM public.quota_adjustments
                WHERE owner_id=:student AND delta=3"""), dict(student=student)) == 1
