"""Serve the verified Vite build after the API and WebSocket routes."""
from pathlib import Path
from html.parser import HTMLParser
import re
from urllib.parse import urlsplit

from starlette.datastructures import Headers, MutableHeaders
from starlette.exceptions import HTTPException
from starlette.responses import JSONResponse, Response
from starlette.staticfiles import StaticFiles

from .asgi_paths import route_path
from .runtime_config import ConfigurationError


class BuildMarker(HTMLParser):
    def __init__(self):
        super().__init__()
        self.build_ids = []
        self.modules = []

    def handle_starttag(self, tag, attrs):
        attributes = dict(attrs)
        if tag == 'meta' and attributes.get('name') == 'classroom-build':
            self.build_ids.append(attributes.get('content'))
        if tag == 'script' and attributes.get('type') == 'module':
            self.modules.append(attributes.get('src') or '')


class FrontendFiles(StaticFiles):
    def __init__(self, directory, minimum_build):
        directory = Path(directory)
        marker = BuildMarker()
        try:
            marker.feed((directory / 'index.html').read_text(encoding='utf-8'))
        except (OSError, UnicodeError):
            raise ConfigurationError('paths.frontend/index.html is missing or unreadable') from None
        if marker.build_ids != [minimum_build]:
            raise ConfigurationError('minimum_client_build must match the verified production index.html')
        if not marker.modules or any(not re.fullmatch(r'/assets/[\w-]+-[\w-]{8,}\.js', src, re.ASCII)
                                     or not (directory / src[1:]).is_file() for src in marker.modules):
            raise ConfigurationError('paths.frontend requires the built Vite modules referenced by index.html')
        super().__init__(directory=directory, follow_symlink=False)

    async def __call__(self, scope, receive, send):
        if scope['type'] == 'websocket':
            await send({'type': 'websocket.close', 'code': 1008})
            return
        await super().__call__(scope, receive, send)

    async def get_response(self, path, scope):
        url_path = route_path(scope)
        parts = url_path.strip('/').split('/')
        if parts[0] == 'api':
            return JSONResponse({'detail': 'Not Found'}, status_code=404, headers={'Cache-Control': 'no-store'})
        # Check the decoded URL before Windows normalizes path separators or ADS names.
        if ('\\' in url_path or ':' in url_path or any(p.startswith('.') or p.endswith(('.', ' ')) for p in parts)):
            raise HTTPException(404)
        if scope['method'] not in ('GET', 'HEAD'):
            raise HTTPException(405)
        try:
            response = await super().get_response(path, scope)
        except HTTPException as exc:
            if exc.status_code != 404 or parts[0] in ('assets', 'ws') or '.' in parts[-1]:
                raise
            response = await super().get_response('index.html', scope)
        immutable = re.fullmatch(r'/assets/[^/]+-[A-Za-z0-9_-]{8,}\.[a-zA-Z0-9]+', url_path)
        response.headers['Cache-Control'] = 'public, max-age=31536000, immutable' if immutable else 'no-store'
        return response


class SameOriginHeaders:
    def __init__(self, app, origin, *, microphone=False):
        self.app = app
        self.host = urlsplit(origin).netloc
        self.permissions = ('microphone=(self)' if microphone is True else 'microphone=()') + ', camera=(), geolocation=()'
        self.csp = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                    "img-src 'self' blob: data:; media-src 'self' blob:; font-src 'self' data:; "
                    f"connect-src 'self' wss://{self.host}; object-src 'none'; base-uri 'none'; "
                    "frame-ancestors 'none'; form-action 'self'")

    async def __call__(self, scope, receive, send):
        if scope['type'] not in ('http', 'websocket'):
            return await self.app(scope, receive, send)
        if scope.get('scheme') not in ('https', 'wss') or Headers(scope=scope).getlist('host') != [self.host]:
            if scope['type'] == 'websocket':
                await send({'type': 'websocket.close', 'code': 1008})
            else:
                await Response(status_code=403, headers={'Cache-Control': 'no-store'})(scope, receive, send)
            return

        async def secure_send(message):
            if message['type'] == 'http.response.start':
                headers = MutableHeaders(scope=message)
                headers['Content-Security-Policy'] = self.csp
                headers['Referrer-Policy'] = 'no-referrer'
                headers['X-Content-Type-Options'] = 'nosniff'
                headers['X-Frame-Options'] = 'DENY'
                headers['Permissions-Policy'] = self.permissions
                headers.setdefault('Cache-Control', 'no-store')
            await send(message)
        await self.app(scope, receive, secure_send)
