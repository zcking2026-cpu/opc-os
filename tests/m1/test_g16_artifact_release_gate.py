"""M1 G16: Trusted artifact staging, two-source lineage, source revocation with stale cache, streaming chunk fence & fail-closed."""
from __future__ import annotations

import datetime
import hashlib
import pathlib
import uuid

import pytest

from opc_os.artifacts.registry import register_artifact, register_source_authority, reverse_lookup_by_source, revoke_source
from opc_os.artifacts.release_gate import DataReleaseGate
from opc_os.artifacts.staging import StagingStore
from opc_os.auth.bootstrap import bootstrap_company
from opc_os.auth.service import authenticate_bearer
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.kernel.tasks import create_task, register_task_contract


def test_g16_two_source_lineage_revoke_one_blocks_affected_even_with_stale_cache(
    fresh_db: dict[str, str], tmp_path: pathlib.Path,
) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="GateCo")
        auth = authenticate_bearer(pool, boot.founder_token)
        task_id = uuid.uuid4()
        deadline = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)
        register_task_contract(
            pool, auth, contract_ref="c:g16", goal_ref="g:g16", plan_ref="p:g16", verifier_id=auth.principal_id,
        )
        create_task(
            pool, auth, request_id=uuid.uuid4(), idempotency_key="ct-g16", expected_version=0,
            task_id=task_id, root_id=task_id, parent_id=None, owner_id=auth.principal_id,
            contract_ref="c:g16", goal_ref="g:g16", plan_ref="p:g16", deadline=deadline,
        )

        # Register two authoritative data sources (src-A and src-B)
        h_a = hashlib.sha256(b"source-A-payload").hexdigest()
        h_b = hashlib.sha256(b"source-B-payload").hexdigest()
        register_source_authority(
            pool, auth, source_id="src-A", source_version="v1", source_hash=h_a, rights_ref="rights:A:v1",
        )
        register_source_authority(
            pool, auth, source_id="src-B", source_version="v1", source_hash=h_b, rights_ref="rights:B:v1",
        )

        store = StagingStore(tmp_path / "staging")

        # Stage and register Artifact A (from src-A), Artifact B (from src-B), and Derived AB (parent A + direct src-B)
        b_a = b"Content derived from Source A"
        ref_a = store.stage_bytes(
            pool, auth, task_id=task_id, data=b_a, rights_ref="rights:A:v1", classification="internal",
            direct_sources=[{"source_id": "src-A", "source_version": "v1"}],
            ingestion_evidence_ref="ev:ingest:A",
        )
        log_a = uuid.uuid4()
        art_a = register_artifact(
            pool, auth,
            request_id=uuid.uuid4(), idempotency_key="reg-a", expected_version=0,
            task_id=task_id, logical_id=log_a, content_hash=hashlib.sha256(b_a).hexdigest(),
            storage_ref=ref_a, rights_ref="rights:A:v1", classification="internal", staging_store=store,
        )

        b_b = b"Control content derived ONLY from Source B"
        ref_b = store.stage_bytes(
            pool, auth, task_id=task_id, data=b_b, rights_ref="rights:B:v1", classification="internal",
            direct_sources=[{"source_id": "src-B", "source_version": "v1"}],
            ingestion_evidence_ref="ev:ingest:B",
        )
        log_b = uuid.uuid4()
        art_b = register_artifact(
            pool, auth,
            request_id=uuid.uuid4(), idempotency_key="reg-b", expected_version=0,
            task_id=task_id, logical_id=log_b, content_hash=hashlib.sha256(b_b).hexdigest(),
            storage_ref=ref_b, rights_ref="rights:B:v1", classification="internal", staging_store=store,
        )

        b_ab = b"Combined report inheriting A and adding B"
        ref_ab = store.stage_bytes(
            pool, auth, task_id=task_id, data=b_ab, rights_ref="rights:AB:v1", classification="internal",
            parents=[{"logical_id": str(log_a), "version": 1, "content_hash": hashlib.sha256(b_a).hexdigest()}],
            direct_sources=[{"source_id": "src-B", "source_version": "v1"}],
            ingestion_evidence_ref="ev:derive:AB",
        )
        log_ab = uuid.uuid4()
        art_ab = register_artifact(
            pool, auth,
            request_id=uuid.uuid4(), idempotency_key="reg-ab", expected_version=0,
            task_id=task_id, logical_id=log_ab, content_hash=hashlib.sha256(b_ab).hexdigest(),
            storage_ref=ref_ab, rights_ref="rights:AB:v1", classification="internal", staging_store=store,
        )

        gate = DataReleaseGate(pool, store)
        # Warm local cache BEFORE revocation (simulating G16 stale cache!)
        out_ab = gate.release_artifact_bytes(
            auth, artifact_id=uuid.UUID(art_ab["artifact_id"]),
            recipient="model:openai", purpose="execution", region="us",
        )
        assert out_ab == b_ab
        assert gate.cache_contains(uuid.UUID(art_ab["artifact_id"]))

        # Reverse lookup finds BOTH Artifact A and Derived Artifact AB for (src-A, v1, gen=1), NOT Artifact B!
        affected = reverse_lookup_by_source(
            pool, auth, source_id="src-A", source_version="v1", rights_generation=1,
        )
        affected_ids = {str(r["id"]) for r in affected}
        assert art_a["artifact_id"] in affected_ids
        assert art_ab["artifact_id"] in affected_ids
        assert art_b["artifact_id"] not in affected_ids

        # REVOKE src-A (bumps rights_generation 1 -> 2, status=REVOKED) WITHOUT clearing local cache (queued invalidation!)
        revoke_source(pool, auth, source_id="src-A", source_version="v1", reason="copyright takedown")

        # Derived AB MUST emit 0 bytes and fail closed EVEN WITH warm local cache!
        with pytest.raises(OpcError) as denied_ab:
            gate.release_artifact_bytes(
                auth, artifact_id=uuid.UUID(art_ab["artifact_id"]),
                recipient="model:openai", purpose="execution", region="us",
            )
        assert denied_ab.value.code == "SECURITY_VIOLATION"

        # Control Artifact B (depends ONLY on unrevoked src-B) MUST STILL BE READABLE!
        out_b = gate.release_artifact_bytes(
            auth, artifact_id=uuid.UUID(art_b["artifact_id"]),
            recipient="model:openai", purpose="execution", region="us",
        )
        assert out_b == b_b

        # Streaming chunk-by-chunk fence: revoke src-B AFTER chunk 1 -> chunk 2 MUST immediately block!
        stream_gen = gate.stream_artifact_chunks(
            auth, artifact_id=uuid.UUID(art_b["artifact_id"]),
            recipient="export:console", purpose="read", region="local", chunk_size=10,
        )
        first_chunk = next(stream_gen)
        assert first_chunk == b_b[:10]
        revoke_source(pool, auth, source_id="src-B", source_version="v1", reason="mid-stream revoke")
        with pytest.raises(OpcError) as mid_stream:
            next(stream_gen)
        assert mid_stream.value.code == "SECURITY_VIOLATION"

        # Verify fail-closed when authoritative source service is unavailable (G16)
        down_gate = DataReleaseGate(pool, store, simulate_authority_down=True)
        with pytest.raises(OpcError) as down_exc:
            down_gate.release_artifact_bytes(
                auth, artifact_id=uuid.UUID(art_b["artifact_id"]),
                recipient="export:console", purpose="read", region="local",
            )
        assert down_exc.value.code == "SECURITY_VIOLATION"

        # Verify refusal audit recorded without leaking blocked bytes
        with pool.tenant_transaction(boot.company_id) as conn:
            denies = conn.execute(
                "SELECT decision, reason_code, bytes_released FROM opc.data_release_audit WHERE decision = 'DENY'"
            ).fetchall()
            assert len(denies) >= 3
            assert all(int(r[2]) == 0 for r in denies)
    finally:
        pool.close()
