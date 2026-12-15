"""Serve only the signed-off alpha profile on the existing private socket."""
import os
from pathlib import Path
import socket
import sys

import uvicorn

ROOT = Path('/opt/classroom-text/current')
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / 'web/backend'))

from classroom_web.entrypoints.alpha_beta import build_alpha_beta
from tools.pr12c.alpha.registration_mail import MailClient, LISTENER
from tools.pr12c.text.site_ops import PASSWORDS, SOCKET, credentials, require


def main():
    require(len(sys.argv) == 1 and os.environ.get('LISTEN_PID') == str(os.getpid())
            and os.environ.get('LISTEN_FDS') == '1')
    with socket.socket(fileno=3) as sock:
        require(sock.family == socket.AF_UNIX and sock.getsockname() == SOCKET
                and sock.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN))
        # Resolve the version before startup, so a subsequent release switch
        # cannot change the static tree of a draining worker.
        release = Path(__file__).resolve(strict=True).parents[3]
        require(release == ROOT.resolve(strict=True))
        app = build_alpha_beta(credentials=credentials('text'), state=Path('/var/lib/classroom-text'),
                               frontend=release / 'site', passwords=PASSWORDS,
                               contract=release / 'openapi.json', build='web-alpha-0.1.0-pr09a',
                               mailer=MailClient() if Path(LISTENER).is_socket() else None)
        server = uvicorn.Server(uvicorn.Config(
            app, workers=1, proxy_headers=False, access_log=False, log_level='critical', server_header=False,
            ws='none', backlog=16, limit_concurrency=16, timeout_graceful_shutdown=40))
        server.run(sockets=[sock])
        require(server.started)


if __name__ == '__main__':
    main()
