"""M2 PK10 / G17-05, G17-06, G17-07: PlanRevision redirect, Step reassign preserving owner, and concurrent CAS TRANSFER handover."""
from __future__ import annotations

import concurrent.futures
import datetime
import hashlib
import threading
import uuid

import pytest

from opc_os.actions.dispatcher import handoff_and_dispatch
from opc_os.actions.protocol import approve_action, commit_action, prepare_action
from opc_os.actions.reconciler import reconcile_action
from opc_os.auth.bootstrap import bootstrap_company, create_principal_with_token
from opc_os.auth.service import authenticate_bearer
from opc_os.billing.accounts import create_root_envelope
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.kernel.leases import claim_step, heartbeat_step, mark_step_running
from opc_os.kernel.tasks import admit_run, create_task, ready_task, register_task_contract, submit_task_result
from opc_os.org.control import (
    accept_transfer,
    expire_transfer,
    propose_transfer,
    reassign_step_executor,
    redirect_task_plan,
    reject_transfer,
)


def _setup_active_task_and_leased_step(pool: DbPoolManager, boot):
    founder_auth = authenticate_bearer(pool, boot.founder_token)
    owner_a_id, owner_a_tok = create_principal_with_token(
        pool, founder_auth, org_id=boot.root_org_id, kind="agent",
        permissions=["step.claim", "task.submit", "action.prepare", "action.commit", "task.transfer", "read.basic"],
        label="owner-a",
    )
    owner_b_id, owner_b_tok = create_principal_with_token(
        pool, founder_auth, org_id=boot.root_org_id, kind="agent",
        permissions=["step.claim", "task.submit", "task.transfer", "read.basic"],
        label="owner-b",
    )
    owner_c_id, owner_c_tok = create_principal_with_token(
        pool, founder_auth, org_id=boot.root_org_id, kind="agent",
        permissions=["step.claim", "task.transfer", "read.basic"],
        label="owner-c",
    )
    rec_id, rec_tok = create_principal_with_token(
        pool, founder_auth, org_id=boot.root_org_id, kind="service",
        permissions=["action.reconcile", "read.basic"], label="reconciler",
    )

    task_id = uuid.uuid4()
    dl = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)
    register_task_contract(
        pool, founder_auth, contract_ref=f"c:{task_id}", goal_ref="goal:v1", plan_ref="plan:v1",
        verifier_id=founder_auth.principal_id,
    )
    create_task(
        pool, founder_auth, request_id=uuid.uuid4(), idempotency_key=f"ct:{task_id}", expected_version=0,
        task_id=task_id, root_id=task_id, parent_id=None, owner_id=owner_a_id,
        contract_ref=f"c:{task_id}", goal_ref="goal:v1", plan_ref="plan:v1", deadline=dl,
    )
    env_id = create_root_envelope(
        pool, founder_auth, root_task_id=task_id, task_id=task_id, account_id=boot.budget_account_id, cap=10_000,
    )
    ready_task(pool, founder_auth, task_id=task_id, expected_version=0)
    run_id, steps = admit_run(
        pool, founder_auth, task_id=task_id, expected_task_version=1,
        principal_id=owner_a_id, manifest_ref="m:v1", step_specs=[{"logical_key": "work_step"}],
    )
    step_id = steps["work_step"]
    a_auth = authenticate_bearer(pool, owner_a_tok)
    claim = claim_step(
        pool, a_auth, request_id=uuid.uuid4(), idempotency_key=f"cl:{step_id}", expected_version=0,
        step_id=step_id, run_id=run_id, profile_ref="p:v1", lease_ttl_seconds=120,
        envelope_id=env_id, reserve_amount=500,
    )
    lease_id = uuid.UUID(claim["lease_id"])
    res_id = uuid.UUID(claim["reservation_id"])
    mark_step_running(pool, a_auth, step_id=step_id, lease_id=lease_id, epoch=1)
    return (
        founder_auth,
        a_auth,
        authenticate_bearer(pool, owner_b_tok),
        authenticate_bearer(pool, owner_c_tok),
        authenticate_bearer(pool, rec_tok),
        task_id, run_id, step_id, lease_id, res_id,
    )


