"""Explicit Windows guest check. Real HTTPS/WSS, simulated local Nginx assertions only."""
from hashlib import sha256
import json
import os
import shutil
import socket
import subprocess
import threading
import time
from types import SimpleNamespace
from uuid import uuid4

import pyotp
import uvicorn

from classroom_web.application.deletion import DeletionService
from classroom_web.entrypoints.owner_config import check_build
from classroom_web.entrypoints.owner_http import OwnerAuth, check_policy, reconcile_checkpoint, workspace
from deletion_support import SECRET_KEY, auth, contract, deploy, pg, services
from test_authentication import PASSWORD, install_factor
from test_auth_browser import _certificate
from test_billing_integration import installed_fee_control
from test_int7_workspace_browser import BUILD, FRONT, ROOT, _run_driver


def test_owner_build_login_and_logout(auth, deploy, tmp_path):
    assert os.name == 'nt' and os.environ['PR03B_REAL_BROWSER'] == '1'
    manifest = json.loads((ROOT / 'SOURCE.json').read_text(encoding='utf-8'))
    assert manifest['changed'] == []
    node = shutil.which('node')
    assert node
    dist = tmp_path / 'owner-dist'
    # Detect leakage from integration builds without granting any device permission.
    subprocess.run([node, 'node_modules/vite/bin/vite.js', 'build', '--mode', 'owner', '--outDir', str(dist)],
                   cwd=FRONT, check=True, timeout=120, env={**os.environ, 'VITE_CAPTURE_SOURCE': 'synthetic',
                   'VITE_OFFLINE': 'enabled', 'VITE_ACCOUNT_DELETION': 'enabled'})
    files = {p.relative_to(dist).as_posix(): sha256(p.read_bytes()).hexdigest()
             for p in dist.rglob('*') if p.is_file()}
    check_build(dist, files)
    output = ROOT / 'outputs/pr11b-backend/owner-browser'
    output.mkdir(parents=True)
    (output / 'files.json').write_text(json.dumps(files, sort_keys=True), encoding='utf-8')
    cert, key, spki = _certificate(tmp_path, 'owner', uuid4().hex)
    authenticated = threading.Event()

    class ObservedOwner(OwnerAuth):
        def ws_authenticate(self, *args, **kwargs):
            value = super().ws_authenticate(*args, **kwargs)
            authenticated.set()
            return value

    service = ObservedOwner(auth.repository, auth.crypto, auth.policy, owner_id=auth.uid, hash_gate=auth.service.hash_gate)
    _, seed = install_factor(auth, role='admin')
    database = auth.pg.db
    database.cursor_secret = SECRET_KEY
    deletion = DeletionService(auth=service, database=database, queue=deploy.queue, store=deploy.store,
                               ledger=deploy.ledger, confirmation_secret=SECRET_KEY)
    with installed_fee_control(auth.pg, existing_actor=auth.uid), socket.socket() as listener:
        check_policy(database)
        head = deploy.ledger.head()
        deploy.queue.witness(head)
        reconcile_checkpoint(deletion, head)
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
        origin = f'https://127.0.0.1:{port}'
        serial = '1234567890ABCDEF'
        config = SimpleNamespace(frontend=dist, build=BUILD, origin=origin, client_serial=serial, contract=contract())
        app = workspace(config, tmp_path, service, database, deletion)

        async def synthetic_proxy(scope, receive, send):
            if scope['type'] in ('http', 'websocket'):
                assert scope['client'][0] == '127.0.0.1' and scope['scheme'] in ('wss', 'https')
                headers = [(k, v) for k, v in scope['headers'] if not k.lower().startswith(b'x-classroom-')]
                headers.extend([(b'x-classroom-serial', serial.encode()), (b'x-classroom-verify', b'SUCCESS'),
                                (b'x-classroom-source', b'127.0.0.1')])
                scope = dict(scope, client=None, headers=headers)
            await app(scope, receive, send)

        server = uvicorn.Server(uvicorn.Config(
            synthetic_proxy, host='127.0.0.1', port=port, ssl_certfile=str(cert), ssl_keyfile=str(key),
            ws='websockets-sansio', proxy_headers=False, access_log=False, log_level='warning',
            limit_concurrency=16, backlog=16, timeout_graceful_shutdown=5))
        thread = threading.Thread(target=server.run, kwargs={'sockets': [listener]}, daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 15
            while thread.is_alive() and not server.started and time.monotonic() < deadline:
                time.sleep(0.02)
            assert server.started
            # Input is supplied by pipe only. Do not place secrets or raw responses in reports.
            playwright = FRONT / 'node_modules/@playwright/test/index.mjs'
            info = dict(origin=origin, spki=spki, playwrightModule=str(playwright), output=str(output),
                        email=auth.email, password=PASSWORD, commit=manifest['base_sha'], code=pyotp.TOTP(seed).now())
            rc = _run_driver(node, info, {**os.environ, 'NODE_EXTRA_CA_CERTS': str(cert)},
                             tmp_path / 'driver.log', script=ROOT / 'tools/pr12c/owner/browser.mjs', timeout=100)
        finally:
            server.should_exit = True
            thread.join(15)
            assert not thread.is_alive()
    report = json.loads((output / 'result.json').read_text(encoding='utf-8'))
    assert rc == 0 and report['passed'] and report['commit'] == manifest['base_sha'], report
    assert authenticated.is_set() and not list(app.app.state.errors)
    assert all((output / name).stat().st_size > 0 for name in ('login.png', 'learning.png'))
