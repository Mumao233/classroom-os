"""Full deployed configuration and HTTPS security regressions, run by the VMware guest."""
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, nullcontext
from dataclasses import replace
import json
import os
from pathlib import Path
import ssl
from threading import Barrier
import time
from types import SimpleNamespace
from uuid import UUID, uuid4

import httpx
import pyotp
import pytest

from classroom_web.domain.data import OwnerContext
from classroom_web.domain.portable import PackageLimits
from classroom_web.entrypoints.http import PREFIX
from classroom_web.entrypoints.runtime_config import ConfigurationError, RuntimeConfig
from classroom_web.entrypoints.runtime_http import build_app, deployment_meta
from classroom_web.entrypoints.runtime_services import check_database_settings
from classroom_web.entrypoints.runtime_static import FrontendFiles
from classroom_web.infrastructure.database import Database
from classroom_web.infrastructure.qa_repository import PgQaRepository


# Exact operation IDs, never a path prefix: PATCH and GET can have different owners.
PENDING = {
    'D4': {'listSecurityEvents', 'correctTranscript', 'adoptTranscriptCorrection', 'setAutomaticExplanation'},
    'INT-7': {'trustDevice', 'previewAccountDeletion', 'deleteAccount'},
}


@pytest.fixture(scope='module')
def runtime():
    return RuntimeConfig.load(Path(os.environ['INT3_RUNTIME_CONFIG']))


@pytest.fixture(scope='module')
def admin(runtime):
    """One signed-in administrator: a time-based code is accepted once, so a second sign-in would have to wait."""
    accounts = json.loads(Path(os.environ['INT3_ACCOUNTS_FILE']).read_text(encoding='utf8'))
    tls = ssl.create_default_context(cafile=os.environ['INT3_TEST_CA'])
    with httpx.Client(base_url=runtime.origin, verify=tls, trust_env=False, timeout=15) as client:
        sign_in(client, runtime.origin, accounts['admin'])
        yield client


@pytest.mark.parametrize(('off', 'asr', 'ai'), [
    ((), True, True), (('billing',), False, False), (('asr_streaming',), True, True),
    (('asr_streaming', 'asr_filetrans'), False, True), (('ai_interaction', 'ai_summary'), True, False)])
def test_meta_offers_only_what_the_operator_allows_now(runtime, off, asr, ai):
    flags = {name: name not in off for name in
             ('registration', 'billing', 'asr_streaming', 'asr_filetrans', 'ai_interaction', 'ai_summary')}
    replies = iter(['synthetic', {'flags': flags}])
    connection = SimpleNamespace(scalar=lambda statement: next(replies))
    shared = SimpleNamespace(database=SimpleNamespace(_runtime_connection=lambda: nullcontext(connection)),
                             media=SimpleNamespace(policy=SimpleNamespace(max_bytes=1)))
    features = deployment_meta(runtime, shared)()['features']
    assert (features['asr'], features['ai']) == (asr, ai)


def test_a_configured_consent_text_must_be_the_one_the_database_shows(runtime):
    database = Database(runtime.database['runtime'])
    try:
        check_database_settings(runtime, database)
        other = dict(runtime.capture_consents, asr=dict(runtime.capture_consents['asr'], text='another text'))
        with pytest.raises(ConfigurationError, match='capture_consents.asr.text'):
            check_database_settings(replace(runtime, capture_consents=other), database)
    finally:
        database.dispose()


@pytest.mark.parametrize('module', ['/src/main.tsx', '/assets/index-Abcd0123.js'])
def test_frontend_rejects_source_tree_and_incomplete_build(tmp_path, module):
    (tmp_path / 'index.html').write_text(
        f'<meta name="classroom-build" content="synthetic"><script type="module" src="{module}"></script>',
        encoding='utf8')
    with pytest.raises(ConfigurationError, match='paths.frontend'):
        FrontendFiles(tmp_path, 'synthetic')


