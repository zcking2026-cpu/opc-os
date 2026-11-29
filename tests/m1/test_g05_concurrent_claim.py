"""M1 G05: Concurrent ClaimStep race, lost-run dual-Supervisor race, and cancel-first race on live PG16."""
from __future__ import annotations

import concurrent.futures
import datetime
import threading
import uuid

import pytest

from opc_os.auth.bootstrap import bootstrap_company, create_principal_with_token
from opc_os.auth.service import authenticate_bearer
from opc_os.billing.accounts import create_root_envelope
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.kernel.leases import checkpoint_run, claim_step, fence_lost_lease, heartbeat_step, recover_lost_run
from opc_os.kernel.tasks import admit_run, cancel_task, create_task, ready_task, register_task_contract


def _setup_runnable_step(pool: DbPoolManager, boot):
    founder_auth = authenticate_bearer(pool, boot.founder_token)
    w1_id, w1_tok = create_principal_with_token(
        pool, founder_auth, org_id=boot.root_org_id, kind="agent",
        permissions=["step.claim", "read.basic"], label="worker-1",
    )
    w2_id, w2_tok = create_principal_with_token(
        pool, founder_auth, org_id=boot.root_org_id, kind="agent",
        permissions=["step.claim", "read.basic"], label="worker-2",
    )
    verifier_id, _ = create_principal_with_token(
        pool, founder_auth, org_id=boot.root_org_id, kind="agent",
        permissions=["task.verify", "read.basic"], label="verifier-1",
    )

    task_id = uuid.uuid4()
    deadline = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)
    register_task_contract(
        pool, founder_auth,
        contract_ref="contract:g05:v1",
        goal_ref="goal:g05:v1",
        plan_ref="plan:g05:v1",
        verifier_id=verifier_id,
    )
    create_task(
        pool, founder_auth,
        request_id=uuid.uuid4(),
        idempotency_key="ct-1",
        expected_version=0,
        task_id=task_id,
        root_id=task_id,
        parent_id=None,
        owner_id=founder_auth.principal_id,
        contract_ref="contract:g05:v1",
        goal_ref="goal:g05:v1",
        plan_ref="plan:g05:v1",
        deadline=deadline,
    )
    env_id = create_root_envelope(
        pool, founder_auth,
        root_task_id=task_id,
        task_id=task_id,
        account_id=boot.budget_account_id,
        cap=10_000_000,
    )
    ready_task(pool, founder_auth, task_id=task_id, expected_version=0)
    run_id, step_ids = admit_run(
        pool, founder_auth,
        task_id=task_id,
        expected_task_version=1,
        principal_id=w1_id,
        manifest_ref="manifest:v1",
        step_specs=[{"logical_key": "draft_content"}],
    )
    return (
        founder_auth,
        authenticate_bearer(pool, w1_tok),
        authenticate_bearer(pool, w2_tok),
        task_id,
        run_id,
        step_ids["draft_content"],
        env_id,
    )


def test_g05_two_concurrent_workers_race_claim_step_exactly_one_wins(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=2, max_size=8)
    try:
        boot = bootstrap_company(pool, company_name="RaceCo", initial_budget_limit=50_000_000)
        founder_auth, w1_auth, w2_auth, task_id, run_id, step_id, env_id = _setup_runnable_step(pool, boot)

        barrier = threading.Barrier(2)

        def _try_claim(worker_auth, key: str):
            barrier.wait()
            return claim_step(
                pool, worker_auth,
                request_id=uuid.uuid4(),
                idempotency_key=key,
                expected_version=0,
                step_id=step_id,
                run_id=run_id,
                profile_ref="profile:t0:v1",
                lease_ttl_seconds=60,
                envelope_id=env_id,
                reserve_amount=1_000_000,
                resource_pool_id=boot.resource_pool_id,
                resource_amount=1,
            )

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
            f1 = ex.submit(_try_claim, w1_auth, "claim-w1")
            f2 = ex.submit(_try_claim, w2_auth, "claim-w2")
            results = []
            errors = []
            for f in (f1, f2):
                try:
                    results.append(f.result())
                except OpcError as err:
                    errors.append(err)

        assert len(results) == 1, f"Expected exactly 1 winner, got {len(results)} wins / {len(errors)} errs"
        assert len(errors) == 1
        assert errors[0].code in ("DATA_CONFLICT", "STALE_LEASE", "RESOURCE_BUSY")

        # Verify DB invariants: exactly 1 active lease, 1 reservation (1_000_000 held), 1 resource slot reserved
        with pool.tenant_transaction(boot.company_id) as conn:
            lease_count = conn.execute("SELECT count(*) FROM opc.lease WHERE step_id = %s AND active", (step_id,)).fetchone()[0]
            assert lease_count == 1
            env_held, env_free = conn.execute("SELECT held, free FROM opc.envelope WHERE id = %s", (env_id,)).fetchone()
            assert env_held == 1_000_000
            assert env_free == 9_000_000
            pool_res = conn.execute("SELECT reserved FROM opc.resource_pool WHERE id = %s", (boot.resource_pool_id,)).fetchone()[0]
            assert pool_res == 1
    finally:
        pool.close()


