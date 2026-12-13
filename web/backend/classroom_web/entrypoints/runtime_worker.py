"""INT-3 synthetic guest workers. All persistent work is claimed in PostgreSQL."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from functools import partial
import logging
from pathlib import Path
import signal
from threading import Event
from uuid import uuid4

from sqlalchemy import create_engine

from ..application.asr_worker import AsrWorker
from ..application.filetrans_worker import FiletransWorker
from ..application.identity import dispatch_verification
from ..application.portable_jobs import PortableTaskWorker
from ..application.qa_worker import QaWorker
from ..application.review_worker import ReviewWorker
from ..application.task_worker import MockProvider, TaskWorker
from ..infrastructure.auth_mail import AuthMailCipher, AuthMailDispatcher, PgAuthMailRepository
from ..infrastructure.billing_control import BillingMaintenance
from ..infrastructure.cache_recovery_mail import CacheDigestCipher, CacheDigestDispatcher
from ..infrastructure.deletion_repository import PgDeletionQueue
from ..infrastructure.identity_repository import PgIdentityRepository
from ..infrastructure.local_reconciler import PgLocalResultReconciler
from ..infrastructure.qa_provider import FakeProvider
from ..infrastructure.review_provider import FakeReviewProvider
from ..infrastructure.synthetic_delivery import SyntheticAsrPeer, SyntheticMailbox


class WorkerStartupError(RuntimeError):
    """Startup diagnostic containing only a known stage and error type."""


def make_asr_worker(asr, scheduler, lifecycle):
    # Partial events live in asr.events in memory. Share that object with
    # create_app's event socket; final candidates use the durable PG outbox.
    return AsrWorker(asr, scheduler, lifecycle, worker_id='int3-asr-' + uuid4().hex,
                     make_transport=SyntheticAsrPeer)


def build_groups(config, shared, stack):
    worker_id = 'int3-' + uuid4().hex
    db, scheduler, lifecycle = shared.database, shared.scheduler, shared.lifecycle
    legacy = TaskWorker(db, scheduler, MockProvider(), worker_id=worker_id,
                        billing=lifecycle, reconciler=PgLocalResultReconciler(db))
    # Recheck the shared deletion proof inside generation jobs, including review batches.
    qa = QaWorker(db, scheduler, FakeProvider(), worker_id=worker_id,
                  enabled=config.features.qa, billing=lifecycle, deletion=shared.deletion)
    review = ReviewWorker(db, scheduler, FakeReviewProvider(), worker_id=worker_id,
                          enabled=config.features.review, billing=lifecycle, deletion=shared.deletion)
    content_jobs = [('legacy', legacy.run_once), ('qa', qa.run_once), ('review', review.run_once)]
    if config.features.filetrans:
        filetrans = FiletransWorker(shared.filetrans, scheduler, worker_id=worker_id)
        content_jobs.append(('filetrans', filetrans.run_once))
    portable = PortableTaskWorker(shared.portable_jobs, scheduler, worker_id=worker_id)

    def admitted(job):
        return shared.deletion.ready and job()

    # PortableMaintenance.tick also runs the TTL scanner, fenced deletion
    # queue and import-staging cleanup, without needing a second eraser.
    content_jobs = [(name, partial(admitted, job)) for name, job in content_jobs]
    transfer_jobs = [('portable/deletion', partial(admitted, portable.run_once))]

    def private_mailbox():
        try:
            return SyntheticMailbox(config.private_dir / 'mailbox', config.origin)
        except (OSError, ValueError):
            raise WorkerStartupError('paths.private_dir/mailbox must be an existing private directory') from None

    if not config.features.cache_recovery:
        private_mailbox()
    identity = PgIdentityRepository(config.database['identity'])
    stack.callback(identity.dispose)
    mail_repo = PgAuthMailRepository(config.database['auth_mail'])
    stack.callback(mail_repo.dispose)
    action_cipher = AuthMailCipher(config.keys['mail'])

    def deliver_actions():
        result = AuthMailDispatcher(mail_repo, action_cipher, private_mailbox()).dispatch_once()
        if result['failed']:
            raise RuntimeError('synthetic mail delivery failed')
        return result['claimed'] > 0

    mail_jobs = [('verification-mail', lambda: dispatch_verification(identity, private_mailbox())),
                 ('action-mail', deliver_actions)]
    groups = [(content_jobs, 0.5), (transfer_jobs, 0.5)]
    if config.features.cache_recovery:
        # A broken mailbox, mail cipher or expired delivery lease must not
        # keep an unrelated due key alive. The sweeper has its own thread and
        # transaction; no delivery or encryption occurs under its key locks.
        def retain_keys():
            # The normal sweep also creates reminders. If admission closes,
            # use the recording-only SQL path, which cannot send or enqueue mail.
            if shared.deletion.ready:
                return shared.queue.sweep_cache_keys()
            return shared.queue.expire_recordings()

        groups.append(([('cache-retention', retain_keys)], 30))
        digest_cipher = CacheDigestCipher(config.keys['mail'])

        def deliver_digests():
            result = CacheDigestDispatcher(mail_repo, digest_cipher, private_mailbox()).dispatch_once()
            if result['failed']:
                raise RuntimeError('synthetic digest delivery failed')
            return result['claimed'] > 0

        mail_jobs.append(('cache-digest', partial(admitted, deliver_digests)))

        def try_mail(name, job):
            try:
                return job()
            except Exception as error:
                logging.getLogger(__name__).error('Worker %s failed (%s)', name, type(error).__name__)
                return False

        mail_jobs = [(name, partial(try_mail, name, job)) for name, job in mail_jobs]
    else:
        # Turning off key release must not prolong already-issued recording keys.
        groups.append(([('recording-expiry', shared.queue.expire_recordings)], 30))
    operator = create_engine(config.database['billing_operator'], hide_parameters=True,
                             pool_size=1, max_overflow=0, pool_pre_ping=True)
    stack.callback(operator.dispose)
    maintenance = BillingMaintenance(operator, config.billing_actor, lifecycle)

    def billing_cycle():
        # Threshold notices remain in the platform outbox until an authorized
        # consumer acknowledges them. A maintenance poll is not a delivery.
        maintenance.run_once()
        return False

    return [*groups, (mail_jobs, 0.5), ([('billing', billing_cycle)], 30)]


def poll(jobs, stopping, *, startup=False):
    worked = False
    for name, job in jobs:
        if stopping.is_set():
            break
        try:
            worked = bool(job()) or worked
        except Exception as error:
            # Database and adapter exceptions can contain data or connection
            # parameters. Retain only the stage and error type.
            if startup:
                raise WorkerStartupError(f'{name} startup check failed ({type(error).__name__})') from None
            logging.getLogger(__name__).error('Worker %s failed (%s)', name, type(error).__name__)
            stopping.wait(1)
    return worked


def _expiry_only(config, stopping, once, stop_file):
    """Stay unready during storage outages. Never claim content, open admission or send reminders."""
    logging.getLogger(__name__).error('Deletion admission closed at startup. Running recording expiry only.')
    queue = PgDeletionQueue(config.database['deletion'])
    jobs = [('recording-expiry', queue.expire_recordings)]
    try:
        while not stopping.is_set() and not (stop_file and stop_file.exists()):
            if poll(jobs, stopping, startup=once):
                continue  # Drain bounded batches, including on a one-shot startup check.
            if once:
                break
            for _ in range(120):
                if stopping.wait(0.25) or (stop_file and stop_file.exists()):
                    return
    finally:
        queue.dispose()


def run(config, *, once=False, stop_file: Path | None = None, ready_file: Path | None = None):
    from .runtime_services import DeletionAdmissionError, build_shared

    stopping = Event()
    if ready_file is not None and ready_file.exists():
        raise WorkerStartupError('worker ready-file already exists')
    if stop_file is not None and stop_file.exists():
        raise WorkerStartupError('worker stop-file already exists')

    def signal_stop(*_):
        stopping.set()

    def loop(jobs, interval):
        while not stopping.wait(interval):
            while poll(jobs, stopping) and not stopping.is_set():
                pass

    with ExitStack() as stack:
        for sig in (signal.SIGINT, signal.SIGTERM):
            stack.callback(signal.signal, sig, signal.signal(sig, signal_stop))
        services = stack.enter_context(ExitStack())
        try:
            shared = build_shared(config, services)
            if not shared.deletion.ready:
                raise DeletionAdmissionError('worker deletion admission is closed')
            groups = build_groups(config, shared, services)
            for jobs, _ in groups:
                poll(jobs, stopping, startup=True)
            if not shared.deletion.ready:
                raise DeletionAdmissionError('worker deletion admission closed during startup')
        except DeletionAdmissionError:
            services.close()
            _expiry_only(config, stopping, once, stop_file)
            # A failed admission must still fail the startup check, including --once.
            raise
        if once or stopping.is_set() or (stop_file is not None and stop_file.exists()):
            return
        if ready_file is not None:
            with ready_file.open('x', encoding='ascii') as marker:
                marker.write('ready\n')
            stack.callback(ready_file.unlink, missing_ok=True)
        with ThreadPoolExecutor(max_workers=len(groups), thread_name_prefix='int3-worker') as pool:
            futures = [pool.submit(loop, jobs, interval) for jobs, interval in groups]
            try:
                while not stopping.wait(0.25):
                    if stop_file is not None and stop_file.exists():
                        break
                    for future in futures:
                        if future.done():
                            future.result()
                            return
            finally:
                # Stop obtaining claims first. In-flight operations finish
                # before their connections and deletion ledger are disposed.
                stopping.set()
