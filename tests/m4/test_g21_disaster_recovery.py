"""M4 PK15/PK16 / G21 & SR-09: Backup Manifest, Old-Site Fencing, recovery_epoch Token Invalidation, Fact Reconcile & RTO/RPO."""
from __future__ import annotations

import datetime
import hashlib
import pathlib
import uuid

import pytest

from opc_os.actions.dispatcher import handoff_and_dispatch
from opc_os.actions.protocol import approve_action, commit_action, prepare_action
from opc_os.artifacts.registry import register_artifact, register_source_authority
from opc_os.artifacts.staging import StagingStore
from opc_os.auth.bootstrap import bootstrap_company, create_principal_with_token
from opc_os.auth.service import authenticate_bearer
from opc_os.billing.accounts import create_root_envelope
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.kernel.leases import claim_step, mark_step_running
from opc_os.kernel.tasks import admit_run, create_task, ready_task, register_task_contract
from opc_os.reliability.disaster_recovery import capture_backup_manifest, execute_dr_recovery


def test_g21_dr_backup_old_site_fence_token_invalidation_and_fact_reconciliation(
    fresh_db: dict[str, str], tmp_path: pathlib.Path,
) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="G21DrCo", initial_budget_limit=50_000)
        founder_old = authenticate_bearer(pool, boot.founder_token)
        worker_id, worker_old_tok = create_principal_with_token(
            pool, founder_old, org_id=boot.root_org_id, kind="agent",
            permissions=["step.claim", "action.prepare", "action.commit", "artifact.seal", "artifact.register", "read.basic"],
            label="old-site-worker",
        )
        worker_old = authenticate_bearer(pool, worker_old_tok)
        store = StagingStore(tmp_path / "staging")

        # Seed active task, leased step, staged artifact, and an in-flight UNKNOWN external action + reservation
        tid = uuid.uuid4()
        dl = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)
        register_task_contract(
            pool, founder_old, contract_ref="c:dr", goal_ref="g:dr", plan_ref="p:dr", verifier_id=founder_old.principal_id,
        )
        create_task(
            pool, founder_old, request_id=uuid.uuid4(), idempotency_key="ct:dr", expected_version=0,
            task_id=tid, root_id=tid, parent_id=None, owner_id=worker_id,
            contract_ref="c:dr", goal_ref="g:dr", plan_ref="p:dr", deadline=dl,
        )
        env_id = create_root_envelope(
            pool, founder_old, root_task_id=tid, task_id=tid, account_id=boot.budget_account_id, cap=10_000,
        )
        ready_task(pool, founder_old, task_id=tid, expected_version=0)
        run_id, steps = admit_run(
            pool, founder_old, task_id=tid, expected_task_version=1,
            principal_id=worker_id, manifest_ref="m:dr", step_specs=[{"logical_key": "dr_step"}],
        )
        step_id = steps["dr_step"]
        cl = claim_step(
            pool, worker_old, request_id=uuid.uuid4(), idempotency_key="cl:dr", expected_version=0,
            step_id=step_id, run_id=run_id, profile_ref="p:v1", envelope_id=env_id, reserve_amount=1000,
        )
        mark_step_running(pool, worker_old, step_id=step_id, lease_id=uuid.UUID(cl["lease_id"]), epoch=1)

        data = b"important-artifact-payload"
        h = hashlib.sha256(data).hexdigest()
        register_source_authority(pool, founder_old, source_id="src:dr", source_version="v1", source_hash=h, rights_ref="rights:own")
        sref = store.stage_bytes(
            pool, worker_old, task_id=tid, data=data, rights_ref="rights:own", classification="INTERNAL",
            direct_sources=[{"source_id": "src:dr", "source_version": "v1"}], ingestion_evidence_ref="ev:dr",
        )
        register_artifact(
            pool, worker_old, request_id=uuid.uuid4(), idempotency_key="art:dr", expected_version=0,
            task_id=tid, logical_id=uuid.uuid4(), content_hash=h, storage_ref=sref,
            rights_ref="rights:own", classification="INTERNAL", staging_store=store,
        )
        prep = prepare_action(
            pool, worker_old, request_id=uuid.uuid4(), idempotency_key="p:dr", expected_version=0,
            step_id=step_id, capability_ref="mcp:pub@1", business_key="bk-dr", target_ref="acct:dr", params={"k": 1},
        )
        act_id = uuid.UUID(prep["action_id"])
        appr = approve_action(
            pool, founder_old, request_id=uuid.uuid4(), idempotency_key="ap:dr", expected_version=0,
            action_id=act_id, params_hash=prep["params_hash"], scope_ref="pub", remaining=1, expires_at=dl,
        )
        comm = commit_action(
            pool, worker_old, request_id=uuid.uuid4(), idempotency_key="cm:dr", expected_version=1,
            action_id=act_id, approval_id=uuid.UUID(appr["approval_id"]),
            lease_id=uuid.UUID(cl["lease_id"]), reservation_id=uuid.UUID(cl["reservation_id"]),
            provider_account="pub:dr",
        )
        handoff_and_dispatch(
            pool, worker_old, attempt_id=uuid.UUID(comm["attempt_id"]),
            provider_fn=lambda _: (_ for _ in ()).throw(TimeoutError("primary site crashed")),
        )

        # 1. Capture backup manifest: MUST NOT contain raw Bearer tokens/secrets!
        manifest = capture_backup_manifest(pool, founder_old, backup_ref="bk-2026-11-29T20:00Z")
        assert manifest["contains_secrets"] is False
        assert boot.founder_token not in str(manifest)
        assert worker_old_tok not in str(manifest)
        assert manifest["artifact_count"] == 1
        assert manifest["inflight_unknown_actions"] == 1

        # 2. SR-09 Negative Case: Attempting recovery WITHOUT proving old site is fenced -> stays READ_ONLY_BLOCKED, egress_open=False!
        blocked = execute_dr_recovery(
            pool, founder_old,
            backup_manifest=manifest,
            staging_store=store,
            old_site_fenced=False,
            old_site_fence_evidence=None,
        )
        assert blocked["state"] == "READ_ONLY_BLOCKED"
        assert blocked["egress_open"] is False

        # 3. SR-09 Full DR Recovery with old-site fence proof + late post-backup action receipt & provider bill!
        rec = execute_dr_recovery(
            pool, founder_old,
            backup_manifest=manifest,
            staging_store=store,
            old_site_fenced=True,
            old_site_fence_evidence="firewall-isolated+old-k8s-terminated",
            post_backup_action_receipts=[
                {
                    "action_id": str(act_id),
                    "attempt_id": comm["attempt_id"],
                    "provider_account": "pub:dr",
                    "receipt_key": "late-remote-ok-1",
                    "evidence_ref": "ev:provider-audit-dr",
                    "outcome": "EFFECT_CONFIRMED",
                }
            ],
            post_backup_bills=[
                {
                    "provider_account": "pub:dr",
                    "bill_line": "dr-bill-line-1",
                    "unit": "micro-USD",
                    "amount": 400,
                    "evidence_ref": "ev:provider-bill-dr",
                    "reservation_id": cl["reservation_id"],
                }
            ],
        )
        assert rec["state"] == "COMPLETED"
        assert rec["egress_open"] is True
        assert rec["replay_egress_disabled"] is True
        assert rec["new_recovery_epoch"] == rec["prior_recovery_epoch"] + 1
        assert rec["artifacts_verified"] == 1
        assert rec["inflight_actions_reconciled"] == 1
        assert rec["inflight_bills_reconciled"] == 1
        assert rec["rpo_seconds"] >= 0.0
        assert rec["rto_seconds"] >= 0.0
        assert rec["reissued_founder_token"] != boot.founder_token

        # 4. G21 Old-site resurrection defense: EVERY old-site Bearer token (old founder AND old worker!) MUST NOW BE REJECTED!
        with pytest.raises(OpcError) as old_w_err:
            authenticate_bearer(pool, worker_old_tok)
        assert old_w_err.value.code == "PERMISSION_DENIED"

        with pytest.raises(OpcError) as old_f_err:
            authenticate_bearer(pool, boot.founder_token)
        assert old_f_err.value.code == "PERMISSION_DENIED"

        # 5. Freshly reissued Founder token at new recovery_epoch works cleanly, active old leases are fenced, action is SUCCEEDED!
        founder_new = authenticate_bearer(pool, rec["reissued_founder_token"])
        with pool.tenant_transaction(boot.company_id) as conn:
            active_leases = conn.execute("SELECT count(*) FROM opc.lease WHERE active").fetchone()[0]
            act_state = conn.execute("SELECT state FROM opc.action_intent WHERE id = %s", (act_id,)).fetchone()[0]
            settled_bills = conn.execute("SELECT count(*) FROM opc.usage_entry WHERE bill_line = 'dr-bill-line-1'").fetchone()[0]
            assert active_leases == 0
            assert act_state == "SUCCEEDED"
            assert settled_bills == 1
    finally:
        pool.close()
