"""Recursive organization tree, acyclic reparenting, LCA computation, and v1.3 preset 3-org installer (M03 / M33)."""
from __future__ import annotations

import uuid
from typing import Any

import psycopg
from psycopg.rows import dict_row

from opc_os.auth.bootstrap import create_principal_with_token
from opc_os.auth.service import AuthContext, require_permission
from opc_os.config import get_settings
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.gateways.mcp_gateway import register_capability
from opc_os.org.compiler import compile_role_manifest
from opc_os.org.routing import register_service


def create_organization(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    name: str,
    org_code: str,
    parent_id: uuid.UUID,
    owner_principal_id: uuid.UUID,
    mandate: str,
    policy_ref: str = "policy:default:v1",
    budget_ref: str | None = None,
) -> uuid.UUID:
    """Create a child organization node in the company's acyclic tree."""
    require_permission(auth, "org.admin")
    org_id = uuid.uuid4()

    def _tx(guard: CompanyGuard) -> uuid.UUID:
        guard.require_not_stopped()
        parent = guard.conn.execute(
            "SELECT id FROM opc.organization WHERE company_id = %s AND id = %s FOR UPDATE",
            (guard.company_id, parent_id),
        ).fetchone()
        if parent is None:
            raise OpcError("INVALID_REQUEST", f"Parent organization {parent_id} not found")

        guard.conn.execute(
            "INSERT INTO opc.organization (company_id, id, parent_id, name, version) VALUES (%s, %s, %s, %s, 0)",
            (guard.company_id, org_id, parent_id, name.strip()),
        )
        guard.conn.execute(
            """
            INSERT INTO opc.org_metadata
              (company_id, org_id, org_code, owner_principal_id, mandate, policy_ref, budget_ref, status)
            VALUES (%s, %s, %s, %s, %s, %s, %s, 'ACTIVE')
            """,
            (guard.company_id, org_id, org_code.strip(), owner_principal_id, mandate.strip(), policy_ref, budget_ref),
        )
        guard.record_audit(auth.principal_id, "org.create", "ALLOW", f"org:{org_code}:{org_id}")
        guard.emit_outbox(
            "org.created",
            org_id,
            0,
            {"org_id": str(org_id), "org_code": org_code, "parent_id": str(parent_id), "name": name},
        )
        return org_id

    return run_guarded_tx(pool, auth.company_id, _tx)


def reparent_organization(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    org_id: uuid.UUID,
    new_parent_id: uuid.UUID,
    expected_version: int,
) -> dict[str, Any]:
    """Move an organization node under new_parent_id after locking paths and proving acyclicity."""
    require_permission(auth, "org.admin")
    if org_id == new_parent_id:
        raise OpcError("DATA_CONFLICT", "Organization cannot be its own parent")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        row = guard.conn.execute(
            "SELECT parent_id, version FROM opc.organization WHERE company_id = %s AND id = %s FOR UPDATE",
            (guard.company_id, org_id),
        ).fetchone()
        if row is None:
            raise OpcError("INVALID_REQUEST", "Organization not found")
        if row[0] is None:
            raise OpcError("DATA_CONFLICT", "Root organization cannot be reparented")
        if int(row[1]) != expected_version:
            raise OpcError("DATA_CONFLICT", "Organization version mismatch", current_version=int(row[1]))

        # Walk ancestors from new_parent_id to root: if org_id appears -> CYCLE -> reject!
        cur_id: uuid.UUID | None = new_parent_id
        visited: set[uuid.UUID] = set()
        while cur_id is not None:
            if cur_id == org_id:
                raise OpcError("DATA_CONFLICT", "Reparenting would create a cycle in organization tree")
            if cur_id in visited:
                raise OpcError("DATA_CONFLICT", "Existing organization cycle detected")
            visited.add(cur_id)
            p = guard.conn.execute(
                "SELECT parent_id FROM opc.organization WHERE company_id = %s AND id = %s FOR UPDATE",
                (guard.company_id, cur_id),
            ).fetchone()
            if p is None:
                raise OpcError("INVALID_REQUEST", f"New parent organization {new_parent_id} not found")
            cur_id = p[0]

        new_ver = int(row[1]) + 1
        guard.conn.execute(
            "UPDATE opc.organization SET parent_id = %s, version = %s WHERE company_id = %s AND id = %s",
            (new_parent_id, new_ver, guard.company_id, org_id),
        )
        guard.record_audit(auth.principal_id, "org.reparent", "ALLOW", f"org:{org_id}->parent:{new_parent_id}")
        guard.emit_outbox(
            "org.reparented",
            org_id,
            new_ver,
            {"org_id": str(org_id), "new_parent_id": str(new_parent_id), "version": new_ver},
        )
        return {"org_id": str(org_id), "parent_id": str(new_parent_id), "version": new_ver}

    return run_guarded_tx(pool, auth.company_id, _tx)


