"""Billing ledger: SettleUsage, AllocateUsage, proportional bucket splits, refunds & FinalizeReservation (PK06 / G07 / G13)."""
from __future__ import annotations

import datetime
import json
import uuid
from typing import Any

from psycopg.rows import dict_row

from opc_os.auth.service import AuthContext, require_permission
from opc_os.canonical import canonical_sha256
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError


def compute_proportional_bucket_split(
    total_amount: int,
    weighted_reservations: list[tuple[uuid.UUID, int]],
) -> list[dict[str, Any]]:
    """Deterministic largest-remainder split (BILL_ALLOCATION_PROTOCOL.md): floor + remainder desc, tie-break reservation_id asc."""
    if total_amount < 0:
        raise OpcError("INVALID_REQUEST", "Bucket total_amount must be >= 0")
    if not weighted_reservations:
        raise OpcError("INVALID_REQUEST", "At least one candidate reservation is required")
    total_weight = sum(w for _, w in weighted_reservations)
    if total_weight <= 0 or any(w < 0 for _, w in weighted_reservations):
        raise OpcError("INVALID_REQUEST", "Weights must be non-negative with positive total")

    parts: list[tuple[uuid.UUID, int, int]] = []
    floor_sum = 0
    for rid, weight in weighted_reservations:
        num = total_amount * weight
        q, rem = divmod(num, total_weight)
        parts.append((rid, q, rem))
        floor_sum += q

    leftover = total_amount - floor_sum
    # Sort by remainder DESC, then reservation_id string ASC
    order = sorted(range(len(parts)), key=lambda i: (-parts[i][2], str(parts[i][0])))
    amounts = [p[1] for p in parts]
    for idx in order[:leftover]:
        amounts[idx] += 1

    result: list[dict[str, Any]] = []
    for (rid, _, _), amt in zip(parts, amounts):
        if total_amount > 0 and amt == 0:
            continue
        result.append({"reservation_id": str(rid), "amount": amt})
    return result


