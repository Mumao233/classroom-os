"""Cloud provider admission in the disposable VMware Alpha database, no provider I/O."""
from base64 import b64encode
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import replace
import pickle
from secrets import token_bytes, token_urlsafe
from unittest.mock import patch
from uuid import uuid4

from httpx import Cookies
import pytest
import sqlalchemy as sa

from classroom_web.domain.auth import AuthRejected, BrowserContext
from classroom_web.entrypoints import alpha_beta
from classroom_web.entrypoints.alpha_cloud_store import CloudStore
from classroom_web.entrypoints.alpha_endpoint import DEFAULT_URLS
from classroom_web.entrypoints.runtime_config import ConfigurationError
from classroom_web.entrypoints.text_beta_install import admit_text
from classroom_web.infrastructure.auth_crypto import digest
from conftest import ROOT
from test_alpha_beta import (_activate, _admin_login, _client, _config, _isolated, _read, _student,
                             _write_note)
from test_alpha_management import _protected_state, _totp

BEIJING = 'dashscope.aliyuncs.com'


def _install(db, database, urls, mode):
    assert database.name.startswith('pr02a_test_') and urls['gateway'].username.startswith('pr02a_observer_')
    sql = (ROOT / 'tools/pr12c/alpha/cloud.sql').read_text(encoding='utf-8')
    sql = sql.replace('classroom_text_gateway', urls['gateway'].username).replace('classroom_text', database.name)
    db.scalar(sa.text("SELECT set_config('classroom.alpha_cloud',:mode,true)"), {'mode': mode})
    db.exec_driver_sql(sql, execution_options={'no_parameters': True})


def _ctx(client, csrf):
    return BrowserContext(session=client.cookies.get('__Host-classroom_session'), csrf=csrf, source='192.0.2.8')


@contextmanager
def _site(config, tmp_path):
    # Share the mounted service's actual per-login connection limits.
    handles = []
    constructor = alpha_beta._AlphaAdmin

    def capture(*args, **kwargs):
        admin = constructor(*args, **kwargs)
        handles.append(admin)
        return admin

    with patch.object(alpha_beta, '_AlphaAdmin', capture), _client(alpha_beta.workspace, config, tmp_path) as client:
        admin, = handles
        yield client, CloudStore(config, admin.auth, admin.repository)


def _state(database, operation):
    with database.admin.connect() as db:
        return db.execute(sa.text("""SELECT state,samples,units,risk_microyuan FROM alpha_cloud.requests
            WHERE operation_id=:op"""), {'op': operation}).one()


def test_cloud_restricted_gateway_and_rollback(pg, tmp_path):
    with _isolated(pg) as (database, beta, urls):
        config = _config(tmp_path, beta, urls)
        with database.admin.begin() as db:
            db.exec_driver_sql(f"""SET LOCAL ROLE "{urls['gateway'].username}" """)
            for table in ('credentials', 'changes', 'requests'):
                with pytest.raises(sa.exc.DBAPIError), db.begin_nested():
                    db.exec_driver_sql(f'SELECT * FROM alpha_cloud.{table}')
            for sql in ("SELECT alpha_cloud.limits(NULL,NULL,NULL)",
                        "SELECT public.classroom_web_deletion_admission()",
                        "SELECT billing_api.apply_admin('{}'::jsonb)",
                        "SELECT identity_api.validate_session('{}'::jsonb)"):
                with pytest.raises(sa.exc.DBAPIError), db.begin_nested():
                    db.exec_driver_sql(sql)
            for action in ('status', 'begin', 'configure', 'advance', 'finish', 'meters'):
                result = db.scalar(sa.text("""SELECT alpha_cloud.access(jsonb_build_object(
                    'action',cast(:action AS text),'op',gen_random_uuid()))"""), dict(action=action))
                assert 'error' in result
        with _site(config, tmp_path) as (client, store):
            csrf = _student(client, beta.accounts[1], initial=True)['csrf_token']
            with pytest.raises(AuthRejected, match='FORBIDDEN'):
                store.status(_ctx(client, csrf))
            with database.admin.begin() as db:
                _install(db, database, urls, 'rollback')
                _install(db, database, urls, 'rollback')
            with pytest.raises(ConfigurationError):
                CloudStore(config, store._auth, store._gateway)
            with database.admin.begin() as db:
                _install(db, database, urls, 'upgrade')
                db.exec_driver_sql('GRANT USAGE ON SCHEMA alpha_cloud TO PUBLIC')
            with pytest.raises(ConfigurationError):
                CloudStore(config, store._auth, store._gateway)
            with database.admin.begin() as db:
                db.exec_driver_sql('REVOKE USAGE ON SCHEMA alpha_cloud FROM PUBLIC')
            CloudStore(config, store._auth, store._gateway)


