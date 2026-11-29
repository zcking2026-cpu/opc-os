"""BudgetAccount and Envelope tree conservation operations (PK06 / BUDGET_ACCOUNTING_SPEC.md)."""
from __future__ import annotations

import datetime
import uuid
from typing import Any

from psycopg.rows import dict_row

from opc_os.auth.service import AuthContext, require_permission
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError


def compute_account_headroom_in_guard(guard: CompanyGuard, account_id: uuid.UUID) -> dict[str, Any]:
    """Compute exact account headroom & available_to_authorize under locked company_guard."""
    with guard.conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT id, parent_id, unit, period_start, period_end, cap, settled, committed, child_caps, frozen, status, version
            FROM opc.budget_account
            WHERE company_id = %s AND id = %s
            FOR UPDATE
            """,
            (guard.company_id, account_id),
        )
        acc = cur.fetchone()
    if acc is None:
        raise OpcError("INVALID_REQUEST", f"Budget account {account_id} not found")

    now_ts = guard.conn.execute("SELECT clock_timestamp()").fetchone()[0]

    # Global company pending gate: any unattributed positive usage fact (account_id IS NULL) blocks all new spend
    unattributed = guard.conn.execute(
        """
        SELECT COALESCE(SUM(uncovered), 0)
        FROM opc.pending_bill_exposure
        WHERE company_id = %s AND account_id IS NULL
        """,
        (guard.company_id,),
    ).fetchone()[0]
    company_pending_gate = int(unattributed) > 0

    # Account-specific pending uncovered exposure
    pending_uncovered = int(
        guard.conn.execute(
            """
            SELECT COALESCE(SUM(uncovered), 0)
            FROM opc.pending_bill_exposure
            WHERE company_id = %s AND account_id = %s AND unit = %s
            """,
            (guard.company_id, account_id, acc["unit"]),
        ).fetchone()[0]
    )

    # Cross-period authorization debits carried into this account
    period_debit = int(
        guard.conn.execute(
            """
            SELECT COALESCE(SUM(debit), 0)
            FROM opc.period_adjustment
            WHERE company_id = %s AND target_account_id = %s AND unit = %s
            """,
            (guard.company_id, account_id, acc["unit"]),
        ).fetchone()[0]
    )

    headroom = (
        int(acc["cap"])
        - int(acc["settled"])
        - int(acc["committed"])
        - int(acc["child_caps"])
        - pending_uncovered
        - period_debit
    )
    in_open_period = (
        acc["status"] == "OPEN"
        and acc["period_start"] <= now_ts < acc["period_end"]
    )
    available = (
        0
        if (acc["frozen"] or not in_open_period or guard.state.stopped or company_pending_gate)
        else max(0, headroom)
    )
    return {
        "account": acc,
        "headroom": headroom,
        "available_to_authorize": available,
        "pending_uncovered": pending_uncovered,
        "period_debit": period_debit,
        "company_pending_gate": company_pending_gate,
        "in_open_period": in_open_period,
    }


def get_account_headroom(pool: DbPoolManager, auth: AuthContext, account_id: uuid.UUID) -> dict[str, Any]:
    require_permission(auth, "read.basic")
    return run_guarded_tx(pool, auth.company_id, lambda g: compute_account_headroom_in_guard(g, account_id))


def create_budget_account(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    unit: str,
    cap: int,
    period_start: datetime.datetime,
    period_end: datetime.datetime,
    parent_id: uuid.UUID | None = None,
) -> uuid.UUID:
    require_permission(auth, "finance.account")
    if cap < 0:
        raise OpcError("INVALID_REQUEST", "Budget account cap must be >= 0")
    if period_end <= period_start:
        raise OpcError("INVALID_REQUEST", "period_end must be > period_start")

    account_id = uuid.uuid4()

    def _tx(guard: CompanyGuard) -> uuid.UUID:
        guard.require_not_stopped()
        if parent_id is not None:
            policy_row = guard.conn.execute(
                """
                SELECT parent_overage_policy
                FROM opc.company_constitution
                WHERE company_id = %s
                ORDER BY version DESC
                LIMIT 1
                """,
                (guard.company_id,),
            ).fetchone()
            policy = policy_row[0] if policy_row else "SINGLE_LAYER_ONLY"
            if policy == "SINGLE_LAYER_ONLY":
                raise OpcError(
                    "PERMISSION_DENIED",
                    "Hierarchical sub-account spending disabled under SINGLE_LAYER_ONLY policy",
                )
            p_info = compute_account_headroom_in_guard(guard, parent_id)
            if p_info["account"]["unit"] != unit:
                raise OpcError("INVALID_REQUEST", "Sub-account unit must match parent account unit")
            if cap > p_info["available_to_authorize"]:
                raise OpcError("BUDGET_EXCEEDED", "Parent account lacks headroom for child account cap")
            guard.conn.execute(
                """
                UPDATE opc.budget_account
                SET child_caps = child_caps + %s, version = version + 1
                WHERE company_id = %s AND id = %s
                """,
                (cap, guard.company_id, parent_id),
            )

        guard.conn.execute(
            """
            INSERT INTO opc.budget_account
              (company_id, id, parent_id, unit, period_start, period_end, cap, status)
            VALUES (%s, %s, %s, %s, %s, %s, %s, 'OPEN')
            """,
            (guard.company_id, account_id, parent_id, unit, period_start, period_end, cap),
        )
        guard.record_audit(auth.principal_id, "budget.account.create", "ALLOW", f"account:{account_id}")
        return account_id

    return run_guarded_tx(pool, auth.company_id, _tx)


def create_root_envelope(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    root_task_id: uuid.UUID,
    task_id: uuid.UUID,
    account_id: uuid.UUID,
    cap: int,
) -> uuid.UUID:
    """Create a root task funding envelope, atomically reserving cap against BudgetAccount.committed."""
    require_permission(auth, "task.create")
    if cap < 0:
        raise OpcError("INVALID_REQUEST", "Envelope cap must be >= 0")

    env_id = uuid.uuid4()

    def _tx(guard: CompanyGuard) -> uuid.UUID:
        guard.require_not_stopped()
        info = compute_account_headroom_in_guard(guard, account_id)
        if cap > info["available_to_authorize"]:
            raise OpcError(
                "BUDGET_EXCEEDED",
                f"Requested root envelope cap={cap} exceeds available_to_authorize={info['available_to_authorize']}",
            )
        guard.conn.execute(
            """
            UPDATE opc.budget_account
            SET committed = committed + %s, version = version + 1
            WHERE company_id = %s AND id = %s
            """,
            (cap, guard.company_id, account_id),
        )
        guard.conn.execute(
            """
            INSERT INTO opc.envelope
              (company_id, id, root_task_id, task_id, account_id, parent_id, cap, free)
            VALUES (%s, %s, %s, %s, %s, NULL, %s, %s)
            """,
            (guard.company_id, env_id, root_task_id, task_id, account_id, cap, cap),
        )
        guard.record_audit(auth.principal_id, "budget.envelope.create_root", "ALLOW", f"envelope:{env_id}")
        return env_id

    return run_guarded_tx(pool, auth.company_id, _tx)


def allocate_child_envelope(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    parent_envelope_id: uuid.UUID,
    task_id: uuid.UUID,
    amount: int,
) -> uuid.UUID:
    """Delegate amount from parent envelope free -> delegated_caps into a new child envelope (zero double-counting)."""
    require_permission(auth, "task.create")
    if amount < 0:
        raise OpcError("INVALID_REQUEST", "Allocation amount must be >= 0")

    child_id = uuid.uuid4()

    def _tx(guard: CompanyGuard) -> uuid.UUID:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT id, root_task_id, account_id, parent_id, free, delegated, closed, frozen
                FROM opc.envelope
                WHERE company_id = %s AND id = %s
                FOR UPDATE
                """,
                (guard.company_id, parent_envelope_id),
            )
            parent = cur.fetchone()
        if parent is None:
            raise OpcError("INVALID_REQUEST", "Parent envelope not found")
        if parent["closed"] or parent["frozen"]:
            raise OpcError("BUDGET_EXCEEDED", "Parent envelope is closed or frozen")

        # Check root envelope is not frozen
        root_frozen = guard.conn.execute(
            """
            SELECT frozen FROM opc.envelope
            WHERE company_id = %s AND root_task_id = %s AND parent_id IS NULL AND account_id = %s
            """,
            (guard.company_id, parent["root_task_id"], parent["account_id"]),
        ).fetchone()
        if root_frozen and root_frozen[0]:
            raise OpcError("BUDGET_EXCEEDED", "Root funding envelope is frozen")

        # Check account still open & not frozen & no pending company gate
        info = compute_account_headroom_in_guard(guard, parent["account_id"])
        if info["account"]["frozen"] or not info["in_open_period"] or info["company_pending_gate"]:
            raise OpcError("BUDGET_EXCEEDED", "Funding account is frozen, closed, or gated by pending bills")

        if amount > int(parent["free"]):
            raise OpcError("BUDGET_EXCEEDED", f"Parent envelope free={parent['free']} < requested {amount}")

        guard.conn.execute(
            """
            UPDATE opc.envelope
            SET free = free - %s, delegated = delegated + %s, version = version + 1
            WHERE company_id = %s AND id = %s
            """,
            (amount, amount, guard.company_id, parent_envelope_id),
        )
        guard.conn.execute(
            """
            INSERT INTO opc.envelope
              (company_id, id, root_task_id, task_id, account_id, parent_id, cap, free)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
            """,
            (
                guard.company_id,
                child_id,
                parent["root_task_id"],
                task_id,
                parent["account_id"],
                parent_envelope_id,
                amount,
                amount,
            ),
        )
        guard.record_audit(auth.principal_id, "budget.envelope.allocate_child", "ALLOW", f"envelope:{child_id}")
        return child_id

    return run_guarded_tx(pool, auth.company_id, _tx)


