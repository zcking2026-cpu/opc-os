"""M4 PK15/PK16 / G22 & M33 Governance: Commitments, Real vs Simulated Revenue, Refunds, Decision/Initiative/Project Protocols & API."""
from __future__ import annotations

import datetime
import pathlib
import uuid

import pytest
from fastapi.testclient import TestClient

from opc_os.api.app import create_app
from opc_os.artifacts.staging import StagingStore
from opc_os.auth.bootstrap import bootstrap_company, create_principal_with_token
from opc_os.auth.service import authenticate_bearer, issue_grant
from opc_os.commerce.ledger import (
    advance_revenue_stage,
    create_customer_commitment,
    get_commercial_summary,
    handover_commitment,
    record_refund,
    record_revenue,
    verify_org_can_retire,
)
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.governance.operations import (
    approve_initiative_proposal,
    create_decision_case,
    create_project,
    decide_case,
    record_decision_outcome,
    submit_decision_opinion,
    submit_initiative_proposal,
    transition_project,
)
from opc_os.org.tree import install_preset_v1_organizations


def test_g22_commitments_real_vs_simulated_revenue_budget_isolation_and_refunds(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="G22BizCo", initial_budget_limit=10_000_000)
        founder = authenticate_bearer(pool, boot.founder_token)
        preset = install_preset_v1_organizations(
            pool, founder, root_org_id=boot.root_org_id, budget_account_id=boot.budget_account_id,
        )
        media_org = uuid.UUID(preset["orgs"]["Media"])
        exec_org = uuid.UUID(preset["orgs"]["Executive"])
        media_pid = uuid.UUID(preset["principals"]["media_agent"]["principal_id"])
        exec_pid = uuid.UUID(preset["principals"]["executive_agent"]["principal_id"])
        media_auth = authenticate_bearer(pool, preset["principals"]["media_agent"]["token"])
        now = datetime.datetime.now(datetime.timezone.utc)
        dl = now + datetime.timedelta(days=14)

        # 1. AC-M22: Unauthorized agent attempting to make a CustomerCommitment MUST be blocked!
        with pytest.raises(OpcError) as unauth_err:
            create_customer_commitment(
                pool, media_auth,
                customer_ref="cust:acme", promised_scope="10 sponsored posts",
                authority_ref="auth:self-made", accountable_owner=media_pid,
                org_id=media_org, deadline=dl,
            )
        assert unauth_err.value.code == "PERMISSION_DENIED"

        # Issue real scoped grant -> Founder creates authorized commitment
        grant_id = issue_grant(
            pool, founder, principal_id=media_pid, scope_ref="commerce:commit",
            purpose="customer_commitment", expires_at=dl,
        )
        comm = create_customer_commitment(
            pool, founder,
            customer_ref="cust:acme", promised_scope="Monthly newsletter sponsorship",
            authority_ref=f"grant:{grant_id}", grant_id=grant_id,
            accountable_owner=media_pid, org_id=media_org, deadline=dl,
            refund_policy={"pro_rata": True},
        )
        comm_id = uuid.UUID(comm["commitment_id"])

        # 2. AC-M22: Retiring org with active unfulfilled commitment MUST be blocked until handover!
        with pytest.raises(OpcError) as ret_err:
            verify_org_can_retire(pool, founder, org_id=media_org)
        assert ret_err.value.code == "DATA_CONFLICT"

        # Handover commitment to Executive org -> Media org can now cleanly retire!
        ho = handover_commitment(
            pool, founder, commitment_id=comm_id, new_owner_id=exec_pid, new_org_id=exec_org, reason="org sunset",
        )
        assert ho["accountable_owner"] == str(exec_pid)
        assert verify_org_can_retire(pool, founder, org_id=media_org)["can_retire"] is True

        # 3. G22 & AC-M21: Simulated revenue CANNOT be promoted to SETTLED or CASH_RECEIVED, and NEVER inflates budget cap!
        sim = record_revenue(
            pool, founder, commitment_id=comm_id, customer_ref="cust:acme",
            provider_account="sim:forecast", unit="micro-USD", amount_micro=5_000_000,
            stage="ESTIMATED", is_simulated=True,
        )
        with pytest.raises(OpcError) as sim_err:
            advance_revenue_stage(
                pool, founder, revenue_id=uuid.UUID(sim["revenue_id"]),
                new_stage="CASH_RECEIVED", payment_evidence_ref="fake-receipt",
            )
        assert sim_err.value.code == "DATA_CONFLICT"

        # Real revenue: CONTRACTED -> SETTLED -> CASH_RECEIVED (with verified payment evidence!)
        real = record_revenue(
            pool, founder, commitment_id=comm_id, customer_ref="cust:acme",
            provider_account="stripe:acct-1", unit="micro-USD", amount_micro=2_000_000,
            stage="CONTRACTED", is_simulated=False,
        )
        rev_id = uuid.UUID(real["revenue_id"])
        advance_revenue_stage(pool, founder, revenue_id=rev_id, new_stage="SETTLED")
        # Budget cap MUST STILL BE 10_000_000 (unreceived revenue never increases available budget!)
        with pool.tenant_transaction(boot.company_id) as conn:
            cap = conn.execute("SELECT cap FROM opc.budget_account WHERE id = %s", (boot.budget_account_id,)).fetchone()[0]
            assert int(cap) == 10_000_000

        cash = advance_revenue_stage(
            pool, founder, revenue_id=rev_id, new_stage="CASH_RECEIVED",
            payment_evidence_ref="stripe:ch_real_001",
        )
        assert cash["stage"] == "CASH_RECEIVED"

        # 4. AC-M22: Refund linked to real CASH_RECEIVED revenue; duplicate receipt idempotent/blocked; over-refund blocked!
        ref1 = record_refund(
            pool, founder, revenue_id=rev_id, provider_account="stripe:acct-1",
            refund_receipt_key="stripe:re_001", amount_micro=500_000,
            reason="partial SLA credit", evidence_ref="ev:refund-1",
        )
        assert ref1["amount_micro"] == 500_000
        # Replay same refund_receipt_key -> strictly idempotent, ZERO duplicate refund rows!
        ref1_dup = record_refund(
            pool, founder, revenue_id=rev_id, provider_account="stripe:acct-1",
            refund_receipt_key="stripe:re_001", amount_micro=500_000,
            reason="partial SLA credit", evidence_ref="ev:refund-1",
        )
        assert ref1_dup["refund_id"] == ref1["refund_id"]

        # Exceeding remaining refundable amount (1_500_000 left) MUST be rejected!
        with pytest.raises(OpcError) as over_ref:
            record_refund(
                pool, founder, revenue_id=rev_id, provider_account="stripe:acct-1",
                refund_receipt_key="stripe:re_002", amount_micro=1_600_000,
                reason="over refund", evidence_ref="ev:refund-over",
            )
        assert over_ref.value.code == "DATA_CONFLICT"

        # Commercial summary strictly separates simulated vs real realized cash net of refunds!
        summ = get_commercial_summary(pool, founder)
        assert summ["simulated_estimated_micro"] == 5_000_000
        assert summ["real_cash_received_micro"] == 2_000_000
        assert summ["total_refunded_micro"] == 500_000
        assert summ["net_realized_cash_micro"] == 1_500_000
    finally:
        pool.close()


