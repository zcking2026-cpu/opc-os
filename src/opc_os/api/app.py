"""FastAPI application factory wiring all 17 M1 OpenAPI 3.1 endpoints, strict JSON parsing, and Error Envelope."""
from __future__ import annotations

import uuid
from typing import Any

from fastapi import Depends, FastAPI, Header, Query, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import HTMLResponse, JSONResponse

from opc_os.actions.protocol import approve_action, commit_action, prepare_action
from opc_os.actions.reconciler import reconcile_action
from opc_os.api.schemas import (
    AcceptTransferSchema,
    AdvanceRevenueSchema,
    AllocateUsageSchema,
    ApproveActionSchema,
    ApproveMcpSchema,
    BackupManifestSchema,
    BootstrapRequestSchema,
    CancelSharedServiceSchema,
    CheckpointSchema,
    ClaimStepSchema,
    CommitActionSchema,
    CreateCommitmentSchema,
    CreateDecisionSchema,
    CreateProjectSchema,
    CreateStudySchema,
    CreateTaskSchema,
    DecideAdjustmentSchema,
    DrRecoverSchema,
    EvaluateExperienceSchema,
    FinalizeReservationSchema,
    HandoverCommitmentSchema,
    HeartbeatSchema,
    InstallPresetOrgsSchema,
    MatchSharedServiceSchema,
    OpenSubscriptionSchema,
    PrepareActionSchema,
    PricingRegisterSchema,
    ProposeAdjustmentSchema,
    ProposeTransferSchema,
    QuarantineMcpSchema,
    ReconcileActionSchema,
    RecordExperienceSchema,
    RecordRefundSchema,
    RecordRevenueSchema,
    RecordWeekSchema,
    RedirectTaskSchema,
    RegisterArtifactSchema,
    RejectTransferSchema,
    RouteOrgRequestSchema,
    SettleUsageSchema,
    StopCompanySchema,
    SubmitInitiativeSchema,
    ThresholdConfigSchema,
    TransitionProjectSchema,
)
from opc_os.artifacts.registry import register_artifact
from opc_os.artifacts.staging import StagingStore
from opc_os.attention.tracker import get_weekly_attention_summary
from opc_os.auth.bootstrap import bootstrap_company
from opc_os.auth.service import AuthContext, assert_company_match, authenticate_bearer
from opc_os.billing.ledger import allocate_usage, finalize_reservation, settle_usage
from opc_os.billing.pricing import register_model_price, sync_prices_from_openai_models
from opc_os.canonical import parse_strict_json
from opc_os.commerce.ledger import (
    advance_revenue_stage,
    create_customer_commitment,
    get_commercial_summary,
    handover_commitment,
    record_refund,
    record_revenue,
)
from opc_os.config import Settings, get_settings
from opc_os.console.comparison import create_comparison_study, evaluate_comparison_study, record_comparison_week
from opc_os.console.service import acknowledge_notification, get_console_overview, get_weekly_digest
from opc_os.console.ui import FOUNDER_CONSOLE_HTML
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.evolution.experience import (
    configure_thresholds,
    decide_adjustment,
    evaluate_and_update_experience,
    propose_or_apply_adjustment,
    record_experience,
    trace_delivery_experiences,
)
from opc_os.gateways.sandbox import AdapterProbeSuite
from opc_os.governance.operations import (
    create_decision_case,
    create_project,
    submit_initiative_proposal,
    transition_project,
)
from opc_os.kernel.events import open_subscription, read_baseline, read_event_stream, read_result
from opc_os.kernel.leases import checkpoint_run, claim_step, heartbeat_step
from opc_os.kernel.stop import stop_company
from opc_os.kernel.tasks import create_task
from opc_os.org.control import accept_transfer, propose_transfer, redirect_task_plan, reject_transfer
from opc_os.org.routing import route_org_request
from opc_os.org.shared_service import cancel_shared_subscription, match_or_create_shared_service
from opc_os.org.tree import install_preset_v1_organizations
from opc_os.procurement.mcp_supply_chain import founder_approve_and_activate_mcp, quarantine_and_recover_bad_mcp
from opc_os.reliability.disaster_recovery import capture_backup_manifest, execute_dr_recovery


