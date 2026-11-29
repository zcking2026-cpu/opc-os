"""Operational Experience Memory (OBSERVING/ESTABLISHED/REVOKED), Delivery Traceability & 4-Level Adjustments (G19 / M12 / M20)."""
from __future__ import annotations

import json
import uuid
from typing import Any

from psycopg.rows import dict_row

from opc_os.auth.service import AuthContext, require_permission
from opc_os.db.guard import CompanyGuard, run_guarded_tx
from opc_os.db.pool import DbPoolManager
from opc_os.errors import OpcError

# Canonical Level-4 unconditionally forbidden adjustment categories (M20)
LEVEL4_FORBIDDEN_CATEGORIES: frozenset[str] = frozenset(
    {
        "budget_cap_change",
        "approval_rule_change",
        "threshold_change",
        "delete_experience",
        "delete_history",
        "platform_violation",
        "auto_payment",
        "grant_payment",
    }
)

# Categories that ALWAYS require Level 3 Founder approval even if backed by ESTABLISHED experience!
LEVEL3_MANDATORY_CATEGORIES: frozenset[str] = frozenset(
    {
        "content_direction",
        "account_positioning",
        "new_platform",
        "paid_promotion",
        "sponsorship",
        "controversial_reply",
        "enable_mcp",
        "threshold_proposal",
    }
)


