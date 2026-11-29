"""Service Catalog registration, LCA Cross-Org REQUEST routing, and 11-type Task Messages (M03 / M04 / G17-01..04)."""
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


def register_service(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    service_id: str,
    version: str,
    owner_org_id: uuid.UUID,
    owner_principal_id: uuid.UUID,
    input_schema: dict[str, Any] | None = None,
    output_schema: dict[str, Any] | None = None,
    required_grants: list[str] | None = None,
    data_return_scope: str = "requester_scope",
    cost_model: dict[str, Any] | None = None,
    sla_seconds: int = 3600,
    acceptance_ref: str = "acceptance:service:v1",
) -> dict[str, Any]:
    """Register an active ServiceDescriptor in the organization Service Catalog."""
    require_permission(auth, "service.register")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        guard.conn.execute(
            """
            INSERT INTO opc.service_descriptor
              (company_id, service_id, version, owner_org_id, owner_principal_id,
               input_schema, output_schema, required_grants, data_return_scope,
               cost_model, sla_seconds, acceptance_ref, status)
            VALUES (%s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s::jsonb, %s, %s::jsonb, %s, %s, 'ACTIVE')
            ON CONFLICT (company_id, service_id, version)
            DO UPDATE SET status = 'ACTIVE', owner_org_id = EXCLUDED.owner_org_id, owner_principal_id = EXCLUDED.owner_principal_id
            """,
            (
                guard.company_id,
                service_id.strip(),
                version.strip(),
                owner_org_id,
                owner_principal_id,
                json.dumps(input_schema or {}),
                json.dumps(output_schema or {}),
                json.dumps(required_grants or []),
                data_return_scope,
                json.dumps(cost_model or {}),
                sla_seconds,
                acceptance_ref,
            ),
        )
        guard.record_audit(auth.principal_id, "service.register", "ALLOW", f"svc:{service_id}@{version}")
        return {
            "service_id": service_id,
            "version": version,
            "owner_org_id": str(owner_org_id),
            "owner_principal_id": str(owner_principal_id),
            "status": "ACTIVE",
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def record_task_message_in_guard(
    guard: CompanyGuard,
    *,
    message_type: str,
    task_id: uuid.UUID,
    sender_id: uuid.UUID,
    recipient_id: uuid.UUID,
    idem_key: str,
    payload: dict[str, Any],
) -> uuid.UUID:
    msg_id = uuid.uuid4()
    guard.conn.execute(
        """
        INSERT INTO opc.task_message
          (company_id, id, message_type, task_id, sender_id, recipient_id, idem_key, payload)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s::jsonb)
        ON CONFLICT (company_id, sender_id, message_type, idem_key) DO NOTHING
        """,
        (guard.company_id, msg_id, message_type, task_id, sender_id, recipient_id, idem_key, json.dumps(payload)),
    )
    return msg_id


def route_org_request(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    requesting_task_id: uuid.UUID,
    request_key: str,
    source_org_id: uuid.UUID,
    target_service_id: str,
    dependency_kind: str,
    return_to_principal_id: uuid.UUID,
    payload: dict[str, Any] | None = None,
    max_hops: int = 8,
) -> dict[str, Any]:
    """Route a cross-org REQUEST via Lowest Common Ancestor (LCA) enforcing G17-01..G17-04."""
    from opc_os.org.tree import compute_lca

    require_permission(auth, "org.route")
    if dependency_kind not in ("REQUIRED", "OPTIONAL"):
        raise OpcError("INVALID_REQUEST", f"Invalid dependency_kind: {dependency_kind}")

    req_hash = canonical_sha256(
        {
            "requesting_task_id": str(requesting_task_id),
            "source_org_id": str(source_org_id),
            "target_service_id": target_service_id,
            "dependency_kind": dependency_kind,
            "return_to_principal_id": str(return_to_principal_id),
            "payload": payload or {},
        }
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()

        # Idempotent dedup by (company_id, requesting_task_id, request_key)
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT * FROM opc.org_request
                WHERE company_id = %s AND requesting_task_id = %s AND request_key = %s
                FOR UPDATE
                """,
                (guard.company_id, requesting_task_id, request_key),
            )
            existing = cur.fetchone()
        if existing is not None:
            if existing["request_hash"] != req_hash:
                raise OpcError("DATA_CONFLICT", f"org_request {request_key!r} reused with different payload")
            parent_status = guard.conn.execute(
                "SELECT status FROM opc.task WHERE company_id = %s AND id = %s",
                (guard.company_id, requesting_task_id),
            ).fetchone()[0]
            return {
                "request_id": str(existing["id"]),
                "status": existing["status"],
                "lca_org_id": str(existing["lca_org_id"]) if existing["lca_org_id"] else None,
                "provider_org_id": str(existing["provider_org_id"]) if existing["provider_org_id"] else None,
                "service_task_id": str(existing["service_task_id"]) if existing["service_task_id"] else None,
                "return_to_principal_id": str(existing["return_to_principal_id"]),
                "hop_count": int(existing["hop_count"]),
                "route_path": existing["route_path"],
                "parent_status": parent_status,
                "failure_reason": existing["failure_reason"],
            }

        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.task WHERE company_id = %s AND id = %s FOR UPDATE",
                (guard.company_id, requesting_task_id),
            )
            parent_task = cur.fetchone()
        if parent_task is None:
            raise OpcError("INVALID_REQUEST", "Requesting task not found")

        org_ver_row = guard.conn.execute(
            "SELECT version FROM opc.organization WHERE company_id = %s AND id = %s",
            (guard.company_id, source_org_id),
        ).fetchone()
        if org_ver_row is None:
            raise OpcError("INVALID_REQUEST", "Source organization not found")
        org_ver = int(org_ver_row[0])

        # Lookup active service descriptor
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT * FROM opc.service_descriptor
                WHERE company_id = %s AND service_id = %s AND status = 'ACTIVE'
                ORDER BY created_at DESC
                LIMIT 1
                """,
                (guard.company_id, target_service_id),
            )
            svc = cur.fetchone()

        req_id = uuid.uuid4()

        # Case A: Service NOT found in catalog (G17-02, G17-03, G17-04)
        if svc is None:
            reason = f"service_not_found:{target_service_id}"
            guard.conn.execute(
                """
                INSERT INTO opc.org_request
                  (company_id, id, requesting_task_id, request_key, request_hash, source_org_id,
                   target_service_id, dependency_kind, lca_org_id, provider_org_id, service_task_id,
                   return_to_principal_id, org_version, route_version, route_path, hop_count, max_hops,
                   status, failure_reason)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, NULL, NULL, NULL, %s, %s, 1, '[]'::jsonb, 0, %s, 'MISSING_SERVICE', %s)
                """,
                (
                    guard.company_id,
                    req_id,
                    requesting_task_id,
                    request_key,
                    req_hash,
                    source_org_id,
                    target_service_id,
                    dependency_kind,
                    return_to_principal_id,
                    org_ver,
                    max_hops,
                    reason,
                ),
            )
            record_task_message_in_guard(
                guard,
                message_type="EVENT",
                task_id=requesting_task_id,
                sender_id=auth.principal_id,
                recipient_id=return_to_principal_id,
                idem_key=f"missing:{request_key}",
                payload={"request_id": str(req_id), "reason": reason, "dependency_kind": dependency_kind},
            )

            new_parent_status = parent_task["status"]
            # G17-02: Only REQUIRED missing service on currently ACTIVE parent triggers ACTIVE -> BLOCKED (preserving owner!)
            # G17-03: OPTIONAL keeps ACTIVE
            # G17-04: READY stays READY (run.admit blocks on unmet REQUIRED); CANCELLED/terminal never mutates!
            if dependency_kind == "REQUIRED" and parent_task["status"] == "ACTIVE":
                new_ver = int(parent_task["version"]) + 1
                guard.conn.execute(
                    "UPDATE opc.task SET status = 'BLOCKED', version = %s WHERE company_id = %s AND id = %s",
                    (new_ver, guard.company_id, requesting_task_id),
                )
                new_parent_status = "BLOCKED"
                guard.emit_outbox(
                    "task.blocked_missing_service",
                    requesting_task_id,
                    new_ver,
                    {"request_id": str(req_id), "service_id": target_service_id, "reason": reason},
                )
            else:
                guard.emit_outbox(
                    "org.request.missing_service",
                    req_id,
                    0,
                    {
                        "request_id": str(req_id),
                        "requesting_task_id": str(requesting_task_id),
                        "service_id": target_service_id,
                        "dependency_kind": dependency_kind,
                        "parent_status": new_parent_status,
                    },
                )

            guard.record_audit(auth.principal_id, "org.request.missing", "DENY", f"req:{req_id}:{reason}")
            return {
                "request_id": str(req_id),
                "status": "MISSING_SERVICE",
                "lca_org_id": None,
                "provider_org_id": None,
                "service_task_id": None,
                "return_to_principal_id": str(return_to_principal_id),
                "hop_count": 0,
                "route_path": [],
                "parent_status": new_parent_status,
                "failure_reason": reason,
            }

        # Case B: Parent task is terminal/cancelled -> reject without creating phantom service task! (G17-04)
        if parent_task["status"] in ("CANCELLED", "CANCELLING", "COMPLETED", "FAILED", "STALE"):
            raise OpcError("TASK_OBSOLETE", f"Cannot dispatch org request from task in status {parent_task['status']}")

        # Case C: Compute exact LCA route and check hop_count <= max_hops (G17-01)
        provider_org_id: uuid.UUID = svc["owner_org_id"]
        lca_org_id, path_uuids = compute_lca(guard.conn, guard.company_id, source_org_id, provider_org_id)
        hop_count = max(0, len(path_uuids) - 1)
        if hop_count > max_hops:
            raise OpcError("DATA_CONFLICT", f"LCA route hop_count={hop_count} exceeds max_hops={max_hops}")
        route_path = [str(u) for u in path_uuids]

        # Create bounded service sub-task under provider_org preserving root_id & return_to
        service_task_id = uuid.uuid4()
        svc_contract = f"svc-contract:{service_task_id}"
        guard.conn.execute(
            """
            INSERT INTO opc.task_contract_registry
              (company_id, contract_ref, goal_ref, plan_ref, verifier_id, acceptance_criteria)
            VALUES (%s, %s, %s, %s, %s, %s::jsonb)
            """,
            (
                guard.company_id,
                svc_contract,
                parent_task["goal_ref"],
                parent_task["plan_ref"],
                return_to_principal_id,  # Requester's authorized verifier accepts service result!
                json.dumps({"service_id": target_service_id, "acceptance_ref": svc["acceptance_ref"]}),
            ),
        )
        guard.conn.execute(
            """
            INSERT INTO opc.task
              (company_id, id, root_id, parent_id, owner_id, contract_ref, goal_ref, plan_ref, status, version, deadline)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, 'READY', 0, %s)
            """,
            (
                guard.company_id,
                service_task_id,
                parent_task["root_id"],
                requesting_task_id,
                svc["owner_principal_id"],
                svc_contract,
                parent_task["goal_ref"],
                parent_task["plan_ref"],
                parent_task["deadline"],
            ),
        )
        guard.conn.execute(
            """
            INSERT INTO opc.org_request
              (company_id, id, requesting_task_id, request_key, request_hash, source_org_id,
               target_service_id, dependency_kind, lca_org_id, provider_org_id, service_task_id,
               return_to_principal_id, org_version, route_version, route_path, hop_count, max_hops, status)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 1, %s::jsonb, %s, %s, 'DISPATCHED')
            """,
            (
                guard.company_id,
                req_id,
                requesting_task_id,
                request_key,
                req_hash,
                source_org_id,
                target_service_id,
                dependency_kind,
                lca_org_id,
                provider_org_id,
                service_task_id,
                return_to_principal_id,
                org_ver,
                json.dumps(route_path),
                hop_count,
                max_hops,
            ),
        )
        record_task_message_in_guard(
            guard,
            message_type="REQUEST",
            task_id=service_task_id,
            sender_id=auth.principal_id,
            recipient_id=svc["owner_principal_id"],
            idem_key=f"request:{request_key}",
            payload={
                "request_id": str(req_id),
                "source_org_id": str(source_org_id),
                "lca_org_id": str(lca_org_id),
                "provider_org_id": str(provider_org_id),
                "return_to_principal_id": str(return_to_principal_id),
                "route_path": route_path,
                "body": payload or {},
            },
        )
        guard.record_audit(auth.principal_id, "org.request.dispatch", "ALLOW", f"req:{req_id}->svc_task:{service_task_id}")
        guard.emit_outbox(
            "org.request.dispatched",
            req_id,
            0,
            {
                "request_id": str(req_id),
                "lca_org_id": str(lca_org_id),
                "provider_org_id": str(provider_org_id),
                "service_task_id": str(service_task_id),
                "hop_count": hop_count,
            },
        )
        return {
            "request_id": str(req_id),
            "status": "DISPATCHED",
            "lca_org_id": str(lca_org_id),
            "provider_org_id": str(provider_org_id),
            "service_task_id": str(service_task_id),
            "return_to_principal_id": str(return_to_principal_id),
            "hop_count": hop_count,
            "route_path": route_path,
            "parent_status": parent_task["status"],
            "failure_reason": None,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)
