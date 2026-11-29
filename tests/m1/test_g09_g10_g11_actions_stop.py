"""M1 G09, G10, G11: ActionIntent, Approval (post-exhaustion revocation & direction tickets), Egress Handoff, Reconcile & Stop."""
from __future__ import annotations

import datetime
import uuid

import pytest

from opc_os.actions.dispatcher import handoff_and_dispatch
from opc_os.actions.protocol import (
    approve_action,
    commit_action,
    create_direction_grant,
    issue_publish_ticket,
    prepare_action,
    revoke_approval,
    revoke_direction_grant,
)
from opc_os.actions.reconciler import mark_action_retry_ready, reconcile_action
from opc_os.auth.bootstrap import bootstrap_company, create_principal_with_token
from opc_os.auth.service import authenticate_bearer
from opc_os.billing.accounts import create_root_envelope
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.kernel.leases import claim_step, mark_step_running
from opc_os.kernel.stop import release_stop, stop_company
from opc_os.kernel.tasks import admit_run, create_task, ready_task, register_task_contract


def _setup_running_step_with_reservation(pool: DbPoolManager, boot):
    founder_auth = authenticate_bearer(pool, boot.founder_token)
    worker_id, worker_tok = create_principal_with_token(
        pool, founder_auth, org_id=boot.root_org_id, kind="agent",
        permissions=["step.claim", "action.prepare", "action.commit", "read.basic"], label="worker",
    )
    reconciler_id, rec_tok = create_principal_with_token(
        pool, founder_auth, org_id=boot.root_org_id, kind="service",
        permissions=["action.reconcile", "read.basic"], label="reconciler",
    )
    worker_auth = authenticate_bearer(pool, worker_tok)
    reconciler_auth = authenticate_bearer(pool, rec_tok)

    task_id = uuid.uuid4()
    deadline = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)
    cref = f"c:{task_id}"
    register_task_contract(
        pool, founder_auth, contract_ref=cref, goal_ref=f"g:{task_id}", plan_ref=f"p:{task_id}", verifier_id=founder_auth.principal_id,
    )
    create_task(
        pool, founder_auth, request_id=uuid.uuid4(), idempotency_key=f"ct:{task_id}", expected_version=0,
        task_id=task_id, root_id=task_id, parent_id=None, owner_id=founder_auth.principal_id,
        contract_ref=cref, goal_ref=f"g:{task_id}", plan_ref=f"p:{task_id}", deadline=deadline,
    )
    env_id = create_root_envelope(
        pool, founder_auth, root_task_id=task_id, task_id=task_id, account_id=boot.budget_account_id, cap=10_000,
    )
    ready_task(pool, founder_auth, task_id=task_id, expected_version=0)
    run_id, steps = admit_run(
        pool, founder_auth, task_id=task_id, expected_task_version=1,
        principal_id=worker_id, manifest_ref="m:v1", step_specs=[{"logical_key": "publish_post"}],
    )
    step_id = steps["publish_post"]
    claim = claim_step(
        pool, worker_auth,
        request_id=uuid.uuid4(), idempotency_key="claim-1", expected_version=0,
        step_id=step_id, run_id=run_id, profile_ref="p:v1", lease_ttl_seconds=120,
        envelope_id=env_id, reserve_amount=500,
    )
    lease_id = uuid.UUID(claim["lease_id"])
    res_id = uuid.UUID(claim["reservation_id"])
    mark_step_running(pool, worker_auth, step_id=step_id, lease_id=lease_id, epoch=1)
    return founder_auth, worker_auth, reconciler_auth, task_id, run_id, step_id, lease_id, res_id