def test_cloud_meter_upgrade_paging_and_cutback(pg, tmp_path):
    with _isolated(pg) as (database, beta, urls):
        config = _config(tmp_path, beta, urls)
        admin = dict(beta.accounts[0], password=token_urlsafe(24))
        with database.admin.begin() as db:
            db.execute(sa.text("""UPDATE public.users SET security_epoch=security_epoch+1,
                password_hash=:phc WHERE role='admin'"""), {'phc': beta.crypto.hash(admin['password'])})
            # Reproduce the previous V2 requests table in this disposable database.
            db.exec_driver_sql("""ALTER TABLE alpha_cloud.requests DROP COLUMN input_tokens,
                DROP COLUMN output_tokens,DROP COLUMN asr_seconds""")
            db.exec_driver_sql("""WITH accounts AS (
                    SELECT DISTINCT ON (role) id,role FROM public.users ORDER BY role,id
                ), models AS (
                    SELECT n,'2025-03-01 00:00+08'::timestamptz
                             + CASE WHEN n=33 THEN interval '24 hours' ELSE interval '0' END AS d
                    FROM generate_series(1,33) AS series(n)
                )
                INSERT INTO alpha_cloud.requests
                (operation_id,owner_id,session_id,device_id,classroom_id,kind,model,revision,
                 month_start,day_start,started_at,last_seen,state,samples,units,risk_microyuan)
                SELECT gen_random_uuid(),u.id,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),
                       CASE WHEN n=33 THEN 'asr' ELSE 'ai' END,'synthetic-'||n,1,
                       '2025-03-01 00:00+08',d,d,d,'settled',0,1,330
                FROM accounts u CROSS JOIN models
                WHERE n<=32 OR u.role='admin'""")
            _install(db, database, urls, 'upgrade')
            _install(db, database, urls, 'upgrade')
            with pytest.raises(sa.exc.IntegrityError), db.begin_nested():
                db.exec_driver_sql("UPDATE alpha_cloud.requests SET input_tokens=1 WHERE kind='ai'")
        with _site(config, tmp_path) as (client, store):
            csrf = _admin_login(client, database, admin, pending=False)
            manager = _ctx(client, csrf)
            first = store.usage(manager, month='2025-03')
            assert len(first['items']) == 64 and len(first['next_cursor']) == 72
            assert all(row['day'] == '2025-03-01' and row['kind'] == 'ai' for row in first['items'])
            last = store.usage(manager, month='2025-03', cursor=first['next_cursor'])
            assert last['next_cursor'] is None and len(last['items']) == 1
            assert last['items'][0]['day'] == '2025-03-02' and last['items'][0]['kind'] == 'asr'
            rows = first['items'] + last['items']
            assert len({row['user_id'] for row in rows}) == 2
            assert len({(row['user_id'], row['model']) for row in rows}) == 65
            for row in rows:
                assert (row['requests'], row['missing'], row['pending'], row['reported']) == (1, 1, 0, 0)
                assert all(row[field] is None for field in ('input_tokens', 'output_tokens', 'total_tokens', 'asr_seconds'))
            assert store.usage(manager, month='2025-02')['items'] == []
            with database.admin.begin() as db:
                # Legacy V2 stored returned duration in units at successful settlement.
                db.exec_driver_sql("""UPDATE alpha_cloud.requests
                    SET samples=16000,units=2,risk_microyuan=660 WHERE kind='asr'""")
                _install(db, database, urls, 'rollback')
                _install(db, database, urls, 'upgrade')
            assert store.usage(manager, month='2025-03') == first
            old = store.usage(manager, month='2025-03', cursor=first['next_cursor'])['items'][0]
            assert (old['asr_seconds'], old['total_tokens'], old['reported'], old['missing']) == (2, None, 1, 0)
            with database.admin.begin() as db:
                db.exec_driver_sql("UPDATE alpha_cloud.requests SET state='unknown' WHERE kind='asr'")
            assert store.usage(manager, month='2025-03', cursor=first['next_cursor']) == last


