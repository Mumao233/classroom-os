"""Configuration for the isolated, synthetic INT-3 guest deployment."""
from __future__ import annotations

from dataclasses import dataclass, field
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
from urllib.parse import urlsplit
from uuid import UUID

from sqlalchemy.engine import make_url

from ..test_support import validate_test_database_target


ROLES = ('runtime', 'verifier', 'session', 'identity', 'deletion', 'scheduler',
         'billing_gateway', 'billing_operator', 'billing_reconciler', 'auth_mail')
KEY_NAMES = ('encryption', 'commitment', 'cursor', 'confirmation', 'cache', 'mail')
CONSENTS = ('microphone', 'recovery', 'asr')


class ConfigurationError(ValueError):
    """Messages identify settings and never include their values."""


@contextmanager
def checking(setting):
    """Suppress driver exception text while retaining the failing configuration field."""
    try:
        yield
    except ConfigurationError:
        raise
    except Exception as error:
        raise ConfigurationError(f'{setting} verification failed ({type(error).__name__})') from None


def section(value, name, fields, *, optional=()):
    if not isinstance(value, dict):
        raise ConfigurationError(f'{name} must be an object')
    for key in fields:
        if key not in value and key not in optional:
            raise ConfigurationError(f'{name}.{key} is required')
    if value.keys() - set(fields):
        raise ConfigurationError(f'{name} contains an unknown setting')
    return value


