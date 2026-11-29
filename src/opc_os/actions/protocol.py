"""ActionIntent preparation, approval, post-exhaustion revocation, direction tickets & CommitAction (PK07 / G09-G11)."""
from __future__ import annotations

import datetime
import uuid
from typing import Any

from psycopg.rows import dict_row

from opc_os.auth.service import AuthContext, require_permission
from opc_os.canonical import canonical_sha256
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError
from opc_os.state_machine import get_state_machines


def prepare_action(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    request_id: uuid.UUID,
    idempotency_key: str,
    expected_version: int,
    step_id: uuid.UUID,
    capability_ref: str,
    business_key: str,
    target_ref: str,
    params: dict[str, Any] | None = None,
    params_hash: str | None = None,
    compensates_id: uuid.UUID | None = None,
) -> dict[str, Any]:
    """POST /v1/actions:prepare: canonicalize params, hash, deduplicate by (company, capability, business_key)."""
    require_permission(auth, "action.prepare")
    if expected_version != 0:
        raise OpcError("INVALID_REQUEST", "PrepareAction requires expected_version=0")
    if params is not None:
        computed_hash = canonical_sha256(params)
        if params_hash is not None and params_hash != computed_hash:
            raise OpcError("INVALID_REQUEST", "Provided params_hash does not match canonical params")
        final_hash = computed_hash
    elif params_hash is not None and len(params_hash) == 64:
        final_hash = params_hash
    else:
        raise OpcError("INVALID_REQUEST", "PrepareAction requires params or valid 64-hex params_hash")

    cmd_hash = canonical_sha256(
        {
            "operation": "PrepareAction",
            "step_id": str(step_id),
            "capability_ref": capability_ref,
            "business_key": business_key,
            "target_ref": target_ref,
            "params_hash": final_hash,
        }
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        existing_ref = guard.check_receipt(auth.principal_id, "PrepareAction", idempotency_key, cmd_hash)
        if existing_ref is not None:
            summary = guard.fetch_result_summary(existing_ref)
            if summary is not None:
                return {
                    "correlation_id": str(request_id),
                    "result_ref": existing_ref,
                    "current_version": int(summary["current_version"]),
                    "status": summary["status"],
                    "action_id": summary["entity_id"],
                    "params_hash": summary["payload"]["params_hash"],
                }

        guard.require_not_stopped()

        # Check quarantine status if capability is registered in capability_registry
        cap_q = guard.conn.execute(
            """
            SELECT status FROM opc.capability_registry
            WHERE company_id = %s AND capability_ref = %s AND status = 'QUARANTINED'
            """,
            (guard.company_id, capability_ref),
        ).fetchone()
        if cap_q is not None:
            raise OpcError("SECURITY_VIOLATION", f"Capability {capability_ref!r} is quarantined")

        # Business key deduplication: same (company, capability, business_key) with same hash returns existing intent; diff hash -> DATA_CONFLICT
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                """
                SELECT * FROM opc.action_intent
                WHERE company_id = %s AND capability_ref = %s AND business_key = %s
                FOR UPDATE
                """,
                (guard.company_id, capability_ref, business_key),
            )
            existing_intent = cur.fetchone()
        if existing_intent is not None:
            if existing_intent["params_hash"] != final_hash or existing_intent["target_ref"] != target_ref:
                raise OpcError("DATA_CONFLICT", f"business_key {business_key!r} reused with different params/target")
            ref = f"action:{existing_intent['id']}"
            guard.record_receipt(auth.principal_id, "PrepareAction", idempotency_key, cmd_hash, ref)
            return {
                "correlation_id": str(request_id),
                "result_ref": ref,
                "current_version": int(existing_intent["version"]),
                "status": existing_intent["state"],
                "action_id": str(existing_intent["id"]),
                "params_hash": existing_intent["params_hash"],
            }

        action_id = uuid.uuid4()
        guard.conn.execute(
            """
            INSERT INTO opc.action_intent
              (company_id, id, step_id, capability_ref, business_key, params_hash, target_ref, state, version, compensates_id)
            VALUES (%s, %s, %s, %s, %s, %s, %s, 'PREPARED', 0, %s)
            """,
            (guard.company_id, action_id, step_id, capability_ref, business_key, final_hash, target_ref, compensates_id),
        )
        result_ref = f"action:{action_id}"
        guard.record_receipt(auth.principal_id, "PrepareAction", idempotency_key, cmd_hash, result_ref)
        guard.record_audit(auth.principal_id, "action.prepare", "ALLOW", result_ref)
        guard.emit_outbox(
            "action.prepared",
            action_id,
            0,
            {
                "action_id": str(action_id),
                "step_id": str(step_id),
                "capability_ref": capability_ref,
                "target_ref": target_ref,
                "params_hash": final_hash,
            },
        )
        guard.save_result_record(
            result_ref=result_ref,
            entity_type="action_intent",
            entity_id=str(action_id),
            owner_principal_id=auth.principal_id,
            current_version=0,
            status="PREPARED",
            payload={"action_id": str(action_id), "params_hash": final_hash, "target_ref": target_ref},
        )
        return {
            "correlation_id": str(request_id),
            "result_ref": result_ref,
            "current_version": 0,
            "status": "PREPARED",
            "action_id": str(action_id),
            "params_hash": final_hash,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def approve_action(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    request_id: uuid.UUID,
    idempotency_key: str,
    expected_version: int,
    action_id: uuid.UUID,
    params_hash: str,
    scope_ref: str,
    remaining: int,
    expires_at: datetime.datetime,
) -> dict[str, Any]:
    """POST /v1/approvals: issue exact-bound Approval for an ActionIntent and transition PREPARED -> AUTHORIZED."""
    require_permission(auth, "action.approve")
    sm = get_state_machines()
    if remaining <= 0:
        raise OpcError("INVALID_REQUEST", "Approval remaining count must be >= 1")

    cmd_hash = canonical_sha256(
        {
            "operation": "ApproveAction",
            "action_id": str(action_id),
            "params_hash": params_hash,
            "scope_ref": scope_ref,
            "remaining": remaining,
            "expires_at": expires_at.isoformat(),
            "expected_version": expected_version,
        }
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        existing_ref = guard.check_receipt(auth.principal_id, "ApproveAction", idempotency_key, cmd_hash)
        if existing_ref is not None:
            summary = guard.fetch_result_summary(existing_ref)
            if summary is not None:
                return {
                    "correlation_id": str(request_id),
                    "result_ref": existing_ref,
                    "current_version": int(summary["current_version"]),
                    "status": summary["status"],
                    "approval_id": summary["entity_id"],
                }

        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.action_intent WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, action_id))
            action = cur.fetchone()
        if action is None:
            raise OpcError("INVALID_REQUEST", "ActionIntent not found")
        if int(action["version"]) != expected_version:
            raise OpcError("DATA_CONFLICT", "Action version mismatch", current_version=int(action["version"]))
        if action["params_hash"] != params_hash:
            raise OpcError("DATA_CONFLICT", "Approval params_hash does not match prepared ActionIntent")

        now_ts = guard.conn.execute("SELECT clock_timestamp()").fetchone()[0]
        if expires_at <= now_ts:
            raise OpcError("INVALID_REQUEST", "Approval expires_at must be in the future")

        approval_id = uuid.uuid4()
        guard.conn.execute(
            """
            INSERT INTO opc.approval
              (company_id, id, action_id, issuer_id, params_hash, scope_ref, remaining, expires_at, status, version)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, 'ACTIVE', 0)
            """,
            (guard.company_id, approval_id, action_id, auth.principal_id, params_hash, scope_ref, remaining, expires_at),
        )

        new_action_ver = int(action["version"])
        if action["state"] == "PREPARED":
            sm.validate("Action", "PREPARED", "AUTHORIZED", current_version=new_action_ver)
            new_action_ver += 1
            guard.conn.execute(
                "UPDATE opc.action_intent SET state = 'AUTHORIZED', version = %s WHERE company_id = %s AND id = %s",
                (new_action_ver, guard.company_id, action_id),
            )

        result_ref = f"approval:{approval_id}"
        guard.record_receipt(auth.principal_id, "ApproveAction", idempotency_key, cmd_hash, result_ref)
        guard.record_audit(auth.principal_id, "action.approve", "ALLOW", result_ref)
        guard.emit_outbox(
            "approval.granted",
            approval_id,
            0,
            {"approval_id": str(approval_id), "action_id": str(action_id), "remaining": remaining},
        )
        guard.save_result_record(
            result_ref=result_ref,
            entity_type="approval",
            entity_id=str(approval_id),
            owner_principal_id=auth.principal_id,
            current_version=0,
            status="ACTIVE",
            payload={"approval_id": str(approval_id), "action_id": str(action_id), "action_version": new_action_ver},
        )
        return {
            "correlation_id": str(request_id),
            "result_ref": result_ref,
            "current_version": 0,
            "status": "ACTIVE",
            "approval_id": str(approval_id),
            "action_version": new_action_ver,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def revoke_approval(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    approval_id: uuid.UUID,
    evidence_ref: str,
) -> dict[str, Any]:
    """Revoke an approval independently of its remaining/EXHAUSTED state via opc.approval_revocation (Review Focus #3)."""
    require_permission(auth, "action.revoke")
    if not evidence_ref or not evidence_ref.strip():
        raise OpcError("INVALID_REQUEST", "evidence_ref is required")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.approval WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, approval_id))
            appr = cur.fetchone()
        if appr is None:
            raise OpcError("INVALID_REQUEST", "Approval not found")

        existing = guard.conn.execute(
            "SELECT revoked_at FROM opc.approval_revocation WHERE company_id = %s AND approval_id = %s",
            (guard.company_id, approval_id),
        ).fetchone()
        if existing is not None:
            return {"approval_id": str(approval_id), "revoked": True, "approval_status": appr["status"]}

        # Insert immutable revocation (trigger fence_revocation increments approval.version!)
        guard.conn.execute(
            """
            INSERT INTO opc.approval_revocation (company_id, approval_id, principal_id, evidence_ref)
            VALUES (%s, %s, %s, %s)
            """,
            (guard.company_id, approval_id, auth.principal_id, evidence_ref),
        )
        new_status = appr["status"]
        if appr["status"] == "ACTIVE":
            guard.conn.execute(
                "UPDATE opc.approval SET status = 'REVOKED' WHERE company_id = %s AND id = %s",
                (guard.company_id, approval_id),
            )
            new_status = "REVOKED"

        guard.record_audit(auth.principal_id, "approval.revoke", "ALLOW", f"approval:{approval_id}:{evidence_ref}")
        guard.emit_outbox(
            "approval.revoked",
            approval_id,
            int(appr["version"]) + 1,
            {"approval_id": str(approval_id), "approval_status": new_status, "evidence_ref": evidence_ref},
        )
        return {"approval_id": str(approval_id), "revoked": True, "approval_status": new_status}

    return run_guarded_tx(pool, auth.company_id, _tx)


