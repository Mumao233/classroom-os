"""Run one HTTPS server for the synthetic VMware guest."""
import argparse
import asyncio
from contextlib import ExitStack
from datetime import timedelta
import json
from pathlib import Path
import sys
from threading import Lock
import time
from urllib.parse import urlsplit

from sqlalchemy import text
import uvicorn

from ..application.auth import AuthService
from ..application.billing_browser import BillingAdmin, BillingBrowser
from ..application.cache_keys import CacheKeyService
from ..application.capture import CaptureRecordingAuthorizer
from ..application.catalog import CatalogService
from ..application.identity import IdentityService
from ..application.operations import OperationsService
from ..application.portable import PortablePreview
from ..application.qa_browser import QaBrowser
from ..application.review_browser import ReviewBrowser
from ..application.sync_browser import SyncBrowser
from ..domain.capture import MAX_CHUNK_BYTES
from ..domain.portable import PackageLimits
from ..infrastructure.auth_admission import HashAdmission
from ..infrastructure.auth_crypto import Credentials, ListApproval, LocalPasswordPolicy
from ..infrastructure.auth_mail import AuthMailCipher
from ..infrastructure.auth_repository import PgAuthRepository, SESSION, TRUST_SESSION, VERIFIER
from ..infrastructure.billing_control import PgBillingAdminRepository
from ..infrastructure.cache_key_crypto import CacheKeyCrypto
from ..infrastructure.cache_key_repository import PgCacheKeyRepository
from ..infrastructure.identity_passwords import Argon2PasswordHasher
from ..infrastructure.identity_repository import PgIdentityRepository
from ..infrastructure.qa_provider import FakeProvider
from ..infrastructure.review_provider import FakeReviewProvider
from ..infrastructure.ws_admission import WebSocketAdmission
from .http import create_app
from .runtime_config import ConfigurationError, RuntimeConfig, checking
from .runtime_diagnostics import GuestErrors, format_request_error
from .runtime_services import build_shared, owned
from .runtime_static import FrontendFiles, SameOriginHeaders
from .runtime_worker import make_asr_worker


PRODUCT_VERSION = 'web-alpha-0.1.0'


def deployment_meta(config, shared):
    """What this process serves: its configuration narrowed by the operator's current switches."""
    with shared.database._runtime_connection() as connection:
        schema = connection.scalar(text('SELECT public.classroom_web_schema_revision()'))
    lock, cached = Lock(), dict(until=0.0, flags=None)

    def flags():
        # getMeta needs no session. Reading the switches locks their row, so a burst of calls shares one read.
        with lock:
            if time.monotonic() >= cached['until']:
                with shared.database._runtime_connection() as connection:
                    flags = connection.scalar(text('SELECT billing_api.lock_switches()'))['flags']
                    cached['flags'] = flags
                cached['until'] = time.monotonic() + 5
            return cached['flags']

    def current():
        switches, enabled = flags(), config.features
        trusted_cache = cache_recovery = persistent_recovery = False
        if enabled.trust_device:
            with shared.database._runtime_connection() as connection:
                trusted_cache, history, capture_enabled = connection.execute(text(
                    'SELECT public.classroom_web_trusted_cache_enabled(), public.classroom_web_cache_history_enabled(), '
                    'EXISTS (SELECT FROM public.capture_policy WHERE id AND enabled)'
                )).one()
                cache_recovery = enabled.cache_recovery and history
                persistent_recovery = cache_recovery and enabled.capture and capture_enabled
        return dict(
            product_version=PRODUCT_VERSION, schema_revision=schema,
            minimum_client_build=config.minimum_client_build,
            features=dict(
                registration=switches['registration'],
                # Every call to a provider needs billing as well, as the account's usage page reports it.
                asr=switches['billing'] and ((enabled.asr and switches['asr_streaming'])
                                             or (enabled.filetrans and switches['asr_filetrans'])),
                ai=switches['billing'] and ((enabled.qa and switches['ai_interaction'])
                                            or (enabled.review and switches['ai_summary'])),
                persistent_recovery=persistent_recovery, trusted_cache=trusted_cache,
                cache_recovery=cache_recovery),
            limits=dict(max_upload_bytes=shared.media.policy.max_bytes, max_archive_entries=PackageLimits().files,
                        max_audio_chunk_bytes=MAX_CHUNK_BYTES))
    return current


