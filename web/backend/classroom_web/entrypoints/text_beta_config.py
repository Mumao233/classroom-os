"""Bind the text-only release, private systemd credentials and dedicated PG instance."""
from dataclasses import dataclass
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import stat
import sys

from sqlalchemy.engine import make_url

from ..infrastructure.auth_crypto import ListApproval
from .owner_config import ASSET, checked_file, read_json
from .owner_credentials import _acl, _valid_entry
from .runtime_config import ConfigurationError, section, unique_fields
from .text_beta_install import DATABASE


ORIGIN = 'https://class.mumao.cc'
_DB = ('runtime', 'session', 'verifier')
_KEYS = ('encryption', 'commitment', 'cursor')
_MOCK_MARKERS = ('mockServiceWorker', 'MOCKING_ENABLED', 'MOCK-01', '开发模拟数据', '此构建使用合成音频',
                 '__classroomMock')


@dataclass(frozen=True, repr=False)
class TextConfig:
    origin: str
    frontend: Path
    contract: dict
    build: str
    database: dict
    keys: dict
    passwords: Path
    approval: ListApproval


def require(valid):
    if not valid:
        raise ConfigurationError('invalid text beta configuration')


def _systemd(credentials, state, roles, keys):
    names = {'db-' + name for name in roles} | {'key-' + name for name in keys} | {'release', 'passwords-approval'}
    require(sys.platform == 'linux' and sys.version_info[:2] == (3, 12)
            and not any(key.upper().startswith(('INT3_', 'PG', 'AWS_')) for key in os.environ))
    uid = os.getuid()
    require(uid != 0 and uid == os.geteuid() and credentials == Path('/run/credentials/classroom-text.service')
            and os.environ.get('CREDENTIALS_DIRECTORY') == str(credentials)
            and credentials.resolve(strict=True) == credentials)
    for parent in (credentials.parent.parent, credentials.parent):
        info = parent.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022)
    root = credentials.lstat()
    require(root.st_dev != credentials.parent.stat().st_dev and os.statvfs(credentials).f_flag & os.ST_RDONLY
            and _valid_entry(root, uid, _acl(credentials, 'system.posix_acl_access'), directory=True)
            and _acl(credentials, 'system.posix_acl_default') is None and set(os.listdir(credentials)) == names)
    for name in names:
        path = credentials / name
        info = path.lstat()
        require(info.st_dev == root.st_dev and 0 < info.st_size <= (1024 * 1024 if name == 'release' else 4096)
                and _valid_entry(info, uid, _acl(path, 'system.posix_acl_access'), directory=False))
    folder = state.lstat()
    require(state.resolve(strict=True) == state and stat.S_ISDIR(folder.st_mode)
            and folder.st_uid == uid and stat.S_IMODE(folder.st_mode) == 0o700)


def _check_frontend(frontend, manifest):
    _check_bundle(frontend, manifest, access='text-only', forbidden=(
        'getUserMedia', 'MediaRecorder', 'AudioWorklet', 'indexedDB', '/capture/', '/media/uploads',
        '/asr-streams', '/generation-plans', '/ws-tickets', '/auth/register'))


def _check_bundle(frontend, manifest, *, access, forbidden):
    marker = f'<meta name="classroom-access" content="{access}">'.encode('ascii')
    require(isinstance(manifest, dict) and 'index.html' in manifest and frontend.is_dir()
            and not frontend.is_symlink())
    found = set()
    for path in frontend.rglob('*'):
        name = path.relative_to(frontend).as_posix()
        require(not path.is_symlink())
        if name == 'assets' and path.is_dir():
            continue
        require(name == 'index.html' or ASSET.fullmatch(name))
        content = checked_file(path, manifest.get(name))
        if name == 'index.html':
            require(content.count(b'classroom-access') == 1 and marker in content)
        if name.endswith(('.js', '.html')):
            require(not any(item.encode() in content for item in _MOCK_MARKERS + forbidden))
        found.add(name)
    require(found == set(manifest))


def _connection(credentials, role):
    raw = (credentials / ('db-' + role)).read_text(encoding='ascii').removesuffix('\n')
    url = make_url(raw)
    require(url.drivername == 'postgresql+psycopg' and url.host == '127.0.0.1' and url.port == 55437
            and url.database == DATABASE and url.username == DATABASE + '_' + role and not url.query
            and url.password and raw.isprintable() and url.render_as_string(hide_password=False) == raw)
    return url


def load_config(credentials, state, frontend, contract, passwords, build, origin):
    return _load_verified(credentials, state, frontend, contract, passwords, build, origin,
                          roles=_DB, check_frontend=_check_frontend)


def _load_verified(credentials, state, frontend, contract, passwords, build, origin, *, roles, check_frontend,
                   cache_key=False):
    key_names = (*_KEYS, 'cache') if cache_key else _KEYS
    _systemd(credentials, state, roles, key_names)
    release = section(read_json(credentials / 'release'), 'release', ('frontend', 'build', 'contract_sha256'))
    require(origin == ORIGIN and re.fullmatch(r'[a-zA-Z0-9._-]{1,64}', build) and build == release['build'])
    check_frontend(frontend, release['frontend'])
    schema = json.loads(checked_file(contract, release['contract_sha256']), object_pairs_hook=unique_fields)
    require(schema['info']['version'] == '0.7.0')
    approved = section(read_json(credentials / 'passwords-approval'), 'passwords-approval', ('sha256', 'expires_at'))
    approval = ListApproval(approved['sha256'], datetime.fromisoformat(approved['expires_at']))
    require(approval.expires_at > datetime.now(timezone.utc) and passwords.stat().st_size <= 64 * 1024 * 1024)
    checked_file(passwords, approval.digest)
    keys = {name: (credentials / ('key-' + name)).read_bytes() for name in key_names}
    require(len(set(keys.values())) == len(key_names) and all(len(k) == 32 and any(k) for k in keys.values()))
    urls = {role: _connection(credentials, role) for role in roles}
    require(len({url.password for url in urls.values()}) == len(roles))
    return TextConfig(origin, frontend, schema, build, urls, keys, passwords, approval)
