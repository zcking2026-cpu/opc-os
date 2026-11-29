"""M1 G13: SettleUsage (line/sealed_bucket/account_credit), AllocateUsage, Refund Races & FinalizeReservation."""
from __future__ import annotations

import concurrent.futures
import datetime
import threading
import uuid

import pytest

from opc_os.auth.bootstrap import bootstrap_company
from opc_os.auth.service import authenticate_bearer
from opc_os.billing.accounts import (
    close_envelope,
    create_root_envelope,
    get_account_headroom,
    reserve_envelope,
)
from opc_os.billing.ledger import (
    allocate_usage,
    compute_proportional_bucket_split,
    finalize_reservation,
    settle_usage,
)
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.kernel.tasks import admit_run, create_task, ready_task, register_task_contract


def _setup_reservations(pool: DbPoolManager, auth, boot, amounts: list[int]):
    task_id = uuid.uuid4()
    deadline = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)
    cref = f"c:{task_id}"
    register_task_contract(
        pool, auth, contract_ref=cref, goal_ref=f"g:{task_id}", plan_ref=f"p:{task_id}", verifier_id=auth.principal_id,
    )
    create_task(
        pool, auth, request_id=uuid.uuid4(), idempotency_key=f"ct:{task_id}", expected_version=0,
        task_id=task_id, root_id=task_id, parent_id=None, owner_id=auth.principal_id,
        contract_ref=cref, goal_ref=f"g:{task_id}", plan_ref=f"p:{task_id}", deadline=deadline,
    )
    ready_task(pool, auth, task_id=task_id, expected_version=0)
    keys = [f"s{i}" for i in range(len(amounts))]
    _, steps = admit_run(
        pool, auth, task_id=task_id, expected_task_version=1,
        principal_id=auth.principal_id, manifest_ref="m:v1",
        step_specs=[{"logical_key": k} for k in keys],
    )
    env_id = create_root_envelope(
        pool, auth, root_task_id=task_id, task_id=task_id, account_id=boot.budget_account_id, cap=sum(amounts),
    )
    res_ids = []
    for k, amt in zip(keys, amounts):
        res_ids.append(
            reserve_envelope(pool, auth, envelope_id=env_id, step_id=steps[k], reserve_key=f"rk-{task_id}-{k}", amount=amt)
        )
    return task_id, env_id, res_ids


def test_g13_unattributed_pending_gate_60_40_split_and_concurrent_refund_race(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=2, max_size=8)
    try:
        boot = bootstrap_company(pool, company_name="AllocCo", initial_budget_limit=500, unit="micro-USD")
        auth = authenticate_bearer(pool, boot.founder_token)
        _, env_id, [res1, res2] = _setup_reservations(pool, auth, boot, [60, 40])

        # 1. Settle 100 without reservation -> PENDING_REVIEW; blocks new company spending!
        pending = settle_usage(
            pool, auth,
            request_id=uuid.uuid4(), idempotency_key="settle-100",
            provider_account="openai:main", bill_line="line-100",
            unit="micro-USD", amount=100, evidence_ref="ev:100",
        )
        assert pending["status"] == "PENDING_REVIEW"
        fact_id = uuid.UUID(pending["result_ref"])
        hr_blocked = get_account_headroom(pool, auth, boot.budget_account_id)
        assert hr_blocked["company_pending_gate"] is True
        assert hr_blocked["available_to_authorize"] == 0

        # 2. Wrong sum (99 != 100) rejected cleanly; fact remains PENDING_REVIEW
        with pytest.raises(OpcError) as bad_sum:
            allocate_usage(
                pool, auth,
                request_id=uuid.uuid4(), idempotency_key="alloc-bad",
                fact_id=fact_id,
                allocations=[{"reservation_id": str(res1), "amount": 60}, {"reservation_id": str(res2), "amount": 39}],
            )
        assert bad_sum.value.code in ("INVALID_REQUEST", "DATA_CONFLICT")

        # 3. Valid 60/40 allocation commits atomically & clears pending gate
        alloc_res = allocate_usage(
            pool, auth,
            request_id=uuid.uuid4(), idempotency_key="alloc-ok",
            fact_id=fact_id,
            allocations=[{"reservation_id": str(res1), "amount": 60}, {"reservation_id": str(res2), "amount": 40}],
        )
        assert alloc_res["status"] == "APPLIED"
        alloc1_id = uuid.UUID(
            next(a["allocation_id"] for a in alloc_res["allocations"] if a["reservation_id"] == str(res1))
        )
        assert get_account_headroom(pool, auth, boot.budget_account_id)["company_pending_gate"] is False

        # 4. Equivalent replay returns same result; conflicting 50/50 rejected
        replay = allocate_usage(
            pool, auth,
            request_id=uuid.uuid4(), idempotency_key="alloc-replay-newkey",
            fact_id=fact_id,
            allocations=[{"reservation_id": str(res2), "amount": 40}, {"reservation_id": str(res1), "amount": 60}],
        )
        assert replay["status"] == "APPLIED"
        with pytest.raises(OpcError) as conflict:
            allocate_usage(
                pool, auth,
                request_id=uuid.uuid4(), idempotency_key="alloc-50-50",
                fact_id=fact_id,
                allocations=[{"reservation_id": str(res1), "amount": 50}, {"reservation_id": str(res2), "amount": 50}],
            )
        assert conflict.value.code == "DATA_CONFLICT"

        # 5. Concurrent refund race: two -40 refunds compete for the 60-allocated line -> strictly 1 wins!
        ref_f1 = uuid.UUID(
            settle_usage(
                pool, auth,
                request_id=uuid.uuid4(), idempotency_key="ref-f1",
                provider_account="openai:main", bill_line="refund-1",
                unit="micro-USD", amount=-40, evidence_ref="ev:ref1",
                correction_of_bill_line="line-100",
            )["result_ref"]
        )
        ref_f2 = uuid.UUID(
            settle_usage(
                pool, auth,
                request_id=uuid.uuid4(), idempotency_key="ref-f2",
                provider_account="openai:main", bill_line="refund-2",
                unit="micro-USD", amount=-40, evidence_ref="ev:ref2",
                correction_of_bill_line="line-100",
            )["result_ref"]
        )

        barrier = threading.Barrier(2)

        def _do_refund(fid, key):
            barrier.wait()
            return allocate_usage(
                pool, auth,
                request_id=uuid.uuid4(), idempotency_key=key,
                fact_id=fid,
                allocations=[{"original_allocation_id": str(alloc1_id), "reservation_id": str(res1), "amount": -40}],
            )

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
            r1 = ex.submit(_do_refund, ref_f1, "ra1")
            r2 = ex.submit(_do_refund, ref_f2, "ra2")
            wins, errs = [], []
            for f in (r1, r2):
                try:
                    wins.append(f.result())
                except OpcError as exc:
                    errs.append(exc)
        assert len(wins) == 1
        assert len(errs) == 1
    finally:
        pool.close()