def unique_fields(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ConfigurationError('duplicate JSON configuration field')
        result[key] = value
    return result


@dataclass(frozen=True)
class Features:
    qa: bool
    review: bool
    sync: bool
    capture: bool
    asr: bool
    filetrans: bool
    trust_device: bool = False
    account_deletion: bool = False
    cache_recovery: bool = False

    @classmethod
    def from_settings(cls, settings):
        flags = section(settings, 'features', cls.__dataclass_fields__,
                        optional=('trust_device', 'account_deletion', 'cache_recovery'))
        for key, value in flags.items():
            if type(value) is not bool:
                raise ConfigurationError(f'features.{key} must be a boolean')
        features = cls(**flags)
        if features.cache_recovery and not features.trust_device:
            raise ConfigurationError('features.cache_recovery requires features.trust_device')
        if features.sync and not features.review:
            raise ConfigurationError('features.sync requires features.review')
        if (features.filetrans or features.asr) and not features.capture:
            raise ConfigurationError('features.filetrans and features.asr require features.capture when enabled')
        return features


@dataclass(frozen=True)
class StoreSettings:
    endpoint: str
    bucket: str
    region: str
    access_key: str = field(repr=False)
    secret_key: str = field(repr=False)


@dataclass(frozen=True)
class RuntimeConfig:
    origin: str
    database: dict[str, str] = field(repr=False)
    keys: dict[str, bytes] = field(repr=False)
    media: StoreSettings
    ledger: StoreSettings
    private_dir: Path
    frontend: Path
    contract: Path
    password_list: Path
    password_digest: str
    password_expiry: datetime
    features: Features
    prices: dict[str, UUID]
    billing_actor: UUID
    capture_consents: dict[str, dict[str, str]]
    minimum_client_build: str
    cache_keks: dict[str, bytes] = field(repr=False)
    cache_active_kek: str
    environment: str = 'synthetic'

    @classmethod
    def load(cls, path: Path) -> RuntimeConfig:
        path = Path(path).resolve()
        try:
            raw = json.loads(path.read_text(encoding='utf-8-sig'), object_pairs_hook=unique_fields)
        except (OSError, UnicodeError, json.JSONDecodeError):
            raise ConfigurationError('runtime configuration file is unreadable or invalid JSON') from None
        section(raw, 'config', ('environment', 'origin', 'database', 'keys', 'media', 'ledger',
                'paths', 'password_policy', 'features', 'prices', 'billing_actor', 'capture_consents', 'minimum_client_build'))
        if raw['environment'] != 'synthetic':
            raise ConfigurationError('environment must explicitly be synthetic')
        origin = os.environ.get('INT3_ORIGIN', raw['origin'])
        if not isinstance(origin, str) or not re.fullmatch(r'https://127[.]0[.]0[.]1:[1-9][0-9]{0,4}', origin):
            raise ConfigurationError('origin must be one HTTPS loopback origin with an explicit port')
        if int(origin.rsplit(':', 1)[1]) > 65535:
            raise ConfigurationError('origin port is out of range')

        def resolve(value, label, *, directory=False):
            try:
                if not isinstance(value, str) or not value:
                    raise ValueError
                resolved = (path.parent / value).resolve(strict=True)
                if not (resolved.is_dir() if directory else resolved.is_file()):
                    raise ValueError
                return resolved
            except (OSError, ValueError, RuntimeError):
                raise ConfigurationError(f'{label} must identify an existing {"directory" if directory else "file"}') from None

        paths = section(raw['paths'], 'paths', ('private_dir', 'frontend', 'contract', 'password_list'))
        private = resolve(paths['private_dir'], 'paths.private_dir', directory=True)
        frontend = resolve(paths['frontend'], 'paths.frontend', directory=True)
        contract = resolve(paths['contract'], 'paths.contract')
        passwords = resolve(paths['password_list'], 'paths.password_list')
        if (private.is_relative_to(frontend) or frontend.is_relative_to(private)
                or path.is_relative_to(frontend) or passwords.is_relative_to(frontend)):
            raise ConfigurationError('paths.frontend must be separate from private configuration and state')

        def secret(ref, name):
            if not isinstance(ref, dict) or set(ref) not in ({'file'}, {'env'}):
                raise ConfigurationError(f'{name} requires a file or environment reference')
            if 'file' in ref:
                file = resolve(ref['file'], name)
                if file.is_relative_to(frontend):
                    raise ConfigurationError(f'{name} is inside the web root')
                try:
                    value = file.read_text(encoding='utf-8-sig').rstrip('\r\n')
                except (UnicodeError, OSError):
                    raise ConfigurationError(f'{name} is unreadable') from None
            else:
                env = ref['env']
                if not isinstance(env, str) or not re.fullmatch('INT3_[A-Z0-9_]+', env):
                    raise ConfigurationError(f'{name} requires a named INT3_ environment variable')
                value = os.environ.get(env)
            if not value or not value.isprintable():
                raise ConfigurationError(f'{name} secret is empty or invalid')
            return value

        database = {}
        logins = set()
        target = None
        for role, ref in section(raw['database'], 'database', ROLES).items():
            name = 'database.' + role
            value = secret(ref, name)
            try:
                url = validate_test_database_target(value)
            except ValueError:
                raise ConfigurationError(f'{name} violates the synthetic PostgreSQL target guard') from None
            if not make_url(value).password:
                raise ConfigurationError(f'{name} requires an explicit login password')
            destination = url.host, url.port, url.database
            if (target and destination != target) or url.username in logins:
                raise ConfigurationError(f'{name} requires the same database and a distinct login')
            target = destination
            logins.add(url.username)
            database[role] = url.render_as_string(hide_password=False)

        keys, cache_keks, cache_active_kek = load_keys(raw['keys'], secret)

        def store(name):
            item = section(raw[name], name, ('endpoint', 'bucket', 'region', 'access_key', 'secret_key'))
            endpoint = item['endpoint']
            if (not isinstance(endpoint, str)
                    or not re.fullmatch(r'http://127[.]0[.]0[.]1:[1-9][0-9]{0,4}', endpoint)
                    or int(endpoint.rsplit(':', 1)[1]) > 65535):
                raise ConfigurationError(f'{name}.endpoint requires explicit synthetic loopback storage')
            if not isinstance(item['bucket'], str) or not re.fullmatch('[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]', item['bucket']):
                raise ConfigurationError(f'{name}.bucket is invalid')
            if not isinstance(item['region'], str) or not item['region'].strip():
                raise ConfigurationError(f'{name}.region is required')
            return StoreSettings(endpoint, item['bucket'], item['region'],
                                 secret(item['access_key'], name + '.access_key'),
                                 secret(item['secret_key'], name + '.secret_key'))

        media, ledger = store('media'), store('ledger')
        if len({urlsplit(x).port for x in (origin, media.endpoint, ledger.endpoint)} | {target[1]}) != 4:
            raise ConfigurationError('origin, database, media.endpoint and ledger.endpoint require separate ports')

        policy = section(raw['password_policy'], 'password_policy', ('sha256', 'expires_at'))
        if not isinstance(policy['sha256'], str) or not re.fullmatch('[0-9a-f]{64}', policy['sha256']):
            raise ConfigurationError('password_policy.sha256 is invalid')
        try:
            expiry = datetime.fromisoformat(policy['expires_at'])
            if expiry.tzinfo is None or expiry <= datetime.now(timezone.utc):
                raise ValueError
        except (TypeError, ValueError):
            raise ConfigurationError('password_policy.expires_at requires an unexpired timestamp with offset') from None

        features = Features.from_settings(raw['features'])
        def identifier(value, name):
            try:
                return UUID(str(value))
            except ValueError:
                raise ConfigurationError(f'{name} requires a UUID') from None

        prices = {k: identifier(v, 'prices.' + k) for k, v in
                  section(raw['prices'], 'prices', ('qa', 'review', 'asr', 'filetrans')).items()}
        consents = section(raw['capture_consents'], 'capture_consents', CONSENTS)
        for name, item in consents.items():
            section(item, 'capture_consents.' + name, ('version', 'text'))
            if not all(isinstance(v, str) and v.strip() for v in item.values()):
                raise ConfigurationError(f'capture_consents.{name} requires a version and a text')
            if item['version'] != hashlib.sha256(item['text'].encode('utf-8')).hexdigest():
                raise ConfigurationError(f'capture_consents.{name}.version must identify the exact synthetic text')
        build = raw['minimum_client_build']
        if not isinstance(build, str) or not re.fullmatch('[a-zA-Z0-9._-]{1,64}', build):
            raise ConfigurationError('minimum_client_build is invalid')
        return cls(origin, database, keys, media, ledger, private, frontend, contract, passwords,
                   policy['sha256'], expiry, features, prices, identifier(raw['billing_actor'], 'billing_actor'),
                   consents, build, cache_keks, cache_active_kek)


def load_keys(settings, secret):
    refs = dict(section(settings, 'keys', KEY_NAMES))
    cache = refs.pop('cache')
    seen = set()

    def independent(ref, name):
        value = secret(ref, name)
        if not re.fullmatch('[0-9a-fA-F]{64}', value) or bytes.fromhex(value) in seen:
            raise ConfigurationError(f'{name} requires an independent 32-byte hex key')
        material = bytes.fromhex(value)
        seen.add(material)
        return material

    keys = {name: independent(ref, 'keys.' + name) for name, ref in refs.items()}
    if isinstance(cache, dict) and ('versions' in cache or 'active_version' in cache):
        section(cache, 'keys.cache', ('active_version', 'versions'))
        active, versions = cache['active_version'], cache['versions']
        if (not isinstance(versions, dict) or not isinstance(active, str) or active not in versions
                or any(not re.fullmatch(r'[a-zA-Z0-9._-]{1,64}', version) for version in versions)):
            raise ConfigurationError('keys.cache requires named versions including the active_version')
    else:
        # A pre-0026 deployment created every envelope under this version.
        active, versions = 'int3-v1', {'int3-v1': cache}
    keks = {name: independent(ref, 'keys.cache.' + name) for name, ref in versions.items()}
    keys['cache'] = keks[active]
    return keys, keks, active
