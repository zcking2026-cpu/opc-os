"""Pydantic v2 request/response schemas strictly aligned with docs/spec-v1.3.2/engineering/schemas/*.json."""
from __future__ import annotations

import datetime
import uuid
from typing import Any

from pydantic import BaseModel, ConfigDict, Field


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class CommandResultSchema(BaseModel):
    correlation_id: str
    result_ref: str
    current_version: int
    status: str


class CreateTaskSchema(StrictModel):
    company_id: uuid.UUID
    request_id: uuid.UUID
    idempotency_key: str = Field(min_length=1)
    expected_version: int = Field(ge=0)
    task_id: uuid.UUID
    root_id: uuid.UUID
    parent_id: uuid.UUID | None = None
    owner_id: uuid.UUID
    contract_ref: str = Field(min_length=1)
    goal_ref: str = Field(min_length=1)
    plan_ref: str = Field(min_length=1)
    deadline: datetime.datetime


class ClaimStepSchema(StrictModel):
    company_id: uuid.UUID
    request_id: uuid.UUID
    idempotency_key: str = Field(min_length=1)
    expected_version: int = Field(ge=0)
    step_id: uuid.UUID
    run_id: uuid.UUID
    worker_id: uuid.UUID
    profile_ref: str = Field(min_length=1)
    resource_request_ref: str = Field(min_length=1)
    lease_ttl_seconds: int = 60
    envelope_id: uuid.UUID | None = None
    reserve_amount: int = 0
    resource_pool_id: uuid.UUID | None = None
    resource_amount: int = 0


class HeartbeatSchema(StrictModel):
    company_id: uuid.UUID
    request_id: uuid.UUID
    idempotency_key: str = Field(min_length=1)
    expected_version: int = Field(ge=0)
    step_id: uuid.UUID
    lease_id: uuid.UUID
    epoch: int = Field(ge=1)
    extend_seconds: int = 60


class CheckpointSchema(StrictModel):
    company_id: uuid.UUID
    request_id: uuid.UUID
    idempotency_key: str = Field(min_length=1)
    expected_version: int = Field(ge=0)
    run_id: uuid.UUID
    lease_id: uuid.UUID
    epoch: int = Field(ge=1)
    checkpoint_ref: str = Field(min_length=1)
    checksum: str = Field(pattern=r"^[0-9a-f]{64}$")


class PrepareActionSchema(StrictModel):
    company_id: uuid.UUID
    request_id: uuid.UUID
    idempotency_key: str = Field(min_length=1)
    expected_version: int = Field(ge=0)
    step_id: uuid.UUID
    business_key: str = Field(min_length=1)
    capability_ref: str = Field(min_length=1)
    params_hash: str = Field(pattern=r"^[0-9a-f]{64}$")
    target_ref: str = Field(min_length=1)
    params_ref: str = Field(min_length=1)


class ApproveActionSchema(StrictModel):
    company_id: uuid.UUID
    request_id: uuid.UUID
    idempotency_key: str = Field(min_length=1)
    expected_version: int = Field(ge=0)
    action_id: uuid.UUID
    params_hash: str = Field(pattern=r"^[0-9a-f]{64}$")
    scope_ref: str = Field(min_length=1)
    uses: int = Field(ge=1)
    expires_at: datetime.datetime


class CommitActionSchema(StrictModel):
    company_id: uuid.UUID
    request_id: uuid.UUID
    idempotency_key: str = Field(min_length=1)
    expected_version: int = Field(ge=0)
    action_id: uuid.UUID
    approval_id: uuid.UUID
    lease_id: uuid.UUID
    reservation_id: uuid.UUID
    lease_epoch: int = Field(ge=1)
    stop_epoch: int = Field(ge=0)
    provider_account: str = "default:provider"


class ReconcileActionSchema(StrictModel):
    company_id: uuid.UUID
    request_id: uuid.UUID
    idempotency_key: str = Field(min_length=1)
    expected_version: int | None = None
    action_id: uuid.UUID
    evidence_ref: str = Field(min_length=1)
    attempt_id: uuid.UUID | None = None
    provider_account: str = "default:provider"
    receipt_key: str | None = None
    outcome: str = "EFFECT_CONFIRMED"