def test_g13_sealed_bucket_account_credit_and_finalize_reservation(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="BucketCo", initial_budget_limit=500, unit="micro-USD")
        auth = authenticate_bearer(pool, boot.founder_token)
        _, env_id, [r1, r2, r3] = _setup_reservations(pool, auth, boot, [40, 40, 40])

        # Largest-remainder split of 50 with equal weights 1:1:1 -> 17, 17, 16 (deterministic by reservation_id asc)
        splits = compute_proportional_bucket_split(50, [(r1, 1), (r2, 1), (r3, 1)])
        assert sorted(s["amount"] for s in splits) == [16, 17, 17]
        assert sum(s["amount"] for s in splits) == 50

        now = datetime.datetime.now(datetime.timezone.utc)
        bucket = settle_usage(
            pool, auth,
            request_id=uuid.uuid4(), idempotency_key="bkt-50",
            provider_account="openai:main", bill_line="bucket-2026-11-29",
            unit="micro-USD", amount=50, evidence_ref="ev:bkt:50",
            billing_kind="sealed_bucket",
            seal_ref="seal:2026-11-29",
            period_start=now - datetime.timedelta(days=1),
            period_end=now,
        )
        alloc = allocate_usage(
            pool, auth,
            request_id=uuid.uuid4(), idempotency_key="alloc-bkt-50",
            fact_id=uuid.UUID(bucket["result_ref"]),
            allocations=splits,
        )
        assert alloc["status"] == "APPLIED"

        # Account credit (-10 without original bill) posts with 0 allocations and does NOT inflate headroom
        hr_before = get_account_headroom(pool, auth, boot.budget_account_id)
        cred = settle_usage(
            pool, auth,
            request_id=uuid.uuid4(), idempotency_key="cred-10",
            provider_account="openai:main", bill_line="credit-promo-1",
            unit="micro-USD", amount=-10, evidence_ref="ev:credit:1",
            billing_kind="account_credit",
        )
        assert cred["status"] == "APPLIED"
        hr_after = get_account_headroom(pool, auth, boot.budget_account_id)
        assert hr_after["available_to_authorize"] == hr_before["available_to_authorize"]

        # Finalize each reservation (releases unused held back to envelope.free and marks SETTLED)
        for idx, rid in enumerate([r1, r2, r3], start=1):
            fin = finalize_reservation(
                pool, auth,
                request_id=uuid.uuid4(), idempotency_key=f"fin-{idx}",
                expected_version=1,
                reservation_id=rid,
                reason="complete",
                evidence_ref=f"ev:seal:done:{idx}",
            )
            assert fin["status"] == "SETTLED"

        # Now close root envelope -> returns unused 70 back to account committed!
        closed = close_envelope(pool, auth, envelope_id=env_id)
        assert closed["returned"] == 70
        hr_final = get_account_headroom(pool, auth, boot.budget_account_id)
        assert hr_final["account"]["committed"] == 0
        assert hr_final["account"]["settled"] == 50
    finally:
        pool.close()