def test_g05_lost_run_dual_supervisor_recovery_and_reclaim_with_higher_epoch(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=2, max_size=8)
    try:
        boot = bootstrap_company(pool, company_name="RecoverCo")
        founder_auth, w1_auth, w2_auth, task_id, run_id, step_id, env_id = _setup_runnable_step(pool, boot)

        claim = claim_step(
            pool, w1_auth,
            request_id=uuid.uuid4(),
            idempotency_key="c1",
            expected_version=0,
            step_id=step_id,
            run_id=run_id,
            profile_ref="profile:t0:v1",
            lease_ttl_seconds=60,
            envelope_id=env_id,
            reserve_amount=500_000,
        )
        assert claim["epoch"] == 1

        # Heartbeat succeeds for valid lease
        hb = heartbeat_step(
            pool, w1_auth,
            request_id=uuid.uuid4(),
            idempotency_key="hb1",
            expected_version=1,
            step_id=step_id,
            lease_id=uuid.UUID(claim["lease_id"]),
            epoch=1,
            extend_seconds=90,
        )
        assert hb["status"] == "LEASED"

        # Fence lease & whole run as LOST
        fence_lost_lease(
            pool, founder_auth,
            step_id=step_id,
            lease_id=uuid.UUID(claim["lease_id"]),
            fence_whole_run=True,
            reason="worker crashed",
        )

        # Two Supervisors race recover_lost_run simultaneously -> both converge on the EXACT SAME successor_id!
        barrier = threading.Barrier(2)

        def _recover():
            barrier.wait(timeout=10)
            return recover_lost_run(
                pool, founder_auth,
                lost_run_id=run_id,
                step_id=step_id,
                lease_id=uuid.UUID(claim["lease_id"]),
                recovery_mode="retry",
                evidence_ref="ev:no-external-effect:1",
                successor_principal_id=w2_auth.principal_id,
            )

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
            f1 = ex.submit(_recover)
            f2 = ex.submit(_recover)
            r1 = f1.result()
            r2 = f2.result()

        assert r1["successor_run_id"] == r2["successor_run_id"]
        succ_run_id = uuid.UUID(r1["successor_run_id"])

        # Old worker trying to claim under LOST run is rejected
        with pytest.raises(OpcError):
            claim_step(
                pool, w1_auth,
                request_id=uuid.uuid4(),
                idempotency_key="c-old-run",
                expected_version=2,
                step_id=step_id,
                run_id=run_id,
                profile_ref="profile:t0:v1",
                lease_ttl_seconds=60,
            )

        # Successor run claims same logical step at epoch 2!
        claim2 = claim_step(
            pool, w2_auth,
            request_id=uuid.uuid4(),
            idempotency_key="c-succ",
            expected_version=3,
            step_id=step_id,
            run_id=succ_run_id,
            profile_ref="profile:t0:v1",
            lease_ttl_seconds=60,
        )
        assert claim2["epoch"] == 2
        assert claim2["step_id"] == str(step_id)
    finally:
        pool.close()


def test_g05_cancel_first_blocks_successor_claim_with_zero_resource_leak(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="CancelCo")
        founder_auth, w1_auth, _, task_id, run_id, step_id, env_id = _setup_runnable_step(pool, boot)

        # Cancel task BEFORE worker claims step
        cancel_task(pool, founder_auth, task_id=task_id, reason="founder cancelled")

        # Claim must fail and leave zero active leases & zero reservations
        with pytest.raises(OpcError) as exc:
            claim_step(
                pool, w1_auth,
                request_id=uuid.uuid4(),
                idempotency_key="c-after-cancel",
                expected_version=0,
                step_id=step_id,
                run_id=run_id,
                profile_ref="profile:t0:v1",
                lease_ttl_seconds=60,
                envelope_id=env_id,
                reserve_amount=1_000_000,
                resource_pool_id=boot.resource_pool_id,
                resource_amount=1,
            )
        assert exc.value.code in ("TASK_OBSOLETE", "DATA_CONFLICT")

        with pool.tenant_transaction(boot.company_id) as conn:
            assert conn.execute("SELECT count(*) FROM opc.lease WHERE step_id = %s", (step_id,)).fetchone()[0] == 0
            assert conn.execute("SELECT held FROM opc.envelope WHERE id = %s", (env_id,)).fetchone()[0] == 0
            assert conn.execute("SELECT reserved FROM opc.resource_pool WHERE id = %s", (boot.resource_pool_id,)).fetchone()[0] == 0
    finally:
        pool.close()
