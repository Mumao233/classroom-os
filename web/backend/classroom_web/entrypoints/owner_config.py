"""PR-12c owner-only deployment. Never accept an INT-3 configuration or credential."""
from dataclasses import dataclass, field
from datetime import datetime, timezone
from hashlib import sha256
import json
from pathlib import Path
import re
from uuid import UUID

from sqlalchemy.engine import make_url

from .runtime_config import ConfigurationError, StoreSettings, checking, section, unique_fields

PASSWORD_LIST = Path('/etc/classroom-os/owner/password-list')
DB_ROLES = ('runtime', 'session', 'verifier', 'deletion')
KEYS = ('encryption', 'commitment', 'cursor', 'confirmation')
DIGEST = re.compile('[0-9a-f]{64}')
LABEL = r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
HOST = re.compile(rf'(?:{LABEL}\.)+[a-z]{{2,63}}')
ASSET = re.compile(r'assets/[a-zA-Z0-9._-]+-[a-zA-Z0-9_-]{8,}\.(?:js|css|woff2?)')


def require(ok, name):
    if not ok:
        raise ConfigurationError(f'invalid owner deployment setting: {name}')


def read_json(path):
    with checking('owner settings'):
        return json.loads(path.read_text(encoding='utf-8'), object_pairs_hook=unique_fields)


def checked_file(path, expected):
    require(not path.is_symlink() and path.is_file() and isinstance(expected, str)
            and DIGEST.fullmatch(expected), 'file manifest')
    data = path.read_bytes()
    require(sha256(data).hexdigest() == expected, 'file digest')
    return data


def check_build(frontend, manifest):
    """Verify the whole served directory against an independently approved release manifest."""
    require(isinstance(manifest, dict) and 'index.html' in manifest and
            not frontend.is_symlink() and frontend.is_dir(), 'frontend')
    found = set()
    for path in frontend.rglob('*'):
        name = path.relative_to(frontend).as_posix()
        require(not path.is_symlink(), 'frontend symlink')
        if name == 'assets' and path.is_dir():
            continue
        require(name == 'index.html' or ASSET.fullmatch(name), 'unexpected frontend file')
        content = checked_file(path, manifest.get(name))
        if name == 'index.html':
            require(content.count(b'<meta name="classroom-access" content="owner-only">') == 1,
                    'owner frontend build')
        if name.endswith(('.js', '.html')):
            for marker in ('getUserMedia', 'mockServiceWorker', 'MOCKING_ENABLED', 'MOCK-01',
                           '开发模拟数据', '此构建使用合成音频', '__classroomMock'):
                require(marker.encode() not in content, 'device or simulation code')
        found.add(name)
    require(found == set(manifest), 'incomplete frontend')


def database_urls(secrets):
    """One dedicated local PG cluster; never inherit driver options, roles or a test database."""
    urls = {}
    for role in DB_ROLES:
        with checking('database.' + role):
            value = secrets('db-' + role)
            url = make_url(value)
            require(url.drivername == 'postgresql+psycopg' and url.host == '127.0.0.1'
                    and url.port == 5432 and url.database == 'classroom_alpha' and not url.query
                    and url.username == 'classroom_alpha_' + role and url.password
                    and url.render_as_string(hide_password=False) == value, 'database.' + role)
            urls[role] = value
    return urls


@dataclass(frozen=True, repr=False)
class OwnerConfig:
    origin: str
    user_id: UUID
    client_serial: str
    build: str
    contract: dict
    frontend: Path
    password_list: Path
    password_digest: str
    password_expiry: datetime
    database: dict[str, str] = field(repr=False)
    keys: dict[str, bytes] = field(repr=False)
    media: StoreSettings
    ledger: StoreSettings
    witness: tuple[int, str]

    @classmethod
    def load(cls, credentials, release):
        """Use systemd credentials and the read-only release and password policy files."""
        with checking('owner deployment'):
            settings = section(read_json(credentials / 'deployment'), 'deployment', (
                'environment', 'origin', 'user_id', 'client_serial', 'build', 'frontend',
                'contract_sha256', 'password_sha256', 'password_expires', 'media', 'ledger', 'witness'))
            require(settings['environment'] == 'owner-only', 'environment')
            origin = settings['origin']
            require(origin.startswith('https://class.') and HOST.fullmatch(origin[8:])
                    and len(origin) < 254 and not origin.endswith(('.localhost', '.local')), 'origin')
            user = UUID(settings['user_id'])
            require(str(user) == settings['user_id'] and user.version == 4, 'user_id')
            serial = settings['client_serial']
            require(re.fullmatch(r'[0-9A-F]{16,40}', serial) and int(serial, 16) != 0, 'client serial')
            build = settings['build']
            require(re.fullmatch(r'[a-zA-Z0-9._-]{1,64}', build), 'build')
            frontend = release / 'frontend'
            check_build(frontend, settings['frontend'])
            contract = json.loads(checked_file(release / 'openapi.json', settings['contract_sha256']),
                                  object_pairs_hook=unique_fields)
            require(contract['info']['version'] == '0.7.0', 'HTTP contract')
            password_list = PASSWORD_LIST
            require(password_list.stat().st_size <= 64 * 1024 * 1024, 'password list size')
            checked_file(password_list, settings['password_sha256'])
            expiry = datetime.fromisoformat(settings['password_expires'])
            require(expiry > datetime.now(timezone.utc), 'password policy')
            seen = set()

            def secret(name):
                path = credentials / name
                require(not path.is_symlink() and path.is_file() and path.stat().st_size <= 4096, name)
                value = path.read_text(encoding='ascii').removesuffix('\n')
                require(value and value.isprintable() and value.strip() == value and value not in seen, name)
                seen.add(value)
                return value

            keys = {}
            for name in KEYS:
                value = secret('key-' + name)
                require(DIGEST.fullmatch(value) and int(value, 16) != 0, 'key-' + name)
                keys[name] = bytes.fromhex(value)
            urls = database_urls(secret)
            require(len({make_url(url).password for url in urls.values()}) == len(urls), 'shared login password')

            def store(name):
                cfg = section(settings[name], name, ('endpoint', 'bucket', 'region'))
                endpoint = cfg['endpoint']
                require(endpoint.startswith('https://') and HOST.fullmatch(endpoint[8:])
                        and not endpoint.endswith(('.localhost', '.local')), name + '.endpoint')
                require(re.fullmatch(r'[a-z0-9][a-z0-9-]{1,61}[a-z0-9]', cfg['bucket'])
                        and re.fullmatch('[a-z0-9-]{2,32}', cfg['region']), name + '.bucket')
                return StoreSettings(endpoint, cfg['bucket'], cfg['region'],
                                     secret(name + '-access'), secret(name + '-secret'))

            media, ledger = store('media'), store('ledger')
            require(media.bucket != ledger.bucket and len({media.endpoint, ledger.endpoint, origin}) == 3,
                    'separate media and ledger')
            generation, digest = settings['witness']
            require(isinstance(settings['witness'], list) and type(generation) is int and generation >= 0
                    and DIGEST.fullmatch(digest) and (generation == 0) == (digest == '0' * 64), 'witness')
            return cls(origin, user, serial, build, contract, frontend, password_list,
                       settings['password_sha256'], expiry, urls, keys, media, ledger, (generation, digest))
