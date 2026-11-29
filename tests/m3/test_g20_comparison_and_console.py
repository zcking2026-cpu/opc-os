"""M3 PK14 / G20 & M27: Comparability Pre-Check, Before/After Study, Media Publish Loop, Weekly Digest & Founder Console UI/API."""
from __future__ import annotations

import datetime
import pathlib
import uuid

from fastapi.testclient import TestClient

from opc_os.api.app import create_app
from opc_os.artifacts.staging import StagingStore
from opc_os.auth.bootstrap import bootstrap_company
from opc_os.auth.service import authenticate_bearer
from opc_os.console.comparison import (
    create_comparison_study,
    evaluate_comparison_study,
    record_comparison_week,
)
from opc_os.console.service import get_console_overview, get_weekly_digest
from opc_os.db.pool import DbPoolManager
from opc_os.evolution.experience import (
    configure_thresholds,
    evaluate_and_update_experience,
    propose_or_apply_adjustment,
    record_experience,
)
from opc_os.gateways.model_gateway import DeterministicStubAdapter
from opc_os.media.workflow import run_media_production_cycle
from opc_os.org.tree import install_preset_v1_organizations


def test_g20_comparability_gate_blocks_output_drop_and_passes_valid_reduction(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="G20StudyCo")
        founder = authenticate_bearer(pool, boot.founder_token)

        # Study with N=8 min weekly deliverables, delta=20% (2000 bps), cap=60 min/week
        study = create_comparison_study(
            pool, founder,
            name="Media Before/After Study",
            account_ref="wechat:opc-main",
            deliverable_category="daily_ai_digest",
            quality_rubric_version="rubric:v1",
            min_weekly_deliverables=8,
            max_relative_delta_bps=2000,
            min_weeks_per_phase=2,
            cost_unit="micro-USD",
            weekly_founder_minutes_cap=60,
            minutes_method_ref="console_timer:v1",
        )
        sid = uuid.UUID(study["study_id"])

        # 1. Output-drop negative case (spec example: Base 10/100min vs Closed 2/60min -> MUST be INSUFFICIENT_EVIDENCE!)
        for idx, wk in [(1, "2026-W41"), (2, "2026-W42")]:
            record_comparison_week(
                pool, founder, study_id=sid, phase="BASELINE", week_key=wk, week_index=idx,
                quality_rubric_version="rubric:v1", attempts=11, qualified_deliverables=10,
                failed_count=1, unknown_count=0, allocated_cost_micro=500_000, unallocated_cost_micro=0,
                founder_minutes=100, business_metrics={"views": 5000}, evidence_ref=f"ev:{wk}",
            )
        for idx, wk in [(1, "2026-W43"), (2, "2026-W44")]:
            record_comparison_week(
                pool, founder, study_id=sid, phase="CLOSED_LOOP", week_key=wk, week_index=idx,
                quality_rubric_version="rubric:v1", attempts=3, qualified_deliverables=2,
                failed_count=1, unknown_count=0, allocated_cost_micro=100_000, unallocated_cost_micro=0,
                founder_minutes=60, business_metrics={"views": 1200}, evidence_ref=f"ev:{wk}",
            )

        bad_eval = evaluate_comparison_study(pool, founder, study_id=sid, experience_loop_traceable=True)
        assert bad_eval["verdict"] == "INSUFFICIENT_EVIDENCE"
        assert bad_eval["comparable"] is False
        assert any("min_weekly_deliverables" in r for r in bad_eval["comparability_issues"])
        # Over-cap check: 2 consecutive baseline weeks exceeded 60 min cap -> simplification proposal generated!
        assert len(bad_eval["simplification_proposals"]) >= 1

        # 2. Comparable valid reduction study -> PASS!
        study2 = create_comparison_study(
            pool, founder,
            name="Media Valid Study",
            account_ref="wechat:opc-main",
            deliverable_category="daily_ai_digest",
            quality_rubric_version="rubric:v1",
            min_weekly_deliverables=8,
            max_relative_delta_bps=2000,
            min_weeks_per_phase=2,
            cost_unit="micro-USD",
            weekly_founder_minutes_cap=60,
            minutes_method_ref="console_timer:v1",
        )
        sid2 = uuid.UUID(study2["study_id"])
        for idx, wk, mins in [(1, "2026-W45", 55), (2, "2026-W46", 50)]:
            record_comparison_week(
                pool, founder, study_id=sid2, phase="BASELINE", week_key=wk, week_index=idx,
                quality_rubric_version="rubric:v1", attempts=11, qualified_deliverables=10,
                failed_count=1, unknown_count=0, allocated_cost_micro=400_000, unallocated_cost_micro=50_000,
                founder_minutes=mins, business_metrics={"views": 4000, "followers_delta": 50}, evidence_ref=f"ev:{wk}",
            )
        for idx, wk, mins in [(1, "2026-W47", 28), (2, "2026-W48", 22)]:
            record_comparison_week(
                pool, founder, study_id=sid2, phase="CLOSED_LOOP", week_key=wk, week_index=idx,
                quality_rubric_version="rubric:v1", attempts=11, qualified_deliverables=10,
                failed_count=0, unknown_count=1, allocated_cost_micro=360_000, unallocated_cost_micro=0,
                founder_minutes=mins, business_metrics={"views": 3800, "followers_delta": 40}, evidence_ref=f"ev:{wk}",
            )

        ok_eval = evaluate_comparison_study(pool, founder, study_id=sid2, experience_loop_traceable=True)
        assert ok_eval["comparable"] is True
        assert ok_eval["verdict"] == "PASSED"
        assert ok_eval["baseline"]["avg_weekly_minutes"] == 52.5
        assert ok_eval["closed_loop"]["avg_weekly_minutes"] == 25.0
        # Unallocated cost is explicitly disclosed & included in known total!
        assert ok_eval["baseline"]["known_total_cost_micro"] == 900_000
        assert ok_eval["baseline"]["unallocated_cost_micro"] == 100_000
        # Business metrics reported separately even though views slightly dipped -> still PASSED!
        assert ok_eval["business_metrics_report"]["closed_loop"]["views"] == 7600
    finally:
        pool.close()


