"""Authorized event subscriptions, immutable baseline pagination, stream recovery, and opaque ReadResult (G12 / READ_AND_RECOVER.md)."""
from __future__ import annotations

import datetime
import json
import uuid
from typing import Any

from psycopg.rows import dict_row

from opc_os.auth.service import AuthContext, get_scope_generation, require_permission, verify_grant_chain
from opc_os.canonical import canonical_sha256
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError


def open_subscription(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    request_id: uuid.UUID,
    idempotency_key: str,
    scope_ref: str,
    purpose: str,
    filter_ref: str,
    consumer_kind: str = "facts",
    ttl_seconds: int = 3600,
    page_size: int = 50,
    checkpoint_ref: str | None = None,
) -> dict[str, Any]:
    """POST /v1/event-subscriptions: open consistent cutpoint subscription, immutable baseline pages & opaque cursors."""
    require_permission(auth, "read.events")
    if consumer_kind not in ("facts", "projection"):
        raise OpcError("INVALID_REQUEST", f"Invalid consumer_kind: {consumer_kind}")

    req_hash = canonical_sha256(
        {
            "operation": "OpenSubscription",
            "scope_ref": scope_ref,
            "purpose": purpose,
            "filter_ref": filter_ref,
            "consumer_kind": consumer_kind,
            "checkpoint_ref": checkpoint_ref,
        }
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        # Verify current grant chain before opening or replaying
        verify_grant_chain(guard.conn, guard.company_id, auth.principal_id, scope_ref, purpose)
        scope_gen = get_scope_generation(guard.conn, guard.company_id, auth.principal_id, scope_ref)

        # Idempotency check directly on subscription_stream(company_id, principal_id, idem_key)
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT s.stream_id, s.request_hash, s.scope_generation, s.expires_at,
                       b.baseline_id, b.snapshot_ref, b.ledger_watermark, b.page_count
                FROM opc.subscription_stream s
                JOIN opc.subscription_baseline b ON (b.company_id, b.stream_id) = (s.company_id, s.stream_id)
                WHERE s.company_id = %s AND s.principal_id = %s AND s.idem_key = %s
                """,
                (guard.company_id, auth.principal_id, idempotency_key),
            )
            existing = cur.fetchone()
        if existing is not None:
            if existing["request_hash"] != req_hash:
                raise OpcError("DATA_CONFLICT", "Subscription idempotency_key reused with different parameters")
            cursors = guard.conn.execute(
                """
                SELECT kind, token FROM opc.subscription_cursor
                WHERE company_id = %s AND stream_id = %s AND baseline_id = %s
                ORDER BY position ASC
                """,
                (guard.company_id, existing["stream_id"], existing["baseline_id"]),
            ).fetchall()
            page_tok = next((str(t) for k, t in cursors if k == "page"), None)
            event_tok = next((str(t) for k, t in cursors if k == "events"), None)
            return {
                "stream_id": str(existing["stream_id"]),
                "baseline_ref": str(existing["baseline_id"]),
                "snapshot_ref": existing["snapshot_ref"],
                "ledger_watermark": str(existing["ledger_watermark"]),
                "page_count": int(existing["page_count"]),
                "page_cursor": page_tok,
                "cursor": event_tok,
                "expires_at": existing["expires_at"].isoformat(),
            }

        cut_source = guard.state.event_seq
        stream_id = uuid.uuid4()
        baseline_id = uuid.uuid4()
        watermark_id = uuid.uuid4()
        expires_at = guard.conn.execute(
            "SELECT clock_timestamp() + make_interval(secs => %s)",
            (ttl_seconds,),
        ).fetchone()[0]

        # Build consistent snapshot & facts up to cut_source from authoritative tables
        tasks_rows = guard.conn.execute(
            "SELECT id, status, version, contract_ref FROM opc.task WHERE company_id = %s ORDER BY id",
            (guard.company_id,),
        ).fetchall()
        pending_actions = guard.conn.execute(
            """
            SELECT id, state, version FROM opc.action_intent
            WHERE company_id = %s AND state IN ('DISPATCH_INTENT', 'DISPATCHED', 'UNKNOWN', 'MANUAL_REVIEW')
            ORDER BY id
            """,
            (guard.company_id,),
        ).fetchall()
        fact_rows = guard.conn.execute(
            """
            SELECT id, fact_kind, provider_account, fact_key, state, applied_ref
            FROM opc.provider_fact_inbox
            WHERE company_id = %s
            ORDER BY recorded_at, id
            """,
            (guard.company_id,),
        ).fetchall()

        all_items = [
            {"kind": "task", "id": str(r[0]), "status": r[1], "version": int(r[2]), "contract_ref": r[3]}
            for r in tasks_rows
        ] + [
            {"kind": "pending_action", "id": str(r[0]), "state": r[1], "version": int(r[2])}
            for r in pending_actions
        ] + [
            {
                "kind": "provider_fact",
                "id": str(r[0]),
                "fact_kind": r[1],
                "provider_account": r[2],
                "fact_key": r[3],
                "state": r[4],
                "applied_ref": r[5],
            }
            for r in fact_rows
        ]

        # Partition into >= 1 immutable page(s)
        chunks = [all_items[i : i + page_size] for i in range(0, len(all_items), page_size)] or [[]]
        page_count = len(chunks)
        snapshot_ref = f"snap:{baseline_id}"
        manifest_ref = f"manifest:{baseline_id}"

        # Insert stream -> baseline -> pages -> cursors (circular FK is DEFERRABLE INITIALLY DEFERRED)
        guard.conn.execute(
            """
            INSERT INTO opc.subscription_stream
              (company_id, stream_id, principal_id, idem_key, request_hash, scope_ref, purpose, filter_ref,
               consumer_kind, scope_generation, cut_source, scanned_source, last_visible, expires_at)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, 0, %s)
            """,
            (
                guard.company_id,
                stream_id,
                auth.principal_id,
                idempotency_key,
                req_hash,
                scope_ref,
                purpose,
                filter_ref,
                consumer_kind,
                scope_gen,
                cut_source,
                cut_source,
                expires_at,
            ),
        )
        guard.conn.execute(
            """
            INSERT INTO opc.subscription_baseline
              (company_id, stream_id, baseline_id, snapshot_ref, ledger_watermark, checkpoint_ref, manifest_ref, page_count)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
            """,
            (guard.company_id, stream_id, baseline_id, snapshot_ref, watermark_id, checkpoint_ref, manifest_ref, page_count),
        )

        for idx, chunk in enumerate(chunks, start=1):
            page_payload = {
                "baseline_ref": str(baseline_id),
                "page_no": idx,
                "page_count": page_count,
                "items": chunk,
                "complete": idx == page_count,
            }
            page_ref = f"bpage:{baseline_id}:{idx}"
            page_hash = canonical_sha256(page_payload)
            guard.conn.execute(
                """
                INSERT INTO opc.baseline_page_content (company_id, page_ref, content)
                VALUES (%s, %s, %s::jsonb)
                """,
                (guard.company_id, page_ref, json.dumps(page_payload)),
            )
            guard.conn.execute(
                """
                INSERT INTO opc.baseline_page (company_id, baseline_id, page_no, page_ref, content_hash)
                VALUES (%s, %s, %s, %s, %s)
                """,
                (guard.company_id, baseline_id, idx, page_ref, page_hash),
            )

        page_cursor_token = uuid.uuid4()
        event_cursor_token = uuid.uuid4()
        guard.conn.execute(
            """
            INSERT INTO opc.subscription_cursor
              (company_id, token, stream_id, baseline_id, kind, position, expires_at)
            VALUES (%s, %s, %s, %s, 'page', 1, %s),
                   (%s, %s, %s, %s, 'events', 0, %s)
            """,
            (
                guard.company_id,
                page_cursor_token,
                stream_id,
                baseline_id,
                expires_at,
                guard.company_id,
                event_cursor_token,
                stream_id,
                baseline_id,
                expires_at,
            ),
        )
        guard.record_audit(auth.principal_id, "events.subscribe", "ALLOW", f"stream:{stream_id}")
        return {
            "stream_id": str(stream_id),
            "baseline_ref": str(baseline_id),
            "snapshot_ref": snapshot_ref,
            "ledger_watermark": str(watermark_id),
            "page_count": page_count,
            "page_cursor": str(page_cursor_token),
            "cursor": str(event_cursor_token),
            "expires_at": expires_at.isoformat(),
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def read_baseline(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    baseline_ref: str,
    page_cursor: str,
) -> dict[str, Any]:
    """GET /v1/event-baselines/{baseline_ref}: return immutable baseline page with owner, grant & generation checks."""
    require_permission(auth, "read.events")
    try:
        baseline_id = uuid.UUID(baseline_ref)
        cursor_token = uuid.UUID(page_cursor)
    except ValueError as exc:
        raise OpcError("INVALID_REQUEST", "Invalid baseline_ref or page_cursor UUID") from exc

    with pool.tenant_transaction(auth.company_id) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT c.stream_id, c.baseline_id, c.kind, c.position, c.expires_at,
                       s.principal_id, s.scope_ref, s.purpose, s.scope_generation,
                       b.page_count
                FROM opc.subscription_cursor c
                JOIN opc.subscription_stream s ON (s.company_id, s.stream_id) = (c.company_id, c.stream_id)
                JOIN opc.subscription_baseline b ON (b.company_id, b.baseline_id) = (c.company_id, c.baseline_id)
                WHERE c.company_id = %s AND c.token = %s AND c.baseline_id = %s AND c.kind = 'page'
                """,
                (auth.company_id, cursor_token, baseline_id),
            )
            row = cur.fetchone()
        if row is None or row["principal_id"] != auth.principal_id:
            raise OpcError("PERMISSION_DENIED", "Baseline cursor not accessible")

        # Verify grant is still active; if revoked completely -> PERMISSION_DENIED; if re-granted -> 409 rebase_required
        verify_grant_chain(conn, auth.company_id, auth.principal_id, row["scope_ref"], row["purpose"])
        cur_gen = get_scope_generation(conn, auth.company_id, auth.principal_id, row["scope_ref"])
        now_ts = conn.execute("SELECT clock_timestamp()").fetchone()[0]
        if cur_gen != int(row["scope_generation"]) or row["expires_at"] <= now_ts:
            raise OpcError(
                "DATA_CONFLICT",
                "Subscription scope generation or retention changed",
                detail_ref="rebase_required",
                http_status=409,
            )

        page_no = int(row["position"])
        page_row = conn.execute(
            """
            SELECT p.page_ref, p.content_hash, c.content
            FROM opc.baseline_page p
            JOIN opc.baseline_page_content c ON (c.company_id, c.page_ref) = (p.company_id, p.page_ref)
            WHERE p.company_id = %s AND p.baseline_id = %s AND p.page_no = %s
            """,
            (auth.company_id, baseline_id, page_no),
        ).fetchone()
        if page_row is None:
            raise OpcError("DATA_CONFLICT", "Baseline page missing", detail_ref="rebase_required", http_status=409)

        next_cursor: str | None = None
        if page_no < int(row["page_count"]):
            next_tok = uuid.uuid4()
            conn.execute(
                """
                INSERT INTO opc.subscription_cursor
                  (company_id, token, stream_id, baseline_id, kind, position, expires_at)
                VALUES (%s, %s, %s, %s, 'page', %s, %s)
                """,
                (auth.company_id, next_tok, row["stream_id"], baseline_id, page_no + 1, row["expires_at"]),
            )
            next_cursor = str(next_tok)

        content = page_row[2]
        return {
            "baseline_ref": str(baseline_id),
            "page_no": page_no,
            "page_count": int(row["page_count"]),
            "content_hash": page_row[1],
            "items": content["items"],
            "complete": page_no == int(row["page_count"]),
            "next_page_cursor": next_cursor,
        }


