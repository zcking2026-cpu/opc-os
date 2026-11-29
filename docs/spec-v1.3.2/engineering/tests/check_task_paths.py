"""Check the transitions required by the business-chain scenarios, not their runtime guards.
Usage: python -I check_task_paths.py STATE_MACHINE.yaml
"""
from pathlib import Path
import sys
import re

import yaml


def check(spec):
    entities = spec['entities']
    def path(name, states):
        edges = {(edge['from'], edge['to']) for edge in entities[name]['transitions']}
        for a, b in zip(states, states[1:]):
            assert (a,b) in edges, (name,a,b)
    path('Task', ['DRAFT','READY','ACTIVE','VERIFYING','COMPLETED'])
    path('Task', ['ACTIVE','BLOCKED','READY','ACTIVE'])
    path('Task', ['ACTIVE','STALE','CANCELLING','CANCELLED'])
    path('Step', ['READY','LEASED','RUNNING','CANCELLING','CANCELLED'])
    path('Step', ['RUNNING','WAITING','READY_TO_RESUME','LEASED','RUNNING','VERIFYING','SUCCEEDED'])
    path('Action', ['DISPATCH_INTENT','UNKNOWN','RETRY_READY','SUCCEEDED'])
    path('Task', ['ACTIVE','WAITING_APPROVAL','READY','ACTIVE'])
    for source in ('RUNNING','LEASED','WAITING','VERIFYING'):
        path('Step',[source,'LOST','RETRY_READY','LEASED'])
    for target in ('DISPATCH_INTENT','MANUAL_REVIEW','FAILED'):
        path('Action',['DISPATCH_INTENT','RETRY_READY',target])
    assert 'STALE' not in entities['Step']['states']
    assert 'EXHAUSTED' in entities['Approval']['states']
    for name, obj in entities.items():
        assert not {e['from'] for e in obj['transitions']} & set(obj['terminal']), name


if __name__=='__main__':
    check(yaml.safe_load(Path(sys.argv[1]).read_bytes()))
    ddl=Path(sys.argv[1]).resolve().parents[1]/'engineering'/'CORE_SCHEMA.sql'
    sql=ddl.read_text(encoding='utf8')
    entities=yaml.safe_load(Path(sys.argv[1]).read_bytes())['entities']
    for entity,table in [('Run','run'),('DispatchAttempt','dispatch_attempt')]:
        body=sql.split(f'CREATE FUNCTION validate_{table}_edge()',1)[1].split(') THEN',1)[0]
        actual=set(re.findall(r"\('([A-Z_]+)','([A-Z_]+)'\)",body))
        expected={(e['from'],e['to']) for e in entities[entity]['transitions']}
        assert actual==expected, (entity,actual^expected)
    print('Run and DispatchAttempt DDL transition pairs match YAML')
    print('Organization, task admission, cancellation, wakeup and late-receipt state paths validated')
