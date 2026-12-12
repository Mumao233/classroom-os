"""Formal HTTP contract checks for QA, review and the retained billing composition."""
from copy import deepcopy
import importlib.util
import json
from pathlib import Path

from jsonschema import Draft202012Validator, FormatChecker
import pytest


ROOT = Path(__file__).resolve().parents[4]
CONTRACTS = ROOT / 'docs/web-alpha/architecture/contracts'
CHECK_SPEC = importlib.util.spec_from_file_location('pr07b_contract_checks', ROOT / 'tools/pr07b/check_contract.py')
CHECKS = importlib.util.module_from_spec(CHECK_SPEC)
CHECK_SPEC.loader.exec_module(CHECKS)
BASE = json.loads((CONTRACTS / 'openapi.json').read_text(encoding='utf-8'))
EXAMPLES = json.loads((CONTRACTS / 'examples.json').read_text(encoding='utf-8'))
FIXTURES = [case for case in EXAMPLES['cases'] if case['schema_file'] == 'openapi.json']


@pytest.fixture(scope='module', params=['formal', 'billing'])
def api(request):
    if request.param == 'formal':
        return BASE
    # PR-11a still has an isolated integration overlay on the current public API.
    original = deepcopy(BASE)
    contract = CHECKS.load_builder(ROOT / 'tools/pr11a/contract_candidate.py')(BASE)
    assert BASE == original
    return contract


def validator(api, name):
    return Draft202012Validator({'$ref': '#/components/schemas/' + name,
        'components': api['components']}, format_checker=FormatChecker())


@pytest.mark.parametrize('case', FIXTURES, ids=[case['name'] for case in FIXTURES])
def test_positive_and_negative_http_fixtures(api, case):
    result = CHECKS.fixture_result(api, case)
    assert result['passed'], result


def test_formal_and_billing_compositions_pass_all_contract_checks():
    report = CHECKS.validate_contract(ROOT)
    assert report['passed'], report
    assert [item['name'] for item in report['compositions']] == ['formal', 'billing']
    assert all(len(item['fixtures']) == len(FIXTURES) for item in report['compositions'])


def test_only_d4_operations_are_disabled_for_alpha(api):
    operations = [op for path in api['paths'].values() for op in path.values()
                  if isinstance(op, dict) and 'operationId' in op]
    assert {op['operationId'] for op in operations if op.get('x-alpha-enabled') is False} == {
        'listSecurityEvents', 'correctTranscript', 'adoptTranscriptCorrection', 'setAutomaticExplanation'}
    assert all(type(op.get('x-alpha-enabled', True)) is bool for op in operations)
    question = api['paths']['/questions/{question_id}']['get']
    assert question['operationId'] == 'getQuestion'
    assert question.get('x-alpha-enabled', True) is True


@pytest.mark.parametrize('state', ['queued', 'running', 'failed', 'unknown', 'cancel_requested', 'cancelled'])
def test_only_published_questions_carry_answer_or_citations(api, state):
    question = deepcopy(next(case['value'] for case in FIXTURES if case['name'] == 'failed_question_without_content'))
    question['state'] = state
    check = validator(api, 'Question')
    assert check.is_valid(question)
    assert not check.is_valid({**question, 'answer_markdown': 'unpublished'})
    assert not check.is_valid({**question, 'cited_source_ids': ['S1']})


@pytest.mark.parametrize('old_version', ['0.2.0', '0.2.1', '0.3.0', '0.3.1', '0.4.0', '0.5.0', '0.6.0'])
def test_non_current_versions_are_rejected_by_http(old_version):
    from classroom_web.entrypoints.http import create_app

    old = {**BASE, 'info': {**BASE['info'], 'version': old_version}}
    with pytest.raises(ValueError, match=r'approved HTTP contract 0\.7\.0 required'):
        create_app(auth=None, contract=old, origin='https://testserver')


def test_batch_extension_is_optional_and_personal_save_contract_is_preserved(api):
    schemas = api['components']['schemas']
    assert 'batch_tasks' not in schemas['Task']['required']
    for name in ('PersonalRevisionWrite', 'ReviewDocumentCreate', 'AdoptRequest', 'ReviewDocument'):
        assert schemas[name] == BASE['components']['schemas'][name]
    assert set(schemas['PersonalRevisionWrite']['required']) == {
        'base_revision', 'base_content_revision_id', 'draft_id', 'body_markdown', 'personal_note'}
    assert set(schemas['ReviewDocumentCreate']['required']) == {'class_session_id', 'title', 'body_markdown', 'draft_id'}
    assert set(schemas['AdoptRequest']['required']) == {'base_revision', 'revision_id'}
    assert {'adopted_revision_id', 'latest_personal_revision_id', 'candidate_revision_ids'} <= set(
        schemas['ReviewDocument']['required'])
    legacy = next(case['value'] for case in FIXTURES if case['name'] == 'legacy_qa_task_without_batch_tasks')
    assert 'batch_tasks' not in legacy and validator(api, 'Task').is_valid(legacy)


def test_generation_task_pointer_is_optional_nullable(api):
    revision = api['components']['schemas']['ReviewRevision']
    assert 'generation_task_id' not in revision['required']
    assert revision['properties']['generation_task_id']['anyOf'] == [
        {'type': 'string', 'format': 'uuid'}, {'type': 'null'}]
    legacy = next(case['value'] for case in FIXTURES if case['name'] == 'ai_candidate_revision')
    assert 'generation_task_id' not in legacy
    assert validator(api, 'ReviewRevision').is_valid(legacy)