def test_g17_05_redirect_marks_old_task_stale_blocks_old_submit_allows_reconcile(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="RedirectCo", initial_budget_limit=50_000)
        founder_auth, a_auth, _, _, rec_auth, task_id, run_id, step_id, lease_id, res_id = (
            _setup_active_task_and_leased_step(pool, boot)
        )

        # Prepare, approve, commit & handoff an external action (lost receipt -> UNKNOWN) BEFORE redirect
        prep = prepare_action(
            pool, a_auth, request_id=uuid.uuid4(), idempotency_key="p1", expected_version=0,
            step_id=step_id, capability_ref="mcp:pub@1", business_key="bk-1",
            target_ref="acct:1", params={"v": 1},
        )
        act_id = uuid.UUID(prep["action_id"])
        appr = approve_action(
            pool, founder_auth, request_id=uuid.uuid4(), idempotency_key="ap1", expected_version=0,
            action_id=act_id, params_hash=prep["params_hash"], scope_ref="pub", remaining=1,
            expires_at=datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=1),
        )
        comm = commit_action(
            pool, a_auth, request_id=uuid.uuid4(), idempotency_key="cm1", expected_version=1,
            action_id=act_id, approval_id=uuid.UUID(appr["approval_id"]), lease_id=lease_id,
            reservation_id=res_id, provider_account="pub:1",
        )
        handoff_and_dispatch(
            pool, a_auth, attempt_id=uuid.UUID(comm["attempt_id"]),
            provider_fn=lambda _: (_ for _ in ()).throw(TimeoutError("dropped")),
        )

        # Execute PlanRevision redirect -> old task enters STALE, running step enters CANCELLING, new DRAFT task created
        rev = redirect_task_plan(
            pool, founder_auth,
            old_task_id=task_id, expected_old_version=2,
            new_goal_ref="goal:v2", new_plan_ref="plan:v2", new_contract_ref="contract:v2",
            reason="pivot content direction",
        )
        assert rev["old_task_status"] == "STALE"
        assert rev["new_task_status"] == "DRAFT"
        new_task_id = uuid.UUID(rev["new_task_id"])

        with pool.tenant_transaction(boot.company_id) as conn:
            step_status = conn.execute("SELECT status FROM opc.step WHERE id = %s", (step_id,)).fetchone()[0]
            assert step_status == "CANCELLING"
            # New task MUST NOT inherit any approvals from old task!
            inherited_approvals = conn.execute(
                """
                SELECT count(*) FROM opc.approval ap
                JOIN opc.action_intent ai ON (ai.company_id, ai.id) = (ap.company_id, ap.action_id)
                JOIN opc.step s ON (s.company_id, s.id) = (ai.company_id, ai.step_id)
                WHERE s.task_id = %s
                """,
                (new_task_id,),
            ).fetchone()[0]
            assert inherited_approvals == 0

        # Old worker attempting to submit result to STALE task MUST be rejected!
        with pytest.raises(OpcError) as old_sub:
            submit_task_result(pool, a_auth, task_id=task_id, artifact_id=uuid.uuid4())
        assert old_sub.value.code == "TASK_OBSOLETE"

        # Independent Reconciler STILL records late external effect on old in-flight action without re-sending!
        rec = reconcile_action(
            pool, rec_auth, request_id=uuid.uuid4(), idempotency_key="rec-after-redirect",
            action_id=act_id, attempt_id=uuid.UUID(comm["attempt_id"]),
            provider_account="pub:1", receipt_key="remote-rcpt-1",
            evidence_ref="ev:remote-ok", outcome="EFFECT_CONFIRMED",
        )
        assert rec["status"] == "SUCCEEDED"
    finally:
        pool.close()


