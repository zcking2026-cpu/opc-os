"""M1 G08: Stale lease rejection, independent acceptance vs self-review denial, rework rounds, scope amendment."""
from __future__ import annotations

import datetime
import hashlib
import uuid

import pytest

from opc_os.auth.bootstrap import bootstrap_company, create_principal_with_token
from opc_os.auth.service import authenticate_bearer
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.kernel.leases import (
    claim_step,
    fence_lost_lease,
    heartbeat_step,
    mark_step_running,
    mark_step_succeeded,
    mark_step_verifying,
)
from opc_os.kernel.tasks import (
    accept_task_result,
    admit_run,
    amend_rework_scope,
    create_task,
    ready_task,
    register_task_contract,
    reject_task_for_rework,
    submit_task_result,
)


def _seed_artifact_for_task(pool: DbPoolManager, company_id: uuid.UUID, task_id: uuid.UUID, body: bytes) -> tuple[uuid.UUID, str]:
    content_hash = hashlib.sha256(body).hexdigest()
    logical_id = uuid.uuid4()
    art_id = uuid.uuid4()
    src_hash = hashlib.sha256(b"origin-source").hexdigest()
    with pool.tenant_transaction(company_id) as conn:
        conn.execute(
            """
            INSERT INTO opc.artifact_staging_manifest
              (company_id, task_id, logical_id, version, content_hash, storage_ref, rights_ref, classification,
               sources, parents, staging_evidence_ref)
            VALUES (%s, %s, %s, 1, %s, %s, 'rights:internal:v1', 'internal',
                    jsonb_build_array(jsonb_build_object(
                      'source_id','src-1','source_version','v1','source_hash',%s::text,
                      'rights_ref','rights:internal:v1','rights_generation',1)),
                    '[]'::jsonb, 'stage:ev:1')
            """,
            (company_id, task_id, logical_id, content_hash, f"stage://{logical_id}", src_hash),
        )
        conn.execute(
            """
            INSERT INTO opc.artifact_version
              (company_id, id, task_id, logical_id, version, content_hash, storage_ref, classification, rights_ref)
            VALUES (%s, %s, %s, %s, 1, %s, %s, 'internal', 'rights:internal:v1')
            """,
            (company_id, art_id, task_id, logical_id, content_hash, f"stage://{logical_id}"),
        )
    return art_id, content_hash