class SettleUsageSchema(StrictModel):
    company_id: uuid.UUID
    request_id: uuid.UUID
    idempotency_key: str = Field(min_length=1)
    expected_version: int | None = None
    reservation_id: uuid.UUID | None = None
    provider_account: str = Field(min_length=1)
    bill_line: str = Field(min_length=1)
    actual_amount: int
    unit: str = Field(min_length=1)
    evidence_ref: str = Field(min_length=1)
    final: bool = False
    correction_of_bill_line: str | None = None
    billing_kind: str = "line"
    period_start: datetime.datetime | None = None
    period_end: datetime.datetime | None = None
    seal_ref: str | None = None


class AllocationLineSchema(StrictModel):
    reservation_id: uuid.UUID
    amount: int
    original_allocation_id: uuid.UUID | None = None


class AllocateUsageSchema(StrictModel):
    request_id: uuid.UUID
    company_id: uuid.UUID
    idempotency_key: str = Field(min_length=1)
    fact_id: uuid.UUID
    allocations: list[AllocationLineSchema]


class FinalizeReservationSchema(StrictModel):
    company_id: uuid.UUID
    request_id: uuid.UUID
    idempotency_key: str = Field(min_length=1)
    reservation_id: uuid.UUID
    expected_version: int = Field(ge=0)
    reason: str
    evidence_ref: str = Field(min_length=1)


class StopCompanySchema(StrictModel):
    company_id: uuid.UUID
    request_id: uuid.UUID
    idempotency_key: str = Field(min_length=1)
    expected_version: int = Field(ge=0)
    scope: str = Field(min_length=1)
    reason: str = Field(min_length=1)
    expected_epoch: int = Field(ge=0)


class RegisterArtifactSchema(StrictModel):
    company_id: uuid.UUID
    request_id: uuid.UUID
    idempotency_key: str = Field(min_length=1)
    expected_version: int = Field(ge=0)
    task_id: uuid.UUID
    logical_id: uuid.UUID
    content_hash: str = Field(pattern=r"^[0-9a-f]{64}$")
    storage_ref: str = Field(min_length=1)
    rights_ref: str = Field(min_length=1)
    classification: str = Field(min_length=1)


class OpenSubscriptionSchema(StrictModel):
    request_id: uuid.UUID
    idempotency_key: str = Field(min_length=1)
    scope_ref: str = Field(min_length=1)
    purpose: str = Field(min_length=1)
    filter_ref: str = "all"
    consumer_kind: str = "facts"
    checkpoint_ref: str | None = None


class BootstrapRequestSchema(StrictModel):
    company_name: str = Field(min_length=1)
    initial_budget_limit: int = 100_000_000
    unit: str = "micro-USD"
    period_days: int = 30
    weekly_founder_minutes_cap: int | None = None


class PricingRegisterSchema(StrictModel):
    provider: str = Field(min_length=1)
    model_name: str = Field(min_length=1)
    price_version: int = Field(ge=1)
    unit: str = "micro-USD"
    input_per_million_micro: int = Field(ge=0)
    output_per_million_micro: int = Field(ge=0)
    cached_input_per_million_micro: int = Field(default=0, ge=0)
    reasoning_per_million_micro: int = Field(default=0, ge=0)
    source_ref: str = "official-pricing"


# --- M2 (PK10) Organization, Routing, Control & Shared Service Schemas ---
class InstallPresetOrgsSchema(StrictModel):
    root_org_id: uuid.UUID
    budget_account_id: uuid.UUID


class RouteOrgRequestSchema(StrictModel):
    requesting_task_id: uuid.UUID
    request_key: str = Field(min_length=1)
    source_org_id: uuid.UUID
    target_service_id: str = Field(min_length=1)
    dependency_kind: str = Field(pattern=r"^(REQUIRED|OPTIONAL)$")
    return_to_principal_id: uuid.UUID
    payload: dict[str, Any] | None = None
    max_hops: int = Field(default=8, ge=1, le=32)


class RedirectTaskSchema(StrictModel):
    expected_old_version: int = Field(ge=0)
    new_goal_ref: str = Field(min_length=1)
    new_plan_ref: str = Field(min_length=1)
    new_contract_ref: str = Field(min_length=1)
    reason: str = Field(min_length=1)
    reusable_artifacts: list[str] | None = None