def project_outbox_to_stream(
    pool: DbPoolManager,
    company_id: uuid.UUID,
    stream_id: uuid.UUID,
) -> int:
    """Trusted projector mapping committed Outbox rows into stream_delivery via opc.map_stream_event."""
    with pool.tenant_transaction(company_id) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT stream_id, scope_generation, scanned_source, filter_ref, expires_at
                FROM opc.subscription_stream
                WHERE company_id = %s AND stream_id = %s
                FOR UPDATE
                """,
                (company_id, stream_id),
            )
            sub = cur.fetchone()
        if sub is None:
            return 0

        outbox_rows = conn.execute(
            """
            SELECT id, source_sequence, event_type, aggregate_id, aggregate_version, payload, occurred_at
            FROM opc.outbox
            WHERE company_id = %s AND source_sequence > %s
            ORDER BY source_sequence ASC
            """,
            (company_id, int(sub["scanned_source"])),
        ).fetchall()

        mapped = 0
        for ev_id, src_seq, ev_type, agg_id, agg_ver, payload, occurred_at in outbox_rows:
            # Build public EventEnvelope (NEVER includes internal source_sequence!)
            visible_env: dict[str, Any] | None
            if sub["filter_ref"] == "all" or ev_type.startswith(sub["filter_ref"]):
                visible_env = {
                    "event_type": ev_type,
                    "aggregate_id": str(agg_id),
                    "aggregate_version": int(agg_ver),
                    "payload": payload,
                    "occurred_at": occurred_at.isoformat(),
                }
            else:
                visible_env = None
            res = conn.execute(
                "SELECT opc.map_stream_event(%s, %s, %s, %s, %s::jsonb)",
                (
                    company_id,
                    stream_id,
                    int(sub["scope_generation"]),
                    ev_id,
                    json.dumps(visible_env) if visible_env is not None else None,
                ),
            ).fetchone()[0]
            if res is not None:
                mapped += 1
        return mapped


def read_event_stream(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    cursor: str,
    limit: int = 50,
) -> dict[str, Any]:
    """GET /v1/events: read authorized stream events strictly by opaque cursor; returns 409 rebase_required on gen change."""
    require_permission(auth, "read.events")
    try:
        cursor_token = uuid.UUID(cursor)
    except ValueError as exc:
        raise OpcError("INVALID_REQUEST", "Invalid event cursor UUID") from exc

    with pool.tenant_transaction(auth.company_id) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT c.stream_id, c.baseline_id, c.position, c.expires_at,
                       s.principal_id, s.scope_ref, s.purpose, s.scope_generation
                FROM opc.subscription_cursor c
                JOIN opc.subscription_stream s ON (s.company_id, s.stream_id) = (c.company_id, c.stream_id)
                WHERE c.company_id = %s AND c.token = %s AND c.kind = 'events'
                """,
                (auth.company_id, cursor_token),
            )
            row = cur.fetchone()
        if row is None or row["principal_id"] != auth.principal_id:
            raise OpcError("PERMISSION_DENIED", "Event cursor not accessible")

        verify_grant_chain(conn, auth.company_id, auth.principal_id, row["scope_ref"], row["purpose"])
        cur_gen = get_scope_generation(conn, auth.company_id, auth.principal_id, row["scope_ref"])
        now_ts = conn.execute("SELECT clock_timestamp()").fetchone()[0]
        if cur_gen != int(row["scope_generation"]) or row["expires_at"] <= now_ts:
            raise OpcError(
                "DATA_CONFLICT",
                "Event stream requires rebase due to authorization or retention change",
                detail_ref="rebase_required",
                http_status=409,
            )
        stream_id = row["stream_id"]
        baseline_id = row["baseline_id"]
        pos = int(row["position"])
        expires_at = row["expires_at"]

    # Project any newly committed outbox events cleanly
    project_outbox_to_stream(pool, auth.company_id, stream_id)

    with pool.tenant_transaction(auth.company_id) as conn:
        rows = conn.execute(
            """
            SELECT stream_sequence, envelope
            FROM opc.stream_delivery
            WHERE company_id = %s AND stream_id = %s AND stream_sequence > %s
            ORDER BY stream_sequence ASC
            LIMIT %s
            """,
            (auth.company_id, stream_id, pos, limit),
        ).fetchall()

        events = [dict(env) for _, env in rows]
        new_pos = int(rows[-1][0]) if rows else pos
        next_cursor = str(cursor_token)
        if new_pos > pos:
            next_tok = uuid.uuid4()
            conn.execute(
                """
                INSERT INTO opc.subscription_cursor
                  (company_id, token, stream_id, baseline_id, kind, position, expires_at)
                VALUES (%s, %s, %s, %s, 'events', %s, %s)
                """,
                (auth.company_id, next_tok, stream_id, baseline_id, new_pos, expires_at),
            )
            next_cursor = str(next_tok)

        return {"events": events, "next_cursor": next_cursor}


def read_result(pool: DbPoolManager, auth: AuthContext, *, result_ref: str) -> dict[str, Any]:
    """GET /v1/results/{result_ref}: resolve opaque ref under current ACL, masking missing & unauthorized identically."""
    require_permission(auth, "read.basic")
    with pool.tenant_transaction(auth.company_id) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT result_ref, entity_type, entity_id, owner_principal_id,
                       required_permission, scope_ref, current_version, status, payload
                FROM opc.result_record
                WHERE company_id = %s AND result_ref = %s
                """,
                (auth.company_id, result_ref),
            )
            row = cur.fetchone()
    if row is None:
        raise OpcError("PERMISSION_DENIED", "Result reference not accessible")
    req_perm = row["required_permission"]
    if req_perm not in auth.permissions and "company.admin" not in auth.permissions:
        raise OpcError("PERMISSION_DENIED", "Result reference not accessible")
    return {
        "result_ref": row["result_ref"],
        "entity_type": row["entity_type"],
        "entity_id": row["entity_id"],
        "current_version": int(row["current_version"]),
        "status": row["status"],
        "payload": row["payload"],
    }
