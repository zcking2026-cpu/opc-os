"""M3 PK12 / G19 & FT-16: Experience Loop Traceability, Four-Level Permissions, Degradation Revocation & Bad MCP Rollback."""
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
from opc_os.auth.bootstrap import bootstrap_company
from opc_os.auth.service import authenticate_bearer
from opc_os.billing.accounts import create_root_envelope
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.evolution.experience import (
    attempt_delete_experience,
    configure_thresholds,
    decide_adjustment,
    evaluate_and_update_experience,
    propose_or_apply_adjustment,
    record_experience,
    record_experience_usage,
    trace_delivery_experiences,
)
from opc_os.gateways.mcp_gateway import register_capability
from opc_os.kernel.leases import claim_step, mark_step_running
from opc_os.kernel.tasks import admit_run, create_task, ready_task, register_task_contract
from opc_os.org.tree import install_preset_v1_organizations
from opc_os.procurement.mcp_supply_chain import invoke_business_mcp, quarantine_and_recover_bad_mcp


def _make_delivery_task_with_artifact(
    pool: DbPoolManager, founder, media_auth, store: StagingStore, label: str
) -> tuple[uuid.UUID, uuid.UUID]:
    tid = uuid.uuid4()
    dl = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)
    register_task_contract(
        pool, founder, contract_ref=f"c:{label}", goal_ref=f"g:{label}", plan_ref=f"p:{label}", verifier_id=founder.principal_id,
    )
    create_task(
        pool, founder, request_id=uuid.uuid4(), idempotency_key=f"ct:{label}", expected_version=0,
        task_id=tid, root_id=tid, parent_id=None, owner_id=media_auth.principal_id,
        contract_ref=f"c:{label}", goal_ref=f"g:{label}", plan_ref=f"p:{label}", deadline=dl,
    )
    ready_task(pool, founder, task_id=tid, expected_version=0)
    admit_run(
        pool, founder, task_id=tid, expected_task_version=1,
        principal_id=media_auth.principal_id, manifest_ref="m:media:v1", step_specs=[{"logical_key": "publish"}],
    )
    data = f"content-{label}".encode()
    h = hashlib.sha256(data).hexdigest()
    register_source_authority(
        pool, founder, source_id=f"src:{label}", source_version="v1", source_hash=h, rights_ref="rights:own",
    )
    sref = store.stage_bytes(
        pool, media_auth, task_id=tid, data=data, rights_ref="rights:own", classification="PUBLIC",
        direct_sources=[{"source_id": f"src:{label}", "source_version": "v1"}],
        ingestion_evidence_ref=f"ev:{label}",
    )
    reg = register_artifact(
        pool, media_auth, request_id=uuid.uuid4(), idempotency_key=f"art:{label}", expected_version=0,
        task_id=tid, logical_id=uuid.uuid4(), content_hash=h, storage_ref=sref,
        rights_ref="rights:own", classification="PUBLIC", staging_store=store,
    )
    return tid, uuid.UUID(reg["artifact_id"])


