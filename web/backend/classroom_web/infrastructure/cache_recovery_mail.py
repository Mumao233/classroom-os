"""Encrypted recovery digests for the private synthetic mailbox."""
import base64
import json
import secrets
from datetime import datetime
from uuid import UUID

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from ..domain.identity import normalize_email


CACHE_DIGEST_CALLS = ('claim_cache_digest', 'seal_cache_digest', 'read_cache_digest', 'finish_cache_digest')


def digest_body(value):
    if not isinstance(value, dict) or set(value) != {'email', 'count', 'earliest_deadline'}:
        raise ValueError('invalid recovery digest fields')
    recipient = normalize_email(value['email'])
    if not recipient.endswith('.test') or type(value['count']) is not int or value['count'] < 1:
        raise ValueError('invalid synthetic recovery digest')
    deadline = datetime.fromisoformat(value['earliest_deadline'].replace('Z', '+00:00'))
    if deadline.tzinfo is None:
        raise ValueError('recovery deadline needs an offset')
    return dict(email=recipient, count=value['count'], earliest_deadline=value['earliest_deadline'])


class CacheDigestCipher:
    def __init__(self, key):
        if not isinstance(key, bytes) or len(key) != 32:
            raise ValueError('independent mail encryption key required')
        self.cipher = AESGCM(key)

    @staticmethod
    def _aad(identifier):
        return b'ClassroomOS.CacheDigest.v1:' + UUID(str(identifier)).bytes

    def seal(self, identifier, value):
        nonce = secrets.token_bytes(12)
        body = json.dumps(digest_body(value), ensure_ascii=True, separators=(',', ':')).encode('ascii')
        sealed = self.cipher.encrypt(nonce, body, self._aad(identifier))
        return base64.b64encode(nonce + sealed).decode('ascii')

    def open(self, identifier, envelope):
        raw = base64.b64decode(envelope, validate=True)
        body = self.cipher.decrypt(raw[:12], raw[12:], self._aad(identifier))
        return digest_body(json.loads(body))


class CacheDigestDispatcher:
    def __init__(self, repository, cipher, mailbox):
        self.repository = repository
        self.cipher = cipher
        self.mailbox = mailbox

    def dispatch_once(self):
        result = dict(claimed=0, sent=0, discarded=0, failed=0)
        for _ in range(32):
            job = self.repository.call('claim_cache_digest', {})
            if job is None:
                break
            result['claimed'] += 1
            if job.get('discarded'):
                result['discarded'] += 1
                continue
            fence = dict(id=job['id'], lease_id=job['lease_id'])
            try:
                envelope = self.cipher.seal(job['id'], job['body'])
                if not self.repository.call('seal_cache_digest', {**fence, 'envelope': envelope}):
                    result['failed'] += 1
                    continue
                # The durable spool is encrypted. Revalidate the recipient and
                # remaining keys after sealing and before synthetic delivery.
                # Stage and fsync outside PostgreSQL. Only the final rename is
                # ordered against account erasure, using a mail-row lock.
                with self.mailbox.prepare_digest(identifier=job['id'], **job['body']) as publish:
                    with self.repository.transaction() as call:
                        delivery = call('read_cache_digest', fence)
                        status = 'discarded'
                        if delivery is not None:
                            value = self.cipher.open(job['id'], delivery['envelope'])
                            if value == delivery['body'] == job['body']:
                                publish()
                                status = 'sent'
                            else:
                                status = 'changed'
                        finished = call('finish_cache_digest', {**fence, 'result': status})
                    if not finished:
                        result['failed'] += 1
                    elif status != 'changed':
                        result[status] += 1
            except Exception:
                # A failed lease becomes eligible again after 30 seconds. No
                # recipient, envelope, or exception payload belongs in logs.
                result['failed'] += 1
        return result
