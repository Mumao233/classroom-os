"""Trusted drafts in the real invited HTTP assembly on an isolated cluster."""
from contextlib import ExitStack
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from secrets import compare_digest, token_bytes
from uuid import uuid4

import pytest
import sqlalchemy as sa

from classroom_web.entrypoints import alpha_beta
from classroom_web.entrypoints.alpha_cache import cache_version
from classroom_web.entrypoints.http import PREFIX
from classroom_web.entrypoints.runtime_config import ConfigurationError
from conftest import ROOT
from test_alpha_beta import _cache, _client, _config, _isolated, _offline_transition
from test_text_beta import _activate, _post, _read, _student


def test_invited_device_and_offline_windows(pg, tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT))
    from tools.pr12c.alpha.sweep import sweep_batch
    from tools.pr12c.alpha.upgrade import RETIRE_OVERDUE
    from tools.pr12c.text.recovery import backup
    with _isolated(pg) as (database, beta, urls):
        config = _config(tmp_path, beta, urls)
        with _client(alpha_beta.workspace, config, tmp_path) as client:
            trust = dict(device_name='VMware', consent_version='tbd03-20261209', trust_confirmed=True)

            def proof(session, account, purpose, body, status=200):
                key = str(uuid4())
                operation = dict(purpose=purpose, target=dict(kind='device', id=session['device_id']),
                                 candidate_parameters=dict(idempotency_key=key, body=body))
                reply = _post(client, '/auth/reauth', session['csrf_token'],
                              dict(password=account['password'], operation=operation))
                assert reply.status_code == status
                if status == 200:
                    return {'Idempotency-Key': key, 'X-Reauth-Token': reply.json()['reauth_token']}

            pending = _student(client, beta.accounts[2], initial=True)
            proof(pending, beta.accounts[2], 'trustDevice', trust, 403)
            assert _post(client, '/auth/logout', pending['csrf_token'], {}).status_code == 200
            client.cookies.clear()
            student, csrf = _activate(client, beta.accounts[1])
            session = client.get(PREFIX + '/auth/session').json()
            device = session['device_id']
            draft = dict(device_id=device, key_epoch=1, scope='drafts', class_session_id=None)
            denied = _post(client, '/me/cache-unlock', csrf, draft, **proof(session, student, 'unlockCache', draft))
            assert denied.status_code == 403
            assert _post(client, '/me/devices/trust', csrf, trust,
                         **proof(session, student, 'trustDevice', trust)).status_code == 201
            assert _read(client, '/me/devices', csrf).json()['items'][0]['trusted']
            keys = {}
            for scope in ('drafts', 'learning'):
                body = dict(draft, scope=scope)
                headers = proof(session, student, 'unlockCache', body)
                grant = _post(client, '/me/cache-unlock', csrf, body, **headers)
                assert grant.status_code == 200
                expires = datetime.fromisoformat(grant.json()['expires_at'])
                assert 0 < (expires - datetime.now(timezone.utc)).total_seconds() <= 1801
                assert grant.json()['cache_policy_revision'] == 'tbd03-20261209'
                assert grant.json()['scope'] == scope
                keys[scope] = grant.json()
                assert _post(client, '/me/cache-unlock', csrf, body, **headers).status_code == 403
            assert keys['drafts']['key_id'] != keys['learning']['key_id']
            audio = dict(draft, scope='recording_recovery', class_session_id=str(uuid4()), capture_epoch_id=str(uuid4()))
            proof(session, student, 'unlockCache', audio, 503)
            assert _post(client, '/me/cache-unlock', csrf, audio).status_code == 503
            kid = keys['drafts']['key_id']
            pending = dict(device_id=device, key_id=kid, pending_items=0)
            assert _post(client, '/me/cache-pending', csrf, pending).status_code == 200
            assert _post(client, '/me/cache-pending', csrf,
                         dict(pending, key_id=keys['learning']['key_id'])).status_code == 404
            assert _read(client, '/me/cache-recovery', csrf).json()['items'] == []
            assert _read(client, '/sync/bootstrap', csrf).status_code == 200
            assert _post(client, '/auth/logout', csrf, {}).status_code == 200
            assert _read(client, '/me/devices', csrf).status_code == 401

            version = cache_version(config.keys['cache'])
            # Revert to the previous trusted-only release with live envelopes.
            with database.admin.begin() as db:
                _offline_transition(db, urls, 'history-rollback')
                assert db.scalar(sa.text('SELECT public.classroom_web_trusted_cache_enabled()'))
                assert sweep_batch(db, version) is None
                assert db.scalar(sa.text('SELECT count(wrapped_dek) FROM public.cache_keys')) == 2
            assert _read(client, '/me/cache-recovery', csrf).status_code == 503
            with database.admin.begin() as db:
                # Expiration during rollback must survive the re-upgrade even
                # with a zero report. Rewind to test the live path below too.
                expired = db.begin_nested()
                db.exec_driver_sql("""UPDATE public.cache_keys SET superseded_at=clock_timestamp(),
                    destroy_at=clock_timestamp() WHERE destroyed_at IS NULL""")
                for _ in range(2):
                    assert db.exec_driver_sql(RETIRE_OVERDUE).scalar_one() is True
                _offline_transition(db, urls, 'history')
                assert db.scalar(sa.text('SELECT count(wrapped_dek) FROM public.cache_keys')) == 0
                notices = sa.text("""SELECT object_id::text FROM public.notifications
                    WHERE message_code='CACHE_KEY_DESTROYED'""")
                assert db.scalars(notices).all() == [kid]
                expired.rollback()
                assert db.scalars(notices).all() == []
                assert db.scalar(sa.text('SELECT count(wrapped_dek) FROM public.cache_keys')) == 2
                _offline_transition(db, urls, 'history')
            with database.admin.begin() as locked, database.admin.begin() as db:
                locked.exec_driver_sql("SELECT pg_advisory_xact_lock(hashtextextended('classroom-text-provision',0))")
                assert sweep_batch(db, version) is None
            with pytest.raises(RuntimeError, match='refused'), database.admin.begin() as db:
                db.exec_driver_sql('SELECT public.classroom_web_close_deletion_gate()')
                sweep_batch(db, version)
            with pytest.raises(RuntimeError, match='refused'), database.admin.begin() as db:
                sweep_batch(db, cache_version(token_bytes(32)))
            with database.admin.begin() as db:
                assert db.scalar(sa.text('SELECT count(*) FROM public.cache_keys WHERE superseded_at IS NULL')) == 2
                assert sweep_batch(db, version) == 2
            with database.admin.begin() as db:
                assert db.scalar(sa.text("""SELECT wrapped_dek IS NULL AND destroyed_at IS NOT NULL
                    FROM public.cache_keys WHERE purpose='learning'"""))
                # A zero report is advisory. Day zero still posts a reminder.
                assert db.scalar(sa.text("""SELECT count(*) FROM public.notifications
                    WHERE message_code='CACHE_KEY_RECOVERY_DUE' AND object_id=:id AND resolved_at IS NULL"""),
                    {'id': kid}) == 1
                assert sweep_batch(db, version) == 0
            client.cookies.clear()
            session = _student(client, student, initial=False)
            csrf = session['csrf_token']
            assert session['device_id'] != device
            item, = _read(client, '/me/cache-recovery?limit=1', csrf).json()['items']
            assert item['key_id'] == kid and item['scope'] == 'drafts' and item['source_device_id'] == device
            assert not item['requires_new_login'] and 'key_material_b64' not in item
            assert datetime.fromisoformat(item['destroy_at']) - datetime.fromisoformat(item['superseded_at']) == timedelta(days=180)
            request = dict(draft, device_id=session['device_id'], source_device_id=device, key_id=kid,
                           recovery_confirmed=True)
            recording = dict(audio, device_id=session['device_id'], source_device_id=device, key_id=kid,
                             recovery_confirmed=True)
            proof(session, student, 'recoverCache', recording, 503)
            assert _post(client, '/me/cache-recover', csrf, recording).status_code == 503
            assert _post(client, '/me/cache-recover', csrf, request).status_code == 403
            path = f'/me/cache-recovery/{kid}/resolve'
            outcome = dict(outcome='exported', resolution_confirmed=True)
            assert _post(client, path, csrf, outcome).status_code == 403
            headers = proof(session, student, 'recoverCache', request)
            recovered = _post(client, '/me/cache-recover', csrf, request, **headers)
            assert recovered.status_code == 200 and recovered.headers['cache-control'] == 'no-store'
            assert compare_digest(recovered.json()['key_material_b64'], keys['drafts']['key_material_b64'])
            assert _post(client, '/me/cache-recover', csrf, request, **headers).status_code == 403
            receipt = {'Idempotency-Key': str(uuid4())}
            result = _post(client, path, csrf, outcome, **receipt)
            assert result.status_code == 200 and result.json() == _post(client, path, csrf, outcome, **receipt).json()
            assert (datetime.fromisoformat(result.json()['destroy_at'])
                    - datetime.fromisoformat(result.json()['resolved_at'])) == timedelta(hours=24)
            assert _read(client, '/me/cache-recovery', csrf).json()['items'] == []
            with database.admin.begin() as db:
                assert db.scalar(sa.text("""SELECT resolved_at IS NOT NULL FROM public.notifications
                    WHERE message_code='CACHE_KEY_RECOVERY_DUE' AND object_id=:id"""), {'id': kid})
                db.execute(sa.text("UPDATE public.cache_keys SET destroy_at=clock_timestamp() WHERE id=:id"), {'id': kid})
                assert sweep_batch(db, version) == 1
            with database.admin.begin() as db:
                assert db.scalar(sa.text('SELECT count(wrapped_dek) FROM public.cache_keys')) == 0
                assert db.scalar(sa.text('SELECT count(*) FROM identity_control.cache_recovery_mail')) == 0
            # Create a live envelope so the following wrong-key and backup assertions remain meaningful.
            assert _post(client, '/me/devices/trust', csrf, trust,
                         **proof(session, student, 'trustDevice', trust)).status_code == 201
            body = dict(draft, device_id=session['device_id'])
            assert _post(client, '/me/cache-unlock', csrf, body,
                         **proof(session, student, 'unlockCache', body)).status_code == 200
        wrong = replace(config, keys={**config.keys, 'cache': token_bytes(32)})
        with pytest.raises(ConfigurationError, match='offline key'), ExitStack() as stack:
            alpha_beta.workspace(wrong, tmp_path, stack)
        with database.admin.begin() as db:
            _cache(db, urls, False)
            assert not db.scalar(sa.text("SELECT public.classroom_web_trusted_cache_enabled()"))
            assert not db.scalar(sa.text("SELECT has_function_privilege(:role,'identity_api.trust_current_device(jsonb)','EXECUTE')"),
                                 {'role': urls['session'].username})
            # Even without unlock privileges, rollback backups still need the original key.
            path = tmp_path / 'synthetic-cache'
            with pytest.raises(ValueError):
                backup.cache_source(db, path)
            path.write_bytes(wrong.keys['cache'])
            # Exercise KEK checks with the ordinary synthetic fixture owner on all OSes.
            monkeypatch.setattr(backup, '_read_file', lambda item: item.open('rb'))
            with pytest.raises(ValueError):
                backup.cache_source(db, path)
            path.write_bytes(config.keys['cache'])
            with backup.cache_source(db, path)['key-cache'] as included:
                assert included.read() == config.keys['cache']
            _cache(db, urls, True)
            assert db.scalar(sa.text("SELECT public.classroom_web_cache_history_enabled()"))
        with _client(alpha_beta.workspace, config, tmp_path) as client:
            flags = client.get(PREFIX + '/meta').json()['features']
            assert flags['trusted_cache'] and flags['cache_recovery'] and not flags['persistent_recovery']
