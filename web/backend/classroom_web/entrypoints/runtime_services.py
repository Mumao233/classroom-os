"""Process-owned services shared by the HTTPS and background entrypoints."""
from contextlib import ExitStack, contextmanager
from dataclasses import asdict, dataclass
from pathlib import Path

import sqlalchemy as sa

from ..application.asr import AsrService
from ..application.billing import reconciliation_transaction
from ..application.billing_tasks import BillingTaskLifecycle
from ..application.capture import CaptureService
from ..application.deletion import DeletionService
from ..application.filetrans import FiletransService
from ..application.media import MediaService
from ..application.portable_jobs import PortableJobs
from ..application.portable_transfers import PortableTransfers
from ..domain.deletion import LedgerUnavailable
from ..domain.filetrans import DESTINATION
from ..domain.media import ObjectUnavailable
from ..infrastructure.database import Database
from ..infrastructure.deletion_ledger import S3DeletionLedger
from ..infrastructure.deletion_repository import PgDeletionQueue
from ..infrastructure.object_store import S3ObjectStore
from ..infrastructure.qa_provider import FakeProvider
from ..infrastructure.review_provider import FakeReviewProvider
from ..infrastructure.task_scheduler import PgTaskScheduler
from .runtime_config import ConfigurationError, RuntimeConfig, checking


class DeletionAdmissionError(ConfigurationError):
    """The validated database cannot admit service while storage checks fail."""


@contextmanager
def _storage_probe(queue, name):
    with checking(name):
        try:
            yield
        except Exception as error:
            # Another verifier may have opened admission during this bucket probe.
            queue.close_admission()
            if isinstance(error, (ObjectUnavailable, LedgerUnavailable)):
                raise DeletionAdmissionError(f'{name} verification failed ({type(error).__name__})') from None
            raise  # Ordinary configuration errors do not authorize the expiry-only path.


@dataclass
class SharedServices:
    database: Database
    scheduler: PgTaskScheduler
    queue: PgDeletionQueue
    store: S3ObjectStore
    deletion: DeletionService
    media: MediaService
    capture: CaptureService
    asr: AsrService
    filetrans: FiletransService
    portable_jobs: PortableJobs
    lifecycle: BillingTaskLifecycle
    spool: Path


def owned(stack, resource):
    stack.callback(resource.dispose)
    return resource


def check_database_settings(config, database):
    with database._runtime_connection() as connection:
        if not connection.scalar(sa.text('SELECT public.classroom_web_cache_keks_available(CAST(:versions AS text[]))'),
                                 {'versions': list(config.cache_keks)}):
            raise ConfigurationError('keys.cache lacks a KEK still used by a live cache key')
        policy = connection.execute(sa.text("""
            SELECT p.*, r.synthetic FROM capture_policy p LEFT JOIN retention_policies r
              ON r.version = p.retention_policy_version WHERE p.id
        """)).mappings().one()
        if config.features.capture:
            if not policy['enabled'] or policy['synthetic'] is not True:
                raise ConfigurationError('features.capture requires an enabled synthetic capture_policy')
            for kind, consent in config.capture_consents.items():
                if policy[kind + '_consent_version'] != consent['version']:
                    raise ConfigurationError(f'capture_consents.{kind}.version disagrees with capture_policy')
                body = connection.scalar(sa.text('SELECT body FROM capture_consent_texts WHERE kind=:kind AND version=:version'),
                                         dict(kind=kind, version=consent['version']))
                if body != consent['text']:
                    raise ConfigurationError(f'capture_consents.{kind}.text disagrees with capture_consent_texts')

        destinations = {'qa': (FakeProvider.provider, FakeProvider.model, 'synthetic'),
                        'review': (FakeReviewProvider.provider, FakeReviewProvider.model, 'synthetic'),
                        'asr': ('aliyun', 'qwen-audio-3.1-asr-flash-streaming', 'cn-beijing'),
                        'filetrans': (DESTINATION['provider'], DESTINATION['model'], DESTINATION['region'])}
        for name, price in config.prices.items():
            row = connection.execute(sa.text("""
                SELECT provider, model, region, synthetic, revision FROM price_catalog
                 WHERE id=:price AND effective_at <= clock_timestamp()
            """), {'price': price}).one_or_none()
            if (row is None or tuple(row[:3]) != destinations[name] or row.synthetic is not True
                    or (name in ('qa', 'review') and row.revision != str(price))):
                raise ConfigurationError(f'prices.{name} does not match the synthetic price catalog')


def build_shared(config: RuntimeConfig, stack: ExitStack, auth=None) -> SharedServices:
    db = owned(stack, Database(config.database['runtime'], cursor_secret=config.keys['cursor'],
                               pool_size=8, max_overflow=0))
    queue = owned(stack, PgDeletionQueue(config.database['deletion']))
    with checking('database.deletion / deletion admission'):
        queue.close_admission()
    with checking('database.runtime / capture_policy / price_catalog'):
        check_database_settings(config, db)
    scheduler = owned(stack, PgTaskScheduler(config.database['scheduler']))
    with checking('database.scheduler'), scheduler.engine.connect() as connection:
        scheduler._check_identity(connection)
    engine = owned(stack, sa.create_engine(config.database['billing_reconciler'], hide_parameters=True,
                                          pool_pre_ping=True, pool_size=2, max_overflow=0))
    lifecycle = BillingTaskLifecycle(engine)
    with checking('database.billing_reconciler'), reconciliation_transaction(engine, config.billing_actor):
        pass
    # Only reach these probes after validating the runtime, restricted worker and billing roles.
    with _storage_probe(queue, 'media'):
        store = S3ObjectStore(**asdict(config.media), synthetic_loopback=True)
        stack.callback(store.client.close)
        media = MediaService(auth=auth, database=db, store=store, expire_import_packages=True)
    with _storage_probe(queue, 'ledger'):
        ledger = S3DeletionLedger(**asdict(config.ledger), synthetic_loopback=True)
    stack.callback(ledger.client.close)
    stack.callback(ledger._bounded.close)
    deletion = DeletionService(auth=auth, database=db, queue=queue, store=store, ledger=ledger,
                               confirmation_secret=config.keys['confirmation'])
    flags = config.features
    # Capture performs a second private-bucket check. Finish it before opening admission.
    with _storage_probe(queue, 'media'):
        capture = CaptureService(auth=auth, database=db, store=store, deletion=deletion, enabled=flags.capture,
                                 persistent_recovery=flags.cache_recovery)
    try:
        with checking('ledger / database.deletion'):
            deletion.reconcile()
            if not deletion.ready:
                raise ConfigurationError('deletion admission is closed after ledger verification')
    except ConfigurationError as error:
        raise DeletionAdmissionError(str(error)) from None
    asr = AsrService(capture, enabled=flags.asr, price_id=config.prices['asr'])
    filetrans = FiletransService(capture, enabled=flags.filetrans, price_id=config.prices['filetrans'],
                                 lifecycle=lifecycle)
    spool = config.private_dir / 'spool'
    spool.mkdir(mode=0o700, exist_ok=True)
    jobs = PortableJobs(PortableTransfers(media, deletion, spool))
    return SharedServices(db, scheduler, queue, store, deletion, media, capture, asr, filetrans,
                          jobs, lifecycle, spool)
