"""Step leasing, heartbeat, checkpointing, and same-round lost-lease recovery (PK05 / LEASE_RECOVERY.md / G05)."""
from __future__ import annotations

import datetime
import uuid
from typing import Any

from psycopg.rows import dict_row

from opc_os.auth.service import AuthContext, require_permission
from opc_os.billing.accounts import reserve_in_guard
from opc_os.canonical import canonical_sha256
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.state_machine import get_state_machines


def claim_step(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    request_id: uuid.UUID,
    idempotency_key: str,
    expected_version: int,
    step_id: uuid.UUID,
    run_id: uuid.UUID,
    profile_ref: str,
    lease_ttl_seconds: int = 60,
    envelope_id: uuid.UUID | None = None,
    reserve_amount: int = 0,
    risk_amount: int = 0,
    resource_pool_id: uuid.UUID | None = None,
    resource_amount: int = 0,
) -> dict[str, Any]:
    """Atomically claim a Step: lease + epoch+1 + optional budget reservation + resource pool slot (G05)."""
    require_permission(auth, "step.claim")
    if lease_ttl_seconds <= 0:
        raise OpcError("INVALID_REQUEST", "lease_ttl_seconds must be > 0")

    req_hash = canonical_sha256(
        {
            "operation": "ClaimStep",
            "step_id": str(step_id),
            "run_id": str(run_id),
            "profile_ref": profile_ref,
            "lease_ttl_seconds": lease_ttl_seconds,
            "expected_version": expected_version,
            "envelope_id": str(envelope_id) if envelope_id else None,
            "reserve_amount": reserve_amount,
            "risk_amount": risk_amount,
            "resource_pool_id": str(resource_pool_id) if resource_pool_id else None,
            "resource_amount": resource_amount,
        }
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        existing_ref = guard.check_receipt(auth.principal_id, "ClaimStep", idempotency_key, req_hash)
        if existing_ref is not None:
            summary = guard.fetch_result_summary(existing_ref)
            if summary is not None:
                p = summary["payload"]
                return {
                    "correlation_id": str(request_id),
                    "result_ref": existing_ref,
                    "current_version": int(summary["current_version"]),
                    "status": summary["status"],
                    "lease_id": p["lease_id"],
                    "step_id": p["step_id"],
                    "epoch": int(p["epoch"]),
                    "reservation_id": p.get("reservation_id"),
                }

        guard.require_not_stopped()

        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.step WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, step_id))
            step = cur.fetchone()
        if step is None:
            raise OpcError("INVALID_REQUEST", "Step not found")

        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.task WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, step["task_id"]))
            task = cur.fetchone()
            cur.execute("SELECT * FROM opc.run WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, run_id))
            run = cur.fetchone()

        if task is None or task["status"] != "ACTIVE":
            raise OpcError(
                "TASK_OBSOLETE",
                f"Task not ACTIVE (status={task['status'] if task else 'MISSING'})",
                current_version=int(step["version"]),
            )
        if run is None or run["task_id"] != step["task_id"] or int(run["round_no"]) != int(step["round_no"]):
            raise OpcError("DATA_CONFLICT", "Run does not belong to Step's task/round", current_version=int(step["version"]))
        if run["status"] not in ("ADMITTED", "RUNNING", "WAITING", "CHECKPOINTED"):
            raise OpcError("DATA_CONFLICT", f"Run status {run['status']} is not claimable", current_version=int(step["version"]))

        if int(step["version"]) != expected_version:
            raise OpcError(
                "DATA_CONFLICT",
                f"Step expected_version={expected_version}, actual={step['version']}",
                current_version=int(step["version"]),
            )
        if step["status"] not in ("READY", "READY_TO_RESUME", "RETRY_READY"):
            raise OpcError(
                "DATA_CONFLICT",
                f"Step status {step['status']} cannot be claimed",
                current_version=int(step["version"]),
            )

        # Verify all step dependencies have SUCCEEDED
        unmet = guard.conn.execute(
            """
            SELECT count(*)
            FROM opc.step_dependency d
            JOIN opc.step parent ON (parent.company_id, parent.id) = (d.company_id, d.depends_on)
            WHERE d.company_id = %s AND d.step_id = %s AND parent.status <> 'SUCCEEDED'
            """,
            (guard.company_id, step_id),
        ).fetchone()[0]
        if unmet > 0:
            raise OpcError("DATA_CONFLICT", "Step has unsatisfied dependencies", current_version=int(step["version"]))

        new_lease_id = uuid.uuid4()
        new_epoch = int(step["epoch"]) + 1
        expires_at = guard.conn.execute(
            "SELECT clock_timestamp() + make_interval(secs => %s)",
            (lease_ttl_seconds,),
        ).fetchone()[0]

        # If Run is parked (WAITING/CHECKPOINTED), set resume_lease_id and transition to RUNNING first
        if run["status"] in ("WAITING", "CHECKPOINTED"):
            guard.conn.execute(
                """
                UPDATE opc.run
                SET status = 'RUNNING', resume_lease_id = %s, version = version + 1
                WHERE company_id = %s AND id = %s
                """,
                (new_lease_id, guard.company_id, run_id),
            )

        # Insert lease FIRST (fires fence_recovery_claim() checking step.status in READY/RETRY_READY/READY_TO_RESUME and epoch = step.epoch+1)
        try:
            guard.conn.execute(
                """
                INSERT INTO opc.lease
                  (company_id, id, task_id, step_id, run_id, worker_id, epoch, expires_at, active, round_no)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, true, %s)
                """,
                (
                    guard.company_id,
                    new_lease_id,
                    step["task_id"],
                    step_id,
                    run_id,
                    auth.principal_id,
                    new_epoch,
                    expires_at,
                    int(step["round_no"]),
                ),
            )
        except Exception as exc:
            raise OpcError("DATA_CONFLICT", f"Lease fence rejected claim: {exc}", current_version=int(step["version"])) from exc

        # Transition Step -> LEASED and increment epoch/version
        new_step_ver = int(step["version"]) + 1
        guard.conn.execute(
            """
            UPDATE opc.step
            SET status = 'LEASED', epoch = %s, version = %s, profile_ref = %s
            WHERE company_id = %s AND id = %s
            """,
            (new_epoch, new_step_ver, profile_ref, guard.company_id, step_id),
        )

        if run["status"] == "ADMITTED":
            guard.conn.execute(
                "UPDATE opc.run SET status = 'RUNNING', version = version + 1 WHERE company_id = %s AND id = %s",
                (guard.company_id, run_id),
            )

        # Optional atomic budget reservation
        reservation_id: uuid.UUID | None = None
        if envelope_id is not None and (reserve_amount > 0 or risk_amount > 0):
            reservation_id = reserve_in_guard(
                guard,
                envelope_id=envelope_id,
                step_id=step_id,
                reserve_key=f"claim:{step_id}:ep{new_epoch}",
                amount=reserve_amount,
                risk_amount=risk_amount,
            )

        # Optional atomic resource pool slot reservation
        if resource_pool_id is not None and resource_amount > 0:
            pool_row = guard.conn.execute(
                "SELECT capacity, reserved FROM opc.resource_pool WHERE company_id = %s AND id = %s FOR UPDATE",
                (guard.company_id, resource_pool_id),
            ).fetchone()
            if pool_row is None:
                raise OpcError("INVALID_REQUEST", "Resource pool not found")
            if int(pool_row[1]) + resource_amount > int(pool_row[0]):
                raise OpcError("RESOURCE_BUSY", "Resource pool capacity exhausted", retryable=True)
            guard.conn.execute(
                "UPDATE opc.resource_pool SET reserved = reserved + %s, version = version + 1 WHERE company_id = %s AND id = %s",
                (resource_amount, guard.company_id, resource_pool_id),
            )
            guard.conn.execute(
                """
                INSERT INTO opc.lease_resource (company_id, id, lease_id, pool_id, amount)
                VALUES (%s, %s, %s, %s, %s)
                """,
                (guard.company_id, uuid.uuid4(), new_lease_id, resource_pool_id, resource_amount),
            )

        result_ref = f"lease:{new_lease_id}"
        guard.record_receipt(auth.principal_id, "ClaimStep", idempotency_key, req_hash, result_ref)
        guard.record_audit(auth.principal_id, "step.claim", "ALLOW", result_ref)
        guard.emit_outbox(
            "step.claimed",
            step_id,
            new_step_ver,
            {
                "step_id": str(step_id),
                "run_id": str(run_id),
                "lease_id": str(new_lease_id),
                "epoch": new_epoch,
                "profile_ref": profile_ref,
                "reservation_id": str(reservation_id) if reservation_id else None,
            },
        )
        guard.save_result_record(
            result_ref=result_ref,
            entity_type="lease",
            entity_id=str(new_lease_id),
            owner_principal_id=auth.principal_id,
            current_version=new_step_ver,
            status="LEASED",
            payload={
                "lease_id": str(new_lease_id),
                "step_id": str(step_id),
                "run_id": str(run_id),
                "epoch": new_epoch,
                "reservation_id": str(reservation_id) if reservation_id else None,
            },
        )
        return {
            "correlation_id": str(request_id),
            "result_ref": result_ref,
            "current_version": new_step_ver,
            "status": "LEASED",
            "lease_id": str(new_lease_id),
            "step_id": str(step_id),
            "epoch": new_epoch,
            "reservation_id": str(reservation_id) if reservation_id else None,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def heartbeat_step(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    request_id: uuid.UUID,
    idempotency_key: str,
    expected_version: int,
    step_id: uuid.UUID,
    lease_id: uuid.UUID,
    epoch: int,
    extend_seconds: int = 60,
) -> dict[str, Any]:
    """Renew an active step lease if epoch, owner, and company guard remain valid (POST /v1/steps:heartbeat)."""
    require_permission(auth, "step.claim")
    req_hash = canonical_sha256(
        {
            "operation": "Heartbeat",
            "step_id": str(step_id),
            "lease_id": str(lease_id),
            "epoch": epoch,
            "extend_seconds": extend_seconds,
            "expected_version": expected_version,
        }
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        existing_ref = guard.check_receipt(auth.principal_id, "Heartbeat", idempotency_key, req_hash)
        if existing_ref is not None:
            summary = guard.fetch_result_summary(existing_ref)
            if summary is not None:
                return {
                    "correlation_id": str(request_id),
                    "result_ref": existing_ref,
                    "current_version": int(summary["current_version"]),
                    "status": summary["status"],
                }

        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.step WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, step_id))
            step = cur.fetchone()
            cur.execute("SELECT * FROM opc.lease WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, lease_id))
            lease = cur.fetchone()

        if step is None or lease is None or lease["step_id"] != step_id:
            raise OpcError("STALE_LEASE", "Lease or step not found")
        if lease["worker_id"] != auth.principal_id:
            raise OpcError("PERMISSION_DENIED", "Lease belongs to another worker")
        if not lease["active"] or int(lease["epoch"]) != epoch or int(step["epoch"]) != epoch:
            raise OpcError("STALE_LEASE", f"Lease epoch {epoch} is stale or inactive", current_version=int(step["version"]))
        if step["status"] not in ("LEASED", "RUNNING", "WAITING", "VERIFYING"):
            raise OpcError("STALE_LEASE", f"Step in status {step['status']} cannot heartbeat", current_version=int(step["version"]))

        new_exp = guard.conn.execute(
            "SELECT GREATEST(clock_timestamp(), %s) + make_interval(secs => %s)",
            (lease["expires_at"], extend_seconds),
        ).fetchone()[0]
        try:
            guard.conn.execute(
                "UPDATE opc.lease SET expires_at = %s WHERE company_id = %s AND id = %s",
                (new_exp, guard.company_id, lease_id),
            )
        except Exception as exc:
            raise OpcError("STALE_LEASE", f"Lease renewal fenced: {exc}", current_version=int(step["version"])) from exc

        result_ref = f"hb:{lease_id}:{request_id}"
        guard.record_receipt(auth.principal_id, "Heartbeat", idempotency_key, req_hash, result_ref)
        guard.save_result_record(
            result_ref=result_ref,
            entity_type="heartbeat",
            entity_id=str(lease_id),
            owner_principal_id=auth.principal_id,
            current_version=int(step["version"]),
            status=step["status"],
            payload={"lease_id": str(lease_id), "expires_at": new_exp.isoformat()},
        )
        return {
            "correlation_id": str(request_id),
            "result_ref": result_ref,
            "current_version": int(step["version"]),
            "status": step["status"],
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def mark_step_running(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    step_id: uuid.UUID,
    lease_id: uuid.UUID,
    epoch: int,
) -> dict[str, Any]:
    """Transition LEASED -> RUNNING under valid lease epoch."""
    require_permission(auth, "step.claim")
    sm = get_state_machines()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.step WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, step_id))
            step = cur.fetchone()
            cur.execute("SELECT * FROM opc.lease WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, lease_id))
            lease = cur.fetchone()
        if step is None or lease is None or not lease["active"] or int(lease["epoch"]) != epoch or int(step["epoch"]) != epoch:
            raise OpcError("STALE_LEASE", "Lease inactive or stale epoch")
        sm.validate("Step", step["status"], "RUNNING", current_version=int(step["version"]))
        new_ver = int(step["version"]) + 1
        guard.conn.execute(
            "UPDATE opc.step SET status = 'RUNNING', version = %s WHERE company_id = %s AND id = %s",
            (new_ver, guard.company_id, step_id),
        )
        guard.emit_outbox("step.running", step_id, new_ver, {"step_id": str(step_id), "epoch": epoch})
        return {"step_id": str(step_id), "status": "RUNNING", "version": new_ver}

    return run_guarded_tx(pool, auth.company_id, _tx)


def mark_step_verifying(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    step_id: uuid.UUID,
    lease_id: uuid.UUID,
    epoch: int,
) -> dict[str, Any]:
    """Transition RUNNING -> VERIFYING under valid lease epoch (STATE_MACHINE.yaml)."""
    require_permission(auth, "step.claim")
    sm = get_state_machines()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.step WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, step_id))
            step = cur.fetchone()
            cur.execute("SELECT * FROM opc.lease WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, lease_id))
            lease = cur.fetchone()
        if step is None or lease is None or not lease["active"] or int(lease["epoch"]) != epoch or int(step["epoch"]) != epoch:
            raise OpcError("STALE_LEASE", "Lease inactive or stale epoch")
        sm.validate("Step", step["status"], "VERIFYING", current_version=int(step["version"]))
        new_ver = int(step["version"]) + 1
        guard.conn.execute(
            "UPDATE opc.step SET status = 'VERIFYING', version = %s WHERE company_id = %s AND id = %s",
            (new_ver, guard.company_id, step_id),
        )
        guard.emit_outbox("step.verifying", step_id, new_ver, {"step_id": str(step_id), "epoch": epoch})
        return {"step_id": str(step_id), "status": "VERIFYING", "version": new_ver}

    return run_guarded_tx(pool, auth.company_id, _tx)


def mark_step_succeeded(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    step_id: uuid.UUID,
    lease_id: uuid.UUID,
    epoch: int,
) -> dict[str, Any]:
    """Mark Step RUNNING -> SUCCEEDED and release its active lease & local compute slot."""
    require_permission(auth, "step.claim")
    sm = get_state_machines()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.step WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, step_id))
            step = cur.fetchone()
            cur.execute("SELECT * FROM opc.lease WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, lease_id))
            lease = cur.fetchone()
        if step is None or lease is None or not lease["active"] or int(lease["epoch"]) != epoch or int(step["epoch"]) != epoch:
            raise OpcError("STALE_LEASE", "Lease inactive or stale epoch")
        sm.validate("Step", step["status"], "SUCCEEDED", current_version=int(step["version"]))
        new_ver = int(step["version"]) + 1
        guard.conn.execute(
            "UPDATE opc.step SET status = 'SUCCEEDED', version = %s WHERE company_id = %s AND id = %s",
            (new_ver, guard.company_id, step_id),
        )
        guard.conn.execute(
            "UPDATE opc.lease SET active = false WHERE company_id = %s AND id = %s",
            (guard.company_id, lease_id),
        )
        rels = guard.conn.execute(
            """
            UPDATE opc.lease_resource
            SET released_at = clock_timestamp()
            WHERE company_id = %s AND lease_id = %s AND released_at IS NULL
            RETURNING pool_id, amount
            """,
            (guard.company_id, lease_id),
        ).fetchall()
        for pid, amt in rels:
            guard.conn.execute(
                "UPDATE opc.resource_pool SET reserved = GREATEST(0, reserved - %s), version = version + 1 WHERE company_id = %s AND id = %s",
                (amt, guard.company_id, pid),
            )
        guard.emit_outbox("step.succeeded", step_id, new_ver, {"step_id": str(step_id), "epoch": epoch})
        return {"step_id": str(step_id), "status": "SUCCEEDED", "version": new_ver}

    return run_guarded_tx(pool, auth.company_id, _tx)


def checkpoint_run(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    request_id: uuid.UUID,
    idempotency_key: str,
    expected_version: int,
    run_id: uuid.UUID,
    checkpoint_ref: str,
    state_summary_hash: str,
) -> dict[str, Any]:
    """Persist structured checkpoint on a Run (POST /v1/runs:checkpoint)."""
    require_permission(auth, "step.claim")
    req_hash = canonical_sha256(
        {
            "operation": "Checkpoint",
            "run_id": str(run_id),
            "checkpoint_ref": checkpoint_ref,
            "state_summary_hash": state_summary_hash,
            "expected_version": expected_version,
        }
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        existing_ref = guard.check_receipt(auth.principal_id, "Checkpoint", idempotency_key, req_hash)
        if existing_ref is not None:
            summary = guard.fetch_result_summary(existing_ref)
            if summary is not None:
                return {
                    "correlation_id": str(request_id),
                    "result_ref": existing_ref,
                    "current_version": int(summary["current_version"]),
                    "status": summary["status"],
                }

        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.run WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, run_id))
            run = cur.fetchone()
        if run is None:
            raise OpcError("INVALID_REQUEST", "Run not found")
        if int(run["version"]) != expected_version:
            raise OpcError("DATA_CONFLICT", "Run version mismatch", current_version=int(run["version"]))
        if run["status"] not in ("RUNNING", "WAITING"):
            raise OpcError("DATA_CONFLICT", f"Run in status {run['status']} cannot checkpoint", current_version=int(run["version"]))

        new_ver = int(run["version"]) + 1
        try:
            guard.conn.execute(
                """
                UPDATE opc.run
                SET status = 'CHECKPOINTED', checkpoint_ref = %s, version = %s
                WHERE company_id = %s AND id = %s
                """,
                (checkpoint_ref, new_ver, guard.company_id, run_id),
            )
        except Exception as exc:
            raise OpcError("DATA_CONFLICT", f"Checkpoint blocked (runnable sibling active?): {exc}") from exc

        result_ref = f"checkpoint:{run_id}:v{new_ver}"
        guard.record_receipt(auth.principal_id, "Checkpoint", idempotency_key, req_hash, result_ref)
        guard.record_audit(auth.principal_id, "run.checkpoint", "ALLOW", checkpoint_ref)
        guard.emit_outbox(
            "run.checkpointed",
            run_id,
            new_ver,
            {"run_id": str(run_id), "checkpoint_ref": checkpoint_ref, "state_summary_hash": state_summary_hash},
        )
        guard.save_result_record(
            result_ref=result_ref,
            entity_type="checkpoint",
            entity_id=str(run_id),
            owner_principal_id=auth.principal_id,
            current_version=new_ver,
            status="CHECKPOINTED",
            payload={"run_id": str(run_id), "checkpoint_ref": checkpoint_ref},
        )
        return {
            "correlation_id": str(request_id),
            "result_ref": result_ref,
            "current_version": new_ver,
            "status": "CHECKPOINTED",
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def fence_lost_lease(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    step_id: uuid.UUID,
    lease_id: uuid.UUID,
    fence_whole_run: bool = False,
    reason: str = "lease expired or lost",
) -> dict[str, Any]:
    """Supervisor internal command lease.fence_lost: mark Step LOST (trigger sets lease lost=true) & optionally Run LOST."""
    require_permission(auth, "task.admit")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.step WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, step_id))
            step = cur.fetchone()
            cur.execute("SELECT * FROM opc.lease WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, lease_id))
            lease = cur.fetchone()
        if step is None or lease is None or lease["step_id"] != step_id:
            raise OpcError("INVALID_REQUEST", "Step or lease not found")

        # Release local resource pool slots
        rels = guard.conn.execute(
            """
            UPDATE opc.lease_resource
            SET released_at = clock_timestamp()
            WHERE company_id = %s AND lease_id = %s AND released_at IS NULL
            RETURNING pool_id, amount
            """,
            (guard.company_id, lease_id),
        ).fetchall()
        for pid, amt in rels:
            guard.conn.execute(
                "UPDATE opc.resource_pool SET reserved = GREATEST(0, reserved - %s), version = version + 1 WHERE company_id = %s AND id = %s",
                (amt, guard.company_id, pid),
            )

        # Updating Step -> LOST fires record_loss trigger which sets lease.active=false, lease.lost=true
        if step["status"] != "LOST":
            guard.conn.execute(
                "UPDATE opc.step SET status = 'LOST', version = version + 1 WHERE company_id = %s AND id = %s",
                (guard.company_id, step_id),
            )

        if fence_whole_run:
            # Deactivate any other active leases on this run
            other_leases = guard.conn.execute(
                "UPDATE opc.lease SET active = false WHERE company_id = %s AND run_id = %s AND active = true RETURNING step_id",
                (guard.company_id, lease["run_id"]),
            ).fetchall()
            for (other_sid,) in other_leases:
                guard.conn.execute(
                    "UPDATE opc.step SET status = 'LOST', version = version + 1 WHERE company_id = %s AND id = %s AND status IN ('LEASED','RUNNING','WAITING','VERIFYING')",
                    (guard.company_id, other_sid),
                )
            guard.conn.execute(
                """
                UPDATE opc.run
                SET status = 'LOST', version = version + 1
                WHERE company_id = %s AND id = %s AND status NOT IN ('LOST', 'SUCCEEDED', 'FAILED', 'CANCELLED')
                """,
                (guard.company_id, lease["run_id"]),
            )

        guard.record_audit(auth.principal_id, "lease.fence_lost", "ALLOW", f"lease:{lease_id}:{reason}")
        guard.emit_outbox(
            "lease.fenced_lost",
            step_id,
            int(step["version"]) + 1,
            {"step_id": str(step_id), "lease_id": str(lease_id), "fence_whole_run": fence_whole_run},
        )
        return {"step_id": str(step_id), "lease_id": str(lease_id), "status": "LOST"}

    return run_guarded_tx(pool, auth.company_id, _tx)


def recover_lost_run(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    lost_run_id: uuid.UUID,
    step_id: uuid.UUID,
    lease_id: uuid.UUID,
    recovery_mode: str,
    evidence_ref: str,
    successor_principal_id: uuid.UUID,
    checkpoint_ref: str | None = None,
) -> dict[str, Any]:
    """Supervisor internal command run.recover_lost: deduplicate successor & record lost_lease_decision (G05)."""
    require_permission(auth, "task.admit")
    if recovery_mode not in ("resume", "retry"):
        raise OpcError("INVALID_REQUEST", f"Invalid recovery_mode: {recovery_mode}")
    if recovery_mode == "resume" and not checkpoint_ref:
        raise OpcError("INVALID_REQUEST", "resume recovery requires checkpoint_ref")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.run WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, lost_run_id))
            old_run = cur.fetchone()
            cur.execute("SELECT * FROM opc.step WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, step_id))
            step = cur.fetchone()
            cur.execute("SELECT * FROM opc.lease WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, lease_id))
            lease = cur.fetchone()
        if old_run is None or step is None or lease is None:
            raise OpcError("INVALID_REQUEST", "Lost run, step, or lease not found")

        task = guard.conn.execute(
            "SELECT status FROM opc.task WHERE company_id = %s AND id = %s FOR UPDATE",
            (guard.company_id, old_run["task_id"]),
        ).fetchone()
        if task is None or task[0] != "ACTIVE":
            raise OpcError("TASK_OBSOLETE", "Cannot recover lost run on non-ACTIVE task")

        # Determine or create single deterministic successor run (dual-Supervisor safe!)
        if old_run["status"] in ("ADMITTED", "RUNNING", "WAITING", "CHECKPOINTED"):
            successor_id = old_run["id"]
        else:
            existing_succ = guard.conn.execute(
                "SELECT successor_id FROM opc.run_successor WHERE company_id = %s AND lost_run_id = %s",
                (guard.company_id, lost_run_id),
            ).fetchone()
            if existing_succ is not None:
                successor_id = existing_succ[0]
            else:
                successor_id = uuid.uuid4()
                guard.conn.execute(
                    """
                    INSERT INTO opc.run
                      (company_id, id, task_id, principal_id, manifest_ref, rework_no, attempt_no, status, version)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, 'CREATED', 0)
                    """,
                    (
                        guard.company_id,
                        successor_id,
                        old_run["task_id"],
                        successor_principal_id,
                        old_run["manifest_ref"],
                        old_run["rework_no"],
                        int(old_run["attempt_no"]) + 1,
                    ),
                )
                guard.conn.execute(
                    "UPDATE opc.run SET status = 'ADMITTED', version = 1 WHERE company_id = %s AND id = %s",
                    (guard.company_id, successor_id),
                )
                guard.conn.execute(
                    """
                    INSERT INTO opc.run_successor
                      (company_id, task_id, round_no, lost_run_id, successor_id, evidence_ref)
                    VALUES (%s, %s, %s, %s, %s, %s)
                    """,
                    (guard.company_id, old_run["task_id"], int(old_run["round_no"]), lost_run_id, successor_id, evidence_ref),
                )

        # Deduplicate lost_lease_decision per lease_id
        existing_dec = guard.conn.execute(
            "SELECT successor_id, recovery_mode FROM opc.lost_lease_decision WHERE company_id = %s AND lease_id = %s",
            (guard.company_id, lease_id),
        ).fetchone()
        target_status = "READY_TO_RESUME" if recovery_mode == "resume" else "RETRY_READY"
        if existing_dec is None:
            guard.conn.execute(
                """
                INSERT INTO opc.lost_lease_decision
                  (company_id, task_id, round_no, step_id, lost_run_id, successor_id, lease_id, epoch,
                   recovery_mode, evidence_ref, checkpoint_ref)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    guard.company_id,
                    old_run["task_id"],
                    int(old_run["round_no"]),
                    step_id,
                    lost_run_id,
                    successor_id,
                    lease_id,
                    int(lease["epoch"]),
                    recovery_mode,
                    evidence_ref,
                    checkpoint_ref,
                ),
            )
            guard.conn.execute(
                "UPDATE opc.step SET status = %s, version = version + 1 WHERE company_id = %s AND id = %s",
                (target_status, guard.company_id, step_id),
            )
            guard.record_audit(auth.principal_id, "run.recover_lost", "ALLOW", f"successor:{successor_id}:{evidence_ref}")
            guard.emit_outbox(
                "run.recovered",
                successor_id,
                1,
                {
                    "lost_run_id": str(lost_run_id),
                    "successor_run_id": str(successor_id),
                    "step_id": str(step_id),
                    "recovery_mode": recovery_mode,
                },
            )
        else:
            successor_id = existing_dec[0]

        return {
            "successor_run_id": str(successor_id),
            "step_id": str(step_id),
            "step_status": target_status,
            "recovery_mode": recovery_mode,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)
