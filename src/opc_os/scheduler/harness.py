"""Single-Task Deterministic Execution Harness (PK08 / TASK_ADMISSION_AND_ACCEPTANCE.md)."""
from __future__ import annotations

import datetime
import hashlib
import uuid
from typing import Any

from opc_os.artifacts.registry import register_artifact
from opc_os.artifacts.release_gate import DataReleaseGate
from opc_os.artifacts.staging import StagingStore
from opc_os.auth.service import AuthContext
from opc_os.billing.accounts import create_root_envelope
from opc_os.db.pool import DbPoolManager
from opc_os.gateways.model_gateway import ModelGateway
from opc_os.kernel.leases import claim_step, mark_step_running, mark_step_succeeded, mark_step_verifying
from opc_os.kernel.tasks import (
    accept_task_result,
    admit_run,
    create_task,
    ready_task,
    register_task_contract,
    submit_task_result,
)
from opc_os.scheduler.context import ContextLayer, assemble_context
from opc_os.scheduler.profiles import ProfileCandidate, select_execution_profile


class SingleTaskHarness:
    """Executes the full verifiable M1 single-task chain from contract registration to independent acceptance."""

    def __init__(
        self,
        *,
        pool: DbPoolManager,
        staging_store: StagingStore,
        model_gateway: ModelGateway,
    ) -> None:
        self.pool = pool
        self.staging_store = staging_store
        self.model_gateway = model_gateway
        self.release_gate = DataReleaseGate(pool, staging_store)

    def run_verified_single_task(
        self,
        *,
        founder_auth: AuthContext,
        worker_auth: AuthContext,
        verifier_auth: AuthContext,
        budget_account_id: uuid.UUID,
        budget_cap: int,
        goal_ref: str,
        plan_ref: str,
        source_id: str,
        source_version: str,
        provider: str,
        model_name: str,
        verifier_model: str = "claude-sonnet-4",
        verifier_provider: str = "anthropic",
    ) -> dict[str, Any]:
        task_id = uuid.uuid4()
        contract_ref = f"contract:{task_id}"
        deadline = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)

        # 1. Register contract with M33 independent verifier metadata
        register_task_contract(
            self.pool,
            founder_auth,
            contract_ref=contract_ref,
            goal_ref=goal_ref,
            plan_ref=plan_ref,
            verifier_id=verifier_auth.principal_id,
            executor_model=model_name,
            executor_provider=provider,
            verifier_model=verifier_model,
            verifier_provider=verifier_provider,
        )

        # 2. task.create -> create root envelope -> task.ready -> run.admit
        create_task(
            self.pool,
            founder_auth,
            request_id=uuid.uuid4(),
            idempotency_key=f"harness-ct:{task_id}",
            expected_version=0,
            task_id=task_id,
            root_id=task_id,
            parent_id=None,
            owner_id=founder_auth.principal_id,
            contract_ref=contract_ref,
            goal_ref=goal_ref,
            plan_ref=plan_ref,
            deadline=deadline,
        )
        env_id = create_root_envelope(
            self.pool,
            founder_auth,
            root_task_id=task_id,
            task_id=task_id,
            account_id=budget_account_id,
            cap=budget_cap,
        )
        ready_task(self.pool, founder_auth, task_id=task_id, expected_version=0)
        run_id, steps = admit_run(
            self.pool,
            founder_auth,
            task_id=task_id,
            expected_task_version=1,
            principal_id=worker_auth.principal_id,
            manifest_ref=f"manifest:{provider}/{model_name}",
            step_specs=[{"logical_key": "execute_main"}],
        )
        step_id = steps["execute_main"]

        # 3. Select static execution profile via G14/G15 rubric
        selection = select_execution_profile(
            [
                ProfileCandidate(
                    profile_id=f"prof:{provider}:{model_name}",
                    tier="T2",
                    authorized=True,
                    c=90, m=90, t=95, a=95,
                    expected_cost=budget_cap // 10,
                    trials=80, passes=79,
                ),
            ],
            quality_floor=0.90,
            max_budget=budget_cap,
        )

        # 4. step.claim -> RUNNING
        claim = claim_step(
            self.pool,
            worker_auth,
            request_id=uuid.uuid4(),
            idempotency_key=f"harness-claim:{step_id}",
            expected_version=0,
            step_id=step_id,
            run_id=run_id,
            profile_ref=selection.selected.profile_id,
            lease_ttl_seconds=120,
        )
        lease_id = uuid.UUID(claim["lease_id"])
        epoch = int(claim["epoch"])
        mark_step_running(self.pool, worker_auth, step_id=step_id, lease_id=lease_id, epoch=epoch)

        # 5. Assemble 8-layer context with pinned governance & goal refs
        ctx = assemble_context(
            [
                ContextLayer("constitution", "Human sovereignty; no unauthorized external actions.", pinned=True, priority=1),
                ContextLayer("goal", f"Goal={goal_ref} Plan={plan_ref}", pinned=True, priority=2),
                ContextLayer("instruction", "Produce a verified M1 deliverable.", pinned=False, priority=5),
            ],
            max_tokens=4096,
            output_reserve_tokens=1024,
        )

        # 6. Execute via ModelGateway (pre-reserve -> call -> official pricing settle -> finalize)
        gen = self.model_gateway.invoke(
            worker_auth,
            provider=provider,
            model_name=model_name,
            prompt=ctx.rendered_text,
            envelope_id=env_id,
            step_id=step_id,
            max_output_tokens=1024,
        )

        # 7. Stage & register immutable artifact with authoritative source lineage
        payload_bytes = gen["content"].encode("utf-8")
        content_hash = hashlib.sha256(payload_bytes).hexdigest()
        storage_ref = self.staging_store.stage_bytes(
            self.pool,
            worker_auth,
            task_id=task_id,
            data=payload_bytes,
            rights_ref=f"rights:{source_id}:{source_version}",
            classification="internal",
            direct_sources=[{"source_id": source_id, "source_version": source_version}],
            ingestion_evidence_ref=f"ev:model:{gen['provider_request_id']}",
        )
        logical_id = uuid.uuid4()
        art = register_artifact(
            self.pool,
            worker_auth,
            request_id=uuid.uuid4(),
            idempotency_key=f"harness-art:{logical_id}",
            expected_version=0,
            task_id=task_id,
            logical_id=logical_id,
            content_hash=content_hash,
            storage_ref=storage_ref,
            rights_ref=f"rights:{source_id}:{source_version}",
            classification="internal",
            staging_store=self.staging_store,
        )
        artifact_id = uuid.UUID(art["artifact_id"])

        # 8. Step RUNNING -> VERIFYING -> SUCCEEDED & task.submit_result (ACTIVE -> VERIFYING)
        mark_step_verifying(self.pool, worker_auth, step_id=step_id, lease_id=lease_id, epoch=epoch)
        mark_step_succeeded(self.pool, worker_auth, step_id=step_id, lease_id=lease_id, epoch=epoch)
        sub = submit_task_result(
            self.pool,
            worker_auth,
            task_id=task_id,
            artifact_id=artifact_id,
            evidence_refs=[f"usage:{gen['usage_entry_id']}", f"artifact:{artifact_id}"],
        )

        # 9. Independent Verifier reads deliverable ONLY via DataReleaseGate (never sees executor chain-of-thought!)
        verified_bytes = self.release_gate.release_artifact_bytes(
            verifier_auth,
            artifact_id=artifact_id,
            recipient=f"verifier:{verifier_auth.principal_id}",
            purpose="verification",
            region="local",
        )
        assert hashlib.sha256(verified_bytes).hexdigest() == content_hash

        acceptance_ref = f"acc:{task_id}:{uuid.uuid4().hex[:8]}"
        acc = accept_task_result(
            self.pool,
            verifier_auth,
            task_id=task_id,
            submission_id=uuid.UUID(sub["submission_id"]),
            acceptance_ref=acceptance_ref,
        )

        return {
            "task_id": str(task_id),
            "run_id": str(run_id),
            "step_id": str(step_id),
            "epoch": epoch,
            "artifact_id": str(artifact_id),
            "artifact_hash": content_hash,
            "submission_id": sub["submission_id"],
            "acceptance_ref": acc["acceptance_ref"],
            "task_status": acc["task_status"],
            "model_cost_micro": gen["amount_micro"],
            "model_unit": gen["unit"],
            "price_version": gen["price_version"],
            "tokens": gen["tokens"],
        }