def _ancestors_to_root(conn: psycopg.Connection, company_id: uuid.UUID, start_org_id: uuid.UUID) -> list[uuid.UUID]:
    chain: list[uuid.UUID] = []
    seen: set[uuid.UUID] = set()
    cur: uuid.UUID | None = start_org_id
    while cur is not None:
        if cur in seen:
            raise OpcError("DATA_CONFLICT", "Cycle detected in organization tree")
        seen.add(cur)
        chain.append(cur)
        row = conn.execute(
            "SELECT parent_id FROM opc.organization WHERE company_id = %s AND id = %s",
            (company_id, cur),
        ).fetchone()
        if row is None:
            raise OpcError("INVALID_REQUEST", f"Organization {cur} not found")
        cur = row[0]
    return chain


def compute_lca(
    conn: psycopg.Connection,
    company_id: uuid.UUID,
    source_org_id: uuid.UUID,
    target_org_id: uuid.UUID,
) -> tuple[uuid.UUID, list[uuid.UUID]]:
    """Compute exact Lowest Common Ancestor and full routed path [source -> ... -> LCA -> ... -> target]."""
    src_chain = _ancestors_to_root(conn, company_id, source_org_id)
    tgt_chain = _ancestors_to_root(conn, company_id, target_org_id)
    tgt_index = {oid: i for i, oid in enumerate(tgt_chain)}

    for up_idx, oid in enumerate(src_chain):
        if oid in tgt_index:
            lca_id = oid
            down_idx = tgt_index[oid]
            path_up = src_chain[: up_idx + 1]
            path_down = list(reversed(tgt_chain[:down_idx]))
            return lca_id, path_up + path_down

    raise OpcError("DATA_CONFLICT", "Organizations do not share a common ancestor in tenant tree")


