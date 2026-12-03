"""Guest pytest reporter. Export only test method names, phases, outcomes, failed lines and counts."""
from collections import Counter
import json
import os
from pathlib import Path
import re

import pytest

_tests = []


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(call):
    report = (yield).get_result()
    if call.excinfo is not None and report.outcome == 'failed':
        # Where the test was and the class of the exception, and nothing either held.
        # The exception itself may come from a library, so every frame of the test file counts.
        lines = [entry.lineno + 1 for entry in call.excinfo.traceback
                 if Path(str(entry.path)).name == 'test_int3_composition.py']
        report.int3_failure = dict(lines=lines, error=call.excinfo.type.__name__)


def pytest_runtest_logreport(report):
    # Parametrization and exception text can contain credentials, omit both.
    name = report.nodeid.partition('[')[0].rsplit('::', 1)[-1]
    if not re.fullmatch(r'test_[a-zA-Z0-9_]+', name):
        name = 'test'
    if report.when == 'call' or report.outcome != 'passed':
        item = dict(name=name,phase=report.when,outcome=report.outcome)
        item.update(getattr(report, 'int3_failure', {}))
        _tests.append(item)


def pytest_sessionfinish(session, exitstatus):
    counts = dict(Counter(item['outcome'] for item in _tests))
    passed = bool(counts.get('passed')) and not any(x['outcome'] != 'passed' for x in _tests)
    if not passed and exitstatus == 0:
        session.exitstatus = 1
    report = dict(exit_code=int(session.exitstatus), collected=session.testscollected, counts=counts, tests=_tests)
    path = Path(os.environ['INT3_EVIDENCE_DIR'])/'composition.json'
    path.write_text(json.dumps(report,indent=2)+'\n',encoding='utf8')
