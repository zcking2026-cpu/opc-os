"""Server-derived Bearer authentication, RBAC permissions, and Grant delegation chains (PK04 / GOV-002)."""
from __future__ import annotations

import dataclasses
import datetime
import hashlib
import secrets
import uuid
from typing import Iterable

import psycopg
from psycopg.rows import dict_row

from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError

FOUNDER_DEFAULT_PERMISSIONS: tuple[str, ...] = (
    "company.admin",
    "grant.admin",
    "stop.admin",
    "stop.release",
    "task.create",
    "task.ready",
    "task.admit",
    "task.cancel",
    "task.submit",
    "task.verify",
    "step.claim",
    "action.prepare",
    "action.approve",
    "action.revoke",
    "action.commit",
    "action.reconcile",
    "finance.account",
    "finance.fact",
    "finance.allocate",
    "finance.finalize",
    "artifact.seal",
    "artifact.register",
    "artifact.read",
    "source.admin",
    "capability.admin",
    "pricing.admin",
    "profile.admin",
    "read.basic",
    "read.finance",
    "read.events",
    "attention.record",
    "org.admin",
    "org.route",
    "service.register",
    "task.redirect",
    "task.transfer",
    "manifest.compile",
    "procurement.search",
    "procurement.approve",
    "mcp.invoke",
    "evolution.record",
    "evolution.approve",
    "comparison.admin",
    "console.read",
    "console.admin",
    "dr.admin",
    "commerce.commit",
    "commerce.revenue",
    "commerce.refund",
    "governance.decide",
    "governance.initiative",
    "governance.project",
)


def hash_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def generate_raw_token() -> str:
    return f"opc_{secrets.token_urlsafe(32)}"


@dataclasses.dataclass(frozen=True)
class AuthContext:
    company_id: uuid.UUID
    principal_id: uuid.UUID
    org_id: uuid.UUID
    kind: str
    permissions: frozenset[str]
    token_hash: str


def authenticate_bearer(pool: DbPoolManager, raw_token: str) -> AuthContext:
    """Resolve raw Bearer token strictly on the server; company_id is never trusted from client payload."""
    if not raw_token or not raw_token.strip():
        raise OpcError("PERMISSION_DENIED", "Missing authentication token")
    token_hash = hash_token(raw_token.strip())
    with pool.raw_connection() as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.resolve_auth_token(%s)", (token_hash,))
            row = cur.fetchone()
    if row is None or not row["active"]:
        raise OpcError("PERMISSION_DENIED", "Invalid, expired, or inactive authentication token")

    company_id: uuid.UUID = row["company_id"]
    principal_id: uuid.UUID = row["principal_id"]

    with pool.tenant_transaction(company_id) as conn:
        perms = {
            r[0]
            for r in conn.execute(
                """
                SELECT permission
                FROM opc.principal_permission
                WHERE company_id = %s AND principal_id = %s AND revoked_at IS NULL
                """,
                (company_id, principal_id),
            ).fetchall()
        }

    return AuthContext(
        company_id=company_id,
        principal_id=principal_id,
        org_id=row["org_id"],
        kind=row["kind"],
        permissions=frozenset(perms),
        token_hash=token_hash,
    )


def assert_company_match(auth: AuthContext, payload_company_id: uuid.UUID | str | None) -> None:
    """Verify payload company_id matches server-authenticated company_id; fail closed on mismatch."""
    if payload_company_id is None:
        return
    parsed = payload_company_id if isinstance(payload_company_id, uuid.UUID) else uuid.UUID(str(payload_company_id))
    if parsed != auth.company_id:
        raise OpcError("PERMISSION_DENIED", "Payload company_id does not match authenticated tenant")


def require_permission(auth: AuthContext, permission: str) -> None:
    if permission not in auth.permissions and "company.admin" not in auth.permissions:
        raise OpcError("PERMISSION_DENIED", f"Missing required permission: {permission}")


def require_any_permission(auth: AuthContext, permissions: Iterable[str]) -> None:
    if "company.admin" in auth.permissions:
        return
    if not any(p in auth.permissions for p in permissions):
        raise OpcError("PERMISSION_DENIED", f"Missing one of required permissions: {list(permissions)}")