def install_preset_v1_organizations(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    root_org_id: uuid.UUID,
    budget_account_id: uuid.UUID,
) -> dict[str, Any]:
    """Install v1.3 preset static 3-org hierarchy (Executive, Media, CapabilityProcurement) + GPT compiled manifests."""
    require_permission(auth, "org.admin")
    cfg = get_settings()
    tiers = cfg.configured_model_tiers

    # Ensure root org metadata exists for Executive
    def _ensure_exec_meta(guard: CompanyGuard) -> None:
        guard.conn.execute(
            """
            INSERT INTO opc.org_metadata
              (company_id, org_id, org_code, owner_principal_id, mandate, policy_ref, budget_ref, status)
            VALUES (%s, %s, 'executive', %s, 'Founder proxy: goal coordination, LCA routing, escalations',
                    'policy:executive:v1', %s, 'ACTIVE')
            ON CONFLICT (company_id, org_id) DO NOTHING
            """,
            (guard.company_id, root_org_id, auth.principal_id, str(budget_account_id)),
        )

    run_guarded_tx(pool, auth.company_id, _ensure_exec_meta)

    # Create Media and CapabilityProcurement under Executive (idempotent check by org_code)
    def _find_or_create_child(code: str, name: str, mandate: str) -> uuid.UUID:
        with pool.tenant_transaction(auth.company_id) as conn:
            row = conn.execute(
                "SELECT org_id FROM opc.org_metadata WHERE company_id = %s AND org_code = %s",
                (auth.company_id, code),
            ).fetchone()
            if row is not None:
                return row[0]
        return create_organization(
            pool,
            auth,
            name=name,
            org_code=code,
            parent_id=root_org_id,
            owner_principal_id=auth.principal_id,
            mandate=mandate,
            policy_ref=f"policy:{code}:v1",
            budget_ref=str(budget_account_id),
        )

    media_org = _find_or_create_child("media", "Media", "Content production, publishing workflow, and operations feedback")
    proc_org = _find_or_create_child(
        "capability_procurement",
        "CapabilityProcurement",
        "Search, sandbox-evaluate, and propose external MCP capabilities for founder approval",
    )

    # Register baseline capabilities needed for preset roles
    for cap_ref, ver, kind in [
        ("cap:executive.coordinate", "1.0", "workflow"),
        ("cap:media.produce", "1.0", "skill"),
        ("cap:procurement.evaluate_mcp", "1.0", "skill"),
        ("cap:audit.verify", "1.0", "skill"),
    ]:
        register_capability(pool, auth, capability_ref=cap_ref, version=ver, kind=kind, status="ACTIVE")

    # Create preset static Agent principals (distinct identities for M33!)
    exec_pid, exec_tok = create_principal_with_token(
        pool, auth, org_id=root_org_id, kind="agent",
        permissions=["task.create", "task.ready", "task.admit", "org.route", "read.basic"],
        label="preset-executive-agent",
    )
    media_pid, media_tok = create_principal_with_token(
        pool, auth, org_id=media_org, kind="agent",
        permissions=[
            "step.claim", "task.submit", "org.route", "action.prepare", "action.commit",
            "artifact.seal", "artifact.register", "artifact.read", "mcp.invoke",
            "evolution.record", "read.basic",
        ],
        label="preset-media-agent",
    )
    proc_pid, proc_tok = create_principal_with_token(
        pool, auth, org_id=proc_org, kind="agent",
        permissions=[
            "step.claim", "task.submit", "artifact.seal", "artifact.register", "artifact.read",
            "procurement.search", "read.basic",
        ],
        label="preset-procurement-agent",
    )
    verifier_pid, verifier_tok = create_principal_with_token(
        pool, auth, org_id=root_org_id, kind="agent",
        permissions=["task.verify", "artifact.read", "read.basic"],
        label="preset-verifier-agent",
    )

    # Compile deterministic Role Manifests pinned to the user's GPT series tiers!
    manifests = {
        "executive_agent": compile_role_manifest(
            pool, auth,
            role_ref="preset:executive", version=1,
            home_org_id=root_org_id, principal_id=exec_pid,
            required_capabilities=[("cap:executive.coordinate", "1.0")],
            required_permissions=["task.create", "task.ready", "task.admit", "org.route", "read.basic"],
            model_profile={"tier": "T5", "provider": "openai", "model": tiers["T5"]},
            budget_cap_micro=20_000_000,
            allowed_scopes=["company"],
        ),
        "media_agent": compile_role_manifest(
            pool, auth,
            role_ref="preset:media", version=1,
            home_org_id=media_org, principal_id=media_pid,
            required_capabilities=[("cap:media.produce", "1.0")],
            required_permissions=["step.claim", "task.submit", "org.route", "read.basic"],
            model_profile={"tier": "T3", "provider": "openai", "model": tiers["T3"]},
            budget_cap_micro=10_000_000,
            allowed_scopes=["media"],
        ),
        "procurement_agent": compile_role_manifest(
            pool, auth,
            role_ref="preset:capability_procurement", version=1,
            home_org_id=proc_org, principal_id=proc_pid,
            required_capabilities=[("cap:procurement.evaluate_mcp", "1.0")],
            required_permissions=["step.claim", "task.submit", "read.basic"],
            model_profile={"tier": "T2", "provider": "openai", "model": tiers["T2"]},
            budget_cap_micro=5_000_000,
            allowed_scopes=["procurement"],
        ),
        "verifier_agent": compile_role_manifest(
            pool, auth,
            role_ref="preset:verifier", version=1,
            home_org_id=root_org_id, principal_id=verifier_pid,
            required_capabilities=[("cap:audit.verify", "1.0")],
            required_permissions=["task.verify", "artifact.read", "read.basic"],
            model_profile={"tier": "VERIFIER", "provider": "openai", "model": tiers["VERIFIER"]},
            budget_cap_micro=5_000_000,
            allowed_scopes=["company"],
        ),
    }

    # Register preset CapabilityProcurement service in Service Catalog
    svc = register_service(
        pool, auth,
        service_id="capability.procure",
        version="1.0",
        owner_org_id=proc_org,
        owner_principal_id=proc_pid,
        data_return_scope="requester_scope",
        sla_seconds=3600,
        acceptance_ref="acceptance:founder_mcp_approval",
    )

    return {
        "orgs": {
            "Executive": str(root_org_id),
            "Media": str(media_org),
            "CapabilityProcurement": str(proc_org),
        },
        "principals": {
            "executive_agent": {"principal_id": str(exec_pid), "token": exec_tok},
            "media_agent": {"principal_id": str(media_pid), "token": media_tok},
            "procurement_agent": {"principal_id": str(proc_pid), "token": proc_tok},
            "verifier_agent": {"principal_id": str(verifier_pid), "token": verifier_tok},
        },
        "manifests": manifests,
        "services": {"capability.procure": svc},
    }
