"""Trusted drafts in the real invited HTTP assembly on an isolated cluster."""
from contextlib import ExitStack
from dataclasses import replace
from datetime import datetime, timezone
from secrets import token_bytes
from uuid import uuid4

import pytest
import sqlalchemy as sa

from classroom_web.entrypoints import alpha_beta
from classroom_web.entrypoints.http import PREFIX
from classroom_web.entrypoints.runtime_config import ConfigurationError
from conftest import ROOT
from test_alpha_beta import _cache, _client, _config, _isolated
from test_text_beta import _activate, _post, _read, _student


def test_invited_device_and_offline_windows(pg, tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT))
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
            ids = set()
            for scope in ('drafts', 'learning'):
                body = dict(draft, scope=scope)
                headers = proof(session, student, 'unlockCache', body)
                grant = _post(client, '/me/cache-unlock', csrf, body, **headers)
                assert grant.status_code == 200
                expires = datetime.fromisoformat(grant.json()['expires_at'])
                assert 0 < (expires - datetime.now(timezone.utc)).total_seconds() <= 1801
                assert grant.json()['cache_policy_revision'] == 'tbd03-20261209'
                assert grant.json()['scope'] == scope
                ids.add(grant.json()['key_id'])
                assert _post(client, '/me/cache-unlock', csrf, body, **headers).status_code == 403
            assert len(ids) == 2
            assert _post(client, '/me/cache-recover', csrf, {}).status_code in (404, 405)
            assert _post(client, '/me/cache-pending', csrf, {}).status_code in (404, 405)
            assert _read(client, '/sync/bootstrap', csrf).status_code == 200
            assert _post(client, '/auth/logout', csrf, {}).status_code == 200
            assert _read(client, '/me/devices', csrf).status_code == 401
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
            assert not db.scalar(sa.text("SELECT public.classroom_web_cache_history_enabled()"))
        with _client(alpha_beta.workspace, config, tmp_path) as client:
            assert client.get(PREFIX + '/meta').json()['features']['trusted_cache']