def create_direction_grant(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    target_ref: str,
    capability_ref: str,
    policy_ref: str,
    weekly_limit: int,
    expires_at: datetime.datetime,
) -> uuid.UUID:
    """Founder-only long-lived direction publish grant (v1.3.2 DISPATCH_ATTEMPT_PROTOCOL.md)."""
    require_permission(auth, "grant.admin")
    if weekly_limit <= 0:
        raise OpcError("INVALID_REQUEST", "weekly_limit must be > 0")
    dir_id = uuid.uuid4()

    def _tx(guard: CompanyGuard) -> uuid.UUID:
        guard.require_not_stopped()
        guard.conn.execute(
            """
            INSERT INTO opc.direction_grant
              (company_id, id, target_ref, capability_ref, policy_ref, weekly_limit, expires_at, revoked)
            VALUES (%s, %s, %s, %s, %s, %s, %s, false)
            """,
            (guard.company_id, dir_id, target_ref, capability_ref, policy_ref, weekly_limit, expires_at),
        )
        guard.record_audit(auth.principal_id, "direction_grant.create", "ALLOW", f"dir:{dir_id}")
        return dir_id

    return run_guarded_tx(pool, auth.company_id, _tx)


def revoke_direction_grant(pool: DbPoolManager, auth: AuthContext, *, direction_id: uuid.UUID) -> None:
    require_permission(auth, "grant.admin")

    def _tx(guard: CompanyGuard) -> None:
        guard.conn.execute(
            "UPDATE opc.direction_grant SET revoked = true WHERE company_id = %s AND id = %s AND NOT revoked",
            (guard.company_id, direction_id),
        )
        guard.record_audit(auth.principal_id, "direction_grant.revoke", "ALLOW", f"dir:{direction_id}")

    run_guarded_tx(pool, auth.company_id, _tx)


