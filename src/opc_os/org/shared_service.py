"""S1 & S2 Cross-Root Shared Service Admission, Subscriptions & Last-Consumer Sealing (SCOPE_AND_SERVICE_ADMISSION.md)."""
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


def match_or_create_shared_service(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    requesting_task_id: uuid.UUID,
    request_key: str,
    work_manifest: dict[str, Any],
    service_owner_id: uuid.UUID,
    binding_ref: str,
) -> dict[str, Any]:
    """S2 service.match_or_create: atomic match on server-computed work_hash or create independent service root + first subscription."""
    require_permission(auth, "org.route")
    required_keys = {"format_version", "service_id", "service_version", "sources", "params", "purpose", "region", "funding_policy_class"}
    missing = required_keys - set(work_manifest.keys())
    if missing:
        raise OpcError("INVALID_REQUEST", f"work_manifest missing required identity fields: {sorted(missing)}")

    work_hash = canonical_sha256(work_manifest)
    req_hash = canonical_sha256(
        {
            "requesting_task_id": str(requesting_task_id),
            "work_hash": work_hash,
            "work_manifest": work_manifest,
            "binding_ref": binding_ref,
        }
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()

        # 1. Request-level dedup on (company_id, requesting_task_id, request_key)
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT * FROM opc.shared_service_subscription
                WHERE company_id = %s AND requesting_task_id = %s AND request_key = %s
                FOR UPDATE
                """,
                (guard.company_id, requesting_task_id, request_key),
            )
            existing_sub = cur.fetchone()
        if existing_sub is not None:
            if existing_sub["request_hash"] != req_hash:
                raise OpcError("DATA_CONFLICT", f"Subscription request_key {request_key!r} reused with different payload")
            return {
                "service_task_id": str(existing_sub["service_task_id"]),
                "work_hash": work_hash,
                "subscription_state": existing_sub["subscription_state"],
                "created_new_work": False,
            }

        # 2. Match existing JOINABLE work instance by (company_id, work_hash) AND verify exact manifest equality!
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT service_task_id, work_manifest, admission_state
                FROM opc.shared_service_work
                WHERE company_id = %s AND work_hash = %s AND admission_state = 'JOINABLE'
                FOR UPDATE
                """,
                (guard.company_id, work_hash),
            )
            joinable = cur.fetchone()

        created_new = False
        if joinable is not None and canonical_sha256(joinable["work_manifest"]) == work_hash:
            service_task_id: uuid.UUID = joinable["service_task_id"]
        else:
            # Create independent service root task + JOINABLE shared_service_work in the SAME transaction (zero orphan roots!)
            service_task_id = uuid.uuid4()
            deadline = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)
            guard.conn.execute(
                """
                INSERT INTO opc.task
                  (company_id, id, root_id, parent_id, owner_id, contract_ref, goal_ref, plan_ref, status, version, deadline)
                VALUES (%s, %s, %s, NULL, %s, %s, %s, %s, 'READY', 0, %s)
                """,
                (
                    guard.company_id,
                    service_task_id,
                    service_task_id,
                    service_owner_id,
                    f"shared-svc:{work_manifest['service_id']}@{work_manifest['service_version']}",
                    f"goal:shared:{work_hash[:12]}",
                    f"plan:shared:{work_hash[:12]}",
                    deadline,
                ),
            )
            guard.conn.execute(
                """
                INSERT INTO opc.shared_service_work
                  (company_id, service_task_id, work_hash, work_manifest, admission_state)
                VALUES (%s, %s, %s, %s::jsonb, 'JOINABLE')
                """,
                (guard.company_id, service_task_id, work_hash, json.dumps(work_manifest)),
            )
            created_new = True
            guard.emit_outbox(
                "shared_service.started",
                service_task_id,
                0,
                {"service_task_id": str(service_task_id), "work_hash": work_hash, "service_id": work_manifest["service_id"]},
            )

        # 3. Register subscriber (trigger protect_service_subscription enforces JOINABLE!)
        guard.conn.execute(
            """
            INSERT INTO opc.shared_service_subscription
              (company_id, requesting_task_id, request_key, request_hash, service_task_id, binding_ref, subscription_state, version)
            VALUES (%s, %s, %s, %s, %s, %s, 'ACTIVE', 0)
            """,
            (guard.company_id, requesting_task_id, request_key, req_hash, service_task_id, binding_ref),
        )
        guard.record_audit(
            auth.principal_id,
            "shared_service.subscribe",
            "ALLOW",
            f"svc_root:{service_task_id}:req_task:{requesting_task_id}:new={created_new}",
        )
        guard.emit_outbox(
            "shared_service.subscribed",
            service_task_id,
            0,
            {"service_task_id": str(service_task_id), "requesting_task_id": str(requesting_task_id), "request_key": request_key},
        )
        return {
            "service_task_id": str(service_task_id),
            "work_hash": work_hash,
            "subscription_state": "ACTIVE",
            "created_new_work": created_new,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def cancel_shared_subscription(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    requesting_task_id: uuid.UUID,
    request_key: str,
    reason: str = "consumer exited",
) -> dict[str, Any]:
    """S1 unsubscribe: cancel one consumer without killing active siblings; seal work when last consumer exits."""
    require_permission(auth, "org.route")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT * FROM opc.shared_service_subscription
                WHERE company_id = %s AND requesting_task_id = %s AND request_key = %s
                FOR UPDATE
                """,
                (guard.company_id, requesting_task_id, request_key),
            )
            sub = cur.fetchone()
        if sub is None:
            raise OpcError("INVALID_REQUEST", "Shared service subscription not found")

        svc_task_id: uuid.UUID = sub["service_task_id"]
        if sub["subscription_state"] != "CANCELLED":
            guard.conn.execute(
                """
                UPDATE opc.shared_service_subscription
                SET subscription_state = 'CANCELLED', version = version + 1
                WHERE company_id = %s AND requesting_task_id = %s AND request_key = %s
                """,
                (guard.company_id, requesting_task_id, request_key),
            )

        remaining = int(
            guard.conn.execute(
                """
                SELECT count(*) FROM opc.shared_service_subscription
                WHERE company_id = %s AND service_task_id = %s AND subscription_state = 'ACTIVE'
                """,
                (guard.company_id, svc_task_id),
            ).fetchone()[0]
        )

        # Seal work generation once last active subscriber exits (never revives!)
        if remaining == 0:
            guard.conn.execute(
                """
                UPDATE opc.shared_service_work
                SET admission_state = 'SEALED'
                WHERE company_id = %s AND service_task_id = %s AND admission_state = 'JOINABLE'
                """,
                (guard.company_id, svc_task_id),
            )

        work_state = guard.conn.execute(
            "SELECT admission_state FROM opc.shared_service_work WHERE company_id = %s AND service_task_id = %s",
            (guard.company_id, svc_task_id),
        ).fetchone()[0]

        guard.record_audit(
            auth.principal_id,
            "shared_service.unsubscribe",
            "ALLOW",
            f"svc_root:{svc_task_id}:remaining={remaining}:{reason}",
        )
        guard.emit_outbox(
            "shared_service.unsubscribed",
            svc_task_id,
            int(sub["version"]) + 1,
            {
                "service_task_id": str(svc_task_id),
                "requesting_task_id": str(requesting_task_id),
                "remaining_active_subscribers": remaining,
                "work_admission_state": work_state,
            },
        )
        return {
            "service_task_id": str(svc_task_id),
            "subscription_state": "CANCELLED",
            "remaining_active_subscribers": remaining,
            "work_admission_state": work_state,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)
