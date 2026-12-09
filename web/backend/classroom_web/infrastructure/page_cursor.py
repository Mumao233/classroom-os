"""Signed keyset positions scoped to an owner and normalized operation parameters."""
import base64
import hashlib
import hmac
import json

from ..domain.auth import AuthRejected


class PageCursor:
    def __init__(self, tx):
        self.owner = tx.catalog.owner_id
        self.secret = tx.events.secret

    def _signature(self, scope, anchor):
        if self.secret is None:
            raise AuthRejected('SERVICE_DISABLED', 503)
        binding = json.dumps([str(self.owner), scope], ensure_ascii=True, separators=(',', ':')).encode()
        return hmac.digest(self.secret, b'pr11c-page-v1\0' + binding + b'\0' + anchor, hashlib.sha256)

    def encode(self, scope, *anchor):
        payload = '|'.join(str(part) for part in anchor).encode('ascii')
        return base64.urlsafe_b64encode(payload + self._signature(scope, payload)).decode('ascii').rstrip('=')

    def decode(self, cursor, scope):
        try:
            if not isinstance(cursor, str) or not 1 <= len(cursor) <= 512:
                raise ValueError()
            raw = base64.b64decode(cursor + '=' * (-len(cursor) % 4), altchars=b'-_', validate=True)
            payload, signature = raw[:-32], raw[-32:]
            canonical = base64.urlsafe_b64encode(raw).decode('ascii').rstrip('=')
            if cursor != canonical or not hmac.compare_digest(signature, self._signature(scope, payload)):
                raise ValueError()
            return payload.decode('ascii').split('|')
        except (ValueError, UnicodeError):
            raise AuthRejected('VALIDATION_FAILED', 422) from None
