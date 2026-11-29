"""Authoritative source registry, SealStagedArtifact, RegisterArtifact & lineage reverse lookup (G16 / DATA_RELEASE_PROTOCOL.md)."""
from __future__ import annotations

import json
import uuid
from typing import Any

from psycopg.rows import dict_row

from opc_os.artifacts.staging import StagingStore
from opc_os.auth.service import AuthContext, require_permission
from opc_os.canonical import canonical_sha256
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError


def register_source_authority(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    source_id: str,
    source_version: str,
    source_hash: str,
    rights_ref: str,
    allowed_purposes: list[str] | None = None,
    allowed_regions: list[str] | None = None,
) -> int:
    """Register an authoritative data source with initial monotonic rights_generation=1."""
    require_permission(auth, "source.admin")

    def _tx(guard: CompanyGuard) -> int:
        guard.conn.execute(
            """
            INSERT INTO opc.source_authority
              (company_id, source_id, source_version, source_hash, rights_ref, rights_generation, status,
               allowed_purposes, allowed_regions)
            VALUES (%s, %s, %s, %s, %s, 1, 'ACTIVE', %s::jsonb, %s::jsonb)
            ON CONFLICT (company_id, source_id, source_version) DO NOTHING
            """,
            (
                guard.company_id,
                source_id,
                source_version,
                source_hash,
                rights_ref,
                json.dumps(allowed_purposes or ["execution", "verification", "read"]),
                json.dumps(allowed_regions or ["local", "cn", "us", "eu"]),
            ),
        )
        gen = guard.conn.execute(
            "SELECT rights_generation FROM opc.source_authority WHERE company_id = %s AND source_id = %s AND source_version = %s",
            (guard.company_id, source_id, source_version),
        ).fetchone()[0]
        return int(gen)

    return run_guarded_tx(pool, auth.company_id, _tx)


def revoke_source(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    source_id: str,
    source_version: str,
    reason: str,
) -> int:
    """Atomically revoke an authoritative data source and bump its monotonic rights_generation."""
    require_permission(auth, "source.admin")

    def _tx(guard: CompanyGuard) -> int:
        row = guard.conn.execute(
            """
            UPDATE opc.source_authority
            SET status = 'REVOKED', rights_generation = rights_generation + 1, updated_at = clock_timestamp()
            WHERE company_id = %s AND source_id = %s AND source_version = %s
            RETURNING rights_generation
            """,
            (guard.company_id, source_id, source_version),
        ).fetchone()
        if row is None:
            raise OpcError("INVALID_REQUEST", f"Source {source_id}@{source_version} not found")
        new_gen = int(row[0])
        guard.record_audit(auth.principal_id, "source.revoke", "ALLOW", f"source:{source_id}@{source_version}:gen{new_gen}:{reason}")
        guard.emit_outbox(
            "source.revoked",
            uuid.uuid5(uuid.NAMESPACE_URL, f"{guard.company_id}:{source_id}:{source_version}"),
            new_gen,
            {"source_id": source_id, "source_version": source_version, "rights_generation": new_gen, "reason": reason},
        )
        return new_gen

    return run_guarded_tx(pool, auth.company_id, _tx)