def test_media_vertical_loop_with_direction_grant_sensitive_fallback_and_console_ui(
    fresh_db: dict[str, str], tmp_path: pathlib.Path,
) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        store = StagingStore(tmp_path / "staging")
        app = create_app(pool=pool, staging_store=store)
        client = TestClient(app)

        boot = client.post("/v1/admin/bootstrap", json={"company_name": "MediaConsoleCo", "weekly_founder_minutes_cap": 45}).json()
        f_headers = {"Authorization": f"Bearer {boot['founder_token']}"}
        founder = authenticate_bearer(pool, boot["founder_token"])
        preset = client.post(
            "/v1/orgs/install-preset", headers=f_headers,
            json={"root_org_id": boot["root_org_id"], "budget_account_id": boot["budget_account_id"]},
        ).json()
        media_auth = authenticate_bearer(pool, preset["principals"]["media_agent"]["token"])
        verifier_auth = authenticate_bearer(pool, preset["principals"]["verifier_agent"]["token"])

        # Configure thresholds & establish a Level 1 experience + a pending Level 3 proposal
        configure_thresholds(
            pool, founder, min_samples=3, improve_threshold_bps=500, degrade_threshold_bps=500,
            observation_window_days=14, reason="init",
        )
        exp = record_experience(
            pool, media_auth, claim="Use concise numbered headlines",
            scope={"platform": "wechat"}, adjustment_level=1,
            evidence_refs={"samples": 5}, sample_count=5, baseline_metric_bps=300, observed_metric_bps=420, delta_bps=4000,
        )
        propose_or_apply_adjustment(
            pool, media_auth, level=1, category="title_style", title="Numbered headlines",
            target_scope={"platform": "wechat"}, experience_id=uuid.UUID(exp["experience_id"]), week_key="2026-W49",
        )
        l3 = propose_or_apply_adjustment(
            pool, media_auth, level=3, category="new_platform", title="Open Xiaohongshu account",
            target_scope={"platform": "xhs"}, hypothesis="Expand reach", week_key="2026-W49",
        )

        # Run vertical media workflow:
        # 1) Routine post with DirectionGrant -> auto-publishes after independent M33 verifier passes!
        published_log: list[dict] = []
        r_auto = run_media_production_cycle(
            pool, founder_auth=founder, media_auth=media_auth, verifier_auth=verifier_auth,
            staging_store=store, budget_account_id=uuid.UUID(boot["budget_account_id"]),
            topic="Weekly AI Engineering Notes", platform="wechat", direction="ai_engineering",
            style_version="v1", use_direction_grant=True,
            writer_adapter=DeterministicStubAdapter(fixed_output="1. Key AI runtime insights\n2. Deterministic kernels."),
            verifier_adapter=DeterministicStubAdapter(fixed_output='{"approved": true, "sensitive": false, "notes": "clean"}'),
            publisher_fn=lambda payload: (published_log.append(payload), {"remote_post_id": "post-001"})[1],
            experience_ids=[uuid.UUID(exp["experience_id"])],
        )
        assert r_auto["publish_status"] == "PUBLISHED"
        assert r_auto["task_status"] == "COMPLETED"
        assert len(published_log) == 1
        assert len(r_auto["traced_experiences"]) == 1

        # 2) Sensitive topic -> MUST fall back to DRAFT / PENDING_FOUNDER_APPROVAL even when DirectionGrant exists!
        r_sens = run_media_production_cycle(
            pool, founder_auth=founder, media_auth=media_auth, verifier_auth=verifier_auth,
            staging_store=store, budget_account_id=uuid.UUID(boot["budget_account_id"]),
            topic="Controversial politics & financial advice", platform="wechat", direction="ai_engineering",
            style_version="v1", use_direction_grant=True,
            writer_adapter=DeterministicStubAdapter(fixed_output="Draft discussing controversial investment policy."),
            verifier_adapter=DeterministicStubAdapter(fixed_output='{"approved": true, "sensitive": true, "notes": "sensitive topic"}'),
            publisher_fn=lambda payload: (published_log.append(payload), {"remote_post_id": "should-not-happen"})[1],
        )
        assert r_sens["publish_status"] == "PENDING_FOUNDER_APPROVAL"
        assert len(published_log) == 1  # Zero unauthorized external publish!

        # 3) Founder Console REST endpoints + Web UI
        ov = client.get("/v1/console/overview", headers=f_headers)
        assert ov.status_code == 200, ov.text
        ov_data = ov.json()
        assert len(ov_data["pending_adjustments"]) == 1
        assert ov_data["pending_adjustments"][0]["id"] == l3["proposal_id"]

        dig = client.get("/v1/console/weekly-digest", params={"week_key": "2026-W49"}, headers=f_headers)
        assert dig.status_code == 200, dig.text
        ddata = dig.json()
        assert len(ddata["level1_changes"]) == 1
        assert len(ddata["pending_level3_proposals"]) == 1
        assert len(ddata["experience_changes"]["established"]) == 1

        # Approve Level 3 proposal via HTTP
        dec = client.post(
            f"/v1/evolution/adjustments/{l3['proposal_id']}:decide",
            headers=f_headers,
            json={"approve": True, "reason": "founder approved expansion"},
        )
        assert dec.status_code == 200, dec.text
        assert dec.json()["status"] == "APPROVED"

        # Verify built-in Founder Console HTML Web UI renders cleanly
        ui = client.get("/console")
        assert ui.status_code == 200
        assert "OPC OS" in ui.text
        assert "/v1/console/overview" in ui.text
    finally:
        pool.close()