def _ensure_scope_generation(conn: psycopg.Connection, company_id: uuid.UUID, principal_id: uuid.UUID, scope_ref: str) -> int:
    row = conn.execute(
        """
        INSERT INTO opc.principal_scope_generation (company_id, principal_id, scope_ref, generation)
        VALUES (%s, %s, %s, 1)
        ON CONFLICT (company_id, principal_id, scope_ref) DO NOTHING
        RETURNING generation
        """,
        (company_id, principal_id, scope_ref),
    ).fetchone()
    if row is not None:
        return int(row[0])
    cur = conn.execute(
        """
        SELECT generation FROM opc.principal_scope_generation
        WHERE company_id = %s AND principal_id = %s AND scope_ref = %s
        """,
        (company_id, principal_id, scope_ref),
    ).fetchone()
    return int(cur[0])


def bump_scope_generation(conn: psycopg.Connection, company_id: uuid.UUID, principal_id: uuid.UUID, scope_ref: str) -> int:
    row = conn.execute(
        """
        INSERT INTO opc.principal_scope_generation (company_id, principal_id, scope_ref, generation)
        VALUES (%s, %s, %s, 2)
        ON CONFLICT (company_id, principal_id, scope_ref)
        DO UPDATE SET generation = opc.principal_scope_generation.generation + 1, updated_at = clock_timestamp()
        RETURNING generation
        """,
        (company_id, principal_id, scope_ref),
    ).fetchone()
    return int(row[0])


def get_scope_generation(conn: psycopg.Connection, company_id: uuid.UUID, principal_id: uuid.UUID, scope_ref: str) -> int:
    return _ensure_scope_generation(conn, company_id, principal_id, scope_ref)


