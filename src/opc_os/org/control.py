"""Organization controls: PlanRevision redirect (G17-05), Step reassign (G17-06), and concurrent CAS TRANSFER handover (G17-07 / ENG-012)."""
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
from opc_os.kernel.leases import fence_lost_lease, recover_lost_run
from opc_os.org.routing import record_task_message_in_guard
from opc_os.state_machine import get_state_machines


def redirect_task_plan(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    old_task_id: uuid.UUID,
    expected_old_version: int,
    new_goal_ref: str,
    new_plan_ref: str,
    new_contract_ref: str,
    reason: str,
    reusable_artifacts: list[str] | None = None,
) -> dict[str, Any]:
    """PlanRevision redirect (G17-05 / ENG-009): old Task -> STALE, active Steps -> CANCELLING, new DRAFT task without inheriting approvals."""
    require_permission(auth, "task.redirect")
    sm = get_state_machines()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.task WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, old_task_id))
            old_task = cur.fetchone()
        if old_task is None:
            raise OpcError("INVALID_REQUEST", "Old task not found")
        if int(old_task["version"]) != expected_old_version:
            raise OpcError("DATA_CONFLICT", "Old task version mismatch", current_version=int(old_task["version"]))
        sm.validate("Task", old_task["status"], "STALE", current_version=int(old_task["version"]))

        # Collect old_task_id and any non-terminal descendant sub-tasks (e.g. running cross-org service tasks)
        subtree_rows = guard.conn.execute(
            """
            WITH RECURSIVE tree(id, status) AS (
              SELECT id, status FROM opc.task WHERE company_id = %s AND id = %s
              UNION ALL
              SELECT t.id, t.status FROM opc.task t
              JOIN tree tr ON t.parent_id = tr.id
              WHERE t.company_id = %s
            )
            SELECT id, status FROM tree
            """,
            (guard.company_id, old_task_id, guard.company_id),
        ).fetchall()
        affected_task_ids = [
            r[0] for r in subtree_rows if r[0] == old_task_id or r[1] not in ("COMPLETED", "FAILED", "CANCELLED", "STALE")
        ]

        # 1. Fence active leases and transition active Steps -> CANCELLING (blocks old worker commits & handoffs!)
        fenced = guard.conn.execute(
            "UPDATE opc.lease SET active = false WHERE company_id = %s AND task_id = ANY(%s) AND active = true RETURNING id",
            (guard.company_id, affected_task_ids),
        ).fetchall()
        for (lid,) in fenced:
            rels = guard.conn.execute(
                """
                UPDATE opc.lease_resource SET released_at = clock_timestamp()
                WHERE company_id = %s AND lease_id = %s AND released_at IS NULL
                RETURNING pool_id, amount
                """,
                (guard.company_id, lid),
            ).fetchall()
            for pid, amt in rels:
                guard.conn.execute(
                    "UPDATE opc.resource_pool SET reserved = GREATEST(0, reserved - %s), version = version + 1 WHERE company_id = %s AND id = %s",
                    (amt, guard.company_id, pid),
                )

        guard.conn.execute(
            """
            UPDATE opc.step
            SET status = 'CANCELLING', version = version + 1
            WHERE company_id = %s AND task_id = ANY(%s)
              AND status IN ('READY', 'READY_TO_RESUME', 'RETRY_READY', 'LEASED', 'RUNNING', 'WAITING', 'VERIFYING', 'LOST')
            """,
            (guard.company_id, affected_task_ids),
        )
        guard.conn.execute(
            """
            UPDATE opc.run
            SET status = 'CANCELLING', version = version + 1
            WHERE company_id = %s AND task_id = ANY(%s)
              AND status NOT IN ('LOST', 'SUCCEEDED', 'FAILED', 'CANCELLED', 'CANCELLING')
            """,
            (guard.company_id, affected_task_ids),
        )

        # Mark active cross-org requests for affected tasks STALE
        guard.conn.execute(
            """
            UPDATE opc.org_request
            SET status = 'STALE', version = version + 1
            WHERE company_id = %s AND requesting_task_id = ANY(%s) AND status IN ('ROUTED', 'DISPATCHED')
            """,
            (guard.company_id, affected_task_ids),
        )

        # Transition old task (and any active child service tasks) -> STALE
        new_old_ver = int(old_task["version"]) + 1
        guard.conn.execute(
            "UPDATE opc.task SET status = 'STALE', version = version + 1 WHERE company_id = %s AND id = ANY(%s)",
            (guard.company_id, affected_task_ids),
        )

        # 2. Create fresh DRAFT replacement task (inherits owner & deadline, NEVER inherits old approvals!)
        new_task_id = uuid.uuid4()
        new_root_id = new_task_id if old_task["parent_id"] is None else old_task["root_id"]
        guard.conn.execute(
            """
            INSERT INTO opc.task
              (company_id, id, root_id, parent_id, owner_id, contract_ref, goal_ref, plan_ref, status, version, deadline)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, 'DRAFT', 0, %s)
            """,
            (
                guard.company_id,
                new_task_id,
                new_root_id,
                old_task["parent_id"],
                old_task["owner_id"],
                new_contract_ref,
                new_goal_ref,
                new_plan_ref,
                old_task["deadline"],
            ),
        )
        rev_id = uuid.uuid4()
        guard.conn.execute(
            """
            INSERT INTO opc.plan_revision
              (company_id, id, old_task_id, new_task_id, old_goal_ref, new_goal_ref,
               old_plan_ref, new_plan_ref, reason, reusable_artifacts, approved_by)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s)
            """,
            (
                guard.company_id,
                rev_id,
                old_task_id,
                new_task_id,
                old_task["goal_ref"],
                new_goal_ref,
                old_task["plan_ref"],
                new_plan_ref,
                reason,
                json.dumps(reusable_artifacts or []),
                auth.principal_id,
            ),
        )
        guard.record_audit(auth.principal_id, "task.redirect", "ALLOW", f"rev:{rev_id}:old={old_task_id}->new={new_task_id}")
        guard.emit_outbox(
            "task.redirected",
            old_task_id,
            new_old_ver,
            {"revision_id": str(rev_id), "old_task_id": str(old_task_id), "new_task_id": str(new_task_id), "reason": reason},
        )
        return {
            "revision_id": str(rev_id),
            "old_task_id": str(old_task_id),
            "old_task_status": "STALE",
            "new_task_id": str(new_task_id),
            "new_task_status": "DRAFT",
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def reassign_step_executor(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    step_id: uuid.UUID,
    lease_id: uuid.UUID,
    new_worker_id: uuid.UUID,
    remote_effect_verified: bool,
    evidence_ref: str,
) -> dict[str, Any]:
    """Reassign Step execution identity WITHOUT changing Task accountable_owner (G17-06 / M27)."""
    require_permission(auth, "task.admit")

    # 1. Fence old lease as LOST (keep parent Run healthy unless already terminated)
    with pool.tenant_transaction(auth.company_id) as conn:
        step_row = conn.execute(
            "SELECT status, task_id FROM opc.step WHERE company_id = %s AND id = %s",
            (auth.company_id, step_id),
        ).fetchone()
        lease_row = conn.execute(
            "SELECT run_id, lost FROM opc.lease WHERE company_id = %s AND id = %s",
            (auth.company_id, lease_id),
        ).fetchone()
    if step_row is None or lease_row is None:
        raise OpcError("INVALID_REQUEST", "Step or lease not found")

    if step_row[0] != "LOST":
        fence_lost_lease(
            pool, auth,
            step_id=step_id, lease_id=lease_id,
            fence_whole_run=False, reason=f"reassign:{evidence_ref}",
        )

    # 2. If remote effects are NOT yet verified -> hold in LOST with ZERO new claim eligibility!
    if not remote_effect_verified:
        return {
            "step_id": str(step_id),
            "step_status": "LOST",
            "claimable": False,
            "target_run_id": str(lease_row[0]),
            "new_worker_id": str(new_worker_id),
        }

    # 3. Remote effects verified -> register immutable lost_lease_decision so new worker can claim at epoch+1!
    rec = recover_lost_run(
        pool, auth,
        lost_run_id=lease_row[0],
        step_id=step_id,
        lease_id=lease_id,
        recovery_mode="retry",
        evidence_ref=evidence_ref,
        successor_principal_id=new_worker_id,
    )
    return {
        "step_id": str(step_id),
        "step_status": rec["step_status"],
        "claimable": True,
        "target_run_id": rec["successor_run_id"],
        "new_worker_id": str(new_worker_id),
    }


def propose_transfer(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    task_id: uuid.UUID,
    to_owner_id: uuid.UUID,
    expected_task_version: int,
    commitments: list[dict[str, Any]] | None = None,
    unresolved_facts: list[str] | None = None,
    reason: str = "accountability handover",
    expires_at: datetime.datetime,
) -> dict[str, Any]:
    """Phase 1 of TRANSFER handover (G17-07 / ENG-012): original owner remains unique accountable_owner until acceptance."""
    require_permission(auth, "task.transfer")
    transfer_id = uuid.uuid4()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.task WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, task_id))
            task = cur.fetchone()
        if task is None:
            raise OpcError("INVALID_REQUEST", "Task not found")
        if task["status"] in ("COMPLETED", "FAILED", "CANCELLED", "STALE"):
            raise OpcError("TASK_OBSOLETE", f"Cannot transfer terminal/stale task ({task['status']})")
        if task["owner_id"] != auth.principal_id and "company.admin" not in auth.permissions:
            raise OpcError("PERMISSION_DENIED", "Only current accountable_owner or admin may propose TRANSFER")
        if int(task["version"]) != expected_task_version:
            raise OpcError("DATA_CONFLICT", "Task version mismatch", current_version=int(task["version"]))
        if to_owner_id == task["owner_id"]:
            raise OpcError("INVALID_REQUEST", "Target owner must differ from current owner")

        target_ok = guard.conn.execute(
            "SELECT active FROM opc.principal WHERE company_id = %s AND id = %s",
            (guard.company_id, to_owner_id),
        ).fetchone()
        if target_ok is None or not target_ok[0]:
            raise OpcError("INVALID_REQUEST", "Target owner principal not found or inactive")

        guard.conn.execute(
            """
            INSERT INTO opc.task_transfer
              (company_id, transfer_id, task_id, from_owner_id, to_owner_id, expected_task_version,
               commitments, unresolved_facts, reason, expires_at, status)
            VALUES (%s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s, %s, 'PROPOSED')
            """,
            (
                guard.company_id,
                transfer_id,
                task_id,
                task["owner_id"],
                to_owner_id,
                expected_task_version,
                json.dumps(commitments or []),
                json.dumps(unresolved_facts or []),
                reason,
                expires_at,
            ),
        )
        record_task_message_in_guard(
            guard,
            message_type="TRANSFER",
            task_id=task_id,
            sender_id=auth.principal_id,
            recipient_id=to_owner_id,
            idem_key=f"transfer-propose:{transfer_id}",
            payload={"transfer_id": str(transfer_id), "commitments": commitments or [], "unresolved_facts": unresolved_facts or []},
        )
        guard.record_audit(auth.principal_id, "task.transfer.propose", "ALLOW", f"transfer:{transfer_id}")
        guard.emit_outbox(
            "task.transfer_proposed",
            task_id,
            int(task["version"]),
            {"transfer_id": str(transfer_id), "from_owner_id": str(task["owner_id"]), "to_owner_id": str(to_owner_id)},
        )
        return {
            "transfer_id": str(transfer_id),
            "task_id": str(task_id),
            "from_owner_id": str(task["owner_id"]),
            "to_owner_id": str(to_owner_id),
            "status": "PROPOSED",
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def accept_transfer(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    transfer_id: uuid.UUID,
    idempotency_key: str,
) -> dict[str, Any]:
    """Phase 2 of TRANSFER handover: atomic CAS switch of task.owner_id with idempotent replay and ZERO lease issuance."""
    require_permission(auth, "task.transfer")
    cmd_hash = canonical_sha256({"operation": "AcceptTransfer", "transfer_id": str(transfer_id)})

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        existing_ref = guard.check_receipt(auth.principal_id, "AcceptTransfer", idempotency_key, cmd_hash)
        if existing_ref is not None:
            summary = guard.fetch_result_summary(existing_ref)
            if summary is not None:
                return summary["payload"]

        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.task_transfer WHERE company_id = %s AND transfer_id = %s FOR UPDATE", (guard.company_id, transfer_id))
            tr = cur.fetchone()
        if tr is None:
            raise OpcError("INVALID_REQUEST", "Transfer proposal not found")
        if tr["to_owner_id"] != auth.principal_id:
            raise OpcError("PERMISSION_DENIED", "Only designated to_owner_id may accept this transfer")

        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.task WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, tr["task_id"]))
            task = cur.fetchone()

        if tr["status"] == "ACCEPTED":
            payload = {
                "transfer_id": str(transfer_id),
                "task_id": str(tr["task_id"]),
                "old_owner_id": str(tr["from_owner_id"]),
                "new_owner_id": str(tr["to_owner_id"]),
                "task_version": int(task["version"]),
                "status": "ACCEPTED",
                "commitments": tr["commitments"],
                "unresolved_facts": tr["unresolved_facts"],
            }
            guard.record_receipt(auth.principal_id, "AcceptTransfer", idempotency_key, cmd_hash, f"transfer:{transfer_id}")
            return payload

        if tr["status"] != "PROPOSED":
            raise OpcError("DATA_CONFLICT", f"Transfer is no longer PROPOSED ({tr['status']})")

        now_ts = guard.conn.execute("SELECT clock_timestamp()").fetchone()[0]
        if tr["expires_at"] <= now_ts:
            guard.conn.execute(
                "UPDATE opc.task_transfer SET status = 'EXPIRED', decided_at = clock_timestamp() WHERE company_id = %s AND transfer_id = %s",
                (guard.company_id, transfer_id),
            )
            guard.record_audit(auth.principal_id, "task.transfer.expire_on_accept", "DENY", f"transfer:{transfer_id}")
            return {
                "_opc_error": ("DATA_CONFLICT", "Transfer proposal expired; original owner remains accountable", int(task["version"])),
            }

        # Strict CAS on task.version and current owner_id -> guarantees strictly ONE competing transfer wins!
        if int(task["version"]) != int(tr["expected_task_version"]) or task["owner_id"] != tr["from_owner_id"]:
            guard.conn.execute(
                "UPDATE opc.task_transfer SET status = 'SUPERSEDED', decided_at = clock_timestamp() WHERE company_id = %s AND transfer_id = %s",
                (guard.company_id, transfer_id),
            )
            return {
                "_opc_error": ("DATA_CONFLICT", "Task version or owner changed before transfer acceptance", int(task["version"])),
            }

        new_ver = int(task["version"]) + 1
        guard.conn.execute(
            "UPDATE opc.task SET owner_id = %s, version = %s WHERE company_id = %s AND id = %s",
            (tr["to_owner_id"], new_ver, guard.company_id, tr["task_id"]),
        )
        guard.conn.execute(
            "UPDATE opc.task_transfer SET status = 'ACCEPTED', decided_at = clock_timestamp() WHERE company_id = %s AND transfer_id = %s",
            (guard.company_id, transfer_id),
        )
        # Supersede any other competing PROPOSED transfers on the same task
        guard.conn.execute(
            """
            UPDATE opc.task_transfer
            SET status = 'SUPERSEDED', decided_at = clock_timestamp()
            WHERE company_id = %s AND task_id = %s AND transfer_id <> %s AND status = 'PROPOSED'
            """,
            (guard.company_id, tr["task_id"], transfer_id),
        )

        payload = {
            "transfer_id": str(transfer_id),
            "task_id": str(tr["task_id"]),
            "old_owner_id": str(tr["from_owner_id"]),
            "new_owner_id": str(tr["to_owner_id"]),
            "task_version": new_ver,
            "status": "ACCEPTED",
            "commitments": tr["commitments"],
            "unresolved_facts": tr["unresolved_facts"],
        }
        result_ref = f"transfer:{transfer_id}"
        guard.record_receipt(auth.principal_id, "AcceptTransfer", idempotency_key, cmd_hash, result_ref)
        guard.record_audit(auth.principal_id, "task.transfer.accept", "ALLOW", f"{result_ref}:owner={tr['to_owner_id']}")
        guard.emit_outbox("task.transferred", tr["task_id"], new_ver, payload)
        guard.save_result_record(
            result_ref=result_ref,
            entity_type="task_transfer",
            entity_id=str(transfer_id),
            owner_principal_id=tr["to_owner_id"],
            current_version=new_ver,
            status="ACCEPTED",
            payload=payload,
        )
        return payload

    res = run_guarded_tx(pool, auth.company_id, _tx)
    if "_opc_error" in res:
        code, msg, ver = res["_opc_error"]
        raise OpcError(code, msg, current_version=ver)
    return res


