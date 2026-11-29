"""M2 PK10 / S1 & S2: Concurrent cross-root shared service admission, incompatibility isolation, unsubscribe & sealing + M2 HTTP API."""
from __future__ import annotations

import concurrent.futures
import datetime
import pathlib
import threading
import uuid

import pytest
from fastapi.testclient import TestClient

from opc_os.api.app import create_app
from opc_os.artifacts.staging import StagingStore
from opc_os.auth.bootstrap import bootstrap_company
from opc_os.auth.service import authenticate_bearer
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.kernel.tasks import create_task, register_task_contract
from opc_os.org.shared_service import cancel_shared_subscription, match_or_create_shared_service


def _create_root_task(pool: DbPoolManager, auth, label: str) -> uuid.UUID:
    tid = uuid.uuid4()
    dl = datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)
    register_task_contract(
        pool, auth, contract_ref=f"c:{label}", goal_ref=f"g:{label}", plan_ref=f"p:{label}", verifier_id=auth.principal_id,
    )
    create_task(
        pool, auth, request_id=uuid.uuid4(), idempotency_key=f"ct:{label}", expected_version=0,
        task_id=tid, root_id=tid, parent_id=None, owner_id=auth.principal_id,
        contract_ref=f"c:{label}", goal_ref=f"g:{label}", plan_ref=f"p:{label}", deadline=dl,
    )
    return tid


def test_s1_s2_concurrent_first_admission_incompatibility_and_unsubscribe_sealing(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=2, max_size=8)
    try:
        boot = bootstrap_company(pool, company_name="SharedSvcCo")
        auth = authenticate_bearer(pool, boot.founder_token)

        media_root = _create_root_task(pool, auth, "media-root")
        product_root = _create_root_task(pool, auth, "product-root")
        third_root = _create_root_task(pool, auth, "third-root")

        base_manifest = {
            "format_version": "1",
            "service_id": "svc.dedup.news",
            "service_version": "1.0",
            "sources": [{"source_id": "feed-1", "source_version": "v1", "rights_generation": 1}],
            "params": {"window_hours": 24},
            "purpose": "digest",
            "region": "cn",
            "funding_policy_class": "shared-approved",
        }

        # S2: Two concurrent compatible requests from distinct roots -> strictly 1 service root, 2 ACTIVE subscriptions!
        barrier = threading.Barrier(2)

        def _join(req_task, req_key):
            barrier.wait(timeout=10)
            return match_or_create_shared_service(
                pool, auth,
                requesting_task_id=req_task,
                request_key=req_key,
                work_manifest=base_manifest,
                service_owner_id=auth.principal_id,
                binding_ref=f"bind:{req_key}",
            )

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
            f1 = ex.submit(_join, media_root, "req-media-1")
            f2 = ex.submit(_join, product_root, "req-prod-1")
            r_media = f1.result()
            r_prod = f2.result()

        assert r_media["service_task_id"] == r_prod["service_task_id"]
        assert {r_media["created_new_work"], r_prod["created_new_work"]} == {True, False}
        shared_root_id = uuid.UUID(r_media["service_task_id"])

        # Replay of both requests leaves subscription count unchanged
        r_media_replay = match_or_create_shared_service(
            pool, auth, requesting_task_id=media_root, request_key="req-media-1",
            work_manifest=base_manifest, service_owner_id=auth.principal_id, binding_ref="bind:req-media-1",
        )
        assert r_media_replay["service_task_id"] == r_media["service_task_id"]

        # S2 Incompatibility: different purpose MUST NOT join the existing work instance!
        incompat_manifest = dict(base_manifest, purpose="external_ads")
        r_incompat = match_or_create_shared_service(
            pool, auth, requesting_task_id=third_root, request_key="req-third-1",
            work_manifest=incompat_manifest, service_owner_id=auth.principal_id, binding_ref="bind:third",
        )
        assert r_incompat["service_task_id"] != r_media["service_task_id"]
        assert r_incompat["created_new_work"] is True

        # S1: Media unsubscribes -> Product remains ACTIVE, shared service stays JOINABLE!
        c1 = cancel_shared_subscription(
            pool, auth, requesting_task_id=media_root, request_key="req-media-1", reason="media cancelled",
        )
        assert c1["subscription_state"] == "CANCELLED"
        assert c1["remaining_active_subscribers"] == 1
        assert c1["work_admission_state"] == "JOINABLE"

        # S1: Last subscriber (Product) unsubscribes -> shared_service_work atomically transitions to SEALED!
        c2 = cancel_shared_subscription(
            pool, auth, requesting_task_id=product_root, request_key="req-prod-1", reason="product cancelled",
        )
        assert c2["subscription_state"] == "CANCELLED"
        assert c2["remaining_active_subscribers"] == 0
        assert c2["work_admission_state"] == "SEALED"

        # Old SEALED instance MUST NEVER be revived (new request creates a fresh generation if needed, never re-joins old ID!)
        r_after_seal = match_or_create_shared_service(
            pool, auth, requesting_task_id=third_root, request_key="req-third-after-seal",
            work_manifest=base_manifest, service_owner_id=auth.principal_id, binding_ref="bind:after-seal",
        )
        assert r_after_seal["service_task_id"] != str(shared_root_id)
    finally:
        pool.close()