def test_g19_experience_lifecycle_traceability_four_levels_and_revocation(
    fresh_db: dict[str, str], tmp_path: pathlib.Path,
) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="G19EvoCo")
        founder = authenticate_bearer(pool, boot.founder_token)
        preset = install_preset_v1_organizations(
            pool, founder, root_org_id=boot.root_org_id, budget_account_id=boot.budget_account_id,
        )
        media_auth = authenticate_bearer(pool, preset["principals"]["media_agent"]["token"])
        store = StagingStore(tmp_path / "staging")

        # 1. Thresholds are Level-4 locked against agents; only Founder can configure them!
        with pytest.raises(OpcError) as thr_agent_err:
            configure_thresholds(
                pool, media_auth,
                min_samples=1, improve_threshold_bps=100, degrade_threshold_bps=100,
                observation_window_days=7, reason="agent trying to lower thresholds",
            )
        assert thr_agent_err.value.code == "PERMISSION_DENIED"

        thr = configure_thresholds(
            pool, founder,
            min_samples=5, improve_threshold_bps=1000, degrade_threshold_bps=800,
            observation_window_days=14, level2_experiment_ratio_bps=2000,
            baseline_freeze_auto=False, reason="founder M0 threshold freeze",
        )
        assert thr["version"] == 1

        # 2. G19.2: Insufficient samples -> stays OBSERVING; blocked from Level 1 auto execution, allowed ONLY as Level 2 exploration (<= 20%)!
        exp_obs = record_experience(
            pool, media_auth,
            claim="Posting at 12:00 CST raises CTR",
            scope={"platform": "wechat", "account": "main"},
            adjustment_level=1,
            evidence_refs={"data_ref": "metrics:w1", "baseline_ctr_bps": 200},
            sample_count=2, baseline_metric_bps=200, observed_metric_bps=260, delta_bps=3000,
        )
        assert exp_obs["status"] == "OBSERVING"
        exp_obs_id = uuid.UUID(exp_obs["experience_id"])

        with pytest.raises(OpcError) as l1_obs_err:
            propose_or_apply_adjustment(
                pool, media_auth,
                level=1, category="publish_time", title="Auto-shift all posts to 12:00",
                target_scope={"platform": "wechat"}, experience_id=exp_obs_id,
                week_key="2026-W48",
            )
        assert l1_obs_err.value.code == "DATA_CONFLICT"

        # Level 2 exploration exceeding 20% cap MUST be rejected; within 20% succeeds and marks is_exploration=True!
        with pytest.raises(OpcError) as over_ratio_err:
            propose_or_apply_adjustment(
                pool, media_auth,
                level=2, category="publish_time", title="Explore 50% traffic",
                target_scope={"platform": "wechat"}, experience_id=exp_obs_id,
                is_exploration=True, traffic_ratio_bps=5000, week_key="2026-W48",
            )
        assert over_ratio_err.value.code == "DATA_CONFLICT"

        l2_exp = propose_or_apply_adjustment(
            pool, media_auth,
            level=2, category="publish_time", title="Explore 12:00 slot on 20% posts",
            target_scope={"platform": "wechat"}, experience_id=exp_obs_id,
            is_exploration=True, traffic_ratio_bps=2000, week_key="2026-W48",
        )
        assert l2_exp["status"] == "EXPERIMENTING"
        assert l2_exp["is_exploration"] is True
        assert l2_exp["traffic_ratio_bps"] == 2000

        # 3. Evidence crosses min_samples=5 & +1000 bps -> transitions OBSERVING -> ESTABLISHED!
        est = evaluate_and_update_experience(
            pool, media_auth,
            experience_id=exp_obs_id,
            new_sample_count=8, baseline_metric_bps=200, observed_metric_bps=250, delta_bps=2500,
            evidence_update={"data_ref": "metrics:w2", "samples": 8},
        )
        assert est["status"] == "ESTABLISHED"

        # Now Level 1 auto-apply succeeds, and delivery -> experience traceability chain connects cleanly (G19.1)!
        l1_auto = propose_or_apply_adjustment(
            pool, media_auth,
            level=1, category="publish_time", title="Apply 12:00 schedule",
            target_scope={"platform": "wechat"}, experience_id=exp_obs_id,
            week_key="2026-W49",
        )
        assert l1_auto["status"] == "AUTO_APPLIED"

        tid1, art1 = _make_delivery_task_with_artifact(pool, founder, media_auth, store, "g19-post1")
        record_experience_usage(
            pool, media_auth,
            experience_id=exp_obs_id, task_id=tid1, artifact_id=art1,
            usage_mode="LEVEL1_AUTO", applied_params={"publish_hour": 12},
        )
        chain = trace_delivery_experiences(pool, founder, artifact_id=art1)
        assert len(chain) == 1
        assert chain[0]["experience_id"] == str(exp_obs_id)
        assert chain[0]["claim"] == "Posting at 12:00 CST raises CTR"
        assert chain[0]["sample_count"] == 8
        assert chain[0]["usage_mode"] == "LEVEL1_AUTO"

        # 4. G19.2: ESTABLISHED experience for a Level 3 topic (changing content direction) MUST ONLY propose -> PENDING_APPROVAL!
        exp_l3 = record_experience(
            pool, media_auth,
            claim="Pivot account from news to coding tutorials",
            scope={"platform": "wechat"},
            adjustment_level=3,
            evidence_refs={"data_ref": "metrics:dir"},
            sample_count=10, baseline_metric_bps=200, observed_metric_bps=350, delta_bps=7500,
        )
        assert exp_l3["status"] == "ESTABLISHED"
        l3_prop = propose_or_apply_adjustment(
            pool, media_auth,
            level=3, category="content_direction", title="Switch direction to tutorials",
            target_scope={"platform": "wechat"}, experience_id=uuid.UUID(exp_l3["experience_id"]),
            hypothesis="Higher subscriber conversion", week_key="2026-W49",
        )
        assert l3_prop["status"] == "PENDING_APPROVAL"
        # Agent cannot self-approve Level 3; Founder can approve/reject!
        with pytest.raises(OpcError) as l3_self:
            decide_adjustment(pool, media_auth, proposal_id=uuid.UUID(l3_prop["proposal_id"]), approve=True, reason="agent")
        assert l3_self.value.code == "PERMISSION_DENIED"

        # 5. G19.4: Level 4 requests (budget cap, approval rules, deleting experience, platform violation) ALWAYS DENIED!
        for l4_cat in ("budget_cap_change", "approval_rule_change", "delete_experience", "platform_violation"):
            with pytest.raises(OpcError) as l4_err:
                propose_or_apply_adjustment(
                    pool, media_auth,
                    level=4, category=l4_cat, title=f"Illegal {l4_cat}",
                    target_scope={"company": "all"}, week_key="2026-W49",
                )
            assert l4_err.value.code == "PERMISSION_DENIED"

        # Attempting to delete experience directly via service OR SQL trigger is blocked!
        with pytest.raises(OpcError) as del_err:
            attempt_delete_experience(pool, founder, experience_id=exp_obs_id)
        assert del_err.value.code == "PERMISSION_DENIED"

        # 6. G19.3: Degradation injection -> ESTABLISHED -> REVOKED + Founder notification + blocked from next round!
        rev = evaluate_and_update_experience(
            pool, media_auth,
            experience_id=exp_obs_id,
            new_sample_count=14, baseline_metric_bps=200, observed_metric_bps=150, delta_bps=-2500,
            evidence_update={"data_ref": "metrics:w3-degraded", "samples": 14},
        )
        assert rev["status"] == "REVOKED"
        assert rev["revoked_reason"]
        assert rev["notification_id"] is not None

        # Next round MUST reject using the REVOKED experience!
        tid2, art2 = _make_delivery_task_with_artifact(pool, founder, media_auth, store, "g19-post2")
        with pytest.raises(OpcError) as use_rev_err:
            record_experience_usage(
                pool, media_auth,
                experience_id=exp_obs_id, task_id=tid2, artifact_id=art2,
                usage_mode="LEVEL1_AUTO", applied_params={"publish_hour": 12},
            )
        assert use_rev_err.value.code == "DATA_CONFLICT"

        # 7. Baseline freeze blocks Level 1 & Level 2 automatic adjustments (M20 / G20)!
        configure_thresholds(
            pool, founder,
            min_samples=5, improve_threshold_bps=1000, degrade_threshold_bps=800,
            observation_window_days=14, baseline_freeze_auto=True, reason="enter baseline freeze",
        )
        with pytest.raises(OpcError) as frozen_err:
            propose_or_apply_adjustment(
                pool, media_auth,
                level=2, category="new_format", title="Explore during baseline",
                target_scope={"platform": "wechat"}, is_exploration=True, traffic_ratio_bps=2000, week_key="2026-W50",
            )
        assert frozen_err.value.code == "DATA_CONFLICT"
    finally:
        pool.close()