@pytest.mark.parametrize(('change', 'field'), [
    ('missing_role', 'database.scheduler'), ('same_login', 'database.'),
    ('store_collision', 'ledger.endpoint'), ('missing_secret', 'keys.cursor'),
    ('changed_consent', 'capture_consents.asr.version'), ('features', 'features.sync'),
    ('environment', 'environment'), ('origin', 'origin'),
])
def test_inconsistent_config_reports_the_field_without_opening_services(change, field, tmp_path, monkeypatch):
    original = Path(os.environ['INT3_RUNTIME_CONFIG'])
    config = json.loads(original.read_text(encoding='utf8'))
    for group in ('database', 'keys', 'media', 'ledger'):
        for ref in config[group].values():
            if isinstance(ref, dict) and 'file' in ref:
                ref['file'] = str(original.parent / ref['file'])
    for key, value in config['paths'].items():
        config['paths'][key] = str(original.parent / value)
    if change == 'missing_role':
        del config['database']['scheduler']
    elif change == 'same_login':
        config['database']['identity'] = config['database']['runtime']
    elif change == 'store_collision':
        config['ledger']['endpoint'] = config['media']['endpoint']
    elif change == 'missing_secret':
        config['keys']['cursor'] = {'env': 'INT3_ABSENT_TEST_VALUE'}
        monkeypatch.delenv('INT3_ABSENT_TEST_VALUE', raising=False)
    elif change == 'changed_consent':
        config['capture_consents']['asr']['text'] += ' changed'
    elif change == 'features':
        config['features']['review'] = False
    elif change == 'environment':
        config['environment'] = 'production'
    elif change == 'origin':
        monkeypatch.setenv('INT3_ORIGIN', 'http://127.0.0.1:1234')
    path = tmp_path / 'test-config.json'
    path.write_text(json.dumps(config), encoding='utf8')
    with pytest.raises(ConfigurationError) as exc:
        RuntimeConfig.load(path)
    assert field in str(exc.value)


def test_every_formal_operation_is_mounted_once_or_explicitly_pending(runtime):
    # Compare against the repository contract, independently of the configured file.
    contract_path = Path(__file__).resolve().parents[4] / 'docs/web-alpha/architecture/contracts/openapi.json'
    contract = json.loads(contract_path.read_text(encoding='utf8'))
    assert contract == json.loads(runtime.contract.read_text(encoding='utf8'))
    operations = {(method.upper(), PREFIX + path): op for path, methods in contract['paths'].items()
                  for method, op in methods.items() if 'operationId' in op}
    assert {op['operationId'] for op in operations.values() if op.get('x-alpha-enabled') is False} == PENDING['D4']
    omitted = set.union(*PENDING.values())
    assert omitted <= {op['operationId'] for op in operations.values()}
    with ExitStack() as resources:
        app = build_app(runtime, resources)
        actual = Counter((method, route.path, route.operation_id) for route in app.routes
                         for method in getattr(route, 'methods', ()) if (method, route.path) in operations)
    expected = Counter((method, path, op['operationId']) for (method, path), op in operations.items()
                       if op['operationId'] not in omitted)
    assert actual == expected


def headers(origin, csrf, key=None):
    return {'Origin': origin, 'Sec-Fetch-Site': 'same-origin', 'X-CSRF-Token': csrf,
            'Idempotency-Key': str(key or uuid4())}


def sign_in(client, origin, account):
    csrf = client.get(PREFIX + '/auth/csrf').json()['csrf_token']
    response = client.post(PREFIX + '/auth/login', headers=headers(origin, csrf),
                           json=dict(email=account['email'], password=account['password'],
                                     remember_me=False, device_name='INT3 composition'))
    assert response.status_code == 200
    value = response.json()
    if value['state'] == 'mfa_required':
        response = client.post(PREFIX + '/auth/login/mfa', headers=headers(origin, csrf),
                               json=dict(factor_type='totp', challenge_id=value['challenge_id'],
                                         code=pyotp.TOTP(account['totp_seed']).now()))
        assert response.status_code == 200
        value = response.json()
    assert value['state'] == 'authenticated'
    return value['csrf_token']


