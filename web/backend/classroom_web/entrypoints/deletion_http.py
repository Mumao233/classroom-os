"""Fail-closed admission while deletion state is unverified.

A database must not serve private data before the independent deletion ledger has been
read and every recorded revocation is present locally: a copy restored from a backup
would otherwise show objects that were deleted after the backup was taken.
"""
from uuid import uuid4

from starlette.concurrency import run_in_threadpool

from ..domain.auth import AuthRejected
from .asgi_paths import path_under


class DeletionGate:
    def __init__(self, app, *, deletion, failure, prefix):
        self.app, self.deletion, self.failure, self.prefix = app, deletion, failure, prefix + '/'

    async def __call__(self, scope, receive, send):
        # Mounted deployments prefix `path` with root_path; the gate must still apply.
        if scope['type'] not in ('http', 'websocket') or not path_under(scope, self.prefix):
            await self.app(scope, receive, send)
            return

        async def admitted():
            return await run_in_threadpool(lambda: self.deletion.ready)

        if not await admitted():
            if scope['type'] == 'http':
                response = self.failure(AuthRejected('SERVICE_DISABLED', 503), str(uuid4()))
                await response(scope, receive, send)
            else:
                await receive()
                await send({'type': 'websocket.close', 'code': 1013})
            return

        # A slow request or an open stream may outlive a withdrawal in another process.
        # Check successful responses immediately before the browser receives any content.
        denied = False
        streaming = False

        async def checked_send(message):
            nonlocal denied, streaming
            if denied:
                return
            if message['type'] == 'http.response.start' and 200 <= message['status'] < 300 and not await admitted():
                denied = True
                response = self.failure(AuthRejected('SERVICE_DISABLED', 503), str(uuid4()))
                await response(scope, receive, send)
                return
            if message['type'] == 'http.response.body':
                if (streaming or message.get('more_body')) and message.get('body') and not await admitted():
                    # Headers were sent. Abort the transfer so truncated bytes cannot look complete.
                    raise ConnectionError('deletion admission withdrawn')
                streaming = message.get('more_body', False)
            if message['type'] == 'websocket.send' and not await admitted():
                raise AuthRejected('SERVICE_DISABLED', 503)
            await send(message)

        await self.app(scope, receive, checked_send)
