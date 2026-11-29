"""Validate the candidate documents (not production behavior).
python -I check_revision.py PATH_TO_DESIGN_PACKAGE
Requires PyYAML, jsonschema and openapi-spec-validator. Does not import package code.
"""
import csv
import io
import json
import re
import sys
from graphlib import TopologicalSorter
from pathlib import Path
from urllib.parse import unquote

import yaml
from jsonschema import Draft202012Validator
from openapi_spec_validator import validate


def verify(root):
    read = lambda path: (root / path).read_text(encoding='utf-8-sig')
    def table(path):
        result = {}
        for line in read('specifications/' + path).splitlines():
            if not line.startswith('| '):
                continue
            fields = [s.strip() for s in line.strip('|').split('|')]
            if not re.fullmatch(r'[A-Z]+(?:-[A-Z]+)*-M?\d{3}', fields[0]):
                continue
            assert fields[0] not in result, fields[0]
            result[fields[0]] = fields
        return result
    req = table('REQUIREMENTS_REGISTRY.md'); acc = table('ACCEPTANCE_MATRIX.md'); md = table('TRACEABILITY_MATRIX.md')
    rows = list(csv.DictReader(io.StringIO(read('specifications/TRACEABILITY_MATRIX.csv')))); csv_rows = {r['requirement_id']: r for r in rows}
    dag = yaml.safe_load(read('engineering/DEVELOPMENT_DAG.yaml'))['packages']; pk = {p['id']: p for p in dag}
    assert len(pk) == len(dag)
    owner_list = [(r,p['id']) for p in dag for r in p['requirements']]; owners = dict(owner_list)
    assert len(owners) == len(owner_list) and len(csv_rows) == len(rows)
    assert set(req) == set(owners) == set(csv_rows) == set(md) == {a[1] for a in acc.values()}
    assert len(req) == len(acc) and all('AC-'+a[1]==a[0] for a in acc.values())
    list(TopologicalSorter({k:p['depends_on'] for k,p in pk.items()}).static_order()); order = ['M0','M1','M2','M3','M4','LATER']
    for k,p in pk.items():
        assert all(order.index(pk[x]['milestone'])<=order.index(p['milestone']) for x in p['depends_on']), k
    for k,r in csv_rows.items():
        p = pk[owners[k]]; assert (r['work_package'], r['implementation_milestone']) == (p['id'],p['milestone']), k
        assert md[k][2:4] == [p['id'],p['milestone']] and req[k][-1] == '/'.join(md[k][2:4]), k
        assert set(filter(None,re.split('[;,]',r['blocking_packages']))) == set(p['depends_on']), k
    print(f'{len(req)} requirements, five matching ID sets; {len(pk)} acyclic work packages with ordered hard prerequisites')
    states = yaml.safe_load(read('specifications/STATE_MACHINE.yaml'))['entities']; edges = 0
    for k,v in states.items():
        declared=set(v['states']); seen={v['initial']}; trans=v['transitions']; edges+=len(trans)
        assert all(t['from'] in declared-set(v['terminal']) and t['to'] in declared for t in trans), k
        while True:
            ext=seen|{t['to'] for t in trans if t['from'] in seen}
            if seen==ext: break
            seen=ext
        assert seen==declared, (k,declared-seen)
    api=yaml.safe_load(read('engineering/OPENAPI.yaml')); validate(api)
    schemas=list((root/'engineering/schemas').glob('*.json')); components=api['components']['schemas']
    for f in schemas:
        s=json.loads(f.read_bytes()); Draft202012Validator.check_schema(s)
        assert {k:v for k,v in s.items() if k!='$schema'}==components[f.stem], f.name
    print(f'{len(states)} state machines, {edges} transitions; OpenAPI 3.1 and {len(schemas)} mirrored schemas validated')
    dead=[]
    for f in root.rglob('*.md'):
        if f.relative_to(root).parts[0] in {'reviews','sources'}: continue
        for link in re.findall(r'\[[^\]]*\]\(([^)\s]+)\)',f.read_text(encoding='utf-8-sig')):
            path=unquote(link.split('#')[0]);
            if path and not re.match(r'\w+:',path) and not (f.parent/path).exists(): dead.append((str(f.relative_to(root)),path))
    assert not dead, dead
    print('active document relative file links resolve (anchors and historical materials excluded)')

if __name__=='__main__': verify(Path(sys.argv[1]).resolve())
