"""Independent Reconciler: ReconcileAction (late facts after stop/version change, RETRY_READY convergence) & action.retry_ready."""
from __future__ import annotations

import json
import uuid
from typing import Any

from psycopg.rows import dict_row

from opc_os.auth.service import AuthContext, require_permission
from opc_os.canonical import canonical_sha256
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.state_machine import get_state_machines


def reconcile_action(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    request_id: uuid.UUID,
    idempotency_key: str,
    action_id: uuid.UUID,
    provider_account: str,
    receipt_key: str,
    evidence_ref: str,
    outcome: str,
    attempt_id: uuid.UUID | None = None,
    expected_version: int | None = None,
) -> dict[str, Any]:
    """POST /v1/actions:reconcile: late-fact ingestion accepted even after company stop or version changes (G08 / G09 / G11)."""
    require_permission(auth, "action.reconcile")
    if outcome not in ("EFFECT_CONFIRMED", "NO_EFFECT", "FAILED", "UNKNOWN"):
        raise OpcError("INVALID_REQUEST", f"Invalid reconcile outcome: {outcome}")

    fact_payload = {
        "action_id": str(action_id),
        "attempt_id": str(attempt_id) if attempt_id else None,
        "outcome": outcome,
    }
    semantic_hash = canonical_sha256(
        {
            "fact_kind": "external_effect",
            "provider_account": provider_account,
            "fact_key": receipt_key,
            "payload": fact_payload,
        }
    )
    # Excludes request_id and optional observation expected_version (FACT_INGESTION_PROTOCOL.md)
    cmd_hash = canonical_sha256(
        {
            "operation": "ReconcileAction",
            "action_id": str(action_id),
            "attempt_id": str(attempt_id) if attempt_id else None,
            "provider_account": provider_account,
            "receipt_key": receipt_key,
            "evidence_ref": evidence_ref,
            "outcome": outcome,
        }
    )
    sm = get_state_machines()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        # Reconcile is a FACT command — NOT blocked by company stop!
        existing_ref = guard.check_receipt(auth.principal_id, "ReconcileAction", idempotency_key, cmd_hash)
        if existing_ref is not None:
            summary = guard.fetch_result_summary(existing_ref)
            if summary is not None:
                return {
                    "correlation_id": str(request_id),
                    "result_ref": existing_ref,
                    "current_version": int(summary["current_version"]),
                    "status": summary["status"],
                }

        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.action_intent WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, action_id))
            action = cur.fetchone()
        if action is None:
            raise OpcError("INVALID_REQUEST", "ActionIntent not found")

        # Fact-level deduplication in provider_fact_inbox
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT * FROM opc.provider_fact_inbox
                WHERE company_id = %s AND fact_kind = 'external_effect'
                  AND provider_account = %s AND fact_key = %s
                FOR UPDATE
                """,
                (guard.company_id, provider_account, receipt_key),
            )
            existing_fact = cur.fetchone()

        if existing_fact is not None:
            if existing_fact["semantic_hash"] != semantic_hash:
                guard.record_audit(
                    auth.principal_id,
                    "action.reconcile.conflict",
                    "CONFLICT",
                    f"fact:{existing_fact['id']}:{evidence_ref}",
                )
                raise OpcError("DATA_CONFLICT", "Conflicting external_effect evidence for same receipt_key")
            ref = f"reconcile:{existing_fact['id']}"
            guard.record_receipt(auth.principal_id, "ReconcileAction", idempotency_key, cmd_hash, ref)
            return {
                "correlation_id": str(request_id),
                "result_ref": ref,
                "current_version": int(action["version"]),
                "status": action["state"],
            }

        fact_id = uuid.uuid4()
        rec_id = uuid.uuid4()
        guard.conn.execute(
            """
            INSERT INTO opc.reconciliation
              (company_id, id, action_id, principal_id, evidence_ref, observed_at, outcome)
            VALUES (%s, %s, %s, %s, %s, clock_timestamp(), %s)
            """,
            (guard.company_id, rec_id, action_id, auth.principal_id, evidence_ref, outcome),
        )

        # Update attempt state if attempt_id supplied and transition is legal
        if attempt_id is not None:
            att = guard.conn.execute(
                "SELECT state FROM opc.dispatch_attempt WHERE company_id = %s AND id = %s FOR UPDATE",
                (guard.company_id, attempt_id),
            ).fetchone()
            if att is not None:
                att_target = "EFFECT_CONFIRMED" if outcome == "EFFECT_CONFIRMED" else ("NO_EFFECT" if outcome == "NO_EFFECT" else None)
                if att_target is not None and sm.can_transition("DispatchAttempt", att[0], att_target):
                    guard.conn.execute(
                        "UPDATE opc.dispatch_attempt SET state = %s, version = version + 1 WHERE company_id = %s AND id = %s",
                        (att_target, guard.company_id, attempt_id),
                    )

        # Record external_effect & apply legal Action transition (never reopen terminal state!)
        new_action_state = action["state"]
        new_action_ver = int(action["version"])
        fact_state = "APPLIED"
        applied_ref: str | None = str(rec_id)

        if outcome == "EFFECT_CONFIRMED":
            guard.conn.execute(
                """
                INSERT INTO opc.external_effect
                  (company_id, id, action_id, attempt_id, provider_account, receipt_key, evidence_ref, observed_at, outcome)
                VALUES (%s, %s, %s, %s, %s, %s, %s, clock_timestamp(), 'EFFECT_CONFIRMED')
                ON CONFLICT (company_id, provider_account, receipt_key) DO NOTHING
                """,
                (guard.company_id, uuid.uuid4(), action_id, attempt_id, provider_account, receipt_key, evidence_ref),
            )
            if sm.can_transition("Action", action["state"], "SUCCEEDED"):
                new_action_state = "SUCCEEDED"
                new_action_ver += 1
                guard.conn.execute(
                    "UPDATE opc.action_intent SET state = 'SUCCEEDED', version = %s WHERE company_id = %s AND id = %s",
                    (new_action_ver, guard.company_id, action_id),
                )
            elif sm.is_terminal("Action", action["state"]) and action["state"] != "SUCCEEDED":
                # Contradictory evidence against existing terminal state -> retain PENDING_REVIEW without reopening!
                fact_state = "PENDING_REVIEW"
                applied_ref = None
        elif outcome == "NO_EFFECT":
            if action["state"] == "UNKNOWN" and sm.can_transition("Action", "UNKNOWN", "RETRY_READY"):
                new_action_state = "RETRY_READY"
                new_action_ver += 1
                guard.conn.execute(
                    "UPDATE opc.action_intent SET state = 'RETRY_READY', version = %s WHERE company_id = %s AND id = %s",
                    (new_action_ver, guard.company_id, action_id),
                )
        elif outcome == "FAILED":
            if sm.can_transition("Action", action["state"], "FAILED"):
                new_action_state = "FAILED"
                new_action_ver += 1
                guard.conn.execute(
                    "UPDATE opc.action_intent SET state = 'FAILED', version = %s WHERE company_id = %s AND id = %s",
                    (new_action_ver, guard.company_id, action_id),
                )

        guard.conn.execute(
            """
            INSERT INTO opc.provider_fact_inbox
              (company_id, id, fact_kind, provider_account, fact_key, semantic_hash, evidence_ref, payload, state, applied_ref)
            VALUES (%s, %s, 'external_effect', %s, %s, %s, %s, %s::jsonb, %s, %s)
            """,
            (
                guard.company_id,
                fact_id,
                provider_account,
                receipt_key,
                semantic_hash,
                evidence_ref,
                json.dumps(fact_payload),
                fact_state,
                applied_ref,
            ),
        )

        result_ref = f"reconcile:{fact_id}"
        guard.record_receipt(auth.principal_id, "ReconcileAction", idempotency_key, cmd_hash, result_ref)
        guard.record_audit(auth.principal_id, "action.reconcile", fact_state, evidence_ref)
        guard.emit_outbox(
            "action.reconciled",
            action_id,
            new_action_ver,
            {"action_id": str(action_id), "outcome": outcome, "state": new_action_state, "fact_state": fact_state},
        )
        guard.save_result_record(
            result_ref=result_ref,
            entity_type="reconciliation",
            entity_id=str(action_id),
            owner_principal_id=auth.principal_id,
            current_version=new_action_ver,
            status=new_action_state,
            payload={"action_id": str(action_id), "fact_id": str(fact_id), "outcome": outcome, "state": new_action_state},
        )
        return {
            "correlation_id": str(request_id),
            "result_ref": result_ref,
            "current_version": new_action_ver,
            "status": new_action_state,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def mark_action_retry_ready(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    action_id: uuid.UUID,
    evidence_ref: str,
) -> dict[str, Any]:
    """Internal reconciler command action.retry_ready: DISPATCH_INTENT -> RETRY_READY once all attempts are NOT_SENT/NO_EFFECT."""
    require_permission(auth, "action.reconcile")
    sm = get_state_machines()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.action_intent WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, action_id))
            act = cur.fetchone()
        if act is None:
            raise OpcError("INVALID_REQUEST", "ActionIntent not found")
        sm.validate("Action", act["state"], "RETRY_READY", current_version=int(act["version"]))

        new_ver = int(act["version"]) + 1
        try:
            # Fires DB trigger retry_closed_intent verifying >= 1 attempt and ALL attempts in ('NOT_SENT','NO_EFFECT')!
            guard.conn.execute(
                "UPDATE opc.action_intent SET state = 'RETRY_READY', version = %s WHERE company_id = %s AND id = %s",
                (new_ver, guard.company_id, action_id),
            )
        except Exception as exc:
            raise OpcError("DATA_CONFLICT", f"Cannot mark RETRY_READY while attempts remain unresolved: {exc}") from exc

        guard.record_audit(auth.principal_id, "action.retry_ready", "ALLOW", f"action:{action_id}:{evidence_ref}")
        guard.emit_outbox("action.retry_ready", action_id, new_ver, {"action_id": str(action_id)})
        return {"action_id": str(action_id), "status": "RETRY_READY", "version": new_ver}

    return run_guarded_tx(pool, auth.company_id, _tx)
