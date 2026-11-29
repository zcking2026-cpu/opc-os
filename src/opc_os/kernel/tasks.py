"""Task admission, lifecycle, rework rounds, scope amendment, and independent acceptance (PK05 / TASK_ADMISSION_AND_ACCEPTANCE.md)."""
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
from opc_os.state_machine import get_state_machines


def register_task_contract(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    contract_ref: str,
    goal_ref: str,
    plan_ref: str,
    verifier_id: uuid.UUID,
    executor_model: str = "deterministic-t0",
    executor_provider: str = "local-t0",
    verifier_model: str = "verifier-stub-v1",
    verifier_provider: str = "local-verifier",
    acceptance_criteria: dict[str, Any] | None = None,
    prohibited_actions: list[str] | None = None,
    max_rework_rounds: int = 3,
) -> None:
    """Register an immutable TaskContract reference with explicit verifier independence metadata."""
    require_permission(auth, "task.create")

    def _tx(guard: CompanyGuard) -> None:
        guard.require_not_stopped()
        guard.conn.execute(
            """
            INSERT INTO opc.task_contract_registry
              (company_id, contract_ref, goal_ref, plan_ref, verifier_id,
               executor_model, executor_provider, verifier_model, verifier_provider,
               acceptance_criteria, prohibited_actions, max_rework_rounds)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s)
            ON CONFLICT (company_id, contract_ref) DO NOTHING
            """,
            (
                guard.company_id,
                contract_ref,
                goal_ref,
                plan_ref,
                verifier_id,
                executor_model,
                executor_provider,
                verifier_model,
                verifier_provider,
                json.dumps(acceptance_criteria or {}),
                json.dumps(prohibited_actions or []),
                max_rework_rounds,
            ),
        )
        guard.record_audit(auth.principal_id, "task.contract.register", "ALLOW", f"contract:{contract_ref}")

    run_guarded_tx(pool, auth.company_id, _tx)