def generate(client, origin, csrf, classroom, **request):
    reply = client.post(PREFIX + f'/class-sessions/{classroom}/generation-plans',
                        json=dict(scope='all', seen_sources=[], include_images=False,
                                  accept_partial_scope=True, **request), headers=headers(origin, csrf))
    assert reply.status_code == 201
    plan = reply.json()
    confirmed = dict(plan_sha256=plan['plan_sha256'], confirmed_destination_revision=plan['destination']['configuration_revision'],
                     confirm_send=True, confirm_images=False, confirm_original_snapshot=False, confirm_partial_scope=True)
    reply = client.post(PREFIX + f"/generation-plans/{plan['id']}/execute", json=confirmed, headers=headers(origin, csrf))
    assert reply.status_code == 202
    task_url = PREFIX + '/tasks/' + reply.json()['id']
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        reply = client.get(task_url)
        assert reply.status_code == 200
        task = reply.json()
        if task['state'] == 'succeeded':
            return task['result_id']
        assert task['state'] not in ('failed', 'unknown', 'cancelled'), (task['state'], task['error_code'])
        time.sleep(0.3)
    pytest.fail('synthetic generation worker did not publish before the deadline')


def test_catalog_and_classroom_routes_serve_the_deployed_configuration(runtime, admin):
    accounts = json.loads(Path(os.environ['INT3_ACCOUNTS_FILE']).read_text(encoding='utf8'))
    tls = ssl.create_default_context(cafile=os.environ['INT3_TEST_CA'])
    marker = 'INT3 ' + uuid4().hex
    with httpx.Client(base_url=runtime.origin, verify=tls, trust_env=False, timeout=15) as student:
        meta = student.get(PREFIX + '/meta').json()
        assert meta['schema_revision'] == '0022_deletion_admission'
        assert meta['minimum_client_build'] == runtime.minimum_client_build
        assert meta['features'] == dict(registration=True, asr=True, ai=True, persistent_recovery=False, trusted_cache=False)
        assert meta['limits'] == dict(max_upload_bytes=16_000_000, max_archive_entries=PackageLimits().files, max_audio_chunk_bytes=32_000,
                                      capture_lease_seconds=30, heartbeat_seconds=None)
        assert meta['capture_consents'] == {kind: dict(version=value['version'], text=value['text'])
                                            for kind, value in runtime.capture_consents.items()}
        csrf = sign_in(student, runtime.origin, accounts['student'])

        def create(path, **body):
            reply = student.post(PREFIX + path, json=body, headers=headers(runtime.origin, csrf))
            assert reply.status_code == 201, (path, reply.status_code)
            return reply.json()

        assert student.get(PREFIX + '/me').json()['email'] == accounts['student']['email']
        semester = create('/semesters', name=marker)
        course = create('/courses', semester_id=semester['id'], name=marker)
        classroom = create('/class-sessions', course_id=course['id'], title=marker)
        listed = student.get(PREFIX + '/class-sessions', params=dict(course_id=course['id'])).json()['items']
        assert [item['id'] for item in listed] == [classroom['id']]
        assert student.get(PREFIX + f"/class-sessions/{classroom['id']}/slides").json()['items'] == []
        assert student.get(PREFIX + '/tasks', params=dict(class_session_id=classroom['id'])).json()['items'] == []
        assert student.get(PREFIX + '/admin/health').status_code == 403
        assert admin.get(PREFIX + '/admin/health').status_code == 200
        assert admin.get(PREFIX + '/admin/audit').status_code == 200
        assert admin.get(PREFIX + '/class-sessions/' + classroom['id']).status_code == 404