def test_cloud_proofs_ownership_durable_risk_and_quotas(pg, tmp_path):
    with _isolated(pg) as (database, beta, urls):
        config = _config(tmp_path, beta, urls)
        admin = dict(beta.accounts[0], password=token_urlsafe(24))
        with database.admin.begin() as db:
            db.execute(sa.text("""UPDATE public.users SET security_epoch=security_epoch+1,
                password_hash=:phc WHERE role='admin'"""), {'phc': beta.crypto.hash(admin['password'])})
        with _site(config, tmp_path) as (client, store):
            _, csrf = _activate(client, beta.accounts[1])
            student = _ctx(client, csrf)
            room = _write_note(client, csrf)[2].split('/')[-1]
            owner = _read(client, '/me', csrf).json()['id']
            student_cookies = Cookies(client.cookies)
            client.cookies.clear()
            csrf = _admin_login(client, database, admin, pending=False)
            actor = _read(client, '/me', csrf).json()['id']
            manager = _ctx(client, csrf)
            admin_cookies = Cookies(client.cookies)
            before = _protected_state(database)

            def buckets(path, token=csrf):
                response = _read(client, path, token)
                assert response.status_code == 200
                return {bucket['kind']: bucket for bucket in response.json()['buckets']}

            def usage():
                response = _read(client, '/admin/usage', csrf)
                assert response.status_code == 200
                return response.json()

            for account in (student, manager):
                assert store.status(account) == {
                    kind: dict(model=model, revision=0, configured=False, host=BEIJING,
                               api_url=DEFAULT_URLS[kind] if account is manager else None)
                    for kind, model in [('asr', 'fun-asr-realtime'), ('ai', 'qwen-plus')]}
            with pytest.raises(AuthRejected, match='FORBIDDEN'):
                store.status(replace(student, csrf=manager.csrf))
            with pytest.raises(AuthRejected, match='FORBIDDEN'):
                store.usage(student)
            with pytest.raises(AuthRejected, match='FORBIDDEN'):
                store._call('meters', token_hash=digest('session', student.session))
            key = 'sk-._-' + 'a' * 506
            op = str(uuid4())
            args = dict(kind='asr', model='fun-asr-realtime-2026-02-28', key=key, revision=0,
                        password=admin['password'], operation_id=op, mfa_code='000000',
                        api_url=DEFAULT_URLS['asr'], price_confirmed=False)
            with pytest.raises(AuthRejected, match='FORBIDDEN'):
                store.configure(student, **args)
            for bad in ('sk-' + 'a'*12, key+'a', 'sk-sp-'+'b'*28, 'Bearer '+key[:24], 'LTAI'+'x'*20,
                        key[:22]+' ', key[:22]+'\n', key[:22]+'\\', key[:22]+'\0'):
                with pytest.raises(AuthRejected, match='VALIDATION_FAILED'):
                    store.configure(manager, **dict(args, key=bad))
            args['mfa_code'] = _totp(database, admin, actor)
            with pytest.raises(AuthRejected, match='UNAUTHENTICATED'):
                store.configure(manager, **dict(args, password='incorrect'))
            saved = store.configure(manager, **args)
            assert saved['asr'] == dict(model=args['model'], configured=True, revision=1,
                                        host=BEIJING, api_url=DEFAULT_URLS['asr'])
            assert key not in str(saved)
            with pytest.raises(AuthRejected, match='UNAUTHENTICATED'):
                store.configure(manager, **dict(args, revision=1, operation_id=str(uuid4())))

            def configure(**changes):
                changes.setdefault('api_url', DEFAULT_URLS[changes.get('kind', 'asr')])
                return store.configure(manager, **dict(args, operation_id=str(uuid4()),
                                                       mfa_code=_totp(database, admin, actor)) | changes)

            with pytest.raises(AuthRejected, match='IDEMPOTENCY_MISMATCH'):
                configure(revision=1, operation_id=op)
            with pytest.raises(AuthRejected, match='REVISION_CONFLICT'):
                configure(revision=0)
            small = 'sk-'+'z'*13
            configure(kind='ai', model='qwen-plus', key=small)
            with database.admin.connect() as db:
                rows = db.execute(sa.text("SELECT kind,sealed FROM alpha_cloud.credentials")).all()
                assert len(rows) == 2 and key not in str(rows) and small not in str(rows)
                assert db.scalar(sa.text('SELECT count(*) FROM alpha_cloud.changes')) == 2

            def begin(kind='asr', user=student, ev=None, **kwargs):
                params = dict(classroom_id=room, operation_id=ev or str(uuid4()), kind=kind,
                              revision=1, host=BEIJING, model=args['model'] if kind == 'asr' else 'qwen-plus')
                return store.begin(user, **(params | kwargs))

            with pytest.raises(AuthRejected, match='FORBIDDEN'):
                begin(user=manager)
            with pytest.raises(AuthRejected, match='REVISION_CONFLICT'):
                begin(model='fun-asr-realtime')

            def race(_):
                try:
                    return begin()
                except AuthRejected as exc:
                    assert exc.code == 'TASK_CONFLICT'
                    return None

            with ThreadPoolExecutor(2) as pool:
                permit, = [p for p in pool.map(race, range(2)) if p]
            assert permit.key == key and key not in repr(permit)
            with pytest.raises(TypeError):
                pickle.dumps(permit)
            assert _state(database, permit.id) == ('active', 0, 120, 39600)
            assert usage()['reserved_microyuan'] == '39600'
            assert buckets('/me/quota')['asr_day_ms']['reserved'] == 0
            with pytest.raises(AuthRejected, match='FORBIDDEN'):
                store.advance(manager, permit, 16000)
            store.advance(student, permit, 16000)
            with pytest.raises(AuthRejected, match='TASK_CONFLICT'):
                store.advance(student, permit, 16000)
            store.advance(student, permit, 16000*110+1)
            assert _state(database, permit.id) == ('active', 16000*110+1, 150, 49500)
            assert store.finish(permit, seconds=110) == 'unknown'
            assert _state(database, permit.id) == ('unknown', 16000*110+1, 150, 49500)
            assert permit.key is None
            with pytest.raises(AuthRejected, match='TASK_CONFLICT'):
                store.finish(permit, seconds=111)
            with pytest.raises(AuthRejected, match='IDEMPOTENCY_MISMATCH'):
                begin(ev=permit.id)
            success = begin()
            store.advance(student, success, 16001)
            assert store.finish(success, seconds=2) == 'settled'
            assert _state(database, success.id) == ('settled', 16001, 2, 660)
            stale = begin()
            totals = usage()
            assert (totals['reserved_microyuan'], totals['unknown_microyuan'],
                    totals['settled_microyuan']) == ('39600', '49500', '660')
            quota_path = '/admin/users/' + owner + '/quota'
            by_admin = buckets(quota_path)
            client.cookies.clear()
            client.cookies.update(student_cookies)
            assert buckets('/me/quota', student.csrf) == by_admin
            assert _read(client, '/admin/usage', student.csrf).status_code == 403
            client.cookies.clear()
            client.cookies.update(admin_cookies)
            for kind in ('asr_day_ms', 'asr_month_ms'):
                bucket = by_admin[kind]
                assert (bucket['reserved'], bucket['unknown'], bucket['settled']) == (120000, 150000, 2000)
                assert bucket['remaining'] == bucket['limit'] - 272000
            with database.admin.begin() as db:
                db.execute(sa.text("""UPDATE alpha_cloud.requests SET last_seen=clock_timestamp()-interval '2 minutes'
                    WHERE operation_id=:op"""), {'op': stale.id})
            assert usage()['unknown_microyuan'] == '89100'
            with pytest.raises(AuthRejected, match='TASK_CONFLICT'):
                store.advance(student, stale, 16000)
            assert _state(database, stale.id) == ('unknown', 0, 120, 39600)
            previous = begin()
            with database.admin.begin() as db:
                db.execute(sa.text("UPDATE alpha_cloud.requests SET day_start=day_start-interval '1 day' "
                                   "WHERE operation_id=:op"), {'op': previous.id})
            with pytest.raises(AuthRejected, match='TASK_CONFLICT'):
                store.advance(student, previous, 16000)
            assert store.finish(previous) == 'unknown'
            # A closed recovery gate rejects both admission and publication.
            # Cleanup can still record the provider meter. Reopening must not
            # revive a stream authorized against the previous verification.
            interrupted = begin()
            in_flight = begin('ai')
            store.recheck(student, interrupted)
            with database.admin.begin() as db:
                db.exec_driver_sql('SELECT public.classroom_web_close_deletion_gate()')
            with pytest.raises(AuthRejected, match='SERVICE_DISABLED'):
                begin('ai')
            with pytest.raises(AuthRejected, match='SERVICE_DISABLED'):
                store.advance(student, interrupted, 16000)
            with pytest.raises(AuthRejected, match='SERVICE_DISABLED'):
                store.recheck(student, in_flight)
            assert store.finish(in_flight, cost_microyuan=50) == 'settled'
            with database.admin.begin() as db:
                admit_text(db)
            with pytest.raises(AuthRejected, match='SERVICE_DISABLED'):
                store.recheck(student, interrupted)
            assert store.finish(interrupted) == 'unknown'

            # Simulate six two-hour sample counters, with no audio or network.
            # The prior two seconds put the settled total over both old limits.
            for _ in range(6):
                stream = begin()
                store.advance(student, stream, 7200 * 16000)
                assert store.finish(stream, seconds=7200) == 'settled'
            asr = buckets(quota_path)
            for kind in ('asr_day_ms', 'asr_month_ms'):
                assert asr[kind]['settled'] == 43_202_000 > asr[kind]['limit']
                assert asr[kind]['remaining'] == 0

            # The personal limits above are informational only.
            stream = begin()
            with pytest.raises(AuthRejected, match='TASK_CONFLICT'):
                begin()
            store.advance(student, stream, 16000 * 121)
            assert _state(database, stream.id) == ('active', 16000 * 121, 150, 49500)
            assert store.finish(stream, seconds=121) == 'settled'
            assert _state(database, stream.id) == ('settled', 16000 * 121, 121, 39930)
            # Fill the ASR pool with uncertain exposure, leaving just enough
            # room for one initial hold. Advance must replace, not double it.
            with database.admin.connect() as db:
                held = int(db.scalar(sa.text("""SELECT sum(risk_microyuan) FROM alpha_cloud.requests
                    WHERE kind='asr' AND month_start=date_trunc('month',clock_timestamp(),'Asia/Shanghai')""")))
            excess = begin()
            seconds = (160_000_000 - held - 39600) // 330
            assert store.finish(excess, seconds=seconds) == 'unknown'
            assert _state(database, excess.id) == ('unknown', 0, seconds, seconds * 330)
            with pytest.raises(AuthRejected, match='IDEMPOTENCY_MISMATCH'):
                begin(ev=excess.id)
            current = begin()
            store.advance(student, current, 16000)
            with pytest.raises(AuthRejected, match='BUDGET_EXCEEDED'):
                store.advance(student, current, 16000 * 121)
            assert _state(database, current.id) == ('active', 16000, 120, 39600)
            disabled = configure(revision=1, key=None)
            assert disabled['asr'] == dict(model=args['model'], configured=False, revision=2,
                                           host=BEIJING, api_url=DEFAULT_URLS['asr'])
            with pytest.raises(AuthRejected, match='SERVICE_DISABLED'):
                store.advance(student, current, 1000)
            assert store.finish(current) == 'unknown'
            with database.admin.connect() as db:
                assert db.scalar(sa.text("SELECT sealed FROM alpha_cloud.credentials WHERE kind='asr'")) is None
            request = begin('ai')
            assert request.key == small and _state(database, request.id) == ('active', 0, 1, 5082317)
            assert store.finish(request, cost_microyuan=9000) == 'settled'
            assert _state(database, request.id) == ('settled', 0, 1, 9000)
            configure(kind='ai', model='qwen-flash', key=small, revision=1)

            def ask(**kwargs):
                return begin('ai', model='qwen-flash', revision=2, **kwargs)

            uncertain = ask()
            assert buckets(quota_path)['interactive_month_count']['reserved'] == 1
            assert store.finish(uncertain) == 'unknown'
            assert _state(database, uncertain.id) == ('unknown', 0, 1, 1270580)
            ai = buckets(quota_path)['interactive_month_count']
            assert (ai['limit'], ai['settled'], ai['unknown'], ai['remaining']) == (20, 2, 1, 17)
            with database.admin.begin() as db:
                _install(db, database, urls, 'rollback')
                _install(db, database, urls, 'upgrade')
            assert _state(database, uncertain.id) == ('unknown', 0, 1, 1270580)
            with pytest.raises(AuthRejected, match='IDEMPOTENCY_MISMATCH'):
                ask(ev=uncertain.id)
            # Legacy quota projections are informational even without an adjustment.
            with database.admin.connect() as db:
                assert not db.scalar(sa.text("""SELECT count(*) FROM public.quota_periods
                    WHERE owner_id=:owner AND resource='interactive_month_count'"""), dict(owner=owner))
            for _ in range(17):
                assert store.finish(ask(), cost_microyuan=100) == 'settled'
            assert buckets(quota_path)['interactive_month_count']['remaining'] == 0
            twenty_first = ask()
            assert store.finish(twenty_first, cost_microyuan=100) == 'settled'
            assert _state(database, twenty_first.id) == ('settled', 0, 1, 100)
            with database.admin.begin() as db:
                db.execute(sa.text("""INSERT INTO public.quota_periods
                    (id,owner_id,resource,period_start,period_end,limit_value)
                    SELECT gen_random_uuid(),:owner,'interactive_month_count',period_start,period_end,0
                    FROM billing_control.platform_budgets WHERE period_start<=clock_timestamp()
                      AND period_end>clock_timestamp() ON CONFLICT(owner_id,resource,period_start)
                      DO UPDATE SET limit_value=0"""), dict(owner=owner))
            assert buckets(quota_path)['interactive_month_count']['limit'] == 0
            assert store.finish(ask(), cost_microyuan=100) == 'settled'
            malformed = ask()
            assert store.finish(malformed, cost_microyuan=10, input_tokens=True, output_tokens=7) == 'unknown'
            assert _state(database, malformed.id) == ('unknown', 0, 1, 1270580)
            # Uncertain usage consumes the shared AI pool even when callers
            # have no personal quota. A duplicate operation remains a conflict.
            over = ask()
            assert store.finish(over, cost_microyuan=106_000_000) == 'unknown'
            assert _state(database, over.id) == ('unknown', 0, 1, 106_000_000)
            with pytest.raises(AuthRejected, match='IDEMPOTENCY_MISMATCH'):
                ask(ev=over.id)
            with pytest.raises(AuthRejected, match='BUDGET_EXCEEDED'):
                ask()
            ai = buckets(quota_path)['interactive_month_count']
            assert (ai['limit'], ai['settled'], ai['unknown'], ai['remaining']) == (0, 21, 3, 0)
            assert int(usage()['unknown_microyuan']) >= seconds * 330 + 106_000_000
            meters = store.usage(manager)['items']
            assert sum(row['asr_seconds'] or 0 for row in meters) == 2 + 6*7200 + 121
            assert all(row['total_tokens'] is None for row in meters)
            assert _state(database, uncertain.id) == ('unknown', 0, 1, 1270580)
            assert _protected_state(database) == before


