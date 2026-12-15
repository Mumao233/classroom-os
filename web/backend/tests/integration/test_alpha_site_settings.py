"""Alpha site controls through HTTP and isolated PostgreSQL. No provider or mail I/O."""
from secrets import token_urlsafe
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from httpx import Cookies
import sqlalchemy as sa

from classroom_web.entrypoints.alpha_endpoint import DEFAULT_URLS
from classroom_web.entrypoints.alpha_provider import ProviderClient, ProviderError
from test_alpha_beta import _activate, _admin_login, _post, _read, _write_note
from test_alpha_cloud_http import _switch
from test_alpha_cloud_store import _state
from test_alpha_management import _totp
from test_alpha_registration import BASE, CODE, REGISTER, _body, _send, _site


SETTINGS = '/alpha-cloud/settings'
PUBLISH = '/alpha-cloud/publish'
MAIL = dict(enabled=True, email_day=5, ip_hour=10, site_day=20, site_total=200,
            cooldown_seconds=60, expires_in=600, max_attempts=5, verify_ip=30, verify_total=1000)
CLOUD = dict(ai_enabled=True, asr_enabled=True, cloud_month=400, ai_month=105, asr_month=160,
             ai_requests=0, asr_minutes=0)
HELP = dict(guide=[dict(title='随手记', body='打开课堂。\n选择 <保存>。')],
            faq=[dict(title='如何查看课堂？', body='从课程进入课堂。')])


class _Editor:
    """Use the real administrator session, including step-up for each successful publication."""

    def __init__(self, client, database, beta):
        self.client, self.database = client, database
        self.admin = dict(beta.accounts[0], password=token_urlsafe(24))
        assert database.name.startswith('pr02a_test_')
        with database.admin.begin() as db:
            db.execute(sa.text("""UPDATE public.users SET security_epoch=security_epoch+1,
                password_hash=:phc WHERE role='admin'"""), dict(phc=beta.crypto.hash(self.admin['password'])))
        client.cookies.clear()
        self.csrf = _admin_login(client, database, self.admin, pending=False)
        self.cookies = Cookies(client.cookies)
        self.actor = _read(client, '/me', self.csrf).json()['id']
        self.initial = self.read()
        assert {k: self.initial[k] for k in MAIL} == MAIL
        assert {k: self.initial[k] for k in CLOUD} == CLOUD
        assert self.initial['help_content'] is None and self.initial['recent'] == []

    def read(self):
        result = _read(self.client, SETTINGS, self.csrf)
        assert result.status_code == 200 and 'no-store' in result.headers['cache-control']
        return result.json()

    def proof(self):
        return dict(password=self.admin['password'], mfa_code=_totp(self.database, self.admin, self.actor))

    def publish(self, section, values):
        original = Cookies(self.client.cookies)
        _switch(self.client, self.cookies)
        try:
            revision = self.read()['revision']
            body = dict(section=section, values=values, revision=revision, **self.proof())
            reply = _post(self.client, PUBLISH, self.csrf, body)
            assert reply.status_code == 200 and 'no-store' in reply.headers['cache-control']
            state = reply.json()
            assert state['revision'] == revision + 1 and state == self.read()
            assert {k: state[k] for k in values} == values
            assert state['recent'][0]['section'] == section
            return state
        finally:
            _switch(self.client, original)