def create_task(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    request_id: uuid.UUID,
    idempotency_key: str,
    expected_version: int,
    task_id: uuid.UUID,
    root_id: uuid.UUID,
    parent_id: uuid.UUID | None,
    owner_id: uuid.UUID,
    contract_ref: str,
    goal_ref: str,
    plan_ref: str,
    deadline: datetime.datetime,
) -> dict[str, Any]:
    """Create a DRAFT task (POST /v1/tasks); never self-authorizes via payload."""
    require_permission(auth, "task.create")
    if expected_version != 0:
        raise OpcError("INVALID_REQUEST", "CreateTask requires expected_version=0")
    req_hash = canonical_sha256(
        {
            "operation": "CreateTask",
            "task_id": str(task_id),
            "root_id": str(root_id),
            "parent_id": str(parent_id) if parent_id else None,
            "owner_id": str(owner_id),
            "contract_ref": contract_ref,
            "goal_ref": goal_ref,
            "plan_ref": plan_ref,
            "deadline": deadline.isoformat(),
        }
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        existing_ref = guard.check_receipt(auth.principal_id, "CreateTask", idempotency_key, req_hash)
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
        owner_ok = guard.conn.execute(
            "SELECT active FROM opc.principal WHERE company_id = %s AND id = %s",
            (guard.company_id, owner_id),
        ).fetchone()
        if owner_ok is None or not owner_ok[0]:
            raise OpcError("INVALID_REQUEST", "Task owner principal not found or inactive")

        guard.conn.execute(
            """
            INSERT INTO opc.task
              (company_id, id, root_id, parent_id, owner_id, contract_ref, goal_ref, plan_ref, status, version, deadline)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, 'DRAFT', 0, %s)
            """,
            (guard.company_id, task_id, root_id, parent_id, owner_id, contract_ref, goal_ref, plan_ref, deadline),
        )
        result_ref = f"task:{task_id}"
        guard.record_receipt(auth.principal_id, "CreateTask", idempotency_key, req_hash, result_ref)
        guard.record_audit(auth.principal_id, "task.create", "ALLOW", result_ref)
        guard.emit_outbox(
            "task.created",
            task_id,
            0,
            {
                "task_id": str(task_id),
                "root_id": str(root_id),
                "owner_id": str(owner_id),
                "contract_ref": contract_ref,
                "goal_ref": goal_ref,
                "plan_ref": plan_ref,
                "status": "DRAFT",
            },
        )
        guard.save_result_record(
            result_ref=result_ref,
            entity_type="task",
            entity_id=str(task_id),
            owner_principal_id=auth.principal_id,
            current_version=0,
            status="DRAFT",
            payload={"task_id": str(task_id), "status": "DRAFT", "contract_ref": contract_ref},
        )
        return {
            "correlation_id": str(request_id),
            "result_ref": result_ref,
            "current_version": 0,
            "status": "DRAFT",
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def ready_task(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    task_id: uuid.UUID,
    expected_version: int,
) -> dict[str, Any]:
    """Controlled internal task.ready: verify pinned contract, goal/plan match, and verifier independence (DRAFT->READY)."""
    require_permission(auth, "task.ready")
    sm = get_state_machines()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.task WHERE company_id = %s AND id = %s FOR UPDATE",
                (guard.company_id, task_id),
            )
            task = cur.fetchone()
        if task is None:
            raise OpcError("INVALID_REQUEST", "Task not found")
        if int(task["version"]) != expected_version:
            raise OpcError("DATA_CONFLICT", "Task version mismatch", current_version=int(task["version"]))
        sm.validate("Task", task["status"], "READY", current_version=int(task["version"]))

        # Verify contract exists & matches pinned goal/plan refs
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT * FROM opc.task_contract_registry
                WHERE company_id = %s AND contract_ref = %s
                """,
                (guard.company_id, task["contract_ref"]),
            )
            contract = cur.fetchone()
        if contract is None:
            raise OpcError("INVALID_REQUEST", f"Task contract {task['contract_ref']!r} not registered; task remains DRAFT")
        if contract["goal_ref"] != task["goal_ref"] or contract["plan_ref"] != task["plan_ref"]:
            raise OpcError("DATA_CONFLICT", "Task goal_ref/plan_ref does not match registered contract")

        # Verify verifier exists, is active, and satisfies M33 independence against agent executor
        verifier = guard.conn.execute(
            "SELECT kind, active FROM opc.principal WHERE company_id = %s AND id = %s",
            (guard.company_id, contract["verifier_id"]),
        ).fetchone()
        if verifier is None or not verifier[1]:
            raise OpcError("INVALID_REQUEST", "Registered verifier is missing or inactive")
        if verifier[0] == "agent":
            if (
                contract["executor_model"] == contract["verifier_model"]
                and contract["executor_provider"] == contract["verifier_provider"]
            ):
                raise OpcError(
                    "PERMISSION_DENIED",
                    "M33 independence violated: agent verifier must differ from executor in model or provider",
                )

        new_ver = int(task["version"]) + 1
        guard.conn.execute(
            "UPDATE opc.task SET status = 'READY', version = %s WHERE company_id = %s AND id = %s",
            (new_ver, guard.company_id, task_id),
        )
        guard.record_audit(auth.principal_id, "task.ready", "ALLOW", f"task:{task_id}")
        guard.emit_outbox("task.ready", task_id, new_ver, {"task_id": str(task_id), "status": "READY"})
        guard.save_result_record(
            result_ref=f"task:{task_id}",
            entity_type="task",
            entity_id=str(task_id),
            owner_principal_id=task["owner_id"],
            current_version=new_ver,
            status="READY",
            payload={"task_id": str(task_id), "status": "READY", "contract_ref": task["contract_ref"]},
        )
        return {"task_id": str(task_id), "status": "READY", "version": new_ver}

    return run_guarded_tx(pool, auth.company_id, _tx)


def admit_run(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    task_id: uuid.UUID,
    expected_task_version: int,
    principal_id: uuid.UUID,
    manifest_ref: str,
    step_specs: list[dict[str, Any]],
) -> tuple[uuid.UUID, dict[str, uuid.UUID]]:
    """Controlled run.admit: READY->ACTIVE, create ADMITTED Run, create/reuse same-round Steps & acyclic deps."""
    require_permission(auth, "task.admit")
    sm = get_state_machines()
    if not step_specs:
        raise OpcError("INVALID_REQUEST", "step_specs must contain at least one step")

    def _tx(guard: CompanyGuard) -> tuple[uuid.UUID, dict[str, uuid.UUID]]:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.task WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, task_id))
            task = cur.fetchone()
        if task is None:
            raise OpcError("INVALID_REQUEST", "Task not found")
        if int(task["version"]) != expected_task_version:
            raise OpcError("DATA_CONFLICT", "Task version mismatch", current_version=int(task["version"]))
        sm.validate("Task", task["status"], "ACTIVE", current_version=int(task["version"]))

        # G17-04: Block admission while any REQUIRED cross-org service dependency is MISSING_SERVICE
        unmet_req_svcs = guard.conn.execute(
            """
            SELECT count(*)
            FROM opc.org_request
            WHERE company_id = %s
              AND requesting_task_id = %s
              AND dependency_kind = 'REQUIRED'
              AND status = 'MISSING_SERVICE'
            """,
            (guard.company_id, task_id),
        ).fetchone()[0]
        if int(unmet_req_svcs) > 0:
            raise OpcError(
                "DATA_CONFLICT",
                "Cannot admit task with unsatisfied REQUIRED cross-org service dependency (MISSING_SERVICE)",
                current_version=int(task["version"]),
            )

        # Determine active round (0 if no rework rounds yet, else max(round_no))
        max_rework = guard.conn.execute(
            "SELECT MAX(round_no) FROM opc.task_rework_round WHERE company_id = %s AND task_id = %s",
            (guard.company_id, task_id),
        ).fetchone()[0]
        rework_no: int | None = int(max_rework) if max_rework is not None else None
        round_no = rework_no or 0

        # Ensure no live Run remains for this task and determine attempt_no & optional same-round predecessor
        prev_run = guard.conn.execute(
            """
            SELECT id, attempt_no, status, round_no
            FROM opc.run
            WHERE company_id = %s AND task_id = %s
            ORDER BY attempt_no DESC
            LIMIT 1
            FOR UPDATE
            """,
            (guard.company_id, task_id),
        ).fetchone()
        if prev_run is not None and prev_run[2] not in ("LOST", "SUCCEEDED", "FAILED", "CANCELLED"):
            raise OpcError("DATA_CONFLICT", f"Existing run {prev_run[0]} is still live ({prev_run[2]})")
        next_attempt = (int(prev_run[1]) + 1) if prev_run is not None else 1

        # Transition Task READY -> ACTIVE first so run_successor trigger (if applicable) sees ACTIVE task
        new_task_ver = int(task["version"]) + 1
        guard.conn.execute(
            "UPDATE opc.task SET status = 'ACTIVE', version = %s WHERE company_id = %s AND id = %s",
            (new_task_ver, guard.company_id, task_id),
        )

        # Create Run CREATED -> ADMITTED
        run_id = uuid.uuid4()
        guard.conn.execute(
            """
            INSERT INTO opc.run
              (company_id, id, task_id, principal_id, manifest_ref, rework_no, attempt_no, status, version)
            VALUES (%s, %s, %s, %s, %s, %s, %s, 'CREATED', 0)
            """,
            (guard.company_id, run_id, task_id, principal_id, manifest_ref, rework_no, next_attempt),
        )
        guard.conn.execute(
            "UPDATE opc.run SET status = 'ADMITTED', version = 1 WHERE company_id = %s AND id = %s",
            (guard.company_id, run_id),
        )

        # If same-round re-admission after a prior run in this round, register run_successor edge
        if prev_run is not None and int(prev_run[3]) == round_no:
            guard.conn.execute(
                """
                INSERT INTO opc.run_successor
                  (company_id, task_id, round_no, lost_run_id, successor_id, evidence_ref)
                VALUES (%s, %s, %s, %s, %s, %s)
                """,
                (guard.company_id, task_id, round_no, prev_run[0], run_id, f"readmit:task:{task_id}:r{round_no}"),
            )

        # Reuse existing steps in the same round or create missing ones
        existing_steps = {
            r[0]: r[1]
            for r in guard.conn.execute(
                "SELECT logical_key, id FROM opc.step WHERE company_id = %s AND task_id = %s AND round_no = %s",
                (guard.company_id, task_id, round_no),
            ).fetchall()
        }
        step_map: dict[str, uuid.UUID] = dict(existing_steps)
        for spec in step_specs:
            lkey = spec["logical_key"]
            if lkey in step_map:
                continue
            sid = uuid.uuid4()
            prev_sid = spec.get("previous_step_id")
            prev_rno = spec.get("previous_round_no")
            guard.conn.execute(
                """
                INSERT INTO opc.step
                  (company_id, id, task_id, rework_no, previous_step_id, previous_round_no, logical_key, status, epoch, version)
                VALUES (%s, %s, %s, %s, %s, %s, %s, 'READY', 0, 0)
                """,
                (guard.company_id, sid, task_id, rework_no, prev_sid, prev_rno, lkey),
            )
            step_map[lkey] = sid

        # Wire dependencies & check acyclicity (Kahn's check)
        adj: dict[str, list[str]] = {k: [] for k in step_map}
        indeg: dict[str, int] = {k: 0 for k in step_map}
        for spec in step_specs:
            lkey = spec["logical_key"]
            for dep_key in spec.get("depends_on", []):
                if dep_key not in step_map:
                    raise OpcError("INVALID_REQUEST", f"Unknown step dependency {dep_key!r}")
                adj[dep_key].append(lkey)
                indeg[lkey] += 1
                guard.conn.execute(
                    """
                    INSERT INTO opc.step_dependency (company_id, id, step_id, depends_on)
                    VALUES (%s, %s, %s, %s)
                    ON CONFLICT (company_id, step_id, depends_on) DO NOTHING
                    """,
                    (guard.company_id, uuid.uuid4(), step_map[lkey], step_map[dep_key]),
                )
        q = [k for k, d in indeg.items() if d == 0]
        visited = 0
        while q:
            cur_k = q.pop()
            visited += 1
            for nxt in adj[cur_k]:
                indeg[nxt] -= 1
                if indeg[nxt] == 0:
                    q.append(nxt)
        if visited != len(step_map):
            raise OpcError("INVALID_REQUEST", "Step dependency graph contains a cycle")

        guard.record_audit(auth.principal_id, "run.admit", "ALLOW", f"run:{run_id}")
        guard.emit_outbox(
            "run.admitted",
            run_id,
            1,
            {"task_id": str(task_id), "run_id": str(run_id), "round_no": round_no, "attempt_no": next_attempt},
        )
        return run_id, step_map

    return run_guarded_tx(pool, auth.company_id, _tx)


def cancel_task(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    task_id: uuid.UUID,
    reason: str,
) -> dict[str, Any]:
    """Cancel a Task: CANCELLING -> fence leases/runs/steps -> CANCELLED."""
    require_permission(auth, "task.cancel")
    sm = get_state_machines()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.task WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, task_id))
            task = cur.fetchone()
        if task is None:
            raise OpcError("INVALID_REQUEST", "Task not found")
        if task["status"] == "CANCELLED":
            return {"task_id": str(task_id), "status": "CANCELLED", "version": int(task["version"])}

        if task["status"] != "CANCELLING":
            sm.validate("Task", task["status"], "CANCELLING", current_version=int(task["version"]))
            guard.conn.execute(
                "UPDATE opc.task SET status = 'CANCELLING', version = version + 1 WHERE company_id = %s AND id = %s",
                (guard.company_id, task_id),
            )

        # Fence active leases and release resource slots for this task
        fenced = guard.conn.execute(
            """
            UPDATE opc.lease
            SET active = false
            WHERE company_id = %s AND task_id = %s AND active = true
            RETURNING id
            """,
            (guard.company_id, task_id),
        ).fetchall()
        for (lid,) in fenced:
            rels = guard.conn.execute(
                """
                UPDATE opc.lease_resource
                SET released_at = clock_timestamp()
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

        # Cancel non-terminal steps & runs
        guard.conn.execute(
            """
            UPDATE opc.step
            SET status = 'CANCELLED', version = version + 1
            WHERE company_id = %s AND task_id = %s AND status NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED')
            """,
            (guard.company_id, task_id),
        )
        # Runs follow valid transition path -> CANCELLING -> CANCELLED
        live_runs = guard.conn.execute(
            """
            SELECT id, status FROM opc.run
            WHERE company_id = %s AND task_id = %s AND status NOT IN ('LOST', 'SUCCEEDED', 'FAILED', 'CANCELLED')
            """,
            (guard.company_id, task_id),
        ).fetchall()
        for rid, rstatus in live_runs:
            if rstatus != "CANCELLING":
                guard.conn.execute(
                    "UPDATE opc.run SET status = 'CANCELLING', version = version + 1 WHERE company_id = %s AND id = %s",
                    (guard.company_id, rid),
                )
            guard.conn.execute(
                "UPDATE opc.run SET status = 'CANCELLED', version = version + 1 WHERE company_id = %s AND id = %s",
                (guard.company_id, rid),
            )

        new_ver = int(task["version"]) + (2 if task["status"] != "CANCELLING" else 1)
        guard.conn.execute(
            "UPDATE opc.task SET status = 'CANCELLED', version = %s WHERE company_id = %s AND id = %s",
            (new_ver, guard.company_id, task_id),
        )
        guard.record_audit(auth.principal_id, "task.cancel", "ALLOW", f"task:{task_id}:{reason}")
        guard.emit_outbox("task.cancelled", task_id, new_ver, {"task_id": str(task_id), "reason": reason})
        return {"task_id": str(task_id), "status": "CANCELLED", "version": new_ver}

    return run_guarded_tx(pool, auth.company_id, _tx)


def submit_task_result(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    task_id: uuid.UUID,
    artifact_id: uuid.UUID,
    evidence_refs: list[str] | None = None,
    unresolved_items: list[str] | None = None,
) -> dict[str, Any]:
    """Submit delivery artifact for independent verification (ACTIVE -> VERIFYING; never skips to COMPLETED)."""
    require_permission(auth, "task.submit")
    sm = get_state_machines()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.task WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, task_id))
            task = cur.fetchone()
        if task is None:
            raise OpcError("INVALID_REQUEST", "Task not found")
        if task["status"] in ("CANCELLED", "CANCELLING", "COMPLETED", "FAILED", "STALE"):
            raise OpcError("TASK_OBSOLETE", f"Task is in non-submittable status {task['status']}", current_version=int(task["version"]))
        sm.validate("Task", task["status"], "VERIFYING", current_version=int(task["version"]))

        art = guard.conn.execute(
            "SELECT id, content_hash, task_id FROM opc.artifact_version WHERE company_id = %s AND id = %s",
            (guard.company_id, artifact_id),
        ).fetchone()
        if art is None or art[2] != task_id:
            raise OpcError("INVALID_REQUEST", "Artifact does not exist or does not belong to task")

        max_rework = guard.conn.execute(
            "SELECT COALESCE(MAX(round_no), 0) FROM opc.task_rework_round WHERE company_id = %s AND task_id = %s",
            (guard.company_id, task_id),
        ).fetchone()[0]

        sub_id = uuid.uuid4()
        guard.conn.execute(
            """
            INSERT INTO opc.task_submission
              (company_id, id, task_id, round_no, submitter_id, goal_ref, plan_ref, task_version,
               artifact_id, artifact_hash, evidence_refs, unresolved_items, status)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, 'PENDING')
            """,
            (
                guard.company_id,
                sub_id,
                task_id,
                int(max_rework),
                auth.principal_id,
                task["goal_ref"],
                task["plan_ref"],
                int(task["version"]),
                artifact_id,
                art[1],
                json.dumps(evidence_refs or []),
                json.dumps(unresolved_items or []),
            ),
        )
        new_ver = int(task["version"]) + 1
        guard.conn.execute(
            "UPDATE opc.task SET status = 'VERIFYING', version = %s WHERE company_id = %s AND id = %s",
            (new_ver, guard.company_id, task_id),
        )
        guard.record_audit(auth.principal_id, "task.submit_result", "ALLOW", f"submission:{sub_id}")
        guard.emit_outbox(
            "task.submitted",
            task_id,
            new_ver,
            {"task_id": str(task_id), "submission_id": str(sub_id), "artifact_id": str(artifact_id)},
        )
        return {"submission_id": str(sub_id), "task_status": "VERIFYING", "task_version": new_ver}

    return run_guarded_tx(pool, auth.company_id, _tx)


