"""Isolated Alpha registration. Real PostgreSQL, HTTP and password policy, no external mail."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from functools import partial
from secrets import token_urlsafe
from uuid import uuid4

import pytest
import sqlalchemy as sa

from classroom_web.entrypoints import alpha_beta, alpha_registration_install as signup
from classroom_web.entrypoints.alpha_registration import BASE, PRIVACY, TERMS
from classroom_web.entrypoints.http import PREFIX
from classroom_web.entrypoints.text_beta_install import admit_text
from conftest import ROOT
from test_alpha_beta import _admin_login, _client, _config, _isolated, _post, _read, _student, _write_note


CODE = '/alpha-registration/code'
REGISTER = '/alpha-registration/register'
PUBLIC_DEFAULTS = dict(privacy_version='alpha-privacy-v2', terms_version='alpha-terms-v1',
                       cooldown_seconds=60, expires_in=600)


class Mail:
    def __init__(self):
        self.sent = []
        self.fail = False

    def send_verification(self, address, code):
        assert len(code) == 6 and code.isascii() and code.isdigit()
        self.sent.append((address, code))
        if self.fail:
            raise RuntimeError('synthetic transport error')


@contextmanager
def _site(pg, tmp_path):
    with _isolated(pg) as (database, beta, urls):
        gateway = urls['gateway'].username
        writer = gateway.replace('observer', 'signup')
        assert database.name.startswith('pr02a_test_') and writer.startswith('pr02a_signup_')
        config = _config(tmp_path, beta, urls)
        mail = Mail()
        with database.admin.begin() as db:
            signup.install(db, gateway=gateway)
        try:
            with database.admin.begin() as db:
                db.exec_driver_sql('SELECT 1')
                signup.install(db.connection.driver_connection, gateway=gateway)
                assert db.scalar(sa.text("""
                    SELECT NOT has_table_privilege(:gateway,'alpha_registration.codes','SELECT')
                      AND NOT has_table_privilege(:gateway,'alpha_registration.settings','UPDATE')
                      AND NOT has_table_privilege(:gateway,'public.users','INSERT')
                      AND NOT has_function_privilege(:runtime,'alpha_registration.access(jsonb)','EXECUTE')
                      AND NOT has_function_privilege(:gateway,'alpha_registration.lock_admission()','EXECUTE')
                      AND (SELECT site_day=20 AND site_total=200 AND sent_total=0 AND NOT enabled
                           FROM alpha_registration.settings WHERE singleton)
                """), {'gateway': gateway, 'runtime': urls['runtime'].username})
            with _client(partial(alpha_beta.workspace, mailer=mail), config, tmp_path) as client:
                assert client.get(BASE + 'status').json() == {'enabled': False, **PUBLIC_DEFAULTS}
                csrf = client.get(PREFIX + '/auth/csrf').json()['csrf_token']
                assert _post(client, CODE, csrf, dict(email='closed@example.org')).status_code == 503
                assert not mail.sent

                def switch(enabled, **limits):
                    with database.admin.begin() as db:
                        db.exec_driver_sql('SELECT 1')
                        signup.set_enabled(db.connection.driver_connection, enabled, gateway=gateway, **limits)

                with pytest.raises(ValueError):
                    switch(True, site_total=False)
                switch(True)
                assert client.get(BASE + 'status').json() == {'enabled': True, **PUBLIC_DEFAULTS}
                yield client, csrf, mail, database, beta, switch
            with _client(alpha_beta.workspace, config, tmp_path) as client:
                assert client.get(BASE + 'status').json()['enabled'] is False
        finally:
            with database.admin.begin() as db:
                db.exec_driver_sql(f'DROP OWNED BY "{writer}" CASCADE')
                db.exec_driver_sql(f'DROP ROLE "{writer}"')


def _send(client, csrf, mail, email):
    before = len(mail.sent)
    reply = _post(client, CODE, csrf, dict(email=email))
    assert reply.status_code == 200 and 'no-store' in reply.headers['cache-control']
    assert reply.json() == dict(accepted=True, cooldown_seconds=60, expires_in=600)
    assert len(mail.sent) == before + 1
    assert mail.sent[-1][0] == email
    return mail.sent[-1][1]


def _body(email, code):
    return dict(email=email, password=token_urlsafe(24), code=code,
                privacy_accepted=True, privacy_version=PRIVACY, terms_accepted=True, terms_version=TERMS)


def test_alpha_registration_isolated_activation_and_cutback(pg, tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT))
    from tools.pr12c.text.recovery import backup

    with _site(pg, tmp_path) as (client, csrf, mail, database, beta, switch):
        address = 'first+class@example.org'
        for change in ({'Origin': 'https://other.example.org'}, {'Sec-Fetch-Site': 'cross-site'},
                       {'X-CSRF-Token': 'bad-token'}, {'Idempotency-Key': '0'}):
            assert _post(client, CODE, csrf, dict(email=address), **change).status_code in (403, 422)
        for bad in ('bad', 'name@example.org\r\nbcc:x', 'a@local', 'a,b@example.org'):
            assert _post(client, CODE, csrf, dict(email=bad)).status_code == 422
        assert _post(client, '/auth/register', csrf, {}).status_code in (404, 405)
        assert not mail.sent
        data = _body(address, _send(client, csrf, mail, address))
        assert _post(client, CODE, csrf, dict(email=address)).status_code == 429
        assert len(mail.sent) == 1
        for missing in ('terms_version', 'privacy_version', 'terms_accepted', 'privacy_accepted'):
            assert _post(client, REGISTER, csrf, {k: v for k, v in data.items() if k != missing}).status_code == 422
        for edit in (dict(privacy_accepted=False), dict(privacy_accepted=1), dict(privacy_version='other'),
                     dict(privacy_version='alpha-privacy-v1'), dict(terms_accepted=False), dict(terms_accepted=1),
                     dict(terms_accepted='true'), dict(terms_version='other'),
                     dict(role='admin'), dict(code='１２３４５６'), dict(password='abc'),
                     dict(password='synthetic-blocked-password')):
            assert _post(client, REGISTER, csrf, dict(data, **edit)).status_code == 422
        assert _post(client, REGISTER, 'wrong', data).status_code == 403
        assert _post(client, REGISTER, csrf, dict(data, email='second@example.org')).status_code == 400
        key = {'Idempotency-Key': str(uuid4())}
        reply = _post(client, REGISTER, csrf, data, **key)
        assert reply.status_code == 200 and reply.json() == {'accepted': True}
        assert 'set-cookie' not in reply.headers
        assert _post(client, REGISTER, csrf, data, **key).status_code == 400
        assert _post(client, REGISTER, csrf, data).status_code == 400

        # Deliver exactly the same response for an existing mailbox, including
        # the administrator. Never reset their password or first-change flag.
        for account in beta.accounts[:2]:
            owner = account['login']
            existing = _body(owner, _send(client, csrf, mail, owner))
            duplicate = _post(client, REGISTER, csrf, existing)
            assert duplicate.status_code == 200 and duplicate.json() == reply.json()
        pending = 'pending@example.org'
        unused = _body(pending, _send(client, csrf, mail, pending))
        with monkeypatch.context() as patch:
            # A gate change during Argon2 must invalidate the earlier check,
            # even when the new gate has already reopened before activation.
            original = alpha_beta.AlphaAuth._hash

            def readmit(auth, password):
                with database.admin.begin() as db:
                    admit_text(db)
                return original(auth, password)

            patch.setattr(alpha_beta.AlphaAuth, '_hash', readmit)
            assert _post(client, REGISTER, csrf, unused).status_code == 503
        assert _post(client, REGISTER, csrf, unused).status_code == 400
        pending = 'shutoff@example.org'
        unused = _body(pending, _send(client, csrf, mail, pending))
        switch(False)
        assert client.get(BASE + 'status').json()['enabled'] is False
        assert _post(client, REGISTER, csrf, unused).status_code == 503
        switch(True)
        assert _post(client, REGISTER, csrf, unused).status_code == 400
        switch(False)
        with database.admin.begin() as db:
            backup.validate_database(db)
            assert db.scalar(sa.text("SELECT count(*)=12 AND count(*) FILTER(WHERE role='admin')=1 FROM public.users"))
            assert db.scalar(sa.text("""
                SELECT count(*)=1 AND bool_and(a.version=:version AND a.terms_version IS NOT DISTINCT FROM :terms
                  AND a.accepted_at=u.email_verified_at AND u.state='active'
                  AND u.email_verified_at IS NOT NULL AND u.role='student' AND b.changed_at IS NOT NULL)
                FROM alpha_registration.consents a JOIN public.users u ON u.id=a.owner_id
                  JOIN identity_control.beta_issuance b ON b.user_id=u.id
            """), {'version': PRIVACY, 'terms': TERMS})
            assert db.scalar(sa.text("""
                SELECT activated_count=11 AND max_active_users=10 AND NOT registration_enabled
                FROM public.identity_capacity WHERE id=1
            """))
            assert db.scalar(sa.text("SELECT count(*) FROM public.invitations")) == 0

        # New accounts use the existing credential/session machinery, even
        # after closing registration. Original credentials and MFA still work.
        session = _student(client, dict(login=address, password=data['password']), initial=False)
        assert session['user']['role'] == 'student'
        assert _post(client, CODE, csrf, {'email': address}).status_code == 403
        note = _write_note(client, session['csrf_token'])[3]
        client.cookies.clear()
        _student(client, beta.accounts[1], initial=True)
        client.cookies.clear()
        _admin_login(client, database, beta.accounts[0], pending=True)
        client.cookies.clear()
        session = _student(client, dict(login=address, password=data['password']), initial=False)
        assert _read(client, note, session['csrf_token']).status_code == 200
        with database.admin.begin() as db:
            # The authenticated admin path delegates to this same restoration
            # function; exercise its capacity rule with eleven student seats.
            uid = db.scalar(sa.text('SELECT id FROM public.users WHERE normalized_email=:address'), {'address': address})
            for state in ('disabled', 'active'):
                result = db.scalar(sa.text("""
                    SELECT billing_api.admin_user_state(id,jsonb_build_object(
                       'base_revision',revision,'status',CAST(:state AS text)))
                    FROM public.users WHERE id=:uid
                """), {'state': state, 'uid': uid})
                assert result['status'] == state
            backup.validate_database(db)


def test_alpha_registration_code_guesses_resends_throttling_and_concurrency(pg, tmp_path):
    with _site(pg, tmp_path) as (client, csrf, mail, database, _beta, switch):
        email = 'resend@example.org'
        with ThreadPoolExecutor(max_workers=2) as pool:
            def send(_):
                return _post(client, CODE, csrf, {'email': email}).status_code

            assert sorted(pool.map(send, range(2))) == [200, 429]
        assert len(mail.sent) == 1
        old = mail.sent[0][1]

        def age(seconds):
            with database.admin.begin() as db:
                db.execute(sa.text("""
                    UPDATE alpha_registration.codes SET issued_at=issued_at - :seconds * interval '1 second'
                """), {'seconds': seconds})

        age(61)
        current = _send(client, csrf, mail, email)
        assert old != current
        assert _post(client, REGISTER, csrf, _body(email, old)).status_code == 400
        wrong = str((int(current) + 1) % 1_000_000).zfill(6)
        for _ in range(4):
            assert _post(client, REGISTER, csrf, _body(email, wrong)).status_code == 400
        assert _post(client, REGISTER, csrf, _body(email, current)).status_code == 400
        with database.admin.begin() as db:
            assert db.scalar(sa.text("SELECT max(attempts) FROM alpha_registration.codes")) == 5
        age(61)
        expired = _send(client, csrf, mail, email)
        age(601)
        assert _post(client, REGISTER, csrf, _body(email, expired)).status_code == 400

        mail.fail = True
        failure = _post(client, CODE, csrf, dict(email=email))
        assert failure.status_code == 503 and failure.json() == {'code': 'SERVICE_DISABLED'}
        assert len(mail.sent) == 4
        assert _post(client, REGISTER, csrf, _body(email, mail.sent[-1][1])).status_code == 400
        mail.fail = False
        age(61)
        valid = _send(client, csrf, mail, email)
        with ThreadPoolExecutor(max_workers=2) as pool:
            def submit(_):
                return _post(client, REGISTER, csrf, _body(email, valid)).status_code

            assert sorted(pool.map(submit, range(2))) == [200, 400]
        age(61)
        assert _post(client, CODE, csrf, {'email': email.upper()}).status_code == 429
        switch(True, ip_hour=5)
        other = dict(email='other@example.org')
        assert _post(client, CODE, csrf, other).status_code == 429
        assert _post(client, CODE, csrf, other, **{'X-Classroom-Source': '::ffff:192.0.2.8'}).status_code == 429
        switch(True, site_day=5)
        assert client.get(BASE + 'status').json()['enabled'] is False
        assert _post(client, CODE, csrf, other, **{'X-Classroom-Source': '192.0.2.9'}).status_code == 429
        assert len(mail.sent) == 5
        with database.admin.begin() as db:
            assert db.scalar(sa.text("SELECT count(*) FROM alpha_registration.consents")) == 1
            assert db.scalar(sa.text("SELECT count(*) FROM alpha_registration.codes")) == 5
            assert db.scalar(sa.text("SELECT count(*) FROM alpha_registration.codes WHERE state<>'closed'")) == 0
        age(86401)
        assert client.get(BASE + 'status').json()['enabled'] is True
        switch(True, site_total=5)
        assert client.get(BASE + 'status').json()['enabled'] is False
        assert _post(client, CODE, csrf, other).status_code == 429
        switch(False)
        switch(True, site_total=6)
        assert client.get(BASE + 'status').json()['enabled'] is True
        final = _send(client, csrf, mail, other['email'])
        assert client.get(BASE + 'status').json()['enabled'] is False
        assert _post(client, REGISTER, csrf, _body(other['email'], final)).status_code == 200
        assert _post(client, CODE, csrf, dict(email='overflow@example.org')).status_code == 429
        assert len(mail.sent) == 6
        with database.admin.begin() as db:
            assert db.scalar(sa.text("SELECT sent_total FROM alpha_registration.settings")) == 6
            assert db.scalar(sa.text("SELECT count(*) FROM alpha_registration.codes")) == 1
            assert db.scalar(sa.text("SELECT count(*) FROM alpha_registration.consents")) == 2


def test_registration_uses_configured_timing_and_freezes_issued_code_rules(pg, tmp_path):
    with _site(pg, tmp_path) as (client, csrf, mail, database, _beta, _switch):
        def settings(cooldown, expiry, attempts):
            with database.admin.begin() as db:
                db.execute(sa.text("""
                    UPDATE alpha_registration.settings
                       SET cooldown_seconds=:cooldown, expires_in=:expiry, max_attempts=:attempts
                     WHERE singleton
                """), dict(cooldown=cooldown, expiry=expiry, attempts=attempts))

        def age(seconds):
            with database.admin.begin() as db:
                db.execute(sa.text("""
                    UPDATE alpha_registration.codes SET issued_at=issued_at - :seconds * interval '1 second'
                """), {'seconds': seconds})

        settings(35, 125, 2)
        timing = dict(cooldown_seconds=35, expires_in=125)
        assert client.get(BASE + 'status').json() == {**PUBLIC_DEFAULTS, **timing, 'enabled': True}
        email = 'timing@example.org'
        for _ in range(2):
            sent = _post(client, CODE, csrf, dict(email=email))
            assert sent.status_code == 200 and sent.json() == {'accepted': True, **timing}
            assert _post(client, CODE, csrf, dict(email=email)).status_code == 429
            age(40)
        second = 'short-lived@example.org'
        assert _post(client, CODE, csrf, dict(email=second)).status_code == 200
        assert [entry[0] for entry in mail.sent] == [email, email, second]
        settings(60, 600, 5)
        code = mail.sent[1][1]
        wrong = str((int(code) + 1) % 1_000_000).zfill(6)
        for _ in range(2):
            assert _post(client, REGISTER, csrf, _body(email, wrong)).status_code == 400
        assert _post(client, REGISTER, csrf, _body(email, code)).status_code == 400
        age(126)
        assert _post(client, REGISTER, csrf, _body(second, mail.sent[2][1])).status_code == 400
        with database.admin.begin() as db:
            assert db.scalar(sa.text("SELECT count(*) FROM alpha_registration.consents")) == 0
