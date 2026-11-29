"""Immutable content-addressed local staging store for trusted SealStagedArtifact (G16)."""
from __future__ import annotations

import hashlib
import json
import pathlib
import uuid
from typing import Any

from opc_os.auth.service import AuthContext, require_permission
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError


class StagingStore:
    """Stores immutable artifact payloads keyed by tenant + staging handle with SHA-256 verification."""

    def __init__(self, root_dir: pathlib.Path) -> None:
        self.root_dir = root_dir.resolve()
        self.root_dir.mkdir(parents=True, exist_ok=True)

    def _path_for(self, company_id: uuid.UUID, handle: str) -> pathlib.Path:
        safe = handle.replace("stage://", "").replace("/", "_").replace("\\", "_").replace("..", "_")
        tenant_dir = self.root_dir / str(company_id)
        tenant_dir.mkdir(parents=True, exist_ok=True)
        return tenant_dir / safe

    def stage_bytes(
        self,
        pool: DbPoolManager,
        auth: AuthContext,
        *,
        task_id: uuid.UUID,
        data: bytes,
        rights_ref: str,
        classification: str,
        direct_sources: list[dict[str, str]],
        ingestion_evidence_ref: str,
        parents: list[dict[str, Any]] | None = None,
    ) -> str:
        """Persist immutable staged bytes and register trusted staged_object metadata."""
        require_permission(auth, "artifact.seal")
        content_hash = hashlib.sha256(data).hexdigest()
        handle_id = uuid.uuid4()
        storage_ref = f"stage://{handle_id}"
        target_path = self._path_for(auth.company_id, storage_ref)
        target_path.write_bytes(data)

        def _tx(guard: CompanyGuard) -> str:
            guard.conn.execute(
                """
                INSERT INTO opc.staged_object
                  (company_id, storage_ref, task_id, content_hash, byte_size, rights_ref, classification,
                   parents, direct_sources, ingestion_evidence_ref, created_by)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s, %s)
                """,
                (
                    guard.company_id,
                    storage_ref,
                    task_id,
                    content_hash,
                    len(data),
                    rights_ref,
                    classification,
                    json.dumps(parents or []),
                    json.dumps(direct_sources),
                    ingestion_evidence_ref,
                    auth.principal_id,
                ),
            )
            return storage_ref

        return run_guarded_tx(pool, auth.company_id, _tx)

    def read_verified_bytes(self, company_id: uuid.UUID, storage_ref: str, expected_hash: str) -> bytes:
        path = self._path_for(company_id, storage_ref)
        if not path.exists():
            raise OpcError("DATA_CONFLICT", f"Staged artifact object {storage_ref!r} missing")
        raw = path.read_bytes()
        actual_hash = hashlib.sha256(raw).hexdigest()
        if actual_hash != expected_hash:
            raise OpcError("SECURITY_VIOLATION", "Staged artifact byte hash integrity mismatch")
        return raw
