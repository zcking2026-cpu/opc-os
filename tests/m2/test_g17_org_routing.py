"""M2 PK10 / G17-01..G17-04: Preset static 3-org, Compiler (AGT-002), recursive tree LCA routing & missing service guards."""
from __future__ import annotations

import datetime
import hashlib
import pathlib
import uuid

import pytest

from opc_os.artifacts.registry import register_artifact, register_source_authority
from opc_os.artifacts.staging import StagingStore
from opc_os.auth.bootstrap import bootstrap_company, create_principal_with_token
from opc_os.auth.service import authenticate_bearer, issue_grant
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.gateways.mcp_gateway import quarantine_capability, register_capability
from opc_os.kernel.tasks import (
    accept_task_result,
    admit_run,
    cancel_task,
    create_task,
    ready_task,
    register_task_contract,
    submit_task_result,
)
from opc_os.org.compiler import compile_role_manifest
from opc_os.org.routing import register_service, route_org_request
from opc_os.org.tree import compute_lca, create_organization, install_preset_v1_organizations, reparent_organization


def test_preset_v1_three_orgs_and_compiler_determinism_and_non_escalation(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="PresetOrgCo", initial_budget_limit=50_000_000)
        founder_auth = authenticate_bearer(pool, boot.founder_token)

        preset = install_preset_v1_organizations(
            pool,
            founder_auth,
            root_org_id=boot.root_org_id,
            budget_account_id=boot.budget_account_id,
        )
        assert set(preset["orgs"].keys()) == {"Executive", "Media", "CapabilityProcurement"}
        assert preset["services"]["capability.procure"]["owner_org_id"] == preset["orgs"]["CapabilityProcurement"]
        assert len(preset["manifests"]) >= 4

        # Compiler determinism: compiling identical inputs twice produces identical manifest_hash
        media_pid = uuid.UUID(preset["principals"]["media_agent"]["principal_id"])
        media_org = uuid.UUID(preset["orgs"]["Media"])
        register_capability(pool, founder_auth, capability_ref="cap:draft:v1", version="1.0", kind="skill")
        m1 = compile_role_manifest(
            pool, founder_auth,
            role_ref="role:media:writer", version=1,
            home_org_id=media_org, principal_id=media_pid,
            required_capabilities=[("cap:draft:v1", "1.0")],
            required_permissions=["step.claim", "read.basic"],
            model_profile={"tier": "T3", "model": "codex/gpt-6.2-sol"},
            budget_cap_micro=5_000_000,
        )
        m2 = compile_role_manifest(
            pool, founder_auth,
            role_ref="role:media:writer", version=2,
            home_org_id=media_org, principal_id=media_pid,
            required_capabilities=[("cap:draft:v1", "1.0")],
            required_permissions=["step.claim", "read.basic"],
            model_profile={"tier": "T3", "model": "codex/gpt-6.2-sol"},
            budget_cap_micro=5_000_000,
        )
        assert m1["manifest_hash"] == m2["manifest_hash"]

        # Compiler non-escalation: requesting a permission the principal does NOT hold MUST be rejected!
        with pytest.raises(OpcError) as esc:
            compile_role_manifest(
                pool, founder_auth,
                role_ref="role:media:rogue", version=1,
                home_org_id=media_org, principal_id=media_pid,
                required_capabilities=[("cap:draft:v1", "1.0")],
                required_permissions=["stop.admin", "finance.account"],
                model_profile={"tier": "T5", "model": "codex/gpt-6.2-astra"},
                budget_cap_micro=5_000_000,
            )
        assert esc.value.code == "PERMISSION_DENIED"

        # Quarantined capability cannot be compiled into a new manifest
        quarantine_capability(pool, founder_auth, capability_ref="cap:draft:v1", version="1.0", reason="buggy")
        with pytest.raises(OpcError) as q_err:
            compile_role_manifest(
                pool, founder_auth,
                role_ref="role:media:quarantined", version=1,
                home_org_id=media_org, principal_id=media_pid,
                required_capabilities=[("cap:draft:v1", "1.0")],
                required_permissions=["step.claim"],
                model_profile={"tier": "T3", "model": "codex/gpt-6.2-sol"},
                budget_cap_micro=1_000_000,
            )
        assert q_err.value.code == "SECURITY_VIOLATION"
    finally:
        pool.close()