def test_manifest_request_requires_epoch_but_listing_accepts_pagination(api):
    path = '/class-sessions/{class_session_id}/audio-manifest'
    for route in (path, path + 's'):
        assert api['paths'][route] == BASE['paths'][route]
    params = {p['name']: p for p in api['paths'][path]['get']['parameters']}
    assert params['capture_epoch_id']['required'] and params['capture_epoch_id']['schema']['format'] == 'uuid'
    list_params = {p['name']: p for p in api['paths'][path + 's']['get']['parameters']}
    assert list_params['cursor']['schema']['minLength'] == 1
    assert list_params['limit']['schema'] == {'type': 'integer', 'minimum': 1, 'maximum': 100, 'default': 20}


def test_recording_export_is_an_epoch_specific_no_store_read(api):
    path = '/class-sessions/{class_session_id}/capture/recording-export'
    assert set(api['paths'][path]) == {'get'}
    check = api['paths'][path]['get']
    assert check['operationId'] == 'checkRecordingExport' and 'requestBody' not in check
    assert check['parameters'] == BASE['paths']['/class-sessions/{class_session_id}/audio-manifest']['get']['parameters']
    assert all(response['headers']['Cache-Control']['schema']['const'] == 'no-store'
               for response in check['responses'].values())
    schema = api['components']['schemas']['RecordingExportCheck']
    assert set(schema['properties']) == set(schema['required']) == {
        'class_session_id', 'capture_epoch_id', 'recording_destroy_at'}
    assert schema['additionalProperties'] is False


@pytest.mark.parametrize('alias', ['S1', 'S9', 'S10', 'S99', 'S100', 'S499', 'S500', 'S509', 'S510', 'S512'])
def test_global_alias_boundaries_accept_canonical_values(api, alias):
    item = deepcopy(next(case['value'] for case in FIXTURES
                         if case['name'] == 'snapshot_item_global_alias_boundary'))
    item['alias'] = alias
    assert validator(api, 'QaSourceItem').is_valid(item)


@pytest.mark.parametrize('alias', ['S0', 'S01', 'S513', 'S999', 'S1000', 'P1', 's1', 'S1\n'])
def test_global_alias_boundaries_reject_noncanonical_values(api, alias):
    item = deepcopy(next(case['value'] for case in FIXTURES
                         if case['name'] == 'snapshot_item_global_alias_boundary'))
    item['alias'] = alias
    assert not validator(api, 'QaSourceItem').is_valid(item)


@pytest.mark.parametrize('count,valid', [(32, True), (33, False)])
def test_batch_count_boundary(api, count, valid):
    task = deepcopy(next(case['value'] for case in FIXTURES if case['name'] == 'review_parent_pending_batches'))
    entry = task['batch_tasks'][0]
    task['batch_tasks'] = [deepcopy(entry) for _ in range(count)]
    assert validator(api, 'Task').is_valid(task) == valid


@pytest.mark.parametrize('count,valid', [(64, True), (65, False)])
def test_batch_source_unit_boundary(api, count, valid):
    task = deepcopy(next(case['value'] for case in FIXTURES if case['name'] == 'review_parent_pending_batches'))
    task['batch_tasks'][0]['source_ids'] = [f'S{index + 1}' for index in range(count)]
    assert validator(api, 'Task').is_valid(task) == valid


@pytest.mark.parametrize('count,valid', [(512, True), (513, False)])
def test_snapshot_source_unit_boundary(api, count, valid):
    item = deepcopy(next(case['value'] for case in FIXTURES
                         if case['name'] == 'snapshot_item_global_alias_boundary'))
    items_schema = api['components']['schemas']['SourceSnapshot']['properties']['items']
    schema = {**items_schema, 'components': api['components']}
    assert Draft202012Validator(schema, format_checker=FormatChecker()).is_valid([item] * count) == valid


@pytest.mark.parametrize('route,method,request_name,response_code,response_name', [
    ('/review-documents', 'post', 'ReviewDocumentCreate', '201', 'ReviewDocument'),
    ('/review-documents/{document_id}/personal-revisions', 'post', 'PersonalRevisionWrite', '201', 'ReviewRevision'),
    ('/review-documents/{document_id}/adopt', 'post', 'AdoptRequest', '200', 'ReviewDocument'),
    ('/class-sessions/{class_session_id}/generation-plans', 'post', 'GenerationPlanRequest', '201', 'GenerationPlan'),
])
def test_public_write_paths_bind_expected_dtos(api, route, method, request_name, response_code, response_name):
    operation = api['paths'][route][method]
    assert operation['requestBody']['content']['application/json']['schema'] == {
        '$ref': '#/components/schemas/' + request_name}
    assert operation['responses'][response_code]['content']['application/json']['schema'] == {
        '$ref': '#/components/schemas/' + response_name}


@pytest.mark.parametrize('route,response_name', [
    ('/review-documents/{document_id}', 'ReviewDocument'),
    ('/review-revisions/{revision_id}', 'ReviewRevision'),
    ('/tasks/{task_id}', 'Task'),
    ('/source-snapshots/{snapshot_id}', 'SourceSnapshot'),
    ('/questions/{question_id}', 'Question'),
    ('/class-sessions/{class_session_id}/audio-manifest', 'AudioManifest'),
    ('/class-sessions/{class_session_id}/audio-manifests', 'AudioManifestPage'),
    ('/class-sessions/{class_session_id}/capture/recording-export', 'RecordingExportCheck'),
])
def test_public_read_paths_bind_expected_dtos(api, route, response_name):
    operation = api['paths'][route]['get']
    assert operation['responses']['200']['content']['application/json']['schema'] == {
        '$ref': '#/components/schemas/' + response_name}
