"""Trusted learning and drafts, with explicit recovery of prior drafts only."""
from hashlib import sha256

from sqlalchemy import text

from ..application.cache_keys import CacheKeyService
from ..domain.auth import AuthRejected
from ..infrastructure.cache_key_crypto import CacheKeyCrypto
from ..infrastructure.cache_key_repository import PgCacheKeyRepository
from .runtime_config import ConfigurationError


def check_scope(body, *, recovery):
    # Reject audio both when issuing a proof and at consumption. Do not even
    # look up a classroom or capture epoch in this deployment.
    allowed = ('drafts',) if recovery else ('drafts', 'learning')
    if body.get('scope') not in allowed or body.get('class_session_id') is not None or 'capture_epoch_id' in body:
        raise AuthRejected('SERVICE_DISABLED', 503)


class _DraftCache(CacheKeyService):
    def release(self, context, body, operation_key, *, recovery=False):
        check_scope(body, recovery=recovery)
        return super().release(context, body, operation_key, recovery=recovery)


def cache_version(key):
    if type(key) is not bytes or len(key) != 32 or not any(key):
        raise ConfigurationError('separate offline key required')
    return sha256(b'classroom-alpha-cache-v1\x00' + key).hexdigest()


def history_ready(db, version):
    return db.scalar(text("""SELECT public.classroom_web_cache_keks_available(CAST(:versions AS text[]))
                         AND public.classroom_web_trusted_cache_enabled()
                         AND public.classroom_web_cache_history_enabled()
                         AND EXISTS (SELECT FROM pg_catalog.pg_constraint
                           WHERE conrelid='public.cache_keys'::regclass AND conname='alpha_cache_no_audio'
                             AND contype='c' AND convalidated)"""), {'versions': [version]}) is True


def cache_service(config, auth):
    key = config.keys['cache']
    if any(value == key for name, value in config.keys.items() if name != 'cache'):
        raise ConfigurationError('separate offline key required')
    # Fingerprint binds existing envelopes to the actual deployment credential.
    # A lost or accidentally rotated key must not silently create new envelopes.
    version = cache_version(key)
    with auth.database._runtime_connection() as db:
        if not history_ready(db, version):
            raise ConfigurationError('unexpected offline key or policy')
    return _DraftCache(auth=auth, repository=PgCacheKeyRepository(auth.database),
                       crypto=CacheKeyCrypto({version: key}, active_version=version),
                       enabled=True, allow_recovery=True, recording_authorizer=None)
