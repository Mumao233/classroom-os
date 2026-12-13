"""Fixed labels shared by the synthetic HTTPS process and its VMware controller."""
from collections import deque
import re
import time


_STAGES = ('websocket', 'capture_websocket', 'asr_worker', 'filetrans_worker')
_CODES = ('UNAUTHENTICATED', 'FORBIDDEN', 'RATE_LIMITED', 'SERVICE_DISABLED', 'STALE_FENCE',
          'STORAGE_UNAVAILABLE', 'RESULT_UNKNOWN', 'VALIDATION_FAILED', 'CAPACITY_EXCEEDED',
          'IDEMPOTENCY_MISMATCH', 'NOT_FOUND', 'GONE', 'LEASE_CONFLICT')


class GuestErrors(deque):
    """Keep the bounded shutdown report. Timestamp a rejection when it happens."""
    def append(self, error):
        if error.get('kind') == 'AuthRejected':
            error = dict(error, observed_ns=time.time_ns())
        super().append(error)


def _labels(stage, code):
    return (stage if stage in _STAGES else 'unknown', code if code in _CODES else 'OTHER')


def format_request_error(error):
    places = ' '.join(f"{frame['function']}:{frame['line']}" for frame in error.get('frames', ()))
    line = f"INT-3 HTTPS request failed ({error['kind']}) {places}".rstrip()
    if error['kind'] == 'AuthRejected' and type(error.get('observed_ns')) is int:
        stage, code = _labels(error.get('stage'), error.get('code'))
        line += f" rejection={stage},{code},{error['observed_ns']}"
    return line


def parse_request_error(line):
    match = re.fullmatch(r'INT-3 HTTPS request failed \(([A-Za-z_][A-Za-z0-9_]*)\)((?: [A-Za-z_<>]'
                         r'[A-Za-z0-9_<>]*:[0-9]+)*)(?: rejection=(.*))?', line)
    if not match:
        return None
    fields = dict(kind=match[1], frames=match[2].split())
    # Unknown or malformed details must neither leak nor suppress a request error.
    if match[1] == 'AuthRejected':
        details = re.fullmatch(r'([a-z_]+),([A-Z_]+),([0-9]{19})', match[3] or '')
        if details:
            stage, code = _labels(details[1], details[2])
            fields.update(stage=stage, code=code, observed_ns=int(details[3]))
    return fields
