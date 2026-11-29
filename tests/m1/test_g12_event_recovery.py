"""M1 G12: Authorized event subscriptions, immutable baseline paging, stream mapping race, 409 rebase_required & ReadResult ACL."""
from __future__ import annotations

import concurrent.futures
import datetime
import threading
import uuid

import pytest

from opc_os.auth.bootstrap import bootstrap_company, create_principal_with_token
from opc_os.auth.service import authenticate_bearer, issue_grant, revoke_grant
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.kernel.events import (
    open_subscription,
    project_outbox_to_stream,
    read_baseline,
    read_event_stream,
    read_result,
)
from opc_os.kernel.tasks import create_task, register_task_contract


def test_g12_subscription_baseline_stream_replay_and_revocation_rebase(fresh_db: dict[str, str]) -> None:
    pool = DbPoolManager(fresh_db["app_dsn"], min_size=2, max_size=8)
    try:
        boot = bootstrap_company(pool, company_name="StreamCo")
        founder_auth = authenticate_bearer(pool, boot.founder_token)
        reader_id, reader_tok = create_principal_with_token(
            pool, founder_auth, org_id=boot.root_org_id, kind="service",
            permissions=["read.basic", "read.events"], label="console-reader",
        )
        other_id, other_tok = create_principal_with_token(
            pool, founder_auth, org_id=boot.root_org_id, kind="service",
            permissions=["read.basic", "read.events"], label="other-reader",
        )
        reader_auth = authenticate_bearer(pool, reader_tok)
        other_auth = authenticate_bearer(pool, other_tok)

        now = datetime.datetime.now(datetime.timezone.utc)
        grant_id = issue_grant(
            pool, founder_auth,
            principal_id=reader_id,
            scope_ref="events.tasks",
            purpose="read",
            expires_at=now + datetime.timedelta(hours=2),
        )
        # Seed a task so there's baseline state + result_ref
        register_task_contract(
            pool, founder_auth,
            contract_ref="c:1", goal_ref="g:1", plan_ref="p:1", verifier_id=reader_id,
        )
        t1 = uuid.uuid4()
        ct1 = create_task(
            pool, founder_auth,
            request_id=uuid.uuid4(), idempotency_key="ct-1", expected_version=0,
            task_id=t1, root_id=t1, parent_id=None, owner_id=founder_auth.principal_id,
            contract_ref="c:1", goal_ref="g:1", plan_ref="p:1",
            deadline=now + datetime.timedelta(hours=4),
        )

        # Open subscription -> returns opaque stream_id, baseline_ref, page_cursor, event_cursor
        sub = open_subscription(
            pool, reader_auth,
            request_id=uuid.uuid4(),
            idempotency_key="sub-1",
            scope_ref="events.tasks",
            purpose="read",
            filter_ref="all",
            consumer_kind="facts",
        )
        stream_id = uuid.UUID(sub["stream_id"])
        baseline_id = uuid.UUID(sub["baseline_ref"])

        # Same idempotency key returns identical subscription
        sub_replay = open_subscription(
            pool, reader_auth,
            request_id=uuid.uuid4(),
            idempotency_key="sub-1",
            scope_ref="events.tasks",
            purpose="read",
            filter_ref="all",
            consumer_kind="facts",
        )
        assert sub_replay["stream_id"] == sub["stream_id"]
        assert sub_replay["baseline_ref"] == sub["baseline_ref"]

        # Read baseline page 1 -> complete=True, immutable content
        page1 = read_baseline(pool, reader_auth, baseline_ref=sub["baseline_ref"], page_cursor=sub["page_cursor"])
        assert page1["complete"] is True
        assert page1["page_no"] == 1

        # Another principal attempting to steal reader's cursor MUST be denied (invisible)
        with pytest.raises(OpcError) as stolen:
            read_baseline(pool, other_auth, baseline_ref=sub["baseline_ref"], page_cursor=sub["page_cursor"])
        assert stolen.value.code == "PERMISSION_DENIED"

        # Produce a new task event AFTER the baseline cutpoint
        t2 = uuid.uuid4()
        create_task(
            pool, founder_auth,
            request_id=uuid.uuid4(), idempotency_key="ct-2", expected_version=0,
            task_id=t2, root_id=t2, parent_id=None, owner_id=founder_auth.principal_id,
            contract_ref="c:1", goal_ref="g:1", plan_ref="p:1",
            deadline=now + datetime.timedelta(hours=4),
        )

        # Two concurrent projectors map the same new outbox events -> single delivery row, same stream_sequence!
        barrier = threading.Barrier(2)

        def _proj():
            barrier.wait(timeout=10)
            return project_outbox_to_stream(pool, boot.company_id, stream_id)

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
            f1 = ex.submit(_proj)
            f2 = ex.submit(_proj)
            p1 = f1.result()
            p2 = f2.result()
        assert max(p1, p2) >= 1

        # Read event stream from event cursor -> receives post-cutpoint event with stream_sequence=1
        ev_page = read_event_stream(pool, reader_auth, cursor=sub["cursor"], limit=50)
        assert len(ev_page["events"]) >= 1
        assert ev_page["events"][0]["stream_sequence"] == 1
        # Must NOT leak internal source_sequence
        assert "source_sequence" not in ev_page["events"][0]

        # ReadResult resolves opaque result_ref for authorized principal, masks unknown/unauthorized identically
        res_view = read_result(pool, founder_auth, result_ref=ct1["result_ref"])
        assert res_view["status"] == "DRAFT"
        with pytest.raises(OpcError) as missing:
            read_result(pool, founder_auth, result_ref="opaque:does-not-exist")
        assert missing.value.code == "PERMISSION_DENIED"

        # Now revoke reader's grant and issue a fresh grant -> scope_generation bumped -> old cursor MUST return 409 rebase_required!
        revoke_grant(pool, founder_auth, grant_id=grant_id, reason="scope change")
        issue_grant(
            pool, founder_auth,
            principal_id=reader_id,
            scope_ref="events.tasks",
            purpose="read",
            expires_at=now + datetime.timedelta(hours=3),
        )
        with pytest.raises(OpcError) as rebase_exc:
            read_event_stream(pool, reader_auth, cursor=sub["cursor"], limit=50)
        assert rebase_exc.value.http_status == 409
        assert "rebase_required" in rebase_exc.value.detail_ref
    finally:
        pool.close()