class ProposeTransferSchema(StrictModel):
    task_id: uuid.UUID
    to_owner_id: uuid.UUID
    expected_task_version: int = Field(ge=0)
    commitments: list[dict[str, Any]] | None = None
    unresolved_facts: list[str] | None = None
    reason: str = Field(default="accountability handover", min_length=1)
    expires_at: datetime.datetime


class AcceptTransferSchema(StrictModel):
    idempotency_key: str = Field(min_length=1)


class RejectTransferSchema(StrictModel):
    reason: str = Field(min_length=1)


class MatchSharedServiceSchema(StrictModel):
    requesting_task_id: uuid.UUID
    request_key: str = Field(min_length=1)
    work_manifest: dict[str, Any]
    service_owner_id: uuid.UUID
    binding_ref: str = Field(min_length=1)


class CancelSharedServiceSchema(StrictModel):
    requesting_task_id: uuid.UUID
    request_key: str = Field(min_length=1)
    reason: str = Field(default="consumer exited", min_length=1)


# --- M3 (PK12 + PK14) Evolution, Procurement, Comparison & Console Schemas ---
class ThresholdConfigSchema(StrictModel):
    min_samples: int = Field(ge=1)
    improve_threshold_bps: int = Field(ge=1)
    degrade_threshold_bps: int = Field(ge=1)
    observation_window_days: int = Field(ge=1)
    level2_experiment_ratio_bps: int = Field(default=2000, ge=1, le=5000)
    baseline_freeze_auto: bool = False
    reason: str = Field(default="founder threshold configuration", min_length=1)


class RecordExperienceSchema(StrictModel):
    claim: str = Field(min_length=1)
    scope: dict[str, Any] = Field(default_factory=dict)
    adjustment_level: int = Field(ge=1, le=3)
    evidence_refs: dict[str, Any] = Field(default_factory=dict)
    sample_count: int = Field(ge=0)
    baseline_metric_bps: int = 0
    observed_metric_bps: int = 0
    delta_bps: int = 0


class EvaluateExperienceSchema(StrictModel):
    new_sample_count: int = Field(ge=0)
    baseline_metric_bps: int = 0
    observed_metric_bps: int = 0
    delta_bps: int = 0
    evidence_update: dict[str, Any] = Field(default_factory=dict)


class ProposeAdjustmentSchema(StrictModel):
    level: int = Field(ge=1, le=4)
    category: str = Field(min_length=1)
    title: str = Field(min_length=1)
    target_scope: dict[str, Any] = Field(default_factory=dict)
    week_key: str = Field(min_length=1)
    experience_id: uuid.UUID | None = None
    is_exploration: bool = False
    traffic_ratio_bps: int | None = None
    hypothesis: str = ""
    data_evidence: dict[str, Any] | None = None


class DecideAdjustmentSchema(StrictModel):
    approve: bool
    reason: str = Field(min_length=1)


class ApproveMcpSchema(StrictModel):
    trials: int = Field(ge=1)
    passes: int = Field(ge=0)
    exception_coverage: bool
    scope_ref: str = Field(min_length=1)
    expires_at: datetime.datetime
    reason: str = Field(min_length=1)
    grantee_principal_id: uuid.UUID | None = None


class QuarantineMcpSchema(StrictModel):
    capability_ref: str = Field(min_length=1)
    bad_version: str = Field(min_length=1)
    reason: str = Field(min_length=1)


class CreateStudySchema(StrictModel):
    name: str = Field(min_length=1)
    account_ref: str = Field(min_length=1)
    deliverable_category: str = Field(min_length=1)
    quality_rubric_version: str = Field(min_length=1)
    min_weekly_deliverables: int = Field(ge=1)
    max_relative_delta_bps: int = Field(ge=0, lt=10000)
    min_weeks_per_phase: int = Field(default=2, ge=2)
    cost_unit: str = "micro-USD"
    weekly_founder_minutes_cap: int = Field(default=60, ge=1)
    minutes_method_ref: str = "console_timer:v1"


