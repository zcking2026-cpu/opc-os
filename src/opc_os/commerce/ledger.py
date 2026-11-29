"""Customer Commitments, Real vs Simulated Revenue Separation & Linked Refunds (G22 / AC-M21 / AC-M22)."""
from __future__ import annotations

import datetime
import json
import uuid
from typing import Any

from psycopg.rows import dict_row

from opc_os.auth.service import AuthContext, require_permission, verify_grant_chain
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError

_REVENUE_STAGE_ORDER = {"ESTIMATED": 0, "CONTRACTED": 1, "SETTLED": 2, "CASH_RECEIVED": 3}


def create_customer_commitment(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    customer_ref: str,
    promised_scope: str,
    authority_ref: str,
    accountable_owner: uuid.UUID,
    org_id: uuid.UUID,
    deadline: datetime.datetime,
    grant_id: uuid.UUID | None = None,
    project_id: uuid.UUID | None = None,
    acceptance_criteria: dict[str, Any] | None = None,
    refund_policy: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """AC-M22: Create an authorized CustomerCommitment; unauthorized agents are strictly blocked."""
    require_permission(auth, "commerce.commit")
    comm_id = uuid.uuid4()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        # Non-human callers MUST hold an active unrevoked grant chain for commerce commitments!
        if auth.kind != "human":
            verify_grant_chain(guard.conn, guard.company_id, auth.principal_id, "commerce:commit", "customer_commitment")
        elif grant_id is not None:
            g_ok = guard.conn.execute(
                """
                SELECT 1 FROM opc.grant_record
                WHERE company_id = %s AND id = %s AND revoked_at IS NULL AND expires_at > clock_timestamp()
                """,
                (guard.company_id, grant_id),
            ).fetchone()
            if g_ok is None:
                raise OpcError("PERMISSION_DENIED", "Referenced commitment grant is invalid, revoked, or expired")

        owner_ok = guard.conn.execute(
            "SELECT active FROM opc.principal WHERE company_id = %s AND id = %s",
            (guard.company_id, accountable_owner),
        ).fetchone()
        if owner_ok is None or not owner_ok[0]:
            raise OpcError("INVALID_REQUEST", "Accountable owner principal not found or inactive")

        guard.conn.execute(
            """
            INSERT INTO opc.customer_commitment
              (company_id, id, customer_ref, promised_scope, authority_ref, grant_id,
               accountable_owner, org_id, project_id, deadline, acceptance_criteria,
               refund_policy, fulfillment_status, created_by, version)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, 'ACTIVE', %s, 0)
            """,
            (
                guard.company_id, comm_id, customer_ref.strip(), promised_scope.strip(),
                authority_ref.strip(), grant_id, accountable_owner, org_id, project_id, deadline,
                json.dumps(acceptance_criteria or {}), json.dumps(refund_policy or {}), auth.principal_id,
            ),
        )
        guard.record_audit(auth.principal_id, "commerce.commitment.create", "ALLOW", f"comm:{comm_id}:{customer_ref}")
        guard.emit_outbox(
            "commerce.commitment_created", comm_id, 0,
            {"commitment_id": str(comm_id), "customer_ref": customer_ref, "owner_id": str(accountable_owner)},
        )
        return {
            "commitment_id": str(comm_id),
            "customer_ref": customer_ref.strip(),
            "accountable_owner": str(accountable_owner),
            "org_id": str(org_id),
            "fulfillment_status": "ACTIVE",
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def verify_org_can_retire(pool: DbPoolManager, auth: AuthContext, *, org_id: uuid.UUID) -> dict[str, Any]:
    """AC-M22: Block organization retirement if any unfulfilled ACTIVE customer commitments remain."""
    require_permission(auth, "org.admin")
    with pool.tenant_transaction(auth.company_id) as conn:
        open_cnt = int(
            conn.execute(
                """
                SELECT count(*) FROM opc.customer_commitment
                WHERE company_id = %s AND org_id = %s AND fulfillment_status = 'ACTIVE'
                """,
                (auth.company_id, org_id),
            ).fetchone()[0]
        )
    if open_cnt > 0:
        raise OpcError(
            "DATA_CONFLICT",
            f"Organization {org_id} has {open_cnt} active unfulfilled customer commitment(s); formal handover required before retirement",
        )
    return {"org_id": str(org_id), "can_retire": True, "open_commitments": 0}


def handover_commitment(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    commitment_id: uuid.UUID,
    new_owner_id: uuid.UUID,
    new_org_id: uuid.UUID,
    reason: str,
) -> dict[str, Any]:
    """Formally transfer an active customer commitment's accountable owner & org before org retirement."""
    require_permission(auth, "commerce.commit")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        row = guard.conn.execute(
            "SELECT fulfillment_status, version FROM opc.customer_commitment WHERE company_id = %s AND id = %s FOR UPDATE",
            (guard.company_id, commitment_id),
        ).fetchone()
        if row is None:
            raise OpcError("INVALID_REQUEST", "Customer commitment not found")
        new_ver = int(row[1]) + 1
        guard.conn.execute(
            """
            UPDATE opc.customer_commitment
            SET accountable_owner = %s, org_id = %s, version = %s
            WHERE company_id = %s AND id = %s
            """,
            (new_owner_id, new_org_id, new_ver, guard.company_id, commitment_id),
        )
        guard.record_audit(auth.principal_id, "commerce.commitment.handover", "ALLOW", f"comm:{commitment_id}->owner:{new_owner_id}:{reason}")
        return {
            "commitment_id": str(commitment_id),
            "accountable_owner": str(new_owner_id),
            "org_id": str(new_org_id),
            "version": new_ver,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def record_revenue(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    customer_ref: str,
    provider_account: str,
    unit: str,
    amount_micro: int,
    stage: str,
    is_simulated: bool = False,
    commitment_id: uuid.UUID | None = None,
    payment_evidence_ref: str | None = None,
) -> dict[str, Any]:
    """G22 & AC-M21: Record commercial revenue strictly separating stage & simulated vs real; NEVER inflates budget cap!"""
    require_permission(auth, "commerce.revenue")
    if stage not in _REVENUE_STAGE_ORDER:
        raise OpcError("INVALID_REQUEST", f"Invalid revenue stage: {stage}")
    if amount_micro <= 0:
        raise OpcError("INVALID_REQUEST", "amount_micro must be > 0")
    if is_simulated and stage in ("SETTLED", "CASH_RECEIVED"):
        raise OpcError("DATA_CONFLICT", "Simulated revenue cannot be recorded as SETTLED or CASH_RECEIVED (G22)")
    if stage == "CASH_RECEIVED" and not (payment_evidence_ref and payment_evidence_ref.strip()):
        raise OpcError("INVALID_REQUEST", "CASH_RECEIVED requires non-empty payment_evidence_ref")

    rev_id = uuid.uuid4()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        recv_at = guard.conn.execute("SELECT clock_timestamp()").fetchone()[0] if stage == "CASH_RECEIVED" else None
        guard.conn.execute(
            """
            INSERT INTO opc.commercial_revenue_entry
              (company_id, id, commitment_id, customer_ref, provider_account, unit, amount_micro,
               stage, is_simulated, payment_evidence_ref, recorded_by, received_at, version)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 0)
            """,
            (
                guard.company_id, rev_id, commitment_id, customer_ref.strip(), provider_account.strip(),
                unit, amount_micro, stage, is_simulated,
                payment_evidence_ref.strip() if payment_evidence_ref else None, auth.principal_id, recv_at,
            ),
        )
        guard.record_audit(auth.principal_id, "commerce.revenue.record", "ALLOW", f"rev:{rev_id}:{stage}:sim={is_simulated}")
        return {
            "revenue_id": str(rev_id),
            "stage": stage,
            "is_simulated": is_simulated,
            "amount_micro": amount_micro,
            "unit": unit,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def advance_revenue_stage(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    revenue_id: uuid.UUID,
    new_stage: str,
    payment_evidence_ref: str | None = None,
) -> dict[str, Any]:
    """Advance real revenue monotonically (ESTIMATED -> CONTRACTED -> SETTLED -> CASH_RECEIVED); blocks simulated promotion!"""
    require_permission(auth, "commerce.revenue")
    if new_stage not in _REVENUE_STAGE_ORDER:
        raise OpcError("INVALID_REQUEST", f"Invalid revenue stage: {new_stage}")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.commercial_revenue_entry WHERE company_id = %s AND id = %s FOR UPDATE",
                (guard.company_id, revenue_id),
            )
            row = cur.fetchone()
        if row is None:
            raise OpcError("INVALID_REQUEST", "Revenue entry not found")
        if row["is_simulated"] and new_stage in ("SETTLED", "CASH_RECEIVED"):
            raise OpcError("DATA_CONFLICT", "Simulated forecast cannot be promoted to SETTLED or CASH_RECEIVED (G22)")
        if _REVENUE_STAGE_ORDER[new_stage] <= _REVENUE_STAGE_ORDER[row["stage"]]:
            raise OpcError("DATA_CONFLICT", f"Cannot regress revenue stage {row['stage']} -> {new_stage}")
        if new_stage == "CASH_RECEIVED" and not (payment_evidence_ref and payment_evidence_ref.strip()):
            raise OpcError("INVALID_REQUEST", "CASH_RECEIVED requires verified payment_evidence_ref")

        recv_at = guard.conn.execute("SELECT clock_timestamp()").fetchone()[0] if new_stage == "CASH_RECEIVED" else row["received_at"]
        ev_ref = payment_evidence_ref.strip() if payment_evidence_ref else row["payment_evidence_ref"]
        new_ver = int(row["version"]) + 1
        guard.conn.execute(
            """
            UPDATE opc.commercial_revenue_entry
            SET stage = %s, payment_evidence_ref = %s, received_at = %s, version = %s
            WHERE company_id = %s AND id = %s
            """,
            (new_stage, ev_ref, recv_at, new_ver, guard.company_id, revenue_id),
        )
        guard.record_audit(auth.principal_id, "commerce.revenue.advance", "ALLOW", f"rev:{revenue_id}:{row['stage']}->{new_stage}")
        return {"revenue_id": str(revenue_id), "stage": new_stage, "payment_evidence_ref": ev_ref, "version": new_ver}

    return run_guarded_tx(pool, auth.company_id, _tx)


def record_refund(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    revenue_id: uuid.UUID,
    provider_account: str,
    refund_receipt_key: str,
    amount_micro: int,
    reason: str,
    evidence_ref: str,
    action_id: uuid.UUID | None = None,
) -> dict[str, Any]:
    """AC-M22: Record an immutable refund strictly linked to a real CASH_RECEIVED revenue entry; idempotent & capped!"""
    require_permission(auth, "commerce.refund")
    if amount_micro <= 0:
        raise OpcError("INVALID_REQUEST", "Refund amount_micro must be > 0")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        # Deduplicate by (company_id, provider_account, refund_receipt_key)
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT * FROM opc.commercial_refund_entry
                WHERE company_id = %s AND provider_account = %s AND refund_receipt_key = %s
                """,
                (guard.company_id, provider_account, refund_receipt_key),
            )
            existing = cur.fetchone()
        if existing is not None:
            if int(existing["amount_micro"]) != amount_micro or existing["revenue_id"] != revenue_id:
                raise OpcError("DATA_CONFLICT", "Conflicting duplicate refund_receipt_key")
            return {
                "refund_id": str(existing["id"]),
                "revenue_id": str(existing["revenue_id"]),
                "amount_micro": int(existing["amount_micro"]),
                "deduplicated": True,
            }

        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.commercial_revenue_entry WHERE company_id = %s AND id = %s FOR UPDATE",
                (guard.company_id, revenue_id),
            )
            rev = cur.fetchone()
        if rev is None:
            raise OpcError("INVALID_REQUEST", "Original revenue entry not found")
        if rev["is_simulated"] or rev["stage"] != "CASH_RECEIVED":
            raise OpcError("DATA_CONFLICT", "Refunds must link strictly to real CASH_RECEIVED revenue")

        already_refunded = int(
            guard.conn.execute(
                "SELECT COALESCE(SUM(amount_micro), 0) FROM opc.commercial_refund_entry WHERE company_id = %s AND revenue_id = %s",
                (guard.company_id, revenue_id),
            ).fetchone()[0]
        )
        if already_refunded + amount_micro > int(rev["amount_micro"]):
            raise OpcError(
                "DATA_CONFLICT",
                f"Cumulative refund {already_refunded + amount_micro} exceeds original received revenue {rev['amount_micro']}",
            )

        refund_id = uuid.uuid4()
        guard.conn.execute(
            """
            INSERT INTO opc.commercial_refund_entry
              (company_id, id, revenue_id, provider_account, refund_receipt_key, unit,
               amount_micro, reason, action_id, approved_by, evidence_ref)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            """,
            (
                guard.company_id, refund_id, revenue_id, provider_account, refund_receipt_key,
                rev["unit"], amount_micro, reason, action_id, auth.principal_id, evidence_ref,
            ),
        )
        guard.record_audit(auth.principal_id, "commerce.refund.record", "ALLOW", f"refund:{refund_id}:rev={revenue_id}:amt={amount_micro}")
        guard.emit_outbox(
            "commerce.refund_recorded", refund_id, 0,
            {"refund_id": str(refund_id), "revenue_id": str(revenue_id), "amount_micro": amount_micro},
        )
        return {
            "refund_id": str(refund_id),
            "revenue_id": str(revenue_id),
            "amount_micro": amount_micro,
            "deduplicated": False,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def get_commercial_summary(pool: DbPoolManager, auth: AuthContext) -> dict[str, Any]:
    """Separated commercial ledger view: NEVER mixes simulated forecasts or unreceived stages into realized cash."""
    require_permission(auth, "read.basic")
    with pool.tenant_transaction(auth.company_id) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT stage, is_simulated, COALESCE(SUM(amount_micro), 0) AS total
                FROM opc.commercial_revenue_entry
                WHERE company_id = %s
                GROUP BY stage, is_simulated
                """,
                (auth.company_id,),
            )
            rev_rows = cur.fetchall()
        total_refunded = int(
            conn.execute(
                "SELECT COALESCE(SUM(amount_micro), 0) FROM opc.commercial_refund_entry WHERE company_id = %s",
                (auth.company_id,),
            ).fetchone()[0]
        )
        active_commitments = int(
            conn.execute(
                "SELECT count(*) FROM opc.customer_commitment WHERE company_id = %s AND fulfillment_status = 'ACTIVE'",
                (auth.company_id,),
            ).fetchone()[0]
        )

    sim_est = 0
    real_est = 0
    real_contracted = 0
    real_settled = 0
    real_cash = 0
    for r in rev_rows:
        amt = int(r["total"])
        if r["is_simulated"]:
            sim_est += amt
        elif r["stage"] == "ESTIMATED":
            real_est += amt
        elif r["stage"] == "CONTRACTED":
            real_contracted += amt
        elif r["stage"] == "SETTLED":
            real_settled += amt
        elif r["stage"] == "CASH_RECEIVED":
            real_cash += amt

    return {
        "simulated_estimated_micro": sim_est,
        "real_estimated_micro": real_est,
        "real_contracted_micro": real_contracted,
        "real_settled_micro": real_settled,
        "real_cash_received_micro": real_cash,
        "total_refunded_micro": total_refunded,
        "net_realized_cash_micro": real_cash - total_refunded,
        "active_commitments": active_commitments,
    }