def test_g09_g10_lost_receipt_unknown_zero_resend_and_reconcile_after_stop(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="DispatchCo", initial_budget_limit=50_000)
        founder_auth, worker_auth, reconciler_auth, task_id, run_id, step_id, lease_id, res_id = (
            _setup_running_step_with_reservation(pool, boot)
        )

        # 1. PrepareAction with canonical params hash
        prep = prepare_action(
            pool, worker_auth,
            request_id=uuid.uuid4(), idempotency_key="prep-1", expected_version=0,
            step_id=step_id, capability_ref="mcp:media.publish@1.0",
            business_key="post-2026-11-29-01",
            target_ref="platform:wechat:acct1",
            params={"title": "OPC Day 1", "body": "Deterministic kernel"},
        )
        action_id = uuid.UUID(prep["action_id"])
        params_hash = prep["params_hash"]

        # Same business_key with different params MUST fail
        with pytest.raises(OpcError) as diff_params:
            prepare_action(
                pool, worker_auth,
                request_id=uuid.uuid4(), idempotency_key="prep-diff", expected_version=0,
                step_id=step_id, capability_ref="mcp:media.publish@1.0",
                business_key="post-2026-11-29-01",
                target_ref="platform:wechat:acct1",
                params={"title": "MUTATED", "body": "Deterministic kernel"},
            )
        assert diff_params.value.code == "DATA_CONFLICT"

        # 2. ApproveAction (remaining=1)
        now = datetime.datetime.now(datetime.timezone.utc)
        appr = approve_action(
            pool, founder_auth,
            request_id=uuid.uuid4(), idempotency_key="appr-1", expected_version=0,
            action_id=action_id, params_hash=params_hash,
            scope_ref="publish:single", remaining=1,
            expires_at=now + datetime.timedelta(minutes=30),
        )
        approval_id = uuid.UUID(appr["approval_id"])

        # 3. CommitAction consumes approval (remaining 1 -> 0 EXHAUSTED) & creates AUTHORIZED DispatchAttempt
        comm = commit_action(
            pool, worker_auth,
            request_id=uuid.uuid4(), idempotency_key="commit-1", expected_version=1,
            action_id=action_id, approval_id=approval_id, lease_id=lease_id,
            reservation_id=res_id, provider_account="wechat:acct1",
        )
        attempt_id = uuid.UUID(comm["attempt_id"])
        assert comm["status"] == "DISPATCH_INTENT"

        # Exact command replay returns same attempt_id without double-consuming approval
        comm_replay = commit_action(
            pool, worker_auth,
            request_id=uuid.uuid4(), idempotency_key="commit-1", expected_version=1,
            action_id=action_id, approval_id=approval_id, lease_id=lease_id,
            reservation_id=res_id, provider_account="wechat:acct1",
        )
        assert comm_replay["attempt_id"] == comm["attempt_id"]

        # 4. Controlled Egress Dispatcher: simulates remote success where receipt is LOST (crash after HANDOFF_MARKED)
        remote_send_count = 0

        def _flaky_provider(payload):
            nonlocal remote_send_count
            remote_send_count += 1
            raise TimeoutError("connection dropped after remote accepted request")

        disp = handoff_and_dispatch(
            pool, worker_auth, attempt_id=attempt_id, provider_fn=_flaky_provider,
        )
        assert remote_send_count == 1
        assert disp["attempt_state"] == "UNKNOWN"
        assert disp["action_state"] == "UNKNOWN"

        # Attempting to re-dispatch the ALREADY HANDOFF_MARKED attempt MUST fail with ZERO second remote call (G10)!
        with pytest.raises(OpcError) as no_resend:
            handoff_and_dispatch(pool, worker_auth, attempt_id=attempt_id, provider_fn=_flaky_provider)
        assert no_resend.value.code in ("EXTERNAL_STATE_UNKNOWN", "DATA_CONFLICT")
        assert remote_send_count == 1

        # 5. Company STOPS while action is UNKNOWN (G11); stop inventory lists it; late ReconcileAction STILL succeeds!
        stop_res = stop_company(
            pool, founder_auth,
            request_id=uuid.uuid4(), idempotency_key="stop-1", expected_version=0,
            reason="halt during unknown dispatch",
        )
        assert stop_res["status"] == "STOPPED"
        assert any(a["action_id"] == str(action_id) for a in stop_res["in_flight_actions"])

        # Independent reconciler verifies remote receipt AFTER stop -> action converges to SUCCEEDED!
        rec = reconcile_action(
            pool, reconciler_auth,
            request_id=uuid.uuid4(), idempotency_key="rec-1",
            action_id=action_id, attempt_id=attempt_id,
            provider_account="wechat:acct1", receipt_key="wx-post-998877",
            evidence_ref="ev:wx-query:998877", outcome="EFFECT_CONFIRMED",
        )
        assert rec["status"] == "SUCCEEDED"

        # Stop release succeeds cleanly after inventory is complete
        rel = release_stop(
            pool, founder_auth,
            request_id=uuid.uuid4(), idempotency_key="rel-1",
            expected_stop_epoch=1, inventory_ref=stop_res["inventory_ref"], reason="reconciled",
        )
        assert rel["status"] == "ACTIVE"
    finally:
        pool.close()