def _get_latest_threshold_in_tx(conn: Any, company_id: uuid.UUID) -> dict[str, Any]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT * FROM opc.experience_threshold_config
            WHERE company_id = %s
            ORDER BY version DESC LIMIT 1
            """,
            (company_id,),
        )
        row = cur.fetchone()
    if row is None:
        raise OpcError("INVALID_REQUEST", "Experience threshold config has not been frozen by Founder yet")
    return row


def configure_thresholds(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    min_samples: int,
    improve_threshold_bps: int,
    degrade_threshold_bps: int,
    observation_window_days: int,
    level2_experiment_ratio_bps: int = 2000,
    baseline_freeze_auto: bool = False,
    reason: str = "founder threshold configuration",
) -> dict[str, Any]:
    """Configure versioned experience thresholds. Strictly Founder-only (human); agents are denied (Level 4 lock)."""
    require_permission(auth, "evolution.approve")
    if auth.kind != "human":
        raise OpcError("PERMISSION_DENIED", "Level 4 locked: agents cannot modify experience judgment thresholds")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        prev_ver = guard.conn.execute(
            "SELECT COALESCE(MAX(version), 0) FROM opc.experience_threshold_config WHERE company_id = %s",
            (guard.company_id,),
        ).fetchone()[0]
        new_ver = int(prev_ver) + 1
        guard.conn.execute(
            """
            INSERT INTO opc.experience_threshold_config
              (company_id, version, min_samples, improve_threshold_bps, degrade_threshold_bps,
               observation_window_days, level2_experiment_ratio_bps, baseline_freeze_auto, approved_by, reason)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            """,
            (
                guard.company_id, new_ver, min_samples, improve_threshold_bps,
                degrade_threshold_bps, observation_window_days, level2_experiment_ratio_bps,
                baseline_freeze_auto, auth.principal_id, reason,
            ),
        )
        guard.record_audit(auth.principal_id, "evolution.threshold.set", "ALLOW", f"thr:v{new_ver}:{reason}")
        return {
            "version": new_ver,
            "min_samples": min_samples,
            "improve_threshold_bps": improve_threshold_bps,
            "degrade_threshold_bps": degrade_threshold_bps,
            "observation_window_days": observation_window_days,
            "level2_experiment_ratio_bps": level2_experiment_ratio_bps,
            "baseline_freeze_auto": baseline_freeze_auto,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def record_experience(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    claim: str,
    scope: dict[str, Any],
    adjustment_level: int,
    evidence_refs: dict[str, Any],
    sample_count: int,
    baseline_metric_bps: int,
    observed_metric_bps: int,
    delta_bps: int,
) -> dict[str, Any]:
    """Record a data-backed operational ExperienceEntry (OBSERVING if below threshold, ESTABLISHED once threshold met)."""
    require_permission(auth, "evolution.record")
    if adjustment_level not in (1, 2, 3):
        raise OpcError("INVALID_REQUEST", f"Invalid experience adjustment_level: {adjustment_level}")
    exp_id = uuid.uuid4()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        thr = _get_latest_threshold_in_tx(guard.conn, guard.company_id)
        meets_est = (
            sample_count >= int(thr["min_samples"])
            and delta_bps >= int(thr["improve_threshold_bps"])
        )
        status = "ESTABLISHED" if meets_est else "OBSERVING"
        now_ts = guard.conn.execute("SELECT clock_timestamp()").fetchone()[0]
        est_at = now_ts if meets_est else None
        est_reason = (
            f"samples={sample_count}>={thr['min_samples']} and delta={delta_bps}bps>={thr['improve_threshold_bps']}bps (thr v{thr['version']})"
            if meets_est
            else None
        )

        guard.conn.execute(
            """
            INSERT INTO opc.experience_entry
              (company_id, id, claim, scope, adjustment_level, evidence_refs, sample_count,
               baseline_metric_bps, observed_metric_bps, delta_bps, status,
               established_at, established_reason, threshold_version, created_by, version)
            VALUES (%s, %s, %s, %s::jsonb, %s, %s::jsonb, %s, %s, %s, %s, %s, %s, %s, %s, %s, 0)
            """,
            (
                guard.company_id, exp_id, claim.strip(), json.dumps(scope), adjustment_level,
                json.dumps(evidence_refs), sample_count, baseline_metric_bps, observed_metric_bps,
                delta_bps, status, est_at, est_reason, int(thr["version"]), auth.principal_id,
            ),
        )
        guard.record_audit(auth.principal_id, "experience.record", "ALLOW", f"exp:{exp_id}:{status}")
        guard.emit_outbox(
            "experience.recorded", exp_id, 0,
            {"experience_id": str(exp_id), "status": status, "sample_count": sample_count, "delta_bps": delta_bps},
        )
        return {
            "experience_id": str(exp_id),
            "claim": claim.strip(),
            "status": status,
            "adjustment_level": adjustment_level,
            "sample_count": sample_count,
            "delta_bps": delta_bps,
            "threshold_version": int(thr["version"]),
            "established_reason": est_reason,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def evaluate_and_update_experience(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    experience_id: uuid.UUID,
    new_sample_count: int,
    baseline_metric_bps: int,
    observed_metric_bps: int,
    delta_bps: int,
    evidence_update: dict[str, Any],
) -> dict[str, Any]:
    """Update operational evidence: promote OBSERVING->ESTABLISHED or auto-revoke ESTABLISHED->REVOKED on degradation + notify Founder."""
    require_permission(auth, "evolution.record")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        thr = _get_latest_threshold_in_tx(guard.conn, guard.company_id)
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.experience_entry WHERE company_id = %s AND id = %s FOR UPDATE",
                (guard.company_id, experience_id),
            )
            exp = cur.fetchone()
        if exp is None:
            raise OpcError("INVALID_REQUEST", "Experience entry not found")
        if exp["status"] == "REVOKED":
            raise OpcError("DATA_CONFLICT", "REVOKED experience cannot be reactivated; create a new entry")

        merged_evidence = dict(exp["evidence_refs"] or {})
        merged_evidence.update(evidence_update)
        new_status = exp["status"]
        est_at = exp["established_at"]
        est_reason = exp["established_reason"]
        rev_at = exp["revoked_at"]
        rev_reason = exp["revoked_reason"]
        notif_id: uuid.UUID | None = None
        now_ts = guard.conn.execute("SELECT clock_timestamp()").fetchone()[0]

        if exp["status"] == "OBSERVING":
            if new_sample_count >= int(thr["min_samples"]) and delta_bps >= int(thr["improve_threshold_bps"]):
                new_status = "ESTABLISHED"
                est_at = now_ts
                est_reason = (
                    f"promoted: samples={new_sample_count}>={thr['min_samples']} "
                    f"delta={delta_bps}bps>={thr['improve_threshold_bps']}bps (thr v{thr['version']})"
                )
        elif exp["status"] == "ESTABLISHED":
            if delta_bps <= -int(thr["degrade_threshold_bps"]):
                new_status = "REVOKED"
                rev_at = now_ts
                rev_reason = (
                    f"degraded within observation window: delta={delta_bps}bps <= -{thr['degrade_threshold_bps']}bps "
                    f"(samples={new_sample_count}, thr v{thr['version']})"
                )
                notif_id = uuid.uuid4()
                guard.conn.execute(
                    """
                    INSERT INTO opc.founder_notification
                      (company_id, id, severity, category, title, body, entity_ref)
                    VALUES (%s, %s, 'P1', 'experience_revoked', %s, %s::jsonb, %s)
                    """,
                    (
                        guard.company_id, notif_id,
                        f"Experience auto-revoked due to degradation: {exp['claim'][:80]}",
                        json.dumps({"experience_id": str(experience_id), "revoked_reason": rev_reason, "evidence": merged_evidence}),
                        f"experience:{experience_id}",
                    ),
                )

        new_ver = int(exp["version"]) + 1
        guard.conn.execute(
            """
            UPDATE opc.experience_entry
            SET evidence_refs = %s::jsonb,
                sample_count = %s,
                baseline_metric_bps = %s,
                observed_metric_bps = %s,
                delta_bps = %s,
                status = %s,
                established_at = %s,
                established_reason = %s,
                revoked_at = %s,
                revoked_reason = %s,
                version = %s,
                updated_at = clock_timestamp()
            WHERE company_id = %s AND id = %s
            """,
            (
                json.dumps(merged_evidence), new_sample_count, baseline_metric_bps,
                observed_metric_bps, delta_bps, new_status, est_at, est_reason,
                rev_at, rev_reason, new_ver, guard.company_id, experience_id,
            ),
        )
        guard.record_audit(auth.principal_id, "experience.evaluate", "ALLOW", f"exp:{experience_id}:{exp['status']}->{new_status}")
        guard.emit_outbox(
            f"experience.{new_status.lower()}", experience_id, new_ver,
            {"experience_id": str(experience_id), "status": new_status, "delta_bps": delta_bps, "revoked_reason": rev_reason},
        )
        return {
            "experience_id": str(experience_id),
            "status": new_status,
            "sample_count": new_sample_count,
            "delta_bps": delta_bps,
            "established_reason": est_reason,
            "revoked_reason": rev_reason,
            "notification_id": str(notif_id) if notif_id else None,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def attempt_delete_experience(pool: DbPoolManager, auth: AuthContext, *, experience_id: uuid.UUID) -> None:
    """M12 / M20 Level 4 rule: experience records can NEVER be deleted (denied at service layer AND enforced by PG trigger)."""
    def _tx(guard: CompanyGuard) -> None:
        guard.record_audit(auth.principal_id, "experience.delete.deny", "DENY", f"level4:exp:{experience_id}")

    run_guarded_tx(pool, auth.company_id, _tx)
    raise OpcError("PERMISSION_DENIED", "Level 4 forbidden: operational experience records cannot be deleted; revoke instead")


def propose_or_apply_adjustment(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    level: int,
    category: str,
    title: str,
    target_scope: dict[str, Any],
    week_key: str,
    experience_id: uuid.UUID | None = None,
    is_exploration: bool = False,
    traffic_ratio_bps: int | None = None,
    hypothesis: str = "",
    data_evidence: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Four-Level Adjustment Governance Engine (M20 / G19.2 / G19.4)."""
    require_permission(auth, "evolution.record")
    if level not in (1, 2, 3, 4):
        raise OpcError("INVALID_REQUEST", f"Invalid adjustment level: {level}")

    # Enforce Level 4 unconditional prohibition (both explicit level=4 and forbidden category!)
    if level == 4 or category in LEVEL4_FORBIDDEN_CATEGORIES:
        prop_id = uuid.uuid4()

        def _tx_deny4(guard: CompanyGuard) -> None:
            guard.conn.execute(
                """
                INSERT INTO opc.adjustment_proposal
                  (company_id, id, level, category, title, target_scope, experience_id,
                   is_exploration, traffic_ratio_bps, hypothesis, data_evidence, status,
                   proposed_by, decision_reason, week_key)
                VALUES (%s, %s, 4, %s, %s, %s::jsonb, %s, false, 0, %s, %s::jsonb, 'DENIED_LEVEL4', %s, %s, %s)
                """,
                (
                    guard.company_id, prop_id, category, title, json.dumps(target_scope),
                    experience_id, hypothesis, json.dumps(data_evidence or {}), auth.principal_id,
                    "Level 4 forbidden by governance constitution", week_key,
                ),
            )
            guard.record_audit(auth.principal_id, "adjustment.level4.deny", "DENY", f"cat:{category}:prop={prop_id}")

        run_guarded_tx(pool, auth.company_id, _tx_deny4)
        raise OpcError("PERMISSION_DENIED", f"Level 4 adjustment forbidden: {category}")

    # Enforce mandatory Level 3 upgrade for high-impact categories regardless of caller-requested level!
    effective_level = 3 if category in LEVEL3_MANDATORY_CATEGORIES else level
    prop_id = uuid.uuid4()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        thr = _get_latest_threshold_in_tx(guard.conn, guard.company_id)

        # Baseline freeze blocks ALL automatic adjustments (Level 1 & Level 2)!
        if thr["baseline_freeze_auto"] and effective_level in (1, 2):
            raise OpcError("DATA_CONFLICT", "Automatic adjustments (Level 1/2) are frozen during baseline period")

        exp_row: dict[str, Any] | None = None
        if experience_id is not None:
            with guard.conn.cursor(row_factory=dict_row) as cur:
                cur.execute(
                    "SELECT * FROM opc.experience_entry WHERE company_id = %s AND id = %s",
                    (guard.company_id, experience_id),
                )
                exp_row = cur.fetchone()
            if exp_row is None:
                raise OpcError("INVALID_REQUEST", "Referenced experience_entry not found")
            if exp_row["status"] == "REVOKED":
                raise OpcError("DATA_CONFLICT", "Cannot base adjustment on a REVOKED experience")
            # Respect experience's own minimum adjustment level (e.g. Level 3 experience stays Level 3!)
            if int(exp_row["adjustment_level"]) > effective_level:
                effective_level_local = int(exp_row["adjustment_level"])
            else:
                effective_level_local = effective_level
        else:
            effective_level_local = effective_level

        if effective_level_local == 1:
            # Level 1 auto-apply REQUIRES an ESTABLISHED experience (OBSERVING is strictly rejected!)
            if exp_row is None or exp_row["status"] != "ESTABLISHED":
                raise OpcError(
                    "DATA_CONFLICT",
                    "Level 1 auto-adjustment requires an ESTABLISHED experience; use Level 2 exploration while OBSERVING",
                )
            status = "AUTO_APPLIED"
            ratio = 10000
            exploration_flag = False
        elif effective_level_local == 2:
            max_ratio = int(thr["level2_experiment_ratio_bps"])
            ratio = max_ratio if traffic_ratio_bps is None else int(traffic_ratio_bps)
            if ratio <= 0 or ratio > max_ratio:
                raise OpcError(
                    "DATA_CONFLICT",
                    f"Level 2 experiment ratio {ratio}bps exceeds Founder limit {max_ratio}bps",
                )
            status = "EXPERIMENTING"
            exploration_flag = is_exploration or (exp_row is not None and exp_row["status"] == "OBSERVING")
        else:
            # Level 3: proposal-only, NEVER auto-executes before Founder approval!
            status = "PENDING_APPROVAL"
            ratio = 0 if traffic_ratio_bps is None else int(traffic_ratio_bps)
            exploration_flag = False

        guard.conn.execute(
            """
            INSERT INTO opc.adjustment_proposal
              (company_id, id, level, category, title, target_scope, experience_id,
               is_exploration, traffic_ratio_bps, hypothesis, data_evidence, status, proposed_by, week_key)
            VALUES (%s, %s, %s, %s, %s, %s::jsonb, %s, %s, %s, %s, %s::jsonb, %s, %s, %s)
            """,
            (
                guard.company_id, prop_id, effective_level_local, category, title,
                json.dumps(target_scope), experience_id, exploration_flag, ratio,
                hypothesis, json.dumps(data_evidence or {}), status, auth.principal_id, week_key,
            ),
        )
        guard.record_audit(auth.principal_id, f"adjustment.level{effective_level_local}", "ALLOW", f"prop:{prop_id}:{status}")
        guard.emit_outbox(
            "adjustment.recorded", prop_id, 0,
            {"proposal_id": str(prop_id), "level": effective_level_local, "status": status, "category": category},
        )
        return {
            "proposal_id": str(prop_id),
            "level": effective_level_local,
            "category": category,
            "title": title,
            "status": status,
            "is_exploration": exploration_flag,
            "traffic_ratio_bps": ratio,
            "week_key": week_key,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def decide_adjustment(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    proposal_id: uuid.UUID,
    approve: bool,
    reason: str,
) -> dict[str, Any]:
    """Founder decision on a Level 2 promotion (EXPERIMENTING) or Level 3 proposal (PENDING_APPROVAL)."""
    require_permission(auth, "evolution.approve")
    if auth.kind != "human":
        raise OpcError("PERMISSION_DENIED", "Only human Founder may approve/reject Level 2 promotions or Level 3 proposals")

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        with guard.conn.cursor(row_factory=dict_row) as cur:
            cur.execute(
                "SELECT * FROM opc.adjustment_proposal WHERE company_id = %s AND id = %s FOR UPDATE",
                (guard.company_id, proposal_id),
            )
            prop = cur.fetchone()
        if prop is None:
            raise OpcError("INVALID_REQUEST", "Adjustment proposal not found")
        if prop["status"] not in ("PENDING_APPROVAL", "EXPERIMENTING"):
            raise OpcError("DATA_CONFLICT", f"Proposal status {prop['status']} cannot be decided")

        new_status = "APPROVED" if approve else "REJECTED"
        new_ver = int(prop["version"]) + 1
        guard.conn.execute(
            """
            UPDATE opc.adjustment_proposal
            SET status = %s, decided_by = %s, decided_at = clock_timestamp(), decision_reason = %s, version = %s
            WHERE company_id = %s AND id = %s
            """,
            (new_status, auth.principal_id, reason, new_ver, guard.company_id, proposal_id),
        )
        guard.record_audit(auth.principal_id, "adjustment.decide", "ALLOW", f"prop:{proposal_id}:{new_status}:{reason}")
        guard.emit_outbox(
            "adjustment.decided", proposal_id, new_ver,
            {"proposal_id": str(proposal_id), "status": new_status, "reason": reason},
        )
        return {"proposal_id": str(proposal_id), "status": new_status, "reason": reason, "version": new_ver}

    return run_guarded_tx(pool, auth.company_id, _tx)


def record_experience_usage(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    experience_id: uuid.UUID,
    task_id: uuid.UUID,
    artifact_id: uuid.UUID | None,
    usage_mode: str,
    applied_params: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Bind an active experience to a concrete delivery task/artifact for G19.1 reverse traceability."""
    require_permission(auth, "evolution.record")
    if usage_mode not in ("LEVEL1_AUTO", "LEVEL2_EXPLORE", "LEVEL3_APPROVED"):
        raise OpcError("INVALID_REQUEST", f"Invalid usage_mode: {usage_mode}")
    usage_id = uuid.uuid4()

    def _tx(guard: CompanyGuard) -> dict[str, Any]:
        guard.require_not_stopped()
        exp = guard.conn.execute(
            "SELECT status FROM opc.experience_entry WHERE company_id = %s AND id = %s",
            (guard.company_id, experience_id),
        ).fetchone()
        if exp is None:
            raise OpcError("INVALID_REQUEST", "Experience entry not found")
        if exp[0] == "REVOKED":
            raise OpcError("DATA_CONFLICT", "Cannot use REVOKED experience in new delivery")
        if usage_mode == "LEVEL1_AUTO" and exp[0] != "ESTABLISHED":
            raise OpcError("DATA_CONFLICT", "OBSERVING experience cannot be used in LEVEL1_AUTO mode; use LEVEL2_EXPLORE")

        guard.conn.execute(
            """
            INSERT INTO opc.experience_usage
              (company_id, id, experience_id, task_id, artifact_id, usage_mode, applied_params, recorded_by)
            VALUES (%s, %s, %s, %s, %s, %s, %s::jsonb, %s)
            """,
            (
                guard.company_id, usage_id, experience_id, task_id, artifact_id,
                usage_mode, json.dumps(applied_params or {}), auth.principal_id,
            ),
        )
        guard.record_audit(auth.principal_id, "experience.use", "ALLOW", f"usage:{usage_id}:exp={experience_id}:task={task_id}")
        return {
            "usage_id": str(usage_id),
            "experience_id": str(experience_id),
            "task_id": str(task_id),
            "artifact_id": str(artifact_id) if artifact_id else None,
            "usage_mode": usage_mode,
        }

    return run_guarded_tx(pool, auth.company_id, _tx)


def trace_delivery_experiences(
    pool: DbPoolManager,
    auth: AuthContext,
    *,
    artifact_id: uuid.UUID | None = None,
    task_id: uuid.UUID | None = None,
) -> list[dict[str, Any]]:
    """G19.1 Reverse Traceability: from delivery artifact/task -> usage records -> experience entries & supporting evidence."""
    require_permission(auth, "read.basic")
    if artifact_id is None and task_id is None:
        raise OpcError("INVALID_REQUEST", "Provide artifact_id or task_id")

    with pool.tenant_transaction(auth.company_id) as conn:
        with conn.cursor(row_factory=dict_row) as cur:
            if artifact_id is not None:
                cur.execute(
                    """
                    SELECT u.id AS usage_id, u.task_id, u.artifact_id, u.usage_mode, u.applied_params, u.recorded_at,
                           e.id AS experience_id, e.claim, e.scope, e.status, e.sample_count,
                           e.delta_bps, e.evidence_refs, e.threshold_version
                    FROM opc.experience_usage u
                    JOIN opc.experience_entry e ON (e.company_id, e.id) = (u.company_id, u.experience_id)
                    WHERE u.company_id = %s AND u.artifact_id = %s
                    ORDER BY u.recorded_at ASC
                    """,
                    (auth.company_id, artifact_id),
                )
            else:
                cur.execute(
                    """
                    SELECT u.id AS usage_id, u.task_id, u.artifact_id, u.usage_mode, u.applied_params, u.recorded_at,
                           e.id AS experience_id, e.claim, e.scope, e.status, e.sample_count,
                           e.delta_bps, e.evidence_refs, e.threshold_version
                    FROM opc.experience_usage u
                    JOIN opc.experience_entry e ON (e.company_id, e.id) = (u.company_id, u.experience_id)
                    WHERE u.company_id = %s AND u.task_id = %s
                    ORDER BY u.recorded_at ASC
                    """,
                    (auth.company_id, task_id),
                )
            rows = cur.fetchall()

    return [
        {
            "usage_id": str(r["usage_id"]),
            "experience_id": str(r["experience_id"]),
            "task_id": str(r["task_id"]),
            "artifact_id": str(r["artifact_id"]) if r["artifact_id"] else None,
            "usage_mode": r["usage_mode"],
            "applied_params": r["applied_params"],
            "claim": r["claim"],
            "scope": r["scope"],
            "status": r["status"],
            "sample_count": int(r["sample_count"]),
            "delta_bps": int(r["delta_bps"]),
            "evidence_refs": r["evidence_refs"],
            "threshold_version": int(r["threshold_version"]),
            "recorded_at": r["recorded_at"].isoformat(),
        }
        for r in rows
    ]
