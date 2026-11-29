"""M1 PK09 End-to-End Acceptance Suite: Full 17-endpoint HTTP API, ModelGateway official pricing, MCP Gateway & M1 Acceptance Sequence."""
from __future__ import annotations

import datetime
import hashlib
import pathlib
import uuid

import yaml
from fastapi.testclient import TestClient

from opc_os.api.app import create_app
from opc_os.artifacts.registry import register_source_authority
from opc_os.artifacts.staging import StagingStore
from opc_os.auth.bootstrap import bootstrap_company, create_principal_with_token
from opc_os.auth.service import authenticate_bearer, issue_grant
from opc_os.billing.accounts import create_root_envelope
from opc_os.billing.pricing import register_model_price
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.gateways.mcp_gateway import McpGateway, quarantine_capability, register_capability
from opc_os.gateways.model_gateway import DeterministicStubAdapter, ModelGateway
from opc_os.scheduler.harness import SingleTaskHarness
import pytest


def test_fastapi_implements_all_17_spec_openapi_routes(fresh_db: dict[str, str], tmp_path: pathlib.Path) -> None:
    spec_path = pathlib.Path(__file__).resolve().parents[2] / "docs" / "spec-v1.3.2" / "engineering" / "OPENAPI.yaml"
    spec = yaml.safe_load(spec_path.read_text(encoding="utf-8"))
    expected = set()
    for p, methods in spec["paths"].items():
        for m in methods:
            expected.add((m.upper(), p))

    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=2)
    try:
        app = create_app(pool=pool, staging_store=StagingStore(tmp_path / "st"))
        actual = set()
        for r in app.routes:
            path = getattr(r, "path", "")
            norm_path = path.replace(":path}", "}")
            for m in getattr(r, "methods", set()) or set():
                actual.add((m.upper(), norm_path))
        missing = expected - actual
        assert missing == set(), f"Missing OpenAPI 3.1 routes in FastAPI app: {missing}"
    finally:
        pool.close()