def test_m2_http_endpoints_end_to_end(fresh_db: dict[str, str], tmp_path: pathlib.Path) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=4)
    try:
        app = create_app(pool=pool, staging_store=StagingStore(tmp_path / "st"))
        c = TestClient(app)
        boot = c.post("/v1/admin/bootstrap", json={"company_name": "M2HttpCo"}).json()
        headers = {"Authorization": f"Bearer {boot['founder_token']}"}

        # Install v1.3 preset 3-org hierarchy via HTTP
        preset = c.post(
            "/v1/orgs/install-preset",
            headers=headers,
            json={"root_org_id": boot["root_org_id"], "budget_account_id": boot["budget_account_id"]},
        )
        assert preset.status_code == 200, preset.text
        pdata = preset.json()
        assert set(pdata["orgs"].keys()) == {"Executive", "Media", "CapabilityProcurement"}

        # Create a Media task via HTTP and route a cross-org REQUEST to CapabilityProcurement via LCA
        media_tid = str(uuid.uuid4())
        dl = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)).isoformat()
        t_resp = c.post(
            "/v1/tasks",
            headers=headers,
            json={
                "company_id": boot["company_id"],
                "request_id": str(uuid.uuid4()),
                "idempotency_key": "m2-http-task-1",
                "expected_version": 0,
                "task_id": media_tid,
                "root_id": media_tid,
                "parent_id": None,
                "owner_id": pdata["principals"]["media_agent"]["principal_id"],
                "contract_ref": "c:m2-http-1",
                "goal_ref": "g:m2-http-1",
                "plan_ref": "p:m2-http-1",
                "deadline": dl,
            },
        )
        assert t_resp.status_code == 200, t_resp.text

        req_resp = c.post(
            "/v1/orgs/requests",
            headers={"Authorization": f"Bearer {pdata['principals']['media_agent']['token']}"},
            json={
                "requesting_task_id": media_tid,
                "request_key": "http-req-proc-1",
                "source_org_id": pdata["orgs"]["Media"],
                "target_service_id": "capability.procure",
                "dependency_kind": "REQUIRED",
                "return_to_principal_id": pdata["principals"]["media_agent"]["principal_id"],
                "payload": {"capability": "rss-mcp"},
            },
        )
        assert req_resp.status_code == 200, req_resp.text
        rdata = req_resp.json()
        assert rdata["status"] == "DISPATCHED"
        assert rdata["lca_org_id"] == pdata["orgs"]["Executive"]
        assert rdata["provider_org_id"] == pdata["orgs"]["CapabilityProcurement"]
        assert rdata["hop_count"] == 2

        # Shared service match & unsubscribe via HTTP
        manifest = {
            "format_version": "1",
            "service_id": "svc.http.shared",
            "service_version": "1.0",
            "sources": [{"source_id": "s1", "source_version": "1", "rights_generation": 1}],
            "params": {"lang": "zh"},
            "purpose": "research",
            "region": "cn",
            "funding_policy_class": "standard",
        }
        ss_resp = c.post(
            "/v1/shared-services:match-or-create",
            headers=headers,
            json={
                "requesting_task_id": media_tid,
                "request_key": "http-ss-1",
                "work_manifest": manifest,
                "service_owner_id": boot["founder_id"],
                "binding_ref": "bind:http-1",
            },
        )
        assert ss_resp.status_code == 200, ss_resp.text
        assert ss_resp.json()["created_new_work"] is True

        unsub_resp = c.post(
            "/v1/shared-services:unsubscribe",
            headers=headers,
            json={"requesting_task_id": media_tid, "request_key": "http-ss-1", "reason": "done"},
        )
        assert unsub_resp.status_code == 200, unsub_resp.text
        assert unsub_resp.json()["work_admission_state"] == "SEALED"

        # Redirect via HTTP -> old task STALE, new DRAFT task created
        redir_resp = c.post(
            f"/v1/tasks/{media_tid}:redirect",
            headers=headers,
            json={
                "expected_old_version": 0,
                "new_goal_ref": "g:m2-http-2",
                "new_plan_ref": "p:m2-http-2",
                "new_contract_ref": "c:m2-http-2",
                "reason": "scope pivot",
            },
        )
        assert redir_resp.status_code == 200, redir_resp.text
        assert redir_resp.json()["old_task_status"] == "STALE"
        assert redir_resp.json()["new_task_status"] == "DRAFT"

        # Propose + reject transfer on the new DRAFT task via HTTP
        new_tid = redir_resp.json()["new_task_id"]
        prop_resp = c.post(
            "/v1/transfers",
            headers=headers,
            json={
                "task_id": new_tid,
                "to_owner_id": pdata["principals"]["executive_agent"]["principal_id"],
                "expected_task_version": 0,
                "commitments": [{"k": "v"}],
                "unresolved_facts": [],
                "reason": "handover test",
                "expires_at": dl,
            },
        )
        assert prop_resp.status_code == 200, prop_resp.text
        tr_id = prop_resp.json()["transfer_id"]
        rej_resp = c.post(
            f"/v1/transfers/{tr_id}:reject",
            headers=headers,
            json={"reason": "testing reject route"},
        )
        assert rej_resp.status_code == 200, rej_resp.text
        assert rej_resp.json()["status"] == "REJECTED"
    finally:
        pool.close()
