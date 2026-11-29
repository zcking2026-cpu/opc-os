"""Controlled Egress Dispatcher: HANDOFF_MARKED linearization point -> external call outside DB TX (G09 / G10 / G11)."""
from __future__ import annotations

import uuid
from typing import Any, Callable

from psycopg.rows import dict_row

from opc_os.auth.service import AuthContext, require_permission
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError


def handoff_and_dispatch(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    attempt_id: uuid.UUID,
    provider_fn: Callable[[dict[str, Any]], dict[str, Any]],
) -> dict[str, Any]:
    """Execute the 3-phase egress protocol:
    1. Under company_guard: recheck revocation/stop/lease/effects; mark HANDOFF_MARKED & commit (linearization point).
       If revoked/stopped/invalid BEFORE handoff, close attempt as NOT_SENT and abort with ZERO external call.
    2. Outside DB transaction: invoke provider_fn(dispatch_payload) ONCE.
    3. Under company_guard: record EFFECT_CONFIRMED/SUCCEEDED on verified receipt, or UNKNOWN on timeout/exception.
    """
    require_permission(auth, "action.commit")

    # Phase 1: Linearization transaction (either marks HANDOFF_MARKED or safely closes as NOT_SENT)
    blocked_reason: str | None = None

    def _phase1_handoff(guard: CompanyGuard) -> dict[str, Any]:
        nonlocal blocked_reason
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.dispatch_attempt WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, attempt_id))
            att = cur.fetchone()
        if att is None:
            raise OpcError("INVALID_REQUEST", "DispatchAttempt not found")
        if att["handoff_at"] is not None or att["state"] != "AUTHORIZED":
            raise OpcError(
                "EXTERNAL_STATE_UNKNOWN",
                f"DispatchAttempt {attempt_id} already handed off or closed (state={att['state']}); re-send forbidden",
                external_state=att["state"],
            )

        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.action_intent WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, att["action_id"]))
            act = cur.fetchone()
            cur.execute("SELECT * FROM opc.approval WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, att["approval_id"]))
            appr = cur.fetchone()

        # Re-check company stop, revocation (including post-EXHAUSTED!), prior effects, direction grant
        rev = guard.conn.execute(
            "SELECT 1 FROM opc.approval_revocation WHERE company_id = %s AND approval_id = %s",
            (guard.company_id, att["approval_id"]),
        ).fetchone()
        now_ts = guard.conn.execute("SELECT clock_timestamp()").fetchone()[0]
        prior_eff = guard.conn.execute(
            "SELECT 1 FROM opc.external_effect WHERE company_id = %s AND action_id = %s AND outcome = 'EFFECT_CONFIRMED'",
            (guard.company_id, att["action_id"]),
        ).fetchone()

        dir_revoked = False
        if appr["direction_id"] is not None:
            dg = guard.conn.execute(
                "SELECT revoked, expires_at FROM opc.direction_grant WHERE company_id = %s AND id = %s",
                (guard.company_id, appr["direction_id"]),
            ).fetchone()
            if dg is None or dg[0] or dg[1] <= now_ts:
                dir_revoked = True

        if guard.state.stopped or guard.state.stop_epoch != int(att["stop_epoch"]) or rev is not None or dir_revoked or appr["expires_at"] <= now_ts or prior_eff is not None:
            # Close attempt cleanly as NOT_SENT and COMMIT so reconciler can prove zero remote send!
            guard.conn.execute(
                "UPDATE opc.dispatch_attempt SET state = 'NOT_SENT', version = version + 1 WHERE company_id = %s AND id = %s",
                (guard.company_id, attempt_id),
            )
            reason = (
                "approval_revoked"
                if (rev is not None or dir_revoked)
                else ("company_stopped" if guard.state.stopped else ("prior_effect_exists" if prior_eff else "expired_or_epoch_mismatch"))
            )
            guard.record_audit(auth.principal_id, "action.handoff.blocked", "DENY", f"attempt:{attempt_id}:{reason}")
            guard.emit_outbox(
                "attempt.not_sent",
                attempt_id,
                int(att["version"]) + 1,
                {"attempt_id": str(attempt_id), "action_id": str(att["action_id"]), "reason": reason},
            )
            blocked_reason = reason
            return {}

        # Commit HANDOFF_MARKED linearization point (fires handoff_execution, check_handoff_approval, direction_handoff!)
        try:
            guard.conn.execute(
                """
                UPDATE opc.dispatch_attempt
                SET state = 'HANDOFF_MARKED', handoff_at = clock_timestamp(), version = version + 1
                WHERE company_id = %s AND id = %s
                """,
                (guard.company_id, attempt_id),
            )
        except Exception as exc:
            raise OpcError("PERMISSION_DENIED", f"Handoff fenced by database guard: {exc}") from exc

        guard.record_audit(auth.principal_id, "action.handoff", "ALLOW", f"attempt:{attempt_id}")
        guard.emit_outbox(
            "attempt.handoff_marked",
            attempt_id,
            int(att["version"]) + 1,
            {"attempt_id": str(attempt_id), "action_id": str(att["action_id"]), "provider_key": att["provider_key"]},
        )
        return {
            "attempt_id": str(attempt_id),
            "action_id": str(att["action_id"]),
            "capability_ref": act["capability_ref"],
            "target_ref": act["target_ref"],
            "params_hash": act["params_hash"],
            "provider_account": att["provider_account"],
            "provider_key": att["provider_key"],
        }

    dispatch_payload = run_guarded_tx(pool, auth.company_id, _phase1_handoff)
    if blocked_reason is not None:
        raise OpcError("PERMISSION_DENIED", f"Dispatch blocked before handoff ({blocked_reason}); attempt closed as NOT_SENT")

    # Phase 2: External provider execution STRICTLY OUTSIDE database transaction!
    try:
        provider_resp = provider_fn(dispatch_payload)
    except Exception as exc:
        # Phase 3a: Timeout / lost receipt / transport error -> conservative UNKNOWN! Never blind retry!
        def _mark_unknown(guard: CompanyGuard) -> dict[str, Any]:
            guard.conn.execute(
                "UPDATE opc.dispatch_attempt SET state = 'UNKNOWN', version = version + 1 WHERE company_id = %s AND id = %s AND state = 'HANDOFF_MARKED'",
                (guard.company_id, attempt_id),
            )
            guard.conn.execute(
                "UPDATE opc.action_intent SET state = 'UNKNOWN', version = version + 1 WHERE company_id = %s AND id = %s AND state IN ('DISPATCH_INTENT', 'DISPATCHED')",
                (guard.company_id, uuid.UUID(dispatch_payload["action_id"])),
            )
            guard.record_audit(auth.principal_id, "action.dispatch.unknown", "UNKNOWN", f"attempt:{attempt_id}:{exc}")
            guard.emit_outbox(
                "action.unknown",
                uuid.UUID(dispatch_payload["action_id"]),
                1,
                {"attempt_id": str(attempt_id), "error": str(exc)},
            )
            return {"attempt_id": str(attempt_id), "attempt_state": "UNKNOWN", "action_state": "UNKNOWN"}

        return run_guarded_tx(pool, auth.company_id, _mark_unknown)

    # Phase 3b: Verified receipt returned synchronously -> record external_effect & transition to SUCCEEDED
    receipt_key = str(provider_resp.get("receipt_key", ""))
    evidence_ref = str(provider_resp.get("evidence_ref", f"ev:receipt:{receipt_key}"))
    if not receipt_key:
        def _mark_unknown_no_receipt(guard: CompanyGuard) -> dict[str, Any]:
            guard.conn.execute(
                "UPDATE opc.dispatch_attempt SET state = 'UNKNOWN', version = version + 1 WHERE company_id = %s AND id = %s AND state = 'HANDOFF_MARKED'",
                (guard.company_id, attempt_id),
            )
            guard.conn.execute(
                "UPDATE opc.action_intent SET state = 'UNKNOWN', version = version + 1 WHERE company_id = %s AND id = %s AND state IN ('DISPATCH_INTENT', 'DISPATCHED')",
                (guard.company_id, uuid.UUID(dispatch_payload["action_id"])),
            )
            return {"attempt_id": str(attempt_id), "attempt_state": "UNKNOWN", "action_state": "UNKNOWN"}

        return run_guarded_tx(pool, auth.company_id, _mark_unknown_no_receipt)

    def _mark_confirmed(guard: CompanyGuard) -> dict[str, Any]:
        act_id = uuid.UUID(dispatch_payload["action_id"])
        guard.conn.execute(
            "UPDATE opc.dispatch_attempt SET state = 'EFFECT_CONFIRMED', version = version + 1 WHERE company_id = %s AND id = %s AND state IN ('HANDOFF_MARKED', 'ACKNOWLEDGED', 'UNKNOWN')",
            (guard.company_id, attempt_id),
        )
        guard.conn.execute(
            """
            INSERT INTO opc.external_effect
              (company_id, id, action_id, attempt_id, provider_account, receipt_key, evidence_ref, observed_at, outcome)
            VALUES (%s, %s, %s, %s, %s, %s, %s, clock_timestamp(), 'EFFECT_CONFIRMED')
            ON CONFLICT (company_id, provider_account, receipt_key) DO NOTHING
            """,
            (guard.company_id, uuid.uuid4(), act_id, attempt_id, dispatch_payload["provider_account"], receipt_key, evidence_ref),
        )
        guard.conn.execute(
            "UPDATE opc.action_intent SET state = 'SUCCEEDED', version = version + 1 WHERE company_id = %s AND id = %s AND state IN ('DISPATCH_INTENT', 'DISPATCHED', 'UNKNOWN', 'RETRY_READY')",
            (guard.company_id, act_id),
        )
        guard.record_audit(auth.principal_id, "action.dispatch.confirmed", "ALLOW", evidence_ref)
        guard.emit_outbox(
            "action.succeeded",
            act_id,
            1,
            {"attempt_id": str(attempt_id), "receipt_key": receipt_key, "evidence_ref": evidence_ref},
        )
        return {
            "attempt_id": str(attempt_id),
            "attempt_state": "EFFECT_CONFIRMED",
            "action_state": "SUCCEEDED",
            "receipt_key": receipt_key,
        }

    return run_guarded_tx(pool, auth.company_id, _mark_confirmed)