def test_m1_end_to_end_acceptance_sequence_with_official_pricing_and_http_api(
    fresh_db: dict[str, str], tmp_path: pathlib.Path,
) -> None:
    """Executes the full TASK_ADMISSION_AND_ACCEPTANCE.md M1 sequence + FastAPI OpenAPI 3.1 HTTP endpoints."""
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=1, max_size=8)
    staging = StagingStore(tmp_path / "staging")
    try:
        # 1. No-model bootstrap via FastAPI HTTP API (/health + /v1/admin/bootstrap)
        app = create_app(pool=pool, staging_store=staging)
        client = TestClient(app)

        health = client.get("/health")
        assert health.status_code == 200
        assert health.json()["status"] == "ok"

        boot_resp = client.post(
            "/v1/admin/bootstrap",
            json={
                "company_name": "OPC Foundation Co",
                "initial_budget_limit": 50_000_000,
                "unit": "micro-USD",
                "weekly_founder_minutes_cap": 45,
            },
        )
        assert boot_resp.status_code == 200
        boot_data = boot_resp.json()
        company_id = uuid.UUID(boot_data["company_id"])
        founder_tok = boot_data["founder_token"]
        founder_headers = {"Authorization": f"Bearer {founder_tok}"}
        founder_auth = authenticate_bearer(pool, founder_tok)

        # Create distinct Worker and Independent Verifier principals
        worker_id, worker_tok = create_principal_with_token(
            pool, founder_auth, org_id=uuid.UUID(boot_data["root_org_id"]), kind="agent",
            permissions=["step.claim", "task.submit", "artifact.seal", "artifact.register", "artifact.read", "finance.fact", "finance.allocate", "finance.finalize", "read.basic"],
            label="worker-gpt5-mini",
        )
        verifier_id, verifier_tok = create_principal_with_token(
            pool, founder_auth, org_id=uuid.UUID(boot_data["root_org_id"]), kind="agent",
            permissions=["task.verify", "artifact.read", "read.basic"],
            label="verifier-claude",
        )
        worker_auth = authenticate_bearer(pool, worker_tok)
        verifier_auth = authenticate_bearer(pool, verifier_tok)

        # 2. Register official model pricing (gpt-5-mini) via HTTP
        price_resp = client.post(
            "/v1/admin/pricing",
            headers=founder_headers,
            json={
                "provider": "openai",
                "model_name": "gpt-5-mini",
                "price_version": 1,
                "unit": "micro-USD",
                "input_per_million_micro": 250_000,
                "output_per_million_micro": 2_000_000,
                "cached_input_per_million_micro": 25_000,
            },
        )
        assert price_resp.status_code == 200

        # 3. Register authoritative source & MCP capability
        src_hash = hashlib.sha256(b"brief:verified-source").hexdigest()
        register_source_authority(
            pool, founder_auth, source_id="brief-1", source_version="v1", source_hash=src_hash, rights_ref="rights:brief:v1",
        )
        register_capability(
            pool, founder_auth, capability_ref="opc_task_create", version="1.0.0", kind="mcp_tool",
        )

        # 4. Run full M1 SingleTaskHarness with ModelGateway (official pricing reserve -> call -> settle -> finalize)
        model_gw = ModelGateway(
            pool=pool,
            adapters={
                "openai": DeterministicStubAdapter(
                    provider="openai",
                    fixed_output="Verified M1 deliverable body",
                    input_tokens=2000,
                    output_tokens=1000,
                ),
            },
        )
        harness = SingleTaskHarness(pool=pool, staging_store=staging, model_gateway=model_gw)
        chain = harness.run_verified_single_task(
            founder_auth=founder_auth,
            worker_auth=worker_auth,
            verifier_auth=verifier_auth,
            budget_account_id=uuid.UUID(boot_data["budget_account_id"]),
            budget_cap=5_000_000,
            goal_ref="goal:m1:acceptance",
            plan_ref="plan:m1:acceptance",
            source_id="brief-1",
            source_version="v1",
            provider="openai",
            model_name="gpt-5-mini",
        )
        # Verify complete traceable M1 evidence chain!
        assert chain["task_status"] == "COMPLETED"
        assert chain["acceptance_ref"].startswith("acc:")
        # 2000 * 250_000/1M + 1000 * 2_000_000/1M = 500 + 2000 = 2500 micro-USD
        assert chain["model_cost_micro"] == 2500
        assert chain["model_unit"] == "micro-USD"

        # 5. Verify HTTP API endpoints strictly conform to OpenAPI 3.1 + reject malformed duplicate-key JSON
        dup_resp = client.post(
            "/v1/tasks",
            headers={**founder_headers, "Content-Type": "application/json"},
            content=b'{"company_id":"' + str(company_id).encode() + b'","company_id":"' + str(company_id).encode() + b'"}',
        )
        assert dup_resp.status_code == 400
        assert dup_resp.json()["code"] == "INVALID_REQUEST"

        # Valid CreateTask via HTTP POST /v1/tasks & ReadResult via GET /v1/results/{result_ref}
        http_task_id = str(uuid.uuid4())
        deadline = (datetime.datetime.now(datetime.timezone.utc) + datetime.timedelta(hours=4)).isoformat()
        ct_resp = client.post(
            "/v1/tasks",
            headers=founder_headers,
            json={
                "company_id": str(company_id),
                "request_id": str(uuid.uuid4()),
                "idempotency_key": "http-ct-1",
                "expected_version": 0,
                "task_id": http_task_id,
                "root_id": http_task_id,
                "parent_id": None,
                "owner_id": str(founder_auth.principal_id),
                "contract_ref": "contract:http:1",
                "goal_ref": "goal:http:1",
                "plan_ref": "plan:http:1",
                "deadline": deadline,
            },
        )
        assert ct_resp.status_code == 200
        res_ref = ct_resp.json()["result_ref"]
        rr_resp = client.get(f"/v1/results/{res_ref}", headers=founder_headers)
        assert rr_resp.status_code == 200
        assert rr_resp.json()["status"] == "DRAFT"

        # 6. Verify MCP Gateway executes built-in opc_task_create matching MCP_TOOL_CONTRACT.json & rejects quarantined tools
        mcp = McpGateway(pool=pool, staging_store=staging)
        mcp_task_id = str(uuid.uuid4())
        mcp_out = mcp.invoke_tool(
            founder_auth,
            tool_name="opc_task_create",
            arguments={
                "company_id": str(company_id),
                "request_id": str(uuid.uuid4()),
                "idempotency_key": "mcp-ct-1",
                "expected_version": 0,
                "task_id": mcp_task_id,
                "root_id": mcp_task_id,
                "parent_id": None,
                "owner_id": str(founder_auth.principal_id),
                "contract_ref": "contract:mcp:1",
                "goal_ref": "goal:mcp:1",
                "plan_ref": "plan:mcp:1",
                "deadline": deadline,
            },
        )
        assert mcp_out["status"] == "DRAFT"

        # Quarantining MCP capability immediately blocks invocation with SECURITY_VIOLATION
        quarantine_capability(pool, founder_auth, capability_ref="opc_task_create", version="1.0.0", reason="drill")
        with pytest.raises(OpcError) as q_exc:
            mcp.invoke_tool(
                founder_auth,
                tool_name="opc_task_create",
                arguments={
                    "company_id": str(company_id),
                    "request_id": str(uuid.uuid4()),
                    "idempotency_key": "mcp-ct-quarantined",
                    "expected_version": 0,
                    "task_id": str(uuid.uuid4()),
                    "root_id": mcp_task_id,
                    "parent_id": mcp_task_id,
                    "owner_id": str(founder_auth.principal_id),
                    "contract_ref": "contract:mcp:2",
                    "goal_ref": "goal:mcp:2",
                    "plan_ref": "plan:mcp:2",
                    "deadline": deadline,
                },
            )
        assert q_exc.value.code == "SECURITY_VIOLATION"

        # 7. Verify OpenSubscription -> ReadBaseline -> ReadEventStream over HTTP
        now = datetime.datetime.now(datetime.timezone.utc)
        issue_grant(
            pool, founder_auth, principal_id=founder_auth.principal_id,
            scope_ref="events.all", purpose="read", expires_at=now + datetime.timedelta(hours=2),
        )
        sub_resp = client.post(
            "/v1/event-subscriptions",
            headers=founder_headers,
            json={
                "request_id": str(uuid.uuid4()),
                "idempotency_key": "http-sub-1",
                "scope_ref": "events.all",
                "purpose": "read",
                "filter_ref": "all",
                "consumer_kind": "facts",
            },
        )
        assert sub_resp.status_code == 200
        sub_json = sub_resp.json()
        base_resp = client.get(
            f"/v1/event-baselines/{sub_json['baseline_ref']}",
            headers=founder_headers,
            params={"page_cursor": sub_json["page_cursor"]},
        )
        assert base_resp.status_code == 200
        assert base_resp.json()["complete"] is True

        ev_resp = client.get(
            "/v1/events",
            headers=founder_headers,
            params={"cursor": sub_json["cursor"]},
        )
        assert ev_resp.status_code == 200
        assert "events" in ev_resp.json()
    finally:
        pool.close()
