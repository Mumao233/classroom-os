"""Start the isolated provider on the sole systemd-provided private socket."""
import logging
import os
from pathlib import Path
import socket
import ssl
import stat
import sys

import uvicorn

RELEASE = Path(__file__).resolve(strict=True).parents[3]
sys.path.insert(0, str(RELEASE / 'web/backend'))

from classroom_web.entrypoints.alpha_provider import SOCKET, require
from classroom_web.entrypoints.alpha_provider_cloud import ProviderService, _tls


def main():
    logging.disable(logging.CRITICAL)
    require(sys.platform == 'linux' and sys.version_info[:2] == (3, 12) and sys.flags.isolated
            and sys.dont_write_bytecode and len(sys.argv) == 1 and os.geteuid() != 0
            and os.environ.get('LISTEN_PID') == str(os.getpid()) and os.environ.get('LISTEN_FDS') == '1'
            and os.environ.get('LISTEN_FDNAMES') == 'classroom-cloud')
    require(RELEASE == Path('/opt/classroom-text/current').resolve(strict=True) == Path.cwd())
    info = Path(SOCKET).lstat()
    require(stat.S_ISSOCK(info.st_mode) and info.st_uid == 0 and stat.S_IMODE(info.st_mode) == 0o660)
    # Build the same trust context as the caller without any DNS or API call.
    tls = _tls()
    require(tls.verify_mode == ssl.CERT_REQUIRED and tls.check_hostname and tls.cert_store_stats()['x509_ca'] > 0)
    with socket.socket(fileno=3) as sock:
        require(sock.family == socket.AF_UNIX and sock.type == socket.SOCK_STREAM
                and sock.getsockname() == SOCKET and sock.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN))
        sock.set_inheritable(False)
        server = uvicorn.Server(uvicorn.Config(
            ProviderService(), workers=1, interface='asgi3', lifespan='on', ws='none', proxy_headers=False,
            log_config=None, access_log=False, server_header=False, backlog=8, limit_concurrency=10,
            timeout_keep_alive=1, timeout_graceful_shutdown=3))
        server.run(sockets=[sock])
        require(server.started)


if __name__ == '__main__':
    try:
        main()
    except Exception:
        sys.exit(1)