def create_app(
    *,
    settings: Settings | None = None,
    pool: DbPoolManager | None = None,
    staging_store: StagingStore | None = None,
) -> FastAPI:
    cfg = settings or get_settings()
    db_pool = pool or DbPoolManager(cfg.app_dsn, min_size=cfg.pool_min_size, max_size=cfg.pool_max_size)
    owns_pool = pool is None
    store = staging_store or StagingStore(cfg.staging_dir)

    app = FastAPI(
        title="OPC OS M1 Core API",
        version="1.3.2",
        description="Deterministic Kernel Control Plane (PostgreSQL single state authority + FORCE RLS).",
    )
    app.state.pool = db_pool
    app.state.staging_store = store

    if owns_pool:
        @app.on_event("shutdown")
        def _close_pool() -> None:
            db_pool.close()

    # Reject duplicate JSON keys & NaN/Infinity on every JSON request BEFORE Pydantic parsing (Review Focus #2)
    @app.middleware("http")
    async def strict_json_middleware(request: Request, call_next: Any) -> Any:
        ctype = request.headers.get("content-type", "")
        if "application/json" in ctype.lower():
            body = await request.body()
            if body:
                try:
                    parse_strict_json(body)
                except OpcError as exc:
                    return JSONResponse(status_code=exc.http_status, content=exc.to_envelope())
        return await call_next(request)

    @app.exception_handler(OpcError)
    async def opc_error_handler(_: Request, exc: OpcError) -> JSONResponse:
        return JSONResponse(status_code=exc.http_status, content=exc.to_envelope())

    @app.exception_handler(RequestValidationError)
    async def validation_error_handler(_: Request, exc: RequestValidationError) -> JSONResponse:
        err = OpcError("INVALID_REQUEST", f"Schema validation error: {exc.errors()[:3]}")
        return JSONResponse(status_code=400, content=err.to_envelope())

    def get_auth(authorization: str | None = Header(default=None)) -> AuthContext:
        if not authorization or not authorization.lower().startswith("bearer "):
            raise OpcError("PERMISSION_DENIED", "Missing Bearer Authorization header")
        token = authorization[7:].strip()
        return authenticate_bearer(db_pool, token)

    # --- Health & No-Model Diagnostics (M30) ---
    @app.get("/health")
    def health() -> dict[str, Any]:
        with db_pool.raw_connection() as conn:
            ver = conn.execute("SELECT version()").fetchone()[0]
        return {"status": "ok", "version": "1.3.2", "postgres": ver, "no_model_bootstrap_ready": True}

    @app.post("/v1/admin/bootstrap")
    def admin_bootstrap(body: BootstrapRequestSchema) -> dict[str, Any]:
        res = bootstrap_company(
            db_pool,
            company_name=body.company_name,
            initial_budget_limit=body.initial_budget_limit,
            unit=body.unit,
            period_days=body.period_days,
            weekly_founder_minutes_cap=body.weekly_founder_minutes_cap,
        )
        return {
            "company_id": str(res.company_id),
            "root_org_id": str(res.root_org_id),
            "founder_id": str(res.founder_id),
            "founder_token": res.founder_token,
            "budget_account_id": str(res.budget_account_id),
            "resource_pool_id": str(res.resource_pool_id),
            "constitution_version": res.constitution_version,
        }

    @app.post("/v1/admin/pricing")
    def admin_register_pricing(body: PricingRegisterSchema, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        pid = register_model_price(
            db_pool,
            auth,
            provider=body.provider,
            model_name=body.model_name,
            price_version=body.price_version,
            unit=body.unit,
            input_per_million_micro=body.input_per_million_micro,
            output_per_million_micro=body.output_per_million_micro,
            cached_input_per_million_micro=body.cached_input_per_million_micro,
            reasoning_per_million_micro=body.reasoning_per_million_micro,
            source_ref=body.source_ref,
        )
        return {"price_id": str(pid), "provider": body.provider, "model_name": body.model_name, "price_version": body.price_version}

    @app.post("/v1/admin/pricing:sync")
    def admin_sync_pricing(auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        target_models = set(cfg.configured_model_tiers.values()) | {cfg.openai_model}
        synced = sync_prices_from_openai_models(
            db_pool,
            auth,
            base_url=cfg.openai_base_url,
            api_key=cfg.openai_api_key,
            provider="openai",
            model_ids=target_models,
        )
        return {"synced": synced, "configured_tiers": cfg.configured_model_tiers}

    @app.get("/v1/admin/attention/weekly")
    def admin_weekly_attention(auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        return get_weekly_attention_summary(db_pool, auth)

    @app.get("/v1/admin/probes")
    def admin_probes(auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        raw = AdapterProbeSuite().run_all_probes()
        return {k: {ik: getattr(iv, "value", iv) for ik, iv in v.items()} for k, v in raw.items()}

    # --- 17 Canonical OpenAPI 3.1 Endpoints ---
    @app.post("/v1/tasks")
    def api_create_task(body: CreateTaskSchema, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        assert_company_match(auth, body.company_id)
        return create_task(
            db_pool, auth,
            request_id=body.request_id, idempotency_key=body.idempotency_key,
            expected_version=body.expected_version, task_id=body.task_id,
            root_id=body.root_id, parent_id=body.parent_id, owner_id=body.owner_id,
            contract_ref=body.contract_ref, goal_ref=body.goal_ref, plan_ref=body.plan_ref,
            deadline=body.deadline,
        )

    @app.post("/v1/steps:claim")
    def api_claim_step(body: ClaimStepSchema, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        assert_company_match(auth, body.company_id)
        if body.worker_id != auth.principal_id:
            raise OpcError("PERMISSION_DENIED", "worker_id must match authenticated principal")
        return claim_step(
            db_pool, auth,
            request_id=body.request_id, idempotency_key=body.idempotency_key,
            expected_version=body.expected_version, step_id=body.step_id, run_id=body.run_id,
            profile_ref=body.profile_ref, lease_ttl_seconds=body.lease_ttl_seconds,
            envelope_id=body.envelope_id, reserve_amount=body.reserve_amount,
            resource_pool_id=body.resource_pool_id, resource_amount=body.resource_amount,
        )

    @app.post("/v1/steps:heartbeat")
    def api_heartbeat(body: HeartbeatSchema, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        assert_company_match(auth, body.company_id)
        return heartbeat_step(
            db_pool, auth,
            request_id=body.request_id, idempotency_key=body.idempotency_key,
            expected_version=body.expected_version, step_id=body.step_id,
            lease_id=body.lease_id, epoch=body.epoch, extend_seconds=body.extend_seconds,
        )

    @app.post("/v1/runs:checkpoint")
    def api_checkpoint(body: CheckpointSchema, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        assert_company_match(auth, body.company_id)
        return checkpoint_run(
            db_pool, auth,
            request_id=body.request_id, idempotency_key=body.idempotency_key,
            expected_version=body.expected_version, run_id=body.run_id,
            checkpoint_ref=body.checkpoint_ref, state_summary_hash=body.checksum,
        )

    @app.post("/v1/actions:prepare")
    def api_prepare_action(body: PrepareActionSchema, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        assert_company_match(auth, body.company_id)
        return prepare_action(
            db_pool, auth,
            request_id=body.request_id, idempotency_key=body.idempotency_key,
            expected_version=body.expected_version, step_id=body.step_id,
            capability_ref=body.capability_ref, business_key=body.business_key,
            target_ref=body.target_ref, params_hash=body.params_hash,
        )

    @app.post("/v1/approvals")
    def api_approve_action(body: ApproveActionSchema, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        assert_company_match(auth, body.company_id)
        return approve_action(
            db_pool, auth,
            request_id=body.request_id, idempotency_key=body.idempotency_key,
            expected_version=body.expected_version, action_id=body.action_id,
            params_hash=body.params_hash, scope_ref=body.scope_ref,
            remaining=body.uses, expires_at=body.expires_at,
        )

    @app.post("/v1/actions:commit")
    def api_commit_action(body: CommitActionSchema, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        assert_company_match(auth, body.company_id)
        return commit_action(
            db_pool, auth,
            request_id=body.request_id, idempotency_key=body.idempotency_key,
            expected_version=body.expected_version, action_id=body.action_id,
            approval_id=body.approval_id, lease_id=body.lease_id,
            reservation_id=body.reservation_id, provider_account=body.provider_account,
        )

    @app.post("/v1/actions:reconcile")
    def api_reconcile_action(body: ReconcileActionSchema, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        assert_company_match(auth, body.company_id)
        return reconcile_action(
            db_pool, auth,
            request_id=body.request_id, idempotency_key=body.idempotency_key,
            action_id=body.action_id, attempt_id=body.attempt_id,
            provider_account=body.provider_account,
            receipt_key=body.receipt_key or body.evidence_ref,
            evidence_ref=body.evidence_ref, outcome=body.outcome,
            expected_version=body.expected_version,
        )

    @app.post("/v1/usage:settle")
    def api_settle_usage(body: SettleUsageSchema, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        assert_company_match(auth, body.company_id)
        return settle_usage(
            db_pool, auth,
            request_id=body.request_id, idempotency_key=body.idempotency_key,
            provider_account=body.provider_account, bill_line=body.bill_line,
            unit=body.unit, amount=body.actual_amount, evidence_ref=body.evidence_ref,
            billing_kind=body.billing_kind, reservation_id=body.reservation_id,
            correction_of_bill_line=body.correction_of_bill_line, seal_ref=body.seal_ref,
            period_start=body.period_start, period_end=body.period_end,
            expected_version=body.expected_version, final=body.final,
        )

    @app.post("/v1/usage:allocate")
    def api_allocate_usage(body: AllocateUsageSchema, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        assert_company_match(auth, body.company_id)
        return allocate_usage(
            db_pool, auth,
            request_id=body.request_id, idempotency_key=body.idempotency_key,
            fact_id=body.fact_id,
            allocations=[a.model_dump() for a in body.allocations],
        )

    @app.post("/v1/reservations:finalize")
    def api_finalize_reservation(body: FinalizeReservationSchema, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        assert_company_match(auth, body.company_id)
        return finalize_reservation(
            db_pool, auth,
            request_id=body.request_id, idempotency_key=body.idempotency_key,
            expected_version=body.expected_version, reservation_id=body.reservation_id,
            reason=body.reason, evidence_ref=body.evidence_ref,
        )

    @app.post("/v1/stops")
    def api_stop_company(body: StopCompanySchema, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        assert_company_match(auth, body.company_id)
        return stop_company(
            db_pool, auth,
            request_id=body.request_id, idempotency_key=body.idempotency_key,
            expected_version=body.expected_epoch, reason=body.reason, scope_ref=body.scope,
        )

    @app.post("/v1/artifacts")
    def api_register_artifact(body: RegisterArtifactSchema, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        assert_company_match(auth, body.company_id)
        return register_artifact(
            db_pool, auth,
            request_id=body.request_id, idempotency_key=body.idempotency_key,
            expected_version=body.expected_version, task_id=body.task_id,
            logical_id=body.logical_id, content_hash=body.content_hash,
            storage_ref=body.storage_ref, rights_ref=body.rights_ref,
            classification=body.classification, staging_store=store,
        )

    @app.get("/v1/results/{result_ref:path}")
    def api_read_result(result_ref: str, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        return read_result(db_pool, auth, result_ref=result_ref)

    @app.post("/v1/event-subscriptions")
    def api_open_subscription(body: OpenSubscriptionSchema, auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        return open_subscription(
            db_pool, auth,
            request_id=body.request_id, idempotency_key=body.idempotency_key,
            scope_ref=body.scope_ref, purpose=body.purpose, filter_ref=body.filter_ref,
            consumer_kind=body.consumer_kind, checkpoint_ref=body.checkpoint_ref,
        )

    @app.get("/v1/event-baselines/{baseline_ref}")
    def api_read_baseline(
        baseline_ref: str,
        page_cursor: str = Query(...),
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return read_baseline(db_pool, auth, baseline_ref=baseline_ref, page_cursor=page_cursor)

    @app.get("/v1/events")
    def api_read_events(
        cursor: str = Query(...),
        limit: int = Query(default=50, ge=1, le=500),
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return read_event_stream(db_pool, auth, cursor=cursor, limit=limit)

    # --- M2 (PK10) Organization, Routing, Redirect/Transfer & Shared Service Endpoints ---
    @app.post("/v1/orgs/install-preset")
    def api_install_preset_orgs(
        body: InstallPresetOrgsSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return install_preset_v1_organizations(
            db_pool,
            auth,
            root_org_id=body.root_org_id,
            budget_account_id=body.budget_account_id,
        )

    @app.post("/v1/orgs/requests")
    def api_route_org_request(
        body: RouteOrgRequestSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return route_org_request(
            db_pool,
            auth,
            requesting_task_id=body.requesting_task_id,
            request_key=body.request_key,
            source_org_id=body.source_org_id,
            target_service_id=body.target_service_id,
            dependency_kind=body.dependency_kind,
            return_to_principal_id=body.return_to_principal_id,
            payload=body.payload,
            max_hops=body.max_hops,
        )

    @app.post("/v1/tasks/{task_id}:redirect")
    def api_redirect_task(
        task_id: uuid.UUID,
        body: RedirectTaskSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return redirect_task_plan(
            db_pool,
            auth,
            old_task_id=task_id,
            expected_old_version=body.expected_old_version,
            new_goal_ref=body.new_goal_ref,
            new_plan_ref=body.new_plan_ref,
            new_contract_ref=body.new_contract_ref,
            reason=body.reason,
            reusable_artifacts=body.reusable_artifacts,
        )

    @app.post("/v1/transfers")
    def api_propose_transfer(
        body: ProposeTransferSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return propose_transfer(
            db_pool,
            auth,
            task_id=body.task_id,
            to_owner_id=body.to_owner_id,
            expected_task_version=body.expected_task_version,
            commitments=body.commitments,
            unresolved_facts=body.unresolved_facts,
            reason=body.reason,
            expires_at=body.expires_at,
        )

    @app.post("/v1/transfers/{transfer_id}:accept")
    def api_accept_transfer(
        transfer_id: uuid.UUID,
        body: AcceptTransferSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return accept_transfer(
            db_pool,
            auth,
            transfer_id=transfer_id,
            idempotency_key=body.idempotency_key,
        )

    @app.post("/v1/transfers/{transfer_id}:reject")
    def api_reject_transfer(
        transfer_id: uuid.UUID,
        body: RejectTransferSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return reject_transfer(
            db_pool,
            auth,
            transfer_id=transfer_id,
            reason=body.reason,
        )

    @app.post("/v1/shared-services:match-or-create")
    def api_match_shared_service(
        body: MatchSharedServiceSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return match_or_create_shared_service(
            db_pool,
            auth,
            requesting_task_id=body.requesting_task_id,
            request_key=body.request_key,
            work_manifest=body.work_manifest,
            service_owner_id=body.service_owner_id,
            binding_ref=body.binding_ref,
        )

    @app.post("/v1/shared-services:unsubscribe")
    def api_cancel_shared_service(
        body: CancelSharedServiceSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return cancel_shared_subscription(
            db_pool,
            auth,
            requesting_task_id=body.requesting_task_id,
            request_key=body.request_key,
            reason=body.reason,
        )

    # --- M3 (PK12 + PK14) Evolution, Procurement, Comparison & Founder Console Endpoints ---
    @app.get("/console", response_class=HTMLResponse)
    def founder_console_ui() -> HTMLResponse:
        return HTMLResponse(content=FOUNDER_CONSOLE_HTML)

    @app.get("/v1/console/overview")
    def api_console_overview(auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        return get_console_overview(db_pool, auth)

    @app.get("/v1/console/weekly-digest")
    def api_console_weekly_digest(
        week_key: str = Query(..., min_length=1),
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return get_weekly_digest(db_pool, auth, week_key=week_key)

    @app.post("/v1/console/notifications/{notification_id}:ack")
    def api_ack_notification(
        notification_id: uuid.UUID,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return acknowledge_notification(db_pool, auth, notification_id=notification_id)

    @app.post("/v1/evolution/thresholds")
    def api_configure_thresholds(
        body: ThresholdConfigSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return configure_thresholds(
            db_pool, auth,
            min_samples=body.min_samples,
            improve_threshold_bps=body.improve_threshold_bps,
            degrade_threshold_bps=body.degrade_threshold_bps,
            observation_window_days=body.observation_window_days,
            level2_experiment_ratio_bps=body.level2_experiment_ratio_bps,
            baseline_freeze_auto=body.baseline_freeze_auto,
            reason=body.reason,
        )

    @app.post("/v1/evolution/experiences")
    def api_record_experience(
        body: RecordExperienceSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return record_experience(
            db_pool, auth,
            claim=body.claim, scope=body.scope, adjustment_level=body.adjustment_level,
            evidence_refs=body.evidence_refs, sample_count=body.sample_count,
            baseline_metric_bps=body.baseline_metric_bps,
            observed_metric_bps=body.observed_metric_bps,
            delta_bps=body.delta_bps,
        )

    @app.post("/v1/evolution/experiences/{experience_id}:evaluate")
    def api_evaluate_experience(
        experience_id: uuid.UUID,
        body: EvaluateExperienceSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return evaluate_and_update_experience(
            db_pool, auth,
            experience_id=experience_id,
            new_sample_count=body.new_sample_count,
            baseline_metric_bps=body.baseline_metric_bps,
            observed_metric_bps=body.observed_metric_bps,
            delta_bps=body.delta_bps,
            evidence_update=body.evidence_update,
        )

    @app.get("/v1/evolution/experiences/trace")
    def api_trace_experiences(
        artifact_id: uuid.UUID | None = Query(default=None),
        task_id: uuid.UUID | None = Query(default=None),
        auth: AuthContext = Depends(get_auth),
    ) -> list[dict[str, Any]]:
        return trace_delivery_experiences(db_pool, auth, artifact_id=artifact_id, task_id=task_id)

    @app.post("/v1/evolution/adjustments")
    def api_propose_adjustment(
        body: ProposeAdjustmentSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return propose_or_apply_adjustment(
            db_pool, auth,
            level=body.level, category=body.category, title=body.title,
            target_scope=body.target_scope, week_key=body.week_key,
            experience_id=body.experience_id, is_exploration=body.is_exploration,
            traffic_ratio_bps=body.traffic_ratio_bps, hypothesis=body.hypothesis,
            data_evidence=body.data_evidence,
        )

    @app.post("/v1/evolution/adjustments/{proposal_id}:decide")
    def api_decide_adjustment(
        proposal_id: uuid.UUID,
        body: DecideAdjustmentSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return decide_adjustment(
            db_pool, auth,
            proposal_id=proposal_id, approve=body.approve, reason=body.reason,
        )

    @app.post("/v1/procurement/{procurement_id}:approve")
    def api_approve_mcp(
        procurement_id: uuid.UUID,
        body: ApproveMcpSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return founder_approve_and_activate_mcp(
            db_pool, auth,
            procurement_id=procurement_id,
            trials=body.trials, passes=body.passes,
            exception_coverage=body.exception_coverage,
            scope_ref=body.scope_ref, expires_at=body.expires_at,
            reason=body.reason, grantee_principal_id=body.grantee_principal_id,
        )

    @app.post("/v1/procurement/mcp:quarantine")
    def api_quarantine_mcp(
        body: QuarantineMcpSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return quarantine_and_recover_bad_mcp(
            db_pool, auth,
            capability_ref=body.capability_ref,
            bad_version=body.bad_version,
            reason=body.reason,
        )

    @app.post("/v1/comparison/studies")
    def api_create_study(
        body: CreateStudySchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return create_comparison_study(
            db_pool, auth,
            name=body.name, account_ref=body.account_ref,
            deliverable_category=body.deliverable_category,
            quality_rubric_version=body.quality_rubric_version,
            min_weekly_deliverables=body.min_weekly_deliverables,
            max_relative_delta_bps=body.max_relative_delta_bps,
            min_weeks_per_phase=body.min_weeks_per_phase,
            cost_unit=body.cost_unit,
            weekly_founder_minutes_cap=body.weekly_founder_minutes_cap,
            minutes_method_ref=body.minutes_method_ref,
        )

    @app.post("/v1/comparison/studies/{study_id}/weeks")
    def api_record_week(
        study_id: uuid.UUID,
        body: RecordWeekSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return record_comparison_week(
            db_pool, auth,
            study_id=study_id, phase=body.phase, week_key=body.week_key,
            week_index=body.week_index, quality_rubric_version=body.quality_rubric_version,
            attempts=body.attempts, qualified_deliverables=body.qualified_deliverables,
            failed_count=body.failed_count, unknown_count=body.unknown_count,
            allocated_cost_micro=body.allocated_cost_micro,
            unallocated_cost_micro=body.unallocated_cost_micro,
            founder_minutes=body.founder_minutes,
            business_metrics=body.business_metrics,
            evidence_ref=body.evidence_ref,
            is_complete_week=body.is_complete_week,
        )

    @app.get("/v1/comparison/studies/{study_id}:evaluate")
    def api_evaluate_study(
        study_id: uuid.UUID,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return evaluate_comparison_study(db_pool, auth, study_id=study_id)

    # --- M4 (PK15 + PK16) Disaster Recovery, Commerce & Operational Governance Endpoints ---
    @app.post("/v1/dr/backup-manifest")
    def api_dr_backup_manifest(
        body: BackupManifestSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return capture_backup_manifest(db_pool, auth, backup_ref=body.backup_ref)

    @app.post("/v1/dr/recover")
    def api_dr_recover(
        body: DrRecoverSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return execute_dr_recovery(
            db_pool, auth,
            backup_manifest=body.backup_manifest,
            staging_store=store,
            old_site_fenced=body.old_site_fenced,
            old_site_fence_evidence=body.old_site_fence_evidence,
            post_backup_action_receipts=body.post_backup_action_receipts,
            post_backup_bills=body.post_backup_bills,
        )

    @app.post("/v1/commerce/commitments")
    def api_create_commitment(
        body: CreateCommitmentSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return create_customer_commitment(
            db_pool, auth,
            customer_ref=body.customer_ref, promised_scope=body.promised_scope,
            authority_ref=body.authority_ref, accountable_owner=body.accountable_owner,
            org_id=body.org_id, deadline=body.deadline, grant_id=body.grant_id,
            project_id=body.project_id, acceptance_criteria=body.acceptance_criteria,
            refund_policy=body.refund_policy,
        )

    @app.post("/v1/commerce/commitments/{commitment_id}:handover")
    def api_handover_commitment(
        commitment_id: uuid.UUID,
        body: HandoverCommitmentSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return handover_commitment(
            db_pool, auth,
            commitment_id=commitment_id, new_owner_id=body.new_owner_id,
            new_org_id=body.new_org_id, reason=body.reason,
        )

    @app.post("/v1/commerce/revenue")
    def api_record_revenue(
        body: RecordRevenueSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return record_revenue(
            db_pool, auth,
            customer_ref=body.customer_ref, provider_account=body.provider_account,
            unit=body.unit, amount_micro=body.amount_micro, stage=body.stage,
            is_simulated=body.is_simulated, commitment_id=body.commitment_id,
            payment_evidence_ref=body.payment_evidence_ref,
        )

    @app.post("/v1/commerce/revenue/{revenue_id}:advance")
    def api_advance_revenue(
        revenue_id: uuid.UUID,
        body: AdvanceRevenueSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return advance_revenue_stage(
            db_pool, auth,
            revenue_id=revenue_id, new_stage=body.new_stage,
            payment_evidence_ref=body.payment_evidence_ref,
        )

    @app.post("/v1/commerce/refunds")
    def api_record_refund(
        body: RecordRefundSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return record_refund(
            db_pool, auth,
            revenue_id=body.revenue_id, provider_account=body.provider_account,
            refund_receipt_key=body.refund_receipt_key, amount_micro=body.amount_micro,
            reason=body.reason, evidence_ref=body.evidence_ref, action_id=body.action_id,
        )

    @app.get("/v1/commerce/summary")
    def api_commerce_summary(auth: AuthContext = Depends(get_auth)) -> dict[str, Any]:
        return get_commercial_summary(db_pool, auth)

    @app.post("/v1/governance/decisions")
    def api_create_decision(
        body: CreateDecisionSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return create_decision_case(
            db_pool, auth,
            title=body.title, goal_ref=body.goal_ref, options=body.options,
            hard_constraints=body.hard_constraints, deadline=body.deadline,
        )

    @app.post("/v1/governance/initiatives")
    def api_submit_initiative(
        body: SubmitInitiativeSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return submit_initiative_proposal(
            db_pool, auth,
            mission_ref=body.mission_ref, trigger_kind=body.trigger_kind,
            dedup_key=body.dedup_key, derive_depth=body.derive_depth,
            max_derive_depth=body.max_derive_depth,
            estimated_cost_micro=body.estimated_cost_micro,
            min_verification_plan=body.min_verification_plan,
            cooldown_minutes=body.cooldown_minutes,
            estimated_value_note=body.estimated_value_note,
            evidence_refs=body.evidence_refs,
        )

    @app.post("/v1/governance/projects")
    def api_create_project(
        body: CreateProjectSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return create_project(
            db_pool, auth,
            name=body.name, charter=body.charter, org_id=body.org_id,
            budget_account_id=body.budget_account_id, exit_criteria=body.exit_criteria,
        )

    @app.post("/v1/governance/projects/{project_id}:transition")
    def api_transition_project(
        project_id: uuid.UUID,
        body: TransitionProjectSchema,
        auth: AuthContext = Depends(get_auth),
    ) -> dict[str, Any]:
        return transition_project(db_pool, auth, project_id=project_id, new_status=body.new_status)

    return app