def register_artifact(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    request_id: uuid.UUID,
    idempotency_key: str,
    expected_version: int,
    task_id: uuid.UUID,
    logical_id: uuid.UUID,
    content_hash: str,
    storage_ref: str,
    rights_ref: str,
    classification: str,
    staging_store: StagingStore,
) -> dict[str, Any]:
    """POST /v1/artifacts: invokes internal SealStagedArtifact (trusted staging + parent source closure) and registers artifact_version."""
    require_permission(auth, "artifact.register")
    if expected_version < 0:
        raise OpcError("INVALID_REQUEST", "expected_version must be >= 0")

    # Verify staged bytes outside DB lock before sealing (DATA_RELEASE_PROTOCOL.md)
    staging_store.read_verified_bytes(auth.company_id, storage_ref, content_hash)

    cmd_hash = canonical_sha256(
        {
            "operation": "RegisterArtifact",
            "task_id": str(task_id),
            "logical_id": str(logical_id),
            "expected_version": expected_version,
            "content_hash": content_hash,
            "storage_ref": storage_ref,
            "rights_ref": rights_ref,
            "classification": classification,
        }
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        existing_ref = guard.check_receipt(auth.principal_id, "RegisterArtifact", idempotency_key, cmd_hash)
        if existing_ref is not None:
            summary = guard.fetch_result_summary(existing_ref)
            if summary is not None:
                return {
                    "correlation_id": str(request_id),
                    "result_ref": existing_ref,
                    "current_version": int(summary["current_version"]),
                    "status": summary["status"],
                    "artifact_id": summary["entity_id"],
                }

        guard.require_not_stopped()
        # Check CAS version on logical_id
        max_ver = guard.conn.execute(
            "SELECT COALESCE(MAX(version), 0) FROM opc.artifact_version WHERE company_id = %s AND logical_id = %s",
            (guard.company_id, logical_id),
        ).fetchone()[0]
        if int(max_ver) != expected_version:
            raise OpcError("DATA_CONFLICT", f"Artifact expected_version={expected_version}, actual={max_ver}", current_version=int(max_ver))
        target_version = expected_version + 1

        # Fetch trusted staged_object record and cross-check every submitted field
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.staged_object WHERE company_id = %s AND storage_ref = %s",
                (guard.company_id, storage_ref),
            )
            staged = cur.fetchone()
        if staged is None:
            raise OpcError("PERMISSION_DENIED", "Storage ref not registered in trusted staging")
        if (
            staged["task_id"] != task_id
            or staged["content_hash"] != content_hash
            or staged["rights_ref"] != rights_ref
            or staged["classification"] != classification
        ):
            raise OpcError("SECURITY_VIOLATION", "Submitted artifact metadata disagrees with trusted staged object")

        # Internal SealStagedArtifact: compute complete transitive source closure from parents + direct_sources
        source_pins_map: dict[tuple[str, str], dict[str, Any]] = {}
        parents_list: list[dict[str, Any]] = list(staged["parents"] or [])
        for p in parents_list:
            p_row = guard.conn.execute(
                """
                SELECT m.sources
                FROM opc.artifact_staging_manifest m
                JOIN opc.artifact_version a USING (company_id, logical_id, version, content_hash)
                WHERE m.company_id = %s AND a.logical_id = %s AND a.version = %s AND a.content_hash = %s
                """,
                (guard.company_id, uuid.UUID(str(p["logical_id"])), int(p["version"]), str(p["content_hash"])),
            ).fetchone()
            if p_row is None:
                raise OpcError("DATA_CONFLICT", f"Parent artifact {p} not found in company")
            for sp in p_row[0]:
                source_pins_map[(sp["source_id"], sp["source_version"])] = sp

        for ds in staged["direct_sources"] or []:
            sid, sver = ds["source_id"], ds["source_version"]
            with guard.conn.cursor(row_factory=dict_row) as cur:
                cur.execute(
                    """
                    SELECT source_id, source_version, source_hash, rights_ref, rights_generation, status
                    FROM opc.source_authority
                    WHERE company_id = %s AND source_id = %s AND source_version = %s
                    """,
                    (guard.company_id, sid, sver),
                )
                sa = cur.fetchone()
            if sa is None or sa["status"] != "ACTIVE":
                raise OpcError("SECURITY_VIOLATION", f"Source {sid}@{sver} is missing or already revoked")
            pin = {
                "source_id": sa["source_id"],
                "source_version": sa["source_version"],
                "source_hash": sa["source_hash"],
                "rights_ref": sa["rights_ref"],
                "rights_generation": int(sa["rights_generation"]),
            }
            existing_pin = source_pins_map.get((sid, sver))
            if existing_pin is not None and existing_pin["rights_generation"] != pin["rights_generation"]:
                raise OpcError("DATA_CONFLICT", f"Conflicting rights_generation for source {sid}@{sver}")
            source_pins_map[(sid, sver)] = pin

        if not source_pins_map:
            raise OpcError("INVALID_REQUEST", "Artifact must bind at least one authoritative source pin")

        sources_list = list(source_pins_map.values())
        guard.conn.execute(
            """
            INSERT INTO opc.artifact_staging_manifest
              (company_id, task_id, logical_id, version, content_hash, storage_ref, rights_ref, classification,
               sources, parents, staging_evidence_ref)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s)
            """,
            (
                guard.company_id,
                task_id,
                logical_id,
                target_version,
                content_hash,
                storage_ref,
                rights_ref,
                classification,
                json.dumps(sources_list),
                json.dumps(parents_list),
                staged["ingestion_evidence_ref"],
            ),
        )

        artifact_id = uuid.uuid4()
        guard.conn.execute(
            """
            INSERT INTO opc.artifact_version
              (company_id, id, task_id, logical_id, version, content_hash, storage_ref, classification, rights_ref)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
            """,
            (guard.company_id, artifact_id, task_id, logical_id, target_version, content_hash, storage_ref, classification, rights_ref),
        )

        result_ref = f"artifact:{artifact_id}"
        guard.record_receipt(auth.principal_id, "RegisterArtifact", idempotency_key, cmd_hash, result_ref)
        guard.record_audit(auth.principal_id, "artifact.register", "ALLOW", result_ref)
        guard.emit_outbox(
            "artifact.registered",
            artifact_id,
            target_version,
            {
                "artifact_id": str(artifact_id),
                "logical_id": str(logical_id),
                "version": target_version,
                "content_hash": content_hash,
            },
        )
        guard.save_result_record(
            result_ref=result_ref,
            entity_type="artifact_version",
            entity_id=str(artifact_id),
            owner_principal_id=auth.principal_id,
            current_version=target_version,
            status="REGISTERED",
            payload={
                "artifact_id": str(artifact_id),
                "logical_id": str(logical_id),
                "version": target_version,
                "content_hash": content_hash,
            },
        )
        return {
            "correlation_id": str(request_id),
            "result_ref": result_ref,
            "current_version": target_version,
            "status": "REGISTERED",
            "artifact_id": str(artifact_id),
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def reverse_lookup_by_source(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    source_id: str,
    source_version: str,
    rights_generation: int,
) -> list[dict[str, Any]]:
    """Exact parameterized lineage reverse-lookup query from DATA_RELEASE_PROTOCOL.md."""
    require_permission(auth, "read.basic")
    with pool.tenant_transaction(auth.company_id) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT a.id, a.logical_id, a.version, a.content_hash
                FROM opc.artifact_staging_manifest m
                JOIN opc.artifact_version a USING (company_id, logical_id, version, content_hash)
                WHERE m.company_id = %s
                  AND m.sources @> jsonb_build_array(jsonb_build_object(
                    'source_id', %s::text,
                    'source_version', %s::text,
                    'rights_generation', %s::bigint
                  ))
                ORDER BY a.id
                """,
                (auth.company_id, source_id, source_version, rights_generation),
            )
            return [dict(r) for r in cur.fetchall()]