def _apply_allocations_in_guard(
    guard: CompanyGuard,
    auth: AuthContext,
    *,
    fact: dict[str, Any],
    allocations: list[dict[str, Any]],
) -> tuple[uuid.UUID, list[dict[str, Any]]]:
    """Post usage_entry + usage_allocation rows and update reservation/envelope/account projections atomically."""
    fact_id: uuid.UUID = fact["id"]
    amount = int(fact["verified_amount"])
    unit: str = fact["verified_unit"]
    provider_account: str = fact["provider_account"]
    bill_line: str = fact["fact_key"]
    evidence_ref: str = fact["evidence_ref"]
    payload: dict[str, Any] = fact["payload"]
    billing_kind = payload.get("billing_kind", "line")
    is_credit = billing_kind == "account_credit"

    if is_credit:
        if allocations:
            raise OpcError("INVALID_REQUEST", "account_credit must have zero allocations")
    else:
        if not allocations:
            raise OpcError("INVALID_REQUEST", "Non-credit usage requires at least one allocation")
        alloc_sum = sum(int(a["amount"]) for a in allocations)
        if alloc_sum != amount:
            raise OpcError(
                "INVALID_REQUEST",
                f"Allocation sum {alloc_sum} does not equal verified fact amount {amount}",
            )

    correction_of: uuid.UUID | None = None
    if amount < 0 and not is_credit:
        orig_bill_line = fact["verified_original_key"]
        orig_row = guard.conn.execute(
            """
            SELECT id FROM opc.usage_entry
            WHERE company_id = %s AND provider_account = %s AND bill_line = %s AND unit = %s AND amount > 0
            """,
            (guard.company_id, provider_account, orig_bill_line, unit),
        ).fetchone()
        if orig_row is None:
            raise OpcError("DATA_CONFLICT", f"Original bill line {orig_bill_line!r} not yet posted")
        correction_of = orig_row[0]

    usage_id = uuid.uuid4()
    # Update provider_fact_inbox -> APPLIED and insert usage_entry (bidirectional deferred FK!)
    guard.conn.execute(
        """
        UPDATE opc.provider_fact_inbox
        SET state = 'APPLIED', applied_ref = %s
        WHERE company_id = %s AND id = %s
        """,
        (str(usage_id), guard.company_id, fact_id),
    )
    guard.conn.execute(
        """
        INSERT INTO opc.usage_entry
          (company_id, id, fact_id, fact_kind, provider_account, bill_line, unit, amount,
           correction_of, evidence_ref, account_credit)
        VALUES (%s, %s, %s, 'usage', %s, %s, %s, %s, %s, %s, %s)
        """,
        (
            guard.company_id,
            usage_id,
            fact_id,
            provider_account,
            bill_line,
            unit,
            amount,
            correction_of,
            evidence_ref,
            is_credit,
        ),
    )

    posted_allocs: list[dict[str, Any]] = []
    # Sort deterministically by reservation_id for canonical lock order
    sorted_allocs = sorted(allocations, key=lambda a: (str(a["reservation_id"]), str(a.get("original_allocation_id", ""))))

    for item in sorted_allocs:
        res_id = uuid.UUID(str(item["reservation_id"]))
        part_amt = int(item["amount"])
        alloc_id = uuid.uuid4()

        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.reservation WHERE company_id = %s AND id = %s FOR UPDATE",
                (guard.company_id, res_id),
            )
            res = cur.fetchone()
        if res is None:
            raise OpcError("INVALID_REQUEST", f"Reservation {res_id} not found")

        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.envelope WHERE company_id = %s AND id = %s FOR UPDATE",
                (guard.company_id, res["envelope_id"]),
            )
            env = cur.fetchone()
            cur.execute(
                "SELECT * FROM opc.budget_account WHERE company_id = %s AND id = %s FOR UPDATE",
                (guard.company_id, env["account_id"]),
            )
            acc = cur.fetchone()
        if acc["unit"] != unit:
            raise OpcError("INVALID_REQUEST", f"Reservation unit {acc['unit']} != bill unit {unit}")

        if amount >= 0:
            # Positive charge or zero-charge
            if part_amt < 0:
                raise OpcError("INVALID_REQUEST", "Positive bill cannot have negative allocation")
            if env["closed"]:
                held_used = risk_used = free_used = 0
            else:
                held_used = min(part_amt, int(res["held"]))
                risk_used = min(part_amt - held_used, int(res["risk"]))
                free_used = min(part_amt - held_used - risk_used, int(env["free"]))
            funded = held_used + risk_used + free_used
            overage = part_amt - funded

            # CRITICAL (0002_billing_extension.sql): INSERT usage_allocation BEFORE mutating reservation/envelope!
            guard.conn.execute(
                """
                INSERT INTO opc.usage_allocation
                  (company_id, id, usage_id, reservation_id, funded_amount, overage_amount, original_allocation_id)
                VALUES (%s, %s, %s, %s, %s, %s, NULL)
                """,
                (guard.company_id, alloc_id, usage_id, res_id, funded, overage),
            )

            # Mutate reservation & envelope projections
            new_res_held = int(res["held"]) - held_used
            new_res_risk = int(res["risk"]) - risk_used
            new_res_status = "PARTIAL" if (new_res_held > 0 or new_res_risk > 0) else "SETTLED"
            guard.conn.execute(
                """
                UPDATE opc.reservation
                SET held = %s, risk = %s, status = %s, version = version + 1
                WHERE company_id = %s AND id = %s
                """,
                (new_res_held, new_res_risk, new_res_status, guard.company_id, res_id),
            )
            guard.conn.execute(
                """
                UPDATE opc.envelope
                SET held = held - %s, risk = risk - %s, free = free - %s,
                    actual = actual + %s, overage = overage + %s, version = version + 1
                WHERE company_id = %s AND id = %s
                """,
                (held_used, risk_used, free_used, part_amt, overage, guard.company_id, env["id"]),
            )
            guard.conn.execute(
                """
                UPDATE opc.budget_account
                SET settled = settled + %s, committed = GREATEST(0, committed - %s), version = version + 1
                WHERE company_id = %s AND id = %s
                """,
                (part_amt, funded, guard.company_id, acc["id"]),
            )
            if overage > 0:
                # Freeze root envelope & funding account on overage (G07)
                guard.conn.execute(
                    """
                    UPDATE opc.envelope
                    SET frozen = true, version = version + 1
                    WHERE company_id = %s AND root_task_id = %s AND parent_id IS NULL AND account_id = %s
                    """,
                    (guard.company_id, env["root_task_id"], acc["id"]),
                )
                guard.conn.execute(
                    """
                    UPDATE opc.budget_account
                    SET frozen = true, version = version + 1
                    WHERE company_id = %s AND id = %s
                    """,
                    (guard.company_id, acc["id"]),
                )
            posted_allocs.append(
                {
                    "allocation_id": str(alloc_id),
                    "reservation_id": str(res_id),
                    "funded_amount": funded,
                    "overage_amount": overage,
                }
            )
        else:
            # Refund allocation: reverse remaining overage FIRST, then funded!
            orig_alloc_id = uuid.UUID(str(item["original_allocation_id"]))
            refund_abs = -part_amt
            if refund_abs <= 0:
                raise OpcError("INVALID_REQUEST", "Refund allocation amount must be < 0")
            with guard.conn.cursor(row_factory=dict_row) as cur:
                cur.execute(
                    """
                    SELECT * FROM opc.usage_allocation
                    WHERE company_id = %s AND id = %s
                    FOR UPDATE
                    """,
                    (guard.company_id, orig_alloc_id),
                )
                orig = cur.fetchone()
            if orig is None or orig["usage_id"] != correction_of or orig["reservation_id"] != res_id:
                raise OpcError("DATA_CONFLICT", "Invalid original_allocation_id for refund")
            rem_overage = int(orig["overage_amount"]) - int(orig["refunded_overage"])
            rem_funded = int(orig["funded_amount"]) - int(orig["refunded_funded"])
            if refund_abs > rem_overage + rem_funded:
                raise OpcError("DATA_CONFLICT", "Refund exceeds remaining refundable balance on original allocation")

            dx = min(refund_abs, rem_overage)
            df = refund_abs - dx
            try:
                guard.conn.execute(
                    """
                    INSERT INTO opc.usage_allocation
                      (company_id, id, usage_id, reservation_id, funded_amount, overage_amount, original_allocation_id)
                    VALUES (%s, %s, %s, %s, %s, %s, %s)
                    """,
                    (guard.company_id, alloc_id, usage_id, res_id, -df, -dx, orig_alloc_id),
                )
            except Exception as exc:
                raise OpcError("DATA_CONFLICT", f"Refund allocation rejected: {exc}") from exc

            # Reverse envelope actual/overage and restore funded balance
            if not env["closed"]:
                guard.conn.execute(
                    """
                    UPDATE opc.envelope
                    SET actual = actual - %s, overage = overage - %s, free = free + %s, version = version + 1
                    WHERE company_id = %s AND id = %s
                    """,
                    (refund_abs, dx, df, guard.company_id, env["id"]),
                )
                guard.conn.execute(
                    """
                    UPDATE opc.budget_account
                    SET settled = GREATEST(0, settled - %s), committed = committed + %s, version = version + 1
                    WHERE company_id = %s AND id = %s
                    """,
                    (refund_abs, df, guard.company_id, acc["id"]),
                )
            else:
                # Closed envelope keeps free=0, shrinks cap/delegated up to first open ancestor (or root)
                guard.conn.execute(
                    """
                    UPDATE opc.envelope
                    SET actual = actual - %s, overage = overage - %s, cap = cap - %s, version = version + 1
                    WHERE company_id = %s AND id = %s
                    """,
                    (refund_abs, dx, df, guard.company_id, env["id"]),
                )
                parent_id = env["parent_id"]
                restored_to_open_ancestor = False
                while parent_id is not None and df > 0:
                    with guard.conn.cursor(row_factory=dict_row) as cur:
                        cur.execute(
                            "SELECT id, parent_id, closed FROM opc.envelope WHERE company_id = %s AND id = %s FOR UPDATE",
                            (guard.company_id, parent_id),
                        )
                        anc = cur.fetchone()
                    if anc is None:
                        break
                    if not anc["closed"]:
                        guard.conn.execute(
                            """
                            UPDATE opc.envelope
                            SET delegated = delegated - %s, free = free + %s, version = version + 1
                            WHERE company_id = %s AND id = %s
                            """,
                            (df, df, guard.company_id, anc["id"]),
                        )
                        restored_to_open_ancestor = True
                        break
                    guard.conn.execute(
                        """
                        UPDATE opc.envelope
                        SET delegated = delegated - %s, cap = cap - %s, version = version + 1
                        WHERE company_id = %s AND id = %s
                        """,
                        (df, df, guard.company_id, anc["id"]),
                    )
                    parent_id = anc["parent_id"]
                committed_delta = df if restored_to_open_ancestor else 0
                guard.conn.execute(
                    """
                    UPDATE opc.budget_account
                    SET settled = GREATEST(0, settled - %s), committed = committed + %s, version = version + 1
                    WHERE company_id = %s AND id = %s
                    """,
                    (refund_abs, committed_delta, guard.company_id, acc["id"]),
                )
            posted_allocs.append(
                {
                    "allocation_id": str(alloc_id),
                    "reservation_id": str(res_id),
                    "funded_amount": -df,
                    "overage_amount": -dx,
                }
            )

    return usage_id, posted_allocs


