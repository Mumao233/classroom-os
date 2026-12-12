"""INT-7 production workspace over loopback HTTPS in the synthetic VMware guest."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import ssl
import subprocess
import threading
import time
from types import SimpleNamespace
from typing import Literal
from uuid import uuid4

import httpx
import sqlalchemy as sa
import uvicorn

from classroom_web.application.cache_keys import CacheKeyService
from classroom_web.application.capture import CaptureRecordingAuthorizer, CaptureService
from classroom_web.application.catalog import CatalogService
from classroom_web.application.deletion import DeletionService
from classroom_web.application.media import MediaService
from classroom_web.application.operations import OperationsService
from classroom_web.application.review_browser import ReviewBrowser
from classroom_web.application.sync_browser import SyncBrowser
from classroom_web.entrypoints.http import create_app
from classroom_web.entrypoints.runtime_config import Features
from classroom_web.entrypoints.runtime_http import deployment_meta
from classroom_web.entrypoints.runtime_static import FrontendFiles, SameOriginHeaders
from classroom_web.infrastructure.billing_schema import candidate_ddl, integration_ddl
from classroom_web.infrastructure.cache_key_crypto import CacheKeyCrypto
from classroom_web.infrastructure.cache_key_repository import PgCacheKeyRepository
from deletion_support import POLICY, SECRET_KEY, auth, contract, deploy, new_user, pg, services
from test_auth_browser import _certificate
from test_authentication import PASSWORD
from test_capture_admission_switch import write_switch


ROOT = Path(__file__).resolve().parents[4]
FRONT = ROOT / 'web/frontend'
BUILD = 'web-alpha-0.1.0-pr09a'
RECORDINGS = ('recording_memory', 'recording_refresh', 'recording_relogin', 'recording_deleted',
              'recording_cancel', 'recording_export_deleted', 'recording_peer')
SCENARIOS = ('offline_save', 'lost_response', 'draft_expiry', 'refusal', 'recovery_submit', 'recovery_export',
             'shared_exit', 'account_deletion', *RECORDINGS)


def _workspace_app(account, deployment, origin, dist, spool):
    database = account.pg.db
    database.cursor_secret = secrets.token_bytes(32)
    session_login = account.repository.engines['session'].url.username
    with account.pg.admin.begin() as connection:
        # The deployment's billing switches are installed separately from Alembic.
        connection.exec_driver_sql(candidate_ddl() + integration_ddl(), execution_options={'no_parameters': True})
        # Only synthetic capture is admitted. No ASR, AI or paid provider is enabled.
        actor = uuid4()
        connection.execute(sa.text("INSERT INTO users(id,role,state) VALUES(:id,'admin','active')"), {'id': actor})
        write_switch(connection, actor, True)
        connection.execute(sa.text("""INSERT INTO retention_policies(version,media_kind,max_lifetime,approval_reference,synthetic)
            VALUES('int7-test','audio_chunk',interval '7 days','isolated VMware fixture only',true)"""))
        connection.execute(sa.text("""INSERT INTO capture_consent_texts(kind,version,body)
            VALUES(:kind,'int7-test',:body)"""),
            [dict(kind=kind, body='仅供合成录音测试 ' + kind) for kind in ('microphone', 'recovery', 'asr')])
        connection.execute(sa.text("""UPDATE capture_policy SET enabled=true,lease_seconds=12,recovery_seconds=60,
            max_epoch_samples=115200000,max_chunks=50000,microphone_consent_version='int7-test',
            recovery_consent_version='int7-test',asr_consent_version='int7-test',retention_policy_version='int7-test'"""))
        connection.exec_driver_sql(f'GRANT EXECUTE ON FUNCTION identity_api.trust_current_device(jsonb) TO "{session_login}"')
        connection.execute(sa.text("""UPDATE identity_control.cache_policy SET enabled=true,
            history_enabled=true, policy_revision='tbd03-20261209',
            reauth_window_seconds=120, unlock_window_seconds=1800 WHERE singleton"""))
    identity = account.service
    features = Features(qa=False, review=True, sync=True, capture=True, asr=False, filetrans=False,
                        trust_device=True, account_deletion=True, cache_recovery=True)
    media = MediaService(auth=identity, database=database, store=deployment.store)
    deletion = DeletionService(auth=identity, database=database, queue=deployment.queue, store=deployment.store,
                               ledger=deployment.ledger, confirmation_secret=SECRET_KEY, policy=POLICY)
    deletion.reconcile()
    assert deletion.ready, 'synthetic deletion ledger was not admitted'
    capture = CaptureService(auth=identity, database=database, store=deployment.store, deletion=deletion,
                             enabled=features.capture, persistent_recovery=True)
    cache = CacheKeyService(auth=identity, repository=PgCacheKeyRepository(database),
                            crypto=CacheKeyCrypto({'synthetic': secrets.token_bytes(32)}, active_version='synthetic'),
                            recording_authorizer=CaptureRecordingAuthorizer(capture),
                            enabled=features.trust_device, allow_recovery=features.cache_recovery)
    config = SimpleNamespace(features=features, minimum_client_build=BUILD)
    shared = SimpleNamespace(database=database, media=media)
    app = create_app(
        auth=identity, contract=contract(), origin=origin, websocket_admission=account.ws_admission,
        catalog=CatalogService(auth=identity, database=database, deployment_meta=deployment_meta(config, shared)),
        classroom=True, operations=OperationsService(auth=identity, database=database),
        review=ReviewBrowser(auth=identity, database=database, config={'enabled': features.review}),
        sync=SyncBrowser(auth=identity, database=database, enabled=features.sync),
        media=media, media_spool_directory=spool, deletion=deletion, cache=cache, capture=capture,
        trust_device=features.trust_device, account_deletion=features.account_deletion,
    )

    # Only future grants in this module's disposable DB change. Existing browser
    # deadlines keep running from the real PostgreSQL timestamps they received.
    @app.post('/test/unlock-window/{seconds}')
    def set_test_window(seconds: Literal['45', '1800']):
        with account.pg.admin.begin() as connection:
            connection.execute(sa.text('UPDATE identity_control.cache_policy SET unlock_window_seconds=:seconds WHERE singleton'),
                               {'seconds': int(seconds)})
        return {'unlock_window_seconds': int(seconds)}

    app.mount('/', FrontendFiles(dist, BUILD))
    app.add_middleware(SameOriginHeaders, origin=origin)
    return app


def _run_driver(node, config, environment, diagnostics, *, script='workspace-browser.mjs', timeout=480):
    # Keep the browser, its TLS key and all diagnostics outside the exported
    # evidence. Only the driver's synthetic screenshots and result go in the zip.
    with diagnostics.open('w', encoding='utf-8') as log:
        process = subprocess.Popen(
            [node, str(ROOT / 'tools/int7' / script)], cwd=FRONT, env=environment,
            stdin=subprocess.PIPE, stdout=log, stderr=subprocess.STDOUT, text=True, encoding='utf-8',
            start_new_session=os.name != 'nt',
        )
        try:
            process.communicate(json.dumps(config), timeout=timeout)
        finally:
            if process.poll() is None:
                if os.name == 'nt':
                    subprocess.run(['taskkill', '/PID', str(process.pid), '/T', '/F'],
                                   capture_output=True, timeout=15)
                else:
                    os.killpg(process.pid, signal.SIGKILL)
                process.wait(timeout=10)
    return process.returncode


@contextmanager
def workspace_server(auth, deploy, tmp_path):
    node = shutil.which('node')
    vite = FRONT / 'node_modules/vite/bin/vite.js'
    playwright = FRONT / 'node_modules/@playwright/test/index.mjs'
    assert node and vite.is_file() and playwright.is_file(), 'r1 must prepare Node and the frontend dependencies'
    assert Path(os.environ['PLAYWRIGHT_BROWSERS_PATH']).is_dir(), 'r1 must prepare Chromium'
    dist = tmp_path / 'workspace-dist'
    subprocess.run(
        [node, str(vite), 'build', '--mode', 'production', '--outDir', str(dist)], cwd=FRONT,
        env={**os.environ, 'VITE_OFFLINE': 'enabled', 'VITE_ACCOUNT_DELETION': 'enabled',
             'VITE_CAPTURE_SOURCE': 'synthetic'},
        check=True, timeout=90,
    )

    run_id = uuid4().hex[:12]
    cert, key, spki = _certificate(tmp_path, 'int7-https', run_id)
    spool = tmp_path / 'media-spool'
    spool.mkdir()
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
        origin = f'https://127.0.0.1:{port}'
        app = _workspace_app(auth, deploy, origin, dist, spool)
        server = uvicorn.Server(uvicorn.Config(
            app, host='127.0.0.1', port=port, ssl_certfile=str(cert), ssl_keyfile=str(key),
            ws='websockets-sansio', proxy_headers=False, access_log=False,
            log_level='warning', timeout_graceful_shutdown=3,
        ))
        thread = threading.Thread(target=server.run, kwargs={'sockets': [listener]}, daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 15
            while thread.is_alive() and not server.started and time.monotonic() < deadline:
                time.sleep(0.02)
            assert server.started, 'owned loopback HTTPS listener did not start'
            tls = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
            tls.load_verify_locations(cafile=cert)
            meta = httpx.get(f'{origin}/api/web/v1/meta', verify=tls, trust_env=False, timeout=10)
            assert meta.status_code == 200, meta.status_code
            assert meta.json()['features']['trusted_cache'] is True
            assert meta.json()['features']['cache_recovery'] is True
            assert meta.json()['features']['persistent_recovery'] is True
            assert meta.json()['features']['asr'] is False
            yield SimpleNamespace(node=node, origin=origin, spki=spki, playwright=playwright,
                                  environment={**os.environ, 'NODE_EXTRA_CA_CERTS': str(cert)})
        finally:
            server.should_exit = True
            thread.join(15)
            assert not thread.is_alive(), 'owned loopback HTTPS listener did not stop'


def test_production_workspace_offline_and_account_deletion(auth, deploy, tmp_path):
    run_id = uuid4().hex[:12]
    other = new_user(SimpleNamespace(pg=auth.pg, a=auth))
    # Each crash/closure scenario starts with no leases or historical keys. Keep
    # uploaded audio out of the original account-deletion test's zero-byte assertion.
    recorders = {name: new_user(SimpleNamespace(pg=auth.pg, a=auth)) for name in RECORDINGS}
    # guest.in.ps1 archives outputs/pr11b-backend even when the runner fails.
    output = ROOT / 'outputs/pr11b-backend/int7-workspace' / run_id
    output.mkdir(parents=True)
    with workspace_server(auth, deploy, tmp_path) as server:
        exit_code = _run_driver(
            server.node, dict(origin=server.origin, spki=server.spki, playwrightModule=str(server.playwright),
                              email=auth.email, recorderEmails={name: user.email for name, user in recorders.items()},
                              otherEmail=other.email, password=PASSWORD, output=str(output)),
            server.environment, tmp_path / 'driver.log',
        )

    assert (output / 'result.json').is_file(), f'no driver report (exit {exit_code}); see {tmp_path / "driver.log"}'
    report = json.loads((output / 'result.json').read_text(encoding='utf-8'))
    assert exit_code == 0 and report['passed'] is True, report
    assert report['scenarios'] == dict.fromkeys(SCENARIOS, True)
    for scenario in SCENARIOS:
        assert (output / scenario / 'final.png').stat().st_size > 0
    with auth.pg.admin.connect() as connection:
        for name, user in recorders.items():
            assert not connection.scalar(sa.text('SELECT EXISTS(SELECT FROM devices WHERE owner_id=:id AND trusted)'),
                                         dict(id=user.uid))
            if name in ('recording_memory', 'recording_cancel'):
                assert not connection.scalar(sa.text("SELECT EXISTS(SELECT FROM cache_keys WHERE owner_id=:id AND purpose='recording')"),
                                             dict(id=user.uid))