def test_site_admin_only_step_up_revision_and_public_help(pg, tmp_path):
    with _site(pg, tmp_path) as (client, anonymous, mail, database, beta, _):
        public = BASE + 'help'
        assert client.get(public).json() == {'content': None}
        assert client.get(public, headers={'Origin': 'https://other.example.org'}).status_code == 403
        attempted = dict(section='help', values=HELP, revision=0, password=token_urlsafe(24), mfa_code='000000')
        assert _read(client, SETTINGS, anonymous).status_code in (401, 403)
        assert _post(client, PUBLISH, anonymous, attempted).status_code in (401, 403)
        client.cookies.clear()
        _, student = _activate(client, beta.accounts[1])
        assert _read(client, SETTINGS, student).status_code == 403
        assert _post(client, PUBLISH, student, attempted).status_code == 403

        editor = _Editor(client, database, beta)
        revision = editor.initial['revision']
        update = dict(section='help', values=HELP, revision=revision, **editor.proof())
        assert _read(client, SETTINGS, student).status_code == 403
        assert _post(client, PUBLISH, 'wrong', update).status_code == 403
        assert _post(client, PUBLISH, editor.csrf, update, Origin='https://other.example.org').status_code == 403
        for section, values in (
            ('mail', dict(MAIL, enabled=1)), ('mail', dict(MAIL, email_day=True)),
            ('mail', dict(MAIL, max_attempts=6)), ('mail', dict(MAIL, sent_total=0)),
            ('cloud', dict(CLOUD, ai_month=106)), ('cloud', dict(CLOUD, asr_minutes=-1)),
            ('cloud', dict(CLOUD, ai_requests=1.5)), ('other', MAIL), ('help', {'guide': HELP['guide']}),
            ('help', dict(HELP, faq=[])), ('help', dict(HELP, faq=HELP['faq'] * 17)),
            ('help', dict(HELP, faq=[dict(title=' ', body='说明')])),
            ('help', dict(HELP, faq=[dict(title='标题', body='内\x01容')])),
            ('help', dict(HELP, faq=[dict(title='标题', body='文' * 1501)])),
            ('help', dict(HELP, guide=[dict(title='标题', body='内容', private=True)])),
        ):
            invalid = dict(update, section=section, values=values)
            assert _post(client, PUBLISH, editor.csrf, invalid).status_code == 422
        for edit in (dict(mfa_code=''), dict(revision=True), dict(actor=editor.actor)):
            assert _post(client, PUBLISH, editor.csrf, update | edit).status_code == 422
        assert _post(client, PUBLISH, editor.csrf, dict(update, password=token_urlsafe(24))).status_code == 401
        assert editor.read() == editor.initial

        op = str(uuid4())
        header = {'Idempotency-Key': op}
        reply = _post(client, PUBLISH, editor.csrf, update, **header)
        assert reply.status_code == 200 and 'no-store' in reply.headers['cache-control']
        assert update['password'] not in reply.text
        saved = reply.json()
        assert saved == editor.read() and saved['revision'] == revision + 1 and saved['help_content'] == HELP
        recent, = saved['recent']
        assert set(recent) == {'revision', 'section', 'saved_at'}
        assert recent['revision'] == revision + 1 and recent['section'] == 'help'
        stale = _post(client, PUBLISH, editor.csrf, dict(update, section='mail', values=MAIL))
        assert stale.status_code == 409 and stale.json()['error']['code'] == 'REVISION_CONFLICT'
        # Same code with a fresh revision and operation cannot authorize a second edit.
        fresh = dict(update, revision=revision + 1, section='mail', values=dict(MAIL, enabled=False))
        assert _post(client, PUBLISH, editor.csrf, fresh).status_code == 401
        duplicate = _post(client, PUBLISH, editor.csrf, fresh | editor.proof(), **header)
        assert duplicate.status_code == 409 and duplicate.json()['error']['code'] == 'IDEMPOTENCY_MISMATCH'
        assert editor.read() == saved
        with database.admin.connect() as db:
            record = db.execute(sa.text("""SELECT revision,operation::text,actor::text,section,changes
                FROM alpha_registration.revisions""")).one()
            assert tuple(record) == (revision + 1, op, editor.actor, 'help', HELP)
        client.cookies.clear()
        result = client.get(public)
        assert result.status_code == 200 and result.json() == {'content': HELP}
        assert result.headers['content-type'].startswith('application/json')
        assert result.headers['x-content-type-options'] == 'nosniff' and 'no-store' in result.headers['cache-control']
        assert not mail.sent


def test_site_mail_close_reopen_and_preserve_delivery_history(pg, tmp_path):
    with _site(pg, tmp_path) as (client, csrf, mail, database, beta, _):
        first, second = 'first@example.org', 'second@example.org'
        old = _body(first, _send(client, csrf, mail, first))
        visitor = Cookies(client.cookies)
        editor = _Editor(client, database, beta)
        _switch(client, visitor)
        state = editor.publish('mail', dict(MAIL, enabled=False))
        assert state['sent_total'] == state['sent_day'] == 1
        assert client.get(BASE + 'status').json()['enabled'] is False
        assert _post(client, CODE, csrf, dict(email=second)).status_code == 503
        assert _post(client, REGISTER, csrf, old).status_code == 503

        editor.publish('mail', dict(MAIL, site_total=1))
        assert client.get(BASE + 'status').json()['enabled'] is False
        assert _post(client, CODE, csrf, dict(email=second)).status_code == 429
        assert _post(client, REGISTER, csrf, old).status_code == 400
        assert len(mail.sent) == 1

        timing = dict(cooldown_seconds=45, expires_in=300)
        revised = dict(MAIL, site_total=2, max_attempts=1, **timing)
        editor.publish('mail', revised)
        public = client.get(BASE + 'status').json()
        assert public['enabled'] is True and {k: public[k] for k in timing} == timing
        reply = _post(client, CODE, csrf, dict(email=second))
        assert reply.status_code == 200 and reply.json() == dict(accepted=True, **timing)
        assert [address for address, _ in mail.sent] == [first, second]
        limited = client.get(BASE + 'status').json()
        assert limited['enabled'] is False and limited['verify_only'] is True
        code = mail.sent[-1][1]
        # A looser policy applies only to new challenges, not previously sent codes.
        state = editor.publish('mail', MAIL)
        assert state['sent_total'] == state['sent_day'] == 2
        wrong = str((int(code) + 1) % 1000000).zfill(6)
        assert _post(client, REGISTER, csrf, _body(second, wrong)).status_code == 400
        assert _post(client, REGISTER, csrf, _body(second, code)).status_code == 400
        editor.publish('mail', dict(MAIL, verify_total=3))
        assert _post(client, REGISTER, csrf, _body(second, code)).status_code == 429
        assert len(mail.sent) == 2