def test_g17_06_reassign_step_preserves_accountable_owner_and_blocks_until_effect_verified(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="ReassignCo", initial_budget_limit=50_000)
        founder_auth, a_auth, b_auth, _, _, task_id, run_id, step_id, lease_id, _ = (
            _setup_active_task_and_leased_step(pool, boot)
        )

        # 1. Reassign when remote effect is UNVERIFIED -> fences lease, does NOT grant claim eligibility yet!
        pending = reassign_step_executor(
            pool, founder_auth,
            step_id=step_id, lease_id=lease_id,
            new_worker_id=b_auth.principal_id,
            remote_effect_verified=False,
            evidence_ref="ev:pending-check",
        )
        assert pending["step_status"] == "LOST"
        assert pending["claimable"] is False

        # B cannot claim while step is still LOST without recovery decision
        with pytest.raises(OpcError):
            claim_step(
                pool, b_auth, request_id=uuid.uuid4(), idempotency_key="premature-claim",
                expected_version=3, step_id=step_id, run_id=run_id, profile_ref="p:v1",
            )

        # 2. Complete verification -> reassign recovers with retry decision; B claims at epoch 2; owner UNCHANGED!
        ready = reassign_step_executor(
            pool, founder_auth,
            step_id=step_id, lease_id=lease_id,
            new_worker_id=b_auth.principal_id,
            remote_effect_verified=True,
            evidence_ref="ev:no-remote-effect-proven",
        )
        assert ready["claimable"] is True
        assert ready["step_status"] == "RETRY_READY"

        with pool.tenant_transaction(boot.company_id) as conn:
            step_ver = conn.execute("SELECT version FROM opc.step WHERE id = %s", (step_id,)).fetchone()[0]
        claim_b = claim_step(
            pool, b_auth, request_id=uuid.uuid4(), idempotency_key="claim-b-ep2",
            expected_version=int(step_ver), step_id=step_id, run_id=uuid.UUID(ready["target_run_id"]),
            profile_ref="p:v1",
        )
        assert claim_b["epoch"] == 2

        # Old worker A's stale epoch-1 lease MUST be rejected!
        with pytest.raises(OpcError) as old_hb:
            heartbeat_step(
                pool, a_auth, request_id=uuid.uuid4(), idempotency_key="stale-hb-a",
                expected_version=int(step_ver) + 1, step_id=step_id, lease_id=lease_id, epoch=1,
            )
        assert old_hb.value.code == "STALE_LEASE"

        with pool.tenant_transaction(boot.company_id) as conn:
            owner_after = conn.execute("SELECT owner_id FROM opc.task WHERE id = %s", (task_id,)).fetchone()[0]
            active_leases = conn.execute("SELECT count(*) FROM opc.lease WHERE step_id = %s AND active", (step_id,)).fetchone()[0]
            assert owner_after == a_auth.principal_id  # accountable_owner strictly preserved!
            assert active_leases == 1
    finally:
        pool.close()


