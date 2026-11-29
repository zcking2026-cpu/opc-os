"""Minimal MCP Gateway enforcing MCP_TOOL_CONTRACT.json schemas, quarantine, permissions, and audit (M15 / PK07)."""
from __future__ import annotations

import datetime
import json
import pathlib
import uuid
from typing import Any

import jsonschema

from opc_os.artifacts.registry import register_artifact
from opc_os.artifacts.staging import StagingStore
from opc_os.auth.service import AuthContext, assert_company_match, require_permission
from opc_os.config import REPO_ROOT
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.kernel.tasks import create_task


def register_capability(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    capability_ref: str,
    version: str,
    kind: str,
    status: str = "ACTIVE",
    input_schema: dict[str, Any] | None = None,
    output_schema: dict[str, Any] | None = None,
    metadata: dict[str, Any] | None = None,
) -> None:
    require_permission(auth, "capability.admin")

    def _tx(guard: CompanyGuard) -> None:
        guard.conn.execute(
            """
            INSERT INTO opc.capability_registry
              (company_id, capability_ref, version, kind, status, input_schema, output_schema, metadata)
            VALUES (%s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s::jsonb)
            ON CONFLICT (company_id, capability_ref, version)
            DO UPDATE SET status = EXCLUDED.status, updated_at = clock_timestamp()
            """,
            (
                guard.company_id,
                capability_ref,
                version,
                kind,
                status,
                json.dumps(input_schema or {}),
                json.dumps(output_schema or {}),
                json.dumps(metadata or {}),
            ),
        )
        guard.record_audit(auth.principal_id, "capability.register", "ALLOW", f"{capability_ref}@{version}:{status}")

    run_guarded_tx(pool, auth.company_id, _tx)


def quarantine_capability(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    capability_ref: str,
    version: str,
    reason: str,
) -> None:
    require_permission(auth, "capability.admin")

    def _tx(guard: CompanyGuard) -> None:
        guard.conn.execute(
            """
            UPDATE opc.capability_registry
            SET status = 'QUARANTINED', updated_at = clock_timestamp()
            WHERE company_id = %s AND capability_ref = %s AND version = %s
            """,
            (guard.company_id, capability_ref, version),
        )
        guard.record_audit(auth.principal_id, "capability.quarantine", "ALLOW", f"{capability_ref}@{version}:{reason}")

    run_guarded_tx(pool, auth.company_id, _tx)


class McpGateway:
    """Schema-validated, permission-checked MCP Gateway implementing built-in M1 MCP_TOOL_CONTRACT tools."""

    def __init__(
        self,
        pool: DbPoolManager,
        staging_store: StagingStore,
        contract_path: pathlib.Path | None = None,
    ) -> None:
        self.pool = pool
        self.staging_store = staging_store
        cpath = contract_path or (REPO_ROOT / "docs" / "spec-v1.3.2" / "engineering" / "MCP_TOOL_CONTRACT.json")
        raw = json.loads(cpath.read_text(encoding="utf-8"))
        self._tool_contracts: dict[str, dict[str, Any]] = {t["name"]: t for t in raw["tools"]}

    def list_tools(self) -> list[dict[str, Any]]:
        return list(self._tool_contracts.values())

    def invoke_tool(
        self,
        auth: AuthContext,
        *,
        tool_name: str,
        arguments: dict[str, Any],
    ) -> dict[str, Any]:
        contract = self._tool_contracts.get(tool_name)
        if contract is None:
            raise OpcError("TOOL_UNAVAILABLE", f"MCP tool {tool_name!r} is not registered")

        # Check capability_registry quarantine status if registered
        with self.pool.tenant_transaction(auth.company_id) as conn:
            q_row = conn.execute(
                """
                SELECT status FROM opc.capability_registry
                WHERE company_id = %s AND capability_ref = %s
                ORDER BY updated_at DESC LIMIT 1
                """,
                (auth.company_id, tool_name),
            ).fetchone()
            if q_row is not None and q_row[0] == "QUARANTINED":
                raise OpcError("SECURITY_VIOLATION", f"MCP tool {tool_name!r} is quarantined")

        # Validate input against exact JSON Schema from MCP_TOOL_CONTRACT.json
        try:
            jsonschema.validate(instance=arguments, schema=contract["inputSchema"])
        except jsonschema.ValidationError as exc:
            raise OpcError("INVALID_REQUEST", f"MCP input schema violation: {exc.message}") from exc

        assert_company_match(auth, arguments.get("company_id"))

        if tool_name == "opc_task_create":
            deadline = datetime.datetime.fromisoformat(arguments["deadline"].replace("Z", "+00:00"))
            raw_out = create_task(
                self.pool,
                auth,
                request_id=uuid.UUID(arguments["request_id"]),
                idempotency_key=arguments["idempotency_key"],
                expected_version=int(arguments["expected_version"]),
                task_id=uuid.UUID(arguments["task_id"]),
                root_id=uuid.UUID(arguments["root_id"]),
                parent_id=uuid.UUID(arguments["parent_id"]) if arguments["parent_id"] else None,
                owner_id=uuid.UUID(arguments["owner_id"]),
                contract_ref=arguments["contract_ref"],
                goal_ref=arguments["goal_ref"],
                plan_ref=arguments["plan_ref"],
                deadline=deadline,
            )
            out = {
                "correlation_id": raw_out["correlation_id"],
                "result_ref": raw_out["result_ref"],
                "current_version": raw_out["current_version"],
                "status": raw_out["status"],
            }
        elif tool_name == "opc_artifact_register":
            raw_out = register_artifact(
                self.pool,
                auth,
                request_id=uuid.UUID(arguments["request_id"]),
                idempotency_key=arguments["idempotency_key"],
                expected_version=int(arguments["expected_version"]),
                task_id=uuid.UUID(arguments["task_id"]),
                logical_id=uuid.UUID(arguments["logical_id"]),
                content_hash=arguments["content_hash"],
                storage_ref=arguments["storage_ref"],
                rights_ref=arguments["rights_ref"],
                classification=arguments["classification"],
                staging_store=self.staging_store,
            )
            out = {
                "correlation_id": raw_out["correlation_id"],
                "result_ref": raw_out["result_ref"],
                "current_version": raw_out["current_version"],
                "status": raw_out["status"],
            }
        else:
            raise OpcError("TOOL_UNAVAILABLE", f"No handler wired for MCP tool {tool_name!r}")

        # Validate output strictly against outputSchema
        try:
            jsonschema.validate(instance=out, schema=contract["outputSchema"])
        except jsonschema.ValidationError as exc:
            raise OpcError("INVALID_OUTPUT", f"MCP output schema violation: {exc.message}") from exc
        return out