def test_g17_01_to_04_three_level_lca_routing_and_missing_service_guards(
    fresh_db: dict[str, str],
    tmp_path: pathlib.Path,
) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        boot = bootstrap_company(pool, company_name="LcaTreeCo")
        founder_auth = authenticate_bearer(pool, boot.founder_token)

        # Build 3-level two-branch org tree: Root -> BranchA -> LeafA, Root -> BranchB -> LeafB
        branch_a = create_organization(
            pool, founder_auth, name="BranchA", org_code="branch-a",
            parent_id=boot.root_org_id, owner_principal_id=founder_auth.principal_id, mandate="branch a",
        )
        leaf_a = create_organization(
            pool, founder_auth, name="LeafA", org_code="leaf-a",
            parent_id=branch_a, owner_principal_id=founder_auth.principal_id, mandate="leaf a",
        )
        branch_b = create_organization(
            pool, founder_auth, name="BranchB", org_code="branch-b",
            parent_id=boot.root_org_id, owner_principal_id=founder_auth.principal_id, mandate="branch b",
        )
        leaf_b = create_organization(
            pool, founder_auth, name="LeafB", org_code="leaf-b",
            parent_id=branch_b, owner_principal_id=founder_auth.principal_id, mandate="leaf b",
        )

        # Reparent cycle prevention: setting BranchA's parent to its own descendant LeafA MUST fail!
        with pytest.raises(OpcError) as cyc:
            reparent_organization(pool, founder_auth, org_id=branch_a, new_parent_id=leaf_a, expected_version=0)
        assert cyc.value.code == "DATA_CONFLICT"

        # Verify exact LCA between LeafA and LeafB is Root with 4 hops
        with pool.tenant_transaction(boot.company_id) as conn:
            lca, path = compute_lca(conn, boot.company_id, leaf_a, leaf_b)
            assert lca == boot.root_org_id
            assert path == [leaf_a, branch_a, boot.root_org_id, branch_b, leaf_b]

        # Principals on each branch
        req_pid, req_tok = create_principal_with_token(
            pool, founder_auth, org_id=leaf_a, kind="agent",
            permissions=["org.route", "task.create", "task.verify", "read.basic"], label="leaf-a-req",
        )
        prov_pid, prov_tok = create_principal_with_token(
            pool, founder_auth, org_id=leaf_b, kind="agent",
            permissions=["step.claim", "task.submit", "task.verify", "artifact.seal", "artifact.register", "read.basic"], label="leaf-b-prov",
        )
        req_auth = authenticate_bearer(pool, req_tok)
        prov_auth = authenticate_bearer(pool, prov_tok)

        # Register service owned by LeafB
        register_service(
            pool, founder_auth,
            service_id="svc.mcp.procure", version="1.0",
            owner_org_id=leaf_b, owner_principal_id=prov_pid,
            data_return_scope="leaf-a-scope",
        )

        # Helper to make a task in DRAFT / READY / ACTIVE
        def _make_task(label: str, state: str):
            tid = uuid.uuid4()
            dl = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)
            register_task_contract(
                pool, founder_auth,
                contract_ref=f"c:{label}", goal_ref=f"g:{label}", plan_ref=f"p:{label}",
                verifier_id=founder_auth.principal_id,
            )
            create_task(
                pool, founder_auth,
                request_id=uuid.uuid4(), idempotency_key=f"ct:{label}", expected_version=0,
                task_id=tid, root_id=tid, parent_id=None, owner_id=req_pid,
                contract_ref=f"c:{label}", goal_ref=f"g:{label}", plan_ref=f"p:{label}", deadline=dl,
            )
            if state in ("READY", "ACTIVE", "CANCELLED"):
                ready_task(pool, founder_auth, task_id=tid, expected_version=0)
            if state == "ACTIVE":
                admit_run(
                    pool, founder_auth, task_id=tid, expected_task_version=1,
                    principal_id=req_pid, manifest_ref="m:v1", step_specs=[{"logical_key": "main"}],
                )
            elif state == "CANCELLED":
                cancel_task(pool, founder_auth, task_id=tid, reason="pre-cancelled")
            return tid

        # G17-01: Request existing cross-branch service -> full LCA path & sub-task under LeafB, return_to preserved,
        # provider RESULT stops at VERIFYING (cannot self-accept), requester's return_to verifier completes it!
        t_active = _make_task("g17-01", "ACTIVE")
        r1 = route_org_request(
            pool, req_auth,
            requesting_task_id=t_active, request_key="req-g17-01",
            source_org_id=leaf_a, target_service_id="svc.mcp.procure",
            dependency_kind="REQUIRED", return_to_principal_id=req_pid,
            payload={"need": "rss-mcp"},
        )
        assert r1["status"] == "DISPATCHED"
        assert r1["lca_org_id"] == str(boot.root_org_id)
        assert r1["provider_org_id"] == str(leaf_b)
        assert r1["return_to_principal_id"] == str(req_pid)
        assert r1["hop_count"] == 4
        assert r1["service_task_id"] is not None

        svc_tid = uuid.UUID(r1["service_task_id"])
        admit_run(
            pool, founder_auth, task_id=svc_tid, expected_task_version=0,
            principal_id=prov_pid, manifest_ref="m:svc:v1", step_specs=[{"logical_key": "deliver"}],
        )
        src_bytes = b'{"ok":true}'
        src_hash = hashlib.sha256(src_bytes).hexdigest()
        register_source_authority(
            pool, founder_auth,
            source_id="src:svc-proc", source_version="v1", source_hash=src_hash, rights_ref="rights:internal",
        )
        store = StagingStore(tmp_path / "staging")
        storage_ref = store.stage_bytes(
            pool, prov_auth,
            task_id=svc_tid, data=src_bytes, rights_ref="rights:internal", classification="INTERNAL",
            direct_sources=[{"source_id": "src:svc-proc", "source_version": "v1"}],
            ingestion_evidence_ref="ev:svc-deliver-1",
        )
        reg = register_artifact(
            pool, prov_auth,
            request_id=uuid.uuid4(), idempotency_key="art-svc-1", expected_version=0,
            task_id=svc_tid, logical_id=uuid.uuid4(),
            content_hash=src_hash, storage_ref=storage_ref,
            rights_ref="rights:internal", classification="INTERNAL", staging_store=store,
        )
        sub = submit_task_result(pool, prov_auth, task_id=svc_tid, artifact_id=uuid.UUID(reg["artifact_id"]))
        assert sub["task_status"] == "VERIFYING"

        # Provider MUST NOT self-accept its own delivery (M33 / G17-01)
        with pytest.raises(OpcError) as self_acc:
            accept_task_result(
                pool, prov_auth, task_id=svc_tid,
                submission_id=uuid.UUID(sub["submission_id"]), acceptance_ref="acc:self-illegal",
            )
        assert self_acc.value.code == "PERMISSION_DENIED"

        # Authorized requester verifier (return_to_principal_id) verifies and completes service task!
        done = accept_task_result(
            pool, req_auth, task_id=svc_tid,
            submission_id=uuid.UUID(sub["submission_id"]), acceptance_ref="acc:req-verified",
        )
        assert done["task_status"] == "COMPLETED"

        # G17-02: Missing REQUIRED service on ACTIVE parent -> parent transitions ACTIVE->BLOCKED ONCE, 0 sub-tasks, owner preserved!
        t_req_miss = _make_task("g17-02", "ACTIVE")
        r2 = route_org_request(
            pool, req_auth,
            requesting_task_id=t_req_miss, request_key="req-g17-02",
            source_org_id=leaf_a, target_service_id="svc.nonexistent",
            dependency_kind="REQUIRED", return_to_principal_id=req_pid,
            payload={},
        )
        assert r2["status"] == "MISSING_SERVICE"
        assert r2["service_task_id"] is None
        assert r2["parent_status"] == "BLOCKED"
        # Duplicate delivery is strictly idempotent
        r2_dup = route_org_request(
            pool, req_auth,
            requesting_task_id=t_req_miss, request_key="req-g17-02",
            source_org_id=leaf_a, target_service_id="svc.nonexistent",
            dependency_kind="REQUIRED", return_to_principal_id=req_pid,
            payload={},
        )
        assert r2_dup["request_id"] == r2["request_id"]
        with pool.tenant_transaction(boot.company_id) as conn:
            st, own = conn.execute("SELECT status, owner_id FROM opc.task WHERE id = %s", (t_req_miss,)).fetchone()
            assert st == "BLOCKED" and own == req_pid
            sub_cnt = conn.execute("SELECT count(*) FROM opc.task WHERE parent_id = %s", (t_req_miss,)).fetchone()[0]
            assert sub_cnt == 0

        # G17-03: Missing OPTIONAL service on ACTIVE parent -> parent stays ACTIVE, 0 sub-tasks!
        t_opt_miss = _make_task("g17-03", "ACTIVE")
        r3 = route_org_request(
            pool, req_auth,
            requesting_task_id=t_opt_miss, request_key="req-g17-03",
            source_org_id=leaf_a, target_service_id="svc.optional.missing",
            dependency_kind="OPTIONAL", return_to_principal_id=req_pid,
            payload={},
        )
        assert r3["status"] == "MISSING_SERVICE"
        assert r3["parent_status"] == "ACTIVE"
        assert r3["service_task_id"] is None

        # G17-04: Missing REQUIRED service on READY parent -> stays READY and blocks run.admit; on CANCELLED -> stays CANCELLED!
        t_ready = _make_task("g17-04-ready", "READY")
        r4_ready = route_org_request(
            pool, req_auth,
            requesting_task_id=t_ready, request_key="req-g17-04-r",
            source_org_id=leaf_a, target_service_id="svc.still.missing",
            dependency_kind="REQUIRED", return_to_principal_id=req_pid,
            payload={},
        )
        assert r4_ready["parent_status"] == "READY"
        with pytest.raises(OpcError) as admit_blocked:
            admit_run(
                pool, founder_auth, task_id=t_ready, expected_task_version=1,
                principal_id=req_pid, manifest_ref="m:v1", step_specs=[{"logical_key": "s1"}],
            )
        assert admit_blocked.value.code == "DATA_CONFLICT"

        t_cancelled = _make_task("g17-04-cancel", "CANCELLED")
        r4_cancel = route_org_request(
            pool, req_auth,
            requesting_task_id=t_cancelled, request_key="req-g17-04-c",
            source_org_id=leaf_a, target_service_id="svc.still.missing",
            dependency_kind="REQUIRED", return_to_principal_id=req_pid,
            payload={},
        )
        assert r4_cancel["parent_status"] == "CANCELLED"
    finally:
        pool.close()