def test_g17_07_transfer_reject_timeout_and_concurrent_cas_handover(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=2, max_size=8)
    try:
        boot = bootstrap_company(pool, company_name="TransferCo", initial_budget_limit=50_000)
        founder_auth, a_auth, b_auth, c_auth, _, task_id, _, step_id, _, _ = (
            _setup_active_task_and_leased_step(pool, boot)
        )
        commitments = [{"customer": "client-1", "sla": "2026-12-01"}]
        unresolved = ["action:pending-1"]
        now = datetime.datetime.now(datetime.timezone.utc)

        # 1. Proposed transfer REJECTED -> original owner A stays unique
        tr_rej = propose_transfer(
            pool, a_auth, task_id=task_id, to_owner_id=b_auth.principal_id,
            expected_task_version=2, commitments=commitments, unresolved_facts=unresolved,
            reason="handover try 1", expires_at=now + datetime.timedelta(hours=1),
        )
        reject_transfer(pool, b_auth, transfer_id=uuid.UUID(tr_rej["transfer_id"]), reason="at capacity")
        with pool.tenant_transaction(boot.company_id) as conn:
            assert conn.execute("SELECT owner_id FROM opc.task WHERE id = %s", (task_id,)).fetchone()[0] == a_auth.principal_id

        # 2. Proposed transfer EXPIRED (both explicit expire & wall-clock accept_transfer rejection) -> original owner A stays unique
        tr_exp = propose_transfer(
            pool, a_auth, task_id=task_id, to_owner_id=b_auth.principal_id,
            expected_task_version=2, commitments=commitments, unresolved_facts=unresolved,
            reason="handover try 2", expires_at=now - datetime.timedelta(seconds=5),
        )
        with pytest.raises(OpcError) as exp_err:
            accept_transfer(pool, b_auth, transfer_id=uuid.UUID(tr_exp["transfer_id"]), idempotency_key="acc-expired")
        assert exp_err.value.code == "DATA_CONFLICT"
        with pool.tenant_transaction(boot.company_id) as conn:
            assert conn.execute("SELECT status FROM opc.task_transfer WHERE transfer_id = %s", (uuid.UUID(tr_exp["transfer_id"]),)).fetchone()[0] == "EXPIRED"
            assert conn.execute("SELECT owner_id FROM opc.task WHERE id = %s", (task_id,)).fetchone()[0] == a_auth.principal_id

        tr_exp2 = propose_transfer(
            pool, a_auth, task_id=task_id, to_owner_id=b_auth.principal_id,
            expected_task_version=2, commitments=commitments, unresolved_facts=unresolved,
            reason="handover try 2b", expires_at=now + datetime.timedelta(seconds=60),
        )
        expire_transfer(pool, founder_auth, transfer_id=uuid.UUID(tr_exp2["transfer_id"]))
        with pool.tenant_transaction(boot.company_id) as conn:
            assert conn.execute("SELECT owner_id FROM opc.task WHERE id = %s", (task_id,)).fetchone()[0] == a_auth.principal_id

        # 3. Concurrent CAS race: two transfers proposed on same task version (to B and to C); both accept simultaneously -> strictly 1 wins!
        tr_b = propose_transfer(
            pool, a_auth, task_id=task_id, to_owner_id=b_auth.principal_id,
            expected_task_version=2, commitments=commitments, unresolved_facts=unresolved,
            reason="to B", expires_at=now + datetime.timedelta(hours=1),
        )
        tr_c = propose_transfer(
            pool, a_auth, task_id=task_id, to_owner_id=c_auth.principal_id,
            expected_task_version=2, commitments=commitments, unresolved_facts=unresolved,
            reason="to C", expires_at=now + datetime.timedelta(hours=1),
        )
        with pool.tenant_transaction(boot.company_id) as conn:
            leases_before = conn.execute("SELECT count(*) FROM opc.lease WHERE step_id = %s", (step_id,)).fetchone()[0]

        barrier = threading.Barrier(2)

        def _accept(target_auth, tid_str):
            barrier.wait(timeout=10)
            return accept_transfer(pool, target_auth, transfer_id=uuid.UUID(tid_str), idempotency_key=f"acc-{tid_str}")

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
            f1 = ex.submit(_accept, b_auth, tr_b["transfer_id"])
            f2 = ex.submit(_accept, c_auth, tr_c["transfer_id"])
            wins, errs = [], []
            for f in (f1, f2):
                try:
                    wins.append(f.result())
                except OpcError as exc:
                    errs.append(exc)

        assert len(wins) == 1
        assert len(errs) == 1
        assert errs[0].code == "DATA_CONFLICT"
        winner = wins[0]
        winner_auth = b_auth if winner["new_owner_id"] == str(b_auth.principal_id) else c_auth

        # Idempotent replay of winning accept returns exact same receipt!
        replay = accept_transfer(
            pool, winner_auth,
            transfer_id=uuid.UUID(winner["transfer_id"]),
            idempotency_key=f"acc-{winner['transfer_id']}",
        )
        assert replay["new_owner_id"] == winner["new_owner_id"]
        assert replay["task_version"] == winner["task_version"]

        # Verify commitments preserved, old owner A lost owner authority, and ZERO new Step leases issued by TRANSFER itself!
        assert winner["commitments"] == commitments
        with pytest.raises(OpcError) as old_owner_err:
            propose_transfer(
                pool, a_auth, task_id=task_id, to_owner_id=c_auth.principal_id,
                expected_task_version=winner["task_version"], commitments=commitments,
                unresolved_facts=unresolved, reason="stale owner attempt",
                expires_at=now + datetime.timedelta(hours=1),
            )
        assert old_owner_err.value.code == "PERMISSION_DENIED"
        with pool.tenant_transaction(boot.company_id) as conn:
            assert conn.execute("SELECT owner_id FROM opc.task WHERE id = %s", (task_id,)).fetchone()[0] == winner_auth.principal_id
            leases_after = conn.execute("SELECT count(*) FROM opc.lease WHERE step_id = %s", (step_id,)).fetchone()[0]
            assert leases_after == leases_before
    finally:
        pool.close()
