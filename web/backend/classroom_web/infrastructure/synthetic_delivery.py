"""Offline transports for the explicitly synthetic integration guest."""
import json
import logging
import os
from pathlib import Path
from contextlib import contextmanager
from tempfile import NamedTemporaryFile
from uuid import UUID, uuid4

from ..asr_dashscope.transport import FakeTransport
from ..domain.identity import normalize_email
from .auth_crypto import unb64


class SyntheticMailbox:
    """Private guest directory, provisioned with the test account's ACL."""

    paths = {'verify': '/verify-email', 'reset': '/reset-password', 'change_email': '/confirm-email'}

    def __init__(self, directory: Path, origin: str):
        if (not directory.is_absolute() or not directory.is_dir()
                or directory.resolve() != directory.parent.resolve() / directory.name):
            raise ValueError('private mailbox directory required')
        self.directory = directory
        self.origin = origin

    def send_action(self, email, token, purpose, identifier):
        email = normalize_email(email)
        if purpose not in self.paths:
            raise ValueError('synthetic mail requires a known purpose')
        if not email.endswith('.test'):
            # Final, not a failure: a retry could never deliver it, and the queue must go on.
            logging.getLogger(__name__).warning('Synthetic mail dropped. The recipient is outside .test')
            return
        identifier = UUID(str(identifier))
        unb64(token, 32)
        body = dict(email=email, purpose=purpose, token=token,
                    link=self.origin + self.paths[purpose] + '#token=' + token)
        with self._stage(identifier, body) as publish:
            publish()

    def prepare_digest(self, email, count, earliest_deadline, identifier):
        from .cache_recovery_mail import digest_body

        value = digest_body(dict(email=email, count=count, earliest_deadline=earliest_deadline))
        return self._stage(UUID(str(identifier)), dict(email=value.pop('email'), purpose='cache_recovery', body=value))

    @contextmanager
    def _stage(self, identifier, body):
        # The consumer only sees completed *.json. A retried auth-mail lease
        # replaces the same delivery, including after a lost finish acknowledgement.
        temporary = None
        try:
            with NamedTemporaryFile(dir=self.directory, suffix='.tmp', delete=False) as file:
                temporary = Path(file.name)
                file.write(json.dumps(body, ensure_ascii=True).encode('ascii'))
                file.flush()
                os.fsync(file.fileno())
            yield lambda: temporary.replace(self.directory / f'{identifier}.json')
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)

    def send_verification(self, email, token):
        self.send_action(email, token, 'verify', uuid4())


class SyntheticAsrPeer(FakeTransport):
    """Respond to the established offline wire protocol, one peer per stream."""

    # A real provider keeps sending partial results while audio arrives. The adapter treats
    # 15 seconds without an inbound event as a lost connection, so the peer does the same
    # every 3 seconds of audio (well under the wire event limit for a 20-second window).
    PROGRESS_SAMPLES = 3 * 16000

    def __init__(self, stream):
        super().__init__()
        self.task_id = str(stream['provider_task_id'])
        self.request_id = 'synthetic-' + self.task_id
        self.samples = 0
        self.reported = 0

    def event(self, name, **payload):
        self.feed_json({'header': {'event': name, 'task_id': self.task_id}, 'payload': payload})

    def sentence(self, *, final):
        self.event('result-generated', output=dict(request_id=self.request_id, sentence=dict(
            sentence_id=1, begin_time=0, end_time=self.samples // 16 if final else None,
            sentence_end=final, text='合成课堂字幕。' if final else '合成课堂')))

    async def send_binary(self, frame):
        await super().send_binary(frame)
        first = self.samples == 0
        self.samples += len(frame) // 2
        if first or self.samples - self.reported >= self.PROGRESS_SAMPLES:
            self.reported = self.samples
            self.sentence(final=False)

    async def send_json(self, message, *, on_dispatched=None):
        await super().send_json(message, on_dispatched=on_dispatched)
        if message['header']['action'] == 'run-task':
            self.event('task-started')
        else:
            if self.samples >= 16:
                self.sentence(final=True)
            self.event('task-finished', usage={'input_tokens': 8, 'output_tokens': 3, 'total_tokens': 11})