def test_cloud_legacy_credentials_and_provider_revision_binding(pg, tmp_path):
    with _isolated(pg) as (database, beta, urls):
        config = _config(tmp_path, beta, urls)
        admin = dict(beta.accounts[0], password=token_urlsafe(24))
        with database.admin.begin() as db:
            db.execute(sa.text("""UPDATE public.users SET security_epoch=security_epoch+1,
                password_hash=:phc WHERE role='admin'"""), {'phc': beta.crypto.hash(admin['password'])})
        with _site(config, tmp_path) as (client, store):
            _, csrf = _activate(client, beta.accounts[1])
            student = _ctx(client, csrf)
            room = _write_note(client, csrf)[2].split('/')[-1]
            client.cookies.clear()
            csrf = _admin_login(client, database, admin, pending=False)
            manager = _ctx(client, csrf)
            actor = _read(client, '/me', csrf).json()['id']
            token = digest('session', student.session)
            original = 'sk-original-' + token_urlsafe(24)

            # Reproduce the #69 table, unnamed constraint and original envelope
            # independently of the new AAD builder. Only the disposable DB is used.
            with database.admin.begin() as db:
                db.exec_driver_sql("""ALTER TABLE alpha_cloud.credentials
                    DROP COLUMN api_url, DROP COLUMN envelope_version, DROP COLUMN legacy_mode""")
                db.exec_driver_sql("""ALTER TABLE alpha_cloud.credentials ADD CHECK (
                    (kind='ai' AND model IN ('qwen-plus','qwen-flash')) OR
                    (kind='asr' AND model IN ('fun-asr-realtime','fun-asr-realtime-2026-02-28')))""")
                for kind, model in [('ai', 'qwen-plus'), ('asr', 'fun-asr-realtime')]:
                    nonce = token_bytes(12)
                    aad = f'classroom/alpha-cloud/v1/cn-beijing/{kind}/{model}/3'.encode('ascii')
                    sealed = b64encode(nonce + store._cipher.encrypt(nonce, original.encode('ascii'), aad))
                    db.execute(sa.text("""UPDATE alpha_cloud.credentials SET revision=3,sealed=:sealed
                        WHERE kind=:kind"""), dict(kind=kind, sealed=sealed.decode('ascii')))
                before = db.execute(sa.text("SELECT kind,sealed,revision FROM alpha_cloud.credentials ORDER BY kind")).all()
                for _ in range(2):
                    _install(db, database, urls, 'upgrade')
                assert db.execute(sa.text(
                    "SELECT kind,sealed,revision FROM alpha_cloud.credentials ORDER BY kind")).all() == before

            def open_service(kind, model, revision, host=BEIJING):
                return store.begin(student, kind=kind, model=model, revision=revision,
                                   host=host, operation_id=str(uuid4()), classroom_id=room)

            def configure(kind, model, revision, url, key, confirmed=True):
                return store.configure(manager, kind=kind, model=model, api_url=url, key=key,
                                       price_confirmed=confirmed, password=admin['password'], revision=revision,
                                       mfa_code=_totp(database, admin, actor), operation_id=str(uuid4()))

            old_ai = open_service('ai', 'qwen-plus', 3)
            assert old_ai.key == original and old_ai.api_url == DEFAULT_URLS['ai']
            assert store.finish(old_ai, cost_microyuan=21) == 'settled'
            old_stream = open_service('asr', 'fun-asr-realtime', 3)
            assert old_stream.key == original and old_stream.api_url == DEFAULT_URLS['asr']
            with database.admin.begin() as db:
                with pytest.raises(sa.exc.DBAPIError, match='must drain'), db.begin_nested():
                    _install(db, database, urls, 'legacy')

            voice = 'wss://voice.example.com/api-ws/v1/inference'
            model = 'organisation/stream-en:2.1'
            fresh = 'provider.1_-' + token_urlsafe(22)
            with pytest.raises(AuthRejected, match='VALIDATION_FAILED'):
                configure('asr', model, 3, voice, fresh, confirmed=False)
            custom = configure('asr', model, 3, voice, fresh)
            assert custom['asr'] == dict(model=model, host='voice.example.com', revision=4,
                                         api_url=voice, configured=True)
            assert store.status(student)['asr'] == (custom['asr'] | {'api_url': None})
            assert fresh not in str(custom) and original not in str(custom)
            with pytest.raises(AuthRejected, match='REVISION_CONFLICT'):
                store.advance(student, old_stream, 16000)
            assert store.finish(old_stream) == 'unknown'
            with pytest.raises(AuthRejected, match='REVISION_CONFLICT'):
                open_service('asr', model, 4)  # wrong consent host, same model and revision
            current = open_service('asr', model, 4, 'voice.example.com')
            assert (current.key, current.api_url) == (fresh, voice)
            store.advance(student, current, 16000)
            assert store.finish(current, seconds=1) == 'settled'

            # #69 sees the old chat key, but cannot begin a request for the v2
            # credential even if it supplies the actual model and revision.
            with database.admin.begin() as db:
                _install(db, database, urls, 'legacy')
                _install(db, database, urls, 'legacy')
            legacy = store._call('status', token_hash=token)
            assert legacy['asr'] == dict(model='fun-asr-realtime', revision=4, configured=False)
            assert legacy['ai']['configured'] and legacy['ai']['model'] == 'qwen-plus'
            with pytest.raises(AuthRejected, match='SERVICE_DISABLED'):
                store._call('begin', token_hash=token, op=str(uuid4()), classroom=room, kind='asr',
                            model=model, revision=4, capability='a'*64)
            legacy_op = str(uuid4())
            old_reply = store._call('begin', token_hash=token, op=legacy_op, classroom=room, kind='ai',
                                    model='qwen-plus', revision=3, capability='b'*64)
            assert old_reply['sealed'] == before[0].sealed
            assert store._call('finish', op=legacy_op, capability='b'*64, usage=10)['state'] == 'settled'
            with database.admin.begin() as db:
                _install(db, database, urls, 'upgrade')
            assert store.status(manager) == custom
            assert _state(database, old_stream.id) == ('unknown', 0, 120, 39600)
            assert _state(database, old_ai.id) == ('settled', 0, 1, 21)

            # Reusing a cheap model name on another origin must still reserve
            # the higher custom tariff, including after a path-only change.
            endpoint = 'https://gateway.example.com/v1/chat/completions'
            saved = configure('ai', 'qwen-flash', 3, endpoint, fresh)
            assert saved['asr'] == custom['asr']
            chat = open_service('ai', 'qwen-flash', 4, 'gateway.example.com')
            assert (chat.api_url, chat.key) == (endpoint, fresh)
            assert _state(database, chat.id) == ('active', 0, 1, 5082317)
            replacement = 'new_' + token_urlsafe(24)
            configure('ai', 'qwen-flash', 4, endpoint + '/different', replacement)
            with pytest.raises(AuthRejected, match='REVISION_CONFLICT'):
                store.recheck(student, chat)
            assert store.finish(chat) == 'unknown'
            with pytest.raises(AuthRejected, match='REVISION_CONFLICT'):
                open_service('ai', 'qwen-flash', 4, 'gateway.example.com')
            latest = open_service('ai', 'qwen-flash', 5, 'gateway.example.com')
            assert (latest.api_url, latest.key) == (endpoint + '/different', replacement)
            assert store.finish(latest, cost_microyuan=42) == 'settled'
            with database.admin.begin() as db:
                db.execute(sa.text("UPDATE alpha_cloud.credentials SET api_url=:url WHERE kind='ai'"),
                           dict(url=endpoint))
            # Even direct metadata tampering cannot transfer a v2 envelope.
            with pytest.raises(AuthRejected, match='SERVICE_DISABLED'):
                open_service('ai', 'qwen-flash', 5, 'gateway.example.com')
            with database.admin.begin() as db:
                db.execute(sa.text("UPDATE alpha_cloud.credentials SET api_url=:url WHERE kind='ai'"),
                           dict(url=endpoint + '/different'))
            # Exhaust the overall budget through speech. The AI pool by itself
            # still fits, so a rejection here requires the cross-service guard.
            exposure = open_service('asr', model, 4, 'voice.example.com')
            assert store.finish(exposure, seconds=1_300_000) == 'unknown'
            with pytest.raises(AuthRejected, match='BUDGET_EXCEEDED'):
                open_service('ai', 'qwen-flash', 5, 'gateway.example.com')
