from unittest.mock import Mock
from uuid import uuid4

import pytest
from botocore.exceptions import ClientError, ConnectTimeoutError, EndpointConnectionError, ReadTimeoutError
from botocore.parsers import ResponseParserError

from classroom_web.domain.deletion import DeletionIntent, LedgerAppendUncertain, LedgerUnavailable
from classroom_web.infrastructure.deletion_ledger import S3DeletionLedger


def s3_error(status, code):
    metadata = {'HTTPStatusCode': status} if status is not None else {}
    detail = {'Code': code} if code is not None else {}
    return ClientError({'ResponseMetadata': metadata, 'Error': detail}, 'PutObject')


@pytest.fixture
def ledger(monkeypatch):
    store = Mock()
    monkeypatch.setattr('classroom_web.infrastructure.deletion_ledger.boto3.client', lambda *args, **kwargs: store)
    monkeypatch.setattr(S3DeletionLedger, '_verify_private', lambda self: None)
    monkeypatch.setattr(S3DeletionLedger, '_verify_conditional_writes', lambda self: None)
    store.get_object.side_effect = s3_error(404, 'NoSuchKey')
    store.list_objects_v2.return_value = {}
    return S3DeletionLedger(endpoint='https://synthetic.invalid', bucket='synthetic-ledger', region='us-east-1',
                            access_key='synthetic', secret_key='synthetic')


@pytest.mark.parametrize(('error', 'expected'), [
    (s3_error(400, 'InvalidDigest'), LedgerUnavailable),
    (s3_error(405, 'MethodNotAllowed'), LedgerUnavailable),
    (s3_error(409, 'ConditionalRequestConflict'), LedgerUnavailable),
    (EndpointConnectionError(endpoint_url='https://synthetic.invalid'), LedgerUnavailable),
    (ConnectTimeoutError(endpoint_url='https://synthetic.invalid'), LedgerUnavailable),
    (s3_error(408, 'RequestTimeout'), LedgerAppendUncertain),
    (s3_error(429, 'TooManyRequests'), LedgerAppendUncertain),
    (s3_error(500, 'InternalError'), LedgerAppendUncertain),
    (s3_error(503, 'SlowDown'), LedgerAppendUncertain),
    (s3_error(None, 'InvalidDigest'), LedgerAppendUncertain),
    (s3_error(400, None), LedgerAppendUncertain),
    (s3_error(400, '400'), LedgerAppendUncertain),
    (ResponseParserError('malformed XML'), LedgerAppendUncertain),
    (ReadTimeoutError(endpoint_url='https://synthetic.invalid'), LedgerAppendUncertain),
])
def test_conditional_put_failure(ledger, error, expected):
    owner = uuid4()
    ledger.client.put_object.side_effect = error
    with pytest.raises(expected) as caught:
        ledger.append(DeletionIntent.for_scope(owner, 'account', owner))
    # LedgerAppendUncertain is a subclass of LedgerUnavailable with different account semantics.
    assert type(caught.value) is expected
    ledger.client.put_object.assert_called_once()


@pytest.mark.parametrize('read_method', ['get_object', 'list_objects_v2'])
@pytest.mark.parametrize(('after_put', 'expected'), [(False, LedgerUnavailable), (True, LedgerAppendUncertain)])
def test_chain_read_parse_failure(ledger, read_method, after_put, expected):
    owner = uuid4()
    read = getattr(ledger.client, read_method)
    malformed_reply = Mock(side_effect=ResponseParserError('malformed read response'))

    def successful_put(**kwargs):
        read.side_effect = malformed_reply
        return {}

    if after_put:
        ledger.client.put_object.side_effect = successful_put
    else:
        read.side_effect = malformed_reply
    with pytest.raises(expected) as caught:
        ledger.append(DeletionIntent.for_scope(owner, 'account', owner))
    assert type(caught.value) is expected
    malformed_reply.assert_called_once()
    assert ledger.client.put_object.call_count == int(after_put)