def reject_transfer(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    transfer_id: uuid.UUID,
    reason: str,
) -> dict[str, Any]:
    require_permission(auth, "task.transfer")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        row = guard.conn.execute(
            "SELECT task_id, to_owner_id, status FROM opc.task_transfer WHERE company_id = %s AND transfer_id = %s FOR UPDATE",
            (guard.company_id, transfer_id),
        ).fetchone()
        if row is None:
            raise OpcError("INVALID_REQUEST", "Transfer not found")
        if row[1] != auth.principal_id and "company.admin" not in auth.permissions:
            raise OpcError("PERMISSION_DENIED", "Only designated recipient may reject transfer")
        if row[2] != "PROPOSED":
            raise OpcError("DATA_CONFLICT", f"Transfer already finalized ({row[2]})")
        guard.conn.execute(
            "UPDATE opc.task_transfer SET status = 'REJECTED', decided_at = clock_timestamp() WHERE company_id = %s AND transfer_id = %s",
            (guard.company_id, transfer_id),
        )
        guard.record_audit(auth.principal_id, "task.transfer.reject", "ALLOW", f"transfer:{transfer_id}:{reason}")
        return {"transfer_id": str(transfer_id), "status": "REJECTED"}

    return run_guarded_tx(pool, auth.company_id, _tx)


def expire_transfer(pool: DbPoolManager, auth: AuthContext, *, transfer_id: uuid.UUID) -> dict[str, Any]:
    require_permission(auth, "task.transfer")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        row = guard.conn.execute(
            "SELECT status FROM opc.task_transfer WHERE company_id = %s AND transfer_id = %s FOR UPDATE",
            (guard.company_id, transfer_id),
        ).fetchone()
        if row is None:
            raise OpcError("INVALID_REQUEST", "Transfer not found")
        if row[0] != "PROPOSED":
            return {"transfer_id": str(transfer_id), "status": row[0]}
        guard.conn.execute(
            "UPDATE opc.task_transfer SET status = 'EXPIRED', decided_at = clock_timestamp() WHERE company_id = %s AND transfer_id = %s",
            (guard.company_id, transfer_id),
        )
        guard.record_audit(auth.principal_id, "task.transfer.expire", "ALLOW", f"transfer:{transfer_id}")
        return {"transfer_id": str(transfer_id), "status": "EXPIRED"}

    return run_guarded_tx(pool, auth.company_id, _tx)