def verify_grant_chain(
    conn: psycopg.Connection,
    company_id: uuid.UUID,
    principal_id: uuid.UUID,
    scope_ref: str,
    purpose: str,
) -> uuid.UUID:
    """Verify principal holds an active, unexpired grant whose entire delegation ancestor chain is valid."""
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT id, parent_id, scope_ref, purpose, expires_at, revoked_at
            FROM opc.grant_record
            WHERE company_id = %s
              AND principal_id = %s
              AND (scope_ref = %s OR scope_ref = 'company')
              AND (purpose = %s OR purpose = 'governance')
              AND revoked_at IS NULL
              AND expires_at > clock_timestamp()
            ORDER BY (scope_ref = %s) DESC, expires_at DESC
            """,
            (company_id, principal_id, scope_ref, purpose, scope_ref),
        )
        candidates = cur.fetchall()

    now_row = conn.execute("SELECT clock_timestamp()").fetchone()
    now_ts: datetime.datetime = now_row[0]

    for cand in candidates:
        valid = True
        parent_id = cand["parent_id"]
        visited = {cand["id"]}
        while parent_id is not None:
            if parent_id in visited:
                valid = False
                break
            visited.add(parent_id)
            with conn.cursor(row_factory=dict_row) as cur:
                cur.execute(
                    """
                    SELECT id, parent_id, expires_at, revoked_at
                    FROM opc.grant_record
                    WHERE company_id = %s AND id = %s
                    """,
                    (company_id, parent_id),
                )
                parent = cur.fetchone()
            if parent is None or parent["revoked_at"] is not None or parent["expires_at"] <= now_ts:
                valid = False
                break
            parent_id = parent["parent_id"]
        if valid:
            return cand["id"]

    raise OpcError(
        "PERMISSION_DENIED",
        f"No valid unrevoked grant chain for principal={principal_id} scope={scope_ref} purpose={purpose}",
    )


def issue_grant(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    principal_id: uuid.UUID,
    scope_ref: str,
    purpose: str,
    expires_at: datetime.datetime,
    parent_id: uuid.UUID | None = None,
) -> uuid.UUID:
    """Issue a new Grant with restrictive-intersection validation against any parent grant."""
    def _tx(guard: CompanyGuard) -> uuid.UUID:
        guard.require_not_stopped()
        now_ts = guard.conn.execute("SELECT clock_timestamp()").fetchone()[0]
        if expires_at <= now_ts:
            raise OpcError("INVALID_REQUEST", "Grant expires_at must be in the future")

        if parent_id is None:
            require_permission(auth, "grant.admin")
        else:
            with guard.conn.cursor(row_factory=dict_row) as cur:
                cur.execute(
                    """
                    SELECT id, principal_id, scope_ref, purpose, expires_at, revoked_at
                    FROM opc.grant_record
                    WHERE company_id = %s AND id = %s
                    FOR UPDATE
                    """,
                    (guard.company_id, parent_id),
                )
                parent = cur.fetchone()
            if parent is None:
                raise OpcError("PERMISSION_DENIED", "Parent grant not found")
            if parent["principal_id"] != auth.principal_id and "grant.admin" not in auth.permissions:
                raise OpcError("PERMISSION_DENIED", "Cannot delegate a grant not held by caller")
            if parent["revoked_at"] is not None or parent["expires_at"] <= now_ts:
                raise OpcError("PERMISSION_DENIED", "Parent grant is revoked or expired")
            if expires_at > parent["expires_at"]:
                raise OpcError("PERMISSION_DENIED", "Delegated grant expiry cannot exceed parent grant expiry")
            if parent["scope_ref"] != "company" and scope_ref != parent["scope_ref"]:
                raise OpcError("PERMISSION_DENIED", "Delegated grant scope cannot widen parent scope")
            if parent["purpose"] != "governance" and purpose != parent["purpose"]:
                raise OpcError("PERMISSION_DENIED", "Delegated grant purpose cannot widen parent purpose")
            # Walk up full ancestor chain
            verify_grant_chain(guard.conn, guard.company_id, parent["principal_id"], parent["scope_ref"], parent["purpose"])

        grant_id = uuid.uuid4()
        guard.conn.execute(
            """
            INSERT INTO opc.grant_record
              (company_id, id, principal_id, issuer_id, parent_id, scope_ref, purpose, expires_at)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
            """,
            (guard.company_id, grant_id, principal_id, auth.principal_id, parent_id, scope_ref, purpose, expires_at),
        )
        _ensure_scope_generation(guard.conn, guard.company_id, principal_id, scope_ref)
        guard.record_audit(auth.principal_id, "grant.issue", "ALLOW", f"grant:{grant_id}")
        guard.emit_outbox(
            "grant.issued",
            grant_id,
            0,
            {"grant_id": str(grant_id), "principal_id": str(principal_id), "scope_ref": scope_ref, "purpose": purpose},
        )
        return grant_id

    return run_guarded_tx(pool, auth.company_id, _tx)


def revoke_grant(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    grant_id: uuid.UUID,
    reason: str,
) -> None:
    """Revoke a grant and bump scope_generation for the principal and all delegated descendants."""
    def _tx(guard: CompanyGuard) -> None:
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT id, principal_id, issuer_id, scope_ref, revoked_at, version
                FROM opc.grant_record
                WHERE company_id = %s AND id = %s
                FOR UPDATE
                """,
                (guard.company_id, grant_id),
            )
            row = cur.fetchone()
        if row is None:
            raise OpcError("PERMISSION_DENIED", "Grant not found")
        if row["issuer_id"] != auth.principal_id and "grant.admin" not in auth.permissions:
            raise OpcError("PERMISSION_DENIED", "Not authorized to revoke this grant")
        if row["revoked_at"] is not None:
            return

        new_ver = int(row["version"]) + 1
        guard.conn.execute(
            """
            UPDATE opc.grant_record
            SET revoked_at = clock_timestamp(), version = %s
            WHERE company_id = %s AND id = %s
            """,
            (new_ver, guard.company_id, grant_id),
        )

        # Bump scope generation for the target grant and all descendant grants in the delegation tree
        descendants = guard.conn.execute(
            """
            WITH RECURSIVE tree(id, principal_id, scope_ref) AS (
              SELECT id, principal_id, scope_ref
              FROM opc.grant_record
              WHERE company_id = %s AND id = %s
              UNION ALL
              SELECT g.id, g.principal_id, g.scope_ref
              FROM opc.grant_record g
              JOIN tree t ON g.parent_id = t.id
              WHERE g.company_id = %s
            )
            SELECT DISTINCT principal_id, scope_ref FROM tree
            """,
            (guard.company_id, grant_id, guard.company_id),
        ).fetchall()
        for pid, sref in descendants:
            bump_scope_generation(guard.conn, guard.company_id, pid, sref)

        guard.record_audit(auth.principal_id, "grant.revoke", "ALLOW", f"grant:{grant_id}:{reason}")
        guard.emit_outbox(
            "grant.revoked",
            grant_id,
            new_ver,
            {"grant_id": str(grant_id), "principal_id": str(row["principal_id"]), "reason": reason},
        )

    run_guarded_tx(pool, auth.company_id, _tx)
