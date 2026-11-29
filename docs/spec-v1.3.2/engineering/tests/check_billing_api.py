"""Validate billing wire fixtures and standalone schema parity; no service or provider calls."""
import json
from pathlib import Path
from uuid import uuid4
import yaml
from jsonschema import Draft202012Validator, FormatChecker


def main():
    root = Path(__file__).resolve().parents[1]
    api = yaml.safe_load((root/'OPENAPI.yaml').read_bytes())
    def check(operation, path, bodies):
        src = json.loads((root/'schemas'/f'{operation}.json').read_bytes())
        src.pop('$schema')
        assert api['components']['schemas'][operation] == src
        assert api['paths'][path]['post']['requestBody']['content']['application/json']['schema']['$ref'].endswith('/'+operation)
        validator = Draft202012Validator(src, format_checker=FormatChecker())
        for body, expected in bodies:
            assert validator.is_valid(body) == expected, (operation,body,expected)
        return len(bodies)
    uid = str(uuid4())
    common = dict(company_id=uid, request_id=uid, idempotency_key='k')
    bill = common | dict(provider_account='p', bill_line='bill:1', actual_amount=100, unit='micro-USD', evidence_ref='invoice')
    bucket = bill | dict(billing_kind='sealed_bucket',period_start='2026-10-01T00:00:00Z',period_end='2026-10-02T00:00:00Z',seal_ref='sealed')
    credit = bill | dict(billing_kind='account_credit',actual_amount=-10)
    n = check('SettleUsage','/v1/usage:settle',[(bill,True),(bill|{'final':True},True),(bucket,True),(bucket|{'seal_ref':''},False),
        (bill|{'billing_kind':'sealed_bucket'},False),(credit,True),(credit|{'correction_of_bill_line':'x'},False),
        (credit|{'reservation_id':uid},False),(bill|{'actual_amount':-10},False),(bill|{'actual_amount':-10,'correction_of_bill_line':'x'},True)])
    release = common | dict(reservation_id=uid,expected_version=1,reason='complete',evidence_ref='invoice+scope')
    n += check('FinalizeReservation','/v1/reservations:finalize',[(release,True),(release|{'reason':'verified_no_charge'},True),
        (release|{'reason':'timeout'},False),(release|{'evidence_ref':''},False)])
    print(f'{n} billing API fixtures passed')

if __name__=='__main__': main()