def test_two_sessions_cas_replay_cursor_and_revoked_review_over_https(runtime, admin):
    accounts = json.loads(Path(os.environ['INT3_ACCOUNTS_FILE']).read_text(encoding='utf8'))
    tls = ssl.create_default_context(cafile=os.environ['INT3_TEST_CA'])
    marker = 'INT3' + uuid4().hex
    # The transcript source has no public write, so the classroom is arranged with the owner-scoped repositories.
    with ExitStack() as stack:
        db = Database(runtime.database['runtime'])
        stack.callback(db.dispose)
        with db.transaction(OwnerContext(UUID(accounts['student']['id']))) as tx:
            classroom = tx.catalog.create_class_session(UUID(accounts['course_id']), marker).id
            PgQaRepository(tx).add_source(classroom, kind='transcript_segment', object_id=uuid4(),
                                         text='Synthetic lesson on momentum.', start_ms=1000, end_ms=3000)
        student = stack.enter_context(httpx.Client(base_url=runtime.origin, verify=tls, trust_env=False, timeout=15))
        outsider = admin
        csrf = sign_in(student, runtime.origin, accounts['student'])
        path = PREFIX + '/review-documents'
        body = dict(class_session_id=str(classroom), title=marker, draft_id=str(uuid4()), body_markdown=marker)
        initial = headers(runtime.origin, csrf)
        created = student.post(path, json=body, headers=initial)
        assert created.status_code == 201
        doc = created.json()
        assert student.post(path, json=body, headers=initial).json() == doc
        assert student.post(path, json=dict(body, title='different'), headers=initial).status_code == 409
        detail = path + '/' + doc['id']
        assert outsider.get(detail).status_code == 404
        race = Barrier(2)

        def edit(title):
            race.wait(timeout=10)
            return student.patch(detail, json=dict(base_revision=doc['revision'], title=title),
                                 headers=headers(runtime.origin, csrf)).status_code

        with ThreadPoolExecutor(max_workers=2) as pool:
            assert sorted(pool.map(edit, [marker + ' A', marker + ' B'])) == [200, 409]
        assert student.get(detail).json()['revision'] == doc['revision'] + 1

        question = generate(student, runtime.origin, csrf, classroom, kind='ai_question', question='Explain momentum.')
        assert student.get(PREFIX + '/questions/' + question).json()['answer_markdown']
        summary = generate(student, runtime.origin, csrf, classroom, kind='review_summary', granularity='standard',
                           english_answer=False, card_types=['concept'])
        summary_path = path + '/' + summary
        candidate = student.get(summary_path).json()
        assert candidate['adopted_revision_id'] is None
        revision, = candidate['candidate_revision_ids']
        adopted = student.post(summary_path + '/adopt', headers=headers(runtime.origin, csrf),
                               json=dict(revision_id=revision, base_revision=candidate['revision']))
        assert adopted.status_code == 200 and adopted.json()['adopted_revision_id'] == revision

        # This classroom and its personal note match. The second account has neither.
        search = PREFIX + '/search'
        query = dict(q=marker, limit=1)
        first = student.get(search, params=query).json()
        assert len(first['items']) == 1 and first['next_cursor']
        page2 = dict(query, cursor=first['next_cursor'])
        second = student.get(search, params=page2).json()
        assert second['items'][0]['object_id'] != first['items'][0]['object_id']
        assert outsider.get(search, params=query).json()['items'] == []
        assert outsider.get(search, params=page2).status_code == 422

        target = PREFIX + f'/class-sessions/{classroom}'
        preview = student.get(target + '/deletion-preview').json()
        deletion = student.post(target + '/delete', headers=headers(runtime.origin, csrf),
                                json=dict(confirmation_token=preview['confirmation_token'], base_revision=preview['revision']))
        assert deletion.status_code == 202
        assert student.get(detail).status_code == 404
        assert student.post(path, json=body, headers=initial).status_code in (404, 410)
        assert student.get(search, params=page2).json()['items'] == []