def test_g08_stale_lease_rejected_and_rework_round_preserves_prior_steps(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="ReworkCo")
        founder_auth = authenticate_bearer(pool, boot.founder_token)
        worker_id, worker_tok = create_principal_with_token(
            pool, founder_auth, org_id=boot.root_org_id, kind="agent",
            permissions=["step.claim", "task.submit", "read.basic"], label="exec-worker",
        )
        verifier_id, verifier_tok = create_principal_with_token(
            pool, founder_auth, org_id=boot.root_org_id, kind="agent",
            permissions=["task.verify", "read.basic"], label="indep-verifier",
        )
        worker_auth = authenticate_bearer(pool, worker_tok)
        verifier_auth = authenticate_bearer(pool, verifier_tok)

        task_id = uuid.uuid4()
        deadline = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)
        register_task_contract(
            pool, founder_auth,
            contract_ref="contract:g08:v1",
            goal_ref="goal:g08:v1",
            plan_ref="plan:g08:v1",
            verifier_id=verifier_id,
            executor_model="gpt-5-mini",
            executor_provider="openai",
            verifier_model="claude-sonnet-4",
            verifier_provider="anthropic",
        )
        create_task(
            pool, founder_auth,
            request_id=uuid.uuid4(),
            idempotency_key="t-g08",
            expected_version=0,
            task_id=task_id,
            root_id=task_id,
            parent_id=None,
            owner_id=founder_auth.principal_id,
            contract_ref="contract:g08:v1",
            goal_ref="goal:g08:v1",
            plan_ref="plan:g08:v1",
            deadline=deadline,
        )
        ready_task(pool, founder_auth, task_id=task_id, expected_version=0)
        run1_id, steps1 = admit_run(
            pool, founder_auth,
            task_id=task_id,
            expected_task_version=1,
            principal_id=worker_id,
            manifest_ref="manifest:v1",
            step_specs=[{"logical_key": "write_draft"}],
        )
        step1_id = steps1["write_draft"]
        claim1 = claim_step(
            pool, worker_auth,
            request_id=uuid.uuid4(),
            idempotency_key="claim-r0",
            expected_version=0,
            step_id=step1_id,
            run_id=run1_id,
            profile_ref="profile:writer:v1",
            lease_ttl_seconds=60,
        )
        lease1_id = uuid.UUID(claim1["lease_id"])
        mark_step_running(pool, worker_auth, step_id=step1_id, lease_id=lease1_id, epoch=1)
        mark_step_verifying(pool, worker_auth, step_id=step1_id, lease_id=lease1_id, epoch=1)
        mark_step_succeeded(pool, worker_auth, step_id=step1_id, lease_id=lease1_id, epoch=1)

        # Stale epoch heartbeat after step succeeded MUST fail with STALE_LEASE
        with pytest.raises(OpcError) as stale_exc:
            heartbeat_step(
                pool, worker_auth,
                request_id=uuid.uuid4(),
                idempotency_key="hb-stale",
                expected_version=1,
                step_id=step1_id,
                lease_id=lease1_id,
                epoch=0,
                extend_seconds=30,
            )
        assert stale_exc.value.code == "STALE_LEASE"

        # Submit round-0 artifact -> Task transitions ACTIVE -> VERIFYING (Run alone does NOT complete Task!)
        art1_id, art1_hash = _seed_artifact_for_task(pool, boot.company_id, task_id, b"draft v1")
        sub1 = submit_task_result(
            pool, worker_auth,
            task_id=task_id,
            artifact_id=art1_id,
            evidence_refs=["ev:draft1"],
        )
        assert sub1["task_status"] == "VERIFYING"

        # Self-review by executor MUST be rejected (M33 independence)
        with pytest.raises(OpcError) as self_rev:
            accept_task_result(
                pool, worker_auth,
                task_id=task_id,
                submission_id=uuid.UUID(sub1["submission_id"]),
                acceptance_ref="acc:illegal",
            )
        assert self_rev.value.code == "PERMISSION_DENIED"

        # Independent verifier rejects -> opens rework round 1, Task VERIFYING -> READY
        rej = reject_task_for_rework(
            pool, verifier_auth,
            task_id=task_id,
            submission_id=uuid.UUID(sub1["submission_id"]),
            rejection_ref="rej:round1",
            scope_ref="scope:fix-citations",
        )
        assert rej["round_no"] == 1
        assert rej["task_status"] == "READY"

        # Amend rework scope (version 0 -> 1)
        amend = amend_rework_scope(
            pool, founder_auth,
            task_id=task_id,
            round_no=1,
            base_version=0,
            request_key="amend-1",
            scope_ref="scope:fix-citations-and-tone",
            decision_ref="dec:amend:1",
            reason="also tighten tone",
        )
        assert amend["scope_version"] == 1

        # Re-admit Run 2 in round 1 referencing previous step1_id
        run2_id, steps2 = admit_run(
            pool, founder_auth,
            task_id=task_id,
            expected_task_version=rej["task_version"],
            principal_id=worker_id,
            manifest_ref="manifest:v1",
            step_specs=[{"logical_key": "write_draft", "previous_step_id": step1_id, "previous_round_no": 0}],
        )
        step2_id = steps2["write_draft"]
        assert step2_id != step1_id

        claim2 = claim_step(
            pool, worker_auth,
            request_id=uuid.uuid4(),
            idempotency_key="claim-r1",
            expected_version=0,
            step_id=step2_id,
            run_id=run2_id,
            profile_ref="profile:writer:v1",
            lease_ttl_seconds=60,
        )
        lease2_id = uuid.UUID(claim2["lease_id"])
        mark_step_running(pool, worker_auth, step_id=step2_id, lease_id=lease2_id, epoch=1)
        mark_step_verifying(pool, worker_auth, step_id=step2_id, lease_id=lease2_id, epoch=1)
        mark_step_succeeded(pool, worker_auth, step_id=step2_id, lease_id=lease2_id, epoch=1)

        art2_id, _ = _seed_artifact_for_task(pool, boot.company_id, task_id, b"draft v2 verified")
        sub2 = submit_task_result(pool, worker_auth, task_id=task_id, artifact_id=art2_id, evidence_refs=["ev:draft2"])

        acc = accept_task_result(
            pool, verifier_auth,
            task_id=task_id,
            submission_id=uuid.UUID(sub2["submission_id"]),
            acceptance_ref="acc:final:v2",
        )
        assert acc["task_status"] == "COMPLETED"
        assert acc["acceptance_ref"] == "acc:final:v2"
    finally:
        pool.close()
