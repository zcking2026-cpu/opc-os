"""M1 PK04 tests: M30 No-Model Bootstrap, Bearer Auth, Grant Delegation Chains, Stop/Release, Attention Tracker."""
from __future__ import annotations

import datetime
import uuid

import pytest

from opc_os.attention.tracker import get_weekly_attention_summary, record_founder_attention
from opc_os.auth.bootstrap import bootstrap_company, create_principal_with_token
from opc_os.auth.service import (
    assert_company_match,
    authenticate_bearer,
    issue_grant,
    revoke_grant,
    verify_grant_chain,
)
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.kernel.stop import release_stop, stop_company


def test_m30_no_model_bootstrap_and_bearer_auth(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        res = bootstrap_company(
            pool,
            company_name="Acme OPC",
            initial_budget_limit=50_000_000,  # $50.00 in micro-USD
            unit="micro-USD",
            weekly_founder_minutes_cap=60,
        )
        assert res.company_id is not None
        assert res.founder_token.startswith("opc_")
        assert res.constitution_version == 1

        # Authenticate with bearer token -> server derives company_id
        auth = authenticate_bearer(pool, res.founder_token)
        assert auth.company_id == res.company_id
        assert auth.principal_id == res.founder_id
        assert auth.kind == "human"
        assert "stop.admin" in auth.permissions

        # Payload company mismatch MUST fail closed with PERMISSION_DENIED
        with pytest.raises(OpcError) as exc:
            assert_company_match(auth, uuid.uuid4())
        assert exc.value.code == "PERMISSION_DENIED"

        # Invalid token fails with PERMISSION_DENIED
        with pytest.raises(OpcError) as bad:
            authenticate_bearer(pool, "opc_invalid_token_12345")
        assert bad.value.code == "PERMISSION_DENIED"
    finally:
        pool.close()


def test_grant_delegation_restrictive_intersection_and_revocation(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="GrantCo")
        founder_auth = authenticate_bearer(pool, boot.founder_token)
        worker_id, worker_token = create_principal_with_token(
            pool,
            founder_auth,
            org_id=boot.root_org_id,
            kind="agent",
            permissions=["step.claim", "read.basic"],
        )
        sub_agent_id, _ = create_principal_with_token(
            pool,
            founder_auth,
            org_id=boot.root_org_id,
            kind="agent",
            permissions=["step.claim"],
        )

        now = datetime.datetime.now(datetime.timezone.utc)
        parent_grant = issue_grant(
            pool,
            founder_auth,
            principal_id=worker_id,
            scope_ref="media.draft",
            purpose="execution",
            expires_at=now + datetime.timedelta(hours=2),
        )
        # Child grant cannot exceed parent expiry
        worker_auth = authenticate_bearer(pool, worker_token)
        with pytest.raises(OpcError) as exc_exp:
            issue_grant(
                pool,
                worker_auth,
                principal_id=sub_agent_id,
                scope_ref="media.draft",
                purpose="execution",
                expires_at=now + datetime.timedelta(hours=5),
                parent_id=parent_grant,
            )
        assert exc_exp.value.code == "PERMISSION_DENIED"

        # Valid bounded child grant succeeds
        child_grant = issue_grant(
            pool,
            worker_auth,
            principal_id=sub_agent_id,
            scope_ref="media.draft",
            purpose="execution",
            expires_at=now + datetime.timedelta(hours=1),
            parent_id=parent_grant,
        )
        with pool.tenant_transaction(boot.company_id) as conn:
            assert verify_grant_chain(conn, boot.company_id, sub_agent_id, "media.draft", "execution") == child_grant

        # Revoking parent grant immediately invalidates descendant chain
        revoke_grant(pool, founder_auth, grant_id=parent_grant, reason="security drill")
        with pool.tenant_transaction(boot.company_id) as conn:
            with pytest.raises(OpcError) as exc_rev:
                verify_grant_chain(conn, boot.company_id, sub_agent_id, "media.draft", "execution")
            assert exc_rev.value.code == "PERMISSION_DENIED"
    finally:
        pool.close()


def test_company_stop_inventory_and_controlled_release(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="StopCo")
        auth = authenticate_bearer(pool, boot.founder_token)

        # Stop company (stop_epoch 0 -> 1)
        stop_res = stop_company(
            pool,
            auth,
            request_id=uuid.uuid4(),
            idempotency_key="stop-1",
            expected_version=0,
            reason="emergency safety drill",
        )
        assert stop_res["status"] == "STOPPED"
        assert stop_res["current_version"] == 1
        inv_ref = stop_res["inventory_ref"]

        # Exact idempotent replay returns same result_ref without incrementing stop_epoch again
        replay = stop_company(
            pool,
            auth,
            request_id=uuid.uuid4(),
            idempotency_key="stop-1",
            expected_version=0,
            reason="emergency safety drill",
        )
        assert replay["result_ref"] == stop_res["result_ref"]
        assert replay["current_version"] == 1

        # Releasing stop with bogus inventory ref fails
        with pytest.raises(OpcError) as bad_inv:
            release_stop(
                pool,
                auth,
                request_id=uuid.uuid4(),
                idempotency_key="rel-bad",
                expected_stop_epoch=1,
                inventory_ref="inv:nonexistent",
                reason="try bypass",
            )
        assert bad_inv.value.code in ("DATA_CONFLICT", "INVALID_REQUEST")

        # Releasing stop with signed inventory increments stop_epoch (1 -> 2)
        rel_res = release_stop(
            pool,
            auth,
            request_id=uuid.uuid4(),
            idempotency_key="rel-1",
            expected_stop_epoch=1,
            inventory_ref=inv_ref,
            reason="all items audited",
        )
        assert rel_res["status"] == "ACTIVE"
        assert rel_res["current_version"] == 2
    finally:
        pool.close()


def test_founder_attention_tracker_and_weekly_cap_flag(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="TimeCo", weekly_founder_minutes_cap=30)
        auth = authenticate_bearer(pool, boot.founder_token)

        w1_start = datetime.datetime(2026, 11, 16, 9, 0, tzinfo=datetime.timezone.utc)  # Monday
        w2_start = datetime.datetime(2026, 11, 23, 9, 0, tzinfo=datetime.timezone.utc)  # Next Monday

        record_founder_attention(
            pool, auth, category="approval", target_ref="act:1",
            started_at=w1_start, ended_at=w1_start + datetime.timedelta(minutes=35),
        )
        record_founder_attention(
            pool, auth, category="review", target_ref="task:2",
            started_at=w2_start, ended_at=w2_start + datetime.timedelta(minutes=40),
        )

        summary = get_weekly_attention_summary(pool, auth, week_start=w2_start.date())
        assert summary["total_minutes"] == 40.0
        assert summary["weekly_cap_minutes"] == 30
        assert summary["over_cap"] is True
        assert summary["consecutive_weeks_over_cap"] == 2
        assert summary["simplification_recommended"] is True
    finally:
        pool.close()