def test_site_cloud_guards_before_dispatch_keep_settled_and_unknown(pg, tmp_path):
    provider = AsyncMock(spec=ProviderClient)
    provider.ask.return_value = dict(answer='复利计息。', input_tokens=167, output_tokens=9)
    with patch('classroom_web.entrypoints.alpha_cloud_http.ProviderClient', return_value=provider), \
            _site(pg, tmp_path) as (client, _, mail, database, beta, _):
        client.cookies.clear()
        _, csrf = _activate(client, beta.accounts[1])
        room = _write_note(client, csrf)[2].split('/')[-1]
        student = Cookies(client.cookies)
        editor = _Editor(client, database, beta)
        common = dict(class_session_id=room, consent='alpha-cloud-v2', confirmed=True,
                      host='dashscope.aliyuncs.com', revision=1)
        ask = dict(common, model='qwen-plus', question='如何计息？', context='本段原文')
        live = dict(common, model='fun-asr-realtime')
        for kind, request in (('ai', ask), ('asr', live)):
            config = dict(kind=kind, model=request['model'], api_url=DEFAULT_URLS[kind], revision=0,
                          key='sk-test._-' + token_urlsafe(24), price_confirmed=False, **editor.proof())
            assert _post(client, '/alpha-cloud/configuration', editor.csrf, config).status_code == 200
        _switch(client, student)

        def denied(path, body, status, code):
            reply = _post(client, '/alpha-cloud/' + path, csrf, body)
            assert reply.status_code == status and reply.json()['error']['code'] == code

        editor.publish('cloud', dict(CLOUD, ai_enabled=False, asr_enabled=False))
        paused = _read(client, '/alpha-cloud/status', csrf).json()
        assert not paused['asr']['configured'] and not paused['ai']['configured']
        denied('ask', ask, 503, 'SERVICE_DISABLED')
        denied('open', live, 503, 'SERVICE_DISABLED')
        editor.publish('cloud', dict(CLOUD, ai_requests=1, asr_minutes=1))
        # Initial ASR reservation requires two minutes even before a first audio frame.
        denied('open', live, 429, 'QUOTA_EXCEEDED')
        assert not provider.mock_calls
        settled, unknown = str(uuid4()), str(uuid4())
        assert _post(client, '/alpha-cloud/ask', csrf, ask, **{'Idempotency-Key': settled}).status_code == 200
        denied('ask', ask, 429, 'QUOTA_EXCEEDED')
        provider.ask.assert_awaited_once()

        editor.publish('cloud', CLOUD)
        provider.ask.side_effect = ProviderError()
        lost = _post(client, '/alpha-cloud/ask', csrf, ask, **{'Idempotency-Key': unknown})
        assert lost.status_code in (502, 503)
        editor.publish('cloud', dict(CLOUD, ai_month=0))
        partial = _read(client, '/alpha-cloud/status', csrf).json()
        assert partial['asr']['configured'] and not partial['ai']['configured']
        denied('ask', ask, 429, 'BUDGET_EXCEEDED')
        editor.publish('cloud', dict(CLOUD, cloud_month=0))
        denied('open', live, 429, 'BUDGET_EXCEEDED')
        editor.publish('cloud', CLOUD)
        replay = _post(client, '/alpha-cloud/ask', csrf, ask, **{'Idempotency-Key': unknown})
        assert replay.status_code == 409 and provider.ask.await_count == 2
        provider.start.assert_not_awaited()
        assert _state(database, settled) == ('settled', 0, 1, 152)
        assert _state(database, unknown) == ('unknown', 0, 1, 5082317)
        with database.admin.connect() as db:
            assert db.scalar(sa.text('SELECT count(*) FROM alpha_cloud.requests')) == 2
        assert not mail.sent
