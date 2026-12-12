"""Validate QA/review against the formal OpenAPI and its isolated billing composition."""
from __future__ import annotations

import argparse
from copy import deepcopy
from datetime import datetime, timezone
import hashlib
import importlib.util
import json
from pathlib import Path
import sys


def read_json(path):
    return json.loads(path.read_text(encoding='utf-8'))


def load_builder(path):
    spec = importlib.util.spec_from_file_location('candidate_' + path.parent.name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.build


def pointer(document, reference):
    if not reference.startswith('#/'):
        raise ValueError('Only local contract references are accepted')
    for part in reference[2:].split('/'):
        document = document[part.replace('~1', '/').replace('~0', '~')]
    return document


def check_references(document):
    references = 0

    def visit(value):
        nonlocal references
        if isinstance(value, dict):
            if '$ref' in value:
                pointer(document, value['$ref'])
                references += 1
            for child in value.values():
                visit(child)
        elif isinstance(value, list):
            for child in value:
                visit(child)

    visit(document)
    return references


def check_cache_proofs(contract):
    schemas = contract['components']['schemas']
    proofs = schemas['ReauthOperation']['oneOf']
    for path in ('/me/cache-unlock', '/me/cache-recover'):
        write = contract['paths'][path]['post']
        purpose = write['operationId']
        branches = [proof['properties'] for proof in proofs if proof['properties']['purpose'] == {'const': purpose}]
        if len(branches) != 1:
            raise ValueError(f'{purpose} requires one proof branch')
        target = branches[0]['target']['properties']
        candidate = branches[0]['candidate_parameters']['properties']
        body = write['requestBody']['content']['application/json']['schema']
        key = {'$ref': '#/components/schemas/CanonicalUuidV4'}
        if (target != {'kind': {'const': 'device'}, 'id': {'$ref': '#/components/schemas/CacheDeviceId'}}
                or candidate != {'idempotency_key': key, 'body': body}
                or {'$ref': '#/components/parameters/CacheIdempotencyKey'} not in write['parameters']
                or contract['components']['parameters']['CacheIdempotencyKey']['schema'] != key):
            raise ValueError(f'{purpose} proof must bind the device, write body and canonical write key')


def fixture_result(contract, case):
    from jsonschema import Draft202012Validator, FormatChecker

    if case['schema_file'] != 'openapi.json':
        raise ValueError('Expected an HTTP fixture from examples.json')
    pointer(contract, case['schema_pointer'])
    schema = {'$schema': 'https://json-schema.org/draft/2020-12/schema',
              '$ref': case['schema_pointer'], 'components': contract['components']}
    errors = list(Draft202012Validator(schema, format_checker=FormatChecker()).iter_errors(case['value']))
    valid = not errors
    return dict(name=case['name'], expected_valid=case['expected_valid'], actual_valid=valid,
                passed=valid == case['expected_valid'],
                errors=[dict(path=list(error.absolute_path), validator=error.validator) for error in errors])


def validate_contract(root):
    from jsonschema import Draft202012Validator
    from openapi_spec_validator import validate

    root = root.resolve(strict=True)
    base_path = root / 'docs/web-alpha/architecture/contracts/openapi.json'
    fixture_path = base_path.with_name('examples.json')
    base = read_json(base_path)
    original = deepcopy(base)
    fixtures = read_json(fixture_path)
    cases = [case for case in fixtures['cases'] if case['schema_file'] == 'openapi.json']
    names = [case['name'] for case in cases]
    if len(names) != len(set(names)) or not names:
        raise ValueError('Fixture names must be nonempty and unique')
    if any(type(case['expected_valid']) is not bool for case in cases):
        raise ValueError('Every fixture declares a boolean expectation')
    if {case['expected_valid'] for case in cases} != {True, False}:
        raise ValueError('Both positive and negative contract fixtures are required')
    if (fixtures['contract_version'] != '0.6.0' or base['info']['version'] != '0.6.0'
            or base['components']['schemas']['Meta']['properties']['contract_version']['const'] != '0.6.0'):
        raise ValueError('Expected formal HTTP 0.6.0 and its matching example set')
    recorded = read_json(root / 'docs/web-alpha/pr11a/CONTRACT-CANDIDATE.json')['base_sha256']
    if recorded != hashlib.sha256(base_path.read_bytes()).hexdigest():
        raise ValueError('The billing candidate record names another contract; run tools/pr11a/contract_candidate.py')
    billing_builder = load_builder(root / 'tools/pr11a/contract_candidate.py')
    report = dict(schema_version=1, at_utc=datetime.now(timezone.utc).isoformat(), passed=False,
                  scope='Static formal HTTP and billing composition fixtures',
                  base_sha256=hashlib.sha256(base_path.read_bytes()).hexdigest(),
                  fixture_sha256=hashlib.sha256(fixture_path.read_bytes()).hexdigest(), compositions=[])
    for name, contract in (('formal', base), ('billing', billing_builder(base))):
        if base != original:
            raise ValueError('Billing composition mutated the formal contract')
        references = check_references(contract)
        check_cache_proofs(contract)
        validate(contract)
        for schema in contract['components']['schemas'].values():
            Draft202012Validator.check_schema(schema)
        operations = [operation['operationId'] for path in contract['paths'].values()
                      for method, operation in path.items()
                      if method in ('get', 'post', 'put', 'patch', 'delete')]
        if len(operations) != len(set(operations)):
            raise ValueError('Contract contains duplicate operation IDs')
        results = [fixture_result(contract, case) for case in cases]
        report['compositions'].append(dict(name=name, local_references=references,
            operations=len(operations), schemas=len(contract['components']['schemas']),
            positive_cases=sum(case['expected_valid'] for case in cases),
            negative_cases=sum(not case['expected_valid'] for case in cases),
            passed=all(result['passed'] for result in results), fixtures=results))
    report['passed'] = all(item['passed'] for item in report['compositions'])
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--repo', type=Path, default=Path(__file__).resolve().parents[2])
    parser.add_argument('--deps', type=Path, help='Optional isolated static-validation dependencies')
    parser.add_argument('--output', type=Path, help='Optional JSON evidence path')
    args = parser.parse_args()
    if args.deps:
        sys.path.insert(0, str(args.deps.resolve(strict=True)))
    try:
        report = validate_contract(args.repo)
    except Exception as error:
        report = dict(schema_version=1, passed=False, error=str(error))
    text = json.dumps(report, ensure_ascii=False, indent=2) + '\n'
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(text, encoding='utf-8')
    print(text, end='')
    return 0 if report['passed'] else 1


if __name__ == '__main__':
    raise SystemExit(main())