def settle_usage(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    request_id: uuid.UUID,
    idempotency_key: str,
    provider_account: str,
    bill_line: str,
    unit: str,
    amount: int,
    evidence_ref: str,
    billing_kind: str = "line",
    reservation_id: uuid.UUID | None = None,
    correction_of_bill_line: str | None = None,
    seal_ref: str | None = None,
    period_start: datetime.datetime | None = None,
    period_end: datetime.datetime | None = None,
    expected_version: int | None = None,
    final: bool = False,
) -> dict[str, Any]:
    """POST /v1/usage:settle: fact command accepted even after stop/version changes with two-layer idempotency."""
    require_permission(auth, "finance.fact")
    if billing_kind not in ("line", "sealed_bucket", "account_credit"):
        raise OpcError("INVALID_REQUEST", f"Invalid billing_kind: {billing_kind}")

    # Build canonical fact payload strictly conforming to verified_billing_payload CHECK constraint
    fact_payload: dict[str, Any] = {
        "amount": int(amount),
        "unit": unit,
        "billing_kind": billing_kind,
    }
    if billing_kind == "line":
        if amount < 0:
            if not correction_of_bill_line or correction_of_bill_line == bill_line:
                raise OpcError("INVALID_REQUEST", "Negative line bill requires valid correction_of_bill_line")
            fact_payload["correction_of_bill_line"] = correction_of_bill_line
        elif correction_of_bill_line is not None:
            raise OpcError("INVALID_REQUEST", "Positive line bill must not carry correction_of_bill_line")
    elif billing_kind == "sealed_bucket":
        if amount < 0 or not seal_ref or not period_start or not period_end or period_end <= period_start:
            raise OpcError("INVALID_REQUEST", "sealed_bucket requires amount>=0, seal_ref, and period_end > period_start")
        fact_payload["seal_ref"] = seal_ref
        fact_payload["period_start"] = period_start.isoformat()
        fact_payload["period_end"] = period_end.isoformat()
    elif billing_kind == "account_credit":
        if amount >= 0 or correction_of_bill_line is not None:
            raise OpcError("INVALID_REQUEST", "account_credit requires amount<0 and no correction_of_bill_line")

    semantic_hash = canonical_sha256(
        {
            "fact_kind": "usage",
            "provider_account": provider_account,
            "fact_key": bill_line,
            "payload": fact_payload,
        }
    )
    # Command request hash excludes request_id and optional observation expected_version (FACT_INGESTION_PROTOCOL.md)
    cmd_req_hash = canonical_sha256(
        {
            "operation": "SettleUsage",
            "provider_account": provider_account,
            "bill_line": bill_line,
            "payload": fact_payload,
            "evidence_ref": evidence_ref,
            "reservation_id": str(reservation_id) if reservation_id else None,
        }
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        # Note: Fact commands are NOT blocked by company stop!
        existing_ref = guard.check_receipt(auth.principal_id, "SettleUsage", idempotency_key, cmd_req_hash)
        if existing_ref is not None:
            summary = guard.fetch_result_summary(existing_ref)
            if summary is not None:
                return {
                    "correlation_id": str(request_id),
                    "result_ref": existing_ref,
                    "current_version": int(summary["current_version"]),
                    "status": summary["status"],
                }

        # Layer 2: Fact-level deduplication on (company_id, 'usage', provider_account, bill_line)
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT * FROM opc.provider_fact_inbox
                WHERE company_id = %s AND fact_kind = 'usage' AND provider_account = %s AND fact_key = %s
                FOR UPDATE
                """,
                (guard.company_id, provider_account, bill_line),
            )
            existing_fact = cur.fetchone()

        if existing_fact is not None:
            if existing_fact["semantic_hash"] != semantic_hash:
                guard.record_audit(
                    auth.principal_id,
                    "usage.settle.conflict",
                    "CONFLICT",
                    f"fact:{existing_fact['id']}:{evidence_ref}",
                )
                raise OpcError(
                    "DATA_CONFLICT",
                    f"Conflicting usage fact for {provider_account}/{bill_line}",
                )
            ref = str(existing_fact["id"])
            guard.record_receipt(auth.principal_id, "SettleUsage", idempotency_key, cmd_req_hash, ref)
            return {
                "correlation_id": str(request_id),
                "result_ref": ref,
                "current_version": 0,
                "status": existing_fact["state"],
            }

        fact_id = uuid.uuid4()
        guard.conn.execute(
            """
            INSERT INTO opc.provider_fact_inbox
              (company_id, id, fact_kind, provider_account, fact_key, semantic_hash, evidence_ref, payload, state)
            VALUES (%s, %s, 'usage', %s, %s, %s, %s, %s::jsonb, 'PENDING_REVIEW')
            """,
            (
                guard.company_id,
                fact_id,
                provider_account,
                bill_line,
                semantic_hash,
                evidence_ref,
                json.dumps(fact_payload),
            ),
        )
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.provider_fact_inbox WHERE company_id = %s AND id = %s", (guard.company_id, fact_id))
            fact_row = cur.fetchone()

        final_state = "PENDING_REVIEW"
        usage_id: uuid.UUID | None = None
        posted_allocs: list[dict[str, Any]] = []

        # Auto-apply immediately for account_credit (if caller has finance.allocate) or direct single-reservation positive line
        can_allocate = "finance.allocate" in auth.permissions or "company.admin" in auth.permissions
        if billing_kind == "account_credit" and can_allocate:
            usage_id, posted_allocs = _apply_allocations_in_guard(guard, auth, fact=fact_row, allocations=[])
            final_state = "APPLIED"
        elif billing_kind == "line" and amount >= 0 and reservation_id is not None and can_allocate:
            usage_id, posted_allocs = _apply_allocations_in_guard(
                guard, auth, fact=fact_row, allocations=[{"reservation_id": str(reservation_id), "amount": amount}],
            )
            final_state = "APPLIED"

        result_ref = str(fact_id)
        guard.record_receipt(auth.principal_id, "SettleUsage", idempotency_key, cmd_req_hash, result_ref)
        guard.record_audit(auth.principal_id, "usage.settle", "ALLOW", f"fact:{fact_id}:{final_state}")
        guard.emit_outbox(
            "usage.settled" if final_state == "APPLIED" else "usage.pending_review",
            fact_id,
            1 if final_state == "APPLIED" else 0,
            {
                "fact_id": str(fact_id),
                "usage_id": str(usage_id) if usage_id else None,
                "unit": unit,
                "amount": amount,
                "billing_kind": billing_kind,
                "status": final_state,
            },
        )
        guard.save_result_record(
            result_ref=result_ref,
            entity_type="usage_fact",
            entity_id=str(fact_id),
            owner_principal_id=auth.principal_id,
            current_version=1 if final_state == "APPLIED" else 0,
            status=final_state,
            payload={
                "fact_id": str(fact_id),
                "usage_entry_id": str(usage_id) if usage_id else None,
                "allocations": posted_allocs,
                "amount": amount,
                "unit": unit,
            },
            required_permission="read.finance",
        )
        return {
            "correlation_id": str(request_id),
            "result_ref": result_ref,
            "current_version": 1 if final_state == "APPLIED" else 0,
            "status": final_state,
            "usage_entry_id": str(usage_id) if usage_id else None,
            "allocations": posted_allocs,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def allocate_usage(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    request_id: uuid.UUID,
    idempotency_key: str,
    fact_id: uuid.UUID,
    allocations: list[dict[str, Any]],
) -> dict[str, Any]:
    """POST /v1/usage:allocate: atomically allocate a PENDING_REVIEW usage fact across one or more reservations."""
    require_permission(auth, "finance.allocate")

    # Canonical normalized plan for equivalent replay comparison
    canonical_plan = sorted(
        [
            {
                "reservation_id": str(a["reservation_id"]),
                "original_allocation_id": str(a["original_allocation_id"]) if a.get("original_allocation_id") else None,
                "amount": int(a["amount"]),
            }
            for a in allocations
        ],
        key=lambda x: (x["reservation_id"], x["original_allocation_id"] or "", x["amount"]),
    )
    cmd_req_hash = canonical_sha256({"operation": "AllocateUsage", "fact_id": str(fact_id), "allocations": canonical_plan})

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        existing_ref = guard.check_receipt(auth.principal_id, "AllocateUsage", idempotency_key, cmd_req_hash)
        if existing_ref is not None:
            summary = guard.fetch_result_summary(existing_ref)
            if summary is not None:
                return {
                    "correlation_id": str(request_id),
                    "result_ref": existing_ref,
                    "current_version": int(summary["current_version"]),
                    "status": summary["status"],
                    "allocations": summary["payload"].get("allocations", []),
                }

        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT * FROM opc.provider_fact_inbox
                WHERE company_id = %s AND id = %s AND fact_kind = 'usage'
                FOR UPDATE
                """,
                (guard.company_id, fact_id),
            )
            fact = cur.fetchone()
        if fact is None:
            raise OpcError("INVALID_REQUEST", f"Usage fact {fact_id} not found")

        if fact["state"] == "APPLIED":
            # Check if requested allocation plan is semantically identical to existing posted allocations
            existing_usage_id = fact["applied_usage_id"]
            existing_rows = guard.conn.execute(
                """
                SELECT id, reservation_id, original_allocation_id, funded_amount + overage_amount
                FROM opc.usage_allocation
                WHERE company_id = %s AND usage_id = %s
                """,
                (guard.company_id, existing_usage_id),
            ).fetchall()
            existing_plan = sorted(
                [
                    {
                        "reservation_id": str(r[1]),
                        "original_allocation_id": str(r[2]) if r[2] else None,
                        "amount": int(r[3]),
                    }
                    for r in existing_rows
                ],
                key=lambda x: (x["reservation_id"], x["original_allocation_id"] or "", x["amount"]),
            )
            if existing_plan != canonical_plan:
                guard.record_audit(auth.principal_id, "usage.allocate.conflict", "DENY", f"fact:{fact_id}")
                raise OpcError("DATA_CONFLICT", "Usage fact already applied with a different allocation plan")
            ref = str(fact_id)
            guard.record_receipt(auth.principal_id, "AllocateUsage", idempotency_key, cmd_req_hash, ref)
            return {
                "correlation_id": str(request_id),
                "result_ref": ref,
                "current_version": 1,
                "status": "APPLIED",
                "allocations": [
                    {"allocation_id": str(r[0]), "reservation_id": str(r[1]), "amount": int(r[3])}
                    for r in existing_rows
                ],
            }

        usage_id, posted_allocs = _apply_allocations_in_guard(guard, auth, fact=fact, allocations=allocations)

        result_ref = str(fact_id)
        guard.record_receipt(auth.principal_id, "AllocateUsage", idempotency_key, cmd_req_hash, result_ref)
        guard.record_audit(auth.principal_id, "usage.allocate", "ALLOW", f"usage:{usage_id}")
        guard.emit_outbox(
            "usage.settled",
            fact_id,
            1,
            {"fact_id": str(fact_id), "usage_id": str(usage_id), "allocations": posted_allocs},
        )
        guard.save_result_record(
            result_ref=result_ref,
            entity_type="usage_fact",
            entity_id=str(fact_id),
            owner_principal_id=auth.principal_id,
            current_version=1,
            status="APPLIED",
            payload={
                "fact_id": str(fact_id),
                "usage_entry_id": str(usage_id),
                "allocations": posted_allocs,
                "amount": int(fact["verified_amount"]),
                "unit": fact["verified_unit"],
            },
            required_permission="read.finance",
        )
        return {
            "correlation_id": str(request_id),
            "result_ref": result_ref,
            "current_version": 1,
            "status": "APPLIED",
            "usage_entry_id": str(usage_id),
            "allocations": posted_allocs,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def finalize_reservation(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    request_id: uuid.UUID,
    idempotency_key: str,
    expected_version: int,
    reservation_id: uuid.UUID,
    reason: str,
    evidence_ref: str,
) -> dict[str, Any]:
    """POST /v1/reservations:finalize: release unused held/risk back to envelope.free once billing is proven complete."""
    require_permission(auth, "finance.finalize")
    if reason not in ("complete", "verified_no_charge"):
        raise OpcError("INVALID_REQUEST", f"Invalid finalization reason: {reason}")
    if not evidence_ref or not evidence_ref.strip():
        raise OpcError("INVALID_REQUEST", "evidence_ref is required")

    cmd_req_hash = canonical_sha256(
        {
            "operation": "FinalizeReservation",
            "reservation_id": str(reservation_id),
            "reason": reason,
            "evidence_ref": evidence_ref,
            "expected_version": expected_version,
        }
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        existing_ref = guard.check_receipt(auth.principal_id, "FinalizeReservation", idempotency_key, cmd_req_hash)
        if existing_ref is not None:
            summary = guard.fetch_result_summary(existing_ref)
            if summary is not None:
                return {
                    "correlation_id": str(request_id),
                    "result_ref": existing_ref,
                    "current_version": int(summary["current_version"]),
                    "status": summary["status"],
                }

        # Check if reservation already finalized (equivalent replay vs conflicting evidence)
        existing_fin = guard.conn.execute(
            """
            SELECT reason, evidence_ref FROM opc.reservation_finalization
            WHERE company_id = %s AND reservation_id = %s
            """,
            (guard.company_id, reservation_id),
        ).fetchone()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.reservation WHERE company_id = %s AND id = %s FOR UPDATE",
                (guard.company_id, reservation_id),
            )
            res = cur.fetchone()
        if res is None:
            raise OpcError("INVALID_REQUEST", f"Reservation {reservation_id} not found")

        if existing_fin is not None:
            if existing_fin[0] == reason and existing_fin[1] == evidence_ref:
                ref = f"reservation:{reservation_id}"
                guard.record_receipt(auth.principal_id, "FinalizeReservation", idempotency_key, cmd_req_hash, ref)
                return {
                    "correlation_id": str(request_id),
                    "result_ref": ref,
                    "current_version": int(res["version"]),
                    "status": res["status"],
                }
            raise OpcError("DATA_CONFLICT", "Reservation already finalized with conflicting evidence")

        if int(res["version"]) != expected_version:
            raise OpcError(
                "DATA_CONFLICT",
                f"Reservation expected_version={expected_version}, actual={res['version']}",
                current_version=int(res["version"]),
            )

        # Insert reservation_finalization -> AFTER INSERT trigger apply_finalization() updates envelope & reservation atomically!
        try:
            guard.conn.execute(
                """
                INSERT INTO opc.reservation_finalization
                  (company_id, reservation_id, evidence_ref, reason, released_held, released_risk)
                VALUES (%s, %s, %s, %s, %s, %s)
                """,
                (guard.company_id, reservation_id, evidence_ref, reason, int(res["held"]), int(res["risk"])),
            )
        except Exception as exc:
            raise OpcError("DATA_CONFLICT", f"Reservation not eligible to finalize: {exc}") from exc

        updated = guard.conn.execute(
            "SELECT status, version FROM opc.reservation WHERE company_id = %s AND id = %s",
            (guard.company_id, reservation_id),
        ).fetchone()
        final_status, final_ver = updated[0], int(updated[1])

        result_ref = f"reservation:{reservation_id}"
        guard.record_receipt(auth.principal_id, "FinalizeReservation", idempotency_key, cmd_req_hash, result_ref)
        guard.record_audit(auth.principal_id, "reservation.finalize", "ALLOW", f"{result_ref}:{reason}:{evidence_ref}")
        guard.emit_outbox(
            "reservation.finalized",
            reservation_id,
            final_ver,
            {
                "reservation_id": str(reservation_id),
                "status": final_status,
                "reason": reason,
                "released_held": int(res["held"]),
                "released_risk": int(res["risk"]),
            },
        )
        guard.save_result_record(
            result_ref=result_ref,
            entity_type="reservation",
            entity_id=str(reservation_id),
            owner_principal_id=auth.principal_id,
            current_version=final_ver,
            status=final_status,
            payload={
                "reservation_id": str(reservation_id),
                "status": final_status,
                "released_held": int(res["held"]),
                "released_risk": int(res["risk"]),
            },
            required_permission="read.finance",
        )
        return {
            "correlation_id": str(request_id),
            "result_ref": result_ref,
            "current_version": final_ver,
            "status": final_status,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)
