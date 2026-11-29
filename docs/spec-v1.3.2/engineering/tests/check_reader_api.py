"""Static interface fixtures; not an authorization, RLS or live-service test.
Usage: python -I check_reader_api.py PATH_TO_OPENAPI_YAML (PyYAML and jsonschema).
"""
from pathlib import Path
import sys

import yaml
from jsonschema import Draft202012Validator


def check(api_path):
    paths = yaml.safe_load(api_path.read_bytes())['paths']
    operation = paths['/v1/event-subscriptions']['post']
    validate = Draft202012Validator(operation['requestBody']['content']['application/json']['schema']).is_valid
    opening = dict(scope_ref='business', purpose='verify', filter_ref='authorized', consumer_kind='facts', idempotency_key='r1')
    assert validate(opening)
    assert validate(opening | {'restore': {'stream_id': 'old', 'checkpoint_ref': 'facts:7'}})
    assert not validate(opening | {'restore': {'stream_id': 'old'}})
    assert not validate(opening | {'company_override': 'other'})
    baseline = paths['/v1/event-baselines/{baseline_ref}']['get']['responses']['200']
    validate = Draft202012Validator(baseline['content']['application/json']['schema']).is_valid
    prefix = dict(snapshot_ref='snapshot:1', ledger_watermark='31', facts=[], unresolved=[])
    assert validate(prefix | {'complete': False, 'next_page_cursor': 'page:2'})
    assert validate(prefix | {'complete': True, 'next_page_cursor': None})
    assert not validate(prefix | {'complete': False, 'next_page_cursor': None})
    assert not validate(prefix | {'complete': True, 'next_page_cursor': 'page:2'})
    result = paths['/v1/results/{result_ref}']['get']['responses']['200']
    validate = Draft202012Validator(result['content']['application/json']['schema']).is_valid
    assert validate(dict(result_ref='r', status='VERIFYING', current_version=2, refs=[{'kind':'artifact', 'ref':'a'}]))
    assert not validate(dict(result_ref='r', status='VERIFYING', current_version=2, refs=[{'ref':'a'}]))


if __name__ == '__main__':
    check(Path(sys.argv[1]))
    print('10 read/recovery schema fixtures passed')
