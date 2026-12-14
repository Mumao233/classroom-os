"""Trusted device unlock for encrypted drafts and learning, without audio or historical keys."""
from hashlib import sha256

from sqlalchemy import text

from ..application.cache_keys import CacheKeyService
from ..infrastructure.cache_key_crypto import CacheKeyCrypto
from ..infrastructure.cache_key_repository import PgCacheKeyRepository
from .runtime_config import ConfigurationError


def cache_service(config, auth):
    key = config.keys['cache']
    if (type(key) is not bytes or len(key) != 32 or not any(key)
            or any(value == key for name, value in config.keys.items() if name != 'cache')):
        raise ConfigurationError('separate offline key required')
    # Fingerprint binds existing envelopes to the actual deployment credential.
    # A lost or accidentally rotated key must not silently create new envelopes.
    version = sha256(b'classroom-alpha-cache-v1\x00' + key).hexdigest()
    with auth.database._runtime_connection() as db:
        if db.scalar(text("""SELECT public.classroom_web_cache_keks_available(CAST(:versions AS text[]))
                         AND public.classroom_web_trusted_cache_enabled()
                         AND NOT public.classroom_web_cache_history_enabled()"""),
                     {'versions': [version]}) is not True:
            raise ConfigurationError('unexpected offline key or policy')
    return CacheKeyService(auth=auth, repository=PgCacheKeyRepository(auth.database),
                           crypto=CacheKeyCrypto({version: key}, active_version=version),
                           enabled=True, allow_recovery=False)