def check_authentication_grants(repository, *, trust_device):
    # Verifier and session are separate NOINHERIT logins. Existing session logins may
    # have been provisioned before 0025, or may retain the grant during a rollback.
    for name, required in [('verifier', VERIFIER), ('session', SESSION)]:
        permitted = SESSION | TRUST_SESSION if name == 'session' else VERIFIER
        if name == 'session' and trust_device:
            required = permitted
        with checking('database.' + name), repository.transaction(verifier=name == 'verifier') as connection:
            allowed = set(connection.scalars(text("""
                SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
                 WHERE n.nspname='identity_api' AND p.proname = ANY(:names)
                   AND p.pronargs=1 AND p.proargtypes[0]='jsonb'::regtype
                   AND has_schema_privilege(current_user,n.oid,'USAGE')
                   AND has_function_privilege(current_user,p.oid,'EXECUTE')
            """), {'names': list(SESSION | TRUST_SESSION | VERIFIER)}))
            if not required <= allowed <= permitted:
                raise ConfigurationError(f'database.{name} has incorrect authentication function grants')


def build_app(config: RuntimeConfig, stack: ExitStack):
    """The caller owns the stack until all ASGI lifespan tasks have stopped."""
    try:
        contract = json.loads(config.contract.read_text(encoding='utf-8'))
        if contract['info']['version'] != '0.7.0':
            raise ValueError
    except (OSError, KeyError, TypeError, ValueError):
        raise ConfigurationError('paths.contract requires HTTP contract 0.7.0') from None
    frontend = FrontendFiles(config.frontend, config.minimum_client_build)
    credentials = Credentials(encryption_key=config.keys['encryption'], commitment_key=config.keys['commitment'])
    approval = ListApproval(config.password_digest, config.password_expiry)
    policy = LocalPasswordPolicy(config.password_list, approval)
    try:
        policy.current(approval)
    except Exception:
        raise ConfigurationError('password_policy does not match paths.password_list') from None
    repository = owned(stack, PgAuthRepository(verifier_url=config.database['verifier'],
                                              session_url=config.database['session']))
    check_authentication_grants(repository, trust_device=config.features.trust_device)
    auth = AuthService(repository, credentials, policy, mail=AuthMailCipher(config.keys['mail']),
                       hash_gate=HashAdmission(config.private_dir / 'hash-slots'))
    identity_repo = owned(stack, PgIdentityRepository(config.database['identity']))
    with checking('database.identity'), identity_repo._transaction():
        pass
    identity = IdentityService(identity_repo, Argon2PasswordHasher(), password_policy=policy,
                               admin_reauthentication_window=timedelta(minutes=5))
    shared = build_shared(config, stack, auth)
    db = shared.database
    gateway = owned(stack, PgBillingAdminRepository(config.database['billing_gateway']))
    admin = BillingAdmin(auth, db, gateway)
    def generation(kind, provider, enabled):
        price = str(config.prices[kind])
        return dict(enabled=enabled, billing_required=True, price_id=price, price_version=price,
                    maximum_cost_microyuan=100000, input_token_budget=8192, max_output_tokens=1024,
                    destination=dict(provider=provider.provider, model=provider.model, region='synthetic',
                                     configuration_revision='int3-1'))

    qa = QaBrowser(auth=auth, database=db, config=generation('qa', FakeProvider, config.features.qa),
                   billing=shared.lifecycle)
    review = ReviewBrowser(auth=auth, database=db, config=generation('review', FakeReviewProvider, config.features.review),
                           qa=qa, billing=shared.lifecycle)
    cache = CacheKeyService(auth=auth, repository=PgCacheKeyRepository(db),
                            crypto=CacheKeyCrypto(config.cache_keks, active_version=config.cache_active_kek),
                            recording_authorizer=CaptureRecordingAuthorizer(shared.capture),
                            enabled=config.features.trust_device, allow_recovery=config.features.cache_recovery)
    with checking('database.runtime / deployment metadata'):
        catalog = CatalogService(auth=auth, database=db, deployment_meta=deployment_meta(config, shared))
    with checking('HTTP assembly / database.billing_gateway / paths.contract'):
        app = create_app(
            auth=auth, contract=contract, origin=config.origin, identity=identity,
            catalog=catalog, classroom=True, cache=cache,
            trust_device=config.features.trust_device, account_deletion=config.features.account_deletion,
            websocket_admission=WebSocketAdmission(config.private_dir, credentials),
            media=shared.media, media_spool_directory=shared.spool,
            billing=BillingBrowser(auth, db, shared.lifecycle), billing_admin=admin,
            qa=qa, review=review, deletion=shared.deletion, capture=shared.capture,
            sync=SyncBrowser(auth=auth, database=db, enabled=config.features.sync),
            portable=PortablePreview(shared.media), portable_jobs=shared.portable_jobs,
            asr=shared.asr, filetrans=shared.filetrans,
            asr_worker=make_asr_worker(shared.asr, shared.scheduler, shared.lifecycle)
            if config.features.asr else None,
            operations=OperationsService(auth=auth, database=db))
    app.mount('/', frontend)
    app.add_middleware(SameOriginHeaders, origin=config.origin)
    return app