def accept_task_result(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    task_id: uuid.UUID,
    submission_id: uuid.UUID,
    acceptance_ref: str,
) -> dict[str, Any]:
    """Independent verifier signs off VERIFYING -> COMPLETED (M33 independence enforced)."""
    require_permission(auth, "task.verify")
    sm = get_state_machines()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.task WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, task_id))
            task = cur.fetchone()
        if task is None:
            raise OpcError("INVALID_REQUEST", "Task not found")
        sm.validate("Task", task["status"], "COMPLETED", current_version=int(task["version"]))

        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.task_contract_registry WHERE company_id = %s AND contract_ref = %s",
                (guard.company_id, task["contract_ref"]),
            )
            contract = cur.fetchone()
        if contract is None:
            raise OpcError("DATA_CONFLICT", "Task contract missing")

        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.task_submission WHERE company_id = %s AND id = %s AND task_id = %s FOR UPDATE",
                (guard.company_id, submission_id, task_id),
            )
            sub = cur.fetchone()
        if sub is None or sub["status"] != "PENDING":
            raise OpcError("DATA_CONFLICT", "Submission not found or not PENDING")

        # M33 Independence checks:
        # 1. Self-review is unconditionally forbidden
        if auth.principal_id == sub["submitter_id"]:
            raise OpcError("PERMISSION_DENIED", "Executor cannot self-accept its own submission (M33)")
        # 2. Must be the designated verifier (or human Founder for high-risk override)
        if auth.principal_id != contract["verifier_id"] and auth.kind != "human":
            raise OpcError("PERMISSION_DENIED", "Caller is not the designated independent verifier")
        # 3. Verify pinned goal/plan match current task
        if sub["goal_ref"] != task["goal_ref"] or sub["plan_ref"] != task["plan_ref"]:
            raise OpcError("TASK_OBSOLETE", "Submission goal/plan version is obsolete")

        # Verify no required unresolved UNKNOWN external actions on this task
        unresolved_actions = guard.conn.execute(
            """
            SELECT count(*) FROM opc.action_intent a
            JOIN opc.step s ON (s.company_id, s.id) = (a.company_id, a.step_id)
            WHERE a.company_id = %s AND s.task_id = %s AND a.state IN ('UNKNOWN', 'MANUAL_REVIEW', 'DISPATCH_INTENT')
            """,
            (guard.company_id, task_id),
        ).fetchone()[0]
        if unresolved_actions > 0:
            raise OpcError("EXTERNAL_STATE_UNKNOWN", "Cannot complete task with unresolved external actions")

        guard.conn.execute(
            """
            UPDATE opc.task_submission
            SET status = 'ACCEPTED', decision_ref = %s, verifier_id = %s, decided_at = clock_timestamp()
            WHERE company_id = %s AND id = %s
            """,
            (acceptance_ref, auth.principal_id, guard.company_id, submission_id),
        )
        # Transition live RUNNING run to SUCCEEDED if present
        guard.conn.execute(
            """
            UPDATE opc.run
            SET status = 'SUCCEEDED', version = version + 1
            WHERE company_id = %s AND task_id = %s AND status = 'RUNNING'
            """,
            (guard.company_id, task_id),
        )
        new_ver = int(task["version"]) + 1
        guard.conn.execute(
            """
            UPDATE opc.task
            SET status = 'COMPLETED', acceptance_ref = %s, version = %s
            WHERE company_id = %s AND id = %s
            """,
            (acceptance_ref, new_ver, guard.company_id, task_id),
        )
        guard.record_audit(auth.principal_id, "task.accept_result", "ALLOW", acceptance_ref)
        guard.emit_outbox(
            "task.completed",
            task_id,
            new_ver,
            {"task_id": str(task_id), "acceptance_ref": acceptance_ref, "submission_id": str(submission_id)},
        )
        guard.save_result_record(
            result_ref=f"task:{task_id}",
            entity_type="task",
            entity_id=str(task_id),
            owner_principal_id=task["owner_id"],
            current_version=new_ver,
            status="COMPLETED",
            payload={"task_id": str(task_id), "status": "COMPLETED", "acceptance_ref": acceptance_ref},
        )
        return {"task_id": str(task_id), "task_status": "COMPLETED", "acceptance_ref": acceptance_ref, "version": new_ver}

    return run_guarded_tx(pool, auth.company_id, _tx)