def test_m33_decision_initiative_project_protocols_and_m4_http_api(
    fresh_db: dict[str, str], tmp_path: pathlib.Path,
) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        app = create_app(pool=pool, staging_store=StagingStore(tmp_path / "st"))
        client = TestClient(app)
        boot = client.post("/v1/admin/bootstrap", json={"company_name": "M4GovCo"}).json()
        headers = {"Authorization": f"Bearer {boot['founder_token']}"}
        founder = authenticate_bearer(pool, boot["founder_token"])
        now = datetime.datetime.now(datetime.timezone.utc)
        dl = now + datetime.timedelta(days=7)

        # Create 3 distinct agent principals (2 running SAME model, 1 running DIFFERENT model!)
        p1, t1 = create_principal_with_token(pool, founder, org_id=uuid.UUID(boot["root_org_id"]), kind="agent", permissions=["governance.decide", "read.basic"], label="ag1")
        p2, t2 = create_principal_with_token(pool, founder, org_id=uuid.UUID(boot["root_org_id"]), kind="agent", permissions=["governance.decide", "read.basic"], label="ag2")
        p3, t3 = create_principal_with_token(pool, founder, org_id=uuid.UUID(boot["root_org_id"]), kind="agent", permissions=["governance.decide", "read.basic"], label="ag3")

        # 1. Decision Protocol: same-model opinions MUST NOT double-count as independent consensus!
        dc = create_decision_case(
            pool, founder, title="Launch Paid Newsletter", goal_ref="goal:rev-q4",
            options=["opt_a", "opt_b"], hard_constraints=["no_auto_payment"], deadline=dl,
        )
        dc_id = uuid.UUID(dc["decision_id"])
        submit_decision_opinion(
            pool, authenticate_bearer(pool, t1), decision_id=dc_id,
            model_name="codex/gpt-6.2-sol", provider="openai", option_key="opt_a",
            confidence_bps=8000, evidence_refs=["ev:1"], counterexamples=["risk:churn"],
        )
        submit_decision_opinion(
            pool, authenticate_bearer(pool, t2), decision_id=dc_id,
            model_name="codex/gpt-6.2-sol", provider="openai", option_key="opt_a",
            confidence_bps=8500, evidence_refs=["ev:2"], counterexamples=[],
        )
        submit_decision_opinion(
            pool, authenticate_bearer(pool, t3), decision_id=dc_id,
            model_name="codex/gpt-6.1-sol", provider="openai", option_key="opt_b",
            confidence_bps=7000, evidence_refs=["ev:3"], counterexamples=["risk:cost"],
        )
        decided = decide_case(
            pool, founder, decision_id=dc_id, selected_option="opt_a",
            status="APPROVED", rationale="Founder reviewed deduplicated evidence",
        )
        # Only 1 independent model family voted for opt_a (NOT 2!), and 1 for opt_b!
        assert decided["independent_model_votes"]["opt_a"] == 1
        assert decided["independent_model_votes"]["opt_b"] == 1
        assert decided["raw_opinion_count"] == 3
        ob = record_decision_outcome(pool, founder, decision_id=dc_id, outcome={"day30_subscribers": 120, "calibrated": True})
        assert ob["outcome_recorded"] is True

        # 2. Initiative Protocol: dedup cooldown suppresses duplicate work storm; depth > max_derive_depth rejected!
        init1 = submit_initiative_proposal(
            pool, founder, mission_ref="mission:media", trigger_kind="market_signal",
            dedup_key="sig:ai-launch-2026", derive_depth=0, max_derive_depth=2,
            estimated_cost_micro=200_000, min_verification_plan="independent verifier check",
            cooldown_minutes=60,
        )
        assert init1["status"] == "PROPOSED"
        init_dup = submit_initiative_proposal(
            pool, founder, mission_ref="mission:media", trigger_kind="market_signal",
            dedup_key="sig:ai-launch-2026", derive_depth=0, max_derive_depth=2,
            estimated_cost_micro=200_000, min_verification_plan="independent verifier check",
            cooldown_minutes=60,
        )
        assert init_dup["status"] == "COOLDOWN_SUPPRESSED"
        with pytest.raises(OpcError) as depth_err:
            submit_initiative_proposal(
                pool, founder, mission_ref="mission:media", trigger_kind="repeat_failure",
                dedup_key="sig:deep", derive_depth=3, max_derive_depth=2,
                estimated_cost_micro=100, min_verification_plan="check", cooldown_minutes=10,
            )
        assert depth_err.value.code == "DATA_CONFLICT"
        app_init = approve_initiative_proposal(pool, founder, proposal_id=uuid.UUID(init1["proposal_id"]), deadline=dl)
        assert app_init["status"] == "APPROVED"
        assert app_init["spawned_task_id"] is not None

        # 3. Project Lifecycle: CLOSING -> CLOSED blocked while active CustomerCommitment belongs to project!
        proj = create_project(
            pool, founder, name="Newsletter Q4", charter="Grow paid subscribers",
            org_id=uuid.UUID(boot["root_org_id"]), budget_account_id=uuid.UUID(boot["budget_account_id"]),
        )
        pid = uuid.UUID(proj["project_id"])
        transition_project(pool, founder, project_id=pid, new_status="APPROVED")
        transition_project(pool, founder, project_id=pid, new_status="ACTIVE")
        c_proj = create_customer_commitment(
            pool, founder, customer_ref="cust:vip", promised_scope="Q4 report",
            authority_ref="founder:direct", accountable_owner=founder.principal_id,
            org_id=uuid.UUID(boot["root_org_id"]), project_id=pid, deadline=dl,
        )
        transition_project(pool, founder, project_id=pid, new_status="CLOSING")
        with pytest.raises(OpcError) as close_blk:
            transition_project(pool, founder, project_id=pid, new_status="CLOSED")
        assert close_blk.value.code == "DATA_CONFLICT"

        # Fulfill commitment -> Project cleanly transitions CLOSING -> CLOSED!
        with pool.tenant_transaction(founder.company_id) as conn:
            conn.execute(
                "UPDATE opc.customer_commitment SET fulfillment_status = 'FULFILLED', fulfilled_at = clock_timestamp() WHERE id = %s",
                (uuid.UUID(c_proj["commitment_id"]),),
            )
        closed = transition_project(pool, founder, project_id=pid, new_status="CLOSED")
        assert closed["status"] == "CLOSED"

        # 4. M4 HTTP API smoke check (DR manifest + Commerce summary)
        bk_resp = client.post("/v1/dr/backup-manifest", headers=headers, json={"backup_ref": "bk:http-1"})
        assert bk_resp.status_code == 200, bk_resp.text
        assert bk_resp.json()["contains_secrets"] is False
        cs_resp = client.get("/v1/commerce/summary", headers=headers)
        assert cs_resp.status_code == 200, cs_resp.text
    finally:
        pool.close()