def issue_publish_ticket(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    action_id: uuid.UUID,
    direction_id: uuid.UUID,
    expected_action_version: int,
    idem_key: str,
) -> dict[str, Any]:
    """Internal policy command publish.issue_ticket: derive single-use Approval from a valid DirectionGrant."""
    require_permission(auth, "action.approve")
    req_hash = canonical_sha256(
        {
            "operation": "PublishIssueTicket",
            "action_id": str(action_id),
            "direction_id": str(direction_id),
            "expected_action_version": expected_action_version,
        }
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        existing_ref = guard.check_receipt(auth.principal_id, "PublishIssueTicket", idem_key, req_hash)
        if existing_ref is not None:
            summary = guard.fetch_result_summary(existing_ref)
            if summary is not None:
                return summary["payload"]

        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.direction_grant WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, direction_id))
            dg = cur.fetchone()
            cur.execute("SELECT * FROM opc.action_intent WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, action_id))
            act = cur.fetchone()
        if dg is None or act is None:
            raise OpcError("INVALID_REQUEST", "DirectionGrant or ActionIntent not found")
        if int(act["version"]) != expected_action_version:
            raise OpcError("DATA_CONFLICT", "Action version mismatch", current_version=int(act["version"]))

        week_start, cutoff = guard.conn.execute(
            """
            SELECT date_trunc('week', clock_timestamp() AT TIME ZONE 'UTC')::date,
                   ((date_trunc('week', clock_timestamp() AT TIME ZONE 'UTC')::date + 7)::timestamp AT TIME ZONE 'UTC')
            """
        ).fetchone()
        ticket_exp = min(cutoff, dg["expires_at"])
        approval_id = uuid.uuid4()
        try:
            guard.conn.execute(
                """
                INSERT INTO opc.approval
                  (company_id, id, action_id, issuer_id, params_hash, scope_ref, remaining,
                   expires_at, status, version, direction_id, issued_week)
                VALUES (%s, %s, %s, %s, %s, %s, 1, %s, 'ACTIVE', 0, %s, %s)
                """,
                (
                    guard.company_id,
                    approval_id,
                    action_id,
                    auth.principal_id,
                    act["params_hash"],
                    dg["policy_ref"],
                    ticket_exp,
                    direction_id,
                    week_start,
                ),
            )
        except Exception as exc:
            raise OpcError("PERMISSION_DENIED", f"Direction ticket ineligible (quota/revoked/mismatch): {exc}") from exc

        if act["state"] == "PREPARED":
            guard.conn.execute(
                "UPDATE opc.action_intent SET state = 'AUTHORIZED', version = version + 1 WHERE company_id = %s AND id = %s",
                (guard.company_id, action_id),
            )

        payload = {
            "approval_id": str(approval_id),
            "action_id": str(action_id),
            "direction_id": str(direction_id),
            "expires_at": ticket_exp.isoformat(),
        }
        result_ref = f"ticket:{approval_id}"
        guard.record_receipt(auth.principal_id, "PublishIssueTicket", idem_key, req_hash, result_ref)
        guard.record_audit(auth.principal_id, "publish.issue_ticket", "ALLOW", result_ref)
        guard.save_result_record(
            result_ref=result_ref,
            entity_type="publish_ticket",
            entity_id=str(approval_id),
            owner_principal_id=auth.principal_id,
            current_version=0,
            status="ACTIVE",
            payload=payload,
        )
        return payload

    return run_guarded_tx(pool, auth.company_id, _tx)


def commit_action(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    request_id: uuid.UUID,
    idempotency_key: str,
    expected_version: int,
    action_id: uuid.UUID,
    approval_id: uuid.UUID,
    lease_id: uuid.UUID,
    reservation_id: uuid.UUID,
    provider_account: str,
    provider_key: str | None = None,
) -> dict[str, Any]:
    """POST /v1/actions:commit: atomically verify eligibility, consume approval once, create AUTHORIZED DispatchAttempt."""
    require_permission(auth, "action.commit")
    sm = get_state_machines()

    cmd_hash = canonical_sha256(
        {
            "operation": "CommitAction",
            "action_id": str(action_id),
            "approval_id": str(approval_id),
            "lease_id": str(lease_id),
            "reservation_id": str(reservation_id),
            "provider_account": provider_account,
            "expected_version": expected_version,
        }
    )

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        existing_ref = guard.check_receipt(auth.principal_id, "CommitAction", idempotency_key, cmd_hash)
        if existing_ref is not None:
            summary = guard.fetch_result_summary(existing_ref)
            if summary is not None:
                return {
                    "correlation_id": str(request_id),
                    "result_ref": existing_ref,
                    "current_version": int(summary["current_version"]),
                    "status": summary["status"],
                    "attempt_id": summary["payload"]["attempt_id"],
                }

        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT * FROM opc.action_intent WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, action_id))
            action = cur.fetchone()
            cur.execute("SELECT * FROM opc.approval WHERE company_id = %s AND id = %s FOR UPDATE", (guard.company_id, approval_id))
            appr = cur.fetchone()

        if action is None or appr is None or appr["action_id"] != action_id:
            raise OpcError("INVALID_REQUEST", "ActionIntent or matching Approval not found")
        if int(action["version"]) != expected_version:
            raise OpcError("DATA_CONFLICT", "Action version mismatch", current_version=int(action["version"]))
        sm.validate("Action", action["state"], "DISPATCH_INTENT", current_version=int(action["version"]))

        # Check quarantine
        cap_q = guard.conn.execute(
            "SELECT 1 FROM opc.capability_registry WHERE company_id = %s AND capability_ref = %s AND status = 'QUARANTINED'",
            (guard.company_id, action["capability_ref"]),
        ).fetchone()
        if cap_q is not None:
            raise OpcError("SECURITY_VIOLATION", f"Capability {action['capability_ref']!r} is quarantined")

        # Check no in-flight unresolved attempts or confirmed effects exist for this intent
        prior_effect = guard.conn.execute(
            "SELECT 1 FROM opc.external_effect WHERE company_id = %s AND action_id = %s AND outcome = 'EFFECT_CONFIRMED'",
            (guard.company_id, action_id),
        ).fetchone()
        if prior_effect is not None:
            raise OpcError("DATA_CONFLICT", "External effect already confirmed for this action; reconcile instead")

        active_att = guard.conn.execute(
            """
            SELECT 1 FROM opc.dispatch_attempt
            WHERE company_id = %s AND action_id = %s AND state NOT IN ('NOT_SENT', 'NO_EFFECT', 'SUPERSEDED')
            """,
            (guard.company_id, action_id),
        ).fetchone()
        if active_att is not None:
            raise OpcError("DATA_CONFLICT", "An open dispatch attempt already exists for this action")

        # Check approval validity, binding, expiration, revocation, and remaining uses
        rev = guard.conn.execute(
            "SELECT 1 FROM opc.approval_revocation WHERE company_id = %s AND approval_id = %s",
            (guard.company_id, approval_id),
        ).fetchone()
        now_ts = guard.conn.execute("SELECT clock_timestamp()").fetchone()[0]
        if rev is not None or appr["status"] != "ACTIVE" or int(appr["remaining"]) <= 0 or appr["expires_at"] <= now_ts:
            raise OpcError("PERMISSION_DENIED", "Approval is revoked, expired, or exhausted")
        if appr["params_hash"] != action["params_hash"]:
            raise OpcError("PERMISSION_DENIED", "Approval params_hash mismatch")

        # Consume 1 approval use
        new_rem = int(appr["remaining"]) - 1
        new_appr_status = "EXHAUSTED" if new_rem == 0 else "ACTIVE"
        guard.conn.execute(
            "UPDATE opc.approval SET remaining = %s, status = %s, version = version + 1 WHERE company_id = %s AND id = %s",
            (new_rem, new_appr_status, guard.company_id, approval_id),
        )

        # Compute attempt_no and commit_sequence
        max_att = guard.conn.execute(
            "SELECT COALESCE(MAX(attempt_no), 0) FROM opc.dispatch_attempt WHERE company_id = %s AND action_id = %s",
            (guard.company_id, action_id),
        ).fetchone()[0]
        attempt_no = int(max_att) + 1
        attempt_id = uuid.uuid4()
        p_key = provider_key or f"opc:{action_id}:att{attempt_no}"
        commit_seq = guard.state.event_seq + 1

        # Insert AUTHORIZED dispatch_attempt (triggers execution_dispatch_guard, check_attempt_approval, direction_attempt!)
        try:
            guard.conn.execute(
                """
                INSERT INTO opc.dispatch_attempt
                  (company_id, id, action_id, attempt_no, approval_id, lease_id, reservation_id,
                   provider_account, provider_key, commit_sequence, stop_epoch, handoff_at, state, version)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, NULL, 'AUTHORIZED', 0)
                """,
                (
                    guard.company_id,
                    attempt_id,
                    action_id,
                    attempt_no,
                    approval_id,
                    lease_id,
                    reservation_id,
                    provider_account,
                    p_key,
                    commit_seq,
                    guard.state.stop_epoch,
                ),
            )
        except Exception as exc:
            raise OpcError("PERMISSION_DENIED", f"Dispatch eligibility fenced by kernel trigger: {exc}") from exc

        new_action_ver = int(action["version"]) + 1
        guard.conn.execute(
            "UPDATE opc.action_intent SET state = 'DISPATCH_INTENT', version = %s WHERE company_id = %s AND id = %s",
            (new_action_ver, guard.company_id, action_id),
        )

        result_ref = f"attempt:{attempt_id}"
        guard.record_receipt(auth.principal_id, "CommitAction", idempotency_key, cmd_hash, result_ref)
        guard.record_audit(auth.principal_id, "action.commit", "ALLOW", result_ref)
        guard.emit_outbox(
            "action.committed",
            action_id,
            new_action_ver,
            {
                "action_id": str(action_id),
                "attempt_id": str(attempt_id),
                "attempt_no": attempt_no,
                "provider_key": p_key,
                "stop_epoch": guard.state.stop_epoch,
            },
        )
        guard.save_result_record(
            result_ref=result_ref,
            entity_type="dispatch_attempt",
            entity_id=str(attempt_id),
            owner_principal_id=auth.principal_id,
            current_version=new_action_ver,
            status="DISPATCH_INTENT",
            payload={
                "attempt_id": str(attempt_id),
                "action_id": str(action_id),
                "attempt_no": attempt_no,
                "provider_key": p_key,
            },
        )
        return {
            "correlation_id": str(request_id),
            "result_ref": result_ref,
            "current_version": new_action_ver,
            "status": "DISPATCH_INTENT",
            "attempt_id": str(attempt_id),
        }

    return run_guarded_tx(pool, auth.company_id, _tx)
