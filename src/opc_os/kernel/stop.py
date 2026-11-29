"""Authoritative company stop and controlled stop.release (LEASE_RECOVERY.md / G11)."""
from __future__ import annotations

import json
import uuid
from typing import Any

from psycopg.rows import dict_row

from opc_os.auth.service import AuthContext, require_permission
from opc_os.canonical import canonical_sha256
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError


def stop_company(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    request_id: uuid.UUID,
    idempotency_key: str,
    expected_version: int,
    reason: str,
    scope_ref: str = "company",
) -> dict[str, Any]:
    """Execute scope.stop (POST /v1/stops): atomically stop company, fence leases/runs, enumerate inventory."""
    require_permission(auth, "stop.admin")
    if not reason or not reason.strip():
        raise OpcError("INVALID_REQUEST", "Stop reason is required")
    req_hash = canonical_sha256(
        {"operation": "StopCompany", "scope_ref": scope_ref, "reason": reason, "expected_version": expected_version}
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        existing_ref = guard.check_receipt(auth.principal_id, "StopCompany", idempotency_key, req_hash)
        if existing_ref is not None:
            summary = guard.fetch_result_summary(existing_ref)
            if summary is not None:
                return {
                    "correlation_id": str(request_id),
                    "result_ref": existing_ref,
                    "current_version": int(summary["current_version"]),
                    "status": summary["status"],
                    "inventory_ref": summary["payload"].get("inventory_ref"),
                    "in_flight_actions": summary["payload"].get("in_flight_actions", []),
                    "unresolved_usage": summary["payload"].get("unresolved_usage", []),
                }

        if guard.state.stopped:
            raise OpcError(
                "DATA_CONFLICT",
                f"Company already stopped at stop_epoch={guard.state.stop_epoch}",
                current_version=guard.state.stop_epoch,
            )
        if guard.state.stop_epoch != expected_version:
            raise OpcError(
                "DATA_CONFLICT",
                f"Expected stop_epoch={expected_version}, actual={guard.state.stop_epoch}",
                current_version=guard.state.stop_epoch,
            )

        new_epoch = guard.state.stop_epoch + 1
        guard.conn.execute(
            """
            UPDATE opc.company_guard
            SET stopped = true, stop_epoch = %s
            WHERE company_id = %s
            """,
            (new_epoch, guard.company_id),
        )
        guard.state.stopped = True
        guard.state.stop_epoch = new_epoch

        # 1. Close un-handed-off AUTHORIZED attempts -> NOT_SENT; mark HANDOFF_MARKED -> UNKNOWN
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT id, action_id, attempt_no, state, handoff_at
                FROM opc.dispatch_attempt
                WHERE company_id = %s AND state IN ('AUTHORIZED', 'HANDOFF_MARKED', 'ACKNOWLEDGED', 'UNKNOWN')
                ORDER BY id
                FOR UPDATE
                """,
                (guard.company_id,),
            )
            attempts = cur.fetchall()

        in_flight_actions: list[dict[str, Any]] = []
        for att in attempts:
            att_state = att["state"]
            if att_state == "AUTHORIZED":
                guard.conn.execute(
                    """
                    UPDATE opc.dispatch_attempt
                    SET state = 'NOT_SENT', version = version + 1
                    WHERE company_id = %s AND id = %s
                    """,
                    (guard.company_id, att["id"]),
                )
                in_flight_actions.append(
                    {"attempt_id": str(att["id"]), "action_id": str(att["action_id"]), "classification": "NOT_SENT"}
                )
            elif att_state == "HANDOFF_MARKED":
                guard.conn.execute(
                    """
                    UPDATE opc.dispatch_attempt
                    SET state = 'UNKNOWN', version = version + 1
                    WHERE company_id = %s AND id = %s
                    """,
                    (guard.company_id, att["id"]),
                )
                guard.conn.execute(
                    """
                    UPDATE opc.action_intent
                    SET state = 'UNKNOWN', version = version + 1
                    WHERE company_id = %s AND id = %s AND state IN ('DISPATCH_INTENT', 'DISPATCHED')
                    """,
                    (guard.company_id, att["action_id"]),
                )
                in_flight_actions.append(
                    {"attempt_id": str(att["id"]), "action_id": str(att["action_id"]), "classification": "UNKNOWN_HANDOFF"}
                )
            else:
                in_flight_actions.append(
                    {"attempt_id": str(att["id"]), "action_id": str(att["action_id"]), "classification": att_state}
                )

        # 2. Fence all active leases and release their local resource pool slots
        fenced_rows = guard.conn.execute(
            """
            UPDATE opc.lease
            SET active = false
            WHERE company_id = %s AND active = true
            RETURNING id, step_id, epoch
            """,
            (guard.company_id,),
        ).fetchall()
        fenced_count = len(fenced_rows)
        for lease_id, step_id, _ in fenced_rows:
            released = guard.conn.execute(
                """
                UPDATE opc.lease_resource
                SET released_at = clock_timestamp()
                WHERE company_id = %s AND lease_id = %s AND released_at IS NULL
                RETURNING pool_id, amount
                """,
                (guard.company_id, lease_id),
            ).fetchall()
            for pool_id, amt in released:
                guard.conn.execute(
                    """
                    UPDATE opc.resource_pool
                    SET reserved = GREATEST(0, reserved - %s), version = version + 1
                    WHERE company_id = %s AND id = %s
                    """,
                    (amt, guard.company_id, pool_id),
                )
            # Mark active steps as LOST (trigger record_loss marks the lease lost=true)
            guard.conn.execute(
                """
                UPDATE opc.step
                SET status = 'LOST', version = version + 1
                WHERE company_id = %s AND id = %s AND status IN ('LEASED', 'RUNNING', 'WAITING', 'VERIFYING')
                """,
                (guard.company_id, step_id),
            )

        # 3. Isolate all non-terminal Runs: CANCELLING -> CANCELLED, all others -> LOST
        guard.conn.execute(
            """
            UPDATE opc.run
            SET status = 'CANCELLED', version = version + 1
            WHERE company_id = %s AND status = 'CANCELLING'
            """,
            (guard.company_id,),
        )
        guard.conn.execute(
            """
            UPDATE opc.run
            SET status = 'LOST', version = version + 1
            WHERE company_id = %s AND status NOT IN ('LOST', 'SUCCEEDED', 'FAILED', 'CANCELLED')
            """,
            (guard.company_id,),
        )

        # 4. Enumerate unresolved reservations & pending billing facts
        unresolved_rows = guard.conn.execute(
            """
            SELECT id, envelope_id, held, risk, status
            FROM opc.reservation
            WHERE company_id = %s AND (held > 0 OR risk > 0)
            ORDER BY id
            """,
            (guard.company_id,),
        ).fetchall()
        unresolved_usage = [
            {
                "reservation_id": str(r[0]),
                "envelope_id": str(r[1]),
                "held": int(r[2]),
                "risk": int(r[3]),
                "status": r[4],
            }
            for r in unresolved_rows
        ]

        inventory_ref = f"inv:{guard.company_id}:{new_epoch}"
        guard.conn.execute(
            """
            INSERT INTO opc.stop_inventory
              (company_id, stop_epoch, inventory_ref, signed_by, in_flight_actions, unresolved_usage, fenced_leases)
            VALUES (%s, %s, %s, %s, %s::jsonb, %s::jsonb, %s)
            """,
            (
                guard.company_id,
                new_epoch,
                inventory_ref,
                auth.principal_id,
                json.dumps(in_flight_actions),
                json.dumps(unresolved_usage),
                fenced_count,
            ),
        )

        result_ref = f"stop:{guard.company_id}:{new_epoch}"
        guard.record_receipt(auth.principal_id, "StopCompany", idempotency_key, req_hash, result_ref)
        guard.record_audit(auth.principal_id, "scope.stop", "ALLOW", f"{inventory_ref}:{reason}")
        guard.emit_outbox(
            "company.stopped",
            guard.company_id,
            new_epoch,
            {
                "stop_epoch": new_epoch,
                "reason": reason,
                "inventory_ref": inventory_ref,
                "fenced_leases": fenced_count,
                "in_flight_count": len(in_flight_actions),
            },
        )
        guard.save_result_record(
            result_ref=result_ref,
            entity_type="company_stop",
            entity_id=str(guard.company_id),
            owner_principal_id=auth.principal_id,
            current_version=new_epoch,
            status="STOPPED",
            payload={
                "stop_epoch": new_epoch,
                "inventory_ref": inventory_ref,
                "reason": reason,
                "in_flight_actions": in_flight_actions,
                "unresolved_usage": unresolved_usage,
                "fenced_leases": fenced_count,
            },
            required_permission="read.basic",
        )
        return {
            "correlation_id": str(request_id),
            "result_ref": result_ref,
            "current_version": new_epoch,
            "status": "STOPPED",
            "inventory_ref": inventory_ref,
            "in_flight_actions": in_flight_actions,
            "unresolved_usage": unresolved_usage,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def release_stop(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    request_id: uuid.UUID,
    idempotency_key: str,
    expected_stop_epoch: int,
    inventory_ref: str,
    reason: str,
) -> dict[str, Any]:
    """Controlled internal command stop.release: requires signed inventory and clean isolation."""
    require_permission(auth, "stop.release")
    if not inventory_ref or not inventory_ref.strip():
        raise OpcError("INVALID_REQUEST", "inventory_ref is required")
    req_hash = canonical_sha256(
        {
            "operation": "StopRelease",
            "expected_stop_epoch": expected_stop_epoch,
            "inventory_ref": inventory_ref,
            "reason": reason,
        }
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        existing_ref = guard.check_receipt(auth.principal_id, "StopRelease", idempotency_key, req_hash)
        if existing_ref is not None:
            summary = guard.fetch_result_summary(existing_ref)
            if summary is not None:
                return {
                    "correlation_id": str(request_id),
                    "result_ref": existing_ref,
                    "current_version": int(summary["current_version"]),
                    "status": summary["status"],
                }

        if not guard.state.stopped or guard.state.stop_epoch != expected_stop_epoch:
            raise OpcError(
                "DATA_CONFLICT",
                f"Company stop state mismatch: stopped={guard.state.stopped}, epoch={guard.state.stop_epoch}",
                current_version=guard.state.stop_epoch,
            )

        inv = guard.conn.execute(
            """
            SELECT inventory_ref FROM opc.stop_inventory
            WHERE company_id = %s AND stop_epoch = %s AND inventory_ref = %s
            """,
            (guard.company_id, expected_stop_epoch, inventory_ref),
        ).fetchone()
        if inv is None:
            raise OpcError("DATA_CONFLICT", f"Signed stop inventory {inventory_ref!r} not found for epoch {expected_stop_epoch}")

        new_epoch = guard.state.stop_epoch + 1
        try:
            guard.conn.execute(
                """
                UPDATE opc.company_guard
                SET stopped = false, stop_epoch = %s, release_inventory_ref = %s
                WHERE company_id = %s
                """,
                (new_epoch, inventory_ref, guard.company_id),
            )
        except Exception as exc:
            raise OpcError("DATA_CONFLICT", f"Stop release blocked by kernel invariant: {exc}") from exc

        guard.state.stopped = False
        guard.state.stop_epoch = new_epoch
        result_ref = f"stop-release:{guard.company_id}:{new_epoch}"
        guard.record_receipt(auth.principal_id, "StopRelease", idempotency_key, req_hash, result_ref)
        guard.record_audit(auth.principal_id, "stop.release", "ALLOW", f"{inventory_ref}:{reason}")
        guard.emit_outbox(
            "company.stop_released",
            guard.company_id,
            new_epoch,
            {"stop_epoch": new_epoch, "inventory_ref": inventory_ref, "reason": reason},
        )
        guard.save_result_record(
            result_ref=result_ref,
            entity_type="company_stop_release",
            entity_id=str(guard.company_id),
            owner_principal_id=auth.principal_id,
            current_version=new_epoch,
            status="ACTIVE",
            payload={"stop_epoch": new_epoch, "inventory_ref": inventory_ref, "reason": reason},
        )
        return {
            "correlation_id": str(request_id),
            "result_ref": result_ref,
            "current_version": new_epoch,
            "status": "ACTIVE",
        }

    return run_guarded_tx(pool, auth.company_id, _tx)
