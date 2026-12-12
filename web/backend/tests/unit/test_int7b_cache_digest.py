import base64
import json
import secrets
from uuid import uuid4

import pytest
from cryptography.exceptions import InvalidTag

from classroom_web.infrastructure.cache_recovery_mail import CacheDigestCipher
from classroom_web.infrastructure.synthetic_delivery import SyntheticMailbox


def test_digest_is_ciphertext_bound_to_delivery_and_contains_only_summary(tmp_path):
    identifier = uuid4()
    cipher = CacheDigestCipher(secrets.token_bytes(32))
    value = dict(email='student@example.test', count=3, earliest_deadline='2027-06-01T11:45:00.000000Z')
    envelope = cipher.seal(identifier, value)
    assert value['email'].encode() not in base64.b64decode(envelope)
    assert cipher.open(identifier, envelope) == value
    with pytest.raises(InvalidTag):
        cipher.open(uuid4(), envelope)
    mailbox = SyntheticMailbox(tmp_path, 'https://testserver')
    for _ in range(2):  # replay after a lost database acknowledgement
        with mailbox.prepare_digest(identifier=identifier, **value) as publish:
            publish()
    delivery, = tmp_path.glob('*.json')
    assert json.loads(delivery.read_bytes()) == {
        'email': 'student@example.test', 'purpose': 'cache_recovery',
        'body': {'count': 3, 'earliest_deadline': '2027-06-01T11:45:00.000000Z'},
    }


@pytest.mark.parametrize('extra', [
    {'email': 'student@example.com'}, {'count': 0}, {'count': True}, {'earliest_deadline': '2027-06-01'},
    {'device_name': 'synthetic laptop'}, {'title': 'synthetic draft'}, {'content': 'synthetic note'},
])
def test_digest_rejects_private_fields_and_non_synthetic_recipients(extra):
    cipher = CacheDigestCipher(secrets.token_bytes(32))
    value = dict(email='student@example.test', count=1, earliest_deadline='2027-06-01T00:00:00Z')
    with pytest.raises(ValueError):
        cipher.seal(uuid4(), {**value, **extra})