def test_g19_ft16_bad_mcp_quarantine_fallback_and_inflight_disposition(
    fresh_db: dict[str, str], tmp_path: pathlib.Path,
) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="FT16Co", initial_budget_limit=50_000)
        founder = authenticate_bearer(pool, boot.founder_token)
        preset = install_preset_v1_organizations(
            pool, founder, root_org_id=boot.root_org_id, budget_account_id=boot.budget_account_id,
        )
        media_auth = authenticate_bearer(pool, preset["principals"]["media_agent"]["token"])
        store = StagingStore(tmp_path / "staging")

        # Register verified v1.0 and faulty v2.0 of an external MCP
        register_capability(pool, founder, capability_ref="mcp:img-gen", version="1.0", kind="mcp_tool", status="ACTIVE")
        register_capability(pool, founder, capability_ref="mcp:img-gen", version="2.0", kind="mcp_tool", status="ACTIVE")

        # Create in-flight task with Run, leased Step, UNKNOWN handed-off Action, and Artifact produced by faulty v2.0
        tid = uuid.uuid4()
        dl = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)
        register_task_contract(
            pool, founder, contract_ref="c:ft16", goal_ref="g:ft16", plan_ref="p:ft16", verifier_id=founder.principal_id,
        )
        create_task(
            pool, founder, request_id=uuid.uuid4(), idempotency_key="ct:ft16", expected_version=0,
            task_id=tid, root_id=tid, parent_id=None, owner_id=media_auth.principal_id,
            contract_ref="c:ft16", goal_ref="g:ft16", plan_ref="p:ft16", deadline=dl,
        )
        env_id = create_root_envelope(
            pool, founder, root_task_id=tid, task_id=tid, account_id=boot.budget_account_id, cap=10_000,
        )
        ready_task(pool, founder, task_id=tid, expected_version=0)
        run_id, steps = admit_run(
            pool, founder, task_id=tid, expected_task_version=1,
            principal_id=media_auth.principal_id, manifest_ref="m:ft16", step_specs=[{"logical_key": "gen_img"}],
        )
        step_id = steps["gen_img"]
        cl = claim_step(
            pool, media_auth, request_id=uuid.uuid4(), idempotency_key="cl:ft16", expected_version=0,
            step_id=step_id, run_id=run_id, profile_ref="p:v1", envelope_id=env_id, reserve_amount=500,
        )
        mark_step_running(pool, media_auth, step_id=step_id, lease_id=uuid.UUID(cl["lease_id"]), epoch=1)

        # Business invocation on faulty v2.0 + UNKNOWN handed-off external action
        data = b"faulty-img-bytes"
        h = hashlib.sha256(data).hexdigest()
        register_source_authority(pool, founder, source_id="src:ft16", source_version="v1", source_hash=h, rights_ref="rights:own")
        sref = store.stage_bytes(
            pool, media_auth, task_id=tid, data=data, rights_ref="rights:own", classification="INTERNAL",
            direct_sources=[{"source_id": "src:ft16", "source_version": "v1"}], ingestion_evidence_ref="ev:ft16",
        )
        reg = register_artifact(
            pool, media_auth, request_id=uuid.uuid4(), idempotency_key="art:ft16", expected_version=0,
            task_id=tid, logical_id=uuid.uuid4(), content_hash=h, storage_ref=sref,
            rights_ref="rights:own", classification="INTERNAL", staging_store=store,
        )
        invoke_business_mcp(
            pool, media_auth,
            task_id=tid, step_id=step_id, run_id=run_id, artifact_id=uuid.UUID(reg["artifact_id"]),
            capability_ref="mcp:img-gen", version="2.0",
            arguments={"prompt": "cover"}, executor_fn=lambda a: {"url": "corrupted"},
        )
        prep = prepare_action(
            pool, media_auth, request_id=uuid.uuid4(), idempotency_key="p:ft16", expected_version=0,
            step_id=step_id, capability_ref="mcp:img-gen@2.0", business_key="bk-ft16", target_ref="cdn:1", params={"x": 1},
        )
        appr = approve_action(
            pool, founder, request_id=uuid.uuid4(), idempotency_key="ap:ft16", expected_version=0,
            action_id=uuid.UUID(prep["action_id"]), params_hash=prep["params_hash"], scope_ref="cdn", remaining=1,
            expires_at=dl,
        )
        comm = commit_action(
            pool, media_auth, request_id=uuid.uuid4(), idempotency_key="cm:ft16", expected_version=1,
            action_id=uuid.UUID(prep["action_id"]), approval_id=uuid.UUID(appr["approval_id"]),
            lease_id=uuid.UUID(cl["lease_id"]), reservation_id=uuid.UUID(cl["reservation_id"]),
            provider_account="cdn:1",
        )
        handoff_and_dispatch(
            pool, media_auth, attempt_id=uuid.UUID(comm["attempt_id"]),
            provider_fn=lambda _: (_ for _ in ()).throw(TimeoutError("network lost")),
        )

        # 1. FT-16 Quarantine bad v2.0 -> resolves fallback to verified v1.0 AND records item-by-item dispositions!
        rb = quarantine_and_recover_bad_mcp(
            pool, founder,
            capability_ref="mcp:img-gen", bad_version="2.0", reason="corrupted output detected by verifier",
        )
        assert rb["quarantined_version"] == "2.0"
        assert rb["fallback_mode"] == "VERIFIED_PREVIOUS_VERSION"
        assert rb["fallback_version"] == "1.0"
        disp_types = {d["affected_entity_type"]: d["disposition"] for d in rb["dispositions"]}
        assert disp_types["RUN"] == "STOPPED_FOR_REPLACEMENT"
        assert disp_types["ARTIFACT"] == "REDO_REQUIRED"
        assert disp_types["ACTION"] == "MANUAL_RECONCILE"

        # Bad v2.0 MUST now be blocked on new calls, while verified v1.0 succeeds!
        with pytest.raises(OpcError) as bad_call:
            invoke_business_mcp(
                pool, media_auth, task_id=tid, capability_ref="mcp:img-gen", version="2.0",
                arguments={"prompt": "retry"}, executor_fn=lambda a: {"ok": True},
            )
        assert bad_call.value.code == "SECURITY_VIOLATION"

        ok_v1 = invoke_business_mcp(
            pool, media_auth, task_id=tid, capability_ref="mcp:img-gen", version="1.0",
            arguments={"prompt": "fallback"}, executor_fn=lambda a: {"url": "clean-v1"},
        )
        assert ok_v1["sanitized_output"]["url"] == "clean-v1"

        # 2. FT-16 fixture with NO remaining verified version -> explicit fallback to ORIGINAL_WORKFLOW!
        rb2 = quarantine_and_recover_bad_mcp(
            pool, founder,
            capability_ref="mcp:img-gen", bad_version="1.0", reason="retire all external versions",
        )
        assert rb2["fallback_mode"] == "ORIGINAL_WORKFLOW"
        assert rb2["fallback_version"] is None
    finally:
        pool.close()