def test_g10_post_exhaustion_revocation_blocks_handoff_and_retry_ready_converges(fresh_db: dict[str, str]) -> None:
    """Review Focus #3 + G09/G10: Revoking an EXHAUSTED approval before HANDOFF_MARKED blocks dispatch; RETRY_READY converges on late receipt."""
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="RevokeCo", initial_budget_limit=50_000)
        founder_auth, worker_auth, reconciler_auth, task_id, run_id, step_id, lease_id, res_id = (
            _setup_running_step_with_reservation(pool, boot)
        )
        prep = prepare_action(
            pool, worker_auth,
            request_id=uuid.uuid4(), idempotency_key="prep-rev", expected_version=0,
            step_id=step_id, capability_ref="mcp:media.publish@1.0",
            business_key="post-revoke-1", target_ref="platform:wechat:acct1",
            params={"title": "Revoke test"},
        )
        action_id = uuid.UUID(prep["action_id"])
        now = datetime.datetime.now(datetime.timezone.utc)
        appr = approve_action(
            pool, founder_auth,
            request_id=uuid.uuid4(), idempotency_key="appr-rev", expected_version=0,
            action_id=action_id, params_hash=prep["params_hash"],
            scope_ref="publish:single", remaining=1,
            expires_at=now + datetime.timedelta(minutes=30),
        )
        approval_id = uuid.UUID(appr["approval_id"])

        # CommitAction exhausts remaining (1 -> 0 EXHAUSTED), attempt is AUTHORIZED (not handed off yet!)
        comm = commit_action(
            pool, worker_auth,
            request_id=uuid.uuid4(), idempotency_key="comm-rev", expected_version=1,
            action_id=action_id, approval_id=approval_id, lease_id=lease_id,
            reservation_id=res_id, provider_account="wechat:acct1",
        )
        attempt_id = uuid.UUID(comm["attempt_id"])

        # Founder revokes the ALREADY-EXHAUSTED approval before handoff!
        revoke_approval(
            pool, founder_auth,
            approval_id=approval_id, evidence_ref="ev:revoke:after-exhaustion",
        )

        # Handoff MUST be blocked by DB trigger check_handoff_approval & mark attempt NOT_SENT -> ZERO remote calls!
        called = False

        def _never_called(_):
            nonlocal called
            called = True
            return {"receipt_key": "should-not-happen"}

        with pytest.raises(OpcError) as blocked:
            handoff_and_dispatch(pool, worker_auth, attempt_id=attempt_id, provider_fn=_never_called)
        assert blocked.value.code in ("PERMISSION_DENIED", "DATA_CONFLICT")
        assert called is False

        # Reconciler moves DISPATCH_INTENT -> RETRY_READY (since only attempt is NOT_SENT)
        rr = mark_action_retry_ready(pool, reconciler_auth, action_id=action_id, evidence_ref="ev:not-sent-proven")
        assert rr["status"] == "RETRY_READY"

        # Late independently verified success receipt arrives while Action is RETRY_READY -> converges to SUCCEEDED!
        conv = reconcile_action(
            pool, reconciler_auth,
            request_id=uuid.uuid4(), idempotency_key="rec-late-rr",
            action_id=action_id, attempt_id=None,
            provider_account="wechat:acct1", receipt_key="wx-late-success-1",
            evidence_ref="ev:late-success-verified", outcome="EFFECT_CONFIRMED",
        )
        assert conv["status"] == "SUCCEEDED"
    finally:
        pool.close()


def test_direction_grant_publish_ticket_quota_and_revocation(fresh_db: dict[str, str]) -> None:
    """v1.3.2 Direction Grant -> single-use Approval ticket -> CommitAction -> weekly quota & revocation check."""
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="DirCo", initial_budget_limit=50_000)
        founder_auth, worker_auth, _, task_id, run_id, step_id, lease_id, res_id = (
            _setup_running_step_with_reservation(pool, boot)
        )
        now = datetime.datetime.now(datetime.timezone.utc)
        dir_id = create_direction_grant(
            pool, founder_auth,
            target_ref="platform:wechat:acct1",
            capability_ref="mcp:media.publish@1.0",
            policy_ref="policy:tech-news:v1",
            weekly_limit=1,
            expires_at=now + datetime.timedelta(days=14),
        )
        p1 = prepare_action(
            pool, worker_auth,
            request_id=uuid.uuid4(), idempotency_key="dp-1", expected_version=0,
            step_id=step_id, capability_ref="mcp:media.publish@1.0",
            business_key="dir-post-1", target_ref="platform:wechat:acct1",
            params={"title": "Weekly Post 1"},
        )
        t1 = issue_publish_ticket(
            pool, founder_auth,
            action_id=uuid.UUID(p1["action_id"]),
            direction_id=dir_id,
            expected_action_version=0,
            idem_key="ticket-1",
        )
        # Commit & dispatch post 1 using the derived single-use approval_id
        comm1 = commit_action(
            pool, worker_auth,
            request_id=uuid.uuid4(), idempotency_key="dc-1", expected_version=1,
            action_id=uuid.UUID(p1["action_id"]),
            approval_id=uuid.UUID(t1["approval_id"]),
            lease_id=lease_id, reservation_id=res_id, provider_account="wechat:acct1",
        )
        disp1 = handoff_and_dispatch(
            pool, worker_auth,
            attempt_id=uuid.UUID(comm1["attempt_id"]),
            provider_fn=lambda _: {"receipt_key": "wx-ok-1", "evidence_ref": "ev:wx-ok-1"},
        )
        assert disp1["action_state"] == "SUCCEEDED"

        # Second post in same UTC week exceeds weekly_limit=1 -> rejected!
        p2 = prepare_action(
            pool, worker_auth,
            request_id=uuid.uuid4(), idempotency_key="dp-2", expected_version=0,
            step_id=step_id, capability_ref="mcp:media.publish@1.0",
            business_key="dir-post-2", target_ref="platform:wechat:acct1",
            params={"title": "Weekly Post 2"},
        )
        with pytest.raises(OpcError) as quota_exc:
            issue_publish_ticket(
                pool, founder_auth,
                action_id=uuid.UUID(p2["action_id"]),
                direction_id=dir_id,
                expected_action_version=0,
                idem_key="ticket-2",
            )
        assert quota_exc.value.code in ("PERMISSION_DENIED", "DATA_CONFLICT")

        # Revoking direction grant succeeds cleanly
        revoke_direction_grant(pool, founder_auth, direction_id=dir_id)
    finally:
        pool.close()