class RecordWeekSchema(StrictModel):
    phase: str = Field(pattern=r"^(BASELINE|CLOSED_LOOP)$")
    week_key: str = Field(min_length=1)
    week_index: int = Field(ge=1)
    quality_rubric_version: str = Field(min_length=1)
    attempts: int = Field(ge=0)
    qualified_deliverables: int = Field(ge=0)
    failed_count: int = Field(default=0, ge=0)
    unknown_count: int = Field(default=0, ge=0)
    allocated_cost_micro: int = Field(default=0, ge=0)
    unallocated_cost_micro: int = Field(default=0, ge=0)
    founder_minutes: int = Field(ge=0)
    business_metrics: dict[str, Any] | None = None
    evidence_ref: str = "ev:weekly-ledger"
    is_complete_week: bool = True


# --- M4 (PK15 + PK16) Disaster Recovery, Commerce & Operational Governance Schemas ---
class BackupManifestSchema(StrictModel):
    backup_ref: str = Field(min_length=1)


class DrRecoverSchema(StrictModel):
    backup_manifest: dict[str, Any]
    old_site_fenced: bool
    old_site_fence_evidence: str | None = None
    post_backup_action_receipts: list[dict[str, Any]] | None = None
    post_backup_bills: list[dict[str, Any]] | None = None


class CreateCommitmentSchema(StrictModel):
    customer_ref: str = Field(min_length=1)
    promised_scope: str = Field(min_length=1)
    authority_ref: str = Field(min_length=1)
    accountable_owner: uuid.UUID
    org_id: uuid.UUID
    deadline: datetime.datetime
    grant_id: uuid.UUID | None = None
    project_id: uuid.UUID | None = None
    acceptance_criteria: dict[str, Any] | None = None
    refund_policy: dict[str, Any] | None = None


class HandoverCommitmentSchema(StrictModel):
    new_owner_id: uuid.UUID
    new_org_id: uuid.UUID
    reason: str = Field(min_length=1)


class RecordRevenueSchema(StrictModel):
    customer_ref: str = Field(min_length=1)
    provider_account: str = Field(min_length=1)
    unit: str = "micro-USD"
    amount_micro: int = Field(ge=1)
    stage: str = Field(pattern=r"^(ESTIMATED|CONTRACTED|SETTLED|CASH_RECEIVED)$")
    is_simulated: bool = False
    commitment_id: uuid.UUID | None = None
    payment_evidence_ref: str | None = None


class AdvanceRevenueSchema(StrictModel):
    new_stage: str = Field(pattern=r"^(CONTRACTED|SETTLED|CASH_RECEIVED)$")
    payment_evidence_ref: str | None = None


class RecordRefundSchema(StrictModel):
    revenue_id: uuid.UUID
    provider_account: str = Field(min_length=1)
    refund_receipt_key: str = Field(min_length=1)
    amount_micro: int = Field(ge=1)
    reason: str = Field(min_length=1)
    evidence_ref: str = Field(min_length=1)
    action_id: uuid.UUID | None = None


class CreateDecisionSchema(StrictModel):
    title: str = Field(min_length=1)
    goal_ref: str = Field(min_length=1)
    options: list[str] = Field(min_length=2)
    hard_constraints: list[str] = Field(default_factory=list)
    deadline: datetime.datetime


class SubmitInitiativeSchema(StrictModel):
    mission_ref: str = Field(min_length=1)
    trigger_kind: str = Field(pattern=r"^(schedule|market_signal|metric_drift|asset_expiry|repeat_failure)$")
    dedup_key: str = Field(min_length=1)
    derive_depth: int = Field(default=0, ge=0)
    max_derive_depth: int = Field(default=2, ge=0)
    estimated_cost_micro: int = Field(default=0, ge=0)
    min_verification_plan: str = Field(min_length=1)
    cooldown_minutes: int = Field(default=60, ge=1)
    estimated_value_note: str = ""
    evidence_refs: list[str] | None = None


class CreateProjectSchema(StrictModel):
    name: str = Field(min_length=1)
    charter: str = Field(min_length=1)
    org_id: uuid.UUID
    budget_account_id: uuid.UUID | None = None
    exit_criteria: dict[str, Any] | None = None


class TransitionProjectSchema(StrictModel):
    new_status: str = Field(pattern=r"^(APPROVED|ACTIVE|PAUSED|CLOSING|CLOSED)$")
