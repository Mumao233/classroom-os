from secrets import compare_digest, token_bytes
from uuid import uuid4

import pytest

from classroom_web.infrastructure.cache_key_crypto import CacheKeyCrypto


def test_rewrap_verifies_both_envelopes_before_replacement(monkeypatch):
    old, new = token_bytes(32), token_bytes(32)
    legacy = CacheKeyCrypto({'old': old}, active_version='old')
    ring = CacheKeyCrypto({'old': old, 'new': new}, active_version='new')
    metadata = dict(id=uuid4(), owner_id=uuid4(), device_id=uuid4(), purpose='draft',
                    class_session_id=None, key_version=1)
    row = {**metadata, **legacy.create(metadata)}
    replacement = ring.verified_rewrap(row)
    assert replacement['kek_version'] == 'new' and row['kek_version'] == 'old'
    assert compare_digest(legacy.unwrap(row), ring.unwrap({**row, **replacement}))

    # The replacement authenticates under the right KEK and AAD but carries
    # a different DEK. Successful decryption alone cannot qualify it for CAS.
    wrap = ring.wrap
    monkeypatch.setattr(ring, 'wrap', lambda row, _dek: wrap(row, token_bytes(32)))
    with pytest.raises(ValueError, match='verification failed'):
        ring.verified_rewrap(row)
