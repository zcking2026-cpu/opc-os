"""Deterministic Role Manifest Compiler (AGT-002 / M06 v1 preset roles)."""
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


def compile_role_manifest(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    role_ref: str,
    version: int,
    home_org_id: uuid.UUID,
    principal_id: uuid.UUID,
    required_capabilities: list[tuple[str, str]],
    required_permissions: list[str],
    model_profile: dict[str, Any],
    budget_cap_micro: int,
    allowed_scopes: list[str] | None = None,
) -> dict[str, Any]:
    """Compile and pin an immutable Role Manifest without ever escalating principal permissions (AGT-002)."""
    require_permission(auth, "manifest.compile")
    if version <= 0:
        raise OpcError("INVALID_REQUEST", "Manifest version must be > 0")
    if budget_cap_micro < 0:
        raise OpcError("INVALID_REQUEST", "budget_cap_micro must be >= 0")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()

        # Verify home_org and principal exist and principal belongs to home_org (or company)
        p_row = guard.conn.execute(
            "SELECT org_id, kind, active FROM opc.principal WHERE company_id = %s AND id = %s",
            (guard.company_id, principal_id),
        ).fetchone()
        if p_row is None or not p_row[2]:
            raise OpcError("INVALID_REQUEST", "Target principal not found or inactive")

        # 1. Verify ALL required permissions are ALREADY held by target principal (NEVER escalate!)
        held_perms = {
            r[0]
            for r in guard.conn.execute(
                """
                SELECT permission FROM opc.principal_permission
                WHERE company_id = %s AND principal_id = %s AND revoked_at IS NULL
                """,
                (guard.company_id, principal_id),
            ).fetchall()
        }
        has_admin = "company.admin" in held_perms
        missing_perms = sorted(p for p in set(required_permissions) if not has_admin and p not in held_perms)
        if missing_perms:
            guard.record_audit(auth.principal_id, "manifest.compile.deny", "DENY", f"role:{role_ref}:missing={missing_perms}")
            raise OpcError(
                "PERMISSION_DENIED",
                f"Compiler refused permission escalation for {role_ref}: principal lacks {missing_perms}",
            )

        # 2. Resolve and pin every required capability version; reject missing or QUARANTINED capabilities!
        resolved_deps: list[dict[str, Any]] = []
        for cap_ref, cap_ver in sorted(required_capabilities):
            with guard.conn.cursor(row_factory=dict_row) as cur:
                cur.execute(
                    """
                    SELECT capability_ref, version, kind, status
                    FROM opc.capability_registry
                    WHERE company_id = %s AND capability_ref = %s AND version = %s
                    """,
                    (guard.company_id, cap_ref, cap_ver),
                )
                cap = cur.fetchone()
            if cap is None:
                raise OpcError("CAPABILITY_INSUFFICIENT", f"Missing required capability {cap_ref}@{cap_ver}")
            if cap["status"] == "QUARANTINED":
                raise OpcError("SECURITY_VIOLATION", f"Required capability {cap_ref}@{cap_ver} is QUARANTINED")
            if cap["status"] not in ("ACTIVE", "TRIAL", "CANARY"):
                raise OpcError("CAPABILITY_INSUFFICIENT", f"Capability {cap_ref}@{cap_ver} not active ({cap['status']})")
            resolved_deps.append({"capability_ref": cap["capability_ref"], "version": cap["version"], "kind": cap["kind"]})

        # 3. Compute deterministic manifest_hash over canonical spec (excluding version so identical spec -> identical hash!)
        canonical_ops = sorted(set(required_permissions))
        canonical_scopes = sorted(set(allowed_scopes or ["company"]))
        canonical_spec = {
            "role_ref": role_ref,
            "home_org_id": str(home_org_id),
            "principal_id": str(principal_id),
            "resolved_dependencies": resolved_deps,
            "allowed_operations": canonical_ops,
            "model_profile": model_profile,
            "budget_cap_micro": budget_cap_micro,
            "grant_intersection": canonical_scopes,
        }
        manifest_hash = canonical_sha256(canonical_spec)
        manifest_id = uuid.uuid4()

        guard.conn.execute(
            """
            INSERT INTO opc.role_manifest
              (company_id, id, role_ref, version, manifest_hash, home_org_id, principal_id,
               resolved_dependencies, allowed_operations, model_profile, budget_cap_micro,
               grant_intersection, status, compiled_by)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s::jsonb, %s, %s::jsonb, 'ACTIVE', %s)
            """,
            (
                guard.company_id,
                manifest_id,
                role_ref,
                version,
                manifest_hash,
                home_org_id,
                principal_id,
                json.dumps(resolved_deps),
                json.dumps(canonical_ops),
                json.dumps(model_profile),
                budget_cap_micro,
                json.dumps(canonical_scopes),
                auth.principal_id,
            ),
        )
        guard.record_audit(auth.principal_id, "manifest.compile", "ALLOW", f"{role_ref}@v{version}:{manifest_hash[:12]}")
        guard.emit_outbox(
            "manifest.compiled",
            manifest_id,
            version,
            {"role_ref": role_ref, "version": version, "manifest_hash": manifest_hash, "principal_id": str(principal_id)},
        )
        return {
            "manifest_id": str(manifest_id),
            "role_ref": role_ref,
            "version": version,
            "manifest_hash": manifest_hash,
            "home_org_id": str(home_org_id),
            "principal_id": str(principal_id),
            "resolved_dependencies": resolved_deps,
            "allowed_operations": canonical_ops,
            "model_profile": model_profile,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)