def reject_task_for_rework(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    task_id: uuid.UUID,
    submission_id: uuid.UUID,
    rejection_ref: str,
    scope_ref: str,
) -> dict[str, Any]:
    """Independent verifier rejects submission -> creates task_rework_round and transitions VERIFYING -> READY."""
    require_permission(auth, "task.verify")
    sm = get_state_machines()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.task WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, task_id))
            task = cur.fetchone()
        if task is None:
            raise OpcError("INVALID_REQUEST", "Task not found")
        sm.validate("Task", task["status"], "READY", current_version=int(task["version"]))

        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.task_contract_registry WHERE company_id = %s AND contract_ref = %s",
                (guard.company_id, task["contract_ref"]),
            )
            contract = cur.fetchone()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.task_submission WHERE company_id = %s AND id = %s AND task_id = %s FOR UPDATE",
                (guard.company_id, submission_id, task_id),
            )
            sub = cur.fetchone()
        if sub is None or sub["status"] != "PENDING":
            raise OpcError("DATA_CONFLICT", "Submission not found or already decided")
        if auth.principal_id == sub["submitter_id"]:
            raise OpcError("PERMISSION_DENIED", "Executor cannot reject/rework its own submission")

        prev_round = guard.conn.execute(
            "SELECT COALESCE(MAX(round_no), 0) FROM opc.task_rework_round WHERE company_id = %s AND task_id = %s",
            (guard.company_id, task_id),
        ).fetchone()[0]
        next_round = int(prev_round) + 1
        if contract and next_round > int(contract["max_rework_rounds"]):
            raise OpcError("DATA_CONFLICT", f"Exceeded max_rework_rounds={contract['max_rework_rounds']}")

        # Close active run from prior round cleanly so next round can admit a fresh Run
        guard.conn.execute(
            """
            UPDATE opc.run
            SET status = 'SUCCEEDED', version = version + 1
            WHERE company_id = %s AND task_id = %s AND status = 'RUNNING'
            """,
            (guard.company_id, task_id),
        )
        guard.conn.execute(
            """
            UPDATE opc.task_submission
            SET status = 'REJECTED', decision_ref = %s, verifier_id = %s, decided_at = clock_timestamp()
            WHERE company_id = %s AND id = %s
            """,
            (rejection_ref, auth.principal_id, guard.company_id, submission_id),
        )
        guard.conn.execute(
            """
            INSERT INTO opc.task_rework_round
              (company_id, task_id, round_no, submission_ref, rejected_artifact_hash, rejection_ref, scope_ref, verifier_id)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
            """,
            (
                guard.company_id,
                task_id,
                next_round,
                str(submission_id),
                sub["artifact_hash"],
                rejection_ref,
                scope_ref,
                auth.principal_id,
            ),
        )
        new_ver = int(task["version"]) + 1
        guard.conn.execute(
            "UPDATE opc.task SET status = 'READY', version = %s WHERE company_id = %s AND id = %s",
            (new_ver, guard.company_id, task_id),
        )
        guard.record_audit(auth.principal_id, "task.reject_rework", "ALLOW", rejection_ref)
        guard.emit_outbox(
            "task.rework_opened",
            task_id,
            new_ver,
            {"task_id": str(task_id), "round_no": next_round, "rejection_ref": rejection_ref, "scope_ref": scope_ref},
        )
        return {"task_id": str(task_id), "round_no": next_round, "task_status": "READY", "task_version": new_ver}

    return run_guarded_tx(pool, auth.company_id, _tx)


