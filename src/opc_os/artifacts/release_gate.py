"""DataReleaseGate: live authoritative source rights_generation check, stale-cache fencing & streaming chunk gate (G16)."""
from __future__ import annotations

import json
import uuid
from typing import Any, Iterator

from psycopg.rows import dict_row

from opc_os.artifacts.staging import StagingStore
from opc_os.auth.service import AuthContext, require_permission
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError


class DataReleaseGate:
    """Enforces live authoritative source validation on EVERY release and streaming chunk — even when cached locally."""

    def __init__(self, pool: DbPoolManager, staging_store: StagingStore, *, simulate_authority_down: bool = False) -> None:
        self.pool = pool
        self.staging_store = staging_store
        self.simulate_authority_down = simulate_authority_down
        # Local content cache intentionally retained even when async invalidation lags, proving G16!
        self._byte_cache: dict[tuple[uuid.UUID, uuid.UUID], bytes] = {}

    def cache_contains(self, artifact_id: uuid.UUID) -> bool:
        return any(aid == artifact_id for _, aid in self._byte_cache)

    def _audit_decision(
        self,
        auth: AuthContext,
        *,
        artifact_id: uuid.UUID | None,
        recipient: str,
        purpose: str,
        region: str,
        decision: str,
        reason_code: str,
        checked_generations: dict[str, int],
        bytes_released: int,
    ) -> None:
        with self.pool.tenant_transaction(auth.company_id) as conn:
            conn.execute(
                """
                INSERT INTO opc.data_release_audit
                  (company_id, id, principal_id, recipient, purpose, region, artifact_id,
                   decision, reason_code, checked_generations, bytes_released, evidence_ref)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s, %s)
                """,
                (
                    auth.company_id,
                    uuid.uuid4(),
                    auth.principal_id,
                    recipient,
                    purpose,
                    region,
                    artifact_id,
                    decision,
                    reason_code,
                    json.dumps(checked_generations),
                    bytes_released,
                    f"release:{decision.lower()}:{reason_code}",
                ),
            )

    def _verify_live_sources(
        self,
        auth: AuthContext,
        *,
        artifact_id: uuid.UUID,
        recipient: str,
        purpose: str,
        region: str,
    ) -> tuple[dict[str, Any], dict[str, int]]:
        if self.simulate_authority_down:
            self._audit_decision(
                auth, artifact_id=artifact_id, recipient=recipient, purpose=purpose, region=region,
                decision="DENY", reason_code="AUTHORITY_UNAVAILABLE", checked_generations={}, bytes_released=0,
            )
            raise OpcError("SECURITY_VIOLATION", "Authoritative source service unavailable; release fail-closed")

        with self.pool.tenant_transaction(auth.company_id) as conn:
            with conn.cursor(row_factory=dict_row) as cur:
                cur.execute(
                    """
                    SELECT a.id, a.storage_ref, a.content_hash, m.sources
                    FROM opc.artifact_version a
                    JOIN opc.artifact_staging_manifest m USING (company_id, logical_id, version, content_hash)
                    WHERE a.company_id = %s AND a.id = %s
                    """,
                    (auth.company_id, artifact_id),
                )
                art = cur.fetchone()
            if art is None:
                self._audit_decision(
                    auth, artifact_id=artifact_id, recipient=recipient, purpose=purpose, region=region,
                    decision="DENY", reason_code="ARTIFACT_NOT_FOUND", checked_generations={}, bytes_released=0,
                )
                raise OpcError("PERMISSION_DENIED", "Artifact not accessible")

            checked: dict[str, int] = {}
            for pin in art["sources"]:
                sid = pin["source_id"]
                sver = pin["source_version"]
                pinned_gen = int(pin["rights_generation"])
                with conn.cursor(row_factory=dict_row) as cur:
                    cur.execute(
                        """
                        SELECT status, rights_generation, allowed_purposes, allowed_regions
                        FROM opc.source_authority
                        WHERE company_id = %s AND source_id = %s AND source_version = %s
                        """,
                        (auth.company_id, sid, sver),
                    )
                    live = cur.fetchone()
                if live is None:
                    self._audit_decision(
                        auth, artifact_id=artifact_id, recipient=recipient, purpose=purpose, region=region,
                        decision="DENY", reason_code="SOURCE_MISSING", checked_generations=checked, bytes_released=0,
                    )
                    raise OpcError("SECURITY_VIOLATION", f"Origin source {sid}@{sver} missing from authority")

                live_gen = int(live["rights_generation"])
                checked[f"{sid}@{sver}"] = live_gen
                if live["status"] != "ACTIVE" or live_gen != pinned_gen:
                    self._audit_decision(
                        auth, artifact_id=artifact_id, recipient=recipient, purpose=purpose, region=region,
                        decision="DENY", reason_code="SOURCE_REVOKED_OR_STALE_GEN",
                        checked_generations=checked, bytes_released=0,
                    )
                    raise OpcError(
                        "SECURITY_VIOLATION",
                        f"Source {sid}@{sver} revoked or generation drifted (pinned={pinned_gen}, live={live_gen})",
                    )
                if purpose not in live["allowed_purposes"] or region not in live["allowed_regions"]:
                    self._audit_decision(
                        auth, artifact_id=artifact_id, recipient=recipient, purpose=purpose, region=region,
                        decision="DENY", reason_code="PURPOSE_OR_REGION_DENIED",
                        checked_generations=checked, bytes_released=0,
                    )
                    raise OpcError(
                        "SECURITY_VIOLATION",
                        f"Source {sid}@{sver} does not allow purpose={purpose!r} region={region!r}",
                    )
            return dict(art), checked

    def release_artifact_bytes(
        self,
        auth: AuthContext,
        *,
        artifact_id: uuid.UUID,
        recipient: str,
        purpose: str,
        region: str,
    ) -> bytes:
        """Check live authoritative source generations BEFORE serving even cached bytes (G16)."""
        require_permission(auth, "artifact.read")
        art, checked = self._verify_live_sources(
            auth, artifact_id=artifact_id, recipient=recipient, purpose=purpose, region=region,
        )
        cache_key = (auth.company_id, artifact_id)
        data = self._byte_cache.get(cache_key)
        if data is None:
            data = self.staging_store.read_verified_bytes(auth.company_id, art["storage_ref"], art["content_hash"])
            self._byte_cache[cache_key] = data

        self._audit_decision(
            auth, artifact_id=artifact_id, recipient=recipient, purpose=purpose, region=region,
            decision="ALLOW", reason_code="OK", checked_generations=checked, bytes_released=len(data),
        )
        return data

    def stream_artifact_chunks(
        self,
        auth: AuthContext,
        *,
        artifact_id: uuid.UUID,
        recipient: str,
        purpose: str,
        region: str,
        chunk_size: int = 4096,
    ) -> Iterator[bytes]:
        """Re-verify live authoritative source generations BEFORE emitting EVERY single chunk (G16)."""
        require_permission(auth, "artifact.read")
        art, _ = self._verify_live_sources(
            auth, artifact_id=artifact_id, recipient=recipient, purpose=purpose, region=region,
        )
        data = self.staging_store.read_verified_bytes(auth.company_id, art["storage_ref"], art["content_hash"])
        offset = 0
        while offset < len(data):
            _, checked = self._verify_live_sources(
                auth, artifact_id=artifact_id, recipient=recipient, purpose=purpose, region=region,
            )
            chunk = data[offset : offset + chunk_size]
            offset += len(chunk)
            self._audit_decision(
                auth, artifact_id=artifact_id, recipient=recipient, purpose=purpose, region=region,
                decision="ALLOW", reason_code="STREAM_CHUNK_OK", checked_generations=checked, bytes_released=len(chunk),
            )
            yield chunk