async def serve(config, certfile, keyfile, stop_file):
    for name, path in [('certfile', certfile), ('keyfile', keyfile)]:
        if not path.is_file() or path.resolve().is_relative_to(config.frontend):
            raise ConfigurationError(f'{name} must be a TLS file outside paths.frontend')
    with ExitStack() as resources:
        app = build_app(config, resources)
        app.state.errors = GuestErrors(app.state.errors, maxlen=app.state.errors.maxlen)
        server = uvicorn.Server(uvicorn.Config(
            app, host='127.0.0.1', port=urlsplit(config.origin).port,
            ssl_certfile=str(certfile), ssl_keyfile=str(keyfile), proxy_headers=False,
            access_log=False, log_level='critical', server_header=False, workers=1,
            # A browser that left without closing its connections must not hold a stop or a restart.
            timeout_graceful_shutdown=20))
        async def watch_stop():
            while not server.should_exit:
                if stop_file.exists():
                    server.should_exit = True
                    return
                await asyncio.sleep(0.2)

        monitor = asyncio.create_task(watch_stop()) if stop_file else None
        try:
            await server.serve()
            if not server.started:
                raise ConfigurationError('HTTPS server could not start')
        finally:
            if monitor:
                monitor.cancel()
                await asyncio.gather(monitor, return_exceptions=True)
            # Where requests failed unexpectedly: exception types and code positions, never their text.
            for error in app.state.errors:
                print(format_request_error(error), file=sys.stderr)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, required=True)
    parser.add_argument('--certfile', type=Path, required=True)
    parser.add_argument('--keyfile', type=Path, required=True)
    parser.add_argument('--stop-file', type=Path)
    args = parser.parse_args()
    try:
        config = RuntimeConfig.load(args.config)
        asyncio.run(serve(config, args.certfile, args.keyfile, args.stop_file))
    except ConfigurationError as error:
        parser.exit(2, str(error) + '\n')
    except Exception as error:
        # Driver exception text can contain connection parameters or private object keys.
        parser.exit(1, f'INT-3 HTTPS startup failed ({type(error).__name__})\n')


if __name__ == '__main__':
    main()