def amend_rework_scope(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    task_id: uuid.UUID,
    round_no: int,
    base_version: int,
    request_key: str,
    scope_ref: str,
    decision_ref: str,
    reason: str,
) -> dict[str, Any]:
    """Append an immutable scope amendment (R2: SCOPE_AND_SERVICE_ADMISSION.md)."""
    require_permission(auth, "task.admit")
    req_hash = canonical_sha256(
        {
            "task_id": str(task_id),
            "round_no": round_no,
            "base_version": base_version,
            "scope_ref": scope_ref,
            "decision_ref": decision_ref,
            "reason": reason,
        }
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        existing = guard.conn.execute(
            """
            SELECT scope_version, request_hash
            FROM opc.task_rework_scope_change
            WHERE company_id = %s AND task_id = %s AND round_no = %s AND request_key = %s
            """,
            (guard.company_id, task_id, round_no, request_key),
        ).fetchone()
        if existing is not None:
            if existing[1] != req_hash:
                raise OpcError("DATA_CONFLICT", "Rework scope amendment key reused with different payload")
            return {"task_id": str(task_id), "round_no": round_no, "scope_version": int(existing[0])}

        scope_version = base_version + 1
        try:
            guard.conn.execute(
                """
                INSERT INTO opc.task_rework_scope_change
                  (company_id, task_id, round_no, base_version, scope_version, request_key, request_hash,
                   scope_ref, decision_ref, reason, approver_id)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    guard.company_id,
                    task_id,
                    round_no,
                    base_version,
                    scope_version,
                    request_key,
                    req_hash,
                    scope_ref,
                    decision_ref,
                    reason,
                    auth.principal_id,
                ),
            )
        except Exception as exc:
            raise OpcError("DATA_CONFLICT", f"Scope amendment conflict: {exc}") from exc

        guard.record_audit(auth.principal_id, "rework.amend_scope", "ALLOW", decision_ref)
        guard.emit_outbox(
            "rework.scope_amended",
            task_id,
            scope_version,
            {"task_id": str(task_id), "round_no": round_no, "scope_version": scope_version, "scope_ref": scope_ref},
        )
        return {"task_id": str(task_id), "round_no": round_no, "scope_version": scope_version}

    return run_guarded_tx(pool, auth.company_id, _tx)
