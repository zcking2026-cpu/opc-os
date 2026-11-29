"""M30 No-Model Bootstrap: initialize company, founder, constitution, budget account, and stop channel."""
from __future__ import annotations

import dataclasses
import datetime
import json
import uuid
from typing import Iterable

from opc_os.auth.service import (
    FOUNDER_DEFAULT_PERMISSIONS,
    AuthContext,
    _ensure_scope_generation,
    generate_raw_token,
    hash_token,
    require_permission,
)
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError


@dataclasses.dataclass(frozen=True)
class BootstrapResult:
    company_id: uuid.UUID
    root_org_id: uuid.UUID
    founder_id: uuid.UUID
    founder_token: str
    budget_account_id: uuid.UUID
    resource_pool_id: uuid.UUID
    constitution_version: int


def bootstrap_company(
    pool: DbPoolManager,
    *,
    company_name: str,
    initial_budget_limit: int = 100_000_000,
    unit: str = "micro-USD",
    period_days: int = 30,
    weekly_founder_minutes_cap: int | None = None,
    parent_overage_policy: str = "SINGLE_LAYER_ONLY",
    inference_slot_capacity: int = 8,
    token_ttl_days: int = 365,
) -> BootstrapResult:
    """Create a complete minimal OPC company with ZERO LLM / external model dependencies (M30)."""
    if not company_name or not company_name.strip():
        raise OpcError("INVALID_REQUEST", "company_name must be non-empty")
    if initial_budget_limit < 0:
        raise OpcError("INVALID_REQUEST", "initial_budget_limit must be >= 0")

    company_id = uuid.uuid4()
    root_org_id = uuid.uuid4()
    founder_id = uuid.uuid4()
    budget_account_id = uuid.uuid4()
    resource_pool_id = uuid.uuid4()
    root_grant_id = uuid.uuid4()
    raw_token = generate_raw_token()
    token_hash = hash_token(raw_token)
    now = datetime.datetime.now(datetime.timezone.utc)
    period_end = now + datetime.timedelta(days=period_days)
    token_exp = now + datetime.timedelta(days=token_ttl_days)
    grant_exp = now + datetime.timedelta(days=3650)

    with pool.tenant_transaction(company_id) as conn:
        conn.execute(
            "INSERT INTO opc.company (id, name) VALUES (%s, %s)",
            (company_id, company_name.strip()),
        )
        conn.execute(
            "INSERT INTO opc.company_guard (company_id) VALUES (%s)",
            (company_id,),
        )
        guard = CompanyGuard.acquire(conn, company_id)

        conn.execute(
            "INSERT INTO opc.organization (company_id, id, parent_id, name) VALUES (%s, %s, NULL, %s)",
            (company_id, root_org_id, "Executive"),
        )
        conn.execute(
            "INSERT INTO opc.principal (company_id, id, org_id, kind, active) VALUES (%s, %s, %s, 'human', true)",
            (company_id, founder_id, root_org_id),
        )
        conn.execute(
            """
            INSERT INTO opc.company_constitution
              (company_id, version, founder_id, parent_overage_policy, default_currency_unit,
               weekly_founder_minutes_cap, policy_doc)
            VALUES (%s, 1, %s, %s, %s, %s, %s::jsonb)
            """,
            (
                company_id,
                founder_id,
                parent_overage_policy,
                unit,
                weekly_founder_minutes_cap,
                json.dumps({"human_sovereignty": True, "no_model_bootstrap": True}),
            ),
        )
        for perm in FOUNDER_DEFAULT_PERMISSIONS:
            conn.execute(
                """
                INSERT INTO opc.principal_permission (company_id, principal_id, permission, granted_by)
                VALUES (%s, %s, %s, %s)
                """,
                (company_id, founder_id, perm, founder_id),
            )
        conn.execute(
            """
            INSERT INTO opc.grant_record
              (company_id, id, principal_id, issuer_id, parent_id, scope_ref, purpose, expires_at)
            VALUES (%s, %s, %s, %s, NULL, 'company', 'governance', %s)
            """,
            (company_id, root_grant_id, founder_id, founder_id, grant_exp),
        )
        _ensure_scope_generation(conn, company_id, founder_id, "company")
        conn.execute(
            """
            INSERT INTO opc.budget_account
              (company_id, id, parent_id, unit, period_start, period_end, cap, status)
            VALUES (%s, %s, NULL, %s, %s, %s, %s, 'OPEN')
            """,
            (company_id, budget_account_id, unit, now, period_end, initial_budget_limit),
        )
        conn.execute(
            """
            INSERT INTO opc.resource_pool (company_id, id, kind, unit, capacity, reserved)
            VALUES (%s, %s, 'inference_slot', 'slot', %s, 0)
            """,
            (company_id, resource_pool_id, inference_slot_capacity),
        )
        conn.execute(
            """
            INSERT INTO opc.auth_token (token_hash, company_id, principal_id, label, expires_at)
            VALUES (%s, %s, %s, 'founder-bootstrap', %s)
            """,
            (token_hash, company_id, founder_id, token_exp),
        )
        guard.record_audit(founder_id, "bootstrap.init_company", "ALLOW", f"company:{company_id}")
        guard.emit_outbox(
            "company.bootstrapped",
            company_id,
            1,
            {
                "company_id": str(company_id),
                "founder_id": str(founder_id),
                "budget_account_id": str(budget_account_id),
                "unit": unit,
                "cap": initial_budget_limit,
            },
        )

    return BootstrapResult(
        company_id=company_id,
        root_org_id=root_org_id,
        founder_id=founder_id,
        founder_token=raw_token,
        budget_account_id=budget_account_id,
        resource_pool_id=resource_pool_id,
        constitution_version=1,
    )


def create_principal_with_token(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    org_id: uuid.UUID,
    kind: str,
    permissions: Iterable[str],
    label: str = "principal",
    token_ttl_days: int = 90,
) -> tuple[uuid.UUID, str]:
    """Create a scoped principal (human/agent/service) and issue its Bearer token under company_guard."""
    require_permission(auth, "company.admin")
    if kind not in ("human", "agent", "service"):
        raise OpcError("INVALID_REQUEST", f"Invalid principal kind: {kind}")

    principal_id = uuid.uuid4()
    raw_token = generate_raw_token()
    token_hash = hash_token(raw_token)
    expires_at = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(days=token_ttl_days)
    perm_list = list(permissions)

    def _tx(guard: CompanyGuard) -> tuple[uuid.UUID, str]:
        guard.require_not_stopped()
        guard.conn.execute(
            "INSERT INTO opc.principal (company_id, id, org_id, kind, active) VALUES (%s, %s, %s, %s, true)",
            (guard.company_id, principal_id, org_id, kind),
        )
        for perm in perm_list:
            guard.conn.execute(
                """
                INSERT INTO opc.principal_permission (company_id, principal_id, permission, granted_by)
                VALUES (%s, %s, %s, %s)
                """,
                (guard.company_id, principal_id, perm, auth.principal_id),
            )
        guard.conn.execute(
            """
            INSERT INTO opc.auth_token (token_hash, company_id, principal_id, label, expires_at, issued_recovery_epoch)
            VALUES (%s, %s, %s, %s, %s, %s)
            """,
            (token_hash, guard.company_id, principal_id, label, expires_at, guard.state.recovery_epoch),
        )
        _ensure_scope_generation(guard.conn, guard.company_id, principal_id, "company")
        guard.record_audit(auth.principal_id, "principal.create", "ALLOW", f"principal:{principal_id}")
        return principal_id, raw_token

    return run_guarded_tx(pool, auth.company_id, _tx)
