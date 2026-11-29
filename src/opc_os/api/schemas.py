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