def reserve_in_guard(
    guard: CompanyGuard,
    *,
    envelope_id: uuid.UUID,
    step_id: uuid.UUID,
    reserve_key: str,
    amount: int,
    risk_amount: int = 0,
) -> uuid.UUID:
    """Atomically reserve funds (free -> held / risk) inside an active CompanyGuard transaction."""
    if amount < 0 or risk_amount < 0 or (amount + risk_amount) < 0:
        raise OpcError("INVALID_REQUEST", "Reservation amounts must be >= 0")

    # Idempotent check on reserve_key
    existing = guard.conn.execute(
        "SELECT id, original_amount FROM opc.reservation WHERE company_id = %s AND reserve_key = %s",
        (guard.company_id, reserve_key),
    ).fetchone()
    if existing is not None:
        if int(existing[1]) != (amount + risk_amount):
            raise OpcError("DATA_CONFLICT", f"reserve_key {reserve_key!r} already exists with different amount")
        return existing[0]

    with guard.conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT id, root_task_id, account_id, free, held, risk, closed, frozen
            FROM opc.envelope
            WHERE company_id = %s AND id = %s
            FOR UPDATE
            """,
            (guard.company_id, envelope_id),
        )
        env = cur.fetchone()
    if env is None:
        raise OpcError("INVALID_REQUEST", f"Envelope {envelope_id} not found")
    if env["closed"] or env["frozen"]:
        raise OpcError("BUDGET_EXCEEDED", "Envelope is closed or frozen")

    # Verify root envelope is not frozen
    root_row = guard.conn.execute(
        """
        SELECT frozen FROM opc.envelope
        WHERE company_id = %s AND root_task_id = %s AND parent_id IS NULL AND account_id = %s
        """,
        (guard.company_id, env["root_task_id"], env["account_id"]),
    ).fetchone()
    if root_row and root_row[0]:
        raise OpcError("BUDGET_EXCEEDED", "Root funding envelope is frozen")

    # Verify account is OPEN, not frozen, and free of uncovered pending risk gate
    info = compute_account_headroom_in_guard(guard, env["account_id"])
    if info["account"]["frozen"] or not info["in_open_period"] or info["company_pending_gate"]:
        raise OpcError("BUDGET_EXCEEDED", "Funding account blocked by freeze, period close, or pending bills")
    if info["pending_uncovered"] > 0 and info["headroom"] < 0:
        raise OpcError("BUDGET_EXCEEDED", "Account has uncovered pending billing exposure")

    total = amount + risk_amount
    if total > int(env["free"]):
        raise OpcError("BUDGET_EXCEEDED", f"Envelope free={env['free']} < requested {total}")

    res_id = uuid.uuid4()
    status = "RISK_HELD" if (risk_amount > 0 and amount == 0) else "RESERVED"
    guard.conn.execute(
        """
        UPDATE opc.envelope
        SET free = free - %s, held = held + %s, risk = risk + %s, version = version + 1
        WHERE company_id = %s AND id = %s
        """,
        (total, amount, risk_amount, guard.company_id, envelope_id),
    )
    guard.conn.execute(
        """
        INSERT INTO opc.reservation
          (company_id, id, envelope_id, step_id, reserve_key, original_amount, held, risk, status)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
        """,
        (guard.company_id, res_id, envelope_id, step_id, reserve_key, total, amount, risk_amount, status),
    )
    return res_id


def reserve_envelope(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    envelope_id: uuid.UUID,
    step_id: uuid.UUID,
    reserve_key: str,
    amount: int,
    risk_amount: int = 0,
) -> uuid.UUID:
    require_permission(auth, "step.claim")

    def _tx(guard: CompanyGuard) -> uuid.UUID:
        guard.require_not_stopped()
        res_id = reserve_in_guard(
            guard,
            envelope_id=envelope_id,
            step_id=step_id,
            reserve_key=reserve_key,
            amount=amount,
            risk_amount=risk_amount,
        )
        guard.record_audit(auth.principal_id, "budget.reserve", "ALLOW", f"reservation:{res_id}")
        return res_id

    return run_guarded_tx(pool, auth.company_id, _tx)


def close_envelope(pool: DbPoolManager, auth: AuthContext, *, envelope_id: uuid.UUID) -> dict[str, Any]:
    """Close leaf-to-root envelope once held=0, risk=0, and all child envelopes are closed."""
    require_permission(auth, "finance.account")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT id, account_id, parent_id, cap, free, delegated, held, risk, closed
                FROM opc.envelope
                WHERE company_id = %s AND id = %s
                FOR UPDATE
                """,
                (guard.company_id, envelope_id),
            )
            env = cur.fetchone()
        if env is None:
            raise OpcError("INVALID_REQUEST", "Envelope not found")
        if env["closed"]:
            return {"envelope_id": str(envelope_id), "closed": True, "returned": 0}
        if int(env["held"]) > 0 or int(env["risk"]) > 0:
            raise OpcError("DATA_CONFLICT", "Cannot close envelope with unresolved held or risk reserves")
        open_children = guard.conn.execute(
            "SELECT count(*) FROM opc.envelope WHERE company_id = %s AND parent_id = %s AND NOT closed",
            (guard.company_id, envelope_id),
        ).fetchone()[0]
        if open_children > 0:
            raise OpcError("DATA_CONFLICT", "Cannot close parent envelope while child envelopes remain open")

        unused = int(env["free"])
        guard.conn.execute(
            """
            UPDATE opc.envelope
            SET cap = cap - %s, free = 0, closed = true, version = version + 1
            WHERE company_id = %s AND id = %s
            """,
            (unused, guard.company_id, envelope_id),
        )
        if env["parent_id"] is not None:
            guard.conn.execute(
                """
                UPDATE opc.envelope
                SET delegated = delegated - %s, free = free + %s, version = version + 1
                WHERE company_id = %s AND id = %s
                """,
                (unused, unused, guard.company_id, env["parent_id"]),
            )
        else:
            guard.conn.execute(
                """
                UPDATE opc.budget_account
                SET committed = GREATEST(0, committed - %s), version = version + 1
                WHERE company_id = %s AND id = %s
                """,
                (unused, guard.company_id, env["account_id"]),
            )
        guard.record_audit(auth.principal_id, "budget.envelope.close", "ALLOW", f"envelope:{envelope_id}")
        return {"envelope_id": str(envelope_id), "closed": True, "returned": unused}

    return run_guarded_tx(pool, auth.company_id, _tx)
