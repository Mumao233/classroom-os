"""Run explicitly in the VMware build with prepared Playwright and PostgreSQL."""
from contextlib import ExitStack
from hashlib import sha256
import json
import os
from secrets import token_bytes
import shutil
import socket
import subprocess
import threading
import time
from uuid import uuid4

import uvicorn

from classroom_web.entrypoints.alpha_beta import workspace, _check_frontend
from classroom_web.entrypoints import alpha_registration_install as signup
from classroom_web.entrypoints.text_beta_config import TextConfig
from conftest import ROOT
from test_auth_browser import _certificate
from test_alpha_beta import CONTRACT, _isolated


def test_alpha_site_browser(pg, tmp_path):
    assert os.name == 'nt' and os.environ['PLAYWRIGHT_BROWSERS_PATH']
    output = ROOT / 'outputs/pr11b-backend/alpha'
    site = output / 'site'
    output.mkdir(parents=True, exist_ok=False)
    front = ROOT / 'web/frontend'
    node = shutil.which('node.exe')
    assert node
    subprocess.run([node, 'node_modules/vite/bin/vite.js', 'build', '--mode', 'alpha',
                    '--outDir', '../../outputs/pr11b-backend/alpha/site'], cwd=front, check=True, timeout=120)
    subprocess.run([node, 'scripts/verify-build.mjs', '--alpha', '--alpha-evidence'],
                   cwd=front, check=True, timeout=30)
    manifest = {p.relative_to(site).as_posix(): sha256(p.read_bytes()).hexdigest()
                for p in site.rglob('*') if p.is_file()}
    _check_frontend(site, manifest)
    build = 'web-alpha-0.1.0-pr09a'
    release = dict(frontend=manifest, build=build, contract_sha256=sha256(CONTRACT.read_bytes()).hexdigest())
    (output / 'release.json').write_text(json.dumps(release, sort_keys=True), encoding='utf-8')
    cert, key, pin = _certificate(tmp_path, 'temporary', uuid4().hex)
    with _isolated(pg, history=True) as (database, beta, urls), ExitStack() as stack, socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        origin = 'https://127.0.0.1:' + str(listener.getsockname()[1])
        config = TextConfig(origin, site, json.loads(CONTRACT.read_bytes()), build, urls,
                            dict(encryption=beta.encryption_key, commitment=beta.commitment_key,
                                 cursor=token_bytes(32), cache=token_bytes(32)), beta.policy.path, beta.policy.approval)
        gateway = urls['gateway'].username
        writer = gateway.replace('observer', 'signup')
        inbox = tmp_path / 'synthetic-inbox'

        class Mailbox:
            def send_verification(self, address, code):
                assert address == 'new-student@example.org' and not inbox.exists()
                inbox.write_text(code, encoding='ascii')

        def cleanup():
            inbox.unlink(missing_ok=True)
            with database.admin.begin() as db:
                db.exec_driver_sql(f'DROP OWNED BY "{writer}" CASCADE')
                db.exec_driver_sql(f'DROP ROLE "{writer}"')

        with database.admin.begin() as db:
            signup.install(db, gateway=gateway)
            signup.set_enabled(db, True, gateway=gateway)
        stack.callback(cleanup)
        app = workspace(config, tmp_path, stack, mailer=Mailbox())

        async def local_proxy(scope, receive, send):
            if scope['type'] == 'http':
                assert scope['scheme'] == 'https' and scope['client'][0] == '127.0.0.1'
                headers = [(k, v) for k, v in scope['headers'] if k != b'x-classroom-source']
                scope = dict(scope, client=None, headers=headers + [(b'x-classroom-source', b'127.0.0.1')])
            await app(scope, receive, send)

        # Bound the drain of Chromium's speculative TLS connections on Windows.
        # The browser must finish its requests and close before shutdown starts.
        server = uvicorn.Server(uvicorn.Config(local_proxy, ssl_certfile=str(cert), ssl_keyfile=str(key),
                                               proxy_headers=False, access_log=False, ws='none', log_level='error',
                                               timeout_graceful_shutdown=5))
        thread = threading.Thread(target=server.run, kwargs={'sockets': [listener]}, daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 20
            while not server.started:
                assert thread.is_alive() and time.monotonic() < deadline
                time.sleep(.05)
            result = subprocess.run([node, str(ROOT / 'tools/pr12c/alpha/check-browser.mjs')],
                                    input=json.dumps(dict(origin=origin, spki=pin, output=str(output),
                                                          accounts=beta.accounts, inbox=str(inbox))).encode(), timeout=440)
            assert result.returncode == 0
            for name in ['alpha-notes.png', 'alpha-mobile.png', 'alpha-summary.json']:
                assert (output / name).stat().st_size > 0
        finally:
            server.should_exit = True
            thread.join(15)
            assert not thread.is_alive()
            assert not server.server_state.tasks
            assert all(not endpoint.is_serving() for endpoint in server.servers)
